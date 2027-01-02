
// =========================================================================
// RUNTIME ENGINE: VIRTUAL BUNDLER, CAPACITOR BRIDGE & EXPORT BUILDER
// =========================================================================
import { recordLog } from './logger.js';
import { saveAppToDB } from './db.js';
import { shortcutUrl, liveContainerUrl, getLcBundle, setLcBundle } from './shortcuts.js';

let activeBlobUrls = [];
let currentRunningApp = null;
let lastLaunchAttempt = { id: null, time: 0 };
let activeLaunchPromise = null;

const LAUNCH_DEDUP_WINDOW_MS = 1500;

// Apps shown side by side (multiView.js): their own frames, each with its own temporary file URLs.
const paneFrames = new Map();   // iframe -> { app, urls }

// The app running in the window a message came from (the full-screen frame or a pane).
function frameFor(source) {
  const main = document.getElementById('runtime-iframe');
  if (main && source === main.contentWindow) return { app: currentRunningApp };
  for (const [frame, entry] of paneFrames) if (source === frame.contentWindow) return entry;
  return null;
}

export async function loadIntoFrame(app, iframe, showToast) {
  if (!app || (!app.code && !app.files)) throw new Error('App files are empty');
  const entry = { app, urls: [] };
  paneFrames.set(iframe, entry);
  recordLog('APP_LAUNCH', `Launching in a pane: ${app.name} (ID: ${app.id})`);
  if (app.files && Object.keys(app.files).length > 1) {
    try { if (repairMissingImports(app) > 0) await saveAppToDB(app); } catch (e) { recordLog('IMPORT_REPAIR_ERR', String(e)); }
    if (needsRealServer(app) && await tryLaunchViaNativeServer(app, iframe, showToast)) return;
    if (await tryLaunchViaVirtualServer(app, iframe)) return;
  }
  if (paneFrames.get(iframe) !== entry) return;   // closed while loading
  assembleBundledApp(app, iframe, entry.urls);
}

export function releaseFrame(iframe) {
  const entry = paneFrames.get(iframe);
  if (!entry) return;
  paneFrames.delete(iframe);
  iframe.removeAttribute('srcdoc');
  iframe.src = 'about:blank';
  entry.urls.forEach(url => URL.revokeObjectURL(url));
}

export function getCurrentRunningApp() {
  return currentRunningApp;
}

export function cleanupActiveBlobs() {
  if (activeBlobUrls && activeBlobUrls.length > 0) {
    activeBlobUrls.forEach(url => URL.revokeObjectURL(url));
    activeBlobUrls = [];
  }
}

// -------------------------------------------------------------------------
// VIRTUAL LOCAL SERVER (service worker, see /sw.js)
// -------------------------------------------------------------------------
let vfsReady = null;

export function registerVirtualServer() {
  if (vfsReady) return vfsReady;
  const secure = window.isSecureContext && /^https?:$/.test(location.protocol);
  if (!navigator.serviceWorker || !secure) {
    vfsReady = Promise.resolve(null);
    return vfsReady;
  }
  vfsReady = navigator.serviceWorker
    .register('sw.js')
    .then(() => navigator.serviceWorker.ready)
    .then((reg) => {
      recordLog('VFS_READY', 'Virtual server active, scope: ' + reg.scope);
      return reg;
    })
    .catch((err) => {
      recordLog('VFS_ERR', 'Service worker registration failed: ' + (err && err.message || err));
      return null;
    });
  return vfsReady;
}

async function tryLaunchViaVirtualServer(app, iframe) {
  const reg = await registerVirtualServer();
  if (!reg || !reg.active) return false;
  // Wait until this page is controlled so the first iframe request is intercepted reliably
  reg.active.postMessage({ type: 'vfs-clear', id: String(app.id) });

  const entry = (app.entry || 'index.html').replace(/^\.?\//, '');
  const base = new URL('__vfs__/' + encodeURIComponent(String(app.id)) + '/', reg.scope);
  const url = base.href + entry.split('/').map(encodeURIComponent).join('/') + (app.launchQuery || '');

  // Probe first: if the worker is not answering yet, fall back instead of showing a blank frame
  try {
    const probe = await fetch(url, { cache: 'no-store' });
    if (!probe.ok) throw new Error('HTTP ' + probe.status);
  } catch (err) {
    recordLog('VFS_ERR', 'Probe failed for ' + url + ': ' + (err && err.message || err));
    return false;
  }
  iframe.removeAttribute('srcdoc');
  iframe.src = url;
  recordLog('VFS_LAUNCH', 'Serving ' + app.name + ' from ' + url);
  return true;
}

// -------------------------------------------------------------------------
// NATIVE LOCAL SERVER (iOS app: plugins/capacitor-smb/LocalServerPlugin.swift)
// WKWebView has no service workers, so the iOS app serves imported apps from a
// loopback HTTP server written in Swift and loads them from http://127.0.0.1:<port>/
// -------------------------------------------------------------------------
function getNativeServer() {
  const cap = window.Capacitor;
  const isNative = cap && typeof cap.isNativePlatform === 'function' && cap.isNativePlatform();
  return isNative && cap.Plugins && cap.Plugins.LocalServer ? cap.Plugins.LocalServer : null;
}

// Apps that need a real http origin (wasm, ES modules, workers). Override per app with app.useServer = true/false.
function needsRealServer(app) {
  if (app.useServer === true) return true;
  if (app.useServer === false) return false;
  const names = Object.keys(app.files || {});
  if (names.some(n => /\.(wasm|mjs)$/i.test(n))) return true;
  const entry = app.files[app.entry || 'index.html'];
  const html = entry && !entry.isBinary ? entry.content || '' : '';
  return /type\s*=\s*["']module["']/i.test(html) || /new\s+Worker\s*\(/i.test(html);
}

function bytesToBase64(bytes) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  }
  return btoa(s);
}

async function writeFileToNative(LS, id, path, fileObj) {
  if (fileObj.isBinary) {
    const b64 = fileObj.content || '';
    const CH = 1048576; // chars, multiple of 4 so every chunk decodes on its own
    if (!b64.length) { await LS.writeFile({ id, path, data: '', append: false }); return; }
    for (let off = 0; off < b64.length; off += CH) {
      await LS.writeFile({ id, path, data: b64.slice(off, off + CH), append: off > 0 });
    }
  } else {
    const bytes = new TextEncoder().encode(fileObj.content || '');
    const CH = 786432; // bytes, multiple of 3
    if (!bytes.length) { await LS.writeFile({ id, path, data: '', append: false }); return; }
    for (let off = 0; off < bytes.length; off += CH) {
      await LS.writeFile({ id, path, data: bytesToBase64(bytes.subarray(off, off + CH)), append: off > 0 });
    }
  }
}

// Launch diagnostics for the native server: what is stored, what the page asks for, what the server returns.
function b64Len(b64) {
  const pad = b64.endsWith('==') ? 2 : (b64.endsWith('=') ? 1 : 0);
  return Math.floor(b64.length * 3 / 4) - pad;
}

async function selfTestNativeApp(app, base) {
  try {
    const names = Object.keys(app.files);
    recordLog('NATIVE_FILES', (names.length + ' files: ' + names.map(n => {
      const f = app.files[n];
      return n + '(' + (f.isBinary ? b64Len(f.content || '') : new TextEncoder().encode(f.content || '').length) + ')';
    }).join(', ')).slice(0, 1800));

    const entry = app.files[app.entry || 'index.html'];
    if (entry && !entry.isBinary) {
      const tags = (entry.content.match(/<(script|link)\b[^>]*>/gi) || []).map(t => t.replace(/integrity="[^"]*"/i, 'integrity=..')).join(' ');
      const inline = (entry.content.match(/<script[^>]*>([\s\S]*?)<\/script>/i) || [])[1] || '';
      recordLog('NATIVE_HTML', (tags + ' | inline: ' + inline.trim().replace(/\s+/g, ' ')).slice(0, 1500));
    }

    const bad = [];
    for (const rel of names.slice(0, 60)) {
      const clean = rel.replace(/^\.?\//, '');
      const f = app.files[rel];
      const expected = f.isBinary ? b64Len(f.content || '') : new TextEncoder().encode(f.content || '').length;
      let status = '', len = -1, type = '';
      try {
        const r = await fetch(base + clean.split('/').map(encodeURIComponent).join('/'), { method: 'HEAD' });
        status = r.status;
        type = r.headers.get('content-type') || '';
        len = Number(r.headers.get('content-length') || -1);
      } catch (e) { status = 'ERR ' + (e && e.message || e); }
      const isHtml = /\.html?$/i.test(clean);
      if (status !== 200 || (!isHtml && len !== expected)) {
        bad.push(clean + ' http=' + status + ' type=' + type + ' served=' + len + ' expected=' + expected);
      }
    }
    recordLog('NATIVE_SELFTEST', names.length + ' files checked, ' + bad.length + ' problem(s)');
    bad.forEach(b => recordLog('NATIVE_SELFTEST_BAD', b));
  } catch (e) {
    recordLog('NATIVE_SELFTEST_ERR', String(e && e.message || e));
  }
}

async function tryLaunchViaNativeServer(app, iframe, showToast) {
  const LS = getNativeServer();
  if (!LS) return false;
  try {
    const id = String(app.id).replace(/[^A-Za-z0-9_-]/g, '_');
    const { port } = await LS.start();
    const version = String(app.timestamp || app.id) + ':' + Object.keys(app.files).length + ':' + (app.dataRev || 0);
    let have = {};
    try { have = await LS.getVersion({ id }); } catch (e) {}
    if (have.version !== version) {
      if (showToast) showToast('Preparing app files...');
      await LS.clearApp({ id });
      for (const [rel, f] of Object.entries(app.files)) {
        await writeFileToNative(LS, id, rel.replace(/^\.?\//, ''), f);
      }
      await LS.finish({ id, version });
    }
    const entry = (app.entry || 'index.html').replace(/^\.?\//, '');
    const url = `http://127.0.0.1:${port}/${id}/` + entry.split('/').map(encodeURIComponent).join('/') + (app.launchQuery || '');
    iframe.removeAttribute('srcdoc');
    iframe.src = url;
    recordLog('NATIVE_SRV_LAUNCH', 'Serving ' + app.name + ' from ' + url);
    selfTestNativeApp(app, `http://127.0.0.1:${port}/${id}/`);
    return true;
  } catch (err) {
    recordLog('NATIVE_SRV_ERR', (err && err.message) || String(err));
    return false;
  }
}

// Errors from apps served by the native server arrive as postMessage (different origin than the launcher)
window.addEventListener('message', (ev) => {
  const d = ev.data;
  if (!d || !d.__weblauncher) return;
  if (frameFor(ev.source)) recordLog(String(d.level || 'APP'), String(d.msg || ''));
});


// -------------------------------------------------------------------------
// LINKS INTO APPS: weblauncher://launch?app=<id>&key=value... opens the app and hands it the extra
// key/values (e.g. Open Files gets {conn, path} to jump straight to a folder). The app asks for them
// when it has started ({__wlshortcut, op:'get-launch'}); if it is already running they are pushed.
// The same channel lets an app build such links for itself (op 'make-link').
// -------------------------------------------------------------------------
let pendingLaunch = null;   // { id, params, ts }
const PENDING_TTL_MS = 60000;

export function setPendingLaunch(id, params) {
  pendingLaunch = params && Object.keys(params).length ? { id: String(id), params, ts: Date.now() } : null;
}

export function deliverLaunchParams(params) {
  const f = document.getElementById('runtime-iframe');
  try { f && f.contentWindow && f.contentWindow.postMessage({ __wlshortcutr: 1, op: 'launch', params }, '*'); } catch (e) { /* ignore */ }
}

window.addEventListener('message', async (ev) => {
  const d = ev.data;
  if (!d || !d.__wlshortcut) return;
  const from = frameFor(ev.source);
  if (!from) return;
  const reply = (m) => { try { ev.source.postMessage(Object.assign({ __wlshortcutr: 1, id: d.id, op: d.op }, m), '*'); } catch (e) { /* ignore */ } };
  const app = from.app;
  try {
    if (d.op === 'get-launch') {
      const p = pendingLaunch;
      if (p && app && p.id === String(app.id) && Date.now() - p.ts < PENDING_TTL_MS) { pendingLaunch = null; return reply({ ok: true, params: p.params }); }
      return reply({ ok: true, params: null });
    }
    if (!app) return reply({ error: 'no app running' });
    if (d.op === 'make-link') {
      const base = getLcBundle();
      const params = d.params && typeof d.params === 'object' ? d.params : {};
      return reply({ ok: true, appId: String(app.id), base, direct: shortcutUrl(app.id, params), lc: base ? liveContainerUrl(app.id, base, params) : '' });
    }
    if (d.op === 'set-base') { setLcBundle(String(d.value || '').trim()); return reply({ ok: true }); }
    if (d.op === 'open-link') {
      const LL = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.LaunchLink;
      if (LL && typeof LL.openExternal === 'function') { await LL.openExternal({ url: String(d.url || '') }); return reply({ ok: true }); }
      return reply({ error: 'Opening links needs the iOS app' });
    }
  } catch (e) {
    reply({ error: (e && (e.message || e.errorMessage)) || String(e) });
  }
});

// -------------------------------------------------------------------------
// NATIVE PLUGIN BRIDGE for apps on the native loopback server (cross-origin iframe, so they cannot reach
// window.parent.Capacitor). The app posts {__wlcap:1, id, op:'call', plugin, method, args}; functions in args are
// sent as {__cb:n} and called back with {__wlcb:1, cb:n, args}. Only allow-listed plugins are reachable.
// -------------------------------------------------------------------------
const BRIDGE_PLUGINS = ['BluetoothLe', 'TextToSpeech', 'PythonHost', 'YTLogin', 'Instagram', 'LidarScan', 'PhotoDupes', 'SpeechScan'];
const bridgeHandles = new Map();
let bridgeHandleSeq = 0;

function bridgePlugin(name) {
  const cap = window.Capacitor;
  return (cap && cap.Plugins && cap.Plugins[name]) || window[name] || null;
}

// Haptics for apps in the cross-origin loopback frame: the app asks, the launcher (top-level page) plays it.
// Uses the native Haptics plugin when the build has one, else the iOS 17.4+ hidden <input switch> tick.
let hapticLabel = null, hapticLast = 0;
function launcherHaptic(d) {
  const plugin = bridgePlugin('Haptics');
  const style = ['LIGHT', 'MEDIUM', 'HEAVY'].includes(d.style) ? d.style : d.style === 'SUCCESS' ? 'SUCCESS' : 'MEDIUM';
  if (plugin) {
    try {
      const call = style === 'SUCCESS' ? plugin.notification({ type: 'SUCCESS' }) : plugin.impact({ style });
      if (call && call.catch) call.catch(() => {});
      return;
    } catch (_) { /* fall through to the web tick */ }
  }
  if (!hapticLabel) {
    hapticLabel = document.createElement('label');
    hapticLabel.setAttribute('aria-hidden', 'true');
    hapticLabel.style.display = 'none';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.setAttribute('switch', '');
    hapticLabel.append(input);
    (document.head || document.body).append(hapticLabel);
  }
  const tick = () => {
    const now = performance.now();
    if (now - hapticLast < 25) return;
    hapticLast = now;
    try { hapticLabel.click(); } catch (_) {}
  };
  const ticks = Array.isArray(d.ticks) ? d.ticks.slice(0, 6) : [0];
  for (const t of ticks) (+t > 0) ? setTimeout(tick, Math.min(+t, 1000)) : tick();
}

async function githubAuth(d) {
  const url = d.step === 'code' ? 'https://github.com/login/device/code'
    : d.step === 'token' ? 'https://github.com/login/oauth/access_token' : null;
  if (!url) throw new Error('unknown login step');
  const cap = window.Capacitor;
  const http = cap && cap.Plugins && cap.Plugins.CapacitorHttp;
  if (!http && !(cap && cap.nativePromise)) throw new Error('Native HTTP is not available in this build');
  const data = {};
  for (const k of ['client_id', 'scope', 'device_code', 'grant_type']) if (d.params && d.params[k] != null) data[k] = String(d.params[k]);
  const options = { url, method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/json' }, data, connectTimeout: 15000, readTimeout: 15000 };
  const res = await (http ? http.request(options) : cap.nativePromise('CapacitorHttp', 'request', options));
  return typeof res.data === 'string' ? JSON.parse(res.data) : res.data;
}

const APP_FILE_MAX = 12 * 1024 * 1024;   // base64 characters per file
const APP_DATA_MAX = 200 * 1024 * 1024;  // all of mydata/ together
const APP_FILE_TYPES = { png: 'image/png', jpg: 'image/jpeg', json: 'application/json' };
let appFileQueue = Promise.resolve();

// one write at a time, so two saves can't overwrite each other
function saveAppFile(app, d) {
  const run = appFileQueue.then(async () => {
    const path = String(d.path || '');
    const m = /^mydata\/[A-Za-z0-9_-][A-Za-z0-9._-]{0,80}\.(png|jpg|json)$/.exec(path);
    if (!m) throw new Error('bad path');
    if (!app || !app.files) throw new Error('this app has no files (import it as a zip)');
    const had = app.files[path];
    if (d.b64 == null) {
      if (!had) return { ok: true };
      delete app.files[path];
    } else {
      const b64 = String(d.b64);
      if (b64.length > APP_FILE_MAX) throw new Error('file too large');
      let total = b64.length;
      for (const [k, f] of Object.entries(app.files)) if (k !== path && k.startsWith('mydata/')) total += (f.content || '').length;
      if (total > APP_DATA_MAX) throw new Error('app storage is full');
      app.files[path] = { content: b64, isBinary: true, type: APP_FILE_TYPES[m[1]] };
    }
    app.dataRev = Date.now();
    await saveAppToDB(app);
    return { ok: true };
  });
  appFileQueue = run.catch(() => {});
  return run;
}

window.addEventListener('message', async (ev) => {
  const d = ev.data;
  if (!d || !d.__wlcap) return;
  if (!frameFor(ev.source)) return;
  const reply = (m) => { try { ev.source.postMessage(Object.assign({ __wlcapr: 1, id: d.id }, m), '*'); } catch (e) {} };
  try {
    if (d.op === 'ping') {
      const has = {};
      for (const n of BRIDGE_PLUGINS) has[n] = !!bridgePlugin(n);
      has.Haptic = true;
      has.AppFiles = true;
      has.HapticNative = !!bridgePlugin('Haptics');
      return reply({ ok: true, has });
    }
    // Keep a file inside the app itself (only under mydata/), so that exporting the app includes it.
    if (d.op === 'appFile') return reply(await saveAppFile(frameFor(ev.source).app, d));
    // Android WebView can't download from inside an app, so hand the file to the launcher's share sheet.
    if (d.op === 'saveToDevice') {
      const name = String(d.name || 'file').replace(/[^A-Za-z0-9._ -]/g, '_').slice(0, 80);
      const result = window.__nativeSaveFile ? await window.__nativeSaveFile(d.blob, name, String(d.mime || '')) : null;
      return reply({ ok: true, result: result || 'unsupported' });
    }
    if (d.op === 'haptic') { launcherHaptic(d); return reply({ ok: true }); }
    // GitHub "device flow" login. github.com refuses these requests from a web page, so they go through Capacitor's
    // native HTTP. Only these two fixed addresses can be reached: apps do not get a general CORS bypass.
    if (d.op === 'githubAuth') return reply({ ok: true, result: await githubAuth(d) });
    // A small key/value store in the launcher's own (stable) storage, so an app's save data survives even if the
    // app's own origin changes or its storage is wiped. Included in "Export All" backups with the other launcher data.
    if (d.op === 'kvGet' || d.op === 'kvSet') {
      const key = String(d.key || '');
      if (!/^[A-Za-z0-9._-]{1,60}$/.test(key)) return reply({ error: 'bad key' });
      const lk = 'wl_appkv_' + key;
      if (d.op === 'kvGet') return reply({ ok: true, value: localStorage.getItem(lk) });
      const v = typeof d.value === 'string' ? d.value : '';
      if (v.length > 2000000) return reply({ error: 'too large' });
      localStorage.setItem(lk, v);
      return reply({ ok: true });
    }
    if (d.op === 'handleRemove') {
      const h = bridgeHandles.get(d.handle);
      bridgeHandles.delete(d.handle);
      if (h && typeof h.remove === 'function') await h.remove();
      return reply({ ok: true });
    }
    if (d.op === 'call') {
      if (!BRIDGE_PLUGINS.includes(d.plugin)) return reply({ error: 'plugin not allowed: ' + d.plugin });
      const plugin = bridgePlugin(d.plugin);
      if (!plugin || typeof plugin[d.method] !== 'function') return reply({ error: 'no such method: ' + d.plugin + '.' + d.method });
      const args = (d.args || []).map(a => (a && typeof a === 'object' && a.__cb != null)
        ? (...cbArgs) => { try { ev.source.postMessage({ __wlcb: 1, cb: a.__cb, args: cbArgs }, '*'); } catch (e) {} }
        : a);
      let res = await plugin[d.method](...args);
      if (res && typeof res === 'object' && typeof res.remove === 'function') {
        const hid = ++bridgeHandleSeq;
        bridgeHandles.set(hid, res);
        res = { __handle: hid };
      }
      return reply({ ok: true, result: res === undefined ? null : res });
    }
  } catch (e) {
    reply({ error: (e && (e.message || e.errorMessage)) || String(e) });
  }
});

// -------------------------------------------------------------------------
// GRAPHICS MODE (query flag appended to the app URL: ?webgl forces WebGL2, ?cpu forces CPU drawing).
// Used by the Rust/wgpu "Craft" web apps; harmless for other apps. Saved per app.
// -------------------------------------------------------------------------
const LAUNCH_MODES = [
  { query: '', label: 'GPU: Auto' },
  { query: '?webgl', label: 'GPU: WebGL' },
  { query: '?cpu', label: 'GPU: CPU' }
];

function modeIndex(app) {
  const i = LAUNCH_MODES.findIndex(m => m.query === (app && app.launchQuery || ''));
  return i === -1 ? 0 : i;
}

export function updateModeButton() {
  const btn = document.getElementById('btn-runtime-mode');
  if (btn) btn.textContent = LAUNCH_MODES[modeIndex(currentRunningApp)].label;
}

export async function cycleLaunchMode(showToast) {
  if (!currentRunningApp) return;
  const next = LAUNCH_MODES[(modeIndex(currentRunningApp) + 1) % LAUNCH_MODES.length];
  currentRunningApp.launchQuery = next.query;
  try { await saveAppToDB(currentRunningApp); } catch (e) { recordLog('MODE_ERR', String(e)); }
  recordLog('APP_MODE', `${currentRunningApp.name}: ${next.label}`);
  updateModeButton();
  if (showToast) showToast(next.label + ' - reloading');
  await assembleAndLoadApp(currentRunningApp, showToast, { force: true });
}

// An app with <meta name="weblauncher-fullscreen"> draws edge to edge: no bars above and below it.
function applyFullscreen(app) {
  const entry = app.files && (app.files[app.entry || 'index.html'] || Object.values(app.files)[0]);
  const html = String(app.code || (entry && !entry.isBinary && entry.content) || '');
  const full = /<meta[^>]+name=["']weblauncher-fullscreen["']/i.test(html);
  for (const id of ['runtime-safe-top', 'runtime-safe-bottom']) {
    const el = document.getElementById(id);
    if (el) el.style.display = full ? 'none' : '';
  }
}

export function launchApp(app, showToast, collapseFloatingMenu) {
  if (!app || (!app.code && !app.files)) {
    if (showToast) showToast("App files are empty.");
    return;
  }

  const now = Date.now();
  const appKey = String(app.id);
  const isDuplicateBurst =
    lastLaunchAttempt.id === appKey &&
    now - lastLaunchAttempt.time < LAUNCH_DEDUP_WINDOW_MS &&
    (activeLaunchPromise !== null || (currentRunningApp && String(currentRunningApp.id) === appKey));

  if (isDuplicateBurst) {
    recordLog('APP_LAUNCH_DEDUP', `Ignored duplicate launch for ${app.name} (ID: ${app.id}) within ${now - lastLaunchAttempt.time}ms`);
    if (typeof collapseFloatingMenu === 'function') collapseFloatingMenu();
    const modal = document.getElementById('runtime-modal');
    if (modal) modal.style.display = 'flex';
    return activeLaunchPromise;
  }

  lastLaunchAttempt = { id: appKey, time: now };
  currentRunningApp = app;
  applyFullscreen(app);
  updateModeButton();
  recordLog('APP_LAUNCH', `Launching: ${app.name} (ID: ${app.id})`);

  const modal = document.getElementById('runtime-modal');
  if (typeof collapseFloatingMenu === 'function') collapseFloatingMenu();

  if (modal) modal.style.display = 'flex';
  return assembleAndLoadApp(app, showToast);
}

// Some web builds import files by a relative path that does not exist in the zip (e.g. app/photocraft-web.js
// imports ./snippets/x/inline0.js while the file sits at snippets/x/inline0.js). For every missing relative
// import of a JS/HTML file, add an alias copy from the unique file whose path ends with the same suffix.
export function repairMissingImports(app) {
  const files = app.files || {};
  const norm = (p) => p.replace(/^\.?\//, '');
  const have = new Set(Object.keys(files).map(k => norm(k).toLowerCase()));
  const names = Object.keys(files).map(norm);
  let added = 0, scanned = 0, imports = 0, jsList = [];
  const resolve = (base, rel) => {
    const parts = base.split('/'); parts.pop();
    for (const seg of rel.split('/')) {
      if (seg === '.' || seg === '') continue;
      if (seg === '..') parts.pop(); else parts.push(seg);
    }
    return parts.join('/');
  };
  for (const key of Object.keys(files)) {
    const f = files[key];
    if (f.isBinary || !/\.(m?js)$/i.test(key) || typeof f.content !== 'string') continue;
    scanned++;
    const re = /(?:\bfrom\s*|\bimport\s*\(?\s*|\bimport\s+)(['"])(\.{1,2}\/[^'"\n]+?\.(?:m?js))\1/g;
    let m;
    while ((m = re.exec(f.content))) {
      const target = resolve(norm(key), m[2]);
      imports++; jsList.push(key + ' -> ' + target + (have.has(target.toLowerCase()) ? ' ok' : ' MISSING'));
      if (have.has(target.toLowerCase())) continue;
      const tail = m[2].replace(/^(\.{1,2}\/)+/, '').toLowerCase();
      const hits = names.filter(n => n.toLowerCase() === tail || n.toLowerCase().endsWith('/' + tail));
      if (hits.length === 1) {
        files[target] = files[Object.keys(files).find(k => norm(k) === hits[0])];
        have.add(target.toLowerCase());
        added++;
        recordLog('IMPORT_REPAIR', `${key}: ${m[2]} -> aliased ${target} from ${hits[0]}`);
      } else {
        recordLog('IMPORT_MISSING', `${key}: ${m[2]} not found (${hits.length} candidates)`);
      }
    }
  }
  recordLog('IMPORT_SCAN', `v2 js=${scanned} imports=${imports} repaired=${added} :: ` + jsList.join(' | ').slice(0, 1500));
  return added;
}

export async function assembleAndLoadApp(app, showToast, options = {}) {
  const force = Boolean(options && options.force);

  if (activeLaunchPromise && !force) {
    try {
      await activeLaunchPromise;
    } catch (e) {}
  }

  const runLoad = async () => {
    cleanupActiveBlobs();
    const iframe = document.getElementById('runtime-iframe');
    if (!iframe) return;

    // Multi-file apps (zips, folders, WebAssembly) run on the virtual local server when available
    if (app.files && Object.keys(app.files).length > 1) {
      const token = Symbol('launch');
      assembleAndLoadApp.token = token;

      let ok = false;
      try {
        if (repairMissingImports(app) > 0) await saveAppToDB(app);
      } catch (e) {
        recordLog('IMPORT_REPAIR_ERR', String(e));
      }
      if (assembleAndLoadApp.token !== token) return;

      if (needsRealServer(app)) {
        ok = await tryLaunchViaNativeServer(app, iframe, showToast);
      }
      if (assembleAndLoadApp.token !== token) {
        if (ok) iframe.src = 'about:blank';
        return;
      }

      if (!ok) {
        ok = await tryLaunchViaVirtualServer(app, iframe);
      }
      if (assembleAndLoadApp.token !== token) {
        if (ok) iframe.src = 'about:blank';
        return;
      }

      if (ok) return;
      if (showToast) {
        showToast('No local server available here - using basic mode (some apps may not run).');
      }
      assembleBundledApp(app, iframe);
      return;
    }

    iframe.removeAttribute('src');
    assembleBundledApp(app, iframe);
  };

  const currentPromise = runLoad().finally(() => {
    if (activeLaunchPromise === currentPromise) {
      activeLaunchPromise = null;
    }
  });
  activeLaunchPromise = currentPromise;
  return currentPromise;
}

// Fallback: single file apps, or when service workers are unavailable (file://, iOS WebView)
function assembleBundledApp(app, iframe, urls = activeBlobUrls) {

  const bridgeScript = `
    <script id="native-runtime-bridge">
      if (!window.Capacitor && window.parent && window.parent.Capacitor) {
        window.Capacitor = window.parent.Capacitor;
      }
      if (window.Capacitor && window.parent && window.parent.Capacitor && window.parent.Capacitor.Plugins) {
        window.Capacitor.Plugins = window.Capacitor.Plugins || {};
        for (const [pluginName, pluginInstance] of Object.entries(window.parent.Capacitor.Plugins)) {
          if (!window.Capacitor.Plugins[pluginName]) {
            window.Capacitor.Plugins[pluginName] = pluginInstance;
          }
        }
      }
      if (!window.BluetoothLe && window.parent) {
        window.BluetoothLe = window.parent.BluetoothLe || window.parent.Capacitor?.Plugins?.BluetoothLe || null;
      }
      if (!window.Smb && window.parent) {
        window.Smb = window.parent.Smb || window.parent.Capacitor?.Plugins?.Smb || null;
      }
      if (!window.TextToSpeech && window.parent) {
        window.TextToSpeech = window.parent.TextToSpeech || window.parent.Capacitor?.Plugins?.TextToSpeech || null;
      }
      if (window.parent && window.parent.recordChildLog) {
        window.recordChildLog = window.parent.recordChildLog;
        const _origErr = console.error;
        console.error = function(...args) {
          try { window.parent.recordChildLog('APP_ERR', args.map(a => String(a)).join(' ')); } catch (e) {}
          return _origErr.apply(console, args);
        };
        window.addEventListener('error', function(ev) {
          try { window.parent.recordChildLog('APP_FATAL', (ev.message || '') + ' @ ' + (ev.lineno || 0)); } catch (e) {}
        });
      }
    <\/script>
  `;

  const islandShield = `
    <style id="ios-island-shield">
      html, body {
        margin: 0 !important;
        box-sizing: border-box !important;
      }
    </style>
  `;

  // Standalone Single-File Mode
  if (!app.files || Object.keys(app.files).length <= 1) {
    let code = app.code || (app.files && Object.values(app.files)[0]?.content) || '';
    if (code.includes('<head>')) {
      code = code.replace('<head>', '<head>\n' + bridgeScript + '\n' + islandShield);
    } else {
      code = bridgeScript + islandShield + code;
    }
    iframe.srcdoc = code;
    return;
  }

  // Multi-File & WASM Virtual Module Resolution
  const blobMap = {};
  const importMap = { imports: {} };

  for (const [relPath, fileObj] of Object.entries(app.files)) {
    let blob;
    if (fileObj.isBinary) {
      const binStr = atob(fileObj.content);
      const bytes = new Uint8Array(binStr.length);
      for (let i = 0; i < binStr.length; i++) bytes[i] = binStr.charCodeAt(i);
      blob = new Blob([bytes], { type: fileObj.type });
    } else {
      blob = new Blob([fileObj.content], { type: fileObj.type });
    }

    const bUrl = URL.createObjectURL(blob);
    urls.push(bUrl);

    const cleanPath = relPath.replace(/^\.\//, '').replace(/^\//, '');
    blobMap[cleanPath] = bUrl;
    blobMap['./' + cleanPath] = bUrl;
    blobMap['/' + cleanPath] = bUrl;

    if (cleanPath.endsWith('.js') || cleanPath.endsWith('.mjs')) {
      importMap.imports[cleanPath] = bUrl;
      importMap.imports['./' + cleanPath] = bUrl;
      importMap.imports['/' + cleanPath] = bUrl;
    }
  }

  // Intercept fetch and WebAssembly.instantiateStreaming so Wasm and snippets load from blobMap
  const wasmFetchInterceptor = `
    <script id="wasm-fetch-interceptor">
      (function() {
        const vfs = ${JSON.stringify(blobMap)};
        const origFetch = window.fetch;
        window.fetch = function(resource, init) {
          let url = typeof resource === 'string' ? resource : (resource && resource.url ? resource.url : '');
          url = url.replace(window.location.origin, '').replace(/^about:srcdoc\\/?/, '').replace(/^\\.\\//, '').replace(/^\\//, '');
          if (vfs[url]) {
            return origFetch(vfs[url], init);
          }
          if (vfs['./' + url]) {
            return origFetch(vfs['./' + url], init);
          }
          return origFetch(resource, init);
        };

        if (window.WebAssembly && window.WebAssembly.instantiateStreaming) {
          const origInstantiateStreaming = window.WebAssembly.instantiateStreaming;
          window.WebAssembly.instantiateStreaming = async function(respPromise, importObject) {
            try {
              const resp = await respPromise;
              const source = await resp.arrayBuffer();
              return await WebAssembly.instantiate(source, importObject);
            } catch (err) {
              return origInstantiateStreaming(respPromise, importObject);
            }
          };
        }
      })();
    <\/script>
  `;

  const importMapTag = `<script type="importmap">${JSON.stringify(importMap)}<\/script>`;
  const entryKey = app.entry || 'index.html';
  const entryFile = app.files[entryKey] || Object.values(app.files)[0];
  let html = entryFile.content || '';

  // Inline / rewrite CSS
  html = html.replace(/<link[^>]+rel=["']stylesheet["'][^>]+href=["']([^"']+)["'][^>]*>/gi, (match, href) => {
    const cleanHref = href.replace(/^\.\//, '').replace(/^\//, '');
    if (app.files[cleanHref] && !app.files[cleanHref].isBinary) {
      return `<style data-href="${cleanHref}">\n${app.files[cleanHref].content}\n</style>`;
    } else if (blobMap[cleanHref]) {
      return `<link rel="stylesheet" href="${blobMap[cleanHref]}">`;
    }
    return match;
  });

  // Rewrite Preload links (Trunk wasm-bindgen uses <link rel="preload" href="...wasm" as="fetch">)
  html = html.replace(/<link([^>]+)href=["']([^"']+)["']([^>]*)>/gi, (match, pre, href, post) => {
    const cleanHref = href.replace(/^\.\//, '').replace(/^\//, '');
    if (blobMap[cleanHref]) {
      return `<link${pre}href="${blobMap[cleanHref]}"${post}>`;
    }
    return match;
  });

  // Rewrite Script Sources
  html = html.replace(/<script([^>]+)src=["']([^"']+)["']([^>]*)><\/script>/gi, (match, pre, src, post) => {
    const cleanSrc = src.replace(/^\.\//, '').replace(/^\//, '');
    if (blobMap[cleanSrc]) {
      return `<script${pre}src="${blobMap[cleanSrc]}"${post}><\/script>`;
    }
    return match;
  });

  // Rewrite Media (Images, Icons)
  html = html.replace(/\b(src|href)=["']([^"']+)["']/gi, (match, attr, val) => {
    const cleanVal = val.replace(/^\.\//, '').replace(/^\//, '');
    if (blobMap[cleanVal]) {
      return `${attr}="${blobMap[cleanVal]}"`;
    }
    return match;
  });

  // Inject interceptor and bridges into head
  const injections = `\n${importMapTag}\n${wasmFetchInterceptor}\n${bridgeScript}\n${islandShield}\n`;
  if (html.includes('<head>')) {
    html = html.replace('<head>', '<head>' + injections);
  } else {
    html = injections + html;
  }

  iframe.srcdoc = html;
}

export function exitApp() {
  const modal = document.getElementById('runtime-modal');
  const iframe = document.getElementById('runtime-iframe');
  assembleAndLoadApp.token = null;
  activeLaunchPromise = null;
  lastLaunchAttempt = { id: null, time: 0 };
  if (modal) modal.style.display = 'none';
  if (iframe) {
    iframe.srcdoc = '';
    iframe.src = 'about:blank';
  }
  cleanupActiveBlobs();
  currentRunningApp = null;
  recordLog('APP_EXIT', 'Closed app runtime.');
}

export function reloadApp(showToast) {
  if (currentRunningApp) {
    assembleAndLoadApp(currentRunningApp, showToast, { force: true });
    if (showToast) showToast("App reloaded");
    recordLog('APP_RELOAD', `Reloaded: ${currentRunningApp.name}`);
  }
}

export function getExportableCode(targetApp) {
  if (!targetApp.files || Object.keys(targetApp.files).length <= 1) {
    return targetApp.code || (targetApp.files && Object.values(targetApp.files)[0]?.content) || '';
  }

  const entryKey = targetApp.entry || 'index.html';
  const entryFile = targetApp.files[entryKey] || Object.values(targetApp.files)[0];
  let html = entryFile.content || '';

  html = html.replace(/<link[^>]+rel=["']stylesheet["'][^>]+href=["']([^"']+)["'][^>]*>/gi, (match, href) => {
    const cleanHref = href.replace(/^\.\//, '').replace(/^\//, '');
    if (targetApp.files[cleanHref] && !targetApp.files[cleanHref].isBinary) {
      return `<style data-source="${cleanHref}">\n${targetApp.files[cleanHref].content}\n</style>`;
    }
    return match;
  });

  html = html.replace(/<script([^>]+)src=["']([^"']+)["']([^>]*)><\/script>/gi, (match, pre, src, post) => {
    const cleanSrc = src.replace(/^\.\//, '').replace(/^\//, '');
    if (targetApp.files[cleanSrc] && !targetApp.files[cleanSrc].isBinary && !pre.includes('type="module"')) {
      return `<script${pre}${post}>\n${targetApp.files[cleanSrc].content}\n<\/script>`;
    }
    return match;
  });

  return html;
}

