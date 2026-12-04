// Edit & sign: visual editor, signatures, form filling, page numbers, watermark, crop, flatten, metadata.
import { h, $, $$, L, openPdf, openRender, saveDoc, baseName, renderPage, safeText, hexColor, visualBox, toPdf, anchorFor, parseRanges, modal, loadImage, canvasBlob, readBytes, embedImageFile, toast } from '../core.js';
import { field, choice, select, numberInput, checkbox, svg, iconBtn } from '../ui.js';
import { PDF } from './organize.js';

const FONTS = {
  helv: { label: 'Helvetica', css: 'Helvetica, Arial, sans-serif', std: ['Helvetica', 'HelveticaBold'], base: 0.93 },
  times: { label: 'Times', css: '"Times New Roman", Times, serif', std: ['TimesRoman', 'TimesRomanBold'], base: 0.9 },
  cour: { label: 'Courier', css: '"Courier New", Courier, monospace', std: ['Courier', 'CourierBold'], base: 0.85 },
};
const uid = () => Math.random().toString(36).slice(2, 9);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

/* ================= Signature maker ================= */
const SIG_KEY = 'paperbench-signatures';
const savedSigs = () => { try { return JSON.parse(localStorage.getItem(SIG_KEY) || '[]'); } catch { return []; } };
const storeSigs = list => { try { localStorage.setItem(SIG_KEY, JSON.stringify(list.slice(0, 6))); } catch { /* storage unavailable */ } };

function trimCanvas(c) {
  const g = c.getContext('2d'), { width: w, height: ht } = c, d = g.getImageData(0, 0, w, ht).data;
  let x0 = w, y0 = ht, x1 = -1, y1 = -1;
  for (let y = 0; y < ht; y++) for (let x = 0; x < w; x++) if (d[(y * w + x) * 4 + 3] > 10) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  if (x1 < 0) return null;
  const p = 6, o = h('canvas', { width: x1 - x0 + 1 + p * 2, height: y1 - y0 + 1 + p * 2 });
  o.getContext('2d').drawImage(c, x0 - p, y0 - p, o.width, o.height, 0, 0, o.width, o.height);
  return o;
}

export async function makeSignature(kind = 'signature') {
  let tab = 'draw', color = '#14213d';
  const pad = h('canvas', { class: 'sig-pad', width: 1200, height: 400, 'aria-label': 'Draw your signature here' });
  const g = pad.getContext('2d');
  let drawing = false, last = null, inked = false;
  const pos = e => { const r = pad.getBoundingClientRect(); return [(e.clientX - r.left) * pad.width / r.width, (e.clientY - r.top) * pad.height / r.height]; };
  pad.addEventListener('pointerdown', e => { drawing = true; last = pos(e); pad.setPointerCapture(e.pointerId); });
  pad.addEventListener('pointermove', e => {
    if (!drawing) return;
    const p = pos(e);
    g.strokeStyle = color; g.lineWidth = 7; g.lineCap = g.lineJoin = 'round';
    g.beginPath(); g.moveTo(...last); g.lineTo(...p); g.stroke(); last = p; inked = true;
  });
  pad.addEventListener('pointerup', () => (drawing = false));
  const typed = h('input', { class: 'input', placeholder: kind === 'initials' ? 'Your initials' : 'Your full name', 'aria-label': 'Type your name' });
  const fonts = ['Caveat', 'Dancing Script', 'Great Vibes'];
  let font = fonts[1];
  const fontPick = h('div', { class: 'sig-fonts' });
  const drawFonts = () => fontPick.replaceChildren(...fonts.map(f => h('button', { type: 'button', class: 'sig-font' + (f === font ? ' on' : ''), style: { fontFamily: `"${f}", cursive`, color }, onclick: () => { font = f; drawFonts(); } }, typed.value || 'Your name')));
  typed.addEventListener('input', drawFonts);
  drawFonts();
  let upImg = null;
  const up = h('input', { type: 'file', accept: 'image/*', class: 'input' });
  const upPrev = h('div', { class: 'sig-up' });
  up.addEventListener('change', async () => {
    if (!up.files[0]) return;
    const u = URL.createObjectURL(up.files[0]); upImg = await loadImage(u);
    upPrev.replaceChildren(h('img', { src: u, alt: 'Uploaded signature' }));
  });
  const colors = h('div', { class: 'row' }, ['#14213d', '#1d4ed8', '#111111', '#b91c1c'].map(c => h('button', { type: 'button', class: 'swatch', style: { background: c }, 'aria-label': 'Ink colour ' + c, onclick: () => { color = c; drawFonts(); } })));
  const panes = {
    draw: h('div', {}, pad, h('div', { class: 'row spread' }, colors, h('button', { type: 'button', class: 'btn ghost sm', onclick: () => { g.clearRect(0, 0, pad.width, pad.height); inked = false; } }, 'Clear'))),
    type: h('div', {}, typed, fontPick, colors.cloneNode(true)),
    upload: h('div', {}, up, upPrev, h('p', { class: 'muted' }, 'A photo of your signature on white paper works well. The white background is removed.')),
  };
  // cloned colour buttons need their own handlers
  $$('button', panes.type.lastChild).forEach((b, i) => b.addEventListener('click', () => { color = ['#14213d', '#1d4ed8', '#111111', '#b91c1c'][i]; drawFonts(); }));
  const tabs = h('div', { class: 'tabs', role: 'tablist' }, ['draw', 'type', 'upload'].map(t => h('button', { type: 'button', role: 'tab', class: 'tab' + (t === tab ? ' on' : ''), onclick: e => { tab = t; $$('.tab', tabs).forEach(b => b.classList.toggle('on', b === e.currentTarget)); Object.entries(panes).forEach(([k, p]) => (p.hidden = k !== t)); } }, t[0].toUpperCase() + t.slice(1))));
  Object.entries(panes).forEach(([k, p]) => (p.hidden = k !== tab));
  const ok = await modal({
    title: kind === 'initials' ? 'Create your initials' : 'Create your signature', wide: true,
    body: h('div', { class: 'sig-maker' }, tabs, ...Object.values(panes)),
    actions: [{ label: 'Cancel' }, { label: 'Use signature', primary: true, value: true }],
  });
  if (!ok) return null;
  let out = null;
  if (tab === 'draw' && inked) out = trimCanvas(pad);
  if (tab === 'type' && typed.value.trim()) {
    await document.fonts.load(`120px "${font}"`).catch(() => {});
    const c = h('canvas', { width: 1600, height: 360 }), cg = c.getContext('2d');
    cg.font = `140px "${font}", cursive`; cg.fillStyle = color; cg.textBaseline = 'middle';
    cg.fillText(typed.value.trim(), 40, 180);
    out = trimCanvas(c);
  }
  if (tab === 'upload' && upImg) {
    const c = h('canvas', { width: upImg.naturalWidth, height: upImg.naturalHeight }), cg = c.getContext('2d');
    cg.drawImage(upImg, 0, 0);
    const id = cg.getImageData(0, 0, c.width, c.height), d = id.data;
    for (let i = 0; i < d.length; i += 4) { const lum = 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2]; d[i + 3] = lum > 200 ? 0 : lum > 150 ? Math.round((200 - lum) * 5) : 255; }
    cg.putImageData(id, 0, 0);
    out = trimCanvas(c);
  }
  if (!out) { toast('Nothing was drawn or typed.', 'err'); return null; }
  const sig = { id: uid(), src: out.toDataURL('image/png'), ratio: out.height / out.width, kind };
  storeSigs([sig, ...savedSigs()]);
  return sig;
}

/* ================= Visual editor (Edit PDF + Sign PDF) ================= */
function editorTool({ id, icon, name, blurb, keywords, signFirst }) {
  return {
    id, cat: 'edit', icon, name, blurb, accept: PDF, keywords, wideMain: true,
    async setup(ctx) {
      const f = ctx.files[0];
      const src = await openRender(f);
      if (!src) return false;
      ctx.main.classList.add('editor');
      let els = [], sel = null, mode = signFirst ? 'select' : 'text', pending = null, history = [];
      const props = { color: '#111111', size: 14, font: 'helv', bold: false, stroke: 2.5 };
      const snapshot = () => { history.push(JSON.stringify(els)); if (history.length > 60) history.shift(); };

      /* toolbar */
      const MODES = [
        ['select', 'Select', '<path d="M5 3l14 8-6 2-2 6z"/>'],
        ['text', 'Text', '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>'],
        ['draw', 'Draw', '<path d="M3 17c3 0 4-9 7-9 2 0 0 8 2 8s2-4 4-4 2 3 5 3"/>'],
        ['rect', 'Box', '<rect x="4" y="6" width="16" height="12" rx="1"/>'],
        ['whiteout', 'Whiteout', '<rect x="4" y="6" width="16" height="12" rx="1" fill="currentColor" opacity=".25"/><path d="M8 12h8"/>'],
        ['highlight', 'Highlight', '<path d="M4 20h7M14 4l6 6-8 8H6v-6z"/>'],
        ['check', 'Tick', '<path d="M5 12l5 5 9-11"/>'],
      ];
      const modeBtns = MODES.map(([m, label, ic]) => h('button', { type: 'button', class: 'tool-btn', 'data-mode': m, title: label, onclick: () => setMode(m) }, svg(ic, 20), h('span', {}, label)));
      const imgInput = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', class: 'sr-only' });
      imgInput.addEventListener('change', async () => {
        const file = imgInput.files[0]; imgInput.value = '';
        if (!file) return;
        const u = URL.createObjectURL(file); const im = await loadImage(u);
        const c = h('canvas', { width: im.naturalWidth, height: im.naturalHeight }); c.getContext('2d').drawImage(im, 0, 0);
        URL.revokeObjectURL(u);
        pending = { type: 'image', src: c.toDataURL(file.type === 'image/jpeg' ? 'image/jpeg' : 'image/png', 0.92), ratio: im.naturalHeight / im.naturalWidth, w: 180 };
        setMode('place');
      });
      const toolbar = h('div', { class: 'ed-toolbar' },
        h('div', { class: 'ed-modes' }, modeBtns,
          h('button', { type: 'button', class: 'tool-btn', title: 'Image', onclick: () => imgInput.click() }, svg('<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="2"/><path d="M21 16l-5-5-9 9"/>', 20), h('span', {}, 'Image')),
          h('button', { type: 'button', class: 'tool-btn accent', title: 'Signature', onclick: () => startSign('signature') }, svg('<path d="M3 17c3 0 4-9 7-9 2 0 0 8 2 8s2-4 4-4 2 3 5 3"/><path d="M3 21h18"/>', 20), h('span', {}, 'Sign')),
          imgInput),
        h('div', { class: 'ed-props' },
          h('label', { class: 'prop', title: 'Colour' }, h('input', { type: 'color', value: props.color, 'aria-label': 'Colour', oninput: e => setProp('color', e.target.value) })),
          select(Object.entries(FONTS).map(([k, v]) => [k, v.label]), props.font, v => setProp('font', v)),
          h('label', { class: 'prop' }, h('span', { class: 'sr-only' }, 'Size'), numberInput(props.size, { min: 4, max: 144, onInput: v => v > 0 && setProp('size', v) })),
          h('button', { type: 'button', class: 'tool-btn sq', title: 'Bold', 'aria-pressed': 'false', onclick: e => { setProp('bold', !props.bold); e.currentTarget.setAttribute('aria-pressed', String(props.bold)); } }, h('b', {}, 'B')),
          iconBtn('rotL', 'Undo', () => undo()),
          iconBtn('trash', 'Delete selected', () => removeSel())));
      const hint = h('p', { class: 'ed-hint' });
      const pagesBox = h('div', { class: 'ed-pages' });
      ctx.main.append(toolbar, hint, pagesBox);

      /* side: saved signatures */
      const sigList = h('div', { class: 'sig-list' });
      const drawSigs = () => sigList.replaceChildren(...savedSigs().map(s => h('div', { class: 'sig-item' },
        h('button', { type: 'button', class: 'sig-use', title: 'Place this signature', onclick: () => { pending = { type: 'image', src: s.src, ratio: s.ratio, w: s.kind === 'initials' ? 70 : 160 }; setMode('place'); } }, h('img', { src: s.src, alt: 'Saved signature' })),
        iconBtn('x', 'Forget this signature', () => { storeSigs(savedSigs().filter(x => x.id !== s.id)); drawSigs(); }))));
      ctx.side.append(
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn ghost', onclick: () => startSign('signature') }, '+ Signature'),
          h('button', { type: 'button', class: 'btn ghost', onclick: () => startSign('initials') }, '+ Initials')),
        sigList,
        h('button', { type: 'button', class: 'btn ghost sm', onclick: () => { pending = { type: 'text', text: new Date().toLocaleDateString() }; setMode('place'); } }, 'Add today’s date'),
        h('p', { class: 'muted' }, 'Signatures are kept in this browser only, so you can reuse them next time.'));
      drawSigs();
      async function startSign(kind) {
        const s = await makeSignature(kind);
        if (!s) return;
        drawSigs();
        pending = { type: 'image', src: s.src, ratio: s.ratio, w: kind === 'initials' ? 70 : 160 };
        setMode('place');
      }

      /* pages */
      const pageViews = [];
      for (let i = 1; i <= src.numPages; i++) {
        const p = await src.getPage(i);
        const vp = p.getViewport({ scale: 1 });
        const layer = h('div', { class: 'ed-layer', 'data-page': i - 1 });
        const wrap = h('div', { class: 'ed-page', style: { aspectRatio: `${vp.width} / ${vp.height}`, maxWidth: Math.round(vp.width * 1.6) + 'px' } },
          h('div', { class: 'ed-canvas' }), layer, h('span', { class: 'ed-num' }, `${i} / ${src.numPages}`));
        pagesBox.append(wrap);
        pageViews.push({ wrap, layer, vw: vp.width, vh: vp.height, rendered: false, n: i });
      }
      const ro = new ResizeObserver(() => pageViews.forEach(v => v.wrap.style.setProperty('--s', v.wrap.clientWidth / v.vw)));
      pageViews.forEach(v => ro.observe(v.wrap));
      let rq = Promise.resolve();
      const io = new IntersectionObserver(ents => ents.forEach(en => {
        const v = pageViews.find(p => p.wrap === en.target);
        if (!en.isIntersecting || v.rendered) return;
        v.rendered = true;
        rq = rq.then(async () => {
          const c = await renderPage(src, v.n, { scale: Math.min(3, (v.wrap.clientWidth / v.vw) * (window.devicePixelRatio || 1)) });
          v.wrap.querySelector('.ed-canvas').append(c);
        });
      }), { rootMargin: '600px' });
      pageViews.forEach(v => io.observe(v.wrap));

      /* rendering of elements */
      const pct = (v, of) => (v / of * 100) + '%';
      function draw() {
        for (const v of pageViews) {
          const keep = new Set();
          for (const el of els.filter(e => e.page === v.n - 1)) {
            keep.add(el.id);
            let node = v.layer.querySelector(`[data-id="${el.id}"]`);
            if (!node) { node = makeNode(el); v.layer.append(node); }
            Object.assign(node.style, { left: pct(el.x, v.vw), top: pct(el.y, v.vh) });
            if (el.type !== 'text') Object.assign(node.style, { width: pct(el.w, v.vw), height: pct(el.h, v.vh) });
            node.classList.toggle('sel', sel === el.id);
            styleNode(node, el, v);
          }
          for (const n of $$('.ed-el', v.layer)) if (!keep.has(n.dataset.id)) n.remove();
        }
        ctx.setReady(els.length > 0, 'Add text, a signature or a drawing to a page first.');
      }
      function styleNode(node, el, v) {
        if (el.type === 'text') {
          const t = node.querySelector('.ed-text');
          Object.assign(t.style, { color: el.color, fontFamily: FONTS[el.font].css, fontWeight: el.bold ? '700' : '400', fontSize: `calc(var(--s) * ${el.size}px)` });
        }
        if (el.type === 'rect') Object.assign(node.style, { border: `calc(var(--s) * ${el.stroke}px) solid ${el.color}`, background: 'transparent' });
        if (el.type === 'whiteout') node.style.background = '#fff';
        if (el.type === 'highlight') node.style.background = el.color + '66';
        if (el.type === 'draw') {
          const s = node.querySelector('svg');
          s.setAttribute('viewBox', `0 0 ${el.w} ${el.h}`);
          s.innerHTML = `<polyline fill="none" stroke="${el.color}" stroke-width="${el.stroke}" stroke-linecap="round" stroke-linejoin="round" points="${el.pts.map(([x, y]) => `${x - el.x},${y - el.y}`).join(' ')}"/>`;
        }
        if (el.type === 'check') { const s = node.querySelector('svg'); s.innerHTML = `<path d="M3 12l6 6 12-14" fill="none" stroke="${el.color}" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>`; }
      }
      function makeNode(el) {
        const node = h('div', { class: 'ed-el ' + el.type, 'data-id': el.id });
        if (el.type === 'text') {
          const t = h('div', { class: 'ed-text', contenteditable: 'plaintext-only', spellcheck: 'false' });
          if (t.contentEditable !== 'plaintext-only') t.contentEditable = 'true';
          t.textContent = el.text;
          t.addEventListener('focus', () => { snapshot(); sel = el.id; draw(); });
          t.addEventListener('input', () => { el.text = t.innerText.replace(/\n$/, ''); });
          t.addEventListener('blur', () => { if (!el.text.trim()) { els = els.filter(e => e !== el); if (sel === el.id) sel = null; draw(); } });
          node.append(h('span', { class: 'grab', title: 'Drag to move' }, svg('grip', 14)), t);
        }
        if (el.type === 'image') node.append(h('img', { src: el.src, alt: '', draggable: 'false' }));
        if (el.type === 'draw' || el.type === 'check') node.append(document.createElementNS('http://www.w3.org/2000/svg', 'svg'));
        if (el.type === 'check') node.querySelector('svg').setAttribute('viewBox', '0 0 24 24');
        if (el.type !== 'text') node.append(h('span', { class: 'handle', title: 'Drag to resize' }));
        return node;
      }

      /* interaction */
      const ptOf = (e, v) => { const r = v.layer.getBoundingClientRect(); return [clamp((e.clientX - r.left) / r.width * v.vw, 0, v.vw), clamp((e.clientY - r.top) / r.height * v.vh, 0, v.vh)]; };
      function setMode(m) {
        mode = m;
        modeBtns.forEach(b => b.classList.toggle('on', b.dataset.mode === m));
        pagesBox.dataset.mode = m;
        hint.textContent = {
          select: 'Click an item to select it. Drag to move, drag the corner to resize, press Delete to remove.',
          text: 'Click anywhere on a page to type.',
          draw: 'Draw on a page with your mouse, finger or pen.',
          rect: 'Drag on a page to draw a box.',
          whiteout: 'Drag over anything you want to cover with white.',
          highlight: 'Drag over text to highlight it.',
          check: 'Click to place a tick mark.',
          place: 'Click on a page where it should go.',
        }[m];
      }
      function removeSel() {
        if (!sel) return;
        snapshot(); els = els.filter(e => e.id !== sel); sel = null; draw();
      }
      function undo() { if (!history.length) return; els = JSON.parse(history.pop()); sel = null; for (const v of pageViews) v.layer.replaceChildren(); draw(); }
      function setProp(k, v) {
        props[k] = v;
        const el = els.find(e => e.id === sel);
        if (el && (k in el)) { snapshot(); el[k] = v; draw(); }
      }
      document.addEventListener('keydown', function onKey(e) {
        if (!ctx.alive() || !document.body.contains(pagesBox)) { document.removeEventListener('keydown', onKey); return; }
        if (e.target.closest?.('.ed-text, input, textarea, select')) return;
        if ((e.key === 'Delete' || e.key === 'Backspace') && sel) { e.preventDefault(); removeSel(); }
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo(); }
        if (e.key === 'Escape') { sel = null; pending = null; setMode('select'); draw(); }
      });

      for (const v of pageViews) {
        v.layer.addEventListener('pointerdown', e => {
          const page = v.n - 1;
          const [x, y] = ptOf(e, v);
          const hit = e.target.closest('.ed-el');
          if (hit && mode !== 'draw') {
            const el = els.find(q => q.id === hit.dataset.id);
            if (!el) return;
            sel = el.id; draw();
            const onText = e.target.closest('.ed-text');
            if (onText) return; // typing, not dragging
            e.preventDefault();
            snapshot();
            const resizing = e.target.classList.contains('handle');
            const start = { x, y, ex: el.x, ey: el.y, ew: el.w, eh: el.h, pts: el.pts?.map(p => [...p]) };
            const move = ev => {
              const [mx, my] = ptOf(ev, v);
              if (resizing) {
                let nw = Math.max(6, start.ew + mx - x), nh = Math.max(6, start.eh + my - y);
                if (el.type === 'image' || el.type === 'check' || el.type === 'draw') nh = nw * (start.eh / start.ew);
                if (el.type === 'draw') { const kx = nw / start.ew, ky = nh / start.eh; el.pts = start.pts.map(([px, py]) => [start.ex + (px - start.ex) * kx, start.ey + (py - start.ey) * ky]); }
                el.w = nw; el.h = nh;
              } else {
                const dx = mx - x, dy = my - y;
                el.x = clamp(start.ex + dx, -el.w / 2, v.vw - 4); el.y = clamp(start.ey + dy, -4, v.vh - 4);
                if (el.pts) el.pts = start.pts.map(([px, py]) => [px + (el.x - start.ex), py + (el.y - start.ey)]);
              }
              draw();
            };
            const upFn = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', upFn); };
            window.addEventListener('pointermove', move); window.addEventListener('pointerup', upFn);
            return;
          }
          if (mode === 'select') { sel = null; draw(); document.activeElement?.blur?.(); return; }
          e.preventDefault();
          if (mode === 'text' || (mode === 'place' && pending?.type === 'text')) {
            snapshot();
            const el = { id: uid(), page, type: 'text', x, y: y - props.size * 0.6, w: 0, h: 0, text: pending?.text || '', size: props.size, font: props.font, bold: props.bold, color: props.color };
            els.push(el); sel = el.id; draw();
            const t = v.layer.querySelector(`[data-id="${el.id}"] .ed-text`);
            const focusEnd = () => { t.focus({ preventScroll: true }); const r = document.createRange(); r.selectNodeContents(t); r.collapse(false); getSelection().removeAllRanges(); getSelection().addRange(r); };
            focusEnd();
            v.layer.addEventListener('pointerup', () => { if (document.activeElement !== t) focusEnd(); }, { once: true });
            if (mode === 'place') { pending = null; setMode('select'); }
            return;
          }
          if (mode === 'place' && pending) {
            snapshot();
            const w = pending.w, ht = w * pending.ratio;
            const el = { id: uid(), page, type: 'image', x: clamp(x - w / 2, 0, v.vw - w), y: clamp(y - ht / 2, 0, v.vh - ht), w, h: ht, src: pending.src };
            els.push(el); sel = el.id; pending = null; setMode('select'); draw();
            return;
          }
          if (mode === 'check') {
            snapshot();
            const s = props.size * 1.2;
            els.push({ id: uid(), page, type: 'check', x: x - s / 2, y: y - s / 2, w: s, h: s, color: props.color });
            draw(); return;
          }
          snapshot();
          const el = mode === 'draw'
            ? { id: uid(), page, type: 'draw', x, y, w: 1, h: 1, pts: [[x, y]], color: props.color, stroke: props.stroke }
            : { id: uid(), page, type: mode, x, y, w: 1, h: 1, color: mode === 'highlight' ? '#ffe14d' : props.color, stroke: 1.5 };
          els.push(el);
          v.layer.setPointerCapture(e.pointerId);
          const move = ev => {
            const [mx, my] = ptOf(ev, v);
            if (el.type === 'draw') {
              el.pts.push([mx, my]);
              const xs = el.pts.map(p => p[0]), ys = el.pts.map(p => p[1]);
              el.x = Math.min(...xs); el.y = Math.min(...ys); el.w = Math.max(1, Math.max(...xs) - el.x); el.h = Math.max(1, Math.max(...ys) - el.y);
            } else { el.x = Math.min(x, mx); el.y = Math.min(y, my); el.w = Math.abs(mx - x); el.h = Math.abs(my - y); }
            draw();
          };
          const upFn = () => {
            v.layer.removeEventListener('pointermove', move); v.layer.removeEventListener('pointerup', upFn);
            if (el.type === 'draw' && el.pts.length < 2) els = els.filter(q => q !== el);
            else if (el.type !== 'draw' && el.w < 4 && el.h < 4) { el.w = el.type === 'highlight' ? 120 : 140; el.h = el.type === 'highlight' ? 16 : 40; }
            draw();
          };
          v.layer.addEventListener('pointermove', move); v.layer.addEventListener('pointerup', upFn);
        });
      }
      setMode(signFirst ? 'select' : 'text');
      draw();
      if (signFirst) setTimeout(() => { if (!savedSigs().length) startSign('signature'); }, 300);

      ctx.action(async () => {
        document.activeElement?.blur?.();
        const doc = await openPdf(f);
        if (!doc) return null;
        const fontCache = {};
        const getFont = async (key, bold) => { const n = FONTS[key].std[bold ? 1 : 0]; return (fontCache[n] ||= await doc.embedFont(L.StandardFonts[n])); };
        const imgCache = {};
        const pages = doc.getPages();
        for (const [i, el] of els.entries()) {
          ctx.progress('Applying changes', i / els.length);
          const page = pages[el.page];
          const vb = visualBox(page);
          const pv = pageViews[el.page];
          // pdf.js and pdf-lib may disagree on the box for odd files; scale between them.
          const kx = vb.vw / pv.vw, ky = vb.vh / pv.vh;
          const X = v => v * kx, Y = v => v * ky;
          const color = hexColor(el.color || '#000000');
          if (el.type === 'text') {
            const font = await getFont(el.font, el.bold);
            el.text.split('\n').forEach((line, li) => {
              const t = safeText(font, line);
              if (!t.trim()) return;
              const a = anchorFor(page, X(el.x), Y(el.y + (li * 1.2 + FONTS[el.font].base) * el.size), 0, 0, 0, vb);
              page.drawText(t, { ...a, size: el.size * ky, font, color });
            });
          } else if (el.type === 'draw') {
            const pts = el.pts.map(([x, y]) => toPdf(page, X(x), Y(y), vb));
            const d = pts.map(([x, y], k) => `${k ? 'L' : 'M'}${x.toFixed(2)} ${(-y).toFixed(2)}`).join(' ');
            page.drawSvgPath(d, { x: 0, y: 0, borderColor: color, borderWidth: el.stroke, borderLineCap: L.LineCapStyle.Round });
          } else {
            const a = anchorFor(page, X(el.x), Y(el.y + el.h), 0, 0, 0, vb);
            const box = { ...a, width: X(el.w), height: Y(el.h) };
            if (el.type === 'whiteout') page.drawRectangle({ ...box, color: L.rgb(1, 1, 1) });
            if (el.type === 'highlight') page.drawRectangle({ ...box, color, opacity: 0.4, blendMode: L.BlendMode.Multiply });
            if (el.type === 'rect') page.drawRectangle({ ...box, borderColor: color, borderWidth: el.stroke });
            if (el.type === 'check') {
              const s = X(el.w) / 24;
              const p0 = [[3, 12], [9, 18], [21, 4]].map(([x, y]) => toPdf(page, X(el.x) + x * s, Y(el.y) + y * s, vb));
              page.drawSvgPath(p0.map(([x, y], k) => `${k ? 'L' : 'M'}${x} ${-y}`).join(' '), { x: 0, y: 0, borderColor: color, borderWidth: 3 * s, borderLineCap: L.LineCapStyle.Round });
            }
            if (el.type === 'image') {
              const img = imgCache[el.src] ||= el.src.startsWith('data:image/jpeg')
                ? await doc.embedJpg(el.src) : await doc.embedPng(el.src.startsWith('data:image/png') ? el.src : await toPng(el.src));
              page.drawImage(img, box);
            }
          }
        }
        return [{ name: baseName(f.name) + (signFirst ? '-signed.pdf' : '-edited.pdf'), blob: await saveDoc(doc) }];
      }, signFirst ? 'Finish & download' : 'Save changes');
    },
  };
}
async function toPng(src) {
  const im = await loadImage(src);
  const c = h('canvas', { width: im.naturalWidth, height: im.naturalHeight });
  c.getContext('2d').drawImage(im, 0, 0);
  return c.toDataURL('image/png');
}

const editPdf = editorTool({ id: 'edit', icon: 'edit', name: 'Edit PDF', blurb: 'Add text, drawings, boxes, highlights, images and whiteout.', keywords: 'write type annotate add text draw highlight whiteout image markup' });
const signPdf = editorTool({ id: 'sign', icon: 'sign', name: 'Sign PDF', blurb: 'Draw, type or upload your signature and place it.', keywords: 'signature esign initials', signFirst: true });

/* ================= Fill forms ================= */
const fillForm = {
  id: 'fill-form', cat: 'edit', icon: 'form', name: 'Fill PDF form', blurb: 'Type into the fields of a fillable PDF form.',
  accept: PDF, keywords: 'form fields fillable acroform checkbox',
  async setup(ctx) {
    const f = ctx.files[0];
    const doc = await openPdf(f);
    if (!doc) return false;
    let fields = [];
    try { fields = doc.getForm().getFields(); } catch { fields = []; }
    let flatten = false;
    const inputs = [];
    if (!fields.length) {
      ctx.main.append(h('div', { class: 'panel' }, h('h3', {}, 'This PDF has no fillable fields'),
        h('p', {}, 'You can still type anywhere on it with the Edit PDF tool.'),
        h('a', { class: 'btn primary', href: '#edit' }, 'Open Edit PDF')));
      ctx.setReady(false, 'No form fields found.');
      return;
    }
    const pretty = n => n.replace(/[._\[\]]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim();
    const form = h('div', { class: 'form-fields panel' }, h('h3', {}, `${fields.length} field${fields.length > 1 ? 's' : ''}`));
    for (const fl of fields) {
      const name = fl.getName();
      let ctl = null;
      try {
        if (fl instanceof L.PDFTextField) {
          const v = fl.getText() || '';
          ctl = fl.isMultiline() ? h('textarea', { class: 'input', rows: 3 }, v) : h('input', { class: 'input', value: v, maxlength: fl.getMaxLength() || null });
          inputs.push(() => { const t = ctl.value; if (t !== (fl.getText() || '')) fl.setText(t); });
        } else if (fl instanceof L.PDFCheckBox) {
          ctl = h('input', { type: 'checkbox', checked: fl.isChecked() });
          inputs.push(() => (ctl.checked ? fl.check() : fl.uncheck()));
          form.append(h('label', { class: 'check' }, ctl, h('span', {}, pretty(name))));
          continue;
        } else if (fl instanceof L.PDFDropdown || fl instanceof L.PDFOptionList) {
          const cur = fl.getSelected()[0];
          ctl = h('select', { class: 'input' }, h('option', { value: '' }, '—'), fl.getOptions().map(o => h('option', { value: o, selected: o === cur }, o)));
          inputs.push(() => { if (ctl.value) fl.select(ctl.value); else fl.clear?.(); });
        } else if (fl instanceof L.PDFRadioGroup) {
          const cur = fl.getSelected();
          ctl = h('select', { class: 'input' }, h('option', { value: '' }, '—'), fl.getOptions().map(o => h('option', { value: o, selected: o === cur }, o)));
          inputs.push(() => { if (ctl.value) fl.select(ctl.value); else fl.clear(); });
        }
      } catch { ctl = null; }
      if (ctl) { if (fl.isReadOnly?.()) ctl.disabled = true; form.append(field(pretty(name), ctl)); }
    }
    ctx.main.append(form);
    ctx.side.append(checkbox('Flatten form (fields can no longer be changed)', flatten, v => (flatten = v)));
    ctx.setReady(true);
    ctx.action(async () => {
      for (const fn of inputs) { try { fn(); } catch (e) { console.warn(e); } }
      const fm = doc.getForm();
      try { const hv = await doc.embedFont(L.StandardFonts.Helvetica); fm.updateFieldAppearances(hv); } catch { /* keep original appearances */ }
      if (flatten) fm.flatten();
      return [{ name: baseName(f.name) + '-filled.pdf', blob: await saveDoc(doc) }];
    }, 'Save form');
  },
};

/* ================= Page numbers ================= */
const pageNumbers = {
  id: 'page-numbers', cat: 'edit', icon: 'numbers', name: 'Add page numbers', blurb: 'Number your pages, in the style and spot you choose.',
  accept: PDF, keywords: 'numbering paginate footer header bates',
  async setup(ctx) {
    const f = ctx.files[0];
    const src = await openRender(f);
    if (!src) return false;
    const n = src.numPages;
    const o = { pos: 'bc', fmt: 'n', start: 1, size: 11, margin: 28, from: 1, to: n, color: '#222222', font: 'helv' };
    const preview = h('div', { class: 'np-preview' });
    const c = await renderPage(src, 1, { maxW: 360 });
    const mark = h('span', { class: 'np-mark' });
    preview.append(c, mark);
    const fmtText = (i, total) => ({ n: `${i}`, page: `Page ${i}`, of: `Page ${i} of ${total}`, slash: `${i} / ${total}`, dash: `- ${i} -` }[o.fmt]);
    const upd = () => {
      mark.textContent = fmtText(o.start, o.start + (o.to - o.from));
      const [v, hz] = o.pos;
      Object.assign(mark.style, { top: v === 't' ? '4%' : '', bottom: v === 'b' ? '4%' : '', left: hz === 'l' ? '6%' : hz === 'c' ? '50%' : '', right: hz === 'r' ? '6%' : '', transform: hz === 'c' ? 'translateX(-50%)' : '', color: o.color });
      ctx.setReady(o.from >= 1 && o.to <= n && o.from <= o.to && o.start >= 0, 'Check the page range.');
    };
    const posGrid = h('div', { class: 'pos-grid', role: 'radiogroup', 'aria-label': 'Position' }, ['tl', 'tc', 'tr', 'bl', 'bc', 'br'].map(p => h('button', { type: 'button', class: 'pos' + (p === o.pos ? ' on' : ''), 'aria-label': { tl: 'Top left', tc: 'Top centre', tr: 'Top right', bl: 'Bottom left', bc: 'Bottom centre', br: 'Bottom right' }[p], onclick: e => { o.pos = p; $$('.pos', posGrid).forEach(b => b.classList.toggle('on', b === e.currentTarget)); upd(); } }, h('i'))));
    ctx.main.append(h('div', { class: 'panel center' }, preview, h('p', { class: 'muted' }, 'Preview of the first numbered page')));
    ctx.side.append(field('Position', posGrid),
      field('Format', select([['n', '1'], ['page', 'Page 1'], ['of', 'Page 1 of 9'], ['slash', '1 / 9'], ['dash', '- 1 -']], o.fmt, v => { o.fmt = v; upd(); })),
      h('div', { class: 'two' },
        field('First number', numberInput(o.start, { min: 0, onInput: v => { o.start = v; upd(); } })),
        field('Text size', numberInput(o.size, { min: 5, max: 48, onInput: v => { o.size = v; upd(); } }))),
      h('div', { class: 'two' },
        field('From page', numberInput(o.from, { min: 1, max: n, onInput: v => { o.from = v; upd(); } })),
        field('To page', numberInput(o.to, { min: 1, max: n, onInput: v => { o.to = v; upd(); } }))),
      h('div', { class: 'two' },
        field('Font', select(Object.entries(FONTS).map(([k, v]) => [k, v.label]), o.font, v => (o.font = v))),
        field('Colour', h('input', { type: 'color', class: 'input color', value: o.color, oninput: e => { o.color = e.target.value; upd(); } }))));
    upd();
    ctx.action(async () => {
      const doc = await openPdf(f);
      if (!doc) return null;
      const font = await doc.embedFont(L.StandardFonts[FONTS[o.font].std[0]]);
      const color = hexColor(o.color);
      const total = o.start + (o.to - o.from);
      doc.getPages().forEach((page, i) => {
        if (i + 1 < o.from || i + 1 > o.to) return;
        const t = safeText(font, fmtText(o.start + i + 1 - o.from, total));
        const vb = visualBox(page);
        const w = font.widthOfTextAtSize(t, o.size);
        const [v, hz] = o.pos;
        const vx = hz === 'l' ? o.margin : hz === 'c' ? (vb.vw - w) / 2 : vb.vw - o.margin - w;
        const vy = v === 't' ? o.margin + o.size * 0.75 : vb.vh - o.margin;
        page.drawText(t, { ...anchorFor(page, vx, vy, 0, 0, 0, vb), size: o.size, font, color });
      });
      return [{ name: baseName(f.name) + '-numbered.pdf', blob: await saveDoc(doc) }];
    }, 'Add page numbers');
  },
};

/* ================= Watermark ================= */
const watermark = {
  id: 'watermark', cat: 'edit', icon: 'watermark', name: 'Add watermark', blurb: 'Stamp text or a logo across your pages.',
  accept: PDF, keywords: 'stamp confidential draft logo overlay',
  async setup(ctx) {
    const f = ctx.files[0];
    const src = await openRender(f);
    if (!src) return false;
    const o = { kind: 'text', text: 'CONFIDENTIAL', size: 56, color: '#d12b2b', opacity: 0.25, angle: 45, layout: 'center', bold: true, img: null, scale: 40, pages: 'all', range: '1' };
    const c = await renderPage(src, 1, { maxW: 380 });
    const vp = (await src.getPage(1)).getViewport({ scale: 1 });
    const prev = h('div', { class: 'wm-preview' }, c);
    const layer = h('div', { class: 'wm-layer' });
    prev.append(layer);
    const k = c.width / vp.width;
    const upd = () => {
      const pos = o.layout === 'tile' ? [[0.25, 0.2], [0.75, 0.2], [0.25, 0.5], [0.75, 0.5], [0.25, 0.8], [0.75, 0.8]] : [[0.5, 0.5]];
      layer.replaceChildren(...pos.map(([x, y]) => {
        const style = { left: x * 100 + '%', top: y * 100 + '%', opacity: o.opacity, transform: `translate(-50%,-50%) rotate(${-o.angle}deg)` };
        if (o.kind === 'image' && o.img) return h('img', { src: o.img.url, alt: '', style: { ...style, width: (o.layout === 'tile' ? o.scale / 2 : o.scale) + '%' } });
        return h('span', { style: { ...style, color: o.color, fontSize: (o.layout === 'tile' ? o.size / 2 : o.size) * k + 'px', fontWeight: o.bold ? 700 : 400 } }, o.text);
      }));
      ctx.setReady(o.kind === 'text' ? !!o.text.trim() : !!o.img, o.kind === 'text' ? 'Type the watermark text.' : 'Choose an image.');
    };
    const imgIn = h('input', { type: 'file', accept: 'image/png,image/jpeg', class: 'input' });
    imgIn.addEventListener('change', () => { const file = imgIn.files[0]; if (file) { o.img = { file, url: URL.createObjectURL(file) }; upd(); } });
    const textOpts = h('div', {},
      field('Text', h('input', { class: 'input', value: o.text, oninput: e => { o.text = e.target.value; upd(); } })),
      h('div', { class: 'two' },
        field('Size', numberInput(o.size, { min: 6, max: 200, onInput: v => { o.size = v; upd(); } })),
        field('Colour', h('input', { type: 'color', class: 'input color', value: o.color, oninput: e => { o.color = e.target.value; upd(); } }))),
      checkbox('Bold', o.bold, v => { o.bold = v; upd(); }));
    const imgOpts = h('div', { hidden: true }, field('Image', imgIn),
      field('Width (% of page)', h('input', { type: 'range', min: 5, max: 100, value: o.scale, oninput: e => { o.scale = +e.target.value; upd(); } })));
    const rangeIn = h('input', { class: 'input', value: o.range, hidden: true, 'aria-label': 'Pages', oninput: e => (o.range = e.target.value) });
    ctx.main.append(h('div', { class: 'panel center' }, prev));
    ctx.side.append(
      choice('wm-kind', [{ value: 'text', label: 'Text' }, { value: 'image', label: 'Image' }], o.kind, v => { o.kind = v; textOpts.hidden = v !== 'text'; imgOpts.hidden = v !== 'image'; upd(); }),
      textOpts, imgOpts,
      field('Transparency', h('input', { type: 'range', min: 5, max: 100, value: o.opacity * 100, oninput: e => { o.opacity = e.target.value / 100; upd(); } })),
      h('div', { class: 'two' },
        field('Angle', select([['45', 'Diagonal ↗'], ['0', 'Straight'], ['-45', 'Diagonal ↘'], ['90', 'Vertical']], '45', v => { o.angle = +v; upd(); })),
        field('Layout', select([['center', 'Once, centred'], ['tile', 'Tiled']], o.layout, v => { o.layout = v; upd(); }))),
      field('Pages', select([['all', 'All pages'], ['some', 'Choose pages']], 'all', v => { o.pages = v; rangeIn.hidden = v === 'all'; })), rangeIn);
    upd();
    ctx.action(async () => {
      const doc = await openPdf(f);
      if (!doc) return null;
      const pages = doc.getPages();
      const which = o.pages === 'all' ? pages.map((_, i) => i + 1) : [...new Set(parseRanges(o.range, pages.length).flat())];
      const font = await doc.embedFont(o.bold ? L.StandardFonts.HelveticaBold : L.StandardFonts.Helvetica);
      const img = o.kind === 'image' ? (await embedImageFile(doc, o.img.file)).img : null;
      const t = safeText(font, o.text);
      for (const n of which) {
        const page = pages[n - 1], vb = visualBox(page);
        const pos = o.layout === 'tile' ? [[0.25, 0.2], [0.75, 0.2], [0.25, 0.5], [0.75, 0.5], [0.25, 0.8], [0.75, 0.8]] : [[0.5, 0.5]];
        const sf = (o.layout === 'tile' ? 0.5 : 1) * (vb.vw / vp.width);
        for (const [px, py] of pos) {
          if (img) {
            const w = vb.vw * (o.scale / 100) * (o.layout === 'tile' ? 0.5 : 1), ht = w * img.height / img.width;
            page.drawImage(img, { ...anchorFor(page, px * vb.vw, py * vb.vh, w / 2, ht / 2, o.angle, vb), width: w, height: ht, opacity: o.opacity });
          } else {
            const size = o.size * sf, w = font.widthOfTextAtSize(t, size);
            page.drawText(t, { ...anchorFor(page, px * vb.vw, py * vb.vh, w / 2, size * 0.35, o.angle, vb), size, font, color: hexColor(o.color), opacity: o.opacity });
          }
        }
      }
      return [{ name: baseName(f.name) + '-watermarked.pdf', blob: await saveDoc(doc) }];
    }, 'Add watermark');
  },
};

/* ================= Crop ================= */
const crop = {
  id: 'crop', cat: 'edit', icon: 'crop', name: 'Crop PDF', blurb: 'Trim margins or cut pages down to the part you need.',
  accept: PDF, keywords: 'trim margins cut resize',
  async setup(ctx) {
    const f = ctx.files[0];
    const src = await openRender(f);
    if (!src) return false;
    let pageNo = 1, applyAll = true;
    const m = { t: 0.05, r: 0.05, b: 0.05, l: 0.05 };
    const stage = h('div', { class: 'crop-stage' });
    const box = h('div', { class: 'crop-box' }, ...['nw', 'ne', 'sw', 'se'].map(c => h('span', { class: 'crop-h ' + c, 'data-c': c })));
    const shade = h('div', { class: 'crop-shade' });
    const inputs = {};
    const sync = () => {
      Object.assign(box.style, { left: m.l * 100 + '%', top: m.t * 100 + '%', right: m.r * 100 + '%', bottom: m.b * 100 + '%' });
      shade.style.clipPath = `polygon(0 0,100% 0,100% 100%,0 100%,0 0,${m.l * 100}% ${m.t * 100}%,${m.l * 100}% ${100 - m.b * 100}%,${100 - m.r * 100}% ${100 - m.b * 100}%,${100 - m.r * 100}% ${m.t * 100}%,${m.l * 100}% ${m.t * 100}%)`;
      for (const k in inputs) if (document.activeElement !== inputs[k]) inputs[k].value = Math.round(m[k] * 100);
      ctx.setReady(m.l + m.r < 0.95 && m.t + m.b < 0.95 && Object.values(m).some(v => v > 0), 'Move the edges to choose the area to keep.');
    };
    const show = async () => {
      const c = await renderPage(src, pageNo, { maxW: 520 });
      stage.replaceChildren(c, shade, box);
      sync();
    };
    stage.addEventListener('pointerdown', e => {
      const r = stage.getBoundingClientRect();
      const corner = e.target.dataset.c;
      const fx = x => clamp((x - r.left) / r.width, 0, 1), fy = y => clamp((y - r.top) / r.height, 0, 1);
      const sx = fx(e.clientX), sy = fy(e.clientY);
      const start = { ...m };
      const inside = !corner && e.target === box;
      e.preventDefault();
      const move = ev => {
        const x = fx(ev.clientX), y = fy(ev.clientY);
        if (corner) {
          if (corner.includes('n')) m.t = clamp(y, 0, 1 - m.b - 0.05);
          if (corner.includes('s')) m.b = clamp(1 - y, 0, 1 - m.t - 0.05);
          if (corner.includes('w')) m.l = clamp(x, 0, 1 - m.r - 0.05);
          if (corner.includes('e')) m.r = clamp(1 - x, 0, 1 - m.l - 0.05);
        } else if (inside) {
          const dx = clamp(x - sx, -start.l, start.r), dy = clamp(y - sy, -start.t, start.b);
          m.l = start.l + dx; m.r = start.r - dx; m.t = start.t + dy; m.b = start.b - dy;
        } else {
          m.l = Math.min(sx, x); m.r = 1 - Math.max(sx, x); m.t = Math.min(sy, y); m.b = 1 - Math.max(sy, y);
        }
        sync();
      };
      const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
    });
    const marg = (k, label) => field(label, inputs[k] = numberInput(Math.round(m[k] * 100), { min: 0, max: 90, onInput: v => { if (v >= 0) { m[k] = v / 100; sync(); } } }));
    const nav = h('div', { class: 'row center' },
      h('button', { type: 'button', class: 'btn ghost sm', onclick: () => { if (pageNo > 1) { pageNo--; label.textContent = `Page ${pageNo} of ${src.numPages}`; show(); } } }, '‹ Prev'),
      h('span', { class: 'muted' }),
      h('button', { type: 'button', class: 'btn ghost sm', onclick: () => { if (pageNo < src.numPages) { pageNo++; label.textContent = `Page ${pageNo} of ${src.numPages}`; show(); } } }, 'Next ›'));
    const label = nav.children[1];
    label.textContent = `Page 1 of ${src.numPages}`;
    ctx.main.append(h('div', { class: 'panel center' }, h('p', { class: 'muted' }, 'Drag the corners, drag the box, or draw a new area.'), stage, nav));
    ctx.side.append(h('p', { class: 'field-label' }, 'Trim from each edge (%)'),
      h('div', { class: 'two' }, marg('t', 'Top'), marg('b', 'Bottom')),
      h('div', { class: 'two' }, marg('l', 'Left'), marg('r', 'Right')),
      choice('crop-scope', [{ value: 'all', label: 'All pages' }, { value: 'one', label: 'Only the page shown' }], 'all', v => (applyAll = v === 'all')));
    await show();
    ctx.action(async () => {
      const doc = await openPdf(f);
      if (!doc) return null;
      doc.getPages().forEach((page, i) => {
        if (!applyAll && i + 1 !== pageNo) return;
        const vb = visualBox(page);
        const a = toPdf(page, m.l * vb.vw, m.t * vb.vh, vb), b = toPdf(page, (1 - m.r) * vb.vw, (1 - m.b) * vb.vh, vb);
        const x = Math.min(a[0], b[0]), y = Math.min(a[1], b[1]);
        page.setCropBox(x, y, Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
        page.setMediaBox(x, y, Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
      });
      return [{ name: baseName(f.name) + '-cropped.pdf', blob: await saveDoc(doc) }];
    }, 'Crop PDF');
  },
};

/* ================= Flatten ================= */
const flatten = {
  id: 'flatten', cat: 'edit', icon: 'flatten', name: 'Flatten PDF', blurb: 'Lock form fields into the page so they cannot be changed.',
  accept: PDF, keywords: 'form fields lock merge layers',
  async setup(ctx) {
    const f = ctx.files[0];
    const doc = await openPdf(f);
    if (!doc) return false;
    let n = 0;
    try { n = doc.getForm().getFields().length; } catch { n = 0; }
    ctx.main.append(h('div', { class: 'panel' }, h('h3', {}, f.name), h('p', {}, n ? `Found ${n} form field${n > 1 ? 's' : ''}. Their current values will become part of the page.` : 'This file has no form fields, so there is nothing to flatten.')));
    ctx.setReady(n > 0, 'No form fields to flatten.');
    ctx.action(async () => {
      const form = doc.getForm();
      try { form.updateFieldAppearances(await doc.embedFont(L.StandardFonts.Helvetica)); } catch { /* keep existing */ }
      form.flatten();
      return [{ name: baseName(f.name) + '-flat.pdf', blob: await saveDoc(doc) }];
    }, 'Flatten PDF');
  },
};

/* ================= Metadata ================= */
const metadata = {
  id: 'metadata', cat: 'edit', icon: 'info', name: 'Edit metadata', blurb: 'Change or erase title, author and other document info.',
  accept: PDF, keywords: 'properties title author keywords privacy remove info',
  async setup(ctx) {
    const f = ctx.files[0];
    const doc = await openPdf(f);
    if (!doc) return false;
    const keys = [['Title', 'getTitle'], ['Author', 'getAuthor'], ['Subject', 'getSubject'], ['Keywords', 'getKeywords'], ['Creator', 'getCreator'], ['Producer', 'getProducer']];
    const ins = {};
    const panel = h('div', { class: 'panel' }, h('h3', {}, f.name));
    for (const [k, g] of keys) { let v = ''; try { v = doc[g]() || ''; } catch { /* unreadable */ } panel.append(field(k, ins[k] = h('input', { class: 'input', value: v }))); }
    let wipe = false;
    ctx.main.append(panel);
    ctx.side.append(checkbox('Remove all metadata', wipe, v => { wipe = v; Object.values(ins).forEach(i => (i.disabled = v)); }),
      h('p', { class: 'muted' }, 'Removing metadata also deletes hidden XMP data, which can include names and software details.'));
    ctx.setReady(true);
    ctx.action(async () => {
      if (wipe) {
        doc.context.trailerInfo.Info = doc.context.register(doc.context.obj({}));
        doc.catalog.delete(L.PDFName.of('Metadata'));
      } else {
        const v = k => ins[k].value.trim();
        doc.setTitle(v('Title')); doc.setAuthor(v('Author')); doc.setSubject(v('Subject'));
        doc.setKeywords(v('Keywords') ? v('Keywords').split(/\s*[,;]\s*|\s+/).filter(Boolean) : []);
        doc.setCreator(v('Creator')); doc.setProducer(v('Producer'));
        doc.setModificationDate(new Date());
      }
      return [{ name: baseName(f.name) + (wipe ? '-clean.pdf' : '.pdf'), blob: await saveDoc(doc) }];
    }, 'Save');
  },
};

export const tools = [editPdf, signPdf, fillForm, pageNumbers, watermark, crop, flatten, metadata];
