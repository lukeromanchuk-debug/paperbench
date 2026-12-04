// Screen, camera and voice recorder. Uses the browser's own screen sharing and MediaRecorder,
// then tidies the file with Mediabunny so it seeks properly in every player. Nothing leaves the device.
import { h, toast, sleep } from '../core.js';
import { field, select, checkbox, choice, fmtTime, svg } from '../ui.js';
import { probe, run, OUT, audioOpts } from './media.js';

const md = navigator.mediaDevices;
const hasDisplay = !!md?.getDisplayMedia;
// putting the camera bubble on the screen needs frame-by-frame access, which keeps working when this tab is in the background
const canBubble = typeof MediaStreamTrackProcessor === 'function' && typeof MediaStreamTrackGenerator === 'function' && typeof VideoFrame === 'function';
const even = n => Math.max(2, Math.round(n / 2) * 2);

const state = { mode: hasDisplay ? (canBubble ? 'both' : 'screen') : 'camera', mic: 'default', cam: '', sysAudio: true, pos: 'br', size: 'm', shape: 'circle', countdown: true, vfmt: 'mp4', afmt: 'mp3', fps: 30 };

/* ---------------- capture ---------------- */
function friendly(e, what) {
  if (e?.name === 'NotAllowedError') return `${what} access was blocked. Allow it from the icon in your browser's address bar, then try again.`;
  if (e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError') return `No ${what.toLowerCase()} was found. Plug one in or choose another in the options.`;
  if (e?.name === 'NotReadableError') return `Your ${what.toLowerCase()} is being used by another app. Close that app and try again.`;
  return `The ${what.toLowerCase()} could not be started. ${e?.message || ''}`.trim();
}
async function acquire(o) {
  const got = { display: null, cam: null, mic: null };
  const stopAll = () => Object.values(got).forEach(s => s?.getTracks().forEach(t => t.stop()));
  try {
    if (o.mode === 'screen' || o.mode === 'both') {
      try {
        got.display = await md.getDisplayMedia({
          video: { frameRate: { ideal: o.fps, max: o.fps }, width: { max: 1920 }, height: { max: 1080 } },
          audio: o.sysAudio ? { suppressLocalAudioPlayback: false } : false,
          selfBrowserSurface: 'exclude', surfaceSwitching: 'include', systemAudio: 'include',
        });
      } catch (e) {
        if (e?.name === 'NotAllowedError' || e?.name === 'AbortError') return null; // picker cancelled
        throw new Error('Screen sharing could not start. ' + (e?.message || ''));
      }
    }
    if (o.mode === 'both' || o.mode === 'camera') {
      try { got.cam = await md.getUserMedia({ video: { deviceId: o.cam ? { exact: o.cam } : undefined, width: { ideal: o.mode === 'camera' ? 1920 : 1280 }, height: { ideal: o.mode === 'camera' ? 1080 : 720 }, frameRate: { ideal: 30 } } }); }
      catch (e) { throw new Error(friendly(e, 'Camera')); }
    }
    if (o.mic !== 'none') {
      try { got.mic = await md.getUserMedia({ audio: { deviceId: o.mic !== 'default' ? { exact: o.mic } : undefined, echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
      catch (e) {
        if (o.mode === 'audio') throw new Error(friendly(e, 'Microphone'));
        toast('No microphone, so the recording will have no voice. ' + friendly(e, 'Microphone'), 'err');
      }
    }
    return { ...got, stopAll };
  } catch (e) { stopAll(); throw e; }
}

/** Mixes several audio tracks into one. */
function mix(tracks) {
  if (tracks.length < 2) return { track: tracks[0] || null, close() {} };
  const ac = new AudioContext(), dest = ac.createMediaStreamDestination();
  for (const t of tracks) ac.createMediaStreamSource(new MediaStream([t])).connect(dest);
  return { track: dest.stream.getAudioTracks()[0], close: () => ac.close() };
}

/** Draws the camera into a bubble on each screen frame. Frame streams keep flowing when the tab is hidden, unlike timers. */
function composite(screenTrack, camTrack, o) {
  const gen = new MediaStreamTrackGenerator({ kind: 'video' });
  const writer = gen.writable.getWriter();
  const sr = new MediaStreamTrackProcessor({ track: screenTrack }).readable.getReader();
  const cr = new MediaStreamTrackProcessor({ track: camTrack }).readable.getReader();
  let screen = null, cam = null, stopped = false, busy = false, c = null, g = null, lastTs = 0, lastAt = 0;
  const gap = 1000 / (o.fps + 2);
  const compose = async force => {
    if (busy || stopped || !screen) return;
    const now = performance.now();
    if (!force && now - lastAt < gap) return;
    busy = true; lastAt = now;
    try {
      const W = even(screen.displayWidth), H = even(screen.displayHeight);
      if (!c || c.width !== W || c.height !== H) { c = new OffscreenCanvas(W, H); g = c.getContext('2d'); }
      g.drawImage(screen, 0, 0, W, H);
      if (cam) drawBubble(g, cam, W, H, o);
      lastTs = Math.max(lastTs + 1, Math.round(now * 1000));
      await writer.write(new VideoFrame(c, { timestamp: lastTs }));
    } catch (e) { if (!stopped) console.warn(e); } finally { busy = false; }
  };
  const pump = async (reader, take) => { try { for (;;) { const { value, done } = await reader.read(); if (done) break; take(value); } } catch {} };
  pump(sr, f => { screen?.close(); screen = f; compose(true); });
  pump(cr, f => { cam?.close(); cam = f; compose(false); });
  return {
    track: gen,
    stop() { stopped = true; sr.cancel().catch(() => {}); cr.cancel().catch(() => {}); screen?.close(); cam?.close(); writer.close().catch(() => {}); gen.stop(); },
  };
}
function drawBubble(g, cam, W, H, o) {
  const base = Math.min(W, H), S = Math.round(base * { s: 0.2, m: 0.28, l: 0.38 }[o.size]), m = Math.round(base * 0.035);
  const x = o.pos.endsWith('l') ? m : W - S - m, y = o.pos.startsWith('t') ? m : H - S - m;
  const shape = () => { g.beginPath(); if (o.shape === 'circle') g.arc(x + S / 2, y + S / 2, S / 2, 0, Math.PI * 2); else g.roundRect(x, y, S, S, S * 0.16); };
  const cw = cam.displayWidth, ch = cam.displayHeight, side = Math.min(cw, ch);
  g.save(); shape(); g.clip();
  g.translate(x + S, y); g.scale(-1, 1); // mirrored, like looking in a mirror
  g.drawImage(cam, (cw - side) / 2, (ch - side) / 2, side, side, 0, 0, S, S);
  g.restore();
  g.save(); shape(); g.lineWidth = Math.max(2, S * 0.022); g.strokeStyle = 'rgba(255,255,255,.92)'; g.stroke(); g.restore();
}

function pickMime(kind, fmt) {
  const list = kind === 'audio'
    ? ['audio/webm;codecs=opus', 'audio/mp4', 'audio/webm', 'audio/ogg;codecs=opus']
    : fmt === 'mp4'
      ? ['video/mp4;codecs=avc1.640028,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4;codecs=avc1,opus', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm']
      : ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'];
  return list.find(t => MediaRecorder.isTypeSupported(t)) || '';
}

/** Rewrites the raw recording so it has a duration and seeks properly; converts it when another format was asked for. */
async function finish(raw, kind, o, progress, alive) {
  const recExt = /mp4/.test(raw.type) ? (kind === 'audio' ? 'm4a' : 'mp4') : 'webm';
  const key = kind === 'audio' ? (o.afmt === 'mp3' ? 'mp3' : 'weba') : o.vfmt;
  try {
    const file = new File([raw], 'recording.' + recExt, { type: raw.type });
    const m = await probe(file);
    let video;
    if (kind === 'audio') video = { discard: true };
    else if (m.v && !OUT[key].video.includes(m.v.codec)) {
      const codec = await m.M.getFirstEncodableVideoCodec(OUT[key].video, { width: m.v.displayWidth, height: m.v.displayHeight });
      if (!codec) throw new Error('no encoder');
      video = { codec, forceTranscode: true, quality: new m.M.Quality('high') };
    } else video = {};
    const audio = m.a ? await audioOpts(m, key, kind === 'audio' && key === 'mp3' ? { kbps: 160, force: true } : {}) : undefined;
    return { blob: await run(m, key, { video, audio, progress, alive }), ext: OUT[key].ext };
  } catch (e) {
    if (e.message === 'Cancelled') throw e;
    console.warn('tidy-up failed, keeping the raw recording', e);
    return { blob: raw, ext: recExt, raw: true };
  }
}

/* ---------------- the tool ---------------- */
const recorder = {
  id: 'screen-recorder', cat: 'record', icon: 'record', name: 'Screen recorder', blurb: 'Record your screen, camera and voice. No time limit.',
  keywords: 'screen record capture loom webcam camera video message tutorial demo voice recorder microphone dictaphone', localOnly: true,
  noFiles: true, wideMain: true, again: 'Record another', action: 'Start recording',
  async setup(ctx) {
    if (!md?.getUserMedia || typeof MediaRecorder !== 'function') {
      ctx.main.append(h('div', { class: 'panel' }, h('h3', {}, 'This browser can\'t record'), h('p', {}, 'Open this page in a recent Chrome, Edge, Firefox or Safari.')));
      ctx.setReady(false, 'Recording isn\'t available in this browser.');
      return;
    }
    const o = state;
    if (!window.isSecureContext) ctx.setReady(false, 'Recording only works when the page is opened over https.');

    /* stage */
    const video = h('video', { class: 'vid', muted: true, playsinline: true, autoplay: true, hidden: true });
    video.muted = true;
    const meter = h('canvas', { class: 'rec-meter', width: 600, height: 80, hidden: true });
    const idle = h('div', { class: 'rec-idle' }, svg('<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4" fill="currentColor"/>', 54),
      h('p', {}, h('b', {}, 'Ready when you are.')), h('p', { class: 'muted rec-idle-hint' }));
    const count = h('div', { class: 'rec-count', hidden: true });
    const stage = h('div', { class: 'rec-stage' }, idle, video, meter, count);
    const clock = h('span', { class: 'rec-clock' }, '0:00');
    const dot = h('span', { class: 'rec-dot' });
    const pauseBtn = h('button', { type: 'button', class: 'btn ghost' }, '❚❚ Pause');
    const stopBtn = h('button', { type: 'button', class: 'btn primary rec-stop' }, '■ Stop and save');
    const bar = h('div', { class: 'rec-bar', hidden: true }, h('span', { class: 'rec-live' }, dot, clock), pauseBtn, stopBtn);
    const tips = h('ul', { class: 'rec-tips muted' });
    ctx.main.append(h('div', { class: 'panel rec-panel' }, stage, bar), tips);

    /* options */
    const micSel = h('select', { class: 'input', onchange: e => (o.mic = e.target.value) });
    const camSel = h('select', { class: 'input', onchange: e => (o.cam = e.target.value) });
    const fillDevices = async () => {
      const list = await md.enumerateDevices().catch(() => []);
      const opts = (kind, extra) => [...extra, ...list.filter(d => d.kind === kind && d.deviceId && d.deviceId !== 'default').map((d, i) => [d.deviceId, d.label || `${kind === 'audioinput' ? 'Microphone' : 'Camera'} ${i + 1}`])];
      const put = (sel, items, cur) => { sel.replaceChildren(...items.map(([v, t]) => h('option', { value: v, selected: v === cur }, t))); if (!items.some(([v]) => v === cur)) sel.value = items[0]?.[0] ?? ''; };
      put(micSel, opts('audioinput', [['default', 'Default microphone'], ['none', 'No microphone']]), o.mic);
      put(camSel, opts('videoinput', [['', 'Default camera']]), o.cam);
    };
    await fillDevices();
    md.addEventListener?.('devicechange', fillDevices);
    const sysWrap = h('div', {}, checkbox('Include sound from the screen', o.sysAudio, v => (o.sysAudio = v)),
      h('p', { class: 'muted small' }, 'For a video or a call in a browser tab, share that tab and tick "Share tab audio" when asked.'));
    const camWrap = h('div', {}, field('Camera', camSel));
    const bubbleWrap = h('div', {},
      h('div', { class: 'two' },
        field('Bubble corner', select([['br', 'Bottom right'], ['bl', 'Bottom left'], ['tr', 'Top right'], ['tl', 'Top left']], o.pos, v => (o.pos = v))),
        field('Bubble size', select([['s', 'Small'], ['m', 'Medium'], ['l', 'Large']], o.size, v => (o.size = v)))),
      field('Bubble shape', select([['circle', 'Circle'], ['square', 'Rounded square']], o.shape, v => (o.shape = v)), 'You can change these while recording.'));
    const vfmtWrap = h('div', {}, field('Save as', select([['mp4', 'MP4 (plays everywhere)'], ['webm', 'WebM']], o.vfmt, v => (o.vfmt = v))),
      field('Smoothness', select([['30', '30 frames a second'], ['60', '60 frames a second (games, scrolling)']], String(o.fps), v => (o.fps = +v))));
    const afmtWrap = h('div', {}, field('Save as', select([['mp3', 'MP3 (plays everywhere)'], ['webm', 'WebM audio (smaller)']], o.afmt, v => (o.afmt = v))));
    const TIPS = {
      screen: ['Your browser will ask what to share: a tab, a window or the whole screen.', 'Recording carries on while you use other apps or tabs. Come back here, or use the browser\'s "Stop sharing" button, to finish.'],
      both: ['Your browser will ask what to share, then for your camera.', 'Recording carries on while you use other apps or tabs. Come back here, or use the browser\'s "Stop sharing" button, to finish.'],
      camera: ['Your browser will ask to use your camera and microphone.', 'Allow it once and it won\'t ask again on this site.'],
      audio: ['Your browser will ask to use your microphone.', 'Keep this tab open while recording. Phones may pause recording when the screen locks.'],
    };
    const sync = () => {
      const scr = o.mode === 'screen' || o.mode === 'both';
      sysWrap.hidden = !scr; camWrap.hidden = !(o.mode === 'both' || o.mode === 'camera'); bubbleWrap.hidden = o.mode !== 'both';
      vfmtWrap.hidden = o.mode === 'audio'; afmtWrap.hidden = o.mode !== 'audio';
      tips.replaceChildren(...TIPS[o.mode].map(t => h('li', {}, t)), h('li', {}, 'Nothing is uploaded. The recording is made and saved on this device.'));
      idle.querySelector('.rec-idle-hint').textContent = o.mode === 'audio' ? 'Press Start recording to record your voice.' : 'Press Start recording. ' + TIPS[o.mode][0];
    };
    ctx.side.append(
      h('h3', { class: 'side-sub' }, 'What to record'),
      choice('rec-mode', MODES(), o.mode, v => { o.mode = v; sync(); }),
      camWrap, bubbleWrap,
      field('Microphone', micSel), sysWrap,
      checkbox('Count down 3 seconds before starting', o.countdown, v => (o.countdown = v)),
      vfmtWrap, afmtWrap);
    sync();

    ctx.action(async () => {
      const kind = o.mode === 'audio' ? 'audio' : 'video';
      const got = await acquire(o);
      if (!got) return null;
      fillDevices();
      const extras = [];
      let vTrack = null;
      if (o.mode === 'screen') vTrack = got.display.getVideoTracks()[0];
      else if (o.mode === 'camera') vTrack = got.cam.getVideoTracks()[0];
      else if (o.mode === 'both') { const comp = composite(got.display.getVideoTracks()[0], got.cam.getVideoTracks()[0], o); extras.push(() => comp.stop()); vTrack = comp.track; }
      const audioTracks = [...(got.display?.getAudioTracks() || []), ...(got.mic?.getAudioTracks() || [])];
      const mixed = mix(audioTracks); extras.push(() => mixed.close());
      if (o.sysAudio && got.display && !got.display.getAudioTracks().length && (o.mode === 'screen' || o.mode === 'both')) toast('No sound from the screen is being recorded. To include it, share a tab and tick "Share tab audio".');
      if (kind === 'audio' && !mixed.track) { got.stopAll(); throw new Error('No microphone is selected.'); }
      const stream = new MediaStream([vTrack, mixed.track].filter(Boolean));
      const cleanup = () => { extras.forEach(f => { try { f(); } catch {} }); got.stopAll(); stream.getTracks().forEach(t => t.stop()); video.srcObject = null; };

      // live view
      idle.hidden = true;
      let meterStop = () => {};
      if (vTrack) { video.hidden = false; video.classList.toggle('mirror', o.mode === 'camera'); video.srcObject = new MediaStream([vTrack]); video.play().catch(() => {}); }
      if (mixed.track) meterStop = levelMeter(meter, mixed.track, kind === 'audio');

      if (o.countdown) {
        count.hidden = false;
        for (const n of [3, 2, 1]) { count.textContent = n; await sleep(1000); if (!ctx.alive()) { cleanup(); meterStop(); return null; } }
        count.hidden = true;
      }

      const mime = pickMime(kind, o.vfmt);
      const big = o.mode === 'camera' ? 4e6 : 6e6;
      const rec = new MediaRecorder(stream, { mimeType: mime || undefined, ...(kind === 'video' ? { videoBitsPerSecond: o.fps > 30 ? big * 1.5 : big } : {}), audioBitsPerSecond: 160000 });
      const chunks = [];
      rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
      let elapsed = 0, since = performance.now(), timer = 0;
      const total = () => elapsed + (rec.state === 'recording' ? performance.now() - since : 0);
      const title = document.title;
      const tick = () => {
        const t = fmtTime(total() / 1000, false);
        clock.textContent = t;
        ctx.progress(rec.state === 'paused' ? `Paused at ${t}` : `Recording · ${t}`);
        document.title = (rec.state === 'paused' ? '❚❚ ' : '● ') + t + ' · Recording';
      };
      const stopped = new Promise(res => { rec.onstop = res; });
      const stop = () => {
        if (rec.state === 'recording') { elapsed += performance.now() - since; since = performance.now(); }
        if (rec.state !== 'inactive') rec.stop();
      };
      pauseBtn.onclick = () => {
        if (rec.state === 'recording') { rec.pause(); elapsed += performance.now() - since; pauseBtn.textContent = '● Resume'; bar.classList.add('paused'); }
        else if (rec.state === 'paused') { rec.resume(); since = performance.now(); pauseBtn.textContent = '❚❚ Pause'; bar.classList.remove('paused'); }
        tick();
      };
      stopBtn.onclick = stop;
      stream.getTracks().forEach(t => t.addEventListener('ended', stop));
      got.display?.getVideoTracks()[0]?.addEventListener('ended', stop);
      got.cam?.getVideoTracks()[0]?.addEventListener('ended', stop);
      const guard = e => { e.preventDefault(); e.returnValue = ''; };
      window.addEventListener('beforeunload', guard);
      const watch = setInterval(() => { if (!ctx.alive()) stop(); }, 500);
      rec.start(1000);
      since = performance.now();
      bar.hidden = false; pauseBtn.textContent = '❚❚ Pause'; bar.classList.remove('paused');
      tick(); timer = setInterval(tick, 250);

      await stopped;
      const seconds = elapsed / 1000;
      clearInterval(timer); clearInterval(watch);
      window.removeEventListener('beforeunload', guard);
      document.title = title;
      meterStop(); cleanup();
      bar.hidden = true; video.hidden = true; meter.hidden = true; idle.hidden = false;
      if (!ctx.alive()) return null;
      if (!chunks.length) throw new Error('Nothing was recorded. Try again.');
      const raw = new Blob(chunks, { type: (rec.mimeType || mime || chunks[0].type || 'video/webm').split(';')[0] });

      ctx.progress('Finishing the file…', 0);
      const out = await finish(raw, kind, o, p => ctx.progress(`Finishing the file… ${Math.round(p * 100)}%`, p), ctx.alive);
      const d = new Date(), pad = n => String(n).padStart(2, '0');
      const name = `${kind === 'audio' ? 'voice' : 'recording'}-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.${out.ext}`;
      const url = URL.createObjectURL(out.blob);
      const preview = h('div', { class: 'player rec-result' + (kind === 'audio' ? ' audio' : '') }, h(kind === 'audio' ? 'audio' : 'video', { src: url, controls: true, playsinline: true, class: 'vid', preload: 'metadata' }));
      return {
        files: [{ name, blob: out.blob }], preview,
        title: kind === 'audio' ? 'Your voice recording is ready' : 'Your recording is ready',
        note: `${fmtTime(seconds, false)} long.` + (out.raw ? ' Saved as recorded; some players may not let you skip around in it.' : '') + (kind === 'video' ? ' Trim the start and end below before sharing, if you like.' : ''),
      };
    }, 'Start recording');
  },
};
const MODES = () => [
  hasDisplay && { value: 'screen', label: 'Screen', desc: 'A browser tab, a window or your whole screen' },
  hasDisplay && canBubble && { value: 'both', label: 'Screen and camera', desc: 'Your face in a bubble in the corner' },
  { value: 'camera', label: 'Camera', desc: 'Just you, from your webcam' },
  { value: 'audio', label: 'Voice only', desc: 'Sound from your microphone' },
].filter(Boolean);

/** Live input level, so people can see their microphone is working. */
function levelMeter(cv, track, show) {
  const ac = new AudioContext(), an = ac.createAnalyser();
  an.fftSize = 1024;
  ac.createMediaStreamSource(new MediaStream([track])).connect(an);
  const data = new Float32Array(an.fftSize), g = cv.getContext('2d'), hist = new Array(60).fill(0);
  cv.hidden = !show;
  const probeEl = h('span', { style: { color: 'var(--wave)' } }); document.body.append(probeEl);
  const colour = getComputedStyle(probeEl).color || '#3d8f77'; probeEl.remove();
  let raf = 0, alive = true;
  const draw = () => {
    if (!alive) return;
    an.getFloatTimeDomainData(data);
    let peak = 0; for (const v of data) peak = Math.max(peak, Math.abs(v));
    hist.push(Math.min(1, peak * 1.6)); hist.shift();
    g.clearRect(0, 0, cv.width, cv.height); g.fillStyle = colour;
    const w = cv.width / hist.length;
    hist.forEach((v, i) => { const hh = Math.max(3, v * cv.height); g.fillRect(i * w + 1, (cv.height - hh) / 2, w - 2, hh); });
    raf = requestAnimationFrame(draw);
  };
  draw();
  return () => { alive = false; cancelAnimationFrame(raf); ac.close(); };
}

export const tools = [recorder];
