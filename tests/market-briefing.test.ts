"use strict";
const assert=require("node:assert/strict");
const {marketQuote,treasuryRates,newsItems,calendarItems,collectMarketBriefing}=require("../src/research/market-briefing");
const {fullBriefingPrompt,completeFullBriefing}=require("../src/ai/briefing-output");
const now=Date.parse("2026-09-28T14:00:00Z");
const rate='<tr><th>Date</th><th>10 Yr</th><th>2 Yr</th></tr><tr><td>09/25/2026</td><td>4.50</td><td>3.25</td></tr>';
const news='<rss><channel><item><title><![CDATA[Markets rally &amp; bonds decline]]></title><link>https://finance.yahoo.com/news/test</link><pubDate>Mon, 28 Sep 2026 12:00:00 GMT</pubDate></item></channel></rss>';
const calendar='<th>Year 2026</th><tr><td><div class="release-date">September 30</div><small>8:30 AM</small></td><td>News</td><td>GDP release</td></tr>';
async function main(){
  assert(treasuryRates(rate,now).text.includes('2년 3.25%, 10년 4.50%'));
  assert(treasuryRates('Date,"1 Mo","2 Yr","10 Yr"\n09/25/2026,4.00,3.25,4.50\n',now).text.includes('2년 3.25%, 10년 4.50%'));
  assert.throws(()=>treasuryRates(rate,now+10*86400000));
  assert.throws(()=>marketQuote(JSON.stringify({chart:{result:[{meta:{symbol:"OTHER"}}]}}),"TEST","test",now));
  assert.equal(newsItems(news,now).length,1);
  assert.equal(newsItems(news,now-86400000).length,0);
  assert.equal(calendarItems(calendar,"BEA",now).length,1);
  assert.throws(()=>calendarItems(calendar.replace('Year 2026',''),"BEA",now));
  assert.equal(calendarItems(calendar,"BEA",now+7*86400000).length,0);
  let calls=0;
  const read=async url=>{calls++;let text;
    if(url.includes('/chart/'))text=JSON.stringify({chart:{result:[{meta:{symbol:decodeURIComponent(url.split('/chart/')[1].split('?')[0]),regularMarketPrice:123.45,regularMarketTime:now/1000-60}}]}});
    else if(url.includes('treasury'))text=rate;
    else if(url.includes('rss')||url.includes('feeds'))text=news;
    else if(url.includes('bea.gov'))text=calendar;
    else text='<tr><td>Wednesday, September 30, 2026</td><td>08:30 AM</td><td>Employment release</td></tr>';
    return {url,text};};
  const data=await collectMarketBriefing({time:"22:00"},{read,now});
  assert.equal(calls,13);assert.deepEqual(data.missing,[]);
  for(const category of ['시장 ·','금리 ·','뉴스 ·','일정 ·'])assert(data.facts.some(f=>f.text.includes(category)));
  const quotedNews=news.replace('Markets rally &amp; bonds decline','Will markets rally?');
  const title=newsItems(quotedNews,now)[0];
  assert(title.text.includes('?')); // Source headlines may ask questions; generated commentary may not.
  // No releases this week is normal, not an outage. Malformed calendars must not claim "none".
  const noCalendar=await collectMarketBriefing({time:'22:00'},{now,read:async url=>{
    const result=await read(url);
    if(url.includes('bea.gov'))result.text=result.text.replace('September 30','October 30');
    if(url.includes('bls.gov'))result.text=result.text.replace('September 30','October 30');
    return result;
  }});
  assert.equal(noCalendar.missing.length,0);
  assert.equal(noCalendar.facts.filter(f=>f.text.includes('공표 일정 없음')).length,2);
  assert(noCalendar.facts.some(f=>f.text.includes('2026-09-28~2026-10-04')));
  const badCalendar=await collectMarketBriefing({time:'22:00'},{now,read:async url=>
    /bea.gov|bls.gov/.test(url)?{text:'<html>Year 2026 <table><tr><td>changed layout</td></tr></table></html>'}:read(url)});
  assert.equal(badCalendar.missing.length,2);
  assert(!badCalendar.facts.some(f=>f.text.includes('공표 일정 없음')));
  assert(badCalendar.facts.some(f=>f.text.startsWith('금리 ·')));
  const partial=await collectMarketBriefing({time:'22:00'},{now,read:async url=>{
    if(url.includes('treasury'))throw Error('offline');return read(url);
  }});
  assert.equal(partial.missing.length,1);
  assert(partial.facts.some(f=>f.text.startsWith('시장 ·')));
  const unavailable=await collectMarketBriefing({time:'22:00'},{now,read:async()=>{throw Error('offline');}});
  assert.equal(unavailable.facts.length,0);assert.equal(unavailable.missing.length,13);
  assert(unavailable.missing.every(s=>s.includes('조회·검증 실패')));
  assert.throws(()=>newsItems('<html>temporarily unavailable</html>',now),/NEWS_FORMAT/);
  const fs=require('node:fs'),bot=fs.readFileSync(require.resolve('../src/app/bot.ts'),'utf8');
  assert(!bot.includes('createSepaService'));assert(!bot.includes('signalReviewBatcher'));
  assert(!fs.existsSync(require('node:path').join(__dirname,'../src/research/sepa-analysis.ts')));
  assert(!require('../src/discord/us-signal-cards').digestCards);
  const linked=`시장 자료를 해석합니다. [시장 자료](<${data.facts[0].url}>)`;
  const full={facts:[],sections:[linked,'관심 대상과 실제 보유는 구분합니다.','공시 자료를 참고합니다.',linked+' 뉴스와 일정을 해석합니다.'],risks:'반대 시나리오입니다.',conclusion:'독립적인 결론입니다.'};
  const context='최근 실제 신호와 익명 공시 · 참고자료 합성 문맥';
  assert(fullBriefingPrompt(data.facts,'topic',context).includes(context));
  const rendered=await completeFullBriefing(JSON.stringify(full),{...data,context,now,fetchSources:async()=>[],rewrite:async()=>{throw Error('unexpected');}});
  for(const title of ['1. 최근 지표','2. 관심·보유 대상 상태(익명)','3. 최신 공시 요약·원문','4. 뉴스·거시환경'])assert(rendered.includes(title));
  assert(!rendered.includes('Yahoo 최종 관측값'));assert(!rendered.includes('Markets rally'));assert(!rendered.includes('(자료 기준'));
  assert(rendered.includes(linked));assert(rendered.includes('결론: 독립적인 결론'));
  await assert.rejects(()=>completeFullBriefing(JSON.stringify({...full,sections:['[가짜 출처](<https://example.com/fake>)',...full.sections.slice(1)]}),{...data,now,fetchSources:async()=>[],rewrite:async()=>'{bad}'}));
  const actual='The official calendar confirms the upcoming policy discussion.';
  const extra={section:4,text:'정책 논의 일정이 안내되어 있습니다.',url:'https://www.federalreserve.gov/newsevents/calendar.htm',quote:'This is an incorrect quotation that the source does not contain.',asOf:'2026-09-28'};
  let sourceReads=0;
  const fixed=await completeFullBriefing(JSON.stringify({...full,facts:[extra,{...extra,text:'확인되지 않은 999% 상승',quote:actual},{...extra,quote:actual}]}),{...data,context,now,
    fetchSources:async refs=>{if(refs.length)sourceReads++;return refs.map(r=>({url:r.url,text:actual}));},
    rewrite:async prompt=>{assert(prompt.includes(actual));assert(prompt.includes(context));assert(!prompt.includes('999%'));return JSON.stringify({...full,facts:[{...extra,text:'잘못 생성한 999% 사실',quote:actual}]});}});
  assert.equal(sourceReads,1);assert(!fixed.includes(extra.text)); // Evidence is checked internally, not dumped into the narrative.
  assert(!fixed.includes('999%'));assert(fixed.includes('4. 뉴스·거시환경'));
  const scoped={...full,sections:['4시간봉과 향후 5거래일을 구분합니다.',...full.sections.slice(1)]};
  assert((await completeFullBriefing(JSON.stringify(scoped),{...data,now,fetchSources:async()=>[],rewrite:async()=>{throw Error('unexpected');}})).includes('4시간봉'));
  const numericQuote='The verified source records a measurement of 12.34% for this example.';
  assert((await completeFullBriefing(JSON.stringify({...full,facts:[{...extra,quote:numericQuote}],sections:['관측 수치 12.34%를 참고합니다.',...full.sections.slice(1)]}),{...data,now,fetchSources:async()=>[{url:extra.url,text:numericQuote}],rewrite:async()=>{throw Error('unexpected');}})).includes('12.34%'));
  let proseRepairs=0;
  const numericFixed=await completeFullBriefing('bad json',{...data,now,fetchSources:async()=>[],rewrite:async prompt=>{
    proseRepairs++;if(proseRepairs===1)return JSON.stringify({...full,sections:['미확인 가격 999999달러입니다.',...full.sections.slice(1)]});
    assert(prompt.includes('999999'));assert(!prompt.includes('추가 웹 조사'));return JSON.stringify({texts:['가격 조건은 제공된 자료 범위에서 판단합니다.']});
  }});
  assert.equal(proseRepairs,2);assert(!numericFixed.includes('999999'));assert(numericFixed.includes('4. 뉴스·거시환경'));
  // The only citation can be inside the numeric repair paragraph; keep it byte-for-byte.
  const citation=`[시장 자료](<${data.facts[0].url}>)`;
  for(const replacement of ['근거 없는 수치는 제외합니다. {{SOURCE_A}}','출처가 빠졌습니다.','{{SOURCE_A}} {{SOURCE_A}}','{{SOURCE_A}} {{SOURCE_B}}','{{SOURCE_A}} https://example.com/fake']) {
    let repairs=0;
    const repair=()=>completeFullBriefing('bad json',{...data,now,fetchSources:async()=>[],rewrite:async prompt=>{
      if(++repairs===1)return JSON.stringify({...full,sections:[`미확인 999999달러. ${citation}`,'관심 대상 해석','공시 해석','뉴스 해석']});
      assert(prompt.includes('{{SOURCE_A}}'));assert(!prompt.includes(data.facts[0].url));
      return JSON.stringify({texts:[replacement]});
    }});
    if(replacement.startsWith('근거')) {
      const result=await repair();assert(result.includes(citation));assert(!result.includes('999999'));assert(!result.includes('{{SOURCE_'));
    } else await assert.rejects(repair,error=>error.reason==='FULL_SOURCES');
    assert.equal(repairs,2);
  }
  assert((await completeFullBriefing(JSON.stringify({...full,facts:{}}),{...data,now,fetchSources:async()=>[],rewrite:async()=>JSON.stringify(full)})).includes('4. 뉴스·거시환경'));
  await assert.rejects(()=>completeFullBriefing(JSON.stringify({...full,sections:['어떻게 생각하나요?',...full.sections.slice(1)]}),{...data,now,fetchSources:async()=>[],rewrite:async()=>'{bad}'}));
  // Early-January Treasury yield table can still be empty; fall back to prior year cleanly.
  const jan2=Date.parse("2027-01-02T14:00:00Z");
  const janData=await collectMarketBriefing({time:"22:00"},{now:jan2,read:async url=>{
    if(url.includes("field_tdr_date_value=2027")) return {url,text:"<table><tr><th>Date</th><th>10 Yr</th><th>2 Yr</th></tr></table>"};
    if(url.includes("field_tdr_date_value=2026")) return {url,text:'<tr><th>Date</th><th>10 Yr</th><th>2 Yr</th></tr><tr><td>12/31/2026</td><td>4.40</td><td>3.20</td></tr>'};
    if(url.includes('/chart/')) return {url,text:JSON.stringify({chart:{result:[{meta:{symbol:decodeURIComponent(url.split('/chart/')[1].split('?')[0]),regularMarketPrice:100,regularMarketTime:jan2/1000-86400}}]}})};
    if(url.includes('rss')||url.includes('feeds')) return {url,text:news.replace('Mon, 28 Sep 2026','Fri, 01 Jan 2027')};
    if(url.includes('bea.gov')) return {url,text:'<th>Year 2027</th><tr><td><div class="release-date">January 5</div><small>8:30 AM</small></td><td>News</td><td>Trade</td></tr>'};
    return {url,text:'<tr><td>Tuesday, January 5, 2027</td><td>08:30 AM</td><td>JOLTS</td></tr>'};
  }});
  assert.deepEqual(janData.missing,[]);
  assert(janData.facts.some(f=>f.text.includes('2026-12-31')&&f.text.includes('2년 3.20%')));
  console.log('market briefing: sources, timestamps, fixed facts, unavailable data and removed SEPA paths PASS');
}
main().catch(e=>{console.error(e);process.exitCode=1;});
