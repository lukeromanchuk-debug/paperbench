// Merge, split, extract, remove, rotate and organize pages.
import { h, L, openPdf, openRender, saveDoc, baseName, parseRanges, compactRanges, renderPage, zipFiles } from '../core.js';
import { fileList, pageGrid, field, choice, numberInput, dropzone, iconBtn } from '../ui.js';

export const PDF = '.pdf,application/pdf';

const thumbOf = async f => {
  const d = await openRender(f);
  if (!d) return null;
  const c = await renderPage(d, 1, { maxW: 64 });
  d.destroy();
  return c;
};

/** Load a PDF for page-level work: pdf.js doc for thumbnails + page list. */
async function pagesOf(file, keyPrefix = '') {
  const src = await openRender(file);
  if (!src) return null;
  return { src, pages: Array.from({ length: src.numPages }, (_, i) => ({ key: keyPrefix + (i + 1), src, n: i + 1, rot: 0, sel: false, fileIdx: 0 })) };
}

function selectionBar(ctx, pages, grid, verb) {
  const info = h('span', { class: 'muted' });
  const rangeIn = h('input', { class: 'input', placeholder: 'e.g. 1-3, 7, 10-12', 'aria-label': 'Pages to ' + verb });
  const sync = () => {
    const sel = pages.filter(p => p.sel).map(p => p.n);
    info.textContent = sel.length ? `${sel.length} of ${pages.length} pages selected` : `Click pages to ${verb} them`;
    if (document.activeElement !== rangeIn) rangeIn.value = compactRanges(sel);
    return sel;
  };
  rangeIn.addEventListener('input', () => {
    try {
      const set = new Set(parseRanges(rangeIn.value, pages.length).flat());
      pages.forEach(p => (p.sel = set.has(p.n)));
      rangeIn.classList.remove('bad');
    } catch { if (rangeIn.value.trim()) rangeIn.classList.add('bad'); else pages.forEach(p => (p.sel = false)); }
    grid.redraw(); ctx.onSel?.();
    sync();
  });
  ctx.side.append(field('Pages', rangeIn, 'Type ranges or click thumbnails.'),
    h('div', { class: 'row' },
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { pages.forEach(p => (p.sel = true)); grid.redraw(); ctx.onSel?.(); } }, 'Select all'),
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { pages.forEach(p => (p.sel = false)); grid.redraw(); ctx.onSel?.(); } }, 'Clear')),
    info);
  return sync;
}

/* ---------------- Merge ---------------- */
const merge = {
  id: 'merge', cat: 'organize', icon: 'merge', name: 'Merge PDF', blurb: 'Combine several PDFs into one, in any order.',
  accept: PDF, multiple: true, multipleOnly: true, pickLabel: 'Choose PDF files', keywords: 'combine join append',
  async setup(ctx) {
    const files = ctx.files;
    const list = fileList(files, { onChange: () => check(), thumb: thumbOf });
    const add = dropzone({ accept: PDF, multiple: true, compact: true, label: 'Add more PDFs', hint: '', onFiles: fs => { files.push(...fs); list.redraw(); check(); } });
    ctx.main.append(h('p', { class: 'lead' }, 'Drag files or use the arrows to set the order.'), list, add);
    const check = () => ctx.setReady(files.length >= 2, 'Add at least two PDFs to merge.');
    ctx.side.append(h('p', { class: 'muted' }, 'Pages keep their size and orientation. Bookmarks and form fields from the originals are not carried over.'));
    check();
    ctx.action(async () => {
      const out = await L.PDFDocument.create();
      for (let i = 0; i < files.length; i++) {
        ctx.progress(`Adding ${files[i].name}`, i / files.length);
        const doc = await openPdf(files[i]);
        if (!doc) return null;
        const pages = await out.copyPages(doc, doc.getPageIndices());
        pages.forEach(p => out.addPage(p));
      }
      ctx.progress('Saving', 1);
      return [{ name: baseName(files[0].name) + '-merged.pdf', blob: await saveDoc(out) }];
    }, 'Merge PDFs');
  },
};

/* ---------------- Split ---------------- */
const split = {
  id: 'split', cat: 'organize', icon: 'split', name: 'Split PDF', blurb: 'Break one PDF into several smaller files.',
  accept: PDF, keywords: 'separate divide cut', wideMain: true,
  async setup(ctx) {
    const f = ctx.files[0];
    const r = await pagesOf(f);
    if (!r) return false;
    const n = r.pages.length;
    let mode = 'every', every = 1, ranges = n > 1 ? `1-${Math.ceil(n / 2)}, ${Math.ceil(n / 2) + 1}-${n}` : '1';
    let groups = [];
    const badge = (p, i) => {
      const g = groups.findIndex(gr => gr.includes(p.n));
      return g >= 0 ? h('span', { class: 'pg-badge', style: { '--hue': (g * 67) % 360 } }, 'File ' + (g + 1)) : null;
    };
    const grid = pageGrid(r.pages, { mode: 'view', badge });
    const rangeIn = h('input', { class: 'input', value: ranges, 'aria-label': 'Ranges' });
    const everyIn = numberInput(every, { min: 1, max: n, onInput: v => { every = v; recompute(); } });
    const out = h('p', { class: 'muted' });
    const opts = h('div');
    const recompute = () => {
      try {
        if (mode === 'every') {
          if (!(every >= 1)) throw new Error('Enter a number of pages.');
          groups = [];
          for (let i = 1; i <= n; i += every) groups.push(Array.from({ length: Math.min(every, n - i + 1) }, (_, k) => i + k));
        } else groups = parseRanges(rangeIn.value, n);
        out.textContent = `This will create ${groups.length} file${groups.length > 1 ? 's' : ''}.`;
        ctx.setReady(groups.length > 0);
      } catch (e) { groups = []; out.textContent = ''; ctx.setReady(false, e.message); }
      opts.replaceChildren(mode === 'every' ? field('Pages per file', everyIn) : field('Ranges, one file each', rangeIn, 'Example: 1-3, 4, 5-9'));
      grid.redraw();
    };
    rangeIn.addEventListener('input', recompute);
    ctx.main.append(h('p', { class: 'lead' }, `${f.name} · ${n} pages`), grid);
    ctx.side.append(choice('split-mode', [
      { value: 'every', label: 'Fixed size', desc: 'Every N pages becomes a file' },
      { value: 'ranges', label: 'Custom ranges', desc: 'You choose where each file starts and ends' },
    ], mode, v => { mode = v; recompute(); }), opts, out);
    recompute();
    ctx.action(async () => {
      const doc = await openPdf(f);
      if (!doc) return null;
      const res = [];
      for (let i = 0; i < groups.length; i++) {
        ctx.progress(`Creating file ${i + 1} of ${groups.length}`, i / groups.length);
        const o = await L.PDFDocument.create();
        (await o.copyPages(doc, groups[i].map(p => p - 1))).forEach(p => o.addPage(p));
        const g = groups[i];
        res.push({ name: `${baseName(f.name)}-${g.length > 1 ? `p${g[0]}-${g[g.length - 1]}` : 'p' + g[0]}.pdf`, blob: await saveDoc(o) });
      }
      return { files: res, zipName: baseName(f.name) + '-split' };
    }, 'Split PDF');
  },
};

/* ---------------- Extract / Remove (selection based) ---------------- */
function selectTool({ id, icon, name, blurb, verb, keywords, keep }) {
  return {
    id, cat: 'organize', icon, name, blurb, accept: PDF, keywords, wideMain: true,
    async setup(ctx) {
      const f = ctx.files[0];
      const r = await pagesOf(f);
      if (!r) return false;
      let sync;
      const grid = pageGrid(r.pages, { mode: 'select', onChange: () => ctx.onSel() });
      ctx.onSel = () => {
        const sel = sync();
        const n = r.pages.length;
        if (!sel.length) ctx.setReady(false, `Select the pages to ${verb}.`);
        else if (!keep && sel.length === n) ctx.setReady(false, 'You cannot remove every page.');
        else ctx.setReady(true);
      };
      ctx.main.append(h('p', { class: 'lead' }, `${f.name} · ${r.pages.length} pages`), grid);
      sync = selectionBar(ctx, r.pages, grid, verb);
      if (keep) ctx.side.append(field('Output', choice(id + '-out', [
        { value: 'one', label: 'One PDF', desc: 'All selected pages together' },
        { value: 'each', label: 'One PDF per page' }], 'one', v => (ctx.outMode = v))));
      ctx.onSel();
      ctx.action(async () => {
        const doc = await openPdf(f);
        if (!doc) return null;
        const sel = r.pages.filter(p => p.sel).map(p => p.n - 1);
        if (!keep) {
          const out = await L.PDFDocument.create();
          const keepIdx = doc.getPageIndices().filter(i => !sel.includes(i));
          (await out.copyPages(doc, keepIdx)).forEach(p => out.addPage(p));
          return [{ name: baseName(f.name) + '-edited.pdf', blob: await saveDoc(out) }];
        }
        if (ctx.outMode === 'each') {
          const res = [];
          for (const i of sel) {
            const o = await L.PDFDocument.create();
            o.addPage((await o.copyPages(doc, [i]))[0]);
            res.push({ name: `${baseName(f.name)}-page-${i + 1}.pdf`, blob: await saveDoc(o) });
          }
          return { files: res, zipName: baseName(f.name) + '-pages' };
        }
        const out = await L.PDFDocument.create();
        (await out.copyPages(doc, sel)).forEach(p => out.addPage(p));
        return [{ name: baseName(f.name) + '-extract.pdf', blob: await saveDoc(out) }];
      }, keep ? 'Extract pages' : 'Remove pages');
    },
  };
}
const extract = selectTool({ id: 'extract', icon: 'extract', name: 'Extract pages', blurb: 'Pull chosen pages out into a new PDF.', verb: 'extract', keywords: 'select save pages', keep: true });
const remove = selectTool({ id: 'remove-pages', icon: 'remove', name: 'Remove pages', blurb: 'Delete the pages you do not need.', verb: 'remove', keywords: 'delete erase pages' });

/* ---------------- Rotate ---------------- */
const rotate = {
  id: 'rotate', cat: 'organize', icon: 'rotate', name: 'Rotate PDF', blurb: 'Turn all pages, or just the ones that are sideways.',
  accept: PDF, keywords: 'turn orientation landscape portrait', wideMain: true,
  async setup(ctx) {
    const f = ctx.files[0];
    const r = await pagesOf(f);
    if (!r) return false;
    const grid = pageGrid(r.pages, { mode: 'view', rotate: true, onChange: () => sync() });
    const sync = () => {
      const changed = r.pages.filter(p => p.rot % 360).length;
      ctx.setReady(changed > 0, 'Rotate at least one page.');
    };
    const all = d => { r.pages.forEach(p => (p.rot = ((p.rot + d) % 360 + 360) % 360)); grid.redraw(); sync(); };
    ctx.main.append(h('p', { class: 'lead' }, `${f.name} · ${r.pages.length} pages · use the button under a page to turn it alone`), grid);
    ctx.side.append(h('p', { class: 'field-label' }, 'All pages'),
      h('div', { class: 'row' },
        h('button', { class: 'btn ghost', type: 'button', onclick: () => all(-90) }, '↺ Left'),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => all(90) }, '↻ Right'),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => all(180) }, '180°')),
      h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { r.pages.forEach(p => (p.rot = 0)); grid.redraw(); sync(); } }, 'Reset'));
    sync();
    ctx.action(async () => {
      const doc = await openPdf(f);
      if (!doc) return null;
      doc.getPages().forEach((pg, i) => {
        const add = r.pages[i].rot;
        if (add) pg.setRotation(L.degrees((pg.getRotation().angle + add) % 360));
      });
      return [{ name: baseName(f.name) + '-rotated.pdf', blob: await saveDoc(doc) }];
    }, 'Apply rotation');
  },
};

/* ---------------- Organize ---------------- */
const organizeTool = {
  id: 'organize', cat: 'organize', icon: 'organize', name: 'Organize pages', blurb: 'Reorder, rotate, duplicate, delete and insert pages.',
  accept: PDF, multiple: true, keywords: 'reorder sort arrange move insert blank', wideMain: true,
  async setup(ctx) {
    const sources = [];
    const pages = [];
    const addFile = async f => {
      const r = await pagesOf(f, sources.length + ':');
      if (!r) return;
      sources.push({ file: f, src: r.src });
      r.pages.forEach(p => { p.fileIdx = sources.length - 1; p.label = null; });
      pages.push(...r.pages);
    };
    for (const f of ctx.files) await addFile(f);
    if (!pages.length) return false;
    const grid = pageGrid(pages, { mode: 'organize', rotate: true, del: true, dup: true, onChange: () => sync() });
    const sync = () => ctx.setReady(pages.length > 0, 'Your document has no pages.');
    let blanks = 0;
    ctx.main.append(h('p', { class: 'lead' }, 'Drag pages to reorder them. Use the buttons under each page to rotate, duplicate or remove it.'), grid,
      h('div', { class: 'row' },
        dropzone({ accept: PDF, multiple: true, compact: true, label: 'Add pages from another PDF', hint: '', onFiles: async fs => { for (const f of fs) await addFile(f); grid.redraw(); sync(); } }),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => { pages.push({ key: 'blank' + ++blanks, src: null, n: 0, rot: 0, blank: true }); grid.redraw(); sync(); } }, '+ Blank page')));
    ctx.side.append(
      h('div', { class: 'row' },
        h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { pages.reverse(); grid.redraw(); } }, 'Reverse order'),
        h('button', { class: 'btn ghost sm', type: 'button', onclick: () => { pages.sort((a, b) => (a.fileIdx ?? 99) - (b.fileIdx ?? 99) || a.n - b.n); grid.redraw(); } }, 'Original order')),
      h('p', { class: 'muted' }, 'Blank pages take the size of the page before them.'));
    sync();
    ctx.action(async () => {
      const docs = [];
      for (const s of sources) { const d = await openPdf(s.file); if (!d) return null; docs.push(d); }
      const out = await L.PDFDocument.create();
      let lastSize = [595.28, 841.89];
      for (let i = 0; i < pages.length; i++) {
        const p = pages[i];
        ctx.progress(`Page ${i + 1} of ${pages.length}`, i / pages.length);
        if (p.blank) {
          const pg = out.addPage(lastSize);
          if (p.rot) pg.setRotation(L.degrees(p.rot));
          continue;
        }
        const [pg] = await out.copyPages(docs[p.fileIdx], [p.n - 1]);
        out.addPage(pg);
        if (p.rot) pg.setRotation(L.degrees((pg.getRotation().angle + p.rot) % 360));
        const { width, height } = pg.getMediaBox();
        lastSize = [width, height];
      }
      return [{ name: baseName(sources[0].file.name) + '-organized.pdf', blob: await saveDoc(out) }];
    }, 'Save document');
  },
};

export const tools = [merge, split, extract, remove, rotate, organizeTool];
