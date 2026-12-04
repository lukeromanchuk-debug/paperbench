// Compress (image re-encoding + cleanup, or full rasterising) and Repair.
import { h, L, openPdf, openRender, saveDoc, baseName, renderPage, canvasBlob, readBytes, jpegOrientation, fmtSize, loadScript, visualBox, anchorFor, safeText, CDN } from '../core.js';

const OCR_LANG_URL = 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/eng@1.0.0/4.0.0_best_int';
import { choice, field } from '../ui.js';
import { PDF } from './organize.js';

const N = s => L.PDFName.of(s);

/** Drop every object no longer reachable from the catalog (pdf-lib keeps them otherwise). */
export function collectGarbage(doc) {
  const ctx = doc.context, seen = new Set();
  const stack = [ctx.trailerInfo.Root, ctx.trailerInfo.Info].filter(Boolean);
  while (stack.length) {
    const o = stack.pop();
    if (!o) continue;
    if (o instanceof L.PDFRef) { if (seen.has(o.tag)) continue; seen.add(o.tag); stack.push(ctx.lookup(o)); }
    else if (o instanceof L.PDFDict) for (const [, v] of o.entries()) stack.push(v);
    else if (o instanceof L.PDFArray) stack.push(...o.asArray());
    else if (o instanceof L.PDFStream) stack.push(o.dict);
  }
  let removed = 0;
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref.tag)) { ctx.delete(ref); removed++; }
  return removed;
}

function components(doc, cs) {
  cs = doc.context.lookup(cs);
  if (cs instanceof L.PDFName) return { '/DeviceRGB': 3, '/DeviceGray': 1, '/DeviceCMYK': 4, '/CalRGB': 3, '/CalGray': 1 }[cs.asString()] || 0;
  if (cs instanceof L.PDFArray) {
    const kind = cs.get(0)?.asString?.();
    if (kind === '/ICCBased') { const s = doc.context.lookup(cs.get(1)); return s?.dict?.get(N('N'))?.asNumber?.() || 0; }
    if (kind === '/CalRGB') return 3;
    if (kind === '/CalGray') return 1;
  }
  return 0;
}

function unpredict(data, w, colors, params) {
  const pred = params?.get?.(N('Predictor'))?.asNumber?.() || 1;
  if (pred === 1) return data;
  if (pred < 10) return null; // TIFF predictor: rare, skip
  const bpp = colors, row = w * colors, out = new Uint8Array(row * Math.floor(data.length / (row + 1)));
  let prev = new Uint8Array(row);
  for (let y = 0, o = 0; o + row + 1 <= data.length; y++, o += row + 1) {
    const ft = data[o], cur = out.subarray(y * row, y * row + row);
    for (let x = 0; x < row; x++) {
      const raw = data[o + 1 + x], a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let v;
      switch (ft) {
        case 0: v = raw; break;
        case 1: v = raw + a; break;
        case 2: v = raw + b; break;
        case 3: v = raw + ((a + b) >> 1); break;
        case 4: { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v = raw + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); break; }
        default: return null;
      }
      cur[x] = v & 255;
    }
    prev = cur;
  }
  return out;
}

async function decodeImage(doc, obj) {
  const d = obj.dict;
  const w = d.get(N('Width'))?.asNumber?.(), ht = d.get(N('Height'))?.asNumber?.();
  if (!w || !ht || w * ht > 40e6) return null;
  if (d.get(N('ImageMask')) === L.PDFBool?.True || d.has(N('Mask')) || d.has(N('Decode'))) return null;
  let filter = d.get(N('Filter'));
  if (filter instanceof L.PDFArray) filter = filter.size() === 1 ? filter.get(0) : null;
  if (!(filter instanceof L.PDFName)) return null;
  const comps = components(doc, d.get(N('ColorSpace')));
  if (comps !== 1 && comps !== 3) return null;
  const f = filter.asString();
  if (f === '/DCTDecode') {
    if (jpegOrientation(obj.contents) !== 1) return null;
    const bmp = await createImageBitmap(new Blob([obj.contents], { type: 'image/jpeg' })).catch(() => null);
    return bmp && { src: bmp, w: bmp.width, h: bmp.height, jpeg: true };
  }
  if (f === '/FlateDecode') {
    if ((d.get(N('BitsPerComponent'))?.asNumber?.() || 8) !== 8) return null;
    let parms = d.get(N('DecodeParms'));
    if (parms instanceof L.PDFArray) parms = parms.get(0);
    parms = doc.context.lookup(parms);
    let raw;
    try { raw = L.decodePDFRawStream(obj).decode(); } catch { return null; }
    const px = unpredict(raw, w, comps, parms);
    if (!px || px.length < w * ht * comps) return null;
    const id = new ImageData(w, ht);
    for (let i = 0, j = 0; i < w * ht; i++, j += comps) {
      const o = i * 4;
      if (comps === 3) { id.data[o] = px[j]; id.data[o + 1] = px[j + 1]; id.data[o + 2] = px[j + 2]; }
      else id.data[o] = id.data[o + 1] = id.data[o + 2] = px[j];
      id.data[o + 3] = 255;
    }
    return { src: id, w, h: ht, jpeg: false };
  }
  return null;
}

const LEVELS = {
  light: { maxSide: 2600, q: 0.82 },
  recommended: { maxSide: 1800, q: 0.7 },
  strong: { maxSide: 1200, q: 0.55 },
  extreme: { dpi: 96, q: 0.55 },
};

async function compressImages(doc, level, progress) {
  const { maxSide, q } = LEVELS[level];
  const smasks = new Set();
  const images = [];
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof L.PDFRawStream)) continue;
    const sm = obj.dict.get(N('SMask'));
    if (sm instanceof L.PDFRef) smasks.add(sm.tag);
    if (obj.dict.get(N('Subtype')) === N('Image')) images.push([ref, obj]);
  }
  let changed = 0;
  for (let i = 0; i < images.length; i++) {
    const [ref, obj] = images[i];
    progress(`Optimizing image ${i + 1} of ${images.length}`, i / Math.max(1, images.length));
    if (smasks.has(ref.tag)) continue;
    const img = await decodeImage(doc, obj);
    if (!img) continue;
    const k = Math.min(1, maxSide / Math.max(img.w, img.h));
    const nw = Math.max(1, Math.round(img.w * k)), nh = Math.max(1, Math.round(img.h * k));
    const c = document.createElement('canvas');
    c.width = nw; c.height = nh;
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, nw, nh);
    if (img.src instanceof ImageData) {
      if (k === 1) g.putImageData(img.src, 0, 0);
      else { const t = document.createElement('canvas'); t.width = img.w; t.height = img.h; t.getContext('2d').putImageData(img.src, 0, 0); g.imageSmoothingQuality = 'high'; g.drawImage(t, 0, 0, nw, nh); }
    } else { g.imageSmoothingQuality = 'high'; g.drawImage(img.src, 0, 0, nw, nh); img.src.close?.(); }
    const bytes = new Uint8Array(await (await canvasBlob(c, 'image/jpeg', q)).arrayBuffer());
    if (bytes.length >= obj.contents.length * 0.9) continue;
    const d = obj.dict;
    d.set(N('Filter'), N('DCTDecode'));
    d.set(N('Width'), L.PDFNumber.of(nw));
    d.set(N('Height'), L.PDFNumber.of(nh));
    d.set(N('BitsPerComponent'), L.PDFNumber.of(8));
    d.set(N('ColorSpace'), N('DeviceRGB'));
    d.delete(N('DecodeParms'));
    d.delete(N('Length'));
    doc.context.assign(ref, L.PDFRawStream.of(d, bytes));
    changed++;
  }
  return changed;
}

function stripExtras(doc) {
  // Private application data and embedded page thumbnails are never needed to display a file.
  doc.catalog.delete(N('PieceInfo'));
  for (const p of doc.getPages()) { p.node.delete(N('PieceInfo')); p.node.delete(N('Thumb')); }
}

async function rasterize(file, { dpi, q }, progress) {
  const src = await openRender(file);
  if (!src) return null;
  const out = await L.PDFDocument.create();
  for (let i = 1; i <= src.numPages; i++) {
    progress(`Page ${i} of ${src.numPages}`, (i - 1) / src.numPages);
    const page = await src.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const c = await renderPage(src, i, { scale: dpi / 72 });
    const jpg = await out.embedJpg(new Uint8Array(await (await canvasBlob(c, 'image/jpeg', q)).arrayBuffer()));
    out.addPage([vp.width, vp.height]).drawImage(jpg, { x: 0, y: 0, width: vp.width, height: vp.height });
    c.width = c.height = 0;
  }
  src.destroy();
  return saveDoc(out);
}

const compress = {
  id: 'compress', cat: 'optimize', icon: 'compress', name: 'Compress PDF', blurb: 'Shrink file size for email and uploads.',
  accept: PDF, multiple: true, keywords: 'reduce size smaller optimize shrink',
  async setup(ctx) {
    let level = 'recommended';
    ctx.main.append(h('p', { class: 'lead' }, ctx.files.length > 1 ? `${ctx.files.length} files` : ''),
      h('ul', { class: 'file-list plain' }, ctx.files.map(f => h('li', { class: 'file-row' }, h('span', { class: 'file-name' }, h('b', {}, f.name), h('small', {}, fmtSize(f.size)))))));
    ctx.side.append(choice('level', [
      { value: 'light', label: 'Light', desc: 'Best quality, smaller savings' },
      { value: 'recommended', label: 'Recommended', desc: 'Good quality, good compression' },
      { value: 'strong', label: 'Strong', desc: 'Lower image quality, much smaller' },
      { value: 'extreme', label: 'Maximum', desc: 'Pages become images; text is no longer selectable' },
    ], level, v => (level = v)),
    h('p', { class: 'muted' }, 'Text and drawings stay sharp in every mode except Maximum. Only photos and scans are re-encoded.'));
    ctx.setReady(true);
    ctx.action(async () => {
      const res = [];
      let before = 0, after = 0;
      for (const [fi, f] of ctx.files.entries()) {
        const p = (t, fr) => ctx.progress((ctx.files.length > 1 ? `${f.name}: ` : '') + t, (fi + (fr || 0)) / ctx.files.length);
        let blob;
        if (level === 'extreme') blob = await rasterize(f, LEVELS.extreme, p);
        else {
          const doc = await openPdf(f);
          if (!doc) return null;
          await compressImages(doc, level, p);
          stripExtras(doc);
          collectGarbage(doc);
          p('Saving', 1);
          blob = await saveDoc(doc);
        }
        if (!blob) return null;
        if (blob.size >= f.size) blob = new Blob([await readBytes(f)], { type: 'application/pdf' });
        before += f.size; after += blob.size;
        res.push({ name: baseName(f.name) + '-compressed.pdf', blob });
      }
      const saved = before ? Math.round((1 - after / before) * 100) : 0;
      return {
        files: res, zipName: 'compressed',
        stat: saved > 0 ? `${saved}% smaller` : 'already optimized',
        note: saved > 0 ? null : 'This file was already well compressed. Try Strong or Maximum for a smaller file.',
      };
    }, 'Compress');
  },
};

const repair = {
  id: 'repair', cat: 'optimize', icon: 'repair', name: 'Repair PDF', blurb: 'Recover a damaged PDF that will not open properly.',
  accept: PDF, keywords: 'fix broken corrupt recover damaged',
  async setup(ctx) {
    const f = ctx.files[0];
    ctx.main.append(h('ul', { class: 'file-list plain' }, h('li', { class: 'file-row' }, h('span', { class: 'file-name' }, h('b', {}, f.name), h('small', {}, fmtSize(f.size))))));
    ctx.side.append(h('p', { class: 'muted' }, 'First the file structure is rebuilt. If that fails, each readable page is recovered as an image.'));
    ctx.setReady(true);
    ctx.action(async () => {
      ctx.progress('Rebuilding file structure');
      try {
        const doc = await openPdf(f, { throwOnInvalidObject: false });
        if (!doc) return null;
        const out = await L.PDFDocument.create();
        (await out.copyPages(doc, doc.getPageIndices())).forEach(p => out.addPage(p));
        if (!out.getPageCount()) throw new Error('no pages');
        return { files: [{ name: baseName(f.name) + '-repaired.pdf', blob: await saveDoc(out) }], note: `Rebuilt ${out.getPageCount()} pages.` };
      } catch (e) {
        ctx.progress('Recovering pages as images');
        const blob = await rasterize(f, { dpi: 150, q: 0.85 }, (t, fr) => ctx.progress(t, fr)).catch(() => null);
        if (!blob) throw new Error('This file is too damaged to recover.');
        return { files: [{ name: baseName(f.name) + '-repaired.pdf', blob }], note: 'The structure could not be fixed, so pages were recovered as images.' };
      }
    }, 'Repair');
  },
};

/** Tesseract worker for English text (shared by OCR PDF and Image to text). */
export async function makeOcrWorker() {
  const T = await loadScript('tesseract/tesseract.min.js', 'Tesseract');
  const base = new URL('../../vendor/tesseract/', import.meta.url).href;
  return T.createWorker('eng', 1, CDN
    ? { workerPath: 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/worker.min.js', corePath: 'https://cdn.jsdelivr.net/npm/tesseract.js-core@7.0.0', langPath: OCR_LANG_URL, gzip: true }
    : { workerPath: base + 'worker.min.js', corePath: base, langPath: base.replace(/[/]$/, ''), gzip: false, workerBlobURL: false });
}

const ocr = {
  id: 'ocr', cat: 'optimize', icon: 'ocr', name: 'OCR PDF', blurb: 'Make scanned PDFs searchable and selectable.',
  accept: PDF, keywords: 'scan text recognition searchable selectable copy', localOnly: true,
  async setup(ctx) {
    const f = ctx.files[0];
    let skipText = true, dpi = 200;
    ctx.main.append(h('ul', { class: 'file-list plain' }, h('li', { class: 'file-row' }, h('span', { class: 'file-name' }, h('b', {}, f.name), h('small', {}, fmtSize(f.size))))),
      h('p', { class: 'note' }, 'The page images stay exactly as they are. An invisible layer of recognised text is added on top, so you can search, select and copy.'));
    const { checkbox, select, field } = await import('../ui.js');
    ctx.side.append(
      field('Accuracy', select([['150', 'Fast'], ['200', 'Balanced'], ['300', 'Best (slower)']], '200', v => (dpi = +v))),
      checkbox('Skip pages that already have text', skipText, v => (skipText = v)),
      h('p', { class: 'muted' }, 'Recognises English text. The first run loads about 9 MB of recognition data, then it runs offline.'));
    ctx.setReady(true);
    ctx.action(async () => {
      const src = await openRender(f);
      if (!src) return null;
      const doc = await openPdf(f);
      if (!doc) return null;
      ctx.progress('Loading text recognition');
      const worker = await makeOcrWorker();
      const font = await doc.embedFont(L.StandardFonts.Helvetica);
      const pages = doc.getPages();
      let done = 0, words = 0;
      try {
        for (let i = 1; i <= src.numPages; i++) {
          if (!ctx.alive()) return null;
          const pg = await src.getPage(i);
          if (skipText && (await pg.getTextContent()).items.some(t => t.str.trim())) continue;
          ctx.progress(`Reading page ${i} of ${src.numPages}`, (i - 1) / src.numPages);
          const scale = dpi / 72;
          const c = await renderPage(src, i, { scale });
          const { data } = await worker.recognize(c, {}, { blocks: true });
          const page = pages[i - 1], vb = visualBox(page);
          const k = vb.vw / (c.width / scale); // pdf.js vs pdf-lib box
          for (const b of data.blocks || []) for (const para of b.paragraphs) for (const line of para.lines) for (const w of line.words) {
            const t = safeText(font, w.text).trim();
            if (!t || w.confidence < 30) continue;
            const x0 = w.bbox.x0 / scale * k, x1 = w.bbox.x1 / scale * k, y1 = line.bbox.y1 / scale * k, hgt = (line.bbox.y1 - line.bbox.y0) / scale * k;
            const unit = font.widthOfTextAtSize(t, 1);
            const size = Math.max(2, Math.min(hgt * 1.3, (x1 - x0) / unit));
            page.drawText(t, { ...anchorFor(page, x0, y1 - hgt * 0.2, 0, 0, 0, vb), size, font, opacity: 0 });
            words++;
          }
          c.width = c.height = 0;
          done++;
        }
      } finally { await worker.terminate(); src.destroy(); }
      if (!done) return { files: [{ name: f.name, blob: new Blob([await readBytes(f)], { type: 'application/pdf' }) }], title: 'Nothing to do', note: 'Every page already has selectable text, so the file is unchanged.' };
      return { files: [{ name: baseName(f.name) + '-ocr.pdf', blob: await saveDoc(doc) }], note: `Recognised ${words.toLocaleString()} words on ${done} page${done > 1 ? 's' : ''}.` };
    }, 'Make searchable');
  },
};

export const tools = [compress, repair, ocr];
