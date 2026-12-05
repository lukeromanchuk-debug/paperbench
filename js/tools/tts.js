// Text to speech: Supertonic 3 (31 languages, 10 voices) running in workers on this device.
// Text is split into sentence groups; each group is spoken separately and joined with short pauses.
import { h, ext, lib, CDN, fmtSize, loadScript, openRender, toast } from '../core.js';
import { field, select, svg, checkbox } from '../ui.js';
import { OUT, SR, encodeBuffer } from './media.js';
import { cuesFrom, toSrt } from './captions.js';

const MAX_CHARS = 30000; // about 40 minutes of speech; longer texts need too much memory in one go
const VOICES = [
  ['F1', 'Woman 1 · clear and lively'], ['F2', 'Woman 2 · bright and expressive'], ['F3', 'Woman 3 · warm and unhurried'],
  ['F4', 'Woman 4 · light and brisk'], ['F5', 'Woman 5 · low and even'],
  ['M1', 'Man 1 · lively'], ['M2', 'Man 2 · deep and steady'], ['M3', 'Man 3 · quick'], ['M4', 'Man 4 · relaxed'], ['M5', 'Man 5 · deep and calm'],
];
const LANGS = ['en', 'ar', 'bg', 'hr', 'cs', 'da', 'nl', 'et', 'fi', 'fr', 'de', 'el', 'hi', 'hu', 'id', 'it', 'ja', 'ko', 'lv', 'lt', 'pl', 'pt', 'ro', 'ru', 'sk', 'sl', 'es', 'sv', 'tr', 'uk', 'vi'];
let names = null;
const langName = c => { try { return (names ||= new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' })).of(c) || c; } catch { return c; } };

/* ---------------- guessing the language ---------------- */
const WORDS = {
  en: 'the and of to is in that it you was for are with this have not be on at by',
  de: 'der die und das ist nicht ich sie mit sich auf ein eine zu den von dem des auch',
  fr: 'le la les et est des une un que pas dans pour qui sur avec ce il je vous nous du au aux à ou mais',
  es: 'el la los las que de y en es un una por con para no se del lo como',
  it: 'il di che la e un una per non è sono gli della con del le si ho',
  pt: 'o a os as que de e do da em um uma para não com é se no na',
  nl: 'de het een en van is dat niet ik je met op te zijn voor er',
  pl: 'i w nie na się z że to jest do jak co o ale tak od',
  cs: 'a je se na v že to s z do jsem jak ale by pro tak',
  sk: 'a je sa na v že to s z do som ako ale by pre tak',
  sv: 'och att det är som en på för med den inte jag av till har',
  da: 'og at det er som en på for med den ikke jeg af til har',
  fi: 'ja on ei se että hän oli mutta kun tai ovat kuin',
  et: 'ja on ei et see ta oli aga kui või nad kes',
  hu: 'a az és hogy nem egy is van meg de ez csak',
  ro: 'și de la în nu că este o pe cu un care se',
  tr: 've bir bu da de için ile ne çok ama gibi daha',
  id: 'dan yang di ini itu dengan untuk tidak dari ke ada saya',
  hr: 'i je u na da se su za ne od kao ali sam',
  sl: 'in je v na da se so za ne od kot ali sem',
  lt: 'ir yra kad ne su į tai iš bet kaip jis',
  lv: 'un ir ka ne ar uz tas no bet kā viņš',
};
const WSETS = Object.fromEntries(Object.entries(WORDS).map(([k, v]) => [k, new Set(v.split(' '))]));
export function guessLang(text) {
  const t = text.slice(0, 3000);
  const count = re => (t.match(re) || []).length;
  const letters = Math.max(1, count(/\p{L}/gu));
  if (count(/[぀-ヿ]/g) > 2 || count(/[一-鿿]/g) / letters > 0.3) return 'ja';
  if (count(/[가-힯ᄀ-ᇿ]/g) / letters > 0.2) return 'ko';
  if (count(/[؀-ۿ]/g) / letters > 0.2) return 'ar';
  if (count(/[ऀ-ॿ]/g) / letters > 0.2) return 'hi';
  if (count(/[Ͱ-Ͽ]/g) / letters > 0.2) return 'el';
  if (count(/[Ѐ-ӿ]/g) / letters > 0.2) return count(/[іїєґ]/gi) ? 'uk' : count(/[ыэё]/gi) || !count(/ъ/g) ? 'ru' : 'bg';
  if (count(/[ơưđăạảấầẩẫậắằẳẵặẹẻẽếềểễệỉịọỏốồổỗộớờởỡợụủứừửữựỳỵỷỹ]/gi) > 2) return 'vi';
  const words = t.toLowerCase().match(/\p{L}+/gu) || [];
  let best = 'en', top = 0;
  for (const [k, set] of Object.entries(WSETS)) {
    let n = 0;
    for (const w of words) if (set.has(w)) n++;
    // letters that only some languages use settle close calls
    if (k === 'de' && /[äöüß]/i.test(t)) n += 2; if (k === 'pl' && /[ąęłńśźż]/i.test(t)) n += 3;
    if (k === 'cs' && /[ěřů]/i.test(t)) n += 3; if (k === 'sk' && /[ľĺŕô]/i.test(t)) n += 3;
    if (k === 'ro' && /[șțşţă]/i.test(t)) n += 3; if (k === 'tr' && /[ğışİ]/.test(t)) n += 3;
    if (k === 'hu' && /[őű]/i.test(t)) n += 3; if ((k === 'lt' || k === 'lv') && /[ąčęėįšųūž]|[āēīūņļķģ]/i.test(t)) n += 2;
    if (k === 'es' && /[ñ¿¡]/i.test(t)) n += 3; if (k === 'pt' && /[ãõ]/i.test(t)) n += 3;
    if (k === 'fr' && /[èêëçœ]|\b(?:l|d|qu|j|n|c)'\p{L}/iu.test(t)) n += 2;
    if ((k === 'da' || k === 'sv' || k === 'fi' || k === 'et') && /[åøæ]|[äö]/i.test(t)) n += 1;
    if (n > top) { top = n; best = k; }
  }
  return top ? best : 'en';
}

/* ---------------- text clean-up and splitting (after Supertone's reference code) ---------------- */
const MONEY = { '$': ['dollar', 'dollars', 'cent', 'cents'], '£': ['pound', 'pounds', 'penny', 'pence'], '€': ['euro', 'euros', 'cent', 'cents'] };
/** A few spellings the model reads badly in English: amounts of money, %, &. */
function english(text) {
  return text
    .replace(/([$£€])\s?(\d[\d,]*)(?:\.(\d+))?(\s?(?:million|billion|thousand|mn|bn|[mkb])\b)?/gi, (m, c, a, d, big) => {
      const [one, many, sub1, subs] = MONEY[c], whole = a.replace(/,/g, '');
      if (big) return `${a}${d ? '.' + d : ''} ${({ m: 'million', mn: 'million', b: 'billion', bn: 'billion', k: 'thousand' }[big.trim().toLowerCase()] || big.trim().toLowerCase())} ${many}`;
      if (d && d.length !== 2) return `${a}.${d} ${many}`;
      const cents = d && +d ? ` and ${+d} ${+d === 1 ? sub1 : subs}` : '';
      return `${a} ${whole === '1' ? one : many}${cents}`;
    })
    .replace(/(\d)\s?%/g, '$1 percent').replace(/\s&\s/g, ' and ');
}
function clean(text, lang = 'en') {
  if (lang === 'en') text = english(text);
  text = text.normalize('NFKD')
    .replace(/[\u{1F600}-\u{1F64F}\u{1F300}-\u{1F5FF}\u{1F680}-\u{1F6FF}\u{1F700}-\u{1F77F}\u{1F780}-\u{1F7FF}\u{1F800}-\u{1F8FF}\u{1F900}-\u{1F9FF}\u{1FA00}-\u{1FA6F}\u{1FA70}-\u{1FAFF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}]+/gu, '')
    .replace(/[–‑—]/g, '-').replace(/_/g, ' ').replace(/[“”]/g, '"').replace(/[‘’´`]/g, "'")
    .replace(/[[\]|/#→←]/g, ' ').replace(/[♥☆♡©\\]/g, '')
    .replaceAll('@', ' at ').replaceAll('e.g.,', 'for example, ').replaceAll('i.e.,', 'that is, ')
    .replace(/ ([,.!?;:'])/g, '$1').replace(/""+/g, '"').replace(/''+/g, "'")
    .replace(/\s+/g, ' ').trim();
  if (text && !/[.!?;:,'")\]}…。」』】〉》›»]$/.test(text)) text += '.';
  return text;
}
const ABBR = /(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|Ave|Blvd|Inc|Ltd|Co|Corp|vs|etc|e\.g|i\.e|No|Fig|approx)\.$/i;
/** Paragraphs → groups of whole sentences up to maxLen characters. Long sentences are cut at commas, then spaces. */
export function chunkText(text, maxLen = 300) {
  const out = [];
  for (const para of text.replace(/\r/g, '').split(/\n\s*\n+|\n(?=\s*[-•*]\s)/)) {
    const p = para.replace(/\s+/g, ' ').trim();
    if (!p) continue;
    const sentences = [];
    let cur = '';
    for (const piece of p.split(/(?<=[.!?。！？…]["')\]»]?)\s+/)) {
      cur = cur ? cur + ' ' + piece : piece;
      if (!ABBR.test(cur) && !/\b\p{Lu}\.$/u.test(cur)) { sentences.push(cur); cur = ''; }
    }
    if (cur) sentences.push(cur);
    const pieces = sentences.flatMap(s => split(s, maxLen));
    let group = '';
    for (const s of pieces) {
      if (group && group.length + 1 + s.length > maxLen) { out.push({ text: group, para: false }); group = s; }
      else group = group ? group + ' ' + s : s;
    }
    if (group) out.push({ text: group, para: false });
    out[out.length - 1].para = true; // a longer pause after each paragraph
  }
  return out;
}
function split(s, maxLen) {
  if (s.length <= maxLen) return [s];
  const parts = [];
  while (s.length > maxLen) {
    let cut = Math.max(s.lastIndexOf(', ', maxLen), s.lastIndexOf('; ', maxLen), s.lastIndexOf(': ', maxLen));
    if (cut < maxLen * 0.4) cut = s.lastIndexOf(' ', maxLen);
    if (cut < maxLen * 0.3) cut = maxLen - 1;
    parts.push(s.slice(0, cut + 1).trim()); s = s.slice(cut + 1).trim();
  }
  if (s) parts.push(s);
  return parts;
}

/* ---------------- workers ---------------- */
const MODEL = new URL('../../vendor/models/supertonic-3/onnx/', import.meta.url).href;
const FILES = {
  'duration_predictor.onnx': 262215, 'duration_predictor.onnx_data': 1732864, 'text_encoder.onnx': 452296, 'text_encoder.onnx_data': 11356160,
  'vector_estimator.onnx': 579623, 'vector_estimator.onnx_data': 43962176, 'vector_estimator.onnx_data_1': 21180416,
  'vocoder.onnx': 79494, 'vocoder.onnx_data': 42278912, 'vocoder.onnx_data_1': 8570880,
};
const TOTAL = Object.values(FILES).reduce((a, b) => a + b, 0);
/** How many workers to run at once. Each holds its own copy of the model (about 400 MB of memory). */
function poolSize() {
  const cores = navigator.hardwareConcurrency || 2, mem = navigator.deviceMemory;
  const phone = navigator.userAgentData?.mobile || /Android|iPhone|iPad|Mobile/i.test(navigator.userAgent);
  if (phone || cores < 4 || (mem && mem < 8)) return 1;
  return cores >= 8 ? 3 : 2;
}
let pool = [], files = null, idle = 0, nextId = 1, lastText = '', lastOpts = null;
function newWorker() {
  const w = new Worker(new URL('../tts-worker.js', import.meta.url), { type: 'module' });
  w.jobs = new Map();
  w.onmessage = ({ data }) => { const j = w.jobs.get(data.id); if (!j) return; w.jobs.delete(data.id); data.type === 'error' ? j.reject(new Error(data.error)) : j.resolve(data); };
  w.onerror = e => dispose(new Error('The voice model stopped working' + (e.message ? ': ' + e.message : '. Your device may be short of memory; close other tabs and try again.')));
  w.ask = (msg, transfer) => new Promise((resolve, reject) => { const id = nextId++; w.jobs.set(id, { resolve, reject }); w.postMessage({ ...msg, id }, transfer || []); });
  return w;
}
function dispose(err) {
  for (const w of pool) { w.terminate(); for (const j of w.jobs.values()) j.reject(err || new Error('Cancelled')); w.jobs.clear(); }
  pool = []; files = null;
}
const touch = () => { clearTimeout(idle); idle = setTimeout(dispose, 4 * 60000); }; // free the memory a few minutes after the last use
async function download(progress) {
  if (files) return files;
  let got = 0;
  const parts = await Promise.all(Object.keys(FILES).map(async n => {
    const res = await fetch(MODEL + n).catch(() => null);
    if (!res?.ok) throw new Error('The voice model could not be loaded. If you host this site yourself, upload the vendor/models folder too.');
    const reader = res.body.getReader(), chunks = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      progress(`Loading the voice model… ${fmtSize(got)} of ${fmtSize(TOTAL)}`, Math.min(1, got / TOTAL));
    }
    return [n, await new Blob(chunks).arrayBuffer()];
  }));
  return (files = Object.fromEntries(parts));
}
/** Makes sure `n` workers are ready. Each one gets its own copy of the downloaded model. */
async function workers(n, progress) {
  touch();
  if (pool.length >= n) return pool.slice(0, n);
  const f = await download(progress);
  progress('Preparing the voice model…', 1);
  const fresh = [];
  while (pool.length + fresh.length < n) fresh.push(newWorker());
  try {
    await Promise.all(fresh.map(w => { const copy = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.slice(0)])); return w.ask({ type: 'load', files: copy }, Object.values(copy)); }));
  } catch (e) { fresh.forEach(w => w.terminate()); throw /memory|allocat/i.test(e.message) ? new Error('Your device ran out of memory loading the voice model. Close other tabs and try again.') : e; }
  pool.push(...fresh);
  if (pool.length >= poolSize()) files = null; // every worker has its copy now
  return pool.slice(0, n);
}

/** Speaks a list of chunks with up to `n` workers. Returns mono Float32Array pieces in order. */
async function synth(chunks, o, { progress, alive, n = 1 }) {
  const ws = await workers(Math.max(1, Math.min(n, chunks.length)), (t, f) => progress(t, f * 0.1));
  const out = new Array(chunks.length);
  let next = 0, done = 0, sr = 44100, failed = false;
  const t0 = performance.now();
  progress(`Speaking part 1 of ${chunks.length}…`, 0.1);
  await Promise.all(ws.map(async w => {
    while (next < chunks.length && !failed) {
      if (alive && !alive()) { failed = true; throw new Error('Cancelled'); }
      const i = next++;
      const text = `<${o.lang}>${clean(chunks[i].text, o.lang)}</${o.lang}>`;
      const r = await w.ask({ type: 'speak', text, voice: o.voice, steps: o.steps, speed: o.speed }).catch(e => { failed = true; throw e; });
      out[i] = r.wav; sr = r.sr; done++;
      touch();
      const left = (performance.now() - t0) / done * (chunks.length - done) / 1000;
      progress(`Speaking part ${Math.min(done + 1, chunks.length)} of ${chunks.length}…${done > 1 && left > 20 ? ` About ${left > 90 ? Math.round(left / 60) + ' minutes' : Math.round(left / 5) * 5 + ' seconds'} left.` : ''}`, 0.1 + 0.85 * done / chunks.length);
    }
  }));
  return { parts: out, sr };
}

/** Joins the spoken pieces with pauses, fades each edge, and converts to 48 kHz for the encoders.
    Pieces are released as they are copied, to keep memory down on long texts. */
async function assemble(parts, chunks, sr, pause) {
  const gap = i => i < parts.length - 1 ? Math.round(sr * (chunks[i].para ? pause * 2.2 : pause)) : 0;
  const fade = Math.round(sr * 0.006), lead = Math.round(sr * 0.15);
  const len = parts.reduce((s, p, i) => s + p.length + gap(i), lead * 2);
  const buf = new AudioBuffer({ length: len, numberOfChannels: 1, sampleRate: sr });
  const times = [];
  let at = lead;
  parts.forEach((seg, i) => {
    for (let k = 0; k < fade && k < seg.length / 2; k++) { const g = k / fade; seg[k] *= g; seg[seg.length - 1 - k] *= g; }
    buf.copyToChannel(seg, 0, at);
    times.push({ start: at / sr, end: (at + seg.length) / sr, text: chunks[i].text.replace(/<[^>]*>/g, ' ') });
    at += seg.length + gap(i);
    parts[i] = null;
  });
  const off = new OfflineAudioContext(1, Math.ceil(len * SR / sr), SR);
  const src = off.createBufferSource(); src.buffer = buf; src.connect(off.destination); src.start();
  return { buffer: level(await off.startRendering()), times };
}

/** Sets speech to a comfortable listening level (about −19 dBFS while talking) with a soft limit on peaks. */
function level(buf) {
  const d = buf.getChannelData(0), win = Math.round(buf.sampleRate * 0.05), rms = [];
  for (let i = 0; i + win <= d.length; i += win) { let e = 0; for (let k = i; k < i + win; k++) e += d[k] * d[k]; rms.push(Math.sqrt(e / win)); }
  const loud = rms.filter(r => r > 0.01).sort((a, b) => a - b);
  if (!loud.length) return buf;
  const talk = loud[Math.floor(loud.length * 0.6)];
  const g = Math.min(8, 0.112 / talk); // −19 dBFS
  for (let i = 0; i < d.length; i++) { const v = d[i] * g, a = Math.abs(v); d[i] = a <= 0.8 ? v : Math.sign(v) * (0.8 + 0.18 * Math.tanh((a - 0.8) / 0.18)); }
  return buf;
}

/* ---------------- reading text from files ---------------- */
async function readText(file) {
  const e = ext(file.name);
  if (e === 'docx') {
    const mammoth = await loadScript('mammoth.browser.min.js', 'mammoth');
    return (await mammoth.extractRawText({ arrayBuffer: await file.arrayBuffer() })).value;
  }
  if (e === 'pdf') {
    const pdf = await openRender(file);
    if (!pdf) return null;
    let s = '';
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const tc = await page.getTextContent();
      let lastY = null;
      for (const it of tc.items) {
        if (lastY != null && Math.abs(it.transform[5] - lastY) > (it.height || 10) * 1.8) s += '\n\n';
        else if (lastY != null && it.str && !s.endsWith(' ') && !s.endsWith('\n')) s += ' ';
        s += it.str; if (it.hasEOL) s += ' ';
        lastY = it.transform[5];
      }
      s += '\n\n';
      page.cleanup();
    }
    return s.replace(/-\s+(?=\p{Ll})/gu, '').replace(/[ \t]+/g, ' ');
  }
  return new TextDecoder().decode(await file.arrayBuffer()).replace(/^﻿/, '');
}

/* ---------------- saving ---------------- */
async function audioCodec(M, key) {
  for (const c of OUT[key].audio) {
    const opts = { numberOfChannels: 1, sampleRate: SR, ...(OUT[key].lossless ? {} : { bitrate: 128000 }) };
    if (c === 'mp3' && !(await M.canEncodeAudio('mp3', opts))) { try { await lib('mp3'); } catch { continue; } }
    if (await M.canEncodeAudio(c, opts)) return c;
  }
  return null;
}
async function soundFormats() {
  const M = await lib('mediabunny'), keys = [];
  for (const k of ['mp3', 'm4a', 'weba', 'ogg', 'wav', 'flac']) if (!(OUT[k].local && CDN) && await audioCodec(M, k)) keys.push(k);
  return keys;
}
const slug = s => s.toLowerCase().replace(/<[^>]*>/g, ' ').normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').split('-').slice(0, 6).join('-').slice(0, 40).replace(/-+$/, '') || 'speech';
const fmtDur = s => s < 60 ? `${Math.max(1, Math.round(s))} seconds` : s < 3600 ? `${Math.round(s / 60)} minute${Math.round(s / 60) === 1 ? '' : 's'}` : `${(s / 3600).toFixed(1)} hours`;

/* ---------------- the tool ---------------- */
const textToSpeech = {
  id: 'text-to-speech', cat: 'audio', name: 'Text to speech', blurb: 'Turn text into natural speech in 31 languages, and save it as MP3.',
  keywords: 'tts read aloud voice over narration speak audiobook voiceover text-to-speech mp3 pdf docx',
  iconSvg: '<path d="M4 6h10M4 10h7M4 14h5"/><path d="M15 13.5v3a1 1 0 0 0 1 1h1.5l3 2.5v-10l-3 2.5H16a1 1 0 0 0-1 1z"/>',
  noFiles: true, localOnly: true, wideMain: true, action: 'Create audio', again: 'Make more speech',
  async setup(ctx) {
    const o = { lang: 'auto', voice: 'F1', speed: 1, steps: 5, pause: 0.35, fmt: 'mp3', kbps: 128, srt: false, ...lastOpts };
    const ta = h('textarea', { class: 'input tts-text', rows: 12, placeholder: 'Type or paste the text you want to hear. Add <laugh>, <sigh> or <breath> for a touch of expression.', spellcheck: 'true', maxlength: MAX_CHARS });
    const count = h('span', { class: 'muted' });
    const detected = h('small', { class: 'muted' });
    const fileIn = h('input', { type: 'file', accept: '.txt,.md,.docx,.pdf,.srt,.vtt,text/plain', class: 'sr-only' });
    const openBtn = h('label', { class: 'btn ghost' }, fileIn, svg('upload', 18), 'Open a file');
    const previewBtn = h('button', { type: 'button', class: 'btn ghost' });
    const pstat = h('span', { class: 'muted tts-pstat', role: 'status' });
    let ac = null, src = null, previewing = false;
    const lang = () => o.lang === 'auto' ? guessLang(ta.value) : o.lang;
    const words = () => {
      const t = ta.value, cjk = (t.match(/[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/g) || []).length;
      const n = cjk > t.length / 3 ? t.replace(/\s/g, '').length : (t.match(/\S+/g) || []).length;
      return `${n.toLocaleString()} ${cjk > t.length / 3 ? 'character' : 'word'}${n === 1 ? '' : 's'}`;
    };
    const estimate = () => { // about 14.5 characters a second (6 for Japanese, Chinese and Korean), pauses included
      const t = ta.value.replace(/\s+/g, ' '), cjk = (t.match(/[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/g) || []).length;
      return ((t.length - cjk) / 14.5 + cjk / 5.5) / o.speed;
    };
    const update = () => {
      const n = ta.value.trim().length;
      count.textContent = n ? `${words()} · about ${fmtDur(estimate())} of speech${n > MAX_CHARS * 0.9 ? ` · limit ${MAX_CHARS.toLocaleString()} characters` : ''}` : 'Up to about 40 minutes of speech at a time.';
      const han = (ta.value.match(/[\u4e00-\u9fff]/g) || []).length, kana = /[\u3040-\u30ff]/.test(ta.value);
      detected.textContent = han > 10 && !kana && lang() === 'ja' ? 'Chinese is not one of the 31 languages. It will be read with Japanese pronunciation.'
        : o.lang === 'auto' && n > 10 ? `Reading it as ${langName(lang())}.` : '';
      ctx.setReady(n > 0, 'Type or paste some text.');
      previewBtn.disabled = !n;
    };
    const stopAudio = () => { try { src?.stop(); } catch {} src = null; };
    const setPreview = (label, playing) => previewBtn.replaceChildren(playing ? '■ Stop' : '▶ ' + label);
    setPreview('Listen to a sample');
    previewBtn.addEventListener('click', async () => {
      if (src) { stopAudio(); return; }
      if (previewing) return;
      const text = ta.value.trim();
      if (!text) return;
      const first = chunkText(text, lang() === 'ko' || lang() === 'ja' ? 120 : 200)[0];
      previewing = true; previewBtn.disabled = true;
      try {
        ac ||= new AudioContext(); ac.resume();
        const { parts, sr } = await synth([first], { ...o, lang: lang(), speed: 1.05 * o.speed }, {
          progress: t => (pstat.textContent = t.startsWith('Speaking') ? 'Speaking…' : t), alive: ctx.alive });
        if (!ctx.alive()) return;
        const buf = new AudioBuffer({ length: parts[0].length, numberOfChannels: 1, sampleRate: sr });
        const d = parts[0].slice(); let peak = 0; for (const v of d) peak = Math.max(peak, Math.abs(v));
        if (peak) for (let i = 0; i < d.length; i++) d[i] *= 0.89 / peak;
        buf.copyToChannel(d, 0);
        src = ac.createBufferSource(); src.buffer = buf; src.connect(ac.destination);
        src.onended = () => { src = null; setPreview('Listen to a sample'); };
        src.start();
        const watch = setInterval(() => { if (!ctx.alive() || !src) { clearInterval(watch); stopAudio(); } }, 300);
        pstat.textContent = '';
        setPreview('', true);
      } catch (e) {
        if (ctx.alive()) { pstat.textContent = ''; toast(e.message || 'The sample could not be made.', 'err'); }
      } finally { previewing = false; previewBtn.disabled = !ta.value.trim(); }
    });
    fileIn.addEventListener('change', async () => {
      const f = fileIn.files[0]; fileIn.value = '';
      if (!f) return;
      try {
        let t = await readText(f);
        if (t == null) return;
        if (/\.(srt|vtt)$/i.test(f.name)) t = t.replace(/^WEBVTT.*$/m, '').replace(/^\d+\s*$/gm, '').replace(/^.*-->.*$/gm, '').replace(/<[^>]+>/g, '');
        t = t.replace(/\n{3,}/g, '\n\n').trim();
        if (!t) return toast('No text was found in that file.', 'err');
        if (t.length > MAX_CHARS) { t = t.slice(0, MAX_CHARS); toast(`Only the first ${MAX_CHARS.toLocaleString()} characters were kept.`); }
        ta.value = t; update();
      } catch (e) { console.error(e); toast('That file could not be read.', 'err'); }
    });
    ta.value = lastText; // "Make more speech" comes back with the same text and settings
    ta.addEventListener('input', update);
    ctx.main.append(h('div', { class: 'panel tts-panel' },
      h('div', { class: 'row spread' }, h('h3', {}, 'Your text'), openBtn),
      ta,
      h('div', { class: 'row spread tts-foot' }, count, h('span', { class: 'row' }, pstat, previewBtn)),
      h('p', { class: 'muted tts-note' }, 'Speech is made on this device, so your text never leaves it. The voice model (about 130 MB) downloads the first time.')));
    const langSel = select([['auto', 'Detect from the text'], ...LANGS.map(c => [c, langName(c)]).sort((a, b) => a[0] === 'en' ? -1 : b[0] === 'en' ? 1 : a[1].localeCompare(b[1]))], o.lang, v => { o.lang = v; update(); });
    const fmtSpeed = v => `${v.toFixed(2).replace(/0$/, '').replace(/\.0$/, '')}×`;
    const speedLabel = h('b', {}, fmtSpeed(o.speed));
    const speed = h('input', { type: 'range', min: 0.7, max: 1.5, step: 0.05, value: o.speed, 'aria-label': 'Speed', oninput: e => { o.speed = +e.target.value; speedLabel.textContent = fmtSpeed(o.speed); update(); } });
    ctx.side.append(
      h('div', { class: 'field' }, h('span', { class: 'field-label' }, 'Language'), langSel, detected),
      field('Voice', select(VOICES, o.voice, v => (o.voice = v))),
      field(h('span', {}, 'Speed ', speedLabel), speed),
      field('Pauses between sentences', select([['0.2', 'Short'], ['0.35', 'Normal'], ['0.6', 'Long']], String(o.pause), v => (o.pause = +v))),
      field('Quality', select([['5', 'Standard'], ['8', 'Best (slower)']], String(o.steps), v => (o.steps = +v))));
    const keys = await soundFormats();
    if (!keys.includes(o.fmt)) o.fmt = keys[0] || 'wav';
    const q = field('Sound quality', select([['64', '64 kbps (small)'], ['96', '96 kbps'], ['128', '128 kbps (recommended)'], ['192', '192 kbps']], String(o.kbps), v => (o.kbps = +v)));
    q.hidden = OUT[o.fmt].lossless;
    ctx.side.append(field('Save as', select(keys.map(k => [k, `${OUT[k].label} · ${OUT[k].desc}`]), o.fmt, v => { o.fmt = v; q.hidden = OUT[v].lossless; })), q,
      checkbox('Also save subtitles (.srt) that match the audio', o.srt, v => (o.srt = v)));
    update();
    ctx.action(async () => {
      stopAudio();
      const text = ta.value.trim();
      const L = lang();
      lastText = ta.value; lastOpts = { ...o };
      const chunks = chunkText(text, L === 'ko' || L === 'ja' ? 120 : 300);
      if (!chunks.length) throw new Error('Type or paste some text.');
      const progress = (t, f) => ctx.progress(t, f);
      const spoken = await synth(chunks, { ...o, lang: L, speed: 1.05 * o.speed }, { progress, alive: ctx.alive, n: chunks.length > 2 ? poolSize() : 1 })
        .catch(e => { if (ctx.alive()) throw e; return null; }); // "Start over" was pressed
      if (!spoken) return null;
      const { parts, sr } = spoken;
      progress('Putting it together…', 0.96);
      const { buffer, times } = await assemble(parts, chunks, sr, o.pause);
      const blob = await encodeBuffer(buffer, o.fmt, o.kbps, p => progress(`Saving… ${Math.round(p * 100)}%`, 0.96 + p * 0.04));
      const url = URL.createObjectURL(blob);
      setTimeout(() => URL.revokeObjectURL(url), 30 * 60000);
      const base = slug(text), out = [{ name: `${base}.${OUT[o.fmt].ext}`, blob }];
      if (o.srt) out.push({ name: `${base}.srt`, blob: new Blob([toSrt(cuesFrom(times))], { type: 'text/plain' }) });
      return {
        files: out, zipName: base,
        title: 'Your audio is ready',
        note: `${fmtDur(buffer.duration)} of speech · ${langName(L)} · ${VOICES.find(v => v[0] === o.voice)[1].split(' · ')[0]}`,
        preview: h('audio', { controls: true, src: url, class: 'tts-audio', preload: 'metadata' }),
      };
    });
  },
};

export const tools = [textToSpeech];
export const css = `
.tts-text { min-height: 280px; resize: vertical; line-height: 1.55 }
.tts-foot { margin: 10px 0 0 }
.tts-note { margin: 4px 0 0; font-size: 14px }
.tts-pstat { font-size: 14px }
.tts-audio { width: min(100%, 480px); margin: 4px auto 14px; display: block }
`;
