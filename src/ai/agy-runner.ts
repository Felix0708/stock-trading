"use strict";

function shouldFallbackToNextModel(error) {
  const message=String(error?.message || error);
  if (["AI_STOPPED","AI_PERMISSION_DENIED"].includes(error?.code) || /permission|denied|unauth|authentication|login required|invalid.api.key|forbidden|권한/i.test(message)) return false;
  return /429|quota|rate.?limit|resource.?exhaust|too many requests|limit.+(reached|exceeded)|invalid model|not recognized|not supported|unavailable|최종 답변|JSON 응답|stream was interrupted|interrupted|timeout|초과했습니다|econnreset|etimedout|socket hang up|internal error|internal\(code|\b50[0234]\b/i.test(message);
}

const CODEX_FALLBACK_MODEL=(process.env.CODEX_MODEL||"").trim()||"codex";

function agyNativeFailure(line) {
  const match=String(line).match(/^[IWEF]\d{4} .*?run\.go:\d+\] Run: attempt \d+ failed\s*\((RESOURCE_EXHAUSTED|UNAVAILABLE|INTERNAL|UNAUTHENTICATED|PERMISSION_DENIED)\s*\(code (\d+)\)/);
  if(!match) return null;
  const error:any=Error(`AI provider ${match[1]} (code ${match[2]})`);
  if(["UNAUTHENTICATED","PERMISSION_DENIED"].includes(match[1])) error.code="AI_PERMISSION_DENIED";
  const reset=String(line).match(/Resets in ((?:\d+[hms])+)/)?.[1];
  if(reset) error.retryAfterMs=[...reset.matchAll(/(\d+)([hms])/g)].reduce((sum,m)=>sum+Number(m[1])*({h:3600000,m:60000,s:1000}[m[2]]),0);
  return error;
}

function fallbackModelChain(model, fallbackModels) {
  if (model === CODEX_FALLBACK_MODEL) return [...new Set([CODEX_FALLBACK_MODEL, ...fallbackModels].filter(Boolean))];
  return [...new Set([model,...fallbackModels].filter(value=>value && value!==CODEX_FALLBACK_MODEL)),CODEX_FALLBACK_MODEL];
}

function codexFallbackArgs(imagePaths=[]) {
  const model=(process.env.CODEX_MODEL||"").trim();
  return ["exec",...(model?["--model",model]:[]),"--config",'model_reasoning_effort="medium"',
    "--json","--ephemeral","--skip-git-repo-check","--ignore-rules","--ignore-user-config",
    "--disable","shell_tool","--sandbox","read-only","--config",'web_search="live"',
    ...imagePaths.flatMap(file=>["--image",file]),"-"];
}

function parseCodexJsonl(output) {
  let text="",completed=false;
  for(const line of String(output||"").split("\n")) {
    if(!line.trim()) continue;
    let event;
    try { event=JSON.parse(line); } catch { return {text:"",error:"AI JSON 응답 형식 오류"}; }
    if(!event || typeof event!=="object") return {text:"",error:"AI JSON 응답 형식 오류"};
    if(event.type==="error" || event.type==="turn.failed" || event.error) {
      return {text:"",error:String(event.error?.message||event.error||event.message||"AI JSON 응답 오류")};
    }
    if(event.type==="item.completed" && event.item?.type==="agent_message") text=String(event.item.text||"").trim();
    if(event.type==="turn.completed") completed=true;
  }
  return completed&&text?{text}:{text:"",error:"AI JSON 응답에 완료된 최종 답변이 없습니다."};
}

function parseAgyJson(output) {
  const raw=String(output||"").trim();
  let events;
  try { events=[JSON.parse(raw)]; }
  catch { events=raw.split("\n").flatMap(line=>{try{return [JSON.parse(line)];}catch{return [];}}); }
  const parts=v=>typeof v==="string"?v:Array.isArray(v)?v.filter(p=>!p.thought&&(!p.type||p.type==="text")).map(p=>p.text||"").join("\n"):"";
  let answer="";
  const streaming=events.some(e=>typeof e?.event==="string");
  for(const event of events) {
    if(streaming && event?.event!=="result") continue;
    const e=event?.event==="result" ? event.result : event;
    if(!e || typeof e!=="object") continue;
    if(Array.isArray(e.denied_actions) && e.denied_actions.length) return {text:"",error:"AI 도구 실행이 권한 정책으로 차단됐습니다.",code:"AI_PERMISSION_DENIED",permissionScope:"TOOL"};
    if(e.error || e.is_error || e.type==="error" || (event?.event==="result" && e.status!=="SUCCESS") || /error|fail|interrupt|time.?out|timed.?out|cancel|incomplete|invalid|waiting|running/i.test(String(e.status||e.subtype||""))) return {text:"",error:"AI JSON 응답 오류: "+String(e.status||e.subtype||"error")+" · "+String(e.error?.message||e.error||e.response||"")};
    if(e.type && !["result","assistant","message","response","completion"].includes(e.type)) continue;
    if(e.role && e.role!=="assistant") continue;
    if(e.message?.role && e.message.role!=="assistant") continue;
    const candidate=parts(e.response)||parts(e.result)||parts(e.message?.content)||parts(e.content)
      ||parts(e.candidates?.[0]?.content?.parts)||parts(e.choices?.[0]?.message?.content)
      ||(e.type==="assistant"||e.role==="assistant"?parts(e.text):"");
    if(candidate.trim()) answer=candidate.trim();
  }
  return answer?{text:answer}:{text:"",error:"AI JSON 응답에 최종 답변이 없습니다."};
}

// One owner per attempt: timeout, error and late close cannot settle the next model's result.
async function runAgyModels({models,launch,timeoutMs,totalTimeoutMs=timeoutMs,signal=undefined as AbortSignal|undefined,parseOutput=(output,_model)=>parseAgyJson(output),isStopped=()=>false,onStart=(_child)=>{},onFinish=(_child)=>{},onAttempt=(_attempt)=>{},unavailableUntil=new Map()}) {
  const deadline=Date.now()+totalTimeoutMs;
  const attempts=[],responseRetries=new Set(),modelDeadlines=new Map();
  models=models.filter(model=>(unavailableUntil.get(model)||0)<=Date.now());
  if(!models.length) throw Error("AI quota: 모든 모델의 이용 한도 복구를 기다리는 중입니다.");
  for(let index=0;index<models.length;index++) {
    if(signal?.aborted) throw signal.reason;
    // Another lane may have discovered the quota while this request was still on Gemini.
    if((unavailableUntil.get(models[index])||0)>Date.now()) continue;
    const remaining=deadline-Date.now();
    if(remaining<=0) throw Object.assign(Error("AI 요청 전체 시간이 초과했습니다."),{code:"AI_TIMEOUT",attempts});
    // Prefer the selected model; keep a smaller reserve for the last-resort providers.
    if(!modelDeadlines.has(models[index])) modelDeadlines.set(models[index],Date.now()+Math.min(timeoutMs,Math.floor(remaining*(index===models.length-1?1:0.7))));
    const attemptMs=Math.max(1,Math.min(remaining,modelDeadlines.get(models[index])-Date.now()));
    if(isStopped()) throw Object.assign(Error("AI 응답이 중지되었습니다."),{code:"AI_STOPPED"});
    const startedAt=Date.now();
    const report=(error)=>{
      const entry={model:models[index],elapsedMs:Date.now()-startedAt,budgetMs:attemptMs,outcome:error?aiFailureKind(error):"SUCCESS",...(error?.permissionScope?{permissionScope:error.permissionScope}:{})};
      // A confirmed quota failure must not consume every subsequent request's fallback budget.
      if(entry.outcome==="QUOTA") unavailableUntil.set(models[index],Date.now()+(error.retryAfterMs||15*60000));
      attempts.push(entry);
      try { onAttempt(entry); } catch { /* Diagnostics cannot change the result. */ }
    };
    try {
      const answer=await new Promise<string>((resolve,reject)=>{
        const child=launch(models[index],attemptMs);
        onStart(child);
        let out="",err="",buffer="",logBuffer="",nativeLog=false,settled=false,killTimer,transientFailures=0;
        const finish=(error,value="")=>{
          if(settled) return false;
          settled=true;clearTimeout(timer);signal?.removeEventListener("abort",abort);onFinish(child);
          if(error) reject(error);else resolve(value);
          return true;
        };
        const terminate=(error,value="")=>{
          if(finish(error,value)) {
            child.kill("SIGTERM");
            killTimer=setTimeout(()=>child.kill("SIGKILL"),2000);
            killTimer.unref();
          }
        };
        const abort=()=>terminate(signal.reason);
        const timer=setTimeout(()=>terminate(Object.assign(Error("AI 응답 시간이 초과했습니다."),{code:"AI_TIMEOUT"})),attemptMs);
        signal?.addEventListener("abort",abort,{once:true});
        if(signal?.aborted) abort();
        child.stdout.on("data",chunk=>{
          if(settled) return;
          out+=chunk;buffer+=chunk;
          let newline;
          while((newline=buffer.indexOf("\n"))>=0) {
            const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);
            let event;
            try { event=JSON.parse(line); } catch { continue; }
            // AGY emits a terminal result before process cleanup. Never publish step_update text.
            if(event?.event!=="result") continue;
            if(isStopped()) return terminate(Object.assign(Error("AI 응답이 중지되었습니다."),{code:"AI_STOPPED"}));
            let result;
            try { result=parseOutput(out,models[index]); } catch { return terminate(Error("AI JSON 응답 형식 오류")); }
            return terminate(result.text?null:Object.assign(Error(result.error),{code:result.code,permissionScope:result.permissionScope}),result.text);
          }
        });
        child.stderr.on("data",chunk=>{
          if(settled) return;
          logBuffer+=chunk;
          if(/^[IWEF]\d{4} /m.test(logBuffer)) nativeLog=true;
          // Native logs may contain credentials/prompts. Never retain or expose their raw text as errors.
          err=nativeLog?"":(err+chunk).slice(-4000);
          let newline;
          while((newline=logBuffer.indexOf("\n"))>=0) {
            const line=logBuffer.slice(0,newline);logBuffer=logBuffer.slice(newline+1);
            const failure=agyNativeFailure(line);
            if(failure) {
              // AGY already backs off and retries in the same conversation. Keep that context twice.
              if(/^Gemini\b/i.test(models[index]) && aiFailureKind(failure)==="UPSTREAM_5XX" && ++transientFailures<=2) continue;
              return terminate(failure);
            }
          }
          logBuffer=logBuffer.slice(-16000);
        });
        child.on("error",error=>finish(error));
        child.on("close",code=>{
          clearTimeout(killTimer);
          if(settled) return;
          if(isStopped()) return finish(Object.assign(Error("AI 응답이 중지되었습니다."),{code:"AI_STOPPED"}));
          let result;
          try { result=parseOutput(out,models[index]); }
          catch { return finish(Error("AI JSON 응답 형식 오류")); }
          if(code!==0) return finish(Object.assign(Error([result.error,err.trim()].filter(Boolean).join("\n")||"AI CLI 종료 코드 "+code),{code:result.code,permissionScope:result.permissionScope}));
          finish(result.text?null:Object.assign(Error(result.error),{code:result.code,permissionScope:result.permissionScope}),result.text);
        });
      });
      report(null);
      return answer;
    } catch(error) {
      report(error);
      error.attempts=attempts;
      if(signal?.aborted || error.code==="AI_STOPPED" || isStopped() || index===models.length-1 || !shouldFallbackToNextModel(error)) throw error;
      // A dropped Gemini stream can end with an empty ERROR. Retry once within its original budget.
      if(/^Gemini\b/i.test(models[index]) && aiFailureKind(error)==="INVALID_RESPONSE"
        && /AI JSON 응답|stream was interrupted/i.test(error.message) && !responseRetries.has(models[index])
        && modelDeadlines.get(models[index])-Date.now()>10000) {
        responseRetries.add(models[index]);index--;continue;
      }
    }
  }
  throw Error("사용 가능한 AI 모델이 없습니다.");
}

function aiFailureKind(error) {
  if(error?.code==="AI_PERMISSION_DENIED" || /permission|denied|authentication|login|권한/i.test(String(error?.message))) return "PERMISSION";
  if(/\b50[0234]\b|internal error|internal\(code/i.test(String(error?.message))) return "UPSTREAM_5XX";
  if(/quota|429|rate.?limit/i.test(String(error?.message))) return "QUOTA";
  if(error?.code==="AI_TIMEOUT" || /time.?out|timed.?out|초과/i.test(String(error?.message))) return "TIMEOUT";
  return error?.code==="AI_STOPPED"?"STOPPED":"INVALID_RESPONSE";
}

function safeAiError(error) {
  const message=String(error?.message||"");
  if(error?.code==="AI_PERMISSION_DENIED" || /permission|denied|authentication|login|권한/i.test(message)) return "AI 자료 조회 권한 또는 로그인 상태를 확인해야 합니다.";
  if(aiFailureKind(error)==="UPSTREAM_5XX" || error?.attempts?.some(a=>a.outcome==="UPSTREAM_5XX")) return "AI 제공 서버의 내부 오류(5xx)가 발생했고 대체 모델도 답변을 완성하지 못했습니다.";
  if(error?.attempts?.some(a=>a.outcome==="QUOTA") && !error.attempts.every(a=>a.outcome==="QUOTA")) return "일부 AI 모델의 이용 한도가 소진됐고, 대체 모델도 답변을 완성하지 못했습니다.";
  if(/quota|429|rate.?limit/i.test(message)) return "사용 가능한 AI 모델의 이용 한도에 도달했습니다.";
  if(aiFailureKind(error)==="TIMEOUT") return "AI 분석이 제한 시간 안에 완료되지 않았습니다. 주문·체결 실패를 뜻하지는 않습니다.";
  if(/invalid model|not recognized|not supported/i.test(message)) return "AI 모델 실행 설정을 확인해야 합니다.";
  return "AI 결과를 완성하지 못했습니다. 실행·응답 검증 경로를 확인해야 합니다.";
}
module.exports={agyNativeFailure,safeAiError,parseAgyJson,parseCodexJsonl,codexFallbackArgs,CODEX_FALLBACK_MODEL,fallbackModelChain,shouldFallbackToNextModel,runAgyModels};
