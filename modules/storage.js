// =========================================================================
// STORAGE VIEW: what takes up space, with clean-up
// =========================================================================
const LAUNCHER_DB = 'LauncherDB';
const LOG_KEY = 'weblauncher_debug_log_v2';

export function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

export function appSize(app) {
  let n = 0;
  const files = app.files && typeof app.files === 'object' ? Object.values(app.files) : [];
  for (const f of files) {
    const len = typeof f.content === 'string' ? f.content.length : (f.content?.byteLength || 0);
    n += f.isBinary && typeof f.content === 'string' ? Math.round(len * 3 / 4) : len;
  }
  if (!files.length && typeof app.code === 'string') n += app.code.length;
  return n + (app.icon ? app.icon.length : 0);
}

function valueSize(v, seen) {
  if (v == null) return 0;
  if (typeof v === 'string') return v.length;
  if (typeof v !== 'object') return 8;
  if (v instanceof Blob) return v.size;
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) return v.byteLength;
  if (seen.has(v)) return 0;
  seen.add(v);
  let n = 0;
  if (v instanceof Map || v instanceof Set) { for (const x of v) n += valueSize(x, seen); return n; }
  for (const k of Object.keys(v)) n += k.length + valueSize(v[k], seen);
  return n;
}

function openDb(name) {
  return new Promise((res, rej) => {
    const q = indexedDB.open(name);
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
    q.onblocked = () => rej(new Error('blocked'));
  });
}

async function dbSize(name) {
  const db = await openDb(name);
  let total = 0;
  try {
    for (const store of Array.from(db.objectStoreNames)) {
      await new Promise((res, rej) => {
        const q = db.transaction(store, 'readonly').objectStore(store).openCursor();
        q.onsuccess = () => {
          const c = q.result;
          if (!c) return res();
          total += valueSize(c.value, new Set());
          c.continue();
        };
        q.onerror = () => rej(q.error);
      });
    }
  } finally { db.close(); }
  return total;
}

// Data saved by apps themselves (and the debug log).
export async function savedData() {
  const out = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key.startsWith('weblauncher_')) continue;
    out.push({ kind: 'local', key, label: key.startsWith('wl_appkv_') ? key.slice(9) : key, size: (key.length + (localStorage.getItem(key) || '').length) * 2 });
  }
  if (indexedDB.databases) {
    for (const d of await indexedDB.databases()) {
      if (!d.name || d.name === LAUNCHER_DB) continue;
      try { out.push({ kind: 'db', key: d.name, label: d.name, size: await dbSize(d.name) }); } catch (_) {}
    }
  }
  return out.sort((a, b) => b.size - a.size);
}

function row(label, sub, size, action, onClick) {
  const el = document.createElement('div');
  el.style.cssText = 'display:flex; align-items:center; gap:10px; padding:9px 0; border-bottom:1px solid rgba(255,255,255,0.08);';
  el.innerHTML = '<div style="flex:1; min-width:0;"><div style="font-size:0.8rem; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;"></div><div style="font-size:0.65rem; color:rgba(255,255,255,0.5);"></div></div><span style="font-size:0.72rem; color:rgba(255,255,255,0.75); white-space:nowrap;"></span>';
  const [name, note] = el.firstChild.children;
  name.textContent = label;
  note.textContent = sub;
  el.children[1].textContent = fmtSize(size);
  if (action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = action;
    b.style.cssText = 'padding:6px 10px; border-radius:9px; background:rgba(255,69,58,0.18); color:#FF6961; font-size:0.7rem; font-weight:700; cursor:pointer;';
    b.onclick = onClick;
    el.append(b);
  }
  return el;
}

// ctx: { getApps, loadTrash, emptyTrash, trashApp, log, toast }
export async function openStorage(ctx) {
  document.getElementById('storage-modal')?.remove();
  const overlay = document.createElement('div');
  overlay.id = 'storage-modal';
  overlay.style.cssText = 'position:fixed; inset:0; z-index:60; display:flex; align-items:center; justify-content:center; padding:16px; background:rgba(0,0,0,0.75); backdrop-filter:blur(20px); -webkit-backdrop-filter:blur(20px);';
  overlay.innerHTML = `<div class="glass-panel" style="width:100%; max-width:360px; max-height:85vh; border-radius:24px; padding:20px; display:flex; flex-direction:column; gap:12px; color:#fff;">
      <h2 style="font-size:1rem; font-weight:700;">Storage</h2>
      <div id="storage-total" style="font-size:0.72rem; color:rgba(255,255,255,0.6);">Measuring...</div>
      <div id="storage-list" style="overflow-y:auto; min-height:0;"></div>
      <button type="button" id="storage-clean" class="style-btn" style="flex:none; background:rgba(255,159,10,0.25);">Quick clean: empty Trash and debug log</button>
      <button type="button" id="storage-done" class="style-btn" style="flex:none;">Done</button>
    </div>`;
  document.body.append(overlay);
  overlay.querySelector('#storage-done').onclick = () => overlay.remove();
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };

  const paint = async () => {
    const list = overlay.querySelector('#storage-list');
    const apps = ctx.getApps().map(a => ({ app: a, size: appSize(a) })).sort((a, b) => b.size - a.size);
    let trash = [], data = [];
    try { trash = await ctx.loadTrash(); } catch (err) { ctx.log('STORAGE_ERR', String(err)); }
    try { data = await savedData(); } catch (err) { ctx.log('STORAGE_ERR', String(err)); }
    const trashSize = trash.reduce((n, t) => n + appSize(t.app || t), 0);
    const logSize = (localStorage.getItem(LOG_KEY) || '').length * 2;
    const total = apps.reduce((n, a) => n + a.size, 0) + data.reduce((n, d) => n + d.size, 0) + trashSize + logSize;
    overlay.querySelector('#storage-total').textContent = `About ${fmtSize(total)} used by apps, saved data, Trash and logs.`;

    const head = (t) => { const h = document.createElement('div'); h.className = 'style-section-label'; h.style.cssText = 'margin:12px 0 0;'; h.textContent = t; return h; };
    list.innerHTML = '';
    list.append(head('Clean-up'));
    list.append(row('Trash', `${trash.length} deleted app(s)`, trashSize));
    list.append(row('Debug log', 'Launcher diagnostics', logSize));
    list.append(head('Apps'));
    apps.forEach(({ app, size }) => list.append(row(app.name, 'App files', size, 'Delete', async () => {
      if (!confirm(`Move "${app.name}" to Trash? Space is freed when Trash is emptied.`)) return;
      await ctx.trashApp(app.id);
      await paint();
    })));
    list.append(head('Saved data'));
    if (!data.length) list.append(row('Nothing saved yet', '', 0));
    data.forEach(d => list.append(row(d.label, d.kind === 'db' ? 'Database' : 'Saved setting', d.size, 'Erase', async () => {
      if (!confirm(`Erase saved data "${d.label}"? The app that wrote it will lose it. This cannot be undone.`)) return;
      if (d.kind === 'local') localStorage.removeItem(d.key);
      else await new Promise((res) => {
        const q = indexedDB.deleteDatabase(d.key);
        q.onsuccess = q.onerror = () => res();
        q.onblocked = () => { ctx.toast('In use. Close the app and try again.'); res(); };
      });
      ctx.log('STORAGE_ERASE', d.key);
      await paint();
    })));
  };

  overlay.querySelector('#storage-clean').onclick = async () => {
    if (!confirm('Permanently delete everything in Trash and clear the debug log?')) return;
    try { await ctx.emptyTrash(); localStorage.removeItem(LOG_KEY); ctx.toast('Cleaned up'); }
    catch (err) { ctx.log('STORAGE_ERR', String(err)); ctx.toast('Clean-up failed'); }
    await paint();
  };
  await paint();
}
