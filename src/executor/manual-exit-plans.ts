"use strict";

const { managedPosition, sameInstrument, manualOnly } = require("../trading/position-ownership");
const { DAILY } = require("../trading/strategy-id");

const MODE_REASON = "수동 진입·지정 보유 청산 모드 · 웹훅 주문/추매/조건 변경 없음";
const active = o => !["FILLED", "CANCELLED", "REJECTED", "EXPIRED", "CLOSED", "BLOCKED"].includes(o.status);
const localSources = ["LOCAL_LIVE_STOP", "LOCAL_TAKE_PROFIT", "LOCAL_STOP_GUARD", "LOCAL_INDICATOR_EXIT"];

function executionMode(value = "signals") {
  if (!["signals", "manual-exits"].includes(value)) throw Error("ACCOUNT_EXECUTION_MODE는 signals 또는 manual-exits여야 합니다.");
  return value;
}

function signalSubscriptions(env = process.env) {
  // Manual exits do not fetch or replay retired webhook channels, even if an old
  // credentials file still contains their IDs. Owner commands remain separate.
  if (executionMode(env.ACCOUNT_EXECUTION_MODE) === "manual-exits") return { sourceChannelIds: new Set(), sourceBotIds: new Set() };
  const csv = value => new Set(String(value || "").split(",").map(v => v.trim()).filter(Boolean));
  const sourceChannelIds = csv(env.ACCOUNT_SOURCE_CHANNEL_IDS || env.KIS_SOURCE_CHANNEL_IDS);
  const sourceBotIds = csv(env.ACCOUNT_SOURCE_BOT_IDS || env.KIS_SOURCE_BOT_IDS);
  if (!sourceChannelIds.size || !sourceBotIds.size) throw Error("신뢰할 Discord 원본 채널 ID와 봇 ID가 필요합니다.");
  return { sourceChannelIds, sourceBotIds };
}

function parseManagementCommand(content) {
  const indicator = /^!(?:account|계좌)\s+(?:indicator|지표)\s+(KIWOOM|KIS)\s+(live|mock)\s+([A-Z0-9:.-]+)\s+([\s\S]+)$/i.exec(String(content || "").trim());
  if (indicator) {
    const base = parseManagementCommand(`!account manage remove ${indicator[1]} ${indicator[2]} ${indicator[3]}`);
    return { ...base, action: "indicator", indicator: JSON.parse(indicator[4]) };
  }
  const parts = String(content || "").trim().split(/\s+/);
  if (!/^!(account|계좌)$/i.test(parts[0]) || !/^(manage|관리)$/i.test(parts[1] || "")) return null;
  const action = ({ 등록: "add", 수정: "update", 해제: "remove", 목록: "list" })[parts[2]] || parts[2]?.toLowerCase();
  if (action === "list" && parts.length === 3) return { action };
  const length = { add: 9, update: 8, remove: 6 }[action];
  const brokerId = ({ 키움: "KIWOOM", 한투: "KIS" })[parts[3]] || parts[3]?.toUpperCase();
  const environment = ({ 실계좌: "live", 모의: "mock" })[parts[4]] || parts[4]?.toLowerCase();
  const instrument = /^(NASDAQ|NYSE|AMEX|KRX):([A-Z0-9.-]+)$/.exec(parts[5]?.toUpperCase() || "");
  if (!length || parts.length !== length || !["KIWOOM", "KIS"].includes(brokerId)
    || !["live", "mock"].includes(environment) || !instrument) throw Error("형식: !account manage add KIWOOM live NASDAQ:AAPL 수량 손절 목표 / update 증권사 환경 종목 손절 목표 / remove 증권사 환경 종목 / list");
  const [, exchange, ticker] = instrument;
  if (!(exchange === "KRX" ? /^\d{6}$/ : /^[A-Z][A-Z0-9.-]{0,11}$/).test(ticker)) throw Error("지원하는 종목코드를 입력하세요. 국내 API는 현재 6자리 숫자 코드만 지원합니다.");
  const values = parts.slice(6);
  if (values.some(v => !/^\d+(?:\.\d+)?$/.test(v))) throw Error("수량·가격은 양수 숫자로 입력하세요.");
  const [quantity, stop, target] = action === "add" ? values.map(Number) : [undefined, ...values.map(Number)];
  if (action === "add" && (!Number.isSafeInteger(quantity) || quantity < 1)) throw Error("관리 수량은 1주 이상의 정수여야 합니다.");
  if (action !== "remove" && (![stop, target].every(n => Number.isFinite(n) && n > 0) || stop >= target)) throw Error("0 < 손절가 < 목표가여야 합니다.");
  return { action, brokerId, environment, payload: { ticker, exchange }, quantity, stop, target };
}

function planEntry(broker, payload) {
  const position = managedPosition(broker.tracker.list(), payload, broker.environment);
  const entry = broker.tracker.list().find(o => o.requestId === position.entryRequestId);
  return { position, entry };
}

function manualRecordBlock(broker, record, mode) {
  const { position, entry } = planEntry(broker, record.payload || {});
  if (entry?.manualExitPlan) {
    if (entry.manualExitPlan.indicator && record.indicatorManaged !== true) return "확정 일봉 관리 경로 외 청산 미적용";
    if (!position.quantity || record.payload?.action !== "SELL" || !localSources.includes(record.source)
      || record.positionEntryRequestId !== entry.requestId || record.manualPlanRevision !== entry.manualExitPlan.revision) {
      return "직접 등록한 관리 조건만 적용 · 외부 신호 또는 이전 조건 미적용";
    }
  }
  if (mode === "manual-exits" && (record.payload?.action !== "SELL" || !localSources.includes(record.source)
    || !position.quantity || record.positionEntryRequestId !== position.entryRequestId)) return MODE_REASON;
  return "";
}

function assertIdlePlan(broker, receipts, payload) {
  if (broker.tracker.list().some(o => sameInstrument(o, payload) && (o.environment || "mock") === broker.environment
    && (active(o) || o.reconciliationRequired))) throw Error("이 종목의 주문 접수·취소·체결 대조가 끝난 후 관리 조건을 변경하세요.");
  if (Object.entries(receipts.state.attempts || {}).some(([key, a]: [string, any]) => key.startsWith(`${broker.id}:`)
    && ["SUBMITTING", "UNKNOWN"].includes(a.status) && sameInstrument({ symbol: a.symbol, market: a.market }, payload))) throw Error("접수 여부 불명 주문을 먼저 대조하세요.");
  for (const rows of [receipts.state.protection, receipts.state.profitTargets]) {
    if (Object.entries(rows || {}).some(([key, intent]: [string, any]) => {
      const [id, environment, market, symbol] = key.split(":");
      if (id !== broker.id || environment !== broker.environment || !sameInstrument({ market, symbol }, payload)) return false;
      const order = broker.tracker.list().find(o => o.requestId === intent.requestId);
      return active(order || intent);
    })) throw Error("기존 증권사 보호주문 확인이 필요합니다. 해제 명령은 증권사 주문을 취소하지 않습니다.");
  }
}

// This is an ownership ledger entry, never a fabricated broker execution or a BUY request.
function prepareManualPlan(broker, receipts, command, account, price, messageId, now = Date.now()) {
  const { payload, action, stop, target, quantity } = command;
  if (manualOnly(broker, payload.ticker)) throw Error("기존 수동 전용 제외 종목입니다. 별도 정책 변경 없이 자동 청산에 편입하지 않습니다.");
  const { position, entry } = planEntry(broker, payload);
  if (broker.strategy?.id !== DAILY && !entry?.manualExitPlan) throw Error("일봉 실행기에서만 수동 관리 등록을 지원합니다.");
  if (action === "add" && entry?.requestId === `manual-plan:${messageId}`) return entry;
  assertIdlePlan(broker, receipts, payload);
  if (action !== "add" && (!position.quantity || !entry?.manualExitPlan)) throw Error("직접 등록한 활성 관리 계획이 없습니다.");
  if (action === "remove") return { ...entry, managementRetired: true,
    manualExitPlan: { ...entry.manualExitPlan, retiredAt: new Date(now).toISOString(), retiredBy: messageId } };
  if (action === "update" && entry?.manualExitPlan?.indicator) throw Error("확정 일봉 계획은 !account indicator 명령으로 갱신하세요.");
  if (action === "add" && position.quantity) throw Error("이미 관리 중인 보유가 있습니다. 중복 편입하지 않습니다.");
  if (action === "update" && entry.localStopBreach) throw Error("이미 손절 이탈을 확인한 계획입니다. 진행 중 청산을 조건 수정으로 취소하지 않습니다.");
  const expectedQuantity = action === "add" ? quantity : position.quantity;
  const holdings = account.currentHoldings || [];
  if (holdings.length !== 1 || !Number.isSafeInteger(account.currentPositionQuantity) || account.currentPositionQuantity < expectedQuantity
    || !Number.isSafeInteger(holdings[0].tradableQuantity) || holdings[0].tradableQuantity < expectedQuantity
    || !Number.isFinite(account.averageEntryPrice) || !(account.averageEntryPrice > 0)) throw Error("실제 잔고·매도가능수량·평단 확인 필요 · 지정 수량 초과 등록 안 함");
  if (!Number.isFinite(price) || price <= 0 || !(stop < price && price < target)) throw Error("현재 가격이 손절과 목표 사이여야 합니다. 이미 이탈한 조건으로 즉시 청산을 등록하지 않습니다.");
  if (payload.exchange === "KRX" && (![stop, target].every(Number.isInteger))) throw Error("국내 손절·목표는 정수 원 단위로 입력하세요.");
  if (action === "update") {
    if (stop < position.stopPrice) throw Error("손절가는 유지 또는 상향만 가능합니다.");
    return { ...entry, stopPrice: stop, target1: target,
      manualExitPlan: { ...entry.manualExitPlan, revision: entry.manualExitPlan.revision + 1,
        updatedAt: new Date(now).toISOString(), updatedBy: messageId } };
  }
  if (!messageId) throw Error("관리 등록 명령 식별자가 필요합니다.");
  const id = `manual-plan:${messageId}`;
  return { orderNo: id, requestId: id, environment: broker.environment, symbol: payload.ticker, market: payload.exchange,
    side: "BUY", status: "FILLED", entryType: "PAPER_ENTRY", timeframe: "1D", signalCode: "ENTRY_STANDARD", strategyId: DAILY,
    source: "OPERATOR_ADOPTED_POSITION", orderStrategy: "수동 보유 관리 등록 · 봇 매수/체결 아님", createdAt: new Date(now).toISOString(),
    orderQuantity: quantity, filledQuantity: quantity, remainingQuantity: 0, fillPrice: account.averageEntryPrice,
    stopPrice: stop, target1: target, targetExecutionMode: "SERVER", name: holdings[0].name,
    manualExitPlan: { revision: 1, quantity, basis: "BROKER_HOLDING_NOT_BOT_FILL", registeredAt: new Date(now).toISOString() },
    manualAdoption: { basis: "BROKER_HOLDING_NOT_BOT_FILL", checkedAt: new Date(now).toISOString() },
    evaluationIssues: ["수동 보유 관리 등록 · 자동 진입 전략 비교 제외"],
    statusMessageId: "manual-plan", resultReportedAt: new Date(now).toISOString(), portfolioSyncedFilledQuantity: quantity };
}

// Existing mock fills retain their original ownership and strategy history.
function prepareExistingMockPlan(broker, receipts, plan, account, price, migrationId, now = Date.now()) {
  if (broker.environment !== "mock" || broker.executionMode !== "manual-exits") throw Error("모의 수동 청산 모드 전용 전환입니다.");
  const { payload, quantity, stop, target, exitOnly, allowBreachedStop, evidence } = plan;
  const { position, entry } = planEntry(broker, payload);
  if (!migrationId || !evidence?.source || evidence.timeframe !== "1D" || !/^\d{4}-\d{2}-\d{2}$/.test(evidence.barDate || "")) throw Error("일봉 지표 근거와 전환 식별자가 필요합니다.");
  if (entry?.manualExitPlan?.migrationId === migrationId) {
    if (entry.stopPrice !== stop || (entry.target1 || null) !== (target || null)) throw Error("같은 전환 식별자의 조건이 다릅니다.");
    return entry;
  }
  assertIdlePlan(broker, receipts, payload);
  if (!entry || entry.manualExitPlan || !Number.isSafeInteger(quantity) || quantity <= 0 || position.quantity !== quantity) throw Error("기존 관리 수량 또는 전환 대상 불일치");
  const holdings = account.currentHoldings || [];
  if (holdings.length !== 1 || account.currentPositionQuantity !== quantity
    || !Number.isSafeInteger(holdings[0].tradableQuantity) || holdings[0].tradableQuantity < quantity
    || !Number.isFinite(account.averageEntryPrice) || account.averageEntryPrice <= 0) throw Error("실제 잔고·매도가능수량 대조 필요");
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(stop) || stop <= 0
    || stop < Math.max(position.stopPrice, entry.requestedTrailStop || 0)) throw Error("유효한 가격 필요 · 기존 손절 하향 불가");
  if (price <= stop && !allowBreachedStop) throw Error("이미 이탈한 손절 적용에는 명시적 승인이 필요합니다.");
  if (exitOnly ? target != null || !allowBreachedStop || price > stop
    : !Number.isFinite(target) || target <= Math.max(stop, price)) throw Error("지표 목표가 필요 · 목표 없는 계획은 승인된 손절 이탈 청산에만 사용합니다.");
  return { ...entry, stopPrice: stop, target1: target ?? null, target2: null, targetExecutionMode: "SERVER",
    manualExitPlan: { revision: 1, quantity, basis: "EXISTING_MOCK_FILLS", migrationId,
      registeredAt: new Date(now).toISOString(), evidence, exitOnly: Boolean(exitOnly),
      previous: { stopPrice: entry.stopPrice, target1: entry.target1, target2: entry.target2, targetExecutionMode: entry.targetExecutionMode } },
    evaluationIssues: [...new Set([...(entry.evaluationIssues || []), "기존 모의 보유 청산 조건 전환 · 원래 전략 성과 비교 제외"])] };
}

module.exports = { MODE_REASON, executionMode, signalSubscriptions, parseManagementCommand, planEntry, manualRecordBlock, prepareManualPlan, prepareExistingMockPlan, assertIdlePlan };
