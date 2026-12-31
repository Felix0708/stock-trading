"use strict";
const {readPublic,evidenceText,researchUrl}=require("./public-evidence");
const DAY=86400000;
const clean=value=>evidenceText(String(value||"").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1"));
const cells=row=>[...row.matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map(m=>clean(m[1]));

function marketQuote(raw,symbol,label,now,maxAgeDays=4) {
  const m=JSON.parse(raw)?.chart?.result?.[0]?.meta;
  if(m?.symbol!==symbol || typeof m.regularMarketPrice!=="number" || !Number.isFinite(m.regularMarketPrice) || m.regularMarketPrice<=0
    || !Number.isFinite(m.regularMarketTime) || m.regularMarketTime*1000>now || now-m.regularMarketTime*1000>maxAgeDays*DAY) throw Error("QUOTE_INVALID");
  const asOf=new Date(m.regularMarketTime*1000).toISOString();
  return {text:`시장 · ${label}: ${m.regularMarketPrice} (${asOf}, Yahoo 최종 관측값·지연 가능)`,asOf};
}
function treasuryRates(raw,now) {
  const rows=raw.includes("<tr")
    ? [...raw.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi)].map(m=>cells(m[0]))
    : String(raw||"").trim().split(/\r?\n/).map(line=>line.split(",").map(cell=>cell.replace(/^"|"$/g,"").trim()));
  const head=rows.find(r=>r.includes("Date")&&r.includes("2 Yr")&&r.includes("10 Yr"));
  if(!head) throw Error("RATE_COLUMNS");
  const records=rows.filter(r=>/^\d{2}\/\d{2}\/\d{4}$/.test(r[0]||""))
    .map(r=>({date:Date.parse(r[0]+" 00:00:00 GMT"),two:r[head.indexOf("2 Yr")],ten:r[head.indexOf("10 Yr")]}))
    .filter(r=>r.date<=now&&now-r.date<=7*DAY&&[r.two,r.ten].every(v=>/^\d+(\.\d+)?$/.test(v)))
    .sort((a,b)=>b.date-a.date);
  if(!records.length) throw Error("RATE_STALE");
  const r=records[0],asOf=new Date(r.date).toISOString();
  return {text:`금리 · 미국 재무부 일별 수익률 ${asOf.slice(0,10)}: 2년 ${r.two}%, 10년 ${r.ten}% (장중 실시간 금리 아님)`,asOf};
}
function newsItems(xml,now) {
  if(!/<rss\b/i.test(xml)||!/<channel\b/i.test(xml)) throw Error("NEWS_FORMAT");
  return [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].map(m=>{
    const field=name=>clean(m[1].match(new RegExp(`<${name}[^>]*>([\\s\\S]*?)<\\/${name}>`,"i"))?.[1]);
    const title=field("title"),date=Date.parse(field("pubDate"));
    if(!title||title.length>300||!Number.isFinite(date)||date>now||now-date>3*DAY) return null;
    try{return {text:`뉴스 · ${title} (발행 ${new Date(date).toISOString()})`,asOf:new Date(date).toISOString(),article:researchUrl(field("link"))};}catch{return null;}
  }).filter(Boolean).slice(0,3);
}
function calendarItems(html,provider,now) {
  const year=provider==="BEA"?html.match(/Year\s+(\d{4})/)?.[1]:null;
  if(provider==="BEA"&&!year) throw Error("CALENDAR_YEAR");
  const today=new Intl.DateTimeFormat("en-CA",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date(now));
  const start=Date.parse(today+"T00:00:00Z");
  const events=[];
  let parsedRows=0;
  for(const match of html.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi)) {
    const row=match[0],c=cells(row);
    const dateText=provider==="BEA"?clean(row.match(/class="release-date"[^>]*>([\s\S]*?)<\//)?.[1])+" "+year:c[0];
    const time=provider==="BEA"?clean(row.match(/<small[^>]*>([\s\S]*?)<\/small>/)?.[1]):c[1];
    const title=c[2],date=Date.parse(dateText+" 00:00:00 GMT");
    if(!title||title.length>250||!/^\d{1,2}:\d{2}\s*[AP]M$/.test(time||"")||!Number.isFinite(date)) continue;
    parsedRows++;
    if(date<start||date>=start+7*DAY) continue;
    events.push({text:`일정 · ${new Date(date).toISOString().slice(0,10)} ${time} 미국 동부시간: ${title} (${provider} 공표 일정)`,asOf:new Date(now).toISOString()});
  }
  if(!parsedRows) throw Error("CALENDAR_FORMAT");
  return events.slice(0,5);
}

function calendarFacts(raw,provider,now) {
  const items=calendarItems(raw,provider,now);
  if(items.length) return items;
  const start=new Intl.DateTimeFormat("en-CA",{timeZone:"America/New_York",year:"numeric",month:"2-digit",day:"2-digit"}).format(new Date(now));
  const end=new Date(Date.parse(start+"T00:00:00Z")+6*DAY).toISOString().slice(0,10);
  return [{text:`일정 · ${provider}: ${start}~${end} 미국 동부 날짜 기준 공표 일정 없음 (정상 조회·표 해석 완료, 다른 기관 일정은 별도)`,asOf:new Date(now).toISOString()}];
}

// Fixed public endpoints only. Normalized API fields are server evidence, not invented page quotations.
async function collectMarketBriefing(clock,{read=readPublic,now=Date.now()}={}) {
  const facts=[],evidence=[],missing=[];
  const add=(url,items)=>{
    evidence.push({url,text:items.map(i=>clean(i.text)).join("\n")});
    for(const item of items) facts.push({text:item.text,quote:clean(item.text),url,asOf:item.asOf});
  };
  const dt=new Date(now), year=dt.getUTCFullYear(), month=dt.getUTCMonth(), day=dt.getUTCDate();
  const asian=new Set(["^KS11","^KQ11","^N225"]);
  const treasuryUrl=y=>`https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${y}/all?type=daily_treasury_yield_curve&field_tdr_date_value=${y}&_format=csv`;
  const blsUrl=y=>`https://www.bls.gov/schedule/${y}/home.htm`;
  const tasks=[
    ...[["^GSPC","S&P500 지수"],["^IXIC","나스닥 종합 지수"],["ES=F","S&P500 선물"],["NQ=F","나스닥100 선물"],["^VIX","VIX 지수"],["DX-Y.NYB","달러인덱스"],["CL=F","WTI 원유 선물 USD"],["KRW=X","달러·원 환율 KRW/USD"],
      ...(clock.time==="16:00"?[["^KS11","코스피 지수"],["^KQ11","코스닥 지수"],["^N225","닛케이 지수"]]:[])].map(([symbol,label])=>({name:label,url:`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=5d&interval=1d`,parse:raw=>[marketQuote(raw,symbol,label,now,asian.has(symbol)?6:4)]})),
    {name:"미국 공식 금리",url:treasuryUrl(year),fallbackUrl:month===0&&day<=7?treasuryUrl(year-1):null,parse:raw=>[treasuryRates(raw,now)]},
    {name:"시장 뉴스",url:"https://finance.yahoo.com/rss/headline?s=%5EGSPC,%5EIXIC&region=US&lang=en-US",parse:raw=>newsItems(raw,now)},
    {name:"연준 발표",url:"https://www.federalreserve.gov/feeds/press_all.xml",parse:raw=>newsItems(raw,now).slice(0,2)},
    {name:"BLS 경제 일정",url:blsUrl(year),nextYearUrl:month===11&&day>=25?blsUrl(year+1):null,parse:raw=>calendarFacts(raw,"BLS",now)},
    {name:"BEA 경제 일정",url:"https://www.bea.gov/news/schedule/full",parse:raw=>calendarFacts(raw,"BEA",now)},
  ];
  for(let i=0;i<tasks.length;i+=3) await Promise.all(tasks.slice(i,i+3).map(async task=>{
    try {
      let url=task.url, items;
      try { const result=await read(url); items=task.parse(result.text); }
      catch (err) {
        if(!task.fallbackUrl) throw err;
        url=task.fallbackUrl;
        const result=await read(url); items=task.parse(result.text);
      }
      if(task.nextYearUrl) {
        try {
          const nextRes=await read(task.nextYearUrl);
          const nextItems=calendarItems(nextRes.text,"BLS",now);
          if(nextItems.length) {
            const currentReal=items.filter(x=>!x.text.includes("공표 일정 없음"));
            items=[...currentReal,...nextItems].slice(0,5);
            add(task.nextYearUrl,nextItems);
            if(!currentReal.length) return;
            items=currentReal;
          }
        } catch { /* Next-year BLS page may not be published yet; keep current year. */ }
      }
      if(!items.length) missing.push(task.name+": 조회 범위 내 항목 없음");else add(url,items);
    }
    catch {missing.push(task.name+": 원자료 조회·검증 실패");}
  }));
  // Promise completion order must not change the published section order.
  const order=["시장","금리","뉴스","일정"];
  facts.sort((a,b)=>order.indexOf(a.text.split(" · ")[0])-order.indexOf(b.text.split(" · ")[0])||a.text.localeCompare(b.text));
  // A missing source is not a missing market: retain verified facts and label gaps.
  // Even a total public-source outage leaves the caller's broker snapshot and explicit gaps available.
  return {facts,evidence,missing,prompt:facts.map(f=>f.text).join("\n")};
}
module.exports={marketQuote,treasuryRates,newsItems,calendarItems,collectMarketBriefing};
