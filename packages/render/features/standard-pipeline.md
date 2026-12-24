# Standard Render Pipeline & Cameras

## Overview

The Standard Render Pipeline drives linear-HDR rendering across WebGPU and WebGL2 with Reverse-Z depth, clustered forward/deferred lighting, shadow maps, reflections, volumetric fog, and HDR post-processing. Camera entities select what gets rendered; `setActiveCamera(world, entity)` routes the main viewport.

## Minimal Usage

```ts
import {
  Camera,
  MeshFilter,
  MeshRenderer,
  perspective,
  setActiveCamera,
} from '@forgeax/engine/render';
import { Transform } from '@forgeax/engine/scene';

const cam = world.spawn(
  { component: Transform, data: { pos: [0, 2, 8] } },
  {
    component: Camera,
    data: perspective({ fov: Math.PI / 4, aspect: 16 / 9, near: 0.1, far: 500, autoAspect: true }),
  },
).unwrap();
setActiveCamera(world, cam);
```

## Parameters & Defaults

| Field / API | Default | Meaning |
| --- | --- | --- |
| `perspective({ fov, near, far, autoAspect })` | `near: 0.1`, `far: 1000`, `autoAspect: true` | Vertical `fov` in **radians** (`Math.PI / 4` = 45°); Reverse-Z infinite/bounded projection |
| `Camera.clearColor` | `[0, 0, 0, 0]` | Linear RGBA background clear color when no `Atmosphere` or `Skybox` is active |
| `setActiveCamera(world, entity)` | auto-picks first `Camera` | Explicitly selects the active viewport camera and updates `ActiveCamera` resource |
| `MeshFilter` / `MeshRenderer` | per renderable entity | Binds geometry `assetHandle` and `materials: [matHandle]` |
| `Instances` | optional component | GPU-instanced transforms (`16 * N`) plus optional linear RGB `colors` (`3 * N`), `numCustomDataFloats` / `customData` (`K * N`), and `randomSeed` |

## Preparing hidden meshes

During loading, use `MeshRenderer.preparePipelines: true` on a hidden mesh whose first appearance is sensitive to pipeline creation latency. Keep the mesh hidden while the scene is rendering and clear the flag when loading ends. Ordinary hidden meshes do no preparation. Disabled entities and resource-only level preparation keep their existing behavior.

On the WebAssembly storage-buffer path the renderer resolves each submesh and its extra forward passes, then requests matching pipelines after frame submission. The kernel uses observed forward attachments, actual vertex streams and live asset handles. It skips stale bindings and requires an observed pass. No object row, offscreen draw or depth write is needed. This is a hint, with no GPU completion guarantee. A different target, shader variant, mesh layout or view can still require work on first use. Uniform fallback does not compile storage pipelines.

## Limits & Diagnostics

- **Static geometry batching for large scenes**: Spawning 1,000+ individual static primitive entities multiplies per-entity CPU/GPU submission across main, planar-reflection, and shadow passes. Merge static meshes that share a material with `mergeGeometries` (from `@forgeax/engine/geometry`) or use `Instances` for repeated props, and enable `staticShadowCache: true` on non-moving shadow-casting lights.
- **Coordinate system & FOV units**: Right-handed Y-up (`-Z` forward), meters for distances, **radians** for `Camera.fov` and `dev look --cameras` `lens.fov`.
- For one repeated mesh and material, `InstanceBatcher` (see `assets.geometry.primitives`) from `@forgeax/engine/geometry` packs local TRS or endpoint pairs and optional linear RGB tints. Pass `{ component: Instances, data: batch.build() }` alongside the mesh and material. Apply the entity's `Transform` once, with `quat` for rotation.
- **Per-instance data (`Instances`)**: `Instances` accepts optional `colors` (`3 * N` linear RGB, multiplying `baseColor` in built-in Standard / TwoSidedFoliage materials and exposed as `input.instanceColor`), `numCustomDataFloats` + `customData` (`numCustomDataFloats * N` contiguous `f32`, read in WGSL via `surfaceInstanceCustomData(input, index, defaultValue)` / `surfaceInstanceCustomData3` / `surfaceVertexInstanceCustomData`), and `randomSeed` (`u32`, `0` derives a deterministic seed from the entity handle, driving `input.instanceRandom` in `[0, 1)`). Out-of-range indices (`index >= numCustomDataFloats`) return `defaultValue`.
- **Single active canvas**: Always render through the engine host canvas; inspect rendered output with `pnpm exec forgeax dev look --hide-ui true --json` and inspect linear HDR ranges with `--view luminance`.

## Bilateral local exposure

Add the optional companion component to the camera that supplies view effects.
The following settings select the contrast scales used for new UE 5.9 projects.

```ts
import { Camera, LocalExposure, perspective } from '@forgeax/engine/render';

world.spawn(
  { component: Camera, data: perspective({ fov: Math.PI / 3, aspect: 16 / 9, near: 0.1, far: 100 }) },
  { component: LocalExposure, data: { highlightContrastScale: 0.8, shadowContrastScale: 0.8 } },
).unwrap();
```

Both contrast scales and `detailStrength` default to 1. At these values the
component creates no passes, shaders or GPU resources. Omitting the component
or disabling camera post-processing also bypasses it. The remaining defaults
are `blurredLuminanceBlend: 0.6`, `blurredLuminanceKernelSizePercent: 50` and
`middleGreyBias: 0` EV. Keep the selected global exposure mode.

The shared half-resolution scene feeds a 32-bin grid per 64×64 input tile.
The grid stores weighted log luminance and weight in a storage buffer, sampled
with explicit trilinear interpolation. The blurred base uses mirrored
separable Gaussian filtering at 1/32 resolution. The scene and Bloom input
receive gain separately before Grade. Global metering and HDR readback retain
the unmodified HDR source. This path uses the extended histogram range
(−10 to 20), equal RGB weights, zero thresholds and no contrast curves.
It does not feed average local gain into next-frame pre-exposure.

Inspect `host.stats().localExposure` and `host.getExecutedPassNames()`.
The active status is `bilateral`. Look for `local-exposure-grid-build`,
`local-exposure-scene` and, with Bloom, `local-exposure-bloom`.
Unsupported targets, missing compute or scene storage support, unsupported
half-float targets/filtering, invalid settings and preparation failures keep
the ordinary output path. Status reports `unsupported-target`,
`unsupported-device`, `invalid-settings` or `resource-failed` respectively.
Execution or submission errors still follow normal renderer error handling.
