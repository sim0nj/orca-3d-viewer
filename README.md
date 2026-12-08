# 3D Model Viewer

An Orca custom editor for 3D models: open a `.glb`, `.gltf`, `.obj`, `.stl`, `.ply`, `.fbx`, `.dae` or
`.3mf` file and inspect it in the editor tab, beside Source.

- **Read-only.** The editor only reads the document; it never calls `applyEdit`, so opening a model
  never marks the tab dirty and a file cannot be overwritten by looking at it.
- **Offline and self-contained.** Three.js and its loaders are bundled into `editor/assets/` by
  `build/build.mjs`. The frame makes no network request: no CDN, no fonts, no `eval`.
- **Light on the machine.** The renderer draws only when something changed (damping, auto-rotate,
  animation, a camera move, a resize, a theme or a toggle), and stops completely while the tab is
  hidden.

## Install

```sh
orca plugin install sim0nj/orca-3d-viewer
```

Orca will print the exact access (`sandboxed-ui`, no capabilities, read-only custom editor) and an `--approve` command to confirm installation.

## What you can do

| | |
| --- | --- |
| Orbit / pan / zoom | drag, right-drag or two-finger drag, scroll |
| Camera presets | `0`/`R` iso, `1` front, `2` side, `3` top, `4` back |
| Perspective ↔ orthographic | `P` |
| Wireframe, grid, axes, bounding box | `W`, `G`, `X`, `B` |
| Auto-rotate (or play the clip) | `Space` |
| Inspector (model info, scene tree, animation) | `I` |
| Snapshot to PNG | camera button, saved through Orca's save dialog |

The inspector lists the model's real dimensions, meshes, triangles, vertices, materials and
textures, its node tree (show/hide a node, click one to focus the camera on it), and its animation
clips with play/pause, a timeline and 0.5×/1×/2× speed.

Lighting presets (Studio, Bright, Dramatic, Flat) and background modes (follow the theme, dark,
light, checker) are in the floating toolbar. Reflections come from a procedural room environment
generated in memory — no HDR file is downloaded.

## Format support and limits

| Format | How it loads |
| --- | --- |
| `.glb` | `GLTFLoader`: full PBR, embedded textures, morph targets, animations |
| `.gltf` | `GLTFLoader`: embedded `data:` buffers/images are converted to `blob:` URLs |
| `.obj` | `OBJLoader`, with a default PBR material (`.mtl` files are not loaded) |
| `.stl` | `STLLoader` (binary and ASCII), normals computed when missing |
| `.ply` | `PLYLoader`: meshes with faces, point clouds as points |
| `.fbx` | `FBXLoader` |
| `.dae` | `ColladaLoader` |
| `.3mf` | `ThreeMFLoader` |

Known limits, all shown as a clear message in the editor:

- A `.gltf` that keeps its geometry in a separate `.bin` cannot be read: Orca's sandbox cannot read
  files beside the model. Export as `.glb` (or embed the buffers) instead.
- Textures stored in sibling files are replaced with a neutral pixel, so the geometry still renders.
- Draco, meshopt and KTX2 compression need decoders that this offline viewer does not bundle.
- Files larger than Orca's 64 MiB document cap are refused by Orca itself, before the viewer runs.

Hot reload works: when an agent or another editor rewrites the file on disk, the scene is
reloaded, the previous GPU resources are freed, the camera angle is kept and a small "Reloaded"
badge appears.

## Develop

```sh
cd build
npm install
node build.mjs
```

`build.mjs` generates the icon when it is stale, type-checks `build/src`/`src`/`tests`, bundles
`build/src/main.ts` with esbuild (ESM, split, minified) into `editor/assets/`, scans every emitted
file for string evaluation and external URLs, checks the 10 MiB per-file limit, writes
`editor/index.html` and `THIRD_PARTY_NOTICES.txt`, then runs `build/test/*.test.mjs` with
`node --test`.

`build/node_modules` must not stay in the plugin folder: Orca hashes every file it installs, and a
plugin folder holds at most 2,000 files and 50 MiB. Delete it before validating:

```sh
rm -rf build/node_modules
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin inspect .
```

Loading the plugin into Orca needs your approval; `orca plugin dev watch .` prints the exact access
it would grant and the `--approve` fingerprint. Nothing here needs a capability: the editor only
uses `orca.document` (read-only), `orca.on('theme')`, `orca.locale` and, for snapshots,
`orca.files.saveAs`.

## Layout

```
orca-plugin.json          manifest: one custom editor, "bytes" content, isolated frame
src/format.ts             format detection, .gltf inspection, size formatting (no Three.js)
src/camera-math.ts        camera fitting for every preset, perspective and orthographic
src/document-bridge.ts    read-only document subscription, deduplicated by version
src/i18n.ts               ZH / EN labels and messages, driven by orca.locale
build/src/loaders.ts      the eight loaders, recentring, statistics, warnings
build/src/viewer.ts       renderer, lights, on-demand loop, toggles, animation, snapshot
build/src/ui.ts           HUD, toolbar, inspector, hints, loading and error states
build/src/styles.css      Orca design tokens, light and dark
tests/viewer.test.ts      pure logic + document bridge, run by `orca plugin test`
build/test/*.test.mjs     real Three.js parser tests, run by `build.mjs`
editor/                   generated: index.html + hashed assets
```

The plugin is a read-only viewer: there is no 3D editing and nothing is saved back to the model.
