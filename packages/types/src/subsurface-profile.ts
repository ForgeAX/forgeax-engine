/** Shared tissue properties in linear RGB and physical millimetres. */
export interface SubsurfaceProfileAsset {
  readonly kind: 'subsurface-profile';
  readonly surfaceAlbedo: readonly [number, number, number];
  readonly meanFreePathMm: readonly [number, number, number];
}

export const DEFAULT_SKIN_PROFILE: SubsurfaceProfileAsset = {
  kind: 'subsurface-profile',
  surfaceAlbedo: [0.8, 0.41, 0.28],
  meanFreePathMm: [2.8, 0.85, 0.45],
};

/** Converts mean free path (mm) to Burley normalized diffusion shape parameter d
 * (Christensen & Burley, 2015), where the searchlight/perpendicular ratio cancels. */
export function subsurfaceProfileShape(
  profile: SubsurfaceProfileAsset,
): [number, number, number] | undefined {
  const { surfaceAlbedo: albedo, meanFreePathMm: mfp } = profile;
  if (!Array.isArray(albedo) || albedo.length !== 3 || !Array.isArray(mfp) || mfp.length !== 3)
    return;
  const shape: [number, number, number] = [0, 0, 0];
  for (const i of [0, 1, 2] as const) {
    const a = albedo[i];
    const length = mfp[i];
    if (!Number.isFinite(a) || a <= 0 || a > 1 || !Number.isFinite(length) || length <= 0) return;
    const d = length / (0.6 * (1.85 - a + 7 * Math.abs(a - 0.8) ** 3));
    if (d < 12 / 510 || d > 12) return;
    shape[i] = d;
  }
  return shape;
}
