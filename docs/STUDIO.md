# HemoPaws Studio

HemoPaws Studio brings local photo editing and live GPU shaders into HemoPaws by bundling the
[Bleed](https://github.com/R44VC0RP/bleed) editor and serving it on `127.0.0.1` only.

Open **Studio** in HemoPaws and choose one of the workspaces:

- **Photo Studio** opens Bleed Photo Lab with non-destructive adjustments, filters, masks,
  brushes, healing, liquify, curves, 3D LUTs, background removal, and export.
- **Live Shaders** opens the Bleed shader gallery with the built-in GPU fills, live parameter
  sliders, and editable custom WGSL.
- **Moonlit Sample** opens a HemoPaws shader board built in Bleed, with Moonlit Marrow colors,
  eight live GPU fills, and editable cards. Source: `studio/samples/moonlit-shaders.bleed`.
- **Blank Canvas** opens an empty Bleed document for your own layout, photo, or shader work.

HemoPaws starts `studio/serve.py`, which serves the bundled editor from `studio/bleed/` and opens
the workspace in the default browser. Nothing is uploaded. Photos, documents, and shader code
stay on this machine.

## Preview

| Photo Studio | Live Shaders |
| --- | --- |
| ![Bleed Photo Lab inside HemoPaws Studio](images/studio-photo.png) | ![Bleed live shader gallery inside HemoPaws Studio](images/studio-shaders.png) |

Both workspaces run from the locally bundled Bleed build. The screenshots were captured from the
local Studio server in Brave with the WebGL2 fallback.

![HemoPaws Moonlit Shaders sample opened in Bleed](images/studio-moonlit.png)

The Moonlit Shaders board is a real Bleed document, not a mockup. Open it from the Studio tab or
edit `studio/samples/moonlit-shaders.bleed` in Bleed to change the shaders, copy, or palette.

## Requirements

- Linux preview build of HemoPaws.
- Python 3 (standard library only).
- A modern browser with WebGPU or the WebGL2 fallback. Brave, Chromium, Chrome, Edge, Vivaldi,
  and Firefox are supported by Bleed.

If Studio does not open from the tab, run it directly from the HemoPaws folder:

```sh
python3 studio/serve.py --open photo
python3 studio/serve.py --open shaders
python3 studio/serve.py --open sample
python3 studio/serve.py --open blank
```

The server binds `127.0.0.1:8766` (or the next free port) and prints the URL. Check that it is
running with `curl http://127.0.0.1:8766/healthz`.

## How it fits HemoPaws

- HemoPaws remains the native Blood/GTK focus companion.
- Studio is a separate local web workspace launched from the new **Studio** tab, so photo and
  shader workloads do not slow the timer, cat animation, or audio loop.
- The bundled editor is built from Bleed commit `c49a9de` using Blood 0.0.25 and the static
  site build. It is pinned in this repository so Studio works offline.
- The first time you open a workspace, Bleed starts with its sample content. Use the normal
  Bleed file controls to create, import, save, and export your own files.

## Privacy

- Studio binds to loopback only (`127.0.0.1`) and disables directory listings.
- It serves static files and `/healthz`; it does not proxy, log, or upload documents.
- Bleed's font catalog can request fonts from their own hosts when you search the full online
  catalog. Installed fonts and the bundled fonts work offline. Use local or bundled fonts if
  you want no external requests.
- The Health endpoint returns only `{"ok":true,"app":"hemopaws-studio"}`.

## Licensing and provenance

- Bleed is MIT licensed. The license text is included at `studio/bleed/LICENSE`, with bundled
  font and icon notices under `studio/bleed/fonts/` and `studio/bleed/icons/`.
- Bleed includes the Blood web runtime (MIT), Inter and JetBrains Mono (SIL OFL 1.1), and
  Lucide, Tabler, and Iconoir icons (ISC and MIT).
- Upstream source: <https://github.com/R44VC0RP/bleed> at commit
  `c49a9debf5bdc23a3f47447fec9e63d8336f5436`.

## Not included yet

- Studio is not available on Android.
- The Windows build does not yet have the Studio tab button. You can still run
  `python studio/serve.py --open photo` from the Windows source folder if Python is installed.
- Bleed's optional 43 MB BiRefNet background removal model is not bundled; the smaller built-in
  model and the classic Blood fallback work offline.
