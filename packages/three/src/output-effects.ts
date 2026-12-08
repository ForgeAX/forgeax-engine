import type { LensEffectsData, LensEffectsSnapshot } from '@forgeax/engine-render';
import { invalid } from './errors';

const CAMERA_TEMPERATURE_MIN = 1000;
const CAMERA_TEMPERATURE_MAX = 40000;
const CAMERA_TINT_MIN = -1;
const CAMERA_TINT_MAX = 1;

export interface ThreeOutputEffectsOptions {
  readonly fxaa?: boolean;
  readonly temperature?: number;
  readonly tint?: number;
  readonly lens?: Partial<
    Omit<
      LensEffectsData,
      'chromaticAberration' | 'chromaticAberrationStartOffset' | 'vignetteColor'
    >
  > & { readonly vignetteColor?: readonly [number, number, number] };
}

export interface ThreeOutputEffects extends Omit<ThreeOutputEffectsOptions, 'lens'> {
  readonly lens: LensEffectsSnapshot | undefined;
}

function validateColorGrading(temperature: number, tint: number): void {
  if (
    !Number.isFinite(temperature) ||
    temperature < CAMERA_TEMPERATURE_MIN ||
    temperature > CAMERA_TEMPERATURE_MAX
  ) {
    invalid(
      `Camera temperature must be finite in [${CAMERA_TEMPERATURE_MIN}, ${CAMERA_TEMPERATURE_MAX}]`,
    ).unwrap();
  }
  if (!Number.isFinite(tint) || tint < CAMERA_TINT_MIN || tint > CAMERA_TINT_MAX) {
    invalid(`Camera tint must be finite in [${CAMERA_TINT_MIN}, ${CAMERA_TINT_MAX}]`).unwrap();
  }
}

function resolveThreeLensEffects(
  lens: ThreeOutputEffectsOptions['lens'],
): LensEffectsSnapshot | undefined {
  if (lens === undefined) return undefined;
  const resolved: LensEffectsSnapshot = {
    vignetteIntensity: lens.vignetteIntensity ?? 0,
    vignetteRadius: lens.vignetteRadius ?? 0.5,
    vignetteSoftness: lens.vignetteSoftness ?? 0.5,
    vignetteColor: Array.from(lens.vignetteColor ?? [0, 0, 0]),
    chromaticAberration: 0,
    chromaticAberrationStartOffset: 0,
    grainIntensity: lens.grainIntensity ?? 0,
    grainSize: lens.grainSize ?? 1,
  };
  for (const [field, minimum, maximum] of [
    ['vignetteIntensity', 0, 1],
    ['vignetteRadius', 0, 1],
    ['vignetteSoftness', 0.001, 1],
    ['grainIntensity', 0, 1],
    ['grainSize', 1, 8],
  ] as const) {
    const value = resolved[field];
    if (!Number.isFinite(value) || value < minimum || value > maximum) {
      invalid(`LensEffects.${field} must be finite in [${minimum}, ${maximum}]`).unwrap();
    }
  }
  for (const channel of resolved.vignetteColor) {
    if (!Number.isFinite(channel) || channel < 0 || channel > 1) {
      invalid('LensEffects.vignetteColor channels must be finite in [0, 1]').unwrap();
    }
  }
  if (resolved.vignetteIntensity === 0 && resolved.grainIntensity === 0) return undefined;
  return resolved;
}

export function resolveThreeOutputEffects(options: ThreeOutputEffectsOptions): ThreeOutputEffects {
  const { lens, ...effects } = options;
  validateColorGrading(effects.temperature ?? 6504, effects.tint ?? 0);
  return {
    ...effects,
    lens: resolveThreeLensEffects(lens),
  };
}
