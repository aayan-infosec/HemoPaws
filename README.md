# HemoPaws

**Version 0.4.** A local focus timer with an animated desk cat for Linux and Windows, plus a compact Android companion. Tasks, sessions, sounds, Guard rules, Studio workspaces and the audit log stay on your machine. No account or network service is needed.

![HemoPaws classic tuxedo cat artwork](shared/generated/hero.png)

## Preview

![HemoPaws classic tuxedo cat in a red beret with the Sounds panel](docs/images/classic-cat.png)

| Focus timer | Blood Mode |
| --- | --- |
| <img src="docs/images/linux-focus.png" width="360" alt="HemoPaws focus timer on Linux"> | <img src="docs/images/blood-mode.png" width="360" alt="Blood Mode with crimson cat and blood-drop doodles"> |

## Platforms

- **Linux x86-64 (preview):** download `HemoPaws-0.4-linux-x86_64.tar.gz` from the [v0.4 release](https://github.com/aayan-infosec/HemoPaws/releases/tag/v0.4), extract it and run `./hemopaws`. Requires GTK 3, libayatana-appindicator3, gtk-layer-shell, Cairo, GLib, SQLite, PulseAudio client libraries, libX11 and libXss.
- **Windows x64 (preview):** download `HemoPaws-0.4-windows-x64.zip` from the same release, keep `assets` next to `HemoPaws.exe` and open the exe. Native Windows testing is pending. See [windows/README.md](windows/README.md).
- **Android 13+ (device test pending):** compact arm64 companion with timer, three task rows and audit dots. No keyboard prop and no browser Guard. See [android/README.md](android/README.md).

## Features

- **Focus timer** with tasks, weekly review and a local audit log.
- **Cat companion** with eleven skins, hats, glasses, collars, desk items and size controls. The default theme is the Patchwork Spook tuxedo cat in a red beret with a bell collar, keyboard and mouse, with cursor-following eyes, petting and click sounds.
- **Blood Mode** turns the cat crimson with bone markings and blood-drop doodles.
- **Focus sounds** with eleven locally synthesized channels and two mixes.
- **Guard** with an optional browser extension that covers distracting sites during focus.
- **Studio (Linux preview):** local photo editing and live GPU shaders, powered by Bleed. Open the Studio tab to launch Photo Studio, Live Shaders, a Moonlit shader sample, or a blank canvas in your browser. Needs Python 3 and a modern browser. See [docs/STUDIO.md](docs/STUDIO.md).

## Run on Linux

From the HemoPaws folder run `./hemopaws`. It changes into the project folder and runs `bin/HemoPaws`, building it first if needed. Run `./install-desktop.sh` to add a per-user application-menu launcher. Startup at login is optional and not installed.

HemoPaws lives in the system tray. Click the cat to open controls, drag it to move it, and hold it briefly to pet it. Use the tray menu to start or pause the timer, hide or show the cat, or quit. Closing the main window does not quit the app.

## Keyboard privacy

HemoPaws never opens `/dev/input`, never needs the `input` group, and never tracks keys typed in other applications. The keyboard and key sounds react only to typing inside HemoPaws text fields. Key contents are never recorded, logged or transmitted. See [docs/INPUT_SECURITY.md](docs/INPUT_SECURITY.md).

## Guard

Guard is optional and needs the companion browser extension. Start HemoPaws, open the Guard tab, enter the sites to cover, then load the `browser-extension` folder in a Chromium browser or Firefox. Setup, private-window notes and status meanings are in [browser-extension/README.md](browser-extension/README.md).

## Local data

Tasks, settings, Guard rules and audit events live in `$XDG_STATE_HOME/hemopaws/desktop.db` (default `~/.local/state/hemopaws/desktop.db`). The audit table stores IDs, UTC timestamps and predefined actions, not task text or site text. Nothing is uploaded.

## Build and verify

Requires Blood 0.0.25, a C compiler, `ar`, `pkg-config`, `wayland-scanner`, `wayland-protocols` and the development packages for the Linux libraries above.

```sh
./build.sh
./smoke.sh
env -u WAYLAND_DISPLAY GDK_BACKEND=x11 xvfb-run -a ./smoke.sh
```

Blood owns the entry point, UI composition, timer, animation, audio synthesis, persistence and Guard state. C provides GTK bindings, tray integration, audio playback, the loopback HTTP service and input activity. The browser extension is JavaScript. Test coverage and manual checklists are in [docs/TESTING.md](docs/TESTING.md) and [tests/README.md](tests/README.md). This preview has no automatic updater or signing.

## License

MIT. See [LICENSE](LICENSE). Bundled Bleed components keep their own licenses under `studio/bleed/`.
