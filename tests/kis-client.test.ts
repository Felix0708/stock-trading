"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { KisClient, LIVE_BASE_URL, MOCK_BASE_URL, kisCredentials } = require("../src/brokers/kis-client");

assert.deepEqual(kisCredentials("mock", {
  KIS_MOCK_APP_KEY: "mock", KIS_MOCK_APP_SECRET: "mock-secret", KIS_MOCK_ACCOUNT_NO: "12345678-01",
}), { appKey: "mock", appSecret: "mock-secret", accountNo: "12345678-01" });
assert.deepEqual(kisCredentials("live", {
  KIS_LIVE_APP_KEY: "live", KIS_LIVE_APP_SECRET: "live-secret", KIS_LIVE_ACCOUNT_NO: "87654321-01",
}), { appKey: "live", appSecret: "live-secret", accountNo: "87654321-01" });

const calls = [];
let activeRequests = 0;
let maxActiveRequests = 0;
async function fakeFetch(url, options) {
  calls.push({ url, options });
  if (url.endsWith("/oauth2/tokenP")) {
    return new Response(JSON.stringify({ access_token: "token", token_type: "Bearer", expires_in: 86400 }));
  }
  const trId = options.headers.tr_id;
  activeRequests += 1;
  maxActiveRequests = Math.max(maxActiveRequests, activeRequests);
  await new Promise((resolve) => setImmediate(resolve));
  activeRequests -= 1;
  if (trId === "VTTC8434R") return new Response(JSON.stringify({ rt_cd: "0", output1: [{ pdno: "005930", prdt_name: "삼성전자", hldg_qty: "3", ord_psbl_qty: "3", prpr: "80000", evlu_amt: "240000", pchs_amt: "210000", evlu_pfls_amt: "30000", evlu_pfls_rt: "14.28" }], output2: [{ nass_amt: "500000000", tot_evlu_amt: "500000000" }] }));
  if (trId === "VTTC8908R") return new Response(JSON.stringify({ rt_cd: "0", output: { nrcvb_buy_amt: "400000000" } }));
  if (["VTTC0012U", "VTTC0011U"].includes(trId)) return new Response(JSON.stringify({ rt_cd: "0", output: { ODNO: "1234" } }));
  if (trId === "VTTS3012R") return new Response(JSON.stringify({ rt_cd: "0", output1: [{ ovrs_pdno: "AAPL", ovrs_item_name: "Apple", ovrs_cblc_qty: "2", ord_psbl_qty: "2", now_pric2: "250", ovrs_stck_evlu_amt: "500", frcr_pchs_amt1: "400", frcr_evlu_pfls_amt: "100", evlu_pfls_rt: "25" }], output2: [] }));
  if (trId === "VTTS3007R") return new Response(JSON.stringify({ rt_cd: "0", output: { ovrs_ord_psbl_amt: "100000", exrt: "1,380.30" } }));
  if (trId === "VTRP6504R") return new Response(JSON.stringify({ rt_cd: "0", output2: [{ frst_bltn_exrt: "1,250.50" }] }));
  if (trId === "HHDFS00000300") return new Response(JSON.stringify({ rt_cd: "0", output: { rsym: "DNYSSE", last: "120.9678", base: "123.1800" } }));
  if (["VTTT1002U", "VTTT1001U"].includes(trId)) return new Response(JSON.stringify({ rt_cd: "0", output: { ODNO: "5678" } }));
  throw new Error(`unexpected ${trId}`);
}

(async () => {
  const dailyClient = new KisClient({ appKey: "fake", appSecret: "fake", accountNo: "12345678", fetchImpl: fakeFetch });
  let dailyRow = { xymd: "20261015", open: "100", high: "103", low: "98", clos: "99" };
  let dailySymbol = "DNASAAPL";
  let dailyRows = [dailyRow];
  let dailyReads = 0;
  dailyClient.request = async (url, options) => {
    dailyReads++;
    assert.equal(url, "/uapi/overseas-price/v1/quotations/dailyprice");
    assert.equal(options.trId, "HHDFS76240000");
    assert.deepEqual(options.params, { AUTH: "", EXCD: "NAS", SYMB: "AAPL", GUBN: "0", BYMD: "20261015", MODP: "0" });
    return { output1: { rsym: dailySymbol }, output2: dailyRows };
  };
  const dailyRequest = { exchange: "ND", symbol: "AAPL", date: "20261015" };
  const daily = await dailyClient.getUsDailyClose(dailyRequest);
  assert.equal(daily.close, 99);
  assert.equal(daily.date, "20261015");
  assert.equal(daily.adjusted, false);
  assert.equal(daily.confirmed, undefined, "The API adapter must not label an unfinished daily candle confirmed");
  for (const date of ["20260230", "20261301", "2026-10-15", "", "bad"]) await assert.rejects(dailyClient.getUsDailyClose({ ...dailyRequest, date }), /날짜/);
  await assert.rejects(dailyClient.getUsDailyClose({ ...dailyRequest, symbol: "AAPL&SYMB=OTHER" }), /종목/);
  assert.equal(dailyReads, 1, "Invalid requests must not call the broker");
  dailySymbol = "DNYSAAPL";
  await assert.rejects(dailyClient.getUsDailyClose(dailyRequest), /불일치/);
  dailySymbol = "DNASAAPL";
  dailyRows = [{ ...dailyRow, xymd: "20261014" }];
  await assert.rejects(dailyClient.getUsDailyClose(dailyRequest), /종가 미확인/);
  dailyRows = [dailyRow, dailyRow];
  await assert.rejects(dailyClient.getUsDailyClose(dailyRequest), /종가 미확인/);
  for (const clos of ["", "0", "NaN", "104", "97"]) {
    dailyRows = [{ ...dailyRow, clos }];
    await assert.rejects(dailyClient.getUsDailyClose(dailyRequest), /가격 범위/);
  }
  let krRows = [{ stck_bsop_date: "20261015", stck_oprc: "100", stck_hgpr: "110", stck_lwpr: "90", stck_clpr: "95" }];
  let krReads = 0;
  dailyClient.request = async (url, options) => {
    krReads++;
    assert.equal(url, "/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice");
    assert.equal(options.trId, "FHKST03010100");
    assert.deepEqual(options.params, { FID_COND_MRKT_DIV_CODE: "J", FID_INPUT_ISCD: "005930", FID_INPUT_DATE_1: "20261015", FID_INPUT_DATE_2: "20261015", FID_PERIOD_DIV_CODE: "D", FID_ORG_ADJ_PRC: "1" });
    return { output2: krRows };
  };
  const krRequest = { exchange: "KRX", symbol: "005930", date: "20261015" };
  assert.equal((await dailyClient.getDomesticDailyClose(krRequest)).close, 95);
  for (const invalid of [{ date: "20260230" }, { symbol: "AAPL" }, { exchange: "NASDAQ" }]) await assert.rejects(dailyClient.getDomesticDailyClose({ ...krRequest, ...invalid }));
  assert.equal(krReads, 1);
  krRows = [];
  await assert.rejects(dailyClient.getDomesticDailyClose(krRequest), /종가 미확인/);
  krRows = [{ stck_bsop_date: "20261015", stck_oprc: "100", stck_hgpr: "110", stck_lwpr: "90", stck_clpr: "120" }];
  await assert.rejects(dailyClient.getDomesticDailyClose(krRequest), /가격 범위/);
  const executionCalls = [];
  const executionClient = new KisClient({ appKey: "a", appSecret: "b", accountNo: "12345678", requestIntervalMs: 0,
    fetchImpl: async (url, options) => {
      if (url.endsWith("tokenP")) return new Response(JSON.stringify({ access_token: "fake", expires_in: 86400 }));
      const query = new URL(url).searchParams;
      executionCalls.push({ query, headers: options.headers });
      assert.equal(query.get("PDNO"), "");
      assert.equal(query.get("OVRS_EXCG_CD"), "");
      assert.equal(query.get("ORD_STRT_DT"), "20260915");
      assert.equal(query.get("ORD_END_DT"), "20260915");
      const next = query.get("CTX_AREA_NK200") === "next";
      return new Response(JSON.stringify({ rt_cd: "0", output: [{ odno: next ? "2" : "1", pdno: next ? "TEST" : "OTHER", ft_ord_qty: "5", ft_ccld_qty: "2", nccs_qty: "3" }],
        ctx_area_fk200: "context", ctx_area_nk200: next ? "" : "next" }), { headers: { tr_cont: next ? "D" : "M" } });
    } });
  const executions = await executionClient.getUsOrderExecutions({ exchange: "NY", symbol: "TEST", date: "20260915" });
  assert.equal(executions.length, 1);
  assert.equal(executions[0].orderNo, "2");
  assert.equal(executionCalls.length, 2);
  assert.equal(executionCalls[1].headers.tr_cont, "N");
  await assert.rejects(executionClient.getUsOrderExecutions({ date: "invalid" }), /날짜/);
  const readCalls = [];
  const datedClient = new KisClient({ appKey: "read", appSecret: "fake", accountNo: "12345678", requestIntervalMs: 0,
    fetchImpl: async (url, options) => {
      if (url.endsWith("tokenP")) return new Response(JSON.stringify({ access_token: "fake", expires_in: 86400 }));
      const query = new URL(url).searchParams;
      readCalls.push({ query, trId: options.headers.tr_id });
      const domestic = url.includes("inquire-daily-ccld");
      return new Response(JSON.stringify({ rt_cd: "0", [domestic ? "output1" : "output"]: domestic
        ? [{ odno: "7", pdno: "005930", sll_buy_dvsn_cd: "02", ord_dt: "20260901", ord_qty: "3", tot_ccld_qty: "3", rmn_qty: "0", avg_prvs: "100" }]
        : [] }));
    } });
  const datedRows = await datedClient.getDomesticOrderExecutions({ date: "20260901", symbol: "005930" });
  assert.equal(datedRows[0].date, "20260901");
  assert.equal(datedRows[0].side, "BUY");
  assert.equal(readCalls[0].query.get("INQR_STRT_DT"), "20260901");
  assert.equal(readCalls[0].query.get("INQR_END_DT"), "20260901");
  assert.equal(readCalls[0].trId, "VTTC0081R");
  assert.deepEqual(await datedClient.getUsOpenOrders({ exchange: "NY" }), []);
  assert.equal(readCalls[1].trId, "VTTS3018R");
  assert.equal(readCalls[1].query.get("OVRS_EXCG_CD"), "NYSE");
  for (const environment of ["mock", "live"]) {
    const historyClient = new KisClient({ appKey: "history", appSecret: "fake", accountNo: "12345678", environment, fetchImpl: fakeFetch });
    historyClient.getUsHistoryPages = async (_path, _trId, params) => {
      assert.equal(params.OVRS_EXCG_CD, environment === "mock" ? "" : "NYSE");
      assert.equal(params.PDNO, environment === "mock" ? "" : "TEST");
      return [{ odno: "unrelated", pdno: "OTHER" },
        { odno: "7", pdno: "TEST", sll_buy_dvsn_cd: "02", ord_dt: "20260901", ft_ord_qty: "3", ft_ccld_qty: "3", nccs_qty: "0", ft_ccld_unpr3: "100" }];
    };
    const history = await historyClient.getUsHistoricalExecutions({ date: "20260901", symbol: "TEST", exchange: "NY" });
    assert.equal(history.length, 1, "unrelated mock rows do not break target order reconciliation");
    assert.equal(history[0].filledQuantity, 3);
    await assert.rejects(historyClient.getUsHistoricalExecutions({ date: "20260901", exchange: "INVALID" }), /거래소/);
  }
  datedClient.getUsHistoryPages = async () => [{ odno: "7", pdno: "TEST", ord_qty: "3", tot_ccld_qty: "0" }];
  await assert.rejects(datedClient.getUsOrderExecutions({ symbol: "TEST" }), /수량 증빙/);
  await assert.rejects(datedClient.getUsHistoricalExecutions({ date: "20260901", symbol: "TEST" }), /수량 증빙/);
  const liveCalls = [];
  const liveClient = new KisClient({
    appKey: "a", appSecret: "b", accountNo: "12345678", environment: "live", requestIntervalMs: 0,
    fetchImpl: async (url, options) => {
      liveCalls.push({ url, options });
      if (url.endsWith("/oauth2/tokenP")) return new Response(JSON.stringify({ access_token: "token", expires_in: 86400 }));
      return new Response(JSON.stringify({ rt_cd: "0", output: { ODNO: "9012" } }));
    },
  });
  await liveClient.placeDomesticMarketOrder({ side: "BUY", symbol: "005930", quantity: 1 });
  await liveClient.placeUsLimitOrder({ side: "BUY", exchange: "ND", symbol: "AAPL", quantity: 1, price: 250 });
  assert(liveCalls.every((call) => call.url.startsWith(LIVE_BASE_URL)));
  assert.deepEqual(liveCalls.filter((call) => !call.url.endsWith("tokenP")).map((call) => call.options.headers.tr_id), ["TTTC0012U", "TTTT1002U"]);
  assert.throws(() => new KisClient({ appKey: "a", appSecret: "b", accountNo: "123", environment: "mock" }), /8자리/);
  const client = new KisClient({ appKey: "a", appSecret: "b", accountNo: "12345678", productCode: "01", fetchImpl: fakeFetch, requestIntervalMs: 0 });
  assert.equal((await client.getDomesticBalance()).holdings[0].name, "삼성전자");
  assert.equal((await client.getDomesticCash({ symbol: "005930", price: 80000 })).orderableAmount, 400000000);
  assert.equal((await client.placeDomesticMarketOrder({ side: "BUY", symbol: "005930", quantity: 1 })).orderNo, "1234");
  assert.equal((await client.getUsBalance({ exchange: "ND" })).holdings[0].code, "AAPL");
  const balanceClient = new KisClient({ appKey: "a", appSecret: "b", accountNo: "12345678", fetchImpl: fakeFetch, requestIntervalMs: 0 });
  for (const domestic of [true, false]) {
    const quantityField = domestic ? "hldg_qty" : "ovrs_cblc_qty";
    const read = () => domestic ? balanceClient.getDomesticBalance() : balanceClient.getUsBalance();
    let row: any = { [quantityField]: "2", ord_psbl_qty: "0" };
    balanceClient.request = async () => ({ output1: [row], output2: [] });
    assert.equal((await read()).holdings[0].tradableQuantity, 0);
    for (const missing of [undefined, null, "", "-", "NaN", "-1", "1.5"]) {
      row = { [quantityField]: missing, ord_psbl_qty: "0" };
      await assert.rejects(read(), /잔고 수량 증빙/);
      row = { [quantityField]: "2", ord_psbl_qty: missing };
      await assert.rejects(read(), /잔고 수량 증빙/);
    }
    row = { [quantityField]: "0" };
    assert.equal((await read()).holdings.length, 0);
    row = null;
    await assert.rejects(read(), /잔고 수량 증빙/);
  }
  assert.equal((await client.getUsBalances(["ND", "NY"])).length, 2);
  await Promise.all([client.getUsBalance({ exchange: "ND" }), client.getUsBalance({ exchange: "NY" })]);
  assert.equal(maxActiveRequests, 1);
  assert.deepEqual(await client.getUsCash({ exchange: "ND", symbol: "AAPL", price: 250 }), { usd: 100000, usdExchangeRate: 1380.3 });
  assert.equal(await client.getUsdExchangeRate(), 1250.5);
  assert.deepEqual(await client.getUsOrderableCash({ exchange: "ND", symbol: "AAPL", price: 250 }), { cash: 100000, quantity: 400 });
  await assert.rejects(client.getUsOrderableCash({ exchange: "ND", symbol: "AAPL", price: 0 }), /가격/);
  assert.deepEqual(await client.getUsQuote({ exchange: "NY", symbol: "SE" }), {
    exchange: "NY", symbol: "SE", currentPrice: 120.9678, previousClose: 123.18,
  });
  assert.equal((await client.placeUsLimitOrder({ side: "SELL", exchange: "ND", symbol: "AAPL", quantity: 1, price: 250 })).orderNo, "5678");
  assert(calls.every((call) => call.url.startsWith(MOCK_BASE_URL)));
  assert.deepEqual(calls.filter((call) => !call.url.endsWith("tokenP")).map((call) => call.options.headers.tr_id), [
    "VTTC8434R", "VTTC8908R", "VTTC0012U", "VTTS3012R", "VTTS3012R", "VTTS3012R", "VTTS3012R", "VTTS3012R", "VTTS3007R", "VTRP6504R", "VTTS3007R", "HHDFS00000300", "VTTT1001U",
  ]);
  const sessionBodies = [];
  const sessionClient = new KisClient({
    appKey: "a", appSecret: "b", accountNo: "12345678", requestIntervalMs: 0,
    fetchImpl: async (url, options) => {
      if (url.endsWith("/oauth2/tokenP")) return new Response(JSON.stringify({ access_token: "token", expires_in: 86400 }));
      sessionBodies.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ rt_cd: "0", output: { ODNO: "1" } }));
    },
  });
  await sessionClient.placeDomesticMarketOrder({ side: "SELL", symbol: "005930", quantity: 1, session: "PRE" });
  await sessionClient.placeDomesticMarketOrder({ side: "BUY", symbol: "005930", quantity: 1, price: 81000, session: "AFTER_SINGLE" });
  await sessionClient.placeDomesticMarketOrder({ side: "BUY", symbol: "005930", quantity: 1, session: "REGULAR", orderStyle: "PROTECTED" });
  await sessionClient.placeDomesticMarketOrder({ side: "SELL", symbol: "005930", quantity: 1, session: "REGULAR", orderStyle: "PROTECTED" });
  assert.deepEqual(sessionBodies.map((body) => [body.ORD_DVSN, body.ORD_UNPR]), [["05", "0"], ["07", "81000"], ["15", "0"], ["15", "0"]]);

  let authCount = 0;
  let requestCount = 0;
  const refreshedHeaders = [];
  const refreshClient = new KisClient({
    appKey: "a", appSecret: "b", accountNo: "12345678", requestIntervalMs: 0,
    fetchImpl: async (url, options) => {
      if (url.endsWith("/oauth2/tokenP")) {
        authCount += 1;
        return new Response(JSON.stringify({ access_token: `token-${authCount}`, expires_in: 86400 }));
      }
      requestCount += 1;
      if (requestCount === 1) refreshClient.tokenRetryAt = Date.now() - 1; // Issuance was more than 61 seconds ago.
      refreshedHeaders.push(options.headers.authorization);
      return new Response(JSON.stringify(requestCount === 1
        ? { rt_cd: "1", msg_cd: "EGW00123", msg1: "기간이 만료된 token 입니다." }
        : { rt_cd: "0", output: { ovrs_ord_psbl_amt: "100000" } }));
    },
  });
  assert.equal((await refreshClient.getUsCash({ exchange: "ND", symbol: "AAPL", price: 250 })).usd, 100000);
  assert.equal(authCount, 2);
  assert.deepEqual(refreshedHeaders, ["Bearer token-1", "Bearer token-2"]);

  let limitedRequestCount = 0;
  const limitedClient = new KisClient({
    appKey: "a", appSecret: "b", accountNo: "12345678", requestIntervalMs: 0, rateLimitWaitMs: 0,
    fetchImpl: async (url) => {
      if (url.endsWith("/oauth2/tokenP")) return new Response(JSON.stringify({ access_token: "token", expires_in: 86400 }));
      limitedRequestCount += 1;
      return new Response(JSON.stringify(limitedRequestCount === 1
        ? { rt_cd: "1", msg_cd: "EGW00201", msg1: "초당 거래건수를 초과하였습니다." }
        : { rt_cd: "0", output: { ovrs_ord_psbl_amt: "100000" } }));
    },
  });
  assert.equal((await limitedClient.getUsCash({ exchange: "ND", symbol: "AAPL", price: 250 })).usd, 100000);
  assert.equal(limitedRequestCount, 2);

  let transientQueryCount = 0;
  const transientQueryClient = new KisClient({
    appKey: "a", appSecret: "b", accountNo: "12345678", requestIntervalMs: 0,
    fetchImpl: async (url) => {
      if (url.endsWith("/oauth2/tokenP")) return new Response(JSON.stringify({ access_token: "token", expires_in: 86400 }));
      transientQueryCount += 1;
      if (transientQueryCount === 1) throw new Error("temporary timeout");
      return new Response(JSON.stringify({ rt_cd: "0", output1: [], output2: [{ nass_amt: "0" }] }));
    },
  });
  assert.equal((await transientQueryClient.getDomesticBalance()).holdings.length, 0);
  assert.equal(transientQueryCount, 2);

  let gatewayRequests = 0, gatewayAuth = 0;
  let persistentGateway = false;
  let gatewayMessage = "Gateway 라우팅 오류가 발생하였습니다.";
  const gatewayClient = new KisClient({ appKey: "a", appSecret: "b", accountNo: "12345678", requestIntervalMs: 0,
    fetchImpl: async url => {
      if (url.endsWith("tokenP")) { gatewayAuth++; return new Response(JSON.stringify({ access_token: "fake", expires_in: 86400 })); }
      gatewayRequests++;
      // Synthetic code: production routing errors must be recognized by the observed message, not this code.
      return new Response(JSON.stringify(gatewayRequests === 1 || persistentGateway
        ? { rt_cd: "1", msg_cd: "TEST_ROUTING", msg1: gatewayMessage }
        : { rt_cd: "0", output1: [], output2: [] }), { status: 200 });
    } });
  assert.equal((await gatewayClient.getUsBalance()).holdings.length, 0);
  assert.equal(gatewayRequests, 2);
  assert.equal(gatewayAuth, 1); // A routing error is not an expired token.
  persistentGateway = true; gatewayRequests = 0;
  await assert.rejects(gatewayClient.getUsBalance(), e => !e.orderStatusUnknown && /TEST_ROUTING, HTTP 200/.test(e.message));
  assert.equal(gatewayRequests, 2); // One bounded read retry, not an unbounded loop.
  for (const submit of [
    () => gatewayClient.placeUsLimitOrder({ side: "SELL", exchange: "ND", symbol: "TEST", quantity: 1, price: 100 }),
    () => gatewayClient.cancelUsOrder({ orderNo: "123", exchange: "ND", symbol: "TEST", quantity: 1 }),
  ]) {
    gatewayRequests = 0;
    await assert.rejects(submit(), e => e.orderStatusUnknown === true);
    assert.equal(gatewayRequests, 1); // Never replay an order or cancellation after a gateway response.
  }
  gatewayMessage = "모의투자 장종료 입니다."; gatewayRequests = 0;
  await assert.rejects(gatewayClient.getUsBalance(), /모의투자 장종료/);
  assert.equal(gatewayRequests, 1); // Unrelated business errors are not transient.
  assert.equal(gatewayAuth, 1);

  let uncertainOrderCount = 0;
  const uncertainOrderClient = new KisClient({
    appKey: "a", appSecret: "b", accountNo: "12345678", requestIntervalMs: 0,
    fetchImpl: async (url) => {
      if (url.endsWith("/oauth2/tokenP")) return new Response(JSON.stringify({ access_token: "token", expires_in: 86400 }));
      uncertainOrderCount += 1;
      throw new Error("response timeout");
    },
  });
  await assert.rejects(
    () => uncertainOrderClient.placeDomesticMarketOrder({ side: "BUY", symbol: "005930", quantity: 1 }),
    (error) => error.orderStatusUnknown === true && /자동 재전송하지 않습니다/.test(error.message),
  );
  assert.equal(uncertainOrderCount, 1);

  for (const malformed of ["", "{}", "null", "<html>gateway</html>"]) {
    let queries = 0;
    const malformedClient = new KisClient({ appKey: "a", appSecret: "b", accountNo: "12345678", requestIntervalMs: 0,
      fetchImpl: async url => {
        if (url.endsWith("tokenP")) return new Response(JSON.stringify({ access_token: "fake", expires_in: 86400 }));
        queries++;
        return new Response(queries === 1 ? malformed : JSON.stringify({ rt_cd: "0", output1: [], output2: [] }));
      } });
    assert.equal((await malformedClient.getUsBalance()).holdings.length, 0);
    assert.equal(queries, 2);
    queries = 0;
    await assert.rejects(malformedClient.placeUsLimitOrder({ side: "BUY", exchange: "ND", symbol: "TEST", quantity: 1, price: 100 }), e => e.orderStatusUnknown === true);
    assert.equal(queries, 1); // A malformed acknowledgement must never trigger another order.
  }
  let emptyResponses = 0;
  const emptyClient = new KisClient({ appKey: "a", appSecret: "b", accountNo: "12345678", requestIntervalMs: 0,
    fetchImpl: async url => {
      if (url.endsWith("tokenP")) return new Response(JSON.stringify({ access_token: "fake", expires_in: 86400 }));
      emptyResponses++; return new Response("{}");
    } });
  await assert.rejects(emptyClient.getUsBalance(), /처리 결과\(rt_cd\)가 없습니다/);
  assert.equal(emptyResponses, 2);

  const tokenDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "kis-token-cache-"));
  try {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
      let attempts = 0;
      let fail = true;
      const options = { appKey: "retry-app", appSecret: "retry-secret", accountNo: "12345678", requestIntervalMs: 0,
        tokenCacheFile: path.join(tokenDirectory, "cooldown.json"), fetchImpl: async url => {
          assert(url.endsWith("tokenP")); // All requests stop before the account/order endpoint while auth is unavailable.
          attempts++;
          return new Response(JSON.stringify(fail ? { error_description: "유효하지 않은 AppKey입니다." } : { access_token: "recovered", expires_in: 86400 }), { status: fail ? 403 : 200 });
        } };
      const limited = new KisClient(options);
      const pending = await Promise.allSettled([limited.accessToken(), limited.accessToken(), limited.getUsBalance()]);
      assert(pending.every(result => result.status === "rejected" && result.reason.accountVerificationFailed === true));
      assert.equal(attempts, 1);
      await assert.rejects(limited.placeUsLimitOrder({ side: "BUY", exchange: "ND", symbol: "TEST", quantity: 1, price: 100 }), e => e.accountVerificationFailed && !e.orderStatusUnknown);
      const restarted = new KisClient(options);
      now += 60_999;
      await assert.rejects(restarted.accessToken(), e => e.retryAfterMs === 1);
      assert.equal(attempts, 1);
      now++; fail = false;
      assert.deepEqual(await Promise.all([restarted.accessToken(), restarted.accessToken()]), ["recovered", "recovered"]);
      assert.equal(attempts, 2);
      assert.equal(await new KisClient(options).accessToken(), "recovered");
      assert.equal(attempts, 2);
      assert.equal(fs.statSync(options.tokenCacheFile).mode & 0o777, 0o600);
    } finally { Date.now = realNow; }
    const tokenCacheFile = path.join(tokenDirectory, "token.json");
    let cachedAuthCount = 0;
    const cachedFetch = async () => {
      cachedAuthCount += 1;
      return new Response(JSON.stringify({ access_token: "cached-token", expires_in: 86400 }));
    };
    await new KisClient({ appKey: "cached-app", appSecret: "cached-secret", accountNo: "12345678", fetchImpl: cachedFetch, tokenCacheFile }).accessToken();
    assert.equal(await new KisClient({ appKey: "cached-app", appSecret: "cached-secret", accountNo: "12345678", fetchImpl: cachedFetch, tokenCacheFile }).accessToken(), "cached-token");
    assert.equal(cachedAuthCount, 1);

    const brokenTokenCacheFile = path.join(tokenDirectory, "broken-token.json");
    fs.writeFileSync(brokenTokenCacheFile, "{broken");
    assert.equal(await new KisClient({ appKey: "broken-app", appSecret: "broken-secret", accountNo: "12345678", fetchImpl: cachedFetch, tokenCacheFile: brokenTokenCacheFile }).accessToken(), "cached-token");

    let mockDelayCalls = 0;
    const mockDelayClient = new KisClient({
      appKey: "delay-app", appSecret: "delay-secret", accountNo: "12345678", environment: "mock", requestIntervalMs: 0,
      fetchImpl: async (url) => {
        if (url.endsWith("tokenP")) return new Response(JSON.stringify({ access_token: "token", expires_in: 86400 }));
        mockDelayCalls += 1;
        return new Response(JSON.stringify(mockDelayCalls === 1
          ? { rt_cd: "1", msg_cd: "90020000", msg1: "모의투자 서비스가 지연되고 있습니다. 잠시후 재시도 바랍니다." }
          : { rt_cd: "0", output1: [], output2: [] }));
      },
    });
    const recovered = await mockDelayClient.request("/uapi/overseas-stock/v1/trading/inquire-present-balance", { trId: "VTRP6504R" });
    assert.equal(recovered.rt_cd, "0");
    assert.equal(mockDelayCalls, 2);
  } finally {
    fs.rmSync(tokenDirectory, { recursive: true, force: true });
  }
  console.log("kis-client test OK");
})().catch((error) => { console.error(error); process.exitCode = 1; });
