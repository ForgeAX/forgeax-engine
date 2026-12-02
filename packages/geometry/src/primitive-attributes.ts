import { box3 } from '@forgeax/engine-math';
import {
  type AssetError,
  type MeshAsset,
  ok,
  type Result,
  type VertexAttributeMap,
} from '@forgeax/engine-types';
import { computeTangentVec4 } from './tangent';
import { packInterleavedVertexAttributes } from './vertex-attribute-layout';

export interface PrimitiveAttributes {
  readonly position: Float32Array;
  readonly normal: Float32Array;
  readonly uv: Float32Array;
}

export function set3(a: Float32Array, i: number, x: number, y: number, z: number): void {
  const o = i * 3;
  a[o] = x;
  a[o + 1] = y;
  a[o + 2] = z;
}

export function set2(a: Float32Array, i: number, u: number, v: number): void {
  const o = i * 2;
  a[o] = u;
  a[o + 1] = v;
}

/** Fixed-cardinality primitives write the canonical attribute arrays directly. */
export function createPrimitiveAttributes(vertexCount: number): PrimitiveAttributes {
  return {
    position: new Float32Array(vertexCount * 3),
    normal: new Float32Array(vertexCount * 3),
    uv: new Float32Array(vertexCount * 2),
  };
}

type PrimitiveMesh = MeshAsset & {
  readonly attributes: VertexAttributeMap;
  readonly aabb: Float32Array;
};

/** Each topology owns its draw metadata and bounds; immutable vertex storage may be shared by LODs. */
export function primitiveMeshWithIndices(
  vertices: MeshAsset['vertices'],
  attributes: VertexAttributeMap,
  vertexCount: number,
  indices: Uint16Array | Uint32Array,
  aabb: Float32Array,
): PrimitiveMesh {
  return {
    kind: 'mesh',
    vertices,
    indices,
    attributes,
    submeshes: [
      {
        indexOffset: 0,
        indexCount: indices.length,
        vertexCount,
        topology: 'triangle-list',
        materialSlot: 0,
      },
    ],
    materialSlots: [{ slotName: 'Default' }],
    aabb,
  };
}

/** Internal primitive topology is complete; the public interleaved adapter preflights its input. */
export function finishPrimitiveMesh(
  source: PrimitiveAttributes,
  indices: Uint16Array | Uint32Array,
): Result<PrimitiveMesh, AssetError> {
  const { position: positions, normal: normals, uv: uvs } = source;
  const vertexCount = positions.length / 3;
  const tangentResult = computeTangentVec4(positions, normals, uvs, indices);
  if (!tangentResult.ok) return tangentResult;
  const tangents = tangentResult.value;
  const attributes: VertexAttributeMap = {
    position: positions,
    normal: normals,
    uv: uvs,
    tangent: tangents,
  };
  const packed = packInterleavedVertexAttributes(attributes, vertexCount);
  if (!packed.ok) return packed;
  return ok(
    primitiveMeshWithIndices(
      packed.value.vertices,
      attributes,
      vertexCount,
      indices,
      box3.fromPositions(box3.create(), positions),
    ),
  );
}
