# `@forgeax/engine-devkit`

ForgeAX CLI (`forgeax`) and developer backend powering project scaffolding, Pack checking/building, persistent headless dev server, batched multi-camera `dev look`, live `dev eval`, `rhi` frame debug, and cross-platform delivery.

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

## Startup diagnostics

- Structured startup receipts report backend selection (`hardware` vs. fallback), worker readiness (`engine`/`render`/`kernels`), frame progress (`hostFrameP95Ms`, `engineUpdateP95Ms`), and console/page error counts.

## RHI debug operations

- `forgeax rhi capture` records a live `.rhitape` from the running page or standalone capture harness; `rhi summary --passes`, `rhi inspect`, `rhi read`, and `rhi timing` run offline against that tape.

## Opt-in GPU timing in a generated host

- Generated preview/dev hosts enable GPU timestamp queries only when explicitly requested by profiling or RHI timing commands, adding zero overhead to normal frames.

## Player asset bundles

- `forgeax project build` bundles cooked Pack outputs, manifests, and runtime assets into self-contained static deliverables free of offline importer dependencies.

## WeChat mini-game

- Supports packaging and diagnostic bridges for `@forgeax/engine-platform-wechat` targets; see [WeChat Skill](../../skills/forgeax-engine-wechat/SKILL.md).

## Verification

- `pnpm --filter @forgeax/engine-devkit test`
