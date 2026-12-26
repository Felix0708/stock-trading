"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const { OrderTracker } = require("../src/trading/order-tracker");
const { createAccountRuntime, SignalReceiptStore } = require("../src/executor/account-executor");
const { executionMode, signalSubscriptions, parseManagementCommand, prepareManualPlan, prepareExistingMockPlan, manualRecordBlock } = require("../src/executor/manual-exit-plans");
const { managedPosition, positionSignalBlock } = require("../src/trading/position-ownership");
const { managedExitRecord, observeManagedTrail } = require("../src/executor/managed-exits");
const { ensureProtection } = require("../src/executor/broker-protection");
const { encodeSignalEnvelope } = require("../src/discord/discord-signal-envelope");
const { policyFingerprint } = require("../src/trading/policy-study");
const RealDate = Date;
let clock = Date.parse("2026-10-15T14:00:00Z");
global.Date = class extends RealDate { constructor(value?: any) { super(value === undefined ? clock : value); } static now() { return clock; } } as DateConstructor;

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "manual-plan-test-"));
let number = 0;
function fixture(environment = "mock", mode = "manual-exits", readOnly = false, brokerId = "KIWOOM") {
  const tracker = new OrderTracker(path.join(directory, `orders-${++number}.json`));
  const receipts = new SignalReceiptStore(null, true);
  const state = { price: 100, quoteAge: 0, holdings: [{ code: "TEST", name: "test", quantity: 20, tradableQuantity: 20, purchasePrice: 100 }], requests: [], lost: false };
  const api = {
    getDomesticBalance: async () => ({ holdings: state.holdings }),
    getUsBalance: async () => ({ holdings: state.holdings }),
    getUsBalances: async () => [{ holdings: state.holdings }],
    getDomesticQuote: async () => ({ currentPrice: state.price }),
    getUsQuote: async () => ({ currentPrice: state.price }),
    getUsOrderBook: async () => ({ bid: state.price, ask: state.price + 0.01, currentPrice: state.price, observedAt: clock - state.quoteAge }),
    getUsOrderExecutions: async () => [],
    getDomesticOrderExecutions: async () => [],
    placeUsLimitOrder: async request => { if (!request.canSubmit()) throw Error("submission rejected"); state.requests.push(request); if (state.lost) throw Object.assign(Error("lost ACK"), { orderStatusUnknown: true }); return { orderNo: `order-${state.requests.length}`, symbol: request.symbol, side: request.side, status: "ACCEPTED" }; },
    placeDomesticMarketOrder: async request => { if (!request.canSubmit()) throw Error("submission rejected"); state.requests.push(request); return { orderNo: `order-${state.requests.length}`, symbol: request.symbol, side: request.side, status: "ACCEPTED" }; },
  };
  const broker = { id: brokerId, label: brokerId, environment, strategy: { id: "LA-1D-RTH-1.0", quoteTimeZone: "America/New_York", manualOnlySymbols: [] },
    protectionEnabled: true, overnightSellEnabled: true, tracker, domesticClient: api, overseasClient: api,
    dailyCloseSource: null as null | ((request: any) => Promise<any>) };
  const sent = [];
  const channel = { id: "system", isTextBased: () => true, send: async p => { sent.push(p); return { id: String(sent.length), edit: async () => {} }; }, messages: { fetch: async () => ({ edit: async () => {} }) } };
  const runtime = createAccountRuntime({ brokers: [broker], receipts, readOnly, executionMode: mode,
    client: { guilds: { fetch: async () => ({ channels: { fetch: async () => new Map([["system", channel]]) } }) } },
    ownerId: "owner", targetGuildId: "guild", channels: { system: "system", order: "system", execution: "system", journal: "system" },
    trusted: { sourceChannelIds: new Set(["signal"]), sourceBotIds: new Set(["source"]) },
    trackingOptions: { attempts: 0, protectionDelayMs: 0, protectionQueryAttempts: 1 }, enrichNames: async rows => rows });
  const command = async (content, id = `command-${++number}`, author = "owner") => {
    const replies = [];
    await runtime.processOwnerCommand({ id, content, author: { id: author, bot: false }, guildId: "guild", channelId: "system", reply: async p => replies.push(p) });
    return replies.join("\n");
  };
  const add = () => command(`!account manage add ${brokerId} ${environment} NASDAQ:TEST 5 90 120`);
  return { broker, tracker, receipts, state, runtime, command, add, sent };
}
const payload = { exchange: "NASDAQ", ticker: "TEST", action: "SELL", timeframe: "1D" };
function signal(action = "BUY") { return { requestId: `webhook-${++number}`, receivedAt: new Date().toISOString(), source: "TRADINGVIEW", validation: { ok: true },
  payload: { ...payload, action, price: 100, sl: 90, type: action === "BUY" ? "정석 진입" : "최종 청산" },
  outcome: { decision: action === "BUY" ? "ENTRY_CANDIDATE" : "EXIT_CANDIDATE", signal: { signalCode: action === "BUY" ? "ENTRY_STANDARD" : "EXIT_FINAL" } },
  risk: { verdict: action === "BUY" ? "PAPER_ENTRY" : "PAPER_EXIT" } }; }

(async () => {
  const { latestClosedDate, indicatorInput, indicatorOrderQuantity } = require("../src/executor/indicator-management");
  assert.equal(latestClosedDate("NASDAQ", Date.parse("2026-10-15T19:59:00Z")), "2026-10-14");
  assert.equal(latestClosedDate("NASDAQ", Date.parse("2026-10-15T20:01:00Z")), "2026-10-15");
  assert.equal(latestClosedDate("NASDAQ", Date.parse("2026-11-27T18:01:00Z")), "2026-11-27", "early close and standard time");
  assert.equal(latestClosedDate("NASDAQ", Date.parse("2026-11-26T22:00:00Z")), "2026-11-25", "holiday");
  assert.equal(latestClosedDate("KRX", Date.parse("2026-10-16T06:31:00Z")), "2026-10-16");
  assert.throws(() => latestClosedDate("KRX", Date.parse("2026-11-19T08:00:00Z")), /일정/);
  const details = { date: "2026-10-14", timeframe: "1D", confirmed: true, basis: "ENGINE", sl: 90, tp1: 110, tp2: 120 };
  for (const change of [{ confirmed: false }, { timeframe: "240" }, { basis: "PIVOT" }, { date: "2026-10-15" }, { sl: 0 }, { tp1: 130 }, { arbitrary: 1 }]) {
    assert.throws(() => indicatorInput({ ...details, ...change }, "NASDAQ", clock));
  }
  const daily = fixture();
  const setIndicator = (f, data, id = `indicator-${++number}`) => f.command(`!account indicator KIWOOM mock NASDAQ:TEST ${JSON.stringify(data)}`, id);
  assert.match(await setIndicator(daily, { ...details, quantity: 20 }), /확정 일봉 정보 적용/);
  let closeValue = 100;
  daily.broker.dailyCloseSource = async request => ({ ...request, close: closeValue, adjusted: false, observedAt: clock, source: "fake daily" });
  daily.state.price = 80;
  await daily.runtime.checkManagedStops();
  assert.equal(daily.state.requests.length, 0, "intraday touch is not a daily-close stop");
  assert(!daily.tracker.list().find(o => o.side === "BUY").localStopBreach);
  daily.state.price = 111;
  await daily.runtime.checkManagedStops();
  assert.equal(daily.state.requests[0].quantity, 5, "TP1 is 25% of owned quantity");
  await daily.runtime.checkManagedStops();
  assert.equal(daily.state.requests.length, 1, "pending order never duplicates");
  let sold = daily.tracker.list().find(o => o.side === "SELL");
  daily.tracker.record({ ...sold, status: "CANCELLED", filledQuantity: 2, fillPrice: 111, remainingQuantity: 0 });
  daily.state.holdings[0].quantity = daily.state.holdings[0].tradableQuantity = 18;
  daily.broker.tracker = new OrderTracker(daily.tracker.file);
  await daily.runtime.checkManagedStops();
  assert.equal(daily.state.requests[1].quantity, 3, "cancelled partial fill resumes only unfilled stage quantity after restart");
  sold = daily.broker.tracker.list().find(o => o.side === "SELL" && o.status === "ACCEPTED");
  daily.broker.tracker.record({ ...sold, status: "FILLED", filledQuantity: 3, fillPrice: 111, remainingQuantity: 0 });
  daily.state.holdings[0].quantity = daily.state.holdings[0].tradableQuantity = 15;
  await daily.runtime.checkManagedStops();
  assert.equal(daily.state.requests.length, 2, "finished TP1 not repeated");
  assert.match(await setIndicator(daily, { ...details, event: "PARTIAL_1" }), /적용/);
  await daily.runtime.checkManagedStops();
  assert.equal(daily.state.requests.length, 2, "14-line trim shares already-filled TP1 stage");
  daily.state.price = 121;
  await daily.runtime.checkManagedStops();
  assert.equal(daily.state.requests[2].quantity, 7, "TP2 is floor(remaining 15 * 50%)");
  sold = daily.broker.tracker.list().find(o => o.side === "SELL" && o.status === "ACCEPTED");
  daily.broker.tracker.record({ ...sold, status: "FILLED", filledQuantity: 7, fillPrice: 121, remainingQuantity: 0 });
  daily.state.holdings[0].quantity = daily.state.holdings[0].tradableQuantity = 8;
  assert.match(await setIndicator(daily, { ...details, trail: 95, event: "PARTIAL_2" }), /적용/);
  await daily.runtime.checkManagedStops();
  assert.equal(daily.state.requests.length, 3, "21-line trim shares already-filled TP2 stage");
  assert.match(await setIndicator(daily, { ...details, trail: 94 }), /상향/);
  assert.match(await setIndicator(daily, { ...details, trail: 95, event: "FINAL" }), /적용/);
  await daily.runtime.checkManagedStops();
  assert.equal(daily.state.requests[3].quantity, 8, "final exits only managed remainder");
  const finalRecord = managedExitRecord(daily.broker, daily.receipts, payload, 121, clock);
  assert.equal(indicatorOrderQuantity({ ...finalRecord, manualPlanRevision: 1 }, daily.broker.tracker.list(), 8), 0, "stale plan cannot sell");

  const closeStop = fixture();
  assert.match(await setIndicator(closeStop, { ...details, quantity: 20 }), /적용/);
  closeStop.broker.dailyCloseSource = async request => ({ ...request, close: 89, adjusted: false, observedAt: clock, source: "fake daily" });
  closeStop.state.price = 105;
  await closeStop.runtime.checkManagedStops();
  assert.equal(closeStop.state.requests[0].quantity, 20, "confirmed close breach exits even after price rebounds");
  assert.equal(closeStop.tracker.list().find(o => o.side === "BUY").localStopBreach.basis, "DAILY_CLOSE");
  const equalStop = fixture();
  await setIndicator(equalStop, { ...details, quantity: 20 });
  equalStop.broker.dailyCloseSource = async request => ({ ...request, close: 90, adjusted: false, observedAt: clock, source: "fake daily" });
  await equalStop.runtime.checkManagedStops();
  assert.equal(equalStop.state.requests.length, 0, "academy says below the stop, not equal");
  const imported = fixture(); await imported.add();
  const priorEntry = imported.tracker.list()[0];
  imported.tracker.record({ orderNo: "prior-tp1", requestId: "prior-tp1", symbol: "TEST", market: "NASDAQ", environment: "mock",
    side: "SELL", status: "FILLED", orderQuantity: 1, filledQuantity: 1, remainingQuantity: 0, fillPrice: 115,
    positionEntryRequestId: priorEntry.requestId, partialExitStage: "TP1", timeframe: "1D", createdAt: new Date(clock + 1).toISOString() });
  imported.state.holdings[0].quantity = imported.state.holdings[0].tradableQuantity = 19;
  assert.match(await setIndicator(imported, details), /적용/);
  imported.broker.dailyCloseSource = async request => ({ ...request, close: 100, adjusted: false, observedAt: clock, source: "fake" });
  imported.state.price = 115;
  await imported.runtime.checkManagedStops();
  assert.equal(imported.state.requests.length, 0, "real prior TP1 fills are inherited, not replayed");

  assert.equal(executionMode(), "signals");
  const { discordStructure } = require("../src/discord/channel-layout");
  const manualChannels = discordStructure(false).flatMap(([, names]) => names);
  assert(manualChannels.includes("시스템상태"));
  assert(manualChannels.includes("시장-브리핑"));
  assert(!manualChannels.includes("알람설정"));
  assert(!manualChannels.some(n => /매매신호|주문승인|관찰|모멘텀/.test(n)));
  assert(discordStructure(true).flatMap(([, names]) => names).includes("매매신호"));
  assert(discordStructure(true).flatMap(([, names]) => names).includes("미국-시그널"));
  assert.throws(() => executionMode("manual"));
  const retired = signalSubscriptions({ ACCOUNT_EXECUTION_MODE: "manual-exits", ACCOUNT_SOURCE_CHANNEL_IDS: "deleted", ACCOUNT_SOURCE_BOT_IDS: "old" });
  assert.equal(retired.sourceChannelIds.size, 0);
  assert.equal(retired.sourceBotIds.size, 0);
  assert.equal(signalSubscriptions({ ACCOUNT_EXECUTION_MODE: "manual-exits" }).sourceChannelIds.size, 0);
  assert.throws(() => signalSubscriptions({}), /원본 채널/);
  assert.throws(() => signalSubscriptions({ ACCOUNT_EXECUTION_MODE: "typo" }));
  assert.deepEqual([...signalSubscriptions({ ACCOUNT_SOURCE_CHANNEL_IDS: "one,two", ACCOUNT_SOURCE_BOT_IDS: "bot" }).sourceChannelIds], ["one", "two"]);
  assert.notEqual(policyFingerprint({}), policyFingerprint({ ACCOUNT_EXECUTION_MODE: "manual-exits" }));
  for (const text of ["!account manage add KIWOOM live NASDAQ:TEST -1 90 120", "!account manage add KIWOOM live NASDAQ:TEST 1.5 90 120", "!account manage add KIWOOM live NASDAQ:TEST 5 120 90", "!account manage add KIWOOM live KRX:0173Y0 5 90 120", "!account manage add KIWOOM live NASDAQ:TEST 5 90 120 trailing"]) assert.throws(() => parseManagementCommand(text));
  assert.equal(parseManagementCommand("!계좌 관리 등록 키움 모의 KRX:005930 2 90000 120000").quantity, 2);
  const f = fixture();
  assert.match(await f.add(), /등록/);
  assert.equal(f.state.requests.length, 0, "registration is not an order");
  let entry = f.tracker.list()[0];
  assert.equal(entry.manualAdoption.basis, "BROKER_HOLDING_NOT_BOT_FILL");
  assert.equal(managedPosition(f.tracker.list(), payload, "mock").quantity, 5);
  assert.match(await f.add(), /중복/);
  assert.equal(f.tracker.list().length, 1);
  assert.match(await f.command("!account manage add KIWOOM live NASDAQ:TEST 1 90 120"), /환경/);
  assert.equal(await f.command("!account manage remove KIWOOM mock NASDAQ:TEST", "foreign", "not-owner"), "");
  assert.equal(f.tracker.list()[0].managementRetired, undefined);
  assert.match(await f.command("!account manage update KIWOOM mock NASDAQ:TEST 80 130"), /상향/);
  assert.match(await f.command("!account manage update KIWOOM mock NASDAQ:TEST 95 130"), /수정/);
  entry = f.tracker.list()[0];
  assert.equal(entry.manualExitPlan.revision, 2);
  const webhook = signal("SELL");
  assert(positionSignalBlock(webhook, managedPosition(f.tracker.list(), payload, "mock")));
  assert.equal(observeManagedTrail(f.broker, webhook), false);
  assert.equal((await ensureProtection(f.broker, f.receipts, payload, () => true)).status, "SERVER_MONITORED");
  assert.equal((await f.runtime.execute(f.broker, signal(), { manual: true })).status, "NO_ACTION");
  const buy = signal(); f.receipts.putDeferred(f.broker.id, buy, 60000);
  await f.runtime.retryDeferred(); assert.equal(f.receipts.listDeferred().length, 0);
  for (const action of ["BUY", "SELL"]) {
    const r = signal(action);
    await f.runtime.processMessage({ id: r.requestId, author: { id: "source", bot: true }, channelId: "signal", embeds: [{ footer: { text: encodeSignalEnvelope(r) } }] });
    assert.equal(f.receipts.state.signals[r.requestId].progress.KIWOOM.status, "NO_ACTION");
  }
  assert.equal(f.state.requests.length, 0);
  f.receipts.setAutoTrading(false); f.state.price = 80;
  await f.runtime.checkManagedStops(); assert.equal(f.state.requests.length, 0, "OFF is authoritative");
  f.receipts.setAutoTrading(true); f.state.quoteAge = 60000;
  await f.runtime.checkManagedStops(); assert.equal(f.state.requests.length, 0, "stale quote never triggers");
  f.state.quoteAge = 0; f.state.holdings[0].quantity = 3;
  await f.runtime.checkManagedStops(); assert.equal(f.state.requests.length, 0, "balance shortage is not inferred liquidation");
  f.state.holdings[0].quantity = 20;
  await f.runtime.checkManagedStops();
  assert.equal(f.state.requests.length, 1); assert.equal(f.state.requests[0].quantity, 5, "only designated five of twenty shares");
  assert.equal(f.state.requests[0].side, "SELL");
  assert(f.tracker.list().find(o => o.manualExitPlan).localStopBreach);
  await f.runtime.checkManagedStops(); assert.equal(f.state.requests.length, 1, "no duplicate pending stop");
  assert.match(await f.command("!account manage remove KIWOOM mock NASDAQ:TEST"), /대조/);

  const partial = fixture(); await partial.add(); partial.state.price = 80;
  await partial.runtime.checkManagedStops();
  const partiallySold = partial.tracker.list().find(o => o.side === "SELL");
  partial.tracker.record({ ...partiallySold, status: "CANCELLED", filledQuantity: 2, fillPrice: 80, remainingQuantity: 0 });
  partial.state.holdings[0].quantity = 18;
  partial.state.holdings[0].tradableQuantity = 18;
  partial.broker.tracker = new OrderTracker(partial.tracker.file);
  assert.equal(managedPosition(partial.broker.tracker.list(), payload, "mock").quantity, 3, "reloaded ledger deducts partial fill");
  partial.state.price = 105; clock += 1000;
  await partial.runtime.checkManagedStops();
  assert.equal(partial.state.requests.length, 2, "stop breach survives reload and rebound");
  assert.equal(partial.state.requests[1].quantity, 3, "only unfilled designated remainder, not manual shares");

  const target = fixture("live"); await target.add(); target.state.price = 130;
  await target.runtime.checkManagedStops();
  assert.equal(target.state.requests.length, 1); assert.equal(target.state.requests[0].quantity, 5, "target is full managed exit, not old 25% TP");
  assert.equal(target.tracker.list().find(o => o.side === "SELL").fullExit, true);
  assert.equal(target.tracker.list().find(o => o.side === "SELL").manualPlanRevision, 1);
  const kis = fixture("mock", "manual-exits", false, "KIS");
  assert.match(await kis.add(), /등록/); kis.state.price = 80;
  await kis.runtime.checkManagedStops();
  assert.equal(kis.state.requests.length, 1);
  assert.equal(kis.state.requests[0].quantity, 5);
  const legacy = fixture(); await legacy.add(); legacy.broker.protectionEnabled = false;
  legacy.tracker.record({ ...legacy.tracker.list()[0], manualExitPlan: undefined, timeframe: "240", strategyId: undefined, source: "TRADINGVIEW" });
  legacy.state.price = 80;
  await legacy.runtime.checkManagedStops();
  assert.equal(legacy.state.requests.length, 1, "manual mode preserves legacy mock stop monitoring");
  assert.equal(legacy.state.requests[0].quantity, 5);

  for (const brokerId of ["KIWOOM", "KIS"]) {
    const migrated = fixture("mock", "manual-exits", false, brokerId); await migrated.add();
    const original = { ...migrated.tracker.list()[0], manualExitPlan: undefined, timeframe: "240", strategyId: undefined,
      signalCode: undefined, source: "TRADINGVIEW", target2: 150 };
    migrated.tracker.record(original);
    if (brokerId === "KIS") migrated.broker.strategy = undefined;
    const plan = { payload, quantity: 5, stop: 95, target: 125, evidence: { source: "indicator UI", timeframe: "1D", barDate: "2026-10-15" } };
    const account = { currentHoldings: [{ tradableQuantity: 5 }], currentPositionQuantity: 5, averageEntryPrice: 100 };
    const prepare = (change = {}, changedAccount = account, price = 100) => prepareExistingMockPlan(migrated.broker, migrated.receipts,
      { ...plan, ...change }, changedAccount, price, "migration-test");
    assert.throws(() => prepare({ stop: 89 }), /하향/);
    assert.throws(() => prepare({ stop: 110 }), /승인/);
    assert.throws(() => prepare({}, { ...account, currentPositionQuantity: 4 }), /대조/);
    assert.throws(() => prepare({ target: null }), /목표/);
    assert.throws(() => prepare({ exitOnly: true, target: null, allowBreachedStop: true }), /목표/);
    migrated.broker.environment = "live"; assert.throws(() => prepare(), /모의/); migrated.broker.environment = "mock";
    migrated.receipts.state.attempts[`${brokerId}:unknown`] = { status: "UNKNOWN", symbol: "TEST", market: "NASDAQ" };
    assert.throws(() => prepare(), /불명/); delete migrated.receipts.state.attempts[`${brokerId}:unknown`];
    const prepared = prepare(); migrated.tracker.record(prepared);
    for (const key of ["requestId", "orderNo", "filledQuantity", "fillPrice", "source", "createdAt", "timeframe", "strategyId"]) assert.equal(prepared[key], original[key]);
    assert.equal(prepared.manualExitPlan.previous.target2, 150);
    assert.equal(prepared.target2, null);
    assert.equal(prepare().manualExitPlan.revision, 1, "idempotent migration");
    assert.throws(() => prepare({ target: 130 }), /조건/);
    assert.equal(migrated.state.requests.length, 0, "migration never submits a trade");
    migrated.state.price = 126; migrated.state.quoteAge = 60000;
    await migrated.runtime.checkManagedStops(); assert.equal(migrated.state.requests.length, 0);
    migrated.state.quoteAge = 0;
    await migrated.runtime.checkManagedStops();
    assert.equal(migrated.state.requests.length, 1, "legacy 4H ownership can execute its explicit daily target");
    assert.equal(migrated.state.requests[0].quantity, 5);
    assert.equal(migrated.state.requests[0].side, "SELL");
    await migrated.runtime.checkManagedStops(); assert.equal(migrated.state.requests.length, 1);
  }
  const breached = fixture(); await breached.add();
  breached.tracker.record({ ...breached.tracker.list()[0], manualExitPlan: undefined, strategyId: undefined, timeframe: "240" });
  const stopOnly = prepareExistingMockPlan(breached.broker, breached.receipts,
    { payload, quantity: 5, stop: 110, target: null, exitOnly: true, allowBreachedStop: true,
      evidence: { source: "indicator UI", timeframe: "1D", barDate: "2026-10-15" } },
    { currentHoldings: [{ tradableQuantity: 5 }], currentPositionQuantity: 5, averageEntryPrice: 100 }, 100, "stop-only");
  breached.tracker.record(stopOnly);
  const regularClock = clock; clock = Date.parse("2026-10-16T10:00:00Z");
  await breached.runtime.checkManagedStops();
  assert.equal(breached.state.requests.length, 0);
  assert(!breached.tracker.list().find(o => o.manualExitPlan).localStopBreach, "mock stops only sample executable regular sessions");
  clock = regularClock;
  await breached.runtime.checkManagedStops(); assert.equal(breached.state.requests.length, 1);
  const cancelledStop = breached.tracker.list().find(o => o.side === "SELL");
  breached.tracker.record({ ...cancelledStop, status: "CANCELLED", filledQuantity: 2, remainingQuantity: 0, fillPrice: 100 });
  breached.state.price = 115; clock += 1000;
  await breached.runtime.checkManagedStops();
  assert.equal(breached.state.requests.length, 2, "migrated stop survives rebound");
  assert.equal(breached.state.requests[1].quantity, 3);

  const revise = fixture(); await revise.add();
  const stale = managedExitRecord(revise.broker, revise.receipts, payload, 125);
  await revise.command("!account manage update KIWOOM mock NASDAQ:TEST 95 130");
  assert(manualRecordBlock(revise.broker, stale, "manual-exits"));
  assert.equal((await revise.runtime.executeOrDefer(revise.broker, stale)).status, "NO_ACTION");
  await revise.command("!account manage remove KIWOOM mock NASDAQ:TEST");
  assert.equal(managedPosition(revise.tracker.list(), payload, "mock").quantity, 0);
  assert.equal(revise.state.requests.length, 0);
  assert.match(await revise.add(), /등록/);

  const rejected = fixture(); rejected.state.holdings[0].tradableQuantity = 2;
  assert.match(await rejected.add(), /잔고|수량/); assert.equal(rejected.tracker.list().length, 0);
  const ro = fixture("mock", "manual-exits", true); assert.match(await ro.add(), /읽기 전용/);
  const infinity = fixture(); infinity.state.holdings[0].purchasePrice = Infinity;
  assert.match(await infinity.add(), /平|평단|잔고/);
  for (const kind of ["protection", "profitTargets"]) {
    const uncertain = fixture();
    uncertain.receipts.state[kind] ||= {};
    uncertain.receipts.state[kind][`KIWOOM:mock:NASDAQ:TEST${kind === "profitTargets" ? ":TP1" : ""}`] = { requestId: "uncertain-protection", status: "UNKNOWN" };
    assert.match(await uncertain.add(), /보호주문/);
    assert.equal(uncertain.tracker.list().length, 0);
  }
  const excluded = fixture("live"); excluded.broker.strategy.manualOnlySymbols.push("TEST");
  assert.match(await excluded.add(), /수동 전용/);
  const restart = new OrderTracker(target.tracker.file);
  assert.equal(restart.list().find(o => o.manualExitPlan).manualExitPlan.quantity, 5);

  const lost = fixture("live"); await lost.add(); lost.state.price = 80; lost.state.lost = true;
  await lost.runtime.checkManagedStops(); await lost.runtime.checkManagedStops();
  assert.equal(lost.state.requests.length, 1, "lost ACK never resubmits blindly");

  clock = Date.parse("2026-10-16T00:30:00Z");
  const night = fixture("live"); await night.add(); night.state.price = 80;
  await night.runtime.checkManagedStops();
  assert.equal(night.state.requests.length, 1, "enabled overnight exit uses existing sell route");
  clock = Date.parse("2026-10-17T16:00:00Z");
  const closed = fixture("live"); await closed.add(); closed.state.price = 80;
  await closed.runtime.checkManagedStops();
  assert.equal(closed.state.requests.length, 0, "closed market never submits");
  assert(closed.tracker.list().find(o => o.manualExitPlan).localStopBreach);
  clock = Date.parse("2026-10-19T14:00:00Z"); closed.state.price = 105;
  await closed.runtime.checkManagedStops();
  assert.equal(closed.state.requests.length, 1, "closed-session stop retained until executable session");

  const kr = fixture("live"); clock = Date.parse("2026-10-16T01:00:00Z");
  kr.state.holdings[0].code = "005930";
  assert.match(await kr.command("!account manage add KIWOOM live KRX:005930 5 90 120"), /등록/);
  kr.state.price = 130;
  await kr.runtime.checkManagedStops();
  assert.equal(kr.state.requests.length, 1, "domestic exits use domestic session, not US session");
  assert.equal(kr.state.requests[0].symbol, "005930");
  console.log("manual exit plans OK: explicit ownership, mode gates, validation, stale quotes, stops, targets, restart, lost ACK, domestic session");
})().finally(() => { global.Date = RealDate; fs.rmSync(directory, { recursive: true, force: true }); }).catch(error => { console.error(error); process.exitCode = 1; });
