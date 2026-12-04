// Core helpers shared by every tool: PDF loading, rendering, saving files, small DOM utilities.
// Libraries come from ../vendor (self-hosted, works offline) unless the page sets window.PB_CDN,
// in which case the same pinned versions load from jsDelivr.
export const CDN = !!window.PB_CDN;
const VENDOR = new URL('../vendor/', import.meta.url).href;
const J = 'https://cdn.jsdelivr.net/npm/';
const CDN_FILES = {
  'jszip.min.js': J + 'jszip@3.10.1/dist/jszip.min.js',
  'mammoth.browser.min.js': J + 'mammoth@1.13.0/mammoth.browser.min.js',
  'xlsx.full.min.js': J + 'xlsx@0.18.5/dist/xlsx.full.min.js',
  'tesseract/tesseract.min.js': J + 'tesseract.js@7.0.0/dist/tesseract.min.js',
  'image/heic2any.min.js': J + 'heic2any@0.0.4/dist/heic2any.min.js',
  'image/pako.min.js': J + 'pako@1.0.11/dist/pako.min.js',
  'image/UPNG.js': J + 'upng-js@2.1.0/UPNG.js',
  'image/jsQR.js': J + 'jsqr@1.4.0/dist/jsQR.js',
  'diff.min.js': J + 'diff@9.0.0/dist/diff.min.js',
};
const ESM = {
  mp3: [VENDOR + 'media/mediabunny-mp3-encoder.min.mjs', J + '@mediabunny/mp3-encoder@1.66.0/dist/bundles/mediabunny-mp3-encoder.min.mjs'],
  gifenc: [VENDOR + 'media/gifenc.esm.js', J + 'gifenc@1.0.3/dist/gifenc.esm.js'],
  ort: [VENDOR + 'ort/ort.wasm.min.mjs', J + 'onnxruntime-web@1.31.1/dist/ort.wasm.min.mjs'],
  qrcode: [VENDOR + 'image/qrcode.mjs', J + 'qrcode-generator@2.0.4/dist/qrcode.mjs'],
  rnnoise: [VENDOR + 'media/rnnoise.js', J + '@shiguredo/rnnoise-wasm@2025.1.5/dist/rnnoise.js'],
};
const esmCache = {};
/** ES-module libraries. "mediabunny" resolves through the page's import map. */
export function lib(name) {
  return esmCache[name] ||= (async () => {
    if (name === 'mediabunny') return import('mediabunny');
    const mod = await import(ESM[name][CDN ? 1 : 0]);
    if (name === 'mp3') { await import('mediabunny'); mod.registerMp3Encoder(); }
    if (name === 'qrcode') { const enc = new TextEncoder(); mod.qrcode.stringToBytes = t => [...enc.encode(t)]; }
    if (name === 'ort') {
      mod.env.wasm.wasmPaths = CDN ? J + 'onnxruntime-web@1.31.1/dist/' : VENDOR + 'ort/';
      mod.env.wasm.numThreads = 1;
    }
    return mod;
  })().catch(e => { delete esmCache[name]; throw new Error('A component failed to load. Check your connection and try again.'); });
}
export const VENDOR_URL = VENDOR;
const pdfjsLib = await import(CDN ? J + 'pdfjs-dist@4.10.38/build/pdf.min.mjs' : '../vendor/pdf.min.js');
if (CDN) {
  // Prefer a background worker; if the host's security policy refuses it, run PDF.js on the main thread.
  const url = J + 'pdfjs-dist@4.10.38/build/pdf.worker.min.mjs';
  let w = null;
  const ok = await new Promise(res => {
    try {
      w = new Worker(URL.createObjectURL(new Blob([`import "${url}"; self.postMessage({ pbReady: true });`], { type: 'text/javascript' })), { type: 'module' });
      const t = setTimeout(() => res(false), 10000);
      w.addEventListener('message', e => { if (e.data?.pbReady) { clearTimeout(t); res(true); } });
      w.addEventListener('error', () => { clearTimeout(t); res(false); });
    } catch { res(false); }
  });
  if (ok) pdfjsLib.GlobalWorkerOptions.workerPort = w;
  else { w?.terminate(); globalThis.pdfjsWorker = await import(url); }
} else pdfjsLib.GlobalWorkerOptions.workerSrc = VENDOR + 'pdf.worker.min.js';
export const pdfjs = pdfjsLib;
export const L = window.PDFLib;

/* ---------- DOM ---------- */
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const k of kids.flat()) if (k != null && k !== false) el.append(k instanceof Node ? k : document.createTextNode(String(k)));
  return el;
}
export const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const nextFrame = () => new Promise(r => requestAnimationFrame(() => r()));

export function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  return (n / 1048576).toFixed(n < 10485760 ? 2 : 1) + ' MB';
}
export const baseName = name => name.replace(/\.[^.]+$/, '');
export const ext = name => (name.match(/\.([^.]+)$/) || [, ''])[1].toLowerCase();

/* ---------- toast + dialogs ---------- */
export function toast(msg, kind = '') {
  const host = $('#toasts');
  const t = h('div', { class: 'toast ' + kind, role: 'status' }, msg);
  host.append(t);
  setTimeout(() => t.classList.add('out'), 4200);
  setTimeout(() => t.remove(), 4700);
}

/** In-page modal (alert/prompt are blocked inside sandboxed frames). */
const openModals = new Set();
export const closeModals = () => [...openModals].forEach(fn => fn(null));
export function modal({ title, body, actions = [], wide = false }) {
  return new Promise(resolve => {
    const back = h('div', { class: 'modal-back' });
    const box = h('div', { class: 'modal' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true', 'aria-label': title });
    const close = v => { openModals.delete(close); back.remove(); document.removeEventListener('keydown', onKey); resolve(v); };
    openModals.add(close);
    const onKey = e => { if (e.key === 'Escape') close(null); };
    document.addEventListener('keydown', onKey);
    const bar = h('div', { class: 'modal-actions' }, actions.map(a =>
      h('button', { class: 'btn ' + (a.primary ? 'primary' : 'ghost'), type: a.primary ? 'submit' : 'button', onclick: a.primary ? null : () => close(a.value ?? null) }, a.label)));
    const form = h('form', { onsubmit: e => { e.preventDefault(); const p = actions.find(a => a.primary); close(p?.get ? p.get() : p?.value ?? true); } },
      h('h2', {}, title), body, bar);
    box.append(form); back.append(box);
    back.addEventListener('mousedown', e => { if (e.target === back) close(null); });
    document.body.append(back);
    setTimeout(() => (box.querySelector('input,select,textarea,button.primary') || box).focus(), 30);
  });
}

export function askPassword(fileName, wrong) {
  const inp = h('input', { type: 'password', class: 'input', autocomplete: 'off', 'aria-label': 'Password' });
  return modal({
    title: 'This PDF is password protected',
    body: h('div', {}, h('p', { class: 'muted' }, wrong ? 'That password did not work. Try again.' : `Enter the password to open "${fileName}".`), inp),
    actions: [{ label: 'Cancel' }, { label: 'Open', primary: true, get: () => inp.value }],
  });
}

/* ---------- reading files ---------- */
export const readBytes = async file => new Uint8Array(await file.arrayBuffer());

const passwords = new WeakMap(); // File -> password that opened it

/** Load with pdf-lib, asking for a password when needed. Returns null if the user cancels. */
export async function openPdf(file, opts = {}) {
  const bytes = file instanceof Uint8Array ? file : await readBytes(file);
  const name = file.name || 'document.pdf';
  const base = { updateMetadata: false, ...opts };
  try {
    return await L.PDFDocument.load(bytes, base);
  } catch (e) {
    if (!/encrypted/i.test(e.message)) throw friendly(e);
  }
  // Many PDFs are "encrypted" with an empty open password (only edit restrictions).
  let pw = passwords.get(file) ?? '';
  let wrong = false;
  for (;;) {
    try {
      const doc = await L.PDFDocument.load(bytes, { ...base, password: pw });
      doc.__decrypted = true;
      if (file instanceof File) passwords.set(file, pw);
      return doc;
    } catch (e) {
      if (pw !== '' && !/password|decrypt|encrypt/i.test(e.message)) throw friendly(e);
    }
    pw = await askPassword(name, wrong);
    if (pw == null) return null;
    wrong = true;
  }
}
export const passwordFor = file => passwords.get(file);

function friendly(e) {
  const err = new Error(/No PDF header|Failed to parse|invalid/i.test(e.message) ? 'This file does not look like a valid PDF.' : e.message);
  err.cause = e;
  return err;
}

/** Save a pdf-lib document. Decrypted documents are written without object streams (keeps output clean). */
export async function saveDoc(doc, opts = {}) {
  const bytes = await doc.save({ useObjectStreams: !doc.__decrypted, ...opts });
  return new Blob([bytes], { type: 'application/pdf' });
}

/** pdf.js document for rendering / text. */
export async function openRender(file) {
  const bytes = file instanceof Uint8Array ? file : await readBytes(file);
  let password = file instanceof File ? passwords.get(file) : undefined;
  let wrong = false;
  for (;;) {
    try {
      return await pdfjs.getDocument({
        data: bytes.slice(), password, isEvalSupported: false,
        ...(CDN ? { useSystemFonts: true } : { cMapUrl: VENDOR + 'cmaps/', cMapPacked: true, standardFontDataUrl: VENDOR + 'standard_fonts/' }),
      }).promise;
    } catch (e) {
      if (e?.name !== 'PasswordException') throw friendly(e);
      password = await askPassword(file.name || 'document.pdf', wrong);
      if (password == null) return null;
      wrong = true;
      if (file instanceof File) passwords.set(file, password);
    }
  }
}

/** Render a pdf.js page to a canvas. `scale` is relative to 72dpi; `maxW` limits width in CSS px. */
export async function renderPage(pdf, num, { scale, maxW, rotate = 0, background = '#fff' } = {}) {
  const page = await pdf.getPage(num);
  const base = page.getViewport({ scale: 1, rotation: (page.rotate + rotate) % 360 });
  const s = scale ?? Math.min(2, maxW / base.width);
  const vp = page.getViewport({ scale: s, rotation: (page.rotate + rotate) % 360 });
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.floor(vp.width)); c.height = Math.max(1, Math.floor(vp.height));
  const ctx = c.getContext('2d');
  ctx.fillStyle = background; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  page.cleanup();
  return c;
}

export const canvasBlob = (c, type = 'image/png', q) => new Promise(r => c.toBlob(r, type, q));

/* ---------- geometry for rotated pages ----------
   "Visual" coordinates: what the reader sees, origin top-left, y down, in points. */
export function visualBox(page) {
  const r = ((page.getRotation().angle % 360) + 360) % 360;
  const b = page.getCropBox();
  const side = r % 180 !== 0;
  return { r, b, vw: side ? b.height : b.width, vh: side ? b.width : b.height };
}
export function toPdf(page, vx, vy, vb = visualBox(page)) {
  const { r, b } = vb, W = b.width, H = b.height;
  if (r === 90) return [b.x + vy, b.y + vx];
  if (r === 180) return [b.x + W - vx, b.y + vy];
  if (r === 270) return [b.x + W - vy, b.y + H - vx];
  return [b.x + vx, b.y + H - vy];
}
/** Anchor for an object whose local-frame point (lx,ly) (y up) should land on visual point (vx,vy), drawn with visual CCW rotation `turn`. */
export function anchorFor(page, vx, vy, lx, ly, turn = 0, vb = visualBox(page)) {
  const [cx, cy] = toPdf(page, vx, vy, vb);
  const phi = (vb.r + turn) * Math.PI / 180;
  const ax = cx - (lx * Math.cos(phi) - ly * Math.sin(phi));
  const ay = cy - (lx * Math.sin(phi) + ly * Math.cos(phi));
  return { x: ax, y: ay, rotate: L.degrees(vb.r + turn) };
}

/* ---------- text safety for the 14 standard fonts ---------- */
export function safeText(font, s) {
  const set = new Set(font.getCharacterSet());
  const map = { '‘': "'", '’': "'", '“': '"', '”': '"', '–': '-', '—': '-', '…': '...', ' ': ' ', '\t': '    ', '•': '•' };
  let out = '';
  for (const ch of String(s).normalize('NFC')) {
    if (set.has(ch.codePointAt(0))) { out += ch; continue; }
    const m = map[ch];
    if (m && [...m].every(c => set.has(c.codePointAt(0)))) { out += m; continue; }
    const plain = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
    out += plain && [...plain].every(c => set.has(c.codePointAt(0))) ? plain : (/\s/.test(ch) ? ' ' : '?');
  }
  return out;
}
export function hexColor(hex) {
  const n = parseInt(hex.replace('#', ''), 16);
  return L.rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

/* ---------- page ranges ---------- */
/** "1-3, 5, 8-" -> [[1,2,3],[5],[8..n]] (1-based). Throws a readable error. */
export function parseRanges(str, n) {
  const groups = [];
  for (const part of str.split(/[,;]+/).map(s => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\d*)\s*(?:-|–|to)\s*(\d*)$/i) || part.match(/^(\d+)$/);
    if (!m) throw new Error(`"${part}" is not a page or range. Use something like 1-3, 5, 8-10.`);
    let a, b;
    if (m.length === 2) a = b = +m[1];
    else { a = m[1] ? +m[1] : 1; b = m[2] ? +m[2] : n; }
    if (a < 1 || b < 1 || a > n || b > n) throw new Error(`Page ${Math.max(a, b) > n ? Math.max(a, b) : 0} does not exist. This file has ${n} pages.`);
    const g = [];
    for (let i = a; a <= b ? i <= b : i >= b; i += a <= b ? 1 : -1) g.push(i);
    groups.push(g);
  }
  if (!groups.length) throw new Error('Enter at least one page number.');
  return groups;
}
export function compactRanges(nums) {
  const s = [...new Set(nums)].sort((a, b) => a - b), out = [];
  for (let i = 0; i < s.length; i++) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    out.push(i === j ? `${s[i]}` : `${s[i]}-${s[j]}`);
    i = j;
  }
  return out.join(', ');
}

/* ---------- lazy-loaded libraries ---------- */
const loaded = {};
export function loadScript(file, globalName) {
  if (window[globalName]) return Promise.resolve(window[globalName]);
  return loaded[file] ||= new Promise((res, rej) => {
    const s = h('script', { src: CDN ? CDN_FILES[file] : VENDOR + file, crossorigin: CDN ? 'anonymous' : null });
    s.onload = () => res(window[globalName]);
    s.onerror = () => { delete loaded[file]; rej(new Error('Could not load ' + file)); };
    document.head.append(s);
  });
}

/* ---------- zip ---------- */
export async function zipFiles(files, name = 'files.zip') {
  const zip = new window.JSZip();
  const used = new Set();
  for (const f of files) {
    let n = f.name, i = 1;
    while (used.has(n)) n = f.name.replace(/(\.[^.]+)?$/, ` (${++i})$1`);
    used.add(n);
    zip.file(n, f.blob);
  }
  return { name, blob: await zip.generateAsync({ type: 'blob', compression: 'STORE' }) };
}

/* ---------- saving files: Claude artifact "downloads" capability, else a normal browser download ---------- */
let dl = null, dlTried = null;
function getDownloads() {
  if (dl || !window.claude?.use) return Promise.resolve(dl);
  return dlTried ||= window.claude.use('downloads').then(d => (dl = d)).catch(() => null);
}
getDownloads();

export async function saveFile(name, blob) {
  if (window.claude?.use) {
    const d = await Promise.race([getDownloads(), sleep(2500).then(() => null)]);
    if (d) {
      try { await d.save({ filename: name, data: blob }); return true; }
      catch (e) {
        if (e?.code === 'declined') return false;
        if (e?.code === 'rate_limited') { toast('A save prompt is already open.'); return false; }
        if (e?.code === 'host_unavailable') { toast('This app cannot save files. Open the page in a browser to download.', 'err'); return false; }
        if (e?.code === 'rejected_extension' || e?.code === 'extension_not_enabled') { toast('This file type cannot be saved here.', 'err'); return false; }
      }
    }
  }
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: name, style: 'display:none' });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  return true;
}

/* ---------- images ---------- */
export function loadImage(src) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => res(img);
    img.onerror = () => rej(new Error('This image could not be read.'));
    img.src = src;
  });
}
/** EXIF orientation of a JPEG (1 when absent). */
export function jpegOrientation(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint16(0) !== 0xFFD8) return 1;
  let o = 2;
  while (o + 4 < v.byteLength) {
    const marker = v.getUint16(o), len = v.getUint16(o + 2);
    if (marker === 0xFFE1 && v.getUint32(o + 4) === 0x45786966) {
      const t = o + 10, le = v.getUint16(t) === 0x4949;
      const ifd = t + v.getUint32(t + 4, le), count = v.getUint16(ifd, le);
      for (let i = 0; i < count; i++) {
        const e = ifd + 2 + i * 12;
        if (e + 10 > v.byteLength) break;
        if (v.getUint16(e, le) === 0x0112) return v.getUint16(e + 8, le);
      }
      return 1;
    }
    if ((marker & 0xFF00) !== 0xFF00 || marker === 0xFFDA) break;
    o += 2 + len;
  }
  return 1;
}
/** Embed any browser-readable image into a pdf-lib doc. Returns {img, w, h}. */
export async function embedImageFile(doc, file, { maxSide = 0, quality = 0.9 } = {}) {
  const bytes = await readBytes(file);
  const type = file.type || ({ jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png' }[ext(file.name)] || '');
  if (!maxSide) {
    try {
      if (type === 'image/jpeg' && jpegOrientation(bytes) === 1) { const img = await doc.embedJpg(bytes); return { img, w: img.width, h: img.height }; }
      if (type === 'image/png') { const img = await doc.embedPng(bytes); return { img, w: img.width, h: img.height }; }
    } catch { /* fall through to canvas re-encode */ }
  }
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  try {
    const im = await loadImage(url);
    let w = im.naturalWidth, hgt = im.naturalHeight;
    if (maxSide && Math.max(w, hgt) > maxSide) { const k = maxSide / Math.max(w, hgt); w = Math.round(w * k); hgt = Math.round(hgt * k); }
    const c = h('canvas', { width: w, height: hgt });
    const ctx = c.getContext('2d');
    const opaque = type === 'image/jpeg';
    if (opaque) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, hgt); }
    ctx.drawImage(im, 0, 0, w, hgt);
    const out = new Uint8Array(await (await canvasBlob(c, opaque ? 'image/jpeg' : 'image/png', quality)).arrayBuffer());
    const img = opaque ? await doc.embedJpg(out) : await doc.embedPng(out);
    return { img, w: im.naturalWidth, h: im.naturalHeight };
  } finally { URL.revokeObjectURL(url); }
}
