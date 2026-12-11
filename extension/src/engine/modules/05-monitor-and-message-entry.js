'use strict';
async function ping(id){
 const connection=await ensureContent(id);
 if(!connection.ok){
  if(isMissingChromeTab(connection.error)){await pruneClosedTab(id);return}
  log('tab unavailable',id,connection.error);return;
 }
 try{await cs3SendBoundTabMessage(id,{type:'CS3_CHECK'})}
 catch(e){
  if(isMissingChromeTab(e)){await pruneClosedTab(id);return}
  log('check failed',id,String(e));
 }
}
// Every Pause moves its tab's pause epoch. A Resume or Enable remembers the
// epoch it arrived at, before any await: a Pause that arrives after it wins.
// Such a Resume or Enable stands down inside its own transaction (06), and
// never lifts that Pause's Send veto.
const tabPauseEpoch=new Map(),controlArrivalEpoch=new WeakMap();
function pausedSinceArrival(msg,id){
 const e=controlArrivalEpoch.get(msg);
 return e!==undefined&&(tabPauseEpoch.get(id)||0)!==e;
}
async function incoming(msg,sender){
 if(msg?.type==='CS3_I18N_LOAD_LANGUAGE'){
  const tab=sender?.tab;
  const name=msg.language;
  const script=typeof name==='string'&&Object.hasOwn(LAZY_LOCALE_FILES,name)?LAZY_LOCALE_FILES[name]:null;
  if(!script||!Number.isInteger(tab?.id)||sender.frameId!==0||
     !/^https:\/\/chatgpt\.com(?:\/|$)/.test(String(sender.url||tab.url||'')))
   return {ok:false,error:'locale-load-not-authorized'};
  try{
   const identity=await cs3VerifyContentSender(tab.id,sender);
   if(!identity.ok)return {ok:false,error:identity.error};
   // ISOLATED world shares the extension-owned dictionary with the content
   // script; MAIN-world script tags cannot safely do that. Where possible
   // target the same document that requested this language.
   const target=identity.documentId?{tabId:tab.id,documentIds:[identity.documentId]}:
    {tabId:tab.id,frameIds:[0]};
   await chrome.scripting.executeScript({target,files:[script],world:'ISOLATED'});
   return {ok:true,language:name};
  }catch(_e){return {ok:false,error:'locale-load-failed'};}
 }
 if(msg.type==='CS3_PRIVACY_STATUS'||msg.type==='CS3_PRIVACY_DELETE_SAVED'){
  if(!isPrivacyPopup(sender))return {ok:false,error:'extension-popup-only'};
  return msg.type==='CS3_PRIVACY_STATUS'?{ok:true,...await privacyDataSummary()}:await deleteSavedPrivacyCopies();
 }
const id=sender.tab?.id??msg.tabId;if(!Number.isInteger(id))return {ok:false,error:'tab-required'};
 const pauseEpochAtArrival=tabPauseEpoch.get(id)||0;
 if(msg.type==='CS3_RESUME'||msg.type==='CS3_ENABLE'){
  // A keyboard shortcut (13-shortcuts.js) arrived when its key was pressed.
  const shortcut=typeof relayInternalSender==='function'&&relayInternalSender(sender);
  controlArrivalEpoch.set(msg,shortcut&&Number.isInteger(msg.pressEpoch)?msg.pressEpoch:pauseEpochAtArrival);
 }
 // Independent, read-only queue diagnosis: never await a potentially hung
 // Chrome storage transaction, document probe, or conversation state here.
 // Limited to the extension's own popup; no user content is included.
 if(msg.type==='CS3_QUEUE_HEALTH'){
  if(!isPrivacyPopup(sender))return {ok:false,error:'extension-popup-only'};
  return {ok:true,storageQueueProbe:storageQueueProbe()};
 }
 // A popup can stay open while ChatGPT SPA-navigates to another /c/ URL.
 // For any popup mutation, require a browser-generated main-frame document
 // identity captured at click time, plus the route at that same instant.
 // Do not conflate this page conversation with HANDOFF's source conversation.
 if(!sender.tab&&isPrivacyPopup(sender)){
  const popupReadOnly=new Set(['CS3_STATE','CS3_PASSIVE_DIAG','CS3_DEBUG',
   'CS3_HANDOFF_STATUS','CS3_HANDOFF_BLOCKER_GET',
   'CS3_HANDOFF_SOURCE_PREFLIGHT',
   'CS3_HANDOFF_STATS',
   'CS3_BETA_STATUS','CS3_RESUME_AT_STATUS',
   'CS3_PRIVACY_STATUS','CS3_PRIVACY_DELETE_SAVED','CS3_NIGHT_TRACE']);
  if(!popupReadOnly.has(msg.type)){
   if(!Object.hasOwn(msg,'pageConversation')||
      !(msg.pageConversation===null||cs3V2ValidConversation(msg.pageConversation))||
      !Object.hasOwn(msg,'popupDocumentId')||
      !(msg.popupDocumentId===null||cs3DocumentId(msg.popupDocumentId)))
    return {ok:false,error:'popup-document-binding-required'};
   const bound=await cs3VerifyDocument(id,msg.pageConversation,msg.popupDocumentId);
   if(!bound.ok)return {ok:false,error:'popup-source-document-or-conversation-changed'};
  }
 }

 // A keyboard shortcut's Start or Resume names the conversation the tab showed
 // when the key was pressed; it is held to it like a popup command.
 if(typeof relayInternalSender==='function'&&relayInternalSender(sender)&&Object.hasOwn(msg,'pageConversation')){
  if(!(msg.pageConversation===null||cs3V2ValidConversation(msg.pageConversation)))return {ok:false,error:'shortcut-conversation-invalid'};
  const bound=await cs3VerifyDocument(id,msg.pageConversation,null);
  if(!bound.ok)return {ok:false,error:'shortcut-conversation-changed'};
 }

 // SmartContinue-owned popup commands (src/smartcontinue/engine/timing.js),
 // after the popup document binding above. Popup-only.
 if(typeof msg.type==='string'&&msg.type.startsWith('CS3_SC_'))
  return typeof scIncoming==='function'?scIncoming(msg,sender):{ok:false,error:'unsupported-smartcontinue-command'};
 // A late callback from a document that navigated away must never change
 // continuation/HANDOFF state in a new document of the same physical tab.
 // Read-only status queries need no extra scripting round-trip. All
 // content-originating state changes, Send claims and HANDOFF preparations do.
 const passiveContentRequests=new Set(['CS3_STATE','CS3_PASSIVE_DIAG',
  'CS3_HANDOFF_STATUS','CS3_NIGHT_TRACE','CS3_RESUME_AT_BADGE_STATUS']);
 if(sender.tab&&typeof msg.type==='string'&&msg.type.startsWith('CS3_')&&
    !passiveContentRequests.has(msg.type)&&msg.type!=='CS3_BETA_CAPTURE'){
  const proof=await cs3VerifyBoundContentMutation(id,sender,msg);
  // v2.4.61: a failed live-identity PROBE (executeScript/tabs.get timeout while the fresh chat is
  // still loading, SPA route race) proves nothing about the sender. Mark it retryable so a HANDOFF
  // draft retries within its 90 s window instead of failing terminally. Nothing is authorized.
  if(!proof.ok)return {ok:false,error:proof.error,
   ...(proof.detail?{detail:proof.detail}:{}),
   ...(proof.transient===true||['document-identity-unavailable','document-route-race','document-not-chatgpt-main-frame']
    .includes(proof.error)?{retryable:true}:{})};
 }

 if(msg.type==='CS3_HANDOFF_STATS'){
  if(!isPrivacyPopup(sender))return {ok:false,error:'extension-popup-only'};
  return cs3HandoffStatistics(id);
 }
 // Editing changes only the verified worker-owned prompt or source-conversation
 // exclusion policy. It never issues navigation/Send or invents source evidence.
 const handoffEditor=await cs3HandleHandoffEditorMessage(msg,sender,id);
 if(handoffEditor!==undefined)return handoffEditor;
 // V2 context and carry settings are observational only; they cannot authorize Send.
 const beta=await cs3HandleV2Message(msg,sender,id);if(beta!==undefined)return beta;
 if(msg.type==='CS3_NIGHT_TRACE')return cs3NightContentTelemetry(msg,sender);
 // Pause must fence new Send authorizations immediately, not after an older
 // storage transaction. A timed-out Pause stays fail-closed until Resume.
 if(msg.type==='CS3_PAUSE'){userPausePendingTabs.add(id);tabPauseEpoch.set(id,(tabPauseEpoch.get(id)||0)+1)}
 if(userPausePendingTabs.has(id)&&['CS3_SEND_NOW','CS3_CLAIM','CS3_CLAIM_EXACT_DRAFT_NOW','CS3_MARK_CLICKED','CS3_CLAIM_DELIVERY_RETRY','CS3_CLAIM_ERROR_CONTINUE','CS3_MARK_ERROR_CONTINUE_CLICKED'].includes(msg.type))
  return {ok:false,error:'user-pause-pending'};
 // Fail closed after a STOP that could not be written durably. Read-only
 // status remains available; only an explicit, successfully saved ENABLE or
 // RESUME is allowed to release this hold.
 const emergencyControl=msg.type==='CS3_STOP'||msg.type==='CS3_ENABLE'||msg.type==='CS3_RESUME';
 const emergencyReadOnly=['CS3_RESUME_AT_STATUS','CS3_RESUME_AT_BADGE_STATUS','CS3_RESUME_AT_CANCEL','CS3_RESUME_AT_PAUSE','CS3_RESUME_AT_FINISH','CS3_STATE','CS3_PASSIVE_DIAG','CS3_DEBUG','CS3_HANDOFF_STATUS','CS3_HANDOFF_GET'].includes(msg.type);
 if(!emergencyControl&&!emergencyReadOnly&&await emergencyStopped(id))
  return {ok:false,error:'user-stop-safety-hold: no send or navigation permitted until a confirmed enable'};

 // Pause/Cancel of the one-shot deadline must veto an already waking alarm
 // before the first async storage read; the handler releases the veto after
 // its durable decision, including rejected/invalid requests.
 const urgentResumeAtHold=msg.type==='CS3_RESUME_AT_PAUSE'||msg.type==='CS3_RESUME_AT_CANCEL';
 if(urgentResumeAtHold)resumeAtUserHold.add(id);
 let oneShot;
 try{oneShot=await cs3HandleResumeAtMessage(msg,sender,id)}
 finally{if(urgentResumeAtHold)resumeAtUserHold.delete(id)}
 if(oneShot!==undefined)return oneShot;
 // Ordered handlers preserve original fall-through behavior, including safety gates.
 const controls=await cs3HandleControlMessage(msg,sender,id);
 if(controls!==undefined){
  if(controls?.ok&&controls.state?.enabled===true&&controls.state.paused===false&&
     (msg.type==='CS3_RESUME'||(msg.type==='CS3_ENABLE'&&msg.enabled===true))&&
     (tabPauseEpoch.get(id)||0)===pauseEpochAtArrival)
   userPausePendingTabs.delete(id);
  return controls;
 }
 const continuing=await cs3HandleContinueMessage(msg,sender,id);
 if(continuing!==undefined)return continuing;
 const handoff=await cs3HandleHandoffMessage(msg,sender,id);
 if(handoff!==undefined)return handoff;
 const diagnosis=await cs3HandleDiagnosticMessage(msg,sender,id);
 if(diagnosis!==undefined)return diagnosis;
 return {ok:false,error:'unknown-command'};
}

