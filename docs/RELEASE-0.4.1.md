# Bug fix

HemoPaws 0.4.1 is a clean patch release: classic tuxedo cat theme by default, working in-app keyboard input, MIT license, and no bundled Studio or local server.

## Fixed

- **In-app keyboard:** key press and release events now attach directly to the task, Guard, and Audit text fields plus the Setup spin buttons. The brittle window-active gate was removed, and key state still clears on release, focus loss, hide, and exit. There is no `/dev/input` access or global key tracking.
- **Stale launcher builds:** `./hemopaws` now rebuilds when sources are newer than the binary, not only when the binary is missing.
- **Removed Studio:** deleted the Studio tab, bundled Bleed files, local loopback server, sample project, screenshots, docs, and tests. HemoPaws no longer bundles or launches Bleed.
- **MIT license:** added `LICENSE` at the repository root and in both release archives.

## Downloads

- **Linux x86-64:** Extract `HemoPaws-0.4.1-linux-x86_64.tar.gz` and run `./hemopaws`.
- **Windows x64:** Extract `HemoPaws-0.4.1-windows-x64.zip` and open `HemoPaws.exe`. Keep the assets folder alongside the executable. Native Windows testing is pending.

![HemoPaws classic tuxedo cat in a red beret with the Sounds panel](images/classic-cat.png)
