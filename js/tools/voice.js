// Clean up voice: removes background noise (RNNoise, a small neural network), mains hum and low rumble,
// and evens out the volume. Works on sound files and on the sound inside videos (the picture is copied as is).
// Everything streams through one Cleaner, so long recordings don't have to fit in memory.
import { h, baseName, ext, lib, fmtSize, CDN } from '../core.js';
import { field, select, checkbox, choice, fmtTime } from '../ui.js';
import { AUDIO, VIDEO, probe, need, info, run, OUT, audioOpts, containerFor, SR } from './media.js';

const FRAME = 480;      // RNNoise works on 10 ms frames at 48 kHz
const DELAY = 2;        // and answers two frames later (measured on speech: 960 samples)
const STRENGTH = {
  light: { wet: 0.7, floor: 1 },
  medium: { wet: 1, floor: 1 },
  strong: { wet: 1, floor: 0.12 }, // also turns the volume down between words
};

/* ---------- filters (RBJ biquads) ---------- */
function biquad(type, f, q) {
  const w = 2 * Math.PI * f / SR, cs = Math.cos(w), al = Math.sin(w) / (2 * q);
  const [b0, b1, b2] = type === 'notch' ? [1, -2 * cs, 1] : [(1 + cs) / 2, -(1 + cs), (1 + cs) / 2];
  const a0 = 1 + al, a1 = -2 * cs, a2 = 1 - al;
  const c = [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  return x => { const y = c[0] * x + c[1] * x1 + c[2] * x2 - c[3] * y1 - c[4] * y2; x2 = x1; x1 = x; y2 = y1; y1 = y; return y; };
}
function chainFor(o) {
  const fs = [];
  if (o.rumble) fs.push(biquad('hp', 80, 0.707), biquad('hp', 80, 0.707)); // 4th order, gentle on voices
  if (o.humHz) for (let k = 1; k * o.humHz <= 1000; k++) fs.push(biquad('notch', k * o.humHz, 18 + 4 * k));
  return x => { for (const f of fs) x = f(x); return x; };
}

/** Streams planar 48 kHz audio in, gives cleaned audio out, sample for sample in step with the input. */
class Cleaner {
  constructor(R, channels, o) {
    this.o = o; this.n = channels; this.mono = channels > 1 && o.sameSides; // identical sides are cleaned once
    this.st = STRENGTH[o.strength];
    this.ch = Array.from({ length: this.mono ? 1 : channels }, () => ({
      rn: R.createDenoiseState(), filt: chainFor(o), frame: new Float32Array(FRAME), dry: new Float32Array(FRAME), past: Array.from({ length: DELAY }, () => new Float32Array(FRAME)), wet: new Float32Array(FRAME),
    }));
    this.fill = 0; this.skip = DELAY; // frames to drop at the start, so the result lines up with the input
    this.gate = 1; this.gain = 1; this.speechRms = 0;
    this.out = []; this.outLen = 0;
    this.vadLog = [];
  }
  push(planes) {
    const len = planes[0].length;
    for (let i = 0; i < len; i++) {
      if (this.mono) { const c = this.ch[0], s = c.filt((planes[0][i] + planes[planes.length - 1][i]) / 2); c.dry[this.fill] = s; c.frame[this.fill] = s * 32768; }
      else for (let c = 0; c < this.n; c++) { const s = this.ch[c].filt(planes[Math.min(c, planes.length - 1)][i]); this.ch[c].dry[this.fill] = s; this.ch[c].frame[this.fill] = s * 32768; }
      if (++this.fill === FRAME) { this.frame(); this.fill = 0; }
    }
  }
  frame() {
    let vad = 0;
    for (const c of this.ch) { vad = Math.max(vad, c.rn.processFrame(c.frame)); c.wet.set(c.frame); }
    this.vadLog.push(vad);
    const { wet: W, floor } = this.st;
    // gate between words (strong), following speech quickly and letting go slowly
    const gateTo = vad > 0.5 ? 1 : vad < 0.2 ? floor : this.gate;
    const g0 = this.gate; this.gate += (gateTo - this.gate) * (gateTo > this.gate ? 0.5 : 0.08);
    // levelling: aim speech at about −20 dBFS, at most +16 dB and −6 dB, changing slowly
    let rms = 0;
    if (this.o.level) {
      for (const c of this.ch) { let e = 0; for (let i = 0; i < FRAME; i++) e += (c.wet[i] / 32768) ** 2; rms = Math.max(rms, Math.sqrt(e / FRAME)); }
      if (vad > 0.6 && rms > 1e-4) {
        this.speechRms = this.speechRms ? this.speechRms * 0.97 + rms * 0.03 : rms;
      }
    }
    const want = this.o.level && this.speechRms ? Math.min(6.3, Math.max(0.5, 0.1 / this.speechRms)) : 1;
    const gn0 = this.gain; this.gain += (want - this.gain) * 0.03;
    const planes = this.ch.map(c => {
      const o = new Float32Array(FRAME);
      for (let i = 0; i < FRAME; i++) {
        const t = i / FRAME, gate = g0 + (this.gate - g0) * t, gain = gn0 + (this.gain - gn0) * t;
        let v = (c.wet[i] / 32768 * W + c.past[0][i] * (1 - W)) * gate * gain;
        if (v > 0.9 || v < -0.9) v = Math.sign(v) * (0.9 + 0.1 * Math.tanh((Math.abs(v) - 0.9) / 0.1)); // soft limit
        o[i] = v;
      }
      const old = c.past.shift(); old.set(c.dry); c.past.push(old); // the original, delayed to match
      return o;
    });
    if (this.skip) { this.skip--; return; }
    this.out.push(planes); this.outLen += FRAME;
  }
  /** Cleaned audio ready so far, as one array per channel. */
  take() {
    const res = Array.from({ length: this.n }, () => new Float32Array(this.outLen));
    let at = 0;
    for (const p of this.out) { for (let c = 0; c < this.n; c++) res[c].set(p[this.mono ? 0 : c], at); at += FRAME; }
    this.out = []; this.outLen = 0;
    return res;
  }
  destroy() { for (const c of this.ch) c.rn.destroy(); }
}

/* ---------- analysis ---------- */
function goertzel(x, f) {
  const k = 2 * Math.cos(2 * Math.PI * f / SR);
  let s1 = 0, s2 = 0;
  for (let i = 0; i < x.length; i++) { const s = x[i] + k * s1 - s2; s2 = s1; s1 = s; }
  return s1 * s1 + s2 * s2 - k * s1 * s2;
}
/** 50 or 60 if the recording has mains hum, otherwise 0. */
function findHum(x) {
  const part = x.subarray(0, Math.min(x.length, SR * 12));
  const score = f => [1, 2, 3].reduce((s, k) => {
    const p = goertzel(part, f * k), side = (goertzel(part, f * k - 4) + goertzel(part, f * k + 4)) / 2;
    return s + Math.log10((p + 1e-9) / (side + 1e-9));
  }, 0);
  const s50 = score(50), s60 = score(60);
  const best = s50 > s60 ? [50, s50] : [60, s60];
  return best[1] > 2.4 ? best[0] : 0; // the hum and its harmonics stand well above their surroundings
}
/** True when both stereo channels carry the same sound (most voice recordings), so one can be cleaned for both. */
function sameish(a, b) {
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i += 3) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return aa > 0 && bb > 0 && ab / Math.sqrt(aa * bb) > 0.995 && Math.abs(10 * Math.log10(aa / bb)) < 1;
}
/** Loudness of the quiet parts (between words), in dB. */
function noiseFloor(x) {
  const r = [];
  for (let i = 0; i + FRAME <= x.length; i += FRAME) { let e = 0; for (let j = i; j < i + FRAME; j++) e += x[j] * x[j]; r.push(e / FRAME); }
  r.sort((a, b) => a - b);
  return 10 * Math.log10((r[Math.floor(r.length * 0.1)] || 0) + 1e-12);
}

/** The first `secs` seconds of sound, at 48 kHz, one array per channel (at most two). */
async function excerpt(m, secs) {
  const sink = new m.M.AudioBufferSink(m.a), parts = [];
  let got = 0;
  for await (const { buffer } of sink.buffers(0, secs)) { parts.push(buffer); got += buffer.duration; if (got >= secs) break; }
  if (!parts.length) throw new Error('No sound could be read from this file.');
  const ch = Math.min(2, parts[0].numberOfChannels), rate = parts[0].sampleRate, len = parts.reduce((s, b) => s + b.length, 0);
  const off = new OfflineAudioContext(ch, Math.ceil(len * SR / rate), SR);
  const joined = off.createBuffer(ch, len, rate);
  let at = 0;
  for (const b of parts) { for (let c = 0; c < ch; c++) joined.copyToChannel(b.getChannelData(Math.min(c, b.numberOfChannels - 1)), c, at); at += b.length; }
  const src = off.createBufferSource(); src.buffer = joined; src.connect(off.destination); src.start();
  const r = await off.startRendering();
  return Array.from({ length: ch }, (_, c) => r.getChannelData(c).slice(0, Math.floor(secs * SR)));
}
function cleanAll(R, planes, o) {
  const cl = new Cleaner(R, planes.length, o);
  for (let i = 0; i < planes[0].length; i += SR) cl.push(planes.map(p => p.subarray(i, i + SR)));
  const out = cl.take(); cl.destroy();
  return out;
}

/* ---------- before / after player ---------- */
function abPlayer(before, after) {
  let ac = null, nodes = null, started = 0, offset = 0, which = 'after';
  const len = before[0].length / SR;
  const btn = h('button', { type: 'button', class: 'btn ghost play' }, '▶ Play');
  const time = h('span', { class: 'muted' }, `0:00 / ${fmtTime(len, false)}`);
  const seg = h('div', { class: 'seg ab-seg' }, ...[['before', 'Original'], ['after', 'Cleaned']].map(([k, label]) =>
    h('button', { type: 'button', class: k === which ? 'on' : '', 'data-k': k, onclick: () => { which = k; seg.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.k === k)); mix(); } }, label)));
  const buf = planes => { const b = ac.createBuffer(planes.length, planes[0].length, SR); planes.forEach((p, c) => b.copyToChannel(p, c)); return b; };
  const mix = () => { if (nodes) { nodes.gb.gain.value = which === 'before' ? 1 : 0; nodes.ga.gain.value = which === 'after' ? 1 : 0; } };
  const stop = () => { if (!nodes) return; offset = Math.min(len, offset + ac.currentTime - started); nodes.sb.onended = null; nodes.sb.stop(); nodes.sa.stop(); nodes = null; btn.textContent = '▶ Play'; };
  let raf = 0;
  const tick = () => { if (!nodes) return; time.textContent = `${fmtTime(Math.min(len, offset + ac.currentTime - started), false)} / ${fmtTime(len, false)}`; raf = requestAnimationFrame(tick); };
  btn.addEventListener('click', async () => {
    if (nodes) return stop();
    ac ||= new AudioContext({ sampleRate: SR });
    await ac.resume();
    if (offset >= len - 0.05) offset = 0;
    const sb = ac.createBufferSource(), sa = ac.createBufferSource(), gb = ac.createGain(), ga = ac.createGain();
    sb.buffer = buf(before); sa.buffer = buf(after);
    sb.connect(gb).connect(ac.destination); sa.connect(ga).connect(ac.destination);
    nodes = { sb, sa, gb, ga }; mix();
    started = ac.currentTime + 0.05; sb.start(started, offset); sa.start(started, offset);
    sb.onended = () => { if (nodes?.sb === sb) { nodes = null; offset = 0; btn.textContent = '▶ Play'; time.textContent = `0:00 / ${fmtTime(len, false)}`; } };
    btn.textContent = '❚❚ Pause'; tick();
  });
  return { el: h('div', { class: 'ab-player' }, btn, seg, time), stop: () => { stop(); cancelAnimationFrame(raf); ac?.close(); ac = null; } };
}
function wave(planes, color) {
  const W = 900, H = 70, c = h('canvas', { width: W, height: H, class: 'ab-wave' }), g = c.getContext('2d'), x = planes[0], step = x.length / W;
  g.fillStyle = color;
  for (let i = 0; i < W; i++) {
    let mx = 0; for (let j = Math.floor(i * step); j < Math.floor((i + 1) * step); j += 4) mx = Math.max(mx, Math.abs(x[j]));
    const hh = Math.max(1, Math.min(1, mx) * H); g.fillRect(i, (H - hh) / 2, 1, hh);
  }
  return c;
}

/* ---------- output format ---------- */
function soundKey(file) {
  const e = ext(file.name);
  const k = { mp3: 'mp3', m4a: 'm4a', aac: 'm4a', mp4: 'm4a', wav: 'wav', flac: 'flac', ogg: 'ogg', oga: 'ogg', opus: 'ogg', webm: 'weba', weba: 'weba' }[e] || 'm4a';
  return OUT[k].local && CDN ? 'm4a' : k;
}

const cleanVoice = {
  id: 'clean-voice', cat: 'audio', icon: 'voice', name: 'Clean up voice', blurb: 'Remove background noise, hum and rumble from recordings.',
  keywords: 'noise reduction remove background noise denoise hiss hum buzz fan voice enhance podcast audio cleanup krisp adobe podcast',
  accept: AUDIO + ',' + VIDEO, pickLabel: 'Choose audio or video',
  note: 'Works on voice recordings, podcasts, interviews, voice memos and the sound in videos. The picture in a video is kept exactly as it is.',
  async setup(ctx) {
    const f = ctx.files[0];
    const m = await probe(f); need(m, 'audio');
    const R = await (await lib('rnnoise')).Rnnoise.load();
    const o = { strength: 'medium', hum: 'auto', rumble: true, level: true };
    const PREV = Math.min(20, m.duration || 20);
    const before = await excerpt(m, PREV);
    const humFound = findHum(before[0]);
    const humHz = () => o.hum === 'auto' ? humFound : o.hum === 'off' ? 0 : +o.hum;
    const sameSides = before.length === 2 && sameish(before[0], before[1]);
    const opts = () => ({ ...o, humHz: humHz(), sameSides });

    const waves = h('div', { class: 'ab-waves' });
    const stats = h('p', { class: 'muted' });
    const slot = h('div');
    let player = null;
    const preview = () => {
      player?.stop();
      const after = cleanAll(R, before, opts());
      player = abPlayer(before, after);
      slot.replaceChildren(player.el);
      waves.replaceChildren(h('figure', {}, wave(before, '#9aa5a1'), h('figcaption', {}, 'Original')), h('figure', {}, wave(after, '#1f5c4b'), h('figcaption', {}, 'Cleaned')));
      const drop = Math.round(noiseFloor(before[0]) - noiseFloor(after[0]));
      stats.textContent = (drop > 40 ? 'The background noise is almost completely gone. ' : drop > 1 ? `Background noise is ${drop} dB quieter. ` : '') + (m.duration > PREV ? `Preview of the first ${PREV} seconds; switch between Original and Cleaned while it plays.` : 'Switch between Original and Cleaned while it plays.');
    };
    ctx.main.append(info(m), h('div', { class: 'panel' }, h('h3', {}, 'Listen to the difference'), slot, waves, stats));
    const humText = humFound ? `Automatic (found ${humFound} Hz hum)` : 'Automatic (none found)';
    ctx.side.append(
      choice('nr-strength', [
        { value: 'light', label: 'Light', desc: 'Keeps the most natural sound' },
        { value: 'medium', label: 'Medium', desc: 'Removes most noise' },
        { value: 'strong', label: 'Strong', desc: 'Also silences gaps between words' }], o.strength, v => { o.strength = v; preview(); }),
      field('Remove mains hum', select([['auto', humText], ['50', '50 Hz (Europe, Asia, Africa, Australia)'], ['60', '60 Hz (Americas)'], ['off', 'Off']], o.hum, v => { o.hum = v; preview(); })),
      checkbox('Cut low rumble (traffic, air conditioning, handling)', o.rumble, v => { o.rumble = v; preview(); }),
      checkbox('Even out the volume', o.level, v => { o.level = v; preview(); }));
    preview();
    ctx.setReady(true);

    ctx.action(async () => {
      player?.stop();
      let key = m.v ? containerFor(f) : soundKey(f), base;
      try { base = await audioOpts(m, key, { force: true, kbps: m.v ? 160 : 192 }); }
      catch (e) { if (m.v || key === 'mp3') throw e; key = 'mp3'; base = await audioOpts(m, key, { force: true, kbps: 192 }); } // e.g. no AAC encoder in this browser
      const ch = base.numberOfChannels;
      const cl = new Cleaner(R, ch, opts());
      let t0 = null, sent = 0;
      const blob = await run(m, key, {
        audio: {
          ...base, sampleRate: SR,
          process: s => {
            if (s.sampleRate !== SR) throw new Error('Unexpected sample rate ' + s.sampleRate);
            t0 ??= s.timestamp;
            const planes = Array.from({ length: s.numberOfChannels }, (_, c) => { const a = new Float32Array(s.numberOfFrames); s.copyTo(a, { planeIndex: c, format: 'f32-planar' }); return a; });
            cl.push(planes);
            const out = cl.take();
            if (!out[0].length) return null;
            const data = new Float32Array(ch * out[0].length);
            out.forEach((p, c) => data.set(p, c * p.length));
            const res = new m.M.AudioSample({ data, format: 'f32-planar', numberOfChannels: ch, sampleRate: SR, timestamp: t0 + sent / SR });
            sent += out[0].length;
            return res;
          },
        },
        progress: p => ctx.progress(`Cleaning… ${Math.round(p * 100)}%`, p), alive: ctx.alive,
      });
      cl.destroy();
      const name = `${baseName(f.name)}-clean.${OUT[key].ext}`;
      const url = URL.createObjectURL(blob);
      const preview = h(m.v ? 'video' : 'audio', { src: url, controls: true, class: m.v ? 'vid' : 'done-audio', preload: 'metadata' });
      return { files: [{ name, blob }], note: `${fmtTime(m.duration, false)} cleaned · ${fmtSize(blob.size)}`, preview };
    }, 'Clean up');
  },
};

export const tools = [cleanVoice];
