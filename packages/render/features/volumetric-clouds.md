# Volumetric Clouds

## Overview

A `VolumetricCloudLayer` surrounds a planet with a spherical shell. Its Volume
material decides where the medium exists, how it scatters and absorbs light, and
what it emits. Put several disjoint shapes in one material if they occupy the
same world. The last activated layer owns the scene. Disabling or removing it
restores the preceding active layer.

Use a `DirectionalLight` for the sun, `Atmosphere` for planetary scattering and
a `Skylight` for sky illumination and capture. `DirectionalLight.castCloudShadows`
controls shadows on surfaces. `Skylight.cloudAmbientOcclusion` enables a separate
sky visibility map. Material ray-marched self-shadowing works independently of
a light's projected shadow map.

## Minimal Usage

For built-in clouds, load `EngineContent.clouds.material` and one of
`cumulus`, `stratocumulus`, `overcast` or `wispy` from the same object.
The [SDK example](../../engine/examples/volumetric-clouds-builtin.ts)
shows the complete plugin lifecycle and a custom instance. This standalone
procedural material has no texture dependencies. Its `windVelocity` is a
world-space vector in m/s, initially zero. Its `detail` switch defaults to true.
Import `SIMPLE_VOLUMETRIC_CLOUD_PARAMETERS` and `SIMPLE_VOLUMETRIC_CLOUD_PRESETS`
from `@forgeax/engine/content` for declarations and overrides.

For a custom Volume material, create a Scriptable Pack and a sibling WGSL file.
This example emits red light
in the denser part of a drifting band. The world, camera-relative position,
height and distance inputs use meters. RGB extinction and emission use inverse
meters. Albedo and material ambient occlusion are dimensionless.

`band.pack.ts`

```ts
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
      parameters: {
        speed: { kind: 'scalar', unit: 'm/s', default: 15 },
        density: { kind: 'scalar', unit: 'm^-1', default: 0.002 },
      },
      settings: { conservative: true },
    }),
  }),
});
```

`band.wgsl`

```wgsl
fn evaluateConservativeDensity(ctx: VolumeContext, p: VolumeParameters) -> vec4f {
  let x = ctx.positionMeters.x - p.speed * ctx.timeSeconds;
  let shape = 1.0 - smoothstep(600.0, 1000.0, abs(x));
  return vec4f(shape, 0.0, 0.0, ctx.heightFraction);
}

fn evaluateVolume(ctx: VolumeContext, p: VolumeParameters, d: vec4f) -> VolumeSample {
  let extinction = p.density * d.x * (1.0 - abs(2.0 * d.w - 1.0));
  return VolumeSample(vec3f(extinction), vec3f(0.9), vec3f(extinction, 0.0, 0.0), 1.0);
}
```

Load the material through the scene's asset service. Aim a camera above the
horizon at the band. Put the optional rendering policy on the same entity. Register cleanup in the plugin scope.

```ts
import { VolumetricCloudLayer, VolumetricCloudRendering } from '@forgeax/engine/render';
import { cloudMaterialKind } from '@forgeax/engine/render/authoring';
import { bandGuid } from './band.pack.js';

const { assets, world } = ctx;
if (!assets) throw new Error('Missing asset service');
await ctx.effect(async function* () {
  const material = (await assets.load(bandGuid, cloudMaterialKind)).unwrap();
  yield () => assets.release(material).unwrap();
  const layer = world.spawn(
    { component: VolumetricCloudLayer, data: { material, bottomMeters: 800, thicknessMeters: 1500 } },
    { component: VolumetricCloudRendering, data: { mode: 0, timeSeconds: 0 } },
  ).unwrap();
  yield () => world.despawn(layer).unwrap();
  world.set(layer, VolumetricCloudRendering, { timeSeconds: 20 }).unwrap();
});
```

To substitute another material, load its handle and change `material`. Clear or
replace `materialInstance` in the same edit. `Materials.volume.cloudInstance`
takes the material GUID, matching parameter declarations and an overrides
record. Load the instance with `cloudMaterialInstanceKind`. For live editing,
create an instance from the decoded preset, update its overrides, then release
the handles when the scene no longer uses them.

## Parameters & Defaults

Read `VolumetricCloudLayer.fields` and `VolumetricCloudRendering.fields` for
the reflected storage types and defaults. The editor's slider limits can be
narrower than the accepted range.

| Layer field | Default | Behavior |
| --- | --- | --- |
| `enabled` | true | Participates in active layer selection. |
| `material`, `materialInstance` | Required material, optional instance | The cooked Volume program and its overrides. |
| `bottomMeters`, `thicknessMeters` | 5000, 10000 | Altitude and height above the ground sphere. Height is at least 100 m. |
| `entryLimitMeters`, `startDistanceMeters` | 350000, 0 | Reject a more distant entry. Delay the first sample when flying inside the layer. |
| `traceLimitMode`, `traceLimitMeters` | 0, 50000 | Mode 0 measures from cloud entry. Mode 1 measures from the eye and allows re-entry on a curved planet. |
| `planetRadiusMeters` | 6360000 | Active atmosphere radius takes priority. |
| `groundAlbedo` | Linear RGB converted from sRGB 170 | Used by material ground scattering. |
| `perSampleTransmittance` | false | Evaluate atmospheric transmittance at each sample using the active atmosphere. |
| `skyLightCloudBottomOcclusion` | 0.5 | Bottom sky attenuation when the material omits an explicit AO override. |
| `viewSampleCountScale`, `reflectionViewSampleCountScale` | 1, 1 | Multiply the 96-sample view budget. |
| `shadowViewSampleCountScale`, `shadowReflectionViewSampleCountScale` | 1, 1 | Multiply the 10-sample secondary-ray budget. |
| `shadowDistanceMeters` | 15000 | Secondary ray length. Component minimum 10 m, effective minimum 100 m. |
| `stopTransmittance` | 0.005 | Stop after all RGB channels drop below the threshold. |
| `rayleighStartMeters`, `mieStartMeters`, `rayleighFadeMeters`, `mieFadeMeters` | 0 | Separate aerial scattering starts and fade lengths. |
| `holdout` | false | Suppress cloud radiance and attenuate scene alpha on alpha-capable targets. |
| `renderInMainPass`, `visibleInRealTimeSkyCaptures` | true, true | Control camera and sky capture visibility separately. |

### Volume program

`VolumeContext` contains `positionMeters`, `cameraRelativeMeters`, `cameraVector`,
`sampleDxMeters`, `sampleDyMeters`, `altitudeMeters`, `heightMeters`,
`heightFraction`, `shadowDistanceMeters`, `emptyRadiusMeters` and `timeSeconds`.
Use explicit texture LOD with the declared parameter names and `volumeSampler`
(repeat, linear minification/magnification and linear mip filtering). The material
compiler owns bindings. A material accepts up to four Boolean static switches.
The cooker builds all permutations. Scalar and vector edits only change the
selected parameter block. Parameter `range` limits legal scalar values, while
`slider` is an editor hint. Textures must match the declared 2D or 3D dimension,
color space and mip count when specified. A `fixed` texture cannot be overridden.

- A nonpositive conservative density X skips the full evaluation. The other
  three lanes can carry intermediate results.
- `settings.advanced` defaults to false. Enabling it requires `evaluateVolumePhase(ctx, p) -> vec3f` and
  `evaluateVolumeScattering(ctx, p) -> vec3f`. The first returns two
  Henyey–Greenstein parameters and a blend. The second returns multiple
  scattering contribution, extinction and phase factors. Set `octaves` to
  0 (default), 1 or 2 extra orders and `perSamplePhase` to evaluate phase along the ray.
  `clampMultiScatteringContribution` defaults to true. Enable `overrideAO` for
  the shader to use the material's `materialAO` output for sky lighting.
- `raymarchShadow`, `ground`, `overrideAO`, `grayscale`, `conservative` and
  `emptySpaceSkipping` default off. Grayscale uses red for the medium properties.
  `emptySpaceSkipping` requires `evaluateEmptySpace(ctx, p) -> f32` and must
  conservatively bound the whole sample region.

### Rendering policy

The volumetrics quality group disables clouds on Low. Medium uses a 25000 m
ramp and High uses 15000 m. `distanceToMaxSamplesMeters` defaults to −1 for
quality inheritance. A nonnegative value overrides the tier. Zero and values
below 0.01 m use a one-centimeter ramp. `viewRaySampleMaxCount` and `reflectionRaySampleMaxCount` cap
the scaled view budgets at 768 and 80 by default. Shadow caps are 80 and 24.
Each scaled count is clamped, then converted to an integer. A primary ray
uses the fraction of the ramp it traverses, with `sampleMinCount` 2 by default.
`sampleClampCount` truncates the tail after the step length is evaluated.

`blueNoise` takes a linear R8Unorm 2D atlas of vertically stacked square
frames. Width and whole frame count must be powers of two. The shader reads
mip zero with the per-view frame index modulo eight. An absent atlas supplies
the zero sample. Reflection rays use a half step. `timeSeconds` defaults to
−1 for the frame clock. Set it to zero to freeze material time.

| `mode` | Trace grid | History | Composite |
| --- | --- | --- | --- |
| 0 (default) | Quarter | Half resolution, 2×2 phase | Selected upsampling mode |
| 1 | Half | None | Selected upsampling mode |
| 2 | Quarter of scaled view | Scaled view, 4×4 phase | Depth test |
| 3 | Full | None | Depth test |

`scale` applies only to mode 2 and accepts 0.1 through 1. `upsamplingMode` is
0 for a single sample, 1 for four jittered samples, 2 for a depth test, 3 for
depth-tested jitter, and 4 for bilateral upsampling. The default is 4. Turn
off `volumetricRenderTarget` for direct scene composition. Orthographic and
stateless reflection views also trace directly.

## Limits & Diagnostics

- Renderer inspection field `cloudLayer` maps submitted view IDs to actual
  sizes, phase, history use, pre-exposure, effective budgets, path, raster
  reason, selected program and material values. `blueNoiseAtlas` records
  its GUID, resource revision, dimensions and mip. Disabled layers own no
  history. Pipeline preparation and failed submissions leave history unadvanced.
- Inspect `featureDiagnostics` for `kernel.cloud-layer`. Its `inspection`
  exposes `issue` for an invalid layer, pending texture or failed feature.
  `inspection.feature` reports `lastError`, `lighting`, `views`, `historyBytes`
  and `stagedHistoryBytes` once the feature exists.
  Texture descriptor bytes exclude physical allocator overhead and driver caches.
- Compute tracing requires single-sample rendering and storage loads for
  RGBA16F and RG16F. `disableCompute` forces raster. Only compute mode 0
  uses separate nearest and farthest transport. Empty-space skipping also
  needs R16F storage loads, a matching material and a renderer request.
- Use `forgeax rhi summary --passes` to locate `cloud-layer-trace`,
  `cloud-layer-transport` and `cloud-layer-resolve`. `summarizeSkyGpuPassTiming`
  reports their interval union in `mainCloud` only when all three executed.
  The `cloud` group also counts depth preparation, cloud shadow, sky AO and
  cloud-specific capture passes. Inspect per-pass GPU queries for details.
  Missing or zero-duration measurements cannot establish a GPU budget.
