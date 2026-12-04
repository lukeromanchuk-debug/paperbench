// Compare PDFs: finds every word that was added, removed or changed between two versions of a document,
// shows them highlighted side by side, and saves a report PDF. The text is compared (not the pictures),
// so it works across documents that were re-exported, re-flowed or printed to PDF differently.
import { h, L, pdfjs, openRender, renderPage, baseName, safeText, loadScript, toast, fmtSize } from '../core.js';
import { checkbox, dropzone, svg } from '../ui.js';
import { PDF } from './organize.js';

const DEL = 'rgba(214, 48, 49, ', INS = 'rgba(30, 150, 80, ';

/* ---------- reading the words, with where they are on the page ---------- */
const QUOTES = { '‘': "'", '’': "'", '‚': "'", '“': '"', '”': '"', '„': '"', '–': '-', '—': '-', '‐': '-', '‑': '-', ' ': ' ' };
const norm = s => s.normalize('NFKC').replace(/[‘’‚“”„–—‐‑ ]/g, c => QUOTES[c]);

/** Proportional character positions for a run of text, measured in the font family the PDF names. */
const measurer = document.createElement('canvas').getContext('2d');
function charWidths(styles) {
  return (font, str) => {
    const fam = styles?.[font]?.fontFamily || 'sans-serif';
    measurer.font = `100px ${fam}`;
    const at = [0];
    for (let i = 0; i < str.length; i++) at.push(at[i] + (measurer.measureText(str[i]).width || 50));
    return at;
  };
}
/** Every word of a document: its text and one or more boxes (page, position, angle) for highlighting. */
async function readWords(pdf, alive, progress) {
  const words = [], pages = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    if (!alive()) throw new Error('Cancelled');
    progress?.(n / pdf.numPages);
    const page = await pdf.getPage(n);
    const vp = page.getViewport({ scale: 1, rotation: page.rotate });
    pages.push({ w: vp.width, h: vp.height });
    const tc = await page.getTextContent();
    const widths = charWidths(tc.styles);
    // characters with positions, with spaces added where the layout leaves a gap or a line ends
    const chars = [];
    let last = null;
    for (const it of tc.items) {
      if (!it.str) { if (it.hasEOL && chars.length) chars.push({ c: '\n' }); continue; }
      const m = pdfjs.Util.transform(vp.transform, it.transform);
      const fh = Math.hypot(m[2], m[3]) || 10, a = Math.atan2(m[1], m[0]), cos = Math.cos(a), sin = Math.sin(a);
      const str = it.str, wid = (it.width || fh * 0.5 * str.length) * vp.scale;
      const rel = widths(it.fontName, str), unit = wid / (rel.at(-1) || 1); // where each character starts, in proportion
      if (last) {
        // distance along the line from where the last run ended, and across it
        const dx = m[4] - last.ex, dy = m[5] - last.ey, along = dx * cos + dy * sin, across = -dx * sin + dy * cos;
        if (Math.abs(across) > fh * 0.5 || Math.abs(a - last.a) > 0.01) chars.push({ c: '\n' });
        else if (along > fh * 0.18) chars.push({ c: ' ' });
      }
      for (let i = 0; i < str.length; i++) { const x0 = rel[i] * unit, cw = (rel[i + 1] - rel[i]) * unit; chars.push({ c: str[i], page: n, x: m[4] + cos * x0, y: m[5] + sin * x0, a, fh, cw }); }
      last = { ex: m[4] + cos * wid, ey: m[5] + sin * wid, a };
      if (it.hasEOL) { chars.push({ c: '\n' }); last = null; }
    }
    chars.push({ c: '\n' });
    // words from the characters; a word broken with a hyphen at the end of a line is joined up again
    let cur = null, brokeLine = false;
    const finish = () => { if (cur) { words.push(cur); cur = null; } };
    for (const ch of chars) {
      if (/\s/.test(ch.c)) {
        if (brokeLine) continue;
        if (ch.c === '\n' && cur && /\p{L}-$/u.test(cur.raw)) { brokeLine = true; continue; }
        finish(); continue;
      }
      if (brokeLine) {
        brokeLine = false;
        if (cur && /\p{Ll}/u.test(ch.c)) { cur.raw = cur.raw.slice(0, -1); cur.boxes.push(null); } // "exam-" + "ple"
        else finish();
      }
      if (!cur) cur = { raw: '', boxes: [null], page: n };
      cur.raw += ch.c;
      let b = cur.boxes[cur.boxes.length - 1];
      if (!b || b.page !== ch.page || b.a !== ch.a) { b = { page: ch.page, x: ch.x, y: ch.y, a: ch.a, fh: ch.fh, w: 0, cs: [] }; if (cur.boxes[cur.boxes.length - 1] === null) cur.boxes[cur.boxes.length - 1] = b; else cur.boxes.push(b); }
      const off = Math.hypot(ch.x - b.x, ch.y - b.y);
      b.cs.push(off); b.w = off + ch.cw;
    }
    finish();
    page.cleanup();
  }
  // punctuation at either end becomes its own token, so "month." still matches "month"
  const out = [];
  for (const w of words) {
    w.boxes = w.boxes.filter(Boolean);
    const m = w.raw.match(/^([("'“‘\[«¿¡]*)(.*?)([.,;:!?)"'”’\]»…]*)$/u);
    if (!m || (!m[1] && !m[3]) || !m[2] || !/[\p{L}\p{N}]/u.test(m[2]) || w.boxes.length > 1) { out.push(w); continue; }
    const b = w.boxes[0], cos = Math.cos(b.a), sin = Math.sin(b.a), off = i => (i < b.cs.length ? b.cs[i] : b.w);
    let at = 0;
    for (const part of [m[1], m[2], m[3]]) {
      if (part) { const x0 = off(at), x1 = off(at + part.length); out.push({ raw: part, page: w.page, gap: !at, boxes: [{ ...b, x: b.x + cos * x0, y: b.y + sin * x0, w: x1 - x0 }] }); }
      at += part.length;
    }
  }
  for (const w of out) { w.text = norm(w.raw); w.gap ??= true; } // gap: a space before it in the document
  return { words: out, pages };
}

/* ---------- the differences ---------- */
const wordy = w => /[\p{L}\p{N}]/u.test(w.text);
function keyFor(o) {
  return w => { let k = w.text; if (o.caseless) k = k.toLowerCase(); if (o.nopunct) k = k.replace(/[^\p{L}\p{N}]+/gu, ''); return k; };
}
/** A list of changes, each with the removed and added words and the pages they are on. */
async function compare(A, B, o) { // A and B: { words, pages }
  const Diff = await loadScript('diff.min.js', 'Diff');
  if (o.nopunct) { A = { ...A, words: A.words.filter(wordy) }; B = { ...B, words: B.words.filter(wordy) }; }
  const k = keyFor(o), a = A.words.map(k), b = B.words.map(k);
  const parts = Diff.diffArrays(a, b, { maxEditLength: 40000, timeout: 20000 });
  if (!parts) throw new Error('These two documents are too different to compare word by word.');
  const changes = [];
  let i = 0, j = 0, open = null;
  const close = () => { if (open) { changes.push(open); open = null; } };
  for (const [n, p] of parts.entries()) {
    if (!p.added && !p.removed) {
      // a single short word between two changes is shown as part of one change
      if (open && p.count === 1 && a[i].length <= 3 && parts[n + 1]) { open.del.push(A.words[i]); open.ins.push(B.words[j]); i++; j++; continue; }
      close(); i += p.count; j += p.count; continue;
    }
    open ||= { del: [], ins: [], at: [i, j] };
    if (p.removed) { open.del.push(...A.words.slice(i, i + p.count)); i += p.count; }
    else { open.ins.push(...B.words.slice(j, j + p.count)); j += p.count; }
  }
  close();
  for (const c of changes) {
    const [ai, bi] = c.at;
    c.pa = c.del[0]?.page ?? (A.words[ai] ?? A.words[ai - 1])?.page ?? 1;
    c.pb = c.ins[0]?.page ?? (B.words[bi] ?? B.words[bi - 1])?.page ?? 1;
    c.before = joinWords(A.words.slice(Math.max(0, ai - 6), ai));
    const after = c.del.length ? ai + c.del.length : ai;
    c.after = joinWords(A.words.slice(after, after + 6));
    c.afterGap = A.words[after]?.gap !== false;
    c.kind = c.del.length && c.ins.length ? 'changed' : c.del.length ? 'removed' : 'added';
    // where the change is on each side; for added or removed words, the spot they were taken from or put into
    c.ancA = (c.del[0] ?? A.words[ai] ?? A.words[ai - 1])?.boxes[0];
    c.ancB = (c.ins[0] ?? B.words[bi] ?? B.words[bi - 1])?.boxes[0];
    c.caretA = !c.del.length && A.words[ai] ? A.words[ai].boxes[0] : null;
    c.caretB = !c.ins.length && B.words[bi] ? B.words[bi].boxes[0] : null;
  }
  return changes;
}

/* ---------- drawing ---------- */
/** Adds one highlight rectangle (rotated with the text) to a path; `under` is the underline instead. */
function rect(path, s, box, w, under) {
  const pad = box.fh * 0.08 * s, top = -box.fh * 0.9 * s, hh = box.fh * 1.18 * s, line = Math.max(1.5, s * 1.2);
  const [y0, y1] = under ? [top + hh - line, top + hh] : [top, top + hh];
  const cos = Math.cos(box.a), sin = Math.sin(box.a), ox = box.x * s, oy = box.y * s;
  const pt = (x, y) => [ox + x * cos - y * sin, oy + x * sin + y * cos];
  const ps = [pt(-pad, y0), pt(w * s + pad, y0), pt(w * s + pad, y1), pt(-pad, y1)];
  path.moveTo(...ps[0]); for (const q of ps.slice(1)) path.lineTo(...q); path.closePath();
}
/** Highlights a run of words in one fill, so overlapping boxes don't show seams. */
function mark(g, s, page, words, colour, strong) {
  const fill = new Path2D(), under = new Path2D();
  let any = false;
  for (const [b, w] of runBoxes(words, page)) { rect(fill, s, b, w); if (strong) rect(under, s, b, w, true); any = true; }
  if (!any) return;
  g.fillStyle = colour + (strong ? '0.38)' : '0.2)'); g.fill(fill, 'nonzero');
  if (strong) { g.fillStyle = colour + '0.95)'; g.fill(under, 'nonzero'); }
}
/** Boxes of a run of words, with each box stretched over the space to the next word on the same line. */
function* runBoxes(words, page) {
  const boxes = words.flatMap(w => w.boxes).filter(b => b.page === page);
  for (const [i, b] of boxes.entries()) {
    const n = boxes[i + 1];
    const along = n && n.a === b.a ? (n.x - b.x) * Math.cos(b.a) + (n.y - b.y) * Math.sin(b.a) : -1;
    const across = n ? -(n.x - b.x) * Math.sin(b.a) + (n.y - b.y) * Math.cos(b.a) : 99;
    yield [b, along > b.w && along < b.w + b.fh * 1.2 && Math.abs(across) < b.fh * 0.3 ? along : b.w];
  }
}
/** A page with its changes marked; the current change stands out. */
function paintPage(base, s, page, changes, side, current) {
  const c = document.createElement('canvas'); c.width = base.width; c.height = base.height;
  const g = c.getContext('2d'); g.drawImage(base, 0, 0);
  const colour = side === 'a' ? DEL : INS;
  for (const ch of changes) mark(g, s, page, side === 'a' ? ch.del : ch.ins, colour, ch === current);
  // the current change: a caret where text was added (on the original) or removed (on the changed version)
  const caret = current?.[side === 'a' ? 'caretA' : 'caretB'];
  if (caret && caret.page === page) {
    g.save(); g.translate(caret.x * s, caret.y * s); g.rotate(caret.a);
    g.fillStyle = (side === 'a' ? INS : DEL) + '0.95)';
    const hh = caret.fh * 1.25 * s, w = Math.max(2, caret.fh * 0.14 * s);
    g.fillRect(-w * 1.5, -caret.fh * 0.95 * s, w, hh);
    g.beginPath(); g.moveTo(-w * 1.5 - w * 2, -caret.fh * 0.95 * s - w * 2.5); g.lineTo(-w * 1.5 + w * 3, -caret.fh * 0.95 * s - w * 2.5); g.lineTo(-w, -caret.fh * 0.95 * s + w * 0.5); g.closePath(); g.fill();
    g.restore();
  }
  return c;
}
/** Words back into text, without a space before closing punctuation or after opening punctuation. */
function joinWords(ws) {
  return ws.map((w, i) => (i && w.gap ? ' ' : '') + w.raw).join('');
}
const snippet = (ws, max = 60) => { const t = joinWords(ws); return t.length > max ? t.slice(0, max - 1) + '…' : t; };

/* ---------- report ---------- */
async function report(files, docs, data, changes, progress) {
  const doc = await L.PDFDocument.create();
  const font = await doc.embedFont(L.StandardFonts.Helvetica), bold = await doc.embedFont(L.StandardFonts.HelveticaBold);
  const W = 842, H = 595, M = 36;
  const text = (pg, s, x, y, size = 10, f = font, color = L.rgb(0.1, 0.13, 0.12)) => pg.drawText(safeText(f, s), { x, y, size, font: f, color });
  const fit = (f, s, size, max) => { s = safeText(f, s); while (s.length > 1 && f.widthOfTextAtSize(s, size) > max) s = s.slice(0, -2) + '…'; return s; };
  // summary
  let pg = doc.addPage([W, H]), y = H - M - 10;
  text(pg, 'Comparison report', M, y, 20, bold); y -= 26;
  text(pg, fit(font, `Original: ${files[0].name} (${data[0].pages.length} pages)`, 10.5, W - 2 * M), M, y, 10.5); y -= 15;
  text(pg, fit(font, `Changed: ${files[1].name} (${data[1].pages.length} pages)`, 10.5, W - 2 * M), M, y, 10.5); y -= 15;
  const added = changes.reduce((s, c) => s + c.ins.length, 0), removed = changes.reduce((s, c) => s + c.del.length, 0);
  text(pg, `${changes.length} changes: ${added} words added, ${removed} words removed. Created ${new Date().toLocaleDateString()}.`, M, y, 10.5); y -= 26;
  for (const [n, c] of changes.entries()) {
    if (y < M + 14) { pg = doc.addPage([W, H]); y = H - M - 10; }
    text(pg, `${n + 1}.`, M, y, 9.5, bold);
    text(pg, `p. ${c.pa} / ${c.pb}`, M + 26, y, 9.5, font, L.rgb(0.35, 0.4, 0.38));
    let x = M + 82;
    if (c.del.length) { const s = fit(font, 'Removed: ' + snippet(c.del, 90), 9.5, c.ins.length ? 330 : 700); text(pg, s, x, y, 9.5, font, L.rgb(0.75, 0.12, 0.13)); x += c.ins.length ? 345 : 0; }
    if (c.ins.length) text(pg, fit(font, 'Added: ' + snippet(c.ins, 90), 9.5, W - M - x), x, y, 9.5, font, L.rgb(0.07, 0.48, 0.24));
    y -= 14;
  }
  // the pages that changed, side by side
  const pairs = [...new Map(changes.map(c => [`${c.pa}-${c.pb}`, [c.pa, c.pb]])).values()];
  for (const [n, [pa, pb]] of pairs.entries()) {
    progress((n + 1) / pairs.length);
    pg = doc.addPage([W, H]);
    text(pg, `Original, page ${pa}`, M, H - M + 6, 10, bold, L.rgb(0.75, 0.12, 0.13));
    text(pg, `Changed, page ${pb}`, W / 2 + 6, H - M + 6, 10, bold, L.rgb(0.07, 0.48, 0.24));
    for (const [side, num, x0] of [['a', pa, M], ['b', pb, W / 2 + 6]]) {
      const pdf = docs[side === 'a' ? 0 : 1], pinfo = data[side === 'a' ? 0 : 1].pages[num - 1];
      const boxW = W / 2 - M - 6, boxH = H - 2 * M - 8, s = Math.min(boxW / pinfo.w, boxH / pinfo.h);
      const base = await renderPage(pdf, num, { scale: s * 2 });
      const c = paintPage(base, base.width / pinfo.w, num, changes, side, null);
      const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85));
      const img = await doc.embedJpg(new Uint8Array(await blob.arrayBuffer()));
      const dw = pinfo.w * s, dh = pinfo.h * s;
      pg.drawImage(img, { x: x0, y: H - M - 8 - dh, width: dw, height: dh });
      pg.drawRectangle({ x: x0, y: H - M - 8 - dh, width: dw, height: dh, borderColor: L.rgb(0.8, 0.84, 0.82), borderWidth: 0.75 });
    }
  }
  const bytes = await doc.save();
  return new Blob([bytes], { type: 'application/pdf' });
}

/* ---------- the tool ---------- */
const comparePdfs = {
  id: 'compare-pdf', cat: 'edit', icon: 'compare', name: 'Compare PDFs', blurb: 'See exactly what changed between two versions.',
  keywords: 'compare diff difference changes versions redline track changes contract revision side by side',
  accept: PDF, multiple: true, pickLabel: 'Choose two PDFs',
  hint: 'Pick the original and the changed version · processed on your device, never uploaded',
  async setup(ctx) {
    let files = [...ctx.files].slice(0, 2);
    if (ctx.files.length > 2) toast('Only the first two PDFs are compared.');
    if (files.length < 2) {
      // ask for the second file
      const got = await new Promise(resolve => {
        ctx.main.append(h('div', { class: 'panel' },
          h('p', {}, h('b', {}, files[0].name), ' is the original. Now add the changed version.'),
          dropzone({ accept: PDF, label: 'Choose the changed PDF', hint: '', compact: true, onFiles: f => resolve(f[0]) })));
        ctx.setReady(false, 'Add a second PDF.');
      });
      if (!ctx.alive()) return;
      files = [files[0], got];
      ctx.main.replaceChildren();
    }
    const o = { caseless: false, nopunct: false };
    const status = h('p', { class: 'muted' }, 'Reading both documents…');
    ctx.main.append(status);
    ctx.setReady(false, 'Comparing…');

    let docs, data, changes = [], idx = 0;
    const load = async () => {
      docs = [];
      for (const f of files) { const d = await openRender(f); if (!d) return false; docs.push(d); }
      data = [];
      for (const [k, d] of docs.entries()) data.push(await readWords(d, ctx.alive, p => (status.textContent = `Reading ${files[k].name}… ${Math.round(p * 100)}%`)));
      for (const [k, d] of data.entries()) if (!d.words.length) throw new Error(`"${files[k].name}" has no text to compare. If it is a scan, run it through OCR PDF first.`);
      return true;
    };
    if (!(await load())) return false;

    /* layout */
    const counts = h('div', { class: 'cmp-counts' });
    const pos = h('span', { class: 'cmp-pos' });
    const prev = h('button', { type: 'button', class: 'btn ghost', onclick: () => go(idx - 1) }, '‹ Previous');
    const next = h('button', { type: 'button', class: 'btn ghost', onclick: () => go(idx + 1) }, 'Next ›');
    const ZOOMS = [1, 1.5, 2, 3];
    let zoom = 1.5;
    const zoomLabel = h('span', { class: 'cmp-zoom-label' });
    const setZoom = d => { zoom = ZOOMS[Math.max(0, Math.min(ZOOMS.length - 1, ZOOMS.indexOf(zoom) + d))]; show(); };
    const zoomOut = h('button', { type: 'button', class: 'icon-btn', title: 'Zoom out', 'aria-label': 'Zoom out', onclick: () => setZoom(-1) }, '−');
    const zoomIn = h('button', { type: 'button', class: 'icon-btn', title: 'Zoom in', 'aria-label': 'Zoom in', onclick: () => setZoom(1) }, '+');
    const capA = h('figcaption', {}), capB = h('figcaption', {});
    const paneA = h('div', { class: 'cmp-page' }), paneB = h('div', { class: 'cmp-page' });
    const list = h('ol', { class: 'cmp-list' });
    const viewer = h('div', { class: 'panel cmp-viewer' },
      h('div', { class: 'cmp-nav' }, prev, h('div', { class: 'cmp-mid' }, pos, h('span', { class: 'cmp-zoom' }, zoomOut, zoomLabel, zoomIn)), next),
      h('div', { class: 'cmp-pair' }, h('figure', {}, capA, paneA), h('figure', {}, capB, paneB)));
    status.remove();
    ctx.main.append(counts, viewer, h('div', { class: 'panel' }, h('h3', {}, 'All changes'), list));

    // page pictures, sharp at the current zoom; only the most recent few are kept
    const cache = new Map();
    const pageImg = (side, n) => {
      const info = data[side === 'a' ? 0 : 1].pages[n - 1];
      const px = Math.min(3200, paneA.clientWidth * zoom * Math.min(2, devicePixelRatio || 1)), s = px / info.w;
      const key = `${side}${n}@${Math.round(px)}`;
      if (!cache.has(key)) {
        cache.set(key, renderPage(docs[side === 'a' ? 0 : 1], n, { scale: s }).then(c => ({ c, s })));
        if (cache.size > 8) cache.delete(cache.keys().next().value);
      }
      return cache.get(key);
    };
    let drawing = 0;
    const show = async () => {
      const mine = ++drawing, c = changes[idx];
      prev.disabled = idx <= 0; next.disabled = idx >= changes.length - 1;
      zoomOut.disabled = zoom === ZOOMS[0]; zoomIn.disabled = zoom === ZOOMS.at(-1); zoomLabel.textContent = Math.round(zoom * 100) + '%';
      pos.textContent = changes.length ? `Change ${idx + 1} of ${changes.length}` : 'No changes';
      const pa = c?.pa ?? 1, pb = c?.pb ?? 1;
      capA.replaceChildren(h('span', { class: 'cmp-dot del' }), `Original · ${files[0].name} · page ${pa} of ${data[0].pages.length}`);
      capB.replaceChildren(h('span', { class: 'cmp-dot ins' }), `Changed · ${files[1].name} · page ${pb} of ${data[1].pages.length}`);
      const [A, B] = await Promise.all([pageImg('a', pa), pageImg('b', pb)]);
      if (mine !== drawing) return;
      for (const [pane, img, page, side] of [[paneA, A, pa, 'a'], [paneB, B, pb, 'b']]) {
        const cv = paintPage(img.c, img.s, page, changes, side, c);
        cv.style.width = zoom * 100 + '%';
        pane.replaceChildren(cv);
      }
      // the list follows along, without moving the rest of the page
      for (const [k, li] of [...list.children].entries()) li.classList.toggle('on', k === idx);
      const li = list.children[idx];
      if (li && (li.offsetTop < list.scrollTop || li.offsetTop + li.offsetHeight > list.scrollTop + list.clientHeight)) list.scrollTop = li.offsetTop - list.clientHeight / 3;
      // bring the change into view inside each page
      for (const [pane, anchor, img] of [[paneA, c?.ancA, A], [paneB, c?.ancB, B]]) {
        if (!anchor) { pane.scrollTop = 0; continue; }
        const k = pane.firstChild.clientWidth / pane.firstChild.width;
        pane.scrollTop = Math.max(0, anchor.y * img.s * k - pane.clientHeight / 2);
        pane.scrollLeft = Math.max(0, anchor.x * img.s * k - pane.clientWidth / 3);
      }
    };
    const go = n => { if (!changes.length) return; idx = Math.max(0, Math.min(changes.length - 1, n)); show(); };
    const run = async () => {
      changes = await compare(data[0], data[1], o);
      idx = 0;
      const added = changes.reduce((s, c) => s + c.ins.length, 0), removed = changes.reduce((s, c) => s + c.del.length, 0);
      counts.replaceChildren(changes.length
        ? h('p', {}, h('b', {}, `${changes.length} ${changes.length === 1 ? 'change' : 'changes'}`), ' · ', h('span', { class: 'cmp-ins' }, `${added} words added`), ' · ', h('span', { class: 'cmp-del' }, `${removed} words removed`))
        : h('p', {}, h('b', {}, 'No differences in the text.'), ' The words in both documents are the same. Pictures and layout are not compared.'));
      list.replaceChildren(...changes.map((c, k) => h('li', { onclick: () => go(k) },
        h('span', { class: 'cmp-where' }, c.pa === c.pb ? `Page ${c.pa}` : `Page ${c.pa} → ${c.pb}`),
        h('span', { class: 'cmp-what' },
          c.before ? h('span', { class: 'cmp-ctx' }, '…' + c.before + ' ') : null,
          c.del.length ? h('del', {}, snippet(c.del)) : null, c.del.length && c.ins.length ? ' ' : null,
          c.ins.length ? h('ins', {}, snippet(c.ins)) : null,
          c.after ? h('span', { class: 'cmp-ctx' }, (c.afterGap ? ' ' : '') + c.after + '…') : null))));
      await show();
      ctx.setReady(changes.length > 0, 'Nothing to report: the text is the same.');
    };
    ctx.side.append(
      h('div', { class: 'cmp-files' },
        h('p', {}, h('span', { class: 'cmp-dot del' }), h('b', {}, 'Original'), h('br'), files[0].name),
        h('p', {}, h('span', { class: 'cmp-dot ins' }), h('b', {}, 'Changed'), h('br'), files[1].name),
        h('button', { type: 'button', class: 'btn ghost', onclick: async () => {
          files = [files[1], files[0]]; docs.reverse(); data.reverse(); cache.clear();
          ctx.side.querySelectorAll('.cmp-files p').forEach((p, k) => p.lastChild.replaceWith(files[k].name));
          await run();
        } }, svg('swap', 16), 'Swap')),
      checkbox('Ignore capital letters', o.caseless, v => { o.caseless = v; run(); }),
      checkbox('Ignore punctuation', o.nopunct, v => { o.nopunct = v; run(); }),
      h('p', { class: 'muted' }, 'Compares the words. Changes to pictures, colours or layout are not shown.'));
    await run();

    ctx.action(async () => {
      const blob = await report(files, docs, data, changes, p => ctx.progress('Making the report…', p));
      return { files: [{ name: `comparison-${baseName(files[1].name)}.pdf`, blob }], note: `${changes.length} changes · ${fmtSize(blob.size)}` };
    }, 'Download report (PDF)');
  },
};

export const tools = [comparePdfs];
