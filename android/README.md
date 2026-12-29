# HemoPaws Android companion (Android 13+, minSdk 33)

Native Android app with **no Kotlin and no Java code** (`android:hasCode="false"`,
no dex in the APK). The whole UI and app logic is written in **Blood** and
compiled by Blood 0.0.25 straight to `aarch64-linux-android` (cdylib). A ~140-line
C glue file only pumps Android lifecycle/input events and copies Blood's pixels
into the `ANativeWindow` buffer.

- APK: `dist/android/HemoPaws-android-debug.apk` (debug-signed, APK Signature Scheme v3)
- Package: `dev.hemopaws.companion`
- Launcher activity: `android.app.NativeActivity` (label **HemoPaws**)
- ABI: `arm64-v8a` only; minSdk 33, targetSdk 33; portrait
- Permissions: none. No `android:configKeyboard`, no `keyboard`/`keyboardHidden`
  configChanges, no qwerty requirement (keyboard prop bit 1 off).

## Files

| Path | Purpose |
|---|---|
| `android/android.blood` | All app logic + rendering: `hp_pixel(x,y,w,h,elapsed,running,tasks,audit) -> 0xRRGGBB` (Moonlit Marrow palette) |
| `android/package.blood` | Blood package (`hemopaws_android`, emits `hp_*` symbols) |
| `android/native/glue.c` | NativeActivity entry (`android_main`): event pump, touch hit-zones, timer clock, framebuffer blit |
| `android/AndroidManifest.xml` | Manifest (NativeActivity, `lib_name=hemopaws`, minSdk/targetSdk 33, no keyboard flags) |
| `android/build.sh` | Single build command |
| `android/fetch-toolchain.sh` | One-time download of SDK platform 33 + build-tools 33.0.2 + NDK r26d into `android/.toolchain/` |
| `android/preview/*.png` | Renders of the Blood pixel function (running and paused states) |
| `dist/android/HemoPaws-android-debug.apk` | Built APK |

`android/out/` and `android/.toolchain/` are build artifacts (gitignored).

## Build

```sh
# once, if no Android SDK (platform 33 + build-tools) and NDK are installed:
sh android/fetch-toolchain.sh

# single build command:
sh android/build.sh
```

**Where the toolchain lives:** the host had no Android SDK at `$ANDROID_HOME`
(`/home/aayan/Android/Sdk` is absent; `/opt/android-sdk` had only `platform-tools`).
SDK platform 33 + build-tools 33.0.2 and NDK r26d were downloaded from
dl.google.com and now live inside this project at `android/.toolchain/sdk` and
`android/.toolchain/android-ndk-r26d` (2.5 GB, gitignored, not committed), so
`sh android/build.sh` currently works offline with no environment variables.
If `.toolchain/` is missing (fresh checkout), run `sh android/fetch-toolchain.sh`
first — it downloads the same archives (~800 MB) from the same URLs.
`build.sh` uses `$ANDROID_HOME`/`$ANDROID_SDK_ROOT` and `$ANDROID_NDK_HOME` when
set and valid, otherwise `android/.toolchain/sdk` and `android/.toolchain/android-ndk-*`.
It runs, in order:

1. `blood build --release --target aarch64-linux-android --emit cdylib -o out/libhp.so`
2. `aarch64-linux-android33-clang -shared native/glue.c <ndk>/sources/android/native_app_glue/android_native_app_glue.c -Lout -lhp -Wl,-rpath,'$ORIGIN' -landroid -llog -o out/libhemopaws.so`
3. `aapt2 link --min-sdk-version 33 --target-sdk-version 33`, then add `lib/arm64-v8a/*.so` and `assets/{hero,icon,cat}.png` (+ `manifest.json`) from `shared/generated/` (byte-identical; falls back to `browser-extension/cat.png` + `icon.png`)
4. debug keystore in `android/out/debug.keystore` (android/androiddebugkey, password `android`)
5. `zipalign -f 4` + `apksigner sign` → `dist/android/HemoPaws-android-debug.apk`

Toolchain versions that produced the checked-in APK: Blood 0.0.25, NDK r26d
(clang 17), Android SDK platform 33, build-tools 33.0.2, JDK for keytool/apksigner.

## Install and run

```sh
adb install -r dist/android/HemoPaws-android-debug.apk
adb shell am start -n dev.hemopaws.companion/android.app.NativeActivity
adb logcat -s HemoPaws   # sees "HemoPaws android_main up", "timer start/pause", "task N -> 1"
```

## What the app does

The screen is drawn entirely by `hp_pixel` in `android.blood` (see
`android/preview/render-running.png`, `render-paused.png`):

- **Moonlit Marrow scene**: starfield, bone crescent moon, cat silhouette with
  amber eyes while focusing and closed eyes while paused, marrow collar with moon tag.
- **Focus timer**: 25:00 countdown in 7-segment digits. Tap the timer card to
  start/pause. Counts down only while running; at 0 it stops, logs an audit dot
  and resets on next tap. The clock (`CLOCK_MONOTONIC`) and state live in glue.c.
- **Tasks**: three task rows with checkboxes (two-line placeholder bars instead of
  text, since there is no font rasteriser in the Blood renderer yet). Tap a row to toggle.
- **Audit**: up to 8 amber dots for timer/task interactions in the current session.
- No persistence: state resets when the activity is destroyed.

## Limits and honest boundaries

- **No browser Guard / extension on Android.** The extension and web-guard parts
  of HemoPaws are desktop-browser only.
- **No global keystroke monitoring.** Android 13+ has no general keylogging API
  for third-party apps; the manifest requests no keyboard capability, and the
  app receives only touch events delivered to its own window. Keyboard prop bit 1
  is off. This is a deliberate platform boundary, not an unfinished feature.
- **Shared PNGs are bundled but not drawn.** The APK includes `assets/hero.png`,
  `assets/icon.png`, `assets/cat.png` and `assets/manifest.json`, copied
  byte-identically from `shared/generated/` (fallback if absent:
  `browser-extension/cat.png` + `icon.png`). The on-screen scene is still drawn
  procedurally by `hp_pixel` (a pixel-art native app with no PNG decoder in
  Blood), so these assets are payloads for parity, not the visible UI. The
  launcher icon remains the system default (no `android:icon`).
- Tasks are placeholder bars (no text/font in the renderer), no task editing,
  no audio, no notifications/alarms in the background, no settings screen,
  no long-break/interval phases yet (single 25-minute focus timer).
- `arm64-v8a` only (no x86_64 emulator build).
- Debug signature only.

## Test notes (what was and was not verified)

Verified locally:

- `sh android/build.sh` completes from scratch; `apksigner verify --verbose`
  reports `Verifies`, v3 scheme, `CN=Android Debug, O=Android, C=US`.
- `aapt2 dump badging`: package `dev.hemopaws.companion`, sdk 33/33, launchable
  `android.app.NativeActivity`, native-code `arm64-v8a`, no keyboard/implied
  keyboard feature; manifest has `hasCode=false`, `extractNativeLibs=true`, no
  `configKeyboard`/`configChanges`.
- `unzip -l`: only manifest, resources, `lib/arm64-v8a/libhp.so` (Blood, exports
  `hp_pixel`), `lib/arm64-v8a/libhemopaws.so` (glue, NEEDED `libhp.so`), and signature files.
- Rendering logic: the same `android.blood` was compiled for the host and
  rendered at 540x960 via a throwaway harness; `android/preview/*.png` are those
  renders (timer 12:26 for elapsed 754 s, task bit and audit dots correct; paused
  state shows closed eyes, marrow digits and amber card border). The native
  glibc probe used the default target; `libhp.so` in the APK is the bionic
  `aarch64-linux-android` build of the same source.

Not verified (no Android device or emulator available in this environment: `adb devices` is empty, only `platform-tools` existed):

- On-device install/launch, `ANativeActivity` lifecycle, actual `ANativeWindow_lock`
  buffer orientation/stride handling, and touch coordinate mapping on real hardware.
- `fetch-toolchain.sh` was not run end-to-end as written; the same zip URLs and
  `sdkmanager` packages were downloaded manually and are what now sits in
  `android/.toolchain/`. `sh android/build.sh` with no env vars was re-run after
  moving the toolchain there and rebuilt the APK (349 KB with assets).
- Assets are bundled and verified byte-identical (`cmp` against `shared/generated/`),
  but nothing at runtime reads `assets/` yet.
- v4 signing (`.idsig`) is not used; if apksigner emits a sidecar `.idsig` it is left beside the APK.
