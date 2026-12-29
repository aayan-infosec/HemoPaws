#!/bin/sh
# Deterministic Blood asset export for HemoPaws ("Moonlit Marrow" cat).
# Regenerates the single cat render shared by every OS build:
#   icon.png, browser-extension/cat.png, shared/generated/hero.png
# and writes shared/generated/manifest.json describing the export.
set -eu
root="$(cd "$(dirname "$0")/.." && pwd -P)"
cd "$root"
mkdir -p shared/generated

# Rebuild the Blood binary only when missing or when the cat/main sources changed.
if [ ! -x bin/HemoPaws ] || [ planner/cat.blood -nt bin/HemoPaws ] || [ planner/main.blood -nt bin/HemoPaws ]; then
  ( cd planner && blood build planner.main --release -o "$root/bin/HemoPaws.new" )
  mv -f bin/HemoPaws.new bin/HemoPaws
fi

# The Blood entry point renders the 680x680 logical stage into a 512x512 PNG
# (coat 10 Clove, hat 10 Clove Mask, Bell collar, no props, awake pose, t=1.3s).
HEMOPAWS_RENDER_ICON=1 ./bin/HemoPaws

cp -f icon.png browser-extension/cat.png
cp -f icon.png shared/generated/hero.png
cp -f icon.png shared/generated/icon.png
cp -f icon.png shared/generated/cat.png

sha=$(sha256sum icon.png | cut -d' ' -f1)
size=$(wc -c < icon.png | tr -d ' ')
cat > shared/generated/manifest.json <<JSON
{
  "name": "Moonlit Marrow",
  "generator": "tools/asset-gen.sh (Blood, hp_draw)",
  "source": "planner/cat.blood",
  "render": {
    "stage": "680x680 logical, letterboxed",
    "pixels": "512x512",
    "coat": 1,
    "coat_name": "Clove",
    "hat": 0,
    "glasses": 0,
    "neck": 1,
    "props": 0,
    "pose": 0,
    "ms": 1300
  },
  "assets": {
    "icon.png": { "role": "Linux/Windows/Android app icon", "sha256": "$sha", "bytes": $size },
    "browser-extension/cat.png": { "role": "Browser extension cat", "sha256": "$sha", "bytes": $size },
    "shared/generated/hero.png": { "role": "Shared hero render", "sha256": "$sha", "bytes": $size },
    "shared/generated/icon.png": { "role": "Shared icon PNG", "sha256": "$sha", "bytes": $size },
    "shared/generated/cat.png": { "role": "Shared cat PNG", "sha256": "$sha", "bytes": $size }
  },
  "variants": ["Moonwisp", "Emberveil", "Ashfable", "Boneshade", "Ivory Haunt", "Mistpurr", "Midnight Charm", "Patchwork Spook", "Dusk Lantern", "Cloud Phantom", "Clove"],
  "custom_items": {"hats": ["Ghost Hood", "Pumpkin Cap", "Moon Halo", "Clove Mask"], "glasses": ["Monocle"], "collars": ["Moon Charm"]},
  "palette": { "coat": "#25242e", "bone": "#ecdcb6", "eyes": "#ffb347", "moonlit_bells": "D minor pentatonic" }
}
JSON
echo "assets regenerated: icon.png browser-extension/cat.png shared/generated/{hero,icon,cat}.png shared/generated/manifest.json"
