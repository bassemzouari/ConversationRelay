'use strict';
// Keyboard shortcuts (chrome.commands). The browser's own shortcuts page
// assigns and changes the keys; Relay adds no setting of its own.
//
// Each command runs the worker handler that the matching popup or page
// button runs, through incoming(), so every existing fence applies unchanged:
// the synchronous Pause veto, the emergency Stop hold, control intents, the
// one-use Send claim and the coexistence hold. A command never sends a
// message to ChatGPT by itself. Continue now is relayed to the page, which
// runs its own Continue now button's action only while that button is shown.
// The status model decides which control applies, as it does for the popup.
const RELAY_CHATGPT_URL=/^https:\/\/chatgpt\.com(?:\/|$)/;
const RELAY_UNSUPPORTED_URL=/^https:\/\/chatgpt\.com\/uc\//i;
// The sender these handlers pass to incoming(). Only this exact object may ask
// a control to mark (Pause all) or require (Resume all) Pause all's own pause;
// a message from a page or the popup never carries it.
const RELAY_SHORTCUT_SENDER=Object.freeze({relayShortcut:true});
function relayInternalSender(sender){return sender===RELAY_SHORTCUT_SENDER}
// What the tab looked like at the keypress, before any await: its
// conversation, the last control that took an intent, and its pause epoch.
// A Start or Resume carries this; the worker refuses it if another control
// came in between (relayStalePress) or the tab is no longer showing that
// conversation (the popup's document binding, 05-monitor-and-message-entry.js).
function relayPressBinding(id,url){
 // No URL means the conversation is unknown; it is then not compared.
 return {conversation:typeof url==='string'?conversationFromUrl(url)||null:undefined,intent:tabControlIntentNumbers.get(id)||0,
  epoch:typeof tabPauseEpoch!=='undefined'?tabPauseEpoch.get(id)||0:0};
}
function relayPressFields(t){
 const p=t.press;if(!p)return {};
 return {pressIntent:p.intent,pressEpoch:p.epoch,...(p.conversation!==undefined?{pageConversation:p.conversation}:{})};
}
function relayStalePress(msg,sender,id){
 return relayInternalSender(sender)&&Number.isInteger(msg.pressIntent)&&(tabControlIntentNumbers.get(id)||0)!==msg.pressIntent;
}
// A held key repeats its command: after the system's repeat delay (up to 1 s
// on Windows), then many times a second, and the browser cannot tell a repeat
// from a fresh press. Within this window of the previous event of the same
// shortcut (in the same tab, except Pause all), counted from that event or
// the end of its action, whichever is later, a shortcut may only stop or
// pause: it never starts, resumes or continues. A deliberate Stop right after
// Start therefore acts; so can a key held through the repeat delay after a
// Start or Resume, which then ends stopped or paused. The repeats never send;
// the first press is the popup's own Resume, remainder included.
const RELAY_COMMAND_REPEAT_MS=1200;
const relayCommandLastEvent=new Map(),relayCommandRunning=new Set(),relayCommandFollowUp=new Map();
// HANDOFF phases that its own Pause accepts: a countdown that may still send.
const RELAY_HANDOFF_COUNTING=['wait-foreground','wait-open','wait-send'];
// A HANDOFF opening its fresh chat, preparing its draft or sending cannot be
// paused at that moment; a shortcut never treats it as idle.
const RELAY_HANDOFF_IN_FLIGHT=['opening','drafting','sending'];
// The HANDOFF lookup finds a transfer by the tab's conversation, which can
// change while it sends (the fresh chat gets its own address). Any transfer
// this tab sends from or to that is in flight counts; unreadable is not idle.
async function relayTransferInFlight(id,h,phases=RELAY_HANDOFF_IN_FLIGHT){
 if(h===RELAY_HANDOFF_UNKNOWN||h&&phases.includes(h.phase))return true;
 try{
  const items=await read(HKEY,{});
  return Object.values(items).some(x=>x&&(x.sourceTabId===id||x.targetTabId===id)&&phases.includes(x.phase));
 }catch(_e){return true}
}
// For Resume all, checked before and inside its transaction: a HANDOFF of
// this tab that counts down or is in flight, or cannot be read, keeps the
// conversation paused.
async function relayHandoffBusy(id){
 let h;
 try{h=relayBoundHandoff(id,await relayLookupHandoff(id))}catch(_e){return true}
 return relayTransferInFlight(id,h,[...RELAY_HANDOFF_COUNTING,...RELAY_HANDOFF_IN_FLIGHT]);
}
// A HANDOFF lookup that failed: never read as "no HANDOFF".
const RELAY_HANDOFF_UNKNOWN=Object.freeze({phase:'unknown'});
// lookupHandoff answers null when the tab cannot be read; for a shortcut that
// is unknown, not "no HANDOFF", so the tab is probed first.
// One bounded tab read selects the HANDOFF; a read that fails or stalls
// throws.
// With an expected page conversation (the keypress's), a tab that shows
// another one has no HANDOFF of this keypress.
async function relayLookupHandoff(id,expected,timeoutMs=2500){
 let timer=null;
 try{
  const tab=await Promise.race([Promise.resolve().then(()=>chrome.tabs.get(id)),
   new Promise((_resolve,reject)=>{timer=setTimeout(()=>reject(new Error('handoff-tab-timeout')),timeoutMs)})]);
  if(typeof tab?.url!=='string'||!tab.url)throw new Error('handoff-tab-unreadable');
  if(expected!==undefined&&(conversationFromUrl(tab.url)||null)!==expected)return null;
  return await lookupHandoffInTab(id,tab,await read(HKEY,{}));
 }finally{clearTimeout(timer)}
}

function relayRoute(url){return RELAY_UNSUPPORTED_URL.test(String(url||''))?'unsupported':null}
// A counting HANDOFF's Pause, started as soon as its lookup answers (for
// Alt+Shift+H at the keypress, t.handoffPausing); otherwise sent now.
// Resolves to the worker's answer, or null when it failed.
// It names the transfer it was looked up for (h), which the handler checks.
function relayHandoffPause(t,h){
 const send=()=>incoming({type:'CS3_HANDOFF_PAUSE',tabId:t.id,...relayHandoffBinding(h)},RELAY_SHORTCUT_SENDER).catch(()=>null);
 return t.handoffPausing?t.handoffPausing.then(r=>r===undefined?send():r):send();
}
function relayHandoffBinding(h){return {expectedConversation:h.conversation,expectedTransfer:h.transferId??null}}
// The conversation of the keypress, for a single-tab Stop or Pause: the
// worker refuses it, as a popup command, if the tab shows another one.
function relayPageBinding(t){
 const p=t.press;
 return p&&p.conversation!==undefined?{pageConversation:p.conversation}:{};
}
async function relayTabSnapshot(id,url,handoffEarly){
 if(typeof url!=='string'){try{url=(await chrome.tabs.get(id)).url}catch(_e){return null}}
 if(!RELAY_CHATGPT_URL.test(url||''))return {id,chatgpt:false};
 // A HANDOFF that moved this tab to a fresh chat is not part of the
 // conversation's own state; read it as the HANDOFF controls do. It is read
 // alongside the state and awaited only where needed, so it never delays the
 // conversation's own Stop or Pause.
 const handoff=handoffEarly||Promise.resolve().then(()=>relayLookupHandoff(id)).then(h=>relayBoundHandoff(id,h),()=>RELAY_HANDOFF_UNKNOWN);
 let state;
 try{state=await fastTabState(id)}catch(_e){return {id,chatgpt:true,state:null,model:null,handoff}}
 const route=relayRoute(url);
 return {id,chatgpt:true,route,state,model:RelayStatus.derive(state,{route}),handoff};
}
// Short, unobtrusive confirmation. In a ChatGPT tab the chip shows it and
// refreshes at once; elsewhere the toolbar button shows a brief badge.
const relayFeedbackTimers=new Map();
async function relayFeedback(id,text,badge){
 if(!Number.isInteger(id))return;
 let delivered=false;
 try{
  const r=await chrome.tabs.sendMessage(id,{type:'RELAY_SHORTCUT_FEEDBACK',text},{frameId:0});
  delivered=r?.ok===true;
 }catch(_e){}
 if(delivered||!badge)return;
 try{
  await chrome.action.setBadgeBackgroundColor({tabId:id,color:'#2c4fd0'});
  await chrome.action.setBadgeText({tabId:id,text:badge});
  await chrome.action.setTitle({tabId:id,title:'Conversation Relay: '+text});
  // A newer confirmation replaces the older one's timer.
  clearTimeout(relayFeedbackTimers.get(id));
  relayFeedbackTimers.set(id,setTimeout(()=>{
   relayFeedbackTimers.delete(id);
   chrome.action.setBadgeText({tabId:id,text:''}).catch(()=>{});
   chrome.action.setTitle({tabId:id,title:chrome.runtime.getManifest().name}).catch(()=>{});
  },2500));
 }catch(_e){}
}
// The page's countdown and chip follow worker state on their own polls; ask
// the page to check now. Never injects into a tab that is off.
function relayRefreshPage(id){
 void cs3SendBoundTabMessage(id,{type:'CS3_CHECK'}).catch(()=>{});
}
const relayFailure=(prefix,r)=>prefix+(r?.error?': '+String(r.error).slice(0,80):'');

// Each handler returns null when a quick repeat (see above) would do more
// than stop or pause.
async function relayToggleConversation(t,quick){
 const {id,model}=t;
 if(quick&&!model.controls.stop)return null;
 if(model.controls.stop){
  const r=await incoming({type:'CS3_STOP',tabId:id,...relayPageBinding(t)},RELAY_SHORTCUT_SENDER);
  return r?.ok===false?relayFailure('Stop was not confirmed',r):'Relay off in this conversation';
 }
 if(model.controls.start){
  const r=await incoming({type:'CS3_ENABLE',enabled:true,tabId:id,...relayPressFields(t)},RELAY_SHORTCUT_SENDER);
  return r?.ok?'Relay on in this conversation':relayFailure('Relay did not start',r);
 }
 return model.title||'Relay is not available in this tab';
}
async function relayPauseResume(t,quick){
 const {id,model,state:s}=t;
 // While ChatGPT's security check holds a tab, it is paused either way; the
 // user's own pause is the one Resume lifts (as the popup offers both).
 const resume=s.securityHold?!!s.securityManualPause:!!s.paused;
 // A tab that is off may still carry a pause or security hold from an
 // earlier chat; only an enabled conversation has a Pause or Resume of its own.
 const on=s.enabled===true;
 if(on&&resume&&model.controls.resume){
  // A HANDOFF counting down beside the paused conversation is paused first;
  // the conversation stays paused.
  let h=await t.handoff;
  if(h===RELAY_HANDOFF_UNKNOWN){
   try{h=relayBoundHandoff(id,await relayLookupHandoff(id,t.press?.conversation))}catch(_e){return 'Relay stays paused · the HANDOFF could not be checked'}
  }
  if(h&&RELAY_HANDOFF_COUNTING.includes(h.phase)){
   const r=await relayHandoffPause(t,h);
   return r?.ok?'HANDOFF paused · resume it from the Relay popup':relayFailure('HANDOFF pause was not confirmed',r);
  }
  if(quick)return null;
  // Any transfer from or to this tab that counts down or is in flight, even
  // one the lookup does not see, keeps the conversation paused.
  if(await relayTransferInFlight(id,h,[...RELAY_HANDOFF_COUNTING,...RELAY_HANDOFF_IN_FLIGHT]))
   return 'HANDOFF in progress · Relay stays paused';
  const r=await incoming({type:'CS3_RESUME',tabId:id,...relayPressFields(t)},RELAY_SHORTCUT_SENDER);
  if(!r?.ok)return relayFailure('Resume was not confirmed',r);
  const next=RelayStatus.derive(r.state,{route:t.route});
  return next.phase==='countdown'?'Resumed · '+next.title:'Resumed';
 }
 if(on&&!resume&&model.controls.pause){
  const r=await incoming({type:'CS3_PAUSE',tabId:id,...relayPageBinding(t)},RELAY_SHORTCUT_SENDER);
  if(!r?.ok||r.state?.paused!==true)return relayFailure('Pause was not confirmed',r);
  relayRefreshPage(id);
  // A HANDOFF started by hand has its own consent and keeps counting after
  // the conversation's Pause: pause it too, or say that it still runs.
  let h;
  try{h=relayBoundHandoff(id,await relayLookupHandoff(id,t.press?.conversation))}catch(_e){return 'Paused · the HANDOFF could not be checked'}
  if(h&&RELAY_HANDOFF_COUNTING.includes(h.phase)){
   const hp=await relayHandoffPause(t,h);
   if(!hp?.ok)return 'Paused · the HANDOFF is still running';
  }else if(await relayTransferInFlight(id,h))return 'Paused · the HANDOFF is still running';
  return 'Paused · nothing is sent until you resume';
 }
 const other=await relayPauseOthers(t);
 if(other)return other;
 const h=await t.handoff;
 if(quick)return null;
 if(h?.phase==='paused')return 'HANDOFF paused · resume it from the Relay popup';
 if(model.phase==='limit')return 'Limit reached · raise the maximum to continue';
 if(model.phase==='off')return 'Relay is off in this conversation';
 return model.title||'Nothing to pause';
}
// A Resume at countdown and a HANDOFF are paused independently of the
// conversation: a manual HANDOFF can be started while a Resume at is
// scheduled, and neither read waits for the other or for the state read
// (the Resume at pause starts at the keypress, t.resumeAtPausing). Neither is
// ever resumed by a shortcut: resuming a HANDOFF renews its consent and
// timers, which only its own Resume does. Null when neither is running.
async function relayPauseOthers(t){
 const {id}=t;
 const resumeAtPausing=t.resumeAtPausing||relayPauseResumeAt(id);
 const h=await t.handoff;
 let handoff=null,handoffShort=null;
 if(h===RELAY_HANDOFF_UNKNOWN){handoff='The HANDOFF could not be checked · use the Relay popup';handoffShort='HANDOFF not checked'}
 else if(h&&RELAY_HANDOFF_COUNTING.includes(h.phase)){
  const r=await relayHandoffPause(t,h);
  handoff=r?.ok?'HANDOFF paused · resume it from the Relay popup':relayFailure('HANDOFF pause was not confirmed',r);
  handoffShort=r?.ok?'HANDOFF paused':'HANDOFF pause not confirmed';
 }else if(await relayTransferInFlight(id,h)){handoff='HANDOFF in progress · it cannot be paused right now';handoffShort='HANDOFF still running'}
 const resumeAt=await resumeAtPausing;
 if(resumeAt!==null){
  const text=resumeAt?'Resume at paused':'Resume at pause was not confirmed';
  return handoff?text+' · '+handoffShort:resumeAt?text+' · resume it on its countdown':text;
 }
 return handoff;
}
async function relayContinueNow(t,quick){
 const {id,model}=t;
 if(quick)return null;
 if(model.phase==='paused')return 'Paused · resume first';
 if(model.phase==='off')return 'Relay is off in this conversation';
 if(!['countdown','composer','watching','verification'].includes(model.phase)||!t.state.conversation)return 'Nothing to continue yet';
 // The page acts only for this conversation and reply, and only while its
 // own Continue now button is shown.
 let r;
 try{r=await cs3SendBoundTabMessage(id,{type:'RELAY_SHORTCUT_CONTINUE_NOW',
  conversation:t.state.conversation,signature:t.state.pending?.signature||null})}
 catch(_e){return 'Continue now is not available in this tab'}
 if(r?.ok)return 'Continuing now';
 return r?.error==='continue-now-unavailable'?'Continue now is not available right now':relayFailure('Not sent',r);
}
// Pause all pauses every conversation that is running, and every HANDOFF
// counting down in its own tab, with the same controls the popup uses. Each
// tab is fenced as soon as its own state is read, so a slow tab never delays
// another. The worker marks each conversation it paused (pausedByAll) in the
// same transaction; any later control on that tab removes the mark.
// When nothing is running, the press is Resume all: it resumes only marked
// conversations, from the full delay. The worker checks the mark again when
// it commits, so a tab the user resumed, paused, stopped or moved to another
// conversation in the meantime stays as it is. Resume all never resumes a
// HANDOFF: a paused HANDOFF waits for its own Resume, in its own tab.
function relayBoundHandoff(id,h){return h&&h.sourceTabId===id&&(h.targetTabId==null||h.targetTabId===id)?h:null}
// Paused by the user, not only by a security check that may clear by itself.
const relayUserPaused=s=>s?.paused===true&&(!s.securityHold||!!s.securityManualPause);
// A Resume at countdown (12-resume-at.js) runs with Auto Continue off. A
// shortcut pauses it once its countdown has started; it never resumes one.
// Returns null when no countdown runs, else whether the pause was confirmed.
async function relayPauseResumeAt(id,expected){
 let row;
 try{row=await readResumeAt(id)}catch(_e){return false}
 const counting=row?.phase==='scheduled'&&Date.now()>=row.scheduledAt;
 const sending=['dispatched','claimed','click-authorized'].includes(row?.phase);
 if(!counting&&!sending)return null;
 // A schedule of another conversation than the keypress's is not this press's.
 if(expected!==undefined&&row.conversation!==expected)return null;
 // A record left by a previous conversation cannot send in this one, and a
 // send that has not moved for two minutes was interrupted (a send takes
 // seconds); neither keeps this tab from counting as idle.
 // The bounded probe tells a failed lookup from a confirmed route change; a
 // failed one keeps the pause unconfirmed.
 const live=await (typeof cs3BoundedChangeConversation==='function'?cs3BoundedChangeConversation(id):
  currentConversation(id).then(conversation=>({ok:true,conversation}))).catch(()=>({ok:false}));
 if(live?.ok&&row.conversation!==live.conversation)return null;
 if(!live?.ok&&sending)return false;
 if(sending)return Date.now()-(Number(row.changedAt)||0)>120000?null:false;
 const r=await incoming({type:'CS3_RESUME_AT_PAUSE',tabId:id,expectedNonce:row.nonce},RELAY_SHORTCUT_SENDER).catch(()=>null);
 return r?.ok===true;
}
async function relayPauseTab(x,handoffRead,handoffPausing,resumeAtPausing){
 let running=false,paused=false,missed=false;
 if(!x.model||x.model.controls.pause&&x.state.enabled===true&&!relayUserPaused(x.state)){
  // Unreadable state is fenced too: a Pause never sends and changes nothing on
  // a tab that is off. Such a tab counts as idle only when the Pause confirms
  // it is off or was already paused; otherwise it is "not confirmed", and the
  // press stays Pause all instead of turning into Resume all.
  const known=!!x.model;
  const r=await incoming({type:'CS3_PAUSE',tabId:x.id,fromPauseAll:true},RELAY_SHORTCUT_SENDER).catch(()=>null);
  if(r?.ok===true&&r.pausedNow===true){running=true;paused=true;relayRefreshPage(x.id)}
  else if(known||!(r?.ok===true&&r.state&&(r.state.enabled!==true||relayUserPaused(r.state)))){running=true;missed=true}
 }
 // The HANDOFF was read and, if counting, paused on its own path; its
 // result is needed only now, to count this tab.
 const read=await handoffRead;
 x.handoff=read.h||null;
 // A HANDOFF that could not be read may be counting: never treat it as idle.
 if(read.unknown){running=true;missed=true}
 if(await relayTransferInFlight(x.id,read.h)){running=true;missed=true}
 const handoffPause=read.h&&RELAY_HANDOFF_COUNTING.includes(read.h.phase)?handoffPausing:null;
 if(handoffPause){
  running=true;
  const r=await handoffPause;
  // Relay's own Pause may have paused an automatic HANDOFF first.
  const now=r?.ok?null:relayBoundHandoff(x.id,await relayLookupHandoff(x.id).catch(()=>null));
  if(r?.ok||now?.phase==='paused')paused=true;else missed=true;
 }else if(running){
  // A HANDOFF that started counting since the snapshot.
  const h=relayBoundHandoff(x.id,await relayLookupHandoff(x.id).catch(()=>null));
  if(h&&RELAY_HANDOFF_COUNTING.includes(h.phase)){
   const r=await incoming({type:'CS3_HANDOFF_PAUSE',tabId:x.id},RELAY_SHORTCUT_SENDER).catch(()=>null);
   if(r?.ok)paused=true;else missed=true;
  }
 }
 const resumeAt=await resumeAtPausing;
 if(resumeAt!==null){running=true;if(resumeAt)paused=true;else missed=true}
 return {id:x.id,running,paused,missed};
}
async function relayPauseResumeAll(quick){
 const tabs=await chrome.tabs.query({url:'https://chatgpt.com/*'}).catch(()=>null);
 // Tabs that cannot be listed were not checked: never report an idle browser.
 if(!tabs)return {text:'Pause all could not check your tabs · try again',badge:'!',others:[]};
 const snapshots=[];
 const rows=await Promise.all(tabs.map(async tab=>{
  const id=tab.id;
  if(!Number.isInteger(id)||!RELAY_CHATGPT_URL.test(tab.url||''))return null;
  // The HANDOFF is read first and, when counting, paused at once, without
  // waiting for the conversation's state, which can take longer.
  const handoffRead=Promise.resolve().then(()=>relayLookupHandoff(id)).then(h=>({h:relayBoundHandoff(id,h)}),()=>({unknown:true}));
  const handoffPause=handoffRead.then(r=>r.h&&RELAY_HANDOFF_COUNTING.includes(r.h.phase)?
   incoming({type:'CS3_HANDOFF_PAUSE',tabId:id},RELAY_SHORTCUT_SENDER).catch(()=>null):undefined);
  // A Resume at countdown is paused at once too: it depends on neither read.
  const resumeAtPausing=relayPauseResumeAt(id);
  let state=null;
  try{state=await fastTabState(id)}catch(_e){}
  let model=null;
  try{model=state?RelayStatus.derive(state,{route:relayRoute(tab.url)}):null}catch(_e){}
  const x={id,chatgpt:true,state,model,handoff:null};
  snapshots.push(x);
  return relayPauseTab(x,handoffRead,handoffPause,resumeAtPausing);
 }));
 const acted=rows.filter(r=>r&&(r.running||r.paused));
 if(acted.length){
  const paused=acted.filter(r=>r.paused).map(r=>r.id),missed=acted.filter(r=>r.missed).length;
  const text=!paused.length?(missed===1?'Pause not confirmed in 1 conversation':`Pause not confirmed in ${missed} conversations`):
   (paused.length===1?'Relay paused in 1 conversation':`Relay paused in ${paused.length} conversations`)+
   (missed?` · ${missed} not confirmed`:'');
  return {text,badge:'II',others:paused};
 }
 if(quick)return null;
 const results=await Promise.all(snapshots.filter(x=>x.model).map(async x=>{
  // A fresh chat has no conversation to mark yet: it stays paused for its own Resume.
  if(x.state.enabled===true&&relayUserPaused(x.state)&&!x.state.conversation)return {id:x.id,ok:false};
  if(!(x.state.paused===true&&!!x.state.pausedByAll&&x.state.pausedByAll===x.state.conversation))return null;
  const r=await incoming({type:'CS3_RESUME',tabId:x.id,fromResumeAll:true},RELAY_SHORTCUT_SENDER).catch(()=>null);
  return {id:x.id,ok:r?.ok===true};
 }));
 const marked=results.filter(Boolean),resumed=marked.filter(r=>r.ok).map(r=>r.id),left=marked.length-resumed.length;
 // A HANDOFF that is still paused is named, so it is not forgotten.
 const handoffs=snapshots.filter(x=>x.handoff?.phase==='paused').length;
 const note=handoffs?` · ${handoffs===1?'a HANDOFF stays':`${handoffs} HANDOFFs stay`} paused`:'';
 if(!resumed.length)return {text:(marked.length?`Nothing resumed · ${left} still paused`:'No conversation is running')+note,badge:'–',others:[]};
 return {text:(resumed.length===1?'Relay resumed in 1 conversation':`Relay resumed in ${resumed.length} conversations`)+
  (left?` · ${left} still paused`:'')+note,badge:'▶',others:resumed};
}
async function relayHandleCommand(command,tab){
 const known=['toggle-conversation','pause-resume','continue-now','pause-resume-all'];
 if(!known.includes(command))return {ok:false,error:'unknown-command'};
 // An event without a tab (the browser window was not focused) belongs to the
 // tab that was active when it arrived: resolve it now, so the repeat rule,
 // a queued follow-up and the conversation binding all use that tab and the
 // address it showed then, not the tab that is active later.
 // A press that found no tab keeps that answer when it is queued.
 if(!Number.isInteger(tab?.id)&&!tab?.noTab){
  const [active]=await chrome.tabs.query({active:true,lastFocusedWindow:true}).catch(()=>[]);
  tab=Number.isInteger(active?.id)?{id:active.id,url:active.url}:{noTab:true};
 }
 const key=command==='pause-resume-all'?command:command+':'+(Number.isInteger(tab?.id)?tab.id:'active');
 const now=Date.now(),last=relayCommandLastEvent.get(key);
 // Forget events older than the window (closed tabs included).
 for(const [k,at] of relayCommandLastEvent)if(now-at>=RELAY_COMMAND_REPEAT_MS&&!relayCommandRunning.has(k))relayCommandLastEvent.delete(k);
 relayCommandLastEvent.set(key,now);
 // An event while the same command still runs is handled once, after it.
 if(relayCommandRunning.has(key)){relayCommandFollowUp.set(key,tab);return {ok:false,error:'repeat-ignored'}}
 const quick=last!==undefined&&now-last<RELAY_COMMAND_REPEAT_MS;
 relayCommandRunning.add(key);
 try{
  const id=Number.isInteger(tab?.id)?tab.id:null,url=tab?.url;
  const press=id===null?null:relayPressBinding(id,url);
  if(command==='pause-resume-all'){
   const r=await relayPauseResumeAll(quick);
   if(!r)return {ok:false,error:'repeat-ignored'};
   for(const other of r.others)if(other!==id)void relayFeedback(other,r.text,null);
   await relayFeedback(id,r.text,r.badge);
   return {ok:true,text:r.text};
  }
  if(id===null)return {ok:false,error:'no-active-tab'};
  // Alt+Shift+H pauses a running Resume at countdown whatever the state read
  // says, so its pause starts now, alongside that read.
  // Both are bound to the keypress's conversation, and their handlers check
  // the schedule or transfer they were sent for.
  const expected=press?press.conversation:undefined;
  // A keypress whose conversation could not be read starts nothing early.
  const unbound=!!press&&expected===undefined;
  const resumeAtPausing=command==='pause-resume'&&!unbound?relayPauseResumeAt(id,expected).catch(()=>false):null;
  // So is a counting HANDOFF's Pause, once its lookup answers, as in Pause all.
  const handoffEarly=command==='pause-resume'&&!unbound?Promise.resolve().then(()=>relayLookupHandoff(id,expected))
   .then(h=>relayBoundHandoff(id,h),()=>RELAY_HANDOFF_UNKNOWN):null;
  const handoffPausing=handoffEarly?.then(h=>h&&h!==RELAY_HANDOFF_UNKNOWN&&RELAY_HANDOFF_COUNTING.includes(h.phase)?
   incoming({type:'CS3_HANDOFF_PAUSE',tabId:id,...relayHandoffBinding(h)},RELAY_SHORTCUT_SENDER).catch(()=>null):undefined);
  const t=await relayTabSnapshot(id,url,handoffEarly);
  if(t&&resumeAtPausing)t.resumeAtPausing=resumeAtPausing;
  if(t&&handoffPausing)t.handoffPausing=handoffPausing;
  if(quick&&!t?.model)return {ok:false,error:'repeat-ignored'};
  if(!t?.chatgpt){await relayFeedback(id,'Open a ChatGPT conversation to use this shortcut','–');return {ok:false,error:'not-chatgpt'}}
  // A keypress whose conversation could not be read is not bound: decline.
  if(unbound){
   await relayFeedback(id,'Relay cannot read this tab right now',null);return {ok:false,error:'conversation-unknown'};
  }
  if(!t.model){
   // The conversation's state is unknown, but a Resume at or a HANDOFF can
   // still be paused on its own path.
   const other=command==='pause-resume'?await relayPauseOthers(t):null;
   await relayFeedback(id,other?'Relay cannot read this conversation · '+other:'Relay cannot read this tab right now',null);
   return {ok:false,error:'state-unavailable'};
  }
  // The tab moved to another conversation after the key was pressed.
  if(press&&press.conversation!==undefined&&(t.state.conversation??null)!==press.conversation){
   await relayFeedback(id,'The conversation changed · press again',null);return {ok:false,error:'conversation-changed'};
  }
  t.press=press;
  const text=command==='toggle-conversation'?await relayToggleConversation(t,quick):
   command==='pause-resume'?await relayPauseResume(t,quick):await relayContinueNow(t,quick);
  if(text===null)return {ok:false,error:'repeat-ignored'};
  await relayFeedback(id,text,'•');
  return {ok:true,text};
 }finally{
  relayCommandRunning.delete(key);
  relayCommandLastEvent.set(key,Math.max(relayCommandLastEvent.get(key)||0,Date.now()));
  const followUp=relayCommandFollowUp.get(key);
  if(relayCommandFollowUp.delete(key))
   void relayHandleCommand(command,followUp).catch(e=>log('shortcut failed',command,String(e)));
 }
}
chrome.commands?.onCommand.addListener((command,tab)=>{
 void relayHandleCommand(command,tab).catch(e=>log('shortcut failed',command,String(e)));
});
