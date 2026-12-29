// Bleed local-first, zero-dependency WebGPU neural background removal engine.
// Lazy-imported on first Remove BG / Select Subject / Select Object invocation.
// Delegates "fast" (U2-Netp, Apache-2.0) to /host/bd-seg-webgpu.js and runs
// "hd"/"ultra" (BiRefNet_lite, MIT, BDML v1) strictly same-origin.
// Uses only portable core WGSL (no optional WebGPU extensions required).
// Third-party model notices: /data/models/LICENSES.txt.

const CACHE_NAME = "bleed-ml-v1";
const BDML_MAGIC = 0x4c4d4442; // "BDML" little-endian
const BDML_VERSION = 1;
const MAX_HEADER_BYTES = 16 * 1024 * 1024;
const MAX_MODEL_BYTES = 96 * 1024 * 1024;
const MAX_WG_DIM = 65535;
const BATCH_DISPATCH_LIMIT = 40;
const BOX_PAD_FRAC = 0.15;
const WANTED_BUF_LIMIT = 256 * 1024 * 1024;

const IMAGENET_MEAN = [0.485, 0.456, 0.406];
const IMAGENET_INV_STD = [1 / 0.229, 1 / 0.224, 1 / 0.225];

// GEMM / Conv2d uniform flags
const F_RELU = 1;
const F_GELU = 2;
const F_SIGMOID = 4;
const F_HAS_BIAS = 8;
const F_W_F32 = 16;
const F_ACC_INPLACE = 32;

const FAST_MODULE_URL = "/host/bd-seg-webgpu.js";
const U2_URL = "/data/u2netp-q8.bin?v=38d80cb6";
const U2_BYTES = 1342480;
const BIREF_URL = "/data/models/birefnet-lite-q8.bin?v=12f0572c";
const BIREF_BYTES = 45364048;

export const BD_ML_MODELS = Object.freeze({
  fast: Object.freeze({
    id: "fast",
    name: "Fast",
    arch: "u2netp",
    url: U2_URL,
    size: 320,
    bytes: U2_BYTES,
    license: "Apache-2.0",
  }),
  hd: Object.freeze({
    id: "hd",
    name: "HD",
    arch: "birefnet-lite",
    url: BIREF_URL,
    size: 512,
    bytes: BIREF_BYTES,
    license: "MIT",
  }),
  ultra: Object.freeze({
    id: "ultra",
    name: "Ultra",
    arch: "birefnet-lite",
    url: BIREF_URL,
    size: 1024,
    bytes: BIREF_BYTES,
    license: "MIT",
  }),
});

/** Deterministic `"auto"` model resolution: `"hd"` if BiRefNet_lite is cached/loaded, else `"fast"`. */
export function resolveBdMlModel(modelId, { cached = null, loaded = null } = {}) {
  if (modelId === "auto" || modelId == null) {
    if (loaded?.hd || loaded?.ultra || cached?.hd || cached?.ultra) return "hd";
    return "fast";
  }
  if (Object.prototype.hasOwnProperty.call(BD_ML_MODELS, modelId)) return modelId;
  throw new Error(`bd-ml: unknown model "${String(modelId)}"`);
}

// ---------------------------------------------------------------------------
// CRC-32 (IEEE 802.3, slice-by-4 for fast 43 MB verification) & BDML v1 parser
// ---------------------------------------------------------------------------

let _crcTables = null;
function getCrcTables() {
  if (_crcTables) return _crcTables;
  const t0 = new Uint32Array(256);
  const t1 = new Uint32Array(256);
  const t2 = new Uint32Array(256);
  const t3 = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t0[i] = c >>> 0;
  }
  for (let i = 0; i < 256; i++) {
    const c1 = (t0[i] >>> 8) ^ t0[t0[i] & 0xff];
    const c2 = (c1 >>> 8) ^ t0[c1 & 0xff];
    const c3 = (c2 >>> 8) ^ t0[c2 & 0xff];
    t1[i] = c1 >>> 0;
    t2[i] = c2 >>> 0;
    t3[i] = c3 >>> 0;
  }
  _crcTables = [t0, t1, t2, t3];
  return _crcTables;
}

function crc32(bytes) {
  const [t0, t1, t2, t3] = getCrcTables();
  let c = 0xffffffff;
  const n = bytes.length;
  const n4 = n & ~3;
  let i = 0;
  while (i < n4) {
    const d0 = (c ^ bytes[i]) & 0xff;
    const d1 = ((c >>> 8) ^ bytes[i + 1]) & 0xff;
    const d2 = ((c >>> 16) ^ bytes[i + 2]) & 0xff;
    const d3 = ((c >>> 24) ^ bytes[i + 3]) & 0xff;
    c = t3[d0] ^ t2[d1] ^ t1[d2] ^ t0[d3];
    i += 4;
  }
  while (i < n) {
    c = t0[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    i++;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pad4(n) {
  return (n + 3) & ~3;
}

function parseBdml(u8, expectedArch) {
  if (!(u8 instanceof Uint8Array) || u8.byteLength < 32 || u8.byteLength > MAX_MODEL_BYTES) {
    throw new Error("bd-ml: invalid BDML byte length");
  }
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  if (dv.getUint32(0, true) !== BDML_MAGIC) throw new Error("bd-ml: bad BDML magic");
  const version = dv.getUint32(4, true);
  if (version !== BDML_VERSION) throw new Error(`bd-ml: unsupported BDML version ${version}`);
  const flags = dv.getUint32(8, true);
  if (flags !== 0) throw new Error(`bd-ml: unsupported BDML flags ${flags}`);
  const hdrLen = dv.getUint32(12, true);
  const payOff = dv.getUint32(16, true);
  const payLen = dv.getUint32(20, true);
  const hdrCrc = dv.getUint32(24, true);
  const payCrc = dv.getUint32(28, true);

  if (hdrLen === 0 || hdrLen > MAX_HEADER_BYTES) throw new Error("bd-ml: invalid BDML header length");
  if ((payOff & 15) !== 0 || payOff < 32 + hdrLen) throw new Error("bd-ml: invalid BDML payload offset");
  if ((payLen & 15) !== 0 || payLen === 0 || payOff + payLen !== u8.byteLength) {
    throw new Error("bd-ml: truncated or misaligned BDML payload");
  }

  const hdrSlice = u8.subarray(32, 32 + hdrLen);
  if (crc32(hdrSlice) !== hdrCrc) throw new Error("bd-ml: BDML header CRC mismatch");
  const paySlice = u8.subarray(payOff, payOff + payLen);
  if (crc32(paySlice) !== payCrc) throw new Error("bd-ml: BDML payload CRC mismatch");

  const hdr = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(hdrSlice));
  if (!hdr || hdr.format !== "bdml" || hdr.version !== BDML_VERSION || typeof hdr.tensors !== "object") {
    throw new Error("bd-ml: malformed BDML header JSON");
  }
  if (expectedArch && hdr.arch !== expectedArch) {
    throw new Error(`bd-ml: expected arch "${expectedArch}", got "${String(hdr.arch)}"`);
  }

  const tensors = new Map();
  for (const [name, entry] of Object.entries(hdr.tensors)) {
    if (!Array.isArray(entry) || entry.length !== 5) {
      throw new Error(`bd-ml: malformed tensor entry "${name}"`);
    }
    const [dtype, off, len, shape, scaleOff] = entry;
    if (dtype !== "q8" && dtype !== "f32" && dtype !== "f16") {
      throw new Error(`bd-ml: unsupported tensor dtype "${String(dtype)}" for "${name}"`);
    }
    if (!Number.isSafeInteger(off) || !Number.isSafeInteger(len) || off < 0 || len < 0 || (off & 15) !== 0 || off + len > payLen) {
      throw new Error(`bd-ml: out-of-bounds tensor "${name}"`);
    }
    if (!Array.isArray(shape) || shape.some((d) => !Number.isSafeInteger(d) || d < 0)) {
      throw new Error(`bd-ml: invalid shape for "${name}"`);
    }
    let sWord = 0;
    if (dtype === "q8") {
      if (shape.length !== 2) throw new Error(`bd-ml: q8 tensor "${name}" must be 2D`);
      const np4 = pad4(shape[1]);
      if (len < shape[0] * np4) throw new Error(`bd-ml: short q8 tensor "${name}"`);
      if (!Number.isSafeInteger(scaleOff) || scaleOff < 0 || (scaleOff & 15) !== 0 || scaleOff + np4 * 4 > payLen) {
        throw new Error(`bd-ml: out-of-bounds scale for "${name}"`);
      }
      sWord = scaleOff >>> 2;
    } else if (dtype === "f32") {
      if ((len & 3) !== 0) throw new Error(`bd-ml: misaligned f32 tensor "${name}"`);
    }
    tensors.set(name, { dtype, wOff: off >>> 2, len, shape, sOff: sWord, byteOff: off });
  }

  return { arch: hdr.arch, meta: hdr.meta || {}, tensors, payload: paySlice };
}

// ---------------------------------------------------------------------------
// Portable core WGSL compute shaders (no optional features, <= 8 storage bufs)
// ---------------------------------------------------------------------------

const WGSL_COMMON = /* wgsl */ `
fn unpack_i8x4(v: u32) -> vec4f {
  // Portable sign-extension without packed_4x8_integer_dot_product.
  let s = bitcast<vec4i>(vec4u(v) << vec4u(24u, 16u, 8u, 0u)) >> vec4u(24u);
  return vec4f(s);
}


fn sigmoid1(x: f32) -> f32 {
  return 1.0 / (1.0 + exp(-clamp(x, -60.0, 60.0)));
}

fn sigmoid4(x: vec4f) -> vec4f {
  return vec4f(1.0) / (vec4f(1.0) + exp(-clamp(x, vec4f(-60.0), vec4f(60.0))));
}

// Exact GELU via Abramowitz & Stegun 7.1.26 erf approximation (max err ~1.5e-7).
fn gelu4(x: vec4f) -> vec4f {
  let z = x * 0.7071067811865475;
  let az = min(abs(z), vec4f(10.0));
  let t = vec4f(1.0) / (vec4f(1.0) + 0.3275911 * az);
  let poly = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  let e = vec4f(1.0) - poly * exp(-az * az);
  let erf_z = select(-e, e, z >= vec4f(0.0));
  return 0.5 * x * (vec4f(1.0) + erf_z);
}
`;

// Tiled GEMM (Y[M, N4] = X[M, K4] @ W[K, N4]) and implicit-GEMM Conv2d (NHWC4).
// Each thread computes a 4x4 output tile (4 rows of M x 1 vec4f of N).
// TK = 16 (4 vec4f). Supports q8 (per-oc f32 scale) and f32 weights, optional bias,
// optional in-place accumulation into Y, and ReLU / GELU / Sigmoid.
function makeGemmWgsl(tx, ty, isConv) {
  const tm = ty * 4;
  const nThreads = tx * ty;
  const tileXVecs = tm * 4; // tm rows * 4 vec4f (16 channels)
  const tileWVecs = 16 * tx; // 16 k * tx vec4f (tx*4 out channels)
  const xLoadsPerThread = tileXVecs / nThreads; // 1 for 16x16, 4 for 4x16, 1 for 16x4
  const wLoadsPerThread = tileWVecs / nThreads; // 1 for 16x16, 1 for 4x16, 4 for 16x4

  const paramsStruct = isConv
    ? /* wgsl */ `
struct Params {
  inH: u32, inW: u32, outH: u32, outW: u32,
  Ci4: u32, N4: u32, kSize: u32, stride: u32,
  pad: u32, dil: u32, wOff: u32, sOff: u32,
  bOff: u32, flags: u32, M: u32, _pad: u32,
}`
    : /* wgsl */ `
struct Params {
  M: u32, K4: u32, N4: u32, wOff: u32,
  sOff: u32, bOff: u32, flags: u32, _pad: u32,
}`;

  const loadWBody = /* wgsl */ `
    for (var wi = 0u; wi < ${wLoadsPerThread}u; wi++) {
      let wIdx = lid + wi * ${nThreads}u;
      let wk = wIdx / ${tx}u;
      let wn = wIdx % ${tx}u;
      let gn4 = n4_0 + wn;
      let gk = kBase + wk;
      var wv = vec4f(0.0);
      if (gk < kLimit && gn4 < P.N4) {
        let row = wRowBase + gk;
        if (isF32) {
          let p = P.wOff + (row * P.N4 + gn4) * 4u;
          wv = vec4f(bitcast<f32>(W[p]), bitcast<f32>(W[p + 1u]), bitcast<f32>(W[p + 2u]), bitcast<f32>(W[p + 3u]));
        } else {
          wv = unpack_i8x4(W[P.wOff + row * P.N4 + gn4]);
        }
      }
      tileW[wIdx] = wv;
    }
  `;

  const innerCompute = /* wgsl */ `
    let aBase = lty * 16u;
    for (var k4 = 0u; k4 < 4u; k4++) {
      let a0 = tileX[aBase + k4];
      let a1 = tileX[aBase + 4u + k4];
      let a2 = tileX[aBase + 8u + k4];
      let a3 = tileX[aBase + 12u + k4];
      let wb = k4 * ${4 * tx}u + ltx;
      let b0 = tileW[wb];
      let b1 = tileW[wb + ${tx}u];
      let b2 = tileW[wb + ${2 * tx}u];
      let b3 = tileW[wb + ${3 * tx}u];
      acc0 = fma(vec4f(a0.x), b0, fma(vec4f(a0.y), b1, fma(vec4f(a0.z), b2, fma(vec4f(a0.w), b3, acc0))));
      acc1 = fma(vec4f(a1.x), b0, fma(vec4f(a1.y), b1, fma(vec4f(a1.z), b2, fma(vec4f(a1.w), b3, acc1))));
      acc2 = fma(vec4f(a2.x), b0, fma(vec4f(a2.y), b1, fma(vec4f(a2.z), b2, fma(vec4f(a2.w), b3, acc2))));
      acc3 = fma(vec4f(a3.x), b0, fma(vec4f(a3.y), b1, fma(vec4f(a3.z), b2, fma(vec4f(a3.w), b3, acc3))));
    }
  `;

  const loopBody = isConv
    ? /* wgsl */ `
  let kLimit = P.Ci4 * 4u;
  let k2 = P.kSize * P.kSize;
  let inHi = i32(P.inH);
  let inWi = i32(P.inW);
  let padi = i32(P.pad);
  for (var tap = 0u; tap < k2; tap++) {
    let kh = tap / P.kSize;
    let kw = tap % P.kSize;
    let dy = i32(kh * P.dil) - padi;
    let dx = i32(kw * P.dil) - padi;
    let wRowBase = tap * kLimit;
    for (var c4_0 = 0u; c4_0 < P.Ci4; c4_0 += 4u) {
      let kBase = c4_0 * 4u;
      for (var xi = 0u; xi < ${xLoadsPerThread}u; xi++) {
        let xIdx = lid + xi * ${nThreads}u;
        let rm = xIdx >> 2u;
        let rk = xIdx & 3u;
        let gm = m0 + rm;
        let gc4 = c4_0 + rk;
        var xv = vec4f(0.0);
        if (gm < P.M && gc4 < P.Ci4) {
          let oy = gm / P.outW;
          let ox = gm - oy * P.outW;
          let iy = i32(oy * P.stride) + dy;
          let ix = i32(ox * P.stride) + dx;
          if (iy >= 0 && iy < inHi && ix >= 0 && ix < inWi) {
            xv = X[(u32(iy) * P.inW + u32(ix)) * P.Ci4 + gc4];
          }
        }
        tileX[xIdx] = xv;
      }
      ${loadWBody}
      workgroupBarrier();
      ${innerCompute}
      workgroupBarrier();
    }
  }
`
    : /* wgsl */ `
  let kLimit = P.K4 * 4u;
  let wRowBase = 0u;
  for (var c4_0 = 0u; c4_0 < P.K4; c4_0 += 4u) {
    let kBase = c4_0 * 4u;
    for (var xi = 0u; xi < ${xLoadsPerThread}u; xi++) {
      let xIdx = lid + xi * ${nThreads}u;
      let rm = xIdx >> 2u;
      let rk = xIdx & 3u;
      let gm = m0 + rm;
      let gc4 = c4_0 + rk;
      var xv = vec4f(0.0);
      if (gm < P.M && gc4 < P.K4) {
        xv = X[gm * P.K4 + gc4];
      }
      tileX[xIdx] = xv;
    }
    ${loadWBody}
    workgroupBarrier();
    ${innerCompute}
    workgroupBarrier();
  }
`;

  return /* wgsl */ `
${WGSL_COMMON}
${paramsStruct}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> X: array<vec4f>;
@group(0) @binding(2) var<storage, read> W: array<u32>;
@group(0) @binding(3) var<storage, read_write> Y: array<vec4f>;

var<workgroup> tileX: array<vec4f, ${tileXVecs}>;
var<workgroup> tileW: array<vec4f, ${tileWVecs}>;

fn epilogue(v_in: vec4f, sc: vec4f, bi: vec4f, outIdx: u32, flags: u32) -> vec4f {
  var v = fma(v_in, sc, bi);
  if ((flags & ${F_ACC_INPLACE}u) != 0u) { v = v + Y[outIdx]; }
  if ((flags & ${F_RELU}u) != 0u) { v = max(v, vec4f(0.0)); }
  else if ((flags & ${F_GELU}u) != 0u) { v = gelu4(v); }
  else if ((flags & ${F_SIGMOID}u) != 0u) { v = sigmoid4(v); }
  return v;
}

@compute @workgroup_size(${tx}, ${ty}, 1)
fn main(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_id) l3: vec3u,
) {
  let ltx = l3.x;
  let lty = l3.y;
  let lid = lty * ${tx}u + ltx;
  let n4_0 = wid.x * ${tx}u;
  let m0 = wid.y * ${tm}u;
  let isF32 = (P.flags & ${F_W_F32}u) != 0u;

  var acc0 = vec4f(0.0);
  var acc1 = vec4f(0.0);
  var acc2 = vec4f(0.0);
  var acc3 = vec4f(0.0);

  ${loopBody}

  let gn4 = n4_0 + ltx;
  if (gn4 >= P.N4) { return; }
  var sc = vec4f(1.0);
  if (!isF32) {
    let sp = P.sOff + gn4 * 4u;
    sc = vec4f(bitcast<f32>(W[sp]), bitcast<f32>(W[sp + 1u]), bitcast<f32>(W[sp + 2u]), bitcast<f32>(W[sp + 3u]));
  }
  var bi = vec4f(0.0);
  if ((P.flags & ${F_HAS_BIAS}u) != 0u) {
    let bp = P.bOff + gn4 * 4u;
    bi = vec4f(bitcast<f32>(W[bp]), bitcast<f32>(W[bp + 1u]), bitcast<f32>(W[bp + 2u]), bitcast<f32>(W[bp + 3u]));
  }
  let r0 = m0 + lty * 4u;
  if (r0 < P.M) { let i0 = r0 * P.N4 + gn4; Y[i0] = epilogue(acc0, sc, bi, i0, P.flags); }
  if (r0 + 1u < P.M) { let i1 = (r0 + 1u) * P.N4 + gn4; Y[i1] = epilogue(acc1, sc, bi, i1, P.flags); }
  if (r0 + 2u < P.M) { let i2 = (r0 + 2u) * P.N4 + gn4; Y[i2] = epilogue(acc2, sc, bi, i2, P.flags); }
  if (r0 + 3u < P.M) { let i3 = (r0 + 3u) * P.N4 + gn4; Y[i3] = epilogue(acc3, sc, bi, i3, P.flags); }
}
`;
}

// Fused DCNv2 (torchvision.ops.deform_conv2d) with 2*sigmoid(modulator), zero im2col memory!
// Tiled TM=32 pixels x TN=128 out-channels (workgroup 32x8 = 256 threads, 4x4 per thread).
// Each bilinearly-sampled input vec4f is reused across 128 output channels via shared memory.
const WGSL_DEFORM_CONV = /* wgsl */ `
${WGSL_COMMON}
struct Params {
  H: u32, W: u32, Ci4: u32, N4: u32,
  kSize: u32, pad: u32, omStride: u32, wOff: u32,
  sOff: u32, bOff: u32, flags: u32, M: u32,
}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> X: array<vec4f>;
@group(0) @binding(2) var<storage, read> OM: array<f32>;
@group(0) @binding(3) var<storage, read> W: array<u32>;
@group(0) @binding(4) var<storage, read_write> Y: array<vec4f>;

var<workgroup> sCoord: array<vec4f, 32>;  // (iy, ix, 2*sigmoid(mod), valid)
var<workgroup> tileX: array<vec4f, 128>;  // 32 pixels * 4 vec4f (16 ch) = 2 KB
var<workgroup> tileW: array<vec4f, 512>;  // 16 k * 32 vec4f (128 ch) = 8 KB

@compute @workgroup_size(32, 8, 1)
fn main(
  @builtin(workgroup_id) wid: vec3u,
  @builtin(local_invocation_id) l3: vec3u,
) {
  let ltx = l3.x; // 0..31 (n4)
  let lty = l3.y; // 0..7  (m/4)
  let lid = lty * 32u + ltx; // 0..255
  let n4_0 = wid.x * 32u;
  let m0 = wid.y * 32u;
  let isF32 = (P.flags & ${F_W_F32}u) != 0u;
  let k2 = P.kSize * P.kSize;
  let ciTotal = P.Ci4 * 4u;
  let Hf = f32(P.H);
  let Wf = f32(P.W);
  let Hi = i32(P.H);
  let Wi = i32(P.W);
  let padf = f32(P.pad);

  var acc0 = vec4f(0.0);
  var acc1 = vec4f(0.0);
  var acc2 = vec4f(0.0);
  var acc3 = vec4f(0.0);

  for (var tap = 0u; tap < k2; tap++) {
    let kh = tap / P.kSize;
    let kw = tap - kh * P.kSize;
    if (lid < 32u) {
      let gm = m0 + lid;
      if (gm < P.M) {
        let oy = gm / P.W;
        let ox = gm - oy * P.W;
        let obase = gm * P.omStride;
        let offY = OM[obase + tap * 2u];
        let offX = OM[obase + tap * 2u + 1u];
        let modL = OM[obase + k2 * 2u + tap];
        let iy = f32(oy) - padf + f32(kh) + offY;
        let ix = f32(ox) - padf + f32(kw) + offX;
        let ok = select(0.0, 1.0, iy > -1.0 && iy < Hf && ix > -1.0 && ix < Wf);
        sCoord[lid] = vec4f(iy, ix, 2.0 * sigmoid1(modL), ok);
      } else {
        sCoord[lid] = vec4f(0.0);
      }
    }
    workgroupBarrier();

    let wRowBase = tap * ciTotal;
    for (var c4_0 = 0u; c4_0 < P.Ci4; c4_0 += 4u) {
      if (lid < 128u) {
        let rm = lid >> 2u;
        let rk = lid & 3u;
        let gc4 = c4_0 + rk;
        let cd = sCoord[rm];
        var xv = vec4f(0.0);
        if (cd.w > 0.5 && gc4 < P.Ci4) {
          let y0 = i32(floor(cd.x));
          let x0 = i32(floor(cd.y));
          let y1 = y0 + 1;
          let x1 = x0 + 1;
          let ly = cd.x - f32(y0);
          let lx = cd.y - f32(x0);
          let hy = 1.0 - ly;
          let hx = 1.0 - lx;
          if (y0 >= 0 && y0 < Hi) {
            let r0 = u32(y0) * P.W;
            if (x0 >= 0 && x0 < Wi) { xv = fma(X[(r0 + u32(x0)) * P.Ci4 + gc4], vec4f(hy * hx), xv); }
            if (x1 >= 0 && x1 < Wi) { xv = fma(X[(r0 + u32(x1)) * P.Ci4 + gc4], vec4f(hy * lx), xv); }
          }
          if (y1 >= 0 && y1 < Hi) {
            let r1 = u32(y1) * P.W;
            if (x0 >= 0 && x0 < Wi) { xv = fma(X[(r1 + u32(x0)) * P.Ci4 + gc4], vec4f(ly * hx), xv); }
            if (x1 >= 0 && x1 < Wi) { xv = fma(X[(r1 + u32(x1)) * P.Ci4 + gc4], vec4f(ly * lx), xv); }
          }
          xv = xv * cd.z;
        }
        tileX[lid] = xv;
      }

      let kBase = c4_0 * 4u;
      for (var wi = 0u; wi < 2u; wi++) {
        let wIdx = lid + wi * 256u;
        let wk = wIdx >> 5u;
        let wn = wIdx & 31u;
        let gn4 = n4_0 + wn;
        let gk = kBase + wk;
        var wv = vec4f(0.0);
        if (gk < ciTotal && gn4 < P.N4) {
          let row = wRowBase + gk;
          if (isF32) {
            let p = P.wOff + (row * P.N4 + gn4) * 4u;
            wv = vec4f(bitcast<f32>(W[p]), bitcast<f32>(W[p + 1u]), bitcast<f32>(W[p + 2u]), bitcast<f32>(W[p + 3u]));
          } else {
            wv = unpack_i8x4(W[P.wOff + row * P.N4 + gn4]);
          }
        }
        tileW[wIdx] = wv;
      }
      workgroupBarrier();

      let aBase = lty * 16u;
      for (var k4 = 0u; k4 < 4u; k4++) {
        let a0 = tileX[aBase + k4];
        let a1 = tileX[aBase + 4u + k4];
        let a2 = tileX[aBase + 8u + k4];
        let a3 = tileX[aBase + 12u + k4];
        let wb = k4 * 128u + ltx;
        let b0 = tileW[wb];
        let b1 = tileW[wb + 32u];
        let b2 = tileW[wb + 64u];
        let b3 = tileW[wb + 96u];
        acc0 = fma(vec4f(a0.x), b0, fma(vec4f(a0.y), b1, fma(vec4f(a0.z), b2, fma(vec4f(a0.w), b3, acc0))));
        acc1 = fma(vec4f(a1.x), b0, fma(vec4f(a1.y), b1, fma(vec4f(a1.z), b2, fma(vec4f(a1.w), b3, acc1))));
        acc2 = fma(vec4f(a2.x), b0, fma(vec4f(a2.y), b1, fma(vec4f(a2.z), b2, fma(vec4f(a2.w), b3, acc2))));
        acc3 = fma(vec4f(a3.x), b0, fma(vec4f(a3.y), b1, fma(vec4f(a3.z), b2, fma(vec4f(a3.w), b3, acc3))));
      }
      workgroupBarrier();
    }
  }

  let gn4 = n4_0 + ltx;
  if (gn4 >= P.N4) { return; }
  var sc = vec4f(1.0);
  if (!isF32) {
    let sp = P.sOff + gn4 * 4u;
    sc = vec4f(bitcast<f32>(W[sp]), bitcast<f32>(W[sp + 1u]), bitcast<f32>(W[sp + 2u]), bitcast<f32>(W[sp + 3u]));
  }
  let bp = P.bOff + gn4 * 4u;
  let bi = vec4f(bitcast<f32>(W[bp]), bitcast<f32>(W[bp + 1u]), bitcast<f32>(W[bp + 2u]), bitcast<f32>(W[bp + 3u]));
  let doRelu = (P.flags & ${F_RELU}u) != 0u;
  let r0 = m0 + lty * 4u;
  if (r0 < P.M) {
    let v = fma(acc0, sc, bi);
    Y[r0 * P.N4 + gn4] = select(v, max(v, vec4f(0.0)), doRelu);
  }
  if (r0 + 1u < P.M) {
    let v = fma(acc1, sc, bi);
    Y[(r0 + 1u) * P.N4 + gn4] = select(v, max(v, vec4f(0.0)), doRelu);
  }
  if (r0 + 2u < P.M) {
    let v = fma(acc2, sc, bi);
    Y[(r0 + 2u) * P.N4 + gn4] = select(v, max(v, vec4f(0.0)), doRelu);
  }
  if (r0 + 3u < P.M) {
    let v = fma(acc3, sc, bi);
    Y[(r0 + 3u) * P.N4 + gn4] = select(v, max(v, vec4f(0.0)), doRelu);
  }
}
`;

// Two-pass LayerNorm over C = C4 * 4 (1 workgroup of 64 threads per token, 2D grid for M > 65535).
const WGSL_LAYER_NORM = /* wgsl */ `
struct Params {
  M: u32, C4: u32, gOff: u32, bOff: u32,
  gridX: u32, _p0: u32, _p1: u32, _p2: u32,
}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> X: array<vec4f>;
@group(0) @binding(2) var<storage, read> W: array<u32>;
@group(0) @binding(3) var<storage, read_write> Y: array<vec4f>;

var<workgroup> sRed: array<f32, 64>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) l3: vec3u) {
  let m = wid.y * P.gridX + wid.x;
  let tid = l3.x;
  let valid = m < P.M;
  let base = m * P.C4;
  let invC = 1.0 / f32(P.C4 * 4u);

  var sum = 0.0;
  if (valid) {
    for (var c = tid; c < P.C4; c += 64u) {
      let v = X[base + c];
      sum += v.x + v.y + v.z + v.w;
    }
  }
  sRed[tid] = sum;
  workgroupBarrier();
  for (var s = 32u; s > 0u; s >>= 1u) {
    if (tid < s) { sRed[tid] += sRed[tid + s]; }
    workgroupBarrier();
  }
  let mean = sRed[0] * invC;
  workgroupBarrier();

  var vsum = 0.0;
  if (valid) {
    for (var c = tid; c < P.C4; c += 64u) {
      let d = X[base + c] - vec4f(mean);
      vsum += dot(d, d);
    }
  }
  sRed[tid] = vsum;
  workgroupBarrier();
  for (var s = 32u; s > 0u; s >>= 1u) {
    if (tid < s) { sRed[tid] += sRed[tid + s]; }
    workgroupBarrier();
  }
  let rstd = inverseSqrt(sRed[0] * invC + 1e-5);

  if (valid) {
    for (var c = tid; c < P.C4; c += 64u) {
      let gp = P.gOff + c * 4u;
      let bp = P.bOff + c * 4u;
      let g = vec4f(bitcast<f32>(W[gp]), bitcast<f32>(W[gp + 1u]), bitcast<f32>(W[gp + 2u]), bitcast<f32>(W[gp + 3u]));
      let b = vec4f(bitcast<f32>(W[bp]), bitcast<f32>(W[bp + 1u]), bitcast<f32>(W[bp + 2u]), bitcast<f32>(W[bp + 3u]));
      Y[base + c] = fma((X[base + c] - vec4f(mean)) * rstd, g, b);
    }
  }
}
`;

// Fused Swin-T 7x7 WindowAttention (head_dim = 32 = 8 vec4f) with inline zero-pad (qkv_bias),
// cyclic shift, SW-MSA -100.0 region mask, relative position bias, online softmax, and unshift/crop.
// One workgroup (64 threads, 0..48 active) per (window, head). Shared mem = 2 * 49 * 8 * 16 = 12.5 KB.
const WGSL_SWIN_ATTN = /* wgsl */ `
struct Params {
  H: u32, W: u32, Hp: u32, Wp: u32,
  nWx: u32, numHeads: u32, shift: u32, rpbOff: u32,
  qkvBiasOff: u32, _p0: u32, _p1: u32, _p2: u32,
}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> QKV: array<vec4f>;
@group(0) @binding(2) var<storage, read> W: array<u32>;
@group(0) @binding(3) var<storage, read_write> OUT: array<vec4f>;

var<workgroup> sK: array<vec4f, 392>; // 49 * 8
var<workgroup> sV: array<vec4f, 392>; // 49 * 8
var<workgroup> sReg: array<u32, 49>;

fn load_bias4(c4: u32) -> vec4f {
  let p = P.qkvBiasOff + c4 * 4u;
  return vec4f(bitcast<f32>(W[p]), bitcast<f32>(W[p + 1u]), bitcast<f32>(W[p + 2u]), bitcast<f32>(W[p + 3u]));
}

fn region_of(sy: u32, sx: u32, Hp: u32, Wp: u32, sh: u32) -> u32 {
  let hr = select(select(2u, 1u, sy < Hp - sh), 0u, sy < Hp - 7u);
  let wr = select(select(2u, 1u, sx < Wp - sh), 0u, sx < Wp - 7u);
  return hr * 3u + wr;
}

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) l3: vec3u) {
  let winIdx = wid.x;
  let head = wid.y;
  let tid = l3.x;
  let wy = winIdx / P.nWx;
  let wx = winIdx - wy * P.nWx;
  let C4 = P.numHeads * 8u;
  let hOff = head * 8u;

  var q0 = vec4f(0.0); var q1 = vec4f(0.0); var q2 = vec4f(0.0); var q3 = vec4f(0.0);
  var q4 = vec4f(0.0); var q5 = vec4f(0.0); var q6 = vec4f(0.0); var q7 = vec4f(0.0);
  var py = 0u;
  var px = 0u;
  var inImg = false;
  var iy = 0u;
  var ix = 0u;
  var myReg = 0u;

  if (tid < 49u) {
    iy = tid / 7u;
    ix = tid - iy * 7u;
    let sy = wy * 7u + iy;
    let sx = wx * 7u + ix;
    py = (sy + P.shift) % P.Hp;
    px = (sx + P.shift) % P.Wp;
    inImg = (py < P.H) && (px < P.W);
    if (P.shift > 0u) {
      myReg = region_of(sy, sx, P.Hp, P.Wp, P.shift);
    }
    sReg[tid] = myReg;
    let kvBase = tid * 8u;
    if (inImg) {
      let tBase = (py * P.W + px) * (3u * C4) + hOff;
      let scale = 0.17677669529663687; // 1 / sqrt(32)
      q0 = QKV[tBase + 0u] * scale; q1 = QKV[tBase + 1u] * scale;
      q2 = QKV[tBase + 2u] * scale; q3 = QKV[tBase + 3u] * scale;
      q4 = QKV[tBase + 4u] * scale; q5 = QKV[tBase + 5u] * scale;
      q6 = QKV[tBase + 6u] * scale; q7 = QKV[tBase + 7u] * scale;
      let kBase = tBase + C4;
      let vBase = tBase + 2u * C4;
      for (var d = 0u; d < 8u; d++) {
        sK[kvBase + d] = QKV[kBase + d];
        sV[kvBase + d] = QKV[vBase + d];
      }
    } else {
      // Zero-padded input token after qkv linear equals qkv_bias (q is unused since cropped).
      for (var d = 0u; d < 8u; d++) {
        sK[kvBase + d] = load_bias4(C4 + hOff + d);
        sV[kvBase + d] = load_bias4(2u * C4 + hOff + d);
      }
    }
  }
  workgroupBarrier();

  if (!inImg) { return; }

  var o0 = vec4f(0.0); var o1 = vec4f(0.0); var o2 = vec4f(0.0); var o3 = vec4f(0.0);
  var o4 = vec4f(0.0); var o5 = vec4f(0.0); var o6 = vec4f(0.0); var o7 = vec4f(0.0);
  var mMax = -1e30;
  var lSum = 0.0;
  let hasShift = P.shift > 0u;

  for (var j = 0u; j < 49u; j++) {
    let jb = j * 8u;
    var sc = dot(q0, sK[jb + 0u]) + dot(q1, sK[jb + 1u])
           + dot(q2, sK[jb + 2u]) + dot(q3, sK[jb + 3u])
           + dot(q4, sK[jb + 4u]) + dot(q5, sK[jb + 5u])
           + dot(q6, sK[jb + 6u]) + dot(q7, sK[jb + 7u]);
    let jy = j / 7u;
    let jx = j - jy * 7u;
    let relIdx = (iy + 6u - jy) * 13u + (ix + 6u - jx);
    sc += bitcast<f32>(W[P.rpbOff + relIdx * P.numHeads + head]);
    if (hasShift && sReg[j] != myReg) {
      sc -= 100.0;
    }
    let mNew = max(mMax, sc);
    let alpha = exp(mMax - mNew);
    let wj = exp(sc - mNew);
    lSum = lSum * alpha + wj;
    let va = vec4f(alpha);
    let vw = vec4f(wj);
    o0 = fma(sV[jb + 0u], vw, o0 * va);
    o1 = fma(sV[jb + 1u], vw, o1 * va);
    o2 = fma(sV[jb + 2u], vw, o2 * va);
    o3 = fma(sV[jb + 3u], vw, o3 * va);
    o4 = fma(sV[jb + 4u], vw, o4 * va);
    o5 = fma(sV[jb + 5u], vw, o5 * va);
    o6 = fma(sV[jb + 6u], vw, o6 * va);
    o7 = fma(sV[jb + 7u], vw, o7 * va);
    mMax = mNew;
  }

  let invL = vec4f(1.0 / max(lSum, 1e-30));
  let oBase = (py * P.W + px) * C4 + hOff;
  OUT[oBase + 0u] = o0 * invL; OUT[oBase + 1u] = o1 * invL;
  OUT[oBase + 2u] = o2 * invL; OUT[oBase + 3u] = o3 * invL;
  OUT[oBase + 4u] = o4 * invL; OUT[oBase + 5u] = o5 * invL;
  OUT[oBase + 6u] = o6 * invL; OUT[oBase + 7u] = o7 * invL;
}
`;

// Swin PatchMerging gather: [x(2y,2x), x(2y+1,2x), x(2y,2x+1), x(2y+1,2x+1)] with odd-size zero pad.
const WGSL_PATCH_MERGE = /* wgsl */ `
struct Params { H: u32, W: u32, oH: u32, oW: u32, C4: u32, gridX: u32, _p0: u32, _p1: u32 }
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> X: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> Y: array<vec4f>;

@compute @workgroup_size(128, 1, 1)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) l3: vec3u) {
  let idx = (wid.y * P.gridX + wid.x) * 128u + l3.x;
  let total = P.oH * P.oW * P.C4;
  if (idx >= total) { return; }
  let c4 = idx % P.C4;
  let m = idx / P.C4;
  let oy = m / P.oW;
  let ox = m - oy * P.oW;
  let y0 = oy * 2u; let y1 = y0 + 1u;
  let x0 = ox * 2u; let x1 = x0 + 1u;
  let ob = m * (4u * P.C4) + c4;
  Y[ob] = X[(y0 * P.W + x0) * P.C4 + c4];
  var v1 = vec4f(0.0); if (y1 < P.H) { v1 = X[(y1 * P.W + x0) * P.C4 + c4]; }
  var v2 = vec4f(0.0); if (x1 < P.W) { v2 = X[(y0 * P.W + x1) * P.C4 + c4]; }
  var v3 = vec4f(0.0); if (y1 < P.H && x1 < P.W) { v3 = X[(y1 * P.W + x1) * P.C4 + c4]; }
  Y[ob + P.C4] = v1;
  Y[ob + 2u * P.C4] = v2;
  Y[ob + 3u * P.C4] = v3;
}
`;

// Bilinear resize on NHWC4 (supports both align_corners=0 pytorch_half_pixel and align_corners=1).
// Also supports writing into a channel slice of Y (dstC4 stride, dstOff4 offset) to fuse resize+concat!
const WGSL_RESIZE = /* wgsl */ `
struct Params {
  inH: u32, inW: u32, outH: u32, outW: u32,
  C4: u32, dstC4: u32, dstOff4: u32, alignCorners: u32,
  gridX: u32, _p0: u32, _p1: u32, _p2: u32,
}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> X: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> Y: array<vec4f>;

@compute @workgroup_size(128, 1, 1)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) l3: vec3u) {
  let idx = (wid.y * P.gridX + wid.x) * 128u + l3.x;
  let total = P.outH * P.outW * P.C4;
  if (idx >= total) { return; }
  let c4 = idx % P.C4;
  let m = idx / P.C4;
  let oy = m / P.outW;
  let ox = m - oy * P.outW;

  var sy = 0.0;
  var sx = 0.0;
  if (P.alignCorners != 0u) {
    if (P.outH > 1u) { sy = f32(oy) * f32(P.inH - 1u) / f32(P.outH - 1u); }
    if (P.outW > 1u) { sx = f32(ox) * f32(P.inW - 1u) / f32(P.outW - 1u); }
  } else {
    if (P.outH > 1u) { sy = clamp((f32(oy) + 0.5) * f32(P.inH) / f32(P.outH) - 0.5, 0.0, f32(P.inH - 1u)); }
    if (P.outW > 1u) { sx = clamp((f32(ox) + 0.5) * f32(P.inW) / f32(P.outW) - 0.5, 0.0, f32(P.inW - 1u)); }
  }
  let y0 = u32(floor(sy));
  let x0 = u32(floor(sx));
  let y1 = min(y0 + 1u, P.inH - 1u);
  let x1 = min(x0 + 1u, P.inW - 1u);
  let wy = sy - f32(y0);
  let wx = sx - f32(x0);
  let v00 = X[(y0 * P.inW + x0) * P.C4 + c4];
  let v01 = X[(y0 * P.inW + x1) * P.C4 + c4];
  let v10 = X[(y1 * P.inW + x0) * P.C4 + c4];
  let v11 = X[(y1 * P.inW + x1) * P.C4 + c4];
  let top = mix(v00, v01, wx);
  let bot = mix(v10, v11, wx);
  Y[m * P.dstC4 + P.dstOff4 + c4] = mix(top, bot, wy);
}
`;

// 2-way channel concat on NHWC4: Y[m, 0..A4) = A, Y[m, A4..A4+B4) = B.
const WGSL_CAT2 = /* wgsl */ `
struct Params { M: u32, A4: u32, B4: u32, gridX: u32 }
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> A: array<vec4f>;
@group(0) @binding(2) var<storage, read> B: array<vec4f>;
@group(0) @binding(3) var<storage, read_write> Y: array<vec4f>;

@compute @workgroup_size(128, 1, 1)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) l3: vec3u) {
  let idx = (wid.y * P.gridX + wid.x) * 128u + l3.x;
  let C4 = P.A4 + P.B4;
  if (idx >= P.M * C4) { return; }
  let c4 = idx % C4;
  let m = idx / C4;
  if (c4 < P.A4) { Y[idx] = A[m * P.A4 + c4]; }
  else { Y[idx] = B[m * P.B4 + (c4 - P.A4)]; }
}
`;

// In-place binary ops on NHWC4:
//   mode 0: Y[i] += B[i]
//   mode 1: Y[m, c4] = max(Y[m, c4] + B[c4], 0)   (ASPP GAP broadcast + ReLU)
//   mode 2: Y[m, c4] *= B[m].x                    (BiRefNet gdt_attn spatial gate)
const WGSL_BIN_INPLACE = /* wgsl */ `
struct Params { M: u32, C4: u32, mode: u32, gridX: u32 }
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> B: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> Y: array<vec4f>;

@compute @workgroup_size(128, 1, 1)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) l3: vec3u) {
  let idx = (wid.y * P.gridX + wid.x) * 128u + l3.x;
  if (idx >= P.M * P.C4) { return; }
  if (P.mode == 0u) {
    Y[idx] = Y[idx] + B[idx];
  } else if (P.mode == 1u) {
    let c4 = idx % P.C4;
    Y[idx] = max(Y[idx] + B[c4], vec4f(0.0));
  } else {
    let m = idx / P.C4;
    Y[idx] = Y[idx] * B[m].x;
  }
}
`;

// Global average pool over M = H*W -> [1, C4] (1 workgroup of 256 threads per c4).
const WGSL_GAP = /* wgsl */ `
struct Params { M: u32, C4: u32, _p0: u32, _p1: u32 }
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> X: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> Y: array<vec4f>;

var<workgroup> sSum: array<vec4f, 256>;

@compute @workgroup_size(256, 1, 1)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) l3: vec3u) {
  let c4 = wid.x;
  let tid = l3.x;
  var acc = vec4f(0.0);
  for (var m = tid; m < P.M; m += 256u) {
    acc += X[m * P.C4 + c4];
  }
  sSum[tid] = acc;
  workgroupBarrier();
  for (var s = 128u; s > 0u; s >>= 1u) {
    if (tid < s) { sSum[tid] += sSum[tid + s]; }
    workgroupBarrier();
  }
  if (tid == 0u) { Y[c4] = sSum[0] / f32(P.M); }
}
`;

// BiRefNet image2patches: einops 'b c (hg h) (wg w) -> b (c hg wg) h w' (NOT pixel_unshuffle!).
// wg is always a multiple of 4 (4, 8, 16, 32), so each output vec4f shares (c, gy) and 4 adjacent gx.
const WGSL_IMG2PATCHES = /* wgsl */ `
struct Params { inW: u32, h: u32, w: u32, hg: u32, wg: u32, C4: u32, gridX: u32, _p0: u32 }
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> IMG: array<vec4f>;
@group(0) @binding(2) var<storage, read_write> Y: array<vec4f>;

fn pick_ch(v: vec4f, c: u32) -> f32 {
  if (c == 0u) { return v.x; }
  if (c == 1u) { return v.y; }
  return v.z;
}

@compute @workgroup_size(128, 1, 1)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) l3: vec3u) {
  let idx = (wid.y * P.gridX + wid.x) * 128u + l3.x;
  if (idx >= P.h * P.w * P.C4) { return; }
  let c4 = idx % P.C4;
  let m = idx / P.C4;
  let y = m / P.w;
  let x = m - y * P.w;
  let oc0 = c4 * 4u;
  let gx0 = oc0 % P.wg;
  let tmp = oc0 / P.wg;
  let gy = tmp % P.hg;
  let ch = tmp / P.hg;
  let row = (gy * P.h + y) * P.inW + x;
  let v0 = pick_ch(IMG[row + gx0 * P.w], ch);
  let v1 = pick_ch(IMG[row + (gx0 + 1u) * P.w], ch);
  let v2 = pick_ch(IMG[row + (gx0 + 2u) * P.w], ch);
  let v3 = pick_ch(IMG[row + (gx0 + 3u) * P.w], ch);
  Y[idx] = vec4f(v0, v1, v2, v3);
}
`;

// BiRefNet p1_logit = dot(_p1[m, 0..96], out.p1.w[0..96]) at H/4 x W/4 (commutes with bilinear upsample!).
const WGSL_DOT_TO_1 = /* wgsl */ `
struct Params { M: u32, C4: u32, wOff: u32, gridX: u32 }
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> X: array<vec4f>;
@group(0) @binding(2) var<storage, read> W: array<u32>;
@group(0) @binding(3) var<storage, read_write> Y: array<f32>;

@compute @workgroup_size(128, 1, 1)
fn main(@builtin(workgroup_id) wid: vec3u, @builtin(local_invocation_id) l3: vec3u) {
  let m = (wid.y * P.gridX + wid.x) * 128u + l3.x;
  if (m >= P.M) { return; }
  let base = m * P.C4;
  var acc = 0.0;
  for (var c = 0u; c < P.C4; c++) {
    let wp = P.wOff + c * 4u;
    let wv = vec4f(bitcast<f32>(W[wp]), bitcast<f32>(W[wp + 1u]), bitcast<f32>(W[wp + 2u]), bitcast<f32>(W[wp + 3u]));
    acc += dot(X[base + c], wv);
  }
  Y[m] = acc;
}
`;

// BiRefNet fused final head: bilinear_up(p1_logit, align_corners=true) + exact contracted ipt_blk1(img)
// + sigmoid -> packed 4x u8 per u32. Exact at every pixel including 2px borders, 0 MB intermediate VRAM!
const WGSL_BIREF_FINAL = /* wgsl */ `
${WGSL_COMMON}
struct Params {
  H: u32, W: u32, pH: u32, pW: u32,
  mOff: u32, k5Off: u32, bOff: u32, _p0: u32,
}
@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<storage, read> P1: array<f32>;
@group(0) @binding(2) var<storage, read> IMG: array<vec4f>;
@group(0) @binding(3) var<storage, read> W: array<u32>;
@group(0) @binding(4) var<storage, read_write> OUT: array<u32>;

fn wf4(off: u32) -> vec4f {
  return vec4f(bitcast<f32>(W[off]), bitcast<f32>(W[off + 1u]), bitcast<f32>(W[off + 2u]), bitcast<f32>(W[off + 3u]));
}

fn eval_px(y: u32, x: u32) -> u32 {
  let sy = f32(y) * f32(P.pH - 1u) / f32(P.H - 1u);
  let sx = f32(x) * f32(P.pW - 1u) / f32(P.W - 1u);
  let y0 = u32(floor(sy)); let x0 = u32(floor(sx));
  let y1 = min(y0 + 1u, P.pH - 1u); let x1 = min(x0 + 1u, P.pW - 1u);
  let wy = sy - f32(y0); let wx = sx - f32(x0);
  let pTop = mix(P1[y0 * P.pW + x0], P1[y0 * P.pW + x1], wx);
  let pBot = mix(P1[y1 * P.pW + x0], P1[y1 * P.pW + x1], wx);
  var logit = mix(pTop, pBot, wy);

  if (y >= 2u && y + 2u < P.H && x >= 2u && x + 2u < P.W) {
    var acc = bitcast<f32>(W[P.bOff + 10u]);
    for (var dy = 0u; dy < 5u; dy++) {
      let row = (y + dy - 2u) * P.W + (x - 2u);
      let kb = P.k5Off + dy * 20u;
      acc += dot(IMG[row + 0u], wf4(kb + 0u));
      acc += dot(IMG[row + 1u], wf4(kb + 4u));
      acc += dot(IMG[row + 2u], wf4(kb + 8u));
      acc += dot(IMG[row + 3u], wf4(kb + 12u));
      acc += dot(IMG[row + 4u], wf4(kb + 16u));
    }
    logit += acc;
  } else {
    let Hi = i32(P.H);
    let Wi = i32(P.W);
    var acc = bitcast<f32>(W[P.bOff + 9u]);
    for (var i = 0u; i < 3u; i++) {
      let ny = i32(y) + i32(i) - 1;
      if (ny < 0 || ny >= Hi) { continue; }
      for (var j = 0u; j < 3u; j++) {
        let nx = i32(x) + i32(j) - 1;
        if (nx < 0 || nx >= Wi) { continue; }
        let ij = i * 3u + j;
        acc += bitcast<f32>(W[P.bOff + ij]);
        let mb = P.mOff + ij * 36u;
        for (var k = 0u; k < 3u; k++) {
          let my = ny + i32(k) - 1;
          if (my < 0 || my >= Hi) { continue; }
          for (var l = 0u; l < 3u; l++) {
            let mx = nx + i32(l) - 1;
            if (mx < 0 || mx >= Wi) { continue; }
            acc += dot(IMG[u32(my) * P.W + u32(mx)], wf4(mb + (k * 3u + l) * 4u));
          }
        }
      }
    }
    logit += acc;
  }
  return u32(clamp(round(sigmoid1(logit) * 255.0), 0.0, 255.0));
}

@compute @workgroup_size(16, 16, 1)
fn main(@builtin(global_invocation_id) gid: vec3u) {
  let x4 = gid.x;
  let y = gid.y;
  let w4 = P.W >> 2u;
  if (x4 >= w4 || y >= P.H) { return; }
  let x = x4 * 4u;
  let b0 = eval_px(y, x);
  let b1 = eval_px(y, x + 1u);
  let b2 = eval_px(y, x + 2u);
  let b3 = eval_px(y, x + 3u);
  OUT[y * w4 + x4] = b0 | (b1 << 8u) | (b2 << 16u) | (b3 << 24u);
}
`;

// ---------------------------------------------------------------------------
// Preprocessing (crop + bilinear resize align_corners=false + ImageNet norm)
// ---------------------------------------------------------------------------

function computeCrop(w, h, box) {
  if (!box) return { x: 0, y: 0, w, h };
  const bx = Number(box.x);
  const by = Number(box.y);
  const bw = Number(box.w);
  const bh = Number(box.h);
  if (!Number.isFinite(bx) || !Number.isFinite(by) || !Number.isFinite(bw) || !Number.isFinite(bh) || bw <= 0 || bh <= 0) {
    throw new Error("bd-ml: invalid box");
  }
  const px = bw * BOX_PAD_FRAC;
  const py = bh * BOX_PAD_FRAC;
  const x0 = Math.max(0, Math.min(w - 1, Math.floor(bx - px)));
  const y0 = Math.max(0, Math.min(h - 1, Math.floor(by - py)));
  const x1 = Math.max(x0 + 1, Math.min(w, Math.ceil(bx + bw + px)));
  const y1 = Math.max(y0 + 1, Math.min(h, Math.ceil(by + bh + py)));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function preprocessRgba(rgba, srcW, crop, size) {
  const out = new Float32Array(size * size * 4);
  const cw = crop.w;
  const ch = crop.h;
  const cx = crop.x;
  const cy = crop.y;
  const x0Arr = new Int32Array(size);
  const x1Arr = new Int32Array(size);
  const wxArr = new Float32Array(size);
  const sxScale = cw / size;
  const syScale = ch / size;
  for (let ox = 0; ox < size; ox++) {
    let sx = (ox + 0.5) * sxScale - 0.5;
    if (sx < 0) sx = 0;
    else if (sx > cw - 1) sx = cw - 1;
    const x0 = sx | 0;
    x0Arr[ox] = (cx + x0) * 4;
    x1Arr[ox] = (cx + (x0 + 1 < cw ? x0 + 1 : cw - 1)) * 4;
    wxArr[ox] = sx - x0;
  }
  const inv255 = 1 / 255;
  const m0 = IMAGENET_MEAN[0], m1 = IMAGENET_MEAN[1], m2 = IMAGENET_MEAN[2];
  const s0 = IMAGENET_INV_STD[0], s1 = IMAGENET_INV_STD[1], s2 = IMAGENET_INV_STD[2];
  const rowStride = srcW * 4;
  let dp = 0;
  for (let oy = 0; oy < size; oy++) {
    let sy = (oy + 0.5) * syScale - 0.5;
    if (sy < 0) sy = 0;
    else if (sy > ch - 1) sy = ch - 1;
    const y0 = sy | 0;
    const y1 = y0 + 1 < ch ? y0 + 1 : ch - 1;
    const wy = sy - y0;
    const iwy = 1 - wy;
    const r0 = (cy + y0) * rowStride;
    const r1 = (cy + y1) * rowStride;
    for (let ox = 0; ox < size; ox++) {
      const ix0 = x0Arr[ox];
      const ix1 = x1Arr[ox];
      const wx = wxArr[ox];
      const iwx = 1 - wx;
      const p00 = r0 + ix0, p01 = r0 + ix1, p10 = r1 + ix0, p11 = r1 + ix1;
      const w00 = iwy * iwx, w01 = iwy * wx, w10 = wy * iwx, w11 = wy * wx;
      const a00 = rgba[p00 + 3], a01 = rgba[p01 + 3], a10 = rgba[p10 + 3], a11 = rgba[p11 + 3];
      let r, g, b;
      if ((a00 & a01 & a10 & a11) === 255) {
        r = (rgba[p00] * w00 + rgba[p01] * w01 + rgba[p10] * w10 + rgba[p11] * w11) * inv255;
        g = (rgba[p00 + 1] * w00 + rgba[p01 + 1] * w01 + rgba[p10 + 1] * w10 + rgba[p11 + 1] * w11) * inv255;
        b = (rgba[p00 + 2] * w00 + rgba[p01 + 2] * w01 + rgba[p10 + 2] * w10 + rgba[p11 + 2] * w11) * inv255;
      } else {
        const f00 = a00 * inv255, f01 = a01 * inv255, f10 = a10 * inv255, f11 = a11 * inv255;
        const g00 = 128 * (1 - f00), g01 = 128 * (1 - f01), g10 = 128 * (1 - f10), g11 = 128 * (1 - f11);
        r = ((rgba[p00] * f00 + g00) * w00 + (rgba[p01] * f01 + g01) * w01 + (rgba[p10] * f10 + g10) * w10 + (rgba[p11] * f11 + g11) * w11) * inv255;
        g = ((rgba[p00 + 1] * f00 + g00) * w00 + (rgba[p01 + 1] * f01 + g01) * w01 + (rgba[p10 + 1] * f10 + g10) * w10 + (rgba[p11 + 1] * f11 + g11) * w11) * inv255;
        b = ((rgba[p00 + 2] * f00 + g00) * w00 + (rgba[p01 + 2] * f01 + g01) * w01 + (rgba[p10 + 2] * f10 + g10) * w10 + (rgba[p11 + 2] * f11 + g11) * w11) * inv255;
      }
      out[dp] = (r - m0) * s0;
      out[dp + 1] = (g - m1) * s1;
      out[dp + 2] = (b - m2) * s2;
      out[dp + 3] = 0;
      dp += 4;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Pooled GPUBuffer arena & batched command encoder
// ---------------------------------------------------------------------------

class BufferArena {
  constructor(device) {
    this.device = device;
    this.free = []; // { buf, size }
    this.all = new Set();
    this.totalBytes = 0;
    this.peakBytes = 0;
  }

  alloc(rawBytes) {
    const need = Math.max(256, (rawBytes + 4095) & ~4095);
    // Best-fit within [need, need * 1.5] (or +2 MiB for small buffers) to keep VRAM tight.
    const cap = Math.max(need + 2 * 1024 * 1024, Math.floor(need * 1.5));
    let bestIdx = -1;
    let bestSize = Infinity;
    for (let i = 0; i < this.free.length; i++) {
      const s = this.free[i].size;
      if (s >= need && s <= cap && s < bestSize) {
        bestSize = s;
        bestIdx = i;
        if (s === need) break;
      }
    }
    if (bestIdx >= 0) {
      const entry = this.free[bestIdx];
      this.free[bestIdx] = this.free[this.free.length - 1];
      this.free.pop();
      return entry;
    }
    const buf = this.device.createBuffer({
      size: need,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC,
    });
    const entry = { buf, size: need };
    this.all.add(entry);
    this.totalBytes += need;
    if (this.totalBytes > this.peakBytes) this.peakBytes = this.totalBytes;
    return entry;
  }

  release(entry) {
    if (!entry) return;
    this.free.push(entry);
  }

  destroyAll() {
    for (const entry of this.all) {
      try { entry.buf.destroy(); } catch {}
    }
    this.all.clear();
    this.free.length = 0;
    this.totalBytes = 0;
  }
}

function splitGrid1D(totalWg) {
  if (totalWg <= MAX_WG_DIM) return [Math.max(1, totalWg), 1];
  const gx = 4096;
  return [gx, Math.ceil(totalWg / gx)];
}

class ExecCtx {
  constructor(device, pipes, weightsBuf, tensors, arena, ubuf, uStride, signal) {
    this.device = device;
    this.pipes = pipes;
    this.weightsBuf = weightsBuf;
    this.tensors = tensors;
    this.arena = arena;
    this.ubuf = ubuf;
    this.uStride = uStride;
    this.uCpu = new ArrayBuffer(uStride * BATCH_DISPATCH_LIMIT);
    this.uU32 = new Uint32Array(this.uCpu);
    this.uF32 = new Float32Array(this.uCpu);
    this.signal = signal;
    this.enc = null;
    this.pass = null;
    this.count = 0;
    this.totalDispatches = 0;
  }

  t(name) {
    const e = this.tensors.get(name);
    if (!e) throw new Error(`bd-ml: missing tensor "${name}"`);
    return e;
  }

  allocT(h, w, c) {
    const c4 = (c + 3) >>> 2;
    const entry = this.arena.alloc(h * w * c4 * 16);
    return { entry, buf: entry.buf, h, w, c, c4 };
  }

  freeT(t) {
    if (t && t.entry) {
      this.arena.release(t.entry);
      t.entry = null;
      t.buf = null;
    }
  }

  _ensurePass() {
    if (!this.enc) {
      this.enc = this.device.createCommandEncoder();
      this.pass = this.enc.beginComputePass();
    }
  }

  flush() {
    if (!this.enc) return;
    this.pass.end();
    this.pass = null;
    if (this.count > 0) {
      this.device.queue.writeBuffer(this.ubuf, 0, this.uCpu, 0, this.count * this.uStride);
    }
    this.device.queue.submit([this.enc.finish()]);
    this.enc = null;
    this.count = 0;
  }

  dispatch(pipe, bufs, u32Vals, gx, gy = 1, gz = 1, f32Patch = null) {
    if (this.signal?.aborted) throw makeAbortError(this.signal);
    if (this.count >= BATCH_DISPATCH_LIMIT) this.flush();
    this._ensurePass();
    const slotOff = this.count * this.uStride;
    const wBase = slotOff >>> 2;
    for (let i = 0; i < u32Vals.length; i++) this.uU32[wBase + i] = u32Vals[i] >>> 0;
    if (f32Patch) {
      for (let i = 0; i < f32Patch.length; i += 2) {
        this.uF32[wBase + f32Patch[i]] = f32Patch[i + 1];
      }
    }
    const entries = new Array(bufs.length + 1);
    entries[0] = { binding: 0, resource: { buffer: this.ubuf, offset: slotOff, size: Math.max(16, u32Vals.length * 4) } };
    for (let i = 0; i < bufs.length; i++) {
      entries[i + 1] = { binding: i + 1, resource: { buffer: bufs[i] } };
    }
    const bg = this.device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries });
    this.pass.setPipeline(pipe);
    this.pass.setBindGroup(0, bg);
    this.pass.dispatchWorkgroups(gx, gy, gz);
    this.count++;
    this.totalDispatches++;
  }

  gemm(x, wName, bName, outC, { act = 0, out = null, accInplace = false } = {}) {
    const wt = this.t(wName);
    const bt = bName ? this.t(bName) : null;
    const M = x.h * x.w;
    const K4 = x.c4;
    const N4 = (outC + 3) >>> 2;
    const y = out || this.allocT(x.h, x.w, outC);
    let flags = act;
    if (bt) flags |= F_HAS_BIAS;
    if (wt.dtype === "f32") flags |= F_W_F32;
    if (accInplace) flags |= F_ACC_INPLACE;
    const useSmallN = N4 <= 4;
    const useSmallM = !useSmallN && M <= 1024;
    const pipe = useSmallN ? this.pipes.gemm64x16 : (useSmallM ? this.pipes.gemm16x64 : this.pipes.gemm64x64);
    const tx = useSmallN ? 4 : 16;
    const tm = useSmallM ? 16 : 64;
    this.dispatch(
      pipe,
      [x.buf, this.weightsBuf, y.buf],
      [M, K4, N4, wt.wOff, wt.sOff, bt ? bt.wOff : 0, flags, 0],
      Math.ceil(N4 / tx),
      Math.ceil(M / tm),
    );
    return y;
  }

  conv2d(x, wName, bName, outC, kSize, stride, pad, dil, { act = 0, outH = 0, outW = 0, out = null, accInplace = false } = {}) {
    if (kSize === 1 && stride === 1 && pad === 0) {
      return this.gemm(x, wName, bName, outC, { act, out, accInplace });
    }
    const wt = this.t(wName);
    const bt = bName ? this.t(bName) : null;
    const oH = outH || (((x.h + 2 * pad - dil * (kSize - 1) - 1) / stride) | 0) + 1;
    const oW = outW || (((x.w + 2 * pad - dil * (kSize - 1) - 1) / stride) | 0) + 1;
    const M = oH * oW;
    const N4 = (outC + 3) >>> 2;
    const y = out || this.allocT(oH, oW, outC);
    let flags = act;
    if (bt) flags |= F_HAS_BIAS;
    if (wt.dtype === "f32") flags |= F_W_F32;
    if (accInplace) flags |= F_ACC_INPLACE;
    const useSmallN = N4 <= 4;
    const useSmallM = !useSmallN && M <= 1024;
    const pipe = useSmallN ? this.pipes.conv64x16 : (useSmallM ? this.pipes.conv16x64 : this.pipes.conv64x64);
    const tx = useSmallN ? 4 : 16;
    const tm = useSmallM ? 16 : 64;
    this.dispatch(
      pipe,
      [x.buf, this.weightsBuf, y.buf],
      [x.h, x.w, oH, oW, x.c4, N4, kSize, stride, pad, dil, wt.wOff, wt.sOff, bt ? bt.wOff : 0, flags, M, 0],
      Math.ceil(N4 / tx),
      Math.ceil(M / tm),
    );
    return y;
  }

  deformConv(x, om, wName, bName, outC, kSize, pad, act = F_RELU) {
    const wt = this.t(wName);
    const bt = this.t(bName);
    const M = x.h * x.w;
    const N4 = (outC + 3) >>> 2;
    const y = this.allocT(x.h, x.w, outC);
    let flags = act | F_HAS_BIAS;
    if (wt.dtype === "f32") flags |= F_W_F32;
    this.dispatch(
      this.pipes.deformConv,
      [x.buf, om.buf, this.weightsBuf, y.buf],
      [x.h, x.w, x.c4, N4, kSize, pad, om.c4 * 4, wt.wOff, wt.sOff, bt.wOff, flags, M],
      Math.ceil(N4 / 32),
      Math.ceil(M / 32),
    );
    return y;
  }

  layerNorm(x, prefix) {
    const gt = this.t(`${prefix}.w`);
    const bt = this.t(`${prefix}.b`);
    const M = x.h * x.w;
    const y = this.allocT(x.h, x.w, x.c);
    const [gx, gy] = splitGrid1D(M);
    this.dispatch(this.pipes.layerNorm, [x.buf, this.weightsBuf, y.buf], [M, x.c4, gt.wOff, bt.wOff, gx, 0, 0, 0], gx, gy);
    return y;
  }

  swinAttn(qkv, h, w, numHeads, shift, rpbName, qkvBiasName) {
    const Hp = Math.ceil(h / 7) * 7;
    const Wp = Math.ceil(w / 7) * 7;
    const nWx = Wp / 7;
    const nWy = Hp / 7;
    const rpb = this.t(rpbName);
    const qb = this.t(qkvBiasName);
    const out = this.allocT(h, w, numHeads * 32);
    this.dispatch(
      this.pipes.swinAttn,
      [qkv.buf, this.weightsBuf, out.buf],
      [h, w, Hp, Wp, nWx, numHeads, shift, rpb.wOff, qb.wOff, 0, 0, 0],
      nWx * nWy,
      numHeads,
    );
    return out;
  }

  patchMerge(x) {
    const oH = (x.h + 1) >>> 1;
    const oW = (x.w + 1) >>> 1;
    const y = this.allocT(oH, oW, x.c * 4);
    const [gx, gy] = splitGrid1D(Math.ceil((oH * oW * x.c4) / 128));
    this.dispatch(this.pipes.patchMerge, [x.buf, y.buf], [x.h, x.w, oH, oW, x.c4, gx, 0, 0], gx, gy);
    return y;
  }

  resizeInto(x, dst, dstOff4, alignCorners) {
    const [gx, gy] = splitGrid1D(Math.ceil((dst.h * dst.w * x.c4) / 128));
    this.dispatch(
      this.pipes.resize,
      [x.buf, dst.buf],
      [x.h, x.w, dst.h, dst.w, x.c4, dst.c4, dstOff4, alignCorners ? 1 : 0, gx, 0, 0, 0],
      gx,
      gy,
    );
  }

  resize(x, oH, oW, alignCorners) {
    const y = this.allocT(oH, oW, x.c);
    this.resizeInto(x, y, 0, alignCorners);
    return y;
  }

  cat2(a, b) {
    const y = this.allocT(a.h, a.w, a.c + b.c);
    const M = a.h * a.w;
    const [gx, gy] = splitGrid1D(Math.ceil((M * (a.c4 + b.c4)) / 128));
    this.dispatch(this.pipes.cat2, [a.buf, b.buf, y.buf], [M, a.c4, b.c4, gx], gx, gy);
    return y;
  }

  binInplace(y, b, mode) {
    const M = y.h * y.w;
    const [gx, gy] = splitGrid1D(Math.ceil((M * y.c4) / 128));
    this.dispatch(this.pipes.binInplace, [b.buf, y.buf], [M, y.c4, mode, gx], gx, gy);
    return y;
  }

  gap(x) {
    const y = this.allocT(1, 1, x.c);
    this.dispatch(this.pipes.gap, [x.buf, y.buf], [x.h * x.w, x.c4, 0, 0], x.c4, 1);
    return y;
  }

  img2patches(img, h, w) {
    const hg = (img.h / h) | 0;
    const wg = (img.w / w) | 0;
    const c = 3 * hg * wg;
    const y = this.allocT(h, w, c);
    const [gx, gy] = splitGrid1D(Math.ceil((h * w * y.c4) / 128));
    this.dispatch(this.pipes.img2patches, [img.buf, y.buf], [img.w, h, w, hg, wg, y.c4, gx, 0], gx, gy);
    return y;
  }
}

// ---------------------------------------------------------------------------
// Model runners
// ---------------------------------------------------------------------------

const SWIN_DEPTHS = [2, 2, 6, 2];
const SWIN_HEADS = [3, 6, 12, 24];
const SWIN_DIMS = [96, 192, 384, 768];
const ASPP_KERNELS = [1, 1, 3, 7];

function runSwinT(ctx, imgT) {
  // PatchEmbed: Conv2d(3->96, k=4, s=4) + LayerNorm(96)
  const pe = ctx.conv2d(imgT, "pe.proj.w", "pe.proj.b", 96, 4, 4, 0, 1);
  let x = ctx.layerNorm(pe, "pe.norm");
  ctx.freeT(pe);

  const outs = [];
  for (let li = 0; li < 4; li++) {
    const dim = SWIN_DIMS[li];
    const heads = SWIN_HEADS[li];
    const depth = SWIN_DEPTHS[li];
    for (let bi = 0; bi < depth; bi++) {
      const p = `s${li}.b${bi}`;
      const shift = (bi & 1) === 0 ? 0 : 3;
      const n1 = ctx.layerNorm(x, `${p}.n1`);
      const qkv = ctx.gemm(n1, `${p}.qkv.w`, `${p}.qkv.b`, dim * 3);
      ctx.freeT(n1);
      const attn = ctx.swinAttn(qkv, x.h, x.w, heads, shift, `${p}.rpb`, `${p}.qkv.b`);
      ctx.freeT(qkv);
      // x += proj(attn)
      ctx.gemm(attn, `${p}.proj.w`, `${p}.proj.b`, dim, { out: x, accInplace: true });
      ctx.freeT(attn);

      const n2 = ctx.layerNorm(x, `${p}.n2`);
      const h = ctx.gemm(n2, `${p}.fc1.w`, `${p}.fc1.b`, dim * 4, { act: F_GELU });
      ctx.freeT(n2);
      // x += fc2(h)
      ctx.gemm(h, `${p}.fc2.w`, `${p}.fc2.b`, dim, { out: x, accInplace: true });
      ctx.freeT(h);
    }
    outs.push(ctx.layerNorm(x, `s${li}.on`));
    if (li < 3) {
      const pm = ctx.patchMerge(x);
      ctx.freeT(x);
      const pmn = ctx.layerNorm(pm, `s${li}.dn`);
      ctx.freeT(pm);
      x = ctx.gemm(pmn, `s${li}.dr.w`, null, dim * 2);
      ctx.freeT(pmn);
    } else {
      ctx.freeT(x);
    }
  }
  return outs;
}

function runBasicDecBlk(ctx, x, prefix, outC) {
  // conv_in (+ folded BN) + ReLU -> 64 ch
  const h = ctx.conv2d(x, `${prefix}.ci.w`, `${prefix}.ci.b`, 64, 3, 1, 1, 1, { act: F_RELU });
  ctx.freeT(x);

  // ASPPDeformable with streaming 1x1 accumulation (never materializes 1280-ch concat!).
  const ap = `${prefix}.a`;
  const gm = ctx.gap(h);
  const g256 = ctx.gemm(gm, `${ap}.gap.w`, `${ap}.gap.b`, 256, { act: F_RELU });
  ctx.freeT(gm);
  const g64 = ctx.gemm(g256, `${ap}.p4.w`, `${ap}.p.b`, 64);
  ctx.freeT(g256);

  let acc = null;
  for (let i = 0; i < 4; i++) {
    const k = ASPP_KERNELS[i];
    const pad = k >>> 1;
    const bp = `${ap}.b${i}`;
    const om = ctx.conv2d(h, `${bp}.om.w`, `${bp}.om.b`, 3 * k * k, k, 1, pad, 1);
    const br = ctx.deformConv(h, om, `${bp}.reg.w`, `${bp}.reg.b`, 256, k, pad, F_RELU);
    ctx.freeT(om);
    if (i === 0) {
      acc = ctx.gemm(br, `${ap}.p0.w`, null, 64);
    } else {
      ctx.gemm(br, `${ap}.p${i}.w`, null, 64, { out: acc, accInplace: true });
    }
    ctx.freeT(br);
  }
  ctx.freeT(h);
  ctx.binInplace(acc, g64, 1); // acc = relu(acc + g64)
  ctx.freeT(g64);

  // conv_out (+ folded BN), NO ReLU!
  const y = ctx.conv2d(acc, `${prefix}.co.w`, `${prefix}.co.b`, outC, 3, 1, 1, 1);
  ctx.freeT(acc);
  return y;
}

function runIptCat(ctx, feat, imgT, idx, outC) {
  const patches = ctx.img2patches(imgT, feat.h, feat.w);
  const c1 = ctx.conv2d(patches, `ipt${idx}.c1.w`, `ipt${idx}.c1.b`, 64, 3, 1, 1, 1);
  ctx.freeT(patches);
  const c2 = ctx.conv2d(c1, `ipt${idx}.c2.w`, `ipt${idx}.c2.b`, outC, 3, 1, 1, 1);
  ctx.freeT(c1);
  const cat = ctx.cat2(feat, c2);
  ctx.freeT(feat);
  ctx.freeT(c2);
  return cat;
}

function runGdtGate(ctx, p, idx) {
  const g = ctx.conv2d(p, `gdt${idx}.w`, `gdt${idx}.b`, 16, 3, 1, 1, 1, { act: F_RELU });
  const a = ctx.gemm(g, `gdta${idx}.w`, `gdta${idx}.b`, 1, { act: F_SIGMOID });
  ctx.freeT(g);
  ctx.binInplace(p, a, 2); // p *= a.x
  ctx.freeT(a);
  return p;
}

function runBiRefNetLite(ctx, imgT, size) {
  // 1. Dual-scale Swin-T encoder (mul_scl_ipt = 'cat', align_corners = true)
  const full = runSwinT(ctx, imgT);
  const halfImg = ctx.resize(imgT, size >>> 1, size >>> 1, true);
  const half = runSwinT(ctx, halfImg);
  ctx.freeT(halfImg);

  const enc = new Array(4);
  for (let i = 0; i < 4; i++) {
    const f = full[i];
    const h = half[i];
    const cat = ctx.allocT(f.h, f.w, f.c * 2);
    ctx.resizeInto(f, cat, 0, true);
    ctx.freeT(f);
    ctx.resizeInto(h, cat, f.c4, true);
    ctx.freeT(h);
    enc[i] = cat;
  }
  const [x1, x2, x3, x4Raw] = enc; // 192, 384, 768, 1536

  // cxt_num = 3: cat([up/dn(x1), up/dn(x2), up/dn(x3), x4]) -> 2880 ch at H/32 x W/32
  const x4Cxt = ctx.allocT(x4Raw.h, x4Raw.w, 192 + 384 + 768 + 1536);
  ctx.resizeInto(x1, x4Cxt, 0, true);
  ctx.resizeInto(x2, x4Cxt, 192 >>> 2, true);
  ctx.resizeInto(x3, x4Cxt, (192 + 384) >>> 2, true);
  ctx.resizeInto(x4Raw, x4Cxt, (192 + 384 + 768) >>> 2, true);
  ctx.freeT(x4Raw);

  // 2. Squeeze block: 2880 -> 1536
  let x4 = runBasicDecBlk(ctx, x4Cxt, "sq", 1536);

  // 3. Decoder (channels = [1536, 768, 384, 192])
  // Stage 4: (1536 + 192) -> 768
  x4 = runIptCat(ctx, x4, imgT, 5, 192);
  let p4 = runBasicDecBlk(ctx, x4, "d4", 768);
  p4 = runGdtGate(ctx, p4, 4);
  let p3 = ctx.resize(p4, x3.h, x3.w, true);
  ctx.freeT(p4);
  ctx.gemm(x3, "lat4.w", "lat4.b", 768, { out: p3, accInplace: true });
  ctx.freeT(x3);

  // Stage 3: (768 + 192) -> 384
  p3 = runIptCat(ctx, p3, imgT, 4, 192);
  p3 = runBasicDecBlk(ctx, p3, "d3", 384);
  p3 = runGdtGate(ctx, p3, 3);
  let p2 = ctx.resize(p3, x2.h, x2.w, true);
  ctx.freeT(p3);
  ctx.gemm(x2, "lat3.w", "lat3.b", 384, { out: p2, accInplace: true });
  ctx.freeT(x2);

  // Stage 2: (384 + 96) -> 192
  p2 = runIptCat(ctx, p2, imgT, 3, 96);
  p2 = runBasicDecBlk(ctx, p2, "d2", 192);
  p2 = runGdtGate(ctx, p2, 2);
  let p1 = ctx.resize(p2, x1.h, x1.w, true);
  ctx.freeT(p2);
  ctx.gemm(x1, "lat2.w", "lat2.b", 192, { out: p1, accInplace: true });
  ctx.freeT(x1);

  // Stage 1: (192 + 48) -> 96 (at H/4 x W/4)
  p1 = runIptCat(ctx, p1, imgT, 2, 48);
  p1 = runBasicDecBlk(ctx, p1, "d1", 96);

  // 4. Exact fused output head: dot(p1, out.p1.w) at H/4 x W/4 -> bilinear_up + contracted ipt_blk1 + sigmoid
  const pH = p1.h, pW = p1.w;
  const pM = pH * pW;
  const p1Logit = ctx.arena.alloc(pM * 4);
  const pw = ctx.t("out.p1.w");
  const [dgx, dgy] = splitGrid1D(Math.ceil(pM / 128));
  ctx.dispatch(ctx.pipes.dotTo1, [p1.buf, ctx.weightsBuf, p1Logit.buf], [pM, p1.c4, pw.wOff, dgx], dgx, dgy);
  ctx.freeT(p1);

  const outEntry = ctx.arena.alloc(size * size);
  const mt = ctx.t("out.ipt.m");
  const k5t = ctx.t("out.ipt.k5");
  const bt = ctx.t("out.ipt.b");
  ctx.dispatch(
    ctx.pipes.birefFinal,
    [p1Logit.buf, imgT.buf, ctx.weightsBuf, outEntry.buf],
    [size, size, pH, pW, mt.wOff, k5t.wOff, bt.wOff, 0],
    Math.ceil((size >>> 2) / 16),
    Math.ceil(size / 16),
  );
  ctx.arena.release(p1Logit);
  ctx.freeT(imgT);
  return outEntry;
}

// ---------------------------------------------------------------------------
// Pipeline compilation, same-origin fetch + CacheStorage, and public factory
// ---------------------------------------------------------------------------

function makeAbortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const err = new Error("bd-ml: aborted");
  err.name = "AbortError";
  return err;
}

function resolveSameOriginUrl(baseUrl, relUrl) {
  const originBase = globalThis.location?.href;
  const raw = baseUrl ? `${baseUrl.replace(/\/+$/, "")}${relUrl}` : relUrl;
  if (!originBase) return raw;
  const u = new URL(raw, originBase);
  if (u.origin !== new URL(originBase).origin) {
    throw new Error(`bd-ml: cross-origin model URL blocked (${u.origin})`);
  }
  return u.href;
}

async function openCacheSafe() {
  try {
    if (typeof caches === "undefined" || !caches?.open) return null;
    return await caches.open(CACHE_NAME);
  } catch {
    return null;
  }
}

async function readStreamWithProgress(resp, expectedTotal, onChunk, signal) {
  const cl = Number(resp.headers?.get?.("content-length") || 0);
  const ce = resp.headers?.get?.("content-encoding") || "";
  // When Content-Encoding is present, Content-Length is compressed bytes while reader yields decoded bytes.
  const total = (!ce && cl > 0) ? cl : (expectedTotal || 0);
  if (!resp.body?.getReader) {
    const ab = await resp.arrayBuffer();
    if (signal?.aborted) throw makeAbortError(signal);
    const u8 = new Uint8Array(ab);
    onChunk(u8.byteLength, Math.max(total, u8.byteLength));
    return u8;
  }
  const reader = resp.body.getReader();
  const chunks = [];
  let loaded = 0;
  try {
    for (;;) {
      if (signal?.aborted) {
        try { await reader.cancel(); } catch {}
        throw makeAbortError(signal);
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength) {
        loaded += value.byteLength;
        if (loaded > MAX_MODEL_BYTES) {
          try { await reader.cancel(); } catch {}
          throw new Error("bd-ml: model response exceeds size limit");
        }
        chunks.push(value);
        onChunk(loaded, total > 0 ? Math.max(total, loaded) : 0);
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(loaded);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

async function compilePipelines(device, existing) {
  const pipes = existing || {};
  const need = [];
  const add = (key, code) => {
    if (!pipes[key]) need.push([key, code]);
  };
  add("gemm64x64", makeGemmWgsl(16, 16, false));
  add("gemm64x16", makeGemmWgsl(4, 16, false));
  add("gemm16x64", makeGemmWgsl(16, 4, false));
  add("conv64x64", makeGemmWgsl(16, 16, true));
  add("conv64x16", makeGemmWgsl(4, 16, true));
  add("conv16x64", makeGemmWgsl(16, 4, true));
  add("resize", WGSL_RESIZE);
  add("cat2", WGSL_CAT2);
  add("binInplace", WGSL_BIN_INPLACE);
  add("deformConv", WGSL_DEFORM_CONV);
  add("layerNorm", WGSL_LAYER_NORM);
  add("swinAttn", WGSL_SWIN_ATTN);
  add("patchMerge", WGSL_PATCH_MERGE);
  add("gap", WGSL_GAP);
  add("img2patches", WGSL_IMG2PATCHES);
  add("dotTo1", WGSL_DOT_TO_1);
  add("birefFinal", WGSL_BIREF_FINAL);
  if (need.length === 0) return pipes;
  const built = await Promise.all(
    need.map(([key, code]) => {
      const module = device.createShaderModule({ label: `bd-ml:${key}`, code });
      return device.createComputePipelineAsync({
        label: `bd-ml:${key}`,
        layout: "auto",
        compute: { module, entryPoint: "main" },
      });
    }),
  );
  for (let i = 0; i < need.length; i++) pipes[need[i][0]] = built[i];
  return pipes;
}

export function createBdMl({ getDevice, baseUrl = "", onProgress } = {}) {
  let device = null;
  let ownsDevice = false;
  let devicePromise = null;
  let pipes = null;
  let ubuf = null;
  let uStride = 256;
  let disposed = false;
  let runChain = Promise.resolve();
  const loadedArch = new Map(); // arch -> { arch, meta, tensors, weightsBuf, bytes }
  let fastSeg = null;
  let fastLoaded = false;
  let fastInitPromise = null;
  const inflightArch = new Map(); // arch -> Promise<{ model, downloadMs }>

  function emit(ev) {
    if (typeof onProgress === "function") {
      try { onProgress(ev); } catch {}
    }
  }

  function resetDeviceState() {
    if (fastSeg) {
      try { fastSeg.dispose(); } catch {}
      fastSeg = null;
    }
    fastLoaded = false;
    fastInitPromise = null;
    for (const m of loadedArch.values()) {
      try { m.weightsBuf.destroy(); } catch {}
    }
    loadedArch.clear();
    if (ubuf) {
      try { ubuf.destroy(); } catch {}
      ubuf = null;
    }
    pipes = null;
    if (device && ownsDevice) {
      try { device.destroy(); } catch {}
    }
    device = null;
    ownsDevice = false;
    devicePromise = null;
  }

  async function ensureDevice() {
    if (disposed) throw new Error("bd-ml: disposed");
    if (device) return device;
    if (devicePromise) return devicePromise;
    devicePromise = (async () => {
      let ext = null;
      if (typeof getDevice === "function") {
        try { ext = await getDevice(); } catch { ext = null; }
      }
      // Reuse caller's GPUDevice if it already has >= 256 MiB storage/buffer limits (or adapter can't beat it).
      if (
        ext &&
        ext.limits &&
        ext.limits.maxStorageBufferBindingSize >= WANTED_BUF_LIMIT &&
        ext.limits.maxBufferSize >= WANTED_BUF_LIMIT
      ) {
        device = ext;
        ownsDevice = false;
      } else {
        if (typeof navigator === "undefined" || !navigator.gpu?.requestAdapter) {
          if (ext && ext.limits?.maxStorageBufferBindingSize >= 128 * 1024 * 1024) {
            device = ext;
            ownsDevice = false;
          } else {
            throw new Error("bd-ml: WebGPU is not available");
          }
        } else {
          const adapter =
            (await navigator.gpu.requestAdapter({ powerPreference: "high-performance" })) ||
            (await navigator.gpu.requestAdapter());
          if (!adapter) {
            if (ext && ext.limits?.maxStorageBufferBindingSize >= 128 * 1024 * 1024) {
              device = ext;
              ownsDevice = false;
            } else {
              throw new Error("bd-ml: no WebGPU adapter available");
            }
          } else {
            const wantStorage = Math.min(adapter.limits.maxStorageBufferBindingSize, WANTED_BUF_LIMIT);
            const wantBuf = Math.min(adapter.limits.maxBufferSize, WANTED_BUF_LIMIT);
            if (
              ext &&
              ext.limits &&
              ext.limits.maxStorageBufferBindingSize >= wantStorage &&
              ext.limits.maxBufferSize >= wantBuf
            ) {
              device = ext;
              ownsDevice = false;
            } else {
              device = await adapter.requestDevice({
                label: "bd-ml",
                requiredLimits: {
                  maxStorageBufferBindingSize: wantStorage,
                  maxBufferSize: wantBuf,
                },
              });
              ownsDevice = true;
            }
          }
        }
      }
      if (disposed) {
        if (ownsDevice) { try { device.destroy(); } catch {} }
        device = null;
        throw new Error("bd-ml: disposed");
      }
      const bound = device;
      bound.lost?.then(() => {
        if (device === bound) resetDeviceState();
      }).catch(() => {});
      uStride = Math.max(256, bound.limits.minUniformBufferOffsetAlignment || 256);
      ubuf = bound.createBuffer({
        label: "bd-ml:uniforms",
        size: uStride * BATCH_DISPATCH_LIMIT,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
      });
      return bound;
    })();
    try {
      return await devicePromise;
    } catch (err) {
      devicePromise = null;
      throw err;
    }
  }

  async function isSupported() {
    if (disposed) return false;
    if (device) return true;
    if (typeof getDevice === "function") {
      try {
        const ext = await getDevice();
        if (ext && ext.limits?.maxStorageBufferBindingSize >= 128 * 1024 * 1024) return true;
      } catch {}
    }
    if (typeof navigator === "undefined" || !navigator.gpu?.requestAdapter) return false;
    try {
      const a = await navigator.gpu.requestAdapter();
      return Boolean(a);
    } catch {
      return false;
    }
  }

  async function getCachedFlags() {
    const cache = await openCacheSafe();
    if (!cache) return { fast: false, hd: false, ultra: false };
    try {
      const u2Url = resolveSameOriginUrl(baseUrl, BD_ML_MODELS.fast.url);
      const biUrl = resolveSameOriginUrl(baseUrl, BD_ML_MODELS.hd.url);
      const [mU2, mBi] = await Promise.all([cache.match(u2Url), cache.match(biUrl)]);
      const hasBi = Boolean(mBi);
      return { fast: Boolean(mU2), hd: hasBi, ultra: hasBi };
    } catch {
      return { fast: false, hd: false, ultra: false };
    }
  }

  function getLoadedFlags() {
    const hasBi = loadedArch.has("birefnet-lite");
    return { fast: fastLoaded, hd: hasBi, ultra: hasBi };
  }

  async function status() {
    const [supported, cached] = await Promise.all([isSupported(), getCachedFlags()]);
    return { supported, cached, loaded: getLoadedFlags() };
  }

  async function fetchModelBytes(spec, modelId, signal) {
    const url = resolveSameOriginUrl(baseUrl, spec.url);
    const cache = await openCacheSafe();
    if (cache) {
      try {
        const hit = await cache.match(url);
        if (hit && hit.ok) {
          const ab = await hit.arrayBuffer();
          if (signal?.aborted) throw makeAbortError(signal);
          const u8 = new Uint8Array(ab);
          emit({ model: modelId, loaded: u8.byteLength, total: u8.byteLength, pct: 100, phase: "download" });
          return { bytes: u8, fromCache: true };
        }
      } catch (err) {
        if (err?.name === "AbortError") throw err;
      }
    }

    emit({ model: modelId, loaded: 0, total: spec.bytes, pct: 0, phase: "download" });
    const resp = await fetch(url, { credentials: "same-origin", signal });
    if (!resp.ok) throw new Error(`bd-ml: failed to fetch ${spec.url} (HTTP ${resp.status})`);
    let lastPct = -1;
    const bytes = await readStreamWithProgress(
      resp,
      spec.bytes,
      (loaded, total) => {
        const pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
        if (pct !== lastPct || loaded === total) {
          lastPct = pct;
          emit({ model: modelId, loaded, total, pct, phase: "download" });
        }
      },
      signal,
    );
    return { bytes, fromCache: false, cache, url };
  }

  async function ensureModel(modelId, signal) {
    if (signal?.aborted) throw makeAbortError(signal);
    const spec = BD_ML_MODELS[modelId];
    const existing = loadedArch.get(spec.arch);
    if (existing && device) return { model: existing, downloadMs: 0 };

    const pending = inflightArch.get(spec.arch);
    if (pending) {
      const res = await pending;
      if (signal?.aborted) throw makeAbortError(signal);
      return { model: res.model, downloadMs: 0 };
    }

    const job = (async () => {
      const t0 = performance.now();
      const [dev, fetched] = await Promise.all([ensureDevice(), fetchModelBytes(spec, modelId, signal)]);
      let parsed;
      try {
        parsed = parseBdml(fetched.bytes, spec.arch);
      } catch (err) {
        // Evict a corrupted CacheStorage entry and re-fetch once from network.
        if (fetched.fromCache) {
          const cache = await openCacheSafe();
          const url = resolveSameOriginUrl(baseUrl, spec.url);
          try { await cache?.delete(url); } catch {}
          const retry = await fetchModelBytes(spec, modelId, signal);
          parsed = parseBdml(retry.bytes, spec.arch);
          if (retry.cache) {
            try {
              await retry.cache.put(retry.url, new Response(retry.bytes, { headers: { "Content-Type": "application/octet-stream" } }));
            } catch {}
          }
        } else {
          throw err;
        }
      }
      if (!fetched.fromCache && fetched.cache) {
        try {
          await fetched.cache.put(
            fetched.url,
            new Response(fetched.bytes, { headers: { "Content-Type": "application/octet-stream" } }),
          );
        } catch {}
      }
      const downloadMs = Math.round((performance.now() - t0) * 10) / 10;
      if (signal?.aborted) throw makeAbortError(signal);
      if (disposed) throw new Error("bd-ml: disposed");

      emit({ model: modelId, loaded: 0, total: 1, pct: 0, phase: "compile" });
      const weightsBuf = dev.createBuffer({
        label: `bd-ml:weights:${spec.arch}`,
        size: parsed.payload.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      dev.queue.writeBuffer(weightsBuf, 0, parsed.payload.buffer, parsed.payload.byteOffset, parsed.payload.byteLength);
      try {
        pipes = await compilePipelines(dev, pipes);
      } catch (err) {
        try { weightsBuf.destroy(); } catch {}
        throw err;
      }
      if (disposed || device !== dev) {
        try { weightsBuf.destroy(); } catch {}
        throw new Error("bd-ml: device lost or disposed during load");
      }
      emit({ model: modelId, loaded: 1, total: 1, pct: 100, phase: "compile" });

      const entry = {
        arch: parsed.arch,
        meta: parsed.meta,
        tensors: parsed.tensors,
        weightsBuf,
        bytes: parsed.payload.byteLength,
      };
      loadedArch.set(spec.arch, entry);
      return { model: entry, downloadMs };
    })();

    inflightArch.set(spec.arch, job);
    try {
      return await job;
    } finally {
      if (inflightArch.get(spec.arch) === job) inflightArch.delete(spec.arch);
    }
  }

  async function resolveId(modelId) {
    if (modelId === "auto" || modelId == null) {
      const loaded = getLoadedFlags();
      if (loaded.hd) return "hd";
      const cached = await getCachedFlags();
      return resolveBdMlModel("auto", { cached, loaded });
    }
    return resolveBdMlModel(modelId);
  }

  async function ensureFast(signal) {
    if (signal?.aborted) throw makeAbortError(signal);
    if (fastSeg && fastLoaded && device) return { seg: fastSeg, downloadMs: 0, modelUrl: null };
    if (fastInitPromise) {
      const r = await fastInitPromise;
      if (signal?.aborted) throw makeAbortError(signal);
      return { seg: r.seg, downloadMs: 0, modelUrl: null };
    }
    const job = (async () => {
      const t0 = performance.now();
      const spec = BD_ML_MODELS.fast;
      const modUrl = resolveSameOriginUrl(baseUrl, FAST_MODULE_URL);
      const netUrl = resolveSameOriginUrl(baseUrl, spec.url);
      const [dev, mod, fetched] = await Promise.all([
        ensureDevice(),
        import(modUrl),
        fetchModelBytes(spec, "fast", signal),
      ]);
      if (signal?.aborted) throw makeAbortError(signal);
      if (disposed || device !== dev) throw new Error("bd-ml: device lost or disposed during load");
      if (typeof mod?.createSegmenter !== "function") {
        throw new Error("bd-ml: bd-seg-webgpu.js missing createSegmenter");
      }
      const downloadMs = Math.round((performance.now() - t0) * 10) / 10;
      const seg = fastSeg || mod.createSegmenter();
      fastSeg = seg;
      emit({ model: "fast", loaded: 0, total: 1, pct: 0, phase: "compile" });
      // Warm via a 1x1 input using the already-fetched bytes (blob URL avoids a 2nd fetch;
      // falls back to same-origin netUrl if a strict CSP blocks blob: fetches).
      let blobUrl = null;
      let ok = false;
      try {
        if (typeof URL?.createObjectURL === "function" && typeof Blob === "function") {
          blobUrl = URL.createObjectURL(new Blob([fetched.bytes], { type: "application/octet-stream" }));
          ok = Boolean(await seg.run(new Uint8Array(4), 1, 1, { device: dev, modelUrl: blobUrl, pad: BOX_PAD_FRAC }));
        }
        if (!ok) {
          if (fetched.fromCache) {
            const cache = await openCacheSafe();
            try { await cache?.delete(netUrl); } catch {}
          }
          ok = Boolean(await seg.run(new Uint8Array(4), 1, 1, { device: dev, modelUrl: netUrl, pad: BOX_PAD_FRAC }));
        } else if (!fetched.fromCache && fetched.cache) {
          try {
            await fetched.cache.put(
              fetched.url,
              new Response(fetched.bytes, { headers: { "Content-Type": "application/octet-stream" } }),
            );
          } catch {}
        }
      } finally {
        if (blobUrl) { try { URL.revokeObjectURL(blobUrl); } catch {} }
      }
      if (!ok) throw new Error("bd-ml: failed to initialize fast (u2netp) segmenter");
      if (disposed || device !== dev) {
        try { seg.dispose(); } catch {}
        throw new Error("bd-ml: device lost or disposed during load");
      }
      fastLoaded = true;
      emit({ model: "fast", loaded: 1, total: 1, pct: 100, phase: "compile" });
      return { seg, downloadMs, modelUrl: netUrl };
    })();
    fastInitPromise = job;
    try {
      return await job;
    } finally {
      if (fastInitPromise === job) fastInitPromise = null;
    }
  }

  async function preload(modelId = "fast", opts = {}) {
    const id = await resolveId(modelId);
    if (!(await isSupported())) return false;
    if (id === "fast") await ensureFast(opts?.signal);
    else await ensureModel(id, opts?.signal);
    return true;
  }

  async function runSegmentOnce(id, rgba, w, h, box, signal) {
    if (signal?.aborted) throw makeAbortError(signal);
    const spec = BD_ML_MODELS[id];
    if (id === "fast") {
      // Validate box identically across fast/hd/ultra before delegating.
      if (box) computeCrop(w, h, box);
      const { seg, downloadMs } = await ensureFast(signal);
      const dev = device;
      if (!dev || disposed) throw new Error("bd-ml: device unavailable");
      emit({ model: "fast", loaded: 0, total: 1, pct: 0, phase: "run" });
      const tRun = performance.now();
      const res = await seg.run(rgba, w, h, {
        device: dev,
        modelUrl: resolveSameOriginUrl(baseUrl, spec.url),
        box: box || null,
        pad: BOX_PAD_FRAC,
      });
      if (signal?.aborted) throw makeAbortError(signal);
      if (!res || !res.mask) throw new Error("bd-ml: fast (u2netp) segmentation failed");
      const ms = Math.round((performance.now() - tRun) * 10) / 10;
      emit({ model: "fast", loaded: 1, total: 1, pct: 100, phase: "run" });
      return {
        ok: true,
        model: "fast",
        arch: "u2netp",
        maskW: res.w || 320,
        maskH: res.h || 320,
        mask: res.mask,
        crop: res.crop,
        ms,
        downloadMs,
      };
    }
    const { model, downloadMs } = await ensureModel(id, signal);
    const dev = device;
    if (!dev || disposed) throw new Error("bd-ml: device unavailable");

    const tRun = performance.now();
    emit({ model: id, loaded: 0, total: 1, pct: 0, phase: "run" });
    const crop = computeCrop(w, h, box);
    const size = spec.size;
    const inputF32 = preprocessRgba(rgba, w, crop, size);
    if (signal?.aborted) throw makeAbortError(signal);

    const arena = new BufferArena(dev);
    let readBuf = null;
    try {
      const ctx = new ExecCtx(dev, pipes, model.weightsBuf, model.tensors, arena, ubuf, uStride, signal);
      const imgT = ctx.allocT(size, size, 3);
      dev.queue.writeBuffer(imgT.buf, 0, inputF32.buffer, inputF32.byteOffset, inputF32.byteLength);

      const outEntry = runBiRefNetLite(ctx, imgT, size);
      ctx.flush();

      const maskBytes = size * size;
      readBuf = dev.createBuffer({
        label: "bd-ml:readback",
        size: maskBytes,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      const copyEnc = dev.createCommandEncoder();
      copyEnc.copyBufferToBuffer(outEntry.buf, 0, readBuf, 0, maskBytes);
      dev.queue.submit([copyEnc.finish()]);

      await readBuf.mapAsync(GPUMapMode.READ);
      if (signal?.aborted) throw makeAbortError(signal);
      const mask = new Uint8Array(maskBytes);
      mask.set(new Uint8Array(readBuf.getMappedRange(0, maskBytes)));
      readBuf.unmap();

      const ms = Math.round((performance.now() - tRun) * 10) / 10;
      emit({ model: id, loaded: 1, total: 1, pct: 100, phase: "run" });
      return {
        ok: true,
        model: id,
        arch: spec.arch,
        maskW: size,
        maskH: size,
        mask,
        crop,
        ms,
        downloadMs,
      };
    } finally {
      if (readBuf) { try { readBuf.destroy(); } catch {} }
      arena.destroyAll();
    }
  }

  async function segment({ model = "fast", rgba, w, h, box = null, signal } = {}) {
    if (disposed) throw new Error("bd-ml: disposed");
    if (!(rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray)) {
      throw new Error("bd-ml: rgba must be Uint8Array or Uint8ClampedArray");
    }
    if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0) {
      throw new Error("bd-ml: invalid image dimensions");
    }
    if (rgba.byteLength < w * h * 4) {
      throw new Error("bd-ml: rgba buffer smaller than w * h * 4");
    }
    const id = await resolveId(model);
    // Serialize GPU execution to avoid sharing the uniform ring or doubling peak VRAM.
    const next = runChain.then(
      () => runSegmentOnce(id, rgba, w, h, box, signal),
      () => runSegmentOnce(id, rgba, w, h, box, signal),
    );
    runChain = next.catch(() => {});
    return next;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    inflightArch.clear();
    resetDeviceState();
  }

  return { isSupported, status, preload, segment, dispose };
}
