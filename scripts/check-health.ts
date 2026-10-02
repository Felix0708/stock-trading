"use strict";
// Local, read-only diagnostics: never posts account details to public /health.
const fs = require("node:fs"), path = require("node:path"), { parseEnv } = require("node:util"), { createHash } = require("node:crypto");
const { readAccountHealthDetails } = require("../src/executor/account-health");
const LABELS = { STATE_UNREADABLE: "상태 파일 읽기 실패", HEARTBEAT_STALE: "상태 갱신 중단", DISCORD_DISCONNECTED: "Discord 연결 안 됨",
  INITIALIZING: "초기화 중", ORDER_RECONCILIATION_REQUIRED: "주문 대조 필요", BROKER_QUERY_FAILED: "증권사 조회 장애", WORKER_STALLED: "작업 응답 지연" };

function localHealth(directory = ".", now = Date.now()) {
  const profiles = fs.readdirSync(directory).filter(f => f === ".env.account" || f.startsWith(".env.account.") || f.endsWith(".env"));
  const labels = new Map();
  for (const file of profiles.filter(f => !f.endsWith(".example"))) {
    try {
      const env = parseEnv(fs.readFileSync(path.join(directory, file), "utf8"));
      const receipt = env.ACCOUNT_SIGNAL_RECEIPT_FILE || env.KIS_SIGNAL_RECEIPT_FILE || (file === ".env.account" ? "account-signal-receipts.json" : "");
      if (!receipt) continue;
      const id = createHash("sha256").update(path.resolve(directory, receipt)).digest("hex").slice(0, 16);
      const live = env.KIWOOM_ENV === "live" || env.KIS_ENV === "live";
      labels.set(`executor-${id}.health.json`, `${env.ACCOUNT_EXECUTOR_NAME || "계좌 실행기"} (${live ? "실계좌" : "모의"})`);
    } catch { /* A malformed profile never makes its health record healthy. */ }
  }
  return readAccountHealthDetails(path.join(directory, ".runtime"), now).map(row => ({
    executor: labels.get(row.file) || `미분류 실행기 ${row.file.slice(9, 17)}`,
    healthy: row.reasons.length === 0, reasons: row.reasons.map(reason => LABELS[reason] || reason),
  }));
}

async function main() {
  try {
    const response = await fetch("http://127.0.0.1:8787/health", { signal: AbortSignal.timeout(5000) });
    const body = await response.json();
    console.log(`공통 서버 전체 점검: HTTP ${response.status} · ${body.ok === true ? "정상" : "아래 실행기별 원인 확인"}`);
  } catch { console.log("공통 서버: 로컬 상태 응답 없음"); }
  for (const row of localHealth()) console.log(`${row.executor}: ${row.healthy ? "정상" : row.reasons.join(" / ")}`);
  console.log("조회 전용 · 전체 경고가 모든 계좌의 장애를 뜻하지 않습니다.");
}
if (require.main === module) main().catch(() => { console.error("로컬 상태 점검 실패"); process.exitCode = 1; });
module.exports = { localHealth };
