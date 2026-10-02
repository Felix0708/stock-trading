"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { loadAccountCredentials } = require("../scripts/account-credentials.cjs");
const { marketReader, parseDirectory, instrumentMetadata, stateIsolation } = require("../scripts/kiwoom-live-readiness");
const now = Date.UTC(2026, 8, 29, 17);
const dir = "Symbol|Security Name|Test Issue|ETF\nCOMMON|Example Common Stock|N|N\nNOTE|Example Notes|N|N\nPREF|Example Preferred Common Stock|N|N\nFUND|Example Fund Common Stock|N|N\nFile Creation Time: 0929202612:11|||";
const rows = parseDirectory(dir, now);
assert.throws(() => parseDirectory(dir, now + 5 * 86400000), /갱신일/);
assert.throws(() => parseDirectory("<html>failure</html>", now));
const catalog = rows.map(r => ({ stk_cd: r.Symbol, upgb: "Synthetic industry", isEtf: "N" }));
const directories = [{ rows, source: "https://example.com/synthetic" }];
const metadata = instrumentMetadata(catalog, directories, now);
const { holdingOnlyMetadata } = require("../scripts/kiwoom-live-readiness");
const accountOnly = holdingOnlyMetadata([{ stk_cd: "MANUAL", upgb: "", isEtf: "N" }], ["COMMON", "MANUAL"], metadata, now);
assert.deepEqual(accountOnly.COMMON, metadata.COMMON);
assert.equal(accountOnly.MANUAL.kind, "OTHER");
assert.equal(accountOnly.MANUAL.holdingOnly, true); assert.equal(accountOnly.MANUAL.sectorUnverified, true);
assert.throws(() => holdingOnlyMetadata([], ["MANUAL"], {}, now));
assert.equal(metadata.COMMON.kind, "STOCK");
for (const s of ["NOTE", "PREF", "FUND"]) assert.equal(metadata[s].kind, "OTHER");
assert.throws(() => instrumentMetadata([{ ...catalog[0], upgb: "" }], directories, now), /없음/);
assert.throws(() => instrumentMetadata(catalog, [...directories, ...directories], now), /중복/);
const reader = marketReader({ KIWOOM_LIVE_APP_KEY: "synthetic", KIWOOM_LIVE_SECRET_KEY: "synthetic" });
for (const apiId of ["ust20000", "ust20001", "ust20003"]) assert.throws(() => reader.post("/api/us/ordr", { apiId }), /차단/);
assert.throws(() => reader.post("/api/us/acnt", { apiId: "ust31490" }), /차단/);
assert.throws(() => stateIsolation({ KIWOOM_ORDER_STATE_FILE: "kiwoom-orders.json" }, {}), /분리/);
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "credentials-test-"));
try {
  const file = path.join(temp, "fixture.env");
  fs.writeFileSync(file, "KIWOOM_LIVE_APP_KEY=synthetic\nACCOUNT_AUTO_TRADING=true\nACCOUNT_LIVE_TRADING=true\nSTOCK_BRIEFING_TOKEN=secret-not-inherited\nACCOUNT_ORDER_CHANNEL=mock-only\n");
  const env = loadAccountCredentials({ ACCOUNT_CREDENTIALS_FILE: file, ACCOUNT_AUTO_TRADING: "false", ACCOUNT_LIVE_TRADING: "false" });
  assert.equal(env.KIWOOM_LIVE_APP_KEY, "synthetic");
  assert.equal(env.ACCOUNT_AUTO_TRADING, "false"); assert.equal(env.ACCOUNT_LIVE_TRADING, "false");
  assert.equal(env.STOCK_BRIEFING_TOKEN, undefined); assert.equal(env.ACCOUNT_ORDER_CHANNEL, undefined);
  assert.equal(loadAccountCredentials({ ACCOUNT_CREDENTIALS_FILE: file, KIWOOM_LIVE_APP_KEY: "explicit" }).KIWOOM_LIVE_APP_KEY, "explicit");
} finally { fs.rmSync(temp, { recursive: true, force: true }); }
console.log("kiwoom-live-readiness tests passed");
// Only pure authorization validation is exercised. Never run the live entry point.
const { approvedFirstStart, CONFIRMATION } = require("../scripts/kiwoom-live-first-start");
const profile = { ACCOUNT_EXECUTOR_ENABLED: "false", ACCOUNT_READ_ONLY: "true", ACCOUNT_LIVE_TRADING: "false", ACCOUNT_AUTO_TRADING: "false", KIWOOM_ENV: "live", EXECUTOR_KIS_ENABLED: "false" };
const report = { status: "PREPARED_NOT_ACTIVE", checkedAt: new Date(now).toISOString(), ordersEnabled: false,
  calculatedPolicyHash: "synthetic-hash", todayOpenOrders: "NONE_IN_TODAY_QUERY" };
for (const key of ["stateIsolation", "accountLookup", "usBalance", "usCash", "discordRoutingAndPermissions", "strategyConfig", "holdingsMetadata", "freshTwoSidedQuotes", "noMarginBuyingPowerQuery"]) report[key] = "PASS";
assert.throws(() => approvedFirstStart(profile, report, "synthetic-hash", "", now), /문구/);
assert.throws(() => approvedFirstStart(profile, report, "changed-hash", CONFIRMATION, now), /재검토/);
assert.throws(() => approvedFirstStart(profile, report, "synthetic-hash", CONFIRMATION, now + 300001), /갱신/);
assert.throws(() => approvedFirstStart(profile, { ...report, holdingsMetadata: "INCOMPLETE" }, "synthetic-hash", CONFIRMATION, now), /갱신/);
assert.equal(approvedFirstStart(profile, report, "synthetic-hash", CONFIRMATION, now).ACCOUNT_LIVE_TRADING, "true");
assert.equal(profile.ACCOUNT_LIVE_TRADING, "false"); // Input and saved profile stay locked.
console.log("first-start pure confirmation guards passed; live entry point NOT run");

const { approvedResume } = require("../scripts/kiwoom-live-first-start");
const { resumeState, stateDigest, resumeOpenOrders, readinessFailureMessage } = require("../scripts/kiwoom-live-readiness");
assert.throws(() => resumeOpenOrders([
  { orderNo: "private-number-1", symbol: "ZETA", side: "BUY", remainingQuantity: 22 },
  { orderNo: "private-number-2", symbol: "ZETA", side: "BUY", remainingQuantity: 23 },
], []), error => {
  const message = readinessFailureMessage(error);
  assert.match(message, /ZETA 매수 2건·잔량 45주/);
  assert(!message.includes("private-number"));
  assert.match(message, /실행은 시작되지 않았습니다/);
  return true;
});
assert(!readinessFailureMessage(Error("secret-token account-number")).includes("secret-token"));
assert(!readinessFailureMessage({ code: "UNMATCHED_OPEN_ORDERS", openOrderSummary: [{ symbol: "secret\naccount", side: "BUY", remainingQuantity: 1 }] }).includes("secret"));
const resumeDir = fs.mkdtempSync(path.join(os.tmpdir(), "resume-state-"));
try {
  const env = { ACCOUNT_SIGNAL_RECEIPT_FILE: path.join(resumeDir, "receipts.json"), KIWOOM_ORDER_STATE_FILE: path.join(resumeDir, "orders.json") };
  const state = { requestIds: ["consumed"], messageIds: ["message"], pending: {}, deferred: { saved: { value: true } }, inbox: {}, attempts: {}, signals: {}, partialExits: {}, invalidations: {},
    autoTrading: false, environments: { KIWOOM: "live" }, selective: { stopped: true, dailyStopped: true, initialBudgetKrw: 1 } };
  fs.writeFileSync(env.ACCOUNT_SIGNAL_RECEIPT_FILE, JSON.stringify(state));
  const before = fs.readFileSync(env.ACCOUNT_SIGNAL_RECEIPT_FILE, "utf8"), digest = stateDigest(env);
  assert.deepEqual(resumeState(env).receipts, state);
  assert.equal(resumeOpenOrders([], []), "MATCHED_TO_LEDGER");
  const order = { orderNo: "1", environment: "live", symbol: "TEST", side: "BUY", status: "ACCEPTED", orderQuantity: 2, createdAt: new Date(now).toISOString() };
  const open = [{ orderNo: "001", symbol: "TEST", side: "BUY", remainingQuantity: 2 }];
  assert.equal(resumeOpenOrders(open, [order], now), "MATCHED_TO_LEDGER");
  for (const invalid of [[], [{ ...order, side: "SELL" }], [{ ...order, environment: "mock" }], [{ ...order, createdAt: "2000-01-01" }], [order, order]]) assert.throws(() => resumeOpenOrders(open, invalid, now), /미체결/);
  assert.throws(() => resumeOpenOrders([{ ...open[0], remainingQuantity: 3 }], [order], now));
  const checked = { ...report, status: "PREPARED_RESUME_NOT_ACTIVE", stateDigest: digest, savedAutoTrading: false, savedLossStop: true, resumeOpenOrders: "MATCHED_TO_LEDGER" };
  const approved = approvedResume(profile, checked, "synthetic-hash", digest, now);
  assert.equal(approved.ACCOUNT_AUTO_TRADING, "false");
  assert.equal(approved.ACCOUNT_LIVE_TRADING, "true");
  assert.equal(profile.ACCOUNT_LIVE_TRADING, "false");
  assert.equal(fs.readFileSync(env.ACCOUNT_SIGNAL_RECEIPT_FILE, "utf8"), before);
  assert.equal(approvedResume(profile, { ...checked, savedAutoTrading: true }, "synthetic-hash", digest, now).ACCOUNT_AUTO_TRADING, "true");
  assert.equal(approvedResume(profile, { ...checked, resumeOpenOrders: "MATCHED_WITH_CONFIRMED_MANUAL" }, "synthetic-hash", digest, now).ACCOUNT_LIVE_TRADING, "true");
  assert.throws(() => approvedResume(profile, checked, "changed", digest, now));
  assert.throws(() => approvedResume(profile, checked, "synthetic-hash", digest, now + 300001));
  assert.throws(() => approvedResume(profile, { ...checked, resumeOpenOrders: "UNMATCHED" }, "synthetic-hash", digest, now));
  fs.writeFileSync(env.ACCOUNT_SIGNAL_RECEIPT_FILE, JSON.stringify({ ...state, autoTrading: true }));
  assert.throws(() => approvedResume(profile, checked, "synthetic-hash", stateDigest(env), now));
  fs.writeFileSync(env.ACCOUNT_SIGNAL_RECEIPT_FILE, JSON.stringify({ ...state, attempts: { test: { status: "ACCEPTED" } } }));
  assert.throws(() => resumeState(env), /장부 누락/);
  fs.writeFileSync(env.ACCOUNT_SIGNAL_RECEIPT_FILE, JSON.stringify(state));
  fs.writeFileSync(env.KIWOOM_ORDER_STATE_FILE, JSON.stringify({ revision: 1, orders: { test: order } }));
  assert.equal(resumeState(env).orders.length, 1);
  fs.writeFileSync(env.KIWOOM_ORDER_STATE_FILE, JSON.stringify({ revision: 1, orders: { test: { ...order, environment: "mock" } } }));
  assert.throws(() => resumeState(env), /식별/);
  fs.writeFileSync(env.ACCOUNT_SIGNAL_RECEIPT_FILE, "{broken");
  assert.throws(() => resumeState(env));
} finally { fs.rmSync(resumeDir, { recursive: true, force: true }); }

const { policyFingerprint } = require("../src/trading/policy-study");
const policyEnv = { ACCOUNT_CREDENTIALS_FILE: "synthetic" }, baseline = policyFingerprint(policyEnv), readFile = fs.readFileSync;
assert.notEqual(policyFingerprint({ ...policyEnv, ACCOUNT_MANUAL_ONLY_SYMBOLS: "INTC" }), baseline, "manual scope included in policy approval");
for (const changed of ["order-tracking.ts", "order-tracker.ts", "market-calendar.ts", "kis-client.ts", "policy-study.ts", "kiwoom-live-readiness.ts", "start-kiwoom-live-resume.sh"]) {
  try {
    fs.readFileSync = (file, ...args) => { const value = readFile(file, ...args); return path.basename(String(file)) === changed ? Buffer.concat([Buffer.from(value), Buffer.from("\n// changed")]) : value; };
    assert.notEqual(policyFingerprint(policyEnv), baseline, changed);
  } finally { fs.readFileSync = readFile; }
}
console.log("resume guards: OFF/loss/dedup preserved, drift/corruption/foreign orders rejected; policy coverage PASS; no live entry invoked");

// Entire resume flow in an isolated VM: no actual files, broker, Discord or executor.
async function testPromptlessResume() {
  const source = fs.readFileSync(path.resolve(__dirname, "../scripts/kiwoom-live-first-start.ts"), "utf8");
  async function run({ auto = false, tty = true, hash = "synthetic-hash", digest = "saved", failure = false, upgrade = false } = {}) {
    let starts = 0, writes = 0;
    const adopted = { requestId: "adopted", filledQuantity: 32, fillPrice: 120.16, stopPrice: 114.74,
      target1: 129.77, target2: 137.46, cycleRiskCapKrw: 100000 };
    const syntheticProfile = { ...profile, ACCOUNT_SIGNAL_RECEIPT_FILE: "synthetic-receipts", KIWOOM_ORDER_STATE_FILE: "synthetic-orders" };
    const checked = { ...report, checkedAt: new Date().toISOString(), status: "PREPARED_RESUME_NOT_ACTIVE", savedAutoTrading: auto,
      savedLossStop: true, stateDigest: "saved", resumeOpenOrders: "MATCHED_TO_LEDGER" };
    const processFixture = { argv: ["node", "synthetic", "--resume"], env: {} as Record<string, string>, stdin: { isTTY: tty }, stdout: { isTTY: tty } };
    const fixture: { exports: { main?: () => Promise<void> } } = { exports: {} };
    const dependencies = {
      "node:fs": { readFileSync: file => file === ".env.account.live" ? Object.entries(syntheticProfile).map(([k, v]) => `${k}=${v}`).join("\n") : "", existsSync: () => true },
      "node:util": require("node:util"),
      "./account-credentials.cjs": { loadAccountCredentials: env => env },
      "../src/trading/policy-study": { policyFingerprint: () => hash },
      "./kiwoom-live-readiness": { main: async options => { assert.equal(options.resume, true); if (failure) throw Error("synthetic lookup failure"); return checked; }, stateIsolation: () => "PASS", stateDigest: () => digest },
      "./kiwoom-adopt-intc": { prepareIntcAdoption: async (_profile, options) => { assert.equal(options.existingOnly, true); return upgrade ? adopted : null; } },
      "../src/trading/order-tracker": { OrderTracker: class { list() { return [{ ...adopted, cycleRiskCapKrw: 0 }]; } record(row) { assert.equal(row, adopted); writes++; } } },
      "../src/executor/account-executor": { start: async () => { starts++; }, SignalReceiptStore: class {
        state = { autoTrading: auto, selective: { initialBudgetKrw: 10000000, stopped: true }, partialExits: { TP1: "FILLED" } };
        resetPartialExits() { throw Error("Existing adoption must not reset consumed exits"); }
        write() { assert.equal(this.state.autoTrading, auto); assert.equal(this.state.selective.stopped, true); assert.equal(this.state.partialExits.TP1, "FILLED"); }
      } },
    };
    require("node:vm").runInNewContext(source, { module: fixture, process: processFixture, console: { log: () => {} },
      require: name => { if (!(name in dependencies)) throw Error(`Unexpected dependency (no prompt allowed): ${name}`); return dependencies[name]; } });
    try {
      await fixture.exports.main();
      assert.equal(starts, 1);
      assert.equal(processFixture.env.ACCOUNT_AUTO_TRADING, String(auto));
      assert.equal(processFixture.env.ACCOUNT_LIVE_TRADING, "true");
      assert.equal(writes, upgrade ? 1 : 0);
    } catch (error) { assert.equal(starts, 0); assert.equal(writes, 0); assert.equal(processFixture.env.ACCOUNT_LIVE_TRADING, undefined); throw error; }
  }
  await run();
  await run({ auto: true });
  await run({ upgrade: true });
  await run({ upgrade: true, auto: true });
  await assert.rejects(run({ upgrade: true, digest: "changed" }), /장부/);
  await assert.rejects(run({ tty: false }), /터미널/);
  await assert.rejects(run({ hash: "changed" }), /재검토/);
  await assert.rejects(run({ digest: "changed" }), /장부/);
  await assert.rejects(run({ failure: true }), /synthetic lookup failure/);
  console.log("promptless resume VM PASS: no prompt, OFF retained, TTY/preflight/hash/digest guards; no real executor invoked");
}
testPromptlessResume().catch(error => { console.error(error); process.exitCode = 1; });
