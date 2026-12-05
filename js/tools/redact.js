// Redact PDF: black out text and areas so they are removed from the file, not just covered up.
// Pages with redactions are rebuilt as images with the boxes burnt in (nothing underneath survives);
// the rest of the text on those pages is put back as an invisible layer so it can still be searched.
// Pages without redactions are copied across untouched, into a fresh file without the old metadata.
import { h, L, pdfjs, openPdf, openRender, renderPage, saveDoc, baseName, safeText, canvasBlob, toast } from '../core.js';
import { field, select, checkbox, iconBtn } from '../ui.js';
import { PDF } from './organize.js';

/* ---------- reading characters with their boxes (visual coordinates: points, origin top-left, y down) ---------- */
const measurer = document.createElement('canvas').getContext('2d');
async function readPage(page) {
  const vp = page.getViewport({ scale: 1, rotation: page.rotate });
  const tc = await page.getTextContent();
  const chars = []; // { c, x, y, a, fh, cw } or { c: ' ' | '\n' } separators
  let last = null;
  for (const it of tc.items) {
    if (!it.str) { if (it.hasEOL) { chars.push({ c: '\n' }); last = null; } continue; }
    const m = pdfjs.Util.transform(vp.transform, it.transform);
    const fh = Math.hypot(m[2], m[3]) || 10, a = Math.atan2(m[1], m[0]), cos = Math.cos(a), sin = Math.sin(a);
    const str = it.str, wid = (it.width || fh * 0.5 * str.length) * vp.scale;
    measurer.font = `100px ${tc.styles?.[it.fontName]?.fontFamily || 'sans-serif'}`;
    const at = [0];
    for (let i = 0; i < str.length; i++) at.push(at[i] + (measurer.measureText(str[i]).width || 50));
    const unit = wid / (at.at(-1) || 1);
    if (last) {
      const dx = m[4] - last.ex, dy = m[5] - last.ey, along = dx * cos + dy * sin, across = -dx * sin + dy * cos;
      if (Math.abs(across) > fh * 0.5 || Math.abs(a - last.a) > 0.01) chars.push({ c: '\n' });
      else if (along > fh * 0.18 && !/\s$/.test(chars.at(-1)?.c || '')) chars.push({ c: ' ' });
    }
    for (let i = 0; i < str.length; i++) chars.push({ c: str[i], x: m[4] + cos * at[i] * unit, y: m[5] + sin * at[i] * unit, a, fh, cw: (at[i + 1] - at[i]) * unit });
    last = { ex: m[4] + cos * wid, ey: m[5] + sin * wid, a };
    if (it.hasEOL) { chars.push({ c: '\n' }); last = null; }
  }
  return { w: vp.width, h: vp.height, chars, text: chars.map(c => c.c).join('') };
}
/** Axis-aligned box round a run of characters on one line. */
function runBox(cs) {
  const f = cs[0], l = cs.at(-1), cos = Math.cos(f.a), sin = Math.sin(f.a);
  const len = Math.hypot(l.x - f.x, l.y - f.y) + l.cw, up = Math.max(...cs.map(c => c.fh)) * 0.88, down = Math.max(...cs.map(c => c.fh)) * 0.26;
  const pts = [[0, down], [len, down], [0, -up], [len, -up]].map(([u, v]) => [f.x + cos * u - sin * v, f.y + sin * u + cos * v]);
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x: x - 1, y: y - 1, w: Math.max(...xs) - x + 2, h: Math.max(...ys) - y + 2 };
}
/** Boxes covering characters [i, j) of a page, one per line. */
function boxesFor(pg, i, j) {
  const out = [];
  let run = [];
  const flush = () => { if (run.length) out.push(runBox(run)); run = []; };
  for (let k = i; k < j; k++) {
    const ch = pg.chars[k];
    if (ch.x == null) { if (ch.c === '\n') flush(); continue; }
    const prev = run.at(-1);
    if (prev && (Math.abs(prev.a - ch.a) > 0.01 || Math.hypot(ch.x - prev.x, ch.y - prev.y) > prev.cw + prev.fh * 2)) flush();
    run.push(ch);
  }
  flush();
  return out;
}

/* ---------- things to look for ---------- */
const luhn = s => { const d = s.replace(/\D/g, ''); let sum = 0; for (let i = 0; i < d.length; i++) { let n = +d[d.length - 1 - i]; if (i % 2) { n *= 2; if (n > 9) n -= 9; } sum += n; } return sum % 10 === 0; };
const PRESETS = [
  { id: 'email', label: 'Email addresses', re: /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.\p{L}{2,}/gu },
  { id: 'phone', label: 'Phone numbers', re: /(?<![\p{L}\p{N}+])(?<!\d[\s.-]?)(?:\+\d{1,3}[\s.-]?)?(?:\(\d{1,5}\)[\s.-]?)?\d(?:[\s.-]?\d){6,13}(?![\p{L}\p{N}])(?![\s.-]?\d)/gu, ok: s => { const n = s.replace(/\D/g, '').length; return n >= 9 && n <= 15 && !/^\d{1,2}[./-]\d{1,2}[./-]\d{2,4}$/.test(s.trim()) && !/^\d{4}-\d{2}-\d{2}$/.test(s.trim()); } },
  { id: 'card', label: 'Card numbers', re: /(?<!\d)(?:\d[ -]?){12,18}\d(?!\d)/g, ok: s => luhn(s) },
  { id: 'iban', label: 'Bank account numbers (IBAN)', re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g, ok: s => s.replace(/ /g, '').length >= 15 },
  { id: 'id', label: 'ID numbers (SSN, NI)', re: /\b(?:\d{3}-\d{2}-\d{4}|[A-Z]{2} ?\d{2} ?\d{2} ?\d{2} ?[A-D])\b/g },
  { id: 'date', label: 'Dates', re: /\b(?:\d{1,2}[./-]\d{1,2}[./-](?:\d{4}|\d{2})|\d{4}-\d{2}-\d{2}|\d{1,2}(?:st|nd|rd|th)? (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{4}|(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]* \d{1,2}(?:st|nd|rd|th)?,? \d{4})\b/g },
];
const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* ---------- writing the result ---------- */
async function redactPage(out, src, n, pg, boxes, o) {
  const scale = o.dpi / 72;
  const c = await renderPage(src, n, { scale });
  const g = c.getContext('2d');
  g.fillStyle = o.colour;
  for (const b of boxes) g.fillRect(Math.floor(b.x * scale), Math.floor(b.y * scale), Math.ceil(b.w * scale) + 1, Math.ceil(b.h * scale) + 1);
  const img = await out.embedJpg(new Uint8Array(await (await canvasBlob(c, 'image/jpeg', 0.92)).arrayBuffer()));
  c.width = c.height = 0;
  const page = out.addPage([pg.w, pg.h]);
  page.drawImage(img, { x: 0, y: 0, width: pg.w, height: pg.h });
  // put back the words that weren't redacted, invisibly, so the page can still be searched and copied
  const hit = ch => { const r = runBox([ch]); return boxes.some(b => r.x < b.x + b.w && r.x + r.w > b.x && r.y < b.y + b.h && r.y + r.h > b.y); };
  const words = [];
  let cur = [];
  const flush = () => { if (cur.length) words.push(cur); cur = []; };
  for (const ch of pg.chars) {
    if (ch.x == null || /\s/.test(ch.c) || hit(ch)) { flush(); continue; }
    const prev = cur.at(-1);
    if (prev && (Math.abs(prev.a - ch.a) > 0.01 || Math.hypot(ch.x - prev.x, ch.y - prev.y) > prev.cw + prev.fh)) flush();
    cur.push(ch);
  }
  flush();
  let kept = 0;
  for (const w of words) {
    const t = safeText(o.font, w.map(c => c.c).join('')).trim();
    if (!t) continue;
    const f = w[0], l = w.at(-1), len = Math.hypot(l.x - f.x, l.y - f.y) + l.cw;
    const unit = o.font.widthOfTextAtSize(t, 1) || 1;
    const size = Math.max(1, Math.min(f.fh * 1.5, len / unit));
    page.drawText(t, { x: f.x, y: pg.h - f.y, size, font: o.font, opacity: 0, rotate: L.degrees(-f.a * 180 / Math.PI) });
    kept++;
  }
  return kept;
}

/* ---------- the tool ---------- */
const redact = {
  id: 'redact-pdf', cat: 'security', name: 'Redact PDF', blurb: 'Black out names, numbers and areas for good, not just cover them.',
  iconSvg: '<rect x="4" y="2.5" width="16" height="19" rx="1.5"/><path d="M7.5 7h9" /><rect x="7" y="10" width="10" height="3" rx=".5" fill="currentColor"/><path d="M7.5 16.5h5"/>',
  accept: PDF, keywords: 'redact redaction black out censor hide remove sensitive personal data gdpr privacy blackout sanitize',
  wideMain: true,
  async setup(ctx) {
    const f = ctx.files[0];
    const src = await openRender(f);
    if (!src) return false;
    const n = src.numPages;
    const pages = [];
    for (let i = 1; i <= n; i++) {
      if (!ctx.alive()) return;
      if (n > 8) ctx.progress(`Reading page ${i} of ${n}`, i / n);
      const page = await src.getPage(i);
      pages.push(await readPage(page));
      page.cleanup();
    }
    ctx.setReady(false, 'Draw a box or find text to redact.');
    const hasText = pages.some(p => p.chars.some(c => c.x != null && /\S/.test(c.c)));
    const o = { dpi: 200, colour: '#000000', strip: true, draw: !matchMedia('(pointer: coarse)').matches };
    const boxes = []; // drawn by hand: { id, page, x, y, w, h }
    const finds = []; // { key, label, on, hits: [{ page, rects, text }] }
    let uid = 0, sel = null;

    /* ----- page views ----- */
    const views = [];
    const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { io.unobserve(e.target); paintView(e.target.view); } }), { rootMargin: '600px' });
    const paintView = async v => {
      const c = await renderPage(src, v.n, { maxW: 900 });
      c.className = 'rd-canvas';
      v.paper.prepend(c);
    };
    const overlayDraw = v => {
      v.layer.replaceChildren();
      const pg = pages[v.n - 1];
      const put = (b, cls, extra) => {
        const el = h('div', { class: 'rd-box ' + cls, style: { left: b.x / pg.w * 100 + '%', top: b.y / pg.h * 100 + '%', width: b.w / pg.w * 100 + '%', height: b.h / pg.h * 100 + '%' } }, extra);
        v.layer.append(el);
        return el;
      };
      for (const fd of finds) if (fd.on) for (const hit of fd.hits) if (hit.page === v.n && hit.on !== false) for (const r of hit.rects) put(r, 'found', null).title = fd.label;
      for (const b of boxes) if (b.page === v.n) {
        const el = put(b, 'drawn' + (sel === b ? ' sel' : ''), iconBtn('x', 'Remove this box', e => { e.stopPropagation(); remove(b); }, 'rd-del'));
        el.addEventListener('pointerdown', e => { e.stopPropagation(); sel = b; refresh(); });
      }
    };
    const remove = b => { boxes.splice(boxes.indexOf(b), 1); if (sel === b) sel = null; refresh(); };
    const viewer = h('div', { class: 'rd-pages' });
    for (let i = 1; i <= n; i++) {
      const pg = pages[i - 1];
      const layer = h('div', { class: 'rd-layer' });
      const paper = h('div', { class: 'rd-paper', style: { aspectRatio: `${pg.w} / ${pg.h}` } }, layer);
      const v = { n: i, paper, layer };
      const wrap = h('div', { class: 'rd-page' }, paper, h('span', { class: 'rd-num' }, `Page ${i} of ${n}`));
      wrap.view = v;
      views.push(v);
      viewer.append(wrap);
      io.observe(wrap);
      // drag to draw a box
      layer.addEventListener('pointerdown', e => {
        if (!o.draw || e.button > 0) return;
        e.preventDefault();
        const r = paper.getBoundingClientRect(), k = pg.w / r.width;
        const x0 = (e.clientX - r.left) * k, y0 = (e.clientY - r.top) * k;
        const b = { id: ++uid, page: i, x: x0, y: y0, w: 0, h: 0 };
        const ghost = h('div', { class: 'rd-box drawn ghost' });
        layer.append(ghost);
        const mv = ev => {
          const x1 = Math.max(0, Math.min(pg.w, (ev.clientX - r.left) * k)), y1 = Math.max(0, Math.min(pg.h, (ev.clientY - r.top) * k));
          Object.assign(b, { x: Math.min(x0, x1), y: Math.min(y0, y1), w: Math.abs(x1 - x0), h: Math.abs(y1 - y0) });
          Object.assign(ghost.style, { left: b.x / pg.w * 100 + '%', top: b.y / pg.h * 100 + '%', width: b.w / pg.w * 100 + '%', height: b.h / pg.h * 100 + '%' });
        };
        const up = () => {
          window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up);
          ghost.remove();
          if (b.w * (r.width / pg.w) > 4 && b.h * (r.width / pg.w) > 4) { boxes.push(b); sel = b; }
          refresh();
        };
        window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
      });
    }
    const onKey = e => {
      if (!ctx.alive()) return document.removeEventListener('keydown', onKey);
      if (sel && (e.key === 'Delete' || e.key === 'Backspace') && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) { e.preventDefault(); remove(sel); }
    };
    document.addEventListener('keydown', onKey);

    /* ----- finding text ----- */
    const findList = h('div', { class: 'rd-finds' });
    const summary = h('p', { class: 'rd-summary' });
    const search = (key, label, re, ok) => {
      const hits = [];
      pages.forEach((pg, pi) => {
        for (const m of pg.text.matchAll(re)) {
          if (!m[0].trim() || (ok && !ok(m[0]))) continue;
          const rects = boxesFor(pg, m.index, m.index + m[0].length);
          if (rects.length) hits.push({ page: pi + 1, rects, text: m[0].replace(/\s+/g, ' ').trim() });
        }
      });
      const old = finds.findIndex(x => x.key === key);
      if (old >= 0) finds.splice(old, 1);
      finds.push({ key, label, on: true, hits });
      if (!hits.length) toast(`No ${label.toLowerCase().startsWith('"') ? 'matches for ' + label : label.toLowerCase()} found.`);
      refresh();
      const first = hits[0];
      if (first) viewer.children[first.page - 1].scrollIntoView({ block: 'center', behavior: 'smooth' });
    };
    const drawFinds = () => {
      findList.replaceChildren(...finds.map(fd => {
        const count = fd.hits.filter(x => x.on !== false).length;
        const head = h('div', { class: 'rd-find-head' },
          h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: fd.on && count > 0, disabled: !fd.hits.length, onchange: e => { fd.on = e.target.checked; refresh(); } }), h('span', {}, h('b', {}, fd.label), ` · ${fd.hits.length ? count + ' of ' + fd.hits.length : 'none found'}`)),
          iconBtn('x', 'Remove from the list', () => { finds.splice(finds.indexOf(fd), 1); refresh(); }));
        const items = h('details', { class: 'rd-hits' }, h('summary', {}, 'Show each one'),
          h('ul', {}, fd.hits.slice(0, 300).map(hit => h('li', {},
            h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: hit.on !== false, onchange: e => { hit.on = e.target.checked; refresh(); } }),
              h('span', {}, h('button', { type: 'button', class: 'linkish', onclick: e => { e.preventDefault(); viewer.children[hit.page - 1].scrollIntoView({ block: 'center', behavior: 'smooth' }); } }, `p.${hit.page}`), ' ', hit.text))))));
        return h('div', { class: 'rd-find' }, head, fd.hits.length ? items : null);
      }));
    };
    const areasByPage = () => {
      const m = new Map();
      const add = (p, r) => { if (!m.has(p)) m.set(p, []); m.get(p).push(r); };
      for (const b of boxes) add(b.page, b);
      for (const fd of finds) if (fd.on) for (const hit of fd.hits) if (hit.on !== false) hit.rects.forEach(r => add(hit.page, r));
      return m;
    };
    const refresh = () => {
      views.forEach(overlayDraw);
      drawFinds();
      const m = areasByPage();
      const total = [...m.values()].reduce((s, a) => s + a.length, 0);
      summary.textContent = total ? `${total} area${total === 1 ? '' : 's'} on ${m.size} page${m.size === 1 ? '' : 's'} will be blacked out.` : 'Nothing is marked yet.';
      ctx.setReady(total > 0, 'Draw a box or find text to redact.');
    };

    const q = h('input', { class: 'input', type: 'search', placeholder: hasText ? 'A name, number or phrase' : 'This PDF has no text to search', disabled: !hasText, 'aria-label': 'Text to find' });
    let matchCase = false, whole = true;
    const doFind = () => {
      const t = q.value.trim();
      if (!t) return;
      const body = escRe(t).replace(/\s+/g, '\\s*');
      const re = new RegExp(whole ? `(?<![\\p{L}\\p{N}])${body}(?![\\p{L}\\p{N}])` : body, 'gu' + (matchCase ? '' : 'i'));
      search('q:' + (matchCase ? t : t.toLowerCase()) + (whole ? ':w' : ''), `"${t}"`, re);
      q.value = '';
    };
    q.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); doFind(); } });
    const drawToggle = checkbox('Draw boxes by dragging on the page', o.draw, v => { o.draw = v; viewer.classList.toggle('drawing', v); });
    viewer.classList.toggle('drawing', o.draw);

    ctx.main.append(
      h('p', { class: 'lead' }, (o.draw ? 'Drag across anything you want to hide' : 'Tick "Draw boxes by dragging" in the options, then drag across anything you want to hide') + (hasText ? ', or find text in the options. Everything marked in black is removed for good.' : '. This looks like a scan, so there is no text to search.')),
      viewer);
    ctx.side.append(
      summary,
      h('h3', { class: 'side-sub' }, 'Find and redact'),
      h('div', { class: 'rd-search' }, q, h('button', { type: 'button', class: 'btn ghost', disabled: !hasText, onclick: doFind }, 'Find')),
      h('div', { class: 'two' }, checkbox('Whole words', whole, v => (whole = v)), checkbox('Match case', matchCase, v => (matchCase = v))),
      hasText ? h('div', { class: 'rd-presets' }, PRESETS.map(p => h('button', { type: 'button', class: 'chip', onclick: () => search(p.id, p.label, p.re, p.ok) }, p.label))) : null,
      findList,
      h('h3', { class: 'side-sub' }, 'Boxes'),
      drawToggle,
      h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn ghost', onclick: () => { boxes.length = 0; sel = null; refresh(); } }, 'Remove drawn boxes')),
      h('h3', { class: 'side-sub' }, 'Result'),
      h('div', { class: 'two' },
        field('Box colour', select([['#000000', 'Black'], ['#ffffff', 'White']], o.colour, v => { o.colour = v; viewer.style.setProperty('--rd', v === '#000000' ? '#000' : '#fff'); })),
        field('Quality', select([['150', 'Standard'], ['200', 'High'], ['300', 'Very high']], String(o.dpi), v => (o.dpi = +v)))),
      checkbox("Remove the file's hidden details (title, author, bookmarks, attachments)", o.strip, v => (o.strip = v)),
      h('p', { class: 'muted' }, 'Pages with redactions become images, so nothing under the boxes can be recovered. Their other text stays searchable. Pages without redactions are not changed.'));
    refresh();

    ctx.action(async () => {
      const marks = areasByPage();
      if (!marks.size) throw new Error('Nothing is marked yet.');
      const doc = await openPdf(f);
      if (!doc) return null;
      try { doc.getForm().flatten(); } catch { /* no form */ }
      const out = o.strip ? await L.PDFDocument.create() : doc;
      const font = await out.embedFont(L.StandardFonts.Helvetica);
      const opts = { dpi: o.dpi, colour: o.colour, font };
      let done = 0;
      if (o.strip) {
        for (let i = 1; i <= n; i++) {
          if (!ctx.alive()) return null;
          if (marks.has(i)) { ctx.progress(`Redacting page ${i}`, ++done / marks.size); await redactPage(out, src, i, pages[i - 1], marks.get(i), opts); }
          else { const [p] = await out.copyPages(doc, [i - 1]); out.addPage(p); }
        }
        out.setProducer('Paperbench'); out.setCreator('Paperbench');
      } else {
        // keep the document as it is (bookmarks, details), replacing only the redacted pages
        for (const i of [...marks.keys()].sort((a, b) => b - a)) {
          if (!ctx.alive()) return null;
          ctx.progress(`Redacting page ${i}`, ++done / marks.size);
          const tmp = await L.PDFDocument.create();
          const tf = await tmp.embedFont(L.StandardFonts.Helvetica);
          await redactPage(tmp, src, i, pages[i - 1], marks.get(i), { ...opts, font: tf });
          const [p] = await doc.copyPages(tmp, [0]);
          doc.removePage(i - 1);
          doc.insertPage(i - 1, p);
        }
      }
      const blob = await saveDoc(out);
      const total = [...marks.values()].reduce((s, a) => s + a.length, 0);
      return { files: [{ name: baseName(f.name) + '-redacted.pdf', blob }], note: `Blacked out ${total} area${total === 1 ? '' : 's'} on ${marks.size} page${marks.size === 1 ? '' : 's'}. Check the file before you share it.` };
    }, 'Redact and save');
  },
};

export const tools = [redact];

export const css = `
.rd-pages { display: grid; gap: 22px; justify-items: center; --rd: #000 }
.rd-page { display: grid; gap: 6px; justify-items: center; width: 100%; max-width: 860px }
.rd-paper { position: relative; width: 100%; background: #fff; box-shadow: 0 2px 14px rgb(0 0 0 / .16); line-height: 0 }
.rd-canvas { display: block; width: 100%; height: 100% }
.rd-layer { position: absolute; inset: 0; z-index: 1 }
.rd-pages.drawing .rd-layer { cursor: crosshair; touch-action: none }
.rd-box { position: absolute; background: color-mix(in srgb, var(--rd) 72%, transparent); outline: 1px solid var(--rd); line-height: 1 }
.rd-box.found { background: color-mix(in srgb, var(--rd) 62%, transparent); outline: 2px solid var(--accent); outline-offset: 1px }
.rd-box.drawn.sel { outline: 2px solid var(--accent); outline-offset: 1px }
.rd-box.ghost { outline: 2px dashed var(--accent) }
.rd-del { position: absolute; top: -14px; right: -14px; width: 28px; height: 28px; min-height: 0; padding: 0; border-radius: 50%; background: var(--card); border: 1px solid var(--line); box-shadow: var(--shadow); display: none }
.rd-box.drawn:hover .rd-del, .rd-box.drawn.sel .rd-del { display: inline-grid; place-items: center }
.rd-num { font-size: 13px; color: var(--muted); line-height: 1.3 }
.rd-summary { margin: 0; padding: 10px 12px; border-radius: 10px; background: var(--accent-soft); font-weight: 600; font-size: 15px }
.rd-search { display: flex; gap: 8px }
.rd-search .input { flex: 1 }
.rd-presets { display: flex; flex-wrap: wrap; gap: 6px }
.rd-presets .chip { min-height: 34px; padding: 7px 11px; font-size: 13px }
.rd-finds { display: grid; gap: 8px }
.rd-find { border: 1px solid var(--line); border-radius: 10px; padding: 6px 8px 6px 10px; background: var(--bg) }
.rd-find-head { display: flex; align-items: center; justify-content: space-between; gap: 6px }
.rd-find-head .check { font-size: 14px }
.rd-hits summary { cursor: pointer; font-size: 13px; color: var(--muted); padding: 2px 0 }
.rd-hits ul { list-style: none; margin: 4px 0 0; padding: 0; max-height: 220px; overflow: auto; display: grid; gap: 2px }
.rd-hits li .check { font-size: 13px; align-items: flex-start }
.rd-hits li .check input { width: 16px; height: 16px; margin-top: 2px }
.linkish { background: none; border: 0; padding: 0; color: var(--accent); font: inherit; cursor: pointer; text-decoration: underline }
`;
