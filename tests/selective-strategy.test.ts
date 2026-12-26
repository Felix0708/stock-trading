"use strict";
const assert = require("node:assert/strict");
const { SELECTIVE, selectiveConfig, selectiveSessionOpen, selectiveWindow, rthBarClose, selectivePrice, selectiveSignalReason,
  selectivePreview, compareCandidates, markSelectiveLoss } = require("../src/trading/selective-strategy");
const { positionSignalBlock, managedPosition } = require("../src/trading/position-ownership");
const { barsBetween, observeManagedTrail, managedExitRecord } = require("../src/executor/managed-exits");
const { SignalReceiptStore } = require("../src/executor/account-executor");
const now = Date.parse("2026-09-08T17:31:01Z");
const config = { id: SELECTIVE, costBps: 10, slippageBps: 10 };
function record() {
  return { requestId: "entry", receivedAt: "2026-09-08T17:30:10Z", risk: { verdict: "PAPER_ENTRY" },
    outcome: { signal: { signalCode: "ENTRY_STANDARD" } }, payload: {
      ticker: "TEST", exchange: "NASDAQ", timeframe: "240", schema_ver: "5.0", action: "BUY", price: 100, sl: 95,
      tp1: 115, tp2: 125, max_stop: 7, sl_wide: false, grade: "GO", conviction: "A", bar_time: Date.parse("2026-09-08T13:30Z"),
      htf: "D", htf_trend: "BULL", htf_ema_aligned: true, htf_above_200ma: true,
      indicator_market: { bad: false, htf_volume: "NEUTRAL" },
      indicator_stock: { rs_rating: 90, rel_vol: 2, energy: 10, energy_limit: 20, overheat: false, sb_z: 1, res_dist: 20 },
    } };
}
function account(): any { return { usdExchangeRate: 1000, orderableCash: 10000, totalAccountEquity: 20000, usHoldings: [],
  instrument: { kind: "STOCK", sector: "Technology" }, instruments: { TEST: { sector: "Technology" } }, metadataComplete: true, hasExistingPosition: false, protectionVerified: true }; }
const preview = (r = record(), a = account(), orders = [], state = {}) => selectivePreview(r, a, orders, state, config, now);
assert.equal(selectiveConfig({}), null);
assert.throws(() => selectiveConfig({ ACCOUNT_STRATEGY: "guess" }), /지원하지/);
assert.throws(() => selectiveConfig({ ACCOUNT_STRATEGY: SELECTIVE }), /비용/);
assert.equal(rthBarClose(Date.parse("2026-09-08T13:30Z")), Date.parse("2026-09-08T17:30Z"));
assert.equal(rthBarClose(Date.parse("2026-09-08T17:30Z")), Date.parse("2026-09-08T20:00Z"));
assert.equal(rthBarClose(Date.parse("2026-09-08T13:00Z")), null);
assert.equal(rthBarClose(Date.parse("2026-09-07T13:30Z")), null, "holiday");
assert.equal(rthBarClose(Date.parse("2026-11-27T14:30Z")), Date.parse("2026-11-27T18:00Z"), "early close");
const late = record(); late.receivedAt = "2026-09-08T17:40Z"; assert.equal(selectiveWindow(late), null);
const early = record(); early.receivedAt = "2026-09-08T17:29Z"; assert.equal(selectiveWindow(early), null);
const closing = record(); closing.payload.bar_time = Date.parse("2026-10-30T17:30Z"); closing.receivedAt = "2026-10-30T20:00:01Z";
assert.deepEqual(selectiveWindow(closing), { opens: Date.parse("2026-10-30T20:00Z"), expires: Date.parse("2026-10-30T20:05Z") }, "closing bar enters after-hours, never next session");
assert.equal(selectivePreview(closing, account(), [], {}, config, Date.parse("2026-10-30T20:01Z")).blocked, false);
assert.equal(selectivePreview(closing, account(), [], {}, config, Date.parse("2026-11-02T14:30Z")).blocked, true, "no weekend or DST resurrection");
for (const [time, buy, sell] of [
  ["2026-09-08T08:00Z", false, true], // summer premarket
  ["2026-09-08T13:30Z", true, true],
  ["2026-09-08T20:01Z", true, true],
  ["2026-09-08T22:59:59Z", true, true],
  ["2026-09-08T23:00Z", false, false], // Kiwoom 08:00 KST cutoff
  ["2026-11-02T09:00Z", false, true], // winter premarket
  ["2026-11-02T14:30Z", true, true],
  ["2026-11-02T21:01Z", true, true],
  ["2026-11-02T23:00Z", false, false],
  ["2026-11-27T18:01Z", true, true], // early-close after-hours
  ["2026-11-27T22:00Z", false, false],
  ["2026-09-07T14:00Z", false, false], // holiday
] as const) {
  assert.equal(selectiveSessionOpen("BUY", Date.parse(time)), buy, `${time} BUY`);
  assert.equal(selectiveSessionOpen("SELL", Date.parse(time)), sell, `${time} SELL`);
}
const book = { bid: 99.9, ask: 100, currentPrice: 99.95, observedAt: now };
assert.equal(selectivePrice(record(), book, now), 100);
assert.equal(selectivePrice(record(), { ...book, bid: 98, ask: 98.1, currentPrice: 98 }, now), 98.1, "lower price is accepted only above stop");
for (const bad of [{ ask: 102 }, { bid: 98 }, { observedAt: now - 120000 }, { observedAt: undefined }, { currentPrice: 94 }, { ask: null }]) {
  assert.throws(() => selectivePrice(record(), { ...book, ...bad }, now));
}
assert.equal(selectiveSignalReason(record(), config), "");
for (const [patch, reason] of [
  [{ energy: 21 }, "에너지 21 · 상한 20 초과"],
  [{ energy: null }, "에너지 자료 확인 필요"],
  [{ energy_limit: 0 }, "에너지 자료 확인 필요"],
  [{ overheat: true }, "지표 과열 경고 ON"],
  [{ overheat: undefined }, "지표 과열 여부 자료 없음"],
  [{ sb_z: 2.51 }, "시그마 2.51 · 기준 2.5 이하"],
  [{ sb_z: null }, "시그마 자료 없음"],
] as const) {
  const r = record(); Object.assign(r.payload.indicator_stock, patch);
  assert(selectiveSignalReason(r, config).startsWith(reason));
  assert.equal(preview(r).blocked, true);
}
for (const value of [true, undefined]) {
  const r = record(); r.payload.sl_wide = value;
  assert.equal(selectiveSignalReason(r, config), value === true ? "지표 손절폭 경고 ON · OFF일 때 통과" : "지표 손절폭 경고 여부 자료 없음");
  assert.equal(preview(r).blocked, true);
}
const boundary = record(); boundary.payload.indicator_stock.energy = 20; boundary.payload.indicator_stock.sb_z = 2.5;
assert.equal(selectiveSignalReason(boundary, config), "", "energy and sigma inclusive thresholds unchanged");
for (const [code, floor] of [["ENTRY_STANDARD", 1], ["ENTRY_BREAKOUT", 1.5]] as const) {
  const r = record(); r.outcome.signal.signalCode = code;
  r.payload.indicator_stock.rs_rating = 80; r.payload.indicator_stock.rel_vol = floor;
  assert.equal(selectiveSignalReason(r, config), "", "inclusive RS/volume thresholds preserved");
  r.payload.indicator_stock.rel_vol = floor - 0.01;
  assert.match(selectiveSignalReason(r, config), new RegExp(`기준 ${floor}배 이상`));
  r.payload.indicator_stock.rs_rating = 79;
  assert.equal(selectiveSignalReason(r, config), "RS 79 · 기준 80 이상");
}
assert.equal(preview().blocked, false); assert.equal(preview().quantity, 18);
for (const conviction of ["S", "A"]) {
  const r = record(); r.payload.conviction = conviction; r.payload.htf_above_200ma = false;
  assert.equal(preview(r).quantity, 9); assert.equal(preview(r).entryBelow200, true);
  assert.match(preview(r).reason, /200일선 아래/);
  for (const patch of [{ grade: "HALF" }, { conviction: "B" }, { htf_trend: "BEAR" }, { htf_ema_aligned: false }]) {
    assert.equal(preview({ ...r, payload: { ...r.payload, ...patch } }).blocked, true);
  }
  const add = structuredClone(r); add.risk.verdict = "PAPER_ADD"; add.outcome.signal.signalCode = "ADD_PYRAMID";
  assert.match(selectiveSignalReason(add, config), /200일선 회복 전 추매 금지/);
  r.payload.tp1 = 101; assert.equal(preview(r).blocked, true, "resistance/reward-risk gate remains");
}
for (const missing of [null, undefined]) {
  const r = record(); r.payload.htf_above_200ma = missing;
  assert.match(selectiveSignalReason(r, config), /200일선 위·아래 자료/);
}
assert.match(selectiveSignalReason(record(), { ...config, manualOnlySymbols: ["TEST"] }), /수동 전용/);
const withManual = { ...account(), manualPending: [{ symbol: "TEST", remainingQuantity: 1, limitPrice: 100 }] };
assert.match(preview(record(), withManual).reason, /수동 매수 미체결/);
const manualSector = { ...account(), instruments: { ...account().instruments, OTHER: { sector: "Technology" } },
  manualPending: [{ symbol: "OTHER", remainingQuantity: 80, limitPrice: 100 }] };
assert.equal(preview(record(), manualSector).quantity, preview().quantity, "manual pending in the same sector does not reduce sizing; cash reservations are checked upstream");
const otherSector = { ...manualSector, instruments: { ...manualSector.instruments, OTHER: { sector: "Other" } } };
assert.equal(preview(record(), otherSector).blocked, false);
const unknownSector = { ...otherSector, instruments: { ...otherSector.instruments, OTHER: { sector: "UNCLASSIFIED", sectorUnverified: true } } };
assert.equal(preview(record(), unknownSector).quantity, preview().quantity, "unclassified manual pending does not gate other symbols");
const unknownHeld = { ...account(), instruments: unknownSector.instruments, usHoldings: [{ code: "OTHER", quantity: 80, evaluationAmount: 8000 }] };
assert.equal(preview(record(), unknownHeld).quantity, preview().quantity, "manual holdings do not consume a sector allowance");
assert.equal(preview(record(), { ...manualSector, instruments: {} }).quantity, preview().quantity, "manual order sector metadata is not required");
assert.equal(preview(record(), { ...account(), instrument: { kind: "STOCK", sectorUnverified: true } }).quantity, preview().quantity, "missing candidate sector does not gate verified stock classification");
assert.equal(preview(record(), { ...account(), totalAccountEquity: undefined }).quantity, preview().quantity, "total account equity no longer supplies a sector denominator");
const b = record(); b.payload.conviction = "B"; assert.equal(preview(b).quantity, 9);
for (const schema of ["5.0", "5.1"]) for (const conviction of ["S", "A", "B"]) {
  const full = record(); full.payload.schema_ver = schema; full.payload.conviction = conviction;
  const half = structuredClone(full); half.payload.grade = "HALF";
  assert.equal(preview(half).blocked, false);
  assert.equal(preview(half).quantity, Math.floor(preview(full).quantity / 2));
  assert.equal(preview(half).executionScale, 0.5);
  const small = { ...account(), orderableCash: 101 };
  assert.equal(preview(full, small, [], { initialBudgetKrw: 10000000 }).quantity, 1);
  assert.equal(preview(half, small, [], { initialBudgetKrw: 10000000 }).blocked, true, "never round HALF up to one share");
}
for (const grade of ["WAIT", "NO", "OFF", null]) { const r = record(); r.payload.grade = grade; assert.equal(preview(r).blocked, true); }
for (const conviction of ["C", "D", null]) { const r = record(); r.payload.conviction = conviction; assert.equal(preview(r).blocked, true); }
for (const field of ["rs_rating", "rel_vol", "energy", "energy_limit", "overheat", "sb_z", "res_dist"]) {
  for (const value of [null, undefined]) { const r = record(); r.payload.indicator_stock[field] = value; assert.equal(preview(r).blocked, true, field); }
}
for (const field of ["sl", "max_stop", "tp1", "htf", "htf_trend", "htf_ema_aligned", "htf_above_200ma", "sl_wide"]) {
  const r = record(); r.payload[field] = null; assert.equal(preview(r).blocked, true, field);
}
const overheated = record(); overheated.payload.indicator_stock.energy = 21; assert.equal(preview(overheated).blocked, true);
const resistance = record(); resistance.payload.indicator_stock.res_dist = 3; assert.equal(preview(resistance).blocked, true);
for (const kind of ["ETF", "ETN", "OTHER"]) { const a = account(); a.instrument.kind = kind; assert.equal(preview(record(), a).blocked, true); }
const etf = { ...account(), instrument: { kind: "ETF", sector: "Technology", leveraged: false, inverse: false } };
assert.equal(preview(record(), etf).quantity, preview().quantity, "verified normal ETF reuses stock sizing");
for (const flag of ["leveraged", "inverse"]) for (const value of [true, undefined, "false"]) {
  assert.match(preview(record(), { ...etf, instrument: { ...etf.instrument, [flag]: value } }).reason, /일반 ETF 분류/);
}
assert.equal(preview(record(), { ...etf, metadataComplete: false }).blocked, true);
const holdingEtf = { ...etf, instrument: { ...etf.instrument, holdingOnly: true } };
assert.equal(preview(record(), holdingEtf).blocked, true);
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const metadataDir = fs.mkdtempSync(path.join(os.tmpdir(), "etf-metadata-"));
try {
  const file = path.join(metadataDir, "instruments.json");
  const env = { ACCOUNT_STRATEGY: SELECTIVE, ACCOUNT_COST_BUFFER_BPS: "10", ACCOUNT_SLIPPAGE_BUFFER_BPS: "10",
    ACCOUNT_QUOTE_TIME_ZONE: "America/New_York", ACCOUNT_INSTRUMENT_METADATA_FILE: file };
  fs.writeFileSync(file, "{}");
  assert.equal(selectiveConfig(env).partialExitPolicy, null);
  const split = selectiveConfig({ ...env, ACCOUNT_COMMISSION_BPS: "25", ACCOUNT_COST_BUFFER_BPS: "5", ACCOUNT_SLIPPAGE_BUFFER_BPS: "15" });
  assert.equal(split.commissionBps, 25); assert.equal(split.otherCostBps, 5); assert.equal(split.costBps, 30);
  assert.equal(split.costBps, selectiveConfig({ ...env, ACCOUNT_COST_BUFFER_BPS: "30" }).costBps, "split does not increase or lower legacy all-in cost");
  assert.equal(selectiveConfig({ ...env, ACCOUNT_COMMISSION_BPS: "25", ACCOUNT_COST_BUFFER_BPS: "0" }).costBps, 25);
  for (const value of ["-1", "NaN", "501"]) assert.throws(() => selectiveConfig({ ...env, ACCOUNT_COMMISSION_BPS: value }), /비용/);
  const policy = "2026-10-shared-stages";
  assert.equal(selectiveConfig({ ...env, ACCOUNT_PARTIAL_EXIT_POLICY: policy }).partialExitPolicy, policy);
  assert.throws(() => selectiveConfig({ ...env, ACCOUNT_PARTIAL_EXIT_POLICY: "typo" }), /ACCOUNT_PARTIAL_EXIT_POLICY/);
  const { policyFingerprint } = require("../src/trading/policy-study");
  assert.notEqual(policyFingerprint(env), policyFingerprint({ ...env, ACCOUNT_PARTIAL_EXIT_POLICY: policy }));
  const verified = selectiveConfig(env).instruments;
  assert.equal(Object.keys(verified).length, 9);
  assert.equal(verified.SOXX.sector, "반도체및반도체장비");
  for (const row of Object.values(verified) as any[]) {
    assert.equal(row.kind, "ETF"); assert.equal(row.leveraged, false); assert.equal(row.inverse, false);
    assert.match(row.source, /^https:\/\//); assert.equal(row.verifiedAt, "2026-12-26T00:00:00.000Z");
  }
  for (const symbol of ["BTGD", "TQQQ", "SQQQ", "UNKNOWN"]) assert.equal(verified[symbol], undefined);
  fs.writeFileSync(file, JSON.stringify({ SOXX: { ...verified.SOXX, holdingOnly: true } }));
  assert.equal(selectiveConfig(env).instruments.SOXX.holdingOnly, true, "local restrictions take priority");
  assert.equal(selectiveConfig(env).instruments.QQQ.verifiedAt, verified.QQQ.verifiedAt, "startup never renews public verification");
  fs.writeFileSync(file, JSON.stringify({ TEST: { kind: "STOCK", source: "https://example.test", verifiedAt: "2020-01-01" } }));
  assert.equal(selectiveConfig(env).instruments.TEST.kind, "STOCK", "sector is optional; provenance remains required");
  fs.writeFileSync(file, "null"); assert.throws(() => selectiveConfig(env), /형식/);
} finally { fs.rmSync(metadataDir, { recursive: true, force: true }); }
assert.equal(preview(record(), { ...account(), hasExistingPosition: true }).blocked, true, "manual holding");
assert.equal(preview(record(), { ...account(), usdExchangeRate: null }).blocked, true);
assert.equal(preview(record(), { ...account(), metadataComplete: false }).blocked, true);
assert.equal(preview(record(), { ...account(), usHoldings: [{ code: "MANUAL", quantity: 10, evaluationAmount: null }] }).quantity, preview().quantity, "manual valuation is not an entry filter");
assert.equal(preview(record(), { ...account(), usHoldings: [{ code: "MANUAL", quantity: null }] }).blocked, true, "ownership still requires valid quantities");
assert.equal(preview(record(), account(), [], { initialBudgetKrw: 20000000 }).blocked, true, "persisted budget cannot exceed policy ceiling");
const sector = account(); sector.usHoldings = [{ code: "OTHER", quantity: 100, evaluationAmount: 19000 }];
sector.instruments.OTHER = { sector: "Technology" };
assert.equal(preview(record(), sector).quantity, preview().quantity, "even >40% same-sector manual exposure does not block");
const pending = symbol => ({ environment: "live", strategyId: SELECTIVE, requestId: symbol, symbol, market: "NASDAQ", side: "BUY", entryType: "PAPER_ENTRY",
  status: "ACCEPTED", remainingQuantity: 1, filledQuantity: 0, limitPrice: 100, stopPrice: 95, plannedInvestment: 100 });
assert.equal(preview(record(), account(), [pending("ONE"), pending("TWO")]).blocked, true, "pending buys reserve both slots");
assert.equal(preview(record(), { ...account(), instruments: { TEST: { sector: "Technology" }, ONE: { sector: "Technology" } } }, [pending("ONE")], { initialBudgetKrw: 10000000 }).blocked, false, "same-sector pending entry is allowed inside cash/slot/risk limits");
const small: any = {}; preview(record(), { ...account(), orderableCash: 5000 }, [], small); assert.equal(small.initialBudgetKrw, 5000000);
preview(record(), account(), [], small); assert.equal(small.initialBudgetKrw, 5000000, "never increase initial budget");
const entry = { orderNo: "1", requestId: "entry", environment: "live", strategyId: SELECTIVE, signalCode: "ENTRY_STANDARD", symbol: "TEST", market: "NASDAQ",
  entryType: "PAPER_ENTRY", side: "BUY", status: "FILLED", filledQuantity: 10, remainingQuantity: 0, fillPrice: 100, stopPrice: 95, timeframe: "240",
  cycleRiskCapKrw: 50000, target1: 115, target2: 125, createdAt: "2026-09-08T17:31:01Z",
  indicatorEntryHeld: true, indicatorEntryBars: 0, signalBarTime: Date.parse("2026-09-08T13:30Z") };
const owned = managedPosition([entry], record().payload, "live");
const peerAccount = { ...account(), usHoldings: [{ code: "OTHER", quantity: 10, currentPrice: 100, evaluationAmount: 1000 }],
  instruments: { TEST: { sector: "Technology" }, OTHER: { sector: "Technology" } } };
assert.equal(preview(record(), peerAccount, [{ ...entry, symbol: "OTHER", requestId: "other-entry" }], { initialBudgetKrw: 10000000 }).blocked, false, "same-sector managed holding does not block a second slot");
for (const code of ["MOMENTUM_SELL", "PEG_SELL", "RANGE_BREAKDOWN"]) {
  const r = record(); r.outcome.signal.signalCode = code; assert.ok(positionSignalBlock(r, owned));
}
const crash = record(); crash.payload.action = "SELL"; crash.outcome.signal.signalCode = "EXIT_CRASH"; assert.equal(positionSignalBlock(crash, owned), "");
assert.equal(managedPosition([{ ...entry, environment: "mock" }], record().payload, "live").quantity, 0);
const loss: any = { initialBudgetKrw: 10000000, date: "2026-09-08", dayStartPnl: 0 };
markSelectiveLoss([entry], [{ code: "TEST", quantity: 10, currentPrice: 40 }], 1000, loss, config, now);
assert.equal(loss.dailyStopped, true); assert.equal(loss.stopped, true);
markSelectiveLoss([entry], [{ code: "TEST", quantity: 10, currentPrice: 110 }], 1000, loss, config, now);
assert.equal(loss.stopped, true, "loss latch survives recovery and serialization");
const manualLoss: any = { initialBudgetKrw: 10000000, date: "2026-09-08", dayStartPnl: 2000000, lastPnl: 2000000 };
markSelectiveLoss([entry], [], 1000, manualLoss, { ...config, manualOnlySymbols: ["TEST"] }, now);
assert.equal(manualLoss.lastPnl, 0); assert.equal(manualLoss.dailyStopped, false, "removing a manual cycle is not a loss");
manualLoss.stopped = true; manualLoss.dailyStopped = true;
markSelectiveLoss([entry], [], 1000, manualLoss, { ...config, manualOnlySymbols: ["TEST"] }, now);
assert.equal(manualLoss.stopped, true); assert.equal(manualLoss.dailyStopped, true, "never clear existing loss latches");
assert.equal(preview(record(), account(), [], JSON.parse(JSON.stringify(loss))).blocked, true);
const clean: any = { initialBudgetKrw: 10000000 };
markSelectiveLoss([{ ...entry, strategyId: "OLD" }, { side: "SELL", environment: "live", positionEntryRequestId: "old", filledQuantity: 1000, fillPrice: 1 }], [], 1000, clean, config, now);
assert.equal(clean.lastPnl, 0, "other cycles must not pollute strategy PnL");
assert.throws(() => markSelectiveLoss([entry], [], 1000, loss, config, now), /보유/);
const ranked = record(), stronger = record(); stronger.payload.conviction = "S"; assert.ok(compareCandidates(stronger, ranked, config) < 0);
stronger.payload.conviction = "A"; stronger.payload.tp1 = 118; assert.ok(compareCandidates(stronger, ranked, config) < 0);

let orders: any[] = [entry];
const broker = { id: "KIWOOM", environment: "live", tracker: { list: () => orders, record: o => { orders = orders.map(old => old.requestId === o.requestId ? o : old); return o; } } };
const excludedBroker = { ...broker, strategy: { manualOnlySymbols: ["TEST"] } };
assert.equal(managedExitRecord(excludedBroker, new SignalReceiptStore(null, true), record().payload, 1, now), null);
assert.equal(observeManagedTrail(excludedBroker, record()), false);
const receipts = new SignalReceiptStore(null, true);
assert.equal(managedExitRecord(broker, receipts, record().payload, 114, now), null);
const tp = managedExitRecord(broker, receipts, record().payload, 116, now);
assert.equal(tp.targetPrice, 115); assert.equal(tp.risk.verdict, "PAPER_PARTIAL_EXIT");
assert.equal(managedExitRecord(broker, receipts, record().payload, 94, now).source, "LOCAL_LIVE_STOP");
const tp2 = managedExitRecord(broker, receipts, record().payload, 130, now);
assert.equal(tp2.outcome.signal.tpLevel, 2);
const tp2Order = { ...entry, orderNo: "target", partialExitStage: "TP2", side: "SELL", filledQuantity: 0, status: "ACCEPTED" };
receipts.reservePartialExit("KIWOOM", tp2Order);
assert.equal(managedExitRecord(broker, receipts, record().payload, 116, now), null, "TP2 suppresses TP1");
receipts.reconcileTradeStage("KIWOOM", { ...tp2Order, status: "CANCELLED" });
assert.ok(managedExitRecord(broker, receipts, record().payload, 116, now), "zero-fill cancellation reopens stages");
receipts.reservePartialExit("KIWOOM", tp2Order); receipts.reconcileTradeStage("KIWOOM", { ...tp2Order, status: "CANCELLED", filledQuantity: 1 });
assert.equal(managedExitRecord(broker, receipts, record().payload, 130, now), null, "partial fill consumes stage, no duplicate");
assert.equal(barsBetween(entry.signalBarTime, Date.parse("2026-09-09T13:30Z")), 2);
const trail: any = record(); trail.payload.bar_time = Date.parse("2026-09-09T13:30Z"); trail.payload.indicator_position = { held: true, bars: 2, trail_sl: 98 };
assert.equal(observeManagedTrail(broker, trail), true); assert.equal(orders[0].requestedTrailStop, 98);
assert.equal(managedPosition(orders, trail.payload, "live").stopPrice, 95, "unconfirmed stop is not protected risk");
trail.payload.indicator_position.bars = 0; assert.equal(observeManagedTrail(broker, trail), false, "different indicator cycle");
trail.payload.indicator_position.bars = 2; trail.payload.indicator_position.trail_sl = 94; assert.equal(observeManagedTrail(broker, trail), false);
orders[0] = { ...orders[0], target2: null };
trail.payload.tp2 = 125;
assert.equal(observeManagedTrail(broker, trail), true, "a missing target is learned only from the same indicator cycle");
assert.equal(orders[0].target2, 125);
trail.payload.tp2 = 120;
assert.equal(observeManagedTrail(broker, trail), false, "do not rewrite an existing resting target from another alert");
assert.equal(managedExitRecord(broker, new SignalReceiptStore(null, true), record().payload, 97, now).source, "LOCAL_LIVE_STOP", "breached requested trail routes to exit");
const notice = structuredClone(trail);
notice.payload.action = "CHECK"; notice.payload.type = "과열 경고";
notice.outcome.signal.signalCode = "OVERHEAT_WARNING";
notice.payload.indicator_position.trail_sl = 99;
assert.equal(observeManagedTrail(broker, notice), true, "same-cycle informational alert carries a valid trail update without creating a sell");
notice.payload.indicator_position.trail_sl = 100;
notice.payload.indicator_position.bars = 0;
assert.equal(observeManagedTrail(broker, notice), false, "informational alert from another cycle cannot move the stop");
notice.payload.indicator_position.bars = 2; notice.payload.type = "unknown";
assert.equal(observeManagedTrail(broker, notice), false, "unknown alert cannot bypass ownership");
notice.payload.type = "과열 경고"; notice.positionEntryRequestId = "another-cycle";
assert.equal(observeManagedTrail(broker, notice), false);

// Both formal add signals share sizing, protection and exit-history gates, including adopted positions.
for (const signalCode of ["ADD_PYRAMID", "ADD_STRONG_PULLBACK"]) {
  const add: any = record(); add.risk.verdict = "PAPER_ADD"; add.outcome.signal.signalCode = signalCode;
  add.payload.price = 105; add.payload.sl = 101; add.payload.tp1 = 120; add.payload.tp2 = 130;
  const adoptedEntry = { ...entry, source: "OPERATOR_ADOPTED_POSITION", confirmedTrailStop: 101, cycleRiskCapKrw: 100000 };
  const addAccount = { ...account(), hasExistingPosition: true, usHoldings: [{ code: "TEST", quantity: 10, currentPrice: 105, evaluationAmount: 1050 }] };
  const state = { initialBudgetKrw: 10000000 };
  const result = preview(add, addAccount, [adoptedEntry], state);
  assert.equal(result.blocked, false, signalCode); assert.equal(result.quantity, 5);
  const halfAdd = structuredClone(add); halfAdd.payload.grade = "HALF";
  assert.equal(preview(halfAdd, addAccount, [adoptedEntry], state).quantity, 2, "HALF halves the capped add quantity, once");
  assert.equal(preview(halfAdd, addAccount, [adoptedEntry], state).pyramidRatio, 0.25);
  assert.equal(preview(halfAdd, addAccount, [adoptedEntry], { ...state, dailyStopped: true }).blocked, true, "HALF does not clear loss limits");
  assert.equal(preview(add, { ...addAccount, protectionVerified: false }, [adoptedEntry], state).blocked, true);
  assert.equal(preview(add, addAccount, [{ ...adoptedEntry, cycleRiskCapKrw: 0 }], state).blocked, true, "no silent live-ledger migration in sizing");
  const sold = { ...adoptedEntry, requestId: "sold", orderNo: "sold", side: "SELL", entryType: null, filledQuantity: 1, positionEntryRequestId: "entry", createdAt: "2026-09-08T17:31:02Z" };
  assert.match(preview(add, addAccount, [adoptedEntry, sold], state).reason, /部分|부분청산/);
  add.payload.price = 99; add.payload.sl = 95;
  assert.equal(preview(add, addAccount, [adoptedEntry], state).blocked, true, "no averaging down");
}
orders = [{ ...entry, filledQuantity: 1 }];
const tiny = new SignalReceiptStore(null, true); assert.equal(managedExitRecord(broker, tiny, record().payload, 116, now), null);
assert.equal(Object.values(tiny.state.partialExits)[0]["status"], "SKIPPED_ZERO_QUANTITY");
console.log("selective-strategy tests OK: gates, sizing, sessions, loss latches, ownership, targets, trail, missing data");
