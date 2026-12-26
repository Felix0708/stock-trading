"use strict";
const assert = require("node:assert/strict"), fs = require("node:fs"), vm = require("node:vm");
const { stripTypeScriptTypes } = require("node:module");
const code = stripTypeScriptTypes(fs.readFileSync(require.resolve("../src/app/bot.ts"), "utf8"));
const extract = name => code.match(new RegExp(`^(?:async )?function ${name}\\([\\s\\S]*?^}`, "m"))[0];
async function main() {
  assert(!/ACCOUNT_NEUTRAL_SIGNAL_SERVER|submitPaperOrder|submitPaperTestOrder|OrderTracker|startScheduledPaperExitScheduler/.test(code));
  assert(!/\.(?:place\w*Order|cancel\w*Order)\(/.test(code), "signal server has no direct broker mutation calls");
  const startup = extract("main");
  const inactive: any = { WEBHOOK_ENABLED: false };
  vm.createContext(inactive);
  vm.runInContext(["checkAlertRegistrySync", "startAlertRegistryScheduler", "startSignalReports", "startWebhookReceiver"].map(extract).join("\n"), inactive);
  assert.equal(await inactive.checkAlertRegistrySync(), false);
  inactive.startAlertRegistryScheduler();
  inactive.startSignalReports();
  await inactive.startWebhookReceiver();
  assert(startup.indexOf("startTradingController();") < startup.indexOf("await startWebhookReceiver();"), "gate ready before intake/replay begins");
  const historical = { buyApprovals: { old: {} }, scheduledPaperExits: { old: { status: "SCHEDULED" } }, deferredUsEntries: { old: {} } };
  const sent = [], studies = [];
  let options;
  const sandbox: any = {
    console: { log() {}, error() {} }, process: { env: { ACCOUNT_NEUTRAL_SIGNAL_SERVER: "false", PAPER_ORDER_TEST_ENABLED: "true" } },
    ROOT: "/synthetic", STATE_FILE: "/synthetic/state.json", TRADING_MODE: "PAPER_AUTO", TRADING_STATE_FILE: "trade.json", TRADING_DECISION_LOG_FILE: "decisions.jsonl",
    fs: { existsSync: () => true, readFileSync: () => JSON.stringify(historical) }, path: require("node:path"),
    TradeController: class { constructor(value) { options = value; } status() { return { mode: "PAPER_AUTO" }; } evaluate() { return { verdict: "PAPER_ENTRY" }; } },
    recordAlertReceipt: () => false, updateWatchlist: async () => {}, saveState: () => { throw Error("unexpected state write"); },
    SIGNAL_POLICY_HASH: "test", recordForwardStudy: (_path, _record, flags) => studies.push(flags),
    formatWebhookRecord: () => ({ targetChannels: ["signal"] }), SIGNAL_MARKETS: [], findTextChannelByName: () => ({}),
    sendFormattedWebhook: async (_channel, content) => sent.push(content),
  };
  vm.createContext(sandbox);
  vm.runInContext(["loadState", "startTradingController", "publishWebhookRecord"].map(extract).join("\n"), sandbox);
  sandbox.state = sandbox.loadState();
  for (const key of Object.keys(historical)) assert.equal(JSON.stringify(sandbox.state[key]), JSON.stringify(historical[key]), "old records preserved, not executed");
  sandbox.startTradingController();
  assert.equal(options.accountNeutral, true, "old environment toggle cannot re-enable direct orders");
  for (const replayOnly of [false, true]) for (const paper_order_test of [false, true]) {
    await sandbox.publishWebhookRecord({ payload: { action: "BUY", paper_order_test } }, { replayOnly });
  }
  assert.equal(sent.length, 4); assert.equal(studies.filter(s => s.recovered).length, 2);
  console.log("signal-server boundary OK: forwarding/replay only, legacy queues preserved and inert");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
