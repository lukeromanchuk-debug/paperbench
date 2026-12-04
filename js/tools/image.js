// Image tools: compress, resize, convert, crop, rotate, background removal, redact, metadata, social sizes, watermark, combine, OCR.
import { h, $$, baseName, ext, canvasBlob, loadScript, lib, readBytes, loadImage, fmtSize, CDN, VENDOR_URL, toast } from '../core.js';
import { fileList, field, choice, select, numberInput, checkbox, dropzone, svg } from '../ui.js';

export const IMG = 'image/*,.heic,.heif,.jpg,.jpeg,.png,.webp,.gif,.bmp,.avif,.svg';
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* ---------------- decoding & encoding ---------------- */
const isHeic = f => /image\/hei[cf]/i.test(f.type) || /[.]hei[cf]$/i.test(f.name);
/** Decode any image the browser (or heic2any) can read. EXIF rotation is applied. */
export async function decode(file) {
  const bitmap = async blob => { const b = await createImageBitmap(blob); return { img: b, w: b.width, h: b.height, close: () => b.close() }; };
  try { return await bitmap(file); } catch { /* try other routes */ }
  if (isHeic(file)) {
    const heic2any = await loadScript('image/heic2any.min.js', 'heic2any');
    const out = await heic2any({ blob: file, toType: 'image/png' });
    return bitmap(Array.isArray(out) ? out[0] : out);
  }
  const u = URL.createObjectURL(file);
  try {
    const im = await loadImage(u);
    const w = im.naturalWidth || 1200, hh = im.naturalHeight || 1200;
    const c = canvas(w, hh); c.getContext('2d').drawImage(im, 0, 0, w, hh);
    return { img: c, w, h: hh, close() {} };
  } catch { throw new Error(`"${file.name}" could not be read as an image.`); }
  finally { URL.revokeObjectURL(u); }
}
export const canvas = (w, hh) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(hh)); return c; };

/** High-quality downscale: halve repeatedly, then a final smooth draw. */
export function drawScaled(src, sw, sh, w, hh, ctx, dx = 0, dy = 0) {
  let cur = src, cw = sw, ch = sh;
  while (cw / 2 >= w && ch / 2 >= hh && cw > 2) {
    const t = canvas(cw / 2, ch / 2); const g = t.getContext('2d'); g.imageSmoothingQuality = 'high';
    g.drawImage(cur, 0, 0, cw, ch, 0, 0, t.width, t.height); cur = t; cw = t.width; ch = t.height;
  }
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(cur, 0, 0, cw, ch, dx, dy, w, hh);
}

const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
/** Natural output format for an input file. */
export function natural(file) {
  const t = (file.type || '').toLowerCase(), e = ext(file.name);
  if (t === 'image/jpeg' || e === 'jpg' || e === 'jpeg') return 'jpg';
  if (t === 'image/png' || e === 'png' || e === 'gif' || e === 'svg' || e === 'bmp') return 'png';
  if (t === 'image/webp' || e === 'webp') return 'webp';
  return 'jpg'; // heic, avif, others
}
export async function encode(c, fmt, q = 0.9, bg = '#ffffff') {
  if (fmt === 'jpg') { // JPEG has no transparency: flatten onto a colour
    const f = canvas(c.width, c.height), g = f.getContext('2d');
    g.fillStyle = bg; g.fillRect(0, 0, f.width, f.height); g.drawImage(c, 0, 0); c = f;
  }
  const b = await canvasBlob(c, MIME[fmt], q);
  if (!b) throw new Error('This browser cannot save that image format.');
  return b;
}
const outName = (file, suffix, fmt) => `${baseName(file.name)}${suffix}.${fmt}`;

async function thumb(file) {
  const d = await decode(file);
  const k = 64 / Math.max(d.w, d.h), c = canvas(d.w * k, d.h * k);
  c.getContext('2d').drawImage(d.img, 0, 0, c.width, c.height); d.close();
  return c;
}

/* ---------------- batch scaffold ---------------- */
/** A tool that applies the same settings to every image. opts.options(ctx, o, refresh) builds the side panel; opts.process(file, o) returns {blob, name}. */
function batch({ id, cat = 'img-opt', icon, name, blurb, keywords, action, defaults, options, process, preview, note, single }) {
  return {
    id, cat, icon, name, blurb, keywords, accept: IMG, multiple: !single, pickLabel: single ? 'Choose image' : 'Choose images', note,
    async setup(ctx) {
      const o = structuredClone(defaults || {});
      const files = ctx.files;
      let pv = null, pvTimer;
      const refresh = () => { if (!pv) return; clearTimeout(pvTimer); pvTimer = setTimeout(async () => { try { await preview(pv, files[0], o); } catch (e) { console.warn(e); } }, 120); };
      if (preview) { pv = h('div', { class: 'img-preview' }); ctx.main.append(h('div', { class: 'panel center' }, pv, h('p', { class: 'muted' }, files.length > 1 ? 'Preview of the first image' : 'Preview'))); }
      if (!single) {
        const list = fileList(files, { thumb, onChange: () => { ctx.setReady(files.length > 0, 'Add at least one image.'); refresh(); } });
        ctx.main.append(list, dropzone({ accept: IMG, multiple: true, compact: true, label: 'Add more images', hint: '', onFiles: fs => { files.push(...fs); list.redraw(); ctx.setReady(true); } }));
      }
      await options(ctx, o, refresh);
      refresh();
      ctx.setReady(true);
      ctx.action(async () => {
        const res = []; let before = 0, after = 0;
        for (const [i, f] of files.entries()) {
          ctx.progress(files.length > 1 ? `Image ${i + 1} of ${files.length}: ${f.name}` : 'Working…', i / files.length);
          const r = await process(f, o, (t, fr) => ctx.progress(t, (i + (fr || 0)) / files.length));
          before += f.size; after += r.blob.size;
          res.push(r);
        }
        const saved = Math.round((1 - after / before) * 100);
        return { files: res, zipName: id, stat: id === 'compress-image' ? (saved > 0 ? `${saved}% smaller` : 'already small') : null };
      }, action);
    },
  };
}

/* ---------------- Compress ---------------- */
const compressImage = batch({
  id: 'compress-image', icon: 'compress', name: 'Compress images', blurb: 'Make JPG, PNG and WebP files much smaller.',
  keywords: 'reduce size optimize shrink tinypng jpeg photo', action: 'Compress images',
  defaults: { q: 75, max: 0, png: 'colors', fmt: 'keep' },
  async options(ctx, o) {
    const qLabel = h('b', {}, o.q + '%');
    ctx.side.append(
      field(h('span', {}, 'Quality ', qLabel), h('input', { type: 'range', min: 10, max: 95, value: o.q, oninput: e => { o.q = +e.target.value; qLabel.textContent = o.q + '%'; } }), 'Lower is smaller. 60–80% looks the same as the original to most people.'),
      field('Largest side', select([['0', 'Keep size'], ['3840', '3840 px (4K)'], ['2560', '2560 px'], ['1920', '1920 px (Full HD)'], ['1280', '1280 px'], ['800', '800 px']], '0', v => (o.max = +v))),
      field('PNG files', select([['colors', 'Reduce colours (best for graphics)'], ['webp', 'Convert to WebP'], ['jpg', 'Convert to JPG'], ['keep', 'Keep lossless']], o.png, v => (o.png = v))),
      field('Save as', select([['keep', 'Same format as original'], ['webp', 'WebP (smallest)'], ['jpg', 'JPG']], o.fmt, v => (o.fmt = v))));
  },
  async process(f, o) {
    let fmt = o.fmt === 'keep' ? natural(f) : o.fmt;
    if (fmt === 'png' && o.png !== 'colors' && o.png !== 'keep') fmt = o.png;
    const d = await decode(f);
    const k = o.max && Math.max(d.w, d.h) > o.max ? o.max / Math.max(d.w, d.h) : 1;
    const c = canvas(d.w * k, d.h * k);
    drawScaled(d.img, d.w, d.h, c.width, c.height, c.getContext('2d')); d.close();
    let blob;
    if (fmt === 'png' && o.png === 'colors') {
      await loadScript('image/pako.min.js', 'pako');
      const UPNG = await loadScript('image/UPNG.js', 'UPNG');
      const rgba = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
      const colours = o.q >= 85 ? 0 : o.q >= 60 ? 256 : o.q >= 35 ? 128 : 64;
      blob = new Blob([UPNG.encode([rgba.buffer], c.width, c.height, colours)], { type: 'image/png' });
    } else blob = await encode(c, fmt, o.q / 100);
    if (blob.size >= f.size && k === 1 && fmt === natural(f) && !isHeic(f)) blob = new Blob([await readBytes(f)], { type: f.type });
    return { name: outName(f, '-compressed', fmt), blob };
  },
});

/* ---------------- Resize ---------------- */
const resizeImage = batch({
  id: 'resize-image', icon: 'resize', name: 'Resize images', blurb: 'Change dimensions by percentage or exact pixels.',
  keywords: 'scale dimensions pixels smaller bigger width height', action: 'Resize images',
  defaults: { mode: 'pct', pct: 50, w: 1200, hh: 0, lock: true, side: 1080 },
  async options(ctx, o) {
    const panes = {
      pct: h('div', {}, field('Percentage of original', numberInput(o.pct, { min: 1, max: 400, onInput: v => (o.pct = v) }))),
      px: h('div', {},
        h('div', { class: 'two' }, field('Width (px)', numberInput(o.w, { min: 1, onInput: v => (o.w = v || 0) })), field('Height (px)', numberInput('', { min: 1, onInput: v => (o.hh = v || 0) }))),
        checkbox('Keep proportions (fit inside the box)', o.lock, v => (o.lock = v)),
        h('p', { class: 'muted' }, 'Leave one side empty to work it out automatically.')),
      side: h('div', {}, field('Longest side (px)', numberInput(o.side, { min: 1, onInput: v => (o.side = v) }))),
    };
    const show = () => Object.entries(panes).forEach(([k, p]) => (p.hidden = k !== o.mode));
    ctx.side.append(choice('rs-mode', [{ value: 'pct', label: 'By percentage' }, { value: 'px', label: 'By width and height' }, { value: 'side', label: 'By longest side' }], o.mode, v => { o.mode = v; show(); }), ...Object.values(panes));
    show();
  },
  async process(f, o) {
    const d = await decode(f);
    let w, hh;
    if (o.mode === 'pct') { if (!(o.pct > 0)) throw new Error('Enter a percentage.'); w = d.w * o.pct / 100; hh = d.h * o.pct / 100; }
    else if (o.mode === 'side') { if (!(o.side > 0)) throw new Error('Enter a size.'); const k = o.side / Math.max(d.w, d.h); w = d.w * k; hh = d.h * k; }
    else {
      if (!o.w && !o.hh) throw new Error('Enter a width or a height.');
      if (o.w && o.hh && !o.lock) { w = o.w; hh = o.hh; }
      else { const k = Math.min(o.w ? o.w / d.w : Infinity, o.hh ? o.hh / d.h : Infinity); w = d.w * k; hh = d.h * k; }
    }
    if (w * hh > 268e6) throw new Error('That size is too large for a browser to handle.');
    const c = canvas(w, hh);
    drawScaled(d.img, d.w, d.h, c.width, c.height, c.getContext('2d')); d.close();
    const fmt = natural(f);
    return { name: outName(f, `-${c.width}x${c.height}`, fmt), blob: await encode(c, fmt, 0.92) };
  },
});

/* ---------------- Convert ---------------- */
const convertImage = batch({
  id: 'convert-image', icon: 'convert', name: 'Convert images', blurb: 'Change HEIC, WebP, PNG, GIF and more into JPG, PNG or WebP.',
  keywords: 'heic to jpg webp to png png to jpg format iphone photos avif bmp', action: 'Convert images',
  defaults: { fmt: 'jpg', q: 90, bg: '#ffffff' },
  note: 'iPhone HEIC photos are supported. The first HEIC file loads a 1.3 MB decoder.',
  async options(ctx, o) {
    const jpgOnly = h('div', {}, field('Background for transparent areas', h('input', { type: 'color', class: 'input color', value: o.bg, oninput: e => (o.bg = e.target.value) })));
    const qWrap = h('div', {}, field('Quality', select([['95', 'Maximum'], ['90', 'High'], ['80', 'Good'], ['65', 'Small file']], '90', v => (o.q = +v))));
    const sync = () => { jpgOnly.hidden = o.fmt !== 'jpg'; qWrap.hidden = o.fmt === 'png'; };
    ctx.side.append(choice('cv-fmt', [
      { value: 'jpg', label: 'JPG', desc: 'Photos. Works everywhere.' },
      { value: 'png', label: 'PNG', desc: 'Graphics, screenshots, transparency.' },
      { value: 'webp', label: 'WebP', desc: 'Smaller files for the web.' },
    ], o.fmt, v => { o.fmt = v; sync(); }), qWrap, jpgOnly);
    sync();
  },
  async process(f, o) {
    const d = await decode(f);
    const c = canvas(d.w, d.h); c.getContext('2d').drawImage(d.img, 0, 0); d.close();
    return { name: outName(f, '', o.fmt), blob: await encode(c, o.fmt, o.q / 100, o.bg) };
  },
});

/* ---------------- Rotate & flip ---------------- */
const rotateImage = batch({
  id: 'rotate-image', cat: 'img-edit', icon: 'flip', name: 'Rotate & flip images', blurb: 'Turn photos the right way up or mirror them.',
  keywords: 'turn mirror orientation sideways upside down', action: 'Apply',
  defaults: { rot: 90, fh: false, fv: false },
  async preview(pv, f, o) {
    const t = pv.firstChild?.tagName === 'CANVAS' ? pv.firstChild : (pv.replaceChildren(await thumbSize(f, 320)), pv.firstChild);
    t.style.transform = `rotate(${o.rot}deg) scale(${o.fh ? -1 : 1}, ${o.fv ? -1 : 1})`;
  },
  async options(ctx, o, refresh) {
    const lab = h('p', { class: 'muted' });
    const sync = () => { lab.textContent = `Turn ${o.rot}° clockwise${o.fh ? ', mirror left–right' : ''}${o.fv ? ', flip upside down' : ''}`; refresh(); };
    ctx.side.append(h('div', { class: 'row' },
      h('button', { type: 'button', class: 'btn ghost', onclick: () => { o.rot = (o.rot + 270) % 360; sync(); } }, '↺ Left'),
      h('button', { type: 'button', class: 'btn ghost', onclick: () => { o.rot = (o.rot + 90) % 360; sync(); } }, '↻ Right')),
      h('div', { class: 'row' },
        h('button', { type: 'button', class: 'btn ghost', onclick: () => { o.fh = !o.fh; sync(); } }, '⇋ Mirror'),
        h('button', { type: 'button', class: 'btn ghost', onclick: () => { o.fv = !o.fv; sync(); } }, '⇵ Flip')), lab);
    sync();
  },
  async process(f, o) {
    const d = await decode(f);
    const side = o.rot % 180 !== 0;
    const c = canvas(side ? d.h : d.w, side ? d.w : d.h), g = c.getContext('2d');
    g.translate(c.width / 2, c.height / 2); g.rotate(o.rot * Math.PI / 180); g.scale(o.fh ? -1 : 1, o.fv ? -1 : 1);
    g.drawImage(d.img, -d.w / 2, -d.h / 2); d.close();
    const fmt = natural(f);
    return { name: outName(f, '-rotated', fmt), blob: await encode(c, fmt, 0.93) };
  },
});
async function thumbSize(f, max) {
  const d = await decode(f);
  const k = Math.min(1, max / Math.max(d.w, d.h)), c = canvas(d.w * k, d.h * k);
  drawScaled(d.img, d.w, d.h, c.width, c.height, c.getContext('2d')); d.close();
  return c;
}

/* ---------------- Metadata (EXIF / GPS) ---------------- */
function readExif(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = {};
  let o = 2;
  if (v.getUint16(0) !== 0xFFD8) return out;
  while (o + 4 < v.byteLength) {
    const m = v.getUint16(o), len = v.getUint16(o + 2);
    if (m === 0xFFE1 && v.getUint32(o + 4) === 0x45786966) {
      const t = o + 10, le = v.getUint16(t) === 0x4949;
      const u16 = p => v.getUint16(p, le), u32 = p => v.getUint32(p, le);
      const str = (p, n) => { let s = ''; for (let i = 0; i < n && p + i < v.byteLength; i++) { const c = v.getUint8(p + i); if (!c) break; s += String.fromCharCode(c); } return s.trim(); };
      const ifd = (start, names) => {
        const res = {};
        if (start + 2 > v.byteLength) return res;
        const n = u16(start);
        for (let i = 0; i < n; i++) {
          const e = start + 2 + i * 12;
          if (e + 12 > v.byteLength) break;
          const tag = u16(e), type = u16(e + 2), cnt = u32(e + 4), valOff = e + 8;
          const key = names[tag]; if (!key) continue;
          const at = (type === 2 && cnt > 4) || (type === 5) || (type === 3 && cnt > 2) ? t + u32(valOff) : valOff;
          if (type === 2) res[key] = str(at, cnt);
          else if (type === 3) res[key] = u16(at);
          else if (type === 4) res[key] = u32(at);
          else if (type === 5) res[key] = Array.from({ length: cnt }, (_, k) => u32(at + k * 8) / (u32(at + k * 8 + 4) || 1));
        }
        return res;
      };
      const ifd0 = ifd(t + u32(t + 4), { 0x010F: 'make', 0x0110: 'model', 0x0131: 'software', 0x0132: 'date', 0x013B: 'artist', 0x8298: 'copyright', 0x8769: 'exif', 0x8825: 'gps', 0x0112: 'orientation' });
      Object.assign(out, ifd0);
      if (ifd0.exif) Object.assign(out, ifd(t + ifd0.exif, { 0x9003: 'taken', 0xA434: 'lens', 0xA431: 'serial' }));
      if (ifd0.gps) {
        const g = ifd(t + ifd0.gps, { 1: 'latRef', 2: 'lat', 3: 'lonRef', 4: 'lon' });
        if (Array.isArray(g.lat) && Array.isArray(g.lon)) {
          const deg = a => a[0] + (a[1] || 0) / 60 + (a[2] || 0) / 3600;
          out.location = `${(deg(g.lat) * (g.latRef === 'S' ? -1 : 1)).toFixed(5)}, ${(deg(g.lon) * (g.lonRef === 'W' ? -1 : 1)).toFixed(5)}`;
        }
      }
      delete out.exif; delete out.gps;
      return out;
    }
    if ((m & 0xFF00) !== 0xFF00 || m === 0xFFDA) break;
    o += 2 + len;
  }
  return out;
}
/** Remove EXIF/XMP/IPTC/comments from a JPEG without re-compressing. */
function stripJpeg(b) {
  const out = [b.subarray(0, 2)];
  let o = 2;
  while (o + 4 <= b.length) {
    if (b[o] !== 0xFF) return null;
    const m = b[o + 1];
    if (m === 0xDA) { out.push(b.subarray(o)); break; }
    const len = (b[o + 2] << 8) | b[o + 3];
    const drop = m === 0xE1 || m === 0xED || m === 0xFE || (m >= 0xE3 && m <= 0xEF);
    if (!drop) out.push(b.subarray(o, o + 2 + len));
    o += 2 + len;
  }
  return new Blob(out, { type: 'image/jpeg' });
}
/** Remove text, EXIF and time chunks from a PNG without re-compressing. */
function stripPng(b) {
  const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out = [b.subarray(0, 8)];
  let o = 8;
  while (o + 12 <= b.length) {
    const len = v.getUint32(o), type = String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
    if (!['tEXt', 'iTXt', 'zTXt', 'eXIf', 'tIME'].includes(type)) out.push(b.subarray(o, o + 12 + len));
    o += 12 + len;
  }
  return new Blob(out, { type: 'image/png' });
}
const LABELS = { make: 'Camera maker', model: 'Camera', lens: 'Lens', serial: 'Serial number', taken: 'Taken', date: 'Modified', software: 'Software', artist: 'Author', copyright: 'Copyright', location: 'GPS location' };
const stripMeta = {
  id: 'strip-metadata', cat: 'img-opt', icon: 'pin', name: 'Remove photo metadata', blurb: 'Erase hidden GPS location, camera and date info.',
  keywords: 'exif gps location privacy clean strip camera', accept: IMG, multiple: true, pickLabel: 'Choose photos',
  async setup(ctx) {
    const files = ctx.files;
    const rows = h('div', { class: 'meta-list' });
    ctx.main.append(h('p', { class: 'lead' }, 'Photos often carry the exact place they were taken, the device and the time. Here is what each file reveals.'), rows);
    let leaks = 0;
    for (const f of files) {
      const meta = /jpe?g$/i.test(f.type) || /[.]jpe?g$/i.test(f.name) ? readExif(await readBytes(f)) : {};
      const items = Object.entries(LABELS).filter(([k]) => meta[k]).map(([k, l]) => h('li', { class: k === 'location' ? 'warn' : '' }, h('span', {}, l), h('b', {}, String(meta[k]))));
      if (meta.location) leaks++;
      rows.append(h('div', { class: 'panel meta' }, h('h3', {}, f.name), items.length ? h('ul', {}, items) : h('p', { class: 'muted' }, 'No camera or location details found. Any hidden text fields will still be removed.')));
    }
    ctx.side.append(h('p', {}, leaks ? h('b', { class: 'warn-text' }, `${leaks} photo${leaks > 1 ? 's reveal' : ' reveals'} a GPS location.`) : 'No GPS locations found.'),
      h('p', { class: 'muted' }, 'JPG and PNG files are cleaned without re-compressing, so quality is untouched. Other formats are re-saved at high quality.'));
    ctx.setReady(true);
    ctx.action(async () => {
      const res = [];
      for (const [i, f] of files.entries()) {
        ctx.progress(`Cleaning ${f.name}`, i / files.length);
        const b = await readBytes(f);
        let blob = null;
        const jpg = b[0] === 0xFF && b[1] === 0xD8, png = b[0] === 0x89 && b[1] === 0x50;
        if (jpg && (readExif(b).orientation || 1) === 1) blob = stripJpeg(b);
        if (png) blob = stripPng(b);
        const fmt = jpg ? 'jpg' : png ? 'png' : natural(f);
        if (!blob) { const d = await decode(f); const c = canvas(d.w, d.h); c.getContext('2d').drawImage(d.img, 0, 0); d.close(); blob = await encode(c, fmt, 0.95); }
        res.push({ name: outName(f, '-clean', fmt), blob });
      }
      return { files: res, zipName: 'clean-photos', note: 'Location, camera, date and other hidden details have been removed.' };
    }, 'Remove metadata');
  },
};

/* ---------------- Crop ---------------- */
const cropImage = {
  id: 'crop-image', cat: 'img-edit', icon: 'cropimg', name: 'Crop image', blurb: 'Cut out the part you want, freely or to a set shape.',
  keywords: 'trim cut aspect ratio square', accept: IMG, pickLabel: 'Choose image',
  async setup(ctx) {
    const f = ctx.files[0];
    const d = await decode(f);
    const disp = await thumbSize(f, 900);
    let ratio = 0;
    const r = { x: 0.1, y: 0.1, w: 0.8, hh: 0.8 };
    const stage = h('div', { class: 'crop-stage' }, disp);
    const shade = h('div', { class: 'crop-shade' }), box = h('div', { class: 'crop-box' }, ...['nw', 'ne', 'sw', 'se'].map(c => h('span', { class: 'crop-h ' + c, 'data-c': c })));
    stage.append(shade, box);
    const info = h('p', { class: 'muted' });
    const fixRatio = anchor => {
      if (!ratio) return;
      const want = ratio * d.h / d.w; // width/height in relative units
      let w = r.w, hh = w / want;
      if (r.y + hh > 1) { hh = 1 - r.y; w = hh * want; }
      if (r.x + w > 1) { w = 1 - r.x; hh = w / want; }
      r.w = w; r.hh = hh;
    };
    const sync = () => {
      Object.assign(box.style, { left: r.x * 100 + '%', top: r.y * 100 + '%', width: r.w * 100 + '%', height: r.hh * 100 + '%' });
      const L = r.x * 100, T = r.y * 100, R = (r.x + r.w) * 100, B = (r.y + r.hh) * 100;
      shade.style.clipPath = `polygon(0 0,100% 0,100% 100%,0 100%,0 0,${L}% ${T}%,${L}% ${B}%,${R}% ${B}%,${R}% ${T}%,${L}% ${T}%)`;
      info.textContent = `${Math.round(r.w * d.w)} × ${Math.round(r.hh * d.h)} px`;
    };
    stage.addEventListener('pointerdown', e => {
      const b = stage.getBoundingClientRect();
      const fx = x => clamp((x - b.left) / b.width, 0, 1), fy = y => clamp((y - b.top) / b.height, 0, 1);
      const sx = fx(e.clientX), sy = fy(e.clientY), st = { ...r }, corner = e.target.dataset.c, inside = e.target === box;
      e.preventDefault();
      const mv = ev => {
        const x = fx(ev.clientX), y = fy(ev.clientY);
        if (inside) { r.x = clamp(st.x + x - sx, 0, 1 - r.w); r.y = clamp(st.y + y - sy, 0, 1 - r.hh); }
        else {
          const ax = corner ? (corner.includes('w') ? st.x + st.w : st.x) : sx, ay = corner ? (corner.includes('n') ? st.y + st.hh : st.y) : sy;
          let w = Math.abs(x - ax), hh = Math.abs(y - ay);
          if (ratio) { const want = ratio * d.h / d.w; if (w / hh > want) w = hh * want; else hh = w / want; }
          r.x = x < ax ? ax - w : ax; r.y = y < ay ? ay - hh : ay; r.w = Math.max(0.01, w); r.hh = Math.max(0.01, hh);
          r.x = clamp(r.x, 0, 1 - r.w); r.y = clamp(r.y, 0, 1 - r.hh);
        }
        sync();
      };
      const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
    });
    ctx.main.append(h('div', { class: 'panel center' }, h('p', { class: 'muted' }, 'Drag the corners or the box, or draw a new area.'), stage, info));
    const RATIOS = [['0', 'Free'], ['1', 'Square 1:1'], ['0.8', 'Portrait 4:5'], ['1.333333', '4:3'], ['1.5', '3:2'], ['1.777778', 'Wide 16:9'], ['0.5625', 'Tall 9:16'], [String(d.w / d.h), 'Original shape']];
    ctx.side.append(field('Shape', select(RATIOS, '0', v => { ratio = +v; fixRatio(); sync(); })));
    sync();
    ctx.setReady(true);
    ctx.action(async () => {
      const x = Math.round(r.x * d.w), y = Math.round(r.y * d.h), w = Math.max(1, Math.round(r.w * d.w)), hh = Math.max(1, Math.round(r.hh * d.h));
      const c = canvas(w, hh); c.getContext('2d').drawImage(d.img, x, y, w, hh, 0, 0, w, hh);
      const fmt = natural(f);
      return [{ name: outName(f, '-cropped', fmt), blob: await encode(c, fmt, 0.93) }];
    }, 'Crop image');
  },
};

/* ---------------- Remove background (on-device AI) ---------------- */
let rmbgSession = null;
async function removeBackground(d, progress) {
  const ort = await lib('ort');
  if (!rmbgSession) {
    progress?.('Loading the cut-out model (4.6 MB, first time only)');
    rmbgSession = await ort.InferenceSession.create(VENDOR_URL + 'models/u2netp.onnx', { executionProviders: ['wasm'] });
  }
  progress?.('Finding the subject');
  const S = 320, c = canvas(S, S), g = c.getContext('2d');
  g.imageSmoothingQuality = 'high'; g.drawImage(d.img, 0, 0, S, S);
  const px = g.getImageData(0, 0, S, S).data;
  let max = 1; for (let i = 0; i < px.length; i += 4) max = Math.max(max, px[i], px[i + 1], px[i + 2]);
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225], data = new Float32Array(3 * S * S);
  for (let i = 0; i < S * S; i++) for (let ch = 0; ch < 3; ch++) data[ch * S * S + i] = (px[i * 4 + ch] / max - mean[ch]) / std[ch];
  const out = await rmbgSession.run({ [rmbgSession.inputNames[0]]: new ort.Tensor('float32', data, [1, 3, S, S]) });
  const m = out[rmbgSession.outputNames[0]].data;
  let lo = Infinity, hi = -Infinity; for (let i = 0; i < S * S; i++) { lo = Math.min(lo, m[i]); hi = Math.max(hi, m[i]); }
  const mc = canvas(S, S), mg = mc.getContext('2d'), mi = mg.createImageData(S, S);
  for (let i = 0; i < S * S; i++) { const a = (m[i] - lo) / (hi - lo || 1); mi.data[i * 4 + 3] = Math.round(a * 255); }
  mg.putImageData(mi, 0, 0);
  return mc; // alpha mask at 320×320
}
function applyMask(d, mask, { edge = 'soft', bg = 'none', color = '#ffffff' } = {}) {
  const c = canvas(d.w, d.h), g = c.getContext('2d');
  // scale the mask up smoothly, then sharpen its edge if wanted
  const mk = canvas(d.w, d.h), mg = mk.getContext('2d');
  mg.imageSmoothingQuality = 'high'; mg.drawImage(mask, 0, 0, d.w, d.h);
  if (edge !== 'soft') {
    const id = mg.getImageData(0, 0, d.w, d.h), a = id.data;
    const lo = edge === 'sharp' ? 110 : 60, hi = edge === 'sharp' ? 150 : 200;
    for (let i = 3; i < a.length; i += 4) a[i] = a[i] <= lo ? 0 : a[i] >= hi ? 255 : Math.round((a[i] - lo) / (hi - lo) * 255);
    mg.putImageData(id, 0, 0);
  }
  g.drawImage(mk, 0, 0);
  g.globalCompositeOperation = 'source-in';
  g.drawImage(d.img, 0, 0);
  if (bg !== 'none') {
    g.globalCompositeOperation = 'destination-over';
    g.fillStyle = color; g.fillRect(0, 0, d.w, d.h);
  }
  g.globalCompositeOperation = 'source-over';
  return c;
}
const removeBg = {
  id: 'remove-bg', cat: 'img-edit', icon: 'cutout', name: 'Remove background', blurb: 'Cut out people, pets and products automatically.',
  keywords: 'background remover transparent cut out cutout png ai erase', accept: IMG, multiple: true, pickLabel: 'Choose images', localOnly: true,
  note: 'Runs a small AI model on your device. Works best with a clear main subject.',
  async setup(ctx) {
    const files = ctx.files;
    const o = { edge: 'normal', bg: 'none', color: '#ffffff' };
    const before = h('div', { class: 'bg-pane' }), after = h('div', { class: 'bg-pane checker' });
    const status = h('p', { class: 'muted' }, 'Working on the preview…');
    ctx.main.append(h('div', { class: 'panel' }, h('div', { class: 'bg-compare' }, h('figure', {}, before, h('figcaption', {}, 'Original')), h('figure', {}, after, h('figcaption', {}, 'Result'))), status));
    const d0 = await decode(files[0]);
    before.append(await thumbSize(files[0], 520));
    let mask0 = null;
    const redraw = () => {
      if (!mask0) return;
      const k = Math.min(1, 520 / Math.max(d0.w, d0.h));
      const small = { img: d0.img, w: Math.round(d0.w * k), h: Math.round(d0.h * k) };
      const sc = canvas(small.w, small.h); sc.getContext('2d').drawImage(d0.img, 0, 0, small.w, small.h);
      after.replaceChildren(applyMask({ img: sc, w: small.w, h: small.h }, mask0, o));
    };
    ctx.side.append(
      field('Edges', select([['soft', 'Soft (hair, fur)'], ['normal', 'Normal'], ['sharp', 'Sharp (products, logos)']], o.edge, v => { o.edge = v; redraw(); })),
      field('New background', select([['none', 'Transparent (PNG)'], ['color', 'Solid colour (JPG)']], o.bg, v => { o.bg = v; colorWrap.hidden = v !== 'color'; redraw(); })),
      h('div', { class: 'cw', hidden: true }, field('Colour', h('input', { type: 'color', class: 'input color', value: o.color, oninput: e => { o.color = e.target.value; redraw(); } }))));
    const colorWrap = ctx.side.querySelector('.cw');
    ctx.setReady(false, 'Preparing preview…');
    try {
      mask0 = await removeBackground(d0, t => (status.textContent = t));
      status.textContent = files.length > 1 ? `Preview of the first of ${files.length} images.` : 'Not quite right? Try the Edges setting.';
      redraw();
      ctx.setReady(true);
    } catch (e) { console.error(e); status.textContent = 'The cut-out model could not start in this browser.'; return; }
    ctx.action(async () => {
      const res = [];
      for (const [i, f] of files.entries()) {
        ctx.progress(`Cutting out ${f.name}`, i / files.length);
        const d = i === 0 ? d0 : await decode(f);
        const mask = i === 0 ? mask0 : await removeBackground(d);
        const c = applyMask(d, mask, o);
        const fmt = o.bg === 'none' ? 'png' : 'jpg';
        res.push({ name: outName(f, '-cutout', fmt), blob: await encode(c, fmt, 0.92, o.color) });
      }
      return { files: res, zipName: 'cutouts' };
    }, 'Remove background');
  },
};

/* ---------------- Blur & redact ---------------- */
const redactImage = {
  id: 'redact-image', cat: 'img-edit', icon: 'blur', name: 'Blur & hide', blurb: 'Blur, pixelate or black out faces, plates and private details.',
  keywords: 'blur pixelate censor redact hide face license plate privacy screenshot', accept: IMG, pickLabel: 'Choose image',
  async setup(ctx) {
    const f = ctx.files[0];
    const d = await decode(f);
    const o = { style: 'blur', strength: 60 };
    const boxes = [];
    const view = canvas(1, 1);
    const k = Math.min(1, 1000 / Math.max(d.w, d.h));
    view.width = Math.round(d.w * k); view.height = Math.round(d.h * k);
    const base = canvas(view.width, view.height); drawScaled(d.img, d.w, d.h, base.width, base.height, base.getContext('2d'));
    const stage = h('div', { class: 'crop-stage redact' }, view);
    const render = (target, src, scale) => {
      const g = target.getContext('2d');
      g.drawImage(src, 0, 0, target.width, target.height);
      for (const b of boxes) effect(g, src, { x: b.x * target.width, y: b.y * target.height, w: b.w * target.width, h: b.h * target.height }, o, scale);
    };
    const draw = () => { render(view, base, k); ctx.setReady(boxes.length > 0, 'Drag over the areas to hide.'); };
    stage.addEventListener('pointerdown', e => {
      const r = stage.getBoundingClientRect();
      const fx = x => clamp((x - r.left) / r.width, 0, 1), fy = y => clamp((y - r.top) / r.height, 0, 1);
      const sx = fx(e.clientX), sy = fy(e.clientY), b = { x: sx, y: sy, w: 0, h: 0 };
      boxes.push(b); e.preventDefault();
      const mv = ev => { const x = fx(ev.clientX), y = fy(ev.clientY); b.x = Math.min(sx, x); b.y = Math.min(sy, y); b.w = Math.abs(x - sx); b.h = Math.abs(y - sy); draw(); };
      const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); if (b.w < 0.01 || b.h < 0.01) boxes.splice(boxes.indexOf(b), 1); draw(); };
      window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
    });
    ctx.main.append(h('div', { class: 'panel center' }, h('p', { class: 'muted' }, 'Drag over each area you want to hide.'), stage));
    ctx.side.append(
      choice('rd-style', [{ value: 'blur', label: 'Blur' }, { value: 'pixel', label: 'Pixelate' }, { value: 'black', label: 'Black box', desc: 'Safest for text: nothing can be recovered.' }], o.style, v => { o.style = v; draw(); }),
      field('Strength', h('input', { type: 'range', min: 10, max: 100, value: o.strength, oninput: e => { o.strength = +e.target.value; draw(); } })),
      h('button', { type: 'button', class: 'btn ghost sm', onclick: () => { boxes.pop(); draw(); } }, 'Undo last box'));
    draw();
    ctx.action(async () => {
      const c = canvas(d.w, d.h);
      render(c, d.img, 1);
      const fmt = natural(f);
      return [{ name: outName(f, '-redacted', fmt), blob: await encode(c, fmt, 0.93) }];
    }, 'Save image');
  },
};
function effect(g, src, r, o, scale) {
  if (r.w < 1 || r.h < 1) return;
  const W = g.canvas.width, H = g.canvas.height;
  if (o.style === 'black') { g.fillStyle = '#000'; g.fillRect(r.x, r.y, r.w, r.h); return; }
  if (o.style === 'pixel') {
    const cell = Math.max(4, Math.round(Math.max(r.w, r.h) / (60 - o.strength * 0.5)));
    const t = canvas(Math.max(1, r.w / cell), Math.max(1, r.h / cell));
    t.getContext('2d').drawImage(src, r.x / W * srcW(src), r.y / H * srcH(src), r.w / W * srcW(src), r.h / H * srcH(src), 0, 0, t.width, t.height);
    g.save(); g.imageSmoothingEnabled = false; g.drawImage(t, r.x, r.y, r.w, r.h); g.restore();
    return;
  }
  const rad = Math.max(2, (o.strength / 100) * Math.max(W, H) * 0.02);
  g.save(); g.beginPath(); g.rect(r.x, r.y, r.w, r.h); g.clip();
  if ('filter' in g) {
    g.filter = `blur(${rad}px)`;
    g.drawImage(src, 0, 0, W, H);
    g.filter = 'none';
  } else { // older Safari: heavy pixelation instead
    const t = canvas(Math.max(1, r.w / rad), Math.max(1, r.h / rad));
    t.getContext('2d').drawImage(src, r.x / W * srcW(src), r.y / H * srcH(src), r.w / W * srcW(src), r.h / H * srcH(src), 0, 0, t.width, t.height);
    g.drawImage(t, r.x, r.y, r.w, r.h);
  }
  g.restore();
}
const srcW = s => s.width ?? s.naturalWidth, srcH = s => s.height ?? s.naturalHeight;

/* ---------------- Social media sizes ---------------- */
const SOCIAL = [
  ['ig-square', 'Instagram post (square)', 1080, 1080], ['ig-portrait', 'Instagram post (portrait)', 1080, 1350],
  ['story', 'Story / Reels / TikTok', 1080, 1920], ['yt-thumb', 'YouTube thumbnail', 1280, 720],
  ['yt-banner', 'YouTube channel banner', 2560, 1440], ['x-post', 'X (Twitter) post', 1600, 900],
  ['x-header', 'X (Twitter) header', 1500, 500], ['fb-post', 'Facebook post', 1200, 630],
  ['fb-cover', 'Facebook cover', 1640, 624], ['li-post', 'LinkedIn post', 1200, 627],
  ['li-banner', 'LinkedIn banner', 1584, 396], ['pin', 'Pinterest pin', 1000, 1500],
  ['avatar', 'Profile picture', 800, 800],
];
function fitInto(d, W, H, o) {
  const c = canvas(W, H), g = c.getContext('2d');
  if (o.fit === 'cover') {
    const k = Math.max(W / d.w, H / d.h), w = d.w * k, hh = d.h * k;
    const fy = o.focus === 'top' ? 0 : o.focus === 'bottom' ? 1 : 0.5;
    drawScaled(d.img, d.w, d.h, w, hh, g, (W - w) / 2, (H - hh) * fy);
  } else {
    if (o.bg === 'blur') {
      const k = Math.max(W / d.w, H / d.h);
      g.filter = 'blur(28px) brightness(0.8)';
      g.drawImage(d.img, (W - d.w * k) / 2 - 40, (H - d.h * k) / 2 - 40, d.w * k + 80, d.h * k + 80);
      g.filter = 'none';
    } else { g.fillStyle = o.bg; g.fillRect(0, 0, W, H); }
    const k = Math.min(W / d.w, H / d.h), w = d.w * k, hh = d.h * k;
    drawScaled(d.img, d.w, d.h, w, hh, g, (W - w) / 2, (H - hh) / 2);
  }
  return c;
}
const socialResize = batch({
  id: 'social-resize', cat: 'img-edit', icon: 'social', name: 'Social media resizer', blurb: 'Perfect sizes for Instagram, TikTok, YouTube, X and more.',
  keywords: 'instagram story tiktok youtube thumbnail twitter facebook linkedin pinterest banner cover size', action: 'Resize for social',
  defaults: { preset: 'ig-square', fit: 'cover', focus: 'center', bg: 'blur' },
  async preview(pv, f, o) {
    const [, , W, H] = SOCIAL.find(s => s[0] === o.preset);
    const d = await decode(f);
    const k = Math.min(1, 420 / Math.max(W, H));
    const c = fitInto(d, Math.round(W * k), Math.round(H * k), o); d.close();
    pv.replaceChildren(c, h('p', { class: 'muted' }, `${W} × ${H} px`));
  },
  async options(ctx, o, refresh) {
    const coverOpts = h('div', {}, field('Keep in view', select([['center', 'Centre'], ['top', 'Top'], ['bottom', 'Bottom']], o.focus, v => { o.focus = v; refresh(); })));
    const containOpts = h('div', { hidden: true }, field('Fill the gaps with', select([['blur', 'Blurred photo'], ['#ffffff', 'White'], ['#000000', 'Black']], o.bg, v => { o.bg = v; refresh(); })));
    ctx.side.append(
      field('Size', select(SOCIAL.map(([k, l, w, hh]) => [k, `${l} · ${w}×${hh}`]), o.preset, v => { o.preset = v; refresh(); })),
      choice('so-fit', [{ value: 'cover', label: 'Fill the frame', desc: 'Crops the edges' }, { value: 'contain', label: 'Show whole picture', desc: 'Adds a background' }], o.fit, v => { o.fit = v; coverOpts.hidden = v !== 'cover'; containOpts.hidden = v === 'cover'; refresh(); }),
      coverOpts, containOpts);
  },
  async process(f, o) {
    const [key, , W, H] = SOCIAL.find(s => s[0] === o.preset);
    const d = await decode(f);
    const c = fitInto(d, W, H, o); d.close();
    return { name: outName(f, '-' + key, 'jpg'), blob: await encode(c, 'jpg', 0.9) };
  },
});

/* ---------------- Watermark ---------------- */
function stamp(g, W, H, o, logo) {
  g.save();
  g.globalAlpha = o.opacity;
  const size = Math.max(8, W * o.size / 100);
  const draw = (cx, cy) => {
    g.save(); g.translate(cx, cy); g.rotate(-o.angle * Math.PI / 180);
    if (o.kind === 'image' && logo) { const w = size * 4, hh = w * logo.h / logo.w; g.drawImage(logo.img, -w / 2, -hh / 2, w, hh); }
    else {
      g.font = `${o.bold ? 700 : 400} ${size}px Inter, Helvetica, Arial, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
      if (o.shadow) { g.shadowColor = 'rgba(0,0,0,.45)'; g.shadowBlur = size / 6; }
      g.fillStyle = o.color; g.fillText(o.text, 0, 0);
    }
    g.restore();
  };
  if (o.pos === 'tile') {
    const step = size * (o.kind === 'image' ? 6 : Math.max(4, o.text.length * 0.7));
    for (let y = -H; y < H * 2; y += step * 0.75) for (let x = -W; x < W * 2; x += step) draw(x + (Math.round(y / step) % 2) * step / 2, y);
  } else {
    const m = size * 1.2;
    const [v, hz] = o.pos;
    const ext = o.kind === 'image' && logo ? { w: size * 4, h: size * 4 * logo.h / logo.w } : (() => { g.font = `${o.bold ? 700 : 400} ${size}px Inter, Helvetica, Arial, sans-serif`; return { w: g.measureText(o.text).width, h: size }; })();
    const cx = hz === 'l' ? m + ext.w / 2 : hz === 'r' ? W - m - ext.w / 2 : W / 2;
    const cy = v === 't' ? m + ext.h / 2 : v === 'b' ? H - m - ext.h / 2 : H / 2;
    draw(cx, cy);
  }
  g.restore();
}
const watermarkImage = batch({
  id: 'watermark-image', cat: 'img-edit', icon: 'stamp', name: 'Watermark images', blurb: 'Stamp your name or logo onto photos in one go.',
  keywords: 'logo copyright stamp brand overlay protect photos', action: 'Add watermark',
  defaults: { kind: 'text', text: '© Your Name', size: 5, color: '#ffffff', opacity: 0.6, angle: 0, pos: 'br', bold: true, shadow: true },
  async preview(pv, f, o) {
    const d = await decode(f);
    const k = Math.min(1, 520 / Math.max(d.w, d.h)), c = canvas(d.w * k, d.h * k), g = c.getContext('2d');
    drawScaled(d.img, d.w, d.h, c.width, c.height, g); d.close();
    stamp(g, c.width, c.height, o, o.logo);
    pv.replaceChildren(c);
  },
  async options(ctx, o, refresh) {
    const logoIn = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/svg+xml', class: 'input' });
    logoIn.addEventListener('change', async () => { if (logoIn.files[0]) { o.logo = await decode(logoIn.files[0]); refresh(); } });
    const textOpts = h('div', {},
      field('Text', h('input', { class: 'input', value: o.text, oninput: e => { o.text = e.target.value; refresh(); } })),
      h('div', { class: 'two' }, field('Colour', h('input', { type: 'color', class: 'input color', value: o.color, oninput: e => { o.color = e.target.value; refresh(); } })),
        field('Style', select([['b', 'Bold'], ['n', 'Regular']], 'b', v => { o.bold = v === 'b'; refresh(); }))),
      checkbox('Soft shadow (readable on any photo)', o.shadow, v => { o.shadow = v; refresh(); }));
    const imgOpts = h('div', { hidden: true }, field('Logo (PNG with transparency works best)', logoIn));
    ctx.side.append(
      choice('wi-kind', [{ value: 'text', label: 'Text' }, { value: 'image', label: 'Logo' }], o.kind, v => { o.kind = v; textOpts.hidden = v !== 'text'; imgOpts.hidden = v !== 'image'; refresh(); }),
      textOpts, imgOpts,
      field('Size', h('input', { type: 'range', min: 1, max: 20, step: 0.5, value: o.size, oninput: e => { o.size = +e.target.value; refresh(); } })),
      field('Opacity', h('input', { type: 'range', min: 10, max: 100, value: o.opacity * 100, oninput: e => { o.opacity = e.target.value / 100; refresh(); } })),
      h('div', { class: 'two' },
        field('Position', select([['br', 'Bottom right'], ['bl', 'Bottom left'], ['bc', 'Bottom centre'], ['tr', 'Top right'], ['tl', 'Top left'], ['cc', 'Centre'], ['tile', 'Tiled']], o.pos, v => { o.pos = v; refresh(); })),
        field('Angle', select([['0', 'Straight'], ['30', 'Tilted'], ['45', 'Diagonal']], '0', v => { o.angle = +v; refresh(); }))));
  },
  async process(f, o) {
    if (o.kind === 'image' && !o.logo) throw new Error('Choose a logo image first.');
    const d = await decode(f);
    const c = canvas(d.w, d.h), g = c.getContext('2d'); g.drawImage(d.img, 0, 0); d.close();
    stamp(g, c.width, c.height, o, o.logo);
    const fmt = natural(f);
    return { name: outName(f, '-watermarked', fmt), blob: await encode(c, fmt, 0.92) };
  },
});

/* ---------------- Combine ---------------- */
const combineImages = {
  id: 'combine-images', cat: 'img-edit', icon: 'grid', name: 'Combine images', blurb: 'Put photos side by side, stacked or in a grid.',
  keywords: 'collage merge join stitch side by side grid before after', accept: IMG, multiple: true, multipleOnly: true, pickLabel: 'Choose images',
  async setup(ctx) {
    const files = ctx.files;
    const o = { layout: 'row', cols: 2, gap: 16, bg: '#ffffff', fmt: 'jpg', size: 1200 };
    const pv = h('div', { class: 'img-preview' });
    let decoded = [];
    const load = async () => { decoded.forEach(d => d.close()); decoded = []; for (const f of files) decoded.push(await decode(f)); };
    const compose = (scale = 1) => {
      const n = decoded.length, cols = o.layout === 'row' ? n : o.layout === 'col' ? 1 : Math.max(1, Math.min(o.cols, n));
      const rows = Math.ceil(n / cols), gap = o.gap * scale;
      // every cell gets the same height (rows) or width (column) so the result is tidy
      const cell = o.size * scale;
      const dims = decoded.map(d => o.layout === 'col' ? { w: cell, h: cell * d.h / d.w } : { w: cell * d.w / d.h, h: cell });
      const colW = Array(cols).fill(0), rowH = Array(rows).fill(0);
      dims.forEach((m, i) => { colW[i % cols] = Math.max(colW[i % cols], m.w); rowH[Math.floor(i / cols)] = Math.max(rowH[Math.floor(i / cols)], m.h); });
      const W = colW.reduce((a, b) => a + b, 0) + gap * (cols + 1), H = rowH.reduce((a, b) => a + b, 0) + gap * (rows + 1);
      const k = Math.min(1, 12000 / Math.max(W, H));
      const c = canvas(W * k, H * k), g = c.getContext('2d');
      g.fillStyle = o.bg; g.fillRect(0, 0, c.width, c.height);
      dims.forEach((m, i) => {
        const ci = i % cols, ri = Math.floor(i / cols);
        const x = gap + colW.slice(0, ci).reduce((a, b) => a + b + gap, 0) + (colW[ci] - m.w) / 2;
        const y = gap + rowH.slice(0, ri).reduce((a, b) => a + b + gap, 0) + (rowH[ri] - m.h) / 2;
        drawScaled(decoded[i].img, decoded[i].w, decoded[i].h, m.w * k, m.h * k, g, x * k, y * k);
      });
      return c;
    };
    const refresh = () => { if (decoded.length) { const c = compose(Math.min(1, 600 / (o.size * Math.max(1, o.layout === 'row' ? decoded.length : o.layout === 'grid' ? o.cols : 1)))); pv.replaceChildren(c); } ctx.setReady(files.length >= 2, 'Add at least two images.'); };
    const list = fileList(files, { thumb, onChange: async () => { await load(); refresh(); } });
    ctx.main.append(h('div', { class: 'panel center' }, pv), list, dropzone({ accept: IMG, multiple: true, compact: true, label: 'Add more images', hint: '', onFiles: async fs => { files.push(...fs); list.redraw(); await load(); refresh(); } }));
    const colsF = field('Columns', numberInput(o.cols, { min: 1, max: 10, onInput: v => { if (v >= 1) { o.cols = v; refresh(); } } }));
    ctx.side.append(
      choice('cb-layout', [{ value: 'row', label: 'Side by side' }, { value: 'col', label: 'Stacked' }, { value: 'grid', label: 'Grid' }], o.layout, v => { o.layout = v; colsF.hidden = v !== 'grid'; refresh(); }),
      colsF,
      h('div', { class: 'two' },
        field('Spacing', select([['0', 'None'], ['8', 'Thin'], ['16', 'Normal'], ['40', 'Wide']], '16', v => { o.gap = +v; refresh(); })),
        field('Background', h('input', { type: 'color', class: 'input color', value: o.bg, oninput: e => { o.bg = e.target.value; refresh(); } }))),
      h('div', { class: 'two' },
        field('Image size', select([['600', 'Small'], ['1200', 'Medium'], ['2000', 'Large']], '1200', v => { o.size = +v; refresh(); })),
        field('Format', select([['jpg', 'JPG'], ['png', 'PNG']], 'jpg', v => (o.fmt = v)))));
    colsF.hidden = true;
    await load(); refresh();
    ctx.action(async () => [{ name: 'combined.' + o.fmt, blob: await encode(compose(1), o.fmt, 0.9, o.bg) }], 'Combine images');
  },
};

/* ---------------- Image to text (OCR) ---------------- */
const imageToText = {
  id: 'image-to-text', cat: 'img-edit', icon: 'ocr', name: 'Image to text', blurb: 'Copy the text out of screenshots, photos and scans.',
  keywords: 'ocr extract text screenshot copy recognise', accept: IMG, multiple: true, localOnly: true,
  async setup(ctx) {
    const files = ctx.files;
    const out = h('pre', { class: 'text-preview' }, 'Reading…');
    ctx.main.append(out);
    const { makeOcrWorker } = await import('./optimize.js');
    const worker = await makeOcrWorker();
    let text = '';
    try {
      for (const [i, f] of files.entries()) {
        if (!ctx.alive()) return;
        out.textContent = (text ? text + '\n\n' : '') + `Reading ${f.name} (${i + 1} of ${files.length})…`;
        const d = await decode(f);
        const k = Math.max(1, Math.min(3, 1600 / Math.max(d.w, d.h))); // upscale small screenshots for accuracy
        const c = canvas(d.w * k, d.h * k); c.getContext('2d').drawImage(d.img, 0, 0, c.width, c.height); d.close();
        const { data } = await worker.recognize(c);
        text += (files.length > 1 ? `--- ${f.name} ---\n` : '') + data.text.trim() + '\n\n';
      }
    } finally { await worker.terminate(); }
    text = text.trim();
    out.textContent = text || 'No text was found in this image.';
    const copy = h('button', { class: 'btn ghost', type: 'button', onclick: async () => { try { await navigator.clipboard.writeText(text); copy.textContent = 'Copied'; } catch { copy.textContent = 'Copy blocked here'; } } }, 'Copy all text');
    ctx.side.append(h('p', { class: 'muted' }, `${text.length.toLocaleString()} characters recognised (English).`), copy);
    ctx.setReady(!!text, 'No text found.');
    ctx.action(async () => [{ name: (files.length === 1 ? baseName(files[0].name) : 'images') + '.txt', blob: new Blob([text], { type: 'text/plain' }) }], 'Save as .txt');
  },
};

export const tools = [compressImage, resizeImage, convertImage, stripMeta, cropImage, rotateImage, removeBg, redactImage, socialResize, watermarkImage, combineImages, imageToText];
