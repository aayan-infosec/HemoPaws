// bd-img-worker.js — Thin image fetch / header-slice / createImageBitmap worker for Bleed.
// Header parsing, SHA-256, mip math, VRAM LRU, and stale-tile cancellation live in pkg/render/images.blood.
// Keeps only a tiny bounded cache of decoded full-res ImageBitmaps so tiled crops of one image decode once.
const HEADER_BYTES = 65536;
const MAX_CONCURRENT = 4;
const MAX_FULL_CACHE_ITEMS = 6;
const MAX_FULL_CACHE_BYTES = 96 * 1024 * 1024;
const MAX_FULL_BITMAP_PIXELS = 16 * 1024 * 1024;

export function createImgWorkerCore(post) {
  const blobs = new Map(), gens = new Map(), fullCache = new Map(), fullPending = new Map(), queue = [];
  const activeIds = new Set(), cancelledActive = new Set();
  let active = 0, fullBytes = 0;
  const bump = (h) => { const g = (gens.get(h) || 0) + 1; gens.set(h, g); return g; };
  const failDecode = (reqId) => { if (!cancelledActive.has(reqId)) post({ type: "decoded", reqId, bitmap: null, w: 0, h: 0 }); };
  const cacheKey = (hash, premul) => `${hash}|${premul ? "p" : "n"}`;
  const isJpegBlob = (blob) => (blob?.type || "").toLowerCase() === "image/jpeg";

  function releaseFull(entry) {
    if (!entry) return;
    entry.refs = Math.max(0, entry.refs - 1);
    if (entry.refs === 0 && entry.evicted) { entry.bmp?.close?.(); entry.bmp = null; }
  }
  function removeFullKey(key) {
    const e = fullCache.get(key);
    if (!e) return;
    fullCache.delete(key);
    fullBytes = Math.max(0, fullBytes - e.bytes);
    e.evicted = true;
    if (e.refs <= 0) { e.bmp?.close?.(); e.bmp = null; }
  }
  function removeFull(hash) {
    for (const k of [cacheKey(hash, false), cacheKey(hash, true)]) {
      removeFullKey(k);
      fullPending.delete(k);
    }
  }
  function evictFull(needBytes) {
    while (fullCache.size > 0 && (fullCache.size >= MAX_FULL_CACHE_ITEMS || fullBytes + needBytes > MAX_FULL_CACHE_BYTES)) {
      let victim = null;
      for (const [k, e] of fullCache) {
        if (e.refs <= 0) { victim = k; break; }
      }
      if (victim === null) victim = fullCache.keys().next().value;
      removeFullKey(victim);
    }
  }
  function hasHotFull(hash, premul) {
    const k = cacheKey(hash, premul);
    return fullCache.has(k) || fullPending.has(k);
  }

  async function sendHeader(hash, blob, includeBlob) {
    try {
      const buf = await blob.slice(0, HEADER_BYTES).arrayBuffer();
      if (blobs.get(hash) !== blob) return;
      const msg = { type: "header", hash, header: buf, mime: blob.type || "", size: blob.size };
      if (includeBlob) msg.blob = blob;
      post(msg, [buf]);
    } catch {
      if (blobs.get(hash) === blob) post({ type: "missing", hash });
    }
  }

  async function decodeBitmap(src, sx, sy, sw, sh, resizeOpts, premultiplyAlpha = "none", isBmp = false) {
    const call = (s, opts) => (sw > 0 && sh > 0
      ? (opts ? createImageBitmap(s, sx, sy, sw, sh, opts) : createImageBitmap(s, sx, sy, sw, sh))
      : (opts ? createImageBitmap(s, opts) : createImageBitmap(s)));
    // EXIF orientation is already baked into a cached full-res ImageBitmap, so omit imageOrientation when isBmp.
    const attempts = isBmp
      ? [
          { premultiplyAlpha, colorSpaceConversion: "none", ...resizeOpts },
          { premultiplyAlpha, ...resizeOpts },
          resizeOpts && Object.keys(resizeOpts).length ? resizeOpts : null,
        ]
      : [
          { premultiplyAlpha, colorSpaceConversion: "none", imageOrientation: "from-image", ...resizeOpts },
          { premultiplyAlpha, imageOrientation: "from-image", ...resizeOpts },
          { premultiplyAlpha, ...resizeOpts },
          resizeOpts && Object.keys(resizeOpts).length ? resizeOpts : null,
        ];
    let lastErr = null;
    for (const opts of attempts) {
      try { return await call(src, opts); } catch (e) { lastErr = e; }
    }
    if (!isBmp && src?.type) {
      const untyped = src.slice(0, src.size, "");
      try { return await call(untyped, { premultiplyAlpha, imageOrientation: "from-image", ...resizeOpts }); } catch (e) { lastErr = e; }
      try { return await call(untyped, null); } catch (e) { lastErr = e; }
    }
    throw lastErr || new Error("decode failed");
  }

  async function acquireFull(hash, blob, premul, onlyIfHot = false) {
    const key = cacheKey(hash, premul);
    const hit = fullCache.get(key);
    if (hit && hit.blob === blob && hit.bmp && !hit.evicted) {
      fullCache.delete(key); fullCache.set(key, hit);
      hit.refs++;
      return hit;
    }
    if (hit) removeFullKey(key);
    let rec = fullPending.get(key);
    if (rec && rec.blob !== blob) { fullPending.delete(key); rec = null; }
    if (!rec) {
      if (onlyIfHot) return null;
      const mode = premul ? "premultiply" : "none";
      const created = { blob, waiters: 0, promise: null };
      created.promise = (async () => {
        try {
          const bmp = await decodeBitmap(blob, 0, 0, 0, 0, {}, mode, false);
          if (blobs.get(hash) !== blob || fullPending.get(key) !== created) { bmp?.close?.(); return null; }
          const px = bmp.width * bmp.height, bytes = px * 4;
          if (px <= 0 || px > MAX_FULL_BITMAP_PIXELS || bytes > MAX_FULL_CACHE_BYTES) {
            bmp.close?.();
            return null;
          }
          evictFull(bytes);
          // Pre-reserve one ref per awaiting caller so a concurrent eviction cannot close bmp before resume.
          const entry = { bmp, blob, bytes, refs: created.waiters, evicted: false };
          fullCache.set(key, entry);
          fullBytes += bytes;
          return entry;
        } catch {
          return null;
        } finally {
          if (fullPending.get(key) === created) fullPending.delete(key);
        }
      })();
      fullPending.set(key, created);
      rec = created;
    }
    rec.waiters++;
    const entry = await rec.promise;
    if (!entry) return null;
    if (!entry.bmp || entry.blob !== blob || blobs.get(hash) !== blob) {
      releaseFull(entry);
      return null;
    }
    if (!entry.evicted && fullCache.get(key) === entry) {
      fullCache.delete(key); fullCache.set(key, entry);
    }
    return entry;
  }

  async function decodeRegion(src, hash, blob, sx, sy, sw, sh, dw, dh, isBmp, needsResize, opaque) {
    // Skip resize options on 1:1 decodes. For resized images that may carry alpha, always resample
    // in premultiplied space (from a premultiplied cached ImageBitmap or the Blob) and convert back
    // to straight alpha: both Firefox 159 and WebKit 27.2 clamp alpha to max(R, G, B, A) when
    // resizing with premultiplyAlpha: "none", and straight-alpha resampling bleeds transparent RGB.
    if (!needsResize) return decodeBitmap(src, sx, sy, sw, sh, {}, "none", isBmp);
    const rOpts = { resizeWidth: dw, resizeHeight: dh, resizeQuality: "medium" };
    if (opaque) return decodeBitmap(src, sx, sy, sw, sh, rOpts, "none", isBmp);
    const pre = await decodeBitmap(src, sx, sy, sw, sh, rOpts, "premultiply", isBmp);
    try {
      if (blobs.get(hash) !== blob) return null;
      try { return await createImageBitmap(pre, { premultiplyAlpha: "none", colorSpaceConversion: "none" }); }
      catch { return await createImageBitmap(pre, { premultiplyAlpha: "none" }); }
    } catch {
      return decodeBitmap(src, sx, sy, sw, sh, { resizeWidth: dw, resizeHeight: dh, resizeQuality: "low" }, "none", isBmp);
    } finally {
      pre.close?.();
    }
  }

  async function runDecode({ reqId, hash, sx, sy, sw, sh, dw, dh, imgW = 0, imgH = 0, isThumb = false }) {
    activeIds.add(reqId);
    try {
      const blob = blobs.get(hash);
      if (!blob) { failDecode(reqId); return; }
      const needsResize = dw > 0 && dh > 0 && (sw <= 0 || sh <= 0 || dw !== sw || dh !== sh);
      const opaque = isJpegBlob(blob);
      const wantPremul = needsResize && !opaque;
      const hasCrop = sw > 0 && sh > 0;
      const isFull = !hasCrop || isThumb || (imgW > 0 && imgH > 0 && sx === 0 && sy === 0 && sw === imgW && sh === imgH);
      const tooBig = imgW > 0 && imgH > 0 && (imgW * imgH > MAX_FULL_BITMAP_PIXELS || imgW * imgH * 4 > MAX_FULL_CACHE_BYTES);
      let bmp = null;

      // Sub-tiles populate fullCache so a tiled 1320x2868 image decodes once instead of 18x.
      // Full-image requests (thumbs, single images, coarsest 1x1 mip) only reuse an already-hot
      // entry so they never double-decode or thrash fullCache (and JPEGs keep DCT downscaling).
      if (!tooBig && (!isFull || hasHotFull(hash, wantPremul))) {
        const full = await acquireFull(hash, blob, wantPremul, isFull);
        if (full) {
          try {
            if (cancelledActive.has(reqId)) return;
            const fw = full.bmp.width, fh = full.bmp.height;
            const csx = hasCrop ? sx : 0, csy = hasCrop ? sy : 0;
            const csw = hasCrop ? sw : fw, csh = hasCrop ? sh : fh;
            if (csx >= 0 && csy >= 0 && csx + csw <= fw && csy + csh <= fh) {
              const nr = dw > 0 && dh > 0 && (dw !== csw || dh !== csh);
              if (nr === needsResize || opaque) {
                bmp = await decodeRegion(full.bmp, hash, blob, csx, csy, csw, csh, dw, dh, true, nr, opaque);
              }
            }
          } catch {
            bmp = null;
          } finally {
            releaseFull(full);
          }
        }
      }
      if (cancelledActive.has(reqId)) { bmp?.close?.(); return; }
      if (!bmp) bmp = await decodeRegion(blob, hash, blob, sx, sy, sw, sh, dw, dh, false, needsResize, opaque);
      if (cancelledActive.has(reqId)) { bmp?.close?.(); return; }
      if (!bmp || blobs.get(hash) !== blob) { bmp?.close?.(); failDecode(reqId); return; }
      post({ type: "decoded", reqId, bitmap: bmp, w: bmp.width, h: bmp.height }, [bmp]);
    } catch {
      failDecode(reqId);
    } finally {
      activeIds.delete(reqId);
      cancelledActive.delete(reqId);
      active--;
      pump();
    }
  }

  function nextQueued() {
    // 1. Prioritize newest thumbnails for immediate zero-flicker fallbacks.
    for (let i = queue.length - 1; i >= 0; i--) {
      if (queue[i].isThumb) return queue.splice(i, 1)[0];
    }
    // 2. Drain tiles whose source image is already in fullCache/fullPending (FIFO within the
    //    image so center-most tiles queued first by images.blood decode first, avoiding thrash).
    for (let i = queue.length - 1; i >= 0; i--) {
      const q = queue[i];
      if (fullCache.has(cacheKey(q.hash, false)) || fullCache.has(cacheKey(q.hash, true))
        || fullPending.has(cacheKey(q.hash, false)) || fullPending.has(cacheKey(q.hash, true))) {
        let j = i;
        while (j > 0 && queue[j - 1].hash === q.hash) j--;
        return queue.splice(j, 1)[0];
      }
    }
    // 3. LIFO across images/frames, center-first within the trailing same-hash batch.
    let j = queue.length - 1;
    const h = queue[j].hash;
    while (j > 0 && queue[j - 1].hash === h) j--;
    return queue.splice(j, 1)[0];
  }

  function pump() {
    while (active < MAX_CONCURRENT && queue.length > 0) { active++; void runDecode(nextQueued()); }
  }

  function isAllowedAssetUrl(raw) {
    if (typeof raw !== "string") return false;
    const s = raw.trim();
    if (!s || /[\x00-\x1f\x7f]/.test(s)) return false;
    if (s.startsWith("/")) return !s.startsWith("//") && !s.startsWith("/\\");
    const lo = s.toLowerCase();
    return lo.startsWith("blob:") || lo.startsWith("data:image/");
  }

  async function handleFetch(hash, url) {
    if (!hash || !isAllowedAssetUrl(url)) { if (hash) post({ type: "missing", hash }); return; }
    const cur = blobs.get(hash);
    if (cur) { await sendHeader(hash, cur, false); return; }
    const g = bump(hash);
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      if (gens.get(hash) !== g) return;
      removeFull(hash);
      blobs.set(hash, blob);
      await sendHeader(hash, blob, true);
    } catch {
      if (gens.get(hash) === g) post({ type: "missing", hash });
    }
  }

  async function handleRgba(reqId, hash, maxDim) {
    let bmp = null;
    try {
      const blob = blobs.get(hash);
      if (!blob) throw new Error("missing");
      // Canvas2D stores premultiplied pixels and getImageData() unpremultiplies;
      // WebKit treats a premultiplyAlpha:"none" ImageBitmap as premultiplied in drawImage().
      bmp = await decodeBitmap(blob, 0, 0, 0, 0, {}, "premultiply");
      const m = Math.max(bmp.width, bmp.height);
      const s = maxDim > 0 && m > maxDim ? maxDim / m : 1;
      const w = Math.max(1, Math.round(bmp.width * s)), h = Math.max(1, Math.round(bmp.height * s));
      const ctx = new OffscreenCanvas(w, h).getContext("2d", { willReadFrequently: true });
      if (!ctx) throw new Error("no 2d ctx");
      ctx.drawImage(bmp, 0, 0, w, h);
      bmp.close?.(); bmp = null;
      const buf = ctx.getImageData(0, 0, w, h).data.buffer;
      post({ type: "rgba", reqId, hash, w, h, buffer: buf }, [buf]);
    } catch {
      bmp?.close?.();
      post({ type: "rgba", reqId, hash, w: 0, h: 0, buffer: null });
    }
  }

  return function handle(msg) {
    if (!msg) return;
    switch (msg.type ?? msg.op) {
      case "put":
        if (!msg.hash || !msg.blob) return;
        bump(msg.hash); removeFull(msg.hash); blobs.set(msg.hash, msg.blob);
        void sendHeader(msg.hash, msg.blob, false);
        break;
      case "fetch": void handleFetch(msg.hash, msg.url); break;
      case "decode": queue.push(msg); pump(); break;
      case "cancel": {
        const ids = Array.isArray(msg.reqIds) ? msg.reqIds : (msg.reqId != null ? [msg.reqId] : null);
        if (!ids || !ids.length) return;
        const dead = new Set(ids);
        for (let i = queue.length - 1; i >= 0; i--) {
          if (dead.has(queue[i].reqId)) queue.splice(i, 1);
        }
        for (const id of dead) {
          if (activeIds.has(id)) cancelledActive.add(id);
        }
        break;
      }
      case "rgba": void handleRgba(msg.reqId, msg.hash, msg.maxDim || 0); break;
      case "drop":
        if (!msg.hash) return;
        bump(msg.hash); removeFull(msg.hash); blobs.delete(msg.hash);
        for (let i = queue.length - 1; i >= 0; i--) {
          if (queue[i].hash === msg.hash) failDecode(queue.splice(i, 1)[0].reqId);
        }
        break;
    }
  };
}

if (typeof WorkerGlobalScope !== "undefined" && typeof self !== "undefined" && self instanceof WorkerGlobalScope) {
  const handle = createImgWorkerCore((msg, tr) => (tr ? self.postMessage(msg, tr) : self.postMessage(msg)));
  self.addEventListener("message", (ev) => handle(ev.data));
}
