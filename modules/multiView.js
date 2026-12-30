// =========================================================================
// MULTI-APP VIEW: two to four apps at once
//   rows = top / bottom,  cols = side by side,  tabs = stacked, swap instantly
// Panes are never moved in the page: moving an iframe reloads the app inside it.
// =========================================================================
const KEY = 'weblauncher_multiview_v1';
const MAX = 4;
const LAYOUTS = [['rows', 'Top / bottom'], ['cols', 'Side by side'], ['tabs', 'Tabs']];

function read() {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '{}');
    return { on: !!v.on, layout: LAYOUTS.some(l => l[0] === v.layout) ? v.layout : 'rows', last: Array.isArray(v.last) ? v.last : [] };
  } catch (_) { return { on: false, layout: 'rows', last: [] }; }
}
let prefs = read();
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(prefs)); } catch (_) {} };

let ctx = null;        // { getApps, load, release, toast, log, currentApp, exitSingle }
let view = null;       // open multi view
let panes = [];        // [{ app, el, frame, tab }]
let active = null;     // visible pane in tabs mode

function el(tag, cls, text, parent) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text) n.textContent = text;
  if (tag === 'button') n.type = 'button';
  if (parent) parent.append(n);
  return n;
}

function iconButton(parent, label, paths) {
  const b = el('button', '', '', parent);
  b.title = label;
  b.setAttribute('aria-label', label);
  b.innerHTML = `<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">${paths}</svg>`;
  return b;
}

export function init(context) {
  ctx = context;
  const toggle = document.getElementById('toggle-multiview');
  const paint = () => {
    toggle?.setAttribute('aria-checked', String(prefs.on));
    for (const id of ['btn-multiview', 'btn-runtime-split']) {
      const b = document.getElementById(id);
      if (b) b.style.display = prefs.on ? 'flex' : 'none';
    }
  };
  if (toggle) toggle.onclick = () => {
    prefs.on = !prefs.on;
    save();
    paint();
    ctx.toast(prefs.on ? 'Multi-app view on: use the split button beside Search' : 'Multi-app view off');
  };
  const home = document.getElementById('btn-multiview');
  if (home) home.onclick = () => pick(prefs.last);
  const inApp = document.getElementById('btn-runtime-split');
  if (inApp) inApp.onclick = () => { const a = ctx.currentApp(); pick(a ? [a.id] : []); };
  paint();
}

// ---------- choosing apps ----------
function pick(preselected, adding = false) {
  const apps = ctx.getApps();
  const taken = new Set(adding ? panes.map(p => String(p.app.id)) : []);
  if (apps.length - taken.size < (adding ? 1 : 2)) return ctx.toast(adding ? 'No other apps to add' : 'Add at least two apps first');
  const limit = adding ? 1 : MAX;
  let chosen = (preselected || []).map(String).filter(id => apps.some(a => String(a.id) === id)).slice(0, limit);

  const overlay = el('div', 'mv-picker', '', document.body);
  const box = el('div', 'glass-panel mv-box', '', overlay);
  el('h2', '', adding ? 'Add an app' : 'Open apps together', box);
  let layout = prefs.layout;
  if (!adding) {
    const seg = el('div', 'mv-seg', '', box);
    LAYOUTS.forEach(([value, label]) => {
      const b = el('button', 'mode-btn' + (value === layout ? ' active' : ''), label, seg);
      b.onclick = () => { layout = value; seg.querySelectorAll('button').forEach(x => x.classList.toggle('active', x === b)); };
    });
  }
  const list = el('div', 'mv-list', '', box);
  const open = el('button', 'style-btn mv-open', '', box);
  const cancel = el('button', 'style-btn mv-cancel', 'Cancel', box);
  const paint = () => {
    list.querySelectorAll('button').forEach(b => {
      const n = chosen.indexOf(b.dataset.id);
      b.classList.toggle('on', n >= 0);
      b.lastChild.textContent = n >= 0 ? String(n + 1) : '';
    });
    if (!adding) { open.textContent = chosen.length < 2 ? 'Pick 2 to 4 apps' : `Open ${chosen.length} apps`; open.disabled = chosen.length < 2; }
    else open.style.display = 'none';
  };
  apps.filter(a => !taken.has(String(a.id))).forEach(app => {
    const b = el('button', 'mv-item', '', list);
    b.dataset.id = String(app.id);
    el('span', 'mv-name', app.name, b);
    el('span', 'mv-num', '', b);
    b.onclick = () => {
      const id = b.dataset.id;
      if (adding) { overlay.remove(); addPane(app); return; }
      if (chosen.includes(id)) chosen = chosen.filter(x => x !== id);
      else if (chosen.length < limit) chosen.push(id);
      else ctx.toast(`Up to ${MAX} apps`);
      paint();
    };
  });
  cancel.onclick = () => overlay.remove();
  overlay.onclick = (e) => { if (e.target === overlay) overlay.remove(); };
  open.onclick = () => {
    const list2 = chosen.map(id => apps.find(a => String(a.id) === id));
    overlay.remove();
    prefs.layout = layout;
    prefs.last = chosen;
    save();
    start(list2);
  };
  paint();
}

// ---------- the view ----------
async function start(apps) {
  close();
  ctx.exitSingle();
  view = el('div', '', '', document.body);
  view.id = 'multi-view';
  el('div', 'mv-safe', '', view);
  const bar = el('div', 'mv-bar', '', view);
  const layoutBtn = el('button', '', '', bar);
  layoutBtn.id = 'mv-layout';
  const tabs = el('div', 'mv-tabs', '', bar);
  const add = el('button', '', '+ App', bar);
  add.id = 'mv-add';
  const done = el('button', '', 'Close', bar);
  done.id = 'mv-close';
  el('div', 'mv-panes', '', view);
  layoutBtn.onclick = () => {
    const i = LAYOUTS.findIndex(l => l[0] === prefs.layout);
    prefs.layout = LAYOUTS[(i + 1) % LAYOUTS.length][0];
    save();
    applyLayout();
  };
  add.onclick = () => panes.length >= MAX ? ctx.toast(`Up to ${MAX} apps`) : pick([], true);
  done.onclick = close;
  view.dataset.tabs = '';
  // One after another: the iPhone app copies files to its local server as each app opens
  const mine = view;
  for (const app of apps) {
    if (view !== mine) return;
    await addPane(app);
  }
  if (view === mine && panes.length) { active = panes[0]; applyLayout(); }
}

async function addPane(app) {
  if (!view || !app || panes.length >= MAX) return;
  const host = view.querySelector('.mv-panes');
  if (panes.length) divider(el('div', 'mv-divider', '', host));
  const box = el('div', 'mv-pane', '', host);
  const head = el('div', 'mv-head', '', box);
  el('span', '', app.name, head);
  const reload = iconButton(head, 'Reload', '<path d="M21 12a9 9 0 1 1-3-6.7"></path><polyline points="21 3 21 9 15 9"></polyline>');
  const shut = iconButton(head, 'Close app', '<line x1="6" y1="6" x2="18" y2="18"></line><line x1="18" y1="6" x2="6" y2="18"></line>');
  const frame = el('iframe', '', '', box);
  frame.setAttribute('allow', document.getElementById('runtime-iframe')?.getAttribute('allow') || '');
  const tab = el('button', '', app.name, view.querySelector('.mv-tabs'));
  const pane = { app, el: box, frame, tab };
  panes.push(pane);
  active = pane;
  tab.onclick = () => { active = pane; applyLayout(); };
  shut.onclick = () => removePane(pane);
  const load = async () => {
    try { await ctx.load(app, frame); } catch (err) {
      ctx.log('MULTI_ERR', `${app.name}: ${err?.stack || err}`);
      ctx.toast(`Could not open "${app.name}"`);
    }
  };
  reload.onclick = () => { ctx.release(frame); load(); };
  applyLayout();
  await load();
}

function removePane(pane) {
  const i = panes.indexOf(pane);
  if (i < 0) return;
  ctx.release(pane.frame);
  (pane.el.previousElementSibling || pane.el.nextElementSibling)?.matches('.mv-divider') &&
    (pane.el.previousElementSibling || pane.el.nextElementSibling).remove();
  pane.el.remove();
  pane.tab.remove();
  panes.splice(i, 1);
  if (!panes.length) return close();
  if (active === pane) active = panes[Math.max(0, i - 1)];
  applyLayout();
}

function applyLayout() {
  if (!view) return;
  view.dataset.layout = prefs.layout;
  view.querySelector('#mv-layout').textContent = LAYOUTS.find(l => l[0] === prefs.layout)[1];
  panes.forEach(p => {
    p.el.style.flexGrow = '1';
    p.el.classList.toggle('shown', p === active);
    p.tab.classList.toggle('active', p === active);
  });
}

// Drag the line between two apps to give one more room.
function divider(line) {
  line.addEventListener('pointerdown', (e) => {
    const a = line.previousElementSibling, b = line.nextElementSibling;
    if (!a || !b) return;
    e.preventDefault();
    const across = prefs.layout === 'cols';
    const size = (n) => n.getBoundingClientRect()[across ? 'width' : 'height'];
    const startAt = across ? e.clientX : e.clientY;
    const sa = size(a), sb = size(b), grow = Number(a.style.flexGrow || 1) + Number(b.style.flexGrow || 1);
    line.setPointerCapture(e.pointerId);
    view.classList.add('resizing');
    const move = (ev) => {
      const na = Math.min(sa + sb - 80, Math.max(80, sa + (across ? ev.clientX : ev.clientY) - startAt));
      a.style.flexGrow = String(grow * na / (sa + sb));
      b.style.flexGrow = String(grow * (sa + sb - na) / (sa + sb));
    };
    const up = () => {
      view?.classList.remove('resizing');
      line.removeEventListener('pointermove', move);
      line.removeEventListener('pointerup', up);
      line.removeEventListener('pointercancel', up);
    };
    line.addEventListener('pointermove', move);
    line.addEventListener('pointerup', up);
    line.addEventListener('pointercancel', up);
  });
}

export function close() {
  if (!view) return;
  panes.forEach(p => ctx.release(p.frame));
  panes = [];
  active = null;
  view.remove();
  view = null;
}
