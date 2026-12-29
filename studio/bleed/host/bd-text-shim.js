// bd-text-shim.js — thin Web-API syscall trampoline for pkg/render/text.blood.
// Zero wrapping, CSS parsing, URL resolution, UTF-16 mapping, or LRU caching.
// Also registers FontFace aliases with `featureSettings` so OpenType features (e.g. `tnum`)
// work on Canvas2D / OffscreenCanvas in browsers lacking `ctx.fontFeatureSettings`.

const cleanFamily = (s) => String(s || "").trim().replace(/^(['"])(.*)\1$/, "$2").trim();
const OT_ALIAS_MARK = "__bd_ot_";

const BUNDLED_FONT_SOURCES = new Map([
  ["inter variable", [
    { src: 'url("/fonts/InterVariable.woff2") format("woff2"), url("/fonts/InterVariable.ttf") format("truetype")', weight: "100 900", style: "normal", unicodeRange: "" },
    { src: 'url("/fonts/InterVariable-Italic.woff2") format("woff2"), url("/fonts/InterVariable-Italic.ttf") format("truetype")', weight: "100 900", style: "italic", unicodeRange: "" },
  ]],
  ["jetbrains mono", [
    { src: 'url("/fonts/JetBrainsMono-Variable.woff2") format("woff2")', weight: "100 800", style: "normal", unicodeRange: "" },
  ]],
]);

/// Normalizes an `open_type` tag list (e.g. `"tnum"`, `"liga,tnum"`, `'"tnum" 1, -liga'`)
/// into `{ css: '"liga" 1, "tnum" 1', slug: 'liga1_tnum1' }`, or `null` when empty/invalid.
export function normalizeFeatureSettings(raw) {
  const txt = String(raw || "").trim();
  if (!txt) return null;
  const items = [];
  for (const seg of txt.split(/[,_]/)) {
    const s = seg.trim();
    if (!s) continue;
    const m = /^["']?([a-zA-Z0-9]{4})["']?\s+(on|off|\d+)$/i.exec(s);
    if (m) items.push(`${m[1]}=${m[2]}`);
    else for (const p of s.split(/\s+/)) if (p) items.push(p);
  }
  const map = new Map();
  for (const part of items) {
    let on = true, tok = part.replace(/["']/g, "");
    if (tok.startsWith("-")) { on = false; tok = tok.slice(1); }
    else if (tok.startsWith("+")) { tok = tok.slice(1); }
    const eq = tok.indexOf("=");
    let val = on ? 1 : 0;
    if (eq > 0) {
      const rhs = tok.slice(eq + 1).toLowerCase();
      tok = tok.slice(0, eq);
      val = rhs === "off" || rhs === "0" ? 0 : (Number.parseInt(rhs, 10) || 1);
    }
    const tag = tok.toLowerCase();
    if (!/^[a-z0-9]{4}$/.test(tag)) continue;
    map.set(tag, val);
  }
  if (!map.size) return null;
  const entries = [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return {
    css: entries.map(([k, v]) => `"${k}" ${v}`).join(", "),
    slug: entries.map(([k, v]) => (v === 1 ? k : `${k}=${v}`)).join("_"),
  };
}

function splitFontCss(fontCss) {
  const s = String(fontCss || "");
  const m = /^(.+?\b\d+(?:\.\d+)?px(?:\s*\/\s*[^\s]+)?\s+)(.+)$/i.exec(s);
  if (!m) return null;
  const prefix = m[1], list = m[2];
  let first = "", rest = "";
  if (list[0] === '"' || list[0] === "'") {
    const q = list[0];
    let i = 1;
    while (i < list.length) {
      if (list[i] === "\\") { i += 2; continue; }
      if (list[i] === q) break;
      i++;
    }
    first = list.slice(1, i);
    const comma = list.indexOf(",", i + 1);
    rest = comma >= 0 ? list.slice(comma + 1).trim() : "";
  } else {
    const comma = list.indexOf(",");
    first = (comma >= 0 ? list.slice(0, comma) : list).trim();
    rest = comma >= 0 ? list.slice(comma + 1).trim() : "";
  }
  return { prefix, first: cleanFamily(first), rest, list };
}

function makeMeasureCanvas() {
  if (typeof document !== "undefined" && document.createElement) {
    const c = document.createElement("canvas");
    c.width = c.height = 4;
    return c;
  }
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(4, 4);
  return null;
}

export function createTextShim({ onFontLoaded, onTextEdit } = {}) {
  let mcanvas = makeMeasureCanvas();
  let mctx = mcanvas ? mcanvas.getContext("2d") : null;
  const hasLs = Boolean(mctx && "letterSpacing" in mctx);
  const hasCtxFeat = Boolean(mctx && "fontFeatureSettings" in mctx);
  let lastFont = "", lastLs = NaN, lastFeat = "";
  let mspan = null;
  let ta = null, open = false, composing = false, armed = false, armTimer = 0;
  const addedFaces = new WeakSet();
  const fontSources = new Map(); // lower(family) -> Array<{ src, weight, style, unicodeRange }>
  const aliasState = new Map();  // aliasFamily -> "loading" | "loaded" | "failed"
  const aliasNotify = new Set(); // aliases whose completion should trigger onFontLoaded
  let scannedSheets = false;

  const recordSource = (family, src, weight, style, unicodeRange) => {
    const key = cleanFamily(family).toLowerCase();
    if (!key || !src) return;
    let arr = fontSources.get(key);
    if (!arr) { arr = []; fontSources.set(key, arr); }
    const w = String(weight || "400"), st = String(style || "normal"), ur = String(unicodeRange || "");
    if (!arr.some((e) => e.weight === w && e.style === st && e.unicodeRange === ur && e.src === src)) {
      arr.push({ src, weight: w, style: st, unicodeRange: ur });
    }
  };

  const scanStylesheetSources = () => {
    if (scannedSheets || typeof document === "undefined" || !document.styleSheets) return;
    scannedSheets = true;
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = sheet.cssRules; } catch { continue; }
      if (!rules) continue;
      for (const r of rules) {
        if (!r || r.type !== 5 || !r.style) continue; // CSSFontFaceRule
        const fam = cleanFamily(r.style.getPropertyValue("font-family"));
        const src = r.style.getPropertyValue("src");
        if (!fam || !src || fam.includes(OT_ALIAS_MARK)) continue;
        recordSource(
          fam,
          src,
          r.style.getPropertyValue("font-weight") || "400",
          r.style.getPropertyValue("font-style") || "normal",
          r.style.getPropertyValue("unicode-range") || "",
        );
      }
    }
  };

  const lookupSources = (family) => {
    scanStylesheetSources();
    const key = cleanFamily(family).toLowerCase();
    const canonical = key === "inter" ? "inter variable" : key;
    return fontSources.get(key) || fontSources.get(canonical) || BUNDLED_FONT_SOURCES.get(canonical) || null;
  };

  const resetMeasureFont = () => {
    if (mctx) {
      mctx.font = "10px sans-serif";
      if (hasCtxFeat) mctx.fontFeatureSettings = "normal";
    }
    lastFont = "";
    lastLs = NaN;
    lastFeat = "";
  };

  const notifyBaseLoaded = (baseFam, weight, style) => {
    onFontLoaded?.(baseFam, weight, style, true);
    if (baseFam.toLowerCase() === "inter variable") {
      onFontLoaded?.("Inter", weight, style, true);
    }
  };

  /// Registers and loads a `FontFace` alias carrying `featureSettings` for `family`.
  /// Returns `{ alias, status }` where `status` is `"loaded" | "loading" | "failed"`.
  function ensureFeatureFont(family, rawFeatures, explicitAlias = "", notify = true) {
    const baseFam = cleanFamily(family);
    const norm = normalizeFeatureSettings(rawFeatures);
    if (!baseFam || !norm || typeof FontFace === "undefined" || typeof document === "undefined" || !document.fonts) {
      return { alias: "", status: "failed", css: "" };
    }
    const alias = explicitAlias || `${baseFam}${OT_ALIAS_MARK}${norm.slug}`;
    const cur = aliasState.get(alias);
    if (cur) {
      if (cur === "loading" && notify) aliasNotify.add(alias);
      return { alias, status: cur, css: norm.css };
    }
    const srcs = lookupSources(baseFam);
    if (!srcs || !srcs.length) {
      return { alias, status: "failed", css: norm.css };
    }
    aliasState.set(alias, "loading");
    if (notify) aliasNotify.add(alias);
    const loads = srcs.map(async (entry) => {
      const desc = { weight: entry.weight, style: entry.style, featureSettings: norm.css };
      if (entry.unicodeRange) desc.unicodeRange = entry.unicodeRange;
      const face = new FontFace(alias, entry.src, desc);
      addedFaces.add(face);
      await face.load();
      document.fonts.add(face);
      return entry;
    });
    Promise.allSettled(loads).then((res) => {
      const ok = res.find((r) => r.status === "fulfilled");
      const shouldNotify = aliasNotify.delete(alias);
      if (ok) {
        aliasState.set(alias, "loaded");
        resetMeasureFont();
        if (shouldNotify) notifyBaseLoaded(baseFam, ok.value.weight, ok.value.style);
      } else {
        aliasState.set(alias, "failed");
      }
    });
    return { alias, status: "loading", css: norm.css };
  }

  /// Rewrites a CSS `font` shorthand to prepend (or strip) the `featureSettings` `FontFace` alias.
  function resolveFeatureFont(fontCss, rawFeatures) {
    const parsed = splitFontCss(fontCss);
    if (!parsed || !parsed.first) return fontCss;
    const markIdx = parsed.first.indexOf(OT_ALIAS_MARK);
    const baseFam = markIdx >= 0 ? parsed.first.slice(0, markIdx) : parsed.first;
    const baseList = markIdx >= 0 ? (parsed.rest || JSON.stringify(baseFam)) : parsed.list;
    const norm = normalizeFeatureSettings(rawFeatures);
    if (!norm) return `${parsed.prefix}${baseList}`;
    const info = ensureFeatureFont(baseFam, rawFeatures);
    if (!info.alias || info.status === "failed") return `${parsed.prefix}${baseList}`;
    return `${parsed.prefix}${JSON.stringify(info.alias)}, ${baseList}`;
  }

  function measureSpanWidth(baseFontCss, featCss, text, ls) {
    if (typeof document === "undefined" || !document.body || !document.createElement) return NaN;
    if (!mspan) {
      mspan = document.createElement("span");
      mspan.setAttribute("aria-hidden", "true");
      Object.assign(mspan.style, {
        position: "fixed", left: "-100000px", top: "-100000px", visibility: "hidden",
        pointerEvents: "none", whiteSpace: "pre", margin: "0", padding: "0", border: "0",
      });
      document.body.appendChild(mspan);
    }
    mspan.style.font = baseFontCss;
    mspan.style.fontFeatureSettings = featCss || "normal";
    mspan.style.letterSpacing = `${ls}px`;
    mspan.textContent = text || "";
    const w = mspan.getBoundingClientRect().width;
    return Number.isFinite(w) ? w : NaN;
  }

  const onFontsDone = (ev) => {
    resetMeasureFont();
    const faces = ev?.fontfaces;
    if (!Array.isArray(faces)) return;
    for (const f of faces) {
      if (!f || addedFaces.has(f) || f.status !== "loaded") continue;
      const fam = cleanFamily(f.family);
      if (fam && !fam.includes(OT_ALIAS_MARK)) {
        onFontLoaded?.(fam, String(f.weight || "400"), String(f.style || "normal"), true);
      }
    }
  };
  const fontSet = typeof document !== "undefined" ? document.fonts : null;
  fontSet?.addEventListener?.("loadingdone", onFontsDone);

  // Warm the bundled Inter Variable `tnum` alias (same-origin, already cached by tokens.css)
  // so tabular numerals measure and render synchronously on the first Canvas2D draw.
  if (!hasCtxFeat && fontSet && typeof FontFace !== "undefined") {
    ensureFeatureFont("Inter Variable", "tnum", "", false);
  }
  if (typeof window !== "undefined") {
    (window.__bw_caps ||= {}).featureFont = resolveFeatureFont;
  }

  function measureRun(fontCss, text, lsPx = 0, outF32 = null, features = "") {
    if (!mctx) {
      if (outF32) outF32[0] = outF32[1] = outF32[2] = 0;
      return { width: 0, ascent: 0, descent: 0 };
    }
    let effFont = fontCss;
    let baseFont = fontCss;
    let featCss = "";
    let needSpanFallback = false;

    const hasMark = typeof fontCss === "string" && fontCss.includes(OT_ALIAS_MARK);
    if (hasMark || features) {
      const parsed = splitFontCss(fontCss);
      if (parsed && parsed.first) {
        const mi = parsed.first.indexOf(OT_ALIAS_MARK);
        const baseFam = mi >= 0 ? parsed.first.slice(0, mi) : parsed.first;
        const rawFeat = features || (mi >= 0 ? parsed.first.slice(mi + OT_ALIAS_MARK.length) : "");
        const explicitAlias = mi >= 0 && !features ? parsed.first : "";
        const baseList = mi >= 0 ? (parsed.rest || JSON.stringify(baseFam)) : parsed.list;
        baseFont = `${parsed.prefix}${baseList}`;
        const norm = normalizeFeatureSettings(rawFeat);
        if (norm) {
          featCss = norm.css;
          if (hasCtxFeat) {
            effFont = baseFont;
          } else {
            const info = ensureFeatureFont(baseFam, rawFeat, explicitAlias);
            if (info.status === "loaded" && info.alias) {
              effFont = `${parsed.prefix}${JSON.stringify(info.alias)}, ${baseList}`;
            } else {
              effFont = baseFont;
              needSpanFallback = true;
            }
          }
        }
      }
    }

    const fontChanged = effFont !== lastFont;
    if (fontChanged) { mctx.font = effFont; lastFont = effFont; }
    const ls = Number.isFinite(lsPx) ? lsPx : 0;
    if (hasLs && (fontChanged || ls !== lastLs)) { mctx.letterSpacing = `${ls}px`; lastLs = ls; }
    if (hasCtxFeat && (fontChanged || featCss !== lastFeat)) {
      mctx.fontFeatureSettings = featCss || "normal";
      lastFeat = featCss;
    }
    const m = mctx.measureText(text || "");
    let width = Number.isFinite(m.width) ? m.width : 0;
    if (needSpanFallback && featCss && text) {
      const sw = measureSpanWidth(baseFont, featCss, text, ls);
      if (Number.isFinite(sw) && sw > 0) width = sw;
    }
    const ascent = Number.isFinite(m.fontBoundingBoxAscent) ? m.fontBoundingBoxAscent : (m.actualBoundingBoxAscent || 0);
    const descent = Number.isFinite(m.fontBoundingBoxDescent) ? m.fontBoundingBoxDescent : (m.actualBoundingBoxDescent || 0);
    if (outF32) { outF32[0] = width; outF32[1] = ascent; outF32[2] = descent; }
    return { width, ascent, descent };
  }

  async function loadFontFace(family, srcUrlOrBuf, weight = "400", style = "normal", unicodeRange = "", featureSettings = "") {
    const fam = cleanFamily(family);
    const w = String(weight || "400"), st = String(style || "normal");
    if (!fam || typeof FontFace === "undefined" || typeof document === "undefined" || !document.fonts) {
      onFontLoaded?.(fam || family, w, st, false);
      return false;
    }
    try {
      const src = typeof srcUrlOrBuf === "string" && !/^(url|local)\(/i.test(srcUrlOrBuf)
        ? `url(${JSON.stringify(srcUrlOrBuf)})` : srcUrlOrBuf;
      const desc = unicodeRange ? { weight: w, style: st, unicodeRange } : { weight: w, style: st };
      const norm = normalizeFeatureSettings(featureSettings);
      if (norm) desc.featureSettings = norm.css;
      const face = new FontFace(fam, src, desc);
      addedFaces.add(face);
      await face.load();
      document.fonts.add(face);
      if (!norm && !fam.includes(OT_ALIAS_MARK)) {
        recordSource(fam, src, w, st, unicodeRange);
      }
      resetMeasureFont();
      onFontLoaded?.(fam, w, st, true);
      return true;
    } catch {
      onFontLoaded?.(fam, w, st, false);
      return false;
    }
  }

  async function fetchText(url) {
    try {
      const res = await fetch(url, { mode: "cors" });
      return res.ok ? await res.text() : "";
    } catch { return ""; }
  }

  async function queryLocalFonts() {
    if (typeof window === "undefined" || typeof window.queryLocalFonts !== "function") return [];
    try {
      const faces = await window.queryLocalFonts();
      if (!Array.isArray(faces)) return [];
      return faces.map((f) => ({ family: f.family || "", fullName: f.fullName || "", postscriptName: f.postscriptName || "", style: f.style || "" }));
    } catch { return []; }
  }

  function isFontLoaded(fontCss) {
    if (typeof document === "undefined" || !document.fonts?.check) return false;
    try { return document.fonts.check(fontCss); } catch { return false; }
  }

  const emit = (kind) => {
    if (ta) onTextEdit?.({ kind, text: ta.value, composing, selStart: ta.selectionStart ?? 0, selEnd: ta.selectionEnd ?? 0 });
  };
  const commitAndClose = () => { if (open) { emit("commit"); closeInlineEditor(); } };
  const onOutsideDown = (e) => {
    if (open && armed && ta && e.target !== ta && !ta.contains(e.target)) commitAndClose();
  };

  function ensureTextarea() {
    if (ta || typeof document === "undefined") return ta;
    ta = document.createElement("textarea");
    ta.className = "bd-inline-text-editor";
    for (const [k, v] of [["spellcheck", "false"], ["autocapitalize", "off"], ["autocomplete", "off"], ["autocorrect", "off"], ["aria-label", "Edit text"]]) {
      ta.setAttribute(k, v);
    }
    Object.assign(ta.style, {
      position: "absolute", margin: "0", padding: "0", border: "0", outline: "none",
      background: "transparent", resize: "none", overflow: "hidden", boxSizing: "content-box",
      transformOrigin: "0 0", caretColor: "var(--bd-cv-select, #e12631)", userSelect: "text",
      pointerEvents: "auto", zIndex: "25", display: "none", whiteSpace: "pre-wrap", overflowWrap: "break-word",
    });
    const stop = (e) => e.stopPropagation();
    const stopSel = (e) => { e.stopPropagation(); if (open) emit("select"); };
    ta.addEventListener("compositionstart", () => { composing = true; });
    ta.addEventListener("compositionend", () => { composing = false; if (open) emit("change"); });
    ta.addEventListener("input", () => { if (open) emit("change"); });
    ta.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (!open || composing || e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) { e.preventDefault(); commitAndClose(); }
    });
    for (const ev of ["keypress", "pointerdown", "pointermove", "mousedown", "dblclick"]) ta.addEventListener(ev, stop);
    ta.addEventListener("keyup", stopSel);
    ta.addEventListener("pointerup", stopSel);
    ta.addEventListener("select", () => { if (open) emit("select"); });
    ta.addEventListener("wheel", (e) => { if (!e.ctrlKey && !e.metaKey) e.stopPropagation(); }, { passive: true });
    return ta;
  }

  function updateInlineEditor(s) {
    if (!ta || !s) return;
    const st = ta.style;
    if (s.left !== undefined) st.left = `${s.left}px`;
    if (s.top !== undefined) st.top = `${s.top}px`;
    if (s.width !== undefined) st.width = `${s.width}px`;
    if (s.height !== undefined) st.height = `${s.height}px`;
    const rot = s.rot_deg ?? s.rotDeg, font = s.font_css ?? s.fontCss;
    const fsz = s.font_size_px ?? s.fontSizePx, lh = s.line_height_px ?? s.lineHeightPx;
    const col = s.color_css ?? s.colorCss;
    const ot = s.open_type ?? s.openType ?? s.fontFeatureSettings;
    if (rot !== undefined) st.transform = `rotate(${rot}deg)`;
    if (font) st.font = font;
    if (fsz !== undefined) st.fontSize = `${fsz}px`;
    if (lh !== undefined) st.lineHeight = `${lh}px`;
    if (col) st.color = col;
    if (s.align) st.textAlign = s.align;
    if (ot !== undefined) {
      const norm = normalizeFeatureSettings(ot);
      st.fontFeatureSettings = norm ? norm.css : "normal";
    }
  }

  function openInlineEditor(container, styleObj, text = "") {
    if (open) commitAndClose();
    const el = ensureTextarea();
    if (!el || !container) return false;
    if (el.parentNode !== container) container.appendChild(el);
    composing = armed = false;
    el.value = text ?? "";
    updateInlineEditor(styleObj);
    el.style.display = "block";
    open = true;
    el.focus({ preventScroll: true });
    el.select();
    if (typeof window !== "undefined") {
      window.addEventListener("pointerdown", onOutsideDown, true);
      armTimer = window.setTimeout(() => { armed = true; }, 0);
    }
    return true;
  }

  function closeInlineEditor() {
    open = composing = armed = false;
    if (typeof window !== "undefined") {
      if (armTimer) { window.clearTimeout(armTimer); armTimer = 0; }
      window.removeEventListener("pointerdown", onOutsideDown, true);
    }
    if (ta) ta.style.display = "none";
  }

  function destroy() {
    closeInlineEditor();
    fontSet?.removeEventListener?.("loadingdone", onFontsDone);
    if (typeof window !== "undefined" && window.__bw_caps?.featureFont === resolveFeatureFont) {
      delete window.__bw_caps.featureFont;
    }
    mspan?.parentNode?.removeChild(mspan);
    ta?.parentNode?.removeChild(ta);
    mspan = ta = mctx = mcanvas = null;
    lastFont = "";
    lastLs = NaN;
    lastFeat = "";
  }

  return {
    measureRun, loadFontFace, ensureFeatureFont, resolveFeatureFont,
    fetchText, queryLocalFonts, isFontLoaded,
    openInlineEditor, updateInlineEditor, closeInlineEditor, destroy,
  };
}
