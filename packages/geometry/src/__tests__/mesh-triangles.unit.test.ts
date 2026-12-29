import { describe, expect, it } from 'vitest';
import {
  createBoxGeometry,
  createMeshBuilder,
  interleavedMesh,
  packMeshTangentFrame32,
  readMeshTriangles,
  transformGeometry,
} from '../index';
import {
  deriveVertexLayoutProjection,
  prepareStaticMeshVertexStreams,
} from '../vertex-attribute-layout';

const attributes = { position: Float32Array.of(0, 0, 0, 3, 0, 0, 0, 2, 0) };

describe('readMeshTriangles', () => {
  it('addresses section indices globally and ranges locally, including an empty section', () => {
    const mesh = createMeshBuilder({
      sections: [
        { materialSlot: 0, attributes, indices: [0, 1, 2] },
        { materialSlot: 0 },
        { materialSlot: 0, attributes, indices: [0, 0, 2, 0, 2, 1] },
      ],
    })
      .build()
      .unwrap();
    expect(readMeshTriangles(mesh, 1).unwrap()).toEqual([]);
    const rows = readMeshTriangles(
      { ...mesh, indices: Uint32Array.from(mesh.indices ?? []) },
      2,
      1,
    ).unwrap();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      triangleIndex: 1,
      indices: [3, 5, 4],
      centroid: [1, 2 / 3, 0],
      area: 3,
      normal: [0, 0, -1],
      tangentW: [1, 1, 1],
    });
    expect(readMeshTriangles(mesh, 2, 0, 1).unwrap()).toMatchObject([{ area: 0, normal: null }]);
    expect(readMeshTriangles(mesh, 2, 2, 0).unwrap()).toEqual([]);
  });
  it('addresses non-indexed vertices and rejects ranges and other topologies', () => {
    const mesh = createMeshBuilder({ attributes }).build().unwrap();
    expect(mesh.indices).toBeUndefined();
    const positionsOnly = { ...mesh, attributes, vertices: attributes.position };
    expect(readMeshTriangles(positionsOnly).unwrap()[0]?.tangentW).toBeNull();
    expect(readMeshTriangles(mesh).unwrap()).toMatchObject([
      { indices: [0, 1, 2], area: 3, normal: [0, 0, 1] },
    ]);
    expect(readMeshTriangles(mesh, 1).ok).toBe(false);
    for (const first of [-1, 0.1, NaN, 2]) expect(readMeshTriangles(mesh, 0, first).ok).toBe(false);
    for (const count of [-1, 2, Infinity])
      expect(readMeshTriangles(mesh, 0, 0, count).ok).toBe(false);
    expect(
      readMeshTriangles({
        ...mesh,
        submeshes: mesh.submeshes.map((sub) => ({ ...sub, topology: 'line-list' })),
      }).ok,
    ).toBe(false);
    const invalid = createMeshBuilder({ attributes, indices: [0, 1, 2] })
      .build()
      .unwrap();
    invalid.indices?.fill(999);
    expect(readMeshTriangles(invalid).ok).toBe(false);
  });
  it('reads the same triangle data from authored, interleaved and packed tangent frames', () => {
    const box = createBoxGeometry(2, 3, 4).unwrap();
    const expected = readMeshTriangles(box, 0, 2, 5).unwrap();
    expect(expected[0]?.tangentW).toHaveLength(3);
    const split = prepareStaticMeshVertexStreams(
      box.vertices,
      deriveVertexLayoutProjection(box.attributes),
    );
    if (!split) throw new Error('missing static stream layout');
    const streams = {
      ...interleavedMesh(box),
      vertices: new Float32Array(split.pack().buffer),
      attributeStorage: 'static-streams' as const,
    };
    for (const mesh of [streams, interleavedMesh(box), packMeshTangentFrame32(box).unwrap()]) {
      expect(readMeshTriangles(mesh, 0, 2, 5).unwrap()).toEqual(expected);
    }
  });
  it('reports winding after both parameterization and geometry transforms', () => {
    const grid = (x: number, flipWinding = false) => {
      const pos: number[] = [];
      for (let iv = 0; iv <= 2; iv++)
        for (let iu = 0; iu <= 2; iu++) pos.push(x * (iu / 2), 0, iv / 2);
      const idx: number[] = [];
      for (let iv = 0; iv < 2; iv++)
        for (let iu = 0; iu < 2; iu++) {
          const a = iv * 3 + iu;
          const b = a + 3;
          idx.push(
            ...(flipWinding ? [a, a + 1, b, a + 1, b + 1, b] : [a, b, a + 1, b, b + 1, a + 1]),
          );
        }
      return createMeshBuilder({
        attributes: { position: new Float32Array(pos) },
        indices: new Uint32Array(idx),
      })
        .build()
        .unwrap();
    };
    const mesh = grid(1);
    const reflected = transformGeometry(mesh, { scale: [-1, 1, 1] }).unwrap();
    const first = (input: typeof mesh) => readMeshTriangles(input, 0, 0, 1).unwrap()[0];
    expect(first(mesh)?.normal?.[1]).toBe(1);
    expect(first(grid(-1))?.normal?.[1]).toBe(-1);
    expect(first(grid(-1, true))?.normal?.[1]).toBe(1);
    expect(first(reflected)?.normal?.[1]).toBe(1);
    expect(first(reflected)?.tangentW).toEqual(first(mesh)?.tangentW?.map((w) => -w));
  });
});
