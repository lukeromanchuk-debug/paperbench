// Text to speech (Supertonic 3) in a worker so the page stays responsive.
// Pipeline after Supertone's MIT-licensed reference code: duration predictor → text encoder →
// a few flow-matching steps over a noise latent → vocoder. One sentence group per request.
import * as ort from '../vendor/ort/ort.wasm.min.mjs';

const VENDOR = new URL('../vendor/', import.meta.url).href;
const DIR = VENDOR + 'models/supertonic-3/';
ort.env.wasm.wasmPaths = VENDOR + 'ort/';
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

// Each model and the weight files it reads (weights are stored separately to keep every file small).
const MODELS = {
  duration_predictor: ['duration_predictor.onnx_data'],
  text_encoder: ['text_encoder.onnx_data'],
  vector_estimator: ['vector_estimator.onnx_data', 'vector_estimator.onnx_data_1'],
  vocoder: ['vocoder.onnx_data', 'vocoder.onnx_data_1'],
};
let loading = null, cfg, indexer, S = {};
const voices = new Map();

/** `given` maps file names to ArrayBuffers the page already downloaded; anything missing is fetched here. */
function load(given = {}) {
  return loading ||= (async () => {
    const get = async n => {
      if (given[n]) return new Uint8Array(given[n]);
      const res = await fetch(DIR + 'onnx/' + n);
      if (!res.ok) throw new Error('The voice model is missing (' + n + ').');
      return new Uint8Array(await res.arrayBuffer());
    };
    [cfg, indexer] = await Promise.all([fetch(DIR + 'onnx/tts.json').then(r => r.json()), fetch(DIR + 'onnx/unicode_indexer.json').then(r => r.json())]);
    // sessions are built one at a time, which keeps peak memory down
    for (const [name, data] of Object.entries(MODELS)) {
      const [graph, ...weights] = await Promise.all([get(name + '.onnx'), ...data.map(get)]);
      for (const n of [name + '.onnx', ...data]) delete given[n];
      S[name] = await ort.InferenceSession.create(graph, {
        executionProviders: ['wasm'], graphOptimizationLevel: 'all',
        extra: { session: { disable_quant_qdq: '1' } }, // fold the int8 weights back to float once, at load
        externalData: data.map((path, i) => ({ path, data: weights[i] })),
      });
    }
  })().catch(e => { loading = null; throw e; });
}

async function voice(id) {
  if (!voices.has(id)) {
    const res = await fetch(DIR + 'voices/' + id + '.bin');
    if (!res.ok) throw new Error('That voice is missing.');
    const f = new Float32Array(await res.arrayBuffer());
    voices.set(id, { ttl: new ort.Tensor('float32', f.slice(0, 50 * 256), [1, 50, 256]), dp: new ort.Tensor('float32', f.slice(50 * 256), [1, 8, 16]) });
  }
  return voices.get(id);
}

function textIds(text) {
  const ids = [];
  for (const ch of text) { const c = ch.codePointAt(0); const v = c < indexer.length ? indexer[c] : -1; if (v >= 0) ids.push(v); }
  return ids;
}

// Standard normal noise (Box–Muller).
function noise(n) {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i += 2) {
    const u1 = Math.max(1e-7, Math.random()), u2 = Math.random(), r = Math.sqrt(-2 * Math.log(u1));
    a[i] = r * Math.cos(2 * Math.PI * u2);
    if (i + 1 < n) a[i + 1] = r * Math.sin(2 * Math.PI * u2);
  }
  return a;
}

async function speak({ text, voice: vid, steps, speed }) {
  await load();
  const st = await voice(vid);
  const ids = textIds(text);
  if (!ids.length) return new Float32Array(0);
  const T = ids.length;
  const idT = new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, T]);
  const maskT = new ort.Tensor('float32', new Float32Array(T).fill(1), [1, 1, T]);
  const tm = [performance.now()];
  const { duration } = await S.duration_predictor.run({ text_ids: idT, style_dp: st.dp, text_mask: maskT });
  const secs = duration.data[0] / speed;
  const { text_emb } = await S.text_encoder.run({ text_ids: idT, style_ttl: st.ttl, text_mask: maskT });
  tm.push(performance.now());
  const sr = cfg.ae.sample_rate, chunk = cfg.ae.base_chunk_size * cfg.ttl.chunk_compress_factor;
  const dim = cfg.ttl.latent_dim * cfg.ttl.chunk_compress_factor;
  const wavLen = Math.max(1, Math.floor(secs * sr)), L = Math.ceil(wavLen / chunk);
  let x = new ort.Tensor('float32', noise(dim * L), [1, dim, L]);
  const lm = new ort.Tensor('float32', new Float32Array(L).fill(1), [1, 1, L]);
  const total = new ort.Tensor('float32', new Float32Array([steps]), [1]);
  for (let s = 0; s < steps; s++) {
    const out = await S.vector_estimator.run({
      noisy_latent: x, text_emb, style_ttl: st.ttl, latent_mask: lm, text_mask: maskT,
      current_step: new ort.Tensor('float32', new Float32Array([s]), [1]), total_step: total,
    });
    x = out.denoised_latent;
  }
  tm.push(performance.now());
  const { wav_tts } = await S.vocoder.run({ latent: x });
  tm.push(performance.now());
  self.lastTimes = tm.slice(1).map((t, i) => Math.round(t - tm[i]));
  return wav_tts.data.slice(0, Math.min(wavLen, wav_tts.data.length));
}

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    if (type === 'load') { await load(data.files); postMessage({ id, type: 'ready' }); return; }
    const t0 = performance.now();
    const wav = await speak(data);
    postMessage({ id, type: 'audio', wav, sr: cfg.ae.sample_rate, ms: performance.now() - t0, times: self.lastTimes }, [wav.buffer]);
  } catch (e) {
    postMessage({ id, type: 'error', error: e?.message || String(e) });
  }
};
