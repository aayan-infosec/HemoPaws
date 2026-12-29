# HemoPaws pre-release test suite

Owner-runnable release checks, separate from ad-hoc developer verification. Nothing here
touches your real HemoPaws database: scripts use temp `HOME`/`XDG_STATE_HOME` dirs and clean
up only the temp dirs they create. Android installs use `adb install -r` (keeps app data).

## Commands

Run from the HemoPaws project root:

```sh
# 1. Linux automated suite (Blood, build, launcher, assets, smoke, guard, static contracts, X11/Wayland)
bash tools/test/run-all.sh

# 2. Android 13+ release gate (refuses without an APK; inspects APK, installs/launches on adb device if present)
HEMOPAWS_APK=android/app/build/outputs/apk/release/app-release.apk bash tools/test/run-android-release.sh
# or auto-discover: bash tools/test/run-android-release.sh

# 3. Windows packaging checks + manual checklist pointer (honest UNVERIFIED if no exe/build script)
bash tools/test/run-windows-checks.sh

# 4. Extension isolated browser test (needs Playwright; run-all skips it if Playwright is absent)
node tests/guard.cjs
```

Useful environment variables:

| Variable | Script | Meaning |
| --- | --- | --- |
| `HP_SKIP_BUILD=1` | run-all | skip `./build.sh` (use existing binary) |
| `HP_SKIP_APP_SMOKE=1` | run-all | skip launching the GTK app (smoke + display tests) |
| `HEMOPAWS_APK` | android | explicit APK path (otherwise auto-discovers under `android/`) |
| `HEMOPAWS_ADB_SERIAL` | android | pick a device when several are connected |
| `HEMOPAWS_ANDROID_PACKAGE` / `HEMOPAWS_ANDROID_ACTIVITY` | android | override package / launch activity if not readable from badging |
| `HEMOPAWS_WIN_EXE` / `HEMOPAWS_WIN_BUILD` | windows | explicit exe / build-script paths |

Scripts print `PASS`, `FAIL`, `SKIP` per case and a summary; exit code is nonzero when any
`FAIL` exists. `SKIP` means a tool/device/artifact was missing — it is not a pass.

## Linux automated cases (`tools/test/run-all.sh`)

| ID | Preconditions | Steps | Expected result |
| --- | --- | --- | --- |
| LNX-BLD-01 | `blood` on PATH | cd `planner`; `blood check`; `blood test` | Both exit 0; all Blood unit tests (timer, tasks, guard, audio, session) pass. |
| LNX-BLD-02 | Linux build deps installed (GTK3, layer-shell, appindicator, wayland-scanner), `HP_SKIP_BUILD` unset | `./build.sh` | Exit 0; executable rebuilt at `bin/HemoPaws` (root `./HemoPaws` compat symlink accepted); `bin/hp-idle` present; `icon.png` / `browser-extension/cat.png` refreshed and matching shared assets. |
| LNX-LCH-01 | `hemopaws`, `install-desktop.sh` present | Verify `hemopaws` execs `bin/HemoPaws` (root `./HemoPaws` compat accepted) and that it is the only root `hemopaws*` launcher; run `install-desktop.sh` twice with temp `XDG_DATA_HOME` | Launcher delegates to the built binary (`bin/HemoPaws` resolves executable); exactly one `hemopaws.desktop`; `Exec="$ROOT/hemopaws"`. |
| LNX-AST-01 | `shared/generated/` exists | List generated files | At least one shared generated asset exists. |
| LNX-AST-02 | Generated assets + consumer copies exist | SHA-256 compare `icon.png`, `browser-extension/cat.png`, `android/**`, `windows/**` copies against `shared/generated/*` by basename | Every consumer copy is byte-identical to its shared source; `icon.png` matches `browser-extension/cat.png`. |
| LNX-SMK-01 | `HemoPaws` built, display or `xvfb-run` | Run `smoke.sh` with temp state dirs (adds private task, completes it, runs timer, restarts app) | Completed task = 1, focus seconds = 1, rounds = 2 after restart, integrity `ok`, `Focus completed` audit = 1. |
| LNX-SMK-02 | `HemoPaws`, `sqlite3` | Fresh smoke run in temp state; query audit for task/site/`private` text; `PRAGMA integrity_check` | Audit has rows, zero task/site/private text leaks, integrity `ok`. |
| LNX-GRD-01 | `playwright` resolvable from `tests/` | `node tests/guard.cjs` (disposable Chromium profile, fixture pages, local state server, real extension copy) | `www.instagram.com` covered during focus; cat "Go back" returns to prior page; reload stays covered; pause uncovers; `instagram.com.example.org` not covered. |
| LNX-GRD-02 | `browser-extension/manifest*.json` | Static manifest contract check via `node tools/test/check-static.cjs manifest` | MV3, host permission only `http://127.0.0.1:8765/*`, permissions only `storage`, content scripts only `http://*/*` and `https://*/*`, background.js targets local state endpoint. |
| LNX-INP-01 | `planner/bridge.c` | Static check `hp_key_mask()` body and key handler | Returns `0` or a single-bit mask (`1 << key`); no key-content APIs (`XLookupString`, `gdk_keyval_to_unicode`, `XRecord`, `gdk_event_get_string`, etc.); GTK key handler records timestamp only. |
| LNX-CAT-01 | `planner/*.blood`, `bridge.c` | Static wiring check | Cat click enqueues event 8; event 8 opens controls (window 10); `render()` plays effect via `play_effect` only when key-sounds setting 49 > 0 and react-to-input toggle 47 is on. Audibility = LNX-MAN-03. |
| LNX-WIN-01 | `planner/main.blood`, `bridge.c`, `lib.blood` | Static wiring check | `render()` calls `Desktop.pose()` unconditionally; `hp_pose()` depends on `last_input`, not controls-window visibility; `hp_show()` does not touch `last_input`; `hp_reaction` export exists. Visible check = LNX-MAN-04. |
| LNX-DSP-01 | `HemoPaws` built; real `DISPLAY` or `xvfb-run` | Run `smoke.sh` on X11 display / under `xvfb-run -a` | Smoke passes on X11 backend. |
| LNX-DSP-02 | `WAYLAND_DISPLAY` set, `hp-idle` built, wayland-client + gtk-layer-shell present | Binary and pkg-config presence check | `hp-idle` exists and layer-shell libs available. Compositor overlay behaviour = LNX-MAN-01. |

## Linux manual / visual cases

| ID | Preconditions | Steps | Expected result |
| --- | --- | --- | --- |
| LNX-MAN-01 | Wayland session with layer-shell compositor (e.g. Sway/Hyprland) | `./hemopaws`; observe cat; start focus; switch workspaces/fullscreen app | Cat stays above normal windows, click/drag works, focus state is visible; no crash. |
| LNX-MAN-02 | X11 or XWayland desktop | `./hemopaws`; open controls; click another window; hide controls from tray | Cat stays visible always-on-top; hidden controls don't reappear until cat/tray opened. |
| LNX-MAN-03 | Audio output available | Cat tab: enable "React to input activity", set key sounds to Soft/Clicky/Wooden; click cat, type/move input while controls are hidden | Controls open on cat click; distinct click/key sound is audible; Silent keys disables it. |
| LNX-MAN-04 | Audio/visual observation | Hide controls via tray "Hide controls"; move mouse/type; show controls again | Cat reacts (pose change) even while controls window is hidden. |
| LNX-MAN-05 | Real desktop | Run `./install-desktop.sh`; launch HemoPaws from app menu; add a task, run timer, quit via tray; relaunch | Single app-menu entry opens the app; task/timer state persists; Quit leaves no process behind. |

## Android 13+ acceptance cases (`tools/test/run-android-release.sh`)

| ID | Preconditions | Steps | Expected result |
| --- | --- | --- | --- |
| AND-APK-01 | Release APK built or `HEMOPAWS_APK` set | Script discovers APK under `android/` (prefers `*release*`) or uses env | APK exists and is > 10 KB. Missing APK → FAIL and immediate refusal (exit 1). |
| AND-APK-02 | `aapt2`/`aapt`/`apkanalyzer` available (auto-found in `ANDROID_HOME`, `~/Android/Sdk`, `/opt/android-sdk`) | Dump badging / manifest min-sdk | `minSdk >= 33` (Android 13); package name reported. Without tools, falls back to source `minSdk` as SKIP, never a silent pass. |
| AND-APK-03 | `unzip`, shared assets exist | List APK entries by basename of each `shared/generated/*`, SHA-256 compare extracted bytes | Every generated shared asset is packaged byte-identical; none missing/mismatched. |
| AND-APK-04 | `aapt`/`aapt2` xmltree available (or source fallback) | Dump `AndroidManifest.xml` tree; grep for `InputMethod`, `BIND_INPUT_METHOD`, `inputmethodservice` | No IME/keyboard service or permission; "no keyboard prop". |
| AND-APK-05 | `apksigner` available | `apksigner verify --print-certs` on APK | Signature verifies for release APK. |
| AND-ADR-01 | `adb` on PATH/SDK, authorized device connected | `adb devices`, `getprop ro.build.version.sdk/release` | Exactly one device (or `HEMOPAWS_ADB_SERIAL`) and API >= 33. Missing adb/device → SKIP. |
| AND-ADR-02 | Device selected | `adb -s SERIAL install -r APK` | Output contains `Success`; existing app data preserved. |
| AND-ADR-03 | Install succeeded | `adb shell am start -W -n pkg/activity`; `pidof pkg` | Launch reports no error and process is running. |
| AND-ADR-04 | App launched | `adb shell appops get pkg SYSTEM_ALERT_WINDOW` | If `allow`: PASS (overlay granted); otherwise SKIP with prompt to grant in UI and re-run. |
| AND-MAN-01 | Physical Android 13+ device, fresh install | Launch app; when overlay permission prompt/flow appears, deny first, then grant via "Display over other apps"; return to app | Denial leaves app usable and explains why overlay is off; granting shows cat overlay when enabled; re-prompt works. |
| AND-MAN-02 | App running, overlay granted | Tap Start on focus timer; wait ~10 s; Pause; wait; Resume; lock screen and unlock | Countdown advances, pause freezes it, resume continues; timer/service survives screen off briefly and state is consistent on return. |
| AND-MAN-03 | App running | Add a task "buy milk"; mark it complete; add a second task; force-stop and relaunch app | Completed task appears as done; second task still queued; task text persisted. |
| AND-MAN-04 | App running | After AND-MAN-02/03 open Audit tab (or query app DB via debug build) | Audit rows exist for predefined actions (e.g. focus completed, task events) and contain no task text or typed content. |
| AND-MAN-05 | Device with Gboard/soft keyboard | Use app normally; tap every text field; type in another app; inspect manifest/permissions and notifications | HemoPaws never presents its own keyboard/IME, never requests key/typed-content capture, and no typed text is stored or logged. |
| AND-MAN-06 | Physical device | Reboot device; check notification/overlay/timer state and battery usage after 30 min idle | App recovers without crash; timer/overlay state is correct or clearly reported; background/battery behavior acceptable and documented. |

## Windows checks (`tools/test/run-windows-checks.sh`)

| ID | Preconditions | Steps | Expected result |
| --- | --- | --- | --- |
| WIN-BLD-01 | Windows build script under `windows/` or `HEMOPAWS_WIN_BUILD` | Find script; `bash -n` for `.sh`; grep HemoPaws | Script present and basic checks pass. Absent → SKIP/UNVERIFIED. |
| WIN-BLD-02 | Windows `.exe` under `windows/`/`dist/` or `HEMOPAWS_WIN_EXE` | Check size, `MZ` magic, `file` output | PE executable present. Absent/not PE → SKIP or FAIL; Windows stays UNVERIFIED until built. |
| WIN-BLD-03 | Shared generated assets and loose Windows copies | SHA-256 compare by basename under `windows/`/`dist/` | Loose copies match shared source; none found → SKIP (may be embedded). |
| WIN-BLD-04 | Both script and exe exist | Presence check | Pair exists; provenance confirmed manually via WIN-MAN-01. |
| WIN-MAN-01 | Windows 10/11 x64 + toolchain | Run the Windows build script from clean checkout | Regenerates `HemoPaws.exe` from current sources without Linux-only tools. |
| WIN-MAN-02 | Built exe | Launch `HemoPaws.exe` | Tray icon appears; cat visible; click/drag opens/moves; controls usable. |
| WIN-MAN-03 | Exe running | Start/pause/reset timer; add/complete task; quit from tray; relaunch | Timer and task state persisted across restart. |
| WIN-MAN-04 | Exe running | Perform actions; open audit view | Only predefined action rows; no task text, typed keys or site text. |
| WIN-MAN-05 | Exe running | Type in other apps; enable input reaction | Cat reacts only to input-activity timing; no typed characters are captured or stored. |
| WIN-MAN-06 | Test machine | Uninstall/delete app; inspect `%APPDATA%`/`%LOCALAPPDATA%` and startup entries | Only documented app data remains; remove it manually; no stray autostart entries. |

## Extension cases

| ID | Preconditions | Steps | Expected result |
| --- | --- | --- | --- |
| LNX-GRD-01 | `tests/` has Playwright + Chromium installed | `node tests/guard.cjs` | Fixture-only browser test passes: see LNX-GRD-01 above; temp profile/extension copies are removed by the test. |
| LNX-GRD-02 | Extension files present | `node tools/test/check-static.cjs manifest` | Manifest/permissions/content-script/background contract as above. |

See [docs/TESTING.md](../docs/TESTING.md) for strategy, tool prerequisites, current baseline and limitations.
