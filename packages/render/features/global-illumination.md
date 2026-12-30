# Global Illumination (DynamicGi Hardware Ray Tracing)

## Overview

ForgeAX provides opt-in DynamicGi-aligned hardware ray-traced Global Illumination (`StandardProfile.gi: { mode: 'dynamic-gi' }`) for multi-bounce diffuse/specular indirect lighting over native Rust `wgpu` adapters supporting `EXPERIMENTAL_RAY_QUERY` and TLAS acceleration structures.

## Minimal Usage

Configure GI in the project's startup render profile (`devkitAppOptions.configuration` or `createRenderer` profile):

```ts
import { DEFAULT_STANDARD_PROFILE, type RenderProfile } from '@forgeax/engine/render';

export const giProfile: RenderProfile = {
  ...DEFAULT_STANDARD_PROFILE,
  gi: { mode: 'dynamic-gi' },
};
```

## Parameters & Defaults

| Setting / Inspection | Default | Behavior |
|:--|:--|:--|
| `StandardProfile.gi.mode` | `'off'` | `'off'` disables GI with zero startup/per-frame overhead; `'dynamic-gi'` enables hardware ray-traced GI when supported |
| `renderer.inspect().gi.effectiveMode` | Derived at device startup | Reports `'dynamic-gi'` on capable native Rust `wgpu` adapters or `'off'` on browser WebGPU / WebGL2 / Dawn hosts |
| Mesh cards & surface cache | Automatic per-mesh build | Native kernel maintains surface-cache cards and TLAS instances for participating opaque meshes |

## Limits & Diagnostics

- Browser WebGPU, WebGL2, and standard Node Dawn do not expose hardware ray queries; `'dynamic-gi'` degrades cleanly to `effectiveMode: 'off'` without crashing (use `Skylight`, `ReflectionProbe`, and `AmbientOcclusion` for cross-platform indirect fill).
- GI captures can produce large `.rhitape` files (~100s of MiB); inspect native ray-query bindings (`BLAS`/`TLAS` status and instance counts) with `forgeax rhi summary` and `openNativeRhiReplaySession`.
- See `packages/render/README.md` and `apps/hello/gi/` for reference scenes and hardware parity checks.
