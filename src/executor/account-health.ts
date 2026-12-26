"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

// Monitoring classification only: never closes an order or releases reserved cash.
function historicalMockReview(order, broker, now = Date.now()) {
  if (broker.environment !== "mock" || order.environment !== "mock"
    || order.status !== "ACCEPTED" || order.reconciliationRequired !== true || order.side !== "BUY"
    || !["NASDAQ", "NYSE", "AMEX", "NYSEARCA", "ARCA", "BATS"].includes(order.market)
    || !order.orderNo || order.activeOrderNo || order.cancelSubmitted || order.cancellation || order.retrySubmissionPending
    || ["BROKER_STOP", "BROKER_TP"].includes(order.orderStyle)
    || !Number.isInteger(order.orderQuantity) || order.orderQuantity <= 0
    || order.filledQuantity !== 0 || order.remainingQuantity !== order.orderQuantity
    || !(Number.isFinite(order.limitPrice) && order.limitPrice > 0)) return false;
  const created = Date.parse(order.createdAt), checked = Date.parse(order.orderCheck?.lastSuccessAt);
  // Historical reconciliation runs every five minutes. A failed/stale check is still an alert.
  if (!Number.isFinite(created) || !Number.isFinite(checked) || checked > now || now - checked > 600_000) return false;
  const day = value => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(value)).replaceAll("-", "");
  if (day(created) >= day(now)) return false;
  const evidence = order.openOrderEvidence, reason = order.orderCheck?.reasonCode;
  if (!evidence || Date.parse(evidence.capturedAt) !== checked || evidence.reasonCode !== reason) return false;
  return broker.id === "KIS"
    ? reason === "HISTORY_ONLY_REQUIRES_REVIEW" && evidence.scope === "CURRENT" && evidence.matchingOrderNumbers === 0
    : broker.id === "KIWOOM" && reason === "DATED_OPEN_ORDER_REQUIRES_REVIEW" && evidence.scope === "ORDER_DATE"
      && evidence.queryDate === day(created) && evidence.matchingOrderNumbers === 1;
}

function writeAccountHealth(receiptFile, status, directory = ".runtime", now = Date.now()) {
  if (!receiptFile) return;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const id = crypto.createHash("sha256").update(path.resolve(receiptFile)).digest("hex").slice(0, 16);
  const file = path.join(directory, `executor-${id}.health.json`);
  const temporary = `${file}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify({ updatedAt: now, ...status }), { mode: 0o600 });
  fs.renameSync(temporary, file);
}

function healthReasons(state, now = Date.now()) {
  if (!state) return ["STATE_UNREADABLE"];
  if (state.stoppedByOperator === true) {
    return state.uncertainOrders === false ? ["STOPPED_BY_OPERATOR"] : ["ORDER_RECONCILIATION_REQUIRED"];
  }
  const reasons = [];
  if (!Number.isFinite(state.updatedAt) || now < state.updatedAt || now - state.updatedAt > 45_000) reasons.push("HEARTBEAT_STALE");
  if (state.discordReady !== true) reasons.push("DISCORD_DISCONNECTED");
  if (state.initialized !== true) reasons.push("INITIALIZING");
  if (state.uncertainOrders !== false) reasons.push("ORDER_RECONCILIATION_REQUIRED");
  if (state.brokerQueriesHealthy === false) reasons.push("BROKER_QUERY_FAILED");
  if (!Number.isFinite(state.workerAt) || now < state.workerAt || now - state.workerAt > 180_000) reasons.push("WORKER_STALLED");
  return reasons;
}

// Local/operator diagnostics only. Never return these rows from public /health.
function readAccountHealthDetails(directory = ".runtime", now = Date.now()) {
  if (!fs.existsSync(directory)) return [];
  const files = fs.readdirSync(directory).filter(file => /^executor-[a-f0-9]{16}\.health\.json$/.test(file));
  return files.map(file => {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(directory, file), "utf8"));
      return { file, reasons: healthReasons(state, now), updatedAt: state.updatedAt,
        ...(Number.isInteger(state.historicalReviewCount) && state.historicalReviewCount > 0 ? { historicalReviewCount: state.historicalReviewCount } : {}) };
    } catch { return { file, reasons: ["STATE_UNREADABLE"], updatedAt: null }; }
  });
}

function readAccountHealth(directory = ".runtime", now = Date.now()) {
  const rows = readAccountHealthDetails(directory, now)
    .filter(row => !(row.reasons.length === 1 && row.reasons[0] === "STOPPED_BY_OPERATOR"));
  // Public health reveals no account names, balances, paths, tokens or order identifiers.
  return { registered: rows.length, healthy: rows.every(row => row.reasons.length === 0) };
}

function accountPolicyDescription(brokers, readOnly, autoTrading) {
  if (readOnly) return "읽기 전용 · 실제 주문 잠금";
  return brokers.map(broker => {
    const prefix = `${broker.label || broker.id} ${broker.environment === "live" ? "실계좌" : "모의계좌"}`;
    if (broker.executionMode === "manual-exits") return `${prefix}: 수동 진입·지정 보유 청산 · 자동매수/추매/웹훅 조건 변경 없음 · 보유별 등록한 손절·부분익절·최종청산 조건 적용 · 서버 감시 ${autoTrading ? "ON" : "OFF"} · 기존 관리 보유 보호 유지`;
    const policy = broker.strategy?.id === "LA-1D-RTH-1.0"
      ? `LA-1D-RTH-1.0 · 일봉 정석/돌파/공격 · ${broker.environment === "mock" ? "모의 매수·매도 정규장만 · 기존 보유 별도 관리" : `매수 정규/애프터 · 매도 정규/애프터/프리 · 주간 매도 ${broker.overnightSellEnabled ? "ON" : "OFF"}`} · GO/HALF·S/A/B/C · HALF 50% · 운용 상한 1,000만원 · 최대 2종목 · 신규 250만원·추매 포함 500만원 · 수동 제외: ${(broker.strategy.manualOnlySymbols || []).join(", ") || "없음"}`
      : broker.strategy?.id === "LA-4H-SELECTIVE-1.2"
      ? `LA-4H-SELECTIVE-1.2 · 정규장 4H 선별 진입 · GO/HALF·S/A/B · HALF 주문수량 50% · 200일선 아래 S/A·GO 신규 수량 50%·추매 금지 · 운용 상한 1,000만원 · 최대 2종목 · 신규/종목 250만원·추매 포함 500만원${broker.strategy.manualOnlySymbols?.length ? ` · 수동 전용 제외: ${broker.strategy.manualOnlySymbols.join(", ")}` : ""}`
      : broker.environment === "live" ? "일반 정책 · 강한 BUY 자동·축소 BUY 승인" : "모의 정책 · 계좌별 조건 검증";
    const revision = broker.strategy?.partialExitPolicy ? ` · 청산 정책 ${broker.strategy.partialExitPolicy} (새 진입부터)` : "";
    return `${prefix}: ${policy}${revision} · 자동매매 ${autoTrading ? "ON" : "OFF (자동 송신 안 함)"}`;
  }).join("\n");
}

module.exports = { writeAccountHealth, readAccountHealth, readAccountHealthDetails, healthReasons, accountPolicyDescription, historicalMockReview };
