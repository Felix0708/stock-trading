"use strict";

const { managedPosition, normalizedTimeframe, manualOnlySymbols } = require("./position-ownership");
const { usSessionClock, shouldDelayOrder } = require("./paper-order-executor");
const { tradingDay } = require("./market-calendar");
const SELECTIVE = "LA-4H-SELECTIVE-1.2";
const pending = o => ["ACCEPTED", "PARTIALLY_FILLED", "CANCEL_REQUESTED", "UNKNOWN"].includes(o.status);
const positive = n => Number.isFinite(n) && n > 0;
const blocked = reason => ({ available: true, blocked: true, quantity: 0, reason });

function selectiveConfig(env = process.env) {
  if (!env.ACCOUNT_STRATEGY) return null;
  if (env.ACCOUNT_STRATEGY !== SELECTIVE) throw Error("지원하지 않는 ACCOUNT_STRATEGY");
  // Rates are account-specific planning buffers, not fabricated broker fees.
  const costBps = Number(env.ACCOUNT_COST_BUFFER_BPS), slippageBps = Number(env.ACCOUNT_SLIPPAGE_BUFFER_BPS);
  if (![costBps, slippageBps].every(n => positive(n) && n <= 500)) throw Error("실계좌 비용·슬리피지 여유(bps)를 명시해야 합니다.");
  const quoteTimeZone = env.ACCOUNT_QUOTE_TIME_ZONE;
  if (!["America/New_York", "Asia/Seoul"].includes(quoteTimeZone)) throw Error("호가 응답 시각의 검증된 시간대 필요");
  const fs = require("node:fs");
  if (!env.ACCOUNT_INSTRUMENT_METADATA_FILE) throw Error("검증된 현물 주식·섹터 자료 파일 필요");
  const instruments = JSON.parse(fs.readFileSync(env.ACCOUNT_INSTRUMENT_METADATA_FILE, "utf8"));
  if (!instruments || Array.isArray(instruments)) throw Error("종목 메타데이터 형식 오류");
  for (const [symbol, row] of Object.entries(instruments) as [string, any][]) {
    if (!/^[A-Z][A-Z0-9.-]{0,11}$/.test(symbol) || !["STOCK", "ETF", "ETN", "OTHER"].includes(row.kind)
      || !row.sector || !/^https:\/\//.test(row.source || "") || !Number.isFinite(Date.parse(row.verifiedAt))) throw Error("종목 종류·섹터·출처·검증일 누락");
  }
  const manualOrders = require("./manual-open-orders").loadManualOrders(env.ACCOUNT_MANUAL_ORDERS_FILE);
  return { id: SELECTIVE, costBps, slippageBps, instruments, quoteTimeZone, manualOrders,
    manualOnlySymbols: manualOnlySymbols(env.ACCOUNT_MANUAL_ONLY_SYMBOLS) };
}

function selectiveBroker(broker) { return broker.id === "KIWOOM" && broker.environment === "live" && broker.strategy?.id === SELECTIVE; }

// Reuse the existing Kiwoom live session policy; selection must not replace it.
function selectiveSessionOpen(action, now = Date.now()) {
  if (!["BUY", "SELL"].includes(action)) return false;
  return !shouldDelayOrder({ payload: { exchange: "NASDAQ", action },
    risk: { verdict: action === "BUY" ? "PAPER_ENTRY" : "PAPER_EXIT" } },
    new Date(now), { id: "KIWOOM", environment: "live" });
}

// RTH 4H chart: 09:30→13:30, then a shortened closing bar (including early closes).
function rthBarClose(barTime) {
  if (!Number.isSafeInteger(barTime)) return null;
  const c = usSessionClock(new Date(barTime)), day = tradingDay("US", c.date, c.weekday);
  const close = day.early ? 780 : 960;
  if (!day.known || day.closed || ![570, 810].includes(c.minutes) || c.minutes >= close || barTime % 60000) return null;
  return barTime + (Math.min(c.minutes + 240, close) - c.minutes) * 60000;
}

function selectiveWindow(record, now = Date.now()) {
  const end = rthBarClose(record.payload?.bar_time), received = Date.parse(record.receivedAt);
  if (!end || !Number.isFinite(received) || received < end || received > end + 300000) return null;
  // Closing-bar entries use the same immediate five-minute window in after-hours.
  // Never roll stale signals into the following session.
  return { opens: end, expires: end + 300000 };
}

function selectivePrice(record, quote, now = Date.now()) {
  const p = record.payload, original = record.originalSignalPrice ?? p.price;
  if (![original, p.sl, quote?.bid, quote?.ask, quote?.currentPrice].every(positive)
    || quote.ask < quote.bid || now - quote.observedAt >= 60000 || quote.observedAt > now
    || !Number.isFinite(quote.observedAt)) throw Error("최신 양방향 호가 확인 필요");
  if ((quote.ask - quote.bid) / ((quote.ask + quote.bid) / 2) > 0.003) throw Error("스프레드 0.3% 초과");
  if (quote.currentPrice <= p.sl || quote.bid <= p.sl) throw Error("현재가가 손절 기준 이탈");
  const ceiling = original + 0.25 * (original - p.sl);
  if (quote.ask > ceiling || original <= p.sl) throw Error("원 신호 대비 0.25R 추격 한도 초과");
  const price = Math.min(ceiling, quote.ask), scale = price < 1 ? 10000 : 100;
  return Math.floor(price * scale + 1e-8) / scale;
}

function selectiveSignalReason(record, config) {
  const p = record.payload, s = p.indicator_stock, m = p.indicator_market;
  if (config.manualOnlySymbols?.includes(p.ticker)) return "수동 전용 종목 · 자동매매 제외";
  const add = record.risk?.verdict === "PAPER_ADD";
  if (!["5.0", "5.1"].includes(p.schema_ver) || normalizedTimeframe(p.timeframe) !== "240") return "신규 JSON 4H 신호만 허용";
  if (!(add ? ["ADD_PYRAMID", "ADD_STRONG_PULLBACK"] : ["ENTRY_STANDARD", "ENTRY_BREAKOUT"]).includes(record.outcome?.signal?.signalCode)) return "선별 전략 진입 유형 아님";
  if (!["GO", "HALF"].includes(p.grade) || !["S", "A", "B"].includes(p.conviction)) return "GO/HALF·S/A/B만 진입";
  if (!s || !m || !["D", "1D"].includes(p.htf) || p.htf_trend !== "BULL" || p.htf_ema_aligned !== true
    || !["ACCUMULATION", "NEUTRAL"].includes(m.htf_volume) || m.bad !== false) return "일봉 추세·시장 조건 불충족";
  if (p.htf_above_200ma !== true) {
    if (p.htf_above_200ma !== false) return "200일선 위·아래 자료 확인 필요";
    if (add) return "200일선 회복 전 추매 금지";
    if (p.grade !== "GO" || !["S", "A"].includes(p.conviction)) return "200일선 아래는 S/A·GO 신규 진입만 허용";
  }
  if (!Number.isFinite(s.rs_rating) || s.rs_rating < 80 || !Number.isFinite(s.rel_vol)
    || s.rel_vol < (record.outcome.signal.signalCode === "ENTRY_BREAKOUT" ? 1.5 : 1)) return "RS·상대 거래량 조건 불충족";
  if (!positive(s.energy_limit) || !Number.isFinite(s.energy) || s.energy < 0 || s.energy > s.energy_limit
    || s.overheat !== false || p.sl_wide !== false || !Number.isFinite(s.sb_z) || s.sb_z > 2.5) return "과열·손절폭 자료 불충족";
  if (![p.price, p.sl, p.max_stop].every(positive) || p.sl >= p.price || (p.price - p.sl) / p.price * 100 > Math.min(7, p.max_stop)) return "현재 매수가 기준 손절폭 초과";
  const target = add ? [p.tp1, p.tp2].find(t => positive(t) && t > p.price) : p.tp1;
  if (!positive(target) || target <= p.price || !Number.isFinite(s.res_dist) || s.res_dist <= 0) return "미도달 목표가·저항 근거 필요";
  const resistance = (record.originalSignalPrice ?? p.price) * (1 + s.res_dist / 100);
  const cost = (config.costBps + config.slippageBps) / 10000;
  const reward = Math.min(target, resistance) * (1 - cost) - p.price * (1 + cost);
  const risk = p.price * (1 + cost) - p.sl * (1 - cost);
  if (reward / risk < 2) return "비용 반영 목표/저항 손익비 2 미만";
  return "";
}

function selectiveRewardRisk(record, config) {
  const p = record.payload, c = (config.costBps + config.slippageBps) / 10000;
  const resistance = (record.originalSignalPrice ?? p.price) * (1 + p.indicator_stock?.res_dist / 100);
  const target = record.risk?.verdict === "PAPER_ADD" ? [p.tp1, p.tp2].find(t => t > p.price) : p.tp1;
  const ratio = (Math.min(target, resistance) * (1 - c) - p.price * (1 + c)) / (p.price * (1 + c) - p.sl * (1 - c));
  return Number.isFinite(ratio) ? ratio : -1;
}

function strategyOrders(orders, config: any = {}) {
  const ledger = orders.filter(o => o.environment === "live" && !config.manualOnlySymbols?.includes(o.symbol));
  const entries = new Set(ledger.filter(o => o.strategyId === SELECTIVE && o.entryType === "PAPER_ENTRY").map(o => o.requestId));
  return ledger.filter(o => o.strategyId === SELECTIVE || entries.has(o.positionEntryRequestId) || entries.has(o.protectionEntryId));
}

// Shared by intake and the periodic monitor: loss latches must not depend on a new BUY arriving.
function markSelectiveLoss(orders, holdings, fx, state, config, now = Date.now()) {
  if (!positive(state.initialBudgetKrw)) return; // Initialized once by the first fully verified candidate.
  if (!positive(fx)) throw Error("전략 손실 감시 환율 미확인");
  const ledger = strategyOrders(orders, config), cost = (config.costBps + config.slippageBps) / 10000;
  let marked = 0, cashFlow = 0;
  for (const o of ledger) if (o.filledQuantity > 0) {
    if (!positive(o.fillPrice)) throw Error("전략 체결가 미확인");
    cashFlow += (o.side === "SELL" ? 1 - cost : -(1 + cost)) * o.filledQuantity * o.fillPrice;
  }
  const symbols = new Map<string, any>(ledger.map(o => [o.symbol, { ticker: o.symbol, exchange: o.market }]));
  for (const payload of symbols.values()) {
    const held = managedPosition(ledger, payload, "live");
    if (!held.quantity) continue;
    const holding = holdings.find(h => h.code === payload.ticker);
    if (!holding || holding.quantity < held.quantity || !positive(holding.currentPrice)) throw Error("전략 보유 평가 미확인");
    marked += held.quantity * holding.currentPrice * (1 - cost);
  }
  const cumulative = (marked + cashFlow) * fx, date = usSessionClock(new Date(now)).date;
  const lossScope = [...(config.manualOnlySymbols || [])].sort().join(",");
  if (state.lossScope !== lossScope && (lossScope || state.lossScope !== undefined)) {
    // Removing a manual cycle is not a trading gain/loss. Keep existing stop latches.
    state.dayStartPnl = cumulative; state.lastPnl = cumulative; state.lossScope = lossScope;
  }
  if (state.date !== date) { state.dayStartPnl = state.lastPnl ?? cumulative; state.date = date; state.dailyStopped = false; }
  state.lastPnl = cumulative;
  state.dailyStopped ||= cumulative - state.dayStartPnl <= -state.initialBudgetKrw * 0.02;
  state.stopped ||= cumulative <= -state.initialBudgetKrw * 0.05;
  state.markedAt = new Date(now).toISOString();
}

function selectivePreview(record, account, orders, state, config, now = Date.now()) {
  const reason = selectiveSignalReason(record, config);
  if (reason) return blocked(reason);
  const p = record.payload, add = record.risk.verdict === "PAPER_ADD", fx = account.usdExchangeRate;
  const manualPending = account.manualPending || [];
  if (!Array.isArray(manualPending) || manualPending.some(o => !Number.isSafeInteger(o.remainingQuantity) || o.remainingQuantity <= 0
    || !positive(o.limitPrice) || !account.instruments?.[o.symbol]?.sector)) return blocked("수동 미체결 수량·가격·섹터 확인 필요");
  if (manualPending.some(o => o.symbol === p.ticker)) return blocked("같은 종목의 수동 매수 미체결 유지 중 · 중복 매수 방지");
  if (!selectiveSessionOpen("BUY", now)) return blocked("기존 키움 실계좌 매수 시간대 밖");
  const window = selectiveWindow(record, now);
  if (!window || now < window.opens || now >= window.expires) return blocked("확정 RTH 봉·실행 유효시간 불충족");
  if (!positive(fx) || !Number.isFinite(account.orderableCash) || account.orderableCash < 0) return blocked("주문가능현금·환율 확인 필요");
  if (account.instrument?.kind !== "STOCK" || account.instrument?.holdingOnly || account.instrument?.sectorUnverified || !account.instrument?.sector || !account.metadataComplete) return blocked("현물 주식·섹터 메타데이터 확인 필요");
  if (!positive(account.totalAccountEquity)) return blocked("전체 계좌 순자산 확인 필요");
  if (!Array.isArray(account.usHoldings) || account.usHoldings.some(h => !Number.isInteger(h.quantity) || h.quantity < 0
    || (h.quantity > 0 && !positive(h.evaluationAmount)))) return blocked("수동 보유 포함 섹터 평가금액 확인 필요");
  const ledger = orders.filter(o => o.environment === "live" && !config.manualOnlySymbols?.includes(o.symbol));
  if (ledger.some(o => pending(o) && o.side === "BUY" && !Number.isFinite(o.plannedInvestment))) return blocked("기존 미체결 위험 확인 필요");
  const symbols = new Map<string, any>(ledger.map(o => [o.symbol, { ticker: o.symbol, exchange: o.market }]));
  const positions = [...symbols.values()].map(payload => ({ payload, owned: managedPosition(ledger, payload, "live") }));
  const owned = managedPosition(ledger, p, "live"), entry = ledger.find(o => o.requestId === owned.entryRequestId);
  const cost = (config.costBps + config.slippageBps) / 10000;
  let deployed = 0, risk = 0;
  const slots = new Set();
  for (const { payload, owned: held } of positions.filter(row => row.owned.quantity > 0)) {
    const holding = account.usHoldings.find(h => h.code === payload.ticker);
    if (!holding || holding.quantity < held.quantity || !positive(holding.currentPrice) || !positive(held.averagePrice) || !positive(held.stopPrice)) return blocked("자동 보유·현재 평가·손절 대조 필요");
    const opening = ledger.find(o => o.requestId === held.entryRequestId);
    if (opening?.strategyId !== SELECTIVE) return blocked("별도 실계좌 장부에 다른 전략 보유 존재");
    slots.add(payload.ticker);
    deployed += held.quantity * held.averagePrice;
    risk += held.quantity * Math.max(0, held.averagePrice * (1 + cost) - held.stopPrice * (1 - cost));
    if (payload.ticker !== p.ticker && account.instruments[payload.ticker]?.sector === account.instrument.sector) return blocked("같은 섹터 자동관리 보유 존재");
  }
  for (const o of strategyOrders(ledger)) {
    if (o.side === "BUY" && pending(o)) {
      if (!Number.isInteger(o.remainingQuantity) || o.remainingQuantity < 0 || !positive(o.limitPrice) || !positive(o.stopPrice)) return blocked("미체결 잔량 위험 확인 필요");
      slots.add(o.symbol);
      deployed += o.remainingQuantity * o.limitPrice;
      risk += o.remainingQuantity * Math.max(0, o.limitPrice * (1 + cost) - o.stopPrice * (1 - cost));
      if (o.symbol !== p.ticker && account.instruments[o.symbol]?.sector === account.instrument.sector) return blocked("같은 섹터 미체결 진입 존재");
    }
  }
  if (!state.initialBudgetKrw) {
    if (ledger.some(o => o.strategyId === SELECTIVE)) return blocked("전략 초기 예산 기록 분실 · 자동 초기화 금지");
    state.initialBudgetKrw = Math.min(10000000, account.orderableCash * fx);
    state.startedAt = new Date(now).toISOString();
  }
  if (!positive(state.initialBudgetKrw) || state.initialBudgetKrw > 10000000) return blocked("저장된 초기 예산 범위 오류");
  try { markSelectiveLoss(ledger, account.usHoldings, fx, state, config, now); }
  catch (error) { return blocked(error.message); }
  const cumulative = state.lastPnl;
  if (state.stopped || state.dailyStopped) return blocked("전략 누적/당일 손실 한도 도달 · 보호·청산은 계속");
  const budget = Math.max(0, Math.min(state.initialBudgetKrw, state.initialBudgetKrw + cumulative));
  if (!add && (slots.size >= 2 || account.hasExistingPosition)) return blocked("최대 2종목 또는 기존 수동/자동 보유와 중복");
  if (add && (!owned.quantity || entry?.strategyId !== SELECTIVE || p.price * (1 - cost) <= owned.averagePrice * (1 + cost))) return blocked("동일 전략의 비용 반영 수익 중 보유만 추매");
  if (add && ledger.some(o => o.side === "SELL" && o.positionEntryRequestId === owned.entryRequestId
    && (o.filledQuantity > 0 || (pending(o) && o.orderStyle !== "BROKER_TP")))) return blocked("부분청산 시작 후 추매 금지");
  const riskCap = Math.min(budget * (p.conviction === "B" ? 0.005 : 0.01), add ? entry.cycleRiskCapKrw : Infinity);
  if (!positive(riskCap)) return blocked("진입 시 고정 위험 한도 확인 필요");
  const existingRisk = owned.quantity * Math.max(0, owned.averagePrice * (1 + cost) - owned.stopPrice * (1 - cost));
  if (add && p.sl > owned.stopPrice) return { ...blocked("새 추매 손절선의 증권사 상향 확인 필요"), retryable: true };
  const unitRisk = p.price * (1 + cost) - p.sl * (1 - cost);
  const sameSector = symbol => account.instruments[symbol]?.sectorUnverified || account.instruments[symbol]?.sector === account.instrument.sector;
  const sectorValue = account.usHoldings.filter(h => sameSector(h.code)).reduce((sum, h) => sum + h.evaluationAmount, 0)
    + ledger.filter(o => pending(o) && o.side === "BUY" && account.instruments[o.symbol]?.sector === account.instrument.sector).reduce((sum, o) => sum + o.remainingQuantity * o.limitPrice, 0)
    + manualPending.filter(o => sameSector(o.symbol)).reduce((sum, o) => sum + o.remainingQuantity * o.limitPrice, 0);
  let quantity = Math.floor(Math.min((riskCap / fx - existingRisk) / unitRisk, (budget * 0.02 / fx - risk) / unitRisk,
    (budget * (add ? 0.5 : 0.25) / fx - owned.quantity * owned.averagePrice) / (p.price * (1 + cost)),
    (budget / fx - deployed) / (p.price * (1 + cost)), account.orderableCash / (p.price * (1 + cost)),
    (account.totalAccountEquity * 0.4 - sectorValue) / (p.price * (1 + cost))));
  let stage = 0;
  if (add) {
    const adds = ledger.filter(o => o.entryType === "PAPER_ADD" && o.positionEntryRequestId === owned.entryRequestId && o.filledQuantity > 0);
    stage = adds.length + 1;
    if (stage > 2 || pending(entry)) return blocked("피라미딩 회차/최초 진입 체결 확인 필요");
    if (!(owned.stopPrice > entry.stopPrice) || !account.protectionVerified) return blocked("상향된 실제 보호 손절 확인 후 추매");
    quantity = Math.min(quantity, Math.floor(entry.filledQuantity * (stage === 1 ? 0.5 : 0.25)));
  }
  const entryBelow200 = p.htf_above_200ma === false;
  const executionScale = p.grade === "HALF" || entryBelow200 ? 0.5 : 1;
  quantity = Math.floor(quantity * executionScale);
  if (!(quantity >= 1)) return blocked("위험·현금·종목·섹터 한도 및 실행 등급 반영 후 1주 미만");
  return { ...account, available: true, blocked: false, reason: `선별 4H 전략 조건 충족${entryBelow200 ? " · 200일선 아래 S/A·GO 예외 수량 50%" : executionScale === 0.5 ? " · HALF 수량 50%" : ""}`, quantity, executionScale, entryBelow200, entryPrice: p.price, stopPrice: p.sl,
    managedQuantity: owned.quantity, managedEntryRequestId: owned.entryRequestId, entryTimeframe: owned.timeframe,
    strategyId: SELECTIVE, cycleRiskCapKrw: add ? entry.cycleRiskCapKrw : riskCap,
    stopLossAmount: quantity * unitRisk, riskBudget: riskCap / fx, positionValue: quantity * p.price,
    equity: budget / fx, currency: "USD", currentOpenRisk: risk, maxOpenRisk: budget * 0.02 / fx,
    pyramidStage: stage || null, initialEntryQuantity: add ? entry.filledQuantity : quantity,
    pyramidRatio: stage ? (stage === 1 ? 0.5 : 0.25) * executionScale : null, autoCapital: budget / fx, positionLimitRatio: add ? 0.5 : 0.25,
    costBufferBps: config.costBps, slippageBufferBps: config.slippageBps,
    executionWindow: window, projectedPositionRatio: (owned.quantity * owned.averagePrice + quantity * p.price) / (budget / fx) * 100 };
}

function compareCandidates(a, b, config = { costBps: 0, slippageBps: 0 }) {
  const x = a.record || a, y = b.record || b, ranks = { S: 0, A: 1, B: 2 };
  return (ranks[x.payload.conviction] ?? 9) - (ranks[y.payload.conviction] ?? 9)
    || (y.payload.indicator_stock?.rs_rating ?? -1) - (x.payload.indicator_stock?.rs_rating ?? -1)
    || selectiveRewardRisk(y, config) - selectiveRewardRisk(x, config)
    || Number(y.payload.indicator_setup?.stage === "COMPLETE" || y.payload.indicator_stock?.rs_line_high === true) - Number(x.payload.indicator_setup?.stage === "COMPLETE" || x.payload.indicator_stock?.rs_line_high === true)
    || (y.payload.indicator_stock?.rel_vol ?? -1) - (x.payload.indicator_stock?.rel_vol ?? -1)
    || x.payload.ticker.localeCompare(y.payload.ticker);
}
module.exports = { SELECTIVE, selectiveConfig, selectiveBroker, selectiveSessionOpen, selectiveWindow, rthBarClose, selectivePrice, selectiveSignalReason, selectivePreview, compareCandidates, markSelectiveLoss };
