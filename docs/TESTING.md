# HemoPaws testing and pre-release gates

This document is for the owner's pre-release acceptance, separate from developer ad-hoc
checks. The runnable suite lives in `tools/test/`; the full case catalog (IDs, preconditions,
steps, expected results) lives in [tests/README.md](../tests/README.md). This page explains
how to run it, what each gate protects, manual acceptance checklists, and known limits.

## 1. Commands (run from the HemoPaws project root)

```sh
# Linux: everything automatable on this machine
bash tools/test/run-all.sh

# Android 13+ release gate. Refuses to pass if the APK is missing.
bash tools/test/run-android-release.sh
# or point at a specific APK / device:
HEMOPAWS_APK=/abs/path/app-release.apk HEMOPAWS_ADB_SERIAL=XXXX bash tools/test/run-android-release.sh

# Windows packaging checks (honest UNVERIFIED if no build script/exe exists)
bash tools/test/run-windows-checks.sh

# Extension isolated test alone (needs Playwright)
node tests/guard.cjs

# Fast rerun without rebuilding or launching the GTK app:
HP_SKIP_BUILD=1 HP_SKIP_APP_SMOKE=1 bash tools/test/run-all.sh
```

Exit status: `0` when there are no `FAIL`s (SKIPs allowed), nonzero otherwise. Every script
prints `PASS`/`FAIL`/`SKIP` per test ID and a final summary. All app state used by tests is in
fresh temp dirs; the scripts only remove their own `mktemp` dirs and never delete repo or
user files. `run-android-release.sh` uses `adb install -r` (keeps app data).

Tool discovery for Android: the script checks `PATH`, `ANDROID_HOME`, `ANDROID_SDK_ROOT`,
`~/Android/Sdk`, `/opt/android-sdk`, `/usr/lib/android-sdk` for `adb`, `aapt`, `aapt2`,
`apkanalyzer`, `apksigner`. Missing tools produce `SKIP` with the exact manual fallback.

## 2. Gate summary

| Gate | Script | Blocking? | What it proves |
| --- | --- | --- | --- |
| Linux build + Blood units | `run-all.sh` (LNX-BLD-01/02) | Yes (FAIL) | `blood check`, `blood test`, `./build.sh` produce a fresh binary and `hp-idle`. |
| Launcher single entry | `run-all.sh` (LNX-LCH-01) | Yes | `./hemopaws` is the one entry point and execs `bin/HemoPaws` (root `./HemoPaws` compat accepted); `install-desktop.sh` is idempotent and creates one `hemopaws.desktop` pointing at `./hemopaws`. |
| Shared assets | `run-all.sh` (LNX-AST-01/02) | Yes | `shared/generated/` is populated and every consumer copy (`icon.png`, `browser-extension/cat.png`, Android assets, loose Windows assets found) is byte-identical. |
| App smoke | `run-all.sh` (LNX-SMK-01/02) | Yes | Timer, task add/complete, restart persistence, DB integrity, audit rows and audit privacy (no task/site/`private` text). |
| Guard extension | `run-all.sh` (LNX-GRD-01/02) | Yes when Playwright present; SKIP otherwise | Real extension in disposable Chromium profile with fixture pages: host matching incl. look-alike rejection, cat click goes back, pause uncovers. Static manifest contract always runs. |
| Input contract (in-app only) | `run-all.sh` (LNX-INP-01) | Yes | No `/dev/input`/evdev code in `bridge.c`; main window `w[10]` handles GTK key-press/key-release; `hp_key_mask()` returns `0` or transient single-bit in-app mask; no key content captured/logged; key sounds use fresh in-app key bits, never pose/cursor fallback. See [INPUT_SECURITY.md](INPUT_SECURITY.md). |
| Cat click / reaction | `run-all.sh` (LNX-CAT-01, LNX-WIN-01) | Yes (static) | Event 8 opens controls and sound path is gated by key-sound setting; pose/reaction comes from `last_input` independent of controls-window visibility. Audible/visual proof is manual. |
| Display backends | `run-all.sh` (LNX-DSP-01/02) | FAIL where testable; SKIP if environment lacks backend | X11 smoke under real DISPLAY or `xvfb-run`; Wayland session presence + `hp-idle` + layer-shell libs. |
| Android artifact | `run-android-release.sh` (AND-APK-01..05) | Yes (refuses if APK missing) | APK exists, minSdk >= 33, shared assets byte-match inside APK, no IME/keyboard component, signature verifies if `apksigner` available. |
| Android device | `run-android-release.sh` (AND-ADR-01..04) | FAIL when device present and step fails; SKIP without adb/device | Install with `-r`, launch resolves and process runs, overlay permission state reported. |
| Android manual | AND-MAN-01..06 | Manual | Overlay prompt/denial/grant, timer start/pause, task persistence, audit row, no keyboard prop, reboot/battery. |
| Windows | `run-windows-checks.sh` (WIN-BLD-01..04, WIN-MAN-01..06) | SKIP/UNVERIFIED unless artifacts exist | Build script + PE exe + loose asset consistency if present; otherwise explicitly UNVERIFIED. |
| Windows manual | WIN-MAN-01..06 | Manual on Windows | Build, launch, timer/task persistence, audit privacy, no key capture, cleanup. |

## 3. Test case catalog

All 44 cases (14 Linux automated, 5 Linux manual, 15 Android, 10 Windows, plus the extension
cases are counted in Linux automated) are specified with preconditions, steps and expected
results in [tests/README.md](../tests/README.md#linux-automated-cases-toolstestrun-allsh).
ID ranges:

- **LNX-BLD-01..02** — Blood unit tests, release build.
- **LNX-LCH-01** — launcher single entry and idempotent desktop install.
- **LNX-AST-01..02** — shared generated asset presence and consistency.
- **LNX-SMK-01..02** — timer/task/persistence/audit smoke and audit privacy.
- **LNX-GRD-01..02** — extension isolated browser test and manifest contract.
- **LNX-INP-01** — in-app-only keyboard contract: no `/dev/input`/evdev, single-key in-app mask, no keyboard content capture or logging, no pose/cursor key-sound fallback ([INPUT_SECURITY.md](INPUT_SECURITY.md)).
- **LNX-CAT-01** — cat click opens controls and triggers gated sound path.
- **LNX-WIN-01** — input reaction works when controls window is hidden.
- **LNX-DSP-01..02** — X11 smoke and Wayland availability.
- **LNX-MAN-01..05** — Wayland overlay, X11 always-on-top, audible click sound, visible hidden-window reaction, desktop entry/first-run persistence.
- **AND-APK-01..05** — APK presence, minSdk>=33, shared asset match, no keyboard/IME prop, signature.
- **AND-ADR-01..04** — adb device/API, install, launch, overlay permission state.
- **AND-MAN-01..06** — overlay permission flow, timer start/pause, task add/complete, audit row, no keyboard prop, reboot/background limits.
- **WIN-BLD-01..04** — build script, PE exe, shared asset copies, script/exe pair.
- **WIN-MAN-01..06** — Windows build, launch, persistence, audit privacy, no key capture, cleanup.

### Android manual acceptance steps (physical Android 13+ device)

1. **AND-MAN-01 overlay flow** — fresh install: launch, trigger overlay permission. Deny: app
   stays usable, overlay off, clear reason shown. Grant via "Display over other apps" (or
   in-app button): cat overlay appears over another app; toggle off/on works; restart keeps
   granted state.
2. **AND-MAN-02 timer** — Start focus, wait ~10 s, Pause, wait, Resume, lock/unlock.
   Expected: countdown advances only while running; pause freezes; resume continues; no drift
   or crash across lock.
3. **AND-MAN-03 tasks** — add "buy milk", complete it, add "second", force-stop app, relaunch.
   Expected: "buy milk" shown done, "second" still queued.
4. **AND-MAN-04 audit** — after above, open Audit tab. Expected: rows for predefined actions
   only; no task text, no typed content.
5. **AND-MAN-05 no keyboard prop** — HemoPaws declares no IME/keyboard service and asks for no
   key/typed-text capture; typing with Gboard or hardware keyboard is never stored or logged;
   input reaction uses idle timing only.
6. **AND-MAN-06 reboot/background limits** — reboot, check notification/timer/overlay and
   battery use after idle. Expected: recovers or reports state honestly; battery optimization
   documented; no crash loop.

### Windows manual acceptance steps

Use a Windows 10/11 x64 machine. **WIN-MAN-01** run the Windows build script from a clean
checkout and confirm it produces `HemoPaws.exe` without Linux-only tooling. **WIN-MAN-02**
launch the exe: tray icon and cat appear, click/drag and controls work. **WIN-MAN-03**
start/pause/reset timer, add/complete a task, quit from tray, relaunch: state persisted.
**WIN-MAN-04** check audit view shows predefined rows without task/site text. **WIN-MAN-05**
type in other apps with input reaction on: no typed characters reach or appear in HemoPaws.
**WIN-MAN-06** uninstall/clean up: only documented app data under `%APPDATA%`/`%LOCALAPPDATA%`
remains; no stray autostart entries.

## 4. Current baseline and known limitations

- **Baseline recorded 2026-12-29 (pre-release suite creation, mid-edit tree):**
  - `HP_SKIP_BUILD=1 bash tools/test/run-all.sh` → **12 PASS, 0 FAIL, 2 SKIP** (SKIP: LNX-BLD-02 intentionally skipped; LNX-GRD-01 Playwright not installed). Full `./build.sh` was not run by QA while app source was being edited.
  - `bash tools/test/run-android-release.sh` (after Agent D's APK landed at `dist/android/HemoPaws-android-debug.apk`) → **5 PASS, 0 FAIL, 10 SKIP**: APK present, minSdk=33, package `dev.hemopaws.companion`, all 4 `assets/*` byte-match shared/generated, no IME/keyboard prop, debug signature verifies via bundled `aapt2`/`apksigner`; SKIP = no adb device connected (AND-ADR-01..04) + manual AND-MAN-01..06.
  - `bash tools/test/run-windows-checks.sh` → **2 PASS, 0 FAIL, 8 SKIP**: `windows/build.ps1` passes WIN-BLD-01; `windows/assets/{cat,icon}.png` match shared/generated (WIN-BLD-03; no loose `hero.png`); no `.exe` yet, so Windows release is **UNVERIFIED** (WIN-BLD-02/04 + WIN-MAN-01..06 SKIP).
  - `node tests/guard.cjs` → **not run**: Playwright/Chromium not installed in this environment.
- **Android tests need an APK and a physical/emulated Android 13+ device.** Without them the
  script refuses (missing APK) or reports SKIP (no adb/device/framework tools). `minSdk`,
  IME absence, assets and signature are only truly verified when `aapt2`/`apkanalyzer`,
  `unzip` and `apksigner` are installed. Emulator-only results do not replace AND-MAN-06 on a
  physical device.
- **Android manual cases (overlay flow, timer, tasks, audit, keyboard, reboot/battery) are
  not automated** in this suite; there is no instrumentation/UI Automator harness yet.
- **Windows is UNVERIFIED unless a build script and PE exe exist.** `run-windows-checks.sh`
  only inspects files on Linux; it cannot execute or smoke-test the app.
- **Extension browser test requires Playwright + Chromium.** Install with
  `cd tests && npm init -y && npm i playwright && npx playwright install chromium`; otherwise
  LNX-GRD-01 is SKIP (only the static manifest contract runs). For Brave Origin Nightly, load
  the unpacked `browser-extension/` manually and follow README steps, including "Allow in
  Private" for private windows.
- **Cat click sound and hidden-window reaction automated checks are static wiring checks**
  (`LNX-CAT-01`, `LNX-WIN-01`); audible/visual confirmation is manual (LNX-MAN-03/04).
  `hp_key_mask()` currently returns `0` (valid single-bit contract, no key held reported), so
  the test passes on the contract but does not prove live key-mask propagation.
- **Wayland overlay behaviour depends on the compositor implementing layer-shell.** The suite
  only checks session presence, `hp-idle`, and library availability; live overlay is
  LNX-MAN-01. X11 smoke under `xvfb-run` checks the app runs/persists, not window stacking.
- **Linux smoke uses the app's `HEMOPAWS_SMOKE=1` mode** and checks the SQLite state in a
  temp `XDG_STATE_HOME`; it does not click real GTK widgets. Real GUI interactions remain
  manual (LNX-MAN-01..05).
