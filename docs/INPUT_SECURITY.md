# Input security: why HemoPaws does not track desktop-wide keys

HemoPaws lights its on-screen cat keyboard and plays key sounds **only** from
transient GTK `key-press-event` / `key-release-event` signals delivered to the
HemoPaws window itself (focused/in-app typing). It never opens `/dev/input`,
never reads evdev, and never captures, logs, stores or transmits key content.

## What the platform exposes (checked)

- **Hyprland client IPC (`hyprctl`).** On this machine (Hyprland 0.57.2), the
  `hyprctl` command surface lists clients, workspaces, monitors, layers,
  devices, binds, config options and dispatchers (`dispatch`, `keyword`,
  `plugin`, ...). It exposes compositor **state and commands**; it has no
  command or socket message that streams key press/release events typed in
  other applications. (Verified with `hyprctl --help`; see also the Hyprland
  Wiki event list and `PluginAPI.hpp` below.)
- **Wayland clients.** A normal Wayland client only receives keyboard events
  while one of its own surfaces has keyboard focus. There is no client API to
  observe keys typed into other apps. Global shortcuts are explicit,
  compositor-mediated user bindings, not a key-log feed.
- **Hyprland global key events.** The compositor does have `keyPress` / input
  keyboard events, but they are only available to **in-process Hyprland C++
  plugins** via the unstable plugin API (no ABI guarantee, must match the
  running Hyprland build, not a normal client API). Using that would mean
  shipping and loading a native compositor plugin and accepting key content
  inside the compositor process — far beyond HemoPaws' threat model.
- **Desktop-wide without a plugin.** The remaining route is reading raw
  `/dev/input/event*` devices, which requires broad persistent privilege
  (`root` or membership in the `input` group, which grants read access to
  every keyboard, not just the user's typing). HemoPaws does **not** do this
  and never recommends adding a user to the `input` group.

## Policy

1. HemoPaws disables global keyboard tracking. There is no evdev/raw-input
   code path, no `start_evdev`, no `EVIOCGBIT`, and no `/dev/input` access.
2. It never recommends `usermod -aG input`, `input` group membership, udev
   rules that widen device permissions, or setuid helpers for input.
3. Keys light and key sounds play only from transient in-app GTK key events.
   The key state is a small bitmask of currently-held in-app keys; it is
   cleared on key release, when focus is lost, and when the window closes.
4. Key content is never converted to Unicode/text, logged, persisted in the
   SQLite database, or transmitted over the network. Only the key index bit
   used to light the matching on-screen key is kept in memory, transiently.
5. Cursor movement, mouse clicks and other pointer activity never trigger key
   sounds or keyboard lights; pointer-driven pose is separate from key state.

## Tradeoff

The cat's keyboard only reacts while the user is typing **inside HemoPaws**
(for example in the task entry). Typing in a browser, terminal or editor will
not animate the keyboard and will not produce key sounds; the on-screen
keyboard stays dark. This is intentional: global typing visualisation would
require either an unstable compositor plugin with access to every keystroke or
a privileged raw-input reader. HemoPaws chooses the least-privilege option.
Mouse/cursor reaction and timed reaction continue to work normally.

## Sources

- Local: `hyprctl --help` / `hyprctl clients -j` (Hyprland 0.57.2).
- Hyprland Wiki, Plugin event list (compositor-internal `keyPress` hook):
  https://wiki.hypr.land/Plugins/Development/Event-list/
- Hyprland plugin API header (in-process C++ plugin ABI, no stability
  guarantee): https://github.com/hyprwm/Hyprland/blob/main/src/plugins/PluginAPI.hpp
