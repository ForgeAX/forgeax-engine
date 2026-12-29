/**
 * Mirrors atmosphere_observer for a perspective View. Orthographic origins vary per ray.
 * Use the packed camera and pre-view translation (kilometres in the medium). Keep
 * the GPU test near the boundary, including cancellation for large translated worlds.
 */
export function canUseSkyViewLut(view: Float32Array, medium: number): boolean {
  // The table-only program uses the standard sky parameterization and no mirror mask.
  if (view[351] !== 0 || ((view[medium + 27] ?? 0) & 4) !== 0) return false;
  if (view[230] !== 0 || !((view[medium + 24] ?? Number.NaN) <= 0)) return false;
  const ground = view[medium + 3] ?? Number.NaN;
  const top = ground + (view[medium + 20] ?? Number.NaN);
  const x = (view[24] ?? Number.NaN) * 0.001;
  const y = (view[25] ?? Number.NaN) * 0.001;
  const z = (view[26] ?? Number.NaN) * 0.001;
  const dx = x - (view[medium] ?? Number.NaN);
  const dy = y - (view[medium + 1] ?? Number.NaN) + ground;
  const dz = z - (view[medium + 2] ?? Number.NaN);
  // Bound f32 conversions, position math, normalization and the length comparison.
  const margin = 32 * 2 ** -23 * Math.max(top, Math.abs(x), Math.abs(y), Math.abs(z));
  const limit = top - margin;
  return ground > 0 && ground + 0.001 < limit && dx * dx + dy * dy + dz * dz < limit * limit;
}
