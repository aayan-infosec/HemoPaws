#!/bin/sh
# Linux -> Windows cross-build of HemoPaws using Blood + local xwin SDK.
# Prerequisite: windows/.toolchain/xwin populated with `xwin splat --output ...`
set -u
cd "$(dirname "$0")/../.."
ROOT="$(pwd -P)"
mkdir -p dist/windows
OUT="$ROOT/dist/windows/HemoPaws.exe"
LOG="$ROOT/dist/windows/cross-build.log"
TC="$ROOT/windows/.toolchain/xwin"
export INCLUDE="$TC/crt/include;$TC/sdk/include/um;$TC/sdk/include/shared;$TC/sdk/include/ucrt"
export LIB="$TC/crt/lib/x86_64;$TC/sdk/lib/um/x86_64;$TC/sdk/lib/ucrt/x86_64"
{
  echo "== host: $(uname -srm)"
  echo "== blood: $(blood --version 2>&1 | head -1)"
  echo "== clang: $(clang --version 2>&1 | head -1)"
  echo "== lld-link: $(command -v lld-link || echo missing)"
  echo "== xwin SDK: $([ -d "$TC/crt/include" ] && echo present || echo missing)"
  echo "== build command: sh windows/build.sh"
  sh windows/build.sh 2>&1
  rc=$?
  echo "== exit code: $rc"
  if [ -f "$OUT" ]; then echo "== artifact: $OUT ($(stat -c %s "$OUT") bytes)"; else echo "== artifact: none"; fi
  exit $rc
} | tee "$LOG"
