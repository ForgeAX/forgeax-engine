// Procedural shapes shared by the jelly block and the deformables showcase Packs.
import { createMeshBuilder } from '@forgeax/engine/geometry';

export function roundedBlock(segments: number) {
  const p: number[] = [],
    n: number[] = [],
    t: number[] = [],
    uv: number[] = [],
    indices: number[] = [];
  // Each cyclic face basis points outward. A rounded cuboid retains flat panels and curved edges.
  for (let axis = 0; axis < 3; axis++)
    for (const side of [-1, 1]) {
      const u = (axis + 1) % 3,
        v = (axis + 2) % 3,
        base = p.length / 3;
      for (let y = 0; y <= segments; y++)
        for (let x = 0; x <= segments; x++) {
          const box = [0, 0, 0];
          box[axis] = side;
          box[u] = side * ((2 * x) / segments - 1);
          box[v] = (2 * y) / segments - 1;
          const core = box.map((q) => Math.max(-0.68, Math.min(0.68, q))),
            d = box.map((q, i) => q - core[i]!);
          const len = Math.hypot(...d);
          const normal = d.map((q) => q / len);
          const tangent = normal.map((q, i) => (i === u ? side : 0) - q * normal[u]! * side);
          p.push(...core.map((q, i) => q + 0.32 * normal[i]! + (i === 1 ? 1 : 0)));
          n.push(...normal);
          t.push(...tangent.map((q) => q / Math.hypot(...tangent)), 1);
          uv.push(x / segments, y / segments);
          if (x < segments && y < segments) {
            const a = base + y * (segments + 1) + x,
              b = a + segments + 1;
            indices.push(a, a + 1, b + 1, a, b + 1, b);
          }
        }
    }
  return createMeshBuilder({
    attributes: {
      position: Float32Array.from(p),
      normal: Float32Array.from(n),
      tangent: Float32Array.from(t),
      uv: Float32Array.from(uv),
    },
    indices: Uint16Array.from(indices),
  })
    .build()
    .unwrap();
}
export function volumeCage() {
  const rest: number[] = [],
    tetrahedra: number[] = [];
  for (let z = 0; z < 3; z++)
    for (let y = 0; y < 3; y++) for (let x = 0; x < 3; x++) rest.push(x - 1, y, z - 1);
  for (let z = 0; z < 2; z++)
    for (let y = 0; y < 2; y++)
      for (let x = 0; x < 2; x++) {
        const a = x + 3 * y + 9 * z;
        for (const [i, j, positive] of [
          [1, 3, 1],
          [3, 9, 1],
          [9, 1, 1],
          [3, 1, 0],
          [9, 3, 0],
          [1, 9, 0],
        ] as const) {
          const b = a + i,
            c = b + j;
          tetrahedra.push(a, positive ? b : c, positive ? c : b, a + 13);
        }
      }
  return { rest, tetrahedra };
}
