"use strict";
const assert = require("node:assert/strict");
const { inspectUnknownOrders } = require("../src/executor/unknown-order-check");
const { SignalReceiptStore } = require("../src/executor/account-executor");
const { formatExecutorError } = require("../src/discord/order-discord");
const fs = require("node:fs"), path = require("node:path"), os = require("node:os");

(async () => {
  const record = { requestId: "lost-ack", receivedAt: "2026-10-21T13:41:00Z", payload: { exchange: "NASDAQ", ticker: "TEAM", action: "SELL" } };
  const receipts = new SignalReceiptStore(null);
  receipts.signal(record);
  receipts.attempt("KIWOOM", record, "UNKNOWN", Error("original timeout"));
  receipts.attempt("KIWOOM", record, "UNKNOWN", Error("guard refused retry"));
  assert.equal(receipts.attempt("KIWOOM", record).firstError, "original timeout");
  const now = Date.parse("2026-10-21T14:00:00Z");
  let queries = 0;
  const broker = { id: "KIWOOM", environment: "mock", tracker: { list: () => [] }, overseasClient: {
    getUsHistoricalExecutions: async scope => { assert.equal(scope.date, "20261021"); assert.equal(scope.symbol, "TEAM"); queries++; return []; },
    getUsOpenOrders: async scope => { assert.equal(scope.date, "20261021"); queries++; return []; },
    getUsBalance: async () => { queries++; return { holdings: [{ code: "TEAM", quantity: 5 }] }; },
  } };
  const result = await inspectUnknownOrders(broker, receipts, now);
  assert.equal(result[0].check.quantity, 5);
  assert.equal(result[0].check.reason, "BROKER_EVIDENCE_REVIEW");
  assert.equal(receipts.attempt("KIWOOM", record).status, "UNKNOWN", "empty lists are not proof of rejection");
  assert.equal(queries, 3);
  assert.deepEqual(await inspectUnknownOrders(broker, receipts, now + 1000), []);
  assert.equal(queries, 3, "throttle repeated queries");
  broker.overseasClient.getUsHistoricalExecutions = async () => { throw Error("read timeout"); };
  assert.equal((await inspectUnknownOrders(broker, receipts, now + 300001))[0].check.reason, "QUERY_FAILED");
  assert.equal(receipts.attempt("KIWOOM", record).status, "UNKNOWN");
  assert.deepEqual(await inspectUnknownOrders({ ...broker, environment: "live" }, receipts, now + 600001), []);
  broker.overseasClient.getUsHistoricalExecutions = async () => [{ orderNo: "123", symbol: "OTHER", side: "SELL" }];
  assert.equal((await inspectUnknownOrders(broker, receipts, now + 600001))[0].check.reason, "QUERY_FAILED");
  const text = formatExecutorError("timeout", Object.assign(Error("timeout"), { orderStatusUnknown: true }), record).text;
  assert.match(text, /접수 여부 미확정/);
  assert.doesNotMatch(text, /생성 안 됨/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unknown-notice-test-")), file = path.join(dir, "receipts.json");
  try {
    const store = new SignalReceiptStore(file);
    let sends = 0, finish;
    const first = store.notifyUnknownOnce("KIWOOM:id", () => { sends++; return new Promise(resolve => { finish = resolve; }); });
    assert.equal(await store.notifyUnknownOnce("KIWOOM:id", () => { sends++; }), false);
    finish({ id: "message" }); await first;
    assert.equal(await new SignalReceiptStore(file).notifyUnknownOnce("KIWOOM:id", () => { sends++; }), false);
    assert.equal(sends, 1);
    await assert.rejects(store.notifyUnknownOnce("KIWOOM:other", async () => { throw Error("send failed"); }));
    assert.equal(await store.notifyUnknownOnce("KIWOOM:other", async () => ({ id: "retry" })), true);
  } finally { if (fs.existsSync(file)) fs.unlinkSync(file); fs.rmdirSync(dir); }
  console.log("unknown-order-check tests OK · no orders sent");
})().catch(error => { console.error(error); process.exitCode = 1; });
