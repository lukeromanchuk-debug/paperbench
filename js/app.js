// App shell: tool catalogue, hash routing, the shared workspace (pick files → options → result).
import { h, $, $$, fmtSize, saveFile, zipFiles, toast, closeModals, CDN } from './core.js';
import { dropzone, svg, matches } from './ui.js';
import * as organize from './tools/organize.js';
import * as optimize from './tools/optimize.js';
import * as convert from './tools/convert.js';
import * as edit from './tools/edit.js';
import * as security from './tools/security.js';
import * as image from './tools/image.js';
import * as media from './tools/media.js';
import * as create from './tools/create.js';
import * as record from './tools/record.js';
import * as captions from './tools/captions.js';
import * as upscale from './tools/upscale.js';
import * as voice from './tools/voice.js';
import * as compare from './tools/compare.js';

const SECTIONS = [
  ['pdf', 'PDF', [
    ['organize', 'Organize', 'Combine, split, rearrange and lay out pages'],
    ['optimize', 'Optimize', 'Make files smaller or fix them'],
    ['from', 'Convert from PDF', 'Turn PDFs into other formats'],
    ['to', 'Convert to PDF', 'Turn other files into PDFs'],
    ['edit', 'Edit, sign & compare', 'Write, sign, stamp and compare versions'],
    ['security', 'Security', 'Lock, unlock and redact'],
  ]],
  ['images', 'Images', [
    ['img-opt', 'Shrink & convert', 'Smaller files, new sizes and formats'],
    ['img-edit', 'Edit photos', 'Crop, cut out, upscale and blur'],
    ['img-make', 'Create', 'Make QR codes that never expire'],
  ]],
  ['media', 'Video & audio', [
    ['video', 'Video', 'Trim, join, speed up, compress and add music'],
    ['audio', 'Audio', 'Clean up, level, cut, join, and turn text into speech'],
    CDN ? ['record', 'Notes & captions', 'Time-stamped notes, and subtitles for your videos'] : ['record', 'Record, notes & captions', 'Take notes, record your screen, turn speech into text'],
  ]],
];
const CATS = SECTIONS.flatMap(([, , cats]) => cats);

const I = {
  merge: '<path d="M6 4v5a3 3 0 0 0 3 3h6a3 3 0 0 1 3 3v5"/><path d="M18 4v5a3 3 0 0 1-3 3"/><path d="M15 17l3 3 3-3"/>',
  split: '<path d="M12 3v18" stroke-dasharray="2 3"/><rect x="3" y="5" width="6" height="14" rx="1"/><rect x="15" y="5" width="6" height="14" rx="1"/>',
  extract: '<rect x="4" y="3" width="12" height="16" rx="1.5"/><path d="M12 13h8M17 10l3 3-3 3"/>',
  remove: '<rect x="5" y="3" width="14" height="18" rx="1.5"/><path d="M9 10l6 6M15 10l-6 6"/>',
  rotate: '<path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 4v7h-7"/>',
  organize: '<rect x="3" y="3" width="7" height="8" rx="1"/><rect x="14" y="3" width="7" height="8" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 17.5h7M18 14.5l3 3-3 3"/>',
  compress: '<path d="M4 9h16M4 15h16"/><path d="M12 2v5M9 5l3 3 3-3M12 22v-5M9 19l3-3 3 3"/>',
  repair: '<path d="M14.7 6.3a4 4 0 0 0 5 5L22 14l-8 8-2.3-2.3a4 4 0 0 0-5-5L2 10l8-8z"/>',
  ocr: '<path d="M4 7V4h3M17 4h3v3M20 17v3h-3M7 20H4v-3"/><path d="M8 9h8M8 12h8M8 15h5"/>',
  word: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8l1.6 8L12 10l2.4 6L16 8"/>',
  excel: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M4 9h16M4 15h16M10 3v18"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>',
  text: '<path d="M5 6h14M5 10h14M5 14h10M5 18h7"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/>',
  sign: '<path d="M3 17c3 0 4-9 7-9 2 0 0 8 2 8s2-4 4-4 2 3 5 3"/><path d="M3 21h18"/>',
  form: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9h4M7 14h4M14 8.5l1.5 1.5L18 7.5M14 14h4"/>',
  numbers: '<rect x="5" y="3" width="14" height="18" rx="1.5"/><path d="M10 15.5l2-1.5v5M10 19h4"/>',
  watermark: '<path d="M12 3s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z"/>',
  crop: '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M2 6h14a2 2 0 0 1 2 2v14"/>',
  flatten: '<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 13l9 5 9-5"/>',
  info: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M12 11v6M12 7.5v.5"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  resize: '<path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/>',
  convert: '<path d="M4 8h13l-3-3M20 16H7l3 3"/>',
  cropimg: '<path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M2 6h14a2 2 0 0 1 2 2v14"/><circle cx="12" cy="12" r="1.5"/>',
  flip: '<path d="M12 3v18"/><path d="M8 7L3 12l5 5zM16 7l5 5-5 5z"/>',
  cutout: '<circle cx="12" cy="8" r="4"/><path d="M4 21c1-4 4-6 8-6s7 2 8 6"/><path d="M2 2h4M18 2h4M2 2v4M22 2v4"/>',
  blur: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 8h3v3H8zM13 13h3v3h-3zM13 8h3v3h-3zM8 13h3v3H8z"/>',
  pin: '<path d="M12 21s-6-5.5-6-11a6 6 0 0 1 12 0c0 5.5-6 11-6 11z"/><path d="M4 4l16 16"/>',
  social: '<rect x="3" y="3" width="8" height="8" rx="1.5"/><rect x="13" y="3" width="8" height="14" rx="1.5"/><rect x="3" y="13" width="8" height="8" rx="1.5"/>',
  stamp: '<path d="M9 3h6l-1 7h4l2 5H4l2-5h4z"/><path d="M5 19h14"/>',
  grid: '<rect x="3" y="3" width="8" height="8" rx="1"/><rect x="13" y="3" width="8" height="8" rx="1"/><rect x="3" y="13" width="18" height="8" rx="1"/>',
  film: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4"/>',
  scissors: '<circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M8.1 8.1L20 20M8.1 15.9L20 4"/>',
  gif: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 10H8a1 1 0 0 0-1 1v2a1 1 0 0 0 1 1h2v-2M13 10v4M16.5 14v-4H19M16.5 12H18.5"/>',
  music: '<path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/>',
  mute: '<path d="M11 5L6 9H3v6h3l5 4z"/><path d="M22 9l-6 6M16 9l6 6"/>',
  wave: '<path d="M3 12h2M7 8v8M11 4v16M15 7v10M19 10v4"/>',
  join: '<path d="M4 7h6v10H4zM14 7h6v10h-6zM10 12h4"/>',
  rotvid: '<rect x="3" y="7" width="14" height="10" rx="2"/><path d="M21 10a6 6 0 0 0-6-6h-1M16 2l-2 2 2 2"/>',
  qr: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3zM20 14v.01M14 20h.01M17 20h4v-3"/>',
  record: '<rect x="2" y="4" width="20" height="14" rx="2"/><path d="M8 21h8M12 18v3"/><circle cx="12" cy="11" r="3" fill="currentColor"/>',
  transcribe: '<path d="M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3z"/><path d="M5 10a7 7 0 0 0 14 0M12 17v4"/><path d="M17 4h4M18 8h3"/>',
  upscale: '<path d="M14 3h7v7M10 21H3v-7M21 3l-7 7M3 21l7-7"/><path d="M6 3.5l.6 1.4 1.4.6-1.4.6L6 7.5l-.6-1.4L4 5.5l1.4-.6z"/>',
  voice: '<path d="M3 12h1.5M6.5 8v8M10 5v14M13.5 9v6M17 11v2"/><path d="M19.5 3l.7 1.6 1.6.7-1.6.7-.7 1.6-.7-1.6-1.6-.7 1.6-.7z"/>',
  compare: '<rect x="2.5" y="3" width="8" height="15" rx="1.5"/><rect x="13.5" y="6" width="8" height="15" rx="1.5"/><path d="M5 7.5h3M5 10.5h3M16 10.5h3M16 13.5h3"/>',
  subtitles: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 12h4M12 12h6M6 16h8M16 16h2"/>',
  unlock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>',
};

/** Puts extra tools straight after a given tool, so related ones sit together. */
const after = (list, id, extra, shift = 1) => { const i = list.findIndex(t => t.id === id); if (i < 0) return [...list, ...extra]; return [...list.slice(0, i + shift), ...extra, ...list.slice(i + shift)]; };
// Newer tool modules load one by one, so a module that fails (old browser, missing file) only hides its own tools.
const X = Object.fromEntries(await Promise.all(['scan', 'slides', 'grayscale', 'layout', 'redact', 'autoblur', 'av', 'tts', 'notes'].map(n =>
  import(`./tools/${n}.js`).then(m => {
    if (m.css) document.head.append(h('style', { 'data-tools': n }, m.css));
    return [n, m.tools || []];
  }).catch(e => { console.error(`Tools in ${n}.js are unavailable:`, e); return [n, []]; }))));
const byIdIn = (list, ...ids) => ids.flatMap(id => list.filter(t => t.id === id));
let mediaTools = after(media.tools, 'trim-video', byIdIn(X.av, 'join-video'));
mediaTools = after(mediaTools, 'resize-video', byIdIn(X.av, 'speed', 'add-audio'));
mediaTools = after(mediaTools, 'convert-audio', [...voice.tools, ...byIdIn(X.av, 'loudness')], 0);
mediaTools = after(mediaTools, 'join-audio', X.tts);
let convertTools = after(convert.tools, 'pdf-to-excel', X.slides.filter(t => t.cat === 'from'));
convertTools = after(convertTools, 'jpg-to-pdf', X.scan);
convertTools = after(convertTools, 'excel-to-pdf', X.slides.filter(t => t.cat === 'to'));
const TOOLS = [
  ...after(organize.tools, 'organize', X.layout.filter(t => t.cat === 'organize')),
  ...after(optimize.tools, 'compress', X.grayscale),
  ...convertTools,
  ...after(edit.tools, 'page-numbers', X.layout.filter(t => t.cat === 'edit')), ...compare.tools, ...security.tools, ...X.redact,
  ...after(after(image.tools, 'remove-bg', upscale.tools), 'redact-image', X.autoblur), ...create.tools, ...mediaTools, ...X.notes, ...record.tools, ...captions.tools,
].filter(t => !(t.localOnly && CDN));
const byId = Object.fromEntries(TOOLS.map(t => [t.id, t]));

const icon = (t, size = 26) => {
  const s = svg(I[t.icon] || t.iconSvg || I.edit, size);
  s.setAttribute('stroke-width', '1.8');
  return s;
};

/* ---------- home ---------- */
function renderHome() {
  const grid = $('#tools');
  grid.replaceChildren(...SECTIONS.map(([sid, stitle, cats]) => h('section', { class: 'sect', id: 'sect-' + sid },
    h('h2', { class: 'sect-title' }, stitle, h('span', {}, ` ${TOOLS.filter(t => cats.some(c => c[0] === t.cat)).length} tools`)),
    ...cats.map(([cat, title, sub]) => {
      const list = TOOLS.filter(t => t.cat === cat);
      return h('section', { class: 'cat', id: 'cat-' + cat, 'data-cat': cat },
        h('header', { class: 'cat-head' }, h('h3', {}, title), h('p', {}, sub)),
        h('div', { class: 'cards' }, list.map(t =>
          h('a', { class: 'card', href: '#' + t.id, 'data-cat': t.cat, 'data-search': (t.name + ' ' + t.blurb + ' ' + (t.keywords || '')).toLowerCase() },
            h('span', { class: 'card-ico' }, icon(t)),
            h('span', { class: 'card-txt' }, h('b', {}, t.name), h('small', {}, t.blurb))))));
    }))));
  const nav = $('#catnav');
  nav.replaceChildren(...SECTIONS.map(([sid, title]) => h('button', { type: 'button', class: 'chip', onclick: () => { goHome(); $('#sect-' + sid)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); } }, title)));
  $('#tool-count').textContent = TOOLS.length;
}
function filterTools(q) {
  q = q.trim().toLowerCase();
  let any = false;
  for (const c of $$('#tools .card')) { const show = !q || q.split(/\s+/).every(w => c.dataset.search.includes(w)); c.hidden = !show; any ||= show; }
  for (const s of $$('#tools .cat')) s.hidden = !s.querySelector('.card:not([hidden])');
  for (const s of $$('#tools .sect')) s.hidden = !s.querySelector('.card:not([hidden])');
  $('#no-results').hidden = any;
}

/* ---------- workspace ---------- */
let session = 0;
function goHome() {
  if (location.hash) history.pushState(null, '', location.pathname + location.search);
  show(null);
}

function show(tool, files) {
  session++;
  closeModals();
  document.body.classList.toggle('in-tool', !!tool);
  $('#home').hidden = !!tool;
  const ws = $('#workspace');
  ws.hidden = !tool;
  document.title = tool ? `${tool.name} · Paperbench` : 'Paperbench · Free PDF, image & video tools';
  if (!tool) { ws.replaceChildren(); return; }
  window.scrollTo(0, 0);
  ws.replaceChildren(
    h('div', { class: 'ws-head band' },
      h('a', { class: 'back', href: '#', onclick: e => { e.preventDefault(); goHome(); } }, '← All tools'),
      h('div', { class: 'ws-title' }, h('span', { class: 'card-ico big', 'data-cat': tool.cat }, icon(tool, 30)),
        h('div', {}, h('h1', {}, tool.name), h('p', {}, tool.blurb)))),
    h('div', { class: 'ws-body band', id: 'ws-body' }));
  if (files?.length || tool.noFiles) start(tool, files || []); else pick(tool);
}

function pick(tool) {
  if (tool.noFiles) return start(tool, []);
  session++;
  closeModals();
  const body = $('#ws-body');
  body.replaceChildren(h('div', { class: 'pick' },
    dropzone({
      accept: tool.accept, multiple: tool.multiple,
      label: tool.pickLabel || (tool.multiple ? 'Choose files' : 'Choose file'),
      hint: tool.hint || 'or drop them here · processed on your device, never uploaded',
      onFiles: files => start(tool, files),
    }),
    tool.note ? h('p', { class: 'note' }, tool.note) : null));
}

async function start(tool, files) {
  if (tool.noFiles) { session++; closeModals(); }
  const my = session;
  const body = $('#ws-body');
  const main = h('div', { class: 'ws-main' });
  const side = h('aside', { class: 'ws-side' });
  const runBtn = h('button', { class: 'btn primary big wide', type: 'button', disabled: true }, tool.action || tool.name); // enabled once the tool is set up
  const status = h('div', { class: 'status', role: 'status', 'aria-live': 'polite' });
  const sideInner = h('div', { class: 'side-opts' });
  side.append(h('h2', { class: 'side-title' }, 'Options'), sideInner, status, runBtn,
    h('button', { class: 'btn ghost wide', type: 'button', onclick: () => pick(tool) }, 'Start over'));
  body.replaceChildren(h('div', { class: 'ws-grid' + (tool.wideMain ? ' wide-main' : '') }, main, side));

  let runner = null, readySaid = false;
  const ctx = {
    files, main, side: sideInner, runBtn,
    action: (fn, label) => { runner = fn; if (label) runBtn.textContent = label; },
    setReady: (ok, why = '') => { readySaid = true; runBtn.disabled = !ok; status.textContent = ok ? '' : why; status.className = 'status'; },
    progress: (text, frac) => {
      status.className = 'status busy';
      status.replaceChildren(...[h('span', {}, text), frac != null ? h('span', { class: 'bar' }, h('i', { style: { width: Math.round(frac * 100) + '%' } })) : null].filter(Boolean));
    },
    restart: () => pick(tool),
    alive: () => my === session,
  };
  runBtn.addEventListener('click', async () => {
    if (!runner) return;
    runBtn.disabled = true;
    try {
      ctx.progress('Working…');
      const res = await runner();
      if (my !== session) return;
      if (res) done(tool, Array.isArray(res) ? { files: res } : res, files);
      else { runBtn.disabled = false; status.textContent = ''; }
    } catch (e) {
      console.error(e);
      if (my !== session) return;
      status.className = 'status err';
      status.textContent = e.message || 'Something went wrong.';
      runBtn.disabled = false;
    }
  });
  try {
    side.hidden = !!tool.noSide;
    const ok = await tool.setup(ctx);
    if (ok === false && my === session) pick(tool);
    else if (my === session && !readySaid) runBtn.disabled = !runner;
  } catch (e) {
    console.error(e);
    if (my !== session) return;
    toast(e.message || 'This file could not be opened.', 'err');
    pick(tool);
  }
}

function done(tool, res, inputs) {
  const body = $('#ws-body');
  const outs = res.files;
  const inSize = inputs.reduce((s, f) => s + f.size, 0);
  const total = outs.reduce((s, f) => s + f.blob.size, 0);
  const dlAll = async () => {
    const z = await zipFiles(outs, (res.zipName || tool.id) + '.zip');
    saveFile(z.name, z.blob);
  };
  const outFile = outs.length === 1 ? new File([outs[0].blob], outs[0].name, { type: outs[0].blob.type }) : null;
  const next = outFile ? TOOLS.filter(t => t.id !== tool.id && !t.multipleOnly && !t.noFiles && matches(outFile, t.accept)) : [];
  const singlePdf = next.length > 0;
  body.replaceChildren(h('div', { class: 'done' },
    h('div', { class: 'done-card' },
      h('div', { class: 'done-mark', html: '<svg viewBox="0 0 48 48" aria-hidden="true"><circle cx="24" cy="24" r="22"/><path d="M14 25l7 7 13-15"/></svg>' }),
      h('h2', {}, res.title || (outs.length === 1 ? 'Your file is ready' : `${outs.length} files are ready`)),
      res.note ? h('p', { class: 'done-note' }, res.note) : null,
      res.preview || null,
      res.stat ? h('div', { class: 'stat' }, h('span', {}, fmtSize(inSize)), h('span', { class: 'arrow' }, '→'), h('b', {}, fmtSize(total)), h('em', {}, res.stat)) : null,
      h('ul', { class: 'out-list' }, outs.slice(0, 60).map(f => h('li', {},
        h('span', { class: 'file-name' }, h('b', {}, f.name), h('small', {}, fmtSize(f.blob.size))),
        h('button', { class: 'btn ' + (outs.length === 1 ? 'primary big' : 'ghost'), type: 'button', onclick: () => saveFile(f.name, f.blob) }, svg('down', 18), 'Download')))),
      outs.length > 60 ? h('p', { class: 'muted' }, `…and ${outs.length - 60} more in the zip.`) : null,
      outs.length > 1 ? h('button', { class: 'btn primary big', type: 'button', onclick: dlAll }, svg('down', 18), 'Download all (.zip)') : null,
      h('div', { class: 'done-actions' },
        h('button', { class: 'btn ghost', type: 'button', onclick: () => pick(tool) }, tool.again || 'Process another file'),
        h('a', { class: 'btn ghost', href: '#', onclick: e => { e.preventDefault(); goHome(); } }, 'All tools'))),
    singlePdf ? h('div', { class: 'chain' },
      h('h3', {}, 'Keep working on this file'),
      h('div', { class: 'chain-list' }, next.map(t => h('button', { type: 'button', class: 'chip', onclick: () => {
        history.pushState(null, '', '#' + t.id); show(t, [outFile]);
      } }, t.name)))) : null));
}

/* ---------- routing ---------- */
function route() {
  const id = location.hash.slice(1);
  const t = byId[id];
  if (t) show(t); else show(null);
}
window.addEventListener('hashchange', route);
window.addEventListener('popstate', route);

renderHome();
$('#search').addEventListener('input', e => filterTools(e.target.value));
$('#home-link').addEventListener('click', e => { e.preventDefault(); goHome(); });
// Dropping a file on the home page suggests tools for it.
document.addEventListener('dragover', e => { if (!document.body.classList.contains('in-tool')) e.preventDefault(); });
document.addEventListener('drop', e => {
  if (document.body.classList.contains('in-tool')) return;
  e.preventDefault();
  const f = e.dataTransfer.files[0];
  if (!f) return;
  const isPdf = /[.]pdf$/i.test(f.name);
  const pickT = isPdf ? 'compress'
    : /[.]docx$/i.test(f.name) ? 'word-to-pdf'
    : /[.](xlsx|xls|csv|ods)$/i.test(f.name) ? 'excel-to-pdf'
    : f.type.startsWith('image/') || /[.](heic|heif)$/i.test(f.name) ? 'compress-image'
    : f.type.startsWith('video/') || /[.](mkv|mov)$/i.test(f.name) ? 'compress-video'
    : f.type.startsWith('audio/') ? 'convert-audio'
    : /[.](srt|vtt)$/i.test(f.name) ? 'subtitle-video' : null;
  if (!pickT) return toast('Drop a PDF, Word, Excel, image, video or audio file.', 'err');
  toast(`Opened in ${byId[pickT].name}. Pick another tool from the list any time.`);
  history.pushState(null, '', '#' + pickT);
  show(byId[pickT], [...e.dataTransfer.files]);
});
route();
document.documentElement.classList.add('ready');
