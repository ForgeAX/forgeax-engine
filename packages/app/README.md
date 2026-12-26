# `@forgeax/engine-app`

Application assembly (`createApp`), Cordis plugin host lifecycle, Worker execution orchestration, dynamic quality configuration, load progress, and world streaming.

## Feature Documentation

- [App Host & Plugin Assembly](features/app-runtime.md) (`core.app`)
- Consumer guide: [App Skill](features/app-runtime.md)

## Package Responsibility

- Assembles engine and frontend plugin roots from `forge.json`, manages scoped `ctx.effect` teardown, drives the frame loop, and coordinates `AssetRegistry` + `World` + renderer lifetimes.
- Enforces single-authority ownership between simulation and presentation threads.

## Engine configuration

- Declare build/runtime quality settings via `EngineConfigurationDefinition` (`createEngineConfigurationControl`).
- On desktop hosts (non-mobile, non-WeChat), `resolveEngineStartup` defaults to `{ low: 'forward', medium: 'forward', high: 'deferred', epic: 'deferred', cinematic: 'deferred' }` while mobile and WeChat hosts default to `'forward'`. Desktop hosts use the base scalability table while Android and iOS layer platform deltas (`android` / `ios`) so mobile `high` and `epic` stay within mobile GPU budgets. Supply `renderPathByPreset` on the configuration definition to override per base preset (including device defaults or saved choices) before mobile defaults apply. Per-group adjustments retain the base path. A fixed `settings.rendering.renderPath` or authored profile takes precedence.
- `app.configuration.setQuality(...)` applies hot quality preset/group updates dynamically across workers; changes that alter texture residency or `settings.rendering.renderPath` return `configuration-recreate-required` so callers recreate cleanly.

## Worker execution

- Supports running the engine World, render host, and kernels on Web Workers while preserving **one logical World** (serial structural edits, no live-object transfer, no split RenderGraph).
- Host, Engine Worker, and Render Worker resolve the same in-flight frame limit (default `3`, overridden by explicit execution settings or quality plans), tightening immediately on reduction and restoring cleanly if rejected.
- With `workers.engine: false`, pass the same-graph `localBootstrap` entry to preserve component/decoder identity; unexpected worker crashes report structured fault receipts and support clean recovery.

## Runtime pack assembly

- `assembleAssetRuntime` / `createAssetRuntimeAssembly` binds cooked Pack catalogs and decoders into `AssetRegistry` before game plugins start.

## Load progress

- Emits bounded, structured load-progress records across asset download, decode, and shader warm-up stages so frontend splash/loading UIs reflect real readiness.

## World streaming

- Supports incremental level/chunk activation and teardown with explicit residency budgets and clean handle release on unload.

## Gameplay tests without a browser

- Engine-root plugins can be stepped deterministically in Node (`app.stepFrame(dt, { render: false })`) without DOM or GPU initialization for fast gameplay regression tests.

## WebGPU stub

- Provides a deterministic headless WebGPU stub carrier for CPU-only host lifecycle and allocation regression checks where real GPU pixels are not being asserted.

## Verification

- `pnpm --filter @forgeax/engine-app test`

See [device defaults and explicit quality](features/app-runtime.md#device-defaults-and-explicit-quality) for Android and iOS startup selection, sizing and user overrides.
