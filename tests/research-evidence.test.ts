"use strict";
const assert=require("node:assert/strict");
const {researchUrl,evidenceText,readPublic}=require("../src/research/public-evidence");
const {renderGroundedBriefing,completeBriefing}=require("../src/ai/briefing-output");
const {safeAiError,runAgyModels}=require("../src/ai/agy-runner");
const {EventEmitter}=require("node:events");
const now=Date.parse("2026-09-25T23:00:00Z"),url="https://www.federalreserve.gov/synthetic.htm";
const quote="The synthetic rate remained at 4.25% for this reporting period.";
const evidence=[{url,text:quote,retrievedAt:new Date(now).toISOString()}];
const brief=()=>({facts:[{url,quote,text:"합성 금리는 4.25%로 유지됐습니다.",asOf:"2026-09-25"}],interpretation:"변화 없는 금리로 해석합니다.",risks:"다음 발표에서 달라질 수 있습니다.",conclusion:"추가 발표를 확인합니다."});
for(const bad of ["https://127.0.0.1/x","http://sec.gov/x","https://sec.gov.evil.test/x","https://user:pass@sec.gov/x","https://sec.gov:8443/x"]) assert.throws(()=>researchUrl(bad));
assert.equal(researchUrl(url),url);
assert.equal(evidenceText('<script>bad()</script><b>A&amp;B</b>  25%'),"A&B 25%");
assert.match(renderGroundedBriefing(brief(),evidence,"",now),/4.25%/);
assert.throws(()=>renderGroundedBriefing(brief(),[],"",now));
const fake=brief();fake.facts[0].text="금리 999%";assert.throws(()=>renderGroundedBriefing(fake,evidence,"",now));
const fakeQuote=brief();fakeQuote.facts[0].quote="Invented statement about the interest rate.";assert.throws(()=>renderGroundedBriefing(fakeQuote,evidence,"",now));
const inventedInterpretation=brief();inventedInterpretation.interpretation="성장률 100%";assert.throws(()=>renderGroundedBriefing(inventedInterpretation,evidence,"",now));
const formatted=brief();formatted.facts[0].quote="Synthetic ETF TEST traded at 1,234.00 with a 1.20% gain.";formatted.facts[0].text="합성 ETF 가격은 1234, 상승률은 1.2%입니다.";
assert.match(renderGroundedBriefing(formatted,[{url,text:formatted.facts[0].quote}],"",now),/1.2%/);
for(const wrong of ["12.0%","1.2배","12340"]) {const bad=structuredClone(formatted);bad.facts[0].text=wrong;assert.throws(()=>renderGroundedBriefing(bad,[{url,text:bad.facts[0].quote}],"",now));}
assert(!safeAiError(Error("secret=PRIVATE_SENTINEL /private/token")).includes("PRIVATE_SENTINEL"));

async function main() {
  let redirects=0;
  await assert.rejects(readPublic(url,{fetchImpl:async()=>{redirects++;return new Response(null,{status:302,headers:{location:"http://127.0.0.1/secret"}});}}));
  assert.equal(redirects,1);
  let rewrites=0;
  const recovered=await completeBriefing(JSON.stringify(fake),{now:()=>now,fetchSources:async()=>evidence,rewrite:async()=>{rewrites++;return JSON.stringify(brief());}});
  assert.equal(rewrites,1);assert.match(recovered,/4.25%/);assert(!recovered.includes("999%"));
  const diagnostics=[];
  await assert.rejects(completeBriefing(JSON.stringify(fake),{now:()=>now,fetchSources:async()=>evidence,
    rewrite:async prompt=>{assert(prompt.includes("FACT_NUMBERS"));assert(prompt.includes('근거에 없는 숫자 표기: ["999%"]'));assert(prompt.includes("기존 초안"));return JSON.stringify(fake);},
    onValidation:event=>diagnostics.push(event)}),e=>e.code==="BRIEFING_VALIDATION");
  assert.deepEqual(diagnostics,[{phase:"initial",reason:"FACT_NUMBERS",index:0},{phase:"repair",reason:"FACT_NUMBERS",index:0}]);
  assert(!JSON.stringify(diagnostics).includes("999"));
  const withNull=brief();withNull.facts=[null];
  assert.match(await completeBriefing(JSON.stringify(withNull),{now:()=>now,fetchSources:async()=>evidence,rewrite:async()=>JSON.stringify(brief())}),/4.25%/);
  for(const malformed of ["not JSON",'{"facts":{}}','{"facts":null}']) {
    assert.match(await completeBriefing(malformed,{now:()=>now,fetchSources:async()=>evidence,rewrite:async()=>JSON.stringify(brief())}),/4.25%/);
  }
  let lockedCalls=0;
  const locked=await completeBriefing(JSON.stringify(fake),{now:()=>now,fetchSources:async()=>evidence,suppliedFacts:brief().facts,
    rewrite:async prompt=>{lockedCalls++;assert(prompt.includes("사실·출처·인용은 서버에서 그대로 게시"));
      return JSON.stringify({...brief(),facts:[{text:"invented 999%",quote:"wrong quote"}]});}});
  assert.equal(lockedCalls,1);assert.match(locked,/4.25%/);assert(!locked.includes("999%"));
  // A bad supplied fact is not trusted merely because it came through the server argument.
  const ungrounded=structuredClone(brief());ungrounded.facts[0].quote="No such quotation exists in the fetched evidence.";
  await assert.rejects(completeBriefing(JSON.stringify(ungrounded),{now:()=>now,fetchSources:async()=>evidence,suppliedFacts:ungrounded.facts,rewrite:async()=>JSON.stringify(ungrounded)}));
  // An abort releases the process, never launches another provider, and does not publish late output.
  const controller=new AbortController();let launches=0,kills=0;
  const promise=runAgyModels({models:["first","second"],timeoutMs:1000,signal:controller.signal,launch:()=>{
    launches++;const child:any=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();
    child.kill=()=>{kills++;setTimeout(()=>child.emit("close",143),0);};return child;
  }});
  controller.abort(Object.assign(Error("synthetic timeout"),{code:"AI_TIMEOUT"}));
  await assert.rejects(promise);assert.equal(launches,1);assert.equal(kills,1);
  console.log("research evidence OK: actual-source quotes, numeric grounding, SSRF guard, briefing repair, process cancellation");
}
main().catch(error=>{console.error(error);process.exitCode=1;});
