# HemoPaws architecture (Linux app)

Status as of 2026-12-29 20:07 IST.

## Entrypoint and file layout

- **Single entrypoint:** `./hemopaws` (project root). It resolves its own directory, `cd`s
  there, runs `./build.sh` when `bin/HemoPaws`, `bin/hp-idle` or `icon.png` is missing, and
  `exec`s `bin/HemoPaws`.
- `./build.sh` compiles `planner/bridge.c` + `planner/web.c` into `planner/native/libhpgtk.a`,
  builds `hp-idle` from `idle.c` (via `build-idle.sh`), runs `blood check` and `blood test`,
  builds the Blood entry `planner.main` into `bin/HemoPaws`, renders `icon.png`, copies it to
  `browser-extension/cat.png`, and removes any stale root symlinks.
- **Compiled output lives in `bin/`:** `bin/HemoPaws`, `bin/hp-idle`. There are no root-level
  binary copies or symlinks; `./hemopaws` is the single entrypoint.
- **Working directory matters:** `planner/bridge.c` opens `icon.png` relative to the process
  cwd and looks for `./hp-idle` or `./bin/hp-idle` (Wayland idle helper). The launcher therefore
  always runs from the project root, where `icon.png` stays. Launching `bin/HemoPaws` from
  elsewhere loses the icon; do not do that.
- **Desktop entry:** `./install-desktop.sh` writes `~/.local/share/applications/hemopaws.desktop`
  with `Exec="$base/hemopaws"`, `Path=$base`, `Icon=$base/icon.png`.

Source files are unchanged in location: Blood sources in `planner/*.blood`
(`desktop.blood` = UI declaration + CSS), C bridge/service in `planner/bridge.c`,
`planner/web.c`, `idle.c`.

## Blood vs C responsibilities

| Area | Owner |
| --- | --- |
| Entry point, timer logic, task/session/journal policy, Guard policy, cat animation, audio synthesis, UI composition (`desktop.blood`), persistence queries | Blood (`planner/*.blood`) |
| GTK widgets/events/tray/layer-shell, Cairo canvas bridge, SQLite bindings, PulseAudio playback, loopback HTTP service for the extension, X11/Wayland idle input | C (`bridge.c`, `web.c`, `idle.c`) |
| Browser extension | JavaScript |

The Blood `extern service Desktop` in `planner/desktop.blood` is a 1:1 FFI mirror of the
`hp_*` C symbols. The UI is declared imperatively in Blood (`Desktop.widget(...)`,
`Desktop.style(...)`, `Desktop.css(...)`), but each call is executed by GTK inside
`bridge.c`.

## UI theme: Moonlit Marrow

The theme lives in the `Desktop.css(c"...")` call in `planner/desktop.blood` (widget IDs and
behavior untouched):

- Deep plum night background `#1f1a24`, surfaces `#1c1a22` / `#26232d`, hover `#322e3a`,
  hairline borders `#3a3540` / `#4a4452`.
- Default companion: coat index 3 (Patchwork Spook tuxedo), hat index 5 (red Beret), collar
  index 1 (Bell), keyboard and mouse on. Skin list order matches palette order in
  `planner/cat.blood`.
- Text: primary `#ece4d4`, secondary `#b9b0a1`, muted `#857d70`.
- One accent, oxblood `#8e2f3f`: note border, focus borders, checked tabs/checks/radios,
  text selection, active outlines.
- Primary buttons (`#primary`, widget IDs 1 and 14): bone `#ece4d4` fill with dark ink text
  `#121116`, bold; hover `#f6efe1`, active `#d6cebe`.
- Flat only: no gradients, no glows/shadows; radii 8-9px; 8px/12px padding; 4px spacing grid
  via existing layout code.

## Target 6B (Blood-native UI) — NOT completed

The GTK bridge is still the UI runtime. Replacing it with Blood `pkg/ui` was assessed and
rejected for this window: `pkg/ui` is a real native GUI package in Blood 0.0.25, but
`bridge.c` (596 lines) implements far more than layout — tray/AppIndicator, wl-layer-shell
anchoring and drag, Cairo pet canvas and hit testing, layered windows, GTK signal→queue
event pump (`hp_poll`), spin/scale/list widgets, CSS application, SQLite and Pulse bindings.
A rewrite would require re-implementing tray, layer-shell, transparent pet window and the
event loop in Blood/C glue, plus re-validating all 11 Blood tests and `smoke.sh`. That is not
a minutes-scale change and a partial rewrite would leave the app broken, so no Blood UI
proof was attempted.

What would be required to finish 6B:
1. Add `pkg/ui` dependency and map the 30+ widget IDs / 13 widget kinds in `desktop.blood`
   onto `pkg/ui` controls, replicating the Moonlit Marrow palette as `pkg/ui` theme tokens.
2. Find or add Blood-native support for layer-shell/transparent always-on-top pet window and
   system tray; if absent, keep a minimal C shim for tray/layer-shell/canvas and route all
   controls, layout and theming through `pkg/ui`.
3. Move the GTK event pump (`hp_poll`) to `pkg/ui` events, then delete `libhpgtk` GTK objects
   (keep SQLite/Pulse/X11 bindings if still needed), update `package.blood` libs and
   `build.sh`.
4. Re-run `blood check`, `blood test`, `smoke.sh` and manual Wayland/X11 checks.

## Blood share (real numbers)

Measured with `wc -l` on 2026-12-29 after the consolidation edits:

| Language | Files | Lines |
| --- | --- | --- |
| Blood | `planner/*.blood` (10 files) | 3473 |
| C | `planner/bridge.c` 596, `planner/web.c` 447, `idle.c` 26 | 1069 |
| Shell | `build.sh` 26, `hemopaws` 9, `install-desktop.sh` 19, `build-idle.sh` 8, `smoke.sh` 16 | 78 |
| JavaScript (extension) | `browser-extension/*.js` (+ html/json) | 346 |

- Linux app only (Blood + C): **3473 / 4542 = 76.5% Blood**.
- Including shell scripts: **3473 / 4620 = 75.2% Blood**.
- Including the browser extension: 3473 / 4966 = **69.9% Blood**.

So the honest number is ~75-77% Blood for the Linux app, not 90%+. The remaining gap is
almost entirely the GTK/C bridge described above; moving pure policy/formatting logic out of
C would not change the ratio materially because bridge.c is nearly all platform binding.
