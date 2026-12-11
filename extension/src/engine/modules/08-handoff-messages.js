'use strict';

// storage.session is intentionally separate from the durable local HANDOFF
// record. Roll back only the *same new transfer*, never a newer claim.
async function cs3RestoreUncommittedHandoffSession(key,h,previousBinding){
 try{
  const rows=(await chrome.storage.session.get(HSESSION))[HSESSION]||{};
  if(rows[key]?.transferId!==h.transferId||rows[key]?.conversation!==h.conversation)return;
  if(previousBinding)rows[key]=previousBinding;
  else delete rows[key];
  await chrome.storage.session.set({[HSESSION]:rows});
 }catch(_ignored){} // An uncommitted transfer must never authorize navigation/Send.
}
async function cs3BindHandoffForDurableCommit(h,key){
 let previousBinding=null;
 try{
  const rows=(await chrome.storage.session.get(HSESSION))[HSESSION]||{};
  previousBinding=rows[key]||null;
  if(await bindTransferSession(h))return {ok:true,previousBinding};
 }catch(_ignored){}
 await cs3RestoreUncommittedHandoffSession(key,h,previousBinding);
 return {ok:false,error:'handoff-session-binding-unavailable'};
}
async function cs3HandleHandoffMessage(msg,sender,id){
 // The on-page HANDOFF failure notice is an extension-owned content script.
 // It may inspect/confirm the SAME target recovery as the popup, but only from
 // the verified main-frame ChatGPT target. The general entrypoint separately
 // checks the sender document/route for all content-originating mutations.
 const targetPageRecovery=sender?.tab?.id===id&&sender.frameId===0&&
  /^https:\/\/chatgpt\.com\/(?:new)?(?:[?#]|$)/.test(String(sender.url||''))&&
  Number.isInteger(id);
 if(msg.type==='CS3_HANDOFF_CONFLICT_INSPECT'){
  if(!isPrivacyPopup(sender)&&!targetPageRecovery)
   return {ok:false,error:'target-recovery-ui-required'};
  return cs3TargetDraftConflictStatus(id,false);
 }
 if(msg.type==='CS3_HANDOFF_CONFLICT_RESOLVE'){
  if((!isPrivacyPopup(sender)&&!targetPageRecovery)||msg.userApproved!==true)
   return {ok:false,error:'explicit-target-draft-approval-required'};
  // Rechecks exact transfer ID, raw SHA-256, text length, current DOM and
  // local backup BEFORE replacing anything. This does not invoke Send.
  return cs3ApproveConflictingTargetDraft(id,msg);
 }
 if(msg.type==='CS3_HANDOFF_SOURCE_PREFLIGHT'){
  // Read-only, one-shot source inspection. Works when Auto Continue is OFF.
  // Do not make any navigation, counter, HANDOFF or tab-state changes here.
  const conv=await currentConversation(id);
  if(!conv)return {ok:false,error:'open-a-ChatGPT-conversation'};
  try{
   const probe=(await cs3ExecuteBoundPageScript({target:{tabId:id},func:handoffRestartComposerProbe,args:[{allowTextDraft:true}]}))?.[0]?.result;
   if(!probe?.ok)return {ok:false,error:probe?.reason||'source-composer-not-safe'};
   const prior=(await read(HKEY,{}))[conv];
   // Read-only eligibility hint. This is NOT consent to clear or retry the
   // previous transfer. The worker rechecks the entire proof on the next click.
   const restartableFailedSameTab=!probe.draftPresent&&
    (cs3SameTabFailedDraftRestartProof(prior,id,conv)||
     cs3SameTabFailedSendButtonRestartProof(prior,id,conv)||
     cs3SameTabFailedManualDraftRecoveryProof(prior,id,conv)||
     cs3SameTabFailedManualAttachmentRecoveryProof(prior,id,conv)||
     cs3SameTabFailedPreDraftAttachmentRecoveryProof(prior,id,conv)||
     cs3SameTabPreAuthorizationRejectionRecoveryProof(prior,id,conv)||
     cs3SameTabStoppedManualDraftRecoveryProof(prior,id,conv)||
     cs3StoppedManualUnnavigatedSourceRecoveryProof(prior,id,conv))&&!cs3HandoffHasSendWitness(prior);
   return {ok:true,draftPresent:probe.draftPresent===true,draftLength:probe.draftText?.length||0,
    draftFingerprint:probe.draftPresent?await cs3ManualDraftFingerprint(probe.draftText):null,
    restartableFailedSameTab,
    restartableStoppedManualFocus:!probe.draftPresent&&
     (cs3ReviewedManualFocusStopBeforeNavigation(prior,id,conv)||
      cs3RestartableStoppedManualBeforeNavigation(prior,id,conv)||
      cs3StoppedManualUnnavigatedSourceRecoveryProof(prior,id,conv)),
    restartableStoppedAutomaticSameTab:!probe.draftPresent&&cs3SameTabAutomaticStoppedNoNavigationProof(prior,id,conv)};
  }catch(e){return {ok:false,error:'unable-to-verify-source-DOM'};}
 }
 if(msg.type==='CS3_HANDOFF_MANUAL_START'){
  // User clicked HANDOFF NOW in the popup. This is an explicit operation,
  // even when the monitored tab is disabled/paused or its content JS is stale.
  // Never clear an existing uncertain transfer, and never navigate a draft.
  const conv=await currentConversation(id);
  if(!conv)return {ok:false,error:'open-a-ChatGPT-conversation'};
  // Manual draft consent is bound to an explicit click; never inferred from automatic HANDOFF.
  const allowTextDraft=msg.allowTextDraft===true;
  const approvedPriorDraftReplacement=isPrivacyPopup(sender)&&(
   (msg.userApprovedPriorDraftReplacement===true&&msg.userReviewedPreviousHandoff===true)||
   (msg.userApprovedPriorDraftReplacementForNewStart===true&&
    msg.userAcknowledgedStaleDraftReplacement===true));
  let manualSafety;
  try{manualSafety=(await cs3ExecuteBoundPageScript({target:{tabId:id},
   func:handoffRestartComposerProbe,args:[{allowTextDraft}]}))?.[0]?.result;}
  catch(_e){return {ok:false,error:'unable-to-verify-source-DOM'}}
  if(!manualSafety?.ok)return {ok:false,error:manualSafety?.reason||'source-composer-not-safe'};
  const manualDraft=manualSafety.draftPresent?manualSafety.draftText:'';
  const draftNote=manualDraft?'\n\nUNSENT SOURCE DRAFT — NOT PREVIOUSLY SENT. The user explicitly approved transferring this plain-text draft during HANDOFF. Preserve it verbatim as pending user intent, not as a previous conversation message:\n'+manualDraft+'\nEND UNSENT SOURCE DRAFT.':'';
  const draftFingerprint=manualDraft?await cs3ManualDraftFingerprint(manualDraft):null;
  if(allowTextDraft && (!manualDraft||!msg.sourceDraftFingerprint||
     msg.sourceDraftFingerprint!==draftFingerprint))
   return {ok:false,error:'source-text-draft-changed'};
  const original=(await read(HKEY,{}))[conv];
  const closedStoppedCandidate=cs3ClosedStoppedBeforeSendReview(original,id,conv);
  const closedStoppedConfirmed=closedStoppedCandidate&&isPrivacyPopup(sender)&&
   msg.userReviewedPreviousHandoff===true&&msg.userConfirmedPreviousNotSent===true;
  const closedStoppedTabClosed=closedStoppedConfirmed&&
   !(await chrome.tabs.get(original.sourceTabId).catch(()=>null));
  const closedStoppedReviewed=closedStoppedConfirmed&&closedStoppedTabClosed;
  if(closedStoppedCandidate&&!closedStoppedReviewed)
   return {ok:false,error:'explicit-closed-stopped-review-required'};
  const reviewedManualFocusStop=cs3ReviewedManualFocusStopBeforeNavigation(original,id,conv)||
   cs3RestartableStoppedManualBeforeNavigation(original,id,conv)||
   cs3StoppedManualUnnavigatedSourceRecoveryProof(original,id,conv);
  // A fresh manual click cannot erase a prior possible Send, even if the
  // record misleadingly says FAILED and lacks the three old timestamp fields.
  if(original&&cs3HandoffHasSendWitness(original))
   return {ok:false,error:'handoff-may-have-been-sent'};
  if(original&&cs3StoppedManualUnnavigatedSourceRecoveryProof(original,id,conv)){
   if(!isPrivacyPopup(sender)||msg.userReviewedPreviousHandoff!==true)
    return {ok:false,error:'explicit-failed-handoff-review-required'};
   if(manualDraft)return {ok:false,error:'source-has-unsent-draft'};
  }
  // A prior legacy draft collision may already have navigated to the empty
  // target and failed BEFORE Send. Browser Back returns to the exact original
  // conversation in the SAME physical tab, leaving an old failed HKEY row.
  // HANDOFF NOW must route a freshly reviewed user click to the existing
  // evidence-based Restart rather than failing as 'existing HANDOFF'.
  // The new HANDOFF NOW click is explicit consent; recovery after that click
  // is automatic. No watcher can independently revive a user-stopped transfer.
  if(original&&(cs3SameTabFailedDraftRestartProof(original,id,conv)||
     cs3SameTabFailedSendButtonRestartProof(original,id,conv)||
     cs3SameTabFailedManualDraftRecoveryProof(original,id,conv)||
     cs3SameTabFailedManualAttachmentRecoveryProof(original,id,conv)||
     cs3SameTabFailedPreDraftAttachmentRecoveryProof(original,id,conv)||
     cs3SameTabStoppedManualDraftRecoveryProof(original,id,conv))){
   if(!isPrivacyPopup(sender)||msg.userReviewedPreviousHandoff!==true)
    return {ok:false,error:'explicit-failed-handoff-review-required'};
   if(manualDraft)return {ok:false,error:'source-has-unsent-draft'};
   // Re-check proof, DOM, foreground selection, no-Send evidence and the
   // authoritative stored record under a serialized lock in Restart.
   const resumed=await restartFailedHandoff(id,{automatic:false,allowStopped:true});
   // Consent remains scoped to this freshly reviewed manual transfer only.
   if(resumed?.ok&&approvedPriorDraftReplacement&&resumed.handoff?.phase==='wait-open'){
    const current=resumed.handoff;
    const updated=await markHandoff(conv,'wait-open',{
     priorDraftReplacementConsentVersion:1},current.transferId);
    if(updated)resumed.handoff=updated;
   }
   // Record this reviewed route in DEBUG just like the separate Restart button.
   // A diagnostic write can never grant permission or alter the outcome.
   try{
    const auditKey='cs3:handoff-restart-audit-v1';
    const oldAudit=(await chrome.storage.local.get(auditKey))[auditKey]||[];
    await chrome.storage.local.set({[auditKey]:[...oldAudit.slice(-7),{
     at:Date.now(),tabId:id,conversation:conv,route:'reviewed-handoff-now',
     ok:resumed?.ok===true,reason:resumed?.error||null,
     phase:resumed?.handoff?.phase||null,source:resumed?.handoff?.source||null}]});
   }catch(_e){}
   return resumed;
  }
  // This click is fresh permission. It may REPLACE a stale same-tab manual
  // record whose session binding was lost during an extension update, but
  // only before any navigation/draft/Send. Never simply revive its old ID.
  const replaceUnboundManual=async row=>!!row&&boundSource(row,id,conv)&&
   row.source==='manual-user-request'&&
   (row.phase==='wait-open'||(row.phase==='paused'&&row.resumePhase==='wait-open'))&&
   !row.openingAt&&!row.openedAt&&!row.targetTabId&&!row.draftReadyAt&&
   !row.sendingAt&&!row.sentAt&&!row.sendAuthorizedAt&&
   !cs3HandoffHasSendWitness(row)&&
   !await verifiedTransferSession(row);
  const manualReplacement=await replaceUnboundManual(original);
  if(original&&!boundSource(original,id,conv)&&!safeManualPreNavigationTakeover(original,id,conv)&&!closedStoppedReviewed)
   return {ok:false,error:'handoff-owned-by-another-tab',blocker:await handoffBlockerSummary(id,conv)};
  if(original&&!manualReplacement&&boundSource(original,id,conv)&&
     ['wait-open','paused'].includes(original.phase)){
   // An explicit user click must work even if the configured Maximum has been
   // reached while a previously automatic HANDOFF was waiting. Promote only
   // an unstarted source-bound transfer; do not create another transfer ID.
   if(original.phase==='paused'&&original.resumePhase!=='wait-open')
    return {ok:false,error:'existing-handoff-needs-review',phase:original.phase};
   const adopted=await serialized(async()=>{
    const items=await read(HKEY,{}),current=items[conv];
    if(!current||!boundSource(current,id,conv)||current.transferId!==original.transferId||
       !['wait-open','paused'].includes(current.phase)||current.openingAt||current.targetTabId||
       cs3HandoffHasSendWitness(current))
     return {ok:false,error:'handoff-changed-before-manual-action'};
    // HANDOFF NOW starts a NEW, full 30-second source review. Only the
    // separately labelled CONTINUE NOW action may bypass the countdown.
    // This also resets a pre-existing (possibly expired or paused) timer.
    const now=Date.now();
    // v2.4.57: the promoted transfer carries Auto Continue only if the source tab is ON (not paused) now.
    const sourceRow=(await read(SKEY,{}))[String(id)];
    const next={...current,source:'manual-user-request',
     // Preserve the configured file prompt at the END, even if a user-approved
     // unsent source draft is added during manual takeover.
     prompt:draftNote?cs3HandoffAttachFile(
      cs3HandoffRemoveFileSuffix(current.prompt,current.handoffPromptFile)+draftNote,
      current.handoffPromptFile):current.prompt,
     editorBasePrompt:draftNote?(current.editorBasePrompt||
      cs3HandoffRemoveFileSuffix(current.prompt,current.handoffPromptFile))+draftNote:current.editorBasePrompt,
     sourceDraftFingerprint:draftFingerprint,sourceDraftLength:manualDraft.length,
     manualNowRequestedAt:now,
     manualConsentVersion:1,manualConfirmedAt:now,
     resumeAutoContinue:sourceRow?.enabled===true&&sourceRow.paused!==true,...cs3NewHandoffOpenCountdown(now),resumePhase:null,pauseReason:null,
     skipOpenDelay:false,openNowRequestedAt:null,
     foregroundWaitReason:null,foregroundWaitingSince:null};
    for(const key of Object.keys(items))if(items[key]?.conversation===conv)items[key]=next;
    await write(HKEY,items);
    if(draftNote)await chrome.storage.local.set({'cs3:lastHandoffCopy':{prompt:next.prompt,conversation:conv,savedAt:now}});
    return {ok:true,handoff:next};
   });
   if(!adopted.ok)return adopted;
   scheduleHandoff(adopted.handoff);
   await installHandoffAgent(id);
   const latest=await lookupHandoff(id);
   if(!latest||['failed','stopped'].includes(latest.phase))return {ok:false,error:latest?.error||latest?.stopReason||'handoff-could-not-start',handoff:latest};
   return {ok:true,existing:true,immediate:false,handoff:latest};
  }
  if(original&&!manualReplacement&&!reviewedManualFocusStop&&!safeManualPreNavigationTakeover(original,id,conv)&&!closedStoppedReviewed&&
   !cs3SameTabPreAuthorizationRejectionRecoveryProof(original,id,conv)&&
   !(['failed','stopped'].includes(original.phase)&&
   !original.openingAt&&!original.openedAt&&!original.targetTabId&&
   !original.sendingAt&&!original.sentAt&&!original.draftReadyAt)){
   return {ok:false,error:'existing-handoff-needs-review',phase:original.phase,
    backupAvailable:typeof original.prompt==='string'&&!!original.prompt};
  }
  // Unlike automatic continuation, HANDOFF needs no reply-recognition proof.
  // But its SOURCE identity, unfinished generation, and user-owned draft are
  // independently checked before preparing and again just before navigation.
  let safety,snapshot,sourceCapture;
  try{
   safety=(await cs3ExecuteBoundPageScript({target:{tabId:id},func:handoffRestartComposerProbe,
    args:[{allowTextDraft,expectedDraft:manualDraft}]}))?.[0]?.result;
   if(!safety?.ok)return {ok:false,error:safety?.reason||'source-composer-not-safe'};
   sourceCapture=await cs3CaptureSourceSnapshot(id,conv,manualHandoffSnapshot);
   if(!sourceCapture.ok)return {ok:false,error:sourceCapture.error};
   snapshot=sourceCapture.snapshot;
  }catch(e){return {ok:false,error:'unable-to-verify-source-DOM: '+String(e)}}
  if(!snapshot?.ok||snapshot.conversation!==conv||!snapshot.turns?.length)
   return {ok:false,error:'no-verifiable-visible-conversation-context'};
  if(await currentConversation(id)!==conv)return {ok:false,error:'source-conversation-changed'};
  const prepared=await serialized(async()=>{
   const all=await read(SKEY,{}),ledgers=await read(CKEY,{}),items=await read(HKEY,{}),key=String(id);
   if(await currentConversation(id)!==conv)return {ok:false,error:'source-conversation-changed'};
   const previous=items[conv];
   const closedStoppedStillReviewed=closedStoppedReviewed&&
    cs3ClosedStoppedBeforeSendReview(previous,id,conv)&&
    previous.transferId===original.transferId&&previous.preparedAt===original.preparedAt&&
    previous.prompt===original.prompt&&previous.sourceTabId===original.sourceTabId&&
    previous.stoppedAt===original.stoppedAt&&previous.openingAt===original.openingAt&&
    !(await chrome.tabs.get(previous.sourceTabId).catch(()=>null));
   if(closedStoppedReviewed&&!closedStoppedStillReviewed)
    return {ok:false,error:'source-tab-status-changed'};
   // Recheck under the serialized storage lane: a send witness can arrive
   // while the async DOM preflight is in progress.
   if(previous&&cs3HandoffHasSendWitness(previous))
    return {ok:false,error:'handoff-may-have-been-sent'};
   if(previous&&!boundSource(previous,id,conv)&&!safeManualPreNavigationTakeover(previous,id,conv)&&!closedStoppedStillReviewed)
    return {ok:false,error:'handoff-owned-by-another-tab'};
   if(previous&&!await replaceUnboundManual(previous)&&
    !cs3ReviewedManualFocusStopBeforeNavigation(previous,id,conv)&&
    !cs3RestartableStoppedManualBeforeNavigation(previous,id,conv)&&
    !cs3StoppedManualUnnavigatedSourceRecoveryProof(previous,id,conv)&&
    !safeManualPreNavigationTakeover(previous,id,conv)&&!closedStoppedStillReviewed&&
    !cs3SameTabPreAuthorizationRejectionRecoveryProof(previous,id,conv)&&
    !(['failed','stopped'].includes(previous.phase)&&
     !previous.openingAt&&!previous.openedAt&&!previous.targetTabId&&
     !previous.sendingAt&&!previous.sentAt&&!previous.draftReadyAt))
    return {ok:false,error:'existing-handoff-needs-review'};
   const other=items[key];
   if(other&&other.conversation!==conv&&
      !['failed','stopped','submitted'].includes(other.phase))
    return {ok:false,error:'another-handoff-active-in-this-tab'};
   initializeLedger(ledgers,all,conv);
   const prior=all[key]||await freshTab(),ledger=ledgers[conv];
   const previousReply=typeof ledger?.lastDone==='string'?ledger.lastDone.split('|').slice(3).join('|'):'';
   const generated=await cs3V2HandoffBriefWithBase({title:snapshot.title,conversation:conv,turns:snapshot.turns,fullTurns:snapshot.archiveTurns,
    previousReply,trigger:'User clicked HANDOFF NOW — manual rescue, no verified platform length limit'});
   const prompt=generated.prompt;
   // The text-only unsent draft is transferred only after explicit confirmation.
   const finalPrompt=draftNote?cs3HandoffAttachFile(
    cs3HandoffRemoveFileSuffix(prompt,generated.handoffPromptFile)+draftNote,
    generated.handoffPromptFile):prompt;
   if(finalPrompt.length<50||finalPrompt.length>18000)return {ok:false,error:'invalid-handoff-context'};
   const capacity=await handoffCapacityForNewText(finalPrompt);
   if(!capacity.ok)return capacity;
   const now=Date.now(),transferId=newTransferId();
   const h={conversation:conv,sourceTabId:id,transferId,prompt:finalPrompt,
    editorBasePrompt:draftNote?generated.base+draftNote:generated.base,
    handoffPromptFile:generated.handoffPromptFile,
    handoffEvidenceFile:generated.handoffEvidenceFile,handoffEvidenceFiles:generated.handoffEvidenceFiles,integrity:generated.integrity,
    // Work-specific task evidence captured before the 30s countdown can
    // disappear from a virtualized DOM; preserve positive source proof.
    sourceMode:['chat','work'].includes(safety.sourceMode)?safety.sourceMode:null,
    sourceSnapshotBinding:cs3SnapshotBinding(sourceCapture,transferId),
    sourceDraftFingerprint:draftFingerprint,sourceDraftLength:manualDraft.length,
    preparedAt:now,source:'manual-user-request',manualConsentVersion:1,
    sourceTitle:String(snapshot.title||'').slice(0,220),
    manualConfirmedAt:now,
    // A fresh HANDOFF NOW click can authorize replacement of an OLD, visibly
    // generated, unsent same-source Conversation Relay draft even when the previous
    // transfer metadata is missing. The target still verifies exact source,
    // no native attachments, current session and a durable displaced-text backup.
    ...(approvedPriorDraftReplacement&&(!previous||
       (['failed','stopped'].includes(previous.phase)&&!cs3HandoffHasSendWitness(previous)))?
       {priorDraftReplacementConsentVersion:1}:{}),
    contextMethod:snapshot.contextMethod,
    visibleTurnCount:snapshot.extractedCount,mayBeIncomplete:true,
    // v2.4.57: carry Auto Continue only if it is ON (not paused) in the source tab right now.
    resumeAutoContinue:prior.enabled===true&&prior.paused!==true,
    priorPending:prior.pending?.claimedAt?prior.pending:null,
    ...(previous?{previousPromptBackup:previous.prompt||'***',manuallyRestartedPreNavigationAt:now,
     previousSourceTabId:previous.sourceTabId,previousTransferId:previous.transferId,explicitSourceTakeover:previous.sourceTabId!==id}:{}),
    ...cs3NewHandoffOpenCountdown(now)};
   // Prepare the reviewed archive before changing the session binding.
   // Commit it together with HKEY, so a failed HKEY write cannot leave a
   // reviewed history entry for a transfer that was never durably prepared.
   const reviewedHistory=previous?boundedReviewedArchive(await read(HREVIEW_ARCHIVE,{}),conv,
    {record:cs3CompactReviewedHandoffRecord(previous),reviewedAt:now,decision:'explicit-manual-restart-before-navigation'}):null;
   if(!(await cs3RevalidateSnapshot(id,sourceCapture)).ok)
    return {ok:false,error:'source-snapshot-stale-before-save'};
   if(closedStoppedStillReviewed&&await chrome.tabs.get(previous.sourceTabId).catch(()=>null))
    return {ok:false,error:'source-tab-status-changed'};
   const sessionCommit=await cs3BindHandoffForDurableCommit(h,key);
   if(!sessionCommit.ok)return {ok:false,error:sessionCommit.error};
   if(previous)for(const [alias,row] of Object.entries(items))if(row?.conversation===conv)delete items[alias];
   items[conv]=h;items[key]=h;
   ledger.handoff={conversation:conv,preparedAt:now,source:'manual-user-request'};
   // Keep the source monitor unchanged until a verified HANDOFF Send.
   all[key]={...prior,pending:null};
   try{
    await chrome.storage.local.set({[HKEY]:items,[SKEY]:all,[CKEY]:ledgers,
     ...(reviewedHistory?{[HREVIEW_ARCHIVE]:reviewedHistory}:{}),
     ...(draftNote?{'cs3:lastHandoffCopy':{prompt:finalPrompt,conversation:conv,savedAt:now}}:{})});
   }catch(_e){
    await cs3RestoreUncommittedHandoffSession(key,h,sessionCommit.previousBinding);
    return {ok:false,error:'handoff-storage-write-failed: no navigation or Send initiated'};
   }
   return {ok:true,prepared:true,handoff:h,visibleTurnCount:snapshot.extractedCount};
  });
  if(!prepared.ok)return prepared;
  // HANDOFF NOW is an explicit request to START the standard two-stage
  // workflow: a full 30-second source countdown, followed by 15 seconds to
  // review the draft on the target. It is NOT the CONTINUE NOW skip action.
  scheduleHandoff(prepared.handoff);
  await installHandoffAgent(id);
  const latest=await lookupHandoff(id);
  if(!latest||['failed','stopped'].includes(latest.phase))
   return {ok:false,error:latest?.error||latest?.stopReason||'handoff-could-not-start',handoff:latest,
    backupAvailable:true};
  return {...prepared,immediate:false,handoff:latest};
 }
 // A stalled generic ChatGPT error is NOT a verified length limit.
 // Prepare only a source-bound, local preview/backup. Do not create HKEY,
 // authorize navigation, schedule a transfer or claim that Send is possible.
 if(msg.type==='CS3_HANDOFF_REVIEW_BACKUP'){
  if(msg.source!=='stalled-continuation-review'||
     !cs3V2ValidConversation(msg.conversation)||
     msg.prompt!=='CS3_V2_WORKER_CAPTURE:'+msg.conversation)
   return {ok:false,error:'review-backup-request-invalid'};
  const conv=msg.conversation;
  if(await currentConversation(id)!==conv)return {ok:false,error:'source-conversation-changed'};
  const sourceChoice=await automaticHandoffSourceDecision(id,conv);
  if(!sourceChoice.ok)return {ok:false,error:'automatic-source-not-selected'};
  const state=(await read(SKEY,{}))[String(id)];
  if(!state?.enabled||state.paused)return {ok:false,error:'review-backup-tab-not-enabled'};
  const existing=(await read(HKEY,{}))[conv];
  if(existing&&!['failed','stopped','submitted'].includes(existing.phase))
   return {ok:false,error:'active-handoff-exists'};
  const saved=(await read('cs3:lastHandoffCopy',null));
  if(saved?.conversation===conv&&saved?.reviewOnly===true&&saved?.origin==='stalled-continuation-review'&&
     typeof saved.prompt==='string'&&saved.prompt.length>=100)
   return {ok:true,prepared:true,reviewOnly:true,existing:true};
  const capture=await cs3CaptureSourceSnapshot(id,conv,manualHandoffSnapshot);
  const shot=capture.snapshot;
  if(!capture.ok||!shot?.ok||shot.conversation!==conv||!Array.isArray(shot.turns)||!shot.turns.length)
   return {ok:false,error:'review-backup-source-unavailable'};
  const generated=await cs3V2HandoffBriefWithBase({title:shot.title,conversation:conv,
   turns:shot.turns,fullTurns:shot.archiveTurns,
   previousReply:typeof state.lastDone==='string'?state.lastDone.split('|').slice(3).join('|'):'',
   trigger:'ChatGPT did not answer the last continuation and showed an error; review backup only; NOT a verified conversation length limit'});
  if(typeof generated.prompt!=='string'||generated.prompt.length<100||generated.prompt.length>18000)
   return {ok:false,error:'invalid-review-backup'};
  if(!(await cs3RevalidateSnapshot(id,capture)).ok)return {ok:false,error:'review-source-changed'};
  return serialized(async()=>{
   if(await currentConversation(id)!==conv||!(await automaticHandoffSourceDecision(id,conv)).ok)
    return {ok:false,error:'review-source-changed-before-save'};
   const latest=(await read(SKEY,{}))[String(id)];
   if(!latest?.enabled||latest.paused)return {ok:false,error:'review-backup-tab-not-enabled'};
   const current=(await read(HKEY,{}))[conv];
   if(current&&!['failed','stopped','submitted'].includes(current.phase))
    return {ok:false,error:'active-handoff-exists'};
   // This backup is text-only. Native attachments are generated afresh by
   // the existing explicit HANDOFF NOW path, never from this review record.
   await write('cs3:lastHandoffCopy',{conversation:conv,prompt:generated.prompt,
    savedAt:Date.now(),reviewOnly:true,origin:'stalled-continuation-review'});
   return {ok:true,prepared:true,reviewOnly:true};
  });
 }
 if(msg.type==='CS3_HANDOFF_PREPARE'){
  if(typeof msg.conversation!=='string'||!cs3V2ValidConversation(msg.conversation)||
     msg.prompt!=='CS3_V2_WORKER_CAPTURE:'+msg.conversation)
    return {ok:false,error:'v2-worker-capture-required-refresh-page'};
  // A model-written phrase (including 'HANDOFF required') or a purported
  // terminal assistant answer is NOT proof of a ChatGPT platform limit.
  // Only the actual platform control can prepare an automatic HANDOFF.
  // Explicit HANDOFF NOW is handled separately by CS3_HANDOFF_MANUAL_START.
  // Defense in depth: this source was once accepted by v2.2.55/56.
  // A generic error is still NOT a length-limit proof. The terminal-error
  // source below has its own stricter live-CTA + unanswered-turn policy.
  if(!cs3IsAutomaticHandoffSource(msg.source))
   return {ok:false,error:'manual-review-required-unverified-trigger'};
  if(msg.source===CS3_TERMINAL_ERROR_HANDOFF_SOURCE&&
     (!Number.isFinite(msg.unansweredSince)||Date.now()-msg.unansweredSince<15000||
      Date.now()-msg.unansweredSince>60*60*1000))
   return {ok:false,error:'terminal-error-unanswered-period-not-verified'};
  if((await currentConversation(id))!==msg.conversation)return {ok:false,error:'conversation-url-mismatch'};
  const initialChoice=await automaticHandoffSourceDecision(id,msg.conversation);
  if(!initialChoice.ok)return {ok:false,error:'automatic-source-not-selected',selection:initialChoice};
  const autoCapture=await cs3CaptureSourceSnapshot(id,msg.conversation,platformLimitSnapshot,[msg.source],true);
  const proof=autoCapture.snapshot;
  if(!autoCapture.ok||!proof?.verified||proof.source!==msg.source||proof.conversation!==msg.conversation)
   return {ok:false,error:'automatic-handoff-source-proof-not-verified'};
  // An earlier tab may have been closed before navigation. Reclaim only a
  // proven unstarted orphan; never bypass a live/failed/submitted transfer.
  if(cs3IsAutomaticHandoffSource(msg.source))await reclaimClosedTabBeforeNavigation(id,msg.conversation);
  // Atomic against competing observation/claim requests in this worker.
  const result=await serialized(async()=>{
   const all=await read(SKEY,{}),ledgers=await read(CKEY,{}),items=await read(HKEY,{});
   const key=String(id),local=all[key];
   if(!local?.enabled||local.paused)return {ok:false,error:'not-enabled'};
   if(await currentConversation(id)!==msg.conversation)return {ok:false,error:'source-conversation-changed-during-prepare'};
   const sourceChoice=await automaticHandoffSourceDecision(id,msg.conversation);
   if(!sourceChoice.ok)return {ok:false,error:'automatic-source-not-selected',selection:sourceChoice};
   initializeLedger(ledgers,all,msg.conversation);
   const ledger=ledgers[msg.conversation];
   if(msg.source===CS3_TERMINAL_ERROR_HANDOFF_SOURCE){
    const latest=proof.archiveTurns?.at(-1);
    const wanted=String(local.settings?.phrase||'').trim();
    // No pending send, active generation, user draft or unverified source.
    // The snapshot above independently found the native red terminal strip,
    // an enabled Start new chat button and no Retry in that same strip.
    if(!latest||latest.role!=='User'||latest.text.trim()!==wanted||!wanted||
       !Number.isInteger(local.count)||local.count<1||
       typeof local.lastDone!=='string'||!local.lastDone.startsWith(msg.conversation+'||')||
       local.pending||local.sendSafetyBlock)
     return {ok:false,error:'terminal-error-not-bound-to-latest-continuation'};
    let composerSafety=null;
    try{composerSafety=(await cs3ExecuteBoundPageScript({target:{tabId:id},
      func:handoffRestartComposerProbe}))?.[0]?.result||null}
    catch(_e){return {ok:false,error:'terminal-error-source-composer-unverified'}}
    if(!composerSafety?.ok||composerSafety.draftPresent||
       (await currentConversation(id))!==msg.conversation)
     return {ok:false,error:'terminal-error-source-not-safe'};
   }
   if(ledger.terminalHandoffDismissedAt && msg.source!=='manual-user-request')return {ok:false,error:'handoff-dismissed-by-user'};
   if(msg.source==='configured-continuation-limit')return {ok:false,error:'configured-maximum-stops-automation'};
   if(msg.source!=='manual-user-request'&&scopedMaximumReached(local,ledger,msg.conversation))return {ok:false,error:'maximum-reached'};
   const canonical=items[msg.conversation];
   if(canonical&&!boundSource(canonical,id,msg.conversation))return {ok:false,error:'handoff-owned-by-another-tab'};
   const aliased=items[key];
   if(aliased&&aliased.conversation!==msg.conversation&&aliased.sourceTabId===id&&
      !['failed','stopped','submitted'].includes(aliased.phase))return {ok:false,error:'another-handoff-active-in-this-tab'};
   const old=canonical||aliased;
   const existing=old?.conversation===msg.conversation?old:null;
   // A *different* current assistant instruction is a fresh HANDOFF trigger.
   // Reusing a previous conversation's expired wait-open timer can navigate
   // immediately. Identical repeated polls must NOT restart the countdown.
   const freshAssistantRequest=msg.source==='assistant-handoff-request' &&
    typeof msg.requestKey==='string'&&msg.requestKey.length>=8&&msg.requestKey.length<=160 &&
    existing?.phase==='wait-open' && existing.requestKey!==msg.requestKey;
   const preparedAt=(!existing||freshAssistantRequest)?Date.now():existing.preparedAt;
   // Never accept page-composed context as a transfer prompt. Source proof
   // above is document-bound, and revalidated again before persisting.
   const generated=(!existing||freshAssistantRequest)?
    await cs3V2HandoffBriefWithBase({title:proof.title,conversation:msg.conversation,turns:proof.turns||[],fullTurns:proof.archiveTurns,
     previousReply:typeof ledger.lastDone==='string'?ledger.lastDone.split('|').slice(3).join('|'):'',
     trigger:msg.source===CS3_TERMINAL_ERROR_HANDOFF_SOURCE?'Repeated terminal ChatGPT delivery error: native Start new chat control, no Retry, last Continue unanswered':'Verified ChatGPT conversation-length limit'}):null;
   const preparedPrompt=generated?generated.prompt:existing.prompt;
   const newId=newTransferId();
   const handoff=(!existing||freshAssistantRequest)?{
    conversation:msg.conversation,sourceTabId:id,transferId:newId,prompt:preparedPrompt,preparedAt,
    editorBasePrompt:generated.base,
    handoffPromptFile:generated.handoffPromptFile,
    handoffEvidenceFile:generated.handoffEvidenceFile,handoffEvidenceFiles:generated.handoffEvidenceFiles,integrity:generated.integrity,
    sourceSnapshotBinding:cs3SnapshotBinding(autoCapture,newId),
    sourceTitle:String(proof.title||'').slice(0,220),
    source:msg.source,requestKey:msg.source==='assistant-handoff-request'?msg.requestKey:null,
    // Never re-arm a legacy terminal-error transfer merely because this
    // version now supports a newly verified terminal recovery.
    ...(msg.source===CS3_TERMINAL_ERROR_HANDOFF_SOURCE?
     {terminalRecoveryVersion:1,terminalUnansweredSince:msg.unansweredSince}:{}),
    ...cs3NewHandoffOpenCountdown(preparedAt),
    selectionAtPrepare:sourceChoice}:existing;
   // A changed, pre-navigation HANDOFF request creates a *new* backup just
   // like a first request. Never bypass the storage headroom check because an
   // earlier request already occupies the source tab. The source type must
   // still pass cs3IsAutomaticHandoffSource above; this is not new authority.
   const createsNewTransfer=!existing||freshAssistantRequest;
   if(createsNewTransfer){
    const capacity=await handoffCapacityForNewText(handoff.prompt);
    if(!capacity.ok)return capacity;
   }
   // Source identity is rechecked before making ANY new session binding. A
   // stale snapshot must not displace the previous, still-valid transfer ID.
   if(!(await cs3RevalidateSnapshot(id,autoCapture)).ok)
    return {ok:false,error:'source-snapshot-stale-before-save'};
   // Preserve the session identity before replacing it. If the durable HKEY
   // write fails, a fresh, uncommitted ID must not displace the old transfer.
   let sessionCommit=null;
   if(createsNewTransfer){
    sessionCommit=await cs3BindHandoffForDurableCommit(handoff,key);
    if(!sessionCommit.ok)return {ok:false,error:sessionCommit.error};
   }
   items[msg.conversation]=handoff;items[key]=handoff;
   ledger.handoff={conversation:msg.conversation,preparedAt:handoff.preparedAt,source:handoff.source,requestKey:handoff.requestKey||null};
   // Cancel only unclicked work. A claimed send still becomes blocked by the
   // durable ledger fence, without assuming whether ChatGPT accepted it.
   all[key]={...local,pending:null};
   try{await chrome.storage.local.set({[SKEY]:all,[CKEY]:ledgers,[HKEY]:items});}
   catch(_e){
    if(createsNewTransfer)
     await cs3RestoreUncommittedHandoffSession(key,handoff,sessionCommit.previousBinding);
    return {ok:false,error:'handoff-storage-write-failed: no navigation or Send initiated'};
   }
   return {ok:true,prepared:true,existing:old?.conversation===msg.conversation};
  });
  if(result?.prepared){const h=(await read(HKEY,{}))[msg.conversation];if(h){const ready=await normalizeHandoff(h);scheduleHandoff(ready);await installHandoffAgent(id)}}
  if(result?.error==='handoff-owned-by-another-tab')return {...result,blocker:await handoffBlockerSummary(id,msg.conversation)};
  return result;
 }
 // An old FAILED transfer is a durable fence, not a new automatic trigger.
 // Explicit Restart is permitted only after fresh source-page verification.
 // This is especially important after Chrome restores the conversation in a
 // different tab, when the old sourceTabId and targetTabId are no longer valid.
 if(msg.type==='CS3_HANDOFF_AUTHORIZE'){
  const conv=msg.conversation;
  if(typeof conv!=='string'||typeof msg.transferId!=='string'||typeof msg.prompt!=='string'||
     !['drafting','sending'].includes(msg.phase))return {ok:false,error:'handoff-authorization-invalid'};
  // A Send authorization is a *one-use durable claim*, never a read-only
  // status query. Multiple page agents, worker ticks and extension restarts
  // must not obtain more than one permission to press Send for one transfer.
  return (msg.phase==='sending'?serializedObservation:serialized)(async()=>{
   const items=await read(HKEY,{}),h=items[conv];
   const tab=await chrome.tabs.get(id).catch(()=>null);
   if(!h||h.conversation!==conv||h.sourceTabId!==id||h.targetTabId!==id||
      !h.transferId||h.transferId!==msg.transferId||h.phase!==msg.phase||
      h.prompt!==msg.prompt)return {ok:false,error:'handoff-tab-or-transfer-mismatch'};
   if(msg.phase==='sending'&&h.sendAuthorizedAt)
    return {ok:false,error:'handoff-send-already-authorized'};
   if(!await verifiedTransferSession(h))return {ok:false,error:'handoff-session-binding-mismatch'};
   if(!await handoffHasConsent(h))return {ok:false,error:'auto-continue-inactive'};
   if(!tab)return {ok:false,error:'handoff-target-tab-unavailable'};
   if(!isFreshChatUrl(tab.url))return {ok:false,error:'waiting-for-fresh-chat-navigation',retryable:true};
   if(msg.phase==='sending'){
    // Persist before answering the page. If Chrome terminates the worker or
    // the response is lost, a retry must fail closed: delivery is uncertain.
    const next={...h,sendAuthorizedAt:Date.now(),sendAuthorizationTabId:id};
    cs3SyncHandoffAliases(items,conv,next);
    await write(HKEY,items);
   }
   return {ok:true};
  });
 }
 if(msg.type==='CS3_HANDOFF_RESUME_ORIGINAL'){
  if(!isPrivacyPopup(sender))return {ok:false,error:'extension-popup-only'};
  return resumeOriginalAfterUnverifiedHandoff(id,{...msg,sender});
 }
 if(msg.type==='CS3_HANDOFF_BLOCKER_GET')return await blockedHandoffReview(id);
 if(msg.type==='CS3_HANDOFF_FOCUS_PREVIOUS'){
  // Explicit user action only. Re-validate the current source and previous
  // tab before focusing. Never create a new chat or repeat Send here.
  const conv=await currentConversation(id);
  if(!conv)return {ok:false,error:'open-original-conversation'};
  const before=(await read(HKEY,{}))[conv];
  const blocker=await handoffBlockerSummary(id,conv);
  if(!before||before.phase!=='submitted'||!blocker?.canOpenPreviousTab||
     before.sourceTabId!==before.targetTabId)return {ok:false,error:'previous-handoff-tab-not-available'};
  const previous=await chrome.tabs.get(before.sourceTabId).catch(()=>null);
  if(!previous||previous.id===id)return {ok:false,error:'previous-handoff-tab-not-available'};
  let safe=false;
  try{safe=new URL(previous.url).origin==='https://chatgpt.com'&&conversationFromUrl(previous.url)!==conv}catch(_e){}
  if(!safe)return {ok:false,error:'previous-handoff-tab-no-longer-on-chatgpt'};
  await chrome.tabs.update(previous.id,{active:true});
  if(Number.isInteger(previous.windowId))await chrome.windows.update(previous.windowId,{focused:true}).catch(()=>{});
  return {ok:true,focusedTabId:previous.id};
 }
 if(msg.type==='CS3_HANDOFF_RECOVER_STOPPED'){
  // This is a NEW manual authorization after an explicit STOP. Never accept
  // it from a content/background message without a real popup click.
  if(!isPrivacyPopup(sender)||msg.userApproved!==true)return {ok:false,error:'explicit-popup-approval-required'};
  const conv=await currentConversation(id);
  if(!conv)return {ok:false,error:'open-original-conversation'};
  if(typeof msg.reviewToken!=='string'||!msg.reviewToken)return {ok:false,error:'review-identity-required'};
  return await reclaimClosedTabBeforeNavigation(id,conv,{manual:true,reviewToken:msg.reviewToken});
 }
 if(msg.type==='CS3_HANDOFF_RECOVER_FAILED_CLOSED'){
  if(!isPrivacyPopup(sender)||msg.userApproved!==true)return {ok:false,error:'explicit-popup-approval-required'};
  if(typeof msg.reviewToken!=='string'||!msg.reviewToken)return {ok:false,error:'review-identity-required'};
  const outcome=await cs3RestartClosedDraftFailure(id,msg);
  try{
   const key='cs3:handoff-restart-audit-v1';
   const existing=(await chrome.storage.local.get(key))[key]||[];
   const conversation=await currentConversation(id);
   await chrome.storage.local.set({[key]:[...existing.slice(-7),{at:Date.now(),tabId:id,conversation,
    ok:outcome?.ok===true,reason:outcome?.error||null,
    phase:outcome?.handoff?.phase||null,source:outcome?.handoff?.source||null} ]});
  }catch(_e){} // diagnostic only
  return outcome;
 }
 if(msg.type==='CS3_HANDOFF_BLOCKER_BACKUP'){
  const conv=await currentConversation(id),h=conv?(await read(HKEY,{}))[conv]:null;
  const blocker=conv?await handoffBlockerSummary(id,conv):null;
  if(!blocker||blocker.sourceStatus!=='closed'||handoffReviewToken(h)!==msg.reviewToken||
     typeof h.prompt!=='string')return {ok:false,error:'backup-unavailable-or-ownership-changed'};
  return {ok:true,prompt:h.prompt,conversation:conv,preparedAt:h.preparedAt};
 }
 if(msg.type==='CS3_HANDOFF_RESOLVE_REVIEWED')return await resolveReviewedSubmittedHandoff(id,msg);
 if(msg.type==='CS3_HANDOFF_ARCHIVE_STALE_FAILED'){
  if(!isPrivacyPopup(sender))return {ok:false,error:'extension-popup-only'};
  return await archiveStaleFailedHandoff(id,{...msg,sender});
 }
 if(msg.type==='CS3_HANDOFF_RESTART_FAILED'){
  // User-triggered diagnostic record: makes blocked Restart attempts visible
  // in DEBUG instead of relying on an ephemeral popup toast. Never record
  // source text, a HANDOFF prompt, draft, or conversation content.
  // v2.4.52: only a real popup click (userApproved) may force the restart past the proof predicates.
  const forced=isPrivacyPopup(sender)&&msg.force===true&&msg.userApproved===true;
  const result=await restartFailedHandoff(id,{allowStopped:true,force:forced});
  try{
   const key='cs3:handoff-restart-audit-v1';
   const old=(await chrome.storage.local.get(key))[key]||[];
   const conversation=await currentConversation(id);
   const entry={at:Date.now(),tabId:id,conversation,forced,
    ok:result?.ok===true,reason:result?.error||null,
    phase:result?.handoff?.phase||null,source:result?.handoff?.source||null};
   await chrome.storage.local.set({[key]:[...old.slice(-7),entry]});
  }catch(_e){} // telemetry is never an authorization gate
  return result;
 }
 if(msg.type==='CS3_HANDOFF_RECOVER')return await recoverTerminalHandoff(id);
 if(msg.type==='CS3_HANDOFF_REFRESH_CONTEXT'){
  const conv=await currentConversation(id);
  if(!conv)return {ok:false,error:'not-conversation'};
  const before=(await read(HKEY,{}))[conv];
  if(before?.source!=='verified-platform-limit-alert'||!boundSource(before,id,conv))return {ok:false,error:'only-source-tab-can-refresh-context'};
  let snapshot;
  try{snapshot=(await cs3ExecuteBoundPageScript({target:{tabId:id},func:platformLimitSnapshot}))?.[0]?.result}
  catch(e){return {ok:false,error:'context-snapshot-unavailable: '+String(e)}}
  if(!snapshot?.verified||snapshot.conversation!==conv||(await currentConversation(id))!==conv)return {ok:false,error:'visible-source-conversation-limit-required'};
  return serialized(async()=>{
   const items=await read(HKEY,{}),ledgers=await read(CKEY,{}),current=items[conv];
   if(!current||!boundSource(current,id,conv)||await currentConversation(id)!==conv||current.source!=='verified-platform-limit-alert'||!['wait-open','paused','review','ready'].includes(current.phase))return {ok:false,error:'handoff-already-transferring'};
   const generated=await recoveredContextPayload(conv,snapshot,ledgers[conv]||{});
   const capacity=await handoffCapacityForNewText(generated.prompt);
   if(!capacity.ok)return capacity;
   const updated={...current,prompt:generated.prompt,editorBasePrompt:generated.base,
    handoffPromptFile:generated.handoffPromptFile,handoffEvidenceFile:generated.handoffEvidenceFile,
    handoffEvidenceFiles:generated.handoffEvidenceFiles,integrity:generated.integrity,
    contextUpdatedAt:Date.now(),contextMethod:'visible-dom-chronological'};
   items[conv]=updated;
   // Keep per-tab aliases in sync. The owner may be a restored Chrome tab.
   for(const key of Object.keys(items))if(items[key]?.conversation===conv)items[key]=updated;
   await write(HKEY,items);
   return {ok:true,handoff:updated,turns:snapshot.turns.length};
  });
 }
 if(msg.type==='CS3_HANDOFF_STATUS'||msg.type==='CS3_HANDOFF_TICK'||msg.type==='CS3_HANDOFF_GET'){
  // Badge/status polling may wake an old stopped pre-navigation transfer
  // after an extension update. Only this narrow safe class is auto-retried;
  // the retry is throttled and recreates a NEW transfer from live page proof.
  if(msg.type==='CS3_HANDOFF_STATUS'){
   const earlier=await lookupHandoff(id);
   if(safeAutomaticFocusStoppedHandoff(earlier)){
    const local=await tabState(id);
    await maybeAutoRestartFailedHandoff(id,local);
   }
  }
  const recovery=msg.type==='CS3_HANDOFF_GET'||msg.type==='CS3_HANDOFF_TICK'
   ?await recoverTerminalHandoff(id):null;
  let h=await lookupHandoff(id);
  if(h){h=await normalizeHandoff(h);if(!(await stopInactiveAutomaticHandoff(h))){scheduleHandoff(h);if(msg.type==='CS3_HANDOFF_GET'&&h.phase!=='submitted'&&h.phase!=='stopped')await installHandoffAgent(id);}}
  if(h?.phase==='wait-foreground'&&
     ['CS3_HANDOFF_STATUS','CS3_HANDOFF_TICK'].includes(msg.type)){
   // Both the page badge and handoff-agent can wake recovery even if Chrome
   // did not fire a focus change after its extension popup closed. Throttled
   // to avoid repeatedly inspecting the DOM in a background tab.
   await maybeResumeWaitingHandoffOnTick(h);
  }else if(msg.type==='CS3_HANDOFF_TICK'&&h){
   // Updating a countdown display cannot justify a full worker advancement
   // before its absolute deadline. A stable timer and the 30s Chrome alarm
   // handle due transitions; page ticks remain a fallback if timers sleep.
   const due=Number.isFinite(h.dueAt)?h.dueAt:Infinity;
   const gate=h.phase==='wait-open'&&!h.skipOpenDelay?
    Math.max(due,Number.isFinite(h.openNotBefore)?h.openNotBefore:Infinity):due;
   if(h.phase==='drafting'||
      (['wait-open','wait-send'].includes(h.phase)&&Date.now()>=gate))
    await advanceHandoff(h.conversation);
  }
  h=await lookupHandoff(id);
  // Phase-specific UI: 30s controls belong to the source; 15s to the target.
  const tabRole=h?(h.targetTabId===id?'target':h.sourceTabId===id?'source':'other'):'other';
  const blocker=!h?await handoffBlockerSummary(id,await currentConversation(id)):null;
  let automaticSourceDecision=null,platformLimitVerified=false;
  if(msg.type==='CS3_HANDOFF_GET'&&!h&&!blocker){
   automaticSourceDecision=recovery?.selection||await automaticHandoffSourceDecision(id,await currentConversation(id));
   if(!automaticSourceDecision.ok&&automaticSourceDecision.duplicateCount>1){
    try{const check=(await cs3ExecuteBoundPageScript({target:{tabId:id},func:platformLimitSnapshot}))?.[0]?.result;
     platformLimitVerified=check?.verified===true&&check.conversation===await currentConversation(id);
    }catch(_e){}
   }
  }
  // Polling UI never receives file bytes (or legacy prompt text).
  // Only the one-use WRITE/SEND channel may transport a frozen attachment.
  let visibleHandoff=h||null;
  if(h?.handoffPromptFile||h?.handoffEvidenceFile||h?.handoffEvidenceFiles?.length){
   const publicFile=file=>{if(!file)return null;const {base64:_encoded,text:_legacyText,...summary}=file;return summary};
   visibleHandoff={...h,handoffPromptFile:publicFile(h.handoffPromptFile),
    handoffEvidenceFile:publicFile(h.handoffEvidenceFile),
    handoffEvidenceFiles:h.handoffEvidenceFiles?.map(publicFile)||null};
  }
  return {ok:true,handoff:visibleHandoff,tabRole,blocker,automaticSourceDecision,platformLimitVerified};
 }
 if(['CS3_HANDOFF_PAUSE','CS3_HANDOFF_RESUME','CS3_HANDOFF_NOW','CS3_HANDOFF_STOP'].includes(msg.type)){
  const h=await lookupHandoff(id);if(!h)return {ok:false,error:'no-handoff'};
  // A target of null or undefined is not yet set (a deferred HANDOFF clears it).
  if(h.sourceTabId!==id||h.targetTabId!=null&&h.targetTabId!==id)return {ok:false,error:'handoff-owned-by-another-tab'};
  // A keyboard shortcut (13-shortcuts.js) names the transfer it looked up.
  if(typeof relayInternalSender==='function'&&relayInternalSender(sender)&&Object.hasOwn(msg,'expectedConversation')&&
     (h.conversation!==msg.expectedConversation||(msg.expectedTransfer!=null&&h.transferId!==msg.expectedTransfer)))
   return {ok:false,error:'handoff-changed'};
  const action=msg.type.slice('CS3_HANDOFF_'.length);
  const changed=await controlHandoff(h.conversation,action);
  if(changed?.ok && action==='NOW')await advanceHandoff(h.conversation,{recheckOnInFlight:true});
  return {...changed,handoff:await lookupHandoff(id)};
 }
 if(msg.type==='CS3_HANDOFF_CLEAR'){
  if(!isPrivacyPopup(sender))return {ok:false,error:'extension-popup-only'};
  // Cancel must clear BOTH the review card and the durable send fence. Before
  // this fix dismissing HANDOFF removed its UI but permanently blocked sends.
  const conv=await currentConversation(id);
  return serialized(async()=>{
   const items=await read(HKEY,{}),ledgers=await read(CKEY,{});
   if(conv&&items[conv]&&!boundSource(items[conv],id,conv))return {ok:false,error:'handoff-owned-by-another-tab'};
   // CLEAR is only safe BEFORE the first possible send. A failed or stopped
   // Handoff may still have reserved a one-use send authorization; an absent
   // transcript or an uncertain result is NEVER proof that no click happened.
   // Keep the canonical workflow AND conversation fence intact in those cases.
   const workflow=conv?items[conv]:items[String(id)];
   const ledgerHandoff=conv?ledgers[conv]?.handoff:null;
   const sendMayHaveStarted=h=>!!h&&(
    ['sending','submitted'].includes(h.phase)||
    Number.isFinite(h.completedAt)||cs3HandoffHasSendAttemptWitness(h));
   if(sendMayHaveStarted(workflow)||sendMayHaveStarted(ledgerHandoff))
    return {ok:false,error:'handoff-send-already-attempted-or-uncertain; safety-record-preserved'};
   // A reused tab ID must not delete an unrelated conversation's alias.
   const tabAlias=items[String(id)];
   if(tabAlias&&conv&&tabAlias.conversation!==conv)
    return {ok:false,error:'handoff-alias-conversation-mismatch'};
   delete items[String(id)];
   if(conv){
    const terminalSource=cs3IsAutomaticHandoffSource(items[conv]?.source||ledgers[conv]?.handoff?.source);
    delete items[conv];
    for(const [key,record] of Object.entries(items))if(record?.conversation===conv)delete items[key];
    if(ledgers[conv]){
     ledgers[conv].handoff=null;
     // Only a dismissed PLATFORM-limit review suppresses rediscovery. A user
     // cancelling a manually prepared HANDOFF must not disable future detection.
     if(terminalSource)ledgers[conv].terminalHandoffDismissedAt=Date.now();
    }
   }
   await chrome.storage.local.set({[HKEY]:items,[CKEY]:ledgers});
   return {ok:true};
  });
 }
 // Read-only one-shot inspection: NO persistent content-script injection,
 // MutationObserver, timers or event listeners in disabled ChatGPT tabs.
}
