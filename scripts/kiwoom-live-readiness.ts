"use strict";
const fs = require("node:fs"), path = require("node:path");
const { parseEnv } = require("node:util");
const { KiwoomClient, kiwoomCredentials } = require("../src/brokers/kiwoom-client");
const { liveReadonlyBroker, checkLiveReadonly } = require("./kiwoom-live-readonly");
const { loadAccountCredentials } = require("./account-credentials.cjs");
const { selectiveConfig } = require("../src/trading/selective-strategy");
const { policyFingerprint } = require("../src/trading/policy-study");
const { loadManualOrders, manualOrderSnapshot, matchesManualOpen } = require("../src/trading/manual-open-orders");
const ROOT = ".runtime/kiwoom-live-selective";
const DIRECTORY = "https://www.nasdaqtrader.com/dynamic/SymDir/";
const BROKER_SOURCE = "https://openapi.kiwoom.com/guide/apiguide";

function marketReader(env) {
  const client = new KiwoomClient({ ...kiwoomCredentials("live", "overseas", env), environment: "live", timeoutMs: 15000 });
  const post = client.post.bind(client);
  client.post = (url, options: any = {}) => {
    const id = options.apiId;
    if (!(url === "/oauth2/token" && !id)
      && !(url === "/api/us/stkinfo" && id === "usa10099")
      && !(url === "/api/us/mrkcond" && id === "usa20101")
      && !(url === "/api/us/acnt" && ["ust21050", "ust21150"].includes(id))
      && !(url === "/api/us/ordr" && id === "ust31490")) throw Error("조회 목록 밖 API 차단");
    return post(url, options);
  };
  return client;
}

function parseDirectory(text, now = Date.now()) {
  const lines = text.trim().split(/\r?\n/), header = lines.shift().split("|");
  const stamp = lines.pop().match(/^File Creation Time: (\d{2})(\d{2})(\d{4})/);
  const date = stamp && Date.UTC(+stamp[3], +stamp[1] - 1, +stamp[2]);
  if (!date || now - date > 3 * 86400000 || date - now > 86400000
    || !header.includes("Security Name") || !header.includes("ETF") || !header.includes("Test Issue")) throw Error("공식 종목 목록 갱신일·형식 확인 필요");
  return lines.map(line => Object.fromEntries(header.map((key, i) => [key, line.split("|")[i]])));
}

function instrumentMetadata(catalog, directories, now = Date.now()) {
  const listed = new Map();
  for (const { rows, source } of directories) for (const row of rows) {
    const symbol = row.Symbol || row["NASDAQ Symbol"];
    if (row["Test Issue"] === "N" && /^[A-Z][A-Z0-9.-]{0,11}$/.test(symbol || "")) {
      if (listed.has(symbol)) throw Error("공식 종목 목록 코드 중복");
      listed.set(symbol, { ...row, source });
    }
  }
  const result = {}, conflicts = new Set<string>();
  for (const row of catalog) {
    const symbol = row.stk_cd, official = listed.get(symbol), name = official?.["Security Name"] || "";
    if (!official || !String(row.upgb || "").trim() || !["N", "Y"].includes(row.isEtf)
      || !["N", "Y"].includes(official.ETF) || row.isEtf !== official.ETF) continue;
    // N is not proof of common equity. Rights, units, preferreds, notes, funds,
    // warrants and ambiguous descriptions never become STOCK by default.
    const common = /\b(common (stock|shares)|ordinary shares?|american deposit[ao]ry (shares|receipts)|ADS\b)/i.test(name)
      && !/\b(preferred|preference|warrants?|rights?|units?|notes?|bonds?|fund|ETN|ETF)\b/i.test(name);
    const kind = official.ETF === "Y" ? "ETF" : common ? "STOCK" : "OTHER";
    const record = { kind, sector: row.upgb.trim(), source: official.source,
      sectorSource: BROKER_SOURCE, sectorApi: "usa10099", verifiedAt: new Date(now).toISOString() };
    if (result[symbol] && JSON.stringify(result[symbol]) !== JSON.stringify(record)) conflicts.add(symbol);
    else result[symbol] = record;
  }
  for (const symbol of conflicts) delete result[symbol];
  if (!Object.values(result).some((row: any) => row.kind === "STOCK")) throw Error("검증된 주식 자료 없음");
  return result;
}

async function publicDirectory(file) {
  const source = DIRECTORY + file;
  const response = await fetch(source, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw Error("공식 종목 목록 조회 실패");
  return { source, rows: parseDirectory(await response.text()) };
}

function holdingOnlyMetadata(catalog, symbols, instruments, now = Date.now()) {
  const result = { ...instruments };
  for (const symbol of new Set<string>(symbols)) {
    if (result[symbol]) continue;
    const rows = catalog.filter(r => r.stk_cd === symbol);
    if (!/^[A-Z][A-Z0-9.-]{0,11}$/.test(symbol) || rows.length !== 1) throw Error("보유 종목 식별 자료 미확인");
    const sector = String(rows[0].upgb || "").trim();
    // Broker ETF=N alone does not prove common stock. Account-only data never authorizes entry.
    result[symbol] = { kind: "OTHER", sector: sector || "UNCLASSIFIED", sectorUnverified: !sector, holdingOnly: true,
      source: BROKER_SOURCE, sectorSource: BROKER_SOURCE, sectorApi: "usa10099", verifiedAt: new Date(now).toISOString() };
  }
  return result;
}

function resumeState(env) {
  const receipts = JSON.parse(fs.readFileSync(env.ACCOUNT_SIGNAL_RECEIPT_FILE, "utf8"));
  const orderExists = fs.existsSync(env.KIWOOM_ORDER_STATE_FILE);
  const ledger = orderExists ? JSON.parse(fs.readFileSync(env.KIWOOM_ORDER_STATE_FILE, "utf8")) : { revision: 0, orders: {} };
  const object = x => x && typeof x === "object" && !Array.isArray(x);
  if (typeof receipts.autoTrading !== "boolean" || !Array.isArray(receipts.requestIds) || !Array.isArray(receipts.messageIds)
    || !object(receipts.environments) || receipts.environments.KIWOOM !== "live" || Object.keys(receipts.environments).length !== 1
    || !["pending", "deferred", "inbox", "attempts", "signals", "partialExits", "invalidations"].every(k => object(receipts[k]))
    || !Number.isInteger(ledger.revision) || !object(ledger.orders)) throw Error("기존 실계좌 장부 형식·환경 확인 필요");
  const orders: any[] = Object.values(ledger.orders);
  if (receipts.selective !== undefined && (!object(receipts.selective)
    || ["stopped", "dailyStopped"].some(k => receipts.selective[k] !== undefined && typeof receipts.selective[k] !== "boolean"))) throw Error("손실 중단 상태 형식 확인 필요");
  if (orders.some(o => !o || o.environment !== "live" || !o.orderNo || !o.symbol || !["BUY", "SELL"].includes(o.side)
    || !["ACCEPTED", "PARTIALLY_FILLED", "CANCEL_REQUESTED", "UNKNOWN", "FILLED", "CANCELLED", "REJECTED", "EXPIRED", "CLOSED"].includes(o.status))) throw Error("기존 주문 장부 식별 확인 필요");
  if (!orderExists && (Object.values(receipts.attempts).some((a: any) => ["ACCEPTED", "SUBMITTING", "UNKNOWN"].includes(a?.status))
    || Object.keys(receipts.protection || {}).length || Object.keys(receipts.profitTargets || {}).length)) throw Error("기존 주문 장부 누락 · 빈 계좌로 재시작하지 않습니다.");
  // No write/normalization: OFF, loss latches, pending signals and dedup IDs survive unchanged.
  return { receipts, orders };
}

function stateDigest(env) {
  const hash = require("node:crypto").createHash("sha256");
  for (const file of [env.ACCOUNT_SIGNAL_RECEIPT_FILE, env.KIWOOM_ORDER_STATE_FILE]) {
    hash.update(path.resolve(file));
    hash.update(fs.existsSync(file) ? fs.readFileSync(file) : "MISSING");
  }
  return hash.digest("hex");
}

function resumeOpenOrders(open, orders, now = Date.now(), manualPending = []) {
  if (!Array.isArray(open)) throw Error("미체결 목록 형식 오류");
  const id = n => String(n).replace(/^0+(?=\d)/, "");
  const date = value => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date(value));
  const unmatched = open.filter(row => {
    if (!orders.some(o => id(o.orderNo) === id(row.orderNo)) && manualPending.filter(m => matchesManualOpen(row, m)).length === 1) return false;
    const matches = orders.filter(o => id(o.orderNo) === id(row.orderNo) && o.environment === "live" && o.symbol === row.symbol && o.side === row.side
      && Number.isFinite(Date.parse(o.createdAt)) && date(o.createdAt) === date(now)
      && ["ACCEPTED", "PARTIALLY_FILLED", "CANCEL_REQUESTED", "UNKNOWN"].includes(o.status));
    return !row.orderNo || !Number.isInteger(row.remainingQuantity) || row.remainingQuantity < 0 || matches.length !== 1
      || !Number.isInteger(matches[0].orderQuantity) || row.remainingQuantity > matches[0].orderQuantity;
  });
  if (unmatched.length) throw Object.assign(Error("장부와 연결되지 않은 미체결 · 직접 대조 필요"), {
    code: "UNMATCHED_OPEN_ORDERS", openOrderSummary: unmatched.map(row => ({ symbol: row.symbol, side: row.side, remainingQuantity: row.remainingQuantity })) });
  return manualPending.length ? "MATCHED_WITH_CONFIRMED_MANUAL" : "MATCHED_TO_LEDGER";
}

function readinessFailureMessage(error) {
  // Never print raw broker exceptions: they may contain credentials or account identifiers.
  if (error?.code !== "UNMATCHED_OPEN_ORDERS" || !Array.isArray(error.openOrderSummary)
    || !error.openOrderSummary.length || error.openOrderSummary.some(row => !row || !/^[A-Z][A-Z0-9.-]{0,11}$/.test(row.symbol)
      || !["BUY", "SELL"].includes(row.side) || !Number.isSafeInteger(row.remainingQuantity) || row.remainingQuantity < 0)) {
    return "연결·인증·응답 또는 장부 대조 점검 실패 · 주문 잠금 유지. 로컬 조회 전용 점검이 필요합니다.";
  }
  const groups = new Map();
  for (const row of error.openOrderSummary) {
    const key = `${row.symbol} ${row.side === "BUY" ? "매수" : "매도"}`;
    const group = groups.get(key) || { count: 0, quantity: 0 };
    group.count++; group.quantity += row.remainingQuantity; groups.set(key, group);
  }
  return `자동매매 장부와 연결되지 않은 미체결 ${error.openOrderSummary.length}건: ${[...groups].map(([key, value]) => `${key} ${value.count}건·잔량 ${value.quantity}주`).join(" / ")}\n수동 주문인지 앱에서 확인하세요. 임의 취소·자동 편입·미체결 무시는 하지 않았으며 실계좌 실행은 시작되지 않았습니다.`;
}

function stateIsolation(env, source, resume = false) {
  if (fs.existsSync(ROOT) && fs.lstatSync(ROOT).isSymbolicLink()) throw Error("실계좌 상태 폴더 심볼릭 링크 금지");
  const files = [env.KIWOOM_ORDER_STATE_FILE, env.ACCOUNT_SIGNAL_RECEIPT_FILE, env.ACCOUNT_INSTRUMENT_METADATA_FILE];
  if (new Set(files).size !== 3 || files.some(file => !file || path.dirname(path.resolve(file)) !== path.resolve(ROOT))) throw Error("실계좌 파일 분리 필요");
  for (const file of files) {
    if ([source.KIWOOM_ORDER_STATE_FILE, source.ACCOUNT_SIGNAL_RECEIPT_FILE].filter(Boolean).some(p => path.resolve(p) === path.resolve(file))
      || (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink())) throw Error("모의·실계좌 파일 충돌");
  }
  if (resume) { resumeState(env); return "PASS"; }
  if (fs.existsSync(env.ACCOUNT_SIGNAL_RECEIPT_FILE)) {
    const state = JSON.parse(fs.readFileSync(env.ACCOUNT_SIGNAL_RECEIPT_FILE, "utf8"));
    if (state.autoTrading !== false || ["pending", "deferred", "inbox", "attempts"].some(k => Object.keys(state[k] || {}).length)) throw Error("실계좌 기존 예약·자동매매 상태 확인 필요");
  }
  if (fs.existsSync(env.KIWOOM_ORDER_STATE_FILE)) {
    const state = JSON.parse(fs.readFileSync(env.KIWOOM_ORDER_STATE_FILE, "utf8"));
    if (!state.orders || Object.keys(state.orders).length) throw Error("실계좌 기존 주문 장부 확인 필요");
  }
  return "PASS";
}

async function checkDiscord(env, source) {
  const { REST, Routes, PermissionsBitField } = require("discord.js");
  if (!env.ACCOUNT_DISCORD_TOKEN || !/^\d+$/.test(env.ACCOUNT_TARGET_GUILD_ID || "") || !/^\d+$/.test(env.EXECUTOR_OWNER_ID || "")) throw Error("Discord 자격·소유자 설정 누락");
  const rest = new REST({ version: "10", timeout: 15000 }).setToken(env.ACCOUNT_DISCORD_TOKEN);
  const me = await rest.get(Routes.user());
  const guild = env.ACCOUNT_TARGET_GUILD_ID;
  const channels = await rest.get(Routes.guildChannels(guild));
  const member = await rest.get(Routes.guildMember(guild, me.id));
  const roles = await rest.get(Routes.guildRoles(guild));
  const resolve = value => {
    const found = channels.filter(c => c.type === 0 && (c.id === value || c.name === value));
    if (found.length !== 1) throw Error("Discord 채널 누락·중복");
    return found[0];
  };
  const targets = ["ORDER", "EXECUTION", "JOURNAL", "PORTFOLIO", "SYSTEM"].map(k => resolve(env[`ACCOUNT_${k}_CHANNEL`]));
  const mock = ["ORDER", "EXECUTION", "JOURNAL", "PORTFOLIO", "SYSTEM"].map(k => resolve(source[`ACCOUNT_${k}_CHANNEL`]));
  if (new Set(targets.map(c => c.id)).size !== 5 || targets.some(c => mock.some(m => m.id === c.id))) throw Error("모의·실계좌 채널 충돌");
  const inputs = (env.ACCOUNT_SOURCE_CHANNEL_IDS || "").split(",").filter(Boolean).map(resolve);
  if (!inputs.length || !(env.ACCOUNT_SOURCE_BOT_IDS || "").split(",").every(s => /^\d+$/.test(s))) throw Error("신뢰 신호 설정 누락");
  const required = ["ViewChannel", "ReadMessageHistory", "SendMessages", "EmbedLinks"].map(k => PermissionsBitField.Flags[k]);
  for (const channel of [...targets, ...inputs]) {
    let bits = roles.filter(r => r.id === guild || member.roles.includes(r.id)).reduce((b, r) => b | BigInt(r.permissions), 0n);
    if (!(bits & PermissionsBitField.Flags.Administrator)) {
      const overwrites = channel.permission_overwrites || [];
      const everyone = overwrites.find(o => o.id === guild);
      if (everyone) bits = (bits & ~BigInt(everyone.deny)) | BigInt(everyone.allow);
      const roleRows = overwrites.filter(o => o.type === 0 && member.roles.includes(o.id));
      bits = (bits & ~roleRows.reduce((b, o) => b | BigInt(o.deny), 0n)) | roleRows.reduce((b, o) => b | BigInt(o.allow), 0n);
      const own = overwrites.find(o => o.type === 1 && o.id === me.id);
      if (own) bits = (bits & ~BigInt(own.deny)) | BigInt(own.allow);
      const needed = inputs.includes(channel) ? required.slice(0, 2) : required;
      if (!needed.every(flag => (bits & flag) === flag)) throw Error("Discord 조회·기록 권한 부족");
    }
  }
  return "PASS";
}

async function main({ resume = false } = {}) {
  const profile = parseEnv(fs.readFileSync(".env.account.live", "utf8"));
  const source = parseEnv(fs.readFileSync(".env.account", "utf8"));
  const env = loadAccountCredentials({ ...profile });
  const broker = liveReadonlyBroker(env, env); // Locked before any network request.
  const report: any = { checkedAt: new Date().toISOString(), ordersEnabled: false, stateIsolation: stateIsolation(env, source, resume) };
  const before = resume ? stateDigest(env) : null;
  fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  Object.assign(report, await checkLiveReadonly(broker));
  report.discordRoutingAndPermissions = await checkDiscord(env, source);
  const reader = marketReader(env);
  const open = await reader.getUsOpenOrders();
  report.todayOpenOrders = open.length === 0 ? "NONE_IN_TODAY_QUERY" : "REVIEW_REQUIRED";
  if (resume) {
    const saved = resumeState(env);
    const confirmed = loadManualOrders(env.ACCOUNT_MANUAL_ORDERS_FILE);
    const snapshot = confirmed.length ? await manualOrderSnapshot(reader, confirmed, saved.orders) : null;
    report.resumeOpenOrders = resumeOpenOrders(snapshot?.open || open, saved.orders, Date.now(), snapshot?.pending || []);
    if (open.length) report.todayOpenOrders = "RECONCILED";
    report.manualPending = (snapshot?.pending || []).map(o => ({ symbol: o.symbol, remainingQuantity: o.remainingQuantity }));
    report.manualReservedUsd = (snapshot?.pending || []).reduce((sum, o) => sum + o.remainingQuantity * o.limitPrice, 0);
    report.savedAutoTrading = saved.receipts.autoTrading;
    report.savedLossStop = saved.receipts.selective?.stopped === true || saved.receipts.selective?.dailyStopped === true;
  }
  const catalog = await reader.post("/api/us/stkinfo", { apiId: "usa10099", authorization: true, body: { stex_tp: "%" } });
  if (!Array.isArray(catalog.list) || catalog.pagination?.more) throw Error("종목 목록 전체 조회 미완료");
  const file = env.ACCOUNT_INSTRUMENT_METADATA_FILE;
  if (!resume) {
    const directories = await Promise.all([publicDirectory("nasdaqlisted.txt"), publicDirectory("otherlisted.txt")]);
    const instruments = instrumentMetadata(catalog.list, directories);
    fs.writeFileSync(file + ".tmp", JSON.stringify(instruments, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(file + ".tmp", file);
  }
  const holdings = await broker.overseasClient.getUsBalance();
  let config = selectiveConfig(env);
  const accountSymbols = [...holdings.holdings.map(h => h.code), ...(report.manualPending || []).map(o => o.symbol)];
  const missing = [...new Set(accountSymbols.filter(symbol => !config.instruments[symbol]))];
  if (resume && missing.length) {
    const updated = holdingOnlyMetadata(catalog.list, missing, config.instruments);
    fs.writeFileSync(file + ".tmp", JSON.stringify(updated, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(file + ".tmp", file);
    config = selectiveConfig(env);
    report.accountOnlyMetadataAdded = missing;
  }
  const instruments = config.instruments;
  report.strategyConfig = "PASS";
  report.manualOnlySymbols = config.manualOnlySymbols;
  report.instrumentCount = Object.keys(instruments).length;
  report.holdingsMetadata = accountSymbols.every(symbol => instruments[symbol]) ? "PASS" : "INCOMPLETE";
  report.unclassifiedAccountSymbols = [...new Set(accountSymbols.filter(symbol => instruments[symbol]?.sectorUnverified))];
  if (report.holdingsMetadata !== "PASS" || (!resume && open.length)) throw Error("보유 자료 또는 당일 미체결 검토 필요");
  for (const symbol of ["GOOGL", "SPY"]) {
    const row = catalog.list.find(r => r.stk_cd === symbol);
    if (!row) throw Error("호가 검증 표본 누락");
    const book = await reader.getUsOrderBook({ exchange: row.stex_tp, symbol, timeZone: config.quoteTimeZone });
    await reader.getUsOrderableCash({ exchange: row.stex_tp, symbol, price: book.ask });
  }
  report.quoteTimeZone = config.quoteTimeZone;
  report.freshTwoSidedQuotes = "PASS";
  report.noMarginBuyingPowerQuery = "PASS";
  report.calculatedPolicyHash = policyFingerprint(env); // Evidence only, never approves the policy.
  report.remainingOperatorChecks = ["POLICY_APPROVAL", "BROKER_STOP_ACCEPTANCE_NOT_TESTED"];
  report.status = "PREPARED_NOT_ACTIVE";
  if (resume) {
    if (before !== stateDigest(env)) throw Error("점검 중 장부 변경 · 다시 점검 필요");
    report.status = "PREPARED_RESUME_NOT_ACTIVE";
    report.stateDigest = before;
  }
  report.checkedAt = new Date().toISOString();
  fs.writeFileSync(path.join(ROOT, resume ? "resume-readiness.json" : "readiness.json"), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(report));
  return report;
}

if (require.main === module) main({ resume: process.argv.includes("--resume") }).catch(error => {
  if (fs.existsSync(ROOT)) fs.writeFileSync(path.join(ROOT, process.argv.includes("--resume") ? "resume-readiness.json" : "readiness.json"), JSON.stringify({ checkedAt: new Date().toISOString(), status: "FAILED", ordersEnabled: false, reason: readinessFailureMessage(error) }), { mode: 0o600 });
  console.error(readinessFailureMessage(error));
  process.exitCode = 1;
});
module.exports = { marketReader, parseDirectory, instrumentMetadata, holdingOnlyMetadata, stateIsolation, resumeState, stateDigest, resumeOpenOrders, readinessFailureMessage, main };
