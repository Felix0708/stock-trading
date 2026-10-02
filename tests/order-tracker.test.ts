"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { OrderTracker } = require("../src/trading/order-tracker");

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "order-tracker-"));
const file = path.join(directory, "orders.json");
try {
  const first = new OrderTracker(file);
  first.record({ orderNo: "000000001", symbol: "AAPL", status: "ACCEPTED" });
  assert.equal(first.pending().length, 1);
  const restarted = new OrderTracker(file);
  assert.equal(restarted.list()[0].symbol, "AAPL");
  const staleState = JSON.parse(fs.readFileSync(file, "utf8"));
  staleState.orders["000000001"].market = "NASDAQ";
  staleState.orders["000000001"].updatedAt = "2026-08-17T17:30:00.000Z";
  staleState.orders["000000001"].createdAt = "2026-08-17T17:30:00.000Z";
  fs.writeFileSync(file, `${JSON.stringify(staleState, null, 2)}\n`);
  const unresolved = restarted.markPreviousDayOrdersForReconciliation(new Date("2026-08-19T07:00:00.000Z"));
  assert.deepEqual(unresolved.map((order) => order.status), ["ACCEPTED"]);
  assert.equal(unresolved[0].reconciliationRequired, true);
  assert.equal(restarted.pending().length, 1);
  assert.deepEqual(restarted.unnotifiedPending(), []);
  restarted.record({ orderNo: "000000002", symbol: "MSFT", status: "ACCEPTED" });
  const newlyRecovered = restarted.unnotifiedPending();
  assert.deepEqual(newlyRecovered.map((order) => order.symbol), ["MSFT"]);
  restarted.markRecoveryNotified(newlyRecovered);
  assert.deepEqual(new OrderTracker(file).unnotifiedPending(), []);
  restarted.record({ orderNo: "000000002", status: "FILLED", filledQuantity: 1 });
  restarted.record({ orderNo: "000000001", status: "FILLED", filledQuantity: 1 });
  assert.equal(new OrderTracker(file).pending().length, 0);
  assert.equal(new OrderTracker(file).list()[0].filledQuantity, 1);
  const firstDay = restarted.record({ orderNo: "same", requestId: "day1", market: "KRX", symbol: "005930", status: "FILLED", filledQuantity: 2 });
  assert(firstDay.createdAt);
  assert.equal(restarted.record({ ...firstDay, statusMessageId: "message" }).createdAt, firstDay.createdAt);
  const secondDay = restarted.record({ orderNo: "same", requestId: "day2", market: "NASDAQ", symbol: "TEST", status: "ACCEPTED", filledQuantity: 0 });
  assert.notEqual(firstDay.storageKey, secondDay.storageKey);
  restarted.record({ ...secondDay, status: "FILLED", filledQuantity: 3 });
  assert.equal(restarted.list().find(o => o.requestId === "day1").filledQuantity, 2);
  assert.equal(restarted.list().find(o => o.requestId === "day2").filledQuantity, 3);
  const old = restarted.record({ orderNo:"old", requestId:"old-signal", symbol:"TEST", market:"NASDAQ", environment:"mock", side:"BUY", createdAt:"2026-01-01T12:00:00Z", status:"ACCEPTED", reconciliationRequired:true, filledQuantity:0, remainingQuantity:2 });
  assert.throws(()=>restarted.closeByOperator(String(old.storageKey),Number(old.revision)-1));
  const closed=restarted.closeByOperator(String(old.storageKey),Number(old.revision));
  assert.equal(closed.status,"CLOSED");assert.equal(closed.filledQuantity,0);
  assert.equal(closed.reconciliationRequired,false);
  assert(!restarted.pending().some(o=>o.requestId==="old-signal"));
  assert(!restarted.markPreviousDayOrdersForReconciliation().some(o=>o.requestId==="old-signal"));
  assert.equal((closed.operatorClosure as any).brokerTerminalReason,null);
  assert.equal((closed.operatorClosure as any).previousRemainingQuantity,2);
  assert.throws(()=>restarted.closeByOperator(String(closed.storageKey),Number(closed.revision)));
  console.log("order-tracker test OK");
} finally {
  fs.rmSync(directory, { recursive: true, force: true });
}
