# Alpine Crossing

Explore mixed ordinary and cluster geometry on a mountain railway. The app supplies the meshes, materials, camera shots, train motion and controls. ForgeAX owns level selection, geometry submission, shadows, visibility reconstruction, lighting and all diagnostic views. The local browser entry uses `@forgeax/engine` directly.

## Run locally

Use the Engine workspace setup and run `pnpm build:engine` at the repository root first. Use a WebGPU-capable desktop browser. From the repository root:

```sh
cd apps/showcase/alpine-crossing
OUT="$(mktemp -d)/site"
node scripts/fetch.mjs "$OUT"
node scripts/bake.mjs "$OUT"
node scripts/scenery.mjs "$OUT"
node scripts/terrain.mjs "$OUT"
node scripts/bake-s05-fullscene.mjs "$OUT/data"
node scripts/build.mjs "$OUT"
node scripts/serve.mjs "$OUT" 47835
```

`bake-s05-fullscene.mjs` produces the root packs (`.fxcr`), detail pages (`.fxcp`), and `s05-scene.json` manifest required by the default full-scene streaming entry. Legacy `?legacyClod=1` and `?fullRef=1` routes remain available against the same `$OUT` site directory.

The offline bake runs the Engine importer in three workers. Allow time for all 41 meshes to finish. Only use `--resume` after the output path when continuing an interrupted bake with identical inputs. Tile meshes share a 3072 × 3072 terrain atlas. The bake remaps the cluster UVs to the same texel centers as the ordinary meshes. Regenerate both geometry and textures when changing the atlas layout. The other textures are CC0 assets from [Poly Haven](https://polyhaven.com). See [the source URLs and SHA-256 digests](scripts/materials.json). Generated outputs belong outside this checkout.

## Measure normal playback

From the repository root, run `node scripts/bench/alpine-playback.mjs "$OUT" /tmp/alpine-playback.json` with the built site directory and an available desktop Chrome window. Append `worker` to run the Worker variant. Keep the page in the foreground. The benchmark runs the normal 40-second tour with the HUD visible, 1600 × 900 output, a 1.5 px target, live streaming, TAA and reflections. It records completed frames, browser refresh callbacks and long intervals separately. A completed frame does not prove physical display scanout. The unpaced geometry benchmark below measures throughput independently.

The demo opts into `clusterLod.reuseShadowCuts`. The main camera still selects geometry on every frame. A moving train still casts a moving shadow when the orthographic selection stays the same.

## Inspect a frame

Open [the comparison](http://127.0.0.1:47835/?t=8&split=1). Drag the divider across a bridge arch or a cliff. The two engine draws share the shot time, train transforms, projection and viewport. The left side draws the currently resident mesh without automatic selection and reads the final display through `renderer.observe`. To load all sections before comparing, open [the full reference](http://127.0.0.1:47835/?t=8&split=1&fullRef=1). The right side shows automatic selection in the engine canvas. Playback exits comparison. Use H to hide or restore the controls.

- [Triangle view](http://127.0.0.1:47835/?t=8&view=visibility-triangles) colors visible triangles on both ordinary and cluster meshes. Selecting it enables the Visibility Buffer.
- [LOD view](http://127.0.0.1:47835/?t=8&view=cluster-lod-levels) and the cluster view explain only the cluster meshes. Dark surroundings can include ordinary meshes. These views require automatic selection.
- The lit view uses the native deferred pipeline with temporal antialiasing and screen-space reflections. The lake combines a baked wave normal map with a reflective standard material. Screen-space reflection coverage depends on visible surfaces. Try `?t=0&nossr=1` or `?t=0&fxaa=1` for isolated comparisons.
- The current Visibility Buffer excludes the required temporal attachments. Selecting it in the panel or opening `?t=8&vb=1` uses FXAA and environment lighting. Triangle mode temporarily requires this path. Returning to the lit view restores the selected profile. Use `?t=8&vb=1&split=1` for pixel comparisons without temporal history.
- Native resolution follows the device pixel ratio up to 2. Use `quality=sharp` for 2× sampling or `quality=lean` for 1× with a 2.07 MP limit. All sizes are limited to 3840 pixels wide, 2880 high and 8.29 MP. Check the actual drawing buffer in the panel. Try `?t=8&full=1`, `?t=8&px=16&split=1` and `?t=0&play=1`.
- For a clean screenshot add `clean=1`. For a separate diagnostic run add `record=1` and call `await window.alpine.capture()` for a single RHI tape. For per-pass GPU timings, load `?t=8&timings=1` and inspect `window.alpine.summary().timing` after a still frame completes. Check `window.alpine.summary()` for the effective view, active paths and counter provenance.

## Follow a streaming frame

[Scene setup](src/scene.ts) builds standard meshes, lights, sky, fog, water and a camera. [The streaming loader](src/s05-fullscene.ts) starts with the root mesh and page directory for each streamed asset. Terrain tiles, arches, rocks, multi-material houses and groups of trees share geometry across placements. Small details, the train and the lake can use ordinary draws. Each replacement waits for all its dependencies. A missing page leaves the previous complete cut visible.

- Start at [the lake](http://127.0.0.1:47835/?t=0), ride to [town](http://127.0.0.1:47835/?t=30.8), then return. Inspect the network log for individual detail pages. Try [the same route in a Worker](http://127.0.0.1:47835/?worker=1&t=0) using the same controls. The Worker owns its OffscreenCanvas, scene and rendering. The main thread owns input and the HUD.
- The default budget is 106 MiB for streamed geometry. Use [24 MiB](http://127.0.0.1:47835/?tier=2&t=30.8) or [62 MiB](http://127.0.0.1:47835/?budget=65011712&t=30.8) to stress residency. This ledger excludes other GPU allocations such as textures, targets and ordinary meshes. Compare peak simultaneous bytes, outstanding groups and evictions. A quiet network alone cannot establish refinement.
- With `?autoStep=0`, call `await window.alpine.s05FullScene.settleCurrentView(16)` for a bounded demand and render sequence. Read `await window.alpine.inventory({readbackPixels:true})` for a frame with pixel attribution. Diagnostic readback and split-view capture add work. Keep them out of timed windows.
- The full reference uses complete `.clod` files for the same placements. The legacy scene omits streaming additions. Keep the scene and shading profile fixed for cost comparisons. Returning from a diagnostic view can change temporal history.

## Measure completed frames

Run from the repository root with the baked site in `$OUT`. Use a fresh output directory for each run.

```sh
node scripts/ci/local-gpu-lease.mjs --timeout-ms 230000 -- node scripts/bench/cluster-lod-ab.mjs \
  --scene=alpine --mode=performance --protocol=aa --thread=worker --route=tour \
  --streaming=live-streaming --alpine-site-dir="$OUT" --out-dir="$(mktemp -d)"
```

The A/A run checks repeatability. Use `--thread=main` to change the render owner. The live route checks GPU demand. `frozen-resident` settles one view and suspends requests, `full-resident-ref` loads complete geometry, and `disabled` runs the legacy ordinary baseline. Use `--mode=abba` for the two shading paths with matching FXAA settings. Inspect completed-frame intervals, tails and thread-specific timings alongside image quality. A reduction in submitted triangles alone cannot establish a frame-time improvement.
