// Bleed homepage. No dependencies, no build step.
// Every shader is written once, in the overlap of GLSL and WGSL. WebGL2 runs it as is;
// `wgsl()` translates it for WebGPU. Canvases start near the viewport and stop outside it.

const root = document.documentElement;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
const mix = (a, b, t) => a + (b - a) * t;
const ease = (rate, dt) => 1 - Math.exp(-rate * dt);
const calm = matchMedia('(prefers-reduced-motion: reduce)');
const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
const isDark = () => root.dataset.theme !== 'light';
const RED = hex('#e12631');

// ---------------------------------------------------------------------------
// GPU
// ---------------------------------------------------------------------------

const TYPES = { float: 'f32', int: 'i32', bool: 'bool', vec2: 'vec2f', vec3: 'vec3f', vec4: 'vec4f' };

function wgsl(src) {
  return src
    .replace(/\bconst (\w+) (\w+) =/g, (_, t, n) => `const ${n}: ${TYPES[t]} =`)
    .replace(/\b(void|float|int|bool|vec[234]) (\w+)\(((?:\w+ \w+(?:, )?)*)\) \{/g, (_, r, n, args) =>
      `fn ${n}(${args.split(', ').filter(Boolean).map((a) => a.split(' ')).map(([t, p]) => `${p}: ${TYPES[t]}`).join(', ')})${r === 'void' ? '' : ` -> ${TYPES[r]}`} {`)
    .replace(/\b(float|int|bool|vec[234]) (\w+)(;| =)/g, (_, t, n, e) => `var ${n}: ${TYPES[t]}${e}`)
    .replace(/\b(vec[234])\(/g, '$1f(')
    .replace(/\bfloat\(/g, 'f32(')
    .replace(/\bint\(/g, 'i32(');
}

/** Packs `{ name: components }` into vec4 slots. More than 4 components means an array of vec4. */
function layout(spec) {
  const at = {};
  let n = 0;
  for (const [name, size] of Object.entries(spec)) {
    const align = size === 2 ? 2 : size > 2 ? 4 : 1;
    n = Math.ceil(n / align) * align;
    at[name] = { off: n, size };
    n += size;
  }
  return { at, vec4s: Math.max(1, Math.ceil(n / 4)) };
}

function bindUniforms(src, { at }, block) {
  return src
    .replace(/\bu\.(\w+)\[([^\]]+)\]/g, (_, n, i) => `${block}[${at[n].off / 4} + ${i}]`)
    .replace(/\bu\.(\w+)/g, (_, n) => {
      const { off, size } = at[n];
      return `${block}[${off >> 2}].${'xyzw'.slice(off % 4, (off % 4) + size)}`;
    });
}

function packUniforms(data, { at }, values) {
  for (const n in values) {
    const v = values[n];
    if (at[n] === undefined) continue;
    if (typeof v === 'number') data[at[n].off] = v;
    else data.set(v, at[n].off);
  }
}

const WGPU_FORMAT = { r8: 'r8unorm', rgba8: 'rgba8unorm', rgba16f: 'rgba16float', rgba32f: 'rgba32float' };
let sharedDevice;

function getDevice() {
  return (sharedDevice ??= (async () => {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' }).catch(() => null);
    const device = await adapter?.requestDevice().catch(() => null);
    device?.lost.then(() => views.forEach(retire));
    return device ?? null;
  })());
}

class Gpu {
  constructor(device, canvas) {
    this.d = device;
    this.kind = 'webgpu';
    this.ctx = canvas.getContext('webgpu');
    this.format = navigator.gpu.getPreferredCanvasFormat();
    this.ctx.configure({ device, format: this.format, alphaMode: 'premultiplied' });
    this.smp = device.createSampler({ magFilter: 'linear', minFilter: 'linear' });
  }

  async program({ frag, vert, raw = '', u = {}, tex = 0, data = 0, target, add = false }) {
    const map = layout(u), n = tex + data, d = this.d;
    let head = `struct Block { v: array<vec4f, ${map.vec4s}> }\n@group(0) @binding(0) var<uniform> B: Block;\n@group(0) @binding(1) var smp: sampler;\nvar<private> va: vec4f;\nvar<private> vb: vec4f;\n`;
    for (let i = 0; i < n; i++) {
      head += `@group(0) @binding(${i + 2}) var t${i}: texture_2d<f32>;\n`;
      head += i < tex
        ? `fn tex${i}(uv: vec2f) -> vec4f { return textureSampleLevel(t${i}, smp, uv, 0.0); }\n`
        : `fn get${i}(x: i32, y: i32) -> vec4f { return textureLoad(t${i}, vec2i(x, y), 0); }\n`;
    }
    const body = bindUniforms(wgsl((vert ?? 'vec4 vert(int v, int i) { return vec4(float(v % 2) * 4.0 - 1.0, 1.0 - float(v / 2) * 4.0, 0.0, 1.0); }') + '\n' + frag) + '\n' + raw, map, 'B.v');
    const code = `${head}${body}
struct V { @builtin(position) p: vec4f, @location(0) a: vec4f, @location(1) b: vec4f }
@vertex fn vs(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> V { var o: V; o.p = vert(i32(v), i32(i)); o.a = va; o.b = vb; return o; }
@fragment fn fs(f: V) -> @location(0) vec4f { va = f.a; vb = f.b; return frag(f.p.xy); }`;
    const module = d.createShaderModule({ code });
    const vis = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    const bgl = d.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: vis, buffer: {} },
        { binding: 1, visibility: vis, sampler: {} },
        ...Array.from({ length: n }, (_, i) => ({ binding: i + 2, visibility: vis, texture: { sampleType: i < tex ? 'float' : 'unfilterable-float' } })),
      ],
    });
    const over = { srcFactor: 'one', dstFactor: add ? 'one' : 'one-minus-src-alpha' };
    const pipe = await d.createRenderPipelineAsync({
      layout: d.createPipelineLayout({ bindGroupLayouts: [bgl] }),
      vertex: { module, entryPoint: 'vs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: target ? WGPU_FORMAT[target] : this.format, blend: { color: over, alpha: over } }] },
    });
    const buf = d.createBuffer({ size: map.vec4s * 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    return { map, pipe, bgl, buf, values: new Float32Array(map.vec4s * 4), key: null };
  }

  /** Compiles hand-written WGSL. Returns null instead of complaining when it has mistakes. */
  async attempt(spec) {
    this.d.pushErrorScope('validation');
    const made = this.program(spec).catch(() => null);
    const bad = await this.d.popErrorScope();
    return bad ? (await made, null) : made;
  }

  texture(w, h, format = 'rgba8') {
    const tex = this.d.createTexture({ size: [w, h], format: WGPU_FORMAT[format], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
    return { w, h, format, tex, view: tex.createView() };
  }

  image(source, format = 'rgba8', premultipliedAlpha = false) {
    const t = this.texture(source.width, source.height, format);
    this.d.queue.copyExternalImageToTexture({ source }, { texture: t.tex, premultipliedAlpha }, [t.w, t.h]);
    return t;
  }

  data(w, h, format, array) {
    const t = this.texture(w, h, format);
    this.d.queue.writeTexture({ texture: t.tex }, array, { bytesPerRow: array.byteLength / h }, [w, h]);
    return t;
  }

  write(t, array) { this.d.queue.writeTexture({ texture: t.tex }, array, { bytesPerRow: array.byteLength / t.h }, [t.w, t.h]); }
  patch(t, source, x, y) { this.d.queue.copyExternalImageToTexture({ source }, { texture: t.tex, origin: [x, y] }, [source.width, source.height]); }
  free(t) { t?.tex.destroy(); }

  draw(p, target, values, textures = [], { count = 3, instances = 1, clear = null } = {}) {
    packUniforms(p.values, p.map, values);
    this.d.queue.writeBuffer(p.buf, 0, p.values);
    if (!p.key || textures.some((t, i) => p.key[i] !== t)) {
      p.key = [...textures];
      p.group = this.d.createBindGroup({ layout: p.bgl, entries: [{ binding: 0, resource: { buffer: p.buf } }, { binding: 1, resource: this.smp }, ...textures.map((t, i) => ({ binding: i + 2, resource: t.view }))] });
    }
    const enc = this.d.createCommandEncoder();
    const pass = enc.beginRenderPass({ colorAttachments: [{ view: target ? target.view : this.ctx.getCurrentTexture().createView(), loadOp: clear ? 'clear' : 'load', clearValue: clear ?? undefined, storeOp: 'store' }] });
    pass.setPipeline(p.pipe);
    pass.setBindGroup(0, p.group);
    pass.draw(count, instances);
    pass.end();
    this.d.queue.submit([enc.finish()]);
  }
}

class Gl {
  constructor(gl, canvas) {
    this.gl = gl;
    this.canvas = canvas;
    this.kind = 'webgl2';
    this.fbo = gl.createFramebuffer();
    this.half = !!(gl.getExtension('EXT_color_buffer_float') ?? gl.getExtension('EXT_color_buffer_half_float'));
    gl.bindVertexArray(gl.createVertexArray());
    gl.enable(gl.BLEND);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    this.formats = { r8: [gl.R8, gl.RED, gl.UNSIGNED_BYTE], rgba8: [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE], rgba16f: [gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT], rgba32f: [gl.RGBA32F, gl.RGBA, gl.FLOAT] };
    canvas.addEventListener('webglcontextlost', () => views.forEach((v) => { if (v.canvas === canvas) retire(v); }));
  }

  // Textures are stored bottom row first, so both backends see (0, 0) at the top left.
  async program({ frag, vert, u = {}, tex = 0, data = 0, add = false }) {
    const gl = this.gl, map = layout(u), n = tex + data;
    let head = `#version 300 es\nprecision highp float;\nprecision highp int;\nprecision highp sampler2D;\n#define atan2 atan\n#define dpdx dFdx\n#define dpdy dFdy\nuniform vec4 U[${map.vec4s}];\nuniform float flipH;\nfloat select(float a, float b, bool c) { return c ? b : a; }\nvec2 select(vec2 a, vec2 b, bool c) { return c ? b : a; }\nvec3 select(vec3 a, vec3 b, bool c) { return c ? b : a; }\nvec4 select(vec4 a, vec4 b, bool c) { return c ? b : a; }\n`;
    for (let i = 0; i < n; i++) {
      head += `uniform sampler2D t${i};\n`;
      head += i < tex
        ? `vec4 tex${i}(vec2 uv) { return textureLod(t${i}, vec2(uv.x, 1.0 - uv.y), 0.0); }\n`
        : `vec4 get${i}(int x, int y) { return texelFetch(t${i}, ivec2(x, textureSize(t${i}, 0).y - 1 - y), 0); }\n`;
    }
    const compile = (type, body) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, head + bindUniforms(body, map, 'U'));
      gl.compileShader(s);
      return s;
    };
    const vs = compile(gl.VERTEX_SHADER, `out vec4 va;\nout vec4 vb;\n${vert ?? 'vec4 vert(int v, int i) { return vec4(float(v % 2) * 4.0 - 1.0, 1.0 - float(v / 2) * 4.0, 0.0, 1.0); }'}\nvoid main() { gl_Position = vert(gl_VertexID, gl_InstanceID); }`);
    const fs = compile(gl.FRAGMENT_SHADER, `in vec4 va;\nin vec4 vb;\nout vec4 color;\n${frag}\nvoid main() { color = frag(vec2(gl_FragCoord.x, flipH - gl_FragCoord.y)); }`);
    const prog = gl.createProgram();
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    await new Promise((r) => setTimeout(r)); // Let the driver compile before asking how it went.
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(`${gl.getShaderInfoLog(vs) ?? ''}${gl.getShaderInfoLog(fs) ?? ''}${gl.getProgramInfoLog(prog) ?? ''}`);
    return { map, prog, add, U: gl.getUniformLocation(prog, 'U'), H: gl.getUniformLocation(prog, 'flipH'), T: Array.from({ length: n }, (_, i) => gl.getUniformLocation(prog, `t${i}`)), values: new Float32Array(map.vec4s * 4) };
  }

  texture(w, h, format = 'rgba8', source = null) {
    const gl = this.gl, [internal, fmt, type] = this.formats[format], tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, !!source);
    if (source && !ArrayBuffer.isView(source)) gl.texImage2D(gl.TEXTURE_2D, 0, internal, fmt, type, source);
    else gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, fmt, type, source);
    const filter = format === 'rgba32f' ? gl.NEAREST : gl.LINEAR;
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, filter], [gl.TEXTURE_MAG_FILTER, filter], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    return { w, h, format, tex };
  }

  image(source, format = 'rgba8', premultiply = false) {
    this.gl.pixelStorei(this.gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiply);
    const t = this.texture(source.width, source.height, format, source);
    this.gl.pixelStorei(this.gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    return t;
  }

  data(w, h, format, array) { return this.texture(w, h, format, array); }
  write(t, array) { this.patch(t, array, 0, 0, t.w, t.h); }

  patch(t, source, x, y, w = source.width, h = source.height) {
    const gl = this.gl, [, fmt, type] = this.formats[t.format];
    gl.bindTexture(gl.TEXTURE_2D, t.tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x, t.h - y - h, w, h, fmt, type, source);
  }

  free(t) { if (t) this.gl.deleteTexture(t.tex); }

  draw(p, target, values, textures = [], { count = 3, instances = 1, clear = null } = {}) {
    const gl = this.gl, w = target?.w ?? this.canvas.width, h = target?.h ?? this.canvas.height;
    packUniforms(p.values, p.map, values);
    gl.bindFramebuffer(gl.FRAMEBUFFER, target ? this.fbo : null);
    if (target) gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.tex, 0);
    gl.viewport(0, 0, w, h);
    if (clear) { gl.clearColor(...clear); gl.clear(gl.COLOR_BUFFER_BIT); }
    gl.blendFunc(gl.ONE, p.add ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(p.prog);
    gl.uniform4fv(p.U, p.values);
    gl.uniform1f(p.H, h);
    textures.forEach((t, i) => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, t.tex); gl.uniform1i(p.T[i], i); });
    gl.drawArraysInstanced(gl.TRIANGLES, 0, count, instances);
  }
}

async function openGpu(canvas) {
  const device = await getDevice();
  if (device) return new Gpu(device, canvas);
  const gl = canvas.getContext('webgl2', { antialias: false, premultipliedAlpha: true });
  return gl ? new Gl(gl, canvas) : null;
}

// ---------------------------------------------------------------------------
// Views: one shared frame loop, and only for what is on screen
// ---------------------------------------------------------------------------

const views = new Set();
let queued = 0, last = 0;

function wake() { if (!queued && !document.hidden) queued = requestAnimationFrame(loop); }

function loop(now) {
  queued = 0;
  const dt = Math.min(0.05, (now - last) / 1000 || 0.016);
  last = now;
  let again = false;
  for (const v of views) {
    if (!v.ready || !v.seen) continue;
    const live = v.live && !calm.matches;
    // With reduced motion a frame is a jump: every easing lands at once.
    if (live || v.dirty) { v.dirty = false; v.frame(calm.matches ? 4 : now / 1000, calm.matches ? 1 : dt); }
    again ||= live || v.dirty;
  }
  if (again) wake();
}

const poke = (v) => { v.dirty = true; if (v.ready && v.seen) wake(); };

/** Without a GPU, or after losing one: back to the plain HTML, or to the still kept in `<noscript>`. */
function retire(v) {
  const box = v.canvas.parentElement, still = $('noscript', box);
  v.ready = false;
  box.classList.remove('on');
  if (still) { v.canvas.hidden = true; still.outerHTML = still.textContent; }
  v.plain?.();
}

/** Registers a canvas view. `start` runs once, shortly before the canvas scrolls into view; `v.plain` runs if it can't draw. */
function view(canvas, { start, maxDpr = 2, live = false, budget = 5.6e6 }) {
  const v = { canvas, live, ready: false, seen: false, dirty: true, w: 0, h: 0, dpr: 1, frame() {}, resize() {} };
  views.add(v);
  const fit = () => {
    const r = canvas.getBoundingClientRect(), dpr = Math.min(devicePixelRatio || 1, maxDpr, Math.sqrt(budget / Math.max(1, r.width * r.height)));
    const w = Math.max(1, Math.round(r.width * dpr)), h = Math.max(1, Math.round(r.height * dpr));
    if (w === canvas.width && h === canvas.height && v.w) return;
    canvas.width = w;
    canvas.height = h;
    Object.assign(v, { w: r.width, h: r.height, dpr, pw: w, ph: h });
    if (v.ready) { v.resize(); poke(v); }
  };
  new ResizeObserver(fit).observe(canvas);
  new IntersectionObserver((es) => { v.seen = es.at(-1).isIntersecting; if (v.seen) poke(v); }).observe(canvas);
  const near = new IntersectionObserver(async (es) => {
    if (!es.some((e) => e.isIntersecting)) return;
    near.disconnect();
    fit();
    try {
      v.gpu = await openGpu(canvas);
      if (!v.gpu) { retire(v); return; }
      await start(v);
      v.ready = true;
      v.resize();
      poke(v);
      requestAnimationFrame(() => canvas.parentElement.classList.add('on'));
    } catch (err) {
      console.warn('Bleed canvas:', err);
      retire(v);
    }
  }, { rootMargin: '70% 0px' });
  near.observe(canvas);
  return v;
}

document.addEventListener('visibilitychange', wake);
calm.addEventListener('change', () => views.forEach(poke));
new MutationObserver(() => views.forEach(poke)).observe(root, { attributeFilter: ['data-theme'] });
// ---------------------------------------------------------------------------
// Shader library: the same helpers Bleed's own shaders use
// ---------------------------------------------------------------------------

const LIB = `
const float TAU = 6.2831853;
vec2 rot2(vec2 p, float a) { float c = cos(a); float s = sin(a); return vec2(p.x * c - p.y * s, p.x * s + p.y * c); }
float hash21(vec2 p) { vec3 q = fract(vec3(p.x, p.y, p.x) * 0.1031); q += vec3(dot(q, q.yzx + vec3(33.33))); return fract((q.x + q.y) * q.z); }
vec2 hash22(vec2 p) { vec3 q = fract(vec3(p.x, p.y, p.x) * vec3(0.1031, 0.1030, 0.0973)); q += vec3(dot(q, q.yzx + vec3(33.33))); return fract((q.xx + q.yz) * q.zy); }
float gnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = p - i;
  vec2 s = f * f * f * (f * (f * 6.0 - vec2(15.0)) + vec2(10.0));
  vec2 a = hash22(i) * 2.0 - vec2(1.0);
  vec2 b = hash22(i + vec2(1.0, 0.0)) * 2.0 - vec2(1.0);
  vec2 c = hash22(i + vec2(0.0, 1.0)) * 2.0 - vec2(1.0);
  vec2 d = hash22(i + vec2(1.0, 1.0)) * 2.0 - vec2(1.0);
  return mix(mix(dot(a, f), dot(b, f - vec2(1.0, 0.0)), s.x), mix(dot(c, f - vec2(0.0, 1.0)), dot(d, f - vec2(1.0, 1.0)), s.x), s.y) * 1.4142;
}
float vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = p - i;
  vec2 s = f * f * f * (f * (f * 6.0 - vec2(15.0)) + vec2(10.0));
  return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), s.x), mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), s.x), s.y);
}
float fbm(vec2 q, int n) {
  vec2 p = q;
  float v = 0.0;
  float a = 0.5;
  float norm = 0.0;
  for (int i = 0; i < n; i++) {
    v += a * (gnoise(p) * 0.5 + 0.5);
    norm += a;
    p = vec2(p.x * 1.6 - p.y * 1.2, p.x * 1.2 + p.y * 1.6) + vec2(17.1, 31.7);
    a *= 0.5;
  }
  return v / norm;
}
vec3 toLin(vec3 c) { return pow(max(c, vec3(0.0)), vec3(2.2)); }
vec3 toSrgb(vec3 c) { return pow(max(c, vec3(0.0)), vec3(0.4545454)); }
float dither(vec2 p) { return (fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715)))) - 0.5) / 255.0; }
`;
// ---------------------------------------------------------------------------
// Opening: the word on paper, and the logo as a drop of red glass in front of it
// ---------------------------------------------------------------------------

// The logo in its own units, centered on the eye of the nib. +y is down.
const NIB = `
float nib(vec2 p) {
  vec2 q = vec2(abs(p.x), p.y);
  float side = dot(q - vec2(3.0, -17.0), vec2(0.8696, -0.4938));
  float along = dot(q - vec2(3.0, -17.0), vec2(0.4938, 0.8696));
  float d = length(p) - 11.0;
  if (along < 13.305) {
    d = max(side, -17.0 - p.y);
    if (along < 0.0 && q.x > 3.0) { d = length(q - vec2(3.0, -17.0)); }
  }
  float eye = min(length(p) - 3.0, max(q.x - 1.0, p.y));
  return max(d, -eye);
}`;

const FIELD = { x: -13, y: -19, w: 26, h: 32, cells: 9 };   // where the drop's height is solved
const LIGHT = { x: -18, y: -22, w: 44, h: 48, cells: 7 };   // where its shadow and caustics land
const GLASS = { height: 3.7, base: 0.2, gap: 1.6, ior: 1.46, float: 3.4 };
const RISE = 1;   // how far in from the edge the outline shapes the height

// These run in a worker, so they only use each other and the three constants above.

function nibDistance(x, y) {
  const qx = Math.abs(x), side = (qx - 3) * 0.8696 - (y + 17) * 0.4938, along = (qx - 3) * 0.4938 + (y + 17) * 0.8696;
  let d = Math.hypot(x, y) - 11;
  if (along < 13.305) d = along < 0 && qx > 3 ? Math.hypot(qx - 3, y + 17) : Math.max(side, -17 - y);
  return Math.max(d, -Math.min(Math.hypot(x, y) - 3, Math.max(qx - 1, y)));
}

/**
 * Inflates the logo like a membrane under pressure, so the glass has no creases.
 * `out` holds height, slope and inside per cell. `skin` holds the height divided by `rise(distance to the edge)`:
 * that stays smooth across the edge, so the shader can multiply the exact outline back in and the rim has no steps.
 */
function solveField() {
  const { x, y, w, h, cells } = FIELD, W = w * cells, H = h * cells, N = W * H, sides = [-1, 1, -W, W];
  const u = new Float32Array(N), d = new Float32Array(N), share = new Float32Array(N), rise = (v) => 1 - (1 - Math.min(1, v / RISE)) ** 3;
  for (let k = 0; k < N; k++) d[k] = -nibDistance(x + ((k % W) + 0.5) / cells, y + (Math.floor(k / W) + 0.5) / cells);
  // Past the edge the height carries on below zero, which puts the edge between cells, where it belongs.
  const past = (k, n) => (d[n] > 0 ? u[n] : u[k] * d[n] / d[k]);
  for (let k = 0; k < N; k++) if (d[k] > 0) {
    u[k] = d[k] * (8 - Math.min(d[k], 4)) * 0.5;
    share[k] = 0.25 / (1 - 0.25 * sides.reduce((sum, s) => sum + Math.min(0, d[k + s]) / d[k], 0));
  }
  const over = 1.93, step = 1 / (cells * cells);
  for (let n = 0; n < 120; n++) for (let k = W; k < N - W; k++) if (d[k] > 0) u[k] += over * ((u[k - 1] + u[k + 1] + u[k - W] + u[k + W] + step) * share[k] - u[k]);
  let top = 0;
  for (const v of u) top = Math.max(top, v);
  const out = new Float32Array(N * 4), skin = new Float32Array(N * 4), g = new Float32Array(N);
  for (let k = 0; k < N; k++) if (d[k] > 0) {
    g[k] = u[k] / top / rise(d[k]);
    out.set([u[k] / top, (past(k, k + 1) - past(k, k - 1)) * cells * 0.5 / top, (past(k, k + W) - past(k, k - W)) * cells * 0.5 / top, 1], k * 4);
  }
  // Grow the skin three cells outward so sampling at the rim never reads a hole.
  for (let n = 0; n < 3; n++) {
    const was = g.slice();
    for (let k = W + 1; k < N - W - 1; k++) if (!was[k]) {
      let sum = 0, count = 0;
      for (const s of [...sides, -W - 1, -W + 1, W - 1, W + 1]) if (was[k + s]) { sum += was[k + s]; count++; }
      if (count) g[k] = sum / count;
    }
  }
  for (let k = W; k < N - W; k++) if (g[k]) skin.set([g[k], (g[k + 1] && g[k - 1] ? g[k + 1] - g[k - 1] : 0) * cells * 0.5, (g[k + W] && g[k - W] ? g[k + W] - g[k - W] : 0) * cells * 0.5, 1], k * 4);
  return { W, H, out, skin };
}

function refract([x, y, z], [nx, ny, nz], eta) {
  const c = -(x * nx + y * ny + z * nz), k = 1 - eta * eta * (1 - c * c);
  if (k < 0) return null;
  const s = eta * c - Math.sqrt(k);
  return [eta * x + s * nx, eta * y + s * ny, eta * z + s * nz];
}

/** Sends light through the drop, four rays per cell, and records where it lands: caustics in rgb, shadow in alpha. */
function castLight({ W, H, out }) {
  const L = LIGHT, lw = L.w * L.cells, lh = L.h * L.cells, map = new Float32Array(lw * lh * 4), clear = [0.92, 0.14, 0.17];
  const norm = Math.hypot(0.42, 0.62, 1), sun = [0.42 / norm, 0.62 / norm, -1 / norm], down = [0, 0, 1], weight = (L.cells / FIELD.cells) ** 2 / 4;
  const land = (x, y, c, e) => {
    const gx = (x - L.x) * L.cells - 0.5, gy = (y - L.y) * L.cells - 0.5, i = Math.floor(gx), j = Math.floor(gy);
    if (i < 0 || j < 0 || i >= lw - 1 || j >= lh - 1) return;
    const fx = gx - i, fy = gy - j, k = (j * lw + i) * 4 + c;
    map[k] += e * (1 - fx) * (1 - fy); map[k + 4] += e * fx * (1 - fy); map[k + lw * 4] += e * (1 - fx) * fy; map[k + lw * 4 + 4] += e * fx * fy;
  };
  for (let j = 0; j < H * 2 - 2; j++) for (let i = 0; i < W * 2 - 2; i++) {
    const k = ((j >> 1) * W + (i >> 1)) * 4;
    if (!out[k + 3]) continue;
    const a = i & 1 ? 0.75 : 0.25, b = j & 1 ? 0.75 : 0.25, at = (c) => (out[k + c] * (1 - a) + out[k + 4 + c] * a) * (1 - b) + (out[k + W * 4 + c] * (1 - a) + out[k + W * 4 + 4 + c] * a) * b;
    const s = Math.sqrt(Math.max(at(0), 1e-3)), h = GLASS.height * s, g = GLASS.height / (2 * s), sx = -at(1) * g, sy = -at(2) * g, n = Math.hypot(sx, sy, 1), up = [sx / n, sy / n, 1 / n];
    const px = FIELD.x + ((i >> 1) + 0.5 + a) / FIELD.cells, py = FIELD.y + ((j >> 1) + 0.5 + b) / FIELD.cells, drop = h * 0.5 + GLASS.base + GLASS.float;
    land(px - sun[0] / sun[2] * drop, py - sun[1] / sun[2] * drop, 3, weight);
    for (let c = 0; c < 3; c++) {
      const ior = GLASS.ior + (c - 1) * 0.022, r = refract(sun, up, 1 / ior), run = r && (h + GLASS.base) / -r[2], q = r && refract(r, down, ior);
      if (q) land(px + r[0] * run - q[0] / q[2] * GLASS.float, py + r[1] * run - q[1] / q[2] * GLASS.float, c, weight * clear[c] ** (run * 0.42));
    }
  }
  // Blur the ray grid out of the caustics a little, and the shadow a lot.
  const box = (c, r) => {
    const line = new Float32Array(Math.max(lw, lh));
    for (const [count, len, major, minor] of [[lh, lw, lw * 4, 4], [lw, lh, 4, lw * 4]]) for (let a = 0; a < count; a++) {
      let sum = 0;
      for (let b = 0; b < len; b++) line[b] = map[a * major + b * minor + c];
      for (let b = 0; b < r; b++) sum += line[b];
      for (let b = 0; b < len; b++) { sum += (line[b + r] ?? 0) * (b + r < len) - (b > r ? line[b - r - 1] : 0); map[a * major + b * minor + c] = sum / (r * 2 + 1); }
    }
  };
  for (const [c, r] of [[0, 1], [1, 1], [2, 1], [0, 1], [1, 1], [2, 1], [3, 5], [3, 5]]) box(c, r);
  return { w: lw, h: lh, map };
}

function toHalf(array) {
  const f = new Float32Array(1), i = new Uint32Array(f.buffer);
  return Uint16Array.from(array, (x) => {
    f[0] = x;
    const b = i[0], s = (b >> 16) & 0x8000, e = ((b >> 23) & 255) - 112;
    return e <= 0 ? s : e > 30 ? s | 0x7bff : s | (e << 10) | ((b >> 13) & 0x3ff);
  });
}

function bakeGlass() {
  const field = solveField(), light = castLight(field);
  return { field: [field.W, field.H, toHalf(field.skin)], light: [light.w, light.h, toHalf(light.map)] };
}

/** Distance from every pixel to the nearest ink, in CSS px (Felzenszwalb and Huttenlocher). */
function inkDistance(pixels, w, h, scale) {
  const INF = 1e9, g = new Float32Array(w * h), n = Math.max(w, h), f = new Float64Array(n), v = new Uint32Array(n), z = new Float64Array(n + 1);
  for (let i = 0; i < g.length; i++) { const a = pixels[i * 4] / 255; g[i] = a > 0.99 ? 0 : a > 0.01 ? (1 - a) ** 2 : INF; }
  const pass = (start, stride, len) => {
    for (let q = 0; q < len; q++) f[q] = g[start + q * stride];
    let k = 0;
    v[0] = 0; z[0] = -INF; z[1] = INF;
    for (let q = 1; q < len; q++) {
      let s;
      do { const r = v[k]; s = (f[q] - f[r] + q * q - r * r) / (2 * (q - r)); } while (s <= z[k] && --k > -1);
      v[++k] = q; z[k] = s; z[k + 1] = INF;
    }
    for (let q = 0, i = 0; q < len; q++) { while (z[i + 1] < q) i++; g[start + q * stride] = f[v[i]] + (q - v[i]) ** 2; }
  };
  for (let x = 0; x < w; x++) pass(x, w, h);
  for (let y = 0; y < h; y++) pass(y * w, 1, w);
  const out = new Float32Array(w * h * 4);
  for (let i = 0; i < g.length; i++) out[i * 4] = Math.min(200, Math.sqrt(g[i]) * scale);
  return [w, h, toHalf(out)];
}

/** Runs one of the functions above without holding up the page. */
const offThread = (() => {
  const jobs = { bakeGlass, inkDistance }, waiting = new Map();
  let worker, blocked = false, n = 0;
  const inline = ({ done, name, args }) => done(jobs[name](...args));
  function start() {
    const code = [`const FIELD = ${JSON.stringify(FIELD)}, LIGHT = ${JSON.stringify(LIGHT)}, GLASS = ${JSON.stringify(GLASS)}, RISE = ${RISE};`, nibDistance, solveField, refract, castLight, toHalf, bakeGlass, inkDistance, 'onmessage = ({ data: [id, name, args] }) => postMessage([id, self[name](...args)]);'];
    worker = new Worker(URL.createObjectURL(new Blob([code.join('\n')], { type: 'text/javascript' })));
    worker.onmessage = ({ data: [id, out] }) => { waiting.get(id).done(out); waiting.delete(id); };
    worker.onerror = () => { blocked = true; waiting.forEach(inline); waiting.clear(); };
  }
  return (name, ...args) => new Promise((done) => {
    try { if (!worker && !blocked) start(); } catch { blocked = true; }
    if (blocked) return inline({ done, name, args });
    waiting.set(++n, { done, name, args });
    worker.postMessage([n, name, args]);
  });
})();

const PAPER = LIB + `
vec4 frag(vec2 xy) {
  vec2 uv = xy / u.res;
  float glyph = tex0(uv).x;
  float away = tex1(uv).x * u.dpr;
  float wet = 0.0;
  if (glyph < 0.999 && away < u.dpr * 52.0) {
    for (int i = 0; i < 16; i++) {
      vec4 s = u.wet[i];
      vec2 q = (xy - s.xy) / max(s.z, 1.0);
      wet = max(wet, s.w * exp(-dot(q, q) * 1.7));
    }
  }
  vec3 paper = toLin(u.bg);
  vec3 col = mix(paper, toLin(u.ink), glyph);
  if (wet > 0.01) {
    vec2 p = xy / u.dpr;
    vec2 bend = vec2(fbm(p * 0.045, 2), fbm(p * 0.045 + vec2(9.0, 3.0), 2)) - vec2(0.5);
    float vein = 1.0 - abs(gnoise(p * 0.085 + bend * 2.6)) * 1.5;
    float hair = 1.0 - abs(gnoise(p * 0.23 + bend * 5.0)) * 1.35;
    float reach = wet * u.dpr * (5.0 + 34.0 * pow(clamp(vein, 0.0, 1.0), 4.0) + 13.0 * pow(clamp(hair, 0.0, 1.0), 3.0));
    float run = away / max(reach, 0.001);
    float front = (1.0 - smoothstep(0.8, 1.0, run)) * step(0.0001, reach);
    float body = front * mix(0.98, 0.6, clamp(run, 0.0, 1.0)) * smoothstep(0.0, 0.25, wet);
    col = mix(col, toLin(u.red), body * (1.0 - glyph));
  }
  vec2 q = rot2(xy - u.at, -u.turn) / u.size;
  vec2 m = (q - vec2(${LIGHT.x}.0, ${LIGHT.y}.0)) / vec2(${LIGHT.w}.0, ${LIGHT.h}.0);
  if (m.x > 0.0 && m.y > 0.0 && m.x < 1.0 && m.y < 1.0) {
    vec4 l = tex2(m);
    float shade = clamp(l.w, 0.0, 1.0);
    vec3 lit = vec3(1.0 - shade) + l.xyz * u.caustic;
    col = mix(col, (col + vec3(u.lift)) * lit - vec3(u.lift * (1.0 - shade)), u.glass * u.light);
  }
  return vec4(toSrgb(col) + vec3(dither(xy)), 1.0);
}`;

const DROP = LIB + NIB + `
float box(vec2 p, vec2 c, vec2 h, float a, float soft) { vec2 q = abs(rot2(p - c, a)) - h; return 1.0 - smoothstep(-soft, soft, max(q.x, q.y)); }
vec3 studio(vec3 r) {
  vec2 p = r.xy / max(1.0 + r.z, 0.05) + u.lean * 0.12;
  float far = length(p);
  float window = box(p, vec2(-0.36, -0.40), vec2(0.17, 0.115), 0.5, 0.012);
  window *= 1.0 - box(p, vec2(-0.36, -0.40), vec2(0.0045, 0.2), 0.5, 0.004);
  float strip = box(p, vec2(0.66, 0.10), vec2(0.022, 0.42), -0.16, 0.02);
  float low = box(p, vec2(0.10, 0.74), vec2(0.30, 0.035), 0.14, 0.05);
  float sky = smoothstep(0.35, 1.05, far) * (0.55 - 0.45 * clamp(p.y, -1.0, 1.0));
  return vec3(window * 25.0 + strip * 8.0 + low * 1.6) + vec3(1.0, 0.98, 0.96) * sky * u.sky;
}
// Slope and height of the glass at a point: the smooth skin times the exact outline.
vec3 skin(vec2 q) {
  float k = 1.0 - clamp(-nib(q) / ${RISE}.0, 0.0, 1.0);
  float rise = 1.0 - k * k * k;
  vec2 way = vec2(nib(q - vec2(0.02, 0.0)) - nib(q + vec2(0.02, 0.0)), nib(q - vec2(0.0, 0.02)) - nib(q + vec2(0.0, 0.02))) * 25.0;
  // A cubic blend of the cells, in four reads.
  vec2 c = (q - vec2(${FIELD.x}.0, ${FIELD.y}.0)) * ${FIELD.cells}.0 - vec2(0.5);
  vec2 i = floor(c);
  vec2 t = c - i;
  vec2 w3 = t * t * t / 6.0;
  vec2 w0 = vec2(1.0 / 6.0) - t * 0.5 + t * t * 0.5 - w3;
  vec2 far = vec2(1.0 / 6.0) + t * 0.5 + t * t * 0.5 - t * t * t / 3.0;
  vec2 near = vec2(1.0) - far;
  vec2 size = vec2(${FIELD.w * FIELD.cells}.0, ${FIELD.h * FIELD.cells}.0);
  vec2 a = (i + vec2(0.5) - w0 / near) / size;
  vec2 b = (i + vec2(1.5) + w3 / far) / size;
  vec4 f = (tex1(a) * near.x + tex1(vec2(b.x, a.y)) * far.x) * near.y + (tex1(vec2(a.x, b.y)) * near.x + tex1(b) * far.x) * far.y;
  float s = sqrt(max(f.x * rise, 0.0012));
  return vec3((f.yz * rise + way * f.x * 3.0 * k * k / ${RISE}.0) / (2.0 * s), s);
}
vec4 frag(vec2 xy) {
  vec2 q = rot2(xy - u.at, -u.turn) / u.size;
  float d = nib(q);
  float cover = clamp(0.5 - d * u.size, 0.0, 1.0);
  vec4 under = tex0(xy / u.res);
  if (cover <= 0.0) { return under; }
  float high = u.high * u.glass;
  vec3 eye = normalize(vec3(u.lean * 0.10, -1.0));
  vec3 sum = vec3(0.0);
  vec3 wsum = vec3(0.0);
  vec3 shine = vec3(0.0);
  vec3 n = vec3(0.0);
  float s = 0.0;
  // Four points inside the pixel, three wavelengths through each.
  for (int j = 0; j < 4; j++) {
    vec2 spot = vec2(float(j % 2) - 0.5, float(j / 2) - 0.5) * 0.5 + vec2(float(j / 2) - 0.5, 0.5 - float(j % 2)) * 0.25;
    vec3 f = skin(q + spot / u.size);
    float h = high * f.z;
    vec3 m = normalize(vec3(-rot2(f.xy * high, u.turn), 1.0));
    float fres = 0.035 + 0.965 * pow(1.0 - clamp(m.z, 0.0, 1.0), 4.6);
    n += m;
    s += f.z * 0.25;
    for (int i = 0; i < 3; i++) {
      float l = (float(i * 4 + j) + 0.5) / 6.0 - 1.0;
      float ior = u.ior + l * u.spread;
      vec3 a = refract(eye, m, 1.0 / ior);
      float run = (h + u.base) / max(-a.z, 0.12);
      vec3 b = refract(a, vec3(0.0, 0.0, 1.0), ior);
      vec2 out2 = select(a.xy * 2.2, b.xy / max(-b.z, 0.22), b.z < -0.0001);
      vec2 hit = (a.xy * run + out2 * u.gap) * u.size;
      vec3 w = max(vec3(1.0) - abs(vec3(l + 0.62, l, l - 0.62)) * vec3(1.5, 1.9, 1.5), vec3(0.0));
      vec3 c = toLin(tex0(clamp((xy + hit) / u.res, vec2(0.001), vec2(0.999))).xyz);
      sum += c * w * pow(vec3(0.95, 0.20, 0.23), vec3(run * u.dye)) * (1.0 - fres);
      wsum += w;
    }
    vec3 r = reflect(vec3(0.0, 0.0, -1.0), m);
    vec3 inner = studio(normalize(vec3(-r.xy * 0.82, abs(r.z) + 0.25))) * vec3(0.9, 0.10, 0.12) * 0.05;
    shine += (inner + studio(r) * fres) * 0.25;
  }
  n = normalize(n);
  vec3 through = sum / wsum;
  float wrap = clamp(dot(n.xy, vec2(0.55, 0.62)) * 0.5 + 0.5, 0.0, 1.0);
  float thin = 1.0 - s;
  vec3 gel = vec3(0.60, 0.012, 0.022) * (0.20 + 0.95 * wrap * wrap) * (0.55 + 0.75 * s) + vec3(0.72, 0.06, 0.045) * pow(wrap, 5.0) * (0.35 + thin);
  vec3 col = through * u.clear + gel * u.gel + shine;
  col = mix(toLin(u.red), col, smoothstep(0.0, 0.55, u.glass));
  col = col / (vec3(1.0) + max(col - vec3(0.75), vec3(0.0)) * 0.55);
  return vec4(mix(under.xyz, toSrgb(col), cover) + vec3(dither(xy)), 1.0);
}`;

function hero() {
  const stage = $('.bl-stage'), canvas = $('canvas', stage), word = $('.bl-word', stage), grip = $('.bl-grip', stage);
  let gpu, paper, drop, field, light, type, away, art, glass = 0, box = null, sized = 0;
  const at = { x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0, turn: 0 }, lean = { x: 0, y: 0, tx: 0, ty: 0 };
  const wet = Array.from({ length: 16 }, () => ({ x: 0, y: 0, w: 0, age: 99 }));
  let slot = 0, held = null, rest = 3, stroll = 0;

  const home = () => ({ x: grip.offsetLeft + grip.offsetWidth / 2, y: grip.offsetTop + grip.offsetHeight * (18 / 30) });
  const unit = () => grip.offsetHeight / 30;

  function drawWord(v, scale) {
    const c = new OffscreenCanvas(Math.max(1, Math.round(v.w * scale)), Math.max(1, Math.round(v.h * scale))), x = c.getContext('2d', { willReadFrequently: scale < 1 });
    const s = getComputedStyle(word), top = stage.getBoundingClientRect(), range = document.createRange(), size = parseFloat(s.fontSize);
    x.fillRect(0, 0, c.width, c.height);
    x.scale(scale, scale);
    x.font = `${s.fontWeight} ${size}px "Inter Variable"`;
    x.fillStyle = '#fff';
    const m = x.measureText('B');
    for (const { firstChild: node } of word.children) for (let i = 0; i < node.length; i++) {
      range.setStart(node, i);
      range.setEnd(node, i + 1);
      const r = range.getBoundingClientRect(), up = m.fontBoundingBoxAscent, line = up + m.fontBoundingBoxDescent;
      x.fillText(node.data[i], r.left - top.left, r.top - top.top + (r.height - line) / 2 + up);
    }
    return c;
  }

  const v = view(canvas, {
    live: true,
    async start(v) {
      gpu = v.gpu;
      await document.fonts.load('640 100px "Inter Variable"', 'Bleed').catch(() => {});
      const baked = offThread('bakeGlass');
      [paper, drop] = await Promise.all([
        gpu.program({ frag: PAPER, tex: 3, target: 'rgba8', u: { res: 2, at: 2, bg: 3, dpr: 1, ink: 3, size: 1, red: 3, turn: 1, caustic: 1, lift: 1, glass: 1, light: 1, wet: 64 } }),
        gpu.program({ frag: DROP, tex: 2, u: { res: 2, at: 2, lean: 2, size: 1, turn: 1, red: 3, glass: 1, high: 1, base: 1, gap: 1, ior: 1, spread: 1, dye: 1, clear: 1, gel: 1, sky: 1 } }),
      ]);
      const { field: f, light: l } = await baked;
      field = gpu.data(f[0], f[1], 'rgba16f', f[2]);
      light = gpu.data(l[0], l[1], 'rgba16f', l[2]);
      await measure();
    },
  });

  /** How far the ink has to spread. It lands a moment after a resize; until then the old one stretches to fit. */
  async function measure() {
    const mine = ++sized, k = Math.min(1, 900 / v.w), c = drawWord(v, k), d = await offThread('inkDistance', c.getContext('2d').getImageData(0, 0, c.width, c.height).data, c.width, c.height, 1 / k);
    if (mine !== sized) return;
    gpu.free(away);
    away = gpu.data(d[0], d[1], 'rgba16f', d[2]);
    poke(v);
  }

  v.resize = () => {
    gpu.free(type);
    gpu.free(art);
    type = gpu.image(drawWord(v, v.dpr), 'r8');
    art = gpu.texture(v.pw, v.ph);
    if (box) measure();
    const h = home();
    at.x = at.tx = box ? at.tx / box.w * v.w : h.x;
    at.y = at.ty = box ? at.ty / box.h * v.h : h.y;
    box = { w: v.w, h: v.h };
  };

  v.frame = (t, dt) => {
    const k = unit(), dark = isDark(), still = calm.matches;
    glass = still ? 1 : Math.min(1, glass + dt * 1.15);
    const g = 1 - (1 - glass) ** 3;
    // Left alone, the drop wanders across the word and back. Let go of it and it stays put for a while first.
    rest = held ? 0 : rest + dt;
    if (!still && rest > 4 && glass === 1) stroll += dt;
    const wander = clamp((rest - 4) / 3) * (at.tx > v.w / 2 ? -1 : 1), gx = at.tx + (1 - Math.cos(stroll * 0.3)) * v.w * 0.17 * wander, gy = at.ty + Math.sin(t * 0.61) * k * 0.4 * (held || still ? 0 : 1);
    at.vx += ((gx - at.x) * 90 - at.vx * 15) * dt;
    at.vy += ((gy - at.y) * 90 - at.vy * 15) * dt;
    if (still) Object.assign(at, { x: at.tx, y: at.ty, vx: 0, vy: 0 });
    else { at.x += at.vx * dt; at.y += at.vy * dt; }
    at.turn = mix(at.turn, clamp(at.vx / (k * 260), -0.3, 0.3) + (still ? 0 : Math.sin(t * 0.37) * 0.018), ease(9, dt));
    lean.x = mix(lean.x, lean.tx, ease(4, dt));
    lean.y = mix(lean.y, lean.ty, ease(4, dt));

    // The drop leaves the paper wet; the ink follows, then dries.
    const cur = wet[slot], far = Math.hypot(at.x - cur.x, at.y - cur.y);
    if (!still && far > k * 4) { slot = (slot + 1) % wet.length; Object.assign(wet[slot], { x: at.x, y: at.y + k * 2, w: 0, age: 0 }); }
    for (const s of wet) {
      s.age += dt;
      const goal = s.age < 1.8 ? 1 : 0;
      s.w = mix(s.w, goal, ease(goal ? 2 : 0.6, dt));
    }

    grip.style.transform = `translate(${at.x - home().x}px, ${at.y - home().y}px) rotate(${at.turn}rad)`;
    const px = { res: [v.pw, v.ph], at: [at.x * v.dpr, at.y * v.dpr], size: k * v.dpr, turn: at.turn, red: RED, glass: g };
    gpu.draw(paper, art, {
      ...px, dpr: v.dpr, bg: hex(dark ? '#0c0c0d' : '#f6f5f2'), ink: hex(dark ? '#f3efe6' : '#121213'),
      caustic: dark ? 1.25 : 0.8, lift: dark ? 0.05 : 0, light: dark ? 1 : 0.86,
      wet: wet.flatMap((s) => [s.x * v.dpr, s.y * v.dpr, k * 11 * v.dpr, s.w]),
    }, [type, away, light], { clear: [0, 0, 0, 1] });
    gpu.draw(drop, null, {
      ...px, lean: [lean.x, lean.y], high: GLASS.height, base: GLASS.base, gap: GLASS.gap, ior: GLASS.ior, spread: 0.045,
      dye: dark ? 0.7 : 0.62, clear: 1, gel: dark ? 0.5 : 0.3, sky: dark ? 0.5 : 1.05,
    }, [art, field], { clear: [0, 0, 0, 1] });
  };

  const where = (e) => { const r = stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const go = (x, y) => { const k = unit(); at.tx = clamp(x, k * 4, stage.clientWidth - k * 4); at.ty = clamp(y, k * 6, stage.clientHeight - k * 6); poke(v); };
  grip.addEventListener('pointerdown', (e) => {
    const [x, y] = where(e);
    held = { dx: at.x - x, dy: at.y - y };
    go(at.x, at.y);
    grip.setPointerCapture(e.pointerId);
    root.classList.add('grabbing');
  });
  grip.addEventListener('pointermove', (e) => { if (held) { const [x, y] = where(e); go(x + held.dx, y + held.dy); } });
  const release = () => { held = null; root.classList.remove('grabbing'); };
  grip.addEventListener('pointerup', release);
  grip.addEventListener('pointercancel', release);
  grip.addEventListener('keydown', (e) => {
    const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
    if (d) { e.preventDefault(); rest = 0; go((rest > 4 ? at.x : at.tx) + d[0] * 40, at.ty + d[1] * 40); }
  });
  addEventListener('pointermove', (e) => { lean.tx = (e.clientX / innerWidth) * 2 - 1; lean.ty = clamp((e.clientY / innerHeight) * 2 - 1, -1, 1); }, { passive: true });
}
// ---------------------------------------------------------------------------
// Shaders: Bleed's own fills, running here. The code panel shows and compiles the real thing.
// ---------------------------------------------------------------------------

const DEG = '0.01745329';
// [name, params, body, options]. Colors fill the first slots, then numbers, as in Bleed.
// A number is [label, value, min, max]; the first three with a label get a slider.
const SHADERS = {
  'Chromatic Glass': { art: true, nums: [['Flutes', 26, 4, 60], ['Dispersion', 0.07, 0, 0.3], ['Frost', 0.02, 0, 0.5], ['', 0.5]], code: `
vec4 shade(vec2 uv, float t, vec2 res) {
  float flutes = max(u_params[0].x, 1.0);
  float disp = u_params[1].x;
  float x = uv.x - u_params[3].x;
  float edge = 0.24 - abs(x);
  if (edge < 0.0) {
    float shadow = exp(edge * 26.0) * 0.42 * step(0.0, x) + exp(edge * 90.0) * 0.25;
    return vec4(art(uv) * (1.0 - shadow), 1.0);
  }
  float rib = fract(x * flutes) * 2.0 - 1.0;
  float lens = sin(rib * 1.5708);
  float bevel = 1.0 - smoothstep(0.0, 0.007, edge);
  float shift = lens / max(flutes * 0.35, 1.0) * 0.65 - bevel * sign(x) * 0.03;
  vec2 frost = (bd_hash22(floor(uv * res)) - vec2(0.5)) * u_params[2].x * 0.08;
  vec3 sum = vec3(0.0);
  vec3 weight = vec3(0.0);
  float jitter = bd_hash21(floor(uv * res) + vec2(7.0, 3.0));
  for (int i = 0; i < 14; i++) {
    float l = (float(i) + jitter) / 7.0 - 1.0;
    vec3 w = max(vec3(1.0) - abs(vec3(l + 0.6, l, l - 0.6)) * 1.5, vec3(0.0));
    sum += art(uv + vec2(shift + disp * lens * l * 0.6, 0.0) + frost) * w;
    weight += w;
  }
  float ridge = pow(clamp(1.0 - abs(rib + 0.35), 0.0, 1.0), 10.0) * 0.3;
  float groove = smoothstep(0.8, 1.0, abs(rib)) * 0.3;
  return vec4(sum / weight * (1.0 - groove) + vec3(ridge + bevel * 0.35), 1.0);
}` },
  'Liquid Metal': { colors: ['#c8ced8', '#ffffff', '#14161c'], nums: [['', 0.45], ['Scale', 2.2, 0.5, 6], ['Contrast', 1.35, 0.4, 3], ['Dispersion', 0.012, 0, 0.2]], code: `
float metal(vec2 q, float t) {
  float a = bd_gnoise(q * 0.85 + vec2(t * 0.35, -t * 0.25));
  float b = bd_gnoise(q * 0.95 + vec2(4.2 - t * 0.28, 1.7 + t * 0.31));
  vec2 p = q + vec2(a, b) * 0.95;
  return sin(p.x * 2.4 + cos(p.y * 2.1 - t * 0.6) * 1.4) * 0.55 + bd_gnoise(p * 1.7 - vec2(t * 0.2, t * 0.15)) * 0.65;
}
vec4 shade(vec2 uv, float t, vec2 res) {
  float tt = t * u_params[3].x;
  vec2 ap = (uv - vec2(0.5)) * res / min(res.x, res.y);
  vec2 p = ap * u_params[4].x;
  float h = metal(p, tt);
  float hx = metal(p + vec2(0.015, 0.0), tt);
  float hy = metal(p + vec2(0.0, 0.015), tt);
  vec3 n = normalize(vec3((h - hx) * 30.0, (h - hy) * 30.0, 1.0));
  vec3 v = normalize(vec3(-ap * 0.4, 1.0));
  vec3 r = reflect(-v, n);
  float env = atan2(r.y, r.x) * 0.65 + r.z * 2.4 + h * 1.15;
  vec3 s = vec3(0.5) + 0.5 * sin((vec3(env) + vec3(6.0, 0.0, -6.0) * u_params[6].x) * 2.6 + vec3(0.7 * cos(r.y * 5.0)));
  vec3 refl = pow(s, vec3(u_params[5].x));
  float fres = pow(1.0 - clamp(dot(n, v), 0.0, 1.0), 2.5);
  vec3 lo = mix(u_params[2].rgb, u_params[0].rgb, smoothstep(vec3(0.0), vec3(0.55), refl));
  return vec4(mix(lo, u_params[1].rgb, smoothstep(vec3(0.45), vec3(0.95), refl + vec3(fres * 0.25))), 1.0);
}` },
  'Grain Gradient': { colors: ['#f6e4c8', '#e12631', '#231438'], nums: [['Angle', 135, 0, 360], ['Grain', 0.22, 0, 0.6], ['Softness', 0.65, 0.05, 1.5], ['', 0.25]], code: `
vec4 shade(vec2 uv, float t, vec2 res) {
  float tt = t * u_params[6].x;
  float soft = u_params[5].x;
  vec2 ap = (uv - vec2(0.5)) * res / min(res.x, res.y);
  vec2 p = bd_rot2(ap, u_params[3].x * ${DEG});
  float warp = bd_gnoise(ap * 1.8 + vec2(tt * 0.2, -tt * 0.16)) * 0.22;
  float g = (bd_hash21(floor(uv * res)) - 0.5) * u_params[4].x;
  float s = clamp(0.5 + (p.x + warp) / (0.65 + soft * 0.75) + g * (0.45 + 0.35 * soft), 0.0, 1.0);
  vec4 c = mix(mix(u_params[0], u_params[1], smoothstep(0.0, 0.52, s)), u_params[2], smoothstep(0.48, 1.0, s));
  return vec4(c.rgb + vec3(g * 0.14), 1.0);
}` },
  Aurora: { colors: ['#040807', '#d2ff7a', '#12805f'], nums: [['', 0.5], ['Scale', 1.6, 0.3, 4], ['Intensity', 1.5, 0, 2.5], ['Tilt', -12, -45, 45]], code: `
vec4 shade(vec2 uv, float t, vec2 res) {
  float tt = t * u_params[3].x;
  vec2 p = bd_rot2((uv - vec2(0.5)) * res / min(res.x, res.y), u_params[6].x * ${DEG});
  vec3 glow = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    float f = float(i);
    float x = p.x * u_params[4].x * (1.1 + f * 0.28) + f * 3.7;
    float wave = 0.14 * sin(x * 1.3 + tt * (0.55 + f * 0.17)) + 0.10 * bd_gnoise(vec2(x * 0.9, tt * 0.25 + f * 2.1));
    float y = p.y + 0.06 * (f - 1.5) - wave;
    float band = (1.0 - smoothstep(-0.02, 0.09, y)) * exp(-max(-y, 0.0) * (3.6 + f * 0.7));
    float curtain = 0.55 + 0.45 * bd_fbm(vec2(x * 2.6 + tt * 0.18, y * 0.9 + f), 3);
    vec3 c = mix(u_params[1].rgb, u_params[2].rgb, clamp(f / 3.0 + clamp(-y * 1.4, 0.0, 0.65), 0.0, 1.0));
    glow += c * band * curtain * (0.48 - f * 0.06);
  }
  vec3 sky = u_params[0].rgb * (0.85 + 0.3 * (1.0 - uv.y));
  return vec4(vec3(1.0) - (vec3(1.0) - sky) * exp(-glow * u_params[5].x * 1.65), 1.0);
}` },
  'Mesh Gradient': { colors: ['#e12631', '#ff7a3d', '#2a1245', '#0f0f17'], nums: [['', 0.6], ['Distortion', 0.8, 0, 2], ['Swirl', 0.5, 0, 2], ['Grain', 0.06, 0, 0.4]], code: `
vec4 shade(vec2 uv, float t, vec2 res) {
  float tt = t * u_params[4].x;
  vec2 ap = (uv - vec2(0.5)) * res / min(res.x, res.y);
  vec2 p = bd_rot2(ap, u_params[6].x * 2.2 * exp(-length(ap) * 1.6) * (0.65 + 0.35 * sin(tt * 0.5)));
  p += vec2(bd_gnoise(p * 1.6 + vec2(tt * 0.27, -tt * 0.19)), bd_gnoise(p * 1.6 + vec2(5.2 - tt * 0.21, 1.3 + tt * 0.29))) * u_params[5].x * 0.42;
  vec2 a = p - vec2(-0.34, -0.28) - 0.18 * vec2(cos(tt * 0.71), sin(tt * 0.53));
  vec2 b = p - vec2(0.36, -0.24) - 0.18 * vec2(sin(tt * 0.63), cos(tt * 0.47));
  vec2 c = p - vec2(0.28, 0.34) - 0.18 * vec2(cos(tt * 0.57 + 1.4), sin(tt * 0.69));
  vec2 d = p - vec2(-0.32, 0.30) - 0.18 * vec2(sin(tt * 0.49 + 2.1), cos(tt * 0.61));
  vec4 w = vec4(1.0) / (vec4(dot(a, a), dot(b, b), dot(c, c), dot(d, d)) * 6.5 + vec4(0.08));
  vec4 col = (u_params[0] * w.x + u_params[1] * w.y + u_params[2] * w.z + u_params[3] * w.w) / (w.x + w.y + w.z + w.w);
  float g = (bd_hash21(floor(uv * res)) - 0.5) * u_params[7].x * 0.35;
  return vec4(col.rgb + vec3(g), 1.0);
}` },
  Ripple: { art: true, nums: [['Frequency', 18, 2, 48], ['Amplitude', 0.8, 0, 1.5], ['Decay', 1.6, 0, 5]], code: `
vec4 shade(vec2 uv, float t, vec2 res) {
  vec2 aspect = res / min(res.x, res.y);
  vec2 slope = vec2(0.0);
  for (int i = 0; i < 8; i++) {
    vec4 drop = drops(i);
    vec2 r = (uv - drop.xy) * aspect;
    float d = max(length(r), 0.001);
    float front = d - drop.z * 0.42;
    float env = exp(-front * front * 55.0) * exp(-d * u_params[2].x * 0.8) * drop.w;
    slope += r / d * cos(front * u_params[0].x * 6.2831853 * 0.55) * env;
  }
  slope *= u_params[1].x;
  vec3 c = vec3(art(uv - slope * 0.050).r, art(uv - slope * 0.044).g, art(uv - slope * 0.038).b);
  vec3 n = normalize(vec3(-slope * 0.9, 1.0));
  float glint = pow(max(dot(n, normalize(vec3(-0.45, -0.6, 0.75))), 0.0), 42.0);
  return vec4(c * (1.0 + dot(n.xy, vec2(-0.35, -0.45))) + vec3(glint * 0.55), 1.0);
}` },
  Halftone: { colors: ['#141418', '#f4efe6'], nums: [['Scale', 18, 4, 64], ['Angle', 45, 0, 180], ['Contrast', 1.1, 0.2, 3], ['', 0.08]], code: `
vec4 shade(vec2 uv, float t, vec2 res) {
  float size = u_params[2].x * res.y / 640.0;
  float angle = u_params[3].x * ${DEG};
  vec2 p = bd_rot2(uv * res - res * 0.5, angle);
  vec2 cell = (floor(p / size) + vec2(0.5)) * size;
  vec2 c = (bd_rot2(cell, -angle) + res * 0.5) / res;
  float tone = 0.5 + (c.x - 0.5) * 0.85 + (c.y - 0.5) * 0.55 + 0.30 * bd_gnoise(c * vec2(3.0, 2.0) + vec2(t * 0.12, 0.0)) + near(c) * 0.55;
  tone = clamp((tone - 0.5) * u_params[4].x + 0.5, 0.0, 1.0);
  float r = 0.5 * size * sqrt(tone * 1.18);
  float soft = 0.75 + u_params[5].x * size * 0.22;
  return mix(u_params[1], u_params[0], 1.0 - smoothstep(r - soft * 0.5, r + soft * 0.5, length(p - cell)));
}` },
  'God Rays': { colors: ['#0a0807', '#ffd18f'], nums: [['', -28], ['Density', 0.85, 0.1, 3], ['', 0.35], ['Intensity', 1.35, 0, 2], ['Falloff', 1.4, 0.2, 4]], code: `
vec4 shade(vec2 uv, float t, vec2 res) {
  float tt = t * u_params[4].x;
  float dens = u_params[3].x;
  float fall = u_params[6].x;
  vec2 p = bd_rot2((uv - vec2(0.5)) * res / min(res.x, res.y), u_params[2].x * ${DEG}) + vec2(0.0, 0.65);
  float a = atan2(p.x, max(p.y + 0.35, 0.05));
  float r1 = bd_noise(vec2(a * 9.0 * dens + tt * 0.22, 1.1));
  float r2 = bd_noise(vec2(a * 19.0 * dens - tt * 0.17, 4.7));
  float r3 = 0.5 + 0.5 * sin(a * 14.0 * dens + r1 * 3.0 + tt * 0.35);
  float beam = pow(clamp(r1 * 0.5 + r2 * 0.3 + r3 * 0.2, 0.0, 1.0), 1.65);
  float amt = (beam * exp(-max(p.y, 0.0) * fall) * smoothstep(-0.15, 0.15, p.y) + exp(-length(p) * fall * 0.9) * 0.35) * u_params[5].x;
  return vec4(vec3(1.0) - (vec3(1.0) - u_params[0].rgb) * exp(-u_params[1].rgb * amt * 1.6), 1.0);
}` },
  'Warp Stripes': { colors: ['#111114', '#e12631', '#f5f0e8'], nums: [['Count', 8, 2, 32], ['Warp', 0.45, 0, 1.5], ['', 0.6], ['Angle', 30, 0, 180]], code: `
vec4 shade(vec2 uv, float t, vec2 res) {
  float tt = t * u_params[5].x;
  vec2 ap = (uv - vec2(0.5)) * res / min(res.x, res.y);
  vec2 p = bd_rot2(ap, u_params[6].x * ${DEG});
  float w = bd_gnoise(ap * 2.1 + vec2(tt * 0.25, -tt * 0.18)) + 0.45 * sin(p.y * 5.0 + tt * 0.9);
  float s = fract((p.x + 0.5 + w * u_params[4].x * 0.32) * u_params[3].x) * 3.0;
  float aa = clamp(u_params[3].x * 5.0 / min(res.x, res.y), 0.01, 0.45);
  vec4 c = mix(u_params[2], u_params[0], smoothstep(-aa, aa, s));
  c = mix(c, u_params[1], smoothstep(1.0 - aa, 1.0 + aa, s));
  c = mix(c, u_params[2], smoothstep(2.0 - aa, 2.0 + aa, s));
  return mix(c, u_params[0], smoothstep(3.0 - aa, 3.0 + aa, s));
}` },
  'Neuro Noise': { colors: ['#07060d', '#e12631', '#ffb36b'], nums: [['Scale', 2.4, 0.5, 6], ['Speed', 0.45, 0, 2.5], ['Brightness', 1.15, 0.2, 2.5]], code: `
vec4 shade(vec2 uv, float t, vec2 res) {
  float tt = t * u_params[4].x;
  vec2 p = (uv - vec2(0.5)) * res / min(res.x, res.y) * u_params[3].x * 2.2;
  float sum = 0.0;
  float amp = 0.65;
  for (int i = 0; i < 9; i++) {
    float f = float(i);
    p = bd_rot2(p, 0.55 + f * 0.07);
    p += vec2(sin(p.y * 1.35 + tt * 0.7 + f), cos(p.x * 1.35 - tt * 0.6 - f)) * 0.42;
    sum += amp * pow(clamp(1.0 - abs(sin(p.x + cos(p.y + tt * 0.35))), 0.0, 1.0), 3.2);
    p *= 1.18;
    amp *= 0.76;
  }
  float e = clamp(sum * 0.52 * u_params[5].x, 0.0, 1.6);
  vec3 c = mix(u_params[0].rgb, u_params[1].rgb, smoothstep(0.05, 0.75, e));
  return vec4(mix(c, u_params[2].rgb, smoothstep(0.55, 1.35, e)), 1.0);
}` },
  Voronoi: { colors: ['#4c0a12', '#f2b25c', '#0c0b0b'], nums: [['Scale', 6, 2, 20], ['', 0.5], ['Edge Width', 0.05, 0.01, 0.35], ['Jitter', 0.85, 0, 1]], code: `
vec2 site(vec2 cell, float t) { return vec2(0.5) + u_params[6].x * 0.45 * sin(vec2(t) + 6.2831853 * bd_hash22(cell)); }
vec4 shade(vec2 uv, float t, vec2 res) {
  float tt = t * u_params[4].x;
  vec2 x = (uv - vec2(0.5)) * res / min(res.x, res.y) * u_params[3].x;
  vec2 n = floor(x);
  vec2 f = x - n;
  vec2 mg = vec2(0.0);
  vec2 mr = vec2(0.0);
  float md = 8.0;
  for (int k = 0; k < 9; k++) {
    vec2 g = vec2(float(k % 3) - 1.0, float(k / 3) - 1.0);
    vec2 r = g + site(n + g, tt) - f;
    if (dot(r, r) < md) { md = dot(r, r); mr = r; mg = g; }
  }
  float ed = 8.0;
  for (int k = 0; k < 9; k++) {
    vec2 g = vec2(float(k % 3) - 1.0, float(k / 3) - 1.0);
    vec2 r = g + site(n + g, tt) - f;
    if (dot(mr - r, mr - r) > 0.00001) { ed = min(ed, dot(0.5 * (mr + r), normalize(r - mr))); }
  }
  vec4 c = mix(u_params[0], u_params[1], clamp(bd_hash21(n + mg) * 0.8 + (1.0 - sqrt(md)) * 0.25, 0.0, 1.0));
  float aa = 1.5 * u_params[3].x / min(res.x, res.y);
  return mix(c, u_params[2], 1.0 - smoothstep(max(u_params[5].x - aa, 0.0), u_params[5].x + aa, ed));
}` },
  'Paper Texture': { colors: ['#f3ede2', '#c9bda8'], nums: [['Scale', 1, 0.2, 4], ['Roughness', 0.55, 0, 1], ['Contrast', 0.65, 0.1, 2], ['', 0.22]], code: `
vec4 shade(vec2 uv, float t, vec2 res) {
  float rough = u_params[3].x;
  float con = u_params[4].x;
  vec2 p = uv * res * 0.02 * u_params[2].x;
  vec2 rake = lean() * 0.16;
  float tooth = bd_fbm(p * 0.45, 4);
  float bump = (tooth - bd_fbm(p * 0.45 + rake, 3)) * 1.8 * rough;
  float f1 = bd_noise(bd_rot2(p, 0.42) * vec2(3.8, 0.35));
  float f2 = bd_noise(bd_rot2(p, -0.85) * vec2(4.2, 0.32) + vec2(11.3, 7.1));
  float f3 = bd_noise(bd_rot2(p, 1.25) * vec2(6.5, 0.55) + vec2(23.7, 3.9));
  float strand = smoothstep(0.68, 0.96, max(f1, f2)) * 0.55 + smoothstep(0.76, 0.98, f3) * 0.35;
  float fine = (bd_noise(p * 9.0) - 0.5) * 0.14 * rough;
  float m = clamp((strand * 0.5 + (1.0 - tooth) * 0.35) * (0.4 + 0.8 * con), 0.0, 1.0);
  vec3 c = mix(u_params[0].rgb, u_params[1].rgb, m) + vec3((bump + fine) * (0.5 + 0.7 * con));
  return vec4(c * (1.0 - u_params[5].x * 0.45 * smoothstep(0.35, 1.15, length((uv - vec2(0.5)) * 1.45))), 1.0);
}` },
};

const BENCH_U = { res: 2, t: 1, reach: 1, mouse: 4, trail: 40, drops: 32, p: 64 };
const BENCH_LIB = LIB.replace(/\b(rot2|hash21|hash22|gnoise|fbm)\b/g, 'bd_$1').replace(/\bvnoise\b/g, 'bd_noise') + `
vec4 drops(int i) { return u.drops[i]; }
float near(vec2 uv) { vec2 d = (uv - u.mouse.xy) * u.res / min(u.res.x, u.res.y); return exp(-dot(d, d) * 14.0) * u.mouse.z; }
vec2 lean() { return u.mouse.xy * 2.0 - vec2(1.0) + vec2(0.35, 0.3); }
`;
const BENCH_MAIN = `
vec4 frag(vec2 xy) {
  vec2 p = xy;
  for (int i = 0; i < 10; i++) { vec4 s = u.trail[i]; vec2 d = (xy - s.xy) / u.reach; p -= s.zw * exp(-dot(d, d)); }
  vec4 c = shade(p / u.res, u.t, u.res);
  return vec4(clamp(c.rgb, vec3(0.0), vec3(1.0)) + vec3(dither(xy)), 1.0);
}`;

// Outlines of Rozha One's ampersand and g, on a 1000-unit cap grid.
const AMP = 'M1020 630V646Q1020 726 978 801Q960 834 935 857Q910 880 868 896Q825 912 773 912Q635 912 517 825Q478 875 421 893Q364 911 285 911Q207 911 148 886Q90 861 57 822Q24 782 10 733Q-5 684 2 636Q9 589 38 546Q67 502 119 472Q172 442 247 439Q240 405 240 378Q240 275 314 209Q388 142 507 142Q627 142 685 196Q743 250 743 321Q743 392 687 441Q632 489 539 489L533 469Q564 458 583 410Q602 362 602 302Q602 168 504 168Q462 168 435 201Q409 234 409 291Q409 348 444 435Q487 542 583 639Q630 530 710 492Q789 454 875 482Q919 498 943 538Q967 578 949 620Q932 662 897 677Q862 691 828 678Q794 664 781 641Q768 618 768 598Q768 542 745 532Q712 519 675 554Q638 589 607 662Q719 769 828 769Q872 769 905 754Q938 740 954 720Q989 676 993 645L995 630ZM202 699Q225 751 278 795Q332 839 390 847Q448 855 492 805Q440 764 392 708Q283 586 252 462Q203 492 187 557Q170 621 202 699Z';
const GEE = 'M162 784Q162 819 208 824H422Q534 824 578 871Q621 919 608 989Q595 1059 522 1118Q450 1176 322 1176Q89 1176 22 1108Q-2 1080 1 1043Q5 1006 29 983Q52 960 82 951Q42 918 42 868Q42 818 73 778Q104 739 144 715Q0 662 0 526Q0 425 93 369Q186 314 304 314Q360 314 416 331Q388 292 388 239Q388 185 424 149Q461 114 517 114Q572 114 601 143Q629 172 629 209Q629 245 607 270Q585 295 549 295Q514 295 492 271Q471 248 471 223Q471 199 481 181Q490 162 490 160Q486 140 465 149Q444 158 428 184Q412 211 412 246Q412 315 474 356Q581 416 581 522Q581 629 492 683Q404 738 282 738Q224 738 179 725Q162 752 162 784ZM394 523Q394 416 369 378Q344 339 294 339Q245 339 222 378Q200 418 200 522Q200 628 224 670Q248 712 296 712Q344 712 369 671Q394 630 394 523ZM415 986H205Q145 986 104 965Q86 1055 149 1103Q212 1151 322 1151Q432 1151 505 1096Q539 1071 542 1046Q546 1021 514 1004Q481 986 415 986Z';

/** The poster behind the glass and the water. */
function drawPoster(w, h) {
  const c = new OffscreenCanvas(w, h), x = c.getContext('2d'), wide = w / h;
  const glyph = (d, cx, cy, s, fill) => { x.save(); x.translate(cx, cy); x.scale(s, s); x.fillStyle = fill; x.fill(new Path2D(d)); x.restore(); };
  x.fillStyle = '#efe8da';
  x.fillRect(0, 0, w, h);
  x.fillStyle = '#e12631';
  x.beginPath();
  x.arc(w * 0.635, h * 0.43, h * 0.345, 0, 7);
  x.fill();
  const s = h / 1000 * Math.min(1.5, wide * 0.95);
  glyph(AMP, w * 0.44 - 510 * s, h * 0.5 - 526 * s, s, '#121213');
  glyph(GEE, w * 0.885 - 300 * s, h * 0.62 - 500 * s, s, '#121213');
  glyph(GEE, w * 0.03 - 330 * s, h * 0.30 - 760 * s, s, '#121213');
  return c;
}

/** Writes `let` wherever a variable never changes, the way a person would. */
const tidy = (code) => code.replace(/var (\w+): \w+ = /g, (all, n) => (new RegExp(`\\b${n}(\\.\\w+)? [-+*/]?= |\\b${n}\\+\\+`).test(code.replace(all, '')) ? all : `let ${n} = `));

function bench() {
  const lab = $('.bl-lab'), canvas = $('canvas', lab), words = $$('.bl-bench [role=radio]'), dials = $('.bl-dials'), pane = $('.bl-wgsl'), area = $('textarea', pane), peek = $('[data-act=wgsl]');
  const names = Object.keys(SHADERS), programs = {};
  let gpu, poster, name = names[0], prog = null, params = {}, custom = null, token = 0;
  const mouse = { x: 0.5, y: 0.5, px: 0, py: 0, on: 0, tx: 0.5, ty: 0.5, near: 0, slab: 0.5 };
  const trail = Array.from({ length: 10 }, () => [0, 0, 0, 0]), drops = Array.from({ length: 8 }, () => ({ x: 0, y: 0, t: 99, a: 0 }));
  let slot = 0, spill = 0, rest = 0;

  const params0 = (s) => [...(s.colors ?? []).map((c) => [...hex(c), 1]), ...s.nums.map((n) => [n[1], 0, 0, 0])];
  const source = (code) => code.replace(/\bu_params\b/g, 'u.p');
  const spec = (n, raw) => ({ frag: BENCH_LIB + (SHADERS[n].art ? 'vec3 art(vec2 uv) { return tex0(clamp(uv, vec2(0.001), vec2(0.999))).rgb; }' : '') + (raw ? '' : source(SHADERS[n].code)) + BENCH_MAIN, raw: raw && source(raw), tex: SHADERS[n].art ? 1 : 0, u: BENCH_U });

  async function pick(n, { focus = false } = {}) {
    name = n;
    custom = null;
    const mine = ++token, s = SHADERS[n];
    params[n] ??= params0(s);
    words.forEach((w) => { const on = w.textContent === n; w.setAttribute('aria-checked', on); w.tabIndex = on ? 0 : -1; if (on && focus) w.focus(); });
    const rows = s.nums.map((d, i) => [d, i + (s.colors?.length ?? 0)]).filter(([d]) => d[0]);
    [...dials.children].forEach((row, i) => {
      const [[label, , lo, hi], at] = rows[i], input = $('input', row), step = hi - lo > 20 ? 1 : 0.01;
      $('span', row).textContent = label;
      Object.assign(input, { min: lo, max: hi, step });
      input.value = params[n][at][0];
      const show = () => { $('output', row).textContent = (+input.value).toFixed(step === 1 ? 0 : 2); row.style.setProperty('--at', (input.value - lo) / (hi - lo)); };
      input.oninput = () => { params[n][at][0] = +input.value; show(); poke(v); };
      show();
    });
    area.value = tidy(wgsl(s.code)).trim();
    area.rows = area.value.split('\n').length + 1;
    area.readOnly = !gpu?.attempt; // Only WebGPU can run what you type.
    pane.classList.remove('bad');
    if (!gpu) return;
    const p = await (programs[n] ??= gpu.program(spec(n)));
    if (mine === token) { prog = { name: n, p }; poke(v); }
  }

  const v = view(canvas, {
    live: true, maxDpr: 1.5,
    async start(v) { gpu = v.gpu; await pick(name); },
  });
  v.plain = () => { dials.hidden = words[0].parentElement.inert = true; };
  v.resize = () => { gpu.free(poster); poster = gpu.image(drawPoster(Math.round(v.pw * Math.min(1, 2200 / v.pw)), Math.round(v.ph * Math.min(1, 2200 / v.pw)))); };

  v.frame = (t, dt) => {
    if (!prog) return;
    const now = prog.name, s = SHADERS[now], p = params[now].map((x) => [...x]);
    rest += dt;
    if (!mouse.on && !calm.matches) { mouse.tx = 0.5 + Math.sin(t * 0.31) * 0.24; mouse.ty = 0.5 + Math.cos(t * 0.23) * 0.2; }
    mouse.x = mix(mouse.x, mouse.tx, ease(8, dt));
    mouse.y = mix(mouse.y, mouse.ty, ease(8, dt));
    mouse.near = mix(mouse.near, mouse.on ? 1 : 0.35, ease(4, dt));
    trail.forEach((q) => { const k = Math.exp(-dt * 2.6); q[2] *= k; q[3] *= k; });
    drops.forEach((d) => { d.t += dt; });
    if (now === 'Ripple' && !mouse.on && rest > 1.7) { rest = 0; splash(0.2 + Math.random() * 0.6, 0.2 + Math.random() * 0.6, 1); }
    if (now === 'Chromatic Glass') p[3][0] = mouse.slab = mix(mouse.slab, clamp(mouse.x, 0.2, 0.8), ease(5, dt));
    if (now === 'God Rays') p[2][0] -= (mouse.x - 0.5) * 70;
    gpu.draw(custom ?? prog.p, null, {
      res: [v.pw, v.ph], t, reach: v.ph * 0.17, mouse: [mouse.x, mouse.y, mouse.near, 0], trail: s.art ? new Array(40).fill(0) : trail.flat(),
      drops: drops.flatMap((d) => [d.x, d.y, d.t, d.a * Math.min(1, d.t * 5) * Math.exp(-d.t * 0.75)]), p: p.flat(),
    }, s.art ? [poster] : [], { clear: [0, 0, 0, 1] });
  };

  function splash(x, y, a) { slot = (slot + 1) % drops.length; drops[slot] = { x, y, t: 0, a }; }
  const local = (e) => { const r = canvas.getBoundingClientRect(); return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]; };
  canvas.addEventListener('pointerenter', (e) => { mouse.on = 1; [mouse.px, mouse.py] = local(e); });
  canvas.addEventListener('pointerleave', () => { mouse.on = 0; rest = 0; });
  canvas.addEventListener('pointermove', (e) => {
    const [x, y] = local(e), dx = (x - mouse.px) * v.pw, dy = (y - mouse.py) * v.ph, far = Math.hypot(dx, dy);
    mouse.tx = x; mouse.ty = y;
    if (far > v.ph * 0.02) {
      const k = Math.min(1, v.ph * 0.09 / far) * 0.6;
      trail.push([x * v.pw, y * v.ph, dx * k, dy * k]);
      trail.shift();
      spill += far;
      if (spill > v.ph * 0.16) { spill = 0; splash(x, y, 0.75); }
      mouse.px = x; mouse.py = y;
    }
    poke(v);
  });
  canvas.addEventListener('pointerdown', (e) => { splash(...local(e), 1.4); poke(v); });

  words.forEach((w) => w.addEventListener('click', () => pick(w.textContent)));
  words[0]?.parentElement.addEventListener('keydown', (e) => {
    const d = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
    if (d) { e.preventDefault(); pick(names[(names.indexOf(name) + d + names.length) % names.length], { focus: true }); }
  });

  // Edit the code and it recompiles as you type.
  let timer = 0;
  peek.addEventListener('click', () => { const open = pane.hidden; pane.hidden = !open; peek.setAttribute('aria-expanded', open); });
  area.addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const mine = token, code = area.value;
      const next = await gpu.attempt(spec(name, code));
      if (mine !== token) return;
      pane.classList.toggle('bad', !next);
      if (next) { custom = next; poke(v); }
    }, 250);
  });
  pick(name);
}
// ---------------------------------------------------------------------------
// Fonts: every dot is a real typeface, placed by Bleed's own index. Under the loupe each one
// turns into its own "a".
// ---------------------------------------------------------------------------

const CLASSES = ['Neo-Grotesk', 'Humanist Sans', 'Geometric Sans', 'Rounded Sans', 'Condensed Sans', 'Old-Style Serif', 'Transitional Serif', 'Didone Serif', 'Editorial Serif', 'Slab Serif', 'Expressive Display', 'Experimental', 'Code Mono', 'Pixel Mono', 'Script', 'Handwritten', 'Blackletter', 'Symbol'];
const AXES = { map: null, warmth: ['Cold', 'Warm', 'Sans', 'Serif'], era: ['Classic', 'Futuristic', 'Delicate', 'Heavy'] };

/** `landing-fonts.json`: 14 bytes a font. Two 12-bit map coordinates, four axes, class and tier, three neighbors. */
async function loadFonts() {
  const j = await (await fetch('/data/landing-fonts.json')).json();
  const b = Uint8Array.from(atob(j.b), (c) => c.charCodeAt(0)), names = j.n.split('|'), n = names.length, spots = { map: new Float32Array(n * 2), warmth: new Float32Array(n * 2), era: new Float32Array(n * 2) };
  const kind = new Uint8Array(n), tier = new Uint8Array(n), near = [];
  for (let i = 0; i < n; i++) {
    const p = i * 3, a = n * 3 + i * 4, k = n * 8 + i * 6;
    // The axes are whole bytes. A hash spreads each value across its own step, so rows don't band.
    const j1 = Math.abs(Math.sin(i * 12.9898) * 43758.5453) % 1, j2 = Math.abs(Math.sin(i * 78.233) * 43758.5453) % 1;
    // Outliers are clamped to the edges. Let those drift past them instead of forming a line.
    const loose = (x, lo, hi, r) => (x <= lo ? -r * r : x >= hi ? 1 + r * r : (x - lo) / (hi - lo));
    spots.map.set([mix(0.03, 0.97, loose(b[p] | ((b[p + 1] & 15) << 8), 63, 4032, j1 * 0.2)), mix(0.03, 0.97, loose((b[p + 1] >> 4) | (b[p + 2] << 4), 63, 4032, j2 * 0.24))], i * 2);
    const step = (x, r) => (x === 0 ? 0.05 - r * r * 0.05 : x === 255 ? 0.95 + r * r * 0.05 : mix(0.05, 0.95, (x + r) / 256));
    spots.warmth.set([step(b[a], j1), 1 - step(b[a + 1], j2)], i * 2);
    spots.era.set([step(b[a + 2], j1), 1 - step(b[a + 3], j2)], i * 2);
    kind[i] = b[n * 7 + i] & 31;
    tier[i] = b[n * 7 + i] >> 5;
    near.push([0, 2, 4].map((o) => b[k + o] | (b[k + o + 1] << 8)));
  }
  return { n, names, spots, kind, tier, near, queries: j.q, outlines: j.s };
}

/** `letters.bin`: the outline of each font's "a", as lines and cubics on a 256-unit grid, deltas mod 256. */
async function loadLetters() {
  const body = (await fetch('/img/letters.bin')).body.pipeThrough(new DecompressionStream('deflate-raw'));
  const buf = await new Response(body).arrayBuffer(), h = new Uint32Array(buf, 0, 4), u = new Uint8Array(buf);
  let p = 16;
  const take = (n) => u.subarray(p, (p += n)), heads = take(h[1]), ops = take(Math.ceil(h[2] / 8)), X = take(h[3]), Y = take(h[3]);
  const start = new Uint32Array(h[0] * 3);
  for (let g = 0, i = 0, o = 0, q = 0; g < h[0]; g++) {
    start.set([i, o, q], g * 3);
    for (let c = heads[i++]; c > 0; c--) { const n = heads[i++]; q++; for (let k = 0; k < n; k++, o++) q += (ops[o >> 3] >> (o & 7)) & 1 ? 3 : 1; }
  }
  return (g) => {
    let [i, o, q] = start.subarray(g * 3, g * 3 + 3), x = 0, y = 0, d = '', w = 0, high = 0, left = 255, top = 255;
    const next = () => { x = (x + X[q]) & 255; y = (y + Y[q++]) & 255; w = Math.max(w, x); high = Math.max(high, y); left = Math.min(left, x); top = Math.min(top, y); return `${x} ${y}`; };
    for (let c = heads[i++]; c > 0; c--) {
      const n = heads[i++];
      d += `M${next()}`;
      for (let k = 0; k < n; k++, o++) d += (ops[o >> 3] >> (o & 7)) & 1 ? `C${next()} ${next()} ${next()}` : `L${next()}`;
      d += 'Z';
    }
    return { d, x: left, y: top, w: w - left, h: high - top };
  };
}

const DOTS = `
vec4 vert(int v, int i) {
  vec4 f = get0(i % 64, i / 64);
  vec2 p = f.xy;
  vec2 d = p - u.lens.xy;
  float s = length(d) / u.lens.z;
  float size = u.dot * (0.62 + f.z * 0.32);
  float a = (0.34 + f.z * 0.22) * (1.0 - f.w);
  if (s < 1.0 && s > 0.0) {
    float g = 1.0 - pow(1.0 - s, u.lens.w);
    p = u.lens.xy + d / s * g * 0.95;
    a *= smoothstep(0.55, 0.9, g);
    size *= mix(1.6, 0.8, g);
  }
  vec2 c = vec2(select(-1.0, 1.0, v == 1 || v == 3 || v == 4), select(-1.0, 1.0, v == 2 || v == 4 || v == 5));
  va = vec4(c * (size + 1.0), size, a);
  vb = vec4(0.0);
  vec2 q = (p + c * (size + 1.0)) / u.res;
  return vec4(q.x * 2.0 - 1.0, 1.0 - q.y * 2.0, 0.0, 1.0);
}`;
const DOTS_FRAG = `
vec4 frag(vec2 xy) {
  float a = clamp(va.z + 0.5 - length(va.xy), 0.0, 1.0) * va.w;
  return vec4(u.ink * a, a);
}`;

const LETTERS = `
vec4 vert(int v, int i) {
  vec4 a = get1(i, 0);
  vec4 b = get1(i, 1);
  vec2 c = vec2(select(0.0, 1.0, v == 1 || v == 3 || v == 4), select(0.0, 1.0, v == 2 || v == 4 || v == 5));
  va = vec4((vec2(b.x, b.y) + c) / 12.0, b.z, b.w);
  vb = vec4(0.0);
  vec2 q = (a.xy + (c - vec2(0.5)) * a.z) / u.res;
  return vec4(q.x * 2.0 - 1.0, 1.0 - q.y * 2.0, 0.0, 1.0);
}`;
const LETTERS_FRAG = `
vec4 frag(vec2 xy) {
  float a = tex0(va.xy).x * va.z;
  return vec4(mix(u.ink, u.red, va.w) * a, a);
}`;

const LOUPE = LIB + `
vec3 scene(vec2 p) { return tex0(clamp(p / u.res, vec2(0.0), vec2(1.0))).rgb; }
vec4 frag(vec2 xy) {
  vec2 d = xy - u.lens.xy;
  float r = length(d);
  float R = u.lens.z;
  vec2 dir = d / max(r, 0.001);
  float px = u.dpr;
  if (r > R + 1.0) {
    vec2 o = d - vec2(R * 0.05, R * 0.10);
    float shade = 1.0 - smoothstep(R * 0.82, R * 1.22, length(o));
    float glow = exp(-abs(length(d - vec2(R * 0.10, R * 0.13)) - R * 0.99) / (R * 0.035)) * clamp(dot(dir, vec2(0.6, 0.8)), 0.0, 1.0);
    return vec4(scene(xy) * (1.0 - shade * u.shade) + u.ink * glow * u.glow + vec3(dither(xy)), 1.0);
  }
  float s = r / R;
  float rim = smoothstep(0.80, 1.0, s);
  float bend = rim * rim * R * 0.20;
  vec3 c = vec3(0.0);
  vec3 w = vec3(0.0);
  for (int i = 0; i < 7; i++) {
    float l = float(i) / 3.0 - 1.0;
    vec3 k = max(vec3(1.0) - abs(vec3(l + 0.66, l, l - 0.66)) * 1.5, vec3(0.0));
    c += scene(xy - dir * bend * (1.0 + l * 0.22)) * k;
    w += k;
  }
  c = c / w;
  c = mix(c, u.glass, 0.10 + 0.10 * rim);
  float key = clamp(dot(dir, vec2(-0.64, -0.77)), 0.0, 1.0);
  float back = clamp(dot(dir, vec2(0.64, 0.77)), 0.0, 1.0);
  float band = exp(-pow((s - 0.955) * 46.0, 2.0));
  float inner = exp(-pow((s - 0.89) * 30.0, 2.0));
  c += u.shine * (band * (0.20 + 1.0 * pow(key, 5.0)) + inner * pow(back, 3.0) * 0.5);
  vec2 h = rot2(d / R - vec2(-0.40, -0.52), 0.69) / vec2(0.26, 0.085);
  c += u.shine * 0.10 * smoothstep(1.0, 0.0, dot(h, h));
  c *= 1.0 - smoothstep(0.965, 1.0, s) * 0.55;
  float edge = clamp(R + 0.5 - r, 0.0, 1.0);
  return vec4(mix(scene(xy), c, edge) + vec3(dither(xy)), 1.0);
}`;

function type() {
  const sky = $('.bl-sky'), canvas = $('canvas', sky), big = $('.bl-glyph path', sky), title = $('.bl-glyph b', sky), sub = $('.bl-glyph span', sky);
  const chips = $$('.bl-type [data-vibe]'), modes = $$('.bl-type [data-axis]'), finds = $$('.bl-finds > *');
  const [ring, ...threads] = $$('.bl-reticle > g', sky), tags = $$('.bl-reticle > text', sky);
  let gpu, F, outline, dots, letters, loupe, scene, spots, sheet, atlas, show, now, box, axis = 'map', from = 'map', morph = 1, picks = [], center = -1;
  const lens = { x: 0, y: 0, tx: 0, ty: 0, r: 140, zoom: 5, on: false, idle: 9, stop: 0 };
  const cells = new Map(), pad = new OffscreenCanvas(80, 80), pen = pad.getContext('2d'), pushed = new Map(), shapes = new Map(), board = new Float32Array(96 * 2 * 4);
  let tick = 0, flagged = new Set();

  const shape = (i) => { if (!shapes.has(i)) shapes.set(i, outline(i)); return shapes.get(i); };

  /** Keeps the letters on show in a small sheet, drawing each one the first time it is needed. */
  function cell(i) {
    let c = cells.get(i);
    if (c) { c.used = tick; return c; }
    let at = cells.size;
    if (at >= 144) { let old; for (const [k, x] of cells) if (!old || x.used < old[1].used) old = [k, x]; at = old[1].at; cells.delete(old[0]); }
    const s = shape(i), k = Math.min(54 / Math.max(s.h, 1), 70 / Math.max(s.w, 1));
    pen.setTransform(1, 0, 0, 1, 0, 0);
    pen.fillStyle = '#000';
    pen.fillRect(0, 0, 80, 80);
    pen.setTransform(k, 0, 0, k, 40 - (s.x + s.w / 2) * k, 40 - (s.y + s.h / 2) * k);
    pen.fillStyle = '#fff';
    pen.fill(new Path2D(s.d));
    gpu.patch(atlas, pad, (at % 12) * 80, Math.floor(at / 12) * 80);
    c = { at, used: tick };
    cells.set(i, c);
    return c;
  }

  function place(t) {
    const a = F.spots[from], b = F.spots[axis];
    for (let i = 0; i < F.n; i++) {
      const lag = ((i * 0.61803) % 1) * 0.45, m = clamp((t - lag) / 0.55), e = m * m * (3 - 2 * m), k = i * 2, swing = Math.sin(e * Math.PI) * 0.06;
      const x = mix(a[k], b[k], e), y = mix(a[k + 1], b[k + 1], e);
      now[k] = box.x + (x + (b[k + 1] - a[k + 1]) * swing) * box.w;
      now[k + 1] = box.y + (y - (b[k] - a[k]) * swing) * box.h;
      sheet.set([now[k] * v.dpr, now[k + 1] * v.dpr, F.tier[i] === 3 ? 2.2 : F.tier[i] - 1, flagged.has(i) ? 1 : 0], i * 4);
    }
    gpu.write(spots, sheet);
  }

  const v = view(canvas, {
    live: true,
    async start(v) {
      gpu = v.gpu;
      [F, outline] = await Promise.all([loadFonts(), loadLetters()]);
      now = new Float32Array(F.n * 2);
      sheet = new Float32Array(64 * Math.ceil(F.n / 64) * 4);
      [dots, letters, loupe] = await Promise.all([
        gpu.program({ vert: DOTS, frag: DOTS_FRAG, data: 1, target: 'rgba8', u: { res: 2, dot: 1, lens: 4, ink: 3 } }),
        gpu.program({ vert: LETTERS, frag: LETTERS_FRAG, tex: 1, data: 1, target: 'rgba8', u: { res: 2, ink: 3, red: 3 } }),
        gpu.program({ frag: LOUPE, tex: 1, u: { res: 2, dpr: 1, lens: 4, shade: 1, glow: 1, ink: 3, glass: 3, shine: 3 } }),
      ]);
      spots = gpu.data(64, sheet.length / 256, 'rgba32f', sheet);
      show = gpu.data(96, 2, 'rgba32f', board);
      atlas = gpu.texture(960, 960, 'r8');
      ask(chips[0].dataset.vibe, false);
    },
  });

  // Searching needs no GPU, only the map does.
  v.plain = async () => {
    $$('.bl-reticle, .bl-glyph, .bl-ends', sky).forEach((el) => el.remove());
    modes[0].parentElement.inert = true;
    F ??= await loadFonts();
    if (!picks.length) ask(chips[0].dataset.vibe);
  };

  v.resize = () => {
    gpu.free(scene);
    scene = gpu.texture(v.pw, v.ph);
    const wide = v.w > 900, note = $('.bl-glyph', sky), side = note.offsetLeft + note.offsetWidth;
    lens.r = wide ? 140 : 92;
    ring.firstElementChild.setAttribute('d', [[1, 0], [-1, 0], [0, 1], [0, -1]].map(([a, b]) => `M${a * (lens.r + 9)} ${b * (lens.r + 9)}L${a * (lens.r + 25)} ${b * (lens.r + 25)}`).join(''));
    box = wide ? { x: side + 24, y: 104, w: v.w - side - 104, h: v.h - 190 } : { x: 22, y: 84, w: v.w - 60, h: v.h - 310 };
    const at = [['left', box.x, box.y + box.h + 14], ['right', v.w - box.x - box.w, box.y + box.h + 14], ['left', box.x + box.w + 12, box.y + box.h - 18], ['left', box.x + box.w + 12, box.y]];
    $$('.bl-ends span', sky).forEach((s, i) => { s.style[at[i][0]] = `${at[i][1]}px`; s.style.top = `${at[i][2]}px`; });
    place(1);
    if (!lens.x) { const i = picks[0]; Object.assign(lens, { x: now[i * 2], y: now[i * 2 + 1], tx: now[i * 2], ty: now[i * 2 + 1] }); }
  };

  const goTo = (i) => { lens.tx = now[i * 2]; lens.ty = now[i * 2 + 1]; };

  function focus(i) {
    if (i === center) return;
    center = i;
    const s = shape(i), k = Math.min(230 / Math.max(s.h, 1), 250 / Math.max(s.w, 1));
    big.setAttribute('d', s.d);
    big.setAttribute('transform', `translate(${-s.x * k} ${250 - (s.y + s.h) * k}) scale(${k})`);
    title.textContent = F.names[i];
    sub.textContent = CLASSES[F.kind[i]];
  }

  v.frame = (t, dt) => {
    tick++;
    if (morph < 1) { morph = calm.matches ? 1 : Math.min(1, morph + dt / 1.5); place(morph); if (morph === 1) from = axis; else v.dirty = true; }
    // Left alone, the loupe tours the matches.
    if (!lens.on && (lens.idle += dt) > 3.4 && !calm.matches) { lens.idle = 0; lens.stop = (lens.stop + 1) % picks.length; }
    if (!lens.on && picks.length) goTo(picks[lens.stop]);
    const pull = calm.matches ? 1 : ease(lens.on ? 16 : 3.6, dt);
    lens.x = mix(lens.x, lens.tx, pull);
    lens.y = mix(lens.y, lens.ty, pull);
    if (Math.hypot(lens.tx - lens.x, lens.ty - lens.y) > 0.4) v.dirty = true;

    // Zoom until about two dozen letters fit, then let them push each other apart.
    const close = [];
    for (let i = 0; i < F.n; i++) { const dx = now[i * 2] - lens.x, dy = now[i * 2 + 1] - lens.y, d = Math.hypot(dx, dy); if (d < lens.r * 0.42 && shape(i).d) close.push({ i, dx, dy, d }); }
    close.sort((a, b) => a.d - b.d);
    const fit = v.w > 900 ? 25 : 15, edge = close[Math.min(fit, close.length - 1)]?.d ?? 20, reach = lens.r * 0.72;
    lens.zoom = mix(lens.zoom, clamp(reach / Math.max(edge, 1), 2.4, 40), ease(7, dt));
    const inside = close.filter((c) => c.d * lens.zoom < reach * 1.06).slice(0, fit + 14), gap = lens.r * 0.262;
    // On tour the match itself sits in the middle.
    const pin = !lens.on && Math.hypot(lens.tx - lens.x, lens.ty - lens.y) < 24 ? picks[lens.stop] : -1;
    for (const c of inside) { const o = pushed.get(c.i) ?? [0, 0]; c.x = c.dx * lens.zoom + o[0]; c.y = c.dy * lens.zoom + o[1]; }
    for (let n = 0; n < 14; n++) {
      for (let a = 0; a < inside.length; a++) for (let b = a + 1; b < inside.length; b++) {
        const p = inside[a], q = inside[b];
        let dx = q.x - p.x, dy = q.y - p.y, d = Math.hypot(dx, dy);
        if (d < gap) { if (d < 0.01) { dx = Math.sin(q.i); dy = Math.cos(q.i); d = 1; } const f = (gap - d) / d * 0.3, a1 = p.i === pin ? 0 : 1, b1 = q.i === pin ? 0 : 1; p.x -= dx * f * a1; p.y -= dy * f * a1; q.x += dx * f * b1; q.y += dy * f * b1; }
      }
      for (const c of inside) { const d = Math.hypot(c.x, c.y); if (c.i === pin) { c.x *= 0.5; c.y *= 0.5; } else if (d > reach) { c.x *= reach / d; c.y *= reach / d; } }
    }
    const keep = new Set(), rows = [];
    let best = null;
    for (const c of inside) {
      keep.add(c.i);
      const o = pushed.get(c.i) ?? [0, 0], k = ease(12, dt);
      pushed.set(c.i, [mix(o[0], c.x - c.dx * lens.zoom, k), mix(o[1], c.y - c.dy * lens.zoom, k)]);
      const d = c.i === pin ? -1 : Math.hypot(c.x, c.y);
      if (!best || d < best.far) best = { i: c.i, far: d };
      rows.push([lens.x + c.x, lens.y + c.y, lens.r * 0.30, c.i, 1 - clamp((d / lens.r - 0.70) * 9), 0]);
    }
    for (const k of pushed.keys()) if (!keep.has(k)) pushed.delete(k);
    if (best) focus(best.i);
    for (const r of rows) if (r[3] === center) { r[5] = 1; r[2] *= 1.25; }
    const out = (i) => Math.hypot(now[i * 2] - lens.x, now[i * 2 + 1] - lens.y) > lens.r + 12;
    const friends = morph === 1 && center >= 0 ? F.near[center].filter((i) => i !== center && out(i) && shape(i).d) : [];
    // Matches and neighbors stay lettered outside the glass, nudged off each other.
    const flags = [...picks.filter(out), ...friends.filter((i) => !picks.includes(i))].map((i) => ({ i, x: now[i * 2], y: now[i * 2 + 1] }));
    for (let n = 0; n < 20; n++) {
      for (const f of flags) {
        for (const g of flags) { const dx = f.x - g.x, dy = f.y - g.y, d = Math.hypot(dx, dy); if (f !== g && d < 34) { const k = (34 - d) / Math.max(d, 1) * 0.3; f.x += (d < 1 ? 10 : dx * k); f.y += dy * k; } }
        const dx = f.x - lens.x, dy = f.y - lens.y, d = Math.hypot(dx, dy), min = lens.r + 46;
        if (d < min) { f.x = lens.x + dx / d * min; f.y = lens.y + dy / d * min; }
      }
    }
    for (const f of flags) rows.push([f.x, f.y, 44, f.i, 1, picks.includes(f.i) ? 1 : 0]);
    if (flags.length !== flagged.size || flags.some((f) => !flagged.has(f.i))) {
      for (const i of flagged) sheet[i * 4 + 3] = 0;
      flagged = new Set(flags.map((f) => f.i));
      for (const i of flagged) sheet[i * 4 + 3] = 1;
      gpu.write(spots, sheet);
    }
    rows.length = Math.min(rows.length, 96);
    rows.forEach(([x, y, size, i, a, hot], n) => {
      const c = cell(i).at;
      board.set([x * v.dpr, y * v.dpr, size * v.dpr, 0], n * 4);
      board.set([c % 12, Math.floor(c / 12), a, hot], (96 + n) * 4);
    });
    gpu.write(show, board);

    const dark = isDark(), bg = hex(dark ? '#0c0c0d' : '#f6f5f2'), ink = hex(dark ? '#f3efe6' : '#121213'), res = [v.pw, v.ph], L = [lens.x * v.dpr, lens.y * v.dpr, lens.r * v.dpr];
    gpu.draw(dots, scene, { res, dot: (v.w > 900 ? 1.75 : 1.2) * v.dpr, lens: [...L, 7], ink }, [spots], { count: 6, instances: F.n, clear: [...bg, 1] });
    if (rows.length) gpu.draw(letters, scene, { res, ink, red: hex(dark ? '#ff3b45' : '#d31b29') }, [atlas, show], { count: 6, instances: rows.length });
    gpu.draw(loupe, null, { res, dpr: v.dpr, lens: [...L, 0], shade: dark ? 0.5 : 0.13, glow: dark ? 0.10 : 0, ink, glass: hex(dark ? '#26231f' : '#ffffff'), shine: dark ? [1, 0.97, 0.92] : [0.9, 0.9, 0.9] }, [scene], { clear: [0, 0, 0, 1] });

    ring.setAttribute('transform', `translate(${lens.x} ${lens.y})`);
    threads.forEach((g, n) => {
      const i = friends[n], tag = tags[n];
      g.style.opacity = tag.style.opacity = i === undefined ? 0 : 1;
      if (i === undefined) return;
      const { x, y } = flags.find((f) => f.i === i), a = Math.atan2(y - lens.y, x - lens.x), line = g.firstElementChild, right = x > v.w - 150, far = Math.hypot(x - lens.x, y - lens.y);
      g.style.opacity = far > lens.r + 40 ? 1 : 0;
      tag.style.opacity = far > lens.r + 40 && !flags.some((f) => f.i !== i && Math.abs(f.y - y) < 20 && (right ? x - f.x : f.x - x) > 0 && Math.abs(f.x - x) < 130) ? 1 : 0;
      line.setAttribute('d', `M${lens.x + Math.cos(a) * (lens.r + 5)} ${lens.y + Math.sin(a) * (lens.r + 5)}L${x - Math.cos(a) * 19} ${y - Math.sin(a) * 19}`);
      tag.setAttribute('x', x + (right ? -20 : 20));
      tag.setAttribute('y', y + 4);
      tag.setAttribute('text-anchor', right ? 'end' : 'start');
      if (tag.textContent !== F.names[i]) tag.textContent = F.names[i];
    });
  };

  /** Runs one of the bundled searches: real results from Bleed's font index, best first. */
  function ask(q, move = true) {
    chips.forEach((c) => c.setAttribute('aria-pressed', c.dataset.vibe === q));
    picks = F.queries[q];
    Object.assign(lens, { stop: 0, idle: 0, on: false });
    if (move) poke(v);
    picks.forEach((i, n) => specimen(finds[n], i, n));
  }

  const art = new Map();
  async function specimen(el, i, n) {
    el.dataset.i = i;
    const slug = F.outlines[i];
    if (!art.has(slug)) art.set(slug, fetch(`/img/type-${slug}.svg`).then((r) => r.text()).then((s) => new DOMParser().parseFromString(s, 'image/svg+xml').documentElement));
    const svg = document.importNode(await art.get(slug), true), [, , w] = svg.getAttribute('viewBox').split(' ');
    if (+el.dataset.i !== i) return;
    svg.setAttribute('aria-label', F.names[i]);
    svg.setAttribute('role', 'img');
    svg.style.setProperty('--w', w / 1200);
    svg.style.setProperty('--n', n);
    $('path', svg).setAttribute('pathLength', 1);
    el.replaceChildren(svg);
  }

  chips.forEach((c) => c.addEventListener('click', () => { if (F) ask(c.dataset.vibe); }));
  finds.forEach((f, n) => {
    const go = () => { Object.assign(lens, { on: false, stop: n, idle: 0 }); poke(v); };
    f.addEventListener('pointerenter', go);
    f.addEventListener('focus', go);
  });
  modes.forEach((m) => m.addEventListener('click', () => {
    if (!F || m.dataset.axis === axis) return;
    modes.forEach((o) => o.setAttribute('aria-checked', o === m));
    from = axis; axis = m.dataset.axis; morph = 0;
    sky.dataset.axis = axis;
    (AXES[axis] ?? []).forEach((s, i) => { $$('.bl-ends span', sky)[i].textContent = s; });
    poke(v);
  }));
  const move = (e) => { const r = canvas.getBoundingClientRect(); lens.on = true; lens.tx = clamp(e.clientX - r.left, 0, v.w); lens.ty = clamp(e.clientY - r.top, 0, v.h); poke(v); };
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerdown', move);
  canvas.addEventListener('pointerleave', () => { lens.on = false; lens.idle = 0; });
}
// ---------------------------------------------------------------------------
// Photo: a live grade over six cars, a curve to pull, and a line to compare against the original
// ---------------------------------------------------------------------------

const SHEET = { cols: 6, cw: 384, ch: 744 };

const DARKROOM = LIB + `
vec4 car(vec2 p) {
  vec2 q = (p - u.grid.xy) / u.grid.zw;
  if (q.x <= 0.0 || q.y <= 0.0 || q.x >= 1.0 || q.y >= 1.0) { return vec4(0.0); }
  vec2 size = vec2(${SHEET.cols * SHEET.cw}.0, ${SHEET.ch}.0);
  vec2 s = q * size;
  vec2 a = floor(s - vec2(0.5)) + vec2(0.5);
  vec2 f = s - a;
  vec2 w0 = f * (vec2(-0.5) + f * (vec2(1.0) - 0.5 * f));
  vec2 w1 = vec2(1.0) + f * f * (vec2(-2.5) + 1.5 * f);
  vec2 w2 = f * (vec2(0.5) + f * (vec2(2.0) - 1.5 * f));
  vec2 w3 = f * f * (vec2(-0.5) + 0.5 * f);
  vec2 w = w1 + w2;
  vec2 m = (a + w2 / w) / size;
  vec2 lo = (a - vec2(1.0)) / size;
  vec2 hi = (a + vec2(2.0)) / size;
  vec4 c = tex0(m) * w.x * w.y + tex0(vec2(lo.x, m.y)) * w0.x * w.y + tex0(vec2(hi.x, m.y)) * w3.x * w.y + tex0(vec2(m.x, lo.y)) * w.x * w0.y + tex0(vec2(m.x, hi.y)) * w.x * w3.y;
  float n = w.x * w.y + (w0.x + w3.x) * w.y + w.x * (w0.y + w3.y);
  return clamp(c / n, vec4(0.0), vec4(1.0));
}
// One read is enough where the result gets blurred or turned into dots.
vec4 rough(vec2 p) {
  vec2 q = (p - u.grid.xy) / u.grid.zw;
  if (q.x <= 0.0 || q.y <= 0.0 || q.x >= 1.0 || q.y >= 1.0) { return vec4(0.0); }
  return tex0(q);
}
vec3 pull(vec3 c) { return vec3(tex1(vec2(c.r * 0.996 + 0.002, 0.5)).r, tex1(vec2(c.g * 0.996 + 0.002, 0.5)).r, tex1(vec2(c.b * 0.996 + 0.002, 0.5)).r); }
vec3 grade(vec3 c) {
  vec3 g = mix(c, pull(c), u.curves);
  float l = dot(g, vec3(0.2126, 0.7152, 0.0722));
  vec3 tone = mix(mix(vec3(0.075, 0.02, 0.05), vec3(0.85, 0.11, 0.16), smoothstep(0.02, 0.46, l)), vec3(0.99, 0.90, 0.78), smoothstep(0.40, 0.92, l));
  return mix(g, tone, u.duotone);
}
vec3 plates(vec4 r, vec4 g, vec4 b, vec3 ground) {
  return grade(vec3(r.r + ground.r * (1.0 - r.a), g.g + ground.g * (1.0 - g.a), b.b + ground.b * (1.0 - b.a)));
}
vec3 print(vec2 p, vec3 ground) {
  vec2 s = vec2(1.0, 0.25) * u.chromatic * u.dpr * 7.0;
  return plates(rough(p - s), rough(p), rough(p + s), ground);
}
float screen(vec2 xy, float cell, float angle, float cover) {
  vec2 p = rot2(xy, angle);
  float r = cell * sqrt(clamp(cover, 0.0, 1.0) * 1.12) * 0.62;
  return 1.0 - smoothstep(r - 0.7, r + 0.7, length(p - (floor(p / cell) + vec2(0.5)) * cell));
}
vec2 middle(vec2 xy, float cell, float angle) { return rot2((floor(rot2(xy, angle) / cell) + vec2(0.5)) * cell, -angle); }
vec4 frag(vec2 xy) {
  float shade = 0.0;
  for (int i = 0; i < 14; i++) {
    float k = float(i);
    shade += rough(xy - vec2(5.0, 13.0) * u.dpr - vec2(cos(k * 2.4), sin(k * 2.4)) * sqrt(k + 0.5) * 5.2 * u.dpr).a;
  }
  shade = shade / 14.0;
  vec4 raw = car(xy);
  vec3 floor0 = u.ground * (1.0 - shade * u.shadow);
  vec3 col = floor0 * (1.0 - raw.a) + raw.rgb;
  if (xy.x > u.split) {
    vec3 paper = mix(floor0, vec3(0.955, 0.93, 0.875) * (1.0 - shade * 0.16), u.halftone);
    vec4 red = raw;
    vec4 blue = raw;
    if (u.chromatic > 0.001) {
      vec2 s = vec2(1.0, 0.25) * u.chromatic * u.dpr * 7.0;
      red = car(xy - s);
      blue = car(xy + s);
    }
    vec3 done = plates(red, raw, blue, paper);
    if (u.halftone > 0.01) {
      float cell = u.dpr * 5.6;
      vec3 c = print(middle(xy, cell, 0.262), paper);
      vec3 m = print(middle(xy, cell, 1.309), paper);
      vec3 y = print(middle(xy, cell, 0.0), paper);
      vec3 k = print(middle(xy, cell, 0.785), paper);
      float black = pow(1.0 - max(k.r, max(k.g, k.b)), 1.5);
      vec3 ink = vec3(0.965, 0.94, 0.885);
      ink *= mix(vec3(1.0), vec3(0.0, 0.63, 0.86), screen(xy, cell, 0.262, (1.0 - c.r) - black * 0.6));
      ink *= mix(vec3(1.0), vec3(0.89, 0.05, 0.42), screen(xy, cell, 1.309, (1.0 - m.g) - black * 0.6));
      ink *= mix(vec3(1.0), vec3(1.0, 0.87, 0.06), screen(xy, cell, 0.0, (1.0 - y.b) - black * 0.6));
      ink *= mix(vec3(1.0), vec3(0.10, 0.09, 0.10), screen(xy, cell, 0.785, black));
      done = mix(done, ink, u.halftone);
    }
    vec2 g = floor(xy / max(1.0, u.dpr * 0.75));
    float l = dot(done, vec3(0.3, 0.6, 0.1));
    float speck = hash21(g) + hash21(g + vec2(31.0, 17.0)) - 1.0;
    done += vec3(speck * u.grain * (0.10 + 0.22 * l * (1.0 - l) * 4.0));
    col = done;
  }
  col = mix(col, mix(col * vec3(1.0, 0.12, 0.14), u.red, 0.86), u.mask * (1.0 - raw.a));
  return vec4(clamp(col, vec3(0.0), vec3(1.0)) + vec3(dither(xy)), 1.0);
}`;

/** Monotone cubic through the points, sampled 256 times: the same curve the editor draws. */
function curveLut(pts) {
  const n = pts.length, dx = [], m = [], t = [];
  for (let i = 0; i < n - 1; i++) { dx.push(pts[i + 1][0] - pts[i][0]); m.push((pts[i + 1][1] - pts[i][1]) / dx[i]); }
  t.push(m[0]);
  for (let i = 1; i < n - 1; i++) t.push(m[i - 1] * m[i] <= 0 ? 0 : (3 * (dx[i - 1] + dx[i])) / ((2 * dx[i] + dx[i - 1]) / m[i - 1] + (dx[i] + 2 * dx[i - 1]) / m[i]));
  t.push(m[n - 2]);
  return Float32Array.from({ length: 256 }, (_, k) => {
    const x = k / 255;
    let i = 0;
    while (i < n - 2 && x > pts[i + 1][0]) i++;
    const h = dx[i], s = clamp((x - pts[i][0]) / h), a = s * s, b = a * s;
    return clamp((2 * b - 3 * a + 1) * pts[i][1] + (b - 2 * a + s) * h * t[i] + (3 * a - 2 * b) * pts[i + 1][1] + (b - a) * h * t[i + 1]);
  });
}

function photo() {
  const plate = $('.bl-dark'), canvas = $('canvas', plate), line = $('.bl-split', plate), roto = $('.bl-roto', plate), box = $('.bl-curve'), keys = $$('.bl-photo [data-fx]');
  const [area, path] = $$('path[data-d]', box), knobs = $$('[role=slider]', box);
  const fx = Object.fromEntries(keys.map((k) => [k.dataset.fx, { on: k.getAttribute('aria-pressed') === 'true', v: 0 }]));
  const pts = [[0, 0], [0.27, 0.15], [0.68, 0.85], [1, 1]];
  let gpu, prog, sheet, lut, bins, split = 1, goal = 0.5, held = false, grid;

  function drawCurve() {
    const y = curveLut(pts), W = 280, H = 200;
    path.setAttribute('d', `M${Array.from(y, (v, i) => `${(i / 255 * W).toFixed(1)} ${((1 - v) * H).toFixed(1)}`).join('L')}`);
    knobs.forEach((k, i) => {
      const [a, b] = pts[i + 1];
      k.setAttribute('transform', `translate(${a * W} ${(1 - b) * H})`);
      k.setAttribute('aria-valuenow', Math.round(b * 100));
    });
    if (bins) {
      const out = new Float32Array(70);
      bins.forEach((n, i) => { const x = mix(i / 255, y[i], fx.curves.v) * 69, k = Math.min(68, Math.floor(x)); out[k] += n * (1 - x + k); out[k + 1] += n * (x - k); });
      const soft = out.map((_, i) => (out[Math.max(0, i - 2)] + 2 * out[Math.max(0, i - 1)] + 3 * out[i] + 2 * out[Math.min(69, i + 1)] + out[Math.min(69, i + 2)]) / 9), top = [...soft].sort((a, b) => b - a)[4];
      area.setAttribute('d', `M0 ${H}L${Array.from(soft, (v, i) => `${(i / 69 * W).toFixed(1)} ${(H - Math.min(1, Math.sqrt(v / top) * 0.82) * H).toFixed(1)}`).join('L')}L${W} ${H}Z`);
    }
    if (lut) gpu.write(lut, Uint8Array.from({ length: 1024 }, (_, i) => (i % 4 === 3 ? 255 : Math.round(y[i >> 2] * 255))));
  }

  const v = view(canvas, {
    async start(v) {
      gpu = v.gpu;
      const img = await createImageBitmap(await (await fetch('/img/cars.webp')).blob());
      // Through a canvas, because WebGL ignores the flip and premultiply settings for bitmaps.
      const full = new OffscreenCanvas(img.width, img.height);
      full.getContext('2d').drawImage(img, 0, 0);
      sheet = gpu.image(full, 'rgba8', true);
      const c = new OffscreenCanvas(288, 93), x = c.getContext('2d', { willReadFrequently: true });
      x.drawImage(img, 0, 0, 288, 93);
      img.close();
      const d = x.getImageData(0, 0, 288, 93).data;
      bins = new Float32Array(256);
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200) bins[Math.round(d[i] * 0.2126 + d[i + 1] * 0.7152 + d[i + 2] * 0.0722)]++;
      lut = gpu.texture(256, 1);
      prog = await gpu.program({ frag: DARKROOM, tex: 2, u: { res: 2, dpr: 1, split: 1, grid: 4, ground: 3, shadow: 1, red: 3, curves: 1, duotone: 1, halftone: 1, chromatic: 1, grain: 1, mask: 1 } });
      drawCurve();
    },
  });

  v.plain = () => { [roto, line, box].forEach((el) => el.remove()); keys[0].parentElement.inert = true; };
  v.resize = () => {
    const h = v.h * 0.9, w = h * SHEET.cols * SHEET.cw / SHEET.ch, few = v.w < w * 0.62;
    grid = [v.w / 2 - w * (few ? 3 / 6 + 0.002 : 0.5), v.h * 0.05, w, h];
    $('g', roto).setAttribute('transform', `translate(${grid[0]} ${grid[1]}) scale(${h / SHEET.ch})`);
    roto.style.setProperty('--px', SHEET.ch / h);
  };

  v.frame = (t, dt) => {
    split = calm.matches || held ? goal : mix(split, goal, ease(3.4, dt));
    let busy = Math.abs(split - goal) > 0.0004;
    for (const k of Object.values(fx)) {
      const to = k.on ? 1 : 0;
      if (Math.abs(k.v - to) > 0.002) { k.v = calm.matches ? to : mix(k.v, to, ease(9, dt)); busy = true; } else k.v = to;
    }
    if (busy) { v.dirty = true; drawCurve(); }
    line.style.transform = `translateX(${split * v.w}px)`;
    line.setAttribute('aria-valuenow', Math.round(split * 100));
    roto.style.opacity = fx.mask.v;
    const dark = isDark();
    gpu.draw(prog, null, {
      res: [v.pw, v.ph], dpr: v.dpr, split: split * v.pw, grid: grid.map((g) => g * v.dpr), ground: hex(dark ? '#1b1a1a' : '#dcd8cf'), shadow: dark ? 0.75 : 0.42, red: RED,
      ...Object.fromEntries(Object.entries(fx).map(([k, f]) => [k, f.v])),
    }, [sheet, lut], { clear: [0, 0, 0, 1] });
  };

  const drag = (el, move) => {
    el.addEventListener('pointerdown', (e) => { e.preventDefault(); el.setPointerCapture(e.pointerId); held = true; root.classList.add('grabbing'); move(e); el.focus({ preventScroll: true }); });
    el.addEventListener('pointermove', (e) => { if (el.hasPointerCapture(e.pointerId)) move(e); });
    for (const n of ['pointerup', 'pointercancel']) el.addEventListener(n, () => { held = false; root.classList.remove('grabbing'); });
  };
  const arrows = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };
  const slide = (e) => { const r = canvas.getBoundingClientRect(); goal = clamp((e.clientX - r.left) / r.width, 0.02, 0.98); poke(v); };
  drag(line, slide);
  canvas.addEventListener('pointerdown', (e) => { if (e.pointerType === 'mouse') slide(e); });
  line.addEventListener('keydown', (e) => { const d = arrows[e.key]; if (d) { e.preventDefault(); goal = clamp(goal + (d[0] || d[1]) * 0.04, 0.02, 0.98); poke(v); } });
  const set = (i, x, y) => {
    pts[i] = [clamp(x, i === 1 ? 0.04 : pts[1][0] + 0.06, i === 2 ? 0.96 : pts[2][0] - 0.06), clamp(y)];
    if (!fx.curves.on) keys.find((k) => k.dataset.fx === 'curves').click();
    drawCurve();
    poke(v);
  };
  knobs.forEach((k, i) => {
    drag(k, (e) => { const r = box.getBoundingClientRect(); set(i + 1, (e.clientX - r.left) / r.width, 1 - (e.clientY - r.top) / r.height); });
    k.addEventListener('keydown', (e) => { const d = arrows[e.key]; if (d) { e.preventDefault(); set(i + 1, pts[i + 1][0] + d[0] * 0.02, pts[i + 1][1] + d[1] * 0.02); } });
  });
  keys.forEach((k) => k.addEventListener('click', () => { const f = fx[k.dataset.fx]; f.on = !f.on; k.setAttribute('aria-pressed', f.on); poke(v); }));
  drawCurve();
}
// ---------------------------------------------------------------------------
// Vectors: two paths you can pull apart, combined live and cast in metal
// ---------------------------------------------------------------------------

const SEGS = 64;
// First pass: signed distance to each path, a pixel in sixteen. Distance is smooth, so reading between them loses nothing.
const REACH = `
float path(vec2 p, int first) {
  vec4 e = u.pts[first + ${SEGS / 2 - 1}];
  vec2 prev = e.zw;
  float d = 1e9;
  float s = 1.0;
  for (int i = 0; i < ${SEGS}; i++) {
    vec4 q = u.pts[first + i / 2];
    vec2 cur = select(q.xy, q.zw, i % 2 == 1);
    vec2 b = prev - cur;
    vec2 w = p - cur;
    vec2 k = w - b * clamp(dot(w, b) / max(dot(b, b), 0.0001), 0.0, 1.0);
    d = min(d, dot(k, k));
    bool c1 = p.y >= cur.y;
    bool c2 = p.y < prev.y;
    bool c3 = b.x * w.y > b.y * w.x;
    if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) { s = -s; }
    prev = cur;
  }
  return s * sqrt(d);
}
vec4 frag(vec2 xy) { return vec4(path(xy * u.scale, 0), path(xy * u.scale, ${SEGS / 2}), 0.0, 1.0); }`;

// Second pass: combine the distances, inflate the result and light it.
const METAL = LIB + `
float smin(float a, float b, float k) { float h = max(k - abs(a - b), 0.0) / k; return min(a, b) - h * h * k * 0.25; }
float combine(float a, float b, float op) {
  float k = u.dpr * 26.0;
  float f = u.dpr * 9.0;
  if (op < 0.5) { return smin(a, b, k); }
  if (op < 1.5) { return -smin(-a, b, f); }
  if (op < 2.5) { return -smin(-a, -b, f); }
  return -smin(-smin(a, b, f), -smin(-a, -b, f), f);
}
float solid(vec2 p) {
  vec2 d = tex0(p / u.res).xy;
  float now = combine(d.x, d.y, u.op);
  if (u.turn >= 1.0) { return now; }
  return mix(combine(d.x, d.y, u.was), now, u.turn);
}
// The metal flows over the joins, but its outline is the path's own.
float exact(float a, float b, float op) {
  if (op < 0.5) { return min(a, b); }
  if (op < 1.5) { return max(a, -b); }
  if (op < 2.5) { return max(a, b); }
  return max(min(a, b), -max(a, b));
}
vec4 frag(vec2 xy) {
  vec2 e = tex0(xy / u.res).xy;
  float edge = mix(exact(e.x, e.y, u.was), exact(e.x, e.y, u.op), u.turn);
  float drop = 1.0 - smoothstep(-u.dpr * 6.0, u.dpr * 46.0, solid(xy - vec2(8.0, 22.0) * u.dpr));
  vec3 ground = u.bg * (1.0 - drop * u.shade);
  if (edge > 0.5) { return vec4(ground + vec3(dither(xy)), 1.0); }
  float d = solid(xy);
  vec2 g = vec2(0.0);
  for (int i = 0; i < 12; i++) {
    vec2 o = vec2(cos(float(i) * 0.5236), sin(float(i) * 0.5236));
    g += o * solid(xy + o * u.dpr * 10.0);
  }
  g = g / (6.0 * u.dpr * 10.0);
  float x = clamp(-d / (u.dpr * 34.0), 0.0, 1.0);
  float slope = (1.0 - x) / sqrt(max(1.0 - (1.0 - x) * (1.0 - x), 0.03));
  vec2 p = xy / u.res.y;
  float w1 = gnoise(p * 2.4 + vec2(u.t * 0.12, -u.t * 0.09));
  float w2 = gnoise(p * 2.4 + vec2(4.2 - u.t * 0.10, 1.7 + u.t * 0.11));
  vec3 n = normalize(vec3(g * slope * 0.8 + vec2(w1, w2) * 0.36, 1.0));
  vec3 r = reflect(vec3(0.0, 0.0, -1.0), n);
  float env = r.y * 2.1 + r.x * 0.9 + w1 * 0.8 + u.tilt.x * 0.5;
  vec3 s = vec3(0.5) + 0.5 * sin((vec3(env) + vec3(0.034, 0.0, -0.034) * (2.4 - 1.4 * x)) * 3.6 + vec3(u.tilt.y * 0.6));
  vec3 c = mix(vec3(0.05, 0.05, 0.06), vec3(0.72, 0.72, 0.74), smoothstep(vec3(0.05), vec3(0.62), s));
  c = mix(c, vec3(1.0, 0.99, 0.97), smoothstep(vec3(0.62), vec3(0.98), s));
  c = mix(c, c * vec3(1.0, 0.16, 0.18) + vec3(0.10, 0.0, 0.0), clamp(r.x * 0.9 - r.y * 0.5 - 0.18, 0.0, 1.0) * 0.9);
  return vec4(mix(ground, c, clamp(0.5 - edge, 0.0, 1.0)) + vec3(dither(xy)), 1.0);
}`;

function shapes() {
  const plate = $('.bl-shape'), canvas = $('canvas', plate), svg = $('.bl-pen', plate), ops = $$('[data-op]', plate), W = 640, H = 560;
  const outlines = $$('.bl-pen > path', plate), stems = $('.bl-pen > g', plate);
  // Each anchor: x, y, and one handle; the other mirrors it.
  const paths = [
    [[262, 96, 92, 0], [420, 254, 0, 92], [262, 420, -92, 0], [100, 262, 0, -92]],
    [[404, 178, 40, -26], [548, 330, 0, 96], [390, 474, -96, 0], [236, 318, 14, -60]],
  ].map((p) => p.map(([x, y, hx, hy]) => ({ x, y, hx, hy })));
  let gpu, reach, metal, field, op = 0, was = 0, turn = 1, touched = -9, clock = 0;
  const tilt = { x: 0, y: 0, tx: 0, ty: 0 }, pts = new Float32Array(SEGS * 2 * 2), NS = 'http://www.w3.org/2000/svg';
  const el = (n, a) => { const e = document.createElementNS(NS, n); for (const k in a) e.setAttribute(k, a[k]); return e; };

  const knobs = paths.flatMap((p, s) => p.flatMap((a, i) => {
    const stem = el('path', {}), one = el('circle', { r: 4 }), two = el('circle', { r: 4 }), dot = el('rect', { x: -4.5, y: -4.5, width: 9, height: 9 });
    const hits = [['h', 1, one], ['h', -1, two], ['a', 1, dot]].map(([kind, sign, mark]) => {
      const g = el('g', { class: 'k', 'data-k': kind });
      g.append(el('circle', { r: 16, class: 'hit' }), mark);
      stems.append(g);
      return { kind, sign, g, a, s };
    });
    stems.prepend(stem);
    return [{ stem, hits, a, s, i }];
  }));

  const v = view(canvas, {
    live: true,
    async start(v) {
      gpu = v.gpu;
      [reach, metal] = await Promise.all([
        gpu.program({ frag: REACH, target: 'rgba16f', u: { scale: 1, pts: SEGS * 4 } }),
        gpu.program({ frag: METAL, tex: 1, u: { res: 2, dpr: 1, t: 1, tilt: 2, op: 1, was: 1, turn: 1, shade: 1, bg: 3 } }),
      ]);
    },
  });

  v.resize = () => { gpu.free(field); field = gpu.texture(Math.ceil(v.pw / 4), Math.ceil(v.ph / 4), 'rgba16f'); };

  // While nobody is touching it the pair breathes; a drag holds it still.
  const sway = (a, s, i) => { const k = clamp((clock - touched - 1.4) / 1.6) * (calm.matches ? 0 : 1); return { x: a.x + Math.sin(clock * 0.7 + i * 1.7 + s * 2) * 7 * k, y: a.y + Math.cos(clock * 0.6 + i * 2.1 + s) * 7 * k, hx: a.hx * (1 + Math.sin(clock * 0.8 + i + s * 3) * 0.10 * k), hy: a.hy * (1 + Math.sin(clock * 0.8 + i + s * 3) * 0.10 * k) }; };

  function draw() {
    const scale = v.w / W, oy = (v.h - H * scale) / 2;
    paths.forEach((p, s) => {
      const q = p.map((a, i) => sway(a, s, i)), n = q.length;
      let d = `M${q[0].x} ${q[0].y}`;
      for (let i = 0, k = 0; i < n; i++) {
        const a = q[i], b = q[(i + 1) % n], c1 = [a.x + a.hx, a.y + a.hy], c2 = [b.x - b.hx, b.y - b.hy];
        d += `C${c1} ${c2} ${b.x} ${b.y}`;
        for (let j = 0; j < SEGS / n; j++, k++) {
          const t = j / (SEGS / n), m = 1 - t, w = [m * m * m, 3 * m * m * t, 3 * m * t * t, t * t * t], o = (s * SEGS + k) * 2;
          pts[o] = (w[0] * a.x + w[1] * c1[0] + w[2] * c2[0] + w[3] * b.x) * scale * v.dpr;
          pts[o + 1] = ((w[0] * a.y + w[1] * c1[1] + w[2] * c2[1] + w[3] * b.y) * scale + oy) * v.dpr;
        }
      }
      outlines[s].setAttribute('d', `${d}Z`);
      knobs.filter((k) => k.s === s).forEach(({ stem, hits, i }) => {
        const a = q[i];
        stem.setAttribute('d', `M${a.x - a.hx} ${a.y - a.hy}L${a.x + a.hx} ${a.y + a.hy}`);
        for (const h of hits) h.g.setAttribute('transform', `translate(${h.kind === 'a' ? a.x : a.x + a.hx * h.sign} ${h.kind === 'a' ? a.y : a.y + a.hy * h.sign})`);
      });
    });
  }

  v.frame = (t, dt) => {
    clock += dt;
    turn = calm.matches ? 1 : Math.min(1, turn + dt * 2.4);
    if (turn < 1) v.dirty = true;
    tilt.x = mix(tilt.x, tilt.tx, ease(5, dt));
    tilt.y = mix(tilt.y, tilt.ty, ease(5, dt));
    draw();
    const dark = isDark();
    gpu.draw(reach, field, { scale: v.pw / field.w, pts }, [], { clear: [0, 0, 0, 1] });
    gpu.draw(metal, null, { res: [v.pw, v.ph], dpr: v.dpr, t, tilt: [tilt.x, tilt.y], op, was, turn: turn * turn * (3 - 2 * turn), shade: dark ? 0.55 : 0.2, bg: hex(dark ? '#121213' : '#ffffff') }, [field], { clear: [0, 0, 0, 1] });
  };

  for (const k of knobs) for (const h of k.hits) {
    const at = (e) => { const r = svg.getBoundingClientRect(), s = W / r.width; return [(e.clientX - r.left) * s, (e.clientY - r.top - (r.height - H / s) / 2) * s]; };
    h.g.addEventListener('pointerdown', (e) => { e.preventDefault(); h.g.setPointerCapture(e.pointerId); Object.assign(k.a, sway(k.a, k.s, k.i)); touched = 1e9; root.classList.add('grabbing'); });
    h.g.addEventListener('pointermove', (e) => {
      if (!h.g.hasPointerCapture(e.pointerId)) return;
      const [x, y] = at(e);
      if (h.kind === 'a') { k.a.x = clamp(x, 10, W - 10); k.a.y = clamp(y, 10, H - 10); } else { k.a.hx = (x - k.a.x) * h.sign; k.a.hy = (y - k.a.y) * h.sign; }
      poke(v);
    });
    for (const n of ['pointerup', 'pointercancel']) h.g.addEventListener(n, () => { touched = clock; root.classList.remove('grabbing'); });
  }
  plate.addEventListener('pointermove', (e) => { const r = plate.getBoundingClientRect(); tilt.tx = ((e.clientX - r.left) / r.width) * 2 - 1; tilt.ty = ((e.clientY - r.top) / r.height) * 2 - 1; });
  ops.forEach((o, i) => o.addEventListener('click', () => { if (i === op) return; was = op; op = i; turn = 0; ops.forEach((x) => x.setAttribute('aria-checked', x === o)); poke(v); }));
  draw();
}
// ---------------------------------------------------------------------------
// The editor plate and the agent plate: real renders, with the real layers under the pointer
// ---------------------------------------------------------------------------

// Layer rectangles from the sample files, and where each screenshot's camera sits: x, y, zoom.
const STUDIO = [
  ['Desktop — Studio', 0, 0, 1200, 760], ['Top Bar', 0, 0, 1200, 52], ['Export Button', 980, 10, 88, 32], ['New Take Button', 1076, 10, 104, 32],
  ['Sidebar', 0, 52, 240, 708], ['Kyoto Rain — 04', 16, 94, 208, 36], ['Harbor Foghorn', 16, 136, 208, 36], ['Subway Line G', 16, 178, 208, 36], ['Pine Ridge Wind', 16, 220, 208, 36], ['Tape Loop Study', 16, 262, 208, 36],
  ['CH 1 · XY Stereo L', 16, 337, 208, 44], ['CH 2 · XY Stereo R', 16, 387, 208, 44], ['Storage Card', 16, 437, 208, 72],
  ['Hero — Active Session', 264, 76, 912, 204], ['Takes Header', 264, 296, 912, 28], ['Take T-04 — Cedar Eaves Rain', 264, 340, 296, 160], ['Take T-03 — Temple Bell Dusk', 572, 340, 296, 160], ['Take T-02 — Kamo River Bridge', 880, 340, 296, 160], ['Take T-01 — Morning Bamboo', 264, 512, 296, 160], ['Take T-05 — Station Turnstile', 572, 512, 296, 160], ['Take T-06 — Lantern Alley', 880, 512, 296, 160],
  ['Transport Pill', 456, 684, 528, 56], ['RecordBtn', 722, 694, 36, 36],
];
const SHOTS = {
  design: { cam: [319.3, 152, 0.6347], layers: STUDIO },
  code: { cam: [319.3, 152, 0.6347], layers: STUDIO },
  photo: { cam: [305, 98.2, 0.44], layers: [['Original — Christmas', 0, 0, 640, 768], ['car-christmas', 0, 12, 640, 648], ['Graded — Film & Curves', 688, 0, 640, 768], ['car-green', 688, 12, 640, 648], ['Editorial — Halftone', 1376, 0, 640, 768], ['car-pink', 1376, 12, 640, 648], ['Composite — Poster', 0, 832, 1200, 630], ['Display Title', 56, 1000, 560, 224], ['car-yellow', 624, 940, 520, 414]] },
  shaders: { cam: [326, 156, 0.625], layers: [...['Mesh Gradient', 'Aurora', 'Liquid Metal', 'Grain Gradient', 'Halftone', 'Chromatic Glass', 'God Rays', 'Paper Texture'].map((n, i) => [n, (i % 4) * 344, i > 3 ? 304 : 0, 320, 240]), ['Vectors & Booleans', 0, 624, 1352, 280]] },
};

function shots() {
  const plate = $('.bl-shots'), box = $('.bl-hover', plate), tag = $('span', box), arrow = $('.bl-arrow', plate);
  let mine = false, seen = false, step = 0;
  const now = () => SHOTS[$('.bl-hero input:checked').value];
  const place = (el, x, y) => { el.style.translate = `${x / 14.4}cqw ${y / 9}cqh`; };
  function show(l, cam) {
    // Slides from layer to layer, but appears in place.
    box.style.transitionProperty = box.style.opacity === '1' ? '' : 'opacity';
    box.style.opacity = l ? 1 : 0;
    if (!l) return;
    const [, x, y, w, h] = l;
    place(box, cam[0] + x * cam[2], cam[1] + y * cam[2]);
    box.style.width = `${w * cam[2] / 14.4}cqw`;
    box.style.height = `${h * cam[2] / 9}cqh`;
    tag.textContent = `${l[0]}  ${w} × ${h}`;
  }
  plate.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse') return;
    mine = true;
    plate.classList.add('mine');
    const { cam, layers } = now(), r = plate.getBoundingClientRect(), px = (e.clientX - r.left) / r.width * 1440, py = (e.clientY - r.top) / r.height * 900, x = (px - cam[0]) / cam[2], y = (py - cam[1]) / cam[2];
    const hit = px > 298 && px < 1200 && py < 838 ? layers.filter((l) => x >= l[1] && y >= l[2] && x <= l[1] + l[3] && y <= l[2] + l[4]).sort((a, b) => a[3] * a[4] - b[3] * b[4])[0] : null;
    show(hit, cam);
  });
  plate.addEventListener('pointerleave', () => { mine = false; plate.classList.remove('mine'); show(null); });
  // Nobody there: a second pointer picks its way through the layers.
  new IntersectionObserver((es) => { seen = es.at(-1).isIntersecting; }).observe(plate);
  setInterval(() => {
    if (mine || !seen || document.hidden || calm.matches) return;
    const { cam, layers } = now(), l = layers[(step += 5) % layers.length];
    place(arrow, cam[0] + (l[1] + l[3] * 0.72) * cam[2], cam[1] + (l[2] + l[4] * 0.68) * cam[2]);
    arrow.style.opacity = 1;
    setTimeout(() => { if (!mine) show(l, cam); }, 620);
  }, 2400);
  $$('.bl-hero input').forEach((i) => i.addEventListener('change', () => { show(null); arrow.style.opacity = 0; }));
}

function agents() {
  const plate = $('.bl-agent'), phone = $('.bl-phone', plate), marks = $$('.bl-phone button', plate), read = $('.bl-read', plate), [you, it] = $$('.bl-cursor', plate);
  let mine = false, seen = false, n = 1;
  function pick(m, who) {
    marks.forEach((o) => o.classList.toggle(who, o === m));
    if (who === 'on') read.innerHTML = m ? `<b>${m.textContent}</b> ${m.dataset.id}<br>${m.getAttribute('aria-label')}<br>${m.dataset.size}` : '';
  }
  const park = (c, m, fx, fy) => { c.style.translate = `${m.offsetLeft + m.offsetWidth * fx}px ${m.offsetTop + m.offsetHeight * fy}px`; };
  marks.forEach((m) => {
    m.addEventListener('pointerenter', () => pick(m, 'on'));
    m.addEventListener('focus', () => pick(m, 'on'));
  });
  phone.addEventListener('pointermove', (e) => { if (e.pointerType !== 'mouse') return; const r = phone.getBoundingClientRect(); mine = true; you.classList.add('live'); you.style.translate = `${e.clientX - r.left}px ${e.clientY - r.top}px`; });
  phone.addEventListener('pointerleave', () => { mine = false; you.classList.remove('live'); });
  new IntersectionObserver((es) => { seen = es.at(-1).isIntersecting; }).observe(plate);
  const step = () => {
    n++;
    const a = marks[(n * 3) % marks.length], b = marks[(n * 2 + 1) % marks.length];
    park(it, a, 0.66, 0.62);
    setTimeout(() => pick(a, 'it'), 560);
    if (!mine && b !== a) { park(you, b, 0.3, 0.6); setTimeout(() => { if (!mine) pick(b, 'on'); }, 560); }
  };
  setInterval(() => { if (seen && !document.hidden && !calm.matches) step(); }, 2100);
  const settle = () => { park(it, marks[3], 0.7, 0.3); pick(marks[3], 'it'); park(you, marks[1], 0.34, 0.6); pick(marks[1], 'on'); };
  settle();
  new ResizeObserver(settle).observe(phone);
}
for (const start of [hero, shots, bench, type, photo, shapes, agents]) start();
