export type Vec = readonly [number, number, number];
export function point(data: ArrayLike<number>, offset: number): Vec {
  return [Number(data[offset]), Number(data[offset + 1]), Number(data[offset + 2])];
}
export const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
export const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const vecLength = (a: Vec) => Math.hypot(...a);
export const normalizeVec = (a: Vec): Vec => {
  const size = Math.hypot(...a);
  return size === 0 ? [0, 0, 0] : [a[0] / size, a[1] / size, a[2] / size];
};
export function includeTriangleBounds(
  min: [number, number, number],
  max: [number, number, number],
  triangle: readonly [Vec, Vec, Vec],
): void {
  for (const p of triangle)
    for (const axis of [0, 1, 2] as const) {
      min[axis] = Math.min(min[axis], p[axis]);
      max[axis] = Math.max(max[axis], p[axis]);
    }
}
export function checkedItem<T>(values: ArrayLike<T>, index: number, message: string): T {
  const value = values[index];
  if (value === undefined) throw new RangeError(message);
  return value;
}
export function hasDistinctF32Centers(
  origin: Vec,
  dimensions: Vec,
  spacing: number,
  lo?: Vec,
  hi?: Vec,
): string | undefined {
  for (const axis of [0, 1, 2] as const) {
    let previous = -Infinity;
    for (let i = 0; i < dimensions[axis]; i++) {
      const p = Math.fround(origin[axis] + Math.fround(i * spacing));
      if (!Number.isFinite(p) || p <= previous)
        return 'visibility samples must have distinct finite f32 centers';
      previous = p;
    }
    if (
      lo !== undefined &&
      hi !== undefined &&
      (lo[axis] - origin[axis] < spacing * 0.99 || previous - hi[axis] < spacing * 0.99)
    )
      return 'visibility gradient border was lost to coordinate precision';
  }
  return undefined;
}
