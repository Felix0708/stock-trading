"use strict";

const { tradingDay } = require("../trading/market-calendar");
const { managedPosition, manualOnly } = require("../trading/position-ownership");

const INDICATOR_POLICY = "academy-daily-managed-v1";
const pending = o => ["ACCEPTED", "PARTIALLY_FILLED", "CANCEL_REQUESTED", "UNKNOWN", "SUBMITTING"].includes(o.status);

function marketClock(market, now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone: market === "KRX" ? "Asia/Seoul" : "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(now)).filter(p => p.type !== "literal").map(p => [p.type, p.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, weekday: p.weekday, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

function latestClosedDate(market, now = Date.now()) {
  const clock = marketClock(market, now);
  for (let i = 0; i < 12; i++) {
    const date = new Date(`${clock.date}T12:00:00Z`);
    date.setUTCDate(date.getUTCDate() - i);
    const key = date.toISOString().slice(0, 10), weekday = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getUTCDay()];
    const day = tradingDay(market, key, weekday);
    if (!day.known) throw Error("일봉 마감 확인용 거래일 일정 미확인");
    // One minute allows the provider to publish the completed RTH candle. A dated
    // API row during the session is not itself a confirmed daily close.
    const close = market === "KRX" ? 930 : day.early ? 780 : 960;
    if (!day.closed && (i > 0 || clock.minutes >= close + 1)) return key;
  }
  throw Error("최근 완료 거래일 확인 실패");
}

async function observeDailyStop(broker, entry, now = Date.now()) {
  const plan = entry.manualExitPlan?.indicator;
  if (plan?.policy !== INDICATOR_POLICY || entry.localStopBreach) return;
  const date = latestClosedDate(entry.market, now);
  if (date < plan.barDate || entry.dailyStopObservation?.date >= date) return;
  if (!broker.dailyCloseSource) throw Error("일봉 종가 조회 연결 없음 · 종가 손절 확인 불가");
  const bar = await broker.dailyCloseSource({ exchange: entry.market, symbol: entry.symbol, date: date.replaceAll("-", "") });
  if (bar.symbol !== entry.symbol || bar.date !== date.replaceAll("-", "") || bar.adjusted !== false
    || !Number.isFinite(bar.close) || bar.close <= 0 || !Number.isFinite(bar.observedAt)
    || bar.observedAt > now + 60000 || now - bar.observedAt > 60000) throw Error("일봉 종가 날짜·종목·가격 검증 실패");
  const owned = managedPosition(broker.tracker.list(), { ticker: entry.symbol, exchange: entry.market }, broker.environment);
  const stop = Math.max(owned.stopPrice, entry.requestedTrailStop || 0);
  const observation = { ...bar, date, stop, checkedAt: new Date(now).toISOString() };
  broker.tracker.record({ ...entry, dailyStopObservation: observation,
    ...(bar.close < stop ? { localStopBreach: { basis: "DAILY_CLOSE", barDate: date, price: bar.close, stop, source: bar.source, at: new Date(now).toISOString() } } : {}) });
}

function indicatorInput(value, market, now = Date.now()) {
  const allowed = ["date", "timeframe", "confirmed", "basis", "sl", "tp1", "tp2", "trail", "event", "quantity"];
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(k => !allowed.includes(k))) throw Error("지표 입력 필드 오류");
  if (value.timeframe !== "1D" || value.confirmed !== true || value.basis !== "ENGINE") throw Error("엔진 기준 확정 일봉만 적용합니다. 예비·피벗 기준은 적용하지 않습니다.");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value.date || "") || new Date(`${value.date}T12:00:00Z`).toISOString().slice(0, 10) !== value.date) throw Error("지표 기준일 오류");
  const date = new Date(`${value.date}T12:00:00Z`), day = tradingDay(market, value.date, ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getUTCDay()]);
  if (!day.known || day.closed || value.date > latestClosedDate(market, now)) throw Error("아직 확정되지 않았거나 휴장일인 일봉입니다.");
  if (!Number.isFinite(value.sl) || value.sl <= 0) throw Error("지표 손절선이 필요합니다.");
  for (const key of ["tp1", "tp2", "trail"]) if (value[key] != null && (!Number.isFinite(value[key]) || value[key] <= 0)) throw Error(`${key} 가격 오류`);
  if (value.tp1 != null && value.tp2 != null && value.tp1 >= value.tp2) throw Error("TP1은 TP2보다 낮아야 합니다.");
  if (market === "KRX" && [value.sl, value.tp1, value.tp2, value.trail].filter(v => v != null).some(v => !Number.isInteger(v))) throw Error("국내 가격은 정수 원 단위입니다.");
  const event = value.event || "NONE";
  if (!["NONE", "PARTIAL_1", "PARTIAL_2", "FINAL", "CONSIDER", "OVERHEAT"].includes(event)) throw Error("지원하지 않는 지표 상태입니다.");
  return { ...value, event };
}

function prepareIndicatorUpdate(broker, receipts, payload, value, messageId, now = Date.now(), account = undefined, price = undefined) {
  const { planEntry, assertIdlePlan, prepareManualPlan } = require("./manual-exit-plans");
  if (manualOnly(broker, payload.ticker)) throw Error("수동 전용 제외 종목입니다.");
  let { entry, position } = planEntry(broker, payload);
  const data = indicatorInput(value, payload.exchange, now);
  if (!position.quantity) {
    if (!Number.isSafeInteger(data.quantity) || data.quantity < 1 || !account) throw Error("새 관리 등록에는 실제 보유 확인과 quantity 정수 수량이 필요합니다.");
    entry = prepareManualPlan({ ...broker, strategy: { ...broker.strategy, id: require("../trading/strategy-id").DAILY } }, receipts,
      { action: "add", payload, quantity: data.quantity, stop: data.sl, target: data.tp1 || data.tp2 }, account, price, messageId, now);
    position = { quantity: data.quantity, stopPrice: data.sl };
  } else if (data.quantity != null && data.quantity !== position.quantity) throw Error("현재 관리 잔량 변경은 별도 등록이 필요합니다.");
  if (!entry?.manualExitPlan) throw Error("기존 보유를 명시적으로 수동 관리로 전환한 뒤 적용하세요.");
  assertIdlePlan(broker, receipts, payload);
  const prior = entry.manualExitPlan.indicator;
  if (entry.localStopBreach) throw Error("이미 손절 청산 대기 중입니다. 새 정보로 청산을 취소하지 않습니다.");
  if (prior?.barDate > data.date) throw Error("이전 날짜 지표로 되돌릴 수 없습니다.");
  const stop = Math.max(data.sl, data.trail || 0);
  if (stop < Math.max(position.stopPrice, entry.requestedTrailStop || 0)) throw Error("손절·트레일링은 유지 또는 상향만 가능합니다.");
  if (!messageId) throw Error("입력 메시지 식별자 필요");
  if (prior?.messageId === messageId) return entry;
  const stages = { ...(prior?.stages || {}) };
  if (!prior) for (const order of broker.tracker.list().filter(o => o.positionEntryRequestId === entry.requestId && o.side === "SELL" && o.filledQuantity > 0)) {
    const stage = /^(?:TP|TREND_TRIM)([12])$/.exec(order.partialExitStage || "")?.[1];
    if (!stage) throw Error("기존 부분매도 단계 증빙 확인 필요 · 새 단계로 초기화하지 않습니다.");
    if (order.status !== "FILLED") throw Error("기존 부분체결 취소의 미완료 단계 수량 확인 필요");
    stages[stage] = { quantity: 0, reason: "PRIOR_ACCOUNT_FILL", orderNo: order.orderNo, filledQuantity: order.filledQuantity };
    if (stage === "2") stages[1] ||= { quantity: 0, reason: "SUPERSEDED_BY_PRIOR_STAGE2" };
  }
  // Ratios and shared TP/14/21 stages are OUR operating policy, not academy text.
  const indicator = { ...prior, policy: INDICATOR_POLICY, barDate: data.date, source: "OWNER_CONFIRMED_INDICATOR",
    messageId, basis: "ENGINE", event: data.event, ratios: [0.25, 0.5], stages,
    finalExit: prior?.finalExit || (data.event === "FINAL" ? { date: data.date, messageId } : null),
    labelStage: Math.max(prior?.labelStage || 0, data.event === "PARTIAL_2" ? 2 : data.event === "PARTIAL_1" ? 1 : 0) };
  return { ...entry, stopPrice: stop, target1: Object.hasOwn(data, "tp1") ? data.tp1 : entry.target1 ?? null,
    target2: Object.hasOwn(data, "tp2") ? data.tp2 : entry.target2 ?? null,
    targetExecutionMode: "SERVER", dailyStopObservation: null,
    manualExitPlan: { ...entry.manualExitPlan, revision: entry.manualExitPlan.revision + 1, indicator,
      updatedAt: new Date(now).toISOString(), updatedBy: messageId } };
}

function stageFilled(orders, entryId, stage) {
  return orders.filter(o => o.positionEntryRequestId === entryId && o.indicatorStage === stage && o.side === "SELL")
    .reduce((sum, o) => sum + Number(o.filledQuantity || 0), 0);
}

function indicatorExitRecord(broker, payload, price, now = Date.now()) {
  const orders = broker.tracker.list(), owned = managedPosition(orders, payload, broker.environment);
  let entry = orders.find(o => o.requestId === owned.entryRequestId);
  const storedPolicy = entry?.manualExitPlan?.indicator;
  const policy = storedPolicy && { ...storedPolicy, stages: { ...storedPolicy.stages } };
  if (!owned.quantity || policy?.policy !== INDICATOR_POLICY || manualOnly(broker, payload.ticker)) return null;
  const full = Boolean(entry.localStopBreach || policy.finalExit);
  let stage = 0, target = null;
  if (!full) {
    for (const n of [1, 2]) {
      const saved = policy.stages[n], threshold = n === 1 ? entry.target1 : entry.target2;
      if (saved && stageFilled(orders, entry.requestId, n) >= saved.quantity) continue;
      const byLabel = policy.labelStage >= n;
      if (!byLabel && !(threshold > 0 && price >= threshold)) continue;
      stage = n; target = byLabel ? null : threshold;
      if (!saved) {
        policy.stages[n] = { quantity: Math.floor(owned.quantity * policy.ratios[n - 1]), baseQuantity: owned.quantity, at: new Date(now).toISOString() };
        if (n === 2 && !policy.stages[1]) policy.stages[1] = { quantity: 0, reason: "SUPERSEDED_BY_STAGE2" };
        entry = { ...entry, manualExitPlan: { ...entry.manualExitPlan, indicator: { ...policy, stages: { ...policy.stages } } } };
        broker.tracker.record(entry);
        if (!policy.stages[n].quantity) { stage = 0; continue; }
      }
      break;
    }
    if (!stage) return null;
  }
  const source = entry.localStopBreach ? "LOCAL_LIVE_STOP" : target ? "LOCAL_TAKE_PROFIT" : "LOCAL_INDICATOR_EXIT";
  const previous = orders.filter(o => o.positionEntryRequestId === entry.requestId && o.indicatorManaged
    && (full ? o.fullExit : o.indicatorStage === stage));
  const waiting = previous.find(pending);
  const generation = previous.filter(o => ["FILLED", "CANCELLED", "REJECTED", "EXPIRED", "BLOCKED"].includes(o.status)).length;
  return { requestId: waiting?.requestId || `${entry.requestId}:indicator-v${entry.manualExitPlan.revision}:${full ? "exit" : stage}:${generation}`,
    receivedAt: new Date(now).toISOString(), source, indicatorManaged: true, indicatorStage: stage || undefined,
    strategyId: entry.strategyId, positionEntryRequestId: entry.requestId, manualPlanRevision: entry.manualExitPlan.revision,
    targetPrice: target, evaluationIssues: entry.evaluationIssues,
    payload: { ...payload, timeframe: owned.timeframe, action: "SELL", price, sl: owned.stopPrice,
      type: entry.localStopBreach ? "확정 일봉 종가 손절" : full ? "확정 일봉 최종청산" : `${stage}차 부분청산` },
    outcome: { decision: full ? "EXIT_CANDIDATE" : "PARTIAL_EXIT_CANDIDATE",
      signal: { signalCode: full ? "EXIT_FINAL" : "TAKE_PROFIT", tpLevel: stage || undefined } },
    risk: { verdict: full ? "PAPER_EXIT" : "PAPER_PARTIAL_EXIT", reason: "등록한 확정 일봉 관리 조건" } };
}

function indicatorOrderQuantity(record, orders, available) {
  const entry = orders.find(o => o.requestId === record.positionEntryRequestId), plan = entry?.manualExitPlan;
  if (plan?.indicator?.policy !== INDICATOR_POLICY || plan.revision !== record.manualPlanRevision) return 0;
  if (!record.indicatorStage) return entry.localStopBreach || plan.indicator.finalExit ? available : 0;
  const stage = plan.indicator.stages[record.indicatorStage];
  if (!stage || !Number.isSafeInteger(stage.quantity) || stage.quantity <= 0) return 0;
  return Math.max(0, Math.min(available, stage.quantity - stageFilled(orders, entry.requestId, record.indicatorStage)));
}

module.exports = { INDICATOR_POLICY, latestClosedDate, observeDailyStop, indicatorInput, prepareIndicatorUpdate, indicatorExitRecord, indicatorOrderQuantity };
