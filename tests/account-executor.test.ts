"use strict";

const assert = require("node:assert/strict");
const { accountCommand, accountContext, accountPortfolioSyncMinutes, accountRiskPolicy, accountSymbol, applyPyramidSizing, approvalCard, approvalText, approvedEntryVerdict, availableApprovalBrokerIds, brokerEnvironments, buyApprovalRequiredForBroker, deferredOrderAttemptDue, discordMessagePayload, enabledBrokerIds, enforceOpenRiskLimit, enforceOwnAccountRules, errorReportDue, executionPreview, invalidationExitReason, liveAutoBuyEligible, marketTransitionRetryDelayMs, momentumExitRecommendation, orderAttemptKey, orderNeedsPortfolioSync, orderNeedsResultReport, orderStatusUnknown, pendingSymbolOrder, pyramidPlan, readOnlySignalAllowed, reconcilePendingBrokerOrders, requiresExistingPosition, shouldConsumeMessage, shouldRetryMarketTransition, SignalReceiptStore, skippedExistingEntry, skippedNoPosition, trackedPortfolio, verificationDelayMs } = require("../src/executor/account-executor");
const { calculateWebhookPositionPreview } = require("../src/trading/position-sizer");

assert.deepEqual(enabledBrokerIds({ ACCOUNT_EXECUTOR_ENABLED: "true", EXECUTOR_KIWOOM_ENABLED: "true", EXECUTOR_KIS_ENABLED: "true" }), ["KIWOOM", "KIS"]);
assert.deepEqual(enabledBrokerIds({ ACCOUNT_EXECUTOR_ENABLED: "true", EXECUTOR_KIWOOM_ENABLED: "true", EXECUTOR_KIS_ENABLED: "false" }), ["KIWOOM"]);
assert.deepEqual(enabledBrokerIds({ KIS_CONSUMER_ENABLED: "true" }), ["KIS"]);
assert.deepEqual(enabledBrokerIds({}), []);
assert.deepEqual(brokerEnvironments(["KIWOOM", "KIS"], { KIWOOM_ENV: "mock", KIS_ENV: "live", ACCOUNT_LIVE_TRADING: "true" }), { KIWOOM: "mock", KIS: "live" });
assert.deepEqual(brokerEnvironments(["KIWOOM"], { KIWOOM_ENV: "live", ACCOUNT_READ_ONLY: "true" }), { KIWOOM: "live" });
assert.throws(() => brokerEnvironments(["KIWOOM"], { KIWOOM_ENV: "live" }), /ACCOUNT_LIVE_TRADING=true/);
assert.equal(readOnlySignalAllowed({ payload: { paper_order_test: true } }, true), true);
assert.equal(readOnlySignalAllowed({ payload: { paper_order_test: false } }, true), false);
assert.equal(readOnlySignalAllowed({ payload: {} }, false), true);
assert.equal(accountPortfolioSyncMinutes({ MY_PORTFOLIO_SYNC_MINUTES: "10" }), 1440);
assert.equal(accountPortfolioSyncMinutes({ ACCOUNT_PORTFOLIO_SYNC_MINUTES: "720", MY_PORTFOLIO_SYNC_MINUTES: "10" }), 720);
assert.deepEqual(accountRiskPolicy({}), { autoCapitalRatio: 0.1, maxOpenRiskRatio: 0.015 });
assert.throws(() => accountRiskPolicy({ ACCOUNT_AUTO_CAP_RATIO: "0" }), /ACCOUNT_AUTO_CAP_RATIO/);
assert.throws(() => accountRiskPolicy({ ACCOUNT_MAX_OPEN_RISK_RATIO: "1.1" }), /ACCOUNT_MAX_OPEN_RISK_RATIO/);
assert.equal(accountSymbol("A005930"), "005930");
assert.equal(accountSymbol("AAPL"), "AAPL");
assert.deepEqual(discordMessagePayload({ text: "중복되면 안 됨", embed: { title: "카드" } }), { embeds: [{ title: "카드" }] });
assert.deepEqual(discordMessagePayload({ text: "텍스트만" }), { content: "텍스트만" });
assert.equal(orderNeedsResultReport({ status: "FILLED", source: "USER_SCHEDULED_EXIT" }), false);
assert.equal(orderNeedsResultReport({ status: "FILLED", source: "USER_SCHEDULED_EXIT", executorReportable: true }), true);
assert.equal(orderNeedsResultReport({ status: "FILLED", source: "USER_SCHEDULED_EXIT", executorReportable: true, filledQuantity: 127, executionReportedStatus: "FILLED", journalReportedStatus: "FILLED", portfolioSyncedFilledQuantity: 127 }), false);
assert.equal(orderNeedsResultReport({ status: "ACCEPTED", source: "USER_SCHEDULED_EXIT" }), false);
assert.equal(orderNeedsResultReport({ status: "FILLED", source: "DISCORD_SIGNAL", executorReportable: true }), true);
assert.equal(orderNeedsResultReport({ status: "PARTIALLY_FILLED", executorReportable: true, filledQuantity: 3, executionReportedFilledQuantity: 2, executionReportedStatus: "PARTIALLY_FILLED" }), true);
assert.equal(orderNeedsPortfolioSync({ status: "FILLED", filledQuantity: 63 }), true);
assert.equal(orderNeedsPortfolioSync({ status: "FILLED", filledQuantity: 63, portfolioSyncedFilledQuantity: 63 }), false);
assert.equal(orderNeedsPortfolioSync({ status: "REJECTED", filledQuantity: 0 }), false);
assert.equal(errorReportDue(undefined, 100_000), true);
assert.equal(errorReportDue(90_000, 100_000), false);
assert.equal(errorReportDue(0, 30 * 60_000), true);
assert.equal(orderStatusUnknown({ orderStatusUnknown: true }), true);
assert.equal(orderStatusUnknown(new Error("일반 오류")), false);

assert.equal(accountCommand("계좌 상태 보여줘"), "STATUS");
assert.equal(accountCommand("계좌 상태"), "STATUS");
assert.equal(accountCommand("사용자A 계좌 상태", "사용자A"), "STATUS");
assert.equal(accountCommand("사용자B 계좌 상태", "사용자A"), "");
assert.equal(accountCommand("계좌 최근 주문 보여줘"), "ORDERS");
assert.equal(accountCommand("계좌 명령어 보여줘"), "HELP");
assert.equal(accountCommand("최근 주문 보여줘"), "");
assert.equal(accountCommand("자동매매 켜"), "AUTO_ON");
assert.equal(accountCommand("자동매매 꺼"), "AUTO_OFF");
assert.equal(accountCommand("자동매매 상태"), "AUTO_STATUS");
assert.equal(accountCommand("!account auto on"), "AUTO_ON");
assert.equal(accountCommand("!account auto off"), "AUTO_OFF");
assert.equal(accountCommand("!account auto status"), "AUTO_STATUS");
assert.equal(accountCommand("!account buy pause"), "BUY_PAUSE");
assert.equal(accountCommand("!account buy resume"), "BUY_RESUME");
assert.equal(accountCommand("!계좌 매수 상태"), "BUY_STATUS");
assert.equal(accountCommand("매수 일시정지"), "BUY_PAUSE");
assert.equal(accountCommand("매수 재개"), "BUY_RESUME");
assert.equal(accountCommand("!계좌 자동매매 켜"), "AUTO_ON");
assert.equal(accountCommand("!계좌 자동매매 꺼"), "AUTO_OFF");
assert.equal(accountCommand("사용자A 자동매매 켜", "사용자A"), "AUTO_ON");
assert.equal(accountCommand("사용자B 자동매매 켜", "사용자A"), "");

const trusted = { sourceChannelIds: new Set(["channel-1"]), sourceBotIds: new Set(["bot-1"]) };
assert.equal(shouldConsumeMessage({ channelId: "channel-1", author: { id: "bot-1", bot: true } }, trusted), true);
assert.equal(shouldConsumeMessage({ channelId: "channel-2", author: { id: "bot-1", bot: true } }, trusted), false);
assert.equal(shouldConsumeMessage({ channelId: "channel-1", author: { id: "human", bot: false } }, trusted), false);

const store = new SignalReceiptStore(null);
// Pause survives restart, independently of the global switch and loss latch.
const pauseFs = require("node:fs"), pausePath = require("node:path");
const pauseDir = pauseFs.mkdtempSync(pausePath.join(require("node:os").tmpdir(), "account-buy-pause-"));
const pauseFile = pausePath.join(pauseDir, "receipts.json");
try {
  const saved = new SignalReceiptStore(pauseFile, true);
  assert.equal(saved.buysPaused(), false);
  saved.state.selective = { dailyLossLatched: true };
  saved.setBuysPaused(true);
  const restored = new SignalReceiptStore(pauseFile, false);
  assert.equal(restored.buysPaused(), true);
  assert.equal(restored.autoTrading(), true);
  restored.setBuysPaused(false);
  assert.equal(new SignalReceiptStore(pauseFile).buysPaused(), false);
  assert.equal(restored.state.selective.dailyLossLatched, true);
} finally { pauseFs.unlinkSync(pauseFile); pauseFs.rmdirSync(pauseDir); }
const historyRecord = { requestId: "history-check", policyHash: "baseline", payload: { ticker: "TEST", timeframe: "240" } };
store.signal(historyRecord, "KIS", { status: "DEFER_REQUIRED", reason: "조회 대기" });
store.signal(historyRecord, "KIS", { status: "DEFER_REQUIRED", reason: "조회 대기" });
store.signal(historyRecord, "KIS", { status: "EXPIRED", reason: "기한 만료" });
assert.deepEqual(store.state.signals[historyRecord.requestId].progressHistory.map(x => x.status), ["DEFER_REQUIRED", "EXPIRED"]);
assert.equal(store.state.signals[historyRecord.requestId].progressHistory[0].policyHash, "baseline");
store.signal(historyRecord, "KIS", { status: "PARTIALLY_FILLED", filledQuantity: 1, remainingQuantity: 2 });
store.signal(historyRecord, "KIS", { status: "PARTIALLY_FILLED", filledQuantity: 2, remainingQuantity: 1 });
assert.equal(store.state.signals[historyRecord.requestId].progressHistory.length, 4);
assert.equal(store.autoTrading(), false);
store.setAutoTrading(true);
assert.equal(store.autoTrading(), true);
assert.equal(store.claim("request-1", "message-1"), true);
assert.equal(store.claim("request-1", "message-2"), false);
assert.equal(store.claim("request-2", "message-1"), false);
const pending = store.putPending({ payload: { exchange: "NASDAQ", ticker: "PLTR" } }, "approval-1", 60_000, ["KIS"]);
assert.deepEqual(pending.brokerIds, ["KIS"]);
assert.equal(store.findPending({ ticker: "PLTR" }).key, pending.key);
assert.equal(store.findPending({ messageId: "approval-1" }).key, pending.key);
store.removePending(pending.key);
assert.equal(store.findPending({ ticker: "PLTR" }), null);
const deferred = store.putDeferred("KIWOOM", { requestId: "request-3", payload: { exchange: "NYSE", ticker: "SE" } }, 60_000);
assert.equal(store.listDeferred()[0].key, deferred.key);
assert.equal(store.listDeferred()[0].kind, "ORDER");
store.markDeferredAttempt(deferred.key, "2026-08-26");
assert.equal(store.listDeferred()[0].lastAttemptMarketDate, "2026-08-26");
store.markDeferredFailure(deferred.key, new Error("temporary auth failure"));
assert.equal(store.listDeferred()[0].lastError, "temporary auth failure");
assert.equal(store.listDeferred().length, 1);
store.removeDeferred(deferred.key);
assert.equal(store.listDeferred().length, 0);
const firstEntry = store.putDeferred("KIWOOM", { requestId: "entry-1", payload: { exchange: "NYSE", ticker: "DELL" }, risk: { verdict: "PAPER_ENTRY" } }, 60_000);
const duplicateEntry = store.putDeferred("KIWOOM", { requestId: "entry-2", payload: { exchange: "NYSE", ticker: "DELL" }, risk: { verdict: "PAPER_ENTRY" } }, 60_000);
assert.equal(duplicateEntry.key, firstEntry.key);
assert.equal(store.findDeferredEntry("KIWOOM", duplicateEntry.record).key, firstEntry.key);
assert.equal(store.listDeferred().length, 1);
store.removeDeferred(firstEntry.key);
const verification = store.putDeferred("KIS", { requestId: "request-verify", payload: { exchange: "NASDAQ", ticker: "ABCL" } }, 60_000, { kind: "VERIFY", now: 1_000 });
assert.equal(store.markVerificationFailure(verification.key, new Error("gateway"), 1_000).nextAttemptAt, 61_000);
assert.equal(store.markVerificationFailure(verification.key, new Error("gateway"), 61_000).nextAttemptAt, 361_000);
assert.equal(store.markVerificationFailure(verification.key, new Error("gateway"), 361_000).nextAttemptAt, 1_261_000);
store.markDeferredOrder(verification.key);
assert.equal(store.listDeferred()[0].kind, "ORDER");
store.removeDeferred(verification.key);
assert.equal(verificationDelayMs(1), 60_000);
assert.equal(verificationDelayMs(2), 300_000);
assert.equal(verificationDelayMs(3), 900_000);
assert.equal(verificationDelayMs(9), 900_000);
assert.equal(marketTransitionRetryDelayMs(1), 30_000);
assert.equal(marketTransitionRetryDelayMs(2), 120_000);
assert.equal(marketTransitionRetryDelayMs(3), 300_000);
assert.equal(marketTransitionRetryDelayMs(4), 900_000);
assert.equal(marketTransitionRetryDelayMs(5), 1_800_000);
assert.equal(marketTransitionRetryDelayMs(6), 3_600_000);
assert.equal(marketTransitionRetryDelayMs(99), 3_600_000);
const marketCloseRecord = { payload: { exchange: "NYSE", ticker: "SE", action: "SELL" }, risk: { verdict: "PAPER_EXIT" } };
const afterOpen = new Date("2026-09-01T20:00:05.000Z");
assert.equal(orderAttemptKey(marketCloseRecord, afterOpen), "2026-09-01:AFTER");
assert.equal(shouldRetryMarketTransition(marketCloseRecord, new Error("[2000](RC4058:모의투자 장종료)"), afterOpen), false);
assert.equal(shouldRetryMarketTransition(marketCloseRecord, new Error("한투 모의 API 실패 [VTTT1001U]: 모의투자 장종료 입니다."), afterOpen), false);
assert.equal(shouldRetryMarketTransition(marketCloseRecord, new Error("장종료"), afterOpen, { id: "KIS", environment: "live" }), true);
assert.equal(shouldRetryMarketTransition(marketCloseRecord, new Error("장종료"), new Date("2026-09-01T13:30:05Z"), { id: "KIS", environment: "mock" }), true);
assert.equal(shouldRetryMarketTransition(marketCloseRecord, new Error("socket timeout"), afterOpen), false);
assert.equal(shouldRetryMarketTransition(marketCloseRecord, new Error("장종료"), new Date("2026-09-02T02:00:00.000Z")), false);
const transition = store.putDeferred("KIS", { ...marketCloseRecord, requestId: "request-transition" }, 600_000, { now: 1_000 });
let transitionState = store.markMarketTransitionFailure(transition.key, "2026-09-01:AFTER", new Error("장종료"), 1_000);
assert.equal(transitionState.orderRetryAttempts, 1);
assert.equal(transitionState.nextAttemptAt, 31_000);
assert.equal(deferredOrderAttemptDue(transitionState, "2026-09-01:AFTER", 30_999), false);
assert.equal(deferredOrderAttemptDue(transitionState, "2026-09-01:AFTER", 31_000), true);
transitionState = store.markMarketTransitionFailure(transition.key, "2026-09-01:AFTER", new Error("장종료"), 31_000);
assert.equal(transitionState.nextAttemptAt, 151_000);
transitionState = store.markMarketTransitionFailure(transition.key, "2026-09-01:AFTER", new Error("장종료"), 151_000);
assert.equal(transitionState.nextAttemptAt, 451_000);
assert.equal(deferredOrderAttemptDue(transitionState, "2026-09-01:AFTER", 451_000), true);
transitionState = store.markMarketTransitionFailure(transition.key, "2026-09-01:AFTER", new Error("장종료"), 451_000);
assert.equal(transitionState.orderRetryAttempts, 4);
assert.equal(transitionState.nextAttemptAt, 1_351_000);
transitionState.nextAttemptAt = Number.MAX_SAFE_INTEGER;
assert.equal(deferredOrderAttemptDue(transitionState, "2026-09-01:AFTER", 451_000), true);
assert.equal(deferredOrderAttemptDue(transitionState, "2026-09-02:PRE", 451_000), true);
store.removeDeferred(transition.key);
const invalidationRecord = { payload: { exchange: "NYSE", ticker: "SE", timeframe: "240" } };
const invalidation = store.putInvalidation("KIS", invalidationRecord, 100, 1_000);
assert.equal(store.listInvalidations()[0].entryPrice, 100);
assert.match(invalidation.guardRequestId, /^entry-invalidation-KIS-/);
assert.equal(invalidationExitReason(invalidation, 97, 2_000), "진입가 대비 3% 이상 하락");
assert.equal(invalidationExitReason(invalidation, 99, invalidation.expiresAt), "진입 무효 확인 30분 초과");
assert.equal(invalidationExitReason(invalidation, 99, 2_000), "");
assert.equal(store.clearInvalidations(invalidationRecord), 1);
assert.equal(store.listInvalidations().length, 0);
const dailyInvalidation = {
  requestId: "daily-invalidation", strategyId: "LA-1D-RTH-1.0",
  payload: { exchange: "NYSE", ticker: "SE", timeframe: "D", bar_time: "2026-09-08T13:30:00Z" },
  outcome: { signal: { signalCode: "ENTRY_INVALIDATED" } },
};
store.putInvalidation("KIWOOM", dailyInvalidation, 100, 1_000);
store.putInvalidation("KIS", dailyInvalidation, 100, 1_000);
const dailyConfirmed = { ...dailyInvalidation, outcome: { signal: { signalCode: "ENTRY_CONFIRMED" } } };
assert.equal(store.clearInvalidations({ ...dailyConfirmed, payload: { ...dailyConfirmed.payload, bar_time: "2026-09-09T13:30:00Z" } }, "KIWOOM"), 0);
assert.equal(store.clearInvalidations(dailyConfirmed, "KIWOOM"), 1);
assert.equal(store.listInvalidations()[0].brokerId, "KIS", "confirmation only clears the receiving account and matching entry bar");
assert.equal(store.clearInvalidations(dailyConfirmed, "KIS"), 1);

const strongBuy = { payload: { action: "BUY", timeframe: "240", conviction: "A", daily_trend: "BULL", daily_ema_aligned: true, daily_above_200ma: true } };
const mixedBuy = { payload: { ...strongBuy.payload, daily_trend: "MIXED", daily_ema_aligned: false } };
assert.equal(liveAutoBuyEligible(strongBuy), true);
assert.equal(liveAutoBuyEligible({ payload: { ...strongBuy.payload, conviction: "B" } }), false);
assert.equal(liveAutoBuyEligible(mixedBuy), false);
assert.equal(buyApprovalRequiredForBroker({ environment: "mock" }, mixedBuy, true), false);
assert.equal(buyApprovalRequiredForBroker({ environment: "live" }, strongBuy, true), false);
assert.equal(buyApprovalRequiredForBroker({ environment: "live" }, { payload: { ...strongBuy.payload, timeframe: "D" } }, true), true);
assert.equal(buyApprovalRequiredForBroker({ environment: "live" }, mixedBuy, true), true);
assert.equal(buyApprovalRequiredForBroker({ environment: "mock" }, strongBuy, false), true);
assert.equal(approvedEntryVerdict({ outcome: { decision: "ENTRY_CANDIDATE" } }), "PAPER_ENTRY");
assert.equal(approvedEntryVerdict({ outcome: { decision: "ADD_CANDIDATE" } }), "PAPER_ADD");
assert.equal(requiresExistingPosition({ payload: { action: "BUY" }, risk: { verdict: "PAPER_ENTRY" } }), false);
assert.equal(requiresExistingPosition({ payload: { action: "BUY" }, risk: { verdict: "PAPER_ADD" } }), true);
assert.equal(requiresExistingPosition({ payload: { action: "SELL" }, risk: { verdict: "PAPER_EXIT" } }), true);
assert.equal(requiresExistingPosition({ payload: { action: "SELL" }, risk: { verdict: "PAPER_PARTIAL_EXIT" } }), true);
assert.deepEqual(skippedNoPosition({ payload: { action: "BUY" }, risk: { verdict: "PAPER_ADD" } }, { hasExistingPosition: false }), { status: "SKIPPED_NO_POSITION", reason: "해당 계좌 미보유" });
assert.deepEqual(skippedNoPosition({ payload: { action: "SELL" }, risk: { verdict: "PAPER_EXIT" } }, { hasExistingPosition: false }), { status: "SKIPPED_NO_POSITION", reason: "해당 계좌 미보유" });
assert.equal(skippedNoPosition({ payload: { action: "SELL" }, risk: { verdict: "PAPER_EXIT" } }, { hasExistingPosition: true }), null);
assert.equal(skippedNoPosition({ payload: { action: "BUY" }, risk: { verdict: "PAPER_ENTRY" } }, { hasExistingPosition: false }), null);
assert.equal(skippedNoPosition({ payload: { action: "BUY" }, risk: { verdict: "PAPER_ADD" } },
  { blocked: true, quantity: 0, reason: "비용 반영 목표/저항 손익비 2 미만" }), null, "a strategy rejection without holdings fields is not proof of no position");
assert.deepEqual(skippedExistingEntry({ risk: { verdict: "PAPER_ENTRY" } }, { hasExistingPosition: true }), { status: "SKIPPED_EXISTING_POSITION", reason: "해당 계좌 보유 확인 — 추가 주문 없음" });
assert.equal(skippedExistingEntry({ risk: { verdict: "PAPER_ADD" } }, { hasExistingPosition: true }), null);
assert.equal(pendingSymbolOrder([
  { market: "NASDAQ", symbol: "META", side: "BUY", status: "ACCEPTED" },
], { payload: { exchange: "NASDAQ", ticker: "META", timeframe: "D" } }).side, "BUY");
assert.equal(pendingSymbolOrder([
  { market: "NASDAQ", symbol: "META", side: "BUY", status: "FILLED" },
], { payload: { exchange: "NASDAQ", ticker: "META", timeframe: "240" } }), null);
const heldSell = { payload: { action: "SELL" }, risk: { verdict: "PAPER_EXIT" } };
const heldSellPreview = executionPreview(heldSell, { hasExistingPosition: true, currentPositionQuantity: 63, currentPositionValue: 7_000 }, null);
assert.equal(heldSellPreview.hasExistingPosition, true);
assert.equal(heldSellPreview.quantity, 63);
assert.equal(skippedNoPosition(heldSell, heldSellPreview), null);
assert.deepEqual(executionPreview(heldSell, { hasExistingPosition: false, currentPositionQuantity: 0 }, null), { hasExistingPosition: false, currentPositionQuantity: 0, blocked: false, quantity: 0 });

assert.deepEqual(momentumExitRecommendation({
  hasExistingPosition: true, currentPositionQuantity: 10, positionProfitRate: 3.2,
}, { price: 100, momentum_tp: null, daily_trend: "BULL" }), {
  label: "수익 중", range: [0.2, 0.3], ratio: 0.2, quantity: 2, profitRate: 3.2,
});
assert.equal(momentumExitRecommendation({
  hasExistingPosition: true, currentPositionQuantity: 10, positionProfitRate: -2,
}, { price: 100, momentum_tp: null, daily_trend: "BEAR" }).quantity, 5);
assert.equal(momentumExitRecommendation({ hasExistingPosition: false, currentPositionQuantity: 0 }, {}), null);

const tp1 = { payload: { exchange: "NYSE", ticker: "SE" }, outcome: { signal: { signalCode: "TAKE_PROFIT", tpLevel: 1 } } };
assert.equal(store.partialExitBlocked("KIS", tp1), false);
store.reservePartialExit("KIS", { market: "NYSE", symbol: "SE", partialExitStage: "TP1", orderNo: "3001" });
assert.equal(store.partialExitBlocked("KIS", tp1), true);
store.reconcileTradeStage("KIS", { market: "NYSE", symbol: "SE", partialExitStage: "TP1", orderNo: "3001", status: "CANCELLED", filledQuantity: 0 });
assert.equal(store.partialExitBlocked("KIS", tp1), false);
store.reservePartialExit("KIS", { market: "NYSE", symbol: "SE", partialExitStage: "TP1", orderNo: "3002" });
store.reconcileTradeStage("KIS", { market: "NYSE", symbol: "SE", partialExitStage: "TP1", orderNo: "3002", status: "CANCELLED", filledQuantity: 2 });
assert.equal(store.partialExitBlocked("KIS", tp1), true);
store.resetPartialExits("KIS", "NYSE", "SE");
assert.equal(store.partialExitBlocked("KIS", tp1), false);

const preview = { blocked: false, quantity: 10 };
assert.deepEqual(
  enforceOwnAccountRules({ risk: { verdict: "PAPER_ENTRY" } }, { hasExistingPosition: true }, preview),
  { blocked: true, quantity: 0, reason: "해당 계좌에 이미 보유 중 — 중복 진입 차단" },
);
assert.equal(
  enforceOwnAccountRules({ risk: { verdict: "PAPER_ADD" } }, { hasExistingPosition: true, positionProfitable: true }, preview),
  preview,
);
assert.equal(
  enforceOwnAccountRules({ risk: { verdict: "PAPER_ADD" } }, { hasExistingPosition: true, positionProfitable: false }, preview).blocked,
  true,
);
assert.equal(orderNeedsPortfolioSync({ status: "CANCELLED", filledQuantity: 2, portfolioSyncedFilledQuantity: 0 }), true);

const pyramidRecord = { payload: { exchange: "NASDAQ", ticker: "AAPL", price: 120 }, risk: { verdict: "PAPER_ADD" } };
const initialEntry = { revision: 1, market: "NASDAQ", symbol: "AAPL", entryType: "PAPER_ENTRY", status: "FILLED", filledQuantity: 8 };
assert.match(pyramidPlan([], pyramidRecord).reason, /최초 진입 체결수량/);
assert.deepEqual(pyramidPlan([initialEntry], pyramidRecord), { blocked: false, stage: 1, ratio: 0.5, quantity: 4, initialEntryQuantity: 8 });
assert.match(pyramidPlan([{ ...initialEntry, status: "PARTIALLY_FILLED", filledQuantity: 4 }], pyramidRecord).reason, /최초 진입 주문 체결 완료 확인 중/);
assert.match(pyramidPlan([initialEntry, { revision: 2, market: "NASDAQ", symbol: "AAPL", entryType: "PAPER_ADD", status: "ACCEPTED", filledQuantity: 0 }], pyramidRecord).reason, /체결 확인 중/);
assert.deepEqual(pyramidPlan([initialEntry, { revision: 2, market: "NASDAQ", symbol: "AAPL", entryType: "PAPER_ADD", status: "FILLED", filledQuantity: 4 }], pyramidRecord), { blocked: false, stage: 2, ratio: 0.25, quantity: 2, initialEntryQuantity: 8 });
assert.match(pyramidPlan([initialEntry,
  { revision: 2, market: "NASDAQ", symbol: "AAPL", entryType: "PAPER_ADD", status: "FILLED", filledQuantity: 4 },
  { revision: 3, market: "NASDAQ", symbol: "AAPL", entryType: "PAPER_ADD", status: "FILLED", filledQuantity: 2 },
], pyramidRecord).reason, /2차까지 실행 완료/);
assert.match(pyramidPlan([initialEntry, { revision: 2, market: "NASDAQ", symbol: "AAPL", fullExit: true, status: "FILLED", filledQuantity: 14 }], pyramidRecord).reason, /최초 진입 체결수량/);
assert.deepEqual(pyramidPlan([initialEntry, { revision: 2, market: "NASDAQ", symbol: "AAPL", fullExit: true, status: "PARTIALLY_FILLED", filledQuantity: 4 }], pyramidRecord), { blocked: false, stage: 1, ratio: 0.5, quantity: 4, initialEntryQuantity: 8 });
const pyramidSizing = applyPyramidSizing(pyramidRecord, {
  blocked: false, quantity: 3, currentPositionValue: 960, equity: 10_000, positionValue: 360, projectedPositionValue: 1320, projectedPositionRatio: 13.2,
}, [initialEntry]);
assert.deepEqual({ ...pyramidSizing, projectedPositionRatio: 13.2 }, {
  blocked: false, quantity: 3, currentPositionValue: 960, equity: 10_000, positionValue: 360, projectedPositionValue: 1320, projectedPositionRatio: 13.2,
  pyramidStage: 1, pyramidRatio: 0.5, initialEntryQuantity: 8,
});
assert.ok(Math.abs(pyramidSizing.projectedPositionRatio - 13.2) < 1e-9);
assert.equal(applyPyramidSizing(pyramidRecord, {
  blocked: false, quantity: 8, currentPositionValue: 960, equity: 10_000, entryPrice: 120, stopPrice: 110,
  positionValue: 960, projectedPositionValue: 1920, projectedPositionRatio: 19.2, stopLossAmount: 80,
}, [initialEntry]).stopLossAmount, 40);

assert.deepEqual(trackedPortfolio([
  { revision: 1, market: "KRX", symbol: "005930", entryType: "PAPER_ENTRY", status: "FILLED", filledQuantity: 5, stopPrice: 90_000 },
  { revision: 2, market: "NASDAQ", symbol: "AAPL", entryType: "PAPER_ENTRY", status: "FILLED", filledQuantity: 10, stopPrice: 90 },
  { revision: 3, market: "KRX", symbol: "000660", entryType: "PAPER_ENTRY", status: "ACCEPTED", orderQuantity: 2, remainingQuantity: 2, plannedInvestment: 200_000, plannedRisk: 10_000 },
], [
  { code: "005930", quantity: 5, evaluationAmount: 550_000, purchaseAmount: 500_000 },
], [
  { code: "AAPL", quantity: 10, evaluationAmount: 1_100, purchaseAmount: 1_000 },
], 1250), { deployedKrw: 2_125_000, openRiskKrw: 185_000, hasUsExposure: true });
assert.deepEqual(trackedPortfolio([
  { revision: 1, market: "NASDAQ", symbol: "AAPL", entryType: "PAPER_ENTRY", status: "FILLED", filledQuantity: 10, stopPrice: 90 },
  { revision: 2, market: "NASDAQ", symbol: "AAPL", fullExit: true, status: "FILLED", filledQuantity: 10 },
  { revision: 3, market: "KRX", symbol: "000660", entryType: "PAPER_ENTRY", status: "PARTIALLY_FILLED", orderQuantity: 4, filledQuantity: 2, remainingQuantity: 2, plannedInvestment: 400_000, plannedRisk: 40_000 },
], [], [], 1250), { deployedKrw: 200_000, openRiskKrw: 20_000, hasUsExposure: false });
assert.equal(enforceOpenRiskLimit({
  blocked: false, capitalOnly: false, currentOpenRisk: 60_000, stopLossAmount: 20_000,
  maxOpenRisk: 75_000, maxOpenRiskRatio: 0.015, quantity: 2,
}).blocked, true);
assert.equal(enforceOpenRiskLimit({
  blocked: false, capitalOnly: false, currentOpenRisk: 50_000, stopLossAmount: 20_000,
  maxOpenRisk: 75_000, maxOpenRiskRatio: 0.015, quantity: 2,
}).blocked, false);
const exitRiskPreview = { blocked: false, quantity: 63, hasExistingPosition: true };
assert.equal(enforceOpenRiskLimit(exitRiskPreview).blocked, true); // 손절위험 검사는 BUY에만 호출하며, 미확인 위험은 허용하지 않음

(async () => {
  const context = await accountContext({
    getDomesticBalance: async () => ({ estimatedAssets: 0, totalEvaluation: 0, holdings: [] }),
    getUsBalances: async () => [{ holdings: [{ code: "SE", quantity: 63, evaluationAmount: 7625.52 }] }],
    getUsCash: async () => ({ usd: 92294.675 }),
  }, { payload: { exchange: "NYSE", ticker: "SE", price: 121.18 } }, 5);
  assert.equal(context.accountPositionRatio, 7625.52 / (92294.675 + 7625.52) * 100);
  assert.equal(context.autoCapital, null);
  const counted = await accountContext({
    getDomesticBalance: async () => ({ holdings: [{ code: "A005930", quantity: 1, evaluationAmount: 100 }] }),
    getUsBalances: async () => [{ holdings: [{ code: "TEST", quantity: 2, evaluationAmount: 200 }, { code: "ZERO", quantity: 0, evaluationAmount: 0 }] }],
    getUsCash: async () => ({ usd: 10000 }),
  }, { payload: { exchange: "NASDAQ", ticker: "TEST", price: 100 } }, 5, { orders: [
    { side: "BUY", market: "NASDAQ", symbol: "TEST", status: "PARTIALLY_FILLED" },
    { side: "BUY", market: "KRX", symbol: "005930", status: "ACCEPTED" },
    { side: "BUY", market: "NASDAQ", symbol: "005930", status: "ACCEPTED" },
    { side: "BUY", market: "NASDAQ", symbol: "NEXT", status: "CANCEL_REQUESTED" },
    { side: "BUY", market: "NASDAQ", symbol: "MISSING", status: "UNKNOWN" },
    { side: "BUY", market: "NASDAQ", symbol: "CLOSED", status: "CANCELLED" },
    { side: "SELL", market: "NASDAQ", symbol: "TEST", status: "ACCEPTED" },
  ] });
  assert.equal(counted.openPositions, 5, "partial fills/ADD deduplicate, markets remain separate, cancellation requests retain slots");
  assert.equal(counted.hasExistingPosition, true);
  assert.equal(calculateWebhookPositionPreview({ payload: { price: 100, sl: 90, conviction: "B" }, outcome: { decision: "ADD_CANDIDATE" } }, counted).blocked, false, "holding cap does not block an existing-position sizing path");

  const exitCalls: string[] = [];
  const exitContext = await accountContext({
    getDomesticBalance: async () => { throw new Error("국내 잔고를 조회하면 안 됨"); },
    getUsBalances: async () => { throw new Error("전체 미국 잔고를 조회하면 안 됨"); },
    getUsBalance: async ({ exchange }) => {
      exitCalls.push(exchange);
      return { holdings: [{ code: "SE", quantity: 63, tradableQuantity: 63, evaluationAmount: 7_000 }] };
    },
    getUsCash: async () => { throw new Error("매도 때 주문가능현금을 조회하면 안 됨"); },
  }, { payload: { action: "SELL", exchange: "NYSE", ticker: "SE", price: 113.41 }, risk: { verdict: "PAPER_EXIT" } }, 5, {
    positionOnly: true,
  });
  assert.deepEqual(exitCalls, ["NY"]);
  assert.equal(exitContext.hasExistingPosition, true);
  assert.equal(exitContext.currentPositionQuantity, 63);
  assert.equal(exitContext.currentHoldings[0].tradableQuantity, 63);

  const liveDomestic = await accountContext({
    getDomesticBalance: async () => ({ estimatedAssets: 50_000_000, totalEvaluation: 50_000_000, holdings: [] }),
    getUsBalances: async () => [{ holdings: [] }],
    getDomesticCash: async () => ({ orderableAmount: 40_000_000 }),
  }, { payload: { exchange: "KRX", ticker: "005930", price: 100_000 } }, 5, {
    orders: [], riskPolicy: accountRiskPolicy({}),
  });
  assert.equal(liveDomestic.totalAccountEquity, 50_000_000);
  assert.equal(liveDomestic.autoCapital, 5_000_000);
  assert.equal(liveDomestic.availableCash, 5_000_000);
  assert.equal(liveDomestic.maxOpenRisk, 75_000);
  const livePreview = calculateWebhookPositionPreview({
    payload: { price: 100_000, sl: 99_999, conviction: "B", daily_trend: "BULL", daily_ema_aligned: true, daily_above_200ma: true },
    outcome: { decision: "ENTRY_CANDIDATE", signal: { signalCode: "ENTRY_STANDARD" } },
  }, liveDomestic);
  assert.equal(livePreview.positionValue, 1_000_000);
  assert.equal(livePreview.projectedPositionRatio, 20);

  const liveUs = await accountContext({
    getDomesticBalance: async () => ({ estimatedAssets: 50_000_000, totalEvaluation: 50_000_000, holdings: [] }),
    getUsBalances: async () => [{ holdings: [] }],
    getUsCash: async () => ({ usd: 10_000 }),
    getUsdExchangeRate: async () => 1250,
  }, { payload: { exchange: "NASDAQ", ticker: "AAPL", price: 100 } }, 5, {
    orders: [], riskPolicy: accountRiskPolicy({}),
  });
  assert.equal(liveUs.totalAccountEquity, 40_000);
  assert.equal(liveUs.autoCapital, 4_000);
  assert.equal(liveUs.availableCash, 4_000);

  const approval = approvalText({ payload: { ticker: "SE", name: "Sea Limited" } }, {
    KIS: { label: "한투", preview: { blocked: false, quantity: 4, currency: "USD", positionValue: 484.72, projectedPositionRatio: 7.64, positionLimitRatio: 0.2, pyramidStage: 1, pyramidRatio: 0.5, initialEntryQuantity: 8 } },
  }, ["KIS"]);
  assert.match(approval, /주문 후 계좌 비중 7\.64% \/ 최대 20%/);
  assert.match(approval, /`한투만` \/ `안 사`/);
  assert.doesNotMatch(approval, /둘다/);
  assert.match(approval, /피라미딩 1차\(최초 8주의 50%\)/);
  const card = approvalCard({ receivedAt: "2026-09-04T00:00:00.000Z", payload: { ticker: "SE", name: "Sea Limited" } }, {
    KIS: { label: "한투", preview: { blocked: false, quantity: 4, currency: "USD", positionValue: 484.72, projectedPositionRatio: 7.64, positionLimitRatio: 0.2 } },
  }, ["KIS"], 15 * 60_000);
  assert.equal(card.embed.title, "⏳ BUY 승인 대기");
  assert.match(card.embed.description, /한투.*4주/);
  assert.equal(card.embed.footer.text, "15분 안에 승인 · 승인 전 주문 생성 안 됨");
  assert.match(approvalText({ payload: { ticker: "SE", name: "Sea Limited" } }, {
    KIS: { label: "한투", preview: { blocked: false, capitalOnly: true, quantity: 8, currency: "USD", positionValue: 800, projectedPositionRatio: 10, positionLimitRatio: 0.1 } },
  }, ["KIS"]), /PEG 손절가 없음/);
  assert.match(approvalText({ payload: { ticker: "AAPL", name: "Apple" } }, {
    KIS: { label: "한투", preview: { blocked: false, quantity: 2, currency: "USD", positionValue: 200, projectedPositionRatio: 5, positionLimitRatio: 0.2, totalAccountEquity: 40_000, autoCapital: 4_000, autoCapitalRatio: 0.1, maxOpenRiskRatio: 0.015 } },
  }, ["KIS"]), /실계좌 안전한도.*자동운용 10%.*동시 손절위험 최대 1\.5%/);
  const approvalPreviews = {
    KIWOOM: { label: "키움", preview: { blocked: true, quantity: 0, reason: "Sigma 과열" } },
    KIS: { label: "한투", preview: { blocked: false, quantity: 2, currency: "USD", positionValue: 200, projectedPositionRatio: 5, positionLimitRatio: 0.2 } },
  };
  assert.deepEqual(availableApprovalBrokerIds(approvalPreviews, ["KIWOOM", "KIS"]), ["KIS"]);
  assert.deepEqual(availableApprovalBrokerIds({
    KIWOOM: { preview: { blocked: true } }, KIS: { preview: { blocked: true } },
  }, ["KIWOOM", "KIS"]), []);
  assert.match(approvalText({ payload: { ticker: "META" } }, approvalPreviews, ["KIS"]), /`한투만` \/ `안 사`/);
  assert.doesNotMatch(approvalText({ payload: { ticker: "META" } }, approvalPreviews, ["KIS"]), /둘다/);
  assert.match(approvalText({ payload: { ticker: "META" } }, approvalPreviews, []), /승인 가능한 계좌 없음/);

  const changes = await reconcilePendingBrokerOrders({
    tracker: {
      pending: () => [{ orderNo: "1903", market: "NYSE", exchange: "NY", symbol: "SE", side: "BUY", orderQuantity: 63, status: "ACCEPTED", filledQuantity: 0, remainingQuantity: 63 }],
      record: (order) => order,
    },
    overseasClient: { getUsOrderExecutions: async () => [{ orderNo: "1903", symbol: "SE", side: "BUY", orderQuantity: 63, status: "FILLED", filledQuantity: 63, remainingQuantity: 0, fillPrice: 120.95 }] },
  });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].current.status, "FILLED");
  assert.equal(changes[0].previous.status, "ACCEPTED");
  let savedOrder = { historyCheckedAt: "", reconciliationRequired: false, orderNo: "old", requestId: "old", market: "NYSE", exchange: "NY", symbol: "ZETA", side: "SELL", environment: "mock", createdAt: "2026-09-01T19:30:00Z", status: "ACCEPTED", orderQuantity: 30, filledQuantity: 0, remainingQuantity: 30 };
  let historyReads = 0;
  const historyRow = { orderNo: "old", symbol: "ZETA", side: "SELL", date: "20260901", source: "KIS:inquire-ccnl:20260901", orderQuantity: 30, filledQuantity: 0, remainingQuantity: 30, fillPrice: 0 };
  const oldBroker = { id: "KIS", environment: "mock", tracker: { pending: () => [savedOrder], record: o => savedOrder = o }, overseasClient: {
    getUsOrderExecutions: async () => { throw Error("old order must use dated history"); },
    getUsHistoricalExecutions: async ({ date }) => { assert.equal(date, "20260901", "US execution history uses exchange date, not next-day Korean date"); historyReads++; return [historyRow]; },
    getUsOpenOrders: async () => [],
  } };
  await reconcilePendingBrokerOrders(oldBroker);
  assert.equal(savedOrder.status, "ACCEPTED");
  assert.equal(savedOrder.reconciliationRequired, true);
  assert.equal((savedOrder as any).orderCheck.reasonCode, "HISTORY_ONLY_REQUIRES_REVIEW");
  assert.equal((savedOrder as any).openOrderEvidence.matchingOrderNumbers, 0, "absence is evidence, not guessed expiry");
  await reconcilePendingBrokerOrders(oldBroker);
  assert.equal(historyReads, 1, "historical query must be throttled");
  savedOrder.historyCheckedAt = "2000-01-01T00:00:00Z";
  (savedOrder as any).orderCheck.lastAttemptAt = savedOrder.historyCheckedAt;
  Object.assign(historyRow, { filledQuantity: 30, remainingQuantity: 0, fillPrice: 31 });
  const restored = await reconcilePendingBrokerOrders(oldBroker);
  assert.equal(restored[0].current.status, "FILLED");
  assert.equal(savedOrder.reconciliationRequired, false);
  assert.equal((savedOrder as any).orderCheck.reasonCode, "TERMINAL_CONFIRMED");
  const isolated = [
    { ...savedOrder, orderNo: "failed", status: "ACCEPTED", orderCheck: null, historyCheckedAt: "", filledQuantity: 0, remainingQuantity: 30 },
    { ...savedOrder, orderNo: "resolved", status: "ACCEPTED", orderCheck: null, historyCheckedAt: "", filledQuantity: 0, remainingQuantity: 30 },
  ];
  const separated = await reconcilePendingBrokerOrders({ ...oldBroker,
    tracker: { pending: () => isolated, record: o => { Object.assign(isolated.find(x => x.orderNo === o.orderNo), o); return o; } },
    overseasClient: { getUsHistoricalExecutions: async () => {
      if (!(isolated[0] as any).orderCheck) throw Error("first order query failed");
      return [{ ...historyRow, orderNo: "resolved" }];
    } },
  });
  assert.equal((separated as any).failures.length, 1);
  assert.equal((isolated[0] as any).orderCheck.reasonCode, "QUERY_FAILED");
  assert.equal(isolated[0].status, "ACCEPTED");
  assert.equal(isolated[1].status, "FILLED");
  const datedPending = { ...savedOrder, orderNo: "dated", status: "ACCEPTED", orderCheck: null, historyCheckedAt: "", filledQuantity: 0, remainingQuantity: 30 };
  let datedSaved: any;
  await reconcilePendingBrokerOrders({ id: "KIWOOM", environment: "mock",
    tracker: { pending: () => [datedPending], record: o => datedSaved = o },
    overseasClient: {
      getUsHistoricalExecutions: async () => [{ ...historyRow, orderNo: "dated", filledQuantity: 0, remainingQuantity: 30, fillPrice: 0 }],
      getUsOpenOrders: async scope => {
        assert.equal(scope.date, "20260901", "past orders must not query only today's open orders");
        assert.equal(scope.symbol, "ZETA");
        return [{ orderNo: "dated", symbol: "ZETA", side: "SELL", remainingQuantity: 30 }];
      },
    },
  });
  assert.equal(datedSaved.status, "ACCEPTED");
  assert.equal(datedSaved.reconciliationRequired, true);
  assert.equal(datedSaved.openOrderEvidence.scope, "ORDER_DATE");
  assert.equal(datedSaved.openOrderEvidence.queryDate, "20260901");
  assert.equal(datedSaved.orderCheck.reasonCode, "DATED_OPEN_ORDER_REQUIRES_REVIEW");
  const { lifecycleBrokerState } = require("../src/executor/signal-lifecycle");
  const datedState = lifecycleBrokerState({ record: { requestId: datedSaved.requestId }, progress: { KIWOOM: {} } },
    { id: "KIWOOM", tracker: { list: () => [datedSaved] } }, {});
  assert.match(datedState.reason, /주문일 미체결 원장/);
  assert.doesNotMatch(datedState.reason, /현재 미체결에는 없/);
  const deadlineRecord = { ...heldSell, executionDeadline: Date.now() + 60000, requestId: "verification-deadline" };
  const verification = store.putDeferred("KIS", deadlineRecord, 5 * 86400000, { kind: "VERIFY" });
  assert.equal(verification.expiresAt, deadlineRecord.executionDeadline);
  console.log("account-executor test OK");
})().catch((error) => { console.error(error); process.exitCode = 1; });
