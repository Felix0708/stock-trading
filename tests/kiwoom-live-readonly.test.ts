"use strict";
const assert = require("node:assert/strict");
const { liveReadonlyBroker, checkLiveReadonly } = require("../scripts/kiwoom-live-readonly");

(async () => {
  const profile = { KIWOOM_ENV: "live", ACCOUNT_READ_ONLY: "true",
    ACCOUNT_LIVE_TRADING: "false", ACCOUNT_AUTO_TRADING: "false", ACCOUNT_EXECUTOR_ENABLED: "false" };
  const source = { KIWOOM_LIVE_APP_KEY: "synthetic", KIWOOM_LIVE_SECRET_KEY: "synthetic",
    KIS_LIVE_APP_KEY: "must-not-be-used", ACCOUNT_AUTO_TRADING: "true" };
  for (const key of Object.keys(profile)) {
    assert.throws(() => liveReadonlyBroker(source, { ...profile, [key]: "unsafe" }), /잠금/);
  }
  assert.throws(() => liveReadonlyBroker({ KIWOOM_MOCK_APP_KEY: "mock", KIWOOM_MOCK_SECRET_KEY: "mock" }, profile), /자격증명/);
  const broker = liveReadonlyBroker(source, profile);
  for (const apiId of ["ust20000", "ust20001", "ust20003", "ust31490"]) {
    assert.throws(() => broker.overseasClient.post("/api/us/ordr", { apiId }), /차단/);
  }
  assert.throws(() => broker.domesticClient.post("/api/dostk/ordr", { apiId: "kt10000" }), /차단/);
  let calls = 0;
  const fake = { domesticClient: { getDomesticAccountNumber: async () => { calls++; return "1234567890"; } },
    overseasClient: { getUsBalance: async () => { calls++; return { holdings: [] }; },
      post: async () => { calls++; return { d0_usd_fx_entr: "12345" }; } } };
  const result = await checkLiveReadonly(fake);
  assert.equal(calls, 3);
  assert.equal(result.ordersEnabled, false);
  assert.ok(!JSON.stringify(result).includes("12345"));
  for (const missing of [undefined, null, "", " ", "not-a-number"]) {
    fake.overseasClient.post = async () => ({ d0_usd_fx_entr: missing });
    await assert.rejects(checkLiveReadonly(fake), /검증/);
  }
  console.log("kiwoom-live-readonly tests passed");
})().catch(error => { console.error(error); process.exitCode = 1; });
