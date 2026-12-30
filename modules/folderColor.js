// =========================================================================
// FOLDER COLOR: a glass tint per folder, chosen on a color wheel
// A color is { h: 0-360, s: 0-1, v: 0-1 (shade), a: 0-1 (opacity) }; none = plain glass.
// =========================================================================
const DEFAULT = { h: 215, s: 0.75, v: 1, a: 0.4 };
const WHEEL = 220;

function rgb({ h, s, v }) {
  const f = (n) => { const k = (n + h / 60) % 6; return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1)))); };
  return [f(5), f(3), f(1)];
}

// Tint an element; with no color it goes back to what the stylesheet says.
export function tint(node, color) {
  if (!node) return;
  const st = node.style;
  if (!color) { st.background = st.borderColor = st.boxShadow = ''; return; }
  const [r, g, b] = rgb(color);
  const edge = [r, g, b].map(x => Math.round(x + (255 - x) * 0.45)).join(',');
  st.background = `rgba(${r},${g},${b},${color.a})`;
  st.borderColor = `rgba(${edge},0.55)`;
  st.boxShadow = 'inset 0 1px 1px rgba(255,255,255,0.28)';
}

function addStyle() {
  if (document.getElementById('folder-color-style')) return;
  const s = document.createElement('style');
  s.id = 'folder-color-style';
  s.textContent = `
    .folder-face { backdrop-filter:blur(14px) saturate(160%); -webkit-backdrop-filter:blur(14px) saturate(160%); }
    #folder-color { padding:8px 16px; border-radius:9999px; border:1px solid rgba(255,255,255,0.2); background:rgba(255,255,255,0.1); color:#fff; font-weight:600; font-size:13px; display:flex; align-items:center; gap:8px; }
    #folder-color i { width:14px; height:14px; border-radius:7px; background:conic-gradient(red, yellow, lime, cyan, blue, magenta, red); }
    #color-sheet { position:fixed; inset:0; z-index:60; display:flex; align-items:flex-end; justify-content:center; padding:12px 12px max(env(safe-area-inset-bottom), 16px); }
    #color-sheet .cs-box { width:100%; max-width:380px; max-height:100%; overflow-y:auto; border-radius:28px; padding:16px; display:flex; flex-direction:column; align-items:center; gap:12px; color:#fff; }
    #color-sheet canvas { width:${WHEEL}px; height:${WHEEL}px; border-radius:50%; touch-action:none; flex-shrink:0; }
    #color-sheet .cs-wheel { position:relative; }
    #color-sheet .cs-dot { position:absolute; width:22px; height:22px; margin:-11px 0 0 -11px; border-radius:11px; border:3px solid #fff; box-shadow:0 1px 6px rgba(0,0,0,0.7); pointer-events:none; }
    #color-sheet label { width:100%; display:flex; flex-direction:column; gap:6px; font-size:0.72rem; font-weight:700; color:rgba(255,255,255,0.7); }
    #color-sheet .cs-row { display:flex; gap:8px; width:100%; }`;
  document.head.append(s);
}

function drawWheel(canvas) {
  const g = canvas.getContext('2d');
  const size = canvas.width, r = size / 2;
  const img = g.createImageData(size, size);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = x - r, dy = y - r, d = Math.hypot(dx, dy);
      if (d > r) continue;
      const i = (y * size + x) * 4;
      const [cr, cg, cb] = rgb({ h: (Math.atan2(dy, dx) * 180 / Math.PI + 360) % 360, s: d / r, v: 1 });
      img.data.set([cr, cg, cb, 255], i);
    }
  }
  g.putImageData(img, 0, 0);
}

// opts: { color, onChange(color|null), onAll(color|null) }
export function openColorSheet(opts) {
  addStyle();
  document.getElementById('color-sheet')?.remove();
  let color = { ...DEFAULT, ...(opts.color || {}) };

  const sheet = document.createElement('div');
  sheet.id = 'color-sheet';
  sheet.innerHTML = `<div class="glass-panel cs-box">
      <div class="cs-wheel"><canvas width="${WHEEL}" height="${WHEEL}" aria-label="Color wheel"></canvas><div class="cs-dot"></div></div>
      <label>Shade<input type="range" class="opacity-slider" id="cs-shade" min="15" max="100"></label>
      <label>Opacity<input type="range" class="opacity-slider" id="cs-opacity" min="0" max="100"></label>
      <div class="cs-row"><button type="button" class="style-btn" id="cs-reset">Plain glass</button><button type="button" class="style-btn" id="cs-all">All folders</button></div>
      <div class="cs-row"><button type="button" class="style-btn" id="cs-done" style="background:#0A84FF;">Done</button></div>
    </div>`;
  document.body.append(sheet);
  const canvas = sheet.querySelector('canvas');
  const dot = sheet.querySelector('.cs-dot');
  const shade = sheet.querySelector('#cs-shade');
  const opacity = sheet.querySelector('#cs-opacity');
  let chosen = opts.color ? color : null;   // null until something is picked
  drawWheel(canvas);

  const paint = () => {
    const a = color.h * Math.PI / 180;
    dot.style.left = (WHEEL / 2 + Math.cos(a) * color.s * WHEEL / 2) + 'px';
    dot.style.top = (WHEEL / 2 + Math.sin(a) * color.s * WHEEL / 2) + 'px';
    dot.style.background = `rgb(${rgb(color)})`;
    canvas.style.filter = `brightness(${color.v})`;
    shade.value = Math.round(color.v * 100);
    opacity.value = Math.round(color.a * 100);
  };
  const changed = () => { chosen = color; paint(); opts.onChange({ ...color }); };

  const fromPointer = (e) => {
    const box = canvas.getBoundingClientRect();
    const dx = e.clientX - box.left - box.width / 2, dy = e.clientY - box.top - box.height / 2;
    color.h = Math.round((Math.atan2(dy, dx) * 180 / Math.PI + 360) % 360);
    color.s = Math.round(Math.min(1, Math.hypot(dx, dy) / (box.width / 2)) * 100) / 100;
    changed();
  };
  canvas.onpointerdown = (e) => { e.preventDefault(); canvas.setPointerCapture(e.pointerId); fromPointer(e); };
  canvas.onpointermove = (e) => { if (canvas.hasPointerCapture(e.pointerId)) fromPointer(e); };
  shade.oninput = () => { color.v = shade.value / 100; changed(); };
  opacity.oninput = () => { color.a = opacity.value / 100; changed(); };

  sheet.querySelector('#cs-reset').onclick = () => { color = { ...DEFAULT }; chosen = null; paint(); opts.onChange(null); };
  sheet.querySelector('#cs-all').onclick = () => { opts.onAll(chosen && { ...chosen }); sheet.remove(); };
  sheet.querySelector('#cs-done').onclick = () => sheet.remove();
  sheet.onclick = (e) => { if (e.target === sheet) sheet.remove(); };
  paint();
}

addStyle();
