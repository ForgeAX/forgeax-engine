# Volumetric Clouds Showcase

An interactive sky with four weather presets and five camera positions. This
app uses a procedural Volume material and has no UE texture dependency.

## How it works

- `assets/clouds.pack.ts` declares five 2D textures and one 3D volume via
  `gpuTextureOutputs`. The device runs the five raster passes and one compute
  pass. Cirrus overrides the layout and height profile in the cooked instance.
- `assets/reference-layout.wgsl` reads those deck profiles, masks and body
  channels. `Materials.volume.cloud` cooks the ray-marched and Beer shadow
  materials. The two materials share a parameter schema and have an independent
  static detail switch. DevKit registers the Volume cookers.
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

Initialize the Engine asset submodule before installing the workspace.
The procedural library supplies the public parameter definitions.

```sh
pnpm --filter @forgeax/app-showcase-volumetric-clouds dev
pnpm --filter @forgeax/app-showcase-volumetric-clouds typecheck
pnpm --filter @forgeax/app-showcase-volumetric-clouds test
pnpm --filter @forgeax/app-showcase-volumetric-clouds build
pnpm --filter @forgeax/app-showcase-volumetric-clouds smoke:browser
```
