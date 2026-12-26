"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { writeAccountHealth, readAccountHealth, readAccountHealthDetails, healthReasons, accountPolicyDescription, historicalMockReview } = require("../src/executor/account-health");
const checkedAt = Date.parse("2026-10-06T17:30:00Z");
const pastOrder = { orderNo: "test", environment: "mock", market: "NYSE", side: "BUY", status: "ACCEPTED",
  createdAt: "2026-10-01T17:30:00Z", reconciliationRequired: true, orderQuantity: 5, filledQuantity: 0, remainingQuantity: 5, limitPrice: 100,
  orderCheck: { lastSuccessAt: new Date(checkedAt).toISOString(), reasonCode: "HISTORY_ONLY_REQUIRES_REVIEW" },
  openOrderEvidence: { capturedAt: new Date(checkedAt).toISOString(), reasonCode: "HISTORY_ONLY_REQUIRES_REVIEW", scope: "CURRENT", matchingOrderNumbers: 0 } };
const mockBroker = { id: "KIS", environment: "mock" };
assert.equal(historicalMockReview(pastOrder, mockBroker, checkedAt), true);
assert.equal(historicalMockReview(pastOrder, { ...mockBroker, environment: "live" }, checkedAt), false);
for (const patch of [
  { environment: "live" }, { status: "UNKNOWN" }, { status: "PARTIALLY_FILLED" }, { side: "SELL" }, { market: "KRX" },
  { createdAt: new Date(checkedAt).toISOString() }, { createdAt: "bad" }, { orderNo: "" }, { orderQuantity: 0 },
  { orderQuantity: 5.5 }, { filledQuantity: 1 }, { remainingQuantity: 4 }, { limitPrice: NaN }, { activeOrderNo: "replacement" },
  { cancelSubmitted: true }, { cancellation: { status: "UNKNOWN" } }, { retrySubmissionPending: true },
  { orderStyle: "BROKER_STOP" }, { orderStyle: "BROKER_TP" },
  { orderCheck: { ...pastOrder.orderCheck, reasonCode: "QUERY_FAILED" } }, { openOrderEvidence: null },
  { openOrderEvidence: { ...pastOrder.openOrderEvidence, matchingOrderNumbers: 1 } },
  { openOrderEvidence: { ...pastOrder.openOrderEvidence, capturedAt: "2000-01-01T00:00Z" } },
]) assert.equal(historicalMockReview({ ...pastOrder, ...patch }, mockBroker, checkedAt), false, JSON.stringify(patch));
assert.equal(historicalMockReview(pastOrder, mockBroker, checkedAt + 600001), false, "stale broker evidence remains alertable");
assert.equal(historicalMockReview(pastOrder, mockBroker, checkedAt - 1), false, "future evidence is invalid");
const datedOrder = { ...pastOrder,
  orderCheck: { ...pastOrder.orderCheck, reasonCode: "DATED_OPEN_ORDER_REQUIRES_REVIEW" },
  openOrderEvidence: { ...pastOrder.openOrderEvidence, reasonCode: "DATED_OPEN_ORDER_REQUIRES_REVIEW", scope: "ORDER_DATE", queryDate: "20261001", matchingOrderNumbers: 1 } };
assert.equal(historicalMockReview(datedOrder, { id: "KIWOOM", environment: "mock" }, checkedAt), true);
assert.equal(historicalMockReview({ ...datedOrder, openOrderEvidence: { ...datedOrder.openOrderEvidence, queryDate: "20260930" } }, { id: "KIWOOM", environment: "mock" }, checkedAt), false);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "account-health-"));
try {
  const now = 200_000;
  const healthy = { discordReady: true, initialized: true, workerAt: now, uncertainOrders: false };
  assert.deepEqual(readAccountHealth(dir, now), { registered: 0, healthy: true });
  writeAccountHealth("example-private-receipts.json", healthy, dir, now);
  assert.deepEqual(readAccountHealth(dir, now), { registered: 1, healthy: true });
  writeAccountHealth("example-private-receipts.json", { ...healthy, historicalReviewCount: 7 }, dir, now);
  assert.deepEqual(readAccountHealth(dir, now), { registered: 1, healthy: true }, "historical review is not a public connectivity outage");
  assert.equal(readAccountHealthDetails(dir, now)[0].historicalReviewCount, 7);
  assert.equal(readAccountHealth(dir, now + 45_001).healthy, false);
  for (const failure of [{ discordReady: false }, { initialized: false }, { workerAt: 1 }, { uncertainOrders: true }, { brokerQueriesHealthy: false }]) {
    writeAccountHealth("example-private-receipts.json", { ...healthy, ...failure }, dir, now);
    assert.equal(readAccountHealth(dir, now).healthy, false);
  }
  assert(!JSON.stringify(readAccountHealth(dir, now)).includes("private"));
  assert.deepEqual(healthReasons({ ...healthy, updatedAt: now, uncertainOrders: true }, now), ["ORDER_RECONCILIATION_REQUIRED"]);
  assert.deepEqual(healthReasons({ ...healthy, updatedAt: now, brokerQueriesHealthy: false }, now), ["BROKER_QUERY_FAILED"]);
  const detail = readAccountHealthDetails(dir, now);
  assert.equal(detail.length, 1);
  assert(detail[0].reasons.includes("BROKER_QUERY_FAILED"));
  const selective = [{ id: "KIWOOM", environment: "live", strategy: { id: "LA-4H-SELECTIVE-1.2" } }];
  assert.match(accountPolicyDescription(selective, false, true), /GO\/HALF·S\/A\/B.*HALF 주문수량 50%.*1,000만원/);
  assert(!accountPolicyDescription(selective, false, true).includes("축소 BUY"));
  assert.match(accountPolicyDescription([{ ...selective[0], strategy: { ...selective[0].strategy,
    partialExitPolicy: "2026-10-shared-stages" } }], false, true), /2026-10-shared-stages.*새 진입부터/);
  assert.match(accountPolicyDescription(selective, false, false), /OFF/);
  assert.match(accountPolicyDescription(selective, true, true), /읽기 전용.*잠금/);
  assert.match(accountPolicyDescription([{ id: "KIS", environment: "mock" }], false, true), /모의/);
  assert.match(accountPolicyDescription([{ id: "KIWOOM", environment: "live" }], false, true), /일반 정책/);
  const local = fs.mkdtempSync(path.join(os.tmpdir(), "local-health-"));
  try {
    const receipt = path.join(local, "test-receipts.json");
    fs.writeFileSync(path.join(local, ".env.account"), `ACCOUNT_SIGNAL_RECEIPT_FILE=${receipt}\nACCOUNT_EXECUTOR_NAME=Synthetic\nKIWOOM_ENV=mock\nACCOUNT_DISCORD_TOKEN=do-not-output\n`);
    writeAccountHealth(receipt, { ...healthy, brokerQueriesHealthy: false }, path.join(local, ".runtime"), now);
    const rows = require("../scripts/check-health").localHealth(local, now);
    assert.deepEqual(rows, [{ executor: "Synthetic (모의)", healthy: false, reasons: ["증권사 조회 장애"] }]);
    assert(!JSON.stringify(rows).includes("do-not-output"));
    fs.appendFileSync(path.join(local, ".env.account"), "EXECUTOR_KIWOOM_ENABLED=true\nKIWOOM_ORDER_STATE_FILE=orders.json\nEXECUTOR_KIS_ENABLED=false\nKIS_ORDER_STATE_FILE=unused-missing.json\n");
    fs.writeFileSync(path.join(local, "orders.json"), JSON.stringify({ orders: {
      old: { symbol: "TEST", market: "NASDAQ", createdAt: "2026-10-01T17:32:00Z", status: "ACCEPTED", reconciliationRequired: true,
        orderNo: "private-order-no", orderCheck: { reasonCode: "DATED_OPEN_ORDER_REQUIRES_REVIEW" } },
      current: { symbol: "CURRENT", status: "FILLED", reconciliationRequired: false },
    } }));
    writeAccountHealth(receipt, { ...healthy, uncertainOrders: true }, path.join(local, ".runtime"), now);
    const diagnostic = require("../scripts/check-health").localHealth(local, now)[0];
    assert.equal(diagnostic.healthy, false, "details never clear an unresolved order warning");
    assert.equal(diagnostic.orders.length, 1);
    assert.match(diagnostic.orders[0], /키움 TEST.*2026-10-01.*최종 종료 증빙 없음/);
    assert(!JSON.stringify(diagnostic).includes("private-order-no"));
    assert(!JSON.stringify(readAccountHealth(path.join(local, ".runtime"), now)).includes("TEST"), "details stay local only");
    fs.writeFileSync(path.join(local, "orders.json"), "broken");
    assert.match(require("../scripts/check-health").localHealth(local, now)[0].orders[0], /장부 읽기 실패/);
  } finally { fs.rmSync(local, { recursive: true, force: true }); }
  writeAccountHealth("example-private-receipts.json", healthy, dir, now);
  assert.equal(readAccountHealth(dir, now - 1).healthy, false);
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, "{broken");
  assert.equal(readAccountHealth(dir, now).healthy, false);
  // Operator-stopped executor with no uncertain orders does not poison active /health,
  // but an unresolved order or non-graceful stop still fails health.
  const stopDir = fs.mkdtempSync(path.join(os.tmpdir(), "account-health-stop-"));
  try {
    writeAccountHealth("active-receipts.json", healthy, stopDir, now);
    writeAccountHealth("paused-live-receipts.json", { ...healthy, stoppedByOperator: true }, stopDir, now - 999_999);
    assert.deepEqual(readAccountHealth(stopDir, now), { registered: 1, healthy: true });
    assert.deepEqual(healthReasons({ ...healthy, stoppedByOperator: true }, now + 999_999), ["STOPPED_BY_OPERATOR"]);
    writeAccountHealth("paused-live-receipts.json", { ...healthy, stoppedByOperator: true, uncertainOrders: true }, stopDir, now - 999_999);
    assert.deepEqual(readAccountHealth(stopDir, now), { registered: 2, healthy: false }, "uncertain orders cannot be masked by operator stop");
    writeAccountHealth("active-receipts.json", { ...healthy, stoppedByOperator: true }, stopDir, now);
    writeAccountHealth("paused-live-receipts.json", { ...healthy, stoppedByOperator: true }, stopDir, now);
    assert.deepEqual(readAccountHealth(stopDir, now), { registered: 0, healthy: true }, "all stopped leaves zero active executors");
  } finally { fs.rmSync(stopDir, { recursive: true, force: true }); }
  console.log("account-health test OK: stale, Discord loss, stalled worker, uncertain orders, private data");
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
