#!/bin/sh
# HemoPaws Windows build. Run on Windows from Git Bash / MSYS2 / WSL with a
# Windows toolchain visible (blood.exe + VS Build Tools or LLVM+Windows SDK),
# or on Linux as a cross-build attempt (see tools/windows/cross-build.sh).
set -eu
cd "$(dirname "$0")"
OUT=../dist/windows
mkdir -p "$OUT/assets"
blood check
blood test
blood build windows.main --release --target x86_64-pc-windows-msvc -o "$OUT/HemoPaws.exe"
cp assets/* "$OUT/assets/"
echo "Built: $OUT/HemoPaws.exe"
echo "Run:   $OUT/HemoPaws.exe"
