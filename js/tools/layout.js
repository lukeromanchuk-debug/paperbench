// Page layout tools: several pages per sheet / booklets, and headers, footers & Bates numbers.
import { h, L, openPdf, openRender, saveDoc, baseName, renderPage, safeText, hexColor, visualBox, anchorFor } from '../core.js';
import { field, choice, select, numberInput, checkbox, fileList, dropzone } from '../ui.js';
import { PDF } from './organize.js';

const SHEETS = { a4: [595.28, 841.89, 'A4'], letter: [612, 792, 'Letter'], a3: [841.89, 1190.55, 'A3'], legal: [612, 1008, 'Legal'], tabloid: [792, 1224, 'Tabloid'] };
const mm = v => v * 72 / 25.4;

/** Visual size of a pdf-lib page (after its own rotation), using the crop box. */
function pageSize(page) {
  const vb = visualBox(page);
  return { w: vb.vw, h: vb.vh, r: vb.r, b: vb.b };
}
/** Draw an embedded page so it looks the way a reader sees it (honours /Rotate), fitted into a cell. */
function drawFitted(sheet, emb, info, cell, { border, align = 'center' } = {}) {
  const s = Math.min(cell.w / info.w, cell.h / info.h);
  const w = info.w * s, hh = info.h * s;
  const X = align === 'right' ? cell.x + cell.w - w : align === 'left' ? cell.x : cell.x + (cell.w - w) / 2;
  const Y = cell.y + (cell.h - hh) / 2;
  const bw = emb.width * s, bh = emb.height * s; // unrotated box, scaled
  const at = { 0: [X, Y], 90: [X, Y + bw], 180: [X + bw, Y + bh], 270: [X + bh, Y] }[info.r];
  sheet.drawPage(emb, { x: at[0], y: at[1], xScale: s, yScale: s, rotate: L.degrees(-info.r) });
  if (border) sheet.drawRectangle({ x: X, y: Y, width: w, height: hh, borderColor: L.rgb(0.6, 0.6, 0.6), borderWidth: 0.6 });
}

/** Which source page goes on each side of each booklet sheet. n is a multiple of 4; null = blank. */
export function bookletOrder(count) {
  const n = Math.ceil(count / 4) * 4, out = [];
  const pg = i => (i < count ? i : null);
  for (let s = 0; s < n / 4; s++) {
    out.push([pg(n - 1 - 2 * s), pg(2 * s)]); // front: left, right
    out.push([pg(2 * s + 1), pg(n - 2 - 2 * s)]); // back
  }
  return out;
}
const GRIDS = { 2: [[1, 2], [2, 1]], 4: [[2, 2]], 6: [[2, 3], [3, 2]], 8: [[2, 4], [4, 2]], 9: [[3, 3]], 16: [[4, 4]] };

/** Works out sheet size, orientation and grid. Returns { W, H, cols, rows, cells } with cells in PDF points (y up). */
function planSheet(o, first) {
  const per = o.mode === 'booklet' ? 2 : o.per;
  const margin = mm(o.margin), gap = per > 1 ? mm(o.gap) : 0;
  let base = o.sheet === 'same' ? [first.w, first.h] : SHEETS[o.sheet];
  if (o.sheet === 'double') base = [first.w * 2, first.h];
  const shapes = o.sheet === 'double' ? [[base[0], base[1]]]
    : o.orient === 'portrait' ? [[Math.min(base[0], base[1]), Math.max(base[0], base[1])]]
    : o.orient === 'landscape' ? [[Math.max(base[0], base[1]), Math.min(base[0], base[1])]]
    : [[Math.min(base[0], base[1]), Math.max(base[0], base[1])], [Math.max(base[0], base[1]), Math.min(base[0], base[1])]];
  const grids = o.mode === 'booklet' ? [[2, 1]] : GRIDS[per];
  let best = null;
  for (const [W, H] of shapes) for (const [cols, rows] of grids) {
    const cw = (W - 2 * margin - gap * (cols - 1)) / cols, ch = (H - 2 * margin - gap * (rows - 1)) / rows;
    if (cw <= 10 || ch <= 10) continue;
    const s = Math.min(cw / first.w, ch / first.h);
    if (!best || s > best.s + 1e-6) best = { W, H, cols, rows, cw, ch, s };
  }
  if (!best) throw new Error('The margins are too big for this sheet.');
  const { W, H, cols, rows, cw, ch } = best;
  const cells = [];
  for (let i = 0; i < cols * rows; i++) {
    const [c, r] = o.order === 'down' && o.mode !== 'booklet' ? [Math.floor(i / rows), i % rows] : [i % cols, Math.floor(i / cols)];
    cells.push({ x: margin + c * (cw + gap), y: H - margin - (r + 1) * ch - r * gap, w: cw, h: ch });
  }
  return { ...best, cells, per };
}

/* ================= Print layout ================= */
const printLayout = {
  id: 'print-layout', cat: 'organize', name: 'Print layout', blurb: 'Fit several pages on one sheet, or print a folded booklet.',
  iconSvg: '<rect x="3" y="3" width="18" height="18" rx="2"/><rect x="6" y="6" width="5" height="5" rx=".5"/><rect x="13" y="6" width="5" height="5" rx=".5"/><rect x="6" y="13" width="5" height="5" rx=".5"/><rect x="13" y="13" width="5" height="5" rx=".5"/>',
  accept: PDF, keywords: 'n-up nup 2 up 4 up pages per sheet handout booklet imposition print fold saddle stitch zine save paper',
  async setup(ctx) {
    const f = ctx.files[0];
    const src = await openRender(f);
    if (!src) return false;
    const n = src.numPages;
    const sizes = [];
    for (let i = 1; i <= Math.min(n, 3); i++) {
      const pg = await src.getPage(i), vp = pg.getViewport({ scale: 1 });
      sizes.push({ w: vp.width, h: vp.height });
    }
    const first = sizes[0];
    const guessLetter = Math.abs(first.w - 612) < 6 && Math.abs(first.h - 792) < 6;
    const o = { mode: 'nup', per: 2, sheet: guessLetter ? 'letter' : 'a4', orient: 'auto', order: 'across', margin: 8, gap: 4, border: false };
    const thumbs = new Map();
    const thumb = i => { if (!thumbs.has(i)) thumbs.set(i, renderPage(src, i + 1, { maxW: 260 })); return thumbs.get(i); };
    const stage = h('div', { class: 'pl-stage' });
    const info = h('p', { class: 'muted' });
    const bookletHelp = h('p', { class: 'note', hidden: true }, 'Print double-sided and choose "flip on short edge". Fold the stack in half and staple along the fold.');
    let drawId = 0;
    const draw = async () => {
      const my = ++drawId;
      let plan;
      try { plan = planSheet(o, first); } catch (e) { info.textContent = e.message; ctx.setReady(false, e.message); return; }
      ctx.setReady(true);
      const sheets = o.mode === 'booklet' ? bookletOrder(n) : Array.from({ length: Math.ceil(n / plan.per) }, (_, s) => Array.from({ length: plan.per }, (_, k) => (s * plan.per + k < n ? s * plan.per + k : null)));
      const k = sheets.length, unit = o.mode === 'booklet' ? (k === 1 ? 'printed side' : 'printed sides') : (k === 1 ? 'sheet' : 'sheets');
      const paper = o.sheet === 'double' ? ', each two pages wide' : ` of ${o.sheet === 'same' ? 'paper the size of your pages' : SHEETS[o.sheet][2]}, ${plan.W > plan.H ? 'landscape' : 'portrait'}`;
      info.textContent = `${n} page${n === 1 ? '' : 's'} on ${k} ${unit}${paper}. ${plan.s >= 0.995 ? 'Pages keep their full size.' : `Pages are shrunk to ${Math.round(plan.s * 100)}%.`}`;
      const show = sheets.slice(0, o.mode === 'booklet' ? 4 : 2);
      const scale = 300 / Math.max(plan.W, plan.H);
      const cards = [];
      for (const [si, slots] of show.entries()) {
        const c = h('canvas', { width: Math.round(plan.W * scale * 2), height: Math.round(plan.H * scale * 2) });
        c.style.width = Math.round(plan.W * scale) + 'px';
        const g = c.getContext('2d'); g.scale(scale * 2, scale * 2);
        g.fillStyle = '#fff'; g.fillRect(0, 0, plan.W, plan.H);
        for (const [k, idx] of slots.entries()) {
          const cell = plan.cells[k];
          if (idx == null) continue;
          const pc = await thumb(idx);
          if (my !== drawId) return;
          const pw = pc.width, ph = pc.height, s = Math.min(cell.w / pw, cell.h / ph);
          const w = pw * s, hh = ph * s;
          const align = o.mode === 'booklet' ? (k === 0 ? 'right' : 'left') : 'center';
          const x = align === 'right' ? cell.x + cell.w - w : align === 'left' ? cell.x : cell.x + (cell.w - w) / 2;
          const y = plan.H - (cell.y + (cell.h + hh) / 2);
          g.drawImage(pc, x, y, w, hh);
          if (o.border) { g.strokeStyle = '#999'; g.lineWidth = 0.8; g.strokeRect(x, y, w, hh); }
          g.fillStyle = 'rgba(255,91,53,.9)'; g.font = `600 ${Math.max(9, plan.W / 40)}px Inter, sans-serif`;
          g.fillText(String(idx + 1), x + 4, y + Math.max(11, plan.W / 34));
        }
        if (o.mode === 'booklet') { g.setLineDash([4, 4]); g.strokeStyle = '#bbb'; g.beginPath(); g.moveTo(plan.W / 2, 0); g.lineTo(plan.W / 2, plan.H); g.stroke(); }
        const label = o.mode === 'booklet' ? `Sheet ${Math.floor(si / 2) + 1}, ${si % 2 ? 'back' : 'front'}` : `Sheet ${si + 1}`;
        cards.push(h('figure', { class: 'pl-sheet' }, c, h('figcaption', {}, label)));
      }
      if (my === drawId) stage.replaceChildren(...cards);
    };
    const perWrap = h('div', {}, field('Pages per sheet', select(Object.keys(GRIDS).map(k => [k, k]), '2', v => { o.per = +v; draw(); })),
      field('Order', select([['across', 'Across, then down'], ['down', 'Down, then across']], o.order, v => { o.order = v; draw(); })));
    const orientWrap = field('Orientation', select([['auto', 'Best fit'], ['portrait', 'Portrait'], ['landscape', 'Landscape']], o.orient, v => { o.orient = v; draw(); }));
    const sheetSel = select([...Object.entries(SHEETS).map(([k, v]) => [k, v[2]]), ['same', 'Same as the pages'], ['double', 'Two pages wide (full size)']], o.sheet, v => { o.sheet = v; orientWrap.hidden = v === 'double'; draw(); });
    ctx.main.append(h('div', { class: 'panel' }, info, stage, bookletHelp));
    ctx.side.append(
      choice('pl-mode', [{ value: 'nup', label: 'Pages per sheet', desc: 'Handouts, notes, saving paper' }, { value: 'booklet', label: 'Booklet', desc: 'Fold in half to read like a book' }], o.mode, v => {
        o.mode = v; perWrap.hidden = v === 'booklet'; bookletHelp.hidden = v !== 'booklet';
        if (v === 'booklet' && o.orient === 'portrait') o.orient = 'auto';
        draw();
      }),
      perWrap,
      field('Sheet size', sheetSel), orientWrap,
      h('div', { class: 'two' },
        field('Margin', select([['0', 'None'], ['5', 'Small'], ['8', 'Normal'], ['15', 'Wide']], String(o.margin), v => { o.margin = +v; draw(); })),
        field('Space between', select([['0', 'None'], ['4', 'Small'], ['8', 'Normal']], String(o.gap), v => { o.gap = +v; draw(); }))),
      checkbox('Draw a thin border round each page', o.border, v => { o.border = v; draw(); }));
    await draw();
    ctx.action(async () => {
      const doc = await openPdf(f);
      if (!doc) return null;
      try { doc.getForm().flatten(); } catch { /* no form, or it can't be flattened */ }
      const pages = doc.getPages();
      const infos = pages.map(pageSize);
      const plan = planSheet(o, infos[0]);
      const out = await L.PDFDocument.create();
      ctx.progress('Placing pages…');
      const embeds = await out.embedPages(pages, infos.map(i => ({ left: i.b.x, bottom: i.b.y, right: i.b.x + i.b.width, top: i.b.y + i.b.height })));
      const sheets = o.mode === 'booklet' ? bookletOrder(pages.length) : Array.from({ length: Math.ceil(pages.length / plan.per) }, (_, s) => Array.from({ length: plan.per }, (_, k) => (s * plan.per + k < pages.length ? s * plan.per + k : null)));
      for (const slots of sheets) {
        const sheet = out.addPage([plan.W, plan.H]);
        slots.forEach((idx, k) => {
          if (idx == null) return;
          drawFitted(sheet, embeds[idx], infos[idx], plan.cells[k], { border: o.border, align: o.mode === 'booklet' ? (k === 0 ? 'right' : 'left') : 'center' });
        });
      }
      out.setTitle(doc.getTitle() || baseName(f.name));
      const blob = await saveDoc(out);
      return { files: [{ name: `${baseName(f.name)}-${o.mode === 'booklet' ? 'booklet' : o.per + '-up'}.pdf`, blob }],
        note: o.mode === 'booklet' ? 'Print double-sided, flipping on the short edge, then fold the stack in half.' : `${pages.length} pages on ${sheets.length} sheet${sheets.length === 1 ? '' : 's'}.` };
    }, 'Make layout');
  },
};

/* ================= Header, footer & Bates numbering ================= */
const SLOTS = [['tl', 'Top left'], ['tc', 'Top centre'], ['tr', 'Top right'], ['bl', 'Bottom left'], ['bc', 'Bottom centre'], ['br', 'Bottom right']];
const FONTS = { helv: ['Helvetica', 'Helvetica', 'HelveticaBold'], times: ['Times', 'TimesRoman', 'TimesRomanBold'], cour: ['Courier', 'Courier', 'CourierBold'] };
const today = () => new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' });

export function fillTemplate(t, v) {
  return t.replace(/\{(page|pages|bates|file|date)\}/gi, (_, k) => v[k.toLowerCase()] ?? '');
}
const bates = (o, n) => `${o.prefix}${String(n).padStart(o.digits, '0')}${o.suffix}`;

const headerFooter = {
  id: 'header-footer', cat: 'edit', name: 'Header, footer & Bates', blurb: 'Add headers, footers and Bates numbers to one or many PDFs.',
  iconSvg: '<rect x="4" y="2.5" width="16" height="19" rx="1.5"/><path d="M7 6h10M7 18h4M15 18h2"/><path d="M8 10h8M8 13h6" stroke-opacity=".45"/>',
  accept: PDF, multiple: true, keywords: 'header footer bates numbering legal discovery exhibit stamp document id running head date confidential',
  async setup(ctx) {
    const files = ctx.files;
    const o = { text: { tl: '', tc: '', tr: '', bl: '', bc: '', br: '{bates}' }, prefix: 'ABC', start: 1, digits: 6, suffix: '', font: 'helv', bold: false, size: 10, color: '#000000', margin: 24, skipFirst: false, box: false };
    const counts = new Map();
    const preview = h('div', { class: 'np-preview hf-preview' });
    let pageW = 595, scale = 1;
    const marks = Object.fromEntries(SLOTS.map(([k]) => [k, h('span', { class: 'np-mark hf-mark' })]));
    const usesBates = () => Object.values(o.text).some(t => /\{bates\}/i.test(t));
    const rangeNote = h('p', { class: 'muted' });
    const loadPreview = async () => {
      const src = await openRender(files[0]);
      if (!src) return false;
      const pg = await src.getPage(1);
      pageW = pg.getViewport({ scale: 1 }).width;
      const c = await renderPage(src, 1, { maxW: 420 });
      scale = c.width / pageW;
      preview.replaceChildren(c, ...Object.values(marks));
      return true;
    };
    const countPages = async () => {
      for (const f of files) if (!counts.has(f)) { const d = await openRender(f); counts.set(f, d ? d.numPages : 0); }
    };
    const upd = () => {
      const total = counts.get(files[0]) || 1;
      const v = { page: '1', pages: String(total), bates: bates(o, o.start), file: baseName(files[0]?.name || ''), date: today() };
      for (const [k] of SLOTS) {
        const t = o.skipFirst ? '' : fillTemplate(o.text[k], v);
        const m = marks[k];
        m.textContent = t; m.hidden = !t;
        const pad = o.margin * scale;
        Object.assign(m.style, {
          top: k[0] === 't' ? pad + 'px' : '', bottom: k[0] === 'b' ? pad + 'px' : '',
          left: k[1] === 'l' ? pad + 'px' : k[1] === 'c' ? '50%' : '', right: k[1] === 'r' ? pad + 'px' : '',
          transform: k[1] === 'c' ? 'translateX(-50%)' : '', color: o.color, fontSize: Math.max(6, o.size * scale) + 'px',
          fontFamily: { helv: 'Helvetica, Arial, sans-serif', times: '"Times New Roman", Times, serif', cour: '"Courier New", monospace' }[o.font], fontWeight: o.bold ? 700 : 400,
          background: o.box ? '#fff' : '',
        });
      }
      let n = 0;
      for (const f of files) n += counts.get(f) || 0;
      rangeNote.textContent = usesBates() && n ? `Bates numbers run from ${bates(o, o.start)} to ${bates(o, o.start + n - 1)} across ${files.length === 1 ? 'the file' : `${files.length} files, in the order listed`}.` : '';
      const any = Object.values(o.text).some(t => t.trim());
      ctx.setReady(files.length > 0 && any && Number.isFinite(o.start) && o.start >= 0, files.length ? 'Type some text in at least one box.' : 'Add a PDF.');
    };
    if (!(await loadPreview())) return false;
    await countPages();
    const list = fileList(files, { onChange: async () => { if (files.length) { await loadPreview(); await countPages(); } upd(); } });
    const inputs = SLOTS.map(([k, label]) => field(label, h('input', { class: 'input', value: o.text[k], placeholder: '', oninput: e => { o.text[k] = e.target.value; upd(); } })));
    ctx.main.append(
      h('div', { class: 'panel center' }, preview, h('p', { class: 'muted' }, o.skipFirst ? '' : 'Preview of the first page')),
      h('div', { class: 'panel hf-texts' },
        h('h3', {}, 'Text'),
        h('div', { class: 'hf-grid' }, inputs),
        h('p', { class: 'muted hf-tags' }, 'You can use ', ...['{page}', '{pages}', '{bates}', '{file}', '{date}'].flatMap((t, i) => [i ? ' ' : '', h('code', {}, t)]), '. For example ', h('code', {}, 'Page {page} of {pages}'), '.')),
      h('div', { class: 'panel' }, h('h3', {}, files.length > 1 ? 'Files (numbered in this order)' : 'File'), list,
        dropzone({ accept: PDF, multiple: true, compact: true, label: 'Add more PDFs', hint: '', onFiles: async fs => { files.push(...fs); list.redraw(); await countPages(); upd(); } })));
    ctx.side.append(
      h('h3', { class: 'side-sub' }, 'Bates number'),
      h('div', { class: 'two' },
        field('Prefix', h('input', { class: 'input', value: o.prefix, oninput: e => { o.prefix = e.target.value; upd(); } })),
        field('Suffix', h('input', { class: 'input', value: o.suffix, oninput: e => { o.suffix = e.target.value; upd(); } }))),
      h('div', { class: 'two' },
        field('Start at', numberInput(o.start, { min: 0, onInput: v => { o.start = Math.floor(v); upd(); } })),
        field('Digits', select([3, 4, 5, 6, 7, 8].map(d => [String(d), String(d)]), String(o.digits), v => { o.digits = +v; upd(); }))),
      rangeNote,
      h('h3', { class: 'side-sub' }, 'Look'),
      h('div', { class: 'two' },
        field('Font', select(Object.entries(FONTS).map(([k, v]) => [k, v[0]]), o.font, v => { o.font = v; upd(); })),
        field('Size', numberInput(o.size, { min: 5, max: 36, onInput: v => { o.size = v; upd(); } }))),
      h('div', { class: 'two' },
        field('Colour', h('input', { type: 'color', class: 'input color', value: o.color, oninput: e => { o.color = e.target.value; upd(); } })),
        field('Distance from edge', select([['14', 'Close'], ['24', 'Normal'], ['40', 'Far']], String(o.margin), v => { o.margin = +v; upd(); }))),
      checkbox('Bold', o.bold, v => { o.bold = v; upd(); }),
      checkbox('White background behind the text (for scans)', o.box, v => { o.box = v; upd(); }),
      checkbox('Leave the first page of each file blank', o.skipFirst, v => { o.skipFirst = v; upd(); }));
    upd();
    ctx.action(async () => {
      const out = [];
      let num = o.start;
      const date = today();
      for (const [fi, f] of files.entries()) {
        ctx.progress(files.length > 1 ? `Stamping file ${fi + 1} of ${files.length}` : 'Stamping pages…', fi / files.length);
        const doc = await openPdf(f);
        if (!doc) return null;
        const font = await doc.embedFont(L.StandardFonts[FONTS[o.font][o.bold ? 2 : 1]]);
        const color = hexColor(o.color);
        const pages = doc.getPages(), first = num;
        pages.forEach((page, i) => {
          const v = { page: String(i + 1), pages: String(pages.length), bates: bates(o, num), file: baseName(f.name), date };
          num++;
          if (o.skipFirst && i === 0) return;
          const vb = visualBox(page);
          for (const [k] of SLOTS) {
            const t = safeText(font, fillTemplate(o.text[k], v)).trim();
            if (!t) continue;
            const w = font.widthOfTextAtSize(t, o.size);
            const vx = k[1] === 'l' ? o.margin : k[1] === 'c' ? (vb.vw - w) / 2 : vb.vw - o.margin - w;
            const base = k[0] === 't' ? o.margin + o.size * 0.75 : vb.vh - o.margin - o.size * 0.22;
            if (o.box) {
              const pad = o.size * 0.3;
              page.drawRectangle({ ...anchorFor(page, vx - pad, base + o.size * 0.22 + pad, 0, 0, 0, vb), width: w + 2 * pad, height: o.size * 0.97 + 2 * pad, color: L.rgb(1, 1, 1) });
            }
            page.drawText(t, { ...anchorFor(page, vx, base, 0, 0, 0, vb), size: o.size, font, color });
          }
        });
        const tag = usesBates() ? `-${bates(o, first)}` : '-stamped';
        out.push({ name: baseName(f.name) + tag + '.pdf', blob: await saveDoc(doc) });
      }
      const total = num - o.start;
      return { files: out, zipName: 'stamped', note: usesBates() ? `Numbered ${bates(o, o.start)} to ${bates(o, num - 1)} (${total} page${total === 1 ? '' : 's'}).` : null };
    }, 'Add to pages');
  },
};

export const tools = [printLayout, headerFooter];

export const css = `
.pl-stage { display: flex; flex-wrap: wrap; gap: 18px; justify-content: center; padding: 8px 0 4px; line-height: 0 }
.pl-sheet { margin: 0; display: grid; gap: 8px; justify-items: center }
.pl-sheet canvas { box-shadow: 0 2px 12px rgb(0 0 0 / .18); background: #fff; max-width: 100%; height: auto }
.pl-sheet figcaption { font-size: 13px; line-height: 1.2; color: var(--muted) }
.hf-preview { margin-inline: auto }
.hf-mark { padding: 1px 2px; line-height: 1.1; max-width: 46%; overflow: hidden; text-overflow: ellipsis }
.hf-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px }
.hf-tags code { background: var(--bg); border: 1px solid var(--line); border-radius: 5px; padding: 0 4px; font-size: 13px }
.ws-main > .panel + .panel { margin-top: 16px }
@media (max-width: 640px) { .hf-grid { grid-template-columns: 1fr } }
`;
