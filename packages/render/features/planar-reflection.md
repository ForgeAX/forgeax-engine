# Planar Reflections

## Overview

`PlanarReflection` renders a mirrored-camera reflection capture of the scene across an arbitrary world-space plane (`dot(normal, P) = distance`) and composites it inline inside Standard PBR and Single-Layer Water shaders with full precedence over SSR, reflection probes, and Skylight IBL.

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
      distance: 0,
      distortion: 5.0,                 // world-space meters (UE NormalDistortionStrength = 500 cm)
      prefilterRoughness: 0.01,        // depth-aware vertical Gaussian prefilter (UE default 0.01)
      prefilterRoughnessDistance: 100, // reflection distance in meters where full prefilter applies
      generateMipmaps: true,           // enables anisotropic GGX glossy blur for roughness > 0.04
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
| `distance` | `0` | Plane offset along `normal` in world meters (`dot(normal, P) = distance`) |
| `clipBias` | `0.004` | Oblique near-plane bias in meters to prevent self-reflection acne |
| `distortion` | `5.0` | **World-space meters** (virtual reflection sphere radius `position + R * distortion`, matching UE `NormalDistortionStrength = 500 cm`). `0` = unperturbed flat mirror; positive values scale normal-map reflection distortion in world meters. |
| `prefilterRoughness` | `0.01` | UE-aligned depth-aware vertical Gaussian prefilter roughness (`clamped [0, 0.04]`, `0` disables). Keeps near-plane contact reflections sharp while vertically softening reflections at distance. |
| `prefilterRoughnessDistance` | `100` | World-space reflection distance (meters) from the mirror plane at which `prefilterRoughness` reaches its full vertical kernel radius (UE default `10000 cm`). |
| `generateMipmaps` | `true` | Generates a 13-tap Jimenez Gaussian/tent prefiltered mip chain after each capture to drive calibrated GGX glossy blur for `roughness > 0.04` (fading smoothly into 360° IBL/probes across `roughness` `0.55–0.92`). When `false`, reflections stay mirror-sharp at LOD `0` and fade out between roughness `0.2` and `0.3`. |
| `resolutionScale` | `0.5` | Capture resolution relative to main viewport (`0.5–0.85` balances crispness and cost) |
| `distanceFadeStartM` / `distanceFadeEndM` | `0.2` / `0.5` | Receiver distance fade from plane in meters |
| `angleFadeStartDegrees` / `angleFadeEndDegrees` | `20` / `45` | Receiver normal angle fade relative to `normal` |
| `updateIntervalFrames` | `1` | Frames between captures; camera view cuts trigger immediate recapture |

## Limits & Diagnostics

- **Glossy blur roughness threshold (`0.04`) and high-roughness fade (`0.55–0.92`)**: In `samplePlanarGlossy`, `alpha = max(roughness^2 - 0.0016, 0)`. Surfaces with `roughness <= 0.04` sample mirror LOD `0`. Surfaces with `roughness > 0.04` sample the 13-tap prefiltered mip chain along the projected GGX anisotropic lobe and attenuate smoothly from `roughness = 0.55` to `0.92` so very rough surfaces fall back to 360° IBL / reflection probes without sharp planar cutouts.
- **Runtime vs custom-shader materials**: Built-in `Materials.standard({ planarReflection: true })` and runtime inline `surfaceWgsl` materials evaluate inline kernel planar reflections at runtime on both WebGPU and WebGL2 without requiring a pre-cooked `.pack.ts` material. Pre-cooked `surfaceModule` materials resolve their cooked `planarReflection` specialization.
- **Dual-scale surface normals**: Combine macro `normalTexture` with high-frequency `clearcoatNormalTexture` (independent `coordinates.transform.scale`) to break up flat reflections with micro-surface grain.
- **No recursive mirrors**: The mirrored capture pass excludes the reflection plane itself and suppresses nested planar captures.
