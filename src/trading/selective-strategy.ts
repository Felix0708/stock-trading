"use strict";

const { managedPosition, normalizedTimeframe, manualOnlySymbols } = require("./position-ownership");
const { usSessionClock, shouldDelayOrder, SHARED_EXIT_POLICY } = require("./paper-order-executor");
const { tradingDay } = require("./market-calendar");
const { SELECTIVE, DAILY, selectiveStrategy } = require("./strategy-id");
const pending = o => ["ACCEPTED", "PARTIALLY_FILLED", "CANCEL_REQUESTED", "UNKNOWN"].includes(o.status);
const positive = n => Number.isFinite(n) && n > 0;
const blocked = reason => ({ available: true, blocked: true, quantity: 0, reason });

function selectiveConfig(env = process.env) {
  if (!env.ACCOUNT_STRATEGY) return null;
  if (!selectiveStrategy(env.ACCOUNT_STRATEGY)) throw Error("지원하지 않는 ACCOUNT_STRATEGY");
  const partialExitPolicy = env.ACCOUNT_PARTIAL_EXIT_POLICY || null;
  if (partialExitPolicy && partialExitPolicy !== SHARED_EXIT_POLICY) throw Error("지원하지 않는 ACCOUNT_PARTIAL_EXIT_POLICY");
  // Published commission is separate from unverified other-cost/slippage cushions.
  // Omitted commission retains old profiles' all-in cost buffer without double counting.
  const commissionBps = Number(env.ACCOUNT_COMMISSION_BPS ?? 0), otherCostBps = Number(env.ACCOUNT_COST_BUFFER_BPS);
  const costBps = commissionBps + otherCostBps, slippageBps = Number(env.ACCOUNT_SLIPPAGE_BUFFER_BPS);
  if (![commissionBps, otherCostBps, slippageBps].every(n => Number.isFinite(n) && n >= 0 && n <= 500)
    || !positive(costBps) || costBps > 500) throw Error("실계좌 수수료·기타 비용·슬리피지 여유(bps)를 명시해야 합니다.");
  const quoteTimeZone = env.ACCOUNT_QUOTE_TIME_ZONE;
  if (!["America/New_York", "Asia/Seoul"].includes(quoteTimeZone)) throw Error("호가 응답 시각의 검증된 시간대 필요");
  const fs = require("node:fs");
  if (!env.ACCOUNT_INSTRUMENT_METADATA_FILE) throw Error("검증된 주식·일반 ETF 분류 자료 파일 필요");
  const saved = JSON.parse(fs.readFileSync(env.ACCOUNT_INSTRUMENT_METADATA_FILE, "utf8"));
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw Error("종목 메타데이터 형식 오류");
  // Broker industry is often empty for ETFs. Issuer-reviewed defaults cover those
  // gaps; explicit local metadata (including restrictions) always takes precedence.
  const instruments = { ...require("./etf-metadata").verifiedEtfs, ...saved };
  for (const [symbol, row] of Object.entries(instruments) as [string, any][]) {
    if (!/^[A-Z][A-Z0-9.-]{0,11}$/.test(symbol) || !["STOCK", "ETF", "ETN", "OTHER"].includes(row.kind)
      || !/^https:\/\//.test(row.source || "") || !Number.isFinite(Date.parse(row.verifiedAt))) throw Error("종목 종류·출처·검증일 누락");
  }
  const manualOrders = require("./manual-open-orders").loadManualOrders(env.ACCOUNT_MANUAL_ORDERS_FILE);
  const activeFrom = env.ACCOUNT_STRATEGY_STARTED_AT ? Date.parse(env.ACCOUNT_STRATEGY_STARTED_AT) : null;
  if (activeFrom !== null && !Number.isFinite(activeFrom)) throw Error("전략 전환 시각 형식 오류");
  return { id: env.ACCOUNT_STRATEGY, activeFrom, partialExitPolicy, commissionBps, otherCostBps, costBps, slippageBps, instruments, quoteTimeZone, manualOrders,
    manualOnlySymbols: manualOnlySymbols(env.ACCOUNT_MANUAL_ONLY_SYMBOLS) };
}

function selectiveBroker(broker) {
  return (broker.id === "KIWOOM" && broker.environment === "live" && selectiveStrategy(broker.strategy?.id))
    || (["KIWOOM", "KIS"].includes(broker.id) && broker.environment === "mock" && broker.strategy?.id === DAILY);
}

// Reuse the existing Kiwoom live session policy; selection must not replace it.
function selectiveSessionOpen(action, now = Date.now(), strategyId = SELECTIVE, overnightSellEnabled = false, account: any = {}) {
  if (!["BUY", "SELL"].includes(action)) return false;
  return !shouldDelayOrder({ payload: { exchange: "NASDAQ", action },
    risk: { verdict: action === "BUY" ? "PAPER_ENTRY" : "PAPER_EXIT" } },
    new Date(now), { id: ["KIWOOM", "KIS"].includes(account.id) ? account.id : "KIWOOM", environment: account.environment || "live", overnightSellEnabled, strategy: { id: strategyId } });
}

// RTH 4H chart: 09:30→13:30, then a shortened closing bar (including early closes).
function rthBarClose(barTime, timeframe = "240") {
  if (!Number.isSafeInteger(barTime)) return null;
  const c = usSessionClock(new Date(barTime)), day = tradingDay("US", c.date, c.weekday);
  const close = day.early ? 780 : 960;
  const daily = normalizedTimeframe(timeframe) === "1D";
  if (!day.known || day.closed || !(daily ? [570] : [570, 810]).includes(c.minutes) || c.minutes >= close || barTime % 60000) return null;
  return barTime + ((daily ? close : Math.min(c.minutes + 240, close)) - c.minutes) * 60000;
}

function selectiveWindow(record, now = Date.now()) {
  const end = rthBarClose(record.payload?.bar_time, record.payload?.timeframe), received = Date.parse(record.receivedAt);
  if (!end || !Number.isFinite(received) || received < end) return null;
  const dailyBuy = normalizedTimeframe(record.payload.timeframe) === "1D" && record.payload.action === "BUY";
  const expires = dailyBuy ? require("./policy-study").nextDailyClose(record.payload.exchange, end) : end + 300000;
  if (!expires || received >= expires) return null;
  // A daily candidate survives through the next RTH session, never beyond it.
  // Executable sessions, fresh prices and exit invalidation remain separate checks.
  return { opens: end, expires };
}

function selectivePrice(record, quote, now = Date.now()) {
  const p = record.payload, original = record.originalSignalPrice ?? p.price;
  const wait = message => Object.assign(new Error(message), { entryPriceDeferred: true });
  if (![original, p.sl, quote?.bid, quote?.ask, quote?.currentPrice].every(positive)
    || quote.ask < quote.bid || now - quote.observedAt >= 60000 || quote.observedAt > now
    || !Number.isFinite(quote.observedAt)) throw wait("최신 양방향 호가 확인 필요");
  if (quote.currentPrice <= p.sl || quote.bid <= p.sl) throw Object.assign(new Error("현재가가 손절 기준 이탈 · 매수 후보 취소"), { entryInvalidated: true });
  if ((quote.ask - quote.bid) / ((quote.ask + quote.bid) / 2) > 0.003) throw wait("스프레드 0.3% 초과 · 후보 유효시간 내 재검토");
  const ceiling = original + 0.25 * (original - p.sl);
  if (original <= p.sl) throw Error("원 신호 손절 기준 오류");
  if (quote.ask > ceiling) throw wait("원 신호 대비 0.25R 추격 한도 초과 · 후보 유효시간 내 재검토");
  const price = Math.min(ceiling, quote.ask), scale = price < 1 ? 10000 : 100;
  return Math.floor(price * scale + 1e-8) / scale;
}

// These gates depend only on the received signal, not a fresh executable price.
function selectiveSetupReason(record, config) {
  const p = record.payload, s = p.indicator_stock, m = p.indicator_market;
  if (config.manualOnlySymbols?.includes(p.ticker)) return "수동 전용 종목 · 자동매매 제외";
  const add = record.risk?.verdict === "PAPER_ADD";
  const daily = config.id === DAILY;
  if (config.environment === "mock" && config.activeFrom && Date.parse(record.receivedAt) < config.activeFrom) return "일봉 모의 전환 이전 신호 · 새 진입에 재사용 안 함";
  if (!["5.0", "5.1"].includes(p.schema_ver) || normalizedTimeframe(p.timeframe) !== (daily ? "1D" : "240")) return daily ? "일봉 JSON 신호만 허용 · 다른 시간봉 미적용" : "신규 JSON 4H 신호만 허용";
  if (!(add ? ["ADD_PYRAMID", "ADD_STRONG_PULLBACK"] : daily ? ["ENTRY_STANDARD", "ENTRY_BREAKOUT", "ENTRY_AGGRESSIVE"] : ["ENTRY_STANDARD", "ENTRY_BREAKOUT"]).includes(record.outcome?.signal?.signalCode)) return "해당 전략의 신규·추매 신호 아님 · 타점/별도 전략 구분";
  if (!["GO", "HALF"].includes(p.grade) || !(daily ? ["S", "A", "B", "C"] : ["S", "A", "B"]).includes(p.conviction)) return daily ? "지표 GO/HALF·S/A/B/C만 진입 · D 제외" : "GO/HALF·S/A/B만 진입";
  if (daily) {
    // Reference v7: three entry types; use the indicator's execution grade.
    // Context remains visible/ranked, not a second grading engine vetoing GO/HALF.
    if (!s || !m || !["W", "1W"].includes(p.htf)) return "일봉 지표·주봉 문맥 누락";
    return "";
  }
  if (!s || !m || !["D", "1D"].includes(p.htf) || p.htf_trend !== "BULL" || p.htf_ema_aligned !== true
    || !["ACCUMULATION", "NEUTRAL"].includes(m.htf_volume) || m.bad !== false) return "일봉 추세·시장 조건 불충족";
  if (p.htf_above_200ma !== true) {
    if (p.htf_above_200ma !== false) return "200일선 위·아래 자료 확인 필요";
    if (add) return "200일선 회복 전 추매 금지";
    if (p.grade !== "GO" || !["S", "A"].includes(p.conviction)) return "200일선 아래는 S/A·GO 신규 진입만 허용";
  }
  if (!Number.isFinite(s.rs_rating)) return "RS 자료 없음 · 기준 80 이상";
  if (s.rs_rating < 80) return `RS ${s.rs_rating} · 기준 80 이상`;
  const volumeFloor = record.outcome.signal.signalCode === "ENTRY_BREAKOUT" ? 1.5 : 1;
  if (!Number.isFinite(s.rel_vol)) return `상대 거래량 자료 없음 · 기준 ${volumeFloor}배 이상`;
  if (s.rel_vol < volumeFloor) return `상대 거래량 ${s.rel_vol}배 · 기준 ${volumeFloor}배 이상`;
  if (!positive(s.energy_limit) || !Number.isFinite(s.energy) || s.energy < 0) return "에너지 자료 확인 필요 · 유효한 값과 상한 필요";
  if (s.energy > s.energy_limit) return `에너지 ${s.energy} · 상한 ${s.energy_limit} 초과`;
  if (s.overheat !== false) return s.overheat === true ? "지표 과열 경고 ON · OFF일 때 통과" : "지표 과열 여부 자료 없음";
  if (p.sl_wide !== false) return p.sl_wide === true ? "지표 손절폭 경고 ON · OFF일 때 통과" : "지표 손절폭 경고 여부 자료 없음";
  if (!Number.isFinite(s.sb_z)) return "시그마 자료 없음 · 기준 2.5 이하";
  if (s.sb_z > 2.5) return `시그마 ${s.sb_z} · 기준 2.5 이하`;
  return "";
}

function selectiveSignalReason(record, config) {
  const reason = selectiveSetupReason(record, config);
  if (reason) return reason;
  const p = record.payload, s = p.indicator_stock, add = record.risk?.verdict === "PAPER_ADD";
  if (![p.price, p.sl, p.max_stop].every(positive) || p.sl >= p.price || (p.price - p.sl) / p.price * 100 > (config.id === DAILY ? p.max_stop : Math.min(7, p.max_stop))) return "현재 매수가 기준 손절폭 초과";
  if (config.id === DAILY) return ""; // Indicator grade already evaluates entry quality; no local RR>=2 veto.
  const target = add ? [p.tp1, p.tp2].find(t => positive(t) && t > p.price) : p.tp1;
  if (!positive(target) || target <= p.price || (config.id !== DAILY && (!Number.isFinite(s.res_dist) || s.res_dist <= 0))) return "미도달 목표가·저항 근거 필요";
  const resistance = config.id === DAILY ? target : (record.originalSignalPrice ?? p.price) * (1 + s.res_dist / 100);
  const cost = (config.costBps + config.slippageBps) / 10000;
  const reward = Math.min(target, resistance) * (1 - cost) - p.price * (1 + cost);
  const risk = p.price * (1 + cost) - p.sl * (1 - cost);
  if (reward / risk < 2) return "비용 반영 목표/저항 손익비 2 미만";
  return "";
}

function selectiveRewardRisk(record, config) {
  const p = record.payload, c = (config.costBps + config.slippageBps) / 10000;
  const resistance = config.id === DAILY ? Infinity : (record.originalSignalPrice ?? p.price) * (1 + p.indicator_stock?.res_dist / 100);
  const target = record.risk?.verdict === "PAPER_ADD" ? [p.tp1, p.tp2].find(t => t > p.price) : p.tp1;
  const ratio = (Math.min(target, resistance) * (1 - c) - p.price * (1 + c)) / (p.price * (1 + c) - p.sl * (1 - c));
  return Number.isFinite(ratio) ? ratio : -1;
}

function strategyOrders(orders, config: any = {}) {
  const ledger = orders.filter(o => o.environment === (config.environment || "live") && !o.managementRetired && !config.manualOnlySymbols?.includes(o.symbol));
  const matches = o => config.environment === "mock" ? o.strategyId === config.id : selectiveStrategy(o.strategyId);
  const entries = new Set(ledger.filter(o => matches(o) && o.entryType === "PAPER_ENTRY").map(o => o.requestId));
  return ledger.filter(o => matches(o) || entries.has(o.positionEntryRequestId) || entries.has(o.protectionEntryId));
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
    const held = managedPosition(ledger, payload, config.environment || "live");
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
    || !positive(o.limitPrice))) return blocked("수동 미체결 수량·가격 확인 필요");
  if (manualPending.some(o => o.symbol === p.ticker)) return blocked("같은 종목의 수동 매수 미체결 유지 중 · 중복 매수 방지");
  if (!selectiveSessionOpen("BUY", now, config.id, false, config)) return blocked("전략 매수 시간대 밖");
  const window = selectiveWindow(record, now);
  if (!window || now < window.opens || now >= window.expires) return blocked("확정 RTH 봉·실행 유효시간 불충족");
  if (!positive(fx) || !Number.isFinite(account.orderableCash) || account.orderableCash < 0) return blocked("주문가능현금·환율 확인 필요");
  if (account.instrument?.kind === "ETF" && (account.instrument.leveraged !== false || account.instrument.inverse !== false)) return blocked("일반 ETF 분류 확인 필요 · 레버리지·인버스 제외");
  if (!["STOCK", "ETF"].includes(account.instrument?.kind) || account.instrument?.holdingOnly || !account.metadataComplete) return blocked("주식·일반 ETF 분류 자료 확인 필요");
  if (!Array.isArray(account.usHoldings) || account.usHoldings.some(h => !Number.isInteger(h.quantity) || h.quantity < 0)) return blocked("계좌 보유수량 확인 필요");
  const environment = config.environment || "live";
  const ledger = environment === "mock" ? strategyOrders(orders, config)
    : orders.filter(o => o.environment === "live" && !o.managementRetired && !config.manualOnlySymbols?.includes(o.symbol));
  if (ledger.some(o => pending(o) && o.side === "BUY" && !Number.isFinite(o.plannedInvestment))) return blocked("기존 미체결 위험 확인 필요");
  const symbols = new Map<string, any>(ledger.map(o => [o.symbol, { ticker: o.symbol, exchange: o.market }]));
  const positions = [...symbols.values()].map(payload => ({ payload, owned: managedPosition(ledger, payload, environment) }));
  const owned = managedPosition(ledger, p, environment), entry = ledger.find(o => o.requestId === owned.entryRequestId);
  // Server-confirmed coverage is ephemeral evidence, never a fabricated native STOP.
  const coverage = config.id === DAILY ? account.protectedPositions || {} : {};
  const coveredStop = held => {
    const proof = coverage[held.entryRequestId];
    return proof && proof.quantity === held.quantity && proof.observedAt <= now && now - proof.observedAt < 60000
      && positive(proof.stopPrice) ? Math.max(held.stopPrice, proof.stopPrice) : held.stopPrice;
  };
  owned.stopPrice = coveredStop(owned);
  const cost = (config.costBps + config.slippageBps) / 10000;
  let deployed = 0, risk = 0;
  const slots = new Set();
  for (const { payload, owned: held } of positions.filter(row => row.owned.quantity > 0)) {
    const holding = account.usHoldings.find(h => h.code === payload.ticker);
    if (!holding || holding.quantity < held.quantity || !positive(holding.currentPrice) || !positive(held.averagePrice) || !positive(held.stopPrice)) return blocked("자동 보유·현재 평가·손절 대조 필요");
    const opening = ledger.find(o => o.requestId === held.entryRequestId);
    if (!selectiveStrategy(opening?.strategyId)) return blocked("별도 실계좌 장부에 다른 전략 보유 존재");
    slots.add(payload.ticker);
    deployed += held.quantity * held.averagePrice;
    risk += held.quantity * Math.max(0, held.averagePrice * (1 + cost) - coveredStop(held) * (1 - cost));
  }
  for (const o of strategyOrders(ledger, config)) {
    if (o.side === "BUY" && pending(o)) {
      if (!Number.isInteger(o.remainingQuantity) || o.remainingQuantity < 0 || !positive(o.limitPrice) || !positive(o.stopPrice)) return blocked("미체결 잔량 위험 확인 필요");
      slots.add(o.symbol);
      deployed += o.remainingQuantity * o.limitPrice;
      risk += o.remainingQuantity * Math.max(0, o.limitPrice * (1 + cost) - o.stopPrice * (1 - cost));
    }
  }
  if (!state.initialBudgetKrw) {
    if (ledger.some(o => selectiveStrategy(o.strategyId))) return blocked("전략 초기 예산 기록 분실 · 자동 초기화 금지");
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
  if (add && (!owned.quantity || entry?.strategyId !== config.id)) return blocked("동일 전략의 자동관리 보유만 추매");
  if (add && entry.localStopBreach) return blocked("손절 이탈 청산 대기 중 · 추매 금지");
  if (add && config.id !== DAILY && p.price * (1 - cost) <= owned.averagePrice * (1 + cost)) return blocked("동일 전략의 비용 반영 수익 중 보유만 추매");
  if (add && ledger.some(o => o.side === "SELL" && o.positionEntryRequestId === owned.entryRequestId
    && (o.filledQuantity > 0 || (pending(o) && o.orderStyle !== "BROKER_TP")))) return blocked("부분청산 시작 후 추매 금지");
  const riskCap = Math.min(budget * (p.conviction === "C" ? 0.0025 : p.conviction === "B" ? 0.005 : 0.01), add ? entry.cycleRiskCapKrw : Infinity);
  if (!positive(riskCap)) return blocked("진입 시 고정 위험 한도 확인 필요");
  const existingRisk = owned.quantity * Math.max(0, owned.averagePrice * (1 + cost) - owned.stopPrice * (1 - cost));
  if (add && p.sl > owned.stopPrice) return { ...blocked("새 추매 손절선의 보호 상향 확인 필요"), retryable: true };
  const unitRisk = p.price * (1 + cost) - p.sl * (1 - cost);
  let quantity = Math.floor(Math.min((riskCap / fx - existingRisk) / unitRisk, (budget * 0.02 / fx - risk) / unitRisk,
    (budget * (add ? 0.5 : 0.25) / fx - owned.quantity * owned.averagePrice) / (p.price * (1 + cost)),
    (budget / fx - deployed) / (p.price * (1 + cost)), account.orderableCash / (p.price * (1 + cost))));
  let stage = 0;
  if (add) {
    const adds = ledger.filter(o => o.entryType === "PAPER_ADD" && o.positionEntryRequestId === owned.entryRequestId && o.filledQuantity > 0);
    stage = adds.length + 1;
    if (stage > 2 || pending(entry)) return blocked("피라미딩 회차/최초 진입 체결 확인 필요");
    const proof = coverage[owned.entryRequestId];
    const serverOrNative = proof && proof.quantity === owned.quantity && proof.observedAt <= now && now - proof.observedAt < 60000 && proof.stopPrice >= p.sl;
    if (!(owned.stopPrice > entry.stopPrice) || !(account.protectionVerified || serverOrNative)) return blocked("상향 손절선의 증권사 또는 서버 보호 확인 후 추매");
    quantity = Math.min(quantity, Math.floor(entry.filledQuantity * (stage === 1 ? 0.5 : 0.25)));
  }
  const entryBelow200 = config.id !== DAILY && p.htf_above_200ma === false;
  const executionScale = p.grade === "HALF" || entryBelow200 ? 0.5 : 1;
  quantity = Math.floor(quantity * executionScale);
  if (!(quantity >= 1)) return blocked("위험·현금·종목 한도 및 실행 등급 반영 후 1주 미만");
  return { ...account, available: true, blocked: false, reason: `${config.id === DAILY ? "일봉 RTH" : "선별 4H"} 전략 조건 충족${entryBelow200 ? " · 200일선 아래 S/A·GO 예외 수량 50%" : executionScale === 0.5 ? " · HALF 수량 50%" : ""}`, quantity, executionScale, entryBelow200, entryPrice: p.price, stopPrice: p.sl,
    managedQuantity: owned.quantity, managedEntryRequestId: owned.entryRequestId, entryTimeframe: owned.timeframe,
    strategyId: config.id, cycleRiskCapKrw: add ? entry.cycleRiskCapKrw : riskCap,
    stopLossAmount: quantity * unitRisk, riskBudget: riskCap / fx, positionValue: quantity * p.price,
    equity: budget / fx, currency: "USD", currentOpenRisk: risk, maxOpenRisk: budget * 0.02 / fx,
    pyramidStage: stage || null, initialEntryQuantity: add ? entry.filledQuantity : quantity,
    pyramidRatio: stage ? (stage === 1 ? 0.5 : 0.25) * executionScale : null, autoCapital: budget / fx, positionLimitRatio: add ? 0.5 : 0.25,
    costBufferBps: config.costBps, slippageBufferBps: config.slippageBps,
    protectionValidUntil: Object.keys(coverage).length ? Math.min(...Object.values(coverage).map((proof: any) => proof.observedAt + 60000)) : undefined,
    protectionChecks: Object.values(coverage),
    executionWindow: window, projectedPositionRatio: (owned.quantity * owned.averagePrice + quantity * p.price) / (budget / fx) * 100 };
}

function compareCandidates(a, b, config: any = { costBps: 0, slippageBps: 0 }) {
  const x = a.record || a, y = b.record || b, ranks = { S: 0, A: 1, B: 2, C: 3 };
  return (ranks[x.payload.conviction] ?? 9) - (ranks[y.payload.conviction] ?? 9)
    || (y.payload.indicator_stock?.rs_rating ?? -1) - (x.payload.indicator_stock?.rs_rating ?? -1)
    || selectiveRewardRisk(y, config) - selectiveRewardRisk(x, config)
    || Number(y.payload.indicator_setup?.stage === "COMPLETE" || y.payload.indicator_stock?.rs_line_high === true) - Number(x.payload.indicator_setup?.stage === "COMPLETE" || x.payload.indicator_stock?.rs_line_high === true)
    || (y.payload.indicator_stock?.rel_vol ?? -1) - (x.payload.indicator_stock?.rel_vol ?? -1)
    || x.payload.ticker.localeCompare(y.payload.ticker);
}
module.exports = { SELECTIVE, DAILY, selectiveStrategy, selectiveConfig, selectiveBroker, selectiveSessionOpen, selectiveWindow, rthBarClose, selectivePrice, selectiveSetupReason, selectiveSignalReason, selectivePreview, compareCandidates, markSelectiveLoss };
