# HemoPaws Windows build (run from HemoPaws\windows in a Developer PowerShell)
# Needs: Blood 0.0.25 on PATH (https://github.com/anomalyco/blood releases),
# Visual Studio 2022 Build Tools (C++ desktop workload + Windows SDK) OR LLVM
# clang/lld plus the Windows SDK. UNVERIFIED on a real Windows machine.
$ErrorActionPreference = "Stop"
Set-Location $PSScriptRoot
$out = Join-Path $PSScriptRoot "..\dist\windows"
New-Item -ItemType Directory -Force -Path $out | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $out "assets") | Out-Null

blood check
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
blood test
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
blood build windows.main --release --target x86_64-pc-windows-msvc -o (Join-Path $out "HemoPaws.exe")
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# Package: exe + icon asset folder (win32.c loads assets\hemopaws.ico beside the exe).
Copy-Item (Join-Path $PSScriptRoot "assets\*") (Join-Path $out "assets") -Force
Copy-Item (Join-Path $PSScriptRoot "..\README.md") (Join-Path $out "README.md") -Force -ErrorAction SilentlyContinue
Write-Host "Built: $out\HemoPaws.exe"
Write-Host "Run:   $out\HemoPaws.exe   (tray icon appears near the clock; right-click it)"
