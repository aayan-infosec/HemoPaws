#!/usr/bin/env bash
# HemoPaws Windows packaging checks + manual checklist pointer.
# Honest status: if no Windows build script/exe exists, everything is UNVERIFIED/SKIP
# and the script exits 0 with a clear warning (not a pass for release).
# Never runs a Windows exe on Linux; only inspects files.
# Env: HEMOPAWS_WIN_EXE=/path/to/HemoPaws.exe, HEMOPAWS_WIN_BUILD=/path/to/build script
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
. "$ROOT/tools/test/lib.sh"
cd "$ROOT"

TMPROOT="$(mktemp -d "${TMPDIR:-/tmp}/hp-test-windows.XXXXXX")"
trap 'rm -rf "$TMPROOT"' EXIT

section "Windows: build script and executable"
BUILD="${HEMOPAWS_WIN_BUILD:-}"
if [ -z "$BUILD" ]; then
  # Only the windows/ tree (never tools/test, which contains this script); override with HEMOPAWS_WIN_BUILD.
  BUILD=$(find windows -maxdepth 3 -type f \( -iname 'build*.sh' -o -iname 'build*.ps1' -o -iname 'build*.bat' -o -iname 'build*.cmd' -o -iname '*windows*.ps1' -o -iname '*windows*.sh' -o -iname '*windows*.bat' \) 2>/dev/null | sort | head -n1 || true)
fi
EXE="${HEMOPAWS_WIN_EXE:-}"
if [ -z "$EXE" ]; then
  EXE=$(find windows dist -type f -iname '*.exe' 2>/dev/null | sort | head -n1 || true)
fi

if [ -z "$BUILD" ] && [ -z "$EXE" ]; then
  skip WIN-BLD-01 "no Windows build script found (windows/ has no build*.ps1/.bat/.sh; HEMOPAWS_WIN_BUILD unset) — UNVERIFIED"
  skip WIN-BLD-02 "no Windows .exe found (windows/ and dist/ have none; HEMOPAWS_WIN_EXE unset) — UNVERIFIED"
  skip WIN-BLD-03 "no Windows package to compare against shared/generated — UNVERIFIED"
  skip WIN-BLD-04 "no Windows build/exe pair to verify version/consistency — UNVERIFIED"
else
  if [ -n "$BUILD" ] && [ -f "$BUILD" ]; then
    if [[ "$BUILD" == *.sh ]] && ! bash -n "$BUILD" 2>"$TMPROOT/build.log"; then
      fail WIN-BLD-01 "shell syntax error in $BUILD: $(tail -n 2 "$TMPROOT/build.log" | tr '\n' ' ')"
    elif ! grep -qiE 'hemopaws' "$BUILD"; then
      fail WIN-BLD-01 "$BUILD does not reference HemoPaws"
    else
      pass WIN-BLD-01 "Windows build script present and basic checks pass: $BUILD"
    fi
  else
    skip WIN-BLD-01 "build script absent or not provided; cannot verify build reproducibility"
  fi

  if [ -n "$EXE" ] && [ -f "$EXE" ]; then
    size=$(wc -c < "$EXE" | tr -d ' ')
    magic=$(head -c 2 "$EXE" | od -An -tx1 | tr -d ' \n')
    if [ "$magic" = "4d5a" ]; then
      detail="MZ header ok, $size bytes, sha256 $(sha256sum "$EXE" | cut -c1-16)…"
      if command -v file >/dev/null 2>&1; then detail="$detail, $(file -b "$EXE" | cut -c1-90)"; fi
      pass WIN-BLD-02 "Windows executable present: $EXE ($detail)"
    else
      fail WIN-BLD-02 "$EXE does not start with MZ (not a PE executable; magic=$magic)"
    fi
  else
    skip WIN-BLD-02 "Windows executable absent — release UNVERIFIED (do not claim Windows support until built and smoke-tested on Windows)"
  fi

  GEN_FILES=()
  while IFS= read -r f; do [ -n "$f" ] && GEN_FILES+=("$f"); done < <(find shared/generated -type f 2>/dev/null | sort)
  if [ "${#GEN_FILES[@]}" -eq 0 ]; then
    skip WIN-BLD-03 "shared/generated empty; nothing to compare (Linux LNX-AST-01 tracks the gap)"
  else
    MATCH=0; BAD=0; DETAIL=""; ABSENT=""
    LOOSE_DIRS=()
    [ -d windows ] && LOOSE_DIRS+=(windows)   # includes windows/assets (no duplicate walk)
    [ -d dist ] && LOOSE_DIRS+=(dist)
    for g in "${GEN_FILES[@]}"; do
      base=$(basename "$g"); gh=$(sha256sum "$g" | cut -d' ' -f1)
      case "$base" in manifest.json) continue;; esac
      found_any=0
      while IFS= read -r c; do
        [ -z "$c" ] && continue
        found_any=1
        if [ "$(sha256sum "$c" | cut -d' ' -f1)" = "$gh" ]; then MATCH=$((MATCH + 1)); DETAIL="$DETAIL ${c#./}=ok"; else BAD=$((BAD + 1)); DETAIL="$DETAIL ${c#./}=MISMATCH"; fi
      done < <( [ "${#LOOSE_DIRS[@]}" -gt 0 ] && find "${LOOSE_DIRS[@]}" -type f -name "$base" 2>/dev/null || true)
      [ "$found_any" = 0 ] && ABSENT="${ABSENT:+$ABSENT, }$base"
    done
    if [ "$BAD" -gt 0 ]; then
      fail WIN-BLD-03 "loose Windows assets differ from shared/generated:$DETAIL"
    elif [ "$MATCH" -gt 0 ]; then
      pass WIN-BLD-03 "$MATCH loose Windows asset copy(ies) match shared/generated (searched windows/assets, windows, dist):$DETAIL$( [ -n "$ABSENT" ] && echo "; no loose copy for: $ABSENT" )"
    else
      skip WIN-BLD-03 "assets may be embedded in the exe or absent; no loose copies found under windows/assets, windows/ or dist/$( [ -n "$ABSENT" ] && echo " (searched: $ABSENT)" )"
    fi
  fi

  if [ -n "$BUILD" ] && [ -n "$EXE" ] && [ -f "$BUILD" ] && [ -f "$EXE" ]; then
    pass WIN-BLD-04 "both build script and exe present; verify exe was built from current sources on Windows (manual WIN-MAN-01)"
  else
    skip WIN-BLD-04 "build script/exe pair incomplete"
  fi
fi

section "Windows: manual acceptance checklist (run on a real Windows 10/11 x64 machine)"
skip WIN-MAN-01 "run the Windows build script from a clean checkout; confirm it regenerates HemoPaws.exe without Linux-only tools"
skip WIN-MAN-02 "launch HemoPaws.exe: tray icon appears, cat window is visible and click/drag works, controls open on cat click"
skip WIN-MAN-03 "timer start/pause/reset and task add/complete persist across app restart (task text and settings retained)"
skip WIN-MAN-04 "audit tab records predefined events only; no task text, typed keys or site text appears in the audit log"
skip WIN-MAN-05 "no keyboard content capture: typing in other apps never reaches HemoPaws; activity reaction only uses idle time"
skip WIN-MAN-06 "uninstall/cleanup: app leaves only %APPDATA%/Local state it documents; no leftover autostart entries"

echo
echo 'If WIN-BLD-02 was SKIP, Windows is UNVERIFIED — do not describe a Windows build as released.'
echo 'Manual checklist details: docs/TESTING.md (WIN-MAN-01..06).'
summary
