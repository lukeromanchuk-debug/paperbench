// Speech recognition (OpenAI Whisper, base model) running in a worker so the page stays responsive.
// The model files live in vendor/models; if they weren't uploaded with the site, they are fetched once
// from huggingface.co and kept in the browser's cache. The audio itself never leaves the device.
import { pipeline, env, Tensor } from '../vendor/whisper/transformers.min.js';

const VENDOR = new URL('../vendor/', import.meta.url).href;
env.localModelPath = new URL('models/', VENDOR).pathname; // a plain path: transformers.js treats full URLs as remote
env.allowLocalModels = true;
env.allowRemoteModels = true;
env.backends.onnx.wasm.wasmPaths = VENDOR + 'whisper/';
env.backends.onnx.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

const MODEL = 'onnx-community/whisper-base';
let asr = null;
async function load() {
  if (asr) return asr;
  const files = {};
  asr = await pipeline('automatic-speech-recognition', MODEL, {
    dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    device: 'wasm',
    progress_callback: p => {
      if (p.status !== 'progress' || !p.total) return;
      files[p.file] = [p.loaded, p.total];
      const all = Object.values(files);
      postMessage({ type: 'load', loaded: all.reduce((s, x) => s + x[0], 0), total: all.reduce((s, x) => s + x[1], 0) });
    },
  });
  return asr;
}

// transformers.js assumes English when no language is given, so the language is found the way Whisper
// itself does it: after the start token, which language token does the model think comes next?
async function detectLanguage(pipe, audio) {
  const { input_features } = await pipe.processor(audio);
  const gc = pipe.model.generation_config;
  const start = new Tensor('int64', BigInt64Array.from([BigInt(gc.decoder_start_token_id)]), [1, 1]);
  const { logits } = await pipe.model({ input_features, decoder_input_ids: start });
  const V = logits.dims.at(-1), at = logits.data.length - V;
  let best = 'en', top = -Infinity;
  for (const [tok, id] of Object.entries(gc.lang_to_id)) if (logits.data[at + id] > top) { top = logits.data[at + id]; best = tok.slice(2, -2); }
  return best;
}

self.onmessage = async ({ data }) => {
  if (data.type !== 'run') return;
  try {
    const pipe = await load();
    postMessage({ type: 'ready' });
    const { audio, segments, task } = data;
    let { language } = data;
    if (!language) {
      const [a, b] = segments[0];
      language = await detectLanguage(pipe, audio.subarray(a, Math.min(b, a + 30 * 16000)));
      postMessage({ type: 'language', language });
    }
    for (const [i, [a, b]] of segments.entries()) {
      const opts = { return_timestamps: true, task: task || 'transcribe', language };
      const out = await pipe(audio.subarray(a, b), opts);
      const len = (b - a) / 16000;
      const chunks = (out.chunks?.length ? out.chunks : [{ timestamp: [0, len], text: out.text }])
        .map(c => ({ start: c.timestamp[0] ?? 0, end: c.timestamp[1] ?? len, text: c.text }));
      postMessage({ type: 'segment', i, offset: a / 16000, len, chunks });
    }
    postMessage({ type: 'done' });
  } catch (e) {
    postMessage({ type: 'error', message: e?.message || String(e) });
  }
};
