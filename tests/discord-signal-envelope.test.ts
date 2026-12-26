"use strict";

const assert = require("node:assert/strict");
const { decodeSignalEnvelope, encodeSignalEnvelope } = require("../src/discord/discord-signal-envelope");

const record = {
  requestId: "request-1",
  receivedAt: "2026-08-23T01:00:00.000Z",
  payload: {
    ticker: "005930", name: "삼성전자", exchange: "KRX", timeframe: "240",
    action: "BUY", type: "정석 진입", price: 80000, sl: 77500, rr: 2.2,
    conviction: "A", paper_order_test: true, raw_debug_payload: "x".repeat(10_000),
  },
  outcome: { decision: "ENTRY_CANDIDATE", signal: { signalCode: "ENTRY_STANDARD" } },
  risk: { verdict: "PAPER_ENTRY", reason: "모의 진입" },
  orderAttempt: { status: "ERROR", reason: "키움 주문 실패" },
};

const encoded = encodeSignalEnvelope(record);
assert(encoded.startsWith("LAZY_SIGNAL_V1:"));
assert.deepEqual(decodeSignalEnvelope(encoded), {
  requestId: record.requestId,
  receivedAt: record.receivedAt,
  payload: Object.fromEntries(Object.entries(record.payload).filter(([key]) => key !== "raw_debug_payload")),
  outcome: record.outcome,
  risk: { verdict: record.risk.verdict, reason: record.risk.reason },
});
assert(encodeSignalEnvelope({ ...record, orderAttempt: { status: "BLOCKED" } }));
const waitRecord = {
  ...record,
  payload: { ...record.payload, action: "SELL", type: "🚫 진입 무효" },
  outcome: { decision: "WAIT_FOR_CONFIRMATION", signal: { signalCode: "ENTRY_INVALIDATED" }, state: { entrySignalPrice: 80000, entrySignalAt: record.receivedAt, ignored: "x" } },
  risk: { verdict: "WAIT", reason: "확정/만료 대기" },
};
assert.deepEqual(decodeSignalEnvelope(encodeSignalEnvelope(waitRecord)).outcome.state, {
  entrySignalPrice: 80000, entrySignalAt: record.receivedAt,
});
assert(encodeSignalEnvelope({ ...record, risk: { verdict: "BUY_PENDING_APPROVAL" } }));
assert.equal(encodeSignalEnvelope({ ...record, risk: { verdict: "NO_ACTION" } }), null);
const observation = { ...record, payload: { ...record.payload, action: "CHECK", type: "과열 경고" },
  outcome: { decision: "INFO_ONLY", signal: { signalCode: "OVERHEAT_WARNING" } }, risk: { verdict: "NO_ACTION" } };
assert.equal(decodeSignalEnvelope(encodeSignalEnvelope(observation)).outcome.decision, "INFO_ONLY", "known observation crosses boundary without trading authority");
assert.equal(decodeSignalEnvelope("Lazy Alpha"), null);
assert.throws(() => decodeSignalEnvelope(`${encoded}broken`), /신호 봉투/);

const evidence = {
  ...record,
  payload: { ...record.payload, max_stop: 7, sl_wide: false,
    indicator_stock: { rs_rating: 89, rel_vol: 1.5, res_dist: null, energy_limit: 7, overheat: false, private_note: "omit" },
    indicator_market: { bad: false, htf_volume: "ACCUMULATION", sector: "TEST", htf_above200: true },
    indicator_position: { held: false, trail_sl: null, trim_n: 0, pyramid: 0, account_no: "omit" },
    indicator_exit: { weak: false, no_trend: false, depth_atr: 0 },
    indicator_setup: { stage: "COMPLETE", signals_n: 2 },
    indicator_verdict: { checks_ok: 4, checks_total: 5 },
  },
};
const carried = decodeSignalEnvelope(encodeSignalEnvelope(evidence)).payload;
assert.equal(carried.max_stop, 7);
assert.equal(carried.sl_wide, false);
assert.equal(carried.indicator_stock.res_dist, null);
assert.equal(carried.indicator_stock.rel_vol, 1.5);
assert.equal(carried.indicator_stock.private_note, undefined);
assert.equal(carried.indicator_position.held, false);
assert.equal(carried.indicator_position.trail_sl, null);
assert.equal(carried.indicator_position.account_no, undefined);
assert.deepEqual(carried.indicator_market, evidence.payload.indicator_market);
assert.deepEqual(carried.indicator_exit, evidence.payload.indicator_exit);
assert.deepEqual(carried.indicator_setup, evidence.payload.indicator_setup);
assert.equal(carried.indicator_verdict, undefined); // Long display-only prose is not order evidence.
assert.equal(decodeSignalEnvelope(encoded).payload.indicator_stock, undefined); // No invented evidence for old envelopes.

console.log("discord-signal-envelope test OK");
