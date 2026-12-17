import {
  decodeMeshDistanceField,
  decodeMeshDistanceFieldAttachment,
} from '@forgeax/engine-geometry';
import type { MeshAsset } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { cookMeshDistanceFieldProduct } from '../distance-field-cooker';

const positions = new Float32Array([
  -1, -1, -1, 1, -1, -1, 1, 1, -1, -1, 1, -1, -1, -1, 1, 1, -1, 1, 1, 1, 1, -1, 1, 1,
]);
const indices = new Uint16Array([
  0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 3, 7, 6, 3, 6, 2, 0, 4, 7, 0, 7, 3, 1, 2, 6,
  1, 6, 5,
]);

function makeBoxMesh(scale = 1): MeshAsset {
  const scaled = positions.map((v) => v * scale);
  return {
    kind: 'mesh',
    vertices: scaled,
    attributes: { position: scaled },
    indices,
    materialSlots: [{ slotName: 'default' }],
    submeshes: [
      {
        topology: 'triangle-list',
        indexOffset: 0,
        indexCount: indices.length,
        vertexCount: 8,
        materialSlot: 0,
      },
    ],
    aabb: new Float32Array([-scale, -scale, -scale, scale, scale, scale]),
  };
}

it('cooks geometric signed and two-sided distance field products and rejects corrupt bytes', async () => {
  const mesh = makeBoxMesh();
  const signed = await cookMeshDistanceFieldProduct(
    mesh,
    'source-mesh-guid',
    { resolution: 12 },
    [0],
  );
  const bytes = signed.artifacts['distance-field.bin'].bytes;
  const decoded = (
    await decodeMeshDistanceFieldAttachment(mesh, { sectionSidedness: [0] }, bytes)
  ).unwrap();
  expect(decoded.values.some((v) => v < 0)).toBe(true);
  expect((await decodeMeshDistanceField(bytes.slice(0, -4), decoded.meshDigest)).ok).toBe(false);
  const corrupt = bytes.slice();
  corrupt[bytes.length - 1] = (corrupt[bytes.length - 1] ?? 0) ^ 1;
  expect((await decodeMeshDistanceField(corrupt, decoded.meshDigest)).ok).toBe(false);

  const twoSided = await cookMeshDistanceFieldProduct(
    mesh,
    'source-mesh-guid',
    { resolution: 12 },
    [1],
  );
  const twoDecoded = (
    await decodeMeshDistanceField(
      twoSided.artifacts['distance-field.bin'].bytes,
      decoded.meshDigest,
    )
  ).unwrap();
  expect(twoDecoded.policy.kind).toBe('two-sided');
  expect(twoDecoded.quality.negativeSamples).toBe(0);
});

it('cooks sampled-visibility distance field products and responds to sidedness', async () => {
  const mesh = makeBoxMesh();
  const first = await cookMeshDistanceFieldProduct(mesh, 'visibility-mesh', 0.5, [0]);
  const second = await cookMeshDistanceFieldProduct(mesh, 'visibility-mesh', 0.5, [1]);
  const decoded = (
    await decodeMeshDistanceFieldAttachment(
      mesh,
      { sectionSidedness: [1] },
      second.artifacts['distance-field.bin'].bytes,
    )
  ).unwrap();
  expect(decoded.policy.kind).toBe('sampled-visibility');
  expect(decoded.quality.negativeSamples).toBe(0);
  expect(second.artifacts['distance-field.bin'].bytes).not.toEqual(
    first.artifacts['distance-field.bin'].bytes,
  );
});
