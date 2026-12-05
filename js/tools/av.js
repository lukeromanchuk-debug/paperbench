// More video & audio tools: join videos, change speed, even out loudness, add music or a voiceover.
// Built on Mediabunny + WebCodecs like media.js. Where possible the picture is copied untouched
// (no re-encoding), so these are quick and lossless for the video.
import { h, baseName, ext, lib, CDN, fmtSize, toast } from '../core.js';
import { fileList, field, choice, select, checkbox, dropzone, fmtTime } from '../ui.js';
import { probe, run, OUT, audioOpts, decodeAudio, containerFor, info, need, SR, VIDEO, AUDIO } from './media.js';

const even = n => Math.max(2, Math.round(n / 2) * 2);
const db = x => 20 * Math.log10(Math.max(1e-9, x));
const undb = d => Math.pow(10, d / 20);

/** Output format for an audio file: the same as the input where this browser can write it. */
function soundKey(file) {
  const k = { mp3: 'mp3', m4a: 'm4a', aac: 'm4a', mp4: 'm4a', wav: 'wav', flac: 'flac', ogg: 'ogg', oga: 'ogg', opus: 'ogg', webm: 'weba', weba: 'weba' }[ext(file.name)] || 'm4a';
  return OUT[k].local && CDN ? 'm4a' : k;
}
/** Audio options for re-encoding m's sound into `key`, falling back to MP3 for sound files when needed (e.g. no AAC encoder). */
async function soundOpts(m, key, kbps) {
  try { return { key, base: await audioOpts(m, key, { force: true, kbps }) }; }
  catch (e) { if (m.v || key === 'mp3') throw e; return { key: 'mp3', base: await audioOpts(m, 'mp3', { force: true, kbps }) }; }
}
/** First audio codec this browser can encode for a container. */
async function encodableAudio(M, key, channels = 2) {
  for (const c of OUT[key].audio) {
    const opts = { numberOfChannels: channels, sampleRate: SR, ...(OUT[key].lossless ? {} : { bitrate: 160e3 }) };
    if (c === 'mp3' && !(await M.canEncodeAudio('mp3', opts))) { try { await lib('mp3'); } catch { continue; } }
    if (await M.canEncodeAudio(c, opts)) return c;
  }
  return null;
}
const planesOf = s => Array.from({ length: s.numberOfChannels }, (_, c) => { const a = new Float32Array(s.numberOfFrames); s.copyTo(a, { planeIndex: c, format: 'f32-planar' }); return a; });
function sampleFrom(M, planes, timestamp) {
  const n = planes[0].length, data = new Float32Array(planes.length * n);
  planes.forEach((p, c) => data.set(p, c * n));
  return new M.AudioSample({ data, format: 'f32-planar', numberOfChannels: planes.length, sampleRate: SR, timestamp });
}
/** Streams processed sound out of a Mediabunny audio `process` callback, keeping timestamps continuous.
 *  fx.push(planes) → planes, fx.flush() → planes (called after the last input). */
async function audioPipe(M, m, fx, { scale = 1 } = {}) {
  let t0 = null, sent = 0, ended = false;
  const end = await m.a.computeDuration().catch(() => m.duration || 0);
  return s => {
    if (ended) return null;
    t0 ??= s.timestamp / scale;
    let out = fx.push(planesOf(s));
    if (s.timestamp + s.duration >= end - 0.002) { // the last chunk: let the effect finish its tail
      ended = true;
      const tail = fx.flush();
      out = out[0].length ? (tail[0].length ? out.map((p, c) => { const j = new Float32Array(p.length + tail[c].length); j.set(p); j.set(tail[c], p.length); return j; }) : out) : tail;
    }
    if (!out[0].length) return null;
    const res = sampleFrom(M, out, t0 + sent / SR);
    sent += out[0].length;
    return res;
  };
}

/* ======================= time stretching (WSOLA) ======================= */
/** Changes speed without changing pitch. Waveform-similarity overlap-add, tuned for speech and music at 48 kHz. */
export class Stretch {
  constructor(channels, speed, { N = 1920 } = {}) {
    this.ch = channels; this.speed = speed; this.N = N; this.Hs = N / 2; this.Ha = this.Hs * speed;
    this.D = Math.round(N * 0.25); // search ±5 ms
    this.win = new Float32Array(N).map((_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N));
    const pad = Math.round(this.Hs * speed); // so the first frame's fade-in falls before the real start
    this.buf = Array.from({ length: channels }, () => new Float32Array(1 << 16));
    this.base = -pad; this.len = pad; // absolute index of buf[0]; samples held
    this.acc = Array.from({ length: channels }, () => new Float32Array(N));
    this.pos = -pad; this.prev = null; this.skip = this.Hs;
    this.inTotal = 0; this.outTotal = 0; this.frames = 0;
  }
  _append(planes) {
    const n = planes[0].length;
    if (this.len + n > this.buf[0].length) {
      const keep = Math.max(0, Math.min((this.prev ?? this.pos) - this.D - 4, this.pos - this.D - 4) - this.base);
      const size = Math.max(this.buf[0].length, (this.len - keep + n) * 2);
      this.buf = this.buf.map(b => { const nb = new Float32Array(size); nb.set(b.subarray(keep, this.len)); return nb; });
      this.base += keep; this.len -= keep;
    }
    for (let c = 0; c < this.ch; c++) this.buf[c].set(planes[Math.min(c, planes.length - 1)], this.len);
    this.len += n;
  }
  _mono(i) { let s = 0; for (let c = 0; c < this.ch; c++) s += this.buf[c][i]; return s; }
  _best(nominal) {
    if (this.prev == null) return nominal;
    const ref = this.prev + this.Hs - this.base, L = this.Hs, D = this.D;
    const score = (st, step) => {
      let xy = 0, yy = 1e-9;
      for (let i = 0; i < L; i += step) { const y = this._mono(st + i); xy += this._mono(ref + i) * y; yy += y * y; }
      return xy / Math.sqrt(yy);
    };
    const n0 = nominal - this.base;
    let best = n0, bs = -Infinity;
    for (let d = -D; d <= D; d += 8) { const s = score(n0 + d, 8); if (s > bs) { bs = s; best = n0 + d; } }
    const c0 = best;
    for (let d = -7; d <= 7; d++) { if (Math.abs(c0 + d - n0) > D) continue; const s = score(c0 + d, 2); if (s > bs) { bs = s; best = c0 + d; } }
    return best + this.base;
  }
  _run(final) {
    const out = Array.from({ length: this.ch }, () => []);
    const { N, Hs, D } = this;
    while (true) {
      const nominal = Math.round(this.pos);
      if (nominal + D + N > this.base + this.len) break;
      if (final && this.frames * Hs - Hs >= Math.round(this.inTotal / this.speed)) break;
      const st = this._best(nominal);
      const s0 = st - this.base;
      for (let c = 0; c < this.ch; c++) {
        const a = this.acc[c], b = this.buf[c];
        for (let i = 0; i < N; i++) a[i] += b[s0 + i] * this.win[i];
        out[c].push(a.slice(0, Hs));
        a.copyWithin(0, Hs); a.fill(0, N - Hs);
      }
      this.prev = st; this.pos += this.Ha; this.frames++;
    }
    let planes = out.map(parts => { const j = new Float32Array(parts.length * Hs); parts.forEach((p, i) => j.set(p, i * Hs)); return j; });
    if (this.skip) { const k = Math.min(this.skip, planes[0].length); planes = planes.map(p => p.subarray(k)); this.skip -= k; }
    return planes;
  }
  push(planes) { this.inTotal += planes[0].length; this._append(planes); return this._trim(this._run(false)); }
  flush() {
    this._append(Array.from({ length: this.ch }, () => new Float32Array(this.N * 2 + this.D * 2 + Math.ceil(this.Ha) * 2)));
    return this._trim(this._run(true), true);
  }
  _trim(planes, last) {
    const want = Math.round(this.inTotal / this.speed);
    let n = planes[0].length;
    if (this.outTotal + n > want && last) n = Math.max(0, want - this.outTotal);
    this.outTotal += n;
    return n === planes[0].length ? planes : planes.map(p => p.slice(0, n));
  }
}
/** Changes speed and pitch together, like a tape played faster or slower. */
class Varispeed {
  constructor(channels, speed) { this.ch = channels; this.speed = speed; this.pos = 0; this.last = new Float32Array(channels); this.inBase = 0; }
  push(planes) {
    const n = planes[0].length, out = Array.from({ length: this.ch }, () => []);
    // positions are relative to the first sample of this chunk; index -1 is the previous chunk's last sample
    while (this.pos - this.inBase < n - 1) {
      const x = this.pos - this.inBase, i = Math.floor(x), f = x - i;
      for (let c = 0; c < this.ch; c++) {
        const p = planes[Math.min(c, planes.length - 1)], a = i < 0 ? this.last[c] : p[i], b = p[i + 1];
        out[c].push(a + (b - a) * f);
      }
      this.pos += this.speed;
    }
    for (let c = 0; c < this.ch; c++) this.last[c] = planes[Math.min(c, planes.length - 1)][n - 1];
    this.inBase += n;
    return out.map(a => Float32Array.from(a));
  }
  flush() { return Array.from({ length: this.ch }, () => new Float32Array(0)); }
}

/* ======================= Change speed ======================= */
const SPEEDS = [['0.25', '0.25× (very slow)'], ['0.5', '0.5× (half speed)'], ['0.75', '0.75×'], ['1.25', '1.25×'], ['1.5', '1.5×'], ['1.75', '1.75×'], ['2', '2× (double)'], ['3', '3×'], ['4', '4×']];
const speedTool = {
  id: 'speed', cat: 'video', name: 'Change speed', blurb: 'Speed up or slow down video and audio, keeping voices natural.',
  iconSvg: '<path d="M4.5 17a8.5 8.5 0 1 1 15 0"/><path d="M12 13l4.5-4.5"/><circle cx="12" cy="13" r="1.3" fill="currentColor"/><path d="M8 20h8"/>',
  keywords: 'speed up slow down fast forward slow motion timelapse playback rate 2x 1.5x audio podcast lecture voice memo',
  accept: VIDEO + ',' + AUDIO, pickLabel: 'Choose video or audio',
  note: 'Voices keep their normal pitch, so a lecture at 1.5× still sounds like the speaker. Works on videos and sound files.',
  async setup(ctx) {
    const f = ctx.files[0];
    const m = await probe(f);
    if (!m.v && !m.a) throw new Error('This file has no picture or sound.');
    const o = { speed: 1.5, pitch: true, mute: false };
    const est = h('p', { class: 'muted' });
    const upd = () => { est.textContent = `${fmtTime(m.duration, false)} becomes ${fmtTime(m.duration / o.speed, false)}.`; };
    const url = URL.createObjectURL(f);
    const el = h(m.v ? 'video' : 'audio', { src: url, controls: true, preload: 'metadata', playsinline: '', class: m.v ? 'vid' : 'done-audio' });
    el.preservesPitch = true;
    const setRate = () => { try { el.playbackRate = Math.min(4, o.speed); } catch { /* some browsers limit the range */ } };
    el.addEventListener('loadedmetadata', setRate);
    ctx.main.append(info(m), h('div', { class: 'panel' }, h('h3', {}, 'Preview at the new speed'), el, est));
    ctx.side.append(
      field('Speed', select(SPEEDS, String(o.speed), v => { o.speed = +v; setRate(); upd(); })),
      m.a ? checkbox('Keep voices at their normal pitch', o.pitch, v => { o.pitch = v; el.preservesPitch = v; }) : null,
      m.a && m.v ? checkbox('Remove the sound', o.mute, v => { o.mute = v; el.muted = v; }) : null);
    upd();
    ctx.setReady(true);
    ctx.action(async () => {
      el.pause();
      const M = m.M, s = o.speed;
      let key = m.v ? containerFor(f) : soundKey(f), audio;
      if (!m.a || o.mute) audio = { discard: true };
      else {
        const r = await soundOpts(m, key, m.v ? 160 : 192);
        key = r.key;
        const ch = r.base.numberOfChannels;
        const fx = o.pitch ? new Stretch(ch, s) : new Varispeed(ch, s);
        audio = { ...r.base, sampleRate: SR, process: await audioPipe(M, m, fx, { scale: s }) };
      }
      let video;
      if (m.v) {
        const quality = new M.Quality('high');
        const codec = await M.getFirstEncodableVideoCodec(OUT[key].video, { width: m.v.displayWidth, height: m.v.displayHeight, quality });
        if (!codec) throw new Error(`This browser can't create ${OUT[key].label} video.`);
        let lastKept = -Infinity;
        video = {
          codec, quality, forceTranscode: true,
          process: sample => {
            const t = sample.timestamp / s;
            if (s > 1 && t - lastKept < 1 / 60 - 1e-4) { sample.close(); return null; } // no more than 60 frames a second
            lastKept = t;
            sample.setTimestamp(t); sample.setDuration(sample.duration / s);
            return sample;
          },
        };
      }
      const blob = await run(m, key, { video: video || { discard: true }, audio, progress: p => ctx.progress(`Changing speed… ${Math.round(p * 100)}%`, p), alive: ctx.alive });
      const tag = String(s).replace('.', '_');
      const out = URL.createObjectURL(blob);
      return { files: [{ name: `${baseName(f.name)}-${tag}x.${OUT[key].ext}`, blob }], note: `${fmtTime(m.duration, false)} → ${fmtTime(m.duration / s, false)} · ${fmtSize(blob.size)}`,
        preview: h(m.v ? 'video' : 'audio', { src: out, controls: true, preload: 'metadata', class: m.v ? 'vid' : 'done-audio' }) };
    }, 'Change speed');
  },
};

/* ======================= Loudness ======================= */
/** RBJ biquad, direct form I, one per channel. */
function biquad(b0, b1, b2, a0, a1, a2) {
  const B0 = b0 / a0, B1 = b1 / a0, B2 = b2 / a0, A1 = a1 / a0, A2 = a2 / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  return x => { const y = B0 * x + B1 * x1 + B2 * x2 - A1 * y1 - A2 * y2; x2 = x1; x1 = x; y2 = y1; y1 = y; return y; };
}
/** ITU-R BS.1770 "K" weighting for any sample rate (same design as pyloudnorm). */
function kWeight(fs) {
  let w = 2 * Math.PI * 1681.9744509555319 / fs, A = Math.pow(10, 3.99984385397 / 40), al = Math.sin(w) / (2 * 0.7071752369554193), c = Math.cos(w), sA = Math.sqrt(A);
  const shelf = biquad(A * ((A + 1) + (A - 1) * c + 2 * sA * al), -2 * A * ((A - 1) + (A + 1) * c), A * ((A + 1) + (A - 1) * c - 2 * sA * al), (A + 1) - (A - 1) * c + 2 * sA * al, 2 * ((A - 1) - (A + 1) * c), (A + 1) - (A - 1) * c - 2 * sA * al);
  w = 2 * Math.PI * 38.13547087613982 / fs; al = Math.sin(w) / (2 * 0.5003270373253953); c = Math.cos(w);
  const hp = biquad((1 + c) / 2, -(1 + c), (1 + c) / 2, 1 + al, -2 * c, 1 - al);
  return x => hp(shelf(x));
}
/** Reads the whole soundtrack once: energy every 100 ms (K-weighted), the peak, and the first few seconds for previews. */
async function measure(m, { keep = 20, progress, alive } = {}) {
  const sink = new m.M.AudioBufferSink(m.a);
  let filters = null, fs = 0, step = 0, acc = 0, n = 0, peak = 0;
  const E = [], head = [];
  let kept = 0;
  for await (const { buffer } of sink.buffers()) {
    if (alive && !alive()) throw new Error('Cancelled');
    if (!filters) { fs = buffer.sampleRate; step = Math.round(fs / 10); filters = Array.from({ length: Math.min(2, buffer.numberOfChannels) }, () => kWeight(fs)); }
    const chs = filters.map((_, c) => buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1)));
    for (let i = 0; i < buffer.length; i++) {
      for (let c = 0; c < chs.length; c++) { const x = chs[c][i], y = filters[c](x); acc += y * y; const a = x < 0 ? -x : x; if (a > peak) peak = a; }
      if (++n === step) { E.push(acc / step); acc = 0; n = 0; }
    }
    if (kept < keep * fs) { head.push(buffer); kept += buffer.length; }
    progress?.(Math.min(1, E.length / 10 / (m.duration || 1)));
  }
  if (n > step / 4) E.push(acc / n);
  return { E, peak, fs, head, channels: filters?.length || 1 };
}
const num = v => (v < 0 ? '−' : '') + Math.abs(v).toFixed(1);
const lufs = ms => -0.691 + 10 * Math.log10(Math.max(1e-12, ms));
/** Integrated loudness (gated), from 100 ms energies. */
function integrated(E) {
  const blocks = [];
  for (let i = 0; i + 4 <= E.length; i++) blocks.push((E[i] + E[i + 1] + E[i + 2] + E[i + 3]) / 4);
  if (!blocks.length && E.length) blocks.push(E.reduce((a, b) => a + b, 0) / E.length);
  const abs = blocks.filter(z => lufs(z) > -70);
  if (!abs.length) return -Infinity;
  const rel = lufs(abs.reduce((a, b) => a + b, 0) / abs.length) - 10;
  const g = abs.filter(z => lufs(z) > rel);
  return lufs(g.reduce((a, b) => a + b, 0) / g.length);
}
/** Gain (dB) every 100 ms. With levelling, quiet passages are lifted and loud ones lowered towards the overall level. */
function gainCurve(E, I, target, level) {
  const G = target - I;
  const n = E.length, curve = new Float32Array(n).fill(G);
  if (!level || n < 10) return curve;
  // loudness over ~3 s around each point
  const st = new Float32Array(n), pre = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) pre[i + 1] = pre[i] + E[i];
  for (let i = 0; i < n; i++) { const a = Math.max(0, i - 15), b = Math.min(n, i + 15); st[i] = lufs((pre[b] - pre[a]) / (b - a)); }
  const known = [];
  for (let i = 0; i < n; i++) if (st[i] > I - 20 && st[i] > -60) known.push(i); // ignore pauses and background noise
  if (!known.length) return curve;
  const want = i => G + Math.max(-9, Math.min(12, I - st[i]));
  let k = 0;
  for (let i = 0; i < n; i++) {
    while (k < known.length - 1 && known[k + 1] <= i) k++;
    const a = known[k], b = known[Math.min(k + 1, known.length - 1)];
    curve[i] = i <= a || a === b ? want(a) : i >= b ? want(b) : want(a) + (want(b) - want(a)) * (i - a) / (b - a);
  }
  // smooth both ways (about one second) so changes are gentle
  for (let pass = 0; pass < 2; pass++) {
    let v = curve[0];
    for (let i = 0; i < n; i++) { v += (curve[i] - v) * 0.12; curve[i] = v; }
    v = curve[n - 1];
    for (let i = n - 1; i >= 0; i--) { v += (curve[i] - v) * 0.12; curve[i] = v; }
  }
  // lifting the quiet parts raises the overall loudness too: shift the whole curve so the result lands on target
  const after = integrated(Array.from(E, (e, i) => e * undb(curve[i]) ** 2));
  if (isFinite(after)) { const fix = target - after; for (let i = 0; i < n; i++) curve[i] += fix; }
  return curve;
}
/** Look-ahead peak limiter (5 ms) with smooth attack and release; keeps peaks under the ceiling without clicks. */
class Limiter {
  constructor(channels, ceiling = undb(-1)) {
    this.ch = channels; this.ceil = ceiling; this.L = 240; this.rel = 1 - Math.exp(-1 / (0.15 * SR));
    this.q = []; this.qi = 0; // monotonic deque of [index, gain]
    this.dl = Array.from({ length: channels }, () => new Float32Array(this.L * 2));
    this.box = new Float32Array(this.L).fill(1); this.boxSum = this.L; this.bi = 0;
    this.i = 0; this.r = 1; this.skip = this.L - 1;
  }
  push(planes, gainAt) {
    const n = planes[0].length, L = this.L, out = Array.from({ length: this.ch }, () => new Float32Array(n));
    let w = 0;
    for (let k = 0; k < n; k++) {
      const g0 = gainAt ? gainAt(k) : 1;
      let pk = 0;
      for (let c = 0; c < this.ch; c++) { const x = planes[Math.min(c, planes.length - 1)][k] * g0; this.dl[c][this.i % (L * 2)] = x; const a = x < 0 ? -x : x; if (a > pk) pk = a; }
      const req = pk > this.ceil ? this.ceil / pk : 1;
      const q = this.q;
      while (q.length > this.qi && q[q.length - 1][1] >= req) q.pop();
      q.push([this.i, req]);
      while (q[this.qi][0] <= this.i - L) this.qi++;
      if (this.qi > 512) { q.splice(0, this.qi); this.qi = 0; }
      const mn = q[this.qi][1]; // smallest gain needed over the next L samples
      this.r = Math.min(mn, this.r + (1 - this.r) * this.rel);
      this.boxSum += this.r - this.box[this.bi]; this.box[this.bi] = this.r; this.bi = (this.bi + 1) % L;
      const g = Math.min(1, this.boxSum / L);
      const j = this.i - (L - 1); // the sample leaving the delay line
      this.i++;
      if (this.skip > 0) { this.skip--; continue; }
      for (let c = 0; c < this.ch; c++) out[c][w] = this.dl[c][((j % (L * 2)) + L * 2) % (L * 2)] * g;
      w++;
    }
    return out.map(p => p.subarray(0, w));
  }
  flush() { return this.push(Array.from({ length: this.ch }, () => new Float32Array(this.L - 1)), () => 1); }
}
/** Applies a 100 ms gain curve plus the limiter to a stream of 48 kHz planes, starting at time t0 (seconds). */
function leveller(channels, curve) {
  const lim = new Limiter(channels);
  let t = 0;
  const gainAt = i => {
    const x = (t + i) / SR * 10, a = Math.min(curve.length - 1, Math.floor(x)), b = Math.min(curve.length - 1, a + 1), f = x - Math.floor(x);
    return undb(curve[a] + (curve[b] - curve[a]) * Math.min(1, f));
  };
  return {
    push(planes) { const out = lim.push(planes, gainAt); t += planes[0].length; return out; },
    flush() { return lim.flush(); },
  };
}
const TARGETS = [['-14', 'Loud: music, YouTube, streaming (−14 LUFS)'], ['-16', 'Podcasts and voice (−16 LUFS)'], ['-19', 'Audiobooks, gentle (−19 LUFS)'], ['-23', 'TV and radio broadcast (−23 LUFS)']];

const loudness = {
  id: 'loudness', cat: 'audio', name: 'Make louder & even out', blurb: 'Fix quiet recordings and uneven volume to a standard loudness.',
  iconSvg: '<path d="M4 9v6h3l5 4V5L7 9z"/><path d="M16 9.5a3.5 3.5 0 0 1 0 5M18.5 7a7 7 0 0 1 0 10"/>',
  keywords: 'louder volume boost normalize normalise loudness lufs level even out quiet podcast compressor agc amplify gain',
  accept: AUDIO + ',' + VIDEO, pickLabel: 'Choose audio or video',
  note: 'Measures loudness the way streaming services do (LUFS), then sets it to the level you choose. The picture in a video is kept exactly as it is.',
  async setup(ctx) {
    const f = ctx.files[0];
    const m = await probe(f); need(m, 'audio');
    ctx.main.append(info(m), h('p', { class: 'muted' }, 'Measuring the loudness…'));
    const meas = await measure(m, { progress: p => ctx.progress(`Measuring the loudness… ${Math.round(p * 100)}%`, p), alive: ctx.alive });
    if (!ctx.alive()) return;
    const I = integrated(meas.E);
    if (!isFinite(I)) throw new Error('This file is silent, so there is nothing to make louder.');
    const o = { target: -16, level: true };
    // a few seconds to listen to, at 48 kHz
    const ch = Math.min(2, meas.channels);
    const headLen = meas.head.reduce((s, b) => s + b.length, 0);
    const joined = new AudioBuffer({ length: Math.max(1, headLen), numberOfChannels: ch, sampleRate: meas.fs });
    let at = 0;
    for (const b of meas.head) { for (let c = 0; c < ch; c++) joined.copyToChannel(b.getChannelData(Math.min(c, b.numberOfChannels - 1)), c, at); at += b.length; }
    const off = new OfflineAudioContext(ch, Math.ceil(headLen * SR / meas.fs), SR);
    const srcN = off.createBufferSource(); srcN.buffer = joined; srcN.connect(off.destination); srcN.start();
    const before = await off.startRendering();
    const beforePlanes = Array.from({ length: ch }, (_, c) => before.getChannelData(c));
    let after = null;
    const render = () => {
      const curve = gainCurve(meas.E, I, o.target, o.level);
      const lv = leveller(ch, curve);
      const a = lv.push(beforePlanes), t = lv.flush();
      const buf = new AudioBuffer({ length: Math.max(1, a[0].length + t[0].length), numberOfChannels: ch, sampleRate: SR });
      for (let c = 0; c < ch; c++) { buf.copyToChannel(a[c], c, 0); buf.copyToChannel(t[c], c, a[0].length); }
      after = buf;
      const g = curve.reduce((s, v) => s + v, 0) / curve.length;
      stats.textContent = `Now ${num(I)} LUFS, loudest peak ${num(db(meas.peak))} dB. After: ${num(o.target)} LUFS (${g >= 0 ? '+' : ''}${num(g)} dB on average${o.level ? ', quiet parts lifted more' : ''}).`;
    };
    // A/B player
    let ac = null, node = null, which = 'after', startedAt = 0, offset = 0;
    const stop = () => { if (node) { offset += ac.currentTime - startedAt; node.onended = null; try { node.stop(); } catch {} node = null; } playBtn.textContent = '▶ Play'; };
    const play = () => {
      ac ||= new AudioContext(); ac.resume();
      const buf = which === 'after' ? after : before;
      if (offset >= buf.duration - 0.05) offset = 0;
      node = ac.createBufferSource(); node.buffer = buf; node.connect(ac.destination);
      node.start(0, offset); startedAt = ac.currentTime;
      node.onended = () => { node = null; offset = 0; playBtn.textContent = '▶ Play'; };
      playBtn.textContent = '❚❚ Pause';
    };
    const playBtn = h('button', { type: 'button', class: 'btn ghost', onclick: () => node ? stop() : play() }, '▶ Play');
    const seg = h('div', { class: 'seg', role: 'radiogroup' }, [['before', 'Original'], ['after', 'Result']].map(([v, l]) => h('button', { type: 'button', class: v === which ? 'on' : '', onclick: e => {
      const was = !!node; if (was) stop();
      which = v; [...seg.children].forEach(b => b.classList.toggle('on', b === e.currentTarget));
      if (was) play();
    } }, l)));
    const stats = h('p', {});
    ctx.main.replaceChildren(info(m), h('div', { class: 'panel' }, h('h3', {}, 'Listen to the difference'), h('div', { class: 'row' }, playBtn, seg),
      h('p', { class: 'muted' }, `Preview of the first ${Math.round(Math.min(20, m.duration))} seconds. Switch between Original and Result while it plays.`), stats));
    const upd = () => { const was = !!node; if (was) stop(); render(); if (was) play(); };
    ctx.side.append(
      field('Loudness', select(TARGETS, String(o.target), v => { o.target = +v; upd(); })),
      choice('ld-mode', [{ value: 'level', label: 'Even out and set the loudness', desc: 'Quiet and loud parts end up closer. Best for talking.' }, { value: 'flat', label: 'Only set the loudness', desc: 'Keeps the music\'s ups and downs exactly as they are.' }], 'level', v => { o.level = v === 'level'; upd(); }),
      h('p', { class: 'muted' }, 'Peaks are kept under −1 dB, so nothing distorts.'));
    render();
    ctx.setReady(true);
    ctx.action(async () => {
      stop();
      const M = m.M;
      const r = await soundOpts(m, m.v ? containerFor(f) : soundKey(f), m.v ? 160 : 192);
      const curve = gainCurve(meas.E, I, o.target, o.level);
      const fx = leveller(r.base.numberOfChannels, curve);
      const blob = await run(m, r.key, { video: m.v ? {} : { discard: true }, audio: { ...r.base, sampleRate: SR, process: await audioPipe(M, m, fx) }, progress: p => ctx.progress(`Adjusting… ${Math.round(p * 100)}%`, p), alive: ctx.alive });
      const url = URL.createObjectURL(blob);
      return { files: [{ name: `${baseName(f.name)}-loud.${OUT[r.key].ext}`, blob }], note: `${num(I)} LUFS → ${num(o.target)} LUFS · ${fmtSize(blob.size)}`,
        preview: h(m.v ? 'video' : 'audio', { src: url, controls: true, preload: 'metadata', class: m.v ? 'vid' : 'done-audio' }) };
    }, 'Save');
  },
};

/* ======================= shared: writing a new file from parts ======================= */
/** Copies a video track's packets into an output source, shifted by `offset` seconds. */
async function copyPackets(M, track, source, { offset = 0, start = 0, first = true, after = -Infinity, alive, onTime } = {}) {
  const sink = new M.EncodedPacketSink(track);
  const config = await track.getDecoderConfig();
  let meta = first ? { decoderConfig: config } : undefined, end = 0;
  for await (const p of sink.packets()) {
    if (alive && !alive()) throw new Error('Cancelled');
    const t = p.timestamp - start + offset;
    if (t < after - 1e-6) continue; // e.g. an audio priming packet that would overlap the previous clip
    await source.add(p.clone({ timestamp: t }), meta);
    meta = undefined;
    end = Math.max(end, t + p.duration);
    onTime?.(t);
  }
  return end;
}
/** Feeds a 48 kHz AudioBuffer into an AudioBufferSource in chunks. */
async function feedAudio(source, buf, { from = 0, alive } = {}) {
  const step = SR * 2, ch = buf.numberOfChannels;
  for (let i = from; i < buf.length; i += step) {
    if (alive && !alive()) throw new Error('Cancelled');
    const n = Math.min(step, buf.length - i);
    const part = new AudioBuffer({ length: n, numberOfChannels: ch, sampleRate: SR });
    for (let c = 0; c < ch; c++) part.copyToChannel(buf.getChannelData(c).subarray(i, i + n), c);
    await source.add(part);
  }
}
const stereo = buf => {
  if (buf.numberOfChannels === 2) return buf;
  const out = new AudioBuffer({ length: buf.length, numberOfChannels: 2, sampleRate: buf.sampleRate });
  for (let c = 0; c < 2; c++) out.copyToChannel(buf.getChannelData(Math.min(c, buf.numberOfChannels - 1)), c);
  return out;
};
const silence = secs => new AudioBuffer({ length: Math.max(1, Math.round(secs * SR)), numberOfChannels: 2, sampleRate: SR });

/* ======================= Join videos ======================= */
const sameBytes = (a, b) => { if (!a && !b) return true; if (!a || !b) return false; const x = new Uint8Array(a.buffer || a), y = new Uint8Array(b.buffer || b); return x.length === y.length && x.every((v, i) => v === y[i]); };
async function canCopy(metas, key) {
  const [a] = metas, F = OUT[key];
  if (!metas.every(m => m.v)) return false;
  if (!F.video.includes(a.v.codec)) return false;
  const va = await a.v.getDecoderConfig();
  for (const m of metas) {
    const vb = await m.v.getDecoderConfig();
    if (m.v.codec !== a.v.codec || m.v.codedWidth !== a.v.codedWidth || m.v.codedHeight !== a.v.codedHeight || m.v.rotation !== a.v.rotation || vb?.codec !== va?.codec || !sameBytes(vb?.description, va?.description)) return false;
    if (!!m.a !== !!a.a) return false;
    if (m.a) {
      if (!F.audio.includes(a.a.codec)) return false;
      const x = await a.a.getDecoderConfig(), y = await m.a.getDecoderConfig();
      if (m.a.codec !== a.a.codec || m.a.sampleRate !== a.a.sampleRate || m.a.numberOfChannels !== a.a.numberOfChannels || !sameBytes(x?.description, y?.description)) return false;
    }
  }
  return true;
}
const joinVideo = {
  id: 'join-video', cat: 'video', name: 'Join videos', blurb: 'Put clips one after another in a single video.',
  iconSvg: '<rect x="2" y="7" width="8.5" height="10" rx="1.5"/><rect x="13.5" y="7" width="8.5" height="10" rx="1.5"/><path d="M5 10.5l2 1.5-2 1.5M16.5 10.5l2 1.5-2 1.5"/>',
  keywords: 'merge combine join concatenate clips videos together stitch montage append',
  accept: VIDEO, multiple: true, multipleOnly: true, pickLabel: 'Choose videos',
  async setup(ctx) {
    const files = ctx.files, metas = new Map();
    const M = await lib('mediabunny');
    const o = { size: 'first', fit: 'contain', fade: false };
    const infos = h('div', { class: 'media-list' });
    const mode = h('p', { class: 'muted' });
    let copyOk = false;
    const describe = async () => {
      infos.replaceChildren();
      for (const f of files) {
        if (!metas.has(f)) metas.set(f, await probe(f).catch(e => ({ error: e.message, file: f })));
        const m = metas.get(f);
        infos.append(m.error ? h('p', { class: 'media-info err' }, h('b', {}, f.name), h('span', {}, m.error)) : !m.v ? h('p', { class: 'media-info err' }, h('b', {}, f.name), h('span', {}, 'has no video')) : info(m));
      }
      const ms = files.map(f => metas.get(f));
      const bad = ms.filter(m => m.error || !m.v);
      const total = ms.filter(m => !m.error).reduce((s, m) => s + (m.duration || 0), 0);
      copyOk = !bad.length && files.length > 1 && await canCopy(ms, containerFor(files[0]));
      mode.textContent = files.length < 2 ? '' : copyOk
        ? `Total ${fmtTime(total, false)}. These clips match, so they can be joined without re-encoding: quick, with no loss of quality.`
        : `Total ${fmtTime(total, false)}. The clips differ in size or format, so they will be re-encoded to match. This takes about as long as playing them.`;
      sizeWrap.hidden = copyOk && !o.fade;
      ctx.setReady(files.length >= 2 && !bad.length, bad.length ? 'Remove files that can\'t be used.' : 'Add at least two videos.');
    };
    const list = fileList(files, { onChange: describe });
    const sizeWrap = h('div', {},
      field('Size', select([['first', 'Same as the first video'], ['1080', '1080p'], ['720', '720p'], ['480', '480p']], o.size, v => (o.size = v))),
      choice('jv-fit', [{ value: 'contain', label: 'Fit with black bars', desc: 'Shows all of every clip' }, { value: 'cover', label: 'Crop to fill', desc: 'Trims the edges of clips that are a different shape' }], o.fit, v => (o.fit = v)));
    ctx.main.append(h('p', { class: 'lead' }, 'Drag to set the order. The clips play one after the other.'), infos, list,
      dropzone({ accept: VIDEO, multiple: true, compact: true, label: 'Add more videos', hint: '', onFiles: async fs => { files.push(...fs); list.redraw(); await describe(); } }), mode);
    ctx.side.append(sizeWrap, checkbox('Fade between clips', o.fade, v => { o.fade = v; sizeWrap.hidden = copyOk && !v; }));
    await describe();
    ctx.action(async () => {
      const ms = files.map(f => metas.get(f));
      const key = containerFor(files[0]), F = OUT[key];
      const output = new M.Output({ format: F.make(M), target: new M.BufferTarget() });
      const total = ms.reduce((s, m) => s + m.duration, 0);
      let doneT = 0;
      const progress = t => ctx.progress(`Joining… ${Math.round(Math.min(1, (doneT + Math.max(0, t)) / total) * 100)}%`, Math.min(1, (doneT + Math.max(0, t)) / total));
      if (copyOk && !o.fade) {
        const vs = new M.EncodedVideoPacketSource(ms[0].v.codec);
        output.addVideoTrack(vs, { rotation: ms[0].v.rotation });
        const as = ms[0].a ? new M.EncodedAudioPacketSource(ms[0].a.codec) : null;
        if (as) output.addAudioTrack(as);
        await output.start();
        let offset = 0, aEnd = -Infinity;
        for (const [i, m] of ms.entries()) {
          const start = Math.max(0, await m.v.getFirstTimestamp());
          const [ve, ae] = await Promise.all([
            copyPackets(M, m.v, vs, { offset, start, first: i === 0, alive: ctx.alive, onTime: t => progress(t - offset) }),
            m.a ? copyPackets(M, m.a, as, { offset, start, first: i === 0, after: aEnd, alive: ctx.alive }) : 0,
          ]);
          if (m.a) aEnd = ae;
          offset = ve;
          doneT += m.duration;
        }
      } else {
        // re-encode everything to one size
        const first = ms[0].v;
        let W, H;
        if (o.size === 'first') { W = even(first.displayWidth); H = even(first.displayHeight); }
        else { const s = +o.size, r = first.displayWidth / first.displayHeight; [W, H] = r >= 1 ? [even(s * r), s] : [s, even(s / r)]; }
        const quality = new M.Quality('high');
        const codec = await M.getFirstEncodableVideoCodec(F.video, { width: W, height: H, quality });
        if (!codec) throw new Error(`This browser can't create ${W}×${H} ${F.label} video.`);
        const acodec = await encodableAudio(M, key, 2);
        const canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H;
        const g = canvas.getContext('2d');
        const vs = new M.CanvasSource(canvas, { codec, quality });
        output.addVideoTrack(vs);
        const as = acodec ? new M.AudioBufferSource({ codec: acodec, ...(F.lossless ? {} : { quality: new M.Quality({ bitrate: 160e3 }) }) }) : null;
        if (as) output.addAudioTrack(as);
        await output.start();
        let offset = 0;
        const FADE = 0.5;
        for (const [i, m] of ms.entries()) {
          const dur = m.duration;
          const fadeIn = o.fade && i > 0, fadeOut = o.fade && i < ms.length - 1;
          const videoJob = (async () => {
            const sink = new M.CanvasSink(m.v, { width: W, height: H, fit: o.fit, poolSize: 2 });
            let last = 0;
            for await (const fr of sink.canvases()) {
              if (!ctx.alive()) throw new Error('Cancelled');
              const t = Math.max(0, fr.timestamp);
              g.fillStyle = '#000'; g.fillRect(0, 0, W, H);
              let a = 1;
              if (fadeIn) a = Math.min(a, t / FADE);
              if (fadeOut) a = Math.min(a, (dur - t) / FADE);
              g.globalAlpha = Math.max(0, Math.min(1, a));
              g.drawImage(fr.canvas, 0, 0, W, H);
              g.globalAlpha = 1;
              const d = Math.min(fr.duration || 1 / 30, Math.max(0.001, dur - t));
              await vs.add(offset + t, d);
              last = Math.max(last, t + d);
              progress(t);
            }
            return last;
          })();
          const audioJob = (async () => {
            if (!as) return 0;
            let buf = m.a ? stereo(await decodeAudio(m.file)) : silence(dur);
            if (buf.duration > dur + 0.05) { const cut = new AudioBuffer({ length: Math.round(dur * SR), numberOfChannels: 2, sampleRate: SR }); for (let c = 0; c < 2; c++) cut.copyToChannel(buf.getChannelData(c).subarray(0, cut.length), c); buf = cut; }
            if (buf.duration < dur - 0.02) { const pad = new AudioBuffer({ length: Math.round(dur * SR), numberOfChannels: 2, sampleRate: SR }); for (let c = 0; c < 2; c++) pad.copyToChannel(buf.getChannelData(c), c); buf = pad; }
            if (fadeIn || fadeOut) for (let c = 0; c < 2; c++) {
              const d = buf.getChannelData(c), nF = Math.round(FADE * SR);
              for (let k = 0; k < nF && k < d.length; k++) { if (fadeIn) d[k] *= k / nF; if (fadeOut) d[d.length - 1 - k] *= k / nF; }
            }
            await feedAudio(as, buf, { alive: ctx.alive });
            return buf.duration;
          })();
          const [ve] = await Promise.all([videoJob, audioJob]);
          offset += Math.max(dur, ve);
          doneT += dur;
        }
      }
      ctx.progress('Finishing…', 1);
      await output.finalize();
      const blob = new Blob([output.target.buffer], { type: F.mime });
      return { files: [{ name: `joined.${F.ext}`, blob }], note: `${files.length} clips · ${fmtTime(total, false)} · ${fmtSize(blob.size)}${copyOk && !o.fade ? ' · joined without re-encoding' : ''}`,
        preview: h('video', { src: URL.createObjectURL(blob), controls: true, preload: 'metadata', class: 'vid' }) };
    }, 'Join videos');
  },
};

/* ======================= Add music or a voiceover ======================= */
const parseT = s => { const p = String(s).trim().split(':').map(Number); return p.some(isNaN) ? NaN : p.reduce((a, v) => a * 60 + v, 0); };
const addAudio = {
  id: 'add-audio', cat: 'video', name: 'Add music or voiceover', blurb: 'Put a song or narration on a video, mixed or replacing its sound.',
  iconSvg: '<rect x="2" y="5" width="13" height="10" rx="1.5"/><path d="M6.5 8.5v3l2.5-1.5z" fill="currentColor"/><path d="M19 9v8.5"/><circle cx="17" cy="18" r="2"/><path d="M19 9l3-1"/>',
  keywords: 'add music to video soundtrack background music voiceover narration audio replace audio dub mix song',
  accept: VIDEO, pickLabel: 'Choose video', wideMain: true,
  async setup(ctx) {
    const vf = ctx.files[0];
    const m = await probe(vf); need(m, 'video');
    const o = { mix: !!m.a, vol: 0.6, orig: 1, start: 0, loop: true, fadeIn: 1, fadeOut: 2, duck: false };
    let af = null, am = null, music = null;
    const vurl = URL.createObjectURL(vf);
    const vid = h('video', { src: vurl, controls: true, preload: 'auto', playsinline: '', class: 'vid' });
    const aud = h('audio', { preload: 'auto' });
    // keep the music in step with the video in the preview
    const sync = () => {
      if (!af) return;
      const t = vid.currentTime - o.start;
      const len = am?.duration || 0;
      aud.volume = Math.min(1, o.vol);
      vid.volume = o.mix ? Math.min(1, o.orig) : 0; vid.muted = !o.mix;
      if (t < 0 || (!o.loop && t > len)) { aud.pause(); return; }
      const want = o.loop && len ? t % len : t;
      if (Math.abs(aud.currentTime - want) > 0.25) aud.currentTime = want;
      if (!vid.paused && aud.paused) aud.play().catch(() => {});
      if (vid.paused && !aud.paused) aud.pause();
    };
    ['play', 'pause', 'seeked', 'timeupdate'].forEach(e => vid.addEventListener(e, sync));
    const pickBox = h('div', {});
    const chosen = h('p', { class: 'media-info', hidden: true });
    const opts = h('div', { class: 'stack', hidden: true });
    const setAudio = async file => {
      try {
        am = await probe(file); need(am, 'audio');
        af = file;
        aud.src = URL.createObjectURL(file);
        music = null; // decoded when saving
        chosen.replaceChildren(h('b', {}, file.name), h('span', {}, fmtTime(am.duration, false)), h('span', {}, fmtSize(file.size)), h('button', { type: 'button', class: 'linkish', onclick: () => { af = null; aud.pause(); aud.removeAttribute('src'); chosen.hidden = true; pickBox.hidden = false; opts.hidden = true; ctx.setReady(false, 'Choose the music or voiceover.'); } }, 'Change'));
        chosen.hidden = false; pickBox.hidden = true; opts.hidden = false;
        if (am.duration >= m.duration) loopBox.hidden = true;
        ctx.setReady(true);
      } catch (e) { toast(e.message, 'err'); }
    };
    pickBox.append(dropzone({ accept: AUDIO + ',' + VIDEO, compact: true, label: 'Choose music or voiceover', hint: 'MP3, M4A, WAV and more · or the sound from another video', onFiles: fs => setAudio(fs[0]) }));
    const volLabel = h('b', {}, '60%'), origLabel = h('b', {}, '100%');
    const origWrap = h('div', { class: 'stack', hidden: !o.mix },
      field(h('span', {}, 'Video\'s own sound ', origLabel), h('input', { type: 'range', min: 0, max: 1.5, step: 0.05, value: o.orig, oninput: e => { o.orig = +e.target.value; origLabel.textContent = Math.round(o.orig * 100) + '%'; sync(); } })),
      checkbox('Lower the music when people talk', o.duck, v => (o.duck = v)));
    const startIn = h('input', { class: 'input time', value: '0:00', 'aria-label': 'Start time', onchange: () => { const v = parseT(startIn.value); if (isFinite(v) && v >= 0 && v < m.duration) o.start = v; startIn.value = fmtTime(o.start, false); sync(); } });
    const loopBox = checkbox('Repeat it if it is shorter than the video', o.loop, v => { o.loop = v; sync(); });
    const secs = [['0', 'None'], ['1', '1 second'], ['2', '2 seconds'], ['3', '3 seconds'], ['5', '5 seconds']];
    opts.append(
      m.a ? choice('aa-mode', [{ value: 'mix', label: 'Mix with the video\'s sound' }, { value: 'replace', label: 'Replace the video\'s sound' }], 'mix', v => { o.mix = v === 'mix'; origWrap.hidden = !o.mix; sync(); }) : h('p', { class: 'muted' }, 'This video has no sound of its own, so the new sound becomes its soundtrack.'),
      field(h('span', {}, 'New sound ', volLabel), h('input', { type: 'range', min: 0, max: 1.5, step: 0.05, value: o.vol, oninput: e => { o.vol = +e.target.value; volLabel.textContent = Math.round(o.vol * 100) + '%'; sync(); } })),
      origWrap,
      field('Start at', startIn, 'Where in the video the new sound begins.'),
      loopBox,
      h('div', { class: 'two' }, field('Fade in', select(secs, String(o.fadeIn), v => (o.fadeIn = +v))), field('Fade out', select(secs, String(o.fadeOut), v => (o.fadeOut = +v)))));
    ctx.main.append(info(m), h('div', { class: 'panel' }, vid, h('p', { class: 'muted' }, 'Play the video to hear the mix. The picture is copied as it is, so it keeps its full quality.')));
    ctx.side.append(chosen, pickBox, opts);
    ctx.setReady(false, 'Choose the music or voiceover.');
    ctx.action(async () => {
      vid.pause(); aud.pause();
      const M = m.M, dur = m.duration;
      ctx.progress('Reading the sound…');
      music ||= stereo(await decodeAudio(af));
      const orig = o.mix && m.a ? stereo(await decodeAudio(vf)) : null;
      if (!ctx.alive()) return null;
      ctx.progress('Mixing…');
      const off = new OfflineAudioContext(2, Math.ceil(dur * SR), SR);
      if (orig) { const s = off.createBufferSource(); s.buffer = orig; const g = off.createGain(); g.gain.value = o.orig; s.connect(g).connect(off.destination); s.start(0); }
      const mg = off.createGain(); mg.connect(off.destination);
      const endAt = o.loop ? dur : Math.min(dur, o.start + music.duration);
      const level = o.vol;
      mg.gain.setValueAtTime(o.fadeIn ? 0 : level, o.start);
      if (o.fadeIn) mg.gain.linearRampToValueAtTime(level, Math.min(endAt, o.start + o.fadeIn));
      if (o.fadeOut && endAt - o.fadeOut > o.start + o.fadeIn) { mg.gain.setValueAtTime(level, endAt - o.fadeOut); mg.gain.linearRampToValueAtTime(0.0001, endAt); }
      let duckNode = mg;
      if (orig && o.duck) {
        // follow the loudness of the video's own sound; turn the music down while it is busy
        const step = SR / 20, n = Math.ceil(orig.length / step), env = new Float32Array(n);
        const a0 = orig.getChannelData(0), a1 = orig.getChannelData(1);
        for (let i = 0; i < n; i++) { let s = 0; const e = Math.min(orig.length, (i + 1) * step); for (let k = i * step; k < e; k += 4) s += a0[k] * a0[k] + a1[k] * a1[k]; env[i] = Math.sqrt(s / Math.max(1, (e - i * step) / 4) / 2); }
        const sorted = Float32Array.from(env).sort(), floor = sorted[Math.floor(n * 0.3)] || 0, busy = Math.max(floor * 3, undb(-40));
        const curve = new Float32Array(n);
        let g = 1;
        for (let i = 0; i < n; i++) { const want = env[i] > busy ? undb(-12) : 1; g += (want - g) * (want < g ? 0.5 : 0.08); curve[i] = g; }
        const dg = off.createGain();
        dg.gain.setValueCurveAtTime(curve, 0, n / 20);
        mg.disconnect(); mg.connect(dg).connect(off.destination);
        duckNode = dg;
      }
      for (let t = o.start; t < endAt; t += music.duration) {
        const s = off.createBufferSource(); s.buffer = music; s.connect(mg); s.start(t, 0, Math.min(music.duration, endAt - t));
        if (!o.loop) break;
      }
      const mixed = await off.startRendering();
      for (let c = 0; c < 2; c++) { const d = mixed.getChannelData(c); for (let i = 0; i < d.length; i++) { const v = d[i]; if (v > 0.95 || v < -0.95) d[i] = Math.tanh(v); } }
      // write: the picture copied as it is, the new soundtrack encoded
      const key = containerFor(vf), F = OUT[key];
      if (!F.video.includes(m.v.codec)) throw new Error(`The video in this file can't be copied into ${F.label}.`);
      const acodec = await encodableAudio(M, key, 2);
      if (!acodec) throw new Error(`This browser can't create sound for ${F.label}.`);
      const output = new M.Output({ format: F.make(M), target: new M.BufferTarget() });
      const vs = new M.EncodedVideoPacketSource(m.v.codec);
      output.addVideoTrack(vs, { rotation: m.v.rotation });
      const as = new M.AudioBufferSource({ codec: acodec, ...(F.lossless ? {} : { quality: new M.Quality({ bitrate: 192e3 }) }) });
      output.addAudioTrack(as);
      await output.start();
      const start = Math.max(0, await m.v.getFirstTimestamp());
      await Promise.all([
        copyPackets(M, m.v, vs, { start, alive: ctx.alive, onTime: t => ctx.progress(`Saving… ${Math.round(Math.min(1, t / dur) * 100)}%`, t / dur) }),
        feedAudio(as, mixed, { alive: ctx.alive }),
      ]);
      await output.finalize();
      const blob = new Blob([output.target.buffer], { type: F.mime });
      return { files: [{ name: `${baseName(vf.name)}-with-${baseName(af.name).slice(0, 30)}.${F.ext}`, blob }], note: `${fmtTime(dur, false)} · ${fmtSize(blob.size)}`,
        preview: h('video', { src: URL.createObjectURL(blob), controls: true, preload: 'metadata', class: 'vid' }) };
    }, 'Save video');
  },
};

export const tools = [joinVideo, speedTool, addAudio, loudness];
export const css = `.stack { display: grid; gap: 10px }
.linkish { background: none; border: 0; padding: 0; color: var(--accent); font: inherit; cursor: pointer; text-decoration: underline }`;
