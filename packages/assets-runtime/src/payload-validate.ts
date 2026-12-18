import {
  DEFAULT_VERTEX_ATTRIBUTE_MAP,
  deriveVertexCount,
  deriveVertexLayoutProjection,
} from '@forgeax/engine-geometry';
import type { Asset, AssetErrorDetail, MeshAsset as TypesMeshAsset } from '@forgeax/engine-types';
import { AssetError } from '@forgeax/engine-types';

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

function validateMeshSubmeshes(mesh: TypesMeshAsset): AssetError | null {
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
    if (mesh.vertices.length === 0 && sm.topology !== 'triangle-list')
      return invalidValue(
        `submesh[${i}]: empty geometry uses 'triangle-list'`,
        'a zero-vertex mesh has nothing to draw; change submesh topology to triangle-list or provide vertices',
        {
          field: `submeshes[${i}].topology`,
          value: sm.topology,
          reason: 'empty-geometry-non-default-topology',
        },
      );
    if (sm.indexOffset + sm.indexCount > indexBufferLength)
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

function validateMeshStride(mesh: TypesMeshAsset): AssetError | null {
  if (mesh.vertices.length === 0 && (mesh.indices?.length ?? 0) === 0) return null;
  const attrs = mesh.attributes;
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
  const strideError = (vertexCount: number, actualFloats: number) =>
    new AssetError({
      code: 'mesh-vertex-stride-mismatch',
      expected: expectedStride,
      hint: 'repack MeshAsset.vertices with the geometry-owned VertexLayoutProjection',
      detail: { vertexCount, floatsPerVertex: actualFloats },
    });
  const vertexCount = deriveVertexCount(mesh.vertices, projection);
  if (vertexCount === undefined) return strideError(0, mesh.vertices.length / floatsPerVertex);
  const indices = mesh.indices;
  if (!indices || indices.length === 0) return null;
  let maxIndex = 0;
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i];
    if (idx !== undefined && idx > maxIndex) maxIndex = idx;
  }
  if (maxIndex >= vertexCount)
    return strideError(maxIndex + 1, vertexCount > 0 ? mesh.vertices.length / (maxIndex + 1) : 0);
  return null;
}

export function validateMeshPayload(asset: Asset): AssetError | null {
  if (asset.kind !== 'mesh') return null;
  const mesh = asset as TypesMeshAsset;
  if (mesh.submeshes.length === 0)
    return new AssetError({
      code: 'mesh-asset-submeshes-empty',
      expected: 'submeshes array has at least one Submesh entry',
      detail: { meshAssetGuid: NO_GUID },
    });
  return (
    validateMeshSlots(mesh.materialSlots) ?? validateMeshSubmeshes(mesh) ?? validateMeshStride(mesh)
  );
}
