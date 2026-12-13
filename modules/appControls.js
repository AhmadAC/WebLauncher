// =========================================================================
// RUNTIME MENU CONTROLS: DAY / NIGHT MODE + SHOW / HIDE KEYBOARD
// -------------------------------------------------------------------------
// Day/Night is remembered per app. Apps that opted in (meta weblauncher-theme) switch their own
// theme; any other app is colour-inverted (photos, video and canvas are kept as they are) when the
// chosen mode differs from how the app looks by itself.
//
// Show keyboard: focuses the text field you last used in the app (or its first visible one).
// Apps without text fields (games, keyboard shortcuts) get the keys forwarded as keyboard events.
// =========================================================================
import { AGENT_JS } from './appAgent.js';
import { recordLog } from './logger.js';

const THEME_KEY = 'wl_app_theme';
const SUN = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="4.2"/><path d="M12 2v2.2M12 19.8V22M4.9 4.9l1.6 1.6M17.5 17.5l1.6 1.6M2 12h2.2M19.8 12H22M4.9 19.1l1.6-1.6M17.5 6.5l1.6-1.6"/></svg>';
const MOON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.5 14.2A8.5 8.5 0 0 1 9.8 3.5a8.5 8.5 0 1 0 10.7 10.7z"/></svg>';
const KBD = '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="5.5" width="19" height="12" rx="2.2"/><path d="M6.5 9.5h.01M10 9.5h.01M13.5 9.5h.01M17 9.5h.01M6.5 13.2h.01M17 13.2h.01M9.5 13.2h5"/></svg>';
const KBD_HIDE = '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="3" width="19" height="11" rx="2.2"/><path d="M6.5 7h.01M10 7h.01M13.5 7h.01M17 7h.01M9.5 10.5h5M8.5 18l3.5 3 3.5-3"/></svg>';

let getApp = () => null;
let toast = () => {};
let naturalDark = null; // how the running app looks on its own (null = not known yet)
let appSupports = false; // app switches its own theme (meta weblauncher-theme)
let agentReported = false; // first agent report for the current iframe page seen
let proxy = null;
let kbdWasOpen = false;

const iframe = () => document.getElementById('runtime-iframe');

// ---------- per-app theme preference ----------
function loadThemePrefs() {
  try { const p = JSON.parse(localStorage.getItem(THEME_KEY) || '{}'); return p && typeof p === 'object' ? p : {}; }
  catch (_) { return {}; }
}
function saveThemePref(id, theme) {
  const p = loadThemePrefs();
  if (theme) p[id] = theme; else delete p[id];
  try { localStorage.setItem(THEME_KEY, JSON.stringify(p)); } catch (_) {}
}

// ---------- reaching the app ----------
// Returns the app's window when it is same-origin (srcdoc / service-worker runtime), else null.
function sameOriginWin() {
  const f = iframe();
  if (!f) return null;
  try {
    const w = f.contentWindow;
    if (w && w.document && w.document.documentElement && w.location.href !== 'about:blank') return w;
  } catch (_) { /* cross-origin: native loopback server */ }
  return null;
}

function agentIn(w) {
  try {
    if (!w.__wlAgent) {
      const d = w.document;
      const s = d.createElement('script');
      s.textContent = AGENT_JS;
      (d.head || d.documentElement).appendChild(s);
      s.remove();
    }
    return w.__wlAgent || null;
  } catch (err) {
    recordLog('APP_CTRL_ERR', `Could not reach app: ${err}`);
    return null;
  }
}

function post(msg) {
  try { iframe().contentWindow.postMessage(Object.assign({ __wlctl: 1 }, msg), '*'); } catch (_) {}
}

// ---------- day / night ----------
export function effectiveTheme() {
  const app = getApp();
  const pref = app ? loadThemePrefs()[app.id] : null;
  if (pref) return pref;
  if (appSupports) {
    // App switches its own theme: show what it is using right now.
    const w = sameOriginWin();
    try { if (w && w.__wlAgent) naturalDark = !!w.__wlAgent.isDark(); } catch (_) {}
  }
  return naturalDark === false ? 'day' : 'night';
}

function applyTheme() {
  const app = getApp();
  if (!app) return;
  const pref = loadThemePrefs()[app.id] || null;
  const w = sameOriginWin();
  if (w) {
    const agent = agentIn(w);
    if (agent) {
      if (naturalDark === null) { naturalDark = agent.isDark(); appSupports = !!(agent.supports && agent.supports()); }
      if (pref || !appSupports) agent.theme(pref);
    }
  } else if (pref || !appSupports) {
    post({ op: 'theme', theme: pref });
  }
  updateChrome();
}

export function toggleTheme() {
  const app = getApp();
  if (!app) return;
  const next = effectiveTheme() === 'night' ? 'day' : 'night';
  const natural = naturalDark === null ? null : (naturalDark ? 'night' : 'day');
  // Apps with their own theme always get an explicit choice; for others, "back to how the app
  // looks by itself" clears the override so no inversion is applied.
  saveThemePref(app.id, appSupports || next !== natural ? next : null);
  applyTheme();
  recordLog('APP_THEME', `${app.name}: ${next}`);
  toast(next === 'night' ? 'Night mode' : 'Day mode');
}

function updateChrome() {
  const night = effectiveTheme() === 'night';
  ['runtime-safe-top', 'runtime-safe-bottom'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.style.background = night ? '#000000' : '#FFFFFF';
  });
  const modal = document.getElementById('runtime-modal');
  if (modal) modal.style.background = night ? '#000000' : '#FFFFFF';
  const btn = document.getElementById('btn-runtime-theme');
  if (btn) {
    btn.innerHTML = night ? MOON : SUN;
    btn.title = night ? 'Night mode (tap for Day)' : 'Day mode (tap for Night)';
    btn.setAttribute('aria-label', btn.title);
  }
  updateKeyboardButton();
}

// ---------- keyboard ----------
function appEditableFocused() {
  const w = sameOriginWin();
  if (!w) return false;
  try {
    const a = w.document.activeElement;
    if (!a || a === w.document.body) return false;
    const tag = (a.tagName || '').toLowerCase();
    return tag === 'input' || tag === 'textarea' || a.isContentEditable;
  } catch (_) { return false; }
}

function keyboardOpen() {
  if (proxy && document.activeElement === proxy) return true;
  if (appEditableFocused()) return true;
  const vv = window.visualViewport;
  return !!(vv && window.innerHeight - vv.height > 120);
}

function updateKeyboardButton() {
  const btn = document.getElementById('btn-runtime-keyboard');
  if (!btn) return;
  const open = keyboardOpen();
  btn.innerHTML = open ? KBD_HIDE : KBD;
  btn.title = open ? 'Hide keyboard' : 'Show keyboard';
  btn.setAttribute('aria-label', btn.title);
}

const codeFor = (k) => (/^[a-z]$/i.test(k) ? 'Key' + k.toUpperCase() : /^\d$/.test(k) ? 'Digit' + k : k === ' ' ? 'Space' : k.length > 1 ? k : '');

function sendKey(type, key) {
  const code = codeFor(key);
  const w = sameOriginWin();
  const agent = w && agentIn(w);
  if (agent) agent.key(type, key, code);
  else post({ op: 'key-raw', type, key, code });
}
const tapKey = (k) => { sendKey('keydown', k); if (k.length === 1 || k === 'Enter') sendKey('keypress', k); sendKey('keyup', k); };
const usableKey = (k) => k && k !== 'Unidentified' && k !== 'Process' && k !== 'Dead';

// Invisible text box in the launcher that receives typing and forwards it to the app.
function ensureProxy() {
  if (proxy) return proxy;
  proxy = document.createElement('input');
  proxy.id = 'wl-keyboard-proxy';
  proxy.type = 'text';
  proxy.setAttribute('autocomplete', 'off');
  proxy.setAttribute('autocorrect', 'off');
  proxy.setAttribute('autocapitalize', 'off');
  proxy.setAttribute('spellcheck', 'false');
  proxy.setAttribute('aria-hidden', 'true');
  proxy.tabIndex = -1;
  proxy.style.cssText = 'position:fixed;left:0;bottom:0;width:1px;height:1px;opacity:0;border:0;padding:0;margin:0;font-size:16px;caret-color:transparent;background:transparent;color:transparent;z-index:-1;';
  proxy.value = ' ';
  proxy.addEventListener('keydown', (e) => {
    if (!usableKey(e.key)) return;              // falls back to the input event below
    e.preventDefault();                          // keep the box empty; the app gets the key instead
    sendKey('keydown', e.key);
    if (e.key.length === 1 || e.key === 'Enter') sendKey('keypress', e.key);
  });
  proxy.addEventListener('keyup', (e) => { if (usableKey(e.key)) sendKey('keyup', e.key); });
  proxy.addEventListener('input', (e) => {
    if (e.inputType === 'insertText' && e.data) Array.from(e.data).forEach(tapKey);
    else if (e.inputType === 'deleteContentBackward') tapKey('Backspace');
    else if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') tapKey('Enter');
    proxy.value = ' ';
  });
  proxy.addEventListener('focus', updateKeyboardButton);
  proxy.addEventListener('blur', () => setTimeout(updateKeyboardButton, 50));
  document.body.appendChild(proxy);
  return proxy;
}

// Must run synchronously inside the tap, or iOS refuses to raise the keyboard.
function showKeyboard() {
  const w = sameOriginWin();
  const agent = w && agentIn(w);
  if (agent && agent.focusEditable()) { recordLog('APP_KEYBOARD', 'Shown (app text field)'); return; }
  const p = ensureProxy();
  p.value = ' ';
  try { p.focus({ preventScroll: true }); } catch (_) { p.focus(); }
  recordLog('APP_KEYBOARD', 'Shown (keys forwarded to app)');
}

function hideKeyboard() {
  if (proxy) proxy.blur();
  const w = sameOriginWin();
  const agent = w && agentIn(w);
  if (agent) agent.hideKeyboard(); else post({ op: 'kbd-hide' });
  if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
  recordLog('APP_KEYBOARD', 'Hidden');
}

// ---------- wiring ----------
export function setupAppControls({ getCurrentApp, showToast }) {
  getApp = typeof getCurrentApp === 'function' ? getCurrentApp : getApp;
  toast = typeof showToast === 'function' ? showToast : toast;

  const themeBtn = document.getElementById('btn-runtime-theme');
  if (themeBtn) themeBtn.onclick = toggleTheme;

  const kbdBtn = document.getElementById('btn-runtime-keyboard');
  if (kbdBtn) {
    // Read the state before the tap moves focus, then act on it.
    kbdBtn.addEventListener('pointerdown', () => { kbdWasOpen = keyboardOpen(); });
    kbdBtn.addEventListener('mousedown', (e) => e.preventDefault()); // keep focus where it is
    kbdBtn.onclick = () => {
      if (kbdWasOpen) hideKeyboard(); else showKeyboard();
      kbdWasOpen = false;
      setTimeout(updateKeyboardButton, 400);
    };
  }

  const f = iframe();
  if (f) {
    f.addEventListener('load', () => {
      naturalDark = null;
      appSupports = false;
      agentReported = false;
      if (!getApp()) return;
      applyTheme(); // same-origin apps; cross-origin ones answer via the agent message below
      const w = sameOriginWin();
      if (w) {
        try {
          w.document.addEventListener('focusin', updateKeyboardButton, true);
          w.document.addEventListener('focusout', () => setTimeout(updateKeyboardButton, 50), true);
        } catch (_) {}
      }
    });
  }

  // Agent inside a native-server app reports how the app looks on its own.
  window.addEventListener('message', (ev) => {
    const d = ev.data;
    const fr = iframe();
    if (!d || !d.__wlagent || !fr || ev.source !== fr.contentWindow) return;
    const first = !agentReported;
    agentReported = true;
    naturalDark = !!d.dark;
    appSupports = !!d.supports;
    if (first) {
      if (!sameOriginWin()) applyTheme(); else updateChrome();
      return;
    }
    // Later reports: the app switched its own theme (e.g. its own sun/moon button).
    // Follow it and remember it, so the launcher menu and next launch agree with the app.
    const app = getApp();
    if (appSupports && app) {
      const now = naturalDark ? 'night' : 'day';
      if (loadThemePrefs()[app.id] && loadThemePrefs()[app.id] !== now) saveThemePref(app.id, now);
    }
    updateChrome();
  });

  if (window.visualViewport) window.visualViewport.addEventListener('resize', updateKeyboardButton);
  updateChrome();
}
