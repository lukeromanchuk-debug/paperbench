// Auto-blur: finds faces (YuNet, MIT) and licence plates (open-image-models YOLOv9-t, MIT) on the device,
// shows them as boxes you can switch off, move or add to, then blurs, pixelates or blocks them out.
// Saving re-encodes the picture, so camera details and GPS location are dropped too.
import { h, baseName, toast } from '../core.js';
import { field, choice, select, checkbox } from '../ui.js';
import { IMG, decode, canvas, encode, natural, drawScaled } from './image.js';

const S = 640;                 // both models look at 640 × 640 squares
const PREVIEW = 1000;          // longest side of the on-screen preview
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* ---------------- worker ---------------- */
let worker = null, seq = 0;
const waiting = new Map();
function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('../autoblur-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    const p = waiting.get(data.id); waiting.delete(data.id);
    if (!p) return;
    data.error ? p.reject(new Error('The detection model failed: ' + data.error)) : p.resolve(data.out);
  };
  worker.onerror = () => stopWorker(new Error('The detection models could not start in this browser.'));
  return worker;
}
function stopWorker(err = new Error('Cancelled')) {
  worker?.terminate(); worker = null;
  for (const p of waiting.values()) p.reject(err);
  waiting.clear();
}
const runModel = (model, px) => new Promise((resolve, reject) => {
  const id = ++seq; waiting.set(id, { resolve, reject });
  getWorker().postMessage({ id, model, px }, [px.buffer]);
});

/* ---------------- detection ---------------- */
/** Scales to look at: the whole picture squeezed into 640 px, then closer looks (in overlapping tiles) for small faces and plates. */
function levels(w, hh, maxSide) {
  const s0 = Math.min(1, S / Math.max(w, hh)), top = Math.min(1, maxSide / Math.max(w, hh));
  const out = [s0];
  for (let s = s0 * 2.5; ; s *= 2.5) {
    if (s >= top) { if (top / out[out.length - 1] > 1.4) out.push(top); break; }
    out.push(s);
  }
  return out;
}
function tilesAt(len) { // start positions of 640-px windows covering [0, len), overlapping by at least 128 px
  if (len <= S) return [0];
  const n = Math.ceil((len - 128) / (S - 128)), step = (len - S) / (n - 1);
  return Array.from({ length: n }, (_, i) => Math.round(i * step));
}
function faceBoxes(out, thr) {
  const res = [];
  for (const st of [8, 16, 32]) {
    const cols = S / st, cls = out['cls_' + st].data, obj = out['obj_' + st].data, bb = out['bbox_' + st].data;
    for (let i = 0; i < cls.length; i++) {
      const sc = Math.sqrt(clamp(cls[i], 0, 1) * clamp(obj[i], 0, 1));
      if (sc < thr) continue;
      const r = Math.floor(i / cols), c = i % cols;
      const cx = (c + bb[i * 4]) * st, cy = (r + bb[i * 4 + 1]) * st, w = Math.exp(bb[i * 4 + 2]) * st, hh = Math.exp(bb[i * 4 + 3]) * st;
      res.push({ x: cx - w / 2, y: cy - hh / 2, w, h: hh, score: sc });
    }
  }
  return res;
}
function plateBoxes(out, thr) {
  const o = Object.values(out)[0], d = o.data, n = o.dims[0], k = o.dims[1], res = [];
  for (let i = 0; i < n; i++) {
    const sc = d[i * k + 6];
    if (sc < thr) continue;
    const x1 = d[i * k + 1], y1 = d[i * k + 2], x2 = d[i * k + 3], y2 = d[i * k + 4];
    res.push({ x: x1, y: y1, w: x2 - x1, h: y2 - y1, score: sc });
  }
  return res;
}
const area = b => b.w * b.h;
function overlap(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x), hh = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  return w > 0 && hh > 0 ? w * hh : 0;
}
/** Merges duplicates from overlapping tiles and scales: the best-scoring box wins and grows to cover close matches. */
function merge(boxes) {
  boxes.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const b of boxes) {
    const m = keep.find(k => { const o = overlap(k, b); return o / Math.min(area(k), area(b)) > 0.5 || o / (area(k) + area(b) - o) > 0.3; });
    if (!m) { keep.push({ ...b }); continue; }
    if (area(b) < area(m) * 2.2 && area(m) < area(b) * 2.2) { // same object seen twice: cover both
      const x2 = Math.max(m.x + m.w, b.x + b.w), y2 = Math.max(m.y + m.h, b.y + b.h);
      m.x = Math.min(m.x, b.x); m.y = Math.min(m.y, b.y); m.w = x2 - m.x; m.h = y2 - m.y;
    }
  }
  return keep;
}
/** Finds faces and plates in a decoded image. Returns boxes in image pixels. */
export async function detect(d, { thorough = false, faces = true, plates = true, progress, alive = () => true } = {}) {
  const thrF = thorough ? 0.5 : 0.68, thrP = thorough ? 0.2 : 0.35;
  // Faces are looked for down to about 10 px across in a 3200-px version of the photo; plates (slower model) in a 1920-px version.
  const lf = faces ? levels(d.w, d.h, 3200) : [], lp = plates ? levels(d.w, d.h, 1920) : [];
  const jobs = [];
  for (const s of [...new Set([...lf, ...lp])].sort((a, b) => a - b)) {
    const W = Math.round(d.w * s), H = Math.round(d.h * s);
    for (const ty of tilesAt(H)) for (const tx of tilesAt(W)) jobs.push({ s, tx, ty, W, H, face: lf.includes(s), plate: lp.includes(s) });
  }
  const c = canvas(S, S), g = c.getContext('2d', { willReadFrequently: true });
  g.imageSmoothingQuality = 'high';
  const found = { face: [], plate: [] };
  for (const [n, j] of jobs.entries()) {
    if (!alive()) throw new Error('Cancelled');
    progress?.(n / jobs.length);
    g.fillStyle = '#727272'; g.fillRect(0, 0, S, S);
    // the window [tx, tx+640) of the image scaled by s
    const sx = j.tx / j.s, sy = j.ty / j.s, sw = Math.min(S, j.W - j.tx) / j.s, sh = Math.min(S, j.H - j.ty) / j.s;
    if (j.s < 0.5) drawScaled(cropOf(d, sx, sy, sw, sh), Math.round(sw), Math.round(sh), Math.round(sw * j.s), Math.round(sh * j.s), g);
    else g.drawImage(d.img, sx, sy, sw, sh, 0, 0, sw * j.s, sh * j.s);
    const px = g.getImageData(0, 0, S, S).data, N = S * S;
    const toSrc = b => ({ x: (b.x + j.tx) / j.s, y: (b.y + j.ty) / j.s, w: b.w / j.s, h: b.h / j.s, score: b.score });
    // a box cut by an inner tile edge is only part of the object; another tile sees it whole
    const inner = b => (j.tx > 0 && b.x < 4) || (j.ty > 0 && b.y < 4) || (j.tx + S < j.W && b.x + b.w > S - 4) || (j.ty + S < j.H && b.y + b.h > S - 4);
    if (j.face) {
      const f = new Float32Array(3 * N);
      for (let i = 0; i < N; i++) { f[i] = px[i * 4 + 2]; f[N + i] = px[i * 4 + 1]; f[2 * N + i] = px[i * 4]; } // BGR, 0–255
      // YuNet is trained on faces of about 10–300 px; bigger ones are left to the coarser scales
      const fb = faceBoxes(await runModel('face', f), thrF).filter(b => !inner(b) && (j.s === lf[0] || Math.max(b.w, b.h) < 330));
      found.face.push(...fb.map(toSrc));
    }
    if (j.plate) {
      const p = new Float32Array(3 * N);
      for (let i = 0; i < N; i++) { p[i] = px[i * 4] / 255; p[N + i] = px[i * 4 + 1] / 255; p[2 * N + i] = px[i * 4 + 2] / 255; }
      found.plate.push(...plateBoxes(await runModel('plate', p), thrP).filter(b => !inner(b)).map(toSrc));
    }
  }
  progress?.(1);
  const fit = b => { b.x = clamp(b.x, 0, d.w); b.y = clamp(b.y, 0, d.h); b.w = clamp(b.w, 1, d.w - b.x); b.h = clamp(b.h, 1, d.h - b.y); return b; };
  return [
    ...merge(found.face).map(b => fit({ ...grow(b, 0.14, 0.28, 0.1), kind: 'face', on: true, score: b.score })),
    ...merge(found.plate).map(b => fit({ ...grow(b, 0.08, 0.15, 0.15), kind: 'plate', on: true, score: b.score })),
  ];
}
const grow = (b, side, top, bottom) => ({ x: b.x - b.w * side, y: b.y - b.h * top, w: b.w * (1 + 2 * side), h: b.h * (1 + top + bottom) });
/** A crop of the source as a canvas, so a big downscale can be done in smooth halving steps. */
function cropOf(d, x, y, w, hh) {
  const c = canvas(w, hh);
  c.getContext('2d').drawImage(d.img, x, y, w, hh, 0, 0, c.width, c.height);
  return c;
}

/* ---------------- hiding ---------------- */
function shape(g, r, kind) {
  g.beginPath();
  if (kind === 'face') g.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
  else if (g.roundRect) g.roundRect(r.x, r.y, r.w, r.h, Math.min(r.w, r.h) * 0.12);
  else g.rect(r.x, r.y, r.w, r.h);
}
/** Hides one region. `src` is drawn at the same scale as the target; r is in target pixels. */
function hide(g, src, r, kind, o) {
  if (r.w < 1 || r.h < 1) return;
  const W = g.canvas.width, H = g.canvas.height;
  g.save();
  shape(g, r, kind);
  if (o.style === 'box') { g.fillStyle = o.color; g.fill(); g.restore(); return; }
  g.clip();
  const big = Math.max(r.w, r.h);
  if (o.style === 'pixel') {
    const cells = Math.round(18 - o.strength * 0.14); // 4 to 17 blocks across
    const cell = Math.max(2, big / cells);
    const t = canvas(Math.max(1, r.w / cell), Math.max(1, r.h / cell));
    t.getContext('2d').drawImage(src, r.x, r.y, r.w, r.h, 0, 0, t.width, t.height);
    g.imageSmoothingEnabled = false; g.drawImage(t, r.x, r.y, r.w, r.h);
  } else {
    const rad = Math.max(2, (0.05 + o.strength / 100 * 0.2) * big);
    const m = Math.ceil(rad * 2);
    const x0 = Math.max(0, Math.floor(r.x - m)), y0 = Math.max(0, Math.floor(r.y - m));
    const x1 = Math.min(W, Math.ceil(r.x + r.w + m)), y1 = Math.min(H, Math.ceil(r.y + r.h + m));
    const t = canvas(x1 - x0, y1 - y0), tg = t.getContext('2d');
    if ('filter' in tg) {
      // pad with stretched edge pixels so the blur does not darken towards the picture's border
      tg.drawImage(src, x0, y0, x1 - x0, y1 - y0, 0, 0, t.width, t.height);
      const u = canvas(t.width, t.height), ug = u.getContext('2d');
      ug.filter = `blur(${rad}px)`; ug.drawImage(t, 0, 0); ug.filter = `blur(${rad / 2}px)`; ug.drawImage(u, 0, 0);
      g.drawImage(u, x0, y0);
    } else { // no canvas filters (older Safari): shrink a lot and stretch back smoothly
      const k = Math.max(2, rad / 1.5);
      const s1 = canvas(t.width / k, t.height / k);
      s1.getContext('2d').drawImage(src, x0, y0, x1 - x0, y1 - y0, 0, 0, s1.width, s1.height);
      g.imageSmoothingQuality = 'high'; g.drawImage(s1, x0, y0, x1 - x0, y1 - y0);
    }
  }
  g.restore();
}
/** Draws the picture with every switched-on box hidden. k: target pixels per image pixel. */
function render(target, src, boxes, o, k) {
  const g = target.getContext('2d');
  g.drawImage(src, 0, 0, target.width, target.height);
  // pixelate and blur sample the untouched picture, so do them from a copy
  const clean = src === target ? null : src;
  for (const b of boxes) if (b.on && wanted(b, o)) hide(g, clean || target, { x: b.x * k, y: b.y * k, w: b.w * k, h: b.h * k }, b.kind, o);
}
const wanted = (b, o) => b.kind === 'manual' || (b.kind === 'face' ? o.faces : o.plates);

/* ---------------- tool ---------------- */
const autoBlur = {
  id: 'auto-blur', cat: 'img-edit', name: 'Auto-blur faces & plates', blurb: 'Find faces and number plates automatically and blur them.',
  iconSvg: '<circle cx="9" cy="9" r="4"/><path d="M2 21c.8-3.6 3.5-6 7-6 2 0 3.7.7 5 2"/><rect x="13" y="16" width="9" height="5" rx="1" stroke-dasharray="2 1.6"/><path d="M15 3h6v6" stroke-dasharray="2 2"/>',
  keywords: 'blur faces license licence number plate privacy anonymize anonymise censor pixelate automatic gdpr people cars',
  accept: IMG, multiple: true, pickLabel: 'Choose photos', localOnly: true, wideMain: true,
  note: 'Faces and number plates are found by small AI models that run on your device. Your photos are never uploaded.',
  async setup(ctx) {
    const files = ctx.files;
    const o = { faces: true, plates: true, thorough: false, style: 'blur', strength: 60, color: '#000000', fmt: 'same' };
    const items = files.map(file => ({ file, d: null, boxes: null, busy: null }));
    let cur = 0, view = null, base = null, k = 1;

    const stage = h('div', { class: 'ab-stage' });
    const layer = h('div', { class: 'ab-layer' });
    const info = h('p', { class: 'muted ab-info' }, 'Looking for faces and plates…');
    const nav = h('div', { class: 'ab-nav', hidden: files.length < 2 });
    const counts = h('p', { class: 'ab-counts' });
    ctx.main.append(h('div', { class: 'panel' }, nav, info, h('div', { class: 'ab-wrap' }, stage), counts,
      h('p', { class: 'muted' }, 'Click a box to switch it off or on. Drag a box to move it, or drag its corner to resize. Drag on the picture to add your own box.')));

    const thumbs = files.map((f, i) => h('button', { type: 'button', class: 'ab-thumb', 'aria-label': `Photo ${i + 1}: ${f.name}`, onclick: () => show(i) }, h('span', { class: 'ab-n' }, String(i + 1))));
    nav.append(h('div', { class: 'ab-thumbs' }, thumbs));

    async function load(it) {
      it.d ||= await decode(it.file);
      return it.d;
    }
    function find(it, progress) {
      return it.busy ||= (async () => {
        const d = await load(it);
        const found = await detect(d, { thorough: o.thorough, progress, alive: ctx.alive });
        const manual = (it.boxes || it.keep || []).filter(b => b.kind === 'manual');
        it.boxes = [...found, ...manual];
        updThumb(items.indexOf(it));
        return it.boxes;
      })().finally(() => { it.busy = null; });
    }
    const count = it => {
      const on = (it.boxes || []).filter(b => b.on && wanted(b, o));
      return { faces: on.filter(b => b.kind === 'face').length, plates: on.filter(b => b.kind === 'plate').length, manual: on.filter(b => b.kind === 'manual').length, all: on.length };
    };
    function updThumb(i) {
      const it = items[i], t = thumbs[i];
      t.classList.toggle('cur', i === cur);
      const n = it.boxes ? count(it).all : null;
      t.dataset.count = n == null ? '…' : String(n);
    }
    const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`;
    function describe() {
      const it = items[cur];
      if (!it.boxes) return;
      const all = it.boxes;
      const f = all.filter(b => b.kind === 'face'), p = all.filter(b => b.kind === 'plate');
      const parts = [];
      if (o.faces) parts.push(plural(f.length, 'face'));
      if (o.plates) parts.push(plural(p.length, 'number plate'));
      info.textContent = (files.length > 1 ? `Photo ${cur + 1} of ${files.length}: ` : '') + (parts.length ? 'found ' + parts.join(' and ') + '.' : 'automatic finding is off.') +
        (!f.length && !p.length && (o.faces || o.plates) ? ' Drag over anything you want hidden.' : '');
      const c = count(it);
      counts.textContent = c.all ? `${plural(c.all, 'area')} will be hidden.` : 'Nothing will be hidden yet.';
      ctx.setReady(true);
      items.forEach((_, i) => updThumb(i));
    }
    function draw() {
      const it = items[cur];
      if (!view || !it.boxes) return;
      render(view, base, it.boxes, o, k);
      layer.replaceChildren(...it.boxes.map(b => boxEl(it, b)).filter(Boolean));
      describe();
    }
    function boxEl(it, b) {
      if (!wanted(b, o)) return null;
      const d = it.d;
      const el = h('div', { class: `ab-box ${b.kind}${b.on ? '' : ' off'}`, role: 'button', tabindex: 0, 'aria-pressed': String(b.on),
        title: b.on ? 'Hidden. Click to show this area.' : 'Shown. Click to hide this area.',
        'aria-label': (b.kind === 'face' ? 'Face' : b.kind === 'plate' ? 'Number plate' : 'Your box') + (b.on ? ', hidden' : ', not hidden'),
        style: { left: b.x / d.w * 100 + '%', top: b.y / d.h * 100 + '%', width: b.w / d.w * 100 + '%', height: b.h / d.h * 100 + '%' } },
      h('button', { type: 'button', class: 'ab-del', 'aria-label': 'Remove box', title: 'Remove box', onclick: e => { e.stopPropagation(); it.boxes.splice(it.boxes.indexOf(b), 1); draw(); } }, '×'),
      h('span', { class: 'ab-grip', 'aria-hidden': 'true' }));
      el.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); b.on = !b.on; draw(); } if (e.key === 'Delete' || e.key === 'Backspace') { it.boxes.splice(it.boxes.indexOf(b), 1); draw(); } });
      el.addEventListener('pointerdown', e => {
        if (e.target.closest('.ab-del')) return;
        e.preventDefault(); e.stopPropagation();
        const r = stage.getBoundingClientRect(), sc = d.w / r.width;
        const resize = e.target.classList.contains('ab-grip');
        const start = { x: e.clientX, y: e.clientY, b: { ...b } };
        let moved = false;
        const mv = ev => {
          const dx = (ev.clientX - start.x) * sc, dy = (ev.clientY - start.y) * sc;
          if (!moved && Math.hypot(ev.clientX - start.x, ev.clientY - start.y) < 4) return;
          moved = true;
          if (resize) { b.w = clamp(start.b.w + dx, 6, d.w - b.x); b.h = clamp(start.b.h + dy, 6, d.h - b.y); }
          else { b.x = clamp(start.b.x + dx, 0, d.w - b.w); b.y = clamp(start.b.y + dy, 0, d.h - b.h); }
          Object.assign(el.style, { left: b.x / d.w * 100 + '%', top: b.y / d.h * 100 + '%', width: b.w / d.w * 100 + '%', height: b.h / d.h * 100 + '%' });
          render(view, base, it.boxes, o, k);
        };
        const up = () => {
          window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up);
          if (!moved) b.on = !b.on; else b.on = true;
          draw();
        };
        window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
      });
      return el;
    }
    // drag on the picture to add a box
    stage.addEventListener('pointerdown', e => {
      const it = items[cur];
      if (!it.boxes || e.target.closest('.ab-box')) return;
      e.preventDefault();
      const d = it.d, r = stage.getBoundingClientRect();
      const fx = x => clamp((x - r.left) / r.width, 0, 1) * d.w, fy = y => clamp((y - r.top) / r.height, 0, 1) * d.h;
      const sx = fx(e.clientX), sy = fy(e.clientY);
      const b = { x: sx, y: sy, w: 0, h: 0, kind: 'manual', on: true };
      it.boxes.push(b);
      const ghost = h('div', { class: 'ab-box manual' });
      layer.append(ghost);
      const mv = ev => {
        const x = fx(ev.clientX), y = fy(ev.clientY);
        b.x = Math.min(sx, x); b.y = Math.min(sy, y); b.w = Math.abs(x - sx); b.h = Math.abs(y - sy);
        Object.assign(ghost.style, { left: b.x / d.w * 100 + '%', top: b.y / d.h * 100 + '%', width: b.w / d.w * 100 + '%', height: b.h / d.h * 100 + '%' });
        render(view, base, it.boxes, o, k);
      };
      const up = () => {
        window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up);
        if (b.w * k < 6 || b.h * k < 6) it.boxes.splice(it.boxes.indexOf(b), 1);
        draw();
      };
      window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
    });

    async function show(i) {
      cur = i;
      const it = items[i];
      items.forEach((_, j) => updThumb(j));
      info.textContent = 'Opening the photo…';
      const d = await load(it);
      if (cur !== i || !ctx.alive()) return;
      k = Math.min(1, PREVIEW / Math.max(d.w, d.h));
      base = canvas(d.w * k, d.h * k);
      drawScaled(d.img, d.w, d.h, base.width, base.height, base.getContext('2d'));
      view = canvas(base.width, base.height);
      view.getContext('2d').drawImage(base, 0, 0);
      view.className = 'ab-view';
      stage.replaceChildren(view, layer);
      layer.replaceChildren();
      if (!it.boxes) {
        info.textContent = 'Looking for faces and plates…';
        try {
          await find(it, p => { if (cur === i) info.textContent = `Looking for faces and plates… ${Math.round(p * 100)}%`; });
        } catch (e) {
          if (!ctx.alive()) return;
          console.error(e);
          it.boxes ||= [];
          info.textContent = e.message === 'Cancelled' ? '' : 'Automatic finding could not run in this browser. You can still drag over areas to hide them.';
        }
      }
      if (cur === i && ctx.alive()) draw();
    }

    const prevNext = h('div', { class: 'ab-pn' },
      h('button', { type: 'button', class: 'btn ghost sm', onclick: () => show((cur - 1 + files.length) % files.length) }, '← Previous'),
      h('button', { type: 'button', class: 'btn ghost sm', onclick: () => show((cur + 1) % files.length) }, 'Next →'));
    nav.append(prevNext);

    const colorWrap = h('div', { hidden: true }, field('Colour', h('input', { type: 'color', class: 'input color', value: o.color, oninput: e => { o.color = e.target.value; draw(); } })));
    const strengthWrap = field('Strength', h('input', { type: 'range', min: 10, max: 100, value: o.strength, 'aria-label': 'Strength', oninput: e => { o.strength = +e.target.value; draw(); } }));
    const fmts = [['same', 'Same as the original'], ['jpg', 'JPG'], ['png', 'PNG'], ['webp', 'WebP']];
    ctx.side.append(
      h('h3', { class: 'side-sub' }, 'Find'),
      checkbox('Faces', o.faces, v => { o.faces = v; draw(); }),
      checkbox('Number plates', o.plates, v => { o.plates = v; draw(); }),
      field('Search', select([['normal', 'Normal'], ['thorough', 'Thorough (finds more)']], 'normal', async v => {
        o.thorough = v === 'thorough';
        for (const it of items) if (it.boxes) { it.keep = it.boxes.filter(b => b.kind === 'manual'); it.boxes = null; }
        await show(cur);
      }), 'Thorough can also mark things that are not faces. Click those boxes to switch them off.'),
      h('h3', { class: 'side-sub' }, 'Hide with'),
      choice('ab-style', [{ value: 'blur', label: 'Blur' }, { value: 'pixel', label: 'Pixelate' }, { value: 'box', label: 'Solid box', desc: 'Nothing can be recovered.' }], o.style, v => {
        o.style = v; colorWrap.hidden = v !== 'box'; strengthWrap.hidden = v === 'box'; draw();
      }),
      strengthWrap, colorWrap,
      field('Save as', select(fmts, 'same', v => (o.fmt = v)), 'Camera details and GPS location are removed.'));

    ctx.setReady(false, 'Looking for faces and plates…');
    // the first photo is shown straight away; the rest are checked one by one in the background
    show(0).then(async () => {
      for (const [i, it] of items.entries()) {
        if (!ctx.alive()) return;
        if (it.boxes) continue;
        await find(it).catch(() => {});
        if (i !== cur && it.d) { it.d.close?.(); it.d = null; }
      }
    });

    ctx.action(async () => {
      const res = [];
      let total = 0;
      for (const [i, it] of items.entries()) {
        const tag = files.length > 1 ? `Photo ${i + 1} of ${files.length}: ` : '';
        if (!it.boxes) {
          try { await find(it, p => ctx.progress(`${tag}looking for faces and plates… ${Math.round(p * 100)}%`, (i + p * 0.8) / files.length)); }
          catch (e) { if (!ctx.alive()) return null; throw e; }
        }
        ctx.progress(`${tag}hiding…`, (i + 0.85) / files.length);
        const d = await load(it);
        const c = canvas(d.w, d.h);
        const src = canvas(d.w, d.h); src.getContext('2d').drawImage(d.img, 0, 0);
        render(c, src, it.boxes, o, 1);
        src.width = src.height = 0;
        total += count(it).all;
        const fmt = o.fmt === 'same' ? natural(it.file) : o.fmt;
        res.push({ name: `${baseName(it.file.name)}-blurred.${fmt}`, blob: await encode(c, fmt, 0.92) });
        c.width = c.height = 0;
        if (i !== cur) { it.d?.close?.(); it.d = null; }
      }
      return { files: res, zipName: 'blurred-photos', note: `${total} area${total === 1 ? '' : 's'} hidden. Camera details and location were removed.` };
    }, 'Blur and save');
  },
};

export const css = `
.ab-wrap { display: grid; place-items: center }
.ab-stage { position: relative; display: inline-block; line-height: 0; max-width: 100%; touch-action: none; cursor: crosshair; user-select: none; -webkit-user-select: none; box-shadow: 0 2px 14px rgb(0 0 0 / .18) }
.ab-view { display: block; max-width: 100%; height: auto; max-height: 72vh; width: auto }
.ab-layer { position: absolute; inset: 0 }
.ab-box { position: absolute; border: 2px solid #ff5b35; border-radius: 4px; cursor: pointer; box-shadow: 0 0 0 1px rgb(0 0 0 / .35); touch-action: none }
.ab-box.face { border-radius: 50%; border-color: #ffd23f }
.ab-box.plate { border-color: #3fc1ff }
.ab-box.manual { border-color: #ff5b35 }
.ab-box.off { border-style: dashed; opacity: .75; background: rgb(255 255 255 / .08) }
.ab-box:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px }
.ab-del { position: absolute; top: -11px; right: -11px; width: 22px; height: 22px; border-radius: 50%; border: 0; background: #12201b; color: #fff; font: 700 15px/22px Inter, system-ui, sans-serif; padding: 0; cursor: pointer; display: none; box-shadow: 0 1px 4px rgb(0 0 0 / .4) }
.ab-box.face .ab-del { top: 4%; right: 4% }
.ab-grip { position: absolute; right: -6px; bottom: -6px; width: 14px; height: 14px; border-radius: 3px; background: #fff; border: 2px solid currentColor; color: #12201b; cursor: nwse-resize; display: none }
.ab-box.face .ab-grip { right: 8%; bottom: 8% }
.ab-box:hover .ab-del, .ab-box:hover .ab-grip, .ab-box:focus-within .ab-del, .ab-box:focus-within .ab-grip { display: block }
@media (hover: none) { .ab-del, .ab-grip { display: block } }
.ab-info { margin: 0 0 10px }
.ab-counts { margin: 10px 0 2px; font-weight: 600 }
.ab-nav { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin-bottom: 10px }
.ab-thumbs { display: flex; flex-wrap: wrap; gap: 6px }
.ab-thumb { position: relative; min-width: 38px; height: 32px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); font: inherit; font-weight: 600; cursor: pointer; color: var(--ink); padding: 0 8px }
.ab-thumb.cur { border-color: var(--ink); box-shadow: inset 0 0 0 1px var(--ink) }
.ab-thumb::after { content: attr(data-count); position: absolute; top: -7px; right: -7px; min-width: 18px; height: 18px; border-radius: 9px; background: var(--accent); color: #fff; font-size: 11px; line-height: 18px; padding: 0 4px }
.ab-thumb[data-count="…"]::after { background: var(--muted) }
.ab-pn { display: flex; gap: 8px }
`;

export const tools = [autoBlur];
