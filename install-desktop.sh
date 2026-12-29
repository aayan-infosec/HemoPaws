#!/bin/sh
# Installs a desktop entry that launches HemoPaws through the single entrypoint ./hemopaws.
set -eu
base="$(cd "$(dirname "$0")" && pwd -P)"
apps="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
mkdir -p "$apps"
cat > "$apps/hemopaws.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=HemoPaws
Comment=Focus timer and animated desktop cat
Exec="$base/hemopaws"
Path=$base
Icon=$base/icon.png
Terminal=false
Categories=Utility;Clock;
StartupWMClass=hemopaws
DESKTOP
if command -v desktop-file-validate >/dev/null; then desktop-file-validate "$apps/hemopaws.desktop"; fi
