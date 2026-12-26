"use strict";
const assert = require("node:assert/strict");
const { freshQuoteTime } = require("../src/brokers/quote-time");
const { KisClient } = require("../src/brokers/kis-client");
const { KiwoomClient } = require("../src/brokers/kiwoom-client");
const { managedStopQuote, managedStopPrice } = require("../src/executor/managed-exits");
const { isUsOvernightSession, shouldDelayOrder, nextOrderCheck } = require("../src/trading/paper-order-executor");
const RealDate = Date;
let clock = Date.parse("2026-10-08T07:02:30Z");
global.Date = class extends RealDate {
  constructor(value?: any) { super(value === undefined ? clock : value); }
  static now() { return clock; }
} as DateConstructor;

(async () => {
  const ny = "America/New_York", kr = "Asia/Seoul";
  assert.equal(freshQuoteTime("20261007", "27:02", ny, clock, true), clock - 30000);
  assert.equal(freshQuoteTime("20261008", "03:02", ny, clock, true), clock - 30000);
  assert.equal(freshQuoteTime("20261008", "160221", kr, clock), clock - 9000);
  // Winter offset, year/month rollover, and DST-adjacent dates must not be hard-coded UTC-4.
  assert.equal(freshQuoteTime("20261101", "27:02", ny, Date.parse("2026-11-02T08:02:20Z"), true), Date.parse("2026-11-02T08:02Z"));
  assert.equal(freshQuoteTime("20261231", "24:02", ny, Date.parse("2027-01-01T05:02:10Z"), true), Date.parse("2027-01-01T05:02Z"));
  for (const [date, time] of [["20261007", "27:01"], ["20261007", "27:03"], ["20261006", "27:02"],
    ["20260230", "27:02"], ["20261007", "48:02"], ["20261007", "27:60"], ["", "27:02"], ["20261007", "bad"]]) {
    assert.throws(() => freshQuoteTime(date, time, ny, clock, true));
  }
  assert.throws(() => freshQuoteTime("20261007", "27:02", ny, clock));
  const kw = new KiwoomClient({ appKey: "fake", secretKey: "fake", environment: "live" });
  let raw = { stk_cd: "AAPL", stex_tp: "ND", dt: "20261007", bid_tm: "27:02", buy_1bid: "+99", sel_1bid: "+100", cur_prc: "+98" };
  kw.post = async () => raw;
  const primary = await kw.getUsOrderBook({ exchange: "ND", symbol: "AAPL", timeZone: ny });
  assert.equal(primary.observedAt, clock - 30000);
  assert.equal(managedStopPrice(primary), 99, "old last trade must not trigger a stop under a fresh higher bid");
  raw = { ...raw, stk_cd: "WRONG" };
  await assert.rejects(kw.getUsOrderBook({ exchange: "ND", symbol: "AAPL", timeZone: ny }), /불일치/);

  const kis = new KisClient({ appKey: "fake", appSecret: "fake", accountNo: "12345678", environment: "live" });
  let reply = { output1: { code: "AAPL", rsym: "RBAQAAPL", dymd: "20261008", dhms: "160221", last: "100" },
    output2: { pbid1: "99", pask1: "101" } };
  const calls = [];
  kis.request = async (url, options) => { calls.push({ url, options }); return reply; };
  const backup = await kis.getUsOrderBook({ exchange: "ND", symbol: "AAPL", overnight: true });
  assert.equal(backup.observedAt, clock - 9000); assert.equal(backup.source, "KIS:BAQ");
  assert.equal(calls[0].options.params.EXCD, "BAQ");
  assert(calls[0].url.startsWith("/uapi/overseas-price/"));
  for (const [exchange, market] of [["ND", "NAS"], ["NY", "NYS"], ["NA", "AMS"]]) {
    reply = { ...reply, output1: { ...reply.output1, rsym: `D${market}AAPL` } };
    assert.equal((await kis.getUsOrderBook({ exchange, symbol: "AAPL" })).source, `KIS:${market}`);
  }
  for (const rsym of ["DNYSOTHER", "DNAQAAPL", "DNASAAPL", "XBAQAAPL", "", "RBAQAAPL-extra"]) {
    reply = { ...reply, output1: { ...reply.output1, rsym } };
    await assert.rejects(kis.getUsOrderBook({ exchange: "ND", symbol: "AAPL", overnight: true }), /불일치/);
  }
  reply = { ...reply, output1: { ...reply.output1, rsym: "DBAQAAPL" } };
  assert.equal((await kis.getUsOrderBook({ exchange: "ND", symbol: "AAPL", overnight: true })).source, "KIS:BAQ");
  reply = { ...reply, output1: { ...reply.output1, dhms: "160100" } };
  await assert.rejects(kis.getUsOrderBook({ exchange: "ND", symbol: "AAPL", overnight: true }), /호가 증빙/);
  reply = { ...reply, output1: { ...reply.output1, dhms: "160221", code: "OTHER" } };
  await assert.rejects(kis.getUsOrderBook({ exchange: "ND", symbol: "AAPL", overnight: true }), /불일치/);

  let fallbackCalls = 0;
  const broker = { strategy: { quoteTimeZone: ny }, overseasClient: { getUsOrderBook: async () => primary },
    stopQuoteSource: async q => { fallbackCalls++; assert.equal(q.overnight, true); return backup; } };
  const payload = { exchange: "NASDAQ", ticker: "AAPL" };
  assert.equal((await managedStopQuote(broker, payload)).source, "KIWOOM:usa20101");
  assert.equal(fallbackCalls, 0);
  broker.overseasClient.getUsOrderBook = async () => { throw Error("primary down"); };
  assert.equal((await managedStopQuote(broker, payload)).source, "KIS:BAQ");
  broker.overseasClient.getUsOrderBook = async () => ({ ...primary, observedAt: clock - 60000 });
  assert.equal((await managedStopQuote(broker, payload)).source, "KIS:BAQ");
  broker.stopQuoteSource = async () => ({ ...backup, observedAt: clock - 60000 });
  await assert.rejects(managedStopQuote(broker, payload), /최신 호가/);

  const sell = { payload: { action: "SELL", exchange: "NASDAQ" }, risk: { verdict: "PAPER_EXIT" } };
  const buy = { payload: { action: "BUY", exchange: "NASDAQ" }, risk: { verdict: "PAPER_ENTRY" } };
  const enabled = { environment: "live", id: "KIWOOM", overnightSellEnabled: true };
  for (const [at, expected] of [
    ["2026-10-08T00:00Z", true], ["2026-10-08T07:44:59Z", true], ["2026-10-08T07:45Z", false],
    ["2026-10-07T23:59Z", false], ["2026-10-10T00:00Z", false], ["2026-10-12T00:00Z", true],
    ["2026-09-07T00:00Z", false], ["2026-11-02T01:00Z", true], ["2026-11-02T08:45Z", false],
    ["2029-01-02T02:00Z", false],
  ] as const) {
    assert.equal(isUsOvernightSession(new Date(at)), expected, at);
    if (expected) {
      assert.equal(shouldDelayOrder(sell, new Date(at), enabled), false, at);
      assert.equal(shouldDelayOrder(buy, new Date(at), enabled), true, "overnight BUY unchanged");
      assert.equal(shouldDelayOrder(sell, new Date(at), { ...enabled, environment: "mock" }), true);
      assert.equal(shouldDelayOrder(sell, new Date(at), { ...enabled, overnightSellEnabled: false }), true);
      assert.equal(shouldDelayOrder(sell, new Date(at), { ...enabled, id: "KIS" }), true, "KIS needs its own verified order route, not Kiwoom's");
    }
  }
  assert.equal(nextOrderCheck(sell, new Date("2026-10-07T23:30Z"), "", enabled), Date.parse("2026-10-08T00:00Z"));
  assert.equal(nextOrderCheck(sell, new Date("2026-10-08T07:45Z"), "", enabled), Date.parse("2026-10-08T08:00Z"));
  console.log("overnight-protection tests OK: extended clock, freshness, quote fallback, session/DST/holiday guards; no network/orders");
})().finally(() => { global.Date = RealDate; }).catch(error => { console.error(error); process.exitCode = 1; });
