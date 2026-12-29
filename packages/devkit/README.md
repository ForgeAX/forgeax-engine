# `@forgeax/engine-devkit`

ForgeAX CLI (`forgeax`) and developer backend powering project scaffolding, Pack checking/building, persistent headless dev server, batched multi-camera `dev look`, live `dev eval`, `rhi` frame debug, and cross-platform delivery.

Custom Node build hosts can register `...createDefaultCloudCookers(undefined, assetRoots)` from `@forgeax/engine-devkit` with their Pack plugin. DevKit projects already install both Volume cookers.

## Feature Documentation

- [ForgeAX DevKit CLI & Live Observation](features/devkit-cli-workflow.md) (`tooling.devkit`)
- [RHI GPU Frame Capture & Replay](../rhi-debug/features/rhi-frame-debug.md) (`tooling.rhi-debug`)
- Consumer guide: [CLI Skill](features/devkit-cli-workflow.md)

## Package Responsibility

- Implements `forgeax project new/check/build/play`, `forgeax dev start/stop/status/look/camera/eval/reload`, and `forgeax rhi capture/summary/inspect/read/timing` with structured `--json` outputs and `ArtifactRef` digests.
- Manages Chromium launches (`chromiumSandbox: true` by default with one audited fallback on confirmed sandbox failure) and warm DDC/Vite caches.

## Persistent live control

- `forgeax dev start` keeps one headless browser instance alive so repeated `dev look`, `dev camera`, and `dev eval` calls reuse compiled shaders and cooked assets.
- Every live command binds to an explicit `revision` and world identity, rejecting stale revisions explicitly rather than capturing mismatched frames.
- `dev look --regions` returns values from rectangles in each final PNG. The independent `--samples` option reads pre-tonemap HDR pixels and scene hits. See [coordinates and units](features/devkit-cli-workflow.md#parameters--defaults).

## Startup diagnostics

- Structured startup receipts report backend selection (`hardware` vs. fallback), worker readiness (`engine`/`render`/`kernels`), frame progress (`hostFrameP95Ms`, `engineUpdateP95Ms`), and console/page error counts.

## RHI debug operations

- `forgeax rhi capture` records a live `.rhitape` from the running page or standalone capture harness; `rhi summary --passes`, `rhi inspect`, `rhi read`, and `rhi timing` run offline against that tape.

## Opt-in GPU timing in a generated host

- Generated preview/dev hosts enable GPU timestamp queries only when explicitly requested by profiling or RHI timing commands, adding zero overhead to normal frames.

## Player asset bundles

- `forgeax project build` bundles cooked Pack outputs, manifests, and runtime assets into self-contained static deliverables free of offline importer dependencies.

## WeChat mini-game

The generated host initializes the linked WeChat render module before mounting
Blitz. The same module supplies shader compilation, UI painting and device
submission. The package keeps the UI license and the linked module's provenance.

After adding project-owned delivery artifacts, call `verifyDist(directory)` from `@forgeax/engine/devkit` to validate the final player against its manifest before serving it. Check the result before using the returned `DistManifest`.

Use [the WeChat target](../platform-wechat/features/wechat-mini-game.md) for packaging and diagnostic bridges. The build deduplicates raw WGSL strings from the selected shader package by content. It stores them in the Brotli payload with their original source lines. The entry installs standards, reads the table through the native filesystem, then imports the host. An unavailable source stops startup with a diagnostic. The size check counts the entire distribution, including scripts, fonts, assets, native modules and the manifest.

The generated host omits browser Worker bundles and selects font subsets from
authored text. Use `devkitAppOptions.wechat.fontCoverage = 'all'` for remote or
dynamic text. See [package contents](../platform-wechat/features/wechat-mini-game.md#package-contents)
and the [optional GLX build](../platform-wechat/features/wechat-mini-game.md#optional-emscriptenglx)
for the SDK version, activation and device checks.

## Verification

- `pnpm --filter @forgeax/engine-devkit test`
