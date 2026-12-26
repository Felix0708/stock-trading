"use strict";
// Local, read-only diagnostics: never posts account details to public /health.
const fs = require("node:fs"), path = require("node:path"), { parseEnv } = require("node:util"), { createHash } = require("node:crypto");
const { readAccountHealthDetails } = require("../src/executor/account-health");
const LABELS = { STATE_UNREADABLE: "상태 파일 읽기 실패", HEARTBEAT_STALE: "상태 갱신 중단", DISCORD_DISCONNECTED: "Discord 연결 안 됨",
  INITIALIZING: "초기화 중", ORDER_RECONCILIATION_REQUIRED: "주문 대조 필요", BROKER_QUERY_FAILED: "증권사 조회 장애", WORKER_STALLED: "작업 응답 지연",
  STOPPED_BY_OPERATOR: "운영자 정상 종료 (비활성)" };

function reconciliationDetails(env, directory) {
  const rows = [];
  for (const [key, broker] of [["KIWOOM_ORDER_STATE_FILE", "키움"], ["KIS_ORDER_STATE_FILE", "한투"]]) {
    if (key === "KIWOOM_ORDER_STATE_FILE" ? env.EXECUTOR_KIWOOM_ENABLED !== "true" : env.EXECUTOR_KIS_ENABLED === "false") continue;
    if (!env[key]) continue;
    try {
      const state = JSON.parse(fs.readFileSync(path.resolve(directory, env[key]), "utf8"));
      if (!state.orders || typeof state.orders !== "object") throw Error("invalid ledger");
      for (const order of Object.values(state.orders) as any[]) {
        if (order.status !== "UNKNOWN" && order.reconciliationRequired !== true) continue;
        const reason = order.orderCheck?.reasonCode;
        const explanation = reason === "DATED_OPEN_ORDER_REQUIRES_REVIEW" ? "주문일 미체결 기록 있음 · 최종 종료 증빙 없음"
          : reason === "HISTORY_ONLY_REQUIRES_REVIEW" ? "현재 미체결 목록에 없지만 과거 주문 종료 증빙 없음"
          : reason === "QUERY_FAILED" ? "증권사 대조 조회 실패"
          : order.status === "UNKNOWN" ? "접수 결과 미확정 · 중복 주문 방지 중" : "체결·취소·만료 증빙 재확인 필요";
        const symbol = /^[A-Z0-9.-]{1,12}$/.test(order.symbol || "") ? order.symbol : "종목 미확인";
        const date = Number.isFinite(Date.parse(order.createdAt))
          ? new Intl.DateTimeFormat("en-CA", { timeZone: order.market === "KRX" ? "Asia/Seoul" : "America/New_York" }).format(new Date(order.createdAt)) : "날짜 미확인";
        rows.push(`${broker} ${symbol} · 주문일 ${date} · ${explanation}`);
      }
    } catch { rows.push(`${broker} 주문 장부 읽기 실패 · 미확정 상태를 정상으로 처리하지 않음`); }
  }
  return rows;
}

function localHealth(directory = ".", now = Date.now()) {
  const profiles = fs.readdirSync(directory).filter(f => f === ".env.account" || f.startsWith(".env.account.") || f.endsWith(".env"));
  const labels = new Map();
  const profilesById = new Map();
  for (const file of profiles.filter(f => !f.endsWith(".example"))) {
    try {
      const env = parseEnv(fs.readFileSync(path.join(directory, file), "utf8"));
      const receipt = env.ACCOUNT_SIGNAL_RECEIPT_FILE || env.KIS_SIGNAL_RECEIPT_FILE || (file === ".env.account" ? "account-signal-receipts.json" : "");
      if (!receipt) continue;
      const id = createHash("sha256").update(path.resolve(directory, receipt)).digest("hex").slice(0, 16);
      const live = env.KIWOOM_ENV === "live" || env.KIS_ENV === "live";
      labels.set(`executor-${id}.health.json`, `${env.ACCOUNT_EXECUTOR_NAME || "계좌 실행기"} (${live ? "실계좌" : "모의"})`);
      profilesById.set(`executor-${id}.health.json`, env);
    } catch { /* A malformed profile never makes its health record healthy. */ }
  }
  return readAccountHealthDetails(path.join(directory, ".runtime"), now).map(row => ({
    executor: labels.get(row.file) || `미분류 실행기 ${row.file.slice(9, 17)}`,
    healthy: row.reasons.length === 0, reasons: row.reasons.map(reason => LABELS[reason] || reason),
    ...(row.historicalReviewCount ? { historicalReviewCount: row.historicalReviewCount } : {}),
    ...(row.reasons.includes("ORDER_RECONCILIATION_REQUIRED") ? {
      orders: reconciliationDetails(profilesById.get(row.file) || {}, directory),
    } : {}),
  }));
}

function lazyHealthSummary(directory = ".", now = Date.now()) {
  const file = path.join(directory, ".runtime", "lazy-notifications", "health.json");
  if (!fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const updatedAt = Date.parse(data.updatedAt);
    if (data.state === "stopped") return "운영자 정상 종료";
    if (!Number.isFinite(updatedAt) || now - updatedAt > 60_000) return "상태 갱신 중단";
    if (data.appListState === "reading-inbox") return `정상 (알림 목록 ${data.appListItems || 0}건 감시 중)`;
    if (data.appListState === "inbox-not-open") return "경고 (배너 대기 중 · 앱 알림 목록 창 미열림)";
    if (data.appListState === "app-not-running") return "경고 (Lazy Alpha 앱 미실행)";
    return `상태 확인 필요 (${data.state || "unknown"} / ${data.appListState || "unknown"})`;
  } catch { return "상태 파일 읽기 실패"; }
}

async function main() {
  const signalFile = process.env.SIGNAL_ENV_FILE || ".env.signal";
  const disabled = fs.existsSync(signalFile) && parseEnv(fs.readFileSync(signalFile, "utf8")).WEBHOOK_ENABLED === "false";
  if (disabled) console.log("웹훅 HTTP: 설정상 비활성 · 공통 리서치 봇의 Discord 연결 상태는 별도 확인 필요");
  else try {
    const response = await fetch("http://127.0.0.1:8787/health", { signal: AbortSignal.timeout(5000) });
    const body = await response.json();
    console.log(`공통 서버: 응답 수신 · 전체 상태 HTTP ${response.status} · ${body.ok === true ? "정상" : "아래 실행기별 원인 확인 (서버 연결 끊김과 다름)"}`);
  } catch { console.log("공통 서버: 로컬 상태 응답 없음"); }
  for (const row of localHealth()) {
    console.log(`${row.executor}: ${row.healthy ? "정상" : row.reasons.join(" / ")}`);
    if (row.historicalReviewCount) console.log(`  과거 모의 주문 ${row.historicalReviewCount}건 이력 대조 중 · 연결 장애 아님 · 기존 주문 기록·중복 방지 유지`);
    for (const detail of row.orders || []) console.log(`  ${detail}`);
    if (row.orders?.length === 0) console.log("  주문 송신 시도·보호 주문 기록의 미확정 상태 확인 필요");
  }
  const lazyStatus = lazyHealthSummary();
  if (lazyStatus) console.log(`Lazy Alpha 알림수집: ${lazyStatus}`);
  console.log("조회 전용 · 전체 경고가 모든 계좌의 장애를 뜻하지 않습니다.");
}
if (require.main === module) main().catch(() => { console.error("로컬 상태 점검 실패"); process.exitCode = 1; });
module.exports = { localHealth };
