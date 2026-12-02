import { defineComponent, type SchemaOf, type ShapeOf } from '@forgeax/engine-ecs';
import { err, ok, type Result } from '@forgeax/engine-types';
import { LightShaftsInvalidParameterError } from '../errors/render';

/**
 * Screen-space sun light shafts (god rays) for the camera that carries it.
 * Unoccluded sky and far pixels near the projected sun of the view's
 * directional light form a mask that is blurred radially toward the sun and
 * added to linear HDR scene color before temporal resolve, Bloom and
 * exposure. The model follows Unreal Engine's directional-light light shaft
 * bloom and GPU Gems 3 "Volumetric Light Scattering as a Post-Process".
 */
export const LightShafts = defineComponent('LightShafts', {
  /** Scale of the added shaft radiance; 0 declares no work. */
  intensity: { type: 'f32', default: 2 },
  /** Linear HDR scene luminance where an unoccluded pixel starts to emit; subtractive. */
  threshold: { type: 'f32', default: 0.1 },
  /**
   * Cap of one mask pixel's luminance above the threshold. Near the sky level it
   * keeps the physical sun disc from outshining the occluded sky around it.
   */
  maxBrightness: { type: 'f32', default: 1 },
  /**
   * Screen-height distance from the projected sun where the added radiance
   * reaches zero, falling off as (1 - distance / falloffRadius)^2. Without it
   * every pixel would receive the radial mean of the bright sky around the sun
   * and an open sky would wash the whole frame; pixels past the radius are
   * unchanged and skip the radial taps.
   */
  falloffRadius: { type: 'f32', default: 0.6 },
  /** View distance in meters from which geometry counts as unoccluded, like sky. */
  occlusionDepthRange: { type: 'f32', default: 1000 },
  /**
   * Taps per radial pass. Two cascaded passes cover the full pixel-to-sun
   * segment with samples^2 taps; per-pixel jitter lets TAA or TSR integrate the rest.
   */
  samples: { type: 'u32', default: 16 },
  /** Linear RGB multiplier of the shaft radiance. */
  tint: { type: 'array<f32, 3>', default: new Float32Array([1, 1, 1]) },
});
export type LightShaftsData = ShapeOf<SchemaOf<typeof LightShafts>>;

export interface LightShaftsSnapshot {
  readonly intensity: number;
  readonly threshold: number;
  readonly maxBrightness: number;
  readonly falloffRadius: number;
  readonly occlusionDepthRange: number;
  readonly samples: number;
  readonly tint: readonly [number, number, number];
}

/** Closed parameter bounds; validation and documentation read this one table. */
export const LIGHT_SHAFTS_BOUNDS = {
  intensity: [0, 64],
  threshold: [0, 65504],
  maxBrightness: [0, 65504],
  falloffRadius: [0.05, 4],
  occlusionDepthRange: [1, 1e7],
  samples: [4, 64],
  tint: [0, 64],
} as const satisfies Record<keyof LightShaftsData, readonly [number, number]>;

const SCALAR_FIELDS = [
  'intensity',
  'threshold',
  'maxBrightness',
  'falloffRadius',
  'occlusionDepthRange',
  'samples',
] as const;

function outOfRange(value: number, [minimum, maximum]: readonly [number, number]): boolean {
  return !Number.isFinite(value) || value < minimum || value > maximum;
}

/** Validate before graph admission; zero intensity or a black tint has no work. */
export function resolveLightShafts(
  input: LightShaftsData | undefined,
): Result<LightShaftsSnapshot | undefined, LightShaftsInvalidParameterError> {
  if (input === undefined) return ok(undefined);
  for (const field of SCALAR_FIELDS) {
    const bounds = LIGHT_SHAFTS_BOUNDS[field];
    const value = input[field];
    if (outOfRange(value, bounds) || (field === 'samples' && !Number.isInteger(value)))
      return err(new LightShaftsInvalidParameterError(field, value, bounds[0], bounds[1]));
  }
  const bounds = LIGHT_SHAFTS_BOUNDS.tint;
  for (const value of input.tint)
    if (outOfRange(value, bounds))
      return err(new LightShaftsInvalidParameterError('tint', value, bounds[0], bounds[1]));
  const tint: [number, number, number] = [
    input.tint[0] ?? 0,
    input.tint[1] ?? 0,
    input.tint[2] ?? 0,
  ];
  if (input.intensity === 0 || input.maxBrightness === 0 || tint.every((value) => value === 0))
    return ok(undefined);
  return ok({
    intensity: input.intensity,
    threshold: input.threshold,
    maxBrightness: input.maxBrightness,
    falloffRadius: input.falloffRadius,
    occlusionDepthRange: input.occlusionDepthRange,
    samples: input.samples,
    tint,
  });
}
