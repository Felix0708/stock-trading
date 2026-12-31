"use strict";
const assert=require("node:assert/strict");
const {EventEmitter}=require("node:events");
const {agyNativeFailure,safeAiError,runAgyModels,parseAgyJson,parseCodexJsonl,codexFallbackArgs,CODEX_FALLBACK_MODEL,fallbackModelChain,shouldFallbackToNextModel}=require("../src/ai/agy-runner");
const {briefingPrompt,validateBriefing}=require("../src/ai/briefing-output");

for(const raw of ["","{}","plain output",JSON.stringify({type:"tool_result",content:"not final"}),JSON.stringify({summary:"progress"})]) assert.equal(parseAgyJson(raw).text,"");
assert.equal(parseAgyJson(JSON.stringify({response:"answer"})).text,"answer");
assert.equal(parseAgyJson('{"type":"assistant","text":"partial"}\n{"error":"stream was interrupted"}').text,"");
assert.equal(parseAgyJson('{"status":"interrupted","response":"partial, not final"}').text,"");
assert.equal(parseAgyJson('{"status":"SUCCESS","response":"unverified answer","denied_actions":[{"action":"read_url(example.test)"}]}').code,"AI_PERMISSION_DENIED");
assert.equal(parseAgyJson('{"status":"SUCCESS","response":"unverified answer","denied_actions":[{"action":"run_command(private command)"}]}').permissionScope,"TOOL");
assert(!JSON.stringify(parseAgyJson('{"status":"SUCCESS","denied_actions":["private command"]}')).includes("private command"));
assert.equal(parseAgyJson('{"event":"result","result":{"status":"SUCCESS","response":"valid final"}}').text,"valid final");
assert.equal(parseAgyJson('{"event":"step_update","response":"not final"}').text,"");
assert.equal(parseAgyJson('{"event":"result","result":{"status":"TIMED_OUT","response":"not final"}}').text,"");
assert.equal(parseAgyJson('{"event":"result","result":{"response":"missing success status"}}').text,"");
assert.match(parseAgyJson('{"event":"result","result":{"status":"ERROR","response":"INTERNAL(code 500): Internal error encountered"}}').error,/500/);
assert(shouldFallbackToNextModel(Error(parseAgyJson('{"event":"result","result":{"status":"TIMEOUT","response":"unfinished research"}}').error)));
assert.equal(parseAgyJson('{"event":"result","result":{"status":"SUCCESS","response":"not verified","denied_actions":["read_url"]}}').code,"AI_PERMISSION_DENIED");
assert.equal(parseAgyJson('{"response":"answer"}\n{"type":"tool_result","content":"later tool"}').text,"answer");
const codexAnswer='{"type":"item.completed","item":{"type":"agent_message","text":"Sol answer"}}\n{"type":"turn.completed","usage":{}}';
assert.equal(parseCodexJsonl(codexAnswer).text,"Sol answer");
assert.equal(CODEX_FALLBACK_MODEL,"codex");
for(const bad of ["",'{}',codexAnswer.split("\n")[0],codexAnswer+'\n{"type":"turn.failed","error":{"message":"quota exceeded"}}','{"type":"item.completed","item":{"type":"command_execution","text":"not an answer"}}\n{"type":"turn.completed"}']) assert.equal(parseCodexJsonl(bad).text,"");
assert.deepEqual(fallbackModelChain("Gemini",["Opus","Gemini",CODEX_FALLBACK_MODEL,"Opus"]),["Gemini","Opus",CODEX_FALLBACK_MODEL]);
assert.deepEqual(fallbackModelChain(CODEX_FALLBACK_MODEL,["Gemini","Opus",CODEX_FALLBACK_MODEL]),[CODEX_FALLBACK_MODEL,"Gemini","Opus"]);
assert.deepEqual(codexFallbackArgs(["/tmp/synthetic.png"]),["exec","--config",'model_reasoning_effort="medium"',"--json","--ephemeral","--skip-git-repo-check","--ignore-rules","--ignore-user-config","--disable","shell_tool","--sandbox","read-only","--config",'web_search="live"',"--image","/tmp/synthetic.png","-"]);
assert.equal(shouldFallbackToNextModel(Error("authentication denied: quota lookup unavailable")),false);
assert.equal(shouldFallbackToNextModel(Object.assign(Error("timeout"),{code:"AI_PERMISSION_DENIED"})),false);
assert.equal(shouldFallbackToNextModel(Error("503 Service Unavailable")),true);
const nativeQuota="I0927 22:31:10.674383 516 run.go:395] Run: attempt 1 failed (RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 3h4m5s.)";
assert.equal(agyNativeFailure(nativeQuota).retryAfterMs,11045000);
assert.equal(agyNativeFailure('tool content: '+nativeQuota),null);
assert.equal(agyNativeFailure(nativeQuota.replace('RESOURCE_EXHAUSTED (code 429)','PERMISSION_DENIED (code 403)')).code,"AI_PERMISSION_DENIED");
assert.match(safeAiError(Object.assign(Error("timeout"),{code:"AI_TIMEOUT",attempts:[{outcome:"QUOTA"},{outcome:"TIMEOUT"}]})),/일부 AI 모델의 이용 한도/);
const brief="1. 확인된 사실\n자료 2026-09-27 [출처](https://example.test/source)\n2. 해석\n조건부 상승 해석\n3. 반대 근거·위험\n금리 상승 때 무효\n4. 결론\n조건을 확인하며 관찰합니다.";
assert.equal(validateBriefing(brief),brief);
assert(validateBriefing(brief.replace("https://example.test/source","https://example.test/source?date=2026-09-27")));
for(const bad of ["",brief+"\n어떻게 보십니까?",brief+"<@123>",brief.replace("https://example.test/source","출처 없음"),"출처 https://example.test"]) assert.throws(()=>validateBriefing(bad));
assert.match(briefingPrompt("synthetic topic"),/토론·대화 요청이 아닙니다/);

async function main() {
  // Shared AI lanes remain covered after retiring the unused signal-review batcher.
  const {createAiQueue}=require("../src/ai/work-queue");
  const background=createAiQueue(),interactive=createAiQueue(),order=[];
  let release;
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const active=background(async()=>{order.push("active");await gate;});
  await Promise.resolve();
  const failed=assert.rejects(background(async()=>{order.push("retry");throw Error("synthetic");},3));
  const fresh=background(async()=>{order.push("fresh");},1);
  const briefing=background(async()=>{order.push("briefing");},0);
  await interactive(async()=>{order.push("interactive");});
  assert.deepEqual(order,["active","interactive"]);
  release();await Promise.all([active,failed,fresh,briefing]);
  await background(async()=>{order.push("recovered");});
  assert.deepEqual(order,["active","interactive","briefing","fresh","retry","recovered"]);
  const started=[],finished=[],children=[];
  const fake=()=>{const c:any=new EventEmitter();c.stdout=new EventEmitter();c.stderr=new EventEmitter();c.kill=()=>{setTimeout(()=>c.emit("close",143),1);};children.push(c);return c;};
  const chain=fallbackModelChain("Gemini",["Opus"]),attempts=[];
  assert.equal(await runAgyModels({models:chain,timeoutMs:100,
    parseOutput:(output,model)=>model===CODEX_FALLBACK_MODEL?parseCodexJsonl(output):parseAgyJson(output),
    launch:model=>{attempts.push(model);const c=fake();setTimeout(()=>{
      if(model===CODEX_FALLBACK_MODEL) {c.stdout.emit("data",codexAnswer);c.emit("close",0);}
      else {c.stderr.emit("data","429 quota exceeded");c.emit("close",1);}
    },1);return c;}}),"Sol answer");
  assert.deepEqual(attempts,chain);
  const cooldown=new Map(),quotaAttempts=[];
  const earlyAttempts=[];
  assert.equal(await runAgyModels({models:["busy","good"],timeoutMs:100,launch:model=>{
    earlyAttempts.push(model);const c=fake();setTimeout(()=>{if(model==="busy"){
      c.stderr.emit("data",nativeQuota.slice(0,50));c.stderr.emit("data",nativeQuota.slice(50)+'\n');
    }else{c.stdout.emit("data",'{"response":"finished"}');c.emit("close",0);}},1);return c;
  }}),"finished");
  assert.deepEqual(earlyAttempts,["busy","good"]);
  const quotaRun=()=>runAgyModels({models:["quota-model","available-model"],timeoutMs:100,unavailableUntil:cooldown,launch:model=>{
    quotaAttempts.push(model);const c=fake();setTimeout(()=>{c.stdout.emit("data",model==="quota-model"?'{"error":"429 quota exceeded"}':'{"response":"ok"}');c.emit("close",0);},1);return c;
  }});
  assert.equal(await quotaRun(),"ok");assert.equal(await quotaRun(),"ok");
  assert.deepEqual(quotaAttempts,["quota-model","available-model","available-model"]);
  const concurrentQuota=new Map(),concurrentCalls=[];
  assert.equal(await runAgyModels({models:["first","quota","last"],timeoutMs:100,unavailableUntil:concurrentQuota,launch:model=>{
    concurrentCalls.push(model);const c=fake();setTimeout(()=>{
      if(model==="first")concurrentQuota.set("quota",Date.now()+60000);
      c.stdout.emit("data",model==="first"?'{"error":"503 unavailable"}':'{"response":"recovered"}');c.emit("close",0);
    },1);return c;
  }}),"recovered");assert.deepEqual(concurrentCalls,["first","last"]);
  cooldown.set("quota-model",Date.now()-1);await quotaRun();assert.equal(quotaAttempts.at(-2),"quota-model");
  await assert.rejects(runAgyModels({models:["quota-model"],timeoutMs:100,unavailableUntil:cooldown,launch:()=>{throw Error("must not launch");}}),/quota/);
  attempts.length=0;
  assert.equal(await runAgyModels({models:chain,timeoutMs:100,launch:model=>{
    attempts.push(model);const c=fake();setTimeout(()=>{c.stdout.emit("data",'{"response":"primary answer"}');c.emit("close",0);},1);return c;
  }}),"primary answer");
  assert.deepEqual(attempts,["Gemini"]);
  await assert.rejects(runAgyModels({models:chain,timeoutMs:100,launch:()=>{
    const c=fake();setTimeout(()=>{c.stderr.emit("data","quota exceeded");c.emit("close",1);},1);return c;
  }}),/quota exceeded/);
  const result=await runAgyModels({models:["Gemini","Opus"],timeoutMs:100,
    launch:model=>{started.push(model);const c=fake();if(model==="Opus")setTimeout(()=>{c.stdout.emit("data",'{"response":"fallback success"}');c.emit("close",0);},7);return c;},
    onFinish:c=>finished.push(c)});
  assert.equal(result,"fallback success");assert.deepEqual(started,["Gemini","Opus"]);assert.equal(finished.length,2);
  const nativeBusy=nativeQuota.replace('RESOURCE_EXHAUSTED (code 429)','UNAVAILABLE (code 503)');
  const preferred=[];
  assert.equal(await runAgyModels({models:chain,timeoutMs:100,totalTimeoutMs:200,launch:(model,budget)=>{
    preferred.push(model);assert.equal(budget,100);const c=fake();setTimeout(()=>{
      c.stderr.emit("data",nativeBusy+'\n'+nativeBusy+'\n');
      c.stdout.emit("data",'{"event":"result","result":{"status":"SUCCESS","response":"Gemini recovered"}}\n');
    },1);return c;
  }}),"Gemini recovered");
  assert.deepEqual(preferred,["Gemini"]);
  preferred.length=0;
  assert.equal(await runAgyModels({models:["Gemini","Opus"],timeoutMs:100,launch:model=>{
    preferred.push(model);const c=fake();setTimeout(()=>{
      if(model==="Gemini") c.stderr.emit("data",(nativeBusy+'\n').repeat(3));
      else c.stdout.emit("data",'{"event":"result","result":{"status":"SUCCESS","response":"Opus recovered"}}\n');
    },1);return c;
  }}),"Opus recovered");
  assert.deepEqual(preferred,["Gemini","Opus"]);
  preferred.length=0;
  const retryBudgets=[];
  assert.equal(await runAgyModels({models:chain,timeoutMs:300000,totalTimeoutMs:600000,launch:(model,budget)=>{
    preferred.push(model);retryBudgets.push(budget);const n=preferred.length,c=fake();setTimeout(()=>{
      c.stdout.emit("data",JSON.stringify({event:"result",result:n===1?{status:"ERROR",response:""}:{status:"SUCCESS",response:"stream recovered"}})+'\n');
    },2);return c;
  }}),"stream recovered");
  assert.deepEqual(preferred,["Gemini","Gemini"]);assert(retryBudgets[1]<retryBudgets[0]);
  // A final-model timeout must remain a failure even if its process later emits valid output.
  await assert.rejects(runAgyModels({models:["Opus"],timeoutMs:5,launch:()=>fake()}),/초과/);
  let count=0;
  await assert.rejects(runAgyModels({models:["Gemini","Opus"],timeoutMs:30,launch:()=>{
    count++;const c=fake();setTimeout(()=>{c.stderr.emit("data","authentication denied");c.emit("close",1);},1);return c;}}),/authentication/);
  assert.equal(count,1);
  const diagnostics=[];
  const streamed=await runAgyModels({models:["Gemini","Opus"],timeoutMs:100,onAttempt:e=>diagnostics.push(e),launch:model=>{
    const c=fake();setTimeout(()=>{
      c.stdout.emit("data",'{"event":"step_update","response":"PRIVATE_SENTINEL"}\n');
      const line=JSON.stringify({event:"result",result:model==="Gemini"?{status:"ERROR",response:"INTERNAL(code 500): Internal error encountered"}:{status:"SUCCESS",response:"recovered"}})+'\n';
      c.stdout.emit("data",line.slice(0,10));c.stdout.emit("data",line.slice(10));
      // No normal close: final result must settle before the process deadline.
    },1);return c;
  }});
  assert.equal(streamed,"recovered");
  assert.deepEqual(diagnostics.map(d=>d.outcome),["UPSTREAM_5XX","SUCCESS"]);
  assert(!JSON.stringify(diagnostics).includes("PRIVATE_SENTINEL"));
  await assert.rejects(runAgyModels({models:["Gemini","Opus"],timeoutMs:30,launch:model=>{
    const c=fake();if(model==="Gemini")setTimeout(()=>c.stdout.emit("data",'{"event":"result","result":{"status":"ERROR","response":"HTTP 500"}}\n'),1);return c;
  }}),e=>e.attempts.length===2 && /내부 오류/.test(safeAiError(e)));
  count=0;
  await assert.rejects(runAgyModels({models:["Gemini","Opus"],timeoutMs:30,launch:()=>{
    count++;const c=fake();setTimeout(()=>{c.stdout.emit("data",'{"status":"SUCCESS","response":"","denied_actions":[{"action":"read_url"}]}');c.emit("close",0);},1);return c;}}),e=>e.code==="AI_PERMISSION_DENIED" && e.permissionScope==="TOOL");
  assert.equal(count,1);
  await assert.rejects(runAgyModels({models:["Gemini"],timeoutMs:100,launch:()=>{
    const c=fake();setTimeout(()=>c.stdout.emit("data",'{"event":"result","result":{"status":"SUCCESS","response":"unverified","denied_actions":["run_command"]}}\n'),1);return c;
  }}),e=>e.permissionScope==="TOOL" && e.attempts[0].permissionScope==="TOOL");
  count=0;
  const blank=await runAgyModels({models:["Gemini","Opus"],timeoutMs:30,launch:()=>{
    count++;const n=count,c=fake();setTimeout(()=>{c.stdout.emit("data",n===1?"{}":'{"response":"nonempty"}');c.emit("close",0);},1);return c;}});
  assert.equal(blank,"nonempty");assert.equal(count,2);
  let stopped=false;count=0;
  await assert.rejects(runAgyModels({models:["Gemini","Opus"],timeoutMs:30,isStopped:()=>stopped,launch:()=>{
    count++;const c=fake();setTimeout(()=>{stopped=true;c.emit("close",143);},1);return c;}}),e=>e.code==="AI_STOPPED");
  assert.equal(count,1);
  console.log("ai-output OK: empty/error/tool output, briefing validation, timeout/late-close fallback, stop, nonretryable errors");
}
main().catch(error=>{console.error(error);process.exitCode=1;});
