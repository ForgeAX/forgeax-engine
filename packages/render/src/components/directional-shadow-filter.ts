// @forgeax/engine-render - closed Directional shadow filter vocabulary.

/** Stable serialized labels for Directional shadow filtering. */
export const DirectionalShadowFilterValue = Object.freeze({
  pcf1: 1,
  pcf3: 2,
  pcf5: 3,
  pcssMedium: 4,
  pcssHigh: 5,
  pcfVogel: 6,
  pcfSoft: 7,
} as const);

export type DirectionalShadowFilterLabel = keyof typeof DirectionalShadowFilterValue;

/**
 * Extract-side semantic projection of the serialized Directional filter.
 * `shadowAngularRadius` is radians and `maxPenumbraTexels` is a finite integer.
 */
export type DirectionalShadowQuality =
  | { readonly kind: 'pcf'; readonly kernel: 1 | 3 | 5 }
  | { readonly kind: 'pcf-vogel' }
  | { readonly kind: 'pcf-soft' }
  | {
      readonly kind: 'pcss';
      readonly preset: 'medium' | 'high';
      readonly angularRadiusRadians: number;
      readonly maxPenumbraTexels: number;
    };

const STATIC_SHADOW_QUALITY: Readonly<Record<number, DirectionalShadowQuality>> = {
  [DirectionalShadowFilterValue.pcf1]: { kind: 'pcf', kernel: 1 },
  [DirectionalShadowFilterValue.pcf3]: { kind: 'pcf', kernel: 3 },
  [DirectionalShadowFilterValue.pcf5]: { kind: 'pcf', kernel: 5 },
  [DirectionalShadowFilterValue.pcfVogel]: { kind: 'pcf-vogel' },
  [DirectionalShadowFilterValue.pcfSoft]: { kind: 'pcf-soft' },
};

/** Resolve the closed serialized label to the receiver-facing semantic union. */
export function directionalShadowQualityFromF32(
  value: number,
  angularRadiusRadians: number,
  maxPenumbraTexels: number,
): DirectionalShadowQuality | undefined {
  if (
    value === DirectionalShadowFilterValue.pcssMedium ||
    value === DirectionalShadowFilterValue.pcssHigh
  )
    return {
      kind: 'pcss',
      preset: value === DirectionalShadowFilterValue.pcssMedium ? 'medium' : 'high',
      angularRadiusRadians,
      maxPenumbraTexels,
    };
  return STATIC_SHADOW_QUALITY[value];
}

/** Rasterization and bilinear comparison footprint beyond the filter taps. */
export const SHADOW_RASTER_GUARD_TEXELS = 2;

/**
 * Largest texel radius a receiver lookup can sample around its projected
 * position: the PCF half-kernel, or the PCSS blocker search and penumbra bound.
 */
export function directionalShadowFilterRadiusTexels(quality: DirectionalShadowQuality): number {
  switch (quality.kind) {
    case 'pcf-vogel':
      return 1;
    case 'pcf-soft':
      return 2;
    case 'pcf':
      return (quality.kernel - 1) / 2;
    case 'pcss':
      return Math.max(quality.preset === 'medium' ? 2 : 3, quality.maxPenumbraTexels);
  }
}
