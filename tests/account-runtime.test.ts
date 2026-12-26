"use strict";

const assert = require("node:assert/strict");
require("./entry-allocation.test");
const { createAccountRuntime, SignalReceiptStore, queueSignalRecheck } = require("../src/executor/account-executor");
const { encodeSignalEnvelope } = require("../src/discord/discord-signal-envelope");

// 네트워크·자격증명·실주문 없는 실행 경로 회귀검증.
const RealDate = Date;
let clock = new RealDate("2026-09-08T14:00:00Z").getTime();
global.Date = class extends RealDate {
  constructor(value?: any) { super(value === undefined ? clock : value); }
  static now() { return clock; }
} as DateConstructor;

function record(id, action = "BUY") {
  return { requestId: id, receivedAt: new Date().toISOString(),
    payload: { ticker: "TEST", name: "테스트", exchange: "NASDAQ", timeframe: "240", action, price: 100, sl: 90, conviction: "B", daily_trend: "BULL", daily_ema_aligned: true, daily_above_200ma: true },
    outcome: { decision: action === "BUY" ? "ENTRY_CANDIDATE" : "EXIT_IF_FILLED", signal: { signalCode: action === "BUY" ? "ENTRY_STANDARD" : "EXIT_FINAL" } },
    risk: { verdict: action === "BUY" ? "PAPER_ENTRY" : "PAPER_EXIT" } };
}

function fixture(ids = ["KIS"], environment = "mock", readOnly = false, entryAllocation = false) {
  const receipts = new SignalReceiptStore(null, true);
  const sent = [];
  const messages = new Map();
  let discordFails = false;
  const channel = { id: "order", isTextBased: () => true, messages: { fetch: async id => {
    if (discordFails) throw new Error("Discord offline");
    if (typeof id !== "string") return messages;
    if (!messages.has(id)) throw Object.assign(new Error("Unknown Message"), { code: 10008 });
    return messages.get(id);
  } }, send: async (message) => {
    if (discordFails) throw new Error("Discord offline");
    sent.push(message); const id = String(sent.length);
    const saved = { id, embeds: message.embeds, edit: async payload => { if (discordFails) throw new Error("Discord offline"); saved.embeds = payload.embeds; return saved; } };
    messages.set(id, saved); return saved;
  } };
  const brokers = ids.map((id) => {
    const state = { orders: [], requests: [], executions: [], holdings: [], price: 120, failBalance: false, unknown: false, cancels: 0 };
    const tracker = { list: () => state.orders, pending: () => state.orders.filter(o => ["ACCEPTED", "PARTIALLY_FILLED", "CANCEL_REQUESTED"].includes(o.status)),
      record: (order) => { const previous = state.orders.find(o => o.orderNo === order.orderNo); const saved = { ...previous, ...order,
        createdAt: previous?.createdAt || order.createdAt || new Date().toISOString() }; state.orders = [...state.orders.filter(o => o.orderNo !== order.orderNo), saved]; return saved; } };
    const api = {
      getDomesticBalance: async () => { if (state.failBalance) throw new Error("balance unavailable"); return { estimatedAssets: 100000, holdings: [] }; },
      getUsBalances: async () => [{ holdings: state.holdings }],
      getUsBalance: async () => ({ holdings: state.holdings }),
      getUsCash: async () => ({ usd: 100000 }),
      getUsQuote: async () => ({ currentPrice: state.price }),
      getUsOrderBook: async () => ({ bid: state.price - 0.1, ask: state.price, currentPrice: state.price, observedAt: clock }),
      getUsOrderExecutions: async () => state.executions,
      placeUsLimitOrder: async (request) => { state.requests.push(request); if (state.unknown) throw Object.assign(new Error("lost response"), { orderStatusUnknown: true }); return { orderNo: String(state.requests.length), status: "ACCEPTED", symbol: request.symbol, side: request.side }; },
      cancelUsOrder: async () => { state.cancels++; return { status: "CANCEL_REQUESTED", cancellationOrderNo: "c1" }; },
    };
    return { id, label: id, environment, protectionEnabled: false, tracker, domesticClient: api, overseasClient: api, state };
  });
  const guild = { channels: { fetch: async () => new Map(["order", "execution", "system", "journal"]
    .map(id => [id, id === "order" ? channel : { ...channel, id, name: id }])) } };
  const channels: Record<string, string> = { order: "order", execution: "execution", system: "system", journal: "journal" };
  const runtime = createAccountRuntime({ brokers, receipts, client: { guilds: { fetch: async () => guild } },
    ownerId: "owner", targetGuildId: "guild", channels, readOnly, entryAllocation,
    trusted: { sourceChannelIds: new Set(["signal"]), sourceBotIds: new Set(["source"]) },
    trackingOptions: { attempts: 0 }, enrichNames: async items => items });
  return { runtime, receipts, brokers, sent, messages, channels, channel, guild, failDiscord: value => { discordFails = value; } };
}

function message(r) { return { id: r.requestId, channelId: "signal", author: { id: "source", bot: true }, embeds: [{ footer: { text: encodeSignalEnvelope(r) } }] }; }

(async () => {
  const historyHealth = fixture();
  const oldReview = { orderNo: "old-review", environment: "mock", market: "NYSE", side: "BUY", status: "ACCEPTED",
    createdAt: "2026-09-04T17:30:00Z", reconciliationRequired: true, orderQuantity: 4, filledQuantity: 0, remainingQuantity: 4, limitPrice: 100,
    orderCheck: { lastSuccessAt: new Date(clock).toISOString(), reasonCode: "HISTORY_ONLY_REQUIRES_REVIEW" },
    openOrderEvidence: { capturedAt: new Date(clock).toISOString(), reasonCode: "HISTORY_ONLY_REQUIRES_REVIEW", scope: "CURRENT", matchingOrderNumbers: 0 } };
  historyHealth.brokers[0].state.orders.push(oldReview);
  assert.equal(historyHealth.runtime.runtimeHealth().uncertainOrders, false);
  assert.equal(historyHealth.runtime.runtimeHealth().historicalReviewCount, 1);
  assert.equal(historyHealth.brokers[0].tracker.pending().length, 1, "health classification never closes an order or releases reservations");
  assert.equal(oldReview.reconciliationRequired, true);
  historyHealth.receipts.state.attempts["KIS:new"] = { status: "UNKNOWN" };
  assert.equal(historyHealth.runtime.runtimeHealth().uncertainOrders, true, "new unknown submission still alerts");
  delete historyHealth.receipts.state.attempts["KIS:new"];
  historyHealth.receipts.state.protection = { test: { status: "UNKNOWN" } };
  assert.equal(historyHealth.runtime.runtimeHealth().uncertainOrders, true, "unknown protection still alerts");
  delete historyHealth.receipts.state.protection["test"];
  historyHealth.brokers[0].environment = "live";
  assert.equal(historyHealth.runtime.runtimeHealth().uncertainOrders, true, "live reconciliation rules unchanged");
  assert.equal(historyHealth.brokers[0].state.requests.length, 0);
  // New selective profile uses fake APIs only; existing mock policy below remains unchanged.
  const selectiveClock = clock;
  clock = Date.parse("2026-09-08T17:31:20Z");
  const selective = fixture(["KIWOOM"], "live"), sb: any = selective.brokers[0];
  const selectiveId = require("../src/trading/selective-strategy").SELECTIVE;
  sb.strategy = { id: selectiveId, costBps: 10, slippageBps: 10, quoteTimeZone: "America/New_York", instruments: {
    TEST: { kind: "STOCK", sector: "Synthetic", source: "https://example.test", verifiedAt: new Date(clock).toISOString() },
    NEXT: { kind: "STOCK", sector: "Other", source: "https://example.test", verifiedAt: new Date(clock).toISOString() },
  } };
  sb.protectionEnabled = true; sb.state.price = 100;
  Object.assign(sb.overseasClient, { getUsCash: async () => ({ usd: 10000, usdExchangeRate: 1000 }),
    getAccountEquity: async () => ({ equity: 20000 }),
    getUsOrderableCash: async () => ({ cash: 10000, quantity: 100 }),
    getUsOrderBook: async () => ({ bid: 99.9, ask: 100, currentPrice: 100, observedAt: clock }) });
  const sr: any = record("selective-buy");
  sr.receivedAt = "2026-09-08T17:30:01Z";
  Object.assign(sr.payload, { schema_ver: "5.0", bar_time: Date.parse("2026-09-08T13:30Z"), price: 100, sl: 95, tp1: 115, tp2: 125,
    max_stop: 7, sl_wide: false, conviction: "A", grade: "GO", htf: "D", htf_trend: "BULL", htf_ema_aligned: true, htf_above_200ma: true,
    indicator_stock: { rs_rating: 90, rel_vol: 2, energy: 10, energy_limit: 20, overheat: false, sb_z: 1, res_dist: 20 },
    indicator_market: { bad: false, htf_volume: "NEUTRAL" }, indicator_position: { held: true, bars: 0 } });
  const accepted = await selective.runtime.execute(sb, structuredClone(sr));
  assert.equal(accepted.status, "ACCEPTED"); assert.equal(sb.state.requests[0].quantity, 18);
  assert.equal(accepted.strategyId, selectiveId); assert.equal(accepted.target1, 115); assert.equal(accepted.target2, 125);
  // Daily close executes immediately in after-hours, once; stale signals and
  // unrelated 4H exits cannot revive or change it. Fake broker APIs only.
  const beforeDaily = clock;
  const daily = fixture(["KIWOOM"], "live"), db: any = daily.brokers[0];
  db.strategy = { ...structuredClone(sb.strategy), id: "LA-1D-RTH-1.0", partialExitPolicy: "2026-10-shared-stages" };
  db.protectionEnabled = true; db.state.price = 100;
  for (const key of ["getUsCash", "getAccountEquity", "getUsOrderableCash", "getUsOrderBook"]) db.overseasClient[key] = sb.overseasClient[key];
  clock = Date.parse("2026-09-08T20:00:01Z");
  const dr = structuredClone(sr); dr.requestId = "daily-entry"; dr.receivedAt = new Date().toISOString();
  Object.assign(dr.payload, { timeframe: "D", htf: "W", bar_time: Date.parse("2026-09-08T13:30Z") });
  dr.payload.indicator_stock.ema_align = "정배열"; dr.payload.indicator_market.htf_align = "정배열";
  await daily.runtime.processMessage(message(dr));
  assert.equal(db.state.requests.length, 1, JSON.stringify(daily.receipts.state.signals));
  clock += 1000;
  const wrongDailyExit = record("4h-crash", "SELL"); wrongDailyExit.outcome.signal.signalCode = "EXIT_CRASH";
  await daily.runtime.processMessage(message(wrongDailyExit));
  assert.equal(daily.receipts.supersededEntry("KIWOOM", dr), false, "4H crash cannot invalidate a daily entry");
  await daily.runtime.retryInbox();
  assert.equal(db.state.requests.length, 1, JSON.stringify(daily.receipts.state.signals));
  assert.equal(db.tracker.list()[0].strategyId, "LA-1D-RTH-1.0"); assert.equal(db.tracker.list()[0].timeframe, "D");
  await daily.runtime.retryInbox(); assert.equal(db.state.requests.length, 1);
  clock = Date.parse("2026-09-10T13:35Z"); assert.equal((await daily.runtime.execute(db, structuredClone(dr))).status, "EXPIRED");
  const dailySell = fixture(["KIWOOM"], "live"), ds: any = dailySell.brokers[0];
  ds.strategy = structuredClone(db.strategy); ds.state.price = 110;
  ds.tracker.record({ ...db.tracker.list()[0], status: "FILLED", filledQuantity: 18, remainingQuantity: 0, fillPrice: 100 });
  ds.state.holdings = [{ code: "TEST", quantity: 18, tradableQuantity: 18, purchasePrice: 100, currentPrice: 110 }];
  clock = Date.parse("2026-09-10T20:00:01Z");
  const dailyExit = record("daily-final", "SELL");
  Object.assign(dailyExit.payload, { timeframe: "D", price: 110, sl: 95, bar_time: Date.parse("2026-09-10T13:30Z") });
  await dailySell.runtime.processMessage(message(dailyExit));
  assert.equal(ds.state.requests.length, 1, JSON.stringify(dailySell.receipts.state.signals));
  assert.equal(ds.state.requests[0].side, "SELL"); assert.equal(ds.state.requests[0].quantity, 18);
  const retired = fixture(["KIWOOM"], "live"), rb: any = retired.brokers[0];
  rb.strategy = structuredClone(db.strategy); rb.protectionEnabled = true;
  rb.tracker.record({ ...ds.tracker.list().find(o => o.side === "BUY"), managementRetired: { basis: "broker-zero-and-owner-confirmation" } });
  let retiredQuoteCalls = 0;
  rb.overseasClient.getUsQuote = async () => { retiredQuoteCalls++; throw Error("retired symbol should not be monitored"); };
  await retired.runtime.checkManagedStops();
  assert.equal(retiredQuoteCalls, 0, "retired manual cycle cannot keep producing price/protection warnings");
  assert.equal(rb.state.requests.length, 0);
  clock = beforeDaily;
  // Explicit opt-in mock DAILY uses the same decisions and independent budgets,
  // but a close signal waits for the next regular session. Old 4H positions survive.
  {
    clock = Date.parse("2026-09-08T20:00:01Z");
    const paper = fixture(["KIWOOM", "KIS"], "mock");
    for (const b of paper.brokers as any[]) {
      b.strategy = { ...structuredClone(db.strategy), environment: "mock" }; b.state.price = 100;
      for (const key of ["getUsCash", "getAccountEquity", "getUsOrderableCash"]) b.overseasClient[key] = sb.overseasClient[key];
      b.overseasClient.getUsOrderBook = async () => ({ bid: b.state.price - 0.1, ask: b.state.price, currentPrice: b.state.price, observedAt: clock });
    }
    const pd = structuredClone(dr); pd.requestId = "mock-daily";
    await paper.runtime.processMessage(message(pd));
    assert.deepEqual(paper.brokers.map(b => b.state.requests.length), [0, 0], "no after-hours mock orders");
    clock = Date.parse("2026-09-09T13:31Z");
    await paper.runtime.retryDeferred(); await paper.runtime.retryInbox();
    assert.deepEqual(paper.brokers.map(b => b.state.requests.length), [1, 1], JSON.stringify(paper.receipts.state.signals));
    assert.deepEqual(paper.brokers.map(b => b.state.requests[0].quantity), [18, 18], "same policy sizing, independent mock capital");
    assert.equal(paper.receipts.state.selective, undefined, "live state untouched");
    assert.notEqual(paper.receipts.state.mockDaily.KIWOOM, paper.receipts.state.mockDaily.KIS);
    for (const b of paper.brokers as any[]) {
      b.tracker.record({ ...b.state.orders[0], status: "FILLED", filledQuantity: 18, remainingQuantity: 0, fillPrice: 100 });
      b.state.holdings = [{ code: "TEST", quantity: 18, tradableQuantity: 18, purchasePrice: 100, currentPrice: 110 }]; b.state.price = 110;
    }
    clock = Date.parse("2026-09-09T20:00:01Z");
    const pe = record("mock-daily-exit", "SELL");
    Object.assign(pe.payload, { timeframe: "D", bar_time: Date.parse("2026-09-09T13:30Z"), sl: 95 });
    await paper.runtime.processMessage(message(pe));
    clock = Date.parse("2026-09-10T13:31Z");
    await paper.runtime.retryDeferred(); await paper.runtime.retryInbox();
    assert.deepEqual(paper.brokers.map(b => b.state.requests.length), [2, 2], "closing daily SELL must survive to next mock session");
    assert(paper.brokers.every(b => b.state.requests[1].side === "SELL"));
    const targets = fixture(["KIWOOM", "KIS"], "mock");
    targets.receipts.setBuysPaused(true);
    for (const b of targets.brokers as any[]) {
      b.strategy = { ...structuredClone(db.strategy), environment: "mock" }; b.state.price = 116;
      b.tracker.record({ ...paper.brokers[0].state.orders.find(o => o.side === "BUY"), status: "FILLED", filledQuantity: 18, remainingQuantity: 0, fillPrice: 100 });
      b.state.holdings = [{ code: "TEST", quantity: 18, tradableQuantity: 18, purchasePrice: 100, currentPrice: 116 }];
      b.overseasClient.getUsOrderBook = async () => ({ bid: 115.9, ask: 116, currentPrice: 116, observedAt: clock, source: "KIS:NAS" });
    }
    await targets.runtime.checkManagedStops();
    assert.deepEqual(targets.brokers.map(b => b.state.requests.map(r => [r.side, r.quantity])), [[["SELL", 4]], [["SELL", 4]]], JSON.stringify({ signals: targets.receipts.state.signals, orders: targets.brokers.map(b => b.state.orders) }));
    const legacy = fixture(["KIWOOM"], "mock"), lb: any = legacy.brokers[0];
    lb.strategy = { ...structuredClone(db.strategy), environment: "mock" };
    lb.state.price = 94;
    lb.tracker.record({ requestId: "old-4h", orderNo: "old-4h", environment: "mock", symbol: "TEST", market: "NASDAQ", timeframe: "240",
      side: "BUY", entryType: "PAPER_ENTRY", signalCode: "ENTRY_STANDARD", status: "FILLED", filledQuantity: 10, remainingQuantity: 0, fillPrice: 100, stopPrice: 95 });
    lb.state.holdings = [{ code: "TEST", quantity: 10, tradableQuantity: 10, purchasePrice: 100, currentPrice: 94 }];
    await legacy.runtime.checkManagedStops();
    assert.equal(lb.state.requests.length, 1, "legacy mock stop still exits after daily migration");
    assert.equal(lb.state.orders.find(o => o.orderNo === "old-4h").strategyId, undefined, "legacy holdings not relabeled");
    const oldBuy = record("reject-4h");
    assert.equal((await legacy.runtime.execute(lb, oldBuy)).status, "SKIPPED_TIMEFRAME");
    clock = beforeDaily;
  }
  // Daily candidates survive after-hours price rejection; session changes do not
  // renew expiry, bypass SL invalidation, or duplicate a submitted order.
  {
  function dailyFixture() {
    const f = fixture(["KIWOOM"], "live"), b: any = f.brokers[0];
    b.strategy = structuredClone(db.strategy); b.protectionEnabled = true; b.state.price = 100;
    for (const key of ["getUsCash", "getAccountEquity", "getUsOrderableCash"]) b.overseasClient[key] = sb.overseasClient[key];
    b.overseasClient.getUsOrderBook = async () => ({ bid: b.state.price - 0.1, ask: b.state.price, currentPrice: b.state.price, observedAt: clock });
    return f;
  }
  // A filled after-hours entry without a native STOP no longer vetoes unrelated BUYs.
  function coverageFixture() {
    const f = dailyFixture(), b: any = f.brokers[0];
    f.receipts.state.selective = { initialBudgetKrw: 10000000 };
    b.tracker.record({ ...db.tracker.list()[0], orderNo: "held", status: "FILLED", filledQuantity: 18, remainingQuantity: 0, fillPrice: 100 });
    b.state.holdings = [{ code: "TEST", quantity: 18, tradableQuantity: 18, purchasePrice: 100, currentPrice: 100 }];
    return f;
  }
  clock = Date.parse("2026-09-08T20:00:02Z");
  const nextDaily = structuredClone(dr); nextDaily.requestId = "daily-next"; nextDaily.payload.ticker = "NEXT";
  const covered = coverageFixture(), coveredBroker: any = covered.brokers[0];
  const coveredResult = await covered.runtime.execute(coveredBroker, structuredClone(nextDaily));
  assert.equal(coveredResult.status, "ACCEPTED", JSON.stringify(coveredResult));
  assert.equal(coveredBroker.state.requests[0].symbol, "NEXT");
  assert.equal(coveredBroker.tracker.list().find(o => o.orderNo === "held").confirmedTrailStop, undefined, "server evidence is not a fabricated native STOP");
  for (const failure of ["stale", "missing", "balance", "breach", "unknown"]) {
    const f = coverageFixture(), b: any = f.brokers[0];
    if (failure === "balance") b.state.holdings[0].quantity = 17;
    if (failure === "unknown") f.receipts.state.protection = { "KIWOOM:live:NASDAQ:TEST": { requestId: "unknown-stop", status: "UNKNOWN" } };
    const original = b.overseasClient.getUsOrderBook;
    b.overseasClient.getUsOrderBook = async request => {
      if (request.symbol !== "TEST") return original(request);
      assert.equal(request.exchange, "ND", "actual Kiwoom exchange code");
      if (failure === "missing") throw Error("owner quote unavailable");
      return { bid: failure === "breach" ? 94 : 99.9, ask: 100, currentPrice: 100, observedAt: clock - (failure === "stale" ? 60000 : 0) };
    };
    b.stopQuoteSource = async () => ({ bid: 99.9, ask: 100, currentPrice: 100, observedAt: clock });
    const result = await f.runtime.execute(b, structuredClone(nextDaily));
    assert.equal(result.status, "DEFER_REQUIRED", failure);
    assert.equal(b.state.requests.length, 0, failure);
    if (failure === "breach") assert(b.tracker.list()[0].localStopBreach, "latch stop breach before any new BUY");
  }
  const pyramid = coverageFixture(), pb: any = pyramid.brokers[0]; pb.state.price = 99;
  pb.state.holdings[0].currentPrice = 99;
  const pa = structuredClone(dr); pa.requestId = "daily-server-add";
  Object.assign(pa.payload, { price: 99, sl: 97, indicator_position: { held: true, bars: 0, trail_sl: 97 } });
  pa.risk.verdict = "PAPER_ADD"; pa.outcome.signal.signalCode = "ADD_PYRAMID";
  await pyramid.runtime.processMessage(message(pa));
  assert.equal(pb.state.requests.length, 1, JSON.stringify(pyramid.receipts.state.signals));
  assert.equal(pb.state.requests[0].quantity, 9, "losing pyramid uses raised durable server SL and original 50% cap");
  assert.equal(pb.tracker.list().find(o => o.orderNo === "held").requestedTrailStop, 97);
  const noRaise = coverageFixture(), nrb: any = noRaise.brokers[0];
  assert.equal((await noRaise.runtime.execute(nrb, structuredClone(pa))).status, "DEFER_REQUIRED", "unpersisted raised signal SL cannot count as protection");
  assert.equal(nrb.state.requests.length, 0);
  const queuedCoverage = coverageFixture(), qcb: any = queuedCoverage.brokers[0];
  qcb.overseasClient.placeUsLimitOrder = async request => { clock += 60000; request.canSubmit(); throw Error("expired coverage must stop before HTTP"); };
  await assert.rejects(queuedCoverage.runtime.execute(qcb, structuredClone(nextDaily)), /보호 확인 만료/);
  assert.equal(qcb.state.requests.length, 0);
  clock = Date.parse("2026-09-08T20:00:01Z");
  const carry = dailyFixture(), cb: any = carry.brokers[0]; cb.state.price = 102;
  await carry.runtime.processMessage(message(dr));
  assert.equal(cb.state.requests.length, 0);
  clock = Date.parse("2026-09-09T01:00Z"); await carry.runtime.retryInbox();
  assert.equal(cb.state.requests.length, 0, "no overnight BUY");
  assert.equal(carry.receipts.listDeferred()[0].expiresAt, Date.parse("2026-09-09T20:00Z"));
  cb.state.price = 100; clock = Date.parse("2026-09-09T13:31Z");
  await carry.runtime.retryDeferred(); await carry.runtime.retryInbox();
  assert.equal(cb.state.requests.length, 1, JSON.stringify(carry.receipts.state.signals));
  await carry.runtime.retryDeferred(); await carry.runtime.retryInbox();
  assert.equal(cb.state.requests.length, 1, "carryover executes once");
  clock = Date.parse("2026-09-08T20:00:01Z");
  const invalid = dailyFixture(), ib: any = invalid.brokers[0]; ib.state.price = 102;
  await invalid.runtime.processMessage(message(dr));
  clock += 60000; ib.state.price = 94; await invalid.runtime.retryInbox();
  clock += 60000; ib.state.price = 100; await invalid.runtime.retryInbox(); await invalid.runtime.retryDeferred();
  assert.equal(ib.state.requests.length, 0, "SL-breached candidate never revives on rebound");
  // If the price moves between sizing and the final pre-submit quote, recalculate
  // later rather than permanently discarding the candidate or submitting twice.
  clock = Date.parse("2026-09-08T20:00:01Z");
  const changed = dailyFixture(), chb: any = changed.brokers[0]; let books = 0;
  chb.overseasClient.getUsOrderBook = async () => {
    const price = ++books === 2 ? 100.1 : 100;
    return { bid: price - 0.1, ask: price, currentPrice: price, observedAt: clock };
  };
  await changed.runtime.processMessage(message(dr)); assert.equal(chb.state.requests.length, 0);
  clock += 60000; await changed.runtime.retryInbox();
  assert.equal(chb.state.requests.length, 1, JSON.stringify(changed.receipts.state.signals));
  // Fresh overnight SL observation persists but cannot place an overnight order.
  // At the next supported session the latched exit remains valid after rebound.
  const night = dailyFixture(), nb: any = night.brokers[0]; nb.protectionEnabled = false;
  nb.tracker.record({ ...db.tracker.list()[0], status: "FILLED", filledQuantity: 18, remainingQuantity: 0, fillPrice: 100 });
  nb.state.holdings = [{ code: "TEST", quantity: 18, tradableQuantity: 18, purchasePrice: 100, currentPrice: 94 }];
  clock = Date.parse("2026-09-09T01:00Z"); nb.state.price = 94;
  await night.runtime.checkManagedStops();
  assert(nb.tracker.list()[0].localStopBreach, "persist observed stop breach");
  assert.equal(nb.state.requests.length, 0, "unverified overnight execution stays disabled");
  assert.equal(night.receipts.listDeferred().length, 1);
  nb.state.price = 98; clock = Date.parse("2026-09-09T08:01Z");
  await night.runtime.retryDeferred();
  assert.equal(nb.state.requests.length, 1, JSON.stringify(night.receipts.state.signals));
  assert.equal(nb.state.requests[0].side, "SELL"); assert.equal(nb.state.requests[0].quantity, 18);
  await night.runtime.checkManagedStops(); assert.equal(nb.state.requests.length, 1, "pending stop is not duplicated");
  const staleNight = dailyFixture(), snb: any = staleNight.brokers[0]; snb.protectionEnabled = false;
  snb.tracker.record({ ...db.tracker.list()[0], status: "FILLED", filledQuantity: 18, remainingQuantity: 0, fillPrice: 100 });
  clock = Date.parse("2026-09-09T01:00Z");
  snb.overseasClient.getUsOrderBook = async () => ({ bid: 94, ask: 94.1, currentPrice: 94, observedAt: clock - 60000 });
  await staleNight.runtime.checkManagedStops();
  assert.equal(snb.tracker.list()[0].localStopBreach, undefined, "stale overnight quote is not breach evidence");
  assert.equal(staleNight.receipts.listDeferred().length, 0); assert.equal(snb.state.requests.length, 0);
  const enabledNight = dailyFixture(), enb: any = enabledNight.brokers[0];
  enb.protectionEnabled = false; enb.overnightSellEnabled = true;
  enb.tracker.record({ ...db.tracker.list()[0], status: "FILLED", filledQuantity: 18, remainingQuantity: 0, fillPrice: 100 });
  enb.state.holdings = [{ code: "TEST", quantity: 18, tradableQuantity: 18, purchasePrice: 100, currentPrice: 94 }];
  enb.state.price = 94;
  await enabledNight.runtime.checkManagedStops();
  assert.equal(enb.state.requests.length, 1, "explicitly enabled overnight stop submits through the owning broker");
  assert.equal(enb.state.requests[0].side, "SELL"); assert.equal(enb.state.requests[0].quantity, 18);
  assert.equal(enb.state.requests[0].price, 93.9, "fresh owner bid, not old signal/stop price");
  await enabledNight.runtime.checkManagedStops();
  assert.equal(enb.state.requests.length, 1, "pending night stop cannot duplicate");
  const fallbackNight = dailyFixture(), fnb: any = fallbackNight.brokers[0]; fnb.protectionEnabled = false;
  fnb.tracker.record({ ...db.tracker.list()[0], status: "FILLED", filledQuantity: 18, remainingQuantity: 0, fillPrice: 100 });
  fnb.overseasClient.getUsOrderBook = async () => { throw Error("primary unavailable"); };
  fnb.stopQuoteSource = async () => ({ bid: 94, ask: 95, currentPrice: 94, observedAt: clock, source: "KIS:BAQ" });
  await fallbackNight.runtime.checkManagedStops();
  assert.equal(fnb.tracker.list()[0].localStopBreach.source, "KIS:BAQ");
  assert.equal(fallbackNight.receipts.listDeferred().length, 1);
  assert.equal(fnb.state.requests.length, 0, "fallback is detection, not permission to send through another account");
  const emptyNight = dailyFixture(), emptyBroker: any = emptyNight.brokers[0];
  emptyBroker.tracker.record({ ...db.tracker.list()[0], status: "CANCELLED", filledQuantity: 0, remainingQuantity: 0 });
  let emptyQuoteCalls = 0;
  emptyBroker.overseasClient.getUsOrderBook = async () => { emptyQuoteCalls++; throw Error("no owned shares"); };
  await emptyNight.runtime.checkManagedStops();
  assert.equal(emptyQuoteCalls, 0, "closed/unfilled entry must not create recurring quote failures");
  // A queued exit belonging to an old cycle cannot cancel protection or sell a replacement cycle.
  const obsolete = { ...record("obsolete-stop", "SELL"), source: "LOCAL_LIVE_STOP", positionEntryRequestId: "different-cycle" };
  obsolete.payload.timeframe = "D";
  clock = Date.parse("2026-09-09T08:01Z");
  assert.equal((await staleNight.runtime.execute(snb, obsolete)).status, "NO_ACTION");
  assert.equal(snb.state.requests.length, 0); assert.equal(snb.state.cancels, 0);
  clock = Date.parse("2026-09-08T20:00:01Z");
  const superseded = dailyFixture(), sub: any = superseded.brokers[0]; sub.state.price = 102;
  await superseded.runtime.processMessage(message(dr));
  clock += 1000;
  const cancelDaily = record("daily-cancels-candidate", "SELL"); cancelDaily.payload.timeframe = "D";
  await superseded.runtime.processMessage(message(cancelDaily));
  clock += 60000; sub.state.price = 100; await superseded.runtime.retryInbox();
  assert.equal(sub.state.requests.length, 0, "later daily exit cancels waiting entry");
  const weekendReceipts = new SignalReceiptStore(null, true);
  const weekend = structuredClone(dr); weekend.strategyId = db.strategy.id;
  weekend.executionDeadline = Date.parse("2026-11-02T21:00Z");
  const queuedWeekend = weekendReceipts.putDeferred("KIWOOM", weekend, 86400000, { now: Date.parse("2026-10-30T23:00Z") });
  assert.equal(queuedWeekend.expiresAt, weekend.executionDeadline, "calendar deadline is not truncated by generic 24-hour queue TTL");
  clock = Date.parse("2026-09-08T20:00:01Z");
  const aggressive = dailyFixture(), agb: any = aggressive.brokers[0];
  const ar = structuredClone(dr); ar.requestId = "daily-aggressive"; ar.outcome.signal.signalCode = "ENTRY_AGGRESSIVE";
  ar.payload.conviction = "C"; ar.payload.tp1 = 101; ar.payload.htf_trend = "BEAR";
  ar.payload.indicator_stock.ema_align = "역배열"; ar.payload.indicator_stock.overheat = true;
  ar.payload.indicator_market.bad = true;
  await aggressive.runtime.processMessage(message(ar));
  assert.equal(agb.state.requests.length, 1, JSON.stringify(aggressive.receipts.state.signals));
  assert.equal(agb.state.requests[0].quantity, 4);
  const observation = dailyFixture(), ob: any = observation.brokers[0];
  for (const code of ["PULLBACK_TIMING", "PEG_PULLBACK", "PEG_REBREAK", "SETUP_FORMING", "OVERHEAT_WARNING", "MOMENTUM_BUY", "MOMENTUM_SELL"]) {
    const info = structuredClone(dr); info.requestId = `daily-observation-${code}`; info.outcome.signal.signalCode = code;
    if (!code.startsWith("MOMENTUM_")) { info.outcome.decision = "INFO_ONLY"; info.risk.verdict = "NO_ACTION"; }
    await observation.runtime.processMessage(message(info));
    assert.match(observation.receipts.state.signals[info.requestId].progress.KIWOOM.reason, /정보 반영|별도 전략/);
  }
  assert.equal(ob.state.requests.length, 0, "observations and separate strategies never become trend orders");
  const momentumPair = fixture(["KIWOOM", "KIS"], "mock");
  for (const broker of momentumPair.brokers as any[]) broker.strategy = { ...structuredClone(db.strategy), environment: "mock" };
  for (const code of ["MOMENTUM_BUY", "MOMENTUM_SELL"]) {
    const info = structuredClone(dr); info.requestId = `paired-${code}`; info.outcome.signal.signalCode = code;
    await momentumPair.runtime.processMessage(message(info));
    await momentumPair.runtime.refreshLifecycleCards();
    await momentumPair.runtime.processMessage(message(info));
    await momentumPair.runtime.retryInbox();
    await momentumPair.runtime.refreshLifecycleCards();
    const saved = momentumPair.receipts.state.signals[info.requestId];
    assert.deepEqual(Object.keys(saved.progress).sort(), ["KIS", "KIWOOM"]);
    assert(Object.values(saved.progress).every((p: any) => p.status === "NO_ACTION" && /모멘텀 별도 전략/.test(p.reason)));
    const card = momentumPair.messages.get(saved.messageId);
    assert(card.embeds[0].fields.every(field => /모멘텀 별도 전략/.test(field.value)));
  }
  assert.equal(momentumPair.sent.filter(m => m.embeds?.[0]?.title === "신호별 주문 진행").length, 2, "one card per signal, not one per broker or replay");
  assert.equal(momentumPair.sent.filter(m => /모멘텀 별도 전략/.test(m.content || "")).length, 0, "no redundant standalone notice");
  assert(momentumPair.brokers.every(b => b.state.requests.length === 0), "review does not enable momentum orders");
  const lifecycle = dailyFixture(), lb: any = lifecycle.brokers[0]; lb.protectionEnabled = false;
  lb.tracker.record({ ...db.tracker.list()[0], status: "FILLED", filledQuantity: 18, remainingQuantity: 0, fillPrice: 100 });
  lb.state.holdings = [{ code: "TEST", quantity: 18, tradableQuantity: 18, purchasePrice: 100, currentPrice: 100 }];
  const invalidating = structuredClone(dr); invalidating.requestId = "daily-invalidating";
  invalidating.payload.action = "SELL"; invalidating.outcome = { decision: "WAIT_FOR_CONFIRMATION", signal: { signalCode: "ENTRY_INVALIDATED" } };
  invalidating.risk.verdict = "WAIT";
  await lifecycle.runtime.processMessage(message(invalidating));
  assert.equal(lb.state.requests.length, 0, "invalidation is a buffer, not immediate liquidation");
  assert.equal(lifecycle.receipts.listInvalidations()[0].expiresAt, Date.parse("2026-09-08T20:30Z"));
  const confirmed = structuredClone(invalidating); confirmed.requestId = "daily-confirmed"; confirmed.payload.action = "CHECK";
  confirmed.outcome = { decision: "KEEP_IF_FILLED", signal: { signalCode: "ENTRY_CONFIRMED" } }; confirmed.risk.verdict = "KEEP";
  await lifecycle.runtime.processMessage(message(confirmed));
  assert.equal(lifecycle.receipts.listInvalidations().length, 0);
  const warning = structuredClone(invalidating); warning.requestId = "daily-momentum-ended";
  warning.outcome = { decision: "REVIEW_PARTIAL_EXIT", signal: { signalCode: "MOMENTUM_UP_ENDED" } }; warning.risk.verdict = "REVIEW_PARTIAL_EXIT";
  lb.state.holdings[0].quantity = 180; lb.state.holdings[0].tradableQuantity = 180; lb.state.holdings[0].profitRate = 1; // Includes additional manual shares, still only 18 managed.
  await lifecycle.runtime.processMessage(message(warning));
  assert(lifecycle.sent.some(m => m.embeds?.some(e => e.title?.includes("상승 모멘텀 종료 검토"))), "partial-exit review is not silently dropped");
  assert(lifecycle.sent.some(m => m.embeds?.some(e => e.title?.includes("상승 모멘텀 종료 검토") && !e.description.includes("보유 없음"))), "momentum weakening review can describe trend holdings without trading a separate momentum strategy");
  const reviewCard = lifecycle.sent.flatMap(m => m.embeds || []).find(e => e.title?.includes("상승 모멘텀 종료 검토"));
  const reviewedQuantity = reviewCard.description.match(/일봉 반영 제안\*\*: [^\n]*· (\d+)주/);
  assert(reviewedQuantity && Number(reviewedQuantity[1]) <= 9, "review sizing excludes manual shares");
  lb.state.holdings[0].quantity = 18; lb.state.holdings[0].tradableQuantity = 18;
  assert.equal(lb.state.requests.length, 0);
  const expired = structuredClone(invalidating); expired.requestId = "daily-confirmed-cancel"; expired.payload.action = "CHECK";
  expired.outcome = { decision: "EXIT_IF_FILLED", signal: { signalCode: "ENTRY_EXPIRED" } }; expired.risk.verdict = "PAPER_EXIT";
  const wrongBarExpired = structuredClone(expired); wrongBarExpired.requestId = "daily-other-bar-cancel";
  wrongBarExpired.payload.bar_time -= 86400000;
  await lifecycle.runtime.processMessage(message(wrongBarExpired));
  assert.equal(lb.state.requests.length, 0, "another entry bar cannot liquidate the current cycle");
  assert.match(lifecycle.receipts.state.signals[wrongBarExpired.requestId].progress.KIWOOM.reason, /다른 진입 봉/);
  await lifecycle.runtime.processMessage(message(expired));
  assert.equal(lb.state.requests.length, 1, JSON.stringify(lifecycle.receipts.state.signals));
  assert.equal(lb.state.requests[0].side, "SELL"); assert.equal(lb.state.requests[0].quantity, 18);
  const buffer = dailyFixture(), bfb: any = buffer.brokers[0]; bfb.protectionEnabled = false;
  bfb.tracker.record({ ...db.tracker.list()[0], status: "FILLED", filledQuantity: 18, remainingQuantity: 0, fillPrice: 100 });
  bfb.state.holdings = [{ code: "TEST", quantity: 18, tradableQuantity: 18, purchasePrice: 100, currentPrice: 100 }];
  await buffer.runtime.processMessage(message(invalidating));
  clock = Date.parse("2026-09-08T20:31Z");
  await buffer.runtime.checkInvalidations();
  assert.equal(bfb.state.requests.length, 1, "buffer expiry produces a fresh exit, not an expired signal replay");
  assert.equal(bfb.state.requests[0].side, "SELL");
  }
  clock = beforeDaily;
  // Sector metadata/exposure on either the candidate or manual holdings is not a trade gate.
  const noSector = fixture(["KIWOOM"], "live"), ns: any = noSector.brokers[0];
  ns.strategy = structuredClone(sb.strategy); ns.protectionEnabled = true; ns.state.price = 100;
  ns.strategy.partialExitPolicy = "2026-10-shared-stages";
  ns.strategy.instruments.TEST = { kind: "STOCK", source: "https://example.test", verifiedAt: "2020-01-01", sectorUnverified: true };
  ns.state.holdings = [{ code: "MANUAL", quantity: 100, tradableQuantity: 100, currentPrice: 100, evaluationAmount: 10000, purchaseAmount: 10000 }];
  for (const key of ["getUsCash", "getUsOrderableCash", "getUsOrderBook"]) ns.overseasClient[key] = sb.overseasClient[key];
  ns.overseasClient.getAccountEquity = async () => { throw Error("sector equity must not be queried"); };
  const sectorFree = await noSector.runtime.execute(ns, structuredClone(sr));
  assert.equal(sectorFree.status, "ACCEPTED"); assert.equal(ns.state.requests[0].quantity, 18);
  assert.equal(sectorFree.partialExitPolicy, "2026-10-shared-stages", "new entry persists its policy for future restarts/exits");
  assert(!ns.tracker.list().some(o => o.symbol === "MANUAL"), "manual holding is never adopted");
  // A newly hand-bought symbol without a managed ledger cannot be bought/added/sold by signals.
  for (const [action, verdict, code] of [["BUY", "PAPER_ENTRY", "ENTRY_STANDARD"], ["BUY", "PAPER_ADD", "ADD_PYRAMID"],
    ["SELL", "PAPER_EXIT", "EXIT_FINAL"], ["SELL", "PAPER_PARTIAL_EXIT", "TAKE_PROFIT"]]) {
    const f = fixture(["KIWOOM"], "live"), b: any = f.brokers[0];
    b.strategy = structuredClone(sb.strategy); b.protectionEnabled = true; b.state.price = 100;
    b.state.holdings = [{ code: "TEST", quantity: 10, tradableQuantity: 10, currentPrice: 100, evaluationAmount: 1000, purchaseAmount: 900 }];
    for (const key of ["getUsCash", "getUsOrderableCash", "getUsOrderBook"]) b.overseasClient[key] = sb.overseasClient[key];
    const r = structuredClone(sr); r.requestId = `unmanaged-${verdict}`; r.payload.action = action; r.risk.verdict = verdict; r.outcome.signal.signalCode = code;
    const result = await f.runtime.execute(b, r);
    assert.notEqual(result?.status, "ACCEPTED", verdict);
    assert.equal(b.state.requests.length, 0, verdict); assert.equal(b.state.cancels, 0, verdict);
    assert.equal(b.tracker.list().length, 0, "signals must not create an adoption record");
  }
  // ETFs use the same quote/cash/strategy/order path; classification never bypasses a safety gate.
  for (const kind of ["normal", "leveraged", "inverse", "unknown", "stale"]) {
    const f = fixture(["KIWOOM"], "live"), b: any = f.brokers[0];
    b.strategy = structuredClone(sb.strategy); b.protectionEnabled = true; b.state.price = 100;
    b.strategy.instruments.TEST = { ...b.strategy.instruments.TEST, kind: "ETF", leveraged: kind === "leveraged", inverse: kind === "inverse" };
    if (kind === "unknown") delete b.strategy.instruments.TEST.leveraged;
    if (kind === "stale") b.strategy.instruments.TEST.verifiedAt = "2020-01-01";
    for (const key of ["getUsCash", "getAccountEquity", "getUsOrderableCash", "getUsOrderBook"]) b.overseasClient[key] = sb.overseasClient[key];
    const r = structuredClone(sr); r.requestId = `etf-${kind}`;
    const result = await f.runtime.execute(b, r);
    assert.equal(result.status, kind === "normal" ? "ACCEPTED" : "BLOCKED");
    assert.equal(b.state.requests.length, kind === "normal" ? 1 : 0);
    if (kind === "normal") {
      assert.equal(b.state.requests[0].quantity, 18); assert.equal(result.stopPrice, 95);
      assert.equal(result.target1, 115); assert.equal(result.target2, 125);
      await f.runtime.execute(b, r); assert.equal(b.state.requests.length, 1);
    }
  }
  // Known signal rejection must not be hidden behind a failing account/quote lookup.
  for (const [field, value, reason] of [["rs_rating", 65, "RS 65 · 기준 80 이상"], ["rel_vol", 0.6, "상대 거래량 0.6배 · 기준 1배 이상"]]) {
    const f = fixture(["KIWOOM"], "live"), b: any = f.brokers[0];
    b.strategy = sb.strategy; b.protectionEnabled = true;
    let reads = 0;
    for (const key of Object.keys(b.overseasClient)) b.overseasClient[key] = async () => { reads++; throw Error("must not query"); };
    const r = structuredClone(sr); r.requestId = `early-${field}`; r.payload.indicator_stock[field] = value;
    assert.deepEqual(await f.runtime.execute(b, r), { status: "BLOCKED", reason });
    assert.equal(reads, 0); assert.equal(b.state.requests.length, 0);
  }
  // Price-dependent gates stay AFTER repricing: a cheaper valid entry can improve RR.
  const cheaper = fixture(["KIWOOM"], "live"), cb: any = cheaper.brokers[0];
  cb.strategy = sb.strategy; cb.protectionEnabled = true; cb.state.price = 98.1;
  for (const key of ["getUsCash", "getAccountEquity", "getUsOrderableCash"]) cb.overseasClient[key] = sb.overseasClient[key];
  cb.overseasClient.getUsOrderBook = async () => ({ bid: 98, ask: 98.1, currentPrice: 98.1, observedAt: clock });
  const improved = structuredClone(sr); improved.requestId = "improved-rr"; improved.payload.tp1 = 109;
  assert.match(require("../src/trading/selective-strategy").selectiveSignalReason(improved, cb.strategy), /손익비 2 미만/);
  assert.equal((await cheaper.runtime.execute(cb, improved)).status, "ACCEPTED");
  assert.equal(cb.state.requests.length, 1);
  for (const failedQuery of ["getUsOrderBook", "getUsOrderableCash"]) {
    const f = fixture(["KIWOOM"], "live"), b: any = f.brokers[0];
    b.strategy = sb.strategy; b.protectionEnabled = true; b.state.price = 100;
    for (const key of ["getUsCash", "getAccountEquity", "getUsOrderableCash", "getUsOrderBook"]) b.overseasClient[key] = sb.overseasClient[key];
    const healthy = b.overseasClient[failedQuery];
    b.overseasClient[failedQuery] = async () => { throw Error("synthetic read timeout"); };
    const r = structuredClone(sr); r.requestId = `query-${failedQuery}`;
    const result = await f.runtime.executeOrDefer(b, r);
    assert.equal(result.status, "DEFER_REQUIRED"); assert.equal(result.reasonCode, "ACCOUNT_QUERY_FAILED");
    assert.equal(b.state.requests.length, 0);
    const waiting = f.receipts.listDeferred()[0];
    assert.equal(waiting.expiresAt, Date.parse("2026-09-08T17:35Z"), "never extend the 4H deadline");
    b.overseasClient[failedQuery] = healthy;
    assert.equal((await f.runtime.executeOrDefer(b, r, { retry: true })).status, "ACCEPTED");
    assert.equal(b.state.requests.length, 1);
  }
  // Confirmed manual orders coexist with live strategy; fake API only, no real orders.
  for (const scenario of ["coexist", "changed", "cash-drop", "unknown", "cash-query-failed"]) {
    const f = fixture(["KIWOOM"], "live"), b: any = f.brokers[0];
    const manual = { owner: "MANUAL", date: "20260908", exchange: "NY", orderNo: "800", symbol: "OTHER", side: "BUY", orderQuantity: 10, limitPrice: 20 };
    b.strategy = { ...sb.strategy, manualOrders: [manual] }; // No metadata needed for OTHER's sector.
    b.protectionEnabled = true; b.state.price = 100;
    for (const key of ["getUsCash", "getUsOrderableCash", "getUsOrderBook"]) b.overseasClient[key] = sb.overseasClient[key];
    let reads = 0, equityReads = 0, remaining = 10;
    b.overseasClient.getAccountEquity = async () => {
      if (scenario === "cash-query-failed") throw Error("settlement cash unavailable");
      return { equity: 20000, cash: scenario === "cash-drop" && ++equityReads > 1 ? 201 : 10000 };
    };
    b.overseasClient.getUsHistoricalExecutions = async () => {
      remaining = scenario === "changed" && ++reads > 1 ? 9 : 10;
      return [{ ...manual, filledQuantity: 10 - remaining, remainingQuantity: remaining, brokerLimitPrice: 20, brokerOrderType: "00", rawStatus: "접수" }];
    };
    b.overseasClient.getUsOpenOrders = async () => [{ ...manual, orderNo: scenario === "unknown" ? "999" : "800", remainingQuantity: remaining }];
    const r = structuredClone(sr); r.requestId = `manual-${scenario}`;
    if (scenario === "unknown") await assert.rejects(f.runtime.execute(b, r), error => /목록 밖/.test(error.message) && error.accountVerificationFailed === true);
    else if (scenario === "cash-query-failed") await assert.rejects(f.runtime.execute(b, r), /settlement cash unavailable/);
    else {
      const result = await f.runtime.execute(b, r);
      assert.equal(result.status, scenario === "coexist" ? "ACCEPTED" : "BLOCKED", scenario);
    }
    assert.equal(b.state.requests.length, scenario === "coexist" ? 1 : 0, scenario);
    assert.equal(b.state.cancels, 0, "manual orders never cancelled");
    assert(!b.tracker.list().some(o => o.symbol === "OTHER"), "manual positions never adopted");
  }
  const halfRuntime = fixture(["KIWOOM"], "live"), hb: any = halfRuntime.brokers[0];
  hb.strategy = sb.strategy; hb.protectionEnabled = true; hb.state.price = 100;
  for (const key of ["getUsCash", "getAccountEquity", "getUsOrderableCash", "getUsOrderBook"]) hb.overseasClient[key] = sb.overseasClient[key];
  const halfSignal = structuredClone(sr); halfSignal.requestId = "selective-half"; halfSignal.payload.grade = "HALF";
  assert.equal((await halfRuntime.runtime.execute(hb, halfSignal)).status, "ACCEPTED");
  assert.equal(hb.state.requests[0].quantity, 9, "HALF reaches the API with half the GO quantity, not zero or quarter");
  await halfRuntime.runtime.execute(hb, halfSignal); assert.equal(hb.state.requests.length, 1);
  const belowRuntime = fixture(["KIWOOM"], "live"), bb: any = belowRuntime.brokers[0];
  bb.strategy = sb.strategy; bb.protectionEnabled = true; bb.state.price = 100;
  for (const key of ["getUsCash", "getAccountEquity", "getUsOrderableCash", "getUsOrderBook"]) bb.overseasClient[key] = sb.overseasClient[key];
  const belowSignal = structuredClone(sr); belowSignal.requestId = "below-200"; belowSignal.payload.htf_above_200ma = false;
  const belowOrder = await belowRuntime.runtime.execute(bb, belowSignal);
  assert.equal(belowOrder.status, "ACCEPTED"); assert.equal(belowOrder.entryBelow200, true);
  assert.equal(bb.state.requests[0].quantity, 9, "below-200 A/GO half size reaches fake broker");
  const excluded = fixture(["KIWOOM"], "live"), eb: any = excluded.brokers[0];
  eb.strategy = { ...sb.strategy, manualOnlySymbols: ["TEST"] }; eb.protectionEnabled = true;
  eb.tracker.record({ ...accepted, status: "FILLED", filledQuantity: 18, remainingQuantity: 0, fillPrice: 100 });
  for (const [action, verdict] of [["BUY", "PAPER_ENTRY"], ["BUY", "PAPER_ADD"], ["SELL", "PAPER_EXIT"], ["SELL", "PAPER_PARTIAL_EXIT"]]) {
    const r = structuredClone(sr); r.requestId = `excluded-${verdict}`; r.payload.action = action; r.risk.verdict = verdict;
    assert.equal((await excluded.runtime.execute(eb, r, { manual: true })).status, "SKIPPED_MANUAL_ONLY");
    assert.equal((await excluded.runtime.executeOrDefer(eb, r)).status, "SKIPPED_MANUAL_ONLY");
    excluded.receipts.putDeferred("KIWOOM", r, 60000);
  }
  for (const code of ["ENTRY_STANDARD", "ENTRY_BREAKOUT", "ADD_PYRAMID", "ADD_STRONG_PULLBACK", "TAKE_PROFIT", "EXIT_PARTIAL1", "EXIT_PARTIAL2", "EXIT_FINAL", "EXIT_CRASH", "ENTRY_INVALIDATED", "ENTRY_EXPIRED"]) {
    const r = structuredClone(sr); r.requestId = `manual-only-${code}`; r.outcome.signal.signalCode = code;
    r.payload.action = code.startsWith("ENTRY_") && !["ENTRY_STANDARD", "ENTRY_BREAKOUT"].includes(code) ? "CHECK"
      : code.startsWith("EXIT_") || code === "TAKE_PROFIT" ? "SELL" : "BUY";
    assert.equal((await excluded.runtime.execute(eb, r)).status, "SKIPPED_MANUAL_ONLY", code);
    await excluded.runtime.processMessage(message(r));
  }
  await excluded.runtime.retryDeferred();
  assert.equal(excluded.receipts.listDeferred().length, 0, "persisted queues cannot trade manual-only stocks");
  await excluded.runtime.checkManagedStops();
  const excludedMessage = structuredClone(sr); excludedMessage.requestId = "excluded-intake";
  await excluded.runtime.processMessage(message(excludedMessage));
  await excluded.runtime.retryInbox();
  assert.equal(eb.state.requests.length, 0); assert.equal(eb.state.cancels, 0);
  await selective.runtime.execute(sb, structuredClone(sr)); assert.equal(sb.state.requests.length, 1, "same signal does not submit twice");
  assert.equal(selective.receipts.state.selective.initialBudgetKrw, 10000000);
  const ownedSelective = sb.tracker.record({ ...accepted, status: "FILLED", filledQuantity: 18, remainingQuantity: 0, fillPrice: 100 });
  sb.state.holdings = [{ code: "TEST", quantity: 18, tradableQuantity: 18, evaluationAmount: 1800, currentPrice: 100, purchaseAmount: 1800 }];
  for (const code of ["MOMENTUM_SELL", "PEG_SELL", "RANGE_BREAKDOWN"]) {
    const other: any = record(code, "SELL"); other.outcome.signal.signalCode = code;
    assert.equal((await selective.runtime.execute(sb, other)).status, "SKIPPED_STRATEGY");
    assert.equal(sb.state.cancels, 0); assert.equal(sb.state.requests.length, 1);
  }
  // A confirmed tighter STOP stays in place while a selective add is sent.
  sb.tracker.record({ ...ownedSelective, confirmedTrailStop: 100, target1: 120, target2: 125 });
  const selectiveStop = sb.tracker.record({ orderNo: "selective-stop", requestId: "selective-stop", market: "NASDAQ", symbol: "TEST", side: "SELL", environment: "live",
    status: "ACCEPTED", orderStyle: "BROKER_STOP", stopPrice: 100, remainingQuantity: 18, filledQuantity: 0, protectionEntryId: sr.requestId,
    orderQuantity: 18, brokerOrderType: "35", brokerStopPrice: 100, fillPrice: 0,
    orderTime: new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(new Date()),
    protectionVerifiedAt: new Date().toISOString() });
  sb.state.executions = [{ ...selectiveStop }];
  sb.state.price = 103; sb.state.holdings[0].currentPrice = 103;
  sb.overseasClient.getUsOrderBook = async () => ({ bid: 102.9, ask: 103, currentPrice: 103, observedAt: clock });
  const add: any = structuredClone(sr); add.requestId = "selective-add"; add.risk.verdict = "PAPER_ADD"; add.payload.price = 103; add.payload.sl = 100;
  clock += 1000; add.receivedAt = new Date().toISOString();
  add.outcome.signal.signalCode = "ADD_PYRAMID"; add.payload.tp1 = 120;
  const rejectedAdd = structuredClone(add); rejectedAdd.requestId = "rejected-add"; rejectedAdd.payload.grade = "WAIT";
  const rejection = await selective.runtime.execute(sb, rejectedAdd);
  assert.equal(rejection.status, "BLOCKED");
  assert.equal(rejection.reason, "GO/HALF·S/A/B만 진입", "retain the real rejection instead of claiming a held stock is absent");
  const adding = await selective.runtime.execute(sb, add);
  assert.equal(adding.status, "ACCEPTED", JSON.stringify(adding)); assert.equal(sb.state.requests.at(-1).quantity, 9);
  assert.equal(sb.state.cancels, 0, "add must not cancel existing protective stop");
  // Closing-bar BUY follows the original live aftermarket policy, including persisted old batches.
  clock = Date.parse("2026-09-08T20:00:10Z");
  const after = fixture(["KIWOOM"], "live"), ab: any = after.brokers[0];
  ab.strategy = sb.strategy; ab.protectionEnabled = true; ab.state.price = 100;
  for (const key of ["getUsCash", "getAccountEquity", "getUsOrderableCash"]) ab.overseasClient[key] = sb.overseasClient[key];
  ab.overseasClient.getUsOrderBook = async () => ({ bid: 99.9, ask: 100, currentPrice: 100, observedAt: clock });
  const afterRecord = structuredClone(sr); afterRecord.requestId = "after-entry";
  afterRecord.payload.bar_time = Date.parse("2026-09-08T17:30Z"); afterRecord.receivedAt = new Date().toISOString();
  const batchKey = `KIWOOM:${afterRecord.payload.bar_time}`;
  after.receipts.state.selectiveBatches = { [batchKey]: Date.parse("2026-09-09T13:31Z") };
  await after.runtime.processMessage(message(afterRecord));
  assert.equal(ab.state.requests.length, 0, "retain 60-second candidate collection");
  assert.equal(after.receipts.state.selectiveBatches[batchKey], clock + 60000, "clamp old next-session batch");
  clock += 61000; await after.runtime.retryInbox();
  assert.equal(ab.state.requests.length, 1, `fresh closing-bar BUY executes after-hours: ${JSON.stringify(after.receipts.state.signals)}`);
  await after.runtime.retryInbox(); assert.equal(ab.state.requests.length, 1, "no duplicate on retry");
  // SELL sessions apply to trend trims too; targets are now resting orders, not price-triggered server sells.
  const targetRuntime = fixture(["KIWOOM"], "live"), tb: any = targetRuntime.brokers[0];
  tb.strategy = sb.strategy; tb.protectionEnabled = true; tb.state.price = 116;
  tb.tracker.record({ ...ownedSelective }); tb.tracker.record({ ...selectiveStop });
  tb.state.executions = [{ ...selectiveStop }];
  tb.state.holdings = [{ ...sb.state.holdings[0], currentPrice: 116 }];
  assert.equal(require("../src/executor/managed-exits").managedExitRecord(tb, targetRuntime.receipts, sr.payload, 116), null);
  const target: any = record("trend-trim-after", "SELL");
  target.outcome = { decision: "PARTIAL_EXIT_CANDIDATE", signal: { signalCode: "EXIT_PARTIAL_1" } };
  target.risk = { verdict: "PAPER_PARTIAL_EXIT" };
  await targetRuntime.runtime.executeOrDefer(tb, target);
  assert.equal(tb.state.cancels, 1); assert.equal(tb.state.requests.length, 0, "TP waits for STOP cancellation proof");
  tb.state.executions = [{ ...selectiveStop, status: "CANCELLED", rawStatus: "취소완료", remainingQuantity: 0, filledQuantity: 2, fillPrice: 99 }];
  tb.state.holdings[0].quantity = 16; tb.state.holdings[0].tradableQuantity = 16;
  clock += 60001; await targetRuntime.runtime.retryDeferred();
  assert.equal(tb.state.requests.length, 1); assert.equal(tb.state.requests[0].quantity, 4, "TP uses remaining owned quantity after racing STOP fills");
  assert.equal(tb.state.requests[0].price >= 115, true);
  await targetRuntime.runtime.execute(tb, target); assert.equal(tb.state.requests.length, 1);
  assert.equal(targetRuntime.receipts.partialExitBlocked("KIWOOM", { ...target, outcome: { signal: { signalCode: "TAKE_PROFIT", tpLevel: 1 } } }), false, "trend trim does not consume TP1");
  const lateSelective = structuredClone(sr); lateSelective.requestId = "late-selective";
  clock += 300000;
  assert.equal((await selective.runtime.execute(sb, lateSelective)).status, "EXPIRED");
  clock = Date.parse("2026-09-09T13:30Z");
  const expiredAfter = structuredClone(afterRecord); expiredAfter.requestId = "expired-after-entry";
  after.receipts.receive(expiredAfter, "old-message", 86400000);
  after.receipts.state.selectiveBatches[batchKey] = clock + 60000;
  await after.runtime.retryInbox();
  assert.equal(ab.state.requests.length, 1, "saved closing-bar signal must not buy next morning");
  assert.equal(after.receipts.state.signals[expiredAfter.requestId].progress.KIWOOM.status, "EXPIRED");
  clock = selectiveClock;
  // Japanese transport is consumed and recorded, never turned into a US order or retry.
  for (const side of ["BUY", "SELL"]) for (const verdict of ["BLOCKED_EXCHANGE", side === "BUY" ? "PAPER_ENTRY" : "PAPER_EXIT"]) {
    const f = fixture(["KIS", "KIWOOM"]);
    const r: any = record(`jp-${side}-${verdict}`, side);
    r.payload.exchange = "TSE"; r.payload.ticker = "TESTJP"; r.risk.verdict = verdict;
    for (const broker of f.brokers) for (const api of [broker.domesticClient, broker.overseasClient]) {
      for (const key of Object.keys(api)) api[key] = async () => { throw Error("Japanese signal must not call a broker API"); };
    }
    await f.runtime.processMessage(message(r));
    for (const broker of f.brokers) {
      assert.equal(f.receipts.state.signals[r.requestId].progress[broker.id].status, "SKIPPED_UNSUPPORTED_MARKET");
      assert.equal((await f.runtime.executeOrDefer(broker, r)).status, "SKIPPED_UNSUPPORTED_MARKET");
      assert.equal((await f.runtime.execute(broker, r)).status, "SKIPPED_UNSUPPORTED_MARKET");
      assert.equal(broker.state.requests.length, 0);
    }
    assert.equal(Object.keys(f.receipts.state.deferred).length, 0);
    assert.deepEqual(f.receipts.state.inbox[r.requestId].completed.sort(), ["KIS", "KIWOOM"]);
  }
  // Both mock broker routes must keep the nested-schema guard after transport and repricing.
  for (const brokerId of ["KIS", "KIWOOM"]) {
    let fullQuantity = 0;
    for (const grade of ["GO", "HALF", "WAIT", "NO", "OFF"]) {
      const f = fixture([brokerId]);
      const r: any = record(`nested-${brokerId}-${grade}`);
      Object.assign(r.payload, { schema_ver: "5.0", bar_time: clock, grade, trigger_price: 99,
        htf: "D", htf_trend: "BULL", htf_ema_aligned: true, htf_above_200ma: true,
        atr_multiple: 2, atr_dot: false, atr_dot_threshold: 8, setup_stage: "NONE" });
      for (const key of ["daily_trend", "daily_ema_aligned", "daily_above_200ma"]) delete r.payload[key];
      await f.runtime.processMessage(message(r));
      const saved = f.receipts.state.signals[r.requestId].record.payload;
      assert.equal(saved.grade, grade); assert.equal(saved.trigger_price, 99);
      const requests = f.brokers[0].state.requests;
      if (["GO", "HALF"].includes(grade)) {
        assert.equal(requests.length, 1);
        assert.equal(requests[0].price, 99, "trigger caps the entry, even after current-price refresh");
        if (grade === "GO") fullQuantity = requests[0].quantity;
        else assert.equal(requests[0].quantity, Math.floor(fullQuantity / 2));
      } else assert.equal(requests.length, 0, "execution grade cannot be bypassed by a forwarded PAPER_ENTRY verdict");
    }
  }
  // Momentum entry uses its own signal price, including on a persisted verification retry.
  for (const allocation of [false, true]) for (const brokerId of ["KIS", "KIWOOM"]) {
    for (const valid of [true, false]) {
      const f = fixture([brokerId], "mock", false, allocation);
      const r: any = record(`momentum-${allocation}-${brokerId}-${valid}`);
      Object.assign(r.payload, { schema_ver: "5.0", grade: "HALF", price: 120, trigger_price: 80,
        sl: 110, momentum_sl: valid ? 110 : 125, htf: "D", htf_trend: "BULL", htf_ema_aligned: true, htf_above_200ma: true });
      r.outcome.signal.signalCode = "MOMENTUM_BUY";
      const queued = f.receipts.putDeferred(brokerId, r, 3600000);
      f.receipts.markVerificationFailure(queued.key, Error("old sizing error"), clock - 3600000);
      await f.runtime.retryDeferred();
      assert.equal(Object.keys(f.receipts.state.deferred).length, 0, "sizing rejection must not loop as a broker outage");
      assert.equal(f.brokers[0].state.requests.length, valid ? 1 : 0);
      if (valid) assert.equal(f.brokers[0].state.requests[0].price, 120, "old trend trigger is not the momentum limit");
      else assert(!JSON.stringify(f.receipts.state.signals).includes("DEFER_REQUIRED"));
      await f.runtime.retryDeferred();
      assert.equal(f.brokers[0].state.requests.length, valid ? 1 : 0, "no duplicate retry/order");
    }
  }
  for (const allocation of [false, true]) for (const brokerId of ["KIS", "KIWOOM"]) {
    const capped = fixture([brokerId], "mock", false, allocation);
    for (let i = 0; i < 6; i++) {
      const candidate = record(`cap-${i}`);
      candidate.payload.ticker = `T${i}`;
      await capped.runtime.execute(capped.brokers[0], candidate);
    }
    assert.equal(capped.brokers[0].state.requests.length, 6, "mock entries are not capped at five, including accepted unfilled buys");
    for (const order of capped.brokers[0].state.orders) Object.assign(order, { status: "FILLED", filledQuantity: order.orderQuantity, remainingQuantity: 0, fillPrice: 100 });
    const balanceLag = record("balance-lag");
    balanceLag.payload.ticker = "LAG";
    await capped.runtime.execute(capped.brokers[0], balanceLag);
    assert.equal(capped.brokers[0].state.requests.length, allocation ? 6 : 7,
      "no mock count cap; allocation still blocks mismatched broker balances and ledger fills");
  }
  const falling = fixture();
  let quotes = 0;
  falling.brokers[0].overseasClient.getUsQuote = async () => ({ currentPrice: ++quotes === 1 ? 100 : 80 });
  const invalidated = await falling.runtime.execute(falling.brokers[0], record("final-quote-cross"));
  assert.equal(quotes, 2);
  assert.equal(invalidated.status, "BLOCKED");
  assert.equal(falling.brokers[0].state.requests.length, 0, "final quote below stop must never place a buy");

  const bounded = fixture();
  const deadline = { ...record("hard-deadline"), executionDeadline: clock + 60000 };
  const queued = bounded.receipts.putDeferred("KIS", deadline, 5 * 86400000);
  assert.equal(queued.expiresAt, deadline.executionDeadline);
  queued.expiresAt = clock + 5 * 86400000; // simulate an old persisted queue
  clock += 120000;
  await bounded.runtime.retryDeferred();
  assert.equal(bounded.receipts.listDeferred().length, 0);
  assert.equal(bounded.brokers[0].state.requests.length, 0);
  const daytime = clock;
  clock = new RealDate("2026-09-08T21:00:00Z").getTime();
  const closed = fixture();
  await closed.runtime.processMessage(message(record("next-session")));
  const sessionPlan = closed.receipts.listDeferred()[0];
  assert.equal(sessionPlan.record.executionDeadlineKind, "SESSION");
  assert.equal(sessionPlan.expiresAt, clock + 5 * 86400000, "fresh closed-session signal retains its intended plan lifetime");
  clock = daytime;

  // A deliberate owner request, not automatic policy-block replay, can queue a weekend review.
  {
    const priorClock = clock;
    clock = new RealDate("2026-09-19T01:00:00Z").getTime();
    const requested = fixture(["KIS"], "mock", false, true), b = requested.brokers[0];
    const r: any = { ...record("owner-review"), validation: { ok: true } };
    r.receivedAt = "2026-09-18T20:01:00Z";
    requested.receipts.signal(r, "KIS", { status: "NO_ACTION", reason: "최대 5종목 한도" });
    requested.receipts.state.entryAllocations = { [r.requestId]: { brokerId: "", reason: "최대 5종목 한도" } };
    const unsubmitted = record("expired-daily-allocation");
    unsubmitted.payload.timeframe = "D";
    unsubmitted.receivedAt = new Date(Date.parse(r.receivedAt) - 21.5 * 3600000).toISOString();
    unsubmitted.risk.verdict = "BUY_PENDING_APPROVAL";
    const expiredApproval = requested.receipts.putPending(unsubmitted, "old-approval", -1, ["KIS"]);
    requested.receipts.state.entryAllocations[unsubmitted.requestId] = { requestId: unsubmitted.requestId,
      brokerId: "KIS", symbol: "US:TEST", at: Date.parse(unsubmitted.receivedAt), timeframe: "D" };
    assert.equal(queueSignalRecheck(requested.receipts, b, r), null);
    assert.equal(queueSignalRecheck(requested.receipts, { ...b, environment: "live" }, r, new Date(), { ownerRequested: true }), null);
    const plan = queueSignalRecheck(requested.receipts, b, r, new Date(), { ownerRequested: true });
    assert.equal(new Date(plan.nextAttemptAt).toISOString(), "2026-09-21T13:30:00.000Z");
    assert.equal(plan.record.receivedAt, r.receivedAt);
    assert.equal(plan.record.reviewRequestedAt, new Date().toISOString());
    assert.equal(requested.receipts.state.entryAllocations[r.requestId], undefined);
    assert.equal(queueSignalRecheck(requested.receipts, b, r, new Date(), { ownerRequested: true }), null, "do not extend an existing reservation");
    await requested.runtime.retryDeferred();
    assert.equal(b.state.requests.length, 0, "no weekend order");
    clock = plan.nextAttemptAt;
    await requested.runtime.retryDeferred();
    assert.equal(b.state.requests.length, 1, "recalculate allocation and sizing at Monday open");
    assert.ok(requested.receipts.state.entryAllocations[unsubmitted.requestId], "preserve old allocation history");
    assert.equal(b.state.orders.some(o => o.requestId === unsubmitted.requestId), false, "expired approval itself is never executed");
    assert.ok(expiredApproval.expiresAt < clock);
    await requested.runtime.retryDeferred();
    assert.equal(b.state.requests.length, 1, "no duplicate order");
    for (const guard of ["declined", "approvalClosed", "unknown", "submitted", "invalid", "old", "superseded"]) {
      const denied = fixture(), db = denied.brokers[0];
      const candidate: any = { ...record(`owner-denied-${guard}`), validation: { ok: true } };
      denied.receipts.signal(candidate, "KIS", { status: "NO_ACTION" });
      if (["declined", "approvalClosed"].includes(guard)) denied.receipts.state.signals[candidate.requestId][guard] = true;
      if (guard === "unknown") denied.receipts.attempt("KIS", candidate, "UNKNOWN");
      if (guard === "submitted") db.state.orders.push({ requestId: candidate.requestId, status: "ACCEPTED" });
      if (guard === "invalid") candidate.validation.ok = false;
      if (guard === "old") candidate.receivedAt = new Date(clock - 6 * 86400_000).toISOString();
      if (guard === "superseded") denied.receipts.rememberExit("KIS", { ...candidate, payload: { ...candidate.payload, action: "SELL" }, risk: { verdict: "PAPER_EXIT" } });
      assert.equal(queueSignalRecheck(denied.receipts, db, candidate, new Date(), { ownerRequested: true }), null, guard);
    }
    clock = priorClock;
  }

  // Transient pre-order failures survive intake expiry without bypassing policy.
  {
    const startClock = clock;
    const delayed = fixture();
    delayed.brokers[0].state.failBalance = true;
    await delayed.runtime.processMessage(message(record("review-buy")));
    clock += 31 * 60_000;
    await delayed.runtime.retryInbox();
    const plan = delayed.receipts.listDeferred()[0];
    assert.equal(plan.kind, "REVIEW");
    assert.ok(plan.nextAttemptAt > clock);
    const restart = fixture();
    restart.receipts.state = structuredClone(delayed.receipts.state);
    await restart.runtime.retryDeferred();
    assert.equal(restart.brokers[0].state.requests.length, 0, "no pre-session submission after restart");
    clock = plan.nextAttemptAt;
    await restart.runtime.retryDeferred();
    assert.equal(restart.brokers[0].state.requests.length, 1);
    await restart.runtime.retryDeferred();
    assert.equal(restart.brokers[0].state.requests.length, 1, "no duplicate submission");

    clock = startClock;
    const approvalReview = fixture();
    const needsApproval = record("review-approval");
    needsApproval.risk.verdict = "BUY_PENDING_APPROVAL";
    approvalReview.brokers[0].state.failBalance = true;
    await approvalReview.runtime.processMessage(message(needsApproval));
    clock += 31 * 60_000;
    await approvalReview.runtime.retryInbox();
    clock = approvalReview.receipts.listDeferred()[0].nextAttemptAt;
    approvalReview.brokers[0].state.failBalance = false;
    await approvalReview.runtime.retryDeferred();
    assert.equal(approvalReview.brokers[0].state.requests.length, 0, "review is not user BUY approval");
    assert.equal(Object.keys(approvalReview.receipts.state.pending).length, 1);

    clock = startClock;
    for (const signalCode of ["EXIT_FINAL", "TAKE_PROFIT", "EXIT_PARTIAL_1"]) {
      const sellReview = fixture(["KIWOOM", "KIS"]);
      for (const b of sellReview.brokers) {
        b.state.orders.push({ orderNo: `entry-${b.id}`, requestId: `position-${b.id}`, symbol: "TEST", market: "NASDAQ",
          side: "BUY", entryType: "PAPER_ENTRY", signalCode: "ENTRY_STANDARD", timeframe: "240", status: "FILLED", orderQuantity: 10,
          filledQuantity: 10, remainingQuantity: 0, fillPrice: 100, createdAt: new Date(clock - 60_000).toISOString() });
        b.state.holdings = [{ code: "TEST", quantity: 10, evaluationAmount: 1200, purchaseAmount: 1000 }];
        b.state.failBalance = true;
        b.overseasClient.getUsBalances = async () => {
          if (b.state.failBalance) throw new Error("balance unavailable");
          return [{ holdings: b.state.holdings }];
        };
        b.overseasClient.getUsBalance = async () => (await b.overseasClient.getUsBalances())[0];
      }
      const sell = record(`review-${signalCode}`, "SELL");
      sell.outcome.signal = { signalCode, tpLevel: 1 } as any;
      sell.risk.verdict = signalCode === "EXIT_FINAL" ? "PAPER_EXIT" : "PAPER_PARTIAL_EXIT";
      await sellReview.runtime.processMessage(message(sell));
      clock += 31 * 60_000;
      await sellReview.runtime.retryInbox();
      assert.equal(sellReview.receipts.listDeferred().length, 2, signalCode);
      assert.notEqual(sellReview.receipts.listDeferred()[0].record.reviewPositionEntryRequestId,
        sellReview.receipts.listDeferred()[1].record.reviewPositionEntryRequestId);
      clock = sellReview.receipts.listDeferred()[0].nextAttemptAt;
      await sellReview.runtime.retryDeferred(); // Still failing: durable inbox transfer.
      clock += 31 * 60_000;
      await sellReview.runtime.retryInbox();
      assert.equal(sellReview.receipts.listDeferred().length, 2, "failed sell review must remain queued");
      for (const b of sellReview.brokers) b.state.failBalance = false;
      // Replacement position in one account must not receive the old exit.
      sellReview.brokers[0].state.orders[0].requestId = "replacement-position";
      clock = sellReview.receipts.listDeferred()[0].nextAttemptAt;
      await sellReview.runtime.retryDeferred();
      assert.equal(sellReview.brokers[0].state.requests.length, 0);
      assert.equal(sellReview.brokers[1].state.requests.length, 1);
      assert.equal(sellReview.brokers[1].state.requests[0].side, "SELL");
      clock = startClock;
    }
    const guarded = fixture();
    const rejected = record("review-guard");
    guarded.receipts.signal(rejected, "KIS", { status: "DEFER_REQUIRED" });
    guarded.receipts.attempt("KIS", rejected, "UNKNOWN");
    assert.equal(queueSignalRecheck(guarded.receipts, guarded.brokers[0], rejected), null);
    delete guarded.receipts.state.attempts["KIS:review-guard"];
    (rejected as any).executionDeadlineKind = "APPROVAL";
    assert.equal(queueSignalRecheck(guarded.receipts, guarded.brokers[0], rejected), null);
    delete (rejected as any).executionDeadlineKind;
    guarded.receipts.signal(rejected).declined = true;
    assert.equal(queueSignalRecheck(guarded.receipts, guarded.brokers[0], rejected), null);
    guarded.receipts.signal(rejected).declined = false;
    assert.equal(queueSignalRecheck(guarded.receipts, { ...guarded.brokers[0], environment: "live" }, rejected), null);
    clock += 6 * 86400_000;
    assert.equal(queueSignalRecheck(guarded.receipts, guarded.brokers[0], rejected), null, "old buys are not renewed indefinitely");
    clock = startClock;

    const priority = fixture();
    const pb = priority.brokers[0];
    pb.state.orders.push({ orderNo: "owned", requestId: "owned-position", symbol: "HOLD", market: "NASDAQ",
      side: "BUY", entryType: "PAPER_ENTRY", signalCode: "ENTRY_STANDARD", timeframe: "240", status: "FILLED", orderQuantity: 10,
      filledQuantity: 10, remainingQuantity: 0, fillPrice: 100, createdAt: new Date(clock - 60000).toISOString() });
    pb.state.holdings = [{ code: "HOLD", quantity: 10, evaluationAmount: 1200, purchaseAmount: 1000 }];
    const firstBuy = record("priority-buy"), laterSell = record("priority-sell", "SELL");
    laterSell.payload.ticker = "HOLD";
    for (const r of [firstBuy, laterSell]) {
      priority.receipts.signal(r, "KIS", { status: "DEFER_REQUIRED" });
      assert.ok(queueSignalRecheck(priority.receipts, pb, r));
    }
    const { lifecycleBrokerState: reviewCard } = require("../src/executor/signal-lifecycle");
    const card = reviewCard(priority.receipts.state.signals[firstBuy.requestId], pb, priority.receipts);
    assert.match(card.reason, /재검토/);
    assert.match(card.next, /<t:/);
    clock = priority.receipts.listDeferred()[0].nextAttemptAt;
    await priority.runtime.retryInbox();
    assert.deepEqual(pb.state.requests.map(r => r.side), ["SELL", "BUY"], "exit review precedes entry review");
    clock = startClock;
  }

  const portfolio = fixture();
  portfolio.channels.portfolio = "order";
  portfolio.brokers[0].state.failBalance = true;
  await portfolio.runtime.requestPortfolioSync();
  assert.equal(portfolio.receipts.state.portfolioRetry.nextAttemptAt, clock + 60000);
  await portfolio.runtime.requestPortfolioSync();
  assert.equal(portfolio.receipts.state.portfolioRetry.attempts, 1, "coalesced retry respects backoff");
  const resumedPortfolio = fixture();
  resumedPortfolio.channels.portfolio = "order";
  resumedPortfolio.receipts.state = structuredClone(portfolio.receipts.state);
  clock += 60000;
  await resumedPortfolio.runtime.requestPortfolioSync();
  assert.equal(resumedPortfolio.receipts.state.portfolioRetry, undefined, "persisted retry clears only after successful sync");
  assert.equal(resumedPortfolio.receipts.state.equityOutages["portfolio-sync"], undefined);

  const allocated = fixture(["KIWOOM", "KIS"], "mock", false, true);
  const buy = record("allocated-one");
  await allocated.runtime.processMessage(message(buy));
  assert.equal(allocated.brokers.reduce((n, b) => n + b.state.requests.length, 0), 1);
  const route = allocated.receipts.state.entryAllocations[buy.requestId];
  assert.ok(route.brokerId);
  const other = allocated.brokers.find(b => b.id !== route.brokerId);
  assert.equal((await allocated.runtime.execute(other, structuredClone(buy), { manual: true })).status, "NO_ACTION");
  const chosen = allocated.brokers.find(b => b.id === route.brokerId);
  const entryOrder = chosen.state.orders[0];
  Object.assign(entryOrder, { status: "FILLED", filledQuantity: entryOrder.orderQuantity, remainingQuantity: 0, fillPrice: 100 });
  chosen.state.holdings = [{ code: "TEST", quantity: entryOrder.orderQuantity, evaluationAmount: entryOrder.orderQuantity * 100, purchaseAmount: entryOrder.orderQuantity * 100 }];
  const routeClock = clock;
  clock += 14400001;
  await allocated.runtime.processMessage(message(record("later-independent-entry")));
  assert.equal(other.state.requests.length, 1);
  const restart = fixture(["KIWOOM", "KIS"], "mock", false, true);
  restart.receipts.state = JSON.parse(JSON.stringify(allocated.receipts.state));
  assert.equal((await restart.runtime.execute(restart.brokers.find(b => b.id !== route.brokerId), structuredClone(buy), { manual: true })).status, "NO_ACTION");
  assert.equal(restart.brokers.reduce((n, b) => n + b.state.requests.length, 0), 0);
  clock = routeClock;
  // A different owner has a different ledger and independently allocates the same signal.
  const independent = fixture(["KIS"], "mock", false, true);
  await independent.runtime.processMessage(message(buy));
  assert.equal(independent.brokers[0].state.requests.length, 1);
  const concurrent = fixture(["KIWOOM", "KIS"], "mock", false, true);
  await Promise.all([concurrent.runtime.processMessage(message(record("race-a"))), concurrent.runtime.processMessage(message(record("race-b")))]);
  assert.equal(concurrent.brokers.reduce((n, b) => n + b.state.requests.length, 0), 1);
  const routeOutage = fixture(["KIWOOM", "KIS"], "mock", false, true);
  routeOutage.brokers[0].state.failBalance = true;
  await routeOutage.runtime.processMessage(message(record("route-outage")));
  assert.equal(routeOutage.brokers.reduce((n, b) => n + b.state.requests.length, 0), 0);
  assert.ok(routeOutage.receipts.state.inbox['route-outage']);
  assert.equal(routeOutage.receipts.listDeferred().length, 0);
  // An unresolved unrelated order is a temporary wait, not a consumed BUY signal.
  const waiting = fixture(["KIS"], "mock", false, true);
  waiting.brokers[0].state.orders.push({ orderNo: "old", symbol: "OTHER", market: "NASDAQ", side: "BUY", status: "ACCEPTED", reconciliationRequired: true });
  const waitSignal = record("verification-wait");
  await waiting.runtime.processMessage(message(waitSignal));
  assert.ok(waiting.receipts.state.inbox[waitSignal.requestId]);
  assert.equal(waiting.brokers[0].state.requests.length, 0);
  assert.equal(waiting.receipts.state.signals[waitSignal.requestId].progress.KIS.status, "DEFER_REQUIRED");
  const originalDeadline = waiting.receipts.state.inbox[waitSignal.requestId].expiresAt;
  waiting.brokers[0].state.orders.length = 0; // Test-only: broker evidence fixture has resolved the old order.
  await waiting.runtime.retryInbox();
  await waiting.runtime.retryInbox();
  assert.equal(waiting.brokers[0].state.requests.length, 1);
  assert.equal(waiting.receipts.state.inbox[waitSignal.requestId], undefined);
  const expiredWait = fixture(["KIS"], "mock", false, true);
  expiredWait.brokers[0].state.orders.push({ orderNo: "old", symbol: "OTHER", market: "NASDAQ", status: "UNKNOWN" });
  await expiredWait.runtime.processMessage(message(record("expired-wait")));
  const expiredClock = clock;
  clock = originalDeadline + 1;
  expiredWait.brokers[0].state.orders.length = 0;
  await expiredWait.runtime.retryInbox();
  assert.equal(expiredWait.brokers[0].state.requests.length, 0);
  assert.equal(expiredWait.receipts.state.signals['expired-wait'].progress.KIS.status, "DEFER_REQUIRED");
  assert.equal(expiredWait.receipts.listDeferred()[0].kind, "REVIEW");
  assert.ok(expiredWait.receipts.listDeferred()[0].nextAttemptAt > clock);
  clock = expiredClock;
  const approvalWait = fixture(["KIS"], "mock", false, true);
  approvalWait.receipts.setAutoTrading(false);
  approvalWait.brokers[0].state.orders.push({ orderNo: "old", symbol: "OTHER", market: "NASDAQ", status: "UNKNOWN" });
  await approvalWait.runtime.processMessage(message(record("approval-wait")));
  assert.ok(approvalWait.receipts.state.inbox['approval-wait']);
  assert.equal(Object.keys(approvalWait.receipts.state.pending).length, 0);
  approvalWait.brokers[0].state.orders.length = 0;
  await approvalWait.runtime.retryInbox();
  assert.equal(Object.keys(approvalWait.receipts.state.pending).length, 1);
  assert.equal(approvalWait.brokers[0].state.requests.length, 0);
  // Waiting survives restart without extending the original deadline.
  const restoredWait = fixture(["KIS"], "mock", false, true);
  restoredWait.receipts.state = JSON.parse(JSON.stringify(routeOutage.receipts.state));
  const restoredDeadline = restoredWait.receipts.state.inbox['route-outage'].expiresAt;
  await restoredWait.runtime.retryInbox();
  assert.equal(restoredWait.brokers[0].state.requests.length, 1);
  assert.equal(restoredDeadline, routeOutage.receipts.state.inbox['route-outage'].expiresAt);
  const boundedWait = fixture(["KIS"], "mock", false, true);
  boundedWait.brokers[0].state.orders.push({ orderNo: "old", symbol: "OTHER", market: "NASDAQ", side: "BUY", environment: "mock",
    status: "ACCEPTED", reconciliationRequired: true, orderQuantity: 4, filledQuantity: 0, remainingQuantity: 4,
    limitPrice: 100, stopPrice: 90, plannedInvestment: 400, plannedRisk: 40, marketFallbackAllowed: false });
  await boundedWait.runtime.processMessage(message(record("bounded-other-symbol")));
  assert.equal(boundedWait.brokers[0].state.requests.length, 1);
  assert.equal(boundedWait.brokers[0].state.orders.find(o => o.orderNo === "old").status, "ACCEPTED");
  const approvalRoute = fixture(["KIWOOM", "KIS"], "mock", false, true);
  approvalRoute.receipts.setAutoTrading(false);
  await approvalRoute.runtime.processMessage(message(record("route-approval")));
  const onlyPending: any = Object.values(approvalRoute.receipts.state.pending)[0];
  assert.equal(onlyPending.brokerIds.length, 1);
  await approvalRoute.runtime.processApproval({ author: { id: "owner", bot: false }, guildId: "guild", channelId: "order", content: "둘다", reply: async () => {} });
  assert.equal(approvalRoute.brokers.reduce((n, b) => n + b.state.requests.length, 0), 1);
  const beforeRouteClock = clock;
  clock = new RealDate("2026-09-08T22:00:00Z").getTime();
  const closedWait = fixture(["KIS"], "mock", false, true);
  closedWait.brokers[0].state.orders.push({ orderNo: "old", symbol: "OTHER", market: "NASDAQ", status: "UNKNOWN" });
  await closedWait.runtime.processMessage(message(record("closed-verification")));
  assert.ok(closedWait.receipts.state.inbox['closed-verification']);
  assert.equal(closedWait.receipts.listDeferred().length, 0); // Not promoted to a multi-day market reservation.
  const reserved = fixture(["KIWOOM", "KIS"], "mock", false, true);
  await reserved.runtime.processMessage(message(record("route-closed")));
  assert.equal(reserved.receipts.listDeferred().length, 1);
  assert.equal(reserved.brokers.reduce((n, b) => n + b.state.requests.length, 0), 0);
  clock = beforeRouteClock;
  const initialClock = clock;
  const equityAlerts = fixture(["KIWOOM", "KIS"]);
  await equityAlerts.runtime.reportEquityStatus(equityAlerts.brokers[0], new Error("점검 중"));
  clock += 3600_000;
  await equityAlerts.runtime.reportEquityStatus(equityAlerts.brokers[0], new Error("다른 응답 오류"));
  assert.equal(equityAlerts.sent.length, 1);
  assert.equal(equityAlerts.receipts.state.equityOutages['KIWOOM:mock'].notified, true);
  // Restoring the persisted incident must not replay the same notification.
  const restoredEquity = fixture(["KIWOOM"]);
  restoredEquity.receipts.state.equityOutages = JSON.parse(JSON.stringify(equityAlerts.receipts.state.equityOutages));
  await restoredEquity.runtime.reportEquityStatus(restoredEquity.brokers[0], new Error("still down"));
  assert.equal(restoredEquity.sent.length, 0);
  await restoredEquity.runtime.reportEquityStatus(restoredEquity.brokers[0]);
  await restoredEquity.runtime.reportEquityStatus(restoredEquity.brokers[0]);
  assert.equal(restoredEquity.sent.length, 1); assert.equal(Object.keys(restoredEquity.receipts.state.equityOutages).length, 0);
  await equityAlerts.runtime.reportEquityStatus(equityAlerts.brokers[1], new Error("independent failure"));
  assert.equal(equityAlerts.sent.length, 2);
  const failedAlert = fixture(); failedAlert.failDiscord(true);
  await assert.rejects(failedAlert.runtime.reportEquityStatus(failedAlert.brokers[0], new Error("down")), /Discord/);
  failedAlert.failDiscord(false);
  await failedAlert.runtime.reportEquityStatus(failedAlert.brokers[0], new Error("down"));
  assert.equal(failedAlert.sent.length, 1);
  await equityAlerts.runtime.reportDataStatus("briefing-equity-sync", "Stock-Briefing 계좌 자산 동기화", new Error("502"));
  const syncRestart = fixture();
  syncRestart.receipts.state.equityOutages = structuredClone(equityAlerts.receipts.state.equityOutages);
  clock += 86400_000;
  await syncRestart.runtime.reportDataStatus("briefing-equity-sync", "Stock-Briefing 계좌 자산 동기화", new Error("504"));
  assert.equal(syncRestart.sent.length, 0);
  await syncRestart.runtime.reportDataStatus("briefing-equity-sync", "Stock-Briefing 계좌 자산 동기화");
  await syncRestart.runtime.reportDataStatus("briefing-equity-sync", "Stock-Briefing 계좌 자산 동기화");
  assert.equal(syncRestart.sent.length, 1);
  assert.ok(syncRestart.receipts.state.equityOutages["KIWOOM:mock"]); // Independent broker outage stays open.
  clock = initialClock;
  clock = new RealDate("2026-09-08T20:00:32Z").getTime(); // 05:00 KST: mock closed, live aftermarket open.
  const sessions = fixture(["KIWOOM", "KIS"]);
  const partial = record("session-partial", "SELL");
  partial.risk.verdict = "PAPER_PARTIAL_EXIT";
  partial.outcome.signal.signalCode = "EXIT_PARTIAL_1";
  for (const broker of sessions.brokers) {
    broker.state.holdings = [{ code: "TEST", quantity: 122, tradableQuantity: 122, evaluationAmount: 12200, purchaseAmount: 12200 }];
    broker.tracker.record({ orderNo: "initial", market: "NASDAQ", symbol: "TEST", environment: "mock", side: "BUY",
      entryType: "PAPER_ENTRY", signalCode: "ENTRY_STANDARD", timeframe: "240", status: "FILLED", filledQuantity: 122, fillPrice: 100,
      createdAt: new Date(clock - 86400000).toISOString() });
    await sessions.runtime.executeOrDefer(broker, structuredClone(partial));
    // Existing legacy AFTER retries survive unchanged, but no longer bypass account hours.
    sessions.receipts.markMarketTransitionFailure(`${broker.id}:${partial.requestId}`, "2026-09-08:AFTER", new Error("장종료"));
  }
  const { lifecycleBrokerState } = require("../src/executor/signal-lifecycle");
  for (const time of ["2026-09-08T21:00:00Z", "2026-09-09T00:54:00Z", "2026-09-09T08:00:00Z", "2026-09-09T13:29:59Z"]) {
    clock = new RealDate(time).getTime();
    await sessions.runtime.retryDeferred();
    assert.equal(sessions.receipts.listDeferred().length, 2);
    for (const broker of sessions.brokers) {
      assert.equal(broker.state.requests.length, 0);
      const state = lifecycleBrokerState({ record: partial, progress: {} }, broker, sessions.receipts);
      assert.match(state.reason, /모의계좌 정규장/);
      assert.match(state.next, new RegExp(String(new RealDate("2026-09-09T13:30:00Z").getTime() / 1000)));
    }
  }
  clock = new RealDate("2026-09-09T13:30:00Z").getTime();
  await sessions.runtime.retryDeferred();
  await sessions.runtime.retryDeferred();
  assert.equal(sessions.receipts.listDeferred().length, 0);
  for (const broker of sessions.brokers) {
    assert.equal(broker.state.requests.length, 1);
    assert.equal(broker.state.requests[0].quantity, 30);
    assert.equal(broker.state.requests[0].side, "SELL");
  }
  clock = new RealDate("2026-09-08T20:00:32Z").getTime();
  const liveSessions = fixture(["KIWOOM", "KIS"], "live");
  for (const broker of liveSessions.brokers) {
    broker.state.holdings = sessions.brokers[0].state.holdings;
    broker.tracker.record({ ...sessions.brokers[0].state.orders.find(o => o.orderNo === "initial"), environment: "live" });
    await liveSessions.runtime.executeOrDefer(broker, structuredClone(partial));
    assert.equal(broker.state.requests.length, 1);
    assert.equal(broker.state.requests[0].quantity, 30);
  }
  // A broker queue crosses the close after preview: final pre-HTTP guard retains the order, never UNKNOWN.
  for (const id of ["KIWOOM", "KIS"]) {
    clock = new RealDate("2026-09-08T19:59:59Z").getTime();
    const crossing = fixture([id]), broker = crossing.brokers[0];
    const place = broker.overseasClient.placeUsLimitOrder;
    broker.overseasClient.placeUsLimitOrder = async request => {
      clock = new RealDate("2026-09-08T20:00:00Z").getTime();
      request.canSubmit();
      return place(request);
    };
    await crossing.runtime.executeOrDefer(broker, record("cross-close"));
    assert.equal(broker.state.requests.length, 0);
    assert.equal(crossing.receipts.listDeferred().length, 1);
    assert.equal(crossing.receipts.attempt(id, record("cross-close")).status, "RETRYABLE");
  }
  clock = initialClock;
  const off = fixture();
  off.receipts.putDeferred("KIS", record("off"), 600000);
  off.receipts.setAutoTrading(false);
  await off.runtime.retryDeferred();
  assert.equal(off.brokers[0].state.requests.length, 0);
  assert.equal(off.receipts.listDeferred().length, 1);
  off.receipts.setAutoTrading(true);
  await off.runtime.retryDeferred();
  const bought = off.brokers[0].state.orders[0];
  assert.equal(bought.limitPrice, 100); // 원신호 상한을 현재가 120으로 올리지 않음
  assert.equal(bought.plannedRisk, bought.orderQuantity * (bought.limitPrice - 90));
  assert.equal(off.receipts.listDeferred().length, 0);

  const mixed = fixture(["KIWOOM", "KIS"]);
  mixed.brokers[0].state.failBalance = true;
  const approval = record("approval"); approval.risk.verdict = "BUY_PENDING_APPROVAL";
  await mixed.runtime.processMessage(message(approval));
  assert.deepEqual(mixed.receipts.findPending().brokerIds, ["KIS"]);
  assert.deepEqual(mixed.receipts.state.inbox.approval.completed, ["KIS"]);
  mixed.brokers[0].state.failBalance = false;
  await mixed.runtime.retryInbox();
  assert.deepEqual(mixed.receipts.findPending().brokerIds.sort(), ["KIS", "KIWOOM"].sort());
  assert.equal(mixed.receipts.state.inbox.approval, undefined);
  const ownerMessage = { author: { id: "owner", bot: false }, guildId: "guild", channelId: "order", content: "둘다", reply: async () => {} };
  const pause = fixture(["KIWOOM"], "mock"), pauseBroker: any = pause.brokers[0];
  await pause.runtime.processOwnerCommand({ ...ownerMessage, content: "!account buy pause" });
  assert.equal(pause.receipts.buysPaused(), true);
  assert.equal(pause.receipts.autoTrading(), true);
  assert.equal((await pause.runtime.execute(pauseBroker, record("paused-new"))).status, "DEFER_REQUIRED");
  assert.equal((await pause.runtime.execute(pauseBroker, { ...record("paused-add"), risk: { verdict: "PAPER_ADD" } }, { manual: true })).status, "DEFER_REQUIRED");
  pauseBroker.tracker.record({ requestId: "pause-held", orderNo: "pause-held", environment: "mock", market: "NASDAQ", symbol: "TEST", timeframe: "240",
    side: "BUY", entryType: "PAPER_ENTRY", signalCode: "ENTRY_STANDARD", status: "FILLED", filledQuantity: 10, remainingQuantity: 0, fillPrice: 100, stopPrice: 95 });
  pauseBroker.state.holdings = [{ code: "TEST", quantity: 10, tradableQuantity: 10, purchasePrice: 100, currentPrice: 94 }]; pauseBroker.state.price = 94;
  await pause.runtime.checkManagedStops();
  assert.equal(pauseBroker.state.requests.length, 1, "pause must retain stop sells");
  assert.equal(pauseBroker.state.requests[0].side, "SELL");
  const midflight = fixture(["KIWOOM"], "mock"), mb: any = midflight.brokers[0];
  mb.overseasClient.placeUsLimitOrder = async request => {
    midflight.receipts.setBuysPaused(true);
    request.canSubmit();
    mb.state.requests.push(request);
    throw Error("paused BUY reached broker");
  };
  try { await midflight.runtime.execute(mb, record("pause-at-submit")); } catch (error) { assert.match(error.message, /일시정지/); }
  assert.equal(mb.state.requests.length, 0, "pause is rechecked immediately before HTTP");
  await pause.runtime.processOwnerCommand({ ...ownerMessage, content: "!account auto off" });
  await pause.runtime.processOwnerCommand({ ...ownerMessage, content: "!account buy resume" });
  assert.equal(pause.receipts.buysPaused(), false); assert.equal(pause.receipts.autoTrading(), false, "resume never overrides global OFF");
  for (const invalid of [{ guildId: "other" }, { guildId: undefined }, { author: { id: "other", bot: false } }, { author: { id: "owner", bot: true } }, { channelId: "other", channel: { name: "order" } }]) {
    assert.equal(await mixed.runtime.processApproval({ ...ownerMessage, ...invalid }), false);
    assert.equal(await mixed.runtime.processOwnerCommand({ ...ownerMessage, ...invalid, content: "!account auto off" }), false);
    assert.equal(await mixed.runtime.processOwnerCommand({ ...ownerMessage, ...invalid, content: "!account buy pause" }), false);
    assert.equal(mixed.receipts.buysPaused(), false);
    assert.equal(mixed.receipts.autoTrading(), true);
    assert.equal(mixed.brokers.reduce((sum, broker) => sum + broker.state.requests.length, 0), 0);
  }
  await mixed.runtime.processOwnerCommand({ ...ownerMessage, content: "!account auto off" });
  assert.equal(mixed.receipts.autoTrading(), false);
  await mixed.runtime.processOwnerCommand({ ...ownerMessage, content: "!account auto on" });
  assert.equal(mixed.receipts.autoTrading(), true);
  await mixed.runtime.processApproval(ownerMessage);
  assert.deepEqual(mixed.brokers.map(b => b.state.requests.length), [1, 1]);
  assert.equal(mixed.sent.filter(item => item.embeds?.[0]?.title === "신호별 주문 진행").length, 1);
  const lifecycle = mixed.messages.get(mixed.receipts.state.signals.approval.messageId);
  assert(lifecycle.embeds[0].fields.every(field => /주문 접수/.test(field.value)));

  const named = fixture();
  named.channels.order = "named-orders";
  Object.assign(named.channel, { name: "named-orders" });
  const namedCommand = { ...ownerMessage, channel: { name: "named-orders" }, content: "!account auto off" };
  assert.equal(await named.runtime.processOwnerCommand(namedCommand), true);
  assert.equal(named.receipts.autoTrading(), false);
  const available = await named.guild.channels.fetch();
  available.set("duplicate", { ...named.channel, id: "duplicate" });
  named.guild.channels.fetch = async () => available;
  await assert.rejects(named.runtime.processOwnerCommand({ ...namedCommand, content: "!account auto on" }), /기록 채널을 찾을 수 없습니다/);
  assert.equal(named.receipts.autoTrading(), false);

  const isolated = fixture(["KIWOOM", "KIS"]);
  let releaseBalance;
  const balanceGate = new Promise(resolve => { releaseBalance = resolve; });
  isolated.brokers[1].domesticClient.getDomesticBalance = async () => { await balanceGate; return { estimatedAssets: 100000, holdings: [] }; };
  const firstJob = isolated.runtime.processMessage(message(record("slow-kis")));
  for (let i = 0; i < 20 && isolated.brokers[0].state.requests.length === 0; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(isolated.brokers[0].state.requests.length, 1);
  assert.equal(isolated.brokers[1].state.requests.length, 0);
  let replied = false;
  await isolated.runtime.processOwnerCommand({ author: { id: "owner", bot: false }, guildId: "guild", channelId: "order", content: "!account status", reply: async () => { replied = true; } });
  assert(replied);
  const secondSignal = record("next-kiwoom"); secondSignal.payload.ticker = "SECOND";
  const secondJob = isolated.runtime.processMessage(message(secondSignal));
  for (let i = 0; i < 20 && isolated.brokers[0].state.requests.length < 2; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(isolated.brokers[0].state.requests.length, 2); // not held behind the first signal's KIS response
  releaseBalance(); await Promise.all([firstJob, secondJob]);
  assert.equal(isolated.brokers[1].state.requests.length, 2);

  const crossing = fixture(["KIWOOM", "KIS"]);
  let releasePreview;
  const previewGate = new Promise(resolve => { releasePreview = resolve; });
  crossing.brokers[1].domesticClient.getDomesticBalance = async () => { await previewGate; return { estimatedAssets: 100000, holdings: [] }; };
  const older = record("older-approval"); older.risk.verdict = "BUY_PENDING_APPROVAL";
  const oldJob = crossing.runtime.processMessage(message(older));
  for (let i = 0; i < 20 && !crossing.receipts.findPending(); i++) await new Promise(resolve => setImmediate(resolve));
  clock++;
  const newer = record("newer-approval"); newer.risk.verdict = "BUY_PENDING_APPROVAL";
  const newJob = crossing.runtime.processMessage(message(newer));
  releasePreview(); await Promise.all([oldJob, newJob]);
  assert.equal(Object.keys(crossing.receipts.state.pending).length, 2); // completion order cannot replace another signal's approval
  assert.equal(crossing.receipts.findPending(), null); // reply to the exact card when ambiguous

  const interruptedBuy = fixture();
  let releaseQuote;
  const quoteGate = new Promise(resolve => { releaseQuote = resolve; });
  interruptedBuy.brokers[0].overseasClient.getUsQuote = async () => { await quoteGate; return { currentPrice: 100 }; };
  const buying = interruptedBuy.runtime.processMessage(message(record("waiting-buy")));
  await new Promise(resolve => setImmediate(resolve));
  clock++;
  const exiting = interruptedBuy.runtime.processMessage(message(record("incoming-exit", "SELL")));
  releaseQuote(); await Promise.all([buying, exiting]);
  assert.equal(interruptedBuy.brokers[0].state.requests.length, 0); // new exit seen while a broker request was in flight

  const restoredAck = fixture();
  restoredAck.receipts.attempt("KIS", record("acknowledged"), "SUBMITTING");
  restoredAck.brokers[0].tracker.record({ requestId: "acknowledged", orderNo: "known-ack", status: "FILLED", market: "NASDAQ", symbol: "TEST", filledQuantity: 1, fillPrice: 100 });
  await restoredAck.runtime.reconcileOrders();
  assert.equal(restoredAck.receipts.attempt("KIS", record("acknowledged")).status, "ACCEPTED");

  const disconnected = fixture();
  disconnected.failDiscord(true);
  await disconnected.runtime.processMessage(message(record("discord")));
  disconnected.failDiscord(false);
  await disconnected.runtime.processMessage(message(record("discord")));
  assert.equal(disconnected.brokers[0].state.requests.length, 1);
  await disconnected.runtime.reconcileOrders();
  await disconnected.runtime.refreshLifecycleCards();
  assert(disconnected.brokers[0].state.orders[0].statusMessageId);

  const unknown = fixture(); unknown.brokers[0].state.unknown = true;
  await unknown.runtime.executeOrDefer(unknown.brokers[0], record("lost"));
  await unknown.runtime.executeOrDefer(unknown.brokers[0], record("lost"));
  await unknown.runtime.executeOrDefer(unknown.brokers[0], record("new-same-symbol"));
  assert.equal(unknown.brokers[0].state.requests.length, 1);

  const exit = fixture(); const b = exit.brokers[0];
  b.state.holdings = [{ code: "TEST", quantity: 2, tradableQuantity: 2, evaluationAmount: 200, purchaseAmount: 180 }];
  const pendingBuy = { orderNo: "99", market: "NASDAQ", symbol: "TEST", side: "BUY", entryType: "PAPER_ENTRY", signalCode: "ENTRY_STANDARD", timeframe: "240", fillPrice: 90, orderQuantity: 5, filledQuantity: 2, remainingQuantity: 3, status: "PARTIALLY_FILLED" };
  b.tracker.record(pendingBuy); b.state.executions = [{ ...pendingBuy }];
  await exit.runtime.executeOrDefer(b, record("exit", "SELL"));
  assert.equal(b.state.cancels, 1);
  assert.equal(b.state.requests.length, 0);
  assert.equal(exit.receipts.listDeferred()[0].kind, "VERIFY");
  b.state.executions = [{ ...pendingBuy, remainingQuantity: 0, status: "CANCELLED" }];
  clock += 60001;
  await exit.runtime.retryDeferred();
  assert.equal(b.state.requests.length, 1);
  assert.equal(b.state.requests[0].side, "SELL");
  assert.equal(b.state.requests[0].quantity, 2);

  const protectedExit = fixture(["KIWOOM"]), pb = protectedExit.brokers[0];
  pb.protectionEnabled = true;
  pb.state.holdings = [{ code: "TEST", quantity: 5, tradableQuantity: 0, evaluationAmount: 500, purchaseAmount: 500 }];
  pb.tracker.record({ orderNo: "owned", requestId: "owned", market: "NASDAQ", symbol: "TEST", side: "BUY", entryType: "PAPER_ENTRY", signalCode: "ENTRY_STANDARD", environment: "mock",
    timeframe: "240", status: "FILLED", filledQuantity: 5, fillPrice: 100, stopPrice: 90, createdAt: new Date(clock - 10000).toISOString() });
  const stop = { orderNo: "stop1", requestId: "protection", market: "NASDAQ", symbol: "TEST", exchange: "ND", side: "SELL", environment: "mock",
    timeframe: "240", status: "ACCEPTED", orderQuantity: 5, filledQuantity: 0, remainingQuantity: 5, fillPrice: 0, stopPrice: 90,
    orderStyle: "BROKER_STOP", createdAt: new Date(clock).toISOString(), brokerOrderType: "35", brokerStopPrice: 90,
    orderTime: new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(new Date(clock)) };
  pb.tracker.record(stop); pb.state.executions = [{ ...stop }];
  await protectedExit.runtime.executeOrDefer(pb, record("protected-exit", "SELL"));
  assert.equal(pb.state.cancels, 1); assert.equal(pb.state.requests.length, 0);
  pb.state.executions = [{ ...stop, status: "CANCELLED", rawStatus: "취소완료", filledQuantity: 2, remainingQuantity: 0, fillPrice: 89 }];
  pb.state.holdings = [{ code: "TEST", quantity: 3, tradableQuantity: 3, evaluationAmount: 300, purchaseAmount: 300 }];
  clock += 60001; await protectedExit.runtime.retryDeferred();
  assert.equal(pb.state.requests.length, 1); assert.equal(pb.state.requests[0].quantity, 3);

  const uncertainStop = fixture(["KIWOOM"]), ub = uncertainStop.brokers[0];
  ub.tracker.record({ ...stop }); ub.state.holdings = [{ code: "TEST", quantity: 5, tradableQuantity: 5 }];
  ub.tracker.record({ ...pb.tracker.list().find(o => o.orderNo === "owned") });
  await uncertainStop.runtime.executeOrDefer(ub, record("unknown-stop-exit", "SELL"));
  assert.equal(uncertainStop.receipts.listDeferred()[0].kind, "VERIFY");
  assert.equal(ub.state.requests.length, 0); assert.equal(ub.state.cancels, 0);
  for (const id of ["KIWOOM", "KIS"]) {
    const live = fixture([id], "live");
    const result = await live.runtime.executeOrDefer(live.brokers[0], record("unprotected-live-buy"));
    assert.equal(result.status, "BLOCKED"); assert.equal(live.brokers[0].state.requests.length, 0);
  }

  for (const environment of ["mock", "live"]) {
    for (const id of ["KIWOOM", "KIS"]) {
      const scoped = fixture([id], environment), broker = scoped.brokers[0];
      broker.state.holdings = [{ code: "TEST", quantity: 100, tradableQuantity: 100, evaluationAmount: 10000, purchaseAmount: 9000 }];
      const entry = { orderNo: "owned-entry", requestId: "owned-entry", market: "NASDAQ", symbol: "TEST", side: "BUY", entryType: "PAPER_ENTRY", signalCode: "ENTRY_STANDARD",
        status: "FILLED", filledQuantity: 10, fillPrice: 100, stopPrice: 90, timeframe: "1D", environment, createdAt: "2026-09-01T00:00:00Z", statusMessageId: "done" };
      broker.tracker.record(entry);
      const otherFrame = await scoped.runtime.executeOrDefer(broker, record("other-frame", "SELL"));
      assert.equal(otherFrame.status, "SKIPPED_TIMEFRAME");
      assert.equal(broker.state.requests.length, 0);
      const dailyExit = record("owned-exit", "SELL"); dailyExit.payload.timeframe = "D";
      await scoped.runtime.executeOrDefer(broker, dailyExit);
      assert.equal(broker.state.requests[0].quantity, 10); // 90 manual shares are untouched
      assert.equal(broker.state.orders.find(o => o.requestId === "owned-exit").policyVersion, require("../src/trading/policy-study").POLICY_VERSION);
    }
  }
  const unmanaged = fixture();
  unmanaged.brokers[0].state.holdings = [{ code: "TEST", quantity: 100, tradableQuantity: 100 }];
  assert.equal((await unmanaged.runtime.executeOrDefer(unmanaged.brokers[0], record("manual-only", "SELL"))).status, "SKIPPED_UNMANAGED_POSITION");
  assert.equal(unmanaged.brokers[0].state.requests.length, 0);
  const stopAlert = fixture();
  stopAlert.brokers[0].state.holdings = [{ code: "TEST", quantity: 10, tradableQuantity: 10 }];
  stopAlert.brokers[0].tracker.record({ orderNo: "stop-entry", market: "NASDAQ", symbol: "TEST", side: "BUY", entryType: "PAPER_ENTRY", status: "FILLED", filledQuantity: 10, fillPrice: 100, stopPrice: 90, timeframe: "240" });
  stopAlert.brokers[0].state.price = 80;
  await stopAlert.runtime.checkManagedStops();
  assert.equal(stopAlert.brokers[0].state.requests.length, 0);
  assert.match(JSON.stringify(stopAlert.sent), /손절 기준 이탈/);

  for (const id of ["KIWOOM", "KIS"]) {
    const guarded = fixture([id]), broker = guarded.brokers[0];
    const entry = { ...stopAlert.brokers[0].tracker.list()[0], requestId: "guarded-entry",
      environment: "mock", createdAt: new Date(clock - 10000).toISOString(), policyVersion: "legacy" };
    broker.tracker.record(entry);
    broker.state.holdings = [{ code: "TEST", quantity: 100, tradableQuantity: 100 }];
    broker.state.price = 80;
    await guarded.runtime.checkManagedStops();
    await guarded.runtime.checkManagedStops();
    assert.equal(broker.state.requests.length, 1, "a pending stop cannot be submitted twice");
    assert.equal(broker.state.requests[0].quantity, 10, "manual holdings must remain untouched");
    const exit = broker.tracker.list().find(o => o.source === "LOCAL_STOP_GUARD");
    assert.equal(exit.positionEntryRequestId, "guarded-entry");
    assert.equal(exit.signalCode, "EXIT_CRASH");
    assert.match(exit.evaluationIssues.join(), /정책 변경/);
    broker.tracker.record({ ...exit, status: "CANCELLED", remainingQuantity: 0, filledQuantity: 2, fillPrice: 80 });
    broker.state.holdings[0].quantity = broker.state.holdings[0].tradableQuantity = 98;
    await guarded.runtime.checkManagedStops();
    assert.equal(broker.state.requests.length, 2);
    assert.equal(broker.state.requests[1].quantity, 8, "only confirmed remaining managed shares are retried");

    for (const mode of ["live", "readonly", "paused", "closed", "unknown", "rebound", "pending-exit"]) {
      const locked = fixture([id], mode === "live" ? "live" : "mock", mode === "readonly"), b = locked.brokers[0];
      b.tracker.record({ ...entry, environment: b.environment }); b.state.holdings = [{ code: "TEST", quantity: 10, tradableQuantity: 10 }]; b.state.price = 80;
      if (mode === "paused") locked.receipts.setAutoTrading(false);
      if (mode === "unknown") b.state.unknown = true;
      if (mode === "pending-exit") b.tracker.record({ orderNo: "older-sell", symbol: "TEST", market: "NASDAQ", side: "SELL", status: "ACCEPTED", environment: "mock", filledQuantity: 0 });
      if (mode === "rebound") { let reads = 0; b.overseasClient.getUsQuote = async () => ({ currentPrice: ++reads === 1 ? 80 : 95 }); }
      const savedClock = clock;
      if (mode === "closed") clock = new RealDate("2026-09-08T20:00:01Z").getTime();
      await locked.runtime.checkManagedStops();
      await locked.runtime.checkManagedStops();
      await locked.runtime.retryDeferred();
      clock = savedClock;
      assert.equal(b.state.requests.length, mode === "unknown" ? 1 : 0, `${id}: ${mode} must not produce a duplicate/unauthorized sell`);
    }
  }

  const monitor = fixture(["KIS", "KIWOOM"]);
  for (const broker of monitor.brokers) {
    broker.state.holdings = ["TEST", "SECOND"].map(code => ({ code, quantity: 10, tradableQuantity: 10 }));
    for (const symbol of ["TEST", "SECOND"]) broker.tracker.record({ ...stopAlert.brokers[0].tracker.list()[0], orderNo: symbol, symbol });
  }
  let outage = "유효하지 않은 AppKey입니다.";
  const kisApi = monitor.brokers[0].overseasClient;
  const goodBalance = kisApi.getUsBalance;
  kisApi.getUsBalance = async () => { throw new Error(outage); };
  await monitor.runtime.checkManagedStops();
  assert.equal(monitor.sent.length, 0); // Record immediately, but a single failed sweep is not a Discord incident.
  kisApi.getUsBalance = goodBalance;
  clock += 30_000;
  await monitor.runtime.checkManagedStops();
  clock += 30_000;
  await monitor.runtime.checkManagedStops();
  assert.equal(monitor.sent.length, 0); // Quiet recovery must not produce an orphan recovery notification.

  kisApi.getUsBalance = async () => { throw new Error(outage); };
  await monitor.runtime.checkManagedStops();
  outage = "1분당 1회";
  clock += 59_999;
  await monitor.runtime.checkManagedStops();
  assert.equal(monitor.sent.length, 0);
  clock++;
  monitor.failDiscord(true);
  await monitor.runtime.checkManagedStops();
  monitor.failDiscord(false);
  await monitor.runtime.checkManagedStops();
  clock += 30_000;
  await monitor.runtime.checkManagedStops();
  assert.equal(monitor.sent.filter(x => /손절 감시 조회 장애/.test(x.content || "")).length, 1);
  assert(monitor.sent.every(x => !(x.content || "").includes("KIWOOM"))); // Healthy broker stays independent.
  assert(!monitor.sent.some(x => /복구/.test(x.content || "") && (x.content || "").startsWith("✅")));
  kisApi.getUsBalance = goodBalance;
  const goodQuote = kisApi.getUsQuote;
  kisApi.getUsQuote = async ({ symbol }: any = {}) => { if (symbol === "SECOND") throw new Error("quote offline"); return { currentPrice: 120 }; };
  await monitor.runtime.checkManagedStops();
  assert.equal(monitor.sent.filter(x => (x.content || "").startsWith("✅")).length, 0); // Partial recovery is not recovery.
  kisApi.getUsQuote = goodQuote;
  clock += 30_000;
  await monitor.runtime.checkManagedStops();
  clock += 29_999;
  await monitor.runtime.checkManagedStops();
  assert.equal(monitor.sent.filter(x => (x.content || "").startsWith("✅")).length, 0);
  clock++;
  monitor.failDiscord(true);
  await monitor.runtime.checkManagedStops();
  monitor.failDiscord(false);
  await monitor.runtime.checkManagedStops();
  await monitor.runtime.checkManagedStops();
  assert.equal(monitor.sent.filter(x => /손절 감시 조회 복구/.test(x.content || "")).length, 1);

  // Alternating failure/success must eventually alert, never announce unstable recovery.
  kisApi.getUsBalance = async () => { throw new Error(outage); };
  await monitor.runtime.checkManagedStops();
  kisApi.getUsBalance = goodBalance;
  clock += 30_000;
  await monitor.runtime.checkManagedStops();
  kisApi.getUsBalance = async () => { throw new Error(outage); };
  clock += 30_000;
  await monitor.runtime.checkManagedStops();
  assert.equal(monitor.sent.filter(x => /손절 감시 조회 장애/.test(x.content || "")).length, 2);
  assert.equal(monitor.sent.filter(x => /손절 감시 조회 복구/.test(x.content || "")).length, 1);
  clock += 30 * 60_000;
  await monitor.runtime.checkManagedStops();
  assert.equal(monitor.sent.filter(x => /손절 감시 조회 장애/.test(x.content || "")).length, 3); // Persistent outages retain reminders.
  kisApi.getUsBalance = goodBalance;
  await monitor.runtime.checkManagedStops();
  monitor.brokers[0].state.holdings = []; // An ownership mismatch cannot count as a second healthy sweep.
  clock += 30_000;
  await monitor.runtime.checkManagedStops();
  assert.equal(monitor.sent.filter(x => /손절 감시 조회 복구/.test(x.content || "")).length, 1);
  monitor.brokers[0].state.orders = []; // All managed positions gone: no remaining monitor target.
  await monitor.runtime.checkManagedStops();
  assert.equal(monitor.sent.filter(x => /손절 감시 조회 장애 해제/.test(x.content || "")).length, 1);

  const savedClock = clock, closeRecovery = fixture(["KIS"]), closeBroker = closeRecovery.brokers[0];
  closeBroker.state.holdings = [{ code: "TEST", quantity: 10, tradableQuantity: 10 }];
  closeBroker.tracker.record({ ...stopAlert.brokers[0].tracker.list()[0], symbol: "TEST" });
  const readBalance = closeBroker.overseasClient.getUsBalance;
  clock = new RealDate("2026-09-10T19:58:00Z").getTime();
  closeBroker.overseasClient.getUsBalance = async () => { throw Error("network down"); };
  await closeRecovery.runtime.checkManagedStops(); clock += 60000;
  await closeRecovery.runtime.checkManagedStops();
  let recoveryReads = 0;
  closeBroker.overseasClient.getUsBalance = async () => { recoveryReads++; return readBalance(); };
  clock = new RealDate("2026-09-10T20:01:00Z").getTime();
  await closeRecovery.runtime.checkManagedStops(); clock += 30000;
  await closeRecovery.runtime.checkManagedStops();
  assert.equal(closeRecovery.sent.filter(x => /조회 복구/.test(x.content || "")).length, 1);
  const recoveredReads = recoveryReads;
  await closeRecovery.runtime.checkManagedStops();
  assert.equal(recoveryReads, recoveredReads, "healthy closed accounts must stop recovery probes");
  assert.equal(closeBroker.state.requests.length, 0, "closed recovery must never submit orders");
  clock = savedClock;
  assert(monitor.brokers.every(b => b.state.requests.length === 0));
  stopAlert.brokers[0].state.holdings = [];
  await stopAlert.runtime.checkManagedStops();
  assert.match(JSON.stringify(stopAlert.sent), /보유 기록 대조 필요/);
  const unmatchedEntry = await stopAlert.runtime.executeOrDefer(stopAlert.brokers[0], record("unmatched-entry"));
  assert.equal(unmatchedEntry.status, "BLOCKED");
  assert.equal(stopAlert.brokers[0].state.requests.length, 0);
  const frameReservations = fixture();
  const dayBuy = record("day-reservation"); dayBuy.payload.timeframe = "D";
  frameReservations.receipts.putDeferred("KIS", dayBuy, 600000);
  frameReservations.receipts.rememberExit("KIS", record("four-hour-exit", "SELL"));
  assert.equal(frameReservations.receipts.listDeferred().length, 1);
  const crashExit = record("crash-exit", "SELL"); crashExit.outcome.signal.signalCode = "EXIT_CRASH";
  frameReservations.receipts.rememberExit("KIS", crashExit);
  assert.equal(frameReservations.receipts.listDeferred().length, 0);

  const crashed = fixture();
  crashed.receipts.attempt("KIS", record("crash"), "SUBMITTING");
  await crashed.runtime.executeOrDefer(crashed.brokers[0], record("crash"));
  assert.equal(crashed.brokers[0].state.requests.length, 0);
  const superseded = fixture();
  superseded.receipts.putDeferred("KIS", record("stale-buy"), 600000);
  clock += 1000;
  await superseded.runtime.processMessage(message(record("later-exit", "SELL")));
  assert.equal(superseded.receipts.listDeferred().length, 0);
  assert.equal(superseded.brokers[0].state.requests.length, 0);
  const turningOff = fixture();
  turningOff.brokers[0].overseasClient.getUsQuote = async () => { turningOff.receipts.setAutoTrading(false); return { currentPrice: 110 }; };
  await turningOff.runtime.executeOrDefer(turningOff.brokers[0], record("turn-off-during-quote"));
  assert.equal(turningOff.brokers[0].state.requests.length, 0);
  assert.equal(turningOff.receipts.listDeferred().length, 1);
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "executor-recovery-"));
  const briefingToken = process.env.STOCK_BRIEFING_TOKEN;
  try {
    delete process.env.STOCK_BRIEFING_TOKEN;
    clock = new RealDate("2026-09-08T14:00:00Z").getTime();
    const localEquity = fixture();
    localEquity.receipts.file = path.join(dir, "local-equity.json");
    let equityQueries = 0;
    Object.assign(localEquity.brokers[0].overseasClient, { accountIdentityKey: () => "a".repeat(64), getAccountEquity: async () => {
      equityQueries++;
      return { scope: "account-total-assets", currency: "KRW", equity: 100, source: "test" };
    } });
    await localEquity.runtime.reportEquityStatus(localEquity.brokers[0], new Error("test outage"));
    await localEquity.runtime.requestEquitySync();
    assert.equal(equityQueries, 1, "unlinked accounts must still collect local equity");
    assert.equal(JSON.parse(fs.readFileSync(localEquity.receipts.file + ".evidence.json", "utf8")).equity.length, 1);
    assert.deepEqual(localEquity.receipts.state.equityOutages, {}, "successful local collection clears its outage");
    assert.equal(localEquity.receipts.state.briefingEquitySync, undefined, "no external sync without a token");
    await localEquity.runtime.requestEquitySync();
    assert.equal(equityQueries, 1, "retain hourly collection limit");
    const file = path.join(dir, "receipts.json");
    const before = new SignalReceiptStore(file, true);
    const item = before.receive(record("durable"), "durable-message");
    before.completeBroker(item, "KIWOOM");
    before.attempt("KIS", record("durable"), "SUBMITTING");
    const after = new SignalReceiptStore(file);
    assert.deepEqual(after.state.inbox.durable.completed, ["KIWOOM"]);
    assert.equal(after.attempt("KIS", record("durable")).status, "SUBMITTING");
    assert.equal(after.receive(record("durable"), "different-message"), after.state.inbox.durable);
  } finally {
    if (briefingToken === undefined) delete process.env.STOCK_BRIEFING_TOKEN;
    else process.env.STOCK_BRIEFING_TOKEN = briefingToken;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const switching = fixture();
  switching.brokers[0].environment = "live";
  assert.throws(() => createAccountRuntime({ brokers: switching.brokers, receipts: switching.receipts }), /상태 파일을 분리/);
  console.log("account-runtime test OK: OFF, reprice, broker isolation, Discord recovery, uncertain response, exit after cancellation, crash guard");
})().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => { global.Date = RealDate; });
