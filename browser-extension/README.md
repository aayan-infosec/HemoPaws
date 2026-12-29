# HemoPaws Focus Guard

A small companion extension for HemoPaws (version 1.1.0). While a **focus** session is
running, pages on the sites you saved in HemoPaws → **Guard** are covered by a calm
full-page screen. Pausing, skipping or finishing focus lifts the cover within about a
second. Everything stays on this computer.

- By default, existing pages stay open. In the extension's options, **Close matching pages
  opened during focus** can close newly loaded matching tabs during focus. This can discard
  unsaved work and is off by default.
- The extension never sends browsing history, current URLs or page contents anywhere. It
  only calls `http://127.0.0.1:8765/state/extension` on this computer.
- Closing HemoPaws stops the local service and the cover disappears (fail-open).

The page underneath the cover stays loaded, so anything already typed into a form is still
there when focus ends.

## User setup for Brave Origin Nightly

These steps are per user. No administrator rights are needed, and no files outside the
HemoPaws folder and your browser profile are changed.

1. Start HemoPaws with `./hemopaws` from the HemoPaws folder.
2. Open the **Guard** tab in HemoPaws. Enter the sites you want covered, for example
   `example.com, news.ycombinator.com` (full links are accepted and reduced to their host).
   Press **Copy extension folder path**; HemoPaws copies the absolute path of this
   `browser-extension` folder.
3. In Brave Origin Nightly, open `brave://extensions`.
4. Turn on **Developer mode** (top right).
5. Click **Load unpacked**, navigate to the copied `browser-extension` folder (the one
   containing `manifest.json`), and select it.
6. Optionally pin **HemoPaws Focus Guard** from the extensions menu.
7. **Private windows:** open the extension's **Details** and enable **Allow in Private**.
   Without this, Brave Origin Nightly leaves private windows uncovered. The same Details
   page also has the extension's options for closing newly opened matching tabs.
8. Return to HemoPaws → **Guard** and press **Save sites and enable Guard**. Or press
   **Save sites** and then turn on **Cover distracting sites during focus** yourself.
   **Save sites alone does not enable Guard.**
9. Reload listed sites that were already open before installing the extension. Then keep or
   open any regular web page with the extension enabled. HemoPaws should show
   **Extension connected** within a few seconds.

The same steps work in Chrome, Edge, Vivaldi and other Chromium browsers using their
extensions pages (`chrome://extensions`, `edge://extensions`, `vivaldi://extensions`).
Chrome calls the private-window setting **Allow in Incognito**.

## Firefox

Firefox needs `manifest.firefox.json` instead of `manifest.json`:

1. In this folder, keep a backup copy of `manifest.json`, then copy
   `manifest.firefox.json` over `manifest.json`.
2. Open `about:debugging#/runtime/this-firefox`.
3. Click **Load Temporary Add-on** and select `manifest.json` in this folder.
4. Temporary add-ons last until Firefox restarts; repeat step 3 after a restart.

Firefox may ask you to allow access to `127.0.0.1` the first time; allow it. For private
windows, Firefox must also allow the add-on to run there (look for **Run in Private
Windows** in the add-on's permissions in `about:addons`); without that permission Firefox
private windows are not covered. Temporary add-ons may need to be reloaded and re-allowed
after a restart.

## Using it

1. In HemoPaws press **Start** to begin a focus session.
2. Open or switch to a listed site. The **Focus in progress** cover appears with the HemoPaws
   cat and the covered hostname.
3. **Click the cat on the cover to go back.** The cat is a button labelled **Go back**, with a
   visible **Go back** pill beneath the art and the same accessible name: it
   returns to the previous page in that tab when there is history. If there is nowhere to go
   back to, the cover stays and shows *No previous page. Pause the timer or open another
   tab.*
4. Pause, skip or finish focus. Within about a second the cover disappears from every tab.
5. Press **Start** again and covers return for the next focus session.

Blocking follows the main timer: breaks are always uncovered. Guard must be enabled, a focus
session must be running, and at least one valid site must be saved. The
**Cover distracting sites during focus** switch turns Guard off without uninstalling the
extension; when it is off, nothing is covered.

Only top-level pages on `http://` and `https://` are covered; subframes are left alone.
Matching uses the exact domain and its subdomains. For example, `example.com` covers
`example.com` and `news.example.com`, but not `notexample.com`. `www.example.com` covers only
`www.example.com` and its subdomains, not the bare `example.com`. The cover blocks wheel,
touch and keyboard scrolling over the underlying page.

## HemoPaws Guard statuses and the local endpoint

The extension polls `GET http://127.0.0.1:8765/state/extension` (at most once every 300 ms,
normally about every 0.7 seconds) while a regular web page is open. HemoPaws shows one of
the following status lines in the Guard tab:

| Status in HemoPaws | What it means | What to do |
| --- | --- | --- |
| `Extension connected` | The extension called `/state/extension` within the last few seconds. | None. Start a focus session to cover matching sites. |
| `No extension signal. Open a regular web page with the extension enabled.` | The local service is up with valid saved domains, but no extension poll arrived recently. | Open or switch to a regular website with the extension enabled; an empty browser or only internal pages do not poll. |
| `Port 8765 unavailable. Close the other guard service and restart.` | HemoPaws could not listen on `127.0.0.1:8765`. | Quit the other program using that port, then restart HemoPaws. |
| `Save a valid domain first.` | No valid saved domain exists, so Guard cannot be active. | Enter at least one valid domain and save it. |
| `Guard is off. Saving sites alone does not enable it.` | The **Cover distracting sites during focus** switch is off. | Press **Save sites and enable Guard**, or turn the switch on. |
| `Ready. Start a focus timer to cover matching pages.` | Guard is enabled, but no focus session is currently running. | Press **Start** in HemoPaws. |
| `Focus is running. Connected browsers receive your saved rules.` | Guard is enabled and a focus session is active. | None; covers appear on matching sites. |

Both `http://127.0.0.1:8765/state/extension` and `http://127.0.0.1:8765/state` return the
same JSON, for example `{"active": true, "sites": ["example.com"]}`. `/state/extension` is
the endpoint the extension uses; opening it in a tab also counts as a poll for the
connection status. `http://127.0.0.1:8765/health` returns `{"ok": true}` when the service is
listening. `active` is true only while Guard is enabled and a focus session is running;
`sites` holds the saved domains. Covers appear only when `active` is true and the current
hostname matches an entry in `sites`.

## Private windows

Private/incognito windows are **not** covered by default in Chromium browsers, even after
the extension is installed:

- **Brave Origin Nightly:** `brave://extensions` → HemoPaws Focus Guard → **Details** →
  enable **Allow in Private**. Reload any listed private tab that was already open.
- **Chrome and other Chromium browsers:** enable the equivalent **Allow in Incognito**
  setting under Details.
- **Firefox:** allow **Run in Private Windows** for the add-on; temporary add-ons may not
  retain this permission after a restart.

Once allowed, a private window follows the same saved rules and focus state as a normal
window. The extension still only asks HemoPaws for state locally; private browsing data is
not sent anywhere. Internal browser pages (`brave://`, `chrome://`, `about:`, extension
stores), uncovered private windows, and other applications are not covered.

## Privacy details

| Item | What happens |
| --- | --- |
| Current tab URL | Read only inside your browser by the extension, to compare its hostname with your saved list. It is never sent to HemoPaws or anyone else. |
| Focus state | While a regular web page is open, its content script asks the extension background about every 0.7 seconds. The background calls `GET http://127.0.0.1:8765/state/extension` (throttled to at most once per 300 ms). Response: `{"active": true, "sites": ["example.com"]}`. |
| Requests received by HemoPaws | `GET`/`HEAD` for `/state/extension`, `/state` and `/health`, handled in memory. `/state/extension` polls update an in-memory connection timestamp only. Requests are never logged or written to disk. |
| Permissions | `storage` for the close-new-tabs preference; host access only to `http://127.0.0.1:8765/*`; a content script on top-level `http://*/*` and `https://*/*` pages. No `tabs`, `history`, `cookies`, or `webRequest` permission. |
| Server binding | `127.0.0.1` only, so other devices on your network cannot reach it. |
| When HemoPaws is closed | The request fails and the extension removes every cover. It never keeps blocking on its own. |

The guard is a focus aid, not a security boundary.

## Troubleshooting

- **Status says `No extension signal...`** Check that the extension is enabled and that at
  least one normal website tab is open. Open `http://127.0.0.1:8765/state/extension`; if it
  returns JSON and the status changes to **Extension connected**, the browser was simply not
  polling. If it does not load, check the status line for the port error.
- **Status says `Port 8765 unavailable...`** Another HemoPaws instance or guard service owns
  port 8765. Quit it and restart HemoPaws.
- **Nothing is covered.** Confirm the switch is on, press **Save sites and enable Guard**,
  and check that HemoPaws is on Focus and not paused. Check the status line and
  `/state/extension` as above.
- **A site is not covered.** Confirm the spelling in Guard and save again. Reload tabs that
  were open before the extension was installed. For private windows, enable **Allow in
  Private** / **Allow in Incognito** or Firefox's private-window permission.
- **Clicking the cover cat does not leave the site.** With no previous history entry the cat
  stays put and tells you so; pause the timer or switch tabs instead.
- **The cover stays after quitting HemoPaws.** It should clear within a second. If a page was
  frozen in the background, switch to it; the extension removes the cover on its next check.
- **Reset a stuck state.** Disable and re-enable the extension on the browser's extensions
  page. HemoPaws never persists active blocking across restarts.

## Removing it

Disable or remove **HemoPaws Focus Guard** on the browser's extensions page. No files
outside this folder were changed, so there is nothing else to clean up.
