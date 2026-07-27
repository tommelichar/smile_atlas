/* Static 3-plane CT atlas viewer.
   Offline (preprocess.py) we produced: a gzipped Int16 HU volume + per-plane contour
   polylines. At runtime we load the volume once, then reslice coronal/sagittal on the fly
   and map HU -> gray through a window/level LUT while copying pixels. Window/level is
   adjustable live (LUT rebuild is ~65k ops, render is ~2 ms), so dragging it and scrolling
   both stay at 60 fps. Rendering is on demand, so it's idle-cheap. */

const DATA = 'data/';
let M, C;                 // manifest, contours
let vol = null;           // Int16Array HU volume, index (z*ny + y)*nx + x
let lut = new Uint8Array(65536);  // HU(+32768) -> 8-bit gray for the current window
let level = 400, width = 2000;    // window center / width (HU)
let volReady = false;
let nx, ny, nz, sx, sy, sz;
let cx, cy, cz;           // current voxel (crosshair) position
let visible = [];         // per-structure bool
let highlight = -1;       // structure index to emphasise (hovered text or contour), -1 = none
let structRows = [];      // the sidebar row elements, indexed by structure
let crossOn = false;      // crosshairs are shown only while a left-drag is active
let hovered = 'axial';    // pane under the cursor (for keyboard)
let dpr = Math.min(window.devicePixelRatio || 1, 2);

const boot = document.getElementById('boot');
const barEl = document.querySelector('#bar > i');

/* ---- pane definitions: each maps the volume + contours into its own 2D frame ----
   w,h  = voxel grid size of the pane (cols, rows)
   sw,sh= mm per voxel along those axes (for physical aspect)
   flipZ= vertical axis is z drawn superior-up
   fixed= which coordinate the pane's scroll changes                                */
const PANES = {
  axial:    { key: 'axial',    w: () => nx, h: () => ny, sw: () => sx, sh: () => sy, flipZ: false },
  coronal:  { key: 'coronal',  w: () => nx, h: () => nz, sw: () => sx, sh: () => sz, flipZ: true },
  sagittal: { key: 'sagittal', w: () => ny, h: () => nz, sw: () => sy, sh: () => sz, flipZ: true },
};

async function main() {
  [M, C] = await Promise.all([
    fetch(DATA + 'manifest.json').then(r => r.json()),
    fetch(DATA + 'contours.json').then(r => r.json()),
  ]);
  nx = M.nx; ny = M.ny; nz = M.nz;
  sx = M.spacing.x; sy = M.spacing.y; sz = M.spacing.z;
  cx = nx >> 1; cy = ny >> 1; cz = nz >> 1;
  visible = M.structures.map(() => true);
  document.getElementById('subtitle').textContent =
    `${sx.toFixed(2)}×${sy.toFixed(2)}×${sz.toFixed(2)} mm`;

  // wire each pane's canvas + offscreen reslice buffer
  document.querySelectorAll('.pane').forEach(el => {
    const P = PANES[el.dataset.pane];
    P.el = el;
    P.canvas = el.querySelector('canvas');
    P.ctx = P.canvas.getContext('2d', { alpha: false });
    P.tag = el.querySelector('.tag');
    P.off = document.createElement('canvas');
    P.offctx = P.off.getContext('2d');
    P.zoom = 1; P.panX = 0; P.panY = 0;   // per-pane view transform (Ctrl-drag zoom)
    installPaneEvents(P);
  });

  level = M.window.center; width = M.window.width;
  buildStructureList();
  buildWindowControls();      // also builds the initial LUT
  installGlobalControls();
  resizeAll();
  await loadVolume();         // fetch + gunzip the HU volume, then render
}

/* ---------- load the HU volume (one gzipped file) ---------- */
async function loadVolume() {
  const res = await fetch(DATA + M.volume);
  const total = +res.headers.get('content-length') || 0;
  const reader = res.body.getReader();
  const chunks = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length;
    if (total) barEl.style.width = (100 * got / total) + '%';
  }
  let bytes = new Uint8Array(got), off = 0;
  for (const c of chunks) { bytes.set(c, off); off += c.length; }
  // gunzip if the bytes still carry the gzip magic (some hosts auto-decode .gz, some don't)
  if (bytes[0] === 0x1f && bytes[1] === 0x8b && typeof DecompressionStream !== 'undefined') {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    vol = new Int16Array(await new Response(stream).arrayBuffer());
  } else {
    vol = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 1);
  }
  volReady = true;
  boot.style.display = 'none';
  renderAll();
}

/* ---------- window/level lookup table: HU(+32768) -> 0..255 ---------- */
function buildLUT() {
  const w = Math.max(1, width), lo = level - w / 2, scale = 255 / w;
  for (let hv = -32768; hv < 32768; hv++) {
    const v = (hv - lo) * scale;
    lut[hv + 32768] = v <= 0 ? 0 : v >= 255 ? 255 : v;
  }
}

/* ---------- reslice one plane into its offscreen buffer ---------- */
function reslice(P) {
  const w = P.w(), h = P.h();
  if (P.off.width !== w || P.off.height !== h) { P.off.width = w; P.off.height = h; P.img = null; }
  if (!P.img) P.img = P.offctx.createImageData(w, h);
  const d = P.img.data;

  if (P.key === 'axial') {
    const base = cz * ny * nx;
    for (let p = 0; p < w * h; p++) { const v = lut[vol[base + p] + 32768], o = p * 4; d[o] = d[o+1] = d[o+2] = v; d[o+3] = 255; }
  } else if (P.key === 'coronal') {          // fixed y = cy; rows = z (flipped), cols = x
    for (let r = 0; r < h; r++) {
      const z = nz - 1 - r, rb = (z * ny + cy) * nx;
      for (let x = 0; x < w; x++) { const v = lut[vol[rb + x] + 32768], o = (r * w + x) * 4; d[o] = d[o+1] = d[o+2] = v; d[o+3] = 255; }
    }
  } else {                                    // sagittal: fixed x = cx; rows = z (flipped), cols = y
    for (let r = 0; r < h; r++) {
      const z = nz - 1 - r;
      for (let y = 0; y < w; y++) { const v = lut[vol[(z * ny + y) * nx + cx] + 32768], o = (r * w + y) * 4; d[o] = d[o+1] = d[o+2] = v; d[o+3] = 255; }
    }
  }
  P.offctx.putImageData(P.img, 0, 0);
}

/* ---------- fit + draw one pane ---------- */
function fitOf(P) {
  const cw = P.canvas.width, ch = P.canvas.height;
  const physW = P.w() * P.sw(), physH = P.h() * P.sh();
  const scale = Math.min(cw / physW, ch / physH) * (P.zoom || 1);   // fit * zoom
  return { scale, sxp: P.sw() * scale, syp: P.sh() * scale,
           ox: (cw - physW * scale) / 2 + (P.panX || 0),
           oy: (ch - physH * scale) / 2 + (P.panY || 0), cw, ch };
}

// set P.zoom to z while keeping the mm point (ammx,ammy) under canvas pixel (apx,apy)
function setZoomKeeping(P, apx, apy, ammx, ammy, z) {
  z = Math.max(1, Math.min(8, z));
  const cw = P.canvas.width, ch = P.canvas.height;
  const physW = P.w() * P.sw(), physH = P.h() * P.sh();
  const scale = Math.min(cw / physW, ch / physH) * z;
  if (z <= 1.0001) { P.zoom = 1; P.panX = 0; P.panY = 0; }   // snap back to centered fit
  else {
    P.zoom = z;
    P.panX = apx - ammx * scale - (cw - physW * scale) / 2;
    P.panY = apy - ammy * scale - (ch - physH * scale) / 2;
  }
}

function drawPane(P) {
  const ctx = P.ctx, f = fitOf(P);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, f.cw, f.ch);

  if (volReady) {
    reslice(P);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(P.off, 0, 0, P.w(), P.h(), f.ox, f.oy, P.w() * f.sxp, P.h() * f.syp);
  }

  // contours for this plane's current slice; highlighted structure drawn last + thicker
  const list = contoursFor(P);
  if (list) {
    for (const poly of list) if (visible[poly.s] && poly.s !== highlight) strokeContour(ctx, poly.p, f, P, 1.5, poly.s);
    // highlighted structure is drawn bold on top, even if it's hidden (a hover preview)
    if (highlight >= 0) for (const poly of list) if (poly.s === highlight) strokeContour(ctx, poly.p, f, P, 3.5, poly.s);
  }

  if (crossOn && volReady) drawCrosshair(P, f);
  P.tag.textContent = `${P.key[0].toUpperCase()}${P.key.slice(1)}  ${fixedIndex(P) + 1}/${depthOf(P)}`;
}

// vertical position (display row) of a stored contour's second coord
function rowOf(P, b) { return P.flipZ ? (nz - 1 - b) : b; }
function depthOf(P) { return P.key === 'axial' ? nz : P.key === 'coronal' ? ny : nx; }
function fixedIndex(P) { return P.key === 'axial' ? cz : P.key === 'coronal' ? cy : cx; }

// the contour polygons on this pane's current slice
function contoursFor(P) {
  return P.key === 'axial' ? C.axial[cz] : P.key === 'coronal' ? C.coronal[cy] : C.sagittal[cx];
}
function strokeContour(ctx, p, f, P, w, s) {
  const col = M.structures[s].color;
  ctx.beginPath();
  ctx.moveTo(f.ox + p[0] * f.sxp, f.oy + rowOf(P, p[1]) * f.syp);
  for (let k = 2; k < p.length; k += 2) ctx.lineTo(f.ox + p[k] * f.sxp, f.oy + rowOf(P, p[k + 1]) * f.syp);
  ctx.closePath();
  ctx.lineWidth = w;
  ctx.strokeStyle = `rgb(${col[0]},${col[1]},${col[2]})`;
  ctx.stroke();
}

// set the highlighted structure (from hovering text or a contour); boxes its row, redraws
function setHighlight(idx) {
  if (idx === highlight) return;
  highlight = idx;
  structRows.forEach((r, i) => r.classList.toggle('hi', i === idx));
  renderAll();
}

function drawCrosshair(P, f) {
  // (aV = vertical line's horizontal voxel, rH = horizontal line's display row)
  let aV, rH;
  if (P.key === 'axial') { aV = cx; rH = cy; }
  else if (P.key === 'coronal') { aV = cx; rH = nz - 1 - cz; }
  else { aV = cy; rH = nz - 1 - cz; }
  const X = f.ox + aV * f.sxp, Y = f.oy + rH * f.syp;
  const x0 = f.ox, x1 = f.ox + P.w() * f.sxp, y0 = f.oy, y1 = f.oy + P.h() * f.syp;
  P.ctx.save();
  P.ctx.strokeStyle = 'rgba(90,180,255,0.55)';
  P.ctx.lineWidth = 1;
  P.ctx.beginPath();
  P.ctx.moveTo(X, y0); P.ctx.lineTo(X, y1);
  P.ctx.moveTo(x0, Y); P.ctx.lineTo(x1, Y);
  P.ctx.stroke();
  P.ctx.restore();
}

function renderAll() { for (const k in PANES) drawPane(PANES[k]); }

/* ---------- interaction ----------
   left-drag  = move the crosshair (re-centres the other two panes)
   right-drag = window/level  (horizontal = width, vertical = level)
   wheel      = step through this pane's plane                          */
function installPaneEvents(P) {
  const cv = P.canvas;
  cv.addEventListener('pointerenter', () => { hovered = P.key; });
  cv.addEventListener('contextmenu', e => e.preventDefault());

  // mm coordinate under an event's cursor, given the current transform
  const cursorMM = e => {
    const rect = cv.getBoundingClientRect();
    const f = fitOf(P);
    const px = (e.clientX - rect.left) * dpr, py = (e.clientY - rect.top) * dpr;
    return { px, py, mmx: (px - f.ox) / f.scale, mmy: (py - f.oy) / f.scale };
  };

  cv.addEventListener('wheel', e => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) {            // Ctrl-wheel / trackpad pinch = zoom
      const c = cursorMM(e);
      setZoomKeeping(P, c.px, c.py, c.mmx, c.mmy, (P.zoom || 1) * (e.deltaY < 0 ? 1.15 : 1 / 1.15));
      drawPane(P);
    } else scrollPane(P, e.deltaY > 0 ? 1 : -1);
  }, { passive: false });

  const pick = e => {
    const rect = cv.getBoundingClientRect();
    const f = fitOf(P);
    const px = (e.clientX - rect.left) * dpr, py = (e.clientY - rect.top) * dpr;
    const a = Math.round((px - f.ox) / f.sxp);      // horizontal voxel
    const rrow = (py - f.oy) / f.syp;               // display row
    const b = Math.round(P.flipZ ? (nz - 1 - rrow) : rrow);  // vertical voxel (z or y)
    setCrosshair(P, a, b);
  };
  // mode: 'crosshair' | 'window' | 'zoom'
  let mode = null, sxc = 0, syc = 0, w0 = 0, l0 = 0;
  let zPx = 0, zPy = 0, zMMx = 0, zMMy = 0, zStart = 1, zY0 = 0;
  cv.addEventListener('pointerdown', e => {
    cv.setPointerCapture(e.pointerId);
    if (e.ctrlKey || e.metaKey) {           // check modifier first: on macOS Ctrl+click is button 2
      mode = 'zoom';
      const c = cursorMM(e);
      zPx = c.px; zPy = c.py; zMMx = c.mmx; zMMy = c.mmy; zStart = P.zoom || 1; zY0 = e.clientY;
    } else if (e.button === 2) { mode = 'window'; sxc = e.clientX; syc = e.clientY; w0 = width; l0 = level; }
    else { mode = 'crosshair'; crossOn = true; pick(e); }
    e.preventDefault();
  });
  cv.addEventListener('pointermove', e => {
    if (mode === 'crosshair') pick(e);
    else if (mode === 'window') {
      width = Math.max(1, Math.round(w0 + (e.clientX - sxc) * 4));
      level = Math.round(l0 - (e.clientY - syc) * 3);
      applyWindow();
    } else if (mode === 'zoom') {           // drag up = zoom in, down = zoom out (pivot on start point)
      setZoomKeeping(P, zPx, zPy, zMMx, zMMy, zStart * Math.pow(1.008, zY0 - e.clientY));
      drawPane(P);
    } else hoverTest(P, e);                 // no button held: highlight the contour under the cursor
  });
  cv.addEventListener('pointerup', () => {
    if (mode === 'crosshair') { crossOn = false; renderAll(); }   // hide crosshairs on release
    mode = null;
  });
  cv.addEventListener('pointerleave', () => setHighlight(-1));
}

// highlight the visible contour closest to the cursor (within a few px), else clear
function hoverTest(P, e) {
  const rect = P.canvas.getBoundingClientRect();
  const f = fitOf(P);
  const px = (e.clientX - rect.left) * dpr, py = (e.clientY - rect.top) * dpr;
  const list = contoursFor(P);
  let best = -1, bestD = 6 * dpr;
  if (list) for (const poly of list) {
    if (!visible[poly.s]) continue;
    const d = distToContour(poly.p, f, P, px, py);
    if (d < bestD) { bestD = d; best = poly.s; }
  }
  setHighlight(best);
}
function distToContour(p, f, P, px, py) {
  let min = Infinity, x0 = f.ox + p[0] * f.sxp, y0 = f.oy + rowOf(P, p[1]) * f.syp;
  const x00 = x0, y00 = y0;
  for (let k = 2; k < p.length; k += 2) {
    const x1 = f.ox + p[k] * f.sxp, y1 = f.oy + rowOf(P, p[k + 1]) * f.syp;
    min = Math.min(min, distSeg(px, py, x0, y0, x1, y1));
    x0 = x1; y0 = y1;
  }
  return Math.min(min, distSeg(px, py, x0, y0, x00, y00));  // closing edge
}
function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/* ---------- window/level controls ---------- */
function buildWindowControls() {
  const st = document.createElement('style');
  st.textContent = `
    #window { padding:10px 14px; border-top:1px solid #222; }
    #window .wl-head { display:flex; justify-content:space-between; font-size:12px; margin-bottom:6px; }
    #window .wl-head span { color:#8b949e; font-variant-numeric:tabular-nums; }
    #window label.wl { display:grid; grid-template-columns:14px 1fr; align-items:center; gap:8px; font-size:12px; margin:3px 0; }
    #window input[type=range] { width:100%; accent-color:#2f81f7; cursor:pointer; }
    #window .wl-presets { display:flex; gap:6px; margin-top:8px; }
    #window .wl-presets button { flex:1; background:#1a1a1a; color:#fff; border:1px solid #333;
                                 border-radius:6px; padding:5px 4px; font-size:12px; cursor:pointer; }
    #window .wl-presets button:hover { background:#2a2a2a; }`;
  document.head.appendChild(st);

  const box = document.createElement('div');
  box.id = 'window';
  box.innerHTML =
    `<div class="wl-head">Window / Level<span id="wlReadout"></span></div>
     <label class="wl">L<input id="levelSlider" type="range" min="${M.hu.min}" max="${M.hu.max}" value="${level}"></label>
     <label class="wl">W<input id="widthSlider" type="range" min="1" max="${M.hu.max - M.hu.min}" value="${width}"></label>
     <div class="wl-presets">
       <button data-c="400" data-w="2000">Bone</button>
       <button data-c="40" data-w="400">Soft</button>
       <button data-c="40" data-w="80">Brain</button>
     </div>`;
  const side = document.getElementById('side');
  side.insertBefore(box, side.querySelector('footer'));

  box.querySelector('#levelSlider').addEventListener('input', e => { level = +e.target.value; applyWindow(); });
  box.querySelector('#widthSlider').addEventListener('input', e => { width = Math.max(1, +e.target.value); applyWindow(); });
  box.querySelectorAll('.wl-presets button').forEach(b =>
    b.addEventListener('click', () => { level = +b.dataset.c; width = +b.dataset.w; applyWindow(); }));
  applyWindow(false);
}

// recompute the LUT, sync the UI, and redraw
function applyWindow(render = true) {
  buildLUT();
  const ls = document.getElementById('levelSlider'), ws = document.getElementById('widthSlider');
  if (ls) ls.value = level;
  if (ws) ws.value = width;
  const ro = document.getElementById('wlReadout');
  if (ro) ro.textContent = `L ${Math.round(level)} · W ${Math.round(width)}`;
  if (render && volReady) renderAll();
}

function clamp(v, hi) { return v < 0 ? 0 : v > hi ? hi : v; }

function scrollPane(P, dir) {
  if (P.key === 'axial') cz = clamp(cz + dir, nz - 1);
  else if (P.key === 'coronal') cy = clamp(cy + dir, ny - 1);
  else cx = clamp(cx + dir, nx - 1);
  renderAll();
}

// click on a pane re-centers the OTHER two planes at the picked point
function setCrosshair(P, a, b) {
  if (P.key === 'axial') { cx = clamp(a, nx - 1); cy = clamp(b, ny - 1); }
  else if (P.key === 'coronal') { cx = clamp(a, nx - 1); cz = clamp(b, nz - 1); }
  else { cy = clamp(a, ny - 1); cz = clamp(b, nz - 1); }
  renderAll();
}

function installGlobalControls() {
  window.addEventListener('keydown', e => {
    const P = PANES[hovered];
    if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { scrollPane(P, -1); e.preventDefault(); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { scrollPane(P, 1); e.preventDefault(); }
  });
  window.addEventListener('resize', () => { dpr = Math.min(window.devicePixelRatio || 1, 2); resizeAll(); });
}

function resizeAll() {
  for (const k in PANES) {
    const P = PANES[k];
    P.canvas.width = Math.max(1, Math.round(P.el.clientWidth * dpr));
    P.canvas.height = Math.max(1, Math.round(P.el.clientHeight * dpr));
    P.zoom = 1; P.panX = 0; P.panY = 0;   // pan is in canvas px; reset on resize
  }
  renderAll();
}

/* ---------- structure list ----------
   No checkboxes: each row's text is the toggle. Colour reflects state
   (white = visible, dark grey = hidden; lighter grey on hover, via CSS). */
// display order for the list (by name); any structure not listed is appended after
const DISPLAY_ORDER = [
  'Bone_Mandible_L', 'Bone_Mandible_R', 'Joint_TM_L', 'Joint_TM_R', 'Bone_Ethmoidvomer',
  'Bone_Ethmoidsinus', 'Bone_Maxilla_L', 'Bone_Maxilla_R', 'Bone_Nasal', 'Bone_Orbital_L',
  'Bone_Orbital_R', 'Bone_Sphenoid_L', 'Bone_Sphenoid_R',
];

function buildStructureList() {
  const listEl = document.getElementById('list');
  const frag = document.createDocumentFragment();
  structRows = new Array(M.structures.length);   // indexed by real structure index

  let allRow, noneRow;
  // "All" dims unless everything is shown; "None" dims unless nothing is shown
  const refreshAllNone = () => {
    allRow.classList.toggle('off', !visible.every(Boolean));
    noneRow.classList.toggle('off', visible.some(Boolean));
  };
  const setAll = v => {
    structRows.forEach((row, i) => { visible[i] = v; row.classList.toggle('off', !v); });
    refreshAllNone();
    renderAll();
  };

  const makeRow = (swColor, label) => {
    const row = document.createElement('div');
    row.className = 'row';
    const sw = document.createElement('span');
    sw.className = 'sw';
    sw.style.background = swColor;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = label;
    row.append(sw, name);
    frag.appendChild(row);
    return row;
  };

  // "All" / "None" as list rows (grey swatches), styled like the structures
  allRow = makeRow('#bbb', 'All');   allRow.onclick = () => setAll(true);
  noneRow = makeRow('#555', 'None'); noneRow.onclick = () => setAll(false);

  // structures, in the requested display order
  const idxByName = new Map(M.structures.map((s, i) => [s.name, i]));
  const order = DISPLAY_ORDER.map(n => idxByName.get(n)).filter(i => i !== undefined);
  M.structures.forEach((_, i) => { if (!order.includes(i)) order.push(i); });
  for (const i of order) {
    const s = M.structures[i];
    const row = makeRow(`rgb(${s.color[0]},${s.color[1]},${s.color[2]})`, s.name);
    row.onclick = () => { visible[i] = !visible[i]; row.classList.toggle('off', !visible[i]); refreshAllNone(); renderAll(); };
    row.onmouseenter = () => setHighlight(i);       // hovering the text pops its contour
    row.onmouseleave = () => setHighlight(-1);
    structRows[i] = row;
  }
  listEl.appendChild(frag);
  refreshAllNone();
}

main();
