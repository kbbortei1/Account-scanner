// In-browser OCR: PP-OCRv6 small detection + recognition models (ONNX), run with
// onnxruntime-web. A port of RapidOCR's pipeline (rapidocr 3.10, Python), so the
// browser reads pages the same way the laptop version did:
//   resize (max side 2000, multiples of 32) -> DB text detection -> boxes
//   -> straighten each line -> CTC recognition -> text + confidence.
// Needs the global `ort` from vendor/ort/ort.wasm.min.js.

const DET = { thresh: 0.2, boxThresh: 0.3, unclipRatio: 1.6, maxCandidates: 1000, minSize: 3 };
const REC = { height: 48, width: 320, batch: 6 };
const MAX_SIDE = 2000;
// Unpacked sizes of the models, for the progress bar: GitHub Pages sends them compressed,
// so the size it reports is not the number of bytes the page receives.
const MODEL_BYTES = { det: 9929594, rec: 12152378 };
const TEXT_SCORE = 0.5;

// Python's round(): halves go to the even number (62.5 -> 62).
function pyRound(x) {
  const f = Math.floor(x), d = x - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

function loadScript(src) {
  return new Promise((ok, fail) => {
    const s = document.createElement("script");
    s.src = src; s.onload = ok; s.onerror = () => fail(new Error("Could not load " + src));
    document.head.appendChild(s);
  });
}

// Use the graphics chip (WebGPU) when the phone has one that works; otherwise the CPU.
async function pickBackend(preferGPU) {
  if (!preferGPU || !navigator.gpu) return "wasm";
  try { return (await navigator.gpu.requestAdapter()) ? "webgpu" : "wasm"; } catch { return "wasm"; }
}

export async function createOCR({ base = "./", onProgress = () => {}, preferGPU = true, tune = {}, amountModel = null } = {}) {
  const root = new URL(base, location.href);
  let backend = await pickBackend(preferGPU);
  if (!globalThis.ort) {
    try {
      await loadScript(new URL(`vendor/ort/ort.${backend === "webgpu" ? "webgpu" : "wasm"}.min.js`, root).href);
    } catch (e) {
      if (backend !== "webgpu") throw e;
      backend = "wasm";                       // e.g. offline with only the CPU reader saved
      await loadScript(new URL("vendor/ort/ort.wasm.min.js", root).href);
    }
  }
  const ort = globalThis.ort;
  ort.env.wasm.wasmPaths = new URL("vendor/ort/", root).href;
  ort.env.wasm.numThreads = globalThis.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 2) : 1;

  // the two models download at the same time: progress is their combined share
  onProgress("loading", 0);
  const got = { det: 0, rec: 0 };
  const report = () => onProgress("loading", 0.33 * got.det + 0.64 * got.rec);
  const [detBuf, recBuf, keys] = await Promise.all([
    fetchWithProgress(new URL("models/det.onnx", root), (p) => { got.det = p; report(); }, MODEL_BYTES.det),
    fetchWithProgress(new URL("models/rec.onnx", root), (p) => { got.rec = p; report(); }, MODEL_BYTES.rec),
    fetch(new URL("models/rec_keys.json", root)).then((r) => { if (!r.ok) throw new Error("Could not download the reader's alphabet"); return r.json(); }),
  ]);
  // Finding text runs best on the CPU; reading lines runs best on the GPU when there is one.
  const cpu = { executionProviders: ["wasm"], graphOptimizationLevel: "all" };
  const gpu = { executionProviders: ["webgpu", "wasm"], graphOptimizationLevel: "all" };
  let useGPU = backend === "webgpu";
  const det = await ort.InferenceSession.create(detBuf, useGPU && tune.detGPU ? gpu : cpu);
  let rec;
  if (useGPU) {
    // a GPU that is listed is not always one that works: fall back to the CPU
    try { rec = await ort.InferenceSession.create(recBuf, gpu); } catch (e) { console.warn("GPU reader failed, using CPU", e); useGPU = false; }
  }
  if (!rec) rec = await ort.InferenceSession.create(recBuf, cpu);
  // GPU kernels are compiled per input shape: round line widths up to a few sizes
  const settings = () => ({ bucket: tune.bucket ?? (useGPU ? 128 : 0), batchSize: tune.batch ?? (useGPU ? 12 : REC.batch) });
  async function toCPU(err) {
    console.warn("GPU reader failed while reading, switching to CPU", err);
    try { await rec.release?.(); } catch {}
    rec = await ort.InferenceSession.create(recBuf, cpu);
    useGPU = false;
  }
  onProgress("loading", 1);

  async function read(source, progress = () => {}, { twice = tune.twice ?? false } = {}) {
    // source: canvas / ImageBitmap of the page (already oriented); returns tokens
    // in the source's pixel coordinates, like RapidOCR's boxes/txts/scores.
    const W = source.width, H = source.height;
    let ratio = 1;
    if (Math.max(W, H) > MAX_SIDE) ratio = MAX_SIDE / Math.max(W, H);
    const w = pyRound(Math.trunc(W * ratio) / 32) * 32;
    const h = pyRound(Math.trunc(H * ratio) / 32) * 32;
    const work = drawTo(source, w, h);                       // the image RapidOCR works on
    const rgba = work.getContext("2d").getImageData(0, 0, w, h).data;
    const ratioW = W / w, ratioH = H / h;

    // ---- detection
    progress("detect", 0.1);
    const input = new Float32Array(3 * w * h);
    const plane = w * h;
    for (let i = 0, p = 0; p < plane; i += 4, p++) {         // BGR, (x/255 - 0.5) / 0.5
      input[p] = rgba[i + 2] / 127.5 - 1;
      input[plane + p] = rgba[i + 1] / 127.5 - 1;
      input[2 * plane + p] = rgba[i] / 127.5 - 1;
    }
    const detOut = await det.run({ x: new ort.Tensor("float32", input, [1, 3, h, w]) });
    const pred = Object.values(detOut)[0].data;              // [1,1,h,w]
    progress("detect", 0.35);
    let boxes = dbPostprocess(pred, w, h, w, h);
    boxes = sortBoxes(boxes);

    // ---- recognition, in batches of similar width (as RapidOCR does)
    const stats = { batches: 0, fill: 0, run: 0, decode: 0, cols: 0 };
    const results = await recognise(boxes.map((b) => cropInfo(b.points)), rgba, w, h, stats,
      (p) => progress("read", 0.35 + (twice ? 0.3 : 0.6) * p));
    // read twice: each piece again from a crop grown by a few pixels. A reading that changes
    // with so small a shift is not sure (the same handwriting, a different answer).
    const again = new Map();
    if (twice) {
      const ids = results.flatMap(([text, score], i) =>
        score >= TEXT_SCORE && (/[0-9].*[0-9]/.test(text) ||
          /[a-z].*[-\u2013\u2014]\s*\d*\.?$/i.test(text.trim())) ? [i] : []);
      try {
        const extra = await recognise(ids.map(i => ({ ...cropInfo(grow(boxes[i].points)), enhance: true })), rgba, w, h, stats,
          p => progress("read", 0.65 + 0.3 * p));
        extra.forEach(([text, score], k) => {
          if (score >= 0.85 && /[0-9].*[0-9]/.test(text)) again.set(ids[k], text);
        });
      } catch (err) {
        stats.retryFailed = true;
        console.warn("Wider crop unavailable; keeping first reading", err);
      }
    }

    const tokens = [];
    boxes.forEach((b, i) => {
      const [text, score] = results[i];
      if (!text.trim() || score < TEXT_SCORE) return;
      const quad = b.points.map(([x, y]) => [Math.min(Math.max(x * ratioW, 0), W), Math.min(Math.max(y * ratioH, 0), H)]);
      const tok = { text, score, quad };
      if (again.has(i)) tok.alt = again.get(i);
      tokens.push(tok);
    });
    return { tokens, width: W, height: H, stats };
  }

  async function recognise(crops, rgba, w, h, stats, progress) {
    const order = crops.map((c, i) => i).sort((a, b) => crops[a].ratio - crops[b].ratio);
    const results = new Array(crops.length);
    let { bucket, batchSize } = settings();
    for (let s = 0; s < order.length; s += batchSize) {
      const idx = order.slice(s, s + batchSize);
      let maxRatio = REC.width / REC.height;
      for (const i of idx) maxRatio = Math.max(maxRatio, crops[i].ratio);
      let imgW = Math.trunc(REC.height * maxRatio);
      if (bucket) imgW = Math.ceil(imgW / bucket) * bucket;
      let t0 = performance.now();
      const batch = new Float32Array(idx.length * 3 * REC.height * imgW);
      idx.forEach((i, k) => fillRecInput(batch, k, crops[i], rgba, w, h, imgW));
      let t1 = performance.now();
      let out;
      try {
        out = await rec.run({ x: new ort.Tensor("float32", batch, [idx.length, 3, REC.height, imgW]) });
      } catch (err) {
        if (!useGPU) throw err;
        await toCPU(err);                                    // retry this batch on the CPU
        out = await rec.run({ x: new ort.Tensor("float32", batch, [idx.length, 3, REC.height, imgW]) });
      }
      let t2 = performance.now();
      const t = Object.values(out)[0];
      const [, T, C] = t.dims;
      idx.forEach((i, k) => (results[i] = ctcDecode(t.data, k, T, C, keys)));
      stats.batches++; stats.fill += t1 - t0; stats.run += t2 - t1; stats.decode += performance.now() - t2; stats.cols += idx.length * imgW;
      progress(Math.min(1, (s + batchSize) / order.length));
    }
    return results;
  }

  // ---- second reader for amounts (our own small model; optional: the app works without it)
  // A reader file is used only if it really is an amount reader: same input, same alphabet.
  async function amountSession(bytes) {
    const notReader = "That file is not an Account Scanner amount reader.";
    let s;
    try { s = await ort.InferenceSession.create(new Uint8Array(bytes), cpu); }
    catch (e) { console.warn(e); throw new Error(notReader); }
    const x = new ort.Tensor("float32", new Float32Array(AMOUNT.height * AMOUNT.width), [1, 1, AMOUNT.height, AMOUNT.width]);
    const out = Object.values(await s.run({ [s.inputNames[0]]: x }))[0];
    const [n, T, C] = out.dims;
    if (s.inputNames.length !== 1 || n !== 1 || T !== AMOUNT.width / 4 || C !== AMOUNT.alphabet.length + 1) {
      try { await s.release?.(); } catch {}
      throw new Error(notReader);
    }
    return s;
  }
  async function generalAmountSession() {
    const r = await fetch(new URL(AMOUNT.file, root));
    if (!r.ok) return null;                      // not published yet: the app works without it
    return amountSession(await r.arrayBuffer());
  }
  // the owner's own model (trained on their pages, kept on the phone) wins over the general one
  let amount = null, amountKind = null;
  if (amountModel) {
    try { amount = await amountSession(amountModel); amountKind = "personal"; }
    catch (e) { console.warn("personal amount reader could not be loaded", e); }
  }
  if (!amount) {
    try { amount = await generalAmountSession(); amountKind = amount ? "general" : null; }
    catch (e) { console.warn("amount reader not available", e); }
  }

  // Swap only the small amount reader (the big models stay loaded). bytes = null: back to the general one.
  // Throws, keeping the current reader, if the file is not an amount reader.
  async function setAmountModel(bytes) {
    const next = bytes ? await amountSession(bytes) : await generalAmountSession().catch(() => null);
    amount = next;                               // a read already running keeps the session it started with
    amountKind = next ? (bytes ? "personal" : "general") : null;
    return amountKind;
  }

  async function readAmounts(source, quads) {
    // source: the page canvas; quads in its pixel coordinates. Returns [text, confidence] per quad.
    const session = amount;
    if (!session || !quads.length) return null;
    // read the canvas's own pixels (no full-size copy) when it has a 2D context
    const ctx = typeof source.getContext === "function" ? source.getContext("2d") : null;
    const pixels = (ctx || drawTo(source, source.width, source.height).getContext("2d"))
      .getImageData(0, 0, source.width, source.height);
    const plane = AMOUNT.height * AMOUNT.width, results = [];
    for (let s = 0; s < quads.length; s += AMOUNT.batch) {        // small batches: little memory on phones
      const part = quads.slice(s, s + AMOUNT.batch);
      const x = new Float32Array(part.length * plane);
      part.forEach((q, k) => fillAmountInput(x, k * plane, q, pixels.data, pixels.width, pixels.height));
      const out = Object.values(await session.run({ [session.inputNames[0]]: new ort.Tensor("float32", x, [part.length, 1, AMOUNT.height, AMOUNT.width]) }))[0];
      const [, T, C] = out.dims;
      part.forEach((_, k) => results.push(amountDecode(out.data, k, T, C)));
    }
    return results;
  }

  async function readDetails(source, quads) {
    if (!quads.length) return [];
    const { width, height } = source;
    const rgba = source.getContext("2d").getImageData(0, 0, width, height).data;
    return recognise(quads.map(q => ({ ...cropInfo(q), enhance:true })), rgba, width, height,
      { batches:0, fill:0, run:0, decode:0, cols:0 }, () => {});
  }

  return { read, readAmounts, readDetails, setAmountModel, get hasAmountReader() { return !!amount; }, get amountReader() { return amountKind; }, get backend() { return useGPU ? "webgpu" : "wasm"; } };
}

// The pixels of a page picture (read once, then cut many amounts from it).
export function pixelsOf(source) {
  return drawTo(source, source.width, source.height).getContext("2d").getImageData(0, 0, source.width, source.height);
}

// A level picture of one amount (12% margin, outH pixels high), for training exports.
// src: ImageData from pixelsOf(); returns an ImageData.
export function cropAmount(src, quad, outH = 64) {
  const q = quad;
  const len = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const qw = Math.max(Math.trunc(Math.max(len(q[0], q[1]), len(q[3], q[2]))), 2);
  const qh = Math.max(Math.trunc(Math.max(len(q[0], q[3]), len(q[1], q[2]))), 2);
  const p = AMOUNT.pad * qh;
  const cw = qw + 2 * p, ch = qh + 2 * p;
  const [a, b, c, d, e, f, g, hh] = homography([[p, p], [p + qw, p], [p + qw, p + qh], [p, p + qh]], q);
  const H = outH, W = Math.max(1, Math.round((cw * H) / ch));
  const img = new ImageData(W, H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const u = ((x + 0.5) * cw) / W - 0.5, v = ((y + 0.5) * ch) / H - 0.5;
      const den = g * u + hh * v + 1;
      const [R, G, B] = bilinear(src.data, src.width, src.height, (a * u + b * v + c) / den, (d * u + e * v + f) / den);
      const i = (y * W + x) * 4;
      img.data[i] = R; img.data[i + 1] = G; img.data[i + 2] = B; img.data[i + 3] = 255;
    }
  }
  return img;
}

// The amount reader's input: the amount straightened with 12% margin, grey, 32 high,
// right-padded to 192 wide (same as system_a/amount_reader.py and training/synth.py).
// The model file name changes with every new general model, so phones never keep an old one.
const AMOUNT = { height: 32, width: 192, pad: 0.12, alphabet: "0123456789.-", batch: 16, file: "models/amount-1.onnx" };

function fillAmountInput(x, off, quad, rgba, w, h) {
  const q = quad;
  const len = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const qw = Math.max(Math.trunc(Math.max(len(q[0], q[1]), len(q[3], q[2]))), 2);
  const qh = Math.max(Math.trunc(Math.max(len(q[0], q[3]), len(q[1], q[2]))), 2);
  const p = AMOUNT.pad * qh;
  const cw = Math.trunc(qw + 2 * p), ch = Math.trunc(qh + 2 * p);
  const Hm = homography([[p, p], [p + qw, p], [p + qw, p + qh], [p, p + qh]], q);
  const [a, b, c, d, e, f, g, hh] = Hm;
  const H = AMOUNT.height, W = AMOUNT.width;
  const nw = Math.max(1, Math.min(W, pyRound((cw * H) / ch)));
  const sx = cw / nw, sy = ch / H;
  const kx = Math.max(1, Math.ceil(sx)), ky = Math.max(1, Math.ceil(sy));   // average k x k samples (like INTER_AREA)
  const grey = new Float32Array(H * nw);
  for (let y = 0; y < H; y++) {
    for (let xo = 0; xo < nw; xo++) {
      let sum = 0;
      for (let j = 0; j < ky; j++) {
        for (let i = 0; i < kx; i++) {
          const u = Math.min(Math.max((xo + (i + 0.5) / kx) * sx - 0.5, 0), cw - 1);
          const v = Math.min(Math.max((y + (j + 0.5) / ky) * sy - 0.5, 0), ch - 1);
          const den = g * u + hh * v + 1;
          const [R, G, B] = bilinear(rgba, w, h, (a * u + b * v + c) / den, (d * u + e * v + f) / den);
          sum += 0.299 * R + 0.587 * G + 0.114 * B;
        }
      }
      grey[y * nw + xo] = Math.round(sum / (kx * ky));
    }
  }
  let fill = 255;
  if (nw > 3) {
    const last = [];
    for (let y = 0; y < H; y++) for (let xo = nw - 3; xo < nw; xo++) last.push(grey[y * nw + xo]);
    last.sort((m, n) => m - n);
    const mid = last.length >> 1;
    fill = Math.trunc(last.length % 2 ? last[mid] : (last[mid - 1] + last[mid]) / 2);
  }
  for (let y = 0; y < H; y++) {
    for (let xo = 0; xo < W; xo++) x[off + y * W + xo] = (xo < nw ? grey[y * nw + xo] : fill) / 127.5 - 1;
  }
}

function amountDecode(data, k, T, C) {
  // output is log-probabilities over blank + alphabet; confidence = the least sure kept character
  let text = "", low = 1, n = 0, prev = 0;
  const base = k * T * C;
  for (let t = 0; t < T; t++) {
    let best = 0, bestV = -Infinity;
    const o = base + t * C;
    for (let c = 0; c < C; c++) { const v = data[o + c]; if (v > bestV) { bestV = v; best = c; } }
    if (best !== 0 && best !== prev) { text += AMOUNT.alphabet[best - 1]; low = Math.min(low, Math.exp(bestV)); n++; }
    prev = best;
  }
  return [text, n ? low : 0];
}

async function fetchWithProgress(url, onProgress, expected = 0) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not download ${url.pathname} (${res.status})`);
  // Content-Length is only an estimate (it can describe compressed bytes), so collect
  // the chunks and join them at the end instead of trusting it for the buffer size
  const total = expected || +res.headers.get("content-length") || 0;
  if (!res.body || !total) { const b = new Uint8Array(await res.arrayBuffer()); onProgress(1); return b; }
  const reader = res.body.getReader();
  const parts = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value); got += value.length;
    onProgress(Math.min(1, got / total));
  }
  const buf = new Uint8Array(got);
  let o = 0;
  for (const part of parts) { buf.set(part, o); o += part.length; }
  onProgress(1);
  return buf;
}

function drawTo(source, w, h) {
  // some older Safari versions have OffscreenCanvas without 2D drawing: use a normal canvas there
  let c = typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(w, h) : null;
  let ctx = c?.getContext("2d", { willReadFrequently: true });
  if (!ctx) {
    c = Object.assign(document.createElement("canvas"), { width: w, height: h });
    ctx = c.getContext("2d", { willReadFrequently: true });
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(source, 0, 0, w, h);
  return c;
}

// ---------------------------------------------------------------- detection

function dbPostprocess(pred, width, height, destW, destH) {
  // binarise + 2x2 dilation (OpenCV anchor at the centre: looks up and left)
  const n = width * height;
  const bin = new Uint8Array(n);
  for (let i = 0; i < n; i++) bin[i] = pred[i] > DET.thresh ? 1 : 0;
  const mask = new Uint8Array(n);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      mask[i] = bin[i] || (x > 0 && bin[i - 1]) || (y > 0 && bin[i - width]) || (x > 0 && y > 0 && bin[i - width - 1]) ? 1 : 0;
    }
  }
  const comps = components(mask, width, height);
  const out = [];
  for (const pts of comps.slice(0, DET.maxCandidates)) {
    const r = minAreaRect(pts);
    if (Math.min(r.w, r.h) < DET.minSize) continue;
    const box = miniBox(r);
    const score = boxScore(pred, width, height, box);
    if (score < DET.boxThresh) continue;
    // unclip: grow the box by area * ratio / perimeter on every side
    const d = (r.w * r.h * DET.unclipRatio) / (2 * (r.w + r.h));
    const grown = { ...r, w: r.w + 2 * d, h: r.h + 2 * d };
    if (Math.min(grown.w, grown.h) < DET.minSize + 2) continue;
    let pts4 = miniBox(grown).map(([x, y]) => [
      Math.min(Math.max(pyRound((x / width) * destW), 0), destW),
      Math.min(Math.max(pyRound((y / height) * destH), 0), destH),
    ]);
    pts4 = orderClockwise(pts4).map(([x, y]) => [Math.trunc(Math.min(Math.max(x, 0), destW - 1)), Math.trunc(Math.min(Math.max(y, 0), destH - 1))]);
    const rw = Math.trunc(Math.hypot(pts4[0][0] - pts4[1][0], pts4[0][1] - pts4[1][1]));
    const rh = Math.trunc(Math.hypot(pts4[0][0] - pts4[3][0], pts4[0][1] - pts4[3][1]));
    if (rw <= 3 || rh <= 3) continue;
    out.push({ points: pts4, score });
  }
  return out;
}

// 8-connected components; returns, per component, its outline points (row extremes),
// which have the same convex hull as the whole component.
function components(mask, width, height) {
  const label = new Int32Array(width * height);
  const comps = [];
  const stack = new Int32Array(width * height);
  let next = 0;
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || label[start]) continue;
    next++;
    let top = 0;
    stack[top++] = start;
    label[start] = next;
    const rows = new Map();
    while (top) {
      const i = stack[--top];
      const x = i % width, y = (i - x) / width;
      const r = rows.get(y);
      if (r) { if (x < r[0]) r[0] = x; if (x > r[1]) r[1] = x; } else rows.set(y, [x, x]);
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= width) continue;
          const j = yy * width + xx;
          if (mask[j] && !label[j]) { label[j] = next; stack[top++] = j; }
        }
      }
    }
    const pts = [];
    for (const [y, [a, b]] of rows) { pts.push([a, y]); if (b !== a) pts.push([b, y]); }
    comps.push(pts);
  }
  return comps;
}

function convexHull(points) {
  const p = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const q of p) { while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop(); lower.push(q); }
  for (let i = p.length - 1; i >= 0; i--) { const q = p[i]; while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop(); upper.push(q); }
  upper.pop(); lower.pop();
  return lower.concat(upper);
}

// Smallest rotated rectangle around the points (rotating calipers), like cv2.minAreaRect.
function minAreaRect(points) {
  const hull = convexHull(points);
  if (hull.length === 1) return { cx: hull[0][0], cy: hull[0][1], w: 0, h: 0, angle: 0 };
  let best = null;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (!len) continue;
    const ux = (b[0] - a[0]) / len, uy = (b[1] - a[1]) / len;
    let minU = Infinity, maxU = -Infinity, minV = Infinity, maxV = -Infinity;
    for (const [x, y] of hull) {
      const u = x * ux + y * uy, v = -x * uy + y * ux;
      if (u < minU) minU = u; if (u > maxU) maxU = u;
      if (v < minV) minV = v; if (v > maxV) maxV = v;
    }
    const area = (maxU - minU) * (maxV - minV);
    if (!best || area < best.area) {
      const cu = (minU + maxU) / 2, cv = (minV + maxV) / 2;
      best = { area, cx: cu * ux - cv * uy, cy: cu * uy + cv * ux, w: maxU - minU, h: maxV - minV, ux, uy };
    }
  }
  return best;
}

// Corners ordered as RapidOCR's get_mini_boxes: top-left, top-right, bottom-right, bottom-left.
function miniBox(r) {
  const ux = r.ux ?? 1, uy = r.uy ?? 0;
  const hw = r.w / 2, hh = r.h / 2;
  const corners = [[-hw, -hh], [hw, -hh], [hw, hh], [-hw, hh]].map(([u, v]) => [r.cx + u * ux - v * uy, r.cy + u * uy + v * ux]);
  const p = corners.sort((a, b) => a[0] - b[0]);
  const [i1, i4] = p[1][1] > p[0][1] ? [0, 1] : [1, 0];
  const [i2, i3] = p[3][1] > p[2][1] ? [2, 3] : [3, 2];
  return [p[i1], p[i2], p[i3], p[i4]];
}

function boxScore(pred, width, height, box) {
  const xs = box.map((p) => p[0]), ys = box.map((p) => p[1]);
  const xmin = Math.min(Math.max(Math.floor(Math.min(...xs)), 0), width - 1);
  const xmax = Math.min(Math.max(Math.ceil(Math.max(...xs)), 0), width - 1);
  const ymin = Math.min(Math.max(Math.floor(Math.min(...ys)), 0), height - 1);
  const ymax = Math.min(Math.max(Math.ceil(Math.max(...ys)), 0), height - 1);
  const poly = box.map(([x, y]) => [Math.trunc(x), Math.trunc(y)]);
  let sum = 0, cnt = 0;
  for (let y = ymin; y <= ymax; y++) {
    for (let x = xmin; x <= xmax; x++) {
      if (insideConvex(poly, x, y)) { sum += pred[y * width + x]; cnt++; }
    }
  }
  return cnt ? sum / cnt : 0;
}

function insideConvex(poly, x, y) {
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const c = (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]);
    if (Math.abs(c) < 1e-9) continue;          // on the edge counts as inside
    const s = c > 0 ? 1 : -1;
    if (!sign) sign = s; else if (s !== sign) return false;
  }
  return true;
}

function orderClockwise(pts) {
  const xs = pts.slice().sort((a, b) => a[0] - b[0]);
  const left = xs.slice(0, 2).sort((a, b) => a[1] - b[1]);
  const right = xs.slice(2).sort((a, b) => a[1] - b[1]);
  return [left[0], right[0], right[1], left[1]];
}

function sortBoxes(boxes) {
  const byY = boxes.map((b, i) => [b, i]).sort((a, b) => a[0].points[0][1] - b[0].points[0][1] || a[1] - b[1]).map((x) => x[0]);
  let line = 0;
  const keyed = byY.map((b, i) => {
    if (i && b.points[0][1] - byY[i - 1].points[0][1] >= 10) line++;
    return { b, line, i };
  });
  keyed.sort((a, b) => a.line - b.line || a.b.points[0][0] - b.b.points[0][0] || a.i - b.i);
  return keyed.map((k) => k.b);
}

// ---------------------------------------------------------------- recognition

// The box grown a little on every side (for the second reading): by a fifth of the line's
// height along the line and a tenth across it.
function grow(points) {
  const [p0, p1, p2, p3] = points;
  const len = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]) || 1;
  const wdt = (len(p0, p1) + len(p3, p2)) / 2, hgt = (len(p0, p3) + len(p1, p2)) / 2;
  const ux = (p1[0] - p0[0] + p2[0] - p3[0]) / 2 / wdt, uy = (p1[1] - p0[1] + p2[1] - p3[1]) / 2 / wdt;
  const vx = (p3[0] - p0[0] + p2[0] - p1[0]) / 2 / hgt, vy = (p3[1] - p0[1] + p2[1] - p1[1]) / 2 / hgt;
  const dx = 0.2 * hgt, dy = 0.1 * hgt;
  return [[p0[0] - dx * ux - dy * vx, p0[1] - dx * uy - dy * vy], [p1[0] + dx * ux - dy * vx, p1[1] + dx * uy - dy * vy],
    [p2[0] + dx * ux + dy * vx, p2[1] + dx * uy + dy * vy], [p3[0] - dx * ux + dy * vx, p3[1] - dx * uy + dy * vy]];
}

// Homography taking the straightened crop (0,0)-(w,h) back to the photo.
function cropInfo(points) {
  const [p0, p1, p2, p3] = points;
  let cw = Math.trunc(Math.max(Math.hypot(p0[0] - p1[0], p0[1] - p1[1]), Math.hypot(p2[0] - p3[0], p2[1] - p3[1])));
  let ch = Math.trunc(Math.max(Math.hypot(p0[0] - p3[0], p0[1] - p3[1]), Math.hypot(p1[0] - p2[0], p1[1] - p2[1])));
  cw = Math.max(cw, 1); ch = Math.max(ch, 1);
  const Hm = homography([[0, 0], [cw, 0], [cw, ch], [0, ch]], points);
  const rotate = ch / cw >= 1.5;                    // tall crops are turned, as RapidOCR does
  const outW = rotate ? ch : cw, outH = rotate ? cw : ch;
  return { Hm, cw, ch, rotate, outW, outH, ratio: outW / outH };
}

function homography(src, dst) {
  // solve for h (8 unknowns) with dst = H * src
  const A = [], b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = src[i], [u, v] = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  const h = solve(A, b);
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

function solve(A, b) {
  const n = b.length, M = A.map((r, i) => [...r, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    [M[c], M[p]] = [M[p], M[c]];
    const d = M[c][c] || 1e-12;
    for (let r = 0; r < n; r++) {
      if (r === c) continue;
      const f = M[r][c] / d;
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  return M.map((r, i) => r[n] / (r[i] || 1e-12));
}

function fillRecInput(batch, k, crop, rgba, w, h, imgW) {
  const H = REC.height;
  const resizedW = Math.min(imgW, Math.ceil(H * crop.ratio));
  const plane = H * imgW, off = k * 3 * plane;
  const [a, b, c, d, e, f, g, hh] = crop.Hm;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < resizedW; x++) {
      // pixel in the straightened (and maybe rotated) crop, OpenCV half-pixel centres
      let sx = ((x + 0.5) * crop.outW) / resizedW - 0.5;
      let sy = ((y + 0.5) * crop.outH) / H - 0.5;
      sx = Math.min(Math.max(sx, 0), crop.outW - 1);
      sy = Math.min(Math.max(sy, 0), crop.outH - 1);
      // undo np.rot90 (counter-clockwise) for tall crops
      let cx = sx, cy = sy;
      if (crop.rotate) { cx = crop.cw - 1 - sy; cy = sx; }
      const den = g * cx + hh * cy + 1;
      const px = (a * cx + b * cy + c) / den, py = (d * cx + e * cy + f) / den;
      const [R, G, B] = bilinear(rgba, w, h, px, py);
      const i = y * imgW + x;
      batch[off + i] = B / 127.5 - 1;
      batch[off + plane + i] = G / 127.5 - 1;
      batch[off + 2 * plane + i] = R / 127.5 - 1;
    }
  }
  if (crop.enhance) enhanceDigits(batch, off, imgW, resizedW, H);
}

// Only the independent retry gets contrast correction. Ignore isolated specks
// and keep the model's zero padding and original photograph untouched.
export function enhanceDigits(batch, off, width, active, height) {
  const plane = width * height;
  const hist = new Uint32Array(256);
  for (let y = 0; y < height; y++) for (let x = 0; x < active; x++) {
    const i = off + y * width + x;
    hist[Math.round((3 + batch[i] + batch[i + plane] + batch[i + 2 * plane]) * 42.5)]++;
  }
  function percentile(f) {
    let remaining = active * height * f;
    for (let i = 0; i < 256; i++) if ((remaining -= hist[i]) <= 0) return i;
    return 255;
  }
  const paper = percentile(0.85), range = paper - percentile(0.04);
  if (range < 18 || range >= 170 || paper < 70) return;
  const gain = Math.min(1.6, 170 / range);
  const offset = Math.min(235, paper + 45) - paper * gain;
  for (let c = 0; c < 3; c++) for (let y = 0; y < height; y++) for (let x = 0; x < active; x++) {
    const i = off + c * plane + y * width + x;
    batch[i] = Math.max(-1, Math.min(1, (batch[i] + 1) * gain + offset / 127.5 - 1));
  }
}

// Check the writing area in nine sections so a bright margin cannot hide shadows.
export function pageLighting(gray, width, height) {
  const means = [];
  for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) {
    let sum = 0, count = 0;
    for (let y = Math.floor((row + 0.5) * height / 4); y < (row + 1.5) * height / 4; y++)
      for (let x = Math.floor((col + 0.5) * width / 4); x < (col + 1.5) * width / 4; x++) {
        sum += gray[y * width + x];
        count++;
      }
    means.push(sum / count);
  }
  return Math.max(...means) - Math.min(...means) > 65;
}

function bilinear(rgba, w, h, x, y) {
  x = Math.min(Math.max(x, 0), w - 1); y = Math.min(Math.max(y, 0), h - 1);
  const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
  const fx = x - x0, fy = y - y0;
  const i00 = (y0 * w + x0) * 4, i10 = (y0 * w + x1) * 4, i01 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
  const out = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const top = rgba[i00 + ch] * (1 - fx) + rgba[i10 + ch] * fx;
    const bot = rgba[i01 + ch] * (1 - fx) + rgba[i11 + ch] * fx;
    out[ch] = top * (1 - fy) + bot * fy;
  }
  return out;
}

function ctcDecode(data, k, T, C, keys) {
  let text = "", sum = 0, n = 0, prev = -1;
  const base = k * T * C;
  for (let t = 0; t < T; t++) {
    let best = 0, bestV = -Infinity;
    const o = base + t * C;
    for (let c = 0; c < C; c++) { const v = data[o + c]; if (v > bestV) { bestV = v; best = c; } }
    if (best !== 0 && best !== prev) { text += keys[best]; sum += bestV; n++; }
    prev = best;
  }
  return [text, n ? sum / n : 0];
}

// Search for a continuous dark pen stroke through both the name and the price.
// Compare with nearby paper so a light notebook ruling is insufficient.
export function possibleStrike(ctx, entry) {
  const q = entry.spot;
  if (!q || !entry.bbox || !entry.raw_amount) return false;
  const [x0, , x1] = entry.bbox;
  const h = Math.abs(q[2][1] + q[3][1] - q[0][1] - q[1][1]) / 2;
  const w = x1 - x0;
  if (h < 10 || w < 3 * h) return false;
  const cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const top = Math.floor(cy - h * 1.5);
  const pixels = ctx.getImageData(x0, top, w, Math.ceil(3 * h)).data;
  const sample = (x, y) => pixels[4 * (Math.round(y) * w + x) + 1];
  const n = 80, pad = Math.max(1, Math.round(h * 0.03));
  const xs = Array.from({length:n}, (_,i) => Math.floor(w * (0.08 + i * 0.84 / n)));
  const paper = xs.map(x => {
    let light = 0;
    for (let y = 0; y < 3*h; y += 3) light = Math.max(light, sample(x,y) || 0);
    return light;
  });
  for (let dy = -0.7*h; dy <= 0.71*h; dy += pad * 2) {
    for (let base = cy - top - 0.26*h; base <= cy - top + 0.26*h; base += pad) {
      let misses = 0, gap = 0;
      for (let i = 0; i < n; i++) {
        const x = xs[i], y = base + dy * (x/w - 0.8);
        let ink = false;
        for (let k = -pad; k <= pad; k++) {
          if (sample(x,y+k) < paper[i] * 0.62) { ink = true; break; }
        }
        if (ink) gap = 0;
        else if (++misses > 11 || ++gap > 7) break;
        if (i === n-1) return true;
      }
    }
  }
  return false;
}
