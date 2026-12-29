import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type { KernelStandardLightInput } from '@forgeax/engine-render-kernel';
import {
  groundSolarTransmittance,
  resolveAtmosphereSunLightIndex,
} from '@forgeax/engine-shader/kernel-srp';
import { Atmosphere, DirectionalLight, Skylight } from '../../components/index';

export type CloudRgb = readonly [number, number, number];

/**
 * Extracts rotation-invariant isotropic L0 DC linear sky radiance (`c0 * L0 = (1/4pi) * integral L dOmega`)
 * from a packed L2 `SkyShPolynomial` (UE 5.9 `ReflectionEnvironment.cpp:740-768` / `VolumetricCloud.usf:738`).
 * Cancels the `-c3 * L6` zonal term folded into `sh[c*4 + 3]` using `sh[(3 + c)*4 + 2] = 3 * c3 * L6`.
 */
export function extractSkyShDcLuminance(
  skySh: ArrayLike<number> | undefined,
): CloudRgb | undefined {
  if (skySh === undefined || skySh.length < 12) return undefined;
  const hasZ2 = skySh.length >= 23;
  const r = (skySh[3] ?? Number.NaN) + (hasZ2 ? (skySh[14] ?? 0) / 3 : 0);
  const g = (skySh[7] ?? Number.NaN) + (hasZ2 ? (skySh[18] ?? 0) / 3 : 0);
  const b = (skySh[11] ?? Number.NaN) + (hasZ2 ? (skySh[22] ?? 0) / 3 : 0);
  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) return undefined;
  return [Math.max(0, r), Math.max(0, g), Math.max(0, b)];
}

export interface CloudMapSettings {
  readonly extentMeters: number;
  readonly resolution: number;
  readonly strength: number;
  readonly sampleScale: number;
  readonly biasMeters: number;
  readonly surfaceStrength: number;
  readonly atmosphereStrength: number;
  readonly aperture: number;
}

export interface CloudSun {
  readonly index: 0 | 1;
  readonly direction: CloudRgb;
  readonly outer: CloudRgb;
  readonly ground: CloudRgb;
  readonly scattered: CloudRgb;
  readonly shadow: CloudMapSettings | undefined;
  readonly opaqueShadow: boolean;
  readonly atmosphereShadowLightIndex?: number | undefined;
}

export interface CloudLightingInput {
  readonly planetRadiusMeters: number | undefined;
  readonly atmosphereHeightMeters: number;
  readonly aerialStartMeters: number;
  readonly skyRadiance: CloudRgb;
  readonly lights: readonly KernelStandardLightInput[];
  readonly skyViewSamples: readonly [number, number];
  readonly atmosphereSamples: CloudRgb;
  readonly skyLuminanceFactor: CloudRgb;
  readonly sun: readonly [CloudSun | undefined, CloudSun | undefined];
  readonly ambientOcclusion: CloudMapSettings | undefined;
}

const WHITE = [1, 1, 1] as const;
const BLACK = [0, 0, 0] as const;
function rgb(value: ArrayLike<number>): CloudRgb {
  return [value[0] ?? 0, value[1] ?? 0, value[2] ?? 0];
}

function readOptics(world: World) {
  const query = world.query({ read: [Atmosphere] });
  if (!query.ok) return;
  let optics:
    | (Parameters<typeof groundSolarTransmittance>[0] & {
        start: number;
        samples: readonly [number, number];
        march: CloudRgb;
        factor: CloudRgb;
      })
    | undefined;
  query.value.forEach((row) => {
    if (optics) return;
    const a = row.get(Atmosphere);
    optics = {
      planetRadius: a.planetRadius,
      atmosphereHeight: a.atmosphereHeight,
      rayleighScattering: rgb(a.rayleighScattering),
      rayleighScaleHeight: a.rayleighScaleHeight,
      mieScattering: a.mieScattering,
      mieAbsorption: a.mieAbsorption,
      mieScaleHeight: a.mieScaleHeight,
      absorption: rgb(a.absorption),
      absorptionPeakHeight: a.absorptionPeakHeight,
      absorptionHalfWidth: a.absorptionHalfWidth,
      transmittanceMinLightElevationDegrees: a.transmittanceMinLightElevationDegrees,
      start: a.aerialPerspectiveStart,
      samples: [a.skyViewSampleCountMin, a.skyViewSampleCountMax],
      march: [
        Math.max(1, a.rayMarchSampleCountMin),
        Math.max(1, a.rayMarchSampleCountMin, Math.min(32, a.rayMarchSampleCountMax)),
        Math.max(0.0001, a.rayMarchDistanceToMaxSamplesMeters * 0.001),
      ],
      factor: rgb(a.skyLuminanceFactor),
    };
  });
  return optics;
}

// VolumetricCloudRendering.cpp: GetVolumetricCloudShadowmapResolution and SkyAO setup.
function mapSize(scale: number): number {
  return Math.max(1, Math.min(2048, Math.floor(512 * scale)));
}

function readSkyAO(world: World): CloudMapSettings | undefined {
  const query = world.query({ read: [Skylight] });
  if (!query.ok) return;
  let selected = false;
  let result: CloudMapSettings | undefined;
  query.value.forEach((row) => {
    if (selected) return;
    selected = true;
    const sky = row.get(Skylight);
    if (
      !sky.cloudAmbientOcclusion ||
      !(sky.cloudAmbientOcclusionStrength > 0) ||
      !(sky.cloudAmbientOcclusionExtentMeters > 0)
    )
      return;
    result = {
      extentMeters: sky.cloudAmbientOcclusionExtentMeters,
      resolution: mapSize(sky.cloudAmbientOcclusionMapResolutionScale),
      strength: sky.cloudAmbientOcclusionStrength,
      aperture: Math.max(0, Math.min(1, sky.cloudAmbientOcclusionApertureScale)),
      sampleScale: 1,
      biasMeters: 0,
      surfaceStrength: 0,
      atmosphereStrength: 0,
    };
  });
  return result;
}

export function extractCloudLighting(
  world: World,
  lights: readonly KernelStandardLightInput[],
  skyRadiance: CloudRgb | undefined,
): CloudLightingInput {
  const optics = readOptics(world);
  function sun(index: 0 | 1): CloudSun | undefined {
    const row = resolveAtmosphereSunLightIndex(lights, undefined, index);
    const light = lights[row];
    if (!light?.direction || !(light.intensity > 0)) return;
    const record =
      light.lightEntityId === undefined
        ? undefined
        : world.get(light.lightEntityId as EntityHandle, DirectionalLight);
    const dl = record?.ok ? record.value : undefined;
    const [x, y, z] = light.direction;
    const norm = Math.hypot(x, y, z);
    if (!(norm > 0)) return;
    const direction: CloudRgb = [-x / norm, -y / norm, -z / norm];
    const trans = optics ? groundSolarTransmittance(optics, direction) : WHITE;
    const [r, g, b] = light.color;
    const outer: CloudRgb = [r * light.intensity, g * light.intensity, b * light.intensity];
    return {
      index,
      direction,
      outer,
      ground: [outer[0] * trans[0], outer[1] * trans[1], outer[2] * trans[2]],
      scattered: dl ? rgb(dl.cloudScatteredLuminanceScale) : WHITE,
      atmosphereShadowLightIndex: dl?.castShadowsOnAtmosphere && light.castShadow ? row : undefined,
      opaqueShadow: index === 0 && dl?.castShadowsOnClouds === true && light.castShadow === true,
      shadow:
        dl?.castCloudShadows && dl.cloudShadowStrength > 0 && dl.cloudShadowExtentMeters > 0
          ? {
              extentMeters: dl.cloudShadowExtentMeters,
              resolution: mapSize(dl.cloudShadowMapResolutionScale),
              strength: dl.cloudShadowStrength,
              biasMeters: dl.cloudShadowDepthBiasMeters,
              surfaceStrength: dl.cloudShadowOnSurfaceStrength,
              atmosphereStrength: dl.cloudShadowOnAtmosphereStrength,
              sampleScale: dl.cloudShadowRaySampleCountScale,
              aperture: 0,
            }
          : undefined,
    };
  }
  return {
    planetRadiusMeters: optics?.planetRadius,
    atmosphereHeightMeters: optics?.atmosphereHeight ?? 0,
    aerialStartMeters: Math.max(0, optics?.start ?? 0),
    skyRadiance: skyRadiance ?? BLACK,
    lights,
    skyViewSamples: optics?.samples ?? [4, 32],
    atmosphereSamples: optics?.march ?? [2, 32, 150],
    skyLuminanceFactor: optics?.factor ?? WHITE,
    sun: [sun(0), sun(1)],
    ambientOcclusion: readSkyAO(world),
  };
}
