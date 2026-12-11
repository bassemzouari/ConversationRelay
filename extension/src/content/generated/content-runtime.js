'use strict';
(()=>{
 const CONTENT_VERSION=chrome.runtime.getManifest().version;
 const continuationText=phrase=>typeof phrase==='string'&&phrase.trim()?phrase:'Continue';
 const __CS3_FB={readAloud:'button[aria-label="Read aloud"]',copyResponse:'button[aria-label="Copy response"]',copyMessage:'button[aria-label="Copy message"]',regenerate:'button[aria-label="Regenerate response"]',send:'button[aria-label="Send"]',startVoice:'button[aria-label="Start Voice"]',dictate:'button[aria-label="Dictate"]'};
 const B=(k,sfx='')=>window.CS3_UI_LABELS?.btn?.(k,sfx)||(__CS3_FB[k]+sfx);
 const L=(k,text)=>window.CS3_UI_LABELS?.match?.(k,text)===true;
 if(typeof window.__chatSequelCleanup==='function'){
  try{window.__chatSequelCleanup()}catch(_e){}
 }
 for(const old of document.querySelectorAll('[id="relay-countdown"]'))old.remove();
 const previousBoots=Number(window.__chatSequelBootCount)||0;
 window.__chatSequelBootCount=previousBoots+1;
 window.__chatSequelV3=CONTENT_VERSION;
 const lifecycle={stopped:false,intervals:[],observer:null,onInput:null,onMessage:null,onPageCheck:null,bootCount:window.__chatSequelBootCount,startedAt:Date.now(),runtimeLostAt:0,runtimeLostReason:'',runtimeChecks:0};
 let countdownTickTimerId=null;
 const NOTICE_GAP_PX=3; // Keep composer-adjacent Conversation Relay notices aligned to the same 3px gap.
 const perfAudit={checkRuns:0,checkTotalMs:0,checkMaxMs:0,observerBatches:0,observerScheduled:0,observerExtensionOnly:0,uiTicks:0,historyCacheHits:0,historyCacheMisses:0};
 function stopInvalidatedContext(reason='runtime-unavailable'){
  if(lifecycle.stopped)return;
  lifecycle.runtimeLostAt=Date.now();
  lifecycle.runtimeLostReason=reason;
  lifecycle.stopped=true;
  clearTimeout(state.queuedCheckTimerId);state.queuedCheckTimerId=null;
  if(countdownTickTimerId!==null){clearTimeout(countdownTickTimerId);countdownTickTimerId=null;}
  for(const id of lifecycle.intervals)clearInterval(id);
  if(state?.terminalStabilityTimerId){clearTimeout(state.terminalStabilityTimerId);state.terminalStabilityTimerId=null;}
  lifecycle.intervals.length=0;
  lifecycle.observer?.disconnect();
  clearTimeout(window.__cs3Debounce);
  clearTimeout(window.__cs3ComposerDebounce);
  if(lifecycle.onInput)document.removeEventListener('input',lifecycle.onInput,true);
   document.removeEventListener('keydown',lifecycle.onManualSubmit,true);
   document.removeEventListener('click',lifecycle.onManualSubmit,true);
   document.removeEventListener('submit',lifecycle.onManualSubmit,true);
  if(lifecycle.onMessage){try{chrome.runtime?.onMessage?.removeListener(lifecycle.onMessage)}catch(_e){}}
  if(lifecycle.onPageCheck){
   window.removeEventListener('pageshow',lifecycle.onPageCheck);
   window.removeEventListener('focus',lifecycle.onPageCheck);
   document.removeEventListener('visibilitychange',lifecycle.onPageCheck);
  }
  if(window.__CS3_MONITOR_NOTICE_STATUS?.version===CONTENT_VERSION)
   delete window.__CS3_MONITOR_NOTICE_STATUS;
  if(window.__CS3_OWNED_CONTINUATION_DRAFT)
   delete window.__CS3_OWNED_CONTINUATION_DRAFT;
  if(window.__CS3_COUNTDOWN_SNAPSHOT)delete window.__CS3_COUNTDOWN_SNAPSHOT;
  const witness=state?.clickedSendProof;
  if(witness){
   if(witness.expiryTimer)clearTimeout(witness.expiryTimer);
   for(const [kind,listener] of witness.listeners||[])document.removeEventListener(kind,listener,true);
   state.clickedSendProof=null;
  }
  if(typeof getCountdownNode==='function'&&getCountdownNode()?.isConnected)getCountdownNode().remove();
  
 }
 window.__chatSequelCleanup=stopInvalidatedContext;
 const isInvalidContextError=e=>/extension context invalidated|context invalidated|extension context.*destroyed|runtime.*not available/i.test(String(e?.message||e||''));
 const runtimeAlive=()=>{
  if(lifecycle.stopped)return false;
  lifecycle.runtimeChecks++;
  try{
   if(typeof chrome==='undefined'||!chrome.runtime||!chrome.runtime.id){stopInvalidatedContext('runtime-id-unavailable');return false}
   return true;
  }catch(e){stopInvalidatedContext('runtime-check-failed');return false}
 };
 const eventSafely=fn=>async ev=>{
  if(!runtimeAlive())return;
  try{await fn(ev)}catch(e){
   if(isInvalidContextError(e))stopInvalidatedContext('event-context-invalidated');
   else if(!lifecycle.stopped)state.lastError='event: '+String(e);
  }
 };

 let stateReadFlight=null,stateReadFlightAt=0;
 // Cap unresolved state polls: a hung Chrome message must not spawn a fresh
 // worker/storage request every 12 seconds for the lifetime of this tab.
 // One recovery probe is allowed to escape a single lost response.
 const stateReadFlights=new Set();
 const observationFlights=new Map();
 // A lost Chrome response to CS3_OBSERVE used to pin this answer forever:
 // every subsequent check reused the unresolved promise, even after storage
 // recovered. Permit one bounded stale retry while keeping a global cap on
 // unresolved observations across answer signatures/tabs in this page.
 const observationOutstanding=new Set();
 const OBSERVATION_MAX_OUTSTANDING=3;
 const OBSERVATION_RECOVERY_AGE_MS=12000;
 // Discard observations that could not reach the worker before their page proof aged out.
 const OBSERVATION_WORKER_DEADLINE_MS=25000;
 const observeDiagnostics={timeouts:0,lastMs:0,maxMs:0,coalesced:0,completedAfterTimeout:0,recoveryProbes:0,saturated:0,maxOutstanding:0};
 const stateReadDiagnostics={timeouts:0,lastMs:0,maxMs:0,coalesced:0,recoveryProbes:0,saturated:0,maxOutstanding:0,lateSettlements:0};
 // Wall time of every UNTIMED worker round-trip (everything except CS3_OBSERVE and
 // CS3_STATE, which have 3.5s deadlines). check() awaits these, so one slow worker
 // reply is indistinguishable from a slow page scan in checkMaxElapsedMs. Message
 // type and duration only: never message content.
 const msgDiagnostics={slowestMs:0,slowestType:'',over5s:0,over20s:0,byTypeMaxMs:{}};
 const recordMsgTiming=(type,ms)=>{
  const t=String(type||'unknown').slice(0,60),r=Math.round(ms);
  if(r>msgDiagnostics.slowestMs){msgDiagnostics.slowestMs=r;msgDiagnostics.slowestType=t}
  if(r>5000)msgDiagnostics.over5s++;
  if(r>20000)msgDiagnostics.over20s++;
  const m=msgDiagnostics.byTypeMaxMs;
  if(r>(m[t]||0)&&(t in m||Object.keys(m).length<60))m[t]=r;
 };
 // Claims and click authorizations are durable one-use fences. A blocked
 // service-worker reply must not freeze the page monitor indefinitely, but
 // its later completion must NEVER trigger a delayed click or a second request.
 // A timeout here is explicitly NOT proof that Chrome failed to commit.
 const SEND_FENCE_RESPONSE_TIMEOUT_MS=25000;
 const inFlightSendFences=new Map();
 const sendFenceDiagnostics={timeouts:0,lateSettlements:0,coalesced:0,lastTimedOutType:'',inFlight:0};
 const sendFenceKey=x=>x.type+'\u0000'+String(x.conversation||'')+'\u0000'+String(x.signature||'');
 const msg=async x=>{
  const pageConversation=scChatPageIdentity().conversation;
  x={...x,pageConversation};
  if(lifecycle.stopped)return null;
  let matchesReviewedBody=null;
  try{
   if(!runtimeAlive())return null;
   if(x.type==='CS3_CONFIRM')x.timingWitness=state.scTiming?.deliveryWitness(x.claimToken);
   if(policyMessages.has(x.type)){
    try{
     const review=await reviewVisibleReply(x,pageConversation);
     x.policy=review?.evidence||null;
     matchesReviewedBody=review?.matchesBody;
    }catch(_e){x.policy=null}
   }
   if(x?.type==='CS3_OBSERVE'){
    const key=x.conversation+'\u0000'+x.signature;
    let flight=observationFlights.get(key);
    const expired=!!flight&&!flight.recovery&&
     Date.now()-flight.startedWall>=OBSERVATION_RECOVERY_AGE_MS;
    if((!flight||expired)&&observationOutstanding.size<OBSERVATION_MAX_OUTSTANDING){
     const recovering=!!flight;
     flight={started:performance.now(),startedWall:Date.now(),timedOut:false,
      recovery:recovering,promise:null};
     flight.promise=Promise.resolve().then(()=>chrome.runtime.sendMessage({
      ...x,observationDeadlineAt:Date.now()+OBSERVATION_WORKER_DEADLINE_MS
     }));
     observationOutstanding.add(flight);
     observationFlights.set(key,flight);
     if(recovering)observeDiagnostics.recoveryProbes++;
     observeDiagnostics.maxOutstanding=Math.max(observeDiagnostics.maxOutstanding,observationOutstanding.size);
     void flight.promise.then(()=>{
      if(flight.timedOut){observeDiagnostics.completedAfterTimeout++;
       if(!lifecycle.stopped)setTimeout(()=>runSafely(check),0);
      }
     },()=>{}).finally(()=>{
      observationOutstanding.delete(flight);
      if(observationFlights.get(key)===flight)observationFlights.delete(key);
     });
    }else if(!flight||expired)observeDiagnostics.saturated++;
    else observeDiagnostics.coalesced++;
    // If the global cap is exhausted by other lost responses, do not send
    // another observation into an overloaded worker. A timeout is not proof
    // of a persisted countdown and never authorizes a Send.
    if(!flight)return null;
    let timeoutId;
    const deadline=new Promise(resolve=>{timeoutId=setTimeout(()=>resolve(null),3500)});
    try{
     const result=await Promise.race([flight.promise,deadline]);
     if(!result){flight.timedOut=true;observeDiagnostics.timeouts++;}
     return result;
    }finally{
     clearTimeout(timeoutId);
     observeDiagnostics.lastMs=Math.round((performance.now()-flight.started)*10)/10;
     observeDiagnostics.maxMs=Math.max(observeDiagnostics.maxMs,observeDiagnostics.lastMs);
    }
   }
   if(x?.type==='CS3_STATE'){
    const started=performance.now(),now=Date.now();
    const stale=!!stateReadFlight&&now-stateReadFlightAt>12000;
    // When an older response is lost, try ONE additional read, never an
    // unbounded series of worker requests queued behind a stalled storage op.
    // The active-flight cap is global to this content-script lifecycle.
    if(!stateReadFlight||(stale&&stateReadFlights.size<2)){
     const recovering=!!stateReadFlight;
     stateReadFlightAt=now;
     const ticket={promise:null,timedOut:false};
     const flight=Promise.resolve().then(()=>chrome.runtime.sendMessage(x));
     const settled=flight.finally(()=>{
      stateReadFlights.delete(ticket);
      if(stateReadFlight===ticket)stateReadFlight=null;
      if(ticket.timedOut)stateReadDiagnostics.lateSettlements++;
     });
     void settled.catch(()=>{});
     ticket.promise=settled;
     stateReadFlights.add(ticket);
     stateReadFlight=ticket;
     if(recovering)stateReadDiagnostics.recoveryProbes++;
     stateReadDiagnostics.maxOutstanding=Math.max(stateReadDiagnostics.maxOutstanding,stateReadFlights.size);
    }else if(stale&&stateReadFlights.size>=2)stateReadDiagnostics.saturated++;
    else stateReadDiagnostics.coalesced++;
    const ticket=stateReadFlight;
    let timeoutId;
    const timeout=new Promise(resolve=>{timeoutId=setTimeout(()=>resolve(null),3500)});
    try{
     const result=await Promise.race([ticket.promise,timeout]);
     if(!result){stateReadDiagnostics.timeouts++;ticket.timedOut=true;}
     return result;
    }finally{
     clearTimeout(timeoutId);
     stateReadDiagnostics.lastMs=Math.round((performance.now()-started)*10)/10;
     stateReadDiagnostics.maxMs=Math.max(stateReadDiagnostics.maxMs,stateReadDiagnostics.lastMs);
    }
   }
   // The typed continuation must be acknowledged durably before Send.
   // An overloaded storage queue previously left this proof awaiting forever.
   // This is NOT permission to retry a claimed send: timeout leaves the
   // existing claim/draft intact, and a late worker commit cannot click Send.
   if(x?.type==='CS3_OWNED_DRAFT_READY'){
    const key=sendFenceKey(x)+'\u0000'+String(x.claimToken||'');
    if(inFlightSendFences.has(key)){
     sendFenceDiagnostics.coalesced++;
     return {ok:false,error:'owned-draft-proof-still-in-flight',timedOut:true,inFlight:true};
    }
    const sentAt=performance.now();
    const flight={timedOut:false,startedAt:Date.now()};
    const request=Promise.resolve().then(()=>chrome.runtime.sendMessage({
     ...x,sendFenceDeadlineAt:flight.startedAt+SEND_FENCE_RESPONSE_TIMEOUT_MS
    }));
    inFlightSendFences.set(key,flight);
    sendFenceDiagnostics.inFlight=inFlightSendFences.size;
    void request.then(()=>{
     if(flight.timedOut)sendFenceDiagnostics.lateSettlements++;
    },()=>{
     if(flight.timedOut)sendFenceDiagnostics.lateSettlements++;
    }).finally(()=>{
     if(inFlightSendFences.get(key)===flight)inFlightSendFences.delete(key);
     sendFenceDiagnostics.inFlight=inFlightSendFences.size;
     if(flight.timedOut&&!lifecycle.stopped)setTimeout(()=>runSafely(check),0);
    });
    let timeoutId;
    const deadline=new Promise(resolve=>{timeoutId=setTimeout(()=>{
     flight.timedOut=true;sendFenceDiagnostics.timeouts++;
     sendFenceDiagnostics.lastTimedOutType=x.type;
     resolve({ok:false,error:'owned-draft-proof-response-timeout',timedOut:true});
    },SEND_FENCE_RESPONSE_TIMEOUT_MS)});
    try{return await Promise.race([request,deadline])}
    finally{clearTimeout(timeoutId);recordMsgTiming(x.type,performance.now()-sentAt)}
   }
   // Recovering a provably unclicked pre-click claim may await both page
   // verification and an overloaded storage queue. Bound the PAGE wait and
   // avoid duplicating the worker request while its outcome is unknown.
   // A late completion only prompts passive state inspection; never Send.
   if(x?.type==='CS3_RECOVER_PRECLICK'){
    const key=sendFenceKey(x)+'\u0000'+String(x.claimToken??'legacy');
    if(inFlightSendFences.has(key)){
     sendFenceDiagnostics.coalesced++;
     return {ok:false,error:'preclick-recovery-still-in-flight',timedOut:true,inFlight:true};
    }
    const started=performance.now();
    const flight={timedOut:false,startedAt:Date.now()};
    const request=Promise.resolve().then(()=>chrome.runtime.sendMessage({
     ...x,recoveryDeadlineAt:flight.startedAt+SEND_FENCE_RESPONSE_TIMEOUT_MS
    }));
    inFlightSendFences.set(key,flight);
    sendFenceDiagnostics.inFlight=inFlightSendFences.size;
    void request.then(()=>{
     if(flight.timedOut)sendFenceDiagnostics.lateSettlements++;
    },()=>{
     if(flight.timedOut)sendFenceDiagnostics.lateSettlements++;
    }).finally(()=>{
     if(inFlightSendFences.get(key)===flight)inFlightSendFences.delete(key);
     sendFenceDiagnostics.inFlight=inFlightSendFences.size;
     if(flight.timedOut&&!lifecycle.stopped)setTimeout(()=>runSafely(check),0);
    });
    let timeoutId;
    const deadline=new Promise(resolve=>{timeoutId=setTimeout(()=>{
     flight.timedOut=true;sendFenceDiagnostics.timeouts++;
     sendFenceDiagnostics.lastTimedOutType=x.type;
     resolve({ok:false,error:'preclick-recovery-response-timeout',timedOut:true});
    },SEND_FENCE_RESPONSE_TIMEOUT_MS)});
    try{return await Promise.race([request,deadline])}
    finally{clearTimeout(timeoutId);recordMsgTiming(x.type,performance.now()-started)}
   }
   // Reclaiming a durable extension-owned draft can wait behind Chrome
   // storage and a live-page witness. Bound the PAGE wait, keep only one
   // outstanding request per exact original claim, and never use a late
   // worker response as a fresh Send authorization.
   if(x?.type==='CS3_RECLAIM_OWNED_DRAFT'){
    const key=sendFenceKey(x)+'\u0000'+String(x.claimToken||'');
    if(inFlightSendFences.has(key)){
     sendFenceDiagnostics.coalesced++;
     return {ok:false,error:'owned-draft-reclaim-still-in-flight',timedOut:true,inFlight:true};
    }
    const started=performance.now();
    const flight={timedOut:false,startedAt:Date.now()};
    const request=Promise.resolve().then(()=>chrome.runtime.sendMessage({
     ...x,reclaimDeadlineAt:flight.startedAt+SEND_FENCE_RESPONSE_TIMEOUT_MS
    }));
    inFlightSendFences.set(key,flight);
    sendFenceDiagnostics.inFlight=inFlightSendFences.size;
    void request.then(()=>{if(flight.timedOut)sendFenceDiagnostics.lateSettlements++},
     ()=>{if(flight.timedOut)sendFenceDiagnostics.lateSettlements++}).finally(()=>{
      if(inFlightSendFences.get(key)===flight)inFlightSendFences.delete(key);
      sendFenceDiagnostics.inFlight=inFlightSendFences.size;
      if(flight.timedOut&&!lifecycle.stopped)setTimeout(()=>runSafely(check),0);
     });
    let timeoutId;
    const deadline=new Promise(resolve=>{timeoutId=setTimeout(()=>{
     flight.timedOut=true;sendFenceDiagnostics.timeouts++;
     sendFenceDiagnostics.lastTimedOutType=x.type;
     resolve({ok:false,error:'owned-draft-reclaim-response-timeout',timedOut:true});
    },SEND_FENCE_RESPONSE_TIMEOUT_MS)});
    try{return await Promise.race([request,deadline])}
    finally{clearTimeout(timeoutId);recordMsgTiming(x.type,performance.now()-started)}
   }
   // Reporting a safely failed pre-click attempt must not keep the page's
   // periodic monitor busy forever while Chrome storage is stalled. This is
   // an ACCOUNTING operation, not a new Send authorization: keep the original
   // worker request in flight and reconcile it passively when it settles.
   // The worker additionally checks the exact claimToken before any release.
   if(x?.type==='CS3_PRECLICK_FAILED'){
    const key=sendFenceKey(x)+'\u0000'+String(x.claimToken??'legacy');
    if(inFlightSendFences.has(key)){
     sendFenceDiagnostics.coalesced++;
     return {ok:false,error:'preclick-failure-report-still-in-flight',timedOut:true,inFlight:true};
    }
    const started=performance.now();
    const flight={timedOut:false,startedAt:Date.now()};
    const request=Promise.resolve().then(()=>chrome.runtime.sendMessage(x));
    inFlightSendFences.set(key,flight);
    sendFenceDiagnostics.inFlight=inFlightSendFences.size;
    void request.then(()=>{
     if(flight.timedOut)sendFenceDiagnostics.lateSettlements++;
    },()=>{
     if(flight.timedOut)sendFenceDiagnostics.lateSettlements++;
    }).finally(()=>{
     if(inFlightSendFences.get(key)===flight)inFlightSendFences.delete(key);
     sendFenceDiagnostics.inFlight=inFlightSendFences.size;
     if(flight.timedOut&&!lifecycle.stopped)setTimeout(()=>runSafely(check),0);
    });
    let timeoutId;
    const deadline=new Promise(resolve=>{timeoutId=setTimeout(()=>{
     flight.timedOut=true;sendFenceDiagnostics.timeouts++;
     sendFenceDiagnostics.lastTimedOutType=x.type;
     resolve({ok:false,error:'preclick-failure-report-timeout',timedOut:true});
    },SEND_FENCE_RESPONSE_TIMEOUT_MS)});
    try{return await Promise.race([request,deadline])}
    finally{clearTimeout(timeoutId);recordMsgTiming(x.type,performance.now()-started)}
   }
   // A composer READY/BLOCKED acknowledgement is also a durable state change.
   // A worker response lost in a saturated storage lane must not pin check()
   // indefinitely. The caller can only inspect the latest state on timeout;
   // an expired request cannot replay a stale composer transition.
   if(x?.type==='CS3_COMPOSER_READY'||x?.type==='CS3_COMPOSER_BLOCKED'){
    const key=sendFenceKey(x);
    if(inFlightSendFences.has(key)){
     sendFenceDiagnostics.coalesced++;
     return {ok:false,error:'composer-transition-still-in-flight',timedOut:true,inFlight:true};
    }
    const started=performance.now();
    const flight={timedOut:false,startedAt:Date.now()};
    const request=Promise.resolve().then(()=>chrome.runtime.sendMessage({
     ...x,composerObservedAt:Number.isSafeInteger(x.composerObservedAt)?x.composerObservedAt:flight.startedAt,
     sendFenceDeadlineAt:flight.startedAt+SEND_FENCE_RESPONSE_TIMEOUT_MS
    }));
    inFlightSendFences.set(key,flight);
    sendFenceDiagnostics.inFlight=inFlightSendFences.size;
    void request.then(()=>{if(flight.timedOut)sendFenceDiagnostics.lateSettlements++},
     ()=>{if(flight.timedOut)sendFenceDiagnostics.lateSettlements++}).finally(()=>{
      if(inFlightSendFences.get(key)===flight)inFlightSendFences.delete(key);
      sendFenceDiagnostics.inFlight=inFlightSendFences.size;
      if(flight.timedOut&&!lifecycle.stopped)setTimeout(()=>runSafely(check),0);
     });
    let timeoutId;
    const deadline=new Promise(resolve=>{timeoutId=setTimeout(()=>{
     flight.timedOut=true;sendFenceDiagnostics.timeouts++;
     sendFenceDiagnostics.lastTimedOutType=x.type;
     resolve({ok:false,error:'composer-transition-response-timeout',timedOut:true});
    },SEND_FENCE_RESPONSE_TIMEOUT_MS)});
    try{return await Promise.race([request,deadline])}
    finally{clearTimeout(timeoutId);recordMsgTiming(x.type,performance.now()-started)}
   }
   // A trusted composer edit must invalidate only its OWN durable draft.
   // Bound the PAGE wait while retaining the original worker write. A late
   // response cannot authorize Send; it only schedules a passive recheck.
   if(x?.type==='CS3_OWNED_DRAFT_REVOKE'){
    const key=sendFenceKey(x)+'\u0000'+String(x.claimToken??'legacy');
    if(inFlightSendFences.has(key)){
     sendFenceDiagnostics.coalesced++;
     return {ok:false,error:'owned-draft-revocation-still-in-flight',timedOut:true,inFlight:true};
    }
    const started=performance.now();
    const flight={timedOut:false,startedAt:Date.now()};
    // Unlike a fresh Send authorization, revocation MUST still be allowed to
    // commit after the page timeout, but only for its exact claimToken.
    const request=Promise.resolve().then(()=>chrome.runtime.sendMessage(x));
    inFlightSendFences.set(key,flight);
    sendFenceDiagnostics.inFlight=inFlightSendFences.size;
    void request.then(()=>{
     if(flight.timedOut)sendFenceDiagnostics.lateSettlements++;
    },()=>{
     if(flight.timedOut)sendFenceDiagnostics.lateSettlements++;
    }).finally(()=>{
     if(inFlightSendFences.get(key)===flight)inFlightSendFences.delete(key);
     sendFenceDiagnostics.inFlight=inFlightSendFences.size;
     if(flight.timedOut&&!lifecycle.stopped)setTimeout(()=>runSafely(check),0);
    });
    let timeoutId;
    const deadline=new Promise(resolve=>{timeoutId=setTimeout(()=>{
     flight.timedOut=true;sendFenceDiagnostics.timeouts++;
     sendFenceDiagnostics.lastTimedOutType=x.type;
     resolve({ok:false,error:'owned-draft-revocation-response-timeout',timedOut:true});
    },SEND_FENCE_RESPONSE_TIMEOUT_MS)});
    try{return await Promise.race([request,deadline])}
    finally{clearTimeout(timeoutId);recordMsgTiming(x.type,performance.now()-started)}
   }
   // Send may already be independently confirmed in ChatGPT while its
   // durable CS3_CONFIRM state write waits behind unrelated Chrome storage.
   // Bound only the PAGE wait: never cancel or expire the worker's eventual
   // confirmation and NEVER infer a second Send from a timed-out receipt.
   if(x?.type==='CS3_CONFIRM'){
    const key=sendFenceKey(x)+'\u0000'+String(x.claimToken||'');
    if(inFlightSendFences.has(key)){
     sendFenceDiagnostics.coalesced++;
     return {ok:false,error:'send-confirmation-still-in-flight',timedOut:true,inFlight:true};
    }
    const started=performance.now();
    const flight={timedOut:false,startedAt:Date.now()};
    // Unlike CLAIM / MARK_CLICKED this MUST NOT carry sendFenceDeadlineAt:
    // confirmation is accounting for a previously verified click, not a
    // fresh permission to send. Commit may safely finish after page timeout.
    const request=Promise.resolve().then(()=>chrome.runtime.sendMessage(x));
    inFlightSendFences.set(key,flight);
    sendFenceDiagnostics.inFlight=inFlightSendFences.size;
    void request.then(()=>{
     if(flight.timedOut)sendFenceDiagnostics.lateSettlements++;
    },()=>{
     if(flight.timedOut)sendFenceDiagnostics.lateSettlements++;
    }).finally(()=>{
     if(inFlightSendFences.get(key)===flight)inFlightSendFences.delete(key);
     sendFenceDiagnostics.inFlight=inFlightSendFences.size;
     if(flight.timedOut&&!lifecycle.stopped)setTimeout(()=>runSafely(check),0);
    });
    let timeoutId;
    const deadline=new Promise(resolve=>{timeoutId=setTimeout(()=>{
     flight.timedOut=true;sendFenceDiagnostics.timeouts++;
     sendFenceDiagnostics.lastTimedOutType=x.type;
     resolve({ok:false,error:'send-confirmation-storage-timeout',timedOut:true});
    },SEND_FENCE_RESPONSE_TIMEOUT_MS)});
    try{return await Promise.race([request,deadline])}
    finally{clearTimeout(timeoutId);recordMsgTiming(x.type,performance.now()-started)}
   }
   if(x?.type==='CS3_CLAIM'||x?.type==='CS3_MARK_CLICKED'){
    const key=sendFenceKey(x);
    if(inFlightSendFences.has(key)){
     sendFenceDiagnostics.coalesced++;
     return {ok:false,error:'send-fence-request-still-in-flight',timedOut:true,inFlight:true};
    }
    const sentAt=performance.now();
    const flight={timedOut:false,startedAt:Date.now()};
    // Worker must reject a request that only starts after the UI deadline.
    // Timeout cannot cancel a Chrome storage write already in progress.
    const request=Promise.resolve().then(()=>chrome.runtime.sendMessage({
     ...x,sendFenceDeadlineAt:flight.startedAt+SEND_FENCE_RESPONSE_TIMEOUT_MS
    }));
    inFlightSendFences.set(key,flight);
    sendFenceDiagnostics.inFlight=inFlightSendFences.size;
    // A late successful MARK_CLICKED is only an authorization in storage.
    // It cannot click the page: the original sendText() attempt has exited.
    void request.then(()=>{
     if(flight.timedOut)sendFenceDiagnostics.lateSettlements++;
    },()=>{
     if(flight.timedOut)sendFenceDiagnostics.lateSettlements++;
    }).finally(()=>{
     if(inFlightSendFences.get(key)===flight)inFlightSendFences.delete(key);
     sendFenceDiagnostics.inFlight=inFlightSendFences.size;
     if(flight.timedOut&&!lifecycle.stopped)setTimeout(()=>runSafely(check),0);
    });
    let timeoutId;
    const deadline=new Promise(resolve=>{timeoutId=setTimeout(()=>{
     flight.timedOut=true;sendFenceDiagnostics.timeouts++;
     sendFenceDiagnostics.lastTimedOutType=x.type;
     resolve({ok:false,error:'send-fence-response-timeout',timedOut:true});
    },SEND_FENCE_RESPONSE_TIMEOUT_MS)});
    try{
     const receipt=await Promise.race([request,deadline]);
     if(x.type==='CS3_MARK_CLICKED'&&receipt?.ok&&matchesReviewedBody)
      return {...receipt,matchesReviewedBody};
     return receipt;
    }finally{clearTimeout(timeoutId);recordMsgTiming(x.type,performance.now()-sentAt)}
   }
   const sentAt=performance.now();
   try{return await chrome.runtime.sendMessage(x)}
   finally{recordMsgTiming(x?.type,performance.now()-sentAt)}
  }catch(e){
   if(isInvalidContextError(e)){stopInvalidatedContext('message-context-invalidated');return null}
   runtimeAlive()
   return null;
  }
 };
 const state={terminalPrepareLastError:null,manualNowPending:null,manualNowDiagnostic:null,manualContinueIntent:null,lastTrustedComposerInputAt:0,manualSubmissionIntent:null,busy:false,checkQueued:false,checkBusySkips:0,checkReruns:0,checkStartedAt:0,queuedCheckTimerId:null,signature:'',lastError:'',lastCheck:0,errorContinueClaim:null,sendStage:'idle',sendButton:'',deliveryNotice:'',deliveryConversation:'',retryCooldownUntil:0,retryCooldownConversation:'',unansweredSince:0,unansweredKey:'',lastGenerationSeenAt:0,pendingNotice:'',latestAnswerSignature:'',latestAnswerSince:0,graceOverlapKey:'',graceOverlapRecognitions:0,graceWakeupSchedules:0,latestScheduleFromStopMs:null,terminalStabilityMode:'normal',terminalStabilityTimerId:null,securityRetryNow:null,manualRetryNow:null,manualResyncBusy:false,continuePhrase:'',continueSendTiming:null,clickedSendProof:null,clickedReconciliationProbe:null};
 const {countdown,countdownVisibleDeadline,syncCountdown,renderCountdown,showCountdownNode,
  requestContinueNow,manualIntentFresh,shortcutContinueNow,getCountdownNode}=window.__CS3ContentFactories.countdownUI({
   state,lifecycle,msg,eventSafely,B,continuationText,NOTICE_GAP_PX,
   check:(...args)=>check(...args),conversation:(...args)=>conversation(...args),
   messages:(...args)=>messages(...args),messageRole:(...args)=>messageRole(...args),
   editor:(...args)=>editor(...args),editorSelection:(...args)=>editorSelection(...args),
   editorValue:(...args)=>editorValue(...args),
   activeGeneration:(...args)=>activeGeneration(...args),signature:(...args)=>signature(...args),
   observeSignatureStability:(...args)=>observeSignatureStability(...args),
   sendExactDraftNow:(...args)=>sendExactDraftNow(...args)
 });
 // The visual timer never authorizes a Continue send. Poll rapidly only while
 // a visible running countdown (or retry cooldown) needs tenths-of-a-second.
 // Idle and background tabs must not wake up or traverse the composer at 10Hz.
 let lastTimerRuntimeCheck=0;
 function countdownTickDelay(){
  if(document.hidden)return 1000;
  if(countdown.visible&&!countdown.paused)return 100;
  if(state.retryCooldownUntil>Date.now() && state.deliveryNotice)return 100;
  return 750;
 }
 function scheduleCountdownTick(){
  if(lifecycle.stopped)return;
  countdownTickTimerId=setTimeout(()=>{
   countdownTickTimerId=null;
   if(lifecycle.stopped)return;
   perfAudit.uiTicks++;
   const now=Date.now();
   if(now-lastTimerRuntimeCheck>=500){lastTimerRuntimeCheck=now;if(!runtimeAlive())return;}
   try{renderCountdown()}catch(e){
    if(isInvalidContextError(e))stopInvalidatedContext('render-context-invalidated');
    else if(!lifecycle.stopped)state.lastError='timer: '+String(e);
   }finally{scheduleCountdownTick();}
  },countdownTickDelay());
 }
 scheduleCountdownTick();


 const {conversation,isRendered,messageRole,messages,messageText,messageId,turnAnchor,timingTurnText,smartTurnProse,nativeReplyComplete,terminalRecovered,invalidateHistory,toolbarlessTailProbe,toolbarlessTailStableMs,completionActionFollows,evidenceAfterLastUser,recognitionStatus,recognitionProbe}=
   window.__CS3ContentFactories.history({B,perfAudit,activeGeneration:()=>activeGeneration(),hasVisibleStop:()=>generationProbe().stopControls>0,manualTailAccept:()=>manualIntentFresh(conversation())});
 // Writer/Thinking/Code blocks also have writable ProseMirror and textarea
 // surfaces.  Only the chat composer, adjacent to ChatGPT Send/Voice controls,
 // can be used for Auto Continue.  Never write into a reply's embedded editor.
 const editorCandidates=()=>Array.from(document.querySelectorAll('#prompt-textarea,[data-testid="prompt-textarea"],[contenteditable][role="textbox"],.ProseMirror[contenteditable],textarea[placeholder],textarea[aria-label]'));
 // SmartContinue: the octane renderer's submit control is button[data-composer-submit] ("Send message").
 const composerActionSelector=B('send')+',button[data-testid="send-button"],button[data-composer-submit],button[aria-label="Send message"],'+B('startVoice')+','+B('dictate')+',button[data-testid="stop-button"]';
 const isForeignEditor=el=>!!el?.closest('nav,aside,[role="dialog"],#relay-countdown,[id^="chatsequel-"],[data-testid="chatgpt-writing-block"],[class*="writing-block-editor"],[class*="magic-edit-minimal"],[class*="writing-block"],[class*="WritingBlock"],[class*="DilResponseRoot"],[aria-label="Start writing"]') || /^(?:Start writing|Edit writing block)$/i.test(el?.getAttribute('aria-label')||'');
 const editorContext=el=>{
  if(!el||!el.isConnected||isForeignEditor(el)||el.getAttribute('contenteditable')==='false'||el.disabled||el.readOnly)return null;
  if(el.matches('textarea')){
   if(el.getAttribute('type')==='hidden')return null;
  }else if(!el.isContentEditable)return null;
  if(!el.getClientRects().length||getComputedStyle(el).visibility==='hidden')return null;
  // Even if the old #prompt-textarea ID exists, it is not trustworthy when
  // a Writing Block or another composer has replaced the input surface.
  let ancestor=el.parentElement;
  for(let depth=0;ancestor && depth<11;depth++,ancestor=ancestor.parentElement){
   if(ancestor.matches('main,body,html,[role="main"]')||ancestor.id==='relay-countdown')break;
   const controls=Array.from(ancestor.querySelectorAll(composerActionSelector)).filter(button=>
    !isForeignEditor(button)&&button.getClientRects().length && getComputedStyle(button).visibility!=='hidden');
   if(!controls.length)continue;
   // A large chat transcript is not a composer, even if it contains Send.
   const r=ancestor.getBoundingClientRect();
   if(r.height>400 && !ancestor.matches('form,#composer-form,[data-testid="composer"],[class*="composer"],[class*="Composer"]'))continue;
   return {ancestor,depth,controls};
  }
  return null;
 };
 const editorSelection=()=>{
  const candidates=editorCandidates();
  const options=candidates.map(el=>({el,context:editorContext(el)})).filter(x=>x.context);
  if(!options.length)return null;
  // If multiple inputs share the same composer root, prefer the actual
  // interactive textbox over mirror/auxiliary textarea fields.
  options.sort((a,b)=>{
   const rank=x=>{
    const el=x.el;
    const explicit=el.id==='prompt-textarea'||el.matches('[data-testid="prompt-textarea"]');
    const editable=el.isContentEditable && el.matches('[role="textbox"]');
    const role=el.isContentEditable;
    return (explicit?100:0)+(editable?40:role?20:0)-x.context.depth;
   };
   return rank(b)-rank(a);
  });
  return options[0];
 };
 const editor=()=>editorSelection()?.el||null;
 // v2.4.53: invisible/bidi control characters are not text. In a Hebrew (RTL) ChatGPT the composer can hold LRM/RLM/ZWSP/BOM
 // although it looks empty (placeholder visible); String.trim() does not remove them, so the composer counted as
 // "not empty" and the pending continuation waited for hours (DEBUG v2.4.52: stage composer-not-empty, count stuck at 168).
 const INVISIBLE_COMPOSER_CHARS=/[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
 const editorRawValue=el=>el?.matches('textarea')?el.value:(el?.innerText||'');
 const editorValue=el=>String(editorRawValue(el)).replace(INVISIBLE_COMPOSER_CHARS,'');
 // Metadata only (no composer text): lets DEBUG show WHY a composer counted as non-empty.
 const editorTextDiagnostic=el=>{
  if(!el)return null;
  const raw=String(editorRawValue(el)),clean=raw.replace(INVISIBLE_COMPOSER_CHARS,'');
  const hiddenChars=raw.length-clean.length;
  const kinds=[...new Set(Array.from(raw).filter(ch=>ch.replace(INVISIBLE_COMPOSER_CHARS,'')!==ch).map(ch=>'U+'+ch.codePointAt(0).toString(16).toUpperCase().padStart(4,'0')))].slice(0,6);
  return {rawLength:raw.length,visibleLength:clean.trim().length,hiddenChars,hiddenKinds:kinds,
   looksEmptyToUser:clean.trim().length===0,
   placeholderPresent:!!el.querySelector?.('[data-placeholder],.placeholder'),
   paragraphs:el.querySelectorAll?.('p').length||0,tag:el.tagName?.toLowerCase()||''};
 };
 const editorProbe=()=>{
  const chosen=editorSelection();
  return {
   candidates:editorCandidates().slice(0,12).map(el=>{
    const context=editorContext(el);
    return {tag:el.tagName.toLowerCase(),id:el.id||'',role:el.getAttribute('role')||'',label:el.getAttribute('aria-label')||'',contenteditable:el.getAttribute('contenteditable'),isContentEditable:el.isContentEditable,
     visible:!!el.getClientRects().length,writingBlock:isForeignEditor(el),nearComposerAction:!!context,accepted:!!context,chosen:chosen?.el===el};
   }),
   selected:!!chosen,selectedTag:chosen?.el?.tagName.toLowerCase()||'',selectedRole:chosen?.el?.getAttribute('role')||'',
   selectedText:editorTextDiagnostic(chosen?.el),
   contentEditableCount:document.querySelectorAll('[contenteditable]').length,
   promptIdCount:document.querySelectorAll('#prompt-textarea').length
  };
 };
 // A visible Stop control belongs to an active ChatGPT response. New UI builds
 // rename its aria label/test id; recognize those variants but never buttons
 // inside the extension itself. A short grace period covers React transitions
 // between Stop and the completed-response toolbar.
 // Site security verification is never automated. Do not click Cloudflare
 // frames, CAPTCHA controls, human-verification buttons or challenge widgets.
 const interactiveSecurityProbe=()=>{
  const selectors=['iframe[src*="challenges.cloudflare.com"]','iframe[src*="turnstile"]',
   'iframe[title*="challenge" i]','iframe[title*="captcha" i]',
   'input[name="cf-turnstile-response"]','[data-sitekey]','#challenge-form',
   '[class*="cf-turnstile"]','[id*="cf-challenge"]'];
  if(selectors.some(sel=>Array.from(document.querySelectorAll(sel)).some(el=>el.isConnected &&
   el.getClientRects().length)))return true;
  return Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], form')).some(el=>
   el.getClientRects().length>0 && !el.closest('#relay-countdown,[id^="chatsequel-"]') &&
   /verify you are human|checking your browser|security verification|captcha|אמת.*אנושי/i.test((el.innerText||'').slice(0,700)) &&
   !el.closest('[class*="MarkdownRoot"],[class*="DilResponseRoot"]'));
 };
 // Another continuation extension is enabled on this page (shared adapter in
 // src/shared/chatgpt-ui/labels.js). Relay then holds its own automatic sends.
 const foreignContinuationProbe=()=>window.CS3_UI_LABELS?.foreignContinuationActive?.()===true;
 const generationProbe=()=>{
  const selector='button[data-testid="stop-button"],button[data-testid*="stop" i],'+B('stop');
  const buttons=Array.from(new Set([...document.querySelectorAll(selector),...document.querySelectorAll('button[title]')])).filter(button=>
   button.isConnected && isRendered(button) && !button.disabled &&
   !button.closest('[id^="chatsequel-"],[id^="relay-"],#cs3-teacher,nav,aside,[role="dialog"]') &&
   (button.matches(selector)||window.CS3_UI_LABELS?.matchControl?.('stop',button)));
  // SmartContinue: native streaming markers on the reply itself are independent generation evidence.
  const streamingMarkers=Array.from(document.querySelectorAll('main [data-message-streaming]:not([data-message-streaming="false"]),main [data-is-streaming="true"],main .result-streaming'))
   .filter(el=>isRendered(el)&&!el.closest('[id^="chatsequel-"],[id^="relay-"],nav,aside,[role="dialog"]')).length;
  const now=Date.now();
  if(buttons.length||streamingMarkers)state.lastGenerationSeenAt=now;
  return {active:buttons.length>0 || streamingMarkers>0 || (state.lastGenerationSeenAt>0 && now-state.lastGenerationSeenAt<2500),stopControls:buttons.length,streamingMarkers,graceMs:state.lastGenerationSeenAt?Math.max(0,2500-(now-state.lastGenerationSeenAt)):0};
 };
 const activeGeneration=()=>generationProbe().active;
 const policyMessages=new Set(['CS3_OBSERVE','CS3_CLAIM','CS3_CLAIM_EXACT_DRAFT_NOW','CS3_MARK_CLICKED',
  'CS3_MANUAL_REBASE_PENDING','CS3_AUTO_REBASE_PENDING','CS3_REBASE_PENDING','CS3_REBASE_OWNED_DRAFT_PENDING']);
 async function reviewVisibleReply(message,conv){
  const key=message.newSignature||message.signature;
  const turns=messages(),last=turns.at(-1);
  if(!last||messageRole(last)!=='assistant'||conv!==message.conversation||signature(last)!==key)return null;
  const body=smartTurnProse(last);
  const smart=window.__CS3ContentFactories.scSmartReview({turns,last,role:messageRole,text:messageText,
   phrase:continuationText(state.continuePhrase).trim(),prose:n=>n===last?body:smartTurnProse(n),
   followsDelivery:state.scTiming?.followsDeliveredTurn(conv,key,turns.at(-2))===true});
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(key+'\u0000'+body));
  return {evidence:{signature:key,conversation:conv,digest:Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join(''),
   smart,timing:message.timingEvidence??state.scTiming?.cachedFor(key,conv)??null},
   matchesBody:()=>smartTurnProse(messages().at(-1))===body};
 }
 const signature=el=>{const id=(typeof messageId==='function'?messageId(el):'')||el.getAttribute('data-message-id')||el.closest('[data-message-id]')?.getAttribute('data-message-id')||'';const t=messageText(el);return `${conversation()}|${id}|${t.length}|${t.slice(0,160)}|${t.slice(-160)}`};
 // Conservative comparison: a streaming answer can gain text while still being
 const answerPrefix=s=>{const m=/^[^|]+\|[^|]*\|[0-9]+\|/.exec(s||'');return m?s.slice(m[0].length,m[0].length+96):''};
 const sameAnswer=(a,b)=>{const x=answerPrefix(a),y=answerPrefix(b);return x.length===96&&y.length===96&&x===y};
 const observeSignatureStability=key=>{
  if(state.latestAnswerSignature!==key){state.latestAnswerSignature=key;state.latestAnswerSince=Date.now();}
  return Date.now()-state.latestAnswerSince;
 };


 // Detect the original failed delivery banner, even when ChatGPT renders it
 // outside <main> as a sibling/portal. A Retry button is only accepted from
 // the same compact, visible banner; never click a generic Retry elsewhere.
 // Stage 3B: deliveryProbes kept in an isolated content-world factory.
 const {deliveryErrorProbe,deliveryProbeDebug,deliveryFingerprint}=window.__CS3ContentFactories.deliveryProbes({L,isRendered,messageText,state});
 // Stage 3B: continuationSend kept in an isolated content-world factory.
 const {awaitSendConfirmation,sendText,sendExactDraftNow,sendExactDraftCore,sendResumeAtOnce,handleFailedDelivery,sendErrorContinueOnce,verifyFreshClickedSend,verifyPostClickGeneration,clearClickedProof}=window.__CS3ContentFactories.continuationSend({foreignContinuationProbe,B,activeGeneration,generationProbe,conversation,editor,editorContext,editorValue,isForeignEditor,lifecycle,msg,runtimeAlive,signature,state,syncCountdown,continuationText,messages,messageRole,messageText,deliveryErrorProbe,deliveryFingerprint,handoffLimitProbe:(...a)=>handoffLimitProbe(...a),platformLimitBannerProbe:(...a)=>platformLimitBannerProbe(...a),renderCountdown,check:(...a)=>check(...a),prepareHandoff:(...a)=>prepareHandoff(...a)});
 // Stage 3B: autoContinue kept in an isolated content-world factory.
 const {check,closedTabReceipt}=window.__CS3ContentFactories.autoContinue({foreignContinuationProbe,sendExactDraftCore,B,L,activeGeneration,conversation,editor,editorValue,interactiveSecurityProbe,lifecycle,msg,observeSignatureStability,perfAudit,prepareHandoff:(...a)=>prepareHandoff(...a),sameAnswer,sendText,signature,state,continuationText,stopInvalidatedContext,syncCountdown,generationProbe,terminalEvidenceProbe:(...a)=>terminalEvidenceProbe(...a),platformLimitBannerProbe:(...a)=>platformLimitBannerProbe(...a),handoffLimitProbe:(...a)=>handoffLimitProbe(...a),terminalErrorNewChatProbe:(...a)=>terminalErrorNewChatProbe(...a),deliveryErrorProbe,deliveryFingerprint,messages,messageRole,messageText,handleFailedDelivery,sendErrorContinueOnce,verifyFreshClickedSend,clearClickedProof,isRendered,terminalRecovered,countdownVisibleDeadline,nativeReplyComplete,toolbarlessTailStableMs,requestContinueNow,manualIntentFresh,completionActionFollows,recognitionStatus,evidenceAfterLastUser});
 // Stage 3A: limit and HANDOFF probes, still evaluated only by callers.
 const {assistantHandoffRequestProbe,platformLimitBannerProbe,handoffLimitProbe,terminalErrorNewChatProbe}=
   window.__CS3ContentFactories.handoffDetection({B,L,isRendered,activeGeneration:()=>activeGeneration(),messages,messageRole,messageText});
 // SmartContinue Timing mode: measurement only (src/smartcontinue/content/timing.js).
 try{state.scTiming=window.__CS3ContentFactories.scTiming?.({conversation,messages,messageRole,messageText,messageId,turnAnchor,timingTurnText,generationProbe,editor,lifecycle,signature,
  postClickGeneration:verifyPostClickGeneration})||null}catch(_e){state.scTiming=null}


 // Collect source-page evidence in original order, including visible earlier
 // user requests, not just the last 12 (often only "Continue" messages).
 const handoffExcerptText=el=>{const t=messageText(el);return t.length<=5600?t:t.slice(0,3100)+'\n[...middle omitted...]\n'+t.slice(-2400)};
 const collectHandoffEvidence=()=>{
  const found=messages().map(el=>({role:messageRole(el)==='assistant'?'Assistant':'User',text:handoffExcerptText(el)}))
   .filter(t=>String(t.text||'').trim().length>1);
  if(found.length>=2&&found.some(t=>t.role==='Assistant')&&found.some(t=>t.role==='User'))return found.length>95?[...found.slice(0,5),...found.slice(-90)]:found;
  // Context gathering ONLY: never use this fallback for sending authorization.
  // Separate rendered user bubbles and assistant reply roots, exclude nested
  // roots and invisible/extension elements, and preserve DOM chronology.
  const main=(()=>{const a=Array.from(document.querySelectorAll('main'));return a.find(m=>m.getClientRects().length>0)||a[0]||document.querySelector('[role="main"]')||null})();
  if(!main)return found;
  const candidates=Array.from(main.querySelectorAll('.whitespace-pre-wrap,[class*="MarkdownRoot"],[class*="DilResponseRoot"]'))
   .filter(el=>isRendered(el)&&!el.closest('form,[role="dialog"],#relay-countdown,[id^="chatsequel-"],#relay-handoff-automatic'))
   .filter(el=>el.matches('.whitespace-pre-wrap')?!el.closest('[class*="MarkdownRoot"],[class*="DilResponseRoot"]'):
      !el.parentElement?.closest('[class*="MarkdownRoot"],[class*="DilResponseRoot"]'))
   .map(el=>({role:el.matches('.whitespace-pre-wrap')?'User':'Assistant',text:handoffExcerptText(el)}))
   .filter(t=>String(t.text||'').trim().length>1);
  const better=candidates.length>found.length?candidates:found;
  return better.length>95?[...better.slice(0,5),...better.slice(-90)]:better;
 };
 let handoffCheckedAt=0;
 async function prepareHandoff(probe=handoffLimitProbe()){
  try{
   if(lifecycle.stopped||!probe.verified)return false;
   const conv=conversation();if(!conv)return false;
   if(activeGeneration())return false;
   if(Date.now()-handoffCheckedAt<1500 && probe.source!=='manual-user-request')return false;
   handoffCheckedAt=Date.now();
   const ss=(await msg({type:'CS3_STATE'}))?.state;
   if(!ss?.enabled||ss.paused)return false;
   // Bind assistant-initiated HANDOFF to the specific current answer. A stale
   // existing wait-open record must not be reused for a different request.
   const sourceAnswer=messages().at(-1);
   const directive=probe.source==='assistant-handoff-request'?probe.checked?.find(x=>x.hasDirective)?.directivePreview||'':'';
   // Use a stable answer prefix: dynamically hydrated citations or trailing
   // UI content must not make the same assistant request restart the 30s timer.
   const answerSignature=sourceAnswer?signature(sourceAnswer):'';
   const answerPrefix=answerSignature.replace(/^[^|]+\|[^|]*\|[0-9]+\|/,'').slice(0,96);
   const identity=directive+'|'+answerPrefix;
   let keyHash=2166136261;
   for(let i=0;i<identity.length;i++){keyHash^=identity.charCodeAt(i);keyHash=Math.imul(keyHash,16777619)}
   const requestKey=probe.source==='assistant-handoff-request'?'assistant:'+String(keyHash>>>0):null;
   if(ss.handoff?.conversation===conv && (probe.source!=='assistant-handoff-request'||
      ss.handoff.requestKey===requestKey))return true;
   const title=document.title.replace(/\s*[-|]\s*ChatGPT.*$/i,'').trim()||'ChatGPT conversation';
   const previous=typeof ss.lastDone==='string'?ss.lastDone.split('|').slice(3).join('|'):'';
   const trigger=probe.source==='assistant-handoff-request'?'Assistant explicitly requested handoff':
    probe.source==='stalled-continuation-review'?'Unresponsive chat (60+ seconds); human review is required; NOT a verified length limit':
    probe.source==='verified-terminal-response-failure'?'Verified native ChatGPT terminal delivery error after unanswered continuation; no Retry, Start new chat offered':
    probe.source==='manual-user-request'?'User-requested handoff':
    probe.source==='configured-continuation-limit'?'User-configured continuation limit':
    'Verified ChatGPT conversation-length limit';
   const prompt='CS3_V2_WORKER_CAPTURE:'+conv;
   if(activeGeneration())return false; // generation could start during async context collection
   const reviewOnly=probe.source==='stalled-continuation-review';
   const result=await msg({type:reviewOnly?'CS3_HANDOFF_REVIEW_BACKUP':'CS3_HANDOFF_PREPARE',conversation:conv,prompt,source:probe.source,requestKey,
    ...(probe.source==='verified-terminal-response-failure'?{unansweredSince:state.unansweredSince}: {})});
   if(result?.prepared){state.lastError='';state.terminalPrepareLastError=null;syncCountdown(null,conv);state.deliveryConversation=conv;
    if(result.reviewOnly){state.deliveryNotice='השיחה לא השיבה — נשמר גיבוי HANDOFF לבדיקה. HANDOFF NOW דורש אישור נפרד';state.sendStage='handoff-review-backup-ready';return true;}
    const boundary=probe.source==='configured-continuation-limit'?'הושג מספר ההמשכים שהוגדר':probe.source==='manual-user-request'?'הוכן HANDOFF לפי בקשתך':probe.source==='assistant-handoff-request'?'ChatGPT ביקש HANDOFF':probe.source==='stalled-continuation-review'?'השיחה לא החזירה תשובה — הוכן HANDOFF לבדיקה':probe.source==='verified-terminal-response-failure'?'שגיאת מסירה סופית מאומתת — הוכן HANDOFF אוטומטי':'זוהתה מגבלת השיחה';
    state.deliveryNotice=boundary+' — HANDOFF מוכן בחלונית התוסף';state.sendStage='handoff-prepared';return true}
   state.lastError='handoff preparation: '+(result?.error||'unavailable');state.terminalPrepareLastError={at:Date.now(),source:probe.source,error:result?.error||'unavailable'};return false;
  }catch(e){
   if(isInvalidContextError(e))stopInvalidatedContext();
   else if(!lifecycle.stopped)state.lastError='handoff: '+String(e);
   return false;
  }
 }
 // Catch any exceptional asynchronous callback failure at its own boundary.
 // Do not suppress unrelated page errors or hide real Conversation Relay failures.
 const runSafely=fn=>{if(!runtimeAlive())return;try{Promise.resolve(fn()).catch(e=>{
  if(isInvalidContextError(e))stopInvalidatedContext();
  else if(!lifecycle.stopped)state.lastError='callback: '+String(e);
 })}catch(e){if(isInvalidContextError(e))stopInvalidatedContext();else if(!lifecycle.stopped)state.lastError='callback: '+String(e)}};
 // Conversation Relay's own badge/tooltip updates are not ChatGPT replies. Ignore
 // their mutations so they cannot repeatedly trigger a full transcript scan.
 const extensionOwnedMutation=record=>{
  const el=record.target?.nodeType===1?record.target:record.target?.parentElement;
  const owned='#relay-countdown,#relay-handoff-automatic,#relay-status-badge,'+
   '#relay-handoff-countdown,#relay-prior-handoff-notice,'+
   '#chatsequel-teach-button,#cs3-teacher,.cs3-graphic-tooltip';
  if(el?.closest?.(owned))return true;
  // A top-level append/remove has document/body as target. Suppress it only
  // if every added/removed element belongs to Conversation Relay; never skip page UI.
  const nodes=[...record.addedNodes,...record.removedNodes].filter(n=>n.nodeType===1);
  return nodes.length>0 && nodes.every(n=>n.matches?.(owned));
 };
 let domChangeBurstAt=0;
 lifecycle.observer=new MutationObserver(changes=>{
  if(!runtimeAlive())return;
  perfAudit.observerBatches++;
  if(changes.every(extensionOwnedMutation)){perfAudit.observerExtensionOnly++;return;}
  invalidateHistory(); // any real document change invalidates recognized turns
  perfAudit.observerScheduled++;
  const now=Date.now();
  if(!domChangeBurstAt)domChangeBurstAt=now;
  // A continuously mutating ChatGPT page must not postpone a completion check
  // forever. Coalesce ordinary mutations for 350ms, with a hard 1.2s ceiling.
  const wait=Math.max(0,Math.min(350,1200-(now-domChangeBurstAt)));
  clearTimeout(window.__cs3Debounce);
  window.__cs3Debounce=setTimeout(()=>{
   domChangeBurstAt=0;window.__cs3Debounce=null;runSafely(check);
  },wait);
 });
 lifecycle.observer.observe(document.documentElement,{subtree:true,childList:true,characterData:true});
 lifecycle.onInput=event=>{if(!runtimeAlive())return;if(!event.target?.closest?.('#relay-countdown') && (event.target===editor()||editor()?.contains(event.target))){
  if(event.isTrusted && window.__CS3_OWNED_CONTINUATION_DRAFT?.phase!=='inserting'){
   state.lastTrustedComposerInputAt=Date.now();
   // Do not allow a user-edited phrase to retain a persisted extension marker.
   if(window.__CS3_OWNED_CONTINUATION_DRAFT || state.persistedOwnedDraftReadyAt || state.activeContinueClaimToken)
    void msg({type:'CS3_OWNED_DRAFT_REVOKE',conversation:conversation(),
     claimToken:window.__CS3_OWNED_CONTINUATION_DRAFT?.claimToken??
      state.persistedOwnedDraftClaimToken??state.activeContinueClaimToken});
  }
  clearTimeout(window.__cs3ComposerDebounce);window.__cs3ComposerDebounce=setTimeout(()=>runSafely(check),120)}};
 document.addEventListener('input',lifecycle.onInput,true);
 lifecycle.onManualSubmit=event=>{
  if(!event.isTrusted||!runtimeAlive())return;
  const input=editor(),form=input?.closest('form');
  if(!input||!form||!editorValue(input).trim()||window.__CS3_OWNED_CONTINUATION_DRAFT)return;
  const target=event.target;
  const key=event.key;
  const enter=event.type==='keydown'&&key==='Enter'&&!event.shiftKey&&
   !event.isComposing&&(target===input||input.contains(target));
  const clickedSend=event.type==='click'&&target?.closest?.('button[aria-label="Send"],button[data-testid="send-button"],button[aria-label="שלח"],button[type="submit"]')?.closest('form')===form;
  const submitted=event.type==='submit'&&target===form;
  if(!enter&&!clickedSend&&!submitted)return;
  const turns=messages(),last=turns.at(-1);
  state.manualSubmissionIntent={conversation:conversation(),at:Date.now(),
   originSignature:last&&messageRole(last)==='assistant'?signature(last):''};
 };
 document.addEventListener('keydown',lifecycle.onManualSubmit,true);
 document.addEventListener('click',lifecycle.onManualSubmit,true);
 document.addEventListener('submit',lifecycle.onManualSubmit,true);
 // The periodic safety poll remains a fallback, but must not queue a second
 // expensive full scan while one is already in flight. DOM/focus events can
 // request one coalesced post-check rerun independently.
 // V2 context capture is observational: never changes automatic Send or HANDOFF authorization.
 let betaCaptureBusy=false;
 const betaCapturedNodes=new WeakMap();
 async function captureBetaContext(){
  if(lifecycle.stopped||betaCaptureBusy||!runtimeAlive())return;
  const conv=conversation();if(!/^[0-9a-f-]{36}$/i.test(conv))return;
  betaCaptureBusy=true;
  try{
   if(lifecycle.stopped||conversation()!==conv||activeGeneration())return;
   const selected=[],occurrences=new Map();let batchBytes=0;
   for(const node of messages()){
    const role=messageRole(node)==='assistant'?'Assistant':messageRole(node)==='user'?'User':null;
    if(!role)continue;
    const text=messageText(node);if(text.trim().length<2)continue;
    const occurrenceKey=role+'\0'+text;
    const occurrence=occurrences.get(occurrenceKey)||0;
    occurrences.set(occurrenceKey,occurrence+1);
    const sourceMessageId=node.getAttribute('data-message-id')||node.closest('[data-message-id]')?.getAttribute('data-message-id')||'';
    const signature=conv+'|'+role+'|'+sourceMessageId+'|'+text.length+'|'+text.slice(0,60)+'|'+text.slice(-60);
    if(betaCapturedNodes.get(node)===signature)continue;
    const estimatedBytes=new TextEncoder().encode(text).length;
    if(selected.length&&batchBytes+estimatedBytes>950*1024)break;
    selected.push({node,signature,role,text,sourceMessageId,occurrence});
    batchBytes+=estimatedBytes;
    if(selected.length>=18)break;
   }
   if(!selected.length)return;
   const betaExcerpt=text=>text.length<=3500?text:
    text.slice(0,1900)+'\n[...middle omitted from observed message...]\n'+text.slice(-1500);
   const turns=selected.map(x=>({role:x.role,text:betaExcerpt(x.text)}));
   const archiveTurns=selected.map(({role,text,sourceMessageId,occurrence})=>({role,text,sourceMessageId,occurrence}));
   const result=await msg({type:'CS3_BETA_CAPTURE',conversation:conv,turns,archiveTurns});
   if(result?.ok&&conversation()===conv)for(const {node,signature} of selected)betaCapturedNodes.set(node,signature);
  }catch(_e){/* Leave uncaptured nodes pending for next poll. */}
  finally{betaCaptureBusy=false;}
 }
 lifecycle.intervals.push(setInterval(()=>{if(!state.busy||(state.checkStartedAt>0&&Date.now()-state.checkStartedAt>=180000))runSafely(check)},2000),
  setInterval(()=>runSafely(prepareHandoff),7500),setInterval(()=>runSafely(captureBetaContext),12000));
 lifecycle.intervals.push(setTimeout(()=>runSafely(captureBetaContext),1600));
 // v2.4.32: PASSIVE read-only detection log for DEBUG. Records WHEN turn/toolbar detection changes
 // (assistant turns recognized, Read aloud / Copy message counts, Stop, open file viewer, focus).
 // Never clicks, types, sends, or writes storage; ring buffer of 25 entries, numbers/booleans only.
 const detectionSample=()=>{
  const main=(()=>{const a=Array.from(document.querySelectorAll('main'));return a.find(m=>m.getClientRects().length>0)||a[0]||document.querySelector('[role="main"]')||document.body})();
  let assistants=0;try{assistants=messages().filter(x=>messageRole(x)==='assistant').length}catch(_e){assistants=-1}
  return {assistants,readAloud:main.querySelectorAll(B('readAloud')).length,copyMessage:main.querySelectorAll(B('copyMessage')).length,
   stop:generationProbe().stopControls>0,
   fileViewer:!!document.querySelector('#popcorn-formula-bar,[data-testid^="popcorn-"]'),
   visible:document.visibilityState==='visible',focused:document.hasFocus(),sendStage:state.sendStage};
 };
 const detectionSampler=()=>{
  try{
   const cur=detectionSample(),prev=state.detectionLast;
   const keyOf=x=>[x.assistants>0,x.readAloud>0,x.copyMessage>0,x.stop,x.fileViewer,x.visible,x.focused,x.sendStage].join('|');
   if(prev&&keyOf(prev)===keyOf(cur)){state.detectionLast=cur;return}
   const now=Date.now(),log=state.detectionLog||(state.detectionLog=[]);
   log.push({at:new Date(now).toISOString(),afterMs:state.detectionLastAt?now-state.detectionLastAt:0,...cur});
   if(log.length>25)log.splice(0,log.length-25);
   state.detectionLast=cur;state.detectionLastAt=now;
  }catch(_e){/* diagnostics only */}
 };
 lifecycle.intervals.push(setInterval(detectionSampler,2000));
 lifecycle.onPageCheck=()=>runSafely(check);
 window.addEventListener('pageshow',lifecycle.onPageCheck);window.addEventListener('focus',lifecycle.onPageCheck);document.addEventListener('visibilitychange',lifecycle.onPageCheck);
 const {safeLabel,terminalEvidenceProbe,decisionProbe,stalledResumeStatus,domProbe}=window.__CS3ContentFactories.diagnostics({B,activeGeneration,conversation,deliveryErrorProbe,editor,editorValue,generationProbe,handoffLimitProbe,interactiveSecurityProbe,isRendered,messageRole,messageText,messages,signature,state,platformLimitBannerProbe,terminalRecovered,evidenceAfterLastUser,recognitionProbe});
 lifecycle.onMessage=(message,sender,reply)=>{if(!runtimeAlive())return;
  if(message?.type==='CS3_CONTENT_PING'){reply({ok:true,contentVersion:CONTENT_VERSION});return}
  if(message?.type==='CS3_CHECK'){runSafely(check);reply({ok:true});return}
  // v2.4.46: alarm wake. Ignored unless THIS monitor has already seen the tab ENABLED, so a disabled tab is never
  // touched (check() would call stopInvalidatedContext('tab-inactive') and remove the Conversation Relay strip).
  if(message?.type==='CS3_WAKE'){const eligible=state.wakeEligible===true;if(eligible&&message.probe!==true)runSafely(check);
   // v2.4.55: report the page-side stage (and a short error, no user content) so the worker can trace and self-heal a stall.
   reply({ok:true,wake:eligible,stage:String(state.sendStage||'').slice(0,72),lastError:String(state.lastError||'').slice(0,120),detail:String(state.sendDetail||'').slice(0,72)});return}
  if(message?.type==='CS3_RESUME_AT_EXECUTE'){
   Promise.resolve(sendResumeAtOnce(message.nonce,message.conversation))
    .then(reply,e=>reply({ok:false,error:String(e)}));
   return true;
  }
  // Read-only live gate for an EXPLICIT popup recovery of a legacy clicked
  // claim. Never use this to infer that an old Send succeeded automatically.
  // Worker-side fresh validation before arming a ONE-TIME replay of the
  // identical, still-unsent continuation. The message does not send anything.
  if(message.type==='CS3_OWNED_DRAFT_GUARD'){
   const input=editor(),turns=messages(),last=turns.at(-1);
   const cv=conversation(),ctx=input&&editorContext(input);
   const form=input?.closest('form');
   const attachmentScope=form||ctx?.ancestor;
   const hasAttachments=!!attachmentScope?.querySelector('[data-testid*="attachment-preview"], [data-testid*="file-chip"], [data-testid*="uploaded-file"]');
   const owned=window.__CS3_OWNED_CONTINUATION_DRAFT;
   const locallyAltered=state.lastTrustedComposerInputAt>message.readyAt ||
    (state.manualSubmissionIntent?.conversation===cv&&
     state.manualSubmissionIntent.at>=message.readyAt)||
    (!!owned&&owned.conversation===cv&&owned.signature===message.signature&&owned.phase==='confirmed');
   const ok=!!input&&!!ctx&&input.isConnected&&
    editorValue(input).trim()===String(message.phrase||'').trim()&&
    cv===message.conversation&&!!last&&messageRole(last)==='assistant'&&
    signature(last)===message.signature&&!activeGeneration()&&
    !hasAttachments&&!locallyAltered&&!interactiveSecurityProbe()&&
    !platformLimitBannerProbe().verified&&!handoffLimitProbe().verified;
   reply({ok,conversation:cv,signature:last&&messageRole(last)==='assistant'?signature(last):'',
    exact:!!input&&editorValue(input).trim()===String(message.phrase||'').trim(),
    hasAttachments,locallyAltered});return;
  }
  if(message.type==='CS3_STALE_EXACT_DRAFT_GUARD'){
   const input=editor(),turns=messages(),lastTurn=turns.at(-1);
   const cv=conversation(),phrase=String(message.phrase||'').trim();
   const owned=window.__CS3_OWNED_CONTINUATION_DRAFT;
   const sameOwned=!!owned&&owned.editor===input&&owned.conversation===cv&&
    owned.signature===message.currentAssistantSignature&&
    ['prepared','authorized','click-attempted','unverified'].includes(owned.phase);
   const container=input?.closest('form');
   const hasAttachments=!!container?.querySelector('[data-testid*="attachment-preview"], [data-testid*="file-chip"], [data-testid*="uploaded-file"]');
   reply({ok:!!input&&!!phrase&&editorValue(input).trim()===phrase&&
      !!lastTurn&&messageRole(lastTurn)==='assistant'&&
      signature(lastTurn)===message.currentAssistantSignature&&
      !activeGeneration()&&!interactiveSecurityProbe()&&
      !platformLimitBannerProbe().verified&&!handoffLimitProbe().verified&&
      !hasAttachments&&!(state.lastTrustedComposerInputAt>=message.claimedAt&&state.lastTrustedComposerInputAt>0),
     conversation:cv,assistantSignature:lastTurn&&messageRole(lastTurn)==='assistant'?signature(lastTurn):'',
     exactDraft:true,locallyOwned:sameOwned,generating:activeGeneration(),hasAttachments});return;
  }
  if(message.type==='CS3_CLOSED_TAB_PROOF'){
   const cv=conversation(),turns=messages();
   const proof=message.conversation===cv?closedTabReceipt({
    reason:'closed-tab-unconfirmed',phase:'clicked',claimedAt:message.claimedAt,
    sourceSignature:message.sourceSignature,claimedPhrase:message.claimedPhrase},turns,cv):null;
   const input=editor(),latest=turns.at(-1);
   reply({ok:!!proof,conversation:cv,
    sourceSignature:proof?.sourceSignature||null,
    assistantSignature:proof?.assistantSignature||null,
    generating:activeGeneration(),composerEmpty:!!input&&!editorValue(input).trim(),
    latestAssistant:latest&&messageRole(latest)==='assistant'?signature(latest):''});
   return;
  }
  if(message.type==='CS3_STALE_CLICKED_GUARD'){
   const input=editor();const challenge=deliveryErrorProbe();
   const turns=messages(),lastTurn=turns.at(-1);
   reply({ok:true,conversation:conversation(),contentVersion:CONTENT_VERSION,
    lastAssistantRole:lastTurn?messageRole(lastTurn):'',
    lastAssistantSignature:lastTurn&&messageRole(lastTurn)==='assistant'?signature(lastTurn):'',
    generating:activeGeneration(),composerPresent:!!input,composerEmpty:!!input&&!editorValue(input).trim(),
    securityBlocked:interactiveSecurityProbe()||challenge?.kind==='security-challenge',
    // A generic ChatGPT application error is not an assistant reply. A
    // processed-answer override must NEVER turn it into a second Continue.
    deliveryBlocked:!!challenge,
    limitBlocked:platformLimitBannerProbe().verified||handoffLimitProbe().verified});return;
  }
  if(message.type==='CS3_STALLED_RESUME_STATUS'){
   const probe=stalledResumeStatus();
   reply(probe);return;
  }
  if(message.type==='CS3_EXECUTE_STALLED_RESUME'){
   (async()=>{
    const probe=stalledResumeStatus();
    if(!probe.safe||probe.conversation!==message.conversation||probe.signature!==message.signature)
     return {ok:false,error:'page-no-longer-safe: '+probe.reason};
    const s=(await msg({type:'CS3_STATE'}))?.state;
    const p=s?.pending;
    if(!s?.enabled||s.paused||s.handoff||!p||!p.manualStalledResume||
       p.signature!==message.signature||p.conversation!==message.conversation||
       p.phase!=='pre-click'||!p.claimedAt||(!s.settings.unlimited&&s.count>=s.settings.maxContinues))
     return {ok:false,error:'manual-resume-claim-not-valid'};
    if(state.busy)return {ok:false,error:'content-already-busy'};
    state.busy=true;state.signature=p.signature;
    try{
     const phrase=continuationText(s.settings?.phrase);
     if(!editor()||editorValue(editor()).trim()||activeGeneration())
      return {ok:false,error:'composer-no-longer-empty-or-page-busy'};
     const confirmed=await sendText(phrase);
     if(confirmed){
      const r=await msg({type:'CS3_CONFIRM',signature:p.signature,conversation:p.conversation,claimToken:p.claimToken});
      if(r?.ok){state.lastError='';state.unansweredSince=0;state.unansweredKey='';return {ok:true,confirmed:true,state:r.state};}
      return {ok:false,error:'clicked-but-confirmation-state-not-persisted'};
     }
     // A click might have taken place. Such attempts remain durably fenced.
     if(['locate-editor','insert-text','locate-send-button','click-send'].includes(state.sendStage)){
      await msg({type:'CS3_PRECLICK_FAILED',signature:p.signature,conversation:p.conversation,
       claimToken:p.claimToken,
       stage:editorValue(editor()).trim()?'composer-not-empty':state.sendStage});
     }
     return {ok:false,error:state.lastError||'send-not-confirmed; do-not-repeat-automatically'};
    }finally{state.busy=false;state.lastCheck=Date.now()}
   })().then(reply,e=>reply({ok:false,error:String(e)}));
   return true;
  }
  if(message.type==='RELAY_SHORTCUT_CONTINUE_NOW'){
   // Only for the conversation the worker read: a tab that moved to another
   // conversation since then is not this shortcut's target.
   if(typeof message.conversation!=='string'||conversation()!==message.conversation){
    reply({ok:false,error:'continue-now-unavailable'});return;
   }
   Promise.resolve(shortcutContinueNow(message)).then(reply,e=>reply({ok:false,error:String(e)}));
   return true;
  }
  if(message.type==='CS3_COUNTDOWN_SNAPSHOT'){
   reply({ok:true,snapshot:window.__CS3_COUNTDOWN_SNAPSHOT?.()||null});return;
  }
  // Verify that a manually submitted user turn follows the assistant whose
  // unclaimed countdown was suspended by a user-owned draft. No text leaves
  // the page, and this probe cannot authorize a Send.
  if(message.type==='CS3_MANUAL_PROMPT_PROBE'){
   const cv=conversation(),input=editor(),turns=messages(),last=turns.at(-1);
   const hasLastUser=!!last&&messageRole(last)==='user';
   const oldAssistant=hasLastUser?turns.slice(0,-1).findLast(t=>
      messageRole(t)==='assistant'&&(signature(t)===message.signature||
       sameAnswer(message.signature,signature(t)))):null;
   const ok=!!input&&!editorValue(input).trim()&&hasLastUser&&
     !!oldAssistant&&cv===message.conversation&&
     !window.__CS3_OWNED_CONTINUATION_DRAFT;
   reply({ok,conversation:cv,hasLastUser,oldAssistantMatched:!!oldAssistant,
     composerEmpty:!!input&&!editorValue(input).trim()});return;
  }
  if(message.type==='CS3_SAFE_RESUME'){
   const input=editor(),hasText=!!editorValue(input).trim(),generating=activeGeneration();
   const history=messages(),last=history.at(-1);
   const matching=!!last && messageRole(last)==='assistant' &&
    typeof message.signature==='string' && signature(last)===message.signature &&
    conversation()===message.conversation;
   const main=(()=>{const a=Array.from(document.querySelectorAll('main'));return a.find(m=>m.getClientRects().length>0)||a[0]||document.querySelector('[role="main"]')||document.body})();
   // A Copy message toolbar can occur *after* the assistant's rendered
   // body.  Toolbar position alone does not prove a later user turn; it caused
   // COMPOSER_READY to reject forever on some ChatGPT DIL layouts.
   // Require positive evidence of actual USER CONTENT after the verified
   // latest assistant body, while still failing closed for a later user turn.
   const followsLast=node=>!!node?.isConnected&&node!==last&&!last.contains(node)&&
    !!(last.compareDocumentPosition(node)&Node.DOCUMENT_POSITION_FOLLOWING);
   const isVisible=node=>!!node.getClientRects().length&&getComputedStyle(node).visibility!=='hidden';
   const laterUserContent=Array.from(main.querySelectorAll(
     '[data-message-author-role="user"],[data-testid="user-message"],'+
     '[class*="user-message-bubble"],.whitespace-pre-wrap')).some(node=>
       followsLast(node)&&isVisible(node)&&!node.closest('form,nav,aside,[role="dialog"],'+
        '[class*="DilResponseRoot"],[class*="MarkdownRoot"],.markdown,.prose')&&
       !!(node.innerText||node.textContent||'').trim());
   const safe=!!input&&!hasText&&!generating&&matching&&!laterUserContent;
   const reason=!input?'composer-not-found':hasText?'composer-not-empty':generating?'generation-active':!matching?'last-assistant-not-matching-claim':laterUserContent?'newer-user-content-present':'safe';
   const composerMatchesPhrase=!!input&&hasText&&editorValue(input).trim()===continuationText(state.continuePhrase).trim();
   reply({ok:true,safe,reason,stage:state.sendStage,editorFound:!!input,editorHasText:hasText,composerMatchesPhrase,activeGeneration:generating,originMatching:matching,newerUserContent:laterUserContent});return}
  if(message.type==='CS3_DELIVERY_STATUS'){
   const failure=deliveryErrorProbe(),input=editor();
   reply({ok:true,conversation:conversation(),fingerprint:deliveryFingerprint(),
    hasRetry:!!failure?.retryButton,kind:failure?.kind||'',
    generating:activeGeneration(),composerEmpty:!!input&&!editorValue(input).trim(),
    platformLimit:platformLimitBannerProbe().verified||handoffLimitProbe().verified});return;
  }
  if(message.type==='CS3_ERROR_CONTINUE_STATUS'||message.type==='CS3_ERROR_CONTINUE_PRECLICK_STATUS'){
   const failure=deliveryErrorProbe(),input=editor(),history=messages(),last=history.at(-1);
   const bubble=last&&(last.matches?.('.whitespace-pre-wrap,[data-testid="user-message"]')?last:
    last.querySelector?.('.whitespace-pre-wrap,[data-testid="user-message"]'));
   const lastUser=!!last&&messageRole(last)==='user';
   const phrase=continuationText(state.continuePhrase).trim();
   const sourceExact=lastUser&&messageText(bubble||last).trim()===phrase;
   const draft=!!input&&editorValue(input).trim()===phrase;
   const evidence=terminalEvidenceProbe();
   // v2.4.36: stream error that cut an assistant reply (no toolbar, no Retry).
   const partialAssistant=!!last&&messageRole(last)==='assistant'&&evidence.assistantActionsAfterLastUser===0;
   const wantPartial=message.kind==='assistant-partial';
   const wantLadder=message.kind==='retry-exhausted';
   reply({ok:true,conversation:conversation(),fingerprint:deliveryFingerprint(),
    sourceKind:wantPartial?'assistant-partial':wantLadder?'retry-exhausted':'user-continue',
    sourceSignature:wantPartial?(partialAssistant?signature(last):''):(lastUser?signature(last):''),
    sourceExact:wantPartial?partialAssistant:sourceExact,
    // Both claim and pre-click proof require a CURRENT, unchanged native
    // error. An absent banner is not proof that delivery failed; Retry may
    // appear between the two checks and must not be bypassed.
    responseFailureNoRetry:wantLadder
      ?(failure?.kind==='response-failure'&&failure.streamError&&!!failure.retryButton)
      :(failure?.kind==='response-failure'&&failure.streamError&&
        !failure.retryButton&&(failure.scan?.retryLabelsVisible||0)===0),
    composerSafe:!!input&&(message.type==='CS3_ERROR_CONTINUE_PRECLICK_STATUS'?draft:!editorValue(input).trim()),
    generationIdle:!activeGeneration(),noAssistantAfterUser:wantPartial?partialAssistant:wantLadder?(evidence.assistantActionsAfterLastUser===0):(evidence.visibleAssistantBodiesAfterLastUser===0&&
      evidence.assistantActionsAfterLastUser===0),
    limitFree:!platformLimitBannerProbe().verified&&!handoffLimitProbe().verified,
    securityFree:!interactiveSecurityProbe()});return;
  }
  if(message.type==='CS3_SECURITY_STATUS'){const probe=deliveryErrorProbe();reply({ok:true,conversation:conversation(),active:probe?.kind==='security-challenge'||interactiveSecurityProbe(),interactive:interactiveSecurityProbe(),kind:probe?.kind||'',hasRetry:!!probe?.retryButton,composerEmpty:!!editor()&&!editorValue(editor()).trim(),generating:activeGeneration()});return}
  if(message.type==='CS3_HANDOFF_FINISHED'){
   if(message.conversation===conversation()){
    syncCountdown(null,conversation());state.deliveryNotice='';state.pendingNotice='';
    state.sendStage='handoff-transferred';
    if(getCountdownNode())showCountdownNode(false);
   }
   reply({ok:true});return;
  }
  if(message.type==='CS3_SHUTDOWN'){reply({ok:true});stopInvalidatedContext('tab-disabled');return}
  // Only the popup's explicit Prepare HANDOFF button sends this message.
  // Never create it while ChatGPT is generating, and never send a user prompt.
  if(message.type==='CS3_HANDOFF_MANUAL'){
   if(activeGeneration()){reply({ok:false,error:'ChatGPT is still generating. Wait until its answer finishes.'});return}
   Promise.resolve(prepareHandoff({verified:true,source:'manual-user-request',kind:'explicit-popup-action'}))
    .then(prepared=>reply({ok:!!prepared,prepared:!!prepared,error:prepared?'':'HANDOFF could not be prepared; check whether Auto Continue is enabled.'}))
    .catch(e=>reply({ok:false,error:String(e)}));
   return true;
  }
 if(message.type==='CS3_DIAG'){const diagnosticStarted=performance.now();const diagnostic=({ok:true,contentVersion:CONTENT_VERSION,performanceProbe:{messageTiming:{...msgDiagnostics,sendFenceResponse:{...sendFenceDiagnostics},byTypeMaxMs:{...msgDiagnostics.byTypeMaxMs}},checkRuns:perfAudit.checkRuns,checkAverageElapsedMs:perfAudit.checkRuns?Math.round(perfAudit.checkTotalMs/perfAudit.checkRuns*10)/10:0,checkMaxElapsedMs:Math.round(perfAudit.checkMaxMs*10)/10,observerBatches:perfAudit.observerBatches,observerScheduled:perfAudit.observerScheduled,observerExtensionOnly:perfAudit.observerExtensionOnly,uiTicks:perfAudit.uiTicks,historyCacheHits:perfAudit.historyCacheHits,historyCacheMisses:perfAudit.historyCacheMisses,checkBusySkips:state.checkBusySkips,checkReruns:state.checkReruns,checkQueued:state.checkQueued,checkInProgress:state.busy,checkInProgressMs:state.busy&&state.checkStartedAt?Date.now()-state.checkStartedAt:0,statePollTimeouts:stateReadDiagnostics.timeouts,statePollCoalesced:stateReadDiagnostics.coalesced,statePollRecoveryProbes:stateReadDiagnostics.recoveryProbes,statePollSaturated:stateReadDiagnostics.saturated,statePollOutstanding:stateReadFlights.size,statePollMaxOutstanding:stateReadDiagnostics.maxOutstanding,statePollLateSettlements:stateReadDiagnostics.lateSettlements,lastStatePollMs:stateReadDiagnostics.lastMs,maxStatePollMs:stateReadDiagnostics.maxMs,observeTimeouts:observeDiagnostics.timeouts,observeCoalesced:observeDiagnostics.coalesced,observeCompletedAfterTimeout:observeDiagnostics.completedAfterTimeout,observeInFlight:observationFlights.size,observeOutstanding:observationOutstanding.size,observeRecoveryProbes:observeDiagnostics.recoveryProbes,observeSaturated:observeDiagnostics.saturated,observeMaxOutstanding:observeDiagnostics.maxOutstanding,lastObserveMs:observeDiagnostics.lastMs,maxObserveMs:observeDiagnostics.maxMs,lastCheckAgeMs:state.lastCheck?Date.now()-state.lastCheck:null},memoryProbe:(()=>{const heap=performance.memory;const mb=n=>Number.isFinite(n)?Math.round(n/104857.6)/10:null;
 return {usedJSHeapMB:mb(heap?.usedJSHeapSize),totalJSHeapMB:mb(heap?.totalJSHeapSize),
  jsHeapLimitMB:mb(heap?.jsHeapSizeLimit),domElements:document.getElementsByTagName('*').length,
  source:'on-demand-browser-estimate-not-a-leak-diagnosis'};
 })(),lifecycleProbe:{stopped:lifecycle.stopped,bootCount:lifecycle.bootCount,startedAt:lifecycle.startedAt,runtimeLostAt:lifecycle.runtimeLostAt,runtimeLostReason:lifecycle.runtimeLostReason,runtimeChecks:lifecycle.runtimeChecks,contextAvailable:(()=>{try{return !!chrome.runtime?.id}catch(_e){return false}})()},smartContinueTiming:(()=>{try{return state.scTiming?.diag?.()??null}catch(_e){return null}})(),conversation:conversation(),messages:messages().length,roles:messages().slice(-6).map(messageRole),candidates:{roleAttr:document.querySelectorAll('[data-message-author-role]').length,conversationTurn:document.querySelectorAll('[data-testid^=\"conversation-turn-\"]').length,turnId:document.querySelectorAll('[data-turn-id]').length,agentTurn:document.querySelectorAll('.agent-turn').length,assistantMarkdown:document.querySelectorAll('main .markdown,main .prose').length,userBubble:document.querySelectorAll('[class*="user-message-bubble"],[data-testid="user-message"]').length,whitespacePreWrap:document.querySelectorAll('main .whitespace-pre-wrap').length,dilResponseRoots:document.querySelectorAll('main [class*="DilResponseRoot"]').length,markdownRoots:document.querySelectorAll('main [class*="MarkdownRoot"]').length,readAloudControls:((()=>{const a=Array.from(document.querySelectorAll('main'));return a.find(m=>m.getClientRects().length>0)||a[0]||document.querySelector('[role="main"]')||document.body})()).querySelectorAll(B('readAloud')).length,copyMessageControls:((()=>{const a=Array.from(document.querySelectorAll('main'));return a.find(m=>m.getClientRects().length>0)||a[0]||document.querySelector('[role="main"]')||document.body})()).querySelectorAll(B('copyMessage')).length,responseActions:document.querySelectorAll('main button[data-testid*=\"copy-turn\"],main button[data-testid*=\"good-response\"],main button[aria-label=\"Copy response\"]').length},detectionMode:document.querySelectorAll('[data-message-author-role],[data-testid^="conversation-turn-"],[data-turn-id],.agent-turn').length?'turn-attributes':'semantic-fallback',assistantCount:messages().filter(x=>messageRole(x)==='assistant').length,detectionTransitions:state.detectionLog||[],decisionProbe:decisionProbe(),terminalEvidence:terminalEvidenceProbe(),toolbarlessTailProbe:toolbarlessTailProbe(),recognitionProbe:recognitionProbe(),domProbe:domProbe(),sendStage:state.sendStage,sendButton:state.sendButton,
 sendConfirmationProbe:(()=>{const p=state.clickedSendProof;
 return {hasFreshClickWitness:!!p,clickAgeMs:p?Math.max(0,Date.now()-p.clickedAt):null,
 generationObservedAfterClick:!!p?.sawGeneration,manualIntervention:!!p?.manualIntervention,
 sameConversation:!!p&&p.conversation===conversation()};})(),clickedReconciliationProbe:state.clickedReconciliationProbe,manualNowDiagnostic:state.manualNowDiagnostic,manualContinueIntent:(()=>{const i=state.manualContinueIntent;return i?{ageMs:Date.now()-i.at,sameConversation:i.conversation===conversation(),consumed:!!i.consumedAt}:null})(),continueSendTiming:(()=>{const t=state.continueSendTiming;if(!t)return null;const span=(a,b)=>Number.isFinite(a)&&Number.isFinite(b)?Math.max(0,b-a):null;return {kind:t.kind,phase:t.phase||null,startedAt:t.startedAt||null,workerDueAt:t.workerDueAt||null,visibleDueAt:t.visibleDueAt||null,claimRequestedAt:t.claimRequestedAt||null,claimAckAt:t.claimAckAt||null,claimTimedOutAt:t.claimTimedOutAt||null,draftReadyAt:t.draftReadyAt||null,authorizationRequestedAt:t.authorizationRequestedAt||null,authorizationAckAt:t.authorizationAckAt||null,authorizationTimedOutAt:t.authorizationTimedOutAt||null,buttonClickedAt:t.buttonClickedAt||null,confirmedAt:t.confirmedAt||null,confirmationRequestedAt:t.confirmationRequestedAt||null,confirmationAckAt:t.confirmationAckAt||null,confirmationTimedOutAt:t.confirmationTimedOutAt||null,confirmationRoundTripMs:span(t.confirmationRequestedAt,t.confirmationAckAt),claimRoundTripMs:span(t.claimRequestedAt,t.claimAckAt),claimWorkerTiming:t.claimWorkerTiming||null,claimToDraftMs:span(t.claimAckAt,t.draftReadyAt),ownershipRoundTripMs:span(t.ownershipRequestedAt,t.ownershipAckAt),composerReadyFastPath:t.composerReadyFastPath??null,insertionMs:span(t.insertionBeganAt,t.insertionCompletedAt),composerReadyWaitMs:span(t.ownershipAckAt||t.insertionCompletedAt,t.composerReadyAt),ownershipWorkerTiming:t.ownershipWorkerTiming||null,authorizationWorkerTiming:t.authorizationWorkerTiming||null,authorizationRoundTripMs:span(t.authorizationRequestedAt,t.authorizationAckAt),authorizationToClickMs:span(t.authorizationAckAt,t.buttonClickedAt),clickToConfirmedMs:span(t.buttonClickedAt,t.confirmedAt),failureStage:t.failureStage||null}})(),pendingProbe:{matchesLastAssistant:!!(messages().at(-1)&&messageRole(messages().at(-1))==='assistant'&&signature(messages().at(-1))===state.signature),matchesPending:!!((state.lastPendingSignature||'')&&messages().at(-1)&&signature(messages().at(-1))===state.lastPendingSignature),sameAnswerPrefix:!!(state.lastPendingSignature&&messages().at(-1)&&sameAnswer(state.lastPendingSignature,signature(messages().at(-1)))),answerStableMs:state.latestAnswerSince?Date.now()-state.latestAnswerSince:0,terminalStabilityMode:state.terminalStabilityMode,lastGenerationSeenAgoMs:state.lastGenerationSeenAt?Date.now()-state.lastGenerationSeenAt:null,graceOverlapRecognitions:state.graceOverlapRecognitions,graceWakeupSchedules:state.graceWakeupSchedules,latestScheduleFromStopMs:state.latestScheduleFromStopMs,notice:state.pendingNotice||''},deliveryProbe:deliveryProbeDebug(),securityProbe:{active:deliveryErrorProbe()?.kind==='security-challenge'||interactiveSecurityProbe(),interactive:interactiveSecurityProbe(),autoResume:true,retryCooldownMs:30000,clickToRetryNow:true,retryNowPending:!!state.securityRetryNow,attemptedAt:state.sendStage==='security-application-retry'?Date.now():null},noticeLayoutProbe:window.CS3_UNIFIED_NOTICE?.noticeLayoutDebug?.()||null,countdownStatus:{visible:countdown.visible,paused:countdown.paused,blocked:countdown.blocked,retryRemainingMs:state.sendStage==='delivery-retry-auto-cooldown'&&state.retryCooldownConversation===conversation()?Math.max(0,state.retryCooldownUntil-Date.now()):0},editorProbe:{...editorProbe(),hasText:!!editorValue(editor()).trim()},lastError:state.lastError,busyWatchdog:{releases:state.busyWatchdogReleases||0,lastAt:state.lastBusyWatchdogAt||0,busy:!!state.busy,checkRunningMs:state.checkStartedAt>0?Date.now()-state.checkStartedAt:0},lastCheck:state.lastCheck,activeGeneration:activeGeneration(),generationProbe:generationProbe(),handoffProbe:handoffLimitProbe(),platformLimitBannerProbe:platformLimitBannerProbe(),terminalErrorNewChatProbe:terminalErrorNewChatProbe(),assistantHandoffProbe:assistantHandoffRequestProbe(),stalledResumeProbe:(()=>{const p=stalledResumeStatus();return {safe:p.safe,reason:p.reason,elapsedMs:p.elapsedMs,lastRole:p.lastRole}})(),stallProbe:{since:state.unansweredSince,elapsedMs:state.unansweredSince?Date.now()-state.unansweredSince:0,hasUnansweredKey:!!state.unansweredKey,thresholdMs:terminalErrorNewChatProbe().verified?15000:60000,terminalErrorVerified:terminalErrorNewChatProbe().verified,terminalPrepareLastError:state.terminalPrepareLastError||null}});diagnostic.performanceProbe.diagnosticBuildMs=Math.round((performance.now()-diagnosticStarted)*10)/10;reply(diagnostic)}};
 try{if(runtimeAlive())chrome.runtime.onMessage.addListener(lifecycle.onMessage)}catch(e){if(isInvalidContextError(e))stopInvalidatedContext('listener-context-invalidated')}
 if(!lifecycle.stopped){runSafely(check);runSafely(prepareHandoff)}
})();
