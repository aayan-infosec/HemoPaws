#!/bin/sh
# HemoPaws Android companion - single build command.
#   sh android/build.sh
# Requires: blood 0.0.25 (with Android target support), JDK (keytool), zip,
# Android SDK platform 33 + build-tools 33.0.2, Android NDK r26d (API 33).
# Toolchain lookup order: $ANDROID_HOME / $ANDROID_SDK_ROOT, then
# android/.toolchain/sdk (put there by sh android/fetch-toolchain.sh).
# NDK lookup: $ANDROID_NDK_HOME, $ANDROID_HOME/ndk/*, android/.toolchain/android-ndk-*.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
OUT="$HERE/out"
DIST="$ROOT/dist/android"
mkdir -p "$OUT" "$DIST"

SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-}}"
[ -n "$SDK" ] && [ -d "$SDK/platforms/android-33" ] && [ -d "$SDK/build-tools" ] || SDK="$HERE/.toolchain/sdk"
[ -d "$SDK/platforms/android-33" ] || { echo "missing Android SDK platform 33; run: sh android/fetch-toolchain.sh" >&2; exit 1; }
BT=$(ls -d "$SDK"/build-tools/* | sort -V | tail -1)
AJ="$SDK/platforms/android-33/android.jar"

NDK="${ANDROID_NDK_HOME:-}"
if [ -z "$NDK" ] || [ ! -d "$NDK/toolchains/llvm/prebuilt" ]; then
  for d in "$SDK"/ndk/* "$HERE"/.toolchain/android-ndk-*; do
    [ -d "$d/toolchains/llvm/prebuilt" ] && NDK="$d" && break
  done
fi
[ -n "$NDK" ] && [ -d "$NDK/toolchains/llvm/prebuilt" ] || { echo "missing Android NDK; run: sh android/fetch-toolchain.sh" >&2; exit 1; }
export ANDROID_NDK_HOME="$NDK"
HOST=$(ls "$NDK/toolchains/llvm/prebuilt" | head -1)
CC="$NDK/toolchains/llvm/prebuilt/$HOST/bin/aarch64-linux-android33-clang"
[ -x "$CC" ] || { echo "missing NDK clang for API 33: $CC" >&2; exit 1; }
command -v blood >/dev/null || { echo "missing blood compiler (0.0.25+ with Android target)" >&2; exit 1; }

echo "== 1/5 Blood -> libhp.so (aarch64-linux-android, cdylib)"
(cd "$HERE" && blood build --release --target aarch64-linux-android --emit cdylib -o "$OUT/libhp.so")

echo "== 2/5 NDK glue -> libhemopaws.so (NativeActivity + native_app_glue)"
"$CC" -O2 -fPIC -shared -I"$NDK/sources/android/native_app_glue" \
  "$HERE/native/glue.c" "$NDK/sources/android/native_app_glue/android_native_app_glue.c" \
  -L"$OUT" -lhp -Wl,-rpath,'$ORIGIN' -landroid -llog -o "$OUT/libhemopaws.so"

echo "== 3/5 package (aapt2, no dex: android:hasCode=false)"
"$BT/aapt2" link -o "$OUT/base.apk" -I "$AJ" --manifest "$HERE/AndroidManifest.xml" \
  --min-sdk-version 33 --target-sdk-version 33
mkdir -p "$OUT/apk/lib/arm64-v8a"
cp "$OUT/libhp.so" "$OUT/libhemopaws.so" "$OUT/apk/lib/arm64-v8a/"
# Shared Blood-generated PNG assets, byte-identical, bundled under assets/.
# Preferred: shared/generated/{hero,icon,cat}.png (+ manifest.json).
# Fallback when Agent A has not generated them: browser-extension/cat.png + icon.png.
mkdir -p "$OUT/apk/assets"
if [ -f "$ROOT/shared/generated/hero.png" ] && [ -f "$ROOT/shared/generated/icon.png" ] && [ -f "$ROOT/shared/generated/cat.png" ]; then
  cp "$ROOT/shared/generated/hero.png" "$ROOT/shared/generated/icon.png" "$ROOT/shared/generated/cat.png" "$OUT/apk/assets/"
  [ -f "$ROOT/shared/generated/manifest.json" ] && cp "$ROOT/shared/generated/manifest.json" "$OUT/apk/assets/"
  echo "   assets: shared/generated/{hero,icon,cat}.png"
else
  cp "$ROOT/browser-extension/cat.png" "$OUT/apk/assets/cat.png"
  cp "$ROOT/icon.png" "$OUT/apk/assets/icon.png"
  echo "   assets: fallback browser-extension/cat.png + icon.png"
fi
(cd "$OUT/apk" && zip -q -u -r "$OUT/base.apk" lib assets)
"$BT/zipalign" -f 4 "$OUT/base.apk" "$OUT/aligned.apk"

echo "== 4/5 debug keystore"
if [ ! -f "$OUT/debug.keystore" ]; then
  keytool -genkeypair -keystore "$OUT/debug.keystore" -storepass android -alias androiddebugkey \
    -keypass android -dname "CN=Android Debug,O=Android,C=US" -keyalg RSA -keysize 2048 -validity 10000 >/dev/null 2>&1
fi

echo "== 5/5 apksigner sign + verify"
"$BT/apksigner" sign --ks "$OUT/debug.keystore" --ks-pass pass:android --key-pass pass:android \
  --out "$DIST/HemoPaws-android-debug.apk" "$OUT/aligned.apk"
"$BT/apksigner" verify --verbose --print-certs "$DIST/HemoPaws-android-debug.apk" | grep -E "^Verifies|Signer #1 certificate DN"
echo "built: $DIST/HemoPaws-android-debug.apk"
