"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { writeAccountHealth, readAccountHealth, readAccountHealthDetails, healthReasons, accountPolicyDescription } = require("../src/executor/account-health");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "account-health-"));
try {
  const now = 200_000;
  const healthy = { discordReady: true, initialized: true, workerAt: now, uncertainOrders: false };
  assert.deepEqual(readAccountHealth(dir, now), { registered: 0, healthy: true });
  writeAccountHealth("example-private-receipts.json", healthy, dir, now);
  assert.deepEqual(readAccountHealth(dir, now), { registered: 1, healthy: true });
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
  } finally { fs.rmSync(local, { recursive: true, force: true }); }
  writeAccountHealth("example-private-receipts.json", healthy, dir, now);
  assert.equal(readAccountHealth(dir, now - 1).healthy, false);
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, "{broken");
  assert.equal(readAccountHealth(dir, now).healthy, false);
  console.log("account-health test OK: stale, Discord loss, stalled worker, uncertain orders, private data");
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
