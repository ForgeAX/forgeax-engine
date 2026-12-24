import type { Asset, AssetErrorDetail, MeshAsset as TypesMeshAsset } from '@forgeax/engine-types';
import { AssetError } from '@forgeax/engine-types';
import {
  DEFAULT_VERTEX_ATTRIBUTE_MAP,
  deriveVertexCount,
  deriveVertexLayoutProjection,
} from './vertex-attribute-layout';

const NO_GUID = '<no-guid>';

const invalidValue = (
  expected: string,
  hint: string,
  detail?: Extract<AssetErrorDetail, { field: string }>,
): AssetError =>
  new AssetError({
    code: 'asset-invalid-value',
    expected,
    hint,
    ...(detail === undefined ? {} : { detail }),
  });

const slotRangeError = (
  expected: string,
  submeshIndex: number,
  materialSlot: number,
  materialSlotCount: number,
): AssetError =>
  new AssetError({
    code: 'mesh-asset-material-slot-index-out-of-range',
    expected,
    detail: { meshAssetGuid: NO_GUID, submeshIndex, materialSlot, materialSlotCount },
  });

function validateMeshSlots(materialSlots: TypesMeshAsset['materialSlots']): AssetError | null {
  if (!Array.isArray(materialSlots) || materialSlots.length === 0)
    return slotRangeError('a non-empty materialSlots table for a mesh with submeshes', 0, -1, 0);
  const slotNames = new Set<string>();
  const sourceKeys = new Set<string>();
  for (let i = 0; i < materialSlots.length; i++) {
    const slot = materialSlots[i];
    const slotName = slot?.slotName.trim() ?? '';
    if (slotName.length === 0 || slotNames.has(slotName))
      return invalidValue(
        `materialSlots[${i}].slotName is non-empty and unique`,
        'give every Mesh material slot a stable unique slotName',
        { field: `materialSlots[${i}].slotName`, value: slotName, reason: 'empty-or-duplicate' },
      );
    slotNames.add(slotName);
    const sourceKey = slot?.sourceKey?.trim();
    if (sourceKey) {
      if (sourceKeys.has(sourceKey))
        return invalidValue(
          `materialSlots[${i}].sourceKey is unique when present`,
          'derive a stable unique source identity for every imported Mesh material slot',
          { field: `materialSlots[${i}].sourceKey`, value: sourceKey, reason: 'duplicate' },
        );
      sourceKeys.add(sourceKey);
    }
  }
  return null;
}

function validateMeshSubmeshes(
  mesh: TypesMeshAsset,
  packedVertexLength: number,
): AssetError | null {
  const { submeshes, materialSlots } = mesh;
  const indexBufferLength = mesh.indices?.length ?? 0;
  for (let i = 0; i < submeshes.length; i++) {
    const sm = submeshes[i];
    if (sm === undefined) continue;
    if (
      !Number.isInteger(sm.materialSlot) ||
      sm.materialSlot < 0 ||
      sm.materialSlot >= materialSlots.length
    )
      return slotRangeError(
        `submesh[${i}].materialSlot in [0, ${materialSlots.length})`,
        i,
        sm.materialSlot,
        materialSlots.length,
      );
    if (packedVertexLength === 0 && sm.topology !== 'triangle-list')
      return invalidValue(
        `submesh[${i}]: empty geometry uses 'triangle-list'`,
        'a zero-vertex mesh has nothing to draw; change submesh topology to triangle-list or provide vertices',
        {
          field: `submeshes[${i}].topology`,
          value: sm.topology,
          reason: 'empty-geometry-non-default-topology',
        },
      );
    if (mesh.indices !== undefined && sm.indexOffset + sm.indexCount > indexBufferLength)
      return new AssetError({
        code: 'mesh-submesh-index-range-out-of-bounds',
        expected: `submesh[${i}].indexOffset + indexCount <= index buffer length (${indexBufferLength})`,
        detail: {
          submeshIndex: i,
          indexOffset: sm.indexOffset,
          indexCount: sm.indexCount,
          indexBufferLength,
          meshAssetGuid: NO_GUID,
        },
      });
  }
  return null;
}

function meshStrideLayout(attrs: TypesMeshAsset['attributes']) {
  const candidate =
    attrs !== undefined && Object.keys(attrs).length > 0
      ? deriveVertexLayoutProjection(attrs)
      : deriveVertexLayoutProjection(DEFAULT_VERTEX_ATTRIBUTE_MAP);
  const projection =
    candidate.attributes.length > 0
      ? candidate
      : deriveVertexLayoutProjection(DEFAULT_VERTEX_ATTRIBUTE_MAP);
  const floatsPerVertex = projection.arrayStride / Float32Array.BYTES_PER_ELEMENT;
  const isSkinned =
    projection.attributes.some((a) => a.key === 'skinIndex') &&
    projection.attributes.some((a) => a.key === 'skinWeight');
  const expectedStride =
    isSkinned && floatsPerVertex === 18
      ? '18 floats per vertex (= position vec3 + normal vec3 + uv vec2 + tangent vec4 + skinIndex u16x4 + skinWeight vec4)'
      : floatsPerVertex === 12
        ? '12 floats per vertex (= position vec3 + normal vec3 + uv vec2 + tangent vec4)'
        : `${floatsPerVertex} floats per vertex from the geometry-owned attribute projection`;
  return { projection, floatsPerVertex, expectedStride };
}

function validateMeshStride(mesh: TypesMeshAsset, packedVertices: Float32Array): AssetError | null {
  const indexLength = mesh.indices?.length ?? 0;
  const hasNonEmptyDraw = mesh.submeshes.some((sm) => sm.indexCount > 0 || sm.vertexCount > 0);
  if (packedVertices.length === 0 && indexLength === 0 && !hasNonEmptyDraw) return null;
  const attrs = mesh.attributes;
  const { projection, floatsPerVertex, expectedStride } = meshStrideLayout(attrs);
  const strideError = (vertexCount: number, actualFloats: number) =>
    new AssetError({
      code: 'mesh-vertex-stride-mismatch',
      expected: expectedStride,
      hint: 'repack MeshAsset.vertices with the geometry-owned VertexLayoutProjection',
      detail: { vertexCount, floatsPerVertex: actualFloats },
    });
  const vertexCount = deriveVertexCount(packedVertices, projection);
  if (vertexCount === undefined) return strideError(0, packedVertices.length / floatsPerVertex);
  if (
    mesh.attributeStorage !== 'interleaved' &&
    attrs?.position instanceof Float32Array &&
    attrs.position.length > 0 &&
    vertexCount !== attrs.position.length / 3
  ) {
    return strideError(
      attrs.position.length / 3,
      packedVertices.length / (attrs.position.length / 3),
    );
  }
  const indices = mesh.indices;
  if (!indices || indices.length === 0) {
    const maxDrawVerts = mesh.submeshes.reduce((m, sm) => Math.max(m, sm.vertexCount), 0);
    if (maxDrawVerts > vertexCount) {
      return strideError(maxDrawVerts, packedVertices.length / maxDrawVerts);
    }
    return null;
  }
  let maxIndex = 0;
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i];
    if (idx !== undefined && idx > maxIndex) maxIndex = idx;
  }
  if (maxIndex >= vertexCount)
    return strideError(maxIndex + 1, vertexCount > 0 ? packedVertices.length / (maxIndex + 1) : 0);
  return null;
}

/**
 * Pure structural validation of a `MeshAsset` payload (material slots, submesh bounds,
 * and geometry-owned packed vertex stride), shared by `AssetRegistry` and static mesh batching.
 */
export function validateMeshPayload(
  asset: Asset,
  packedVerticesOverride?: Float32Array,
): AssetError | null {
  if (asset.kind !== 'mesh') return null;
  const mesh = asset as TypesMeshAsset;
  if (!Array.isArray(mesh.submeshes) || mesh.submeshes.length === 0)
    return new AssetError({
      code: 'mesh-asset-submeshes-empty',
      expected: 'submeshes array has at least one Submesh entry',
      detail: { meshAssetGuid: NO_GUID },
    });
  const packed = packedVerticesOverride ?? mesh.vertices;
  return (
    validateMeshSlots(mesh.materialSlots) ??
    validateMeshSubmeshes(mesh, packed.length) ??
    validateMeshStride(mesh, packed)
  );
}
