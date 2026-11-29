// @forgeax/engine-debug-draw -- sphere shape geometry (M3 / w21)
//
// Pure geometry decomposition: 3 orthogonal great-circle rings
// (XY, XZ, YZ planes). Each ring has `segments` segments producing
// 2 vertices each. Default segments=16 gives 96 vertices (3 * 2 * 16).
// No staging / GPU concerns; consumed by DebugDraw class.

import type { Vec3 } from '@forgeax/engine-math';

/**
 * Generate vertices for a wireframe sphere.
 * Returns 3 * 2 * segments vertices (pairs forming line segments).
 */
export function sphereVertices(
  center: Vec3,
  radius: number,
  segments: number,
): [number, number, number][] {
  if (!Number.isFinite(segments) || segments <= 0) return [];
  const cx = center[0] as number;
  const cy = center[1] as number;
  const cz = center[2] as number;
  const step = (2 * Math.PI) / segments;
  const vertices: [number, number, number][] = [];
  for (let plane = 0; plane < 3; plane++) {
    const first: [number, number, number] =
      plane === 2 ? [cx, cy + radius, cz] : [cx + radius, cy, cz];
    let previous = first;
    for (let i = 1; i < segments; i++) {
      const a = radius * Math.cos(i * step);
      const b = radius * Math.sin(i * step);
      const next: [number, number, number] =
        plane === 0
          ? [cx + a, cy + b, cz]
          : plane === 1
            ? [cx + a, cy, cz + b]
            : [cx, cy + a, cz + b];
      vertices.push(previous, next);
      previous = next;
    }
    vertices.push(previous, first);
  }
  return vertices;
}
