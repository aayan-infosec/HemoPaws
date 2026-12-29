#!/bin/sh
# HemoPaws Windows build.
# On Linux: uses windows/.toolchain/xwin (Windows SDK/CRT fetched by xwin) with
# clang + lld-link from PATH. On Windows: uses the installed VS Build Tools/WinSDK.
set -eu
cd "$(dirname "$0")"
ROOT="$(cd .. && pwd -P)"
OUT="$ROOT/dist/windows"
TC="$PWD/.toolchain/xwin"
if [ -d "$TC/crt/include" ]; then
  export INCLUDE="$TC/crt/include;$TC/sdk/include/um;$TC/sdk/include/shared;$TC/sdk/include/ucrt"
  export LIB="$TC/crt/lib/x86_64;$TC/sdk/lib/um/x86_64;$TC/sdk/lib/ucrt/x86_64"
fi
mkdir -p "$OUT/assets"
blood check
blood test
blood build windows.main --release --target windows-x64 -o "$OUT/HemoPaws.exe"
cp -f assets/* "$OUT/assets/"
cp -f ../README.md "$OUT/README.md" 2>/dev/null || true
echo "Built: $OUT/HemoPaws.exe"
echo "Run:   $OUT/HemoPaws.exe"
