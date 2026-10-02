"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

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
      return { file, reasons: healthReasons(state, now), updatedAt: state.updatedAt };
    } catch { return { file, reasons: ["STATE_UNREADABLE"], updatedAt: null }; }
  });
}

function readAccountHealth(directory = ".runtime", now = Date.now()) {
  const rows = readAccountHealthDetails(directory, now);
  // Public health reveals no account names, balances, paths, tokens or order identifiers.
  return { registered: rows.length, healthy: rows.every(row => row.reasons.length === 0) };
}

function accountPolicyDescription(brokers, readOnly, autoTrading) {
  if (readOnly) return "읽기 전용 · 실제 주문 잠금";
  return brokers.map(broker => {
    const prefix = `${broker.label || broker.id} ${broker.environment === "live" ? "실계좌" : "모의계좌"}`;
    const policy = broker.strategy?.id === "LA-4H-SELECTIVE-1.2"
      ? `LA-4H-SELECTIVE-1.2 · 정규장 4H 선별 진입 · GO/HALF·S/A/B · HALF 주문수량 50% · 200일선 아래 S/A·GO 신규 수량 50%·추매 금지 · 운용 상한 1,000만원 · 최대 2종목 · 신규/종목 250만원·추매 포함 500만원${broker.strategy.manualOnlySymbols?.length ? ` · 수동 전용 제외: ${broker.strategy.manualOnlySymbols.join(", ")}` : ""}`
      : broker.environment === "live" ? "일반 정책 · 강한 BUY 자동·축소 BUY 승인" : "모의 정책 · 계좌별 조건 검증";
    return `${prefix}: ${policy} · 자동매매 ${autoTrading ? "ON" : "OFF (자동 송신 안 함)"}`;
  }).join("\n");
}

module.exports = { writeAccountHealth, readAccountHealth, readAccountHealthDetails, healthReasons, accountPolicyDescription };
