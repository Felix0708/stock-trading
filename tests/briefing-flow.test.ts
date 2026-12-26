"use strict";
const assert=require("node:assert/strict");
const fs=require("node:fs");
const vm=require("node:vm");
const {stripTypeScriptTypes}=require("node:module");
const {briefingPrompt,completeBriefing,fullBriefingPrompt,completeFullBriefing}=require("../src/ai/briefing-output");
const code=stripTypeScriptTypes(fs.readFileSync(require.resolve("../src/app/bot.ts"),"utf8"));
const extract=(name,next)=>code.slice(code.indexOf(`function ${name}(`),code.indexOf(`function ${next}(`)).replace(/async\s*$/,"");
const snapshot="합성 ETF TEST 현재가 123.45 (1.25%) / 당일 121.00~124.00";
const answer=JSON.stringify({facts:[{text:"합성 ETF TEST 현재가는 123.45입니다.",quote:snapshot,url:"provided-context",asOf:"2026-09-28"}],interpretation:"ETF 자료이며 선물 가격은 아닙니다.",risks:"장중 변동에 유의합니다.",conclusion:"추가 지표와 함께 관찰합니다."});
const now=()=>Date.parse("2026-09-28T14:00:00Z");
async function main() {
  let calls=0,rewrites=0,fetches=0;
  const sent=[],runs={},channel={id:"synthetic",name:"시장-브리핑",send:async text=>sent.push(text)};
  const sandbox:any={console,Date,Map,Set,PERSONAS:[{id:"test",name:"test"}],AUTO_BRIEFING_CHANNEL:channel.name,DEFAULT_AI_PROFILE:{},BRIEFING_AI_PROFILE:{},
    conversationVersion:()=>0,groupDiscussionChannels:new Set(),currentMarketContext:async()=>"신호 문맥만 존재",process:{env:{}},
    clients:new Map(),lastResponderByChannel:new Map(),state:{reviewedResearch:{},scheduledRuns:runs,sessions:{}},
    briefingPrompt,fullBriefingPrompt,completeFullBriefing,withTyping:async(_channel,work)=>work(),runAi:async(_persona,prompt)=>{calls++;assert(prompt.includes(snapshot));return answer;},
    completeBriefing:async(raw,options)=>completeBriefing(raw,{...options,now,fetchSources:async sources=>{fetches++;assert.equal(sources.length,0);return [];},rewrite:async prompt=>{rewrites++;return options.rewrite(prompt);}}),
    sendChunks:async(_channel,text)=>sent.push(text),saveState:()=>{},safeAiError:()=>"safe error",
    AUTO_BRIEFING_ENABLED:true,briefingInProgress:false,AUTO_BRIEFING_WEEKDAYS_ONLY:true,AUTO_BRIEFING_TIMES:["22:00"],AI_TIMEOUT_MS:300000,AUTO_BRIEFING_TIMEZONE:"Asia/Seoul",
    zonedClock:()=>({date:"2026-09-28",time:"22:00",weekday:"Mon"}),findBriefingChannel:()=>channel,
    briefingSourceContext:async()=>({prompt:snapshot,fallback:"synthetic fallback"}),sessionKey:()=>"synthetic",scheduledTopic:()=>"synthetic public briefing",
  };
  vm.createContext(sandbox);
  vm.runInContext("async "+extract("runGroupDiscussion","zonedClock")+extract("dueBriefingTime","checkScheduledBriefing")+"async "+extract("checkScheduledBriefing","startBriefingScheduler"),sandbox);
  // Production scheduler -> supplied snapshot -> generation -> strict validation -> Discord -> completion.
  assert.equal(await sandbox.checkScheduledBriefing(new Date(now())),true);
  assert.equal(calls,1);assert.equal(rewrites,0);assert.equal(fetches,1);
  assert(sent.some(text=>text.includes("4. 결론")&&text.includes("123.45")));
  assert.equal(runs["2026-09-28|22:00"].status,"COMPLETED");
  assert.equal(await sandbox.checkScheduledBriefing(new Date(now())),false);
  delete runs["2026-09-28|22:00"];
  sandbox.briefingSourceContext=async()=>({prompt:snapshot,facts:JSON.parse(answer).facts});
  let repairCalls=0;
  sandbox.runAi=async(_persona,prompt)=>{
    repairCalls++;assert(prompt.includes(snapshot));
    const packet=JSON.parse(answer);packet.facts[0].text="잘못된 값 999%";
    return JSON.stringify(packet);
  };
  const before=sent.length;
  assert.equal(await sandbox.checkScheduledBriefing(new Date(now())),true);
  assert.equal(repairCalls,2);assert.equal(rewrites,1);
  assert(sent.slice(before).some(text=>text.includes("4. 결론")&&text.includes("123.45")));
  assert(!sent.slice(before).some(text=>text.includes("999%")));
  // Scheduled source-first path validates facts internally and publishes the authored narrative.
  delete runs["2026-09-28|22:00"];
  sandbox.briefingSourceContext=async()=>({prompt:snapshot,facts:JSON.parse(answer).facts,evidence:[],notes:"합성 자료 조회 범위"});
  let suppliedCalls=0;
  sandbox.runAi=async(_persona,prompt)=>{suppliedCalls++;assert(prompt.startsWith("종합 시장 브리핑입니다."));assert(prompt.includes('신호 문맥만 존재'));return JSON.stringify({facts:[],sections:['합성 ETF는 123.45입니다. 선물과 구분해서 판단합니다.','관심 대상 해석','공시 해석','뉴스 해석'],risks:'자료의 한계','conclusion':'독립적인 결론'});};
  const beforeSupplied=sent.length;
  assert.equal(await sandbox.checkScheduledBriefing(new Date(now())),true);
  assert.equal(suppliedCalls,1);
  assert(sent.slice(beforeSupplied).some(text=>text.includes("123.45")&&text.includes("합성 자료 조회 범위")));
  assert(sent.slice(beforeSupplied).some(text=>text.includes("2. 관심·보유 대상 상태(익명)")&&text.includes("3. 최신 공시 요약·원문")&&text.includes("4. 뉴스·거시환경")));
  // A denied optional tool discards that answer, then drafts once from existing evidence only.
  const suppliedGenerate=sandbox.runAi;
  let recoveryCalls=0;
  sandbox.runAi=async(_persona,prompt)=>{
    recoveryCalls++;
    if(recoveryCalls===1)throw Object.assign(Error("tool denied"),{code:"AI_PERMISSION_DENIED",permissionScope:"TOOL"});
    assert(prompt.includes("모든 도구 호출·웹 검색·추가 자료 조회를 하지 마세요"));
    assert(!prompt.includes("공개 원문에서 보완하고"));
    assert(prompt.includes(snapshot));
    return suppliedGenerate(_persona,prompt.slice(prompt.indexOf("종합 시장 브리핑입니다.")));
  };
  const recoveryStart=sent.length;
  delete runs["2026-09-28|22:00"];
  await sandbox.checkScheduledBriefing(new Date(now()));
  assert.equal(recoveryCalls,2);
  assert.equal(runs["2026-09-28|22:00"].status,"COMPLETED");
  assert(sent.slice(recoveryStart).some(text=>text.includes("4. 뉴스·거시환경")&&text.includes("추가 조사는 완료하지 못해")));
  assert(!sent.slice(recoveryStart).some(text=>text.includes("실제 웹 읽기 권한")));
  for(const permissionScope of [undefined,"TOOL"]) {
    let rejectedCalls=0;
    sandbox.runAi=async()=>{rejectedCalls++;throw Object.assign(Error("denied"),{code:"AI_PERMISSION_DENIED",permissionScope});};
    const from=sent.length;
    assert.equal(await sandbox.runGroupDiscussion({channel},"test",{briefingFacts:JSON.parse(answer).facts,briefingEvidence:[]}),0);
    assert.equal(rejectedCalls,permissionScope ? 2 : 1); // No provider-auth bypass, no infinite tool retry.
    assert(!sent.slice(from).some(text=>text.includes("4. 뉴스·거시환경")));
  }
  sandbox.briefingSourceContext=async()=>({prompt:snapshot,fallback:"synthetic fallback"});
  const validationStart=sent.length;
  sandbox.runAi=async()=>{throw Object.assign(Error('validation'),{code:'BRIEFING_VALIDATION',reason:'FULL_SOURCES'});};
  await sandbox.runGroupDiscussion({channel},'test');
  assert(sent.slice(validationStart).some(text=>text.includes('수치·출처 검증을 통과하지 못했습니다')));
  assert(!sent.slice(validationStart).some(text=>text.includes('지연')));
  const sourcesSandbox:any={getDomesticKiwoomClient:()=>({getDomesticMarketClose:async()=>({date:'20261014',markets:[]})})};
  vm.createContext(sourcesSandbox);
  vm.runInContext(extract('formatDomesticCloseSnapshot','domesticCloseContext')+'async '+extract('domesticCloseContext','formatUsMarketSnapshot'),sourcesSandbox);
  const domestic=await sourcesSandbox.domesticCloseContext({date:'2026-10-14'});
  assert(domestic.fallback.includes('완성된 AI 브리핑은 아닙니다'));
  assert(!domestic.prompt.includes('환산환율')); // No account cash lookup dependency or valuation FX in market data.
  // Failure notice is not a briefing; bounded retry prevents spending quota every five minutes forever.
  delete runs["2026-09-28|22:00"];
  sandbox.runGroupDiscussion=async()=>0;
  await assert.rejects(sandbox.checkScheduledBriefing(new Date(now())));
  assert.equal(runs["2026-09-28|22:00"].status,"FAILED");
  assert.equal(runs["2026-09-28|22:00"].attempts,1);
  assert(sent.includes("synthetic fallback"));
  runs["2026-09-28|22:00"].failedAt="2000-01-01";
  await assert.rejects(sandbox.checkScheduledBriefing(new Date(now())));
  runs["2026-09-28|22:00"].failedAt="2000-01-01";
  assert.equal(runs["2026-09-28|22:00"].attempts,2);
  assert.equal(await sandbox.checkScheduledBriefing(new Date(now())),false);
  runs["2026-09-28|22:00"].retryRequested=true;
  await assert.rejects(sandbox.checkScheduledBriefing(new Date(now())));
  assert.equal(runs["2026-09-28|22:00"].attempts,3);
  assert.equal(runs["2026-09-28|22:00"].retryRequested,undefined);
  runs["2026-09-28|22:00"].failedAt="2000-01-01";
  assert.equal(await sandbox.checkScheduledBriefing(new Date(now())),false);
  // A retry announcement is not a claim that recovery already succeeded.
  delete runs["2026-09-28|22:00"];
  sandbox.zonedClock=()=>({date:"2026-09-28",time:"22:06",weekday:"Mon"});
  const retryStart=sent.length;
  sandbox.runGroupDiscussion=async()=>1;
  assert.equal(await sandbox.checkScheduledBriefing(new Date(now())),true);
  assert(sent.slice(retryStart).some(text=>text.includes("미완료 시장 브리핑 재시도")&&text.includes("아직 작성 완료는 아닙니다")));
  assert(!sent.slice(retryStart).some(text=>text.includes("지연 복구")));
  // Unexpected drafting/context errors still deliver the verified source snapshot; never mark complete.
  delete runs["2026-09-28|22:00"];
  sandbox.runGroupDiscussion=async()=>{throw Error('context unavailable');};
  const contextFailureStart=sent.length;
  await assert.rejects(sandbox.checkScheduledBriefing(new Date(now())),/context unavailable/);
  assert.equal(runs["2026-09-28|22:00"].status,"FAILED");
  assert(sent.slice(contextFailureStart).includes("synthetic fallback"));
  console.log("briefing flow OK: shared evidence, one generation, publication, truthful completion, bounded retry");
}
main().catch(error=>{console.error(error);process.exitCode=1;});
