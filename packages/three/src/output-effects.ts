import {
  type LensEffectsData,
  type LensEffectsSnapshot,
  resolveLensEffects,
  validateCameraColorGrading,
} from '@forgeax/engine-render';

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

export function resolveThreeOutputEffects(options: ThreeOutputEffectsOptions): ThreeOutputEffects {
  const { lens, ...effects } = options;
  validateCameraColorGrading(effects.temperature ?? 6504, effects.tint ?? 0, 1);
  return {
    ...effects,
    lens:
      lens === undefined
        ? undefined
        : resolveLensEffects({
            vignetteIntensity: lens.vignetteIntensity ?? 0,
            vignetteRadius: lens.vignetteRadius ?? 0.5,
            vignetteSoftness: lens.vignetteSoftness ?? 0.5,
            vignetteColor: new Float32Array(lens.vignetteColor ?? [0, 0, 0]),
            chromaticAberration: 0,
            chromaticAberrationStartOffset: 0,
            grainIntensity: lens.grainIntensity ?? 0,
            grainSize: lens.grainSize ?? 1,
          }).unwrap(),
  };
}
