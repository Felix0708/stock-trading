"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { ensureProtection: ensureProtectionAt, releaseProtection, currentTargets, protectionReport } = require("../src/executor/broker-protection");
const ensureProtection = (broker, receipts, payload, canSubmit) => ensureProtectionAt(broker, receipts, payload, canSubmit, () => new Date("2026-10-01T14:00:00Z"));
const { SignalReceiptStore, pendingSymbolOrder, createAccountRuntime } = require("../src/executor/account-executor");
const { OrderTracker } = require("../src/trading/order-tracker");
const { managedExitRecord } = require("../src/executor/managed-exits");
const { intcAdoption } = require("../scripts/kiwoom-adopt-intc");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "native-target-tests-"));
const payload = { ticker: "TEST", exchange: "NASDAQ", timeframe: "240", action: "SELL" };
const RealDate = Date;
let clock = Date.parse("2026-10-01T14:00:00Z");
global.Date = class extends RealDate {
  constructor(value?: any) { super(value === undefined ? clock : value); }
  static now() { return clock; }
} as DateConstructor;
function fixture() {
  const dir = fs.mkdtempSync(path.join(root, "case-"));
  const tracker = new OrderTracker(path.join(dir, "orders.json"));
  const receipts = new SignalReceiptStore(path.join(dir, "receipts.json"), true);
  tracker.record({ orderNo: "entry", requestId: "entry", environment: "live", side: "BUY", status: "FILLED", symbol: "TEST", market: "NASDAQ",
    entryType: "PAPER_ENTRY", strategyId: "LA-4H-SELECTIVE-1.2", signalCode: "ENTRY_STANDARD", timeframe: "240",
    orderQuantity: 32, filledQuantity: 32, remainingQuantity: 0, fillPrice: 100, stopPrice: 90, target1: 110, target2: 120,
    createdAt: new Date(Date.now() - 10000).toISOString() });
  const state = { rows: [] as any[], calls: [] as any[], quantity: 32, price: 100, fillTargets: false, reject: false, lost: false, reserveStop: false, delayedCancel: false };
  const place = async (q, type) => {
    state.calls.push({ ...q, type });
    if (type === "00" && state.lost) throw Object.assign(Error("lost target ACK"), { orderStatusUnknown: true });
    if (type === "00" && state.reject) throw Error("broker rejects simultaneous quantity");
    const row = { orderNo: String(state.rows.length + 1), status: "ACCEPTED", symbol: "TEST", side: "SELL", orderQuantity: q.quantity,
      remainingQuantity: q.quantity, filledQuantity: 0, fillPrice: 0, brokerOrderType: type, brokerLimitPrice: q.price, brokerStopPrice: q.stopPrice,
      orderTime: new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(new Date()) };
    if (type === "00" && state.fillTargets && q.price <= state.price) {
      Object.assign(row, { status: "FILLED", filledQuantity: q.quantity, remainingQuantity: 0, fillPrice: q.price });
      state.quantity -= q.quantity;
    }
    state.rows.push(row); return { orderNo: row.orderNo, status: "ACCEPTED", side: "SELL", symbol: "TEST" };
  };
  const api = {
    getUsBalances: async () => [{ holdings: [{ code: "TEST", quantity: state.quantity,
      tradableQuantity: state.reserveStop && state.rows.some(r => r.brokerOrderType === "35" && r.status === "ACCEPTED") ? 0 : state.quantity }] }],
    getUsBalance: async () => (await api.getUsBalances())[0],
    getDomesticBalance: async () => ({ holdings: [], estimatedAssets: 0 }),
    getUsCash: async () => ({ usd: 10000, usdExchangeRate: 1000 }),
    getUsQuote: async () => ({ currentPrice: state.price }),
    placeUsStopOrder: q => place(q, "35"), placeUsLimitOrder: q => place(q, "00"),
    getUsOrderExecutions: async () => structuredClone(state.rows), getUsHistoricalExecutions: async () => structuredClone(state.rows),
    cancelUsOrder: async q => {
      state.calls.push({ cancel: q.orderNo });
      if (!state.delayedCancel) Object.assign(state.rows.find(r => r.orderNo === q.orderNo), { status: "CANCELLED", remainingQuantity: 0, rawStatus: "취소완료" });
      return { cancellationOrderNo: "9", status: "CANCEL_REQUESTED" };
    },
  };
  return { state, tracker, receipts, broker: { id: "KIWOOM", environment: "live", protectionEnabled: true, tracker, overseasClient: api } };
}
const signal = code => ({ payload, outcome: { signal: { signalCode: code, tpLevel: 1 } } });
(async () => {
  const opening = fixture();
  for (const time of ["2026-10-01T00:15:00Z", "2026-10-01T08:00:00Z", "2026-10-01T13:29:59Z", "2026-10-01T20:00:00Z", "2026-10-03T14:00:00Z"]) {
    const pending = await ensureProtectionAt(opening.broker, opening.receipts, payload, () => true, () => new Date(time));
    assert.equal(pending.status, "WAIT_STOP_SESSION", time);
    assert.equal(opening.state.calls.length, 0, "no unsupported premarket STOP or artificial rejection cooldown");
    assert.equal(opening.receipts.state.protection, undefined);
  }
  const recovered = await ensureProtectionAt(opening.broker, opening.receipts, payload, () => true, () => new Date("2026-10-01T13:30:00Z"));
  assert.equal(recovered.status, "PROTECTED");
  assert.deepEqual(opening.state.calls.map(c => c.type), ["35", "00", "00"], "regular open resumes SL then both targets without a new BUY signal");
  const openingEntry = opening.tracker.list().find(o => o.requestId === "entry");
  opening.tracker.record({ ...openingEntry, requestedTrailStop: 95 });
  const callsBefore = opening.state.calls.length;
  assert.equal((await ensureProtectionAt(opening.broker, opening.receipts, payload, () => true, () => new Date("2026-10-01T20:01:00Z"))).status, "WAIT_STOP_SESSION");
  assert.equal(opening.state.calls.length, callsBefore, "never cancel existing SL/TP outside STOP re-registration hours");
  const closing = fixture(); let clockCalls = 0;
  const closingResult = await ensureProtectionAt(closing.broker, closing.receipts, payload, () => true,
    () => new Date(++clockCalls === 1 ? "2026-10-01T19:59:59Z" : "2026-10-01T20:00:00Z"));
  assert.equal(closingResult.status, "WAIT_STOP_SESSION"); assert.equal(closing.state.calls.length, 0, "recheck session immediately before submitting");
  const f = fixture();
  await ensureProtection(f.broker, f.receipts, payload, () => true);
  assert.deepEqual(f.state.calls.map(c => [c.type, c.quantity, c.stopPrice || c.price]), [["35", 32, 90], ["00", 8, 110], ["00", 12, 120]]);
  assert.equal(pendingSymbolOrder(f.tracker.list(), { payload }), null);
  assert.equal(managedExitRecord(f.broker, f.receipts, payload, 115), null, "no server-triggered TP with native targets");
  assert.equal(f.receipts.partialExitBlocked("KIWOOM", signal("TAKE_PROFIT")), true);
  assert.equal(f.receipts.partialExitBlocked("KIWOOM", signal("EXIT_PARTIAL_1")), false, "trend trim is not TP1");
  const channel = { id: "fake", isTextBased: () => true, send: async () => ({ id: "fake-message" }), messages: { fetch: async () => new Map() } };
  const runtime = createAccountRuntime({ brokers: [f.broker], receipts: f.receipts,
    client: { guilds: { fetch: async () => ({ channels: { fetch: async () => new Map([["fake", channel]]) } }) } },
    channels: { order: "fake", execution: "fake", journal: "fake", system: "fake" }, entryAllocation: false });
  const targetSignal = { ...signal("TAKE_PROFIT"), requestId: "repeat-tp1", receivedAt: new Date().toISOString(), risk: { verdict: "PAPER_PARTIAL_EXIT" } };
  assert.equal((await runtime.execute(f.broker, targetSignal)).status, "NO_ACTION", "real executor bypasses duplicate TP before cancelling existing orders");
  assert.equal(f.state.calls.length, 3);
  await ensureProtection(f.broker, new SignalReceiptStore(f.receipts.file), payload, () => true);
  assert.equal(f.state.calls.length, 3, "restart/repeated signal does not duplicate targets");
  const intentKey = Object.keys(f.receipts.state.profitTargets).find(k => k.endsWith(":TP1"));
  f.receipts.state.profitTargets[intentKey].status = "UNKNOWN"; f.receipts.write();
  await ensureProtection(f.broker, f.receipts, payload, () => true);
  assert.equal(f.receipts.state.profitTargets[intentKey].status, "ACCEPTED", "saved ACK survives a receipt write failure");
  assert.equal(f.state.calls.length, 3);
  assert.equal((await protectionReport(f.broker)).orders.filter(o => o.kind === "BROKER_TP" && o.verification === "BROKER_VERIFIED").length, 2);
  f.state.delayedCancel = true;
  assert.equal(await releaseProtection(f.broker, f.receipts, payload, () => true), false);
  assert.equal(f.state.rows[0].status, "ACCEPTED", "SL retained until target cancels settle");
  const count = f.state.calls.length;
  assert.equal(await releaseProtection(f.broker, f.receipts, payload, () => true), false);
  assert.equal(f.state.calls.length, count, "no duplicate cancellation while acknowledgement pending");
  f.state.delayedCancel = false;
  for (const r of f.state.rows.slice(1)) Object.assign(r, { status: "CANCELLED", remainingQuantity: 0, rawStatus: "취소완료" });
  assert.equal(await releaseProtection(f.broker, f.receipts, payload, () => true), true);

  const filled = fixture(); await ensureProtection(filled.broker, filled.receipts, payload, () => true);
  Object.assign(filled.state.rows[1], { status: "FILLED", filledQuantity: 8, remainingQuantity: 0, fillPrice: 110 }); filled.state.quantity = 24;
  await ensureProtection(filled.broker, filled.receipts, payload, () => true);
  await ensureProtection(filled.broker, filled.receipts, payload, () => true);
  assert.equal(filled.tracker.pending().find(o => o.orderStyle === "BROKER_STOP").remainingQuantity, 24);
  assert.equal(currentTargets(filled.broker, filled.receipts, payload).find(o => o.partialExitStage === "TP2").remainingQuantity, 12);
  assert.equal(filled.state.calls.filter(c => c.type === "00" && c.price === 110).length, 1, "filled TP1 never rearmed");
  const partial = fixture(); await ensureProtection(partial.broker, partial.receipts, payload, () => true);
  Object.assign(partial.state.rows[1], { status: "PARTIALLY_FILLED", filledQuantity: 2, remainingQuantity: 6, fillPrice: 110 }); partial.state.quantity = 30;
  await ensureProtection(partial.broker, partial.receipts, payload, () => true);
  await ensureProtection(partial.broker, partial.receipts, payload, () => true);
  assert.equal(partial.state.calls.filter(c => c.type === "00" && c.price === 110).length, 1, "partial TP + cancel never resubmits a full tranche");
  assert.equal(partial.tracker.pending().find(o => o.orderStyle === "BROKER_STOP").remainingQuantity, 30);

  const fullStop = fixture(); await ensureProtection(fullStop.broker, fullStop.receipts, payload, () => true);
  Object.assign(fullStop.state.rows[0], { status: "FILLED", filledQuantity: 32, remainingQuantity: 0, fillPrice: 89 }); fullStop.state.quantity = 0;
  await ensureProtection(fullStop.broker, fullStop.receipts, payload, () => true);
  assert.equal(currentTargets(fullStop.broker, fullStop.receipts, payload).length, 0, "full stop fill removes remaining targets");

  for (const failure of ["lost", "reject"]) {
    const failed = fixture(); failed.state[failure] = true;
    await assert.rejects(ensureProtection(failed.broker, failed.receipts, payload, () => true));
    assert.equal(failed.state.rows[0].status, "ACCEPTED", "never sacrifice STOP to force TP acceptance");
    const previousCalls = failed.state.calls.length;
    if (failure === "lost") await assert.rejects(ensureProtection(failed.broker, new SignalReceiptStore(failed.receipts.file), payload, () => true), /접수 여부/);
    if (failure === "reject") await ensureProtection(failed.broker, failed.receipts, payload, () => true);
    assert.equal(failed.state.calls.length, previousCalls, "uncertain/rejected target not blindly retried");
  }
  const mismatch = fixture(); await ensureProtection(mismatch.broker, mismatch.receipts, payload, () => true);
  mismatch.state.rows[1].brokerLimitPrice = 109;
  await assert.rejects(ensureProtection(mismatch.broker, mismatch.receipts, payload, () => true), /가격/);
  const paused = fixture(); await ensureProtection(paused.broker, paused.receipts, payload, () => false); assert.equal(paused.state.calls.length, 0);

  // The actual capacity conflict uses the existing server exit/cancel/rearm path, with no live API.
  function serverFixture() {
    const f = fixture(); f.state.reserveStop = true;
    const broker: any = f.broker;
    broker.label = "KIWOOM";
    broker.strategy = { id: "LA-4H-SELECTIVE-1.2" }; broker.domesticClient = broker.overseasClient;
    const notices = [];
    const fakeChannel = { ...channel, send: async m => { notices.push(m); return { id: "fake-message" }; } };
    const server = createAccountRuntime({ brokers: [broker], receipts: f.receipts, trackingOptions: { attempts: 1, delayMs: 0 },
      enrichNames: async items => items, entryAllocation: false,
      client: { guilds: { fetch: async () => ({ channels: { fetch: async () => new Map([["fake", fakeChannel]]) } }) } },
      channels: { order: "fake", execution: "fake", journal: "fake", system: "fake" } });
    return { ...f, broker, server, notices };
  }
  const sharedPolicy = "2026-10-shared-stages";
  function sharedFixture(legacy = false) {
    const f = serverFixture(); f.state.reserveStop = false;
    f.broker.strategy.partialExitPolicy = sharedPolicy;
    if (!legacy) f.tracker.record({ ...f.tracker.list()[0], partialExitPolicy: sharedPolicy });
    return f;
  }
  const trim = (level = 1) => ({ requestId: `trim-${level}`, receivedAt: new Date().toISOString(),
    payload: { ...payload, price: 100, sl: 90 }, risk: { verdict: "PAPER_PARTIAL_EXIT" },
    outcome: { signal: { signalCode: `EXIT_PARTIAL_${level}` } } });
  const shared = sharedFixture();
  await ensureProtection(shared.broker, shared.receipts, payload, () => true);
  const oldTarget = shared.tracker.list().find(o => o.partialExitStage === "TP1");
  assert.equal(oldTarget.partialExitPolicy, sharedPolicy);
  shared.state.fillTargets = true;
  const trimmed = await shared.server.execute(shared.broker, trim());
  assert.equal(trimmed.status, "FILLED"); assert.equal(trimmed.partialExitStage, "TP1");
  assert.equal(trimmed.partialExitPolicy, sharedPolicy); assert.equal(shared.state.quantity, 24);
  const cancellations = shared.state.calls.filter(c => c.cancel).map(c => c.cancel);
  assert.deepEqual(cancellations.slice(0, 2).sort(), ["2", "3"]);
  assert.equal(cancellations[2], "1", "target cancellation proof precedes STOP release and trim");
  const reloaded = new SignalReceiptStore(shared.receipts.file);
  reloaded.migratePartialExitStages(shared.broker);
  assert.equal(shared.tracker.list().find(o => o.requestId === trimmed.requestId).partialExitStage, "TP1", "legacy migration must not undo shared stages");
  reloaded.reconcileTradeStage(shared.broker.id, { ...oldTarget, status: "CANCELLED", filledQuantity: 0 });
  assert.equal(reloaded.state.partialExits[reloaded.partialExitKey("KIWOOM", "NASDAQ", "TEST", "TP1")].orderNo, trimmed.orderNo, "late old cancellation cannot erase replacement stage");
  const callsAfterTrim = shared.state.calls.length;
  assert.equal((await shared.server.execute(shared.broker, { ...trim(), requestId: "repeat-trim" })).status, "NO_ACTION");
  assert.equal((await shared.server.execute(shared.broker, { ...trim(), requestId: "tp-after-trim", outcome: { signal: { signalCode: "TAKE_PROFIT", tpLevel: 1 } } })).status, "NO_ACTION");
  assert.equal(shared.state.calls.length, callsAfterTrim);
  shared.state.fillTargets = false;
  await ensureProtection(shared.broker, reloaded, payload, () => true);
  assert.equal(shared.state.calls.filter(c => c.type === "00" && c.price === 110).length, 1, "trim consumes TP1 across restart; never rearm it");
  shared.state.fillTargets = true;
  assert.equal((await shared.server.execute(shared.broker, trim(2))).status, "FILLED");
  assert.equal(shared.state.quantity, 12);
  const finalExit = { ...trim(), requestId: "final-shared", risk: { verdict: "PAPER_EXIT" }, outcome: { signal: { signalCode: "EXIT_FINAL" } } };
  assert.equal((await shared.server.execute(shared.broker, finalExit)).status, "FILLED");
  assert.equal(shared.state.quantity, 0, "completed partial stages never block final exit");

  for (const mode of ["filled", "cancel-fill", "cancel-partial", "cancel-pending", "legacy"]) {
    const f = sharedFixture(mode === "legacy");
    await ensureProtection(f.broker, f.receipts, payload, () => true);
    if (mode === "filled") {
      Object.assign(f.state.rows[1], { status: "FILLED", filledQuantity: 8, remainingQuantity: 0, fillPrice: 110 }); f.state.quantity = 24;
      await ensureProtection(f.broker, f.receipts, payload, () => true);
    }
    if (mode.startsWith("cancel-") && mode !== "cancel-pending") {
      const cancel = f.broker.overseasClient.cancelUsOrder;
      f.broker.overseasClient.cancelUsOrder = async q => {
        const result = await cancel(q);
        if (q.orderNo === "2") {
          const filled = mode === "cancel-fill" ? 8 : 2;
          Object.assign(f.state.rows[1], { status: filled === 8 ? "FILLED" : "CANCELLED", filledQuantity: filled, remainingQuantity: 0, fillPrice: 110 });
          f.state.quantity -= filled;
        }
        return result;
      };
    }
    if (mode === "cancel-pending") f.state.delayedCancel = true;
    f.state.fillTargets = true;
    const before = f.state.calls.length;
    const result = await f.server.execute(f.broker, trim());
    assert.equal(result.status, mode === "legacy" ? "FILLED" : mode === "cancel-pending" ? "DEFER_REQUIRED" : "NO_ACTION", mode);
    if (mode === "legacy") {
      assert.equal(result.partialExitStage, "TREND_TRIM1"); assert.equal(result.partialExitPolicy, undefined, "no retroactive policy adoption");
    } else {
      assert.equal(f.state.calls.slice(before).filter(c => c.type === "00").length, 0, mode);
      assert.equal(f.state.calls.slice(before).filter(c => c.cancel === "1").length, 0, "keep STOP when target already filled or cancellation pending");
      if (mode === "cancel-pending") {
        const count = f.state.calls.length;
        await f.server.execute(f.broker, trim());
        assert.equal(f.state.calls.length, count, "no repeat cancellation or sell on uncertain target cancellation");
      }
    }
  }
  const concurrent = sharedFixture();
  await ensureProtection(concurrent.broker, concurrent.receipts, payload, () => true);
  concurrent.state.fillTargets = true;
  const simultaneous = await Promise.all([concurrent.server.execute(concurrent.broker, { ...trim(), requestId: "concurrent-1" }),
    concurrent.server.execute(concurrent.broker, { ...trim(), requestId: "concurrent-2" }),
    concurrent.server.execute(concurrent.broker, { ...trim(), requestId: "other-symbol", payload: { ...trim().payload, ticker: "OTHER" } })]);
  assert.equal(simultaneous[1].status, "DEFER_REQUIRED", "retain the concurrent signal for retry");
  assert.notEqual(simultaneous[2].status, "DEFER_REQUIRED", "unrelated symbol is not locked by another exit");
  assert.equal((await concurrent.server.execute(concurrent.broker, { ...trim(), requestId: "concurrent-2" })).status, "NO_ACTION", "retry observes the completed shared stage");
  assert.equal(concurrent.state.calls.filter(c => c.type === "00" && c.price <= 100).length, 1, "simultaneous trim notifications submit only one sell");
  assert.equal(concurrent.state.quantity, 24);
  for (const id of ["1", "2", "3"]) assert.equal(concurrent.state.calls.filter(c => c.cancel === id).length, 1, "one cancellation per protected order");
  const fallback = serverFixture(), { broker: fb, server, notices } = fallback;
  await server.checkManagedStops(); await server.checkManagedStops();
  assert.equal(server.runtimeHealth().brokerQueriesHealthy, true, "capacity conflict is not a query outage");
  assert.equal(fallback.state.calls.length, 1, "keep full STOP, do not cancel just to place TP");
  assert.equal(notices.filter(m => /TP 서버 감시 전환/.test(m.content || "")).length, 1);
  await ensureProtection(fb, new SignalReceiptStore(fallback.receipts.file), payload, () => true);
  assert.equal(new OrderTracker(fallback.tracker.file).list().find(o => o.requestId === "entry").targetExecutionMode, "SERVER");
  assert.equal(fallback.state.calls.length, 1, "restart keeps server mode without duplicate native TP");
  assert.equal(managedExitRecord(fb, fallback.receipts, payload, 109), null);
  fallback.state.price = 111;
  const firstTarget = managedExitRecord(fb, fallback.receipts, payload, 111);
  let reads = 0;
  fb.overseasClient.getUsQuote = async () => ({ currentPrice: ++reads === 1 ? 111 : 109 });
  assert.equal((await server.execute(fb, firstTarget)).status, "NO_ACTION");
  assert.equal(fallback.state.calls.length, 1, "target fades before cancellation: retain STOP");
  fb.overseasClient.getUsQuote = async () => ({ currentPrice: fallback.state.price });
  fallback.state.delayedCancel = true;
  assert.equal((await server.execute(fb, firstTarget)).status, "DEFER_REQUIRED");
  assert.equal(fallback.state.calls.filter(c => c.type === "00").length, 0, "no sell until cancel proof");
  await server.execute(fb, firstTarget);
  assert.equal(fallback.state.calls.filter(c => c.cancel).length, 1, "no duplicate cancellation");
  Object.assign(fallback.state.rows[0], { status: "CANCELLED", remainingQuantity: 0, rawStatus: "취소완료" });
  fallback.state.delayedCancel = false; fallback.state.fillTargets = true;
  assert.equal((await server.execute(fb, firstTarget)).status, "FILLED");
  await server.checkManagedStops();
  assert.equal(fallback.state.quantity, 24);
  assert.equal(fallback.tracker.pending().find(o => o.orderStyle === "BROKER_STOP").remainingQuantity, 24);
  await server.checkManagedStops();
  assert.equal(fallback.state.calls.filter(c => c.type === "00").length, 1, "TP1 is not repeated");
  fallback.state.price = 121;
  await server.checkManagedStops();
  assert.equal(fallback.state.quantity, 12);
  assert.equal(fallback.tracker.pending().find(o => o.orderStyle === "BROKER_STOP").remainingQuantity, 12);
  assert.deepEqual(fallback.state.calls.filter(c => c.type === "00").map(c => c.quantity), [8, 12]);
  await server.checkManagedStops(); assert.equal(fallback.state.quantity, 12, "TP2 is not repeated");
  const goodBalance = fb.overseasClient.getUsBalance;
  fb.overseasClient.getUsBalance = async () => { throw Error("real balance outage"); };
  await server.checkManagedStops(); assert.equal(server.runtimeHealth().brokerQueriesHealthy, false);
  fb.overseasClient.getUsBalance = goodBalance;
  await server.checkManagedStops(); clock += 30000; await server.checkManagedStops();
  assert.equal(server.runtimeHealth().brokerQueriesHealthy, true);
  await server.requestPortfolioSync(); await server.requestEquitySync();

  for (const mode of ["paused", "fade", "partial", "lost"]) {
    const f = serverFixture();
    await f.server.checkManagedStops();
    f.state.price = 111;
    if (mode === "paused") f.receipts.setAutoTrading(false);
    if (mode === "lost") f.state.lost = true;
    if (mode === "fade") {
      const cancel = f.broker.overseasClient.cancelUsOrder;
      f.broker.overseasClient.cancelUsOrder = async q => { const result = await cancel(q); f.state.price = 109; return result; };
    }
    await f.server.checkManagedStops();
    if (mode === "partial") {
      const target = f.state.rows.find(r => r.brokerOrderType === "00");
      Object.assign(target, { status: "PARTIALLY_FILLED", filledQuantity: 2, remainingQuantity: 6, fillPrice: 111 });
      f.state.quantity = 30;
      clock += 31000;
      await f.server.reconcileOrders(); // Cancel the unfilled six only after its timeout.
      await f.server.reconcileOrders(); // Read broker cancellation evidence.
      await f.server.checkManagedStops();
      assert.equal(f.tracker.pending().find(o => o.orderStyle === "BROKER_STOP")?.remainingQuantity, 30);
      assert.equal(f.state.calls.filter(c => c.type === "00").length, 1, "partial fill consumes TP1; never repeat its full tranche");
    } else if (mode === "lost") {
      const count = f.state.calls.length;
      await f.server.checkManagedStops();
      assert.equal(f.state.calls.length, count, "lost TP ACK neither resubmits nor adds an overlapping STOP");
      assert.equal(f.server.runtimeHealth().uncertainOrders, true);
    } else {
      assert.equal(f.state.calls.filter(c => c.type === "00").length, 0);
      assert.equal(f.tracker.pending().find(o => o.orderStyle === "BROKER_STOP")?.remainingQuantity, 32);
      assert.equal(f.state.calls.filter(c => c.type === "35").length, mode === "fade" ? 2 : 1,
        "fade after cancellation restores STOP; paused mode never cancels it");
    }
    await f.server.requestPortfolioSync(); await f.server.requestEquitySync();
    await new Promise(resolve => setImmediate(resolve)); // Drain fake Discord/report microtasks before removing fixtures.
  }

  const unknown = fixture(); unknown.state.reserveStop = true;
  await ensureProtection(unknown.broker, unknown.receipts, payload, () => true);
  await releaseProtection(unknown.broker, unknown.receipts, payload, () => true);
  unknown.receipts.attempt("KIWOOM", { requestId: "lost-server-tp", payload }, "UNKNOWN");
  await assert.rejects(ensureProtection(unknown.broker, unknown.receipts, payload, () => true), /일반 주문 접수 여부 불명/);
  assert.equal(unknown.state.calls.filter(c => c.type === "35").length, 1, "unknown sell cannot race a replacement STOP");

  const legacy = fixture(); legacy.tracker.record({ orderNo: "trim", requestId: "trim", symbol: "TEST", market: "NASDAQ", environment: "live",
    status: "FILLED", side: "SELL", filledQuantity: 1, signalCode: "EXIT_PARTIAL_1", partialExitStage: "TP1" });
  legacy.receipts.reservePartialExit("KIWOOM", legacy.tracker.list()[0]);
  legacy.receipts.migratePartialExitStages(legacy.broker);
  assert.equal(legacy.receipts.partialExitBlocked("KIWOOM", signal("TAKE_PROFIT")), false);
  assert.equal(legacy.receipts.partialExitBlocked("KIWOOM", signal("EXIT_PARTIAL_1")), true);

  const now = Date.now(), holding = { code: "INTC", quantity: 32, tradableQuantity: 32, purchasePrice: 120.16 };
  const entrySignal = { requestId: "signal", validation: { ok: true }, receivedAt: new Date(now - 10000).toISOString(),
    payload: { ticker: "INTC", exchange: "NASDAQ", timeframe: "240", action: "BUY", conviction: "A", price: 120.16, sl: 114.7366134478, tp1: 129.77, tp2: 137.46 },
    outcome: { signal: { signalCode: "ENTRY_STANDARD" } } };
  const adopted = intcAdoption([holding, { code: "OTHER" }], [entrySignal], [], now);
  assert.equal(adopted.filledQuantity, 32); assert.equal(adopted.stopPrice, 114.74); assert.equal(adopted.source, "OPERATOR_ADOPTED_POSITION");
  assert.equal(adopted.cycleRiskCapKrw, 100000, "adoption uses the same 1% risk cap, not a no-add exception");
  const legacyAdoption = { ...adopted, cycleRiskCapKrw: 0, confirmedTrailStop: 121, target1: 130 };
  const upgraded = intcAdoption([{ ...holding, tradableQuantity: 0 }], [entrySignal], [legacyAdoption], now, 8000000);
  assert.equal(upgraded.cycleRiskCapKrw, 80000);
  assert.equal(upgraded.requestId, legacyAdoption.requestId);
  assert.equal(upgraded.createdAt, legacyAdoption.createdAt);
  assert.equal(upgraded.confirmedTrailStop, 121); assert.equal(upgraded.target1, 130);
  assert.equal(legacyAdoption.cycleRiskCapKrw, 0, "preparation cannot mutate the live ledger");
  assert.equal(intcAdoption([holding], [entrySignal], [upgraded], now, 10000000), null, "never raise a previously fixed risk cap on restart");
  assert.throws(() => intcAdoption([holding], [], [legacyAdoption], now), /대조/);
  assert.throws(() => intcAdoption([{ ...holding, quantity: 31 }], [entrySignal], [legacyAdoption], now), /대조/);
  assert.throws(() => intcAdoption([holding], [entrySignal], [legacyAdoption], now, 0), /위험 한도/);
  assert.throws(() => intcAdoption([holding], [{ ...entrySignal, payload: { ...entrySignal.payload, conviction: null } }], [legacyAdoption], now), /등급/);
  assert.equal(intcAdoption([holding], [{ ...entrySignal, payload: { ...entrySignal.payload, conviction: "B" } }], [], now).cycleRiskCapKrw, 50000);
  assert.equal(intcAdoption([holding], [entrySignal], [adopted], now), null, "repeat adoption is idempotent");
  assert.throws(() => intcAdoption([{ ...holding, purchasePrice: 121 }], [entrySignal], [], now), /대조/);
  assert.throws(() => intcAdoption([{ ...holding, tradableQuantity: 31 }], [entrySignal], [], now), /수량/);
  assert.throws(() => intcAdoption([holding], [entrySignal, { ...entrySignal, receivedAt: new Date(now).toISOString(), payload: { ...entrySignal.payload, action: "SELL" } }], [], now), /매도 신호/);
  console.log("managed target tests OK: resting SL/TP, legacy/shared trims, persistence, fill/cancel races, concurrent signals, rejection, manual adoption preparation");
  await new Promise(resolve => setImmediate(resolve));
})().finally(() => { global.Date = RealDate; fs.rmSync(root, { recursive: true }); }).catch(error => { console.error(error); process.exitCode = 1; });
