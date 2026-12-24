# Volumetric Clouds

## Overview

`VolumetricCloudLayer` renders ray-marched physical clouds with single/multi-scattering, silver lining, and optional cloud shadows. It works both with physical `Atmosphere` (day/dusk/sunset solar transmittance) and with fixed `SkyboxBackground` + `Skylight` + a moon/key `DirectionalLight` (night or overcast skies, inheriting diffuse sky ambient from the bound `Skylight` SH/hemisphere).

## Minimal Usage

Enable `"assetLibraries": ["@forgeax/engine/content"]` in `forge.json` to load the built-in UE-aligned cloud material (`EngineContent.clouds.material`) and 4 cooked presets (`cumulus`, `stratocumulus`, `overcast`, `wispy`):

```ts
import { EngineContent } from '@forgeax/engine/content';
import { DirectionalLight, VolumetricCloudLayer } from '@forgeax/engine/render';
import { cloudMaterialInstanceKind, cloudMaterialKind } from '@forgeax/engine/render/authoring';

// Load a built-in cooked cloud preset (requires "assetLibraries": ["@forgeax/engine/content"] in forge.json)
const material = (
  await ctx.assets.load(EngineContent.clouds.material, cloudMaterialKind)
).unwrap();
const preset = (
  await ctx.assets.load(EngineContent.clouds.stratocumulus, cloudMaterialInstanceKind)
).unwrap();

// Works with either Atmosphere OR SkyboxBackground + Skylight + a key/moon DirectionalLight
world.spawn({
  component: VolumetricCloudLayer,
  data: {
    material,
    materialInstance: preset,
    bottomMeters: 1800,
    thicknessMeters: 3200,
    phaseG: 0.35,
    phaseG2: -0.2,
    phaseBlend: 0.3,
    castCloudShadows: true,
  },
}).unwrap();
```

Without a cooked `material` handle (`material` omitted or `0`), `VolumetricCloudLayer` falls back to its built-in procedural layer controlled by `bottomMeters`, `thicknessMeters`, `coverageBias` (`[-1, 1]`), and `extinctionOverridePerMeter` (`> 0`).

## Parameters & Defaults

| Field / Preset | Default / Values | Role & Intuition |
|:--|:--|:--|
| `EngineContent.clouds.*` | `material`, `cumulus`, `stratocumulus`, `overcast`, `wispy` | Cooked UE-aligned `M_SimpleVolumetricCloud`-equivalent presets from `@forgeax/engine/content` |
| `bottomMeters` / `thicknessMeters` | `5000` / `10000` m | Cloud deck altitude above ground and vertical thickness (lower decks ~1200–2500 m read clearly at street/harbor camera pitches) |
| `phaseG` / `phaseG2` / `phaseBlend` | `0.15` / `-0.2` / `0` (`phaseG`/`phaseG2` in `(-1, 1)`, `phaseBlend` in `[0, 1]`) | Dual Henyey-Greenstein forward/back scattering; positive `phaseG` + `phaseBlend` produces silver lining around sun or moon |
| `multiScatteringOctaves` / `msContribution` / `msOcclusion` / `msEccentricity` | `2` (`0..2` extra octaves = 1..3 total) / `0.5` / `0.5` / `0.5` (`[0, 1]`) | UE multi-scattering approximation lifting dark cloud interiors; values outside valid bounds fail layer extraction and log a `[forgeax/cloud]` warning |
| `windOffsetMeters` | `[0, 0, 0]` m | World-space drift offset updated per frame for animated cloud movement |
| `enableDistantSkyLightSampling` | `true` | Samples `Atmosphere` distant sky LUT when present, or the active `Skylight` isotropic SH DC / hemisphere radiance when using `SkyboxBackground` (night/overcast) |
| `castCloudShadows` / `surfaceShadowStrength` | `true` / `1` | Projects cloud transmittance onto terrain, water, and world geometry |

## Limits & Diagnostics

- A primary `DirectionalLight` is required to illuminate `VolumetricCloudLayer` (sun for day/dusk, or cool moon `DirectionalLight` with `useTemperature: true, temperature: 8000–9000` for night clouds over `SkyboxBackground`).
- Release handles loaded via `ctx.assets.load(...)` inside `ctx.effect()` on teardown.
- Inspect cloud ray-march cost and pass output with `forgeax rhi timing` and `forgeax rhi summary --passes`.
