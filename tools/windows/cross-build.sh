#!/bin/sh
# Attempt a Linux -> Windows cross-build of HemoPaws with Blood.
# Expected to FAIL on a stock Linux box: Blood's Windows target
# (x86_64-pc-windows-msvc) needs the Windows SDK + MSVC CRT headers and
# import libraries (windows.h, kernel32.lib, ...). This script records the
# exact output; it never fakes an .exe.
set -u
cd "$(dirname "$0")/../.."
mkdir -p dist/windows
OUT=dist/windows/HemoPaws.exe
LOG=dist/windows/cross-build.log
{
  echo "== host: $(uname -srm)"
  echo "== blood: $(blood --version 2>&1 | head -1)"
  echo "== clang: $(clang --version 2>&1 | head -1)"
  echo "== lld-link: $(command -v lld-link || echo missing)"
  echo "== mingw gcc: $(command -v x86_64-w64-mingw32-gcc || echo missing)"
  echo "== wine: $(wine --version 2>&1 | head -1)"
  echo "== windows.h in default clang include path: $(printf '#include <windows.h>\n' | clang --target=x86_64-pc-windows-msvc -E -x c - >/dev/null 2>&1 && echo yes || echo no)"
  echo "== build command: blood build windows.main --release --target x86_64-pc-windows-msvc -o $OUT"
  (cd windows && blood build windows.main --release --target x86_64-pc-windows-msvc -o "../$OUT") 2>&1
  rc=$?
  echo "== exit code: $rc"
  if [ -f "$OUT" ]; then echo "== artifact: $OUT ($(stat -c %s "$OUT") bytes)"; else echo "== artifact: none (no exe was produced)"; fi
} | tee "$LOG"
