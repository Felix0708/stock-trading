"use strict";

// Same public research scope as the bot. Never fetch model-supplied arbitrary hosts or forward credentials.
const RESEARCH_HOSTS = ["sec.gov","nasdaq.com","nyse.com","federalreserve.gov","bls.gov","bea.gov","treasury.gov","stlouisfed.org","reuters.com","finance.yahoo.com","dart.fss.or.kr","krx.co.kr","bok.or.kr","kosis.kr","jpx.co.jp","boj.or.jp","edinet-fsa.go.jp","e-stat.go.jp"];
function researchUrl(value) {
  const url=new URL(value);
  if(url.protocol!=="https:" || url.username || url.password || url.port || url.href.length>2000
    || !RESEARCH_HOSTS.some(host=>url.hostname===host || url.hostname.endsWith("."+host))) throw Error("공개 자료 조회 범위 밖 주소");
  return url.href;
}
function evidenceText(text) {
  return String(text||"").replace(/<(script|style|nav|header|footer)\b[^>]*>[\s\S]*?<\/\1>/gi," ").replace(/<[^>]+>/g," ")
    .replace(/&#(x[0-9a-f]+|\d+);/gi,(_,n)=>{const code=n[0].toLowerCase()==="x"?parseInt(n.slice(1),16):Number(n);return code<=0x10ffff?String.fromCodePoint(code):" ";})
    .replace(/&(?:nbsp|amp|quot|apos|lt|gt);/g,s=>({"&nbsp;":" ","&amp;":"&","&quot;":"\"","&apos;":"'","&lt;":"<","&gt;":">"}[s]))
    .replace(/\s+/g," ").trim();
}
function sourceContext(evidence,sources=[]) {
  return evidence.slice(0,8).map(e=>{
    const quote=evidenceText(sources.find(s=>s?.url===e.url)?.quote);
    const index=quote.length>=20?e.text.indexOf(quote):-1;
    const start=index<0?0:Math.max(0,index-600);
    return {url:e.url,text:e.text.slice(start,start+4000)};
  });
}
async function readPublic(url,{fetchImpl=fetch,signal=undefined as AbortSignal|undefined}={}) {
  const bounded=signal?AbortSignal.any([signal,AbortSignal.timeout(12000)]):AbortSignal.timeout(12000);
  for(let redirects=0;redirects<4;redirects++) {
    url=researchUrl(url);
    const response=await fetchImpl(url,{redirect:"manual",signal:bounded,headers:{"User-Agent":"Mozilla/5.0","Accept":"text/html,application/json,text/plain,text/csv"}});
    if([301,302,303,307,308].includes(response.status)) {
      const next=response.headers.get("location");await response.body?.cancel();
      if(!next) throw Error("공개 자료 이동 주소 누락");
      url=new URL(next,url).href;continue;
    }
    if(!response.ok) {await response.body?.cancel();throw Error("공개 자료 HTTP "+response.status);}
    if(!/text\/(html|plain|xml|csv)|application\/(json|xml|rss\+xml)/.test(response.headers.get("content-type")||"")) {await response.body?.cancel();throw Error("공개 자료 형식 미지원");}
    const chunks=[];let size=0;
    for await (const chunk of response.body) {size+=chunk.length;if(size>2_000_000) throw Error("공개 자료 크기 초과");chunks.push(Buffer.from(chunk));}
    return {url,text:Buffer.concat(chunks).toString("utf8"),retrievedAt:new Date().toISOString()};
  }
  throw Error("공개 자료 이동 횟수 초과");
}
async function collectSources(sources,options={}) {
  const found=[];
  // Bounded small groups, rather than a burst of requests to a filing provider.
  const unique=[...new Set((Array.isArray(sources)?sources:[]).map(s=>s?.url).filter(u=>typeof u==="string"))].slice(0,8);
  for(let i=0;i<unique.length;i+=2) await Promise.all(unique.slice(i,i+2).map(async url=>{
    try {const result=await readPublic(url,options);found.push({...result,url:researchUrl(url),text:evidenceText(result.text).slice(0,120000)});}
    catch { /* The caller retries research using the successfully fetched evidence. */ }
  }));
  return found;
}
module.exports={RESEARCH_HOSTS,researchUrl,evidenceText,sourceContext,readPublic,collectSources};
