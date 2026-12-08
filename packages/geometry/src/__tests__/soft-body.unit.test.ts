import { expect, it } from 'vitest';
import { bakeSoftBody, createMeshBuilder } from '../index';

const rest = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1],
  tet = [0, 1, 2, 3];
const mesh = createMeshBuilder({
  attributes: {
    position: Float32Array.of(0.25, 0.25, 0.25, 1, 0, 0, 0, 1, 0),
    normal: Float32Array.of(0, 0, 1, 0, 0, 1, 0, 0, 1),
    uv: Float32Array.of(0, 0, 1, 0, 0, 1),
    tangent: Float32Array.of(1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1),
  },
  indices: Uint16Array.of(0, 1, 2),
})
  .build()
  .unwrap();
it('embeds positions and tangent differentials in the rest tetrahedron', () => {
  const a = bakeSoftBody('display', mesh, rest, tet).unwrap();
  expect(a.bindings.slice(0, 10)).toEqual([0, 0.25, 0.25, 0.25, 1, 0, 0, 0, 1, 0]);
  // The first vertex follows translation plus anisotropic linear stretch.
  const w = a.bindings.slice(1, 4);
  expect([1 + Number(w[0]) * 2, 2 + Number(w[1]) * 3, 3 + Number(w[2]) * 4]).toEqual([
    1.5, 2.75, 4,
  ]);
});
it('rejects outside vertices, inverted and degenerate tetrahedra', () => {
  for (const cells of [
    [0, 0, 2, 3],
    [0, 2, 1, 3],
    [0, 1, 2, 4],
  ])
    expect(bakeSoftBody('display', mesh, rest, cells).ok).toBe(false);
  expect(
    bakeSoftBody(
      'display',
      mesh,
      rest.map((v) => v + 0.5),
      tet,
    ).ok,
  ).toBe(false);
});
