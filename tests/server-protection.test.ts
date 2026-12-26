"use strict";
const assert = require("node:assert/strict");
const { dailyProtectionCoverage } = require("../src/executor/managed-exits");
const RealDate = Date;
let clock = Date.parse("2026-10-08T20:01:00Z");
global.Date = class extends RealDate {
  constructor(value?: any) { super(value === undefined ? clock : value); }
  static now() { return clock; }
} as DateConstructor;
const payload = { exchange: "NASDAQ", ticker: "TEST" };
function fixture() {
  const entry: any = { requestId: "e", orderNo: "e", strategyId: "LA-1D-RTH-1.0", environment: "live", market: "NASDAQ", symbol: "TEST",
    side: "BUY", entryType: "PAPER_ENTRY", status: "FILLED", signalCode: "ENTRY_STANDARD", timeframe: "D", filledQuantity: 10, remainingQuantity: 0,
    fillPrice: 100, stopPrice: 95, requestedTrailStop: 97 };
  const orders = [entry];
  const broker: any = { id: "KIWOOM", environment: "live", strategy: { id: entry.strategyId, quoteTimeZone: "America/New_York" },
    tracker: { list: () => orders, record: o => Object.assign(orders.find(old => old.requestId === o.requestId), o) },
    overseasClient: {
      getUsOrderBook: async request => { assert.equal(request.exchange, "ND"); return { bid: 99, ask: 100, currentPrice: 100, observedAt: clock }; },
      placeUsLimitOrder: async () => { throw Error("no test orders"); }, cancelUsOrder: async () => { throw Error("no test cancels"); }, getUsOrderExecutions: async () => [],
    } };
  const receipts = { state: {}, partialExitBlocked: () => false };
  const holdings = [{ code: "TEST", quantity: 10, tradableQuantity: 10 }];
  return { broker, entry, orders, receipts, holdings, check: (enabled = true) => dailyProtectionCoverage(broker, receipts, payload, holdings, enabled) };
}
(async () => {
  try {
    const f = fixture();
    assert.equal((await f.check()).mode, "SERVER");
    assert.equal((await f.check()).stopPrice, 97);
    assert.equal(f.entry.confirmedTrailStop, undefined);
    await assert.rejects(f.check(false), /실행 상태/);
    f.broker.environment = "mock"; await assert.rejects(f.check(), /실행 상태/);
    const missing = fixture(); delete missing.broker.overseasClient.cancelUsOrder;
    await assert.rejects(missing.check(), /매도·취소 경로/);
    const unavailable = fixture(); unavailable.holdings[0].tradableQuantity = 0;
    await assert.rejects(unavailable.check(), /매도가능수량/);
    const fallback = fixture(); fallback.broker.overseasClient.getUsOrderBook = async () => { throw Error("owner offline"); };
    fallback.broker.stopQuoteSource = async () => ({ bid: 99, ask: 100, currentPrice: 100, observedAt: clock });
    await assert.rejects(fallback.check(), /owner offline/);
    for (const patch of [{ reconciliationRequired: true }, { localStopBreach: {} }]) {
      const blocked = fixture(); Object.assign(blocked.entry, patch); await assert.rejects(blocked.check());
    }
    const pending = fixture(); pending.orders.push({ ...pending.entry, requestId: "sell", entryType: undefined, filledQuantity: 0, side: "SELL", status: "CANCEL_REQUESTED" });
    await assert.rejects(pending.check(), /기존 주문/);
    clock = Date.parse("2026-10-09T01:00Z");
    const night = fixture(); await assert.rejects(night.check(), /매도 가능 시간/);
    night.broker.overnightSellEnabled = true; assert.equal((await night.check()).mode, "SERVER");
    clock = Date.parse("2026-10-09T14:00Z");
    const native = fixture();
    native.orders.push({ orderNo: "stop", requestId: "stop", orderStyle: "BROKER_STOP", environment: "live", market: "NASDAQ", symbol: "TEST",
      status: "ACCEPTED", side: "SELL", filledQuantity: 0, remainingQuantity: 10, stopPrice: 97, protectionEntryId: "e", protectionVerifiedAt: new Date().toISOString() });
    native.broker.overseasClient.getUsOrderBook = async () => { throw Error("native protection does not require server quote"); };
    assert.equal((await native.check()).mode, "BROKER_STOP");
    clock += 60000; await assert.rejects(native.check(), /STOP 조회 갱신/);
    clock = Date.parse("2026-10-09T20:01Z");
    native.orders[1].protectionVerifiedAt = new Date().toISOString();
    await assert.rejects(native.check(), /native protection/, "native STOP alone does not prove after-hours execution");
    native.holdings[0].tradableQuantity = 0;
    native.broker.overseasClient.getUsOrderBook = async () => ({ bid: 99, ask: 100, currentPrice: 100, observedAt: clock });
    assert.equal((await native.check()).mode, "SERVER", "known cancelable native reservation is not a missing balance");
    console.log("server protection PASS: native or current owner quote, durable raised SL, session, unknown/cancel guards; no network/orders");
  } finally { global.Date = RealDate; }
})().catch(error => { console.error(error); process.exitCode = 1; });
