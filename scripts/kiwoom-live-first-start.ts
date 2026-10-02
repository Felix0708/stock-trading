"use strict";
// Operator-only startup/resume. Never invoke this entry point from an agent,
// scheduler, pipe or verification tool. Inspection/tests import pure checks only.
const fs = require("node:fs"), { parseEnv } = require("node:util");
const { loadAccountCredentials } = require("./account-credentials.cjs");
const { policyFingerprint } = require("../src/trading/policy-study");
const CONFIRMATION = "키움 실계좌 1000만원 시작";

function approvedEnvironment(profile, report, hash, now) {
  if (profile.ACCOUNT_EXECUTOR_ENABLED !== "false" || profile.ACCOUNT_READ_ONLY !== "true"
    || profile.ACCOUNT_LIVE_TRADING !== "false" || profile.ACCOUNT_AUTO_TRADING !== "false"
    || profile.KIWOOM_ENV !== "live" || profile.EXECUTOR_KIS_ENABLED !== "false") throw Error("초기 잠금 설정 불일치");
  const age = now - Date.parse(report.checkedAt);
  if (!Number.isFinite(age) || age < 0 || age > 300000
    || report.ordersEnabled !== false || report.calculatedPolicyHash !== hash
    || !["stateIsolation", "accountLookup", "usBalance", "usCash", "discordRoutingAndPermissions",
      "strategyConfig", "holdingsMetadata", "freshTwoSidedQuotes", "noMarginBuyingPowerQuery"].every(k => report[k] === "PASS")) throw Error("준비 점검 갱신 또는 정책 재검토 필요");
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
  // Existing records must never be reset or have persisted OFF overridden.
  if (!resume && [profile.ACCOUNT_SIGNAL_RECEIPT_FILE, profile.KIWOOM_ORDER_STATE_FILE].some(p => !p || fs.existsSync(p))) throw Error("최초 가동 전용입니다. 기존 상태는 재개 실행 파일에서 확인하세요.");
  const readiness = require("./kiwoom-live-readiness");
  console.log("[사전 점검] 아래 ordersEnabled:false는 조회 전용 점검 표시입니다. 실행기의 현재 자동매매 상태와는 다릅니다.");
  const report = await readiness.main({ resume });
  const adoption = resume
    ? await require("./kiwoom-adopt-intc").prepareIntcAdoption(profile, { existingOnly: !process.argv.includes("--adopt-intc") }) : null;
  console.log(resume ? "\n실계좌 점검 완료 · 기존 장부로 재개합니다. 종료: Ctrl+C" : "\n실제 돈으로 자동 주문을 시작하는 최초 가동 확인입니다.");
  if (resume) console.log(`저장된 자동매매 ${report.savedAutoTrading ? "ON" : "OFF"} 유지 · 손실 중단 상태 ${report.savedLossStop ? "있음 (유지)" : "없음"} · 예약/중복방지 기록 유지`);
  if (report.manualPending?.length) console.log(`확인된 수동 미체결 ${report.manualPending.length}건 유지 · 주문금액 $${report.manualReservedUsd.toFixed(2)} 별도 반영 · 수동 주문 취소·보유 자동 편입 없음`);
  if (report.unclassifiedAccountSymbols?.length) console.log(`업종 미제공 종목: ${[...new Set(report.unclassifiedAccountSymbols)].join(", ")} · 신규 자동진입 대상 아님 · 보유/미체결 금액을 모든 후보의 섹터 한도에 보수적으로 반영`);
  console.log(`이번 검토 정책 지문: ${report.calculatedPolicyHash}`);
  console.log("대상: 키움 실계좌만 · 총 운용 상한 1,000만원 · 최대 2종목 · 수동 보유 자동 인수 없음");
  if (report.manualOnlySymbols?.length) console.log(`수동 전용: ${report.manualOnlySymbols.join(", ")} · 자동매수·추매·매도·SL/TP 재등록 제외 · 이미 증권사에 접수된 주문을 취소하는 설정은 아닙니다.`);
  if (adoption) console.log(`INTC 사용자 매수분 ${adoption.filledQuantity}주 편입 · 평단 $${adoption.fillPrice} · SL $${adoption.stopPrice} · TP1 $${adoption.target1} · TP2 $${adoption.target2} · 새 매수 없음`);
  if (adoption) console.log(`INTC 공통 신호 관리 · 추매도 기존 예산·보호·위험 심사 적용 · 종목 위험 상한 ${adoption.cycleRiskCapKrw.toLocaleString()}원`);
  console.log("모의 실행기는 유지됩니다. 전략 조건을 만족하면 실제 매수·추매·매도가 실행됩니다.");
  console.log("SL은 증권사 STOP입니다. TP 지정가 사전 주문 가능 수량이 부족하면 SL을 유지하고 TP를 서버 감시로 전환합니다. OCO가 아닙니다.");
  console.log("서버 TP는 목표 도달 시 SL 취소 확인 → 부분매도 → 잔량 SL 재등록 순서입니다. 보호 공백이 있으며 정규장 밖 매도 후 STOP 재등록은 다음 정규장까지 기다립니다.");
  console.log("서버 중단 시 TP 감시·체결 후 잔여 SL/TP 조정·재등록이 멈춥니다. 실제 접수·지속 보호는 증권사 조회로 확인해야 합니다.");
  console.log("기존 보유의 누락 SL/TP는 시작 직후 점검하고 30초마다 재확인합니다. STOP 신규 등록은 미국 정규장부터이며, 그 전에는 증권사 보호 접수가 아닙니다.");
  console.log("당일 조회에 미체결이 없다는 결과가 과거 모든 날짜의 주문 종료 증명은 아닙니다.");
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
  console.error("가동/재개 점검 실패 · 기존 장부와 설정 파일의 잠금은 변경하지 않았습니다.");
  console.error(require("./kiwoom-live-readiness").readinessFailureMessage(error));
  process.exitCode = 1;
});
module.exports = { approvedFirstStart, approvedResume, CONFIRMATION, main };
