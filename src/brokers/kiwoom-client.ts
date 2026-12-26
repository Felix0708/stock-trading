"use strict";
const { freshQuoteTime } = require("./quote-time");

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MOCK_BASE_URL = "https://mockapi.kiwoom.com";
const LIVE_BASE_URL = "https://api.kiwoom.com";

function kiwoomCredentials(environment: string, market: "domestic" | "overseas", env: NodeJS.ProcessEnv = process.env) {
  if (!["mock", "live"].includes(environment)) throw new Error("KIWOOM_ENV는 mock 또는 live여야 합니다.");
  const scope = environment.toUpperCase();
  const marketScope = market.toUpperCase();
  const appKey = env[`KIWOOM_${scope}_${marketScope}_APP_KEY`]
    || env[`KIWOOM_${scope}_APP_KEY`] || env[`KIWOOM_${marketScope}_APP_KEY`];
  const secretKey = env[`KIWOOM_${scope}_${marketScope}_SECRET_KEY`]
    || env[`KIWOOM_${scope}_SECRET_KEY`] || env[`KIWOOM_${marketScope}_SECRET_KEY`];
  if (!appKey || !secretKey) throw new Error(`키움 ${environment === "live" ? "실계좌" : "모의투자"} ${market === "domestic" ? "국내" : "해외"} App Key와 App Secret이 필요합니다.`);
  return { appKey, secretKey };
}

function toNumber(value: unknown, field: string) {
  const number = Number(String(value ?? "0").replaceAll(",", ""));
  if (!Number.isFinite(number)) throw new Error(`키움 ${field} 값이 숫자가 아닙니다.`);
  return number;
}

function toOptionalNumber(value: unknown, field: string, absolute = false) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const number = Number(String(value).replaceAll(",", ""));
  // Broker APIs sometimes use a display placeholder in optional P/L fields.
  // Missing optional evidence is safer than failing the whole balance snapshot.
  if (!Number.isFinite(number)) return null;
  return absolute ? Math.abs(number) : number;
}

function toExecutionNumber(value: unknown, field: string) {
  const parsed = toOptionalNumber(value, field);
  if (parsed === null || parsed < 0) throw new Error(`키움 ${field} 증빙 누락·형식 오류`);
  return parsed;
}

function proofNumber(value: unknown) {
  try { return toOptionalNumber(value, "합산 증빙"); }
  catch { return null; } // Optional aggregation proof must not discard valid standalone assets.
}

function tokenExpiry(expiresDt: unknown) {
  const match = String(expiresDt || "").match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  return match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]) - 9, Number(match[5]), Number(match[6])) : 0;
}

function responseErrorCode(data: any) {
  const embedded = String(data?.return_msg || "").match(/\[(\d+):/);
  return embedded ? Number(embedded[1]) : Number(data?.return_code);
}

function uncertainOrderError(message: string) {
  const error: any = new Error(`${message} 주문 처리 여부를 확인할 수 없어 자동 재전송하지 않습니다.`);
  error.orderStatusUnknown = true;
  return error;
}

function transientHttpStatus(status: number) {
  return [408, 425, 429, 500, 502, 503, 504].includes(status);
}

function serviceDelayResponse(data: any) {
  return data?.return_code !== 0
    && /^\[2000\]\((?:RC9002:[\s\S]*|1:(?:timeout|Timeover response))\)$/i.test(String(data?.return_msg || "").trim());
}

class KiwoomClient {
  accountIdentityKey() { return crypto.createHash("sha256").update(`${this.#baseUrl}:${this.#appKey}`).digest("hex"); }
  #appKey: string;
  #secretKey: string;
  #fetch: typeof fetch;
  #baseUrl: string;
  #environmentLabel: string;
  #timeoutMs: number;
  #tokenCacheFile: string;
  #token: string | null = null;
  #expiresDt: string | null = null;

  #useCachedToken(rejectedToken: string | null = "") {
    if (!this.#tokenCacheFile || !fs.existsSync(this.#tokenCacheFile)) return false;
    try {
      const cached = JSON.parse(fs.readFileSync(this.#tokenCacheFile, "utf8"));
      if (typeof cached.token !== "string" || cached.token === rejectedToken || tokenExpiry(cached.expiresDt) <= Date.now() + 60_000) return false;
      this.#token = cached.token;
      this.#expiresDt = cached.expiresDt;
      return true;
    } catch {
      return false;
    }
  }

  async #refreshAccessToken(rejectedToken: string | null = "") {
    if (!this.#tokenCacheFile) {
      await this.authenticate();
      return;
    }
    if (this.#useCachedToken(rejectedToken)) return;
    const lockFile = `${this.#tokenCacheFile}.lock`;
    let lock;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        lock = fs.openSync(lockFile, "wx", 0o600);
        break;
      } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "EEXIST") throw error;
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (this.#useCachedToken(rejectedToken)) return;
      }
    }
    if (lock === undefined) throw new Error("키움 토큰 갱신 잠금 대기 시간이 초과되었습니다.");
    try {
      if (!this.#useCachedToken(rejectedToken)) {
        fs.rmSync(this.#tokenCacheFile, { force: true });
        await this.authenticate();
      }
    } finally {
      fs.closeSync(lock);
      fs.rmSync(lockFile, { force: true });
    }
  }

  constructor({ appKey, secretKey, environment = "mock", fetchImpl = fetch, timeoutMs = environment === "mock" ? 10_000 : 5_000, tokenCacheFile }: any = {}) {
    if (!["mock", "live"].includes(environment)) throw new Error("KIWOOM_ENV는 mock 또는 live여야 합니다.");
    if (!appKey || !secretKey) throw new Error("키움 App Key와 App Secret이 필요합니다.");
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 30000) {
      throw new Error("KIWOOM_TIMEOUT_MS는 1000~30000 범위여야 합니다.");
    }
    this.#appKey = appKey;
    this.#secretKey = secretKey;
    this.#fetch = fetchImpl;
    this.#baseUrl = environment === "live" ? LIVE_BASE_URL : MOCK_BASE_URL;
    this.#environmentLabel = environment === "live" ? "실계좌" : "모의투자";
    this.#timeoutMs = timeoutMs;
    const cacheKey = crypto.createHash("sha256").update(`${this.#baseUrl}:${appKey}`).digest("hex").slice(0, 12);
    this.#tokenCacheFile = tokenCacheFile === undefined && fetchImpl === fetch
      ? path.join(process.cwd(), `.kiwoom-token-${cacheKey}.json`)
      : tokenCacheFile || "";
  }

  async post(path: string, {
    apiId, body = {}, authorization = false, retryAuthorization = true,
    retryRateLimit = true, retryTransient = true, transientAttempt = 0, canSubmit, continuation,
  }: any = {}): Promise<any> {
    const headers: Record<string, string> = { "content-type": "application/json;charset=UTF-8" };
    if (apiId) headers["api-id"] = apiId;
    if (continuation) Object.assign(headers, { "cont-yn": "Y", "next-key": continuation });
    if (authorization) headers.authorization = `Bearer ${await this.getAccessToken()}`;
    if (canSubmit && !canSubmit()) throw Object.assign(new Error("자동매매 OFF · 주문 송신 중지"), { autoTradingPaused: true });

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        // Mock order ACKs can be slower than quotes. Wait longer, never resend an uncertain write.
        signal: AbortSignal.timeout(!retryTransient && this.#baseUrl === MOCK_BASE_URL ? Math.max(this.#timeoutMs, 30_000) : this.#timeoutMs),
      });
    } catch (error) {
      if (retryTransient && transientAttempt < 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return this.post(path, { continuation, canSubmit, apiId, body, authorization, retryAuthorization, retryRateLimit, retryTransient, transientAttempt: transientAttempt + 1 });
      }
      const message = `키움 ${this.#environmentLabel} 통신 실패: ${error instanceof Error ? error.message : String(error)}.`;
      throw retryTransient ? new Error(message) : uncertainOrderError(message);
    }

    let text;
    try { text = await response.text(); } catch (error) {
      throw retryTransient ? error : uncertainOrderError("키움 주문 응답 본문 수신 중 통신이 끊겼습니다.");
    }
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      if (/시스템\s*작업|시스템\s*점검|서비스\s*점검/.test(text.slice(0, 100_000))
        && /중단|이용.*불가|점검\s*중/.test(text.slice(0, 100_000))) {
        const message = `키움 ${this.#environmentLabel} 시스템 점검으로 조회가 중단됐습니다. 공식 점검 안내를 확인하세요.`;
        // An HTML page is not proof that an order was rejected: never resend it.
        throw retryTransient ? Object.assign(new Error(message), { brokerMaintenance: true }) : uncertainOrderError(message);
      }
      if (retryTransient && transientAttempt < 1 && transientHttpStatus(response.status)) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        return this.post(path, { continuation, canSubmit, apiId, body, authorization, retryAuthorization, retryRateLimit, retryTransient, transientAttempt: transientAttempt + 1 });
      }
      const message = `키움 ${this.#environmentLabel} 응답이 JSON이 아닙니다. (HTTP ${response.status}).`;
      throw retryTransient ? new Error(message) : uncertainOrderError(message);
    }
    const errorCode = responseErrorCode(data);
    if (serviceDelayResponse(data)) {
      // HTTP 200 can still be a broker-side timeout. Reads may recover, but an
      // order timeout never proves rejection and must not cause resubmission.
      if (!retryTransient) throw uncertainOrderError(`키움 ${this.#environmentLabel} 서비스 지연.`);
      const readPath = ["/api/us/acnt", "/api/us/stkinfo", "/api/us/mrkcond", "/api/dostk/acnt", "/api/dostk/stkinfo", "/api/dostk/mrkcond"].includes(path)
        || (path === "/api/us/ordr" && apiId === "ust31490");
      if (readPath && transientAttempt < 2) {
        await new Promise(resolve => setTimeout(resolve, 1000 * (transientAttempt + 1)));
        return this.post(path, { continuation, canSubmit, apiId, body, authorization, retryAuthorization, retryRateLimit, retryTransient, transientAttempt: transientAttempt + 1 });
      }
      throw Object.assign(new Error(`키움 ${this.#environmentLabel} 서비스 지연이 재조회 후에도 지속됩니다.`), { brokerUnavailable: true });
    }
    if (authorization && retryAuthorization && errorCode === 8005) {
      const rejectedToken = this.#token;
      this.#token = null;
      this.#expiresDt = null;
      await this.#refreshAccessToken(rejectedToken);
      return this.post(path, { continuation, canSubmit, apiId, body, authorization, retryAuthorization: false, retryRateLimit, retryTransient, transientAttempt });
    }
    if (authorization && retryRateLimit && errorCode === 1700) {
      await new Promise((resolve) => setTimeout(resolve, 1100));
      return this.post(path, { continuation, canSubmit, apiId, body, authorization, retryAuthorization, retryRateLimit: false, retryTransient, transientAttempt });
    }
    if (retryTransient && transientAttempt < 1 && transientHttpStatus(response.status)) {
      await new Promise((resolve) => setTimeout(resolve, response.status === 429 ? 1100 : 500));
      return this.post(path, { continuation, canSubmit, apiId, body, authorization, retryAuthorization, retryRateLimit, retryTransient, transientAttempt: transientAttempt + 1 });
    }
    // Live ust21050 explicitly reports an empty account result as code 20.
    // Only this observed, terminal first-page response means "no open orders";
    // no other broker error, failed HTTP response or partial page is an empty list.
    if (response.status === 200 && path === "/api/us/acnt" && apiId === "ust21050"
      && !continuation && response.headers.get("cont-yn") === "N" && data.return_code === 20
      && /^\[2000\]\([^:]*:해당 계좌의\s*미체결내역이 없습니다\.\)$/.test(String(data.return_msg || ""))
      && (data.result_list === undefined || (Array.isArray(data.result_list) && data.result_list.length === 0))) {
      data = { ...data, return_code: 0, broker_return_code: 20, result_list: [] };
    }
    if (!response.ok || data.return_code !== 0) {
      const message = `키움 ${this.#environmentLabel} 요청 실패: ${data.return_msg || `HTTP ${response.status}`}`;
      throw !retryTransient && transientHttpStatus(response.status) ? uncertainOrderError(`${message}.`) : new Error(message);
    }
    Object.defineProperty(data, "pagination", { value: { more: response.headers.get("cont-yn") === "Y", next: response.headers.get("next-key") || "" } });
    return data;
  }

  async authenticate() {
    const data = await this.post("/oauth2/token", {
      body: {
        grant_type: "client_credentials",
        appkey: this.#appKey,
        secretkey: this.#secretKey,
      },
    });
    if (!data.token || !data.expires_dt) throw new Error("키움 토큰 응답에 필수값이 없습니다.");
    this.#token = data.token;
    this.#expiresDt = data.expires_dt;
    if (this.#tokenCacheFile) {
      const temporary = `${this.#tokenCacheFile}.tmp`;
      fs.writeFileSync(temporary, `${JSON.stringify({ token: this.#token, expiresDt: this.#expiresDt })}\n`, { mode: 0o600 });
      fs.renameSync(temporary, this.#tokenCacheFile);
    }
    return { expiresDt: this.#expiresDt, tokenType: data.token_type || "bearer" };
  }

  async getAccessToken() {
    if (this.#token && tokenExpiry(this.#expiresDt) <= Date.now() + 60_000) {
      this.#token = null;
      this.#expiresDt = null;
    }
    if (!this.#token) await this.#refreshAccessToken();
    return this.#token;
  }

  async getDomesticAccountNumber() {
    const data = await this.post("/api/dostk/acnt", {
      apiId: "ka00001",
      authorization: true,
    });
    if (!data.acctNo) throw new Error("키움 계좌번호 응답이 비어 있습니다.");
    return String(data.acctNo);
  }

  async getDomesticBalance() {
    const data = await this.post("/api/dostk/acnt", {
      apiId: "kt00018",
      authorization: true,
      body: { qry_tp: "1", dmst_stex_tp: "KRX" },
    });
    if(data.pagination?.more || !Array.isArray(data.acnt_evlt_remn_indv_tot)) throw new Error("국내 잔고 전체 조회 미완료");
    const holdings = data.acnt_evlt_remn_indv_tot;
    return {
      estimatedAssets: toNumber(data.prsm_dpst_aset_amt, "추정예탁자산"),
      totalEvaluation: toNumber(data.tot_evlt_amt, "총평가금액"),
      totalProfitLoss: toNumber(data.tot_evlt_pl, "총평가손익"),
      holdings: holdings.map((item: any) => ({
        code: String(item.stk_cd || ""),
        name: String(item.stk_nm || ""),
        quantity: toNumber(item.rmnd_qty, "보유수량"),
        tradableQuantity: toNumber(item.trde_able_qty, "매매가능수량"),
        currentPrice: toNumber(item.cur_prc, "현재가"),
        evaluationAmount: toNumber(item.evlt_amt, "평가금액"),
        positionRatio: toNumber(item.poss_rt, "보유비중"),
        purchasePrice: toOptionalNumber(item.pur_pric, "매입가"),
        purchaseAmount: toOptionalNumber(item.pur_amt, "매입금액"),
        profitLoss: toOptionalNumber(item.evltv_prft, "평가손익"),
        profitRate: toOptionalNumber(item.prft_rt, "수익률"),
      })),
    };
  }

  async getDomesticCash() {
    const data = await this.post("/api/dostk/acnt", {
      apiId: "kt00001",
      authorization: true,
      body: { qry_tp: "2" },
    });
    return {
      deposit: toNumber(data.entr, "국내주식 예수금"),
      orderableAmount: toNumber(data.ord_alow_amt, "국내주식 주문가능금액"),
    };
  }

  async getDomesticEquity({ includeProof = false, selectedCurrencies = false } = {}) {
    const data = await this.post("/api/dostk/acnt", {
      apiId: "kt00018", authorization: true, body: { qry_tp: "1", dmst_stex_tp: "KRX" },
    });
    const equity = toOptionalNumber(data.prsm_dpst_aset_amt, "국내 추정예탁자산");
    const stockValue = toOptionalNumber(data.tot_evlt_amt, "국내 총평가금액");
    if (equity === null || equity < 0 || (stockValue !== null && stockValue < 0) || data.pagination?.more
      || ["tot_loan_amt", "tot_crd_loan_amt", "tot_crd_ls_amt"].some(key => toOptionalNumber(data[key], "국내 대출금") !== 0)) {
      throw new Error("키움 국내 자산·대출·조회 완전성 미확인");
    }
    const cashData = await this.post("/api/dostk/acnt", {
      apiId: "kt00001", authorization: true, body: { qry_tp: "3" },
    });
    const projectedCash = toOptionalNumber(cashData.d2_entra, "D+2 추정예수금");
    // Preserve the broker's total; never call its unexplained residual cash.
    const cash = projectedCash !== null && stockValue !== null && Math.abs(projectedCash + stockValue - equity) <= 2
      ? projectedCash : null;
    return { currency: "KRW", equity, cash, stockValue, scope: "domestic",
      source: "KIWOOM:kt00018:prsm_dpst_aset_amt+kt00001:d2_entra",
      ...(includeProof ? { equityProof: { observedAt: new Date().toISOString(), d0Cash: proofNumber(cashData.entr),
        clear: !cashData.pagination?.more && proofNumber(cashData.entr) !== null
          && ["fc_stk_krw_repl_set_amt", "ch_uncla_tot", "etc_loan_tot", "loan_sum", "ls_sum"].every(key => proofNumber(cashData[key]) === 0)
          && Array.isArray(cashData.stk_entr_prst) && cashData.stk_entr_prst.every((row: any) => row && proofNumber(row.fc_uncla) === 0
            && (selectedCurrencies || row.crnc_cd === "USD" || ["fx_entr", "d4_fx_entr"].every(key => proofNumber(row[key]) === 0))) } } : {}) };
  }

  async getDomesticQuote({ symbol }: any = {}) {
    symbol = String(symbol || "");
    if (!/^\d{6}$/.test(symbol)) throw new Error("국내주식 종목코드는 6자리 숫자여야 합니다.");
    const data = await this.post("/api/dostk/stkinfo", {
      apiId: "ka10001",
      authorization: true,
      body: { stk_cd: symbol },
    });
    return {
      symbol: String(data.stk_cd || symbol).replace(/^A/, ""),
      name: String(data.stk_nm || ""),
      currentPrice: Math.abs(toNumber(data.cur_prc, "국내주식 현재가")),
      dayOpen: toOptionalNumber(data.open_pric, "국내주식 시가", true),
      dayHigh: toOptionalNumber(data.high_pric, "국내주식 고가", true),
      dayLow: toOptionalNumber(data.low_pric, "국내주식 저가", true),
      changeRate: toOptionalNumber(data.flu_rt, "국내주식 등락률"),
      volume: toOptionalNumber(data.trde_qty, "국내주식 거래량"),
    };
  }

  async getDomesticMarketClose({ date }: any = {}) {
    date = String(date || "");
    if (!/^\d{8}$/.test(date)) throw new Error("국내장 마감 기준일은 YYYYMMDD 형식이어야 합니다.");
    await this.getAccessToken();
    const markets = [];
    for (const [index, [name, marketType, sectorCode]] of [["KOSPI", "0", "001"], ["KOSDAQ", "1", "101"]].entries()) {
      if (index) await new Promise((resolve) => setTimeout(resolve, 1100));
      const [market, flow] = await Promise.all([
        this.post("/api/dostk/sect", {
          apiId: "ka20001",
          authorization: true,
          body: { mrkt_tp: marketType, inds_cd: sectorCode },
        }),
        this.post("/api/dostk/sect", {
          apiId: "ka10051",
          authorization: true,
          body: { mrkt_tp: marketType, amt_qty_tp: "0", base_dt: date, stex_tp: "3" },
        }),
      ]);
      const flowRow = Array.isArray(flow.inds_netprps) ? flow.inds_netprps[0] : null;
      if (!flowRow) throw new Error(`키움 ${name} 투자자 수급 응답이 비어 있습니다.`);
      markets.push({
        name,
        index: Math.abs(toNumber(market.cur_prc, `${name} 종가`)),
        change: toNumber(market.pred_pre, `${name} 전일대비`),
        changeRate: toNumber(market.flu_rt, `${name} 등락률`),
        turnoverMillionKrw: toNumber(market.trde_prica, `${name} 거래대금`),
        individualNetBuyBillionKrw: toNumber(flowRow.ind_netprps, `${name} 개인 순매수`),
        foreignNetBuyBillionKrw: toNumber(flowRow.frgnr_netprps, `${name} 외국인 순매수`),
        institutionNetBuyBillionKrw: toNumber(flowRow.orgn_netprps, `${name} 기관 순매수`),
      });
    }
    return { date, markets };
  }

  async placeDomesticMarketOrder({ side, symbol, quantity, price, session = "REGULAR", orderStyle = "MARKET", canSubmit }: any = {}) {
    side = String(side || "").toUpperCase();
    symbol = String(symbol || "");
    if (!["BUY", "SELL"].includes(side)) throw new Error("국내주식 주문 side는 BUY 또는 SELL이어야 합니다.");
    if (!/^\d{6}$/.test(symbol)) throw new Error("국내주식 종목코드는 6자리 숫자여야 합니다.");
    if (!Number.isInteger(quantity) || quantity < 1) throw new Error("국내주식 주문수량은 1 이상의 정수여야 합니다.");
    if (!["MARKET", "PROTECTED"].includes(orderStyle)) throw new Error("국내주식 주문방식이 올바르지 않습니다.");
    const orderType = session === "REGULAR" && orderStyle === "PROTECTED" ? "16" : ({ PRE: "61", REGULAR: "3", AFTER_CLOSE: "81", AFTER_SINGLE: "62" } as Record<string, string>)[session];
    if (!orderType) throw new Error("국내주식 주문 가능 시간이 아닙니다.");
    if (session === "AFTER_SINGLE" && (!Number.isFinite(price) || price <= 0)) throw new Error("시간외 단일가 주문 가격이 필요합니다.");

    const data = await this.post("/api/dostk/ordr", {
      apiId: side === "BUY" ? "kt10000" : "kt10001",
      canSubmit,
      authorization: true,
      retryTransient: false,
      body: {
        dmst_stex_tp: "KRX",
        stk_cd: symbol,
        ord_qty: String(quantity),
        ord_uv: session === "AFTER_SINGLE" ? String(price) : "",
        trde_tp: orderType,
        cond_uv: "",
      },
    });
    if (!data.ord_no) throw uncertainOrderError("키움 국내주식 주문 접수 응답에 주문번호가 없습니다.");
    return { status: "ACCEPTED", orderNo: String(data.ord_no), side, symbol, orderQuantity: quantity };
  }

  async getDomesticOrderExecutions({ side = "ALL", symbol = "", date = "" }: any = {}) {
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date()).replaceAll("-", "");
    if (date && date !== today) throw new Error("키움 국내 당일 체결 API로 과거 주문 확인 불가 · 명세서 증빙 필요");
    side = String(side).toUpperCase();
    symbol = String(symbol || "");
    if (!["ALL", "BUY", "SELL"].includes(side)) throw new Error("주문조회 side는 ALL, BUY, SELL 중 하나여야 합니다.");
    if (symbol && !/^\d{6}$/.test(symbol)) throw new Error("국내주식 종목코드는 6자리 숫자여야 합니다.");

    const data = await this.post("/api/dostk/acnt", {
      apiId: "ka10076",
      authorization: true,
      body: { stk_cd: symbol, qry_tp: symbol ? "1" : "0", sell_tp: ({ ALL: "0", SELL: "1", BUY: "2" } as Record<string, string>)[side], ord_no: "", stex_tp: "1" },
    });
    if (!Array.isArray(data.cntr) || data.pagination?.more) throw new Error("키움 국내 체결 목록 불완전 · 증빙 확인 필요");
    const rows = data.cntr;
    return rows.map((item: any) => {
      const filledQuantity = toExecutionNumber(item.cntr_qty, "국내주식 체결수량");
      const remainingQuantity = toExecutionNumber(item.oso_qty, "국내주식 미체결수량");
      const rawStatus = String(item.ord_stt || "");
      let status = "ACCEPTED";
      if (rawStatus.includes("거부")) status = "REJECTED";
      else if (rawStatus.includes("취소") && Number(remainingQuantity) > 0) status = "CANCEL_REQUESTED";
      else if (remainingQuantity === 0 && filledQuantity < toNumber(item.ord_qty, "주문수량")) status = "CANCELLED";
      else if (filledQuantity > 0 && remainingQuantity === 0) status = "FILLED";
      else if (filledQuantity > 0) status = "PARTIALLY_FILLED";
      return {
        orderNo: String(item.ord_no || ""),
        originalOrderNo: String(item.orig_ord_no || ""),
        symbol: String(item.stk_cd || ""),
        side: String(item.io_tp_nm || "").includes("매도") ? "SELL" : "BUY",
        status,
        rawStatus,
        date: today,
        orderQuantity: toExecutionNumber(item.ord_qty, "국내주식 주문수량"),
        filledQuantity,
        remainingQuantity,
        fillPrice: toNumber(item.cntr_pric, "국내주식 체결가"),
      };
    });
  }

  async getUsBalance() {
    const data = await this.post("/api/us/acnt", {
      apiId: "ust21070",
      authorization: true,
      body: { stex_tp: "", stk_cd: "" },
    });
    if(data.pagination?.more || !Array.isArray(data.result_list)) throw new Error("미국 잔고 전체 조회 미완료");
    const holdings = data.result_list;
    return {
      currency: String(data.crnc_code || "USD"),
      totalEvaluation: toNumber(data.tot_evlt_amt, "미국주식 총평가금액"),
      totalProfitLoss: toNumber(data.tot_pl_amt, "미국주식 총손익"),
      holdings: holdings.map((item: any) => ({
        code: String(item.stk_cd || ""),
        name: String(item.frgn_stk_nm || ""),
        exchange: String(item.stex_nm || ""),
        quantity: toNumber(item.poss_qty, "미국주식 보유수량"),
        tradableQuantity: toNumber(item.sell_alowq, "미국주식 매도가능수량"),
        currentPrice: toNumber(item.now_pric, "미국주식 현재가"),
        evaluationAmount: toNumber(item.evlt_amt, "미국주식 평가금액"),
        purchasePrice: toOptionalNumber(item.frgn_stk_book_uv, "미국주식 매입가"),
        purchaseAmount: toOptionalNumber(item.frgn_stk_book_amt, "미국주식 매입금액"),
        profitLoss: toOptionalNumber(item.pl_amt, "미국주식 평가손익"),
        profitRate: toOptionalNumber(item.pl_rt, "미국주식 수익률"),
      })),
    };
  }

  async getUsCash() {
    const data = await this.post("/api/us/acnt", {
      apiId: "ust21160",
      authorization: true,
    });
    return {
      usd: toNumber(data.d0_usd_fx_entr, "USD 예수금"),
      krw: toNumber(data.won_entr, "해외계좌 원화 예수금"),
      usdExchangeRate: toNumber(data.usd_exch_rate, "USD 환율"),
    };
  }

  async getAccountEquity({ includeProof = false } = {}) {
    // D0 cash precedes unsettled trades while the position ledger already includes fills.
    // Use the broker's last settlement projection, not buying power or D0 cash.
    const cashData = await this.post("/api/us/acnt", { apiId: "ust21160", authorization: true });
    const fxObservedAt = new Date().toISOString();
    const stocksData = await this.post("/api/us/acnt", {
      apiId: "ust21070", authorization: true, body: { stex_tp: "", stk_cd: "" },
    });
    const cash = toOptionalNumber(cashData.d4_usd_fx_entr, "D4 USD 결제예정 예수금");
    const stockValue = toOptionalNumber(stocksData.tot_evlt_amt, "USD 증권 평가금액");
    if (stocksData.crnc_code !== "USD" || stocksData.pagination?.more || cash === null || stockValue === null
      || stockValue < 0 || cash + stockValue < 0) throw new Error("키움 결제예정 반영 USD 자산 미확인");
    return { currency: "USD", equity: cash + stockValue, cash, stockValue,
      source: "KIWOOM:ust21160:d4_usd_fx_entr+ust21070:tot_evlt_amt", scope: "overseas",
      ...(includeProof ? { equityProof: { observedAt: fxObservedAt, rate: proofNumber(cashData.usd_exch_rate),
        wonCash: proofNumber(cashData.won_entr),
        clear: !cashData.pagination?.more && proofNumber(cashData.won_entr) !== null
          && ["won_dfr_amt", "won_etc_loana", "krw_ord_set_amt"].every(key => proofNumber(cashData[key]) === 0) } } : {}) };
  }

  async getUsdExchangeRate() {
    return (await this.getUsCash()).usdExchangeRate;
  }

  async getUsQuote({ exchange, symbol }: any = {}) {
    exchange = String(exchange || "").toUpperCase();
    symbol = String(symbol || "").toUpperCase();
    if (!["ND", "NY", "NA"].includes(exchange)) throw new Error("미국주식 거래소는 ND, NY, NA 중 하나여야 합니다.");
    if (!/^[A-Z0-9.-]{1,12}$/.test(symbol)) throw new Error("미국주식 종목코드가 올바르지 않습니다.");
    const data = await this.post("/api/us/mrkcond", {
      apiId: "usa20100",
      authorization: true,
      body: { stex_tp: exchange, stk_cd: symbol },
    });
    return {
      exchange: String(data.stex_tp || exchange),
      symbol: String(data.stk_cd || symbol),
      name: String(data.stk_nm || data.stk_enm || ""),
      currentPrice: Math.abs(toNumber(data.cur_prc, "미국주식 현재가")),
      previousClose: Math.abs(toNumber(data.base_close_pric, "미국주식 전일종가")),
      dayOpen: toOptionalNumber(data.open_pric, "미국주식 시가", true),
      dayHigh: toOptionalNumber(data.high_pric, "미국주식 고가", true),
      dayLow: toOptionalNumber(data.low_pric, "미국주식 저가", true),
      changeRate: toNumber(data.flu_rt, "미국주식 등락률"),
      volume: toNumber(data.acc_trde_qty, "미국주식 누적거래량"),
    };
  }

  async getUsOrderBook({ exchange, symbol, timeZone }: any = {}) {
    if (!["ND", "NY", "NA"].includes(exchange) || !/^[A-Z0-9.-]{1,12}$/.test(symbol)) throw Error("미국 호가 조회 입력 오류");
    if (!["America/New_York", "Asia/Seoul"].includes(timeZone)) throw Error("호가 시간대 검증 필요");
    const data = await this.post("/api/us/mrkcond", { apiId: "usa20101", authorization: true, body: { stex_tp: exchange, stk_cd: symbol } });
    if (data.stk_cd !== symbol || data.stex_tp !== exchange) throw Error("호가 종목·거래소 불일치");
    const observedAt = freshQuoteTime(data.dt, data.bid_tm, timeZone, Date.now(), true);
    const bid = toOptionalNumber(data.buy_1bid, "매수1호가", true), ask = toOptionalNumber(data.sel_1bid, "매도1호가", true);
    if (bid === null || ask === null || !(bid > 0) || !(ask >= bid)) throw Error("양방향 호가 누락 또는 역전");
    return { bid, ask, currentPrice: Math.abs(toNumber(data.cur_prc, "현재가")), observedAt, source: "KIWOOM:usa20101", symbol, exchange };
  }

  async getUsOrderableCash({ exchange, symbol, price }: any = {}) {
    if (!["ND", "NY", "NA"].includes(exchange) || !/^[A-Z0-9.-]{1,12}$/.test(symbol) || !Number.isFinite(price) || price <= 0) throw Error("주문가능금액 조회 입력 오류");
    const data = await this.post("/api/us/ordr", { apiId: "ust31490", authorization: true,
      body: { stex_tp: exchange, stk_cd: symbol, uv: price < 1 ? price.toFixed(4) : price.toFixed(2) } });
    const cash = toOptionalNumber(data.min_ord_alowa, "미수불가 주문가능금액"), quantity = toOptionalNumber(data.min_ord_alowq, "미수불가 주문가능수량");
    if (cash === null || cash < 0 || quantity === null || !Number.isInteger(quantity) || quantity < 0) throw Error("미수불가 주문가능금액·수량 증빙 필요");
    return { cash: Math.min(cash, quantity * price), quantity };
  }

  async placeUsLimitOrder({ side, exchange, symbol, quantity, price, canSubmit }: any = {}) {
    side = String(side || "").toUpperCase();
    exchange = String(exchange || "").toUpperCase();
    symbol = String(symbol || "").toUpperCase();
    if (!['BUY', 'SELL'].includes(side)) throw new Error("미국주식 주문 side는 BUY 또는 SELL이어야 합니다.");
    if (!['ND', 'NY', 'NA'].includes(exchange)) throw new Error("미국주식 거래소는 ND, NY, NA 중 하나여야 합니다.");
    if (!/^[A-Z0-9.-]{1,12}$/.test(symbol)) throw new Error("미국주식 종목코드가 올바르지 않습니다.");
    if (!Number.isInteger(quantity) || quantity < 1) throw new Error("미국주식 주문수량은 1 이상의 정수여야 합니다.");
    if (!Number.isFinite(price) || price <= 0) throw new Error("미국주식 지정가는 0보다 커야 합니다.");

    const body: Record<string, string> = {
      stex_tp: exchange,
      stk_cd: symbol,
      ord_qty: String(quantity),
      ord_uv: price < 1 ? price.toFixed(4) : price.toFixed(2),
      trde_tp: "00",
    };
    if (side === "SELL") body.stop_pric = "";
    const data = await this.post("/api/us/ordr", {
      apiId: side === "BUY" ? "ust20000" : "ust20001",
      canSubmit,
      authorization: true,
      retryTransient: false,
      body,
    });
    if (!data.ord_no) throw uncertainOrderError("키움 주문 접수 응답에 주문번호가 없습니다.");
    return { status: "ACCEPTED", orderNo: String(data.ord_no), side, symbol };
  }

  async cancelUsOrder({ orderNo, exchange, symbol, canSubmit }: any = {}) {
    orderNo = String(orderNo || "");
    exchange = String(exchange || "").toUpperCase();
    symbol = String(symbol || "").toUpperCase();
    if (!/^\d{1,9}$/.test(orderNo)) throw new Error("취소할 미국주식 주문번호가 올바르지 않습니다.");
    if (!['ND', 'NY', 'NA'].includes(exchange)) throw new Error("미국주식 거래소는 ND, NY, NA 중 하나여야 합니다.");
    if (!/^[A-Z0-9.-]{1,12}$/.test(symbol)) throw new Error("미국주식 종목코드가 올바르지 않습니다.");
    const data = await this.post("/api/us/ordr", {
      apiId: "ust20003",
      authorization: true,
      retryTransient: false,
      canSubmit,
      body: { orig_ord_no: orderNo, stex_tp: exchange, stk_cd: symbol },
    });
    if (!data.ord_no) throw uncertainOrderError("키움 취소 접수 응답에 주문번호가 없습니다.");
    return { status: "CANCEL_REQUESTED", orderNo, cancellationOrderNo: String(data.ord_no), symbol };
  }

  async placeUsStopOrder({ exchange, symbol, quantity, stopPrice, canSubmit }: any = {}) {
    if (!["ND", "NY", "NA"].includes(exchange) || !/^[A-Z0-9.-]{1,12}$/.test(symbol)
      || !Number.isInteger(quantity) || quantity < 1 || !Number.isFinite(stopPrice) || stopPrice <= 0) throw new Error("STOP 매도 주문값 오류");
    const trigger = stopPrice < 1 ? stopPrice.toFixed(4) : stopPrice.toFixed(2);
    if (!(Number(trigger) > 0)) throw new Error("STOP 가격 최소 호가 미달");
    const data = await this.post("/api/us/ordr", { apiId: "ust20001", authorization: true, retryTransient: false, canSubmit,
      body: { stex_tp: exchange, stk_cd: symbol, ord_qty: String(quantity), ord_uv: "", stop_pric: trigger, trde_tp: "35" } });
    if (!/^\d{1,9}$/.test(String(data.ord_no || ""))) throw uncertainOrderError("키움 STOP 접수 번호 미확인");
    return { status: "ACCEPTED", orderNo: String(data.ord_no), side: "SELL", symbol, stopPrice: Number(trigger) };
  }

  async cancelDomesticOrder({ orderNo, symbol }: any = {}) {
    if (!/^\d{1,7}$/.test(String(orderNo)) || !/^\d{6}$/.test(symbol)) throw new Error("국내 취소 주문값이 올바르지 않습니다.");
    const result = await this.post("/api/dostk/ordr", { apiId: "kt10003", authorization: true, retryTransient: false,
      body: { dmst_stex_tp: "KRX", orig_ord_no: String(orderNo), stk_cd: symbol, cncl_qty: "0" } });
    if (!result.ord_no) throw uncertainOrderError("키움 국내 취소 접수 번호가 없습니다.");
    return { status: "CANCEL_REQUESTED", cancellationOrderNo: String(result.ord_no) };
  }

  async getUsOrderExecutions({ side = "ALL", exchange = "", symbol = "" }: any = {}) {
    side = String(side).toUpperCase();
    exchange = String(exchange).toUpperCase();
    symbol = String(symbol).toUpperCase();
    if (!['ALL', 'BUY', 'SELL'].includes(side)) throw new Error("주문조회 side는 ALL, BUY, SELL 중 하나여야 합니다.");
    if (exchange && !['ND', 'NY', 'NA'].includes(exchange)) throw new Error("미국주식 거래소가 올바르지 않습니다.");
    if (symbol && !/^[A-Z0-9.-]{1,12}$/.test(symbol)) throw new Error("미국주식 종목코드가 올바르지 않습니다.");

    const rows = await this.getUsAccountHistory("ust21510", {
      slby_tp: ({ ALL: "0", SELL: "1", BUY: "2" } as Record<string, string>)[side], stex_tp: exchange, stk_cd: symbol,
    });
    return rows.map((item: any) => {
      const quantityNumber = ["35", "00"].includes(String(item.frgn_trde_tp)) ? toOptionalNumber : toExecutionNumber;
      const filledQuantity = quantityNumber(item.cntr_qty, "미국주식 체결수량");
      const remainingQuantity = quantityNumber(item.ord_remnq, "미국주식 주문잔량");
      const rawStatus = String(item.ord_stat || "");
      let status = "ACCEPTED";
      if (rawStatus.includes("거부")) status = "REJECTED";
      else if (rawStatus.includes("취소") && Number(remainingQuantity) > 0) status = "CANCEL_REQUESTED";
      else if (remainingQuantity === 0 && filledQuantity !== null && filledQuantity < toNumber(item.ord_qty, "주문수량")) status = "CANCELLED";
      else if (filledQuantity !== null && filledQuantity > 0 && remainingQuantity === 0) status = "FILLED";
      else if (filledQuantity !== null && filledQuantity > 0) status = "PARTIALLY_FILLED";
      return {
        orderNo: String(item.ord_no || ""),
        originalOrderNo: String(item.orig_ord_no || ""),
        symbol: String(item.stk_cd || ""),
        side: item.slby_tp === "1" ? "SELL" : "BUY",
        status,
        rawStatus,
        ...(item.frgn_trde_tp !== undefined ? { brokerOrderType: String(item.frgn_trde_tp),
          brokerStopPrice: toOptionalNumber(item.stop_pric, "STOP가격"), orderTime: item.ord_time } : {}),
        ...(item.ord_uv !== undefined ? { brokerLimitPrice: toOptionalNumber(item.ord_uv, "주문단가") } : {}),
        orderQuantity: quantityNumber(item.ord_qty, "미국주식 주문수량"),
        filledQuantity,
        remainingQuantity,
        fillPrice: toNumber(item.cntr_uv, "미국주식 체결단가"),
      };
    });
  }

  async getUsAccountHistory(apiId: string, body: Record<string, string>) {
    if (!["ust21510", "ust21050", "ust21150", "ust21100", "ust21132"].includes(apiId)) throw new Error("허용되지 않은 이력 조회입니다.");
    const rows: any[] = [], seen = new Set<string>();
    let continuation = "";
    for (let page = 0; page < 100; page += 1) {
      const data = await this.post("/api/us/acnt", { apiId, body, authorization: true, continuation });
      const pageRows = data.result_list || (apiId === "ust21510" ? data.result_lsit : undefined);
      if (!Array.isArray(pageRows)) throw new Error("키움 이력 목록 형식 오류");
      rows.push(...pageRows);
      if (!data.pagination.more) return rows;
      continuation = data.pagination.next;
      if (!continuation || seen.has(continuation)) throw new Error("키움 이력 연속조회 중단 · 일부 자료를 전체로 사용하지 않습니다.");
      seen.add(continuation);
    }
    throw new Error("키움 이력 조회 페이지 한도 초과");
  }

  async getUsHistoricalExecutions({ date, symbol = "", exchange = "ND" }: any) {
    if (!/^\d{8}$/.test(date) || !["ND", "NY", "NA"].includes(exchange) || (symbol && !/^[A-Z0-9.-]{1,12}$/.test(symbol))) throw new Error("이력 조회 날짜·종목 오류");
    const rows = await this.getUsAccountHistory("ust21150", { ord_dt: date, query_tp: "1", slby_tp: "0", stex_tp: exchange, stk_cd: symbol, oppo_trde_tp: "%", fr_ord_no: "" });
    return rows.map(item => ({ orderNo: String(item.ord_no), symbol: item.stk_cd,
      side: item.slby_tp_nm === "매도" ? "SELL" : item.slby_tp_nm === "매수" ? "BUY" : "",
      orderQuantity: toOptionalNumber(item.ord_qty, "과거 주문수량"), filledQuantity: toOptionalNumber(item.cntr_qty, "과거 체결수량"),
      remainingQuantity: toOptionalNumber(item.ord_remnq, "과거 잔량"), fillPrice: toNumber(item.cntr_uv, "과거 체결가"),
      date, orderTime: item.ord_time, brokerFillTime: item.cntr_time || null, filledAt: null,
      // Historical live responses use labels, unlike the current-order API's codes.
      // Exact observed labels only; unknown types remain unknown and fail validation.
      brokerOrderType: ({ "Stop Market": "35", "지정가": "00" })[String(item.frgn_trde_tp || "")] || String(item.frgn_trde_tp || ""),
      brokerStopPrice: toOptionalNumber(item.stop_pric, "STOP가격"),
      brokerLimitPrice: toOptionalNumber(item.ord_uv, "과거 주문단가"),
      rawStatus: item.ord_stat_nm, source: `KIWOOM:ust21150:${date}` }));
  }

  async getUsOpenOrders({ exchange = "", symbol = "", date = "" }: any = {}) {
    if (exchange && !["ND", "NY", "NA"].includes(exchange)) throw new Error("미국주식 거래소 오류");
    if (date && !/^\d{8}$/.test(date)) throw new Error("미체결 조회 날짜 오류");
    symbol = String(symbol || "").toUpperCase();
    if (symbol && !/^[A-Z0-9.-]{1,12}$/.test(symbol)) throw new Error("미국주식 종목코드가 올바르지 않습니다.");
    // An omitted ord_dt queries today, not all outstanding order dates.
    const rows = await this.getUsAccountHistory("ust21050", { ord_dt: date, slby_tp: "0", stex_tp: exchange, stk_cd: symbol });
    return rows.map(item => ({ orderNo: String(item.ord_no || ""), symbol: item.stk_cd,
      side: item.slby_tp === "1" ? "SELL" : item.slby_tp === "2" ? "BUY" : "",
      date, remainingQuantity: toOptionalNumber(item.ord_remnq, "미체결 잔량"),
      limitPrice: toOptionalNumber(item.ord_uv, "미체결 주문단가"), source: "KIWOOM:ust21050" }));
  }

  async getUsTransactions({ startDate, endDate, symbol = "", exchange = "ND" }: any) {
    if (![startDate, endDate].every(date => /^\d{8}$/.test(date)) || startDate > endDate || (symbol && !/^[A-Z0-9.-]{1,12}$/.test(symbol))) throw new Error("거래내역 조회 범위 오류");
    if (!["ND", "NY", "NA"].includes(exchange)) throw new Error("이력 거래소 오류");
    return this.getUsAccountHistory("ust21100", { strt_dt: startDate, end_dt: endDate, tp: "0", stex_tp: exchange, stk_cd: symbol, krw_repl_skip_yn: "N" });
  }

  async getUsEquityHistory({ date }: any) {
    if (!/^\d{8}$/.test(date)) throw new Error("평가액 기준일 오류");
    return this.getUsAccountHistory("ust21132", { base_dt: date });
  }
}

module.exports = { KiwoomClient, LIVE_BASE_URL, MOCK_BASE_URL, kiwoomCredentials };
