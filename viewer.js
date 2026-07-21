/* Static 3-plane CT atlas viewer.
   Offline (preprocess.py) we baked: axial bone-windowed images + per-plane contour
   polylines. At runtime we assemble the 3D volume once from the axial images, then
   reslice coronal/sagittal on the fly (~80k-pixel copy per frame) and stroke the
   precomputed contours for whichever plane. Rendering is on demand, so it's idle-cheap. */

const DATA = 'data/';
let M, C;                 // manifest, contours
let vol = null;           // Uint8Array volume, index (z*ny + y)*nx + x
let volReady = false;
let nx, ny, nz, sx, sy, sz;
let cx, cy, cz;           // current voxel (crosshair) position
let visible = [];         // per-structure bool
let showCross = true, fill = false;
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
    `${nz}×${ny}×${nx} · ${sx.toFixed(2)}×${sy.toFixed(2)}×${sz.toFixed(2)} mm`;

  // wire each pane's canvas + offscreen reslice buffer
  document.querySelectorAll('.pane').forEach(el => {
    const P = PANES[el.dataset.pane];
    P.el = el;
    P.canvas = el.querySelector('canvas');
    P.ctx = P.canvas.getContext('2d', { alpha: false });
    P.tag = el.querySelector('.tag');
    P.off = document.createElement('canvas');
    P.offctx = P.off.getContext('2d');
    installPaneEvents(P);
  });

  buildStructureList();
  installGlobalControls();
  vol = new Uint8Array(nz * ny * nx);
  resizeAll();
  await assembleVolume();     // fills vol, renders as it goes
}

/* ---------- assemble the volume from the axial images ----------
   Slices are fetched+decoded in parallel (a pool of workers) rather than serially,
   so the load cost is one batch of round-trips (~1 s over the network) instead of
   120 of them in series (~10 s). The drawImage->getImageData->copy block has no
   await inside it, so workers sharing one scratch canvas can't interleave. */
async function assembleVolume() {
  const ext = M.imageExt || 'webp';
  const url = i => `${DATA}slices/${String(i).padStart(3, '0')}.${ext}`;
  const scratch = document.createElement('canvas');
  scratch.width = nx; scratch.height = ny;
  const sctx = scratch.getContext('2d', { willReadFrequently: true });

  let done = 0, next = 0;
  const CONCURRENCY = Math.min(24, nz);
  async function worker() {
    while (next < nz) {
      const i = next++;
      try {
        const res = await fetch(url(i));
        const bmp = await createImageBitmap(await res.blob());
        sctx.drawImage(bmp, 0, 0);
        bmp.close();
        const d = sctx.getImageData(0, 0, nx, ny).data;
        const base = i * ny * nx;
        for (let p = 0; p < ny * nx; p++) vol[base + p] = d[p * 4];
      } catch (_) { /* missing slice -> stays 0 */ }
      done++;
      barEl.style.width = (100 * done / nz) + '%';
      if (i === cz) drawPane(PANES.axial);
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  volReady = true;
  boot.style.display = 'none';
  renderAll();
}

/* ---------- reslice one plane into its offscreen buffer ---------- */
function reslice(P) {
  const w = P.w(), h = P.h();
  if (P.off.width !== w || P.off.height !== h) { P.off.width = w; P.off.height = h; P.img = null; }
  if (!P.img) P.img = P.offctx.createImageData(w, h);
  const d = P.img.data;

  if (P.key === 'axial') {
    const base = cz * ny * nx;
    for (let p = 0; p < w * h; p++) { const v = vol[base + p], o = p * 4; d[o] = d[o+1] = d[o+2] = v; d[o+3] = 255; }
  } else if (P.key === 'coronal') {          // fixed y = cy; rows = z (flipped), cols = x
    for (let r = 0; r < h; r++) {
      const z = nz - 1 - r, rb = (z * ny + cy) * nx;
      for (let x = 0; x < w; x++) { const v = vol[rb + x], o = (r * w + x) * 4; d[o] = d[o+1] = d[o+2] = v; d[o+3] = 255; }
    }
  } else {                                    // sagittal: fixed x = cx; rows = z (flipped), cols = y
    for (let r = 0; r < h; r++) {
      const z = nz - 1 - r;
      for (let y = 0; y < w; y++) { const v = vol[(z * ny + y) * nx + cx], o = (r * w + y) * 4; d[o] = d[o+1] = d[o+2] = v; d[o+3] = 255; }
    }
  }
  P.offctx.putImageData(P.img, 0, 0);
}

/* ---------- fit + draw one pane ---------- */
function fitOf(P) {
  const cw = P.canvas.width, ch = P.canvas.height;
  const physW = P.w() * P.sw(), physH = P.h() * P.sh();
  const scale = Math.min(cw / physW, ch / physH);
  return { scale, sxp: P.sw() * scale, syp: P.sh() * scale,
           ox: (cw - physW * scale) / 2, oy: (ch - physH * scale) / 2, cw, ch };
}

function drawPane(P) {
  const ctx = P.ctx, f = fitOf(P);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, f.cw, f.ch);

  const ready = volReady || P.key === 'axial';
  if (ready) {
    reslice(P);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(P.off, 0, 0, P.w(), P.h(), f.ox, f.oy, P.w() * f.sxp, P.h() * f.syp);
  }

  // contours for this plane's current slice
  const list = P.key === 'axial' ? C.axial[cz]
             : P.key === 'coronal' ? C.coronal[cy]
             : C.sagittal[cx];
  if (list) {
    const lw = 1.5;
    for (const poly of list) {
      if (!visible[poly.s]) continue;
      const col = M.structures[poly.s].color, p = poly.p;
      ctx.beginPath();
      ctx.moveTo(f.ox + p[0] * f.sxp, f.oy + rowOf(P, p[1]) * f.syp);
      for (let k = 2; k < p.length; k += 2) ctx.lineTo(f.ox + p[k] * f.sxp, f.oy + rowOf(P, p[k + 1]) * f.syp);
      ctx.closePath();
      if (fill) { ctx.fillStyle = `rgba(${col[0]},${col[1]},${col[2]},0.18)`; ctx.fill(); }
      ctx.lineWidth = lw;
      ctx.strokeStyle = `rgb(${col[0]},${col[1]},${col[2]})`;
      ctx.stroke();
    }
  }

  if (showCross && ready) drawCrosshair(P, f);
  P.tag.textContent = `${P.key[0].toUpperCase()}${P.key.slice(1)}  ${fixedIndex(P) + 1}/${depthOf(P)}`;
}

// vertical position (display row) of a stored contour's second coord
function rowOf(P, b) { return P.flipZ ? (nz - 1 - b) : b; }
function depthOf(P) { return P.key === 'axial' ? nz : P.key === 'coronal' ? ny : nx; }
function fixedIndex(P) { return P.key === 'axial' ? cz : P.key === 'coronal' ? cy : cx; }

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

/* ---------- interaction ---------- */
function installPaneEvents(P) {
  const cv = P.canvas;
  cv.addEventListener('pointerenter', () => { hovered = P.key; });

  cv.addEventListener('wheel', e => {
    e.preventDefault();
    scrollPane(P, e.deltaY > 0 ? 1 : -1);
  }, { passive: false });

  let dragging = false;
  const pick = e => {
    const rect = cv.getBoundingClientRect();
    const f = fitOf(P);
    const px = (e.clientX - rect.left) * dpr, py = (e.clientY - rect.top) * dpr;
    const a = Math.round((px - f.ox) / f.sxp);      // horizontal voxel
    const rrow = (py - f.oy) / f.syp;               // display row
    const b = Math.round(P.flipZ ? (nz - 1 - rrow) : rrow);  // vertical voxel (z or y)
    setCrosshair(P, a, b);
  };
  cv.addEventListener('pointerdown', e => { dragging = true; cv.setPointerCapture(e.pointerId); pick(e); });
  cv.addEventListener('pointermove', e => { if (dragging) pick(e); });
  cv.addEventListener('pointerup', () => { dragging = false; });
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
  document.getElementById('crossChk').onchange = e => { showCross = e.target.checked; renderAll(); };
  document.getElementById('fillChk').onchange = e => { fill = e.target.checked; renderAll(); };
  window.addEventListener('resize', () => { dpr = Math.min(window.devicePixelRatio || 1, 2); resizeAll(); });
}

function resizeAll() {
  for (const k in PANES) {
    const P = PANES[k];
    P.canvas.width = Math.max(1, Math.round(P.el.clientWidth * dpr));
    P.canvas.height = Math.max(1, Math.round(P.el.clientHeight * dpr));
  }
  renderAll();
}

/* ---------- structure list ---------- */
function buildStructureList() {
  const listEl = document.getElementById('list');
  const frag = document.createDocumentFragment();
  M.structures.forEach((s, i) => {
    const row = document.createElement('label');
    row.className = 'row';
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = true;
    cb.onchange = () => { visible[i] = cb.checked; row.classList.toggle('off', !cb.checked); renderAll(); };
    const sw = document.createElement('span');
    sw.className = 'sw';
    sw.style.background = `rgb(${s.color[0]},${s.color[1]},${s.color[2]})`;
    const name = document.createElement('span');
    name.textContent = s.name;
    row.append(cb, sw, name);
    row._cb = cb;
    frag.appendChild(row);
  });
  listEl.appendChild(frag);
  const setAll = v => {
    listEl.querySelectorAll('.row').forEach((row, i) => { row._cb.checked = v; visible[i] = v; row.classList.toggle('off', !v); });
    renderAll();
  };
  document.getElementById('allBtn').onclick = () => setAll(true);
  document.getElementById('noneBtn').onclick = () => setAll(false);
}

main();
