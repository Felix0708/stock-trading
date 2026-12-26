"use strict";
// Preparation is read-only. Only the operator startup writes the returned adoption record.
const fs = require("node:fs"), { parseEnv } = require("node:util");
const { liveReadonlyBroker } = require("./kiwoom-live-readonly");
const { loadAccountCredentials } = require("./account-credentials.cjs");
const { OrderTracker } = require("../src/trading/order-tracker");
const { managedPosition } = require("../src/trading/position-ownership");
const { SELECTIVE } = require("../src/trading/selective-strategy");

function adoptionRiskCap(signal, initialBudgetKrw) {
  if (!Number.isFinite(initialBudgetKrw) || initialBudgetKrw <= 0 || initialBudgetKrw > 10000000
    || !["S", "A", "B"].includes(signal?.payload?.conviction)) throw Error("INTC 편입 위험 한도·원 신호 등급 확인 필요");
  return initialBudgetKrw * (signal.payload.conviction === "B" ? 0.005 : 0.01);
}

function intcAdoption(holdings, records, orders, now = Date.now(), initialBudgetKrw = 10000000) {
  const payload = { ticker: "INTC", exchange: "NASDAQ" };
  const existing = managedPosition(orders, payload, "live");
  if (existing.quantity) {
    const entry = orders.find(o => o.requestId === existing.entryRequestId);
    if (entry?.source === "OPERATOR_ADOPTED_POSITION" && entry.strategyId === SELECTIVE) {
      if (entry.cycleRiskCapKrw !== 0) return null;
      const signal = records.find(r => r.requestId === entry.manualAdoption?.signalRequestId && r.validation?.ok
        && !r.outcome?.duplicate && r.payload?.ticker === "INTC" && r.payload.exchange === "NASDAQ"
        && String(r.payload.timeframe) === "240" && r.payload.action === "BUY"
        && r.outcome?.signal?.signalCode === "ENTRY_STANDARD");
      const holding = holdings.filter(h => h.code === "INTC");
      if (!signal || !Number.isFinite(signal.payload.price) || !Number.isFinite(entry.fillPrice)
        || entry.fillPrice <= 0 || entry.manualAdoption?.basis !== "BROKER_HOLDING_NOT_BOT_FILL"
        || Math.abs(signal.payload.price - entry.fillPrice) > 0.005
        || holding.length !== 1 || !Number.isInteger(holding[0].quantity) || holding[0].quantity < existing.quantity)
        throw Error("INTC 기존 편입 원본·잔고 대조 필요");
      // Operator resume only: preserve the entry identity, fills, trail and consumed exit stages.
      return { ...entry, cycleRiskCapKrw: adoptionRiskCap(signal, initialBudgetKrw), conviction: signal.payload.conviction,
        manualAdoption: { ...entry.manualAdoption, management: "STRATEGY_SIGNALS" } };
    }
    throw Error("INTC 기존 관리 보유가 있어 중복 편입하지 않습니다.");
  }
  if (orders.some(o => o.symbol === "INTC" && ["ACCEPTED", "PARTIALLY_FILLED", "UNKNOWN", "CANCEL_REQUESTED"].includes(o.status))) throw Error("INTC 기존 주문 확인 필요");
  const matches = holdings.filter(h => h.code === "INTC");
  const h = matches[0];
  if (matches.length !== 1 || !Number.isInteger(h.quantity) || h.quantity < 1 || h.tradableQuantity !== h.quantity
    || !Number.isFinite(h.purchasePrice) || h.purchasePrice <= 0) throw Error("INTC 실제 수량·매도가능수량·평단 확인 필요");
  const signals = records.filter(r => r.validation?.ok && !r.outcome?.duplicate && r.payload?.ticker === "INTC"
    && r.payload.exchange === "NASDAQ" && String(r.payload.timeframe) === "240"
    && r.payload.action === "BUY" && r.outcome?.signal?.signalCode === "ENTRY_STANDARD")
    .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt));
  const signal = signals[0], p = signal?.payload;
  if (!signal || now - Date.parse(signal.receivedAt) < 0 || now - Date.parse(signal.receivedAt) > 72 * 3600000
    || !Number.isFinite(Date.parse(signal.receivedAt)) || Math.abs(h.purchasePrice - p.price) > 0.005
    || ![p.sl, p.tp1, p.tp2].every(v => Number.isFinite(v) && v > 0)
    || !(p.sl < h.purchasePrice && p.tp1 > h.purchasePrice && p.tp2 > p.tp1)) throw Error("INTC 평단과 일치하는 최근 진입 신호·SL·TP 대조 필요");
  if (records.some(r => r.payload?.ticker === "INTC" && String(r.payload.timeframe) === "240"
    && Date.parse(r.receivedAt) > Date.parse(signal.receivedAt) && r.payload.action === "SELL")) throw Error("진입 후 INTC 매도 신호 존재 · 예전 목표로 편입하지 않습니다.");
  const requestId = `adopt-INTC-${signal.requestId}`;
  return { orderNo: requestId, requestId, environment: "live", symbol: "INTC", market: "NASDAQ", exchange: "ND",
    side: "BUY", status: "FILLED", entryType: "PAPER_ENTRY", timeframe: "240", signalCode: "ENTRY_STANDARD", strategyId: SELECTIVE,
    source: "OPERATOR_ADOPTED_POSITION", orderStrategy: "사용자 매수 보유분 편입 · 봇 신규 매수 아님", createdAt: new Date(now).toISOString(),
    orderQuantity: h.quantity, filledQuantity: h.quantity, remainingQuantity: 0, fillPrice: h.purchasePrice,
    stopPrice: Number(p.sl.toFixed(2)), target1: p.tp1, target2: p.tp2,
    signalBarTime: p.bar_time, indicatorEntryHeld: p.indicator_position?.held === true, indicatorEntryBars: p.indicator_position?.bars,
    manualAdoption: { signalRequestId: signal.requestId, checkedAt: new Date(now).toISOString(), basis: "BROKER_HOLDING_NOT_BOT_FILL" },
    evaluationIssues: ["사용자 수동 매수 편입 · 자동 진입 전략 비교 제외"],
    conviction: p.conviction, cycleRiskCapKrw: adoptionRiskCap(signal, initialBudgetKrw),
  };
}

async function prepareIntcAdoption(profile, { existingOnly = false } = {}) {
  if (profile.ACCOUNT_STRATEGY === "LA-1D-RTH-1.0") {
    if (existingOnly) return null;
    throw Error("일봉 전략은 새 신호로만 진입합니다. 과거 INTC 수동 보유를 재편입하지 않습니다.");
  }
  if (require("../src/trading/position-ownership").manualOnlySymbols(profile.ACCOUNT_MANUAL_ONLY_SYMBOLS).includes("INTC")) {
    if (existingOnly) return null;
    throw Error("INTC는 수동 전용 종목입니다. 자동 편입하지 않습니다.");
  }
  const orders = new OrderTracker(profile.KIWOOM_ORDER_STATE_FILE).list();
  const owned = managedPosition(orders, { ticker: "INTC", exchange: "NASDAQ" }, "live");
  const entry = orders.find(o => o.requestId === owned.entryRequestId);
  if (existingOnly && (!owned.quantity || entry?.source !== "OPERATOR_ADOPTED_POSITION" || entry.cycleRiskCapKrw !== 0)) return null;
  const receipts = JSON.parse(fs.readFileSync(profile.ACCOUNT_SIGNAL_RECEIPT_FILE, "utf8"));
  const budget = receipts.selective?.initialBudgetKrw ?? (owned.quantity ? null : 10000000);
  const broker = liveReadonlyBroker(profile, { KIWOOM_ENV: "live", ACCOUNT_READ_ONLY: "true", ACCOUNT_LIVE_TRADING: "false",
    ACCOUNT_AUTO_TRADING: "false", ACCOUNT_EXECUTOR_ENABLED: "false" });
  const balances = broker.overseasClient.getUsBalances ? await broker.overseasClient.getUsBalances() : [await broker.overseasClient.getUsBalance()];
  const records = fs.readFileSync(profile.WEBHOOK_LOG_FILE || "webhook-events.jsonl", "utf8").split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
  return intcAdoption(balances.flatMap(b => b.holdings), records, orders, Date.now(), budget);
}

if (require.main === module) {
  prepareIntcAdoption(loadAccountCredentials(parseEnv(fs.readFileSync(".env.account.live", "utf8"))))
    .then(order => console.log(JSON.stringify({ ordersEnabled: false, applied: false, alreadyManaged: !order,
      ...(order ? { symbol: order.symbol, quantity: order.filledQuantity, averagePrice: order.fillPrice, sl: order.stopPrice, tp1: order.target1, tp2: order.target2 } : {}) })))
    .catch(() => { console.error("INTC 편입 준비 대조 실패 · 장부·주문 변경 없음"); process.exitCode = 1; });
}
module.exports = { intcAdoption, prepareIntcAdoption };
