"use strict";
const assert = require("node:assert/strict");
const { DAILY, selectiveWindow, selectiveSessionOpen, selectiveSignalReason, selectivePreview, markSelectiveLoss } = require("../src/trading/selective-strategy");
const { shouldDelayOrder, partialExitStage } = require("../src/trading/paper-order-executor");
const { managedPosition, positionSignalBlock } = require("../src/trading/position-ownership");
const { barsBetween, managedExitRecord, managedStopPrice } = require("../src/executor/managed-exits");
const config = { id: DAILY, costBps: 10, slippageBps: 10 };
const record = () => ({ requestId: "daily", receivedAt: "2026-10-08T20:00:05Z", strategyId: DAILY,
  risk: { verdict: "PAPER_ENTRY" }, outcome: { signal: { signalCode: "ENTRY_STANDARD" } }, payload: {
    ticker: "TEST", exchange: "NASDAQ", timeframe: "D", schema_ver: "5.0", action: "BUY", bar_time: Date.parse("2026-10-08T13:30Z"),
    grade: "GO", conviction: "A", price: 100, sl: 95, tp1: 115, tp2: 125, max_stop: 10, sl_wide: false,
    htf: "W", htf_trend: "MIXED", htf_above_200ma: false,
    indicator_stock: { ema_align: "정배열", overheat: false, rs_rating: 79, rel_vol: 0.8, energy: -1, res_dist: null },
    indicator_market: { bad: false, htf_align: "꼬임" } } });
const account = { usdExchangeRate: 1000, orderableCash: 10000, usHoldings: [], metadataComplete: true, instrument: { kind: "STOCK" } };
const r = record(), now = Date.parse("2026-10-08T20:00:05Z");
assert.deepEqual(selectiveWindow(r), { opens: Date.parse("2026-10-08T20:00Z"), expires: Date.parse("2026-10-09T20:00Z") });
assert.match(selectiveSignalReason(r, { ...config, environment: "mock", activeFrom: Date.parse("2026-10-08T20:01Z") }), /전환 이전/);
assert.equal(selectiveSignalReason(r, { ...config, environment: "mock", activeFrom: Date.parse("2026-10-08T19:00Z") }), "");
const cases = [
  ["2026-10-30T13:30Z", "2026-10-30T20:00:01Z", "2026-10-30T20:00Z"], // Friday: do not wait through DST weekend
  ["2026-11-27T14:30Z", "2026-11-27T18:00:01Z", "2026-11-27T18:00Z"], // early close
  ["2026-09-04T13:30Z", "2026-09-04T20:00:01Z", "2026-09-04T20:00Z"], // before holiday
  ["2026-11-02T14:30Z", "2026-11-02T21:00:01Z", "2026-11-02T21:00Z"], // winter daily close
];
for (const [bar, received, opens] of cases) {
  const q = record(); q.payload.bar_time = Date.parse(bar); q.receivedAt = received;
  assert.equal(selectiveWindow(q).opens, Date.parse(opens));
}
for (const received of ["2026-10-08T19:59Z", "2026-10-09T20:00Z"]) {
  const q = record(); q.receivedAt = received; assert.equal(selectiveWindow(q), null);
}
const sell = record(); sell.payload.action = "SELL"; sell.risk.verdict = "PAPER_EXIT";
assert.equal(selectiveWindow(sell).opens, Date.parse("2026-10-08T20:00Z"));
for (const [t, buy, sellOpen] of [
  ["2026-10-09T08:00Z", false, true], // pre: sell only
  ["2026-10-09T13:30Z", true, true], // regular
  ["2026-10-09T20:00Z", true, true], // after
  ["2026-11-27T18:00Z", true, true], // early-close after
  ["2026-10-09T23:00Z", false, false], // broker after cutoff, 08:00 KST
  ["2026-10-10T03:00Z", false, false], // overnight API not verified
  ["2026-09-07T15:00Z", false, false], // holiday
] as const) {
  assert.equal(selectiveSessionOpen("BUY", Date.parse(t), DAILY), buy, t);
  assert.equal(selectiveSessionOpen("SELL", Date.parse(t), DAILY), sellOpen, t);
  assert.equal(shouldDelayOrder(sell, new Date(t), { id: "KIWOOM", environment: "live" }), !sellOpen);
  assert.equal(shouldDelayOrder(sell, new Date(t), { id: "KIWOOM", environment: "mock" }), t !== "2026-10-09T13:30Z", "mock remains RTH only");
}
assert.equal(selectiveSignalReason(r, config), "", "no duplicate RS/volume/energy or weekly-200-as-daily gate");
assert.equal(selectivePreview(r, account, [], {}, config, now).quantity, 18);
const half = record(); half.payload.grade = "HALF";
assert.equal(selectivePreview(half, account, [], {}, config, now).quantity, 9);
assert.equal(selectivePreview(r, account, [], {}, config, Date.parse("2026-10-09T13:34Z")).blocked, false);
for (const [bar, received, expires] of [
  ["2026-10-30T13:30Z", "2026-10-30T20:10Z", "2026-11-02T21:00Z"],
  ["2026-09-04T13:30Z", "2026-09-04T21:00Z", "2026-09-08T20:00Z"],
  ["2026-11-25T14:30Z", "2026-11-25T21:30Z", "2026-11-27T18:00Z"],
]) {
  const q = record(); q.payload.bar_time = Date.parse(bar); q.receivedAt = received;
  assert.equal(selectiveWindow(q).expires, Date.parse(expires), "weekend/DST/holiday/early-close expiry");
}
assert.equal(selectivePreview(r, account, [], {}, config, Date.parse("2026-10-12T13:35Z")).blocked, true, "no stale next-day rollover");
for (const patch of [{ timeframe: "240" }, { htf: "D" }, { grade: "WAIT" }, { grade: "NO" }, { grade: "OFF" }, { conviction: "D" }, { sl: 110 }]) {
  const q = record(); Object.assign(q.payload, patch); assert.notEqual(selectiveSignalReason(q, config), "");
}
for (const code of ["ENTRY_STANDARD", "ENTRY_BREAKOUT", "ENTRY_AGGRESSIVE"]) {
  const q = record(); q.outcome.signal.signalCode = code;
  q.payload.htf_trend = "BEAR"; q.payload.indicator_market.bad = true; q.payload.indicator_market.htf_align = "역배열";
  q.payload.indicator_stock.ema_align = "역배열"; q.payload.indicator_stock.overheat = true; q.payload.tp1 = 101;
  assert.equal(selectivePreview(q, account, [], {}, config, now).blocked, false, "indicator GO is not regraded by local trend or RR veto");
}
const weakEntry = record(); weakEntry.payload.conviction = "C";
assert.equal(selectivePreview(weakEntry, account, [], {}, config, now).quantity, 4, "C uses a smaller 0.25% risk cap, not arbitrary exclusion");
for (const code of ["PULLBACK_TIMING", "PEG_PULLBACK", "PEG_REBREAK", "MOMENTUM_BUY", "UNKNOWN"]) {
  const q = record(); q.outcome.signal.signalCode = code;
  assert.notEqual(selectiveSignalReason(q, config), "", "timing/separate-strategy signal must not become a trend entry");
}
const entry = { requestId: "e", strategyId: DAILY, environment: "live", symbol: "TEST", market: "NASDAQ", timeframe: "D",
  side: "BUY", entryType: "PAPER_ENTRY", signalCode: "ENTRY_STANDARD", filledQuantity: 20, fillPrice: 100, stopPrice: 95 };
const position = managedPosition([entry], r.payload, "live");
const add = record(); add.risk.verdict = "PAPER_ADD"; add.outcome.signal.signalCode = "ADD_PYRAMID";
Object.assign(add.payload, { price: 99, sl: 97 });
const addEntry = { ...entry, confirmedTrailStop: 97, cycleRiskCapKrw: 100000, status: "FILLED" };
const addAccount = { ...account, protectionVerified: true, hasExistingPosition: true,
  usHoldings: [{ code: "TEST", quantity: 20, currentPrice: 99 }] };
assert.equal(selectivePreview(add, addAccount, [addEntry], { initialBudgetKrw: 10000000 }, config, now).quantity, 10,
  "valid daily pyramid below average fill is allowed within remaining risk");
add.payload.grade = "HALF";
assert.equal(selectivePreview(add, addAccount, [addEntry], { initialBudgetKrw: 10000000 }, config, now).quantity, 5);
assert.equal(selectivePreview(add, addAccount, [addEntry], { initialBudgetKrw: 10000000, stopped: true }, config, now).blocked, true);
assert.equal(selectivePreview(add, { ...addAccount, protectionVerified: false }, [addEntry], { initialBudgetKrw: 10000000 }, config, now).blocked, true);
const serverAccount = { ...addAccount, protectionVerified: false, protectedPositions: {
  e: { entryRequestId: "e", quantity: 20, stopPrice: 97, observedAt: now, mode: "SERVER" },
} };
const serverEntry = { ...addEntry, confirmedTrailStop: undefined, requestedTrailStop: 97 };
assert.equal(selectivePreview(add, serverAccount, [serverEntry], { initialBudgetKrw: 10000000 }, config, now).quantity, 5, "server coverage allows HALF pyramid without inventing a native confirmation");
assert.equal(selectivePreview(add, serverAccount, [serverEntry], { initialBudgetKrw: 10000000 }, config, now + 60000).blocked, true, "expired evidence cannot lower measured risk or admit pyramid");
assert.equal(serverEntry.confirmedTrailStop, undefined);
assert.equal(selectivePreview(add, addAccount, [{ ...addEntry, localStopBreach: { price: 96 } }], { initialBudgetKrw: 10000000 }, config, now).blocked, true);
const wrongExit = { payload: { action: "SELL", timeframe: "240" }, outcome: { signal: { signalCode: "EXIT_CRASH" } } };
assert.match(positionSignalBlock(wrongExit, position), /일봉/);
assert.equal(managedPosition([{ ...entry, managementRetired: { basis: "verified manual closure" } }], r.payload, "live").quantity, 0);
const loss = { initialBudgetKrw: 10000000, stopped: true, dailyStopped: true, date: "2026-10-08" };
markSelectiveLoss([{ ...entry, managementRetired: {} }], [], 1000, loss, config, now);
assert.equal(loss.stopped, true); assert.equal(loss.dailyStopped, true, "cleanup cannot reset loss latches");
assert.equal(barsBetween(Date.parse("2026-10-30T13:30Z"), Date.parse("2026-11-02T14:30Z"), "D"), 1);
assert.equal(partialExitStage({ strategyId: DAILY, partialExitPolicy: "2026-10-shared-stages", outcome: { signal: { signalCode: "EXIT_PARTIAL_1" } } }), "TP1");
const targetEntry = { ...entry, target1: 110, target2: 120, partialExitPolicy: "2026-10-shared-stages" };
let targetOrders = [targetEntry];
const targetBroker = { environment: "live", protectionEnabled: true, tracker: { list: () => targetOrders,
  record: o => { targetOrders = targetOrders.map(old => old.requestId === o.requestId ? o : old); return o; } } };
const targetReceipts = { partialExitBlocked: () => false };
assert.equal(managedExitRecord(targetBroker, targetReceipts, r.payload, 111, now).source, "LOCAL_TAKE_PROFIT", "after-hours entry has TP monitoring before native registration");
assert.equal(managedExitRecord(targetBroker, targetReceipts, r.payload, 94, now).source, "LOCAL_LIVE_STOP");
assert.equal(managedExitRecord(targetBroker, targetReceipts, r.payload, 111, now).source, "LOCAL_LIVE_STOP", "rebound does not erase a saved breach");
targetOrders = JSON.parse(JSON.stringify(targetOrders));
assert.equal(managedExitRecord(targetBroker, targetReceipts, r.payload, 111, now).source, "LOCAL_LIVE_STOP", "latch survives reload");
targetOrders = [targetEntry];
assert.equal(managedExitRecord(targetBroker, targetReceipts, r.payload, 111, Date.parse("2026-10-09T14:00Z")), null, "RTH native registration path is preserved");
targetOrders = [targetEntry, { orderStyle: "BROKER_TP", positionEntryRequestId: "e", status: "ACCEPTED" } as any];
assert.equal(managedExitRecord(targetBroker, targetReceipts, r.payload, 111, now), null, "native TP remains authoritative in after-hours");
assert.equal(managedStopPrice({ currentPrice: 96, bid: 94, ask: 97, observedAt: now }, now), 94);
assert.throws(() => managedStopPrice({ currentPrice: 94, bid: 94, ask: 95, observedAt: now - 60000 }, now), /최신 호가/);
console.log("daily-strategy OK: immediate after-close, buy/sell sessions, DST, holidays, risk, ownership, retirement, stages");
