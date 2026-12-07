// Notetaker for court hearings and long meetings. Typed notes, each stamped with the time you started
// typing it, saved on this device as you go (IndexedDB), so a crash, a closed tab or a flat battery
// loses nothing. Recording is optional and off by default; when it's on, the sound is saved every few
// seconds too. Afterwards Whisper can write a transcript, a piece at a time, with the notes woven in.
// Nothing is uploaded.
import { h, toast, modal, CDN, L, safeText, saveFile } from '../core.js';
import { field, select, checkbox } from '../ui.js';
import { probe, run } from './media.js';
import { transcribe } from './captions.js';
import { buildDocx, docxText } from './convert.js';

const md = navigator.mediaDevices;
const CAN_RECORD = !CDN && !!md?.getUserMedia && typeof MediaRecorder === 'function';
const CAN_TRANSCRIBE = !CDN && typeof Worker === 'function';
const CAN_WAKE = !!navigator.wakeLock;

/* ---------------- storage: this browser, this device ---------------- */
const DBNAME = 'paperbench-notetaker';
let dbp = null, memory = null; // memory: used only when the browser refuses IndexedDB (some private windows)
function openDb() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open(DBNAME, 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('sessions', { keyPath: 'id' });
      d.createObjectStore('chunks', { keyPath: ['rec', 'n'] });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }).catch(e => { console.warn('IndexedDB is unavailable; notes are kept in memory only', e); memory = { sessions: new Map(), chunks: new Map() }; return null; });
}
function tx(d, name, mode, fn) {
  return new Promise((res, rej) => {
    const t = d.transaction(name, mode), r = fn(t.objectStore(name));
    t.oncomplete = () => res(r?.result);
    t.onerror = t.onabort = () => rej(t.error || new Error('Saving failed.'));
  });
}
const range = rec => IDBKeyRange.bound([rec, 0], [rec, Infinity]);
const store = {
  async put(s) {
    s.updated = Date.now();
    const d = await openDb();
    if (!d) return void memory.sessions.set(s.id, structuredClone(s));
    await tx(d, 'sessions', 'readwrite', os => os.put(s));
  },
  async get(id) { const d = await openDb(); return d ? tx(d, 'sessions', 'readonly', os => os.get(id)) : structuredClone(memory.sessions.get(id)); },
  async all() { const d = await openDb(); return (d ? await tx(d, 'sessions', 'readonly', os => os.getAll()) : [...memory.sessions.values()]).sort((a, b) => b.created - a.created); },
  async del(s) {
    const d = await openDb();
    if (!d) { memory.sessions.delete(s.id); s.recs.forEach(r => memory.chunks.delete(r.id)); return; }
    for (const r of s.recs) await tx(d, 'chunks', 'readwrite', os => os.delete(range(r.id)));
    await tx(d, 'sessions', 'readwrite', os => os.delete(s.id));
  },
  async putChunk(rec, n, blob) {
    const d = await openDb();
    if (!d) { const l = memory.chunks.get(rec) || []; l[n] = blob; memory.chunks.set(rec, l); return; }
    await tx(d, 'chunks', 'readwrite', os => os.put({ rec, n, blob, t: Date.now() }));
  },
  async chunks(rec) {
    const d = await openDb();
    if (!d) return (memory.chunks.get(rec) || []).filter(Boolean).map((blob, n) => ({ n, blob }));
    return tx(d, 'chunks', 'readonly', os => os.getAll(range(rec)));
  },
};

/* ---------------- time ---------------- */
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const clock = (t, sec = true) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', ...(sec ? { second: '2-digit' } : {}) });
const dayOf = t => new Date(t).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
const hms = s => {
  s = Math.max(0, Math.floor(s));
  const hh = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60, p = n => String(n).padStart(2, '0');
  return hh ? `${hh}:${p(m)}:${p(x)}` : `${m}:${p(x)}`;
};
const recLength = r => {
  const end = r.end ?? Date.now();
  let p = end - r.start;
  for (const [a, b] of r.pauses) p -= Math.min(b ?? end, end) - a;
  return Math.max(0, p / 1000);
};
/** Where a moment falls in the recordings: which part, and how far in. */
function recAt(s, t) {
  for (const [i, r] of s.recs.entries()) {
    const end = r.end ?? Date.now();
    if (t < r.start || t > end + 1000) continue;
    let p = t - r.start;
    for (const [a, b] of r.pauses) { if (a >= t) break; p -= Math.min(b ?? t, t) - a; }
    return { i, pos: Math.max(0, p / 1000) };
  }
  return null;
}
/** The clock time of a point in a recording, skipping over recesses. */
function wallAt(r, pos) {
  let w = r.start, left = pos * 1000;
  for (const [a, b] of r.pauses) { if (a - w >= left) break; left -= a - w; w = b ?? a; }
  return w + left;
}

/* ---------------- what a note can be ---------------- */
const MARKS = {
  objection: { label: 'Objection', key: 'KeyO', k: 'O' },
  exhibit: { label: 'Exhibit', key: 'KeyE', k: 'E' },
  ruling: { label: 'Ruling', key: 'KeyR', k: 'R' },
};
const SYS = { recess: 'Recess', resumed: 'Resumed', sys: '' };
const PEOPLE = ['Judge', 'Prosecution / Claimant', 'Defence', 'Witness'];
const visible = s => s.notes.filter(n => !n.del).sort((a, b) => a.t - b.t);
const keyMoment = n => n.star || MARKS[n.mark];
const markLabel = n => MARKS[n.mark]?.label || SYS[n.mark] || '';
const titleOf = s => s.info.title?.trim() || 'Notes';
const slug = s => {
  const d = new Date(s.created), p = n => String(n).padStart(2, '0');
  const name = titleOf(s).toLowerCase().normalize('NFD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 40) || 'notes';
  return `${name}-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const detailLines = s => [
  ['Case number', s.info.number], ['Court', s.info.court], ['Judge', s.info.judge], ['Notes by', s.info.by],
  ['Date', dayOf(s.created)],
  ['Time', `${clock(s.created, false)} to ${clock(s.ended || s.updated || Date.now(), false)}`],
  ['Recording', s.recs.length ? `${hms(s.recs.reduce((x, r) => x + recLength(r), 0))}${s.recs.length > 1 ? ` in ${s.recs.length} parts` : ''}` : ''],
].filter(([, v]) => v);

/** Transcript phrases joined into paragraphs, each with its clock time. */
function transcriptParas(s) {
  const out = [];
  if (!s.transcript) return out;
  for (const [ri, r] of s.recs.entries()) {
    let cur = null;
    for (const c of s.transcript.chunks.filter(c => c.rec === r.id).sort((a, b) => a.start - b.start)) {
      if (!c.text) continue;
      if (!cur || c.start - cur.end > 2 || c.start - cur.start > 60) { cur = { t: wallAt(r, c.start), part: ri, start: c.start, end: c.end, text: c.text }; out.push(cur); }
      else { cur.text += ' ' + c.text; cur.end = c.end; }
    }
  }
  return out;
}
const txDone = s => s.recs.length > 0 && s.recs.every(r => s.transcript?.done?.[r.id]);
const txShare = s => {
  if (!s.recs.length || !s.transcript) return 0;
  const total = s.recs.reduce((x, r) => x + recLength(r), 0);
  return Math.min(1, s.recs.reduce((x, r) => x + (s.transcript.done?.[r.id] ? recLength(r) : (s.transcript.upto?.[r.id] || 0)), 0) / Math.max(1, total));
};
const TX_CAVEAT = 'Written automatically by speech recognition on this device. It will contain mistakes, especially with names and legal terms, and it does not say who is speaking. Check anything that matters against the recording or the official transcript.';

/* ---------------- exports ---------------- */
function toText(s) {
  const L_ = [titleOf(s).toUpperCase(), ...detailLines(s).map(([k, v]) => `${k}: ${v}`), ''];
  const line = n => {
    if (SYS[n.mark] !== undefined) return `${clock(n.t)}  -- ${[markLabel(n), n.text].filter(Boolean).join(': ')} --`;
    const tag = [n.who && `[${n.who}]`, markLabel(n) && markLabel(n).toUpperCase(), n.star && '(important)'].filter(Boolean).join(' ');
    const body = (tag ? tag + ' ' : '') + n.text;
    return `${clock(n.t)}  ${body.replace(/\n/g, '\n          ')}`;
  };
  const notes = visible(s), keys = notes.filter(keyMoment);
  if (keys.length) L_.push('KEY MOMENTS', ...keys.map(line), '');
  L_.push('NOTES', ...(notes.length ? notes.map(line) : ['(no notes)']), '');
  const paras = transcriptParas(s);
  if (paras.length) {
    L_.push('TRANSCRIPT', TX_CAVEAT, '');
    for (const it of interleave(paras, notes)) L_.push(it.note ? `          >> NOTE ${line(it.note)}` : `${clock(it.t)}  ${it.text}`);
    if (!txDone(s)) L_.push('', `(The transcript covers ${Math.round(txShare(s) * 100)}% of the recording so far.)`);
  }
  return L_.join('\n') + '\n';
}
/** Transcript paragraphs with the notes slotted in at the times they were taken. */
function interleave(paras, notes) {
  const out = [...paras.map(p => ({ t: p.t, text: p.text })), ...notes.map(n => ({ t: n.t + 0.5, note: n }))];
  return out.sort((a, b) => a.t - b.t);
}

const FONT = '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:cs="Calibri" w:eastAsia="Calibri"/>';
const wr = (text, { b, i, sz = 21, color } = {}) => `<w:r><w:rPr>${FONT}${b ? '<w:b/>' : ''}${i ? '<w:i/>' : ''}${color ? `<w:color w:val="${color}"/>` : ''}<w:sz w:val="${sz}"/><w:szCs w:val="${sz}"/></w:rPr>${
  String(text).split('\n').map((l, k) => (k ? '<w:br/>' : '') + `<w:t xml:space="preserve">${docxText(l)}</w:t>`).join('')}</w:r>`;
const wp = (runs, { after = 60, before = 0, shade, keep, ind } = {}) => `<w:p><w:pPr>${keep ? '<w:keepNext/>' : ''}${shade ? `<w:shd w:val="clear" w:color="auto" w:fill="${shade}"/>` : ''}<w:spacing w:before="${before}" w:after="${after}"/>${ind ? `<w:ind w:left="${ind}"/>` : ''}</w:pPr>${runs}</w:p>`;
const wh = (text, sz = 26) => wp(wr(text, { b: true, sz, color: '1E5A4A' }), { before: 280, after: 120, keep: true });
const letter = () => /^en-(US|CA)|^es-(US|MX)|^fr-CA/.test(navigator.language || '');
function notesTable(notes, W) {
  const cols = [1400, 2000, W - 3400], border = '<w:top w:val="single" w:sz="4" w:color="D0D7D3"/><w:bottom w:val="single" w:sz="4" w:color="D0D7D3"/><w:insideH w:val="single" w:sz="4" w:color="D0D7D3"/>';
  const cell = (w, inner, fill) => `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${fill ? `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>` : ''}</w:tcPr>${inner}</w:tc>`;
  const head = `<w:tr><w:trPr><w:tblHeader/></w:trPr>${['Time', 'Who', 'Note'].map((t, i) => cell(cols[i], wp(wr(t, { b: true, sz: 19, color: '56665F' }), { after: 40 }), 'EEF3F0')).join('')}</w:tr>`;
  const rows = notes.map(n => {
    const fill = n.star ? 'FFF4C2' : null, sys = SYS[n.mark] !== undefined;
    const who = [n.who ? wp(wr(n.who, { b: true, sz: 20 }), { after: 20 }) : '', markLabel(n) && !sys ? wp(wr(markLabel(n).toUpperCase(), { b: true, sz: 17, color: 'B5541A' }), { after: 20 }) : '',
      n.star ? wp(wr('IMPORTANT', { b: true, sz: 17, color: '8A6A00' }), { after: 20 }) : ''].join('') || wp('', { after: 0 });
    const text = sys ? wr([markLabel(n), n.text].filter(Boolean).join(': '), { i: true, color: '56665F' }) : wr(n.text);
    return `<w:tr>${cell(cols[0], wp(wr(clock(n.t), { sz: 19, color: '56665F' }), { after: 20 }), fill)}${cell(cols[1], who, fill)}${cell(cols[2], wp(text, { after: 20 }), fill)}</w:tr>`;
  }).join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="${W}" w:type="dxa"/><w:tblBorders>${border}</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:top w:w="60" w:type="dxa"/><w:left w:w="90" w:type="dxa"/><w:bottom w:w="60" w:type="dxa"/><w:right w:w="90" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${cols.map(c => `<w:gridCol w:w="${c}"/>`).join('')}</w:tblGrid>${head}${rows}</w:tbl>`;
}
async function toDocx(s) {
  const [pw, ph] = letter() ? [12240, 15840] : [11906, 16838], M = 1134, W = pw - 2 * M;
  const notes = visible(s), keys = notes.filter(keyMoment), paras = transcriptParas(s);
  let body = wp(wr(titleOf(s), { b: true, sz: 36, color: '12201B' }), { after: 120 });
  body += detailLines(s).map(([k, v]) => wp(wr(k + ': ', { b: true, color: '56665F' }) + wr(v), { after: 20 })).join('');
  if (keys.length) body += wh('Key moments') + notesTable(keys, W);
  body += wh('Notes') + (notes.length ? notesTable(notes, W) : wp(wr('No notes were taken.', { i: true })));
  if (paras.length) {
    body += wh('Transcript') + wp(wr(TX_CAVEAT, { i: true, sz: 19, color: '56665F' }), { after: 160 });
    for (const it of interleave(paras, notes)) {
      if (it.note) {
        const n = it.note, tag = [n.who, markLabel(n), n.star && 'Important'].filter(Boolean).join(' · ');
        body += wp(wr(`Note ${clock(n.t)}${tag ? ' · ' + tag : ''}${n.text ? ': ' : ''}`, { b: true, sz: 19, color: '1E5A4A' }) + (n.text ? wr(n.text, { sz: 19 }) : ''), { shade: 'E6F2EC', after: 100, ind: 360 });
      } else body += wp(wr(clock(it.t) + '  ', { b: true, sz: 18, color: '56665F' }) + wr(it.text), { after: 100 });
    }
    if (!txDone(s)) body += wp(wr(`The transcript covers ${Math.round(txShare(s) * 100)}% of the recording so far.`, { i: true, color: '56665F' }), { before: 120 });
  }
  body += `<w:sectPr><w:pgSz w:w="${pw}" w:h="${ph}"/><w:pgMar w:top="${M}" w:right="${M}" w:bottom="${M}" w:left="${M}" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr>`;
  return buildDocx(body);
}

/** A simple flowing PDF: rows of columns, broken across pages line by line. */
async function toPdf(s) {
  const doc = await L.PDFDocument.create();
  doc.setTitle(titleOf(s)); doc.setCreator('Paperbench'); doc.setProducer('Paperbench');
  const R = await doc.embedFont(L.StandardFonts.Helvetica), B = await doc.embedFont(L.StandardFonts.HelveticaBold), I = await doc.embedFont(L.StandardFonts.HelveticaOblique);
  const [PW, PH] = letter() ? [612, 792] : [595.28, 841.89], M = 50, X1 = PW - M;
  const ink = L.rgb(0.07, 0.13, 0.1), grey = L.rgb(0.34, 0.4, 0.37), green = L.rgb(0.12, 0.35, 0.29), orange = L.rgb(0.71, 0.33, 0.1);
  let page, y;
  const newPage = () => { page = doc.addPage([PW, PH]); y = PH - M - 14; };
  newPage();
  const wrap = (text, font, size, w) => {
    const out = [];
    for (const para of safeText(font, text).split('\n')) {
      let line = '';
      for (let word of para.split(/ +/)) {
        while (font.widthOfTextAtSize(word, size) > w && word.length > 1) { // a very long word: break it
          let k = word.length; while (k > 1 && font.widthOfTextAtSize(word.slice(0, k), size) > w) k--;
          if (line) { out.push(line); line = ''; }
          out.push(word.slice(0, k)); word = word.slice(k);
        }
        const t = line ? line + ' ' + word : word;
        if (line && font.widthOfTextAtSize(t, size) > w) { out.push(line); line = word; } else line = t;
      }
      out.push(line);
    }
    return out;
  };
  /** cells: [{ x, w, text, font, size, color }] */
  const row = (cells, { bg, gap = 6, lh: lhIn } = {}) => {
    const laid = cells.map(c => ({ ...c, lines: c.text ? wrap(c.text, c.font || R, c.size || 10, c.w) : [] }));
    const lh = lhIn || Math.max(...laid.map(c => (c.size || 10) * 1.32));
    const n = Math.max(1, ...laid.map(c => c.lines.length));
    for (let i = 0; i < n; i++) {
      if (y - lh < M) newPage();
      if (bg) page.drawRectangle({ x: M - 4, y: y - lh, width: X1 - M + 8, height: lh + (i === 0 ? 3 : 0), color: bg });
      for (const c of laid) if (c.lines[i]) page.drawText(c.lines[i], { x: c.x, y: y - (c.size || 10), size: c.size || 10, font: c.font || R, color: c.color || ink });
      y -= lh;
    }
    y -= gap;
  };
  const heading = t => { if (y - 60 < M) newPage(); y -= 10; row([{ x: M, w: X1 - M, text: t, font: B, size: 14, color: green }], { gap: 8 }); };
  const rule = () => { page.drawLine({ start: { x: M, y: y + 3 }, end: { x: X1, y: y + 3 }, thickness: 0.5, color: L.rgb(0.82, 0.85, 0.83) }); };
  const C1 = M, C2 = M + 62, C3 = M + 170, WN = X1 - C3;
  const noteRows = list => {
    row([{ x: C1, w: 58, text: 'Time', font: B, size: 9, color: grey }, { x: C2, w: 100, text: 'Who', font: B, size: 9, color: grey }, { x: C3, w: WN, text: 'Note', font: B, size: 9, color: grey }], { gap: 2 });
    for (const n of list) {
      rule(); y -= 3;
      const sys = SYS[n.mark] !== undefined;
      const who = [n.who, !sys && markLabel(n) && markLabel(n).toUpperCase(), n.star && 'IMPORTANT'].filter(Boolean).join('\n');
      row([{ x: C1, w: 58, text: clock(n.t), size: 9, color: grey }, { x: C2, w: 100, text: who, font: B, size: 9, color: n.mark && !sys ? orange : ink },
        { x: C3, w: WN, text: sys ? [markLabel(n), n.text].filter(Boolean).join(': ') : n.text, font: sys ? I : R, size: 10, color: sys ? grey : ink }],
      { bg: n.star ? L.rgb(1, 0.96, 0.76) : null, lh: 13.5, gap: 4 });
    }
  };
  row([{ x: M, w: X1 - M, text: titleOf(s), font: B, size: 20 }], { gap: 6 });
  for (const [k, v] of detailLines(s)) row([{ x: M, w: 90, text: k, font: B, size: 10, color: grey }, { x: M + 92, w: X1 - M - 92, text: v, size: 10 }], { gap: 1 });
  const notes = visible(s), keys = notes.filter(keyMoment);
  if (keys.length) { heading('Key moments'); noteRows(keys); }
  heading('Notes');
  if (notes.length) noteRows(notes); else row([{ x: M, w: X1 - M, text: 'No notes were taken.', font: I }]);
  const paras = transcriptParas(s);
  if (paras.length) {
    heading('Transcript');
    row([{ x: M, w: X1 - M, text: TX_CAVEAT, font: I, size: 9, color: grey }], { gap: 10 });
    for (const it of interleave(paras, notes)) {
      if (it.note) {
        const n = it.note, tag = [n.who, markLabel(n), n.star && 'Important'].filter(Boolean).join(' · ');
        row([{ x: C2 - 8, w: 54, text: 'NOTE', font: B, size: 8, color: green }, { x: C2 + 48, w: X1 - C2 - 48, text: `${clock(n.t)}${tag ? ' · ' + tag : ''}${n.text ? ': ' + n.text : ''}`, size: 9.5, color: green }], { bg: L.rgb(0.9, 0.95, 0.92), gap: 6 });
      } else row([{ x: C1, w: 58, text: clock(it.t), size: 9, color: grey }, { x: C2, w: X1 - C2, text: it.text, size: 10.5 }], { gap: 6, lh: 14 });
    }
    if (!txDone(s)) row([{ x: M, w: X1 - M, text: `The transcript covers ${Math.round(txShare(s) * 100)}% of the recording so far.`, font: I, color: grey }]);
  }
  const pages = doc.getPages(), head = safeText(R, titleOf(s)).slice(0, 90);
  pages.forEach((p, i) => {
    p.drawText(head, { x: M, y: PH - 30, size: 8, font: R, color: grey });
    const t = `Page ${i + 1} of ${pages.length}`;
    p.drawText(t, { x: X1 - R.widthOfTextAtSize(t, 8), y: 26, size: 8, font: R, color: grey });
  });
  return new Blob([await doc.save()], { type: 'application/pdf' });
}

/** Each recording part as one file: the saved pieces joined, then rewritten so players can skip around. */
async function recordingFiles(s, progress, alive) {
  const out = [];
  for (const [i, r] of s.recs.entries()) {
    const parts = await store.chunks(r.id);
    if (!parts.length) continue;
    const mp4 = /mp4/.test(r.mime), type = (r.mime || 'audio/webm').split(';')[0];
    const raw = new Blob(parts.sort((a, b) => a.n - b.n).map(p => p.blob), { type });
    const base = `${slug(s)}-recording${s.recs.length > 1 ? '-part-' + (i + 1) : ''}`;
    let blob = raw, ext = mp4 ? 'm4a' : 'webm';
    try {
      const m = await probe(new File([raw], 'rec.' + ext, { type }));
      blob = await run(m, mp4 ? 'm4a' : 'weba', { audio: {}, progress: p => progress?.(`Finishing recording ${s.recs.length > 1 ? `part ${i + 1}` : ''}… ${Math.round(p * 100)}%`, p), alive });
    } catch (e) {
      if (e.message === 'Cancelled') throw e;
      console.warn('kept the recording as saved', e);
    }
    out.push({ name: `${base}.${ext}`, blob });
  }
  return out;
}

/* ---------------- recording ---------------- */
function pickMime() {
  return ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus'].find(t => MediaRecorder.isTypeSupported(t)) || '';
}
/** Records the microphone into the session, saving a piece every few seconds. */
class Recorder {
  constructor(s, { save, onChange, onLost, onError }) { Object.assign(this, { s, save, onChange, onLost, onError }); this.queue = Promise.resolve(); }
  async start(mic) {
    this.stream = await md.getUserMedia({ audio: { deviceId: mic && mic !== 'default' ? { exact: mic } : undefined, channelCount: 1, echoCancellation: false, noiseSuppression: true, autoGainControl: true } });
    const mime = pickMime();
    const rec = this.rec = new MediaRecorder(this.stream, { mimeType: mime || undefined, audioBitsPerSecond: 48000 });
    const r = this.r = { id: newId(), start: Date.now(), end: null, pauses: [], mime: rec.mimeType || mime, bytes: 0, n: 0 };
    this.s.recs.push(r);
    rec.ondataavailable = e => {
      if (!e.data.size) return;
      const n = r.n++;
      r.bytes += e.data.size;
      this.queue = this.queue.then(() => store.putChunk(r.id, n, e.data)).catch(err => this.onError(err));
    };
    rec.onstop = () => { this.ended(); };
    this.stream.getAudioTracks()[0].addEventListener('ended', () => { if (rec.state !== 'inactive') try { rec.stop(); } catch {} });
    rec.start(2000); // a piece every two seconds: a crash loses at most that much
    r.start = Date.now();
    await this.save();
    this.onChange();
  }
  ended() {
    const r = this.r;
    if (!r || r.end) return;
    r.end = Date.now();
    const open = r.pauses.at(-1);
    if (open && open[1] == null) open[1] = r.end;
    this.stream?.getTracks().forEach(t => t.stop());
    if (!this.stopping) this.onLost();
    this.save(); this.onChange();
  }
  get state() { return this.rec && !this.r?.end ? this.rec.state : 'inactive'; }
  pause() { if (this.state === 'recording') { this.rec.pause(); this.r.pauses.push([Date.now(), null]); this.save(); this.onChange(); } }
  resume() { if (this.state === 'paused') { this.rec.resume(); const p = this.r.pauses.at(-1); if (p && p[1] == null) p[1] = Date.now(); this.save(); this.onChange(); } }
  async stop() {
    this.stopping = true;
    if (this.rec && this.rec.state !== 'inactive') {
      const done = new Promise(res => this.rec.addEventListener('stop', res, { once: true }));
      try { this.rec.requestData?.(); } catch {}
      this.rec.stop();
      await Promise.race([done, new Promise(res => setTimeout(res, 3000))]);
    }
    this.ended();
    await this.queue;
  }
}
/** A small live level bar, and a warning when the microphone hears nothing for a long time. */
function levelWatch(stream, bar, onQuiet) {
  let ac;
  try { ac = new AudioContext(); } catch { return () => {}; }
  const an = ac.createAnalyser(); an.fftSize = 1024;
  ac.createMediaStreamSource(stream).connect(an);
  const buf = new Float32Array(an.fftSize);
  let quietSince = performance.now(), warned = false;
  const iv = setInterval(() => {
    if (ac.state === 'suspended') ac.resume().catch(() => {});
    an.getFloatTimeDomainData(buf);
    let sum = 0; for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
    const db = 10 * Math.log10(sum / buf.length + 1e-12);
    bar.style.width = Math.max(0, Math.min(100, (db + 60) * 2)) + '%';
    if (db > -55) { quietSince = performance.now(); if (warned) { warned = false; onQuiet(false); } }
    else if (!warned && performance.now() - quietSince > 120000) { warned = true; onQuiet(true); }
  }, 150);
  return () => { clearInterval(iv); ac.close().catch(() => {}); };
}

/** Only one tab may write to a session at a time. Resolves to a release function, or null if it's open elsewhere. */
function holdLock(id) {
  if (!navigator.locks) return Promise.resolve(() => {});
  return new Promise(res => {
    navigator.locks.request('paperbench-notes-' + id, { ifAvailable: true }, lock => {
      if (!lock) { res(null); return; }
      return new Promise(release => res(release));
    });
  });
}
function keepAwake() {
  let lock = null, on = true;
  const get = async () => { if (!on || document.visibilityState !== 'visible') return; try { lock = await navigator.wakeLock.request('screen'); } catch { /* not allowed now */ } };
  const vis = () => { if (document.visibilityState === 'visible') get(); };
  if (CAN_WAKE) { get(); document.addEventListener('visibilitychange', vis); }
  return () => { on = false; document.removeEventListener('visibilitychange', vis); lock?.release().catch(() => {}); };
}

/* ---------------- the tool ---------------- */
const prefs = { record: false, allowed: false, mic: 'default', awake: true, language: (navigator.language || 'en').slice(0, 2) };
const LANGS = [['en', 'English'], ['', 'Detect automatically'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['it', 'Italian'], ['pt', 'Portuguese'], ['nl', 'Dutch'], ['pl', 'Polish'], ['uk', 'Ukrainian'], ['ru', 'Russian'], ['tr', 'Turkish'], ['ar', 'Arabic'], ['hi', 'Hindi'], ['ja', 'Japanese'], ['ko', 'Korean'], ['zh', 'Chinese']];
if (!LANGS.some(([v]) => v === prefs.language)) prefs.language = 'en';
let pendingJob = null; // what to do as soon as the tool opens again (from a button on the result screen)
let form = { title: '', number: '', court: '', judge: '', by: '', people: PEOPLE.join('\n') };

const ask = (title, text, ok = 'OK', cancel = 'Cancel') => modal({ title, body: h('p', {}, text), actions: [{ label: cancel }, { label: ok, primary: true, value: true }] });

const notetaker = {
  id: 'notetaker', cat: 'record', name: 'Notetaker for hearings', blurb: 'Time-stamped notes for court and long meetings, saved as you type. Optional recording and transcript.',
  iconSvg: '<rect x="4" y="3" width="13" height="18" rx="2"/><path d="M8 8h5M8 12h5M8 16h3"/><circle cx="18" cy="17" r="3.2"/><path d="M18 15.6v1.5l1 .8"/>',
  keywords: 'notetaker note taker notes court hearing trial tribunal deposition meeting minutes lecture timestamp time stamped transcript legal lawyer paralegal ai',
  noFiles: true, wideMain: true, action: 'Start taking notes', again: 'Back to my sessions',
  async setup(ctx) {
    let job = null;
    ctx.action(async () => {
      const j = job || { type: 'new' }; job = null;
      if (j.type === 'new') {
        const people = form.people.split('\n').map(x => x.trim()).filter(Boolean).slice(0, 20);
        const s = { id: newId(), v: 1, created: Date.now(), updated: Date.now(), ended: null,
          info: { title: form.title.trim(), number: form.number.trim(), court: form.court.trim(), judge: form.judge.trim(), by: form.by.trim() },
          people, notes: [], recs: [], draft: null, transcript: null };
        return live(ctx, s);
      }
      const s = await store.get(j.id);
      if (!s) throw new Error('That session could not be found.');
      if (j.type === 'continue') return live(ctx, s);
      if (j.type === 'export') return exportResult(ctx, s, { audio: true });
      if (j.type === 'transcribe') return transcribeFlow(ctx, s);
      return null;
    }, 'Start taking notes');
    const go = j => { job = j; ctx.runBtn.disabled = false; ctx.runBtn.click(); };

    await openDb();
    navigator.storage?.persist?.().catch(() => {});

    /* new session */
    const inp = (key, label, ph, help) => {
      const i = h('input', { class: 'input', value: form[key], placeholder: ph, autocomplete: 'off' });
      i.addEventListener('input', () => (form[key] = i.value));
      return field(label, i, help);
    };
    const people = h('textarea', { class: 'input', rows: 4, spellcheck: 'false' }, form.people);
    people.value = form.people;
    people.addEventListener('input', () => (form.people = people.value));
    ctx.main.append(h('div', { class: 'panel nt-new' },
      h('h3', {}, 'New session'),
      inp('title', 'Case or meeting', 'e.g. Smith v Jones'),
      h('div', { class: 'two' }, inp('number', 'Case number', 'Optional'), inp('court', 'Court and room', 'Optional')),
      h('div', { class: 'two' }, inp('judge', 'Judge', 'Optional'), inp('by', 'Notes taken by', 'Optional')),
      field('People you\'ll note, one per line', people, 'The first nine get a shortcut while you type: Alt+1, Alt+2 and so on. You can add more during the session.'),
      h('p', { class: 'muted nt-small' }, 'Press ', h('b', {}, 'Start taking notes'), ' when you\'re ready.')));

    /* saved sessions */
    const list = h('div', { class: 'nt-list' });
    const usage = h('p', { class: 'muted nt-small' });
    ctx.main.append(h('div', { class: 'panel' }, h('h3', {}, 'Your saved sessions'), list, usage));
    const drawList = async () => {
      const all = await store.all();
      if (!ctx.alive()) return;
      if (!all.length) list.replaceChildren(h('p', { class: 'muted' }, 'None yet. Sessions are kept here, on this device, until you delete them.'));
      else list.replaceChildren(...all.map(s => {
        const n = s.notes.filter(x => !x.del).length, len = s.recs.reduce((x, r) => x + recLength(r), 0);
        const open = !s.ended, share = txShare(s);
        const btn = (label, fn, cls = 'ghost') => h('button', { type: 'button', class: 'btn ' + cls, onclick: fn }, label);
        return h('div', { class: 'nt-item' },
          h('div', {}, h('h4', {}, titleOf(s), ' ', open ? h('span', { class: 'nt-badge' }, 'Not finished') : null),
            h('small', { class: 'muted' }, `${dayOf(s.created)} · ${clock(s.created, false)}–${clock(s.ended || s.updated, false)} · ${n} note${n === 1 ? '' : 's'}`
              + (s.recs.length ? ` · ${hms(len)} recorded` : '') + (s.transcript ? ` · ${txDone(s) ? 'transcript ready' : `transcript ${Math.round(share * 100)}% done`}` : ''))),
          h('div', { class: 'acts' },
            btn(open ? 'Continue' : 'Add more notes', () => go({ type: 'continue', id: s.id }), open ? 'primary' : 'ghost'),
            btn('Download', () => go({ type: 'export', id: s.id })),
            s.recs.length && CAN_TRANSCRIBE && !txDone(s) ? btn(s.transcript ? 'Finish transcript' : 'Transcribe recording', () => go({ type: 'transcribe', id: s.id })) : null,
            h('button', { type: 'button', class: 'icon-btn', title: 'Delete this session', 'aria-label': 'Delete this session', onclick: async () => {
              if (!await ask('Delete this session?', `"${titleOf(s)}" and ${s.recs.length ? 'its recording' : 'its notes'} will be removed from this device for good.`, 'Delete')) return;
              await store.del(s); drawList();
            } }, '×')));
      }));
      const est = await navigator.storage?.estimate?.().catch(() => null);
      usage.replaceChildren(memory
        ? h('b', {}, 'This browser won\'t let the page save anything (a private window, perhaps). Notes will be lost when you close the tab, so download them before you do.')
        : `Saved in this browser on this device only. Clearing your browsing data deletes them, so download a copy after each session.${est?.quota ? ` Space left for this site: about ${Math.round((est.quota - est.usage) / 1e9)} GB.` : ''}`);
    };
    drawList();

    /* options */
    if (CAN_RECORD) {
      const micSel = h('select', { class: 'input', onchange: e => (prefs.mic = e.target.value) });
      const fillMics = async () => {
        const devs = (await md.enumerateDevices().catch(() => [])).filter(d => d.kind === 'audioinput' && d.deviceId && d.deviceId !== 'default');
        micSel.replaceChildren(h('option', { value: 'default' }, 'Default microphone'), ...devs.map((d, i) => h('option', { value: d.deviceId, selected: d.deviceId === prefs.mic }, d.label || `Microphone ${i + 1}`)));
      };
      fillMics();
      const recOpts = h('div', { class: 'nt-recopts' },
        h('p', { class: 'nt-law' }, h('b', {}, 'Check before you record. '), 'Many courts forbid recording without the judge\'s permission, and doing it anyway can be contempt of court. Meetings usually need everyone\'s consent.'),
        checkbox('I have permission to record this', prefs.allowed, v => { prefs.allowed = v; ready(); }),
        field('Microphone', micSel, 'About 22 MB an hour. Put the laptop where it can hear the speakers, and plug it in.'));
      const ready = () => { recOpts.hidden = !prefs.record; ctx.setReady(!prefs.record || prefs.allowed, 'Tick that you have permission to record, or turn recording off.'); };
      ctx.side.append(h('h3', { class: 'side-sub' }, 'Recording'),
        checkbox('Also record the sound', prefs.record, v => { prefs.record = v; ready(); }), recOpts);
      ready();
    } else {
      ctx.side.append(h('p', { class: 'muted nt-small' }, CDN ? 'Recording and transcripts are available when you open Paperbench on its own site. Notes work here.' : 'This browser can\'t record sound. Notes work as normal.'));
      ctx.setReady(true);
    }
    if (CAN_TRANSCRIBE) ctx.side.append(field('Language for transcripts', select(LANGS, prefs.language, v => (prefs.language = v))));
    if (CAN_WAKE) ctx.side.append(checkbox('Keep the screen awake during a session', prefs.awake, v => (prefs.awake = v)));
    ctx.side.append(h('div', { class: 'nt-keys' }, h('b', {}, 'While typing'), h('span'),
      h('kbd', {}, 'Enter'), h('span', {}, 'save the note'), h('kbd', {}, 'Shift+Enter'), h('span', {}, 'new line'),
      h('kbd', {}, 'Alt+1…9'), h('span', {}, 'who is speaking'), h('kbd', {}, 'Alt+O / E / R'), h('span', {}, 'objection, exhibit, ruling'),
      h('kbd', {}, 'Alt+I'), h('span', {}, 'mark as important')));

    if (pendingJob) { const j = pendingJob; pendingJob = null; setTimeout(() => go(j), 0); }
  },
};

/* ---------------- a live session ---------------- */
async function live(ctx, s) {
  const o = { ...prefs };
  if (s.record && CAN_RECORD && !(o.record && o.allowed)) { // it was being recorded before: carry on, unless the person says not to
    const again = await ask('Carry on recording?', 'This session was being recorded. Recording carries on as a new part, so nothing already saved is changed.', 'Keep recording', 'Notes only');
    if (again) { o.record = true; o.allowed = true; }
  }
  if (o.record && CAN_RECORD && !o.allowed) throw new Error('Tick that you have permission to record, or turn recording off.');
  const release = await holdLock(s.id);
  if (!release) throw new Error('This session is open in another tab or window. Carry on there, or close it first.');
  if (!s.people?.length) s.people = [...PEOPLE];
  // a session that ended unexpectedly: close off its last recording where the saved sound stops
  for (const r of s.recs) if (!r.end) {
    r.end = Math.max(r.start, s.updated || r.start);
    const p = r.pauses.at(-1); if (p && p[1] == null) p[1] = r.end;
  }
  s.ended = null;

  /* saving */
  const savedEl = h('span', { class: 'nt-saved' });
  let saveTimer = 0, saving = Promise.resolve(), failed = false;
  const doSave = () => (saving = saving.then(() => store.put(s)).then(() => {
    failed = false; warn('save', null);
    savedEl.textContent = (memory ? 'Kept in memory only · ' : 'Saved · ') + clock(Date.now());
  }).catch(e => {
    console.error(e);
    if (!failed) { failed = true; warn('save', 'Your notes could not be saved on this device (the disk may be full). Download a copy now from the side panel.'); }
  }));
  const save = (now = false) => { clearTimeout(saveTimer); if (now) return doSave(); saveTimer = setTimeout(doSave, 400); return saving; };

  /* layout */
  const timeEl = h('div', { class: 'nt-clock', 'aria-label': 'Time now' });
  const recDot = h('i'), recText = h('span', {}, 'Not recording'), meterBar = h('b');
  const recEl = h('div', { class: 'nt-rec off' }, recDot, recText, h('span', { class: 'nt-meter', hidden: true }, meterBar));
  const head = h('div', { class: 'nt-head' },
    h('div', { class: 'nt-title' }, h('b', {}, titleOf(s)), h('small', {}, [s.info.number, s.info.court, dayOf(s.created)].filter(Boolean).join(' · '))),
    recEl, timeEl);
  const warns = h('div', { class: 'nt-warns' });
  const warnMap = {};
  function warn(key, text, button) {
    warnMap[key]?.remove(); delete warnMap[key];
    if (!text) return;
    warns.append(warnMap[key] = h('div', { class: 'nt-warn', role: 'alert' }, h('span', {}, text), button || null));
  }
  const search = h('input', { class: 'input', type: 'search', placeholder: 'Search notes', 'aria-label': 'Search notes' });
  const filterSel = h('select', { class: 'input', 'aria-label': 'Show' });
  const log = h('div', { class: 'nt-log', 'aria-live': 'polite' });
  const empty = h('div', { class: 'nt-empty' }, 'Start typing below. Each note gets the time you started typing it.');
  const ta = h('textarea', { 'aria-label': 'Note', placeholder: 'Type a note and press Enter. Shift+Enter starts a new line.', rows: 3 });
  const stampEl = h('span'), whoEl = h('div', { class: 'nt-chips', role: 'group', 'aria-label': 'Who is speaking' });
  const markEl = h('div', { class: 'nt-chips', role: 'group', 'aria-label': 'Mark this note' });
  const compose = h('div', { class: 'nt-compose' }, whoEl, markEl, ta,
    h('div', { class: 'nt-hint' }, stampEl, h('span', {}, 'Enter saves · Alt+1…9 who · Alt+O/E/R/I marks')));
  ctx.main.replaceChildren(h('div', { class: 'nt-live' }, head, warns, h('div', { class: 'nt-filter' }, search, filterSel), log, compose));

  /* side panel becomes the session controls */
  const sideBox = ctx.side.parentElement, hiddenSide = [...sideBox.children].filter(el => el !== ctx.side && !el.classList.contains('status'));
  hiddenSide.forEach(el => (el.hidden = true));
  const statusEl = sideBox.querySelector('.status'); if (statusEl) statusEl.hidden = true;
  const sideTitle = sideBox.querySelector('.side-title'); if (sideTitle) { sideTitle.hidden = false; sideTitle.textContent = 'Session'; }
  const recessBtn = h('button', { type: 'button', class: 'btn ghost wide' }, 'Recess');
  const endBtn = h('button', { type: 'button', class: 'btn primary big wide' }, 'End session');
  const copyBtn = h('button', { type: 'button', class: 'btn ghost wide' }, 'Download a copy now (Word)');
  const restartBtn = h('button', { type: 'button', class: 'btn ghost wide', hidden: true }, 'Start recording again');
  const countEl = h('p', { class: 'muted nt-small nt-count' });
  ctx.side.replaceChildren(recessBtn, restartBtn, copyBtn, countEl, savedEl, endBtn,
    h('p', { class: 'muted nt-small' }, 'Notes save on this device as you type. If the browser closes, open this tool again and press Continue.'));

  /* notes on screen */
  const els = new Map();
  let draft = s.draft || { t: null, who: '', mark: '', star: false, text: '' };
  if (draft.who && !s.people.includes(draft.who)) draft.who = '';
  const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const shown = n => {
    const f = filterSel.value, q = search.value.trim().toLowerCase();
    if (f === 'key' && !keyMoment(n)) return false;
    if (MARKS[f] && n.mark !== f) return false;
    if (f.startsWith('who:') && n.who !== f.slice(4)) return false;
    return !q || [n.text, n.who, markLabel(n)].join(' ').toLowerCase().includes(q);
  };
  const noteEl = n => {
    const sys = SYS[n.mark] !== undefined;
    const tags = h('div', { class: 'nt-meta' }, n.who ? h('span', { class: 'nt-tag' }, n.who) : null, markLabel(n) && !sys ? h('span', { class: 'nt-tag m' }, markLabel(n)) : null);
    const where = recAt(s, n.t);
    const text = h('div', { class: 'nt-text' }, sys ? [markLabel(n), n.text].filter(Boolean).join(': ') : n.text);
    const act = (label, ch, fn, on) => h('button', { type: 'button', title: label, 'aria-label': label, class: on ? 'on' : '', onclick: fn }, ch);
    const el = h('div', { class: 'nt-note' + (n.star ? ' star' : '') + (sys ? ' sys' : '') + (n.del ? ' del' : ''), 'data-id': n.id },
      h('time', { title: where ? `${hms(where.pos)} into the recording${s.recs.length > 1 ? ` (part ${where.i + 1})` : ''}` : '' }, clock(n.t)),
      h('div', { class: 'nt-body' }, tags.children.length ? tags : null, text),
      h('div', { class: 'nt-acts' }, n.del
        ? act('Restore this note', '↩', () => { n.del = false; changed(n); })
        : [act(n.star ? 'Not important' : 'Mark as important', n.star ? '★' : '☆', () => { n.star = !n.star; changed(n); }, n.star),
          sys ? null : act('Edit this note', '✎', () => edit(n)),
          act('Delete this note', '🗑', () => { n.del = true; changed(n); })]));
    el.hidden = !shown(n);
    return el;
  };
  const byId = new Map(s.notes.map(n => [n.id, n]));
  const place = n => {
    byId.set(n.id, n);
    const el = noteEl(n), old = els.get(n.id);
    els.set(n.id, el);
    if (old) { old.replaceWith(el); return; }
    let before = null; // notes nearly always go at the end, so look from there
    for (let x = log.lastElementChild; x && x.dataset.id; x = x.previousElementSibling) { if (byId.get(x.dataset.id).t <= n.t) break; before = x; }
    log.insertBefore(el, before);
  };
  const counts = () => {
    const v = visible(s);
    empty.hidden = v.length > 0;
    countEl.textContent = `${v.length} note${v.length === 1 ? '' : 's'}${v.filter(keyMoment).length ? ` · ${v.filter(keyMoment).length} key moment${v.filter(keyMoment).length === 1 ? '' : 's'}` : ''}`;
  };
  const changed = n => { place(n); counts(); save(); };
  const refilter = () => { for (const n of s.notes) { const el = els.get(n.id); if (el) el.hidden = !shown(n); } };
  const fillFilter = () => {
    const cur = filterSel.value || 'all';
    filterSel.replaceChildren(...[['all', 'All notes'], ['key', 'Key moments'], ...Object.entries(MARKS).map(([k, m]) => [k, m.label + 's']), ...s.people.map(p => ['who:' + p, p])]
      .map(([v, t]) => h('option', { value: v, selected: v === cur }, t)));
  };
  search.addEventListener('input', refilter); filterSel.addEventListener('change', refilter);
  fillFilter();
  log.append(empty);
  s.notes.sort((a, b) => a.t - b.t);
  for (const n of s.notes.sort((a, b) => a.t - b.t)) place(n);
  counts();
  requestAnimationFrame(() => (log.scrollTop = log.scrollHeight));

  function edit(n) {
    const el = els.get(n.id);
    const box = h('textarea', { class: 'input', rows: Math.min(8, n.text.split('\n').length + 1) }, n.text);
    box.value = n.text;
    const d = new Date(n.t), p = x => String(x).padStart(2, '0');
    const time = h('input', { class: 'input', type: 'time', step: 1, value: `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`, 'aria-label': 'Time' });
    const who = select([['', 'Nobody in particular'], ...s.people.map(x => [x, x])], n.who, () => {});
    const mark = select([['', 'No mark'], ...Object.entries(MARKS).map(([k, m]) => [k, m.label])], n.mark, () => {});
    const done = ok => {
      if (ok) {
        n.text = box.value.trim() || n.text; n.who = who.value; n.mark = mark.value; n.edited = Date.now();
        const [hh, mm, ss = 0] = time.value.split(':').map(Number);
        if (!isNaN(hh)) { const t = new Date(n.t); t.setHours(hh, mm, ss); n.t = t.getTime(); }
        els.get(n.id)?.remove(); els.delete(n.id);
      }
      changed(n); ta.focus();
    };
    box.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); done(true); } if (e.key === 'Escape') { e.preventDefault(); done(false); } });
    el.querySelector('.nt-body').replaceChildren(h('div', { class: 'nt-edit' }, box, h('div', { class: 'nt-edit-row' }, time, who, mark,
      h('button', { type: 'button', class: 'btn primary', onclick: () => done(true) }, 'Save'), h('button', { type: 'button', class: 'btn ghost', onclick: () => done(false) }, 'Cancel'))));
    box.focus();
  }

  /* composing */
  const chip = (label, key, pressed, onclick, cls = '') => h('button', { type: 'button', class: 'nt-chip ' + cls, 'aria-pressed': String(!!pressed), onclick }, label, key ? h('kbd', {}, key) : null);
  const drawChips = () => {
    whoEl.replaceChildren(...s.people.map((p, i) => chip(p, i < 9 ? 'Alt+' + (i + 1) : '', draft.who === p, () => setWho(p))),
      h('button', { type: 'button', class: 'nt-chip add', onclick: addPerson, title: 'Add a person' }, '+ Person'));
    markEl.replaceChildren(...Object.entries(MARKS).map(([k, m]) => chip(m.label, 'Alt+' + m.k, draft.mark === k, () => setMark(k), 'm')),
      chip('Important', 'Alt+I', draft.star, () => { draft.star = !draft.star; stampNow(); drawChips(); keepDraft(); }, 's'));
  };
  const stampText = () => stampEl.textContent = draft.t ? `This note will be timed ${clock(draft.t)}` : 'The time is taken when you start typing';
  const stampNow = () => { if (!draft.t) draft.t = Date.now(); stampText(); };
  const keepDraft = () => { draft.text = ta.value; s.draft = draft; save(); };
  const setWho = p => { draft.who = draft.who === p ? '' : p; drawChips(); keepDraft(); ta.focus(); };
  const setMark = k => { draft.mark = draft.mark === k ? '' : k; if (draft.mark) stampNow(); drawChips(); keepDraft(); ta.focus(); };
  async function addPerson() {
    const i = h('input', { class: 'input', placeholder: 'e.g. Dr Patel (expert witness)' });
    const name = await modal({ title: 'Add a person', body: i, actions: [{ label: 'Cancel' }, { label: 'Add', primary: true, get: () => i.value.trim() }] });
    if (name && !s.people.includes(name)) { s.people.push(name); fillFilter(); setWho(name); save(); }
    ta.focus();
  }
  const commit = () => {
    const text = ta.value.trim();
    if (!text && !draft.mark && !draft.star) return;
    const n = { id: newId(), t: draft.t || Date.now(), who: draft.who, mark: draft.mark, star: draft.star, text, del: false };
    const stick = nearBottom();
    s.notes.push(n);
    draft = { t: null, who: draft.who, mark: '', star: false, text: '' };
    s.draft = draft; ta.value = '';
    place(n); counts(); drawChips(); stampText(); save(true);
    if (stick) log.scrollTop = log.scrollHeight;
  };
  const sysNote = (mark, text = '') => {
    const n = { id: newId(), t: Date.now(), who: '', mark, star: false, text, del: false };
    s.notes.push(n); place(n); counts(); save(true); log.scrollTop = log.scrollHeight;
  };
  ta.value = draft.text || '';
  ta.addEventListener('input', () => {
    if (ta.value.trim()) stampNow();
    else if (!draft.mark && !draft.star) { draft.t = null; stampText(); }
    clearTimeout(ta.saveT); ta.saveT = setTimeout(keepDraft, 1500);
  });
  ta.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); commit(); }
    if (e.key === 'Escape') { draft.mark = ''; draft.star = false; if (!ta.value.trim()) draft.t = null; drawChips(); stampText(); }
  });
  const onKey = e => {
    if (!document.body.contains(ta) || document.querySelector('.modal-back')) return;
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      const d = /^Digit([0-9])$/.exec(e.code)?.[1];
      if (d) { e.preventDefault(); if (d === '0') { draft.who = ''; drawChips(); } else if (s.people[d - 1]) setWho(s.people[d - 1]); return; }
      const mk = Object.entries(MARKS).find(([, m]) => m.key === e.code)?.[0];
      if (mk) { e.preventDefault(); setMark(mk); return; }
      if (e.code === 'KeyI') { e.preventDefault(); draft.star = !draft.star; stampNow(); drawChips(); ta.focus(); return; }
    }
    // typing anywhere on the page goes into the note
    const tgt = e.target, typing = tgt instanceof HTMLInputElement || tgt instanceof HTMLTextAreaElement || tgt instanceof HTMLSelectElement || tgt?.isContentEditable;
    if (!typing && !e.ctrlKey && !e.metaKey && !e.altKey && e.key.length === 1) ta.focus();
  };
  document.addEventListener('keydown', onKey);
  drawChips(); stampText();

  /* recording */
  let recorder = null, stopMeter = () => {};
  const recState = () => {
    const st = recorder?.state || 'inactive';
    recEl.className = 'nt-rec ' + (st === 'recording' ? '' : st === 'paused' ? 'paused' : 'off');
    recEl.querySelector('.nt-meter').hidden = st !== 'recording';
    restartBtn.hidden = !(o.record && CAN_RECORD && st === 'inactive' && recorder);
  };
  const startRecording = async () => {
    stopMeter();
    recorder = new Recorder(s, {
      save: () => save(true), onChange: recState,
      onLost: () => { stopMeter(); sysNote('sys', 'Recording stopped: the microphone was disconnected or taken by another app'); warn('rec', 'Recording has stopped: the microphone was disconnected or another app took it. Your notes are still being saved.', h('button', { type: 'button', class: 'btn ghost', onclick: () => restartBtn.click() }, 'Start recording again')); },
      onError: e => { console.error(e); warn('recsave', 'The recording could not be saved on this device (the disk may be full). Your notes are still safe.'); },
    });
    await recorder.start(o.mic);
    s.record = true;
    warn('rec', null);
    stopMeter = levelWatch(recorder.stream, meterBar, q => warn('quiet', q ? 'The microphone has heard nothing for two minutes. Check it is not muted and is pointing at the speakers.' : null));
    sysNote('sys', s.recs.length > 1 ? `Recording started again (part ${s.recs.length})` : 'Recording started');
  };
  restartBtn.onclick = async () => {
    restartBtn.disabled = true;
    try { await startRecording(); } catch (e) { warn('rec', 'The microphone could not be started. ' + (e.message || '')); } finally { restartBtn.disabled = false; }
  };
  if (o.record && CAN_RECORD) {
    try { await startRecording(); }
    catch (e) { // never hold up the notes: carry on without sound, and say why
      console.error(e);
      recorder = { state: 'inactive' };
      warn('rec', (e?.name === 'NotAllowedError' ? 'Microphone access was blocked, so nothing is being recorded. Allow it from the icon in the address bar, then try again.' : 'The microphone could not be started, so nothing is being recorded. ' + (e?.message || '')) + ' Your notes are being saved as normal.',
        h('button', { type: 'button', class: 'btn ghost', onclick: () => restartBtn.click() }, 'Try again'));
    }
  }
  recState();

  /* recess */
  let inRecess = false;
  const recessState = () => { recessBtn.textContent = inRecess ? 'Back from recess' : 'Recess'; recessBtn.classList.toggle('primary', inRecess); recessBtn.classList.toggle('ghost', !inRecess); };
  recessBtn.onclick = () => {
    inRecess = !inRecess;
    if (inRecess) { recorder?.pause?.(); sysNote('recess'); } else { recorder?.resume?.(); sysNote('resumed'); }
    recessState(); recState(); ta.focus();
  };
  const lastSys = visible(s).filter(n => n.mark === 'recess' || n.mark === 'resumed').at(-1);
  if (lastSys?.mark === 'recess' && !recorder) inRecess = true;
  recessState();

  copyBtn.onclick = async () => {
    copyBtn.disabled = true;
    try { await save(true); await saveFile(slug(s) + '-notes.docx', await toDocx(s)); } catch (e) { toast('The copy could not be made. ' + (e.message || ''), 'err'); } finally { copyBtn.disabled = false; }
  };

  /* clock, screen, leaving */
  const tick = () => {
    timeEl.textContent = clock(Date.now());
    const st = recorder?.state || 'inactive';
    recText.textContent = st === 'recording' ? `Recording ${hms(recLength(recorder.r))}` : st === 'paused' ? `Recording paused ${hms(recLength(recorder.r))}` : (o.record && recorder ? 'Not recording' : 'Notes only');
    const t = `${inRecess ? 'Recess' : st === 'recording' ? '● ' + hms(recLength(recorder.r)) : clock(Date.now(), false)} · Notes`;
    if (document.title !== t) document.title = t;
  };
  const title = document.title;
  tick();
  const timer = setInterval(tick, 1000);
  const awake = o.awake ? keepAwake() : () => {};
  const guard = e => { if (recorder?.state && recorder.state !== 'inactive') { e.preventDefault(); e.returnValue = ''; } };
  window.addEventListener('beforeunload', guard);
  // a tab hidden for a long time (a laptop lid closed) can lose its microphone: say so when it comes back
  const onVis = () => { if (document.visibilityState === 'visible') { save(true); recState(); } else save(true); };
  document.addEventListener('visibilitychange', onVis);
  const onPageHide = () => { s.draft = { ...draft, text: ta.value }; store.put(s); };
  window.addEventListener('pagehide', onPageHide);
  await save(true);
  ta.focus();

  let watch = 0;
  const finished = await new Promise(res => {
    endBtn.onclick = async () => { if (await ask('End this session?', 'Recording stops and you can download your notes. You can add more notes later from the list of saved sessions.', 'End session')) res(true); };
    watch = setInterval(() => { if (!ctx.alive()) res(false); }, 400); // the person went to another tool
  });
  clearInterval(watch);

  /* wrap up */
  if (ta.value.trim()) commit();
  clearInterval(timer);
  document.removeEventListener('keydown', onKey);
  document.removeEventListener('visibilitychange', onVis);
  window.removeEventListener('beforeunload', guard);
  window.removeEventListener('pagehide', onPageHide);
  document.title = title;
  stopMeter(); awake();
  endBtn.disabled = true; recessBtn.disabled = true;
  if (inRecess) recorder?.resume?.();
  await recorder?.stop?.();
  if (finished) s.ended = Date.now();
  s.draft = null;
  await save(true);
  release();
  hiddenSide.forEach(el => (el.hidden = false));
  if (statusEl) statusEl.hidden = false;
  if (sideTitle) sideTitle.textContent = 'Options';
  if (!finished || !ctx.alive()) return null;
  return exportResult(ctx, s, { audio: true });
}

/* ---------------- downloads ---------------- */
async function exportResult(ctx, s, { audio }) {
  ctx.progress('Preparing your notes…', 0.05);
  const base = slug(s);
  const files = [
    { name: base + '-notes.docx', blob: await toDocx(s) },
    { name: base + '-notes.pdf', blob: await toPdf(s) },
    { name: base + '-notes.txt', blob: new Blob([toText(s)], { type: 'text/plain' }) },
  ];
  if (audio && s.recs.length) files.push(...await recordingFiles(s, (t, p) => ctx.progress(t, p), ctx.alive));
  const notes = visible(s), keys = notes.filter(keyMoment);
  const canTx = s.recs.length && CAN_TRANSCRIBE && !txDone(s);
  const preview = h('div', { class: 'nt-done' },
    keys.length ? h('div', { class: 'nt-keylist' }, h('h4', {}, 'Key moments'), h('ul', {}, keys.slice(0, 12).map(n =>
      h('li', {}, h('b', {}, clock(n.t, false)), ' ', [n.who, markLabel(n)].filter(Boolean).join(' · '), n.text ? ' — ' + n.text.slice(0, 120) : '')))) : null,
    canTx ? h('div', { class: 'nt-txoffer' },
      h('p', {}, h('b', {}, 'Want a written transcript of the recording?'), ' It is made on this computer and takes roughly a third to the whole length of the recording. You can stop and carry on later.'),
      h('button', { type: 'button', class: 'btn primary', onclick: () => { pendingJob = { type: 'transcribe', id: s.id }; ctx.restart(); } }, s.transcript ? 'Finish the transcript' : 'Make a transcript')) : null);
  const len = s.recs.reduce((x, r) => x + recLength(r), 0);
  return {
    files, preview, zipName: base,
    title: 'Your notes are ready',
    note: `${notes.length} note${notes.length === 1 ? '' : 's'}${len ? `, ${hms(len)} of recording` : ''}${s.transcript ? (txDone(s) ? ', with the transcript' : `, with ${Math.round(txShare(s) * 100)}% of the transcript`) : ''}. The session stays saved on this device under "Your saved sessions".`,
  };
}

/* ---------------- transcript ---------------- */
async function transcribeFlow(ctx, s) {
  const release = await holdLock(s.id);
  if (!release) throw new Error('This session is open in another tab or window. Close it there first.');
  const awake = keepAwake();
  const liveText = h('pre', { class: 'text-preview nt-tx' });
  const eta = h('p', { class: 'muted' });
  ctx.main.replaceChildren(h('div', { class: 'panel' }, h('h3', {}, `Transcribing "${titleOf(s)}"`),
    h('p', {}, 'Keep this tab open and the computer plugged in. Progress is saved as it goes: if you stop, choose ', h('b', {}, 'Finish transcript'), ' later to carry on from the same place.'),
    eta), liveText);
  s.transcript ||= { lang: prefs.language, chunks: [], upto: {}, done: {} };
  s.transcript.upto ||= {}; s.transcript.done ||= {};
  const total = s.recs.reduce((x, r) => x + recLength(r), 0);
  const t0 = performance.now(), startShare = txShare(s);
  try {
    for (const [i, r] of s.recs.entries()) {
      if (s.transcript.done[r.id]) continue;
      const parts = await store.chunks(r.id);
      if (!parts.length) { s.transcript.done[r.id] = true; continue; }
      const type = (r.mime || 'audio/webm').split(';')[0];
      const file = new File(parts.sort((a, b) => a.n - b.n).map(p => p.blob), 'rec.' + (/mp4/.test(type) ? 'm4a' : 'webm'), { type });
      const from = s.transcript.upto[r.id] || 0;
      const label = s.recs.length > 1 ? `Part ${i + 1} of ${s.recs.length} · ` : '';
      try {
        await transcribe(file, {
          language: s.transcript.lang || prefs.language || '', task: 'transcribe', from, alive: ctx.alive,
          progress: (text, p) => {
            ctx.progress(label + text, p);
            const share = txShare(s), spent = (performance.now() - t0) / 1000, gained = share - startShare;
            if (gained > 0.01 && spent > 20) eta.textContent = `About ${hms(spent / gained * (1 - share))} left (${Math.round(share * 100)}% done).`;
          },
          onSegment: add => {
            liveText.textContent += add.map(c => c.text.trim() ? `${clock(wallAt(r, c.start))}  ${c.text.trim()}\n` : '').join('');
            if (liveText.textContent.length > 20000) liveText.textContent = liveText.textContent.slice(-15000);
            liveText.scrollTop = liveText.scrollHeight;
          },
          onPiece: async ({ upto, chunks, language }) => {
            s.transcript.chunks.push(...chunks.map(c => ({ rec: r.id, start: c.start, end: c.end, text: c.text.trim() })).filter(c => c.text));
            s.transcript.upto[r.id] = upto;
            if (language) s.transcript.lang = language;
            await store.put(s);
          },
        });
      } catch (e) {
        if (!/No speech was found/.test(e.message)) throw e;
      }
      s.transcript.done[r.id] = true;
      await store.put(s);
    }
  } finally { awake(); release(); }
  if (!ctx.alive()) return null;
  ctx.progress('Writing the documents…', 1);
  const res = await exportResult(ctx, s, { audio: false });
  res.title = 'Your transcript is ready';
  res.note = `${hms(total)} of recording transcribed, with your notes woven in at the times you took them. ${TX_CAVEAT}`;
  return res;
}

export const css = `
.nt-list { display: grid; gap: 10px }
.nt-item { display: flex; flex-wrap: wrap; gap: 10px 16px; align-items: center; justify-content: space-between; padding: 12px 14px; border: 1px solid var(--line); border-radius: 12px; background: var(--bg) }
.nt-item h4 { margin: 0 0 3px; font-size: 16px; overflow-wrap: anywhere }
.nt-item .acts { display: flex; gap: 6px; flex-wrap: wrap; align-items: center }
.nt-item .btn { min-height: 38px; padding: 6px 14px }
.nt-badge { display: inline-block; vertical-align: 2px; font-size: 11px; font-weight: 700; padding: 2px 8px; border-radius: 99px; background: color-mix(in srgb, var(--c-record) 14%, transparent); color: var(--c-record) }
.nt-new textarea.input { min-height: 0; resize: vertical; font-size: 15px }
.nt-law { padding: 10px 12px; border-radius: 10px; background: var(--accent-soft); font-size: 14px; margin: 6px 0 }
.nt-keys { display: grid; grid-template-columns: auto 1fr; gap: 4px 10px; margin: 14px 0 4px; font-size: 13px; color: var(--muted) }
.nt-keys kbd { font: 600 12px Inter, sans-serif; color: var(--ink); white-space: nowrap }
.nt-live { display: flex; flex-direction: column; gap: 10px; min-width: 0 }
.nt-head { display: flex; flex-wrap: wrap; align-items: center; gap: 10px 20px; padding: 12px 16px; background: var(--card); border: 1px solid var(--line); border-radius: var(--r); box-shadow: var(--shadow) }
.nt-title { flex: 1; min-width: 160px } .nt-title b { display: block; font-size: 17px; overflow-wrap: anywhere } .nt-title small { color: var(--muted) }
.nt-clock { font: 700 28px/1 ui-monospace, "SF Mono", Menlo, Consolas, monospace; font-variant-numeric: tabular-nums }
.nt-rec { display: flex; align-items: center; gap: 8px; font-weight: 600; font-size: 14px; font-variant-numeric: tabular-nums }
.nt-rec > i { width: 11px; height: 11px; border-radius: 50%; background: var(--c-record); animation: nt-blink 1.2s infinite }
.nt-rec.off > i { background: var(--muted); opacity: .5; animation: none } .nt-rec.paused > i { background: #d9a400; animation: none }
@keyframes nt-blink { 50% { opacity: .25 } }
.nt-meter { width: 70px; height: 7px; border-radius: 4px; background: var(--line); overflow: hidden } .nt-meter b { display: block; height: 100%; width: 0; background: var(--wave); transition: width .12s }
.nt-saved { font-size: 12px; color: var(--muted) }
.nt-small { font-size: 13.5px; margin: 6px 0 0 }
.nt-warns { display: grid; gap: 8px } .nt-warns:empty { display: none }
.nt-warn { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; padding: 10px 14px; border-radius: 10px; background: var(--accent-soft); border: 1px solid color-mix(in srgb, var(--accent) 45%, transparent); font-weight: 600 }
.nt-filter { display: flex; gap: 8px } .nt-filter input { flex: 1 } .nt-filter select { width: auto; max-width: 45% }
.nt-log { min-height: 220px; max-height: 52vh; overflow: auto; background: var(--card); border: 1px solid var(--line); border-radius: var(--r) }
.nt-empty { padding: 40px 20px; text-align: center; color: var(--muted) }
.nt-note { display: grid; grid-template-columns: 5.4em 1fr auto; gap: 10px; padding: 9px 14px; border-bottom: 1px solid color-mix(in srgb, var(--line) 70%, transparent) }
.nt-note time { font-variant-numeric: tabular-nums; color: var(--muted); font-size: 13px; padding-top: 2px; cursor: default }
.nt-text { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.45 }
.nt-meta { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 2px }
.nt-tag { font-size: 12px; font-weight: 700; padding: 1px 8px; border-radius: 99px; background: color-mix(in srgb, var(--c-from) 13%, transparent); color: var(--c-from) }
.nt-tag.m { background: color-mix(in srgb, var(--c-optimize) 15%, transparent); color: var(--c-optimize); text-transform: uppercase; letter-spacing: .03em }
.nt-note.star { background: light-dark(#fff7d1, #3a3312) }
.nt-note.sys .nt-text { color: var(--muted); font-style: italic }
.nt-note.del .nt-body { text-decoration: line-through; opacity: .45 }
.nt-acts { display: flex; align-items: flex-start; gap: 2px; opacity: .4 } .nt-note:hover .nt-acts, .nt-note:focus-within .nt-acts { opacity: 1 }
.nt-acts button { border: 0; background: none; color: inherit; cursor: pointer; padding: 3px 6px; border-radius: 6px; font-size: 15px; line-height: 1.2 } .nt-acts button:hover { background: var(--line) }
.nt-acts button.on { color: #c99a00 }
.nt-edit { display: grid; gap: 8px } .nt-edit textarea { min-height: 0; resize: vertical }
.nt-edit-row { display: flex; flex-wrap: wrap; gap: 6px } .nt-edit-row .input { width: auto; min-height: 38px; padding: 6px 10px } .nt-edit-row .btn { min-height: 38px; padding: 6px 14px }
.nt-compose { position: sticky; bottom: 8px; z-index: 2; display: grid; gap: 8px; padding: 10px 12px; background: var(--card); border: 1px solid var(--line); border-radius: var(--r); box-shadow: var(--shadow) }
.nt-chips { display: flex; flex-wrap: wrap; gap: 6px }
.nt-chip { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; padding: 3px 11px; border: 1px solid var(--line); border-radius: 99px; background: var(--bg); color: var(--ink); font: 500 13px Inter, sans-serif; cursor: pointer }
.nt-chip kbd { font: 500 10.5px Inter, sans-serif; color: var(--muted) }
.nt-chip[aria-pressed=true] { background: var(--c-from); border-color: var(--c-from); color: #fff } .nt-chip[aria-pressed=true] kbd { color: rgb(255 255 255 / .8) }
.nt-chip.m[aria-pressed=true] { background: var(--c-optimize); border-color: var(--c-optimize) }
.nt-chip.s[aria-pressed=true] { background: #b48900; border-color: #b48900 }
.nt-chip.add { border-style: dashed; color: var(--muted) }
.nt-compose textarea { width: 100%; min-height: 70px; resize: vertical; padding: 10px 12px; border: 1px solid var(--line); border-radius: 10px; background: var(--bg); color: var(--ink); font: 17px/1.45 Inter, sans-serif }
.nt-compose textarea:focus { outline: 2px solid var(--focus); border-color: transparent }
.nt-hint { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 4px 12px; font-size: 12px; color: var(--muted) }
.nt-done { text-align: left; display: grid; gap: 14px; margin: 6px 0 10px }
.nt-keylist h4 { margin: 0 0 6px } .nt-keylist ul { margin: 0; padding-left: 18px; display: grid; gap: 4px; font-size: 14px }
.nt-txoffer { padding: 14px; border-radius: 12px; background: var(--bg); border: 1px solid var(--line); display: grid; gap: 10px; justify-items: start }
.nt-tx { max-height: 50vh }
@media (max-width: 700px) {
  .nt-clock { font-size: 22px }
  .nt-note { grid-template-columns: 4.6em 1fr; } .nt-acts { grid-column: 2; opacity: 1 }
  .nt-compose kbd, .nt-hint span:last-child { display: none }
}
`;

export const tools = [notetaker];
