# Volumetric Clouds

## Overview

`VolumetricCloudLayer` wraps the planet in a spherical cloud shell driven by a Volume material. The last activated layer owns the scene (disabling/removing restores the previous layer). Pair with `DirectionalLight` (`castCloudShadows` for ground shadows), `Atmosphere`, and `Skylight` (`cloudAmbientOcclusion` for sky visibility).

## Minimal Usage

**Built-in presets (zero custom WGSL)**: load `EngineContent.clouds.material` + `cumulus`, `stratocumulus`, `overcast`, or `wispy` (`@forgeax/engine/content`; see [SDK example](../../engine/examples/volumetric-clouds-builtin.ts)). Uses four zero-byte GPU procedural textures (`layoutPattern`, `layoutMask`, `heightProfile`, 3D `bodyNoise`; `wispy` overrides with `layoutCirrus`/`profileCirrus`), `wind` (world m/s), `useDetail` switch (`true`), and `VOLUMETRIC_CLOUD_PARAMETERS` / `VOLUMETRIC_CLOUD_PRESETS` for custom instances.

**Custom Volume material**: author a Scriptable Pack + sibling `.wgsl` (meters, extinction/emission in `m^-1`, dimensionless albedo/AO):

```ts
// band.pack.ts
import { AssetGuid, definePack, definePackageId } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import { ok } from '@forgeax/engine/types';

const packageId = definePackageId('019fb7ce-2001-7000-8000-000000000027');
export const bandGuid = AssetGuid.format(AssetGuid.derive(packageId, 'band'));
export default definePack({
  schemaVersion: '2.0.0',
  packageId,
  build: () => ok({
    band: Materials.volume.cloud({
      source: 'band.wgsl',
      parameters: { speed: { kind: 'scalar', unit: 'm/s', default: 15 }, density: { kind: 'scalar', unit: 'm^-1', default: 0.002 } },
      settings: { conservative: true },
    }),
  }),
});
```

```wgsl
// band.wgsl
fn evaluateConservativeDensity(ctx: VolumeContext, p: VolumeParameters) -> vec4f {
  return vec4f(1.0 - smoothstep(600.0, 1000.0, abs(ctx.positionMeters.x - p.speed * ctx.timeSeconds)), 0.0, 0.0, ctx.heightFraction);
}
fn evaluateVolume(ctx: VolumeContext, p: VolumeParameters, d: vec4f) -> VolumeSample {
  let ext = p.density * d.x * (1.0 - abs(2.0 * d.w - 1.0));
  return VolumeSample(vec3f(ext), vec3f(0.9), vec3f(ext, 0.0, 0.0), 1.0);
}
```

```ts
// Runtime spawn inside ctx.effect
import { VolumetricCloudLayer, VolumetricCloudRendering } from '@forgeax/engine/render';
import { cloudMaterialKind } from '@forgeax/engine/render/authoring';
import { bandGuid } from './band.pack.js';

const material = (await ctx.assets!.load(bandGuid, cloudMaterialKind)).unwrap();
yield () => ctx.assets!.release(material).unwrap();
const layer = ctx.world.spawn(
  { component: VolumetricCloudLayer, data: { material, bottomMeters: 800, thicknessMeters: 1500 } },
  { component: VolumetricCloudRendering, data: { mode: 0, timeSeconds: 0 } },
).unwrap();
yield () => ctx.world.despawn(layer).unwrap();
```

Use `Materials.volume.cloudInstance` + `cloudMaterialInstanceKind` for parameter/texture overrides; clear or replace `materialInstance` when swapping `material`.

## Parameters & Defaults

| `VolumetricCloudLayer` field | Default | Behavior |
| --- | --- | --- |
| `enabled` / `material` / `materialInstance` | `true` / req / opt | Active layer selection, cooked Volume program, and instance overrides |
| `bottomMeters` / `thicknessMeters` | `5000` / `10000` | Shell altitude & thickness (m; min height `100 m`) |
| `entryLimitMeters` / `startDistanceMeters` | `350000` / `0` | Max entry distance / start delay when inside layer |
| `traceLimitMode` / `traceLimitMeters` | `0` / `50000` | `0`: from cloud entry; `1`: from eye (allows curved-planet re-entry) |
| `planetRadiusMeters` / `groundAlbedo` | `6360000` / sRGB 170 | Active `Atmosphere` radius takes priority; albedo feeds ground bounce |
| `perSampleTransmittance` / `skyLightCloudBottomOcclusion` | `false` / `0.5` | Per-sample atmosphere transmittance / default bottom sky attenuation |
| `viewSampleCountScale` / `reflectionViewSampleCountScale` | `1` / `1` | Multiplies 96-sample view budget (`shadow*` scales 10-sample secondary budget) |
| `shadowDistanceMeters` / `stopTransmittance` | `15000` / `0.005` | Secondary ray length (effective min `100 m`) / early-out RGB transmittance |
| `rayleighStartMeters` / `mieStartMeters` / `*FadeMeters` | `0` | Separate aerial scattering start and fade lengths |
| `holdout` / `renderInMainPass` / `visibleInRealTimeSkyCaptures` | `false` / `true` / `true` | Alpha holdout / main camera visibility / sky capture visibility |

### Volume program & rendering policy

- **`VolumeContext`**: `positionMeters`, `cameraRelativeMeters`, `cameraVector`, `sampleDxMeters`, `sampleDyMeters`, `altitudeMeters`, `heightMeters`, `heightFraction`, `shadowDistanceMeters`, `emptyRadiusMeters`, `timeSeconds`. Sample textures with explicit LOD + `volumeSampler`. Up to 4 Boolean static switches (all permutations cooked).
- **Optional `settings`**: `conservative` (nonpositive `x` skips `evaluateVolume`), `advanced` (requires `evaluateVolumePhase(ctx, p) -> vec3f` & `evaluateVolumeScattering(ctx, p) -> vec3f`; `octaves: 0..2`, `perSamplePhase`, `clampMultiScatteringContribution: true`), `emptySpaceSkipping` (requires `evaluateEmptySpace(ctx, p) -> f32`), `raymarchShadow`, `ground`, `overrideAO`, `grayscale` (all default `false`).
- **`VolumetricCloudRendering`**: volumetrics `low` disables clouds; `medium` uses `25000 m` ramp, `high` uses `15000 m` (`distanceToMaxSamplesMeters: -1` inherits; `viewRaySampleMaxCount: 768`, `reflection: 80`, `shadow: 80/24`, `sampleMinCount: 2`, `timeSeconds: -1` frame clock or `0` frozen; `blueNoise` = R8Unorm pow2 vertical stack).
- **`mode`**: `0` (default: quarter trace, half 2×2 temporal history), `1` (half trace, no history), `2` (quarter of `scale` `[0.1..1]`, 4×4 history, depth test), `3` (full trace, depth test). `upsamplingMode`: `0` single, `1` 4-tap jitter, `2` depth test, `3` depth jitter, `4` bilateral (default). Set `volumetricRenderTarget: false` for direct composition.

## Limits & Diagnostics

- **Compute requirements**: Compute tracing needs single-sample rendering + RGBA16F/RG16F storage loads (`disableCompute: true` forces raster; empty-space skipping also needs R16F). Only compute `mode: 0` splits nearest/farthest transport.
- **Diagnostics**: Inspect `cloudLayer` and `featureDiagnostics['kernel.cloud-layer'].inspection` (`issue`, `lastError`, `lighting`, `views`, `historyBytes`, `blueNoiseAtlas`). Locate `cloud-layer-trace`, `cloud-layer-transport`, and `cloud-layer-resolve` via `forgeax rhi summary --passes` (`summarizeSkyGpuPassTiming` reports `mainCloud` when all three run).
