// Face and licence-plate detection (YuNet and an open YOLOv9 plate model) in a worker so the page stays responsive.
// Receives one 640×640 square at a time as floats (channels first) and returns the raw model outputs.
import * as ort from '../vendor/ort/ort.wasm.min.mjs';

const VENDOR = new URL('../vendor/', import.meta.url).href;
ort.env.wasm.wasmPaths = VENDOR + 'ort/';
ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;

const FILES = {
  face: 'models/yunet/face_detection_yunet_2023mar.onnx',
  plate: 'models/plates/yolo-v9-t-640-license-plates-end2end.onnx',
};
const sessions = {};
self.onmessage = async ({ data }) => {
  const { id, model, px } = data;
  try {
    const s = await (sessions[model] ||= ort.InferenceSession.create(VENDOR + FILES[model], { executionProviders: ['wasm'] }));
    const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', px, [1, 3, 640, 640]) });
    const res = {};
    for (const k of s.outputNames) res[k] = { data: out[k].data, dims: out[k].dims };
    postMessage({ id, out: res });
  } catch (e) {
    delete sessions[model];
    postMessage({ id, error: e?.message || String(e) });
  }
};
