import type { KernelStandardAtmosphereAerialInput, KernelStandardLightInput } from './types.js';

export interface GroundSolarOptics {
  readonly planetRadius: number;
  readonly atmosphereHeight: number;
  readonly rayleighScattering: readonly [number, number, number];
  readonly rayleighScaleHeight: number;
  readonly mieScattering: number;
  readonly mieAbsorption: number;
  readonly mieScaleHeight: number;
  readonly absorption: readonly [number, number, number];
  readonly absorptionPeakHeight: number;
  readonly absorptionHalfWidth: number;
  readonly transmittanceMinLightElevationDegrees?: number | undefined;
}

const IDENTITY_TRANSMITTANCE: readonly [number, number, number] = [1, 1, 1];
export const DEFAULT_SUN_SOURCE_ANGLE_DEGREES = 0.5357;

/** Converts angular diameter in degrees (LightSourceAngle) to half-angle in radians. */
export function sunHalfAngleRadians(sourceAngleDegrees: number | undefined): number {
  const degrees =
    sourceAngleDegrees !== undefined && Number.isFinite(sourceAngleDegrees)
      ? Math.max(0, sourceAngleDegrees)
      : DEFAULT_SUN_SOURCE_ANGLE_DEGREES;
  return 0.5 * degrees * (Math.PI / 180);
}

// Ordinary display and capture views share identical optical inputs. Cache the
// last integral by value because extraction can republish immutable parameters.
let last:
  | {
      readonly inputs: readonly number[];
      readonly value: readonly [number, number, number];
    }
  | undefined;

/** SkyAtmosphereCommonData.cpp, GetTransmittanceAtGroundLevel: 500 m above the pole, 15 left-endpoint samples. */
export function groundSolarTransmittance(
  atmosphere: GroundSolarOptics,
  directionToLight: ArrayLike<number>,
  outgoing = false,
): readonly [number, number, number] {
  const x = directionToLight[0] ?? 0;
  const y = directionToLight[1] ?? 0;
  const z = directionToLight[2] ?? 0;
  const length = Math.hypot(x, y, z);
  if (length === 0 || !Number.isFinite(length)) return IDENTITY_TRANSMITTANCE;
  const minElevation = atmosphere.transmittanceMinLightElevationDegrees ?? -90;
  const mu = Math.max((outgoing ? -y : y) / length, Math.sin((minElevation * Math.PI) / 180));
  const inputs = [
    mu,
    atmosphere.planetRadius,
    atmosphere.atmosphereHeight,
    atmosphere.mieScattering,
    atmosphere.mieAbsorption,
    atmosphere.mieScaleHeight,
    atmosphere.rayleighScaleHeight,
    ...atmosphere.rayleighScattering,
    ...atmosphere.absorption,
    atmosphere.absorptionPeakHeight,
    atmosphere.absorptionHalfWidth,
  ];
  if (last?.inputs.every((value, index) => value === inputs[index])) return last.value;
  const value = integrateGroundSolar(atmosphere, mu);
  last = { inputs, value };
  return value;
}

function integrateGroundSolar(
  atmosphere: GroundSolarOptics,
  mu: number,
): readonly [number, number, number] {
  // FAtmosphereSetup::GetTransmittanceAtGroundLevel constructs FVector3f in km.
  // In particular the rounding *before* subtracting the radius affects sunset.
  const f = Math.fround;
  const bottom = f(atmosphere.planetRadius * 0.001);
  const radius = f(bottom + 0.5);
  const top = f(bottom + atmosphere.atmosphereHeight * 0.001);
  const y = f(mu);
  const x = f(Math.sqrt(Math.max(0, 1 - mu * mu)));
  const a = f(f(x * x) + f(y * y));
  const b = f(radius * y);
  const c = f(f(radius * radius) - f(top * top));
  const discriminant = f(f(b * b) - f(a * c));
  if (discriminant < 0) return IDENTITY_TRANSMITTANCE;
  const root = f(Math.sqrt(discriminant));
  const distance = f(f(b + root <= 0 ? -b - root : -b + root) / a);
  if (!(distance > 0)) return IDENTITY_TRANSMITTANCE;
  const step = f(1 / 15);
  const lengthKm = f(distance * step);
  const tau: [number, number, number] = [0, 0, 0];
  const mie = f((atmosphere.mieScattering + atmosphere.mieAbsorption) * 1000);
  const rayScale = f(-1000 / atmosphere.rayleighScaleHeight);
  const mieScale = f(-1000 / atmosphere.mieScaleHeight);
  for (let t = 0; t < 1; t = f(t + step)) {
    const d = f(t * distance);
    const px = f(x * d);
    const py = f(radius + f(y * d));
    const h = f(Math.sqrt(f(f(px * px) + f(py * py)))) - bottom;
    // Below-ground density extinguishes planet-crossing rays. An absent species
    // remains absent even if its exponential overflows below the planet.
    const mieExt = mie === 0 ? 0 : f(mie * f(Math.exp(f(h * mieScale))));
    const rayDensity = f(Math.exp(f(h * rayScale)));
    const ozone = Math.max(
      0,
      1 - Math.abs(h * 1000 - atmosphere.absorptionPeakHeight) / atmosphere.absorptionHalfWidth,
    );
    for (let i = 0; i < 3; i++) {
      const ray = f((atmosphere.rayleighScattering[i] ?? 0) * 1000);
      const absorption = f((atmosphere.absorption[i] ?? 0) * 1000 * ozone);
      const extinction = f(f(mieExt + (ray === 0 ? 0 : f(ray * rayDensity))) + absorption);
      tau[i] = f((tau[i] ?? 0) + f(extinction * lengthKm));
    }
  }
  return [f(Math.exp(-tau[0])), f(Math.exp(-tau[1])), f(Math.exp(-tau[2]))];
}

/** RendererScene.cpp, FScene::AddAtmosphereLight. Linear sRGB working space. */
export function atmosphereLightLuminance(
  rgb: readonly [number, number, number],
  intensity: number,
): number {
  return intensity * (rgb[0] * 0.2126 + rgb[1] * 0.7152 + rgb[2] * 0.0722);
}

/** Kernel callers without atmosphere slots retain ordinary shadow-caster selection. */
export function resolveAtmosphereSunLightIndex(
  lights: readonly KernelStandardLightInput[] | undefined,
  explicitIndex?: number | undefined,
  slot: 0 | 1 = 0,
): number {
  if (lights === undefined || lights.length === 0) return -1;
  if (
    explicitIndex !== undefined &&
    Number.isInteger(explicitIndex) &&
    explicitIndex >= 0 &&
    explicitIndex < lights.length &&
    lights[explicitIndex]?.kind === 'directional'
  ) {
    return explicitIndex;
  }
  let best = -1;
  let brightness = -1;
  let ordinary = -1;
  for (let i = 0; i < lights.length; i++) {
    const light = lights[i];
    if (light?.kind !== 'directional') continue;
    if (light.atmosphereSunLightIndex === undefined) {
      if (slot === 0 && (ordinary < 0 || (light.castShadow && !lights[ordinary]?.castShadow)))
        ordinary = i;
    } else if (light.atmosphereSunLightIndex === slot) {
      const value = atmosphereLightLuminance(light.color, light.intensity);
      if (value > brightness) {
        best = i;
        brightness = value;
      }
    }
  }
  return best >= 0 ? best : ordinary;
}

export interface ResolvedFrameSolarTransmittance {
  readonly sunLightIndex: number;
  readonly transmittance: readonly [number, number, number];
}

/**
 * Resolves the single-authority ground-level solar transmittance RGB and atmosphere sun
 * light index for Surface Cache Card Direct and DynamicGi HWRT Hit Lighting.
 */
export function resolveFrameGroundSolarTransmittance(
  aerial: KernelStandardAtmosphereAerialInput | undefined,
  lights: readonly KernelStandardLightInput[] | undefined,
): ResolvedFrameSolarTransmittance {
  if (aerial === undefined || !(aerial.planetRadius > 0) || !(aerial.atmosphereHeight > 0)) {
    return { sunLightIndex: -1, transmittance: IDENTITY_TRANSMITTANCE };
  }
  const sunLightIndex = resolveAtmosphereSunLightIndex(lights, aerial.sunLightIndex);
  if (sunLightIndex < 0) {
    return { sunLightIndex: -1, transmittance: IDENTITY_TRANSMITTANCE };
  }
  if (aerial.groundSolarTransmittance !== undefined) {
    return { sunLightIndex, transmittance: aerial.groundSolarTransmittance };
  }
  const sunLight = lights?.[sunLightIndex];
  const dir = sunLight?.direction;
  if (dir !== undefined) {
    return {
      sunLightIndex,
      transmittance: groundSolarTransmittance(aerial, dir, true),
    };
  }
  return {
    sunLightIndex,
    transmittance: groundSolarTransmittance(aerial, aerial.sunDirection, false),
  };
}
