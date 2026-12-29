#!/bin/sh
# Deterministic asset export for HemoPaws ("Moonlit Marrow" classic cat).
# Copies the checked-in classic cat artwork to every shared slot:
#   icon.png, browser-extension/cat.png, shared/generated/hero.png
# and writes shared/generated/manifest.json describing the export.
set -eu
root="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "$root"
mkdir -p shared/generated

# Canonical 512x512 classic tuxedo cat artwork (Patchwork Spook, Beret,
# Bell collar, keyboard and mouse, awake pose).
cp -f shared/classic-cat.png icon.png
cp -f icon.png browser-extension/cat.png
cp -f icon.png shared/generated/hero.png
cp -f icon.png shared/generated/icon.png
cp -f icon.png shared/generated/cat.png

sha=$(sha256sum icon.png | cut -d' ' -f1)
size=$(wc -c < icon.png | tr -d ' ')
cat > shared/generated/manifest.json <<JSON
{
  "name": "Moonlit Marrow",
  "generator": "tools/asset-gen.sh (classic cat artwork)",
  "source": "shared/classic-cat.png",
  "render": {
    "stage": "680x680 logical, letterboxed",
    "pixels": "512x512",
    "coat": 3,
    "coat_name": "Patchwork Spook",
    "hat": 5,
    "hat_name": "Beret",
    "glasses": 0,
    "neck": 1,
    "neck_name": "Bell",
    "props": 3,
    "props_name": "Keyboard, Mouse",
    "pose": 0,
    "ms": 1300
  },
  "assets": {
    "shared/classic-cat.png": { "role": "Canonical classic cat artwork", "sha256": "$sha", "bytes": $size },
    "icon.png": { "role": "Linux/Windows/Android app icon", "sha256": "$sha", "bytes": $size },
    "browser-extension/cat.png": { "role": "Browser extension cat", "sha256": "$sha", "bytes": $size },
    "shared/generated/hero.png": { "role": "Shared hero render", "sha256": "$sha", "bytes": $size },
    "shared/generated/icon.png": { "role": "Shared icon PNG", "sha256": "$sha", "bytes": $size },
    "shared/generated/cat.png": { "role": "Shared cat PNG", "sha256": "$sha", "bytes": $size }
  },
  "variants": ["Moonwisp", "Emberveil", "Ashfable", "Patchwork Spook", "Boneshade", "Mistpurr", "Midnight Charm", "Dusk Lantern", "Tortie", "Cloud Phantom", "Clove"],
  "defaults": { "coat": 3, "coat_name": "Patchwork Spook", "hat": 5, "hat_name": "Beret", "neck": 1, "neck_name": "Bell", "props": "Keyboard, Mouse" },
  "custom_items": {"hats": ["Ghost Hood", "Pumpkin Cap", "Moon Halo", "Clove Mask"], "glasses": ["Monocle"], "collars": ["Moon Charm"]},
  "palette": { "background": "#1f1a24", "coat": "#1c1b25", "bone": "#ecdcb6", "eyes": "#ffb13b", "moonlit_bells": "D minor pentatonic" }
}
JSON
echo "assets regenerated: icon.png browser-extension/cat.png shared/generated/{hero,icon,cat}.png shared/generated/manifest.json"
