import { groundSolarTransmittance as kernelGroundSolarTransmittance } from '@forgeax/engine-shader/kernel-srp';

export interface AtmosphereOptics {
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

/** UE's ground illuminance reference: 500 m above the pole, 15 left-endpoint samples. */
export function groundSolarTransmittance(
  atmosphere: AtmosphereOptics,
  directionToLight: ArrayLike<number>,
  outgoing = false,
): readonly [number, number, number] {
  return kernelGroundSolarTransmittance(atmosphere, directionToLight, outgoing);
}
