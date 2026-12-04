// Reusable interface pieces: drop zone, sortable file list, page thumbnail grid, option controls.
import { h, $, fmtSize, renderPage, toast } from './core.js';

export const ICON = {
  up: '<path d="M12 19V5M5 12l7-7 7 7"/>',
  swap: '<path d="M7 4v16M3 16l4 4 4-4M17 20V4M13 8l4-4 4 4"/>',
  down: '<path d="M12 5v14M5 12l7 7 7-7"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  rotL: '<path d="M3 4v6h6"/><path d="M3.5 15a9 9 0 1 0 2.1-9.4L3 10"/>',
  rotR: '<path d="M21 4v6h-6"/><path d="M20.5 15a9 9 0 1 1-2.1-9.4L21 10"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  grip: '<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  upload: '<path d="M12 16V4M6 10l6-6 6 6"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>',
};
export const svg = (name, size = 20) => {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', size); s.setAttribute('height', size);
  s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2');
  s.setAttribute('stroke-linecap', 'round'); s.setAttribute('stroke-linejoin', 'round'); s.setAttribute('aria-hidden', 'true');
  s.innerHTML = ICON[name] || name;
  return s;
};
export const iconBtn = (name, label, onclick, cls = '') => h('button', { type: 'button', class: 'icon-btn ' + cls, title: label, 'aria-label': label, onclick }, svg(name, 18));

/* ---------- drop zone ---------- */
export function matches(file, accept) {
  if (!accept) return true;
  return accept.split(',').map(s => s.trim().toLowerCase()).some(a =>
    a.startsWith('.') ? file.name.toLowerCase().endsWith(a) : a.endsWith('/*') ? file.type.startsWith(a.slice(0, -1)) : file.type === a);
}
export function dropzone({ accept, multiple, label, hint, onFiles, compact = false }) {
  const input = h('input', { type: 'file', accept, multiple, class: 'sr-only', 'aria-label': label });
  const take = list => {
    const files = [...list].filter(f => matches(f, accept));
    if (list.length && !files.length) return toast('That file type is not supported by this tool.', 'err');
    if (files.length) onFiles(multiple ? files : files.slice(0, 1));
  };
  input.addEventListener('change', () => { take(input.files); input.value = ''; });
  const zone = h('label', { class: 'drop' + (compact ? ' compact' : '') },
    input,
    compact ? null : h('span', { class: 'drop-art', html: '<svg viewBox="0 0 120 90" aria-hidden="true"><rect x="30" y="8" width="56" height="72" rx="5" class="sh"/><rect x="24" y="4" width="56" height="72" rx="5" class="pg"/><path d="M64 4v14h16" class="fold"/><path d="M36 30h32M36 40h32M36 50h20" class="ln"/><circle cx="84" cy="66" r="16" class="dot"/><path d="M84 74V58M77 65l7-7 7 7" class="arw"/></svg>' }),
    h('span', { class: 'btn primary big' }, svg('upload', 20), label),
    h('span', { class: 'drop-hint' }, hint ?? 'or drop files here'));
  ['dragenter', 'dragover'].forEach(ev => zone.addEventListener(ev, e => { e.preventDefault(); zone.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => zone.addEventListener(ev, e => { e.preventDefault(); zone.classList.remove('over'); }));
  zone.addEventListener('drop', e => take(e.dataTransfer.files));
  return zone;
}

/* ---------- sortable list of files ---------- */
export function fileList(files, { onChange, thumb } = {}) {
  const ul = h('ul', { class: 'file-list' });
  let dragIdx = null;
  const draw = () => {
    ul.replaceChildren(...files.map((f, i) => {
      const li = h('li', { class: 'file-row', draggable: 'true' },
        h('span', { class: 'grip', title: 'Drag to reorder' }, svg('grip', 18)),
        h('span', { class: 'file-thumb' }, svg('file', 22)),
        h('span', { class: 'file-name' }, h('b', {}, f.name), h('small', {}, fmtSize(f.size))),
        h('span', { class: 'row-actions' },
          iconBtn('up', 'Move up', () => move(i, i - 1), i === 0 ? 'off' : ''),
          iconBtn('down', 'Move down', () => move(i, i + 1), i === files.length - 1 ? 'off' : ''),
          iconBtn('x', 'Remove', () => { files.splice(i, 1); draw(); onChange?.(); })));
      if (thumb) thumb(f).then(c => c && li.querySelector('.file-thumb').replaceChildren(c)).catch(() => {});
      li.addEventListener('dragstart', e => { dragIdx = i; li.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; });
      li.addEventListener('dragend', () => li.classList.remove('dragging'));
      li.addEventListener('dragover', e => { e.preventDefault(); li.classList.add('target'); });
      li.addEventListener('dragleave', () => li.classList.remove('target'));
      li.addEventListener('drop', e => { e.preventDefault(); e.stopPropagation(); li.classList.remove('target'); if (dragIdx != null) move(dragIdx, i); dragIdx = null; });
      return li;
    }));
  };
  const move = (a, b) => {
    if (b < 0 || b >= files.length || a === b) return;
    const [f] = files.splice(a, 1); files.splice(b, 0, f); draw(); onChange?.();
  };
  draw();
  ul.redraw = draw;
  return ul;
}

/* ---------- page thumbnail grid ----------
   pages: [{ key, src (pdf.js doc or null for blank), n, rot, sel, label, w, h }]
   mode: 'select' (click toggles selection) | 'organize' (drag + per-page buttons) */
export function pageGrid(pages, { mode = 'select', rotate = false, del = false, dup = false, onChange, badge } = {}) {
  const grid = h('div', { class: 'page-grid ' + mode });
  const thumbs = new Map();
  let queue = Promise.resolve(), dragIdx = null;
  const io = new IntersectionObserver(entries => {
    for (const en of entries) if (en.isIntersecting) { io.unobserve(en.target); load(en.target); }
  }, { rootMargin: '400px' });
  const load = el => {
    const p = pages.find(q => q.key === el.dataset.key);
    if (!p || !p.src) return;
    queue = queue.then(async () => {
      if (!thumbs.has(p.key)) thumbs.set(p.key, await renderPage(p.src, p.n, { maxW: 170 }).catch(() => null));
      const c = thumbs.get(p.key);
      const box = el.querySelector('.pg-canvas');
      if (c && box && !box.firstChild) { const img = h('img', { alt: '', src: c.toDataURL('image/jpeg', 0.8) }); box.append(img); }
    });
  };
  const draw = () => {
    io.disconnect();
    grid.replaceChildren(...pages.map((p, i) => {
      const card = h('div', { class: 'pg' + (p.sel ? ' sel' : '') + (p.del ? ' del' : ''), 'data-key': p.key, draggable: mode === 'organize' ? 'true' : null },
        h('div', { class: 'pg-frame' },
          h('div', { class: 'pg-canvas' + (p.src ? '' : ' blank'), style: { transform: `rotate(${p.rot || 0}deg)` } }),
          badge ? badge(p, i) : null,
          mode === 'select' ? h('span', { class: 'pg-check', 'aria-hidden': 'true' }) : null),
        h('div', { class: 'pg-foot' },
          h('span', { class: 'pg-num' }, p.label ?? String(i + 1)),
          h('span', { class: 'pg-tools' },
            rotate ? iconBtn('rotR', 'Rotate page', e => { e.stopPropagation(); p.rot = ((p.rot || 0) + 90) % 360; draw(); onChange?.(); }) : null,
            dup ? iconBtn('copy', 'Duplicate page', e => { e.stopPropagation(); pages.splice(i + 1, 0, { ...p, key: p.key + '*' + Math.random().toString(36).slice(2, 6), sel: false }); thumbs.set(pages[i + 1].key, thumbs.get(p.key)); draw(); onChange?.(); }) : null,
            del ? iconBtn('trash', 'Remove page', e => { e.stopPropagation(); pages.splice(i, 1); draw(); onChange?.(); }) : null)));
      if (mode === 'select') {
        card.tabIndex = 0; card.setAttribute('role', 'checkbox'); card.setAttribute('aria-checked', String(!!p.sel)); card.setAttribute('aria-label', 'Page ' + (i + 1));
        const toggle = () => { p.sel = !p.sel; card.classList.toggle('sel', p.sel); card.setAttribute('aria-checked', String(p.sel)); onChange?.(); };
        card.addEventListener('click', toggle);
        card.addEventListener('keydown', e => { if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); toggle(); } });
      } else if (mode === 'organize') {
        card.addEventListener('dragstart', e => { dragIdx = i; card.classList.add('dragging'); e.dataTransfer.effectAllowed = 'move'; });
        card.addEventListener('dragend', () => card.classList.remove('dragging'));
        card.addEventListener('dragover', e => { e.preventDefault(); card.classList.add('target'); });
        card.addEventListener('dragleave', () => card.classList.remove('target'));
        card.addEventListener('drop', e => {
          e.preventDefault(); card.classList.remove('target');
          if (dragIdx == null || dragIdx === i) return;
          const [m] = pages.splice(dragIdx, 1); pages.splice(i, 0, m); dragIdx = null; draw(); onChange?.();
        });
      }
      const box = card.querySelector('.pg-canvas');
      if (thumbs.get(p.key)) box.append(h('img', { alt: '', src: thumbs.get(p.key).toDataURL('image/jpeg', 0.8) }));
      else if (p.src) io.observe(card);
      return card;
    }));
  };
  draw();
  grid.redraw = draw;
  return grid;
}

/* ---------- small form controls ---------- */
export function field(label, control, help) {
  return h('label', { class: 'field' }, h('span', { class: 'field-label' }, label), control, help ? h('small', { class: 'muted' }, help) : null);
}
export function choice(name, options, value, onChange) {
  const wrap = h('div', { class: 'choice', role: 'radiogroup' });
  for (const o of options) {
    const id = name + '-' + o.value;
    const inp = h('input', { type: 'radio', name, id, value: o.value, checked: o.value === value });
    inp.addEventListener('change', () => onChange(o.value));
    wrap.append(h('div', { class: 'choice-item' }, inp, h('label', { for: id }, h('b', {}, o.label), o.desc ? h('small', {}, o.desc) : null)));
  }
  return wrap;
}
export const select = (options, value, onChange) => {
  const s = h('select', { class: 'input', onchange: () => onChange(s.value) }, options.map(([v, t]) => h('option', { value: v, selected: v === value }, t)));
  return s;
};
export const numberInput = (value, { min, max, step = 1, onInput } = {}) => {
  const i = h('input', { type: 'number', class: 'input', value, min, max, step, inputmode: 'decimal' });
  i.addEventListener('input', () => onInput?.(i.value === '' ? NaN : +i.value));
  return i;
};
export const checkbox = (label, checked, onChange) => {
  const i = h('input', { type: 'checkbox', checked });
  i.addEventListener('change', () => onChange(i.checked));
  return h('label', { class: 'check' }, i, h('span', {}, label));
};

/* ---------- time range (trim) ---------- */
export const fmtTime = (t, ms = true) => {
  if (!isFinite(t)) t = 0;
  const m = Math.floor(t / 60), sec = t - m * 60;
  return `${m}:${(ms ? sec.toFixed(1) : String(Math.floor(sec))).padStart(ms ? 4 : 2, '0')}`;
};
const parseTime = s => {
  const p = String(s).trim().split(':').map(Number);
  if (p.some(isNaN)) return NaN;
  return p.reduce((a, v) => a * 60 + v, 0);
};
/** Two-handle range over [0, duration]. Calls onChange(start, end, which) while dragging. `canvas` may draw a waveform behind it. */
export function rangeSlider(duration, { start = 0, end = duration, min = 0.1, onChange, background } = {}) {
  const st = { start, end };
  const track = h('div', { class: 'range-track' });
  if (background) track.append(background);
  const sel = h('div', { class: 'range-sel' });
  const head = h('div', { class: 'range-head' });
  const hA = h('button', { type: 'button', class: 'range-h', 'aria-label': 'Start' });
  const hB = h('button', { type: 'button', class: 'range-h', 'aria-label': 'End' });
  track.append(sel, head, hA, hB);
  const inA = h('input', { class: 'input time', 'aria-label': 'Start time' });
  const inB = h('input', { class: 'input time', 'aria-label': 'End time' });
  const len = h('span', { class: 'range-len' });
  const draw = () => {
    const a = st.start / duration * 100, b = st.end / duration * 100;
    Object.assign(sel.style, { left: a + '%', width: (b - a) + '%' });
    hA.style.left = a + '%'; hB.style.left = b + '%';
    if (document.activeElement !== inA) inA.value = fmtTime(st.start);
    if (document.activeElement !== inB) inB.value = fmtTime(st.end);
    len.textContent = 'Length ' + fmtTime(st.end - st.start);
  };
  const set = (which, v) => {
    if (which === 'start') st.start = Math.max(0, Math.min(v, st.end - min));
    else st.end = Math.min(duration, Math.max(v, st.start + min));
    draw(); onChange?.(st.start, st.end, which);
  };
  const drag = (which, e) => {
    e.preventDefault();
    const r = track.getBoundingClientRect();
    const mv = ev => set(which, (ev.clientX - r.left) / r.width * duration);
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
  };
  hA.addEventListener('pointerdown', e => drag('start', e));
  hB.addEventListener('pointerdown', e => drag('end', e));
  track.addEventListener('pointerdown', e => {
    if (e.target === hA || e.target === hB) return;
    const r = track.getBoundingClientRect(), t = (e.clientX - r.left) / r.width * duration;
    const which = Math.abs(t - st.start) < Math.abs(t - st.end) ? 'start' : 'end';
    set(which, t); drag(which, e);
  });
  for (const [b, which] of [[hA, 'start'], [hB, 'end']]) b.addEventListener('keydown', e => {
    const d = { ArrowLeft: -0.1, ArrowRight: 0.1, PageDown: -1, PageUp: 1 }[e.key];
    if (d) { e.preventDefault(); set(which, st[which] + d * (e.shiftKey ? 10 : 1)); }
  });
  inA.addEventListener('change', () => { const v = parseTime(inA.value); if (!isNaN(v)) set('start', v); draw(); });
  inB.addEventListener('change', () => { const v = parseTime(inB.value); if (!isNaN(v)) set('end', v); draw(); });
  const el = h('div', { class: 'range' }, track, h('div', { class: 'range-row' }, field('Start', inA), len, field('End', inB)));
  el.state = st;
  el.playhead = t => { head.style.left = (t / duration * 100) + '%'; };
  draw();
  return el;
}
