# Volumetric Clouds

## Overview

`VolumetricCloudLayer` renders ray-marched physical clouds with single/multi-scattering, silver lining, and optional cloud shadows. It works both with physical `Atmosphere` (day/dusk/sunset solar transmittance) and with fixed `SkyboxBackground` + `Skylight` + a moon/key `DirectionalLight` (night or overcast skies, inheriting diffuse sky ambient from the bound `Skylight` SH/hemisphere).

Each world has one active layer. Within its spherical shell a program can evaluate any number of
disconnected regions, holes, heights and light sources in one world-space function. Cameras can
start below, within or above the layer. Shell distances and positions use metres.

## Minimal Usage

### A spatial field in a Scriptable Pack

In this example a horizontal band has a gap at its centre and a localized emissive region.
The same coordinates define the field in every camera. The Pack and its sibling WGSL file are
the complete material source. No editor, brush data, generated weather textures or content library
is involved.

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
      model: { kind: 'program', source: 'band.wgsl' },
      parameters: {
        radius: { kind: 'scalar', unit: 'm', default: 80 },
        density: { kind: 'scalar', unit: 'm^-1', default: 0.035 },
      },
    }),
  }),
});
```

`band.wgsl`

```wgsl
fn evaluateCloudMedium(ctx: CloudMediumContext, params: CloudParameters) -> CloudMediumSample {
  let p = ctx.positionMeters - ctx.windOffsetMeters;
  let ring = 1.0 - smoothstep(9.0, 28.0, abs(length(p.xz) - params.radius));
  let h = ctx.heightFraction - 0.5 - 0.15 * sin(p.x * 0.03);
  let extinction = params.density * ring * (1.0 - smoothstep(0.06, 0.20, abs(h)));
  let glow = 1.0 - smoothstep(4.0, 40.0, distance(p, vec3f(0.0, 60.0, -params.radius)));
  return CloudMediumSample(extinction, vec3f(0.91, 0.94, 1.0),
    extinction * glow * vec3f(1.4, 0.45, 0.12), 1.0);
}
```

The scene plugin has an asset service, a world and a directional light. The example uses
an opaque camera background (`clearColor: [0.025, 0.047, 0.13, 1]`). Cloud compositing
changes RGB and preserves scene alpha. Over transparent empty space the camera's default
clear alpha of zero leaves the result transparent. With a camera at
`[0, 60, 0]` looking along −Z the ray crosses the band. The position `[0, 60, -80]` lies
inside it. A camera at `[0, 300, 0]` looking down sees the opening.

```ts
import { VolumetricCloudLayer } from '@forgeax/engine/render';
import { cloudMaterialKind } from '@forgeax/engine/render/authoring';
import { bandGuid } from './band.pack.js';

const material = (await ctx.assets.load(bandGuid, cloudMaterialKind)).unwrap();
world.spawn({
  component: VolumetricCloudLayer,
  data: {
    material, bottomMeters: 10, thicknessMeters: 100, traceLimitMeters: 320,
    viewMinSamples: 16, viewDistanceToMaxSamplesMeters: 600, viewTraceDownsample: 2,
    castCloudShadows: false,
  },
}).unwrap();
```

`CloudMediumContext` supplies world and camera-relative positions, normalized height from
cloud bottom (0) to top (1), and the layer's wind offset. The function determines how wind
affects its coordinates. `sampleDxMeters` and `sampleDyMeters` are zero in this path.
The 320 m trace limit bounds nearly horizontal rays in this 80 m radius field.
The four outputs are extinction in reciprocal metres, linear RGB scattering albedo, linear
RGB emission per metre and ambient occlusion. A positive extinction override replaces
nonzero material extinction. Emission is authored in the medium. Scene point lights do
not supply it. Program parameters also support vector values, static switches and 2D/3D textures.

### Built-in weather material

Enable `"assetLibraries": ["@forgeax/engine/content"]` in `forge.json` to load the built-in cloud material (`EngineContent.clouds.material`) and 4 cooked presets (`cumulus`, `stratocumulus`, `overcast`, `wispy`):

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
| `EngineContent.clouds.*` | `material`, `cumulus`, `stratocumulus`, `overcast`, `wispy` | Cooked weather presets from `@forgeax/engine/content` |
| `bottomMeters` / `thicknessMeters` | `5000` / `10000` m | Nonnegative altitude above the ground sphere and positive layer thickness. The cloud shell uses the active atmosphere radius, or 6,360,000 m without an atmosphere. |
| `entryLimitMeters` / `traceLimitMeters` | `350000` / `200000` m | Maximum distance to the cloud and maximum path length from entry |
| `viewSampleCountScale` | `1` | Main-view budget multiplier on 96 samples, up to 768 |
| `viewMinSamples` | `2` | Minimum main-view budget for a nonempty interval, integer 1–768 |
| `viewDistanceToMaxSamplesMeters` | `0` (inherit) | A positive length in metres replaces the group distance for this layer. Zero restores inheritance. |
| `viewTraceDownsample` | `4` or `2`, default `4` | Divisor of each internal screen dimension for depth reduction and cloud tracing. Reconstruction doubles both trace dimensions. |
| `viewBlueNoise` / `stopTransmittance` | `true` / `0.005` | Jitter within the step and transmittance threshold for early exit |
| `phaseG` / `phaseG2` / `phaseBlend` | `0.15` / `-0.2` / `0` (`phaseG`/`phaseG2` in `(-1, 1)`, `phaseBlend` in `[0, 1]`) | Dual Henyey-Greenstein forward/back scattering; positive `phaseG` + `phaseBlend` produces silver lining around sun or moon |
| `multiScatteringOctaves` / `msContribution` / `msOcclusion` / `msEccentricity` | `2` (`0..2` extra octaves = 1..3 total) / `0.5` / `0.5` / `0.5` (`[0, 1]`) | Multi-scattering approximation; values outside valid bounds fail layer extraction and log a `[forgeax/cloud]` warning |
| `windOffsetMeters` | `[0, 0, 0]` m | World-space drift offset updated per frame for animated cloud movement |
| `enableDistantSkyLightSampling` | `true` | Samples `Atmosphere` distant sky LUT when present, or the active `Skylight` isotropic SH DC / hemisphere radiance when using `SkyboxBackground` (night/overcast) |
| `selfShadow` / `shadowMode` | `true` / `0` | Attenuation on the light path inside the medium. Mode 0 traces toward the sun. Mode 1 samples the cloud shadow map. |
| `shadowDistanceMeters` / `shadowSamples` | `15000` / `10` | Maximum length and number of samples of a secondary sun ray in mode 0 |
| `castCloudShadows` / `surfaceShadowStrength` | `true` / `1` | Projects cloud transmittance onto terrain, water, and world geometry |

### Volumetrics quality

`quality.groups.volumetrics` selects the cloud settings independently of the shading
and shadow groups. These are the cloud entries of `BaseScalability.ini` EffectsQuality.

| Group | Effects row | Layer | Inherited distance D |
|:--|:--|:--|--:|
| `low` | 0 | Off, including cloud shadows and sky capture | 25,000 m (inactive) |
| `medium` | 1 | On | 25,000 m |
| | 2 | On | 15,000 m |
| `high` | 3 | On | 15,000 m |
| | Cine | On | 15,000 m |

The group controls availability. An enabled group leaves the layer's `enabled` value
intact. A disabled group schedules no cloud passes even when the layer has an explicit
distance. Switching back restores the authored layer. A host without a quality budget
uses the High row. The groups do not alter the trace grid, minimum step count or shadow
sample count. A positive layer distance takes precedence even when it equals 15,000 m.

For a nonempty visible path of length L, D is the positive layer distance or the
inherited distance above. The budget before skipping and early exit is
`floor(max(viewMinSamples, B * min(1, L / D)))`, where
`B = clamp(floor(96 * viewSampleCountScale * cloudSampleScale), 2, 768)`.
Explicit `rendering.qualityLimits.cloudSampleScale` scales the view multiplier
(default 1). `cloudShadowSamples` caps the secondary ray count (0 means uncapped).
A 350 m path at default scale
has 2 steps with a 15,000 m reference and 56 with a 600 m reference. At 640 × 360
internal resolution the two trace grids are 160 × 90 and 320 × 180, independent of L.
Sky capture and shadow rays have separate budgets.

### Light transport

The first directional light supplies incoming sunlight. The light direction
points along light travel. A sky material locating the sun in world space uses
the opposite unit vector. At each sample the scattering coefficient is the
extinction times the albedo. The direct term also includes the phase function,
sun transmittance and cloud self-shadow. The skylight term includes material AO.
Emission is a separate source per metre. It is attenuated on the path to the camera
and remains present when the directional light is off. Cloud shadow projection on
surfaces and self-shadow within the cloud have separate switches.

## Limits & Diagnostics

- Only the primary directional light supplies direct sunlight to a cooked layer.
- Asset handles loaded by `ctx.assets.load(...)` remain live until their owner releases them.
- `forgeax rhi summary --passes` lists the passes for a captured frame.
  `forgeax rhi timing` reports GPU timing when timestamp queries are available.
