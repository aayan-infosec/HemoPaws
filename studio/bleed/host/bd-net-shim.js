// bd-net-shim.js — Minimal Web-API syscall wrapper for Blood WASM transport.
// All protocol logic, framing, encoding, hashing, SAS, and auth live in Blood.

const ICE_GATHER_TIMEOUT_MS = 2500;
const WEBMCP_TOOL = "blood_design_rpc";
const DEFAULT_ICE_SERVERS = [];

// Copy synchronously so WASM linear-memory growth cannot detach or alias views.
function copyU8(src) {
  if (src instanceof Uint8Array) return new Uint8Array(src);
  if (ArrayBuffer.isView(src)) return new Uint8Array(src.buffer, src.byteOffset, src.byteLength).slice();
  return new Uint8Array(src || 0).slice();
}

function getSubtle() {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("WebCrypto (crypto.subtle) is unavailable");
  return subtle;
}

function resolveIceServers(opts) {
  if (Array.isArray(opts)) return opts;
  if (Array.isArray(opts?.iceServers)) return opts.iceServers;
  if (opts === true || opts?.stun === true || opts?.useStun === true) return DEFAULT_ICE_SERVERS;
  return [];
}

function waitForIce(pc) {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pc.removeEventListener("icegatheringstatechange", onState);
      pc.removeEventListener("icecandidate", onCand);
      resolve();
    };
    const onState = () => { if (pc.iceGatheringState === "complete") finish(); };
    const onCand = (ev) => { if (!ev.candidate || !ev.candidate.candidate) finish(); };
    const timer = setTimeout(finish, ICE_GATHER_TIMEOUT_MS);
    pc.addEventListener("icegatheringstatechange", onState);
    pc.addEventListener("icecandidate", onCand);
    if (pc.iceGatheringState === "complete") finish();
  });
}

export function createNetShim({
  onBcMsg, onWsOpen, onWsMsg, onWsClose,
  onRtcOpen, onRtcMsg, onRtcCursor, onRtcClose, onLocalAgentRpc,
} = {}) {
  let bc = null;
  const sockets = new Map();
  const keys = new Map();
  const peers = new Map();
  let agentBridge = null;
  let webMcpInstalled = false;

  // BroadcastChannel
  function bcClose() {
    if (!bc) return;
    const ch = bc;
    bc = null;
    ch.onmessage = null;
    try { ch.close(); } catch {}
  }

  function bcOpen(name) {
    bcClose();
    if (typeof BroadcastChannel !== "function") return false;
    const ch = new BroadcastChannel(String(name));
    ch.onmessage = (ev) => {
      if (bc === ch && (ev.data instanceof ArrayBuffer || ArrayBuffer.isView(ev.data))) {
        onBcMsg?.(copyU8(ev.data));
      }
    };
    bc = ch;
    return true;
  }

  function bcSend(u8) {
    if (!bc) return false;
    try { bc.postMessage(copyU8(u8)); return true; } catch { return false; }
  }

  // WebSocket handle map
  function wsClose(id, code = 1000, reason = "") {
    const ws = sockets.get(id);
    if (!ws) return;
    sockets.delete(id);
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try { ws.close(code, reason); } catch { try { ws.close(); } catch {} }
  }

  function wsOpen(id, url) {
    wsClose(id);
    if (typeof WebSocket !== "function") return false;
    let ws;
    try { ws = new WebSocket(String(url)); } catch { return false; }
    ws.binaryType = "arraybuffer";
    sockets.set(id, ws);
    ws.onopen = () => { if (sockets.get(id) === ws) onWsOpen?.(id); };
    ws.onmessage = (ev) => {
      if (sockets.get(id) !== ws) return;
      if (typeof ev.data === "string") onWsMsg?.(id, ev.data);
      else if (ev.data instanceof ArrayBuffer) onWsMsg?.(id, new Uint8Array(ev.data));
      else if (typeof Blob !== "undefined" && ev.data instanceof Blob) {
        ev.data.arrayBuffer().then((b) => {
          if (sockets.get(id) === ws) onWsMsg?.(id, new Uint8Array(b));
        }).catch(() => {});
      }
    };
    ws.onclose = (ev) => {
      if (sockets.get(id) !== ws) return;
      sockets.delete(id);
      onWsClose?.(id, ev?.code ?? 1006, ev?.reason ?? "");
    };
    ws.onerror = () => {};
    return true;
  }

  function wsSendText(id, str) {
    const ws = sockets.get(id);
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(String(str)); return true; } catch { return false; }
  }

  function wsSendBin(id, u8) {
    const ws = sockets.get(id);
    if (!ws || ws.readyState !== 1) return false;
    try { ws.send(copyU8(u8)); return true; } catch { return false; }
  }

  // WebCrypto AES-256-GCM
  async function aesImport(keyId, raw32) {
    const raw = copyU8(raw32);
    if (raw.byteLength !== 32) {
      raw.fill(0);
      throw new Error(`AES-256 key must be 32 bytes, got ${raw.byteLength}`);
    }
    try {
      const key = await getSubtle().importKey("raw", raw, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
      keys.set(keyId, key);
    } finally {
      raw.fill(0);
    }
  }

  async function aesOp(mode, keyId, iv12, aad, data) {
    const key = keys.get(keyId);
    if (!key) throw new Error(`Unknown AES key: ${keyId}`);
    const alg = { name: "AES-GCM", iv: copyU8(iv12), additionalData: copyU8(aad), tagLength: 128 };
    return new Uint8Array(await getSubtle()[mode](alg, key, copyU8(data)));
  }

  const aesEncrypt = (keyId, iv12, aad, plain) => aesOp("encrypt", keyId, iv12, aad, plain);
  const aesDecrypt = (keyId, iv12, aad, cipher) => aesOp("decrypt", keyId, iv12, aad, cipher);
  const aesDrop = (keyId) => keys.delete(keyId);

  // RTCPeerConnection + RTCDataChannel handle map
  function closePeer(id, entry, notify) {
    if (entry.closed) return;
    entry.closed = true;
    if (peers.get(id) === entry) peers.delete(id);
    if (entry.cdc) {
      entry.cdc.onopen = entry.cdc.onmessage = entry.cdc.onclose = null;
      try { entry.cdc.close(); } catch {}
    }
    if (entry.dc) {
      entry.dc.onopen = entry.dc.onmessage = entry.dc.onclose = null;
      try { entry.dc.close(); } catch {}
    }
    entry.pc.onconnectionstatechange = entry.pc.ondatachannel = null;
    try { entry.pc.close(); } catch {}
    if (notify) onRtcClose?.(id);
  }

  function bindChannel(id, entry, dc) {
    entry.dc = dc;
    dc.binaryType = "arraybuffer";
    const fireOpen = () => { if (!entry.closed && !entry.opened && peers.get(id) === entry) { entry.opened = true; onRtcOpen?.(id); } };
    dc.onopen = fireOpen;
    dc.onmessage = (ev) => {
      if (!entry.closed && peers.get(id) === entry && (ev.data instanceof ArrayBuffer || ArrayBuffer.isView(ev.data))) {
        onRtcMsg?.(id, copyU8(ev.data));
      }
    };
    dc.onclose = () => closePeer(id, entry, true);
    if (dc.readyState === "open") queueMicrotask(fireOpen);
  }

  function bindCursorChannel(id, entry, dc) {
    entry.cdc = dc;
    dc.binaryType = "arraybuffer";
    dc.onmessage = (ev) => {
      if (!entry.closed && peers.get(id) === entry && (ev.data instanceof ArrayBuffer || ArrayBuffer.isView(ev.data))) {
        onRtcCursor?.(id, copyU8(ev.data));
      }
    };
    dc.onclose = () => { if (entry.cdc === dc) entry.cdc = null; };
  }

  function makePeer(id, iceOpts, isOfferer) {
    rtcClose(id);
    if (typeof RTCPeerConnection !== "function") throw new Error("RTCPeerConnection is unavailable");
    const pc = new RTCPeerConnection({ iceServers: resolveIceServers(iceOpts) });
    const entry = { pc, dc: null, cdc: null, closed: false, opened: false };
    peers.set(id, entry);
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed" || pc.connectionState === "closed") closePeer(id, entry, true);
    };
    pc.ondatachannel = (ev) => {
      ev.channel.binaryType = "arraybuffer";
      if (ev.channel.label === "cursors") bindCursorChannel(id, entry, ev.channel);
      else if (!entry.dc || entry.dc.readyState === "closed") bindChannel(id, entry, ev.channel);
    };
    if (isOfferer) {
      bindChannel(id, entry, pc.createDataChannel("bd-sync", { ordered: true }));
      bindCursorChannel(id, entry, pc.createDataChannel("cursors", { ordered: false, maxRetransmits: 0 }));
    }
    return entry;
  }

  async function rtcCreateOffer(id, iceOpts) {
    const entry = makePeer(id, iceOpts, true);
    try {
      const gathered = waitForIce(entry.pc);
      await entry.pc.setLocalDescription(await entry.pc.createOffer());
      await gathered;
      return entry.closed ? "" : (entry.pc.localDescription?.sdp ?? "");
    } catch (err) { closePeer(id, entry, false); throw err; }
  }

  async function rtcAcceptOffer(id, sdp, iceOpts) {
    const entry = makePeer(id, iceOpts, false);
    try {
      await entry.pc.setRemoteDescription({ type: "offer", sdp: String(sdp) });
      const gathered = waitForIce(entry.pc);
      await entry.pc.setLocalDescription(await entry.pc.createAnswer());
      await gathered;
      return entry.closed ? "" : (entry.pc.localDescription?.sdp ?? "");
    } catch (err) { closePeer(id, entry, false); throw err; }
  }

  async function rtcAcceptAnswer(id, sdp) {
    const entry = peers.get(id);
    if (!entry || entry.closed) throw new Error(`Unknown RTC peer: ${id}`);
    await entry.pc.setRemoteDescription({ type: "answer", sdp: String(sdp) });
  }

  function rtcSend(id, u8) {
    const entry = peers.get(id);
    if (!entry || entry.closed || entry.dc?.readyState !== "open") return false;
    try { entry.dc.send(copyU8(u8)); return true; } catch { return false; }
  }

  function rtcSendCursor(id, u8) {
    const entry = peers.get(id);
    if (!entry || entry.closed) return false;
    const ch = entry.cdc?.readyState === "open" ? entry.cdc : (entry.dc?.readyState === "open" ? entry.dc : null);
    if (!ch) return false;
    try { ch.send(copyU8(u8)); return true; } catch { return false; }
  }

  function rtcClose(id) {
    const entry = peers.get(id);
    if (entry) closePeer(id, entry, false);
  }

  // window.__bdAgent + WebMCP bridge (Blood verifies token, scope, and TTL)
  const forward = (token, req) => onLocalAgentRpc?.(token, req);
  if (typeof window !== "undefined") {
    agentBridge = Object.freeze({ rpc: forward, mcp: forward });
    try { Object.defineProperty(window, "__bdAgent", { value: agentBridge, writable: false, configurable: true }); } catch {}
  }
  const mc = typeof navigator !== "undefined" ? navigator.modelContext : null;
  if (typeof mc?.registerTool === "function") {
    try {
      mc.registerTool({
        name: WEBMCP_TOOL,
        description: "Execute a Bleed RPC command against the live document.",
        inputSchema: { type: "object", properties: { token: { type: "string" }, cmd: { type: "string" }, params: { type: "object" } }, required: ["token", "cmd"] },
        execute: ({ token, ...req } = {}) => forward(token, req),
      });
      webMcpInstalled = true;
    } catch {}
  }

  function destroy() {
    bcClose();
    for (const id of Array.from(sockets.keys())) wsClose(id);
    for (const id of Array.from(peers.keys())) rtcClose(id);
    keys.clear();
    if (webMcpInstalled) {
      webMcpInstalled = false;
      try { navigator.modelContext?.unregisterTool?.(WEBMCP_TOOL); } catch {}
    }
    if (agentBridge && typeof window !== "undefined" && window.__bdAgent === agentBridge) {
      try { delete window.__bdAgent; } catch {}
    }
  }

  return {
    bcOpen, bcSend, bcClose,
    wsOpen, wsSendText, wsSendBin, wsClose,
    aesImport, aesEncrypt, aesDecrypt, aesDrop,
    rtcCreateOffer, rtcAcceptOffer, rtcAcceptAnswer, rtcSend, rtcSendCursor, rtcClose,
    destroy,
  };
}
