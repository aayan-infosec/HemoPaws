#!/bin/sh
set -eu
root="$(cd "$(dirname "$0")" && pwd -P)"
cd "$root"
mkdir -p bin
sh build-idle.sh
mv -f hp-idle bin/hp-idle

cd "$root/planner"
mkdir -p native
cc -O2 -fPIC -Wall -Wextra -Wno-unused-parameter $(pkg-config --cflags gtk+-3.0 gtk-layer-shell-0 ayatana-appindicator3-0.1) -c bridge.c -o native/bridge.o
cc -O2 -fPIC $(pkg-config --cflags gio-2.0) -c web.c -o native/web.o
ar rcs native/libhpgtk.a native/bridge.o native/web.o
blood check
blood test
blood build planner.main --release -o "$root/bin/HemoPaws.new"
mv -f "$root/bin/HemoPaws.new" "$root/bin/HemoPaws"

cd "$root"
# Use the checked-in classic cat artwork for icon.png and the extension cover.
cp -f shared/classic-cat.png icon.png
cp -f icon.png browser-extension/cat.png
# No root-level binary copies or symlinks: ./hemopaws is the only entrypoint.
rm -f HemoPaws hp-idle
