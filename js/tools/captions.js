// Transcribe and Add subtitles. Speech recognition is Whisper running in a worker on this device;
// subtitles are drawn onto each video frame and re-encoded with Mediabunny.
import { h, baseName, ext, CDN, lib, fmtSize } from '../core.js';
import { field, select, checkbox, choice, dropzone, fmtTime } from '../ui.js';
import { VIDEO, AUDIO, probe, run, OUT, audioOpts, decodeAudio, containerFor, info, need } from './media.js';

const SUBS = '.srt,.vtt';
const isSub = f => /[.](srt|vtt)$/i.test(f.name);
const LANGS = [['', 'Detect automatically'], ['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['it', 'Italian'], ['pt', 'Portuguese'],
  ['nl', 'Dutch'], ['pl', 'Polish'], ['uk', 'Ukrainian'], ['ru', 'Russian'], ['tr', 'Turkish'], ['ar', 'Arabic'], ['hi', 'Hindi'], ['ja', 'Japanese'],
  ['ko', 'Korean'], ['zh', 'Chinese'], ['id', 'Indonesian'], ['vi', 'Vietnamese'], ['sv', 'Swedish']];

/* ---------------- subtitle files ---------------- */
export function parseSubs(text) {
  const ts = s => {
    const m = String(s).trim().match(/(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})/);
    return m ? (+(m[1] || 0)) * 3600 + (+m[2]) * 60 + (+m[3]) + (+m[4].padEnd(3, '0')) / 1000 : NaN;
  };
  const cues = [];
  for (const b of text.replace(/^﻿/, '').replace(/\r/g, '').split(/\n{2,}/)) {
    const lines = b.split('\n'), i = lines.findIndex(l => l.includes('-->'));
    if (i < 0) continue;
    const [a, z] = lines[i].split('-->');
    const start = ts(a), end = ts(z.trim().split(/\s+/)[0]);
    const body = lines.slice(i + 1).join('\n').replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, '').trim();
    if (isFinite(start) && isFinite(end) && end > start && body) cues.push({ start, end, text: body });
  }
  return cues.sort((a, b) => a.start - b.start);
}
const stamp = (t, sep) => {
  const ms = Math.max(0, Math.round(t * 1000)), p = (n, w = 2) => String(n).padStart(w, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)}${sep}${p(ms % 1000, 3)}`;
};
export const toSrt = cues => cues.map((c, i) => `${i + 1}\n${stamp(c.start, ',')} --> ${stamp(c.end, ',')}\n${c.text}\n`).join('\n');
export const toVtt = cues => 'WEBVTT\n\n' + cues.map(c => `${stamp(c.start, '.')} --> ${stamp(c.end, '.')}\n${c.text}\n`).join('\n');

/** Splits long recognised phrases into readable captions: at most two lines of about 42 characters, at most 6 seconds. */
export function cuesFrom(chunks, maxChars = 84, maxDur = 6) {
  const out = [];
  for (const c of chunks) {
    const text = c.text.replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const dur = Math.max(0.3, c.end - c.start);
    const parts = Math.max(Math.ceil(text.length / maxChars), Math.ceil(dur / maxDur));
    if (parts <= 1) { out.push({ start: c.start, end: Math.max(c.end, c.start + 0.3), text: wrap2(text) }); continue; }
    // split at word boundaries into pieces of similar length, timed by their share of characters
    const words = text.split(' '), target = text.length / parts, pieces = [];
    let cur = '';
    for (const w of words) {
      if (cur && cur.length + 1 + w.length > target * 1.15 && pieces.length < parts - 1) { pieces.push(cur); cur = w; }
      else cur = cur ? cur + ' ' + w : w;
    }
    if (cur) pieces.push(cur);
    const total = pieces.reduce((s, p) => s + p.length, 0);
    let t = c.start;
    for (const p of pieces) { const d = dur * p.length / total; out.push({ start: t, end: t + d, text: wrap2(p) }); t += d; }
  }
  return out;
}
function wrap2(text, max = 42) { // break into two balanced lines when it's long
  if (text.length <= max) return text;
  const mid = text.length / 2;
  let best = -1;
  for (let i = 0; i < text.length; i++) if (text[i] === ' ' && (best < 0 || Math.abs(i - mid) < Math.abs(best - mid))) best = i;
  return best < 0 ? text : text.slice(0, best) + '\n' + text.slice(best + 1);
}
function plainText(chunks, stamps) {
  let s = '', lastEnd = -1;
  for (const c of chunks) {
    const t = c.text.trim();
    if (!t) continue;
    if (stamps) s += `[${fmtTime(c.start, false)}] ${t}\n`;
    else { s += (lastEnd >= 0 && c.start - lastEnd > 1.5 ? '\n\n' : s ? ' ' : '') + t; lastEnd = c.end; }
  }
  return s.trim() + '\n';
}

/* ---------------- speech recognition ---------------- */
const RATE = 16000, BLOCK = 600 * RATE; // work through long recordings ten minutes at a time

/** 16 kHz mono sound in pieces of up to ten minutes, decoded only as it is needed, so a recording
 *  several hours long never has to fit in memory at once. Starts `from` seconds in. */
async function* sound16k(file, from = 0) {
  let m = null;
  try { m = await probe(file); need(m, 'audio'); } catch (e) { if (/no sound/.test(e.message)) throw e; m = null; }
  if (m) {
    let readable = false;
    const sink = new m.M.AudioBufferSink(m.a);
    let out = new Float32Array(BLOCK), n = 0, pos = 0, started = false;
    try {
      for await (const { buffer, timestamp } of sink.buffers(from > 0 ? from : undefined)) {
        const r = buffer.sampleRate, ch = buffer.numberOfChannels, len = buffer.length, step = r / RATE;
        if (!started) { started = true; pos = Math.max(0, (from - timestamp) * r); yield { start: Math.max(from, timestamp), total: m.duration }; }
        readable = true;
        const chans = Array.from({ length: ch }, (_, i) => buffer.getChannelData(i));
        const box = Math.max(1, Math.round(step)), half = box >> 1; // simple low-pass before thinning out
        for (; pos < len; pos += step) {
          const i0 = Math.floor(pos), k1 = Math.min(len, i0 + box - half);
          let v = 0, cnt = 0;
          for (let k = Math.max(0, i0 - half); k < k1; k++) { for (let c = 0; c < ch; c++) v += chans[c][k]; cnt += ch; }
          out[n++] = cnt ? v / cnt : 0;
          if (n === BLOCK) { yield { audio: out }; out = new Float32Array(BLOCK); n = 0; }
        }
        pos -= len;
      }
      if (!started) yield { start: from, total: m.duration };
      if (n) yield { audio: out.subarray(0, n) };
      return;
    } catch (e) {
      if (readable) throw e;
      console.warn('streaming decode failed, using the browser decoder', e);
    }
  }
  const buf = await decodeAudio(file); // the browser's own decoder handles a few more formats
  const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(buf.duration * RATE)), RATE);
  const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start();
  const all = (await off.startRendering()).getChannelData(0);
  const s0 = Math.min(all.length, Math.round(from * RATE));
  yield { start: s0 / RATE, total: buf.duration };
  for (let i = s0; i < all.length; i += BLOCK) yield { audio: all.slice(i, Math.min(all.length, i + BLOCK)) };
}

/** Cut points every 28 s or less, at the quietest moment near the end so words aren't split. */
function cutsFor(a) {
  const segs = [], max = 28 * RATE, win = RATE / 10;
  let start = 0;
  while (a.length - start > max) {
    let best = start + max, bestE = Infinity;
    for (let i = start + 16 * RATE; i + win <= start + max; i += win / 2) {
      let e = 0; for (let j = i; j < i + win; j += 4) e += a[j] * a[j];
      if (e < bestE) { bestE = e; best = i + win / 2; }
    }
    segs.push([start, best]); start = best;
  }
  if (a.length > start) segs.push([start, a.length]);
  return segs;
}
const rms = (a, s, e) => { let sum = 0, cnt = 0; for (let i = s; i < e; i += 8) { sum += a[i] * a[i]; cnt++; } return Math.sqrt(sum / Math.max(1, cnt)); };
/** Quiet, far-away voices (a room microphone) are lifted a little, so they aren't mistaken for silence. */
function lift(a) {
  const win = RATE / 10, levels = [];
  for (let i = 0; i + win <= a.length; i += win) levels.push(rms(a, i, i + win));
  if (!levels.length) return a;
  levels.sort((x, y) => x - y);
  const p90 = levels[Math.floor(levels.length * 0.9)];
  const g = p90 > 0 ? Math.min(4, 0.05 / p90) : 1;
  if (g <= 1.05) return a;
  for (let i = 0; i < a.length; i++) a[i] = Math.max(-1, Math.min(1, a[i] * g));
  return a;
}

/** "fr" → "French", using the browser's own list of language names. */
function langName(code) { try { return new Intl.DisplayNames(['en'], { type: 'language' }).of(code); } catch { return code; } }

let worker = null;
function getWorker() { return worker ||= new Worker(new URL('../whisper-worker.js', import.meta.url), { type: 'module' }); }
const stopWorker = () => { worker?.terminate(); worker = null; };
/** One piece through Whisper. Resolves with the language and the timed phrases (times within the piece). */
function whisperPiece(audio, segments, { language, task, alive, onLoad, onLanguage, onSegment }) {
  const w = getWorker();
  return new Promise((resolve, reject) => {
    const chunks = [];
    const stopWatch = setInterval(() => { if (!alive()) { cleanup(); stopWorker(); reject(new Error('Cancelled')); } }, 500);
    const cleanup = () => { clearInterval(stopWatch); w.onmessage = w.onerror = null; };
    w.onerror = e => { cleanup(); stopWorker(); reject(new Error('The speech model could not start. ' + (e.message || ''))); };
    w.onmessage = ({ data: d }) => {
      if (d.type === 'load') onLoad?.(d.loaded, d.total);
      else if (d.type === 'language') { language = d.language; onLanguage?.(language); }
      else if (d.type === 'segment') {
        const add = d.chunks.map(c => ({ start: d.offset + c.start, end: d.offset + Math.min(c.end, d.len), text: c.text }));
        chunks.push(...add); onSegment?.(add, d.offset + d.len);
      } else if (d.type === 'done') { cleanup(); resolve({ language, chunks }); }
      else if (d.type === 'error') {
        cleanup(); stopWorker();
        reject(new Error(/fetch|404|Could not locate|load model/i.test(d.message)
          ? 'The speech model could not be loaded. If you host this site yourself, upload the vendor/models folder too, or allow the page to reach huggingface.co.'
          : 'Speech recognition failed: ' + d.message));
      }
    };
    w.postMessage({ type: 'run', audio, segments, language, task }, [audio.buffer]);
  });
}

/** Runs Whisper over a file, ten minutes at a time. Calls onSegment with each new batch of timed phrases,
 *  and onPiece({ upto, chunks, language }) each time everything before `upto` seconds is finished,
 *  so a caller can keep its place and carry on later with `from`. */
export async function transcribe(file, { language, task, progress, onSegment, onPiece, alive, from = 0 }) {
  progress('Reading the sound…', 0);
  const src = sound16k(file, from);
  const head = (await src.next()).value;
  const dur = Math.max(0.1, head.total || 0), all = [];
  let at = head.start, carry = new Float32Array(0), heard = false, lang = language;
  const say = done => progress(`${lang ? langName(lang) + ' · ' : ''}Listening… ${fmtTime(done, false)} of ${fmtTime(dur, false)}`, 0.05 + 0.95 * Math.min(1, done / dur));
  let next = await src.next();
  while (!next.done) {
    const piece = next.value.audio;
    if (!alive()) throw new Error('Cancelled');
    next = await src.next(); // read ahead, to know whether this is the last piece
    const last = next.done;
    const a = new Float32Array(carry.length + piece.length); a.set(carry); a.set(piece, carry.length);
    const cuts = cutsFor(a), use = last ? cuts : cuts.slice(0, -1);
    const end = use.length ? use.at(-1)[1] : 0;
    carry = a.slice(end);
    if (end) {
      const body = lift(a.slice(0, end));
      const keep = use.filter(([s, e]) => e - s > RATE * 0.3 && rms(body, s, e) > 0.004);
      let got = [];
      if (keep.length) {
        heard = true;
        const r = await whisperPiece(body, keep, {
          language: lang, task, alive,
          onLoad: (l, t) => progress(l < t ? `Loading the speech model… ${fmtSize(l)} of ${fmtSize(t)}` : 'Preparing the speech model…', 0.05 * l / t),
          onLanguage: l => { lang = l; all.language = l; say(at); },
          onSegment: (add, upto) => { const moved = add.map(c => ({ ...c, start: c.start + at, end: c.end + at })); onSegment?.(moved); say(at + upto); },
        });
        lang = r.language || lang;
        got = r.chunks.map(c => ({ ...c, start: c.start + at, end: c.end + at }));
        all.push(...got);
      }
      at += end / RATE;
      all.language = lang;
      await onPiece?.({ upto: at, chunks: got, language: lang });
      say(at);
    }
  }
  if (!heard && !from) throw new Error('No speech was found: the sound is silent or very quiet.');
  all.language = lang;
  return all;
}
const langPicker = o => field('Language spoken', select(LANGS, o.language, v => (o.language = v)), 'Whisper works best with English. Other languages work too, with a few more mistakes.');

/* ---------------- Transcribe ---------------- */
const transcribeTool = {
  id: 'transcribe', cat: 'record', icon: 'transcribe', name: 'Transcribe audio & video', blurb: 'Turn speech into text and subtitle files (SRT, VTT).',
  keywords: 'transcription speech to text dictation interview meeting podcast lecture voice memo whisper srt vtt captions otter', localOnly: true,
  accept: AUDIO + ',' + VIDEO, pickLabel: 'Choose audio or video', wideMain: true, action: 'Transcribe',
  note: 'Runs on your device with OpenAI\'s Whisper model. The first time, the model (about 80 MB) is loaded; after that it\'s instant to start.',
  async setup(ctx) {
    const f = ctx.files[0];
    const m = await probe(f); need(m, 'audio');
    const o = { language: '', task: 'transcribe', stamps: false };
    const live = h('pre', { class: 'text-preview live-transcript', hidden: true });
    ctx.main.append(info(m), h('div', { class: 'panel' }, h('h3', {}, 'What you\'ll get'),
      h('ul', { class: 'plain-list' },
        h('li', {}, h('b', {}, 'A text file'), ' with everything that was said, split into paragraphs.'),
        h('li', {}, h('b', {}, 'SRT and VTT subtitle files'), ' for YouTube, Vimeo, video editors and the Add subtitles tool.')),
      h('p', { class: 'muted' }, `This takes roughly ${m.duration < 120 ? 'a minute' : 'a third to the whole length of the recording'}, depending on your computer. Keep this tab open.`)), live);
    ctx.side.append(langPicker(o),
      choice('tr-task', [{ value: 'transcribe', label: 'Write down what is said', desc: 'In the language spoken' }, { value: 'translate', label: 'Translate into English', desc: 'Write an English version' }], o.task, v => (o.task = v)),
      checkbox('Put times in the text file', o.stamps, v => (o.stamps = v)));
    ctx.setReady(true);
    ctx.action(async () => {
      live.hidden = true; live.textContent = '';
      const chunks = await transcribe(f, {
        language: o.language, task: o.task, alive: ctx.alive,
        progress: (t, p) => ctx.progress(t, p),
        onSegment: add => { live.hidden = false; live.textContent += add.map(c => `[${fmtTime(c.start, false)}] ${c.text.trim()}\n`).join(''); live.scrollTop = live.scrollHeight; },
      });
      if (!chunks.some(c => c.text.trim())) throw new Error('No speech was recognised in this file.');
      const cues = cuesFrom(chunks), b = baseName(f.name), txt = plainText(chunks, o.stamps);
      const files = [{ name: b + '.txt', blob: new Blob([txt], { type: 'text/plain' }) },
        { name: b + '.srt', blob: new Blob([toSrt(cues)], { type: 'application/x-subrip' }) },
        { name: b + '.vtt', blob: new Blob([toVtt(cues)], { type: 'text/vtt' }) }];
      const words = txt.split(/\s+/).filter(Boolean).length;
      return { files, zipName: b + '-transcript', title: 'Your transcript is ready', note: `${words.toLocaleString()} words from ${fmtTime(m.duration, false)} of sound.` + (chunks.language ? ` Language: ${langName(chunks.language)}${o.task === 'translate' && chunks.language !== 'en' ? ', translated into English' : ''}.` : ''), preview: h('pre', { class: 'text-preview done-text' }, txt) };
    }, 'Transcribe');
  },
};

/* ---------------- drawing captions (preview and final video share this) ---------------- */
function wrapLines(g, text, maxW) {
  const out = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const w of para.split(/\s+/).filter(Boolean)) {
      const t = line ? line + ' ' + w : w;
      if (line && g.measureText(t).width > maxW) { out.push(line); line = w; } else line = t;
    }
    if (line) out.push(line);
  }
  return out;
}
export function drawCaption(g, text, W, H, st) {
  if (!text) return;
  const base = Math.min(W, H), bold = st.style === 'bold';
  const size = Math.round(base * { s: 0.045, m: 0.057, l: 0.074 }[st.size] * (bold ? 1.12 : 1));
  g.save();
  g.font = `${bold ? 800 : 700} ${size}px Inter, system-ui, -apple-system, "Segoe UI", Arial, sans-serif`;
  g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
  const lines = wrapLines(g, bold ? text.toUpperCase() : text, W * 0.86);
  const lh = size * 1.25, block = lines.length * lh;
  const y0 = st.pos === 'top' ? H * 0.07 : st.pos === 'middle' ? (H - block) / 2 : H - H * 0.08 - block;
  lines.forEach((ln, i) => {
    const y = y0 + lh * (i + 0.5);
    if (st.style === 'box') {
      const w = g.measureText(ln).width + size * 0.7;
      g.fillStyle = 'rgba(0,0,0,.72)';
      g.beginPath(); g.roundRect(W / 2 - w / 2, y - lh / 2, w, lh, size * 0.18); g.fill();
      g.fillStyle = '#fff'; g.fillText(ln, W / 2, y);
    } else {
      g.strokeStyle = 'rgba(0,0,0,.92)'; g.lineWidth = size * (bold ? 0.24 : 0.17);
      g.strokeText(ln, W / 2, y);
      g.fillStyle = bold ? '#ffe14d' : '#fff'; g.fillText(ln, W / 2, y);
    }
  });
  g.restore();
}
const cueAt = (cues, t) => { for (const c of cues) { if (t >= c.start && t < c.end) return c; if (c.start > t) break; } return null; };

/* ---------------- Add subtitles ---------------- */
const subtitleTool = {
  id: 'subtitle-video', cat: 'record', icon: 'subtitles', name: 'Add subtitles to video', blurb: 'Burn captions into a video, made for you or from an SRT file.',
  keywords: 'captions subtitles srt vtt burn in hardcode tiktok reels accessibility open captions auto captions',
  accept: VIDEO + ',' + SUBS, multiple: true, pickLabel: 'Choose video', wideMain: true, action: 'Add subtitles',
  hint: CDN ? 'Add your .srt or .vtt subtitle file too' : 'or drop them here · add a .srt or .vtt file too if you already have captions',
  async setup(ctx) {
    const vf = ctx.files.find(f => !isSub(f)), sf = ctx.files.find(isSub);
    if (!vf) throw new Error('Choose a video as well as the subtitle file.');
    const m = await probe(vf); need(m, 'video');
    const W = m.v.displayWidth, H = m.v.displayHeight;
    const st = { style: 'classic', size: 'm', pos: 'bottom', srt: !CDN, language: '' };
    let cues = sf ? parseSubs(await sf.text()) : [];
    if (sf && !cues.length) throw new Error(`"${sf.name}" has no captions that could be read.`);

    /* preview: the video with the caption drawn on a canvas on top, exactly as it will be burned in */
    const url = URL.createObjectURL(vf);
    const vid = h('video', { src: url, controls: true, playsinline: true, preload: 'auto', class: 'vid' });
    const over = h('canvas', { class: 'sub-over', width: W, height: H });
    const frame = h('div', { class: 'sub-frame', style: { aspectRatio: `${W} / ${H}` } }, vid, over);
    let shownKey = '';
    const paint = (force) => {
      const c = cueAt(cues, vid.currentTime), key = (c ? c.start + c.text : '') + JSON.stringify(st);
      if (!force && key === shownKey) return;
      shownKey = key;
      const g = over.getContext('2d'); g.clearRect(0, 0, W, H);
      if (c) drawCaption(g, c.text, W, H, st);
      list.querySelectorAll('.cue').forEach(r => r.classList.toggle('on', r.dataset.start == String(c?.start)));
    };
    let raf = 0;
    const loop = () => { if (!ctx.alive()) return; paint(); raf = requestAnimationFrame(loop); };
    vid.addEventListener('play', () => { cancelAnimationFrame(raf); loop(); });
    vid.addEventListener('seeked', () => paint());
    vid.addEventListener('error', () => { frame.replaceChildren(h('p', { class: 'muted sub-novideo' }, 'This browser can\'t play this video for a preview, but the subtitles can still be added.')); });

    /* caption list */
    const list = h('div', { class: 'cue-list' });
    const count = h('span', { class: 'muted' });
    function drawList() {
      count.textContent = cues.length ? `${cues.length} captions` : '';
      list.replaceChildren(...cues.map((c, i) => {
        const ta = h('textarea', { class: 'input', rows: 2, 'aria-label': `Caption ${i + 1}` }); ta.value = c.text;
        ta.addEventListener('input', () => { c.text = ta.value; paint(true); });
        ta.addEventListener('focus', () => { vid.currentTime = c.start + 0.01; });
        return h('div', { class: 'cue', 'data-start': String(c.start) },
          h('button', { type: 'button', class: 'cue-time', title: 'Jump here', onclick: () => { vid.currentTime = c.start + 0.01; } }, fmtTime(c.start), h('small', {}, fmtTime(c.end))),
          ta,
          h('button', { type: 'button', class: 'icon-btn', title: 'Delete caption', 'aria-label': 'Delete caption', onclick: () => { cues.splice(i, 1); drawList(); paint(true); ready(); } }, '×'));
      }));
      sourcePanel.hidden = cues.length > 0;
      editPanel.hidden = !cues.length;
    }

    /* where captions come from, when no file was given */
    const autoStatus = h('div', { class: 'status', role: 'status' });
    const autoBtn = h('button', { type: 'button', class: 'btn primary' }, 'Create captions automatically');
    autoBtn.addEventListener('click', async () => {
      if (!m.a) { autoStatus.className = 'status err'; autoStatus.textContent = 'This video has no sound to make captions from.'; return; }
      autoBtn.disabled = true; ctx.setReady(false, 'Making captions…');
      cues = []; drawList();
      try {
        const chunks = await transcribe(vf, {
          language: st.language, task: 'transcribe', alive: ctx.alive,
          progress: (t, p) => { autoStatus.className = 'status busy'; autoStatus.replaceChildren(h('span', {}, t), h('span', { class: 'bar' }, h('i', { style: { width: Math.round(p * 100) + '%' } }))); },
          onSegment: add => { cues.push(...cuesFrom(add)); drawList(); editPanel.hidden = false; sourcePanel.hidden = false; },
        });
        if (!chunks.some(c => c.text.trim())) throw new Error('No speech was recognised in this video.');
        autoStatus.textContent = ''; autoStatus.className = 'status';
      } catch (e) {
        if (!ctx.alive()) return;
        autoStatus.className = 'status err'; autoStatus.textContent = e.message;
      } finally { autoBtn.disabled = false; drawList(); ready(); }
    });
    const subDrop = dropzone({ accept: SUBS, compact: true, label: 'Use a subtitle file (.srt or .vtt)', hint: '', onFiles: async ([f]) => {
      const got = parseSubs(await f.text());
      if (!got.length) { autoStatus.className = 'status err'; autoStatus.textContent = `"${f.name}" has no captions that could be read.`; return; }
      cues = got; drawList(); paint(true); ready();
    } });
    const sourcePanel = h('div', { class: 'panel sub-source' }, h('h3', {}, 'Where do the captions come from?'),
      ...(CDN ? [] : [h('p', {}, 'Let your computer listen to the video and write the captions, then fix any mistakes below.'),
        h('div', { class: 'row' }, autoBtn, h('div', { class: 'sub-lang' }, langPicker(st))), autoStatus]),
      h('p', { class: 'muted' }, CDN ? 'Add a subtitle file. Automatic captions need the self-hosted version of this site.' : 'Already have captions?'), subDrop);
    const editPanel = h('div', { class: 'panel', hidden: true }, h('div', { class: 'row spread' }, h('h3', {}, 'Captions'), count),
      h('p', { class: 'muted' }, 'Click a time to jump there. Fix any words, or delete captions you don\'t want.'), list);
    ctx.main.append(info(m), h('div', { class: 'panel' }, frame), sourcePanel, editPanel);
    drawList(); paint(true);

    /* style */
    const restyle = () => paint(true);
    ctx.side.append(
      h('h3', { class: 'side-sub' }, 'Look'),
      choice('sub-style', [
        { value: 'classic', label: 'Classic', desc: 'White with a dark outline' },
        { value: 'box', label: 'Boxed', desc: 'White on a dark band, easiest to read' },
        { value: 'bold', label: 'Bold', desc: 'Big yellow capitals, for Reels and TikTok' }], st.style, v => { st.style = v; restyle(); }),
      h('div', { class: 'two' },
        field('Size', select([['s', 'Small'], ['m', 'Medium'], ['l', 'Large']], st.size, v => { st.size = v; restyle(); })),
        field('Position', select([['bottom', 'Bottom'], ['middle', 'Middle'], ['top', 'Top']], st.pos, v => { st.pos = v; restyle(); }))),
      CDN ? null : checkbox('Also save the captions as an .srt file', st.srt, v => (st.srt = v)));
    const ready = () => ctx.setReady(cues.length > 0, 'Add captions first.');
    ready();

    ctx.action(async () => {
      vid.pause();
      const live = cues.filter(c => c.text.trim()).sort((a, b) => a.start - b.start);
      if (!live.length) throw new Error('There are no captions to add.');
      const key = containerFor(vf), M = m.M;
      const codec = await M.getFirstEncodableVideoCodec(OUT[key].video, { width: W, height: H });
      if (!codec) throw new Error(`This browser can't create ${OUT[key].label} video.`);
      let c = null, g = null;
      const blob = await run(m, key, {
        video: {
          codec, forceTranscode: true, quality: new M.Quality('high'), processedWidth: W, processedHeight: H,
          process: sample => {
            if (!c) { c = new OffscreenCanvas(W, H); g = c.getContext('2d'); }
            sample.draw(g, 0, 0, W, H);
            const cue = cueAt(live, sample.timestamp + 0.001);
            if (cue) drawCaption(g, cue.text, W, H, st);
            return new M.VideoSample(c, { timestamp: sample.timestamp, duration: sample.duration });
          },
        },
        audio: await audioOpts(m, key),
        progress: p => ctx.progress(`Adding subtitles… ${Math.round(p * 100)}%`, p), alive: ctx.alive,
      });
      const files = [{ name: `${baseName(vf.name)}-subtitled.${OUT[key].ext}`, blob }];
      if (st.srt && !CDN) files.push({ name: baseName(vf.name) + '.srt', blob: new Blob([toSrt(live)], { type: 'application/x-subrip' }) });
      return { files, zipName: baseName(vf.name) + '-subtitled' };
    }, 'Add subtitles');
  },
};

export const tools = [transcribeTool, subtitleTool];
