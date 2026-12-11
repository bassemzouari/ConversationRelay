'use strict';
// A workflow belongs to one physical Chrome tab and one original conversation.
// Never serve a conversation-global record to another tab showing the same URL.
async function lookupHandoff(id){
 const items=await read(HKEY,{}),tab=await chrome.tabs.get(id).catch(()=>null);
 if(!tab)return null;
 return lookupHandoffInTab(id,tab,items);
}
// The selection for a tab already read. A caller that must tell an unreadable
// tab from "no HANDOFF" (13-shortcuts.js) reads the tab itself.
async function lookupHandoffInTab(id,tab,items){
 const conv=conversationFromUrl(tab.url);
 if(conv){
  const direct=items[conv];
  return boundSource(direct,id,conv)?direct:null;
 }
 // After the authorized source tab navigates to a *fresh* composer it can
 // still see the workflow for its transfer. It must not see an unrelated one.
 if(!isFreshChatUrl(tab.url))return null;
 const candidates=Object.entries(items).filter(([key,h])=>key===h?.conversation&&
   h.sourceTabId===id&&h.targetTabId===id&&
   ['drafting','wait-send','paused','sending','failed'].includes(h.phase));
 // An old FAILED transfer may remain attached to this physical tab after a
 // fresh HANDOFF was prepared. Prefer ONE live, session-bound transfer over
 // any number of historical failures; never choose between TWO live claims.
 const live=candidates.filter(([,h])=>h.phase!=='failed');
 if(live.length===1)return live[0][1];
 if(live.length||candidates.length===0)return null;
 if(candidates.length===1)return candidates[0][1];
 // A physical tab can accumulate several FAILED conversation-keyed HANDOFFs.
 // Previously that made lookupHandoff return null, hiding the ONLY explicit
 // safe recovery UI while an unsent old draft remained visible on /.
 // Recover a DISPLAY candidate only from this tab's own newest, bounded,
 // durable pre-navigation journal. This does NOT authorize draft replacement,
 // navigation, Send, or session renewal. Each action still rechecks the live
 // editor fingerprint, the saved backup and the user's separate confirmation.
 const now=Date.now(),journal=await read(CS3_HANDOFF_SOURCE_DEBUG_KEY,[]);
 const recent=(Array.isArray(journal)?journal:[]).filter(row=>
  row?.sourceTabId===id&&row.navigationMode==='direct-same-tab'&&
  row.sourceKind==='manual-user-request'&&row.lastKnownPhase==='failed'&&
  cs3KnownHandoffDraftConflict(row.lastFailureCode)&&
  Number.isFinite(row.recordedAt)&&row.recordedAt<=now&&
  now-row.recordedAt<=6*3600000&&
  Number.isFinite(row.lastSeenAt)&&row.lastSeenAt<=now&&
  now-row.lastSeenAt<=6*3600000).sort((a,b)=>b.recordedAt-a.recordedAt);
 if(!recent.length||!recent[0].transferId||
    (recent[1]&&recent[1].recordedAt===recent[0].recordedAt))return null;
 const newest=recent[0];
 // Do not fall back to an older failure when a newer attempt has no journal
 // receipt yet. That could show the wrong saved context in a reused tab.
 const latestOpened=Math.max(...candidates.map(([,row])=>Number(row.openedAt)||0));
 const matching=candidates.filter(([conv,h])=>
  conv===newest.sourceConversation&&h.transferId===newest.transferId&&
  h.phase==='failed'&&h.source==='manual-user-request'&&
  h.manualConsentVersion===1&&cs3KnownHandoffDraftConflict(h.draftLastError)&&
  Number.isFinite(h.openedAt)&&h.openedAt===latestOpened&&h.openedAt<=now&&
  now-h.openedAt<=6*3600000&&
  !cs3HandoffHasSendWitness(h));
 return matching.length===1?matching[0][1]:null;
}
async function saveHandoff(h){return serialized(async()=>{
 const items=await read(HKEY,{});
 const existing=items[h.conversation];
 if(!existing||existing.transferId!==h.transferId||existing.sourceTabId!==h.sourceTabId||existing.preparedAt!==h.preparedAt)return null;
 // Synchronize old tab aliases; keep exactly one canonical record per conversation.
 cs3SyncHandoffAliases(items,h.conversation,h);
 await write(HKEY,items);return h;
});}
async function normalizeHandoff(h){
 if(!h)return null;
 if(['review','ready'].includes(h.phase)||(h.phase==='paused'&&!h.resumePhase)||!h.phase){
  const now=Date.now(),phase=h.phase==='paused'?'paused':'wait-open';
  h={...h,phase,waitStartedAt:now,openNotBefore:now+HANDOFF_OPEN_MS,
   dueAt:phase==='wait-open'?now+HANDOFF_OPEN_MS:null,
   resumePhase:phase==='paused'?'wait-open':null,remainingMs:HANDOFF_OPEN_MS};
  delete h.reviewUntil;
  await saveHandoff(h);
 }
 // Legacy records have no independently verified 30-second start. Do not
 // let an expired/missing dueAt navigate immediately after reconnection.
 if((h.phase==='wait-open'||(h.phase==='paused'&&h.resumePhase==='wait-open'))&&
    !h.skipOpenDelay && (!Number.isFinite(h.waitStartedAt)||!Number.isFinite(h.openNotBefore)||
     h.openNotBefore<h.waitStartedAt+HANDOFF_OPEN_MS ||
     (h.phase==='wait-open'&&(!Number.isFinite(h.dueAt)||h.dueAt<h.openNotBefore)))){
  const now=Date.now();
  h={...h,waitStartedAt:now,openNotBefore:now+HANDOFF_OPEN_MS,
   dueAt:h.phase==='wait-open'?now+HANDOFF_OPEN_MS:null,
   remainingMs:HANDOFF_OPEN_MS};
  await saveHandoff(h);
 }
 return h;
}
// Stable absolute deadline: status polls must NEVER cancel/restart the same
// countdown timer every 650 ms. A target may have a very long saved draft;
// repeated timer resets and overlapping due callbacks otherwise congest the
// single MV3 worker exactly when the 15-second Send is due.
function scheduleHandoff(h){
 if(!h?.conversation)return;
 const previous=handoffTimers.get(h.conversation);
 const active=['wait-open','wait-send'].includes(h.phase) && Number.isFinite(h.dueAt);
 const gate=active?(h.phase==='wait-open'&&!h.skipOpenDelay?
  Math.max(h.dueAt,Number.isFinite(h.openNotBefore)?h.openNotBefore:Infinity):h.dueAt):Infinity;
 // v2.4.16.53: keep optional background storage work out of the way of the Send gate.
 if(active&&h.phase==='wait-send'&&typeof cs3SetHandoffQuietWindow==='function')cs3SetHandoffQuietWindow(h.dueAt,h.transferId);
 if(active&&Number.isFinite(gate)&&previous&&
    previous.gate===gate&&previous.phase===h.phase&&previous.transferId===h.transferId)return;
 if(previous)clearTimeout(previous.timer);
 handoffTimers.delete(h.conversation);
 if(!active||!Number.isFinite(gate))return;
 const ms=Math.max(0,gate-Date.now());
 const entry={timer:null,gate,phase:h.phase,transferId:h.transferId};
 entry.timer=setTimeout(()=>{
  // A stale timer is never allowed to clear a newer transfer's timer.
  if(handoffTimers.get(h.conversation)!==entry)return;
  handoffTimers.delete(h.conversation);
  advanceHandoff(h.conversation).catch(e=>log('handoff timer',String(e)));
 },Math.min(ms,2147483000));
 handoffTimers.set(h.conversation,entry);
}
// Preserve an already-authorized, fully elapsed 30s HANDOFF gate when the
// Chrome extension popup temporarily steals focus. An invalid/legacy gate
// must be restarted for the full 30s rather than treated as elapsed.
function verifiedHandoffOpenGate(h){
 if(!h||!Number.isFinite(h.waitStartedAt)||h.waitStartedAt<=0||
    !Number.isFinite(h.openNotBefore)||
    h.openNotBefore<h.waitStartedAt+HANDOFF_OPEN_MS)return null;
 const due=Number.isFinite(h.dueAt)?h.dueAt:h.openNotBefore;
 if(due<h.openNotBefore)return null;
 return Math.max(due,h.openNotBefore);
}
// If source selection becomes ambiguous, preserve the completed 30-second
// gate until a safely selected source is available again.
// Exactly one explicit, timestamp-bound 30s skip proof. Countdown
// completion, Pause/Resume and background ticks never synthesize consent.
function cs3HasExplicitOpenNow(h,now){
 return (h.source==='manual-user-request'||cs3IsAutomaticHandoffSource(h.source))&&
  h.skipOpenDelay===true&&Number.isFinite(h.openNowRequestedAt)&&
  h.openNowRequestedAt>=h.preparedAt&&h.openNowRequestedAt<=now;
}
// v2.4.71: persist EVERY HANDOFF stop / foreground deferral in the 48 h night trace. A stop reason used to be
// overwritten by the next automatic restart, so the operator's DEBUG could not say why a transfer stopped.
// Content-free codes only. Best-effort: never awaited by, and never able to affect, the HANDOFF itself.
function cs3NightHandoffTransition(h,kind,fields={}){
 if(!h||typeof cs3NightAppend!=='function')return;
 void (async()=>{
  let tab=null,win=null;
  try{tab=Number.isInteger(h.sourceTabId)?await chrome.tabs.get(h.sourceTabId):null}catch(_e){}
  try{win=tab&&Number.isInteger(tab.windowId)?await chrome.windows.get(tab.windowId):null}catch(_e){}
  await cs3NightAppend({kind,tabId:h.sourceTabId,handoffPhase:h.phase,
   active:tab?tab.active===true:undefined,windowFocused:win?win.focused===true:undefined,...fields});
 })().catch(error=>console.warn('[night-trace] handoff transition failed: '+(error?.message||error)));
}
async function deferPreNavigationForForeground(h,phase,reason,extra={}){
 if(!h||!['wait-open','opening','drafting'].includes(phase)||
    h.draftReadyAt||h.sendingAt||h.sentAt)return null;
 const now=Date.now();
 // Only a prior explicit CONTINUE NOW may bypass the gate. Preserve a
 // valid original full-30s deadline; if there is no proof, fail closed.
 // CONTINUE NOW is an explicit action for BOTH manual and platform-limit
 // transfers. Do not erase its request when a transient foreground/source
 // verification moves the transfer to wait-foreground. No bypass is created
 // by an ordinary timer, Pause, Resume, or automatic background tick.
 const explicitNow=cs3HasExplicitOpenNow(h,now);
 const originalGate=explicitNow?null:verifiedHandoffOpenGate(h);
 const next=await markHandoff(h.conversation,phase,{
  phase:'wait-foreground',waitStartedAt:originalGate?h.waitStartedAt:null,
  openNotBefore:originalGate?h.openNotBefore:null,
  dueAt:null,remainingMs:explicitNow?0:originalGate?Math.max(0,originalGate-now):HANDOFF_OPEN_MS,
  openingAt:null,openedAt:null,targetTabId:null,skipOpenDelay:explicitNow,
  openNowRequestedAt:explicitNow?h.openNowRequestedAt:null,
  foregroundWaitReason:reason,foregroundWaitingSince:h.foregroundWaitingSince||now,
  ...extra
 },h.transferId);
 // No timer while waiting in the background. Foreground events and the
 // periodic HANDOFF alarm will revisit the exact same workflow.
 if(next)cs3NightHandoffTransition(next,'handoff-waiting-foreground',{waitReason:reason,stoppedDuringPhase:phase});
 return next;
}
// A fingerprint avoids storing an extra raw source-draft copy in the transfer record.
// The HANDOFF prompt and the normal saved HANDOFF backup contain user-approved text.
async function cs3ManualDraftFingerprint(text){
 const bytes=new TextEncoder().encode(String(text));
 const digest=await crypto.subtle.digest('SHA-256',bytes);
 return Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,'0')).join('');
}
// A waiting workflow may resume in the unique background source, but NEVER
// with duplicate conversation tabs or a lost session binding.
async function resumeForegroundHandoff(h){
 if(h?.phase!=='wait-foreground'||!(h.source==='manual-user-request'||cs3IsAutomaticHandoffSource(h.source)))return false;
 const manual=h.source==='manual-user-request';
 const id=h.sourceTabId,conv=h.conversation;
 if(!Number.isInteger(id)||await emergencyStopped(id)||!await handoffHasConsent(h))return false;
 const selectionProof=await handoffNavigationSourceDecision(h);
 if(!selectionProof.ok)return false;
 if(!manual){
  const selection=await automaticHandoffSourceDecision(id,conv);
  if(!selection.ok)return false;
 }
 if(!await verifiedTransferSession(h)){
  if(h.source===CS3_TERMINAL_ERROR_HANDOFF_SOURCE)return false;
  if(manual){
   // Never silently re-authorize a manual request after losing the session
   // binding (extension upgrade/browser restart). Its origin may be an old
   // click, not current consent; preserve the prompt and require a fresh
   // HANDOFF NOW from the user instead. No navigation or Send takes place.
   await stopStaleManualHandoff(h,'manual-session-binding-lost');
   return false;
  }
  // No prior binding can be replayed after an extension/browser update.
  // This path verifies the platform banner, empty composer, consent and
  // source identity before generating a fresh transfer ID and 30s wait.
  const recovered=await restartFailedHandoff(id,{automatic:true,allowWaiting:true});
  return recovered?.ok===true;
 }
 let snapshot,composer;
 try{
  snapshot=(await cs3ExecuteBoundPageScript({target:{tabId:id},func:platformLimitSnapshot,args:[h.source]}))?.[0]?.result;
  if(!manual&&(!snapshot?.verified||snapshot.source!==h.source||snapshot.conversation!==conv))return false;
  composer=(await cs3ExecuteBoundPageScript({target:{tabId:id},func:handoffRestartComposerProbe}))?.[0]?.result;
 }catch(_e){return false}
 if(!composer?.ok||await currentConversation(id)!==conv||await emergencyStopped(id))return false;
 if(!(await handoffNavigationSourceDecision(h)).ok ||
    (!manual&&!(await automaticHandoffSourceDecision(id,conv)).ok))return false;
 const now=Date.now();
 // An explicitly clicked CONTINUE NOW keeps its one-time shortcut across
 // safe waiting/reverification, including automatic platform-limit HANDOFF.
 // Consent, source URL, session and live platform limit are still checked.
 const explicitNow=cs3HasExplicitOpenNow(h,now);
 const originalGate=explicitNow?null:verifiedHandoffOpenGate(h);
 const resumeDueAt=explicitNow?now:(originalGate??(now+HANDOFF_OPEN_MS));
 const resumed=await markHandoff(conv,'wait-foreground',{
  phase:'wait-open',waitStartedAt:originalGate?h.waitStartedAt:now,
  openNotBefore:explicitNow?now:originalGate?h.openNotBefore:resumeDueAt,
  dueAt:resumeDueAt,remainingMs:Math.max(0,resumeDueAt-now),
  foregroundWaitReason:null,foregroundWaitingSince:null,skipOpenDelay:explicitNow,
  openNowRequestedAt:explicitNow?h.openNowRequestedAt:null
 },h.transferId);
 if(resumed)scheduleHandoff(resumed);
 return !!resumed;
}
// Agent ticks are a fallback to Chrome focus/activation notifications. While
// waiting in the background, keep probes sparse; concurrent ticks share a
// single attempt. Success still depends on foregroundHandoffSourceDecision,
// exact conversation, durable transfer binding, consent and safe composer.
async function maybeResumeWaitingHandoffOnTick(h){
 if(h?.phase!=='wait-foreground'||!Number.isInteger(h.sourceTabId))return false;
 const key=h.conversation;
 const tracked=foregroundWaitTickAttempts.get(key);
 if(tracked?.promise)return tracked.promise;
 if(tracked&&Date.now()-tracked.at<2500)return false;
 const record={at:Date.now(),promise:null};
 foregroundWaitTickAttempts.set(key,record);
 record.promise=(async()=>{
  // A source may be an inactive tab. Chrome executes the DOM proof without
  // selecting it; the full background navigation fence runs on resume.
  const tab=await chrome.tabs.get(h.sourceTabId).catch(()=>null);
  if(!tab||conversationFromUrl(tab.url)!==h.conversation)return false;
  // A more recent STOP or transfer replacement must not be resumed.
  const current=(await read(HKEY,{}))[key];
  if(current?.phase!=='wait-foreground'||current.transferId!==h.transferId||
     current.sourceTabId!==h.sourceTabId)return false;
  return resumeForegroundHandoff(current);
 })().finally(()=>{if(foregroundWaitTickAttempts.get(key)===record)record.promise=null});
 return record.promise;
}
async function installHandoffAgent(id){
 if(!Number.isInteger(id))return false;
 if(handoffAgentInFlight.has(id))return handoffAgentInFlight.get(id);
 const task=(async()=>{
  try{
   const tab=await chrome.tabs.get(id);
   if(!tab?.url?.startsWith('https://chatgpt.com/'))return false;
   // v2.4.50: a liveness ping that merely TIMES OUT (storage/IPC stall) used to fall through to re-injection, which disposed the
   // live agent and wiped its mode/attachment proof state (HANDOFF then failed 'file or Chat/Work mode not verified'). Ping the
   // agent directly and retry; only inject when the page genuinely has no (current) agent.
   for(let attempt=0;attempt<3;attempt++){
    try{
     const r=await cs3WithTimeout(chrome.tabs.sendMessage(id,{type:'CS3_HANDOFF_AGENT_PING'},{frameId:0}),4000,'handoff-agent-ping-timeout');
     if(r?.ok&&r.version===CONTENT_VERSION&&r.noticeControlsReady===true)return true;
     if(r?.ok)break; // present but stale/not ready: a real (re)injection is justified
    }catch(e){
     if(/Receiving end does not exist|Could not establish connection|No tab with id/i.test(String(e?.message||e)))break;
     await new Promise(resolve=>setTimeout(resolve,400));
    }
   }
   const pinned=await cs3PinInjectionTarget(id);
   if(!pinned.ok)return false;
   await chrome.scripting.insertCSS({target:pinned.target,files:[NOTICE_CONTROLS_CSS]});
   await chrome.scripting.executeScript({target:pinned.target,files:[...LOCALE_SCRIPTS,UI_LABELS_SCRIPT,NOTICE_CONTROLS_SCRIPT,HANDOFF_AGENT]});
   if(!await cs3VerifyPinnedInjection(id,pinned))return false;
   const installed=await cs3SendBoundTabMessage(id,{type:'CS3_HANDOFF_AGENT_PING'},pinned.conversation);
   return installed?.ok===true&&installed.version===CONTENT_VERSION&&installed.noticeControlsReady===true;
  }catch(e){log('handoff agent install',id,String(e));return false}
 })();
 handoffAgentInFlight.set(id,task);
 try{return await task}finally{handoffAgentInFlight.delete(id)}
}
// The canonical worker consent fence. Auto HANDOFF is permitted only when
// Auto Continue is *currently* enabled and unpaused on its original tab.
// HANDOFF NOW is the ONLY bypass: it is created by an explicit, confirmed click.
// Never infer consent from a stored conversation preference or an old timer.
// Manual HANDOFF can legitimately START while Auto Continue is OFF. However,
// a subsequent explicit STOP/Disable revokes that specific transfer's consent,
// even if Handoff is already in 'sending' or Auto Continue is later resumed.
// The timestamp belongs to the physical source tab and is stored durably.
// Explicit consent must originate in the current manual-start handler. The
// pre-v0.3.187 manual records (including automatic renewals after updates)
// lack this marker, and must never be interpreted as a new HANDOFF NOW click.
function freshManualHandoffConsent(h){
 if(h?.source!=='manual-user-request'||h.manualConsentVersion!==1||
    !Number.isFinite(h.manualConfirmedAt)||!Number.isFinite(h.preparedAt)||
    h.manualConfirmedAt<h.preparedAt)return false;
 const elapsed=Date.now()-h.manualConfirmedAt;
 const navigated=Number.isFinite(h.openedAt)&&
  ['drafting','wait-send','sending','submitted'].includes(h.phase);
 const limit=navigated?MANUAL_HANDOFF_SEND_CONSENT_MS:MANUAL_HANDOFF_NAV_CONSENT_MS;
 return elapsed>=0&&elapsed<=limit;
}
// Background cleanup is fenced by transfer identity. A simultaneous genuine
// HANDOFF NOW must never be stopped by a tick holding an obsolete record.
async function stopStaleManualHandoff(h,reason){
 const updated=await serialized(async()=>{
  const entries=await read(HKEY,{}),current=entries[h?.conversation];
  if(!current||current.transferId!==h.transferId||
     current.preparedAt!==h.preparedAt||current.sourceTabId!==h.sourceTabId||
     current.phase!==h.phase||current.source!=='manual-user-request'||
     !['wait-foreground','wait-open','paused','opening','drafting','wait-send'].includes(current.phase)||
     (reason==='manual-consent-not-confirmed-after-upgrade'&&freshManualHandoffConsent(current)))return null;
  const next={...current,phase:'stopped',dueAt:null,remainingMs:0,
   stoppedAt:Date.now(),stopReason:reason,stoppedDuringPhase:current.phase,
   stoppedSourceTabId:current.sourceTabId};
  cs3SyncHandoffAliases(entries,current.conversation,next);
  const ledgers=await read(CKEY,{});
  if(ledgers[current.conversation]?.handoff?.conversation===current.conversation&&
     !ledgers[current.conversation].handoff.completedAt)
   ledgers[current.conversation].handoff={...ledgers[current.conversation].handoff,
    phase:'stopped',stopReason:reason};
  await chrome.storage.local.set({[HKEY]:entries,[CKEY]:ledgers});
  return next;
 });
 if(updated){
  scheduleHandoff(updated);
  cs3NightHandoffTransition(updated,'handoff-stopped',{stopReason:reason,stoppedDuringPhase:updated.stoppedDuringPhase});
  void cs3HandoffSourceDebugWriteEvent(updated,'handoff-stopped',{reason});
 }
 return !!updated;
}
async function manualHandoffWasStopped(h){
 if(!h||h.source!=='manual-user-request'||!Number.isInteger(h.sourceTabId))return false;
 const tabs=await read(SKEY,{}),source=tabs[String(h.sourceTabId)];
 const stopAt=Math.max(Number.isFinite(source?.lastExplicitStopAt)?source.lastExplicitStopAt:0,
  ['user-stopped','user-disabled'].includes(source?.activationReason)&&
   Number.isFinite(source?.activationAt)?source.activationAt:0);
 return stopAt>0 && (!Number.isFinite(h.preparedAt)||stopAt>=h.preparedAt);
}
// A user may explicitly review a DIFFERENT unsent draft on the fresh target
// after the original five-minute automatic navigation lease has expired.
// This is NOT automatic consent. The separate, UI-confirmed target draft must
// already have been backed up and rebound to the same physical tab/session.
// Only a brief, exact-transfer post-review lease permits the 15s Send clock.
function cs3ReviewedAutomaticTargetConsent(h,now=Date.now()){
 const proof=h?.postNavigationAutoConsent;
 const approvedAt=h?.draftApprovedReplacementAt;
 return cs3IsAutomaticHandoffSource(h?.source)&&
  h?.draftApprovedReplacementConsentVersion===1&&
  h?.draftApprovedReplacementTransferId===h?.transferId&&
  h?.draftApprovedReplacementTargetTabId===h?.targetTabId&&
  Number.isInteger(h?.sourceTabId)&&h?.targetTabId===h?.sourceTabId&&
  Number.isFinite(h?.preparedAt)&&Number.isFinite(h?.openedAt)&&
  Number.isFinite(proof?.approvedAt)&&proof.approvedAt>=h.preparedAt&&
  proof.transferId===h.transferId&&proof.conversation===h.conversation&&
  proof.sourceTabId===h.sourceTabId&&
  Number.isFinite(approvedAt)&&approvedAt>=h.openedAt&&
  approvedAt>=proof.approvedAt&&now>=approvedAt&&now-approvedAt<=120000&&
  ['drafting','wait-send','sending'].includes(h.phase);
}
async function handoffHasConsent(h){
 if(!h||!Number.isInteger(h.sourceTabId))return false;
 if(h.source==='manual-user-request')return freshManualHandoffConsent(h)&&!await manualHandoffWasStopped(h);
 // Previously saved model-text handoffs must not survive a safety upgrade.
 if(!cs3IsAutomaticHandoffSource(h.source))return false;
 // A persisted legacy terminal-error HANDOFF was never authorized by the
 // new exact-unanswered-continuation protocol; do not revive it on upgrade.
 if(h.source===CS3_TERMINAL_ERROR_HANDOFF_SOURCE&&
    (h.terminalRecoveryVersion!==1||
     !Number.isFinite(h.terminalUnansweredSince)||
     h.preparedAt-h.terminalUnansweredSince<15000||
     h.preparedAt-h.terminalUnansweredSince>60*60*1000))return false;
 const tabs=await read(SKEY,{});
 const source=tabs[String(h.sourceTabId)];
 if(source?.enabled===true&&source.paused!==true&&
    source.conversation===h.conversation&&
    ['user-enabled','user-resumed','verified-handoff-source-carried'].includes(source.activationReason)&&
    Number(source.lastExplicitStopAt||0)<Number(h.preparedAt||0))return true;
 // Same-tab HANDOFF replaces /c/<source> with the empty ChatGPT homepage.
 // Per-tab Auto Continue state legitimately becomes disabled/unbound on that
 // page; that URL transition is NOT a user Stop. Keep the independently
 // verified source consent across ONLY this one, short-lived transfer.
 // Never infer consent from a saved backup, an arbitrary fresh tab, or a
 // historic numeric tab ID: require durable pre-navigation proof, live
 // storage.session binding, exact tab identity and an empty new-chat URL.
 const proof=h.postNavigationAutoConsent;
 if(!proof||proof.transferId!==h.transferId||
    proof.conversation!==h.conversation||proof.sourceTabId!==h.sourceTabId||
    !Number.isFinite(proof.approvedAt)||proof.approvedAt<h.preparedAt||
    Date.now()-proof.approvedAt<0||
    (Date.now()-proof.approvedAt>5*60*1000&&
     !cs3ReviewedAutomaticTargetConsent(h))||
    !['drafting','wait-send','paused','sending'].includes(h.phase)||
    h.targetTabId!==h.sourceTabId||!Number.isFinite(h.openedAt)||
    !source||source.paused===true||
    Number(source.lastExplicitStopAt||0)>=h.preparedAt||
    ['user-stopped','user-disabled'].includes(source.activationReason)||
    (source.conversation&&source.conversation!==h.conversation)||
    !await verifiedTransferSession(h))return false;
 const tab=await chrome.tabs.get(h.sourceTabId).catch(()=>null);
 return !!tab&&isFreshChatUrl(tab.url);
}
async function stopInactiveAutomaticHandoff(h){
 if(!h||!['wait-foreground','wait-open','paused','opening','drafting','wait-send'].includes(h.phase))return false;
 // A deliberate manual Pause is inert, even after the original click lease
 // expires. Only an explicit user Resume/NOW may refresh that lease, after
 // source and session re-verification. Do not auto-resume on focus/ticks.
 if(h.source==='manual-user-request'&&h.phase==='paused'&&h.manualConsentVersion===1)
  return true;
 // A user Pause is not a STOP. Preserve a pre-navigation or pre-send timer
 // as PAUSED; only disabling/STOP revokes consent. HANDOFF manual pause is
 // independent and is not undone by a later Auto Continue Resume.
 if(cs3IsAutomaticHandoffSource(h.source)){
  const all=await read(SKEY,{}),tab=all[String(h.sourceTabId)];
  if(tab?.enabled===true&&tab.paused===true){
   if(['wait-open','wait-send'].includes(h.phase)){
    await controlHandoff(h.conversation,'PAUSE',{pauseReason:'auto-continue-paused'});
    return true;
   }
   if(['paused','wait-foreground'].includes(h.phase))return true;
  }
 }
 if(await handoffHasConsent(h))return false;
 // Legacy manual transfers could be recreated by the former automatic session
 // renewal, even when the configured Maximum had already stopped Continue.
 // Do not treat such a persisted record as a new human click. Keep its text
 // backup and show a stopped (not ready/counting) state in both HKEY and CKEY.
 if(h.source==='manual-user-request'&&!freshManualHandoffConsent(h)){
  await stopStaleManualHandoff(h,'manual-consent-expired-or-unverified');
  return true;
 }
 await markHandoff(h.conversation,h.phase,{phase:'stopped',dueAt:null,
  stoppedAt:Date.now(),stopReason:h.source==='manual-user-request'?'manual-handoff-explicitly-stopped':
   cs3IsAutomaticHandoffSource(h.source)?'auto-continue-inactive':'unverified-automatic-trigger',
  stoppedDuringPhase:h.phase,stoppedSourceTabId:h.sourceTabId},h.transferId);
 return true;
}
// A user can click NOW/Resume *after* same-tab navigation to the fresh
// target. The source conversation URL is necessarily gone at this point.
// Prove the one physically bound target, the completed draft preparation,
// and an actual fresh (non-temporary) ChatGPT composer; NEVER use this
// target proof to authorize the 30-second source-navigation phase.
async function manualHandoffTargetControlProof(h){
 if(!h||h.source!=='manual-user-request'||!Number.isInteger(h.sourceTabId)||
    h.targetTabId!==h.sourceTabId||!Number.isFinite(h.openedAt)||
    !Number.isFinite(h.draftReadyAt)||!await verifiedTransferSession(h))return false;
 try{
  const target=await chrome.tabs.get(h.targetTabId);
  return target?.active===true&&isFreshChatUrl(target.url);
 }catch(_e){return false}
}
async function controlHandoff(conv,action,{stopReason="explicit-user-stop",pauseReason=null}={}){
 const h=await serialized(async()=>{
  const items=await read(HKEY,{}),old=items[conv];if(!old)return null;
  const phase=old.phase;
  let manualConfirmedAt=null;
  // Before navigation the source must still show the original conversation.
  // During the 15-second target countdown that is IMPOSSIBLE: the very same
  // tab now shows ChatGPT's fresh composer. Reconfirm consent against the
  // saved exact transfer/session and target tab instead. A trusted click
  // reaches this code only through the existing popup/page control handler.
  if(['RESUME','NOW'].includes(action)&&old.source==='manual-user-request'){
   const onTarget=phase==='wait-send'||
    (phase==='paused'&&old.resumePhase==='wait-send');
   const valid=old.manualConsentVersion===1&&
    !await manualHandoffWasStopped(old)&&
    (onTarget?await manualHandoffTargetControlProof(old):
     await verifiedTransferSession(old)&&
     (await currentConversation(old.sourceTabId))===old.conversation&&
     (await foregroundHandoffSourceDecision(old.sourceTabId,old.conversation)).ok);
   if(!valid)return {error:onTarget?'manual-handoff-target-control-not-verified':
    'manual-handoff-needs-fresh-foreground-consent'};
   manualConfirmedAt=Date.now();
  }
  const decision=cs3HandoffControlDecision(old,action,{stopReason,pauseReason,manualConfirmedAt});
  if(decision.error)return {error:decision.error};
  const next=decision.next;
  cs3SyncHandoffAliases(items,conv,next);
  // Keep the popup's conversation status in sync with the authoritative workflow.
  if(action==='STOP'){
   const ledgers=await read(CKEY,{});
   if(ledgers[conv]?.handoff?.conversation===conv&&!ledgers[conv].handoff.completedAt){
    ledgers[conv].handoff={...ledgers[conv].handoff,phase:'stopped',stopReason};
    await chrome.storage.local.set({[HKEY]:items,[CKEY]:ledgers});
   }else await write(HKEY,items);
  }else await write(HKEY,items);
  return next;
 });
 if(!h)return {ok:false,error:'no-handoff'};
 if(h.error)return {ok:false,error:h.error};
 if(action==='STOP'&&h.phase==='stopped')
  cs3NightHandoffTransition(h,'handoff-stopped',{stopReason:h.stopReason||stopReason,stoppedDuringPhase:h.stoppedDuringPhase});
 scheduleHandoff(h);return {ok:true,handoff:h};
}
async function markHandoff(conv,allowedPhase,patch,expectedTransferId){
 // A draft-ready countdown, single Send claim, and successful Send commit are
 // time-sensitive. Use the SAME serialized lane with bounded priority, not a
 // parallel writer; the transfer ID and exact phase remain mandatory.
 // An elapsed foreground gate is as time-sensitive as Send. A large
 // ordinary queue must not keep a verified transfer stuck in Waiting.
 // This still uses the ONE write drain and exact phase/transfer fencing.
 // Every write made while the one-use Send is in flight (arming, ack, outcome)
 // is time-sensitive too. On the ordinary lane it queued behind unrelated
 // storage jobs and delayed the click by seconds after the countdown hit 0.
 const critical=cs3HandoffCriticalTransition(allowedPhase,patch.phase)||allowedPhase==='sending';
 const outcome=await (critical?serializedObservation:serialized)(async()=>{
  const items=await read(HKEY,{}),h=items[conv];
  const next=cs3HandoffFencedTransition(h,allowedPhase,patch,expectedTransferId);
  if(!next)return null;
  cs3SyncHandoffAliases(items,conv,next);
  if(patch.phase==='submitted'){
   // Keep the terminal state alongside the previous-chat HANDOFF fence.
   // This prevents its small countdown/notice from reappearing after a tick.
   const ledgers=await read(CKEY,{});
   if(ledgers[conv]?.handoff?.conversation===conv){
    ledgers[conv].handoff={...ledgers[conv].handoff,completedAt:patch.sentAt||Date.now()};
    await chrome.storage.local.set({[HKEY]:items,[CKEY]:ledgers});
   }else await write(HKEY,items);
  }else await write(HKEY,items);
  return next;
 });
 if(outcome&&['submitted','failed','stopped'].includes(outcome.phase)&&typeof cs3ClearHandoffQuietWindow==='function')cs3ClearHandoffQuietWindow(outcome.transferId);
 if(outcome&&['drafting','wait-send','sending','submitted','failed','stopped'].includes(outcome.phase)){
  // Never store prompt text, the full error string or conversation content.
  const reason=patch.phase==='failed'?cs3HandoffFailureCode(patch):
   cs3HandoffSourceDebugSafeReason(patch.stopReason)||
   (patch.error?'phase-failed':null);
  void cs3HandoffSourceDebugWriteEvent(outcome,'handoff-phase-committed',{reason});
 }
 // v2.4.71: every committed STOP is persisted with its reason and the phase it interrupted.
 if(outcome&&outcome.phase==='stopped'&&patch.phase==='stopped')
  cs3NightHandoffTransition(outcome,'handoff-stopped',{
   stopReason:outcome.stopReason,stoppedDuringPhase:outcome.stoppedDuringPhase||allowedPhase});
 return outcome;
}
