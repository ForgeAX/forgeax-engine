import type { P2 } from './vec';

/** `value` is an array of at least `min` finite [x, y] pairs. */
export function isPointList(value: unknown, min: number): value is readonly P2[] {
  return (
    Array.isArray(value) &&
    value.length >= min &&
    value.every(
      (p) => Array.isArray(p) && p.length === 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]),
    )
  );
}
