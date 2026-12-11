'use strict';
// Stage 3B: injection-local factory, no global mutable monitor state.
(()=>{
 window.__CS3ContentFactories=window.__CS3ContentFactories||Object.create(null);
 window.__CS3ContentFactories.continuationSend=(deps)=>{
 const {foreignContinuationProbe,B,activeGeneration,conversation,editor,editorContext,editorValue,isForeignEditor,lifecycle,msg,runtimeAlive,signature,state,syncCountdown,continuationText,messages,messageRole,messageText,deliveryErrorProbe,deliveryFingerprint,handoffLimitProbe,platformLimitBannerProbe,renderCountdown,check,prepareHandoff,generationProbe}=deps;
 // A durable worker `clicked` claim is an authorization fence, not a delivery
 // receipt. Only a fresh, local, post-click proof can link a generation to the
 // extension's own Send; later generations after content reload are NOT proof.
 const PROOF_WINDOW_MS=90000;
 function clearClickedProof(){
  const proof=state.clickedSendProof;
  if(!proof)return;
  if(proof.expiryTimer)clearTimeout(proof.expiryTimer);
  for(const [type,handler] of proof.listeners||[])document.removeEventListener(type,handler,true);
  state.clickedSendProof=null;
 }
 function rememberClickedProof({value,input,conversation:conv,signature:originSignature,baselineUserMatches}){
  clearClickedProof();
  const proof={value:value.trim(),input,conversation:conv,signature:originSignature,
   clickedAt:Date.now(),baselineUserMatches,sawGeneration:false,manualIntervention:false,
   listeners:[],expiryTimer:null};
  // A user editing the composer or manually activating Send invalidates the
  // generation-only inference. A matching visible user turn remains admissible.
  const isComposerAction=target=>{
   if(!target)return false;
   const current=editor();
   return target===input||input?.contains?.(target)||
    (current&&(target===current||current.contains?.(target)));
  };
  const onManualInput=event=>{
   if(event.isTrusted&&isComposerAction(event.target))proof.manualIntervention=true;
  };
  const onManualClick=event=>{
   if(event.isTrusted&&(isComposerAction(event.target)||
     event.target?.closest?.('button[data-testid="send-button"],button[type="submit"],button[aria-label*="Regenerate" i],button[aria-label*="Retry" i],button[aria-label*="Send" i]')))
    proof.manualIntervention=true;
  };
  for(const [type,handler] of [['beforeinput',onManualInput],['keydown',onManualInput],['click',onManualClick]]){
   document.addEventListener(type,handler,true);proof.listeners.push([type,handler]);
  }
  proof.expiryTimer=setTimeout(()=>{if(state.clickedSendProof===proof)clearClickedProof()},PROOF_WINDOW_MS);
  state.clickedSendProof=proof;
  return proof;
 }
 function clickedProofEvidence(proof){
  if(!proof||state.clickedSendProof!==proof)return '';
  if(Date.now()-proof.clickedAt>PROOF_WINDOW_MS||conversation()!==proof.conversation)return '';
  const current=messages();
  const originIdx=current.findIndex(m=>messageRole(m)==='assistant'&&signature(m)===proof.signature);
  const visibleTurn=originIdx>=0&&current.slice(originIdx+1).some(m=>
   messageRole(m)==='user'&&messageText(m)===proof.value);
  const matchingCount=current.filter(m=>messageRole(m)==='user'&&messageText(m)===proof.value).length;
  if(visibleTurn||matchingCount>proof.baselineUserMatches)return 'confirmed-user-turn';
  return verifyPostClickGeneration(proof.conversation,proof.signature)?'confirmed-post-click-generation':'';
 }
 function verifyPostClickGeneration(conv,source){
  const proof=state.clickedSendProof;
  if(!proof||proof.conversation!==conv||proof.signature!==source||
     conversation()!==conv||Date.now()-proof.clickedAt>PROOF_WINDOW_MS)return false;
  // Generation evidence is only valid with a local click witness from THIS
  // content runtime, a cleared composer, an actually visible Stop control,
  // and no later trusted manual composer interaction. Do not use the
  // 2.5-second generation grace period, or generic streaming text alone.
  // ChatGPT may replace its composer node after sending; only a current,
  // connected, empty editor in the same conversation is acceptable.
  const currentEditor=editor();
  if(proof.manualIntervention||!currentEditor?.isConnected||
     editorValue(currentEditor).trim()||!runtimeAlive())return false;
  if(generationProbe().stopControls>0)proof.sawGeneration=true;
  return proof.sawGeneration;
 }
 function verifyFreshClickedSend(pending){
  const proof=state.clickedSendProof;
  if(!pending||pending.phase!=='clicked'||pending.signature!==proof?.signature||
     pending.conversation!==proof?.conversation)return '';
  return clickedProofEvidence(proof);
 }
 async function awaitSendConfirmation(value,input,before,baselineUserMatches,originSignature){
  // A synchronous user-turn update can already be visible after button.click().
  // No timer is required when the same fresh click witness proves delivery.
  const immediate=clickedProofEvidence(state.clickedSendProof);
  if(immediate){state.sendStage=immediate;return true;}
  for(let i=0;i<30;i++){
   await new Promise(r=>setTimeout(r,300));
   const evidence=clickedProofEvidence(state.clickedSendProof);
   if(evidence){state.sendStage=evidence;return true;}
   // Do NOT click Retry while a claimed Send is still being confirmed.
   const probe=deliveryErrorProbe();
   // v2.4.59: the orphaned no-Retry timeout banner that was already ignored before this
   // click (06) may linger for a moment; keep waiting for the click witness instead.
   const lingeringOrphan=!!probe&&probe.kind==='delivery-timeout'&&!probe.retryButton&&
    Date.now()-(state.orphanDeliveryBannerAt||0)<60000;
   if(probe&&!lingeringOrphan){state.sendStage='inflight-error-wait';state.lastError='send: '+probe.reason+'; pending send needs verification before retry';return false;}
  }
  const probe=deliveryErrorProbe();
  if(probe){state.sendStage='inflight-error-wait';state.lastError='send: '+probe.reason+'; pending send needs verification before retry';}
  return false;
 }
 async function sendText(value,{reuseExactDraft=false,authorizationType='CS3_MARK_CLICKED',resumeAtNonce=null,errorContinue=false,clickClaimToken=state.activeContinueClaimToken}={}){
  if(typeof value!=='string'||!value.trim()){state.lastError='send: TEXT is empty; no message sent';return false;}
  state.sendStage='locate-editor';state.sendButton='';
  // Freeze the message and conversation identity for this one claimed send.
  // A route/signature changed during asynchronous text insertion may not
  // borrow the claim for an unrelated ChatGPT conversation.
  const expectedConversation=conversation(),expectedSignature=state.signature;
  const errorClaim=errorContinue?state.errorContinueClaim:null;
  const errorSourceRole=errorContinue?(errorClaim?.kind==='assistant-partial'?'assistant':'user'):'assistant';
  if(errorContinue&&(!errorClaim||errorClaim.conversation!==expectedConversation||
     errorClaim.sourceSignature!==expectedSignature))return false;
  if(!expectedConversation||!expectedSignature||!runtimeAlive()){
   state.lastError='send: missing or invalid conversation identity';return false;
  }
  const input=editor();
  if(!input){state.lastError='send: composer not found';return false}
  const initial=editorValue(input).trim();
  if(reuseExactDraft ? initial!==value.trim() : !!initial){state.lastError='send: composer contents do not match expected safe state (no overwrite)';return false}
  if(activeGeneration()){state.lastError='send: response is still generating';return false}
  state.sendStage='insert-text';
  if(state.continueSendTiming){state.continueSendTiming.phase='insert-text';state.continueSendTiming.insertionBeganAt=Date.now();}
  if(!reuseExactDraft){
   // A worker-approved claim is already held. Mark ONLY our own insertion,
   // before execCommand fires input events observed by the independent badge.
   // No draft text is stored on window; identity is scoped to this editor,
   // conversation and assistant signature and expires automatically.
   const owned={editor:input,conversation:expectedConversation,
    signature:expectedSignature,claimToken:state.activeContinueClaimToken,
    createdAt:Date.now(),phase:'inserting'};
   window.__CS3_OWNED_CONTINUATION_DRAFT=owned;
   input.focus();
   let inserted=false;
   if(input.matches('textarea')){const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value')?.set;setter?.call(input,value);input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:value}));inserted=true}
   else{inserted=document.execCommand('insertText',false,value);if(!inserted){input.textContent=value;input.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:value}))}}
   // Do not treat a later genuine user edit as extension-owned input.
   if(window.__CS3_OWNED_CONTINUATION_DRAFT===owned)owned.phase='prepared';
   // A durable pre-click claim already exists. Record positive provenance ONLY
   // after the configured phrase was inserted and verified in this composer.
   // An absent acknowledgment is a safe stop, not permission to send.
   if(editor()!==input||editorValue(input).trim()!==value.trim()){
    state.lastError='send: inserted draft changed before ownership proof';return false;
   }
   if(state.continueSendTiming)state.continueSendTiming.insertionCompletedAt=Date.now();
   if(state.activeContinueClaimToken){
   if(state.continueSendTiming)state.continueSendTiming.ownershipRequestedAt=Date.now();
   const pendingProof=await msg({type:'CS3_OWNED_DRAFT_READY',
    conversation:expectedConversation,signature:expectedSignature,
    phrase:value,claimToken:state.activeContinueClaimToken||null});
   if(state.continueSendTiming){state.continueSendTiming.ownershipAckAt=Date.now();state.continueSendTiming.ownershipWorkerTiming=pendingProof?.timing||null;}
   if(!pendingProof?.ok){
    // A timeout does not prove whether Chrome eventually wrote the proof.
    // Do not follow this with an unbounded PRECLICK_FAILED mutation: the
    // one-use claim and the exact typed draft remain for safe reconciliation.
    if(pendingProof?.timedOut){
     state.sendStage='owned-draft-proof-timeout';
     state.pendingNotice='Auto Continue: אישור שמירת הטיוטה התעכב; לא בוצעה לחיצה על Send';
     state.lastError='send: owned draft storage proof timed out; no Send click attempted. Claim and draft preserved for safe recovery';
     if(state.continueSendTiming){state.continueSendTiming.failureStage='owned-draft-proof-timeout';state.continueSendTiming.phase='proof-timeout';}
    }else{
     state.sendStage='insert-text';
     state.lastError='send: durable draft ownership not acknowledged; leaving draft untouched';
    }
    return false;
   }
   if(window.__CS3_OWNED_CONTINUATION_DRAFT!==owned ||
      (state.lastTrustedComposerInputAt>0&&state.lastTrustedComposerInputAt>=owned.createdAt)){
    await msg({type:'CS3_OWNED_DRAFT_REVOKE',conversation:expectedConversation,
     claimToken:owned.claimToken});
    state.sendStage='insert-text';
    state.lastError='send: user edited composer after insertion; no click permitted';
    return false;
   }
   owned.durableAt=Date.now();
   }
  }
  // On a background tab even a 220ms timer can be throttled dramatically.
  // If React has already exposed an enabled Send control, do not wait for a
  // wall-clock timer. The original wait remains when the composer is not ready;
  // all durable authorization and fresh pre-click safety gates stay unchanged.
  await Promise.resolve();
  const composerControlReady=()=>{
   if(editor()!==input||!input.isConnected||editorValue(input).trim()!==value.trim())return false;
   const ctx=editorContext(input);
   if(!ctx)return false;
   const form=input.closest('form');
   const scope=form?.contains(input)?form:ctx.ancestor;
   if(!scope)return false;
   return ['button[data-testid="send-button"]:not([disabled])',B('send',':not([disabled])'),'button[type="submit"]:not([disabled])']
    .some(selector=>{const el=scope.querySelector(selector);return !!el&&!isForeignEditor(el)&&
     !!el.getClientRects().length&&getComputedStyle(el).visibility!=='hidden';});
  };
  const fastPath=composerControlReady();
  if(state.continueSendTiming)state.continueSendTiming.composerReadyFastPath=fastPath;
  if(!fastPath)await new Promise(r=>setTimeout(r,reuseExactDraft?70:220));
  if(state.continueSendTiming)state.continueSendTiming.composerReadyAt=Date.now();
  if(editorValue(input).trim()!==value.trim()){state.lastError='send: composer no longer contains the exact continuation phrase';return false}
  state.sendStage='locate-send-button';
  if(state.continueSendTiming){state.continueSendTiming.draftReadyAt=Date.now();state.continueSendTiming.phase='draft-ready';}
  // Send must belong to the selected composer, not a Writing Block or
  // another toolbar elsewhere in the document.
  const context=editorContext(input);
  if(!context){state.lastError='send: composer context lost before click';return false}
  const form=input.closest('form');
  const selectors=['button[data-testid="send-button"]:not([disabled])',B('send',':not([disabled])'),'button[type="submit"]:not([disabled])'];
  let button=null,source='';
  const scopes=form&&form.contains(input)?[[form,'composer-form'],[context.ancestor,'composer-root']]:[[context.ancestor,'composer-root']];
  for(const [scope,label] of scopes){
   for(const selector of selectors){
    const candidate=scope.querySelector(selector);
    if(candidate && !isForeignEditor(candidate) && candidate.getClientRects().length && getComputedStyle(candidate).visibility!=='hidden'){
      button=candidate;source=label+':'+selector;break;
    }
   }
   if(button)break;
  }
  if(!button){state.lastError='send: Send button missing inside verified composer';return false}
  state.sendButton=source;
  // Validate *before* the durable clicked transition. Platform-limit handling
  // and history capture must not sit between authorization and button.click().
  const safeToClick=()=>{
   if(!runtimeAlive()||lifecycle.stopped)return 'extension-stopped';
   if(state.activeContinueClaimToken||errorContinue){
    const own=window.__CS3_OWNED_CONTINUATION_DRAFT;
    if(!own||own.editor!==input||own.conversation!==expectedConversation||
       own.signature!==expectedSignature||
       (state.lastTrustedComposerInputAt>0&&state.lastTrustedComposerInputAt>=own.createdAt))
     return 'extension-draft-edited-or-lost-ownership';
   }
   if(conversation()!==expectedConversation||state.signature!==expectedSignature)return 'conversation-or-reply-changed';
   if(editor()!==input||!input.isConnected||editorValue(input).trim()!==value.trim())return 'composer-or-draft-changed';
   if(activeGeneration())return 'generation-started';
   const lastTurn=messages().at(-1);
   if(!lastTurn||messageRole(lastTurn)!==errorSourceRole||
      signature(lastTurn)!==expectedSignature)return 'source-turn-changed';
   if(errorContinue){
    const failure=deliveryErrorProbe();
    // The banner itself must STILL be present at the physical click. A
    // disappearing error may mean ChatGPT recovered while authorization was
    // pending; any newly visible Retry must take the in-place path instead.
    const ladderClaim=errorClaim?.kind==='retry-exhausted';
    if(failure?.kind!=='response-failure'||!failure.streamError||
       (ladderClaim?!failure.retryButton:(failure.retryButton||(failure.scan?.retryLabelsVisible||0)>0))||
       deliveryFingerprint()!==errorClaim.fingerprint)return 'response-error-changed';
   }
   if(!button.isConnected||button.disabled||!button.getClientRects().length||getComputedStyle(button).visibility==='hidden')return 'send-button-changed';
   const currentContext=editorContext(input);
   if(!currentContext || !(input.closest('form')?.contains(button)||currentContext.ancestor?.contains(button)))return 'send-button-outside-composer';
   if(handoffLimitProbe().verified)return 'handoff-limit-detected';
   if(foreignContinuationProbe())return 'foreign-continuation-extension';
   return '';
  };
  const beforeReason=safeToClick();
  if(beforeReason){
   state.lastError='send: blocked before authorization: '+beforeReason;
   if(beforeReason==='handoff-limit-detected')await prepareHandoff();
   return false;
  }
  const beforeHistory=messages(),before=beforeHistory.length;
  const baselineUserMatches=beforeHistory.filter(m=>messageRole(m)==='user' && messageText(m)===value.trim()).length;
  // A user turn appearing while the composer was being prepared invalidates
  // the proof that this continuation belongs to the last assistant response.
  if(beforeHistory.at(-1) && messageRole(beforeHistory.at(-1))!==errorSourceRole){
   state.lastError='send: latest turn changed before authorization';return false;
  }
  const readyReason=safeToClick();
  if(readyReason){state.lastError='send: blocked before authorization: '+readyReason;return false;}
  state.sendStage='click-send';
  const ownedForAttempt=window.__CS3_OWNED_CONTINUATION_DRAFT;
  const currentOwned=()=>ownedForAttempt?.editor===input&&
   ownedForAttempt.conversation===expectedConversation&&ownedForAttempt.signature===expectedSignature&&
   window.__CS3_OWNED_CONTINUATION_DRAFT===ownedForAttempt;
  if(currentOwned())ownedForAttempt.phase='authorizing';
  // A single pending claim must still be authorized before button.click().
  if(state.continueSendTiming){state.continueSendTiming.authorizationRequestedAt=Date.now();state.continueSendTiming.phase='authorizing';}
  const authorization=await msg({type:authorizationType,signature:expectedSignature,conversation:expectedConversation,nonce:resumeAtNonce,
   clickClaimToken,claimId:errorClaim?.claimId,fingerprint:errorClaim?.fingerprint,kind:errorClaim?.kind});
  if(state.continueSendTiming){
   if(authorization?.timedOut){state.continueSendTiming.authorizationTimedOutAt=Date.now();state.continueSendTiming.phase='authorization-timeout'}
   else {state.continueSendTiming.authorizationAckAt=Date.now();state.continueSendTiming.phase=authorization?.ok?'authorized':'authorization-denied'}
   state.continueSendTiming.authorizationWorkerTiming=authorization?.timing||null;
  }
  if(lifecycle.stopped)return false;
  if(!authorization?.ok){
   if(authorization?.error==='continuation-policy-paused'){
    state.sendStage='continuation-policy-paused';syncCountdown(authorization.state,expectedConversation);
    return false;
   }
   if(currentOwned())ownedForAttempt.phase=authorization?.timedOut?'authorization-timeout':'authorization-denied';
   if(authorization?.timedOut){
    state.sendStage='authorization-timeout';
    state.pendingNotice='Auto Continue: אישור השליחה מתעכב; לא בוצעה לחיצה נוספת על Send';
    state.lastError='send: authorization response timed out; no Send click was attempted. Late worker commit may require safe reconciliation';
    if(state.continueSendTiming)state.continueSendTiming.failureStage='authorization-timeout';
   }else state.lastError='send: click authorization revoked before click';
   return false;
  }
  if(currentOwned())ownedForAttempt.phase='authorized';
  // Once MARK_CLICKED is granted, any doubt is an uncertain attempt. Never
  // release it as a pre-click retry: the durable clicked claim remains fenced.
  const lastReason=safeToClick()||(authorization.matchesReviewedBody&&!authorization.matchesReviewedBody()?'reviewed-reply-changed':'');
  if(lastReason){
   if(currentOwned())ownedForAttempt.phase='not-clicked';
   state.sendStage='click-authorization-aborted';
   state.lastError='send: authorization reserved but Send not clicked: '+lastReason;
   return false;
  }
  // The worker's pending.phase='clicked' means click AUTHORIZED; it does not
  // establish that Chrome delivered a new user message. Track the attempted
  // DOM click separately, and never call it a successful send without proof.
  state.scTiming?.beforeClick({authorizationType,conversation:expectedConversation,
   signature:expectedSignature,value,claimToken:authorization.state?.pending?.claimToken});
  try{button.click()}catch(e){
   state.scTiming?.cancel('click-threw');
   if(currentOwned())ownedForAttempt.phase='click-threw';
   state.sendStage='click-event-failed';state.lastError='send: click threw: '+String(e);
   return false;
  }
  rememberClickedProof({value,input,conversation:expectedConversation,signature:expectedSignature,baselineUserMatches});
  state.scTiming?.afterClick();
  if(currentOwned())ownedForAttempt.phase='click-attempted';
  state.sendStage='await-confirmation';
  if(state.continueSendTiming){state.continueSendTiming.buttonClickedAt=Date.now();state.continueSendTiming.phase='clicked';}
  const confirmed=await awaitSendConfirmation(value,input,before,baselineUserMatches,expectedSignature);
  if(confirmed){
   // Once the user turn has been observed, there is no longer a pending
   // extension-owned draft to distinguish from subsequent user input.
   const owned=window.__CS3_OWNED_CONTINUATION_DRAFT;
   if(owned?.editor===input&&owned.conversation===expectedConversation&&owned.signature===expectedSignature){
    owned.phase='confirmed';delete window.__CS3_OWNED_CONTINUATION_DRAFT;
   }
   if(state.continueSendTiming){state.continueSendTiming.confirmedAt=Date.now();state.continueSendTiming.phase='confirmed';}
   return true;
  }
  if(currentOwned())ownedForAttempt.phase='unverified';
  const stillDraft=editor()===input&&editorValue(input).trim()===value.trim();
  state.sendStage=stillDraft?'continuation-still-in-composer':'clicked-send-unverified';
  if(state.continueSendTiming){state.continueSendTiming.failureStage=stillDraft?'draft-remains-after-click':'confirmation-unverified';state.continueSendTiming.phase='unverified';}
  if(!state.lastError)state.lastError=stillDraft?
   'send: no confirmed ChatGPT user message; extension continuation still in composer (manual review, no automatic duplicate)':
   'send: Send click attempted but no ChatGPT user turn/response confirmation observed';
  return false;
 }
 // User-initiated send of the exact prefilled phrase. The worker grants a
 // durable one-use claim, so simultaneous timers/tabs cannot duplicate it.
 // v2.4.60: shared guarded body of the exact-phrase draft send. The caller owns state.busy and the try/catch.
 // automatic:true = Auto Continue found exactly the configured phrase in the composer with no claimed send.
 async function sendExactDraftCore(s,conv,{automatic=false}={}){
   const input=editor();
   const phrase=continuationText(s.settings?.phrase);
   if(editorValue(input).trim()!==phrase.trim()){state.lastError='send-now: different draft, preserved';return;}
   const history=messages(),last=history.at(-1);
   if(!last||messageRole(last)!=='assistant'||activeGeneration()||handoffLimitProbe().verified)return;
   const key=signature(last);
   if(key!==s.pending.signature){state.lastError='send-now: assistant reply changed; no send';return;}
   const timing={kind:automatic?'exact-phrase-auto':'manual-draft',startedAt:Date.now(),claimRequestedAt:Date.now(),phase:'claim-requested'};
   state.continueSendTiming=timing;
   const claim=await msg({type:'CS3_CLAIM_EXACT_DRAFT_NOW',signature:key,conversation:conv,automatic:!!automatic});
   timing.claimAckAt=Date.now();timing.phase=claim?.ok?'claimed':'claim-denied';
   if(!claim?.ok){state.lastError='send-now: '+(claim?.error||'claim-denied');return;}
   state.signature=key;syncCountdown(claim.state,conv);
   // From here the worker has accepted this Send; the caller may say so.
   const accepted=true;
   // Verify again after the asynchronous claim. Never overwrite a changed draft.
   if(editorValue(editor()).trim()===phrase.trim() && !activeGeneration() && await sendText(phrase,{reuseExactDraft:true,clickClaimToken:claim.state.pending.claimToken})){
    const result=await msg({type:'CS3_CONFIRM',signature:key,conversation:conv,claimToken:claim.state?.pending?.claimToken,evidence:state.sendStage});
    if(result?.ok){state.lastError='';state.pendingNotice='';syncCountdown(result.state,conv)}
    else state.lastError='send-now: clicked, waiting for confirmation';
   }else if(['locate-editor','insert-text','locate-send-button','click-send'].includes(state.sendStage)){
    const released=await msg({type:'CS3_PRECLICK_FAILED',signature:key,conversation:conv,
      claimToken:claim.state.pending.claimToken,stage:editorValue(editor()).trim()?'composer-not-empty':state.sendStage});
    if(released?.state)syncCountdown(released.state,conv);
   }
   return accepted;
 }
 async function sendExactDraftNow(expected){
  // Returns true only when the worker accepted the Send claim.
  if(state.busy||lifecycle.stopped)return false;
  state.busy=true;
  try{
   const conv=conversation(),input=editor();
   if(!input||!conv||activeGeneration())return false;
   const s=(await msg({type:'CS3_STATE'}))?.state;
   if(!s?.enabled||s.paused||s.handoff||!s.pending||s.pending.claimedAt ||
      s.pending.conversation!==conv || (!s.settings.unlimited&&s.count>=s.settings.maxContinues))return false;
   // A keyboard shortcut stays bound to the reply it was pressed for.
   if(expected&&(expected.conversation!==conv||!expected.signature||s.pending.signature!==expected.signature))return false;
   return await sendExactDraftCore(s,conv,{automatic:false})===true;
  }catch(e){state.lastError='send-now: '+String(e);return false}
  finally{state.busy=false;state.lastCheck=Date.now();if(!lifecycle.stopped)renderCountdown()}
 }
 // A scheduled single send uses the same composer detection, click safety,
 // clicked-send proof and confirmation routine as Auto Continue. Its durable
 // claim is independent of the Auto Continue counter and never retries.
 async function sendResumeAtOnce(nonce,expectedConversation){
  for(let i=0;i<35&&state.busy&&!lifecycle.stopped;i++)
   await new Promise(r=>setTimeout(r,120));
  if(state.busy||lifecycle.stopped)return {ok:false,error:'page-busy'};
  state.busy=true;
  let claimed=false,confirmed=false;
  try{
   const conv=conversation(),input=editor();
   if(!conv||conv!==expectedConversation||!input||activeGeneration()||
      handoffLimitProbe().verified||platformLimitBannerProbe().verified)
    return {ok:false,error:'conversation-or-page-not-ready'};
   const history=messages(),last=history.at(-1);
   if(!last||messageRole(last)!=='assistant')return {ok:false,error:'latest-turn-not-completed-assistant'};
   const lastSignature=signature(last);
   if(!lastSignature)return {ok:false,error:'missing-reply-signature'};
   const originalDraft=editorValue(input).trim();
   const container=input.closest('form');
   if(container?.querySelector('[data-testid*="attachment-preview"],[data-testid*="file-chip"],[data-testid*="uploaded-file"]'))
    return {ok:false,error:'attachments-require-manual-send'};
   const grant=await msg({type:'CS3_RESUME_AT_CLAIM',nonce,conversation:conv});
   if(!grant?.ok)return {ok:false,error:grant?.error||'schedule-not-authorized'};
   claimed=true;
   const phrase=originalDraft||continuationText(grant.fallback);
   if(lifecycle.stopped||conversation()!==conv||editor()!==input||
     editorValue(input).trim()!==originalDraft||activeGeneration())
    return {ok:false,error:'composer-changed-after-claim'};
   // Existing sendText() requires an exact origin signature and rechecks it
   // again immediately before requesting the durable clicked authorization.
   state.signature=lastSignature;
   confirmed=await sendText(phrase,{reuseExactDraft:!!originalDraft,
    authorizationType:'CS3_RESUME_AT_MARK_CLICKED',resumeAtNonce:nonce});
   return {ok:confirmed,confirmed,error:confirmed?'':state.lastError||'send-not-confirmed'};
  }catch(e){return {ok:false,error:String(e)};}
  finally{
   if(claimed){
    await msg({type:'CS3_RESUME_AT_FINISH',nonce,conversation:expectedConversation,
      confirmed,reason:confirmed?'':'Send was not confirmed; no automatic retry'}).catch(()=>{});
   }
   state.busy=false;state.lastCheck=Date.now();
   if(!lifecycle.stopped)renderCountdown();
  }
 }
  // One bounded, intentionally new continuation when the *previous automatic
  // continuation* has a native response-stream failure without any Retry.
  // This never replays a pending click, a human-authored prompt, or a security
  // challenge. The worker owns a durable per-conversation one-use fence.
  async function sendErrorContinueOnce(s,conv,last,kind='user-continue'){
   if(state.busy&&state.sendStage==='error-continue-sending')return;
   const phrase=continuationText(s.settings?.phrase).trim();
   const bubble=last?.matches?.('.whitespace-pre-wrap,[data-testid="user-message"]')?last:
    last?.querySelector?.('.whitespace-pre-wrap,[data-testid="user-message"]');
   // v2.4.36: a stream error can also cut an assistant reply in the middle
   // ('assistant-partial'): last turn is the assistant, no toolbar, banner, no Retry.
   const sourceOk=kind==='assistant-partial'
    ? (!!last&&messageRole(last)==='assistant'&&terminalEvidenceProbe().assistantActionsAfterLastUser===0)
    : (!!last&&messageRole(last)==='user'&&messageText(bubble||last).trim()===phrase);
   const ladder=kind==='retry-exhausted';
   if(!sourceOk||
      !s.enabled||s.paused||s.pending||s.handoff||s.securityHold||s.sendSafetyBlock||
      state.activeContinueClaimToken||
      (kind!=='assistant-partial'&&s.count<=0)||(!s.settings?.unlimited&&s.count>=s.settings.maxContinues)||
      !editor()||editorValue(editor()).trim()||activeGeneration()||
      platformLimitBannerProbe().verified||handoffLimitProbe().verified)return false;
   const failure=deliveryErrorProbe(),fingerprint=deliveryFingerprint();
   if(failure?.kind!=='response-failure'||!failure.streamError||!fingerprint||
      (ladder?!failure.retryButton:(failure.retryButton||(failure.scan?.retryLabelsVisible||0)>0)))return false;
   const sourceSignature=signature(last),input=editor();
   const grant=await msg({type:'CS3_CLAIM_ERROR_CONTINUE',conversation:conv,
      fingerprint,sourceSignature,kind});
   if(!grant?.ok){
    state.sendStage='error-continue-not-authorized';
    state.deliveryNotice=grant?.error==='already-attempted'?
     'ניסיון המשך לאחר שגיאה כבר בוצע — ממתין לתגובה או להתערבות ידנית':
     'המשך לאחר שגיאה מושהה — '+(grant?.error||'לא התקבל אישור');
    return false;
   }
   state.errorContinueClaim={conversation:conv,fingerprint,sourceSignature,claimId:grant.claimId,kind};
   state.sendStage='error-continue-sending';
   state.deliveryNotice='שגיאת תגובה ללא Retry — שולח המשך חד־פעמי';
   try{
    if(conversation()!==conv||editor()!==input||editorValue(input).trim()||
       activeGeneration()||signature(messages().at(-1))!==sourceSignature||
       deliveryFingerprint()!==fingerprint)return false;
    state.signature=sourceSignature;
    const success=await sendText(phrase,{errorContinue:true,
      authorizationType:'CS3_MARK_ERROR_CONTINUE_CLICKED'});
    if(success){
     const done=await msg({type:'CS3_CONFIRM_ERROR_CONTINUE',conversation:conv,
      fingerprint,claimId:grant.claimId,evidence:state.sendStage,kind});
     if(done?.ok){state.sendStage='error-continue-confirmed';state.deliveryNotice='';
      state.lastError='';syncCountdown(done.state,conv);return true;}
     state.lastError='error-continue: click confirmation not committed';
    }
    return false;
   }finally{state.errorContinueClaim=null;}
  }

  async function handleFailedDelivery(failedDelivery,s,conv){

   if(failedDelivery.kind==='security-challenge')return; // verified and paused above; NEVER automatic Retry.
   state.deliveryConversation=conv;
   // Preserve unanswered timer for a failed extension continuation with no Retry.
   // Otherwise the monitor can never reach its review-only HANDOFF threshold.
   if(failedDelivery.retryButton){state.unansweredSince=0;state.unansweredKey=''}
   const input=editor(),fingerprint=deliveryFingerprint();
   if(!failedDelivery.retryButton){
    if(s.errorContinue){
     state.sendStage='error-continue-once-used';
     state.deliveryNotice='ניסיון ההמשך החד־פעמי לאחר שגיאת התגובה כבר נוצל — לא נשלח ניסיון כפול';
     state.lastError='One-shot error continuation already reserved; no automatic duplicate';return;
    }
    state.sendStage='delivery-error-no-retry';
    state.deliveryNotice='המסירה נכשלה — כפתור Retry אינו זמין. בדוק את הודעת ChatGPT';
    state.lastError=failedDelivery.reason+': banner found, but no colocated Retry button. No new message sent';
    return;
   }
   state.sendStage=failedDelivery.kind||'delivery-timeout';
   state.deliveryNotice=failedDelivery.kind==='response-failure'?'תשובת ChatGPT נכשלה — בודק Retry':'כשל במסירת ההודעה — בודק ניסיון חוזר';
   if(s.pending?.claimedAt){state.deliveryNotice='השליחה לא הושלמה — נדרש אימות';state.lastError='Timeout detected; existing send claim must be resolved first';return}
   // A claim cancelled after it is granted still uses up that Retry attempt.
   if(foreignContinuationProbe()){state.sendStage='foreign-continuation-extension';state.deliveryNotice='';return}
   if(!input||editorValue(input).trim()){state.deliveryNotice='Retry מושהה — יש טקסט בשדה או שאין שדה';state.lastError='Retry blocked: composer unavailable or contains an unsent draft';return}
   if(!fingerprint){state.deliveryNotice='Retry מושהה — לא זוהתה ההודעה שנכשלה';state.lastError='Retry blocked: last failed user message not identifiable';return}
   const manual=!!state.manualRetryNow&&state.manualRetryNow.conversation===conv&&Date.now()-state.manualRetryNow.requestedAt<10000;
   state.manualRetryNow=null;
   const claim=await msg({type:'CS3_CLAIM_DELIVERY_RETRY',conversation:conv,fingerprint,userInitiated:manual});
   if(lifecycle.stopped)return;
   if(!claim?.ok){
    state.retryCooldownUntil=claim?.error==='retry-cooldown'&&Number.isFinite(claim.remainingMs)&&claim.remainingMs>0
     ?Date.now()+claim.remainingMs:0;
    state.retryCooldownConversation=state.retryCooldownUntil?conv:'';
    const attempted=claim?.attemptedAt;
    const elapsed=Number.isFinite(attempted)?Date.now()-attempted:0;
    const cooling=claim?.error==='retry-cooldown'&&Number.isFinite(claim.remainingMs);
    const canManual=claim?.error==='already-attempted' && Number.isFinite(attempted) && elapsed>=15000 && !!s.deliveryRetry?.autoThirdAttemptedAt && !s.deliveryRetry?.manualAttemptedAt && !s.paused && !!failedDelivery.retryButton;
    state.sendStage=canManual?'delivery-retry-manual-ready':cooling?'delivery-retry-auto-cooldown':'delivery-retry-wait';
    state.deliveryNotice=cooling?'Retry ממתין לאימות — ניסיון אוטומטי נוסף בעוד '+Math.ceil(claim.remainingMs/1000)+' שניות':
      claim?.error==='already-attempted' ?
       (elapsed<15000?'בוצע Retry — ממתין ל-ChatGPT':canManual?'שלושה ניסיונות Retry אוטומטיים הושלמו — לחץ לניסיון ידני נוסף':'ניסיונות Retry מוצו — לחץ Retry באתר אם התקלה נמשכת'):
       (claim?.error==='manual-retry-already-attempted'?'Retry ידני נוסף כבר בוצע — לחץ Retry באתר אם התקלה נמשכת':claim?.error==='conversation-active-in-another-tab'?'Retry חסום: השיחה פעילה בטאב אחר':'Retry אינו זמין אוטומטית');
    state.lastError=cooling?'':claim?.error==='already-attempted' ?
      (elapsed<15000?'Retry already clicked; waiting for ChatGPT':'Three automatic retries exhausted; another attempt requires manual review'):
      'Retry blocked: '+(claim?.error||'unknown worker response');
    return;
   }
   state.retryCooldownUntil=0;state.retryCooldownConversation='';
   state.sendStage='click-retry';state.deliveryNotice='מבצע Retry לתשובה שנכשלה';state.lastError='Retrying in-place after '+failedDelivery.reason+' (no new user message sent)';
   // Revalidate after async authorization; never act on an outdated DOM node.
   const currentFailure=deliveryErrorProbe(),currentInput=editor();
   if(!currentFailure?.retryButton?.isConnected||currentFailure.kind!==failedDelivery.kind||deliveryFingerprint()!==fingerprint||
      !currentInput||editorValue(currentInput).trim()||activeGeneration()||
      platformLimitBannerProbe().verified||handoffLimitProbe().verified||foreignContinuationProbe()){
    state.deliveryNotice='מצב השיחה השתנה — Retry לא נשלח';
    state.sendStage='delivery-retry-page-changed';
    state.lastError='Retry claim granted but page changed before click';return;
   }
   try{currentFailure.retryButton.click()}
   catch(e){state.deliveryNotice='Retry נכשל — נסה ידנית';state.sendStage='delivery-retry-failed';state.lastError='Retry click failed: '+String(e)}
   return;
  }
 return {awaitSendConfirmation,sendText,sendExactDraftNow,sendExactDraftCore,sendResumeAtOnce,handleFailedDelivery,sendErrorContinueOnce,verifyFreshClickedSend,verifyPostClickGeneration,clearClickedProof};
 };
})();
