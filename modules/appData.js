// =========================================================================
// APP DATA SNAPSHOT: saved data & preferences written by the apps themselves
// -------------------------------------------------------------------------
// Imported apps run on the launcher's own origin (srcdoc iframe or the
// /__vfs__/ service-worker server), so whatever they save with localStorage
// or IndexedDB lives in the launcher's storage. This module copies that
// storage into a JSON-safe object for the "Export All" backup, and writes it
// back on restore.
//
// Not covered: apps served by the iOS native loopback server
// (http://127.0.0.1:47615) run on a separate origin the launcher
// cannot read.
// =========================================================================

// Launcher-internal storage that must never be exported/overwritten.
const SKIP_DATABASES = new Set(['LauncherDB']);
const SKIP_LOCAL_KEYS = new Set(['weblauncher_debug_log_v2', 'weblauncher_folders_v1',
  'weblauncher_recents_v1', 'weblauncher_last_backup_v1', 'weblauncher_backup_snooze_v1', 'weblauncher_first_seen_v1', 'weblauncher_latest_build_v1', 'weblauncher_multiview_v1']);

// ---------- tagged JSON encoding for structured-clone values ----------
function bytesToB64(bytes) {
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) s += String.fromCharCode.apply(null, bytes.subarray(i, i + CH));
  return btoa(s);
}

function b64ToBytes(b64) {
  const bin = atob(b64 || '');
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const VIEW_TYPES = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array',
  'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array', 'DataView'];

async function enc(v) {
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : { $t: 'num', v: String(v) };
  if (v === undefined) return { $t: 'undef' };
  if (typeof v === 'bigint') return { $t: 'bigint', v: v.toString() };
  if (typeof v !== 'object') return null; // functions/symbols cannot be stored in IDB anyway
  if (v instanceof Date) return { $t: 'date', v: v.getTime() };
  if (v instanceof RegExp) return { $t: 're', s: v.source, f: v.flags };
  if (v instanceof ArrayBuffer) return { $t: 'ab', v: bytesToB64(new Uint8Array(v)) };
  if (ArrayBuffer.isView(v)) {
    return { $t: 'view', c: v.constructor.name, v: bytesToB64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
  }
  if (typeof Blob !== 'undefined' && v instanceof Blob) {
    const out = { $t: 'blob', type: v.type, v: bytesToB64(new Uint8Array(await v.arrayBuffer())) };
    if (typeof File !== 'undefined' && v instanceof File) { out.$t = 'file'; out.name = v.name; out.lm = v.lastModified; }
    return out;
  }
  if (v instanceof Map) {
    const entries = [];
    for (const [k, val] of v) entries.push([await enc(k), await enc(val)]);
    return { $t: 'map', v: entries };
  }
  if (v instanceof Set) {
    const items = [];
    for (const val of v) items.push(await enc(val));
    return { $t: 'set', v: items };
  }
  if (Array.isArray(v)) {
    const arr = [];
    for (const item of v) arr.push(await enc(item));
    return arr;
  }
  const o = {};
  for (const k of Object.keys(v)) o[k] = await enc(v[k]);
  // A plain object that happens to have its own "$t" key is wrapped so it is not mistaken for a tag.
  return Object.prototype.hasOwnProperty.call(v, '$t') ? { $t: 'obj', v: o } : o;
}

function dec(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(dec);
  if (typeof v.$t === 'string') {
    switch (v.$t) {
      case 'num': return Number(v.v);
      case 'undef': return undefined;
      case 'bigint': return typeof BigInt === 'function' ? BigInt(v.v) : Number(v.v);
      case 'date': return new Date(v.v);
      case 're': return new RegExp(v.s, v.f);
      case 'ab': return b64ToBytes(v.v).buffer;
      case 'view': {
        const buf = b64ToBytes(v.v).buffer;
        const C = VIEW_TYPES.includes(v.c) ? globalThis[v.c] : null;
        if (!C) return new Uint8Array(buf);
        if (v.c === 'DataView') return new DataView(buf);
        return new C(buf);
      }
      case 'blob': return new Blob([b64ToBytes(v.v)], { type: v.type || '' });
      case 'file':
        try { return new File([b64ToBytes(v.v)], v.name || 'file', { type: v.type || '', lastModified: v.lm }); }
        catch (e) { return new Blob([b64ToBytes(v.v)], { type: v.type || '' }); }
      case 'map': return new Map((v.v || []).map(([k, val]) => [dec(k), dec(val)]));
      case 'set': return new Set((v.v || []).map(dec));
      case 'obj': {
        const o = {};
        for (const k of Object.keys(v.v || {})) o[k] = dec(v.v[k]);
        return o;
      }
    }
  }
  const o = {};
  for (const k of Object.keys(v)) o[k] = dec(v[k]);
  return o;
}

// ---------- IndexedDB helpers ----------
function idbReq(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openExisting(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('blocked'));
  });
}

async function dumpDatabase(name) {
  const db = await openExisting(name);
  try {
    const storeNames = Array.from(db.objectStoreNames);
    const raw = [];
    if (storeNames.length) {
      // Read everything synchronously inside one transaction; encode afterwards
      // (async Blob reads would otherwise let the transaction auto-commit).
      const tx = db.transaction(storeNames, 'readonly');
      for (const sn of storeNames) {
        const store = tx.objectStore(sn);
        const indexes = Array.from(store.indexNames).map(iname => {
          const ix = store.index(iname);
          return { name: ix.name, keyPath: ix.keyPath, unique: ix.unique, multiEntry: ix.multiEntry };
        });
        raw.push({
          name: sn,
          keyPath: store.keyPath,
          autoIncrement: store.autoIncrement,
          indexes,
          keys: idbReq(store.getAllKeys()),
          values: idbReq(store.getAll())
        });
      }
    }
    const stores = [];
    for (const s of raw) {
      const [keys, values] = await Promise.all([s.keys, s.values]);
      const records = [];
      for (let i = 0; i < values.length; i++) records.push([await enc(keys[i]), await enc(values[i])]);
      stores.push({ name: s.name, keyPath: s.keyPath, autoIncrement: s.autoIncrement, indexes: s.indexes, records });
    }
    return { name, version: db.version, stores };
  } finally {
    db.close();
  }
}

function deleteDatabase(name) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    const req = indexedDB.deleteDatabase(name);
    req.onsuccess = finish;
    req.onerror = finish;
    // If something still holds the DB open, the delete waits for it; carry on after a moment.
    req.onblocked = () => setTimeout(finish, 1500);
  });
}

async function restoreDatabase(dump) {
  await deleteDatabase(dump.name);
  const db = await new Promise((resolve, reject) => {
    const req = indexedDB.open(dump.name, Math.max(1, Number(dump.version) || 1));
    req.onupgradeneeded = () => {
      const d = req.result;
      for (const s of dump.stores || []) {
        const opts = {};
        if (s.keyPath !== null && s.keyPath !== undefined) opts.keyPath = s.keyPath;
        if (s.autoIncrement) opts.autoIncrement = true;
        const store = d.createObjectStore(s.name, opts);
        for (const ix of s.indexes || []) {
          try { store.createIndex(ix.name, ix.keyPath, { unique: !!ix.unique, multiEntry: !!ix.multiEntry }); } catch (e) {}
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  let count = 0;
  try {
    const stores = (dump.stores || []).filter(s => (s.records || []).length);
    if (stores.length) {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(stores.map(s => s.name), 'readwrite');
        for (const s of stores) {
          const store = tx.objectStore(s.name);
          const inline = s.keyPath !== null && s.keyPath !== undefined;
          for (const [k, v] of s.records) {
            try {
              if (inline) store.put(dec(v)); else store.put(dec(v), dec(k));
              count++;
            } catch (e) {}
          }
        }
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error);
      });
    }
  } finally {
    db.close();
  }
  return count;
}

// ---------- public API ----------
export async function snapshotAppData() {
  const snapshot = { localStorage: {}, indexedDB: [], cookies: '', warnings: [] };

  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k != null && !SKIP_LOCAL_KEYS.has(k)) snapshot.localStorage[k] = localStorage.getItem(k);
    }
  } catch (e) { snapshot.warnings.push('localStorage unavailable: ' + (e && e.message || e)); }

  try { snapshot.cookies = document.cookie || ''; } catch (e) {}

  if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
    let list = [];
    try { list = await indexedDB.databases(); } catch (e) { snapshot.warnings.push('Could not list IndexedDB databases'); }
    for (const info of list || []) {
      if (!info || !info.name || SKIP_DATABASES.has(info.name)) continue;
      try { snapshot.indexedDB.push(await dumpDatabase(info.name)); }
      catch (e) { snapshot.warnings.push(`IndexedDB "${info.name}" skipped: ${e && e.message || e}`); }
    }
  } else {
    snapshot.warnings.push('This browser cannot list IndexedDB databases; only localStorage was saved.');
  }

  return snapshot;
}

export async function restoreAppData(snapshot) {
  const result = { localKeys: 0, databases: 0, records: 0, errors: [] };
  if (!snapshot || typeof snapshot !== 'object') return result;

  const ls = snapshot.localStorage && typeof snapshot.localStorage === 'object' ? snapshot.localStorage : {};
  for (const [k, v] of Object.entries(ls)) {
    if (SKIP_LOCAL_KEYS.has(k)) continue;
    try { localStorage.setItem(k, String(v)); result.localKeys++; }
    catch (e) { result.errors.push(`localStorage "${k}": ${e && e.message || e}`); }
  }

  if (typeof snapshot.cookies === 'string' && snapshot.cookies) {
    snapshot.cookies.split(/;\s*/).forEach(c => {
      if (c && c.includes('=')) { try { document.cookie = c + '; path=/; max-age=31536000'; } catch (e) {} }
    });
  }

  for (const dump of Array.isArray(snapshot.indexedDB) ? snapshot.indexedDB : []) {
    if (!dump || !dump.name || SKIP_DATABASES.has(dump.name)) continue;
    try { result.records += await restoreDatabase(dump); result.databases++; }
    catch (e) { result.errors.push(`IndexedDB "${dump.name}": ${e && e.message || e}`); }
  }

  return result;
}
