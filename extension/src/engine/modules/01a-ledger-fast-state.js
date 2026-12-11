'use strict';
// v2.4.29: v2.4.28 DEBUG - read:cs3:handoff n=534,335 (120,764 s of worker time, 10,984 reads over 1 s). While ANY HANDOFF
// stays 'not completed' in the conversation ledger (a FAILED one stays there indefinitely) every state poll and every
// tab-state-repair job read the whole ~7 MB cs3:handoff record up to four times just to look at three or four fields of
// ONE workflow. The same-transfer guard (preparedAt) keeps this safe: a cached summary is used only when it describes the
// SAME transfer (matching preparedAt) and was loaded < 20 s ago and no cs3:handoff change was observed since; otherwise the
// real record is read exactly as before. Presentation/reconciliation only - send fences are untouched.
let cs3WfSummaryCache=null,cs3WfSummaryLoading=null,cs3WfSummaryGeneration=0;
try{chrome.storage.onChanged.addListener((changes,area)=>{if(area==='local'&&changes&&changes[HKEY]){cs3WfSummaryCache=null;cs3WfSummaryGeneration++}})}catch(_e){}
function cs3WfSummaryOf(w){
 return w&&typeof w==='object'?{conversation:w.conversation,sourceTabId:w.sourceTabId,phase:w.phase,sentAt:w.sentAt,
  error:w.error,preparedAt:w.preparedAt}:w;
}
// v2.4.36: the v2.4.29 cache only answered when the record EXISTED and preparedAt matched. A ledger handoff whose
// cs3:handoff record is missing (pruned) or describes another transfer missed the cache on every call and re-read the
// whole ~7 MB record (55,671 reads in DEBUG v2.4.34). Callers only use conversation/sourceTabId/phase/sentAt/error, all
// present in the summary, so a fresh cache now answers every lookup, including "no record" (undefined) and "different
// transfer" (that transfer's summary, exactly what the full read returned). Concurrent misses share ONE read.
async function cs3WorkflowSummaryFor(conv,expectedPreparedAt){
 const now=Date.now();
 if(cs3WfSummaryCache&&now-cs3WfSummaryCache.at<20000){
  if(typeof cs3NoteIo==='function')cs3NoteIo('cache','handoff-summary-hit',now);
  return cs3WfSummaryCache.map[conv];
 }
 if(!cs3WfSummaryLoading){
  const generation=cs3WfSummaryGeneration;
  const loading=read(HKEY,{}).then(records=>{
   const map={};
   for(const [key,w] of Object.entries(records||{}))map[key]=cs3WfSummaryOf(w);
   // A cs3:handoff change that landed while reading makes this snapshot unsafe to cache.
   if(generation===cs3WfSummaryGeneration)cs3WfSummaryCache={at:Date.now(),map};
   return map;
  }).finally(()=>{if(cs3WfSummaryLoading===loading)cs3WfSummaryLoading=null});
  cs3WfSummaryLoading=loading;
 }
 return (await cs3WfSummaryLoading)[conv];
}
// Lightweight, side-effect-free state snapshot for frequent content monitoring.
// The canonical tabState() remains responsible for migrations and carry repairs,
// and every mutating Continue/HANDOFF command STILL uses the serialized ledger.
// A read-only observer must not queue behind unrelated tabs' potentially long
// serialized HANDOFF/extension-storage work on every 2-second tick.
const fastStateHeartbeatAt=new Map();
// At most one queued/running heartbeat per tab. Previously, an overloaded
// storage queue accumulated another job every 25 seconds while the previous
// one was still waiting, delaying unrelated canonical transactions.
const fastStateHeartbeatInFlight=new Map();
const fastStateRepairInFlight=new Map();
// v2.4.16.53 — repair-loop breaker. A fast-state poll is routed to the heavy,
// queue-serialized tabState() repair when a "needs repair" predicate is true.
// Two of those predicates (a stale HANDOFF count carry that can never be
// verified, and a phrase-journal mismatch) can stay true forever when the repair
// finds nothing it is allowed to change. Every 2-second poll from every tab then
// queued another multi-second repair that read the whole 10+ MB store, the
// exclusive storage lane backed up for minutes, CS3_STATE timed out and the page
// showed "connection unavailable". A repair that provably changed NOTHING is now
// remembered per tab together with the exact inputs that triggered it; the same
// inputs are not re-queued for 60 s. Any change of those inputs, any other
// repair reason, STOP, or navigation re-enables the normal repair at once.
const FAST_REPAIR_NOOP_TTL_MS=60000;
const fastRepairNoopOutcome=new Map(); // tabId -> {reason,signature,at}
const fastRepairLastAttempt=new Map(); // tabId -> {reason,signature}
// v2.4.20: DEBUG (v2.4.19) showed 287 of 296 'tab-state-repair' jobs (647 s of lane time,
// 3,150 s of queue wait) were PROVABLE no-ops, almost all for 'no-local-tab' (a tab that is
// simply OFF and has no stored record) and 'no-desired-enabled'. Both can stay true forever
// when the repair finds nothing it may change, exactly like the two original cases, so they
// get the same bounded no-op memory (same inputs, 60 s). Any change of conversation, any other
// reason, STOP or navigation re-enables the normal repair at once.
function cs3FastRepairSuppressible(reason){return reason==='handoff-carry'||reason==='phrase-journal'||reason==='no-local-tab'||reason==='no-desired-enabled';}
function cs3RecordTabStateNoop(id){
 const attempt=fastRepairLastAttempt.get(id);
 if(attempt&&cs3FastRepairSuppressible(attempt.reason))
  fastRepairNoopOutcome.set(id,{reason:attempt.reason,signature:attempt.signature,at:Date.now()});
 if(typeof storageQueueDiagnostics!=='undefined')
  storageQueueDiagnostics.fastStateRepairNoops=(storageQueueDiagnostics.fastStateRepairNoops||0)+1;
}
function cs3FastRepairShouldSkip(id,reason,signature){
 if(!cs3FastRepairSuppressible(reason))return false;
 const known=fastRepairNoopOutcome.get(id);
 if(!known)return false;
 if(known.reason!==reason||known.signature!==signature||Date.now()-known.at>FAST_REPAIR_NOOP_TTL_MS){
  if(known.reason!==reason||known.signature!==signature)fastRepairNoopOutcome.delete(id);
  return false;
 }
 return true;
}
function coalescedFastStateRepair(id,reason='unspecified',signature=''){
 if(fastStateRepairInFlight.has(id))return fastStateRepairInFlight.get(id);
 fastRepairLastAttempt.set(id,{reason,signature});
 if(typeof storageQueueDiagnostics!=='undefined'){
  const by=storageQueueDiagnostics.fastStateRepairReasons||(storageQueueDiagnostics.fastStateRepairReasons={});
  by[reason]=(by[reason]||0)+1;
 }
 const promise=tabState(id).finally(()=>{
  if(fastStateRepairInFlight.get(id)===promise)fastStateRepairInFlight.delete(id);
 });
 fastStateRepairInFlight.set(id,promise);
 return promise;
}
const CS3_FAST_BENIGN_REPAIR_WAIT_MS=1200;
function cs3FastBenignRepairReason(reason){return reason==='no-local-tab'||reason==='no-desired-enabled'}
// Bounded wait for a benign repair. {done:true,value} = repair finished in time (value is its state, errors are
// re-thrown exactly as before); {done:false} = still queued/running, caller shows the default view and the repair
// continues in the background (its own failure is swallowed; the next poll re-evaluates).
async function cs3FastBenignRepairOrDefer(id,reason,sig){
 const repair=coalescedFastStateRepair(id,reason,sig);
 let timer=null;
 const settled=repair.then(value=>({done:true,value}),error=>({done:true,error}));
 const outcome=await Promise.race([settled,new Promise(resolve=>{timer=setTimeout(()=>resolve({done:false}),CS3_FAST_BENIGN_REPAIR_WAIT_MS)})]);
 clearTimeout(timer);
 if(outcome.done){if(outcome.error)throw outcome.error;return outcome}
 repair.catch(()=>{});
 if(typeof storageQueueDiagnostics!=='undefined')
  storageQueueDiagnostics.fastStateRepairDeferred=(storageQueueDiagnostics.fastStateRepairDeferred||0)+1;
 return {done:false};
}
async function fastTabState(id,{skipOwnerHeartbeat=false}={}){
 // A rejected or stalled Chrome tabs.get is not evidence of a new chat.
 // The production worker has the explicit-outcome, read-only bounded probe.
 const liveSource=()=>typeof cs3BoundedChangeConversation==='function'?
  cs3BoundedChangeConversation(id):currentConversation(id).then(conversation=>({ok:true,conversation}));
 const originalSource=await liveSource();
 if(!originalSource.ok){
  if(typeof storageQueueDiagnostics!=='undefined')storageQueueDiagnostics.fastStateSourceRejections++;
  const error=new Error('CS3_FAST_STATE_SOURCE_UNAVAILABLE');error.code='CS3_FAST_STATE_SOURCE_UNAVAILABLE';throw error;
 }
 const conv=originalSource.conversation;
 const snapshot=await (typeof cs3BoundedStorageGet==='function'?cs3BoundedStorageGet([SKEY,CKEY,phraseDraftKey(id)],'fast-state'):chrome.storage.local.get([SKEY,CKEY,phraseDraftKey(id)]));
 const tabs=snapshot[SKEY]||{},ledgers=snapshot[CKEY]||{};
 let local=tabs[String(id)];const ledger=conv?ledgers[conv]:null;
 const textJournal=snapshot[phraseDraftKey(id)];
 if(local?.pending&&!local.pending.claimedAt&&typeof textJournal?.phrase==='string'&&
    textJournal.phrase!==normalizedSettings(local.settings).phrase)
  { // Reset old countdown when TEXT changes.
   const sig=JSON.stringify([textJournal.phrase,normalizedSettings(local.settings).phrase,local.pending?.dueAt||0]);
   if(typeof cs3FastRepairShouldSkip!=='function'||!cs3FastRepairShouldSkip(id,'phrase-journal',sig))return coalescedFastStateRepair(id,'phrase-journal',sig);
   if(typeof storageQueueDiagnostics!=='undefined')storageQueueDiagnostics.fastStateRepairSkipped=(storageQueueDiagnostics.fastStateRepairSkipped||0)+1;
  }
 // Initial tab creation, ledger migration and submitted HANDOFF carry all
 // require the original atomic migration path. Never guess the missing state.
 {
  let reason='';
  if(!local)reason='no-local-tab';
  else if(conv&&!ledger)reason='no-ledger';
  else if(conv&&provablyUnsentClosedTabClaim(ledger?.uncertainCrossTabSend))reason='unsent-closed-tab-claim';
  else if(implicitHandoffAutoContinue(local))reason='implicit-handoff-enable';
  else if(conv&&typeof ledger?.desiredEnabled!=='boolean')reason='no-desired-enabled';
  else if(local.handoffCountCarry)reason='handoff-carry';
  if(reason){
   const sig=reason==='handoff-carry'?JSON.stringify(local.handoffCountCarry):(reason==='no-local-tab'||reason==='no-desired-enabled')?String(conv||''):'';
   if(typeof cs3FastRepairShouldSkip!=='function'||!cs3FastRepairShouldSkip(id,reason,sig)){
    // v2.4.43: a popup/monitor state read for a tab with no stored record ('no-local-tab') or a ledger without
    // desiredEnabled waited for the serialized repair job; when the storage lane was congested that job sat in the
    // queue for 2+ minutes, CS3_STATE timed out and "Enable on this tab" stayed disabled. These two repairs are
    // benign (nothing may be sent or changed unsafely): wait for them briefly, otherwise answer with the same default
    // view the proven-no-op path below returns, and let the repair finish in the background.
    if(cs3FastBenignRepairReason(reason)){
     const outcome=await cs3FastBenignRepairOrDefer(id,reason,sig);
     if(outcome.done)return outcome.value;
    }else return coalescedFastStateRepair(id,reason,sig);
   }else if(typeof storageQueueDiagnostics!=='undefined')
    storageQueueDiagnostics.fastStateRepairSkipped=(storageQueueDiagnostics.fastStateRepairSkipped||0)+1;
  }
 }
 // A tab with no stored record (suppressed 'no-local-tab' repair) reads as the default OFF tab,
 // exactly what the no-op repair would have returned. Nothing is persisted here.
 if(!local)local=await freshTab();
 const result=applyPhraseDraft(mergedTab(local,ledger,conv),snapshot[phraseDraftKey(id)]);
 if(conv){
  const foreign=Object.entries(tabs).find(([otherId,row])=>Number(otherId)!==id&&
   legacyConversation(row)===conv&&row?.pending?.conversation===conv&&!!row.pending.claimedAt);
  if(!result.sendSafetyBlock&&foreign)
   result.sendSafetyBlock={reason:'other-tab-unconfirmed',ownerTabId:Number(foreign[0])};
  if(result.handoff?.conversation===conv&&!result.handoff.completedAt){
   // Do not show a foreign/failed/submitted workflow as a live HANDOFF.
   // This is only a presentation snapshot; canonical fences never change.
   const workflow=await cs3WorkflowSummaryFor(conv,result.handoff.preparedAt);
   if(workflow&&!boundSource(workflow,id,conv))result.handoff=null;
   else if(workflow?.phase==='submitted'&&Number.isFinite(workflow.sentAt))
    result.handoff={...result.handoff,completedAt:workflow.sentAt};
   else if(workflow?.phase==='failed')
    result.handoff={...result.handoff,phase:'failed',error:workflow.error||''};
  }
  // Preserve the ownership heartbeat that tabState() used to renew during
  // ordinary polling; do it as a small ordered write only once per ~25s.
  if(!skipOwnerHeartbeat&&result.enabled&&ledger?.ownerTabId===id&&
    Date.now()-(ledger.ownerSeenAt||0)>25000&&
    Date.now()-(fastStateHeartbeatAt.get(id)||0)>25000&&
    !fastStateHeartbeatInFlight.has(id)){
   fastStateHeartbeatAt.set(id,Date.now());
   const pendingHeartbeat=serialized(async()=>{
    const heartbeatSourceSafe=async()=>{
     if(userPausePendingTabs.has(id)||await emergencyStopped(id))return false;
     if(await cs3BoundedObserveConversation(id)!==conv)return false;
     // STOP can arrive while Chrome.tabs.get is still awaiting completion.
     return !userPausePendingTabs.has(id)&&!(await emergencyStopped(id));
    };
    // Heartbeats are queued behind other serialized work. By the time this
    // callback runs, the physical tab may have navigated, been STOPped, or
    // disabled. Do not keep another conversation's ownership alive on a
    // previously valid polling snapshot. Bound every read-only Chrome tab
    // lookup; an unresolved tabs.get must not monopolize the storage lane.
    if(!(await heartbeatSourceSafe()))return;
    // Recheck *durable* consent in the SAME canonical snapshot as ownership.
    // A queued heartbeat must not resurrect a disabled or paused tab's lease.
    // This remains an exclusive transaction; no storage write is timed out.
    const canonical=await (typeof cs3BoundedStorageGet==='function'?cs3BoundedStorageGet([SKEY,CKEY],'canonical-ledger'):chrome.storage.local.get([SKEY,CKEY]));
    const fresh=canonical[CKEY]||{},row=fresh[conv];
    const stored=canonical[SKEY]?.[String(id)];
    if(!stored?.enabled||stored.paused||
       (stored.conversation&&stored.conversation!==conv)||
       row?.ownerTabId!==id||Date.now()-(row.ownerSeenAt||0)<=25000)return;
    // Navigation or emergency STOP can arrive during the canonical read.
    // Verify once more directly before the write; fail closed on timeout.
    if(!(await heartbeatSourceSafe()))return;
    row.ownerSeenAt=Date.now();await write(CKEY,fresh);
   },'owner-heartbeat');
   fastStateHeartbeatInFlight.set(id,pendingHeartbeat);
   void pendingHeartbeat.catch(e=>log('fast state heartbeat deferred',String(e)))
    .finally(()=>{
     if(fastStateHeartbeatInFlight.get(id)===pendingHeartbeat)
      fastStateHeartbeatInFlight.delete(id);
    });
  }
 }
 if(await emergencyStopped(id))result.enabled=false;
 // Do this last, after any Handoff read and STOP check. A stale fast-state
 // snapshot must NEVER be acknowledged as usable automation state.
 const verifiedSource=await liveSource();
 if(!verifiedSource.ok||verifiedSource.conversation!==conv){
  if(typeof storageQueueDiagnostics!=='undefined')storageQueueDiagnostics.fastStateSourceRejections++;
  const error=new Error('CS3_FAST_STATE_SOURCE_CHANGED_OR_UNAVAILABLE');
  error.code='CS3_FAST_STATE_SOURCE_CHANGED_OR_UNAVAILABLE';throw error;
 }
 return result;
}
async function tabState(id){
 const liveSource=()=>typeof cs3BoundedChangeConversation==='function'?
  cs3BoundedChangeConversation(id):currentConversation(id).then(conversation=>({ok:true,conversation}));
 const initialSource=await liveSource();
 if(!initialSource.ok){
  if(typeof storageQueueDiagnostics!=='undefined')storageQueueDiagnostics.tabStateSourceRejections++;
  const error=new Error('CS3_TAB_STATE_SOURCE_UNAVAILABLE');error.code='CS3_TAB_STATE_SOURCE_UNAVAILABLE';throw error;
 }
 const conv=initialSource.conversation;
 // v2.4.17.3: many pollers call tabState() at once. Each call used to enqueue
 // its own 3-8s 'tab-state-repair' job on the single exclusive storage lane
 // (backlog of 59-78 jobs, 5 minute waits), so a Continue claim or pre-click
 // recovery always outlived its 25s response deadline. A run that has NOT
 // STARTED yet reads canonical state only when it starts, i.e. after every
 // caller that joined it, so sharing it is exactly as fresh as a private run.
 // A run that already started is never joined (state may have moved on).
 const coalesceKey=String(id)+'|'+String(conv);
 // Lazily created on globalThis so isolated historical tests that evaluate
 // only tabState() keep working; in the live worker it is one shared map.
 const cs3QueuedTabStateRuns=(globalThis.__cs3QueuedTabStateRuns=globalThis.__cs3QueuedTabStateRuns||new Map());
 const joined=cs3QueuedTabStateRuns.get(coalesceKey);
 if(joined){
  if(typeof storageQueueDiagnostics!=='undefined')storageQueueDiagnostics.tabStateCoalesced=(storageQueueDiagnostics.tabStateCoalesced||0)+1;
  return joined;
 }
 const queuedRun=serialized(async()=>{
  // This run has started: it must no longer be joined by later callers.
  cs3QueuedTabStateRuns.delete(coalesceKey);
  // The physical tab may have navigated while the exclusive lane was busy.
  // No migration, carry or Send fence repair may run under a stale URL.
  const queuedSource=await liveSource();
  if(!queuedSource.ok||queuedSource.conversation!==conv){
   if(typeof storageQueueDiagnostics!=='undefined')storageQueueDiagnostics.tabStateSourceRejections++;
   const error=new Error('CS3_TAB_STATE_SOURCE_CHANGED_OR_UNAVAILABLE');
   error.code='CS3_TAB_STATE_SOURCE_CHANGED_OR_UNAVAILABLE';throw error;
  }
  const snapshot=await (typeof cs3BoundedStorageGet==='function'?cs3BoundedStorageGet([SKEY,phraseDraftKey(id)],'tab-state'):chrome.storage.local.get([SKEY,phraseDraftKey(id)]));
  const all=snapshot[SKEY]||{},key=String(id),hasStoredTab=Object.prototype.hasOwnProperty.call(all,key);
  // Capture the complete tab map before any recovery, revoked implicit
  // consent or edited-settings journal mutates it. This is still inside the
  // same exclusive storage queue used by Send/STOP and HANDOFF.
  const tabsBefore=JSON.stringify(all);
  let state=hasStoredTab?all[key]:await freshTab();
  // Fresh Chrome tab IDs lose the old physical-tab settings. Recover only
  // the matching conversation's controls; keep the NEW tab disabled.
  if(!hasStoredTab&&conv){
   const ledger=(await read(CKEY,{}))[conv];
   const recovered=await conversationSettingsRecord(id,conv,all,ledger);
   if(recovered){state={...state,settings:applyPhraseDraft({settings:state.settings},recovered).settings};
    all[key]=state;
   }
  }
  // Persist the OFF state before returning any authorization-capable state.
  // An in-flight clicked claim remains as a durable duplicate-send fence.
  const revoked=implicitHandoffAutoContinue(state);
  if(revoked){state=revokeImplicitHandoffAutoContinue(state);all[key]=state;}
  // Apply latest user-edited settings before any canonical state is returned.
  // This also repairs a popup that closed before its full-settings message ran.
  const journalApplied=applyPhraseDraft({settings:state.settings},snapshot[phraseDraftKey(id)]).settings;
  const journalChanged=JSON.stringify(normalizedSettings(state.settings))!==JSON.stringify(journalApplied);
  if(journalChanged){
   // Editing TEXT invalidates only an unclaimed countdown. Re-arm for a
   // completed reply using the new text, never reuse an old deadline.
   const changedText=journalApplied.phrase!==normalizedSettings(state.settings).phrase;
   state={...state,settings:journalApplied,
    pending:changedText&&state.pending&&!state.pending.claimedAt?null:state.pending};
   all[key]=state;
  }
  if(!conv){
   const beforeReturn=await liveSource();
   if(!beforeReturn.ok||beforeReturn.conversation!==conv){
    if(typeof storageQueueDiagnostics!=='undefined')storageQueueDiagnostics.tabStateSourceRejections++;
    const error=new Error('CS3_TAB_STATE_SOURCE_CHANGED_OR_UNAVAILABLE');
    error.code='CS3_TAB_STATE_SOURCE_CHANGED_OR_UNAVAILABLE';throw error;
   }
   if(revoked||journalChanged)await write(SKEY,all);
   return applyPhraseDraft(mergedTab(state,null,null),snapshot[phraseDraftKey(id)]);
  }
  const ledgers=await read(CKEY,{});
  // Record CKEY before initializeLedger(), pre-click fence repair and carry
  // migration, including in-place changes made by these helpers.
  const ledgersBefore=JSON.stringify(ledgers);
  let ledgerChanged=!!initializeLedger(ledgers,all,conv)||revoked||journalChanged||(!hasStoredTab&&!!all[key]);
  const appliedCarry=await applySubmittedCarry(all,ledgers,id,conv);
  if(appliedCarry){ledgerChanged=true;state=all[key];}

  const ledger=ledgers[conv];
  if(resolveProvenPreclickFence(ledger))ledgerChanged=true;
  // A pre-0.3.69 HANDOFF can be SUBMITTED in cs3:handoff while its
  // conversation ledger still says "prepared". Repair this without deleting
  // the permanent record or allowing fresh continuation messages in the old chat.
  if(ledger.handoff?.conversation===conv&&!ledger.handoff.completedAt){
   const workflow=await cs3WorkflowSummaryFor(conv,ledger.handoff.preparedAt);
   if(workflow?.conversation===conv&&workflow.phase==='submitted'&&Number.isFinite(workflow.sentAt)){
    ledger.handoff={...ledger.handoff,completedAt:workflow.sentAt};
    ledgerChanged=true;
   }
  }
  if(recordLegacyRunPreference(ledger,all,conv))ledgerChanged=true;
  if(ledger.handoff?.conversation===conv&&!ledger.handoff.completedAt){
   const workflow=await cs3WorkflowSummaryFor(conv,ledger.handoff.preparedAt);
   if(workflow?.conversation===conv&&workflow.phase==='failed'&&
      (ledger.handoff.phase!=='failed'||ledger.handoff.error!==(workflow.error||''))){
    ledger.handoff={...ledger.handoff,phase:'failed',error:workflow.error||''};ledgerChanged=true;
   }
  }
  // v0.3.135: a NEW physical tab always starts OFF. A historical owner,
  // ledger preference or abandoned conversation must never implicitly enable
  // Auto Continue. A still-open stored tab retains its existing explicit setting.
  // A canonical repair can sit behind unrelated storage work. A snapshot of
  // the old conversation is NOT proof that this tab still owns it. Renew only
  // with fresh consent, a bounded live URL probe and no STOP/Pause veto.
  const changedWithoutHeartbeat=ledgerChanged;
  const previousOwnerSeenAt=ledger.ownerSeenAt;
  let renewedOwnerSeenAt=null;
  const stillOwnsSource=async()=>{
   if(userPausePendingTabs.has(id)||await emergencyStopped(id))return false;
   if(await cs3BoundedObserveConversation(id)!==conv)return false;
   // STOP can happen during the Chrome tab lookup itself.
   return !userPausePendingTabs.has(id)&&!(await emergencyStopped(id));
  };
  if(ledger.ownerTabId===id&&state.enabled&&!state.paused&&
     (!state.conversation||state.conversation===conv)&&
     Date.now()-(ledger.ownerSeenAt||0)>30000&&await stillOwnsSource()){
   renewedOwnerSeenAt=Date.now();
   ledger.ownerSeenAt=renewedOwnerSeenAt;
   ledgerChanged=true;
  }
  // In-flight tab navigation/STOP can occur during the first URL lookup.
  // Recheck directly before the durable commit. Other migration repairs
  // remain independently eligible for saving; an invalid lease does not.
  if(renewedOwnerSeenAt!==null&&!(await stillOwnsSource())){
   ledger.ownerSeenAt=previousOwnerSeenAt;
   renewedOwnerSeenAt=null;
   ledgerChanged=changedWithoutHeartbeat;
  }
  // A canonical repair is often CKEY-only (owner heartbeat) or SKEY-only
  // (phrase journal / tab settings). Do not rewrite the unrelated large map.
  // If both changed, keep ONE combined set() under the SAME exclusive lock.
  // Settings, carry and legacy repairs may have awaited many reads. Check
  // again before *any* canonical write OR a no-op success acknowledgement.
  // Unlike a heartbeat invalidation, a migrated Send fence is never guessed.
  const beforeCommit=await liveSource();
  if(!beforeCommit.ok||beforeCommit.conversation!==conv){
   if(typeof storageQueueDiagnostics!=='undefined')storageQueueDiagnostics.tabStateSourceRejections++;
   const error=new Error('CS3_TAB_STATE_SOURCE_CHANGED_OR_UNAVAILABLE');
   error.code='CS3_TAB_STATE_SOURCE_CHANGED_OR_UNAVAILABLE';throw error;
  }
  const tabsChanged=JSON.stringify(all)!==tabsBefore;
  const conversationsChanged=JSON.stringify(ledgers)!==ledgersBefore;
  if(tabsChanged||conversationsChanged){
   const changes={};
   if(tabsChanged)changes[SKEY]=all;
   if(conversationsChanged)changes[CKEY]=ledgers;
   const ioT0=Date.now();
   try{await chrome.storage.local.set(changes)}finally{if(typeof cs3NoteIo==='function')cs3NoteIo('set',Object.keys(changes).join('+'),ioT0)}
   if(typeof storageQueueDiagnostics!=='undefined'){
    if(tabsChanged&&conversationsChanged)storageQueueDiagnostics.tabStateDualKeyWrites=(storageQueueDiagnostics.tabStateDualKeyWrites||0)+1;
    else if(tabsChanged)storageQueueDiagnostics.tabStateTabsOnlyWrites=(storageQueueDiagnostics.tabStateTabsOnlyWrites||0)+1;
    else storageQueueDiagnostics.tabStateLedgersOnlyWrites=(storageQueueDiagnostics.tabStateLedgersOnlyWrites||0)+1;
   }
  }else{
   if(typeof storageQueueDiagnostics!=='undefined')storageQueueDiagnostics.tabStateNoopWritesAvoided=(storageQueueDiagnostics.tabStateNoopWritesAvoided||0)+1;
   if(typeof cs3RecordTabStateNoop==='function')cs3RecordTabStateNoop(id);
  }
  // A delayed storage acknowledgement might arrive after navigation/STOP.
  // Roll back ONLY the exact heartbeat stamp we wrote, inside this serial
  // transaction. Never erase send fences, another owner, or unrelated writes.
  let invalidatedAfterWrite=false;
  if(renewedOwnerSeenAt!==null&&!(await stillOwnsSource())){
   invalidatedAfterWrite=true;
   const persisted=await read(CKEY,{}),current=persisted[conv];
   if(current?.ownerTabId===id&&current.ownerSeenAt===renewedOwnerSeenAt){
    current.ownerSeenAt=previousOwnerSeenAt;
    await write(CKEY,persisted);
    ledger.ownerSeenAt=previousOwnerSeenAt;
   }
  }
  const result=applyPhraseDraft(mergedTab(state,ledger,conv),snapshot[phraseDraftKey(id)]);
  if(invalidatedAfterWrite)result.enabled=false;
  // Read-only operator guidance for a cross-tab send with an unknown outcome.
  // Never clear or loosen the durable send fence merely because it is displayed.
  if(!result.sendSafetyBlock){
   const other=Object.entries(all).find(([otherId,row])=>Number(otherId)!==id&&
    legacyConversation(row)===conv&&row?.pending?.conversation===conv&&!!row.pending.claimedAt);
   if(other)result.sendSafetyBlock={reason:'other-tab-unconfirmed',ownerTabId:Number(other[0])};
  }
  // v2.4.20: HKEY is the largest stored record; it only ever clears result.handoff, so
  // it is read only when there IS a handoff to reconcile.
  const workflow=result.handoff?await cs3WorkflowSummaryFor(conv,result.handoff.preparedAt):undefined;
  if(workflow&&!boundSource(workflow,id,conv))result.handoff=null;
  // A failed persistent STOP must never be displayed as ON and reconnected.
  if(await emergencyStopped(id))result.enabled=false;
  // A late HANDOFF lookup can finish after the tab navigated, even if the
  // prior canonical commit was properly authorized at that earlier time.
  // Reject stale success; never roll back a Send fence on this basis.
  const beforeReturn=await liveSource();
  if(!beforeReturn.ok||beforeReturn.conversation!==conv){
   if(typeof storageQueueDiagnostics!=='undefined')storageQueueDiagnostics.tabStateSourceRejections++;
   const error=new Error('CS3_TAB_STATE_SOURCE_CHANGED_OR_UNAVAILABLE');
   error.code='CS3_TAB_STATE_SOURCE_CHANGED_OR_UNAVAILABLE';throw error;
  }
  return result;
 },'tab-state-repair');
 cs3QueuedTabStateRuns.set(coalesceKey,queuedRun);
 const cleanupQueued=()=>{if(cs3QueuedTabStateRuns.get(coalesceKey)===queuedRun)cs3QueuedTabStateRuns.delete(coalesceKey)};
 queuedRun.then(cleanupQueued,cleanupQueued);
 return queuedRun;
}
async function change(id,fn,activationAction=null,priority=false,queueLabel='state-change'){
 // Named callback lets diagnostics identify the hot CLAIM path without changing
 // the legacy prioritized change() call contract. No user content is logged.
 const safeQueueLabel=fn.name==='autoContinueClaim'?'auto-continue-claim':queueLabel;
 // The live worker always provides the bounded helper. Isolated historical
 // tests that evaluate only change() supply currentConversation() directly.
 const liveSource=()=>typeof cs3BoundedChangeConversation==='function'?
  cs3BoundedChangeConversation(id):currentConversation(id).then(conversation=>({ok:true,conversation}));
 const initial=await liveSource();
 if(!initial.ok){const error=new Error('CS3_CHANGE_SOURCE_UNAVAILABLE');error.code='CS3_CHANGE_SOURCE_UNAVAILABLE';throw error}
 const conv=initial.conversation;
 return (priority?serializedObservation:serialized)(async()=>{
  // Fetch the canonical tab and conversation snapshots together.
  // Keep the user-edited phrase journal as a later, fresh read: it may change
  // while recovery/ownership awaits Chrome, and must never be overwritten.
  const canonical=await (typeof cs3BoundedStorageGet==='function'?cs3BoundedStorageGet([SKEY,CKEY],'canonical-ledger'):chrome.storage.local.get([SKEY,CKEY]));
  const all=canonical[SKEY]||{},ledgers=canonical[CKEY]||{},key=String(id);
  // change() is used for rejected/stale Send claims as well as real updates.
  // Previously *every* rejected command rewrote the full tabs + conversations
  // records and stalled the global atomic queue. Snapshot the canonical JSON
  // before the callback so even in-place mutations of a ledger or sibling tab
  // remain visible and always persist. Comparing within this exclusive lane
  // never releases the Send lock or races another transaction.
  // Keep separate canonical snapshots. A tab-only edit must not rewrite
  // the complete per-conversation ledger (and vice versa). Both keys are
  // still committed together in ONE Chrome set when both change.
  // Capture before any in-place mutation by initializeLedger()/callbacks.
  const tabsBefore=JSON.stringify(all);
  const ledgersBefore=JSON.stringify(ledgers);
  let stored=all[key]??await freshTab();
  if(conv){
   initializeLedger(ledgers,all,conv);
   if(!all[key]){
    const recovered=await conversationSettingsRecord(id,conv,all,ledgers[conv]);
    if(recovered)stored={...stored,settings:applyPhraseDraft({settings:stored.settings},recovered).settings};
   }
   await applySubmittedCarry(all,ledgers,id,conv);
  }
  const draft=await read(phraseDraftKey(id),null);
  const previous=applyPhraseDraft(mergedTab(stored,conv?ledgers[conv]:null,conv),draft);
  const next=await fn({...previous},{ledger:conv?ledgers[conv]:null,all,conversation:conv});
  // A caller may decide the activation reason from the outcome (null: none),
  // so a declined control leaves the earlier reason in place.
  const activation=typeof activationAction==='function'?activationAction(next):activationAction;
  if(await emergencyStopped(id)&&!['user-enabled','user-resumed'].includes(activation))next.enabled=false;
  // Pause all's mark (13-shortcuts.js) means "paused by Pause all and not
  // touched since". Any transaction that leaves the tab unpaused, off or in
  // another conversation ends it, so Resume all can never lift another pause.
  if(next.pausedByAll!==undefined&&(next.paused!==true||next.enabled!==true||!conv||next.pausedByAll!==conv))
   delete next.pausedByAll;
  if(activation){
   next.activationReason=activation;
   next.activationAt=Date.now();
  }
  const {count,segmentCount:nextSegmentCount,lastDone,deliveryRetry,errorContinue,securityRetry,handoff,ownerTabId,sendSafetyBlock,conversation,recoveryAppliedAt,migratedLegacyCount,...local}=next;
  // No conversation: never carry an old conversation's counter to another chat.
  all[key]={...local,count:conv?count:0,lastDone:conv?lastDone:null,
   conversation:conv,deliveryRetry:conv?deliveryRetry:null};
  if(conv){
   const ledger=ledgers[conv];
   // Ordinary tab status/settings writes MUST NOT overwrite another tab's count.
   // Only an actual confirmed +1 continuation advances the shared ledger.
   // Local reset/restore modifies only counterOffset (not COUNT or the ledger).
   if(Number.isInteger(count)&&count!==previous.count &&
      next.counterOffset===previous.counterOffset &&
      next.counterScopeConversation===previous.counterScopeConversation){
    const delta=count-previous.count;
    isolateOtherTabCounts(all,conv,id,delta);
    ledger.count=Math.max(0,ledger.count+delta);
   }
   if(Number.isInteger(nextSegmentCount)&&nextSegmentCount!==previous.segmentCount)
    ledger.segmentCount=Math.max(0,segmentCount(ledger)+(nextSegmentCount-previous.segmentCount));
   ledger.lastDone=lastDone??null;
   ledger.deliveryRetry=deliveryRetry??null;
   ledger.errorContinue=errorContinue??null;
   ledger.securityRetry=securityRetry??null;
   if(activation){
    ledger.desiredEnabled=!!next.enabled;
    ledger.desiredReason=activation;
    ledger.desiredChangedAt=Date.now();
   }
  }
  // Recheck the physical source *after* queued storage/migration work and
  // immediately before any canonical write OR a no-op acknowledgement.
  // A tab can navigate while this transaction waits. Never apply the old
  // conversation ledger to a different physical page; even a timeout must
  // not be interpreted as a valid temporary/new conversation.
  const atCommit=await liveSource();
  if(!atCommit.ok||atCommit.conversation!==conv){
   if(typeof storageQueueDiagnostics!=='undefined')
    storageQueueDiagnostics.changeSourceCommitRejections++;
   const error=new Error('CS3_CHANGE_SOURCE_CHANGED_OR_UNAVAILABLE');
   error.code='CS3_CHANGE_SOURCE_CHANGED_OR_UNAVAILABLE';
   throw error;
  }
  const tabsChanged=JSON.stringify(all)!==tabsBefore;
  const ledgersChanged=JSON.stringify(ledgers)!==ledgersBefore;
  if(!tabsChanged&&!ledgersChanged){
   // Stale/denied Send actions never rewrite anything.
   if(typeof storageQueueDiagnostics!=='undefined')storageQueueDiagnostics.changeNoopWritesAvoided++;
   return mergedTab(all[key],conv?ledgers[conv]:null,conv);
  }
  // One atomic API call for both modified keys, retaining existing ordering
  // and late-write safety. Never split a dual-key transaction into two SETs.
  const changed={};
  if(tabsChanged)changed[SKEY]=all;
  if(ledgersChanged)changed[CKEY]=ledgers;
  await chrome.storage.local.set(changed);
  if(typeof storageQueueDiagnostics!=='undefined'){
   if(tabsChanged&&ledgersChanged)storageQueueDiagnostics.canonicalDualKeyWrites=(storageQueueDiagnostics.canonicalDualKeyWrites||0)+1;
   else if(tabsChanged)storageQueueDiagnostics.canonicalTabsOnlyWrites=(storageQueueDiagnostics.canonicalTabsOnlyWrites||0)+1;
   else storageQueueDiagnostics.canonicalLedgersOnlyWrites=(storageQueueDiagnostics.canonicalLedgersOnlyWrites||0)+1;
  }
  return mergedTab(all[key],conv?ledgers[conv]:null,conv);
 },safeQueueLabel);
}
// Migrate old tab counters at worker startup *before* any tab removal event
// has a chance to delete their legacy rows. Existing ledgers always win.
const legacyMigrationReady=serialized(async()=>{
 const all=await read(SKEY,{}),ledgers=await read(CKEY,{});
 let changed=false;
 for(const row of Object.values(all)){
  // Preserve every saved phrase verbatim, including historical Hebrew values.
  const conv=legacyConversation(row);
  if(!conv)continue;
  if(initializeLedger(ledgers,all,conv))changed=true;
  if(recordLegacyRunPreference(ledgers[conv],all,conv))changed=true;
 }
 if(changed)await write(CKEY,ledgers);
}).catch(e=>log('legacy migration failed',String(e)));
// A foreign-owner tab lookup is READ-ONLY, but Chrome can occasionally leave
// chrome.tabs.get() unresolved. Never let that read hold the one canonical
// storage transaction lane indefinitely. On timeout or unexpected API errors
// ownership stays blocked; only a proven closed tab can be taken over.
// A late tab result has no persistent side effects and cannot authorize Send.
async function cs3BoundedOwnerTabLookup(ownerId,timeoutMs=2500){
 let timer=null;
 try{
  const result=await Promise.race([
   Promise.resolve().then(()=>chrome.tabs.get(ownerId)).then(
    tab=>typeof tab?.url==='string'&&tab.url?{status:'found',tab}:{status:'unavailable'},
    err=>({status:/no tab with id|tab not found|no such tab/i.test(String(err?.message||err))?'missing':'unavailable'})
   ),
   new Promise(resolve=>{timer=setTimeout(()=>resolve({status:'timeout'}),timeoutMs)})
  ]);
  // Numeric-only diagnostics: no URLs, tab IDs or message contents.
  if(typeof storageQueueDiagnostics!=='undefined'){
   if(result.status==='timeout')storageQueueDiagnostics.ownerLookupTimeouts++;
   else if(result.status==='unavailable')storageQueueDiagnostics.ownerLookupErrors++;
  }
  return result;
 }finally{if(timer!==null)clearTimeout(timer)}
}
// Only one active owner per conversation may schedule, click Send, or click Retry.
// Owners survive ordinary tab reloads, but stale/closed tabs cannot hold the lock.
async function claimConversation(id,conv,priority=false){
 // Ownership claims must not hold the serialized storage lane while an
 // unresolved Chrome tab URL read hangs. Use the SAME read-only, bounded
 // source check as observations. Legacy isolated harnesses which load just
 // this function may supply currentConversation() for compatibility.
 const claimSourceConversation=()=>typeof cs3BoundedObserveConversation==='function'?
  cs3BoundedObserveConversation(id):currentConversation(id);
 const actual=await claimSourceConversation();
 if(!conv||actual!==conv)return {ok:false,error:'conversation-url-mismatch'};
 return (priority?serializedObservation:serialized)(async()=>{
  // The URL may have changed while this claim waited in the shared queue.
  // Never claim the previous conversation from a newly navigated tab.
  if(userPausePendingTabs.has(id)||await emergencyStopped(id))
   return {ok:false,error:'source-stopped-or-paused'};
  if(await claimSourceConversation()!==conv)
   return {ok:false,error:'conversation-url-mismatch'};
  // One canonical snapshot prevents two serial Chrome-storage reads while
  // retaining the single exclusive write lane for ownership and send fences.
  const canonical=await (typeof cs3BoundedStorageGet==='function'?cs3BoundedStorageGet([SKEY,CKEY],'canonical-ledger'):chrome.storage.local.get([SKEY,CKEY]));
  const all=canonical[SKEY]||{},ledgers=canonical[CKEY]||{};
  const ownerLedgerInitialized=!!initializeLedger(ledgers,all,conv);
  const ledger=ledgers[conv],me=all[String(id)];
  // A physical tab may retain a stored enabled flag from another chat.
  // mergedTab() already refuses that flag; ownership must do the same.
  if(!me?.enabled||me.paused||(me.conversation&&me.conversation!==conv))
   return {ok:false,error:'not-enabled'};
  // A closed source tab can no longer report whether a previously clicked
  // prompt was delivered. Keep this fence in the shared conversation ledger.
  if(ledger.uncertainCrossTabSend)return {ok:false,error:'conversation-unconfirmed-send-from-closed-tab'};
  // STOP, Disable and tab removal must not let a second open tab submit while
  // a claimed Send from the same conversation remains unresolved.
  const foreignClaim=Object.entries(all).find(([otherId,row])=>Number(otherId)!==id&&
   legacyConversation(row)===conv&&row?.pending?.conversation===conv&&!!row.pending.claimedAt);
  if(foreignClaim)return {ok:false,error:'conversation-send-in-flight-another-tab',ownerTabId:Number(foreignClaim[0])};
  if(ledger.ownerTabId!==null&&ledger.ownerTabId!==id){
   // Fail closed on an indeterminate lookup: the other tab could still be
   // active or have an unresolved send. Do not treat a timeout as a closed tab.
   const ownerLookup=typeof cs3BoundedOwnerTabLookup==='function'?
    await cs3BoundedOwnerTabLookup(ledger.ownerTabId):
    await chrome.tabs.get(ledger.ownerTabId).then(tab=>({status:'found',tab}),()=>({status:'missing'}));
   if(ownerLookup.status==='timeout'||ownerLookup.status==='unavailable')
    return {ok:false,error:'foreign-owner-lookup-unavailable'};
   const ownerAlive=ownerLookup.status==='found'&&
    conversationFromUrl(ownerLookup.tab.url)===conv&&!!all[String(ledger.ownerTabId)]?.enabled;
   // A stale heartbeat cannot release ownership while the previous tab has
   // an attempted send with an unknown outcome. That claim is a durable
   // once-only fence and must not be bypassed from a duplicate tab.
   const previousPending=all[String(ledger.ownerTabId)]?.pending;
   const uncertainSend=previousPending?.conversation===conv&&!!previousPending.claimedAt;
   if(ownerAlive && (Date.now()-(ledger.ownerSeenAt||0)<180000 || uncertainSend))
    return {ok:false,error:uncertainSend?'conversation-send-in-flight-another-tab':'conversation-active-in-another-tab',ownerTabId:ledger.ownerTabId};
  }
  // An owner lookup can await Chrome for many seconds. Re-check the live
  // tab and immediate STOP/Pause veto *after* every asynchronous lookup and
  // directly before the durable ownership write.
  if(userPausePendingTabs.has(id)||await emergencyStopped(id))
   return {ok:false,error:'source-stopped-or-paused'};
  if(await claimSourceConversation()!==conv)
   return {ok:false,error:'conversation-url-mismatch'};
  // A still-fresh, already durable lease for THIS source needs no repeated
  // full-conversation-ledger write. The canonical STOP/Pause, consent, foreign
  // claimed Send, uncertain delivery and live source checks above all run
  // even on this read-only acknowledgement. Never skip a new ledger migration,
  // takeover or old lease renewal; the 25s heartbeat remains responsible for
  // keeping otherwise idle ownership alive.
  const existingOwnerLeaseAge=Date.now()-Number(ledger.ownerSeenAt);
  if(!ownerLedgerInitialized&&ledger.ownerTabId===id&&
     Number.isFinite(ledger.ownerSeenAt)&&ledger.ownerSeenAt>0&&
     Number.isFinite(existingOwnerLeaseAge)&&existingOwnerLeaseAge>=0&&
     existingOwnerLeaseAge<25000){
   // A STOP, Pause or navigation can occur while the final read-only URL
   // lookup is pending. Mirror the post-write acknowledgement's independent
   // live-source checks before returning success; no new Send is authorized.
   if(userPausePendingTabs.has(id)||await emergencyStopped(id)||
      await claimSourceConversation()!==conv||userPausePendingTabs.has(id)||
      await emergencyStopped(id))
    return {ok:false,error:'owner-lease-source-changed-before-ack'};
   if(typeof storageQueueDiagnostics!=='undefined')
    storageQueueDiagnostics.ownerClaimRecentNoopWritesAvoided++;
   return {ok:true};
  }
  const ownerSeenAt=Date.now();
  ledger.ownerTabId=id;ledger.ownerSeenAt=ownerSeenAt;
  await write(CKEY,ledgers);
  // A late storage acknowledgement must never grant Send. If the source
  // navigated/stopped during Chrome's write, remove only our exact ownership
  // stamp in the same serialized lane. Never remove another owner's claim or
  // any durable clicked/uncertain-send fence.
  if(userPausePendingTabs.has(id)||await emergencyStopped(id)||
     await claimSourceConversation()!==conv){
   const fresh=await read(CKEY,{}),row=fresh[conv];
   if(row?.ownerTabId===id&&row.ownerSeenAt===ownerSeenAt){
    row.ownerTabId=null;row.ownerSeenAt=0;
    await write(CKEY,fresh);
   }
   return {ok:false,error:'owner-write-completed-after-source-changed'};
  }
  return {ok:true};
 },'claim-conversation-owner');
}
async function releaseConversationOwner(id){return serialized(async()=>{
 const ledgers=await read(CKEY,{});let changed=false;
 for(const ledger of Object.values(ledgers))if(ledger.ownerTabId===id){ledger.ownerTabId=null;ledger.ownerSeenAt=0;changed=true}
 if(changed)await write(CKEY,ledgers);
});}
// The DIL renderer can add citations or paragraphs after the initial observation.
// Only identify the *same* assistant answer using a stable 96-character prefix.
// A different answer, previously claimed send, or a changed conversation must not be rebound.
const signaturePrefix=s=>{
 if(typeof s!=='string')return null;
 const match=/^[^|]+\|[^|]*\|[0-9]+\|/.exec(s);
 return match?s.slice(match[0].length,match[0].length+96):null;
};
const sameAssistantAnswer=(oldSignature,newSignature)=>{
 const a=signaturePrefix(oldSignature),b=signaturePrefix(newSignature);
 return !!a&&!!b&&a.length===96&&b.length===96&&a===b;
};

// v2.4.48: DEBUG v2.4.47 (captured while stuck) showed 43 'tab-state-repair' jobs holding the EXCLUSIVE storage lane for
// 110 s (102 s of queue wait, single jobs up to 31 s), chrome.tabs.get taking up to 30 s, 44 timed-out CS3_STATE polls and the
// page showing "Blocked. connection unavailable". The callers were the 30 s alarm sweep, ping()/ensureContent() and
// tabs.onUpdated: each ran the HEAVY serialized tabState() repair for every ChatGPT tab, and every sweep re-queued them
// behind the previous one. They only need "is this tab enabled?". This read-only, bounded helper answers that without
// taking the exclusive lane. Returns null when the state cannot be read now (callers must fail safe, never guess).
async function cs3LightTabEnabled(id){
 try{const s=await fastTabState(id,{skipOwnerHeartbeat:true});return s&&typeof s==='object'?s:null}
 catch(_e){return null}
}
