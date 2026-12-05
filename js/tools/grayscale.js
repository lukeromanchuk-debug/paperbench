// Black-and-white PDF: rewrites colours in place so text and drawings stay sharp and selectable.
// Colour operators in page content, form XObjects, patterns, Type 3 glyphs and annotation appearances become
// grey; images are stored as DeviceGray; palettes, spot colours and gradients are converted too. Anything still
// in colour (found by rendering each page afterwards) gets a full-page /Saturation blend overlay so it shows grey.
import { h, L, openPdf, openRender, baseName, fmtSize, loadScript, renderPage } from '../core.js';
import { checkbox } from '../ui.js';
import { PDF } from './organize.js';
import { collectGarbage } from './optimize.js';
import { encodeGrayJpeg } from './grayscale-jpeg.js';

const N = s => L.PDFName.of(s);
const lum = (r, g, b) => 0.3 * r + 0.59 * g + 0.11 * b; // the weights PDF itself uses for luminosity
const cmyk2g = (c, m, y, k) => lum((1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k));
const clamp01 = v => Math.max(0, Math.min(1, v));
const fmt = v => String(Math.round(clamp01(v) * 10000) / 10000);

/* ---------- bytes ⇄ latin-1 strings (content streams can hold binary strings) ---------- */
function latin1(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  return s;
}
function bytesOf(s) {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 255;
  return b;
}

/* ---------- content stream lexer ---------- */
const isWS = c => c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 0;
const isDelim = c => c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;
function lexer(s) {
  let i = 0;
  const n = s.length;
  const skip = () => {
    for (;;) {
      while (i < n && isWS(s.charCodeAt(i))) i++;
      if (s[i] === '%') { while (i < n && s[i] !== '\n' && s[i] !== '\r') i++; continue; }
      return;
    }
  };
  const literal = () => { // from '(' to the matching ')'
    let depth = 0;
    for (; i < n; i++) {
      const ch = s[i];
      if (ch === '\\') { i++; continue; }
      if (ch === '(') depth++;
      else if (ch === ')' && --depth === 0) { i++; return; }
    }
  };
  const next = () => {
    skip();
    if (i >= n) return null;
    const st = i, ch = s[i];
    if (ch === '(') { literal(); return { t: 'str', raw: s.slice(st, i) }; }
    if (ch === '<' && s[i + 1] === '<') { i += 2; let tok; while ((tok = next()) && tok.t !== '>>'); return { t: 'dict', raw: s.slice(st, i) }; }
    if (ch === '>' && s[i + 1] === '>') { i += 2; return { t: '>>', raw: '>>' }; }
    if (ch === '<') { while (i < n && s[i] !== '>') i++; i++; return { t: 'str', raw: s.slice(st, i) }; }
    if (ch === '[') { i++; let tok; while ((tok = next()) && tok.t !== ']'); return { t: 'arr', raw: s.slice(st, i) }; }
    if (ch === ']') { i++; return { t: ']', raw: ']' }; }
    if (ch === '/') { i++; while (i < n && !isWS(s.charCodeAt(i)) && !isDelim(s.charCodeAt(i))) i++; return { t: 'name', raw: s.slice(st, i), v: s.slice(st + 1, i) }; }
    while (i < n && !isWS(s.charCodeAt(i)) && !isDelim(s.charCodeAt(i))) i++;
    if (i === st) { i++; return { t: 'op', raw: ch, v: ch }; } // stray delimiter
    const word = s.slice(st, i);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) return { t: 'num', raw: word, v: parseFloat(word) };
    return { t: 'op', raw: word, v: word };
  };
  /** Inline image data after "ID", up to and including "EI". */
  const inlineData = len => {
    const st = i;
    if (len != null) {
      const at = Math.min(n, i + 1 + len), m = s.slice(at, at + 64).search(/EI(?=\s|$)/);
      if (m >= 0) { i = at + m + 2; return s.slice(st, i); }
    }
    const re = /\sEI(?=\s|$)/g;
    re.lastIndex = i + 1;
    for (let m; (m = re.exec(s));) {
      const rest = s.slice(m.index + 3, m.index + 40).trimStart();
      if (!rest || /^([A-Za-z'"]+\b|[-+.\d/\[(<])/.test(rest)) { i = m.index + 3; return s.slice(st, i); }
    }
    i = n; return s.slice(st);
  };
  return { next, inlineData };
}

/* ---------- PDF functions (types 0, 2, 3, 4) ---------- */
function makeFn(ctx, obj, depth = 0) {
  const f = ctx.lookup(obj);
  if (depth > 6 || !f) return null;
  if (f instanceof L.PDFArray) { // one 1-output function per component
    const parts = f.asArray().map(x => makeFn(ctx, x, depth + 1));
    return parts.every(Boolean) ? x => parts.flatMap(p => p(x)) : null;
  }
  const d = f instanceof L.PDFDict ? f : f.dict;
  if (!d) return null;
  const num = k => ctx.lookup(d.get(N(k)))?.asNumber?.();
  const arr = k => ctx.lookup(d.get(N(k)))?.asArray?.().map(x => ctx.lookup(x).asNumber());
  const type = num('FunctionType'), dom = arr('Domain') || [0, 1], range = arr('Range');
  const clip = (v, a, b) => Math.max(Math.min(a, b), Math.min(Math.max(a, b), v));
  const outClip = out => range ? out.map((v, i) => clip(v, range[i * 2], range[i * 2 + 1])) : out;
  if (type === 2) {
    const c0 = arr('C0') || [0], c1 = arr('C1') || [1], e = num('N') ?? 1;
    return x => { const t = Math.pow(clip(x[0], dom[0], dom[1]), e); return outClip(c0.map((v, i) => v + t * (c1[i] - v))); };
  }
  if (type === 3) {
    const fns = ctx.lookup(d.get(N('Functions')))?.asArray?.().map(x => makeFn(ctx, x, depth + 1));
    const bounds = arr('Bounds') || [], enc = arr('Encode') || [];
    if (!fns || !fns.every(Boolean)) return null;
    return x => {
      const v = clip(x[0], dom[0], dom[1]);
      let k = 0; while (k < bounds.length && v >= bounds[k]) k++;
      const a = k ? bounds[k - 1] : dom[0], b = k < bounds.length ? bounds[k] : dom[1];
      const e0 = enc[k * 2] ?? 0, e1 = enc[k * 2 + 1] ?? 1;
      return outClip(fns[k]([b === a ? e0 : e0 + (v - a) * (e1 - e0) / (b - a)]));
    };
  }
  if (type === 0 && (f instanceof L.PDFRawStream || f instanceof L.PDFStream)) {
    const size = arr('Size'), bps = num('BitsPerSample'), encode = arr('Encode'), decode = arr('Decode') || range;
    if (!size || !range || ![8, 16].includes(bps)) return null;
    let raw; try { raw = f instanceof L.PDFRawStream ? L.decodePDFRawStream(f).decode() : f.getContents(); } catch { return null; }
    const m = size.length, nOut = range.length / 2, max = 2 ** bps - 1;
    const sample = idx => { const o = []; for (let j = 0; j < nOut; j++) { const p = idx * nOut + j; const s = bps === 8 ? raw[p] : (raw[p * 2] << 8) | raw[p * 2 + 1]; o.push(decode[j * 2] + s / max * (decode[j * 2 + 1] - decode[j * 2])); } return o; };
    return x => { // multilinear interpolation
      const pos = x.slice(0, m).map((v, i) => {
        const e0 = encode ? encode[i * 2] : 0, e1 = encode ? encode[i * 2 + 1] : size[i] - 1;
        const vv = clip(v, dom[i * 2], dom[i * 2 + 1]);
        const e = e0 + (vv - dom[i * 2]) * (e1 - e0) / ((dom[i * 2 + 1] - dom[i * 2]) || 1);
        return clip(e, 0, size[i] - 1);
      });
      let out = Array(nOut).fill(0);
      for (let corner = 0; corner < 1 << m; corner++) {
        let wgt = 1, idx = 0, stride = 1;
        for (let i = 0; i < m; i++) {
          const lo = Math.floor(pos[i]), hi = Math.min(size[i] - 1, lo + 1), fr = pos[i] - lo, up = corner >> i & 1;
          wgt *= up ? fr : 1 - fr; idx += (up ? hi : lo) * stride; stride *= size[i];
        }
        if (wgt) { const s = sample(idx); out = out.map((v, j) => v + wgt * s[j]); }
      }
      return outClip(out);
    };
  }
  if (type === 4 && (f instanceof L.PDFRawStream || f instanceof L.PDFStream)) {
    let src; try { src = latin1(f instanceof L.PDFRawStream ? L.decodePDFRawStream(f).decode() : f.getContents()); } catch { return null; }
    const prog = parsePS(src);
    if (!prog) return null;
    return x => { const st = x.map((v, i) => clip(v, dom[i * 2], dom[i * 2 + 1])); runPS(prog, st); return outClip(st.slice(-(range.length / 2))); };
  }
  return null;
}
function parsePS(src) {
  const toks = src.match(/[{}]|[^\s{}]+/g) || [];
  let i = 0;
  const block = () => { const out = []; while (i < toks.length) { const t = toks[i++]; if (t === '{') out.push(block()); else if (t === '}') return out; else out.push(/^[-+.\d]/.test(t) ? +t : t === 'true' ? true : t === 'false' ? false : t); } return out; };
  if (toks[i++] !== '{') return null;
  return block();
}
function runPS(prog, s) {
  const b = v => (typeof v === 'boolean' ? v : !!v);
  for (let i = 0; i < prog.length; i++) {
    const t = prog[i];
    if (typeof t !== 'string') {
      if (Array.isArray(t) && prog[i + 1] === 'if') { if (b(s.pop())) runPS(t, s); i++; continue; }
      if (Array.isArray(t) && Array.isArray(prog[i + 1]) && prog[i + 2] === 'ifelse') { const c = b(s.pop()); runPS(c ? t : prog[i + 1], s); i += 2; continue; }
      s.push(t); continue;
    }
    let a, c;
    switch (t) {
      case 'add': c = s.pop(); s.push(s.pop() + c); break;
      case 'sub': c = s.pop(); s.push(s.pop() - c); break;
      case 'mul': c = s.pop(); s.push(s.pop() * c); break;
      case 'div': c = s.pop(); s.push(s.pop() / (c || 1e-9)); break;
      case 'idiv': c = s.pop(); s.push(Math.trunc(s.pop() / (c || 1))); break;
      case 'mod': c = s.pop(); s.push(s.pop() % (c || 1)); break;
      case 'neg': s.push(-s.pop()); break;
      case 'abs': s.push(Math.abs(s.pop())); break;
      case 'ceiling': s.push(Math.ceil(s.pop())); break;
      case 'floor': s.push(Math.floor(s.pop())); break;
      case 'round': s.push(Math.round(s.pop())); break;
      case 'truncate': case 'cvi': s.push(Math.trunc(s.pop())); break;
      case 'cvr': break;
      case 'sqrt': s.push(Math.sqrt(s.pop())); break;
      case 'sin': s.push(Math.sin(s.pop() * Math.PI / 180)); break;
      case 'cos': s.push(Math.cos(s.pop() * Math.PI / 180)); break;
      case 'atan': c = s.pop(); a = s.pop(); s.push((Math.atan2(a, c) * 180 / Math.PI + 360) % 360); break;
      case 'exp': c = s.pop(); s.push(Math.pow(s.pop(), c)); break;
      case 'ln': s.push(Math.log(s.pop())); break;
      case 'log': s.push(Math.log10(s.pop())); break;
      case 'eq': c = s.pop(); s.push(s.pop() === c); break;
      case 'ne': c = s.pop(); s.push(s.pop() !== c); break;
      case 'gt': c = s.pop(); s.push(s.pop() > c); break;
      case 'ge': c = s.pop(); s.push(s.pop() >= c); break;
      case 'lt': c = s.pop(); s.push(s.pop() < c); break;
      case 'le': c = s.pop(); s.push(s.pop() <= c); break;
      case 'and': c = s.pop(); a = s.pop(); s.push(typeof a === 'boolean' ? a && c : a & c); break;
      case 'or': c = s.pop(); a = s.pop(); s.push(typeof a === 'boolean' ? a || c : a | c); break;
      case 'xor': c = s.pop(); a = s.pop(); s.push(typeof a === 'boolean' ? a !== c : a ^ c); break;
      case 'not': a = s.pop(); s.push(typeof a === 'boolean' ? !a : ~a); break;
      case 'bitshift': c = s.pop(); a = s.pop(); s.push(c >= 0 ? a << c : a >> -c); break;
      case 'pop': s.pop(); break;
      case 'dup': s.push(s[s.length - 1]); break;
      case 'exch': c = s.pop(); a = s.pop(); s.push(c, a); break;
      case 'copy': c = s.pop(); s.push(...s.slice(s.length - c)); break;
      case 'index': c = s.pop(); s.push(s[s.length - 1 - c]); break;
      case 'roll': { const j = s.pop(), n = s.pop(); if (n > 0) { const part = s.splice(s.length - n, n); const k = ((j % n) + n) % n; s.push(...part.slice(n - k), ...part.slice(0, n - k)); } break; }
      default: break;
    }
  }
}

/* ---------- colour spaces ---------- */
const NCOMP = { gray: 1, rgb: 3, cmyk: 4, lab: 3 };
function classify(ctx, cs) { // → { kind: 'gray'|'rgb'|'cmyk'|'lab'|'sep'|'indexed'|'pattern'|'none'|'other', ... }
  cs = ctx.lookup(cs);
  if (cs instanceof L.PDFName) {
    const s = cs.asString().slice(1);
    if (s === 'DeviceGray' || s === 'G' || s === 'CalGray') return { kind: 'gray' };
    if (s === 'DeviceRGB' || s === 'RGB') return { kind: 'rgb' };
    if (s === 'DeviceCMYK' || s === 'CMYK') return { kind: 'cmyk' };
    if (s === 'Pattern') return { kind: 'pattern' };
    return { kind: 'other' };
  }
  if (cs instanceof L.PDFArray) {
    const k = ctx.lookup(cs.get(0))?.asString?.().slice(1);
    if (k === 'ICCBased') {
      const nn = ctx.lookup(cs.get(1))?.dict?.get(N('N'))?.asNumber?.();
      return nn === 1 ? { kind: 'gray' } : nn === 3 ? { kind: 'rgb' } : nn === 4 ? { kind: 'cmyk' } : { kind: 'other' };
    }
    if (k === 'CalRGB') return { kind: 'rgb' };
    if (k === 'CalGray') return { kind: 'gray' };
    if (k === 'Lab') return { kind: 'lab' };
    if (k === 'Indexed' || k === 'I') return { kind: 'indexed' };
    if (k === 'Pattern') return { kind: 'pattern', under: cs.size() > 1 ? cs.get(1) : null };
    if (k === 'Separation') {
      const nm = ctx.lookup(cs.get(1))?.asString?.().slice(1);
      return nm === 'None' ? { kind: 'none' } : { kind: 'sep', n: 1, alt: cs.get(2), tint: cs.get(3) };
    }
    if (k === 'DeviceN') {
      const names = ctx.lookup(cs.get(1))?.asArray?.() || [];
      return { kind: 'sep', n: names.length, alt: cs.get(2), tint: cs.get(3) };
    }
  }
  return { kind: 'other' };
}
const toGray = (kind, v) => kind === 'rgb' ? lum(v[0], v[1], v[2]) : kind === 'cmyk' ? cmyk2g(v[0], v[1], v[2], v[3]) : kind === 'lab' ? v[0] / 100 : v[0];

/* ---------- the converter ---------- */
class Greyer {
  constructor(doc, { blacken }) {
    this.doc = doc; this.ctx = doc.context; this.blacken = blacken;
    this.memo = new Map(); // object -> result (true = fully grey)
    this.fnMemo = new Map();
    this.stats = { images: 0, imagesLeft: 0, streams: 0 };
  }
  lookup(o) { return this.ctx.lookup(o); }
  key(ref, obj) { return ref instanceof L.PDFRef ? 'r' + ref.tag : obj; }
  dark(v) { return this.blacken && v < 0.35 ? 0 : v; }

  /** A function turning colour values in this space into grey (0–1), with its component count; null if not possible. */
  grayFn(csObj, depth = 0) {
    const k = this.key(csObj instanceof L.PDFRef ? csObj : null, this.lookup(csObj));
    if (this.fnMemo.has(k)) return this.fnMemo.get(k);
    let r = null;
    const c = classify(this.ctx, csObj);
    if (NCOMP[c.kind]) r = { n: NCOMP[c.kind], f: v => toGray(c.kind, v), kind: c.kind };
    else if (c.kind === 'sep' && depth < 3) {
      const alt = this.grayFn(c.alt, depth + 1), fn = makeFn(this.ctx, c.tint);
      if (alt && fn) r = { n: c.n, f: v => alt.f(fn(v)), kind: 'sep' };
    }
    if (k) this.fnMemo.set(k, r);
    return r;
  }

  /** Replace a stream's data with new bytes, deflated. */
  setStream(ref, dict, bytes) {
    const d = dict.clone(this.ctx);
    d.set(N('Filter'), N('FlateDecode'));
    d.delete(N('DecodeParms')); d.delete(N('Length')); d.delete(N('DL'));
    this.ctx.assign(ref, L.PDFRawStream.of(d, window.pako.deflate(bytes)));
  }
  decoded(stream) {
    if (stream instanceof L.PDFRawStream) return L.decodePDFRawStream(stream).decode();
    return stream.getContents ? stream.getContents() : stream.contents;
  }

  /** Converts an Indexed colour space's palette in place. Returns true if it is grey now. */
  indexed(csObj) {
    const cs = this.lookup(csObj);
    const k = this.key(csObj instanceof L.PDFRef ? csObj : null, cs);
    if (this.memo.has(k)) return this.memo.get(k);
    let ok = false;
    try {
      const base = this.grayFn(cs.get(1)), hival = this.lookup(cs.get(2)).asNumber();
      if (base?.kind === 'gray') ok = true;
      else if (base && base.kind !== 'lab') {
        const n = base.n;
        const look = this.lookup(cs.get(3));
        const bytes = look instanceof L.PDFRawStream || look instanceof L.PDFStream ? this.decoded(look) : look?.asBytes?.();
        if (bytes && bytes.length >= (hival + 1) * n) {
          let hex = '';
          for (let i = 0; i <= hival; i++) hex += Math.round(clamp01(base.f(Array.from(bytes.subarray(i * n, i * n + n), x => x / 255))) * 255).toString(16).padStart(2, '0');
          cs.set(1, N('DeviceGray'));
          cs.set(3, L.PDFHexString.of(hex));
          ok = true;
        }
      }
    } catch (e) { console.warn(e); }
    this.memo.set(k, ok);
    return ok;
  }

  /* --- images --- */
  async image(ref) {
    const k = this.key(ref);
    if (this.memo.has(k)) return this.memo.get(k);
    this.memo.set(k, true);
    let ok = await this.imageWork(ref).catch(e => { console.warn(e); return false; });
    if (!ok) ok = await this.imageByRendering(ref).catch(e => { console.warn(e); return false; });
    this.memo.set(k, ok);
    if (ok) this.stats.images++; else this.stats.imagesLeft++;
    return ok;
  }
  filters(d) {
    const f = d.get(N('Filter'));
    return f instanceof L.PDFArray ? f.asArray().map(x => this.lookup(x).asString()) : f ? [this.lookup(f).asString()] : [];
  }
  async imageWork(ref) {
    const obj = this.lookup(ref), d = obj.dict;
    if (this.lookup(d.get(N('ImageMask')))?.asBoolean?.()) return true; // stencil: painted in the fill colour
    const smask = d.get(N('SMask'));
    if (smask instanceof L.PDFRef) await this.image(smask);
    const csObj = d.get(N('ColorSpace'));
    if (!csObj) return !this.filters(d).includes('/JPXDecode');
    const c = classify(this.ctx, csObj);
    if (c.kind === 'gray') return true;
    if (c.kind === 'indexed') return this.indexed(csObj);
    if (d.has(N('Decode')) || d.get(N('Mask')) instanceof L.PDFArray) return false;
    const gf = this.grayFn(csObj);
    if (!gf || gf.kind === 'lab') return false;
    const w = this.lookup(d.get(N('Width')))?.asNumber?.(), ht = this.lookup(d.get(N('Height')))?.asNumber?.();
    const bpc = this.lookup(d.get(N('BitsPerComponent')))?.asNumber?.() || 8;
    if (!w || !ht || w * ht > 60e6) return false;
    const filters = this.filters(d);
    if (filters.length) {
      if (filters.length === 1 && filters[0] === '/DCTDecode' && gf.kind === 'rgb') {
        const bmp = await createImageBitmap(new Blob([obj.contents], { type: 'image/jpeg' }), { imageOrientation: 'none', colorSpaceConversion: 'none' }).catch(() => null);
        if (!bmp || bmp.width !== w || bmp.height !== ht) { bmp?.close(); return false; }
        const cv = new OffscreenCanvas(w, ht), g = cv.getContext('2d', { willReadFrequently: true });
        g.drawImage(bmp, 0, 0); bmp.close();
        const px = g.getImageData(0, 0, w, ht).data, gray = new Uint8Array(w * ht);
        for (let i = 0, j = 0; i < gray.length; i++, j += 4) gray[i] = Math.round(lum(px[j], px[j + 1], px[j + 2]));
        this.putGray(ref, d, gray, w, ht, true);
        return true;
      }
      if (filters.some(f => !['/FlateDecode', '/Fl', '/LZWDecode', '/LZW', '/ASCII85Decode', '/A85', '/ASCIIHexDecode', '/AHx', '/RunLengthDecode', '/RL'].includes(f))) return false;
    }
    if (bpc !== 8 && bpc !== 16) return false;
    let raw = filters.length ? L.decodePDFRawStream(obj).decode() : obj.contents;
    let parms = d.get(N('DecodeParms'));
    if (parms instanceof L.PDFArray) parms = parms.get(parms.size() - 1);
    raw = unpredict(raw, this.lookup(parms));
    const n = gf.n, bytesPer = n * bpc / 8;
    if (!raw || raw.length < w * ht * bytesPer) return false;
    const gray = new Uint8Array(w * ht), v = new Array(n);
    const cache = gf.kind === 'sep' && n === 1 && bpc === 8 ? new Float32Array(256).map((_, i) => gf.f([i / 255])) : null;
    for (let i = 0; i < gray.length; i++) {
      if (cache) { gray[i] = Math.round(clamp01(cache[raw[i]]) * 255); continue; }
      for (let c = 0; c < n; c++) v[c] = bpc === 8 ? raw[i * n + c] / 255 : ((raw[(i * n + c) * 2] << 8) | raw[(i * n + c) * 2 + 1]) / 65535;
      gray[i] = Math.round(clamp01(gf.f(v)) * 255);
    }
    this.putGray(ref, d, gray, w, ht, false);
    return true;
  }
  putGray(ref, d, gray, w, ht, photo) {
    const nd = d.clone(this.ctx);
    nd.set(N('ColorSpace'), N('DeviceGray')); nd.set(N('BitsPerComponent'), L.PDFNumber.of(8));
    nd.set(N('Width'), L.PDFNumber.of(w)); nd.set(N('Height'), L.PDFNumber.of(ht));
    nd.delete(N('Decode'));
    if (photo) {
      nd.set(N('Filter'), N('DCTDecode')); nd.delete(N('DecodeParms')); nd.delete(N('Length'));
      const before = this.lookup(ref).contents?.length || Infinity;
      let jpg = encodeGrayJpeg(gray, w, ht, 88);
      if (jpg.length > before) jpg = encodeGrayJpeg(gray, w, ht, 78); // stay close to the original's size
      this.ctx.assign(ref, L.PDFRawStream.of(nd, jpg));
    } else this.setStream(ref, nd, gray);
  }
  /** Any image pdf.js can draw (CMYK JPEG, JPEG 2000, Lab, Decode arrays…): render it alone at 1:1, store as grey. */
  async imageByRendering(ref) {
    const obj = this.lookup(ref), d = obj.dict;
    if (d.get(N('Mask')) instanceof L.PDFArray) return false; // colour-key masks depend on the original values
    const w = this.lookup(d.get(N('Width')))?.asNumber?.(), ht = this.lookup(d.get(N('Height')))?.asNumber?.();
    if (!w || !ht || w * ht > 40e6) return false;
    const tmp = await L.PDFDocument.create();
    const copy = L.PDFRawStream.of(d.clone(this.ctx), obj.contents);
    copy.dict.delete(N('SMask')); copy.dict.delete(N('Mask')); copy.dict.delete(N('Interpolate'));
    const imRef = tmp.context.register(L.PDFObjectCopier.for(this.ctx, tmp.context).copy(copy));
    const page = tmp.addPage([w, ht]);
    page.node.setXObject(N('Im0'), imRef);
    page.node.set(N('Contents'), tmp.context.register(L.PDFRawStream.of(tmp.context.obj({}), bytesOf(`q ${w} 0 0 ${ht} 0 0 cm /Im0 Do Q`))));
    const src = await openRender(await tmp.save());
    try {
      const c = await renderPage(src, 1, { scale: 1 });
      if (c.width !== w || c.height !== ht) return false;
      const px = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, ht).data, gray = new Uint8Array(w * ht);
      for (let i = 0, j = 0; i < gray.length; i++, j += 4) gray[i] = Math.round(lum(px[j], px[j + 1], px[j + 2]));
      c.width = c.height = 0;
      const f = this.filters(d);
      this.putGray(ref, d, gray, w, ht, f.includes('/DCTDecode') || f.includes('/JPXDecode'));
      return true;
    } finally { src.destroy(); }
  }

  /* --- shadings (gradients): replace the colour function with a sampled grey one --- */
  shading(ref) {
    const obj = this.lookup(ref);
    const k = this.key(ref, obj);
    if (this.memo.has(k)) return this.memo.get(k);
    let ok = false;
    try {
      const d = obj instanceof L.PDFDict ? obj : obj.dict;
      const csObj = d.get(N('ColorSpace')), c = classify(this.ctx, csObj);
      const type = this.lookup(d.get(N('ShadingType')))?.asNumber?.();
      const gf = this.grayFn(csObj);
      if (c.kind === 'gray') ok = true;
      else if (gf && d.has(N('Function')) && type !== 1) {
        // axial, radial and function-parameterised meshes have one input t
        const fn = makeFn(this.ctx, d.get(N('Function')));
        const dom = (type === 2 || type === 3) ? (this.lookup(d.get(N('Domain')))?.asArray?.().map(x => this.lookup(x).asNumber()) || [0, 1]) : this.meshDomain(d);
        if (fn && dom) {
          const S = 256, samples = new Uint8Array(S);
          for (let i = 0; i < S; i++) samples[i] = Math.round(clamp01(gf.f(fn([dom[0] + (dom[1] - dom[0]) * i / (S - 1)]))) * 255);
          const fd = this.ctx.obj({ FunctionType: 0, Domain: dom, Range: [0, 1], Size: [S], BitsPerSample: 8, Filter: 'FlateDecode' });
          d.set(N('Function'), this.ctx.register(L.PDFRawStream.of(fd, window.pako.deflate(samples))));
          d.set(N('ColorSpace'), N('DeviceGray'));
          this.bg(d, gf);
          ok = true;
        }
      }
    } catch (e) { console.warn(e); }
    this.memo.set(k, ok);
    return ok;
  }
  meshDomain(d) { // types 4–7: Decode holds x/y ranges then the t range
    const dec = this.lookup(d.get(N('Decode')))?.asArray?.().map(x => this.lookup(x).asNumber());
    return dec && dec.length >= 6 ? dec.slice(4, 6) : null;
  }
  bg(d, gf) {
    const bg = this.lookup(d.get(N('Background')));
    if (bg instanceof L.PDFArray) d.set(N('Background'), this.ctx.obj([this.dark(gf.f(bg.asArray().map(x => this.lookup(x).asNumber())))]));
  }

  pattern(ref, res) {
    const obj = this.lookup(ref);
    const k = this.key(ref, obj);
    if (this.memo.has(k)) return this.memo.get(k);
    this.memo.set(k, true);
    let ok = false;
    try {
      const d = obj instanceof L.PDFDict ? obj : obj.dict;
      const pt = this.lookup(d.get(N('PatternType')))?.asNumber?.();
      if (pt === 2) ok = this.shading(d.get(N('Shading')));
      else if (pt === 1) ok = this.form(ref, res); // tiling: its own content stream
    } catch (e) { console.warn(e); }
    this.memo.set(k, ok);
    return ok;
  }

  /** A form XObject (or tiling pattern, glyph, appearance stream): rewrite its content. */
  form(ref, parentRes) {
    if (!(ref instanceof L.PDFRef)) return false;
    const k = this.key(ref);
    if (this.memo.has(k)) return this.memo.get(k);
    this.memo.set(k, true); // guards against forms that draw themselves
    let ok = false;
    try {
      const obj = this.lookup(ref);
      const res = this.lookup(obj.dict.get(N('Resources'))) || parentRes;
      const r = this.content(latin1(this.decoded(obj)), res);
      this.setStream(ref, obj.dict, bytesOf(r.out));
      ok = r.ok;
      this.stats.streams++;
    } catch (e) { console.warn('form', e); }
    this.memo.set(k, ok);
    return ok;
  }

  named(res, cat, name) { return this.lookup(this.lookup(res)?.get?.(N(cat)))?.get?.(N(name)); }

  /** Rewrite one content stream. Returns { out, ok } where ok means nothing coloured was left. */
  content(src, res) {
    const lx = lexer(src);
    let ok = true;
    const out = [];
    let ops = [];
    const emit = (...parts) => out.push(parts.join(' '));
    const init = () => ({ fill: { kind: 'gray' }, stroke: { kind: 'gray' } });
    let st = init();
    const stack = [];
    for (let tok; (tok = lx.next());) {
      if (tok.t !== 'op') { ops.push(tok); continue; }
      const op = tok.v, nums = ops.filter(o => o.t === 'num').map(o => o.v);
      const raws = () => ops.map(o => o.raw);
      const slot = /^[A-Z]/.test(op) && op !== 'BI' ? 'stroke' : 'fill';
      const g = stroke => (slot === 'stroke' ? 'G' : 'g');
      switch (op) {
        case 'q': stack.push(st); st = { fill: { ...st.fill }, stroke: { ...st.stroke } }; emit(op); break;
        case 'Q': st = stack.pop() || init(); emit(op); break;
        case 'g': case 'G':
          st[slot] = { kind: 'gray' };
          emit(nums.length ? fmt(this.dark(nums[0])) : '0', op); break;
        case 'rg': case 'RG':
          if (nums.length < 3) { emit(...raws(), op); break; }
          st[slot] = { kind: 'gray' };
          emit(fmt(this.dark(lum(nums[0], nums[1], nums[2]))), g()); break;
        case 'k': case 'K':
          if (nums.length < 4) { emit(...raws(), op); break; }
          st[slot] = { kind: 'gray' };
          emit(fmt(this.dark(cmyk2g(nums[0], nums[1], nums[2], nums[3]))), g()); break;
        case 'cs': case 'CS': {
          const nm = ops[ops.length - 1]?.v;
          const csObj = this.named(res, 'ColorSpace', nm) || N(nm || 'DeviceGray');
          const c = classify(this.ctx, csObj);
          const gf = c.kind === 'gray' || c.kind === 'indexed' || c.kind === 'pattern' || c.kind === 'none' ? null : this.grayFn(csObj);
          if (gf) { st[slot] = { conv: gf }; emit('/DeviceGray', op); break; }
          if (c.kind === 'pattern' && c.under) {
            const under = classify(this.ctx, c.under), ugf = this.grayFn(c.under);
            if (under.kind !== 'gray' && ugf && this.addPatternGray(res)) { st[slot] = { kind: 'pattern', under: ugf }; emit('/PBPatG', op); break; }
            if (under.kind !== 'gray') ok = false;
          }
          if (c.kind === 'indexed' && !this.indexed(csObj)) ok = false;
          if (c.kind === 'other') ok = false;
          st[slot] = { kind: c.kind };
          emit(...raws(), op);
          break;
        }
        case 'sc': case 'scn': case 'SC': case 'SCN': {
          const cur = st[slot];
          if (cur.conv && nums.length >= cur.conv.n) { emit(fmt(this.dark(cur.conv.f(nums.slice(0, cur.conv.n)))), op); break; }
          if (cur.kind === 'pattern') {
            const nameTok = ops.find(o => o.t === 'name');
            const pat = nameTok && this.named(res, 'Pattern', nameTok.v);
            if (pat && !this.pattern(pat, res)) ok = false;
            if (cur.under && nameTok && nums.length >= cur.under.n) { emit(fmt(this.dark(cur.under.f(nums.slice(0, cur.under.n)))), nameTok.raw, op); break; }
          }
          emit(...raws(), op); break;
        }
        case 'sh': {
          const sh = this.named(res, 'Shading', ops[ops.length - 1]?.v);
          if (sh && !this.shading(sh)) ok = false;
          emit(...raws(), op); break;
        }
        case 'Do': {
          const ref = this.named(res, 'XObject', ops[ops.length - 1]?.v);
          const sub = this.lookup(ref)?.dict?.get(N('Subtype'))?.asString?.();
          if (sub === '/Form') { if (!this.form(ref, res)) ok = false; }
          else if (sub === '/Image') this.pending.push(ref);
          emit(...raws(), op); break;
        }
        case 'gs': {
          const gsd = this.lookup(this.named(res, 'ExtGState', ops[ops.length - 1]?.v));
          const sm = this.lookup(gsd?.get?.(N('SMask')));
          if (sm instanceof L.PDFDict) {
            const gform = sm.get(N('G')); if (gform) this.form(gform, res);
            const bc = this.lookup(sm.get(N('BC')));
            if (bc instanceof L.PDFArray && bc.size() > 1) {
              const v = bc.asArray().map(x => this.lookup(x).asNumber());
              sm.set(N('BC'), this.ctx.obj([toGray(v.length === 4 ? 'cmyk' : 'rgb', v)]));
            }
          }
          emit(...raws(), op); break;
        }
        case 'Tf': {
          const font = this.lookup(this.named(res, 'Font', ops.find(o => o.t === 'name')?.v));
          if (font?.get?.(N('Subtype'))?.asString?.() === '/Type3') {
            const procs = this.lookup(font.get(N('CharProcs')));
            const fres = this.lookup(font.get(N('Resources'))) || res;
            if (procs instanceof L.PDFDict) for (const [, v] of procs.entries()) if (!this.form(v, fres)) ok = false;
          }
          emit(...raws(), op); break;
        }
        case 'BI': {
          const dictToks = [];
          let t;
          while ((t = lx.next()) && !(t.t === 'op' && t.v === 'ID')) dictToks.push(t);
          const pairs = {};
          for (let j = 0; j + 1 < dictToks.length; j += 2) pairs[dictToks[j].v] = dictToks[j + 1];
          const data = lx.inlineData(pairs.L?.v ?? pairs.Length?.v);
          const csTok = pairs.CS || pairs.ColorSpace, mask = pairs.IM || pairs.ImageMask;
          if (csTok && !(mask && mask.raw === 'true')) {
            const nm = csTok.t === 'name' ? csTok.v : null;
            const c = nm ? classify(this.ctx, this.named(res, 'ColorSpace', nm) || N(nm)) : { kind: 'other' };
            if (c.kind !== 'gray' && !(c.kind === 'indexed' && this.indexed(this.named(res, 'ColorSpace', nm)))) ok = false;
          }
          out.push('BI ' + dictToks.map(x => x.raw).join(' ') + ' ID' + data);
          break;
        }
        default: emit(...raws(), op);
      }
      ops = [];
    }
    if (ops.length) emit(...ops.map(o => o.raw));
    return { out: out.join('\n') + '\n', ok };
  }
  addPatternGray(res) {
    const r = this.lookup(res), csd = this.lookup(r?.get?.(N('ColorSpace')));
    if (!(csd instanceof L.PDFDict)) return false;
    if (!csd.has(N('PBPatG'))) csd.set(N('PBPatG'), this.ctx.obj(['Pattern', 'DeviceGray']));
    return true;
  }

  greyArray(dict, key) {
    const c = this.lookup(dict.get(N(key)));
    if (c instanceof L.PDFArray && c.size() >= 3) dict.set(N(key), this.ctx.obj([toGray(c.size() === 4 ? 'cmyk' : 'rgb', c.asArray().map(x => this.lookup(x).asNumber()))]));
  }
  greyDA(dict, res) {
    const da = this.lookup(dict.get(N('DA')));
    if (da instanceof L.PDFString || da instanceof L.PDFHexString) dict.set(N('DA'), L.PDFString.of(this.content(da.decodeText(), res).out.trim().replace(/\n/g, ' ')));
  }

  async page(page) {
    const node = page.node;
    const res = node.Resources();
    const contents = this.lookup(node.get(N('Contents')));
    let ok = true;
    this.pending = [];
    if (contents) {
      const parts = contents instanceof L.PDFArray ? contents.asArray().map(r => this.lookup(r)) : [contents];
      const r = this.content(parts.filter(Boolean).map(p => latin1(this.decoded(p))).join('\n'), res);
      ok = r.ok;
      node.set(N('Contents'), this.ctx.register(L.PDFRawStream.of(this.ctx.obj({ Filter: 'FlateDecode' }), window.pako.deflate(bytesOf('q\n' + r.out + 'Q\n')))));
    }
    const annots = this.lookup(node.get(N('Annots')));
    if (annots instanceof L.PDFArray) for (const a of annots.asArray()) {
      const ad = this.lookup(a);
      if (!(ad instanceof L.PDFDict)) continue;
      this.greyArray(ad, 'C'); this.greyArray(ad, 'IC');
      const mk = this.lookup(ad.get(N('MK')));
      if (mk instanceof L.PDFDict) { this.greyArray(mk, 'BG'); this.greyArray(mk, 'BC'); }
      this.greyDA(ad, res);
      const ap = this.lookup(ad.get(N('AP')));
      if (ap instanceof L.PDFDict) for (const [, v] of ap.entries()) {
        const s = this.lookup(v);
        if (s instanceof L.PDFDict) { for (const [, vv] of s.entries()) this.form(vv, res); }
        else this.form(v, res);
      }
    }
    for (const ref of this.pending.splice(0)) if (!(await this.image(ref))) ok = false;
    node.delete(N('Thumb'));
    return ok;
  }

  /** Full-page grey overlay with the Saturation blend mode, for anything still in colour. */
  overlay(page) {
    const node = page.node;
    let res = this.lookup(node.get(N('Resources')));
    if (!(res instanceof L.PDFDict)) { res = node.Resources() ? node.Resources().clone(this.ctx) : this.ctx.obj({}); node.set(N('Resources'), res); }
    let gsd = this.lookup(res.get(N('ExtGState')));
    if (!(gsd instanceof L.PDFDict)) { gsd = this.ctx.obj({}); res.set(N('ExtGState'), gsd); }
    gsd.set(N('PBGrey'), this.ctx.obj({ Type: 'ExtGState', BM: 'Saturation', ca: 1, CA: 1 }));
    const mb = page.getMediaBox();
    const ref = this.ctx.register(L.PDFRawStream.of(this.ctx.obj({ Filter: 'FlateDecode' }),
      window.pako.deflate(bytesOf(`q /PBGrey gs 0.5 g ${mb.x} ${mb.y} ${mb.width} ${mb.height} re f Q\n`))));
    const c = this.lookup(node.get(N('Contents')));
    if (c instanceof L.PDFArray) c.push(ref);
    else node.set(N('Contents'), this.ctx.obj(c ? [node.get(N('Contents')), ref] : [ref]));
  }
}

function unpredict(data, params) {
  const pred = params?.get?.(N('Predictor'))?.asNumber?.() || 1;
  if (pred === 1) return data;
  if (pred < 10) return null; // TIFF predictor: rare
  const colors = params.get(N('Colors'))?.asNumber?.() || 1, bpc = params.get(N('BitsPerComponent'))?.asNumber?.() || 8;
  const cols = params.get(N('Columns'))?.asNumber?.() || 1;
  const pb = Math.max(1, Math.ceil(colors * bpc / 8)), row = Math.ceil(cols * colors * bpc / 8);
  const out = new Uint8Array(row * Math.floor(data.length / (row + 1)));
  let prev = new Uint8Array(row);
  for (let y = 0, o = 0; o + row + 1 <= data.length; y++, o += row + 1) {
    const ft = data[o], cur = out.subarray(y * row, y * row + row);
    for (let x = 0; x < row; x++) {
      const raw = data[o + 1 + x], a = x >= pb ? cur[x - pb] : 0, b = prev[x], c = x >= pb ? prev[x - pb] : 0;
      let v;
      switch (ft) {
        case 0: v = raw; break;
        case 1: v = raw + a; break;
        case 2: v = raw + b; break;
        case 3: v = raw + ((a + b) >> 1); break;
        case 4: { const p = a + b - c, pa = Math.abs(p - a), pbb = Math.abs(p - b), pc = Math.abs(p - c); v = raw + (pa <= pbb && pa <= pc ? a : pbb <= pc ? b : c); break; }
        default: return null;
      }
      cur[x] = v & 255;
    }
    prev = cur;
  }
  return out;
}

/** Pages (0-based) that still show colour when rendered. */
async function colourPages(bytes, progress) {
  const src = await openRender(bytes);
  const out = [];
  try {
    for (let i = 1; i <= src.numPages; i++) {
      progress?.(i, src.numPages);
      const page = await src.getPage(i);
      const vp = page.getViewport({ scale: 1 });
      const c = await renderPage(src, i, { scale: Math.min(1.25, 1000 / Math.max(vp.width, vp.height)) });
      const px = c.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, c.width, c.height).data;
      let n = 0;
      for (let j = 0; j < px.length; j += 4) if (Math.max(px[j], px[j + 1], px[j + 2]) - Math.min(px[j], px[j + 1], px[j + 2]) > 14) n++;
      if (n > 2) out.push(i - 1);
      c.width = c.height = 0;
    }
  } finally { src.destroy(); }
  return out;
}

export async function greyscalePdf(file, { blacken = false, progress, overlay = true } = {}) {
  await loadScript('image/pako.min.js', 'pako');
  const doc = await openPdf(file);
  if (!doc) return null;
  const gr = new Greyer(doc, { blacken });
  const pages = doc.getPages();
  for (const [i, p] of pages.entries()) {
    progress?.(`Converting page ${i + 1} of ${pages.length}`, i / pages.length * 0.6);
    await gr.page(p); // whatever is left in colour is found by looking at the rendered pages below
  }
  const af = doc.catalog.lookup(N('AcroForm'));
  if (af instanceof L.PDFDict) gr.greyDA(af, af.lookup(N('DR')));
  collectGarbage(doc);
  const save = () => doc.save({ useObjectStreams: !doc.__decrypted });
  let bytes = await save();
  const left = await colourPages(bytes, (i, n) => progress?.(`Checking page ${i} of ${n}`, 0.6 + 0.35 * i / n));
  if (left.length && overlay) {
    for (const i of left) gr.overlay(pages[i]);
    bytes = await save();
  }
  return { blob: new Blob([bytes], { type: 'application/pdf' }), overlaid: left.length, pages: pages.length, stats: gr.stats };
}

const grayscalePdf = {
  id: 'grayscale-pdf', cat: 'optimize', name: 'Black-and-white PDF', blurb: 'Turn a colour PDF grey to save ink and shrink files.',
  iconSvg: '<rect x="4" y="3" width="16" height="18" rx="2"/><path d="M12 3v18"/><path d="M14.5 8h3M14.5 12h3M14.5 16h3"/><circle cx="8" cy="12" r="2.2"/>',
  accept: PDF, multiple: true, pickLabel: 'Choose PDF files', keywords: 'greyscale grayscale black white monochrome grey gray ink print colour color remove',
  async setup(ctx) {
    let blacken = false;
    ctx.main.append(h('ul', { class: 'file-list plain' }, ctx.files.map(f => h('li', { class: 'file-row' }, h('span', { class: 'file-name' }, h('b', {}, f.name), h('small', {}, fmtSize(f.size)))))));
    ctx.side.append(
      checkbox('Make dark text and lines pure black (crisper printing)', blacken, v => (blacken = v)),
      h('p', { class: 'muted' }, 'Text stays sharp and selectable. Photos, drawings and colours are turned into shades of grey, so printers only need black ink.'));
    ctx.setReady(true);
    ctx.action(async () => {
      const res = [];
      let before = 0, after = 0, overlaid = 0;
      for (const [i, f] of ctx.files.entries()) {
        const tag = ctx.files.length > 1 ? `${f.name}: ` : '';
        const r = await greyscalePdf(f, { blacken, progress: (t, fr) => ctx.progress(tag + t, (i + fr) / ctx.files.length) });
        if (!r || !ctx.alive()) return null;
        before += f.size; after += r.blob.size; overlaid += r.overlaid;
        res.push({ name: baseName(f.name) + '-bw.pdf', blob: r.blob });
      }
      const pct = Math.round((1 - after / before) * 100);
      return {
        files: res, zipName: 'black-and-white',
        stat: pct > 0 ? `${pct}% smaller` : pct < 0 ? `${-pct}% larger` : 'about the same size',
        note: overlaid ? `A few parts couldn't be converted directly, so ${overlaid === 1 ? 'one page has' : `${overlaid} pages have`} a grey filter on top. ${overlaid === 1 ? 'It shows' : 'They show'} grey in every viewer, though a printer may still treat those parts as colour.` : null,
      };
    }, 'Make black and white');
  },
};

export const tools = [grayscalePdf];
