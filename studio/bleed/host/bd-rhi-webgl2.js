// bd-rhi-webgl2.js — thin WebGL2 syscall executor for BDGP v1 (pkg/render/rhi.blood).
// Zero rendering logic, layout, caching policy, or shader strings; all state lives in Blood.
import { applyCanvas2d } from "./blood-canvas2d.js";

const BDGP_MAGIC = 0x50474442, UBO_FRAME = 80, SCRATCH_UNIT = 6;
const DATA_W = 1024, DATA_ROW_B = DATA_W * 16, DATA_ROW_U32 = DATA_W * 4;
const EXP_MIMES = ["image/png", "image/jpeg", "image/webp"];
const DATA_NAMES = ["u_shapes", "u_clips", "u_stops"];
const dec = new TextDecoder("utf-8");

// [hasScene, uboSize, drawBlockName, [t0, t1, t2]] indexed by PK_0..11.
const PK_SPEC = [
  [1, 0, null, []],                                       // 0: PK_SHAPE
  [1, 16, "TrisUniforms", []],                            // 1: PK_TRIS
  [1, 160, "TexUniforms", ["u_tex", "u_mask"]],           // 2: PK_TEX
  [1, 0, null, []],                                       // 3: PK_BG
  [1, 0, null, []],                                       // 4: PK_GRID
  [0, 32, "BlurUniforms", ["u_src"]],                     // 5: PK_BLUR
  [1, 32, "BackdropUniforms", ["u_tex"]],                 // 6: PK_BACKDROP
  [0, 64, "BlendUniforms", ["u_src", "u_dst", "u_mask"]], // 7: PK_BLEND
  [0, 112, "FxUniforms", ["u_src", "u_lut", "u_aux"]],    // 8: PK_FX
  [1, 32, "AntsUniforms", ["u_mask"]],                    // 9: PK_ANTS
  [0, 16, "ChannelUniforms", ["u_src", "u_mask"]],        // 10: PK_CHANNEL
  [1, 336, "PaperUniforms", []],                          // 11: PK_PAPER
];

const safe = (fn) => { try { return fn(); } catch { return null; } };
const nextPow2 = (n) => { let v = 1; while (v < n) v *= 2; return v; };
const makeCanvas2d = (w, h) => typeof OffscreenCanvas !== "undefined"
  ? new OffscreenCanvas(w, h)
  : Object.assign(document.createElement("canvas"), { width: w, height: h });

function unpremulInPlace(px) {
  for (let i = 0; i < px.length; i += 4) {
    const a = px[i + 3];
    if (a === 255) continue;
    if (!a) { px[i] = px[i + 1] = px[i + 2] = 0; continue; }
    const k = 255 / a;
    px[i] = Math.min(255, Math.round(px[i] * k));
    px[i + 1] = Math.min(255, Math.round(px[i + 1] * k));
    px[i + 2] = Math.min(255, Math.round(px[i + 2] * k));
  }
}

async function encodeBlob(rgba, w, h, mime, quality, cs) {
  const c = makeCanvas2d(w, h), opts = cs === "display-p3" ? { colorSpace: cs } : null;
  const c2d = (opts && safe(() => c.getContext("2d", opts))) || c.getContext("2d");
  if (!c2d) throw new Error("bd-rhi-webgl2: 2D context unavailable for export");
  c2d.putImageData((opts && safe(() => new ImageData(rgba, w, h, opts))) || new ImageData(rgba, w, h), 0, 0);
  if (typeof c.convertToBlob === "function") return c.convertToBlob({ type: mime, quality });
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error(`export failed (${mime})`))), mime, quality));
}

export async function createWebGl2Rhi(
  canvas,
  { bitmaps, onShaderError, onPipelineReady, onReadPixel, onExport, onLost, onRestored, onError } = {},
) {
  const gl = canvas && safe(() => canvas.getContext("webgl2", {
    alpha: true, premultipliedAlpha: true, antialias: false, depth: false,
    stencil: false, preserveDrawingBuffer: false, powerPreference: "high-performance",
  }));
  if (!gl) return null;

  let destroyed = false, lost = !!gl.isContextLost?.();
  const maxTexDim = lost ? 4096 : (gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096);
  let parExt = lost ? null : gl.getExtension("KHR_parallel_shader_compile");
  let uboAlign = 256, curCs = "srgb", noP3 = false, texBytes = 0, c2dCanvas = null, c2dCtx = null, c2dBigCanvas = null, c2dBigCtx = null, nextGen = 0, warmTimer = 0;
  const makeDomCanvas2d = (w, h) => (typeof document !== "undefined" && document.createElement)
    ? Object.assign(document.createElement("canvas"), { width: w, height: h })
    : makeCanvas2d(w, h);
  const nextPow2 = (n) => { let v = 1; while (v < n) v *= 2; return v; };
  const texs = new Map(), pipes = new Map(), pendingPipes = new Map(), progCache = new Map(), pipeGen = new Map();
  let warmReadyAt = 0, warmIsIdle = false;
  const ric = (fn) => {
    warmIsIdle = false;
    const wait = warmReadyAt ? Math.max(60, warmReadyAt - performance.now()) : ((warmReadyAt = performance.now() + 500), 500);
    return setTimeout(() => {
      warmTimer = 0;
      if (destroyed || lost) return;
      if (typeof requestIdleCallback === "function") { warmIsIdle = true; warmTimer = requestIdleCallback(fn, { timeout: 2000 }); }
      else fn();
    }, wait);
  };
  const cic = (id) => { if (warmIsIdle) { warmIsIdle = false; cancelIdleCallback(id); } else clearTimeout(id); };
  let dataTex = [], samplers = [], dummyTex = null, scratchUbo = [null, null];
  let vbo = null, ibo = null, uboBuf = null, vboCap = 0, iboCap = 0, uboCap = 0;
  let trisVao = null, emptyVao = null, curBaseVert = 0, activeProg = null, activeVao = null, curBlend = false;
  let boundTex = [null, null, null], boundSamp = [-1, -1, -1];
  let inPass = false, curPipe = null, curTarget = 0, curFbo = null, curW = 0, curH = 0, scissorOn = false;
  const rowPad = new Uint8Array(DATA_ROW_B), rowPadU32 = new Uint32Array(rowPad.buffer), pxBuf = new Uint8Array(4);
  const report = (e) => onError && safe(() => onError(e instanceof Error ? e : new Error(String(e?.message || e))));
  const closeBmp = (id) => { const b = bitmaps?.get(id); if (b) { safe(() => b.close?.()); bitmaps.delete(id); } };
  const T2D = gl.TEXTURE_2D;

  function setTexParams(f) {
    gl.texParameteri(T2D, gl.TEXTURE_MIN_FILTER, f); gl.texParameteri(T2D, gl.TEXTURE_MAG_FILTER, f);
    gl.texParameteri(T2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(T2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(T2D, gl.TEXTURE_BASE_LEVEL, 0); gl.texParameteri(T2D, gl.TEXTURE_MAX_LEVEL, 0);
  }

  function setTrisAttrs(bv) {
    const b = bv * 24;
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 24, b);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 24, b + 8);
    gl.vertexAttribIPointer(2, 1, gl.UNSIGNED_INT, 24, b + 16);
    gl.vertexAttribPointer(3, 1, gl.FLOAT, false, 24, b + 20);
    curBaseVert = bv;
  }

  function allocDataTex(dt, h) {
    dt.tex ||= gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + dt.unit); gl.bindTexture(T2D, dt.tex);
    setTexParams(gl.NEAREST);
    gl.texImage2D(T2D, 0, gl.RGBA32UI, DATA_W, h, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, null);
    dt.h = h; dt.bytes = h * DATA_ROW_B;
  }

  function applyColorSpace(want) {
    if (!("drawingBufferColorSpace" in gl)) return;
    try {
      gl.drawingBufferColorSpace = want;
      if ("unpackColorSpace" in gl) gl.unpackColorSpace = want;
      curCs = want;
    } catch { if (want === "display-p3") { noP3 = true; applyColorSpace("srgb"); } }
  }

  function makeBuf(target, cap) {
    const b = gl.createBuffer();
    gl.bindBuffer(target, b); gl.bufferData(target, cap, gl.DYNAMIC_DRAW);
    return b;
  }

  function initBase() {
    uboAlign = gl.getParameter(gl.UNIFORM_BUFFER_OFFSET_ALIGNMENT) || 256;
    for (const cap of [gl.DEPTH_TEST, gl.STENCIL_TEST, gl.CULL_FACE, gl.SCISSOR_TEST, gl.BLEND]) gl.disable(cap);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1); gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false); gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);

    samplers = [[gl.LINEAR, gl.CLAMP_TO_EDGE], [gl.NEAREST, gl.CLAMP_TO_EDGE], [gl.LINEAR, gl.REPEAT], [gl.NEAREST, gl.REPEAT]]
      .map(([f, w]) => {
        const s = gl.createSampler();
        gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, f); gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, f);
        gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, w); gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, w);
        return s;
      });
    dataTex = [0, 1, 2].map((unit) => {
      const dt = { unit, tex: null, h: 0, bytes: 0 };
      gl.bindSampler(unit, null); allocDataTex(dt, 1);
      return dt;
    });
    dummyTex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT); gl.bindTexture(T2D, dummyTex);
    setTexParams(gl.NEAREST);
    gl.texImage2D(T2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));

    parExt = gl.getExtension("KHR_parallel_shader_compile");
    vboCap = 256; iboCap = 256; uboCap = 65536; scratchUbo = [null, null];
    vbo = makeBuf(gl.ARRAY_BUFFER, vboCap);
    uboBuf = makeBuf(gl.UNIFORM_BUFFER, uboCap);
    trisVao = gl.createVertexArray(); gl.bindVertexArray(trisVao);
    for (let i = 0; i < 4; i++) gl.enableVertexAttribArray(i);
    setTrisAttrs(0);
    ibo = makeBuf(gl.ELEMENT_ARRAY_BUFFER, iboCap);
    emptyVao = gl.createVertexArray(); gl.bindVertexArray(emptyVao);
    activeVao = emptyVao; activeProg = curPipe = curFbo = null; curBlend = inPass = scissorOn = false;
    curTarget = 0; boundTex = [null, null, null]; boundSamp = [-1, -1, -1];
    if (curCs === "display-p3") applyColorSpace("display-p3");
  }

  const handleLost = (ev) => {
    ev?.preventDefault?.();
    if (destroyed) return;
    lost = true; if (warmTimer) { cic(warmTimer); warmTimer = 0; }
    texs.clear(); pipes.clear(); pendingPipes.clear(); progCache.clear(); pipeGen.clear(); parExt = null;
    texBytes = vboCap = iboCap = uboCap = 0;
    dataTex = []; samplers = []; scratchUbo = [null, null]; inPass = false;
    dummyTex = vbo = ibo = uboBuf = trisVao = emptyVao = activeProg = activeVao = curPipe = curFbo = null;
    boundTex = [null, null, null]; boundSamp = [-1, -1, -1];
    safe(() => onLost?.(ev));
  };
  const handleRestored = () => {
    if (destroyed) return;
    lost = false;
    try { initBase(); safe(() => onRestored?.()); } catch (err) { report(err); }
  };

  if (!lost) initBase();
  canvas.addEventListener?.("webglcontextlost", handleLost, false);
  canvas.addEventListener?.("webglcontextrestored", handleRestored, false);

  function ensureFbo(e) {
    if (e.fbo) return e.fbo;
    e.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, e.fbo);
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, T2D, e.tex, 0);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    return e.fbo;
  }

  function readFbo(e, x, y, w, h, out) {
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, ensureFbo(e));
    gl.readPixels(x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, out);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
  }

  function unbindIfSampled(tex) {
    for (let i = 0; i < 3; i++) {
      if (boundTex[i] === tex) {
        gl.activeTexture(gl.TEXTURE0 + 3 + i); gl.bindTexture(T2D, dummyTex); boundTex[i] = dummyTex;
      }
    }
  }

  function freeTex(id) {
    const e = texs.get(id);
    if (!e) return;
    texs.delete(id); texBytes -= e.bytes; unbindIfSampled(e.tex);
    if (e.fbo) { if (curFbo === e.fbo) curFbo = null; gl.deleteFramebuffer(e.fbo); }
    gl.deleteTexture(e.tex);
  }

  function allocTex(id, fmt, w, h, resetInit = false) {
    if (!id || w <= 0 || h <= 0) return null;
    if (w > maxTexDim || h > maxTexDim) { report(`bd-rhi-webgl2: tex ${id} ${w}x${h} > ${maxTexDim}`); return null; }
    const isR8 = fmt === 1, prev = texs.get(id);
    if (prev && (prev.fmt === 1) === isR8 && prev.w === w && prev.h === h) {
      if (fmt === 2) { ensureFbo(prev); if (resetInit) prev.inited = false; }
      return prev;
    }
    if (prev) freeTex(id);
    const tex = gl.createTexture();
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT); gl.bindTexture(T2D, tex);
    setTexParams(gl.LINEAR);
    gl.texImage2D(T2D, 0, isR8 ? gl.R8 : gl.RGBA8, w, h, 0, isR8 ? gl.RED : gl.RGBA, gl.UNSIGNED_BYTE, null);
    const e = { tex, fbo: null, fmt, w, h, bytes: w * h * (isR8 ? 1 : 4), inited: false };
    if (fmt === 2) ensureFbo(e);
    texs.set(id, e); texBytes += e.bytes;
    return e;
  }

  function uploadExternal(id, src, w, h, premul) {
    const e = allocTex(id, 0, w, h);
    if (!e) return;
    // WebGL2 ignores (and warns on) UNPACK_PREMULTIPLY_ALPHA_WEBGL for ImageBitmap.
    const up = premul && !(typeof ImageBitmap !== "undefined" && src instanceof ImageBitmap);
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT); gl.bindTexture(T2D, e.tex);
    if (up) gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    try {
      if (src.width >= w && src.height >= h && (src.width !== w || src.height !== h)) {
        gl.texSubImage2D(T2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, src);
      } else {
        gl.texSubImage2D(T2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, src);
      }
      e.inited = true;
    }
    catch (err) { report(err); }
    finally { if (up) gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false); }
  }

  function releaseProg(pr) {
    if (!pr || --pr.refs > 0) return;
    if (pr.key && progCache.get(pr.key) === pr) progCache.delete(pr.key);
    if (pr.vs) { gl.deleteShader(pr.vs); pr.vs = null; }
    if (pr.fs) { gl.deleteShader(pr.fs); pr.fs = null; }
    if (pr.prog) {
      if (activeProg === pr.prog) { gl.useProgram(null); activeProg = null; }
      gl.deleteProgram(pr.prog); pr.prog = null;
    }
  }

  function startProg(pipeId, kind, spec, vertSrc, fragSrc) {
    const key = pipeId < 100 ? `${kind}\0${vertSrc}\0${fragSrc}` : "";
    if (key) {
      const hit = progCache.get(key);
      if (hit) { hit.refs++; return hit; }
    }
    const vs = gl.createShader(gl.VERTEX_SHADER), fs = gl.createShader(gl.FRAGMENT_SHADER), prog = gl.createProgram();
    gl.shaderSource(vs, vertSrc); gl.compileShader(vs);
    gl.shaderSource(fs, fragSrc); gl.compileShader(fs);
    gl.attachShader(prog, vs); gl.attachShader(prog, fs); gl.linkProgram(prog);
    const pr = { key, prog, vs, fs, spec, linked: false, ok: false, err: "", refs: 1, lastFirstInst: -1, lastYFlip: NaN, uFirstInst: null, uYFlip: null };
    if (key) progCache.set(key, pr);
    return pr;
  }

  function finishProg(pr) {
    if (pr.linked) return pr.ok;
    pr.linked = true;
    const { prog, vs, fs, spec } = pr;
    const ok = !!gl.getProgramParameter(prog, gl.LINK_STATUS);
    if (ok) {
      pr.err = "";
    } else {
      const parts = [];
      if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) { const l = gl.getShaderInfoLog(vs)?.trim(); if (l) parts.push(l); }
      if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) { const l = gl.getShaderInfoLog(fs)?.trim(); if (l) parts.push(l); }
      if (!parts.length) { const l = gl.getProgramInfoLog(prog)?.trim(); if (l) parts.push(l); }
      pr.err = parts.join(" | ") || "GLSL link failed";
    }
    gl.deleteShader(vs); gl.deleteShader(fs); pr.vs = pr.fs = null;
    if (!ok) {
      if (pr.key && progCache.get(pr.key) === pr) progCache.delete(pr.key);
      gl.deleteProgram(prog); pr.prog = null; pr.ok = false;
      return false;
    }
    const fi = gl.getUniformBlockIndex(prog, "FrameUniforms");
    if (fi !== gl.INVALID_INDEX) gl.uniformBlockBinding(prog, fi, 0);
    const di = spec[2] ? gl.getUniformBlockIndex(prog, spec[2]) : gl.INVALID_INDEX;
    if (di !== gl.INVALID_INDEX) gl.uniformBlockBinding(prog, di, 1);
    gl.useProgram(prog);
    DATA_NAMES.forEach((n, i) => { const l = gl.getUniformLocation(prog, n); if (l !== null) gl.uniform1i(l, i); });
    spec[3].forEach((n, i) => { const l = gl.getUniformLocation(prog, n); if (l !== null) gl.uniform1i(l, 3 + i); });
    pr.uFirstInst = gl.getUniformLocation(prog, "u_first_inst");
    pr.uYFlip = gl.getUniformLocation(prog, "u_y_flip");
    if (curPipe) { gl.useProgram(curPipe.pr.prog); activeProg = curPipe.pr.prog; } else activeProg = prog;
    pr.ok = true;
    return true;
  }

  function kickPending(id) {
    const rec = pendingPipes.get(id);
    if (rec && !rec.pr) rec.pr = startProg(id, rec.kind, rec.spec, rec.vertSrc, rec.fragSrc);
  }

  function installPipe(pipeId, kind, blend, spec, pr) {
    const old = pipes.get(pipeId);
    if (old) { if (curPipe === old) curPipe = null; releaseProg(old.pr); }
    const out = { pr, kind, blend, spec };
    pipes.set(pipeId, out);
    return out;
  }

  function ensurePipe(id) {
    if (id === 0xffffffff) return null;
    const ready = pipes.get(id);
    if (ready) return ready;
    const rec = pendingPipes.get(id);
    if (!rec) return null;
    pendingPipes.delete(id);
    const pr = rec.pr || startProg(id, rec.kind, rec.spec, rec.vertSrc, rec.fragSrc);
    if (!finishProg(pr)) {
      const msg = pr.err; releaseProg(pr);
      queueMicrotask(() => { if (!destroyed && pipeGen.get(id) === rec.gen) safe(() => onShaderError?.(id, msg)); });
      return null;
    }
    const out = installPipe(id, rec.kind, rec.blend, rec.spec, pr);
    if (id >= 100) queueMicrotask(() => { if (!destroyed && pipeGen.get(id) === rec.gen) safe(() => onPipelineReady?.(id)); });
    return out;
  }

  function kickUsedInRest(cmdsU8, dv, pos, end, rem) {
    for (let j = 0; j < rem && pos < end; j++) {
      const op = cmdsU8[pos++];
      if (op === 15) { kickPending(dv.getUint32(pos, true)); pos += 8; }
      else if (op === 12) {}
      else if (op === 3 || op === 8 || op === 10) pos += 4;
      else if (op === 1) pos += 9;
      else if (op === 6) pos += 10;
      else if (op === 4) pos += 13;
      else if (op === 13 || op === 14 || op === 17 || op === 19) pos += 16;
      else if (op === 20) pos += 18;
      else if (op === 18) pos += 20;
      else if (op === 11) pos += 21;
      else if (op === 16) pos += 26;
      else if (op === 9) pos += 32;
      else if (op === 2) { pos += 8; pos += 4 + dv.getUint32(pos, true); pos += 4 + dv.getUint32(pos, true); }
      else if (op === 5) { pos += 21; pos += 4 + dv.getUint32(pos, true); }
      else if (op === 7) { pos += 12; pos += 4 + dv.getUint32(pos, true); }
      else break;
    }
  }

  function scheduleWarm() {
    if (destroyed || lost || warmTimer || !parExt || !pendingPipes.size) return;
    warmTimer = ric(() => {
      warmTimer = 0;
      if (destroyed || lost || !parExt || !pendingPipes.size) return;
      for (const [id, rec] of pendingPipes) {
        if (!rec.pr) { kickPending(id); break; }
        if (gl.getProgramParameter(rec.pr.prog, parExt.COMPLETION_STATUS_KHR)) { ensurePipe(id); break; }
      }
      if (pendingPipes.size) scheduleWarm();
    });
  }

  function createPipeline(pipeId, kind, blend, isAsync, vertSrc, fragSrc) {
    const spec = PK_SPEC[kind];
    if (!spec) { report(`bd-rhi-webgl2: unknown pipeline kind ${kind}`); return; }
    const gen = ++nextGen;
    pipeGen.set(pipeId, gen);
    const prevPend = pendingPipes.get(pipeId);
    if (prevPend) { if (prevPend.pr) releaseProg(prevPend.pr); pendingPipes.delete(pipeId); }
    if (!isAsync) {
      const old = pipes.get(pipeId);
      if (old) { if (curPipe === old) curPipe = null; releaseProg(old.pr); pipes.delete(pipeId); }
      pendingPipes.set(pipeId, { kind, blend, spec, vertSrc, fragSrc, gen, pr: null });
      return;
    }
    const pr = startProg(pipeId, kind, spec, vertSrc, fragSrc);
    const settle = () => {
      if (destroyed || lost || pipeGen.get(pipeId) !== gen) { if (!lost) releaseProg(pr); return; }
      if (parExt && !pr.linked && !gl.getProgramParameter(pr.prog, parExt.COMPLETION_STATUS_KHR)) {
        setTimeout(settle, 8); return;
      }
      if (!finishProg(pr)) { const msg = pr.err; releaseProg(pr); safe(() => onShaderError?.(pipeId, msg)); return; }
      installPipe(pipeId, kind, blend, spec, pr);
      safe(() => onPipelineReady?.(pipeId));
    };
    if (parExt) setTimeout(settle, 0); else queueMicrotask(settle);
  }

  function bindUboSlot(slot, off, size, uboU8) {
    if (off % uboAlign === 0 && off + size <= uboCap) {
      gl.bindBufferRange(gl.UNIFORM_BUFFER, slot, uboBuf, off, size); return;
    }
    const sb = (scratchUbo[slot] ||= gl.createBuffer()), tmp = new Uint8Array(size);
    if (uboU8 && off < uboU8.byteLength) tmp.set(uboU8.subarray(off, Math.min(uboU8.byteLength, off + size)));
    gl.bindBuffer(gl.UNIFORM_BUFFER, sb); gl.bufferData(gl.UNIFORM_BUFFER, tmp, gl.DYNAMIC_DRAW);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, slot, sb);
  }

  function uploadBuf(slot, u8View) {
    if (destroyed || lost || !u8View?.byteLength) return;
    const len = u8View.byteLength;
    if (slot >= 0 && slot <= 2) {
      const dt = dataTex[slot];
      let rows = Math.ceil(len / DATA_ROW_B), useLen = len;
      if (rows > maxTexDim) { report(`bd-rhi-webgl2: data tex ${slot} > ${maxTexDim}`); rows = maxTexDim; useLen = rows * DATA_ROW_B; }
      if (rows > dt.h) allocDataTex(dt, Math.min(maxTexDim, Math.max(16, nextPow2(rows))));
      else { gl.activeTexture(gl.TEXTURE0 + dt.unit); gl.bindTexture(T2D, dt.tex); }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      const full = Math.floor(useLen / DATA_ROW_B), rem = useLen - full * DATA_ROW_B;
      if ((u8View.byteOffset & 3) === 0) {
        if (full > 0) {
          const v = new Uint32Array(u8View.buffer, u8View.byteOffset, full * DATA_ROW_U32);
          gl.texSubImage2D(T2D, 0, 0, 0, DATA_W, full, gl.RGBA_INTEGER, gl.UNSIGNED_INT, v);
        }
        if (rem > 0) {
          rowPad.set(u8View.subarray(full * DATA_ROW_B, useLen)); rowPad.fill(0, rem);
          gl.texSubImage2D(T2D, 0, 0, full, DATA_W, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, rowPadU32);
        }
      } else {
        const tmp = new Uint8Array(rows * DATA_ROW_B); tmp.set(u8View.subarray(0, useLen));
        gl.texSubImage2D(T2D, 0, 0, 0, DATA_W, rows, gl.RGBA_INTEGER, gl.UNSIGNED_INT, new Uint32Array(tmp.buffer));
      }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    } else if (slot === 3 || slot === 4) {
      const isIdx = slot === 4, tgt = isIdx ? gl.ELEMENT_ARRAY_BUFFER : gl.ARRAY_BUFFER;
      if (isIdx && activeVao !== trisVao) { gl.bindVertexArray(trisVao); activeVao = trisVao; }
      gl.bindBuffer(tgt, isIdx ? ibo : vbo);
      if (len > (isIdx ? iboCap : vboCap)) {
        const cap = Math.max(256, nextPow2(len));
        if (isIdx) iboCap = cap; else vboCap = cap;
        gl.bufferData(tgt, cap, gl.DYNAMIC_DRAW);
      }
      gl.bufferSubData(tgt, 0, u8View);
    }
  }

  function uploadTex(texId, fmt, x, y, w, h, u8View) {
    if (destroyed || lost || !texId || !u8View || w <= 0 || h <= 0) return;
    const isR8 = fmt === 1, need = w * h * (isR8 ? 1 : 4);
    if (u8View.byteLength < need) { report(`bd-rhi-webgl2: uploadTex ${texId} short`); return; }
    let e = texs.get(texId);
    if (x === 0 && y === 0 && (!e || (e.fmt === 1) !== isR8 || e.w < w || e.h < h)) e = allocTex(texId, fmt, w, h);
    if (!e || x + w > e.w || y + h > e.h) return;
    gl.activeTexture(gl.TEXTURE0 + SCRATCH_UNIT); gl.bindTexture(T2D, e.tex);
    if (!e.inited && (x !== 0 || y !== 0 || w < e.w || h < e.h)) {
      gl.texSubImage2D(T2D, 0, 0, 0, e.w, e.h, isR8 ? gl.RED : gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(e.bytes));
    }
    gl.texSubImage2D(T2D, 0, x, y, w, h, isR8 ? gl.RED : gl.RGBA, gl.UNSIGNED_BYTE, u8View);
    e.inited = true;
  }

  const setFirstInst = (fi) => {
    const pr = curPipe.pr;
    if (pr.uFirstInst !== null && pr.lastFirstInst !== fi) {
      gl.uniform1ui(pr.uFirstInst, fi); pr.lastFirstInst = fi;
    }
  };

  function submit(cmdsU8, uboU8) {
    if (destroyed || lost || !cmdsU8 || cmdsU8.byteLength < 16) return;
    const dv = new DataView(cmdsU8.buffer, cmdsU8.byteOffset, cmdsU8.byteLength);
    if (dv.getUint32(0, true) !== BDGP_MAGIC || dv.getUint16(4, true) !== 1) throw new Error("bd-rhi-webgl2: bad BDGP");
    const opCnt = dv.getUint32(8, true), end = 16 + dv.getUint32(12, true);
    if (end > cmdsU8.byteLength) throw new Error("bd-rhi-webgl2: truncated BDGP frame");

    const uLen = uboU8 ? uboU8.byteLength : 0, uNeed = Math.max(512, uLen + 512);
    if (uNeed > uboCap || uLen > 0) {
      gl.bindBuffer(gl.UNIFORM_BUFFER, uboBuf);
      if (uNeed > uboCap) { uboCap = nextPow2(uNeed); gl.bufferData(gl.UNIFORM_BUFFER, uboCap, gl.DYNAMIC_DRAW); }
      if (uLen > 0) gl.bufferSubData(gl.UNIFORM_BUFFER, 0, uboU8);
    }

    let p = 16, kickedBatch = false, lastFOff = -1;
    const u8 = () => cmdsU8[p++];
    const u32 = () => { const v = dv.getUint32(p, true); p += 4; return v; };
    const f32 = () => { const v = dv.getFloat32(p, true); p += 4; return v; };

    for (let i = 0; i < opCnt && p < end; i++) {
      const op = u8();
      switch (op) {
        case 1: { // RHI_CONFIGURE
          const w = Math.max(1, Math.min(maxTexDim, u32())), h = Math.max(1, Math.min(maxTexDim, u32()));
          const want = u8() === 1 && !noP3 ? "display-p3" : "srgb";
          if (canvas.width !== w) canvas.width = w;
          if (canvas.height !== h) canvas.height = h;
          if (want !== curCs) applyColorSpace(want);
          break;
        }
        case 2: { // RHI_CREATE_PIPELINE
          const id = u32(), kind = u8(), blend = u8(); p += 1; const isAsync = u8() === 1;
          const la = u32(), srcA = la ? dec.decode(cmdsU8.subarray(p, p + la)) : ""; p += la;
          const lb = u32(), srcB = lb ? dec.decode(cmdsU8.subarray(p, p + lb)) : ""; p += lb;
          createPipeline(id, kind, blend, isAsync, srcA, srcB);
          break;
        }
        case 3: { // RHI_FREE_PIPELINE
          const id = u32();
          pipeGen.delete(id);
          const pend = pendingPipes.get(id);
          if (pend) { if (pend.pr) releaseProg(pend.pr); pendingPipes.delete(id); }
          const rec = pipes.get(id);
          if (!rec) break;
          if (curPipe === rec) curPipe = null;
          releaseProg(rec.pr); pipes.delete(id);
          break;
        }
        case 4: allocTex(u32(), u8(), u32(), u32(), true); break;
        case 5: { // RHI_TEX_WRITE
          const id = u32(), fmt = u8(), x = u32(), y = u32(), w = u32(), h = u32(), len = u32();
          uploadTex(id, fmt, x, y, w, h, cmdsU8.subarray(p, p + len)); p += len;
          break;
        }
        case 6: { // RHI_TEX_FROM_BMP
          const id = u32(), bmpId = u32(), premul = u8() !== 0, freeBmp = u8() !== 0, bmp = bitmaps?.get(bmpId);
          if (bmp && bmp.width > 0 && bmp.height > 0) uploadExternal(id, bmp, bmp.width, bmp.height, premul);
          if (freeBmp) closeBmp(bmpId);
          break;
        }
        case 7: { // RHI_TEX_FROM_C2D
          const id = u32(), w = u32(), h = u32(), len = u32(), bwc2 = cmdsU8.subarray(p, p + len); p += len;
          if (w <= 0 || h <= 0 || w > maxTexDim || h > maxTexDim) break;
          const big = w > 2048 || h > 1024;
          const capW = Math.min(maxTexDim, Math.max(256, nextPow2(w)));
          const capH = Math.min(maxTexDim, Math.max(64, nextPow2(h)));
          let cv = big ? c2dBigCanvas : c2dCanvas, c2 = big ? c2dBigCtx : c2dCtx;
          if (!cv) {
            cv = makeDomCanvas2d(capW, capH); c2 = cv.getContext("2d", { willReadFrequently: true });
            if (big) { c2dBigCanvas = cv; c2dBigCtx = c2; } else { c2dCanvas = cv; c2dCtx = c2; }
          } else {
            if (cv.width < w) cv.width = capW;
            if (cv.height < h) cv.height = capH;
          }
          if (c2) {
            c2.save(); c2.setTransform(1, 0, 0, 1, 0, 0);
            c2.beginPath(); c2.rect(0, 0, w, h); c2.clip();
            c2.clearRect(0, 0, w, h); c2.font = "10px sans-serif";
          }
          try { applyCanvas2d(cv, bwc2, true); } finally { if (c2) { c2.restore(); c2.beginPath(); } }
          uploadExternal(id, cv, w, h, true);
          break;
        }
        case 8: freeTex(u32()); break;
        case 9: { // RHI_TEX_COPY
          const sid = u32(), did = u32(), sx = u32(), sy = u32(), dx = u32(), dy = u32(), w = u32(), h = u32();
          const s = texs.get(sid), d = texs.get(did);
          const cw = s && d ? Math.min(w, s.w - sx, d.w - dx) : 0, ch = s && d ? Math.min(h, s.h - sy, d.h - dy) : 0;
          if (cw <= 0 || ch <= 0) break;
          if (scissorOn) gl.disable(gl.SCISSOR_TEST);
          const sf = ensureFbo(s), df = ensureFbo(d);
          if (!s.inited) {
            gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, sf);
            gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
            s.inited = true;
          }
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, sf); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, df);
          if (!d.inited && !(dx === 0 && dy === 0 && cw === d.w && ch === d.h)) {
            gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
          }
          gl.blitFramebuffer(sx, sy, sx + cw, sy + ch, dx, dy, dx + cw, dy + ch, gl.COLOR_BUFFER_BIT, gl.NEAREST);
          d.inited = true;
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null); gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, curFbo);
          if (scissorOn) gl.enable(gl.SCISSOR_TEST);
          break;
        }
        case 10: closeBmp(u32()); break;
        case 11: { // RHI_BEGIN_PASS
          const tid = u32(), clear = u8() !== 0, r = f32(), g = f32(), b = f32(), a = f32();
          const e = tid ? texs.get(tid) : null;
          if (tid && !e) { inPass = false; curPipe = null; break; }
          if (e) unbindIfSampled(e.tex);
          curFbo = e ? ensureFbo(e) : null; curTarget = tid;
          curW = e ? e.w : (gl.drawingBufferWidth || canvas.width);
          curH = e ? e.h : (gl.drawingBufferHeight || canvas.height);
          gl.bindFramebuffer(gl.FRAMEBUFFER, curFbo); gl.viewport(0, 0, curW, curH);
          if (scissorOn) { gl.disable(gl.SCISSOR_TEST); scissorOn = false; }
          if (clear || (e && !e.inited)) {
            if (clear) gl.clearColor(r, g, b, a); else gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
          }
          if (e) e.inited = true;
          inPass = true; curPipe = null;
          break;
        }
        case 12: inPass = false; curPipe = null; curFbo = null; if (scissorOn) { gl.disable(gl.SCISSOR_TEST); scissorOn = false; } break;
        case 13: case 14: { // RHI_SET_VIEWPORT / RHI_SET_SCISSOR
          const x = u32(), y = u32(), w = u32(), h = u32();
          if (!inPass) break;
          const cx = Math.min(x, curW), cy = Math.min(y, curH), cw = Math.min(w, curW - cx), ch = Math.min(h, curH - cy);
          const gy = curTarget === 0 ? curH - cy - ch : cy;
          if (op === 13) gl.viewport(cx, gy, cw, ch);
          else { if (!scissorOn) { gl.enable(gl.SCISSOR_TEST); scissorOn = true; } gl.scissor(cx, gy, cw, ch); }
          break;
        }
        case 15: { // RHI_SET_PIPELINE
          const id = u32(), fb = u32();
          if (parExt && !kickedBatch && pendingPipes.size && (pendingPipes.has(id) || pendingPipes.has(fb))) {
            kickedBatch = true;
            kickPending(id);
            kickUsedInRest(cmdsU8, dv, p, end, opCnt - i - 1);
          }
          curPipe = ensurePipe(id) || ensurePipe(fb) || null;
          if (!curPipe) break;
          if (activeProg !== curPipe.pr.prog) { gl.useProgram(curPipe.pr.prog); activeProg = curPipe.pr.prog; }
          const wb = curPipe.blend === 1, wv = curPipe.kind === 1 ? trisVao : emptyVao;
          if (wb !== curBlend) { wb ? gl.enable(gl.BLEND) : gl.disable(gl.BLEND); curBlend = wb; }
          if (activeVao !== wv) { gl.bindVertexArray(wv); activeVao = wv; }
          break;
        }
        case 16: { // RHI_BIND
          const fOff = u32(), dOff = u32(), dLen = u32();
          const t0 = u32(), t1 = u32(), t2 = u32(), samp = u8(), yf = u8() ? -1 : 1;
          if (!inPass || !curPipe) break;
          const spec = curPipe.spec;
          if (spec[0] && fOff !== lastFOff) { bindUboSlot(0, fOff, UBO_FRAME, uboU8); lastFOff = fOff; }
          if (spec[1] > 0) bindUboSlot(1, dOff, dLen >= spec[1] ? dLen : spec[1], uboU8);
          const pr = curPipe.pr;
          if (pr.uYFlip !== null && pr.lastYFlip !== yf) { gl.uniform1f(pr.uYFlip, yf); pr.lastYFlip = yf; }
          for (let k = 0; k < spec[3].length; k++) {
            const tid = k === 0 ? t0 : k === 1 ? t1 : t2, tex = (tid && texs.get(tid)?.tex) || dummyTex, unit = 3 + k;
            if (boundTex[k] !== tex) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(T2D, tex); boundTex[k] = tex; }
            const sm = samp > 3 ? (samp >> (k * 2)) & 3 : samp & 3;
            if (boundSamp[k] !== sm) { gl.bindSampler(unit, samplers[sm]); boundSamp[k] = sm; }
          }
          break;
        }
        case 17: {
          const vc = u32(), ic = u32(), fv = u32(), fi = u32();
          if (inPass && curPipe) { setFirstInst(fi); gl.drawArraysInstanced(gl.TRIANGLES, fv, vc, ic); }
          break;
        }
        case 18: {
          const ic = u32(), inst = u32(), fi = u32(), bv = dv.getInt32(p, true); p += 4; const fInst = u32();
          if (!inPass || !curPipe) break;
          const nbv = bv > 0 ? bv : 0;
          if (nbv !== curBaseVert) setTrisAttrs(nbv);
          setFirstInst(fInst);
          gl.drawElementsInstanced(gl.TRIANGLES, ic, gl.UNSIGNED_INT, fi * 4, inst);
          break;
        }
        case 19: { // RHI_READ_PIXEL
          const tid = u32(), x = u32(), y = u32(), reqId = u32(), e = texs.get(tid);
          if (!e) { queueMicrotask(() => { if (!destroyed) safe(() => onReadPixel?.(reqId, 0, 0, 0, 0)); }); break; }
          readFbo(e, Math.min(x, e.w - 1), Math.min(y, e.h - 1), 1, 1, pxBuf);
          const isR8 = e.fmt === 1;
          if (!isR8) unpremulInPlace(pxBuf);
          const r = pxBuf[0], g = isR8 ? 0 : pxBuf[1], b = isR8 ? 0 : pxBuf[2], a = isR8 ? 255 : pxBuf[3];
          queueMicrotask(() => { if (!destroyed) safe(() => onReadPixel?.(reqId, r, g, b, a)); });
          break;
        }
        case 20: { // RHI_EXPORT_TEX
          const tid = u32(), w = u32(), h = u32(), fmt = u8(), q = u8(), reqId = u32(), e = texs.get(tid);
          if (!e || e.fmt === 1) break;
          const ew = Math.min(w || e.w, e.w), eh = Math.min(h || e.h, e.h);
          if (ew <= 0 || eh <= 0) break;
          const raw = new Uint8Array(ew * eh * 4);
          readFbo(e, 0, 0, ew, eh, raw);
          unpremulInPlace(raw);
          const mime = EXP_MIMES[fmt] || "image/png", quality = Math.max(0.01, Math.min(1, (q || 92) / 100));
          encodeBlob(new Uint8ClampedArray(raw.buffer), ew, eh, mime, quality, curCs)
            .then((blob) => { if (!destroyed) safe(() => onExport?.(reqId, blob, ew, eh, mime)); })
            .catch((err) => { if (!destroyed) report(err); });
          break;
        }
        default: throw new Error(`bd-rhi-webgl2: unknown BDGP opcode ${op}`);
      }
    }
    if (pendingPipes.size) scheduleWarm();
  }

  const getGpuBytes = () => (destroyed || lost ? 0 : dataTex.reduce((s, d) => s + d.bytes, texBytes + uboCap + vboCap + iboCap));

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    canvas.removeEventListener?.("webglcontextlost", handleLost, false);
    canvas.removeEventListener?.("webglcontextrestored", handleRestored, false);
    if (!lost) {
      for (const e of texs.values()) { if (e.fbo) gl.deleteFramebuffer(e.fbo); gl.deleteTexture(e.tex); }
      for (const r of pipes.values()) releaseProg(r.pr);
      for (const r of pendingPipes.values()) if (r.pr) releaseProg(r.pr);
      for (const dt of dataTex) if (dt.tex) gl.deleteTexture(dt.tex);
      for (const s of samplers) gl.deleteSampler(s);
      if (dummyTex) gl.deleteTexture(dummyTex);
      for (const b of [vbo, ibo, uboBuf, ...scratchUbo]) if (b) gl.deleteBuffer(b);
      for (const v of [trisVao, emptyVao]) if (v) gl.deleteVertexArray(v);
    }
    if (warmTimer) { cic(warmTimer); warmTimer = 0; }
    texs.clear(); pipes.clear(); pendingPipes.clear(); progCache.clear(); pipeGen.clear(); texBytes = 0; c2dCanvas = null; c2dCtx = null; c2dBigCanvas = null; c2dBigCtx = null;
  }

  return { backend: 2, backendName: "webgl2", maxTexDim, uploadBuf, uploadTex, submit, getGpuBytes, destroy };
}
