"use strict";
const { managedPosition, positionSignalBlock, sameTimeframe, manualOnly } = require("../trading/position-ownership");
const { SELECTIVE, rthBarClose } = require("../trading/selective-strategy");
const { usSessionClock } = require("../trading/paper-order-executor");
const { tradingDay } = require("../trading/market-calendar");
const { normalizeSignal } = require("../signals/signal-normalizer");

function barsBetween(from, to) {
  if (!rthBarClose(from) || !rthBarClose(to) || to < from || to - from > 370 * 86400000) return null;
  let count = 0;
  // Count session bars, not elapsed four-hour blocks (weekends/DST/early closes).
  const start = Math.floor(from / 86400000) * 86400000 + 12 * 3600000;
  for (let seed = start; seed <= to + 86400000; seed += 86400000) {
    const c = usSessionClock(new Date(seed)), day = tradingDay("US", c.date, c.weekday);
    if (!day.known) return null;
    if (day.closed) continue;
    for (const minutes of day.early ? [570] : [570, 810]) {
      const bar = seed + (minutes - c.minutes) * 60000;
      if (bar > from && bar <= to) count++;
    }
  }
  return count;
}

function observeManagedTrail(broker, record) {
  if (manualOnly(broker, record.payload?.ticker)) return false;
  const owned = managedPosition(broker.tracker.list(), record.payload, broker.environment);
  const signal = normalizeSignal(record.payload);
  const observation = record.payload.action === "CHECK" && signal.known && !signal.orderBlocked
    && (!record.positionEntryRequestId || record.positionEntryRequestId === owned.entryRequestId);
  if (!owned.quantity || owned.family !== "TREND" || (!observation && positionSignalBlock(record, owned))
    || !sameTimeframe(owned.timeframe, record.payload.timeframe)) return false;
  const entry = broker.tracker.list().find(o => o.requestId === owned.entryRequestId), p = record.payload.indicator_position;
  if (entry?.strategyId !== SELECTIVE || entry.indicatorEntryHeld !== true || p?.held !== true
    || !Number.isInteger(entry.indicatorEntryBars) || !Number.isInteger(p.bars)) return false;
  const distance = barsBetween(entry.signalBarTime, record.payload.bar_time);
  if (distance === null || p.bars - entry.indicatorEntryBars !== distance
    || record.payload.bar_time < (entry.lastTrailBar || entry.signalBarTime)) return false;
  const updates: any = {};
  if (Number.isFinite(p.trail_sl) && p.trail_sl > owned.stopPrice && p.trail_sl > (entry.requestedTrailStop || 0)) updates.requestedTrailStop = p.trail_sl;
  const tp1 = entry.target1 || record.payload.tp1;
  if (!entry.target1 && Number.isFinite(tp1) && tp1 > entry.fillPrice) updates.target1 = tp1;
  if (!entry.target2 && Number.isFinite(record.payload.tp2) && record.payload.tp2 > tp1) updates.target2 = record.payload.tp2;
  if (!Object.keys(updates).length) return false;
  broker.tracker.record({ ...entry, ...updates, lastTrailBar: record.payload.bar_time });
  return true;
}

function managedExitRecord(broker, receipts, payload, price, now = Date.now()) {
  if (manualOnly(broker, payload.ticker)) return null;
  const orders = broker.tracker.list(), owned = managedPosition(orders, payload, broker.environment);
  const entry = orders.find(o => o.requestId === owned.entryRequestId);
  if (!owned.quantity || entry?.strategyId !== SELECTIVE || !Number.isFinite(price) || price <= 0) return null;
  const stop = Math.max(owned.stopPrice, entry.requestedTrailStop || 0);
  const breached = price <= stop;
  // Use price-crossing exits only when native target capacity was insufficient for this entry.
  if (!breached && broker.protectionEnabled && entry.targetExecutionMode !== "SERVER") return null;
  const level = entry.target2 > 0 && price >= entry.target2 ? 2 : entry.target1 > 0 && price >= entry.target1 ? 1 : 0;
  if (!breached && !level) return null;
  const source = breached ? "LOCAL_LIVE_STOP" : "LOCAL_TAKE_PROFIT";
  const base = `${entry.requestId}:${breached ? "live-stop" : `target-${level}`}`;
  const previous = orders.filter(o => o.source === source && o.positionEntryRequestId === entry.requestId && (breached || o.partialExitStage === `TP${level}`));
  const pending = previous.find(o => ["ACCEPTED", "PARTIALLY_FILLED", "CANCEL_REQUESTED", "UNKNOWN"].includes(o.status));
  const generation = previous.filter(o => ["CANCELLED", "REJECTED", "EXPIRED", "BLOCKED"].includes(o.status)).length;
  const record = { requestId: pending?.requestId || `${base}:${generation}`, receivedAt: new Date(now).toISOString(),
    source, strategyId: SELECTIVE, positionEntryRequestId: entry.requestId, targetPrice: breached ? null : level === 2 ? entry.target2 : entry.target1,
    payload: { ...payload, timeframe: owned.timeframe, action: "SELL", type: breached ? "저장 손절선 이탈" : `${level}차 목표가 예약`, price, sl: stop },
    outcome: { decision: breached ? "EXIT_CANDIDATE" : "PARTIAL_EXIT_CANDIDATE", signal: { signalCode: breached ? "EXIT_CRASH" : "TAKE_PROFIT", tpLevel: level || undefined } },
    risk: { verdict: breached ? "PAPER_EXIT" : "PAPER_PARTIAL_EXIT", reason: breached ? "실계좌 저장 손절·현재가 이탈" : "저장 목표가 도달 · 서버 조건부 익절" } };
  if (!breached && receipts.partialExitBlocked(broker.id, record)) return null;
  if (!breached && Math.floor(owned.quantity * (level === 2 ? 0.5 : 0.25)) === 0) {
    const key = receipts.partialExitKey(broker.id, payload.exchange, payload.ticker, `TP${level}`);
    receipts.state.partialExits[key] = { status: "SKIPPED_ZERO_QUANTITY", entryRequestId: entry.requestId };
    receipts.write();
    return null;
  }
  return record;
}
module.exports = { barsBetween, observeManagedTrail, managedExitRecord };
