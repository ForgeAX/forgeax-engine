// @forgeax/engine-assets-runtime -- register-time payload validation coverage
// (fix issue #709). Covers validateMeshPayload branch tree.

import type { Asset, MeshAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { validateMeshPayload } from '../payload-validate';

function mesh(
  vertexCount = 0,
  submesh: Partial<MeshAsset['submeshes'][number]> = {},
  over: Partial<MeshAsset> = {},
): MeshAsset {
  return {
    kind: 'mesh',
    vertices: new Float32Array(vertexCount * 12),
    attributes: {},
    submeshes: [
      {
        indexOffset: 0,
        indexCount: 0,
        vertexCount,
        topology: 'triangle-list',
        materialSlot: 0,
        ...submesh,
      },
    ],
    materialSlots: [{ slotName: 'Default' }],
    ...over,
  } as MeshAsset;
}

describe('validateMeshPayload', () => {
  it.each([
    ['a non-mesh asset', { kind: 'material' } as Asset],
    ['an empty mesh', mesh()],
    ['a vertex-only mesh', mesh(2)],
    ['a line strip', mesh(1, { topology: 'line-strip' })],
    ['a triangle strip', mesh(1, { topology: 'triangle-strip' })],
    ['an indexed mesh', mesh(3, { indexCount: 3 }, { indices: Uint16Array.of(0, 1, 2) })],
    [
      'sparse Landscape LOD indices into shared vertices',
      mesh(4, { indexCount: 3 }, { indices: Uint16Array.of(0, 1, 2) }),
    ],
    [
      'optional vertex colors',
      mesh(
        3,
        { indexCount: 3 },
        {
          vertices: new Float32Array(3 * 16),
          indices: Uint16Array.of(0, 1, 2),
          attributes: {
            position: new Float32Array(9),
            normal: new Float32Array(9),
            uv: new Float32Array(6),
            tangent: new Float32Array(12),
            color: new Float32Array(12),
          },
        },
      ),
    ],
  ] as const)('accepts %s', (_name, asset) => {
    expect(validateMeshPayload(asset)).toBeNull();
  });

  it.each([
    ['no submeshes', mesh(0, {}, { submeshes: [] }), { code: 'mesh-asset-submeshes-empty' }],
    [
      'non-triangle topology on empty geometry',
      mesh(0, { topology: 'line-list' }),
      {
        code: 'asset-invalid-value',
        detail: { reason: 'empty-geometry-non-default-topology' },
      },
    ],
    [
      'an index range beyond its buffer',
      mesh(3, { indexCount: 6 }, { indices: Uint16Array.of(0, 1, 2) }),
      {
        code: 'mesh-submesh-index-range-out-of-bounds',
      },
    ],
    [
      'a vertex buffer with an invalid stride',
      mesh(1, {}, { vertices: new Float32Array(13) }),
      {
        code: 'mesh-vertex-stride-mismatch',
      },
    ],
    [
      'an out-of-range index',
      mesh(2, { indexCount: 3 }, { indices: Uint16Array.of(0, 1, 5) }),
      {
        code: 'mesh-vertex-stride-mismatch',
        detail: { vertexCount: 6 },
      },
    ],
    [
      'an out-of-range Landscape LOD index',
      mesh(4, { indexCount: 3 }, { indices: Uint16Array.of(0, 1, 4) }),
      {
        code: 'mesh-vertex-stride-mismatch',
      },
    ],
  ] as const)('rejects %s', (_name, asset, error) => {
    expect(validateMeshPayload(asset)).toMatchObject(error);
  });
});
