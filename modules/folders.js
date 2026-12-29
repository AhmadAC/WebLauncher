// =========================================================================
// HOME-SCREEN FOLDERS (folders may contain folders)
// Apps are never modified. The layout is a small tree kept in localStorage:
//   { root: [key], folders: { id: { name, items: [key] } } }   key = "a:<appId>" or "f:<folderId>"
// =========================================================================
export const LAYOUT_KEY = 'weblauncher_folders_v1';

let layout = read();
function read() {
  try {
    const l = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null');
    if (l && Array.isArray(l.root) && l.folders) return l;
  } catch (_) {}
  return { root: [], folders: {} };
}
function save() { try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)); } catch (_) {} }

export const appKey = (id) => 'a:' + id;
export const folderOf = (key) => key && key.startsWith('f:') ? layout.folders[key.slice(2)] : null;
const listOf = (fid) => fid ? layout.folders[fid].items : layout.root;

// Apps that are in no folder and not yet listed go to the end of the home screen.
export function sync(apps) {
  const listed = new Set(layout.root);
  Object.values(layout.folders).forEach(f => f.items.forEach(k => listed.add(k)));
  const fresh = apps.map(a => appKey(a.id)).filter(k => !listed.has(k));
  if (fresh.length) { layout.root.push(...fresh); save(); }
}

// Every app key inside a key (itself, or everything in the folder and its sub-folders).
function appsIn(key, live, seen = new Set()) {
  if (key.startsWith('a:')) return live.has(key) ? [key] : [];
  const f = folderOf(key);
  if (!f || seen.has(key)) return [];
  seen.add(key);
  return f.items.flatMap(k => appsIn(k, live, seen));
}
export const countApps = (key, live) => appsIn(key, live).length;

// Entries to show in a folder (null = home screen). Deleted apps stay listed but hidden,
// so restoring one from Trash puts it back where it was.
export function visible(fid, live) {
  if (fid && !layout.folders[fid]) return [];
  return listOf(fid).filter(k => appsIn(k, live).length > 0);
}

function parentOf(key) {
  if (layout.root.includes(key)) return null;
  return Object.keys(layout.folders).find(id => layout.folders[id].items.includes(key));
}
function detach(key) {
  const p = parentOf(key);
  if (p === undefined) return;
  const list = listOf(p);
  list.splice(list.indexOf(key), 1);
  if (p && !list.length) { detach('f:' + p); delete layout.folders[p]; }
}

// Drop an app onto something: into a folder, or make a new folder from two apps.
// Folders are only ever rearranged: they never merge with a folder or swallow an app.
export function combine(dragKey, targetKey) {
  if (dragKey === targetKey || folderOf(dragKey)) return;
  const target = folderOf(targetKey);
  if (target) {
    detach(dragKey);
    target.items.push(dragKey);
  } else {
    const parent = parentOf(targetKey);
    if (parent === undefined) return;
    const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const list = listOf(parent);
    list[list.indexOf(targetKey)] = 'f:' + id;       // the folder takes the target's place
    layout.folders[id] = { name: 'Folder', items: [targetKey] };
    detach(dragKey);
    layout.folders[id].items.push(dragKey);
  }
  save();
}

// New order of the tiles shown in one folder; hidden entries are kept at the end.
export function reorder(fid, keys) {
  if (fid && !layout.folders[fid]) return;
  const list = listOf(fid);
  const next = [...keys.filter(k => list.includes(k)), ...list.filter(k => !keys.includes(k))];
  list.splice(0, list.length, ...next);
  save();
}

// Move a tile out of folder `fid` to the level above it.
export function moveOut(key, fid) {
  const above = parentOf('f:' + fid);
  if (above === undefined) return;
  const list = listOf(above);       // grab before detach, which may delete an emptied folder
  detach(key);
  list.push(key);
  save();
}

export function rename(fid, name) {
  if (layout.folders[fid] && name.trim()) { layout.folders[fid].name = name.trim().slice(0, 40); save(); }
}

export const exportLayout = () => JSON.parse(JSON.stringify(layout));

// Restoring a backup: adopt its folders without losing ones already on this device.
export function importLayout(other) {
  if (!other || !Array.isArray(other.root) || !other.folders) return;
  const mine = layout;
  const used = new Set(other.root);
  const folders = { ...other.folders };
  Object.values(folders).forEach(f => f.items.forEach(k => used.add(k)));
  for (const [id, f] of Object.entries(mine.folders)) {
    if (folders[id]) continue;
    folders[id] = { name: f.name, items: f.items.filter(k => !used.has(k)) };
  }
  const nested = new Set(Object.values(folders).flatMap(f => f.items));
  const extra = mine.root.filter(k => !used.has(k));
  const orphans = Object.keys(folders).map(id => 'f:' + id).filter(k => !nested.has(k) && !other.root.includes(k) && !extra.includes(k));
  layout = { root: [...other.root, ...extra, ...orphans], folders };
  save();
}
