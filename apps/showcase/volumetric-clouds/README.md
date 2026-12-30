# Volumetric Clouds Showcase

An interactive sky with four weather presets and five camera positions. This
app consumes the built-in four-texture Volume cloud master material and GPU
textures from `@forgeax/engine/content` with no external asset package dependency.

## How it works

- `@forgeax/engine/content` (`EngineContent.clouds`) supplies the built-in
  four-texture Volume master material (`EngineContent.clouds.material`) and the
  zero-byte procedural GPU textures (`layoutPattern`, `layoutMask`,
  `heightProfile`, 3D `bodyNoise`, plus `layoutCirrus` and `profileCirrus`).
- `assets/clouds.pack.ts` declares the showcase's weather instances derived from
  `EngineContent.clouds.material` (including `sunrise-cirrus` overriding
  `layoutPattern` and `heightProfile`) and one Beer shadow comparison material
  (`beer-shadow-cloud.wgsl`, `raymarchShadow: false`) sharing
  `VOLUMETRIC_CLOUD_PARAMETERS`.
- `assets/engine.pack.ts` owns the loaded handles and edits private instances.
  Coverage, wind, dual phase and multi-scattering controls belong to the
  material. Camera cuts increment `Camera.historyVersion`. The material clock
  uses `VolumetricCloudRendering.timeSeconds`. The directional light owns
  the shadow extent, resolution, sample scale and receiver strengths.
- The HUD matches the current material, detail switch and texture overrides to
  the submitted cloud view. **Trace details** shows the observed resolution,
  history, sample limits and resource IDs. If inspection is unavailable, the
  HUD reports it. For transmittance and contours inspect the trace and
  reconstruction attachments with [RHI Debug](../../../packages/rhi-debug/features/rhi-frame-debug.md).

## Controls

Use **1–4** for weather, **F1–F5** for camera presets, drag to look around and
move with **WASD** and **QE**. Hold **Shift** for faster movement. Press **H**
to hide the HUD or launch with `?hideUi=1`.

## Commands

```sh
pnpm --filter @forgeax/app-showcase-volumetric-clouds dev
pnpm --filter @forgeax/app-showcase-volumetric-clouds typecheck
pnpm --filter @forgeax/app-showcase-volumetric-clouds test
pnpm --filter @forgeax/app-showcase-volumetric-clouds build
pnpm --filter @forgeax/app-showcase-volumetric-clouds smoke:browser
```
