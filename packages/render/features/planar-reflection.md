# Planar Reflections

## Overview

`PlanarReflection` renders a mirrored-camera reflection capture of the scene across an arbitrary world-space Hessian plane (`dot(normal, P) + distance = 0`) and composites it inline inside Standard PBR and Single-Layer Water shaders with full precedence over SSR, reflection probes, and Skylight IBL. For a horizontal mirror at height `y = H` with `normal: [0, 1, 0]`, set `distance: -H` so `dot([0, 1, 0], [x, H, z]) + (-H) = 0`.

Attach `PlanarReflection` directly to the **active `Camera` entity** (the renderer queries `[Camera, PlanarReflection]`). Attaching it to a floor or water mesh entity produces no capture.

## Minimal Usage

```ts
import { Camera, Materials, PlanarReflection, perspective } from '@forgeax/engine/render';

// Attach PlanarReflection directly on the Camera entity.
world.spawn(
  { component: Transform, data: { pos: [0, 1.5, 6] } },
  { component: Camera, data: perspective({ fov: Math.PI / 4, near: 0.1, far: 200 }) },
  {
    component: PlanarReflection,
    data: {
      normal: [0, 1, 0],
      distance: 0,                     // Hessian plane dot(normal, P) + distance = 0 (use -H for y = H)
      distortion: 5.0,                 // world-space meters (UE NormalDistortionStrength = 500 cm)
      prefilterRoughness: 0.01,        // depth-aware vertical Gaussian prefilter (UE default 0.01)
      prefilterRoughnessDistance: 100, // reflection distance in meters where full prefilter applies
      captureExtraFovDegrees: 6,       // overscan FOV margin in degrees for distorted edge rays
      generateMipmaps: true,           // enables anisotropic GGX glossy blur for roughness > 0.045
      resolutionScale: 0.75,
      updateIntervalFrames: 1,
    },
  },
);

// Built-in Standard materials support runtime planarReflection directly (no .pack.ts cook needed).
const floorMat = assets.create(
  Materials.standard({ baseColor: [0.08, 0.08, 0.1, 1], roughness: 0.12, planarReflection: true }),
).unwrap();
```

## Parameters & Defaults

| Field | Default | Meaning & Units |
| --- | --- | --- |
| `normal` | `[0, 1, 0]` | Unit world-space plane normal |
| `distance` | `0` | Hessian plane offset in world meters (`dot(normal, P) + distance = 0`; a plane at `y = H` along `[0, 1, 0]` uses `distance = -H`) |
| `clipBias` | `0.001` | Clipping plane bias in meters to prevent self-reflection acne |
| `distortion` | `5.0` | **World-space meters** (virtual reflection sphere radius `position + R * distortion`, matching UE `NormalDistortionStrength = 500 cm`). `0` = unperturbed flat mirror; positive values scale normal-map reflection distortion in world meters. |
| `prefilterRoughness` | `0.01` | UE-aligned depth-aware vertical Gaussian prefilter roughness (`clamped [0, 0.04]`, `0` disables). Keeps near-plane contact reflections sharp while vertically softening reflections at distance. |
| `prefilterRoughnessDistance` | `100` | World-space reflection distance (meters) from the mirror plane at which `prefilterRoughness` reaches its full vertical kernel radius (UE default `10000 cm`). |
| `captureExtraFovDegrees` | `6` | Extra half-FOV overscan (degrees) applied to the mirrored capture projection so wave/ripple-distorted rays near viewport edges sample real overscan pixels. |
| `generateMipmaps` | `true` | Generates a 13-tap Jimenez Gaussian/tent prefiltered mip chain after each capture to drive calibrated GGX glossy blur for `roughness > 0.045` (fading smoothly into 360° IBL/probes across `roughness` `0.55–0.92`). When `false`, reflections stay mirror-sharp at LOD `0` and fade out between roughness `0.2` and `0.3`. |
| `resolutionScale` | `1` | Capture resolution relative to main viewport (`0.5–1.0` balances crispness and cost) |
| `distanceFadeStartM` / `distanceFadeEndM` | `0.6` / `1` | Receiver distance fade from plane in meters |
| `angleFadeStartDegrees` / `angleFadeEndDegrees` | `20` / `30` | Receiver normal angle fade relative to `normal` |
| `updateIntervalFrames` | `1` | Frames between captures; camera view cuts trigger immediate recapture |

## Limits & Diagnostics

- **Screen-edge fade & overscan**: `samplePlanarReflection` feathers reflection coverage to `0` across a 3% border inside `[0, 1]` and returns `alpha = 0` outside `[0, 1]` so off-frustum rays fall back cleanly to SSR, `ReflectionProbe`, or Skylight IBL without stretching edge texels. Default `captureExtraFovDegrees: 6` provides real overscan around the main viewport.
- **Smooth normal-tilt distortion guard**: Virtual-sphere normal distortion ramps smoothly via `smoothstep(2.0e-6, 1.0e-5, dot(normal - plane.xyz, normal - plane.xyz))`, keeping 10-bit G-Buffer quantized flat mirrors (`~1.91e-6`) jitter-free while preserving subtle water-ripple perturbation without a hard dead-zone cliff.
- **Glossy blur roughness floor (`0.045`) and high-roughness fade (`0.55–0.92`)**: In `samplePlanarGlossy`, `alpha = max(roughness^2 - 0.002025, 0)`. Surfaces at or below the `0.045` PBR roughness floor sample mirror LOD `0` continuously across Forward and Deferred paths. Surfaces with `roughness > 0.045` sample the 13-tap prefiltered mip chain along the projected GGX anisotropic lobe and attenuate smoothly from `roughness = 0.55` to `0.92` so very rough surfaces fall back to 360° IBL / reflection probes without sharp planar cutouts.
- **Runtime vs custom-shader materials**: Built-in `Materials.standard({ planarReflection: true })` and runtime inline `surfaceWgsl` materials evaluate inline kernel planar reflections at runtime on both WebGPU and WebGL2 without requiring a pre-cooked `.pack.ts` material. Pre-cooked `surfaceModule` materials resolve their cooked `planarReflection` specialization.
- **Dual-scale surface normals**: Combine macro `normalTexture` with high-frequency `clearcoatNormalTexture` (independent `coordinates.transform.scale`) to break up flat reflections with micro-surface grain.
- **No recursive mirrors**: The mirrored capture pass excludes the reflection plane itself and suppresses nested planar captures.
