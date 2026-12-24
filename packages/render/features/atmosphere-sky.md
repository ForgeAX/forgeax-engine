# Physical Atmosphere & Skylight IBL

## Overview

`Atmosphere`, `Skylight`, and `SkyboxBackground` provide sky rendering and physically based image-based lighting (IBL). Use `Atmosphere` for dynamic outdoor time-of-day skies driven by the sun `DirectionalLight`, or `SkyboxBackground` + `Skylight.equirect` for fixed night/indoor/HDRI environments. Both modes pair directly with `VolumetricCloudLayer` (under `SkyboxBackground`, clouds inherit diffuse ambient lighting from the bound `Skylight` SH/hemisphere and direct rim lighting from the primary moon/key `DirectionalLight`).

## Minimal Usage

```ts
import { World } from '@forgeax/engine/ecs';
import { Atmosphere, Skylight } from '@forgeax/engine/render';

const world = new World();
world.spawn({ component: Atmosphere, data: {} }).unwrap();
world.spawn({ component: Skylight, data: { intensity: 1.0 } }).unwrap();
```

## Parameters & Defaults

| Component | Role | Key behavior |
|:--|:--|:--|
| `Atmosphere` | Physical Rayleigh/Mie sky + aerial perspective | Coupled to the primary sun `DirectionalLight` direction and solar transmittance |
| `Skylight` | Diffuse SH + specular prefiltered IBL | Captures physical `Atmosphere` + active `VolumetricCloudLayer` into a 128×128×6 cubemap (8 mips) automatically when no `equirect` is provided |
| `SkyboxBackground` | Equirectangular background sky | Visual background only; pair with `Skylight` to light surfaces |
| `Atmosphere.backgroundOnly` | `false` | Disables aerial perspective scattering while keeping the sky dome |

## Limits & Diagnostics

- An `Atmosphere` scene requires zero `Skylight.ambientIrradiance` (even when an `equirect` image overrides captured sky IBL); non-zero conflicts are rejected pre-admission and reported by `getSkylightDiagnostics()`.
- With a full `Atmosphere`, the selected sun's `DirectionalLight.color` and `temperature` describe sunlight above the atmosphere. The default surface lighting uses ground-level transmittance. Uniform Forward applies it once when packing the sun's direct-light color, leaving the sky and aerial inputs unchanged. Set `DirectionalLight.perPixelAtmosphereTransmittance` to `true` for lighting that varies with surface position. Only that mode compiles the solar integral into the Uniform Forward shader. A background-only atmosphere leaves direct light unchanged.
- When `Atmosphere` drives the physical sky IBL cubemap without an external `equirect`, `Skylight.color` (default `[1, 1, 1]`) acts as a multiplicative tint on the already Rayleigh/Mie-colored sky capture (leaving `[1, 1, 1]` preserves the physical sky hue), while optional `Skylight.groundColor` overrides `Atmosphere.groundAlbedo` for the lower-hemisphere sunlit ground bounce. Active `VolumetricCloudLayer` entities are composited into the captured cubemap prior to SH projection and specular mipmap filtering, with cache invalidation quantized to wind/camera buckets (32 m / 64 m) so static frames incur zero re-capture cost.
- The Sky-View LUT (`192×208`) concentrates angular texel density near the horizon with half-texel hemisphere clamping so sky background, reflection probes, and sky IBL cubemaps transition smoothly across the horizon without black-texel bleeding.
- Setting only `SkyboxBackground` without `Skylight` leaves metallic and shadowed surfaces black.
- `Skylight.color` and `Skylight.groundColor` are **linear RGB** (use `srgbToLinear('#...')` from `@forgeax/engine/types` when authoring from hex).

### Aerial lookup

The 16-slice fast path stores scalar extinction. Its packed sampler clamps
the eight trilinear neighbors once per axis and reads luminance and scalar
extinction from the first two words. The 32-slice RGB path retains the full
transport sampler.
