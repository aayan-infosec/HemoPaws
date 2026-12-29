# Moonlit Marrow

Direction: a quiet late-night desk lit by one warm ember — deep plum night (#1f1a24) with ink and bone neutrals (#121116, #1c1a22, #ece4d4, #b9b0a1, #857d70), an editorial serif for spoken text, mono only for small meta, and one oxblood accent (#8e2f3f) as the brand collar mark. The default companion is the Patchwork Spook tuxedo cat in a red Beret with a Bell collar, keyboard and mouse. Ember amber (#d99a4e) is reserved for live focus status. No gradients, glows, emoji, exclamation marks, gore or splatter.

## Old-look audit

- **Focus cover:** flat plum background (#201c28) with salmon-pink accents (#ffad9d) and a bare cat image with no visible affordance; the Go back action was hidden from sighted users, and the single heavy sans headline carried all hierarchy. No signature mark, no distinct live-status colour.
- **Options page:** unstyled browser defaults — no colour, spacing, type or hierarchy — and it did not share any visual language with the cover or HemoPaws.
- **Comparison page:** compact pink-and-cream placeholder with dense, unscannable rows and no platform-status view; it did not state which HemoPaws platforms were verified versus pending.

## Pass summary

- **Cover (browser-extension/content.js):** rebuilt inside the same shadow root; centred composition with the cat as the single rich moment (176px) and a visible pill "Go back" label inside the same button (aria-label and title kept). Oxblood brand mark, amber "Focus in progress" status with dot, serif headline "This page is resting.", concise explanation, muted mono host. Click handler, overlay id, role/aria, scroll/touch/key guards, mount logic, polling, fail-open and message protocol unchanged.
- **Options (browser-extension/options.html):** restyled with the same tokens, serif heading and mono meta; checkbox `id="close"` and `options.js` untouched. Manifest permissions and scripts untouched.
- **Comparison (comparison.html):** rewritten static page in Moonlit palette with platform-status matrix, feature table, limits and sources. HemoPaws Android and Windows marked pending with no verified evidence; original companion marked as public claims, not independently tested.
- **Checks:** `node --check` on content.js, options.js and background.js; manifest JSON parsed; ids and test hooks preserved. No live browser run in this pass.
