'use strict';
// Shared fail-closed eligibility for the two explicit popup-only actions
// on an uncertain clicked continuation: ACK and SKIP. Neither calls Send.
// Both actions must observe the same claim freshness and page-idle proof.
// v2.4.28: a claim stuck in 'pre-click' (v2.4.27 DEBUG: claimed 3.2 h earlier, draft revoked, page already two answers
// further) blocked automatic continuation forever because only 'clicked' claims were auto-reconciled. The SAME non-sending
// reconciliation (newer completed assistant answer, idle page, empty composer, same-tab content proof, live worker guard)
// now also applies to a 'pre-click' claim, but only after 10 minutes - far beyond the seconds a real pre-click needs.
const CS3_STALE_PRECLICK_MS=10*60*1000;
function cs3StaleClaimPhaseEligible(p,now){
 if(!p||!Number.isFinite(p.claimedAt))return false;
 if(p.phase==='clicked')return now-p.claimedAt>=90000;
 return p.phase==='pre-click'&&now-p.claimedAt>=CS3_STALE_PRECLICK_MS;
}
function cs3PopupStaleClickedEligible(p,now){
 return p?.phase==='clicked'&&Number.isFinite(p.claimedAt)&&p.claimedAt>0&&
  now-Math.max(p.claimedAt,Number.isFinite(p.clickedAt)?p.clickedAt:0)>=60000;
}
async function cs3ValidatePopupStaleClicked(msg,sender,id,acknowledge){
  if(!isPrivacyPopup(sender)||msg.userConfirmed!==true||
     typeof msg.claimToken!=='string'||typeof msg.conversation!=='string')
   return {ok:false,error:'popup-explicit-confirmation-required'};
  const previous=await tabState(id),p=previous.pending;
  if(!previous.enabled||previous.paused||previous.handoff||previous.securityHold||
     !cs3PopupStaleClickedEligible(p,Date.now())||p.claimToken!==msg.claimToken||
     p.conversation!==msg.conversation||previous.conversation!==msg.conversation||
     await currentConversation(id)!==msg.conversation)
   return {ok:false,error:'clicked-claim-changed-or-not-eligible',state:previous};
  let guard;
  try{guard=await cs3SendBoundTabMessage(id,{type:'CS3_STALE_CLICKED_GUARD'})}
  catch(_e){return {ok:false,error:'live-page-verification-unavailable',state:previous}}
  if(!guard?.ok||guard.conversation!==msg.conversation||guard.generating!==false||
     guard.securityBlocked||guard.limitBlocked||guard.deliveryBlocked)
   return {ok:false,error:'ChatGPT-still-busy-or-page-unsafe; wait-until-answer-completes',state:previous};
  if(guard.composerEmpty!==true&&(acknowledge||guard.composerPresent!==true))
   return {ok:false,error:guard.composerPresent===true?'composer-has-unsent-text':'chat-composer-unavailable',state:previous};
  // Skipping credits no delivery. A draft can stay untouched if automation
  // pauses in the same write that marks the old source as processed.
 return {ok:true,pauseAfterSkip:!acknowledge&&guard.composerEmpty===false};
}
async function cs3HandleControlMessage(msg,sender,id){
 // This command is an EXPLICIT request for a NEW normal continuation.
 // It never retries the old unconfirmed click and never credits it to COUNT.
 // Legacy v1.0.55 quarantines have no persisted delivery receipt, so do not
 // silently authorize a new Send just because their warning disappeared.
 // Explicit one-time recovery when the visible latest assistant has ALREADY
 // been consumed (lastDone) but no next answer is arriving. Do not replay the
 // old Send: rearm only through the regular OBSERVE/CLAIM path after review.
 if(msg.type==='CS3_START_FRESH_AFTER_PROCESSED'){
  if(!isPrivacyPopup(sender)||msg.userApproved!==true||
     typeof msg.conversation!=='string'||!msg.conversation)
   return {ok:false,error:'explicit-popup-review-required'};
  if(await emergencyStopped(id)||userPausePendingTabs.has(id))
   return {ok:false,error:'stopped-or-paused'};
  const before=await tabState(id);
  if(!before.enabled||before.paused||before.pending||before.handoff||
     before.securityHold||before.sendSafetyBlock||
     before.deliveryRetry||before.closedTabRecovery?.kind==='automatic-quarantine-no-replay'||
     before.conversation!==msg.conversation||maximumReached(before)||
     typeof before.lastDone!=='string'||
     conversationInSignature(before.lastDone)!==msg.conversation)
   return {ok:false,error:'processed-recovery-not-eligible'};
  if(await currentConversation(id)!==msg.conversation)
   return {ok:false,error:'conversation-changed'};
  const owner=await automaticHandoffSourceDecision(id,msg.conversation);
  if(!owner.ok||owner.duplicateCount!==1)
   return {ok:false,error:'same-chat-open-in-multiple-tabs'};
  let guard;
  try{guard=await cs3SendBoundTabMessage(id,{type:'CS3_STALE_CLICKED_GUARD'})}
  catch(_e){return {ok:false,error:'live-page-check-unavailable'}}
  if(guard?.deliveryBlocked)return {ok:false,error:'ChatGPT-delivery-error-active; use-HANDOFF-NOW-after-review'};
  if(!guard?.ok||guard.conversation!==msg.conversation||guard.generating!==false||
     guard.composerEmpty!==true||guard.securityBlocked||guard.limitBlocked||
     guard.lastAssistantRole!=='assistant'||guard.lastAssistantSignature!==before.lastDone)
   return {ok:false,error:'latest-reply-not-verified-or-composer-busy'};
  const settled=await serialized(async()=>{
   if(await currentConversation(id)!==msg.conversation)
    return {ok:false,error:'conversation-changed-before-commit'};
   const all=await read(SKEY,{}),ledgers=await read(CKEY,{});
   const local=all[String(id)],ledger=ledgers[msg.conversation];
   if(!local||!ledger||!local.enabled||local.paused||local.handoff||
      local.securityHold||local.pending||local.sendSafetyBlock||
      local.conversation!==msg.conversation||ledger.uncertainCrossTabSend||
      ledger.lastDone!==guard.lastAssistantSignature||
      scopedMaximumReached(local,ledger,msg.conversation)||
      Object.entries(all).some(([key,row])=>Number(key)!==id&&
       legacyConversation(row)===msg.conversation&&row.pending?.claimedAt))
    return {ok:false,error:'state-changed-before-commit'};
   // Authorization is consumed atomically. No Send is performed here.
   // A normal OBSERVE must still verify the latest reply before scheduling.
   // The old path cleared lastDone and waited for a later OBSERVE to create
   // pending. An unrelated monitor tick or stale status refresh could leave
   // the popup back at "already processed" without any scheduled action.
   // Create the same unclaimed pending shape as CS3_OBSERVE, atomically with
   // this user-approved one-time rearm. CLAIM and Send remain unchanged.
   const approvedAt=Date.now();
   ledger.lastDone=null;
   local.pending={signature:guard.lastAssistantSignature,
    conversation:msg.conversation,dueAt:approvedAt+Math.max(1000,local.settings?.delayMs??5000),
    phase:'scheduled',claimedAt:null,explicitFreshRecoveryAt:approvedAt};
   ledger.lastProcessedRecovery={at:approvedAt,
    previousSignature:guard.lastAssistantSignature};
   await chrome.storage.local.set({[CKEY]:ledgers,[SKEY]:all});
   return {ok:true,scheduled:true};
  });
  if(!settled.ok)return settled;
  void ping(id);
  return {ok:true,oldSendReplayed:false,countUnchanged:true,
   scheduled:!!settled.scheduled,state:await fastTabState(id)};
 }
 if(msg.type==='CS3_START_FRESH_AFTER_QUARANTINE'){
  if(!isPrivacyPopup(sender)||msg.userApproved!==true||
     typeof msg.conversation!=='string')return {ok:false,error:'explicit-popup-intent-required'};
  if(await emergencyStopped(id)||userPausePendingTabs.has(id))
   return {ok:false,error:'stopped-or-paused'};
  const before=await tabState(id);
  if(!before.enabled||before.paused||before.handoff||before.securityHold||
     before.pending||before.sendSafetyBlock||maximumReached(before)||
     before.conversation!==msg.conversation||
     before.closedTabRecovery?.kind!=='automatic-quarantine-no-replay'||
     typeof before.lastDone!=='string'||
     conversationInSignature(before.lastDone)!==msg.conversation)
   return {ok:false,error:'not-waiting-for-safe-fresh-restart'};
  if(await currentConversation(id)!==msg.conversation)
   return {ok:false,error:'conversation-changed'};
  const owner=await automaticHandoffSourceDecision(id,msg.conversation);
  if(!owner.ok||owner.duplicateCount!==1)
   return {ok:false,error:'same-chat-open-in-multiple-tabs'};
  let guard;
  try{guard=await cs3SendBoundTabMessage(id,{type:'CS3_STALE_CLICKED_GUARD'})}
  catch(_e){return {ok:false,error:'live-chat-check-unavailable'}}
  if(!guard?.ok||guard.conversation!==msg.conversation||guard.generating!==false||
     guard.composerEmpty!==true||guard.securityBlocked||guard.limitBlocked||guard.deliveryBlocked||
     guard.lastAssistantRole!=='assistant'||guard.lastAssistantSignature!==before.lastDone)
   return {ok:false,error:'chat-is-not-idle-or-answer-changed'};
  const again=await automaticHandoffSourceDecision(id,msg.conversation);
  if(!again.ok||again.duplicateCount!==1||
     await currentConversation(id)!==msg.conversation)
   return {ok:false,error:'source-selection-changed'};
  const settled=await serialized(async()=>{
   if(await currentConversation(id)!==msg.conversation)
    return {ok:false,error:'conversation-changed-before-commit'};
   const all=await read(SKEY,{}),ledgers=await read(CKEY,{});
   const local=all[String(id)],ledger=ledgers[msg.conversation];
   if(!local||!ledger||local.conversation!==msg.conversation||
      !local.enabled||local.paused||local.handoff||local.securityHold||
      local.pending||ledger.uncertainCrossTabSend||
      ledger.lastDone!==guard.lastAssistantSignature||
      ledger.lastClosedTabRecovery?.kind!=='automatic-quarantine-no-replay'||
      scopedMaximumReached(local,ledger,msg.conversation)||
      Object.entries(all).some(([key,row])=>Number(key)!==id&&
       legacyConversation(row)===msg.conversation&&row.pending?.claimedAt))
    return {ok:false,error:'state-changed-before-commit'};
   // Consume the user's one-time authorization atomically before the next
   // observer tick. Only a DIFFERENT new claim can now be scheduled through
   // the existing CS3_OBSERVE / CS3_CLAIM / Send safety path.
   ledger.lastDone=null;
   ledger.lastClosedTabRecovery={kind:'explicit-fresh-restart',
    at:Date.now(),priorAssistantSignature:guard.lastAssistantSignature};
   // Fresh quarantine restart changes only the conversation ledger. No local
   // tab permission, counter, or send fence is modified by this transaction.
   await chrome.storage.local.set({[CKEY]:ledgers});
   if(typeof storageQueueDiagnostics!=='undefined')storageQueueDiagnostics.quarantineLedgerOnlyWrites++;
   return {ok:true};
  });
  if(!settled.ok)return settled;
  void ping(id);
  return {ok:true,oldSendReplayed:false,countUnchanged:true,
   state:await fastTabState(id)};
 }
 if(msg.type==='CS3_AUTO_RESOLVE_CLOSED_TAB'){
  if(sender.tab?.id!==id||typeof msg.conversation!=='string'||
     !Number.isFinite(msg.claimedAt)||!Number.isFinite(msg.recordedAt)||
     typeof msg.latestAssistantSignature!=='string'||
     conversationInSignature(msg.latestAssistantSignature)!==msg.conversation)
   return {ok:false,error:'current-chat-source-required'};
  if(await emergencyStopped(id)||userPausePendingTabs.has(id))
   return {ok:false,error:'stopped-or-paused'};
  const before=await fastTabState(id),block=before.sendSafetyBlock;
  if(!before.enabled||before.paused||before.handoff||before.securityHold||
     before.conversation!==msg.conversation||
     block?.reason!=='closed-tab-unconfirmed'||
     !['clicked','unknown','pre-click-failed'].includes(block.phase)||
     block.claimedAt!==msg.claimedAt||block.recordedAt!==msg.recordedAt||
     Date.now()-block.recordedAt<30000)
   return {ok:false,error:'no-matching-matured-click-claim'};
  const owner=await automaticHandoffSourceDecision(id,msg.conversation);
  if(!owner.ok||owner.duplicateCount!==1)return {ok:false,error:'multiple-or-unverified-chat-tabs'};
  let guard;
  try{guard=await cs3SendBoundTabMessage(id,{type:'CS3_STALE_CLICKED_GUARD'})}
  catch(_e){return {ok:false,error:'live-chat-verification-unavailable'}}
  if(!guard?.ok||guard.conversation!==msg.conversation||guard.generating!==false||
     !guard.composerEmpty||guard.securityBlocked||guard.limitBlocked||guard.deliveryBlocked||
     guard.lastAssistantRole!=='assistant'||
     guard.lastAssistantSignature!==msg.latestAssistantSignature)
   return {ok:false,error:'chat-busy-or-answer-changed'};
  // Positive proof is possible only for v1.0.55+ claims that retained the
  // source signature and exact outgoing phrase. Never fabricate older proof.
  let verified=false;
  if(msg.proofRequested&&block.sourceSignature&&block.claimedPhrase){
   try{
    const receipt=await cs3SendBoundTabMessage(id,{type:'CS3_CLOSED_TAB_PROOF',
     conversation:msg.conversation,sourceSignature:block.sourceSignature,
     claimedPhrase:block.claimedPhrase,claimedAt:block.claimedAt});
    verified=receipt?.ok===true&&receipt.conversation===msg.conversation&&
     receipt.sourceSignature===block.sourceSignature&&
     receipt.assistantSignature===msg.latestAssistantSignature&&
     receipt.latestAssistant===msg.latestAssistantSignature&&
     receipt.generating===false&&receipt.composerEmpty===true;
   }catch(_e){}
  }
  // Revalidate after page/owner probes. This never clicks Send; positive
  // proof gives credit for one formerly unconfirmed send exactly once.
  const choice=await automaticHandoffSourceDecision(id,msg.conversation);
  if(!choice.ok||choice.duplicateCount!==1||await currentConversation(id)!==msg.conversation)
   return {ok:false,error:'source-selection-changed'};
  const settled=await serialized(async()=>{
   const all=await read(SKEY,{}),ledgers=await read(CKEY,{});
   const ledger=ledgers[msg.conversation],old=ledger?.uncertainCrossTabSend;
   const local=all[String(id)];
   if(!old||!['clicked','unknown','pre-click-failed'].includes(old.phase)||
      old.claimedAt!==msg.claimedAt||
      old.recordedAt!==msg.recordedAt||!local||local.conversation!==msg.conversation||
      !local.enabled||local.paused||local.handoff||local.securityHold||
      Object.entries(all).some(([key,row])=>Number(key)!==id&&
       legacyConversation(row)===msg.conversation&&row.pending?.claimedAt)||
      local.pending?.claimedAt)
    return {ok:false,error:'state-changed-or-another-send-active'};
   if(verified&&(old.sourceSignature!==block.sourceSignature||old.claimedPhrase!==block.claimedPhrase))
    return {ok:false,error:'source-evidence-changed'};
   delete ledger.uncertainCrossTabSend;
   ledger.ownerTabId=null;ledger.ownerSeenAt=0;
   // Unverified attempts are QUARANTINED, not retried or counted. Mark the
   // CURRENT assistant consumed so there is no automatic same-turn duplicate.
   // Verified attempts are also never replayed, but may continue from their
   // newly confirmed completed reply on a subsequent normal timer.
   const newerReplyProved=!verified&&
    typeof old.sourceSignature==='string'&&
    conversationInSignature(old.sourceSignature)===msg.conversation&&
    old.sourceSignature!==msg.latestAssistantSignature&&
    !sameAssistantAnswer(old.sourceSignature,msg.latestAssistantSignature)&&
    typeof ledger.lastDone==='string'&&
    conversationInSignature(ledger.lastDone)===msg.conversation&&
    ledger.lastDone!==msg.latestAssistantSignature&&
    !sameAssistantAnswer(ledger.lastDone,msg.latestAssistantSignature);
   if(verified){
    ledger.count=Math.max(0,ledger.count||0)+1;
    ledger.segmentCount=Math.max(0,segmentCount(ledger))+1;
    ledger.lastDone=old.sourceSignature;
   }else if(!newerReplyProved)ledger.lastDone=msg.latestAssistantSignature;
   // If a DIFFERENT completed reply is independently proved, preserve the
   // prior lastDone: normal observation may continue from the new reply.
   // No inference of old Send success; no COUNT credit for an unknown Send.
   ledger.lastClosedTabRecovery={kind:verified?'verified-ordered-transcript':
      (newerReplyProved?'automatic-new-reply-after-quarantine':
       'automatic-quarantine-no-replay'),at:Date.now(),claimedAt:old.claimedAt,
      recordedAt:old.recordedAt};
   const clearsUnclaimedPending=!!(local.pending&&!local.pending.claimedAt);
   if(clearsUnclaimedPending)local.pending=null;
   // The conversation's uncertain-send fence ALWAYS commits. Include tabs
   // only if the unclaimed local countdown was actually cleared, keeping a
   // single atomic write when both safety records change.
   const recoveryChanges={[CKEY]:ledgers};
   if(clearsUnclaimedPending)recoveryChanges[SKEY]=all;
   await chrome.storage.local.set(recoveryChanges);
   if(typeof storageQueueDiagnostics!=='undefined'){
    if(clearsUnclaimedPending)storageQueueDiagnostics.closedTabRecoveryDualKeyWrites++;
    else storageQueueDiagnostics.closedTabRecoveryLedgerOnlyWrites++;
   }
   return {ok:true,verified};
  });
  if(!settled.ok)return settled;
  void ping(id);
  return {ok:true,verified,skippedWithoutSend:!verified,countUnchanged:!verified,
   state:await fastTabState(id)};
 }
 if(msg.type==='CS3_REVIEW_CLOSED_TAB_SEND'){
  if(!isPrivacyPopup(sender)||msg.userReviewed!==true||msg.action!=='skip-without-replay'||
     typeof msg.conversation!=='string'||!Number.isFinite(msg.recordedAt)||
     !Number.isFinite(msg.claimedAt))
   return {ok:false,error:'explicit-popup-review-required'};
  if(await emergencyStopped(id))return {ok:false,error:'user-stop-safety-hold'};
  if(await currentConversation(id)!==msg.conversation)
   return {ok:false,error:'conversation-changed'};
  const source=await automaticHandoffSourceDecision(id,msg.conversation);
  if(!source.ok||source.duplicateCount!==1)
   return {ok:false,error:'conversation-must-have-one-live-tab'};
  let guard;
  try{guard=await cs3SendBoundTabMessage(id,{type:'CS3_STALE_CLICKED_GUARD'})}
  catch(_e){return {ok:false,error:'live-chat-verification-unavailable'}}
  if(!guard?.ok||guard.conversation!==msg.conversation||
     guard.generating!==false||guard.composerEmpty!==true||
     guard.securityBlocked||guard.limitBlocked||guard.deliveryBlocked||
     guard.lastAssistantRole!=='assistant'||
     typeof guard.lastAssistantSignature!=='string'||
     conversationInSignature(guard.lastAssistantSignature)!==msg.conversation)
   return {ok:false,error:'chat-not-idle-with-verified-latest-assistant'};
  // Reverify the physical source selection AFTER the asynchronous page check.
  const again=await automaticHandoffSourceDecision(id,msg.conversation);
  if(!again.ok||again.duplicateCount!==1)
   return {ok:false,error:'conversation-selection-changed'};
  const settled=await serialized(async()=>{
   if(await currentConversation(id)!==msg.conversation)
    return {ok:false,error:'conversation-changed-before-commit'};
   const all=await read(SKEY,{}),ledgers=await read(CKEY,{});
   const ledger=ledgers[msg.conversation],old=ledger?.uncertainCrossTabSend;
   if(!old||old.recordedAt!==msg.recordedAt||old.claimedAt!==msg.claimedAt||
      provablyUnsentClosedTabClaim(old))
    return {ok:false,error:'uncertain-record-no-longer-matches'};
   if(!Number.isFinite(old.claimedAt)||!['clicked','unknown','pre-click-failed'].includes(old.phase))
    return {ok:false,error:'uncertain-phase-requires-independent-evidence'};
   // Never clear while any currently open tab has its own claimed attempt.
   if(Object.entries(all).some(([key,row])=>
      legacyConversation(row)===msg.conversation&&row.pending?.conversation===msg.conversation&&
      row.pending.claimedAt))return {ok:false,error:'another-send-is-in-flight'};
   // Prevent the very last visible assistant response from being replayed by
   // the next monitor tick. No old attempt is marked delivered or counted.
   ledger.lastDone=guard.lastAssistantSignature;
   ledger.lastClosedTabRecovery={kind:'explicit-user-reviewed-skip-without-replay',
    at:Date.now(),sourceTabId:old.sourceTabId||null,
    claimedAt:old.claimedAt,recordedAt:old.recordedAt};
   delete ledger.uncertainCrossTabSend;
   ledger.ownerTabId=null;ledger.ownerSeenAt=0;
   // The old partial countdown is not eligible to resume after review.
   const local=all[String(id)];
   const clearsUnclaimedPending=!!(local&&local.conversation===msg.conversation&&
    local.pending&&!local.pending.claimedAt);
   if(clearsUnclaimedPending)local.pending=null;
   // A reviewed uncertain Send is never replayed or counted. Persist its
   // ledger fence, plus the tab map only if a local timer was cleared.
   const recoveryChanges={[CKEY]:ledgers};
   if(clearsUnclaimedPending)recoveryChanges[SKEY]=all;
   await chrome.storage.local.set(recoveryChanges);
   if(typeof storageQueueDiagnostics!=='undefined'){
    if(clearsUnclaimedPending)storageQueueDiagnostics.closedTabRecoveryDualKeyWrites++;
    else storageQueueDiagnostics.closedTabRecoveryLedgerOnlyWrites++;
   }
   return {ok:true};
  });
  if(!settled.ok)return settled;
  const updated=await tabState(id);
  return {ok:true,skippedWithoutSend:true,countUnchanged:true,
   explanation:'Reviewed old uncertain attempt was skipped without Send or COUNT credit. Only a NEW completed assistant answer can be continued.',state:updated};
 }
 if(msg.type==='CS3_OPEN_POPUP'){
  // Must originate from a real click in the status badge.
  try{
   if(typeof chrome.action.openPopup!=='function')return {ok:false,error:'Chrome does not support action.openPopup'};
   await chrome.action.openPopup();
   return {ok:true};
  }catch(e){return {ok:false,error:String(e)}}
 }
 // Opening the popup after an update must refresh the already-open tab's
 // badge. Chrome updates the popup immediately, but doesn't replace content
 // scripts in an open ChatGPT document. This repairs only the UI; it never
 // enables Auto Continue or modifies a pending one-shot Send.
 if(msg.type==='CS3_BADGE_REFRESH'){
  if(!isPrivacyPopup(sender))return {ok:false,error:'popup-only'};
  return await ensureBadge(id);
 }
 if(msg.type==='CS3_TEACH_ENSURE'){
   // Page-side request from the status badge: the "teach" picker is missing in this tab (for example it
   // was opened before an update). Injects only the picker files; never touches state, settings, sends or COUNT.
   try{
    if(!/^https:\/\/chatgpt\.com\//.test(sender.tab?.url||''))return {ok:false,error:'not-chatgpt'};
    await cs3ExecuteBoundPageScript({target:{tabId:id},files:[...LOCALE_SCRIPTS,UI_LABELS_SCRIPT,TEACH_SCRIPT]});
    return {ok:true};
   }catch(e){return {ok:false,error:String(e)}}
  }
  if(msg.type==='CS3_STATE'){
  // Pure state read: no Chrome scripting, navigation, or HANDOFF recovery in the
  // fast path used by every monitor tick and by popup startup. Recovery has
  // dedicated foreground events, alarms and explicit controls.
  const state=await fastTabState(id);
  return {ok:true,state:{...state,smartMode:scSmartSelected(state?.conversation)}};
 }
 if(msg.type==='CS3_ENABLE'){
  if(msg.enabled&&typeof pausedSinceArrival==='function'&&pausedSinceArrival(msg,id))return supersededControl();
  // A shortcut press that another control overtook (13-shortcuts.js).
  if(msg.enabled&&typeof relayStalePress==='function'&&relayStalePress(msg,sender,id))return supersededControl();
  const intent=nextTabControlIntent(id);
  if(!msg.enabled){
   // Block any in-flight Send now, not after an older Enable finishes.
   return urgentTabStop(id,'user-disabled');
  }
  // v2.4.18: fail fast instead of queueing Enable behind a stalled storage write.
  // Enable never sends; STOP/Pause are NOT affected (handled above / elsewhere).
  {const q=storageQueueProbe();
   if(q.stalled)return {ok:false,error:'storage-queue-stalled',stalledMs:q.activeMs,activeLabel:q.activeLabel||null};}
  await awaitEarlierStop(id);
  if(!isLatestTabControlIntent(id,intent))return supersededControl();
  await cancelScheduledResumeAt(id,'Auto Continue manually enabled');
  // A new, explicit enable is the sole normal way to remove an emergency STOP.
  // Keep the old veto in place while preparing the badge or persisting ON.
  await ensureBadge(id);
  if(!isLatestTabControlIntent(id,intent))return supersededControl();
  // A Pause that arrived after this Enable wins (05-monitor-and-message-entry.js).
  let pausedLater=false,movedAway=false;
  // A shortcut's Start names the conversation of its keypress (null for a
  // fresh chat); the tab must still show it when the change commits.
  const boundElsewhere=x=>typeof relayInternalSender==='function'&&relayInternalSender(sender)&&
   Object.hasOwn(msg,'pageConversation')&&(x.conversation??null)!==msg.pageConversation;
  const s=await change(id,x=>{
   if(typeof pausedSinceArrival==='function'&&pausedSinceArrival(msg,id)){pausedLater=true;return x}
   if(boundElsewhere(x)){movedAway=true;return x}
   return {...x,enabled:true,paused:false,securityHold:false,
    securityManualPause:false,securityHoldSince:0,
    pending:x.pending?.claimedAt?x.pending:null};
  },()=>pausedLater||movedAway?null:'user-enabled',true);
  if(movedAway)return {ok:false,error:'shortcut-conversation-changed',state:s};
  if(pausedLater)return supersededControl();
  if(s.enabled&&!s.paused&&!(typeof pausedSinceArrival==='function'&&pausedSinceArrival(msg,id)))userPausePendingTabs.delete(id);
  if(!isLatestTabControlIntent(id,intent))return supersededControl();
  try{if(await releaseEmergencyStop(id,intent)===false)return supersededControl()}catch(e){
   return {ok:false,error:'Enable saved but emergency stop hold remains: '+String(e),state:{...s,enabled:false}};
  }
  if(!isLatestTabControlIntent(id,intent))return supersededControl();
  await ping(id);
  return {ok:true,state:s};
 }
 if(msg.type==='CS3_PAUSE'){
  // The pause fence was already raised synchronously by incoming(). A popup
  // does not have a content-script clock; obtain the SAME read-only clock
  // snapshot before persisting Pause, with a bounded timeout. Never trust
  // this snapshot to accelerate a deadline or authorize a Send.
  let snapshot=msg;
  if(!Number.isFinite(msg.visibleRemainingMs)){
   try{
    let timeout;
    const result=await Promise.race([
     cs3SendBoundTabMessage(id,{type:'CS3_COUNTDOWN_SNAPSHOT'}),
     new Promise(resolve=>{timeout=setTimeout(()=>resolve(null),250)})
    ]).finally(()=>clearTimeout(timeout));
    if(result?.ok&&result.snapshot)snapshot=result.snapshot;
   }catch(_e){}
  }
  // Pause all (13-shortcuts.js) marks the tabs it paused, in this same
  // transaction; any other Pause takes the pause over from it.
  const byPauseAll=msg.fromPauseAll===true&&typeof relayInternalSender==='function'&&relayInternalSender(sender);
  let pausedNow=false;
  const s=await change(id,x=>{
   const next=pauseTransition(x);
   if(next===x)return x;
   // A security check pauses a tab on its own; the user's pause is the one
   // that survives it (securityManualPause).
   const userPaused=t=>t.paused===true&&(!t.securityHold||!!t.securityManualPause);
   pausedNow=!userPaused(x)&&userPaused(next);
   if(byPauseAll&&pausedNow)next.pausedByAll=next.conversation;
   else if(!byPauseAll)delete next.pausedByAll;
   return next;
  },null,true);
  function pauseTransition(x){
  if(!x.enabled)return x; // change() drops any Pause all mark on an Off tab.
  const p=x.pending;
  if(p && !p.claimedAt){
   // The foreground UI may intentionally show a later deadline than the
   // worker timer. A matching, bounded snapshot may only EXTEND the wait,
   // never move Send earlier. Preserve it durably across popup/reloads.
   const workerRemaining=Math.max(0,Number.isFinite(p.pauseRemainingMs)?p.pauseRemainingMs:(p.dueAt||Date.now())-Date.now());
   const matching=snapshot.conversation===x.conversation&&snapshot.pendingSignature===p.signature&&
     Number.isFinite(snapshot.visibleRemainingMs)&&snapshot.visibleRemainingMs>=0;
   const cap=Math.max(1000,Math.min(3600000,Number(x.settings?.delayMs)||5000));
   const visible=matching?Math.min(cap,Math.ceil(snapshot.visibleRemainingMs)):0;
   const remaining=Math.max(workerRemaining,visible);
   return {...x,paused:true,securityManualPause:!!x.securityHold||!!x.securityManualPause,
    pending:{...p,pauseRemainingMs:remaining}};
  }
  return {...x,paused:true,securityManualPause:!!x.securityHold||!!x.securityManualPause};
  }
  const h=await lookupHandoff(id);
  if(h?.sourceTabId===id)await stopInactiveAutomaticHandoff(h);
  return {ok:true,state:s,pausedNow}}
 if(msg.type==='CS3_SECURITY_HOLD'){
  if(typeof msg.conversation!=='string'||!msg.conversation||await currentConversation(id)!==msg.conversation)
   return {ok:false,error:'invalid-security-conversation'};
  const s=await change(id,x=>{
   if(!x.enabled)return x;
   const p=x.pending;
   const pausedPending=p&&!p.claimedAt?{...p,pauseRemainingMs:Math.max(0,Number.isFinite(p.pauseRemainingMs)?p.pauseRemainingMs:(p.dueAt||Date.now())-Date.now())}:p;
   return {...x,paused:true,securityHold:true,securityManualPause:!!x.securityManualPause || (!!x.paused && !x.securityHold),securityHoldSince:x.securityHoldSince||Date.now(),pending:pausedPending};
  });
  return {ok:!!s.securityHold,state:s};
 }
 // A cleared Cloudflare banner must not require a manual Resume. Verify the page
 // again from the worker; never trust a bare claim from a page message.
 if(msg.type==='CS3_AUTO_SECURITY_RESUME'){
  const prior=await tabState(id);
  if(!prior.enabled||!prior.securityHold||prior.conversation!==msg.conversation||prior.handoff)
   return {ok:false,error:'not-on-security-hold',state:prior};
  let proof;
  try{proof=await cs3SendBoundTabMessage(id,{type:'CS3_SECURITY_STATUS'})}
  catch(_e){return {ok:false,error:'security-status-unavailable',state:prior}}
  if(!proof?.ok||proof.conversation!==msg.conversation||proof.active!==false||proof.interactive!==false)
   return {ok:false,error:'security-check-still-active-or-unknown',state:prior};
  const next=await change(id,x=>{
   if(!x.enabled||!x.securityHold||x.conversation!==msg.conversation)return x;
   let pending=x.pending;
   if(pending && !pending.claimedAt && Number.isFinite(pending.pauseRemainingMs)){
    pending={...pending,dueAt:Date.now()+Math.max(1000,pending.pauseRemainingMs),resumedFromPause:true};
    delete pending.pauseRemainingMs;
   }
   // Respect a user pause that predates the challenge or was pressed during it.
   return {...x,paused:!!x.securityManualPause,securityHold:false,
    securityHoldSince:0,securityManualPause:false,pending};
  });
  return {ok:!next.securityHold,manualPauseKept:!!next.paused,state:next};
 }
 // One *application-level* Retry after a cooldown if no human verification
 // widget is visible. This does not attempt to solve, click, or bypass CAPTCHA.
 if(msg.type==='CS3_CLAIM_SECURITY_RETRY'){
  if(typeof msg.conversation!=='string'||!msg.conversation||typeof msg.fingerprint!=='string'||
     !/^[0-9]+:[0-9]+:[0-9a-f]+$/.test(msg.fingerprint))return {ok:false,error:'invalid-retry-identification'};
  const prior=await tabState(id);
  if(!prior.enabled||!prior.securityHold||!prior.paused||prior.securityManualPause||prior.handoff||
     prior.pending||prior.conversation!==msg.conversation)return {ok:false,error:'security-retry-not-safe',state:prior};
  // The visible countdown bubble can request an immediate retry via an
  // explicit click. Never exempt automatic checks or popup-origin messages.
  const userInitiated=msg.userInitiated===true && Number.isInteger(sender.tab?.id) && sender.tab.id===id;
  if(!userInitiated && Date.now()-(prior.securityHoldSince||Date.now())<SECURITY_RETRY_WAIT_MS)
   return {ok:false,error:'cooldown',remainingMs:SECURITY_RETRY_WAIT_MS-(Date.now()-prior.securityHoldSince)};
  let proof;
  try{proof=await cs3SendBoundTabMessage(id,{type:'CS3_SECURITY_STATUS'})}
  catch(_e){return {ok:false,error:'security-status-unavailable'}}
  if(!proof?.ok||proof.conversation!==msg.conversation||proof.active!==true||proof.hasRetry!==true||
     proof.interactive!==false||proof.composerEmpty!==true||proof.generating!==false)
   return {ok:false,error:'captcha-or-unsafe-page'};
  // The visible status check above is not durable consent: the request can
  // wait in the shared storage queue after STOP or navigation. Fail closed,
  // and never acknowledge a Retry for a tab that has since changed chats.
  const stillSafeSource=async()=>{
   if(userPausePendingTabs.has(id)||await emergencyStopped(id))return false;
   if(await cs3BoundedObserveConversation(id)!==msg.conversation)return false;
   // A STOP may occur while the read-only Chrome API is unresolved.
   return !userPausePendingTabs.has(id)&&!(await emergencyStopped(id));
  };
  if(!(await stillSafeSource()))
   return {ok:false,error:'security-retry-source-changed'};
  return serialized(async()=>{
   if(!(await stillSafeSource()))
    return {ok:false,error:'security-retry-source-changed'};
   const all=await read(SKEY,{}),ledgers=await read(CKEY,{});
   initializeLedger(ledgers,all,msg.conversation);
   const local=all[String(id)],ledger=ledgers[msg.conversation];
   if(!local?.enabled||!local.securityHold||!local.paused||local.securityManualPause||local.pending||
      (local.conversation&&local.conversation!==msg.conversation)||
      (ledger.ownerTabId!==null && ledger.ownerTabId!==id &&
       Date.now()-(ledger.ownerSeenAt||0)<180000))return {ok:false,error:'ownership-or-safety-changed'};
   const priorAttempt=ledger.securityRetry;
   if(priorAttempt?.fingerprint===msg.fingerprint)
    return {ok:false,error:'already-attempted',attemptedAt:priorAttempt.attemptedAt};
   if(ledger.deliveryRetry?.fingerprint===msg.fingerprint)
    return {ok:false,error:'already-attempted-other-retry',attemptedAt:ledger.deliveryRetry.attemptedAt};
   if(!(await stillSafeSource()))
    return {ok:false,error:'security-retry-source-changed'};
   ledger.securityRetry={conversation:msg.conversation,fingerprint:msg.fingerprint,attemptedAt:Date.now()};
   ledger.ownerTabId=id;ledger.ownerSeenAt=Date.now();
   await write(CKEY,ledgers);
   // Keep the persisted attempt fence if its result becomes uncertain. A
   // timeout/STOP after commit is NOT authorization to trigger Retry.
   if(!(await stillSafeSource()))
    return {ok:false,error:'security-retry-result-uncertain'};
   return {ok:true,attemptedAt:ledger.securityRetry.attemptedAt};
  },'security-retry-owner-claim');
 }
 if(msg.type==='CS3_RESUME'){
  // Resume all (13-shortcuts.js) may lift only a pause that Pause all made and
  // nobody touched since, never Smart, Timing, a security check, a claimed
  // Send or Off. Checked before any side effect and again in the transaction.
  const byResumeAll=msg.fromResumeAll===true&&typeof relayInternalSender==='function'&&relayInternalSender(sender);
  // Nor a tab at its maximum or under a Stop's emergency hold.
  const resumeAllEligible=async x=>x.enabled===true&&x.paused===true&&!!x.conversation&&x.pausedByAll===x.conversation&&
   !x.securityHold&&!x.pending?.smartPause&&!x.pending?.timingPause&&!x.pending?.claimedAt&&!maximumReached(x)&&
   !await emergencyStopped(id)&&!await relayHandoffBusy(id);
  // Any Resume stands down when a Pause arrived after it
  // (05-monitor-and-message-entry.js); checked last, after every await.
  const pausedLater=()=>typeof pausedSinceArrival==='function'&&pausedSinceArrival(msg,id);
  if(byResumeAll){
   const before=await fastTabState(id).catch(()=>null);
   if(!before||!await resumeAllEligible(before))return {ok:false,error:'not-paused-by-pause-all',state:before};
  }
  let declined=false,superseded=false,movedAway=false;
  // A Resume that a Pause overtook never takes a control intent, so it cannot
  // supersede a newer Resume that has already committed.
  if(pausedLater())return supersededControl();
  if(typeof relayStalePress==='function'&&relayStalePress(msg,sender,id))return supersededControl();
  const intent=nextTabControlIntent(id);
  await cancelScheduledResumeAt(id,'Auto Continue manually resumed');
  await awaitEarlierStop(id);
  if(!isLatestTabControlIntent(id,intent))return supersededControl();
  // Read the canonical persisted tab projection without joining unrelated
  // slow HANDOFF/ledger repairs in the normal serialized queue. The actual
  // Resume transition is still atomic in change(), including STOP fences.
  const previous=await fastTabState(id);
  if(previous.securityHold){
   // A live page-side safety check is required before clearing a security hold.
   // Never automate the security challenge or assume it cleared on a reload.
   let result;
   try{result=await cs3SendBoundTabMessage(id,{type:'CS3_SECURITY_STATUS'})}
   catch(e){return {ok:false,error:'Cannot verify Cloudflare status; open ChatGPT and try again',state:previous}}
   if(!result?.ok || result.active!==false)
    return {ok:false,error:'Cloudflare verification still active or unknown. Complete it in ChatGPT first.',state:previous};
  }
  let safe=false, safetyProbe=null;
  if(previous.enabled&&!previous.paused&&previous.pending?.claimedAt){
   if(previous.pending.phase!=='pre-click')return {ok:false,error:'Resume blocked: previous send is not proven pre-click; duplicates prevented',state:previous};
   try{safetyProbe=await cs3SendBoundTabMessage(id,{type:'CS3_SAFE_RESUME',signature:previous.pending.signature,conversation:previous.pending.conversation});safe=safetyProbe?.ok===true&&safetyProbe.safe===true}
   catch(e){return {ok:false,error:'Resume blocked: cannot verify page safety: '+String(e),state:previous}}
   if(!safe)return {ok:false,error:'Resume blocked: '+(safetyProbe?.reason||'unsafe or unavailable editor'),state:previous,safetyProbe};
  }
  if(!isLatestTabControlIntent(id,intent))return supersededControl();
  const s=await change(id,async x=>{
   if(byResumeAll&&!await resumeAllEligible(x)){declined=true;return x}
   if(pausedLater()){superseded=true;return x}
   if(typeof relayInternalSender==='function'&&relayInternalSender(sender)&&Object.hasOwn(msg,'pageConversation')&&
      (x.conversation??null)!==msg.pageConversation){movedAway=true;return x}
   if(x.enabled&&!x.paused){
    if(safe&&x.pending?.claimedAt&&x.pending.phase==='pre-click')return {...x,pending:{...x.pending,claimedAt:null,dueAt:Date.now()+1000}};
    return x;
   }
   if(x.paused){
    let nextPending=x.pending;
    if(nextPending && !nextPending.claimedAt && (Number.isFinite(nextPending.pauseRemainingMs)||byResumeAll)){
      // Resume all (13-shortcuts.js) restarts the countdown from the full
      // delay, so a conversation resumed after a long hold never sends before a
      // complete countdown, also when a cleared security check dropped the
      // saved remainder. This can only move a Send later.
      const fullDelay=byResumeAll?Math.max(1000,Math.min(3600000,Number(x.settings?.delayMs)||5000)):0;
      const resumeAfter=Math.max(0,nextPending.pauseRemainingMs||0,fullDelay);
      nextPending={...nextPending,dueAt:Math.max(Date.now()+resumeAfter,byResumeAll?Number(nextPending.dueAt)||0:0),resumedFromPause:true};
      delete nextPending.pauseRemainingMs;
    }
    // Explicit Resume acknowledges the optional policy's hold of this reply.
    if(nextPending?.timingPause||nextPending?.smartPause){
     nextPending={...nextPending,reviewAcknowledged:nextPending.reviewStamp||null};delete nextPending.timingPause;delete nextPending.timingThresholdMs;
     delete nextPending.smartPause;delete nextPending.smartPauseReason;
    }
    return {...x,enabled:true,paused:false,securityHold:false,securityManualPause:false,securityHoldSince:0,pending:nextPending??null};
   }
   // RESUME is available even when the tab is OFF (including after STOP).
   // Do not erase an earlier claim whose click/delivery has not been proven.
   // The same durable fence is already used by ENABLE and STOP.
   return {...x,enabled:true,paused:false,securityHold:false,securityManualPause:false,
    securityHoldSince:0,pending:x.pending?.claimedAt?x.pending:null};
  },()=>declined||superseded||movedAway?null:'user-resumed',true);
  if(declined)return {ok:false,error:'not-paused-by-pause-all',state:s};
  if(movedAway)return {ok:false,error:'shortcut-conversation-changed',state:s};
  if(superseded)return supersededControl();
  // This Resume committed with no Pause after it: lift the Pause's Send veto
  // now, even if a newer control supersedes the rest of this reply.
  if(!pausedLater()&&s.enabled&&!s.paused)userPausePendingTabs.delete(id);
  if(!isLatestTabControlIntent(id,intent))return supersededControl();
  try{if(await releaseEmergencyStop(id,intent)===false)return supersededControl()}catch(e){
   return {ok:false,error:'Resume saved but emergency stop hold remains: '+String(e),state:{...s,enabled:false}};
  }
  // Restore only a HANDOFF paused *by Auto Continue*, not a HANDOFF that
  // the user separately paused using its own controls. No new transfer or
  // duplicate Send is created: RESUME only restores the saved waiting timer.
  const transfer=await lookupHandoff(id);
  // A keyboard shortcut (13-shortcuts.js) leaves every HANDOFF to its own
  // Resume in the popup.
  if(!byResumeAll&&!(typeof relayInternalSender==='function'&&relayInternalSender(sender))&&transfer?.sourceTabId===id&&transfer.phase==='paused'&&
     transfer.pauseReason==='auto-continue-paused'&&s.enabled&&!s.paused){
   await controlHandoff(transfer.conversation,'RESUME');
  }
  // Persisted Resume is already acknowledged; never hold its reply (and
  // the disabled Play button) on an arbitrarily slow page-side CS3_CHECK.
  // The page performs its ordinary check independently after the state commit.
  void ping(id).catch(e=>log('resume post-commit check failed',String(e)));
  // Resume is normally an unpause. When an already-running tab has a stalled
  // unanswered user turn, expose an explicit one-time option to the popup.
  // Never silently send a second prompt just because the user pressed Resume.
  let stalled=null;
  if(s.enabled&&!s.paused&&!s.pending&&!s.handoff&&!maximumReached(s)&&!s.securityHold){
   try{stalled=await cs3SendBoundTabMessage(id,{type:'CS3_STALLED_RESUME_STATUS'})}catch(_e){}
  }
  return {ok:true,state:s,retried:safe,
   stalledResumeAvailable:!!(stalled?.ok&&stalled.safe&&stalled.conversation===s.conversation),
   stalledResumeSignature:stalled?.safe?stalled.signature:null,
   resumeReason:stalled?.reason||null};
 }
 // Popup-confirmed, one-shot recovery for an unanswered user turn.
 // This is deliberately separate from CS3_OBSERVE and normal assistant-based
 // continuation: Resume alone cannot silently submit duplicate prompts.
 if(msg.type==='CS3_RESUME_STALLED'){
  if(!msg.userConfirmed||typeof msg.signature!=='string'||!msg.signature||
     typeof msg.conversation!=='string'||!msg.conversation||
     (await currentConversation(id))!==msg.conversation)
   return {ok:false,error:'explicit-confirmation-or-conversation-missing'};
  const prior=await tabState(id);
  if(!prior.enabled||prior.paused||prior.pending||prior.handoff||prior.securityHold||
     maximumReached(prior)||prior.conversation!==msg.conversation||
     prior.lastDone===msg.signature)return {ok:false,error:'resume-not-safe-or-already-used'};
  let proof;
  try{proof=await cs3SendBoundTabMessage(id,{type:'CS3_STALLED_RESUME_STATUS'})}
  catch(_e){return {ok:false,error:'cannot-verify-live-chat-state'}}
  if(!proof?.ok||!proof.safe||proof.signature!==msg.signature||proof.conversation!==msg.conversation)
   return {ok:false,error:'page-verification-rejected: '+(proof?.reason||'mismatch')};
  const owner=await claimConversation(id,msg.conversation);
  if(!owner.ok)return owner;
  // Single durable storage transaction; a repeated popup click cannot claim
  // another send, even while awaiting the browser's click acknowledgment.
  const stamp=Date.now();
  const manualClaimToken=stamp+'-'+(++exactDraftClaimSequence);
  const next=await change(id,x=>{
   if(!x.enabled||x.paused||x.pending||x.handoff||x.securityHold||maximumReached(x)||
      x.conversation!==msg.conversation||x.lastDone===msg.signature)return x;
   return {...x,pending:{conversation:msg.conversation,signature:msg.signature,
    claimedAt:stamp,dueAt:stamp,phase:'pre-click',manualStalledResume:true,manualClaimToken,retryCount:0}};
  });
  if(next.pending?.manualClaimToken!==manualClaimToken||!next.pending.manualStalledResume||
     next.pending.signature!==msg.signature)
   return {ok:false,error:'manual-resume-claim-already-owned',state:next};
  let sent;
  try{sent=await cs3SendBoundTabMessage(id,{type:'CS3_EXECUTE_STALLED_RESUME',
   conversation:msg.conversation,signature:msg.signature})}
  catch(_e){return {ok:false,error:'manual-resume-attempt-uncertain; check-chat-before-retrying',state:await tabState(id)}}
  if(!sent?.ok){
   // Content positively rejected these states before reaching the Send click.
   // Only an unchanged pre-click manual claim can be released. A clicked or
   // uncertain claim remains fenced off to prevent duplicate submissions.
   const reason=String(sent?.error||'');
   if(['page-no-longer-safe:','manual-resume-claim-not-valid','content-already-busy',
       'composer-no-longer-empty-or-page-busy'].some(value=>reason.startsWith(value))){
    await change(id,x=>x.pending?.manualClaimToken===manualClaimToken&&
      x.pending?.manualStalledResume&&x.pending.phase==='pre-click'?
      {...x,pending:null}:x);
   }
   return {ok:false,error:reason||'manual-resume-not-confirmed',state:await tabState(id)};
  }
  return {ok:true,confirmed:true,state:await tabState(id)};
 }
 if(msg.type==='CS3_ARM_STALE_EXACT_DRAFT'){
  // Reuse, never overwrite or append to, the exact unsent phrase from a
  // durable clicked attempt. A prior authorization is NOT a delivery receipt.
  // A single persisted recovery attempt prevents loops across Chrome reloads.
  if(sender.tab?.id!==id||typeof msg.claimToken!=='string'||
     typeof msg.conversation!=='string'||typeof msg.currentAssistantSignature!=='string')
   return {ok:false,error:'same-tab-source-required'};
  if(userPausePendingTabs.has(id)||await emergencyStopped(id))
   return {ok:false,error:'stop-or-pause-pending'};
  const previous=await tabState(id),p=previous.pending;
  const elapsed=p?.claimedAt?Date.now()-p.claimedAt:0;
  if(!previous.enabled||previous.paused||previous.handoff||previous.securityHold||
     !p||p.phase!=='clicked'||!p.claimedAt||p.draftRecoveryAttempts||
     p.claimToken!==msg.claimToken||p.conversation!==msg.conversation||
     p.signature!==msg.currentAssistantSignature||previous.conversation!==msg.conversation||
     elapsed<30000||await currentConversation(id)!==msg.conversation||
     maximumReached(previous))
   return {ok:false,error:'draft-recovery-not-eligible',state:previous};
  let guard;
  try{guard=await cs3SendBoundTabMessage(id,{type:'CS3_STALE_EXACT_DRAFT_GUARD',
   phrase:continuationText(previous.settings?.phrase),claimedAt:p.claimedAt,
   currentAssistantSignature:msg.currentAssistantSignature})}
  catch(_e){return {ok:false,error:'draft-page-proof-unavailable',state:previous}}
  if(!guard?.ok||guard.conversation!==msg.conversation||
     guard.assistantSignature!==msg.currentAssistantSignature||guard.generating||guard.hasAttachments||
     (!guard.locallyOwned&&elapsed<90000))
   return {ok:false,error:'exact-draft-not-verified',state:previous};
  const owner=await claimConversation(id,msg.conversation,true);
  if(!owner.ok)return {ok:false,error:owner.error||'owner-not-verified'};
  const nextToken=Date.now()+'-draft-recovery-'+(++exactDraftClaimSequence);
  let armed=false;
  const next=await change(id,x=>{
   const q=x.pending;
   if(userPausePendingTabs.has(id)||!x.enabled||x.paused||x.handoff||x.securityHold||
      !q||q.phase!=='clicked'||q.claimToken!==msg.claimToken||q.draftRecoveryAttempts||
      q.signature!==msg.currentAssistantSignature||q.conversation!==msg.conversation||maximumReached(x))return x;
   armed=true;
   return {...x,pending:{...q,phase:'pre-click',claimToken:nextToken,
      claimedAt:Date.now(),draftRecoveryAttempts:1,draftRecoveryFrom:msg.claimToken}};
  },null,true);
  return {ok:armed&&next.pending?.claimToken===nextToken,
   error:armed?'':'claim-changed',state:next};
 }
 if(msg.type==='CS3_AUTO_SKIP_STALE_CLICKED'){
  // Automatic, non-sending reconciliation of an old claim after the page
  // moved to a newer completed assistant turn. Never infer that it was sent.
  // Keep the user-selected OFF / PAUSE / STOP / Handoff fences authoritative.
  if(sender.tab?.id!==id||typeof msg.claimToken!=='string'||
     typeof msg.conversation!=='string'||typeof msg.currentAssistantSignature!=='string')
   return {ok:false,error:'same-tab-content-proof-required'};
  const previous=await tabState(id),p=previous.pending;
  if(!previous.enabled||previous.paused||previous.handoff||previous.securityHold||
     !p||!cs3StaleClaimPhaseEligible(p,Date.now())||
     p.claimToken!==msg.claimToken||p.conversation!==msg.conversation||
     previous.conversation!==msg.conversation||await currentConversation(id)!==msg.conversation)
   return {ok:false,error:'old-claim-not-eligible',state:previous};
  if(msg.currentAssistantSignature===p.signature)
   return {ok:false,error:'no-new-assistant-answer',state:previous};
  let guard;
  try{guard=await cs3SendBoundTabMessage(id,{type:'CS3_STALE_CLICKED_GUARD'})}
  catch(_e){return {ok:false,error:'live-page-check-unavailable',state:previous}}
  if(!guard?.ok||guard.conversation!==msg.conversation||guard.generating!==false||
     guard.composerEmpty!==true||guard.securityBlocked||guard.limitBlocked||guard.deliveryBlocked||
     guard.lastAssistantRole!=='assistant'||
     guard.lastAssistantSignature!==msg.currentAssistantSignature)
   return {ok:false,error:'page-changed-or-still-busy',state:previous};
  let cleared=false;
  const updated=await change(id,x=>{
   const current=x.pending;
   if(!x.enabled||x.paused||x.handoff||x.securityHold||
      !current||current.claimToken!==msg.claimToken||!cs3StaleClaimPhaseEligible(current,Date.now())||
      current.conversation!==msg.conversation)return x;
   cleared=true;
   return {...x,lastDone:current.signature,pending:null,timingReceipt:null,
    lastSkippedUnverified:{at:Date.now(),conversation:msg.conversation,
     claimToken:msg.claimToken,reason:'auto-reconciled-after-newer-assistant'}};
  },null,true);
  if(cleared){void ping(id);return {ok:true,state:updated,skippedWithoutSend:true,automatic:true}}
  return {ok:false,error:'claim-changed-during-auto-recovery',state:updated};
 }
 if(msg.type==='CS3_ACK_STALE_CLICKED'||msg.type==='CS3_SKIP_STALE_CLICKED'){
  // The same popup consent, live idle-page check and atomic claim guard
  // govern both outcomes. ACK credits a confirmed send; SKIP does not.
  // Neither path attempts Send or replays an uncertain clicked claim.
  const acknowledge=msg.type==='CS3_ACK_STALE_CLICKED';
  const validation=await cs3ValidatePopupStaleClicked(msg,sender,id,acknowledge);
  if(!validation.ok)return validation;
  let completed=false;
  const updated=await change(id,x=>{
   const current=x.pending;
   if(!x.enabled||x.paused||x.handoff||x.securityHold||
      !cs3PopupStaleClickedEligible(current,Date.now())||current.claimToken!==msg.claimToken||
      current.conversation!==msg.conversation)return x;
   completed=true;
   if(acknowledge)return {...x,count:x.count+1,segmentCount:x.segmentCount+1,
    lastDone:current.signature,pending:null,timingReceipt:null};
   // An unverified click must not be counted as a successful delivery.
   // lastDone prevents scheduling the same source reply again.
   return {...x,paused:x.paused||validation.pauseAfterSkip,lastDone:current.signature,pending:null,timingReceipt:null,
    lastSkippedUnverified:{at:Date.now(),conversation:msg.conversation,
     claimToken:msg.claimToken,claimedAt:current.claimedAt,clickedAt:current.clickedAt??null}};
  },null,true);
  if(completed){
   void ping(id);
   return acknowledge?{ok:true,state:updated,recovered:true}:
    {ok:true,state:updated,skippedWithoutSend:true};
  }
  return {ok:false,error:'claim-changed-during-recovery',state:updated};
 }
 if(msg.type==='CS3_STOP'){
  nextTabControlIntent(id);
  return urgentTabStop(id,'user-stopped');
 }
 if(msg.type==='CS3_SETTINGS'){
  const incoming=msg.settings;
  if(!incoming||typeof incoming!=='object'||typeof incoming.unlimited!=='boolean'||
     !Number.isInteger(incoming.maxContinues)||incoming.maxContinues<1||incoming.maxContinues>10000)
    return {ok:false,error:'invalid-settings'};
  const conv=await currentConversation(id);
  const result=await serialized(async()=>{
   const all=await read(SKEY,{}),ledgers=await read(CKEY,{}),items=await read(HKEY,{});
   const key=String(id);
   // SETTINGS only changes the current tab row and the current chat's
   // settings snapshot. Compare those small records, not the entire canonical
   // stores, before deciding which full storage key must be persisted.
   const beforeTab=JSON.stringify(all[key]??null);
   const beforeLedger=conv?JSON.stringify(ledgers[conv]??null):null;
   const local=all[key]??await freshTab();
   if(conv)initializeLedger(ledgers,all,conv);
   const h=conv?items[conv]:null;
   const draft=await read(phraseDraftKey(id),null);
   // The latest user-input journal wins over a stale whole-form request,
   // for TEXT, DELAY, MAXIMUM and UNLIMITED alike.
   const newSettings=applyPhraseDraft({settings:normalizedSettings({...local.settings,...incoming})},draft).settings;
   const phraseChanged=newSettings.phrase!==normalizedSettings(local.settings).phrase;
   const thresholdRaised=!!(conv&&boundSource(h,id,conv)&&h?.source==='configured-continuation-limit'&&
     !maximumReached({...local,settings:newSettings,count:visibleCount(local,ledgers[conv],conv)}));
   if(thresholdRaised&&!(['wait-open','stopped','paused'].includes(h.phase)&&
     (h.phase!=='paused'||h.resumePhase==='wait-open')))
    return {ok:false,error:'HANDOFF already navigating; settings not changed'};
   const exhausted=maximumReached({...local,settings:newSettings,count:visibleCount(local,ledgers[conv],conv)});
   // A timer cannot remain queued after lowering Maximum. Preserve in-flight
   // clicked/claimed sends because their delivery outcome is uncertain.
   all[key]={...local,settings:newSettings,
    pending:(exhausted||phraseChanged)&&local.pending&&!local.pending.claimedAt?null:local.pending};
   // Save a conversation-keyed fallback. This does not contain permission,
   // countdowns or claims, and cannot start Auto Continue after a restart.
   if(conv&&ledgers[conv]){
    const record=savedSettingsRecord(newSettings,Number(draft?.at)||Date.now());
    if(!usableSettingsRecord(ledgers[conv].settingsSnapshot)||
       record.at>=(Number(ledgers[conv].settingsSnapshot.at)||0))
     ledgers[conv].settingsSnapshot=record;
   }
   if(thresholdRaised){
    for(const k of Object.keys(items))if(items[k]?.conversation===conv)delete items[k];
    if(ledgers[conv])ledgers[conv].handoff=null;
    // The HANDOFF revival is a multi-store safety transition: keep its
    // original single combined durable commit, including the handoff index.
    await chrome.storage.local.set({[SKEY]:all,[CKEY]:ledgers,[HKEY]:items});
    if(typeof storageQueueDiagnostics!=='undefined')storageQueueDiagnostics.settingsHandoffRevivalWrites++;
   }else{
    const updates={};
    if(JSON.stringify(all[key]??null)!==beforeTab)updates[SKEY]=all;
    if(conv&&JSON.stringify(ledgers[conv]??null)!==beforeLedger)updates[CKEY]=ledgers;
    const tabChanged=Object.hasOwn(updates,SKEY),ledgerChanged=Object.hasOwn(updates,CKEY);
    if(tabChanged||ledgerChanged){
     // Never split an update affecting BOTH the tab and conversation. A failed
     // or delayed Chrome write must not grant authorization prematurely.
     await chrome.storage.local.set(updates);
    }
    if(typeof storageQueueDiagnostics!=='undefined'){
     if(tabChanged&&ledgerChanged)storageQueueDiagnostics.settingsDualKeyWrites++;
     else if(tabChanged)storageQueueDiagnostics.settingsTabsOnlyWrites++;
     else if(ledgerChanged)storageQueueDiagnostics.settingsLedgerOnlyWrites++;
     else storageQueueDiagnostics.settingsNoopWritesAvoided++;
    }
   }
   return {ok:true,revived:thresholdRaised,state:mergedTab(all[key],conv?ledgers[conv]:null,conv)};
  });
  if(result.ok && result.revived)await ping(id);
  return result;
 }
 if(msg.type==='CS3_SAVE_DEFAULT'){
  const s=await tabState(id);
  // HANDOFF preferences are global, so record their current values in the
  // saved defaults without duplicating the potentially large selected file.
  const keys=['cs3:handoff-include-history','cs3:handoff-include-prompt-file','cs3:handoff-global-prompt-file-v1'];
  const options=await chrome.storage.local.get(keys);
  const attachmentDefaults={version:1,includeHistory:options[keys[0]]!==false,
   includeFile:options[keys[1]]!==false,selectedFileName:options[keys[2]]?.name||null};
  await chrome.storage.local.set({[DKEY]:s.settings,
   'cs3:handoff-attachment-defaults-v1':attachmentDefaults});
  return {ok:true,settings:await settings()};
 }
 if(msg.type==='CS3_RESET'){
  // Only this physical tab's COUNT view is reset. Keep shared lastDone, send
  // claims and ledger untouched: clearing them can resend an already-used reply.
  const conv=await currentConversation(id);
  return serialized(async()=>{
   const tabs=await read(SKEY,{}),ledgers=await read(CKEY,{}),key=String(id);
   if(conv)initializeLedger(ledgers,tabs,conv);
   const local=tabs[key]??await freshTab();
   if(local.pending?.claimedAt)return {ok:false,error:'continuation-in-flight; wait-for-confirmation'};
   tabs[key]={...local,counterScopeConversation:conv,
    counterOffset:conv?ledgers[conv].count:0,count:0};
   await write(SKEY,tabs);
   return {ok:true,state:mergedTab(tabs[key],conv?ledgers[conv]:null,conv)};
  });
 }
 if(msg.type==='CS3_RESTORE_COUNT'){
  // One-time additive recovery for a pre-upgrade deleted Chrome tab.
  // Example: 43 before restart + 1 after restart = 44, not 43.
  if(!Number.isInteger(msg.missingCount)||msg.missingCount<1||msg.missingCount>10000)
   return {ok:false,error:'invalid-missing-count'};
  const conv=await currentConversation(id);
  if(!conv)return {ok:false,error:'open-an-existing-conversation'};
  return serialized(async()=>{
   const tabs=await read(SKEY,{}),ledgers=await read(CKEY,{});
   initializeLedger(ledgers,tabs,conv);
   const ledger=ledgers[conv],key=String(id),local=tabs[key]??await freshTab();
   // Preserve historical (pre-0.3.136) global restorations without repeating them.
   if(ledger.recovery||local.countRecoveryAt)return {ok:false,error:'previous-count-already-recovered'};
   if(local.pending)return {ok:false,error:'send-pending; wait-before-restoring'};
   if(visibleCount(local,ledger,conv)+msg.missingCount>10000)return {ok:false,error:'count-limit-exceeded'};
   const base=local.counterScopeConversation===conv&&Number.isSafeInteger(local.counterOffset)
    ?local.counterOffset:0;
   tabs[key]={...local,counterScopeConversation:conv,
    counterOffset:base-msg.missingCount,count:visibleCount(local,ledger,conv)+msg.missingCount,
    countRecoveryAt:Date.now()};
   await write(SKEY,tabs);
   return {ok:true,state:mergedTab(tabs[key],ledger,conv)};
  });
 }
}
