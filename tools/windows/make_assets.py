#!/usr/bin/env python3
"""Build Windows icon assets for HemoPaws.

Prefers shared/generated/ (Agent A), then icon.png, then browser-extension/cat.png.
Writes windows/assets/hemopaws.ico (multi-size), icon.png and cat.png.
Usage: python3 tools/windows/make_assets.py   (run from HemoPaws root)
"""
from pathlib import Path
import shutil
from PIL import Image

root = Path(__file__).resolve().parents[2]
candidates = [
    root / "shared/generated/icon.png",
    root / "shared/generated/cat.png",
    root / "icon.png",
    root / "browser-extension/cat.png",
    root / "browser-extension/icon.png",
]
src = next((p for p in candidates if p.exists()), None)
if src is None:
    raise SystemExit("no icon/cat source found")
out = root / "windows/assets"
out.mkdir(parents=True, exist_ok=True)
im = Image.open(src).convert("RGBA")
im.save(out / "hemopaws.ico", format="ICO", sizes=[(s, s) for s in (16, 24, 32, 48, 64, 128, 256)])
# Keep the same PNG bytes as shared/generated so every OS ships identical artwork.
for name in ("icon.png", "cat.png"):
    target = root / "shared/generated" / name
    if target.exists():
        shutil.copy2(target, out / name)
    else:
        shutil.copy2(src, out / name)
print(f"assets from {src.relative_to(root)} -> windows/assets/hemopaws.ico")
