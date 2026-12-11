(()=>{
 const bootToken={};
 window.__cs3StatusBadgeBootToken=bootToken;
 const boot=()=>{
  if(window.__cs3StatusBadgeBootToken!==bootToken)return;
  // A previously injected content script can survive extension Reload until page refresh.
  // Bail out before installing observers/timers when Chrome has invalidated its context.
  try{if(!chrome.runtime?.id||!chrome.runtime.getManifest()?.version)return;}catch(_e){return;}
'use strict';
try{window.__csStatusBadgeCleanup?.()}catch(_e){}
for(const id of [
'relay-status-badge',
'relay-handoff-countdown',
'relay-resume-at-countdown',
'relay-pause-notice',
'relay-prior-handoff-notice',
]){
for(const orphan of document.querySelectorAll('[id="'+id+'"]'))orphan.remove();
}
const MODAL_VISIBILITY_STYLE_ID='relay-composer-visibility-style';
for(const old of document.querySelectorAll('[id="'+MODAL_VISIBILITY_STYLE_ID+'"]'))old.remove();
document.documentElement.removeAttribute('data-relay-composer-covered');
const modalVisibilityStyle=document.createElement('style');
modalVisibilityStyle.id=MODAL_VISIBILITY_STYLE_ID;
modalVisibilityStyle.textContent=`
:is(
#relay-status-badge,
#relay-countdown,
#relay-handoff-automatic,
#relay-handoff-countdown,
#relay-resume-at-countdown,
#relay-pause-notice,
#relay-prior-handoff-notice
) {transition:opacity 180ms ease,transform 180ms ease,visibility 180ms linear!important;}
html[data-relay-composer-covered="true"] :is(
#relay-status-badge,
#relay-countdown,
#relay-handoff-automatic,
#relay-handoff-countdown,
#relay-resume-at-countdown,
#relay-pause-notice,
#relay-prior-handoff-notice
) {
/* Keep visibility unchanged until opacity reaches zero: immediate
visibility:hidden would bypass the requested fade-out entirely. */
opacity:0!important;transform:translateY(4px)!important;
pointer-events:none!important;
}
html[data-relay-blocker-active="true"] #relay-countdown,
html[data-relay-draft-notice="true"] #relay-countdown:not([data-cs-delivery-recovery="true"])
{visibility:hidden!important;opacity:0!important;pointer-events:none!important;}
@media (prefers-reduced-motion:reduce){
:is(#relay-status-badge,#relay-countdown,
#relay-handoff-automatic,#relay-handoff-countdown,
#relay-resume-at-countdown,#relay-pause-notice,
#relay-prior-handoff-notice){transition:none!important;}
}`;
(document.head||document.documentElement).appendChild(modalVisibilityStyle);
function setComposerCovered(covered){
if(covered)document.documentElement.setAttribute('data-relay-composer-covered','true');
else document.documentElement.removeAttribute('data-relay-composer-covered');
}
const ID='relay-status-badge';
const localize=()=>window.CS3_I18N?.localizeRoot(document.getElementById(ID));
const badgeText=value=>window.CS3_I18N?.t(value)||value;
function cs3SendPageMessage(payload){
const pageConversation=scChatPageIdentity().conversation;
return chrome.runtime.sendMessage({...payload,pageConversation});
}
let BADGE_VERSION;
try{BADGE_VERSION=chrome.runtime.getManifest().version;}catch(_e){return;}
window.CS3_GRAPHIC_TOOLTIPS?.install({mode:"page"});
const FADE_MS=260;
const COMPOSER_GAP_PX=3; // Visible gap between Conversation Relay UI pills and the top of the prompt composer.
let alive=true,enabled=null,lastPoll=0,lastHandoffPoll=0,node=null,timer=null,cs3WasHidden=false;
let handoffPill=null,handoffText=null,handoffLabel=null,handoffPause=null,handoffStop=null,handoffNowButton=null,handoffInfo=null,handoffRole='other',handoffControlBusy=false,handoffPauseBusy=false,handoffControlError='',handoffControlErrorUntil=0;
let pauseNotice=null,pauseCaption=null,pauseResume=null,pauseStop=null,pauseNow=null,pauseState=null,pauseActionBusy=false,pauseError='';
let resumeAtNotice=null,resumeAtCaption=null,resumeAtInfo=null,lastResumeAtPoll=0,lastResumeAtLayout=0;
let resumeAtStop=null,resumeAtPause=null,resumeAtNow=null,resumeAtActionBusy=false,resumeAtActionError='';
let lastBlockerReason='',lastWorkerStateAt=0,statePollInFlight=false,statePollInFlightAt=0;
let handoffPollInFlight=false,handoffPollInFlightAt=0,handoffStatusFailedSince=0;
const HANDOFF_STATUS_GRACE_MS=45000;
let lastGenerationSeen={conversation:'',at:0};
let activeComposerEditor=null,hasDraftInComposer=false,manualDraftRefresh=null;
let priorHandoffBlocker=null,priorHandoffNotice=null,lastComposerRect=null,obstacleCacheAt=0,obstacleCache=[];
const COMPOSER_ANCHOR='--relay-composer-form';
const CHIP_ANCHOR='--relay-status-pill'; // One vertical CSS reference for brown, green and teaching controls.
const cssAnchorsSupported=!!(window.CSS?.supports?.('anchor-name: '+COMPOSER_ANCHOR)&&
window.CSS?.supports?.('top: anchor(top)')&&window.CSS?.supports?.('position-anchor: '+COMPOSER_ANCHOR));
let anchoredForm=null,originalAnchorValue='',originalAnchorPriority='';
let layoutObserver=null,modalStateObserver=null,composerSizeObserver=null,layoutDebounce=null,layoutVerifyAt=0;
let lastPositioned=false,layoutRefreshes=0,layoutEventCalls=0;
const handoffPhases=new Set(['wait-foreground','wait-open','wait-send','paused']);
function handoffIsForTab(){
const h=handoffInfo;
if(!h||!handoffPhases.has(h.phase))return false;
const phase=h.phase==='paused'?(h.resumePhase||'wait-open'):h.phase;
return (['wait-foreground','wait-open'].includes(phase)&&handoffRole==='source')||
(phase==='wait-send'&&handoffRole==='target');
}
function makeHandoffPill(){
if(handoffPill?.isConnected)return;
handoffPill=document.createElement('div');handoffPill.id='relay-handoff-countdown';handoffPill.classList.add('cs3-notice-row');handoffPill.setAttribute('data-cs3-no-tooltip','');
handoffPill.style.cssText=BROWN_PILL_STYLE;
handoffText=document.createElement('button');handoffText.type='button';handoffText.classList.add('cs3-notice-caption');
handoffText.style.cssText='border:0;background:none;color:inherit;font:inherit;padding:0;cursor:pointer;white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis;display:inline-flex;align-items:center;gap:6px;';
handoffLabel=document.createElement('span');handoffLabel.style.cssText='overflow:hidden;text-overflow:ellipsis;white-space:nowrap;';
handoffText.append(handoffLabel);
async function handoffNow(e){
e.preventDefault();e.stopPropagation();
if(!e.isTrusted||!handoffIsForTab()||handoffText.disabled||handoffControlBusy||handoffPauseBusy)return;
handoffControlBusy=true;
try{
const r=await cs3SendPageMessage({type:'CS3_HANDOFF_NOW'});
if(!r?.ok){handoffControlError=String(r?.error||badgeText('HANDOFF action failed')).slice(0,180);handoffControlErrorUntil=Date.now()+7000;}
else{handoffControlError='';handoffControlErrorUntil=0;}
await pollHandoff();
}
catch(e){handoffControlError=String(e).slice(0,180);handoffControlErrorUntil=Date.now()+7000;}finally{handoffControlBusy=false}
}
handoffText.addEventListener('click',handoffNow);
handoffPill.addEventListener('click',event=>{
if(event.target.closest('button'))return;
void handoffNow(event);
});
const ui=window.CS3_UNIFIED_NOTICE;
const actions=ui.actions();
handoffPause=ui.button('pause');
handoffStop=ui.button('stop',async event=>{
event.preventDefault();event.stopImmediatePropagation();
if(!event.isTrusted||!handoffIsForTab()||handoffControlBusy||handoffPauseBusy)return;
handoffControlBusy=true;handoffStop.disabled=true;
try{const r=await cs3SendPageMessage({type:'CS3_HANDOFF_STOP'});
if(!r?.ok)handoffLabel.textContent=String(r?.error||badgeText('Stop unavailable'));
await pollHandoff();
}catch(_e){}finally{handoffControlBusy=false;handoffStop.disabled=false}
});
handoffNowButton=ui.button('now',handoffNow);
handoffPause.addEventListener('click',async e=>{
if(!e.isTrusted)return;
e.preventDefault();e.stopPropagation();
if(!handoffIsForTab()||handoffPauseBusy||handoffControlBusy)return;
handoffPauseBusy=true;handoffPause.disabled=true;
try{const action=handoffInfo.phase==='paused'?'RESUME':'PAUSE';const r=await cs3SendPageMessage({type:'CS3_HANDOFF_'+action});if(!r?.ok)handoffPause.setAttribute('aria-label',String(r?.error||badgeText('HANDOFF action failed')));await pollHandoff()}
catch(_e){}finally{handoffPauseBusy=false;handoffPause.disabled=false}
});
actions.append(handoffPause,handoffStop,handoffNowButton);
handoffPill.append(handoffText,actions);document.body.appendChild(handoffPill);
void handoffPill.offsetWidth;
}
const visibleEl=el=>{if(!el?.isConnected)return false;const r=el.getBoundingClientRect();if(!r.width||!r.height)return false;
const cs=getComputedStyle(el);return cs.display!=='none'&&cs.visibility!=='hidden'&&cs.opacity!=='0'};
function makePriorHandoffNotice(){
if(priorHandoffNotice?.isConnected)return;
priorHandoffNotice=document.createElement('button');
priorHandoffNotice.id='relay-prior-handoff-notice';priorHandoffNotice.setAttribute('data-cs3-no-tooltip','');
priorHandoffNotice.type='button';
priorHandoffNotice.style.cssText='position:fixed;z-index:2147483002;display:block;box-sizing:border-box;border:1px solid #4b5d72;border-radius:999px;background:#283545;color:#fff;padding:6px 11px;font:600 12px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;max-width:calc(100vw - 16px);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;opacity:0;visibility:hidden;pointer-events:none;transform:translateY(6px);transition:opacity .22s ease,transform .22s ease,visibility 0s linear .22s;';
priorHandoffNotice.addEventListener('click',async event=>{
if(!event.isTrusted||!priorHandoffBlocker?.canOpenPreviousTab)return;
event.preventDefault();event.stopPropagation();
priorHandoffNotice.disabled=true;
try{const r=await cs3SendPageMessage({type:'CS3_HANDOFF_FOCUS_PREVIOUS'});
if(!r?.ok)priorHandoffNotice.setAttribute('aria-label',String(r?.error||badgeText('Previous tab unavailable')));
}catch(_e){}finally{priorHandoffNotice.disabled=false}
});
document.body.appendChild(priorHandoffNotice);
}
function revealPriorHandoff(show){
if(!priorHandoffNotice)return;
priorHandoffNotice.style.visibility=show?'visible':'hidden';
priorHandoffNotice.style.opacity=show?'1':'0';
priorHandoffNotice.style.pointerEvents=show?'auto':'none';
window.CS3_UNIFIED_NOTICE?.requestReconcile?.();
priorHandoffNotice.style.transform=show?'translateY(0)':'translateY(6px)';
}
const rectIntersects=(a,b,margin=6)=>a.left<b.right+margin&&a.right>b.left-margin&&a.top<b.bottom+margin&&a.bottom>b.top-margin;
function platformNoticeRects(){
const now=Date.now();
if(now-obstacleCacheAt<350)return obstacleCache;
obstacleCacheAt=now;
const found=new Set();
const add=element=>{
if(!element?.isConnected||element.closest('[id^="chatsequel-"],[id^="relay-"],#cs3-teacher'))return;
const css=getComputedStyle(element),r=element.getBoundingClientRect();
if(css.display==='none'||css.visibility==='hidden'||css.opacity==='0'||r.width<80||r.height<18||r.height>220)return;
found.add(element);
};
for(const element of document.querySelectorAll('[role="alert"],[role="alertdialog"],[data-testid*="alert"],[data-testid*="error"]'))add(element);
for(const action of document.querySelectorAll('button,[role="button"]')){
const label=String(action.textContent||action.getAttribute('aria-label')||'').trim();
if(!/^(?:Start new chat|New chat|התחל שיחה חדשה|שיחה חדשה)$/i.test(label))continue;
for(let element=action.parentElement,depth=0;element&&depth<5;element=element.parentElement,depth++){
const r=element.getBoundingClientRect();
if(r.width<action.getBoundingClientRect().width+60||r.height<35||r.height>190)continue;
const caption=String(element.textContent||'').slice(0,700);
if(/maximum length|start(?:ing)? a new chat|מגבלת (?:אורך|השיחה)|שיחה חדשה/i.test(caption)){add(element);break;}
}
}
obstacleCache=[...found].map(el=>el.getBoundingClientRect());
return obstacleCache;
}
function transientNoticeVisible(){
return ['relay-countdown','relay-handoff-automatic','relay-handoff-countdown','relay-pause-notice']
.some(id=>visibleEl(document.getElementById(id)));
}
function renderPriorHandoff(){
const blocker=priorHandoffBlocker;
if(!alive||!node?.isConnected||node.style.visibility!=='visible'||
!!lastBlockerReason||!blocker?.canOpenPreviousTab||blocker.phase!=='submitted'||handoffIsForTab()||
transientNoticeVisible()){
revealPriorHandoff(false);return;
}
makePriorHandoffNotice();
const rtl=['he','ar','fa'].includes(window.CS3_I18N?.language);
const caption=badgeText('HANDOFF attempted in another tab · Open to check');
if(priorHandoffNotice.textContent!==caption)priorHandoffNotice.textContent=caption;
priorHandoffNotice.setAttribute('aria-label',badgeText('A previous Send was attempted. Check delivery before retrying.'));
priorHandoffNotice.dir=rtl?'rtl':'ltr';
const b=node.getBoundingClientRect(),w=priorHandoffNotice.offsetWidth,h=priorHandoffNotice.offsetHeight,margin=8,gap=8;
if(!w||!h){revealPriorHandoff(false);return}
const composer=anchoredForm?.isConnected?anchoredForm.getBoundingClientRect():lastComposerRect;
const otherRects=platformNoticeRects();
const candidates=[
{left:rtl?b.left-w-gap:b.right+gap,top:b.top},
{left:rtl?b.right-w:b.left,top:b.top-h-COMPOSER_GAP_PX},
{left:rtl?b.right-w:b.left,top:b.bottom+8}
];
let chosen=null;
for(const candidate of candidates){
const candidateRect={left:candidate.left,top:candidate.top,right:candidate.left+w,bottom:candidate.top+h};
if(candidateRect.left<margin||candidateRect.right>innerWidth-margin||candidateRect.top<margin||candidateRect.bottom>innerHeight-margin)continue;
if(rectIntersects(candidateRect,b,4)||otherRects.some(rect=>rectIntersects(candidateRect,rect)))continue;
if(composer&&rectIntersects(candidateRect,composer,4))continue;
chosen=candidate;break;
}
if(!chosen){revealPriorHandoff(false);return}
priorHandoffNotice.style.left=chosen.left+'px';
priorHandoffNotice.style.top=chosen.top+'px';
revealPriorHandoff(true);
}

function revealHandoff(show){
if(!handoffPill)return;
handoffPill.style.visibility=show?'visible':'hidden';
handoffPill.style.opacity=show?'1':'0';
handoffPill.style.transform=show?'translateY(0)':'translateY(6px)';
handoffPill.style.pointerEvents=show?'auto':'none';
window.CS3_UNIFIED_NOTICE?.requestReconcile?.();
}
async function pollHandoff(){
if(!alive)return;
const startedAt=Date.now();
if(handoffPollInFlight&&startedAt-handoffPollInFlightAt<10000)return;
handoffPollInFlight=true;handoffPollInFlightAt=startedAt;
try{
const r=await cs3SendPageMessage({type:'CS3_HANDOFF_STATUS'});
if(!alive)return;
if(r?.ok){handoffStatusFailedSince=0;handoffInfo=r.handoff||null;handoffRole=r.tabRole||'other';priorHandoffBlocker=r.blocker||null}
else if(r&&r.ok===false){handoffStatusFailedSince=0;handoffInfo=null;handoffRole='other';priorHandoffBlocker=null}
else keepHandoffThroughTransientFailure();
}catch(e){
if(/context invalidated|extension context/i.test(String(e))){handoffInfo=null;handoffRole='other';priorHandoffBlocker=null}
else keepHandoffThroughTransientFailure();
}finally{if(handoffPollInFlightAt===startedAt)handoffPollInFlight=false}
renderHandoff();renderBlockerNotice();renderPriorHandoff();
}
// v2.4.17.3: a slow/failed status read (storage queue stall, worker restart) is
// NOT proof that the HANDOFF ended. Keep the last verified record - its absolute
// dueAt keeps the 15s/30s countdown running in this strip - for a bounded grace.
function keepHandoffThroughTransientFailure(){
const now=Date.now();
if(!handoffStatusFailedSince)handoffStatusFailedSince=now;
if(handoffInfo&&now-handoffStatusFailedSince<=HANDOFF_STATUS_GRACE_MS)return;
handoffInfo=null;handoffRole='other';priorHandoffBlocker=null;
}
function placeBrownNotice(pill){
const rect=node?.getBoundingClientRect();
if(!rect?.width||!rect.height)return false;
const gap=8,margin=8;
const formRect=anchoredForm?.isConnected?anchoredForm.getBoundingClientRect():lastComposerRect;
const rightBoundary=Math.min(innerWidth-margin,formRect?.right??innerWidth-margin);
const layout=window.CS3_UNIFIED_NOTICE.besideBadge(
pill,rect,rightBoundary,{gap,margin,anchorName:cssAnchorsSupported?CHIP_ANCHOR:''}
);
if(!layout.ok)return false;
return true;
}
function composerDraftPresent(){
const el=activeComposerEditor;
if(!el?.isConnected||!anchoredForm?.isConnected||!anchoredForm.contains(el))return false;
const value=(el.matches('textarea,input')?el.value:(el.innerText||el.textContent)||'');
return !!String(value).replace(/[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g,'').trim();
}
function composerAttachmentPresent(){
const form=activeComposerEditor?.closest('form');
if(!form?.isConnected)return false;
if([...form.querySelectorAll('input[type="file"]')].some(input=>input.files?.length>0))return true;
const preview=/(?:^|[-_])(?:attachment|file|upload|image)[-_]?(?:preview|thumbnail|chip|card|tile|item)(?:[-_]|$)|(?:^|[-_])(?:preview|thumbnail)[-_]?(?:attachment|file|upload|image)(?:[-_]|$)/i;
return [...form.querySelectorAll('[data-testid]')].some(el=>{
const name=el.getAttribute('data-testid')||'';
return preview.test(name)&&!/(?:button|trigger|picker|menu|action|control)/i.test(name)&&
el.getClientRects().length>0&&!el.closest('[role="dialog"],[role="menu"]');
});
}
function isOwnedContinuationDraft(){
const owned=window.__CS3_OWNED_CONTINUATION_DRAFT;
const s=pauseState,p=s?.pending;
if(!owned||!s?.enabled||!p||
owned.editor!==activeComposerEditor||!owned.editor?.isConnected||
owned.conversation!==currentConversationId()||s.conversation!==owned.conversation||
p.conversation!==owned.conversation||p.signature!==owned.signature||
!Number.isFinite(owned.createdAt)||Date.now()-owned.createdAt>120000)return false;
const phrase=String(s.settings?.phrase||'').trim();
const el=activeComposerEditor;
const actual=String(el?.matches('textarea,input')?el.value:(el?.innerText||el?.textContent)||'').replace(/[\u00AD\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g,'').trim();
return !!phrase && actual===phrase;
}
function refreshComposerDraft(force=false){
const next=composerDraftPresent();
if(hasDraftInComposer===next&&!force)return;
hasDraftInComposer=next;
renderBlockerNotice();
}
function onComposerInput(event){
if(!activeComposerEditor?.contains?.(event.target)&&event.target!==activeComposerEditor)return;
const owned=window.__CS3_OWNED_CONTINUATION_DRAFT;
if(owned?.editor===activeComposerEditor&&owned.phase!=='inserting'&&event.isTrusted){
delete window.__CS3_OWNED_CONTINUATION_DRAFT;
}
refreshComposerDraft(true);
clearTimeout(manualDraftRefresh);
manualDraftRefresh=setTimeout(()=>refreshComposerDraft(true),40);
}
function makeResumeAtNotice(){
if(resumeAtNotice?.isConnected)return;
const ui=window.CS3_UNIFIED_NOTICE;
resumeAtNotice=document.createElement('div');
resumeAtNotice.id='relay-resume-at-countdown';
resumeAtNotice.className='cs3-notice-row';
resumeAtNotice.setAttribute('data-cs3-no-tooltip','');
resumeAtNotice.setAttribute('role','timer');
resumeAtNotice.style.cssText=BROWN_PILL_STYLE;
resumeAtCaption=document.createElement('span');
resumeAtCaption.className='cs3-notice-caption';
resumeAtCaption.style.cssText='font-variant-numeric:tabular-nums;white-space:nowrap;';
const actions=ui.actions();
async function takeResumeAtAction(type){
if(resumeAtActionBusy)return;
const snapshot=resumeAtInfo;
if(!snapshot||snapshot.conversation!==currentConversationId())return;
resumeAtActionBusy=true;
for(const button of [resumeAtStop,resumeAtPause,resumeAtNow])button.disabled=true;
try{
const result=await cs3SendPageMessage({type});
if(!result?.ok){resumeAtActionError=String(result?.error||badgeText('Action not available'));}
else{resumeAtActionError='';resumeAtInfo=result.resumeAt||null;}
await pollResumeAt();
}catch(e){resumeAtActionError=String(e).slice(0,120)}
finally{resumeAtActionBusy=false;paintResumeAtCountdown()}
}
resumeAtStop=ui.button('stop',event=>{if(event.isTrusted)void takeResumeAtAction('CS3_RESUME_AT_CANCEL')});
resumeAtPause=ui.button('pause',event=>{if(event.isTrusted)void takeResumeAtAction(resumeAtInfo?.phase==='paused'?
'CS3_RESUME_AT_RESUME':'CS3_RESUME_AT_PAUSE')});
resumeAtNow=ui.button('now',event=>{if(event.isTrusted)void takeResumeAtAction('CS3_RESUME_AT_NOW')});
actions.append(resumeAtPause,resumeAtStop,resumeAtNow);
resumeAtNotice.append(resumeAtCaption,actions);
document.body.appendChild(resumeAtNotice);
}
function revealResumeAt(show){
if(!resumeAtNotice||resumeAtNotice.style.visibility===(show?'visible':'hidden'))return;
resumeAtNotice.style.visibility=show?'visible':'hidden';
resumeAtNotice.style.opacity=show?'1':'0';
resumeAtNotice.style.transform=show?'translateY(0)':'translateY(6px)';
resumeAtNotice.style.pointerEvents=show?'auto':'none';
window.CS3_UNIFIED_NOTICE?.requestReconcile?.();
}
function paintResumeAtCountdown(){
const row=resumeAtInfo,now=Date.now();
const isCurrent=!!row&&row.conversation===currentConversationId();
const paused=isCurrent&&row.phase==='paused';
const counting=isCurrent&&row.phase==='scheduled'&&
now>=Number(row.scheduledAt)&&now<Number(row.sendNotBefore);
const sending=isCurrent&&(['dispatched','claimed','click-authorized'].includes(row.phase)||
(row.phase==='scheduled'&&now>=Number(row.sendNotBefore)));
if(!alive||(!counting&&!sending&&!paused)||!node?.isConnected||node.style.visibility!=='visible'){
revealResumeAt(false);return;
}
makeResumeAtNotice();
const lang=window.CS3_I18N;
const remaining=window.CS3_UNIFIED_NOTICE.secondsUntil(row.sendNotBefore,now);
const pausedSeconds=window.CS3_UNIFIED_NOTICE.secondsUntil(Date.now()+Number(row.remainingMs||0),Date.now());
const label=resumeAtActionError?(lang?.format('Resume at · {reason}',{reason:resumeAtActionError})||('Resume at · '+resumeAtActionError)):
paused?(lang?.format('Resume at · Paused · {seconds} sec left',{seconds:pausedSeconds})||('Resume at · Paused · '+pausedSeconds+' sec left')):
counting?(lang?.format('Resume at · Send in {seconds} sec',{seconds:remaining})||('Resume at · Send in '+remaining+' sec')):
(lang?.t('Resume at · Verifying send…')||'Resume at · Verifying send…');
window.CS3_UNIFIED_NOTICE.setAction(resumeAtPause,paused?'resume':'pause');
resumeAtPause.disabled=resumeAtActionBusy||sending;
resumeAtNow.disabled=resumeAtActionBusy||sending||paused;
resumeAtStop.disabled=resumeAtActionBusy||sending;
window.CS3_UNIFIED_NOTICE.paintText(resumeAtCaption,label);
resumeAtNotice.setAttribute('aria-label',label);
const visible=resumeAtNotice.style.visibility==='visible';
if((!visible||now-lastResumeAtLayout>=900)){
lastResumeAtLayout=now;
if(!placeBrownNotice(resumeAtNotice)){revealResumeAt(false);return;}
}
if(!visible)revealResumeAt(true);
}
async function pollResumeAt(){
if(!alive)return;
try{
const result=await cs3SendPageMessage({type:'CS3_RESUME_AT_BADGE_STATUS'});
if(!alive)return;
resumeAtInfo=result?.ok?result.resumeAt||null:null;
}catch(_e){resumeAtInfo=null}
paintResumeAtCountdown();
}
const BROWN_PILL_STYLE='position:fixed;z-index:2147483002;display:flex;align-items:center;gap:8px;height:30px;max-width:calc(100vw - 16px);box-sizing:border-box;border-radius:999px;padding:0 7px 0 12px;background:rgba(93,54,32,.97);color:#fff;box-shadow:0 2px 12px rgba(0,0,0,.18);font:650 13px/1.3 system-ui,-apple-system,Segoe UI,sans-serif;white-space:nowrap;opacity:0;visibility:hidden;pointer-events:none;transform:translateY(6px);transition:opacity .22s ease,transform .22s ease,visibility 0s linear .22s;';
function showPauseNotice(show){
if(!pauseNotice)return;
pauseNotice.style.visibility=show?'visible':'hidden';
pauseNotice.style.opacity=show?'1':'0';
pauseNotice.style.transform=show?'translateY(0)':'translateY(6px)';
pauseNotice.style.pointerEvents=show?'auto':'none';
window.CS3_UNIFIED_NOTICE?.requestReconcile?.();
if(show)placeBrownNotice(pauseNotice);
window.CS3_UNIFIED_NOTICE?.requestReconcile?.();
const realBlocker=show&&pauseNotice?.dataset.noticeTone!=='information';
document.documentElement.toggleAttribute('data-relay-draft-notice',realBlocker&&hasDraftInComposer);
document.documentElement.toggleAttribute('data-relay-blocker-active',realBlocker);
}
function makePauseNotice(){
if(pauseNotice?.isConnected)return;
const ui=window.CS3_UNIFIED_NOTICE;
pauseNotice=document.createElement('div');pauseNotice.id='relay-pause-notice';
pauseNotice.className='cs3-notice-row';pauseNotice.setAttribute('data-cs3-no-tooltip','');
pauseNotice.setAttribute('role','status');pauseNotice.setAttribute('aria-live','polite');
pauseNotice.style.cssText=BROWN_PILL_STYLE;
pauseCaption=document.createElement('span');pauseCaption.className='cs3-notice-caption';
pauseCaption.style.cssText='min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
const actions=ui.actions();
pauseStop=ui.button('stop',async event=>{
event.preventDefault();event.stopPropagation();
if(!event.isTrusted||pauseActionBusy||!pauseState?.enabled)return;
pauseActionBusy=true;pauseStop.disabled=true;pauseResume.disabled=true;
try{
const r=await cs3SendPageMessage({type:'CS3_STOP'});
if(!r?.ok){pauseError=String(r?.error||badgeText('Stop was not confirmed'));}
else{pauseError='';pauseState=r.state||{enabled:false,paused:false};}
}catch(e){pauseError=window.CS3_I18N?.format?.('Stop unavailable: {reason}',{reason:String(e)})||(badgeText('Stop unavailable: ')+String(e))}
finally{pauseActionBusy=false;await poll();renderBlockerNotice()}
});
pauseResume=ui.button('resume',async event=>{
event.preventDefault();event.stopPropagation();
if(!event.isTrusted||pauseActionBusy||!pauseState?.enabled|| (pauseState.paused&&pauseState.securityHold))return;
const resuming=!!pauseState.paused;
pauseActionBusy=true;pauseResume.disabled=true;pauseStop.disabled=true;
try{
const visible=(!resuming&&typeof window.__CS3_COUNTDOWN_SNAPSHOT==='function')?
window.__CS3_COUNTDOWN_SNAPSHOT():null;
const r=await cs3SendPageMessage({type:resuming?'CS3_RESUME':'CS3_PAUSE',
...(visible||{})});
if(!r?.ok){pauseError=String(r?.error||(resuming?badgeText('Resume was not confirmed'):badgeText('Pause was not confirmed')));}
else{pauseError='';pauseState=r.state||pauseState;}
}catch(e){pauseError=window.CS3_I18N?.format?.('Resume unavailable: {reason}',{reason:String(e)})||(badgeText('Resume unavailable: ')+String(e))}
finally{pauseActionBusy=false;await poll();renderBlockerNotice()}
});
pauseNow=ui.button('now');pauseNow.disabled=true;pauseNow.hidden=true;
pauseNow.setAttribute('aria-label',badgeText('Continue Now unavailable while paused'));
actions.append(pauseResume,pauseStop,pauseNow);
pauseNotice.append(pauseCaption,actions);
document.body.appendChild(pauseNotice);void pauseNotice.offsetWidth;
}
function currentConversationId(){
return scChatPageIdentity().conversation||'';
}
function freshMonitorStatus(){
const value=window.__CS3_MONITOR_NOTICE_STATUS;
if(!value||value.version!==BADGE_VERSION||value.conversation!==currentConversationId()||
!Number.isFinite(value.at)||Date.now()-value.at>8000)return null;
if(value.activeGeneration===true)lastGenerationSeen={conversation:value.conversation,at:Date.now()};
return value;
}
const deriveBlocker=window.__CS3BadgeFactories.blocker({
getPauseState:()=>pauseState,getLastWorkerStateAt:()=>lastWorkerStateAt,
getHandoffInfo:()=>handoffInfo,getHandoffRole:()=>handoffRole,
getActiveComposerEditor:()=>activeComposerEditor,getLastGenerationSeen:()=>lastGenerationSeen,
getHasDraftInComposer:()=>hasDraftInComposer,setHasDraftInComposer:v=>{hasDraftInComposer=v},
currentConversationId,handoffIsForTab,freshMonitorStatus,composerDraftPresent,
composerAttachmentPresent,isOwnedContinuationDraft
});
function cleanNoticeText(value){
const text=String(value??'').replace(/\s*[—–]\s*/g,'. ').replace(/\s+/g,' ').trim();
return text.replace(/\.\s*\./g,'.');
}

function renderBlockerNotice(){
const reason=deriveBlocker();
const ownCountdown=document.getElementById('relay-countdown');
if(reason?.reason==='response-changed'&&ownCountdown?.isConnected&&
ownCountdown.style.visibility==='visible'){
lastBlockerReason='';showPauseNotice(false);return;
}
if(!alive||!reason||!node?.isConnected||node.style.visibility!=='visible'){
lastBlockerReason='';showPauseNotice(false);return;
}
makePauseNotice();
const informative=reason.tone==='information'&&!pauseError;
pauseNotice.dataset.noticeTone=informative?'information':'warning';
pauseNotice.classList.toggle('cs3-notice-information',informative);
const localized=window.CS3_I18N?.t(reason.caption)||reason.caption;
const caption=cleanNoticeText(pauseError?localized+'. '+pauseError:(informative?'ℹ ' :'')+localized);
if(pauseCaption.textContent!==caption)pauseCaption.textContent=caption;
pauseCaption.setAttribute('aria-label',caption);
pauseNotice.dataset.noticeState=reason.reason;
lastBlockerReason=reason.reason;
window.CS3_UNIFIED_NOTICE.setAction(pauseResume,reason.paused?'resume':'pause');
pauseResume.disabled=pauseActionBusy||
(reason.paused?!reason.canResume:reason.canPause===false);
pauseStop.disabled=pauseActionBusy;
// A Pause that this state can never accept (the limit) is hidden, not shown
// disabled: Stop, or raising the maximum in the popup, are the ways on.
pauseResume.hidden=!reason.paused&&reason.canPause===false;
pauseNow.disabled=true;
pauseNow.setAttribute('aria-label',window.CS3_I18N?.format?.('Continue Now unavailable: {reason}',{reason:badgeText(reason.caption)})||(badgeText('Continue Now unavailable: ')+badgeText(reason.caption)));
pauseNow.removeAttribute('title');
showPauseNotice(true);
}
function paintHandoffCountdown(){
if(!alive||!handoffIsForTab()||!handoffLabel?.isConnected)return;
const h=handoffInfo,lang=window.CS3_I18N;
const paused=h.phase==='paused';
const openDue=h.phase==='wait-open'?Math.max(Number(h.dueAt)||0,Number(h.openNotBefore)||0):Number(h.dueAt)||0;
const sec=paused?Math.max(0,Math.ceil((Number(h.remainingMs)||0)/1000)):
window.CS3_UNIFIED_NOTICE.secondsUntil(openDue);
const mode=paused?'handoff-paused':h.phase==='wait-send'?'handoff-send':'handoff-open';
const caption=lang?.formatCountdown?.(mode,sec)||('HANDOFF · '+sec+'s');
const waitingForSafety=(h.phase==='wait-open'||h.phase==='wait-send')&&!paused&&openDue>0&&Date.now()>=openDue;
const visibleCaption=h.phase==='wait-foreground'?(h.foregroundWaitReason==='generation-active'?
(lang?.t('HANDOFF waiting for reply')||'HANDOFF waiting for reply'):
(lang?.t('HANDOFF waiting for this tab')||'HANDOFF waiting for this tab')):
waitingForSafety?(lang?.t('HANDOFF · checking safe transition…')||'HANDOFF · checking safe transition…'):caption;
const errorVisible=handoffControlError&&Date.now()<handoffControlErrorUntil;
const displayCaption=errorVisible?('HANDOFF: '+handoffControlError):visibleCaption;
if(window.CS3_UNIFIED_NOTICE.paintText(handoffLabel,displayCaption)){
const nowText=lang?.t('CONTINUE NOW')||'CONTINUE NOW';
handoffText.setAttribute('aria-label',errorVisible?displayCaption:
(paused||h.phase==='wait-foreground'||waitingForSafety)?
cleanNoticeText(visibleCaption):cleanNoticeText(caption+'. '+nowText));
}
handoffText.disabled=paused||h.phase==='wait-foreground'||waitingForSafety;
handoffNowButton.disabled=handoffText.disabled||handoffControlBusy||handoffPauseBusy||paused;
handoffText.style.cursor=handoffText.disabled?'default':'pointer';
handoffPill.style.cursor=handoffText.disabled?'default':'pointer';
handoffPill.dataset.csSkipCountdown=handoffText.disabled?'false':'true';
}
function renderHandoff(){
if(!alive)return;
if(!handoffIsForTab()||!node?.isConnected||node.style.visibility!=='visible'){revealHandoff(false);return}
makeHandoffPill();
// A stale compact notice from a previous transfer must not mask the current
// target HANDOFF countdown while the two content agents reconcile.
handoffPill.dataset.cs3TransferId=String(handoffInfo.transferId||'');
paintHandoffCountdown();
const paused=handoffInfo.phase==='paused',h=handoffInfo;
window.CS3_UNIFIED_NOTICE.setAction(handoffPause,paused?'resume':'pause');
handoffPause.disabled=h.phase==='wait-foreground'||handoffPauseBusy||handoffControlBusy;
handoffStop.disabled=handoffControlBusy||handoffPauseBusy;
if(!placeBrownNotice(handoffPill)){revealHandoff(false);return}
revealHandoff(true);
window.CS3_UNIFIED_NOTICE?.requestReconcile?.();
}

let onLayer=null,offLayer=null;
const onBadgePing=(message,_sender,sendResponse)=>{
if(message?.type==='CS3_RESUME_AT_BADGE_UPDATE'){
const row=message.resumeAt;
resumeAtInfo=row?.conversation===currentConversationId()?row:null;
paintResumeAtCountdown();
sendResponse({ok:true});return false;
}
if(message?.type==='RELAY_SHORTCUT_FEEDBACK'){
showShortcutFeedback(message.text);
lastPoll=Date.now();void poll();
sendResponse({ok:alive});return false;
}
if(message?.type!=='CS3_BADGE_PING')return;
sendResponse({ok:alive,version:BADGE_VERSION,visible:!!node?.isConnected,
noticeControlsReady:typeof window.CS3_UNIFIED_NOTICE?.actions==='function'&&typeof window.CS3_UNIFIED_NOTICE?.button==='function'});
return false;
};
chrome.runtime.onMessage.addListener(onBadgePing);
// Keyboard shortcut feedback (13-shortcuts.js): one short line above Relay's
// controls for a moment. Display only: no focus, no pointer input, no control.
// The live region exists before its text changes, so it is announced once.
let shortcutFeedback=null,shortcutFeedbackTimer=null;
function placeShortcutFeedback(){
if(!shortcutFeedback)return;
const rows=['relay-status-badge','relay-countdown','relay-pause-notice'].map(id=>document.getElementById(id))
.filter(el=>el?.isConnected&&getComputedStyle(el).visibility==='visible').map(el=>el.getBoundingClientRect())
.filter(r=>r.width&&r.height);
const height=shortcutFeedback.offsetHeight||28;
if(rows.length){
const top=Math.min(...rows.map(r=>r.top)),left=Math.min(...rows.map(r=>r.left));
shortcutFeedback.style.left=Math.max(8,Math.min(left,innerWidth-shortcutFeedback.offsetWidth-8))+'px';
shortcutFeedback.style.top=Math.max(8,top-height-8)+'px';
}else{
shortcutFeedback.style.left=Math.max(8,(innerWidth-shortcutFeedback.offsetWidth)/2)+'px';
shortcutFeedback.style.top=Math.max(8,innerHeight-height-120)+'px';
}
}
function showShortcutFeedback(text){
if(!alive||typeof text!=='string'||!text.trim())return;
const fresh=!shortcutFeedback?.isConnected;
if(fresh){
shortcutFeedback=document.createElement('div');shortcutFeedback.id='relay-shortcut-feedback';
shortcutFeedback.setAttribute('role','status');shortcutFeedback.setAttribute('aria-live','polite');
shortcutFeedback.setAttribute('data-cs3-no-tooltip','');shortcutFeedback.dir='auto';
document.body.appendChild(shortcutFeedback);
}
const label=window.CS3_I18N?.t?.(text.slice(0,160))||text.slice(0,160);
const paint=()=>{
if(!alive||!shortcutFeedback)return;
shortcutFeedback.textContent=label;placeShortcutFeedback();shortcutFeedback.dataset.visible='true';
clearTimeout(shortcutFeedbackTimer);
shortcutFeedbackTimer=setTimeout(()=>{
if(!shortcutFeedback)return;shortcutFeedback.dataset.visible='false';
// Clear the faded text so a later read of the page does not find it.
shortcutFeedbackTimer=setTimeout(()=>{if(shortcutFeedback)shortcutFeedback.textContent=''},300);
},2600);
};
if(fresh)setTimeout(paint,60);else paint();
}
function reveal(show){
if(!node)return;
node.style.visibility=show?'visible':'hidden';
node.style.opacity=show?'1':'0';
node.style.transform=show?'translateY(0)':'translateY(6px)';
node.style.pointerEvents=show?'auto':'none';
}
function clearComposerAnchor(){
if(anchoredForm){
try{
if(originalAnchorValue)anchoredForm.style.setProperty('anchor-name',originalAnchorValue,originalAnchorPriority);
else anchoredForm.style.removeProperty('anchor-name');
}catch(_e){}
}
anchoredForm=null;originalAnchorValue='';originalAnchorPriority='';
}
function attachComposerAnchor(form){
if(!cssAnchorsSupported||!form)return false;
if(anchoredForm===form)return true;
clearComposerAnchor();
anchoredForm=form;
const existing=form.style.getPropertyValue('anchor-name');
originalAnchorValue=existing===COMPOSER_ANCHOR?'':existing;
originalAnchorPriority=originalAnchorValue?form.style.getPropertyPriority('anchor-name'):'';
form.style.setProperty('anchor-name',COMPOSER_ANCHOR);
return true;
}
function cleanup(){
alive=false;clearInterval(timer);clearTimeout(layoutDebounce);
layoutObserver?.disconnect();modalStateObserver?.disconnect();composerSizeObserver?.disconnect();
window.removeEventListener('resize',onLayoutEvent);
window.removeEventListener('cs3:monitor-notice',onMonitorStatus);
document.removeEventListener('visibilitychange',onLayoutEvent);
document.removeEventListener('click',onPageClick,true);
document.removeEventListener('input',onComposerInput,true);
document.removeEventListener('change',onComposerInput,true);
document.removeEventListener('compositionend',onComposerInput,true);
document.removeEventListener('paste',onComposerInput,true);
document.removeEventListener('keydown',onPageKey,true);
window.removeEventListener('scroll',onScroll,true);
window.visualViewport?.removeEventListener('resize',onLayoutEvent);
window.visualViewport?.removeEventListener('scroll',onScroll);
clearComposerAnchor();
setComposerCovered(false);
document.documentElement.removeAttribute('data-relay-tab-paused');
document.documentElement.removeAttribute('data-relay-draft-notice');
document.documentElement.removeAttribute('data-relay-blocker-active');
clearTimeout(manualDraftRefresh);
modalVisibilityStyle.remove();
try{chrome.runtime.onMessage.removeListener(onBadgePing)}catch(_e){}
if(node?.isConnected)node.remove();
if(handoffPill?.isConnected)handoffPill.remove();
if(pauseNotice?.isConnected)pauseNotice.remove();
if(priorHandoffNotice?.isConnected)priorHandoffNotice.remove();
if(resumeAtNotice?.isConnected)resumeAtNotice.remove();
clearTimeout(shortcutFeedbackTimer);if(shortcutFeedback?.isConnected)shortcutFeedback.remove();shortcutFeedback=null;
node=null;onLayer=null;offLayer=null;handoffPill=null;handoffInfo=null;priorHandoffNotice=null;priorHandoffBlocker=null;pauseNotice=null;pauseState=null;resumeAtNotice=null;resumeAtInfo=null;resumeAtStop=null;resumeAtPause=null;resumeAtNow=null;
}
window.__csStatusBadgeCleanup=cleanup;
function makeLayer(isOn){
const layer=document.createElement('span');
layer.className=isOn?'cs3-badge-on':'cs3-badge-off';
layer.style.cssText='grid-area:1 / 1;display:flex;align-items:center;justify-content:center;gap:7px;height:30px;box-sizing:border-box;padding:0 13px;border-radius:999px;white-space:nowrap;min-width:max-content;pointer-events:none;transition:opacity '+FADE_MS+'ms ease;';
layer.style.background=isOn?'rgba(16,112,75,.97)':'rgba(155,35,44,.97)';
const icon=document.createElement('img');
icon.alt='';icon.width=19;icon.height=19;
icon.src=chrome.runtime.getURL('assets/images/icons/app/icon32.png');
icon.style.cssText='width:19px;height:19px;object-fit:contain;display:block;flex-shrink:0;';
const label=document.createElement('span');label.dir='auto';
label.textContent=badgeText(isOn?'Conversation Relay enabled':'Conversation Relay disabled');
layer.append(icon,label);
return layer;
}
function create(){
if(node?.isConnected)return;
node=document.createElement('button');node.id=ID;node.type='button';
node.setAttribute('data-cs3-no-tooltip','');node.dir='ltr';
node.style.cssText='anchor-name:--relay-status-pill;position:fixed;z-index:2147483001;display:grid;grid-template-columns:max-content;align-items:center;padding:0;border:0;border-radius:999px;background:transparent;color:white;font:650 13px/1.4 system-ui,-apple-system,Segoe UI,sans-serif;box-shadow:0 2px 12px rgba(0,0,0,.17);height:30px;box-sizing:border-box;white-space:nowrap;cursor:pointer;user-select:none;opacity:0;visibility:hidden;pointer-events:none;transform:translateY(6px);transition:opacity .22s ease,transform .22s ease,visibility 0s linear .22s;';
onLayer=makeLayer(true);offLayer=makeLayer(false);
onLayer.style.opacity='0';offLayer.style.opacity='0';
node.append(onLayer,offLayer);
node.addEventListener('click',async event=>{
if(!event.isTrusted)return;
event.preventDefault();event.stopPropagation();
try{await cs3SendPageMessage({type:'CS3_OPEN_POPUP'})}
catch(e){/* Popup may be unavailable while Chrome reloads the extension. */}
});
document.body.appendChild(node);
void node.offsetWidth;
}
const foreignComposerSelector='nav,aside,[role="dialog"],[role="alertdialog"],'+
'[data-message-author-role],[data-testid^="conversation-turn-"],'+
'[data-testid="chatgpt-writing-block"],[class*="WritingBlock"],'+
'[class*="writing-block"],[class*="DilResponseRoot"],'+
'[class*="DilRenderer"],[class*="MarkdownRoot"],'+
'[class*="PortalBoundary-"],#relay-countdown,'+
'#relay-handoff-automatic,#relay-handoff-countdown';
const composerEditorSelector='#prompt-textarea,[data-testid="prompt-textarea"],'+
'[contenteditable="true"][role="textbox"],'+
'[contenteditable="true"][data-lexical-editor="true"],'+
'.ProseMirror[contenteditable="true"],textarea[placeholder],textarea[aria-label]';
const controlVisible=button=>{if(!button.isConnected||button.disabled)return false;
const r=button.getBoundingClientRect();const cs=getComputedStyle(button);
return r.width>0&&r.height>0&&cs.visibility!=='hidden'&&cs.display!=='none'};
function composerInForeground(editor,form){
if(!editor?.isConnected||!form?.isConnected)return false;
for(const modal of document.querySelectorAll('dialog:modal,[role="dialog"][aria-modal="true"],[role="alertdialog"][aria-modal="true"]')){
if(form.contains(modal)||modal.contains(form)||modal.closest('#cs3-teacher,#relay-handoff-automatic,[id^="chatsequel-"]'))continue;
const rect=modal.getBoundingClientRect(),cs=getComputedStyle(modal);
if(rect.width>0&&rect.height>0&&cs.display!=='none'&&cs.visibility!=='hidden'&&cs.opacity!=='0')return false;
}
const r=editor.getBoundingClientRect();
if(r.width<1||r.height<1)return false;
const y=Math.min(innerHeight-1,Math.max(0,r.top+r.height*.55));
if(y<r.top||y>=r.bottom)return false;
for(const fraction of [.5,.23,.77]){
const x=Math.min(innerWidth-1,Math.max(0,r.left+r.width*fraction));
if(x<r.left||x>=r.right)continue;
const hit=document.elementFromPoint(x,y);
if(hit&&(hit===editor||editor.contains(hit)||form.contains(hit)))return true;
}
return false;
}
const {nativeComposerPopupOpen,verifiedComposer}=window.__CS3BadgeFactories.composer({
composerEditorSelector,foreignComposerSelector,controlVisible,composerInForeground
});
function position(){
if(!alive||!node?.isConnected)return;
layoutRefreshes++;
const anchor=verifiedComposer();
const hostRect=anchor?.rect;
lastComposerRect=hostRect||null;
if(!hostRect){
setComposerCovered(true);
clearComposerAnchor();
composerSizeObserver?.disconnect();
if(node.style.visibility==='visible')window.CS3_GRAPHIC_TOOLTIPS?.install({mode:'page'})?.hide?.();
reveal(false);revealHandoff(false);showPauseNotice(false);revealPriorHandoff(false);
activeComposerEditor=null;hasDraftInComposer=false;lastPositioned=false;return;
}
if(nativeComposerPopupOpen(anchor.form)){
setComposerCovered(true);
if(node.style.visibility==='visible')window.CS3_GRAPHIC_TOOLTIPS?.install({mode:'page'})?.hide?.();
return;
}
setComposerCovered(false);
activeComposerEditor=anchor.form.querySelector(composerEditorSelector);
hasDraftInComposer=composerDraftPresent();
const rtl=['he','ar','fa'].includes(window.CS3_I18N?.language);
const wasForm=anchoredForm;
if(cssAnchorsSupported&&attachComposerAnchor(anchor.form)){
node.style.setProperty('position-anchor',COMPOSER_ANCHOR);
node.style.top='max(8px, calc(anchor(top) - '+(node.offsetHeight+COMPOSER_GAP_PX)+'px))';
node.style.left=rtl?'auto':'calc(anchor(left) + 8px)';
node.style.right=rtl?'calc(anchor(right) + 8px)':'auto';
const actual=node.getBoundingClientRect();
if(Math.abs(actual.top-Math.max(8,hostRect.top-(node.offsetHeight+COMPOSER_GAP_PX)))>24 ||
actual.left<0 || actual.right>innerWidth+2){
node.style.removeProperty('position-anchor');
clearComposerAnchor();
}
}
if(!anchoredForm){
node.style.removeProperty('position-anchor');
const controls=anchor.controls;
const edges=controls.map(btn=>btn.getBoundingClientRect()).filter(b=>b.width>0&&b.height>0&&Math.abs(b.bottom-hostRect.bottom)<220).map(b=>b.right);
const edge=edges.length?Math.max(...edges)+8:hostRect.right;
const maxLeft=Math.max(8,innerWidth-node.offsetWidth-8);
const left=rtl?Math.max(8,Math.min(maxLeft,edge-node.offsetWidth)):
Math.max(8,Math.min(maxLeft,hostRect.left+8));
node.style.left=left+'px';node.style.right='auto';
node.style.top=Math.max(8,hostRect.top-node.offsetHeight-COMPOSER_GAP_PX)+'px';
}
if(wasForm!==anchoredForm||!lastPositioned){
composerSizeObserver?.disconnect();
composerSizeObserver?.observe(anchor.form);
}
for(const layer of [onLayer,offLayer])layer.lastElementChild.dir=rtl?'rtl':'ltr';
lastPositioned=true;
reveal(true);localize();renderHandoff();renderBlockerNotice();renderPriorHandoff();paintResumeAtCountdown();
}
function queuePosition(delay=140){
if(!alive)return;
layoutEventCalls++;
clearTimeout(layoutDebounce);
layoutDebounce=setTimeout(()=>{layoutDebounce=null;position();},delay);
}
function onLayoutEvent(){queuePosition(120)}
function onMonitorStatus(){if(alive&&pauseState?.enabled)renderBlockerNotice()}
window.addEventListener('cs3:monitor-notice',onMonitorStatus);
function onPageClick(event){
if(event.target?.closest?.('[id^="chatsequel-"],[id^="relay-"],#cs3-teacher'))return;
queuePosition(event.target?.closest?.('form')?0:80);
}
function onPageKey(event){if(event.key==='Escape')queuePosition(130)}
function onScroll(){
if(!alive)return;
if(!anchoredForm){queuePosition(100);return}
if(priorHandoffBlocker?.canOpenPreviousTab||handoffIsForTab()||['scheduled','paused'].includes(resumeAtInfo?.phase)||pauseState?.paused||hasDraftInComposer){
renderPriorHandoff();renderHandoff();renderBlockerNotice();paintResumeAtCountdown();
}
}
function watchModalState(){
if(!modalStateObserver)return;
modalStateObserver.disconnect();
for(const modal of document.querySelectorAll(
'dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"],'+
'[role="menu"],[role="listbox"],[data-radix-popper-content-wrapper],'+
'form button[aria-haspopup],form button[aria-expanded],form button[data-state]')){
if(modal.closest('[id^="chatsequel-"],[id^="relay-"],#cs3-teacher'))continue;
modalStateObserver.observe(modal,{attributes:true,
attributeFilter:['style','class','open','aria-hidden','aria-modal','aria-expanded','data-state']});
}
}
function relevantStructureChange(records){
if(anchoredForm&&!anchoredForm.isConnected)return true;
const watch='form,[role="dialog"],[role="alertdialog"],dialog,[aria-modal="true"],'+
'[role="menu"],[role="listbox"],[data-radix-popper-content-wrapper],'+
'[data-slot="dropdown-menu-content"],[data-testid*="composer-menu"],'+
'[data-testid*="attachment-menu"],#prompt-textarea,[data-testid="prompt-textarea"],'+
'[aria-label="Ask ChatGPT"]';
for(const record of records){
if(record.target?.closest?.('[id^="chatsequel-"],[id^="relay-"],#cs3-teacher'))continue;
if(record.type==='attributes')return true;
for(const item of [...record.addedNodes,...record.removedNodes]){
if(item.nodeType!==1)continue;
if((item.id?.startsWith('chatsequel-')||item.id?.startsWith('relay-'))||item.id==='cs3-teacher')continue;
if(item.closest?.('[class*="MarkdownRoot"],[class*="DilResponseRoot"]'))continue;
if(item.matches?.(watch)||item.querySelector?.(watch))return true;
}
}
return false;
}
function setEnabled(value){
const current=!!value;
create();
if(enabled!==current){
enabled=current;
onLayer.style.opacity=current?'1':'0';
offLayer.style.opacity=current?'0':'1';
onLayer.setAttribute('aria-hidden',String(!current));
offLayer.setAttribute('aria-hidden',String(current));
}
const onLabel=onLayer?.querySelector('span'),offLabel=offLayer?.querySelector('span');
const onText=badgeText('Conversation Relay enabled'),offText=badgeText('Conversation Relay disabled');
if(onLabel&&onLabel.textContent!==onText)onLabel.textContent=onText;
if(offLabel&&offLabel.textContent!==offText)offLabel.textContent=offText;
const ariaText=badgeText(current?'Conversation Relay enabled':'Conversation Relay disabled')+' — '+badgeText('Open Conversation Relay');
if(node.getAttribute('aria-label')!==ariaText)node.setAttribute('aria-label',ariaText);
if(!lastPositioned&&!layoutDebounce)queuePosition(80);
}
// v2.4.46: the pill used to be created only AFTER the first CS3_STATE answer. When the worker is slow
// (storage queue stall) or asleep the pill never appeared until the popup woke it. The last worker-confirmed
// state is kept per browser tab (sessionStorage), shown at once, and corrected by the first real answer.
const CS3_BADGE_HINT_KEY='relay-badge-last-enabled-v1';
function cs3RememberEnabled(value){
try{sessionStorage.setItem(CS3_BADGE_HINT_KEY,JSON.stringify({enabled:!!value,at:Date.now()}))}catch(_e){}
try{localStorage.setItem(CS3_BADGE_HINT_KEY,JSON.stringify({enabled:!!value,at:Date.now()}))}catch(_e){}
}
function cs3RestoreEnabledHint(){
// v2.4.47: the pill must ALWAYS be visible. Order: this tab's last confirmed state, then the last state confirmed in ANY
// chatgpt.com tab (localStorage), then a plain 'disabled' pill. The first real worker answer always overrides it.
if(enabled!==null)return;
const read=store=>{try{const h=JSON.parse(store.getItem(CS3_BADGE_HINT_KEY)||'null');
return h&&typeof h.enabled==='boolean'&&Date.now()-Number(h.at)<7*24*3600*1000?h.enabled:null}catch(_e){return null}};
let hint=read(sessionStorage);if(hint===null)hint=read(localStorage);
setEnabled(hint===null?false:hint);
}
async function poll(){
if(!alive)return;
// v2.4.17.3: never stack CS3_STATE requests while the worker is slow (storage
// queue stall). Piling them up made the stall worse and aged lastWorkerStateAt
// past the blocker threshold. A hung request is abandoned after 10s.
const startedAt=Date.now();
if(statePollInFlight&&startedAt-statePollInFlightAt<10000)return;
statePollInFlight=true;statePollInFlightAt=startedAt;
try{
const r=await cs3SendPageMessage({type:'CS3_STATE'});
if(!alive)return;
if(r?.ok&&r.state){
pauseState=r.state;lastWorkerStateAt=Date.now();
if(r.state.enabled&&r.state.paused)document.documentElement.setAttribute('data-relay-tab-paused','true');
else document.documentElement.removeAttribute('data-relay-tab-paused');
if(!r.state.paused)pauseError='';
setEnabled(!!r.state.enabled);
cs3RememberEnabled(!!r.state.enabled);
if(activeComposerEditor?.isConnected)hasDraftInComposer=composerDraftPresent();
renderBlockerNotice();
}
}catch(e){
if(/context invalidated|extension context/i.test(String(e)))cleanup();
}finally{if(statePollInFlightAt===startedAt)statePollInFlight=false}
}
composerSizeObserver=typeof ResizeObserver==='function'?new ResizeObserver(()=>{
if(!anchoredForm)queuePosition(200);
else if(priorHandoffBlocker?.canOpenPreviousTab)renderPriorHandoff();
}):null;
modalStateObserver=new MutationObserver(()=>queuePosition(130));
watchModalState();
layoutObserver=new MutationObserver(records=>{
if(relevantStructureChange(records)){
watchModalState();queuePosition(180);
}
});
layoutObserver.observe(document.body||document.documentElement,
{subtree:true,childList:true});
window.addEventListener('resize',onLayoutEvent);
document.addEventListener('visibilitychange',onLayoutEvent);
document.addEventListener('click',onPageClick,true);
document.addEventListener('input',onComposerInput,true);
document.addEventListener('change',onComposerInput,true);
document.addEventListener('compositionend',onComposerInput,true);
document.addEventListener('paste',onComposerInput,true);
document.addEventListener('keydown',onPageKey,true);
window.addEventListener('scroll',onScroll,true);
window.visualViewport?.addEventListener('resize',onLayoutEvent);
window.visualViewport?.addEventListener('scroll',onScroll);
timer=setInterval(()=>{
if(!alive)return;
const now=Date.now();
if(handoffInfo&&handoffPill?.style.visibility==='visible')paintHandoffCountdown();
if(resumeAtInfo)paintResumeAtCountdown();
// v2.4.18: hidden tabs only. These polls are display-only; with many ChatGPT tabs they
// were ~2 worker requests/s EACH. A visible tab is unchanged; a tab regaining focus
// polls immediately (this 100ms loop notices within 0.1s), so no visible delay.
const hiddenNow=document.hidden===true;
if(!hiddenNow&&cs3WasHidden){lastPoll=0;lastHandoffPoll=0}
cs3WasHidden=hiddenNow;
const idleHidden=hiddenNow&&!handoffInfo&&!resumeAtInfo;
if(now-lastPoll>=(idleHidden?4000:1200)){lastPoll=now;poll()}
if(now-lastResumeAtPoll>=(['scheduled','paused'].includes(resumeAtInfo?.phase)?3500:15000)){lastResumeAtPoll=now;void pollResumeAt()}
if(now-lastHandoffPoll>=(handoffInfo?.phase==='wait-foreground'?5000:(idleHidden?4000:1100))){lastHandoffPoll=now;pollHandoff()}
if(!anchoredForm&&lastPositioned&&now-layoutVerifyAt>=2500){
layoutVerifyAt=now;queuePosition(60);
}
},100);
cs3RestoreEnabledHint();
queuePosition(60);poll();pollHandoff();pollResumeAt();

 };
 const schedule=()=>setTimeout(boot,1800);
 if(document.readyState==='complete')schedule();
 else window.addEventListener('load',schedule,{once:true});
})();
