// Single-authority full-scene geometry inventory, 4-dimension accounting (unique assets by
// resource handle + revision + shared GPU allocation, expanded source triangles, actual submitted
// draws, and receipt-bound GPU-readback visible pixels cross-checked against main-pass depth &
// front-surface hit counts with Sky separated), and fail-closed validator.

import type {
  ClusterLodController,
  ClusterLodFrameDiagnostics,
  ClusterLodGpuInstanceReadback,
  ClusterLodGpuReadbackSnapshot,
  ClusterLodPreparedInstanceDraw,
  ClusterLodPreparedViewPlan,
  DirectRowEncodedDrawSnapshot,
  DirectRowIndirectMaterialMeta,
  DirectRowIndirectObjectInfo,
  PreparedVisibilityRasterDraw,
  PreparedVisibilityViewPlan,
  VisibilityBufferFrameDiagnostics,
} from '@forgeax/engine-shader/kernel-frame';
import {
  CLUSTER_LOD_DRAW_PAIR_BYTES,
  CLUSTER_LOD_OPAQUE_QUEUE,
  extractFrustumPlanes,
  GEOMETRY_ROUTING_HIT_FLAG_MAIN_UNMATCHED,
  GEOMETRY_ROUTING_META_OMITTED_IN_MAIN_BIT,
  GEOMETRY_ROUTING_PATH_CLUSTER_FORWARD,
  GEOMETRY_ROUTING_PATH_CLUSTER_GBUFFER,
  GEOMETRY_ROUTING_PATH_CLUSTER_VB,
  GEOMETRY_ROUTING_PATH_FALLBACK_ORDINARY,
  GEOMETRY_ROUTING_PATH_ORDINARY_FORWARD,
  GEOMETRY_ROUTING_PATH_ORDINARY_GBUFFER,
  GEOMETRY_ROUTING_PATH_ORDINARY_VB,
  GEOMETRY_ROUTING_RAW_OPAQUE_HITS_MASK,
  GEOMETRY_ROUTING_RAW_OPAQUE_HITS_SHIFT,
  OBJ_FLAG_FRUSTUM_CULLED,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
} from '@forgeax/engine-shader/kernel-frame';
import type { MaterialId, MeshId } from '../handles.js';
import type { CachedMaterialRecord, CachedMeshRecord } from './standard-renderer-resources.js';

export type SceneGeometryRequestedPath =
  | 'cluster-lod-vb'
  | 'cluster-lod-gbuffer'
  | 'cluster-lod-forward'
  | 'ordinary-vb'
  | 'ordinary-gbuffer'
  | 'ordinary-forward';

export type SceneGeometryResolvedPath = SceneGeometryRequestedPath | 'fallback-ordinary';

export type SceneGeometryActualPath = SceneGeometryResolvedPath | 'culled';

export type SceneGeometryCounterSource =
  | 'gpu-readback'
  | 'actual-draw-command'
  | 'cpu-estimate'
  | 'unknown';

export type SceneGeometryByteAmount = number | 'unknown';

export interface SceneGeometryReceiptIdentity {
  readonly frameId: number;
  readonly deviceGeneration: number;
  readonly graphGeneration: number;
  readonly status: 'matched' | 'unavailable';
  readonly reason?: string | undefined;
}

export interface SceneGeometryObjectProvenanceInput {
  readonly objectKey: string;
  readonly entityId?: number | undefined;
  readonly name?: string | undefined;
  readonly category?: string | undefined;
  /** Human-readable display label (never used for engine asset deduplication). */
  readonly assetId: string;
  /** Authoritative engine resource handle identity for deduplication. */
  readonly resourceKey?: string | undefined;
  /** Shared GPU buffer allocation identity for deduplication and high-water accounting. */
  readonly gpuAllocationKey?: string | undefined;
  /** Shared source download identity when multiple runtime resources derive from one downloaded file. */
  readonly sourceDownloadKey?: string | undefined;
  readonly assetRevision: number;
  readonly hasClusterPayload?: boolean | undefined;
  readonly downloadedSourceBytes?: SceneGeometryByteAmount | undefined;
  readonly decodedOrGeneratedBytes?: SceneGeometryByteAmount | undefined;
  readonly transientInFlightPeakBytes?: SceneGeometryByteAmount | undefined;
  readonly fileBytes?: number | undefined;
  readonly sourceTrianglesOverride?: number | undefined;
  readonly ordinaryReason?: string | undefined;
  readonly submeshIndex?: number | undefined;
  readonly materialSlot?: number | undefined;
  readonly materialSlotName?: string | undefined;
}

export interface SceneGeometryDrawRecord {
  readonly objectId: number;
  readonly sceneRow: number;
  readonly submeshIndex: number;
  readonly materialSlot: number;
  readonly materialSlotName?: string | undefined;
  readonly materialId: number;
  readonly actualPath: SceneGeometryResolvedPath;
  readonly drawKind:
    | 'cluster-selected-indirect'
    | 'cluster-fallback-indirect'
    | 'ordinary-direct'
    | 'vb-draw-row';
  readonly drawRowIndex?: number | undefined;
  readonly batchKey?: string | undefined;
  readonly batchSlot?: number | undefined;
  readonly indirectByteOffset?: number | undefined;
  readonly triangleCount: number;
  readonly counterSource: SceneGeometryCounterSource;
  readonly visiblePixels?: number | undefined;
}

export interface SceneGeometryObjectCost {
  readonly counterSource: SceneGeometryCounterSource;
  readonly drawRecordCount: number;
  readonly submittedTriangles: number;
  readonly indexCopyBytes: number;
  readonly visiblePixels?: number | undefined;
  readonly frontSurfaceOverdrawPixels?: number | undefined;
}

export interface SceneGeometryObjectRecord {
  readonly objectKey: string;
  readonly entityId?: number | undefined;
  readonly name?: string | undefined;
  readonly category: string;
  readonly assetId: string;
  readonly resourceKey: string;
  readonly gpuAllocationKey: string;
  readonly sourceDownloadKey: string;
  readonly assetRevision: number;
  readonly hasClusterPayload: boolean;
  readonly downloadedSourceBytes: SceneGeometryByteAmount;
  readonly decodedOrGeneratedBytes: SceneGeometryByteAmount;
  readonly gpuAllocatedBytes: number;
  readonly transientInFlightPeakBytes: SceneGeometryByteAmount;
  readonly fileBytes: number;
  readonly residentBytes: number;
  readonly sourceTriangles: number;
  readonly residentTriangles?: number | undefined;
  readonly submeshCount: number;
  readonly requestedPath: SceneGeometryRequestedPath;
  readonly actualPath: SceneGeometryActualPath;
  readonly resolvedGeometryPath: SceneGeometryResolvedPath;
  readonly inMainFrustum: boolean;
  readonly choiceBasis: string;
  readonly reason: string;
  readonly cost: SceneGeometryObjectCost;
  readonly drawRecords: readonly SceneGeometryDrawRecord[];
}

export interface SceneGeometryUniqueAssetRecord {
  readonly resourceKey: string;
  readonly gpuAllocationKey: string;
  readonly sourceDownloadKey: string;
  readonly assetId: string;
  readonly assetRevision: number;
  readonly category: string;
  readonly hasClusterPayload: boolean;
  readonly instanceCount: number;
  readonly sourceTrianglesPerInstance: number;
  readonly downloadedSourceBytes: SceneGeometryByteAmount;
  readonly decodedOrGeneratedBytes: SceneGeometryByteAmount;
  readonly gpuAllocatedBytes: number;
  readonly transientInFlightPeakBytes: SceneGeometryByteAmount;
  readonly fileBytes: number;
  readonly residentBytes: number;
}

export interface SceneGeometryCategorySummary {
  readonly uniqueAssets: number;
  readonly downloadedSourceBytes: SceneGeometryByteAmount;
  readonly decodedOrGeneratedBytes: SceneGeometryByteAmount;
  readonly gpuAllocatedBytes: number;
  readonly transientInFlightPeakBytes: SceneGeometryByteAmount;
  readonly fileBytes: number;
  readonly residentBytes: number;
  readonly objects: number;
  readonly expandedSourceTriangles: number;
  readonly activeObjects: number;
  readonly culledObjects: number;
  readonly drawRecords: number;
  readonly submittedTriangles: number;
  readonly visiblePixels: number;
}

export interface SceneGeometryAssetDimensionSummary {
  readonly totalAssets: number;
  readonly clusterAssets: number;
  readonly ordinaryAssets: number;
  readonly totalDownloadedSourceBytes: SceneGeometryByteAmount;
  readonly totalDecodedOrGeneratedBytes: SceneGeometryByteAmount;
  readonly totalGpuAllocatedBytes: number;
  readonly dynamicClusterBatchGpuBytes: number;
  readonly totalTransientInFlightPeakBytes: SceneGeometryByteAmount;
  readonly totalFileBytes: number;
  readonly clusterFileBytes: number;
  readonly ordinaryFileBytes: number;
  readonly totalResidentBytes: number;
  readonly clusterResidentBytes: number;
  readonly ordinaryResidentBytes: number;
  readonly assets: readonly SceneGeometryUniqueAssetRecord[];
}

export interface SceneGeometryExpandedDimensionSummary {
  readonly totalObjects: number;
  readonly clusterObjects: number;
  readonly ordinaryObjects: number;
  readonly expandedSourceTriangles: number;
  readonly clusterExpandedTriangles: number;
  readonly ordinaryExpandedTriangles: number;
  readonly expandedResidentTriangles?: number | undefined;
  readonly clusterResidentTriangles?: number | undefined;
  readonly ordinaryResidentTriangles?: number | undefined;
  readonly clusterObjectRatio: number;
  readonly clusterTriangleRatio: number;
}

export interface SceneGeometrySubmittedDimensionSummary {
  readonly counterSource: SceneGeometryCounterSource;
  readonly activeObjects: number;
  readonly culledObjects: number;
  readonly drawRecordCount: number;
  readonly clusterDrawRecords: number;
  readonly ordinaryDrawRecords: number;
  readonly fallbackDrawRecords: number;
  readonly submittedTriangles: number;
  readonly clusterSubmittedTriangles: number;
  readonly ordinarySubmittedTriangles: number;
  readonly fallbackSubmittedTriangles: number;
  readonly indexCopyBytes: number;
  readonly byActualPath: Readonly<
    Record<string, { readonly objects: number; readonly draws: number; readonly triangles: number }>
  >;
}

export interface SceneGeometryVisiblePixelDimensionSummary {
  readonly available: boolean;
  readonly counterSource: 'gpu-readback' | 'unavailable';
  readonly width: number;
  readonly height: number;
  readonly totalViewportPixels: number;
  readonly skyPixels: number;
  readonly skyRatio: number;
  readonly geometryPixels: number;
  readonly geometryRatio: number;
  readonly unattributedGeometryPixels: number;
  readonly culledObjectPixels: number;
  readonly mainPassDepthVerified: boolean;
  readonly mainDepthUnmatchedPixels: number;
  readonly mainPassOmittedPixels: number;
  readonly frontSurfaceOverdrawPixels: number;
  readonly maxPixelHitCount: number;
  readonly conflictingAttributionPixels: number;
  readonly byActualPath: Readonly<Record<string, number>>;
}

export interface SceneGeometryVisibilityFallbackTrigger {
  readonly objectId: number;
  readonly objectKey: string;
  readonly entityId?: number | undefined;
  readonly name?: string | undefined;
  readonly submeshIndex: number;
  readonly materialSlot: number;
  readonly materialId: number;
  readonly stage?: string | undefined;
  readonly reason?: string | undefined;
  readonly detail?: string | undefined;
}

export interface SceneGeometryInventory {
  readonly receiptIdentity?: SceneGeometryReceiptIdentity | undefined;
  readonly width: number;
  readonly height: number;
  readonly requestedRenderPath: 'deferred' | 'forward';
  readonly requestedClusterLod: boolean;
  readonly requestedVisibilityBuffer: boolean;
  readonly activeVisibilityBuffer: boolean;
  readonly visibilityBufferRejectionReason?: string | undefined;
  readonly visibilityBufferFallbackTrigger?: SceneGeometryVisibilityFallbackTrigger | undefined;
  readonly uniqueAssets: SceneGeometryAssetDimensionSummary;
  readonly expandedSource: SceneGeometryExpandedDimensionSummary;
  readonly submittedDraws: SceneGeometrySubmittedDimensionSummary;
  readonly visiblePixels: SceneGeometryVisiblePixelDimensionSummary;
  readonly byCategory: Readonly<Record<string, SceneGeometryCategorySummary>>;
  readonly objects: readonly SceneGeometryObjectRecord[];
}

export interface DecodedGeometryRoutingPixels {
  readonly width: number;
  readonly height: number;
  readonly totalPixels: number;
  readonly skyPixels: number;
  readonly pixelsByObjectId: ReadonlyMap<number, number>;
  readonly fallbackPixelsByObjectId: ReadonlyMap<number, number>;
  readonly pathMaskByObjectId?: ReadonlyMap<number, number> | undefined;
  readonly overdrawPixelsByObjectId?: ReadonlyMap<number, number> | undefined;
  readonly mainPassDepthVerified?: boolean | undefined;
  readonly mainDepthUnmatchedPixels?: number | undefined;
  readonly mainPassOmittedPixels?: number | undefined;
  readonly frontSurfaceOverdrawPixels?: number | undefined;
  readonly maxPixelHitCount?: number | undefined;
}

function emptyDecodedRoutingPixels(safeW: number, safeH: number): DecodedGeometryRoutingPixels {
  return {
    width: safeW,
    height: safeH,
    totalPixels: safeW * safeH,
    skyPixels: safeW * safeH,
    pixelsByObjectId: new Map(),
    fallbackPixelsByObjectId: new Map(),
    pathMaskByObjectId: new Map(),
    overdrawPixelsByObjectId: new Map(),
    mainPassDepthVerified: false,
    mainDepthUnmatchedPixels: 0,
    mainPassOmittedPixels: 0,
    frontSurfaceOverdrawPixels: 0,
    maxPixelHitCount: 0,
  };
}

interface RoutingDecodeAcc {
  readonly pixelsByObjectId: Map<number, number>;
  readonly fallbackPixelsByObjectId: Map<number, number>;
  readonly pathMaskByObjectId: Map<number, number>;
  readonly overdrawPixelsByObjectId: Map<number, number>;
  skyPixels: number;
  mainDepthUnmatchedPixels: number;
  mainPassOmittedPixels: number;
  frontSurfaceOverdrawPixels: number;
  maxPixelHitCount: number;
}

function accumulatePackedHitDiagnostics(
  acc: RoutingDecodeAcc,
  objectId: number,
  meta: number,
  packedHits: number,
): void {
  const opaqueHits = packedHits & 0xff;
  const omittedHits = (packedHits >>> 8) & 0xff;
  if (opaqueHits > acc.maxPixelHitCount) acc.maxPixelHitCount = opaqueHits;
  if (opaqueHits >= 2) {
    acc.frontSurfaceOverdrawPixels += 1;
    if (objectId > 0) {
      acc.overdrawPixelsByObjectId.set(
        objectId,
        (acc.overdrawPixelsByObjectId.get(objectId) ?? 0) + 1,
      );
    }
  }
  if (omittedHits > 0 || (meta & GEOMETRY_ROUTING_META_OMITTED_IN_MAIN_BIT) !== 0) {
    acc.mainPassOmittedPixels += 1;
  }
  if ((packedHits & GEOMETRY_ROUTING_HIT_FLAG_MAIN_UNMATCHED) !== 0) {
    acc.mainDepthUnmatchedPixels += 1;
  }
}

function accumulateSingleRoutingPixel(
  acc: RoutingDecodeAcc,
  objectId: number,
  meta: number,
  packedHits: number,
  hasPackedDepthAndHits: boolean,
): void {
  if (hasPackedDepthAndHits) {
    accumulatePackedHitDiagnostics(acc, objectId, meta, packedHits);
  }
  if (objectId === 0) {
    if (!hasPackedDepthAndHits || (packedHits & GEOMETRY_ROUTING_HIT_FLAG_MAIN_UNMATCHED) === 0) {
      acc.skyPixels += 1;
    }
    return;
  }
  acc.pixelsByObjectId.set(objectId, (acc.pixelsByObjectId.get(objectId) ?? 0) + 1);
  const pathCode = meta & 0xf;
  acc.pathMaskByObjectId.set(
    objectId,
    (acc.pathMaskByObjectId.get(objectId) ?? 0) | (1 << pathCode),
  );
  if (pathCode === GEOMETRY_ROUTING_PATH_FALLBACK_ORDINARY) {
    acc.fallbackPixelsByObjectId.set(
      objectId,
      (acc.fallbackPixelsByObjectId.get(objectId) ?? 0) + 1,
    );
  }
}

export function decodeGeometryRoutingPixelReadback(
  bytes: Uint8Array,
  width: number,
  height: number,
  bytesPerRowOverride?: number,
): DecodedGeometryRoutingPixels {
  const safeW = Math.max(0, Math.trunc(width));
  const safeH = Math.max(0, Math.trunc(height));
  if (safeW * safeH === 0 || bytes.byteLength < 8) return emptyDecodedRoutingPixels(safeW, safeH);

  const inferredRowBytes =
    bytesPerRowOverride !== undefined && bytesPerRowOverride >= safeW * 8
      ? bytesPerRowOverride
      : Math.floor(bytes.byteLength / safeH);
  const pixelBytes = inferredRowBytes >= safeW * 16 ? 16 : 8;
  const hasPackedDepthAndHits = pixelBytes === 16;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const acc: RoutingDecodeAcc = {
    pixelsByObjectId: new Map(),
    fallbackPixelsByObjectId: new Map(),
    pathMaskByObjectId: new Map(),
    overdrawPixelsByObjectId: new Map(),
    skyPixels: 0,
    mainDepthUnmatchedPixels: 0,
    mainPassOmittedPixels: 0,
    frontSurfaceOverdrawPixels: 0,
    maxPixelHitCount: 0,
  };

  for (let y = 0; y < safeH; y++) {
    const rowBase = y * inferredRowBytes;
    for (let x = 0; x < safeW; x++) {
      const off = rowBase + x * pixelBytes;
      if (off + pixelBytes > bytes.byteLength) break;
      accumulateSingleRoutingPixel(
        acc,
        dv.getUint32(off, true),
        dv.getUint32(off + 4, true),
        hasPackedDepthAndHits ? dv.getUint32(off + 8, true) : 0,
        hasPackedDepthAndHits,
      );
    }
  }

  return {
    width: safeW,
    height: safeH,
    totalPixels: safeW * safeH,
    skyPixels: acc.skyPixels,
    pixelsByObjectId: acc.pixelsByObjectId,
    fallbackPixelsByObjectId: acc.fallbackPixelsByObjectId,
    pathMaskByObjectId: acc.pathMaskByObjectId,
    overdrawPixelsByObjectId: acc.overdrawPixelsByObjectId,
    mainPassDepthVerified: hasPackedDepthAndHits,
    mainDepthUnmatchedPixels: acc.mainDepthUnmatchedPixels,
    mainPassOmittedPixels: acc.mainPassOmittedPixels,
    frontSurfaceOverdrawPixels: acc.frontSurfaceOverdrawPixels,
    maxPixelHitCount: acc.maxPixelHitCount,
  };
}

export interface RawGeometryRoutingHitViolation {
  readonly x: number;
  readonly y: number;
  readonly expectedHits: 0 | 1;
  readonly actualRawHits: number;
  readonly kind: 'missing-hole' | 'duplicate-overlap' | 'outside-mask-leak';
}

export interface RawGeometryRoutingHitVerification {
  readonly ok: boolean;
  readonly width: number;
  readonly height: number;
  readonly referenceCoveredPixels: number;
  readonly exactOneHitInsideMaskPixels: number;
  readonly zeroHitOutsideMaskPixels: number;
  readonly missingHoleInsideMaskPixels: number;
  readonly duplicateOverlapInsideMaskPixels: number;
  readonly unexpectedHitOutsideMaskPixels: number;
  readonly maxRawHitCount: number;
  readonly firstViolation?: RawGeometryRoutingHitViolation | undefined;
}

/**
 * Decodes raw unpatched hardware opaque hit counts (0..63) per pixel directly from the
 * rgba32uint routing readback buffer, bypassing fs_geometry_routing_pack zero-to-one
 * and silhouette-neighbor patching.
 */
export function extractRawUnpatchedRoutingHitCounts(
  bytes: Uint8Array,
  width: number,
  height: number,
  bytesPerRowOverride?: number,
): Uint8Array {
  const safeW = Math.max(0, Math.trunc(width));
  const safeH = Math.max(0, Math.trunc(height));
  const out = new Uint8Array(safeW * safeH);
  if (safeW * safeH === 0 || bytes.byteLength < 16) return out;
  const inferredRowBytes =
    bytesPerRowOverride !== undefined && bytesPerRowOverride >= safeW * 16
      ? bytesPerRowOverride
      : Math.floor(bytes.byteLength / safeH);
  if (inferredRowBytes < safeW * 16) return out;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let y = 0; y < safeH; y++) {
    const rowBase = y * inferredRowBytes;
    const dstRow = y * safeW;
    for (let x = 0; x < safeW; x++) {
      const off = rowBase + x * 16;
      if (off + 16 > bytes.byteLength) break;
      const packedHits = dv.getUint32(off + 8, true);
      out[dstRow + x] =
        (packedHits >>> GEOMETRY_ROUTING_RAW_OPAQUE_HITS_SHIFT) &
        GEOMETRY_ROUTING_RAW_OPAQUE_HITS_MASK;
    }
  }
  return out;
}

function classifySingleRawHitPixel(
  expectedInside: boolean,
  rawHits: number,
): 'exact-inside' | 'exact-outside' | 'missing-hole' | 'duplicate-overlap' | 'outside-mask-leak' {
  if (expectedInside) {
    if (rawHits === 1) return 'exact-inside';
    return rawHits === 0 ? 'missing-hole' : 'duplicate-overlap';
  }
  return rawHits === 0 ? 'exact-outside' : 'outside-mask-leak';
}

export function verifyRawRoutingHitsAgainstReferenceMask(
  rawHits: Uint8Array,
  referenceMask: Uint8Array,
  width: number,
  height: number,
): RawGeometryRoutingHitVerification {
  const safeW = Math.max(0, Math.trunc(width));
  const safeH = Math.max(0, Math.trunc(height));
  let referenceCoveredPixels = 0;
  let exactOneHitInsideMaskPixels = 0;
  let zeroHitOutsideMaskPixels = 0;
  let missingHoleInsideMaskPixels = 0;
  let duplicateOverlapInsideMaskPixels = 0;
  let unexpectedHitOutsideMaskPixels = 0;
  let maxRawHitCount = 0;
  let firstViolation: RawGeometryRoutingHitViolation | undefined;

  for (let y = 0; y < safeH; y++) {
    const row = y * safeW;
    for (let x = 0; x < safeW; x++) {
      const idx = row + x;
      const inside = (referenceMask[idx] ?? 0) !== 0;
      const hits = rawHits[idx] ?? 0;
      if (inside) referenceCoveredPixels += 1;
      if (hits > maxRawHitCount) maxRawHitCount = hits;
      const kind = classifySingleRawHitPixel(inside, hits);
      if (kind === 'exact-inside') exactOneHitInsideMaskPixels += 1;
      else if (kind === 'exact-outside') zeroHitOutsideMaskPixels += 1;
      else {
        if (kind === 'missing-hole') missingHoleInsideMaskPixels += 1;
        else if (kind === 'duplicate-overlap') duplicateOverlapInsideMaskPixels += 1;
        else unexpectedHitOutsideMaskPixels += 1;
        if (firstViolation === undefined) {
          firstViolation = {
            x,
            y,
            expectedHits: inside ? 1 : 0,
            actualRawHits: hits,
            kind,
          };
        }
      }
    }
  }
  const ok =
    missingHoleInsideMaskPixels === 0 &&
    duplicateOverlapInsideMaskPixels === 0 &&
    unexpectedHitOutsideMaskPixels === 0;
  return {
    ok,
    width: safeW,
    height: safeH,
    referenceCoveredPixels,
    exactOneHitInsideMaskPixels,
    zeroHitOutsideMaskPixels,
    missingHoleInsideMaskPixels,
    duplicateOverlapInsideMaskPixels,
    unexpectedHitOutsideMaskPixels,
    maxRawHitCount,
    ...(firstViolation !== undefined ? { firstViolation } : {}),
  };
}

function alignedGpuBytes(rawBytes: number): number {
  return rawBytes <= 0 ? 0 : Math.max(16, (rawBytes + 3) & ~3);
}

function worldAabbIntersectsFrustum(
  world: Float32Array,
  off: number,
  bMin: readonly [number, number, number],
  bMax: readonly [number, number, number],
  planes24: Float32Array,
): boolean {
  const m0 = world[off] as number;
  const m1 = world[off + 1] as number;
  const m2 = world[off + 2] as number;
  const m4 = world[off + 4] as number;
  const m5 = world[off + 5] as number;
  const m6 = world[off + 6] as number;
  const m8 = world[off + 8] as number;
  const m9 = world[off + 9] as number;
  const m10 = world[off + 10] as number;
  const m12 = world[off + 12] as number;
  const m13 = world[off + 13] as number;
  const m14 = world[off + 14] as number;
  const cx = (bMin[0] + bMax[0]) * 0.5;
  const cy = (bMin[1] + bMax[1]) * 0.5;
  const cz = (bMin[2] + bMax[2]) * 0.5;
  const hx = (bMax[0] - bMin[0]) * 0.5;
  const hy = (bMax[1] - bMin[1]) * 0.5;
  const hz = (bMax[2] - bMin[2]) * 0.5;
  const wcx = m0 * cx + m4 * cy + m8 * cz + m12;
  const wcy = m1 * cx + m5 * cy + m9 * cz + m13;
  const wcz = m2 * cx + m6 * cy + m10 * cz + m14;
  const ex = Math.abs(m0) * hx + Math.abs(m4) * hy + Math.abs(m8) * hz;
  const ey = Math.abs(m1) * hx + Math.abs(m5) * hy + Math.abs(m9) * hz;
  const ez = Math.abs(m2) * hx + Math.abs(m6) * hy + Math.abs(m10) * hz;
  for (let p = 0; p < 24; p += 4) {
    const nx = planes24[p] as number;
    const ny = planes24[p + 1] as number;
    const nz = planes24[p + 2] as number;
    const d = planes24[p + 3] as number;
    const dist = nx * wcx + ny * wcy + nz * wcz + d;
    const radius = Math.abs(nx) * ex + Math.abs(ny) * ey + Math.abs(nz) * ez;
    if (dist + radius < 0) return false;
  }
  return true;
}

export interface BuildSceneGeometryInventoryInput {
  readonly receiptIdentity?: SceneGeometryReceiptIdentity | undefined;
  readonly width: number;
  readonly height: number;
  readonly cameraViewProj: Float32Array;
  readonly cameraLayerMask?: number | undefined;
  readonly deferredPath: boolean;
  readonly requestedClusterLod: boolean;
  readonly requestedVisibilityBuffer: boolean;
  readonly rowToObjectId: ArrayLike<number> | undefined;
  readonly resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
  readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
  readonly materialsById: ReadonlyMap<MaterialId, CachedMaterialRecord>;
  readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
  readonly clusterLodController: ClusterLodController;
  readonly clusterLodDiagnostics: ClusterLodFrameDiagnostics | undefined;
  readonly clusterLodMainPlan: ClusterLodPreparedViewPlan | undefined;
  readonly clusterLodGpuReadback?: ClusterLodGpuReadbackSnapshot | undefined;
  readonly visibilityBufferDiagnostics: VisibilityBufferFrameDiagnostics | undefined;
  readonly visibilityBufferPlan?: PreparedVisibilityViewPlan | undefined;
  readonly directRowMainDrawsBySceneRow?:
    | ReadonlyMap<number, DirectRowEncodedDrawSnapshot>
    | undefined;
  readonly transientInFlightPeakBytes?: SceneGeometryByteAmount | undefined;
  readonly resolveObjectProvenance?:
    | ((
        objectId: number,
        obj: DirectRowIndirectObjectInfo,
      ) => SceneGeometryObjectProvenanceInput | undefined)
    | undefined;
  readonly routingPixels?: DecodedGeometryRoutingPixels | undefined;
}

interface SubmeshRowEntry {
  readonly sceneRow: number;
  readonly objectId: number;
  readonly obj: DirectRowIndirectObjectInfo;
  readonly mesh: CachedMeshRecord;
  readonly mat: CachedMaterialRecord | undefined;
  readonly prov: SceneGeometryObjectProvenanceInput | undefined;
}

interface CorrelatedGpuClusterDraw {
  readonly batchKey: string;
  readonly batchSlot: number;
  readonly selectedTriangles: number;
  readonly fallbackTriangles: number;
  readonly selectedIndexBytes: number;
  readonly overflowed: boolean;
  readonly simultaneousSelectedAndFallback: boolean;
}

function computeMeshGpuAllocatedBytes(
  mesh: CachedMeshRecord,
  clController: ClusterLodController,
): number {
  let vbBytes = 0;
  if (
    mesh.hasSplitStreams === true &&
    mesh.vertexStreams !== undefined &&
    mesh.vertexStreams.length > 0
  ) {
    for (const s of mesh.vertexStreams) {
      vbBytes += alignedGpuBytes(mesh.vertexCount * s.arrayStride);
    }
  } else {
    vbBytes = alignedGpuBytes(mesh.vertexCount * (mesh.vertexStrideBytes ?? 48));
  }
  const indexElem = mesh.isUint32Index ? 4 : 2;
  const ibBytes = mesh.indexCount > 0 ? alignedGpuBytes(mesh.indexCount * indexElem) : 0;
  const clAsset = clController.getAsset(mesh.meshId);
  return vbBytes + ibBytes + (clAsset?.staticBufferBytes ?? 0);
}

function computeSubmeshSourceTriangles(mesh: CachedMeshRecord, submeshStart: number): number {
  const sub = mesh.submeshes[submeshStart];
  const count =
    mesh.indexCount > 0
      ? sub !== undefined
        ? sub.indexCount
        : mesh.indexCount
      : sub !== undefined
        ? sub.vertexCount
        : mesh.vertexCount;
  return Math.floor(Math.max(0, count) / 3);
}

function resolveRequestedPath(
  deferredPath: boolean,
  wantCluster: boolean,
  wantVb: boolean,
): SceneGeometryRequestedPath {
  if (!deferredPath) return wantCluster ? 'cluster-lod-forward' : 'ordinary-forward';
  if (wantCluster) return wantVb ? 'cluster-lod-vb' : 'cluster-lod-gbuffer';
  return wantVb ? 'ordinary-vb' : 'ordinary-gbuffer';
}

function resolveVbDowngradeSuffix(
  requestedVb: boolean,
  activeVb: boolean,
  vbDiag: VisibilityBufferFrameDiagnostics | undefined,
): string {
  if (!requestedVb || activeVb) return '';
  const rej = vbDiag?.rejection;
  const code =
    (rej !== undefined && 'source' in rej ? rej.source : rej?.code) ??
    vbDiag?.reason ??
    'view-ineligible';
  return `vb-rejected:${code}`;
}

function checkSubmeshRowOrdinaryDisqualifier(
  r: SubmeshRowEntry,
  clController: ClusterLodController,
  hasRegisteredClAsset: boolean,
): string | undefined {
  if (r.obj.skinned || r.mesh.skinned || r.mesh.hasExternalVb === true) {
    return 'skinned-or-deformed';
  }
  if ((r.mesh.topologyCode ?? 0) !== 0) return 'non-triangle-list';
  if ((r.obj.objFlags & (OBJ_FLAG_TRANSPARENT | OBJ_FLAG_MASKED)) !== 0) {
    return 'non-opaque-or-multi-material';
  }
  if (isNonOpaqueCachedMaterial(r.mat)) return 'non-opaque-or-multi-material';
  if (hasRegisteredClAsset) {
    const adm = clController.checkObjectAdmission(r.obj, r.mesh, r.mat);
    if (!adm.eligible) return adm.reason;
  }
  return undefined;
}

function isNonOpaqueCachedMaterial(m: SubmeshRowEntry['mat']): boolean {
  if (m === undefined) return false;
  if (m.transparent || m.masked || (m.input.alphaCutoff ?? 0) > 0) return true;
  const customWgsl = m.input.visibilitySurfaceSpec?.surfaceModuleWgsl ?? m.input.surfaceModuleWgsl;
  return typeof customWgsl === 'string' && customWgsl.length > 0
    ? /\bdiscard\b/.test(customWgsl)
    : m.canDiscard === true;
}

function describeStructuralOrdinaryDisqualifier(
  rows: readonly SubmeshRowEntry[],
  clController: ClusterLodController,
  declaredReason?: string | undefined,
): string | undefined {
  const first = rows[0];
  if (first === undefined) return undefined;
  const hasRegisteredClAsset = clController.hasAsset(first.obj.meshId);
  for (const r of rows) {
    const disq = checkSubmeshRowOrdinaryDisqualifier(r, clController, hasRegisteredClAsset);
    if (disq !== undefined) return disq;
  }
  const hasDeclared = (declaredReason?.trim().length ?? 0) > 0;
  if (!hasRegisteredClAsset && !hasDeclared) {
    if (rows.length > 1) return `non-opaque-or-multi-material:submeshes=${rows.length}`;
    if (first.mesh.submeshes.length > 1) {
      return `non-opaque-or-multi-material:submeshes=${first.mesh.submeshes.length}`;
    }
  }
  return undefined;
}

function joinReasons(primary: string, secondary: string): string {
  if (!primary) return secondary;
  if (!secondary) return primary;
  return `${primary};${secondary}`;
}

function toCorrelatedGpuClusterDraw(
  gpuBatch: NonNullable<ClusterLodGpuReadbackSnapshot['views'][number]>['batches'][number],
  batchSlot: number,
): CorrelatedGpuClusterDraw | undefined {
  const inst: ClusterLodGpuInstanceReadback | undefined = gpuBatch.instances?.[batchSlot];
  if (inst !== undefined) {
    return {
      batchKey: gpuBatch.batchKey,
      batchSlot,
      selectedTriangles: inst.selectedTriangles,
      fallbackTriangles: inst.fallbackTriangles,
      selectedIndexBytes: inst.selectedIndexCount * inst.selectedInstanceCount * 4,
      overflowed: inst.overflowed,
      simultaneousSelectedAndFallback: inst.selectedTriangles > 0 && inst.fallbackTriangles > 0,
    };
  }
  if (gpuBatch.instanceCount === 1 && batchSlot === 0) {
    const fbTris = Math.floor(gpuBatch.fallbackIndices / 3);
    const selTris = Math.floor(gpuBatch.submittedIndices / 3);
    return {
      batchKey: gpuBatch.batchKey,
      batchSlot: 0,
      selectedTriangles: selTris,
      fallbackTriangles: fbTris,
      selectedIndexBytes: gpuBatch.submittedIndices * 4,
      overflowed: gpuBatch.fallbackInstances > 0 || fbTris > 0,
      simultaneousSelectedAndFallback: selTris > 0 && fbTris > 0,
    };
  }
  return undefined;
}

function buildGpuClusterCounterLookup(
  plan: ClusterLodPreparedViewPlan | undefined,
  gpuSnap: ClusterLodGpuReadbackSnapshot | undefined,
): ReadonlyMap<number, CorrelatedGpuClusterDraw> {
  const out = new Map<number, CorrelatedGpuClusterDraw>();
  if (plan?.active !== true || gpuSnap === undefined) return out;
  const resolvedMain =
    gpuSnap.views.find((v) => !v.isShadow && v.view === plan.viewKey) ??
    gpuSnap.views.find((v) => !v.isShadow);
  if (resolvedMain === undefined) return out;

  const gpuBatchByKey = new Map(resolvedMain.batches.map((b) => [b.batchKey, b]));
  const planBatchGenByKey = new Map(plan.dispatches.map((b) => [b.batchKey, b.asset.generation]));

  for (const d of plan.draws) {
    if (d.fallbackOnly === true || d.batchKey === undefined) continue;
    const gpuBatch = gpuBatchByKey.get(d.batchKey);
    const expectedGen = planBatchGenByKey.get(d.batchKey);
    if (
      gpuBatch === undefined ||
      gpuBatch.meshId !== d.meshId ||
      (expectedGen !== undefined && gpuBatch.generation !== expectedGen)
    ) {
      continue;
    }
    const batchSlot = Math.max(
      0,
      Math.floor(d.selectedDrawByteOffset / CLUSTER_LOD_DRAW_PAIR_BYTES),
    );
    const correlated = toCorrelatedGpuClusterDraw(gpuBatch, batchSlot);
    if (correlated !== undefined) out.set(d.objectId, correlated);
  }
  return out;
}

function buildVbDrawLookups(
  vbPlan: PreparedVisibilityViewPlan | undefined,
  clDrawsByObj: ReadonlyMap<number, ClusterLodPreparedInstanceDraw>,
): {
  readonly clusterBySceneRow: ReadonlyMap<number, PreparedVisibilityRasterDraw>;
  readonly ordinaryBySceneRow: ReadonlyMap<number, PreparedVisibilityRasterDraw>;
} {
  const clusterBySceneRow = new Map<number, PreparedVisibilityRasterDraw>();
  const ordinaryBySceneRow = new Map<number, PreparedVisibilityRasterDraw>();
  if (vbPlan?.active !== true) return { clusterBySceneRow, ordinaryBySceneRow };
  const clRowByIbAndFirst = new Map<string, number>();
  for (const d of clDrawsByObj.values()) {
    clRowByIbAndFirst.set(`${d.selectedIndexBuffer}:${d.selectedFirstIndex}`, d.sceneRow);
  }
  for (const rd of vbPlan.rasterDraws) {
    if (rd.indirectBuffer !== undefined && rd.rawIndexBufferId !== undefined) {
      const clRow = clRowByIbAndFirst.get(`${rd.rawIndexBufferId}:${rd.firstIndex}`);
      if (clRow !== undefined && !clusterBySceneRow.has(clRow)) clusterBySceneRow.set(clRow, rd);
    } else if (rd.instanceRow !== undefined && !ordinaryBySceneRow.has(rd.instanceRow)) {
      ordinaryBySceneRow.set(rd.instanceRow, rd);
    }
  }
  return { clusterBySceneRow, ordinaryBySceneRow };
}

export function buildSceneGeometryInventory(
  input: BuildSceneGeometryInventoryInput,
): SceneGeometryInventory {
  const activeVb = input.visibilityBufferDiagnostics?.active === true;
  const vbDowngrade = resolveVbDowngradeSuffix(
    input.requestedVisibilityBuffer,
    activeVb,
    input.visibilityBufferDiagnostics,
  );
  if (input.receiptIdentity?.status === 'unavailable') {
    return assembleInventorySummary(input, [], activeVb, vbDowngrade, 'unknown');
  }

  const frustum = new Float32Array(24);
  extractFrustumPlanes(input.cameraViewProj, frustum);
  const layerMask = input.cameraLayerMask ?? 0xffffffff;
  const requestedPath = resolveRequestedPath(
    input.deferredPath,
    input.requestedClusterLod,
    input.requestedVisibilityBuffer,
  );

  const grouped = groupSceneRowsByLogicalObject(input, layerMask);
  const clDrawsByObj = new Map<number, ClusterLodPreparedInstanceDraw>();
  if (input.clusterLodMainPlan?.active === true) {
    for (const d of input.clusterLodMainPlan.draws) clDrawsByObj.set(d.objectId, d);
  }
  const failedClusterIds = new Set(input.clusterLodMainPlan?.failedObjectIds ?? []);
  const gpuClusterLookup = buildGpuClusterCounterLookup(
    input.clusterLodMainPlan,
    input.clusterLodGpuReadback,
  );
  const vbLookups = buildVbDrawLookups(input.visibilityBufferPlan, clDrawsByObj);
  const defaultCounterSource: SceneGeometryCounterSource =
    input.clusterLodGpuReadback !== undefined ? 'gpu-readback' : 'cpu-estimate';

  const objects: SceneGeometryObjectRecord[] = [];
  for (const [objectKey, rows] of grouped) {
    objects.push(
      buildSingleObjectRecord({
        objectKey,
        rows,
        input,
        frustum,
        requestedPath,
        activeVb,
        vbDowngrade,
        clDrawsByObj,
        failedClusterIds,
        gpuClusterLookup,
        vbClusterDraws: vbLookups.clusterBySceneRow,
        vbOrdinaryDraws: vbLookups.ordinaryBySceneRow,
        defaultCounterSource,
      }),
    );
  }

  return assembleInventorySummary(input, objects, activeVb, vbDowngrade, defaultCounterSource);
}

function groupSceneRowsByLogicalObject(
  input: BuildSceneGeometryInventoryInput,
  layerMask: number,
): Map<string, SubmeshRowEntry[]> {
  const grouped = new Map<string, SubmeshRowEntry[]>();
  const rows = input.rowToObjectId;
  if (rows === undefined) return grouped;
  for (let sceneRow = 0; sceneRow < rows.length; sceneRow++) {
    const objectId = rows[sceneRow] ?? 0;
    if (!objectId) continue;
    const obj = input.resolveObject(objectId);
    if (
      obj === undefined ||
      (obj.objFlags & OBJ_FLAG_VISIBLE) === 0 ||
      (obj.layerMask & layerMask) === 0
    ) {
      continue;
    }
    const mesh = input.meshesById.get(obj.meshId);
    if (mesh === undefined) continue;
    const mat = input.materialsById.get(obj.materialId);
    const prov = input.resolveObjectProvenance?.(objectId, obj);
    const key = prov?.objectKey ?? `object:${objectId}`;
    let list = grouped.get(key);
    if (list === undefined) {
      list = [];
      grouped.set(key, list);
    }
    list.push({ sceneRow, objectId, obj, mesh, mat, prov });
  }
  return grouped;
}

interface BuildSingleObjectContext {
  readonly objectKey: string;
  readonly rows: readonly SubmeshRowEntry[];
  readonly input: BuildSceneGeometryInventoryInput;
  readonly frustum: Float32Array;
  readonly requestedPath: SceneGeometryRequestedPath;
  readonly activeVb: boolean;
  readonly vbDowngrade: string;
  readonly clDrawsByObj: ReadonlyMap<number, ClusterLodPreparedInstanceDraw>;
  readonly failedClusterIds: ReadonlySet<number>;
  readonly gpuClusterLookup: ReadonlyMap<number, CorrelatedGpuClusterDraw>;
  readonly vbClusterDraws: ReadonlyMap<number, PreparedVisibilityRasterDraw>;
  readonly vbOrdinaryDraws: ReadonlyMap<number, PreparedVisibilityRasterDraw>;
  readonly defaultCounterSource: SceneGeometryCounterSource;
}

function estimateClusterTrianglesWithoutGpuReadback(
  clDraw: ClusterLodPreparedInstanceDraw,
  clPlan: ClusterLodPreparedViewPlan | undefined,
  clDiag: ClusterLodFrameDiagnostics | undefined,
): {
  readonly triangles: number;
  readonly indexCopyBytes: number;
  readonly overflowed: boolean;
} {
  if (clDraw.fallbackOnly) {
    return {
      triangles: Math.floor(clDraw.fallbackIndexCount / 3),
      indexCopyBytes: 0,
      overflowed: true,
    };
  }
  const mainView = clDiag?.views.find((v) => !v.isShadow);
  const drawCount = Math.max(1, clPlan?.draws.length ?? 1);
  if (mainView !== undefined && drawCount === 1) {
    return {
      triangles: mainView.submittedTriangles,
      indexCopyBytes: mainView.indexCopyBytes,
      overflowed: mainView.overflowFallbacks > 0,
    };
  }
  const tris = Math.floor(clDraw.fallbackIndexCount / 3);
  return { triangles: tris, indexCopyBytes: tris * 12, overflowed: false };
}

function resolveObjectByteColumns(prov: SceneGeometryObjectProvenanceInput | undefined): {
  readonly downloadedSourceBytes: SceneGeometryByteAmount;
  readonly decodedOrGeneratedBytes: SceneGeometryByteAmount;
  readonly transientInFlightPeakBytes: SceneGeometryByteAmount;
  readonly fileBytes: number;
} {
  const downloadedSourceBytes: SceneGeometryByteAmount =
    prov?.downloadedSourceBytes ?? (prov?.fileBytes !== undefined ? prov.fileBytes : 'unknown');
  const decodedOrGeneratedBytes: SceneGeometryByteAmount =
    prov?.decodedOrGeneratedBytes ?? 'unknown';
  const transientInFlightPeakBytes: SceneGeometryByteAmount =
    prov?.transientInFlightPeakBytes ?? 'unknown';
  const fileBytes = typeof downloadedSourceBytes === 'number' ? downloadedSourceBytes : 0;
  return {
    downloadedSourceBytes,
    decodedOrGeneratedBytes,
    transientInFlightPeakBytes,
    fileBytes,
  };
}

function buildSingleObjectRecord(ctx: BuildSingleObjectContext): SceneGeometryObjectRecord {
  const first = ctx.rows[0] as SubmeshRowEntry;
  const prov = first.prov;
  const clAsset = ctx.input.clusterLodController.getAsset(first.obj.meshId);
  const hasCluster = prov?.hasClusterPayload ?? clAsset !== undefined;
  const category = prov?.category ?? (hasCluster ? 'cluster-mesh' : 'ordinary-mesh');
  const assetId = prov?.assetId ?? `mesh:${first.obj.meshId}`;
  const assetRevision = prov?.assetRevision ?? first.mesh.revision ?? 1;
  const resourceKey = prov?.resourceKey ?? `mesh:${first.obj.meshId}`;
  const gpuAllocationKey =
    prov?.gpuAllocationKey ?? `gpu-mesh:${first.obj.meshId}:cl-gen:${clAsset?.generation ?? 0}`;
  const sourceDownloadKey = prov?.sourceDownloadKey ?? `${resourceKey}@rev:${assetRevision}`;
  const gpuAllocatedBytes = computeMeshGpuAllocatedBytes(
    first.mesh,
    ctx.input.clusterLodController,
  );
  const bytes = resolveObjectByteColumns(prov);
  const residentTriangles = ctx.rows.reduce(
    (sum, r) => sum + computeSubmeshSourceTriangles(r.mesh, r.obj.submeshStart),
    0,
  );
  const sourceTriangles = prov?.sourceTrianglesOverride ?? residentTriangles;

  const inMainFrustum = ctx.rows.some(
    (r) =>
      (r.obj.objFlags & OBJ_FLAG_FRUSTUM_CULLED) === 0 ||
      worldAabbIntersectsFrustum(
        r.obj.world,
        r.obj.offset,
        r.obj.localBoundsMin,
        r.obj.localBoundsMax,
        ctx.frustum,
      ),
  );

  const clDraw = ctx.rows
    .map((r) => ctx.clDrawsByObj.get(r.objectId))
    .find((d): d is ClusterLodPreparedInstanceDraw => d !== undefined);
  const routing = ctx.input.routingPixels;
  const hadFallbackPixels = ctx.rows.some(
    (r) => (routing?.fallbackPixelsByObjectId.get(r.objectId) ?? 0) > 0,
  );
  const isClusterQueue = ctx.rows.every((r) => r.obj.queue === CLUSTER_LOD_OPAQUE_QUEUE);
  const failedCluster = ctx.rows.some(
    (r) =>
      ctx.failedClusterIds.has(r.objectId) ||
      ctx.gpuClusterLookup.get(r.objectId)?.overflowed === true ||
      ctx.clDrawsByObj.get(r.objectId)?.fallbackOnly === true,
  );

  const pathDecision = classifyObjectPathAndReason({
    rows: ctx.rows,
    hasCluster,
    isClusterQueue,
    clDraw,
    failedCluster,
    hadFallbackPixels,
    inMainFrustum,
    deferredPath: ctx.input.deferredPath,
    requestedClusterLod: ctx.input.requestedClusterLod,
    activeVb: ctx.activeVb,
    vbDowngrade: ctx.vbDowngrade,
    ordinaryReason: prov?.ordinaryReason,
    clController: ctx.input.clusterLodController,
  });

  const builtDraws = buildObjectDrawRecords(
    ctx,
    clDraw !== undefined,
    inMainFrustum,
    pathDecision.resolvedPath,
  );
  const drawRecords = builtDraws.records;
  const submittedTriangles = drawRecords.reduce((s, d) => s + d.triangleCount, 0);
  const visiblePixels =
    routing !== undefined
      ? ctx.rows.reduce((s, r) => s + (routing.pixelsByObjectId.get(r.objectId) ?? 0), 0)
      : undefined;
  const frontSurfaceOverdrawPixels =
    routing?.overdrawPixelsByObjectId !== undefined
      ? ctx.rows.reduce((s, r) => s + (routing.overdrawPixelsByObjectId?.get(r.objectId) ?? 0), 0)
      : undefined;

  return {
    objectKey: ctx.objectKey,
    entityId: prov?.entityId,
    name: prov?.name,
    category,
    assetId,
    resourceKey,
    gpuAllocationKey,
    sourceDownloadKey,
    assetRevision,
    hasClusterPayload: hasCluster,
    downloadedSourceBytes: bytes.downloadedSourceBytes,
    decodedOrGeneratedBytes: bytes.decodedOrGeneratedBytes,
    gpuAllocatedBytes,
    transientInFlightPeakBytes: bytes.transientInFlightPeakBytes,
    fileBytes: bytes.fileBytes,
    residentBytes: gpuAllocatedBytes,
    sourceTriangles,
    residentTriangles,
    submeshCount: Math.max(ctx.rows.length, first.mesh.submeshes.length),
    requestedPath: ctx.requestedPath,
    actualPath: pathDecision.actualPath,
    resolvedGeometryPath: pathDecision.resolvedPath,
    inMainFrustum,
    choiceBasis: pathDecision.choiceBasis,
    reason: pathDecision.reason,
    cost: {
      counterSource: builtDraws.counterSource,
      drawRecordCount: drawRecords.length,
      submittedTriangles,
      indexCopyBytes: builtDraws.indexCopyBytes,
      visiblePixels,
      ...(frontSurfaceOverdrawPixels !== undefined ? { frontSurfaceOverdrawPixels } : {}),
    },
    drawRecords,
  };
}

function resolveLanePathPair(
  deferredPath: boolean,
  activeVb: boolean,
): {
  readonly clusterResolved: SceneGeometryResolvedPath;
  readonly ordinaryResolved: SceneGeometryResolvedPath;
} {
  if (!deferredPath) {
    return { clusterResolved: 'cluster-lod-forward', ordinaryResolved: 'ordinary-forward' };
  }
  return activeVb
    ? { clusterResolved: 'cluster-lod-vb', ordinaryResolved: 'ordinary-vb' }
    : { clusterResolved: 'cluster-lod-gbuffer', ordinaryResolved: 'ordinary-gbuffer' };
}

function toActualForVisibility(
  resolvedPath: SceneGeometryResolvedPath,
  inMainFrustum: boolean,
): SceneGeometryActualPath {
  return inMainFrustum ? resolvedPath : 'culled';
}

function classifyObjectPathAndReason(args: {
  readonly rows: readonly SubmeshRowEntry[];
  readonly hasCluster: boolean;
  readonly isClusterQueue: boolean;
  readonly clDraw: ClusterLodPreparedInstanceDraw | undefined;
  readonly failedCluster: boolean;
  readonly hadFallbackPixels: boolean;
  readonly inMainFrustum: boolean;
  readonly deferredPath: boolean;
  readonly requestedClusterLod: boolean;
  readonly activeVb: boolean;
  readonly vbDowngrade: string;
  readonly ordinaryReason: string | undefined;
  readonly clController: ClusterLodController;
}): {
  readonly resolvedPath: SceneGeometryResolvedPath;
  readonly actualPath: SceneGeometryActualPath;
  readonly choiceBasis: string;
  readonly reason: string;
} {
  const { clusterResolved, ordinaryResolved } = resolveLanePathPair(
    args.deferredPath,
    args.activeVb,
  );
  if (args.failedCluster || args.clDraw?.fallbackOnly === true || args.hadFallbackPixels) {
    return {
      resolvedPath: 'fallback-ordinary',
      actualPath: toActualForVisibility('fallback-ordinary', args.inMainFrustum),
      choiceBasis: 'cluster-lod-runtime-fallback',
      reason: joinReasons('output-capacity-or-batch-fallback', args.vbDowngrade),
    };
  }
  if (args.hasCluster && args.requestedClusterLod && args.isClusterQueue) {
    return {
      resolvedPath: clusterResolved,
      actualPath: toActualForVisibility(clusterResolved, args.inMainFrustum),
      choiceBasis: args.inMainFrustum ? 'cluster-lod-admitted' : 'cluster-lod-frustum-culled',
      reason: args.vbDowngrade,
    };
  }
  const ordinaryActual = toActualForVisibility(ordinaryResolved, args.inMainFrustum);
  if (!args.requestedClusterLod) {
    return {
      resolvedPath: ordinaryResolved,
      actualPath: ordinaryActual,
      choiceBasis: 'profile-cluster-lod-disabled',
      reason: joinReasons('profile-cluster-lod-disabled', args.vbDowngrade),
    };
  }
  const structural = describeStructuralOrdinaryDisqualifier(
    args.rows,
    args.clController,
    args.ordinaryReason,
  );
  if (structural !== undefined) {
    return {
      resolvedPath: ordinaryResolved,
      actualPath: ordinaryActual,
      choiceBasis: 'cluster-lod-admission-rejected',
      reason: joinReasons(structural, args.vbDowngrade),
    };
  }
  const declared = args.ordinaryReason?.trim() ?? '';
  return {
    resolvedPath: ordinaryResolved,
    actualPath: ordinaryActual,
    choiceBasis: declared.length > 0 ? 'ordinary-asset-retained' : 'ordinary-mesh-unexplained',
    reason: declared.length > 0 ? joinReasons(declared, args.vbDowngrade) : '',
  };
}

function appendSingleRowClusterDrawRecords(
  ctx: BuildSingleObjectContext,
  row: SubmeshRowEntry,
  clDraw: ClusterLodPreparedInstanceDraw,
  gpuHit: CorrelatedGpuClusterDraw | undefined,
  resolvedPath: SceneGeometryResolvedPath,
  records: SceneGeometryDrawRecord[],
): { readonly indexCopyBytes: number; readonly isGpuReadback: boolean } {
  const vbRd = ctx.vbClusterDraws.get(clDraw.sceneRow);
  const visPx =
    ctx.input.routingPixels !== undefined
      ? (ctx.input.routingPixels.pixelsByObjectId.get(clDraw.objectId) ?? 0)
      : undefined;
  const subIdx = row.prov?.submeshIndex ?? clDraw.submeshIndex ?? row.obj.submeshStart;
  const matSlot = row.prov?.materialSlot ?? clDraw.materialSlot ?? subIdx;
  const { clusterResolved } = resolveLanePathPair(ctx.input.deferredPath, ctx.activeVb);

  if (gpuHit !== undefined) {
    if (!gpuHit.overflowed || gpuHit.simultaneousSelectedAndFallback) {
      records.push({
        objectId: clDraw.objectId,
        sceneRow: clDraw.sceneRow,
        submeshIndex: subIdx,
        materialSlot: matSlot,
        materialSlotName: row.prov?.materialSlotName,
        materialId: clDraw.materialId,
        actualPath: clusterResolved,
        drawKind: 'cluster-selected-indirect',
        drawRowIndex: vbRd?.drawRowIndex,
        batchKey: gpuHit.batchKey,
        batchSlot: gpuHit.batchSlot,
        indirectByteOffset: clDraw.selectedDrawByteOffset,
        triangleCount: gpuHit.selectedTriangles,
        counterSource: 'gpu-readback',
        visiblePixels: visPx,
      });
    }
    if (gpuHit.overflowed) {
      records.push({
        objectId: clDraw.objectId,
        sceneRow: clDraw.sceneRow,
        submeshIndex: subIdx,
        materialSlot: matSlot,
        materialSlotName: row.prov?.materialSlotName,
        materialId: clDraw.materialId,
        actualPath: 'fallback-ordinary',
        drawKind: 'cluster-fallback-indirect',
        drawRowIndex: vbRd?.drawRowIndex,
        batchKey: gpuHit.batchKey,
        batchSlot: gpuHit.batchSlot,
        indirectByteOffset: clDraw.fallbackDrawByteOffset,
        triangleCount: gpuHit.fallbackTriangles,
        counterSource: 'gpu-readback',
        visiblePixels: gpuHit.simultaneousSelectedAndFallback ? 0 : visPx,
      });
    }
    return { indexCopyBytes: gpuHit.selectedIndexBytes, isGpuReadback: true };
  }

  const est = estimateClusterTrianglesWithoutGpuReadback(
    clDraw,
    ctx.input.clusterLodMainPlan,
    ctx.input.clusterLodDiagnostics,
  );
  const batchSlot = Math.floor(clDraw.selectedDrawByteOffset / CLUSTER_LOD_DRAW_PAIR_BYTES);
  records.push({
    objectId: clDraw.objectId,
    sceneRow: clDraw.sceneRow,
    submeshIndex: subIdx,
    materialSlot: matSlot,
    materialSlotName: row.prov?.materialSlotName,
    materialId: clDraw.materialId,
    actualPath: est.overflowed ? 'fallback-ordinary' : resolvedPath,
    drawKind: est.overflowed ? 'cluster-fallback-indirect' : 'cluster-selected-indirect',
    drawRowIndex: vbRd?.drawRowIndex,
    batchKey: clDraw.batchKey,
    batchSlot,
    indirectByteOffset: est.overflowed
      ? clDraw.fallbackDrawByteOffset
      : clDraw.selectedDrawByteOffset,
    triangleCount: est.triangles,
    counterSource: 'cpu-estimate',
    visiblePixels: visPx,
  });
  return { indexCopyBytes: est.indexCopyBytes, isGpuReadback: false };
}

function buildClusterObjectDrawRecords(
  ctx: BuildSingleObjectContext,
  resolvedPath: SceneGeometryResolvedPath,
): {
  readonly records: SceneGeometryDrawRecord[];
  readonly indexCopyBytes: number;
  readonly counterSource: SceneGeometryCounterSource;
} {
  const records: SceneGeometryDrawRecord[] = [];
  let indexCopyBytes = 0;
  let allGpu = true;
  let anyRow = false;
  for (const row of ctx.rows) {
    const clDraw = ctx.clDrawsByObj.get(row.objectId);
    if (clDraw === undefined) continue;
    anyRow = true;
    const gpuHit = ctx.gpuClusterLookup.get(row.objectId);
    const step = appendSingleRowClusterDrawRecords(ctx, row, clDraw, gpuHit, resolvedPath, records);
    indexCopyBytes += step.indexCopyBytes;
    if (!step.isGpuReadback) allGpu = false;
  }
  return {
    records,
    indexCopyBytes,
    counterSource: anyRow && allGpu ? 'gpu-readback' : 'cpu-estimate',
  };
}

function buildObjectDrawRecords(
  ctx: BuildSingleObjectContext,
  hasClusterDraws: boolean,
  inMainFrustum: boolean,
  resolvedPath: SceneGeometryResolvedPath,
): {
  readonly records: SceneGeometryDrawRecord[];
  readonly indexCopyBytes: number;
  readonly counterSource: SceneGeometryCounterSource;
} {
  if (!inMainFrustum) {
    return { records: [], indexCopyBytes: 0, counterSource: ctx.defaultCounterSource };
  }
  if (hasClusterDraws) {
    return buildClusterObjectDrawRecords(ctx, resolvedPath);
  }

  const routing = ctx.input.routingPixels;
  const directDraws = ctx.input.directRowMainDrawsBySceneRow;
  const hasVbPlan = ctx.input.visibilityBufferPlan?.active === true;
  const out: SceneGeometryDrawRecord[] = [];

  for (let i = 0; i < ctx.rows.length; i++) {
    const r = ctx.rows[i] as SubmeshRowEntry;
    const rowInFrustum =
      (r.obj.objFlags & OBJ_FLAG_FRUSTUM_CULLED) === 0 ||
      worldAabbIntersectsFrustum(
        r.obj.world,
        r.obj.offset,
        r.obj.localBoundsMin,
        r.obj.localBoundsMax,
        ctx.frustum,
      );
    if (!rowInFrustum) continue;

    const vbDraw = hasVbPlan ? ctx.vbOrdinaryDraws.get(r.sceneRow) : undefined;
    const directDraw = !hasVbPlan ? directDraws?.get(r.sceneRow) : undefined;
    let triangleCount: number;
    let rowSource: SceneGeometryCounterSource;
    if (vbDraw !== undefined) {
      const elem = vbDraw.indexKind !== 0 ? vbDraw.indexCount : vbDraw.vertexCount;
      triangleCount = Math.floor(Math.max(0, elem) / 3);
      rowSource = 'actual-draw-command';
    } else if (directDraw !== undefined) {
      triangleCount = Math.floor((directDraw.indexCount * directDraw.instanceCount) / 3);
      rowSource = 'actual-draw-command';
    } else {
      triangleCount = computeSubmeshSourceTriangles(r.mesh, r.obj.submeshStart);
      rowSource = 'cpu-estimate';
    }

    out.push({
      objectId: r.objectId,
      sceneRow: r.sceneRow,
      submeshIndex: r.prov?.submeshIndex ?? r.obj.submeshStart,
      materialSlot: r.prov?.materialSlot ?? r.obj.submeshStart,
      materialSlotName: r.prov?.materialSlotName,
      materialId: r.obj.materialId,
      actualPath: resolvedPath,
      drawKind: ctx.activeVb ? 'vb-draw-row' : 'ordinary-direct',
      drawRowIndex: vbDraw?.drawRowIndex,
      indirectByteOffset: directDraw?.byteOffset,
      triangleCount,
      counterSource: rowSource,
      visiblePixels:
        routing !== undefined ? (routing.pixelsByObjectId.get(r.objectId) ?? 0) : undefined,
    });
  }

  const allActual = out.length > 0 && out.every((d) => d.counterSource === 'actual-draw-command');
  return {
    records: out,
    indexCopyBytes: 0,
    counterSource: allActual ? 'actual-draw-command' : 'cpu-estimate',
  };
}

interface CategoryMutableTally {
  downloadedBytesKnown: number;
  hasUnknownDownloaded: boolean;
  decodedBytesKnown: number;
  hasUnknownDecoded: boolean;
  gpuAllocatedBytes: number;
  transientBytesKnown: number;
  hasUnknownTransient: boolean;
  fileBytes: number;
  residentBytes: number;
  objects: number;
  expandedSourceTriangles: number;
  activeObjects: number;
  culledObjects: number;
  drawRecords: number;
  submittedTriangles: number;
  visiblePixels: number;
}

interface InventoryAccumulator {
  readonly uniqueMap: Map<string, SceneGeometryUniqueAssetRecord>;
  readonly seenGpuAllocs: Set<string>;
  readonly seenDownloadKeys: Set<string>;
  readonly catAssets: Map<string, Set<string>>;
  readonly catGpuAllocs: Map<string, Set<string>>;
  readonly catDownloadKeys: Map<string, Set<string>>;
  readonly catMut: Map<string, CategoryMutableTally>;
  readonly byActualPathDraws: Map<string, { objects: number; draws: number; triangles: number }>;
  readonly byActualPathPixels: Map<string, number>;
  clusterObjects: number;
  ordinaryObjects: number;
  clusterExpandedTriangles: number;
  ordinaryExpandedTriangles: number;
  clusterResidentTriangles: number;
  ordinaryResidentTriangles: number;
  activeObjects: number;
  culledObjects: number;
  clusterDrawRecords: number;
  ordinaryDrawRecords: number;
  fallbackDrawRecords: number;
  clusterSubmittedTriangles: number;
  ordinarySubmittedTriangles: number;
  fallbackSubmittedTriangles: number;
  indexCopyBytes: number;
  allCounterSourcesActualOrGpu: boolean;
  anyGpuReadback: boolean;
}

function getOrCreateCategoryTally(
  acc: InventoryAccumulator,
  category: string,
): CategoryMutableTally {
  const existing = acc.catMut.get(category);
  if (existing !== undefined) return existing;
  const fresh: CategoryMutableTally = {
    downloadedBytesKnown: 0,
    hasUnknownDownloaded: false,
    decodedBytesKnown: 0,
    hasUnknownDecoded: false,
    gpuAllocatedBytes: 0,
    transientBytesKnown: 0,
    hasUnknownTransient: false,
    fileBytes: 0,
    residentBytes: 0,
    objects: 0,
    expandedSourceTriangles: 0,
    activeObjects: 0,
    culledObjects: 0,
    drawRecords: 0,
    submittedTriangles: 0,
    visiblePixels: 0,
  };
  acc.catMut.set(category, fresh);
  acc.catAssets.set(category, new Set());
  acc.catGpuAllocs.set(category, new Set());
  acc.catDownloadKeys.set(category, new Set());
  return fresh;
}

function makeAssetDedupKey(o: SceneGeometryObjectRecord): string {
  return `${o.resourceKey}@@rev:${o.assetRevision}@@gpu:${o.gpuAllocationKey}`;
}

function recordUniqueAssetAndExpanded(
  acc: InventoryAccumulator,
  o: SceneGeometryObjectRecord,
  cm: CategoryMutableTally,
): void {
  const dedupKey = makeAssetDedupKey(o);
  const catAssetSet = acc.catAssets.get(o.category) as Set<string>;
  const catGpuSet = acc.catGpuAllocs.get(o.category) as Set<string>;
  const catDlSet = acc.catDownloadKeys.get(o.category) as Set<string>;

  if (!catAssetSet.has(dedupKey)) {
    catAssetSet.add(dedupKey);
    if (o.decodedOrGeneratedBytes === 'unknown') cm.hasUnknownDecoded = true;
    else cm.decodedBytesKnown += o.decodedOrGeneratedBytes;
    if (o.transientInFlightPeakBytes === 'unknown') cm.hasUnknownTransient = true;
    else cm.transientBytesKnown += o.transientInFlightPeakBytes;
  }
  if (!catGpuSet.has(o.gpuAllocationKey)) {
    catGpuSet.add(o.gpuAllocationKey);
    cm.gpuAllocatedBytes += o.gpuAllocatedBytes;
    cm.residentBytes += o.residentBytes;
  }
  if (!catDlSet.has(o.sourceDownloadKey)) {
    catDlSet.add(o.sourceDownloadKey);
    if (o.downloadedSourceBytes === 'unknown') cm.hasUnknownDownloaded = true;
    else {
      cm.downloadedBytesKnown += o.downloadedSourceBytes;
      cm.fileBytes += o.downloadedSourceBytes;
    }
  }

  const existingAsset = acc.uniqueMap.get(dedupKey);
  if (existingAsset === undefined) {
    const countGpu = !acc.seenGpuAllocs.has(o.gpuAllocationKey);
    acc.seenGpuAllocs.add(o.gpuAllocationKey);
    const countDl = !acc.seenDownloadKeys.has(o.sourceDownloadKey);
    acc.seenDownloadKeys.add(o.sourceDownloadKey);
    acc.uniqueMap.set(dedupKey, {
      resourceKey: o.resourceKey,
      gpuAllocationKey: o.gpuAllocationKey,
      sourceDownloadKey: o.sourceDownloadKey,
      assetId: o.assetId,
      assetRevision: o.assetRevision,
      category: o.category,
      hasClusterPayload: o.hasClusterPayload,
      instanceCount: 1,
      sourceTrianglesPerInstance: o.sourceTriangles,
      downloadedSourceBytes:
        o.downloadedSourceBytes === 'unknown' ? 'unknown' : countDl ? o.downloadedSourceBytes : 0,
      decodedOrGeneratedBytes: o.decodedOrGeneratedBytes,
      gpuAllocatedBytes: countGpu ? o.gpuAllocatedBytes : 0,
      transientInFlightPeakBytes: o.transientInFlightPeakBytes,
      fileBytes: countDl ? o.fileBytes : 0,
      residentBytes: countGpu ? o.residentBytes : 0,
    });
  } else {
    acc.uniqueMap.set(dedupKey, {
      ...existingAsset,
      instanceCount: existingAsset.instanceCount + 1,
    });
  }

  cm.objects += 1;
  cm.expandedSourceTriangles += o.sourceTriangles;
  const objResidentTris = o.residentTriangles ?? o.sourceTriangles;
  if (o.hasClusterPayload) {
    acc.clusterObjects += 1;
    acc.clusterExpandedTriangles += o.sourceTriangles;
    acc.clusterResidentTriangles += objResidentTris;
  } else {
    acc.ordinaryObjects += 1;
    acc.ordinaryExpandedTriangles += o.sourceTriangles;
    acc.ordinaryResidentTriangles += objResidentTris;
  }
}

function recordSubmittedDrawsAndPixels(
  acc: InventoryAccumulator,
  o: SceneGeometryObjectRecord,
  cm: CategoryMutableTally,
): void {
  if (o.actualPath === 'culled') {
    acc.culledObjects += 1;
    cm.culledObjects += 1;
  } else {
    acc.activeObjects += 1;
    cm.activeObjects += 1;
  }
  cm.drawRecords += o.cost.drawRecordCount;
  cm.submittedTriangles += o.cost.submittedTriangles;
  cm.visiblePixels += o.cost.visiblePixels ?? 0;
  acc.indexCopyBytes += o.cost.indexCopyBytes;

  const objSlot = acc.byActualPathDraws.get(o.actualPath) ?? {
    objects: 0,
    draws: 0,
    triangles: 0,
  };
  objSlot.objects += 1;
  acc.byActualPathDraws.set(o.actualPath, objSlot);

  for (const d of o.drawRecords) {
    if (d.counterSource === 'gpu-readback') acc.anyGpuReadback = true;
    if (d.counterSource !== 'gpu-readback' && d.counterSource !== 'actual-draw-command') {
      acc.allCounterSourcesActualOrGpu = false;
    }
    const dSlot = acc.byActualPathDraws.get(d.actualPath) ?? {
      objects: 0,
      draws: 0,
      triangles: 0,
    };
    dSlot.draws += 1;
    dSlot.triangles += d.triangleCount;
    acc.byActualPathDraws.set(d.actualPath, dSlot);

    if (d.actualPath.startsWith('cluster-lod-')) {
      acc.clusterDrawRecords += 1;
      acc.clusterSubmittedTriangles += d.triangleCount;
    } else if (d.actualPath === 'fallback-ordinary') {
      acc.fallbackDrawRecords += 1;
      acc.fallbackSubmittedTriangles += d.triangleCount;
    } else {
      acc.ordinaryDrawRecords += 1;
      acc.ordinarySubmittedTriangles += d.triangleCount;
    }
  }

  if (o.actualPath !== 'culled' && o.cost.visiblePixels !== undefined) {
    acc.byActualPathPixels.set(
      o.actualPath,
      (acc.byActualPathPixels.get(o.actualPath) ?? 0) + o.cost.visiblePixels,
    );
  }
}

function summarizeUniqueAssets(
  uniqueMap: ReadonlyMap<string, SceneGeometryUniqueAssetRecord>,
  input: BuildSceneGeometryInventoryInput,
): SceneGeometryAssetDimensionSummary {
  const assetsArr = [...uniqueMap.values()];
  let clusterAssets = 0;
  let ordinaryAssets = 0;
  let clusterFileBytes = 0;
  let ordinaryFileBytes = 0;
  let clusterResidentBytes = 0;
  let ordinaryResidentBytes = 0;
  let dlKnown = 0;
  let dlUnknown = false;
  let decKnown = 0;
  let decUnknown = false;
  let trKnown = 0;
  let trUnknown = false;

  for (const a of assetsArr) {
    if (a.downloadedSourceBytes === 'unknown') dlUnknown = true;
    else dlKnown += a.downloadedSourceBytes;
    if (a.decodedOrGeneratedBytes === 'unknown') decUnknown = true;
    else decKnown += a.decodedOrGeneratedBytes;
    if (a.transientInFlightPeakBytes === 'unknown') trUnknown = true;
    else trKnown += a.transientInFlightPeakBytes;

    if (a.hasClusterPayload) {
      clusterAssets++;
      clusterFileBytes += a.fileBytes;
      clusterResidentBytes += a.residentBytes;
    } else {
      ordinaryAssets++;
      ordinaryFileBytes += a.fileBytes;
      ordinaryResidentBytes += a.residentBytes;
    }
  }
  const dynamicClusterBatchGpuBytes = input.clusterLodDiagnostics?.activeDynamicBufferBytes ?? 0;
  const sceneTransient = input.transientInFlightPeakBytes;
  const totalTransientInFlightPeakBytes: SceneGeometryByteAmount =
    sceneTransient !== undefined ? sceneTransient : trUnknown ? 'unknown' : trKnown;

  return {
    totalAssets: assetsArr.length,
    clusterAssets,
    ordinaryAssets,
    totalDownloadedSourceBytes: dlUnknown ? 'unknown' : dlKnown,
    totalDecodedOrGeneratedBytes: decUnknown ? 'unknown' : decKnown,
    totalGpuAllocatedBytes:
      clusterResidentBytes + ordinaryResidentBytes + dynamicClusterBatchGpuBytes,
    dynamicClusterBatchGpuBytes,
    totalTransientInFlightPeakBytes,
    totalFileBytes: clusterFileBytes + ordinaryFileBytes,
    clusterFileBytes,
    ordinaryFileBytes,
    totalResidentBytes: clusterResidentBytes + ordinaryResidentBytes,
    clusterResidentBytes,
    ordinaryResidentBytes,
    assets: assetsArr,
  };
}

function expectedRoutingPathMask(actualPath: SceneGeometryActualPath): number {
  switch (actualPath) {
    case 'cluster-lod-gbuffer':
      return 1 << GEOMETRY_ROUTING_PATH_CLUSTER_GBUFFER;
    case 'cluster-lod-vb':
      return 1 << GEOMETRY_ROUTING_PATH_CLUSTER_VB;
    case 'cluster-lod-forward':
      return 1 << GEOMETRY_ROUTING_PATH_CLUSTER_FORWARD;
    case 'ordinary-gbuffer':
      return 1 << GEOMETRY_ROUTING_PATH_ORDINARY_GBUFFER;
    case 'ordinary-vb':
      return 1 << GEOMETRY_ROUTING_PATH_ORDINARY_VB;
    case 'ordinary-forward':
      return 1 << GEOMETRY_ROUTING_PATH_ORDINARY_FORWARD;
    case 'fallback-ordinary':
      return 1 << GEOMETRY_ROUTING_PATH_FALLBACK_ORDINARY;
    case 'culled':
      return 0;
  }
}

function summarizeVisiblePixels(
  input: BuildSceneGeometryInventoryInput,
  objects: readonly SceneGeometryObjectRecord[],
  byActualPathPixels: ReadonlyMap<string, number>,
): SceneGeometryVisiblePixelDimensionSummary {
  const receiptUnavailable = input.receiptIdentity?.status === 'unavailable';
  const routing = receiptUnavailable ? undefined : input.routingPixels;
  const totalVpPixels = Math.max(0, Math.trunc(input.width) * Math.trunc(input.height));
  if (routing === undefined) {
    return {
      available: false,
      counterSource: 'unavailable',
      width: input.width,
      height: input.height,
      totalViewportPixels: totalVpPixels,
      skyPixels: 0,
      skyRatio: 0,
      geometryPixels: 0,
      geometryRatio: 0,
      unattributedGeometryPixels: 0,
      culledObjectPixels: 0,
      mainPassDepthVerified: false,
      mainDepthUnmatchedPixels: 0,
      mainPassOmittedPixels: 0,
      frontSurfaceOverdrawPixels: 0,
      maxPixelHitCount: 0,
      conflictingAttributionPixels: 0,
      byActualPath: {},
    };
  }

  let activeGeomPixels = 0;
  let culledObjectPixels = 0;
  let conflictingAttributionPixels = 0;
  const knownObjectIds = new Set<number>();

  for (const o of objects) {
    const objPix = o.cost.visiblePixels ?? 0;
    if (o.actualPath === 'culled') {
      culledObjectPixels += objPix;
    } else {
      activeGeomPixels += objPix;
    }
    const allowedMask = expectedRoutingPathMask(o.actualPath);
    for (const d of o.drawRecords) {
      knownObjectIds.add(d.objectId);
      const seenMask = routing.pathMaskByObjectId?.get(d.objectId) ?? 0;
      if ((seenMask & ~allowedMask) !== 0) {
        conflictingAttributionPixels += routing.pixelsByObjectId.get(d.objectId) ?? 0;
      }
    }
  }

  let unknownIdPixels = 0;
  for (const [objId, pxCount] of routing.pixelsByObjectId) {
    if (!knownObjectIds.has(objId) && pxCount > 0) {
      unknownIdPixels += pxCount;
    }
  }
  // Subtract culled objects that have empty drawRecords so we classify them cleanly in culledObjectPixels
  const unattributedFromUnknown = Math.max(0, unknownIdPixels - culledObjectPixels);
  const mainDepthUnmatchedPixels = routing.mainDepthUnmatchedPixels ?? 0;
  const unattributedGeometryPixels = Math.max(
    unattributedFromUnknown + mainDepthUnmatchedPixels,
    Math.max(0, routing.totalPixels - routing.skyPixels - activeGeomPixels - culledObjectPixels),
  );
  const denom = routing.totalPixels > 0 ? routing.totalPixels : 0;

  return {
    available: true,
    counterSource: 'gpu-readback',
    width: routing.width,
    height: routing.height,
    totalViewportPixels: routing.totalPixels,
    skyPixels: routing.skyPixels,
    skyRatio: denom > 0 ? routing.skyPixels / denom : 0,
    geometryPixels: activeGeomPixels,
    geometryRatio: denom > 0 ? activeGeomPixels / denom : 0,
    unattributedGeometryPixels,
    culledObjectPixels,
    mainPassDepthVerified: routing.mainPassDepthVerified === true,
    mainDepthUnmatchedPixels,
    mainPassOmittedPixels: routing.mainPassOmittedPixels ?? 0,
    frontSurfaceOverdrawPixels: routing.frontSurfaceOverdrawPixels ?? 0,
    maxPixelHitCount: routing.maxPixelHitCount ?? 0,
    conflictingAttributionPixels,
    byActualPath: Object.fromEntries(byActualPathPixels),
  };
}

function summarizeCategories(
  acc: InventoryAccumulator,
): Record<string, SceneGeometryCategorySummary> {
  const out: Record<string, SceneGeometryCategorySummary> = {};
  for (const [cat, m] of acc.catMut) {
    out[cat] = {
      uniqueAssets: acc.catAssets.get(cat)?.size ?? 0,
      downloadedSourceBytes: m.hasUnknownDownloaded ? 'unknown' : m.downloadedBytesKnown,
      decodedOrGeneratedBytes: m.hasUnknownDecoded ? 'unknown' : m.decodedBytesKnown,
      gpuAllocatedBytes: m.gpuAllocatedBytes,
      transientInFlightPeakBytes: m.hasUnknownTransient ? 'unknown' : m.transientBytesKnown,
      fileBytes: m.fileBytes,
      residentBytes: m.residentBytes,
      objects: m.objects,
      expandedSourceTriangles: m.expandedSourceTriangles,
      activeObjects: m.activeObjects,
      culledObjects: m.culledObjects,
      drawRecords: m.drawRecords,
      submittedTriangles: m.submittedTriangles,
      visiblePixels: m.visiblePixels,
    };
  }
  return out;
}

function assembleInventorySummary(
  input: BuildSceneGeometryInventoryInput,
  objects: readonly SceneGeometryObjectRecord[],
  activeVb: boolean,
  vbDowngrade: string,
  defaultCounterSource: SceneGeometryCounterSource,
): SceneGeometryInventory {
  const acc: InventoryAccumulator = {
    uniqueMap: new Map(),
    seenGpuAllocs: new Set(),
    seenDownloadKeys: new Set(),
    catAssets: new Map(),
    catGpuAllocs: new Map(),
    catDownloadKeys: new Map(),
    catMut: new Map(),
    byActualPathDraws: new Map(),
    byActualPathPixels: new Map(),
    clusterObjects: 0,
    ordinaryObjects: 0,
    clusterExpandedTriangles: 0,
    ordinaryExpandedTriangles: 0,
    clusterResidentTriangles: 0,
    ordinaryResidentTriangles: 0,
    activeObjects: 0,
    culledObjects: 0,
    clusterDrawRecords: 0,
    ordinaryDrawRecords: 0,
    fallbackDrawRecords: 0,
    clusterSubmittedTriangles: 0,
    ordinarySubmittedTriangles: 0,
    fallbackSubmittedTriangles: 0,
    indexCopyBytes: 0,
    allCounterSourcesActualOrGpu: true,
    anyGpuReadback: input.clusterLodGpuReadback !== undefined,
  };

  for (const o of objects) {
    const cm = getOrCreateCategoryTally(acc, o.category);
    recordUniqueAssetAndExpanded(acc, o, cm);
    recordSubmittedDrawsAndPixels(acc, o, cm);
  }

  const totalObjects = objects.length;
  const expandedSourceTriangles = acc.clusterExpandedTriangles + acc.ordinaryExpandedTriangles;
  const totalDrawRecords =
    acc.clusterDrawRecords + acc.ordinaryDrawRecords + acc.fallbackDrawRecords;
  const summarySource: SceneGeometryCounterSource =
    defaultCounterSource === 'unknown'
      ? 'unknown'
      : totalDrawRecords > 0 && acc.allCounterSourcesActualOrGpu
        ? acc.anyGpuReadback
          ? 'gpu-readback'
          : 'actual-draw-command'
        : defaultCounterSource;

  return {
    ...(input.receiptIdentity !== undefined ? { receiptIdentity: input.receiptIdentity } : {}),
    width: input.width,
    height: input.height,
    requestedRenderPath: input.deferredPath ? 'deferred' : 'forward',
    requestedClusterLod: input.requestedClusterLod,
    requestedVisibilityBuffer: input.requestedVisibilityBuffer,
    activeVisibilityBuffer: activeVb,
    visibilityBufferRejectionReason: vbDowngrade || undefined,
    ...(() => {
      const trig =
        input.requestedVisibilityBuffer && !activeVb
          ? input.visibilityBufferDiagnostics?.trigger
          : undefined;
      if (trig === undefined) return {};
      const trigObj = input.resolveObject(trig.objectId);
      const trigProv =
        trigObj !== undefined ? input.resolveObjectProvenance?.(trig.objectId, trigObj) : undefined;
      return {
        visibilityBufferFallbackTrigger: {
          objectId: trig.objectId,
          objectKey: trigProv?.objectKey ?? `object:${trig.objectId}`,
          ...(trigProv?.entityId !== undefined ? { entityId: trigProv.entityId } : {}),
          ...(trigProv?.name !== undefined ? { name: trigProv.name } : {}),
          submeshIndex: trigProv?.submeshIndex ?? trig.submeshIndex,
          materialSlot: trigProv?.materialSlot ?? trig.submeshIndex,
          materialId: trig.materialId,
          ...(input.visibilityBufferDiagnostics?.firstFailingStage !== undefined
            ? { stage: input.visibilityBufferDiagnostics.firstFailingStage }
            : {}),
          ...(input.visibilityBufferDiagnostics?.reason !== undefined
            ? { reason: input.visibilityBufferDiagnostics.reason }
            : {}),
          ...(input.visibilityBufferDiagnostics?.detail !== undefined
            ? { detail: input.visibilityBufferDiagnostics.detail }
            : {}),
        },
      };
    })(),
    uniqueAssets: summarizeUniqueAssets(acc.uniqueMap, input),
    expandedSource: {
      totalObjects,
      clusterObjects: acc.clusterObjects,
      ordinaryObjects: acc.ordinaryObjects,
      expandedSourceTriangles,
      clusterExpandedTriangles: acc.clusterExpandedTriangles,
      ordinaryExpandedTriangles: acc.ordinaryExpandedTriangles,
      expandedResidentTriangles: acc.clusterResidentTriangles + acc.ordinaryResidentTriangles,
      clusterResidentTriangles: acc.clusterResidentTriangles,
      ordinaryResidentTriangles: acc.ordinaryResidentTriangles,
      clusterObjectRatio: totalObjects > 0 ? acc.clusterObjects / totalObjects : 0,
      clusterTriangleRatio:
        expandedSourceTriangles > 0 ? acc.clusterExpandedTriangles / expandedSourceTriangles : 0,
    },
    submittedDraws: {
      counterSource: summarySource,
      activeObjects: acc.activeObjects,
      culledObjects: acc.culledObjects,
      drawRecordCount: totalDrawRecords,
      clusterDrawRecords: acc.clusterDrawRecords,
      ordinaryDrawRecords: acc.ordinaryDrawRecords,
      fallbackDrawRecords: acc.fallbackDrawRecords,
      submittedTriangles:
        acc.clusterSubmittedTriangles +
        acc.ordinarySubmittedTriangles +
        acc.fallbackSubmittedTriangles,
      clusterSubmittedTriangles: acc.clusterSubmittedTriangles,
      ordinarySubmittedTriangles: acc.ordinarySubmittedTriangles,
      fallbackSubmittedTriangles: acc.fallbackSubmittedTriangles,
      indexCopyBytes: acc.indexCopyBytes,
      byActualPath: Object.fromEntries(acc.byActualPathDraws),
    },
    visiblePixels: summarizeVisiblePixels(input, objects, acc.byActualPathPixels),
    byCategory: summarizeCategories(acc),
    objects,
  };
}

export type SceneGeometryValidationErrorCode =
  | 'empty-inventory'
  | 'stale-or-mismatched-receipt'
  | 'missing-scene-object'
  | 'unexpected-ghost-object'
  | 'missing-path-attribution'
  | 'missing-ordinary-reason'
  | 'missing-submitted-draw-record'
  | 'duplicate-selected-and-fallback-draw'
  | 'triangle-count-mismatch'
  | 'material-slot-mismatch'
  | 'visible-pixels-unavailable'
  | 'culled-object-has-visible-pixels'
  | 'conflicting-pixel-attribution'
  | 'main-pass-visibility-mismatch'
  | 'co-depth-overdraw-detected'
  | 'unattributed-geometry-pixels'
  | 'pixel-partition-mismatch'
  | 'sky-ordinary-conflation';

export interface SceneGeometryValidationFailure {
  readonly code: SceneGeometryValidationErrorCode;
  readonly objectKey?: string | undefined;
  readonly assetId?: string | undefined;
  readonly detail: string;
}

export interface SceneGeometryValidationOptions {
  readonly expectedObjectKeys?: Iterable<string> | undefined;
  readonly expectedMaterialSlotsByObjectKey?: ReadonlyMap<string, readonly number[]> | undefined;
  readonly expectedVisibleOrdinaryObjectKeys?: Iterable<string> | undefined;
  readonly requireVisiblePixels?: boolean | undefined;
  readonly requireMatchedReceipt?: boolean | undefined;
  readonly maxFrontSurfaceOverdrawPixels?: number | undefined;
}

export interface SceneGeometryValidationResult {
  readonly ok: boolean;
  readonly firstFailure?: SceneGeometryValidationFailure | undefined;
  readonly failures: readonly SceneGeometryValidationFailure[];
}

export function validateSceneGeometryInventory(
  inventory: SceneGeometryInventory,
  options?: SceneGeometryValidationOptions,
): SceneGeometryValidationResult {
  const failures: SceneGeometryValidationFailure[] = [];
  if (inventory.receiptIdentity?.status === 'unavailable') {
    if (options?.requireMatchedReceipt === true || options?.requireVisiblePixels === true) {
      failures.push({
        code: 'stale-or-mismatched-receipt',
        detail: `Receipt observation unavailable (${inventory.receiptIdentity.reason ?? 'stale-or-expired'}).`,
      });
    }
    return { ok: failures.length === 0, firstFailure: failures[0], failures };
  }

  if (inventory.objects.length === 0) {
    failures.push({
      code: 'empty-inventory',
      detail: 'Scene geometry inventory contains zero drawable objects.',
    });
  }

  validateExpectedObjectSet(inventory, options?.expectedObjectKeys, failures);
  for (const obj of inventory.objects) {
    validateSingleInventoryObject(obj, options?.expectedMaterialSlotsByObjectKey, failures);
  }
  validateFourTierSubmittedConsistency(inventory, failures);
  validateVisiblePixelPartition(inventory, options, failures);

  return {
    ok: failures.length === 0,
    firstFailure: failures[0],
    failures,
  };
}

function validateExpectedObjectSet(
  inventory: SceneGeometryInventory,
  expectedKeys: Iterable<string> | undefined,
  failures: SceneGeometryValidationFailure[],
): void {
  if (expectedKeys === undefined) return;
  const expected = new Set(expectedKeys);
  const actual = new Set<string>();
  for (const o of inventory.objects) {
    actual.add(o.objectKey);
    if (!expected.has(o.objectKey)) {
      failures.push({
        code: 'unexpected-ghost-object',
        objectKey: o.objectKey,
        assetId: o.assetId,
        detail: `Inventory contains ghost object '${o.objectKey}' (asset '${o.assetId}') absent from scene drawable set.`,
      });
    }
  }
  for (const key of expected) {
    if (!actual.has(key)) {
      failures.push({
        code: 'missing-scene-object',
        objectKey: key,
        detail: `Drawable scene object '${key}' is missing from frame geometry inventory.`,
      });
    }
  }
}

function validateSingleInventoryObject(
  obj: SceneGeometryObjectRecord,
  expectedSlotsByKey: ReadonlyMap<string, readonly number[]> | undefined,
  failures: SceneGeometryValidationFailure[],
): void {
  if (!obj.requestedPath || !obj.actualPath || !obj.choiceBasis.trim()) {
    failures.push({
      code: 'missing-path-attribution',
      objectKey: obj.objectKey,
      assetId: obj.assetId,
      detail: `Object '${obj.objectKey}' (asset '${obj.assetId}') is missing requestedPath, actualPath, or choiceBasis.`,
    });
  }

  const requiresReason =
    !obj.hasClusterPayload ||
    obj.resolvedGeometryPath.startsWith('ordinary-') ||
    obj.resolvedGeometryPath === 'fallback-ordinary' ||
    obj.resolvedGeometryPath !== obj.requestedPath;
  if (requiresReason && obj.reason.trim().length === 0) {
    failures.push({
      code: 'missing-ordinary-reason',
      objectKey: obj.objectKey,
      assetId: obj.assetId,
      detail: `Ordinary or downgraded object '${obj.objectKey}' (asset '${obj.assetId}', actualPath='${obj.actualPath}') has an empty reason.`,
    });
  }

  if (obj.actualPath === 'culled') {
    if ((obj.cost.visiblePixels ?? 0) > 0) {
      failures.push({
        code: 'culled-object-has-visible-pixels',
        objectKey: obj.objectKey,
        assetId: obj.assetId,
        detail: `Culled object '${obj.objectKey}' carries ${obj.cost.visiblePixels} visible pixels (stale or mismatched readback).`,
      });
    }
    return;
  }

  if (obj.drawRecords.length === 0) {
    failures.push({
      code: 'missing-submitted-draw-record',
      objectKey: obj.objectKey,
      assetId: obj.assetId,
      detail: `Active object '${obj.objectKey}' (actualPath='${obj.actualPath}') has zero drawRecords.`,
    });
    return;
  }

  const hasSel = obj.drawRecords.some((d) => d.drawKind === 'cluster-selected-indirect');
  const hasFb = obj.drawRecords.some((d) => d.drawKind === 'cluster-fallback-indirect');
  if (hasSel && hasFb) {
    failures.push({
      code: 'duplicate-selected-and-fallback-draw',
      objectKey: obj.objectKey,
      assetId: obj.assetId,
      detail: `Object '${obj.objectKey}' emitted non-zero selected and fallback indirect draws simultaneously.`,
    });
  }

  const drawTriSum = obj.drawRecords.reduce((s, d) => s + d.triangleCount, 0);
  if (drawTriSum !== obj.cost.submittedTriangles) {
    failures.push({
      code: 'triangle-count-mismatch',
      objectKey: obj.objectKey,
      assetId: obj.assetId,
      detail: `Object '${obj.objectKey}' drawRecords triangle sum (${drawTriSum}) != cost.submittedTriangles (${obj.cost.submittedTriangles}).`,
    });
  }

  const expectedSlots = expectedSlotsByKey?.get(obj.objectKey);
  if (expectedSlots !== undefined) {
    const actualSlots = obj.drawRecords.map((d) => d.materialSlot);
    const mismatch =
      actualSlots.length !== expectedSlots.length ||
      actualSlots.some((slot, idx) => slot !== expectedSlots[idx]);
    if (mismatch) {
      failures.push({
        code: 'material-slot-mismatch',
        objectKey: obj.objectKey,
        assetId: obj.assetId,
        detail: `Object '${obj.objectKey}' material slots [${actualSlots.join(',')}] != expected [${expectedSlots.join(',')}].`,
      });
    }
  }
}

function validateFourTierSubmittedConsistency(
  inventory: SceneGeometryInventory,
  failures: SceneGeometryValidationFailure[],
): void {
  const objectTris = inventory.objects.reduce((s, o) => s + o.cost.submittedTriangles, 0);
  const objectDraws = inventory.objects.reduce((s, o) => s + o.cost.drawRecordCount, 0);
  const categoryTris = Object.values(inventory.byCategory).reduce(
    (s, c) => s + c.submittedTriangles,
    0,
  );
  const categoryDraws = Object.values(inventory.byCategory).reduce((s, c) => s + c.drawRecords, 0);
  const pathTris = Object.values(inventory.submittedDraws.byActualPath).reduce(
    (s, p) => s + p.triangles,
    0,
  );
  const pathDraws = Object.values(inventory.submittedDraws.byActualPath).reduce(
    (s, p) => s + p.draws,
    0,
  );
  const sd = inventory.submittedDraws;
  const subTotal =
    sd.clusterSubmittedTriangles + sd.ordinarySubmittedTriangles + sd.fallbackSubmittedTriangles;

  if (
    objectTris !== categoryTris ||
    objectTris !== pathTris ||
    objectTris !== sd.submittedTriangles ||
    subTotal !== sd.submittedTriangles ||
    objectDraws !== categoryDraws ||
    objectDraws !== pathDraws ||
    objectDraws !== sd.drawRecordCount
  ) {
    failures.push({
      code: 'triangle-count-mismatch',
      detail: `Four-tier submitted draw mismatch: objects(${objectTris}/${objectDraws}), categories(${categoryTris}/${categoryDraws}), byPath(${pathTris}/${pathDraws}), summary(${sd.submittedTriangles}/${sd.drawRecordCount}).`,
    });
  }
}

function validateVisiblePixelIntegrityCounters(
  vp: SceneGeometryVisiblePixelDimensionSummary,
  options: SceneGeometryValidationOptions | undefined,
  failures: SceneGeometryValidationFailure[],
): void {
  if (vp.culledObjectPixels > 0) {
    failures.push({
      code: 'culled-object-has-visible-pixels',
      detail: `Culled objects accounted for ${vp.culledObjectPixels} visible pixels.`,
    });
  }
  if (vp.conflictingAttributionPixels > 0) {
    failures.push({
      code: 'conflicting-pixel-attribution',
      detail: `Detected ${vp.conflictingAttributionPixels} pixels whose path attribution contradicts object actualPath.`,
    });
  }
  if (vp.mainDepthUnmatchedPixels > 0 || vp.mainPassOmittedPixels > 0) {
    failures.push({
      code: 'main-pass-visibility-mismatch',
      detail: `Main-pass hardware depth discrepancy: unmatchedMainDepth=${vp.mainDepthUnmatchedPixels}, omittedInMainPass=${vp.mainPassOmittedPixels}.`,
    });
  }
  if (
    options?.maxFrontSurfaceOverdrawPixels !== undefined &&
    vp.frontSurfaceOverdrawPixels > options.maxFrontSurfaceOverdrawPixels
  ) {
    failures.push({
      code: 'co-depth-overdraw-detected',
      detail: `Front-surface co-depth overdraw pixels (${vp.frontSurfaceOverdrawPixels}) exceeded limit (${options.maxFrontSurfaceOverdrawPixels}).`,
    });
  }
  if (vp.unattributedGeometryPixels > 0) {
    failures.push({
      code: 'unattributed-geometry-pixels',
      detail: `Found ${vp.unattributedGeometryPixels} rendered geometry pixels not attributed to any active inventoried object.`,
    });
  }
}

function validateExpectedVisibleOrdinaryObjects(
  objects: readonly SceneGeometryObjectRecord[],
  expectedKeys: Iterable<string> | undefined,
  failures: SceneGeometryValidationFailure[],
): void {
  if (expectedKeys === undefined) return;
  const byKey = new Map(objects.map((o) => [o.objectKey, o]));
  for (const key of expectedKeys) {
    const rec = byKey.get(key);
    if (rec === undefined || rec.actualPath === 'culled' || (rec.cost.visiblePixels ?? 0) <= 0) {
      failures.push({
        code: 'sky-ordinary-conflation',
        objectKey: key,
        assetId: rec?.assetId,
        detail: `Expected visible ordinary object '${key}' recorded 0 active visible pixels.`,
      });
    }
  }
}

function validateVisiblePixelPartition(
  inventory: SceneGeometryInventory,
  options: SceneGeometryValidationOptions | undefined,
  failures: SceneGeometryValidationFailure[],
): void {
  const vp = inventory.visiblePixels;
  if (!vp.available) {
    if (options?.requireVisiblePixels === true) {
      failures.push({
        code: 'visible-pixels-unavailable',
        detail: 'Visible pixel coverage readback was required but not available.',
      });
    }
    return;
  }
  if (vp.width !== inventory.width || vp.height !== inventory.height) {
    failures.push({
      code: 'pixel-partition-mismatch',
      detail: `Pixel readback dimensions (${vp.width}x${vp.height}) != inventory viewport (${inventory.width}x${inventory.height}).`,
    });
  }
  validateVisiblePixelIntegrityCounters(vp, options, failures);
  if ('sky' in vp.byActualPath || 'culled' in vp.byActualPath) {
    failures.push({
      code: 'sky-ordinary-conflation',
      detail: 'Sky and culled entries must never be merged into active mesh byActualPath.',
    });
  }
  const activeObjectPixSum = inventory.objects
    .filter((o) => o.actualPath !== 'culled')
    .reduce((s, o) => s + (o.cost.visiblePixels ?? 0), 0);
  const byPathPixSum = Object.values(vp.byActualPath).reduce((s, n) => s + n, 0);
  if (
    activeObjectPixSum !== vp.geometryPixels ||
    byPathPixSum !== vp.geometryPixels ||
    vp.skyPixels + byPathPixSum !== vp.totalViewportPixels
  ) {
    failures.push({
      code: 'pixel-partition-mismatch',
      detail: `Viewport pixel partition mismatch: sky(${vp.skyPixels}) + byPath(${byPathPixSum}) != total(${vp.totalViewportPixels}).`,
    });
  }
  validateExpectedVisibleOrdinaryObjects(
    inventory.objects,
    options?.expectedVisibleOrdinaryObjectKeys,
    failures,
  );
}

export interface StandardRendererClusterLodInventoryOwner {
  readonly lastFrameMeta?:
    | {
        readonly width: number;
        readonly height: number;
        readonly cameraViewProj: Float32Array;
        readonly cameraLayerMask?: number | undefined;
        readonly deferredPath: boolean;
        readonly requestedClusterLod: boolean;
        readonly requestedVisibilityBuffer: boolean;
      }
    | undefined;
  readonly buildMaterialsLookup: () => ReadonlyMap<MaterialId, CachedMaterialRecord>;
  readonly controller: Parameters<typeof buildSceneGeometryInventory>[0]['clusterLodController'];
  readonly diagnostics: ClusterLodFrameDiagnostics | undefined;
}

const EMPTY_CLUSTER_LOD_INVENTORY_CONTROLLER = {
  currentMainPlan: undefined,
  hasAsset: () => false,
  getAsset: () => undefined,
  checkObjectAdmission: () => ({ eligible: false, reason: 'missing-cluster-artifact' }),
} as unknown as Parameters<typeof buildSceneGeometryInventory>[0]['clusterLodController'];

export interface StandardRendererInventoryOwner {
  readonly assets: { readonly getSceneRowToObjectId?: () => ArrayLike<number> | undefined };
  readonly resolveDirectRowObject: (id: number) => DirectRowIndirectObjectInfo | undefined;
  readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
  readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
  readonly directRowIndirect?: {
    readonly getLastMainDrawsBySceneRow: () => ReadonlyMap<number, DirectRowEncodedDrawSnapshot>;
  };
  readonly clusterLod?: StandardRendererClusterLodInventoryOwner | undefined;
  readonly visibilityBuffer?:
    | {
        readonly diagnostics: VisibilityBufferFrameDiagnostics;
        readonly currentPlan: Parameters<
          typeof buildSceneGeometryInventory
        >[0]['visibilityBufferPlan'];
      }
    | undefined;
  readonly slotSubs?:
    | {
        readonly vis?:
          | {
              readonly diagnostics: VisibilityBufferFrameDiagnostics;
              readonly currentPlan: Parameters<
                typeof buildSceneGeometryInventory
              >[0]['visibilityBufferPlan'];
            }
          | undefined;
        readonly clusterLod?: StandardRendererClusterLodInventoryOwner | undefined;
      }
    | undefined;
}

export interface SceneGeometryInventoryQuery {
  readonly receiptIdentity?: SceneGeometryReceiptIdentity | undefined;
  readonly transientInFlightPeakBytes?: SceneGeometryByteAmount | undefined;
  readonly resolveObjectProvenance?:
    | ((
        id: number,
        obj: DirectRowIndirectObjectInfo,
      ) => SceneGeometryObjectProvenanceInput | undefined)
    | undefined;
  readonly routingPixels?: DecodedGeometryRoutingPixels | undefined;
  readonly clusterLodGpuReadback?: ClusterLodGpuReadbackSnapshot | undefined;
}

export function buildStandardRendererGeometryInventory(
  owner: StandardRendererInventoryOwner,
  opts?: SceneGeometryInventoryQuery,
): SceneGeometryInventory {
  const cl = owner.clusterLod ?? owner.slotSubs?.clusterLod;
  const m = cl?.lastFrameMeta;
  return buildSceneGeometryInventory({
    receiptIdentity: opts?.receiptIdentity,
    width: m?.width ?? 1,
    height: m?.height ?? 1,
    cameraViewProj: m?.cameraViewProj ?? new Float32Array(16),
    cameraLayerMask: m?.cameraLayerMask,
    deferredPath: m?.deferredPath ?? true,
    requestedClusterLod: m?.requestedClusterLod ?? false,
    requestedVisibilityBuffer: m?.requestedVisibilityBuffer ?? false,
    rowToObjectId: owner.assets.getSceneRowToObjectId?.(),
    resolveObject: owner.resolveDirectRowObject,
    meshesById: owner.meshesById,
    materialsById: cl?.buildMaterialsLookup() ?? new Map(),
    materialMetaById: owner.materialMetaById,
    clusterLodController: cl?.controller ?? EMPTY_CLUSTER_LOD_INVENTORY_CONTROLLER,
    clusterLodDiagnostics: cl?.diagnostics,
    clusterLodMainPlan: cl?.controller.currentMainPlan,
    clusterLodGpuReadback: opts?.clusterLodGpuReadback,
    visibilityBufferDiagnostics: (owner.visibilityBuffer ?? owner.slotSubs?.vis)?.diagnostics,
    visibilityBufferPlan: (owner.visibilityBuffer ?? owner.slotSubs?.vis)?.currentPlan,
    directRowMainDrawsBySceneRow: owner.directRowIndirect?.getLastMainDrawsBySceneRow(),
    transientInFlightPeakBytes: opts?.transientInFlightPeakBytes,
    resolveObjectProvenance: opts?.resolveObjectProvenance,
    routingPixels: opts?.routingPixels,
  });
}
