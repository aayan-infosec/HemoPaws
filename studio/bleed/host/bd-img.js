// bd-img.js — Thin main-thread wrapper over bd-img-worker.js for Bleed.
// All probing, hashing, mip pyramids, UV math, and LRU eviction live in pkg/render/images.blood.
import { createImgWorkerCore } from "./bd-img-worker.js";

function toBlob(raw) {
  if (!raw) return null;
  if (typeof Blob !== "undefined" && raw instanceof Blob) return raw;
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) return new Blob([raw]);
  return typeof raw === "object" ? toBlob(raw.blob || raw.bytes || raw.data) : null;
}

export function createImgHost({ onHeader, onDecoded, onRgba, onMissing, loadBlob, saveBlob } = {}) {
  const bitmaps = new Map(), blobs = new Map(), pending = new Map(), waiters = new Map(), rgbaDims = new Map(), waitingDecode = new Set();
  const isNonImage = (b) => !!(b?.type && !b.type.toLowerCase().startsWith("image/"));

  async function fallbackRgba(blob, maxDim) {
    if (typeof document === "undefined" || typeof Image === "undefined" || typeof URL === "undefined") return null;
    const url = URL.createObjectURL(blob);
    try {
      const el = new Image();
      el.decoding = "async";
      el.style.imageOrientation = "from-image";
      await new Promise((ok, err) => { el.onload = ok; el.onerror = err; el.src = url; });
      const nw = el.naturalWidth || el.width, nh = el.naturalHeight || el.height;
      if (!nw || !nh) return null;
      const m = Math.max(nw, nh), s = maxDim > 0 && m > maxDim ? maxDim / m : 1;
      const w = Math.max(1, Math.round(nw * s)), h = Math.max(1, Math.round(nh * s));
      const cv = document.createElement("canvas");
      cv.width = w; cv.height = h;
      const ctx = cv.getContext("2d", { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(el, 0, 0, w, h);
      return { w, h, u8: new Uint8Array(ctx.getImageData(0, 0, w, h).data.buffer) };
    } catch {
      return null;
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  let nextBmpId = 1, destroyed = false, worker = null, local = null;

  const settle = (hash, ok) => {
    const list = waiters.get(hash);
    if (!list) return;
    waiters.delete(hash);
    for (const resolve of list) resolve(ok);
  };
  const waitFor = (hash) => new Promise((resolve) => {
    let list = waiters.get(hash);
    if (!list) waiters.set(hash, (list = []));
    list.push(resolve);
  });
  const persist = (hash, blob) => { if (saveBlob) Promise.resolve(saveBlob(hash, blob)).catch(() => {}); };

  function onMsg(msg) {
    if (!msg || destroyed) { msg?.bitmap?.close?.(); return; }
    switch (msg.type) {
      case "header":
        if (!waiters.has(msg.hash) && !blobs.has(msg.hash)) return;
        if (msg.blob) { blobs.set(msg.hash, msg.blob); persist(msg.hash, msg.blob); }
        settle(msg.hash, true);
        onHeader?.(msg.hash, new Uint8Array(msg.header), msg.mime || "", msg.size || 0);
        break;
      case "missing": settle(msg.hash, false); onMissing?.(msg.hash); break;
      case "decoded":
        if (!msg.bitmap) { onDecoded?.(msg.reqId, 0, 0, 0); break; }
        {
          const id = nextBmpId;
          nextBmpId = nextBmpId >= 0xffffffff ? 1 : nextBmpId + 1;
          bitmaps.set(id, msg.bitmap);
          onDecoded?.(msg.reqId, id, msg.w, msg.h);
        }
        break;
      case "rgba": {
        if (!rgbaDims.has(msg.reqId)) break;
        const maxDim = rgbaDims.get(msg.reqId) || 8192;
        rgbaDims.delete(msg.reqId);
        if (msg.buffer) { onRgba?.(msg.reqId, msg.hash, msg.w, msg.h, new Uint8Array(msg.buffer)); break; }
        const b = blobs.get(msg.hash);
        if (!b || isNonImage(b)) { onRgba?.(msg.reqId, msg.hash, 0, 0, null); break; }
        void fallbackRgba(b, maxDim).then((res) => {
          if (destroyed) return;
          if (res) onRgba?.(msg.reqId, msg.hash, res.w, res.h, res.u8);
          else onRgba?.(msg.reqId, msg.hash, 0, 0, null);
        });
        break;
      }
    }
  }

  if (typeof Worker !== "undefined" && typeof URL !== "undefined") {
    try {
      worker = new Worker(new URL("./bd-img-worker.js", import.meta.url), { type: "module", name: "bd-img" });
      worker.addEventListener("message", (ev) => onMsg(ev.data));
    } catch { worker = null; }
  }
  const post = (msg) => {
    if (destroyed) return;
    if (worker) { worker.postMessage(msg); return; }
    if (!local) local = createImgWorkerCore((m) => queueMicrotask(() => onMsg(m)));
    local(msg);
  };

  const emitHeader = (hash, b, fallbackMime = "") => b.slice(0, 65536).arrayBuffer().then((buf) => {
    if (!destroyed && blobs.get(hash) === b) onHeader?.(hash, new Uint8Array(buf), b.type || fallbackMime || "", b.size || 0);
  }).catch(() => {});

  function putBlob(hash, blob) {
    const b = toBlob(blob);
    if (destroyed || !hash || !b) return;
    // Keep the existing Blob object for an identical content-addressed hash so an in-flight
    // worker createImageBitmap() is not aborted by a reference mismatch (blobs.get(h) !== blob).
    const prev = blobs.get(hash);
    if (prev && prev.size === b.size && (!b.type || !prev.type || prev.type === b.type)) {
      if (!isNonImage(prev)) void emitHeader(hash, prev, b.type);
      return;
    }
    blobs.set(hash, b); persist(hash, b);
    // Keep non-image blobs (e.g. .cube LUTs) in memory for sto.read/export without sending to the image worker.
    if (isNonImage(b)) return;
    post({ type: "put", hash, blob: b });
  }

  function ensure(hash, url = "") {
    if (destroyed || !hash) return Promise.resolve(false);
    if (blobs.has(hash)) return emitHeader(hash, blobs.get(hash)).then(() => true);
    if (pending.has(hash)) return pending.get(hash);
    let p = null, done = false;
    p = (async () => {
      try {
        let b = null;
        if (loadBlob) { try { b = toBlob(await loadBlob(hash)); } catch { b = null; } }
        if (destroyed || (p && pending.get(hash) !== p)) return false;
        if (blobs.has(hash)) return true;
        if (b) { blobs.set(hash, b); const d = waitFor(hash); post({ type: "put", hash, blob: b }); return await d; }
        if (url) { const d = waitFor(hash); post({ type: "fetch", hash, url }); return await d; }
        onMissing?.(hash);
        return false;
      } finally { done = true; if (p && pending.get(hash) === p) pending.delete(hash); }
    })();
    if (!done) pending.set(hash, p);
    return p;
  }

  const withBlob = (hash, url, okFn, failFn) => {
    if (blobs.has(hash)) { okFn(); return; }
    void ensure(hash, url).then((ok) => { if (!destroyed) (ok ? okFn : failFn)(); });
  };

  function decode(req) {
    if (destroyed || !req?.hash) return;
    const reqId = req.reqId ?? req.req_id;
    if (req.isRegister ?? req.is_register) { void ensure(req.hash, req.url || ""); return; }
    const msg = {
      type: "decode", reqId, hash: req.hash,
      sx: req.sx || 0, sy: req.sy || 0, sw: req.sw || 0, sh: req.sh || 0,
      dw: req.dw || 0, dh: req.dh || 0,
      imgW: req.imgW ?? req.img_w ?? 0, imgH: req.imgH ?? req.img_h ?? 0,
      isThumb: !!(req.isThumb ?? req.is_thumb),
    };
    if (blobs.has(req.hash)) { post(msg); return; }
    waitingDecode.add(reqId);
    withBlob(
      req.hash, req.url || "",
      () => { if (waitingDecode.delete(reqId)) post(msg); },
      () => { if (waitingDecode.delete(reqId)) onDecoded?.(reqId, 0, 0, 0); },
    );
  }

  function cancel(reqIds) {
    if (destroyed || !Array.isArray(reqIds) || !reqIds.length) return;
    const fwd = [];
    for (let i = 0; i < reqIds.length; i++) {
      const id = reqIds[i] >>> 0;
      if (!waitingDecode.delete(id)) fwd.push(id);
    }
    if (fwd.length) post({ type: "cancel", reqIds: fwd });
  }

  function readRgba(reqId, hash, url = "", maxDim = 8192) {
    if (destroyed || !hash) { onRgba?.(reqId, hash, 0, 0, null); return; }
    rgbaDims.set(reqId, maxDim);
    withBlob(hash, url, () => post({ type: "rgba", reqId, hash, maxDim }), () => { rgbaDims.delete(reqId); onRgba?.(reqId, hash, 0, 0, null); });
  }

  const freeBitmap = (bmpId) => { const b = bitmaps.get(bmpId); if (b) { bitmaps.delete(bmpId); b.close?.(); } };
  const getBlob = (hash) => blobs.get(hash) || null;
  const drop = (hash) => { if (!hash) return; blobs.delete(hash); pending.delete(hash); settle(hash, false); post({ type: "drop", hash }); };
  const clear = () => {
    if (destroyed) return;
    const hashes = new Set([...blobs.keys(), ...pending.keys(), ...waiters.keys()]);
    blobs.clear(); pending.clear();
    for (const h of hashes) { settle(h, false); post({ type: "drop", hash: h }); }
    rgbaDims.clear(); waitingDecode.clear();
    for (const b of bitmaps.values()) b?.close?.();
    bitmaps.clear();
  };
  const destroy = () => {
    if (destroyed) return;
    destroyed = true; worker?.terminate?.(); worker = null;
    for (const h of [...waiters.keys()]) settle(h, false);
    for (const b of bitmaps.values()) b?.close?.();
    bitmaps.clear(); blobs.clear(); pending.clear(); rgbaDims.clear(); waitingDecode.clear();
  };

  return { bitmaps, putBlob, ensure, decode, cancel, readRgba, freeBitmap, getBlob, drop, clear, destroy };
}
