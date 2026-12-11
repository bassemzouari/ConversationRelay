'use strict';
// Countdown UI runs only after the worker has verified the current document.
// It NEVER authorizes a send; all durable claims remain worker-controlled.
(()=>{
 window.__CS3ContentFactories=window.__CS3ContentFactories||Object.create(null);
 window.__CS3ContentFactories.countdownUI=({state,lifecycle,msg,eventSafely,B,
  continuationText,NOTICE_GAP_PX,check,conversation,messages,messageRole,
  editor,editorSelection,editorValue,activeGeneration,signature,observeSignatureStability,
  sendExactDraftNow})=>{
 // A lightweight page-side countdown, driven by the persisted worker dueAt.
 // No send action is controlled by the visual timer.
 const countdown={dueAt:0,conversation:'',visible:false,paused:false,remainingMs:0,blocked:false,
  pendingKey:'',delayMs:5000,visibleStartedAt:0,visibleDueAt:0,
  pausedSignature:'',suspendedVisualRemainingMs:null};
 // This is a SEND FENCE, not a second timer that can send. The durable worker
 // dueAt remains authoritative; visibleDueAt may only postpone an automatic
 // claim after the bubble first appeared in the foreground.
 function countdownVisibleDeadline(p,conv){
  // Explicit user NOW bypasses ONLY the visual minimum countdown gate.
  // The worker still owns the durable single-send claim and all safety checks.
  if(state.manualSendNowIntent?.conversation===conv&&state.manualSendNowIntent.signature===p?.signature&&
     Date.now()-state.manualSendNowIntent.at<60000)return 0;
  if(!p||p.claimedAt||!countdown.visible||countdown.conversation!==conv||
     countdown.pendingKey!==conv+'\u0000'+p.signature+'\u0000'+p.dueAt)return 0;
  // Try to show it before the worker claims an expired-but-never-rendered timer.
  if(!countdown.visibleDueAt && document.visibilityState==='visible' && document.hasFocus()){
   renderCountdown();
  }
  return countdown.visibleDueAt||0;
 }

 let countdownNode=null, countdownTextNode=null, countdownCaptionNode=null, countdownPauseNode=null, countdownStopNode=null, countdownNowNode=null, countdownNowBusy=false, nowBlocked=false, countdownPauseInFlight=false, countdownPauseTarget=null, continueNowAction=null;
 function showCountdownNode(show){
  if(!countdownNode)return;
  const previousVisible=countdownNode.style.visibility==='visible';
  countdownNode.style.display='flex';
  countdownNode.style.visibility=show?'visible':'hidden';
  countdownNode.style.opacity=show?'1':'0';
  countdownNode.style.transform=show?'translateY(0)':'translateY(6px)';
  countdownNode.style.pointerEvents=show?'auto':'none';
  // Reflow only on visibility changes. The teaching '+' is placed AFTER the
  // visible brown chip in the same composer row, not allowed to overlap it.
  window.CS3_UNIFIED_NOTICE?.requestReconcile?.();
 }
 // v2.4.70: a manual Continue Now intent is only a hint for the page-side recognizers; it never sends.
 const MANUAL_INTENT_TTL_MS=60000, MANUAL_INTENT_NO_PENDING_MS=15000;
 function manualIntentFresh(conv){
  const i=state.manualContinueIntent;
  return !!i&&i.conversation===conv&&Date.now()-i.at<MANUAL_INTENT_TTL_MS;
 }
 // One shared NOW route for an existing countdown or a manually verified
 // changed reply. CS3_SEND_NOW advances the worker deadline; the page must NOT
 // start a fresh visible delay before its one-use send claim is attempted.
 async function requestContinueNow(conv,expectedSignature){
  // A trusted Continue Now click must stop the VISIBLE countdown before the
  // asynchronous worker round-trip. This is not Send authority: the worker's
  // CS3_SEND_NOW + CS3_CLAIM + CS3_MARK_CLICKED checks remain mandatory.
  const started=Date.now(),request={conversation:conv,signature:expectedSignature,at:started};
  state.manualNowPending=request;
  state.manualNowDiagnostic={requestedAt:started,workerAckAt:null,accepted:false,error:''};
  showCountdownNode(false);
  try{
   const response=await msg({type:'CS3_SEND_NOW',conversation:conv,signature:expectedSignature});
   state.manualNowDiagnostic.workerAckAt=Date.now();
   if(!response?.ok){
    state.manualNowDiagnostic.error=String(response?.error||'not-ready');
    state.lastError='send-now: '+state.manualNowDiagnostic.error;
    return false;
   }
   const pending=response.state?.pending;
   if(!pending||pending.conversation!==conv||pending.signature!==expectedSignature||pending.claimedAt){
    state.manualNowDiagnostic.error='pending-response-changed';
    state.lastError='send-now: pending response changed; no send attempted';return false;
   }
   state.manualNowDiagnostic.accepted=true;
   state.manualSendNowIntent={conversation:conv,signature:expectedSignature,at:Date.now()};
   state.pendingNotice='';state.sendStage='manual-now-requested';
   syncCountdown(response.state,conv);
   // The regular check can be busy with DOM/worker work. Queue its next pass
   // instead of reviving the old visible timer. Do not start a second Send.
   await check();
   return true;
  }finally{
   if(state.manualNowPending===request)state.manualNowPending=null;
   if(!state.manualNowDiagnostic?.accepted && !lifecycle.stopped)renderCountdown();
  }
 }
 // A changed response is never adopted automatically. The user must click
 // the warning; the worker independently verifies the currently visible reply.
 async function manualResyncPending(){
  if(state.manualResyncBusy||state.sendStage!=='pending-mismatch-unsafe')return;
  const history=messages(),last=history.at(-1),input=editor();
  if(!last||messageRole(last)!=='assistant'||!input||editorValue(input).trim()||activeGeneration()){
   state.lastError='Manual resync denied: latest assistant/composer not ready';return;
  }
  const main=(()=>{const a=Array.from(document.querySelectorAll('main'));return a.find(m=>m.getClientRects().length>0)||a[0]||document.querySelector('[role="main"]')||document.body})();
  if(Array.from(main.querySelectorAll(B('copyMessage')+'')).some(button=>
   !!(last.compareDocumentPosition(button)&Node.DOCUMENT_POSITION_FOLLOWING)&&!last.contains(button))){
   state.lastError='Manual resync denied: later user message detected';return;
  }
  const latest=signature(last),old=state.lastPendingSignature;
  if(!old||!latest||old===latest||observeSignatureStability(latest)<3500){
   state.lastError='Manual resync denied: reply not stable';return;
  }
  state.manualResyncBusy=true;
  state.pendingNotice='מאמת את התשובה הנוכחית לפני חידוש הספירה...';
  try{
   const response=await msg({type:'CS3_MANUAL_REBASE_PENDING',oldSignature:old,newSignature:latest,conversation:conversation()});
   if(response?.ok){
    const conv=conversation();
    state.lastError='';state.pendingNotice='';
    // Click means approve the verified new assistant reply AND continue now.
    // Previously this only rearmed the full configured delay.
    await requestContinueNow(conv,latest);
   }else{ 
    state.lastError='Manual resync refused: '+(response?.error||'unknown');
   }
  }finally{state.manualResyncBusy=false;}
 }
 function countdownElement(){
  if(countdownNode?.isConnected)return countdownNode;
  countdownNode=document.createElement('div');countdownNode.id='relay-countdown';countdownNode.classList.add('cs3-notice-row');countdownNode.setAttribute('data-cs3-no-tooltip','');
  countdownNode.style.cssText='position:fixed;z-index:2147483000;display:flex;align-items:center;gap:8px;padding:0 10px 0 12px;height:30px;min-height:30px;box-sizing:border-box;border-radius:999px;background:rgba(48,35,40,.93);color:#fff;font:650 15px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;box-shadow:0 2px 12px rgba(0,0,0,.18);direction:rtl;user-select:none;font-variant-numeric:tabular-nums;white-space:nowrap;backdrop-filter:blur(3px);opacity:0;visibility:hidden;pointer-events:none;transform:translateY(6px);transition:opacity .22s ease,transform .22s ease,visibility 0s linear .22s';
  // The caption is status text only. Sending early is the Continue now
  // button's job alone, so no text or padding in the pill sends (WCAG 2.5.3).
  countdownTextNode=document.createElement('span');countdownTextNode.classList.add('cs3-notice-caption');
  countdownTextNode.style.cssText='color:inherit;font:inherit;font-weight:700;padding:0;margin:0;white-space:nowrap;display:inline-flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto;overflow:hidden';
  countdownCaptionNode=document.createElement('span');countdownCaptionNode.style.cssText='white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
  countdownTextNode.append(countdownCaptionNode);
  const continueNow=eventSafely(async event=>{
   event.preventDefault();event.stopPropagation();
   // Require a real user interaction, and coalesce any repeated clicks while
   // authorization or the Send claim is still in progress.
   if(!event.isTrusted||countdownNowBusy||countdownPauseInFlight||countdown.paused||nowBlocked)return;
   await continueNowAction();
  });
  // A keyboard shortcut passes the conversation and reply it was pressed for
  // (expected); a click passes nothing.
  continueNowAction=async expected=>{
   countdownNowBusy=true;
   try{
   // Resyncing a different assistant reply requires an explicit human click.
   if(state.sendStage==='pending-mismatch-unsafe'&&countdown.visible){
    await manualResyncPending();
    return {ok:true,kind:'resync'};
   }
   // Explicit click on the Cloudflare waiting notice requests the *one* safe
   // in-place Retry NOW. It does not click a security challenge or send a prompt.
   if(!countdown.visible && state.sendStage==='security-retry-cooldown' &&
      state.deliveryNotice && state.deliveryConversation===conversation()){
    if(state.securityRetryNow)return {ok:false,error:'in-progress'}; // one click while verification is in progress
    state.securityRetryNow={conversation:conversation(),requestedAt:Date.now()};
    state.deliveryNotice='Cloudflare: בודק ניסיון חוזר מיידי...';
    nowBlocked=true;
    try{await check()}finally{if(!lifecycle.stopped)renderCountdown()}
    return {ok:true,kind:'security-retry'};
   }
   if(!countdown.visible && state.sendStage==='delivery-retry-manual-ready' &&
      state.deliveryConversation===conversation()){
    if(state.manualRetryNow)return {ok:false,error:'in-progress'};
    state.manualRetryNow={conversation:conversation(),requestedAt:Date.now()};
    state.deliveryNotice='בודק ניסיון Retry נוסף בעקבות לחיצה...';
    nowBlocked=true;
    try{await check()}finally{if(!lifecycle.stopped)renderCountdown()}
    return {ok:true,kind:'retry'};
   }
   // v2.4.70: the "waiting for ChatGPT" notice is clickable. The click only records a human intent that
   // shortens the page-side stability proofs; the worker stays the single send authority.
   if(!countdown.visible && state.sendStage==='unanswered-user-waiting' &&
      state.deliveryConversation===conversation() && !state.manualContinueIntent){
    const intent={conversation:conversation(),at:Date.now(),consumedAt:0};
    state.manualContinueIntent=intent;
    state.deliveryNotice='בודק את תשובת ChatGPT לשליחה מיידית...';
    nowBlocked=true;
    setTimeout(()=>{
     if(lifecycle.stopped||state.manualContinueIntent!==intent||intent.consumedAt)return;
     state.manualContinueIntent=null;
     state.deliveryNotice='Continue Now: לא נמצאה תשובה גמורה של ChatGPT — הלחצן זמין שוב';
     state.lastError='continue-now: no-completed-reply';
     renderCountdown();
    },MANUAL_INTENT_NO_PENDING_MS);
    try{await check()}finally{if(!lifecycle.stopped)renderCountdown()}
    return {ok:true,kind:'unanswered'};
   }
   if(!countdown.visible||countdown.paused)return {ok:false,error:'continue-now-unavailable'};
   const input=editor();
   const draft=editorValue(input).trim();
   // An explicit click can send the ALREADY TYPED configured phrase without
   // appending a second phrase or deleting any user-owned draft.
   if(draft){
    if(draft!==continuationText(state.continuePhrase).trim())return {ok:false,error:'composer-has-other-text'};
    nowBlocked=true;
    let accepted=false;
    try{accepted=await sendExactDraftNow(expected)}finally{nowBlocked=false}
    return accepted?{ok:true,kind:'exact-draft'}:{ok:false,error:'not-accepted'};
   }
   nowBlocked=true;
   try{
    if(countdown.blocked){
     const ready=await msg({type:'CS3_COMPOSER_READY',signature:state.lastPendingSignature,conversation:countdown.conversation,composerObservedAt:Date.now()});
     if(!ready?.ok){state.lastError='send-now: '+(ready?.error||'composer-not-ready');return {ok:false,error:'composer-not-ready'};}
     syncCountdown(ready.state,countdown.conversation);
    }
    const conv=countdown.conversation;
    const signature=countdown.pendingKey.split('\u0000')[1]||state.lastPendingSignature;
    if(!signature){state.lastError='send-now: missing reply signature';return {ok:false,error:'missing-reply-signature'};}
    // A keyboard shortcut stays bound to the reply it was pressed for, also
    // after the composer wait refreshed the countdown.
    if(expected?.signature&&(signature!==expected.signature||conv!==expected.conversation))return {ok:false,error:'not-accepted'};
    const accepted=await requestContinueNow(conv,signature);
    return accepted?{ok:true,kind:'continue-now'}:{ok:false,error:state.manualNowDiagnostic?.error||'not-accepted'};
   }finally{nowBlocked=false}
   }finally{countdownNowBusy=false}
  };
  const ui=window.CS3_UNIFIED_NOTICE;
  const actionBar=ui.actions();
  countdownStopNode=ui.button('stop',eventSafely(async event=>{
   event.preventDefault();event.stopImmediatePropagation();
   if(!event.isTrusted||countdownStopNode.disabled)return;
   // Stop is an explicit, durable OFF. Unlike Pause it does not promise that
   // this particular countdown can be resumed without a new user action.
   countdownStopNode.disabled=true;nowBlocked=true;
   countdownNowNode.disabled=true;state.manualSendNowIntent=null;
   const r=await msg({type:'CS3_STOP'});
   if(r?.ok){syncCountdown(r.state||null,conversation());state.deliveryNotice='';state.pendingNotice='';showCountdownNode(false);}
   else{state.lastError='stop: '+(r?.error||'not-confirmed');countdownStopNode.disabled=false;await check();}
  }));
  countdownPauseNode=ui.button('pause');
  countdownNowNode=ui.button('now',continueNow);
  // Same order and emphasis as the popup: Pause/Resume, Stop, then Continue now.
  actionBar.append(countdownPauseNode,countdownStopNode,countdownNowNode);
  countdownPauseNode.addEventListener('click',eventSafely(async event=>{
   event.preventDefault();event.stopImmediatePropagation();
   if(!event.isTrusted||!countdown.visible||countdownPauseInFlight)return;
   const resume=countdown.paused,conv=countdown.conversation;
   countdownPauseInFlight=true;countdownPauseTarget=!resume;countdownPauseNode.disabled=true;
   // The pause must be visually effective IMMEDIATELY, even under worker load.
   // Only the worker response makes the pause durable. Never clear another
   // user's draft or claim that an already-clicked Send was recalled.
   if(!resume){
    countdown.remainingMs=Math.max(0,countdown.visibleDueAt?countdown.visibleDueAt-Date.now():countdown.dueAt-Date.now());
    countdown.paused=true;state.manualSendNowIntent=null;
    nowBlocked=true;
    renderCountdown();
   }
   let confirmed=false;
   try{
    const action=resume?'CS3_RESUME':'CS3_PAUSE';
    const snapshot=resume?null:{conversation:conv,
     pendingSignature:countdown.pausedSignature||countdown.pendingKey.split('\u0000')[1],
     visibleRemainingMs:countdown.remainingMs};
    const r=await msg({type:action,...(snapshot||{})});
    if(r?.ok&&r.state?.paused===!resume){
     syncCountdown(r.state,conv);
     confirmed=true;
     // Do not await check(): its asynchronous DOM/worker verification can
     // take many seconds under load and previously kept Play disabled for
     // the entire check. The saved timer is already authoritative.
    }else{
     state.lastError=(resume?'resume':'pause')+': '+(r?.error||'not-confirmed');
     // No optimistic Resume when worker rejected it; refresh true state.
     const latest=await msg({type:'CS3_STATE'});
     if(latest?.ok)syncCountdown(latest.state,conv);
    }
   }finally{
    countdownPauseInFlight=false;countdownPauseTarget=null;
    countdownPauseNode.disabled=false;renderCountdown();
    if(confirmed&&!lifecycle.stopped){
     // Observe any newly arrived assistant response separately. Never allow
     // observation latency to make a confirmed Pause/Resume button inert.
     setTimeout(()=>{if(!lifecycle.stopped)void check().catch(e=>{state.lastError='post-pause-check: '+String(e)})},0);
    }
   }
  }));
  countdownNode.append(countdownTextNode,actionBar);document.body.appendChild(countdownNode);showCountdownNode(false);return countdownNode;
 }
 // Read-only snapshot shared by the countdown button and the badge controls.
 // It never authorizes a send; the worker validates conversation and signature.
 window.__CS3_COUNTDOWN_SNAPSHOT=()=>{
  if(!countdown.visible||countdown.paused||!countdown.conversation)return null;
  const signature=countdown.pendingKey.split('\u0000')[1];
  if(!signature)return null;
  return {conversation:countdown.conversation,pendingSignature:signature,
   visibleRemainingMs:Math.max(0,Math.max(countdown.dueAt,countdown.visibleDueAt||0)-Date.now())};
 };
 // Keyboard shortcut, relayed by the worker from chrome.commands (a page
 // cannot send it): exactly a click on Continue now, and only while that
 // button is shown and enabled. The worker still authorizes every Send.
 async function shortcutContinueNow(expected={}){
  // Shown as the user sees it: a ChatGPT menu can hide the notice by CSS.
  // The button itself must be rendered, visible and clickable.
  const rendered=el=>!!el?.isConnected&&el.getClientRects().length>0&&
   (typeof el.checkVisibility!=='function'||el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}));
  const css=countdownNode?.isConnected?getComputedStyle(countdownNode):null;
  const shown=document.visibilityState==='visible'&&!!css&&countdownNode.style.visibility==='visible'&&css.pointerEvents!=='none'&&
   rendered(countdownNode)&&!!countdownNowNode&&rendered(countdownNowNode)&&
   getComputedStyle(countdownNowNode).pointerEvents!=='none'&&!countdownNowNode.hidden&&!countdownNowNode.disabled;
  // A countdown must be for exactly the conversation and reply the worker
  // read. A notice with no countdown (waiting, Retry) belongs to the page's
  // conversation, which the runtime checked, and to the reply the worker
  // read, if any (the composer wait keeps it as lastPendingSignature).
  const key=String(countdown.pendingKey||'').split('\u0000');
  const same=countdown.visible&&countdown.pendingKey?
   countdown.conversation===expected.conversation&&!!expected.signature&&key[1]===expected.signature:
   !expected.signature||state.lastPendingSignature===expected.signature;
  // Moving the countdown to a different reply needs a click; a key never does it.
  const resync=state.sendStage==='pending-mismatch-unsafe'&&countdown.visible;
  if(!shown||!same||resync||!continueNowAction||countdownNowBusy||countdownPauseInFlight||countdown.paused||nowBlocked)
   return {ok:false,error:'continue-now-unavailable'};
  return continueNowAction(expected);
 }
 function syncCountdown(s,conv){
  const p=s?.pending;
  const optionalPause=s?.paused&&p?.conversation===conv&&!p.claimedAt?p:null;
  countdown.timingPause=optionalPause?.timingPause||null;
  countdown.smartPause=optionalPause?.smartPause||null;
  if(countdownPauseInFlight&&countdownPauseTarget===true&&countdown.paused&&s?.enabled&&!s.paused&&p&&!p.claimedAt&&conv===countdown.conversation)return;
  if(s?.enabled && !s.paused && p?.dueAt && !p.claimedAt && p.conversation===conv){
   const key=conv+'\u0000'+p.signature+'\u0000'+p.dueAt;
   if(countdown.pendingKey!==key){
    const resumedVisualMs=countdown.paused&&countdown.pausedSignature===p.signature?
     countdown.suspendedVisualRemainingMs:null;
    countdown.pendingKey=key;
    countdown.visibleStartedAt=(resumedVisualMs!==null||p.resumedFromPause)?Date.now():0;
    countdown.visibleDueAt=resumedVisualMs===null?(p.resumedFromPause?p.dueAt:0):
     Math.max(p.dueAt,Date.now()+resumedVisualMs);
    countdown.pausedSignature='';countdown.suspendedVisualRemainingMs=null;
   }
   countdown.delayMs=Math.max(1000,Number(s.settings?.delayMs)||5000);
   countdown.dueAt=p.dueAt;countdown.remainingMs=Math.max(0,p.dueAt-Date.now());countdown.conversation=conv;
   countdown.visible=true;countdown.paused=false;countdown.blocked=p.phase==='waiting-for-empty-composer';
  }
  else if(s?.enabled && s.paused && p && !p.claimedAt && p.conversation===conv && Number.isFinite(p.pauseRemainingMs)){
   if(!countdown.paused){
    countdown.suspendedVisualRemainingMs=countdown.visibleDueAt?Math.max(0,countdown.visibleDueAt-Date.now()):null;
   }
   countdown.pendingKey='';countdown.visibleStartedAt=0;countdown.visibleDueAt=0;countdown.pausedSignature=p.signature;
   countdown.remainingMs=Math.max(0,p.pauseRemainingMs||0,countdown.suspendedVisualRemainingMs||0);
   countdown.dueAt=Date.now()+countdown.remainingMs;
   countdown.conversation=conv;countdown.visible=true;countdown.paused=true;countdown.blocked=p.phase==='waiting-for-empty-composer';
  }
  else{
   countdown.pendingKey='';countdown.visibleStartedAt=0;countdown.visibleDueAt=0;
   countdown.pausedSignature='';countdown.suspendedVisualRemainingMs=null;
   countdown.visible=false;countdown.paused=false;countdown.blocked=false;countdown.dueAt=0;countdown.remainingMs=0;
  }
 }
 function renderCountdown(){
  // Keep the SAME brown countdown visible when paused. Its clock is
  // frozen from the worker's durable pauseRemainingMs, not recreated.
  // Claimed/unsafe actions still use the separate safety notice.
  // A clicked Continue Now has already stopped the clock locally. Never
  // repaint a stale countdown while worker authorization is in flight.
  if(state.manualNowPending?.conversation===conversation() &&
     Date.now()-state.manualNowPending.at<30000){showCountdownNode(false);return;}
  // No countdown or notice: avoid searching a potentially huge ChatGPT DOM.
  // This is the usual steady state on long conversations.
  if(!countdown.visible && (!state.deliveryNotice || conversation()!==state.deliveryConversation)){
   if(countdownNode?.isConnected)showCountdownNode(false);
   return;
  }
  const node=countdownElement();const input=editor();
  const showingNotice=!countdown.visible && !!state.deliveryNotice && conversation()===state.deliveryConversation;
  const showingPendingNotice=countdown.visible&&!!state.pendingNotice&&conversation()===countdown.conversation;
  // HANDOFF status + controls are owned by handoff-agent.js. Exception:
  // a FAILED handoff may coexist with a genuine ChatGPT delivery failure;
  // its in-place Retry status must remain visible and actionable.
  const deliveryRecovery=showingNotice && (state.sendStage.startsWith('delivery-')||state.sendStage==='click-retry');
  const waitingForRetry=showingNotice&&state.sendStage==='delivery-retry-auto-cooldown'&&
   state.retryCooldownConversation===conversation()&&state.retryCooldownUntil>Date.now();
  node.dataset.csDeliveryRecovery=deliveryRecovery?'true':'false';
  node.dataset.csRetryCountdown=waitingForRetry?'true':'false';
  const handoffOverlay=document.getElementById('relay-handoff-automatic');
  const compactHandoff=document.getElementById('relay-handoff-countdown');
  const visibleHandoffControl=element=>{
   if(!element?.isConnected||!element.getClientRects().length)return false;
   const css=getComputedStyle(element);
   return css.display!=='none'&&css.visibility!=='hidden'&&css.opacity!=='0';
  };
  // There is one composer-adjacent status owner at a time. A visible HANDOFF
  // control (compact or full overlay) takes priority over Maximum and other
  // passive Auto Continue notices. Only a verified in-place delivery Retry
  // may coexist: it is a separate, user-actionable failure of the same send.
  const handoffControlsVisible=visibleHandoffControl(compactHandoff)||visibleHandoffControl(handoffOverlay);
  const terminalHandoffNotice=showingNotice&&['handoff-stopped','handoff-failed'].includes(state.sendStage);
  if((handoffControlsVisible&&!deliveryRecovery)||
     (showingNotice && /HANDOFF/i.test(state.deliveryNotice) && !terminalHandoffNotice)){
   showCountdownNode(false);return;
  }
  if((!countdown.visible && !showingNotice) || (!countdown.paused&&!input?.isConnected) ||
     (activeGeneration()&&!countdown.paused) || (!showingNotice && conversation()!==countdown.conversation)) {showCountdownNode(false);return}
  const hasDraft=!!editorValue(input).trim();
  // An existing draft is a blocking reason, not a finished countdown.
  // Keep the *same* bubble visible after dueAt and do not enable Send Now.
  const waitingForClear=!countdown.paused&&countdown.blocked&&!hasDraft;
  const blockedByDraft=!countdown.paused&&hasDraft;
  const exactDraft=countdown.visible&&blockedByDraft&&editorValue(input).trim()===continuationText(state.continuePhrase).trim();
  // The worker can schedule 5 seconds while this (busy) tab still needs several
  // seconds to paint the first countdown frame. For an ACTIVE, FOCUSED tab,
  // guarantee a complete visible delay before permitting automatic Send.
  // Background tabs are unchanged; explicit Send Now is deliberately exempt.
  const manualNowPending=!!state.manualSendNowIntent&&
   state.manualSendNowIntent.conversation===countdown.conversation&&
   countdown.pendingKey.startsWith(state.manualSendNowIntent.conversation+'\u0000'+state.manualSendNowIntent.signature+'\u0000')&&
   Date.now()-state.manualSendNowIntent.at<60000;
  if(manualNowPending){showCountdownNode(false);return;}
  if(countdown.visible&&!countdown.paused&&!countdown.blocked&&!blockedByDraft&&
     !showingNotice&&!showingPendingNotice&&!countdown.visibleDueAt&&
     document.visibilityState==='visible'&&document.hasFocus()){ 
   countdown.visibleStartedAt=Date.now();
   countdown.visibleDueAt=countdown.visibleStartedAt+countdown.delayMs;
  }
  let caption='';
  if(countdown.paused){
   const seconds=Math.ceil(Math.max(0,countdown.remainingMs)/1000);
   caption=window.CS3_I18N?.format?.('Paused · {seconds} sec remaining',{seconds})||
     ('Paused · '+seconds+' sec remaining');
   if(countdown.timingPause)caption=window.__CS3ContentFactories?.scTimingCaption?.(countdown.timingPause)||caption;
   if(countdown.smartPause)caption=window.__CS3ContentFactories?.scSmartCaption?.(countdown.smartPause)||caption;
  }
  else if(waitingForRetry){
   // This is a REAL persisted-worker cooldown, not an invented wait before
   // the first immediate Retry. Render it smoothly beside Conversation Relay.
   const seconds=(Math.ceil((state.retryCooldownUntil-Date.now())/100)/10).toFixed(1);
   caption=window.CS3_I18N?.format('Retry ראשון בוצע — ניסיון אוטומטי נוסף בעוד {seconds} שניות',{seconds})||('Retry ראשון בוצע — ניסיון אוטומטי נוסף בעוד '+seconds+' שניות');
  }
  else if(showingNotice)caption=state.deliveryNotice;
  else if(showingPendingNotice)caption=state.pendingNotice;
  else if(exactDraft)caption='המשך מוכן בשדה — לחץ על השורה לשליחה עכשיו';
  else if(blockedByDraft)caption='ההמשך מושהה: יש טקסט אחר בשדה — פנה אותו';
  else if(waitingForClear)caption='ממתין לחידוש הספירה...';
  else{
   const effectiveDueAt=Math.max(countdown.dueAt,countdown.visibleDueAt||0);
   if(!countdown.paused && effectiveDueAt<=Date.now()) {showCountdownNode(false);return}
   // Display tenths on the existing 100ms local timer. Two decimal places
   // with 100ms paints made the hundredths appear to skip unpredictably.
   const dueForDisplay=countdown.paused?Date.now()+countdown.remainingMs:effectiveDueAt;
   const seconds=window.CS3_UNIFIED_NOTICE.secondsUntil(dueForDisplay);
   caption=window.CS3_I18N?.formatCountdown?.('continue',seconds)||('Continue in '+seconds+' sec');
  }
  // Localize the complete caption BEFORE assigning it, rather than mixing
  // updated raw text with a previous language-dependent MutationObserver result.
  caption=window.CS3_I18N?.t(caption)||caption;
  if(countdownCaptionNode.textContent!==caption)countdownCaptionNode.textContent=caption;
  const clickableSecurityNotice=showingNotice && state.sendStage==='security-retry-cooldown' && !state.securityRetryNow;
  const clickableManualRetry=showingNotice && state.sendStage==='delivery-retry-manual-ready' && !state.manualRetryNow;
  const clickableUnansweredNow=showingNotice && state.sendStage==='unanswered-user-waiting' &&
   state.deliveryConversation===conversation() && !state.manualContinueIntent;
  const clickableManualResync=showingPendingNotice&&state.sendStage==='pending-mismatch-unsafe'&&!state.manualResyncBusy;
  // Real continuation/HANDOFF countdowns are skippable; a worker-enforced
  // second delivery-Retry cooldown is NOT. Preserve its duplicate-retry fence.
  const blocked=countdown.paused||waitingForRetry||
   (showingNotice&&!clickableSecurityNotice&&!clickableManualRetry&&!clickableUnansweredNow)||
   (showingPendingNotice&&!exactDraft&&!clickableManualResync)||
   (blockedByDraft&&!exactDraft);
  const skippableCounter=(!blocked&&countdown.visible&&!showingPendingNotice&&!waitingForClear)||clickableSecurityNotice||clickableManualRetry||clickableUnansweredNow||clickableManualResync;
  nowBlocked=blocked || countdownPauseInFlight;
  node.dataset.csSkipCountdown=skippableCounter?'true':'false';
  const ui=window.CS3_UNIFIED_NOTICE;
  ui.setAction(countdownPauseNode,countdown.paused?'resume':'pause');
  countdownPauseNode.disabled=countdownPauseInFlight;
  // Notices without a countdown have nothing to pause: hide it rather than
  // show a control that can never work in this state.
  countdownPauseNode.hidden=!countdown.visible;
  // Recovery/notice states without an active countdown still show the same
  // recognizable controls, but never invent a runnable timer.
  countdownStopNode.disabled=false;
  countdownNowNode.disabled=blocked || countdownNowBusy || countdownPauseInFlight;
  // Paused: Resume is the way forward; a permanently disabled Continue Now
  // only crowds the reason out of the pill (the popup shows the same pair).
  // A blocked state (limit, retry cooldown, a draft in the way) hides it for
  // the same reason; a click in flight only disables it.
  countdownNowNode.hidden=!!countdown.paused||blocked;
  node.style.background=(showingNotice||showingPendingNotice||blockedByDraft)?'rgba(93,54,32,.97)':'rgba(48,35,40,.93)';
  // Relay palette (notice-controls.css): a paused or blocked continuation
  // waits for the user; a running countdown is neutral.
  node.dataset.relayTone=(showingNotice||showingPendingNotice||blockedByDraft||countdown.paused)?'attention':'neutral';
  showCountdownNode(true);
  const rect=input.getBoundingClientRect();
  const form=input.closest('form');
  const formRect=form?.getBoundingClientRect();
  const hostRect=(formRect&&formRect.width>0&&formRect.height>0)?formRect:rect;
  if(!hostRect.width || !hostRect.height){showCountdownNode(false);return}
  const sendButton=editorSelection()?.context.controls.find(b=>b.matches(B('send')+',button[data-testid="send-button"],'+B('startVoice')));
  const anchor=sendButton?.getBoundingClientRect();
  const usable=anchor && anchor.width>0 && anchor.height>0;
  const right=usable?Math.max(8,window.innerWidth-anchor.right):Math.max(8,window.innerWidth-hostRect.right);
  const statusBadge=document.getElementById('relay-status-badge');
  const statusRect=statusBadge?.getBoundingClientRect();
  const badgeVisible=!!(statusRect?.width&&statusRect?.height&&
   getComputedStyle(statusBadge).visibility!=='hidden'&&getComputedStyle(statusBadge).opacity!=='0');
  const rtl=['he','ar','fa'].includes(window.CS3_I18N?.language);
  node.style.direction=rtl?'rtl':'ltr';
  const gap=8,margin=8;
  const leftBoundary=Math.max(margin,hostRect.left);
  const rightBoundary=Math.min(innerWidth-margin,hostRect.right);
  node.style.removeProperty('position-anchor');
  node.style.right='auto';node.style.overflow='hidden';
  if(badgeVisible){
   // A two-line notice is constrained to the right of the green pill; its
   // bottom aligns with the badge instead of covering the badge/composer.
   const positioned=window.CS3_UNIFIED_NOTICE.besideBadge(node,statusRect,rightBoundary,
    {gap,margin,anchorName:'--relay-status-pill'});
   if(!positioned.ok){showCountdownNode(false);return;}
  }else{
   // With no visible badge, retain the original composer-only placement.
   const available=Math.max(0,rightBoundary-leftBoundary-16);
   window.CS3_UNIFIED_NOTICE.fit(node,available,available);
   node.style.left=Math.max(margin,Math.min(leftBoundary+8,innerWidth-node.offsetWidth-margin))+'px';
   node.style.top=Math.max(margin,hostRect.top-node.offsetHeight-NOTICE_GAP_PX)+'px';
  }
  // A verified actionable Retry can remain available during HANDOFF, but it
  // must never cover its controls. Place it above the HANDOFF pill when there
  // is enough room; otherwise keep the primary HANDOFF controls readable.
  if(handoffControlsVisible&&deliveryRecovery){
   const handoffControl=visibleHandoffControl(compactHandoff)?compactHandoff:handoffOverlay;
   const noticeRect=node.getBoundingClientRect(),controlRect=handoffControl.getBoundingClientRect();
   const overlaps=noticeRect.left<controlRect.right&&noticeRect.right>controlRect.left&&
    noticeRect.top<controlRect.bottom&&noticeRect.bottom>controlRect.top;
   if(overlaps){
    const safeTop=controlRect.top-node.offsetHeight-8;
    if(safeTop<8){showCountdownNode(false);return}
    node.style.top=safeTop+'px';
   }
  }
  window.CS3_I18N?.localizeRoot(node);
  window.CS3_UNIFIED_NOTICE?.requestReconcile?.();
 }

 return {countdown,countdownVisibleDeadline,syncCountdown,renderCountdown,showCountdownNode,
  requestContinueNow,manualIntentFresh,shortcutContinueNow,getCountdownNode:()=>countdownNode};
 };
})();
