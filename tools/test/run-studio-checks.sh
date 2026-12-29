#!/bin/sh
# HemoPaws Studio checks: bundled Bleed files, loopback server, routes, and local assets.
set -eu
ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
cd "$ROOT"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/hp-studio-check.XXXXXX")"
PORT=""
cleanup() {
  [ -n "$PORT" ] && curl -fsS "http://127.0.0.1:$PORT/healthz" >/dev/null 2>&1 || true
  if [ -n "${SRV:-}" ]; then kill "$SRV" 2>/dev/null || true; wait "$SRV" 2>/dev/null || true; fi
  rm -rf "$TMP"
}
trap cleanup EXIT

fail() { echo "studio check failed: $1" >&2; exit 1; }

[ -f studio/serve.py ] || fail "studio/serve.py missing"
[ -f studio/bleed/app.html ] || fail "studio/bleed/app.html missing"
[ -f studio/bleed/editor.wasm ] || fail "studio/bleed/editor.wasm missing"
[ -f studio/bleed/LICENSE ] || fail "studio/bleed/LICENSE missing"
[ -f studio/bleed/host/bd-boot.js ] || fail "studio/bleed/host/bd-boot.js missing"
wasm_size=$(wc -c < studio/bleed/editor.wasm | tr -d ' ')
[ "$wasm_size" -gt 1000000 ] || fail "studio/bleed/editor.wasm is too small ($wasm_size bytes)"
if grep -q "clove-theme" studio/serve.py studio/bleed/app.html 2>/dev/null; then fail "stale Clove asset reference found"; fi

# Verify every root-relative src/href in the editor shell exists in the bundle.
python3 - "$ROOT" <<'PY'
import pathlib, re, sys
root = pathlib.Path(sys.argv[1]) / "studio" / "bleed"
html = (root / "app.html").read_text(encoding="utf-8", errors="replace")
refs = re.findall(r'(?:src|href)="(/[^"]+)"', html)
missing = []
for ref in sorted(set(refs)):
    path = ref.split("?", 1)[0].split("#", 1)[0]
    if path == "/":
        continue
    target = root / path.lstrip("/")
    if not target.is_file():
        missing.append(ref)
if missing:
    raise SystemExit("app.html references missing bundle files: " + ", ".join(missing[:12]))
print(f"app.html refs ok ({len(set(refs))} local references)")
PY

python3 - "$ROOT" <<'PY'
import importlib.util, pathlib, sys
root = pathlib.Path(sys.argv[1])
assert (root / "studio/samples/moonlit-shaders.bleed").is_file(), "Moonlit Shaders sample missing"
spec = importlib.util.spec_from_file_location("hp_studio_serve", root / "studio/serve.py")
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
route = mod.ROUTES.get("sample", "")
assert route.startswith("/app#s=bdz1_"), "Moonlit sample snapshot route missing"
assert len(route) > 1000, "Moonlit sample snapshot looks truncated"
assert mod.ROUTES["photo"] == "/app?sample=photo&mode=photo"
assert mod.ROUTES["shaders"] == "/app?sample=showcase:2&mode=design"
print(f"Moonlit Shaders sample route ok ({len(route)} chars)")
PY

PORT=$(python3 - <<'PY'
import socket
s = socket.socket()
s.bind(("127.0.0.1", 0))
print(s.getsockname()[1])
s.close()
PY
)
python3 studio/serve.py --no-open --port "$PORT" >"$TMP/serve.log" 2>&1 &
SRV=$!
i=0
while [ "$i" -lt 50 ]; do
  if curl -fsS "http://127.0.0.1:$PORT/healthz" >"$TMP/health.json" 2>/dev/null; then break; fi
  i=$((i + 1))
  sleep 0.1
done
[ -s "$TMP/health.json" ] || { cat "$TMP/serve.log" >&2; fail "server did not become healthy on 127.0.0.1:$PORT"; }
grep -q '"app": "hemopaws-studio"' "$TMP/health.json" || fail "unexpected /healthz body: $(cat "$TMP/health.json")"

curl -fsS "http://127.0.0.1:$PORT/app?sample=photo&mode=photo" -o "$TMP/app.html" || fail "/app did not return 200"
grep -q "<title>Bleed</title>" "$TMP/app.html" || fail "/app did not return the Bleed shell"
curl -fsS "http://127.0.0.1:$PORT/app?sample=showcase:2&mode=design" -o /dev/null || fail "shader workspace URL failed"
curl -fsS "http://127.0.0.1:$PORT/app?sample=empty&mode=design" -o /dev/null || fail "blank workspace URL failed"

ctype=$(curl -fsSI "http://127.0.0.1:$PORT/editor.wasm" | tr -d '\r' | awk -F': ' 'tolower($1)=="content-type"{print $2; exit}')
[ "$ctype" = "application/wasm" ] || fail "editor.wasm content type is '$ctype', expected application/wasm"
curl -fsS "http://127.0.0.1:$PORT/host/bd-boot.js" -o /dev/null || fail "host/bd-boot.js failed"
curl -fsS "http://127.0.0.1:$PORT/css/app.css" -o /dev/null || fail "css/app.css failed"

listing=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/host/" || true)
[ "$listing" = "403" ] || fail "directory listing returned $listing, expected 403"
traversal=$(curl -s -o /dev/null -w '%{http_code}' --path-as-is "http://127.0.0.1:$PORT/../serve.py" || true)
case "$traversal" in 403|404) ;; *) fail "path traversal returned $traversal" ;; esac

second=$(python3 studio/serve.py --no-open --port "$PORT" 2>&1 || true)
printf '%s\n' "$second" | grep -q "already running" || fail "second launch did not reuse the running server"

echo "Studio ok: Bleed bundle ($wasm_size byte wasm), health, photo/shaders/blank routes, MIME, 403 listing, reuse"
