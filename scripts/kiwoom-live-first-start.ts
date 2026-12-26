"use strict";
// Operator-only startup/resume. Never invoke this entry point from an agent,
// scheduler, pipe or verification tool. Inspection/tests import pure checks only.
const fs = require("node:fs"), { parseEnv } = require("node:util");
const { loadAccountCredentials } = require("./account-credentials.cjs");
const { policyFingerprint } = require("../src/trading/policy-study");
const { selectiveSessionOpen } = require("../src/trading/selective-strategy");
const CONFIRMATION = "키움 실계좌 1000만원 시작";

function approvedEnvironment(profile, report, hash, now) {
  if (profile.ACCOUNT_EXECUTOR_ENABLED !== "false" || profile.ACCOUNT_READ_ONLY !== "true"
    || profile.ACCOUNT_LIVE_TRADING !== "false" || profile.ACCOUNT_AUTO_TRADING !== "false"
    || profile.KIWOOM_ENV !== "live" || profile.EXECUTOR_KIS_ENABLED !== "false") throw Error("초기 잠금 설정 불일치");
  const age = now - Date.parse(report.checkedAt);
  const marketChecks = [report.freshTwoSidedQuotes, report.noMarginBuyingPowerQuery];
  const waitingForMarket = marketChecks.every(s => s === "WAITING_FOR_MARKET") && !selectiveSessionOpen("SELL", now, profile.ACCOUNT_STRATEGY);
  const exitOnly = profile.ACCOUNT_EXECUTION_MODE === "manual-exits"
    && report.freshTwoSidedQuotes === "CHECK_AT_EXIT" && report.noMarginBuyingPowerQuery === "NOT_REQUIRED_NO_AUTO_BUY";
  if (!Number.isFinite(age) || age < 0 || age > 300000
    || report.ordersEnabled !== false || report.calculatedPolicyHash !== hash
    || !["stateIsolation", "accountLookup", "usBalance", "usCash", "discordRoutingAndPermissions",
      "strategyConfig", "holdingsMetadata"].every(k => report[k] === "PASS")
    || !(marketChecks.every(s => s === "PASS") || waitingForMarket || exitOnly)) throw Error("준비 점검 갱신 또는 정책 재검토 필요");
  return { ...profile, ACCOUNT_EXECUTOR_ENABLED: "true", ACCOUNT_READ_ONLY: "false",
    ACCOUNT_LIVE_TRADING: "true", ACCOUNT_AUTO_TRADING: "true", ACCOUNT_APPROVED_POLICY_HASH: hash,
    EXECUTOR_KIWOOM_ENABLED: "true", EXECUTOR_KIS_ENABLED: "false", KIS_CONSUMER_ENABLED: "false" };
}

function approvedFirstStart(profile, report, hash, answer, now = Date.now()) {
  if (answer !== CONFIRMATION) throw Error("활성화 확인 문구가 일치하지 않습니다.");
  if (report.status !== "PREPARED_NOT_ACTIVE" || report.todayOpenOrders !== "NONE_IN_TODAY_QUERY") throw Error("최초 준비 점검 재검토 필요");
  return approvedEnvironment(profile, report, hash, now);
}

function approvedResume(profile, report, hash, digest, now = Date.now()) {
  if (report.status !== "PREPARED_RESUME_NOT_ACTIVE" || report.stateDigest !== digest
    || !["MATCHED_TO_LEDGER", "MATCHED_WITH_CONFIRMED_MANUAL"].includes(report.resumeOpenOrders) || typeof report.savedAutoTrading !== "boolean") throw Error("재개 점검·장부 변경 확인 필요");
  const result = approvedEnvironment(profile, report, hash, now);
  // The stored setting is authoritative. Restart is not AUTO_ON or a loss-limit reset.
  return { ...result, ACCOUNT_AUTO_TRADING: String(report.savedAutoTrading) };
}

async function main() {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw Error("사용자의 대화형 터미널에서만 실행할 수 있습니다.");
  const resume = process.argv.includes("--resume");
  const profile = loadAccountCredentials(parseEnv(fs.readFileSync(".env.account.live", "utf8")));
  const manualExits = profile.ACCOUNT_EXECUTION_MODE === "manual-exits";
  // Existing records must never be reset or have persisted OFF overridden.
  if (!resume && [profile.ACCOUNT_SIGNAL_RECEIPT_FILE, profile.KIWOOM_ORDER_STATE_FILE].some(p => !p || fs.existsSync(p))) throw Error("최초 가동 전용입니다. 기존 상태는 재개 실행 파일에서 확인하세요.");
  const readiness = require("./kiwoom-live-readiness");
  console.log("키움 실계좌 연결과 기존 주문을 확인합니다…");
  const report = await readiness.main({ resume, quiet: true });
  const adoption = resume
    ? await require("./kiwoom-adopt-intc").prepareIntcAdoption(profile, { existingOnly: !process.argv.includes("--adopt-intc") }) : null;
  console.log(resume ? "연결 확인 완료 · 기존 기록으로 재개합니다. 종료: Ctrl+C" : "실제 돈으로 자동 주문을 시작하는 최초 가동 확인입니다.");
  if (report.freshTwoSidedQuotes === "WAITING_FOR_MARKET") console.log(manualExits
    ? "현재 주문 가능 시간 밖입니다. 지정 보유 청산은 주문 가능 시간과 최신 시세·잔고를 다시 확인합니다."
    : "현재 주문 가능 시간 밖입니다. 신호를 기다리며, 매수 전 최신 시세와 현금을 다시 확인합니다.");
  if (resume) console.log(`자동매매 ${report.savedAutoTrading ? "ON" : "OFF"} 유지${report.savedLossStop ? " · 손실 한도 중단 유지" : ""} · 기존 주문·중복방지 기록 유지`);
  if (report.manualPending?.length) console.log(`확인된 수동 미체결 ${report.manualPending.length}건 유지 · 주문금액 $${report.manualReservedUsd.toFixed(2)} 별도 반영 · 수동 주문 취소·보유 자동 편입 없음`);
  console.log(manualExits ? "대상: 키움 실계좌 · 수동 매수 후 명시 등록한 수량만 관리 · 자동매수/추매/웹훅 주문 없음 · 기존 관리 보유 보호 유지"
    : "대상: 키움 실계좌만 · 총 운용 상한 1,000만원 · 최대 2종목 · 수동 보유 자동 인수 없음");
  if (manualExits) console.log("지표 관리: 확정 일봉 종가 손절 · TP1/TP2 단계별 부분청산 · 기존 manage 계획은 단일 목표 전량 청산 · 증권사 STOP 자동 등록 아님 · 프로그램 종료 시 감시 중단");
  else if (profile.ACCOUNT_STRATEGY === "LA-1D-RTH-1.0") console.log(`일봉 RTH 신호 · 마감 즉시 검사 · 매수 정규/애프터 · 매도 정규/애프터/프리 · 오버나잇 매도 ${profile.KIWOOM_OVERNIGHT_SELL_ENABLED === "true" ? "ON" : "OFF"}. 4시간봉은 주문하지 않습니다. 정규장 밖 STOP 등록·발동을 보장하지 않으며 서버 감시가 필요합니다.`);
  if (report.manualOnlySymbols?.length) console.log(`수동 전용: ${report.manualOnlySymbols.join(", ")} · 자동매수·추매·매도·SL/TP 재등록 제외 · 이미 증권사에 접수된 주문을 취소하는 설정은 아닙니다.`);
  if (adoption) console.log(`INTC 사용자 매수분 ${adoption.filledQuantity}주 편입 · 평단 $${adoption.fillPrice} · SL $${adoption.stopPrice} · TP1 $${adoption.target1} · TP2 $${adoption.target2} · 새 매수 없음`);
  if (adoption) console.log(`INTC 공통 신호 관리 · 추매도 기존 예산·보호·위험 심사 적용 · 종목 위험 상한 ${adoption.cycleRiskCapKrw.toLocaleString()}원`);
  console.log(manualExits ? "등록한 청산 조건 충족 시 실제 매도합니다. 등록하지 않은 수동 보유와 수동 전용 제외 종목은 건드리지 않습니다."
    : "전략 조건 충족 시 실제 주문합니다. 수동 전용 종목과 모의계좌는 그대로 둡니다.");
  console.log("주의: STOP 신규 등록은 정규장에만 가능합니다. TP 서버 감시·보호 주문 조정은 프로그램 종료 시 멈추며, STOP 체결 가격은 보장되지 않습니다.");
  let answer;
  if (!resume) {
    const terminal = require("node:readline/promises").createInterface({ input: process.stdin, output: process.stdout });
    try { answer = await terminal.question(`최초 시작하려면 '${CONFIRMATION}' 입력, 그 외에는 중단: `); }
    finally { terminal.close(); }
    if (answer !== CONFIRMATION) { console.log("시작하지 않았습니다. 주문 잠금 유지."); return; }
  }
  const current = loadAccountCredentials(parseEnv(fs.readFileSync(".env.account.live", "utf8")));
  readiness.stateIsolation(current, parseEnv(fs.readFileSync(".env.account", "utf8")), resume);
  if (!resume && [current.ACCOUNT_SIGNAL_RECEIPT_FILE, current.KIWOOM_ORDER_STATE_FILE].some(p => fs.existsSync(p))) throw Error("확인 중 상태 파일이 생겼습니다. 시작하지 않습니다.");
  // Compare what the executor will actually see, including inherited variables.
  const effective = { ...process.env, ...current };
  Object.assign(process.env, resume ? approvedResume(effective, report, policyFingerprint(effective), readiness.stateDigest(current))
    : approvedFirstStart(effective, report, policyFingerprint(effective), answer));
  if (adoption) {
    const { OrderTracker } = require("../src/trading/order-tracker");
    const { SignalReceiptStore } = require("../src/executor/account-executor");
    const receipts = new SignalReceiptStore(current.ACCOUNT_SIGNAL_RECEIPT_FILE);
    const tracker = new OrderTracker(current.KIWOOM_ORDER_STATE_FILE);
    // Operator-only main, after the same identity/state/policy checks as resume.
    const alreadyAdopted = tracker.list().some(o => o.requestId === adoption.requestId);
    tracker.record(adoption);
    if (!alreadyAdopted) receipts.resetPartialExits("KIWOOM", "NASDAQ", "INTC");
    receipts.state.selective ||= {};
    receipts.state.selective.initialBudgetKrw ??= 10000000;
    receipts.write();
  }
  await require("../src/executor/account-executor").start();
}
if (require.main === module) main().catch(error => {
  const readiness = require("./kiwoom-live-readiness");
  readiness.saveReadinessFailure(error, process.argv.includes("--resume"));
  console.error(readiness.readinessFailureMessage(error));
  process.exitCode = 1;
});
module.exports = { approvedFirstStart, approvedResume, CONFIRMATION, main };
