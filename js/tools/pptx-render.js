// Draws PowerPoint (.pptx) slides on a canvas, in the browser.
// Covers what most decks use: backgrounds, pictures (with cropping), preset and freeform shapes, lines and
// arrows, text boxes and placeholders with master/layout inheritance, theme colours and fonts, bullets and
// numbering, tables, groups, SmartArt (from its saved drawing) and fallback pictures. Charts are not drawn.

const EMU_PT = 12700;
const pt = v => (+v || 0) / EMU_PT;
const kid = (el, name) => { if (el) for (const c of el.children) if (c.localName === name) return c; return null; };
const kids = (el, name) => (el ? [...el.children].filter(c => !name || c.localName === name) : []);
const at = (el, ...names) => names.reduce((e, n) => kid(e, n), el);
const attr = (el, n) => (el ? el.getAttribute(n) : null);
const rid = (el, n = 'embed') => el && (el.getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', n) || el.getAttribute('r:' + n));
const onoff = v => v === '1' || v === 'true' || v === 'on';

/* ---------------- package ---------------- */
function resolvePath(dir, target) {
  if (target.startsWith('/')) return target.slice(1);
  const parts = (dir ? dir.split('/') : []);
  for (const p of target.split('/')) { if (p === '..') parts.pop(); else if (p && p !== '.') parts.push(p); }
  return parts.join('/');
}
const MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', svg: 'image/svg+xml', webp: 'image/webp', tif: 'image/tiff', tiff: 'image/tiff' };

export async function openPptx(file) {
  const zip = await window.JSZip.loadAsync(file).catch(() => { throw new Error('This file is not a valid .pptx presentation.'); });
  const xmlCache = new Map(), imgCache = new Map();
  const xml = p => {
    if (!xmlCache.has(p)) xmlCache.set(p, (async () => {
      const f = zip.file(p);
      if (!f) return null;
      const d = new DOMParser().parseFromString(await f.async('string'), 'application/xml');
      return d.getElementsByTagName('parsererror').length ? null : d.documentElement;
    })());
    return xmlCache.get(p);
  };
  const rels = async p => {
    const i = p.lastIndexOf('/'), dir = p.slice(0, i);
    const x = await xml(`${dir ? dir + '/' : ''}_rels/${p.slice(i + 1)}.rels`);
    const m = {};
    for (const r of kids(x)) m[r.getAttribute('Id')] = { type: (r.getAttribute('Type') || '').split('/').pop(), target: r.getAttribute('TargetMode') === 'External' ? null : resolvePath(dir, r.getAttribute('Target') || '') };
    return m;
  };
  const image = p => {
    if (!p) return Promise.resolve(null);
    if (!imgCache.has(p)) imgCache.set(p, (async () => {
      const f = zip.file(p);
      const type = MIME[p.split('.').pop().toLowerCase()];
      if (!f || !type) return null;
      const blob = new Blob([await f.async('arraybuffer')], { type });
      if (type === 'image/svg+xml') {
        const url = URL.createObjectURL(blob);
        try { const im = new Image(); im.src = url; await im.decode(); return im; } catch { return null; } finally { setTimeout(() => URL.revokeObjectURL(url), 1000); }
      }
      return createImageBitmap(blob).catch(() => null);
    })());
    return imgCache.get(p);
  };
  const rootRels = await rels('');
  const presPath = Object.values(rootRels).find(r => r.type === 'officeDocument')?.target || 'ppt/presentation.xml';
  const pres = await xml(presPath);
  if (!pres) throw new Error('This file is not a valid .pptx presentation.');
  const presRels = await rels(presPath);
  const sz = kid(pres, 'sldSz');
  const W = pt(attr(sz, 'cx') || 9144000), H = pt(attr(sz, 'cy') || 6858000);
  const slides = kids(kid(pres, 'sldIdLst'), 'sldId').map(s => presRels[rid(s, 'id')]?.target).filter(Boolean);
  const tblStylesPath = Object.values(presRels).find(r => r.type === 'tableStyles')?.target;
  const pkg = { zip, xml, rels, image, W, H, slides, defaultTextStyle: kid(pres, 'defaultTextStyle'), tableStyles: tblStylesPath ? await xml(tblStylesPath) : null, themes: new Map() };
  return pkg;
}

/* ---------------- theme & colours ---------------- */
async function loadTheme(pkg, path) {
  if (pkg.themes.has(path)) return pkg.themes.get(path);
  const t = await pkg.xml(path);
  const el = at(t, 'themeElements');
  const scheme = {};
  for (const c of kids(at(el, 'clrScheme'))) {
    const v = c.firstElementChild;
    scheme[c.localName] = v?.localName === 'sysClr' ? attr(v, 'lastClr') || (attr(v, 'val') === 'window' ? 'FFFFFF' : '000000') : attr(v, 'val') || '000000';
  }
  const fs = at(el, 'fontScheme');
  const theme = {
    scheme,
    major: attr(at(fs, 'majorFont', 'latin'), 'typeface') || 'Calibri Light',
    minor: attr(at(fs, 'minorFont', 'latin'), 'typeface') || 'Calibri',
    fills: kids(at(el, 'fmtScheme', 'fillStyleLst')),
    lines: kids(at(el, 'fmtScheme', 'lnStyleLst')),
    bgFills: kids(at(el, 'fmtScheme', 'bgFillStyleLst')),
  };
  pkg.themes.set(path, theme);
  return theme;
}
const PRESET = { black: '000000', white: 'FFFFFF', red: 'FF0000', green: '008000', blue: '0000FF', yellow: 'FFFF00', gray: '808080', grey: '808080', darkGray: 'A9A9A9', lightGray: 'D3D3D3', orange: 'FFA500', purple: '800080', navy: '000080', cyan: '00FFFF', magenta: 'FF00FF', ltGray: 'C0C0C0', dkGray: '808080', silver: 'C0C0C0', maroon: '800000', teal: '008080', olive: '808000' };
function rgbToHsl(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn, s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  const hh = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [hh / 6, s, l];
}
function hslToRgb(hh, s, l) {
  if (!s) return [l, l, l];
  const f = (p, q, t) => { t = (t + 1) % 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < 0.5 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
  return [f(p, q, hh + 1 / 3), f(p, q, hh), f(p, q, hh - 1 / 3)];
}
const toLin = c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toSrgb = c => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055);
const clamp = v => Math.max(0, Math.min(1, v));

/** A colour element (srgbClr, schemeClr, …) → { r, g, b, a } in 0–1. */
function colorOf(el, cx) {
  if (!el) return null;
  let hex = null;
  switch (el.localName) {
    case 'srgbClr': hex = attr(el, 'val'); break;
    case 'sysClr': hex = attr(el, 'lastClr') || (attr(el, 'val') === 'window' ? 'FFFFFF' : '000000'); break;
    case 'prstClr': hex = PRESET[attr(el, 'val')] || '000000'; break;
    case 'schemeClr': {
      let v = attr(el, 'val');
      if (v === 'phClr') { if (cx.ph) return applyMods(cx.ph, el); v = 'tx1'; }
      const mapped = cx.clrMap?.[v] || ({ bg1: 'lt1', tx1: 'dk1', bg2: 'lt2', tx2: 'dk2' })[v] || v;
      hex = cx.theme.scheme[mapped] || '000000';
      break;
    }
    case 'scrgbClr': return applyMods({ r: toSrgb(+attr(el, 'r') / 100000), g: toSrgb(+attr(el, 'g') / 100000), b: toSrgb(+attr(el, 'b') / 100000), a: 1 }, el);
    case 'hslClr': { const [r, g, b] = hslToRgb(+attr(el, 'hue') / 21600000, +attr(el, 'sat') / 100000, +attr(el, 'lum') / 100000); return applyMods({ r, g, b, a: 1 }, el); }
    default: return null;
  }
  const n = parseInt(hex || '000000', 16);
  return applyMods({ r: (n >> 16 & 255) / 255, g: (n >> 8 & 255) / 255, b: (n & 255) / 255, a: 1 }, el);
}
function applyMods(c, el) {
  let { r, g, b, a } = c;
  for (const m of el.children) {
    const v = +attr(m, 'val') / 100000;
    switch (m.localName) {
      case 'alpha': a = v; break;
      case 'alphaMod': a *= v; break;
      case 'alphaOff': a = clamp(a + v); break;
      case 'lumMod': case 'lumOff': case 'satMod': case 'satOff': case 'hueMod': case 'hueOff': {
        let [hh, s, l] = rgbToHsl(r, g, b);
        if (m.localName === 'lumMod') l *= v; else if (m.localName === 'lumOff') l += v;
        else if (m.localName === 'satMod') s *= v; else if (m.localName === 'satOff') s += v;
        else if (m.localName === 'hueMod') hh *= v; else hh += +attr(m, 'val') / 21600000;
        [r, g, b] = hslToRgb(((hh % 1) + 1) % 1, clamp(s), clamp(l));
        break;
      }
      case 'tint': [r, g, b] = [r, g, b].map(x => toSrgb(1 - (1 - toLin(x)) * v)); break;
      case 'shade': [r, g, b] = [r, g, b].map(x => toSrgb(toLin(x) * v)); break;
      case 'inv': [r, g, b] = [1 - r, 1 - g, 1 - b]; break;
      case 'gray': r = g = b = 0.3 * r + 0.59 * g + 0.11 * b; break;
      case 'comp': [r, g, b] = [1 - r, 1 - g, 1 - b]; break;
      default: break;
    }
  }
  return { r: clamp(r), g: clamp(g), b: clamp(b), a: clamp(a) };
}
const css = c => (c ? `rgba(${Math.round(c.r * 255)},${Math.round(c.g * 255)},${Math.round(c.b * 255)},${+c.a.toFixed(3)})` : 'transparent');
const colorChild = el => kids(el).find(c => /Clr$/.test(c.localName));

/* ---------------- fills and lines ---------------- */
function fillOf(el, cx) { // el: a fill element (solidFill, gradFill, …)
  if (!el) return undefined;
  switch (el.localName) {
    case 'noFill': return null;
    case 'solidFill': return { type: 'solid', color: colorOf(colorChild(el), cx) };
    case 'gradFill': {
      const stops = kids(kid(el, 'gsLst'), 'gs').map(s => ({ pos: +attr(s, 'pos') / 100000, color: colorOf(colorChild(s), cx) })).sort((a, b) => a.pos - b.pos);
      const lin = kid(el, 'lin'), path = kid(el, 'path');
      const ftr = kid(path, 'fillToRect');
      return { type: 'grad', stops, ang: lin ? +attr(lin, 'ang') / 60000 : 90, radial: !!path && !lin, center: ftr ? [(+attr(ftr, 'l') || 0) / 100000, (+attr(ftr, 't') || 0) / 100000, (+attr(ftr, 'r') || 0) / 100000, (+attr(ftr, 'b') || 0) / 100000] : [0.5, 0.5, 0.5, 0.5] };
    }
    case 'blipFill': return { type: 'blip', blip: kid(el, 'blip'), src: kid(el, 'srcRect'), tile: !!kid(el, 'tile'), rels: cx.rels };
    case 'pattFill': { // drawn as the two colours mixed
      const fg = colorOf(colorChild(kid(el, 'fgClr')), cx) || { r: 0, g: 0, b: 0, a: 1 }, bg = colorOf(colorChild(kid(el, 'bgClr')), cx) || { r: 1, g: 1, b: 1, a: 1 };
      const k = /^(pct(5|10|20|25)|lt|dash|dot)/.test(attr(el, 'prst') || '') ? 0.25 : 0.5;
      return { type: 'solid', color: { r: bg.r + (fg.r - bg.r) * k, g: bg.g + (fg.g - bg.g) * k, b: bg.b + (fg.b - bg.b) * k, a: 1 } };
    }
    case 'grpFill': return cx.groupFill ?? null;
    default: return undefined;
  }
}
const FILL_NAMES = ['noFill', 'solidFill', 'gradFill', 'blipFill', 'pattFill', 'grpFill'];
const fillEl = spPr => kids(spPr).find(c => FILL_NAMES.includes(c.localName));
function styleFill(styleEl, cx) {
  const ref = kid(styleEl, 'fillRef');
  const idx = +attr(ref, 'idx') || 0;
  if (!idx) return undefined;
  const list = idx >= 1000 ? cx.theme.bgFills : cx.theme.fills;
  const f = list[(idx >= 1000 ? idx - 1001 : idx - 1)];
  return fillOf(f, { ...cx, ph: colorOf(colorChild(ref), cx) });
}
function lineOf(ln, styleEl, cx) {
  let base = null;
  const ref = kid(styleEl, 'lnRef'), idx = +attr(ref, 'idx') || 0;
  const phc = ref ? colorOf(colorChild(ref), cx) : null;
  if (idx) base = cx.theme.lines[idx - 1];
  if (!ln && !base) return null;
  const pick = n => kid(ln, n) ?? kid(base, n);
  const fillE = kids(ln).find(c => FILL_NAMES.includes(c.localName)) ?? kids(base).find(c => FILL_NAMES.includes(c.localName));
  const fill = fillOf(fillE, { ...cx, ph: phc });
  if (!fill) return null;
  const color = fill.type === 'solid' ? fill.color : fill.type === 'grad' ? fill.stops[0]?.color : { r: 0, g: 0, b: 0, a: 1 };
  const w = attr(ln, 'w') ?? attr(base, 'w') ?? 9525;
  const dash = attr(pick('prstDash'), 'val') || 'solid';
  const end = e => (e && attr(e, 'type') && attr(e, 'type') !== 'none' ? { type: attr(e, 'type'), w: attr(e, 'w') || 'med', len: attr(e, 'len') || 'med' } : null);
  return { color, w: Math.max(0.25, pt(w)), dash, cap: attr(ln, 'cap') || attr(base, 'cap') || 'flat', join: kid(ln, 'round') ? 'round' : kid(ln, 'bevel') ? 'bevel' : 'miter', head: end(kid(ln, 'headEnd')), tail: end(kid(ln, 'tailEnd')) };
}

async function paintFill(g, fill, path, w, h, pkg) {
  if (!fill) return;
  if (fill.type === 'solid') { if (fill.color) { g.fillStyle = css(fill.color); g.fill(path, 'evenodd'); } return; }
  if (fill.type === 'grad') {
    if (!fill.stops.length) return;
    let grad;
    if (fill.radial) {
      const [l, t, r, b] = fill.center;
      const cxp = w * (l + (1 - l - r) / 2), cyp = h * (t + (1 - t - b) / 2);
      const rad = Math.max(Math.hypot(cxp, cyp), Math.hypot(w - cxp, cyp), Math.hypot(cxp, h - cyp), Math.hypot(w - cxp, h - cyp));
      grad = g.createRadialGradient(cxp, cyp, 0, cxp, cyp, rad || 1);
    } else {
      const a = fill.ang * Math.PI / 180, dx = Math.cos(a), dy = Math.sin(a);
      const half = (Math.abs(w * dx) + Math.abs(h * dy)) / 2;
      grad = g.createLinearGradient(w / 2 - dx * half, h / 2 - dy * half, w / 2 + dx * half, h / 2 + dy * half);
    }
    for (const s of fill.stops) grad.addColorStop(clamp(s.pos), css(s.color));
    g.fillStyle = grad; g.fill(path, 'evenodd');
    return;
  }
  if (fill.type === 'blip') {
    const img = await pkg.image(fill.rels[rid(fill.blip)]?.target);
    if (!img) return;
    g.save(); g.clip(path, 'evenodd');
    const alpha = kid(fill.blip, 'alphaModFix');
    if (alpha) g.globalAlpha *= +attr(alpha, 'amt') / 100000;
    if (fill.tile) { const pat = g.createPattern(img, 'repeat'); if (pat) { g.fillStyle = pat; g.fill(path); } }
    else drawCropped(g, img, fill.src, 0, 0, w, h);
    g.restore();
  }
}
function drawCropped(g, img, src, x, y, w, h) {
  const iw = img.width || img.naturalWidth, ih = img.height || img.naturalHeight;
  const l = (+attr(src, 'l') || 0) / 100000, t = (+attr(src, 't') || 0) / 100000, r = (+attr(src, 'r') || 0) / 100000, b = (+attr(src, 'b') || 0) / 100000;
  const sw = iw * (1 - l - r), sh = ih * (1 - t - b);
  if (sw <= 0 || sh <= 0) return;
  // negative crop values mean the picture is smaller than its frame: work out the drawn rectangle
  const sx = iw * l, sy = ih * t;
  const cx0 = Math.max(0, sx), cy0 = Math.max(0, sy), cx1 = Math.min(iw, sx + sw), cy1 = Math.min(ih, sy + sh);
  if (cx1 <= cx0 || cy1 <= cy0) return;
  const kx = w / sw, ky = h / sh;
  g.drawImage(img, cx0, cy0, cx1 - cx0, cy1 - cy0, x + (cx0 - sx) * kx, y + (cy0 - sy) * ky, (cx1 - cx0) * kx, (cy1 - cy0) * ky);
}
function strokeLine(g, line, path, pts) {
  if (!line) return;
  g.save();
  g.strokeStyle = css(line.color); g.lineWidth = line.w;
  g.lineCap = line.cap === 'rnd' ? 'round' : line.cap === 'sq' ? 'square' : 'butt';
  g.lineJoin = line.join;
  const DASH = { dash: [4, 3], sysDash: [3, 1], dot: [1, 1], sysDot: [1, 1], lgDash: [8, 3], dashDot: [4, 3, 1, 3], lgDashDot: [8, 3, 1, 3], lgDashDotDot: [8, 3, 1, 3, 1, 3], sysDashDot: [3, 1, 1, 1], sysDashDotDot: [3, 1, 1, 1, 1, 1] };
  if (DASH[line.dash]) g.setLineDash(DASH[line.dash].map(v => v * line.w));
  g.stroke(path);
  g.restore();
  if (pts && pts.length >= 2) {
    if (line.head) arrow(g, line, line.head, pts[1], pts[0]);
    if (line.tail) arrow(g, line, line.tail, pts[pts.length - 2], pts[pts.length - 1]);
  }
}
function arrow(g, line, end, from, to) {
  const k = { sm: 2, med: 3, lg: 5 };
  const lw = Math.max(line.w, 0.75), len = k[end.len] * lw, wid = k[end.w] * lw;
  const a = Math.atan2(to[1] - from[1], to[0] - from[0]);
  g.save(); g.translate(to[0], to[1]); g.rotate(a);
  g.fillStyle = g.strokeStyle = css(line.color); g.lineWidth = lw;
  const p = new Path2D();
  if (end.type === 'oval') p.ellipse(0, 0, len / 2, wid / 2, 0, 0, Math.PI * 2);
  else if (end.type === 'diamond') { p.moveTo(len / 2, 0); p.lineTo(0, wid / 2); p.lineTo(-len / 2, 0); p.lineTo(0, -wid / 2); p.closePath(); }
  else if (end.type === 'arrow') { p.moveTo(-len, -wid / 2); p.lineTo(0, 0); p.lineTo(-len, wid / 2); g.stroke(p); g.restore(); return; }
  else if (end.type === 'stealth') { p.moveTo(0, 0); p.lineTo(-len, -wid / 2); p.lineTo(-len * 0.6, 0); p.lineTo(-len, wid / 2); p.closePath(); }
  else { p.moveTo(0, 0); p.lineTo(-len, -wid / 2); p.lineTo(-len, wid / 2); p.closePath(); }
  g.fill(p); g.restore();
}

/* ---------------- geometry ---------------- */
function adjOf(geom) {
  const m = {};
  for (const gd of kids(kid(geom, 'avLst'), 'gd')) { const f = (attr(gd, 'fmla') || '').match(/^val\s+(-?[\d.]+)/); if (f) m[attr(gd, 'name')] = +f[1]; }
  return m;
}
/** Path for a preset shape in a w×h box. Returns { path, open, pts } — open shapes are stroked only; pts are the end points for arrows. */
function presetPath(name, w, h, adj) {
  const p = new Path2D(), ss = Math.min(w, h);
  const A = (k, d) => (adj[k] ?? d) / 100000;
  const poly = (...xy) => { p.moveTo(xy[0], xy[1]); for (let i = 2; i < xy.length; i += 2) p.lineTo(xy[i], xy[i + 1]); p.closePath(); };
  const rrect = (x, y, ww, hh, r) => { r = Math.max(0, Math.min(r, ww / 2, hh / 2)); p.moveTo(x + r, y); p.arcTo(x + ww, y, x + ww, y + hh, r); p.arcTo(x + ww, y + hh, x, y + hh, r); p.arcTo(x, y + hh, x, y, r); p.arcTo(x, y, x + ww, y, r); p.closePath(); };
  switch (name) {
    case 'line': case 'straightConnector1': p.moveTo(0, 0); p.lineTo(w, h); return { path: p, open: true, pts: [[0, 0], [w, h]] };
    case 'bentConnector2': p.moveTo(0, 0); p.lineTo(w, 0); p.lineTo(w, h); return { path: p, open: true, pts: [[0, 0], [w, 0], [w, h]] };
    case 'bentConnector3': case 'bentConnector4': case 'bentConnector5': { const x = w * A('adj1', 50000); p.moveTo(0, 0); p.lineTo(x, 0); p.lineTo(x, h); p.lineTo(w, h); return { path: p, open: true, pts: [[0, 0], [x, 0], [x, h], [w, h]] }; }
    case 'curvedConnector2': case 'curvedConnector3': case 'curvedConnector4': case 'curvedConnector5': { const x = w * A('adj1', 50000); p.moveTo(0, 0); p.bezierCurveTo(x, 0, x, h, w, h); return { path: p, open: true, pts: [[0, 0], [x, 0], [x, h], [w, h]] }; }
    case 'arc': {
      const a1 = (adj.adj1 ?? 16200000) / 60000 * Math.PI / 180, a2 = (adj.adj2 ?? 0) / 60000 * Math.PI / 180;
      let sw = a2 - a1; if (sw <= 0) sw += Math.PI * 2;
      p.ellipse(w / 2, h / 2, w / 2, h / 2, 0, a1, a1 + sw); return { path: p, open: true };
    }
    case 'roundRect': case 'flowChartAlternateProcess': rrect(0, 0, w, h, ss * A('adj', 16667)); break;
    case 'flowChartTerminator': rrect(0, 0, w, h, Math.min(w, h) / 2); break;
    case 'ellipse': case 'flowChartConnector': case 'cloud': case 'flowChartOr': case 'flowChartSummingJunction': p.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2); break;
    case 'triangle': { const x = w * A('adj', 50000); poly(x, 0, w, h, 0, h); break; }
    case 'flowChartExtract': poly(w / 2, 0, w, h, 0, h); break;
    case 'flowChartMerge': poly(0, 0, w, 0, w / 2, h); break;
    case 'rtTriangle': poly(0, 0, w, h, 0, h); break;
    case 'diamond': case 'flowChartDecision': poly(w / 2, 0, w, h / 2, w / 2, h, 0, h / 2); break;
    case 'parallelogram': case 'flowChartInputOutput': { const o = name === 'parallelogram' ? ss * A('adj', 25000) : w / 5; poly(o, 0, w, 0, w - o, h, 0, h); break; }
    case 'trapezoid': { const o = ss * A('adj', 25000); poly(o, 0, w - o, 0, w, h, 0, h); break; }
    case 'flowChartManualOperation': poly(0, 0, w, 0, w * 0.8, h, w * 0.2, h); break;
    case 'pentagon': poly(w / 2, 0, w, h * 0.38, w * 0.81, h, w * 0.19, h, 0, h * 0.38); break;
    case 'homePlate': { const o = ss * A('adj', 50000); poly(0, 0, w - o, 0, w, h / 2, w - o, h, 0, h); break; }
    case 'chevron': { const o = ss * A('adj', 50000); poly(0, 0, w - o, 0, w, h / 2, w - o, h, 0, h, o, h / 2); break; }
    case 'hexagon': { const o = ss * A('adj', 25000); poly(o, 0, w - o, 0, w, h / 2, w - o, h, o, h, 0, h / 2); break; }
    case 'flowChartPreparation': { const o = w / 5; poly(o, 0, w - o, 0, w, h / 2, w - o, h, o, h, 0, h / 2); break; }
    case 'octagon': { const o = ss * A('adj', 29289); poly(o, 0, w - o, 0, w, o, w, h - o, w - o, h, o, h, 0, h - o, 0, o); break; }
    case 'snip1Rect': { const o = ss * A('adj', 16667); poly(0, 0, w - o, 0, w, o, w, h, 0, h); break; }
    case 'snip2SameRect': { const o = ss * A('adj1', 16667); poly(o, 0, w - o, 0, w, o, w, h, 0, h, 0, o); break; }
    case 'round1Rect': { const r = ss * A('adj', 16667); p.moveTo(0, 0); p.lineTo(w - r, 0); p.arcTo(w, 0, w, r, r); p.lineTo(w, h); p.lineTo(0, h); p.closePath(); break; }
    case 'round2SameRect': { const r = ss * A('adj1', 16667), r2 = ss * A('adj2', 0); p.moveTo(r, 0); p.lineTo(w - r, 0); p.arcTo(w, 0, w, r, r); p.lineTo(w, h - r2); if (r2) p.arcTo(w, h, w - r2, h, r2); else p.lineTo(w, h); p.lineTo(r2, h); if (r2) p.arcTo(0, h, 0, h - r2, r2); else p.lineTo(0, h); p.lineTo(0, r); p.arcTo(0, 0, r, 0, r); p.closePath(); break; }
    case 'plus': case 'flowChartPredefinedProcess': {
      if (name === 'plus') { const o = ss * A('adj', 25000); poly(o, 0, w - o, 0, w - o, o, w, o, w, h - o, w - o, h - o, w - o, h, o, h, o, h - o, 0, h - o, 0, o, o, o); break; }
      p.rect(0, 0, w, h); p.moveTo(w / 8, 0); p.lineTo(w / 8, h); p.moveTo(w * 7 / 8, 0); p.lineTo(w * 7 / 8, h); break;
    }
    case 'rightArrow': case 'leftArrow': case 'upArrow': case 'downArrow': case 'leftRightArrow': case 'notchedRightArrow': {
      const vert = name === 'upArrow' || name === 'downArrow';
      const L = vert ? h : w, T = vert ? w : h;
      const sh = T * A('adj1', 50000), hl = Math.min(L, ss * A('adj2', 50000));
      const y0 = (T - sh) / 2, y1 = (T + sh) / 2;
      let pts;
      if (name === 'leftRightArrow') pts = [0, T / 2, hl, 0, hl, y0, L - hl, y0, L - hl, 0, L, T / 2, L - hl, T, L - hl, y1, hl, y1, hl, T];
      else pts = [0, y0, L - hl, y0, L - hl, 0, L, T / 2, L - hl, T, L - hl, y1, 0, y1];
      if (name === 'notchedRightArrow') pts.push(hl * 0.5, T / 2);
      const map = [];
      for (let i = 0; i < pts.length; i += 2) {
        let x = pts[i], y = pts[i + 1];
        if (name === 'leftArrow') x = L - x;
        if (vert) [x, y] = [y, name === 'upArrow' ? L - x : x];
        map.push(x, y);
      }
      poly(...map); break;
    }
    case 'star4': case 'star5': case 'star6': case 'star7': case 'star8': case 'star10': case 'star12': case 'star16': case 'star24': case 'star32': {
      const n = +name.slice(4), inner = { 4: 0.38, 5: 0.38, 6: 0.5, 7: 0.55, 8: 0.6, 10: 0.7, 12: 0.75 }[n] || 0.8;
      for (let i = 0; i < n * 2; i++) {
        const a = -Math.PI / 2 + i * Math.PI / n, r = i % 2 ? inner : 1;
        const x = w / 2 + Math.cos(a) * w / 2 * r, y = h / 2 + Math.sin(a) * h / 2 * r;
        i ? p.lineTo(x, y) : p.moveTo(x, y);
      }
      p.closePath(); break;
    }
    case 'donut': { const t = ss * A('adj', 25000); p.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2); p.moveTo(w - t, h / 2); p.ellipse(w / 2, h / 2, w / 2 - t, h / 2 - t, 0, 0, Math.PI * 2, true); break; }
    case 'frame': { const t = ss * A('adj1', 12500); p.rect(0, 0, w, h); p.moveTo(t, t); p.lineTo(t, h - t); p.lineTo(w - t, h - t); p.lineTo(w - t, t); p.closePath(); break; }
    case 'pie': case 'blockArc': {
      const a1 = (adj.adj1 ?? 0) / 60000 * Math.PI / 180, a2 = (adj.adj2 ?? 16200000) / 60000 * Math.PI / 180;
      let sw = a2 - a1; if (sw <= 0) sw += Math.PI * 2;
      p.moveTo(w / 2, h / 2); p.ellipse(w / 2, h / 2, w / 2, h / 2, 0, a1, a1 + sw); p.closePath(); break;
    }
    case 'heart': p.moveTo(w / 2, h * 0.25); p.bezierCurveTo(w * 0.5, 0, 0, 0, 0, h * 0.3); p.bezierCurveTo(0, h * 0.6, w * 0.4, h * 0.8, w / 2, h); p.bezierCurveTo(w * 0.6, h * 0.8, w, h * 0.6, w, h * 0.3); p.bezierCurveTo(w, 0, w * 0.5, 0, w / 2, h * 0.25); p.closePath(); break;
    case 'can': case 'flowChartMagneticDisk': { const e = Math.min(h / 2, ss * A('adj', 25000)) / 2; p.moveTo(0, e); p.ellipse(w / 2, e, w / 2, e, 0, Math.PI, 0); p.lineTo(w, h - e); p.ellipse(w / 2, h - e, w / 2, e, 0, 0, Math.PI); p.closePath(); p.moveTo(w, e); p.ellipse(w / 2, e, w / 2, e, 0, 0, Math.PI); break; }
    case 'flowChartDocument': p.moveTo(0, 0); p.lineTo(w, 0); p.lineTo(w, h * 0.83); p.bezierCurveTo(w * 0.7, h * 0.7, w * 0.3, h * 1.05, 0, h * 0.9); p.closePath(); break;
    case 'wedgeRectCallout': case 'wedgeRoundRectCallout': case 'wedgeEllipseCallout': case 'cloudCallout': {
      const tx = w / 2 + w * A('adj1', -20833), ty = h / 2 + h * A('adj2', 62500);
      if (name === 'wedgeRectCallout') p.rect(0, 0, w, h); else if (name === 'wedgeRoundRectCallout') rrect(0, 0, w, h, ss * 0.1667); else p.ellipse(w / 2, h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      const bx = Math.max(w * 0.1, Math.min(w * 0.9, tx)), by = Math.max(h * 0.1, Math.min(h * 0.9, ty));
      const ang = Math.atan2(ty - h / 2, tx - w / 2), dx = -Math.sin(ang) * ss * 0.1, dy = Math.cos(ang) * ss * 0.1;
      p.moveTo((w / 2 + bx) / 2 + dx, (h / 2 + by) / 2 + dy); p.lineTo(tx, ty); p.lineTo((w / 2 + bx) / 2 - dx, (h / 2 + by) / 2 - dy); p.closePath();
      break;
    }
    case 'leftBracket': p.moveTo(w, 0); p.quadraticCurveTo(0, 0, 0, h * 0.1); p.lineTo(0, h * 0.9); p.quadraticCurveTo(0, h, w, h); return { path: p, open: true };
    case 'rightBracket': p.moveTo(0, 0); p.quadraticCurveTo(w, 0, w, h * 0.1); p.lineTo(w, h * 0.9); p.quadraticCurveTo(w, h, 0, h); return { path: p, open: true };
    case 'leftBrace': p.moveTo(w, 0); p.quadraticCurveTo(w / 2, 0, w / 2, h * 0.1); p.lineTo(w / 2, h * 0.4); p.quadraticCurveTo(w / 2, h / 2, 0, h / 2); p.quadraticCurveTo(w / 2, h / 2, w / 2, h * 0.6); p.lineTo(w / 2, h * 0.9); p.quadraticCurveTo(w / 2, h, w, h); return { path: p, open: true };
    case 'rightBrace': p.moveTo(0, 0); p.quadraticCurveTo(w / 2, 0, w / 2, h * 0.1); p.lineTo(w / 2, h * 0.4); p.quadraticCurveTo(w / 2, h / 2, w, h / 2); p.quadraticCurveTo(w / 2, h / 2, w / 2, h * 0.6); p.lineTo(w / 2, h * 0.9); p.quadraticCurveTo(w / 2, h, 0, h); return { path: p, open: true };
    case 'bracketPair': { const r = ss * A('adj', 16667); p.moveTo(r, 0); p.arcTo(0, 0, 0, r, r); p.lineTo(0, h - r); p.arcTo(0, h, r, h, r); p.moveTo(w - r, 0); p.arcTo(w, 0, w, r, r); p.lineTo(w, h - r); p.arcTo(w, h, w - r, h, r); return { path: p, open: true }; }
    default: p.rect(0, 0, w, h);
  }
  return { path: p, open: false };
}
/** The inner rectangle text is laid out in, for shapes where it differs from the bounding box: [l, t, r, b]. */
function textRect(spPr, w, h) {
  const prst = kid(spPr, 'prstGeom'), name = attr(prst, 'prst') || 'rect', adj = adjOf(prst), ss = Math.min(w, h);
  const A = (k, d) => (adj[k] ?? d) / 100000;
  switch (name) {
    case 'ellipse': case 'flowChartConnector': case 'donut': case 'flowChartOr': case 'flowChartSummingJunction': case 'wedgeEllipseCallout': { const k = 0.1464; return [w * k, h * k, w * (1 - k), h * (1 - k)]; }
    case 'diamond': case 'flowChartDecision': return [w / 4, h / 4, w * 3 / 4, h * 3 / 4];
    case 'triangle': { const x = w * A('adj', 50000); return [x / 2, h / 2, (x + w) / 2, h]; }
    case 'rtTriangle': return [w / 12, h * 7 / 12, w * 7 / 12, h * 11 / 12];
    case 'roundRect': { const r = ss * A('adj', 16667) * 0.29289; return [r, r, w - r, h - r]; }
    case 'hexagon': case 'octagon': { const o = ss * A('adj', name === 'hexagon' ? 25000 : 29289) / 2; return [o, o, w - o, h - o]; }
    case 'pentagon': return [w * 0.2, h * 0.3, w * 0.8, h];
    case 'star5': case 'star4': case 'star6': case 'star7': case 'star8': return [w * 0.31, h * 0.36, w * 0.69, h * 0.75];
    case 'chevron': case 'homePlate': { const o = ss * A('adj', 50000); return [name === 'chevron' ? o : 0, 0, w - o / 2, h]; }
    case 'parallelogram': case 'trapezoid': { const o = ss * A('adj', 25000) * 0.6; return [o, h * 0.1, w - o, h * 0.9]; }
    case 'can': case 'flowChartMagneticDisk': { const e = Math.min(h / 2, ss * A('adj', 25000)); return [0, e, w, h - e / 2]; }
    case 'cloud': case 'cloudCallout': return [w * 0.15, h * 0.2, w * 0.85, h * 0.8];
    case 'plus': { const o = ss * A('adj', 25000); return [0, o, w, h - o]; }
    case 'rightArrow': case 'leftArrow': case 'leftRightArrow': case 'notchedRightArrow': { const t = h * A('adj1', 50000); return [0, (h - t) / 2, w, (h + t) / 2]; }
    case 'upArrow': case 'downArrow': { const t = w * A('adj1', 50000); return [(w - t) / 2, 0, (w + t) / 2, h]; }
    case 'frame': { const t = ss * A('adj1', 12500); return [t, t, w - t, h - t]; }
    case 'flowChartDocument': return [0, 0, w, h * 0.8];
    case 'flowChartTerminator': return [h * 0.15, h * 0.15, w - h * 0.15, h * 0.85];
    default: return null;
  }
}
function custPath(geom, w, h) {
  const p = new Path2D();
  let open = true, any = false;
  for (const path of kids(kid(geom, 'pathLst'), 'path')) {
    const pw = +attr(path, 'w') || w * EMU_PT, ph = +attr(path, 'h') || h * EMU_PT;
    const kx = pw ? w / pw : 1 / EMU_PT, ky = ph ? h / ph : 1 / EMU_PT;
    const P = el => [(+attr(el, 'x') || 0) * kx, (+attr(el, 'y') || 0) * ky];
    let cur = [0, 0];
    for (const c of kids(path)) {
      const ptsEl = kids(c, 'pt');
      if (c.localName === 'moveTo') { cur = P(ptsEl[0]); p.moveTo(...cur); }
      else if (c.localName === 'lnTo') { cur = P(ptsEl[0]); p.lineTo(...cur); }
      else if (c.localName === 'cubicBezTo') { const [a, b, d] = ptsEl.map(P); p.bezierCurveTo(...a, ...b, ...d); cur = d; }
      else if (c.localName === 'quadBezTo') { const [a, b] = ptsEl.map(P); p.quadraticCurveTo(...a, ...b); cur = b; }
      else if (c.localName === 'arcTo') {
        const wR = (+attr(c, 'wR') || 0) * kx, hR = (+attr(c, 'hR') || 0) * ky;
        const st = (+attr(c, 'stAng') || 0) / 60000 * Math.PI / 180, sw = (+attr(c, 'swAng') || 0) / 60000 * Math.PI / 180;
        const param = a => Math.atan2(wR * Math.sin(a), hR * Math.cos(a));
        const t1 = param(st), t2 = param(st + sw);
        const cxp = cur[0] - wR * Math.cos(t1), cyp = cur[1] - hR * Math.sin(t1);
        let e2 = t2; if (sw > 0 && e2 < t1) e2 += Math.PI * 2; if (sw < 0 && e2 > t1) e2 -= Math.PI * 2;
        if (wR > 0 && hR > 0) p.ellipse(cxp, cyp, wR, hR, 0, t1, e2, sw < 0);
        cur = [cxp + wR * Math.cos(e2), cyp + hR * Math.sin(e2)];
      } else if (c.localName === 'close') { p.closePath(); open = false; }
      any = true;
    }
    if (attr(path, 'fill') !== 'none') open = false;
  }
  if (!any) p.rect(0, 0, w, h);
  return { path: p, open };
}
function geometry(spPr, w, h) {
  const prst = kid(spPr, 'prstGeom'), cust = kid(spPr, 'custGeom');
  if (cust) return custPath(cust, w, h);
  return presetPath(attr(prst, 'prst') || 'rect', w, h, adjOf(prst));
}

/* ---------------- text properties ---------------- */
function applyR(t, r) {
  if (!r) return t;
  for (const a of ['sz', 'b', 'i', 'u', 'strike', 'baseline', 'cap', 'spc', 'lang']) { const v = attr(r, a); if (v != null) t[a] = v; }
  for (const c of r.children) {
    if (c.localName === 'solidFill') t.fill = colorChild(c);
    else if (c.localName === 'noFill') t.fill = 'none';
    else if (c.localName === 'gradFill') t.fill = colorChild(kid(kid(c, 'gsLst'), 'gs'));
    else if (c.localName === 'latin') t.latin = attr(c, 'typeface');
    else if (c.localName === 'ea') t.ea = attr(c, 'typeface');
    else if (c.localName === 'sym') t.sym = attr(c, 'typeface');
    else if (c.localName === 'highlight') t.highlight = colorChild(c);
  }
  return t;
}
function applyP(t, p) {
  if (!p) return t;
  for (const a of ['marL', 'indent', 'algn', 'defTabSz', 'rtl']) { const v = attr(p, a); if (v != null) t[a] = v; }
  for (const c of p.children) {
    const n = c.localName;
    if (n === 'lnSpc' || n === 'spcBef' || n === 'spcAft') {
      const pc = kid(c, 'spcPct'), ps = kid(c, 'spcPts');
      t[n] = pc ? { pct: +attr(pc, 'val') / 100000 } : ps ? { pts: +attr(ps, 'val') / 100 } : t[n];
    } else if (n === 'buNone') t.bu = { none: true };
    else if (n === 'buChar') t.bu = { char: attr(c, 'char') };
    else if (n === 'buAutoNum') t.bu = { auto: attr(c, 'type') || 'arabicPeriod', start: +attr(c, 'startAt') || 1 };
    else if (n === 'buBlip') t.bu = { char: '•' };
    else if (n === 'buFont') t.buFont = attr(c, 'typeface');
    else if (n === 'buFontTx') t.buFont = null;
    else if (n === 'buSzPct') t.buSz = { pct: +attr(c, 'val') / 100000 };
    else if (n === 'buSzPts') t.buSz = { pts: +attr(c, 'val') / 100 };
    else if (n === 'buSzTx') t.buSz = null;
    else if (n === 'buClr') t.buClr = colorChild(c);
    else if (n === 'buClrTx') t.buClr = null;
    else if (n === 'defRPr') t.defR = applyR({ ...(t.defR || {}) }, c);
  }
  return t;
}
const lvlEl = (lst, lvl) => kid(lst, `lvl${lvl + 1}pPr`);

/* ---------------- fonts ---------------- */
const ALIAS = {
  calibri: '"Calibri", "Carlito"', 'calibri light': '"Calibri Light", "Calibri", "Carlito"', cambria: '"Cambria", "Caladea"', aptos: '"Aptos", "Calibri", "Carlito"', 'aptos display': '"Aptos Display", "Aptos", "Calibri", "Carlito"',
  arial: 'Arial, "Liberation Sans", Arimo, Helvetica', helvetica: 'Helvetica, Arial, "Liberation Sans"', 'times new roman': '"Times New Roman", "Liberation Serif", Tinos, Times',
  'courier new': '"Courier New", "Liberation Mono", Cousine, monospace', consolas: 'Consolas, "Liberation Mono", monospace', georgia: 'Georgia, "DejaVu Serif"', verdana: 'Verdana, "DejaVu Sans"', tahoma: 'Tahoma, "DejaVu Sans"',
  'segoe ui': '"Segoe UI", "Helvetica Neue", Arial', 'century gothic': '"Century Gothic", "URW Gothic", Futura, Arial', 'trebuchet ms': '"Trebuchet MS", Arial', garamond: 'Garamond, "EB Garamond", Georgia, serif',
  'arial narrow': '"Arial Narrow", "Liberation Sans Narrow", Arial', impact: 'Impact, Haettenschweiler, Arial Black, sans-serif', 'gill sans mt': '"Gill Sans MT", "Gill Sans", Arial',
};
function fontStack(face) {
  const f = (face || 'Calibri').trim();
  const generic = /mono|courier|consol/i.test(f) ? 'monospace' : /times|georgia|garamond|cambria|serif|book|roman|palatino|baskerville/i.test(f) && !/sans/i.test(f) ? 'serif' : 'sans-serif';
  return `"${f.replace(/"/g, '')}", ${ALIAS[f.toLowerCase()] ? ALIAS[f.toLowerCase()] + ', ' : ''}${generic}`;
}
const SYMBOL_MAP = { '': '•', '': '▪', '§': '▪', 'q': '❑', 'Ø': '➢', 'ü': '✓', 'n': '■', 'l': '●', 'v': '❖', 'Ü': '➔', 'à': '→', 'è': '➔' };

function autoNum(type, n) {
  const roman = k => { const m = [[1000, 'm'], [900, 'cm'], [500, 'd'], [400, 'cd'], [100, 'c'], [90, 'xc'], [50, 'l'], [40, 'xl'], [10, 'x'], [9, 'ix'], [5, 'v'], [4, 'iv'], [1, 'i']]; let s = ''; for (const [v, r] of m) while (k >= v) { s += r; k -= v; } return s; };
  const alpha = k => { let s = ''; while (k > 0) { k--; s = String.fromCharCode(97 + (k % 26)) + s; k = Math.floor(k / 26); } return s; };
  let core = type.startsWith('roman') ? roman(n) : type.startsWith('alpha') ? alpha(n) : String(n);
  if (/Uc/.test(type)) core = core.toUpperCase();
  if (/ParenBoth/.test(type)) return `(${core})`;
  if (/ParenR/.test(type)) return `${core})`;
  if (/Plain/.test(type)) return core;
  return `${core}.`;
}

/* ---------------- text layout & drawing ---------------- */
const CJK = /[⺀-鿿가-힯豈-﫿＀-￯]/;
/**
 * Lay out and draw a text body inside a box.
 * chain: { lst: [list-style elements, lowest priority first], bodyPr: [bodyPr elements, lowest first], defaultColor, fontRef }
 */
function drawText(g, txBody, box, chain, cx, out) {
  if (!txBody) return;
  const bp = {};
  for (const b of [...chain.bodyPr, kid(txBody, 'bodyPr')]) if (b) {
    for (const a of ['lIns', 'tIns', 'rIns', 'bIns', 'anchor', 'wrap', 'vert', 'rot', 'anchorCtr']) { const v = attr(b, a); if (v != null) bp[a] = v; }
    for (const c of b.children) if (['normAutofit', 'spAutoFit', 'noAutofit'].includes(c.localName)) bp.fit = c;
  }
  const ins = { l: pt(bp.lIns ?? 91440), t: pt(bp.tIns ?? 45720), r: pt(bp.rIns ?? 91440), b: pt(bp.bIns ?? 45720) };
  let { x, y, w, h } = box;
  g.save();
  const vert = bp.vert === 'vert' || bp.vert === 'eaVert' ? 90 : bp.vert === 'vert270' ? 270 : 0;
  if (vert) {
    g.translate(x + w / 2, y + h / 2); g.rotate(vert * Math.PI / 180);
    [w, h] = [h, w]; x = -w / 2; y = -h / 2;
  }
  const fontScale = bp.fit?.localName === 'normAutofit' ? (+attr(bp.fit, 'fontScale') || 100000) / 100000 : 1;
  const spcRed = bp.fit?.localName === 'normAutofit' ? (+attr(bp.fit, 'lnSpcReduction') || 0) / 100000 : 0;
  const wrap = bp.wrap !== 'none';
  const innerW = Math.max(1, w - ins.l - ins.r);

  const paras = kids(txBody, 'p');
  const counters = [];
  const layout = (scale, red) => {
    const blocks = [];
    let total = 0;
    paras.forEach((p, pi) => {
      const pPr = kid(p, 'pPr');
      const lvl = Math.min(8, +attr(pPr, 'lvl') || 0);
      const P = {};
      for (const lst of chain.lst) applyP(P, lvlEl(lst, lvl));
      applyP(P, pPr);
      const baseR = applyR({ ...(P.defR || {}) }, null);
      const runs = [];
      const pushRun = (el, text) => {
        const R = applyR({ ...baseR }, kid(el, 'rPr'));
        runs.push({ text, R });
      };
      for (const c of p.children) {
        if (c.localName === 'r') pushRun(c, kid(c, 't')?.textContent ?? '');
        else if (c.localName === 'br') pushRun(c, '\n');
        else if (c.localName === 'fld') {
          const type = attr(c, 'type') || '';
          pushRun(c, type === 'slidenum' ? String(cx.slideNo) : (kid(c, 't')?.textContent ?? ''));
        }
      }
      const endR = applyR({ ...baseR }, kid(p, 'endParaRPr'));
      const size = R => (+(R.sz ?? 1800) / 100) * scale;
      const paraSize = runs.length ? Math.max(...runs.map(r => size(r.R))) : size(endR);
      // bullet
      let bullet = null;
      const hasText = runs.some(r => r.text.trim());
      if (P.bu && !P.bu.none && hasText) {
        const firstR = runs[0]?.R || endR;
        let ch;
        if (P.bu.auto) {
          if (counters[lvl]?.type !== P.bu.auto) counters[lvl] = { type: P.bu.auto, n: P.bu.start - 1 };
          ch = autoNum(P.bu.auto, ++counters[lvl].n);
        } else ch = P.bu.char || '•';
        let bface = P.buFont && !/^\+/.test(P.buFont) ? P.buFont : null;
        if (bface && /wingdings|symbol/i.test(bface)) { ch = SYMBOL_MAP[ch] || (ch.charCodeAt(0) >= 0xF000 ? SYMBOL_MAP[String.fromCharCode(ch.charCodeAt(0) - 0xF000)] || '•' : ch); bface = null; }
        const bs = P.buSz?.pts ? P.buSz.pts * scale : size(firstR) * (P.buSz?.pct ?? 1);
        bullet = { text: ch, size: bs, face: bface || faceOf(firstR, cx), color: P.buClr ? colorOf(P.buClr, cx) : colorFor(firstR, chain, cx), bold: onoff(firstR.b) && !!P.bu.auto };
      }
      if (!P.bu?.auto || !hasText) { for (let k = lvl + (hasText ? 1 : 0); k < counters.length; k++) counters[k] = null; }
      if (P.bu?.none) counters[lvl] = null;
      const marL = pt(P.marL ?? 0), indent = pt(P.indent ?? 0);
      // pieces
      const pieces = [];
      for (const r of runs) {
        const R = r.R;
        let text = r.text;
        if (R.cap === 'all') text = text.toUpperCase();
        const sz = size(R) * (R.baseline && +R.baseline ? 0.67 : 1);
        const font = `${onoff(R.i) ? 'italic ' : ''}${onoff(R.b) ? 'bold ' : ''}${Math.max(0.5, sz)}px ${fontStack(faceOf(R, cx))}`;
        const style = { font, size: sz, base: size(R), color: R.fill === 'none' ? null : colorFor(R, chain, cx), u: R.u && R.u !== 'none', strike: R.strike && R.strike !== 'noStrike', rise: (+R.baseline || 0) / 100000 * size(R), spc: (+R.spc || 0) / 100 * scale, hl: R.highlight ? colorOf(R.highlight, cx) : null };
        const parts = text === '\n' ? ['\n'] : text.split(/(\s+|\t)/).flatMap(s => (CJK.test(s) ? [...s] : [s])).filter(s => s !== '');
        for (const s of parts) pieces.push({ s, st: style });
      }
      // line breaking
      const lines = [];
      const startX = (first) => marL + (first ? indent : 0);
      let line = { items: [], w: 0, first: true }, xPos = 0;
      const textStart = first => {
        const s = startX(first);
        if (first && bullet) {
          g.font = `${bullet.bold ? 'bold ' : ''}${bullet.size}px ${fontStack(bullet.face)}`;
          const bw = g.measureText(bullet.text).width;
          return indent < 0 ? Math.max(marL, s + bw + bullet.size * 0.3) : s + bw + bullet.size * 0.5;
        }
        return s;
      };
      xPos = textStart(true);
      line.x0 = xPos;
      const tab = pt(P.defTabSz ?? 914400) || 72;
      const newLine = () => { lines.push(line); line = { items: [], w: 0, first: false }; xPos = textStart(false); line.x0 = xPos; };
      for (const pc of pieces) {
        if (pc.s === '\n') { newLine(); continue; }
        g.font = pc.st.font;
        let wd;
        if (pc.s === '\t') wd = Math.max(1, (Math.floor((xPos) / tab) + 1) * tab - xPos);
        else wd = g.measureText(pc.s).width + pc.st.spc * [...pc.s].length;
        const isSpace = /^\s+$/.test(pc.s);
        if (wrap && !isSpace && xPos + wd > innerW + 0.5 && line.items.some(it => !it.space)) {
          // drop trailing spaces
          while (line.items.length && line.items[line.items.length - 1].space) { const sp = line.items.pop(); xPos -= sp.w; }
          newLine();
        }
        if (wrap && !isSpace && wd > innerW - xPos + 0.5 && !line.items.length) {
          // a single word wider than the box: break it by characters
          let chunk = '';
          for (const ch of pc.s) {
            const cw = g.measureText(chunk + ch).width;
            if (xPos + cw > innerW && chunk) { line.items.push({ s: chunk, st: pc.st, x: xPos, w: g.measureText(chunk).width }); newLine(); g.font = pc.st.font; chunk = ch; } else chunk += ch;
          }
          if (chunk) { const cw = g.measureText(chunk).width; line.items.push({ s: chunk, st: pc.st, x: xPos, w: cw }); xPos += cw; }
          continue;
        }
        if (isSpace && !line.items.length && !line.first) continue; // no leading spaces on wrapped lines
        line.items.push({ s: pc.s, st: pc.st, x: xPos, w: wd, space: isSpace });
        xPos += wd;
      }
      lines.push(line);
      // metrics
      const lnSpc = P.lnSpc || { pct: 1 };
      let y0 = total;
      const spcBef = pi === 0 ? 0 : P.spcBef?.pts != null ? P.spcBef.pts * scale : P.spcBef?.pct ? P.spcBef.pct * paraSize : 0;
      const spcAft = P.spcAft?.pts != null ? P.spcAft.pts * scale : P.spcAft?.pct ? P.spcAft.pct * paraSize : 0;
      y0 += spcBef;
      for (const ln of lines) {
        const sz = ln.items.length ? Math.max(...ln.items.map(it => it.st.base)) : paraSize;
        if (lnSpc.pts != null) { ln.h = lnSpc.pts * scale * (1 - red); ln.base = ln.h - sz * 0.21; }
        else { const pc = Math.max(0.1, lnSpc.pct - red); ln.h = sz * 1.2 * pc; ln.base = sz * (0.97 + 1.2 * (pc - 1)); }
        ln.top = y0; y0 += ln.h;
        while (ln.items.length && ln.items[ln.items.length - 1].space) ln.items.pop();
        ln.w = ln.items.length ? ln.items[ln.items.length - 1].x + ln.items[ln.items.length - 1].w - ln.x0 : 0;
      }
      y0 += spcAft;
      blocks.push({ P, lines, bullet, marL, indent });
      total = y0;
    });
    return { blocks, total };
  };
  let scale = fontScale, red = spcRed;
  let L = layout(scale, red);
  const avail = h - ins.t - ins.b;
  if (bp.fit?.localName === 'normAutofit' && !attr(bp.fit, 'fontScale') && L.total > avail) {
    while (L.total > avail && scale > 0.3) { scale *= 0.92; red = Math.min(0.2, red + 0.02); L = layout(scale, red); }
  }
  const anchor = bp.anchor || 't';
  let top = y + ins.t + (anchor === 'ctr' ? (avail - L.total) / 2 : anchor === 'b' ? avail - L.total : 0);
  g.textBaseline = 'alphabetic';
  for (const blk of L.blocks) {
    const algn = blk.P.algn || 'l';
    blk.lines.forEach((ln, li) => {
      const right = innerW;
      let shift = 0, extra = 0;
      const free = right - ln.x0 - ln.w;
      if (algn === 'ctr') shift = free / 2;
      else if (algn === 'r') shift = free;
      else if ((algn === 'just' || algn === 'dist') && li < blk.lines.length - 1 && free > 0) {
        const spaces = ln.items.filter(it => it.space).length;
        if (spaces) extra = free / spaces;
      }
      const by = top + ln.top + ln.base;
      if (li === 0 && blk.bullet) {
        const b = blk.bullet;
        g.font = `${b.bold ? 'bold ' : ''}${b.size}px ${fontStack(b.face)}`;
        g.fillStyle = css(b.color);
        const bx = x + ins.l + blk.marL + blk.indent + (algn === 'ctr' || algn === 'r' ? shift : 0);
        g.fillText(b.text, bx, by);
      }
      let add = 0;
      const textItems = [];
      for (const it of ln.items) {
        const ix = x + ins.l + it.x + shift + add;
        if (it.space) { add += extra; textItems.push({ s: ' ', x: ix, w: it.w + extra, st: it.st }); continue; }
        if (it.s === '\t') { textItems.push({ s: ' ', x: ix, w: it.w, st: it.st }); continue; }
        const st = it.st;
        if (st.hl) { g.fillStyle = css(st.hl); g.fillRect(ix, by - st.size * 0.95, it.w, st.size * 1.2); }
        if (st.color) {
          g.font = st.font; g.fillStyle = css(st.color);
          if ('letterSpacing' in g) g.letterSpacing = st.spc ? `${st.spc}px` : '0px';
          g.fillText(it.s, ix, by - st.rise);
          if (st.u || st.strike) {
            g.fillRect(ix, st.u ? by + st.size * 0.1 : by - st.size * 0.3, it.w, Math.max(0.5, st.size * 0.06));
          }
        }
        textItems.push({ s: it.s, x: ix, w: it.w, st });
      }
      if ('letterSpacing' in g) g.letterSpacing = '0px';
      if (out && textItems.some(t => t.s.trim())) {
        const m = g.getTransform();
        const sz = Math.max(...textItems.map(t => t.st.size));
        out.push({ text: textItems.map(t => t.s).join('').replace(/\s+/g, ' ').trim(), x0: textItems[0].x, x1: textItems[textItems.length - 1].x + textItems[textItems.length - 1].w, y: by, size: sz, m });
      }
    });
  }
  g.restore();
}
function faceOf(R, cx) {
  let f = R.latin || R.ea || '+mn-lt';
  if (f === '+mj-lt' || f === '+mj-ea' || f === '+mj-cs') f = cx.theme.major;
  else if (f.startsWith('+mn') || f.startsWith('+mj')) f = cx.theme.minor;
  return f;
}
function colorFor(R, chain, cx) {
  if (R.fill && R.fill !== 'none') return colorOf(R.fill, cx);
  return chain.defaultColor || colorOf({ localName: 'schemeClr', getAttribute: () => 'tx1', children: [] }, cx);
}

/* ---------------- placeholders & inheritance ---------------- */
function phOf(el) {
  const nv = kids(el).find(c => /^nv/.test(c.localName));
  const ph = at(nv, 'nvPr', 'ph');
  if (!ph) return null;
  return { type: attr(ph, 'type') || 'body', idx: attr(ph, 'idx') };
}
const isTitle = t => t === 'title' || t === 'ctrTitle';
function findPh(tree, ph, byIdx) {
  if (!tree || !ph) return null;
  const all = [];
  const walk = t => { for (const c of kids(t)) { if (c.localName === 'grpSp') walk(c); else { const p = phOf(c); if (p) all.push([c, p]); } } };
  walk(tree);
  if (byIdx && ph.idx != null) { const m = all.find(([, p]) => p.idx === ph.idx); if (m) return m[0]; }
  const m = all.find(([, p]) => p.type === ph.type || (isTitle(p.type) && isTitle(ph.type)));
  if (m) return m[0];
  if (!isTitle(ph.type) && !['dt', 'ftr', 'sldNum', 'hdr'].includes(ph.type)) { const b = all.find(([, p]) => p.type === 'body'); if (b) return b[0]; }
  return null;
}

/* ---------------- slide drawing ---------------- */
export async function loadSlide(pkg, index) {
  const path = pkg.slides[index];
  const slide = await pkg.xml(path);
  const sRels = await pkg.rels(path);
  const layoutPath = Object.values(sRels).find(r => r.type === 'slideLayout')?.target;
  const layout = layoutPath ? await pkg.xml(layoutPath) : null;
  const lRels = layoutPath ? await pkg.rels(layoutPath) : {};
  const masterPath = Object.values(lRels).find(r => r.type === 'slideMaster')?.target;
  const master = masterPath ? await pkg.xml(masterPath) : null;
  const mRels = masterPath ? await pkg.rels(masterPath) : {};
  const themePath = Object.values(mRels).find(r => r.type === 'theme')?.target;
  const theme = themePath ? await loadTheme(pkg, themePath) : { scheme: {}, major: 'Calibri Light', minor: 'Calibri', fills: [], lines: [], bgFills: [] };
  const clrMap = {};
  const mapEl = kid(master, 'clrMap');
  for (const a of mapEl?.attributes || []) clrMap[a.name] = a.value;
  for (const src of [layout, slide]) {
    const ov = at(src, 'clrMapOvr', 'overrideClrMapping');
    if (ov) for (const a of ov.attributes) clrMap[a.name] = a.value;
  }
  return { index, path, slide, sRels, layout, lRels, master, mRels, theme, clrMap, hidden: attr(slide, 'show') === '0' };
}

/** Draw slide `s` (from loadSlide) on context g, scaled so 1pt = k px. Returns { text: [...lines], skipped: [...] }. */
export async function drawSlide(pkg, s, g, k) {
  const info = { text: [], skipped: new Set() };
  g.save();
  g.scale(k, k);
  g.fillStyle = '#fff'; g.fillRect(0, 0, pkg.W, pkg.H);
  const base = { theme: s.theme, clrMap: s.clrMap, slideNo: s.index + 1, pkg };
  // background: slide, then layout, then master
  for (const [src, rels] of [[s.slide, s.sRels], [s.layout, s.lRels], [s.master, s.mRels]]) {
    const bg = at(src, 'cSld', 'bg');
    if (!bg) continue;
    const cx = { ...base, rels };
    const bgPr = kid(bg, 'bgPr'), bgRef = kid(bg, 'bgRef');
    let fill;
    if (bgPr) fill = fillOf(fillEl(bgPr), cx);
    else if (bgRef) {
      const idx = +attr(bgRef, 'idx') || 0;
      const f = idx >= 1001 ? s.theme.bgFills[idx - 1001] : s.theme.fills[idx - 1];
      fill = fillOf(f, { ...cx, ph: colorOf(colorChild(bgRef), cx) });
    }
    const p = new Path2D(); p.rect(0, 0, pkg.W, pkg.H);
    await paintFill(g, fill, p, pkg.W, pkg.H, pkg);
    break;
  }
  const showMaster = el => attr(el, 'showMasterSp') !== '0';
  const layers = [];
  if (s.master && showMaster(s.slide) && showMaster(s.layout)) layers.push(['master', s.master, s.mRels]);
  if (s.layout && showMaster(s.slide)) layers.push(['layout', s.layout, s.lRels]);
  layers.push(['slide', s.slide, s.sRels]);
  for (const [kind, src, rels] of layers) {
    const tree = at(src, 'cSld', 'spTree');
    await drawTree(g, tree, { ...base, rels, kind, s, info });
  }
  g.restore();
  return info;
}

async function drawTree(g, tree, cx) {
  for (const el of kids(tree)) {
    try { await drawElement(g, el, cx); } catch (e) { console.warn('slide element', e); }
  }
}
function xfrmOf(el) {
  const x = el && (kid(el, 'xfrm') || el);
  const off = kid(x, 'off'), ext = kid(x, 'ext');
  if (!off || !ext) return null;
  return { x: pt(attr(off, 'x')), y: pt(attr(off, 'y')), w: pt(attr(ext, 'cx')), h: pt(attr(ext, 'cy')), rot: (+attr(x, 'rot') || 0) / 60000, flipH: onoff(attr(x, 'flipH')), flipV: onoff(attr(x, 'flipV')), chOff: kid(x, 'chOff'), chExt: kid(x, 'chExt') };
}
function placed(g, xf, fn, { textUpright = false } = {}) {
  g.save();
  g.translate(xf.x + xf.w / 2, xf.y + xf.h / 2);
  if (xf.rot) g.rotate(xf.rot * Math.PI / 180);
  if (!textUpright) g.scale(xf.flipH ? -1 : 1, xf.flipV ? -1 : 1);
  else if (xf.flipV) g.rotate(Math.PI);
  g.translate(-xf.w / 2, -xf.h / 2);
  const r = fn();
  return Promise.resolve(r).finally(() => g.restore());
}

async function drawElement(g, el, cx) {
  const name = el.localName;
  if (name === 'AlternateContent') {
    const choice = kid(el, 'Choice'), fb = kid(el, 'Fallback');
    const usable = c => c && kids(c).every(k => ['sp', 'pic', 'grpSp', 'cxnSp'].includes(k.localName) || (k.localName === 'graphicFrame' && /table|diagram/.test(attr(at(k, 'graphic', 'graphicData'), 'uri') || '')));
    const pickEl = usable(choice) ? choice : fb || choice;
    for (const c of kids(pickEl)) await drawElement(g, c, cx);
    return;
  }
  if (name === 'grpSp') {
    const gp = kid(el, 'grpSpPr');
    const xf = xfrmOf(gp);
    const groupFill = fillOf(fillEl(gp), cx);
    if (!xf) return drawTree(g, el, { ...cx, groupFill });
    const chOff = xf.chOff, chExt = xf.chExt;
    const cxw = pt(attr(chExt, 'cx')) || xf.w, cyh = pt(attr(chExt, 'cy')) || xf.h;
    return placed(g, xf, async () => {
      g.scale(xf.w / (cxw || 1), xf.h / (cyh || 1));
      g.translate(-pt(attr(chOff, 'x')), -pt(attr(chOff, 'y')));
      for (const c of kids(el)) if (!['nvGrpSpPr', 'grpSpPr'].includes(c.localName)) await drawElement(g, c, { ...cx, groupFill });
    });
  }
  if (name === 'sp' || name === 'cxnSp') return drawShape(g, el, cx);
  if (name === 'pic') return drawPic(g, el, cx);
  if (name === 'graphicFrame') return drawFrame(g, el, cx);
  if (name === 'contentPart') cx.info.skipped.add('ink');
}

function inherited(el, cx) {
  const ph = phOf(el);
  if (!ph || cx.kind === 'master') return { ph, lay: null, mas: null };
  const s = cx.s;
  const lay = cx.kind === 'slide' ? findPh(at(s.layout, 'cSld', 'spTree'), ph, true) : null;
  const mas = findPh(at(s.master, 'cSld', 'spTree'), ph.type === 'body' && lay ? phOf(lay) || ph : ph, false);
  return { ph, lay, mas };
}

async function drawShape(g, el, cx) {
  const { ph, lay, mas } = inherited(el, cx);
  if (ph && cx.kind !== 'slide') return; // master/layout placeholders only show their content on slides
  const spPr = kid(el, 'spPr');
  const chainSp = [kid(mas, 'spPr'), kid(lay, 'spPr'), spPr];
  let xf = null;
  for (const sp of chainSp) { const x = xfrmOf(sp); if (x) xf = x; }
  if (!xf) return;
  const style = kid(el, 'style') || kid(lay, 'style') || kid(mas, 'style');
  // fill: own, then inherited placeholder fill, then style
  let fill;
  for (const sp of chainSp) { const f = fillEl(sp); if (f) fill = fillOf(f, cx); }
  if (fill === undefined) fill = styleFill(style, cx);
  let lnEl = null;
  for (const sp of chainSp) { const l = kid(sp, 'ln'); if (l) lnEl = l; }
  const line = lineOf(lnEl, style, cx);
  const geomSrc = chainSp.slice().reverse().find(sp => kid(sp, 'prstGeom') || kid(sp, 'custGeom')) || spPr;
  const txBody = kid(el, 'txBody');
  const hasText = txBody && kids(txBody, 'p').some(p => kids(p).some(r => (r.localName === 'r' && kid(r, 't')?.textContent) || r.localName === 'fld'));
  await placed(g, xf, async () => {
    const geo = geometry(geomSrc, xf.w, xf.h);
    if (!geo.open) await paintFill(g, fill, geo.path, xf.w, xf.h, cx.pkg);
    strokeLine(g, line, geo.path, geo.pts);
  });
  if (hasText) {
    const fontRef = kid(style, 'fontRef');
    const typeStyle = !ph ? null : isTitle(ph.type) ? 'titleStyle' : ['body', 'subTitle', 'obj'].includes(ph.type) || ph.idx ? 'bodyStyle' : 'otherStyle';
    const lst = [cx.pkg.defaultTextStyle];
    if (typeStyle) lst.push(at(cx.s.master, 'txStyles', typeStyle));
    lst.push(kid(kid(mas, 'txBody'), 'lstStyle'), kid(kid(lay, 'txBody'), 'lstStyle'), kid(txBody, 'lstStyle'));
    const chain = {
      lst: lst.filter(Boolean),
      bodyPr: [kid(kid(mas, 'txBody'), 'bodyPr'), kid(kid(lay, 'txBody'), 'bodyPr')].filter(Boolean),
      defaultColor: fontRef && colorChild(fontRef) ? colorOf(colorChild(fontRef), cx) : null,
    };
    const own = xfrmOf(kid(el, 'txXfrm'));
    let txXf = own || xf, box = { x: 0, y: 0, w: txXf.w, h: txXf.h };
    const tr = !own && textRect(geomSrc, xf.w, xf.h);
    if (tr) box = { x: tr[0], y: tr[1], w: tr[2] - tr[0], h: tr[3] - tr[1] };
    // the text rectangle follows a flipped shape; a vertical flip turns the text frame by 180°, which mirrors it back in y
    if (tr && xf.flipH !== xf.flipV) box.x = xf.w - box.x - box.w;
    await placed(g, { ...txXf, rot: xf.rot, flipH: xf.flipH, flipV: xf.flipV }, () => drawText(g, txBody, box, chain, cx, cx.info.text), { textUpright: true });
  }
}

async function drawPic(g, el, cx) {
  const { ph, lay, mas } = inherited(el, cx);
  if (ph && cx.kind !== 'slide') return;
  const spPr = kid(el, 'spPr');
  let xf = xfrmOf(spPr) || xfrmOf(kid(lay, 'spPr')) || xfrmOf(kid(mas, 'spPr'));
  if (!xf) return;
  const bf = kid(el, 'blipFill'), blip = kid(bf, 'blip');
  const img = await cx.pkg.image(cx.rels[rid(blip)]?.target);
  const line = lineOf(kid(spPr, 'ln'), kid(el, 'style'), cx);
  await placed(g, xf, async () => {
    const geo = geometry(spPr, xf.w, xf.h);
    if (img) {
      g.save();
      g.clip(geo.path);
      const alpha = kid(blip, 'alphaModFix');
      if (alpha) g.globalAlpha *= +attr(alpha, 'amt') / 100000;
      const filters = [];
      if (kid(blip, 'grayscl')) filters.push('grayscale(1)');
      const lum = kid(blip, 'lum');
      if (lum) { const br = +attr(lum, 'bright') || 0, ct = +attr(lum, 'contrast') || 0; if (br) filters.push(`brightness(${1 + br / 100000})`); if (ct) filters.push(`contrast(${1 + ct / 100000})`); }
      if (filters.length) g.filter = filters.join(' ');
      if (kid(bf, 'tile')) { const pat = g.createPattern(img, 'repeat'); if (pat) { g.fillStyle = pat; g.fill(geo.path); } }
      else drawCropped(g, img, kid(bf, 'srcRect'), 0, 0, xf.w, xf.h);
      g.restore();
    } else if (rid(blip)) cx.info.skipped.add('picture');
    strokeLine(g, line, geo.path, geo.pts);
  });
}

async function drawFrame(g, el, cx) {
  const xf = xfrmOf(kid(el, 'xfrm'));
  const gd = at(el, 'graphic', 'graphicData');
  const uri = attr(gd, 'uri') || '';
  if (!xf) return;
  if (/table$/.test(uri)) return placed(g, xf, () => drawTable(g, kid(gd, 'tbl'), xf, cx));
  if (/diagram$/.test(uri)) {
    // SmartArt: PowerPoint saves a drawing of it; find that drawing via the diagram data part
    const relIds = kid(gd, 'relIds');
    const dm = cx.rels[rid(relIds, 'dm')]?.target;
    let drawingPath = null;
    if (dm) {
      const data = await cx.pkg.xml(dm);
      const ext = data && [...data.getElementsByTagName('*')].find(e => e.localName === 'dataModelExt');
      drawingPath = ext ? cx.rels[attr(ext, 'relId')]?.target : null;
    }
    drawingPath ||= Object.values(cx.rels).find(r => r.type === 'diagramDrawing')?.target;
    const drawing = drawingPath && await cx.pkg.xml(drawingPath);
    if (!drawing) { cx.info.skipped.add('SmartArt'); return; }
    const dRels = await cx.pkg.rels(drawingPath);
    return placed(g, { ...xf, rot: 0 }, () => drawTree(g, kid(drawing, 'spTree'), { ...cx, rels: dRels, kind: 'drawing' }));
  }
  if (/chart$/.test(uri)) {
    const part = cx.rels[rid(kid(gd, 'chart'), 'id')]?.target;
    const space = part && await cx.pkg.xml(part);
    const ok = space && await placed(g, { ...xf, rot: 0 }, () => drawChart(g, space, xf.w, xf.h, cx));
    if (!ok) cx.info.skipped.add('chart');
    return;
  }
  if (/chart/.test(uri)) { cx.info.skipped.add('chart'); return; }
  const ole = kid(gd, 'oleObj');
  const pic = ole && (kid(ole, 'pic') || at(ole, 'embed') && null);
  if (pic) return placed(g, { ...xf, rot: 0, flipH: false, flipV: false }, () => drawPic(g, pic, { ...cx, kind: 'drawing' }).catch(() => {}));
  cx.info.skipped.add('object');
}

/* ---------------- charts (bar, column, line, area, pie and doughnut, from the values saved in the file) ---------------- */
function niceScale(lo, hi, n = 5) {
  if (hi === lo) { hi = lo + 1; }
  const raw = (hi - lo) / n, mag = 10 ** Math.floor(Math.log10(raw)), f = raw / mag;
  const step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
  return { lo: Math.floor(lo / step) * step, hi: Math.ceil(hi / step - 1e-9) * step, step };
}
const fmtNum = v => (Math.abs(v) >= 1e6 ? +(v / 1e6).toFixed(1) + 'M' : Math.abs(v) >= 1e4 ? +(v / 1e3).toFixed(1) + 'K' : String(+v.toFixed(2)));
function cache(el) { // numCache / strCache / numLit / strLit → values by index
  const c = el && [...el.getElementsByTagName('*')].find(e => /^(numCache|strCache|numLit|strLit)$/.test(e.localName));
  if (!c) return [];
  const n = +attr(kid(c, 'ptCount'), 'val') || 0, out = new Array(n).fill(null);
  for (const p of kids(c, 'pt')) out[+attr(p, 'idx')] = kid(p, 'v')?.textContent ?? null;
  return out;
}
function drawChart(g, space, w, h, cx) {
  g.save();
  try { return chartBody(g, space, w, h, cx); } finally { g.restore(); }
}
function chartBody(g, space, w, h, cx) {
  const chart = kid(space, 'chart'), plot = kid(chart, 'plotArea');
  const groups = kids(plot).filter(e => /^(bar|line|area|pie|doughnut|bar3D|line3D|area3D|pie3D|scatter)Chart$/.test(e.localName));
  if (!groups.length) return false;
  const txt = at(space, 'txPr', 'p', 'pPr', 'defRPr');
  const fs = (+attr(txt, 'sz') || 1000) / 100;
  const face = fontStack(attr(kid(txt, 'latin'), 'typeface') || cx.theme.minor);
  const ink = (txt && colorChild(kid(txt, 'solidFill')) && colorOf(colorChild(kid(txt, 'solidFill')), cx)) || { r: 0.35, g: 0.35, b: 0.35, a: 1 };
  const spFill = fillOf(fillEl(kid(space, 'spPr')), cx);
  if (spFill) { const p = new Path2D(); p.rect(0, 0, w, h); paintFill(g, spFill, p, w, h, cx.pkg); }
  const accent = i => colorOf({ localName: 'schemeClr', getAttribute: () => `accent${(i % 6) + 1}`, children: i >= 6 ? [{ localName: 'lumMod', getAttribute: () => '60000' }] : [] }, cx);
  let sIdx = 0;
  const series = [];
  for (const grp of groups) for (const ser of kids(grp, 'ser')) {
    const i = +attr(kid(ser, 'idx'), 'val') || sIdx;
    const sp = kid(ser, 'spPr');
    const f = fillOf(fillEl(sp), cx), ln = kid(sp, 'ln');
    const lnFill = ln ? fillOf(fillEl(ln), cx) : undefined;
    series.push({
      kind: grp.localName.replace(/3D|Chart/g, ''), grp, name: cache(kid(ser, 'tx'))[0] ?? `Series ${i + 1}`,
      cats: cache(kid(ser, 'cat')), vals: cache(kid(ser, 'val') || kid(ser, 'yVal')).map(v => (v == null ? null : +v)),
      color: (f?.type === 'solid' && f.color) || (lnFill?.type === 'solid' && lnFill.color) || accent(i), lineColor: lnFill === null ? null : (lnFill?.type === 'solid' && lnFill.color) || (f?.type === 'solid' && f.color) || accent(i),
      lw: ln && attr(ln, 'w') ? pt(attr(ln, 'w')) : 2.25, smooth: attr(kid(ser, 'smooth'), 'val') === '1', marker: attr(at(ser, 'marker', 'symbol'), 'val') || (attr(kid(grp, 'marker'), 'val') === '1' && /line|scatter/.test(grp.localName) ? 'auto' : null),
      pointFills: kids(ser, 'dPt').map(d => [+attr(kid(d, 'idx'), 'val'), fillOf(fillEl(kid(d, 'spPr')), cx)]),
    });
    sIdx++;
  }
  if (!series.length) return false;
  g.font = `${fs}px ${face}`; g.fillStyle = css(ink); g.textBaseline = 'middle';
  let top = fs * 0.6, bottom = h - fs * 0.6, left = fs * 0.6, right = w - fs * 0.6;
  // title
  const title = kid(chart, 'title');
  const autoTitle = attr(kid(chart, 'autoTitleDeleted'), 'val') === '0' && series.length === 1;
  if ((title && attr(kid(chart, 'autoTitleDeleted'), 'val') !== '1') || autoTitle) {
    const t = (title ? [...title.getElementsByTagName('*')] : []).filter(e => e.localName === 't').map(e => e.textContent).join('') || (series.length === 1 ? series[0].name : '');
    if (t) { g.font = `${fs * 1.4}px ${face}`; g.textAlign = 'center'; g.fillText(t, w / 2, top + fs * 0.7); top += fs * 2.2; g.font = `${fs}px ${face}`; }
  }
  // legend
  const pie = /^(pie|doughnut)$/.test(series[0].kind);
  const legend = kid(chart, 'legend');
  if (legend) {
    const pos = attr(kid(legend, 'legendPos'), 'val') || 'r';
    const entries = pie ? (series[0].cats.length ? series[0].cats : series[0].vals.map((_, i) => String(i + 1))).map((c, i) => [c ?? '', pointColor(series[0], i, accent)]) : series.map(s => [s.name, s.kind === 'line' ? s.lineColor || s.color : s.color]);
    const sw = fs * 0.8, gap = fs * 0.5;
    const widths = entries.map(([t]) => sw + gap + g.measureText(String(t)).width);
    g.textAlign = 'left';
    if (pos === 'b' || pos === 't') {
      const total = widths.reduce((a, b) => a + b + fs * 1.2, -fs * 1.2);
      let x = (w - total) / 2;
      const y = pos === 'b' ? bottom - fs * 0.6 : top + fs * 0.6;
      entries.forEach(([t, c], i) => { g.fillStyle = css(c); g.fillRect(x, y - sw / 2, sw, sw); g.fillStyle = css(ink); g.fillText(String(t), x + sw + gap, y); x += widths[i] + fs * 1.2; });
      if (pos === 'b') bottom -= fs * 1.8; else top += fs * 1.8;
    } else {
      const lw = Math.max(...widths);
      const x = pos === 'l' ? left : right - lw;
      let y = (top + bottom) / 2 - (entries.length - 1) * fs * 0.75;
      for (const [t, c] of entries) { g.fillStyle = css(c); g.fillRect(x, y - sw / 2, sw, sw); g.fillStyle = css(ink); g.fillText(String(t), x + sw + gap, y); y += fs * 1.5; }
      if (pos === 'l') left += lw + fs; else right -= lw + fs;
    }
  }
  if (pie) {
    const s = series[0], hole = s.kind === 'doughnut' ? (+attr(kid(s.grp, 'holeSize'), 'val') || 50) / 100 : 0;
    const total = s.vals.reduce((a, v) => a + Math.max(0, v || 0), 0) || 1;
    const r = Math.max(1, Math.min(right - left, bottom - top) / 2), ccx = (left + right) / 2, ccy = (top + bottom) / 2;
    let a0 = -Math.PI / 2 + (+attr(kid(s.grp, 'firstSliceAng'), 'val') || 0) * Math.PI / 180;
    s.vals.forEach((v, i) => {
      const a1 = a0 + Math.max(0, v || 0) / total * Math.PI * 2;
      const p = new Path2D(); p.arc(ccx, ccy, r, a0, a1); if (hole) p.arc(ccx, ccy, r * hole, a1, a0, true); else p.lineTo(ccx, ccy); p.closePath();
      g.fillStyle = css(pointColor(s, i, accent)); g.fill(p); g.strokeStyle = '#fff'; g.lineWidth = 1; g.stroke(p);
      a0 = a1;
    });
    return true;
  }
  const horizontal = series.some(s => s.kind === 'bar' && attr(kid(s.grp, 'barDir'), 'val') === 'bar');
  const grouping = s => attr(kid(s.grp, 'grouping'), 'val') || 'clustered';
  const stacked = series.some(s => /stacked/i.test(grouping(s)));
  const percent = series.some(s => grouping(s) === 'percentStacked');
  const nCat = Math.max(...series.map(s => Math.max(s.vals.length, s.cats.length)));
  const cats = Array.from({ length: nCat }, (_, i) => series.find(s => s.cats[i] != null)?.cats[i] ?? String(i + 1));
  let lo = 0, hi = 0;
  if (stacked) for (let i = 0; i < nCat; i++) { let p = 0, n = 0; for (const s of series) { const v = s.vals[i] || 0; if (v > 0) p += v; else n += v; } const t = percent ? 1 : 1; hi = Math.max(hi, percent ? 1 : p * t); lo = Math.min(lo, percent ? 0 : n); }
  else for (const s of series) for (const v of s.vals) if (v != null) { hi = Math.max(hi, v); lo = Math.min(lo, v); }
  const valAx = kid(plot, 'valAx'), catAx = kid(plot, 'catAx') || kid(plot, 'dateAx');
  const mn = at(valAx, 'scaling', 'min'), mx = at(valAx, 'scaling', 'max');
  const pad = (hi - lo) * 0.05; // like PowerPoint, leave a little room above the tallest value
  const sc = niceScale(mn ? +attr(mn, 'val') : lo < 0 ? lo - pad : lo, mx ? +attr(mx, 'val') : hi > 0 ? hi + pad : hi);
  if (mn) sc.lo = +attr(mn, 'val'); if (mx) sc.hi = +attr(mx, 'val');
  const showVal = valAx && attr(kid(valAx, 'delete'), 'val') !== '1', showCat = catAx && attr(kid(catAx, 'delete'), 'val') !== '1';
  const axInk = ax => { const f = colorChild(kid(at(ax, 'txPr', 'p', 'pPr', 'defRPr'), 'solidFill')); return f ? colorOf(f, cx) : ink; };
  const valInk = axInk(valAx), catInk = axInk(catAx);
  const ticks = []; for (let v = sc.lo; v <= sc.hi + sc.step * 1e-6; v += sc.step) ticks.push(v);
  const tickTxt = v => (percent ? Math.round(v * 100) + '%' : fmtNum(v));
  if (!horizontal) {
    if (showVal) left += Math.max(...ticks.map(v => g.measureText(tickTxt(v)).width)) + fs * 0.6;
    if (showCat) bottom -= fs * 1.6;
  } else {
    if (showCat) left += Math.min((right - left) * 0.3, Math.max(...cats.map(c => g.measureText(String(c)).width)) + fs * 0.6);
    if (showVal) bottom -= fs * 1.6;
  }
  const PW = right - left, PH = bottom - top;
  if (PW <= 4 || PH <= 4) return true;
  const vpos = v => (horizontal ? left + (v - sc.lo) / (sc.hi - sc.lo) * PW : bottom - (v - sc.lo) / (sc.hi - sc.lo) * PH);
  // gridlines and value labels
  const grid = kid(valAx, 'majorGridlines');
  g.lineWidth = 0.75; g.strokeStyle = 'rgba(217,217,217,1)';
  const gl = grid && lineOf(kid(kid(grid, 'spPr'), 'ln'), null, cx); if (gl) { g.strokeStyle = css(gl.color); g.lineWidth = gl.w; }
  g.textAlign = horizontal ? 'center' : 'right';
  for (const v of ticks) {
    const p = vpos(v);
    if (grid || !valAx) { g.beginPath(); if (horizontal) { g.moveTo(p, top); g.lineTo(p, bottom); } else { g.moveTo(left, p); g.lineTo(right, p); } g.stroke(); }
    if (showVal) { g.fillStyle = css(valInk); horizontal ? g.fillText(tickTxt(v), p, bottom + fs * 0.9) : g.fillText(tickTxt(v), left - fs * 0.4, p); }
  }
  const band = (horizontal ? PH : PW) / nCat;
  const cpos = i => (horizontal ? bottom - band * (i + 0.5) : left + band * (i + 0.5)); // horizontal bars list the first category at the bottom
  if (showCat) {
    g.textAlign = horizontal ? 'right' : 'center'; g.fillStyle = css(catInk);
    const every = horizontal ? 1 : Math.max(1, Math.ceil(Math.max(...cats.map(c => g.measureText(String(c)).width)) * 1.2 / band));
    cats.forEach((c, i) => { if (i % every) return; horizontal ? g.fillText(String(c), left - fs * 0.4, cpos(i)) : g.fillText(String(c), cpos(i), bottom + fs * 0.9); });
  }
  // axis line
  g.strokeStyle = 'rgba(191,191,191,1)'; g.lineWidth = 0.75; g.beginPath();
  const zero = vpos(Math.max(sc.lo, Math.min(sc.hi, 0)));
  if (horizontal) { g.moveTo(zero, top); g.lineTo(zero, bottom); } else { g.moveTo(left, zero); g.lineTo(right, zero); } g.stroke();
  // bars
  const bars = series.filter(s => s.kind === 'bar');
  if (bars.length) {
    const gapW = (+attr(kid(bars[0].grp, 'gapWidth'), 'val') || 150) / 100;
    const slots = stacked ? 1 : bars.length, bw = band / (slots + gapW);
    const base = new Array(nCat).fill(0), neg = new Array(nCat).fill(0);
    const totals = Array.from({ length: nCat }, (_, i) => bars.reduce((a, s) => a + Math.abs(s.vals[i] || 0), 0) || 1);
    bars.forEach((s, si) => {
      s.vals.forEach((v0, i) => {
        if (v0 == null) return;
        const v = percent ? v0 / totals[i] : v0;
        let a, b;
        if (stacked) { if (v >= 0) { a = base[i]; b = base[i] += v; } else { a = neg[i]; b = neg[i] += v; } } else { a = 0; b = v; }
        const c0 = cpos(i) - band / 2 + bw * gapW / 2 + (stacked ? 0 : (horizontal ? slots - 1 - si : si) * bw);
        const p0 = vpos(a), p1 = vpos(b);
        g.fillStyle = css(pointColor(s, i, () => s.color));
        if (horizontal) g.fillRect(Math.min(p0, p1), c0, Math.abs(p1 - p0), bw); else g.fillRect(c0, Math.min(p0, p1), bw, Math.abs(p1 - p0));
      });
    });
  }
  // lines and areas
  const acc = new Array(nCat).fill(0);
  for (const s of series.filter(x => x.kind === 'line' || x.kind === 'area' || x.kind === 'scatter')) {
    const pts = s.vals.map((v, i) => { if (v == null) return null; const vv = stacked ? (acc[i] += v) : v; return [cpos(i), vpos(vv)]; }).filter(Boolean);
    if (!pts.length) continue;
    const p = new Path2D();
    p.moveTo(...pts[0]);
    for (let i = 1; i < pts.length; i++) {
      if (s.smooth) { const p0 = pts[i - 2] || pts[i - 1], p1 = pts[i - 1], p2 = pts[i], p3 = pts[i + 1] || p2; p.bezierCurveTo(p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6, p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6, p2[0], p2[1]); }
      else p.lineTo(...pts[i]);
    }
    if (s.kind === 'area') { const a = new Path2D(p); a.lineTo(pts[pts.length - 1][0], zero); a.lineTo(pts[0][0], zero); a.closePath(); g.fillStyle = css(s.color); g.fill(a); continue; }
    if (s.lineColor) { g.strokeStyle = css(s.lineColor); g.lineWidth = s.lw; g.lineJoin = 'round'; g.lineCap = 'round'; g.stroke(p); }
    if (s.marker && s.marker !== 'none') { g.fillStyle = css(s.color); for (const [x, y] of pts) { g.beginPath(); g.arc(x, y, Math.max(2, s.lw * 1.2), 0, Math.PI * 2); g.fill(); } }
  }
  return true;
}
function pointColor(s, i, fallback) {
  const own = s.pointFills.find(([k]) => k === i)?.[1];
  if (own?.type === 'solid' && own.color) return own.color;
  const vary = attr(kid(s.grp, 'varyColors'), 'val') !== '0' && /pie|doughnut/.test(s.kind);
  return vary ? fallback(i) : s.color;
}

/* ---------------- tables ---------------- */
const MEDIUM2 = { '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}': 'accent1', '{21E4AEA4-8DFA-4A89-87EB-49C32662AFE8}': 'accent2', '{F5AB1C69-6EDB-4FF4-983F-18BD219EF322}': 'accent3', '{00A15C55-8517-42AA-B614-E9B94910E393}': 'accent4', '{7DF18680-E054-41AD-8BC1-D1AEF772440D}': 'accent5', '{93296810-A885-4BE3-A3E7-6D5BEEA58F35}': 'accent6', '{073A0DAA-6AF3-43AB-8588-CEC1D06C72B9}': 'dk1' };
function tableStyle(cx, id) {
  const st = cx.pkg.tableStyles && kids(cx.pkg.tableStyles, 'tblStyle').find(t => attr(t, 'styleId') === id);
  const sc = v => ({ localName: 'schemeClr', getAttribute: () => v, children: [] });
  const mod = (v, m, amt) => colorOf({ localName: 'schemeClr', getAttribute: () => v, children: [{ localName: m, getAttribute: () => String(amt) }] }, cx);
  if (st) {
    const part = n => {
      const p = kid(st, n);
      if (!p) return null;
      const tcs = kid(p, 'tcStyle'), txs = kid(p, 'tcTxStyle');
      const f = kid(tcs, 'fill');
      const fill = f ? fillOf(fillEl(f), cx) : kid(tcs, 'fillRef') ? styleFill({ children: [kid(tcs, 'fillRef')], localName: 'style' }, cx) : undefined;
      const borders = {};
      for (const b of kids(kid(tcs, 'tcBdr'))) { const ln = kid(b, 'ln'); borders[b.localName] = ln ? lineOf(ln, null, cx) : null; }
      const color = txs && colorChild(txs) ? colorOf(colorChild(txs), cx) : txs && kid(txs, 'fontRef') && colorChild(kid(txs, 'fontRef')) ? colorOf(colorChild(kid(txs, 'fontRef')), cx) : null;
      return { fill, borders, color, bold: attr(txs, 'b') === 'on', italic: attr(txs, 'i') === 'on' };
    };
    return n => part(n);
  }
  const acc = MEDIUM2[id] || (id ? 'accent1' : null);
  if (!acc) return () => null;
  const white = { color: colorOf(sc('lt1'), cx), w: 1, dash: 'solid', cap: 'flat', join: 'miter' };
  return n => {
    const bd = { left: white, right: white, top: white, bottom: white, insideH: white, insideV: white };
    if (n === 'wholeTbl') return { fill: { type: 'solid', color: mod(acc, 'tint', 20000) }, borders: bd, color: colorOf(sc('dk1'), cx) };
    if (n === 'band1H' || n === 'band1V') return { fill: { type: 'solid', color: mod(acc, 'tint', 40000) } };
    if (n === 'firstRow' || n === 'lastRow' || n === 'firstCol' || n === 'lastCol') return { fill: { type: 'solid', color: colorOf(sc(acc), cx) }, color: colorOf(sc('lt1'), cx), bold: true, borders: n === 'firstRow' ? { bottom: { ...white, w: 3 } } : n === 'lastRow' ? { top: { ...white, w: 3 } } : {} };
    return null;
  };
}
async function drawTable(g, tbl, xf, cx) {
  if (!tbl) return;
  const tblPr = kid(tbl, 'tblPr');
  const flags = n => onoff(attr(tblPr, n));
  const styleId = kid(tblPr, 'tableStyleId')?.textContent?.trim() || (kid(tblPr, 'tableStyleId') ? '' : '{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}');
  const part = tableStyle(cx, styleId);
  const cols = kids(kid(tbl, 'tblGrid'), 'gridCol').map(c => pt(attr(c, 'w')));
  const rows = kids(tbl, 'tr');
  const nR = rows.length, nC = cols.length;
  const parts = (r, c) => {
    const list = ['wholeTbl'];
    if (flags('bandRow')) { const rr = r - (flags('firstRow') ? 1 : 0); if (rr >= 0) list.push(rr % 2 === 0 ? 'band1H' : 'band2H'); }
    if (flags('bandCol')) { const cc = c - (flags('firstCol') ? 1 : 0); if (cc >= 0) list.push(cc % 2 === 0 ? 'band1V' : 'band2V'); }
    if (flags('firstCol') && c === 0) list.push('firstCol');
    if (flags('lastCol') && c === nC - 1) list.push('lastCol');
    if (flags('firstRow') && r === 0) list.push('firstRow');
    if (flags('lastRow') && r === nR - 1) list.push('lastRow');
    return list.map(part).filter(Boolean);
  };
  // measure: rows grow to fit their text
  const heights = rows.map(r => pt(attr(r, 'h')));
  const cellInfo = [];
  rows.forEach((tr, r) => {
    let c = 0;
    for (const tc of kids(tr, 'tc')) {
      const span = +attr(tc, 'gridSpan') || 1, rspan = +attr(tc, 'rowSpan') || 1;
      if (!onoff(attr(tc, 'hMerge')) && !onoff(attr(tc, 'vMerge'))) cellInfo.push({ tc, r, c, span, rspan });
      c += onoff(attr(tc, 'hMerge')) ? 1 : 1;
    }
  });
  const tmp = new OffscreenCanvas(4, 4).getContext('2d');
  for (const ci of cellInfo) {
    if (ci.rspan > 1) continue;
    const w = cols.slice(ci.c, ci.c + ci.span).reduce((a, b) => a + b, 0);
    const tcPr = kid(ci.tc, 'tcPr');
    const st = parts(ci.r, ci.c);
    const chain = cellChain(st, cx);
    const lines = [];
    const box = { x: 0, y: 0, w: w, h: 1e6 };
    const tb = cellBody(ci.tc, tcPr);
    drawText(tmp, tb, box, chain, cx, lines);
    const used = lines.length ? Math.max(...lines.map(l => l.y + l.size * 0.3)) : 0;
    const need = used + pt(attr(tcPr, 'marB') ?? 45720);
    if (need > heights[ci.r]) heights[ci.r] = need;
  }
  const xs = [0]; for (const w of cols) xs.push(xs[xs.length - 1] + w);
  const ys = [0]; for (const hh of heights) ys.push(ys[ys.length - 1] + hh);
  const borders = [];
  for (const ci of cellInfo) {
    const x0 = xs[ci.c], x1 = xs[Math.min(nC, ci.c + ci.span)], y0 = ys[ci.r], y1 = ys[Math.min(nR, ci.r + ci.rspan)];
    const tcPr = kid(ci.tc, 'tcPr');
    const st = parts(ci.r, ci.c);
    let fill;
    for (const p of st) if (p.fill !== undefined) fill = p.fill;
    const own = fillEl(tcPr);
    if (own) fill = fillOf(own, cx);
    const rect = new Path2D(); rect.rect(x0, y0, x1 - x0, y1 - y0);
    await paintFill(g, fill, rect, x1 - x0, y1 - y0, cx.pkg);
    // borders: style, then the cell's own
    const side = (n, inner) => {
      let b;
      for (const p of st) { if (p.borders?.[n] !== undefined) b = p.borders[n]; else if (inner && p.borders?.[inner] !== undefined) b = p.borders[inner]; }
      const ownLn = kid(tcPr, { left: 'lnL', right: 'lnR', top: 'lnT', bottom: 'lnB' }[n]);
      if (ownLn) b = kid(ownLn, 'noFill') ? null : lineOf(ownLn, null, cx);
      return b;
    };
    borders.push([side('left', ci.c > 0 ? 'insideV' : null), x0, y0, x0, y1], [side('right', ci.c + ci.span < nC ? 'insideV' : null), x1, y0, x1, y1],
      [side('top', ci.r > 0 ? 'insideH' : null), x0, y0, x1, y0], [side('bottom', ci.r + ci.rspan < nR ? 'insideH' : null), x0, y1, x1, y1]);
    const chain = cellChain(st, cx);
    const anchor = attr(tcPr, 'anchor');
    const tb = cellBody(ci.tc, tcPr, anchor);
    drawText(g, tb, { x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, chain, cx, cx.info.text);
  }
  for (const [b, ax, ay, bx, by] of borders) {
    if (!b) continue;
    const p = new Path2D(); p.moveTo(ax, ay); p.lineTo(bx, by);
    strokeLine(g, b, p);
  }
}
function cellChain(st, cx) {
  let color = null, bold = false, italic = false;
  for (const p of st) { if (p.color) color = p.color; if (p.bold) bold = true; if (p.italic) italic = true; }
  const fake = bold || italic ? { localName: 'lvl1pPr', getAttribute: () => null, children: [{ localName: 'defRPr', getAttribute: n => (n === 'b' && bold ? '1' : n === 'i' && italic ? '1' : null), children: [] }] } : null;
  const lst = [cx.pkg.defaultTextStyle];
  if (fake) lst.push({ localName: 'lstStyle', children: [fake] });
  return { lst: lst.filter(Boolean), bodyPr: [], defaultColor: color };
}
function cellBody(tc, tcPr, anchor) {
  const tb = kid(tc, 'txBody');
  if (!tb) return null;
  // margins of the cell become the body insets
  const fakeBody = { localName: 'bodyPr', children: [], getAttribute: n => ({ lIns: attr(tcPr, 'marL') ?? '91440', rIns: attr(tcPr, 'marR') ?? '91440', tIns: attr(tcPr, 'marT') ?? '45720', bIns: attr(tcPr, 'marB') ?? '45720', anchor: anchor || 't' })[n] ?? null };
  return { localName: 'txBody', children: [fakeBody, ...kids(tb).filter(c => c.localName !== 'bodyPr')] };
}
