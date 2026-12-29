#!/bin/sh
set -eu
p="$(pkg-config --variable=pkgdatadir wayland-protocols)/staging/ext-idle-notify/ext-idle-notify-v1.xml"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
wayland-scanner client-header "$p" "$tmp/idle.h"
wayland-scanner private-code "$p" "$tmp/protocol.c"
cc -O2 -I"$tmp" idle.c "$tmp/protocol.c" -lwayland-client -o hp-idle
