"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { loadManualOrders, manualOrderSnapshot, cashAfterReservations } = require("../src/trading/manual-open-orders");
const { resumeOpenOrders } = require("../scripts/kiwoom-live-readiness");
const confirmed = [{ owner: "MANUAL", date: "20261002", exchange: "NY", orderNo: "000123", symbol: "TEST", side: "BUY", orderQuantity: 10, limitPrice: 20 }];
const history = () => [{ ...confirmed[0], brokerLimitPrice: 20, brokerOrderType: "00", filledQuantity: 0, remainingQuantity: 10, rawStatus: "접수" }];
const open = () => [{ date: "20261002", orderNo: "123", symbol: "TEST", side: "BUY", remainingQuantity: 10, limitPrice: 20 }];
const makeClient = (h = history(), o = open()) => ({ getUsHistoricalExecutions: async () => h, getUsOpenOrders: async () => o });
(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "manual-order-check-")), file = path.join(dir, "manual.json");
  try {
    fs.writeFileSync(file, JSON.stringify(confirmed)); assert.deepEqual(loadManualOrders(file), confirmed);
    for (const bad of [[...confirmed, ...confirmed], [{ ...confirmed[0], owner: "BOT" }], [{ ...confirmed[0], side: "SELL" }], [{ ...confirmed[0], limitPrice: -1 }], {}]) {
      fs.writeFileSync(file, JSON.stringify(bad)); assert.throws(() => loadManualOrders(file));
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const before = JSON.stringify(confirmed), snapshot = await manualOrderSnapshot(makeClient(), confirmed);
  assert.equal(snapshot.pending.length, 1); assert.equal(JSON.stringify(confirmed), before, "no adoption or mutation");
  assert.equal(resumeOpenOrders(open(), [], Date.now(), snapshot.pending), "MATCHED_WITH_CONFIRMED_MANUAL");
  assert.throws(() => resumeOpenOrders([{ ...open()[0], limitPrice: 21 }], [], Date.now(), snapshot.pending));
  await assert.rejects(manualOrderSnapshot(makeClient(), confirmed, [{ orderNo: "123" }]), /충돌/);
  for (const changed of [{ symbol: "OTHER" }, { date: "20261001" }, { orderQuantity: 11 }, { brokerLimitPrice: 21 },
    { brokerOrderType: "35" }, { remainingQuantity: null }, { filledQuantity: 1 }, { remainingQuantity: 0 },
    { remainingQuantity: 0, rawStatus: "취소접수" }]) {
    await assert.rejects(manualOrderSnapshot(makeClient([{ ...history()[0], ...changed }], []), confirmed));
  }
  await assert.rejects(manualOrderSnapshot(makeClient([], []), confirmed), /불일치/);
  await assert.rejects(manualOrderSnapshot(makeClient([...history(), ...history()], []), confirmed));
  await assert.rejects(manualOrderSnapshot(makeClient(history(), [...open(), ...open()]), confirmed), /중복/);
  await assert.rejects(manualOrderSnapshot(makeClient(history(), [{ ...open()[0], orderNo: "999" }]), confirmed), /목록 밖/);
  await assert.rejects(manualOrderSnapshot(makeClient(history(), [{ ...open()[0], date: "20261003" }]), confirmed), /목록 밖/, "no reused order number across dates");
  const absent = await manualOrderSnapshot(makeClient(history(), []), confirmed);
  assert.equal(absent.pending[0].remainingQuantity, 10, "not in today query is not terminal evidence");
  const partial = await manualOrderSnapshot(makeClient([{ ...history()[0], filledQuantity: 4, remainingQuantity: 6 }], [{ ...open()[0], remainingQuantity: 6 }]), confirmed);
  assert.equal(partial.pending[0].remainingQuantity, 6); assert.notEqual(partial.digest, snapshot.digest);
  for (const terminal of [{ filledQuantity: 10, rawStatus: "체결" }, { filledQuantity: 4, rawStatus: "취소완료" }]) {
    assert.equal((await manualOrderSnapshot(makeClient([{ ...history()[0], ...terminal, remainingQuantity: 0 }], []), confirmed)).pending.length, 0);
  }
  for (const terminal of [{ filledQuantity: 0, rawStatus: "무효주문" }, { filledQuantity: 4, rawStatus: "부분체결" }]) {
    const row = { ...history()[0], ...terminal, remainingQuantity: 0 };
    const queries = [];
    const client = { getUsHistoricalExecutions: async () => [row], getUsOpenOrders: async (query) => { queries.push(query); return []; } };
    const ended = await manualOrderSnapshot(client, confirmed);
    assert.equal(ended.pending.length, 0, "zero remaining is not an outstanding cash reservation");
    assert.equal(cashAfterReservations(1000, 1000, ended.pending, [], 0), 1000);
    assert.equal(queries[0].date, confirmed[0].date, "cross-check the original order date, not just today");
    assert.equal(queries[0].symbol, "TEST");
    assert.equal(row.filledQuantity, terminal.filledQuantity, "never invent fills or change broker history");
    assert.equal((await manualOrderSnapshot({ getUsHistoricalExecutions: async () => [row],
      getUsOpenOrders: async query => query?.date ? [{ ...open()[0], remainingQuantity: 0 }] : [] }, confirmed)).pending.length, 0);
    await assert.rejects(manualOrderSnapshot(makeClient([row], open()), confirmed), /종료.*미체결/);
    await assert.rejects(manualOrderSnapshot({ getUsHistoricalExecutions: async () => [row],
      getUsOpenOrders: async query => query?.date ? [] : open() }, confirmed), /목록 밖/, "current open conflict still blocks");
    await assert.rejects(manualOrderSnapshot(makeClient([row], [{ ...open()[0], remainingQuantity: null }]), confirmed), /종료.*미체결/);
    await assert.rejects(manualOrderSnapshot(makeClient([row], [open()[0], open()[0]]), confirmed), /종료.*미체결/);
    await assert.rejects(manualOrderSnapshot({ getUsHistoricalExecutions: async () => [row],
      getUsOpenOrders: async () => { throw Error("query unavailable"); } }, confirmed), /query unavailable/);
    await assert.rejects(manualOrderSnapshot(makeClient([row], null), confirmed), /형식/);
  }
  for (const terminal of [{ filledQuantity: 0, rawStatus: "부분체결" }, { filledQuantity: 4, rawStatus: "취소요청" },
    { filledQuantity: 0, rawStatus: "무효주문 대기" }, { filledQuantity: 4, rawStatus: "알 수 없음" }]) {
    await assert.rejects(manualOrderSnapshot(makeClient([{ ...history()[0], ...terminal, remainingQuantity: 0 }], []), confirmed), /종료 증빙/);
  }
  assert.equal(cashAfterReservations(800, 1000, snapshot.pending, [], 0), 800, "no double subtraction from buying power");
  assert.equal(cashAfterReservations(1000, 1000, snapshot.pending, [], .01), 798, "D4 cash cap includes cost buffer");
  assert.equal(cashAfterReservations(10, 100, snapshot.pending, [], 0), 0);
  assert.equal(cashAfterReservations(800, 1000, snapshot.pending, [{ side: "BUY", status: "ACCEPTED", remainingQuantity: 3, limitPrice: 100 }], 0), 500);
  assert.throws(() => cashAfterReservations(800, undefined, snapshot.pending, [], 0));
  assert.throws(() => cashAfterReservations(800, 1000, snapshot.pending, [{ side: "BUY", status: "UNKNOWN" }], 0));
  console.log("manual coexistence PASS: exact ownership, partial/terminal evidence, ambiguity, cash caps; no broker writes");
})().catch(e => { console.error(e); process.exitCode = 1; });
