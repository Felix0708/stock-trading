"use strict";
const { managedPosition, positionSignalBlock, sameTimeframe, manualOnly } = require("../trading/position-ownership");
const { DAILY, selectiveStrategy, selectiveWindow, rthBarClose, selectiveSessionOpen } = require("../trading/selective-strategy");
const { usSessionClock, usSession } = require("../trading/paper-order-executor");
const { tradingDay } = require("../trading/market-calendar");
const { normalizeSignal } = require("../signals/signal-normalizer");

function barsBetween(from, to, timeframe = "240") {
  if (!rthBarClose(from, timeframe) || !rthBarClose(to, timeframe) || to < from || to - from > 370 * 86400000) return null;
  let count = 0;
  // Count session bars, not elapsed four-hour blocks (weekends/DST/early closes).
  const start = Math.floor(from / 86400000) * 86400000 + 12 * 3600000;
  for (let seed = start; seed <= to + 86400000; seed += 86400000) {
    const c = usSessionClock(new Date(seed)), day = tradingDay("US", c.date, c.weekday);
    if (!day.known) return null;
    if (day.closed) continue;
    for (const minutes of day.early || sameTimeframe(timeframe, "1D") ? [570] : [570, 810]) {
      const bar = seed + (minutes - c.minutes) * 60000;
      if (bar > from && bar <= to) count++;
    }
  }
  return count;
}

function observeManagedTrail(broker, record) {
  if (manualOnly(broker, record.payload?.ticker)) return false;
  const owned = managedPosition(broker.tracker.list(), record.payload, broker.environment);
  if (owned.manualPlanRevision) return false;
  const signal = normalizeSignal(record.payload);
  const observation = record.payload.action === "CHECK" && signal.known && !signal.orderBlocked
    && (!record.positionEntryRequestId || record.positionEntryRequestId === owned.entryRequestId);
  if (!owned.quantity || owned.family !== "TREND" || (!observation && positionSignalBlock(record, owned))
    || !sameTimeframe(owned.timeframe, record.payload.timeframe)) return false;
  const entry = broker.tracker.list().find(o => o.requestId === owned.entryRequestId), p = record.payload.indicator_position;
  if (entry?.strategyId === DAILY && !selectiveWindow(record)) return false;
  if (!selectiveStrategy(entry?.strategyId) || entry.indicatorEntryHeld !== true || p?.held !== true
    || !Number.isInteger(entry.indicatorEntryBars) || !Number.isInteger(p.bars)) return false;
  const distance = barsBetween(entry.signalBarTime, record.payload.bar_time, owned.timeframe);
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

function managedStopPrice(book, now = Date.now()) {
  if (![book?.currentPrice, book?.bid, book?.ask].every(n => Number.isFinite(n) && n > 0)
    || book.ask < book.bid || !Number.isFinite(book.observedAt) || book.observedAt > now || now - book.observedAt >= 60000) throw Error("손절 감시 최신 호가 확인 필요");
  return book.bid; // A fresh bid is executable-side evidence; last trade can predate this session.
}

async function managedStopQuote(broker, payload) {
  // Use the existing market aliases without ever sending orders through the fallback.
  const exchange = ({ NASDAQ: "ND", NYSE: "NY", AMEX: "NA", NYSEARCA: "NA", ARCA: "NA", BATS: "NA" })[payload.exchange] || payload.exchange;
  const request = { exchange, symbol: payload.ticker, timeZone: broker.strategy?.quoteTimeZone };
  try {
    const book = await broker.overseasClient.getUsOrderBook(request);
    managedStopPrice(book);
    return book;
  } catch (primaryError) {
    if (!broker.stopQuoteSource) throw primaryError;
    const minutes = usSessionClock(new Date()).minutes;
    const book = await broker.stopQuoteSource({ ...request, overnight: minutes < 240 || minutes >= 1200 });
    managedStopPrice(book);
    return book;
  }
}

// No broker writes: admission check using the same durable SL as the running monitor.
// A fresh auxiliary quote alone cannot prove the owning broker can execute an exit.
async function dailyProtectionCoverage(broker, receipts, payload, holdings, enabled) {
  const fail = reason => { throw Error(reason); };
  const orders = broker.tracker.list(), owned = managedPosition(orders, payload, broker.environment);
  const entry = orders.find(o => o.requestId === owned.entryRequestId);
  if (!((broker.id === "KIWOOM" && broker.environment === "live") || (["KIWOOM", "KIS"].includes(broker.id) && broker.environment === "mock" && broker.strategy?.environment === "mock")) || broker.strategy?.id !== DAILY
    || entry?.strategyId !== DAILY || !enabled || !owned.quantity) fail("일봉 자동 보호 실행 상태 확인 필요");
  const holding = holdings.find(h => h.code === payload.ticker);
  if (!holding || !Number.isInteger(holding.quantity) || holding.quantity < owned.quantity) fail("실제 잔고와 자동 보유 수량 대조 필요");
  if (entry.localStopBreach) fail("손절 이탈 청산 대기 중");
  if (entry.reconciliationRequired) fail("기존 진입 체결 대조 필요");
  const { currentProtection } = require("./broker-protection");
  const protection = currentProtection(broker, receipts, payload); // Retain unknown STOP/TP intent checks.
  const active = orders.filter(o => o.environment === broker.environment && o.symbol === payload.ticker
    && !["FILLED", "CANCELLED", "REJECTED", "EXPIRED", "CLOSED", "BLOCKED"].includes(o.status));
  if (active.some(o => o.reconciliationRequired || ["UNKNOWN", "SUBMITTING", "CANCEL_REQUESTED"].includes(o.status) || o.cancelSubmitted
    || (o.side === "SELL" && !["BROKER_STOP", "BROKER_TP"].includes(o.orderStyle)))) fail("기존 주문 취소·체결·잔량 확인 필요");
  const stop = Math.max(owned.stopPrice, entry.requestedTrailStop || 0);
  if (!Number.isFinite(stop) || stop <= 0) fail("저장 손절선 확인 필요");
  const now = Date.now(), verifiedAt = Date.parse(protection?.protectionVerifiedAt);
  const freshNative = protection?.status === "ACCEPTED" && !protection.cancelSubmitted
    && protection.protectionEntryId === owned.entryRequestId
    && verifiedAt <= now && now - verifiedAt < 60000;
  if (usSession(new Date(now)) === "REGULAR" && freshNative
    && protection.remainingQuantity === owned.quantity && protection.stopPrice >= stop) {
    return { ...payload, entryRequestId: owned.entryRequestId, quantity: owned.quantity, stopPrice: stop, observedAt: verifiedAt, mode: "BROKER_STOP" };
  }
  if (protection && ["ACCEPTED", "PARTIALLY_FILLED"].includes(protection.status) && !freshNative) fail("기존 STOP 조회 갱신 필요");
  if (!selectiveSessionOpen("SELL", now, DAILY, broker.overnightSellEnabled, broker)) fail("서버 손절 매도 가능 시간 아님");
  // Reserved native exits can be released by the existing cancel/reconcile path;
  // unexplained unavailable shares cannot be treated as immediately sellable.
  const reserved = active.filter(o => ["BROKER_STOP", "BROKER_TP"].includes(o.orderStyle) && o.status === "ACCEPTED"
    && (o.protectionEntryId || o.positionEntryRequestId) === owned.entryRequestId
    && Date.parse(o.protectionVerifiedAt) <= now && now - Date.parse(o.protectionVerifiedAt) < 60000)
    .reduce((sum, o) => sum + (Number.isInteger(o.remainingQuantity) && o.remainingQuantity > 0 ? o.remainingQuantity : 0), 0);
  if (!Number.isInteger(holding.tradableQuantity) || holding.tradableQuantity < 0
    || holding.tradableQuantity + reserved < owned.quantity) fail("매도가능수량·기존 보호주문 예약 수량 확인 필요");
  if (!["getUsOrderBook", "placeUsLimitOrder", "cancelUsOrder", "getUsOrderExecutions"].every(k => typeof broker.overseasClient[k] === "function")) fail("서버 손절 매도·취소 경로 확인 필요");
  const exchange = ({ NASDAQ: "ND", NYSE: "NY", AMEX: "NA", NYSEARCA: "NA", ARCA: "NA", BATS: "NA" })[payload.exchange] || payload.exchange;
  const book = await broker.overseasClient.getUsOrderBook({ exchange, symbol: payload.ticker, timeZone: broker.strategy.quoteTimeZone });
  const bid = managedStopPrice(book);
  if (bid <= stop) {
    managedExitRecord(broker, receipts, payload, bid, Date.now(), book); // Persist breach, never admit fresh risk on rebound.
    fail("손절 이탈 청산 대기 중");
  }
  return { ...payload, entryRequestId: owned.entryRequestId, quantity: owned.quantity, stopPrice: stop, observedAt: book.observedAt, mode: "SERVER" };
}

function managedExitRecord(broker, receipts, payload, price, now = Date.now(), quote = undefined) {
  if (manualOnly(broker, payload.ticker)) return null;
  const orders = broker.tracker.list(), owned = managedPosition(orders, payload, broker.environment);
  const entry = orders.find(o => o.requestId === owned.entryRequestId);
  if (entry?.manualExitPlan?.indicator) return Number.isFinite(price) && price > 0
    ? require("./indicator-management").indicatorExitRecord(broker, payload, price, now) : null;
  if (!owned.quantity || (!entry?.manualExitPlan && !selectiveStrategy(entry?.strategyId)) || !Number.isFinite(price) || price <= 0) return null;
  const stop = Math.max(owned.stopPrice, entry.requestedTrailStop || 0);
  const daily = entry.strategyId === DAILY || Boolean(entry.manualExitPlan);
  if (daily && price <= stop && !entry.localStopBreach) {
    // Persist the observed breach on the owned entry before any cancel/order call.
    // Restarts or a later rebound must not erase an already-triggered stop exit.
    broker.tracker.record({ ...entry, localStopBreach: { at: new Date(now).toISOString(), price, stop,
      ...(quote ? { source: quote.source, observedAt: quote.observedAt } : {}) } });
  }
  const breached = price <= stop || (daily && Boolean(entry.localStopBreach));
  // An after-hours daily entry can be waiting for the next RTH STOP registration.
  // Monitor its saved targets meanwhile; native target orders still take precedence.
  const waitingOutsideRth = entry.strategyId === DAILY && usSession(new Date(now)) !== "REGULAR"
    && !orders.some(o => o.orderStyle === "BROKER_TP" && o.positionEntryRequestId === entry.requestId
      && ["ACCEPTED", "PARTIALLY_FILLED", "CANCEL_REQUESTED", "UNKNOWN"].includes(o.status));
  if (!breached && broker.protectionEnabled && entry.targetExecutionMode !== "SERVER" && !waitingOutsideRth) return null;
  const level = entry.target2 > 0 && price >= entry.target2 ? 2 : entry.target1 > 0 && price >= entry.target1 ? 1 : 0;
  if (!breached && !level) return null;
  const source = breached ? "LOCAL_LIVE_STOP" : "LOCAL_TAKE_PROFIT";
  const fullExit = breached || Boolean(entry.manualExitPlan);
  const base = `${entry.requestId}:${entry.manualExitPlan ? `v${entry.manualExitPlan.revision}:` : ""}${breached ? "live-stop" : `target-${level}`}`;
  const previous = orders.filter(o => o.source === source && o.positionEntryRequestId === entry.requestId && (fullExit || o.partialExitStage === `TP${level}`));
  const pending = previous.find(o => ["ACCEPTED", "PARTIALLY_FILLED", "CANCEL_REQUESTED", "UNKNOWN"].includes(o.status));
  const generation = previous.filter(o => ["CANCELLED", "REJECTED", "EXPIRED", "BLOCKED"].includes(o.status)).length;
  const record = { requestId: pending?.requestId || `${base}:${generation}`, receivedAt: new Date(now).toISOString(),
    source, strategyId: entry.strategyId, partialExitPolicy: entry.partialExitPolicy, positionEntryRequestId: entry.requestId, targetPrice: breached ? null : level === 2 ? entry.target2 : entry.target1,
    ...(entry.manualExitPlan ? { manualPlanRevision: entry.manualExitPlan.revision, evaluationIssues: entry.evaluationIssues } : {}),
    payload: { ...payload, timeframe: owned.timeframe, action: "SELL", type: breached ? "저장 손절선 이탈" : `${level}차 목표가 예약`, price, sl: stop },
    outcome: { decision: fullExit ? "EXIT_CANDIDATE" : "PARTIAL_EXIT_CANDIDATE", signal: { signalCode: breached ? "EXIT_CRASH" : fullExit ? "EXIT_FINAL" : "TAKE_PROFIT", tpLevel: fullExit ? undefined : level || undefined } },
    risk: { verdict: fullExit ? "PAPER_EXIT" : "PAPER_PARTIAL_EXIT", reason: breached ? "저장 손절·현재가 이탈" : "저장 목표가 도달 · 서버 조건부 익절" } };
  if (entry.manualExitPlan) return record;
  if (!breached && receipts.partialExitBlocked(broker.id, record)) return null;
  if (!breached && Math.floor(owned.quantity * (level === 2 ? 0.5 : 0.25)) === 0) {
    const key = receipts.partialExitKey(broker.id, payload.exchange, payload.ticker, `TP${level}`);
    receipts.state.partialExits[key] = { status: "SKIPPED_ZERO_QUANTITY", entryRequestId: entry.requestId };
    receipts.write();
    return null;
  }
  return record;
}
module.exports = { barsBetween, observeManagedTrail, managedExitRecord, managedStopPrice, managedStopQuote, dailyProtectionCoverage };
