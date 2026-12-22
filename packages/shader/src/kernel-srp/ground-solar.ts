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

// Ordinary display and capture views share identical optical inputs. Cache the
// last integral by value because extraction can republish immutable parameters.
let last:
  | {
      readonly inputs: readonly number[];
      readonly value: readonly [number, number, number];
    }
  | undefined;

/** UE 5.9 ground illuminance reference: 500 m above the pole, 15 left-endpoint samples. */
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
  const radius = atmosphere.planetRadius + 500;
  const top = atmosphere.planetRadius + atmosphere.atmosphereHeight;
  const b = radius * mu;
  const discriminant = b * b + (top - radius) * (top + radius);
  if (discriminant < 0) return IDENTITY_TRANSMITTANCE;
  const root = Math.sqrt(discriminant);
  const near = -b - root;
  const far = -b + root;
  if (far < 0) return IDENTITY_TRANSMITTANCE;
  const distance = Math.max(0, near >= 0 ? near : far);
  const step = distance / 15;
  const tau = [0, 0, 0];
  for (let index = 0; index < 15; index++) {
    const along = index * step;
    const height =
      Math.hypot(along * Math.sqrt(Math.max(0, 1 - mu * mu)), radius + along * mu) -
      atmosphere.planetRadius;
    // Below-ground density is intentional: UE integrates toward the atmosphere top,
    // and the dense planet-crossing segment extinguishes negative-elevation light.
    const mieCoefficient = atmosphere.mieScattering + atmosphere.mieAbsorption;
    const mie =
      mieCoefficient === 0
        ? 0
        : Math.exp(Math.log(mieCoefficient) - height / atmosphere.mieScaleHeight);
    const absorption = Math.max(
      0,
      1 - Math.abs(height - atmosphere.absorptionPeakHeight) / atmosphere.absorptionHalfWidth,
    );
    for (let channel = 0; channel < 3; channel++) {
      const rayleighCoefficient = atmosphere.rayleighScattering[channel] ?? 0;
      const rayleigh =
        rayleighCoefficient === 0
          ? 0
          : Math.exp(Math.log(rayleighCoefficient) - height / atmosphere.rayleighScaleHeight);
      tau[channel] =
        (tau[channel] ?? 0) +
        step * (rayleigh + mie + absorption * (atmosphere.absorption[channel] ?? 0));
    }
  }
  return [Math.exp(-(tau[0] ?? 0)), Math.exp(-(tau[1] ?? 0)), Math.exp(-(tau[2] ?? 0))];
}

/**
 * Resolves the atmosphere-selected sun light index in `lights` using the same rule as
 * ECS `Atmosphere` (`castShadow` directional light first, else first directional light).
 */
export function resolveAtmosphereSunLightIndex(
  lights: readonly KernelStandardLightInput[] | undefined,
  explicitIndex?: number | undefined,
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
  let firstDirectional = -1;
  for (let i = 0; i < lights.length; i++) {
    const l = lights[i];
    if (l?.kind !== 'directional') continue;
    if (l.castShadow === true) return i;
    if (firstDirectional < 0) firstDirectional = i;
  }
  return firstDirectional;
}

export interface ResolvedFrameSolarTransmittance {
  readonly sunLightIndex: number;
  readonly transmittance: readonly [number, number, number];
}

/**
 * Resolves the single-authority ground-level solar transmittance RGB and atmosphere sun
 * light index for Surface Cache Card Direct and Lumen HWRT Hit Lighting.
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
