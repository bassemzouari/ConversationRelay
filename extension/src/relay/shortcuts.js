'use strict';
// Conversation Relay keyboard shortcuts in the popup.
//
// The browser assigns the keys (chrome.commands) and its own shortcuts page
// changes them. This file only reads the current bindings: the Shortcuts view
// lists them, and the card's buttons name theirs in a tooltip and in
// aria-keyshortcuts. It sends no command.
(() => {
  const $ = id => document.getElementById(id);
  const view = $('shortcutsView'), list = $('relayShortcutList');
  if (!view || !list || !chrome.commands?.getAll) return;
  // The order people need them in; descriptions match the manifest.
  const COMMANDS = [
    ['toggle-conversation', 'Turn Relay on or off in this conversation'],
    ['pause-resume', 'Pause or resume this conversation; pausing cancels the countdown'],
    ['continue-now', 'Continue now: send the pending continuation'],
    ['pause-resume-all', 'Pause or resume Relay in all conversations'],
  ];
  // Card buttons and the command whose shortcut does the same thing.
  const BUTTONS = [['toggleTab', 'toggle-conversation'], ['stopTab', 'toggle-conversation'],
    ['pauseTab', 'pause-resume'], ['resumeTab', 'pause-resume']];
  const say = value => (typeof uiText === 'function' ? uiText(value) : value);
  let bindings = new Map();

  async function load() {
    try {
      const all = await chrome.commands.getAll();
      bindings = new Map(all.map(c => [c.name, String(c.shortcut || '')]));
    } catch (_error) { bindings = new Map(); }
  }
  function annotateButtons() {
    for (const [id, name] of BUTTONS) {
      const button = $(id), keys = bindings.get(name) || '';
      if (!button) continue;
      // aria-keyshortcuts takes key names joined by "+"; Chrome on macOS
      // reports symbols, which are left to the tooltip only.
      if (keys && /^[A-Za-z0-9]+(\+[A-Za-z0-9]+)+$/.test(keys)) button.setAttribute('aria-keyshortcuts', keys);
      else button.removeAttribute('aria-keyshortcuts');
      if (keys) button.title = `${say('Shortcut')}: ${keys}`;
      else button.removeAttribute('title');
    }
  }
  function renderList() {
    const rows = [];
    let unset = false;
    for (const [name, description] of COMMANDS) {
      const term = document.createElement('dt');
      term.textContent = say(description);
      const keys = bindings.get(name) || '';
      const value = document.createElement('dd');
      if (keys) {
        const kbd = document.createElement('kbd');
        kbd.textContent = keys;
        value.append(kbd);
      } else {
        unset = true;
        value.textContent = say('Not set');
        value.classList.add('relay-shortcut-unset');
      }
      const row = document.createElement('div');
      row.className = 'relay-shortcut-row';
      row.append(term, value);
      rows.push(row);
    }
    list.replaceChildren(...rows);
    $('relayShortcutsUnset').hidden = !unset;
  }
  // The browser's own page for extension shortcuts. Edge answers chrome://
  // addresses too, but its own scheme is the one it shows.
  function shortcutsPage() {
    return /\bEdg\//.test(navigator.userAgent) ? 'edge://extensions/shortcuts' : 'chrome://extensions/shortcuts';
  }

  $('relayShortcutsChange').addEventListener('click', async () => {
    try { await chrome.tabs.create({ url: shortcutsPage() }); window.close(); }
    catch (error) { if (typeof feedback === 'function') feedback(String(error?.message || error)); }
  });
  if (typeof allViews !== 'undefined' && Array.isArray(allViews) && !allViews.includes(view)) allViews.push(view);
  $('footerShortcuts')?.addEventListener('click', async () => {
    await load();
    renderList();
    annotateButtons();
    if (typeof showSideView === 'function') showSideView(view);
  });
  $('shortcutsBack')?.addEventListener('click', () => { if (typeof closeSideView === 'function') closeSideView(); });
  void load().then(annotateButtons);
})();
