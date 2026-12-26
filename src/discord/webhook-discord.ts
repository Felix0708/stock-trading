"use strict";

const { encodeSignalEnvelope, TRANSPORT_URL_PREFIX } = require("./discord-signal-envelope");
const { formatInstrumentLabel } = require("../research/instrument-names");
const { signalCategory, signalCard, signalCardComponents } = require("./us-signal-cards");
const { SIGNAL_CHANNELS, signalMarket, marketChannelName } = require("../signals/signal-market");

const DECISION_LABELS = {
  ENTRY_CANDIDATE: "진입 검토",
  ADD_CANDIDATE: "추가매수 검토",
  WAIT_FOR_CONFIRMATION: "확정/만료 대기 — 즉시 매도 금지",
  KEEP_IF_FILLED: "체결됐다면 유지",
  EXIT_IF_FILLED: "체결됐다면 청산 검토",
  EXIT_CANDIDATE: "청산 검토",
  PARTIAL_EXIT_CANDIDATE: "부분청산 검토",
  REVIEW_PARTIAL_EXIT: "부분청산 비율 검토",
  INFO_ONLY: "참고 정보",
  BLOCKED: "차단",
  REJECTED_INVALID: "명세 오류로 차단",
};

const TRADE_GATE_VERDICTS = new Set([
  "BUY_PENDING_APPROVAL",
  "PAPER_ENTRY",
  "PAPER_ADD",
  "PAPER_PARTIAL_EXIT",
  "PAPER_EXIT",
  "WAIT",
  "KEEP",
  "REVIEW_PARTIAL_EXIT",
]);
const DOMESTIC_EXCHANGES = new Set(["KRX", "KOSPI", "KOSDAQ"]);
const ENTRY_DECISIONS = new Set(["ENTRY_CANDIDATE", "ADD_CANDIDATE"]);
const EXIT_DECISIONS = new Set(["EXIT_CANDIDATE", "PARTIAL_EXIT_CANDIDATE", "REVIEW_PARTIAL_EXIT", "EXIT_IF_FILLED"]);
const CONVICTION_ICONS = { S: "🟣", A: "🟢", B: "🟡", C: "🟠", D: "🔴" };

function isTradeSignal(record) {
  return TRADE_GATE_VERDICTS.has(record.risk?.verdict);
}

function signalKind(record) {
  if (record.payload?.schema_ver === "5.0" && record.outcome?.decision === "INFO_ONLY") return "관찰";
  const decision = record.outcome?.decision;
  const action = record.payload?.action;
  return ENTRY_DECISIONS.has(decision) || action === "BUY"
    ? "진입"
    : EXIT_DECISIONS.has(decision) || action === "SELL" ? "청산" : "관찰";
}

function targetSignalChannels(record) {
  const market = signalMarket(record);
  const display = SIGNAL_CHANNELS.length === 1 ? SIGNAL_CHANNELS[0] : signalCategory(record);
  return market ? [marketChannelName(market, display), ...(market.transport && encodeSignalEnvelope(record) ? [market.transport] : [])] : [];
}

function targetSignalChannel(record) {
  return targetSignalChannels(record)[0];
}

function display(value) {
  return value === null || value === undefined || value === "" ? "-" : String(value);
}

function money(value, currency = "USD") {
  if (currency === "KRW") return `${Number(value).toLocaleString("ko-KR", { maximumFractionDigits: 0 })}원`;
  return `$${Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

function clip(value, max) {
  const text = display(value);
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function signalPrice(value, exchange) {
  if (!Number.isFinite(value)) return display(value);
  if (signalMarket({ payload: { exchange } })?.id === "JP") return `${value.toLocaleString("ja-JP", { maximumFractionDigits: 4 })}엔`;
  return DOMESTIC_EXCHANGES.has(exchange)
    ? `${value.toLocaleString("ko-KR")}원`
    : `$${value.toLocaleString("en-US", { maximumFractionDigits: 4 })}`;
}

function timeframeLabel(value) {
  const timeframe = String(value || "").trim().toUpperCase();
  if (["D", "1D", "DAY", "1DAY"].includes(timeframe)) return "일봉";
  if (timeframe === "240") return "4시간봉";
  if (["W", "1W"].includes(timeframe)) return "주봉";
  if (["M", "1M"].includes(timeframe)) return "월봉";
  return /^\d+$/.test(timeframe) ? `${timeframe}분봉` : timeframe || "시간봉 미확인";
}

function signalEmbed(record, identity, orderLine) {
  const payload = record.payload || {};
  const risk = record.risk || {};
  const status = [payload.status, payload.ema_align].filter(Boolean).join(" · ") || "-";
  const preview = record.positionPreview;
  const sizing = preview?.available && !preview.blocked
    ? `\n수량 ${display(preview.quantity)}주 · 예상 ${money(preview.positionValue, preview.currency)}`
    : preview?.blocked ? `\n수량 차단 · ${display(preview.reason)}` : "";
  const envelope = encodeSignalEnvelope(record);
  const fields = [
    ...(payload.schema_ver === "5.0" ? [
      { name: "실행 등급", value: payload.action === "BUY" ? clip(`${display(payload.grade)} · ${display(payload.grade_why)}`, 512) : "청산·관찰에는 미적용" },
      { name: "매매 계획", value: clip(`트리거 ${signalPrice(payload.trigger_price, payload.exchange)} · TP1 ${signalPrice(payload.tp1, payload.exchange)} · TP2 ${signalPrice(payload.tp2, payload.exchange)}`, 512) },
      { name: "상위봉", value: `${timeframeLabel(payload.htf)} · ${display(payload.htf_trend)}` },
      { name: "과열", value: `ATR 이격 ${display(payload.atr_multiple)} / 임계 ${display(payload.atr_dot_threshold)} · Sigma ${display(payload.sb_z_score)}` },
      { name: "지표 보유 상태 (참고)", value: payload.indicator_position?.held ? "지표상 보유 · 실제 계좌 보유와 별개" : "지표상 미보유 · 실제 계좌 보유와 별개" },
    ] : []),
    { name: "상태", value: clip(status, 512) },
    { name: "AI 평가", value: clip(payload.ai_summary, 1024) },
    { name: "설명", value: clip(payload.desc, 1024) },
    {
      name: "정보",
      value: clip([payload.market, payload.exchange, timeframeLabel(payload.timeframe)].filter(Boolean).join(" · "), 512),
    },
    {
      name: "자동매매",
      value: clip(`\`${display(risk.verdict)}\` · ${display(risk.reason)}${sizing}\n${orderLine.replaceAll("**", "")}`, 1024),
    },
  ].filter((field) => field.value !== "-");
  return {
    color: isTradeSignal(record) ? 0x57F287 : payload.action === "SELL" ? 0xED4245 : 0xFEE75C,
    title: clip(`[${timeframeLabel(payload.timeframe)}] ${CONVICTION_ICONS[payload.conviction] || "⚪"} ${display(payload.conviction)} · ${display(payload.type)}`, 256),
    description: clip([
      `**${identity} · ${display(payload.exchange)}**`,
      `${signalPrice(payload.price, payload.exchange)} · SL ${signalPrice(payload.sl, payload.exchange)} · R/R ${display(payload.rr)}`,
    ].join("\n"), 1024),
    fields,
    ...(envelope ? { author: { name: risk.verdict === "NO_ACTION" ? "관찰정보 연동" : "자동주문 연동", url: `${TRANSPORT_URL_PREFIX}${envelope}` } } : {}),
    ...(record.receivedAt ? { timestamp: record.receivedAt } : {}),
  };
}

function positionPreviewLines(preview) {
  if (!preview) return [];
  if (!preview.available) return [`**자동 수량 미리보기**: 대기 — ${display(preview.reason)}`];
  if (preview.blocked) return [`**자동 수량 미리보기**: 🛑 차단 — ${display(preview.reason)}`];
  return [
    Number.isFinite(preview.autoCapital)
      ? `**실계좌 안전한도**: 계좌 총액 ${money(preview.totalAccountEquity, preview.currency)} / 자동운용 ${(preview.autoCapitalRatio * 100).toFixed(0)}% ${money(preview.autoCapital, preview.currency)}`
      : `**모의계좌**: 평가액 ${money(preview.equity, preview.currency)} / 가용 현금 ${money(preview.availableCash, preview.currency)}`,
    `**자동 수량 미리보기**: **${preview.quantity}주** / 예상 투자금 ${money(preview.positionValue, preview.currency)}`,
    ...(Number.isFinite(preview.projectedPositionRatio)
      ? [`**주문 후 ${Number.isFinite(preview.autoCapital) ? "자동운용금" : "종목"} 비중**: ${preview.projectedPositionRatio.toFixed(2)}% / 최대 ${(preview.positionLimitRatio ?? 0.2) * 100}%`]
      : []),
    ...(Number.isFinite(preview.maxOpenRisk)
      ? [`**동시 손절위험**: 현재 ${money(preview.currentOpenRisk, preview.currency)} / 최대 ${money(preview.maxOpenRisk, preview.currency)} (${(preview.maxOpenRiskRatio * 100).toFixed(1)}%)`]
      : []),
    preview.capitalOnly
      ? "**예상 위험**: 손절가 없음 · 위험금액 계산 불가 · 사용자 승인 필수"
      : `**예상 위험**: 손절 시 ${money(preview.stopLossAmount, preview.currency)} / 적용 한도 ${money(preview.riskBudget, preview.currency)}`,
  ];
}

function payloadLines(payload) {
  return [
    "**TradingView 원본 지표 전체값**",
    ...Object.entries(payload).map(([key, value]) => `\`${key}\`: ${JSON.stringify(value) ?? "undefined"}`),
  ];
}

function formatWebhookRecord(record) {
  const payload = record.payload || {};
  const outcome = record.outcome || {};
  const signal = outcome.signal || {};
  const risk = record.risk || {};
  const identity = formatInstrumentLabel(payload);
  const brokerLabel = record.orderAttempt?.brokerLabel || "키움 모의계좌";
  const orderLine = !record.orderAttempt
    ? "**주문**: 🔒 생성 안 됨"
    : record.orderAttempt.status === "ACCEPTED"
      ? `**주문**: 📨 ${brokerLabel} ${display(record.orderAttempt.side)} ${display(record.orderAttempt.orderQuantity)}주 접수 · 끝 4자리 ${String(record.orderAttempt.orderNo).slice(-4)}`
      : `**주문**: 🛑 ${display(record.orderAttempt.status)} — ${display(record.orderAttempt.reason)}`;

  const market = signalMarket(record);
  if (!record.validation?.ok || outcome.decision === "REJECTED_INVALID" || outcome.decision === "BLOCKED" || !market || (risk.verdict === "BLOCKED_EXCHANGE" && market.id !== "JP")) {
    const reasons = [...(record.validation?.errors || []), ...(outcome.warnings || []), ...(risk.verdict === "BLOCKED_EXCHANGE" ? [risk.reason] : [])].slice(0, 3);
    return {
      channel: "system",
      text: [
        "🛑 **TradingView 웹훅 차단**",
        `**종목**: ${identity}`,
        `**원본 신호**: ${display(payload.type)}`,
        `**사유**: ${reasons.join(" / ") || "알 수 없는 신호"}`,
        "**주문**: 🔒 생성 안 됨",
      ].join("\n"),
    };
  }

  if (outcome.duplicate) {
    return {
      channel: "system",
      text: [
        `♻️ **중복 신호 무시** — ${identity}`,
        `${display(payload.type)} · ${display(payload.price)} · ${display(payload.timeframe)}`,
        "주문 생성 안 됨",
        ...payloadLines(payload),
      ].join("\n"),
    };
  }

  return {
    channel: "signal",
    targetChannel: targetSignalChannel(record),
    targetChannels: targetSignalChannels(record),
    targetCategory: market.category,
    embed: signalCard(record),
    components: signalCardComponents(record),
    transportEmbed: market.transport ? signalEmbed(record, identity, orderLine) : undefined,
    text: [
      `📡 **TradingView ${signalKind(record)} 신호**`,
      `**종목**: ${identity} / ${display(payload.exchange)}`,
      `**원본 신호**: ${display(payload.type)}`,
      `**내부 코드**: \`${display(signal.signalCode)}\`${signal.modifiers?.length ? ` / ${signal.modifiers.join(", ")}` : ""}`,
      `**구분·가격**: ${display(payload.action)} / ${display(payload.price)} / ${timeframeLabel(payload.timeframe)}`,
      `**손절·손익비**: ${display(payload.sl)} / ${display(payload.rr)}`,
      `**확신·점수**: ${display(payload.conviction)} / ${display(payload.score)}`,
      `**판정**: ${DECISION_LABELS[outcome.decision] || display(outcome.decision)}`,
      `**자동매매 게이트**: \`${display(risk.verdict)}\` — ${display(risk.reason)}`,
      `**모의 보유**: ${display(risk.openCount)} / ${risk.maxOpenPositions === null ? "종목 수 제한 없음" : display(risk.maxOpenPositions)}`,
      ...positionPreviewLines(record.positionPreview),
      orderLine,
      ...payloadLines(payload),
      `\`request_id: ${record.requestId}\``,
    ].join("\n"),
  };
}

module.exports = {
  formatWebhookRecord,
  positionPreviewLines,
  timeframeLabel,
  targetSignalChannel,
  targetSignalChannels,
};
