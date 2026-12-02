// Local speech-to-text (Whisper base.en, int8) running fully in the browser via onnxruntime-web.
import * as ort from './ort.wasm.min.mjs';
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmPaths = new URL('./', import.meta.url).href;
let enc, dec, tok, FB, COS, SIN, WIN, L = 6, D = 512;
const SOT = 50257, NOTS = 50362, EOT = 50256;

function melFilters(sr = 16000, nfft = 400, nm = 80) {
  const lin = 1000 / (200 / 3), ls = Math.log(6.4) / 27;
  const hz2mel = f => f >= 1000 ? lin + Math.log(f / 1000) / ls : f / (200 / 3);
  const mel2hz = m => m >= lin ? 1000 * Math.exp(ls * (m - lin)) : m * 200 / 3;
  const nb = nfft / 2 + 1, fft = Array.from({ length: nb }, (_, i) => i * (sr / 2) / (nb - 1));
  const mmax = hz2mel(sr / 2), mels = Array.from({ length: nm + 2 }, (_, i) => mel2hz(i * mmax / (nm + 1)));
  const W = new Float32Array(nm * nb);
  for (let i = 0; i < nm; i++) {
    const f0 = mels[i + 1] - mels[i], f1 = mels[i + 2] - mels[i + 1], en = 2 / (mels[i + 2] - mels[i]);
    for (let j = 0; j < nb; j++) {
      const lo = (fft[j] - mels[i]) / f0, hi = (mels[i + 2] - fft[j]) / f1;
      W[i * nb + j] = Math.max(0, Math.min(lo, hi)) * en;
    }
  }
  return W;
}
function prep() {
  FB = melFilters(); COS = new Float32Array(201 * 400); SIN = new Float32Array(201 * 400); WIN = new Float32Array(400);
  for (let n = 0; n < 400; n++) WIN[n] = 0.5 - 0.5 * Math.cos(2 * Math.PI * n / 400);
  for (let k = 0; k < 201; k++) for (let n = 0; n < 400; n++) { const a = 2 * Math.PI * k * n / 400; COS[k * 400 + n] = Math.cos(a); SIN[k * 400 + n] = Math.sin(a); }
}
function logMel(x) {
  const N = 480000, a = new Float32Array(N); a.set(x.subarray(0, Math.min(x.length, N)));
  const P = new Float32Array(N + 400);                    // reflect pad 200 each side
  P.set(a, 200); for (let i = 0; i < 200; i++) { P[199 - i] = a[i + 1]; P[N + 200 + i] = a[N - 2 - i]; }
  const used = Math.min(3000, Math.ceil((Math.min(x.length, N) + 400) / 160) + 2);
  const out = new Float32Array(80 * 3000).fill(-10), fr = new Float32Array(400), pw = new Float32Array(201);
  let mx = -Infinity;
  for (let t = 0; t < used; t++) {
    const o = t * 160; for (let n = 0; n < 400; n++) fr[n] = P[o + n] * WIN[n];
    for (let k = 0; k < 201; k++) { let re = 0, im = 0; const b = k * 400;
      for (let n = 0; n < 400; n++) { re += fr[n] * COS[b + n]; im -= fr[n] * SIN[b + n]; }
      pw[k] = re * re + im * im; }
    for (let m = 0; m < 80; m++) { let s = 0; const b = m * 201; for (let k = 0; k < 201; k++) s += FB[b + k] * pw[k];
      const v = Math.log10(Math.max(s, 1e-10)); out[m * 3000 + t] = v; if (v > mx) mx = v; }
  }
  // frames beyond `used` are pure zero padding: log10(1e-10) = -10 (same as reference)
  const floor = mx - 8;
  for (let i = 0; i < out.length; i++) out[i] = (Math.max(out[i], floor) + 4) / 4;
  return out;
}
async function init(base) {
  prep();
  const so = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
  const [e, d, t] = await Promise.all([
    fetch(base + 'encoder.onnx').then(r => { if (!r.ok) throw new Error('encoder ' + r.status); return r.arrayBuffer() }),
    fetch(base + 'decoder.onnx').then(r => { if (!r.ok) throw new Error('decoder ' + r.status); return r.arrayBuffer() }),
    fetch(base + 'tokens.txt').then(r => r.text())]);
  enc = await ort.InferenceSession.create(e, so);
  dec = await ort.InferenceSession.create(d, so);
  tok = new Map();
  for (const line of t.split('\n')) { const i = line.lastIndexOf(' '); if (i < 0) continue;
    const b = atob(line.slice(0, i)), u = new Uint8Array(b.length); for (let j = 0; j < b.length; j++) u[j] = b.charCodeAt(j); tok.set(+line.slice(i + 1), u); }
}
async function transcribe(pcm) {
  const t0 = performance.now();
  const mel = new ort.Tensor('float32', logMel(pcm), [1, 80, 3000]);
  const { n_layer_cross_k: ck, n_layer_cross_v: cv } = await enc.run({ mel });
  let kc = new ort.Tensor('float32', new Float32Array(L * 448 * D), [L, 1, 448, D]);
  let vc = new ort.Tensor('float32', new Float32Array(L * 448 * D), [L, 1, 448, D]);
  let cur = [SOT, NOTS], off = 0; const out = []; let lp = 0;
  for (let step = 0; step < 220; step++) {
    const r = await dec.run({ tokens: new ort.Tensor('int64', BigInt64Array.from(cur.map(BigInt)), [1, cur.length]),
      in_n_layer_self_k_cache: kc, in_n_layer_self_v_cache: vc, n_layer_cross_k: ck, n_layer_cross_v: cv,
      offset: new ort.Tensor('int64', BigInt64Array.from([BigInt(off)]), [1]) });
    off += cur.length; kc = r.out_n_layer_self_k_cache; vc = r.out_n_layer_self_v_cache;
    const V = r.logits.dims[2], lg = r.logits.data, b = (r.logits.dims[1] - 1) * V;
    let best = 0, bv = -Infinity; for (let i = 0; i < V; i++) if (lg[b + i] > bv) { bv = lg[b + i]; best = i; }
    let se = 0; for (let i = 0; i < V; i++) se += Math.exp(lg[b + i] - bv); lp += -Math.log(se);
    if (best === EOT) break;
    if (out.length > 4 && out.slice(-4).every(x => x === best)) break;   // repetition guard
    out.push(best); cur = [best];
  }
  const bytes = []; for (const i of out) { const u = tok.get(i); if (u && i < EOT) bytes.push(...u); }
  const text = new TextDecoder().decode(new Uint8Array(bytes)).trim();
  return { text, conf: out.length ? Math.exp(lp / (out.length + 1)) : null, ms: Math.round(performance.now() - t0) };
}
let ready = null;
self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') { ready = ready || init(data.base); await ready; self.postMessage({ id: data.id, ok: true }); return; }
    if (data.type === 'tr') { await ready; const r = await transcribe(data.pcm); self.postMessage({ id: data.id, ok: true, ...r }); }
  } catch (e) { self.postMessage({ id: data.id, ok: false, error: String(e && e.message || e) }); }
};
