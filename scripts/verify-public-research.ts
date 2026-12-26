"use strict";
// Explicit opt-in live smoke: public information only; no .env, account, Discord, order or database access.
const {spawn}=require("node:child_process");
const path=require("node:path");
const {readPublic,evidenceText}=require("../src/research/public-evidence");
const {runAgyModels,parseAgyJson,safeAiError,CODEX_FALLBACK_MODEL,codexFallbackArgs,parseCodexJsonl,fallbackModelChain}=require("../src/ai/agy-runner");
const {briefingPrompt,completeBriefing,fullBriefingPrompt,completeFullBriefing}=require("../src/ai/briefing-output");
const {collectMarketBriefing}=require("../src/research/market-briefing");

async function main() {
  if(!process.argv.includes("--live-public")) {
    console.error("Use --live-public to opt in to public HTTP and AI quota use");
    process.exitCode=1;return;
  }
  const full=process.argv.includes("--full");
  const sourceOnly=process.argv.includes("--source-only");
  const env=Object.fromEntries(["PATH","HOME","TMPDIR","LANG","LC_ALL","SHELL","TERM","USER","LOGNAME","AGY_HOME","SSL_CERT_FILE","HTTPS_PROXY","HTTP_PROXY","NO_PROXY"].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  const models=[];
  const deadline=Date.now()+(full?360000:120000),unavailableUntil=new Map();
  const generate=prompt=>{
    const remaining=deadline-Date.now();
    if(remaining<=0) throw Error("AI verification timeout");
    const chain=fallbackModelChain(process.env.AGY_MODEL||"Gemini Carbon (Medium)",(process.env.AGY_FALLBACK_MODELS||"Claude Opus 5.5 (Medium)").split(",").map(v=>v.trim()).filter(Boolean));
    return runAgyModels({models:chain,timeoutMs:full?240000:90000,totalTimeoutMs:remaining,unavailableUntil,
      parseOutput:(output,model)=>model===CODEX_FALLBACK_MODEL?parseCodexJsonl(output):parseAgyJson(output),
      onAttempt:attempt=>console.log(JSON.stringify(attempt)),
      launch:(model,timeout)=>{
        models.push(model);console.log("model-start: "+model);
        const options={cwd:path.resolve(__dirname,"../.codex-chat"),env,stdio:["ignore","pipe","pipe"] as any};
        if(model===CODEX_FALLBACK_MODEL){
          const child=spawn("codex",codexFallbackArgs(),{...options,stdio:["pipe","pipe","pipe"]});
          child.stdin.on("error",()=>{});child.stdin.end(prompt);return child;
        }
        return spawn("agy",["--model",model,"--mode","plan","--disable-slash-commands","--output-format","stream-json","--print-timeout",`${Math.max(1,Math.floor((timeout-10000)/1000))}s`,"--print",prompt],options);
      }});
  };
  if(full){
    const data=await collectMarketBriefing({time:"22:00"});
    const context="공개자료 검증 실행입니다. 계좌·보유·신호·Stock-Briefing 공시 자료는 이 실행에 제공하지 않았습니다. 미제공을 미보유·공시 없음으로 표현하지 마세요.";
    const topic=sourceOnly ? "서버가 제공한 공개 시장 자료만으로 네 장 브리핑을 완성하세요. 도구 호출·추가 조사는 하지 마세요."
      : "현재 공개 시장 자료로 네 장 브리핑을 완성하세요. 추가 공개 원문을 최소 한 곳 직접 읽고 facts에 정확한 인용과 출처를 추가하세요. 로컬 파일·터미널·코드 조사와 주문 실행은 필요하지 않습니다.";
    console.log(JSON.stringify({publicSources:data.evidence.length,publicFacts:data.facts.length,missing:data.missing}));
    const raw=await generate(fullBriefingPrompt(data.facts,topic,context,sourceOnly));
    const result=await completeFullBriefing(raw,{...data,context,topic,rewrite:generate,...(sourceOnly?{fetchSources:async()=>[]} : {}),onValidation:event=>console.log(JSON.stringify({validation:event}))});
    if(!result.includes("4. 뉴스·거시환경")||!result.includes("결론:"))throw Error("Full briefing output incomplete");
    console.log(JSON.stringify({groundedFullBriefing:true,characters:result.length,models,discordSent:false,ordersSubmitted:false}));
    console.log(result);
    return;
  }
  const source=await readPublic("https://www.federalreserve.gov/aboutthefed.htm");
  const evidence={...source,text:evidenceText(source.text)};
  console.log("public-source: OK");
  // Use the substantive paragraph, not twenty kilobytes of navigation boilerplate.
  const start=evidence.text.indexOf("The Federal Reserve System");
  const excerpt=evidence.text.slice(Math.max(0,start),Math.max(0,start)+3500);
  const raw=await generate(briefingPrompt("공개자료 경로 점검용입니다. 시장 전망을 만들지 말고 연준의 역할에 대한 간단한 사실 한 개와 해석을 작성하세요. 아래는 서버에서 방금 읽은 실제 자료입니다. 숫자 없는 원문 한 문장을 정확히 quote로 쓰고 한국어로 설명하세요. asOf는 오늘 날짜(자료 조회 기준)입니다. 도구·웹 검색 없이 아래 자료만 사용하세요.\n"+JSON.stringify({url:source.url,text:excerpt})));
  console.log("model-response: OK");
  const result=await completeBriefing(raw,{fetchSources:async()=>[evidence],rewrite:generate});
  console.log(JSON.stringify({sourceFetched:true,groundedBriefing:result.includes("4. 결론"),models,discordSent:false,ordersSubmitted:false}));
}
main().catch(error=>{console.error(safeAiError(error));process.exitCode=1;});
