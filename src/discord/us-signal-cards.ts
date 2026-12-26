"use strict";

const { formatInstrumentLabel } = require("../research/instrument-names");
const { normalizeSignal } = require("../signals/signal-normalizer");
const { higherTimeframeContext } = require("../signals/nested-webhook");
const { createHash } = require("node:crypto");
const timeframe = v => ["D", "1D"].includes(String(v).toUpperCase()) ? "1D" : ["240", "4H"].includes(String(v).toUpperCase()) ? "240" : String(v || "");
function signalKey(record) {
  const p=record.payload||{};
  return createHash("sha256").update(JSON.stringify([signalMarket(record)?.id,p.exchange,p.ticker,timeframe(p.timeframe),p.bar_time||record.receivedAt,normalizeSignal(p).signalCode,p.action])).digest("hex").slice(0,24);
}

const { SIGNAL_CHANNELS: US_CHANNELS, SIGNAL_MARKETS, signalMarket } = require("../signals/signal-market");
const COLORS = { 관찰: 0xFEE75C, 진입: 0x57F287, 추매: 0x2ECC71, 관리: 0xE67E22, 청산: 0xED4245, 모멘텀: 0x9B59B6, peg: 0x3498DB };
const GRADES = { GO: "진입 가능", HALF: "부분 진입", WAIT: "눌림 대기", NO: "진입 금지", OFF: "판단 없음 (기능 꺼짐)" };
const LIMIT = 72 * 60 * 60_000;
const text = (v, max = 500) => String(v ?? "미확인").replace(/@/g, "＠").slice(0, max);
const number = v => typeof v === "number" && Number.isFinite(v);
const marketPrice = (v, market) => {
  if (!number(v)) return "미제공";
  const n = v.toLocaleString("en-US", { maximumFractionDigits: 4 });
  return market?.id === "US" ? `$${n}` : `${n}${market?.currency || " (통화 미확인)"}`;
};
const tf = v => ["D", "1D"].includes(String(v).toUpperCase()) ? "일봉" : ["240", "4H"].includes(String(v).toUpperCase()) ? "4시간봉" : ["W", "1W"].includes(String(v).toUpperCase()) ? "주봉" : text(v);
const code = r => r.outcome?.signal?.signalCode || normalizeSignal(r.payload).signalCode;
const validDate = value => Number.isFinite(Date.parse(value));

function tradingViewChartUrl(ticker: any, exchange: any): string | undefined {
  if (!ticker) return undefined;
  const cleanTicker = String(ticker).trim().toUpperCase();
  const cleanEx = String(exchange || "").trim().toUpperCase();
  let tvExchange = cleanEx;
  if (["KRX", "KOSPI", "KOSDAQ"].includes(cleanEx)) {
    tvExchange = "KRX";
  } else if (["TSE", "TSEJP", "JPX"].includes(cleanEx)) {
    tvExchange = "TSE";
  } else if (!cleanEx) {
    tvExchange = "NASDAQ";
  }
  return `https://www.tradingview.com/chart/?symbol=${encodeURIComponent(`${tvExchange}:${cleanTicker}`)}`;
}

function truncateEmbedToDiscordLimit(embed: any): any {
  if (!embed) return embed;
  if (embed.title && embed.title.length > 256) embed.title = String(embed.title).slice(0, 256);
  if (embed.description && embed.description.length > 4000) embed.description = String(embed.description).slice(0, 4000);
  if (embed.footer?.text && embed.footer.text.length > 2048) embed.footer.text = String(embed.footer.text).slice(0, 2048);
  if (Array.isArray(embed.fields)) {
    for (const f of embed.fields) {
      if (f.name && f.name.length > 256) f.name = String(f.name).slice(0, 256);
      if (f.value && f.value.length > 1024) f.value = String(f.value).slice(0, 1024);
    }
    while (JSON.stringify(embed).length > 5600 && embed.fields.length > 0) {
      embed.fields.pop();
    }
  }
  if (JSON.stringify(embed).length > 5600 && embed.description) {
    const excess = JSON.stringify(embed).length - 5600;
    embed.description = embed.description.slice(0, Math.max(0, embed.description.length - excess - 10));
  }
  return embed;
}

function signalCardComponents(record: any) {
  const p = record?.payload || {};
  const tvUrl = tradingViewChartUrl(p.ticker, p.exchange);
  const components: any[] = [];

  if (tvUrl) {
    components.push({
      type: 2, // Button
      style: 5, // Link
      label: "📈 트레이딩뷰 차트",
      url: tvUrl
    });
  }

  if (!components.length) return [];
  return [{
    type: 1, // ActionRow
    components
  }];
}

function signalCategory(record) {
  const c = code(record);
  if (c.startsWith("MOMENTUM_")) return "모멘텀";
  if (c.startsWith("PEG_")) return "peg";
  if (c.startsWith("ADD_")) return "추매";
  if (["EXIT_PARTIAL_1", "EXIT_PARTIAL_2", "TAKE_PROFIT", "TAKE_PROFIT_CONSIDER", "OVERHEAT_WARNING", "RANGE_BREAKDOWN", "CHANNEL_EXIT_HOLD"].includes(c)) return "관리";
  if (["EXIT_FINAL", "EXIT_BREAKOUT", "EXIT_CRASH", "ENTRY_INVALIDATED"].includes(c)) return "청산";
  if (["ENTRY_STANDARD", "ENTRY_BREAKOUT", "ENTRY_AGGRESSIVE", "PULLBACK_TIMING"].includes(c)) return "진입";
  return "관찰";
}


const positive = v => number(v) && v > 0;
const shown = v => number(v) ? v.toFixed(2).replace(/\.?0+$/, "") : "미제공";
const yesNo = v => v === true ? "예" : v === false ? "아니오" : "미제공";

// Display facts come from the normalized v7 blocks. Never fill absent facts with example values.
function signalFacts(record) {
  const p = record.payload || {}, s = p.indicator_stock || {}, m = p.indicator_market || {};
  const h = higherTimeframeContext(p), pos = p.indicator_position || {};
  const energy = s.energy ?? p.energy ?? p.atr_multiple;
  const limit = s.energy_limit ?? p.atr_dot_threshold;
  const entry = positive(p.trigger_price) ? p.trigger_price : positive(p.price) ? p.price : null;
  const rr = positive(entry) && positive(p.sl) && positive(p.tp1) && p.sl < entry && p.tp1 > entry
    ? (p.tp1 - entry) / (entry - p.sl) : positive(p.rr) ? p.rr : null;
  return {p,s,m,h,pos,entry,rr,energy,limit,
    overheat: number(energy) && positive(limit) ? energy > limit : null,
    fundamental: p.indicator_setup?.fundamental,
    gain: positive(pos.entry) && positive(p.price) ? (p.price / pos.entry - 1) * 100 : null};
}

function strategyChecks(record) {
  const {p,s,h,overheat,energy,limit} = signalFacts(record);
  const mark = v => v === null ? "⬜" : v ? "🟩" : "🟥";
  // Partial rule checks, not four independent AI analyses or a full SEPA template.
  const trend = h.trend === "BULL" && typeof h.above200 === "boolean" ? h.above200
    : h.trend === "BEAR" ? false : null;
  const volume = number(s.rs_rating) && number(s.rel_vol) ? s.rs_rating >= 70 && s.rel_vol >= 1 : null;
  const upper = typeof h.aligned === "boolean" && typeof h.above200 === "boolean" ? h.aligned && h.above200 : null;
  return [
    mark(trend) + " 미너비니식 추세 일부: 상위 " + text(h.trend) + " · 200선 위 " + yesNo(h.above200),
    mark(volume) + " 오닐식 RS·거래량 일부: 지표 RS " + shown(s.rs_rating) + " · 거래량 " + shown(s.rel_vol) + "배",
    mark(overheat === null ? null : !overheat) + " 쿨라메기식 과열 일부: 에너지 " + shown(energy) + " / 기준 " + shown(limit),
    mark(upper) + " 리버모어식 상위 추세 일부: " + tf(h.timeframe) + " 정배열 " + yesNo(h.aligned),
  ].join("\n");
}

function signalCard(record) {
  const {p,s,m,h,pos,entry,rr,energy,limit,overheat,gain,fundamental} = signalFacts(record);
  const category = signalCategory(record), c = code(record), market = signalMarket(record);
  const price = v => marketPrice(v, market);
  const ended = ["MOMENTUM_UP_ENDED","MOMENTUM_DOWN_ENDED","PEG_INVALID","PEG_EXPIRED"].includes(c);
  const plan = ["신호가  " + price(p.price)];
  if (!ended) {
    plan.push("트리거  " + price(p.trigger_price), "손절    " + price(p.sl), "목표 1  " + price(p.tp1), "목표 2  " + price(p.tp2), "손익비  " + shown(rr));
  }
  if (positive(pos.entry)) plan.push("지표 진입  " + price(pos.entry));
  if (positive(pos.avg)) plan.push("지표 평단  " + price(pos.avg));
  if (gain !== null) plan.push("진입 대비  " + gain.toFixed(2) + "%");
  const notice = c === "MOMENTUM_DOWN_ENDED" ? "모멘텀 매도 자리가 닫힙니다. 새 매수 신호를 뜻하지 않습니다."
    : c === "MOMENTUM_UP_ENDED" ? "상승 모멘텀 종료입니다. 실제 보유 여부나 주문 체결을 뜻하지 않습니다."
    : c === "TAKE_PROFIT_CONSIDER" ? "부분 익절고려 · 즉시 전량청산 지시가 아닙니다."
    : c === "PULLBACK_TIMING" ? "실시간 눌림 타점 · 봉 마감 확정 진입과 구분합니다."
    : "수신된 지표 신호이며 실제 주문·체결 상태와 별개입니다.";
  const v = p.indicator_verdict || {};
  const gate = number(v.checks_ok) && positive(v.checks_total) && v.checks_ok <= v.checks_total
    ? v.checks_ok + "/" + v.checks_total : "미제공";
  const fields = [
    {name:"지표 판단", value:"확신 " + text(p.conviction) + " · 실행 " + (GRADES[p.grade] || "미제공") + "\n" + text(p.grade_why || p.desc || notice,800)},
    {name:"방향 → 강도 → 과열",value:[
      "상위봉 " + tf(h.timeframe) + " · " + text(h.trend) + " · 정배열 " + yesNo(h.aligned),
      "매수·매도 압력 " + (number(s.di_plus) && number(s.di_minus) ? (s.di_plus-s.di_minus).toFixed(1) + " (DI+−DI−)" : "미제공"),
      "추세 강도 ADX " + shown(s.adx) + " · 에너지 " + shown(energy) + " / 기준 " + shown(limit),
      overheat === null ? "과열 판정: 기준 데이터 미제공" : overheat ? "과열: 에너지가 사용자 기준 초과" : "과열: 사용자 기준 이하",
      "거래량 " + shown(s.rel_vol) + "배 · 상위봉 거래량 " + text(m.htf_volume),
    ].join("\n")},
    {name:"4가지 전략 체크 · 규칙 기반 부분 점검", value:strategyChecks(record) + "\n독립 AI 의견이나 전체 전략 합격 판정이 아닙니다."},
    {name:"셋업·펀더멘털 · 지표 제공",value:"셋업 " + text(p.indicator_setup?.stage ?? p.setup_stage) + " · 조건 " + gate
      + "\n" + text(fundamental,600)},
  ];
  if (p.ai_summary) fields.push({name:"SMART 평가 · 지표 제공",value:text(p.ai_summary,800)});
  if (category === "모멘텀" && !ended) fields.push({name:"모멘텀 전용 기준",value:"상태 " + text(p.momentum) + " · SL " + price(p.momentum_sl) + " · TP " + price(p.momentum_tp)});
  if (["관리","청산","추매"].includes(category)) fields.push({name:"지표 포지션 · 계좌와 별개",value:"보유 " + yesNo(pos.held) + " · 보유 봉 " + shown(pos.bars) + " · 분할 " + shown(pos.trim_n) + " · 추매 " + shown(pos.pyramid)
    + "\n트레일링 " + price(pos.trail_sl) + " · 청산 방식 " + text(pos.exit_strategy)});
  return truncateEmbedToDiscordLimit({
    color:COLORS[category], title:text(category + " · " + p.type + " · " + formatInstrumentLabel(p),256),
    description:"**" + text(p.ticker,30) + " · " + tf(p.timeframe) + "**\n" + notice + "\n\u0060\u0060\u0060text\n" + plan.join("\n") + "\n\u0060\u0060\u0060",
    fields, footer:{text:"지표 수신 시점 기준 · 지표 RS는 IBD 등급 아님 · 계좌 보유·체결 정보 아님"},
    ...(validDate(record.receivedAt) ? {timestamp:record.receivedAt} : {})
  });
}

function validSignals(records, now, market, windowMs) {
  const seen = new Set();
  return records.filter(r => r.validation?.ok === true && !r.outcome?.duplicate
    && !["BLOCKED","REJECTED_INVALID"].includes(r.outcome?.decision) && r.payload?.paper_order_test !== true
    && signalMarket(r)?.id === market.id && validDate(r.receivedAt)
    && now-Date.parse(r.receivedAt) >= 0 && now-Date.parse(r.receivedAt) <= windowMs)
    .sort((a,b)=>Date.parse(a.receivedAt)-Date.parse(b.receivedAt)).filter(r=>{
      const key=signalKey(r);
      if(seen.has(key)) return false;
      seen.add(key); return true;
    });
}
function recentSignals(records, now=Date.now(), market=SIGNAL_MARKETS[0]) {
  return validSignals(records,now,market,LIMIT);
}


// These are signal-price observations, not fills or position-weighted portfolio returns.
function performanceCards(records, period="WEEK", now=Date.now(), market=SIGNAL_MARKETS[0]) {
  const days=period==="WEEK" ? 7:30, matching=validSignals(records,now,market,days*86400000);
  const groups=[...new Set(matching.map(r=>timeframe(r.payload.timeframe)))];
  if(!groups.length) return [{color:0x5865F2,title:market.prefix+" "+(period==="WEEK"?"주간":"월간")+" 성과",description:"해당 기간 유효 신호가 없습니다."}];
  return groups.map(group=>{
    const selected=matching.filter(r=>timeframe(r.payload.timeframe)===group);
    const exits=selected.filter(r=>["EXIT_FINAL","EXIT_BREAKOUT","EXIT_CRASH"].includes(code(r)));
    const stats=exits.flatMap(r=>{const f=signalFacts(r);return f.gain===null?[]:[{ticker:f.p.ticker,gain:f.gain}];});
    const wins=stats.filter(s=>s.gain>0),losses=stats.filter(s=>s.gain<0),even=stats.length-wins.length-losses.length;
    const denominator=wins.length+losses.length;
    const avg=a=>a.length?a.reduce((n,s)=>n+s.gain,0)/a.length:null;
    const aw=avg(wins),al=avg(losses);
    return truncateEmbedToDiscordLimit({
      color:0x5865F2,title:market.prefix+" "+(period==="WEEK"?"주간":"월간")+" 신호 성과 · "+tf(group),
      description:"최근 "+days+"일 · 수신 "+selected.length+"건\n최종청산 "+exits.length+"건 · 계산 가능 "+stats.length+"건"
        +"\n승률 "+(denominator?(wins.length/denominator*100).toFixed(1)+"%":"산정 불가")+" ("+wins.length+"/"+denominator+" · 본전 제외)"
        +"\n이익 "+wins.length+" · 손실 "+losses.length+" · 본전 "+even+" · 진입가 누락 등 계산 제외 "+(exits.length-stats.length)
        +"\n평균 이익 "+(aw===null?"산정 불가":aw.toFixed(2)+"%")+" · 평균 손실 "+(al===null?"산정 불가":al.toFixed(2)+"%")
        +"\n평균 손익비 "+(aw!==null&&al!==null?(aw/Math.abs(al)).toFixed(2):"산정 불가")
        +"\n지표 position.entry와 청산 신호가의 단순 비교입니다. 분할매도·추매·수수료·환율을 반영한 거래 전체 수익률이 아닙니다."
        +"\n부분청산·익절고려·진입무효는 최종청산 승패에 합산하지 않습니다.",
      fields:stats.length?[{name:"진입 대비 관측 예시 (최대 10건)",value:stats.slice(0,10).map(s=>text(s.ticker,30)+" "+s.gain.toFixed(2)+"%").join("\n")}]:[],
      footer:{text:"시간봉별 분리 · 중복·테스트 제외 · 실제 계좌 체결 및 자산 수익률과 별개"}
    });
  });
}

module.exports = { US_CHANNELS, signalCategory, signalCard, recentSignals, performanceCards, signalCardComponents, tradingViewChartUrl, truncateEmbedToDiscordLimit, signalFacts, strategyChecks };
