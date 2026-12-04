// Video & audio tools. Video work uses Mediabunny on top of the browser's built-in WebCodecs encoders,
// so nothing is uploaded and there is no large ffmpeg download. Audio editing uses the Web Audio API.
import { h, baseName, ext, lib, CDN, fmtSize } from '../core.js';
import { fileList, field, choice, select, checkbox, dropzone, rangeSlider, fmtTime, svg } from '../ui.js';

export const VIDEO = 'video/*,.mp4,.m4v,.mov,.webm,.mkv,.ts,.mts';
export const AUDIO = 'audio/*,.mp3,.m4a,.aac,.wav,.ogg,.oga,.opus,.flac,.weba';
const even = n => Math.max(2, Math.round(n / 2) * 2);
const canvas = (w, hh) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(hh)); return c; };
const SR = 48000; // every encoder we use accepts 48 kHz

/* ---------------- formats & codecs ---------------- */
const OUT = {
  mp4: { label: 'MP4', desc: 'Plays everywhere', ext: 'mp4', mime: 'video/mp4', make: M => new M.Mp4OutputFormat(), video: ['avc', 'vp9', 'av1', 'hevc'], audio: ['aac', 'mp3', 'opus'] },
  webm: { label: 'WebM', desc: 'Open format for the web', ext: 'webm', mime: 'video/webm', make: M => new M.WebMOutputFormat(), video: ['vp9', 'vp8', 'av1'], audio: ['opus', 'vorbis'] },
  mov: { label: 'MOV', desc: 'Apple QuickTime', ext: 'mov', mime: 'video/quicktime', make: M => new M.MovOutputFormat(), video: ['avc', 'hevc', 'vp9'], audio: ['aac', 'mp3', 'opus'], local: true },
  mkv: { label: 'MKV', desc: 'Matroska', ext: 'mkv', mime: 'video/x-matroska', make: M => new M.MkvOutputFormat(), video: ['avc', 'vp9', 'av1', 'hevc', 'vp8'], audio: ['opus', 'aac', 'mp3', 'vorbis', 'flac'], local: true },
  mp3: { label: 'MP3', desc: 'Plays everywhere', ext: 'mp3', mime: 'audio/mpeg', make: M => new M.Mp3OutputFormat(), audio: ['mp3'], sound: true },
  m4a: { label: 'M4A', desc: 'AAC, as used by Apple', ext: 'm4a', mime: 'audio/mp4', make: M => new M.Mp4OutputFormat(), audio: ['aac'], sound: true },
  wav: { label: 'WAV', desc: 'Uncompressed, for editing', ext: 'wav', mime: 'audio/wav', make: M => new M.WavOutputFormat(), audio: ['pcm-s16'], sound: true, lossless: true, local: true },
  flac: { label: 'FLAC', desc: 'Lossless and compressed', ext: 'flac', mime: 'audio/flac', make: M => new M.FlacOutputFormat(), audio: ['flac'], sound: true, lossless: true, local: true },
  ogg: { label: 'OGG', desc: 'Opus in Ogg', ext: 'ogg', mime: 'audio/ogg', make: M => new M.OggOutputFormat(), audio: ['opus', 'vorbis'], sound: true, local: true },
  weba: { label: 'WebM audio', desc: 'Opus, small and clear', ext: 'webm', mime: 'audio/webm', make: M => new M.WebMOutputFormat(), audio: ['opus', 'vorbis'], sound: true },
};
const CODEC = { avc: 'H.264', hevc: 'HEVC', vp9: 'VP9', vp8: 'VP8', av1: 'AV1', aac: 'AAC', mp3: 'MP3', opus: 'Opus', vorbis: 'Vorbis', flac: 'FLAC', 'pcm-s16': 'PCM' };
const usable = k => !(OUT[k].local && CDN);

/** First audio codec this browser can encode for a format (loads the MP3 encoder only when needed). */
async function audioCodec(M, key, { channels = 2, kbps = 128 } = {}) {
  for (const c of OUT[key].audio) {
    const opts = { numberOfChannels: Math.min(2, channels), sampleRate: SR, ...(OUT[key].lossless ? {} : { bitrate: kbps * 1000 }) };
    if (c === 'mp3' && !(await M.canEncodeAudio('mp3', opts))) { try { await lib('mp3'); } catch { continue; } }
    if (await M.canEncodeAudio(c, opts)) return c;
  }
  return null;
}
/** Sound formats this browser can write. */
async function soundFormats(M) {
  const keys = [];
  for (const k of ['mp3', 'm4a', 'weba', 'ogg', 'wav', 'flac']) if (usable(k) && await audioCodec(M, k)) keys.push(k);
  return keys;
}
/** Output container for a video tool that keeps the input's format where it can. */
function containerFor(file) {
  const e = ext(file.name);
  const k = e === 'webm' ? 'webm' : e === 'mov' ? 'mov' : e === 'mkv' ? 'mkv' : 'mp4';
  return usable(k) ? k : 'mp4';
}

/* ---------------- reading ---------------- */
async function probe(file) {
  const M = await lib('mediabunny');
  const input = new M.Input({ source: new M.BlobSource(file), formats: M.ALL_FORMATS });
  try {
    const v = await input.getPrimaryVideoTrack(), a = await input.getPrimaryAudioTrack();
    const duration = await input.computeDuration();
    return { M, input, v, a, duration, file };
  } catch (e) {
    console.warn(e);
    throw new Error(`"${file.name}" isn't a format these tools can read. MP4, MOV, WebM, MKV, MP3, M4A, WAV, OGG and FLAC all work.`);
  }
}
function need(m, kind) {
  if (kind === 'video' && !m.v) throw new Error(`"${m.file.name}" has no video in it.`);
  if (kind === 'audio' && !m.a) throw new Error(`"${m.file.name}" has no sound in it.`);
}
function info(m) {
  const bits = [fmtTime(m.duration, false)];
  if (m.v) bits.push(`${m.v.displayWidth}×${m.v.displayHeight}`, CODEC[m.v.codec] || m.v.codec || 'unknown video');
  if (m.a) bits.push(CODEC[m.a.codec] || m.a.codec || 'unknown audio');
  else if (m.v) bits.push('no sound');
  bits.push(fmtSize(m.file.size));
  return h('p', { class: 'media-info' }, h('b', {}, m.file.name), ...bits.map(b => h('span', {}, b)));
}

/* ---------------- converting ---------------- */
function explain(conv, m, F) {
  for (const d of conv.discardedTracks) {
    if (d.reason === 'discarded_by_user' || (d.track !== m.v && d.track !== m.a)) continue;
    const isV = d.track === m.v, what = isV ? 'video' : 'sound';
    const codec = CODEC[d.track.codec] || d.track.codec || 'an unknown format';
    if (d.reason === 'undecodable_source_codec' || d.reason === 'unknown_source_codec')
      return `This browser can't read the ${what} in this file (${codec}).` + (d.track.codec === 'hevc' ? ' iPhone HEVC videos work in Safari, and in Chrome or Edge on computers with HEVC support.' : ' Try Chrome or Edge.');
    if (d.reason === 'no_encodable_target_codec') return `This browser can't create ${what} for ${F.label}. Pick another format.`;
    if (d.reason === 'cannot_copy') return `The ${what} can't be copied into ${F.label} without re-encoding. Choose the exact mode instead.`;
    return `The ${what} in this file couldn't be processed.`;
  }
  return conv.isValid ? null : 'Nothing in this file could be converted.';
}
/** Audio options for a conversion: copy when the container allows, otherwise pick an encodable codec. */
async function audioOpts(m, key, { kbps, force = false } = {}) {
  if (!m.a) return undefined;
  const F = OUT[key];
  if (!force && !kbps && F.audio.includes(m.a.codec)) return {};
  const codec = await audioCodec(m.M, key, { channels: m.a.numberOfChannels, kbps: kbps || 160 });
  if (!codec) throw new Error(`This browser can't create sound for ${F.label}.`);
  return { codec, numberOfChannels: Math.min(2, m.a.numberOfChannels), sampleRate: SR, forceTranscode: true, ...(F.lossless ? {} : { quality: new m.M.Quality({ bitrate: (kbps || 160) * 1000 }) }) };
}
async function run(m, key, { video, audio, trim, copy, progress, alive }) {
  const { M, input } = m, F = OUT[key];
  const output = new M.Output({ format: F.make(M), target: new M.BufferTarget() });
  const conv = await M.Conversion.init({ input, output, tracks: 'primary', video, audio, trim, ...(copy !== undefined ? { copy } : {}), showWarnings: false });
  const why = explain(conv, m, F);
  if (why) throw new Error(why);
  conv.onProgress = p => { if (alive && !alive()) conv.cancel(); else progress?.(p); };
  await conv.execute();
  if (alive && !alive()) throw new Error('Cancelled');
  return new Blob([output.target.buffer], { type: F.mime });
}
const name = (file, suffix, key) => `${baseName(file.name)}${suffix}.${OUT[key].ext}`;

/* ---------------- preview player ---------------- */
function player(m, { muted = false } = {}) {
  const url = URL.createObjectURL(m.file);
  const media = h(m.v ? 'video' : 'audio', { src: url, preload: 'auto', playsinline: '', class: 'vid' });
  media.muted = muted;
  const still = h('canvas', { class: 'vid', hidden: true });
  const api = { onTime: null, range: () => [0, m.duration] };
  let stop = Infinity, broken = false, sink = null, busy = false, want = null;
  const btn = h('button', { type: 'button', class: 'btn ghost play' });
  const label = () => btn.replaceChildren(media.paused ? '▶ Play selection' : '❚❚ Pause');
  const tick = () => {
    api.onTime?.(media.currentTime);
    if (media.currentTime >= stop) { media.pause(); media.currentTime = stop; }
    if (!media.paused) requestAnimationFrame(tick);
  };
  media.addEventListener('play', () => { label(); tick(); });
  media.addEventListener('pause', label);
  media.addEventListener('error', () => {
    if (broken) return;
    broken = true; media.hidden = true; btn.hidden = true;
    if (m.v) { still.hidden = false; sink = new m.M.CanvasSink(m.v, { width: Math.min(960, m.v.displayWidth), fit: 'contain' }); api.seek(api.range()[0]); }
  });
  api.seek = async t => {
    if (!broken) { media.pause(); media.currentTime = t; api.onTime?.(t); return; }
    if (!sink) return;
    want = t; if (busy) return; busy = true;
    try {
      while (want != null) {
        const x = want; want = null;
        const fr = await sink.getCanvas(Math.max(0, x));
        if (fr) { still.width = fr.canvas.width; still.height = fr.canvas.height; still.getContext('2d').drawImage(fr.canvas, 0, 0); }
        api.onTime?.(x);
      }
    } finally { busy = false; }
  };
  btn.addEventListener('click', () => {
    if (!media.paused) return media.pause();
    const [a, b] = api.range();
    stop = b;
    if (media.currentTime < a || media.currentTime >= b - 0.05) media.currentTime = a;
    media.play().catch(() => {});
  });
  label();
  api.el = h('div', { class: 'player' + (m.v ? '' : ' audio') }, media, still);
  api.btn = btn;
  return api;
}

/* ---------------- batch scaffold for conversions ---------------- */
function mediaBatch({ id, cat = 'video', icon, name: title, blurb, keywords, accept = VIDEO, kind = 'video', requires = kind, action, note, options, process }) {
  return {
    id, cat, icon, name: title, blurb, keywords, accept, multiple: true, note,
    pickLabel: kind === 'video' ? 'Choose videos' : 'Choose audio files',
    async setup(ctx) {
      const files = ctx.files, metas = new Map();
      const M = await lib('mediabunny');
      const infos = h('div', { class: 'media-list' });
      const describe = async () => {
        infos.replaceChildren();
        for (const f of files) {
          if (!metas.has(f)) metas.set(f, await probe(f).catch(e => ({ error: e.message, file: f })));
          const m = metas.get(f);
          infos.append(m.error ? h('p', { class: 'media-info err' }, h('b', {}, f.name), h('span', {}, m.error)) : info(m));
        }
        const bad = files.filter(f => metas.get(f)?.error || (requires === 'video' ? !metas.get(f).v : !metas.get(f).a));
        ctx.setReady(files.length > 0 && !bad.length, bad.length ? `Remove ${bad.length === 1 ? 'the file' : 'files'} that can't be used.` : 'Add a file.');
      };
      const list = fileList(files, { onChange: describe });
      ctx.main.append(infos, list, dropzone({ accept, multiple: true, compact: true, label: 'Add more files', hint: '', onFiles: async fs => { files.push(...fs); list.redraw(); await describe(); } }));
      const o = {};
      await options(ctx, o, M, () => metas.get(files[0]));
      await describe();
      ctx.action(async () => {
        const res = [];
        for (const [i, f] of files.entries()) {
          const m = metas.get(f);
          const tag = files.length > 1 ? `File ${i + 1} of ${files.length}: ` : '';
          const r = await process(m, o, { progress: (p, what = 'Working') => ctx.progress(`${tag}${what}… ${Math.round(p * 100)}%`, (i + p) / files.length), alive: ctx.alive });
          res.push(r);
        }
        return { files: res, zipName: id, stat: id === 'compress-video' ? statText(files, res) : null };
      }, action);
    },
  };
}
const statText = (ins, outs) => {
  const a = ins.reduce((s, f) => s + f.size, 0), b = outs.reduce((s, f) => s + f.blob.size, 0);
  const p = Math.round((1 - b / a) * 100);
  return p > 0 ? `${p}% smaller` : 'already as small as it gets';
};
const formatPicker = (keys, o, prop = 'fmt', onChange) => choice('fmt-' + prop, keys.map(k => ({ value: k, label: OUT[k].label, desc: OUT[k].desc })), o[prop], v => { o[prop] = v; onChange?.(v); });

/* ---------------- Compress video ---------------- */
const QUAL = { small: 'low', balanced: 'medium', high: 'high' };
function fitShort(w, hh, short) { // scale so the shorter side is at most `short`
  const k = short && Math.min(w, hh) > short ? short / Math.min(w, hh) : 1;
  return [even(w * k), even(hh * k)];
}
const compressVideo = mediaBatch({
  id: 'compress-video', icon: 'compress', name: 'Compress video', blurb: 'Shrink videos for email, WhatsApp or Discord.',
  keywords: 'reduce size smaller shrink mp4 discord email whatsapp', action: 'Compress video',
  note: 'Uses your device\'s video encoder. A one-minute 1080p clip usually takes under a minute.',
  async options(ctx, o) {
    Object.assign(o, { mode: 'quality', q: 'balanced', mb: 25, res: 1080, fmt: 'mp4', mute: false });
    const qPane = h('div', {}, field('Quality', select([['small', 'Smallest file'], ['balanced', 'Balanced (recommended)'], ['high', 'High quality']], o.q, v => (o.q = v))));
    const sPane = h('div', { hidden: true }, field('Fit under', select([['8', '8 MB (Discord free)'], ['10', '10 MB'], ['16', '16 MB (WhatsApp)'], ['25', '25 MB (email)'], ['50', '50 MB'], ['100', '100 MB']], '25', v => (o.mb = +v)), 'Each file is squeezed to this size. Very long videos may look blocky.'));
    ctx.side.append(
      choice('cv-mode', [{ value: 'quality', label: 'Pick a quality' }, { value: 'size', label: 'Hit a file size' }], o.mode, v => { o.mode = v; qPane.hidden = v !== 'quality'; sPane.hidden = v !== 'size'; }),
      qPane, sPane,
      field('Resolution', select([['0', 'Keep original'], ['1080', '1080p'], ['720', '720p'], ['480', '480p']], '1080', v => (o.res = +v)), 'Lower resolution makes the biggest difference.'),
      field('Format', select(['mp4', 'webm'].map(k => [k, OUT[k].label]), 'mp4', v => (o.fmt = v))),
      checkbox('Remove sound', o.mute, v => (o.mute = v)));
  },
  async process(m, o, { progress, alive }) {
    const { M, v } = m;
    let [w, hh] = fitShort(v.displayWidth, v.displayHeight, o.res);
    const aKbps = 96;
    let quality = new M.Quality(QUAL[o.q]), bitrate;
    if (o.mode === 'size') {
      const audioBits = m.a && !o.mute ? aKbps * 1000 * m.duration : 0;
      bitrate = Math.floor((o.mb * 8e6 * 0.94 - audioBits) / Math.max(1, m.duration));
      if (bitrate < 60e3) throw new Error(`"${m.file.name}" is too long to fit in ${o.mb} MB. Choose a bigger size or trim it first.`);
      // with very few bits, a smaller picture looks better than a blocky big one
      while (bitrate / (w * hh * 30) < 0.04 && Math.min(w, hh) > 360) [w, hh] = fitShort(w, hh, Math.round(Math.min(w, hh) * 0.75));
      quality = new M.Quality({ bitrate });
    }
    const codec = await M.getFirstEncodableVideoCodec(OUT[o.fmt].video, { width: w, height: hh, quality });
    if (!codec) throw new Error(`This browser can't create ${OUT[o.fmt].label} video. Try the other format.`);
    const blob = await run(m, o.fmt, {
      video: { width: w, height: hh, fit: 'fill', codec, quality, forceTranscode: true },
      audio: o.mute ? { discard: true } : await audioOpts(m, o.fmt, o.mode === 'size' ? { kbps: aKbps } : {}),
      progress, alive,
    });
    // never hand back something bigger than what came in
    if (blob.size >= m.file.size && containerFor(m.file) === o.fmt && o.mode === 'quality' && !o.mute) return { name: name(m.file, '-compressed', o.fmt), blob: m.file.slice(0, m.file.size, m.file.type) };
    return { name: name(m.file, '-compressed', o.fmt), blob };
  },
});

/* ---------------- Convert video ---------------- */
const convertVideo = mediaBatch({
  id: 'convert-video', icon: 'convert', name: 'Convert video', blurb: 'Turn MOV, MKV and WebM into MP4, or back again.',
  keywords: 'mov to mp4 mkv webm format change iphone', action: 'Convert video',
  async options(ctx, o) {
    o.fmt = 'mp4';
    const keys = ['mp4', 'webm', 'mov', 'mkv'].filter(usable);
    ctx.side.append(formatPicker(keys, o), h('p', { class: 'muted' }, 'When the video inside already suits the new format it is copied across untouched, which is instant and lossless.'));
  },
  async process(m, o, { progress, alive }) {
    const blob = await run(m, o.fmt, { video: {}, audio: await audioOpts(m, o.fmt), progress, alive });
    return { name: name(m.file, '', o.fmt), blob };
  },
});

/* ---------------- Mute ---------------- */
const muteVideo = mediaBatch({
  id: 'mute-video', icon: 'mute', name: 'Remove sound', blurb: 'Strip the audio track from a video.',
  keywords: 'mute silent audio remove sound', action: 'Remove sound',
  async options(ctx) { ctx.side.append(h('p', { class: 'muted' }, 'The picture is copied without re-encoding, so quality is unchanged and it is quick.')); },
  async process(m, o, { progress, alive }) {
    const k = containerFor(m.file);
    return { name: name(m.file, '-muted', k), blob: await run(m, k, { video: {}, audio: { discard: true }, progress, alive }) };
  },
});

/* ---------------- Extract audio ---------------- */
const extractAudio = mediaBatch({
  id: 'extract-audio', icon: 'music', name: 'Video to MP3', blurb: 'Save the soundtrack of a video as an audio file.',
  keywords: 'extract audio mp3 soundtrack music from video m4a', action: 'Save audio', requires: 'audio',
  async options(ctx, o, M) {
    const keys = await soundFormats(M);
    Object.assign(o, { fmt: keys[0] || 'mp3', kbps: 192 });
    const q = h('div', {}, field('Quality', kbpsSelect(o)));
    ctx.side.append(formatPicker(keys, o, 'fmt', v => (q.hidden = OUT[v].lossless)), q);
  },
  async process(m, o, { progress, alive }) {
    need(m, 'audio');
    return { name: name(m.file, '', o.fmt), blob: await run(m, o.fmt, { video: { discard: true }, audio: await audioOpts(m, o.fmt, { kbps: o.kbps, force: true }), progress, alive }) };
  },
});
const kbpsSelect = o => select([['96', '96 kbps (voice)'], ['128', '128 kbps'], ['192', '192 kbps (recommended)'], ['256', '256 kbps'], ['320', '320 kbps (best)']], String(o.kbps), v => (o.kbps = +v));

/* ---------------- Rotate ---------------- */
const rotateVideo = mediaBatch({
  id: 'rotate-video', icon: 'rotvid', name: 'Rotate video', blurb: 'Fix sideways or upside-down phone videos.',
  keywords: 'turn sideways flip mirror orientation portrait landscape', action: 'Rotate video',
  async options(ctx, o) {
    Object.assign(o, { rot: 90, flip: false, bake: false });
    ctx.side.append(
      field('Turn', select([['90', '90° clockwise'], ['270', '90° anticlockwise'], ['180', 'Upside down (180°)'], ['0', "Don't turn"]], '90', v => (o.rot = +v))),
      checkbox('Mirror left to right', o.flip, v => (o.flip = v)),
      checkbox('Re-encode so every player shows it turned', o.bake, v => (o.bake = v)),
      h('p', { class: 'muted' }, 'By default only the orientation tag is changed: instant and lossless. A few old players ignore that tag; tick the box above for those.'));
  },
  async process(m, o, { progress, alive }) {
    if (!o.rot && !o.flip) throw new Error('Choose a rotation or mirror.');
    const k = containerFor(m.file);
    const blob = await run(m, k, { video: { rotate: o.rot, flip: o.flip, allowTransformationMetadata: !o.bake, forceTranscode: o.bake, ...(o.bake ? { quality: new m.M.Quality('high') } : {}) }, audio: await audioOpts(m, k), progress, alive });
    return { name: name(m.file, '-rotated', k), blob };
  },
});

/* ---------------- Resize / reshape ---------------- */
const SHAPES = [['0', 'Keep shape'], ['1', 'Square 1:1 (Instagram)'], ['0.8', 'Portrait 4:5 (Instagram)'], ['0.5625', 'Vertical 9:16 (Reels, TikTok, Shorts)'], ['1.777778', 'Widescreen 16:9 (YouTube)']];
const resizeVideo = mediaBatch({
  id: 'resize-video', icon: 'resize', name: 'Resize video', blurb: 'Change resolution, or reshape for Reels, TikTok and YouTube.',
  keywords: 'resolution 720p 1080p scale square vertical 9:16 tiktok reels crop', action: 'Resize video',
  async options(ctx, o) {
    Object.assign(o, { shape: 0, size: 1080, fit: 'cover', fmt: 'mp4' });
    const fitWrap = h('div', { hidden: true }, choice('rv-fit', [{ value: 'cover', label: 'Crop to fill', desc: 'Trims the edges' }, { value: 'contain', label: 'Fit with bars', desc: 'Adds black bars' }], o.fit, v => (o.fit = v)));
    ctx.side.append(
      field('Shape', select(SHAPES, '0', v => { o.shape = +v; fitWrap.hidden = !o.shape; })), fitWrap,
      field('Size', select([['2160', '4K (2160p)'], ['1440', '1440p'], ['1080', '1080p'], ['720', '720p'], ['480', '480p'], ['360', '360p']], '1080', v => (o.size = +v)), 'The length of the shorter side.'),
      field('Format', select(['mp4', 'webm'].map(k => [k, OUT[k].label]), 'mp4', v => (o.fmt = v))));
  },
  async process(m, o, { progress, alive }) {
    const { M, v } = m;
    const r = o.shape || v.displayWidth / v.displayHeight;
    const w = even(r >= 1 ? o.size * r : o.size), hh = even(r >= 1 ? o.size : o.size / r);
    const quality = new M.Quality('high');
    const codec = await M.getFirstEncodableVideoCodec(OUT[o.fmt].video, { width: w, height: hh, quality });
    if (!codec) throw new Error(`This browser can't create ${w}×${hh} ${OUT[o.fmt].label} video. Try a smaller size.`);
    const blob = await run(m, o.fmt, { video: { width: w, height: hh, fit: o.shape ? o.fit : 'fill', codec, quality, forceTranscode: true }, audio: await audioOpts(m, o.fmt), progress, alive });
    return { name: name(m.file, `-${w}x${hh}`, o.fmt), blob };
  },
});

/* ---------------- Trim video ---------------- */
const trimVideo = {
  id: 'trim-video', cat: 'video', icon: 'scissors', name: 'Trim video', blurb: 'Cut the start and end off a clip.',
  keywords: 'cut clip shorten split start end', accept: VIDEO, pickLabel: 'Choose video', wideMain: true,
  async setup(ctx) {
    const m = await probe(ctx.files[0]); need(m, 'video');
    const pl = player(m);
    const slider = rangeSlider(m.duration, { onChange: (s, e, which) => pl.seek(which === 'start' ? s : Math.max(0, e - 0.04)) });
    pl.range = () => [slider.state.start, slider.state.end];
    pl.onTime = t => slider.playhead(t);
    ctx.main.append(info(m), h('div', { class: 'panel' }, pl.el, slider, h('div', { class: 'row' }, pl.btn)));
    const o = { exact: false, fmt: containerFor(m.file) };
    ctx.side.append(choice('tv-mode', [
      { value: 'fast', label: 'Fast and lossless', desc: 'Cuts at the nearest key frame, so it may start up to a couple of seconds early.' },
      { value: 'exact', label: 'Frame-exact', desc: 'Re-encodes the video. Slower.' },
    ], 'fast', v => (o.exact = v === 'exact')));
    ctx.setReady(true);
    ctx.action(async () => {
      const { start, end } = slider.state;
      const progress = p => ctx.progress(`Trimming… ${Math.round(p * 100)}%`, p);
      const opts = o.exact
        ? { video: { forceTranscode: true, quality: new m.M.Quality('high') }, audio: await audioOpts(m, o.fmt, { force: true, kbps: 192 }), copy: false }
        : { video: {}, audio: await audioOpts(m, o.fmt), copy: { shiftTolerance: Infinity } };
      const blob = await run(m, o.fmt, { ...opts, trim: { start, end }, progress, alive: ctx.alive });
      return [{ name: name(m.file, '-trimmed', o.fmt), blob }];
    }, 'Trim video');
  },
};

/* ---------------- Video to GIF ---------------- */
const videoToGif = {
  id: 'video-to-gif', cat: 'video', icon: 'gif', name: 'Video to GIF', blurb: 'Turn a moment of video into a looping GIF.',
  keywords: 'gif animation meme loop animated', accept: VIDEO, pickLabel: 'Choose video', wideMain: true,
  async setup(ctx) {
    const m = await probe(ctx.files[0]); need(m, 'video');
    const pl = player(m, { muted: true });
    const o = { fps: 12, width: 480, speed: 1 };
    const est = h('p', { class: 'muted' });
    const estimate = () => {
      const { start, end } = slider.state, n = Math.round((end - start) * o.fps / o.speed);
      const hh = Math.round(o.width * m.v.displayHeight / m.v.displayWidth);
      est.textContent = `${n} frames at ${o.width}×${hh}. Roughly ${fmtSize(n * o.width * hh * 0.35)}.`;
      ctx.setReady(n <= 1500, 'That is too many frames. Shorten the clip or lower the frame rate.');
    };
    const slider = rangeSlider(m.duration, { end: Math.min(m.duration, 4), onChange: (s, e, which) => { pl.seek(which === 'start' ? s : Math.max(0, e - 0.04)); estimate(); } });
    pl.range = () => [slider.state.start, slider.state.end];
    pl.onTime = t => slider.playhead(t);
    ctx.main.append(info(m), h('div', { class: 'panel' }, pl.el, slider, h('div', { class: 'row' }, pl.btn)));
    ctx.side.append(
      field('Width', select([['240', '240 px'], ['320', '320 px'], ['480', '480 px'], ['640', '640 px'], ['800', '800 px']], '480', v => { o.width = +v; estimate(); })),
      field('Smoothness', select([['8', '8 frames a second'], ['12', '12 frames a second'], ['15', '15 frames a second'], ['24', '24 frames a second']], '12', v => { o.fps = +v; estimate(); })),
      field('Speed', select([['0.5', 'Slow motion (0.5×)'], ['1', 'Normal'], ['1.5', '1.5×'], ['2', 'Double (2×)']], '1', v => { o.speed = +v; estimate(); })),
      est);
    estimate();
    ctx.action(async () => {
      const { GIFEncoder, quantize, applyPalette } = await lib('gifenc');
      const { start, end } = slider.state;
      const W = o.width, H = Math.max(2, Math.round(W * m.v.displayHeight / m.v.displayWidth));
      const step = o.speed / o.fps, n = Math.max(1, Math.round((end - start) / step));
      const times = Array.from({ length: n }, (_, i) => start + i * step);
      const sink = new m.M.CanvasSink(m.v, { width: W, height: H, fit: 'fill' });
      const c = canvas(W, H), g = c.getContext('2d', { willReadFrequently: true });
      const gif = GIFEncoder();
      const delay = Math.round(1000 / o.fps);
      let i = 0;
      for await (const fr of sink.canvasesAtTimestamps(times)) {
        if (!ctx.alive()) return null;
        if (fr) g.drawImage(fr.canvas, 0, 0, W, H);
        const px = g.getImageData(0, 0, W, H).data;
        const palette = quantize(px, 256);
        gif.writeFrame(applyPalette(px, palette), W, H, { palette, delay, repeat: 0 });
        if (++i % 4 === 0) ctx.progress(`Making frame ${i} of ${n}`, i / n);
      }
      gif.finish();
      return [{ name: baseName(m.file.name) + '.gif', blob: new Blob([gif.bytes()], { type: 'image/gif' }) }];
    }, 'Make GIF');
  },
};

/* ---------------- Audio: decode, render, encode ---------------- */
async function decodeAudio(file) {
  const ac = new OfflineAudioContext(2, 1, SR);
  try { return await ac.decodeAudioData(await file.arrayBuffer()); } catch { /* fall back to Mediabunny's demuxers */ }
  const m = await probe(file); need(m, 'audio');
  const sink = new m.M.AudioBufferSink(m.a);
  const parts = [];
  for await (const { buffer } of sink.buffers()) parts.push(buffer);
  if (!parts.length) throw new Error(`"${file.name}" has no sound that this browser can read.`);
  const ch = Math.min(2, parts[0].numberOfChannels), rate = parts[0].sampleRate;
  const len = parts.reduce((s, b) => s + b.length, 0);
  const joined = new AudioBuffer({ length: len, numberOfChannels: ch, sampleRate: rate });
  let at = 0;
  for (const b of parts) { for (let c = 0; c < ch; c++) joined.copyToChannel(b.getChannelData(Math.min(c, b.numberOfChannels - 1)), c, at); at += b.length; }
  if (rate === SR) return joined;
  const off = new OfflineAudioContext(ch, Math.ceil(len * SR / rate), SR); // resample
  const src = off.createBufferSource(); src.buffer = joined; src.connect(off.destination); src.start();
  return off.startRendering();
}
function normalize(buf, peakTo = 0.89) {
  let peak = 0;
  for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) { const v = Math.abs(d[i]); if (v > peak) peak = v; } }
  if (!peak) return buf;
  const k = peakTo / peak;
  for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) d[i] *= k; }
  return buf;
}
function limit(buf) { // keep volume boosts from clipping harshly
  for (let c = 0; c < buf.numberOfChannels; c++) { const d = buf.getChannelData(c); for (let i = 0; i < d.length; i++) { const v = d[i]; if (v > 0.98 || v < -0.98) d[i] = Math.tanh(v); } }
  return buf;
}
async function encodeBuffer(buf, key, kbps, progress) {
  const M = await lib('mediabunny');
  const F = OUT[key];
  const codec = await audioCodec(M, key, { channels: buf.numberOfChannels, kbps });
  if (!codec) throw new Error(`This browser can't create ${F.label} files.`);
  const output = new M.Output({ format: F.make(M), target: new M.BufferTarget() });
  const src = new M.AudioBufferSource({ codec, ...(F.lossless ? {} : { quality: new M.Quality({ bitrate: kbps * 1000 }) }) });
  output.addAudioTrack(src);
  await output.start();
  const step = SR * 4, ch = Math.min(2, buf.numberOfChannels);
  for (let i = 0; i < buf.length; i += step) {
    const n = Math.min(step, buf.length - i);
    const part = new AudioBuffer({ length: n, numberOfChannels: ch, sampleRate: buf.sampleRate });
    for (let c = 0; c < ch; c++) part.copyToChannel(buf.getChannelData(c).subarray(i, i + n), c);
    await src.add(part);
    progress?.(i / buf.length);
  }
  src.close();
  await output.finalize();
  return new Blob([output.target.buffer], { type: F.mime });
}
function waveform(buf, W = 1200, H = 96) {
  const c = canvas(W, H), g = c.getContext('2d');
  c.className = 'wave';
  const d0 = buf.getChannelData(0), d1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : d0;
  const per = Math.max(1, Math.floor(buf.length / W));
  const probeEl = h('span', { style: { color: 'var(--wave)' } }); document.body.append(probeEl);
  g.fillStyle = getComputedStyle(probeEl).color || '#3d8f77'; probeEl.remove();
  const peaks = new Float32Array(W);
  for (let x = 0; x < W; x++) {
    let peak = 0;
    for (let i = x * per, e = Math.min(buf.length, i + per); i < e; i += 4) { const v = Math.max(Math.abs(d0[i]), Math.abs(d1[i])); if (v > peak) peak = v; }
    peaks[x] = peak;
  }
  const top = Math.max(0.05, ...peaks); // scale so quiet recordings are still visible
  for (let x = 0; x < W; x++) { const hh = Math.max(1, peaks[x] / top * H * 0.9); g.fillRect(x, (H - hh) / 2, 1, hh); }
  return c;
}
/** Plays an AudioBuffer slice with gain, for previews. */
function bufferPlayer() {
  let ac = null, src = null, raf = 0;
  const api = { onTime: null, playing: false };
  api.stop = () => { if (src) { src.onended = null; try { src.stop(); } catch {} src = null; } cancelAnimationFrame(raf); api.playing = false; api.onChange?.(); };
  api.play = (buf, from, to, gain = 1) => {
    api.stop();
    ac ||= new AudioContext();
    ac.resume();
    src = ac.createBufferSource(); src.buffer = buf;
    const gn = ac.createGain(); gn.gain.value = gain;
    src.connect(gn).connect(ac.destination);
    const t0 = ac.currentTime;
    src.start(t0, from, to - from);
    src.onended = () => api.stop();
    api.playing = true; api.onChange?.();
    const tick = () => { api.onTime?.(from + ac.currentTime - t0); if (api.playing) raf = requestAnimationFrame(tick); };
    tick();
  };
  return api;
}
async function outputOptions(ctx, o) {
  const M = await lib('mediabunny');
  const keys = await soundFormats(M);
  Object.assign(o, { fmt: keys[0] || 'mp3', kbps: 192 });
  const q = h('div', {}, field('Quality', kbpsSelect(o)));
  ctx.side.append(h('h3', { class: 'side-sub' }, 'Save as'), formatPicker(keys, o, 'fmt', v => (q.hidden = OUT[v].lossless)), q);
}

/* ---------------- Cut audio ---------------- */
const trimAudio = {
  id: 'trim-audio', cat: 'audio', icon: 'scissors', name: 'Cut audio', blurb: 'Trim, fade, boost and make ringtones.',
  keywords: 'trim cut mp3 cutter ringtone fade volume louder boost normalize shorten', accept: AUDIO + ',' + VIDEO, pickLabel: 'Choose audio file', wideMain: true,
  async setup(ctx) {
    const f = ctx.files[0];
    ctx.main.append(h('p', { class: 'muted' }, 'Reading the sound…'));
    const buf = await decodeAudio(f);
    const dur = buf.duration;
    const o = { keep: true, fadeIn: 0, fadeOut: 0, vol: 1, norm: false };
    const bp = bufferPlayer();
    const slider = rangeSlider(dur, { background: waveform(buf), onChange: () => bp.stop() });
    bp.onTime = t => slider.playhead(t);
    const playBtn = h('button', { type: 'button', class: 'btn ghost play' });
    bp.onChange = () => playBtn.replaceChildren(bp.playing ? '❚❚ Stop' : '▶ Play selection');
    bp.onChange();
    playBtn.addEventListener('click', () => bp.playing ? bp.stop() : bp.play(buf, slider.state.start, slider.state.end, o.vol));
    ctx.main.replaceChildren(h('p', { class: 'media-info' }, h('b', {}, f.name), h('span', {}, fmtTime(dur, false)), h('span', {}, fmtSize(f.size))),
      h('div', { class: 'panel' }, slider, h('div', { class: 'row' }, playBtn)));
    const volLabel = h('b', {}, '100%');
    const secs = [['0', 'None'], ['0.5', '½ second'], ['1', '1 second'], ['2', '2 seconds'], ['3', '3 seconds'], ['5', '5 seconds']];
    ctx.side.append(
      choice('ta-keep', [{ value: 'keep', label: 'Keep the selection' }, { value: 'cut', label: 'Remove the selection', desc: 'Joins what is before and after it' }], 'keep', v => (o.keep = v === 'keep')),
      h('div', { class: 'two' }, field('Fade in', select(secs, '0', v => (o.fadeIn = +v))), field('Fade out', select(secs, '0', v => (o.fadeOut = +v)))),
      field(h('span', {}, 'Volume ', volLabel), h('input', { type: 'range', min: 0.1, max: 3, step: 0.05, value: 1, oninput: e => { o.vol = +e.target.value; volLabel.textContent = Math.round(o.vol * 100) + '%'; } })),
      checkbox('Normalise (make it as loud as possible without distortion)', o.norm, v => (o.norm = v)));
    await outputOptions(ctx, o);
    ctx.setReady(true);
    ctx.action(async () => {
      bp.stop();
      const { start, end } = slider.state;
      const segs = o.keep ? [[start, end]] : [[0, start], [end, dur]].filter(([a, b]) => b - a > 0.01);
      const total = segs.reduce((s, [a, b]) => s + b - a, 0);
      if (total < 0.05) throw new Error('Nothing would be left. Change the selection.');
      ctx.progress('Rendering…');
      const off = new OfflineAudioContext(buf.numberOfChannels, Math.ceil(total * SR), SR);
      const gain = off.createGain(); gain.connect(off.destination);
      gain.gain.setValueAtTime(o.fadeIn ? 0 : o.vol, 0);
      if (o.fadeIn) gain.gain.linearRampToValueAtTime(o.vol, Math.min(o.fadeIn, total));
      if (o.fadeOut) { gain.gain.setValueAtTime(o.vol, Math.max(o.fadeIn, total - o.fadeOut)); gain.gain.linearRampToValueAtTime(0, total); }
      let at = 0;
      for (const [a, b] of segs) { const s = off.createBufferSource(); s.buffer = buf; s.connect(gain); s.start(at, a, b - a); at += b - a; }
      let out = await off.startRendering();
      out = o.norm ? normalize(out) : o.vol > 1 ? limit(out) : out;
      const blob = await encodeBuffer(out, o.fmt, o.kbps, p => ctx.progress(`Saving… ${Math.round(p * 100)}%`, p));
      return [{ name: `${baseName(f.name)}-cut.${OUT[o.fmt].ext}`, blob }];
    }, 'Save audio');
  },
};

/* ---------------- Join audio ---------------- */
const joinAudio = {
  id: 'join-audio', cat: 'audio', icon: 'join', name: 'Join audio', blurb: 'Combine songs or recordings into one file.',
  keywords: 'merge combine concatenate mp3 joiner mix playlist', accept: AUDIO + ',' + VIDEO, multiple: true, multipleOnly: true, pickLabel: 'Choose audio files',
  async setup(ctx) {
    const files = ctx.files;
    const o = { gap: 0, xfade: 0, norm: false };
    const list = fileList(files, { onChange: () => ctx.setReady(files.length >= 2, 'Add at least two files.') });
    ctx.main.append(h('p', { class: 'lead' }, 'Drag to set the order. Files play one after the other.'), list,
      dropzone({ accept: AUDIO + ',' + VIDEO, multiple: true, compact: true, label: 'Add more files', hint: '', onFiles: fs => { files.push(...fs); list.redraw(); ctx.setReady(files.length >= 2); } }));
    ctx.side.append(
      field('Between files', select([['0', 'Nothing, straight on'], ['g1', '1 second of silence'], ['g2', '2 seconds of silence'], ['x2', 'Crossfade (2 seconds)'], ['x5', 'Crossfade (5 seconds)']], '0', v => { o.gap = v[0] === 'g' ? +v.slice(1) : 0; o.xfade = v[0] === 'x' ? +v.slice(1) : 0; })),
      checkbox('Even out the volume between files', o.norm, v => (o.norm = v)));
    await outputOptions(ctx, o);
    ctx.setReady(files.length >= 2, 'Add at least two files.');
    ctx.action(async () => {
      const bufs = [];
      for (const [i, f] of files.entries()) {
        ctx.progress(`Reading ${f.name}`, i / files.length * 0.5);
        const b = await decodeAudio(f);
        bufs.push(o.norm ? normalize(b) : b);
        if (!ctx.alive()) return null;
      }
      const ch = Math.max(...bufs.map(b => b.numberOfChannels));
      const starts = []; let t = 0;
      bufs.forEach((b, i) => { const x = i ? Math.min(o.xfade, b.duration / 2, bufs[i - 1].duration / 2) : 0; t = Math.max(0, t - x); starts.push(t); t += b.duration + o.gap; });
      const total = t - o.gap;
      ctx.progress('Joining…', 0.6);
      const off = new OfflineAudioContext(ch, Math.ceil(total * SR), SR);
      bufs.forEach((b, i) => {
        const s = off.createBufferSource(); s.buffer = b;
        const g = off.createGain(); s.connect(g).connect(off.destination);
        if (o.xfade) {
          const fin = i ? Math.min(o.xfade, b.duration / 2, bufs[i - 1].duration / 2) : 0;
          const fout = i < bufs.length - 1 ? Math.min(o.xfade, b.duration / 2, bufs[i + 1].duration / 2) : 0;
          const s0 = starts[i], s1 = s0 + b.duration;
          g.gain.setValueAtTime(fin ? 0 : 1, s0);
          if (fin) g.gain.linearRampToValueAtTime(1, s0 + fin);
          if (fout) { g.gain.setValueAtTime(1, s1 - fout); g.gain.linearRampToValueAtTime(0, s1); }
        }
        s.start(starts[i]);
      });
      const out = await off.startRendering();
      const blob = await encodeBuffer(out, o.fmt, o.kbps, p => ctx.progress(`Saving… ${Math.round(p * 100)}%`, 0.7 + p * 0.3));
      return [{ name: `joined.${OUT[o.fmt].ext}`, blob }];
    }, 'Join files');
  },
};

/* ---------------- Convert audio ---------------- */
const convertAudio = mediaBatch({
  id: 'convert-audio', cat: 'audio', icon: 'wave', name: 'Convert audio', blurb: 'Change WAV, M4A, FLAC, OGG and more into MP3 and others.',
  keywords: 'mp3 converter wav to mp3 m4a flac ogg opus format voice memo bitrate', accept: AUDIO, kind: 'audio', action: 'Convert audio',
  async options(ctx, o, M) {
    const keys = await soundFormats(M);
    Object.assign(o, { fmt: keys[0] || 'mp3', kbps: 192 });
    const q = h('div', {}, field('Quality', kbpsSelect(o), 'Lower numbers make smaller files.'));
    ctx.side.append(formatPicker(keys, o, 'fmt', v => (q.hidden = OUT[v].lossless)), q);
  },
  async process(m, o, { progress, alive }) {
    need(m, 'audio');
    return { name: name(m.file, '', o.fmt), blob: await run(m, o.fmt, { video: { discard: true }, audio: await audioOpts(m, o.fmt, { kbps: o.kbps, force: true }), progress, alive }) };
  },
});

export const tools = [compressVideo, convertVideo, trimVideo, videoToGif, extractAudio, muteVideo, rotateVideo, resizeVideo, convertAudio, trimAudio, joinAudio];

// shared with the recorder and the caption tools
export { probe, run, OUT, CODEC, audioOpts, decodeAudio, containerFor, info, need, player, SR, encodeBuffer, normalize };
