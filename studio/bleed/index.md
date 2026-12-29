# Bleed

A design tool that runs in your browser. Layout, photo editing, live shaders, and code share one canvas, and people and agents can work on the same file.

Free, with no account: <https://bleed.build/app>

## What it does

- **Design.** Familiar panels and shortcuts. Auto layout and CSS Grid, components, unlimited variable modes, pen, bend and knife tools, live booleans, and prototypes with Morph. Imports `.fig`.
- **Photo.** Marquee, lasso, magnetic, wand, sky, focus-area, and object selection, local WebGPU background removal (U2-Netp Fast and BiRefNet-lite HD/Ultra, zero uploads), brushes with symmetry, clone, heal, patch, content-aware fill, frequency separation, match color, warp, liquify, 52 non-destructive adjustments and filters, 12 built-in 3D LUTs, 10 duotone presets, 9 layer styles, and Blend If. No 4,096 px cap; an 8K PNG opens in 285 ms. Imports and exports layered `.psd`.
- **Shaders.** 14 built-in GPU fills for any shape, plus your own WGSL with its parameters as sliders.
- **Code.** Copy CSS, HTML, Tailwind, React, SwiftUI, Blood, or W3C DTCG tokens. Turn HTML, CSS, and Tailwind into editable layers and back. Export SVG and PDF 1.7.
- **Fonts.** Describe a feeling and get fonts ranked by how they're drawn. 4,437 families, all free for commercial use, 906 of them variable, and free stand-ins for 76 paid and system fonts. The 342 KiB index works offline. Installed fonts and any `.woff2` work too.

## Agents

Connect OpenCode, Claude Code, Cursor, or any MCP client once at `https://bleed.build/mcp`, or run `bleed mcp` locally.

- **Universal MCP.** Add `https://bleed.build/mcp` once. Call `project_connect` with a `bdp_...` code from Agents → Connect agent, `project_create` for a one-click link to a new file, or pair your browser once with a `bdk_...` key via `Authorization: Bearer`. Direct per-file `https://bleed.build/agent/SESSION/mcp` and `/rpc` with `Authorization: Bearer TOKEN` still work.
- **Local headless MCP.** `bleed mcp` creates and edits `.bleed` files or folders with no browser open, renders real-font/WebGPU previews when Chrome is installed, uses end-to-end encrypted RPC when connecting with a `bdp_...` code, and shares to `bleed.build` via `#s=`, encrypted burn-after-read `#drop=`, or live encrypted `#room=`.
- Read, comment, or edit access, for 15 minutes to 24 hours (default 4 hours).
- 83 document MCP tools (plus 7 project tools on `/mcp` and `bleed mcp`) and 319 RPC commands.
- Real renders, with a number, an ID, and a box for each layer.
- Undo a whole agent turn in one click.
- 157 design rules, for agents only — never block humans. Warn-only by default, strict opt-in.

Connection details are in [llms.txt](https://bleed.build/llms.txt).

## Where files live

- **Browser.** Private browser storage. No telemetry, no database.
- **Folder.** Plain text files you can diff and commit: `pages/*.jsonl` and `tokens.json`.
- **Live rooms.** End-to-end encrypted, peer to peer, with shared cursors. The key stays in the link. If the relay is needed, it holds encrypted data in memory only, for an hour at most, and wipes it 60 seconds after the room empties.
- **Links.** The whole file in a URL, no server. Or send a `.bleed`.

## Numbers

- 60 fps with 100,000 nodes, on an Apple M5 Max with WebGPU and 60 Hz vsync
- 3.4 MiB for the whole editor, compressed with Brotli
- 97.7% written in [Blood](https://github.com/anomalyco/blood) (96.0% including the landing page and optional ML runner)
