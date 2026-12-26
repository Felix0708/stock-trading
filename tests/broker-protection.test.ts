"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { ensureProtection: ensureProtectionAt, releaseProtection, currentProtection, protectionReadiness, protectionReport } = require("../src/executor/broker-protection");
const ensureProtection = (broker, receipts, payload, canSubmit) => ensureProtectionAt(broker, receipts, payload, canSubmit, () => new Date("2026-10-01T14:00:00Z"));
const { OrderTracker } = require("../src/trading/order-tracker");
const { KiwoomClient } = require("../src/brokers/kiwoom-client");
const { managedPosition } = require("../src/trading/position-ownership");
const { SignalReceiptStore, pendingSymbolOrder, orderNeedsResultReport } = require("../src/executor/account-executor");
const { formatOrderStatus } = require("../src/discord/order-discord");

const payload = { ticker: "TEST", exchange: "NASDAQ", timeframe: "240", action: "SELL" };
const root = fs.mkdtempSync(path.join(os.tmpdir(), "broker-stop-test-"));
function fixture(environment = "mock") {
  const dir = fs.mkdtempSync(path.join(root, "case-"));
  const receipts = new SignalReceiptStore(path.join(dir, "receipts.json"), true);
  const tracker = new OrderTracker(path.join(dir, "orders.json"));
  tracker.record({ orderNo: "entry", requestId: "entry", status: "FILLED", side: "BUY", symbol: "TEST", market: "NASDAQ", environment,
    entryType: "PAPER_ENTRY", timeframe: "240", orderQuantity: 5, filledQuantity: 5, fillPrice: 100, stopPrice: 90, createdAt: new Date(Date.now() - 10000).toISOString() });
  const state = { sends: 0, cancels: 0, quantity: 5, free: 5, price: 100, fail: false, cancelFills: 0, rows: [] as any[] };
  const api = {
    getUsBalances: async () => [{ holdings: [{ code: "TEST", quantity: state.quantity, tradableQuantity: state.free }] }],
    getUsQuote: async () => ({ currentPrice: state.price }),
    getUsOrderExecutions: async () => structuredClone(state.rows),
    getUsHistoricalExecutions: async () => structuredClone(state.rows),
    placeUsStopOrder: async request => {
      state.sends++;
      if (state.fail) throw Object.assign(Error("lost ACK"), { orderStatusUnknown: true });
      const row = { orderNo: String(state.sends), side: "SELL", symbol: "TEST", status: "ACCEPTED", orderQuantity: request.quantity,
        filledQuantity: 0, remainingQuantity: request.quantity, fillPrice: 0, brokerOrderType: "35", brokerStopPrice: request.stopPrice,
        orderTime: new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(new Date()) };
      state.rows.push(row);
      return { orderNo: row.orderNo, status: "ACCEPTED", symbol: "TEST", side: "SELL" };
    },
    cancelUsOrder: async request => {
      state.cancels++;
      if (state.cancelFills) {
        const row = state.rows.find(r => r.orderNo === request.orderNo);
        Object.assign(row, { filledQuantity: state.cancelFills, remainingQuantity: 0, fillPrice: 89, status: "CANCELLED", rawStatus: "취소완료" });
        state.quantity -= state.cancelFills; state.free = state.quantity;
      }
      return { status: "CANCEL_REQUESTED", cancellationOrderNo: "cancel-1" };
    },
  };
  const broker = { id: "KIWOOM", label: "키움", environment, protectionEnabled: true, tracker, overseasClient: api };
  return { broker, receipts, state };
}

(async () => {
  const manual: any = fixture("live");
  manual.broker.strategy = { manualOnlySymbols: ["TEST"] };
  assert.equal((await ensureProtection(manual.broker, manual.receipts, payload, () => true)).status, "MANUAL_ONLY");
  assert.equal(await releaseProtection(manual.broker, manual.receipts, payload, () => true), false);
  assert.equal(manual.state.sends, 0); assert.equal(manual.state.cancels, 0);
  assert(protectionReadiness({ id: "KIS", protectionEnabled: true }, "NASDAQ"));
  assert(protectionReadiness({ id: "KIWOOM", protectionEnabled: false }, "NASDAQ"));
  const live = fixture("live"); // Synthetic APIs only: no credentials or network.
  const protectedLive = await ensureProtection(live.broker, live.receipts, payload, () => true);
  assert.equal(protectedLive.status, "PROTECTED"); assert.equal(live.state.sends, 1);
  assert.equal(protectedLive.order.orderStyle, "BROKER_STOP"); assert.equal(protectedLive.order.environment, "live");
  assert.equal(live.state.rows[0].brokerOrderType, "35"); assert.equal(live.state.rows[0].orderQuantity, 5);
  for (const status of ["ACCEPTED", "FILLED"]) {
    const fields = formatOrderStatus({ strategyId: "LA-4H-SELECTIVE-1.2", entryType: "PAPER_ENTRY", status,
      market: "NASDAQ", symbol: "TEST", side: "BUY", stopPrice: 90, target1: 115, target2: 125 }).embed.fields;
    assert.match(fields.find(f => f.name === "손절 방식 · 증권사 STOP API").value, /실제 접수·확인은 별도/);
    assert.match(fields.find(f => f.name === "익절 목표 · 증권사 지정가 사전 주문").value, /실제 접수·확인은 별도/);
    assert.doesNotMatch(JSON.stringify(fields), /정규장 필요/);
  }
  const f = fixture();
  await ensureProtection(f.broker, f.receipts, payload, () => true);
  assert.equal(f.state.sends, 1);
  assert.equal(orderNeedsResultReport(currentProtection(f.broker, f.receipts, payload)), true);
  assert.equal((await ensureProtection(f.broker, f.receipts, payload, () => true)).status, "PROTECTED");
  assert.equal(f.state.sends, 1); // No duplicate protection on restart/recheck.
  const beforeReport = fs.readFileSync(f.broker.tracker.file, "utf8");
  const snapshot = await protectionReport(f.broker);
  assert.equal(snapshot.orders[0].verification, "BROKER_VERIFIED");
  assert.equal(f.state.sends, 1); assert.equal(f.state.cancels, 0);
  assert.equal(fs.readFileSync(f.broker.tracker.file, "utf8"), beforeReport);
  const savedRows = f.state.rows; f.state.rows = [];
  assert.equal((await protectionReport(f.broker)).orders[0].verification, "QUERY_FAILED");
  assert.equal(fs.readFileSync(f.broker.tracker.file, "utf8"), beforeReport);
  f.state.rows = savedRows;
  assert.equal((await protectionReport(fixture().broker)).verification, "NO_PROTECTION_RECORDS");
  const restored = new SignalReceiptStore(f.receipts.file);
  await ensureProtection(f.broker, restored, payload, () => true); assert.equal(f.state.sends, 1);
  assert.equal(pendingSymbolOrder(f.broker.tracker.list(), { payload }), null);
  assert.equal(await releaseProtection(f.broker, restored, payload, () => true), false); // Accepted cancellation still pending.
  assert.equal(await releaseProtection(f.broker, restored, payload, () => true), false); assert.equal(f.state.cancels, 1);
  f.state.rows[0].status = "CANCELLED"; f.state.rows[0].remainingQuantity = 0; f.state.rows[0].rawStatus = "취소완료";
  assert.equal(await releaseProtection(f.broker, restored, payload, () => true), true);
  await ensureProtection(f.broker, restored, payload, () => false); assert.equal(f.state.sends, 1);
  await ensureProtection(f.broker, restored, payload, () => true); assert.equal(f.state.sends, 2);

  const lost = fixture(); lost.state.fail = true;
  await assert.rejects(ensureProtection(lost.broker, lost.receipts, payload, () => true), /lost ACK/);
  await assert.rejects(ensureProtection(lost.broker, new SignalReceiptStore(lost.receipts.file), payload, () => true), /접수 여부/);
  assert.equal(lost.state.sends, 1);

  const unknownRow = fixture(); await ensureProtection(unknownRow.broker, unknownRow.receipts, payload, () => true);
  unknownRow.state.rows.length = 0;
  await assert.rejects(releaseProtection(unknownRow.broker, unknownRow.receipts, payload, () => true), /미확인/);
  assert.equal(unknownRow.state.cancels, 0);
  const stopOrder = currentProtection(unknownRow.broker, unknownRow.receipts, payload);
  unknownRow.broker.tracker.record({ ...stopOrder, updatedAt: "2026-01-01T00:00:00Z" });
  assert.equal(unknownRow.broker.tracker.markPreviousDayOrdersForReconciliation().length, 0);

  const concurrent = fixture(); await ensureProtection(concurrent.broker, concurrent.receipts, payload, () => true);
  concurrent.state.cancelFills = 2;
  assert.equal(await releaseProtection(concurrent.broker, concurrent.receipts, payload, () => true), true);
  assert.equal(managedPosition(concurrent.broker.tracker.list(), payload).quantity, 3);
  const handoff = concurrent.receipts.putDeferred("KIWOOM", { requestId: "sell-after-stop", payload, risk: { verdict: "PAPER_EXIT" } }, 60000, { kind: "VERIFY" });
  assert.equal((await ensureProtection(concurrent.broker, concurrent.receipts, payload, () => true)).status, "ORDER_PENDING");
  assert.equal(concurrent.state.sends, 1); // The manager must not rearm while an exit is waiting for cancellation.
  concurrent.receipts.removeDeferred(handoff.key);
  await ensureProtection(concurrent.broker, concurrent.receipts, payload, () => true);
  assert.equal(concurrent.state.rows.at(-1).orderQuantity, 3);

  const partial = fixture();
  partial.broker.tracker.record({ ...partial.broker.tracker.list()[0], status: "PARTIALLY_FILLED", orderQuantity: 10, remainingQuantity: 5 });
  await ensureProtection(partial.broker, partial.receipts, payload, () => true);
  assert.equal(partial.state.rows[0].orderQuantity, 5); // Protect confirmed partial buys too, never their unfilled remainder.

  const wrong = fixture(); await ensureProtection(wrong.broker, wrong.receipts, payload, () => true);
  wrong.state.rows[0].brokerOrderType = "00";
  await assert.rejects(ensureProtection(wrong.broker, wrong.receipts, payload, () => true), /유형/);
  wrong.state.rows[0].brokerOrderType = "35";
  wrong.state.rows[0].status = "CANCELLED"; wrong.state.rows[0].remainingQuantity = 0; wrong.state.rows[0].rawStatus = "취소접수";
  await assert.rejects(releaseProtection(wrong.broker, wrong.receipts, payload, () => true), /종료 증빙/);
  assert.equal(wrong.state.cancels, 0);
  const expired = fixture(); await ensureProtection(expired.broker, expired.receipts, payload, () => true);
  const expiredOrder = currentProtection(expired.broker, expired.receipts, payload);
  Object.assign(expired.state.rows[0], { status: undefined, rawStatus: "무효주문", remainingQuantity: 0 });
  const refresh = require("../src/executor/broker-protection").refreshProtection;
  assert.equal((await refresh(expired.broker, expiredOrder)).status, "EXPIRED");
  assert.equal(expired.state.cancels, 0, "confirmed invalid order needs no cancellation");
  expired.state.rows[0].remainingQuantity = 1;
  await assert.rejects(refresh(expired.broker, expiredOrder), /종료 증빙/);
  expired.state.rows[0].remainingQuantity = 0; expired.state.rows[0].filledQuantity = 1; expired.state.rows[0].fillPrice = 100;
  await assert.rejects(refresh(expired.broker, expiredOrder), /종료 증빙/);
  assert.equal((await refresh(expired.broker, { ...expiredOrder, status: "CLOSED" })).status, "CLOSED");
  wrong.state.rows[0].remainingQuantity = null;
  await assert.rejects(releaseProtection(wrong.broker, wrong.receipts, payload, () => true), /수량/);
  const low = fixture(); low.state.free = 4;
  await assert.rejects(ensureProtection(low.broker, low.receipts, payload, () => true), /매도가능/); assert.equal(low.state.sends, 0);
  low.state.free = 5; low.state.price = 89;
  await assert.rejects(ensureProtection(low.broker, low.receipts, payload, () => true), /손절가/); assert.equal(low.state.sends, 0);

  const trailing = fixture(); await ensureProtection(trailing.broker, trailing.receipts, payload, () => true);
  const opening = trailing.broker.tracker.list().find(o => o.requestId === "entry");
  trailing.broker.tracker.record({ ...opening, requestedTrailStop: 95 });
  assert.equal((await ensureProtection(trailing.broker, trailing.receipts, payload, () => true)).status, "CANCEL_PENDING");
  assert.equal(managedPosition(trailing.broker.tracker.list(), payload).stopPrice, 90, "unconfirmed replacement is not protected");
  Object.assign(trailing.state.rows[0], { status: "CANCELLED", remainingQuantity: 0, rawStatus: "취소완료" });
  assert.equal((await ensureProtection(trailing.broker, trailing.receipts, payload, () => true)).status, "PROTECTED");
  assert.equal(trailing.state.rows.at(-1).brokerStopPrice, 95);
  assert.equal(managedPosition(trailing.broker.tracker.list(), payload).stopPrice, 95);

  const calls = [], apiIds = [];
  const client = new KiwoomClient({ appKey: "fake", secretKey: "fake", fetchImpl: async (url, options) => {
    if (url.endsWith("/token")) return new Response(JSON.stringify({ return_code: 0, token: "fake", expires_dt: "20990101000000" }));
    apiIds.push(new Headers(options.headers).get("api-id"));
    calls.push(JSON.parse(options.body)); return new Response(JSON.stringify({ return_code: 0, ord_no: "1" }));
  } });
  await client.placeUsStopOrder({ exchange: "ND", symbol: "TEST", quantity: 2, stopPrice: 90, canSubmit: () => true });
  assert.deepEqual(calls[0], { stex_tp: "ND", stk_cd: "TEST", ord_qty: "2", ord_uv: "", stop_pric: "90.00", trde_tp: "35" });
  assert.equal(apiIds[0], "ust20001");
  await assert.rejects(client.placeUsStopOrder({ exchange: "ND", symbol: "TEST", quantity: 2, stopPrice: 90, canSubmit: () => false }));
  assert.equal(calls.length, 1);
  client.post = async () => ({ result_list: [{ frgn_trde_tp: "35", ord_qty: "2", cntr_qty: "0", ord_remnq: "" }], pagination: { more: false } });
  assert.equal((await client.getUsOrderExecutions())[0].remainingQuantity, null); // Missing is not zero/cancelled.
  const localTime = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const parts = Object.fromEntries(localTime.formatToParts(new Date()).map(p => [p.type, p.value]));
  const validBook = { stk_cd: "TEST", stex_tp: "ND", dt: `${parts.year}${parts.month}${parts.day}`, bid_tm: `${parts.hour}:${parts.minute}`, buy_1bid: "99.9", sel_1bid: "100", cur_prc: "100" };
  client.post = async (_url, options) => { assert.equal(options.apiId, "usa20101"); return validBook; };
  const book = await client.getUsOrderBook({ exchange: "ND", symbol: "TEST", timeZone: "America/New_York" });
  assert.equal(book.ask, 100); assert.equal(book.bid, 99.9);
  await assert.rejects(client.getUsOrderBook({ exchange: "ND", symbol: "TEST" }), /시간대/);
  client.post = async () => ({ ...validBook, dt: "20000101" });
  await assert.rejects(client.getUsOrderBook({ exchange: "ND", symbol: "TEST", timeZone: "America/New_York" }), /호가 증빙/);
  client.post = async () => ({ ...validBook, sel_1bid: "" });
  await assert.rejects(client.getUsOrderBook({ exchange: "ND", symbol: "TEST", timeZone: "America/New_York" }), /호가/);
  client.post = async (_url, options) => { assert.equal(options.apiId, "ust31490"); return { min_ord_alowa: "1000", min_ord_alowq: "4" }; };
  assert.deepEqual(await client.getUsOrderableCash({ exchange: "ND", symbol: "TEST", price: 100 }), { cash: 400, quantity: 4 });
  client.post = async () => ({ min_ord_alowa: "1000" });
  await assert.rejects(client.getUsOrderableCash({ exchange: "ND", symbol: "TEST", price: 100 }), /증빙/);
  console.log("broker protection tests OK: native STOP, persistence, cancel/fill race, uncertainty, ownership, no guessed expiry");
})().finally(() => fs.rmSync(root, { recursive: true })).catch(error => { console.error(error); process.exitCode = 1; });
