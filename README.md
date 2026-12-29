# HemoPaws

**Version 0.2 — Moonlit Marrow + Clove.** A local focus timer with an animated desk cat for Linux (x86-64 preview build). HemoPaws keeps
tasks, sessions, sounds, guard rules and an audit log on this machine. No account or network
service is needed.

## Platforms

- **Linux (ready, preview):** run `./hemopaws`. Moonlit Marrow skeleton cat, full labelled keyboard with paws, cursor-following eyes, cat click sound, and Hyprland gaze. Keys light up only while you type inside HemoPaws; see **Keyboard privacy** below.
- **Android 13+ (APK artifact gate passed, device test pending):** [android/README.md](android/README.md) · APK at `dist/android/HemoPaws-android-debug.apk` (debug-signed, arm64-v8a). Build with `sh android/build.sh`; install with `adb install -r dist/android/HemoPaws-android-debug.apk`. Native-only: Blood renders and runs the app; C glue is lifecycle/input/framebuffer only; no Kotlin/Java. Scope is a compact native companion (timer, three task rows, audit dots), not full Linux parity; no keyboard prop and no browser Guard.
- **Windows (source + build scripts, unverified on Windows):** [windows/README.md](windows/README.md). `blood check`/`blood test` pass; no `.exe` was produced here because this Linux host has no Windows SDK/MSVC headers. Build on Windows with `windows\build.ps1`.

Pre-release test commands and the 44-case checklist are in [docs/TESTING.md](docs/TESTING.md) and [tests/README.md](tests/README.md).

## Run

From the HemoPaws folder run `./hemopaws`. It is the only entrypoint you need: the launcher
changes into the project folder and runs `bin/HemoPaws`, running `./build.sh` first if the
binary is missing.

Compiled files live in `bin/`: `bin/HemoPaws` (the app) and `bin/hp-idle` (the Wayland idle
helper). `icon.png` stays in the project root because the app reads it relative to the working
directory. `./hemopaws` is the only entrypoint; do not launch `bin/HemoPaws` directly from
another folder.

`./install-desktop.sh` writes a desktop entry whose `Exec` points at `"$base/hemopaws"` with
`Path` set to the project folder, so the application menu uses the same entrypoint.

The desktop needs GTK 3, libayatana-appindicator3, gtk-layer-shell, Cairo, GLib, SQLite,
PulseAudio client libraries (PipeWire with PulseAudio support works), libX11 and libXss.
Wayland overlay support depends on the compositor implementing layer-shell. X11 uses an
always-on-top window.

Run `./install-desktop.sh` for a per-user launcher in
`${XDG_DATA_HOME:-~/.local/share}/applications`. Run it again if the folder moves. Startup at
login is optional and not installed.

## Controls

HemoPaws lives in the system tray (StatusNotifier/AppIndicator, for example a Waybar tray or
a desktop with an AppIndicator extension).

### Cat and tray

- **Click the cat** to open the HemoPaws controls. A quick left click or right click both work.
- **Drag the cat** to move it anywhere on the work area; its position is remembered. The Cat
  tab also has **Move cat to bottom left** and **Move cat to bottom right**.
- **Hold the cat** (about a third of a second without moving) to pet it. It purrs when
  **Purr and timer sounds** is enabled in Setup.
- The tray menu shows the countdown and offers **Start or pause**, **Tasks**,
  **Hide controls**, **Hide cat** / **Show cat**, and **Quit HemoPaws**.
  **Hide controls** hides the main window, not the cat. **Hide cat** hides the companion; use
  **Show cat** in the tray to bring it back. Choosing the tray's HemoPaws entry, or clicking
  the cat, opens the controls. Closing the main window does not quit the app; use **Quit
  HemoPaws** in the tray.

### Focus, tasks and settings

- **Focus tab:** **Start**/**Pause**, **Reset**, **Skip**, and **+1 min** / **−1 min**.
  Drag the timer vertically or scroll on it to change minutes. The banner shows Focus, Break
  or Long break.
- **Tasks:** type in **Add a task and press Enter** and press **Add**. **Finish current**,
  **Next task** and **Remove** manage the queue shown under the timer.
- **Week:** pick a day from the dropdown to review completed tasks and focus time.
- **Cat tab:** choose a skin (Moonwisp, Emberveil, Ashfable, Boneshade, Ivory Haunt, Mistpurr,
  Midnight Charm, Patchwork Spook, Dusk Lantern, Cloud Phantom, Clove — pink-violet butterfly-inspired palette), hats (including Ghost Hood,
  Pumpkin Cap, Moon Halo, Clove Mask), glasses (including Monocle), collar (including Moon Charm), desk
  items (**Keyboard**, **Mouse**), size, key sounds, and whether the cat **reacts to keyboard
  activity** inside HemoPaws. The keyboard shows numbers, QWERTY rows, a spacebar and animated
  paws; the mouse highlights on click. The desk clock is off by default and can be enabled with
  **Show clock on cat** in Setup.
- **Sounds tab:** start or stop any of eleven locally synthesized channels (rain, ocean, wind,
  thunder, stream, fire, birds, crickets, white, pink, brown), adjust per-channel and master
  volume, or use the **Rainy study** and **Campfire** mixes. **Stop all** silences everything.
- **Setup tab:** focus, break and long-break minutes, sessions before a long break, **Quiet
  breaks in the corner**, **Automatically resume focus**, **Purr and timer sounds**,
  **Show clock on cat** (off by default), and **Blood Mode (blood cat + drops)** (off by
  default).
- **Audit tab:** the latest 150 matching events, filterable by action or IST date (UTC+05:30).
  **Refresh log** reloads the view.

### Keyboard privacy (Linux)

HemoPaws never opens `/dev/input`, never needs the `input` group or any extra permission, and
does not track keys typed in other applications. The cat's keyboard only lights up and animates
while you are typing inside a HemoPaws text field, and key sounds play only for those in-app
keystrokes. Cursor movement, idle/resume notifications, petting and mouse clicks never trigger
key sounds or the typing pose.

## Guard and the browser extension

Guard covers distracting sites while a focus session is actually running. It needs the
[companion browser extension](browser-extension/README.md); HemoPaws serves its local state
at `http://127.0.0.1:8765/state/extension`.

### Brave Origin Nightly setup (per user)

1. Start HemoPaws and open the **Guard** tab.
2. Enter the domains you want covered (for example `example.com, news.ycombinator.com`; full
   links are accepted and reduced to their host). Press **Copy extension folder path**; this
   copies the absolute path of the `browser-extension` folder.
3. In Brave Origin Nightly open `brave://extensions`, turn on **Developer mode**, click
   **Load unpacked**, and select the copied `browser-extension` folder (the one containing
   `manifest.json`). Pin **HemoPaws Focus Guard** if you want its toolbar button.
4. To cover **private windows**, open the extension's **Details** and enable **Allow in
   Private**. Brave disables extensions in private windows unless this is allowed.
5. Back in HemoPaws → **Guard**, press **Save sites and enable Guard**. Alternatively press
   **Save sites** and then turn on **Cover distracting sites during focus** yourself.
   **Saving sites alone does not enable Guard.**
6. Reload listed sites that were already open before the extension was installed, then keep
   or open any regular web page with the extension enabled. Within a few seconds HemoPaws
   should show **Extension connected**.

Chrome, Edge, Vivaldi and other Chromium browsers use the same steps on their extensions
pages (`chrome://extensions`, `edge://extensions`, `vivaldi://extensions`); Chrome calls the
private-window setting **Allow in Incognito**. Firefox setup is covered in the
[extension README](browser-extension/README.md).

### Guard controls and connection status

The Guard tab has a site list, **Save sites**, **Save sites and enable Guard**,
**Copy extension folder path**, and the **Cover distracting sites during focus** switch.
Guard covers pages only when the switch is on, a focus phase is running, and HemoPaws has
at least one valid saved domain. Breaks, pauses and idle states are always uncovered.

Two status lines explain the current state:

| Status text | Meaning |
| --- | --- |
| `Port 8765 unavailable. Close the other guard service and restart.` | HemoPaws could not listen on `127.0.0.1:8765`. Quit the other program using that port and restart HemoPaws. |
| `Save a valid domain first.` | No valid saved domain exists yet; nothing can be published to the extension. |
| `Extension connected` | The extension polled `http://127.0.0.1:8765/state/extension` within the last few seconds. |
| `No extension signal. Open a regular web page with the extension enabled.` | The local service is up with saved domains, but no extension poll has arrived recently. |
| `Guard is off. Saving sites alone does not enable it.` | The **Cover distracting sites during focus** switch is off, or Guard is not enabled. |
| `Ready. Start a focus timer to cover matching pages.` | Guard is enabled but no focus session is currently running and uncovered. |
| `Focus is running. Connected browsers receive your saved rules.` | Guard is enabled and a focus session is active. |

The extension polls only while a regular web page is open, so an empty browser or only
private/internal pages can show `No extension signal...` even though the extension is
installed. Opening `http://127.0.0.1:8765/state/extension` in a tab also checks the service
and counts as a poll; `http://127.0.0.1:8765/health` returns `{"ok":true}`. The service returns
JSON such as `{"active":true,"sites":["example.com"]}`. Pausing, skipping or finishing focus
lifts covers within about a second. Closing HemoPaws fails open.

See [browser-extension/README.md](browser-extension/README.md) for the cover screen, the
clickable cat on the cover, close-new-tab behavior, private windows and troubleshooting.

## Privacy and audit

The local SQLite database lives at `$XDG_STATE_HOME/hemopaws/desktop.db` or
`~/.local/state/hemopaws/desktop.db`. Tasks, settings, guard rules and the audit log are
stored in plaintext. The audit table records IDs, UTC timestamps and predefined actions,
excluding task text and site text. It is a local activity history, editable by the owner,
with no automatic expiry. The Audit tab shows the latest 150 matching events. To inspect
recent events on a default installation:

```sh
sqlite3 ~/.local/state/hemopaws/desktop.db 'SELECT * FROM audit ORDER BY id DESC LIMIT 20'
```

The optional extension requests `http://127.0.0.1:8765/state/extension` about every 0.7
seconds from regular web pages and compares hostnames locally; it never sends tab URLs or
page contents to HemoPaws. The local service handles `GET`/`HEAD` for `/state/extension`,
`/state` and `/health` in memory. It does not write requests to the database or a log file.
Other local programs can read the state, including configured site names, while HemoPaws
runs.

HemoPaws does not read `/dev/input` or any desktop-wide keyboard device, and never captures
key contents. Key lighting and key sounds are limited to typing inside HemoPaws itself. The cat
also responds to idle/resume notifications, which can include pointer movement.

## Build and verify

Use Blood 0.0.25, a C compiler, ar, pkg-config, wayland-scanner, wayland-protocols, and the
development packages for the runtime libraries and libwayland-client.

```sh
./build.sh
./smoke.sh
env -u WAYLAND_DISPLAY GDK_BACKEND=x11 xvfb-run -a ./smoke.sh
```

`build.sh` compiles the C bridge and the idle helper, runs `blood check` and `blood test`,
builds `bin/HemoPaws` and `bin/hp-idle`, removes stale root symlinks, and regenerates
`icon.png` and the extension's `cat.png`. `smoke.sh` uses temporary state
and the sqlite3 CLI. Blood owns the entry point, UI composition, timer, animation, audio
synthesis, persistence and Guard state; C provides GTK bindings, tray integration, audio
playback, the loopback HTTP service and input activity. The browser extension is
JavaScript. This preview has no automatic updater or signing.
