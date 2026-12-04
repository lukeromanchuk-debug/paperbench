// Image upscaling (Real-ESRGAN, realesr-general-x4v3) in a worker so the page stays responsive.
// Receives one tile at a time as RGB floats (channels first, 0–1) and returns it four times larger.
import * as ort from '../vendor/ort/ort.wasm.min.mjs';

const VENDOR = new URL('../vendor/', import.meta.url).href;
ort.env.wasm.wasmPaths = VENDOR + 'ort/';
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

let session = null;
self.onmessage = async ({ data }) => {
  const { id, px, w, h } = data;
  try {
    session ||= await ort.InferenceSession.create(VENDOR + 'models/realesrgan/realesr-general-x4v3.onnx', { executionProviders: ['wasm'] });
    const out = await session.run({ input: new ort.Tensor('float32', px, [1, 3, h, w]) });
    const y = out.output.data;
    postMessage({ id, out: y }, [y.buffer]);
  } catch (e) {
    postMessage({ id, error: e?.message || String(e) });
  }
};
