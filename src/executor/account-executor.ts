"use strict";

const fs = require("node:fs");
const { MODE_REASON, executionMode: parseExecutionMode, parseManagementCommand, planEntry, manualRecordBlock, prepareManualPlan } = require("./manual-exit-plans");
const { prepareIndicatorUpdate, observeDailyStop } = require("./indicator-management");
const { manualOnly } = require("../trading/position-ownership");
const { higherTimeframeContext, entryReferencePrice } = require("../signals/nested-webhook");
const { DAILY, selectiveStrategy, selectiveConfig, selectiveBroker, selectiveSessionOpen, selectiveWindow, rthBarClose, selectivePrice, selectiveSetupReason, selectivePreview, compareCandidates, markSelectiveLoss } = require("../trading/selective-strategy");
const { signalMarket } = require("../signals/signal-market");
const { createHash } = require("node:crypto");
const { Client, GatewayIntentBits } = require("discord.js");
const { syncAccountPortfolio, strategyComparison, formatStrategyComparisonMessage } = require("./account-portfolio");
const { writeAccountHealth, healthReasons, accountPolicyDescription, historicalMockReview } = require("./account-health");
const { allocatedBuy, allocationRisk, chooseAccount, capAllocatedPreview, symbolKey } = require("./entry-allocation");
const { evidenceFile, readEvidence, writeEvidence, collectBrokerEvidence, applyEvidence, validateStatement, reconciliationPlan, koreanDate, refreshAccountEquity, equityAccountRef, equityScopes } = require("./account-evidence");
const { equityPerformance, importCashFlows } = require("./equity-performance");
const { brokerStop, brokerExit, protectionReadiness, currentProtection, currentTargets, ensureProtection, releaseTargets, releaseProtection, protectionReport } = require("./broker-protection");
const { observeManagedTrail, managedExitRecord, managedStopPrice, managedStopQuote, dailyProtectionCoverage } = require("./managed-exits");
const { formatLifecycleCard } = require("./signal-lifecycle");
const { calendarNotices } = require("../trading/market-calendar");
const { parseBuyApprovalCommand } = require("./buy-approval");
const { decodeSignalEmbed, transportPayload } = require("../discord/discord-signal-envelope");
const { KiwoomClient, kiwoomCredentials } = require("../brokers/kiwoom-client");
const { KisClient, kisCredentials } = require("../brokers/kis-client");
const { enrichInstrumentNames, formatInstrumentLabel } = require("../research/instrument-names");
const { stockBriefingSyncReady, syncStockBriefingHoldings, syncStockBriefingEquity, syncStockBriefingAccountStatus, syncStockBriefingTax } = require("../integrations/stock-briefing");
const { OrderTracker } = require("../trading/order-tracker");
const { normalizedSymbol, normalizedTimeframe, sameTimeframe, emergencyExit, signalFamily, positionSignalBlock, managedPosition, scopePositionPreview, restoreOrderSignalMetadata, orderTime } = require("../trading/position-ownership");

const { POLICY_VERSION, policyFingerprint, assertLivePolicy, entryTimingSummary } = require("../trading/policy-study");
const {
  SHARED_EXIT_POLICY,
  domesticSession,
  domesticSessionClock,
  isUsMarketClosedError,
  isUsOrderSession,
  isUsOvernightSession,
  nextOrderCheck,
  partialExitStage,
  protectedUsBuyLimit,
  refreshPaperOrder,
  shouldDeferOrder,
  shouldDelayOrder,
  submitPaperOrder,
  trackPaperOrder,
  usSession,
  usSessionClock,
} = require("../trading/paper-order-executor");
const { calculateWebhookPositionPreview, inferPositionProfitable, isDailyTimeframe } = require("../trading/position-sizer");
const { formatBrokerStartup, formatExecutorError, formatOrderStatus, formatTradeJournal, formatUncreatedOrder } = require("../discord/order-discord");

const VERIFICATION_RETRY_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000];
const MARKET_TRANSITION_RETRY_DELAYS_MS = [30_000, 2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];

function verificationDelayMs(attempts) {
  return VERIFICATION_RETRY_DELAYS_MS[Math.min(Math.max(Number(attempts) - 1, 0), VERIFICATION_RETRY_DELAYS_MS.length - 1)];
}

// Failed reads wait within the original signal deadline; they are not order rejections.
async function verifiedAccountQuery(read) {
  try { return await read(); }
  catch (error) {
    const failure: any = error instanceof Error ? error : new Error(String(error));
    failure.accountVerificationFailed = true;
    throw failure;
  }
}

function marketTransitionRetryDelayMs(attempts) {
  return MARKET_TRANSITION_RETRY_DELAYS_MS[Math.min(Math.max(Number(attempts) - 1, 0), MARKET_TRANSITION_RETRY_DELAYS_MS.length - 1)];
}

function orderAttemptKey(record, now = new Date()) {
  const domestic = record?.payload?.exchange === "KRX";
  const clock = domestic ? domesticSessionClock(now) : usSessionClock(now);
  return `${clock.date}:${domestic ? domesticSession(now) : usSession(now)}`;
}

function shouldRetryMarketTransition(record, error, now = new Date(), account = {}) {
  return record?.payload?.exchange !== "KRX"
    && !shouldDelayOrder(record, now, account)
    && shouldDeferOrder(record, error)
    && isUsMarketClosedError(error);
}

function deferredOrderAttemptDue(deferred, attemptKey, now = Date.now()) {
  if (deferred?.orderRetrySessionKey === attemptKey) {
    return deferred.nextAttemptAt === Number.MAX_SAFE_INTEGER
      || Number(deferred.nextAttemptAt || 0) <= now;
  }
  return deferred?.lastAttemptMarketDate !== attemptKey;
}

function requiresExistingPosition(record) {
  return record?.risk?.verdict === "PAPER_ADD"
    || (record?.payload?.action === "SELL" && ["PAPER_EXIT", "PAPER_PARTIAL_EXIT"].includes(record?.risk?.verdict));
}

function skippedNoPosition(record, preview) {
  return requiresExistingPosition(record) && !preview?.blocked && preview?.hasExistingPosition !== true
    ? { status: "SKIPPED_NO_POSITION", reason: "해당 계좌 미보유" }
    : null;
}

function skippedExistingEntry(record, preview) {
  return record?.risk?.verdict === "PAPER_ENTRY" && preview?.hasExistingPosition === true
    ? { status: "SKIPPED_EXISTING_POSITION", reason: "해당 계좌 보유 확인 — 추가 주문 없음" }
    : null;
}

function executionPreview(record, account, calculated) {
  if (calculated || !requiresExistingPosition(record)) return calculated;
  return {
    ...account,
    blocked: false,
    quantity: account.currentPositionQuantity || 0,
  };
}

function shouldConsumeMessage(message, config) {
  return message?.author?.bot === true
    && config.sourceChannelIds.has(message.channelId)
    && config.sourceBotIds.has(message.author.id);
}

function unsupportedMarketResult(record) {
  return signalMarket(record)?.id === "JP" || record.risk?.verdict === "BLOCKED_EXCHANGE"
    ? { status: "SKIPPED_UNSUPPORTED_MARKET", reason: "신호 수신 완료 · 현재 실행기의 주문 미지원 시장 · 증권사 요청·예약·자동 재시도 없음" }
    : null;
}

function reviewPositionChanged(broker, record) {
  if (!record.reviewPositionEntryRequestId) return false;
  const owned = managedPosition(broker.tracker.list(), record.payload, broker.environment);
  return !owned.quantity || owned.entryRequestId !== record.reviewPositionEntryRequestId;
}

// Reuse the durable queue for a new assessment, never as proof of broker rejection.
// Mock only: live retry permissions and approval expiries remain unchanged.
function queueSignalRecheck(receipts, broker, record, now = new Date(), { ownerRequested = false } = {}) {
  const entry = receipts.state.signals[record.requestId];
  const buy = record.payload?.action === "BUY";
  const allowed = buy ? ["PAPER_ENTRY", "PAPER_ADD", "BUY_PENDING_APPROVAL"] : ["PAPER_EXIT", "PAPER_PARTIAL_EXIT"];
  const status = entry?.progress[broker.id]?.status;
  // Explicit local owner review can revisit an unsubmitted policy rejection.
  // Automatic recovery still requires a prior transient failure; neither grants BUY approval.
  const reviewable = ownerRequested
    ? record.validation?.ok === true && ["NO_ACTION", "BLOCKED", "EXPIRED", "DEFER_REQUIRED"].includes(status)
    : ["DEFER_REQUIRED", "EXPIRED"].includes(status)
      && (entry?.progressHistory || []).some(h => h.brokerId === broker.id && h.status === "DEFER_REQUIRED");
  if (broker.environment !== "mock" || !entry || !["BUY", "SELL"].includes(record.payload?.action)
    || !allowed.includes(record.risk?.verdict) || ["APPROVAL", "EXPLICIT"].includes(record.executionDeadlineKind)
    || entry.declined || entry.approvalClosed || receipts.supersededEntry(broker.id, record)
    || receipts.attempt(broker.id, record) || broker.tracker.list().some(o => o.requestId === record.requestId)
    || !reviewable) return null;
  if (Object.values(receipts.state.pending).some((p: any) => p.record.requestId === record.requestId)) return null;
  if (ownerRequested && receipts.state.deferred[`${broker.id}:${record.requestId}`]) return null;
  const restored = structuredClone(record);
  if (!buy || record.risk.verdict === "PAPER_ADD") {
    const owned = managedPosition(broker.tracker.list(), record.payload, broker.environment);
    if (!owned.quantity || !owned.entryRequestId || Date.parse(record.receivedAt) < owned.entryAt
      || reviewPositionChanged(broker, record)) return null;
    restored.reviewPositionEntryRequestId = owned.entryRequestId;
  }
  const laterBuy = Object.values(receipts.state.signals).some((s: any) =>
    symbolKey(s.record.payload) === symbolKey(record.payload) && s.record.payload.action === "BUY"
    && Date.parse(s.record.receivedAt) > Date.parse(record.receivedAt));
  if (buy && laterBuy) return null;
  const scheduleRecord = buy ? { ...record, risk: { ...record.risk, verdict: approvedEntryVerdict(record) } } : record;
  const next = nextOrderCheck(scheduleRecord, now, orderAttemptKey(scheduleRecord, now), broker);
  const received = Date.parse(record.receivedAt);
  if (!Number.isFinite(received) || !Number.isFinite(next)) return null;
  const expiresAt = buy ? Math.min(next + 30 * 60_000, received + 5 * 86400_000) : next + 30 * 60_000;
  if (expiresAt <= next) return null;
  restored.executionDeadline = expiresAt;
  restored.executionDeadlineKind = "REVIEW";
  if (ownerRequested) restored.reviewRequestedAt = now.toISOString();
  const key = `${broker.id}:${record.requestId}`;
  const deferred = { key, brokerId: broker.id, record: restored, kind: "REVIEW", queuedAt: now.getTime(),
    expiresAt, nextAttemptAt: next, lastAttemptMarketDate: "", verificationAttempts: 0,
    orderRetryAttempts: 0, orderRetrySessionKey: "" };
  receipts.state.deferred[key] = deferred;
  // A previous "no eligible account" result is not a reservation. Recompute it at review.
  if (ownerRequested && receipts.state.entryAllocations?.[record.requestId]?.brokerId === "") {
    delete receipts.state.entryAllocations[record.requestId];
  }
  receipts.signal(restored, broker.id, { status: "DEFER_REQUIRED",
    reason: `${buy ? "매수" : "매도"} ${ownerRequested ? "사용자 재검토 요청" : "확인 지연"} · 다음 장 조건 재검토 예약 (주문 접수 아님)` });
  return deferred;
}

class SignalReceiptStore {
  file: string;
  state: any;
  unknownNoticeJobs = new Set<string>();

  constructor(file, defaultAutoTrading = false) {
    this.file = file;
    this.state = file && fs.existsSync(file)
      ? JSON.parse(fs.readFileSync(file, "utf8"))
      : { requestIds: [], messageIds: [], pending: {} };
    this.state.pending ||= {};
    this.state.deferred ||= {};
    this.state.partialExits ||= {};
    this.state.invalidations ||= {};
    this.state.inbox ||= {};
    this.state.attempts ||= {};
    this.state.exits ||= {};
    this.state.signals ||= {};
    this.state.autoTrading ??= defaultAutoTrading;
    for (const deferred of Object.values(this.state.deferred) as any[]) {
      deferred.kind ||= "ORDER";
      deferred.verificationAttempts ||= 0;
      deferred.orderRetryAttempts ||= 0;
      deferred.orderRetrySessionKey ||= "";
      deferred.nextAttemptAt ??= deferred.queuedAt || 0;
    }
    if (this.coalesceDeferredEntries()) this.write();
  }

  claim(requestId, messageId, persist = true) {
    if (!requestId || !messageId || this.state.requestIds.includes(requestId) || this.state.messageIds.includes(messageId)) return false;
    this.state.requestIds.push(requestId);
    this.state.messageIds.push(messageId);
    if (persist) this.write();
    return true;
  }

  receive(record, messageId, maxAgeMs = 30 * 60_000) {
    if (this.state.inbox[record.requestId]) return this.state.inbox[record.requestId];
    if (!this.claim(record.requestId, messageId, false)) return null;
    // claim과 작업 저장은 같은 원자적 파일 교체로 처리합니다.
    this.state.inbox[record.requestId] = { record, completed: [], expiresAt: new Date(record.receivedAt).getTime() + maxAgeMs };
    this.signal(record);
    this.write();
    return this.state.inbox[record.requestId];
  }

  signal(record, brokerId = "", result = null) {
    // ponytail: per-account JSON ledger; archive closed signal cards if file rewrite latency grows.
    const entry = this.state.signals[record.requestId] ||= { record: {
      requestId: record.requestId, receivedAt: record.receivedAt,
      payload: transportPayload(record.payload),
      outcome: { signal: record.outcome?.signal, decision: record.outcome?.decision }, risk: record.risk, policyVersion: record.policyVersion || POLICY_VERSION,
    }, progress: {}, messageId: "" };
    for (const key of ["name", "koreanName", "englishName"]) if (record.payload?.[key]) entry.record.payload[key] = record.payload[key];
    if (brokerId && result) {
      const next = { status: result.status, reason: result.reason || "", reasonCode: result.reasonCode || "",
        filledQuantity: result.filledQuantity ?? null, remainingQuantity: result.remainingQuantity ?? null,
        policyHash: record.policyHash || null, updatedAt: Date.now() };
      const prior = entry.progress[brokerId];
      if (!prior || ["status", "reason", "reasonCode", "policyHash", "filledQuantity", "remainingQuantity"].some(key => prior[key] !== next[key])) {
        (entry.progressHistory ||= []).push({ brokerId, ...next });
      }
      entry.progress[brokerId] = next;
    }
    this.write();
    return entry;
  }

  completeBroker(item, brokerId) {
    if (!item.completed.includes(brokerId)) item.completed.push(brokerId);
    this.write();
  }

  supersededEntry(brokerId, record) {
    const key = `${brokerId}:${record.payload.exchange}:${record.payload.ticker}`;
    const frame = normalizedTimeframe(record.payload.timeframe);
    const exitedAt = Math.max(Number(this.state.exits[`${key}:${frame}:${signalFamily(record)}`] || 0),
      Number(this.state.exits[`${key}:ALL`] || 0),
      ...(signalFamily(record) === "LEGACY" ? [Number(this.state.exits[`${key}:${frame}`] || 0), Number(this.state.exits[key] || 0)] : []));
    return record.payload.action === "BUY" && exitedAt >= new Date(record.receivedAt).getTime();
  }

  rememberExit(brokerId, record) {
    if (record.payload.action !== "SELL" || !["PAPER_EXIT", "PAPER_PARTIAL_EXIT"].includes(record.risk?.verdict)) return;
    const key = `${brokerId}:${record.payload.exchange}:${record.payload.ticker}:${emergencyExit(record) ? "ALL" : `${normalizedTimeframe(record.payload.timeframe)}:${signalFamily(record)}`}`;
    this.state.exits[key] = Math.max(this.state.exits[key] || 0, new Date(record.receivedAt).getTime());
    for (const deferred of this.listDeferred()) {
      if (deferred.brokerId === brokerId && this.supersededEntry(brokerId, deferred.record)) {
        this.signal(deferred.record, brokerId, { status: "CANCELLED", reason: "이후 청산 신호로 진입 예약 취소" });
        delete this.state.deferred[deferred.key];
      }
    }
    for (const pending of Object.values(this.state.pending) as any[]) {
      if (!this.supersededEntry(brokerId, pending.record)) continue;
      this.signal(pending.record, brokerId, { status: "CANCELLED", reason: "이후 청산 신호로 승인 대기 취소" });
      pending.brokerIds = (pending.brokerIds || []).filter(id => id !== brokerId);
      if (!pending.brokerIds.length) delete this.state.pending[pending.key];
    }
    this.write();
  }

  attempt(brokerId, record, status = "", error = null) {
    const key = `${brokerId}:${record.requestId}`;
    if (status) {
      const previous = this.state.attempts[key] || {};
      this.state.attempts[key] = { ...previous, status, market: record.payload.exchange, symbol: record.payload.ticker,
        ...(status === "SUBMITTING" ? { submittedAt: new Date().toISOString(), side: record.payload.action, firstError: undefined, failedAt: undefined } : {}),
        ...(error && !previous.firstError ? { firstError: String(error.message || error).slice(0, 1000), failedAt: new Date().toISOString() } : {}) };
      this.write();
    }
    return this.state.attempts[key];
  }

  async notifyUnknownOnce(key, sendNotice) {
    const notices = this.state.unknownOrderNotices ||= {};
    if (notices[key] || this.unknownNoticeJobs.has(key)) return false;
    this.unknownNoticeJobs.add(key);
    try {
      const message = await sendNotice();
      notices[key] = { at: new Date().toISOString(), messageId: message?.id || null };
      this.write();
      return true;
    } finally { this.unknownNoticeJobs.delete(key); }
  }

  putPending(record, messageId, ttlMs, brokerIds) {
    const existing: any = Object.values(this.state.pending).find((item: any) => item.record.requestId === record.requestId);
    const key = existing?.key || record.requestId;
    this.state.pending[key] = { key, record, messageId, brokerIds, createdAt: Date.now(), expiresAt: Date.now() + ttlMs };
    this.write();
    return this.state.pending[key];
  }

  findPending({ ticker = "", messageId = "", now = Date.now() } = {}) {
    const rows: any[] = (Object.values(this.state.pending) as any[])
      .filter((item) => item.expiresAt > now)
      .filter((item) => !ticker || item.record.payload.ticker === ticker)
      .filter((item) => !messageId || item.messageId === messageId)
      .sort((a, b) => b.createdAt - a.createdAt);
    return rows.length === 1 ? rows[0] : null;
  }

  removePending(key) {
    delete this.state.pending[key];
    this.write();
  }

  putInvalidation(brokerId, record, entryPrice, now = Date.now()) {
    const key = `${brokerId}:${record.payload.exchange}:${record.payload.ticker}:${normalizedTimeframe(record.payload.timeframe)}`;
    this.state.invalidations[key] = {
      key, brokerId, record, entryPrice,
      guardRequestId: `entry-invalidation-${brokerId}-${record.requestId}`,
      createdAt: now, expiresAt: now + 30 * 60_000,
    };
    this.write();
    return this.state.invalidations[key];
  }

  listInvalidations() {
    return Object.values(this.state.invalidations) as any[];
  }

  removeInvalidation(key) {
    delete this.state.invalidations[key];
    this.write();
  }

  clearInvalidations(record, brokerId = null) {
    let removed = 0;
    for (const key of Object.keys(this.state.invalidations)) {
      const pending = this.state.invalidations[key];
      if (brokerId && pending.brokerId !== brokerId) continue;
      if (pending.record.strategyId === DAILY && record.outcome?.signal?.signalCode === "ENTRY_CONFIRMED"
        && pending.record.payload.bar_time !== record.payload.bar_time) continue;
      if (pending.record?.payload?.exchange !== record.payload.exchange || pending.record?.payload?.ticker !== record.payload.ticker) continue;
      if (!emergencyExit(record) && !sameTimeframe(pending.record?.payload?.timeframe, record.payload.timeframe)) continue;
      if (!emergencyExit(record) && signalFamily(pending.record) !== signalFamily(record)) continue;
      delete this.state.invalidations[key];
      removed += 1;
    }
    if (removed) this.write();
    return removed;
  }

  putDeferred(brokerId, record, ttlMs, { kind = "ORDER", now = Date.now() } = {}) {
    const same = this.state.deferred[`${brokerId}:${record.requestId}`];
    if (same) return same;
    const existing = kind === "ORDER" ? this.findDeferredEntry(brokerId, record) : null;
    if (existing) return existing;
    const key = `${brokerId}:${record.requestId}`;
    this.state.deferred[key] = {
      key, brokerId, record, kind, queuedAt: now,
      expiresAt: record.strategyId === DAILY && record.payload.action === "BUY" && Number.isFinite(record.executionDeadline)
        ? record.executionDeadline : Number.isFinite(record.executionDeadline) ? Math.min(now + ttlMs, record.executionDeadline) : now + ttlMs,
      lastAttemptMarketDate: "", verificationAttempts: 0,
      orderRetryAttempts: 0, orderRetrySessionKey: "", nextAttemptAt: now,
    };
    this.write();
    return this.state.deferred[key];
  }

  listDeferred() {
    return Object.values(this.state.deferred) as any[];
  }

  deferredEntryKey(brokerId, record) {
    if (record?.risk?.verdict !== "PAPER_ENTRY") return "";
    return [brokerId, record.payload?.exchange, record.payload?.ticker]
      .map((value) => String(value || "").toUpperCase()).join(":");
  }

  findDeferredEntry(brokerId, record) {
    const entryKey = this.deferredEntryKey(brokerId, record);
    return entryKey ? this.listDeferred().find((item) => item.kind === "ORDER"
      && this.deferredEntryKey(item.brokerId, item.record) === entryKey) : null;
  }

  coalesceDeferredEntries() {
    const seen = new Set();
    let removed = 0;
    for (const deferred of this.listDeferred().sort((a, b) => Number(a.queuedAt || 0) - Number(b.queuedAt || 0))) {
      const entryKey = this.deferredEntryKey(deferred.brokerId, deferred.record);
      if (!entryKey || deferred.kind !== "ORDER") continue;
      if (!seen.has(entryKey)) {
        seen.add(entryKey);
        continue;
      }
      delete this.state.deferred[deferred.key];
      removed += 1;
    }
    return removed;
  }

  markDeferredAttempt(key, marketDate) {
    const deferred = this.state.deferred[key];
    if (!deferred) return;
    if (deferred.orderRetrySessionKey && deferred.orderRetrySessionKey !== marketDate) {
      deferred.orderRetryAttempts = 0;
      deferred.orderRetrySessionKey = "";
      deferred.nextAttemptAt = Date.now();
    }
    deferred.lastAttemptMarketDate = marketDate;
    this.write();
  }

  markDeferredFailure(key, error) {
    if (!this.state.deferred[key]) return;
    this.state.deferred[key].lastError = String(error?.message || error);
    this.state.deferred[key].lastFailedAt = new Date().toISOString();
    this.write();
  }

  markVerificationFailure(key, error, now = Date.now()) {
    const deferred = this.state.deferred[key];
    if (!deferred) return null;
    deferred.kind = "VERIFY";
    deferred.verificationAttempts = Number(deferred.verificationAttempts || 0) + 1;
    deferred.nextAttemptAt = now + verificationDelayMs(deferred.verificationAttempts);
    deferred.lastError = String(error?.message || error);
    deferred.lastFailedAt = new Date(now).toISOString();
    this.write();
    return deferred;
  }

  markMarketTransitionFailure(key, attemptKey, error, now = Date.now()) {
    const deferred = this.state.deferred[key];
    if (!deferred) return null;
    if (deferred.orderRetrySessionKey !== attemptKey) deferred.orderRetryAttempts = 0;
    deferred.kind = "ORDER";
    deferred.orderRetrySessionKey = attemptKey;
    deferred.orderRetryAttempts = Number(deferred.orderRetryAttempts || 0) + 1;
    deferred.lastAttemptMarketDate = attemptKey;
    const delay = marketTransitionRetryDelayMs(deferred.orderRetryAttempts);
    deferred.nextAttemptAt = delay === null ? Number.MAX_SAFE_INTEGER : now + delay;
    deferred.lastError = String(error?.message || error);
    deferred.lastFailedAt = new Date(now).toISOString();
    this.write();
    return deferred;
  }

  markDeferredOrder(key, marketDate = "") {
    const deferred = this.state.deferred[key];
    if (!deferred) return;
    deferred.kind = "ORDER";
    deferred.lastAttemptMarketDate = marketDate;
    deferred.orderRetryAttempts = 0;
    deferred.orderRetrySessionKey = "";
    deferred.nextAttemptAt = Date.now();
    this.write();
  }

  removeDeferred(key) {
    delete this.state.deferred[key];
    this.write();
  }

  partialExitKey(brokerId, market, symbol, stage) {
    return [brokerId, market, symbol, stage].map((value) => String(value || "").toUpperCase()).join(":");
  }

  partialExitBlocked(brokerId, record) {
    const stage = partialExitStage(record);
    if (!stage) return false;
    return Boolean(this.state.partialExits[this.partialExitKey(brokerId, record.payload.exchange, record.payload.ticker, stage)]);
  }

  reservePartialExit(brokerId, order) {
    if (!order.partialExitStage) return;
    const key = this.partialExitKey(brokerId, order.market, order.symbol, order.partialExitStage);
    this.state.partialExits[key] = { status: "PENDING", orderNo: order.orderNo };
    if (selectiveStrategy(order.strategyId) && order.partialExitStage === "TP2" && order.orderStyle !== "BROKER_TP") {
      this.state.partialExits[this.partialExitKey(brokerId, order.market, order.symbol, "TP1")] ||= { status: "SUPERSEDED_BY_TP2", orderNo: order.orderNo };
    }
    this.write();
  }

  reconcileTradeStage(brokerId, order) {
    if (order.fullExit && order.status === "FILLED" && Number(order.filledQuantity) >= Number(order.preTradeManagedQuantity ?? order.preTradePositionQuantity ?? order.filledQuantity)) {
      this.resetPartialExits(brokerId, order.market, order.symbol);
      return;
    }
    if (!order.partialExitStage) return;
    const key = this.partialExitKey(brokerId, order.market, order.symbol, order.partialExitStage);
    if (Number(order.filledQuantity || 0) > 0) this.state.partialExits[key] = { status: "EXECUTED", orderNo: order.orderNo };
    else if (["CANCELLED", "REJECTED", "EXPIRED"].includes(order.status)) {
      // An old cancelled target must not erase a replacement order's reservation.
      if (this.state.partialExits[key]?.orderNo === order.orderNo) delete this.state.partialExits[key];
      const firstKey = this.partialExitKey(brokerId, order.market, order.symbol, "TP1");
      const first = this.state.partialExits[firstKey];
      if (selectiveStrategy(order.strategyId) && order.partialExitStage === "TP2" && first?.status === "SUPERSEDED_BY_TP2" && first.orderNo === order.orderNo) delete this.state.partialExits[firstKey];
    }
    else return;
    this.write();
  }

  resetPartialExits(brokerId, market, symbol) {
    const prefix = this.partialExitKey(brokerId, market, symbol, "");
    for (const key of Object.keys(this.state.partialExits)) {
      if (key.startsWith(prefix)) delete this.state.partialExits[key];
    }
    this.write();
  }

  migratePartialExitStages(broker) {
    // Re-key only proven old trend trims; never relabel an ambiguous historical TP.
    for (const order of broker.tracker.list()) {
      if (selectiveStrategy(order.strategyId) && order.partialExitPolicy === SHARED_EXIT_POLICY) continue;
      if (!["EXIT_PARTIAL_1", "EXIT_PARTIAL_2"].includes(order.signalCode) || !/^TP[12]$/.test(order.partialExitStage)) continue;
      const stage = order.signalCode === "EXIT_PARTIAL_1" ? "TREND_TRIM1" : "TREND_TRIM2";
      const key = this.partialExitKey(broker.id, order.market, order.symbol, order.partialExitStage);
      const saved = this.state.partialExits[key];
      if (saved?.orderNo === order.orderNo) {
        this.state.partialExits[this.partialExitKey(broker.id, order.market, order.symbol, stage)] = saved;
        delete this.state.partialExits[key];
        this.write();
      }
      broker.tracker.record({ ...order, partialExitStage: stage });
    }
  }

  autoTrading() {
    return this.state.autoTrading === true;
  }

  setAutoTrading(enabled) {
    this.state.autoTrading = enabled;
    this.write();
  }

  buysPaused() { return this.state.buysPaused === true; }

  setBuysPaused(paused) {
    this.state.buysPaused = paused;
    this.write();
  }

  write() {
    if (!this.file) return;
    const temporary = `${this.file}.tmp`;
    const fd = fs.openSync(temporary, "w", 0o600);
    try { fs.writeFileSync(fd, `${JSON.stringify(this.state, null, 2)}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, this.file);
    const directory = fs.openSync(require("node:path").dirname(this.file), "r");
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  }
}

function enabledBrokerIds(env = process.env) {
  const enabled = env.ACCOUNT_EXECUTOR_ENABLED === "true" || env.KIS_CONSUMER_ENABLED === "true";
  if (!enabled) return [];
  return [env.EXECUTOR_KIWOOM_ENABLED === "true" ? "KIWOOM" : "", env.EXECUTOR_KIS_ENABLED !== "false" ? "KIS" : ""].filter(Boolean);
}

function brokerEnvironments(brokerIds, env = process.env) {
  const environments = Object.fromEntries(brokerIds.map((id) => [id, env[`${id}_ENV`] || "mock"]));
  if (Object.values(environments).some((environment) => !["mock", "live"].includes(environment))) throw new Error("계좌 환경은 mock 또는 live여야 합니다.");
  if (Object.values(environments).includes("live") && env.ACCOUNT_LIVE_TRADING !== "true" && env.ACCOUNT_READ_ONLY !== "true") throw new Error("실계좌는 ACCOUNT_LIVE_TRADING=true 또는 ACCOUNT_READ_ONLY=true가 필요합니다.");
  return environments;
}

function readOnlySignalAllowed(record, readOnly) {
  return !readOnly || record.payload?.paper_order_test === true;
}

function accountPortfolioSyncMinutes(env = process.env) {
  const minutes = Number(env.ACCOUNT_PORTFOLIO_SYNC_MINUTES || 1440);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error("ACCOUNT_PORTFOLIO_SYNC_MINUTES는 1~1440 범위여야 합니다.");
  return minutes;
}

function accountRiskPolicy(env = process.env) {
  const autoCapitalRatio = Number(env.ACCOUNT_AUTO_CAP_RATIO || 0.10);
  const maxOpenRiskRatio = Number(env.ACCOUNT_MAX_OPEN_RISK_RATIO || 0.015);
  if (!Number.isFinite(autoCapitalRatio) || autoCapitalRatio <= 0 || autoCapitalRatio > 1) {
    throw new Error("ACCOUNT_AUTO_CAP_RATIO는 0 초과 1 이하여야 합니다.");
  }
  if (!Number.isFinite(maxOpenRiskRatio) || maxOpenRiskRatio <= 0 || maxOpenRiskRatio > 1) {
    throw new Error("ACCOUNT_MAX_OPEN_RISK_RATIO는 0 초과 1 이하여야 합니다.");
  }
  return { autoCapitalRatio, maxOpenRiskRatio };
}

function discordMessagePayload(message) {
  if (Array.isArray(message.embeds)) return { embeds: message.embeds };
  return message.embed ? { embeds: [message.embed] } : { content: message.text || String(message) };
}

function orderNeedsResultReport(order) {
  if (order.executorReportable !== true || (order.status === "ACCEPTED" && !brokerExit(order))) return false;
  return order.executionReportedStatus !== order.status
    || (order.status === "PARTIALLY_FILLED" && order.executionReportedFilledQuantity !== order.filledQuantity)
    || (order.status === "FILLED" && order.journalReportedStatus !== order.status);
}

function orderNeedsPortfolioSync(order) {
  return ["FILLED", "PARTIALLY_FILLED", "CANCELLED"].includes(order.status)
    && Number(order.filledQuantity || 0) > Number(order.portfolioSyncedFilledQuantity || 0);
}

function errorReportDue(previousAt, now = Date.now(), cooldownMs = 30 * 60_000) {
  return !Number.isFinite(previousAt) || now - previousAt >= cooldownMs;
}

function orderStatusUnknown(error) {
  return error?.orderStatusUnknown === true;
}

function liveAutoBuyEligible(record) {
  const payload = record?.payload || {};
  const higher = higherTimeframeContext(payload);
  return payload.action === "BUY"
    && normalizedTimeframe(payload.timeframe) === "240"
    && ["A", "S"].includes(payload.conviction)
    && higher.trend === "BULL"
    && higher.aligned === true
    && higher.above200 === true;
}

function approvedEntryVerdict(record) {
  return record?.outcome?.decision === "ADD_CANDIDATE" ? "PAPER_ADD" : "PAPER_ENTRY";
}

function invalidationExitReason(pending, currentPrice, now = Date.now()) {
  if (Number.isFinite(currentPrice) && currentPrice <= pending.entryPrice * 0.97) return "진입가 대비 3% 이상 하락";
  if (now >= pending.expiresAt) return pending.record.strategyId === DAILY ? "일봉 마감 후 30분까지 진입 확정 미수신" : "진입 무효 확인 30분 초과";
  return "";
}

function momentumExitRecommendation(account, payload) {
  const profitRate = account.positionProfitRate;
  if (!account.hasExistingPosition || account.currentPositionQuantity < 1) return null;
  let label;
  let range;
  if (Number.isFinite(payload.momentum_tp) && payload.price >= payload.momentum_tp) {
    label = "목표가 도달";
    range = [0.4, 0.5];
  } else if (Number.isFinite(profitRate) && profitRate > 0) {
    label = "수익 중";
    range = [0.2, 0.3];
  } else if (Number.isFinite(profitRate) && profitRate < 0) {
    label = "손실 중";
    range = [0.3, 0.5];
  } else if (Number.isFinite(profitRate)) {
    label = "본전";
    range = [0.1, 0.2];
  } else {
    return { label: "수익률 확인 불가", range: null, ratio: null, quantity: 0, profitRate: null };
  }
  const trend = higherTimeframeContext(payload).trend;
  const ratio = trend === "BULL" ? range[0]
    : trend === "BEAR" ? range[1] : (range[0] + range[1]) / 2;
  return { label, range, ratio, quantity: Math.floor(account.currentPositionQuantity * ratio), profitRate };
}

function buyApprovalRequiredForBroker(broker, record, autoTrading) {
  if (!autoTrading) return true;
  if (selectiveBroker(broker)) return false; // All selective buys pass the same hard gate, including manually approved buys.
  if (broker.environment === "live" && isDailyTimeframe(record?.payload?.timeframe)) return true;
  return broker.environment === "live" && !liveAutoBuyEligible(record);
}

function accountCommand(content, executorName = "") {
  const text = String(content || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (["!account", "!account help", "!계좌", "!계좌 도움말"].includes(text)) return "HELP";
  if (["!account status", "!계좌 상태", "주문 실행기 상태 보여줘", "주문 실행기 상태 확인"].includes(text)) return "STATUS";
  if (["!account orders", "!계좌 주문"].includes(text)) return "ORDERS";
  if (["!account performance", "!계좌 성과", "계좌 전략 성과 보여줘"].includes(text)) return "PERFORMANCE";
  if (["!account reconcile", "!계좌 대조"].includes(text)) return "RECONCILE";
  if (["!account import", "!계좌 증빙반영"].includes(text)) return "IMPORT_EVIDENCE";
  if (["!account protection", "!계좌 보호"].includes(text)) return "PROTECTION";
  const bangAuto = text.match(/^!(?:account|계좌)\s+(?:auto|자동매매)\s+(on|off|status|켜|꺼|상태)$/);
  const buyMode = text.match(/^!(?:account|계좌)\s+(?:buy|매수)\s+(pause|resume|status|중지|재개|상태)$/)
    || text.match(/^매수\s+(일시정지|중지|재개|상태)$/);
  if (buyMode) return ["pause", "중지", "일시정지"].includes(buyMode[1]) ? "BUY_PAUSE"
    : ["resume", "재개"].includes(buyMode[1]) ? "BUY_RESUME" : "BUY_STATUS";
  if (bangAuto) {
    if (["on", "켜"].includes(bangAuto[1])) return "AUTO_ON";
    if (["off", "꺼"].includes(bangAuto[1])) return "AUTO_OFF";
    return "AUTO_STATUS";
  }

  const compact = text.replace(/\s+/g, "");
  const auto = compact.match(/^(.+?)?자동매매(켜|켜줘|시작|시작해|꺼|꺼줘|중지|중지해|상태)(?:보여줘|알려줘|확인)?$/);
  if (auto) {
    const requestedName = auto[1] || "";
    const ownName = String(executorName || "").toLowerCase().replace(/\s+/g, "").replace(/계좌$/, "");
    if (requestedName && !["내", "현재"].includes(requestedName) && ownName && requestedName !== ownName) return "";
    if (["켜", "켜줘", "시작", "시작해"].includes(auto[2])) return "AUTO_ON";
    if (["꺼", "꺼줘", "중지", "중지해"].includes(auto[2])) return "AUTO_OFF";
    return "AUTO_STATUS";
  }
  const match = compact.match(/^(.+?)?계좌(명령어|도움말|상태|최근주문|주문내역)(?:보여줘|알려줘|확인)?$/);
  if (!match) return "";
  const requestedName = match[1] || "";
  const ownName = String(executorName || "").toLowerCase().replace(/\s+/g, "").replace(/계좌$/, "");
  if (requestedName && !["내", "현재"].includes(requestedName) && ownName && requestedName !== ownName) return "";
  if (["명령어", "도움말"].includes(match[2])) return "HELP";
  if (match[2] === "상태") return "STATUS";
  if (["최근주문", "주문내역"].includes(match[2])) return "ORDERS";
  return "";
}

function accountNumber(value) {
  const match = String(value || "").match(/^(\d{8})(?:-(\d{2}))?$/);
  if (!match) throw new Error("KIS_ACCOUNT_NO는 12345678-01 형식이어야 합니다.");
  return { accountNo: match[1], productCode: match[2] || process.env.KIS_ACCOUNT_PRODUCT_CODE || "01" };
}

function signalExchange(exchange) {
  const value = String(exchange || "").toUpperCase();
  if (["KRX", "KOSPI", "KOSDAQ"].includes(value)) return "KRX";
  if (["NASDAQ", "NASD", "ND"].includes(value)) return "ND";
  if (["NYSE", "NY"].includes(value)) return "NY";
  if (["AMEX", "ARCA", "NYSEARCA", "NA", "BATS"].includes(value)) return "NA";
  throw new Error(`지원하지 않는 거래소: ${exchange || "없음"}`);
}

function accountSymbol(symbol) {
  return normalizedSymbol(symbol);
}

function trackedPortfolio(orders, domesticHoldings, usHoldings, usdExchangeRate = 1) {
  const positions = new Map();
  const marketOf = (market) => String(market || "").toUpperCase() === "KRX" ? "KRX" : "US";
  const keyOf = (market, symbol) => `${marketOf(market)}:${accountSymbol(symbol)}`;
  const ordered = [...orders].sort((a, b) => orderTime(a) - orderTime(b));
  for (const order of ordered) {
    const key = keyOf(order.market, order.symbol);
    if (order.entryType && Number(order.filledQuantity || 0) > 0 && !positions.has(key)) {
      const owned = managedPosition(orders, { exchange: order.market, ticker: order.symbol }, order.environment || "mock");
      if (owned.quantity) positions.set(key, { ...owned, market: marketOf(order.market), symbol: accountSymbol(order.symbol) });
    }
  }

  let deployedKrw = 0;
  let openRiskKrw = 0;
  let hasUsExposure = false;
  for (const position of positions.values()) {
    const holdings = position.market === "KRX" ? domesticHoldings : usHoldings;
    const held = holdings.filter((holding) => accountSymbol(holding.code) === position.symbol);
    const accountQuantity = held.reduce((sum, holding) => sum + Number(holding.quantity || 0), 0);
    const quantity = Math.min(accountQuantity, position.quantity);
    const evaluation = accountQuantity > 0 ? held.reduce((sum, holding) => sum + Number(holding.evaluationAmount || 0), 0) * quantity / accountQuantity : 0;
    if (quantity <= 0 || evaluation <= 0) continue;
    const purchaseAmount = held.reduce((sum, holding) => sum + Number(holding.purchaseAmount || 0), 0);
    const purchasePrice = position.averagePrice || (purchaseAmount > 0 ? purchaseAmount / accountQuantity
      : held.reduce((sum, holding) => sum + Number(holding.purchasePrice || 0) * Number(holding.quantity || 0), 0) / accountQuantity);
    const fx = position.market === "KRX" ? 1 : usdExchangeRate;
    if (position.market === "US") hasUsExposure = true;
    deployedKrw += evaluation * fx;
    openRiskKrw += (position.stopPrice > 0 && purchasePrice > position.stopPrice
      ? quantity * (purchasePrice - position.stopPrice) : evaluation) * fx;
  }

  for (const order of ordered.filter((item) => item.entryType && PENDING_ORDER_STATUSES.has(item.status))) {
    const orderQuantity = Number(order.orderQuantity || 0);
    const remainingRatio = orderQuantity > 0 ? Math.max(0, Number(order.remainingQuantity || 0)) / orderQuantity : 1;
    const fx = marketOf(order.market) === "KRX" ? 1 : usdExchangeRate;
    const remainingInvestment = Number(order.plannedInvestment || 0) * remainingRatio;
    const plannedRisk = Number(order.plannedRisk);
    if (marketOf(order.market) === "US" && remainingRatio > 0) hasUsExposure = true;
    deployedKrw += remainingInvestment * fx;
    openRiskKrw += (Number.isFinite(plannedRisk) && plannedRisk > 0 ? plannedRisk * remainingRatio : remainingInvestment) * fx;
  }
  return { deployedKrw, openRiskKrw, hasUsExposure };
}

async function accountContext(clients, record, maxOpenPositions, options: any = {}) {
  const domesticClient = clients.domesticClient || clients;
  const overseasClient = clients.overseasClient || clients;
  const market = signalExchange(record.payload.exchange);
  const positionOnly = options.positionOnly === true;
  const domestic = positionOnly && market !== "KRX"
    ? { holdings: [], estimatedAssets: 0, totalEvaluation: 0 }
    : await domesticClient.getDomesticBalance();
  const usBalances = positionOnly
    ? market === "KRX" ? [] : [await overseasClient.getUsBalance({ exchange: market })]
    : overseasClient.getUsBalances
      ? await overseasClient.getUsBalances()
      : [await overseasClient.getUsBalance()];
  const usHoldings = [...new Map(usBalances.flatMap((balance) => balance.holdings).map((holding) => [holding.code, holding])).values()];
  const holdings = market === "KRX" ? domestic.holdings : usHoldings;
  const current = holdings.filter((holding) => accountSymbol(holding.code) === accountSymbol(record.payload.ticker));
  const cashResult = positionOnly
    ? { orderableAmount: 0, usd: 0, usdExchangeRate: 0 }
    : market === "KRX"
      ? await domesticClient.getDomesticCash({ symbol: record.payload.ticker, price: record.payload.price })
      : await overseasClient.getUsCash({ exchange: market, symbol: record.payload.ticker, price: record.payload.price });
  const cash = market === "KRX" ? cashResult.orderableAmount : cashResult.usd;
  const evaluation = holdings.reduce((sum, holding) => sum + holding.evaluationAmount, 0);
  const policy = positionOnly ? null : options.riskPolicy || null;
  const orders = policy ? options.orders || [] : [];
  const previewPortfolio = policy ? trackedPortfolio(orders, domestic.holdings, usHoldings, 1) : null;
  let usdExchangeRate = Number(cashResult.usdExchangeRate || 0);
  if (policy && (market !== "KRX" || previewPortfolio.hasUsExposure) && usdExchangeRate <= 0) {
    usdExchangeRate = Number(await overseasClient.getUsdExchangeRate());
  }
  if (policy && (market !== "KRX" || previewPortfolio.hasUsExposure) && usdExchangeRate <= 0) throw new Error("USD 환율을 확인할 수 없어 신규매수를 차단합니다.");
  const portfolio = policy ? trackedPortfolio(orders, domestic.holdings, usHoldings, usdExchangeRate || 1) : { deployedKrw: 0, openRiskKrw: 0 };
  const domesticEquity = Number(domestic.estimatedAssets || domestic.totalEvaluation || 0);
  const currencyFactor = market === "KRX" ? 1 : usdExchangeRate || 1;
  const totalAccountEquityKrw = policy ? (domesticEquity > 0 ? domesticEquity : (cash + evaluation) * currencyFactor) : null;
  const totalAccountEquity = policy ? totalAccountEquityKrw / currencyFactor
    : market === "KRX" ? domesticEquity : cash + evaluation;
  const autoCapital = policy ? totalAccountEquity * policy.autoCapitalRatio : null;
  const equity = autoCapital || totalAccountEquity;
  const availableCash = policy
    ? Math.min(cash, Math.max(0, (totalAccountEquityKrw * policy.autoCapitalRatio - portfolio.deployedKrw) / currencyFactor))
    : cash;
  const currentPositionValue = current.reduce((sum, holding) => sum + holding.evaluationAmount, 0);
  const currentPositionQuantity = current.reduce((sum, holding) => sum + holding.quantity, 0);
  const purchaseAmount = current.reduce((sum, holding) => sum + (Number(holding.purchaseAmount) || 0), 0);
  const profitLoss = current.reduce((sum, holding) => sum + (Number(holding.profitLoss) || 0), 0);
  const weightedPurchasePrice = current.reduce(
    (sum, holding) => sum + (Number(holding.purchasePrice) || 0) * holding.quantity, 0,
  );
  const ledger = options.orders || [];
  const recordedPositions = new Map(ledger.map(o => [symbolKey({ exchange: o.market, ticker: o.symbol }), { exchange: o.market, ticker: o.symbol }]));
  // ponytail: per-symbol ledger scans; index only if retained history makes previews slow.
  const recordedHoldingKeys = [...recordedPositions].filter(([, payload]) =>
    managedPosition(ledger, payload, clients.environment || "mock").quantity > 0).map(([key]) => key);
  return {
    usdExchangeRate,
    equity, availableCash, currency: market === "KRX" ? "KRW" : "USD",
    totalAccountEquity, autoCapital, autoCapitalRatio: policy?.autoCapitalRatio,
    currentOpenRisk: policy ? portfolio.openRiskKrw / currencyFactor : null,
    maxOpenRisk: policy ? autoCapital * policy.maxOpenRiskRatio : null,
    maxOpenRiskRatio: policy?.maxOpenRiskRatio,
    // A submitted buy occupies a slot before the balance endpoint reflects its fill.
    // Partial fills and additional buys of a held symbol must not count twice.
    openPositions: new Set([
      ...domestic.holdings.filter(h => h.quantity > 0).map(h => `KRX:${accountSymbol(h.code)}`),
      ...usHoldings.filter((h: any) => h.quantity > 0).map((h: any) => `US:${accountSymbol(h.code)}`),
      ...recordedHoldingKeys, // Fill reporting may precede the broker's balance update.
      ...(options.orders || []).filter(o => o.side === "BUY"
        && ["ACCEPTED", "PARTIALLY_FILLED", "CANCEL_REQUESTED", "UNKNOWN"].includes(o.status))
        .map(o => symbolKey({ exchange: o.market, ticker: o.symbol })),
    ]).size,
    maxOpenPositions,
    currentPositionValue,
    accountPositionRatio: totalAccountEquity > 0 ? currentPositionValue / totalAccountEquity * 100 : 0,
    currentPositionQuantity,
    hasExistingPosition: current.length > 0,
    positionProfitable: inferPositionProfitable(current, null, record.payload.price),
    averageEntryPrice: purchaseAmount > 0 && currentPositionQuantity > 0
      ? purchaseAmount / currentPositionQuantity
      : weightedPurchasePrice > 0 && currentPositionQuantity > 0 ? weightedPurchasePrice / currentPositionQuantity : null,
    positionProfitRate: purchaseAmount > 0 ? profitLoss / purchaseAmount * 100
      : current.find((holding) => Number.isFinite(holding.profitRate))?.profitRate ?? null,
    currentHoldings: current,
    domesticHoldings: domestic.holdings,
    usHoldings,
  };
}

function enforceOwnAccountRules(record, account, preview) {
  if (!["PAPER_ENTRY", "PAPER_ADD"].includes(record.risk?.verdict)) return preview;
  if (record.risk.verdict === "PAPER_ENTRY" && account.hasExistingPosition) {
    return { ...preview, blocked: true, quantity: 0, reason: "해당 계좌에 이미 보유 중 — 중복 진입 차단" };
  }
  if (record.risk.verdict === "PAPER_ADD" && (!account.hasExistingPosition || account.positionProfitable !== true)) {
    return { ...preview, blocked: true, quantity: 0, reason: "해당 계좌에 수익 중인 기존 포지션이 없어 추가매수 차단" };
  }
  return preview;
}

function enforceOpenRiskLimit(preview) {
  if (!preview || preview.blocked) return preview;
  if (preview.capitalOnly || ![preview.currentOpenRisk, preview.stopLossAmount, preview.maxOpenRisk].every(Number.isFinite)) {
    return { ...preview, blocked: true, quantity: 0, reason: "실계좌 손절위험을 확인할 수 없어 신규매수 차단" };
  }
  if (preview.currentOpenRisk + preview.stopLossAmount <= preview.maxOpenRisk) return preview;
  return { ...preview, blocked: true, quantity: 0, reason: `동시 손절위험 ${(preview.maxOpenRiskRatio * 100).toFixed(1)}% 한도 초과` };
}

const PYRAMID_RATIOS = [0.5, 0.25];
const PENDING_ORDER_STATUSES = new Set(["ACCEPTED", "CANCEL_REQUESTED", "PARTIALLY_FILLED", "UNKNOWN"]);

function pendingSymbolOrder(orders, record) {
  const market = String(record?.payload?.exchange || "").toUpperCase();
  const symbol = accountSymbol(record?.payload?.ticker);
  return orders.find((order) => PENDING_ORDER_STATUSES.has(order.status)
    && !(brokerExit(order) && order.status === "ACCEPTED" && !order.cancelSubmitted)
    && String(order.market || "").toUpperCase() === market
    && accountSymbol(order.symbol) === symbol) || null;
}

function pyramidPlan(orders, record) {
  const market = String(record.payload?.exchange || "").toUpperCase();
  const symbol = accountSymbol(record.payload?.ticker);
  let initialEntryQuantity = 0;
  let completedAdds = 0;
  let initialEntryPending = false;

  let remainingOwned = 0;
  for (const order of [...orders].sort((a, b) => orderTime(a) - orderTime(b))) {
    if (String(order.market || "").toUpperCase() !== market
        || accountSymbol(order.symbol) !== symbol) continue;
    const filledQuantity = Number(order.filledQuantity || 0);
    if (order.side === "SELL" || order.fullExit) remainingOwned = Math.max(0, remainingOwned - filledQuantity);
    if (order.fullExit && remainingOwned === 0 && filledQuantity > 0) {
      initialEntryQuantity = 0;
      completedAdds = 0;
      initialEntryPending = false;
    } else if (order.entryType === "PAPER_ENTRY" && filledQuantity > 0) {
      remainingOwned += filledQuantity;
      initialEntryQuantity = filledQuantity;
      completedAdds = 0;
      initialEntryPending = PENDING_ORDER_STATUSES.has(order.status);
    } else if (initialEntryQuantity > 0 && order.entryType === "PAPER_ADD") {
      remainingOwned += filledQuantity;
      if (PENDING_ORDER_STATUSES.has(order.status)) {
        return { blocked: true, reason: "이전 피라미딩 추가매수 체결 확인 중" };
      }
      if (filledQuantity > 0) completedAdds += 1;
    }
  }

  if (initialEntryQuantity < 1) return { blocked: true, reason: "최초 진입 체결수량 기록 없음 — 피라미딩 차단" };
  if (initialEntryPending) return { blocked: true, reason: "최초 진입 주문 체결 완료 확인 중 — 피라미딩 차단" };
  if (completedAdds >= PYRAMID_RATIOS.length) return { blocked: true, reason: "피라미딩 2차까지 실행 완료" };
  const ratio = PYRAMID_RATIOS[completedAdds];
  const quantity = Math.floor(initialEntryQuantity * ratio);
  if (quantity < 1) return { blocked: true, reason: `최초 진입 ${initialEntryQuantity}주의 피라미딩 ${completedAdds + 1}차 수량이 1주 미만` };
  return { blocked: false, stage: completedAdds + 1, ratio, quantity, initialEntryQuantity };
}

function applyPyramidSizing(record, preview, orders) {
  if (record.risk?.verdict !== "PAPER_ADD" || preview?.blocked) return preview;
  const plan = pyramidPlan(orders, record);
  if (plan.blocked) return { ...preview, blocked: true, quantity: 0, reason: plan.reason };
  const quantity = Math.min(preview.quantity, plan.quantity);
  if (!Number.isInteger(quantity) || quantity < 1) return { ...preview, blocked: true, quantity: 0, reason: "피라미딩 주문수량이 1주 미만" };
  const positionValue = quantity * record.payload.price;
  const projectedPositionValue = preview.currentPositionValue + positionValue;
  return {
    ...preview,
    quantity,
    positionValue,
    projectedPositionValue,
    projectedPositionRatio: projectedPositionValue / preview.equity * 100,
    ...(preview.capitalOnly ? { stopLossAmount: null }
      : Number.isFinite(preview.entryPrice) && Number.isFinite(preview.stopPrice)
        ? { stopLossAmount: quantity * (preview.entryPrice - preview.stopPrice) }
        : Number.isFinite(preview.stopLossAmount) ? { stopLossAmount: preview.stopLossAmount } : {}),
    pyramidStage: plan.stage,
    pyramidRatio: plan.ratio,
    initialEntryQuantity: plan.initialEntryQuantity,
  };
}

async function reconcilePendingBrokerOrders(broker) {
  const changes = [];
  const failures = [];
  Object.defineProperty(changes, "failures", { value: failures });
  for (const previous of broker.tracker.pending()) {
    if (brokerExit(previous)) continue; // Native SL/TP has stricter identity/price verification.
    let current;
    try {
      const zone = previous.market === "KRX" ? "Asia/Seoul" : "America/New_York";
      const date = koreanDate(previous.createdAt, zone);
      if (date && date < koreanDate(new Date(), zone)
        && Date.now() - Date.parse(previous.orderCheck?.lastAttemptAt || previous.historyCheckedAt || "") < 300000) continue;
      if (previous.status !== "UNKNOWN" && previous.market !== "KRX" && date
        && date < koreanDate(new Date(), "America/New_York")
        && broker.overseasClient.getUsHistoricalExecutions) {
        const rows = await broker.overseasClient.getUsHistoricalExecutions({ date, symbol: previous.symbol, exchange: previous.exchange });
        const plan = reconciliationPlan([previous], rows, broker.environment);
        const at = new Date().toISOString();
        let openOrderEvidence = null;
        if (!plan.updates.length && broker.overseasClient.getUsOpenOrders) {
          const open = await broker.overseasClient.getUsOpenOrders({ exchange: previous.exchange, symbol: previous.symbol,
            ...(broker.id === "KIWOOM" ? { date } : {}) });
          if (!Array.isArray(open) || open.some(o => !o.orderNo || !o.symbol
            || !["BUY", "SELL"].includes(o.side) || !Number.isInteger(o.remainingQuantity) || o.remainingQuantity < 0)) {
            throw new Error("현재 미체결 목록 형식 오류");
          }
          // A collision/missing identity is unresolved, not permission to cancel or expire.
          const matches = open.filter(o => String(o.orderNo).replace(/^0+/, "") === String(previous.orderNo).replace(/^0+/, ""));
          openOrderEvidence = { capturedAt: at, matchingOrderNumbers: matches.length,
            queryDate: broker.id === "KIWOOM" ? date : null,
            scope: broker.id === "KIWOOM" ? "ORDER_DATE" : "CURRENT",
            reasonCode: matches.length ? (broker.id === "KIWOOM" ? "DATED_OPEN_ORDER_REQUIRES_REVIEW" : "OPEN_ORDER_REQUIRES_REVIEW") : "HISTORY_ONLY_REQUIRES_REVIEW" };
        }
        const orderCheck = { lastAttemptAt: at, lastSuccessAt: at,
          reasonCode: plan.updates.length === 1 ? "TERMINAL_CONFIRMED" : openOrderEvidence?.reasonCode || (rows.length ? "HISTORY_UNRESOLVED" : "NOT_FOUND") };
        current = broker.tracker.record(plan.updates.length === 1 ? { ...plan.updates[0], reconciliationRequired: !["FILLED", "CANCELLED", "REJECTED", "EXPIRED"].includes(plan.updates[0].status), historyCheckedAt: at, orderCheck }
          : { ...previous, historyCheckedAt: at, reconciliationRequired: true, orderCheck, openOrderEvidence });
        // An empty current-day list or an old "accepted" row does not prove expiry.
        // Keep the original order blocking a duplicate until final broker evidence arrives.
      } else current = await refreshPaperOrder(previous, broker);
    } catch (error) {
      broker.tracker.record({ ...previous, reconciliationRequired: true, orderCheck: {
        lastAttemptAt: new Date().toISOString(), lastSuccessAt: previous.orderCheck?.lastSuccessAt || null, reasonCode: "QUERY_FAILED" } });
      failures.push({ symbol: previous.symbol, error });
      continue;
    }
    if (["status", "filledQuantity", "remainingQuantity", "fillPrice"].some((key) => current[key] !== previous[key])) {
      changes.push({ previous, current });
    }
  }
  return changes;
}

async function holdingLines(account) {
  const rows = await enrichInstrumentNames([
    ...account.domesticHoldings.map((item) => ({ ...item, exchange: "KRX", ticker: item.code })),
    ...account.usHoldings.map((item) => ({ ...item, exchange: item.exchange, ticker: item.code })),
  ]);
  return rows.length
    ? rows.map((item) => `${formatInstrumentLabel(item)} · ${item.quantity}주`).join("\n")
    : "보유 종목 없음";
}

function approvalText(record, previews, brokerIds = Object.keys(previews)) {
  const lines = Object.values(previews).map(({ label, preview }) => preview.blocked
    ? `**${label}**: 불가 · ${preview.reason}`
    : `**${label}**: ${preview.quantity}주 · 예상 ${preview.currency === "KRW" ? `${Math.round(preview.positionValue).toLocaleString("ko-KR")}원` : `$${preview.positionValue.toLocaleString("en-US", { maximumFractionDigits: 2 })}`} · 주문 후 ${Number.isFinite(preview.autoCapital) ? "자동운용금" : "계좌"} 비중 ${preview.projectedPositionRatio.toFixed(2)}% / 최대 ${preview.positionLimitRatio * 100}%${preview.pyramidStage ? ` · 피라미딩 ${preview.pyramidStage}차(최초 ${preview.initialEntryQuantity}주의 ${preview.pyramidRatio * 100}%)` : ""}`);
  const commands = brokerIds.length === 2
    ? "`사줘`·`둘다` / `키움만` / `한투만` / `안 사`"
    : brokerIds.length === 1
      ? `${brokerIds[0] === "KIWOOM" ? "`키움만`" : "`한투만`"} / \`안 사\``
      : "승인 가능한 계좌 없음";
  return [
    "⏳ **BUY 승인 대기**",
    `**종목**: ${formatInstrumentLabel(record.payload)}`,
    ...(Object.values(previews).some(({ preview }) => preview.capitalOnly)
      ? ["⚠️ **PEG 손절가 없음** · 위험금액 계산 불가 · 종목 최대 10% 한도"] : []),
    ...Object.values(previews).filter(({ preview }) => Number.isFinite(preview.autoCapital)).map(({ label, preview }) =>
      `**${label} 실계좌 안전한도**: 계좌 총액 ${preview.currency === "KRW" ? `${Math.round(preview.totalAccountEquity).toLocaleString("ko-KR")}원` : `$${preview.totalAccountEquity.toLocaleString("en-US", { maximumFractionDigits: 2 })}`} · 자동운용 ${(preview.autoCapitalRatio * 100).toFixed(0)}% · 동시 손절위험 최대 ${(preview.maxOpenRiskRatio * 100).toFixed(1)}%`),
    ...lines,
    commands,
  ].join("\n");
}

function approvalCard(record, previews, brokerIds, ttlMs) {
  const text = approvalText(record, previews, brokerIds);
  const [, ...description] = text.split("\n");
  return {
    text,
    embed: {
      color: 0xFEE75C,
      title: "⏳ BUY 승인 대기",
      description: description.join("\n"),
      footer: { text: `${Math.round(ttlMs / 60_000)}분 안에 승인 · 승인 전 주문 생성 안 됨` },
      ...(record.receivedAt ? { timestamp: record.receivedAt } : {}),
    },
  };
}

function availableApprovalBrokerIds(previews, brokerIds = Object.keys(previews)) {
  return brokerIds.filter((brokerId) => previews[brokerId] && previews[brokerId].preview?.blocked !== true);
}

async function start() {
  require("../../scripts/account-credentials.cjs").loadAccountCredentials();
  const brokerIds = enabledBrokerIds();
  if (!brokerIds.length) throw new Error("ACCOUNT_EXECUTOR_ENABLED=true와 사용할 증권사 설정이 필요합니다.");
  const readOnly = process.env.ACCOUNT_READ_ONLY === "true";
  const strategy = selectiveConfig();
  const environments = brokerEnvironments(brokerIds);
  const mockDaily = strategy?.id === DAILY && brokerIds.every(id => environments[id] === "mock");
  if (strategy && !mockDaily && (brokerIds.length !== 1 || brokerIds[0] !== "KIWOOM" || process.env.KIWOOM_ENV !== "live")) throw Error("선별 전략은 별도 키움 실계좌 또는 일봉 모의계좌 전용입니다.");
  if (strategy && !mockDaily && (!process.env.ACCOUNT_SIGNAL_RECEIPT_FILE || !process.env.KIWOOM_ORDER_STATE_FILE || process.env.ACCOUNT_BROKER_PROTECTION !== "true")) throw Error("별도 실계좌 장부·STOP 설정 필요");
  if (mockDaily && process.env.ACCOUNT_ENTRY_ALLOCATION === "single") throw Error("일봉 모의계좌는 증권사별 독립 평가를 위해 mirror 배정을 사용하세요.");
  const approvedHash = policyFingerprint();
  assertLivePolicy(environments, readOnly, approvedHash);
  console.log(`정책 지문: ${approvedHash} · 주문 없는 후보 비교와 분리`);
  const { sourceChannelIds, sourceBotIds } = require("./manual-exit-plans").signalSubscriptions();
  const executorName = process.env.ACCOUNT_EXECUTOR_NAME || "기본 사용자";
  const accountLabel = executorName.endsWith("계좌") ? executorName : `${executorName} 계좌`;
  const receipts = new SignalReceiptStore(
    process.env.ACCOUNT_SIGNAL_RECEIPT_FILE || process.env.KIS_SIGNAL_RECEIPT_FILE || "account-signal-receipts.json",
    process.env.ACCOUNT_AUTO_TRADING === "true",
  );
  const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent] });
  const trusted = { sourceChannelIds, sourceBotIds };
  const targetGuildId = process.env.ACCOUNT_TARGET_GUILD_ID || process.env.KIS_TARGET_GUILD_ID;
  const channels = {
    order: process.env.ACCOUNT_ORDER_CHANNEL || process.env.KIS_ORDER_CHANNEL,
    execution: process.env.ACCOUNT_EXECUTION_CHANNEL || process.env.KIS_EXECUTION_CHANNEL,
    journal: process.env.ACCOUNT_JOURNAL_CHANNEL || process.env.KIS_JOURNAL_CHANNEL,
    portfolio: process.env.ACCOUNT_PORTFOLIO_CHANNEL || process.env.KIS_PORTFOLIO_CHANNEL,
    system: process.env.ACCOUNT_SYSTEM_CHANNEL || process.env.KIS_SYSTEM_CHANNEL,
  };
  const maxAgeMs = Number(process.env.ACCOUNT_SIGNAL_MAX_AGE_MINUTES || process.env.KIS_SIGNAL_MAX_AGE_MINUTES || 30) * 60_000;
  const maxOpenPositions = Number(process.env.MAX_OPEN_POSITIONS || 5);
  const riskPolicy = Object.values(environments).includes("live") ? accountRiskPolicy() : null;
  const ownerId = process.env.EXECUTOR_OWNER_ID || process.env.DISCORD_OWNER_ID;
  if (!ownerId) throw new Error("EXECUTOR_OWNER_ID 또는 DISCORD_OWNER_ID가 필요합니다.");
  const approvalTtlMs = Number(process.env.BUY_APPROVAL_TTL_MINUTES || 30) * 60_000;
  const deferredTtlMs = 5 * 24 * 60 * 60_000;
  const portfolioSyncMinutes = accountPortfolioSyncMinutes();
  const brokers = [];
  const errorReports = new Map();
  if (brokerIds.includes("KIWOOM")) {
    const domesticCredentials = kiwoomCredentials(environments.KIWOOM, "domestic");
    const overseasCredentials = kiwoomCredentials(environments.KIWOOM, "overseas");
    brokers.push({
      id: "KIWOOM", label: "키움", environment: environments.KIWOOM,
      overnightSellEnabled: environments.KIWOOM === "live" && process.env.KIWOOM_OVERNIGHT_SELL_ENABLED === "true",
      strategy,
      protectionEnabled: environments.KIWOOM === "live" && process.env.ACCOUNT_BROKER_PROTECTION === "true",
      domesticClient: new KiwoomClient({ ...domesticCredentials, environment: environments.KIWOOM, timeoutMs: Number(process.env.KIWOOM_TIMEOUT_MS || (environments.KIWOOM === "mock" ? 10_000 : 5_000)) }),
      overseasClient: new KiwoomClient({ ...overseasCredentials, environment: environments.KIWOOM, timeoutMs: Number(process.env.KIWOOM_TIMEOUT_MS || (environments.KIWOOM === "mock" ? 10_000 : 5_000)) }),
      tracker: new OrderTracker(process.env.KIWOOM_ORDER_STATE_FILE || "kiwoom-orders.json"),
    });
  }
  if (brokerIds.includes("KIS")) {
    const credentials = kisCredentials(environments.KIS);
    const account = accountNumber(credentials.accountNo);
    const kis = new KisClient({
      appKey: credentials.appKey,
      appSecret: credentials.appSecret,
      ...account,
      environment: environments.KIS,
      timeoutMs: Number(process.env.KIS_TIMEOUT_MS || (environments.KIS === "mock" ? 15_000 : 5_000)),
    });
    brokers.push({ id: "KIS", label: "한투", environment: environments.KIS,
      afterMarketExtended: process.env.KIS_LIVE_AFTER_MARKET_EXTENDED === "true",
      domesticClient: kis, overseasClient: kis, tracker: new OrderTracker(process.env.KIS_ORDER_STATE_FILE || "kis-orders.json") });
  }
  const quoteEnv = process.env.ACCOUNT_QUOTE_ENV_FILE
    ? require("node:util").parseEnv(fs.readFileSync(process.env.ACCOUNT_QUOTE_ENV_FILE, "utf8")) : process.env;
  const dailyReader = client => request => request.exchange === "KRX" ? client.getDomesticDailyClose(request) : client.getUsDailyClose(request);
  for (const broker of brokers) if (broker.id === "KIS") broker.dailyCloseSource = dailyReader(broker.overseasClient);
  if ((strategy?.id === DAILY || process.env.ACCOUNT_EXECUTION_MODE === "manual-exits") && quoteEnv.KIS_LIVE_APP_KEY && quoteEnv.KIS_LIVE_APP_SECRET && quoteEnv.KIS_LIVE_ACCOUNT_NO) {
    const quoteClient = new KisClient({ ...kisCredentials("live", quoteEnv), environment: "live", timeoutMs: 5000, rateLimitWaitMs: 1000 });
    // Expose only a read function. The owning broker still owns every order/cancel.
    for (const broker of brokers) {
      broker.stopQuoteSource = request => quoteClient.getUsOrderBook(request);
      broker.dailyCloseSource = dailyReader(quoteClient);
    }
    if (mockDaily) for (const broker of brokers) {
      // Only replace the read method. All order/balance/cancel clients remain mock.
      broker.overseasClient.getUsOrderBook = request => quoteClient.getUsOrderBook(request);
    }
  }
  if (mockDaily) {
    if (!quoteEnv.KIS_LIVE_APP_KEY || !quoteEnv.KIS_LIVE_APP_SECRET || !quoteEnv.KIS_LIVE_ACCOUNT_NO) throw Error("일봉 모의 비교용 실시간 읽기 전용 호가 연결 필요");
    for (const broker of brokers) broker.strategy = { ...strategy, environment: "mock", id: DAILY };
  }
  const runtime = createAccountRuntime({ brokers, receipts, client, readOnly, sourceChannelIds, trusted, targetGuildId, channels,
    maxAgeMs, maxOpenPositions, riskPolicy, ownerId, approvalTtlMs, deferredTtlMs, portfolioSyncMinutes,
    executorName, accountLabel, errorReports, executionMode: parseExecutionMode(process.env.ACCOUNT_EXECUTION_MODE) });
  // Restore only exact request/action/instrument matches after environment validation; never guess a legacy entry timeframe.
  const eventFile = process.env.WEBHOOK_LOG_FILE || "webhook-events.jsonl";
  if (!readOnly && fs.existsSync(eventFile)) {
    const records = fs.readFileSync(eventFile, "utf8").split(/\r?\n/).filter(Boolean).flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
    for (const broker of brokers) for (const order of restoreOrderSignalMetadata(broker.tracker.list(), records)) broker.tracker.record(order);
  }
  return runtime.listen();
}

function createAccountRuntime({ brokers, receipts, client, readOnly = false, sourceChannelIds = new Set(), trusted,
  targetGuildId, channels, maxAgeMs = 30 * 60_000, maxOpenPositions = 5, riskPolicy = null, ownerId,
  approvalTtlMs = 30 * 60_000, deferredTtlMs = 5 * 24 * 60 * 60_000, portfolioSyncMinutes = 1440,
  executorName = "계좌", accountLabel = "계좌", errorReports = new Map(), trackingOptions = {}, enrichNames = enrichInstrumentNames,
  entryAllocation = process.env.ACCOUNT_ENTRY_ALLOCATION === "single", executionMode = "signals" }: any) {
  parseExecutionMode(executionMode);
  const manualExits = executionMode === "manual-exits";
  const modeBlock = (broker, record) => manualRecordBlock(broker, record, executionMode);
  for (const broker of brokers) broker.executionMode = executionMode;
  receipts.state.environments ||= {};
  for (const broker of brokers) {
    if (readOnly) continue;
    if (broker.tracker.list().some((order) => (order.environment || "mock") !== broker.environment)) {
      throw new Error(`${broker.label} 주문 상태 파일에 다른 계좌 환경의 기록이 있습니다. 모의·실계좌 파일을 분리하세요.`);
    }
    const previous = receipts.state.environments[broker.id]
      || (receipts.state.requestIds.length || receipts.listDeferred().length || Object.keys(receipts.state.pending).length ? "mock" : broker.environment);
    if (previous !== broker.environment) throw new Error(`${broker.label} 모의·실계좌 수신/예약 상태 파일을 분리하세요.`);
    receipts.state.environments[broker.id] = broker.environment;
    receipts.migratePartialExitStages(broker);
  }
  if (!readOnly) receipts.write();
  const executionPolicyHash = policyFingerprint();
  if (!readOnly && !receipts.state.studyBaselineHash) {
    receipts.state.studyBaselineHash = executionPolicyHash;
    receipts.write(); // Freeze the comparison baseline only, never the order executor.
  }
  const allocated = (broker, record) => entryAllocation && broker.environment === "mock" && !readOnly && allocatedBuy(record);
  // ponytail: serialize owner BUYs through submission; split the lock by market only if latency becomes material.
  let buyQueue = Promise.resolve(), allocationQueue = Promise.resolve();
  function serialBuy(task) {
    const job = buyQueue.then(task);
    buyQueue = job.catch(() => {});
    return job;
  }
  const brokerQueues = new Map();
  const submitting = new Set();
  const executingExits = new Set();
  const brokerCompletedAt = new Map(brokers.map(broker => [broker.id, Date.now()]));
  const scheduled = new Map();
  const stopMonitorOutages = new Map();
  function brokerWork(broker, task, key = "") {
    const jobKey = `${broker.id}:${key}`;
    if (key && scheduled.has(jobKey)) return scheduled.get(jobKey);
    const job = (brokerQueues.get(broker.id) || Promise.resolve()).then(task);
    const settled = job.catch(error => reportError(`${broker.label} 작업 처리 실패`, error)).finally(() => {
      if (key) scheduled.delete(jobKey);
      brokerCompletedAt.set(broker.id, Date.now());
      workerAt = Math.min(...brokerCompletedAt.values() as Iterable<number>);
    });
    brokerQueues.set(broker.id, settled);
    if (key) scheduled.set(jobKey, settled);
    return settled;
  }
  let portfolioJob = null;
  let equitySyncJob = null;
  function requestEquitySync() {
    if (readOnly || !receipts.file) return;
    if (!equitySyncJob) equitySyncJob = (async () => {
      const file = evidenceFile(receipts.file);
      await Promise.all(brokers.map(broker => brokerWork(broker, async () => {
        let collected;
        try { collected = await refreshAccountEquity(broker, file); }
        catch (error) { await reportEquityStatus(broker, error); return; }
        if (collected) await reportEquityStatus(broker);
      }, "equity")));
      // Local evidence and outage recovery must not depend on optional website linking.
      if (!process.env.STOCK_BRIEFING_TOKEN) return;
      const statusJob = (async () => { try {
        await syncStockBriefingAccountStatus(readEvidence(file));
        await reportDataStatus("briefing-account-status", "Stock-Briefing 수집 진단 동기화");
      } catch (error) {
        await reportDataStatus("briefing-account-status", "Stock-Briefing 수집 진단 동기화", error);
      } })().catch(() => console.error("수집 진단 알림 저장/전송 실패 · 자산 이력 동기화와 별개"));
      try {
        const synced = await syncStockBriefingEquity(readEvidence(file), {
          checkpoint: receipts.state.briefingEquitySync ||= {}, saveCheckpoint: () => receipts.write(),
        });
        if (synced.sent) console.log(`Stock-Briefing 계좌 자산 동기화: ${synced.series}계좌 범위 · ${synced.synced}일별 관측`);
        if (synced.sent || synced.skipped) await reportDataStatus("briefing-equity-sync", "Stock-Briefing 계좌 자산 동기화");
      } finally { await statusJob; }
    })().catch(error => reportDataStatus("briefing-equity-sync", "Stock-Briefing 계좌 자산 동기화", error))
      .catch(error => console.error("자산 동기화 상태 알림 저장/전송 실패:", error.message))
      .finally(() => { equitySyncJob = null; });
    return equitySyncJob;
  }
  async function reconcileEvidence(broker) {
    if (readOnly || !receipts.file || !broker.overseasClient.getUsHistoricalExecutions) return null;
    const report = await collectBrokerEvidence(broker);
    const changed = applyEvidence(broker, report, evidenceFile(receipts.file));
    if (report.equityError) await reportEquityStatus(broker, new Error(report.equityError));
    else if (report.equity.length) await reportEquityStatus(broker);
    if (changed) void requestPortfolioSync();
    return { broker: broker.id, changed, discrepancies: report.remainingDiscrepancies.length,
      historyErrors: report.historyErrors, transactionError: report.transactionError, equityError: report.equityError };
  }
  function latestOrder(broker, order) {
    return broker.tracker.list().find(item => order.storageKey ? item.storageKey === order.storageKey
      : item.orderNo === order.orderNo && item.requestId === order.requestId) || order;
  }
  let portfolioAgain = false;
  function requestPortfolioSync() {
    if (readOnly || receipts.state.portfolioRetry?.nextAttemptAt > Date.now()) return portfolioJob;
    portfolioAgain = true;
    if (!portfolioJob) portfolioJob = (async () => {
      while (portfolioAgain) {
        portfolioAgain = false;
        // Only acknowledge the fills included when this snapshot started, never a newer in-flight fill.
        const fills = brokers.flatMap(broker => broker.tracker.list().filter(orderNeedsPortfolioSync)
          .map(order => ({ broker, order, filledQuantity: order.filledQuantity })));
        try {
          const result = await syncPortfolio();
          for (const { broker, order, filledQuantity } of fills) {
            if (!result.succeededBrokerIds.has(broker.id)) continue;
            const current = latestOrder(broker, order);
            if (current) broker.tracker.record({ ...current, portfolioSyncedFilledQuantity: filledQuantity });
          }
          if (result.failures.length) throw new Error("일부 계좌 포트폴리오 조회 미완료");
          delete receipts.state.portfolioRetry;
          receipts.write();
          await reportDataStatus("portfolio-sync", "포트폴리오 갱신");
        } catch (error) {
          const attempts = (receipts.state.portfolioRetry?.attempts || 0) + 1;
          receipts.state.portfolioRetry = { attempts, nextAttemptAt: Date.now() + verificationDelayMs(attempts) };
          receipts.write();
          portfolioAgain = false;
          await reportDataStatus("portfolio-sync", "포트폴리오 갱신", error)
            .catch(reportError => console.error("포트폴리오 장애 알림 재확인 필요:", reportError.message));
        }
      }
    })().finally(() => { portfolioJob = null; });
    return portfolioJob;
  }
  let workerAt = Date.now();
  let initialized = false;
  let reportJob = null;
  let reportsAgain = false;
  function requestOrderReports() {
    reportsAgain = true;
    if (!reportJob) reportJob = (async () => {
      while (reportsAgain) {
        reportsAgain = false;
        for (const broker of brokers) for (const order of broker.tracker.list().filter(orderNeedsResultReport)) {
          try {
            const enriched = order.filledQuantity > 0 ? await withPortfolioMetrics(broker, order).catch(() => order) : order;
            await reportOrderResult(broker, enriched);
          } catch (error) { await reportError(`${broker.label} 체결 기록 전송 재시도 대기`, error); }
        }
      }
    })().finally(() => { reportJob = null; });
    return reportJob;
  }
  let cardJob = null;
  let cardsAgain = false;
  function refreshLifecycleCards() {
    cardsAgain = true;
    if (!cardJob) cardJob = (async () => {
      while (cardsAgain) {
        cardsAgain = false;
        const snapshots = brokers.map(broker => {
          const orders = broker.tracker.list();
          return { ...broker, submitting, tracker: { list: () => orders } };
        });
        for (const entry of Object.values(receipts.state.signals) as any[]) {
          const payload = formatLifecycleCard(entry, snapshots, receipts);
          const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
          if (entry.rendered === digest) continue;
          try {
            const channel = await targetChannel(channels.order);
            let message;
            if (entry.messageId) {
              try { message = await channel.messages.fetch(entry.messageId); }
              catch (error) { if (error.code !== 10008) throw error; } // recreate only a confirmed deleted message
            }
            const sent = message ? await message.edit(payload) : await channel.send(payload);
            entry.messageId = sent.id;
            entry.rendered = digest;
            for (const pending of Object.values(receipts.state.pending) as any[]) {
              if (pending.record.requestId === entry.record.requestId) pending.messageId = sent.id;
            }
            for (const broker of brokers) {
              const order = broker.tracker.list().find(order => order.requestId === entry.record.requestId);
              if (order && order.statusMessageId !== sent.id) broker.tracker.record({ ...order, statusMessageId: sent.id });
            }
            receipts.write();
          } catch (error) { await reportError("주문 진행 카드 갱신 재시도 대기", error, entry.record); }
        }
      }
    })().finally(() => { cardJob = null; });
    return cardJob;
  }

  function progress(broker, record, result) {
    if (!record.requestId || record.payload?.paper_order_test) return;
    receipts.signal({ ...record, policyHash: executionPolicyHash }, broker.id, result);
    void refreshLifecycleCards();
  }

  async function targetChannel(configured) {
    const guild = await client.guilds.fetch(targetGuildId);
    const available = await guild.channels.fetch();
    const matches = available.has(configured) ? [available.get(configured)]
      : [...available.values()].filter((item: any) => item?.name === configured);
    const channel = matches.length === 1 ? matches[0] : null;
    if (!channel?.isTextBased()) throw new Error(`Discord 기록 채널을 찾을 수 없습니다: ${configured || "미설정"}`);
    return channel;
  }

  async function acceptsOwnerMessage(message, allowedChannels) {
    if (message.author?.bot || message.author?.id !== ownerId || !targetGuildId || message.guildId !== targetGuildId) return false;
    for (const configured of allowedChannels.filter(Boolean)) {
      if (message.channelId === configured) return true;
      if (message.channel?.name === configured && message.channelId === (await targetChannel(configured)).id) return true;
    }
    return false;
  }

  async function send(channelName, message) {
    const channel = await targetChannel(channelName);
    return channel.send(discordMessagePayload(message));
  }

  const brokerAccountLabel = (broker) => `${broker.label} ${broker.environment === "live" ? "실계좌" : "모의계좌"}`;
  function strategyState(broker) {
    if (broker.environment !== "mock") return receipts.state.selective ||= {};
    receipts.state.mockDaily ||= {};
    return receipts.state.mockDaily[broker.id] ||= {};
  }
  function legacyMockExit(broker, record) {
    if (broker.environment !== "mock" || broker.strategy?.id !== DAILY || record.payload.action !== "SELL") return false;
    const owned = managedPosition(broker.tracker.list(), record.payload, "mock");
    return owned.quantity > 0 && broker.tracker.list().find(o => o.requestId === owned.entryRequestId)?.strategyId !== DAILY;
  }
  function strategyWindow(broker, record) {
    // A closing daily exit must survive until the next mock executable session.
    return selectiveWindow(broker.environment === "mock" && broker.strategy?.id === DAILY && record.payload.action === "SELL"
      ? { ...record, payload: { ...record.payload, action: "BUY" } } : record);
  }
  const accountSummary = () => brokers.map(brokerAccountLabel).join(" + ");

  async function reportEquityStatus(broker, error = null) {
    return reportDataStatus(`${broker.id}:${broker.environment}`, `${brokerAccountLabel(broker)} 자산 그래프 조회`, error);
  }

  async function reportDataStatus(key, label, error = null) {
    // Persist the incident, not a cooldown: restarting must not replay an hourly alert.
    const incidents = receipts.state.equityOutages ||= {};
    if (error) {
      const incident = incidents[key] ||= { since: new Date().toISOString(), notified: false };
      incident.reason = String(error.message || error).slice(0, 1000);
      receipts.write();
      if (incident.notified) return;
      await send(channels.system, { text: `⚠️ **${label} 지연 · 주문과 별개**\n${incident.reason}\n기존 기록은 유지하며 다음 주기에 재확인합니다. 같은 장애는 반복 통보하지 않고, 해당 데이터 요청의 복구 확인 시 알립니다.` });
      incident.notified = true;
      receipts.write();
    } else if (incidents[key]) {
      if (incidents[key].notified) await send(channels.system, { text: `✅ **${label} 복구**\n해당 데이터 요청의 성공을 확인했습니다. 주문 체결이나 실시간 감시 복구를 뜻하지 않습니다.` });
      delete incidents[key];
      receipts.write();
    }
  }

  async function reportError(title, error, record = null) {
    const reportKey = [title, error?.message || error, record?.payload?.ticker || record?.symbol || ""].join("\n");
    if (!errorReportDue(errorReports.get(reportKey))) return;
    try {
      await send(channels.system, formatExecutorError(title, error, record));
      errorReports.set(reportKey, Date.now());
    } catch (reportingError) {
      console.error(`${title}: ${error.message}; Discord 오류: ${reportingError.message}`);
    }
  }

  async function reportUnknownOrder(broker, record, error) {
    const action = record.payload.action === "BUY" ? "매수" : "매도";
    try {
      await receipts.notifyUnknownOnce(`${broker.id}:${record.requestId}`, () => send(channels.execution, { text: [
        `⚠️ **${brokerAccountLabel(broker)} ${action} 주문 상태 확인 필요**`,
        `**종목**: ${formatInstrumentLabel(record.payload)}`,
        `최초 오류: ${receipts.attempt(broker.id, record)?.firstError || error.message}`,
        "접수 여부 미확정 · 미접수나 체결 완료로 처리하지 않습니다.",
        "중복 주문 방지를 위해 자동 재주문을 차단했습니다. 증권사 주문내역을 확인해 주세요.",
      ].join("\n") }));
    } catch (notificationError) {
      console.error(`${broker.label} 주문 상태 알림 실패: ${notificationError.message}`);
    }
    await reportError(`${broker.label} ${action} 주문 상태 불명`, error, record);
  }

  async function syncPortfolio() {
    requestEquitySync(); // Separate failure/retry path: never holds up a fill acknowledgement or holdings sync.
    receipts.state.calendarNotices ||= {};
    for (const notice of calendarNotices()) {
      if (Date.now() - (receipts.state.calendarNotices[notice] || 0) < 86400_000) continue;
      await send(channels.system, { text: `📅 ${notice}\n공식 일정을 반영하기 전에는 해당 날짜를 주문 가능일로 추정하지 않습니다.` });
      receipts.state.calendarNotices[notice] = Date.now();
      receipts.write();
    }
    const channel = await targetChannel(channels.portfolio);
    const result = await syncAccountPortfolio(channel, brokers, new Date().toISOString(), receipts.state.signals);
    for (const broker of brokers) {
      const failure = result.failures.find(item => item.id === broker.id);
      await reportDataStatus(`portfolio:${broker.id}:${broker.environment}`, `${brokerAccountLabel(broker)} 포트폴리오 조회`, failure?.reason || null);
    }
    if (process.env.STOCK_BRIEFING_TOKEN && stockBriefingSyncReady(result, brokers.length)) {
      const synced = await syncStockBriefingHoldings(result.accounts, { performance: result.performance });
      console.log(`Stock-Briefing 보유종목 동기화: ${synced.synced}종목`);
      try { await syncStockBriefingTax(result.taxEstimates); }
      catch { console.error("Stock-Briefing 실계좌 매도 집계 전송 실패 · 다음 포트폴리오 동기화에서 재시도"); }
    }
    return result;
  }

  async function previewFor(broker, record) {
    if (!allocated(broker, record)) return rawPreviewFor(broker, record);
    const job = allocationQueue.then(async () => {
      const routes = receipts.state.entryAllocations ||= {};
      const saved = routes[record.requestId];
      if (saved && saved.brokerId !== broker.id) return { label: broker.label, preview: {
        blocked: true, quantity: 0, skipStatus: "NO_ACTION", reason: saved.reason,
      } };
      const snapshots = [];
      // Only the broker reads inside rawPreviewFor are classified as account-query failures.
      for (const candidate of brokers.filter(b => b.environment === broker.environment)) {
        snapshots.push({ broker: candidate, ...await rawPreviewFor(candidate, structuredClone(record)) });
      }
      const totals = allocationRisk(record, snapshots, receipts);
      if (totals.blocked) return { label: broker.label, preview: totals };
      for (const s of snapshots) {
        const reservation = totals.reservedCash?.[s.broker.id] || 0;
        s.preview = capAllocatedPreview(s.preview, totals, { cash: reservation, availableCash: s.account.availableCash });
      }
      if (!saved) {
        const choice = chooseAccount(record, snapshots, routes);
        if (!choice.brokerId && snapshots.some(s => s.preview?.retryable)) {
          return { label: broker.label, preview: snapshots.find(s => s.preview?.retryable).preview };
        }
        routes[record.requestId] = { ...choice, requestId: record.requestId, symbol: symbolKey(record.payload),
          at: Date.parse(record.receivedAt), timeframe: record.payload.timeframe };
        receipts.write(); // Persist before approvals, reservations or broker HTTP.
      }
      const route = routes[record.requestId];
      if (route.brokerId !== broker.id) return { label: broker.label, preview: {
        blocked: true, quantity: 0, skipStatus: "NO_ACTION", reason: route.reason,
      } };
      const selected = snapshots.find(s => s.broker.id === broker.id);
      return { label: broker.label, preview: { ...selected.preview,
        reason: selected.preview.blocked ? selected.preview.reason : `${route.reason} · ${selected.preview.allocationSummary}` } };
    });
    allocationQueue = job.then(() => {}, () => {});
    return job;
  }

  async function rawPreviewFor(broker, record) {
    const blockedMode = modeBlock(broker, record);
    if (blockedMode) return { label: broker.label, preview: { blocked: true, quantity: 0, reason: blockedMode } };
    if (record.payload?.action === "BUY" && receipts.buysPaused()) return { label: broker.label,
      preview: { blocked: true, retryable: true, quantity: 0, reason: "매수·추매 일시정지 · 기존 보유 보호·매도 유지" } };
    if (manualOnly(broker, record.payload?.ticker)) return { label: broker.label,
      preview: { blocked: true, quantity: 0, reason: "수동 전용 종목 · 자동매매 제외" } };
    const sizingRecord = structuredClone(record);
    if (sizingRecord.risk?.verdict === "BUY_PENDING_APPROVAL") {
      sizingRecord.risk.verdict = approvedEntryVerdict(sizingRecord);
    }
    if (selectiveBroker(broker) && record.payload.action === "BUY") {
      const reason = selectiveSetupReason(sizingRecord, broker.strategy);
      if (reason) return { label: broker.label, preview: { blocked: true, quantity: 0, reason } };
    }
    if (record.payload?.action === "BUY" && broker.environment === "live") {
      const reason = protectionReadiness(broker, record.payload.exchange);
      if (reason) return { label: broker.label, preview: { blocked: true, quantity: 0, reason } };
    }
    const manualTools = require("../trading/manual-open-orders");
    const manualSnapshot = selectiveBroker(broker) && record.payload.action === "BUY" && broker.strategy.manualOrders?.length
      ? await verifiedAccountQuery(() => manualTools.manualOrderSnapshot(broker.overseasClient, broker.strategy.manualOrders, broker.tracker.list())) : null;
    const liveRiskPolicy = broker.environment === "live" && !selectiveBroker(broker) ? riskPolicy : null;
    const positionOnly = record.payload?.action === "SELL"
      && ["PAPER_EXIT", "PAPER_PARTIAL_EXIT"].includes(sizingRecord.risk?.verdict);
    const ownAccount = await verifiedAccountQuery(() => accountContext(broker, sizingRecord, maxOpenPositions, {
      orders: broker.tracker.list(), riskPolicy: liveRiskPolicy, positionOnly,
    }));
    if (selectiveBroker(broker) && record.payload.action === "BUY") {
      if (Object.entries(receipts.state.attempts).some(([key, a]: [string, any]) => key.startsWith(`${broker.id}:`) && ["SUBMITTING", "UNKNOWN"].includes(a.status))) {
        return { label: broker.label, preview: { blocked: true, retryable: true, quantity: 0, reason: "접수 불명 주문의 자금·자리 대조 후 신규 위험 허용" } };
      }
      const pendingOrder = pendingSymbolOrder(broker.tracker.list(), sizingRecord);
      if (pendingOrder) return { label: broker.label, preview: { blocked: true, retryable: true, quantity: 0, reason: "동일 종목 주문 결과 확인 중" } };
      const exchange = signalExchange(record.payload.exchange), symbol = record.payload.ticker;
      const book = await verifiedAccountQuery(() => broker.overseasClient.getUsOrderBook({ exchange, symbol, timeZone: broker.strategy.quoteTimeZone }));
      sizingRecord.originalSignalPrice ??= record.originalSignalPrice ?? record.payload.price;
      sizingRecord.payload.price = selectivePrice(sizingRecord, book);
      const cash = await verifiedAccountQuery(() => broker.overseasClient.getUsOrderableCash({ exchange, symbol, price: sizingRecord.payload.price }));
      if (!(ownAccount.usdExchangeRate > 0) && broker.overseasClient.getUsdExchangeRate) {
        ownAccount.usdExchangeRate = await verifiedAccountQuery(() => broker.overseasClient.getUsdExchangeRate());
      }
      // Account-wide equity is needed only for manual-order cash reservations, not sector sizing.
      const equity = manualSnapshot ? await verifiedAccountQuery(() => broker.overseasClient.getAccountEquity()) : null;
      const instruments = broker.strategy.instruments;
      const instrument = instruments[symbol], verifiedAt = Date.parse(instrument?.verifiedAt);
      // Sector and unrelated/manual holdings do not gate entry. Retain ETF product-review freshness.
      const metadataComplete = Number.isFinite(verifiedAt) && verifiedAt <= Date.now()
        && (instrument.kind !== "ETF" || Date.now() - verifiedAt <= 30 * 86400000);
      const stop = currentProtection(broker, receipts, record.payload);
      const protectedPositions = {};
      const checkedEntries = new Set();
      for (const o of broker.tracker.list().filter(o => o.entryType === "PAPER_ENTRY")) {
        if (broker.environment === "mock" && o.strategyId !== DAILY) continue; // Legacy ownership is not adopted into daily risk/results.
        if (manualOnly(broker, o.symbol)) continue;
        const p = { exchange: o.market, ticker: o.symbol };
        const held = managedPosition(broker.tracker.list(), p, broker.environment);
        if (!held.quantity) continue;
        if (checkedEntries.has(held.entryRequestId)) continue;
        checkedEntries.add(held.entryRequestId);
        if (broker.strategy.id === DAILY) {
          try {
            protectedPositions[held.entryRequestId] = await dailyProtectionCoverage(broker, receipts, p, ownAccount.usHoldings, !readOnly && receipts.autoTrading());
          } catch (error) {
            return { label: broker.label, preview: { blocked: true, retryable: true, quantity: 0, reason: `${o.symbol} 보호 확인 대기 · ${error.message}` } };
          }
          continue;
        }
        const protection = currentProtection(broker, receipts, p);
        if (!protection || protection.status !== "ACCEPTED" || protection.cancelSubmitted || protection.remainingQuantity !== held.quantity
          || protection.protectionEntryId !== held.entryRequestId || !(Date.now() - Date.parse(protection.protectionVerifiedAt) < 60000)) {
          return { label: broker.label, preview: { blocked: true, retryable: true, quantity: 0, reason: "기존 자동 보유 보호주문 확인 후 신규 위험 허용" } };
        }
      }
      const orderableCash = manualSnapshot ? manualTools.cashAfterReservations(cash.cash, equity.cash, manualSnapshot.pending,
        broker.tracker.list(), (broker.strategy.costBps + broker.strategy.slippageBps) / 10000) : cash.cash;
      Object.assign(ownAccount, { orderableCash, manualPending: manualSnapshot?.pending || [], instrument, metadataComplete,
        protectedPositions,
        protectionVerified: stop?.status === "ACCEPTED" && !stop.cancelSubmitted && Date.now() - Date.parse(stop.protectionVerifiedAt) < 60000 });
      const preview = selectivePreview(sizingRecord, ownAccount, broker.tracker.list(), strategyState(broker), broker.strategy);
      receipts.write();
      if (!preview.blocked) { record.originalSignalPrice = sizingRecord.originalSignalPrice; record.payload.price = sizingRecord.payload.price;
        record.strategyId = broker.strategy.id; record.strategyConfig = { id: broker.strategy.id, costBps: broker.strategy.costBps, slippageBps: broker.strategy.slippageBps, quoteTimeZone: broker.strategy.quoteTimeZone,
          manualOnlySymbols: broker.strategy.manualOnlySymbols,
          ...(manualSnapshot ? { manualOrders: broker.strategy.manualOrders, manualSnapshotDigest: manualSnapshot.digest } : {}) }; }
      return { label: broker.label, account: ownAccount, preview };
    }
    const calculated = executionPreview(sizingRecord, ownAccount, calculateWebhookPositionPreview(sizingRecord, ownAccount, broker.environment));
    const pendingOrder = pendingSymbolOrder(broker.tracker.list(), sizingRecord);
    if (pendingOrder) {
      return { label: broker.label, account: ownAccount, preview: {
        ...calculated,
        blocked: true,
        retryable: true,
        quantity: 0,
        reason: `동일 종목 ${pendingOrder.side === "SELL" ? "매도" : "매수"} 주문 체결 확인 중`,
      } };
    }
    const sized = applyPyramidSizing(sizingRecord,
      scopePositionPreview(sizingRecord, enforceOwnAccountRules(sizingRecord, ownAccount, calculated), broker.tracker.list(), broker.environment),
      broker.tracker.list());
    const preview = liveRiskPolicy && record.payload.action === "BUY" ? enforceOpenRiskLimit(sized) : sized;
    return { label: broker.label, account: ownAccount, preview };
  }

  async function withPortfolioMetrics(broker, order) {
    const account = await accountContext(broker, { payload: {
      exchange: order.market, ticker: order.symbol, price: order.fillPrice || order.signalPrice,
    } }, maxOpenPositions);
    return broker.tracker.record({
      ...latestOrder(broker, order),
      accountEquity: account.equity,
      positionValueAfterFill: account.currentPositionValue,
      positionRatio: account.accountPositionRatio,
      currency: account.currency,
    });
  }

  async function reportOrderResult(broker, order) {
    let reported = { ...order, resultAt: order.resultAt || order.updatedAt };
    receipts.reconcileTradeStage(broker.id, reported);
    const entry = receipts.state.signals[order.requestId];
    if (entry) receipts.signal({ ...entry.record, policyHash: order.policyHash }, broker.id, reported);
    if (reported.executionReportedStatus !== reported.status || reported.executionReportedFilledQuantity !== reported.filledQuantity) {
      await send(channels.execution, formatOrderStatus(reported));
      broker.tracker.record({ ...latestOrder(broker, order), executionReportedStatus: reported.status, executionReportedFilledQuantity: reported.filledQuantity });
    }
    if (reported.status === "FILLED" && reported.journalReportedStatus !== reported.status) {
      await send(channels.journal, formatTradeJournal(reported));
      broker.tracker.record({ ...latestOrder(broker, order), journalReportedStatus: reported.status });
    }
    return latestOrder(broker, reported);
  }

  async function execute(broker, record, options = {}) {
    if (allocated(broker, record) || (selectiveBroker(broker) && record.payload.action === "BUY")) return serialBuy(() => executeTracked(broker, record, options));
    if (selectiveBroker(broker) && record.payload.action === "SELL") {
      const key = `${broker.id}:${symbolKey(record.payload)}`;
      // Concurrent webhook/monitor exits share cancellations and stage state. Defer instead
      // of queueing a nested monitor call that the current exit may itself be awaiting.
      if (executingExits.has(key)) return { status: "DEFER_REQUIRED", verificationPending: true, reason: "같은 종목 청산 처리 중 · 완료 후 재확인" };
      executingExits.add(key);
      try { return await executeTracked(broker, record, options); }
      finally { executingExits.delete(key); }
    }
    return executeTracked(broker, record, options);
  }

  async function executeTracked(broker, record, options = {}) {
    progress(broker, record, { status: "PROCESSING" });
    try {
      const result = await executeOrder(broker, record, options);
      progress(broker, record, result || { status: "NO_ACTION" });
      return result;
    } catch (error) {
      if (broker.strategy?.id === DAILY && record.payload.action === "BUY" && (error.entryPriceDeferred || error.entryInvalidated)) {
        const result = error.entryInvalidated ? { status: "CANCELLED", reason: error.message }
          : { status: "DEFER_REQUIRED", verificationPending: true, reason: error.message, reasonCode: "ENTRY_PRICE_WAIT" };
        progress(broker, record, result);
        return result;
      }
      progress(broker, record, { status: orderStatusUnknown(error) ? "UNKNOWN" : "DEFER_REQUIRED", reason: "계좌·주문 상태 재확인 필요" });
      throw error;
    }
  }

  async function executeOrder(broker, record, { manual = false } = {}) {
    const blockedMode = modeBlock(broker, record);
    if (blockedMode) return { status: "NO_ACTION", reason: blockedMode };
    if (manualOnly(broker, record.payload?.ticker)) return { status: "SKIPPED_MANUAL_ONLY", reason: "수동 전용 종목 · 자동매매 제외" };
    if (record.payload?.action === "BUY" && receipts.buysPaused()) return { status: "DEFER_REQUIRED", reason: "매수·추매 일시정지" };
    if (!readOnlySignalAllowed(record, readOnly)) return null;
    const unsupported = unsupportedMarketResult(record);
    if (unsupported) return unsupported;
    if (selectiveBroker(broker) && !legacyMockExit(broker, record)) {
      record.strategyId = broker.strategy.id;
      if (broker.strategy.id === DAILY && normalizedTimeframe(record.payload.timeframe) !== "1D") return { status: "SKIPPED_TIMEFRAME", reason: "일봉 전용 · 시간봉 불일치로 미적용" };
      if (record.risk?.verdict === "BUY_PENDING_APPROVAL" && receipts.autoTrading()) record.risk = { ...record.risk, verdict: approvedEntryVerdict(record) };
      if (record.payload.action === "BUY") {
        const window = selectiveWindow(record);
        if (!window || Date.now() >= window.expires) return { status: "EXPIRED", reason: "RTH 확정봉 또는 전략 실행 유효시간 불충족" };
        record.executionDeadline = window.expires;
        if (Date.now() < window.opens) return { status: "DEFER_REQUIRED" };
        if (!selectiveSessionOpen("BUY", Date.now(), broker.strategy.id, false, broker)) return { status: "DEFER_REQUIRED" };
        const reason = selectiveSetupReason(record, broker.strategy);
        if (reason) return { status: "BLOCKED", reason };
      }
      if (["LOCAL_LIVE_STOP", "LOCAL_TAKE_PROFIT"].includes(record.source)) {
        const owned = managedPosition(broker.tracker.list(), record.payload, broker.environment);
        if (!owned.quantity || owned.entryRequestId !== record.positionEntryRequestId) return { status: "NO_ACTION", reason: "청산 대상 사이클 종료 또는 변경" };
        if (record.manualPlanRevision ? shouldDelayOrder(record, new Date(), broker)
          : !selectiveSessionOpen("SELL", Date.now(), broker.strategy.id, broker.overnightSellEnabled, broker)) return { status: "DEFER_REQUIRED" };
        const price = record.indicatorManaged && record.payload.exchange !== "KRX"
          ? managedStopPrice(await managedStopQuote(broker, record.payload)) : await currentSignalPrice(broker, record.payload);
        const latched = broker.tracker.list().find(o => o.requestId === owned.entryRequestId)?.localStopBreach;
        if (record.source === "LOCAL_LIVE_STOP" && !latched && price > record.payload.sl) return { status: "NO_ACTION", reason: "손절 이탈 해소 · 보호 유지" };
        if (record.source === "LOCAL_TAKE_PROFIT" && price < record.targetPrice) return { status: "NO_ACTION", reason: "익절 목표 미도달 · 보호 유지" };
      }
    }
    // Check ownership BEFORE cancelling protective stops or pending entries.
    if (requiresExistingPosition(record)) {
      const owned = managedPosition(broker.tracker.list(), record.payload, broker.environment);
      const reason = owned.quantity && positionSignalBlock(record, owned);
      if (reason) return { status: "SKIPPED_STRATEGY", reason };
    }
    // Snapshot policy on new entries; adds/exits inherit the actual entry, never a webhook flag
    // or a newly edited account setting. Existing positions keep their original exit rules.
    if (selectiveBroker(broker)) {
      const owned = managedPosition(broker.tracker.list(), record.payload, broker.environment);
      const entry = broker.tracker.list().find(o => o.requestId === owned.entryRequestId);
      record.partialExitPolicy = record.risk?.verdict === "PAPER_ENTRY" && !owned.quantity
        ? broker.strategy.partialExitPolicy : entry?.partialExitPolicy;
    } else record.partialExitPolicy = undefined;
    const sharedTrim = record.partialExitPolicy === SHARED_EXIT_POLICY
      && ["EXIT_PARTIAL_1", "EXIT_PARTIAL_2"].includes(record.outcome?.signal?.signalCode);
    const stageState = () => receipts.state.partialExits[receipts.partialExitKey(broker.id,
      record.payload.exchange, record.payload.ticker, partialExitStage(record))];
    if (reviewPositionChanged(broker, record)) return { status: "CANCELLED", reason: "재검토 대상 보유분 종료 또는 변경 · 옛 신호 주문 안 함" };
    if (record.source === "LOCAL_STOP_GUARD") {
      if (broker.environment !== "mock") return { status: "BLOCKED", reason: "로컬 자동 손절은 모의계좌 전용" };
      const owned = managedPosition(broker.tracker.list(), record.payload, broker.environment);
      if (!owned.quantity || owned.entryRequestId !== record.positionEntryRequestId) {
        return { status: "NO_ACTION", reason: "손절 대상 포지션 종료 또는 변경 · 주문 없음" };
      }
    }
    if (record.executionDeadline && Date.now() >= record.executionDeadline) return { status: "EXPIRED", reason: "주문 유효시간 종료" };
    if (!manual && !receipts.autoTrading() && record.payload?.paper_order_test !== true) return { status: "DEFER_REQUIRED" };
    if (receipts.supersededEntry(broker.id, record)) return { status: "BLOCKED", reason: "이후 청산 신호로 취소된 진입" };
    const existingOrder = broker.tracker.list().find((order) => order.requestId === record.requestId);
    if (existingOrder) return existingOrder;
    const attempt = receipts.attempt(broker.id, record);
    if (["SUBMITTING", "UNKNOWN"].includes(attempt?.status)) {
      const error: any = new Error("이 신호의 이전 주문 접수 여부 확인 필요");
      error.orderStatusUnknown = true;
      throw error;
    }
    try { currentProtection(broker, receipts, record.payload); } // Unknown STOP blocks ordinary orders, but is not their submission.
    catch (error) { throw Object.assign(new Error(error.message), { accountVerificationFailed: true }); }
    // A target notification must not cancel an already resting target and sell it again.
    if (partialExitStage(record) && receipts.partialExitBlocked(broker.id, record)
      && !(sharedTrim && stageState()?.status === "PENDING")) {
      return { status: "NO_ACTION", reason: `${partialExitStage(record)} 이미 주문 대기/체결 · 중복 매도 없음` };
    }
    if (Object.entries(receipts.state.attempts).some(([key, a]: [string, any]) => key.startsWith(`${broker.id}:`) && ["SUBMITTING", "UNKNOWN"].includes(a.status)
      && a.market === record.payload.exchange && a.symbol === record.payload.ticker)) {
      return { status: "DEFER_REQUIRED", verificationPending: true };
    }
    if (record.payload?.paper_order_test === true) {
      const market = signalExchange(record.payload.exchange);
      await broker.domesticClient.getDomesticBalance();
      if (broker.overseasClient.getUsBalances) await broker.overseasClient.getUsBalances();
      else await broker.overseasClient.getUsBalance();
      if (market === "KRX") await broker.domesticClient.getDomesticCash({ symbol: record.payload.ticker, price: record.payload.price });
      else await broker.overseasClient.getUsCash({ exchange: market, symbol: record.payload.ticker, price: record.payload.price });
      await send(channels.order, { text: `✅ **${brokerAccountLabel(broker)} 자동매매 연동 테스트 통과**\n**종목**: ${formatInstrumentLabel(record.payload)}\n계좌 조회 정상 · 주문 생성 없음` });
      return null;
    }
    if (shouldDelayOrder(record, new Date(), broker) && !requiresExistingPosition(record)) return { status: "DEFER_REQUIRED" };
    if (!shouldDelayOrder(record, new Date(), broker)) {
      try {
        const quote = record.indicatorManaged && record.payload.exchange !== "KRX"
          ? managedStopPrice(await managedStopQuote(broker, record.payload)) : await currentSignalPrice(broker, record.payload);
        if (!Number.isFinite(quote) || quote <= 0) throw new Error("유효한 현재가 확인 실패");
        if (record.source === "LOCAL_STOP_GUARD" && (broker.environment !== "mock" || quote > record.payload.sl)) {
          return { status: "NO_ACTION", reason: "모의 손절 재확인 조건 해소 · 주문 없음" };
        }
        if (record.source === "LOCAL_TAKE_PROFIT" && quote < record.targetPrice) {
          return { status: "NO_ACTION", reason: "익절 목표 미도달 · 보호 유지" };
        }
        record.originalSignalPrice ??= record.payload.price;
        record.payload.price = !selectiveBroker(broker) && record.payload.action === "BUY" && signalExchange(record.payload.exchange) !== "KRX"
          ? protectedUsBuyLimit(entryReferencePrice(record), quote) : quote;
      } catch (error) {
        error.accountVerificationFailed = true;
        throw error;
      }
    }
    // Selective pyramids retain the existing STOP while buying; resize only after verified fills.
    if ((record.payload.action === "SELL" || (record.risk?.verdict === "PAPER_ADD" && !selectiveBroker(broker))) && !shouldDelayOrder(record, new Date(), broker)) {
      const owned = managedPosition(broker.tracker.list(), record.payload, broker.environment);
      if (owned.quantity && (emergencyExit(record) || sameTimeframe(owned.timeframe, record.payload.timeframe))
        && (!Number.isFinite(Date.parse(record.receivedAt)) || Date.parse(record.receivedAt) >= owned.entryAt)) {
        try {
          if (sharedTrim && receipts.partialExitBlocked(broker.id, record)) {
            const saved = stageState();
            const target = currentTargets(broker, receipts, record.payload).find(o => o.orderNo === saved?.orderNo
              && o.partialExitStage === partialExitStage(record) && o.positionEntryRequestId === owned.entryRequestId);
            if (!target) return { status: "DEFER_REQUIRED", verificationPending: true };
            // Only cancel known native targets here. Keep the STOP while cancellation is uncertain.
            if (!await releaseTargets(broker, receipts, record.payload, () => manual || receipts.autoTrading())) return { status: "DEFER_REQUIRED", verificationPending: true };
            if (receipts.partialExitBlocked(broker.id, record)) return { status: "NO_ACTION", reason: "목표가 취소 확인 중 체결 · 같은 단계 추가 매도 없음" };
          }
          if (!await releaseProtection(broker, receipts, record.payload, () => manual || receipts.autoTrading())) return { status: "DEFER_REQUIRED", verificationPending: true };
        } catch (error) { throw Object.assign(new Error(error.message), { accountVerificationFailed: true }); }
      }
    }
    await settlePendingBuys(broker, record, manual);
    record.positionPreview = (await previewFor(broker, record)).preview;
    record.accountVerified = true;
    if (record.positionPreview?.retryable) return { status: "DEFER_REQUIRED", verificationPending: true,
      reason: record.positionPreview.reason, reasonCode: record.positionPreview.reasonCode };
    if (record.positionPreview?.skipStatus) {
      console.log(`${record.positionPreview.skipStatus}: ${record.payload.ticker} · ${record.positionPreview.reason}`);
      return { status: record.positionPreview.skipStatus, reason: record.positionPreview.reason };
    }
    const existingEntry = skippedExistingEntry(record, record.positionPreview);
    if (existingEntry) return existingEntry;
    const skipped = skippedNoPosition(record, record.positionPreview);
    if (skipped) return skipped;
    if (record.positionPreview?.blocked) {
      await send(channels.execution, formatUncreatedOrder(brokerAccountLabel(broker), record, {
        title: "주문 차단",
        reason: record.positionPreview.reason || "주문 조건 불충족",
      }));
      return { status: "BLOCKED", reason: record.positionPreview.reason || "주문 조건 불충족" };
    }
    if (shouldDelayOrder(record, new Date(), broker)) return { status: "DEFER_REQUIRED" };
    const stage = partialExitStage(record);
    if (stage && receipts.partialExitBlocked(broker.id, record)) {
      await send(channels.execution, formatUncreatedOrder(brokerAccountLabel(broker), record, {
        title: "부분청산 중복 차단",
        reason: `${stage}은 현재 포지션에서 이미 실행 또는 주문 대기 중`,
      }));
      return { status: "BLOCKED", reason: `${stage} 이미 실행 또는 주문 대기 중` };
    }
    if (!manual && !receipts.autoTrading()) return { status: "DEFER_REQUIRED" };
    if (record.executionDeadline && Date.now() >= record.executionDeadline) return { status: "EXPIRED", reason: "계좌 확인 중 주문 유효시간 종료" };
    if (receipts.supersededEntry(broker.id, record)) return { status: "CANCELLED", reason: "계좌 확인 중 후속 청산 신호 수신" };
    receipts.attempt(broker.id, record, "SUBMITTING");
    record.executorReportable = true;
    record.policyVersion = POLICY_VERSION;
    record.policyHash = executionPolicyHash;
    let order;
    const submissionKey = `${broker.id}:${record.requestId}`;
    submitting.add(submissionKey);
    try {
      order = await submitPaperOrder(record, {
        enabled: true, environment: broker.environment, id: broker.id, afterMarketExtended: broker.afterMarketExtended, overnightSellEnabled: broker.overnightSellEnabled,
        domesticClient: broker.domesticClient, overseasClient: broker.overseasClient,
        tracker: broker.tracker, brokerLabel: brokerAccountLabel(broker),
        strategy: broker.strategy,
        stopQuoteSource: broker.stopQuoteSource,
        canSubmit: () => {
          if (modeBlock(broker, record)) return false;
          const proof = record.positionPreview;
          if (proof?.protectionValidUntil) {
            const orders = broker.tracker.list();
            const changed = proof.protectionChecks.some(check => {
              try { currentProtection(broker, receipts, check); }
              catch { return true; }
              const held = managedPosition(orders, check, broker.environment);
              const entry = orders.find(o => o.requestId === check.entryRequestId);
              return held.entryRequestId !== check.entryRequestId || held.quantity !== check.quantity || entry?.localStopBreach
                || (check.mode === "BROKER_STOP" && usSession() !== "REGULAR")
                || entry?.reconciliationRequired || Math.max(held.stopPrice, entry?.requestedTrailStop || 0) > check.stopPrice
                || orders.some(o => o.symbol === check.ticker && ["UNKNOWN", "SUBMITTING", "CANCEL_REQUESTED"].includes(o.status));
            });
            if (changed || Date.now() >= proof.protectionValidUntil
              || !selectiveSessionOpen("SELL", Date.now(), broker.strategy.id, broker.overnightSellEnabled, broker)) {
              throw Object.assign(new Error("보호 확인 만료·보유 변경 · 재검사 후 매수"), { accountVerificationFailed: true });
            }
          }
          if (record.payload.action === "BUY" && receipts.buysPaused()) throw Object.assign(new Error("매수·추매 일시정지 · 송신 안 함"), { accountVerificationFailed: true });
          return (manual || receipts.autoTrading()) && (!record.executionDeadline || Date.now() < record.executionDeadline) && !receipts.supersededEntry(broker.id, record);
        },
        partialExit1Ratio: selectiveBroker(broker) ? 0.25 : Number(process.env.PARTIAL_EXIT_1_RATIO || 0.25),
        partialExit2Ratio: selectiveBroker(broker) ? 0.5 : Number(process.env.PARTIAL_EXIT_2_RATIO || 0.5),
      });
    } catch (error) {
      receipts.attempt(broker.id, record, orderStatusUnknown(error) ? "UNKNOWN" : "RETRYABLE", error);
      throw error;
    } finally { submitting.delete(submissionKey); }
    receipts.attempt(broker.id, record, order && order.status !== "BLOCKED" ? "ACCEPTED" : "BLOCKED");
    if (order?.status === "BLOCKED" && !manual && !receipts.autoTrading()) return { status: "DEFER_REQUIRED" };
    if (!order || order.status === "BLOCKED") {
      await send(channels.execution, formatUncreatedOrder(brokerAccountLabel(broker), record, {
        title: "주문 차단",
        reason: order?.reason || record.positionPreview?.reason || "주문 조건 불충족",
      }));
      return { status: "BLOCKED", reason: order?.reason || record.positionPreview?.reason || "주문 조건 불충족" };
    }
    if (order.entryType === "PAPER_ENTRY") receipts.resetPartialExits(broker.id, order.market, order.symbol);
    if (order.partialExitStage) receipts.reservePartialExit(broker.id, order);
    progress(broker, record, order);
    let final = await trackPaperOrder(order, { domesticClient: broker.domesticClient, overseasClient: broker.overseasClient, tracker: broker.tracker, attempts: 5, delayMs: 2_000, ...trackingOptions,
      canSubmit: () => !modeBlock(broker, record) && (record.payload.action !== "BUY" || !receipts.buysPaused()) && (manual || receipts.autoTrading()) && (!record.executionDeadline || Date.now() < record.executionDeadline) && !receipts.supersededEntry(broker.id, record) });
    receipts.reconcileTradeStage(broker.id, final);
    void requestOrderReports();
    if (orderNeedsPortfolioSync(final)) void requestPortfolioSync();
    if (broker.protectionEnabled && !["LOCAL_LIVE_STOP", "LOCAL_TAKE_PROFIT"].includes(record.source)) await checkManagedStops([broker]);
    return final;
  }

  async function settlePendingBuys(broker, record, manual = false) {
    if (manualOnly(broker, record.payload?.ticker)) return;
    if (record.payload.action !== "SELL" || shouldDelayOrder(record, new Date(), broker)) return;
    for (const previous of broker.tracker.list().filter((order) => order.side === "BUY" && pendingSymbolOrder([order], record))) {
      if (!emergencyExit(record) && !sameTimeframe(previous.timeframe, record.payload.timeframe)) continue;
      if (!emergencyExit(record) && signalFamily(previous) !== signalFamily(record)) continue;
      const current = await refreshPaperOrder(previous, broker);
      if (!PENDING_ORDER_STATUSES.has(current.status)) continue;
      if (current.status === "UNKNOWN" || current.cancelSubmitted || current.cancellation?.status === "REJECTED") continue;
      const api = current.market === "KRX" ? broker.domesticClient : broker.overseasClient;
      const cancel = current.market === "KRX" ? api.cancelDomesticOrder : api.cancelUsOrder;
      if (!cancel) continue;
      if (!manual && !receipts.autoTrading()) return;
      broker.tracker.record({ ...current, cancelSubmitted: true,
        cancellation: { status: "SUBMITTING", requestedAt: new Date().toISOString() } });
      try {
        const result = await cancel.call(api, { orderNo: current.activeOrderNo || current.orderNo,
          symbol: accountSymbol(current.symbol), exchange: signalExchange(current.market), quantity: current.remainingQuantity });
        broker.tracker.record({ ...current, ...result, orderNo: current.orderNo, status: "CANCEL_REQUESTED", cancelSubmitted: true,
          cancellation: { status: "REQUESTED", requestedAt: new Date().toISOString() } });
      } catch (error) {
        broker.tracker.record({ ...current, cancelSubmitted: orderStatusUnknown(error), cancellation: {
          status: orderStatusUnknown(error) ? "UNKNOWN" : "REJECTED", requestedAt: new Date().toISOString() } });
        await reportError(`${broker.label} 매수 잔량 취소 확인 대기`, error, record);
      }
    }
  }

  async function reconcileOrders(selected = brokers) {
    let portfolioChanged = false;
    for (const broker of selected) {
      for (const { key, record, check } of await require("./unknown-order-check").inspectUnknownOrders(broker, receipts)) {
        const notices = receipts.state.unknownOrderEvidenceNotices ||= {};
        const summary = check.reason === "QUERY_FAILED" ? `증권사 대조 실패: ${check.error}`
          : `주문일 ${check.date} 조회 · 같은 방향 주문 이력 ${check.historyOrderNos.length}건 · 미체결 ${check.openOrderNos.length}건 · 현재 보유 ${check.quantity}주`;
        if (notices[key] === summary) continue;
        try {
          await send(channels.execution, { text: `🔎 **${brokerAccountLabel(broker)} 접수 불명 주문 대조**\n${formatInstrumentLabel(record.payload)}\n${summary}\n주문번호 미수신 건입니다. 조회 결과만으로 미접수를 확정하거나 재주문하지 않습니다. 접수 여부 확인 전까지 차단을 유지합니다.` });
          notices[key] = summary;
          receipts.write();
        } catch (error) { await reportError("접수 불명 대조 결과 전송 실패", error, record); }
      }
      let changes;
      try {
        changes = await reconcilePendingBrokerOrders(broker);
      } catch (error) {
        await reportError(`${broker.label} 미완료 주문 체결 조회 실패`, error);
        continue;
      }
      for (const { current } of changes) {
        receipts.reconcileTradeStage(broker.id, current);
        if (orderNeedsPortfolioSync(current)) portfolioChanged = true;
      }
      if (selectiveBroker(broker) && !readOnly && receipts.autoTrading() && selectiveSessionOpen("SELL", Date.now(), broker.strategy.id, broker.overnightSellEnabled, broker)) {
        for (const order of broker.tracker.pending().filter(o => o.market !== "KRX" && !brokerExit(o) && selectiveStrategy(o.strategyId)
          && !manualOnly(broker, o.symbol) && !o.cancelSubmitted && o.status !== "UNKNOWN")) {
          let cancelDue = order.side === "SELL" && Date.now() - Date.parse(order.orderRequestedAt || order.createdAt) >= 30000;
          if (order.side === "BUY") {
            cancelDue = Date.now() >= order.executionDeadline || receipts.supersededEntry(broker.id, {
              receivedAt: order.signalReceivedAt || order.createdAt, signalCode: order.signalCode,
              payload: { action: "BUY", exchange: order.market, ticker: order.symbol, timeframe: order.timeframe } });
            if (!cancelDue) {
              try { cancelDue = await currentSignalPrice(broker, { exchange: order.market, ticker: order.symbol }) <= order.stopPrice; }
              catch (error) { await reportError("매수 잔량 유효성 시세 확인", error); }
            }
          }
          if (!cancelDue) continue;
          // Release stale limit remainders before rearming protection. Lost ACK stays unresolved.
          broker.tracker.record({ ...order, cancelSubmitted: true, status: "CANCEL_REQUESTED" });
          try {
            const result = await broker.overseasClient.cancelUsOrder({ orderNo: order.orderNo, exchange: order.exchange,
              symbol: order.symbol, canSubmit: () => !readOnly && receipts.autoTrading() });
            broker.tracker.record({ ...order, ...result, orderNo: order.orderNo, cancelSubmitted: true, status: "CANCEL_REQUESTED" });
          } catch (error) {
            broker.tracker.record({ ...order, cancelSubmitted: error.orderStatusUnknown === true });
            await reportError("유효시간 종료 잔량 취소 확인", error);
          }
        }
      }
      for (const failure of (changes as any).failures || []) {
        await reportError(`${broker.label} ${failure.symbol} 미완료 주문 조회 실패`, failure.error);
      }
      for (const order of broker.tracker.list()) {
        const intent = receipts.state.attempts[`${broker.id}:${order.requestId}`];
        if (order.requestId && order.orderNo && order.status !== "UNKNOWN" && ["SUBMITTING", "UNKNOWN"].includes(intent?.status)) {
          receipts.attempt(broker.id, { requestId: order.requestId, payload: { exchange: order.market, ticker: order.symbol } }, "ACCEPTED");
        }
      }
      for (const order of broker.tracker.list().filter((order) => order.requestId && !order.statusMessageId)) {
        receipts.signal({ requestId: order.requestId, receivedAt: order.createdAt, policyVersion: order.policyVersion || "legacy", payload: {
          ticker: order.symbol, name: order.name, koreanName: order.koreanName, exchange: order.market, timeframe: order.timeframe, action: order.side,
        }, outcome: { signal: { signalCode: order.signalCode } } }, broker.id, order);
      }
      if (broker.tracker.list().some(orderNeedsPortfolioSync)) portfolioChanged = true;
    }
    if (portfolioChanged) void requestPortfolioSync();
    void refreshLifecycleCards();
    void requestOrderReports();
    return portfolioChanged;
  }

  async function executeOrDefer(broker, record, { retry = false, manual = false, fromInbox = false } = {}) {
    const blockedMode = modeBlock(broker, record);
    if (blockedMode) { const result = { status: "NO_ACTION", reason: blockedMode }; progress(broker, record, result); return result; }
    if (manualOnly(broker, record.payload?.ticker)) {
      const result = { status: "SKIPPED_MANUAL_ONLY", reason: "수동 전용 종목 · 자동매매 제외" };
      progress(broker, record, result); return result;
    }
    if (!readOnlySignalAllowed(record, readOnly)) return null;
    const unsupported = unsupportedMarketResult(record);
    if (unsupported) { progress(broker, record, unsupported); return unsupported; }
    function queueSession(now = Date.now()) {
      // Fresh intake and an already-authorized next-session plan are different
      // deadlines. Assign the latter once, only for a confirmed market closure.
      if (!selectiveBroker(broker) && !retry && record.executionDeadlineKind === "INTAKE" && now < record.executionDeadline) {
        record.executionDeadline = Date.parse(record.receivedAt) + deferredTtlMs;
        record.executionDeadlineKind = "SESSION";
      }
      return receipts.putDeferred(broker.id, record, deferredTtlMs, { now });
    }
    function waitForVerification(reason = "계좌·주문 확인 대기", reasonCode = "ORDER_VERIFICATION_PENDING") {
      if (Number.isFinite(record.executionDeadline) && Date.now() >= record.executionDeadline) {
        if (!readOnly && queueSignalRecheck(receipts, broker, record)) return { status: "DEFER_REQUIRED", reviewQueued: true };
        const result = { status: "EXPIRED", reason: "확인 대기 중 신호 유효시간 종료" };
        progress(broker, record, result);
        return result;
      }
      if (!fromInbox) {
        const deferred = receipts.putDeferred(broker.id, record, deferredTtlMs, { kind: "VERIFY" });
        receipts.markVerificationFailure(deferred.key, new Error(reason));
      }
      const result = { status: "DEFER_REQUIRED", verificationPending: true, reason, reasonCode };
      progress(broker, record, result);
      return result;
    }
    if (!retry && receipts.findDeferredEntry(broker.id, record)) {
      progress(broker, record, { status: "NO_ACTION", reason: "이전 진입 예약이 이미 대기 중 · 중복 예약 안 함" });
      return null;
    }
    try {
      if (!retry && !requiresExistingPosition(record) && shouldDelayOrder(record, new Date(), broker)) {
        if (allocated(broker, record)) {
          const { preview } = await previewFor(broker, record);
          if (preview.retryable) return waitForVerification(preview.reason, preview.reasonCode);
          if (preview.blocked) {
            const result = { status: preview.skipStatus || "BLOCKED", reason: preview.reason };
            progress(broker, record, result);
            return result;
          }
        }
        queueSession();
        progress(broker, record, { status: "DEFER_REQUIRED" });
        return null;
      }
      const result = await execute(broker, record, { manual });
      if (result?.status === "DEFER_REQUIRED") {
        if (result.verificationPending) return waitForVerification(result.reason, result.reasonCode);
        queueSession();
        progress(broker, record, { status: "DEFER_REQUIRED" });
        return null;
      }
      return result;
    } catch (error) {
      if (error.autoTradingPaused) {
        if (receipts.supersededEntry(broker.id, record)) {
          const result = { status: "CANCELLED", reason: "후속 청산 신호로 주문 송신 취소" };
          progress(broker, record, result);
          return result;
        }
        if (record.executionDeadline && Date.now() >= record.executionDeadline) {
          const result = { status: "EXPIRED", reason: "주문 송신 대기 중 유효시간 종료" };
          progress(broker, record, result);
          return result;
        }
        receipts.putDeferred(broker.id, record, deferredTtlMs);
        return null;
      }
      if (orderStatusUnknown(error)) {
        receipts.attempt(broker.id, record, "UNKNOWN");
        await reportUnknownOrder(broker, record, error);
        return { status: "UNKNOWN", orderStatusUnknown: true };
      }
      if (error?.accountVerificationFailed === true) {
        return waitForVerification("계좌 조회 실패 · 신호 유효기간 내 재확인", "ACCOUNT_QUERY_FAILED");
      }
      if (shouldDeferOrder(record, error)) {
        if (!retry) {
          const now = new Date();
          const transitionRetry = shouldRetryMarketTransition(record, error, now, broker);
          const deferred = queueSession(now.getTime());
          if (transitionRetry) receipts.markMarketTransitionFailure(deferred.key, orderAttemptKey(record, now), error, now.getTime());
          else receipts.markDeferredFailure(deferred.key, error);
          progress(broker, record, { status: "DEFER_REQUIRED" });
        }
        return null;
      }
      if (broker.tracker.list().some((order) => order.requestId === record.requestId)) {
        await reportError("주문 접수 후 후속 처리 실패 · 재주문 안 함", error, record);
        return { status: "ACCEPTED" };
      }
      const action = record.payload.action === "BUY" ? "매수" : "매도";
      await send(channels.execution, formatUncreatedOrder(brokerAccountLabel(broker), record, {
        title: "주문 실패",
        reason: "계좌 조회 또는 주문 요청 실패",
      }));
      await reportError(`${broker.label} 자동 ${action} 실패`, error, record);
      progress(broker, record, { status: "BLOCKED", reason: "계좌 조회 또는 주문 요청 실패 · 시스템상태 확인 필요" });
      return { status: "BLOCKED" };
    }
  }

  async function retryDeferred(now = new Date(), selected = brokers, side = "") {
    const queued = receipts.listDeferred().filter(item => selected.some(broker => broker.id === item.brokerId)
      && (!side || item.record.payload.action === side))
      .sort((a, b) => Number(b.record.payload.action === "SELL") - Number(a.record.payload.action === "SELL"));
    for (const deferred of queued) {
      const broker = brokers.find((item) => item.id === deferred.brokerId);
      if (!broker) continue;
      const blockedMode = modeBlock(broker, deferred.record);
      if (blockedMode) { receipts.removeDeferred(deferred.key); progress(broker, deferred.record, { status: "NO_ACTION", reason: blockedMode }); continue; }
      if (manualOnly(broker, deferred.record.payload?.ticker)) {
        receipts.removeDeferred(deferred.key);
        progress(broker, deferred.record, { status: "SKIPPED_MANUAL_ONLY", reason: "수동 전용 종목 · 기존 예약도 실행 제외" });
        continue;
      }
      const action = deferred.record.payload.action === "SELL" ? "매도" : "매수";
      // Also clamp queues written by older versions; a retry never renews permission.
      if (Number.isFinite(deferred.record.executionDeadline)) {
        deferred.expiresAt = Math.min(deferred.expiresAt, deferred.record.executionDeadline);
      }
      if (deferred.expiresAt <= now.getTime()) {
        if (!readOnly && queueSignalRecheck(receipts, broker, deferred.record, now)) continue;
        receipts.removeDeferred(deferred.key);
        receipts.signal(deferred.record, deferred.brokerId, { status: "EXPIRED", reason: "예약 유효시간 종료 · 새 신호 필요" });
        void refreshLifecycleCards();
        continue;
      }
      if (!receipts.autoTrading()) continue;
      const record = structuredClone(deferred.record);
      record.executionDeadline = deferred.expiresAt;
      if (deferred.kind === "REVIEW") {
        if (deferred.nextAttemptAt > now.getTime()) continue;
        const scheduleRecord = record.payload.action === "BUY"
          ? { ...record, risk: { ...record.risk, verdict: approvedEntryVerdict(record) } } : record;
        if (shouldDelayOrder(scheduleRecord, now, broker)) continue;
        const item = receipts.state.inbox[record.requestId] ||= { record,
          expiresAt: deferred.expiresAt, completed: brokers.filter(b => b.id !== broker.id).map(b => b.id) };
        (item.reviewRecords ||= {})[broker.id] = record;
        item.completed = item.completed.filter(id => id !== broker.id);
        receipts.write(); // Persist handoff before removing the queue entry.
        receipts.removeDeferred(deferred.key);
        await processInboxBroker(item, broker);
        continue;
      }
      const verificationPending = deferred.kind === "VERIFY";
      if (verificationPending && deferred.nextAttemptAt > now.getTime()) continue;
      if (!verificationPending && shouldDelayOrder(record, now, broker)) continue;
      const attemptKey = orderAttemptKey(record, now);
      if (!verificationPending) {
        if (!deferredOrderAttemptDue(deferred, attemptKey, now.getTime())) continue;
        receipts.markDeferredAttempt(deferred.key, attemptKey);
      }
      try {
        const result = await execute(broker, record);
        if (result?.status === "DEFER_REQUIRED") {
          if (result.verificationPending) receipts.markVerificationFailure(deferred.key, new Error(result.reason || "이전 주문 종료 확인 대기"), now.getTime());
          else receipts.markDeferredOrder(deferred.key);
          continue;
        }
        receipts.removeDeferred(deferred.key);
      } catch (error) {
        if (error.autoTradingPaused) {
          receipts.markDeferredOrder(deferred.key);
          continue;
        }
        if (orderStatusUnknown(error)) {
          receipts.removeDeferred(deferred.key);
          await reportUnknownOrder(broker, record, error);
          continue;
        }
        if (error?.accountVerificationFailed === true) {
          const pending = receipts.markVerificationFailure(deferred.key, error, now.getTime());
          if (pending?.verificationAttempts === 3) await reportError(`${broker.label} 보유 확인 반복 실패`, error, record);
          continue;
        }
        if (shouldDeferOrder(record, error)) {
          if (shouldRetryMarketTransition(record, error, now, broker)) {
            const pending = receipts.markMarketTransitionFailure(deferred.key, attemptKey, error, now.getTime());
            if (pending) void refreshLifecycleCards();
          } else {
            receipts.markDeferredOrder(deferred.key, attemptKey);
            receipts.markDeferredFailure(deferred.key, error);
          }
          continue;
        }
        if (verificationPending && record.accountVerified === true) receipts.markDeferredOrder(deferred.key, attemptKey);
        receipts.markDeferredFailure(deferred.key, error);
        await send(channels.execution, formatUncreatedOrder(brokerAccountLabel(broker), record, {
          title: `예약 ${action} 실패`,
          reason: "계좌 조회 또는 주문 요청 실패",
        }));
        await reportError(`${broker.label} 예약 ${action} 재시도 실패`, error, record);
      }
    }
  }

  async function currentSignalPrice(broker, payload) {
    if (signalExchange(payload.exchange) === "KRX") {
      return (await broker.domesticClient.getDomesticQuote({ symbol: payload.ticker })).currentPrice;
    }
    if (payload.action === "SELL" && ((selectiveBroker(broker) && broker.strategy.id === DAILY)
      || planEntry(broker, payload).entry?.manualExitPlan)) {
      // A fallback can trigger a stop, but never masquerades as the owning broker's execution quote.
      return managedStopPrice(await broker.overseasClient.getUsOrderBook({
        exchange: signalExchange(payload.exchange), symbol: payload.ticker, timeZone: broker.strategy?.quoteTimeZone || "America/New_York",
      }));
    }
    return (await broker.overseasClient.getUsQuote({
      exchange: signalExchange(payload.exchange), symbol: payload.ticker,
    })).currentPrice;
  }

  async function checkManagedStops(selected = brokers) {
    for (const broker of selected) {
      let queryError = null;
      let checked = 0;
      let incomplete = false;
      let ownedCount = 0;
      const outageKey = `stop-monitor:${broker.id}:${broker.environment}`;
      const incident = stopMonitorOutages.get(outageKey) || { unresolved: new Set(), startedAt: Date.now(), recoveredAt: null, notified: false };
      const unresolved = incident.unresolved;
      const orders = broker.tracker.list();
      if (!manualExits && selectiveBroker(broker) && strategyState(broker).initialBudgetKrw && selectiveSessionOpen("SELL", Date.now(), broker.strategy.id, broker.overnightSellEnabled, broker)) {
        try {
          const balances = broker.overseasClient.getUsBalances ? await broker.overseasClient.getUsBalances() : [await broker.overseasClient.getUsBalance()];
          const held = orders.find(o => o.strategyId === broker.strategy.id && o.entryType === "PAPER_ENTRY");
          const cash = await broker.overseasClient.getUsCash({ exchange: held?.exchange || "ND", symbol: held?.symbol || "AAPL", price: held?.fillPrice || 1 });
          const fx = cash.usdExchangeRate || (broker.overseasClient.getUsdExchangeRate && await broker.overseasClient.getUsdExchangeRate());
          markSelectiveLoss(orders, balances.flatMap(b => b.holdings), fx, strategyState(broker), broker.strategy);
          receipts.write();
        } catch (error) { queryError ||= error; }
      }
      const symbols = new Map(orders.filter(order => order.entryType && !order.managementRetired).map(order => [`${order.market}:${order.symbol}`, order]));
      for (const key of [...unresolved]) if (!symbols.has(key)) unresolved.delete(key);
      for (const order of symbols.values() as Iterable<any>) {
        if (manualOnly(broker, order.symbol)) { unresolved.delete(`${order.market}:${order.symbol}`); continue; }
        const payload = { ticker: order.symbol, exchange: order.market, action: "SELL", koreanName: order.koreanName, name: order.name };
        if (!managedPosition(broker.tracker.list(), payload, broker.environment).quantity) {
          unresolved.delete(`${order.market}:${order.symbol}`); continue;
        }
        const explicit = planEntry(broker, payload);
        if (explicit.entry?.manualExitPlan) {
          ownedCount++;
          const key = `${order.market}:${order.symbol}`;
          if (readOnly || !receipts.autoTrading()) continue;
          const closed = shouldDelayOrder({ payload, risk: { verdict: "PAPER_EXIT" } }, new Date(), broker);
          let dailyFailed = false;
          try { await observeDailyStop(broker, explicit.entry); }
          catch (error) { dailyFailed = true; queryError ||= error; unresolved.add(key); }
          if ((payload.exchange === "KRX" || broker.environment === "mock") && closed) continue;
          try {
            const account = await accountContext(broker, { payload }, maxOpenPositions, { positionOnly: true });
            if (!Number.isSafeInteger(account.currentPositionQuantity) || account.currentPositionQuantity < explicit.position.quantity) throw Error("지정 관리 수량보다 실제 잔고가 적음 · 수동 매매/체결 대조 필요");
            const book = payload.exchange === "KRX" ? null : await managedStopQuote(broker, payload);
            const price = book ? managedStopPrice(book) : await currentSignalPrice(broker, payload);
            if (!Number.isFinite(price) || price <= 0) throw Error("수동 관리 최신 가격 확인 필요");
            checked++; if (!dailyFailed) unresolved.delete(key);
            const target = managedExitRecord(broker, receipts, payload, price, Date.now(), book);
            if (target) await executeOrDefer(broker, target);
          } catch (error) { queryError ||= error; unresolved.add(key); }
          continue;
        }
        if (selectiveBroker(broker) && selectiveSessionOpen("SELL", Date.now(), broker.strategy.id, broker.overnightSellEnabled, broker) && !readOnly && receipts.autoTrading()) {
          try {
            const book = broker.strategy.id === DAILY ? await managedStopQuote(broker, payload) : null;
            const price = book ? managedStopPrice(book) : await currentSignalPrice(broker, payload);
            const target = managedExitRecord(broker, receipts, payload, price, Date.now(), book);
            if (target && (broker.environment === "mock" || target.source === "LOCAL_LIVE_STOP" || !book?.source?.startsWith("KIS:"))) await executeOrDefer(broker, target);
          } catch (error) { queryError ||= error; }
        }
        if (broker.protectionEnabled && !shouldDelayOrder({ payload, risk: { verdict: "PAPER_EXIT" } }, new Date(), broker)) {
          try {
            const result = await ensureProtection(broker, receipts, payload, () => !readOnly && receipts.autoTrading()
              && !shouldDelayOrder({ payload, risk: { verdict: "PAPER_EXIT" } }, new Date(), broker));
            if (result.status === "UNPROTECTED") await reportError(`${broker.label} 증권사 보호 미적용`, new Error(result.reason));
            if (result.targets?.some(o => o.status === "REJECTED_COOLDOWN")) await reportError(`${broker.label} TP 사전 주문 미접수`, new Error("증권사 거절된 TP 등록 재확인 필요 · SL만 등록된 상태를 SL/TP 완료로 표시하지 않습니다."));
            const fallback = result.targets?.find(o => o.status === "SERVER_MONITORED");
            const entry = fallback && broker.tracker.list().find(o => o.requestId === fallback.entryRequestId);
            if (entry && !entry.targetModeNotified) {
              try {
                await send(channels.system, { text: `ℹ️ **${brokerAccountLabel(broker)} TP 서버 감시 전환**\n${formatInstrumentLabel(payload)} · SL 유지 · TP 사전 주문 가능 수량 부족\n등록되지 않은 TP는 30초 주기로 감시합니다. 목표 도달 시 SL 취소 완료 확인 → 부분매도 → 잔량 SL 재등록 순서입니다.\n서버 중단 시 TP는 실행되지 않습니다. 취소·체결 사이 보호 공백이 있으며, 정규장 밖 매도 후 STOP 재등록은 다음 정규장까지 기다립니다.` });
                broker.tracker.record({ ...entry, targetModeNotified: true });
              } catch (error) { console.warn("TP 감시 전환 알림 재시도:", String(error.message || error)); }
            }
            if (result.order) { void requestOrderReports(); if (orderNeedsPortfolioSync(result.order)) void requestPortfolioSync(); }
          } catch (error) { queryError ||= error; await reportError(`${broker.label} 증권사 보호주문 확인 필요`, error); }
        }
        const freshOrders = broker.tracker.list();
        const owned = managedPosition(freshOrders, payload, broker.environment);
        const symbolKey = `${order.market}:${order.symbol}`;
        if (!owned.quantity) { unresolved.delete(symbolKey); continue; }
        ownedCount++;
        const marketClosed = shouldDelayOrder({ payload, risk: { verdict: "PAPER_EXIT" } }, new Date(), broker);
        if (marketClosed && broker.environment === "live" && selectiveBroker(broker) && broker.strategy.id === DAILY && !readOnly && receipts.autoTrading()) {
          if (!isUsOrderSession() && !isUsOvernightSession() && !isUsOvernightSession(new Date(), "KIS")) continue;
          // Never infer overnight execution support from a quote. A fresh quote may
          // latch an exit; the existing session gate still prevents order submission.
          let stopPrice, book;
          try {
            book = await managedStopQuote(broker, payload);
            stopPrice = managedStopPrice(book);
          } catch (error) { queryError ||= error; unresolved.add(symbolKey); }
          if (stopPrice !== undefined) {
            checked++; unresolved.delete(symbolKey);
            try {
              const target = managedExitRecord(broker, receipts, payload, stopPrice, Date.now(), book);
              if (target?.source === "LOCAL_LIVE_STOP") await executeOrDefer(broker, target);
            } catch (error) { queryError ||= error; await reportError(`${broker.label} 손절 이탈 기록·청산 대기 실패`, error); }
          }
          const entry = broker.tracker.list().find(o => o.requestId === owned.entryRequestId);
          if (entry && !entry.overnightCoverageNotified) {
            await send(channels.system, { text: `⚠️ **${brokerAccountLabel(broker)} 시간외 보호 공백**\n${formatInstrumentLabel(payload)} · 현재 API 매도 가능 세션이 아닙니다. 최신 시세로 확인된 손절 이탈은 기록해 다음 매도 가능 세션에 잔량을 재확인합니다. 시세 미확인 구간의 이탈 감지·즉시 매도·손절가 체결은 보장하지 않습니다.` });
            broker.tracker.record({ ...entry, overnightCoverageNotified: true });
          }
          continue; // Closed-session recovery must use fresh quotes, not an undated last price.
        }
        // Finish a read-only recovery check even if the outage crossed market close.
        // Daily local monitoring above does not imply overnight execution support.
        if (marketClosed && !stopMonitorOutages.has(outageKey)) continue;
        try {
          const account = await accountContext(broker, { payload }, maxOpenPositions, { positionOnly: true });
          if (!Number.isInteger(account.currentPositionQuantity) || account.currentPositionQuantity < owned.quantity) {
            incomplete = true;
            await reportError(`${broker.label} 자동매매 보유 기록 대조 필요`,
              new Error("실제 잔고가 자동매매 기록보다 적습니다. 기록을 임의로 청산 처리하지 않으며 해당 종목 신규 주문을 차단합니다."), { payload });
            continue;
          }
          if (!Number.isFinite(owned.stopPrice) || !(owned.stopPrice > 0)) { checked++; unresolved.delete(symbolKey); continue; }
          const price = await currentSignalPrice(broker, payload);
          if (!Number.isFinite(price) || price <= 0) throw new Error("유효한 현재가 없음");
          checked++;
          unresolved.delete(symbolKey);
          if (!marketClosed && price <= owned.stopPrice) {
            if (broker.environment === "mock" && !readOnly && receipts.autoTrading() && owned.entryRequestId && owned.entryAt > 0
              && freshOrders.find(o => o.requestId === owned.entryRequestId)?.strategyId !== DAILY) {
              const entry = freshOrders.find(item => item.requestId === owned.entryRequestId);
              const previous = freshOrders.filter(item => item.source === "LOCAL_STOP_GUARD"
                && item.positionEntryRequestId === owned.entryRequestId);
              // Terminal residuals get a new id; pending/uncertain submissions retain the same durable id across restarts.
              const generation = previous.filter(item => ["CANCELLED", "REJECTED", "EXPIRED"].includes(item.status)).length;
              const record = { requestId: `${owned.entryRequestId}:local-stop:${generation}`, receivedAt: new Date().toISOString(),
                source: "LOCAL_STOP_GUARD", positionEntryRequestId: owned.entryRequestId,
                evaluationIssues: [...new Set([...(entry?.evaluationIssues || []),
                  ...(entry?.policyVersion !== POLICY_VERSION ? ["보유 중 손절 정책 변경 · 기존 전략과 직접 비교 제외"] : [])])],
                payload: { ...payload, timeframe: owned.timeframe, type: "모의계좌 손절선 이탈", price, sl: owned.stopPrice },
                outcome: { decision: "EXIT_IF_FILLED", signal: { signalCode: "EXIT_CRASH" } },
                risk: { verdict: "PAPER_EXIT", reason: "모의 자동매매 보유분의 저장 손절선 이탈 · 주문 직전 재확인" } };
              await executeOrDefer(broker, record);
            } else await reportError(`${broker.label} 손절 기준 이탈 · 보유 확인 필요`,
              new Error(selectiveBroker(broker) && receipts.autoTrading() && !readOnly
                ? "저장 손절선 이탈 · 보호주문 및 청산 체결 대사 진행 중이며 아직 청산 완료로 간주하지 않습니다."
                : "저장된 손절 기준 이하입니다. 자동매매 OFF·읽기전용·지원되지 않는 보호 정책은 자동 청산하지 않습니다."), { payload });
          }
        } catch (error) { queryError ||= error; unresolved.add(symbolKey); }
      }
      if (queryError) {
        if (!stopMonitorOutages.has(outageKey)) console.warn(`${brokerAccountLabel(broker)} 손절 감시 조회 재확인:`, String(queryError.message || queryError).slice(0, 1000));
        incident.recoveredAt = null;
        stopMonitorOutages.set(outageKey, incident); // Health becomes unhealthy immediately, independently of Discord debounce.
        // One account outage, not a separate incident for every holding or changing error message.
        if (Date.now() - incident.startedAt >= 60_000 && errorReportDue(errorReports.get(outageKey))) {
          try {
            await send(channels.system, { text: `⚠️ **${brokerAccountLabel(broker)} 손절 감시 조회 장애**\n일부 또는 전체 보유종목의 잔고·현재가 조회가 1분 이상 안정적으로 복구되지 않았습니다.\n**사유**: ${String(queryError.message || queryError).slice(0, 1000)}\n30초 주기 재확인${broker.id === "KIS" ? " · 인증 재발급 최소 61초 간격" : ""}.\n이 알림은 조회 장애이며 매도 주문 실패가 아닙니다. 연속 정상 조회 확인 후 다시 알립니다.` });
            incident.notified = true;
            errorReports.set(outageKey, Date.now());
          } catch (error) { console.error("손절 감시 장애 알림 실패:", error.message); }
        }
      } else if (stopMonitorOutages.has(outageKey)) {
        if (checked < ownedCount || incomplete || unresolved.size > 0) { incident.recoveredAt = null; continue; }
        if (ownedCount) {
          incident.recoveredAt ??= Date.now();
          if (Date.now() - incident.recoveredAt < 30_000) continue;
        }
        try {
          if (incident.notified) await send(channels.system, { text: `✅ **${brokerAccountLabel(broker)} 손절 감시 조회 ${ownedCount ? "복구" : "장애 해제"}**\n${ownedCount ? `감시 대상 ${checked}종목 전체의 잔고·현재가 조회를 30초 이상 간격의 연속 점검에서 확인했습니다.` : "현재 자동매매 관리 보유분이 없어 감시 대상이 해소됐습니다."} 매도 체결이나 증권사 보호주문 등록을 뜻하지 않습니다.` });
          errorReports.delete(outageKey);
          stopMonitorOutages.delete(outageKey);
          console.info(`${brokerAccountLabel(broker)} 손절 감시 조회 상태 정상화`);
        } catch (error) { console.error("손절 감시 복구 알림 실패:", error.message); }
      }
    }
  }

  async function checkInvalidations(now = new Date(), selected = brokers) {
    if (manualExits) return;
    if (!receipts.autoTrading()) return;
    for (const pending of receipts.listInvalidations().filter(item => selected.some(broker => broker.id === item.brokerId))) {
      const broker = brokers.find((item) => item.id === pending.brokerId);
      if (broker && selectiveBroker(broker) && broker.strategy.id !== DAILY) { receipts.removeInvalidation(pending.key); continue; }
      if (broker && manualOnly(broker, pending.record.payload.ticker)) { receipts.removeInvalidation(pending.key); continue; }
      if (!broker) {
        receipts.removeInvalidation(pending.key);
        continue;
      }
      let currentPrice = null;
      let reason = invalidationExitReason(pending, currentPrice, now.getTime());
      if (!reason) {
        try {
          currentPrice = broker.strategy?.id === DAILY
            ? managedStopPrice(await broker.overseasClient.getUsOrderBook({ exchange: signalExchange(pending.record.payload.exchange), symbol: pending.record.payload.ticker, timeZone: broker.strategy.quoteTimeZone }))
            : await currentSignalPrice(broker, pending.record.payload);
          reason = invalidationExitReason(pending, currentPrice, now.getTime());
        } catch (error) {
          await reportError(`${broker.label} 진입 무효 가격 조회 실패`, error, pending.record);
          continue;
        }
      }
      if (!reason) continue;
      const account = await accountContext(broker, pending.record, maxOpenPositions);
      if (!account.hasExistingPosition) {
        receipts.removeInvalidation(pending.key);
        continue;
      }
      const owned = managedPosition(broker.tracker.list(), pending.record.payload, broker.environment);
      if (!owned.quantity || !sameTimeframe(owned.timeframe, pending.record.payload.timeframe)
        || (pending.entryRequestId && pending.entryRequestId !== owned.entryRequestId)) {
        receipts.removeInvalidation(pending.key);
        continue;
      }
      const record = structuredClone(pending.record);
      record.requestId = pending.guardRequestId;
      record.receivedAt = now.toISOString();
      record.source = "ENTRY_INVALIDATION_GUARD";
      if (broker.strategy?.id === DAILY) delete record.executionDeadline; // New verified exit, not a replay of the expired intake window.
      record.payload.action = "SELL";
      record.payload.type = reason;
      if (Number.isFinite(currentPrice)) record.payload.price = currentPrice;
      record.outcome = { decision: "EXIT_IF_FILLED", signal: { signalCode: "ENTRY_INVALIDATION_GUARD" } };
      record.risk = { verdict: "PAPER_EXIT", reason };
      const order = await executeOrDefer(broker, record);
      if (order || broker.tracker.list().some((item) => item.requestId === pending.guardRequestId)) {
        receipts.removeInvalidation(pending.key);
      }
    }
  }

  async function processLifecycle(record, lifecycleBrokers = brokers) {
    if (lifecycleBrokers.every(b => selectiveBroker(b) && b.strategy.id !== DAILY) && ["WAIT", "KEEP", "REVIEW_PARTIAL_EXIT"].includes(record.risk?.verdict)) return true;
    if (lifecycleBrokers.every(b => b.strategy?.id === DAILY)) {
      const code = record.outcome?.signal?.signalCode || "UNKNOWN";
      if (["MOMENTUM_BUY", "MOMENTUM_SELL"].includes(code)) {
        record.risk = { ...record.risk, reason: "모멘텀 별도 전략 · 전용 SL/TP 운영 승인 전 검토 알림, 추세 보유와 혼용 안 함" };
        return true; // The shared signal card records both accounts; do not send duplicate per-broker notices.
      }
      if (["PULLBACK_TIMING", "PEG_PULLBACK", "PEG_REBREAK"].includes(code) || record.outcome?.decision === "INFO_ONLY") {
        record.risk = { ...record.risk, reason: ["PULLBACK_TIMING", "PEG_PULLBACK", "PEG_REBREAK"].includes(code)
          ? "지표 타점 정보 반영 · 독립 신규 진입 지시 아님, 기존 유효 후보만 가격 재검사"
          : "지표 관찰 정보 반영 · 확정 매매 신호로 승격하지 않음" };
        return true; // The persisted signal card is the observation record; no second watchlist.
      }
    }
    if (record.risk?.verdict === "WAIT") {
      let stored = 0;
      for (const broker of lifecycleBrokers) {
        const account = await accountContext(broker, record, maxOpenPositions);
        if (!account.hasExistingPosition) continue;
        const owned = managedPosition(broker.tracker.list(), record.payload, broker.environment);
        if (!owned.quantity || !sameTimeframe(owned.timeframe, record.payload.timeframe) || positionSignalBlock(record, owned)) continue;
        if (broker.strategy?.id === DAILY && broker.tracker.list().find(o => o.requestId === owned.entryRequestId)?.signalBarTime !== record.payload.bar_time) continue;
        const entryPrice = owned.averagePrice || record.outcome?.state?.entrySignalPrice || record.payload.price;
        if (!Number.isFinite(entryPrice) || entryPrice <= 0) continue;
        const invalidation = receipts.putInvalidation(broker.id, record, entryPrice);
        if (broker.strategy?.id === DAILY) {
          const close = rthBarClose(record.payload.bar_time, record.payload.timeframe);
          if (!close) { receipts.removeInvalidation(invalidation.key); continue; }
          invalidation.expiresAt = close + 30 * 60_000;
        }
        invalidation.entryRequestId = owned.entryRequestId;
        receipts.write();
        stored += 1;
      }
      await send(channels.system, { text: stored
        ? `⏳ **진입 무효 감시 시작**\n**종목**: ${formatInstrumentLabel(record.payload)}\n30초 간격 -3% 감시 · 확인/만료 대기 · ${record.strategyId === DAILY ? "일봉 마감 후" : "무효 수신 후"} 30분 초과 시 전량청산 대상`
        : `ℹ️ **진입 무효 수신**\n**종목**: ${formatInstrumentLabel(record.payload)}\n보유 계좌가 없어 감시를 시작하지 않았습니다.` });
      return true;
    }
    if (record.risk?.verdict === "KEEP") {
      let cleared = 0;
      for (const broker of lifecycleBrokers) cleared += receipts.clearInvalidations(record, broker.id);
      await send(channels.system, { text: `✅ **진입 확정 수신**\n**종목**: ${formatInstrumentLabel(record.payload)}\n${cleared ? "일치하는 진입 무효 감시를 해제했습니다." : "일치하는 진입 무효 감시 없음 · 보유 상태 변경 없음."}` });
      return true;
    }
    if (record.risk?.verdict === "REVIEW_PARTIAL_EXIT") {
      const timeframe = normalizedTimeframe(record.payload.timeframe);
      for (const broker of lifecycleBrokers) {
        const account = await accountContext(broker, record, maxOpenPositions);
        if (broker.strategy?.id === DAILY) {
          const owned = managedPosition(broker.tracker.list(), record.payload, broker.environment);
          account.currentPositionQuantity = sameTimeframe(owned.timeframe, record.payload.timeframe)
            && owned.family === "TREND" ? owned.quantity : 0;
          account.hasExistingPosition = account.currentPositionQuantity > 0;
        }
        const advice = momentumExitRecommendation(account, record.payload);
        const range = advice?.range ? `${advice.range[0] * 100}~${advice.range[1] * 100}%` : "판단 보류";
        const suggested = advice?.ratio === null || !advice ? "수익률 확인 필요"
          : `${advice.ratio * 100}% · ${advice.quantity}주`;
        await send(channels.order, {
          embed: {
            title: `📉 ${brokerAccountLabel(broker)} 상승 모멘텀 종료 검토`,
            color: 0x5865f2,
            description: [
              `**종목**: ${formatInstrumentLabel(record.payload)}`,
              `**신호**: ${record.payload.action || "SELL"} · ${timeframe === "1D" ? "일봉" : timeframe === "240" ? "4시간봉" : record.payload.timeframe} · ${record.outcome?.signal?.signalCode || "MOMENTUM_UP_ENDED"}`,
              `**현재 상태**: ${advice?.label || "보유 없음"}${Number.isFinite(advice?.profitRate) ? ` · ${advice.profitRate.toFixed(2)}%` : ""}`,
              `**MD 권장 범위**: ${range}`,
              `**일봉 반영 제안**: ${suggested}`,
            ].join("\n"),
            footer: { text: "자동 주문은 생성하지 않습니다" },
          },
        });
      }
      return true;
    }
    if (record.risk?.verdict === "PAPER_EXIT" && record.outcome?.decision === "EXIT_IF_FILLED") {
      for (const broker of lifecycleBrokers) receipts.clearInvalidations(record, broker.id);
    }
    return false;
  }

  async function processApproval(message) {
    if (!await acceptsOwnerMessage(message, [channels.order])) return false;
    const command = parseBuyApprovalCommand(message.content);
    if (!command.matched) return false;
    if (manualExits) { await message.reply(MODE_REASON); return true; }
    if (readOnly) {
      await message.reply("읽기 전용 계좌 점검 중이므로 주문 승인을 실행하지 않습니다.");
      return true;
    }
    if (command.ambiguous) {
      await message.reply("계좌 선택이 애매합니다. `둘다`, `키움만`, `한투만`, `안 사` 중 하나로 말해 주세요.");
      return true;
    }
    const pending = receipts.findPending({ ticker: command.ticker, messageId: message.reference?.messageId || "" })
      || (!command.ticker && !message.reference?.messageId ? receipts.findPending() : null);
    if (!pending) {
      await message.reply("승인할 BUY가 하나로 특정되지 않습니다. 승인 대기 메시지에 답장하거나 종목코드를 함께 적어 주세요.");
      return true;
    }
    if (command.action === "CANCEL") {
      receipts.signal(pending.record).declined = true;
      for (const broker of brokers) progress(broker, pending.record, { status: "CANCELLED", reason: "사용자 BUY 승인 거부" });
      receipts.removePending(pending.key);
      await send(channels.execution, formatUncreatedOrder(accountSummary(), pending.record, {
        title: "사용자 BUY 승인 거부",
        reason: "사용자가 BUY 승인을 거부했습니다.",
      }));
      await message.reply(`BUY 승인을 거부했습니다: ${formatInstrumentLabel(pending.record.payload)}`);
      return true;
    }
    const allowedBrokerIds = pending.brokerIds || command.brokers;
    const selected = brokers.filter((broker) => command.brokers.includes(broker.id) && allowedBrokerIds.includes(broker.id));
    if (!selected.length) {
      await message.reply(entryAllocation ? "선택한 계좌는 이 신호에 배정·승인된 계좌가 아닙니다. 카드의 배정 계좌를 확인하세요." : "선택한 증권사 실행기가 연결되어 있지 않습니다.");
      return true;
    }
    const approved = structuredClone(pending.record);
    approved.executionDeadline = approved.executionDeadlineKind === "EXPLICIT" && Number.isFinite(approved.executionDeadline)
      ? Math.min(approved.executionDeadline, pending.expiresAt) : pending.expiresAt;
    approved.executionDeadlineKind = "APPROVAL";
    if (approved.risk?.verdict === "BUY_PENDING_APPROVAL") approved.risk = { verdict: approvedEntryVerdict(approved), reason: "사용자 BUY 승인" };
    for (const broker of selected) receipts.putDeferred(broker.id, approved, deferredTtlMs);
    receipts.signal(pending.record).approvalClosed = true;
    for (const broker of brokers.filter(broker => !selected.includes(broker))) {
      progress(broker, pending.record, { status: "NO_ACTION", reason: "승인 시 선택되지 않은 계좌 · 주문 안 함" });
    }
    receipts.removePending(pending.key);
    const jobs = selected.map(broker => brokerWork(broker, async () => {
      try {
        const deferred = receipts.putDeferred(broker.id, approved, deferredTtlMs);
        const result = await executeOrDefer(broker, structuredClone(approved), { manual: true, retry: true });
        if (result && result.status !== "DEFER_REQUIRED") receipts.removeDeferred(deferred.key);
      } catch (error) {
        await reportError(`${broker.label} 승인 주문 실패`, error, pending.record);
      }
    }));
    await message.reply(`승인 접수: ${selected.map(broker => broker.label).join("·")} · 실제 접수·체결 결과는 같은 카드에서 갱신합니다.`);
    await Promise.all(jobs);
    await refreshLifecycleCards();
    return true;
  }

  async function processMessage(message) {
    if (!shouldConsumeMessage(message, trusted)) return;
    const record = decodeSignalEmbed(message.embeds?.[0]);
    if (!record || !readOnlySignalAllowed(record, readOnly)) return;
    const receivedAt = new Date(record.receivedAt).getTime();
    if (!Number.isFinite(receivedAt) || Date.now() - receivedAt > maxAgeMs || receivedAt > Date.now() + 60_000) return;
    const windows = brokers.filter(b => selectiveBroker(b)).map(b => strategyWindow(b, record)).filter(Boolean);
    const window = windows.length ? { expires: Math.max(...windows.map(w => w.expires)) } : null;
    const item = receipts.receive(record, message.id, Math.max(maxAgeMs, window ? window.expires - receivedAt : 0));
    if (item) {
      // New exits invalidate queued buys immediately, even while that broker is waiting for an API response.
      for (const broker of manualExits ? [] : brokers) {
        if (broker.strategy?.id === DAILY && normalizedTimeframe(record.payload.timeframe) !== "1D") continue;
        const invalidated = selectiveBroker(broker) && ["ENTRY_INVALIDATED", "ENTRY_EXPIRED"].includes(record.outcome?.signal?.signalCode);
        receipts.rememberExit(broker.id, invalidated ? { ...record, payload: { ...record.payload, action: "SELL" }, risk: { verdict: "PAPER_EXIT" } } : record);
      }
      if (window) await retryInbox(); // A newly arrived candidate must not jump ahead of the collected batch.
      else await processInbox(item);
    }
  }

  async function processInbox(item) {
    await Promise.all(brokers.map(broker => brokerWork(broker, () => processInboxBroker(item, broker), `inbox:${item.record.requestId}`)));
    await retryApprovalCards();
  }

  async function processInboxBroker(item, broker) {
    if (item.completed.includes(broker.id)) return;
    const record = structuredClone(item.reviewRecords?.[broker.id] || item.record);
    if (manualExits || planEntry(broker, record.payload).entry?.manualExitPlan) {
      progress(broker, record, { status: "NO_ACTION", reason: MODE_REASON });
      receipts.completeBroker(item, broker.id); return;
    }
    if (broker.strategy?.id === DAILY && normalizedTimeframe(record.payload.timeframe) !== "1D" && !legacyMockExit(broker, record)) {
      progress(broker, record, { status: "SKIPPED_TIMEFRAME", reason: "일봉 전용 · 시간봉 불일치로 미적용" });
      receipts.completeBroker(item, broker.id); return;
    }
    if (manualOnly(broker, record.payload?.ticker)) {
      progress(broker, record, { status: "SKIPPED_MANUAL_ONLY", reason: "수동 전용 종목 · 자동매매 제외" });
      receipts.completeBroker(item, broker.id); return;
    }
    if (selectiveBroker(broker) && record.risk?.verdict === "BUY_PENDING_APPROVAL" && receipts.autoTrading()) record.risk = { ...record.risk, verdict: approvedEntryVerdict(record) };
    if (selectiveBroker(broker) && !legacyMockExit(broker, record)) record.strategyId = broker.strategy.id;
    if (broker.strategy?.id === DAILY && ["ENTRY_INVALIDATED", "ENTRY_EXPIRED"].includes(record.outcome?.signal?.signalCode)
      && record.risk?.verdict === "PAPER_EXIT") {
      const owned = managedPosition(broker.tracker.list(), record.payload, broker.environment);
      if (owned.quantity && broker.tracker.list().find(o => o.requestId === owned.entryRequestId)?.signalBarTime !== record.payload.bar_time) {
        progress(broker, record, { status: "NO_ACTION", reason: "다른 진입 봉의 무효·만료 알림 · 현재 보유 청산 안 함" });
        receipts.completeBroker(item, broker.id); return;
      }
    }
    if (broker.strategy?.id === DAILY && record.payload.action === "CHECK" && record.outcome?.signal?.signalCode === "ENTRY_EXPIRED"
      && record.risk?.verdict === "PAPER_EXIT") record.payload.action = "SELL"; // v7: CHECK label, confirmed cancellation means exit if filled.
    const unsupported = unsupportedMarketResult(record);
    if (unsupported) {
      progress(broker, record, unsupported);
      receipts.completeBroker(item, broker.id);
      return;
    }
    const selectedWindow = selectiveBroker(broker) && (record.payload.action === "BUY"
      || (broker.strategy.id === DAILY && record.payload.action === "SELL")) ? strategyWindow(broker, record) : null;
    const expiresAt = selectedWindow?.expires ?? item.reviewRecords?.[broker.id]?.executionDeadline
      ?? Math.min(item.expiresAt, Date.parse(record.receivedAt) + maxAgeMs);
    if (selectedWindow && record.payload.action === "SELL" && Date.now() < selectedWindow.opens) return;
    if (selectedWindow && record.payload.action === "BUY") {
      receipts.state.selectiveBatches ||= {};
      const batchKey = `${broker.id}:${record.payload.bar_time}`;
      // Recompute from the original receipt: old next-session batches must not revive expired signals.
      receipts.state.selectiveBatches[batchKey] = broker.strategy.id === DAILY
        ? Math.max(selectedWindow.opens, Date.parse(record.receivedAt))
        : Math.min(receipts.state.selectiveBatches[batchKey] ?? Infinity,
          Math.max(selectedWindow.opens, Date.parse(record.receivedAt)) + 60000);
      receipts.write();
      if (Date.now() < Math.min(receipts.state.selectiveBatches[batchKey], expiresAt)) return;
    }
    record.executionDeadlineKind = record.executionDeadlineKind === "REVIEW" ? "REVIEW"
      : Number.isFinite(record.executionDeadline) ? "EXPLICIT" : "INTAKE";
    record.executionDeadline = Number.isFinite(record.executionDeadline) ? Math.min(record.executionDeadline, expiresAt) : expiresAt;
    record.source = "DISCORD_SIGNAL";
    try {
      if (expiresAt <= Date.now() || receipts.state.signals[record.requestId]?.declined || receipts.state.signals[record.requestId]?.approvalClosed) {
        if (!readOnly && !selectiveBroker(broker) && expiresAt <= Date.now() && queueSignalRecheck(receipts, broker, record)) {
          receipts.completeBroker(item, broker.id);
          return;
        }
        progress(broker, record, { status: expiresAt <= Date.now() ? "EXPIRED" : "CANCELLED", reason: "신호 유효시간 종료 또는 사용자 승인 결정 완료" });
        receipts.completeBroker(item, broker.id);
        return;
      }
      if (reviewPositionChanged(broker, record)) {
        progress(broker, record, { status: "CANCELLED", reason: "재검토 대상 보유분 종료 또는 변경 · 옛 신호 주문 안 함" });
        receipts.completeBroker(item, broker.id);
        return;
      }
      if (record.executionDeadlineKind === "REVIEW" && record.payload.action === "BUY"
        && Object.values(receipts.state.signals).some((s: any) => symbolKey(s.record.payload) === symbolKey(record.payload)
          && s.record.payload.action === "BUY" && Date.parse(s.record.receivedAt) > Date.parse(record.receivedAt))) {
        progress(broker, record, { status: "CANCELLED", reason: "후속 매수 신호 수신 · 옛 신호 재검토 취소" });
        receipts.completeBroker(item, broker.id);
        return;
      }
      try { [record.payload] = await enrichNames([record.payload]); } catch { /* 이름 조회 장애는 주문 처리를 막지 않습니다. */ }
      if (selectiveBroker(broker)) observeManagedTrail(broker, record);
      receipts.rememberExit(broker.id, record);
      if (receipts.supersededEntry(broker.id, record)) {
        progress(broker, record, { status: "CANCELLED", reason: "이후 청산 신호로 취소된 진입" });
        receipts.completeBroker(item, broker.id);
        return;
      }
      if (await processLifecycle(record, [broker])) {
        progress(broker, record, { status: "NO_ACTION", reason: record.risk?.reason || "관찰 상태 반영" });
        receipts.completeBroker(item, broker.id);
        return;
      }
      const pendingApproval = record.risk?.verdict === "BUY_PENDING_APPROVAL";
      const entry = (pendingApproval || ["PAPER_ENTRY", "PAPER_ADD"].includes(record.risk?.verdict)) && record.payload.action === "BUY";
      if (pendingApproval || (entry && buyApprovalRequiredForBroker(broker, record, receipts.autoTrading()))) {
        const result = await previewFor(broker, structuredClone(record));
        if (result.preview?.retryable) {
          progress(broker, record, { status: "DEFER_REQUIRED", reason: result.preview.reason, reasonCode: result.preview.reasonCode });
          return;
        }
        if (receipts.supersededEntry(broker.id, record) || receipts.state.signals[record.requestId]?.approvalClosed) {
          progress(broker, record, { status: "CANCELLED", reason: "계좌 확인 중 청산 신호 수신 또는 승인 결정 완료" });
          receipts.completeBroker(item, broker.id);
          return;
        }
        if (result.preview?.blocked) {
          progress(broker, record, { status: result.preview.skipStatus || "BLOCKED", reason: result.preview.reason });
          if (!result.preview.skipStatus && !skippedExistingEntry(record, result.preview)) await send(channels.execution,
            formatUncreatedOrder(brokerAccountLabel(broker), record, { title: "주문 차단", reason: result.preview.reason }));
        } else if (!receipts.state.signals[record.requestId]?.declined) {
          const previous: any = Object.values(receipts.state.pending).find((pending: any) => pending.record.requestId === record.requestId);
          const combined = { ...(previous?.record.requestId === record.requestId ? previous.previews : {}), [broker.id]: result };
          const pending = receipts.putPending(record, receipts.signal(record).messageId,
            Math.max(1, Math.min(approvalTtlMs, expiresAt - Date.now())), Object.keys(combined));
          pending.previews = combined;
          progress(broker, record, { status: "APPROVAL" });
        }
      } else {
        const result = await executeOrDefer(broker, structuredClone(record), { fromInbox: true });
        if (result?.verificationPending) return;
      }
      receipts.completeBroker(item, broker.id);
    } catch (error) {
      progress(broker, record, { status: "DEFER_REQUIRED", reason: "계좌 확인 실패 · 15초 주기 재확인" });
      await reportError(`${broker.label} 신호 처리 재시도 대기`, error, record);
    } finally {
      if (brokers.every(broker => item.completed.includes(broker.id))) {
        delete receipts.state.inbox[record.requestId];
        receipts.write();
      }
      void refreshLifecycleCards();
    }
  }

  async function retryApprovalCards() {
    for (const pending of Object.values(receipts.state.pending) as any[]) {
      const entry = receipts.signal(pending.record);
      entry.messageId ||= pending.messageId;
    }
    await refreshLifecycleCards();
  }

  async function retryInbox() {
    await Promise.all(brokers.map(broker => brokerWork(broker, async () => {
      await retryDeferred(new Date(), [broker], "SELL");
      const priority = item => {
        const r = item.record;
        if (r.outcome?.signal?.signalCode === "EXIT_CRASH") return 0;
        if (r.payload.action === "SELL") return r.risk?.verdict === "PAPER_PARTIAL_EXIT" ? 2 : 1;
        return r.outcome?.decision === "ADD_CANDIDATE" || r.risk?.verdict === "PAPER_ADD" ? 3 : 4;
      };
      const items = (Object.values(receipts.state.inbox) as any[])
        .sort((a, b) => selectiveBroker(broker) ? priority(a) - priority(b) || compareCandidates(a, b, broker.strategy)
          : Number(b.record.payload.action === "SELL") - Number(a.record.payload.action === "SELL"));
      for (const item of items) await processInboxBroker(item, broker);
      await retryDeferred(new Date(), [broker], "BUY");
    }, "inbox-recovery")));
    await retryApprovalCards();
  }

  async function processOwnerCommand(message) {
    if (!await acceptsOwnerMessage(message, [channels.system, channels.order])) return false;
    let management;
    try { management = parseManagementCommand(message.content); }
    catch (error) { await message.reply(error.message); return true; }
    if (management) {
      if (management.action === "list") {
        const lines = brokers.flatMap(broker => broker.tracker.list().filter(o => o.manualExitPlan && !o.managementRetired).flatMap(o => {
          const { position, entry } = planEntry(broker, { ticker: o.symbol, exchange: o.market });
          return position.quantity && entry?.requestId === o.requestId
            ? [`${broker.id} ${broker.environment} ${o.market}:${o.symbol} · 관리 잔량 ${position.quantity}주 · 손절 ${position.stopPrice}${o.manualExitPlan.indicator ? " (일봉 종가)" : " (장중 가격)"} · TP1 ${o.target1 || "미제공"} · TP2 ${o.target2 || "미제공"}${o.manualExitPlan.indicator ? ` · 단계 ${JSON.stringify(o.manualExitPlan.indicator.stages)}` : " · 단일 목표 전량 청산"}${o.localStopBreach ? " · 손절 이탈 확인/청산 대기" : ""}`] : [];
        }));
        await message.reply([`수동 지정 보유 · 서버 감시 ${!readOnly && receipts.autoTrading() ? "ON" : "OFF"}`, ...(lines.length ? lines : ["등록된 관리 보유 없음"]), "등록 수량만 관리합니다. 증권사 STOP 등록을 뜻하지 않습니다."].join("\n"));
        return true;
      }
      if (readOnly || !manualExits) { await message.reply("읽기 전용이 아닌 manual-exits 실행기에서만 관리 계획을 변경합니다."); return true; }
      const broker = brokers.find(b => b.id === management.brokerId && b.environment === management.environment);
      if (!broker) { await message.reply("이 실행기에 연결된 증권사·계좌 환경이 아닙니다."); return true; }
      await brokerWork(broker, async () => {
        let stored = false;
        try {
          const account = management.action === "remove" ? null
            : await accountContext(broker, { payload: management.payload }, maxOpenPositions, { positionOnly: true });
          const price = management.action === "remove" ? null : management.payload.exchange === "KRX"
            ? await currentSignalPrice(broker, management.payload) : managedStopPrice(await managedStopQuote(broker, management.payload));
          if (management.action === "indicator" && (!Number.isSafeInteger(account?.currentPositionQuantity) || account.currentPositionQuantity < planEntry(broker, management.payload).position.quantity)) throw Error("실제 잔고·관리 수량 대조 필요");
          const saved = management.action === "indicator"
            ? prepareIndicatorUpdate(broker, receipts, management.payload, management.indicator, message.id, Date.now(), account, price)
            : prepareManualPlan(broker, receipts, management, account, price, message.id);
          broker.tracker.record(saved);
          stored = true;
          for (const deferred of receipts.listDeferred().filter(d => d.brokerId === broker.id && d.record.positionEntryRequestId === saved.requestId)) {
            if (management.action === "remove" || deferred.record.manualPlanRevision !== saved.manualExitPlan.revision) receipts.removeDeferred(deferred.key);
          }
          await message.reply(management.action === "indicator"
            ? `${broker.id} ${broker.environment} ${saved.market}:${saved.symbol} 확정 일봉 정보 적용\n손절 ${saved.stopPrice} (정규장 일봉 종가 미만) · TP1 ${saved.target1 || "미제공"} · TP2 ${saved.target2 || "미제공"}\n1차 잔량 25%, 2차 남은 잔량 50%. 14선·21선과 단계 공유, 실제 체결 수량 기준 중복 방지. 비율은 계좌 운영값입니다. 새 트레일링 값은 지표 정보를 다시 등록해야 갱신됩니다. 감시 ${receipts.autoTrading() ? "ON" : "OFF"}.`
            : management.action === "remove"
            ? `${broker.id} ${broker.environment} ${saved.market}:${saved.symbol} 관리 해제 · 주식 매도/증권사 주문 취소 없음`
            : `${broker.id} ${broker.environment} ${saved.market}:${saved.symbol} 관리 ${management.action === "add" ? "등록" : "수정"}\n지정 잔량 ${planEntry(broker, management.payload).position.quantity}주 · 손절 ${saved.stopPrice} · 목표 ${saved.target1}\n두 가격 중 먼저 확인되는 조건에 지정 잔량 전량 청산. 자동매수·추매·임의 손절 변경 없음. 서버 감시 ${receipts.autoTrading() ? "ON · 다음 감시부터 적용" : "OFF · !account auto on 필요"}. 프로그램 종료 시 감시도 멈춥니다.`);
        } catch (error) { await message.reply(`${stored ? "관리 계획은 저장됨 · 후속 처리/응답 실패. !account manage list로 확인하세요" : "관리 계획 미변경"}: ${error.message}`); }
      });
      return true;
    }
    const command = accountCommand(message.content, executorName);
    if (!command) return false;
    if (command === "HELP") {
      await message.reply('확정 일봉 지표 등록·갱신: `!account indicator KIWOOM live NASDAQ:종목 {"date":"YYYY-MM-DD","timeframe":"1D","confirmed":true,"basis":"ENGINE","sl":손절가,"tp1":1차목표,"tp2":2차목표}`\n최초 관리 등록은 `"quantity":관리수량` 추가. 새 트레일링은 `"trail":가격`, 확정 14선/21선/최종청산은 `"event":"PARTIAL_1"`/`"PARTIAL_2"`/`"FINAL"`. 사진만 올렸다고 자동 적용되지는 않습니다. 기존 manage add/update는 별도의 단일 목표 전량 청산 방식입니다.');
      await message.reply("수동 보유 관리: `!account manage list`\n등록: `!account manage add KIWOOM live NASDAQ:AAPL 수량 손절 목표`\n수정: `!account manage update KIWOOM live NASDAQ:AAPL 손절 목표`\n해제: `!account manage remove KIWOOM live NASDAQ:AAPL`\n증권사 KIWOOM/KIS, 환경 live/mock, 국내 KRX:6자리코드. 목표가에 지정 잔량 전량 청산. 등록은 매수가 아닙니다.");
      await message.reply("매수만 쉬기: `!account buy pause` / 재개: `!account buy resume` / 상태: `!account buy status`\n기존 보유 보호·매도는 전체 자동매매 ON인 동안 계속됩니다. 이미 접수된 주문은 자동 취소하지 않습니다.");
      await message.reply(["🧾 **계좌 주문 실행기 명령어**", "`!account status`", "`!account orders`", "`!account protection` · 증권사 보호주문 상태 (주문 없음)", "`!account performance` · 전략별 성과·총자산·후보 비교 자료", "`!account reconcile` · 증권사 증빙 대조 (주문 없음)", "`!account import` · 로컬 명세서 체결·입출금 증빙 반영 (주문 없음)", "`!account auto on` / `!account auto off` / `!account auto status`", "수동 BUY 승인: `사줘`·`둘다` / `키움만` / `한투만` / `안 사`"].join("\n"));
    } else if (["BUY_PAUSE", "BUY_RESUME", "BUY_STATUS"].includes(command)) {
      if (manualExits) { await message.reply("수동 진입 모드에서는 매수·추매가 항상 비활성입니다. buy resume으로 자동진입을 켜지 않습니다."); return true; }
      if (readOnly && command !== "BUY_STATUS") { await message.reply("읽기 전용에서는 매수 모드를 변경하지 않습니다."); return true; }
      if (command !== "BUY_STATUS") receipts.setBuysPaused(command === "BUY_PAUSE");
      await message.reply(`매수·추매 ${receipts.buysPaused() ? "일시정지" : "허용"} · ${receipts.autoTrading() ? "기존 보유 보호·매도 계속" : "전체 자동매매 OFF 유지 · 자동 매도도 중지 상태"}\n이미 증권사에 접수된 주문은 자동 취소하지 않습니다. 재개해도 만료·무효 신호나 손실 중단을 해제하지 않습니다.`);
    } else if (command === "PROTECTION") {
      const report = [];
      for (const broker of brokers) await brokerWork(broker, async () => { report.push(await protectionReport(broker)); }, "protection-report");
      await message.reply({ content: "저장된 활성 STOP을 증권사에 조회한 결과입니다. 주문·취소·장부 변경은 하지 않습니다. 등록 기록이 없으면 보호 검증 완료가 아니며, 향후 체결·장 종료 후 유지도 보장하지 않습니다.",
        files: [{ name: "broker-protection.json", attachment: Buffer.from(JSON.stringify(report, null, 2)) }] });
    } else if (command === "RECONCILE" || command === "IMPORT_EVIDENCE") {
      if (readOnly || !receipts.file) { await message.reply("읽기 전용 모드에서는 기록도 변경하지 않습니다."); return true; }
      await message.reply("증빙 대조를 시작합니다. 주문·취소 요청은 보내지 않습니다.");
      const reports = [];
      for (const broker of brokers) await brokerWork(broker, async () => {
        try {
        if (command === "RECONCILE") { reports.push(await reconcileEvidence(broker)); return; }
        const file = `${receipts.file}.${broker.id}.statement.json`;
        if (!fs.existsSync(file)) { reports.push({ broker: broker.id, reason: "로컬 명세서 파일 없음" }); return; }
        const input = JSON.parse(fs.readFileSync(file, "utf8"));
        const rows = validateStatement(input, broker);
        const proofFile = evidenceFile(receipts.file), state = readEvidence(proofFile);
        importCashFlows(state, input, broker); // Validate the entire cash-flow section before touching orders.
        const reconciliation = reconciliationPlan(broker.tracker.list(), rows, broker.environment);
        if (reconciliation.conflicts.length) throw Error("명세서 충돌 · 주문번호/날짜/수량을 확인하세요.");
        writeEvidence(proofFile, state);
        const changed = applyEvidence(broker, { brokerId: broker.id, environment: broker.environment, capturedAt: new Date().toISOString(), reconciliation, costs: { updates: [] }, source: input.source }, proofFile);
        reports.push({ broker: broker.id, changed, cashFlowCoverageImported: Boolean(input.cashFlowCoverage) });
        } catch (error) { reports.push({ broker: broker.id, error: error.message }); throw error; }
      }, "evidence");
      await message.reply({ content: "대조 결과입니다. 미지원 조회는 명세서 증빙이 필요하며 잔고 차이만으로 체결을 만들지 않습니다.", files: [{ name: "account-reconciliation.json", attachment: Buffer.from(JSON.stringify(reports, null, 2)) }] });
      void requestPortfolioSync();
    } else if (command === "PERFORMANCE") {
      const file = process.env.TRADING_DECISION_LOG_FILE || "trading-decisions.jsonl";
      const decisions = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)) : [];
      const latest = new Map(decisions.map(row => [row.requestId, row]));
      const evidence = receipts.file ? readEvidence(evidenceFile(receipts.file)) : { equity: [], cashFlows: [], cashFlowCoverage: [] };
      const studyFile = "forward-policy-study.json";
      const study = fs.existsSync(studyFile) ? JSON.parse(fs.readFileSync(studyFile, "utf8")) : { observations: [] };
      const timing = entryTimingSummary(study, receipts.state.signals, Date.now(), brokers);
      const report = { at: new Date().toISOString(), notes: "실제 체결·최종청산 기준. 비용 미확인은 null. 신호가 대비 체결 차이는 실제 손익에 이미 반영되어 재차 차감하지 않음. 실현손익 낙폭은 계좌 MDD가 아님.",
        accountPolicyComparison: { baselineHash: receipts.state.studyBaselineHash || null, currentHash: executionPolicyHash,
          status: receipts.state.studyBaselineHash === executionPolicyHash ? "BASELINE_UNCHANGED" : "POLICY_CHANGED_DO_NOT_POOL" },
        accounts: brokers.map(broker => ({ broker: broker.id, environment: broker.environment, ...strategyComparison(broker, receipts.state.signals) })),
        accountEquity: brokers.flatMap(broker => [...equityScopes(broker),
          ...(broker.id === "KIWOOM" && broker.domesticClient ? ["account-total-assets"] : [])].flatMap(scope => {
          const accountRef = equityAccountRef(evidence, broker, scope);
          const scopes = new Map(evidence.equity.filter(row => row.accountRef === accountRef).map(row => [`${row.currency}:${row.scope}`, row]));
          return [...scopes.values() as Iterable<any>].map(row => ({ accountRef, scope: row.scope,
            ...equityPerformance(evidence, broker.id, broker.environment, row.currency, { accountRef, scope: row.scope }) }));
        })),
        evidenceStatus: Object.values(evidence.brokers || {}).map((row: any) => ({ brokerId: row.brokerId, environment: row.environment,
          capturedAt: row.capturedAt, discrepancies: row.remainingDiscrepancies, historyErrors: row.historyErrors,
          transactionError: row.transactionError, equityError: row.equityError })),
        forwardStudy: study, entryTimingComparison: timing,
        accountSignalOutcomes: Object.values(receipts.state.signals).map((entry: any) => ({
          requestId: entry.record.requestId, ticker: entry.record.payload?.ticker, timeframe: entry.record.payload?.timeframe,
          progress: entry.progress, history: entry.progressHistory || [] })),
        commonSignalBlocks: [...latest.values() as Iterable<any>].filter(row => String(row.verdict).startsWith("BLOCKED"))
          .map(({ requestId, at, ticker, timeframe, signalCode, sigmaZ, policyVersion, verdict, reason }) => ({ requestId, at, ticker, timeframe, signalCode, sigmaZ, policyVersion, verdict, reason })) };
      await message.reply({ ...formatStrategyComparisonMessage(brokers, receipts.state.signals),
        content: `주문 없는 일봉→4시간봉 비교: ${timing.status} · 후보 ${timing.candidates.length}건. 신호 가격 차이를 가상 수익률로 표시하지 않습니다.`,
        files: [{ name: "strategy-performance.json", attachment: Buffer.from(JSON.stringify(report, null, 2)) }] });
    } else if (command === "STATUS") {
      const reasons = healthReasons(runtimeHealth());
      await message.reply([`🧭 **${accountLabel} 주문 실행기 상태**`, `증권사: ${accountSummary()}`, `신뢰 채널: ${sourceChannelIds.size}개`, accountPolicyDescription(brokers, readOnly, receipts.autoTrading()),
        `매수·추매: ${manualExits ? "수동 진입 모드 · 비활성" : receipts.buysPaused() ? "일시정지" : "허용"}`, `이 실행기 상태: ${reasons.length ? reasons.join(", ") : "정상"}`, "전체 서버 경고와 이 계좌 상태는 별개입니다."].join("\n"));
    } else if (["AUTO_ON", "AUTO_OFF", "AUTO_STATUS"].includes(command)) {
      if (readOnly) {
        await message.reply("🔒 **읽기 전용 계좌 점검 모드**\n자동매매 설정을 바꾸지 않으며 주문 없는 종단간 테스트만 처리합니다.");
        return true;
      }
      if (command !== "AUTO_STATUS") receipts.setAutoTrading(command === "AUTO_ON");
      await message.reply(`🤖 **${accountLabel} 자동매매 ${receipts.autoTrading() ? "ON" : "OFF"}**\n매수·추매 ${manualExits ? "수동 진입 모드 · 비활성" : receipts.buysPaused() ? "일시정지" : "허용"}\n${accountPolicyDescription(brokers, readOnly, receipts.autoTrading())}`);
    } else {
      const orders = brokers.flatMap((broker) => broker.tracker.list().slice(0, 5).map((order) => `${broker.label} · ${order.name || order.symbol} (${order.symbol}) · ${order.side} · ${order.status}`)).slice(0, 10);
      await message.reply(["📋 **계좌별 최근 주문**", ...(orders.length ? orders : ["저장된 주문 없음"])].join("\n"));
    }
    return true;
  }

  function runtimeHealth() {
    const now = Date.now();
    const orders = brokers.flatMap(broker => broker.tracker.list().map(order => ({ order, historyOnly: historicalMockReview(order, broker, now) })));
    return { updatedAt: now, discordReady: client.isReady?.() === true, initialized, workerAt,
      executionMode,
      buysPaused: receipts.buysPaused(),
      brokerQueriesHealthy: stopMonitorOutages.size === 0,
      historicalReviewCount: orders.filter(row => row.historyOnly).length,
      uncertainOrders: orders.some(({ order, historyOnly }) => order.status === "UNKNOWN" || (order.reconciliationRequired === true && !historyOnly))
        || [...Object.values(receipts.state.protection || {}), ...Object.values(receipts.state.profitTargets || {})]
          .some((intent: any) => intent.status === "UNKNOWN" || (intent.status === "SUBMITTING" && Date.now() - Date.parse(intent.createdAt) > 60_000))
        || Object.entries(receipts.state.attempts).some(([key, attempt]: [string, any]) => attempt.status === "UNKNOWN" || (attempt.status === "SUBMITTING" && !submitting.has(key))) };
  }

  async function listen() {
    const publishHealth = () => {
      try {
        writeAccountHealth(receipts.file, runtimeHealth());
      } catch (error) { console.error("실행기 상태 기록 실패:", error.message); }
    };
    publishHealth();
    const healthTimer = setInterval(publishHealth, 15_000);
    healthTimer.unref();
    let shuttingDown = false;
    const shutdown = (signal) => {
      if (shuttingDown) return;
      shuttingDown = true;
      clearInterval(healthTimer);
      try {
        writeAccountHealth(receipts.file, { ...runtimeHealth(), stoppedByOperator: true });
      } catch { /* Shutdown marker is best-effort; stale heartbeat remains fail-closed. */ }
      try { client.destroy(); } catch {}
      console.log(`\n⏹ ${accountLabel} 주문 실행기 정상 종료 (${signal})`);
      process.exit(0);
    };
    if (require.main === module) {
      for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, () => shutdown(signal));
    }
    client.on("messageCreate", (message) => {
      void (async () => {
        if (await processOwnerCommand(message)) return;
        if (await processApproval(message)) return;
        await processMessage(message);
      })().catch((error) => reportError("Discord 메시지 처리 실패", error));
    });
    client.once("clientReady", async () => {
      console.log([
        `\n✅ ${accountLabel} 주문 실행기 준비 완료`,
        `Discord: ${client.user.tag}`,
        `계좌: ${accountSummary()} · 실계좌 기능 지원`,
        `수신: 매매신호 채널 ${sourceChannelIds.size}개`,
        `처리: ${readOnly ? "읽기 전용 · 주문 없는 테스트만" : manualExits ? `수동 진입 · 지정 보유 청산 · 자동매수/추매 없음 · 서버 감시 ${receipts.autoTrading() ? "ON" : "OFF"}` : `공통 신호 → ${entryAllocation ? "소유자별 단일 계좌 배정(모의)" : "계좌별 수량 계산"} → ${receipts.autoTrading() ? "자동 주문" : "BUY 승인"}`}`,
      ].join("\n"));
      await send(channels.system, { text: formatBrokerStartup(
        `${accountLabel} 주문 실행기`,
        client.user.tag,
        `${accountSummary()} · 신뢰 채널 ${sourceChannelIds.size}개 · ${readOnly ? "읽기 전용" : `자동매매 ${receipts.autoTrading() ? "ON" : "OFF"}`}${receipts.buysPaused() ? " · 매수·추매 일시정지" : ""}${entryAllocation ? " · 모의 단일 계좌 배정" : ""}`,
        accountPolicyDescription(brokers, readOnly, receipts.autoTrading()),
      ) }).catch(error => reportError("시작 알림 전송 실패", error));
      if (!readOnly) for (const broker of brokers) void brokerWork(broker, async () => {
        await reconcileOrders([broker]);
        await checkManagedStops([broker]);
      }, "reconcile");
      void requestPortfolioSync();
      setInterval(requestEquitySync, 60 * 60_000).unref();
      const refreshEvidence = () => {
        if (readOnly || !receipts.file) return;
        let saved;
        try { saved = readEvidence(evidenceFile(receipts.file)); }
        catch (error) { void reportError("증빙 파일 확인 필요", error); return; }
        for (const broker of brokers) {
          const at = Date.parse(saved.brokers[`${broker.id}:${broker.environment}`]?.capturedAt || "");
          if (!Number.isFinite(at) || Date.now() - at >= 24 * 60 * 60_000) void brokerWork(broker, () => reconcileEvidence(broker), "evidence");
        }
      };
      refreshEvidence();
      setInterval(refreshEvidence, 60 * 60_000).unref();
      setInterval(() => {
        void requestPortfolioSync();
      }, portfolioSyncMinutes * 60_000).unref();
      for (const channelId of sourceChannelIds) {
        try {
          const channel = await client.channels.fetch(channelId);
          if (!channel?.isTextBased()) continue;
          const recent = [...(await channel.messages.fetch({ limit: 50 })).values()].reverse();
          for (const message of recent) void processMessage(message).catch(error => reportError("시작 신호 복구 실패", error));
        } catch (error) { await reportError("시작 신호 채널 조회 실패", error); }
      }
      initialized = true;
      workerAt = Date.now();
      publishHealth();
      setInterval(() => {
        for (const broker of brokers) void brokerWork(broker, () => {}, "heartbeat");
        void refreshLifecycleCards();
      }, 15_000).unref();
      if (!readOnly) {
        setInterval(() => {
          if (receipts.state.portfolioRetry) void requestPortfolioSync();
          void retryInbox().catch(error => reportError("수신 신호 재확인 실패", error));
        }, 15_000).unref();
        setInterval(() => {
          for (const broker of brokers) void brokerWork(broker, async () => {
            await checkInvalidations(new Date(), [broker]);
            await reconcileOrders([broker]);
            await checkManagedStops([broker]);
          }, "reconcile");
        }, 30_000).unref();
      }
    });
    await client.login(process.env.ACCOUNT_DISCORD_TOKEN || process.env.KIS_DISCORD_TOKEN || process.env.DISCORD_TOKEN_DRUCKENMILLER);
  }
  return { listen, execute, executeOrDefer, retryDeferred, retryInbox, processMessage, processApproval, processOwnerCommand, reconcileOrders, checkManagedStops, checkInvalidations, runtimeHealth, refreshLifecycleCards, requestPortfolioSync, requestEquitySync, reportEquityStatus, reportDataStatus };
}

if (require.main === module) start().catch(require("../../scripts/network-failure.cjs").fatal);


module.exports = { createAccountRuntime, SignalReceiptStore, accountCommand, accountContext, accountPortfolioSyncMinutes, accountRiskPolicy, accountSymbol, applyPyramidSizing, approvalCard, approvalText, approvedEntryVerdict, availableApprovalBrokerIds, brokerEnvironments, buyApprovalRequiredForBroker, deferredOrderAttemptDue, discordMessagePayload, enabledBrokerIds, enforceOpenRiskLimit, enforceOwnAccountRules, errorReportDue, executionPreview, invalidationExitReason, liveAutoBuyEligible, marketTransitionRetryDelayMs, momentumExitRecommendation, orderAttemptKey, orderNeedsPortfolioSync, orderNeedsResultReport, orderStatusUnknown, pendingSymbolOrder, pyramidPlan, readOnlySignalAllowed, reconcilePendingBrokerOrders, requiresExistingPosition, shouldConsumeMessage, shouldRetryMarketTransition, signalExchange, skippedExistingEntry, skippedNoPosition, start, trackedPortfolio, verificationDelayMs };
module.exports.queueSignalRecheck = queueSignalRecheck;
