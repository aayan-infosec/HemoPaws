// bd-rhi-webgpu.js — thin WebGPU syscall executor for BDGP v1 (pkg/render/rhi.blood).
// Zero rendering logic, layout, caching policy, or shader strings; all state lives in Blood.
import { applyCanvas2d } from "./blood-canvas2d.js";

const BDGP_MAGIC = 0x50474442, UBO_FRAME = 80;
const EXP_MIMES = ["image/png", "image/jpeg", "image/webp"];
const dec = new TextDecoder("utf-8");
const PREMUL = { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" };
const PREMUL_BLEND = { color: PREMUL, alpha: PREMUL };
const TRIS_VB = {
  arrayStride: 24, stepMode: "vertex",
  attributes: [
    { shaderLocation: 0, offset: 0, format: "float32x2" },
    { shaderLocation: 1, offset: 8, format: "float32x2" },
    { shaderLocation: 2, offset: 16, format: "uint32" },
    { shaderLocation: 3, offset: 20, format: "float32" },
  ],
};
// [hasScene, uboSize, vertVis, texBindings(t0..t2), sampBinding] indexed by PK_0..11.
const PK_SPEC = [
  [1, 0, 0, [], -1],         // 0: PK_SHAPE
  [1, 16, 0, [], -1],        // 1: PK_TRIS
  [1, 160, 1, [1, 3], 2],    // 2: PK_TEX
  [1, 0, 0, [], -1],         // 3: PK_BG
  [1, 0, 0, [], -1],         // 4: PK_GRID
  [0, 32, 0, [1], 2],        // 5: PK_BLUR
  [1, 32, 1, [1], 2],        // 6: PK_BACKDROP
  [0, 64, 0, [1, 2, 3], 4],  // 7: PK_BLEND
  [0, 112, 0, [1, 2, 3], 4], // 8: PK_FX
  [1, 32, 0, [1], 2],        // 9: PK_ANTS
  [0, 16, 0, [1, 2], 3],     // 10: PK_CHANNEL
  [1, 336, 1, [], -1],       // 11: PK_PAPER
];

const safe = (fn) => { try { return fn(); } catch { return null; } };
const nextPow2 = (n) => { let v = 1; while (v < n) v *= 2; return v; };
const makeCanvas2d = (w, h) => typeof OffscreenCanvas !== "undefined"
  ? new OffscreenCanvas(w, h)
  : Object.assign(document.createElement("canvas"), { width: w, height: h });
const makeDomCanvas2d = (w, h) => (typeof document !== "undefined" && document.createElement)
  ? Object.assign(document.createElement("canvas"), { width: w, height: h })
  : makeCanvas2d(w, h);

function unpremulRows(src, srcBpr, w, h) {
  const dst = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0, si = y * srcBpr, di = y * w * 4; x < w; x++, si += 4, di += 4) {
      const a = src[si + 3];
      if (!a) continue;
      const k = a === 255 ? 1 : 255 / a;
      dst[di] = Math.round(src[si] * k);
      dst[di + 1] = Math.round(src[si + 1] * k);
      dst[di + 2] = Math.round(src[si + 2] * k);
      dst[di + 3] = a;
    }
  }
  return dst;
}

async function encodeBlob(rgba, w, h, mime, quality, cs) {
  const c = makeCanvas2d(w, h), opts = cs === "display-p3" ? { colorSpace: cs } : null;
  const c2d = (opts && safe(() => c.getContext("2d", opts))) || c.getContext("2d");
  if (!c2d) throw new Error("bd-rhi-webgpu: 2D context unavailable for export");
  c2d.putImageData((opts && safe(() => new ImageData(rgba, w, h, opts))) || new ImageData(rgba, w, h), 0, 0);
  if (typeof c.convertToBlob === "function") return c.convertToBlob({ type: mime, quality });
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error(`export failed (${mime})`))), mime, quality));
}

export async function probeWebGpu() {
  if (typeof navigator === "undefined" || !navigator.gpu) return null;
  const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" }).catch(() => null);
  if (!adapter) return null;
  const al = adapter.limits || {}, requiredLimits = {};
  const caps = [["maxBufferSize", 1073741824], ["maxStorageBufferBindingSize", 536870912], ["maxTextureDimension2D", 16384]];
  for (const [k, cap] of caps) if (typeof al[k] === "number" && al[k] > 0) requiredLimits[k] = Math.min(al[k], cap);
  const device = await adapter.requestDevice({ label: "bd-rhi-webgpu", requiredLimits })
    .catch(() => adapter.requestDevice({ label: "bd-rhi-webgpu" }).catch(() => null));
  return device ? { adapter, device } : null;
}

export async function createWebGpuRhi(
  canvas,
  { bitmaps, onShaderError, onPipelineReady, onReadPixel, onExport, onLost, onError, preloaded } = {},
) {
  if (!canvas || typeof navigator === "undefined" || !navigator.gpu) return null;
  const got = (preloaded ? await preloaded.catch?.(() => null) ?? preloaded : null) || await probeWebGpu();
  const ctx = got?.device && safe(() => canvas.getContext("webgpu"));
  if (!ctx) { if (got?.device) safe(() => got.device.destroy()); return null; }
  const device = got.device;

  const queue = device.queue, BU = GPUBufferUsage, TU = GPUTextureUsage;
  const maxTexDim = device.limits.maxTextureDimension2D || 8192;
  const maxBufSize = device.limits.maxBufferSize || 268435456;
  const maxStorage = Math.min(maxBufSize, device.limits.maxStorageBufferBindingSize || 134217728);
  const swapFormat = navigator.gpu.getPreferredCanvasFormat().replace(/-srgb$/, "");

  let destroyed = false, lost = false, curCs = "srgb", alphaMode = "premultiplied", noP3 = false;
  const report = (e) => onError && safe(() => onError(e instanceof Error ? e : new Error(String(e?.message || e))));

  function configureSwap(cs) {
    const want = cs === "display-p3" && !noP3 ? "display-p3" : "srgb";
    if (safe(() => { ctx.configure({ device, format: swapFormat, alphaMode, colorSpace: want }); return 1; })) {
      curCs = want; return true;
    }
    if (want === "display-p3") { noP3 = true; return configureSwap("srgb"); }
    if (alphaMode === "opaque") return false;
    alphaMode = "opaque";
    return !!safe(() => { ctx.configure({ device, format: swapFormat, alphaMode }); curCs = "srgb"; return 1; });
  }
  if (!configureSwap("srgb")) { safe(() => device.destroy()); return null; }

  const onUncaptured = (ev) => { if (!destroyed) report(ev?.error?.message || "WebGPU uncaptured error"); };
  device.addEventListener("uncapturederror", onUncaptured);
  device.lost.then((info) => {
    if (!destroyed && info?.reason !== "destroyed") { lost = true; safe(() => onLost?.(info)); }
  }).catch(() => {});

  const samplers = [["linear", "clamp-to-edge"], ["nearest", "clamp-to-edge"], ["linear", "repeat"], ["nearest", "repeat"]]
    .map(([f, w]) => device.createSampler({ minFilter: f, magFilter: f, addressModeU: w, addressModeV: w }));
  const dummyTex = device.createTexture({ size: [1, 1, 1], format: "rgba8unorm", usage: TU.TEXTURE_BINDING | TU.COPY_DST });
  queue.writeTexture({ texture: dummyTex }, new Uint8Array(4), { bytesPerRow: 4 }, [1, 1, 1]);
  const dummyView = dummyTex.createView();

  const FS = GPUShaderStage.FRAGMENT, VFS = GPUShaderStage.VERTEX | FS;
  const roBuf = (binding, visibility) => ({ binding, visibility, buffer: { type: "read-only-storage", minBindingSize: 16 } });
  const sceneBgl = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: VFS, buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: UBO_FRAME } },
      roBuf(1, VFS), roBuf(2, FS), roBuf(3, FS),
    ],
  });
  const sceneOnlyPl = device.createPipelineLayout({ bindGroupLayouts: [sceneBgl] });
  const pkLayouts = PK_SPEC.map(([hasScene, uboSize, vertVis, texBinds, sampBind]) => {
    if (!uboSize) return { hasScene, uboSize, texBinds, sampBind, bgl: null, pl: sceneOnlyPl, noTexBg: null };
    const entries = [{
      binding: 0, visibility: vertVis ? VFS : FS,
      buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize: uboSize },
    }];
    for (const b of texBinds) entries.push({ binding: b, visibility: FS, texture: { sampleType: "float" } });
    if (sampBind >= 0) entries.push({ binding: sampBind, visibility: FS, sampler: { type: "filtering" } });
    const bgl = device.createBindGroupLayout({ entries });
    const pl = device.createPipelineLayout({ bindGroupLayouts: hasScene ? [sceneBgl, bgl] : [bgl] });
    return { hasScene, uboSize, texBinds, sampBind, bgl, pl, noTexBg: null };
  });

  const bufs = [BU.STORAGE, BU.STORAGE, BU.STORAGE, BU.VERTEX, BU.INDEX].map((u) => ({
    buf: device.createBuffer({ size: 256, usage: u | BU.COPY_DST }), cap: 256, usage: u | BU.COPY_DST,
  }));
  let uboCap = 65536, uboBuf = device.createBuffer({ size: uboCap, usage: BU.UNIFORM | BU.COPY_DST });
  const C2D_STAGE_MAX = Math.min(maxTexDim, 2048);
  let sceneBg = null, texBytes = 0, nextGen = 0, warmTimer = 0, warmBusy = false;
  let c2dCanvas = null, c2dCtx = null, c2dBigCanvas = null, c2dBigCtx = null;
  let c2dStageTex = null, c2dStageW = 0, c2dStageH = 0;
  const c2dBatch = [], c2dBatchIds = new Set();
  const bgCache = new Map(), texs = new Map(), pipes = new Map(), pipeGen = new Map();
  const pendingPipes = new Map(), validatingPipes = new Map(), modCache = new Map();
  const retiring = new Set(), opQueue = [];
  let draining = false;
  const dynOff = new Uint32Array(1), tailPad = new Uint8Array(4);
  let warmReadyAt = 0, warmIsIdle = false;
  const ric = (fn) => {
    warmIsIdle = false;
    const wait = warmReadyAt ? Math.max(40, warmReadyAt - performance.now()) : ((warmReadyAt = performance.now() + 400), 400);
    return setTimeout(() => {
      warmTimer = 0;
      if (destroyed || lost) return;
      if (typeof requestIdleCallback === "function") { warmIsIdle = true; warmTimer = requestIdleCallback(fn, { timeout: 2000 }); }
      else fn();
    }, wait);
  };
  const cic = (id) => { if (warmIsIdle) { warmIsIdle = false; cancelIdleCallback(id); } else clearTimeout(id); };

  // Per-submit encoder state; flushed before queue writes to any already-referenced texture.
  let enc = null, pass = null, hasRec = false, usedSwap = false, curPipe = null, boundPipe = null, lastSceneOff = -1;
  let curW = 0, curH = 0, vbBound = false, ibBound = false;
  const usedTex = new Set(), deferred = [];
  const getEnc = () => (enc ||= device.createCommandEncoder());
  const endPass = () => { if (pass) { pass.end(); pass = null; curPipe = null; boundPipe = null; lastSceneOff = -1; } };
  const closeBmp = (id) => { const b = bitmaps?.get(id); if (b) { safe(() => b.close?.()); bitmaps.delete(id); } };

  function retireResources(batch, afterGpu) {
    if (!batch.length) return;
    if (afterGpu && !destroyed && !lost && typeof queue.onSubmittedWorkDone === "function") {
      for (const r of batch) retiring.add(r);
      const release = () => { for (const r of batch) if (retiring.delete(r)) safe(() => r.destroy()); };
      queue.onSubmittedWorkDone().then(release, release);
    } else {
      for (const r of batch) safe(() => r.destroy());
    }
  }

  function copyExternalToTex(tex, source, w, h, premul) {
    const dst = { texture: tex, premultipliedAlpha: premul, colorSpace: curCs };
    if (safe(() => { queue.copyExternalImageToTexture({ source }, dst, [w, h]); return 1; })) return true;
    try { queue.copyExternalImageToTexture({ source }, { texture: tex, premultipliedAlpha: premul }, [w, h]); return true; }
    catch (err) { report(err); return false; }
  }

  function drawC2dSlot(cv, c2, bwc2, ox, oy, w, h) {
    if (c2) {
      c2.save();
      c2.setTransform(1, 0, 0, 1, 0, 0);
      c2.beginPath();
      c2.rect(ox, oy, w, h);
      c2.clip();
      c2.clearRect(ox, oy, w, h);
      c2.font = "10px sans-serif";
    }
    try {
      applyCanvas2d(cv, bwc2, true, ox, oy);
    } finally {
      if (c2) { c2.restore(); c2.beginPath(); }
    }
  }

  // Batches RHI_TEX_FROM_C2D uploads with height-sorted shelf packing into one
  // copyExternalImageToTexture + N GPU-side copyTextureToTexture blits, avoiding per-label
  // Skia flush / SharedImage sync overhead and wasted shelf height from mixed headline/label rows.
  function emitC2dPage(placed, uw, uh) {
    if (!placed.length || uw <= 0 || uh <= 0) return;
    if (!c2dCanvas) {
      c2dCanvas = makeDomCanvas2d(C2D_STAGE_MAX, uh > 1024 ? C2D_STAGE_MAX : Math.min(C2D_STAGE_MAX, 1024));
      // willReadFrequently avoids Chromium OOP-R's ~7 ms sync SkStrikeServer flush on new font sizes during zoom.
      c2dCtx = c2dCanvas.getContext("2d", { willReadFrequently: true });
    } else if (c2dCanvas.height < uh) {
      c2dCanvas.height = C2D_STAGE_MAX;
    }
    for (let i = 0; i < placed.length; i++) {
      const it = placed[i];
      drawC2dSlot(c2dCanvas, c2dCtx, it.bwc2, it.x, it.y, it.w, it.h);
    }
    if (placed.length === 1 && placed[0].canRender) {
      const it = placed[0];
      copyExternalToTex(it.tex, c2dCanvas, it.w, it.h, true);
      return;
    }
    const needW = Math.min(C2D_STAGE_MAX, Math.max(256, nextPow2(uw)));
    const needH = Math.min(C2D_STAGE_MAX, Math.max(64, nextPow2(uh)));
    if (!c2dStageTex || c2dStageW < needW || c2dStageH < needH) {
      if (c2dStageTex) retireResources([c2dStageTex], true);
      c2dStageW = Math.max(c2dStageW, needW);
      c2dStageH = Math.max(c2dStageH, needH);
      c2dStageTex = device.createTexture({
        size: [c2dStageW, c2dStageH, 1],
        format: "rgba8unorm",
        usage: TU.COPY_DST | TU.COPY_SRC | TU.RENDER_ATTACHMENT,
      });
    }
    if (!copyExternalToTex(c2dStageTex, c2dCanvas, uw, uh, true)) return;
    const pre = device.createCommandEncoder();
    for (let i = 0; i < placed.length; i++) {
      const it = placed[i];
      pre.copyTextureToTexture(
        { texture: c2dStageTex, origin: [it.x, it.y, 0] },
        { texture: it.tex, origin: [0, 0, 0] },
        [it.w, it.h, 1],
      );
    }
    queue.submit([pre.finish()]);
  }

  function flushC2dBatch() {
    if (!c2dBatch.length) return;
    const items = c2dBatch.splice(0);
    c2dBatchIds.clear();
    if (destroyed || lost) return;
    if (items.length > 1) items.sort((a, b) => b.h - a.h);
    let placed = [], x = 0, y = 0, rowH = 0, uw = 0, uh = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (x > 0 && x + it.w > C2D_STAGE_MAX) { x = 0; y += rowH + 1; rowH = 0; }
      if (y + it.h > C2D_STAGE_MAX && placed.length) {
        emitC2dPage(placed, uw, uh);
        placed = []; x = 0; y = 0; rowH = 0; uw = 0; uh = 0;
      }
      it.x = x; it.y = y;
      placed.push(it);
      if (x + it.w > uw) uw = x + it.w;
      if (y + it.h > uh) uh = y + it.h;
      if (it.h > rowH) rowH = it.h;
      x += it.w + 1;
    }
    if (placed.length) emitC2dPage(placed, uw, uh);
  }

  function flushEnc() {
    endPass();
    if (c2dBatch.length) flushC2dBatch();
    const submitted = !!(enc && hasRec);
    if (submitted) queue.submit([enc.finish()]);
    enc = null; hasRec = false; usedSwap = false; usedTex.clear();
    if (deferred.length) retireResources(deferred.splice(0), submitted);
  }

  function clearTex(e, id) {
    if (!e || !e.canRender) return;
    endPass();
    getEnc().beginRenderPass({
      colorAttachments: [{ view: e.view, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
    }).end();
    hasRec = true; e.inited = true;
    if (id) usedTex.add(id);
  }

  function writeBuf(buf, u8) {
    const len = u8.byteLength, aligned = len & ~3;
    if (aligned === len) { queue.writeBuffer(buf, 0, u8); return; }
    if (aligned > 0) queue.writeBuffer(buf, 0, u8.subarray(0, aligned));
    tailPad.fill(0); tailPad.set(u8.subarray(aligned));
    queue.writeBuffer(buf, aligned, tailPad);
  }

  function clearBgCache(keepFast = false) {
    bgCache.clear();
    if (keepFast) {
      for (const e of texs.values()) {
        e.bgKeys = null;
        if (e.fastE1?.dead) { e.fastBg = null; e.fastE1 = null; }
      }
      return;
    }
    for (const lay of pkLayouts) lay.noTexBg = null;
    for (const e of texs.values()) { e.bgKeys = null; e.fastBg = null; e.fastE1 = null; }
  }

  function freeTex(id) {
    const e = texs.get(id);
    if (!e) return;
    texs.delete(id); texBytes -= e.bytes;
    e.dead = true;
    e.fastBg = null; e.fastE1 = null;
    if (e.bgKeys) { for (const k of e.bgKeys) bgCache.delete(k); e.bgKeys = null; }
    const inUse = hasRec && usedTex.has(id);
    if (c2dBatchIds.delete(id) && !inUse) {
      for (let i = c2dBatch.length - 1; i >= 0; i--) {
        if (c2dBatch[i].tex === e.tex) c2dBatch.splice(i, 1);
      }
    }
    if (inUse) { deferred.push(e.tex); usedTex.delete(id); }
    else safe(() => e.tex.destroy());
  }

  function allocTex(id, fmt, w, h, needRender = false, resetInit = false) {
    if (!id || w <= 0 || h <= 0) return null;
    if (w > maxTexDim || h > maxTexDim) { report(`bd-rhi-webgpu: tex ${id} ${w}x${h} > ${maxTexDim}`); return null; }
    const isR8 = fmt === 1, wantRender = !isR8 && (fmt === 2 || needRender), prev = texs.get(id);
    if (prev && (prev.fmt === 1) === isR8 && prev.w === w && prev.h === h && (!wantRender || prev.canRender)) {
      if (resetInit && fmt === 2) prev.inited = false;
      return prev;
    }
    if (prev) freeTex(id);
    const usage = TU.TEXTURE_BINDING | TU.COPY_DST | TU.COPY_SRC | (wantRender ? TU.RENDER_ATTACHMENT : 0);
    const tex = device.createTexture({ size: [w, h, 1], format: isR8 ? "r8unorm" : "rgba8unorm", usage });
    const e = { tex, view: tex.createView(), fmt, w, h, bytes: w * h * (isR8 ? 1 : 4), canRender: wantRender, inited: false };
    texs.set(id, e); texBytes += e.bytes;
    return e;
  }

  function copyExternal(id, source, w, h, premul) {
    if (hasRec && usedTex.has(id)) flushEnc();
    else if (c2dBatchIds.has(id)) flushC2dBatch();
    const e = allocTex(id, 0, w, h, true);
    if (!e) return;
    if (copyExternalToTex(e.tex, source, w, h, premul)) e.inited = true;
  }

  const getSceneBg = () => (sceneBg ||= device.createBindGroup({
    layout: sceneBgl,
    entries: [
      { binding: 0, resource: { buffer: uboBuf, offset: 0, size: UBO_FRAME } },
      { binding: 1, resource: { buffer: bufs[0].buf } },
      { binding: 2, resource: { buffer: bufs[1].buf } },
      { binding: 3, resource: { buffer: bufs[2].buf } },
    ],
  }));

  function getDrawBg(kind, lay, t0, t1, t2, sm) {
    // Zero-alloc fast path for PK_TEX (linear-clamp): caches directly on t0 keyed by t1 object
    // identity, avoiding per-draw string/array allocs and unbounded bgKeys growth on white_tex.
    if (kind === 2 && sm === 0 && t0) {
      const e0 = texs.get(t0);
      if (e0) {
        const e1 = t1 ? (texs.get(t1) || null) : null;
        if (e0.fastBg && e0.fastE1 === e1) return e0.fastBg;
        if (!e0.fastBg || e0.fastE1?.dead) {
          const bg = device.createBindGroup({
            layout: lay.bgl,
            entries: [
              { binding: 0, resource: { buffer: uboBuf, offset: 0, size: lay.uboSize } },
              { binding: 1, resource: e0.view },
              { binding: 3, resource: e1 ? e1.view : dummyView },
              { binding: 2, resource: samplers[0] },
            ],
          });
          e0.fastBg = bg; e0.fastE1 = e1;
          return bg;
        }
      }
    }
    const tb = lay.texBinds, n = tb.length;
    if (n === 0 && lay.sampBind < 0) {
      return (lay.noTexBg ||= device.createBindGroup({
        layout: lay.bgl,
        entries: [{ binding: 0, resource: { buffer: uboBuf, offset: 0, size: lay.uboSize } }],
      }));
    }
    const e0 = n > 0 && t0 ? texs.get(t0) : null;
    const e1 = n > 1 && t1 ? texs.get(t1) : null;
    const e2 = n > 2 && t2 ? texs.get(t2) : null;
    const ks = lay.sampBind >= 0 ? sm : 0;
    const key = `${kind}:${e0 ? t0 : 0}:${e1 ? t1 : 0}:${e2 ? t2 : 0}:${ks}`;
    let bg = bgCache.get(key);
    if (bg) return bg;
    const es = [e0, e1, e2];
    const entries = [{ binding: 0, resource: { buffer: uboBuf, offset: 0, size: lay.uboSize } }];
    for (let i = 0; i < n; i++) entries.push({ binding: tb[i], resource: es[i] ? es[i].view : dummyView });
    if (lay.sampBind >= 0) entries.push({ binding: lay.sampBind, resource: samplers[ks] });
    bg = device.createBindGroup({ layout: lay.bgl, entries });
    if (bgCache.size >= 4096) clearBgCache(true);
    bgCache.set(key, bg);
    for (let i = 0; i < n; i++) {
      const e = es[i];
      if (!e) continue;
      if (e.bgKeys && e.bgKeys.length > 4096) e.bgKeys = e.bgKeys.filter((k) => bgCache.has(k));
      (e.bgKeys ||= []).push(key);
    }
    return bg;
  }

  const makePipeDesc = (lay, kind, blend, format, module) => ({
    layout: lay.pl,
    vertex: kind === 1 ? { module, entryPoint: "vs_main", buffers: [TRIS_VB] } : { module, entryPoint: "vs_main" },
    fragment: { module, entryPoint: "fs_main", targets: [blend === 1 ? { format, blend: PREMUL_BLEND } : { format }] },
    primitive: { topology: "triangle-list", cullMode: "none" },
  });

  function getBuiltinMod(pipeId, wgsl) {
    if (pipeId < 100) {
      let m = modCache.get(wgsl);
      if (!m) { m = device.createShaderModule({ code: wgsl }); modCache.set(wgsl, m); }
      return m;
    }
    return device.createShaderModule({ code: wgsl });
  }

  const fmtCompileErr = (info, fallback) => {
    const errs = info?.messages ? info.messages.filter((x) => x.type === "error") : [];
    if (errs.length) return errs.slice(0, 4).map((m) => `${m.lineNum}:${m.linePos}: ${m.message}`).join(" | ");
    return fallback || "";
  };
  let submitChecks = null;

  function compilePendingSync(pipeId) {
    const rec = pendingPipes.get(pipeId);
    if (!rec) return null;
    pendingPipes.delete(pipeId);
    const { kind, lay, blend, format, wgsl, gen } = rec;
    const alive = () => !destroyed && pipeGen.get(pipeId) === gen;
    const fail = (msg) => { if (alive()) safe(() => onShaderError?.(pipeId, msg)); };
    device.pushErrorScope("validation");
    let out = null, mod = null;
    try {
      mod = getBuiltinMod(pipeId, wgsl);
      out = { pipe: device.createRenderPipeline(makePipeDesc(lay, kind, blend, format, mod)), kind, lay };
      pipes.set(pipeId, out);
    } catch (err) {
      device.popErrorScope().catch(() => {});
      const p = Promise.resolve().then(() => fail(String(err?.message || err)));
      if (submitChecks && pipeId >= 100) submitChecks.push(p);
      return null;
    }
    const errP = device.popErrorScope().catch(() => null);
    const infoP = pipeId >= 100 && mod?.getCompilationInfo ? mod.getCompilationInfo().catch(() => null) : Promise.resolve(null);
    const chk = Promise.all([infoP, errP]).then(([info, e]) => {
      if (!alive()) return;
      const msg = fmtCompileErr(info, e?.message);
      if (msg) { pipes.delete(pipeId); fail(msg); }
      else if (pipeId >= 100) safe(() => onPipelineReady?.(pipeId));
    }).catch(() => {});
    if (submitChecks && pipeId >= 100) submitChecks.push(chk);
    return out;
  }

  // Custom pipelines (id >= 100) are NEVER compiled/returned synchronously before validation:
  // binding an invalid GPURenderPipeline poisons and drops the entire GPUCommandBuffer.
  const getPipe = (id) => {
    if (id === 0xffffffff) return null;
    const ready = pipes.get(id);
    if (ready) return ready;
    if (id >= 100) return null;
    return pendingPipes.has(id) ? compilePendingSync(id) : null;
  };

  function startCustomCompile(pipeId, kind, lay, blend, format, wgsl, gen) {
    pendingPipes.delete(pipeId);
    pipes.delete(pipeId);
    let settled = false;
    const alive = () => !destroyed && pipeGen.get(pipeId) === gen;
    const fail = (msg) => {
      settled = true;
      if (!alive()) return;
      validatingPipes.delete(pipeId);
      pipes.delete(pipeId);
      safe(() => onShaderError?.(pipeId, msg));
    };
    const promise = (async () => {
      let mod = null, modErrP = null;
      device.pushErrorScope("validation");
      try {
        mod = device.createShaderModule({ code: wgsl });
      } catch (err) {
        device.popErrorScope().catch(() => {});
        fail(String(err?.message || err));
        return;
      }
      modErrP = device.popErrorScope().catch(() => null);
      const infoP = mod?.getCompilationInfo ? mod.getCompilationInfo().catch(() => null) : Promise.resolve(null);
      const [info, modErr] = await Promise.all([infoP, modErrP]);
      if (!alive()) return;
      const msg = fmtCompileErr(info, modErr?.message);
      if (msg) { fail(msg); return; }
      device.pushErrorScope("validation");
      let pipeP;
      try {
        pipeP = device.createRenderPipelineAsync(makePipeDesc(lay, kind, blend, format, mod)).catch((e) => ({ __err: e }));
      } catch (err) {
        device.popErrorScope().catch(() => {});
        fail(String(err?.message || err));
        return;
      }
      const [res, pipeErr] = await Promise.all([pipeP, device.popErrorScope().catch(() => null)]);
      if (!alive()) return;
      if (pipeErr || res?.__err || !res) { fail(pipeErr?.message || res?.__err?.message || "pipeline failed"); return; }
      settled = true;
      validatingPipes.delete(pipeId);
      pipes.set(pipeId, { pipe: res, kind, lay, blend, format, wgsl });
      safe(() => onPipelineReady?.(pipeId));
    })().catch((err) => fail(String(err?.message || err)));
    if (!settled) validatingPipes.set(pipeId, { gen, kind, blend, format, wgsl, promise });
    return settled ? null : promise;
  }

  function scheduleWarm() {
    if (destroyed || lost || warmTimer || warmBusy || !pendingPipes.size) return;
    warmTimer = ric(() => {
      warmTimer = 0;
      if (destroyed || lost || !pendingPipes.size) return;
      const [pipeId, rec] = pendingPipes.entries().next().value;
      const { kind, lay, blend, format, wgsl, gen } = rec;
      const alive = () => !destroyed && !lost && pipeGen.get(pipeId) === gen && pendingPipes.has(pipeId);
      warmBusy = true;
      device.pushErrorScope("validation");
      const mod = getBuiltinMod(pipeId, wgsl);
      const pipeP = device.createRenderPipelineAsync(makePipeDesc(lay, kind, blend, format, mod)).catch((e) => ({ __err: e }));
      const infoP = pipeId >= 100 && mod?.getCompilationInfo ? mod.getCompilationInfo().catch(() => null) : Promise.resolve(null);
      Promise.all([pipeP, device.popErrorScope(), infoP]).then(([res, err, info]) => {
        warmBusy = false;
        if (alive()) {
          pendingPipes.delete(pipeId);
          const msg = (err || res?.__err) ? fmtCompileErr(info, err?.message || res?.__err?.message || "pipeline failed") : "";
          if (msg) safe(() => onShaderError?.(pipeId, msg));
          else { pipes.set(pipeId, { pipe: res, kind, lay }); if (pipeId >= 100) safe(() => onPipelineReady?.(pipeId)); }
        }
        scheduleWarm();
      }).catch(() => { warmBusy = false; scheduleWarm(); });
    });
  }

  function createPipeline(pipeId, kind, blend, target, isAsync, wgsl) {
    const lay = pkLayouts[kind];
    if (!lay) { report(`bd-rhi-webgpu: unknown pipeline kind ${kind}`); return null; }
    const format = target === 1 ? swapFormat : "rgba8unorm";
    if (pipeId >= 100) {
      // Reuse an identical in-flight or already-validated custom pipeline (e.g. export promotion).
      const cur = validatingPipes.get(pipeId);
      if (cur && cur.kind === kind && cur.blend === blend && cur.format === format && cur.wgsl === wgsl) return cur.promise;
      const ready = pipes.get(pipeId);
      if (ready && ready.kind === kind && ready.blend === blend && ready.format === format && ready.wgsl === wgsl) return null;
      const gen = ++nextGen;
      pipeGen.set(pipeId, gen);
      return startCustomCompile(pipeId, kind, lay, blend, format, wgsl, gen);
    }
    const gen = ++nextGen;
    pipeGen.set(pipeId, gen);
    if (!isAsync) {
      // Defer compilation until first RHI_SET_PIPELINE; unused pipelines warm asynchronously when idle.
      pipes.delete(pipeId);
      pendingPipes.set(pipeId, { kind, lay, blend, format, wgsl, gen });
      return null;
    }
    return startCustomCompile(pipeId, kind, lay, blend, format, wgsl, gen);
  }

  function uploadBufNow(slot, u8View) {
    if (destroyed || lost || !u8View?.byteLength || slot < 0 || slot > 4) return;
    const need = (u8View.byteLength + 3) & ~3, limit = slot <= 2 ? maxStorage : maxBufSize;
    if (need > limit) { report(`bd-rhi-webgpu: buf slot ${slot} ${need}B > ${limit}`); return; }
    const rec = bufs[slot];
    if (need > rec.cap) {
      rec.cap = Math.min(limit, Math.max(256, nextPow2(need)));
      retireResources([rec.buf], true);
      rec.buf = device.createBuffer({ size: rec.cap, usage: rec.usage });
      if (slot <= 2) sceneBg = null;
    }
    writeBuf(rec.buf, u8View);
  }

  function uploadBuf(slot, u8View) {
    if (destroyed || lost || !u8View?.byteLength || slot < 0 || slot > 4) return;
    if (draining || opQueue.length) { opQueue.push({ k: "buf", slot, data: u8View.slice() }); return; }
    uploadBufNow(slot, u8View);
  }

  function uploadTexNow(texId, fmt, x, y, w, h, u8View) {
    if (destroyed || lost || !texId || !u8View || w <= 0 || h <= 0) return;
    const bpp = fmt === 1 ? 1 : 4, need = w * h * bpp;
    if (u8View.byteLength < need) { report(`bd-rhi-webgpu: uploadTex ${texId} short`); return; }
    if (hasRec && usedTex.has(texId)) flushEnc();
    else if (c2dBatchIds.has(texId)) flushC2dBatch();
    let e = texs.get(texId);
    if (x === 0 && y === 0 && (!e || (e.fmt === 1) !== (fmt === 1) || e.w < w || e.h < h)) e = allocTex(texId, fmt, w, h, false, false);
    if (!e || x + w > e.w || y + h > e.h) return;
    if (!e.inited && (x !== 0 || y !== 0 || w < e.w || h < e.h)) {
      queue.writeTexture({ texture: e.tex }, new Uint8Array(e.bytes), { bytesPerRow: e.w * bpp, rowsPerImage: e.h }, [e.w, e.h, 1]);
    }
    const src = u8View.byteLength === need ? u8View : u8View.subarray(0, need);
    queue.writeTexture({ texture: e.tex, origin: [x, y, 0] }, src, { bytesPerRow: w * bpp, rowsPerImage: h }, [w, h, 1]);
    e.inited = true;
  }

  function uploadTex(texId, fmt, x, y, w, h, u8View) {
    if (destroyed || lost || !texId || !u8View || w <= 0 || h <= 0) return;
    if (draining || opQueue.length) {
      const need = w * h * (fmt === 1 ? 1 : 4);
      const data = u8View.byteLength > need ? u8View.slice(0, need) : u8View.slice();
      opQueue.push({ k: "tex", texId, fmt, x, y, w, h, data });
      return;
    }
    uploadTexNow(texId, fmt, x, y, w, h, u8View);
  }

  function runReadbacks(reads, cs, checks) {
    const waitChecks = checks?.length ? Promise.allSettled(checks) : null;
    for (const r of reads) {
      r.rb.mapAsync(GPUMapMode.READ).then(async () => {
        if (destroyed) { safe(() => r.rb.destroy()); return; }
        const mapped = new Uint8Array(r.rb.getMappedRange());
        const rgba = r.isR8 ? [mapped[0], 0, 0, 255] : unpremulRows(mapped, r.bpr, r.w, r.h);
        r.rb.unmap(); r.rb.destroy();
        if (!r.mime) { safe(() => onReadPixel?.(r.reqId, rgba[0], rgba[1], rgba[2], rgba[3])); return; }
        const blob = await encodeBlob(rgba, r.w, r.h, r.mime, r.quality, cs);
        if (waitChecks) await waitChecks;
        if (!destroyed) safe(() => onExport?.(r.reqId, blob, r.w, r.h, r.mime));
      }).catch((err) => { safe(() => r.rb.destroy()); if (!destroyed) report(err); });
    }
  }

  // Pre-scans a BDGP buffer: when an export/readback frame uses any unvalidated custom pipeline
  // (id >= 100), starts its async validation so we can await it before encoding the command buffer.
  // Invalid custom WGSL then reports onShaderError and falls back per-node instead of dropping the frame.
  function scanCustomWaits(cmdsU8, dv, opCnt, end) {
    let pos = 16, hasRead = false, created = null, freed = null, used = null;
    for (let i = 0; i < opCnt && pos < end; i++) {
      const op = cmdsU8[pos++];
      if (op === 15) {
        const id = dv.getUint32(pos, true), fb = dv.getUint32(pos + 4, true); pos += 8;
        if (id >= 100 && id !== 0xffffffff) (used ||= new Set()).add(id);
        if (fb >= 100 && fb !== 0xffffffff) (used ||= new Set()).add(fb);
      } else if (op === 2) {
        const id = dv.getUint32(pos, true), kind = cmdsU8[pos + 4], blend = cmdsU8[pos + 5], target = cmdsU8[pos + 6], isAsync = cmdsU8[pos + 7] === 1;
        pos += 8;
        const la = dv.getUint32(pos, true), sa = pos + 4; pos = sa + la;
        const lb = dv.getUint32(pos, true); pos += 4 + lb;
        if (id >= 100) (created ||= new Map()).set(id, { opIdx: i, kind, blend, target, isAsync, sa, la, priorFree: freed?.get(id) });
      } else if (op === 3) {
        const id = dv.getUint32(pos, true); pos += 4;
        if (id >= 100) (freed ||= new Map()).set(id, i);
      } else if (op === 19) { hasRead = true; pos += 16; }
      else if (op === 20) { hasRead = true; pos += 18; }
      else if (op === 12) {}
      else if (op === 8 || op === 10) pos += 4;
      else if (op === 1) pos += 9;
      else if (op === 6) pos += 10;
      else if (op === 4) pos += 13;
      else if (op === 13 || op === 14 || op === 17) pos += 16;
      else if (op === 18) pos += 20;
      else if (op === 11) pos += 21;
      else if (op === 16) pos += 26;
      else if (op === 9) pos += 32;
      else if (op === 5) { pos += 21; pos += 4 + dv.getUint32(pos, true); }
      else if (op === 7) { pos += 12; pos += 4 + dv.getUint32(pos, true); }
      else break;
    }
    if (!hasRead || !used) return null;
    let needWait = false;
    for (const id of used) {
      if (created?.has(id) || validatingPipes.has(id)) { needWait = true; break; }
    }
    if (!needWait) return null;
    const waits = [], skipOps = new Set();
    for (const id of used) {
      const c = created?.get(id);
      if (c) {
        const wgsl = c.la ? dec.decode(cmdsU8.subarray(c.sa, c.sa + c.la)) : "";
        const p = createPipeline(id, c.kind, c.blend, c.target, c.isAsync, wgsl);
        skipOps.add(c.opIdx);
        if (c.priorFree !== undefined) skipOps.add(c.priorFree);
        if (p) waits.push(p);
      } else {
        const v = validatingPipes.get(id);
        if (v) waits.push(v.promise);
      }
    }
    return (waits.length || skipOps.size) ? { waits, skipOps } : null;
  }

  async function drainQueue() {
    if (draining) return;
    draining = true;
    try {
      while (opQueue.length && !destroyed && !lost) {
        const item = opQueue.shift();
        if (item.k === "buf") { uploadBufNow(item.slot, item.data); continue; }
        if (item.k === "tex") { uploadTexNow(item.texId, item.fmt, item.x, item.y, item.w, item.h, item.data); continue; }
        const dv = new DataView(item.cmds.buffer, item.cmds.byteOffset, item.cmds.byteLength);
        const flags = dv.getUint16(6, true);
        const opCnt = dv.getUint32(8, true), end = 16 + dv.getUint32(12, true);
        const prep = item.prep || ((flags & 1) !== 0 ? scanCustomWaits(item.cmds, dv, opCnt, end) : null);
        if (prep?.waits.length) {
          await Promise.allSettled(prep.waits);
          if (destroyed || lost) break;
        }
        execSubmit(item.cmds, item.ubo, dv, opCnt, end, prep?.skipOps || null);
      }
    } catch (err) {
      if (!destroyed) report(err);
    } finally {
      if (destroyed || lost) opQueue.length = 0;
      draining = false;
      if (opQueue.length && !destroyed && !lost) void drainQueue();
    }
  }

  function submit(cmdsU8, uboU8) {
    if (destroyed || lost || !cmdsU8 || cmdsU8.byteLength < 16) return;
    const dv = new DataView(cmdsU8.buffer, cmdsU8.byteOffset, cmdsU8.byteLength);
    if (dv.getUint32(0, true) !== BDGP_MAGIC || dv.getUint16(4, true) !== 1) throw new Error("bd-rhi-webgpu: bad BDGP");
    const flags = dv.getUint16(6, true);
    const opCnt = dv.getUint32(8, true), end = 16 + dv.getUint32(12, true);
    if (end > cmdsU8.byteLength) throw new Error("bd-rhi-webgpu: truncated BDGP frame");
    if (draining || opQueue.length) {
      opQueue.push({ k: "sub", cmds: cmdsU8.slice(0, end), ubo: uboU8?.byteLength ? uboU8.slice() : null, prep: null });
      return;
    }
    const prep = (flags & 1) !== 0 ? scanCustomWaits(cmdsU8, dv, opCnt, end) : null;
    if (prep?.waits.length) {
      opQueue.push({ k: "sub", cmds: cmdsU8.slice(0, end), ubo: uboU8?.byteLength ? uboU8.slice() : null, prep });
      void drainQueue();
      return;
    }
    execSubmit(cmdsU8, uboU8, dv, opCnt, end, prep?.skipOps || null);
  }

  function execSubmit(cmdsU8, uboU8, dv, opCnt, end, skipOps) {
    const uLen = uboU8 ? uboU8.byteLength : 0, uNeed = Math.max(512, uLen + 512);
    if (uNeed > uboCap) {
      if (uNeed > maxBufSize) { report("bd-rhi-webgpu: UBO exceeds maxBufferSize"); return; }
      uboCap = Math.min(maxBufSize, nextPow2(uNeed));
      retireResources([uboBuf], true);
      uboBuf = device.createBuffer({ size: uboCap, usage: BU.UNIFORM | BU.COPY_DST });
      sceneBg = null; clearBgCache();
    }
    if (uLen > 0) writeBuf(uboBuf, uboU8);

    let p = 16;
    const u8 = () => cmdsU8[p++];
    const u32 = () => { const v = dv.getUint32(p, true); p += 4; return v; };
    const f32 = () => { const v = dv.getFloat32(p, true); p += 4; return v; };
    const reads = [], checks = [];
    submitChecks = checks;

    for (let i = 0; i < opCnt && p < end; i++) {
      const op = u8();
      switch (op) {
        case 1: { // RHI_CONFIGURE
          const w = Math.max(1, Math.min(maxTexDim, u32())), h = Math.max(1, Math.min(maxTexDim, u32()));
          const want = u8() === 1 && !noP3 ? "display-p3" : "srgb";
          if (hasRec && usedSwap && (canvas.width !== w || canvas.height !== h || curCs !== want)) flushEnc();
          else if (curCs !== want && c2dBatch.length) flushC2dBatch();
          if (canvas.width !== w) canvas.width = w;
          if (canvas.height !== h) canvas.height = h;
          if (curCs !== want) configureSwap(want);
          break;
        }
        case 2: { // RHI_CREATE_PIPELINE
          const id = u32(), kind = u8(), blend = u8(), target = u8(), isAsync = u8() === 1;
          const la = u32(), skip = !!skipOps?.has(i);
          const srcA = !skip && la ? dec.decode(cmdsU8.subarray(p, p + la)) : ""; p += la;
          const lb = u32(); p += lb;
          if (!skip) createPipeline(id, kind, blend, target, isAsync, srcA);
          break;
        }
        case 3: { const id = u32(); if (!skipOps?.has(i)) { pipeGen.delete(id); pendingPipes.delete(id); validatingPipes.delete(id); pipes.delete(id); } break; }
        case 4: { // RHI_TEX_ALLOC
          const id = u32(), fmt = u8(), w = u32(), h = u32();
          // Staged RHI_TEX_FROM_C2D uploads use copyTextureToTexture (COPY_DST only, no RENDER_ATTACHMENT).
          const stagedC2d = fmt === 0 && i + 1 < opCnt && p + 5 <= end && cmdsU8[p] === 7
            && dv.getUint32(p + 1, true) === id && w <= C2D_STAGE_MAX && h <= Math.min(C2D_STAGE_MAX, 1024);
          allocTex(id, fmt, w, h, !stagedC2d, true);
          break;
        }
        case 5: { // RHI_TEX_WRITE
          const id = u32(), fmt = u8(), x = u32(), y = u32(), w = u32(), h = u32(), len = u32();
          uploadTexNow(id, fmt, x, y, w, h, cmdsU8.subarray(p, p + len)); p += len;
          break;
        }
        case 6: { // RHI_TEX_FROM_BMP
          const id = u32(), bmpId = u32(), premul = u8() !== 0, freeBmp = u8() !== 0, bmp = bitmaps?.get(bmpId);
          if (bmp && bmp.width > 0 && bmp.height > 0) copyExternal(id, bmp, bmp.width, bmp.height, premul);
          if (freeBmp) closeBmp(bmpId);
          break;
        }
        case 7: { // RHI_TEX_FROM_C2D
          const id = u32(), w = u32(), h = u32(), len = u32(), bwc2 = cmdsU8.subarray(p, p + len); p += len;
          if (w <= 0 || h <= 0) break;
          if (hasRec && usedTex.has(id)) flushEnc();
          else if (c2dBatchIds.has(id)) flushC2dBatch();
          const staged = w <= C2D_STAGE_MAX && h <= Math.min(C2D_STAGE_MAX, 1024);
          const e = allocTex(id, 0, w, h, !staged);
          if (!e) break;
          if (staged) {
            c2dBatch.push({ id, tex: e.tex, x: 0, y: 0, w, h, bwc2, canRender: e.canRender });
            c2dBatchIds.add(id);
            e.inited = true;
          } else {
            const capW = Math.min(maxTexDim, Math.max(256, nextPow2(w)));
            const capH = Math.min(maxTexDim, Math.max(64, nextPow2(h)));
            if (!c2dBigCanvas) {
              c2dBigCanvas = makeDomCanvas2d(capW, capH);
              c2dBigCtx = c2dBigCanvas.getContext("2d", { willReadFrequently: true });
            } else {
              if (c2dBigCanvas.width < w) c2dBigCanvas.width = capW;
              if (c2dBigCanvas.height < h) c2dBigCanvas.height = capH;
            }
            drawC2dSlot(c2dBigCanvas, c2dBigCtx, bwc2, 0, 0, w, h);
            if (copyExternalToTex(e.tex, c2dBigCanvas, w, h, true)) e.inited = true;
          }
          break;
        }
        case 8: freeTex(u32()); break;
        case 9: { // RHI_TEX_COPY
          const sid = u32(), did = u32(), sx = u32(), sy = u32(), dx = u32(), dy = u32(), w = u32(), h = u32();
          const s = texs.get(sid), d = texs.get(did);
          if (!s || !d) break;
          const cw = Math.min(w, s.w - sx, d.w - dx), ch = Math.min(h, s.h - sy, d.h - dy);
          if (cw <= 0 || ch <= 0) break;
          endPass();
          if (s.canRender && !s.inited) clearTex(s, sid);
          if (d.canRender && !d.inited) clearTex(d, did);
          getEnc().copyTextureToTexture(
            { texture: s.tex, origin: [sx, sy, 0] }, { texture: d.tex, origin: [dx, dy, 0] }, [cw, ch, 1],
          );
          hasRec = true; d.inited = true; usedTex.add(sid); usedTex.add(did);
          break;
        }
        case 10: closeBmp(u32()); break;
        case 11: { // RHI_BEGIN_PASS
          const tid = u32(), clear = u8() !== 0, r = f32(), g = f32(), b = f32(), a = f32();
          endPass();
          const e = tid ? texs.get(tid) : null;
          if (tid && !e) break;
          const st = tid ? null : ctx.getCurrentTexture();
          const view = tid ? e.view : st.createView();
          curW = tid ? e.w : st.width; curH = tid ? e.h : st.height;
          if (tid) usedTex.add(tid); else usedSwap = true;
          const doClear = clear || !!(e && !e.inited);
          const clearValue = clear ? { r, g, b, a } : { r: 0, g: 0, b: 0, a: 0 };
          if (e) e.inited = true;
          pass = getEnc().beginRenderPass({
            colorAttachments: [{ view, loadOp: doClear ? "clear" : "load", storeOp: "store", clearValue }],
          });
          hasRec = true; vbBound = false; ibBound = false; boundPipe = null; lastSceneOff = -1;
          break;
        }
        case 12: endPass(); break;
        case 13: case 14: { // RHI_SET_VIEWPORT / RHI_SET_SCISSOR
          const x = u32(), y = u32(), w = u32(), h = u32();
          if (!pass) break;
          const cx = Math.min(x, curW), cy = Math.min(y, curH), cw = Math.min(w, curW - cx), ch = Math.min(h, curH - cy);
          if (op === 13) pass.setViewport(cx, cy, cw, ch, 0, 1); else pass.setScissorRect(cx, cy, cw, ch);
          break;
        }
        case 15: { // RHI_SET_PIPELINE
          const id = u32(), fb = u32();
          curPipe = getPipe(id) || getPipe(fb) || null;
          if (!pass || !curPipe) break;
          if (boundPipe !== curPipe) {
            if (!curPipe.lay.hasScene || !boundPipe?.lay.hasScene) lastSceneOff = -1;
            pass.setPipeline(curPipe.pipe);
            boundPipe = curPipe;
          }
          if (curPipe.kind === 1) {
            if (!vbBound) { pass.setVertexBuffer(0, bufs[3].buf); vbBound = true; }
            if (!ibBound) { pass.setIndexBuffer(bufs[4].buf, "uint32"); ibBound = true; }
          }
          break;
        }
        case 16: { // RHI_BIND
          const fOff = u32(), dOff = u32(); p += 4;
          const t0 = u32(), t1 = u32(), t2 = u32(), samp = u8(); p += 1;
          if (!pass || !curPipe) break;
          const lay = curPipe.lay;
          if (lay.hasScene && fOff !== lastSceneOff) { dynOff[0] = fOff; pass.setBindGroup(0, getSceneBg(), dynOff, 0, 1); lastSceneOff = fOff; }
          if (lay.bgl) {
            dynOff[0] = dOff;
            pass.setBindGroup(lay.hasScene ? 1 : 0, getDrawBg(curPipe.kind, lay, t0, t1, t2, samp & 3), dynOff, 0, 1);
            if (t0) usedTex.add(t0); if (t1) usedTex.add(t1); if (t2) usedTex.add(t2);
          }
          break;
        }
        case 17: {
          const vc = u32(), ic = u32(), fv = u32(), fi = u32();
          if (pass && curPipe) pass.draw(vc, ic, fv, fi);
          break;
        }
        case 18: {
          const ic = u32(), inst = u32(), fi = u32(), bv = dv.getInt32(p, true); p += 4; const fInst = u32();
          if (pass && curPipe) pass.drawIndexed(ic, inst, fi, bv, fInst);
          break;
        }
        case 19: { // RHI_READ_PIXEL
          const tid = u32(), x = u32(), y = u32(), reqId = u32(), e = texs.get(tid);
          if (!e) { queueMicrotask(() => { if (!destroyed) safe(() => onReadPixel?.(reqId, 0, 0, 0, 0)); }); break; }
          endPass();
          const rb = device.createBuffer({ size: 256, usage: BU.MAP_READ | BU.COPY_DST });
          const origin = [Math.min(x, e.w - 1), Math.min(y, e.h - 1), 0];
          getEnc().copyTextureToBuffer({ texture: e.tex, origin }, { buffer: rb, bytesPerRow: 256 }, [1, 1, 1]);
          hasRec = true; usedTex.add(tid);
          reads.push({ rb, reqId, bpr: 256, w: 1, h: 1, isR8: e.fmt === 1 });
          break;
        }
        case 20: { // RHI_EXPORT_TEX
          const tid = u32(), w = u32(), h = u32(), fmt = u8(), q = u8(), reqId = u32(), e = texs.get(tid);
          if (!e || e.fmt === 1) break;
          const ew = Math.min(w || e.w, e.w), eh = Math.min(h || e.h, e.h), bpr = (ew * 4 + 255) & ~255;
          if (ew <= 0 || eh <= 0) break;
          endPass();
          const rb = device.createBuffer({ size: bpr * eh, usage: BU.MAP_READ | BU.COPY_DST });
          getEnc().copyTextureToBuffer({ texture: e.tex }, { buffer: rb, bytesPerRow: bpr, rowsPerImage: eh }, [ew, eh, 1]);
          hasRec = true; usedTex.add(tid);
          const mime = EXP_MIMES[fmt] || "image/png", quality = Math.max(0.01, Math.min(1, (q || 92) / 100));
          reads.push({ rb, reqId, bpr, w: ew, h: eh, mime, quality });
          break;
        }
        default: c2dBatch.length = 0; c2dBatchIds.clear(); throw new Error(`bd-rhi-webgpu: unknown BDGP opcode ${op}`);
      }
    }
    submitChecks = null;
    flushEnc();
    if (reads.length) runReadbacks(reads, curCs, checks);
    if (pendingPipes.size) scheduleWarm();
  }

  async function validateShader(wgsl) {
    if (destroyed || lost || !device) return { ok: true, skipped: true, msg: "" };
    let mod = null;
    device.pushErrorScope("validation");
    try {
      mod = device.createShaderModule({ code: String(wgsl || "") });
    } catch (err) {
      device.popErrorScope().catch(() => {});
      return { ok: false, msg: String(err?.message || err) };
    }
    const modErrP = device.popErrorScope().catch(() => null);
    const infoP = mod?.getCompilationInfo ? mod.getCompilationInfo().catch(() => null) : Promise.resolve(null);
    const [info, modErr] = await Promise.all([infoP, modErrP]);
    if (destroyed) return { ok: true, skipped: true, msg: "" };
    const msg = fmtCompileErr(info, modErr?.message);
    return msg ? { ok: false, msg } : { ok: true, msg: "" };
  }

  const getGpuBytes = () => (destroyed ? 0 : bufs.reduce((s, b) => s + b.cap, texBytes + uboCap + c2dStageW * c2dStageH * 4));

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    safe(() => device.removeEventListener("uncapturederror", onUncaptured));
    for (const e of texs.values()) safe(() => e.tex.destroy());
    for (const t of deferred) safe(() => t.destroy());
    for (const r of retiring) safe(() => r.destroy());
    for (const b of bufs) safe(() => b.buf.destroy());
    if (c2dStageTex) safe(() => c2dStageTex.destroy());
    safe(() => uboBuf.destroy()); safe(() => dummyTex.destroy());
    safe(() => ctx.unconfigure()); safe(() => device.destroy());
    if (warmTimer) { cic(warmTimer); warmTimer = 0; }
    texs.clear(); deferred.length = 0; retiring.clear(); opQueue.length = 0;
    c2dBatch.length = 0; c2dBatchIds.clear(); c2dStageTex = null; c2dStageW = c2dStageH = 0;
    pipes.clear(); pipeGen.clear(); pendingPipes.clear(); validatingPipes.clear(); modCache.clear(); bgCache.clear();
    for (const lay of pkLayouts) lay.noTexBg = null;
    sceneBg = null; c2dCanvas = null; c2dCtx = null; c2dBigCanvas = null; c2dBigCtx = null; texBytes = 0;
  }

  return { backend: 1, backendName: "webgpu", device, maxTexDim, uploadBuf, uploadTex, submit, validateShader, getGpuBytes, destroy };
}
