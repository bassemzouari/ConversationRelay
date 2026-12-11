'use strict';
// Load only the displayed dictionary. Repaint asynchronous labels once ready.
window.addEventListener('cs3:i18n-ready',()=>{
 retranslateFormatted();
 if(lastDisplayedState)display(lastDisplayedState,false);
 renderHandoff();void renderSavedHandoff();
 if(!el('aboutView').classList.contains('hidden'))renderAbout();
});
// All 15 languages share one persisted selection; page overlays load on demand.
const lang=el('language');if(lang){
 // Sort the names AS DISPLAYED, not the internal language codes. The selection
 // persists by value, so changing the order never changes the chosen language.
 const selectedLanguage=lang.value;
 const languageCollator=new Intl.Collator('en',{sensitivity:'base',numeric:true});
 lang.replaceChildren(...Array.from(lang.options).sort((a,b)=>languageCollator.compare(a.textContent.trim(),b.textContent.trim())));
 lang.value=selectedLanguage;
 let languageEdited=false;
 chrome.storage.local.get('cs3:uiLanguage').then(d=>{
  // A late startup read must not replace a language just chosen by the user.
  if(languageEdited)return;
  lang.value=I18N?.normalizeLang(d['cs3:uiLanguage']||chrome.i18n?.getUILanguage?.()||'en')||'en';
  I18N?.setLanguage(lang.value);
 }).catch(e=>console.warn('[Conversation Relay] language read failed',String(e)));
 lang.onchange=()=>{
  languageEdited=true;
  const selected=lang.value;
  // Start persistence before optional repaint work that may fail or be slow.
  void chrome.storage.local.set({'cs3:uiLanguage':selected})
   .catch(e=>feedback(uiFormat('Language could not be saved: {reason}',{reason:String(e)})));
  I18N?.setLanguage(selected);retranslateFormatted();
  if(lastDisplayedState)display(lastDisplayedState,false);
  renderHandoff();void renderSavedHandoff();
  if(!el('aboutView').classList.contains('hidden'))renderAbout();
  if(!el('whatsNewView').classList.contains('hidden'))renderWhatsNew();
 };
}
// One small, shared fade system. No click behavior or engine state is changed.
const reducedMotion=window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches??false;
const FADE_OUT_MS=reducedMotion?0:150;
const FADE_IN_MS=reducedMotion?0:190;
const popupFadeTimers=new WeakMap();
function fadePanel(node,show){
 if(!node)return;
 const hiding=node.classList.contains('popupFadeOut');
 const visible=!node.classList.contains('hidden')&&!hiding;
 if(show===visible)return;
 const old=popupFadeTimers.get(node);if(old)clearTimeout(old);
 node.classList.remove('popupFadeIn','popupFadeOut');
 if(show){
  node.classList.remove('hidden');
  if(!reducedMotion){void node.offsetWidth;node.classList.add('popupFadeIn');
   popupFadeTimers.set(node,setTimeout(()=>node.classList.remove('popupFadeIn'),FADE_IN_MS+25));}
 }else if(reducedMotion){node.classList.add('hidden');}
 else{
  node.classList.add('popupFadeOut');
  popupFadeTimers.set(node,setTimeout(()=>{
   if(node.classList.contains('popupFadeOut')){node.classList.add('hidden');node.classList.remove('popupFadeOut');}
  },FADE_OUT_MS));
 }
}
const modalCloseTimers=new WeakMap();
function openFadingDialog(dialog){
 const t=modalCloseTimers.get(dialog);if(t)clearTimeout(t);
 dialog.classList.remove('dialogFadeOut');
 if(!dialog.open)dialog.showModal();
 if(!reducedMotion){dialog.classList.remove('dialogFadeIn');void dialog.offsetWidth;dialog.classList.add('dialogFadeIn');}
}
function closeFadingDialog(dialog){
 if(!dialog.open)return;
 const t=modalCloseTimers.get(dialog);if(t)clearTimeout(t);
 if(reducedMotion){dialog.close();return;}
 dialog.classList.remove('dialogFadeIn');dialog.classList.add('dialogFadeOut');
 modalCloseTimers.set(dialog,setTimeout(()=>{if(dialog.open&&dialog.classList.contains('dialogFadeOut'))dialog.close();dialog.classList.remove('dialogFadeOut')},FADE_OUT_MS));
}

el('closeInfo').onclick=()=>closeFadingDialog(el('infoDialog'));
for(const dialog of [el('debugDialog'),el('infoDialog'),el('handoffViewerDialog')]){dialog.addEventListener('click',event=>{if(event.target===dialog)closeFadingDialog(dialog)});dialog.addEventListener('close',()=>dialog.classList.remove('dialogFadeOut','dialogFadeIn'));}
const mainView=el('appMain');
const aboutView=el('aboutView');
const whatsNewView=el('whatsNewView');
const allViews=[mainView,aboutView,whatsNewView];
let switchViewTimer=null;
let viewTarget=null;
// Keyboard: a side view takes focus on its heading (Back is one Shift+Tab
// away, Escape returns); returning restores
// focus to the control that opened it.
let viewOpener=null;
function showSideView(view){
 if(!view||view===viewTarget)return;
 // The opener is in the main view or in the footer, which sits outside it.
 const opener=document.activeElement;
 if(view!==mainView&&opener&&opener!==document.body&&!allViews.some(n=>n!==mainView&&n.contains(opener)))viewOpener=opener;
 viewTarget=view;
 if(switchViewTimer)clearTimeout(switchViewTimer);
 const current=allViews.find(n=>!n.classList.contains('hidden'));
 function reveal(){
  allViews.forEach(n=>{n.classList.add('hidden');n.classList.remove('viewFadeOut','viewFadeInStart')});
  view.classList.remove('hidden');
  if(!reducedMotion){view.classList.add('viewFadeInStart');void view.offsetWidth;requestAnimationFrame(()=>view.classList.remove('viewFadeInStart'));}
  const body=view.querySelector('.sideViewBody');if(body)body.scrollTop=0;
  if(view===mainView){const opener=viewOpener;viewOpener=null;if(opener?.isConnected)opener.focus()}
  else{const title=view.querySelector('#'+view.getAttribute('aria-labelledby'));if(title){title.tabIndex=-1;title.focus()}}
  switchViewTimer=null;
 }
 if(reducedMotion||!current||current===view){reveal();return;}
 current.classList.remove('viewFadeInStart');current.classList.add('viewFadeOut');
 switchViewTimer=setTimeout(reveal,FADE_OUT_MS);
}
function closeSideView(){showSideView(mainView)}
document.addEventListener('keydown',event=>{
 if(event.key!=='Escape'||!viewTarget||viewTarget===mainView||document.querySelector('dialog[open]'))return;
 event.preventDefault();closeSideView();
});
function addListItems(container,arr){container.replaceChildren(...arr.map(line=>{const li=document.createElement('li');li.textContent=line;return li}))}
function renderAbout(){
 el('aboutVersion').textContent='v'+(chrome.runtime.getManifest().version_name||chrome.runtime.getManifest().version);
 el('aboutTagline').textContent=uiText('Continues ChatGPT conversations for you, one confirmed message at a time.');
 // Owned copy (English); see DESIGN.md, Voice.
 addListItems(el('aboutFeatures'),[
  'Sends your message after each finished reply, and confirms every Send before the next',
  'Standard, Timing and Smart modes, saved for each conversation',
  'Smart reads replies on this device and pauses for questions, blockers and finished work',
  'Pause, Resume and Stop for each conversation; Stop turns Relay off there',
  'HANDOFF moves a full conversation to a new chat with its saved context',
  'Diagnostics in the footer for troubleshooting'
 ]);
}
async function renderWhatsNew(){let data='';try{data=await (await fetch(chrome.runtime.getURL('CHANGELOG.md'))).text()}catch(e){el('whatsNewBody').textContent=uiText('Changelog unavailable');return}const chunks=data.split(/(?=^##?\s+v?\d+\.\d+\.\d+)/m).filter(x=>/^##?\s+v?\d+\.\d+\.\d+/.test(x));const frag=document.createDocumentFragment();for(const chunk of chunks.slice(0,30)){const lines=chunk.split(/\r?\n/);const header=lines.shift().replace(/^#+\s*/,'');const m=header.match(/v?(\d+\.\d+\.\d+(?:-(?:dev|rc)\.[1-9]\d*)?)/);if(!m)continue;const box=document.createElement('section');box.className='changelogEntry';const head=document.createElement('div');head.className='changelogHead';const v=document.createElement('span');v.className='changelogVersion';v.textContent='v'+m[1];head.append(v);const title=header.replace(/^v?\d+\.\d+\.\d+(?:-(?:dev|rc)\.[1-9]\d*)?\s*[-—:]?\s*/,'').trim();if(title){const t=document.createElement('span');t.className='changelogTitle';t.textContent=title;head.append(t)}box.append(head);const ul=document.createElement('ul');ul.className='changelogItems';for(const line of lines){if(/^\s*[-*]\s+/.test(line)){let li=document.createElement('li');li.textContent=line.replace(/^\s*[-*]\s+/,'').replace(/\*\*/g,'');ul.append(li)}}box.append(ul);frag.append(box)}el('whatsNewBody').replaceChildren(frag);el('changelogLanguageNotice').textContent=uiText('Release notes are available in English.');el('changelogLanguageNotice').classList.toggle('hidden',el('language').value==='en')}
// Details remain native keyboard controls. Delay removing `open` just long enough
// to animate the content out; do not interfere with their original semantics.
for(const details of document.querySelectorAll('.handoff-help,.handoff-context-details')){
 const summary=details.querySelector(':scope > summary');if(!summary)continue;
 let timer=null;
 summary.addEventListener('click',event=>{
  if(!details.open){if(timer)clearTimeout(timer);details.classList.remove('detailsFadeOut');return;}
  if(reducedMotion)return;
  event.preventDefault();
  if(timer)clearTimeout(timer);
  details.classList.add('detailsFadeOut');
  timer=setTimeout(()=>{details.open=false;details.classList.remove('detailsFadeOut');timer=null;},FADE_OUT_MS);
 });
}
async function refreshPrivacyStatus(){
 const status=el('privacySavedStatus'),button=el('privacyDeleteSaved');
 try{
  const r=await request('CS3_PRIVACY_STATUS');
  if(!r?.ok)throw new Error(r?.error||'unavailable');
  const count=Number(r.savedCopy)+Number(r.debugCopy)+Number(r.archivedTransfers)+Number(r.completedTransferCopies)+Number(r.betaContextRecords||0)+Number(r.chainArchiveConversations||0);
  status.textContent=uiFormat('Removable copies: {count}. Protected unfinished/uncertain transfers: {protected}.',{count,protected:r.protectedTransferCopies});
  button.disabled=count===0;
 }catch(e){status.textContent=uiFormat('Could not read saved data: {reason}',{reason:String(e)});button.disabled=true;}
}
el('privacyDeleteSaved').onclick=async()=>{
 const yes=confirm(uiText('Delete saved HANDOFF/DEBUG/context copies and completed transfer text from this Chrome profile? This cannot be undone. Unfinished, stopped, failed and uncertain transfers remain protected. This will not delete messages already sent to ChatGPT.'));
 if(!yes)return;
 const button=el('privacyDeleteSaved');button.disabled=true;
 try{
  const r=await request('CS3_PRIVACY_DELETE_SAVED');
  if(!r?.ok)throw new Error(r?.error||'unavailable');
  savedHandoffCache=null;await renderSavedHandoff();
  void refreshBetaForConversation(true);
  await refreshPrivacyStatus();
  el('privacySavedStatus').textContent+=' '+uiText('Saved copies deleted; transfer safety state preserved.');
 }catch(e){el('privacySavedStatus').textContent=uiFormat('Deletion failed: {reason}',{reason:String(e)});button.disabled=false;}
};
el('footerAbout').onclick=()=>{
 // About starts with both privacy disclosures closed, every time it is opened.
 for(const id of ['aboutPrivacyDetails','aboutSavedDataDetails'])el(id).open=false;
 renderAbout();showSideView(aboutView);void refreshPrivacyStatus();
};
el('teachShortcut').onclick=async()=>{
 // The original floating + called __cs3Teacher.openMenu() on the ChatGPT page.
 // Execute that SAME action in the content script's isolated world, bound to
 // the currently selected document/SPA route; do not open popup settings.
 const btn=el('teachShortcut');
 if(btn.disabled)return;
 btn.disabled=true;
 try{
  const identity=await popupCaptureBoundDocument(tabId);
  const target=identity.documentId?{tabId,documentIds:[identity.documentId]}:{tabId,frameIds:[0]};
  const open=async()=>{
   const [response]=await chrome.scripting.executeScript({target,world:'ISOLATED',
    func:()=>{
     try{return window.__cs3Teacher?.openMenu?.()===true}
     catch(_e){return false}
    }});
   return response?.result===true;
  };
  let opened=await open();
  if(!opened){
   // Existing tabs may not yet have the teacher loaded after an extension update.
   await popupInjectBoundDocument(tabId,identity,[
    'src/shared/i18n/runtime.js',
    'src/shared/chatgpt-ui/labels.js',
    'src/content/label-teacher.js']);
   opened=await open();
  }
  if(!popupSameDocumentAndRoute(identity,await popupCaptureBoundDocument(tabId)))
   throw Error('ChatGPT conversation changed');
  if(!opened)throw Error('Teach menu is unavailable on this tab');
  window.close();
 }catch(e){feedback(uiFormat('Could not open Teach: {reason}',{reason:String(e?.message||e)}))}
 finally{btn.disabled=false}
};
el('footerWhatsNew').onclick=()=>{showSideView(whatsNewView);renderWhatsNew()};
el('aboutBack').onclick=closeSideView;
el('whatsNewBack').onclick=closeSideView;

el('debugReconnect').onclick=async()=>{const r=await request('CS3_RECONNECT');await updateDebug();el('debugConnection').textContent=r?.ok?uiText('Content connected (repaired)'):uiFormat('Reconnect unavailable: {reason}',{reason:r?.error||uiText('unknown error')})};

