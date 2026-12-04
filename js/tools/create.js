// Create: QR code generator. These are plain static codes: the content is inside the code itself,
// so they never expire, never redirect through anyone's server and can't be switched off.
import { h, $$, lib, CDN, saveFile, canvasBlob, toast, loadImage, loadScript } from '../core.js';
import { field, select, checkbox } from '../ui.js';

const TYPES = [['url', 'Link'], ['text', 'Text'], ['wifi', 'Wi-Fi'], ['vcard', 'Contact'], ['email', 'Email'], ['tel', 'Phone'], ['sms', 'Text message']];
// [key, label, { half, multiline, type, placeholder, options, check }]
const FORMS = {
  url: [['url', 'Web address', { placeholder: 'example.com/menu', type: 'url' }]],
  text: [['text', 'Text', { multiline: true, placeholder: 'Anything you like' }]],
  wifi: [['ssid', 'Network name', { placeholder: 'Exactly as it appears on your phone' }], ['pass', 'Password', { placeholder: 'Leave empty for an open network' }],
    ['enc', 'Security', { options: [['WPA', 'WPA, WPA2 or WPA3 (most networks)'], ['WEP', 'WEP (very old routers)'], ['nopass', 'None (open network)']] }],
    ['hidden', 'This network is hidden', { check: true }]],
  vcard: [['first', 'First name', { half: true }], ['last', 'Last name', { half: true }], ['phone', 'Phone', { half: true, type: 'tel' }], ['email', 'Email', { half: true, type: 'email' }],
    ['org', 'Company', { half: true }], ['title', 'Job title', { half: true }], ['site', 'Website', { type: 'url' }], ['street', 'Street address'],
    ['city', 'City', { half: true }], ['zip', 'Postcode', { half: true }], ['country', 'Country']],
  email: [['to', 'Send to', { type: 'email', placeholder: 'name@example.com' }], ['subject', 'Subject'], ['body', 'Message', { multiline: true }]],
  tel: [['tel', 'Phone number', { type: 'tel', placeholder: '+1 555 123 4567' }]],
  sms: [['tel', 'Phone number', { type: 'tel', placeholder: '+1 555 123 4567' }], ['body', 'Message', { multiline: true, placeholder: 'Optional. Filled in for them to send.' }]],
};
const EMPTY_HINT = { url: 'Type a web address', text: 'Type some text', wifi: 'Type the network name', vcard: 'Add a name, phone or email', email: 'Type an email address', tel: 'Type a phone number', sms: 'Type a phone number' };

/* ---------- what goes inside the code ---------- */
const wesc = s => String(s).replace(/([\\;,:"])/g, '\\$1');
const vesc = s => String(s).trim().replace(/([\\;,])/g, '\\$1').replace(/\r?\n/g, '\\n');
export function payload(type, d) {
  const v = k => (d[k] ?? '').toString();
  switch (type) {
    case 'url': { const u = v('url').trim(); return u && !/^[a-z][a-z0-9+.-]*:/i.test(u) ? 'https://' + u : u; }
    case 'text': return v('text');
    case 'wifi': {
      if (!v('ssid')) return '';
      const enc = v('enc') || 'WPA';
      return `WIFI:T:${enc};S:${wesc(v('ssid'))};${enc !== 'nopass' ? `P:${wesc(v('pass'))};` : ''}${d.hidden ? 'H:true;' : ''};`;
    }
    case 'vcard': {
      if (!['first', 'last', 'phone', 'email', 'org'].some(k => v(k).trim())) return '';
      const L = ['BEGIN:VCARD', 'VERSION:3.0', `N:${vesc(v('last'))};${vesc(v('first'))};;;`, `FN:${vesc([v('first').trim(), v('last').trim()].filter(Boolean).join(' ') || v('org'))}`];
      if (v('org').trim()) L.push('ORG:' + vesc(v('org')));
      if (v('title').trim()) L.push('TITLE:' + vesc(v('title')));
      if (v('phone').trim()) L.push('TEL;TYPE=CELL:' + vesc(v('phone')));
      if (v('email').trim()) L.push('EMAIL:' + vesc(v('email')));
      if (v('site').trim()) L.push('URL:' + vesc(v('site')));
      if (['street', 'city', 'zip', 'country'].some(k => v(k).trim())) L.push(`ADR;TYPE=WORK:;;${vesc(v('street'))};${vesc(v('city'))};;${vesc(v('zip'))};${vesc(v('country'))}`);
      L.push('END:VCARD');
      return L.join('\r\n');
    }
    case 'email': {
      if (!v('to').trim()) return '';
      const q = [['subject', v('subject')], ['body', v('body')]].filter(([, x]) => x).map(([k, x]) => k + '=' + encodeURIComponent(x)).join('&');
      return 'mailto:' + v('to').trim() + (q ? '?' + q : '');
    }
    case 'tel': return v('tel').trim() ? 'tel:' + v('tel').replace(/[^\d+*#]/g, '') : '';
    case 'sms': return v('tel').trim() ? `SMSTO:${v('tel').replace(/[^\d+]/g, '')}:${v('body')}` : '';
  }
  return '';
}

/* ---------- drawing: one set of SVG paths, used for both the PNG and the SVG ---------- */
const f = n => +n.toFixed(3);
const rrect = (x, y, w, hh, [tl, tr, br, bl]) =>
  `M${f(x + tl)} ${f(y)}H${f(x + w - tr)}${tr ? `a${tr} ${tr} 0 0 1 ${tr} ${tr}` : ''}V${f(y + hh - br)}${br ? `a${br} ${br} 0 0 1 ${-br} ${br}` : ''}` +
  `H${f(x + bl)}${bl ? `a${bl} ${bl} 0 0 1 ${-bl} ${-bl}` : ''}V${f(y + tl)}${tl ? `a${tl} ${tl} 0 0 1 ${tl} ${-tl}` : ''}z`;
const circle = (cx, cy, r) => `M${f(cx - r)} ${f(cy)}a${r} ${r} 0 1 0 ${f(2 * r)} 0a${r} ${r} 0 1 0 ${f(-2 * r)} 0z`;

function encode(Q, text, ecl) {
  const qr = Q.qrcode(0, ecl);
  qr.addData(text, 'Byte');
  try { qr.make(); } catch { throw new Error('That is too much to fit in a QR code. Shorten the text, or link to a web page instead.'); }
  const n = qr.getModuleCount(), cells = new Uint8Array(n * n);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) cells[r * n + c] = qr.isDark(r, c) ? 1 : 0;
  return { n, dark: (r, c) => r >= 0 && c >= 0 && r < n && c < n && cells[r * n + c] === 1 };
}
const finder = (r, c, n) => (r < 7 && c < 7) || (r < 7 && c >= n - 7) || (r >= n - 7 && c < 7);
// centres of the small alignment squares, by QR version (from the QR code standard)
const ALIGN = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58], [6, 34, 62],
  [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74], [6, 30, 54, 78], [6, 30, 56, 82], [6, 30, 58, 86], [6, 34, 62, 90], [6, 28, 50, 72, 94], [6, 26, 50, 74, 98],
  [6, 30, 54, 78, 102], [6, 28, 54, 80, 106], [6, 32, 58, 84, 110], [6, 30, 58, 86, 114], [6, 34, 62, 90, 118], [6, 26, 50, 74, 98, 122], [6, 30, 54, 78, 102, 126],
  [6, 26, 52, 78, 104, 130], [6, 30, 56, 82, 108, 134], [6, 34, 60, 86, 112, 138], [6, 30, 58, 86, 114, 142], [6, 34, 62, 90, 118, 146], [6, 30, 54, 78, 102, 126, 150],
  [6, 24, 50, 76, 102, 128, 154], [6, 28, 54, 80, 106, 132, 158], [6, 32, 58, 84, 110, 136, 162], [6, 26, 54, 82, 110, 138, 166], [6, 30, 58, 86, 114, 142, 170]];
function alignCentres(n) {
  const pos = ALIGN[(n - 17) / 4 - 1] || [], out = [];
  for (const r of pos) for (const c of pos) if (!finder(r, c, n) && !finder(r - 2, c - 2, n) && !finder(r + 2, c + 2, n) && !finder(r - 2, c + 2, n) && !finder(r + 2, c - 2, n)) out.push([r, c]);
  return out;
}

/** Paths in module units. `q` is the quiet zone. */
function paths(M, o) {
  const { n, dark } = M, q = o.margin;
  // a clear square in the middle for the logo
  let hole = null;
  if (o.logo) {
    const side = Math.round(n * o.logoSize) | 1, a = (n - side) / 2;
    hole = { a: Math.floor(a), b: Math.ceil(a + side) - 1, side, at: a };
  }
  const inHole = (r, c) => hole && r >= hole.a && r <= hole.b && c >= hole.a && c <= hole.b;
  // alignment squares are drawn solid like the corners: scanners find them more reliably than when made of dots
  const aligns = alignCentres(n).filter(([r, c]) => !(hole && r + 2 >= hole.a && r - 2 <= hole.b && c + 2 >= hole.a && c - 2 <= hole.b));
  const inAlign = (r, c) => aligns.some(([ar, ac]) => Math.abs(r - ar) <= 2 && Math.abs(c - ac) <= 2);
  const on = (r, c) => dark(r, c) && !finder(r, c, n) && !inHole(r, c) && !inAlign(r, c);
  let mods = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) {
    if (!on(r, c)) continue;
    const x = c + q, y = r + q;
    if (o.dots === 'dots') mods += circle(x + 0.5, y + 0.5, 0.46);
    else if (o.dots === 'rounded') {
      const t = on(r - 1, c), b = on(r + 1, c), l = on(r, c - 1), rt = on(r, c + 1), R = 0.5;
      mods += rrect(x, y, 1, 1, [!t && !l ? R : 0, !t && !rt ? R : 0, !b && !rt ? R : 0, !b && !l ? R : 0]);
    } else mods += `M${x} ${y}h1v1h-1z`;
  }
  let outer = '', inner = '';
  for (const [r0, c0] of [[0, 0], [0, n - 7], [n - 7, 0]]) {
    const x = c0 + q, y = r0 + q;
    if (o.eyes === 'circle') { outer += circle(x + 3.5, y + 3.5, 3.5) + circle(x + 3.5, y + 3.5, 2.5); inner += circle(x + 3.5, y + 3.5, 1.5); }
    else {
      const [R1, R2, R3] = o.eyes === 'rounded' ? [2.2, 1.4, 1] : [0, 0, 0];
      outer += rrect(x, y, 7, 7, [R1, R1, R1, R1]) + rrect(x + 1, y + 1, 5, 5, [R2, R2, R2, R2]);
      inner += rrect(x + 2, y + 2, 3, 3, [R3, R3, R3, R3]);
    }
  }
  for (const [r, c] of aligns) {
    const x = c + q - 2, y = r + q - 2;
    if (o.eyes === 'circle') { outer += circle(x + 2.5, y + 2.5, 2.5) + circle(x + 2.5, y + 2.5, 1.5); inner += circle(x + 2.5, y + 2.5, 0.5); }
    else {
      const [R1, R2] = o.eyes === 'rounded' ? [1.4, 0.7] : [0, 0];
      outer += rrect(x, y, 5, 5, [R1, R1, R1, R1]) + rrect(x + 1, y + 1, 3, 3, [R2, R2, R2, R2]);
      inner += `M${x + 2} ${y + 2}h1v1h-1z`;
    }
  }
  return { mods, outer, inner, hole, N: n + 2 * q };
}
const capRatio = 0.13; // caption band height, as a share of the code's width

function drawCanvas(M, o, px, logoImg) {
  const P = paths(M, o), k = px / P.N, capH = o.caption.trim() ? Math.round(px * capRatio) : 0;
  const c = document.createElement('canvas'); c.width = px; c.height = px + capH;
  const g = c.getContext('2d');
  if (!o.transparent || o.fmt === 'jpg') { g.fillStyle = o.bg; g.fillRect(0, 0, c.width, c.height); }
  g.save(); g.scale(k, k);
  g.fillStyle = o.fg; g.fill(new Path2D(P.mods));
  g.fillStyle = o.eye; g.fill(new Path2D(P.outer), 'evenodd'); g.fill(new Path2D(P.inner));
  g.restore();
  if (P.hole && logoImg) {
    const pad = k * 0.5, box = P.hole.side * k, x = (P.hole.at + o.margin) * k, y = x;
    g.fillStyle = o.transparent && o.fmt !== 'jpg' ? '#ffffff' : o.bg;
    g.beginPath(); g.roundRect(x - pad / 2, y - pad / 2, box + pad, box + pad, box * 0.12); g.fill();
    const s = Math.min((box - pad) / logoImg.width, (box - pad) / logoImg.height);
    const w = logoImg.width * s, hh = logoImg.height * s;
    g.drawImage(logoImg, x + (box - w) / 2, y + (box - hh) / 2, w, hh);
  }
  if (capH) {
    let size = capH * 0.56;
    const font = s => `700 ${s}px Inter, system-ui, -apple-system, "Segoe UI", sans-serif`;
    g.font = font(size);
    const maxW = px * (o.margin ? 0.92 : 1);
    while (size > 8 && g.measureText(o.caption).width > maxW) g.font = font(size *= 0.92);
    g.fillStyle = o.fg; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(o.caption, px / 2, px + capH * (o.margin ? 0.38 : 0.55));
  }
  return c;
}

function svgText(M, o, logoUrl) {
  const P = paths(M, o), capN = o.caption.trim() ? P.N * capRatio : 0, W = P.N, H = P.N + capN;
  const x = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  let s = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${f(W)} ${f(H)}" width="${Math.round(W * 20)}" height="${Math.round(H * 20)}" shape-rendering="geometricPrecision">\n`;
  if (!o.transparent) s += `<rect width="${f(W)}" height="${f(H)}" fill="${o.bg}"/>\n`;
  s += `<path fill="${o.fg}" d="${P.mods}"/>\n<path fill="${o.eye}" fill-rule="evenodd" d="${P.outer}"/>\n<path fill="${o.eye}" d="${P.inner}"/>\n`;
  if (P.hole && logoUrl) {
    const at = P.hole.at + o.margin, box = P.hole.side;
    s += `<rect x="${f(at - 0.25)}" y="${f(at - 0.25)}" width="${f(box + 0.5)}" height="${f(box + 0.5)}" rx="${f(box * 0.12)}" fill="${o.transparent ? '#ffffff' : o.bg}"/>\n`;
    s += `<image x="${f(at + 0.25)}" y="${f(at + 0.25)}" width="${f(box - 0.5)}" height="${f(box - 0.5)}" preserveAspectRatio="xMidYMid meet" href="${logoUrl}"/>\n`;
  }
  if (capN) s += `<text x="${f(W / 2)}" y="${f(P.N + capN * (o.margin ? 0.38 : 0.55))}" dominant-baseline="middle" text-anchor="middle" font-family="Inter, system-ui, sans-serif" font-weight="700" font-size="${f(capN * 0.56)}" fill="${o.fg}">${x(o.caption)}</text>\n`;
  return s + '</svg>\n';
}

/* ---------- colour checks ---------- */
const lum = hex => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
function colourWarning(o) {
  const bg = o.transparent ? '#ffffff' : o.bg, a = lum(o.fg), b = lum(bg), e = lum(o.eye);
  if (a > b || e > b) return 'The code is lighter than its background. Many phone cameras can\'t read codes like that; use a dark code on a light background.';
  if ((b + 0.05) / (Math.max(a, e) + 0.05) < 3.5) return 'The colours are too close together. Phones may struggle to read it; make the code darker or the background lighter.';
  return o.transparent ? 'Transparent background: place it on something light so it can be scanned.' : '';
}

/* ---------- the tool ---------- */
const state = {
  type: 'url', data: { enc: 'WPA' },
  o: { fg: '#111111', bg: '#ffffff', eye: '#111111', eyeLinked: true, transparent: false, dots: 'square', eyes: 'square', margin: 4, ecl: 'M', logo: null, logoSize: 0.22, caption: '', fmt: 'png', px: 1024 },
};

const qrCode = {
  id: 'qr-code', cat: 'img-make', icon: 'qr', name: 'QR code generator', blurb: 'Links, Wi-Fi, contact cards and more. Codes never expire.',
  keywords: 'qr code generator wifi vcard contact menu link barcode scan free no expiry', noFiles: true, wideMain: true, action: 'Download QR code',
  async setup(ctx) {
    const Q = await lib('qrcode');
    const { o } = state;
    let logoImg = null, logoUrl = null, M = null, text = '';
    if (o.logo) await setLogo(o.logo);
    async function setLogo(file) {
      if (!file) { o.logo = null; logoImg = logoUrl = null; return; }
      const url = URL.createObjectURL(file);
      try {
        const img = await loadImage(url);
        // keep a PNG copy of the logo for the SVG file (works for SVG logos too)
        const s = Math.min(1, 512 / Math.max(img.naturalWidth || img.width, img.naturalHeight || img.height));
        const c = document.createElement('canvas'); c.width = Math.max(1, Math.round((img.naturalWidth || img.width) * s)); c.height = Math.max(1, Math.round((img.naturalHeight || img.height) * s));
        c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
        o.logo = file; logoImg = c; logoUrl = c.toDataURL('image/png');
      } catch { toast('That image could not be opened.', 'err'); o.logo = null; }
      finally { URL.revokeObjectURL(url); }
    }

    /* content form */
    const tabs = h('div', { class: 'tabs qr-tabs', role: 'tablist' });
    const form = h('div', { class: 'qr-form' });
    const drawTabs = () => tabs.replaceChildren(...TYPES.map(([k, label]) => h('button', {
      type: 'button', role: 'tab', class: 'tab' + (k === state.type ? ' on' : ''), 'aria-selected': String(k === state.type),
      onclick: () => { state.type = k; drawTabs(); drawForm(); update(); },
    }, label)));
    function drawForm() {
      const d = state.data, kids = [];
      let halves = [];
      const flush = () => { if (halves.length) kids.push(h('div', { class: 'two' }, ...halves)); halves = []; };
      for (const [k, label, opt = {}] of FORMS[state.type]) {
        let ctl;
        if (opt.check) { flush(); kids.push(checkbox(label, !!d[k], v => { d[k] = v; update(); })); continue; }
        if (opt.options) ctl = select(opt.options, d[k] || opt.options[0][0], v => { d[k] = v; update(); });
        else {
          ctl = h(opt.multiline ? 'textarea' : 'input', { class: 'input', type: opt.multiline ? null : (opt.type || 'text'), placeholder: opt.placeholder || '', rows: opt.multiline ? 4 : null, autocomplete: 'off', spellcheck: opt.type ? 'false' : null });
          ctl.value = d[k] || '';
          ctl.addEventListener('input', () => { d[k] = ctl.value; update(); });
        }
        const fl = field(label, ctl);
        if (opt.half) halves.push(fl); else { flush(); kids.push(fl); }
      }
      flush();
      form.replaceChildren(...kids);
    }

    /* preview */
    const prev = h('canvas', { class: 'qr-canvas', role: 'img', 'aria-label': 'QR code preview' });
    const check = h('p', { class: 'qr-check', 'aria-live': 'polite' });
    const warn = h('p', { class: 'warn-text qr-warn' });
    const info = h('p', { class: 'muted qr-info' });
    const copyBtn = h('button', { type: 'button', class: 'btn ghost sm', onclick: copyImage }, 'Copy image');
    const empty = h('div', { class: 'qr-empty' });
    ctx.main.append(h('div', { class: 'qr-layout' },
      h('div', { class: 'panel' }, h('h3', {}, 'What should it open?'), tabs, form),
      h('div', { class: 'panel qr-preview' }, h('div', { class: 'qr-stage' + (o.transparent ? ' checker' : '') }, prev, empty), check, warn, info, h('div', { class: 'row center' }, copyBtn))));

    /* style options */
    const eyeIn = h('input', { type: 'color', class: 'input color', value: o.eye, oninput: e => { o.eye = e.target.value; o.eyeLinked = false; update(); } });
    const fgIn = h('input', { type: 'color', class: 'input color', value: o.fg, oninput: e => { o.fg = e.target.value; if (o.eyeLinked) { o.eye = o.fg; eyeIn.value = o.fg; } update(); } });
    const bgIn = h('input', { type: 'color', class: 'input color', value: o.bg, oninput: e => { o.bg = e.target.value; update(); } });
    const logoName = h('span', { class: 'muted qr-logo-name' });
    const logoInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/svg+xml,image/gif', class: 'sr-only', 'aria-label': 'Choose logo' });
    const logoRemove = h('button', { type: 'button', class: 'btn ghost sm', onclick: async () => { await setLogo(null); drawLogo(); update(); } }, 'Remove');
    const logoSize = h('div', {}, field('Logo size', select([['0.18', 'Small'], ['0.22', 'Medium'], ['0.27', 'Large']], String(o.logoSize), v => { o.logoSize = +v; update(); })));
    const eclWrap = h('div', {});
    const drawLogo = () => {
      logoName.textContent = o.logo ? o.logo.name : 'None';
      logoRemove.hidden = logoSize.hidden = !o.logo;
      eclWrap.replaceChildren(o.logo
        ? h('p', { class: 'muted' }, 'With a logo the code uses the strongest error correction, so it still scans with the middle covered.')
        : field('Error correction', select([['L', 'Low: smallest code'], ['M', 'Medium (recommended)'], ['Q', 'High'], ['H', 'Highest: survives damage']], o.ecl, v => { o.ecl = v; update(); }), 'Higher settings make a denser code that still scans when scratched or partly covered.'));
    };
    logoInput.addEventListener('change', async () => { if (logoInput.files[0]) { await setLogo(logoInput.files[0]); drawLogo(); update(); } logoInput.value = ''; });
    const fmts = [['png', 'PNG image'], ['jpg', 'JPG image'], ...(CDN ? [] : [['svg', 'SVG (sharp at any size, for print)']])];
    if (!fmts.some(([k]) => k === o.fmt)) o.fmt = 'png';
    const sizeWrap = h('div', { hidden: o.fmt === 'svg' }, field('Image size', select([['512', '512 × 512 px'], ['1024', '1024 × 1024 px'], ['2048', '2048 × 2048 px'], ['4096', '4096 × 4096 px (posters)']], String(o.px), v => (o.px = +v))));
    const capIn = h('input', { class: 'input', value: o.caption, maxlength: 40, placeholder: 'e.g. Scan for the menu', oninput: e => { o.caption = e.target.value; update(); } });
    ctx.side.append(
      h('h3', { class: 'side-sub' }, 'Colours'),
      h('div', { class: 'two' }, field('Code', fgIn), field('Background', bgIn)),
      checkbox('Transparent background', o.transparent, v => { o.transparent = v; $$('.qr-stage', ctx.main).forEach(s => s.classList.toggle('checker', v)); update(); }),
      field('Corner squares', eyeIn),
      h('h3', { class: 'side-sub' }, 'Shape'),
      h('div', { class: 'two' },
        field('Dots', select([['square', 'Square'], ['rounded', 'Rounded'], ['dots', 'Round dots']], o.dots, v => { o.dots = v; update(); })),
        field('Corners', select([['square', 'Square'], ['rounded', 'Rounded'], ['circle', 'Circle']], o.eyes, v => { o.eyes = v; update(); }))),
      field('Border', select([['4', 'Standard (recommended)'], ['2', 'Thin'], ['0', 'None']], String(o.margin), v => { o.margin = +v; update(); }), 'Scanners need a clear border. Only remove it if the code sits on a plain light area.'),
      h('h3', { class: 'side-sub' }, 'Logo and label'),
      h('div', { class: 'row qr-logo-row' }, h('label', { class: 'btn ghost sm' }, logoInput, 'Choose logo'), logoName, logoRemove),
      logoSize,
      field('Text under the code', capIn),
      eclWrap,
      h('h3', { class: 'side-sub' }, 'Save as'),
      field('Format', select(fmts, o.fmt, v => { o.fmt = v; sizeWrap.hidden = v === 'svg'; update(); })),
      sizeWrap);
    drawTabs(); drawForm(); drawLogo();

    /* live update + scan test */
    let raf = 0, checkTimer = 0, gen = 0;
    function update() { cancelAnimationFrame(raf); raf = requestAnimationFrame(render); }
    function render() {
      text = payload(state.type, state.data);
      const my = ++gen;
      warn.textContent = '';
      if (!text) {
        M = null; prev.hidden = true; empty.hidden = false; empty.textContent = EMPTY_HINT[state.type] + ' and your code appears here.';
        check.textContent = info.textContent = ''; copyBtn.disabled = true;
        ctx.setReady(false, EMPTY_HINT[state.type] + ' first.');
        return;
      }
      try { M = encode(Q, text, o.logo ? 'H' : o.ecl); }
      catch (e) { M = null; prev.hidden = true; empty.hidden = false; empty.textContent = e.message; check.textContent = info.textContent = ''; copyBtn.disabled = true; ctx.setReady(false, e.message); return; }
      const c = drawCanvas(M, o, 600, logoImg);
      prev.width = c.width; prev.height = c.height;
      prev.getContext('2d').drawImage(c, 0, 0);
      prev.hidden = false; empty.hidden = true; copyBtn.disabled = false;
      warn.textContent = colourWarning(o);
      const bytes = new TextEncoder().encode(text).length;
      info.textContent = `${M.n} × ${M.n} squares · ${bytes} characters inside.` + (M.n > 57 ? ' Dense codes need printing at least 3 cm (1¼ in) wide.' : '');
      check.className = 'qr-check'; check.textContent = 'Checking it scans…';
      ctx.setReady(true);
      clearTimeout(checkTimer);
      checkTimer = setTimeout(async () => {
        const res = await scanTest(c, text).catch(() => null);
        if (my !== gen) return;
        if (res === true) { check.className = 'qr-check ok'; check.textContent = '✓ Tested: this code scans correctly.'; }
        else if (res === false) { check.className = 'qr-check bad'; check.textContent = '✗ This code did not scan in our test. Try more contrast, square dots or a smaller logo.'; }
        else check.textContent = '';
      }, 250);
    }
    async function finalCanvas() { return drawCanvas(M, o, o.px, logoImg); }
    async function copyImage() {
      if (!M) return;
      try {
        const blob = await canvasBlob(drawCanvas(M, { ...o, fmt: 'png' }, 1024, logoImg), 'image/png');
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        toast('Copied. Paste it into a document or message.');
      } catch { toast('Your browser would not copy the image. Use Download instead.', 'err'); }
    }
    render();
    ctx.action(async () => {
      if (!M) return null;
      const slug = (state.type === 'url' ? text.replace(/^https?:\/\/(www\.)?/i, '') : state.type === 'wifi' ? 'wifi-' + state.data.ssid : state.type === 'vcard' ? [state.data.first, state.data.last].join('-') : state.type)
        .normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'code';
      const name = `qr-${slug}.${o.fmt}`;
      const blob = o.fmt === 'svg' ? new Blob([svgText(M, o, logoUrl)], { type: 'image/svg+xml' })
        : await canvasBlob(await finalCanvas(), o.fmt === 'jpg' ? 'image/jpeg' : 'image/png', 0.95);
      if (await saveFile(name, blob)) toast(`Saved ${name}`);
      return null;
    });
  },
};

/** Reads the code back with a QR scanner, at a size like a phone camera would see. */
async function scanTest(c, text) {
  const jsQR = await loadScript('image/jsQR.js', 'jsQR');
  const s = 360 / c.width, hh = Math.round(c.height * s), t = document.createElement('canvas');
  t.width = 420; t.height = hh + 60;
  const g = t.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#fff'; g.fillRect(0, 0, t.width, t.height); // a white page around it, as when printed
  g.drawImage(c, 30, 30, 360, hh);
  const res = jsQR(g.getImageData(0, 0, t.width, t.height).data, t.width, t.height, { inversionAttempts: 'dontInvert' });
  if (!res) return false;
  return new TextDecoder().decode(new Uint8Array(res.binaryData)) === text;
}

export const tools = [qrCode];
