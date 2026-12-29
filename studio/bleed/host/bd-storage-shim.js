// Thin Web-API storage syscall wrapper for Bleed (OPFS -> IDB -> Map, FSAA, locks).
// All path safety, library JSON, hashing, and save planning live in pkg/codec/storage.blood.
const IDB_FILES = "bd-opfs-fallback-v1", IDB_FILES_STORE = "files";
const IDB_HANDLES = "bd-handles", IDB_HANDLES_STORE = "handles";
const PEER_LS = "bd.peer_id.v1", PEER_SS = "bd.tab_peer_id.v1";
const enc = new TextEncoder();
const hasWin = () => typeof window !== "undefined";
const hasDoc = () => typeof document !== "undefined";
const hasIdb = () => { try { return typeof indexedDB !== "undefined" && !!indexedDB; } catch { return false; } };
const isMissing = (e) => e && (e.name === "NotFoundError" || e.name === "TypeMismatchError");
const split = (p) => { const a = String(p).split("/").filter(Boolean); return [a.slice(0, -1), a.at(-1)]; };
const toU8 = (v) => typeof v === "string" ? enc.encode(v) : v instanceof Uint8Array ? v : new Uint8Array(v);
const reqP = (r) => new Promise((ok, err) => { r.onsuccess = () => ok(r.result); r.onerror = () => err(r.error); });
const txP = (t) => new Promise((ok, err) => { t.oncomplete = () => ok(); t.onerror = () => err(t.error); t.onabort = () => err(t.error || new Error("IDB aborted")); });
const storeGet = (k, ss) => { try { return (ss ? sessionStorage : localStorage).getItem(k); } catch { return null; } };
const storeSet = (k, v, ss) => { try { (ss ? sessionStorage : localStorage).setItem(k, v); } catch {} };
const cmpPath = (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);

const openIdb = (name, store, keyPath) => new Promise((ok, err) => {
  const r = indexedDB.open(name, 1);
  r.onupgradeneeded = () => { if (!r.result.objectStoreNames.contains(store)) r.result.createObjectStore(store, keyPath ? { keyPath } : undefined); };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => err(r.error);
});

async function subdir(root, parts, create) {
  let d = root;
  for (const p of parts) d = await d.getDirectoryHandle(p, { create });
  return d;
}

async function writeHandle(root, relPath, u8) {
  const [dirs, name] = split(relPath);
  const w = await (await (await subdir(root, dirs, true)).getFileHandle(name, { create: true })).createWritable({ keepExistingData: false });
  try { await w.write(u8); await w.close(); } catch (e) { try { await w.abort(); } catch {} throw e; }
}

async function makeOpfs() {
  if (typeof navigator === "undefined" || !navigator.storage?.getDirectory) return null;
  const root = await navigator.storage.getDirectory();
  const probe = ".bd-probe-" + Math.random().toString(36).slice(2, 10);
  const ph = await root.getFileHandle(probe, { create: true });
  try {
    if (typeof ph.createWritable !== "function") throw new Error("no createWritable");
    const w = await ph.createWritable({ keepExistingData: false });
    await w.write(new Uint8Array([1])); await w.close();
  } finally { try { await root.removeEntry(probe); } catch {} }
  const tryOp = async (fn, fallback) => { try { return await fn(); } catch (e) { if (isMissing(e)) return fallback; throw e; } };
  return {
    kind: "opfs",
    read: (p) => tryOp(async () => { const [d, n] = split(p); return new Uint8Array(await (await (await (await subdir(root, d, false)).getFileHandle(n)).getFile()).arrayBuffer()); }, null),
    write: (p, u8) => writeHandle(root, p, u8),
    remove: (p) => tryOp(async () => { const [d, n] = split(p); await (await subdir(root, d, false)).removeEntry(n, { recursive: true }); }, undefined),
    exists: (p) => tryOp(async () => { const [d, n] = split(p); await (await subdir(root, d, false)).getFileHandle(n); return true; }, false),
    list: (dir) => tryOp(async () => { const out = []; for await (const [k] of (await subdir(root, String(dir || "").split("/").filter(Boolean), false)).entries()) out.push(k); return out.sort(); }, []),
    close() {},
  };
}

function listPrefix(keys, dir) {
  const pre = dir ? String(dir).replace(/\/+$/, "") + "/" : "", out = new Set();
  for (const k of keys) if (typeof k === "string" && k.startsWith(pre)) { const r = k.slice(pre.length); if (r) out.add(r.split("/")[0]); }
  return [...out].sort();
}

async function makeIdb() {
  if (!hasIdb()) return null;
  const db = await openIdb(IDB_FILES, IDB_FILES_STORE);
  const run = (mode, fn) => { const tx = db.transaction(IDB_FILES_STORE, mode); return fn(tx.objectStore(IDB_FILES_STORE), tx); };
  return {
    kind: "idb",
    async read(p) { const v = await run("readonly", (s) => reqP(s.get(p))); return v == null ? null : new Uint8Array(v instanceof ArrayBuffer ? v : v.buffer, v.byteOffset || 0, v.byteLength).slice(); },
    write: (p, u8) => run("readwrite", (s, tx) => { s.put(u8.slice(), p); return txP(tx); }),
    remove: (p) => run("readwrite", (s, tx) => { s.delete(p); return txP(tx); }),
    exists: async (p) => (await run("readonly", (s) => reqP(s.getKey(p)))) !== undefined,
    list: async (dir) => listPrefix(await run("readonly", (s) => reqP(s.getAllKeys())), dir),
    close() { try { db.close(); } catch {} },
  };
}

function makeMem() {
  const m = new Map();
  return {
    kind: "memory",
    read: async (p) => m.has(p) ? m.get(p).slice() : null,
    write: async (p, u8) => { m.set(p, u8.slice()); },
    remove: async (p) => { m.delete(p); },
    exists: async (p) => m.has(p),
    list: async (dir) => listPrefix(m.keys(), dir),
    close() { m.clear(); },
  };
}

const OWNED_TOP = new Set([
  "project.bd.json", "project.bleed.json", "tokens.json",
  "styles.json", "comments.jsonl", "rules.json", "surfaces.json",
]);
const OWNED_DIRS = new Set(["pages", "tiles", "assets"]);
const OWNED_ASSET_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "avif", "svg", "bmp", "cube"]);
const SAFE_TILE_RE = /^[0-9A-Za-z_-]{1,120}$/;
const SAFE_KEY_RE = /^[0-9A-Za-z_-][0-9A-Za-z._-]{0,119}$/;

function isBleedOwnedRelPath(p) {
  if (typeof p !== "string" || !p || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return false;
  for (let i = 0; i < p.length; i++) {
    const c = p.charCodeAt(i);
    if (c < 0x20 || c === 0x7f || c === 0x5c) return false;
  }
  if (OWNED_TOP.has(p)) return true;
  const parts = p.split("/");
  if (parts.length !== 2) return false;
  const [dir, base] = parts;
  if (!base || base === "." || base === ".." || base.startsWith(".") || base.toLowerCase() === ".git") return false;
  if (dir === "pages") return base.length > 6 && base.endsWith(".jsonl");
  if (dir === "tiles") return base.endsWith(".bdt") && SAFE_TILE_RE.test(base.slice(0, -4));
  if (dir === "assets") {
    const dot = base.lastIndexOf(".");
    if (dot <= 0 || dot + 1 >= base.length) return false;
    return SAFE_KEY_RE.test(base.slice(0, dot)) && OWNED_ASSET_EXTS.has(base.slice(dot + 1));
  }
  return false;
}

async function walkDir(handle, prefix, out) {
  for await (const [name, h] of handle.entries()) {
    if (!name || name === "." || name === ".." || name.startsWith(".")) continue;
    if (prefix === "") {
      if (h.kind === "directory") {
        if (OWNED_DIRS.has(name)) await walkDir(h, name, out);
      } else if (h.kind === "file" && OWNED_TOP.has(name)) {
        out.push([name, h]);
      }
    } else if (h.kind === "file") {
      const path = `${prefix}/${name}`;
      if (isBleedOwnedRelPath(path)) out.push([path, h]);
    }
  }
}

function mintHex() {
  const b = new Uint8Array(8);
  if (typeof crypto !== "undefined" && crypto.getRandomValues) crypto.getRandomValues(b);
  else for (let i = 0; i < 8; i++) b[i] = (Math.random() * 256) | 0;
  if ((b[0] & 0xf0) === 0) b[0] |= 0x10;
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function createStorageShim({ onDirChanged } = {}) {
  let backend = null, backendP = null, handlesP = null, persisted = false;
  let watchTimer = null, releasePeer = null, peerP = null;
  const dirs = new Map();

  const getBackend = () => backendP || (backendP = (async () => {
    try { backend = await makeOpfs(); } catch {}
    if (!backend) { try { backend = await makeIdb(); } catch {} }
    return (backend ||= makeMem());
  })());

  const getHandlesDb = () => !hasIdb() ? Promise.resolve(null) : (handlesP ||= openIdb(IDB_HANDLES, IDB_HANDLES_STORE, "projectId").catch(() => null));
  async function withHandles(mode, fn) {
    const db = await getHandlesDb();
    if (!db) return null;
    try { const tx = db.transaction(IDB_HANDLES_STORE, mode); return await fn(tx.objectStore(IDB_HANDLES_STORE), tx); } catch { return null; }
  }

  async function statHandle(handle) {
    const pairs = [], out = [];
    await walkDir(handle, "", pairs);
    for (const [path, fh] of pairs.sort(cmpPath)) {
      try { const f = await fh.getFile(); out.push({ path, mtime: f.lastModified, size: f.size }); }
      catch (e) { if (!isMissing(e)) throw e; }
    }
    return out;
  }
  const sigOf = (stats) => stats.map((s) => `${s.path}:${s.mtime}:${s.size}`).join("\n");

  async function pollDirs() {
    if (!onDirChanged || (hasDoc() && document.visibilityState === "hidden")) return;
    for (const [id, ent] of dirs) {
      if (ent.writing || ent.busy) continue;
      ent.busy = true;
      try { const sig = sigOf(await statHandle(ent.handle)); if (dirs.get(id) === ent && ent.sig !== null && sig !== ent.sig) onDirChanged(id); ent.sig = sig; }
      catch {} finally { ent.busy = false; }
    }
  }
  function syncWatcher() {
    const want = !!onDirChanged && dirs.size > 0;
    if (want && !watchTimer) {
      watchTimer = setInterval(pollDirs, 3000); watchTimer.unref?.();
      if (hasWin()) window.addEventListener("focus", pollDirs);
      if (hasDoc()) document.addEventListener("visibilitychange", pollDirs);
    } else if (!want && watchTimer) {
      clearInterval(watchTimer); watchTimer = null;
      if (hasWin()) window.removeEventListener("focus", pollDirs);
      if (hasDoc()) document.removeEventListener("visibilitychange", pollDirs);
    }
  }

  const supportsFsaa = () => hasWin() && typeof window.showDirectoryPicker === "function";
  const tryLock = (id) => new Promise((ok) => {
    const locks = typeof navigator !== "undefined" ? navigator.locks : null;
    if (!locks?.request) return ok(true);
    let done = false;
    locks.request(`bd-peer-${id}`, { mode: "exclusive", ifAvailable: true }, (lock) => {
      if (!lock) { done = true; return ok(false); }
      return new Promise((rel) => { releasePeer = () => { releasePeer = null; rel(); }; done = true; ok(true); });
    }).catch(() => { if (!done) ok(false); });
  });

  return {
    get kind() { return backend?.kind ?? null; },
    read: async (relPath) => (await getBackend()).read(relPath),
    async write(relPath, u8OrStr) {
      if (!persisted) { persisted = true; try { navigator?.storage?.persist?.(); } catch {} }
      return (await getBackend()).write(relPath, toU8(u8OrStr));
    },
    remove: async (relPath) => (await getBackend()).remove(relPath),
    exists: async (relPath) => (await getBackend()).exists(relPath),
    list: async (relDir) => (await getBackend()).list(relDir),
    supportsFsaa,
    async pickDir(projectId) {
      if (!supportsFsaa()) return null;
      let handle;
      try { handle = await window.showDirectoryPicker({ mode: "readwrite", id: "blood-design-project" }); }
      catch (e) { if (e?.name === "AbortError") return null; throw e; }
      // Persist first and install right before resolving so an in-flight read/write of the
      // previous folder cannot cross into the new handle while IndexedDB settles.
      await withHandles("readwrite", (s, tx) => { s.put({ projectId, handle, name: handle.name || "", linkedMs: Date.now() }); return txP(tx); });
      dirs.set(projectId, { handle, sig: null, writing: 0, busy: false });
      syncWatcher();
      return { name: handle.name || "" };
    },
    async reconnectDir(projectId, request = true) {
      const handle = dirs.get(projectId)?.handle || (await withHandles("readonly", (s) => reqP(s.get(projectId))))?.handle;
      if (!handle) return null;
      let perm = handle.queryPermission ? await handle.queryPermission({ mode: "readwrite" }).catch(() => "denied") : "granted";
      if (perm !== "granted" && request && handle.requestPermission) perm = await handle.requestPermission({ mode: "readwrite" }).catch(() => "denied");
      if (perm !== "granted") return null;
      if (!dirs.has(projectId)) dirs.set(projectId, { handle, sig: null, writing: 0, busy: false });
      syncWatcher();
      return { name: handle.name || "" };
    },
    async unlinkDir(projectId) { dirs.delete(projectId); await withHandles("readwrite", (s, tx) => { s.delete(projectId); return txP(tx); }); syncWatcher(); },
    detachAllDirs() { dirs.clear(); syncWatcher(); },
    async dirWrite(projectId, writes = [], deletes = []) {
      const ent = dirs.get(projectId);
      if (!ent) throw new Error(`No linked directory for ${projectId}`);
      ent.writing++;
      try {
        for (const w of writes) {
          if (!isBleedOwnedRelPath(w?.path)) continue;
          await writeHandle(ent.handle, w.path, toU8(w.is_bin ? w.bytes : (w.text ?? w.bytes ?? "")));
        }
        for (const p of deletes) {
          if (!isBleedOwnedRelPath(p)) continue;
          const [ds, n] = split(p);
          try { await (await subdir(ent.handle, ds, false)).removeEntry(n); } catch (e) { if (!isMissing(e)) throw e; }
        }
        ent.sig = sigOf(await statHandle(ent.handle));
      } finally { ent.writing--; }
    },
    async dirReadAll(projectId) {
      const ent = dirs.get(projectId);
      if (!ent) return [];
      const pairs = [], out = [], stats = [];
      await walkDir(ent.handle, "", pairs);
      for (const [path, fh] of pairs.sort(cmpPath)) {
        try { const f = await fh.getFile(); out.push({ path, bytes: new Uint8Array(await f.arrayBuffer()), mtime: f.lastModified }); stats.push({ path, mtime: f.lastModified, size: f.size }); }
        catch (e) { if (!isMissing(e)) throw e; }
      }
      if (dirs.get(projectId) !== ent) throw new Error("Linked directory changed during read");
      ent.sig = sigOf(stats);
      return out;
    },
    dirStat: async (projectId) => dirs.has(projectId) ? statHandle(dirs.get(projectId).handle) : [],
    pickFiles(accept = "", multiple = false, directory = false) {
      if (!hasDoc() || !document.body) return Promise.resolve([]);
      return new Promise((ok) => {
        const inp = Object.assign(document.createElement("input"), { type: "file", accept, multiple: !!(multiple || directory) });
        inp.style.display = "none";
        if (directory) { inp.webkitdirectory = true; inp.setAttribute("webkitdirectory", ""); }
        let done = false, t = null;
        const finish = (fs) => { if (done) return; done = true; clearTimeout(t); if (hasWin()) window.removeEventListener("focus", onF); inp.remove(); ok(fs); };
        const onF = () => { t = setTimeout(() => finish([...(inp.files || [])]), 500); };
        inp.addEventListener("change", () => finish([...(inp.files || [])]), { once: true });
        inp.addEventListener("cancel", () => finish([]), { once: true });
        if (hasWin()) window.addEventListener("focus", onF, { once: true });
        document.body.appendChild(inp); inp.click();
      });
    },
    download(name, bytesOrBlob, mime = "application/octet-stream") {
      if (!hasDoc() || !document.body || typeof URL === "undefined") return;
      const blob = typeof Blob !== "undefined" && bytesOrBlob instanceof Blob ? bytesOrBlob : new Blob([bytesOrBlob], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = Object.assign(document.createElement("a"), { href: url, download: String(name || "download") });
      a.style.display = "none"; document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 30000);
    },
    // Mint a fresh 64-bit peer ID per page load so CRDT local_seq (reset to 0 on reload)
    // can never collide with pre-reload sequences or require trusting remote self-watermarks.
    getPeerSlot: (randHex) => peerP || (peerP = (async () => {
      if (randHex && await tryLock(randHex)) return randHex;
      for (let i = 0; i < 16; i++) { const c = mintHex(); if (await tryLock(c) || i === 15) return c; }
      return mintHex();
    })()),
    destroy() { dirs.clear(); syncWatcher(); releasePeer?.(); backend?.close(); handlesP?.then((db) => { try { db?.close(); } catch {} }); },
  };
}
