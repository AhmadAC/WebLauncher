// =========================================================================
// MAIN CONTROLLER: COORDINATION, SVG/PNG ICON PICKER & UI BINDINGS
// =========================================================================

import * as folders from './modules/folders.js';
import * as home from './modules/home.js';
import * as multiView from './modules/multiView.js';
import { tint, openColorSheet } from './modules/folderColor.js';
import { installFromLink } from './modules/githubInstall.js';
import { openStorage } from './modules/storage.js';

let loggerMod = {};
let dbMod = {};
let zipMod = {};
let runtimeMod = {};
let shortcutsMod = {};
let floatingMenuMod = {};
let appDataMod = {};
let appControlsMod = {};

const fallbackLogs = [];
const moduleErrors = {};

function recordLog(tag, message) {
  const line = `[${new Date().toISOString()}] [${tag}] ${message}`;
  fallbackLogs.push(line);
  if (typeof loggerMod.recordLog === 'function') {
    try { loggerMod.recordLog(tag, message); } catch (_) {}
  }
}

window.addEventListener('error', (e) => {
  recordLog('UNCAUGHT_ERR', `${e.message || e} (${e.filename || ''}:${e.lineno || 0})`);
});
window.addEventListener('unhandledrejection', (e) => {
  recordLog('UNHANDLED_REJECTION', String(e.reason?.stack || e.reason || e));
});

// -------------------------------------------------------------------------
// ANDROID FILE SAVING
// The Android WebView can't download blob: links or use navigator.share for files, so on Android
// exports are written to the app cache with @capacitor/filesystem and handed to the system share
// sheet with @capacitor/share ("Save to Drive / Files", send to another app, ...).
// Returns 'saved' | 'cancelled' | 'failed', or null when this isn't the Android app (use the web paths).
// -------------------------------------------------------------------------
function isAndroidApp() {
  const cap = window.Capacitor;
  return !!(cap && typeof cap.getPlatform === 'function' && cap.getPlatform() === 'android');
}

async function nativeSaveFile(blob, filename, mime) {
  if (!isAndroidApp()) return null;
  const P = window.Capacitor.Plugins || {};
  if (!P.Filesystem || !P.Share) { recordLog('ANDROID_SAVE', 'Filesystem/Share plugins missing - falling back to web download'); return null; }
  try {
    const dataUrl = await new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error || new Error('read failed'));
      r.readAsDataURL(blob);
    });
    const { uri } = await P.Filesystem.writeFile({ path: filename, data: String(dataUrl).split(',')[1] || '', directory: 'CACHE', recursive: true });
    try {
      await P.Share.share({ title: filename, files: [uri], dialogTitle: 'Save or send ' + filename });
    } catch (err) {
      if (/cancel/i.test(String(err && (err.message || err)))) return 'cancelled';
      throw err;
    }
    return 'saved';
  } catch (err) {
    recordLog('ANDROID_SAVE_ERR', `${filename}: ${err && (err.stack || err.message) || err}`);
    return 'failed';
  }
}
window.__nativeSaveFile = nativeSaveFile;

async function downloadAppLogs() {
  if (typeof loggerMod.downloadAppLogs === 'function') {
    try { return await loggerMod.downloadAppLogs(); } catch (_) {}
  }
  const text = fallbackLogs.join('\n') || 'No logs recorded.';
  const filename = `weblauncher-debug-${Date.now()}.log`;

  const nat = await nativeSaveFile(new Blob([text], { type: 'text/plain' }), filename, 'text/plain');
  if (nat === 'saved') return showToast('Debug log shared!');
  if (nat === 'cancelled') return;

  if (navigator.share && navigator.canShare) {
    try {
      const file = new File([text], filename, { type: 'text/plain' });
      if (navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file] }); // no title: iOS would save it as an extra text.txt
        return showToast('Debug log shared!');
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
    }
  }

  try {
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Debug log downloaded');
  } catch (_) {
    try {
      await navigator.clipboard.writeText(text);
      showToast('Debug log copied to clipboard');
    } catch (__) {
      alert(text);
    }
  }
}

async function safeImport(path) {
  try {
    return await import(path);
  } catch (err) {
    const msg = `${path} failed to load: ${err?.stack || err?.message || err}`;
    moduleErrors[path] = msg;
    recordLog('MODULE_LOAD_ERR', msg);
    return {};
  }
}

const GRADIENT_DEFS = {
  "from-blue-600":    ["#2563eb", "#4338ca"],
  "from-purple-600":  ["#9333ea", "#4f46e5"],
  "from-pink-600":    ["#db2777", "#e11d48"],
  "from-amber-500":   ["#f59e0b", "#ea580c"],
  "from-emerald-600": ["#059669", "#0f766e"],
  "from-cyan-500":    ["#06b6d4", "#2563eb"],
  "from-fuchsia-600": ["#c026d3", "#db2777"],
  "from-red-600":     ["#dc2626", "#be123c"]
};
const GRADIENTS = Object.keys(GRADIENT_DEFS);

const SOLID_COLORS = [
  "#ef4444", "#f97316", "#eab308", "#22c55e", "#14b8a6", "#3b82f6",
  "#6366f1", "#a855f7", "#ec4899", "#64748b", "#ffffff", "#111827"
];

let apps = [];
let appsLoaded = false; // false until the first DB read finishes, so the empty screen doesn't flash at launch
let isEditMode = false;
let appBeingRenamedId = null;
let targetAppForIcon = null;
let searchQuery = '';
let suppressClickUntil = 0;

// =========================================================================
// NATIVE PLUGINS & BRIDGES (BLE, SMB, TEXT-TO-SPEECH)
// =========================================================================
export function getNativeTTS() {
  if (window.Capacitor?.Plugins?.TextToSpeech) return window.Capacitor.Plugins.TextToSpeech;
  if (window.TextToSpeech) return window.TextToSpeech;
  return null;
}

export function syncNativePlugins() {
  if (window.Capacitor?.Plugins) {
    if (window.Capacitor.Plugins.BluetoothLe) window.BluetoothLe = window.Capacitor.Plugins.BluetoothLe;
    if (window.Capacitor.Plugins.Smb) window.Smb = window.Capacitor.Plugins.Smb;
    if (window.Capacitor.Plugins.TextToSpeech) window.TextToSpeech = window.Capacitor.Plugins.TextToSpeech;
  } else {
    window.BluetoothLe = window.BluetoothLe || null;
    window.Smb = window.Smb || null;
    window.TextToSpeech = window.TextToSpeech || null;
  }
}

syncNativePlugins();

let toastTimer = null;

export function showToast(msg) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  clearTimeout(toastTimer);
  toast.innerText = msg;
  toast.style.whiteSpace = '';
  toast.style.display = 'block';
  toastTimer = setTimeout(() => { toast.style.display = 'none'; }, 2400);
}

export function showUndoToast(msg, onUndo, ms = 7000) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  clearTimeout(toastTimer);
  toast.innerText = '';
  const label = document.createElement('span');
  label.textContent = msg;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = 'Undo';
  btn.style.cssText = 'margin-left:12px; padding:3px 12px; border-radius:9999px; background:#0A84FF; color:white; font-size:12px; font-weight:700; cursor:pointer;';
  btn.onclick = async () => {
    clearTimeout(toastTimer);
    toast.style.display = 'none';
    try { await onUndo(); } catch (_) { showToast('Undo failed.'); }
  };
  toast.append(label, btn);
  toast.style.display = 'flex';
  toast.style.alignItems = 'center';
  toast.style.whiteSpace = 'nowrap';
  toastTimer = setTimeout(() => { toast.style.display = 'none'; }, ms);
}

export function openModal(id) {
  const modal = document.getElementById(id);
  if (modal) modal.style.display = 'flex';
}

export function closeModal(id) {
  const modal = document.getElementById(id);
  if (modal) modal.style.display = 'none';
  if (id === 'style-modal') onStyleModalClosed();
}

function escapeHtml(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
}

function triggerPicker(id) {
  // In the iOS app, <input webkitdirectory> opens a Files picker whose "Open" button spins forever
  // and never returns any files, so folders go through the native DeviceFiles plugin instead.
  if (id === 'folder-picker') {
    const DF = getNativeDeviceFiles();
    const cap = window.Capacitor;
    recordLog('FOLDER_BUTTON', `native picker ${DF ? 'available' : 'NOT available'} (platform=${cap && cap.getPlatform ? cap.getPlatform() : 'web'}, DeviceFiles=${!!(cap && cap.Plugins && cap.Plugins.DeviceFiles)})`);
    if (DF) {
      closeModal('import-modal');
      importFolderNative(DF);
      return;
    }
  }
  const input = document.getElementById(id);
  if (input) {
    input.value = '';
    input.click();
  } else {
    recordLog('PICKER_ERR', `Missing picker: ${id}`);
    showToast('File picker missing.');
  }
  closeModal('import-modal');
}

function getScrollerEl() {
  return document.getElementById('app-scroller') || document.querySelector('main') || document.documentElement;
}

// =========================================================================
// MODULE SHIMS
// =========================================================================
function getTrashRetentionMs() {
  return Number.isFinite(dbMod.TRASH_RETENTION_MS) ? dbMod.TRASH_RETENTION_MS : (10 * 24 * 60 * 60 * 1000);
}

function getTrashDays() {
  return Math.round(getTrashRetentionMs() / 86400000);
}

async function dbSaveApp(app) {
  if (typeof dbMod.saveAppToDB === 'function') return dbMod.saveAppToDB(app);
  throw new Error('saveAppToDB not available in modules/db.js');
}

async function dbSaveApps(list) {
  if (typeof dbMod.saveAppsToDB === 'function') return dbMod.saveAppsToDB(list);
  if (typeof dbMod.saveAppToDB === 'function') {
    for (const item of list) await dbMod.saveAppToDB(item);
  }
}

async function dbLoadApps() {
  if (typeof dbMod.loadAppsFromDB === 'function') return dbMod.loadAppsFromDB();
  throw new Error('loadAppsFromDB not available in modules/db.js');
}

// -------------------------------------------------------------------------
// NATIVE FOLDER IMPORT (iOS app): pick a folder in the Files app, walk it,
// read every file through the DeviceFiles plugin and install it like a ZIP.
// -------------------------------------------------------------------------
const LAUNCHER_BUILD = '2026-12-23 (github login)';
const FOLDER_MAX_FILES = 5000;

// -------------------------------------------------------------------------
// MERGE / MULTI-SOURCE HELPERS
// "Update" used to throw away every file of the app and write only what was picked, so a ZIP holding just the
// changed scripts deleted everything else. The default is now MERGE: picked files overwrite same-named files,
// new files are added and everything else is kept. "Replace all" is still available for a clean swap.
// -------------------------------------------------------------------------
const UPDATE_MODE_KEY = 'wl_update_mode';

function getUpdateMode() {
  try { return localStorage.getItem(UPDATE_MODE_KEY) === 'replace' ? 'replace' : 'merge'; } catch (_) { return 'merge'; }
}

function setUpdateMode(mode) {
  try { localStorage.setItem(UPDATE_MODE_KEY, mode === 'replace' ? 'replace' : 'merge'); } catch (_) {}
}

// Layer `incoming` over `base`. Paths match case-insensitively (iOS file systems are case-insensitive) and keep
// the base spelling, so a new "index.html" lands on an existing "Index.html" instead of becoming a duplicate.
function mergeFileTrees(base, incoming) {
  const out = { ...(base || {}) };
  const byLower = new Map(Object.keys(out).map((k) => [k.toLowerCase(), k]));
  const touched = new Set();
  let added = 0;
  for (const [path, entry] of Object.entries(incoming || {})) {
    const key = byLower.get(path.toLowerCase());
    if (key !== undefined) { out[key] = entry; touched.add(key); }
    else { out[path] = entry; byLower.set(path.toLowerCase(), path); added++; touched.add(path); }
  }
  const baseCount = Object.keys(base || {}).length;
  const replaced = touched.size - added;
  return { files: out, added, replaced, kept: Math.max(0, baseCount - replaced) };
}

function layerSources(sources) {
  let files = {};
  for (const src of sources) files = mergeFileTrees(files, src.files).files;
  return files;
}

function pickEntryName(files) {
  const keys = Object.keys(files);
  return keys.find((k) => k.toLowerCase() === 'index.html' || k.toLowerCase() === 'index.htm')
    || keys.find((k) => k.toLowerCase().endsWith('.html') || k.toLowerCase().endsWith('.htm'))
    || keys[0];
}

// A ZIP or folder usually wraps everything in one top-level folder ("MyApp/index.html"), which normalizeFileTree
// strips. A PATCH that holds just one real sub-folder ("modules/db.js") must keep that folder, though. While
// merging into an app, only strip the wrapper when that makes more paths line up with the app's existing files.
function normalizeSource(files) {
  const stripped = zipMod.normalizeFileTree(files);
  const target = updateTargetId != null ? findApp(updateTargetId) : null;
  if (!target || !target.files || stripped === files || getUpdateMode() !== 'merge') return stripped;
  const have = new Set(Object.keys(target.files).map((k) => k.toLowerCase()));
  const score = (tree) => Object.keys(tree).reduce((n, k) => n + (have.has(k.toLowerCase()) ? 1 : 0), 0);
  const withWrapper = score(files), withoutWrapper = score(stripped);
  if (withWrapper !== withoutWrapper) return withWrapper > withoutWrapper ? files : stripped;
  const root = Object.keys(files)[0].split('/')[0].toLowerCase() + '/';
  const rootExists = Object.keys(target.files).some((k) => k.toLowerCase().startsWith(root));
  return rootExists ? files : stripped;
}

function byLastModified(a, b) { return (a.lastModified || 0) - (b.lastModified || 0); }

async function readZipSource(file) {
  if (typeof zipMod.parseZipBuffer !== 'function' || typeof zipMod.normalizeFileTree !== 'function') throw new Error('ZIP module unavailable');
  let tree;
  try { tree = await zipMod.parseZipBuffer(await file.arrayBuffer()); }
  catch (err) { throw new Error(`${file.name}: ${err && err.message || err}`); }
  return { name: file.name.replace(/\.[^/.]+$/, ''), files: normalizeSource(tree) };
}

// Small in-app choice dialog (native confirm() only has two buttons).
function askChoice({ title, message = '', choices }) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed; inset:0; z-index:90; display:flex; align-items:center; justify-content:center; padding:16px; background:rgba(0,0,0,0.75); backdrop-filter:blur(20px); -webkit-backdrop-filter:blur(20px);';
    const panel = document.createElement('div');
    panel.className = 'glass-panel';
    panel.style.cssText = 'width:100%; max-width:340px; border-radius:24px; padding:20px; display:flex; flex-direction:column; gap:12px;';
    const heading = document.createElement('h3');
    heading.textContent = title;
    heading.style.cssText = 'font-size:1rem; font-weight:700; color:white;';
    panel.append(heading);
    if (message) {
      const p = document.createElement('p');
      p.textContent = message;
      p.style.cssText = 'font-size:0.75rem; line-height:1.45; color:rgba(255,255,255,0.65);';
      panel.append(p);
    }
    const done = (v) => { overlay.remove(); resolve(v); };
    for (const c of choices) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = c.label;
      b.style.cssText = `padding:11px; border-radius:12px; font-size:0.8rem; font-weight:600; color:white; cursor:pointer; background:${c.primary ? '#0A84FF' : 'rgba(255,255,255,0.1)'};`;
      b.onclick = () => done(c.value);
      panel.append(b);
    }
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = 'Cancel';
    cancel.style.cssText = 'padding:9px; font-size:0.75rem; font-weight:600; color:rgba(255,255,255,0.6); cursor:pointer;';
    cancel.onclick = () => done(null);
    panel.append(cancel);
    overlay.addEventListener('click', (e) => { if (e.target === overlay) done(null); });
    overlay.append(panel);
    document.body.append(overlay);
  });
}

// sources: [{ name, files }] in the order they should be layered (later ones win).
//  - updating an app: every source is layered, then merged into (or swapped for) the app's files
//  - new import of several sources: install each as its own app, or combine them into one
async function ingestSources(sources, fallbackName = 'My App') {
  sources = (sources || []).filter((src) => src && src.files && Object.keys(src.files).length);
  if (!sources.length) { updateTargetId = null; return showToast('No usable files found.'); }
  if (sources.length === 1) return finalizeMultiFileApp(sources[0].files, sources[0].name || fallbackName);
  if (updateTargetId != null) return finalizeMultiFileApp(layerSources(sources), sources[0].name || fallbackName);

  const choice = await askChoice({
    title: `${sources.length} items selected`,
    message: 'Install each one as its own app, or combine them into a single app? When combining, files from later items replace same-named files from earlier ones.',
    choices: [
      { label: 'Install each as its own app', value: 'separate', primary: true },
      { label: 'Combine into one app', value: 'combine' },
    ],
  });
  if (!choice) return;
  if (choice === 'combine') return finalizeMultiFileApp(layerSources(sources), sources[0].name || fallbackName);
  for (const src of sources) await finalizeMultiFileApp(src.files, src.name || fallbackName);
}

const FOLDER_READ_CHUNK = 3 * 1024 * 1024; // multiple of 3 so base64 chunks concatenate cleanly

function getNativeDeviceFiles() {
  const cap = window.Capacitor;
  const DF = cap && cap.Plugins && cap.Plugins.DeviceFiles;
  const native = cap && (typeof cap.isNativePlatform === 'function' ? cap.isNativePlatform() : (cap.getPlatform && cap.getPlatform() !== 'web'));
  return native && DF && typeof DF.pickFolder === 'function' && typeof DF.list === 'function' && typeof DF.read === 'function' ? DF : null;
}

function skipFolderEntry(name) {
  return !name || name === '.DS_Store' || name === '__MACOSX' || name === '.git' || name === 'Thumbs.db' || name.startsWith('._');
}

async function readNativeFileB64(DF, root, path, size) {
  if (!size || size <= FOLDER_READ_CHUNK) return (await DF.read({ root, path })).data || '';
  let out = '';
  for (let offset = 0; offset < size; offset += FOLDER_READ_CHUNK) {
    const { data } = await DF.read({ root, path, offset, length: FOLDER_READ_CHUNK });
    if (!data) break;
    out += data;
  }
  return out;
}

function nativeB64ToEntry(path, b64) {
  const mime = typeof zipMod.getMimeType === 'function' ? zipMod.getMimeType(path) : 'application/octet-stream';
  const isText = typeof zipMod.isTextFile === 'function' ? zipMod.isTextFile(mime) : /^text\/|javascript|json|svg|xml/.test(mime);
  if (!isText) return { content: b64, isBinary: true, type: mime };
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return { content: new TextDecoder('utf-8').decode(bytes), isBinary: false, type: mime };
}

async function pickNativeFolders(DF) {
  // pickFolders (several folders at once) needs the rebuilt iOS app; fall back to one folder on an older build.
  if (typeof DF.pickFolders === 'function') {
    try {
      const res = await DF.pickFolders();
      return (res && res.roots) || [];
    } catch (err) {
      if (!/unimplemented|not implemented/i.test(String(err && err.message || err))) throw err;
    }
  }
  const one = await DF.pickFolder();
  return one && one.root ? [one] : [];
}

async function readNativeFolder(DF, root, name) {
  const entries = [];
  const walk = async (dir, depth) => {
    if (depth > 16) return;
    const res = await DF.list({ root, path: dir });
    for (const k of (res && res.entries) || []) {
      if (skipFolderEntry(k.name)) continue;
      const path = dir ? `${dir}/${k.name}` : k.name;
      if (k.isDir) await walk(path, depth + 1);
      else entries.push({ path, size: Number(k.size) || 0 });
      if (entries.length > FOLDER_MAX_FILES) throw new Error(`folder has more than ${FOLDER_MAX_FILES} files`);
    }
  };
  await walk('', 0);
  if (!entries.length) return null;

  let files = {};
  let done = 0;
  for (const e of entries) {
    files[e.path] = nativeB64ToEntry(e.path, await readNativeFileB64(DF, root, e.path, e.size));
    done++;
    if (entries.length > 20 && done % 10 === 0) showToast(`Reading "${name}"... ${done}/${entries.length}`);
  }
  files = normalizeSource(files);
  recordLog('FOLDER_READ', `${name}: ${entries.length} files, ${(entries.reduce((n, e) => n + e.size, 0) / 1048576).toFixed(1)} MB`);
  return files;
}

async function importFolderNative(DF) {
  let picked = [];
  recordLog('FOLDER_PICKER_OPEN', 'Asking iOS to show the folder picker');
  try {
    picked = await pickNativeFolders(DF);
  } catch (err) {
    const msg = String(err && err.message || err);
    updateTargetId = null;
    if (/^cancel/i.test(msg)) { recordLog('FOLDER_PICKER_CANCEL', 'Folder picker closed without a selection'); return; }
    recordLog('FOLDER_ERR', `Folder picker failed: ${msg}`);
    return showToast("Couldn't open the folder picker. Try ZIP or Select Multiple Files.");
  }
  if (!picked.length) { updateTargetId = null; return; }
  recordLog('FOLDER_PICKED', `Native folders picked: ${picked.map((p) => p.name).join(', ')}`);

  try {
    const sources = [];
    for (const { root, name: rawName } of picked) {
      const name = rawName || 'My App';
      showToast(`Reading "${name}"...`);
      const files = await readNativeFolder(DF, root, name);
      if (!files) { recordLog('FOLDER_EMPTY', `Skipped empty folder: ${name}`); continue; }
      sources.push({ name, files });
    }
    if (!sources.length) throw new Error('folder is empty');
    await ingestSources(sources);
  } catch (err) {
    updateTargetId = null;
    recordLog('FOLDER_ERR', `Folder import failed: ${err && err.stack || err}`);
    showToast(`Error importing folder: ${err && err.message || err}`);
  } finally {
    // The pick is one-off: don't leave it in the saved-locations list the plugin keeps.
    for (const p of picked) { try { if (typeof DF.removeRoot === 'function') await DF.removeRoot({ root: p.root }); } catch (_) {} }
  }
}

async function readSingleOrMultiFile(file) {
  if (typeof zipMod.readFileContent === 'function') return zipMod.readFileContent(file);
  const content = await file.text();
  return { content, isBinary: false, type: file.type || 'text/html' };
}

function safeCollapseFloatingMenu() {
  if (typeof floatingMenuMod.collapseFloatingMenu === 'function') {
    floatingMenuMod.collapseFloatingMenu();
  }
}

function safeLaunchApp(app) {
  multiView.close();
  if (app && app.id != null) {
    home.noteLaunch(app.id);
    renderRecents();
  }
  if (typeof runtimeMod.launchApp === 'function') {
    try {
      const res = runtimeMod.launchApp(app, showToast, safeCollapseFloatingMenu);
      if (res && typeof res.catch === 'function') {
        res.catch((err) => {
          recordLog('LAUNCH_ERR', `Async launch failed for "${app?.name}": ${err?.stack || err}`);
          showToast('Failed to open app.');
        });
      }
    } catch (err) {
      recordLog('LAUNCH_ERR', `Sync launch failed for "${app?.name}": ${err?.stack || err}`);
      showToast('Failed to open app.');
    }
    return;
  }

  const errDetail = moduleErrors['./modules/runtime.js'] || 'runtime.js did not export launchApp';
  recordLog('LAUNCH_ERR', `runtimeMod.launchApp unavailable: ${errDetail}`);

  const html = app?.code || (app?.files && app.files[app.entry || 'index.html']?.content) || '';
  const modal = document.getElementById('runtime-modal');
  const iframe = document.getElementById('runtime-iframe');
  if (modal && iframe && typeof html === 'string' && html) {
    safeCollapseFloatingMenu();
    iframe.removeAttribute('src');
    iframe.srcdoc = html;
    modal.style.display = 'flex';
    showToast('Runtime fallback mode (check Debug Log)');
  } else {
    showToast('Runtime unavailable — check Debug Log');
  }
}

// =========================================================================
// ICON PICKER (SVG or PNG; JPEG / WebP / GIF also accepted)
// =========================================================================
const ICON_MAX_PX = 512; // larger raster icons are scaled down so the database stays small

function openIconPickerForApp(appId) {
  targetAppForIcon = appId;
  const picker = document.getElementById('icon-picker');
  if (picker) {
    picker.value = '';
    picker.click();
  }
}

function iconFileKind(file) {
  const name = (file.name || '').toLowerCase();
  const type = (file.type || '').toLowerCase();
  if (type === 'image/svg+xml' || name.endsWith('.svg')) return 'svg';
  if (type === 'image/png' || name.endsWith('.png')) return 'png';
  if (/^image\/(jpe?g|webp|gif)$/.test(type) || /\.(jpe?g|webp|gif)$/.test(name)) return 'raster';
  return null;
}

function readFileAs(file, method) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader[method](file);
  });
}

// Scales a raster data URL down to ICON_MAX_PX (keeping transparency as PNG). Small images are kept as-is.
async function shrinkRasterIcon(dataUrl) {
  const img = await new Promise((resolve, reject) => {
    const im = new Image();
    im.onload = () => resolve(im);
    im.onerror = () => reject(new Error('Image could not be decoded'));
    im.src = dataUrl;
  });
  const w = img.naturalWidth, h = img.naturalHeight;
  if (!w || !h) throw new Error('Image has no size');
  if (w <= ICON_MAX_PX && h <= ICON_MAX_PX) return dataUrl;
  const scale = ICON_MAX_PX / Math.max(w, h);
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * scale));
  c.height = Math.max(1, Math.round(h * scale));
  const ctx = c.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/png');
}

async function handleIconPicked(event) {
  const file = event.target.files && event.target.files[0];
  const appId = targetAppForIcon;
  targetAppForIcon = null;
  if (!file || appId == null) return;

  const kind = iconFileKind(file);
  if (!kind) return showToast("Please choose an .svg or .png image");

  let iconData;
  try {
    if (kind === 'svg') {
      const text = await readFileAs(file, 'readAsText');
      iconData = `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(text)))}`;
    } else {
      const dataUrl = await readFileAs(file, 'readAsDataURL');
      try { iconData = await shrinkRasterIcon(dataUrl); }
      catch (err) { recordLog('ICON_ERR', `Could not resize icon: ${err}`); iconData = dataUrl; }
    }
  } catch (err) {
    recordLog('ICON_ERR', `Could not read icon file: ${err}`);
    return showToast("Could not read that image");
  }

  const target = findApp(appId);
  if (!target) return;
  target.icon = iconData;
  try { await dbSaveApp(target); } catch (err) {
    recordLog('ICON_ERR', `Could not save icon: ${err}`);
    return showToast("Could not save icon");
  }
  await refreshApps();
  showToast(`Updated icon for "${target.name}"`);
  recordLog('ICON_UPDATED', `Custom ${kind.toUpperCase()} icon set for app: ${target.name} (${target.id})`);
}

// -------------------------------------------------------------------------
// ICON EXPORT: saves one app's icon in the format it was imported in
// (SVG stays SVG, PNG stays PNG, JPEG / WebP / GIF keep their type).
// -------------------------------------------------------------------------
const ICON_EXT_BY_MIME = { 'image/svg+xml': 'svg', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico' };

// data URL (or legacy bare base64 SVG) -> { blob, mime, ext }, or null
function iconToBlob(icon) {
  if (!icon) return null;
  let src = String(icon);
  if (!src.startsWith('data:')) src = 'data:image/svg+xml;base64,' + src; // older apps stored raw base64 SVG
  const comma = src.indexOf(',');
  if (comma < 0) return null;
  const head = src.slice(5, comma);
  const isB64 = /;base64$/i.test(head);
  const mime = (head.split(';')[0] || 'image/png').toLowerCase();
  const body = src.slice(comma + 1);
  let bytes;
  try {
    if (isB64) {
      const bin = atob(body);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } else {
      bytes = new TextEncoder().encode(decodeURIComponent(body));
    }
  } catch (_) { return null; }
  const ext = ICON_EXT_BY_MIME[mime] || (mime.split('/')[1] || 'png').replace(/[^a-z0-9]/g, '') || 'png';
  return { blob: new Blob([bytes], { type: mime }), mime, ext };
}

async function exportAppIcon(appId) {
  const app = findApp(appId);
  if (!app) return showToast('Could not find that app');
  if (!app.icon) return showToast('This app has no custom icon to export. Use Change Icon first');
  const res = iconToBlob(app.icon);
  if (!res) return showToast('Could not read this icon');
  const base = typeof zipMod.safeFileBase === 'function' ? zipMod.safeFileBase(app.name) : ((app.name || 'app').toLowerCase().replace(/[^a-z0-9_-]/gi, '_') || 'app');
  const filename = `${base}-icon.${res.ext}`;
  const r = await deliverBlob(res.blob, filename, res.mime);
  if (r === 'saved') showToast(`Icon exported as ${res.ext.toUpperCase()}`);
  else if (r === 'failed') showToast('Could not export the icon');
  recordLog('ICON_EXPORT', `${filename} (${res.mime}, ${res.blob.size} bytes) -> ${r}`);
}

// =========================================================================
// TILE STYLE HELPERS
// =========================================================================
const TILE_MODES = ['gradient', 'color', 'transparent', 'glass'];

function hexToRgb(hex) {
  let h = String(hex || '').trim().replace(/^#/, '');
  if (h.length === 3) h = h.split('').map(c => c + c).join('');
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

function normalizeHex(hex) {
  const rgb = hexToRgb(hex);
  return rgb ? '#' + rgb.map(n => n.toString(16).padStart(2, '0')).join('') : null;
}

function rgbaStr(hex, alpha) {
  const [r, g, b] = hexToRgb(hex) || [37, 99, 235];
  return `rgba(${r},${g},${b},${alpha})`;
}

function isLightColor(hex) {
  const rgb = hexToRgb(hex);
  return rgb ? (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255 > 0.62 : false;
}

// Default tile style: set by "Apply to All", used for new apps and for any app without its own style.
const DEFAULT_TILE_STYLE_KEY = 'wl_default_tile_style';
let defaultTileStyleCache;

function getDefaultTileStyle() {
  if (defaultTileStyleCache !== undefined) return defaultTileStyleCache;
  let s = null;
  try { s = JSON.parse(localStorage.getItem(DEFAULT_TILE_STYLE_KEY) || 'null'); } catch (_) { s = null; }
  defaultTileStyleCache = (s && typeof s === 'object' && TILE_MODES.includes(s.mode)) ? s : null;
  return defaultTileStyleCache;
}

function setDefaultTileStyle(style) {
  defaultTileStyleCache = (style && TILE_MODES.includes(style.mode)) ? { ...style } : null;
  try {
    if (defaultTileStyleCache) localStorage.setItem(DEFAULT_TILE_STYLE_KEY, JSON.stringify(defaultTileStyleCache));
    else localStorage.removeItem(DEFAULT_TILE_STYLE_KEY);
  } catch (err) { recordLog('STYLE_ERR', `Could not save default tile style: ${err}`); }
}

function resolveTileStyle(app) {
  const s = app.tileStyle || getDefaultTileStyle() || {};
  const mode = TILE_MODES.includes(s.mode) ? s.mode : 'gradient';
  const gradient = GRADIENT_DEFS[s.gradient] ? s.gradient : (GRADIENT_DEFS[app.gradient] ? app.gradient : GRADIENTS[0]);
  const color = normalizeHex(s.color) || '#2563eb';
  let opacity = s.opacity == null ? 100 : Number(s.opacity);
  if (!Number.isFinite(opacity)) opacity = 100;
  opacity = Math.min(100, Math.max(0, Math.round(opacity)));
  return { mode, gradient, color, opacity };
}

function tileFaceStyle(app) {
  const s = resolveTileStyle(app);
  const a = s.opacity / 100;
  const dropShadow = (k) => `0 8px 24px -4px rgba(0,0,0,${(0.6 * k).toFixed(2)})`;
  const highlight = (k) => `inset 0 1px 1px rgba(255,255,255,${(0.25 * k).toFixed(2)})`;
  let background, border = 'none', shadow, extra = '', text = '#ffffff', textShadow = 'none';

  if (s.mode === 'transparent') {
    background = 'transparent';
    shadow = 'none';
    textShadow = '0 1px 6px rgba(0,0,0,0.75)';
  } else if (s.mode === 'glass') {
    background = 'rgba(255,255,255,0.12)';
    border = '1px solid rgba(255,255,255,0.28)';
    shadow = `${dropShadow(0.7)}, ${highlight(1.2)}`;
    extra = 'backdrop-filter:blur(14px) saturate(160%); -webkit-backdrop-filter:blur(14px) saturate(160%);';
  } else if (s.mode === 'color') {
    background = rgbaStr(s.color, a);
    shadow = `${dropShadow(a)}, ${highlight(a)}`;
    if (a > 0.5 && isLightColor(s.color)) text = '#0f172a';
  } else {
    const [c1, c2] = GRADIENT_DEFS[s.gradient];
    background = `linear-gradient(135deg, ${rgbaStr(c1, a)}, ${rgbaStr(c2, a)})`;
    shadow = `${dropShadow(a)}, ${highlight(a)}`;
  }

  return `width:68px; height:68px; display:flex; align-items:center; justify-content:center; ` +
    `color:${text}; text-shadow:${textShadow}; background:${background}; border:${border}; ` +
    `box-shadow:${shadow}; ${extra} cursor:pointer; pointer-events:none;`;
}

function iconMarkup(app, mini) {
  return app.icon
    ? `<img src="${app.icon}" style="width:${mini ? 82 : 62}%; height:${mini ? 82 : 62}%; object-fit:contain; pointer-events:none;" alt="icon" />`
    : `<span style="font-size:${mini ? '2.7rem' : '1.6rem'}; font-weight:${mini ? 800 : 700}; letter-spacing:-0.03em;">${escapeHtml(String(app.name || '?').charAt(0).toUpperCase())}</span>`;
}

function findApp(id) {
  return apps.find(a => String(a.id) === String(id));
}

function findTileEl(id) {
  return Array.from(document.querySelectorAll('#app-grid > [data-app-id], #folder-grid > [data-app-id], #dock > [data-app-id]')).find(el => el.dataset.appId === String(id)) || null;
}

function refreshTileFace(app) {
  const tile = findTileEl(app.id);
  const face = tile && tile.querySelector('.tile-face');
  if (face) face.style.cssText = tileFaceStyle(app);
}

// =========================================================================
// SEARCH
// =========================================================================
function getVisibleApps() {
  const words = searchQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return apps;
  return apps.filter(app => {
    const name = String(app.name || '').toLowerCase();
    return words.every(w => name.includes(w));
  });
}

function setSearch(value) {
  searchQuery = value;
  const clear = document.getElementById('search-clear');
  if (clear) clear.style.display = value ? 'flex' : 'none';
  renderLauncher();
}

function initSearch() {
  const input = document.getElementById('search-input');
  const clear = document.getElementById('search-clear');
  if (!input) return;

  input.value = '';
  searchQuery = '';
  if (clear) clear.style.display = 'none';

  input.addEventListener('input', () => setSearch(input.value));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const first = getVisibleApps()[0];
      input.blur();
      if (first && searchQuery.trim() && !isEditMode) safeLaunchApp(first);
    } else if (e.key === 'Escape') {
      input.value = '';
      setSearch('');
    }
  });

  if (clear) {
    clear.onclick = () => {
      input.value = '';
      setSearch('');
      input.focus();
    };
  }
}

// =========================================================================
// RENDERING APP TILES
// =========================================================================
function makeAppTile(app, draggable) {
  const appIdStr = escapeHtml(String(app.id));
  const tile = document.createElement('div');
  tile.className = 'app-tile';
  tile.dataset.appId = String(app.id);
  tile.style.cssText = "display:flex; flex-direction:column; align-items:center; position:relative; cursor:pointer;";

  tile.onclick = (e) => {
    if (Date.now() < suppressClickUntil) return;
    if (e.target.closest('.edit-action-btn')) return;
    if (isEditMode) {
      openStyleModal(app.id);
      return;
    }
    safeLaunchApp(app);
  };

  const fileCount = app.files && typeof app.files === 'object' ? Object.keys(app.files).length : 1;
  const isMultiFile = fileCount > 1;

  tile.innerHTML = `
    <div class="relative ${isEditMode ? 'jiggle' : ''}" style="position:relative;">
      <button type="button" class="squircle app-press tile-face">${iconMarkup(app)}</button>
      ${isMultiFile && !isEditMode ? `
        <div style="position:absolute; bottom:-3px; right:-3px; background:rgba(15,23,42,0.95); border:1px solid rgba(255,255,255,0.25); border-radius:9999px; padding:1px 5px; font-size:9px; font-weight:700; color:#38bdf8;">${fileCount}f</div>
      ` : ''}
      ${isEditMode ? `
        <button type="button" data-delete-id="${appIdStr}" class="edit-action-btn" title="Delete App" style="position:absolute; top:-6px; right:-6px; width:22px; height:22px; border-radius:9999px; background:#FF453A; color:white; display:flex; align-items:center; justify-content:center; border:2px solid #090a10; z-index:30; cursor:pointer;">
          <svg style="width:12px; height:12px;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
        </button>
        <button type="button" data-rename-id="${appIdStr}" class="edit-action-btn" title="Rename App" style="position:absolute; top:-6px; left:-6px; width:22px; height:22px; border-radius:9999px; background:#0A84FF; color:white; display:flex; align-items:center; justify-content:center; border:2px solid #090a10; z-index:30; cursor:pointer;">
          <svg style="width:11px; height:11px;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"></path><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"></path></svg>
        </button>
        <button type="button" data-export-id="${appIdStr}" class="edit-action-btn" title="Export (HTML, or ZIP for multi-file apps)" style="position:absolute; bottom:-6px; right:-6px; width:22px; height:22px; border-radius:9999px; background:#30D158; color:white; display:flex; align-items:center; justify-content:center; border:2px solid #090a10; z-index:30; cursor:pointer;">
          <svg style="width:11px; height:11px;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line></svg>
        </button>
        <button type="button" data-icon-id="${appIdStr}" class="edit-action-btn" title="Change Icon (SVG or PNG)" style="position:absolute; bottom:-6px; left:-6px; width:22px; height:22px; border-radius:9999px; background:#A855F7; color:white; display:flex; align-items:center; justify-content:center; border:2px solid #090a10; z-index:30; cursor:pointer;">
          <svg style="width:11px; height:11px;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z"></path></svg>
        </button>
      ` : ''}
    </div>
    <span style="margin-top:8px; font-size:12px; font-weight:600; color:rgba(255,255,255,0.9); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; width:80px; text-align:center; pointer-events:none;">${escapeHtml(app.name)}</span>
  `;

  const face = tile.querySelector('.tile-face');
  if (face) face.style.cssText = tileFaceStyle(app);

  tile.querySelectorAll('[data-delete-id]').forEach(b => b.onclick = (e) => removeApp(e, app.id));
  tile.querySelectorAll('[data-rename-id]').forEach(b => b.onclick = (e) => promptRenameApp(e, app.id));
  tile.querySelectorAll('[data-export-id]').forEach(b => b.onclick = (e) => exportSingleApp(e, app.id));
  tile.querySelectorAll('[data-icon-id]').forEach(b => b.onclick = (e) => { e.stopPropagation(); openIconPickerForApp(app.id); });

  if (draggable) {
    tile.dataset.key = folders.appKey(app.id);
    attachDrag(tile);
  }
  return tile;
}

export function renderLauncher() {
  if (drag) { renderPending = true; return; }
  const grid = document.getElementById('app-grid');
  const emptyState = document.getElementById('empty-state');
  const noResults = document.getElementById('no-results');
  const counter = document.getElementById('app-counter');
  if (!grid) return;
  grid.innerHTML = '';

  const query = searchQuery.trim();
  const visible = getVisibleApps();
  const plural = apps.length === 1 ? '' : 's';

  if (counter) {
    counter.innerText = !appsLoaded ? '' : (query ? `${visible.length} of ${apps.length}` : `${apps.length} App${plural}`);
  }
  if (emptyState) {
    emptyState.style.display = (appsLoaded && apps.length === 0) ? 'flex' : 'none';
  }

  const showNoResults = apps.length > 0 && visible.length === 0;
  if (noResults) {
    noResults.style.display = showNoResults ? 'flex' : 'none';
    const noResultsQuery = document.getElementById('no-results-query');
    if (noResultsQuery && showNoResults) noResultsQuery.textContent = `Nothing matches "${query}"`;
  }

  folders.sync(apps);
  const byKey = new Map(apps.map(x => [folders.appKey(x.id), x]));
  if (query) visible.forEach(app => grid.appendChild(makeAppTile(app, false)));
  else fillGrid(grid, null, byKey);
  renderDock(byKey);
  renderFolderOverlay(byKey);
  renderRecents();
  home.renderBackupNudge(appsLoaded && apps.length > 0 && !query, () => openModal('backup-modal'));

  if (!query && apps.length > 0) {
    const addTile = document.createElement('div');
    addTile.style.cssText = "display:flex; flex-direction:column; align-items:center; cursor:pointer;";
    addTile.onclick = () => openImportModal();
    addTile.innerHTML = `
      <button type="button" class="squircle app-press" style="width:68px; height:68px; background:rgba(255,255,255,0.05); border:2px dashed rgba(255,255,255,0.2); display:flex; flex-direction:column; align-items:center; justify-content:center; color:rgba(255,255,255,0.4); cursor:pointer; pointer-events:none;">
        <svg style="width:24px; height:24px;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"></line><line x1="5" y1="12" x2="19" y2="12"></line></svg>
      </button>
      <span style="margin-top:8px; font-size:12px; font-weight:500; color:rgba(255,255,255,0.4); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; width:80px; text-align:center; pointer-events:none;">Add App</span>
    `;
    grid.appendChild(addTile);
  }
}

// =========================================================================
// DOCK AND RECENTLY USED
// =========================================================================
function renderDock(byKey) {
  const dock = document.getElementById('dock');
  if (!dock) return;
  dock.innerHTML = '';
  folders.visible(folders.DOCK, byKey).slice(0, folders.DOCK_MAX).forEach(key => {
    const folder = folders.folderOf(key);
    dock.appendChild(folder ? makeFolderTile(key, folder, byKey) : makeAppTile(byKey.get(key), true));
  });
  dock.classList.toggle('empty', !dock.children.length);
}

function renderRecents() {
  const row = document.getElementById('recents');
  if (!row) return;
  const list = home.recentIds().map(findApp).filter(Boolean).slice(0, 4);
  const show = list.length > 0 && apps.length > 4 && !searchQuery.trim();
  row.style.display = show ? 'block' : 'none';
  if (!show) return;
  row.classList.toggle('editing', isEditMode);
  row.innerHTML = '<div class="style-section-label">Recently used</div><div class="recents-row"></div>';
  if (isEditMode) {
    const clear = document.createElement('button');
    clear.type = 'button';
    clear.className = 'recents-clear';
    clear.textContent = 'Clear';
    clear.onclick = () => { home.forgetRecent(); renderRecents(); };
    row.firstChild.appendChild(clear);
  }
  list.forEach(app => {
    if (isEditMode) {
      // same buttons as on the home screen, except that the X only takes the app off this row
      const tile = makeAppTile(app, false);
      const x = tile.querySelector('[data-delete-id]');
      x.title = 'Remove from Recently used';
      x.onclick = (e) => { e.stopPropagation(); home.forgetRecent(app.id); renderRecents(); };
      row.lastChild.appendChild(tile);
      return;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'recent app-press';
    b.innerHTML = `<span class="recent-face"><span style="${tileFaceStyle(app)} transform:scale(0.647); transform-origin:0 0;">${iconMarkup(app)}</span></span><span class="recent-name">${escapeHtml(app.name)}</span>`;
    b.onclick = () => safeLaunchApp(app);
    row.lastChild.appendChild(b);
  });
}

// =========================================================================
// HOME-SCREEN ORDER
// =========================================================================
function nextOrder() {
  return apps.reduce((max, a) => Math.max(max, Number.isFinite(a.order) ? a.order : -1), -1) + 1;
}

async function normalizeOrder() {
  apps.sort((a, b) => {
    const ao = Number.isFinite(a.order) ? a.order : Infinity;
    const bo = Number.isFinite(b.order) ? b.order : Infinity;
    if (ao !== bo) return ao < bo ? -1 : 1;
    return (Number(a.timestamp) || Number(a.id) || 0) - (Number(b.timestamp) || Number(b.id) || 0);
  });
  const changed = [];
  apps.forEach((app, i) => {
    if (app.order !== i) {
      app.order = i;
      changed.push(app);
    }
  });
  if (changed.length) {
    try { await dbSaveApps(changed); } catch (err) { recordLog('ORDER_ERR', `Could not save app order: ${err}`); }
  }
}

async function refreshApps() {
  try {
    const loaded = await dbLoadApps();
    apps = Array.isArray(loaded) ? loaded : [];
    recordLog('APPS_LOADED', `Loaded ${apps.length} app(s) from DB.`);
  } catch (err) {
    recordLog('DB_LOAD_ERR', `Could not load apps: ${err}`);
    showToast('Could not load saved apps.');
    apps = [];
  }
  appsLoaded = true;
  try { await normalizeOrder(); } catch (err) { recordLog('ORDER_ERR', `Order normalize failed: ${err}`); }
  renderLauncher();
}

// =========================================================================
// TILE STYLE EDITOR
// =========================================================================
let styleTargetId = null;
let styleDirty = false;
let styleSaveTimer = null;
let styleSwatchesBuilt = false;

function makeSwatch(container, { mode, value, bg, title, className }) {
  if (!container) return;
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'swatch' + (className ? ' ' + className : '');
  b.title = title;
  b.setAttribute('aria-label', title);
  b.dataset.mode = mode;
  if (value) b.dataset.value = value;
  if (bg) b.style.background = bg;
  b.onclick = () => {
    if (mode === 'gradient') updateTileStyle({ mode, gradient: value });
    else if (mode === 'color') updateTileStyle({ mode, color: value });
    else updateTileStyle({ mode });
  };
  container.appendChild(b);
}

function buildStyleSwatches() {
  if (styleSwatchesBuilt) return;
  styleSwatchesBuilt = true;
  const special = document.getElementById('swatches-special');
  makeSwatch(special, { mode: 'transparent', title: 'Transparent', className: 'swatch-checker' });
  makeSwatch(special, { mode: 'glass', title: 'Frosted glass', bg: 'linear-gradient(135deg, rgba(255,255,255,0.45), rgba(255,255,255,0.08))' });

  const grad = document.getElementById('swatches-gradient');
  GRADIENTS.forEach(name => {
    const [c1, c2] = GRADIENT_DEFS[name];
    makeSwatch(grad, { mode: 'gradient', value: name, title: name.replace('from-', '').replace(/-\d+$/, ''), bg: `linear-gradient(135deg, ${c1}, ${c2})` });
  });

  const colors = document.getElementById('swatches-color');
  SOLID_COLORS.forEach(hex => makeSwatch(colors, { mode: 'color', value: hex, title: hex, bg: hex }));
}

function refreshStyleModal() {
  const app = findApp(styleTargetId);
  if (!app) return;
  const s = resolveTileStyle(app);
  const preview = document.getElementById('style-preview');
  if (preview) { preview.style.cssText = tileFaceStyle(app); preview.innerHTML = iconMarkup(app); }
  const nameEl = document.getElementById('style-app-name');
  if (nameEl) nameEl.textContent = app.name;
  const dockBtn = document.getElementById('btn-style-dock');
  if (dockBtn) dockBtn.textContent = folders.isPinned(folders.appKey(app.id)) ? 'Remove from Dock' : 'Pin to Dock';

  document.querySelectorAll('#style-modal .swatch').forEach(sw => {
    const m = sw.dataset.mode, v = sw.dataset.value;
    let selected = m === s.mode;
    if (selected && m === 'gradient') selected = v === s.gradient;
    if (selected && m === 'color') selected = v.toLowerCase() === s.color;
    sw.classList.toggle('selected', selected);
  });

  const colorInput = document.getElementById('style-custom-color');
  if (colorInput && colorInput.value !== s.color) colorInput.value = s.color;
  const hexInput = document.getElementById('style-custom-hex');
  if (hexInput && document.activeElement !== hexInput) hexInput.value = s.color.toUpperCase();

  const slider = document.getElementById('style-opacity');
  if (slider) {
    slider.value = String(s.opacity);
    slider.disabled = s.mode === 'transparent' || s.mode === 'glass';
  }
  const opacityLabel = document.getElementById('style-opacity-label');
  if (opacityLabel && slider) opacityLabel.textContent = slider.disabled ? 'n/a' : `${s.opacity}%`;
}

function updateTileStyle(patch) {
  const app = findApp(styleTargetId);
  if (!app) return;
  app.tileStyle = { ...resolveTileStyle(app), ...patch };
  styleDirty = true;
  refreshStyleModal();
  refreshTileFace(app);
  clearTimeout(styleSaveTimer);
  styleSaveTimer = setTimeout(flushStyleSave, 300);
}

async function flushStyleSave() {
  clearTimeout(styleSaveTimer);
  styleSaveTimer = null;
  if (!styleDirty) return;
  styleDirty = false;
  const app = findApp(styleTargetId);
  if (!app) return;
  try { await dbSaveApp(app); } catch (err) {
    recordLog('STYLE_ERR', `Could not save tile style: ${err}`);
    showToast('Could not save tile style');
  }
}

function onStyleModalClosed() { flushStyleSave(); }

function openStyleModal(appId) {
  const app = findApp(appId);
  if (!app) return;
  styleTargetId = app.id;
  styleDirty = false;
  resetStyleNameEditor();
  buildStyleSwatches();
  refreshStyleModal();
  openModal('style-modal');
}

async function applyStyleToAll() {
  const app = findApp(styleTargetId);
  if (!app || !confirm(`Apply this tile style to all ${apps.length} apps?\n\nIt also becomes the default, so new apps you add get it too.`)) return;
  const style = resolveTileStyle(app);
  setDefaultTileStyle(style);
  apps.forEach(a => { a.tileStyle = { ...style }; });
  clearTimeout(styleSaveTimer);
  styleDirty = false;
  try { await dbSaveApps(apps); } catch (err) {
    recordLog('STYLE_ERR', `Could not save styles: ${err}`);
    return showToast('Could not save tile styles');
  }
  renderLauncher();
  showToast('Style applied to all apps · new apps will use it too');
}

async function copyText(t) {
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(t);
      return true;
    }
  } catch (_) {}
  try {
    const tmp = document.createElement('textarea');
    tmp.value = t;
    tmp.setAttribute('readonly', '');
    tmp.style.cssText = 'position:fixed; opacity:0; left:-9999px;';
    document.body.appendChild(tmp);
    tmp.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(tmp);
    return ok;
  } catch (_) { return false; }
}

function openShortcutModal(id) {
  const app = findApp(id);
  if (!app) return;
  if (typeof shortcutsMod.shortcutUrl !== 'function') return showToast('Shortcuts module unavailable.');

  const directUrl = shortcutsMod.shortcutUrl(app.id);
  const titleEl = document.getElementById('shortcut-title');
  const urlEl = document.getElementById('shortcut-url');
  const lcEl = document.getElementById('shortcut-lc');
  const copyBtn = document.getElementById('btn-sc-copy');
  const lcBtn = document.getElementById('btn-sc-lc');
  const testBtn = document.getElementById('btn-sc-test');
  const profileBtn = document.getElementById('btn-sc-profile');

  if (titleEl) titleEl.textContent = `Add ${app.name} to Home Screen`;
  if (urlEl) urlEl.value = directUrl;
  if (lcEl) {
    lcEl.value = typeof shortcutsMod.getLcBundle === 'function' ? shortcutsMod.getLcBundle() : '';
    lcEl.placeholder = 'Paste LiveContainer Launch URL or bundle name';
    lcEl.onchange = () => { if (typeof shortcutsMod.setLcBundle === 'function') shortcutsMod.setLcBundle(lcEl.value.trim()); };
  }

  const getCurrentLaunchUrl = () => {
    const bundle = lcEl ? lcEl.value.trim() : '';
    if (bundle && typeof shortcutsMod.liveContainerUrl === 'function') {
      if (typeof shortcutsMod.setLcBundle === 'function') shortcutsMod.setLcBundle(bundle);
      return shortcutsMod.liveContainerUrl(app.id, bundle);
    }
    return directUrl;
  };

  if (copyBtn) copyBtn.onclick = async () => showToast((await copyText(directUrl)) ? 'Direct link copied' : 'Could not copy link');
  if (lcBtn) {
    lcBtn.onclick = async () => {
      const bundle = lcEl ? lcEl.value.trim() : '';
      if (!bundle) { showToast('Paste your LiveContainer Launch URL first'); if (lcEl) lcEl.focus(); return; }
      if (typeof shortcutsMod.setLcBundle === 'function') shortcutsMod.setLcBundle(bundle);
      const ok = await copyText(shortcutsMod.liveContainerUrl(app.id, bundle));
      showToast(ok ? 'LiveContainer link copied (paste in Shortcuts)' : 'Could not copy LiveContainer link');
    };
  }
  if (testBtn) {
    testBtn.onclick = () => {
      const LL = window.Capacitor?.Plugins?.LaunchLink;
      if (LL && typeof LL.openExternal === 'function') {
        LL.openExternal({ url: getCurrentLaunchUrl() }).catch(() => showToast('Could not open link'));
      } else {
        closeModal('shortcut-modal');
        safeLaunchApp(app);
      }
    };
  }
  if (profileBtn) {
    profileBtn.onclick = async () => {
      try {
        showToast('Building Home Screen icon...');
        const png = await shortcutsMod.renderIconPng(app);
        const xml = shortcutsMod.buildWebClip(app, directUrl, png);
        const LS = window.Capacitor?.Plugins?.LocalServer;
        const LL = window.Capacitor?.Plugins?.LaunchLink;
        if (LS && LL) {
          const { port } = await LS.start();
          const bytes = new TextEncoder().encode(xml);
          let bin = '';
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          await LS.clearApp({ id: '__shortcuts__' });
          await LS.writeFile({ id: '__shortcuts__', path: 'shortcut.mobileconfig', data: btoa(bin), append: false });
          await LS.finish({ id: '__shortcuts__', version: String(Date.now()) });
          await LL.openExternal({ url: 'http://127.0.0.1:' + port + '/__shortcuts__/shortcut.mobileconfig' });
          showToast('Open Settings > Profile Downloaded to finish');
        } else {
          const a = document.createElement('a');
          const blobUrl = URL.createObjectURL(new Blob([xml], { type: 'application/x-apple-aspen-config' }));
          a.href = blobUrl;
          a.download = app.name + '.mobileconfig';
          a.click();
          setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
          showToast('Profile downloaded');
        }
      } catch (e) {
        recordLog('SHORTCUT_ERR', String(e));
        showToast('Could not create Home Screen icon');
      }
    };
  }

  openModal('shortcut-modal');
}

// Inline rename: tap the app name in the Tile Style header to edit it.
function resetStyleNameEditor() {
  const btn = document.getElementById('style-app-name-btn');
  const input = document.getElementById('style-app-name-input');
  if (input) input.style.display = 'none';
  if (btn) btn.style.display = 'flex';
}

function startStyleNameEdit() {
  const app = findApp(styleTargetId);
  const btn = document.getElementById('style-app-name-btn');
  const input = document.getElementById('style-app-name-input');
  if (!app || !btn || !input) return;
  input.value = app.name;
  btn.style.display = 'none';
  input.style.display = 'block';
  input.focus();
  input.select();
}

async function finishStyleNameEdit(save) {
  const input = document.getElementById('style-app-name-input');
  if (!input || input.style.display === 'none') return; // already finished (Enter, then blur)
  resetStyleNameEditor();
  if (!save) return;
  const app = findApp(styleTargetId);
  if (!app) return;
  const newName = input.value.trim();
  if (!newName) return showToast("Name cannot be empty.");
  if (newName === app.name) return;
  const oldName = app.name;
  app.name = newName;
  refreshStyleModal();
  try { await dbSaveApp(app); } catch (err) {
    app.name = oldName;
    refreshStyleModal();
    recordLog('RENAME_ERR', `Could not rename "${oldName}": ${err}`);
    return showToast("Could not rename app.");
  }
  renderLauncher();
  recordLog('APP_RENAMED', `"${oldName}" -> "${newName}" (${app.id})`);
  showToast("App renamed!");
}

function initStyleModal() {
  const nameBtn = document.getElementById('style-app-name-btn');
  const nameInput = document.getElementById('style-app-name-input');
  if (nameBtn) nameBtn.onclick = startStyleNameEdit;
  if (nameInput) {
    nameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); finishStyleNameEdit(true); nameInput.blur(); }
      else if (e.key === 'Escape') { e.preventDefault(); finishStyleNameEdit(false); }
    });
    nameInput.addEventListener('blur', () => finishStyleNameEdit(true));
  }


  const colorInput = document.getElementById('style-custom-color');
  const hexInput = document.getElementById('style-custom-hex');
  const slider = document.getElementById('style-opacity');

  if (colorInput) colorInput.addEventListener('input', () => updateTileStyle({ mode: 'color', color: colorInput.value }));
  if (hexInput) {
    hexInput.addEventListener('input', () => {
      const hex = normalizeHex(hexInput.value);
      if (hex) updateTileStyle({ mode: 'color', color: hex });
    });
    hexInput.addEventListener('blur', refreshStyleModal);
  }
  if (slider) slider.addEventListener('input', () => updateTileStyle({ opacity: Number(slider.value) }));

  const btnReset = document.getElementById('btn-style-reset');
  if (btnReset) {
    btnReset.onclick = () => {
      const app = findApp(styleTargetId);
      if (!app) return;
      delete app.tileStyle;
      styleDirty = true;
      refreshStyleModal();
      refreshTileFace(app);
      clearTimeout(styleSaveTimer);
      styleSaveTimer = setTimeout(flushStyleSave, 300);
    };
  }

  const btnAll = document.getElementById('btn-style-all');
  if (btnAll) btnAll.onclick = applyStyleToAll;

  const btnSc = document.getElementById('btn-style-shortcut');
  if (btnSc) btnSc.onclick = () => { const id = styleTargetId; closeModal('style-modal'); if (id != null) openShortcutModal(id); };

  const btnUpdate = document.getElementById('btn-style-update');
  if (btnUpdate) btnUpdate.onclick = () => { const id = styleTargetId; closeModal('style-modal'); if (id != null) openImportModal(id); };

  const btnIcon = document.getElementById('btn-style-icon');
  if (btnIcon) btnIcon.onclick = () => { const id = styleTargetId; closeModal('style-modal'); if (id != null) openIconPickerForApp(id); };

  const btnIconExport = document.getElementById('btn-style-icon-export');
  if (btnIconExport) btnIconExport.onclick = () => { const id = styleTargetId; if (id != null) exportAppIcon(id); };
}

// =========================================================================
// FOLDERS
// =========================================================================
let openPath = []; // folder ids, outermost first

function fillGrid(grid, fid, byKey) {
  folders.visible(fid, byKey).forEach(key => {
    const folder = folders.folderOf(key);
    grid.appendChild(folder ? makeFolderTile(key, folder, byKey) : makeAppTile(byKey.get(key), true));
  });
}

// A small picture of what is inside: apps as tiny icons, sub-folders as tiny grids.
// With four or fewer things the icons are drawn bigger (2 x 2 instead of 3 x 3).
function miniMarkup(key, byKey, size) {
  const cell = `width:${size}px; height:${size}px; overflow:hidden; border-radius:${Math.round(size / 4)}px;`;
  if (folders.folderOf(key)) {
    const dot = Math.round(size * 0.3);
    return `<div data-folder-color="${key.slice(2)}" style="${cell} background:rgba(255,255,255,0.3); display:grid; grid-template-columns:${dot}px ${dot}px; gap:2px; place-content:center;">${`<i style="width:${dot}px; height:${dot}px; border-radius:1px; background:#fff;"></i>`.repeat(4)}</div>`;
  }
  const app = byKey.get(key);
  return `<div style="${cell}"><div style="${tileFaceStyle(app)} transform:scale(${size / 68}); transform-origin:0 0; box-shadow:none;">${iconMarkup(app, true)}</div></div>`;
}

function makeFolderTile(key, folder, byKey) {
  const fid = key.slice(2);
  const tile = document.createElement('div');
  tile.className = 'app-tile';
  tile.dataset.key = key;
  tile.style.cssText = 'display:flex; flex-direction:column; align-items:center; position:relative; cursor:pointer;';
  tile.onclick = () => {
    if (Date.now() < suppressClickUntil) return;
    openPath.push(fid);
    renderLauncher();
  };
  const keys = folders.visible(fid, byKey).slice(0, 9);
  const big = keys.length <= 4;
  const inside = keys.map(k => miniMarkup(k, byKey, big ? 26 : 17)).join('');
  tile.innerHTML = `
    <div class="${isEditMode ? 'jiggle' : ''}">
      <div class="tile-face folder-face${big ? ' few' : ''}">${inside}</div>
    </div>
    <span style="margin-top:8px; font-size:12px; font-weight:600; color:rgba(255,255,255,0.9); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; width:80px; text-align:center; pointer-events:none;">${escapeHtml(folder.name)}</span>`;
  tile.querySelector('.folder-face').dataset.folderColor = fid;
  tile.querySelectorAll('[data-folder-color]').forEach(n => tint(n, folders.colorOf(n.dataset.folderColor)));
  attachDrag(tile);
  return tile;
}

// Re-tint what is on screen without redrawing, so dragging the wheel stays smooth.
function paintFolderColors() {
  document.querySelectorAll('[data-folder-color]').forEach(n => tint(n, folders.colorOf(n.dataset.folderColor)));
  tint(document.getElementById('folder-panel'), folders.colorOf(openPath[openPath.length - 1]));
}

function editFolderColor() {
  const fid = openPath[openPath.length - 1];
  openColorSheet({
    color: folders.colorOf(fid),
    onChange: (c) => { folders.setColor(fid, c); paintFolderColors(); },
    onAll: (c) => { folders.setColor(null, c); paintFolderColors(); showToast(c ? 'Color applied to all folders' : 'All folders back to plain glass'); }
  });
}

function closeFolder() {
  openPath.pop();
  renderLauncher();
}

function renderFolderOverlay(byKey) {
  let overlay = document.getElementById('folder-overlay');
  // Leave folders that are gone or now empty, or when searching
  if (searchQuery.trim()) openPath = [];
  const live = new Set(byKey.keys());
  while (openPath.length && !folders.countApps('f:' + openPath[openPath.length - 1], live)) openPath.pop();
  if (!openPath.length) { if (overlay) overlay.remove(); return; }
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'folder-overlay';
    overlay.innerHTML = `
      <div id="folder-head">
        <button type="button" id="folder-back"></button>
        <input id="folder-name" maxlength="40" aria-label="Folder name" autocomplete="off">
        <button type="button" id="folder-edit"></button>
      </div>
      <div id="folder-panel"><div id="folder-grid"></div></div>
      <button type="button" id="folder-color"><i></i>Folder color</button>
      <div id="folder-hint">Drag outside the box to move out · hold an app on another to make a folder</div>`;
    document.body.appendChild(overlay);
    overlay.onclick = (e) => { if (e.target === overlay && Date.now() >= suppressClickUntil) closeFolder(); };
    overlay.querySelector('#folder-back').onclick = closeFolder;
    overlay.querySelector('#folder-color').onclick = editFolderColor;
    overlay.querySelector('#folder-edit').onclick = () => document.getElementById('edit-toggle-btn')?.click();
    overlay.querySelector('#folder-name').onchange = (e) => {
      folders.rename(openPath[openPath.length - 1], e.target.value);
      renderLauncher();
    };
  }
  const fid = openPath[openPath.length - 1];
  overlay.querySelector('#folder-back').textContent = openPath.length > 1 ? 'Back' : 'Close';
  overlay.querySelector('#folder-edit').textContent = isEditMode ? 'Done' : 'Edit';
  overlay.querySelector('#folder-name').value = folders.folderOf('f:' + fid).name;
  const grid = overlay.querySelector('#folder-grid');
  grid.innerHTML = '';
  fillGrid(grid, fid, byKey);
  tint(overlay.querySelector('#folder-panel'), folders.colorOf(fid));
}

// =========================================================================
// PRESS, HOLD AND DRAG (rearrange, make folders)
// =========================================================================
const LONG_PRESS_MS = 320;       // normal mode
const EDIT_PRESS_MS = 140;       // while icons are jiggling
const REORDER_DWELL_MS = 160;    // pause before the other icons make room
const COMBINE_DWELL_MS = 450;    // hold on the middle of an icon to make a folder
const SCROLL_CANCEL_PX = 10;
const MOUSE_DRAG_PX = 5;
let press = null;
let drag = null;
let renderPending = false;

function attachDrag(tile) {
  tile.addEventListener('contextmenu', (e) => e.preventDefault());
  tile.addEventListener('dragstart', (e) => e.preventDefault());
  tile.addEventListener('pointerdown', (e) => {
    if (drag || press) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('.edit-action-btn')) return;
    try { if (e.target.hasPointerCapture?.(e.pointerId)) e.target.releasePointerCapture(e.pointerId); } catch (_) {}
    press = { tile, pointerId: e.pointerId, pointerType: e.pointerType, startX: e.clientX, startY: e.clientY, x: e.clientX, y: e.clientY, timer: null, moved: false };
    press.timer = setTimeout(beginDrag, isEditMode ? EDIT_PRESS_MS : LONG_PRESS_MS);
  });
}

function beginDrag() {
  if (!press || drag) return;
  clearTimeout(press.timer);
  const tile = press.tile;
  if (!tile.isConnected) { press = null; return; }
  const rect = tile.getBoundingClientRect();
  const ghost = tile.cloneNode(true);
  ghost.classList.add('drag-ghost');
  ghost.removeAttribute('data-app-id');
  ghost.removeAttribute('data-key');
  ghost.style.cssText = `position:fixed; margin:0; width:${rect.width}px; height:${rect.height}px; left:${rect.left}px; top:${rect.top}px;`;
  document.body.appendChild(ghost);
  tile.classList.add('is-placeholder');
  document.body.classList.add('dragging-tile');
  drag = { overDock: false, tile, ghost, offX: press.x - rect.left, offY: press.y - rect.top, target: null, outside: false, hover: '', dwell: null, slot: null, scrollTimer: setInterval(autoScrollTick, 16) };
  try { if (navigator.vibrate) navigator.vibrate(12); } catch (_) {}
}

function setTarget(target) {
  if (drag.target === target) return;
  drag.target?.classList.remove('is-target');
  target?.classList.add('is-target');
  drag.target = target;
}

const within = (x, y, r, pad = 0) => x >= r.left + pad && x <= r.right - pad && y >= r.top + pad && y <= r.bottom - pad;
const distance = (x, y, r) => Math.hypot(x - (r.left + r.right) / 2, y - (r.top + r.bottom) / 2);

// Run `then` once the finger has rested on the same thing for `ms`.
function dwell(name, ms, then) {
  // Icons only make room once the finger pauses, so travelling across them moves nothing
  const travelling = name.startsWith('move') && Math.hypot(press.x - drag.restX, press.y - drag.restY) > 6;
  if (drag.hover === name && !travelling) return;
  clearTimeout(drag.dwell);
  drag.hover = name;
  drag.restX = press.x;
  drag.restY = press.y;
  drag.dwell = then ? setTimeout(then, ms) : null;
}

// The dragged icon takes the place of `over`; the others slide along.
function takeSlot(over) {
  const tile = drag.tile;
  if (!over.isConnected || over === tile) return;
  const all = Array.from(tile.parentElement.children).filter(t => t.dataset.key);
  const first = new Map(all.map(t => [t, t.getBoundingClientRect()]));
  if (all.indexOf(tile) < all.indexOf(over)) over.after(tile); else over.before(tile);
  all.forEach(t => {
    if (t === tile || !t.animate) return;
    const was = first.get(t), now = t.getBoundingClientRect();
    if (Math.abs(was.left - now.left) < 1 && Math.abs(was.top - now.top) < 1) return;
    t.animate([{ transform: `translate(${was.left - now.left}px, ${was.top - now.top}px)` }, { transform: 'none' }], { duration: 160, easing: 'ease-out' });
  });
}

// The icon under the finger, or the closest one when the finger is in a gap or past the last icon.
function slotUnder(x, y) {
  const tiles = Array.from(drag.tile.parentElement.children).filter(t => t.dataset.key);
  const own = drag.tile.getBoundingClientRect();
  if (within(x, y, own)) return null;
  const hit = tiles.find(t => t !== drag.tile && within(x, y, t.getBoundingClientRect()));
  if (hit) return hit;
  let best = null, bestD = distance(x, y, own);
  for (const t of tiles) {
    if (t === drag.tile) continue;
    const d = distance(x, y, t.getBoundingClientRect());
    if (d < bestD) { best = t; bestD = d; }
  }
  return best;
}

function updateDrag() {
  if (!drag || !press) return;
  const { ghost, tile } = drag;
  ghost.style.left = (press.x - drag.offX) + 'px';
  ghost.style.top = (press.y - drag.offY) + 'px';

  // Over the dock: pin it there (or rearrange the dock)
  const dock = document.getElementById('dock');
  const inDock = tile.parentElement === dock;
  drag.overDock = !!dock && !tile.closest('#folder-grid') && within(press.x, press.y, dock.getBoundingClientRect());
  dock?.classList.toggle('drop-in', drag.overDock && !inDock);
  if (drag.overDock !== inDock) {
    // Pinning, or pulling something out of the dock: nothing else should move
    drag.slot = null;
    setTarget(null);
    dwell('', 0);
    return;
  }

  const panel = tile.closest('#folder-panel');
  drag.outside = !!panel && !within(press.x, press.y, panel.getBoundingClientRect());
  panel?.classList.toggle('drop-out', drag.outside);

  const over = drag.outside ? null : slotUnder(press.x, press.y);
  drag.slot = over;
  if (!over) { setTarget(null); dwell('', 0); return; }

  // Folders only move. Apps can also be held on the middle of an icon to make or fill a folder.
  const isFolder = !!folders.folderOf(tile.dataset.key);
  if (!isFolder && within(press.x, press.y, over.querySelector('.tile-face').getBoundingClientRect(), 14)) {
    if (drag.target !== over) {
      setTarget(null);
      dwell('mid ' + over.dataset.key, COMBINE_DWELL_MS, () => { if (drag && over.isConnected) setTarget(over); });
    }
    return;
  }
  setTarget(null);
  dwell('move ' + over.dataset.key, REORDER_DWELL_MS, () => {
    if (!drag) return;
    takeSlot(over);
    drag.hover = '';
    drag.slot = null;
  });
}

function autoScrollTick() {
  if (!drag || !press || drag.outside) return;
  if (drag.overDock || drag.tile.parentElement?.id === 'dock') return;
  const scroller = drag.tile.closest('#folder-panel') || getScrollerEl();
  const r = scroller.getBoundingClientRect(), zone = 56;
  let dy = 0;
  if (press.y < r.top + zone) dy = -Math.min(14, Math.ceil((r.top + zone - press.y) / 5));
  else if (press.y > r.bottom - zone) dy = Math.min(14, Math.ceil((press.y - (r.bottom - zone)) / 5));
  if (dy) { const was = scroller.scrollTop; scroller.scrollTop += dy; if (scroller.scrollTop !== was) updateDrag(); }
}

function finishPress(e) {
  const p = press;
  press = null;
  if (p && p.timer) clearTimeout(p.timer);
  if (!drag) return;
  const { tile, ghost, scrollTimer, dwell: timer, target, outside, slot, overDock } = drag;
  const inDock = tile.parentElement?.id === 'dock';
  document.body.classList.remove('dragging-tile');
  document.getElementById('dock')?.classList.remove('drop-in');
  // Released before the icons had time to make room: move there anyway
  if (slot && !target && !outside && overDock === inDock && p && p.moved && e && e.type === 'pointerup') takeSlot(slot);
  drag = null;
  clearInterval(scrollTimer);
  clearTimeout(timer);
  ghost.remove();
  tile.classList.remove('is-placeholder');
  target?.classList.remove('is-target');
  suppressClickUntil = Date.now() + 350;

  const fid = tile.closest('#folder-grid') ? openPath[openPath.length - 1] : null;
  const cancelled = e && e.type !== 'pointerup';
  if (!cancelled && p && !p.moved) {
    // Held and released without moving: start jiggling, like iOS
    if (!isEditMode) document.getElementById('edit-toggle-btn')?.click();
  } else if (!cancelled) {
    const key = tile.dataset.key;
    if (overDock && !inDock) {
      if (!folders.pin(key, new Set(apps.map(a => folders.appKey(a.id))))) showToast('The dock is full (4). Drag one out first.');
    } else if (inDock && !overDock) {
      const under = Array.from(document.querySelectorAll('#app-grid > [data-key]')).find(t => within(p.x, p.y, t.getBoundingClientRect()));
      folders.unpin(key, under?.dataset.key);
    } else if (inDock) folders.reorder(folders.DOCK, Array.from(tile.parentElement.children).map(t => t.dataset.key).filter(Boolean));
    else if (outside && fid) { folders.moveOut(tile.dataset.key, fid); openPath.pop(); }
    else if (target) folders.combine(tile.dataset.key, target.dataset.key);
    else folders.reorder(fid, Array.from(tile.parentElement.children).map(t => t.dataset.key).filter(Boolean));
  }
  renderPending = false;
  renderLauncher();
}

function initDragListeners() {
  document.addEventListener('pointermove', (e) => {
    if (!press || e.pointerId !== press.pointerId) return;
    press.x = e.clientX; press.y = e.clientY;
    const moved = Math.hypot(press.x - press.startX, press.y - press.startY);
    if (drag) {
      if (moved > SCROLL_CANCEL_PX) press.moved = true;
      if (press.moved) updateDrag();
      return;
    }
    if (press.pointerType === 'mouse') { if (moved > MOUSE_DRAG_PX) { press.moved = true; beginDrag(); updateDrag(); } }
    else if (moved > SCROLL_CANCEL_PX) { clearTimeout(press.timer); press = null; }
  });
  document.addEventListener('pointerup', (e) => { if (press && e.pointerId === press.pointerId) finishPress(e); });
  document.addEventListener('pointercancel', (e) => { if (press && e.pointerId === press.pointerId) finishPress(e); });
  window.addEventListener('blur', () => finishPress({ type: 'blur' }));
  document.addEventListener('touchmove', (e) => { if (drag && e.cancelable) e.preventDefault(); }, { passive: false });
  // In case iOS drops the pointer event: never leave an icon floating once all fingers are up
  const lifted = (e) => { if (!e.touches.length) setTimeout(() => { if (drag) finishPress({ type: e.type === 'touchend' ? 'pointerup' : 'pointercancel' }); }, 0); };
  document.addEventListener('touchend', lifted);
  document.addEventListener('touchcancel', lifted);
}

// =========================================================================
// APP MANAGEMENT, TRASH & BACKUP
// =========================================================================
// -------------------------------------------------------------------------
// UPDATE AN EXISTING APP IN PLACE
// The import screen doubles as the "update" screen: when updateTargetId is set,
// whatever the user picks (HTML, ZIP, files, folder) replaces that app's files
// but keeps its id, so iOS home-screen shortcuts (weblauncher://launch?app=<id>),
// the custom name, icon, tile style, position, GPU mode and saved app data all stay.
// -------------------------------------------------------------------------
let updateTargetId = null;

async function installFromGithub() {
  const input = prompt('GitHub repo (owner/repo), GitHub link, or .zip link:');
  if (!input || !input.trim()) return;
  const keepTarget = updateTargetId;   // set when "Update App Files" opened the import screen
  closeModal('import-modal');
  updateTargetId = keepTarget;
  showToast('Downloading...');
  try {
    await installFromLink(input, { zip: zipMod, askChoice, ingest: ingestSources, normalize: normalizeSource, log: recordLog });
  } catch (err) {
    updateTargetId = null;
    recordLog('GITHUB_INSTALL_ERR', `${input}: ${err?.stack || err}`);
    showToast(err?.message || 'Could not install from that link.');
  }
}

function toggleDockPin() {
  const app = findApp(styleTargetId);
  if (!app) return;
  const key = folders.appKey(app.id);
  if (folders.isPinned(key)) folders.unpin(key);
  else if (!folders.pin(key, new Set(apps.map(a => folders.appKey(a.id))))) return showToast('The dock is full (4). Drag one out first.');
  renderLauncher();
  refreshStyleModal();
}

function openImportModal(updateId = null) {
  const app = updateId != null ? findApp(updateId) : null;
  updateTargetId = app ? app.id : null;
  const title = document.getElementById('import-modal-title');
  if (title) title.textContent = app ? `Update "${app.name}"` : 'Import App or Modules';
  const note = document.getElementById('import-update-note');
  if (note) {
    note.textContent = app
      ? 'Pick one or more ZIPs, folders or files. The name, icon, tile style, Home Screen shortcut and saved data stay the same.'
      : '';
    note.style.display = app ? 'block' : 'none';
  }
  const modeBox = document.getElementById('import-update-mode');
  if (modeBox) modeBox.style.display = app ? 'flex' : 'none';
  paintUpdateMode();
  openModal('import-modal');
}

function paintUpdateMode() {
  const mode = getUpdateMode();
  document.querySelectorAll('#import-update-mode [data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  const help = document.getElementById('import-update-help');
  if (help) {
    help.textContent = mode === 'merge'
      ? 'Merge: picked files overwrite files with the same path, new files are added, and every other file in the app is kept.'
      : 'Replace all: the app keeps ONLY the picked files. Everything else in it is deleted.';
  }
}

async function replaceAppFiles(id, appFiles, entryName, mode = 'replace', meta = null) {
  const app = findApp(id);
  if (!app) return showToast("App to update was not found.");
  const name = app.name;
  const previous = { files: app.files, entry: app.entry, code: app.code, timestamp: app.timestamp };

  let nextFiles = appFiles;
  let nextEntry = entryName;
  let summary = null;
  if (mode === 'merge') {
    let incoming = appFiles;
    // Updating a one-file app with a single HTML file that has a different file name: treat it as the new version of
    // that page instead of adding a second page next to the old one.
    const oldKeys = Object.keys(app.files || {});
    const newKeys = Object.keys(appFiles);
    if (oldKeys.length === 1 && newKeys.length === 1 && /\.html?$/i.test(newKeys[0]) && newKeys[0].toLowerCase() !== oldKeys[0].toLowerCase()) {
      incoming = { [oldKeys[0]]: appFiles[newKeys[0]] };
    }
    const merged = mergeFileTrees(app.files || {}, incoming);
    nextFiles = merged.files;
    const keepEntry = Object.keys(nextFiles).find((k) => k.toLowerCase() === String(app.entry || '').toLowerCase());
    nextEntry = keepEntry || pickEntryName(nextFiles);
    summary = merged;
  }

  app.files = nextFiles;
  app.entry = nextEntry;
  app.code = nextFiles[nextEntry] ? nextFiles[nextEntry].content : '';
  app.timestamp = Date.now(); // new version stamp -> iOS local server re-copies the files
  if (meta && meta.icon) { previous.icon = app.icon; app.icon = meta.icon; } // exported icon comes back with the update

  try { await dbSaveApp(app); } catch (err) {
    Object.assign(app, previous);
    recordLog('APP_UPDATE_ERR', `Could not update "${name}": ${err}`);
    return showToast(`Failed to update "${name}".`);
  }

  // Drop the service worker's cached copy so the next launch serves the new files.
  try { navigator.serviceWorker?.controller?.postMessage({ type: 'vfs-clear', id: String(app.id) }); } catch (_) {}

  await refreshApps();
  const count = Object.keys(appFiles).length;
  const doneMsg = summary
    ? `Merged into "${name}": ${summary.replaced} updated, ${summary.added} new, ${summary.kept} kept`
    : `Updated "${name}" (${count} file${count === 1 ? '' : 's'})`;
  recordLog('APP_UPDATED', `${mode === 'merge' ? 'Merged' : 'Replaced'} files for "${name}" (${app.id}): ${Object.keys(nextFiles).length} files total, entry ${nextEntry}`);
  showUndoToast(doneMsg, async () => {
    const current = findApp(id);
    if (!current) return;
    Object.assign(current, previous, { timestamp: Date.now() });
    try {
      await dbSaveApp(current);
      try { navigator.serviceWorker?.controller?.postMessage({ type: 'vfs-clear', id: String(current.id) }); } catch (_) {}
      await refreshApps();
      recordLog('APP_UPDATE_UNDO', `Restored previous files for "${name}" (${id})`);
      showToast(`Restored previous version of "${name}"`);
    } catch (err) {
      recordLog('APP_UPDATE_ERR', `Undo failed for "${name}": ${err}`);
      showToast("Could not undo the update.");
    }
  });
}

async function finalizeMultiFileApp(appFiles, fallbackName) {
  const updateId = updateTargetId;
  updateTargetId = null;

  // Icon / name / tile style that an earlier export packed alongside the files
  let meta = typeof zipMod.extractAppMeta === 'function' ? zipMod.extractAppMeta(appFiles) : null;
  // An exported single-HTML app carries it as a trailing comment instead. Check here so every import
  // route (HTML, multiple files, folder) restores it, not only the HTML picker.
  if (!meta && appFiles && typeof zipMod.splitMetaComment === 'function') {
    for (const f of Object.entries(appFiles)) {
      if (!/\.html?$/i.test(f[0]) || f[1].isBinary || typeof f[1].content !== 'string') continue;
      const split = zipMod.splitMetaComment(f[1].content);
      if (split.meta) { f[1].content = split.html; meta = split.meta; break; }
    }
  }

  const fileKeys = appFiles && typeof appFiles === 'object' ? Object.keys(appFiles) : [];
  if (fileKeys.length === 0) return showToast("No usable files found.");

  let entryName = fileKeys.find(k => k.toLowerCase() === 'index.html' || k.toLowerCase() === 'index.htm');
  if (!entryName) entryName = fileKeys.find(k => k.toLowerCase().endsWith('.html') || k.toLowerCase().endsWith('.htm')) || fileKeys[0];

  if (updateId != null) return replaceAppFiles(updateId, appFiles, entryName, getUpdateMode(), meta);

  let finalName = fallbackName || 'My App';
  if (appFiles[entryName] && !appFiles[entryName].isBinary && typeof appFiles[entryName].content === 'string') {
    const titleMatch = appFiles[entryName].content.match(/<title[^>]*>([^<]+)<\/title>/i);
    if (titleMatch && titleMatch[1].trim()) finalName = titleMatch[1].trim();
  }
  if (meta && meta.name) finalName = meta.name;

  const newApp = {
    id: Date.now(),
    name: finalName,
    gradient: GRADIENTS[Math.floor(Math.random() * GRADIENTS.length)],
    entry: entryName,
    files: appFiles,
    code: appFiles[entryName] ? appFiles[entryName].content : '',
    icon: (meta && meta.icon) || null,
    order: nextOrder(),
    timestamp: Date.now()
  };
  const defaultStyle = getDefaultTileStyle();
  if (defaultStyle) newApp.tileStyle = { ...defaultStyle };
  if (meta && meta.tileStyle) newApp.tileStyle = { ...meta.tileStyle };
  if (meta && meta.launchQuery) newApp.launchQuery = meta.launchQuery;

  try { await dbSaveApp(newApp); } catch (err) {
    recordLog('APP_SAVE_ERR', `Could not save "${finalName}": ${err}`);
    return showToast(`Failed to save "${finalName}".`);
  }

  await refreshApps();
  recordLog('APP_SAVED', `Installed: "${finalName}" (${fileKeys.length} files)`);
  showToast(`Installed "${finalName}" (${fileKeys.length} files)!`);
}

async function removeApp(event, id) {
  event.stopPropagation();
  const target = findApp(id);
  const name = target ? target.name : 'App';
  if (typeof dbMod.moveAppToTrash !== 'function') {
    if (typeof dbMod.deleteAppFromDB === 'function') {
      try { await dbMod.deleteAppFromDB(id); await refreshApps(); showToast(`Deleted "${name}"`); } catch (_) { showToast("Could not delete app."); }
    } else showToast("Delete unavailable.");
    return;
  }

  let trashId = null;
  try { trashId = await dbMod.moveAppToTrash(id); } catch (err) {
    recordLog('TRASH_ERR', `Could not move "${name}" to trash: ${err}`);
    return showToast("Could not delete app.");
  }
  await refreshApps();
  await updateTrashBadge();
  if (!trashId) return showToast("App not found.");
  recordLog('APP_TRASHED', `Moved to trash: "${name}" (${id})`);
  showUndoToast(`Deleted "${name}"`, async () => {
    if (typeof dbMod.restoreFromTrash === 'function') {
      await dbMod.restoreFromTrash(trashId);
      await refreshApps();
      await updateTrashBadge();
      recordLog('APP_RESTORED', `Undo delete: "${name}" (${id})`);
      showToast(`Restored "${name}"`);
    }
  });
}

function daysLeft(trashedAt) {
  return Math.max(0, Math.ceil(((Number(trashedAt) || 0) + getTrashRetentionMs() - Date.now()) / 86400000));
}

function timeAgo(ts) {
  const mins = Math.floor((Date.now() - (Number(ts) || 0)) / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins} min ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs} hr ago`;
  const days = Math.floor(hrs / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

async function updateTrashBadge() {
  const badge = document.getElementById('trash-count');
  if (!badge) return;
  if (typeof dbMod.loadTrashFromDB !== 'function') { badge.textContent = ''; badge.style.display = 'none'; return; }
  try {
    const list = await dbMod.loadTrashFromDB();
    const count = Array.isArray(list) ? list.length : 0;
    badge.textContent = count ? String(count) : '';
    badge.style.display = count ? 'inline-block' : 'none';
  } catch (err) {
    recordLog('TRASH_ERR', `Could not update trash badge: ${err}`);
    badge.textContent = '';
    badge.style.display = 'none';
  }
}

async function runTrashPurge() {
  if (typeof dbMod.purgeExpiredTrash !== 'function') return;
  try {
    const purged = await dbMod.purgeExpiredTrash(getTrashRetentionMs());
    if (purged > 0) {
      recordLog('TRASH_PURGED', `Auto-deleted ${purged} app(s) older than ${getTrashDays()} days from trash.`);
      await updateTrashBadge();
      const modal = document.getElementById('trash-modal');
      if (modal && modal.style.display === 'flex') await renderTrash();
    }
  } catch (err) { recordLog('TRASH_ERR', `Auto-purge failed: ${err}`); }
}

async function renderTrash() {
  const listEl = document.getElementById('trash-list');
  const emptyEl = document.getElementById('trash-empty');
  const actionsEl = document.getElementById('trash-actions');
  if (!listEl) return;
  const items = typeof dbMod.loadTrashFromDB === 'function' ? await dbMod.loadTrashFromDB() : [];
  listEl.innerHTML = '';
  if (emptyEl) emptyEl.style.display = items.length ? 'none' : 'block';
  if (actionsEl) actionsEl.style.display = items.length ? 'flex' : 'none';

  items.forEach(item => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex; align-items:center; gap:10px; padding:10px; border-radius:14px; background:rgba(255,255,255,0.07); border:1px solid rgba(255,255,255,0.08);';
    const left = document.createElement('div');
    left.style.cssText = 'flex:1; min-width:0;';
    left.innerHTML = `<div style="font-size:0.8rem; font-weight:600; color:white; white-space:nowrap; overflow:hidden; text-overflow:ellipsis;">${escapeHtml(item.name)}</div><div style="font-size:0.66rem; color:rgba(255,255,255,0.5); margin-top:2px;">Deleted ${escapeHtml(timeAgo(item.trashedAt))} · auto-deletes in ${daysLeft(item.trashedAt)} day${daysLeft(item.trashedAt) === 1 ? '' : 's'}</div>`;

    const restoreBtn = document.createElement('button');
    restoreBtn.type = 'button';
    restoreBtn.textContent = 'Restore';
    restoreBtn.style.cssText = 'padding:7px 11px; border-radius:10px; background:rgba(10,132,255,0.2); border:1px solid rgba(10,132,255,0.45); color:#0A84FF; font-size:0.7rem; font-weight:700; cursor:pointer;';
    restoreBtn.onclick = async () => {
      if (typeof dbMod.restoreFromTrash === 'function') await dbMod.restoreFromTrash(item.trashId);
      await refreshApps(); await renderTrash(); await updateTrashBadge();
      recordLog('APP_RESTORED', `Restored from trash: "${item.name}" (${item.id})`);
      showToast(`Restored "${item.name}"`);
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.textContent = 'Delete';
    delBtn.title = 'Delete forever';
    delBtn.style.cssText = 'padding:7px 11px; border-radius:10px; background:rgba(255,69,58,0.15); border:1px solid rgba(255,69,58,0.35); color:#FF453A; font-size:0.7rem; font-weight:700; cursor:pointer;';
    delBtn.onclick = async () => {
      if (!confirm(`Permanently delete "${item.name}"? This cannot be undone.`)) return;
      if (typeof dbMod.deleteFromTrash === 'function') await dbMod.deleteFromTrash(item.trashId);
      await renderTrash(); await updateTrashBadge();
      recordLog('APP_PURGED', `Permanently deleted from trash: "${item.name}" (${item.id})`);
      showToast(`Permanently deleted "${item.name}"`);
    };

    row.append(left, restoreBtn, delBtn);
    listEl.appendChild(row);
  });
}

async function openTrash() { closeModal('backup-modal'); await runTrashPurge(); await renderTrash(); openModal('trash-modal'); }

async function restoreAllFromTrash() {
  if (typeof dbMod.loadTrashFromDB !== 'function' || typeof dbMod.restoreFromTrash !== 'function') return;
  const items = await dbMod.loadTrashFromDB();
  if (!items.length) return;
  const n = await dbMod.restoreFromTrash(items.map(i => i.trashId));
  await refreshApps(); await renderTrash(); await updateTrashBadge();
  recordLog('APP_RESTORED', `Restored ${n} app(s) from trash.`);
  showToast(`Restored ${n} app${n === 1 ? '' : 's'}`);
}

async function emptyTrashNow() {
  if (typeof dbMod.loadTrashFromDB !== 'function' || typeof dbMod.emptyTrash !== 'function') return;
  const items = await dbMod.loadTrashFromDB();
  if (!items.length || !confirm(`Permanently delete all ${items.length} app(s) in the trash? This cannot be undone.`)) return;
  const n = await dbMod.emptyTrash();
  await renderTrash(); await updateTrashBadge();
  recordLog('TRASH_EMPTIED', `Emptied trash (${n} app(s)).`);
  showToast("Trash emptied.");
}

function promptRenameApp(event, id) {
  event.stopPropagation();
  const targetApp = apps.find(a => String(a.id) === String(id));
  if (!targetApp) return;
  appBeingRenamedId = targetApp.id;
  const input = document.getElementById('rename-input');
  if (input) { input.value = targetApp.name; openModal('rename-modal'); setTimeout(() => input.focus(), 150); }
}

async function saveRename() {
  const input = document.getElementById('rename-input');
  if (!input) return;
  const newName = input.value.trim();
  if (!newName) return showToast("Name cannot be empty.");
  const targetApp = apps.find(a => String(a.id) === String(appBeingRenamedId));
  if (targetApp) { targetApp.name = newName; await dbSaveApp(targetApp); await refreshApps(); showToast("App renamed!"); }
  closeModal('rename-modal');
}

// Hands a finished file to the user: iOS share sheet ("Save to Files"), then a normal download.
// Returns 'saved' | 'cancelled' | 'failed'.
async function deliverBlob(blob, filename, mime) {
  const nat = await nativeSaveFile(blob, filename, mime);
  if (nat) return nat;
  if (navigator.share && navigator.canShare) {
    try {
      const file = new File([blob], filename, { type: mime });
      if (navigator.canShare({ files: [file] })) { await navigator.share({ files: [file] }); return 'saved'; }
    } catch (err) { if (err && err.name === 'AbortError') return 'cancelled'; }
  }
  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    return 'saved';
  } catch (err) { recordLog('EXPORT_ERR', `Download failed: ${err}`); return 'failed'; }
}

async function exportSingleApp(event, id) {
  event.stopPropagation();
  const targetApp = apps.find(a => String(a.id) === String(id));
  if (!targetApp) return showToast("Could not find app to export.");
  const base = typeof zipMod.safeFileBase === 'function' ? zipMod.safeFileBase(targetApp.name) : (targetApp.name.toLowerCase().replace(/[^a-z0-9_-]/gi, '_') || 'app');

  // Multi-file apps (ZIP / folder / ES modules / WASM) can't be flattened into one HTML file:
  // export every file, with its original paths, as a ZIP that re-imports as the same app.
  if (typeof zipMod.isMultiFileApp === 'function' && zipMod.isMultiFileApp(targetApp)) {
    if (typeof zipMod.buildAppZip !== 'function') return showToast("ZIP module unavailable.");
    showToast(`Packing "${targetApp.name}"...`);
    let blob;
    try { blob = await zipMod.buildAppZip(targetApp); } catch (err) {
      recordLog('EXPORT_ERR', `Could not zip "${targetApp.name}": ${err?.stack || err}`);
      return showToast("Failed to build ZIP.");
    }
    const zipName = `${base}.zip`;
    recordLog('APP_EXPORT_ZIP', `${targetApp.name}: ${Object.keys(targetApp.files).length} files, ${(blob.size / 1048576).toFixed(1)} MB`);
    const res = await deliverBlob(blob, zipName, 'application/zip');
    if (res === 'saved') showToast(`Saved "${zipName}"!`);
    else if (res === 'failed') showToast("Failed to export ZIP.");
    return;
  }

  const codeToExport = typeof runtimeMod.getExportableCode === 'function'
    ? runtimeMod.getExportableCode(targetApp)
    : (targetApp.code || (targetApp.files && targetApp.files[targetApp.entry || 'index.html']?.content) || '');
  const safeFilename = `${base}.html`;
  const withMeta = typeof zipMod.appendMetaComment === 'function' ? zipMod.appendMetaComment(codeToExport, targetApp) : codeToExport;
  const res = await deliverBlob(new Blob([withMeta], { type: 'text/html;charset=utf-8' }), safeFilename, 'text/html');
  if (res === 'saved') showToast(`Saved "${safeFilename}"!`);
  else if (res === 'failed') showToast("Failed to export app.");
}

// Backup formats:
//   v3 (.json)  - one JSON file: apps (with all files inline), preferences, appData. Used when every app is a single HTML file.
//   v4 (.zip)   - used as soon as any app has multiple files (ZIP / folder / ES modules / WASM), because those cannot
//                 survive being flattened into JSON-or-HTML reliably and are easier to inspect as real files:
//                   weblauncher-backup.json   manifest: app metadata (name, icon, tile style, order...), preferences, appData
//                   apps/01-name.zip          one ZIP per multi-file app, with its original file tree
//                   apps/02-name.html         single-file apps
//   Restore accepts both.
const BACKUP_VERSION = 3;
const BACKUP_ZIP_VERSION = 4;
const BACKUP_MANIFEST = 'weblauncher-backup.json';

async function buildBackupZip(payloadBase) {
  const enc = new TextEncoder();
  const entries = [];
  const manifestApps = [];
  const used = new Set();
  let n = 0;
  for (const app of apps) {
    n++;
    const base = `${String(n).padStart(2, '0')}-${zipMod.safeFileBase(app.name)}`;
    const meta = { ...app };
    delete meta.files; delete meta.code;
    if (zipMod.isMultiFileApp(app)) {
      const blob = await zipMod.buildAppZip(app, { withMeta: false });
      meta.package = `apps/${base}.zip`;
      entries.push({ name: meta.package, data: new Uint8Array(await blob.arrayBuffer()) });
    } else {
      const entryKey = app.entry || 'index.html';
      const only = app.files ? Object.values(app.files)[0] : null;
      const html = app.code || (app.files && app.files[entryKey]?.content) || (only && only.content) || '';
      meta.package = `apps/${base}.html`;
      entries.push({ name: meta.package, data: enc.encode(html) });
    }
    if (used.has(meta.package)) meta.package = meta.package.replace(/(\.\w+)$/, `-${n}$1`);
    used.add(meta.package);
    manifestApps.push(meta);
  }
  const manifest = { ...payloadBase, version: BACKUP_ZIP_VERSION, format: 'zip', apps: manifestApps };
  entries.unshift({ name: BACKUP_MANIFEST, data: enc.encode(JSON.stringify(manifest)) });
  return zipMod.buildZip(entries);
}

function backedUp() {
  home.markBackup();
  home.renderBackupNudge(false);
}

async function exportAllApps() {
  if (!apps || apps.length === 0) return showToast("No apps to export!");
  showToast("Preparing backup...");

  let appData = null;
  if (typeof appDataMod.snapshotAppData === 'function') {
    try {
      appData = await appDataMod.snapshotAppData();
      (appData.warnings || []).forEach(w => recordLog('BACKUP_WARN', w));
    } catch (err) {
      recordLog('BACKUP_ERR', `Could not collect app data: ${err?.stack || err}`);
      showToast("Couldn't include app data — exporting apps only");
    }
  }

  const payloadBase = {
    source: "WebLauncher",
    exportedAt: new Date().toISOString(),
    totalApps: apps.length,
    preferences: { defaultTileStyle: getDefaultTileStyle(), folders: folders.exportLayout() },
    appData
  };
  const day = new Date().toISOString().split('T')[0];
  const stats = `${apps.length} apps, ${appData ? Object.keys(appData.localStorage || {}).length : 0} saved settings, ${appData ? (appData.indexedDB || []).length : 0} app databases`;

  // Any multi-file app -> ZIP backup with one ZIP per app inside
  const wantsZip = typeof zipMod.isMultiFileApp === 'function' && typeof zipMod.buildZip === 'function' &&
    typeof zipMod.buildAppZip === 'function' && apps.some(a => zipMod.isMultiFileApp(a));
  if (wantsZip) {
    let blob;
    try { blob = await buildBackupZip(payloadBase); } catch (err) {
      recordLog('BACKUP_ERR', `Could not build ZIP backup: ${err?.stack || err}`);
      return showToast("Failed to build backup ZIP.");
    }
    const zipName = `weblauncher-backup-${day}.zip`;
    recordLog('BACKUP_EXPORT', `ZIP: ${stats}, ${apps.filter(a => zipMod.isMultiFileApp(a)).length} app ZIP(s), ${(blob.size / 1048576).toFixed(1)} MB`);
    const res = await deliverBlob(blob, zipName, 'application/zip');
    if (res === 'saved') { backedUp(); closeModal('backup-modal'); showToast(`Saved "${zipName}"`); }
    else if (res === 'failed') showToast("Failed to save backup.");
    return;
  }

  const payload = {
    ...payloadBase,
    version: BACKUP_VERSION,
    apps: apps.map(a => ({ ...a })) // name, icon, tileStyle, order, launchQuery, files... everything stored
  };

  let jsonStr;
  try { jsonStr = JSON.stringify(payload); } catch (err) {
    recordLog('BACKUP_ERR', `Could not serialise backup: ${err}`);
    return showToast("Failed to build backup.");
  }
  const filename = `weblauncher-backup-${day}.json`;
  recordLog('BACKUP_EXPORT', `${stats}, ${(jsonStr.length / 1048576).toFixed(1)} MB`);

  const res = await deliverBlob(new Blob([jsonStr], { type: 'application/json' }), filename, 'application/json');
  if (res === 'cancelled') return;
  if (res === 'saved') { backedUp(); closeModal('backup-modal'); return showToast(`Saved "${filename}"`); }

  // Clipboard as last resort
  navigator.clipboard.writeText(jsonStr).then(() => showToast("Backup JSON copied to clipboard!")).catch(() => showToast("Failed to export backup."));
}

// Reads a backup file (.json v1-v3 or .zip v4) into { importedApps, appData, prefs }.
async function readBackupFile(file) {
  const buf = await file.arrayBuffer();
  const head = new Uint8Array(buf, 0, Math.min(4, buf.byteLength));
  const isZip = head[0] === 0x50 && head[1] === 0x4B; // "PK"

  if (!isZip) {
    let parsed;
    try { parsed = JSON.parse(new TextDecoder().decode(buf)); } catch (_) { throw new Error("Invalid backup JSON file."); }
    return {
      importedApps: Array.isArray(parsed) ? parsed : (parsed && parsed.apps) || [],
      appData: !Array.isArray(parsed) && parsed ? parsed.appData : null,
      prefs: !Array.isArray(parsed) && parsed ? parsed.preferences : null
    };
  }

  if (typeof zipMod.readZipEntries !== 'function') throw new Error("ZIP module unavailable.");
  const raw = await zipMod.readZipEntries(buf);
  if (!raw[BACKUP_MANIFEST]) throw new Error("This ZIP is not a WebLauncher backup (no " + BACKUP_MANIFEST + ").");
  let manifest;
  try { manifest = JSON.parse(new TextDecoder().decode(raw[BACKUP_MANIFEST])); } catch (_) { throw new Error("Backup manifest is corrupt."); }

  const importedApps = [];
  for (const meta of manifest.apps || []) {
    const pkg = meta && meta.package && raw[meta.package];
    if (!pkg) { recordLog('RESTORE_ERR', `Backup is missing "${meta && meta.package}" for "${meta && meta.name}"`); continue; }
    const item = { ...meta };
    delete item.package;
    if (/\.zip$/i.test(meta.package)) {
      const bytes = pkg;
      item.files = await zipMod.parseZipBuffer(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
      if (typeof zipMod.extractAppMeta === 'function') zipMod.extractAppMeta(item.files);
      if (!item.entry || !item.files[item.entry]) {
        const keys = Object.keys(item.files);
        item.entry = keys.find(k => /^index\.html?$/i.test(k)) || keys.find(k => /\.html?$/i.test(k)) || keys[0];
      }
      item.code = item.files[item.entry] ? item.files[item.entry].content : '';
    } else {
      const html = new TextDecoder().decode(pkg);
      item.entry = item.entry || 'index.html';
      item.code = html;
      item.files = { [item.entry]: { content: html, isBinary: false, type: 'text/html' } };
    }
    importedApps.push(item);
  }
  return { importedApps, appData: manifest.appData || null, prefs: manifest.preferences || null };
}

function backupHasAppData(d) {
  return !!(d && typeof d === 'object' &&
    (Object.keys(d.localStorage || {}).length || (Array.isArray(d.indexedDB) && d.indexedDB.length) || d.cookies));
}

async function handleBackupSelected(event) {
  const file = event.target.files && event.target.files[0];
  if (!file) return;

  let importedApps, appData, prefs;
  try { ({ importedApps, appData, prefs } = await readBackupFile(file)); } catch (err) {
    recordLog('RESTORE_ERR', `Could not read backup: ${err?.stack || err}`);
    return showToast(err && err.message ? err.message : "Invalid backup file.");
  }
  if (!Array.isArray(importedApps) || (importedApps.length === 0 && !backupHasAppData(appData))) {
    return showToast("No valid apps found in backup file.");
  }

  let restoreData = false;
  if (backupHasAppData(appData)) {
    restoreData = confirm("This backup also contains the data and settings saved inside your apps.\n\nRestore it too? (Saved data for those apps on this device will be replaced.)");
  }

  showToast("Restoring backup...");
  let restoredCount = 0;
  for (const item of importedApps) {
    if (!item || !item.name || !(item.files || item.code)) continue;
    const entry = item.entry || 'index.html';
    // Keep every stored field (custom name, icon, tileStyle, order, launchQuery, useServer, ...)
    const restored = {
      ...item,
      id: item.id || Date.now() + Math.floor(Math.random() * 1000),
      gradient: item.gradient || GRADIENTS[Math.floor(Math.random() * GRADIENTS.length)],
      entry,
      files: item.files || { 'index.html': { content: item.code, isBinary: false, type: 'text/html' } },
      code: item.code || (item.files && item.files[entry]?.content) || '',
      icon: item.icon || null,
      order: Number.isFinite(item.order) ? item.order : undefined,
      timestamp: item.timestamp || Date.now()
    };
    if (!restored.tileStyle) delete restored.tileStyle;
    try { await dbSaveApp(restored); restoredCount++; }
    catch (err) { recordLog('RESTORE_ERR', `Could not restore "${item.name}": ${err}`); }
  }

  if (prefs && typeof prefs === 'object' && 'defaultTileStyle' in prefs) setDefaultTileStyle(prefs.defaultTileStyle);
  if (prefs && prefs.folders) folders.importLayout(prefs.folders);

  let dataMsg = '';
  if (restoreData) {
    if (typeof appDataMod.restoreAppData === 'function') {
      try {
        const r = await appDataMod.restoreAppData(appData);
        r.errors.forEach(e => recordLog('RESTORE_DATA_ERR', e));
        recordLog('RESTORE_DATA', `${r.localKeys} saved settings, ${r.databases} databases (${r.records} records)`);
        dataMsg = r.errors.length ? ' + app data (some items failed, see Debug Log)' : ' + app data';
      } catch (err) {
        recordLog('RESTORE_DATA_ERR', String(err?.stack || err));
        dataMsg = ' (app data failed, see Debug Log)';
      }
    } else dataMsg = ' (app data module unavailable)';
    // Settings written by the restore (e.g. default tile style) must be re-read
    defaultTileStyleCache = undefined;
  }

  await refreshApps();
  closeModal('backup-modal');
  showToast(`Restored ${restoredCount} app${restoredCount === 1 ? '' : 's'}${dataMsg}!`);
}

// =========================================================================
// UI BINDINGS & BOOTSTRAP
// =========================================================================
function bindUIEvents() {
  const byId = (id) => document.getElementById(id);

  if (byId('btn-download-logs')) byId('btn-download-logs').onclick = downloadAppLogs;
  if (byId('btn-open-backup')) byId('btn-open-backup').onclick = () => openModal('backup-modal');
  if (byId('btn-open-import')) byId('btn-open-import').onclick = () => openImportModal();
  if (byId('empty-import-btn')) byId('empty-import-btn').onclick = () => openImportModal();
  if (byId('empty-restore-btn')) byId('empty-restore-btn').onclick = () => triggerPicker('backup-picker');

  const editBtn = byId('edit-toggle-btn');
  if (editBtn) {
    editBtn.onclick = () => {
      isEditMode = !isEditMode;
      editBtn.innerText = isEditMode ? 'Done' : 'Edit';
      editBtn.style.background = isEditMode ? '#0A84FF' : 'rgba(255,255,255,0.1)';
      const hint = byId('footer-hint');
      if (hint) hint.innerText = isEditMode ? 'Drag to move · Tap an app to edit' : 'Tap an app to launch full-screen';
      renderLauncher();
    };
  }

  document.querySelectorAll('.btn-close-modal').forEach(btn => { btn.onclick = () => closeModal(btn.getAttribute('data-target')); });
  document.querySelectorAll('[data-picker]').forEach(btn => { btn.onclick = () => triggerPicker(btn.getAttribute('data-picker')); });
  document.querySelectorAll('#import-update-mode [data-mode]').forEach(btn => { btn.onclick = () => { setUpdateMode(btn.dataset.mode); paintUpdateMode(); }; });

  if (byId('btn-save-rename')) byId('btn-save-rename').onclick = saveRename;
  if (byId('btn-save-crash-log')) byId('btn-save-crash-log').onclick = downloadAppLogs;
  if (byId('btn-export-all')) byId('btn-export-all').onclick = exportAllApps;
  if (byId('btn-storage')) byId('btn-storage').onclick = () => {
    closeModal('backup-modal');
    openStorage({
      getApps: () => apps,
      loadTrash: () => typeof dbMod.loadTrashRecords === 'function' ? dbMod.loadTrashRecords() : [],
      emptyTrash: async () => { await dbMod.emptyTrash(); await updateTrashBadge(); },
      trashApp: async (id) => { await dbMod.moveAppToTrash(id); await refreshApps(); await updateTrashBadge(); },
      log: recordLog,
      toast: showToast
    }).catch((err) => { recordLog('STORAGE_ERR', String(err?.stack || err)); showToast('Could not open Storage.'); });
  };
  multiView.init({
    getApps: () => apps,
    currentApp: () => runtimeMod.getCurrentRunningApp?.() || null,
    exitSingle: () => { safeCollapseFloatingMenu(); closeModal('backup-modal'); if (document.getElementById('runtime-modal')?.style.display === 'flex') document.getElementById('btn-runtime-exit')?.click(); },
    load: (app, frame) => runtimeMod.loadIntoFrame(app, frame, showToast),
    release: (frame) => runtimeMod.releaseFrame?.(frame),
    toast: showToast,
    log: recordLog
  });
  if (byId('btn-github-install')) byId('btn-github-install').onclick = installFromGithub;
  if (byId('btn-style-dock')) byId('btn-style-dock').onclick = toggleDockPin;
  if (byId('btn-restore-backup')) byId('btn-restore-backup').onclick = () => triggerPicker('backup-picker');
  if (byId('btn-open-trash')) byId('btn-open-trash').onclick = openTrash;
  if (byId('btn-trash-restore-all')) byId('btn-trash-restore-all').onclick = restoreAllFromTrash;
  if (byId('btn-trash-empty')) byId('btn-trash-empty').onclick = emptyTrashNow;

  if (byId('btn-wipe-all')) {
    byId('btn-wipe-all').onclick = async () => {
      if (typeof dbMod.moveAllAppsToTrash !== 'function') return showToast("Trash module unavailable.");
      if (!confirm(`Delete ALL apps? They move to Trash and can be restored for ${getTrashDays()} days.`)) return;
      let trashIds = [];
      try { trashIds = await dbMod.moveAllAppsToTrash(); } catch (err) {
        recordLog('TRASH_ERR', `Could not move all apps to trash: ${err}`);
        return showToast("Could not delete apps.");
      }
      await refreshApps(); await updateTrashBadge(); closeModal('backup-modal');
      recordLog('APP_TRASHED', `Moved ${trashIds.length} app(s) to trash (Delete All).`);
      showUndoToast(`Deleted ${trashIds.length} app${trashIds.length === 1 ? '' : 's'}`, async () => {
        if (typeof dbMod.restoreFromTrash === 'function') {
          await dbMod.restoreFromTrash(trashIds);
          await refreshApps(); await updateTrashBadge();
          showToast("All apps restored.");
        }
      });
    };
  }

  if (byId('btn-runtime-exit')) {
    byId('btn-runtime-exit').onclick = () => {
      const nativeTTS = getNativeTTS();
      if (nativeTTS) nativeTTS.stop().catch(() => {});
      if (typeof runtimeMod.exitApp === 'function') runtimeMod.exitApp();
      else {
        if (byId('runtime-iframe')) byId('runtime-iframe').src = 'about:blank';
        if (byId('runtime-modal')) byId('runtime-modal').style.display = 'none';
      }
    };
  }
  if (byId('btn-runtime-logs')) byId('btn-runtime-logs').onclick = downloadAppLogs;
  if (byId('btn-runtime-reload')) byId('btn-runtime-reload').onclick = () => { if (typeof runtimeMod.reloadApp === 'function') runtimeMod.reloadApp(showToast); };
  if (byId('btn-runtime-mode')) byId('btn-runtime-mode').onclick = () => { if (typeof runtimeMod.cycleLaunchMode === 'function') runtimeMod.cycleLaunchMode(showToast); };
  if (byId('btn-runtime-collapse')) byId('btn-runtime-collapse').onclick = safeCollapseFloatingMenu;

  if (byId('icon-picker')) byId('icon-picker').onchange = handleIconPicked;
  if (byId('backup-picker')) byId('backup-picker').onchange = handleBackupSelected;

  if (byId('folder-picker')) {
    byId('folder-picker').onchange = async (e) => {
      const list = Array.from(e.target.files || []);
      if (!list.length) return;
      try {
        const files = {};
        const appName = (list[0].webkitRelativePath || '').split('/')[0] || 'My App';
        for (const file of list) {
          const relPath = file.webkitRelativePath || '';
          if (file.name === '.DS_Store' || relPath.includes('__MACOSX/')) continue;
          let rel = relPath || file.name;
          if (rel.startsWith(appName + '/')) rel = rel.substring(appName.length + 1);
          files[rel] = await readSingleOrMultiFile(file);
        }
        await ingestSources([{ name: appName, files }]);
      } catch (err) { updateTargetId = null; recordLog('FOLDER_ERR', `Folder import failed: ${err}`); showToast("Error importing folder."); }
    };
  }

  if (byId('multifile-picker')) {
    byId('multifile-picker').onchange = async (e) => {
      const list = Array.from(e.target.files || []);
      if (!list.length) return;
      try {
        const isZip = (f) => f.name.toLowerCase().endsWith('.zip') || (f.type || '').includes('zip');
        const zips = list.filter(isZip).sort(byLastModified);   // oldest first, so the newest ZIP wins on conflicts
        const loose = list.filter((f) => !isZip(f));
        const sources = [];
        for (const z of zips) sources.push(await readZipSource(z));
        if (loose.length) {
          const files = {};
          for (const f of loose) { if (f.name !== '.DS_Store') files[f.name] = await readSingleOrMultiFile(f); }
          sources.push({ name: 'Robot App', files });   // loose files are layered on top of any ZIPs
        }
        await ingestSources(sources, 'Robot App');
      } catch (err) { updateTargetId = null; recordLog('MULTIFILE_ERR', `Multi-file import failed: ${err}`); showToast("Error importing selected files."); }
    };
  }

  if (byId('zip-picker')) {
    byId('zip-picker').onchange = async (e) => {
      const list = Array.from(e.target.files || []).sort(byLastModified);   // oldest first, so the newest ZIP wins on conflicts
      if (!list.length) return;
      showToast(list.length === 1 ? "Unpacking ZIP modules..." : `Unpacking ${list.length} ZIPs...`);
      try {
        const sources = [];
        for (const f of list) sources.push(await readZipSource(f));
        await ingestSources(sources);
      } catch (err) { updateTargetId = null; recordLog('ZIP_ERR', `Extraction failed: ${err?.message || err}`); showToast("Error reading ZIP file."); }
    };
  }

  if (byId('single-picker')) {
    byId('single-picker').onchange = async (e) => {
      const file = e.target.files && e.target.files[0];
      if (!file) return;
      try {
        const content = await readSingleOrMultiFile(file);
        let packedMeta = null;
        if (typeof zipMod.splitMetaComment === 'function' && typeof content.content === 'string') {
          const split = zipMod.splitMetaComment(content.content);
          if (split.meta) { content.content = split.html; packedMeta = split.meta; }
        }
        let appName = file.name.replace(/\.[^/.]+$/, "");
        if (content && typeof content.content === 'string') {
          const titleMatch = content.content.match(/<title[^>]*>([^<]+)<\/title>/i);
          if (titleMatch && titleMatch[1].trim()) appName = titleMatch[1].trim();
        }
        const single = { 'index.html': content };
        if (packedMeta) single[zipMod.APP_META_FILE] = { content: JSON.stringify(packedMeta), isBinary: false, type: 'application/json' };
        await finalizeMultiFileApp(single, appName);
      } catch (err) { recordLog('SINGLE_ERR', `File import failed: ${err}`); showToast("Error reading HTML file."); }
    };
  }
}

let booted = false;
async function boot() {
  if (booted) return;
  booted = true;

  try { initSearch(); } catch (err) { recordLog('SEARCH_INIT_ERR', String(err)); }
  try { initStyleModal(); } catch (err) { recordLog('STYLE_INIT_ERR', String(err)); }
  try { initDragListeners(); } catch (err) { recordLog('DRAG_INIT_ERR', String(err)); }
  bindUIEvents();
  renderLauncher();

  // Load logger first so any subsequent module errors are persisted in Debug Log
  loggerMod = await safeImport('./modules/logger.js');
  if (typeof loggerMod.initLogger === 'function') {
    try { loggerMod.initLogger(); } catch (err) { recordLog('LOGGER_INIT_ERR', String(err)); }
  }
  if (typeof loggerMod.recordLog === 'function' && fallbackLogs.length) {
    fallbackLogs.forEach(line => { try { loggerMod.recordLog('EARLY_LOG', line); } catch (_) {} });
  }

  [dbMod, zipMod, runtimeMod, shortcutsMod, floatingMenuMod, appDataMod, appControlsMod] = await Promise.all([
    safeImport('./modules/db.js'),
    safeImport('./modules/zip.js'),
    safeImport('./modules/runtime.js'),
    safeImport('./modules/shortcuts.js'),
    safeImport('./modules/floatingMenu.js'),
    safeImport('./modules/appData.js'),
    safeImport('./modules/appControls.js')
  ]);

  if (typeof runtimeMod.registerVirtualServer === 'function') {
    try { runtimeMod.registerVirtualServer(); } catch (err) { recordLog('VSERVER_ERR', String(err)); }
  }
  if (typeof floatingMenuMod.setupFloatingMenu === 'function') {
    try { floatingMenuMod.setupFloatingMenu(); } catch (err) { recordLog('MENU_INIT_ERR', String(err)); }
  }
  if (typeof appControlsMod.setupAppControls === 'function') {
    try {
      appControlsMod.setupAppControls({
        getCurrentApp: () => (typeof runtimeMod.getCurrentRunningApp === 'function' ? runtimeMod.getCurrentRunningApp() : null),
        showToast
      });
    } catch (err) { recordLog('MENU_INIT_ERR', `Day/Night & keyboard controls: ${err}`); }
  }

  syncNativePlugins();

  if (typeof dbMod.initDatabase === 'function') {
    try { await dbMod.initDatabase(); } catch (err) {
      recordLog('DB_INIT_ERR', `Database initialization failed: ${err}`);
      showToast('Database error. Check logs.');
    }
  }

  await runTrashPurge();
  await refreshApps();
  await updateTrashBadge();

  setInterval(runTrashPurge, 60 * 60 * 1000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') runTrashPurge();
  });

  if (typeof shortcutsMod.listenForShortcuts === 'function') {
    try {
      shortcutsMod.listenForShortcuts((id, params) => {
        const a = findApp(id);
        if (!a) { showToast('Shortcut app not found'); return; }
        const hasParams = params && Object.keys(params).length > 0;
        const running = typeof runtimeMod.getCurrentRunningApp === 'function' ? runtimeMod.getCurrentRunningApp() : null;
        if (hasParams && running && String(running.id) === String(a.id)) {
          // already open: just tell it where to go (e.g. which folder)
          if (typeof runtimeMod.deliverLaunchParams === 'function') runtimeMod.deliverLaunchParams(params);
          return;
        }
        if (hasParams && typeof runtimeMod.setPendingLaunch === 'function') runtimeMod.setPendingLaunch(a.id, params);
        safeLaunchApp(a);
      });
    } catch (err) { recordLog('SHORTCUT_ERR', `Shortcut listener failed: ${err}`); }
  }

  // Android hardware/gesture Back: close the running app or the open dialog first, then minimise
  try {
    const AppPlugin = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App;
    if (isAndroidApp() && AppPlugin && typeof AppPlugin.addListener === 'function') {
      AppPlugin.addListener('backButton', () => {
        const rt = document.getElementById('runtime-modal');
        if (rt && rt.style.display !== 'none' && rt.style.display !== '') {
          if (typeof runtimeMod.exitApp === 'function') runtimeMod.exitApp();
          return;
        }
        const open = Array.from(document.querySelectorAll('[id$="-modal"]')).filter(m => m.id !== 'runtime-modal' && m.style.display && m.style.display !== 'none');
        if (open.length) { closeModal(open[open.length - 1].id); return; }
        if (isEditMode) { const b = document.getElementById('edit-toggle-btn'); if (b) b.click(); return; }
        if (typeof AppPlugin.minimizeApp === 'function') AppPlugin.minimizeApp(); else if (typeof AppPlugin.exitApp === 'function') AppPlugin.exitApp();
      });
    }
  } catch (err) { recordLog('BACKBTN_ERR', String(err)); }

  recordLog('BUILD', `WebLauncher ${LAUNCHER_BUILD}`);
  recordLog('SMB_STATUS', window.Smb ? 'Native SMB plugin detected and ready.' : 'Native SMB plugin not available (in-browser or not compiled into host).');
}

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', boot);
} else {
  setTimeout(boot, 0);
}
