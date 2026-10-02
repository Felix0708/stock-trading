"use strict";

// No executor, Discord login, order state, or Stock-Briefing writes.
const fs = require("node:fs");
const { parseEnv } = require("node:util");
const { assetReaderBrokers } = require("../src/executor/asset-reader");

function liveReadonlyBroker(source, profile) {
  if (profile.KIWOOM_ENV !== "live" || profile.ACCOUNT_READ_ONLY !== "true"
    || profile.ACCOUNT_LIVE_TRADING !== "false" || profile.ACCOUNT_AUTO_TRADING !== "false"
    || profile.ACCOUNT_EXECUTOR_ENABLED !== "false") {
    throw Error("조회 전용 잠금 설정을 확인하세요.");
  }
  // Copy only explicitly live Kiwoom credentials in memory. Never inherit mock,
  // legacy, another broker, Discord, or sync credentials from the source profile.
  const env = {};
  for (const key of ["KIWOOM_LIVE_APP_KEY", "KIWOOM_LIVE_SECRET_KEY",
    "KIWOOM_LIVE_DOMESTIC_APP_KEY", "KIWOOM_LIVE_DOMESTIC_SECRET_KEY",
    "KIWOOM_LIVE_OVERSEAS_APP_KEY", "KIWOOM_LIVE_OVERSEAS_SECRET_KEY"]) {
    if (source[key]) env[key] = source[key];
  }
  const brokers = assetReaderBrokers(env);
  if (brokers.length !== 1 || brokers[0].id !== "KIWOOM" || brokers[0].environment !== "live") {
    throw Error("명시적인 키움 실계좌 조회 자격증명이 필요합니다.");
  }
  return brokers[0];
}

async function checkLiveReadonly(broker) {
  const account = await broker.domesticClient.getDomesticAccountNumber();
  const balance = await broker.overseasClient.getUsBalance();
  const cash = await broker.overseasClient.post("/api/us/acnt", { apiId: "ust21160", authorization: true });
  const rawCash = cash?.d0_usd_fx_entr;
  if (!/^\d+$/.test(account) || !Array.isArray(balance.holdings)
    || !["string", "number"].includes(typeof rawCash) || String(rawCash).trim() === ""
    || !Number.isFinite(Number(String(rawCash).replaceAll(",", "")))) {
    throw Error("잔고·예수금 응답을 검증할 수 없습니다.");
  }
  return { accountLookup: "PASS", usBalance: "PASS", usCash: "PASS", ordersEnabled: false };
}

async function main() {
  const source = parseEnv(fs.readFileSync(".env.account", "utf8"));
  const profile = parseEnv(fs.readFileSync(".env.account.live", "utf8"));
  console.log(JSON.stringify(await checkLiveReadonly(liveReadonlyBroker(source, profile))));
}

if (require.main === module) main().catch(() => {
  // Broker errors can contain private response data. Do not echo raw errors.
  console.error("실계좌 읽기 전용 점검 실패. 연결·인증·응답 확인이 필요합니다. 주문은 실행하지 않았습니다.");
  process.exitCode = 1;
});

module.exports = { liveReadonlyBroker, checkLiveReadonly };
