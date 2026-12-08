import {
  DEFAULT_VERTEX_ATTRIBUTE_MAP,
  deriveVertexCount,
  deriveVertexLayoutProjection,
} from '@forgeax/engine-geometry';
import type {
  Asset,
  AssetErrorDetail,
  TilesetAsset,
  MeshAsset as TypesMeshAsset,
} from '@forgeax/engine-types';
import { ASSET_ERROR_HINTS, AssetError } from '@forgeax/engine-types';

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

/** Fallback atlas extent for region rectangles without per-atlas metadata. */
export interface TilesetValidateOptions {
  readonly atlasWidth?: number;
  readonly atlasHeight?: number;
}

type MalformedTileField = Extract<
  AssetErrorDetail,
  { code: 'tileset-tile-entry-malformed' }
>['field'];

function tileEntryMalformed(
  field: MalformedTileField,
  expected: string,
  tileEntryIndex?: number,
): AssetError {
  const code = 'tileset-tile-entry-malformed';
  return new AssetError({
    code,
    expected,
    detail: {
      code,
      field,
      scope: tileEntryIndex === undefined ? 'tileset-asset' : 'tile-entry',
      tilesetGuid: NO_GUID,
      ...(tileEntryIndex === undefined ? {} : { tileEntryIndex }),
      expected,
      hint: ASSET_ERROR_HINTS[code],
    },
  });
}

const unitCoord = (v: unknown): v is number => typeof v === 'number' && v >= 0 && v <= 1;

function isValidUnitRect(r: readonly unknown[]): boolean {
  if (r.length !== 4 || !r.every((v): v is number => typeof v === 'number')) return false;
  const [x, y, w, h] = r as [number, number, number, number];
  return x >= 0 && y >= 0 && w > 0 && h > 0 && x + w <= 1 && y + h <= 1;
}

function colliderIssue(
  collider: NonNullable<TilesetAsset['tiles'][number]['collider']>,
  index: number,
): string | undefined {
  if (collider === null || typeof collider !== 'object')
    return 'a none, rect or polygon collider object';
  if (collider.type === 'none') return undefined;
  if (collider.type === 'rect') {
    const r = collider.rect;
    if (!Array.isArray(r) || r.length !== 4) return `tiles[${index}].collider.rect length === 4`;
    return isValidUnitRect(r)
      ? undefined
      : `tiles[${index}].collider.rect in [0, 1]^2 with w > 0, h > 0, x + w <= 1, y + h <= 1`;
  }
  if (collider.type === 'polygon') {
    const pts = collider.points;
    if (!Array.isArray(pts) || pts.length < 3) return `tiles[${index}].collider.points length >= 3`;
    const bad = pts.findIndex(
      (p) => !Array.isArray(p) || p.length !== 2 || !unitCoord(p[0]) || !unitCoord(p[1]),
    );
    return bad < 0 ? undefined : `tiles[${index}].collider.points[${bad}] in [0, 1]^2`;
  }
  return `tiles[${index}].collider.type in {'none', 'rect', 'polygon'}`;
}

function regionOutOfRange(
  tileId: number,
  regionIndex: number,
  regionCount: number,
  expected: string,
): AssetError {
  const code = 'tileset-region-index-out-of-range';
  return new AssetError({
    code,
    expected,
    detail: { code, tilesetGuid: NO_GUID, tileId, regionIndex, regionCount },
  });
}

const posInt = (n: unknown): boolean => Number.isSafeInteger(n) && (n as number) > 0;
const isObj = (v: unknown): boolean => v !== null && typeof v === 'object';

function validateTilesetRegions(
  asset: TilesetAsset,
  opts: TilesetValidateOptions,
): AssetError | null {
  const regionCount = asset.regions.length;
  const atlasesLength = asset.atlases.length;
  for (let i = 0; i < regionCount; i++) {
    const r = asset.regions[i];
    if (r === undefined) continue;
    const size = asset.atlasSizes?.[r.atlasIndex ?? 0];
    const aw = size?.pixelWidth ?? opts.atlasWidth;
    const ah = size?.pixelHeight ?? opts.atlasHeight;
    const hasExtent = typeof aw === 'number' && typeof ah === 'number';
    if (
      ![r.x, r.y, r.width, r.height].every(Number.isFinite) ||
      r.x < 0 ||
      r.y < 0 ||
      r.width <= 0 ||
      r.height <= 0 ||
      (hasExtent && (r.x + r.width > aw || r.y + r.height > ah))
    )
      return regionOutOfRange(
        0,
        i,
        regionCount,
        `regions[${i}] rectangle (x/y >= 0, width/height > 0${
          hasExtent ? `, x + width <= ${aw}, y + height <= ${ah}` : ''
        })`,
      );
    const ai = r.atlasIndex;
    if (ai !== undefined && (!Number.isInteger(ai) || ai < 0 || ai >= atlasesLength))
      return tileEntryMalformed('atlasIndex', `regions[${i}].atlasIndex in [0, ${atlasesLength})`);
  }
  return null;
}

const TILE_BOUNDS = [
  ['widthCells', 0, 64, true, '(0, 64]'],
  ['heightCells', 0, 64, true, '(0, 64]'],
  ['pivotX', 0, 1, false, '[0, 1]'],
  ['pivotY', 0, 1, false, '[0, 1]'],
] as const;

function validateTilesetTiles(asset: TilesetAsset): AssetError | null {
  const { tiles, regions } = asset;
  const regionCount = regions.length;
  for (let i = 0; i < tiles.length; i++) {
    const entry = tiles[i];
    if (entry === undefined) continue;
    const ri = entry.regionIndex;
    if (!Number.isInteger(ri) || ri < 0 || ri >= regionCount)
      return regionOutOfRange(
        i + 1,
        ri,
        regionCount,
        `tiles[${i}].regionIndex in [0, ${regionCount})`,
      );
  }
  for (let i = 0; i < tiles.length; i++) {
    const entry = tiles[i];
    if (entry === undefined) continue;
    for (const [field, min, max, openMin, label] of TILE_BOUNDS) {
      const v = entry[field];
      if (v !== undefined && (!Number.isFinite(v) || (openMin ? v <= min : v < min) || v > max))
        return tileEntryMalformed(field, `tiles[${i}].${field} in ${label}`, i);
    }
    if (entry.collider !== undefined) {
      const issue = colliderIssue(entry.collider, i);
      if (issue !== undefined) return tileEntryMalformed('collider', issue, i);
    }
  }
  return null;
}

/** Validate all region references before per-tile metadata to preserve the first reported error. */
export function validateTilesetPayload(
  asset: TilesetAsset,
  opts: TilesetValidateOptions = {},
): AssetError | null {
  if (
    !Array.isArray(asset.atlases) ||
    !Array.isArray(asset.regions) ||
    !Array.isArray(asset.tiles) ||
    ![asset.tileWidth, asset.tileHeight, asset.columns, asset.rows].every(posInt) ||
    asset.regions.some((r) => !isObj(r)) ||
    asset.tiles.some((t) => !isObj(t)) ||
    (asset.atlasSizes !== undefined &&
      (!Array.isArray(asset.atlasSizes) ||
        asset.atlasSizes.length !== asset.atlases.length ||
        asset.atlasSizes.some((s) => !isObj(s) || !posInt(s.pixelWidth) || !posInt(s.pixelHeight))))
  )
    return invalidValue(
      'Tileset arrays, positive integer grid dimensions and one valid atlasSize per atlas',
      'repair the Tileset dimensions, regions and tile entries before admission',
    );
  if (asset.atlases.length < 1) return tileEntryMalformed('atlases', 'atlases.length >= 1');
  return validateTilesetRegions(asset, opts) ?? validateTilesetTiles(asset);
}

/** Compute the implicit atlas extent of a `TilesetAsset` from its grid metadata. */
export function inferAtlasExtent(asset: TilesetAsset): { atlasWidth: number; atlasHeight: number } {
  return {
    atlasWidth: asset.columns * asset.tileWidth,
    atlasHeight: asset.rows * asset.tileHeight,
  };
}
