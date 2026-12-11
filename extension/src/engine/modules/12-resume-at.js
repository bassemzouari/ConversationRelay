'use strict';
// One user-scheduled, one-time send. Independent of Auto Continue and HANDOFF.
// Only schedule metadata is persisted; the user's composer text is never read
// until the deadline and never stored in extension storage.
const RESUME_AT_KEY='cs3:resume-at';
const RESUME_AT_PREFIX='cs3-resume-at:';
const RESUME_AT_DELAY_MS=30000;
const RESUME_AT_ACTIVE=new Set(['scheduled','paused','dispatched','claimed','click-authorized']);
// User Pause/Stop must immediately fence a scheduled one-shot send, even if
// an alarm and an asynchronous storage write race with the button click.
const resumeAtUserHold=new Set();
const resumeAtAlarmName=id=>RESUME_AT_PREFIX+id;
// Push a read-only countdown snapshot to the existing per-tab badge. If a tab
// is reloading, its low-frequency status poll rehydrates the same snapshot.
function publishResumeAtBadge(id,row){
 if(!row)return;
 const data={conversation:row.conversation,scheduledAt:row.scheduledAt,
  sendNotBefore:row.sendNotBefore,phase:row.phase,remainingMs:row.remainingMs||0};
 try{void cs3SendBoundTabMessage(id,{type:'CS3_RESUME_AT_BADGE_UPDATE',resumeAt:data}).catch(()=>{});}catch(_e){}
}
async function readResumeAt(id){return (await read(RESUME_AT_KEY,{}))[String(id)]||null;}
async function uniquelyBoundResumeAt(id,conversation){
 try{
  const tabs=await chrome.tabs.query({url:'https://chatgpt.com/*'});
  return tabs.filter(t=>conversationFromUrl(t.url)===conversation).length===1 &&
   tabs.some(t=>t.id===id&&conversationFromUrl(t.url)===conversation);
 }catch(_e){return false;}
}

async function transitionResumeAt(id,nonce,from,phase,error=''){
 return serialized(async()=>{
  const all=await read(RESUME_AT_KEY,{}),record=all[String(id)];
  if(!record||record.nonce!==nonce||!from.includes(record.phase))return null;
  all[String(id)]={...record,phase,changedAt:Date.now(),...(error?{error:String(error).slice(0,180)}:{})};
  await write(RESUME_AT_KEY,all);
  return all[String(id)];
 }).then(result=>{if(result)publishResumeAtBadge(id,result);return result});
}
async function cancelScheduledResumeAt(id,reason='cancelled'){
 resumeAtUserHold.add(id);
 try{
  const row=await readResumeAt(id);
  if(!row||!['scheduled','paused','dispatched','claimed'].includes(row.phase))return false;
  // A send that reached click-authorized cannot be safely revoked.
  const cancelled=await transitionResumeAt(id,row.nonce,['scheduled','paused','dispatched','claimed'], 'cancelled', reason);
  if(!cancelled)return false;
  await chrome.alarms.clear(resumeAtAlarmName(id));
  return true;
 }finally{resumeAtUserHold.delete(id)}
}
function resumeAtPublic(row){
 if(!row)return null;
 const {nonce,conversation,scheduledAt,sendNotBefore,phase,error,remainingMs}=row;
 return {nonce,conversation,scheduledAt,sendNotBefore,phase,remainingMs:remainingMs||0,error:error||''};
}
async function cs3HandleResumeAtMessage(msg,sender,id){
 if(!['CS3_RESUME_AT_SET','CS3_RESUME_AT_STATUS','CS3_RESUME_AT_BADGE_STATUS','CS3_RESUME_AT_CANCEL',
  'CS3_RESUME_AT_PAUSE','CS3_RESUME_AT_RESUME','CS3_RESUME_AT_NOW',
  'CS3_RESUME_AT_CONTENT_ALLOW','CS3_RESUME_AT_CLAIM','CS3_RESUME_AT_MARK_CLICKED','CS3_RESUME_AT_FINISH'].includes(msg.type))return undefined;
 const isPopup=isPrivacyPopup(sender),fromPage=sender?.tab?.id===id;
 // Read-only display projection. The badge runs even when Auto Continue is OFF.
 // Do not expose the nonce or user draft, and bind it to the actual current chat.
 if(msg.type==='CS3_RESUME_AT_BADGE_STATUS'){
  if(!fromPage)return {ok:false,error:'content-tab-only'};
  const row=await readResumeAt(id),conv=await currentConversation(id);
  if(!row||!conv||row.conversation!==conv)return {ok:true,resumeAt:null};
  return {ok:true,resumeAt:{conversation:conv,scheduledAt:row.scheduledAt,
   sendNotBefore:row.sendNotBefore,phase:row.phase,remainingMs:row.remainingMs||0}};
 }
 if(msg.type==='CS3_RESUME_AT_STATUS'){
  if(!isPopup)return {ok:false,error:'popup-only'};
  return {ok:true,resumeAt:resumeAtPublic(await readResumeAt(id))};
 }
 if(msg.type==='CS3_RESUME_AT_SET'){
  if(!isPopup)return {ok:false,error:'popup-only'};
  const scheduledAt=Number(msg.scheduledAt);
  if(!Number.isSafeInteger(scheduledAt)||scheduledAt<Date.now()+1000||scheduledAt>Date.now()+48*3600000)
   return {ok:false,error:'Choose a future time within 48 hours'};
  const conv=await currentConversation(id),s=await tabState(id);
  if(!conv||s.conversation!==conv)return {ok:false,error:'Open a saved ChatGPT conversation first'};
  if(!await uniquelyBoundResumeAt(id,conv))return {ok:false,error:'This conversation must be open in exactly one tab'};
  if(s.enabled||s.handoff||s.pending||s.sendSafetyBlock)
   return {ok:false,error:'Disable Auto Continue and resolve any active HANDOFF or Send before scheduling'};
  if(await emergencyStopped(id))return {ok:false,error:'A safety STOP is active; resolve it before scheduling'};
  const previous=await readResumeAt(id);
  if(previous&&RESUME_AT_ACTIVE.has(previous.phase))return {ok:false,error:'A Resume at is already active. Cancel it first.'};
  resumeAtUserHold.delete(id);
  const nonce=crypto.randomUUID();
  const record={nonce,tabId:id,conversation:conv,scheduledAt,sendNotBefore:scheduledAt+RESUME_AT_DELAY_MS,
   phase:'scheduled',createdAt:Date.now(),changedAt:Date.now(),error:''};
  await serialized(async()=>{const all=await read(RESUME_AT_KEY,{});all[String(id)]=record;await write(RESUME_AT_KEY,all)});
  try{await chrome.alarms.create(resumeAtAlarmName(id),{when:record.sendNotBefore})}
  catch(e){await transitionResumeAt(id,nonce,['scheduled'],'failed','Unable to create Chrome alarm');return {ok:false,error:String(e)}}
  publishResumeAtBadge(id,record);
  return {ok:true,resumeAt:resumeAtPublic(record)};
 }
 // STOP, Pause and Continue Now on the brown countdown are deliberate
 // user actions, entirely independent of the disabled Auto Continue engine.
 if(['CS3_RESUME_AT_CANCEL','CS3_RESUME_AT_PAUSE','CS3_RESUME_AT_RESUME','CS3_RESUME_AT_NOW'].includes(msg.type)){
  // A keyboard shortcut (13-shortcuts.js) may only pause the countdown.
  const shortcutPause=msg.type==='CS3_RESUME_AT_PAUSE'&&typeof relayInternalSender==='function'&&relayInternalSender(sender);
  if(!isPopup&&!fromPage&&!shortcutPause)return {ok:false,error:'tab-or-popup-only'};
  // Page actions must match THIS conversation, not an old tab after navigation.
  const row=await readResumeAt(id);
  if(!row||row.conversation!==await currentConversation(id))return {ok:false,error:'schedule-conversation-changed'};
  if(shortcutPause&&msg.expectedNonce!==undefined&&row.nonce!==msg.expectedNonce)return {ok:false,error:'schedule-changed'};
  if(msg.type==='CS3_RESUME_AT_CANCEL'){
   const stopped=await cancelScheduledResumeAt(id,'Cancelled by user');
   return {ok:stopped,error:stopped?undefined:'Send already started; cannot cancel it',
    resumeAt:resumeAtPublic(await readResumeAt(id))};
  }
  // Pause and Resume operate on the 30-second clock, not the scheduled future
  // wall-clock time. The main popup can still Cancel before the clock begins.
  if(msg.type==='CS3_RESUME_AT_PAUSE'){
   if(row.phase!=='scheduled'||Date.now()<row.scheduledAt)return {ok:false,error:'The countdown has not started or is already complete'};
   resumeAtUserHold.add(id);
   try{
    const paused=await serialized(async()=>{
     const all=await read(RESUME_AT_KEY,{}),current=all[String(id)],now=Date.now();
     if(!current||current.nonce!==row.nonce||current.phase!=='scheduled'||
        now>=current.sendNotBefore||now<current.scheduledAt)return null;
     const remainingMs=Math.max(1,current.sendNotBefore-now);
     all[String(id)]={...current,phase:'paused',remainingMs,changedAt:now};
     await write(RESUME_AT_KEY,all);return all[String(id)];
    });
    if(!paused)return {ok:false,error:'Send is already starting; cannot pause'};
    await chrome.alarms.clear(resumeAtAlarmName(id));
    publishResumeAtBadge(id,paused);
    return {ok:true,resumeAt:resumeAtPublic(paused)};
   }finally{resumeAtUserHold.delete(id)}
  }
  if(msg.type==='CS3_RESUME_AT_RESUME'){
   const resumed=await serialized(async()=>{
    const all=await read(RESUME_AT_KEY,{}),current=all[String(id)],now=Date.now();
    if(!current||current.nonce!==row.nonce||current.phase!=='paused'||resumeAtUserHold.has(id))return null;
    all[String(id)]={...current,phase:'scheduled',scheduledAt:now,
      sendNotBefore:now+Math.max(1,Number(current.remainingMs)||1),remainingMs:0,changedAt:now};
    await write(RESUME_AT_KEY,all);return all[String(id)];
   });
   if(!resumed)return {ok:false,error:'No paused countdown to resume'};
   publishResumeAtBadge(id,resumed);
   await chrome.alarms.create(resumeAtAlarmName(id),{when:resumed.sendNotBefore});
   return {ok:true,resumeAt:resumeAtPublic(resumed)};
  }
  if(msg.type==='CS3_RESUME_AT_NOW'){
   if(row.phase!=='scheduled'||Date.now()<row.scheduledAt||resumeAtUserHold.has(id))
    return {ok:false,error:'Continue Now is only available while the countdown is running'};
   const advanced=await serialized(async()=>{
    const all=await read(RESUME_AT_KEY,{}),current=all[String(id)],now=Date.now();
    if(!current||current.nonce!==row.nonce||current.phase!=='scheduled'||
       now<current.scheduledAt||resumeAtUserHold.has(id))return null;
    all[String(id)]={...current,sendNotBefore:now,changedAt:now};
    await write(RESUME_AT_KEY,all);return all[String(id)];
   });
   if(!advanced)return {ok:false,error:'Countdown changed; no immediate send authorized'};
   publishResumeAtBadge(id,advanced);
   await chrome.alarms.clear(resumeAtAlarmName(id));
   // Always pass through the existing unique, persisted Send claim; NOW does
   // not create a second click path or bypass draft/composer checks.
   await runResumeAt(id);
   const final=await readResumeAt(id);
   const accepted=['dispatched','claimed','click-authorized','confirmed'].includes(final?.phase);
   return {ok:accepted,error:accepted?undefined:(final?.error||'The send was blocked; no automatic retry'),
    resumeAt:resumeAtPublic(final)};
  }
 }
 if(!fromPage)return {ok:false,error:'content-tab-only'};
 if(msg.type==='CS3_RESUME_AT_CONTENT_ALLOW'){
  const row=await readResumeAt(id);
  return {ok:!!row&&row.conversation===await currentConversation(id)&&
    ['dispatched','claimed','click-authorized'].includes(row.phase)};
 }
 if(typeof msg.nonce!=='string'||!msg.nonce)return {ok:false,error:'missing-schedule-token'};
 const row=await readResumeAt(id);
 if(!row||row.nonce!==msg.nonce||row.conversation!==msg.conversation)return {ok:false,error:'schedule-mismatch'};
 if(msg.type==='CS3_RESUME_AT_CLAIM'){
  if(row.phase!=='dispatched'||Date.now()<row.sendNotBefore||await emergencyStopped(id))return {ok:false,error:'schedule-not-authorized'};
  const s=await tabState(id);
  if(s.enabled||s.handoff||s.pending||s.sendSafetyBlock||s.conversation!==row.conversation||
     !await uniquelyBoundResumeAt(id,row.conversation))
   return {ok:false,error:'tab-changed-or-automation-active'};
  const claimed=await transitionResumeAt(id,row.nonce,['dispatched'],'claimed');
  return {ok:!!claimed,error:claimed?undefined:'schedule-already-claimed',
   fallback:continuationText(s.settings?.phrase)};
 }
 if(msg.type==='CS3_RESUME_AT_MARK_CLICKED'){
  if(row.phase!=='claimed'||await emergencyStopped(id))return {ok:false,error:'claim-revoked'};
  const s=await tabState(id);
  if(s.enabled||s.handoff||s.pending||s.sendSafetyBlock||s.conversation!==row.conversation||
     !await uniquelyBoundResumeAt(id,row.conversation))
   return {ok:false,error:'page-or-safety-state-changed'};
  const committed=await transitionResumeAt(id,row.nonce,['claimed'],'click-authorized');
  return {ok:!!committed,error:committed?undefined:'claim-state-changed'};
 }
 if(msg.type==='CS3_RESUME_AT_FINISH'){
  const nextPhase=msg.confirmed===true?'confirmed':row.phase==='click-authorized'?'uncertain':'failed';
  const status=await transitionResumeAt(id,row.nonce,['claimed','click-authorized'],nextPhase,
   msg.confirmed===true?'':(msg.reason||'Unconfirmed, no automatic retry'));
  return {ok:!!status,resumeAt:resumeAtPublic(status)};
 }
}
async function runResumeAt(id){
 const row=await readResumeAt(id);
 if(!row||row.phase!=='scheduled'||resumeAtUserHold.has(id))return;
 if(Date.now()<row.sendNotBefore){await chrome.alarms.create(resumeAtAlarmName(id),{when:row.sendNotBefore});return;}
 const s=await tabState(id);
 if((await currentConversation(id))!==row.conversation||!await uniquelyBoundResumeAt(id,row.conversation)||
    s.enabled||s.handoff||s.pending||s.sendSafetyBlock||
    await emergencyStopped(id)||resumeAtUserHold.has(id)){
  await transitionResumeAt(id,row.nonce,['scheduled'],'failed','Conversation changed or conflicting automation is active');return;
 }
 // Durable consumption occurs BEFORE asking the page to attempt Send.
 // Worker restarts and repeated alarms must not create a second request.
 // The transition rechecks the immediate user Pause/Stop veto inside the
 // same storage lane as the persistent claim.
 const dispatched=await serialized(async()=>{
  const all=await read(RESUME_AT_KEY,{}),latest=all[String(id)];
  if(resumeAtUserHold.has(id)||!latest||latest.nonce!==row.nonce||
      latest.phase!=='scheduled'||Date.now()<latest.sendNotBefore)return null;
  all[String(id)]={...latest,phase:'dispatched',changedAt:Date.now()};
  await write(RESUME_AT_KEY,all);return all[String(id)];
 });
 if(dispatched)publishResumeAtBadge(id,dispatched);
 if(!dispatched)return;
 try{
  const content=await ensureContent(id,{allowOff:true});
  if(!content?.ok)throw Error(content?.error||'ChatGPT content unavailable');
  const result=await cs3SendBoundTabMessage(id,{type:'CS3_RESUME_AT_EXECUTE',
   nonce:row.nonce,conversation:row.conversation});
  if(result?.ok)return;
  // A late result is not proof Send was never clicked. Claim state is fenced.
  const latest=await readResumeAt(id);
  if(latest?.phase==='dispatched')await transitionResumeAt(id,row.nonce,['dispatched'],'failed',result?.error||'No page confirmation');
 }catch(e){
  const latest=await readResumeAt(id);
  if(latest?.phase==='dispatched')await transitionResumeAt(id,row.nonce,['dispatched'],'failed',String(e));
 }
}
chrome.alarms.onAlarm.addListener(alarm=>{
 if(!alarm.name.startsWith(RESUME_AT_PREFIX))return;
 const id=Number(alarm.name.slice(RESUME_AT_PREFIX.length));
 if(Number.isInteger(id))void runResumeAt(id).catch(e=>log('resume-at',id,String(e)));
});
chrome.tabs.onRemoved.addListener(id=>{void cancelScheduledResumeAt(id,'Tab closed').catch(()=>{})});
// Rehydrate scheduled alarms if Chrome dropped them after a restart.
(async()=>{
 const all=await read(RESUME_AT_KEY,{});
 for(const [key,row] of Object.entries(all)){
  if(['dispatched','claimed','click-authorized'].includes(row?.phase) &&
     Date.now()-Number(row.changedAt||0)>120000){
   await transitionResumeAt(Number(key),row.nonce,[row.phase],row.phase==='dispatched'?'failed':'uncertain',
    'Attempt interrupted by Chrome; no automatic retry');continue;
  }
  if(row?.phase!=='scheduled')continue;
  const id=Number(key);
  const tab=await chrome.tabs.get(id).catch(()=>null);
  if(!tab||conversationFromUrl(tab.url)!==row.conversation){await transitionResumeAt(id,row.nonce,['scheduled'],'failed','Scheduled tab is no longer available');continue;}
  await chrome.alarms.create(resumeAtAlarmName(id),{when:Math.max(Date.now()+1000,row.sendNotBefore)});
 }
})().catch(e=>log('resume-at restore',String(e)));
