"use strict";

const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { signalMarket } = require("../signals/signal-market");

const PREFIX = "LAZY_SIGNAL_V1:";
const TRANSPORT_URL_PREFIX = "https://discord.com/#";
const ALLOWED_VERDICTS = new Set([
  "BUY_PENDING_APPROVAL", "PAPER_ENTRY", "PAPER_ADD", "PAPER_PARTIAL_EXIT", "PAPER_EXIT",
  "WAIT", "KEEP", "REVIEW_PARTIAL_EXIT",
  "NO_ACTION",
  "BLOCKED_EXCHANGE",
]);
const PAYLOAD_FIELDS = [
  "ticker", "name", "exchange", "timeframe", "action", "type", "price", "sl", "rr", "conviction",
  "momentum_sl", "momentum_tp",
  "daily_above_200ma", "daily_trend", "daily_ema_aligned", "daily_setup_stage",
  "atr_multiple", "atr_dot", "atr_dot_threshold", "sb_z_score", "paper_order_test",
  "schema_ver", "bar_time", "htf", "htf_trend", "htf_ema_aligned", "htf_above_200ma",
  "grade", "grade_why", "trigger_price", "tp1", "tp2", "setup_stage",
  "max_stop", "sl_wide",
];

// Keep the v7 decision evidence across the Discord boundary. This is indicator
// context only, never evidence of broker ownership or a completed exit.
const INDICATOR_FIELDS = {
  stock: "ema_align rs_rating rel_vol res_dist energy energy_limit overheat sb_z rs_line_high",
  market: "bad sector htf_volume htf_trend htf_align htf_above200",
  position: "entry avg bars trail_sl trim_n pyramid held tp1_hit tp2_hit exit_strategy",
  exit: "weak no_trend depth_atr",
  setup: "stage signals_n",
};
function transportPayload(payload = {}) {
  const result = Object.fromEntries(PAYLOAD_FIELDS.filter(key => payload[key] !== undefined).map(key => [key, payload[key]]));
  for (const [block, names] of Object.entries(INDICATOR_FIELDS)) {
    const key = `indicator_${block}`, value = payload[key];
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const fields = names.split(" ");
    result[key] = Object.fromEntries(fields.filter(field => value[field] !== undefined
      && (value[field] === null || ["string", "number", "boolean"].includes(typeof value[field])))
      .map(field => [field, value[field]]));
  }
  return result;
}

function checksum(value) {
  return crypto.createHash("sha256").update(value).digest("base64url").slice(0, 16);
}

function encodeSignalEnvelope(record) {
  if (!ALLOWED_VERDICTS.has(record?.risk?.verdict)) return null;
  if (record.risk.verdict === "NO_ACTION" && record.outcome?.decision !== "INFO_ONLY") return null;
  // Japanese trade intents reach the executor as an explicit non-executable status.
  if (record.risk.verdict === "BLOCKED_EXCHANGE" && (signalMarket(record)?.id !== "JP"
    || !["ENTRY_CANDIDATE", "ADD_CANDIDATE", "EXIT_CANDIDATE", "PARTIAL_EXIT_CANDIDATE", "REVIEW_PARTIAL_EXIT", "WAIT_FOR_CONFIRMATION", "KEEP_IF_FILLED", "EXIT_IF_FILLED"].includes(record.outcome?.decision))) return null;
  const value = {
    requestId: record.requestId,
    receivedAt: record.receivedAt,
    payload: transportPayload(record.payload),
    outcome: {
      decision: record.outcome?.decision,
      signal: record.outcome?.signal,
      state: record.outcome?.state && {
        entrySignalPrice: record.outcome.state.entrySignalPrice,
        entrySignalAt: record.outcome.state.entrySignalAt,
      },
    },
    risk: { verdict: record.risk?.verdict, reason: record.risk?.reason },
  };
  const body = zlib.deflateRawSync(JSON.stringify(value)).toString("base64url");
  const encoded = `${PREFIX}${body}.${checksum(body)}`;
  if (`${TRANSPORT_URL_PREFIX}${encoded}`.length > 2_048) throw new Error("Discord 신호 봉투가 전송 한도를 초과했습니다.");
  return encoded;
}

function decodeSignalEnvelope(value) {
  if (typeof value !== "string" || !value.startsWith(PREFIX)) return null;
  try {
    const [body, signature, extra] = value.slice(PREFIX.length).split(".");
    if (!body || !signature || extra || signature !== checksum(body)) throw new Error("checksum");
    const inflated = zlib.inflateRawSync(Buffer.from(body, "base64url"), { maxOutputLength: 65_536 }).toString("utf8");
    const decoded = JSON.parse(inflated);
    if (!decoded?.requestId || !decoded?.payload?.ticker || !decoded?.payload?.exchange || !decoded?.payload?.action) {
      throw new Error("required fields");
    }
    if (!ALLOWED_VERDICTS.has(decoded?.risk?.verdict)) throw new Error("verdict");
    if (decoded.risk.verdict === "NO_ACTION" && decoded.outcome?.decision !== "INFO_ONLY") throw new Error("observation decision");
    return decoded;
  } catch (error) {
    throw new Error("Discord 신호 봉투가 손상되었거나 올바르지 않습니다.", { cause: error });
  }
}

function decodeSignalEmbed(embed) {
  const url = embed?.author?.url;
  const encoded = typeof url === "string" && url.startsWith(TRANSPORT_URL_PREFIX)
    ? url.slice(TRANSPORT_URL_PREFIX.length)
    : embed?.footer?.text;
  return decodeSignalEnvelope(encoded);
}

module.exports = { decodeSignalEmbed, decodeSignalEnvelope, encodeSignalEnvelope, transportPayload, PAYLOAD_FIELDS, PREFIX, TRANSPORT_URL_PREFIX };
