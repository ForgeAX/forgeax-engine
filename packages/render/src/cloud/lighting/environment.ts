import { CloudLayerInvalidParameterError, halfToFloat32 } from '@forgeax/engine-render-kernel';
import type { CloudRgb } from '../contracts';
import {
  type AtmosphereOptics as AtmosphereParameters,
  groundSolarTransmittance,
} from './ground-solar';

export const CLOUD_ATMOSPHERE_TARGETS = {
  transmittance: 'cloud-atmosphere-transmittance',
  distantSkyLight: 'cloud-atmosphere-distant-sky',
} as const;

export interface CloudLightingEnvironment {
  readonly groundSolarTransmittance?: CloudRgb;
  readonly atmosphereAvailable: boolean;
  readonly skyLuminance: CloudRgb;
  readonly skySource: 'none' | 'atmosphere' | 'skylight' | 'unavailable-image';
}

export interface EquirectSkyLuminanceInput {
  readonly width: number;
  readonly height: number;
  readonly format: string;
  readonly colorSpace?: 'linear' | 'srgb' | undefined;
  readonly data: Uint8Array;
}

export interface SkylightLuminanceInput {
  readonly equirectHandle?: number | undefined;
  /** Pre-integrated solid-angle-weighted spherical average linear RGB luminance of the equirect. */
  readonly equirectSkyLuminance?: CloudRgb | undefined;
  /** Optional packed L2 `SkyShPolynomial` (28 floats) matching UE 5.9 `SkyIrradianceEnvironmentMap`. */
  readonly envSkySh?: ArrayLike<number> | undefined;
  readonly color: ArrayLike<number>;
  readonly groundColor?: readonly number[] | undefined;
  readonly ambientIrradiance?: readonly number[] | undefined;
  readonly intensity: number;
}

let srgbToLinearLut: Float32Array | undefined;

function getSrgbToLinearLut(): Float32Array {
  if (srgbToLinearLut !== undefined) return srgbToLinearLut;
  const lut = new Float32Array(256);
  for (let i = 0; i < 256; i++) {
    const c = i / 255;
    lut[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }
  srgbToLinearLut = lut;
  return lut;
}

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

function accumulateFloatEquirectLuminance(
  view: Uint16Array | Float32Array,
  isF16: boolean,
  width: number,
  height: number,
): CloudRgb | undefined {
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let weightSum = 0;
  const pixelCount = Math.min(width * height, view.length >>> 2);
  for (let y = 0; y < height; y++) {
    const rowStart = y * width;
    if (rowStart >= pixelCount) break;
    const rowEnd = Math.min(rowStart + width, pixelCount);
    const sinTheta = Math.sin((Math.PI * (y + 0.5)) / height);
    let rowR = 0;
    let rowG = 0;
    let rowB = 0;
    let valid = 0;
    for (let i = rowStart; i < rowEnd; i++) {
      const base = i * 4;
      const r = isF16 ? halfToFloat32(view[base] as number) : (view[base] as number);
      const g = isF16 ? halfToFloat32(view[base + 1] as number) : (view[base + 1] as number);
      const b = isF16 ? halfToFloat32(view[base + 2] as number) : (view[base + 2] as number);
      if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) continue;
      rowR += Math.max(0, r);
      rowG += Math.max(0, g);
      rowB += Math.max(0, b);
      valid += 1;
    }
    if (valid > 0) {
      sumR += rowR * sinTheta;
      sumG += rowG * sinTheta;
      sumB += rowB * sinTheta;
      weightSum += valid * sinTheta;
    }
  }
  return weightSum > 0 ? [sumR / weightSum, sumG / weightSum, sumB / weightSum] : undefined;
}

function accumulateUnorm8EquirectLuminance(
  bytes: Uint8Array,
  width: number,
  height: number,
  srgb: boolean,
): CloudRgb | undefined {
  const lut = srgb ? getSrgbToLinearLut() : undefined;
  const inv255 = 1 / 255;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let weightSum = 0;
  const pixelCount = Math.min(width * height, bytes.byteLength >>> 2);
  for (let y = 0; y < height; y++) {
    const rowStart = y * width;
    if (rowStart >= pixelCount) break;
    const rowEnd = Math.min(rowStart + width, pixelCount);
    const sinTheta = Math.sin((Math.PI * (y + 0.5)) / height);
    let rowR = 0;
    let rowG = 0;
    let rowB = 0;
    for (let i = rowStart; i < rowEnd; i++) {
      const base = i * 4;
      const r8 = (bytes[base] ?? 0) & 0xff;
      const g8 = (bytes[base + 1] ?? 0) & 0xff;
      const b8 = (bytes[base + 2] ?? 0) & 0xff;
      rowR += lut !== undefined ? (lut[r8] as number) : r8 * inv255;
      rowG += lut !== undefined ? (lut[g8] as number) : g8 * inv255;
      rowB += lut !== undefined ? (lut[b8] as number) : b8 * inv255;
    }
    const count = rowEnd - rowStart;
    sumR += rowR * sinTheta;
    sumG += rowG * sinTheta;
    sumB += rowB * sinTheta;
    weightSum += count * sinTheta;
  }
  return weightSum > 0 ? [sumR / weightSum, sumG / weightSum, sumB / weightSum] : undefined;
}

/**
 * Integrates the solid-angle-weighted (`sin(theta)`) spherical average linear RGB radiance
 * of an equirectangular sky texture (`(1 / 4pi) * integral L(theta, phi) sin(theta) dtheta dphi`),
 * matching the isotropic L0 DC diffuse irradiance term (`E_avg / pi`) used by UE 5.9 volumetric clouds.
 */
export function integrateEquirectSkyLuminance(
  asset: EquirectSkyLuminanceInput | undefined,
): CloudRgb | undefined {
  if (asset === undefined) return undefined;
  const width = Math.floor(asset.width);
  const height = Math.floor(asset.height);
  if (width <= 0 || height <= 0 || asset.data.byteLength === 0) return undefined;
  const bytes = asset.data;
  if (asset.format === 'rgba16float') {
    const view = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 1);
    return accumulateFloatEquirectLuminance(view, true, width, height);
  }
  if (asset.format === 'rgba32float') {
    const view = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >>> 2);
    return accumulateFloatEquirectLuminance(view, false, width, height);
  }
  const srgb = asset.colorSpace === 'srgb' || asset.format.endsWith('-srgb');
  return accumulateUnorm8EquirectLuminance(bytes, width, height, srgb);
}

function validateCloudSkyLuminance(luminance: readonly number[]): CloudRgb {
  if (!luminance.every((value) => Number.isFinite(value) && value >= 0))
    throw new CloudLayerInvalidParameterError(
      'skyLuminance',
      luminance,
      'finite nonnegative selected Skylight luminance',
    );
  return [luminance[0] ?? 0, luminance[1] ?? 0, luminance[2] ?? 0];
}

/** Project the already selected environment, never choose a second atmosphere. */
export function selectCloudLightingEnvironment(
  atmosphereAvailable: boolean,
  sky: SkylightLuminanceInput | undefined,
  solar?: {
    readonly atmosphere: AtmosphereParameters;
    readonly directionToLight: ArrayLike<number>;
  },
): CloudLightingEnvironment {
  if (atmosphereAvailable)
    return {
      atmosphereAvailable: true,
      skyLuminance: [0, 0, 0],
      skySource: 'atmosphere',
      ...(solar === undefined
        ? {}
        : {
            groundSolarTransmittance: groundSolarTransmittance(
              solar.atmosphere,
              solar.directionToLight,
            ),
          }),
    };
  if (!sky) return { atmosphereAvailable: false, skyLuminance: [0, 0, 0], skySource: 'none' };
  if ((sky.equirectHandle ?? 0) > 0) {
    const equirectBase = sky.equirectSkyLuminance ?? extractSkyShDcLuminance(sky.envSkySh);
    if (equirectBase === undefined) {
      return {
        atmosphereAvailable: false,
        skyLuminance: [0, 0, 0],
        skySource: 'unavailable-image',
      };
    }
    const base = validateCloudSkyLuminance(equirectBase);
    const luminance = [0, 1, 2].map((index) => {
      const color = sky.color[index] ?? 1;
      return (
        (base[index] ?? 0) * color * sky.intensity + (sky.ambientIrradiance?.[index] ?? 0) / Math.PI
      );
    });
    return {
      atmosphereAvailable: false,
      skyLuminance: validateCloudSkyLuminance(luminance),
      skySource: 'skylight',
    };
  }
  const hemisphere = sky.groundColor?.some((value: number) => value !== 0) ?? false;
  const luminance = [0, 1, 2].map((index) => {
    const color = sky.color[index] ?? 0;
    const ground = sky.groundColor?.[index] ?? 0;
    return (
      (hemisphere ? (color + ground) * 0.5 : color) * sky.intensity +
      (sky.ambientIrradiance?.[index] ?? 0) / Math.PI
    );
  });
  return {
    atmosphereAvailable: false,
    skyLuminance: validateCloudSkyLuminance(luminance),
    skySource: 'skylight',
  };
}
