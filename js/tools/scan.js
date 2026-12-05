// Scan to PDF: turns phone photos of paper into a clean PDF. Finds the page's corners (adjustable),
// straightens it, evens out lighting and shadows, and can add searchable text. Everything runs on the device.
import { h, L, CDN, toast } from '../core.js';
import { field, choice, select, checkbox, dropzone, svg } from '../ui.js';
import { IMG, decode, canvas, drawScaled } from './image.js';
import { detectQuad, makePage, pageSize } from '../scan-worker.js';

const MID = 1200;            // working copy used for finding corners and for previews
const PREVIEW = 900;         // longest side of the result preview
const CAPS = { small: 1650, standard: 2340, high: 3510 }; // long side of an A4 page at about 140, 200 and 300 dpi
const SHEETS = { a4: [595.28, 841.89], letter: [612, 792] };
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* ---------------- worker (falls back to this page if workers are unavailable) ---------------- */
let worker = null, workerBroken = false, workerOk = false, seq = 0;
const waiting = new Map();
function getWorker() {
  if (worker || workerBroken) return worker;
  try {
    worker = new Worker(new URL('../scan-worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = ({ data }) => {
      workerOk = true;
      const p = waiting.get(data.id); waiting.delete(data.id);
      if (p) data.error ? p.reject(new Error(data.error)) : p.resolve(data.out);
    };
    worker.onerror = e => {
      e.preventDefault?.();
      if (workerOk) return; // a real processing error is reported through the message
      workerBroken = true; worker?.terminate(); worker = null;
      for (const [id, p] of waiting) { waiting.delete(id); p.retry(); }
    };
  } catch { workerBroken = true; worker = null; }
  return worker;
}
const local = msg => (msg.detect ? detectQuad(msg.px, msg.W, msg.H) : makePage(msg));
/** Runs a job in the worker. Until the worker has answered once, pixels are copied rather than moved, so the job can fall back to this page. */
function work(msg, transfer = []) {
  const w = getWorker();
  if (!w) return Promise.resolve().then(() => local(msg));
  return new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject, retry: () => Promise.resolve().then(() => local(msg)).then(resolve, reject) });
    w.postMessage({ ...msg, id }, workerOk ? transfer : []);
  });
}

/* ---------------- pages ---------------- */
let pageSeq = 0;
async function addPage(file) {
  const d = await decode(file);
  const k = Math.min(1, MID / Math.max(d.w, d.h));
  const mid = canvas(d.w * k, d.h * k);
  drawScaled(d.img, d.w, d.h, mid.width, mid.height, mid.getContext('2d'));
  const pg = { id: ++pageSeq, file, mid, W: d.w, H: d.h, rot: 0, quad: null, found: false, preview: null };
  d.close();
  return pg;
}
const midPixels = pg => pg.mid.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, pg.mid.width, pg.mid.height).data;
async function findCorners(pg) {
  const px = midPixels(pg);
  const r = await work({ detect: true, px, W: pg.mid.width, H: pg.mid.height }, [px.buffer]);
  pg.quad = r.quad; pg.found = r.found;
}
/** Output size in pixels for a page (before rotation), from the quad on an image of size W × H. */
function outSize(quad, W, H, cap) {
  const q = quad.map(p => [p[0] * W, p[1] * H]);
  let [w, hh] = pageSize(q);
  const k = Math.min(1, cap / Math.max(w, hh));
  return { q, w: Math.max(16, Math.round(w * k)), h: Math.max(16, Math.round(hh * k)), k };
}
async function renderPreview(pg, look) {
  const { q, w, h: hh } = outSize(pg.quad, pg.mid.width, pg.mid.height, PREVIEW);
  const px = midPixels(pg);
  const r = await work({ px, W: pg.mid.width, H: pg.mid.height, quad: q, w, h: hh, rot: pg.rot, look }, [px.buffer]);
  const c = canvas(r.w, r.h);
  c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(r.px.buffer, r.px.byteOffset, r.w * r.h * 4), r.w, r.h), 0, 0);
  return c;
}

/* ---------------- tool ---------------- */
const LOOKS = [
  { value: 'enhanced', label: 'Clean colour', desc: 'Even lighting, white paper, colour kept' },
  { value: 'grey', label: 'Greyscale', desc: 'Clean and even, without colour' },
  { value: 'bw', label: 'Black & white', desc: 'Sharpest text, smallest file' },
  { value: 'original', label: 'Original', desc: 'Straightened only' },
];
const scanPdf = {
  id: 'scan-pdf', cat: 'to', name: 'Scan to PDF', blurb: 'Turn phone photos of paper into a clean, straight PDF.',
  iconSvg: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><path d="M8.5 7.5l7.5.8-.9 8.2-7.4-.8z"/><path d="M3 12h18"/>',
  keywords: 'scanner camera phone photo document receipt paper straighten crop perspective scan app whiteboard',
  accept: IMG, multiple: true, pickLabel: 'Choose photos', wideMain: true,
  hint: 'or drop them here · on a phone you can take photos · nothing is uploaded',
  note: 'Photograph each page flat, in good light, with some background around it. The corners are found automatically and you can adjust them.',
  async setup(ctx) {
    const o = { look: 'enhanced', size: 'fit', quality: 'standard', ocr: false };
    const pages = [];
    let cur = 0;

    // --- editor
    const view = h('canvas', { class: 'scan-photo' });
    const poly = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    poly.setAttribute('viewBox', '0 0 1 1'); poly.setAttribute('preserveAspectRatio', 'none'); poly.setAttribute('class', 'scan-poly');
    poly.innerHTML = '<path class="shade" fill-rule="evenodd"/><polygon class="edge"/>';
    const handles = ['Top-left', 'Top-right', 'Bottom-right', 'Bottom-left'].map((n, i) => h('button', { type: 'button', class: 'scan-h', 'aria-label': `${n} corner. Use the arrow keys to move it.`, 'data-i': i }));
    const loupe = h('canvas', { class: 'scan-loupe', width: 150, height: 150, hidden: true, 'aria-hidden': 'true' });
    const stage = h('div', { class: 'scan-stage' }, view, poly, ...handles, loupe);
    const result = h('div', { class: 'scan-result' });
    const msg = h('p', { class: 'muted scan-msg' });
    const title = h('h3', { class: 'scan-title' });
    const tools = h('div', { class: 'scan-tools' },
      h('button', { type: 'button', class: 'btn ghost sm', onclick: () => turn(-1) }, svg('rotL', 16), 'Rotate left'),
      h('button', { type: 'button', class: 'btn ghost sm', onclick: () => turn(1) }, svg('rotR', 16), 'Rotate right'),
      h('button', { type: 'button', class: 'btn ghost sm', onclick: redetect }, 'Find edges again'),
      h('button', { type: 'button', class: 'btn ghost sm', onclick: whole }, 'Use whole photo'),
      h('button', { type: 'button', class: 'btn ghost sm', onclick: () => move(-1), 'data-mv': '-1' }, '← Earlier'),
      h('button', { type: 'button', class: 'btn ghost sm', onclick: () => move(1), 'data-mv': '1' }, 'Later →'),
      h('button', { type: 'button', class: 'btn ghost sm danger', onclick: removePage }, svg('trash', 16), 'Remove page'));
    const strip = h('div', { class: 'scan-strip', role: 'list', 'aria-label': 'Pages' });
    const add = dropzone({ accept: IMG, multiple: true, compact: true, label: 'Add pages', hint: '', onFiles: fs => addFiles(fs) });
    ctx.main.append(
      h('div', { class: 'panel scan-panel' }, title, msg,
        h('div', { class: 'scan-two' },
          h('figure', {}, stage, h('figcaption', {}, 'Photo: drag the corners onto the page')),
          h('figure', {}, result, h('figcaption', {}, 'Result'))),
        tools),
      h('div', { class: 'panel scan-pages' }, h('h3', {}, 'Pages'), h('p', { class: 'muted' }, 'Click a page to adjust it. Drag to change the order.'), strip, add));

    let token = 0;
    const page = () => pages[cur];
    function drawQuad() {
      const pg = page(); if (!pg?.quad) return;
      const q = pg.quad;
      const pts = q.map(p => p.join(',')).join(' ');
      poly.querySelector('.edge').setAttribute('points', pts);
      poly.querySelector('.shade').setAttribute('d', `M0,0H1V1H0Z M${q.map(p => p.join(',')).join(' L')}Z`);
      handles.forEach((hd, i) => { hd.style.left = q[i][0] * 100 + '%'; hd.style.top = q[i][1] * 100 + '%'; });
    }
    async function refresh(full = true) {
      const pg = page(); if (!pg) return;
      const my = ++token;
      try {
        const c = await renderPreview(pg, o.look);
        if (my !== token || !ctx.alive()) return;
        pg.preview = c;
        result.replaceChildren(c);
        if (full) drawStrip(); else updateThumb(pg);
      } catch (e) { console.error(e); }
    }
    function show(i) {
      cur = clamp(i, 0, pages.length - 1);
      const pg = page();
      view.width = pg.mid.width; view.height = pg.mid.height;
      view.getContext('2d').drawImage(pg.mid, 0, 0);
      stage.style.setProperty('--ar', String(pg.mid.width / pg.mid.height));
      title.textContent = pages.length > 1 ? `Page ${cur + 1} of ${pages.length}` : 'Your page';
      msg.textContent = pg.found ? 'Page edges found. Drag a corner if it is not quite right.' : 'The page edges were not clear, so the whole photo is used. Drag the corners onto the page.';
      tools.querySelector('[data-mv="-1"]').disabled = cur === 0;
      tools.querySelector('[data-mv="1"]').disabled = cur === pages.length - 1;
      drawQuad();
      result.replaceChildren(pg.preview || h('p', { class: 'muted' }, 'Working…'));
      refresh();
    }
    const thumbOf = pg => {
      if (!pg.preview) return h('span', { class: 'scan-wait' }, '…');
      const t = canvas(1, 1), k = 150 / Math.max(pg.preview.width, pg.preview.height);
      t.width = Math.round(pg.preview.width * k); t.height = Math.round(pg.preview.height * k);
      t.getContext('2d').drawImage(pg.preview, 0, 0, t.width, t.height);
      return t;
    };
    let dragFrom = null;
    function drawStrip() {
      strip.replaceChildren(...pages.map((pg, i) => {
        const el = h('button', { type: 'button', class: 'scan-thumb' + (i === cur ? ' cur' : ''), role: 'listitem', draggable: 'true', 'aria-label': `Page ${i + 1}`, 'data-id': pg.id, onclick: () => show(i) },
          h('span', { class: 'scan-tbox' }, thumbOf(pg)), h('span', { class: 'scan-num' }, String(i + 1)));
        el.addEventListener('dragstart', e => { dragFrom = i; e.dataTransfer.effectAllowed = 'move'; el.classList.add('dragging'); });
        el.addEventListener('dragend', () => el.classList.remove('dragging'));
        el.addEventListener('dragover', e => { e.preventDefault(); el.classList.add('target'); });
        el.addEventListener('dragleave', () => el.classList.remove('target'));
        el.addEventListener('drop', e => {
          e.preventDefault(); el.classList.remove('target');
          if (dragFrom == null || dragFrom === i) return;
          const [m] = pages.splice(dragFrom, 1); pages.splice(i, 0, m);
          const curPg = pages.indexOf(m); dragFrom = null; show(curPg);
        });
        return el;
      }));
      ctx.setReady(pages.length > 0, 'Add at least one photo.');
    }
    function updateThumb(pg) {
      const el = strip.querySelector(`[data-id="${pg.id}"] .scan-tbox`);
      if (el) el.replaceChildren(thumbOf(pg));
    }
    async function addFiles(fs) {
      const start = pages.length;
      for (const [n, f] of fs.entries()) {
        msg.textContent = `Reading photo ${n + 1} of ${fs.length}…`;
        try {
          const pg = await addPage(f);
          await findCorners(pg);
          if (!ctx.alive()) return;
          pages.push(pg);
          if (pages.length === 1) show(0); else drawStrip();
        } catch (e) { console.error(e); toast(e.message || `"${f.name}" could not be read.`, 'err'); }
      }
      if (!pages.length) { ctx.restart(); return; }
      show(Math.min(start, pages.length - 1));
      // previews for the strip, one at a time
      for (const pg of pages) if (!pg.preview && ctx.alive()) { pg.preview = await renderPreview(pg, o.look).catch(() => null); updateThumb(pg); }
    }
    function turn(d) { const pg = page(); pg.rot = (pg.rot + d + 4) % 4; refresh(); }
    async function redetect() { const pg = page(); await findCorners(pg); show(cur); if (!pg.found) toast('No clear page edges were found in this photo.'); }
    function whole() { const pg = page(); pg.quad = [[0, 0], [1, 0], [1, 1], [0, 1]]; pg.found = true; drawQuad(); msg.textContent = 'Using the whole photo.'; refresh(); }
    function move(d) {
      const j = cur + d; if (j < 0 || j >= pages.length) return;
      [pages[cur], pages[j]] = [pages[j], pages[cur]]; show(j);
    }
    function removePage() {
      pages.splice(cur, 1);
      if (!pages.length) { ctx.restart(); return; }
      show(Math.min(cur, pages.length - 1));
    }

    // --- dragging corners, with a magnifier
    const drawLoupe = (i) => {
      const pg = page(), q = pg.quad[i];
      const g = loupe.getContext('2d'), Z = 150;
      const cx = q[0] * pg.mid.width, cy = q[1] * pg.mid.height;
      const srcW = Z / 4 * (pg.mid.width / stage.clientWidth); // four times what is on screen
      g.fillStyle = '#333'; g.fillRect(0, 0, Z, Z);
      g.imageSmoothingEnabled = true;
      g.drawImage(pg.mid, cx - srcW / 2, cy - srcW / 2, srcW, srcW, 0, 0, Z, Z);
      // the page outline near this corner
      const toL = p => [(p[0] * pg.mid.width - cx) * Z / srcW + Z / 2, (p[1] * pg.mid.height - cy) * Z / srcW + Z / 2];
      g.strokeStyle = '#ff5b35'; g.lineWidth = 2; g.beginPath();
      const a = toL(pg.quad[(i + 3) % 4]), b = toL(q), c2 = toL(pg.quad[(i + 1) % 4]);
      g.moveTo(...a); g.lineTo(...b); g.lineTo(...c2); g.stroke();
      g.strokeStyle = '#fff'; g.lineWidth = 1; g.beginPath(); g.moveTo(Z / 2, Z / 2 - 12); g.lineTo(Z / 2, Z / 2 + 12); g.moveTo(Z / 2 - 12, Z / 2); g.lineTo(Z / 2 + 12, Z / 2); g.stroke();
      // keep the magnifier away from the finger
      loupe.classList.toggle('right', q[0] < 0.5);
      loupe.classList.toggle('bottom', q[1] < 0.35);
    };
    handles.forEach((hd, i) => {
      hd.addEventListener('pointerdown', e => {
        e.preventDefault(); hd.setPointerCapture?.(e.pointerId);
        const r = stage.getBoundingClientRect(), pg = page();
        const off = [e.clientX - (r.left + pg.quad[i][0] * r.width), e.clientY - (r.top + pg.quad[i][1] * r.height)];
        loupe.hidden = false; drawLoupe(i);
        const mv = ev => {
          pg.quad[i] = [clamp((ev.clientX - off[0] - r.left) / r.width, 0, 1), clamp((ev.clientY - off[1] - r.top) / r.height, 0, 1)];
          drawQuad(); drawLoupe(i);
        };
        const up = () => { hd.removeEventListener('pointermove', mv); hd.removeEventListener('pointerup', up); hd.removeEventListener('pointercancel', up); loupe.hidden = true; pg.found = true; refresh(false); };
        hd.addEventListener('pointermove', mv); hd.addEventListener('pointerup', up); hd.addEventListener('pointercancel', up);
      });
      let kt = null;
      hd.addEventListener('keydown', e => {
        const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
        if (!d) return;
        e.preventDefault();
        const pg = page(), step = (e.shiftKey ? 10 : 1);
        pg.quad[i] = [clamp(pg.quad[i][0] + d[0] * step / pg.mid.width, 0, 1), clamp(pg.quad[i][1] + d[1] * step / pg.mid.height, 0, 1)];
        drawQuad(); loupe.hidden = false; drawLoupe(i);
        clearTimeout(kt); kt = setTimeout(() => { loupe.hidden = true; refresh(false); }, 500);
      });
    });

    // --- options
    const ocrOk = !CDN;
    ctx.side.append(
      h('h3', { class: 'side-sub' }, 'Look'),
      choice('scan-look', LOOKS, o.look, v => { o.look = v; for (const pg of pages) pg.preview = null; refresh(); regenThumbs(); }),
      field('Page size', select([['fit', 'Fit to the page shape'], ['a4', 'A4'], ['letter', 'US Letter']], o.size, v => (o.size = v))),
      field('Quality', select([['small', 'Small file (about 140 dpi)'], ['standard', 'Standard (about 200 dpi)'], ['high', 'High (about 300 dpi)']], o.quality, v => (o.quality = v))),
      ocrOk ? checkbox('Make text searchable (English)', o.ocr, v => (o.ocr = v)) : null,
      ocrOk ? h('p', { class: 'muted' }, 'Searchable text lets you find and copy words. The first time, about 9 MB of recognition data loads.') : null);
    let regen = 0;
    async function regenThumbs() {
      const my = ++regen;
      for (const pg of pages) {
        if (my !== regen || !ctx.alive()) return;
        if (pg !== page()) { pg.preview = await renderPreview(pg, o.look).catch(() => null); updateThumb(pg); }
      }
    }

    ctx.setReady(false, 'Finding the page edges…');
    await addFiles(ctx.files);

    ctx.action(async () => {
      const doc = await L.PDFDocument.create();
      doc.setTitle('Scan'); doc.setProducer('Paperbench'); doc.setCreator('Paperbench');
      let ocrWorker = null, words = 0;
      try {
        if (o.ocr && ocrOk) {
          ctx.progress('Loading text recognition');
          const { makeOcrWorker } = await import('./optimize.js');
          ocrWorker = await makeOcrWorker();
        }
        const font = ocrWorker ? await doc.embedFont(L.StandardFonts.Helvetica) : null;
        for (const [n, pg] of pages.entries()) {
          if (!ctx.alive()) return null;
          const tag = `Page ${n + 1} of ${pages.length}`;
          ctx.progress(`${tag}: straightening`, n / pages.length);
          const d = await decode(pg.file);
          const { w, h: hh, k } = outSize(pg.quad, d.w, d.h, CAPS[o.quality]);
          // shrink the photo first when the page will be much smaller, so fine text stays smooth
          const s = Math.min(1, k * 1.15);
          const src = canvas(d.w * s, d.h * s);
          if (s < 1) drawScaled(d.img, d.w, d.h, src.width, src.height, src.getContext('2d')); else src.getContext('2d').drawImage(d.img, 0, 0);
          d.close();
          const px = src.getContext('2d').getImageData(0, 0, src.width, src.height).data;
          const q = pg.quad.map(p => [p[0] * src.width, p[1] * src.height]);
          const r = await work({ px, W: src.width, H: src.height, quad: q, w, h: hh, rot: pg.rot, look: o.look }, [px.buffer]);
          src.width = src.height = 0;
          ctx.progress(`${tag}: saving`, (n + 0.6) / pages.length);
          // page size in points
          const long = 841.89, ar = r.w / r.h;
          let PW, PH;
          if (o.size === 'fit') { if (ar <= 1) { PH = long; PW = long * ar; } else { PW = long; PH = long / ar; } }
          else { [PW, PH] = SHEETS[o.size]; if (ar > 1) [PW, PH] = [PH, PW]; }
          const fit = Math.min(PW / r.w, PH / r.h), dw = r.w * fit, dh = r.h * fit, dx = (PW - dw) / 2, dy = (PH - dh) / 2;
          const p = doc.addPage([PW, PH]);
          const img = new ImageData(new Uint8ClampedArray(r.px.buffer, r.px.byteOffset, r.w * r.h * 4), r.w, r.h);
          if (r.bits) {
            // black & white: 1 bit per pixel, compressed losslessly — crisp and small
            const stream = doc.context.flateStream(r.bits, { Type: 'XObject', Subtype: 'Image', Width: r.w, Height: r.h, BitsPerComponent: 1, ColorSpace: 'DeviceGray' });
            const name = p.node.newXObject('Scan', doc.context.register(stream));
            p.pushOperators(L.pushGraphicsState(), L.concatTransformationMatrix(dw, 0, 0, dh, dx, dy), L.drawObject(name), L.popGraphicsState());
          } else {
            const c = canvas(r.w, r.h); c.getContext('2d').putImageData(img, 0, 0);
            const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', o.look === 'original' ? 0.85 : 0.8));
            c.width = c.height = 0;
            const jpg = await doc.embedJpg(new Uint8Array(await blob.arrayBuffer()));
            p.drawImage(jpg, { x: dx, y: dy, width: dw, height: dh });
          }
          if (ocrWorker) {
            ctx.progress(`${tag}: reading the text`, (n + 0.75) / pages.length);
            const c = canvas(r.w, r.h); c.getContext('2d').putImageData(img, 0, 0);
            const { data } = await ocrWorker.recognize(c, {}, { blocks: true });
            c.width = c.height = 0;
            for (const b of data.blocks || []) for (const para of b.paragraphs) for (const line of para.lines) for (const wd of line.words) {
              const t = safe(font, wd.text).trim();
              if (!t || wd.confidence < 30) continue;
              const x0 = dx + wd.bbox.x0 * fit, x1 = dx + wd.bbox.x1 * fit, lh = (line.bbox.y1 - line.bbox.y0) * fit;
              const base = dy + dh - line.bbox.y1 * fit + lh * 0.2;
              const unit = font.widthOfTextAtSize(t, 1);
              const size = Math.max(2, Math.min(lh * 1.3, (x1 - x0) / unit));
              p.drawText(t, { x: x0, y: base, size, font, opacity: 0 });
              words++;
            }
          }
        }
      } finally { await ocrWorker?.terminate(); }
      const blob = new Blob([await doc.save()], { type: 'application/pdf' });
      const day = new Date().toISOString().slice(0, 10);
      const n = pages.length;
      return {
        files: [{ name: `scan-${day}.pdf`, blob }],
        note: `${n} page${n === 1 ? '' : 's'}${ocrWorker ? `, with ${words.toLocaleString()} searchable words` : ''}.` + (!ocrWorker && ocrOk ? ' To make the text searchable, open it in OCR PDF below.' : ''),
      };
    }, 'Create PDF');
  },
};
/** Keeps only characters the standard Helvetica font can write (the text layer is invisible, so close is fine). */
function safe(font, s) {
  const set = new Set(font.getCharacterSet());
  let out = '';
  for (const ch of String(s).normalize('NFC')) {
    if (set.has(ch.codePointAt(0))) { out += ch; continue; }
    const plain = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
    out += plain && [...plain].every(c => set.has(c.codePointAt(0))) ? plain : ' ';
  }
  return out;
}

export const css = `
.scan-panel .scan-title { margin-bottom: 4px }
.scan-msg { margin: 0 0 12px }
.scan-two { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; align-items: start }
.scan-two figure { margin: 0; display: grid; gap: 6px; justify-items: center; min-width: 0 }
.scan-two figcaption { font-size: 14px; color: var(--muted) }
.scan-stage { --ar: 0.75; position: relative; width: min(100%, calc(68vh * var(--ar))); aspect-ratio: var(--ar); touch-action: none; user-select: none; -webkit-user-select: none; line-height: 0; background: #222; border-radius: 6px }
.scan-photo { width: 100%; height: 100%; display: block; border-radius: 6px }
.scan-poly { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; overflow: visible }
.scan-poly .shade { fill: rgb(0 0 0 / .45) }
.scan-poly .edge { fill: none; stroke: #ff5b35; stroke-width: 2.5px; vector-effect: non-scaling-stroke }
.scan-h { position: absolute; width: 30px; height: 30px; margin: -15px 0 0 -15px; border-radius: 50%; border: 3px solid #ff5b35; background: rgb(255 255 255 / .35); cursor: grab; padding: 0; touch-action: none; box-shadow: 0 0 0 1px rgb(0 0 0 / .5) }
.scan-h::after { content: ''; position: absolute; inset: 11px; border-radius: 50%; background: #ff5b35 }
.scan-h:active { cursor: grabbing }
.scan-h:focus-visible { outline: 3px solid var(--focus); outline-offset: 2px }
@media (pointer: coarse) { .scan-h { width: 40px; height: 40px; margin: -20px 0 0 -20px } .scan-h::after { inset: 15px } }
.scan-loupe { position: absolute; top: 8px; left: 8px; width: 150px; height: 150px; border-radius: 50%; border: 3px solid #fff; box-shadow: 0 2px 12px rgb(0 0 0 / .5); pointer-events: none; z-index: 2 }
.scan-loupe.right { left: auto; right: 8px }
.scan-loupe.bottom { top: auto; bottom: 8px }
.scan-result { width: 100%; display: grid; place-items: center; min-height: 120px }
.scan-result canvas { max-width: 100%; max-height: 70vh; height: auto; box-shadow: 0 2px 14px rgb(0 0 0 / .18); background: #fff }
.scan-tools { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px }
.scan-tools .btn { display: inline-flex; align-items: center; gap: 6px }
.scan-tools .btn.danger { color: light-dark(#b3261e, #ff8a80) }
.scan-tools .btn[disabled] { opacity: .45; pointer-events: none }
.scan-pages h3 { font-size: 17px; margin-bottom: 2px }
.scan-strip { display: flex; flex-wrap: wrap; gap: 12px; margin: 12px 0 14px }
.scan-thumb { position: relative; display: grid; justify-items: center; gap: 4px; padding: 6px; border: 2px solid transparent; border-radius: 10px; background: none; cursor: pointer; font: inherit; color: var(--ink) }
.scan-thumb.cur { border-color: var(--accent) }
.scan-thumb.target { border-style: dashed; border-color: var(--ink) }
.scan-thumb.dragging { opacity: .4 }
.scan-tbox { display: grid; place-items: center; width: 96px; height: 120px }
.scan-tbox canvas { max-width: 96px; max-height: 120px; box-shadow: 0 1px 6px rgb(0 0 0 / .25); background: #fff }
.scan-num { font-size: 13px; font-weight: 600; color: var(--muted) }
.scan-wait { color: var(--muted) }
@media (max-width: 760px) { .scan-two { grid-template-columns: 1fr } .scan-result canvas { max-height: 50vh } }
`;

export const tools = [scanPdf];
