// Upscale image: enlarges photos 2× or 4× with Real-ESRGAN (realesr-general-x4v3, BSD-3), run on the device.
// The image is processed in overlapping tiles by a worker, so large pictures fit in memory and the page stays responsive.
import { h, baseName, fmtSize } from '../core.js';
import { field, select } from '../ui.js';
import { IMG, decode, canvas, encode, natural } from './image.js';

const TILE = 160, PAD = 12;          // input pixels per tile, and the overlap that hides tile edges
const MAX_OUT = 40e6;                // largest result, in pixels (about 6300 × 6300)
const MAX_IN = 4e6;                  // larger inputs would take far too long on a phone or laptop

let worker = null, seq = 0;
const waiting = new Map();
function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('../upscale-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = ({ data }) => {
    const p = waiting.get(data.id); waiting.delete(data.id);
    if (!p) return;
    data.error ? p.reject(new Error('The upscaling model failed: ' + data.error)) : p.resolve(data.out);
  };
  worker.onerror = () => stopWorker(new Error('The upscaling model could not start in this browser.'));
  return worker;
}
function stopWorker(err = new Error('Cancelled')) {
  worker?.terminate(); worker = null;
  for (const p of waiting.values()) p.reject(err);
  waiting.clear();
}
const runTile = (px, w, hh) => new Promise((resolve, reject) => {
  const id = ++seq; waiting.set(id, { resolve, reject });
  getWorker().postMessage({ id, px, w, h: hh }, [px.buffer]);
});

/** Upscales one region of the source 4× and returns it as a canvas. */
async function upTile(g, x, y, w, hh) {
  const src = g.getImageData(x, y, w, hh).data, n = w * hh, px = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) { px[i] = src[i * 4] / 255; px[n + i] = src[i * 4 + 1] / 255; px[2 * n + i] = src[i * 4 + 2] / 255; }
  const y4 = await runTile(px, w, hh);
  const W = w * 4, H = hh * 4, N = W * H, c = canvas(W, H), cg = c.getContext('2d'), im = cg.createImageData(W, H), d = im.data;
  for (let i = 0; i < N; i++) { d[i * 4] = y4[i] * 255; d[i * 4 + 1] = y4[N + i] * 255; d[i * 4 + 2] = y4[2 * N + i] * 255; d[i * 4 + 3] = 255; }
  cg.putImageData(im, 0, 0);
  return c;
}
function tilesFor(w, hh) {
  const out = [];
  for (let y = 0; y < hh; y += TILE) for (let x = 0; x < w; x += TILE) {
    const tw = Math.min(TILE, w - x), th = Math.min(TILE, hh - y);
    const rx = Math.max(0, x - PAD), ry = Math.max(0, y - PAD);
    out.push({ x, y, tw, th, rx, ry, rw: Math.min(w, x + tw + PAD) - rx, rh: Math.min(hh, y + th + PAD) - ry });
  }
  return out;
}
const work = tiles => tiles.reduce((s, t) => s + t.rw * t.rh, 0);

/** The picture on a canvas the model reads from. Transparent areas are filled with the picture's average
 *  colour, so edges don't pick up a dark fringe from the black hidden behind them. */
function sourceOf(d) {
  const c = canvas(d.w, d.h), g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(d.img, 0, 0);
  const id = g.getImageData(0, 0, d.w, d.h), a = id.data;
  let r = 0, gr = 0, b = 0, n = 0, clear = false;
  for (let i = 0; i < a.length; i += 4) if (a[i + 3] > 250) { r += a[i]; gr += a[i + 1]; b += a[i + 2]; n++; } else clear = true;
  if (!clear) return { c, g, clear };
  const plain = canvas(d.w, d.h), pg = plain.getContext('2d');
  pg.drawImage(d.img, 0, 0);
  g.fillStyle = n ? `rgb(${r / n | 0},${gr / n | 0},${b / n | 0})` : '#808080';
  g.fillRect(0, 0, d.w, d.h); g.drawImage(d.img, 0, 0);
  return { c: plain, g, clear };
}

/** The whole picture, `scale` times larger. */
async function upscale(d, scale, { progress, alive, transparent }) {
  const { c: src, g, clear } = sourceOf(d);
  const out = canvas(d.w * scale, d.h * scale), og = out.getContext('2d');
  og.imageSmoothingQuality = 'high';
  const tiles = tilesFor(d.w, d.h), total = work(tiles);
  let done = 0;
  for (const t of tiles) {
    if (!alive()) { stopWorker(); throw new Error('Cancelled'); }
    const t4 = await upTile(g, t.rx, t.ry, t.rw, t.rh);
    og.drawImage(t4, (t.x - t.rx) * 4, (t.y - t.ry) * 4, t.tw * 4, t.th * 4, t.x * scale, t.y * scale, t.tw * scale, t.th * scale);
    done += t.rw * t.rh;
    progress(done / total);
  }
  if (transparent && clear) { // the model sees colour only; transparency is enlarged smoothly
    og.globalCompositeOperation = 'destination-in';
    og.drawImage(src, 0, 0, out.width, out.height);
    og.globalCompositeOperation = 'source-over';
  }
  return out;
}

const fmtMinutes = s => s < 50 ? 'under a minute' : s < 90 ? 'about a minute' : `about ${Math.round(s / 60)} minutes`;

const upscaleImage = {
  id: 'upscale-image', cat: 'img-edit', icon: 'upscale', name: 'Upscale image', blurb: 'Enlarge small or blurry photos 2× or 4× with AI.',
  keywords: 'upscale enlarge enhance super resolution ai increase resolution sharpen bigger hd 4k blurry photo', accept: IMG, multiple: true,
  pickLabel: 'Choose images', localOnly: true,
  note: 'Runs an AI model on your device. Works best on photos; it takes from a few seconds to a few minutes depending on the size.',
  async setup(ctx) {
    const files = ctx.files;
    const d = await decode(files[0]);
    if (d.w * d.h > MAX_IN) {
      d.close();
      throw new Error(`"${files[0].name}" is already ${d.w}×${d.h}. Upscaling works on images up to about 4 megapixels, which is what it's for: small or low-resolution pictures.`);
    }
    const o = { scale: d.w * d.h * 16 <= MAX_OUT ? 4 : 2, fmt: 'same' };
    const { g } = sourceOf(d);

    /* detail comparison: the same small area enlarged normally and with AI */
    const R = Math.min(128, d.w, d.h);
    let focus = { x: Math.max(0, Math.round(d.w / 2 - R / 2)), y: Math.max(0, Math.round(d.h / 2 - R / 2)) };
    const k = Math.min(1, 520 / Math.max(d.w, d.h));
    const over = canvas(d.w * k, d.h * k);
    const drawOver = () => {
      const og = over.getContext('2d'); og.imageSmoothingQuality = 'high';
      og.drawImage(d.img, 0, 0, over.width, over.height);
      og.strokeStyle = '#fff'; og.lineWidth = 3; og.strokeRect(focus.x * k, focus.y * k, R * k, R * k);
      og.strokeStyle = '#ff5a36'; og.lineWidth = 1.5; og.strokeRect(focus.x * k, focus.y * k, R * k, R * k);
    };
    const plain = canvas(1, 1), ai = canvas(1, 1);
    const status = h('p', { class: 'muted' }, 'Upscaling a detail to compare…');
    const estimate = h('p', { class: 'muted' });
    let ai4 = null, rate = 0, busy = 0;
    const paint = () => {
      const S = R * o.scale;
      for (const c of [plain, ai]) { c.width = S; c.height = S; }
      const pg = plain.getContext('2d'); pg.imageSmoothingQuality = 'high';
      pg.drawImage(d.img, focus.x, focus.y, R, R, 0, 0, S, S);
      if (ai4) { const ag = ai.getContext('2d'); ag.imageSmoothingQuality = 'high'; ag.drawImage(ai4, 0, 0, S, S); }
      const t = rate && work(tilesFor(d.w, d.h)) * rate / 1000;
      const each = files.length > 1 ? ' for this image' : '';
      estimate.textContent = rate ? `Result: ${d.w * o.scale} × ${d.h * o.scale} pixels. Time${each}: ${fmtMinutes(t)} on this computer.` : '';
    };
    const detail = async () => {
      const mine = ++busy;
      status.textContent = 'Upscaling a detail to compare…';
      const rx = Math.max(0, focus.x - PAD), ry = Math.max(0, focus.y - PAD);
      const rw = Math.min(d.w, focus.x + R + PAD) - rx, rh = Math.min(d.h, focus.y + R + PAD) - ry;
      const t0 = performance.now();
      const t4 = await upTile(g, rx, ry, rw, rh);
      if (mine !== busy || !ctx.alive()) return;
      if (!rate) rate = (performance.now() - t0) / (rw * rh) * 0.85; // the first run includes loading the model
      else rate = (performance.now() - t0) / (rw * rh);
      ai4 = canvas(R * 4, R * 4);
      ai4.getContext('2d').drawImage(t4, (focus.x - rx) * 4, (focus.y - ry) * 4, R * 4, R * 4, 0, 0, R * 4, R * 4);
      status.textContent = files.length > 1 ? `A detail of the first of ${files.length} images. Click the picture to look at another part.` : 'Click the picture to compare another part.';
      paint();
    };
    over.addEventListener('click', e => {
      const r = over.getBoundingClientRect();
      const cx = (e.clientX - r.left) / r.width * d.w, cy = (e.clientY - r.top) / r.height * d.h;
      focus = { x: Math.round(Math.min(d.w - R, Math.max(0, cx - R / 2))), y: Math.round(Math.min(d.h - R, Math.max(0, cy - R / 2))) };
      drawOver(); ai4 = null; paint(); detail().catch(err => { status.textContent = err.message; });
    });
    drawOver();
    ctx.main.append(
      h('div', { class: 'panel up-over' }, over),
      h('div', { class: 'panel' }, h('div', { class: 'bg-compare up-compare' },
        h('figure', {}, h('div', { class: 'bg-pane' }, plain), h('figcaption', {}, 'Enlarged normally')),
        h('figure', {}, h('div', { class: 'bg-pane' }, ai), h('figcaption', {}, 'Upscaled with AI'))), status));

    const fits = s => d.w * d.h * s * s <= MAX_OUT;
    ctx.side.append(
      field('Make it', select([['2', '2× larger'], ['4', '4× larger']].filter(([s]) => fits(+s) || s === '2'), String(o.scale), v => { o.scale = +v; paint(); })),
      field('Save as', select([['same', 'Same as the original'], ['png', 'PNG (best quality)'], ['jpg', 'JPG (smaller file)'], ['webp', 'WebP (smallest)']], o.fmt, v => (o.fmt = v))),
      estimate,
      h('p', { class: 'muted' }, 'Best for photos. Text, logos and drawings come out smooth, but can look slightly painted.'));
    paint();
    ctx.setReady(false, 'Loading the AI model (4.6 MB)…');
    try { await detail(); } catch (e) { console.error(e); status.textContent = e.message; ctx.setReady(false, e.message); return; }
    ctx.setReady(true);

    ctx.action(async () => {
      const res = [];
      for (const [i, f] of files.entries()) {
        const di = i === 0 ? d : await decode(f);
        if (di.w * di.h > MAX_IN) { res.push(null); continue; }
        const s = di.w * di.h * o.scale * o.scale <= MAX_OUT ? o.scale : 2;
        const pre = files.length > 1 ? `${f.name} (${i + 1} of ${files.length}): ` : '';
        const c = await upscale(di, s, { alive: ctx.alive, transparent: true, progress: p => ctx.progress(`${pre}upscaling… ${Math.round(p * 100)}%`, (i + p * 0.95) / files.length) });
        ctx.progress(`${pre}saving…`, (i + 0.97) / files.length);
        const fmt = o.fmt === 'same' ? natural(f) : o.fmt;
        res.push({ name: `${baseName(f.name)}-${s}x.${fmt}`, blob: await encode(c, fmt, 0.92) });
        if (i > 0) di.close?.();
      }
      const ok = res.filter(Boolean), skipped = res.length - ok.length;
      if (!ok.length) throw new Error('These images are too large to upscale.');
      const total = ok.reduce((s, r) => s + r.blob.size, 0);
      return { files: ok, zipName: 'upscaled', note: `${ok.length > 1 ? ok.length + ' images, ' : ''}${fmtSize(total)}${skipped ? ` · ${skipped} skipped because ${skipped > 1 ? 'they were' : 'it was'} already large` : ''}` };
    }, 'Upscale');
  },
};

export const tools = [upscaleImage];
