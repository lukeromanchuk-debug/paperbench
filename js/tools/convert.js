// Conversions: PDF ⇄ images, Word, Excel, text.
import { h, L, pdfjs, openRender, baseName, renderPage, canvasBlob, loadScript, embedImageFile, safeText, loadImage, parseRanges } from '../core.js';
import { fileList, choice, field, select, checkbox, dropzone } from '../ui.js';
import { PDF } from './organize.js';

const fileSummary = files => h('ul', { class: 'file-list plain' }, files.map(f => h('li', { class: 'file-row' }, h('span', { class: 'file-name' }, h('b', {}, f.name)))));

/* ---------- text extraction shared by Word / Excel / Text ---------- */
async function pageText(page) {
  const vp = page.getViewport({ scale: 1 });
  const tc = await page.getTextContent();
  const items = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim() && !it.hasEOL) continue;
    const t = pdfjs.Util.transform(vp.transform, it.transform);
    const size = Math.hypot(t[2], t[3]) || 10;
    items.push({ str: it.str, x: t[4], y: t[5], w: it.width * (vp.scale || 1), size });
  }
  items.sort((a, b) => a.y - b.y || a.x - b.x);
  const lines = [];
  for (const it of items) {
    const ln = lines.find(l => Math.abs(l.y - it.y) < Math.min(l.size, it.size) * 0.5);
    if (ln) { ln.items.push(it); ln.size = Math.max(ln.size, it.size); } else lines.push({ y: it.y, size: it.size, items: [it] });
  }
  lines.sort((a, b) => a.y - b.y);
  for (const l of lines) {
    l.items.sort((a, b) => a.x - b.x);
    let txt = '', end = null;
    l.cells = []; let cell = null;
    for (const it of l.items) {
      const gap = end == null ? 0 : it.x - end;
      if (end != null && gap > it.size * 0.2 && !/\s$/.test(txt) && !/^\s/.test(it.str)) txt += ' ';
      txt += it.str;
      if (!cell || gap > it.size * 1.2) { cell = { x: it.x, end: it.x + it.w, text: it.str.trim() }; l.cells.push(cell); }
      else { cell.text += (gap > it.size * 0.2 ? ' ' : '') + it.str.trim(); cell.end = it.x + it.w; }
      end = it.x + it.w;
    }
    l.text = txt.replace(/\s+/g, ' ').trim();
    l.x = l.items[0].x;
  }
  return { lines: lines.filter(l => l.text), width: vp.width, height: vp.height };
}

function paragraphs(lines) {
  const out = [];
  let cur = null, prev = null;
  for (const l of lines) {
    const gap = prev ? l.y - prev.y : 0;
    const newPara = !cur || gap > prev.size * 1.75 || Math.abs(l.size - cur.size) > cur.size * 0.15 || gap < 0;
    if (newPara) { cur = { text: l.text, size: l.size }; out.push(cur); }
    else cur.text = /-$/.test(cur.text) && /^[a-z]/.test(l.text) ? cur.text.slice(0, -1) + l.text : cur.text + ' ' + l.text;
    prev = l;
  }
  return out;
}

/* ---------- minimal .docx writer ---------- */
const xml = s => String(s).replace(/[^\x09\x0A\x0D\x20-퟿-�]/g, '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const W_NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
const sect = (wPt, hPt, m) => `<w:sectPr><w:pgSz w:w="${Math.round(wPt * 20)}" w:h="${Math.round(hPt * 20)}"${wPt > hPt ? ' w:orient="landscape"' : ''}/><w:pgMar w:top="${m}" w:right="${m}" w:bottom="${m}" w:left="${m}" w:header="0" w:footer="0" w:gutter="0"/></w:sectPr>`;
function imageRun(rid, id, cxPt, cyPt) {
  const cx = Math.round(cxPt * 12700), cy = Math.round(cyPt * 12700);
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${id}" name="Page ${id}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${id}" name="page${id}.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}
async function buildDocx(bodyXml, images = []) {
  await loadScript('jszip.min.js', 'JSZip');
  const z = new window.JSZip();
  z.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Default Extension="jpeg" ContentType="image/jpeg"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  z.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  z.file('word/_rels/document.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${images.map(im => `<Relationship Id="${im.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${im.name}"/>`).join('')}</Relationships>`);
  for (const im of images) z.file('word/media/' + im.name, im.blob);
  z.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W_NS}><w:body>${bodyXml}</w:body></w:document>`);
  return z.generateAsync({ type: 'blob', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
}

/* ---------------- PDF → Word ---------------- */
const pdfToWord = {
  id: 'pdf-to-word', cat: 'from', icon: 'word', name: 'PDF to Word', blurb: 'Turn a PDF into an editable .docx document.',
  accept: PDF, keywords: 'docx doc convert editable microsoft',
  async setup(ctx) {
    const f = ctx.files[0];
    let mode = 'text';
    ctx.main.append(fileSummary([f]));
    ctx.side.append(choice('w-mode', [
      { value: 'text', label: 'Editable text', desc: 'Paragraphs and headings you can edit. Images and complex layouts are left out.' },
      { value: 'layout', label: 'Exact look', desc: 'Each page placed as a picture. Looks identical but text is not editable.' },
    ], mode, v => (mode = v)));
    ctx.setReady(true);
    ctx.action(async () => {
      const src = await openRender(f);
      if (!src) return null;
      const n = src.numPages;
      let body = '';
      const images = [];
      let firstW = 612, firstH = 792;
      for (let i = 1; i <= n; i++) {
        ctx.progress(`Reading page ${i} of ${n}`, (i - 1) / n);
        const page = await src.getPage(i);
        const vp = page.getViewport({ scale: 1 });
        if (i === 1) { firstW = vp.width; firstH = vp.height; }
        if (mode === 'layout') {
          const c = await renderPage(src, i, { scale: 2 });
          images.push({ rid: 'rIdImg' + i, name: `page${i}.png`, blob: await canvasBlob(c, 'image/png') });
          const run = imageRun('rIdImg' + i, i, vp.width * 0.995, vp.height * 0.985);
          const last = i === n;
          body += `<w:p><w:pPr><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/>${last ? '' : sect(vp.width, vp.height, 0)}</w:pPr>${run}</w:p>`;
          if (last) body += sect(vp.width, vp.height, 0);
          continue;
        }
        const { lines } = await pageText(page);
        const paras = paragraphs(lines);
        const sizes = paras.flatMap(p => Array(Math.ceil(p.text.length / 40)).fill(Math.round(p.size)));
        sizes.sort((a, b) => a - b);
        const body0 = sizes[Math.floor(sizes.length / 2)] || 11;
        paras.forEach((p, k) => {
          const heading = p.size >= body0 * 1.25 && p.text.length < 160;
          const sz = Math.max(16, Math.min(72, Math.round((heading ? p.size : Math.max(9, Math.min(14, p.size))) * 2)));
          const br = k === 0 && i > 1 ? '<w:pageBreakBefore/>' : '';
          body += `<w:p><w:pPr>${br}<w:spacing w:after="${heading ? 120 : 160}"/></w:pPr><w:r><w:rPr>${heading ? '<w:b/>' : ''}<w:sz w:val="${sz}"/></w:rPr><w:t xml:space="preserve">${xml(p.text)}</w:t></w:r></w:p>`;
        });
        if (!paras.length) body += `<w:p><w:pPr>${i > 1 ? '<w:pageBreakBefore/>' : ''}</w:pPr></w:p>`;
        page.cleanup();
      }
      if (mode === 'text') body += sect(firstW, firstH, 1080);
      src.destroy();
      ctx.progress('Writing document', 1);
      const blob = await buildDocx(body, images);
      const empty = mode === 'text' && !/<w:t /.test(body);
      return { files: [{ name: baseName(f.name) + '.docx', blob }], note: empty ? 'No selectable text was found. This PDF is probably a scan, so try the Exact look option.' : null };
    }, 'Convert to Word');
  },
};

/* ---------------- PDF → Excel ---------------- */
function tableFromLines(lines) {
  const starts = lines.flatMap(l => l.cells.map(c => c.x)).sort((a, b) => a - b);
  const cols = [];
  for (const x of starts) {
    const c = cols[cols.length - 1];
    if (c && x - c.max < 14) { c.max = x; c.sum += x; c.n++; } else cols.push({ min: x, max: x, sum: x, n: 1 });
  }
  const pos = cols.map(c => c.sum / c.n);
  return lines.map(l => {
    const row = Array(pos.length).fill('');
    for (const c of l.cells) {
      let best = 0;
      for (let k = 0; k < pos.length; k++) if (Math.abs(pos[k] - c.x) < Math.abs(pos[best] - c.x)) best = k;
      row[best] = row[best] ? row[best] + ' ' + c.text : c.text;
    }
    return row.map(v => {
      const t = v.trim();
      if (/^[-+]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.test(t) && !/^0\d/.test(t)) return +t.replace(/,/g, '');
      return t;
    });
  });
}
const pdfToExcel = {
  id: 'pdf-to-excel', cat: 'from', icon: 'excel', name: 'PDF to Excel', blurb: 'Pull tables out of a PDF into a spreadsheet.',
  accept: PDF, keywords: 'xlsx spreadsheet table csv convert',
  async setup(ctx) {
    const f = ctx.files[0];
    let mode = 'sheets', format = 'xlsx';
    ctx.main.append(fileSummary([f]));
    ctx.side.append(
      choice('x-mode', [{ value: 'sheets', label: 'One sheet per page' }, { value: 'one', label: 'All pages in one sheet' }], mode, v => (mode = v)),
      field('Format', select([['xlsx', 'Excel (.xlsx)'], ['csv', 'CSV (.csv)']], format, v => (format = v))),
      h('p', { class: 'muted' }, 'Works best with PDFs that contain real text. Scanned pages have no text to extract.'));
    ctx.setReady(true);
    ctx.action(async () => {
      const XLSX = await loadScript('xlsx.full.min.js', 'XLSX');
      const src = await openRender(f);
      if (!src) return null;
      const sheets = [];
      for (let i = 1; i <= src.numPages; i++) {
        ctx.progress(`Reading page ${i} of ${src.numPages}`, (i - 1) / src.numPages);
        const { lines } = await pageText(await src.getPage(i));
        sheets.push(tableFromLines(lines));
      }
      src.destroy();
      const wb = XLSX.utils.book_new();
      if (mode === 'one' || format === 'csv') {
        const all = sheets.flatMap((s, i) => (i ? [[]] : []).concat(s));
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(all.length ? all : [['']]), 'Sheet1');
      } else sheets.forEach((s, i) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(s.length ? s : [['']]), 'Page ' + (i + 1)));
      if (format === 'csv') {
        const csv = XLSX.utils.sheet_to_csv(wb.Sheets.Sheet1);
        return [{ name: baseName(f.name) + '.csv', blob: new Blob(['﻿' + csv], { type: 'text/csv' }) }];
      }
      const out = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
      return [{ name: baseName(f.name) + '.xlsx', blob: new Blob([out], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }) }];
    }, 'Convert to Excel');
  },
};

/* ---------------- PDF → Text ---------------- */
const pdfToText = {
  id: 'pdf-to-text', cat: 'from', icon: 'text', name: 'PDF to Text', blurb: 'Extract all the text into a plain .txt file.',
  accept: PDF, keywords: 'txt extract copy plain',
  async setup(ctx) {
    const f = ctx.files[0];
    const preview = h('pre', { class: 'text-preview' }, 'Reading…');
    ctx.main.append(preview);
    const src = await openRender(f);
    if (!src) return false;
    let text = '';
    for (let i = 1; i <= src.numPages; i++) {
      if (!ctx.alive()) return;
      const { lines } = await pageText(await src.getPage(i));
      text += (i > 1 ? '\n\n' : '') + paragraphs(lines).map(p => p.text).join('\n\n');
      preview.textContent = text.slice(0, 20000) + (text.length > 20000 ? '\n…' : '');
    }
    src.destroy();
    if (!text.trim()) preview.textContent = 'No selectable text was found. This PDF is probably a scanned image.';
    const copy = h('button', { class: 'btn ghost', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied'; } catch { copy.textContent = 'Copy blocked here'; } } }, 'Copy all text');
    ctx.side.append(h('p', { class: 'muted' }, `${text.length.toLocaleString()} characters`), copy);
    ctx.setReady(!!text.trim(), 'This PDF has no text to extract.');
    ctx.action(async () => [{ name: baseName(f.name) + '.txt', blob: new Blob([text], { type: 'text/plain' }) }], 'Save as .txt');
  },
};

/* ---------------- PDF → JPG / PNG ---------------- */
const pdfToImage = {
  id: 'pdf-to-jpg', cat: 'from', icon: 'image', name: 'PDF to JPG', blurb: 'Save every page as a JPG or PNG image.',
  accept: PDF, keywords: 'png image picture export pages convert',
  async setup(ctx) {
    const f = ctx.files[0];
    let fmt = 'jpg', dpi = 150, which = 'all', rangeStr = '1';
    ctx.main.append(fileSummary([f]));
    const rangeIn = h('input', { class: 'input', value: rangeStr, 'aria-label': 'Pages', oninput: e => (rangeStr = e.target.value) });
    ctx.side.append(
      field('Format', select([['jpg', 'JPG (smaller files)'], ['png', 'PNG (lossless, sharp text)']], fmt, v => (fmt = v))),
      field('Quality', select([['72', 'Low · 72 DPI'], ['150', 'Normal · 150 DPI'], ['300', 'High · 300 DPI']], '150', v => (dpi = +v))),
      field('Pages', select([['all', 'All pages'], ['some', 'Choose pages']], which, v => { which = v; rangeWrap.hidden = v === 'all'; })),
      h('div', { hidden: true, class: 'rw' }, rangeIn));
    const rangeWrap = ctx.side.querySelector('.rw');
    ctx.setReady(true);
    ctx.action(async () => {
      const src = await openRender(f);
      if (!src) return null;
      const nums = which === 'all' ? Array.from({ length: src.numPages }, (_, i) => i + 1) : [...new Set(parseRanges(rangeStr, src.numPages).flat())];
      const res = [];
      for (const [k, i] of nums.entries()) {
        ctx.progress(`Page ${i} (${k + 1} of ${nums.length})`, k / nums.length);
        const c = await renderPage(src, i, { scale: dpi / 72 });
        res.push({ name: `${baseName(f.name)}-${String(i).padStart(String(src.numPages).length, '0')}.${fmt}`, blob: await canvasBlob(c, fmt === 'png' ? 'image/png' : 'image/jpeg', 0.9) });
        c.width = c.height = 0;
      }
      src.destroy();
      return { files: res, zipName: baseName(f.name) + '-images' };
    }, 'Convert to images');
  },
};

/* ---------------- Images → PDF ---------------- */
const SIZES = { a4: [595.28, 841.89], letter: [612, 792], legal: [612, 1008] };
const imgToPdf = {
  id: 'jpg-to-pdf', cat: 'to', icon: 'image', name: 'JPG to PDF', blurb: 'Turn photos, scans and screenshots into a PDF.',
  accept: 'image/*,.jpg,.jpeg,.png,.webp,.gif,.bmp', multiple: true, pickLabel: 'Choose images', keywords: 'png image photo picture scan convert',
  async setup(ctx) {
    const files = ctx.files;
    let size = 'fit', orient = 'auto', margin = 0, quality = 'original';
    const thumb = async f => { const u = URL.createObjectURL(f); const im = await loadImage(u); const c = h('canvas', { width: 64, height: Math.round(64 * im.naturalHeight / im.naturalWidth) || 64 }); c.getContext('2d').drawImage(im, 0, 0, c.width, c.height); URL.revokeObjectURL(u); return c; };
    const list = fileList(files, { thumb, onChange: () => ctx.setReady(files.length > 0, 'Add at least one image.') });
    ctx.main.append(h('p', { class: 'lead' }, 'Each image becomes a page. Drag to change the order.'), list);
    ctx.main.append(dropzone({ accept: imgToPdf.accept, multiple: true, compact: true, label: 'Add more images', hint: '', onFiles: fs => { files.push(...fs); list.redraw(); ctx.setReady(true); } }));
    ctx.side.append(
      field('Page size', select([['fit', 'Same as image'], ['a4', 'A4'], ['letter', 'US Letter'], ['legal', 'US Legal']], size, v => (size = v))),
      field('Orientation', select([['auto', 'Automatic'], ['portrait', 'Portrait'], ['landscape', 'Landscape']], orient, v => (orient = v))),
      field('Margin', select([['0', 'None'], ['18', 'Small'], ['48', 'Large']], '0', v => (margin = +v))),
      field('Image quality', select([['original', 'Original'], ['2400', 'Reduce (max 2400 px)'], ['1400', 'Small file (max 1400 px)']], quality, v => (quality = v))));
    ctx.setReady(true);
    ctx.action(async () => {
      const doc = await L.PDFDocument.create();
      for (const [i, f] of files.entries()) {
        ctx.progress(`Adding ${f.name}`, i / files.length);
        const { img } = await embedImageFile(doc, f, quality === 'original' ? {} : { maxSide: +quality, quality: 0.82 });
        const iw = img.width, ih = img.height;
        let pw, ph;
        if (size === 'fit') { pw = iw * 0.75 + margin * 2; ph = ih * 0.75 + margin * 2; }
        else {
          [pw, ph] = SIZES[size];
          const land = orient === 'landscape' || (orient === 'auto' && iw > ih);
          if (land) [pw, ph] = [ph, pw];
        }
        const k = Math.min((pw - margin * 2) / iw, (ph - margin * 2) / ih);
        const w = iw * k, ht = ih * k;
        doc.addPage([pw, ph]).drawImage(img, { x: (pw - w) / 2, y: (ph - ht) / 2, width: w, height: ht });
      }
      return [{ name: (files.length === 1 ? baseName(files[0].name) : 'images') + '.pdf', blob: new Blob([await doc.save()], { type: 'application/pdf' }) }];
    }, 'Create PDF');
  },
};

/* ---------------- Rich text layout (Word → PDF) ---------------- */
async function fontsFor(doc, family) {
  const S = L.StandardFonts;
  const set = family === 'serif' ? [S.TimesRoman, S.TimesRomanBold, S.TimesRomanItalic, S.TimesRomanBoldItalic] : [S.Helvetica, S.HelveticaBold, S.HelveticaOblique, S.HelveticaBoldOblique];
  const [r, b, i, bi] = await Promise.all(set.map(f => doc.embedFont(f)));
  const mono = await doc.embedFont(S.Courier);
  return (bold, ital, isMono) => isMono ? mono : bold && ital ? bi : bold ? b : ital ? i : r;
}

class Flow {
  constructor(doc, font, { size = [595.28, 841.89], margin = 64 } = {}) {
    Object.assign(this, { doc, font, W: size[0], H: size[1], M: margin });
    this.maxW = this.W - 2 * margin;
    this.newPage();
  }
  newPage() { this.page = this.doc.addPage([this.W, this.H]); this.y = this.H - this.M; }
  ensure(h) { if (this.y - h < this.M) this.newPage(); }
  space(h) { this.y -= h; if (this.y < this.M) this.newPage(); }
  /** runs: [{text, bold, italic, underline, mono, color, br}] */
  paragraph(runs, { size = 11, indent = 0, bullet = null, after = 8, lineH = 1.35, align = 'left', width } = {}) {
    const maxW = (width ?? this.maxW) - indent;
    const toks = [];
    for (const r of runs) {
      if (r.br) { toks.push({ br: true }); continue; }
      const font = this.font(r.bold, r.italic, r.mono);
      const sz = r.size || size;
      for (const part of safeText(font, r.text).split(/(\s+)/)) {
        if (!part) continue;
        const sp = /^\s+$/.test(part);
        toks.push({ text: sp ? ' ' : part, sp, font, size: sz, w: font.widthOfTextAtSize(sp ? ' ' : part, sz), r });
      }
    }
    const lines = [];
    let line = [], w = 0;
    const push = () => { while (line.length && line[line.length - 1].sp) w -= line.pop().w; lines.push({ toks: line, w }); line = []; w = 0; };
    for (const t of toks) {
      if (t.br) { push(); continue; }
      if (t.sp && !line.length) continue;
      if (!t.sp && w + t.w > maxW && line.length) push();
      if (!t.sp && t.w > maxW) { // a very long word: hard-break it
        let s = t.text;
        while (s) {
          let k = s.length;
          while (k > 1 && t.font.widthOfTextAtSize(s.slice(0, k), t.size) > maxW - w) k--;
          const piece = s.slice(0, k);
          line.push({ ...t, text: piece, w: t.font.widthOfTextAtSize(piece, t.size) }); w += line[line.length - 1].w;
          s = s.slice(k); if (s) push();
        }
        continue;
      }
      line.push(t); w += t.w;
    }
    if (line.length) push();
    const lh = size * lineH;
    lines.forEach((ln, li) => {
      const big = Math.max(size, ...ln.toks.map(t => t.size));
      this.ensure(big * lineH);
      const base = this.y - big * 1.0;
      let x = this.M + indent + (align === 'center' ? (maxW - ln.w) / 2 : align === 'right' ? maxW - ln.w : 0);
      if (li === 0 && bullet) {
        const bf = this.font(false, false);
        const bt = safeText(bf, bullet);
        this.page.drawText(bt, { x: this.M + indent - bf.widthOfTextAtSize(bt, size) - 6, y: base, size, font: bf });
      }
      for (const t of ln.toks) {
        const color = t.r.color || L.rgb(0.1, 0.1, 0.12);
        if (!t.sp) this.page.drawText(t.text, { x, y: base, size: t.size, font: t.font, color });
        if (t.r.underline) this.page.drawLine({ start: { x, y: base - 1.5 }, end: { x: x + t.w, y: base - 1.5 }, thickness: 0.6, color });
        x += t.w;
      }
      this.y -= Math.max(lh, big * lineH);
    });
    this.space(after);
  }
  image(img, wPt, hPt) {
    let w = wPt, ht = hPt;
    if (w > this.maxW) { ht *= this.maxW / w; w = this.maxW; }
    const maxH = this.H - 2 * this.M;
    if (ht > maxH) { w *= maxH / ht; ht = maxH; }
    this.ensure(ht);
    this.page.drawImage(img, { x: this.M, y: this.y - ht, width: w, height: ht });
    this.space(ht + 8);
  }
  table(rows, size = 9.5) {
    const ncol = Math.max(...rows.map(r => r.length));
    if (!ncol) return;
    const font = this.font(false, false), bold = this.font(true, false);
    const pad = 4;
    const want = Array(ncol).fill(20);
    rows.forEach(r => r.forEach((c, i) => { want[i] = Math.max(want[i], Math.min(220, font.widthOfTextAtSize(safeText(font, c.text), size) + pad * 2)); }));
    const sum = want.reduce((a, b) => a + b, 0);
    const widths = want.map(v => v * this.maxW / Math.max(sum, this.maxW * 0.6));
    const wrap = (text, f, w) => {
      const out = []; let cur = '';
      for (const word of safeText(f, text).split(/\s+/)) {
        const t = cur ? cur + ' ' + word : word;
        if (f.widthOfTextAtSize(t, size) > w && cur) { out.push(cur); cur = word; } else cur = t;
      }
      out.push(cur);
      return out;
    };
    const lh = size * 1.3;
    rows.forEach((r, ri) => {
      const cells = widths.map((w, i) => { const c = r[i] || { text: '' }; const f = c.bold || c.head ? bold : font; return { f, lines: wrap(c.text, f, w - pad * 2), head: c.head }; });
      const rh = Math.max(...cells.map(c => c.lines.length)) * lh + pad * 2;
      this.ensure(rh);
      let x = this.M;
      cells.forEach((c, i) => {
        const w = widths[i];
        if (c.head) this.page.drawRectangle({ x, y: this.y - rh, width: w, height: rh, color: L.rgb(0.93, 0.95, 0.94) });
        this.page.drawRectangle({ x, y: this.y - rh, width: w, height: rh, borderColor: L.rgb(0.7, 0.72, 0.72), borderWidth: 0.5 });
        c.lines.forEach((t, k) => t && this.page.drawText(t, { x: x + pad, y: this.y - pad - size - k * lh + 1, size, font: c.f, color: L.rgb(0.1, 0.1, 0.12) }));
        x += w;
      });
      this.y -= rh;
    });
    this.space(10);
  }
}

function runsOf(node, st = {}) {
  const out = [];
  for (const n of node.childNodes) {
    if (n.nodeType === 3) { if (n.textContent) out.push({ text: n.textContent.replace(/\s+/g, ' '), ...st }); continue; }
    if (n.nodeType !== 1) continue;
    const t = n.tagName.toLowerCase();
    if (t === 'br') { out.push({ br: true }); continue; }
    if (t === 'img' || t === 'ul' || t === 'ol' || t === 'table') continue;
    const s = { ...st };
    if (t === 'strong' || t === 'b') s.bold = true;
    if (t === 'em' || t === 'i') s.italic = true;
    if (t === 'u') s.underline = true;
    if (t === 'code') s.mono = true;
    if (t === 'a') { s.underline = true; s.color = L.rgb(0.1, 0.35, 0.75); }
    out.push(...runsOf(n, s));
  }
  return out;
}

async function embedDataImage(doc, src) {
  try {
    const m = src.match(/^data:(image\/[\w+.-]+);base64,(.*)$/);
    if (!m) return null;
    const bytes = Uint8Array.from(atob(m[2]), c => c.charCodeAt(0));
    if (m[1] === 'image/png') return await doc.embedPng(bytes);
    if (m[1] === 'image/jpeg') return await doc.embedJpg(bytes);
    const im = await loadImage(src);
    const c = h('canvas', { width: im.naturalWidth, height: im.naturalHeight });
    c.getContext('2d').drawImage(im, 0, 0);
    return await doc.embedPng(new Uint8Array(await (await canvasBlob(c)).arrayBuffer()));
  } catch { return null; }
}

async function layoutHtml(flow, root) {
  const HS = { title: 28, h1: 22, h2: 18, h3: 15, h4: 13, h5: 12, h6: 11 };
  const walk = async (el, depth = 0) => {
    for (const n of el.children) {
      const t = n.tagName.toLowerCase();
      if (HS[t]) { const sz = n.classList.contains('title') ? HS.title : HS[t]; flow.space(sz * 0.5); flow.paragraph(runsOf(n, { bold: true }), { size: sz, after: 6, lineH: 1.2 }); continue; }
      if (t === 'p' || t === 'div' || t === 'blockquote' || t === 'pre') {
        const imgs = n.querySelectorAll('img');
        const runs = runsOf(n, t === 'pre' ? { mono: true } : {});
        if (runs.some(r => r.br || r.text.trim())) flow.paragraph(runs, { indent: t === 'blockquote' ? 24 : 0 });
        else if (!imgs.length) flow.space(8);
        for (const img of imgs) {
          const e = await embedDataImage(flow.doc, img.getAttribute('src') || '');
          if (e) flow.image(e, e.width * 0.75, e.height * 0.75);
        }
        continue;
      }
      if (t === 'ul' || t === 'ol') {
        let k = 0;
        for (const li of n.children) {
          k++;
          const runs = runsOf(li);
          flow.paragraph(runs, { indent: 22 + depth * 20, bullet: t === 'ol' ? `${k}.` : '•', after: 3 });
          for (const sub of li.querySelectorAll(':scope > ul, :scope > ol')) await walk({ children: [sub] }, depth + 1);
        }
        flow.space(6);
        continue;
      }
      if (t === 'table') {
        const rows = [...n.querySelectorAll('tr')].map((tr, ri) => [...tr.children].map(td => ({ text: td.textContent.replace(/\s+/g, ' ').trim(), head: td.tagName === 'TH' || (ri === 0 && !!td.querySelector('strong')) })));
        flow.table(rows);
        continue;
      }
      if (t === 'img') { const e = await embedDataImage(flow.doc, n.getAttribute('src') || ''); if (e) flow.image(e, e.width * 0.75, e.height * 0.75); continue; }
      if (n.children.length) await walk(n, depth);
      else if (n.textContent.trim()) flow.paragraph(runsOf(n));
    }
  };
  await walk(root);
}

const wordToPdf = {
  id: 'word-to-pdf', cat: 'to', icon: 'word', name: 'Word to PDF', blurb: 'Convert .docx documents into PDF.',
  accept: '.docx', multiple: true, pickLabel: 'Choose Word files', keywords: 'docx doc microsoft convert',
  note: 'Works with .docx files. For old .doc files, open them in Word or a free office app and save as .docx first.',
  async setup(ctx) {
    let size = 'a4', family = 'sans';
    ctx.main.append(fileSummary(ctx.files));
    ctx.side.append(
      field('Page size', select([['a4', 'A4'], ['letter', 'US Letter']], size, v => (size = v))),
      field('Font', select([['sans', 'Sans serif (Helvetica)'], ['serif', 'Serif (Times)']], family, v => (family = v))),
      h('p', { class: 'muted' }, 'Keeps headings, paragraphs, bold and italic text, lists, tables and pictures. Exotic layouts such as text boxes and columns are simplified.'));
    ctx.setReady(true);
    ctx.action(async () => {
      const mammoth = await loadScript('mammoth.browser.min.js', 'mammoth');
      const res = [];
      for (const [i, f] of ctx.files.entries()) {
        ctx.progress(`Converting ${f.name}`, i / ctx.files.length);
        const { value } = await mammoth.convertToHtml({ arrayBuffer: await f.arrayBuffer() }, { styleMap: ["p[style-name='Title'] => h1.title:fresh", "p[style-name='Subtitle'] => h2:fresh"] });
        const dom = new DOMParser().parseFromString(`<body>${value}</body>`, 'text/html');
        const doc = await L.PDFDocument.create();
        const flow = new Flow(doc, await fontsFor(doc, family), { size: SIZES[size] });
        await layoutHtml(flow, dom.body);
        doc.setTitle(baseName(f.name));
        res.push({ name: baseName(f.name) + '.pdf', blob: new Blob([await doc.save()], { type: 'application/pdf' }) });
      }
      return { files: res, zipName: 'word-to-pdf' };
    }, 'Convert to PDF');
  },
};

/* ---------------- Excel → PDF ---------------- */
const excelToPdf = {
  id: 'excel-to-pdf', cat: 'to', icon: 'excel', name: 'Excel to PDF', blurb: 'Turn spreadsheets into neat, printable PDF tables.',
  accept: '.xlsx,.xls,.xlsm,.ods,.csv', multiple: true, pickLabel: 'Choose spreadsheets', keywords: 'xlsx xls csv spreadsheet sheet table convert',
  async setup(ctx) {
    let size = 'a4', grid = true;
    ctx.main.append(fileSummary(ctx.files));
    ctx.side.append(
      field('Page size', select([['a4', 'A4'], ['letter', 'US Letter']], size, v => (size = v))),
      checkbox('Draw cell borders', grid, v => (grid = v)),
      h('p', { class: 'muted' }, 'Every sheet is included. Columns shrink to fit the page width, and wide sheets switch to landscape.'));
    ctx.setReady(true);
    ctx.action(async () => {
      const XLSX = await loadScript('xlsx.full.min.js', 'XLSX');
      const res = [];
      for (const [fi, f] of ctx.files.entries()) {
        ctx.progress(`Converting ${f.name}`, fi / ctx.files.length);
        const wb = XLSX.read(await f.arrayBuffer(), { type: 'array', cellDates: true });
        const doc = await L.PDFDocument.create();
        const font = await doc.embedFont(L.StandardFonts.Helvetica), bold = await doc.embedFont(L.StandardFonts.HelveticaBold);
        for (const name of wb.SheetNames) {
          let rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: '', blankrows: false });
          rows = rows.map(r => r.map(v => safeText(font, String(v ?? '')))).filter(r => r.some(v => v.trim()));
          if (!rows.length) continue;
          let ncol = Math.max(...rows.map(r => r.length));
          while (ncol > 1 && rows.every(r => !String(r[ncol - 1] ?? '').trim())) ncol--;
          const base = 9;
          const want = Array.from({ length: ncol }, (_, c) => Math.min(240, Math.max(24, ...rows.map(r => font.widthOfTextAtSize(String(r[c] ?? ''), base) + 10))));
          const total = want.reduce((a, b) => a + b, 0);
          let [W, H] = SIZES[size];
          const M = 32;
          if (total > W - 2 * M) [W, H] = [H, W];
          const k = Math.max(5.5 / base, Math.min(1, (W - 2 * M) / total));
          const fs = base * k;
          const widths = want.map(v => v * k * Math.min(1, (W - 2 * M) / (total * k)));
          const lh = fs * 1.25, pad = 3 * k + 1;
          const wrap = (t, f, w) => { const out = []; let cur = ''; for (const word of t.split(/\s+/)) { const tt = cur ? cur + ' ' + word : word; if (f.widthOfTextAtSize(tt, fs) > w && cur) { out.push(cur); cur = word; } else cur = tt; } out.push(cur); return out.map(s => { while (s && f.widthOfTextAtSize(s, fs) > w) s = s.slice(0, -1); return s; }); };
          let page, y;
          const newPage = () => {
            page = doc.addPage([W, H]); y = H - M;
            page.drawText(safeText(bold, name), { x: M, y: y - 10, size: 10, font: bold, color: L.rgb(0.25, 0.3, 0.3) }); y -= 20;
          };
          const drawRow = (r, head) => {
            const f = head ? bold : font;
            const cells = widths.map((w, c) => wrap(String(r[c] ?? ''), f, w - pad * 2));
            const rh = Math.max(...cells.map(c => c.length)) * lh + pad * 2;
            if (y - rh < M) { newPage(); if (!head) drawRow(rows[0], true); }
            let x = M;
            cells.forEach((lines, c) => {
              const w = widths[c];
              if (head) page.drawRectangle({ x, y: y - rh, width: w, height: rh, color: L.rgb(0.92, 0.95, 0.93) });
              if (grid) page.drawRectangle({ x, y: y - rh, width: w, height: rh, borderColor: L.rgb(0.75, 0.78, 0.77), borderWidth: 0.4 });
              const num = /^[-+$€£]?[\d,.]+%?$/.test(String(r[c] ?? '').trim());
              lines.forEach((t, li) => {
                if (!t) return;
                const tw = f.widthOfTextAtSize(t, fs);
                page.drawText(t, { x: num ? x + w - pad - tw : x + pad, y: y - pad - fs * 0.85 - li * lh, size: fs, font: f, color: L.rgb(0.08, 0.1, 0.1) });
              });
              x += w;
            });
            y -= rh;
          };
          newPage();
          rows.forEach((r, i) => drawRow(r, i === 0));
        }
        if (!doc.getPageCount()) throw new Error(`${f.name} has no data to convert.`);
        res.push({ name: baseName(f.name) + '.pdf', blob: new Blob([await doc.save()], { type: 'application/pdf' }) });
      }
      return { files: res, zipName: 'excel-to-pdf' };
    }, 'Convert to PDF');
  },
};

export { Flow, fontsFor, pageText, buildDocx, xml as docxText };
export const tools = [pdfToWord, pdfToExcel, pdfToImage, pdfToText, wordToPdf, excelToPdf, imgToPdf];
