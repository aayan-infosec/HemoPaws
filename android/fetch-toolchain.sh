#!/bin/sh
# One-time Android SDK (platform 33 + build-tools 33.0.2) and NDK r26d download.
# Everything lands inside HemoPaws/android/.toolchain/ (nothing system-wide).
#   sh android/fetch-toolchain.sh
# ~800 MB download; needs network access to dl.google.com and a JDK for sdkmanager.
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
TC="$HERE/.toolchain"
DL="$TC/downloads"
SDK="$TC/sdk"
NDK="$TC/android-ndk-r26d"
mkdir -p "$DL" "$SDK/cmdline-tools"

if [ ! -x "$SDK/cmdline-tools/latest/bin/sdkmanager" ]; then
  echo "== downloading cmdline-tools"
  curl -fL -o "$DL/cmdline-tools.zip" https://dl.google.com/android/repository/commandlinetools-linux-11076708_latest.zip
  rm -rf "$TC/unz"; mkdir -p "$TC/unz"
  unzip -q -o "$DL/cmdline-tools.zip" -d "$TC/unz"
  rm -rf "$SDK/cmdline-tools/latest"
  mv "$TC/unz/cmdline-tools" "$SDK/cmdline-tools/latest"
fi
SDKM="$SDK/cmdline-tools/latest/bin/sdkmanager"
echo "== installing platforms;android-33 + build-tools;33.0.2"
yes | "$SDKM" --sdk_root="$SDK" --licenses >/dev/null 2>&1 || true
"$SDKM" --sdk_root="$SDK" "platforms;android-33" "build-tools;33.0.2"

if [ ! -d "$NDK/toolchains/llvm/prebuilt" ]; then
  echo "== downloading NDK r26d"
  curl -fL -o "$DL/ndk.zip" https://dl.google.com/android/repository/android-ndk-r26d-linux.zip
  rm -rf "$TC/android-ndk-r26d" "$TC/ndk-unz"; mkdir -p "$TC/ndk-unz"
  unzip -q -o "$DL/ndk.zip" -d "$TC/ndk-unz"
  mv "$TC/ndk-unz/android-ndk-r26d" "$NDK"
fi
echo "toolchain ready: SDK=$SDK NDK=$NDK"
echo "now run: sh android/build.sh"
