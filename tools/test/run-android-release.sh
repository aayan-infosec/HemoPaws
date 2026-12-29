#!/usr/bin/env bash
# HemoPaws Android 13+ pre-release gate.
# Refuses to pass when no APK exists. Uses aapt2/aapt/apkanalyzer/adb when available,
# otherwise reports SKIP for checks that need those tools. Never wipes app data
# (adb install -r). Temp files live under a private mktemp dir.
# Env: HEMOPAWS_APK=/path/to/app-release.apk, HEMOPAWS_ADB_SERIAL=<serial>,
#      HEMOPAWS_ANDROID_PACKAGE=dev.hemopaws.companion, HEMOPAWS_ANDROID_ACTIVITY=android.app.NativeActivity
# Defaults match Agent D's Android build: dist/android/HemoPaws-android-debug.apk (package dev.hemopaws.companion,
# launchable activity android.app.NativeActivity, minSdk 33, arm64-v8a).
set -u
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
. "$ROOT/tools/test/lib.sh"
cd "$ROOT"

TMPROOT="$(mktemp -d "${TMPDIR:-/tmp}/hp-test-android.XXXXXX")"
trap 'rm -rf "$TMPROOT"' EXIT

find_tool() {
  local name="$1" p d
  p=$(command -v "$name" 2>/dev/null || true)
  [ -n "$p" ] && { echo "$p"; return 0; }
  for d in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$ROOT/android/.toolchain/sdk" "$ROOT/android/.toolchain/sdk/build-tools/"* "$HOME/Android/Sdk" /opt/android-sdk /opt/android-sdk-linux /usr/lib/android-sdk; do
    [ -n "$d" ] && [ -d "$d" ] || continue
    p=$(find "$d" -type f -name "$name" 2>/dev/null | sort | tail -n1)
    [ -n "$p" ] && { echo "$p"; return 0; }
  done
  return 1
}

section "Android: release artifact"
APK="${HEMOPAWS_APK:-}"
if [ -z "$APK" ]; then
  for dir in dist/android android; do
    [ -d "$dir" ] || continue
    APK=$(find "$dir" -type f -name '*.apk' -not -path 'android/out/*' 2>/dev/null | sort | grep -iE 'release' | head -n1 || true)
    [ -z "$APK" ] && APK=$(find "$dir" -type f -name '*.apk' -not -path 'android/out/*' 2>/dev/null | sort | grep -viE 'unsigned|unaligned' | head -n1 || true)
    [ -n "$APK" ] && break
  done
fi
if [ -z "$APK" ] || [ ! -f "$APK" ]; then
  fail AND-APK-01 "APK not found under dist/android/ or android/ (HEMOPAWS_APK=${HEMOPAWS_APK:-unset}). REFUSING Android release."
  echo
  echo 'Android release gate: REFUSED (build or pass HEMOPAWS_APK=/path/to/apk first)'
  summary
  exit 1
fi
size=$(wc -c < "$APK" | tr -d ' ')
if [ "$size" -lt 10000 ]; then
  fail AND-APK-01 "$APK exists but is only ${size} bytes (not a real APK)"
else
  pass AND-APK-01 "APK present: $APK ($size bytes, sha256 $(sha256sum "$APK" | cut -c1-16)…)"
fi

section "Android: APK metadata, assets, privacy"
AAPT2=$(find_tool aapt2 || true)
AAPT=$(find_tool aapt || true)
APKANALYZER=$(find_tool apkanalyzer || true)
APKSIGNER=$(find_tool apksigner || true)
BADGING="$TMPROOT/badging.txt"
: > "$BADGING"
if [ -n "$AAPT2" ] && "$AAPT2" dump badging "$APK" > "$BADGING" 2>/dev/null && [ -s "$BADGING" ]; then
  BADGE_TOOL="aapt2"
elif [ -n "$AAPT" ] && "$AAPT" dump badging "$APK" > "$BADGING" 2>/dev/null && [ -s "$BADGING" ]; then
  BADGE_TOOL="aapt"
else
  BADGE_TOOL=""
fi

MIN_SDK=""; PKG="${HEMOPAWS_ANDROID_PACKAGE:-dev.hemopaws.companion}"; ACT="${HEMOPAWS_ANDROID_ACTIVITY:-android.app.NativeActivity}"
if [ -n "$BADGE_TOOL" ]; then
  MIN_SDK=$(grep -oE "minSdkVersion:'[0-9]+'" "$BADGING" | grep -oE '[0-9]+' | head -n1 || true)
  [ -z "$MIN_SDK" ] && MIN_SDK=$(grep -oE "sdkVersion:'[0-9]+'" "$BADGING" | grep -oE '[0-9]+' | head -n1 || true)
  [ -z "$PKG" ] && PKG=$(grep -oE "^package: name='[^']+'" "$BADGING" | sed "s/.*name='//; s/'//" | head -n1 || true)
  [ -z "$ACT" ] && ACT=$(grep -oE "^launchable-activity: name='[^']+'" "$BADGING" | sed "s/.*name='//; s/'//" | head -n1 || true)
fi
if [ -z "$MIN_SDK" ] && [ -n "$APKANALYZER" ]; then
  MIN_SDK=$("$APKANALYZER" manifest min-sdk "$APK" 2>/dev/null | tr -dc '0-9' || true)
  [ -z "$PKG" ] && PKG=$("$APKANALYZER" manifest application-id "$APK" 2>/dev/null | tr -d '\r\n' || true)
fi
if [ -n "$MIN_SDK" ]; then
  if [ "$MIN_SDK" -ge 33 ] 2>/dev/null; then
    pass AND-APK-02 "APK metadata inspected with $BADGE_TOOL/apkanalyzer: minSdk=$MIN_SDK (>=33), package=${PKG:-unknown}"
  else
    fail AND-APK-02 "minSdk=$MIN_SDK is below required 33 (Android 13)"
  fi
else
  SRC_MIN=$(find android -name AndroidManifest.xml -not -path '*/.toolchain/*' -not -path '*/out/*' -not -path '*/preview/*' 2>/dev/null | xargs -r grep -hoE 'minSdkVersion="[0-9]+"' 2>/dev/null | grep -oE '[0-9]+' | sort -n | head -n1 || true)
  if [ -n "$SRC_MIN" ]; then
    if [ "$SRC_MIN" -ge 33 ]; then
      skip AND-APK-02 "no aapt/aapt2/apkanalyzer to inspect APK; source declares minSdk=$SRC_MIN (>=33) — re-check APK with Android SDK build-tools"
    else
      fail AND-APK-02 "source declares minSdk=$SRC_MIN, below required 33"
    fi
  else
    skip AND-APK-02 "no aapt/aapt2/apkanalyzer and no minSdk found under android/; cannot verify minSdk>=33 (manual gate)"
  fi
fi

# Assets: every shared/generated file must be packaged byte-identical in the APK.
GEN_FILES=()
while IFS= read -r f; do [ -n "$f" ] && GEN_FILES+=("$f"); done < <(find shared/generated -type f 2>/dev/null | sort)
if [ "${#GEN_FILES[@]}" -eq 0 ]; then
  skip AND-APK-03 "shared/generated is empty; nothing to compare (Linux LNX-AST-01 fails separately)"
elif ! command -v unzip >/dev/null 2>&1; then
  skip AND-APK-03 "unzip not installed; cannot compare APK assets with shared/generated"
else
  ENTRIES="$TMPROOT/entries.txt"; unzip -Z1 "$APK" > "$ENTRIES" 2>/dev/null || true
  MATCHED=0; MISSING=0; BAD=0; DETAIL=""
  for g in "${GEN_FILES[@]}"; do
    base=$(basename "$g"); gh=$(sha256sum "$g" | cut -d' ' -f1)
    mapfile -t found < <(grep -E "(^|/)${base//./\\.}$" "$ENTRIES" || true)
    if [ "${#found[@]}" -eq 0 ]; then
      case "$base" in
        *.png) MISSING=$((MISSING + 1)); DETAIL="$DETAIL $base:missing" ;;
        *) DETAIL="$DETAIL $base:not-packaged(optional)" ;;
      esac
      continue
    fi
    for e in "${found[@]}"; do
      eh=$(unzip -p "$APK" "$e" 2>/dev/null | sha256sum | cut -d' ' -f1)
      if [ "$eh" = "$gh" ]; then MATCHED=$((MATCHED + 1)); DETAIL="$DETAIL $e=ok"; else BAD=$((BAD + 1)); DETAIL="$DETAIL $e=MISMATCH"; fi
    done
  done
  if [ "$BAD" -gt 0 ] || [ "$MISSING" -gt 0 ]; then
    fail AND-APK-03 "APK assets do not match shared/generated (expected e.g. assets/hero.png, assets/icon.png, assets/cat.png):$DETAIL"
  else
    pass AND-APK-03 "$MATCHED APK asset(s) under assets/ (and other entries) byte-match shared/generated:$DETAIL"
  fi
fi

# Keyboard contract: no IME / keyboard-capture component or permission.
TREE="$TMPROOT/xmltree.txt"
MANIFEST_DUMPED=0
if [ -n "$AAPT2" ] && "$AAPT2" dump xmltree "$APK" --file AndroidManifest.xml > "$TREE" 2>/dev/null && [ -s "$TREE" ]; then MANIFEST_DUMPED=1
elif [ -n "$AAPT" ] && "$AAPT" dump xmltree "$APK" AndroidManifest.xml > "$TREE" 2>/dev/null && [ -s "$TREE" ]; then MANIFEST_DUMPED=1
fi
if [ "$MANIFEST_DUMPED" = 1 ]; then
  if grep -qiE 'InputMethod|BIND_INPUT_METHOD|inputmethodservice' "$TREE"; then
    fail AND-APK-04 "APK manifest declares an IME/input-method component; Android build must not implement a keyboard"
  else
    pass AND-APK-04 "APK manifest has no IME/input-method service or BIND_INPUT_METHOD permission (no keyboard prop)"
  fi
elif grep -rqiE 'InputMethod|BIND_INPUT_METHOD|inputmethodservice' android --include='*.xml' --include='*.kt' --include='*.java' --include='*.gradle*' --include='*.blood' --include='*.c' --include='*.h' --exclude-dir=.toolchain --exclude-dir=out --exclude-dir=preview 2>/dev/null; then
  fail AND-APK-04 "Android sources reference an IME/input-method component"
else
  skip AND-APK-04 "no aapt/aapt2 xmltree available and no IME references found in android/ sources; verify manually"
fi

if [ -n "$APKSIGNER" ]; then
  if "$APKSIGNER" verify --print-certs "$APK" > "$TMPROOT/sig.txt" 2>&1; then
    pass AND-APK-05 "APK signature verifies ($(grep -m1 'certificate DN' "$TMPROOT/sig.txt" | sed 's/^.*: //' | cut -c1-60))"
  else
    fail AND-APK-05 "APK signature verification failed: $(tail -n 2 "$TMPROOT/sig.txt" | tr '\n' ' ')"
  fi
else
  skip AND-APK-05 "apksigner not available; verify release signature on the build machine"
fi

section "Android: device acceptance (adb)"
ADB=$(find_tool adb || true)
if [ -z "$ADB" ]; then
  skip AND-ADR-01 "adb not installed/not on PATH; device install/launch checks skipped"
else
  SERIAL="${HEMOPAWS_ADB_SERIAL:-}"
  if [ -z "$SERIAL" ]; then
    mapfile -t DEVS < <("$ADB" devices 2>/dev/null | awk 'NR>1 && $2=="device"{print $1}')
    if [ "${#DEVS[@]}" -eq 0 ]; then
      skip AND-ADR-01 "no authorized adb device connected (adb devices shows none)"
    elif [ "${#DEVS[@]}" -gt 1 ]; then
      skip AND-ADR-01 "multiple adb devices connected (${DEVS[*]}); set HEMOPAWS_ADB_SERIAL"
    else
      SERIAL="${DEVS[0]}"
    fi
  fi
  if [ -z "$SERIAL" ]; then
    skip AND-ADR-02 "no device selected; install skipped"
    skip AND-ADR-03 "no device selected; launch skipped"
    skip AND-ADR-04 "no device selected; overlay flow skipped"
  else
    ADBX=("$ADB" -s "$SERIAL")
    sdk=$("${ADBX[@]}" shell getprop ro.build.version.sdk 2>/dev/null | tr -dc '0-9')
    rel=$("${ADBX[@]}" shell getprop ro.build.version.release 2>/dev/null | tr -d '\r\n')
    pass AND-ADR-01 "device $SERIAL connected (Android $rel, API ${sdk:-unknown})"
    if [ -n "$sdk" ] && [ "$sdk" -lt 33 ] 2>/dev/null; then
      fail AND-ADR-01 "device runs API $sdk; acceptance requires Android 13 (API 33) or newer"
    fi
    if "${ADBX[@]}" install -r "$APK" > "$TMPROOT/install.txt" 2>&1 && grep -q 'Success' "$TMPROOT/install.txt"; then
      pass AND-ADR-02 "adb install -r succeeded (existing app data preserved)"
    else
      fail AND-ADR-02 "adb install -r failed: $(tail -n 2 "$TMPROOT/install.txt" | tr '\n' ' ')"
    fi
    PKG="${PKG:-dev.hemopaws.companion}"; ACT="${ACT:-android.app.NativeActivity}"
    COMP="$PKG/$ACT"
    if "${ADBX[@]}" shell am start -W -n "$COMP" > "$TMPROOT/launch.txt" 2>&1 && ! grep -qiE 'Error|Exception' "$TMPROOT/launch.txt"; then
      sleep 2
      pid=$("${ADBX[@]}" shell pidof "$PKG" 2>/dev/null | tr -d '\r\n')
      if [ -n "$pid" ]; then
        pass AND-ADR-03 "launched $COMP; process running (pid $pid)"
      else
        fail AND-ADR-03 "am start reported success but $PKG process is not running"
      fi
    else
      fail AND-ADR-03 "could not launch $COMP: $(tail -n 3 "$TMPROOT/launch.txt" | tr '\n' ' ')"
    fi
    ops=$("${ADBX[@]}" shell appops get "$PKG" SYSTEM_ALERT_WINDOW 2>/dev/null | tr -d '\r' || true)
    if echo "$ops" | grep -qi 'allow'; then
      pass AND-ADR-04 "overlay permission granted (appops: $(echo "$ops" | tr '\n' ' ' | cut -c1-80)); confirm cat overlays other apps manually"
    else
      skip AND-ADR-04 "overlay permission not granted yet (appops: ${ops:-unknown}); grant via app/Settings and re-run"
    fi
  fi
fi

section "Android: manual device acceptance (not automatable here)"
skip AND-MAN-01 "overlay flow: first run asks for 'Display over other apps'; denial keeps app usable and re-prompts on next start"
skip AND-MAN-02 "timer: start focus -> countdown runs; pause -> stops; resume -> continues; survives screen off/lock"
skip AND-MAN-03 "tasks: add a task, mark complete, reopen app -> task state persisted"
skip AND-MAN-04 "audit: after timer + task actions, Audit tab shows rows and no task text/typed content"
skip AND-MAN-05 "no keyboard prop: app shows no keyboard/IME and collects no typed text anywhere (check notification/lockscreen/overlay)"
skip AND-MAN-06 "reboot/background limits: timer notification/overlay recovers after reboot; battery optimization documented"

echo
echo 'Manual Android checklist details: docs/TESTING.md (AND-MAN-01..06).'
summary
