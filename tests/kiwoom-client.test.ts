"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { KiwoomClient, LIVE_BASE_URL, MOCK_BASE_URL, kiwoomCredentials } = require("../src/brokers/kiwoom-client");

assert.deepEqual(kiwoomCredentials("mock", "domestic", {
  KIWOOM_MOCK_DOMESTIC_APP_KEY: "mock-domestic", KIWOOM_MOCK_DOMESTIC_SECRET_KEY: "mock-domestic-secret",
}), { appKey: "mock-domestic", secretKey: "mock-domestic-secret" });
assert.deepEqual(kiwoomCredentials("live", "overseas", {
  KIWOOM_LIVE_APP_KEY: "live", KIWOOM_LIVE_SECRET_KEY: "live-secret",
}), { appKey: "live", secretKey: "live-secret" });
assert.deepEqual(kiwoomCredentials("mock", "overseas", {
  KIWOOM_OVERSEAS_APP_KEY: "legacy", KIWOOM_OVERSEAS_SECRET_KEY: "legacy-secret",
}), { appKey: "legacy", secretKey: "legacy-secret" });

const calls = [];
async function fakeFetch(url, options) {
  calls.push({ url, options });
  if (url.endsWith("/oauth2/token")) {
    return new Response(JSON.stringify({
      expires_dt: "20991231235959",
      token_type: "bearer",
      token: "test-access-token",
      return_code: 0,
      return_msg: "정상적으로 처리되었습니다",
    }));
  }
  if (options.headers["api-id"] === "kt00018") {
    return new Response(JSON.stringify({
      prsm_dpst_aset_amt: "+000000500000000",
      tot_evlt_amt: "000000000000000",
      tot_evlt_pl: "000000000000000",
      acnt_evlt_remn_indv_tot: [{
        stk_cd: "A005930", stk_nm: "삼성전자", rmnd_qty: "3", trde_able_qty: "3",
        cur_prc: "100000", evlt_amt: "300000", poss_rt: "0.06", pur_pric: "90000",
        pur_amt: "270000", evltv_prft: "30000", prft_rt: "11.11",
      }],
      return_code: 0,
      return_msg: "",
    }));
  }
  if (options.headers["api-id"] === "kt00001") {
    return new Response(JSON.stringify({
      entr: "000000500000000", ord_alow_amt: "000000400000000", return_code: 0, return_msg: "",
    }));
  }
  if (options.headers["api-id"] === "ka10001") {
    return new Response(JSON.stringify({
      stk_cd: "005930", stk_nm: "삼성전자", cur_prc: "+100000", open_pric: "+99000",
      high_pric: "+101000", low_pric: "+98000", flu_rt: "+1.01", trde_qty: "123456",
      return_code: 0, return_msg: "",
    }));
  }
  if (options.headers["api-id"] === "ka20001") {
    const { mrkt_tp } = JSON.parse(options.body);
    return new Response(JSON.stringify(mrkt_tp === "0" ? {
      cur_prc: "-6869.83", pred_pre: "-108.11", flu_rt: "-1.55", trde_prica: "29644769",
      return_code: 0, return_msg: "",
    } : {
      cur_prc: "+1354.72", pred_pre: "+12.34", flu_rt: "+0.92", trde_prica: "10456789",
      return_code: 0, return_msg: "",
    }));
  }
  if (options.headers["api-id"] === "ka10051") {
    const { mrkt_tp } = JSON.parse(options.body);
    return new Response(JSON.stringify({
      inds_netprps: [mrkt_tp === "0" ? {
        inds_nm: "종합(KOSPI)", ind_netprps: "+11890", frgnr_netprps: "+515", orgn_netprps: "-11875",
      } : {
        inds_nm: "종합(KOSDAQ)", ind_netprps: "-1420", frgnr_netprps: "+830", orgn_netprps: "+610",
      }],
      return_code: 0, return_msg: "",
    }));
  }
  if (["kt10000", "kt10001"].includes(options.headers["api-id"])) {
    return new Response(JSON.stringify({ ord_no: "00024", return_code: 0, return_msg: "주문 접수" }));
  }
  if (options.headers["api-id"] === "ka10076") {
    return new Response(JSON.stringify({
      cntr: [{
        ord_no: "00024", orig_ord_no: "00000", stk_cd: "005930", io_tp_nm: "+매수",
        ord_qty: "1", cntr_qty: "1", oso_qty: "0", cntr_pric: "100000", ord_stt: "체결",
      }],
      return_code: 0,
      return_msg: "",
    }));
  }
  if (options.headers["api-id"] === "ust21070") {
    return new Response(JSON.stringify({
      crnc_code: "USD",
      tot_evlt_amt: "0.0000",
      tot_pl_amt: "0.0000",
      result_list: [{
        stk_cd: "AAPL", frgn_stk_nm: "Apple", stex_nm: "NASDAQ", poss_qty: "2", sell_alowq: "2",
        now_pric: "250.0000", evlt_amt: "500.0000", frgn_stk_book_uv: "200.0000",
        frgn_stk_book_amt: "400.0000", pl_amt: "100.0000", pl_rt: "25.00",
      }],
      return_code: 0,
      return_msg: "",
    }));
  }
  if (options.headers["api-id"] === "ust21160") {
    return new Response(JSON.stringify({
      won_entr: "000000000000000",
      d0_usd_fx_entr: "100000.000",
      usd_exch_rate: "1,507.70",
      return_code: 0,
      return_msg: "",
    }));
  }
  if (options.headers["api-id"] === "usa20100") {
    return new Response(JSON.stringify({
      stex_tp: "NY", stk_cd: "DELL", stk_nm: "Dell Technologies", cur_prc: "459.1200",
      base_close_pric: "468.1700", open_pric: "462.0000", high_pric: "465.0000", low_pric: "455.5000",
      flu_rt: "-1.93", acc_trde_qty: "123456", return_code: 0, return_msg: "",
    }));
  }
  if (["ust20000", "ust20001"].includes(options.headers["api-id"])) {
    return new Response(JSON.stringify({ ord_no: "000000282", return_code: 0, return_msg: "주문 접수" }));
  }
  if (options.headers["api-id"] === "ust20003") {
    return new Response(JSON.stringify({ ord_no: "000000285", cncl_ord_qty: "1", return_code: 0, return_msg: "취소 접수" }));
  }
  if (options.headers["api-id"] === "ust21510") {
    return new Response(JSON.stringify({
      result_list: [{
        ord_no: "000000282",
        orig_ord_no: "000000000",
        stk_cd: "AAPL",
        slby_tp: "2",
        ord_qty: "000000000001",
        cntr_qty: "000000000001",
        ord_remnq: "000000000000",
        cntr_uv: "250.0000",
        ord_stat: "체결",
      }],
      return_code: 0,
      return_msg: "",
    }));
  }
  return new Response(JSON.stringify({ acctNo: "1234567890", return_code: 0, return_msg: "" }));
}

(async () => {
  assert.throws(() => new KiwoomClient(), /App Key/);
  const liveCalls = [];
  const liveClient = new KiwoomClient({
    appKey: "live-key", secretKey: "live-secret", environment: "live",
    fetchImpl: async (url, options) => {
      liveCalls.push({ url, options });
      return url.endsWith("/oauth2/token")
        ? new Response(JSON.stringify({ expires_dt: "20991231235959", token: "live-token", return_code: 0 }))
        : new Response(JSON.stringify({ acctNo: "1234567890", return_code: 0 }));
    },
  });
  await liveClient.getDomesticAccountNumber();
  assert.equal(liveCalls[0].url, `${LIVE_BASE_URL}/oauth2/token`);
  assert.equal(liveCalls[1].url, `${LIVE_BASE_URL}/api/dostk/acnt`);

  const client = new KiwoomClient({ appKey: "app-key", secretKey: "secret-key", fetchImpl: fakeFetch });
  assert.equal(await client.getDomesticAccountNumber(), "1234567890");
  assert.deepEqual(await client.getDomesticBalance(), {
    estimatedAssets: 500000000,
    totalEvaluation: 0,
    totalProfitLoss: 0,
    holdings: [{
      code: "A005930", name: "삼성전자", quantity: 3, tradableQuantity: 3,
      currentPrice: 100000, evaluationAmount: 300000, positionRatio: 0.06,
      purchasePrice: 90000, purchaseAmount: 270000, profitLoss: 30000, profitRate: 11.11,
    }],
  });
  assert.deepEqual(await client.getDomesticCash(), { deposit: 500000000, orderableAmount: 400000000 });
  assert.deepEqual(await client.getDomesticQuote({ symbol: "005930" }), {
    symbol: "005930", name: "삼성전자", currentPrice: 100000,
    dayOpen: 99000, dayHigh: 101000, dayLow: 98000, changeRate: 1.01, volume: 123456,
  });
  assert.deepEqual(await client.placeDomesticMarketOrder({ side: "BUY", symbol: "005930", quantity: 1 }), {
    status: "ACCEPTED", orderNo: "00024", side: "BUY", symbol: "005930", orderQuantity: 1,
  });
  assert.deepEqual(await client.placeDomesticMarketOrder({ side: "SELL", symbol: "005930", quantity: 1 }), {
    status: "ACCEPTED", orderNo: "00024", side: "SELL", symbol: "005930", orderQuantity: 1,
  });
  assert.deepEqual(await client.getDomesticOrderExecutions({ symbol: "005930" }), [{
    orderNo: "00024", originalOrderNo: "00000", symbol: "005930", side: "BUY",
    date: new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()).replaceAll("-", ""),
    status: "FILLED", rawStatus: "체결", orderQuantity: 1, filledQuantity: 1,
    remainingQuantity: 0, fillPrice: 100000,
  }]);
  assert.deepEqual(await client.getUsBalance(), {
    currency: "USD",
    totalEvaluation: 0,
    totalProfitLoss: 0,
    holdings: [{
      code: "AAPL", name: "Apple", exchange: "NASDAQ", quantity: 2, tradableQuantity: 2,
      currentPrice: 250, evaluationAmount: 500,
      purchasePrice: 200, purchaseAmount: 400, profitLoss: 100, profitRate: 25,
    }],
  });
  assert.deepEqual(await client.getUsCash(), { usd: 100000, krw: 0, usdExchangeRate: 1507.7 });
  assert.deepEqual(await client.getUsQuote({ exchange: "NY", symbol: "DELL" }), {
    exchange: "NY", symbol: "DELL", name: "Dell Technologies", currentPrice: 459.12,
    previousClose: 468.17, dayOpen: 462, dayHigh: 465, dayLow: 455.5,
    changeRate: -1.93, volume: 123456,
  });
  await assert.rejects(() => client.placeUsLimitOrder({ side: "BUY", exchange: "XX", symbol: "AAPL", quantity: 1, price: 250 }), /거래소/);
  assert.deepEqual(await client.placeUsLimitOrder({ side: "BUY", exchange: "ND", symbol: "AAPL", quantity: 1, price: 0.5 }), {
    status: "ACCEPTED", orderNo: "000000282", side: "BUY", symbol: "AAPL",
  });
  assert.deepEqual(await client.placeUsLimitOrder({ side: "SELL", exchange: "ND", symbol: "AAPL", quantity: 1, price: 260 }), {
    status: "ACCEPTED", orderNo: "000000282", side: "SELL", symbol: "AAPL",
  });
  assert.deepEqual(await client.getUsOrderExecutions({ symbol: "AAPL" }), [{
    orderNo: "000000282",
    originalOrderNo: "000000000",
    symbol: "AAPL",
    side: "BUY",
    status: "FILLED",
    rawStatus: "체결",
    orderQuantity: 1,
    filledQuantity: 1,
    remainingQuantity: 0,
    fillPrice: 250,
  }]);
  assert.deepEqual(await client.cancelUsOrder({ orderNo: "000000282", exchange: "ND", symbol: "AAPL" }), {
    status: "CANCEL_REQUESTED", orderNo: "000000282", cancellationOrderNo: "000000285", symbol: "AAPL",
  });
  assert.deepEqual(await client.getDomesticMarketClose({ date: "20260818" }), {
    date: "20260818",
    markets: [{
      name: "KOSPI", index: 6869.83, change: -108.11, changeRate: -1.55,
      turnoverMillionKrw: 29644769, individualNetBuyBillionKrw: 11890,
      foreignNetBuyBillionKrw: 515, institutionNetBuyBillionKrw: -11875,
    }, {
      name: "KOSDAQ", index: 1354.72, change: 12.34, changeRate: 0.92,
      turnoverMillionKrw: 10456789, individualNetBuyBillionKrw: -1420,
      foreignNetBuyBillionKrw: 830, institutionNetBuyBillionKrw: 610,
    }],
  });
  assert.equal(calls.length, 19);
  assert.equal(calls[0].url, `${MOCK_BASE_URL}/oauth2/token`);
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    grant_type: "client_credentials",
    appkey: "app-key",
    secretkey: "secret-key",
  });
  assert.equal(calls[1].url, `${MOCK_BASE_URL}/api/dostk/acnt`);
  assert.equal(calls[1].options.headers["api-id"], "ka00001");
  assert.equal(calls[1].options.headers.authorization, "Bearer test-access-token");
  assert.equal(calls[2].options.headers["api-id"], "kt00018");
  assert.deepEqual(JSON.parse(calls[2].options.body), { qry_tp: "1", dmst_stex_tp: "KRX" });
  assert.equal(calls[3].options.headers["api-id"], "kt00001");
  assert.deepEqual(JSON.parse(calls[3].options.body), { qry_tp: "2" });
  assert.equal(calls[4].options.headers["api-id"], "ka10001");
  assert.deepEqual(JSON.parse(calls[4].options.body), { stk_cd: "005930" });
  assert.equal(calls[5].options.headers["api-id"], "kt10000");
  assert.deepEqual(JSON.parse(calls[5].options.body), { dmst_stex_tp: "KRX", stk_cd: "005930", ord_qty: "1", ord_uv: "", trde_tp: "3", cond_uv: "" });
  assert.equal(calls[6].options.headers["api-id"], "kt10001");
  assert.equal(calls[7].options.headers["api-id"], "ka10076");
  assert.deepEqual(JSON.parse(calls[7].options.body), { stk_cd: "005930", qry_tp: "1", sell_tp: "0", ord_no: "", stex_tp: "1" });
  assert.equal(calls[8].options.headers["api-id"], "ust21070");
  assert.deepEqual(JSON.parse(calls[8].options.body), { stex_tp: "", stk_cd: "" });
  assert.equal(calls[9].options.headers["api-id"], "ust21160");
  assert.equal(calls[10].options.headers["api-id"], "usa20100");
  assert.deepEqual(JSON.parse(calls[10].options.body), { stex_tp: "NY", stk_cd: "DELL" });
  assert.equal(calls[11].options.headers["api-id"], "ust20000");
  assert.deepEqual(JSON.parse(calls[11].options.body), { stex_tp: "ND", stk_cd: "AAPL", ord_qty: "1", ord_uv: "0.5000", trde_tp: "00" });
  assert.equal(calls[12].options.headers["api-id"], "ust20001");
  assert.deepEqual(JSON.parse(calls[12].options.body), { stex_tp: "ND", stk_cd: "AAPL", ord_qty: "1", ord_uv: "260.00", trde_tp: "00", stop_pric: "" });
  assert.equal(calls[13].options.headers["api-id"], "ust21510");
  assert.equal(calls[14].options.headers["api-id"], "ust20003");
  assert.deepEqual(JSON.parse(calls[14].options.body), { orig_ord_no: "000000282", stex_tp: "ND", stk_cd: "AAPL" });
  assert.equal(calls[15].options.headers["api-id"], "ka20001");
  assert.deepEqual(JSON.parse(calls[15].options.body), { mrkt_tp: "0", inds_cd: "001" });
  assert.equal(calls[16].options.headers["api-id"], "ka10051");
  assert.equal(calls[17].options.headers["api-id"], "ka20001");
  assert.deepEqual(JSON.parse(calls[17].options.body), { mrkt_tp: "1", inds_cd: "101" });
  assert.equal(calls[18].options.headers["api-id"], "ka10051");
  const sessionBodies = [];
  const sessionClient = new KiwoomClient({
    appKey: "app-key", secretKey: "secret-key",
    fetchImpl: async (url, options) => {
      if (url.endsWith("/oauth2/token")) return new Response(JSON.stringify({ token: "token", expires_dt: "20991231235959", return_code: 0 }));
      sessionBodies.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ ord_no: "1", return_code: 0 }));
    },
  });
  await sessionClient.placeDomesticMarketOrder({ side: "SELL", symbol: "005930", quantity: 1, session: "PRE" });
  await sessionClient.placeDomesticMarketOrder({ side: "BUY", symbol: "005930", quantity: 1, price: 81000, session: "AFTER_SINGLE" });
  await sessionClient.placeDomesticMarketOrder({ side: "BUY", symbol: "005930", quantity: 1, session: "REGULAR", orderStyle: "PROTECTED" });
  await sessionClient.placeDomesticMarketOrder({ side: "SELL", symbol: "005930", quantity: 1, session: "REGULAR", orderStyle: "PROTECTED" });
  assert.deepEqual(sessionBodies.map((body) => [body.trde_tp, body.ord_uv]), [["61", ""], ["62", "81000"], ["16", ""], ["16", ""]]);

  let authCount = 0;
  let accountCount = 0;
  const refreshedHeaders = [];
  const refreshClient = new KiwoomClient({
    appKey: "app-key", secretKey: "secret-key",
    fetchImpl: async (url, options) => {
      if (url.endsWith("/oauth2/token")) {
        authCount += 1;
        return new Response(JSON.stringify({ token: `token-${authCount}`, expires_dt: "20991231235959", return_code: 0 }));
      }
      accountCount += 1;
      refreshedHeaders.push(options.headers.authorization);
      return new Response(JSON.stringify(accountCount === 1
        ? { return_code: 3, return_msg: "인증에 실패했습니다[8005:Token이 유효하지 않습니다]" }
        : { acctNo: "1234567890", return_code: 0 }));
    },
  });
  assert.equal(await refreshClient.getDomesticAccountNumber(), "1234567890");
  assert.equal(authCount, 2);
  assert.deepEqual(refreshedHeaders, ["Bearer token-1", "Bearer token-2"]);

  let rateLimitedCount = 0;
  const rateLimitedClient = new KiwoomClient({
    appKey: "app-key", secretKey: "secret-key",
    fetchImpl: async (url) => {
      if (url.endsWith("/oauth2/token")) {
        return new Response(JSON.stringify({ token: "token", expires_dt: "20991231235959", return_code: 0 }));
      }
      rateLimitedCount += 1;
      return new Response(JSON.stringify(rateLimitedCount === 1
        ? { return_code: 3, return_msg: "요청 실패[1700:허용된 API 요청 개수를 초과하였습니다]" }
        : { crnc_code: "USD", tot_evlt_amt: "0", tot_pl_amt: "0", result_list: [], return_code: 0 }));
    },
  });
  assert.deepEqual(await rateLimitedClient.getUsBalance(), {
    currency: "USD", totalEvaluation: 0, totalProfitLoss: 0, holdings: [],
  });
  assert.equal(rateLimitedCount, 2);

  let transientQueryCount = 0;
  const transientQueryClient = new KiwoomClient({
    appKey: "app-key", secretKey: "secret-key",
    fetchImpl: async (url) => {
      if (url.endsWith("/oauth2/token")) return new Response(JSON.stringify({ token: "token", expires_dt: "20991231235959", return_code: 0 }));
      transientQueryCount += 1;
      if (transientQueryCount === 1) throw new Error("temporary timeout");
      return new Response(JSON.stringify({ acctNo: "1234567890", return_code: 0 }));
    },
  });
  assert.equal(await transientQueryClient.getDomesticAccountNumber(), "1234567890");
  assert.equal(transientQueryCount, 2);
  for (const delayMessage of ["[2000](RC9002:모의투자 서비스가 지연되고 있습니다. 잠시후 재시도 바랍니다.)", "[2000](1:timeout)", "[2000](1:Timeover response)"]) {
    let queryCalls = 0;
    const delayed = new KiwoomClient({ appKey: "test", secretKey: "test", fetchImpl: async url => {
      if (url.endsWith("/oauth2/token")) return new Response(JSON.stringify({ token: "test", expires_dt: "20991231235959", return_code: 0 }));
      queryCalls++;
      return new Response(JSON.stringify(queryCalls === 1 ? { return_code: 20, return_msg: delayMessage } : { acctNo: "1234567890", return_code: 0 }));
    } });
    assert.equal(await delayed.getDomesticAccountNumber(), "1234567890");
    assert.equal(queryCalls, 2, "Explicit read delay should recover without failing the caller");
    let orderCalls = 0;
    const delayedOrder = new KiwoomClient({ appKey: "test", secretKey: "test", fetchImpl: async () => {
      orderCalls++; return new Response(JSON.stringify({ return_code: 20, return_msg: delayMessage }));
    } });
    await assert.rejects(delayedOrder.post("/api/us/ordr", { apiId: "ust20000", retryTransient: false }), e => e.orderStatusUnknown === true);
    assert.equal(orderCalls, 1, "Delayed order is never blindly resent");
  }
  let persistentCalls = 0;
  const persistentDelay = new KiwoomClient({ appKey: "test", secretKey: "test", fetchImpl: async () => {
    persistentCalls++; return new Response(JSON.stringify({ return_code: 20, return_msg: "[2000](1:timeout)" }));
  } });
  await assert.rejects(persistentDelay.post("/api/us/acnt", { apiId: "ust21070" }), e => e.brokerUnavailable === true);
  assert.equal(persistentCalls, 3, "Bound retries rather than blocking the protection queue indefinitely");
  let maintenanceCalls = 0;
  const maintenance = new KiwoomClient({ appKey: "test", secretKey: "test", fetchImpl: async () => {
    maintenanceCalls++;
    return new Response('<html><h1>시스템 작업 알림</h1>전체 서비스 중단 <script>private data</script></html>', { status: 200 });
  } });
  await assert.rejects(maintenance.post("/api/dostk/acnt", { apiId: "kt00018" }), error => error.brokerMaintenance === true && /시스템 점검/.test(error.message) && !error.message.includes("private"));
  assert.equal(maintenanceCalls, 1);
  await assert.rejects(maintenance.post("/api/dostk/ordr", { apiId: "kt10000", retryTransient: false }), error => error.orderStatusUnknown === true);
  assert.equal(maintenanceCalls, 2); // Maintenance HTML never licenses an order resend.

  let uncertainOrderCount = 0;
  const uncertainOrderClient = new KiwoomClient({
    appKey: "app-key", secretKey: "secret-key",
    fetchImpl: async (url) => {
      if (url.endsWith("/oauth2/token")) return new Response(JSON.stringify({ token: "token", expires_dt: "20991231235959", return_code: 0 }));
      uncertainOrderCount += 1;
      throw new Error("response timeout");
    },
  });
  await assert.rejects(
    () => uncertainOrderClient.placeDomesticMarketOrder({ side: "BUY", symbol: "005930", quantity: 1 }),
    (error) => error.orderStatusUnknown === true && /자동 재전송하지 않습니다/.test(error.message),
  );
  assert.equal(uncertainOrderCount, 1);
  const actualTimeout = AbortSignal.timeout;
  const timeouts = [];
  try {
    AbortSignal.timeout = ms => { timeouts.push(ms); return actualTimeout(ms); };
    const mock = new KiwoomClient({ appKey: "test", secretKey: "test", environment: "mock", timeoutMs: 10000,
      fetchImpl: async () => new Response(JSON.stringify({ return_code: 0 })) });
    await mock.post("/api/us/acnt", { apiId: "ust21510" });
    await mock.post("/api/us/ordr", { apiId: "ust20001", retryTransient: false });
    const live = new KiwoomClient({ appKey: "test", secretKey: "test", environment: "live", timeoutMs: 5000,
      fetchImpl: async () => new Response(JSON.stringify({ return_code: 0 })) });
    await live.post("/api/us/ordr", { apiId: "ust20001", retryTransient: false });
    assert.deepEqual(timeouts, [10000, 30000, 5000], "only mock write ACK deadline changes; quote/live deadlines stay intact");
  } finally { AbortSignal.timeout = actualTimeout; }

  let expiringAuthCount = 0;
  const expiringClient = new KiwoomClient({
    appKey: "app-key", secretKey: "secret-key",
    fetchImpl: async () => {
      expiringAuthCount += 1;
      return new Response(JSON.stringify({
        token: `expiring-token-${expiringAuthCount}`,
        expires_dt: expiringAuthCount === 1 ? "20000101000000" : "20991231235959",
        return_code: 0,
      }));
    },
  });
  assert.equal((await expiringClient.getAccessToken()), "expiring-token-1");
  assert.equal((await expiringClient.getAccessToken()), "expiring-token-2");

  const tokenDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "kiwoom-token-cache-"));
  try {
    const tokenCacheFile = path.join(tokenDirectory, "token.json");
    let cachedAuthCount = 0;
    const cachedFetch = async () => {
      cachedAuthCount += 1;
      return new Response(JSON.stringify({ token: "cached-token", expires_dt: "20991231235959", return_code: 0 }));
    };
    await new KiwoomClient({ appKey: "cached-app", secretKey: "cached-secret", fetchImpl: cachedFetch, tokenCacheFile }).getAccessToken();
    assert.equal(await new KiwoomClient({ appKey: "cached-app", secretKey: "cached-secret", fetchImpl: cachedFetch, tokenCacheFile }).getAccessToken(), "cached-token");
    assert.equal(cachedAuthCount, 1);

    const brokenTokenCacheFile = path.join(tokenDirectory, "broken-token.json");
    fs.writeFileSync(brokenTokenCacheFile, "{broken");
    assert.equal(await new KiwoomClient({ appKey: "broken-app", secretKey: "broken-secret", fetchImpl: cachedFetch, tokenCacheFile: brokenTokenCacheFile }).getAccessToken(), "cached-token");

    const sharedTokenCacheFile = path.join(tokenDirectory, "shared-token.json");
    fs.writeFileSync(sharedTokenCacheFile, JSON.stringify({ token: "stale-token", expiresDt: "20991231235959" }));
    let sharedAuthCount = 0;
    const sharedFetch = async (url, options) => {
      if (url.endsWith("/oauth2/token")) {
        sharedAuthCount += 1;
        return new Response(JSON.stringify({ token: "fresh-token", expires_dt: "20991231235959", return_code: 0 }));
      }
      return new Response(JSON.stringify(options.headers.authorization === "Bearer fresh-token"
        ? { acctNo: "1234567890", return_code: 0 }
        : { return_code: 8005, return_msg: "Token이 유효하지 않습니다" }));
    };
    const sharedClients = [1, 2].map(() => new KiwoomClient({ appKey: "shared-app", secretKey: "shared-secret", fetchImpl: sharedFetch, tokenCacheFile: sharedTokenCacheFile }));
    assert.deepEqual(await Promise.all(sharedClients.map((client) => client.getDomesticAccountNumber())), ["1234567890", "1234567890"]);
    assert.equal(sharedAuthCount, 1);
  } finally {
    fs.rmSync(tokenDirectory, { recursive: true, force: true });
  }
  const openClient = new KiwoomClient({ appKey: "open-test", secretKey: "fake", fetchImpl: async () => { throw Error("network forbidden"); } });
  let reads = 0;
  openClient.post = async (path, options) => {
    assert.equal(path, "/api/us/acnt");
    assert.equal(options.apiId, "ust21050");
    assert.equal(options.body.ord_dt, "");
    reads++;
    return { result_list: reads === 1 ? [{ ord_no: "7", stk_cd: "TEST", slby_tp: "2", ord_remnq: "3", ord_uv: "20.50" }] : [],
      pagination: { more: reads === 1, next: reads === 1 ? "next" : "" } };
  };
  const open = await openClient.getUsOpenOrders({ exchange: "ND" });
  assert.equal(reads, 2, "consume all outstanding-order pages");
  assert.equal(open[0].remainingQuantity, 3);
  assert.equal(open[0].side, "BUY");
  assert.equal(open[0].limitPrice, 20.5);
  reads = 0;
  const openWithSymbol = await openClient.getUsOpenOrders({ exchange: "ND", symbol: "TEST" });
  assert.equal(openWithSymbol[0].symbol, "TEST");
  await assert.rejects(openClient.getDomesticOrderExecutions({ date: "20000101" }), /過去|과거/);
  assert.equal(reads, 2, "never query today's reused ID for an old domestic order");
  let datedReads = 0;
  openClient.post = async (_path, options) => {
    assert.equal(options.body.ord_dt, "20260901");
    assert.equal(options.body.stk_cd, "TEST");
    datedReads++;
    return { result_list: [{ ord_no: "7", stk_cd: "TEST", slby_tp: "2", ord_remnq: "3" }], pagination: { more: false } };
  };
  const datedOpen = await openClient.getUsOpenOrders({ exchange: "ND", symbol: "TEST", date: "20260901" });
  assert.equal(datedOpen[0].date, "20260901");
  assert.equal(datedOpen[0].remainingQuantity, 3);
  await assert.rejects(openClient.getUsOpenOrders({ date: "invalid" }), /날짜/);
  const emptyBody = { return_code: 20, return_msg: "[2000](SYNTHETIC:해당 계좌의미체결내역이 없습니다.)" };
  for (const variant of ["empty", "different-code", "different-message", "http-error", "partial", "nonempty"]) {
    const emptyClient = new KiwoomClient({ appKey: "test", secretKey: "test", fetchImpl: async url => {
      if (url.endsWith("/oauth2/token")) return new Response(JSON.stringify({ token: "token", expires_dt: "20991231235959", return_code: 0 }));
      return new Response(JSON.stringify({ ...emptyBody,
        ...(variant === "different-code" ? { return_code: 8005 } : {}),
        ...(variant === "different-message" ? { return_msg: "인증 실패" } : {}),
        ...(variant === "nonempty" ? { result_list: [{ ord_no: "test" }] } : {}) }),
        { status: variant === "http-error" ? 403 : 200, headers: { "cont-yn": variant === "partial" ? "Y" : "N" } });
    } });
    if (variant === "empty") {
      assert.deepEqual(await emptyClient.getUsOpenOrders(), []);
      await assert.rejects(emptyClient.post("/api/us/acnt", { apiId: "ust21150", authorization: true }), /실패/);
      await assert.rejects(emptyClient.post("/api/us/acnt", { apiId: "ust21050", authorization: true, continuation: "next" }), /실패/);
    } else await assert.rejects(emptyClient.getUsOpenOrders(), /실패/);
  }
  assert.equal(datedReads, 1, "invalid dates must not fall back to today's query");
  const historyClient = new KiwoomClient({ appKey: "test", secretKey: "test", environment: "live" });
  historyClient.getUsAccountHistory = async () => ["Stop Market", "지정가", "35", "00", "UNKNOWN"].map(type => ({
    ord_no: "1", stk_cd: "TEST", slby_tp_nm: "매도", ord_qty: "3", cntr_qty: "0", ord_remnq: "0", cntr_uv: "0",
    frgn_trde_tp: type, stop_pric: "95", ord_uv: "110", ord_stat_nm: "무효주문" }));
  const historyRows = await historyClient.getUsHistoricalExecutions({ date: "20261001" });
  assert.deepEqual(historyRows.map(r => r.brokerOrderType), ["35", "00", "35", "00", "UNKNOWN"]);
  assert(historyRows.every(r => r.rawStatus === "무효주문" && r.remainingQuantity === 0));
  console.log("kiwoom-client test OK");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
