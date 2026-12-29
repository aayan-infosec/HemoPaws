#!/usr/bin/env bash
# HemoPaws Linux pre-release automated suite.
# Temp state dirs only; never reads or writes the user's real HemoPaws database.
# Optional env: HP_SKIP_BUILD=1, HP_SKIP_APP_SMOKE=1
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
. "$ROOT/tools/test/lib.sh"
cd "$ROOT"

TMPROOT="$(mktemp -d "${TMPDIR:-/tmp}/hp-test-all.XXXXXX")"
trap 'rm -rf "$TMPROOT"' EXIT
mkdir -p "$TMPROOT/home" "$TMPROOT/state"

section "Linux: build and unit tests"
if ! command -v blood >/dev/null 2>&1; then
  skip LNX-BLD-01 "blood compiler not on PATH"
else
  if (cd planner && blood check && blood test) >"$TMPROOT/blood.log" 2>&1; then
    tests=$(grep -c '^test "' planner/*.blood 2>/dev/null | awk -F: '{s+=$2} END{print s+0}')
    pass LNX-BLD-01 "blood check + blood test passed ($tests source test blocks)"
  else
    fail LNX-BLD-01 "blood check/test failed: $(tail -n 4 "$TMPROOT/blood.log" | tr '\n' ' ')"
  fi
fi

if [ "${HP_SKIP_BUILD:-0}" = "1" ]; then
  skip LNX-BLD-02 "HP_SKIP_BUILD=1 (build intentionally skipped)"
else
  if ./build.sh >"$TMPROOT/build.log" 2>&1; then
    if [ -x bin/HemoPaws ] || [ -x HemoPaws ]; then
      pass LNX-BLD-02 "build.sh succeeded; binary at $( [ -x bin/HemoPaws ] && echo bin/HemoPaws || echo HemoPaws ), hp-idle at $( [ -x bin/hp-idle ] && echo bin/hp-idle || { [ -x hp-idle ] && echo hp-idle || echo MISSING; } ), icon.png $( [ -f icon.png ] && echo present || echo MISSING )"
    else
      fail LNX-BLD-02 "build.sh exited 0 but neither bin/HemoPaws nor HemoPaws is executable"
    fi
  else
    fail LNX-BLD-02 "build.sh failed: $(tail -n 4 "$TMPROOT/build.log" | tr '\n' ' ')"
  fi
fi

section "Linux: launcher single entry"
LCH_OK=1; LCH_MSG=""
LAUNCH_TARGET=""
if [ -x hemopaws ] && grep -qE 'exec[[:space:]]+("[^"]*\.\./bin/HemoPaws"|"?\$root/bin/HemoPaws"?|\$root/HemoPaws|\./HemoPaws)' hemopaws; then
  if grep -qE 'bin/HemoPaws' hemopaws; then LAUNCH_TARGET="bin/HemoPaws"; else LAUNCH_TARGET="./HemoPaws"; fi
  # The launcher must resolve to an executable built binary (bin/HemoPaws preferred, root symlink accepted).
  if [ "$LAUNCH_TARGET" = "bin/HemoPaws" ]; then
    if [ -x bin/HemoPaws ] || [ -x HemoPaws ]; then
      LCH_MSG="hemopaws launcher execs bin/HemoPaws (resolves to executable binary)"
    else
      LCH_OK=0; LCH_MSG="hemopaws launcher targets bin/HemoPaws but neither bin/HemoPaws nor HemoPaws is executable"
    fi
  else
    LCH_MSG="hemopaws launcher execs ./HemoPaws"
  fi
else
  LCH_OK=0; LCH_MSG="hemopaws launcher missing or does not exec bin/HemoPaws (or ./HemoPaws)"
fi
if [ "$LCH_OK" = 1 ]; then
  # Single entry: exactly one launcher script named hemopaws* at the project root.
  launchers=$(find . -maxdepth 1 -type f -name 'hemopaws*' | wc -l | tr -d ' ')
  if [ "$launchers" != "1" ]; then LCH_OK=0; LCH_MSG="expected 1 root launcher script (hemopaws), found $launchers"; fi
fi
if [ "$LCH_OK" = 1 ] && command -v sh >/dev/null 2>&1; then
  XDG_DATA_HOME="$TMPROOT/xdg" sh ./install-desktop.sh >"$TMPROOT/install-desktop.log" 2>&1 || { LCH_OK=0; LCH_MSG="install-desktop.sh failed: $(tail -n 2 "$TMPROOT/install-desktop.log" | tr '\n' ' ')"; }
  XDG_DATA_HOME="$TMPROOT/xdg" sh ./install-desktop.sh >>"$TMPROOT/install-desktop.log" 2>&1 || { LCH_OK=0; LCH_MSG="install-desktop.sh failed on second run"; }
fi
if [ "$LCH_OK" = 1 ]; then
  n=$(find "$TMPROOT/xdg/applications" -name '*.desktop' 2>/dev/null | wc -l | tr -d ' ')
  if [ "$n" != "1" ]; then
    LCH_OK=0; LCH_MSG="expected exactly 1 desktop entry after two installs, found $n"
  elif ! grep -q "Exec=\"$ROOT/hemopaws\"" "$TMPROOT/xdg/applications/hemopaws.desktop"; then
    LCH_OK=0; LCH_MSG="desktop entry does not exec $ROOT/hemopaws"
  else
    LCH_MSG="single desktop entry after repeated install; Exec=$ROOT/hemopaws; launcher execs $LAUNCH_TARGET"
  fi
fi
if [ "$LCH_OK" = 1 ]; then pass LNX-LCH-01 "$LCH_MSG"; else fail LNX-LCH-01 "$LCH_MSG"; fi

section "Linux: shared generated assets"
GEN_FILES=()
while IFS= read -r f; do [ -n "$f" ] && GEN_FILES+=("$f"); done < <(find shared/generated -type f 2>/dev/null | sort)
if [ "${#GEN_FILES[@]}" -eq 0 ]; then
  fail LNX-AST-01 "shared/generated is missing or empty (no generated shared assets to release)"
else
  pass LNX-AST-01 "${#GEN_FILES[@]} shared asset(s): $(printf '%s ' "${GEN_FILES[@]#shared/generated/}")"
fi

AST_OK=1; AST_MSG=""; AST_MISMATCH=0; AST_MATCH=0; AST_NOTE=""
if [ -f icon.png ] && [ -f browser-extension/cat.png ]; then
  if [ "$(sha256sum icon.png | cut -d' ' -f1)" = "$(sha256sum browser-extension/cat.png | cut -d' ' -f1)" ]; then
    AST_MATCH=$((AST_MATCH + 1)); AST_NOTE="icon.png == browser-extension/cat.png"
  else
    AST_OK=0; AST_MSG="icon.png and browser-extension/cat.png differ"
  fi
fi
for g in "${GEN_FILES[@]}"; do
  base=$(basename "$g"); gh=$(sha256sum "$g" | cut -d' ' -f1)
  # Generated manifest/metadata files are not consumer copies of unrelated manifests with the same basename.
  case "$base" in manifest.json|package.json|README*|*.md|*.txt) continue;; esac
  copies=$(find icon.png browser-extension android windows -type f -name "$base" 2>/dev/null | grep -v '^shared/' || true)
  [ -z "$copies" ] && continue
  while IFS= read -r c; do
    [ -z "$c" ] && continue
    if [ "$(sha256sum "$c" | cut -d' ' -f1)" = "$gh" ]; then
      AST_MATCH=$((AST_MATCH + 1)); AST_NOTE="${AST_NOTE:+$AST_NOTE, }${c#./} matches $g"
    else
      AST_OK=0; AST_MISMATCH=$((AST_MISMATCH + 1)); AST_MSG="${AST_MSG:+$AST_MSG; }$c differs from $g"
    fi
  done <<< "$copies"
done
# Verify shared/generated/manifest.json asset hashes when present.
if [ -f shared/generated/manifest.json ] && [ "$AST_OK" = 1 ]; then
  if man=$(node -e '
const fs=require("fs"),crypto=require("crypto");
const m=JSON.parse(fs.readFileSync("shared/generated/manifest.json","utf8"));
const a=m.assets||{}; const bad=[]; let n=0;
for(const [rel,info] of Object.entries(a)){
  n++;
  if(!fs.existsSync(rel)){bad.push(rel+":missing");continue;}
  const h=crypto.createHash("sha256").update(fs.readFileSync(rel)).digest("hex");
  if(info.sha256 && h!==info.sha256) bad.push(rel+":hash-mismatch");
  else if(info.bytes && fs.statSync(rel).size!==info.bytes) bad.push(rel+":size-mismatch");
}
if(!n) console.log("manifest lists no assets");
else if(bad.length){console.error(bad.join(", "));process.exit(1);}
else console.log(Object.keys(a).length+" manifest asset hashes verified");
' 2>&1); then AST_MATCH=$((AST_MATCH + 1)); AST_NOTE="${AST_NOTE:+$AST_NOTE, }$man"; else AST_OK=0; AST_MSG="${AST_MSG:+$AST_MSG; }shared/generated/manifest.json: $man"; fi
fi
if [ "$AST_OK" = 0 ]; then
  fail LNX-AST-02 "$AST_MSG"
elif [ "$AST_MATCH" -gt 0 ]; then
  pass LNX-AST-02 "$AST_MATCH copy match(es): $AST_NOTE"
else
  skip LNX-AST-02 "no consumer copies of shared/generated assets found yet (only icon/cat check available)"
fi

section "Linux: app smoke (timer, tasks, persistence, audit)"
if [ "${HP_SKIP_APP_SMOKE:-0}" = "1" ]; then
  skip LNX-SMK-01 "HP_SKIP_APP_SMOKE=1 (app smoke intentionally skipped)"
  skip LNX-SMK-02 "HP_SKIP_APP_SMOKE=1 (audit privacy smoke intentionally skipped)"
elif [ ! -x bin/HemoPaws ]; then
  skip LNX-SMK-01 "HemoPaws binary not built (run ./build.sh)"
  skip LNX-SMK-02 "HemoPaws binary not built (run ./build.sh)"
else
  # smoke.sh creates its own temp XDG_STATE_HOME.
  if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] || ! command -v xvfb-run >/dev/null 2>&1; then
    if sh ./smoke.sh >"$TMPROOT/smoke.log" 2>&1; then
      pass LNX-SMK-01 "smoke.sh: timer/task/persistence/audit/integrity checks passed (isolated XDG_STATE_HOME)"
    else
      fail LNX-SMK-01 "smoke.sh failed: $(tail -n 4 "$TMPROOT/smoke.log" | tr '\n' ' ')"
    fi
  else
    if xvfb-run -a sh ./smoke.sh >"$TMPROOT/smoke.log" 2>&1; then
      pass LNX-SMK-01 "smoke.sh passed under xvfb-run (X11): timer/task/persistence/audit/integrity"
    else
      fail LNX-SMK-01 "smoke.sh failed under xvfb-run: $(tail -n 4 "$TMPROOT/smoke.log" | tr '\n' ' ')"
    fi
  fi
  # Audit privacy: run once in a fresh state dir and ensure audit rows never contain task/site/private text.
  S2="$TMPROOT/smoke2"; mkdir -p "$S2/home" "$S2/state"
  if [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] || ! command -v xvfb-run >/dev/null 2>&1; then
    HOME="$S2/home" XDG_STATE_HOME="$S2/state" HEMOPAWS_SMOKE=1 ./bin/HemoPaws >"$S2/run.log" 2>&1
  else
    HOME="$S2/home" XDG_STATE_HOME="$S2/state" xvfb-run -a env HEMOPAWS_SMOKE=1 ./bin/HemoPaws >"$S2/run.log" 2>&1
  fi
  db="$S2/state/hemopaws/desktop.db"
  if [ ! -f "$db" ] || ! command -v sqlite3 >/dev/null 2>&1; then
    skip LNX-SMK-02 "no state db or sqlite3 unavailable"
  else
    rows=$(sqlite3 "$db" 'SELECT count(*) FROM audit' 2>/dev/null || echo 0)
    leak=$(sqlite3 "$db" "SELECT count(*) FROM audit a WHERE EXISTS (SELECT 1 FROM tasks t WHERE t.name IS NOT NULL AND length(t.name)>2 AND instr(a.action,t.name)>0) OR EXISTS (SELECT 1 FROM guard g WHERE g.sites IS NOT NULL AND length(g.sites)>2 AND instr(a.action,g.sites)>0) OR a.action LIKE '%private%';" 2>/dev/null || echo err)
    integ=$(sqlite3 "$db" 'PRAGMA integrity_check' 2>/dev/null || echo err)
    if [ "$rows" -gt 0 ] 2>/dev/null && [ "$leak" = "0" ] && [ "$integ" = "ok" ]; then
      pass LNX-SMK-02 "audit has $rows rows, zero task/site/private text leaks, integrity ok"
    else
      fail LNX-SMK-02 "audit privacy/integrity check failed (rows=$rows leaks=$leak integrity=$integ)"
    fi
  fi
fi

section "Extension guard (isolated browser test + manifest contract)"
if [ ! -f tests/guard.cjs ]; then
  fail LNX-GRD-01 "tests/guard.cjs missing"
elif ! (cd tests && node -e "require.resolve('playwright')") >/dev/null 2>&1; then
  skip LNX-GRD-01 "playwright module not installed for tests/ (install: cd tests && npm init -y && npm i playwright && npx playwright install chromium)"
else
  if node tests/guard.cjs >"$TMPROOT/guard.log" 2>&1; then
    pass LNX-GRD-01 "$(tail -n 1 "$TMPROOT/guard.log")"
  else
    fail LNX-GRD-01 "tests/guard.cjs failed: $(tail -n 4 "$TMPROOT/guard.log" | tr '\n' ' ')"
  fi
fi
if out=$(node tools/test/check-static.cjs manifest "$ROOT" 2>&1); then pass LNX-GRD-02 "$out"; else fail LNX-GRD-02 "$out"; fi

section "Linux: in-app key contract (no global capture), cat click sound, hidden-window reaction"
if out=$(node tools/test/check-static.cjs input "$ROOT" 2>&1); then pass LNX-INP-01 "$out"; else fail LNX-INP-01 "$out"; fi
if out=$(node tools/test/check-static.cjs cat "$ROOT" 2>&1); then pass LNX-CAT-01 "$out (audibility = manual LNX-MAN-03)"; else fail LNX-CAT-01 "$out"; fi
if out=$(node tools/test/check-static.cjs window "$ROOT" 2>&1); then pass LNX-WIN-01 "$out (visible reaction = manual LNX-MAN-04)"; else fail LNX-WIN-01 "$out"; fi

section "Linux: display backends (X11 / Wayland)"
if [ "${HP_SKIP_APP_SMOKE:-0}" = "1" ] || [ ! -x bin/HemoPaws ]; then
  skip LNX-DSP-01 "app smoke skipped or HemoPaws not built"
else
  if [ -n "${DISPLAY:-}" ]; then
    if sh ./smoke.sh >"$TMPROOT/x11.log" 2>&1; then pass LNX-DSP-01 "X11 smoke passed on DISPLAY=$DISPLAY"; else fail LNX-DSP-01 "X11 smoke failed: $(tail -n 3 "$TMPROOT/x11.log" | tr '\n' ' ')"; fi
  elif command -v xvfb-run >/dev/null 2>&1; then
    if xvfb-run -a sh ./smoke.sh >"$TMPROOT/x11.log" 2>&1; then pass LNX-DSP-01 "X11 smoke passed under xvfb-run (virtual X server)"; else fail LNX-DSP-01 "X11 smoke failed under xvfb-run: $(tail -n 3 "$TMPROOT/x11.log" | tr '\n' ' ')"; fi
  else
    skip LNX-DSP-01 "no DISPLAY and xvfb-run not installed"
  fi
fi
if [ -z "${WAYLAND_DISPLAY:-}" ]; then
  skip LNX-DSP-02 "no Wayland session in this environment (WAYLAND_DISPLAY unset)"
elif [ ! -x bin/hp-idle ]; then
  fail LNX-DSP-02 "WAYLAND_DISPLAY set but hp-idle binary missing"
elif ! pkg-config --exists wayland-client gtk-layer-shell-0 2>/dev/null; then
  skip LNX-DSP-02 "Wayland session present but layer-shell/wayland dev libs unavailable for static check"
else
  pass LNX-DSP-02 "Wayland session present, hp-idle built, wayland-client + gtk-layer-shell available (live overlay = manual LNX-MAN-01)"
fi

section "HemoPaws Studio (bundled Bleed, local loopback)"
if [ ! -f studio/bleed/app.html ] || [ ! -f studio/bleed/editor.wasm ] || [ ! -f studio/serve.py ]; then
  fail LNX-STD-01 "Studio bundle is missing (studio/bleed/app.html, editor.wasm, or studio/serve.py)"
else
  pass LNX-STD-01 "Studio bundle present: studio/bleed/app.html + editor.wasm ($(wc -c < studio/bleed/editor.wasm | tr -d ' ') bytes) + studio/serve.py"
fi
if ! command -v python3 >/dev/null 2>&1; then
  skip LNX-STD-02 "python3 unavailable for Studio local server checks"
elif [ ! -f tools/test/run-studio-checks.sh ]; then
  fail LNX-STD-02 "tools/test/run-studio-checks.sh missing"
elif out=$(sh tools/test/run-studio-checks.sh 2>&1); then
  pass LNX-STD-02 "$(printf '%s\n' "$out" | tail -n 1)"
else
  fail LNX-STD-02 "$(printf '%s\n' "$out" | tail -n 3 | tr '\n' ' ')"
fi

echo
echo "Manual/visual checks are listed in docs/TESTING.md (LNX-MAN-01..05)."
summary
