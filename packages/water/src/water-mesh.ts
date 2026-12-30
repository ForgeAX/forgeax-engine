// Hierarchical 2D spatial quadtree for continuous LOD water surface tiling,
// Morton Z-order checkerboard tile grids, Gribb-Hartmann frustum culling,
// Sutherland-Hodgman polygon domain clipping, and compact 32-byte GPU instance packing
// in SI meters and ForgeaX right-handed Y-up (+X right, +Y up, -Z forward, +Y CCW front face).

import { meshFromInterleaved } from '@forgeax/engine-geometry';
import type { MeshAsset } from '@forgeax/engine-types';
import {
  MAX_WATER_MESH_TESSELLATION_FACTOR,
  MAX_WATER_MESH_TREE_NODES,
  requireWaterValue,
  type Vec2,
  type Vec3,
  type WaterBodyType,
} from './contracts.js';
import {
  WATER_DEFAULT_TILE_SIZE_M,
  type WaterZoneBoundsXZ,
  type WaterZoneViewWindow,
  waterRoundUpToPowerOfTwoU32,
} from './zone-view-window.js';

/** Compact GPU tile instance stride: 2 x vec4<f32> = 32 bytes per water tile. */
export const WATER_MESH_INSTANCE_STRIDE_BYTES = 32;

/** Packed bit flags stored in the upper bits of instance word 4 (LOD byte in bits 0..7). */
export const WATER_TILE_INSTANCE_FLAGS = Object.freeze({
  SHOULD_MORPH: 1 << 8,
  CAN_MORPH_TWICE: 1 << 9,
  FAR_MESH: 1 << 10,
} as const);

export interface WaterMeshInstanceDrawUpload {
  /** Contiguous little-endian 32-byte (2 x vec4<f32>) tile instance records. */
  readonly instanceBytes: Uint8Array;
  readonly instanceCount: number;
}

const packScratchBuf = new ArrayBuffer(4);
const packU32View = new Uint32Array(packScratchBuf);
const packF32View = new Float32Array(packScratchBuf);

function bitcastU32ToF32(word: number): number {
  packU32View[0] = word >>> 0;
  return packF32View[0] ?? 0;
}

export interface WaterTileInstanceInput {
  readonly translationWorldM: Vec3;
  readonly scaleXZ: Vec2;
  readonly waterBodyIndex: number;
  readonly waveBodyIndex?: number;
  readonly lodLevel: number;
  readonly heightLodFactor: number;
  readonly shouldMorph: boolean;
  readonly canMorphTwice: boolean;
}

/**
 * Packs a single 32-byte (2 x vec4<f32>) interior tile instance record:
 *   - word0..2: world tile center (x, y, z)
 *   - word3:    bitcast<f32>(waterBodyIndex)
 *   - word4:    bitcast<f32>(lodByte | morphFlags | (waveBodyIndex << 16))
 *   - word5:    heightLodFactor in [0, 1]
 *   - word6..7: world tile extent (scaleX, scaleZ)
 */
export function packWaterTileInstance(
  targetFloats: Float32Array,
  floatOffset: number,
  input: WaterTileInstanceInput,
): void {
  const lodByte = Math.max(0, Math.min(255, Math.trunc(input.lodLevel))) & 0xff;
  const morphBits =
    (input.shouldMorph ? WATER_TILE_INSTANCE_FLAGS.SHOULD_MORPH : 0) |
    (input.canMorphTwice ? WATER_TILE_INSTANCE_FLAGS.CAN_MORPH_TWICE : 0);
  const waveBodyHighBits =
    input.waveBodyIndex !== undefined && input.waveBodyIndex !== input.waterBodyIndex
      ? (Math.max(0, Math.trunc(input.waveBodyIndex)) & 0xffff) << 16
      : 0;
  const packedChannel = (lodByte | morphBits | waveBodyHighBits) >>> 0;

  targetFloats[floatOffset + 0] = input.translationWorldM[0];
  targetFloats[floatOffset + 1] = input.translationWorldM[1];
  targetFloats[floatOffset + 2] = input.translationWorldM[2];
  targetFloats[floatOffset + 3] = bitcastU32ToF32(Math.max(0, Math.trunc(input.waterBodyIndex)));

  targetFloats[floatOffset + 4] = bitcastU32ToF32(packedChannel);
  targetFloats[floatOffset + 5] = input.heightLodFactor;
  targetFloats[floatOffset + 6] = input.scaleXZ[0];
  targetFloats[floatOffset + 7] = input.scaleXZ[1];
}

/** Packs a single 32-byte (2 x vec4<f32>) horizon far-mesh skirt tile instance record. */
export function packWaterFarMeshTileInstance(
  targetFloats: Float32Array,
  floatOffset: number,
  translationWorldM: Vec3,
  scaleXZ: Vec2,
  waterBodyIndex = 0,
): void {
  targetFloats[floatOffset + 0] = translationWorldM[0];
  targetFloats[floatOffset + 1] = translationWorldM[1];
  targetFloats[floatOffset + 2] = translationWorldM[2];
  targetFloats[floatOffset + 3] = bitcastU32ToF32(Math.max(0, Math.trunc(waterBodyIndex)));

  targetFloats[floatOffset + 4] = bitcastU32ToF32(WATER_TILE_INSTANCE_FLAGS.FAR_MESH);
  targetFloats[floatOffset + 5] = 0;
  targetFloats[floatOffset + 6] = scaleXZ[0];
  targetFloats[floatOffset + 7] = scaleXZ[1];
}

/** Sentinel parent index marking the root or a detached node in the tile tree. */
export const WATER_TILE_TREE_INVALID_PARENT = 0x0fffffff;

/** Supported subdivision exponents for base LOD0 tile grids (2^factor quads per side). */
export const WATER_DEFAULT_TESSELLATION_FACTOR = 6;
export const WATER_MIN_TESSELLATION_FACTOR = 1;
export const WATER_MAX_TESSELLATION_FACTOR = MAX_WATER_MESH_TESSELLATION_FACTOR;

/** Default and minimum LOD distance scale multiplier. */
export const WATER_DEFAULT_LOD_SCALE = 1.0;
export const WATER_MIN_LOD_SCALE = 0.5;

/** Sentinel value disabling forced coarse subtree collapse. */
export const WATER_FORCE_COLLAPSE_DISABLED = -1;
const INT32_MAX = 0x7fffffff;
const INT16_MIN = -32768;

/** Authored overlap priority clamp bounds [-8192, 8191]. */
export const WATER_MIN_BODY_OVERLAP_PRIORITY = -8192;
export const WATER_MAX_BODY_OVERLAP_PRIORITY = 8191;
const RIVER_TRANSITION_PRIORITY_BAND_OFFSET =
  WATER_MAX_BODY_OVERLAP_PRIORITY - WATER_MIN_BODY_OVERLAP_PRIORITY + 1;

/** Vertical half-thickness in meters for horizon far-mesh culling bounds. */
export const WATER_FAR_MESH_HALF_HEIGHT_M = 0.01;

/** Leaf-box shrink factors preventing boundary bleeding during ocean/lake domain rasterization. */
const OCEAN_LEAF_SHRINK_FACTOR = 0.25;
const LAKE_LEAF_SHRINK_FACTOR = 0.01;

/** Relative area threshold for polygon-box coverage classification during quadtree insertion. */
const POLY_COVERAGE_AREA_EPSILON_RATIO = 0.0001;

/** Default horizontal bounds padding in meters for conservative occlusion queries. */
export const WATER_DEFAULT_OCCLUSION_CULL_EXPAND_XZ_M = 48.0;

/** 8 surrounding skirt directions framing the active zone region in XZ. */
const FAR_MESH_TILE_OFFSETS_XZ: readonly Vec2[] = Object.freeze([
  Object.freeze([-1.0, 1.0] as const),
  Object.freeze([0.0, 1.0] as const),
  Object.freeze([1.0, 1.0] as const),
  Object.freeze([1.0, 0.0] as const),
  Object.freeze([1.0, -1.0] as const),
  Object.freeze([0.0, -1.0] as const),
  Object.freeze([-1.0, -1.0] as const),
  Object.freeze([-1.0, 0.0] as const),
]);

const QUAD_CHILD_OFFSETS_XZ: readonly Vec2[] = Object.freeze([
  Object.freeze([0.0, 0.0] as const),
  Object.freeze([1.0, 0.0] as const),
  Object.freeze([0.0, 1.0] as const),
  Object.freeze([1.0, 1.0] as const),
]);

export interface WaterBounds3D {
  readonly minM: Vec3;
  readonly maxM: Vec3;
}

export type WaterTileTreeBodyKind = 'river' | 'lake' | 'ocean';

/** Per-body rendering metadata indexed by quadtree nodes in SI meters and Y-up. */
export interface WaterBodyRenderDataInput {
  readonly bodyType: WaterTileTreeBodyKind;
  readonly materialKey: string | undefined;
  readonly riverToLakeMaterialKey?: string | undefined;
  readonly riverToOceanMaterialKey?: string | undefined;
  /** World Y height of the planar water surface (Lake / Ocean). */
  readonly surfaceBaseHeightM: number;
  readonly boundsMinYM: number;
  readonly boundsMaxYM: number;
  readonly maxWaveHeightM: number;
  readonly priority: number;
  /** Persistent row index in the GPU WaterBodyData storage buffer. */
  readonly waterBodyIndex: number;
}

export interface WaterBodyRenderData extends WaterBodyRenderDataInput {
  materialIndex: number;
  riverToLakeMaterialIndex: number;
  riverToOceanMaterialIndex: number;
}

/** Unit [-0.5, 0.5]^2 Morton Z-order checkerboard tile grid for one density tier. */
export interface WaterTileMesh {
  readonly numQuadsPerSide: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly positions: Float32Array;
  readonly indices: Uint16Array | Uint32Array;
  readonly meshAsset: MeshAsset;
}

/** Inward-pointing half-space plane: dot(normal, pointM) + constant >= 0 lies inside. */
export interface WaterFrustumPlane {
  readonly normal: Vec3;
  readonly constant: number;
}

/** Convex 6-plane view frustum supporting conservative AABB intersection tests. */
export interface WaterFrustum {
  readonly planes: readonly WaterFrustumPlane[];
  intersectBox(centerM: Vec3, halfExtentM: Vec3): boolean;
}

/** Observer-elevation LOD floor and vertical morph blend fraction. */
export interface WaterLodParams {
  readonly lowestLod: number;
  readonly heightLodFactor: number;
  readonly waterHeightForLodM: number;
}

/** Precomputed tile density ladder parameters for a zone traversal. */
export interface WaterTileLodConstants {
  readonly lodScaleM: number;
  readonly numQuadsLod0: number;
  readonly densityCount: number;
  readonly forceCollapseDensityLevel: number;
}

/** Per-view traversal parameters for selecting visible water surface tiles. */
export interface WaterTileTreeTraversalDesc {
  readonly lowestLod: number;
  readonly lodCount: number;
  readonly densityCount: number;
  readonly heightMorph: number;
  readonly forceCollapseDensityLevel?: number | undefined;
  readonly lodScaleM: number;
  readonly observerPositionM: Vec3;
  readonly frustum?: WaterFrustum | undefined;
  readonly waterInfoBoundsXZ: WaterZoneBoundsXZ;
  readonly lodMorphingEnabled?: boolean | undefined;
  readonly occlusionCullingResults?: readonly boolean[] | undefined;
  readonly occlusionCullingFarMeshOffset?: number | undefined;
}

/** Batched instanced draw slice for one (materialIndex, densityIndex) bucket. */
export interface WaterTileRenderBucket {
  readonly bucketIndex: number;
  readonly materialIndex: number;
  readonly materialKey: string;
  readonly densityIndex: number;
  readonly numQuadsPerTileSide: number;
  readonly firstInstance: number;
  readonly instanceCount: number;
  /** Representative GPU body index for draw-level uniform binding. */
  readonly representativeBodyIndex: number;
  readonly containsFarMesh: boolean;
}

/** Sorted per-bucket tile draw list paired with its packed 32-byte GPU instance buffer. */
export interface WaterTileTreeTraversalOutput extends WaterMeshInstanceDrawUpload {
  readonly bucketInstanceCounts: Int32Array;
  readonly buckets: readonly WaterTileRenderBucket[];
}

export interface WaterFarMeshInstance {
  readonly worldPositionM: Vec3;
  readonly scaleXZ: Vec2;
}

/** Water body geometric input submitted to WaterTileTreeBuilder. */
export interface WaterTileTreeBuilderBody {
  readonly bodyType: WaterBodyType;
  readonly materialKey: string | undefined;
  readonly riverToLakeMaterialKey?: string | undefined;
  readonly riverToOceanMaterialKey?: string | undefined;
  readonly boundsM: WaterBounds3D;
  readonly overlapMaterialPriority?: number | undefined;
  readonly waterBodyIndex: number;
  readonly surfaceBaseHeightM: number;
  readonly maxWaveHeightM?: number | undefined;
  /** True when boundsM already accounts for +maxWaveHeightM upward wave displacement. */
  readonly boundsAreWaveExpanded?: boolean | undefined;
  /** Closed 2D polygons in world XZ meters (lake outlines or ocean island cutouts). */
  readonly polygonBatchesXZ?: readonly (readonly Vec2[])[] | undefined;
  readonly polygonBoundsM?: WaterBounds3D | undefined;
  /** Per-segment or fallback world-space 3D AABBs for river bodies. */
  readonly riverBoxesM?: readonly WaterBounds3D[] | undefined;
}

export interface WaterTileTreeBuilderConfig {
  readonly waterZoneBoundsXZ: WaterZoneBoundsXZ;
  readonly extentInTilesXZ: readonly [number, number];
  readonly tileSizeM: number;
  readonly farDistanceMaterialKey?: string | undefined;
  readonly farDistanceMeshExtentM?: number | undefined;
  readonly defaultFarDistanceMeshHeightM?: number | undefined;
  readonly useFarMeshWithoutOcean?: boolean | undefined;
  readonly farWaterBodyIndex?: number | undefined;
}

export interface WaterViewTraversalInput {
  readonly quadTree: WaterSurfaceQuadtree;
  readonly observerPositionM: Vec3;
  readonly tessellationFactor?: number | undefined;
  readonly lodScale?: number | undefined;
  readonly forceCollapseDensityLevel?: number | undefined;
  readonly lodMorphingEnabled?: boolean | undefined;
  readonly viewProjectionMatrix?: ArrayLike<number> | undefined;
  readonly frustum?: WaterFrustum | undefined;
  readonly waterInfoBoundsXZ?: WaterZoneBoundsXZ | undefined;
  readonly occlusionCullingResults?: readonly boolean[] | undefined;
  readonly occlusionCullingFarMeshOffset?: number | undefined;
}

export interface WaterViewTraversalResult extends WaterTileTreeTraversalOutput {
  readonly constants: WaterTileLodConstants;
  readonly lodParams: WaterLodParams;
  readonly densityMeshes: readonly WaterTileMesh[];
}

interface MutableBox3D {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
}

interface TileTreeNode {
  bounds: MutableBox3D;
  waterBodyIndex: number;
  transitionWaterBodyIndex: number;
  parentIndex: number;
  hasCompleteSubtree: boolean;
  isSubtreeSameWaterBody: boolean;
  hasMaterial: boolean;
  children: [number, number, number, number];
  breadthFirstIndex: number;
}

interface StagingTileRecord {
  readonly bucketIndex: number;
  readonly d0x: number;
  readonly d0y: number;
  readonly d0z: number;
  readonly d0w: number;
  readonly d1x: number;
  readonly d1y: number;
  readonly d1z: number;
  readonly d1w: number;
  readonly bodyIndex: number;
  readonly isFarMesh: boolean;
}

const tileMeshCache = new Map<number, WaterTileMesh>();
const stagingPackScratch = new Float32Array(8);

function fract(value: number): number {
  return value - Math.floor(value);
}

function clampNumber(value: number, minVal: number, maxVal: number): number {
  return Math.min(maxVal, Math.max(minVal, value));
}

function createMutableBox(
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): MutableBox3D {
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

function freezeBounds3D(box: MutableBox3D): WaterBounds3D {
  return Object.freeze({
    minM: Object.freeze([box.minX, box.minY, box.minZ] as const),
    maxM: Object.freeze([box.maxX, box.maxY, box.maxZ] as const),
  });
}

function boxesIntersectXZ(
  aMinX: number,
  aMinZ: number,
  aMaxX: number,
  aMaxZ: number,
  bMinX: number,
  bMinZ: number,
  bMaxX: number,
  bMaxZ: number,
): boolean {
  return !(aMinX > bMaxX || bMinX > aMaxX || aMinZ > bMaxZ || bMinZ > aMaxZ);
}

function squaredDistancePointToBoxXZ(
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
  px: number,
  pz: number,
): number {
  const dx = px < minX ? minX - px : px > maxX ? px - maxX : 0.0;
  const dz = pz < minZ ? minZ - pz : pz > maxZ ? pz - maxZ : 0.0;
  return dx * dx + dz * dz;
}

function bilerp(
  v00: number,
  v10: number,
  v01: number,
  v11: number,
  tx: number,
  tz: number,
): number {
  const a = v00 + (v10 - v00) * tx;
  const b = v01 + (v11 - v01) * tx;
  return a + (b - a) * tz;
}

/**
 * Extracts even bits of a 32-bit Morton Z-order index into a compact 16-bit coordinate
 * using standard bit-compaction masks.
 */
export function deinterleaveMortonBits(code: number): number {
  let x = (code >>> 0) & 0x55555555;
  x = ((x ^ (x >>> 1)) & 0x33333333) >>> 0;
  x = ((x ^ (x >>> 2)) & 0x0f0f0f0f) >>> 0;
  x = ((x ^ (x >>> 4)) & 0x00ff00ff) >>> 0;
  x = ((x ^ (x >>> 8)) & 0x0000ffff) >>> 0;
  return x;
}

/**
 * Builds a cached unit [-0.5, 0.5]^2 planar tile mesh on XZ (Y = 0) with:
 * - Morton Z-order quad traversal for post-transform vertex cache locality;
 * - Alternating checkerboard diagonals enabling symmetric continuous vertex morphing
 *   with +Y upward CCW front-facing triangles.
 */
export function createWaterTileMesh(numQuadsPerSide: number): WaterTileMesh {
  const quads = Math.max(1, Math.trunc(numQuadsPerSide));
  const cached = tileMeshCache.get(quads);
  if (cached !== undefined) {
    return cached;
  }

  const vertsPerSide = quads + 1;
  const vertexCount = vertsPerSide * vertsPerSide;
  const indexCount = quads * quads * 6;
  const positions = new Float32Array(vertexCount * 3);
  const interleaved8 = new Float32Array(vertexCount * 8);

  for (let vz = 0; vz < vertsPerSide; vz++) {
    const v = vz / quads;
    const pz = v - 0.5;
    for (let vx = 0; vx < vertsPerSide; vx++) {
      const u = vx / quads;
      const px = u - 0.5;
      const vIdx = vz * vertsPerSide + vx;
      const pBase = vIdx * 3;
      positions[pBase] = px;
      positions[pBase + 1] = 0.0;
      positions[pBase + 2] = pz;

      const iBase = vIdx * 8;
      interleaved8[iBase] = px;
      interleaved8[iBase + 1] = 0.0;
      interleaved8[iBase + 2] = pz;
      interleaved8[iBase + 3] = 0.0;
      interleaved8[iBase + 4] = 1.0;
      interleaved8[iBase + 5] = 0.0;
      interleaved8[iBase + 6] = u;
      interleaved8[iBase + 7] = v;
    }
  }

  const indices = quads < 256 ? new Uint16Array(indexCount) : new Uint32Array(indexCount);
  const mortonDim = waterRoundUpToPowerOfTwoU32(quads);
  const totalCodes = mortonDim * mortonDim;
  let writeOffset = 0;

  for (let morton = 0; morton < totalCodes; morton++) {
    const qx = deinterleaveMortonBits(morton);
    const qz = deinterleaveMortonBits(morton >>> 1);
    if (qx >= quads || qz >= quads) continue;

    const flipDiag = ((qx + qz) & 1) !== 0;
    const i0 = qx + qz * vertsPerSide;
    const i1 = i0 + 1;
    const i2 = i0 + vertsPerSide;
    const i3 = i2 + 1;

    indices[writeOffset] = i3;
    indices[writeOffset + 1] = i1;
    indices[writeOffset + 2] = flipDiag ? i2 : i0;
    indices[writeOffset + 3] = i0;
    indices[writeOffset + 4] = i2;
    indices[writeOffset + 5] = flipDiag ? i1 : i3;
    writeOffset += 6;
  }

  const meshRes = meshFromInterleaved(interleaved8, indices);
  if (!meshRes.ok) {
    throw new Error(
      `Failed to construct WaterTileMesh (${quads}x${quads}): ${meshRes.error.expected}`,
    );
  }

  const built: WaterTileMesh = Object.freeze({
    numQuadsPerSide: quads,
    vertexCount,
    indexCount,
    positions,
    indices,
    meshAsset: meshRes.value,
  });
  tileMeshCache.set(quads, built);
  return built;
}

/** Resolves LOD distance scale and geometric density tier ladder for a tile tree. */
export function resolveWaterTileLodConstants(
  leafSizeM: number,
  treeDepth: number,
  tessellationFactor = WATER_DEFAULT_TESSELLATION_FACTOR,
  lodScale = WATER_DEFAULT_LOD_SCALE,
  forceCollapseDensityLevel = WATER_FORCE_COLLAPSE_DISABLED,
): WaterTileLodConstants {
  const clampedTess = clampNumber(
    Math.trunc(tessellationFactor),
    WATER_MIN_TESSELLATION_FACTOR,
    WATER_MAX_TESSELLATION_FACTOR,
  );
  const numQuadsLod0 = 1 << clampedTess;
  const safeLeafSizeM = leafSizeM > 0.0 ? leafSizeM : WATER_DEFAULT_TILE_SIZE_M;
  const lodScaleM = safeLeafSizeM * Math.max(lodScale, WATER_MIN_LOD_SCALE);
  const effectiveDepth = Math.max(1, Math.trunc(treeDepth));
  const densityCount = Math.max(1, Math.min(effectiveDepth, clampedTess));
  const resolvedForceCollapse =
    forceCollapseDensityLevel > WATER_FORCE_COLLAPSE_DISABLED
      ? Math.trunc(forceCollapseDensityLevel)
      : INT32_MAX;

  return Object.freeze({
    lodScaleM,
    numQuadsLod0,
    densityCount,
    forceCollapseDensityLevel: resolvedForceCollapse,
  });
}

/** Builds density tier tile meshes d in [0 .. densityCount - 1] with max(2, numQuadsLod0 >> d) quads. */
export function createWaterDensityMeshes(
  constants: WaterTileLodConstants,
): readonly WaterTileMesh[] {
  const meshes: WaterTileMesh[] = [];
  for (let d = 0; d < constants.densityCount; d++) {
    meshes.push(createWaterTileMesh(Math.max(2, constants.numQuadsLod0 >>> d)));
  }
  return Object.freeze(meshes);
}

export const WATER_UNBOUNDED_FRUSTUM: WaterFrustum = Object.freeze({
  planes: Object.freeze([]),
  intersectBox: () => true,
});

function normalizeFrustumPlane(
  a: number,
  b: number,
  c: number,
  d: number,
): WaterFrustumPlane | undefined {
  if (!Number.isFinite(a + b + c + d)) return undefined;
  const len = Math.hypot(a, b, c);
  if (len <= 1e-12) return undefined;
  const inv = 1.0 / len;
  return Object.freeze({
    normal: Object.freeze([a * inv, b * inv, c * inv] as const),
    constant: d * inv,
  });
}

/**
 * Constructs a convex frustum volume from inward-pointing planes (dot(n, p) + d >= 0).
 * Tests AABBs conservatively via the separating-axis support radius |n| . halfExtent.
 */
export function createWaterFrustumFromPlanes(planes: readonly WaterFrustumPlane[]): WaterFrustum {
  const frozenPlanes = Object.freeze([...planes]);
  return Object.freeze({
    planes: frozenPlanes,
    intersectBox(centerM: Vec3, halfExtentM: Vec3): boolean {
      const [cx, cy, cz] = centerM;
      const ex = Math.abs(halfExtentM[0]);
      const ey = Math.abs(halfExtentM[1]);
      const ez = Math.abs(halfExtentM[2]);
      for (let i = 0; i < frozenPlanes.length; i++) {
        const plane = requireWaterValue(frozenPlanes[i]);
        const [nx, ny, nz] = plane.normal;
        const signedDist = nx * cx + ny * cy + nz * cz + plane.constant;
        const radius = Math.abs(nx) * ex + Math.abs(ny) * ey + Math.abs(nz) * ez;
        if (signedDist + radius < 0.0) {
          return false;
        }
      }
      return true;
    },
  });
}

/**
 * Gribb-Hartmann frustum plane extraction for column-major 4x4 WebGPU view-projection matrices
 * (-w <= x, y <= w, 0 <= z <= w; supports both forward-Z and reversed-Z projections).
 */
export function extractWaterFrustumFromViewProjection(
  viewProj: ArrayLike<number>,
): WaterFrustum | undefined {
  if (viewProj.length < 16) return undefined;
  const m0 = Number(viewProj[0]);
  const m1 = Number(viewProj[1]);
  const m2 = Number(viewProj[2]);
  const m3 = Number(viewProj[3]);
  const m4 = Number(viewProj[4]);
  const m5 = Number(viewProj[5]);
  const m6 = Number(viewProj[6]);
  const m7 = Number(viewProj[7]);
  const m8 = Number(viewProj[8]);
  const m9 = Number(viewProj[9]);
  const m10 = Number(viewProj[10]);
  const m11 = Number(viewProj[11]);
  const m12 = Number(viewProj[12]);
  const m13 = Number(viewProj[13]);
  const m14 = Number(viewProj[14]);
  const m15 = Number(viewProj[15]);

  const rawPlanes = [
    normalizeFrustumPlane(m3 + m0, m7 + m4, m11 + m8, m15 + m12),
    normalizeFrustumPlane(m3 - m0, m7 - m4, m11 - m8, m15 - m12),
    normalizeFrustumPlane(m3 + m1, m7 + m5, m11 + m9, m15 + m13),
    normalizeFrustumPlane(m3 - m1, m7 - m5, m11 - m9, m15 - m13),
    normalizeFrustumPlane(m2, m6, m10, m14),
    normalizeFrustumPlane(m3 - m2, m7 - m6, m11 - m10, m15 - m14),
  ];
  const validPlanes: WaterFrustumPlane[] = [];
  for (const plane of rawPlanes) {
    if (plane === undefined) return undefined;
    validPlanes.push(plane);
  }
  return createWaterFrustumFromPlanes(validPlanes);
}

/** Sutherland-Hodgman polygon split across an axis-aligned horizontal line in XZ. */
function clipPolygonByAxisLineXZ(
  poly: readonly Vec2[],
  lineOriginXZ: Vec2,
  splitAlongZ: boolean,
): { readonly positiveHalf: Vec2[]; readonly negativeHalf: Vec2[] } {
  const numVerts = poly.length;
  const positiveHalf: Vec2[] = [];
  const negativeHalf: Vec2[] = [];
  if (numVerts === 0) return { positiveHalf, negativeHalf };

  const signedDist = new Float64Array(numVerts);
  for (let i = 0; i < numVerts; i++) {
    const pt = requireWaterValue(poly[i]);
    signedDist[i] = splitAlongZ ? pt[1] - lineOriginXZ[1] : pt[0] - lineOriginXZ[0];
  }

  for (let cur = 0; cur < numVerts; cur++) {
    const curPt = requireWaterValue(poly[cur]);
    const dCur = signedDist[cur] ?? 0.0;
    if (dCur > 0.0) {
      positiveHalf.push(curPt);
    } else if (dCur < 0.0) {
      negativeHalf.push(curPt);
    } else {
      positiveHalf.push(curPt);
      negativeHalf.push(curPt);
    }

    const next = (cur + 1) % numVerts;
    const dNext = signedDist[next] ?? 0.0;
    if (dCur * dNext < 0.0) {
      const nextPt = requireWaterValue(poly[next]);
      const t = -dCur / (dNext - dCur);
      const crossing: Vec2 = [
        curPt[0] + (nextPt[0] - curPt[0]) * t,
        curPt[1] + (nextPt[1] - curPt[1]) * t,
      ];
      positiveHalf.push(crossing);
      negativeHalf.push(crossing);
    }
  }

  return { positiveHalf, negativeHalf };
}

/** Origin-shifted shoelace signed area in XZ meters preserving mantissa precision far from origin. */
function computeSignedPolyAreaXZ(poly: readonly Vec2[]): number {
  const count = poly.length;
  if (count < 3) return 0.0;
  const [ox, oz] = requireWaterValue(poly[0]);
  let twiceArea = 0.0;
  for (let i = 0, j = count - 1; i < count; j = i++) {
    const v0 = requireWaterValue(poly[i]);
    const v1 = requireWaterValue(poly[j]);
    twiceArea += (v1[0] - ox) * (v0[1] - oz) - (v0[0] - ox) * (v1[1] - oz);
  }
  return twiceArea * 0.5;
}

function orientPolygonPositiveXZ(poly: readonly Vec2[]): readonly Vec2[] {
  if (poly.length < 3) return poly;
  return computeSignedPolyAreaXZ(poly) < 0.0 ? [...poly].reverse() : poly;
}

function createEmptyNode(bounds: MutableBox3D, parentIndex: number): TileTreeNode {
  return {
    bounds,
    waterBodyIndex: 0,
    transitionWaterBodyIndex: 0,
    parentIndex,
    hasCompleteSubtree: true,
    isSubtreeSameWaterBody: true,
    hasMaterial: false,
    children: [0, 0, 0, 0],
    breadthFirstIndex: -1,
  };
}

function canNodesMerge(a: TileTreeNode, b: TileTreeNode): boolean {
  return (
    a.waterBodyIndex === b.waterBodyIndex &&
    a.transitionWaterBodyIndex === b.transitionWaterBodyIndex
  );
}

/**
 * Spatial quadtree partitioning a WaterZone into uniform-body hierarchical LOD tiles,
 * supporting polygon-clipped oceans/lakes, river AABBs, horizon far-mesh skirts,
 * heightfield elevation queries, and per-view frustum/occlusion-culled draw bucketing.
 */
export class WaterSurfaceQuadtree {
  private treeDepth = 0;
  private leafSizeM = 0;
  private maxLeafCount = 0;
  private extentInTilesXZ: readonly [number, number] = [0, 0];
  private tileRegionXZ: WaterZoneBoundsXZ = { minM: [0, 0], maxM: [0, 0] };
  private nodes: TileTreeNode[] = [];
  private waterBodyRenderData: WaterBodyRenderData[] = [];
  private waterMaterials: string[] = [];
  private breadthFirstOrder: number[] = [];
  private farMeshInstances: WaterFarMeshInstance[] = [];
  private farMeshMaterialKey: string | undefined;
  private farMeshMaterialIndex = -1;
  private farMeshBounds: MutableBox3D | undefined;
  private farMeshWaterBodyIndex = 0;
  private isReadOnly = true;

  /** Geometric LOD switch threshold radius for lodLevel at lodScaleM. */
  static getLodDistance(lodLevel: number, lodScaleM: number): number {
    return 2 ** (lodLevel + 1) * lodScaleM;
  }

  /** Initializes an empty writable tile tree spanning boundsXZ at base leaf size tileSizeM. */
  initTree(
    boundsXZ: WaterZoneBoundsXZ,
    tileSizeM: number,
    extentInTilesXZ: readonly [number, number],
  ): void {
    const area = (boundsXZ.maxM[0] - boundsXZ.minM[0]) * (boundsXZ.maxM[1] - boundsXZ.minM[1]);
    if (!(area > 0.0) || !(tileSizeM > 0.0) || extentInTilesXZ[0] <= 0 || extentInTilesXZ[1] <= 0) {
      throw new Error(
        'WaterSurfaceQuadtree.initTree requires positive bounds area, tileSizeM, and extentInTilesXZ',
      );
    }

    this.clearFarMesh();
    this.maxLeafCount = extentInTilesXZ[0] * extentInTilesXZ[1] * 4;
    this.leafSizeM = tileSizeM;
    this.extentInTilesXZ = [Math.trunc(extentInTilesXZ[0]), Math.trunc(extentInTilesXZ[1])];

    const maxDim = Math.max(this.extentInTilesXZ[0] * 2, this.extentInTilesXZ[1] * 2);
    const rootDim = waterRoundUpToPowerOfTwoU32(maxDim);
    this.tileRegionXZ = Object.freeze({
      minM: Object.freeze([boundsXZ.minM[0], boundsXZ.minM[1]] as const),
      maxM: Object.freeze([boundsXZ.maxM[0], boundsXZ.maxM[1]] as const),
    });

    this.breadthFirstOrder = [];
    this.waterMaterials = [];

    // Slot 0 holds the sentinel empty-tile record with lowest possible priority.
    this.waterBodyRenderData = [
      {
        bodyType: 'river',
        materialKey: undefined,
        riverToLakeMaterialKey: undefined,
        riverToOceanMaterialKey: undefined,
        surfaceBaseHeightM: 0.0,
        boundsMinYM: Number.POSITIVE_INFINITY,
        boundsMaxYM: Number.NEGATIVE_INFINITY,
        maxWaveHeightM: 0.0,
        priority: INT16_MIN,
        waterBodyIndex: -1,
        materialIndex: -1,
        riverToLakeMaterialIndex: -1,
        riverToOceanMaterialIndex: -1,
      },
    ];

    const rootWorldSizeM = rootDim * tileSizeM;
    this.treeDepth = Math.max(0, Math.round(Math.log2(rootDim)));
    const rootBounds = createMutableBox(
      this.tileRegionXZ.minM[0],
      Number.POSITIVE_INFINITY,
      this.tileRegionXZ.minM[1],
      this.tileRegionXZ.minM[0] + rootWorldSizeM,
      Number.NEGATIVE_INFINITY,
      this.tileRegionXZ.minM[1] + rootWorldSizeM,
    );
    this.nodes = [createEmptyNode(rootBounds, WATER_TILE_TREE_INVALID_PARENT)];
    this.isReadOnly = false;
  }

  private clearFarMesh(): void {
    this.farMeshInstances = [];
    this.farMeshMaterialKey = undefined;
    this.farMeshMaterialIndex = -1;
    this.farMeshBounds = undefined;
    this.farMeshWaterBodyIndex = 0;
  }

  addWaterBodyRenderData(input: WaterBodyRenderDataInput): number {
    const index = this.waterBodyRenderData.length;
    this.waterBodyRenderData.push({
      ...input,
      materialIndex: -1,
      riverToLakeMaterialIndex: -1,
      riverToOceanMaterialIndex: -1,
    });
    return index;
  }

  addWaterTilesInsideBounds(boundsM: WaterBounds3D, waterBodyRenderDataIndex: number): void {
    if (this.isReadOnly || this.nodes.length === 0) return;
    const meshBounds = createMutableBox(
      this.tileRegionXZ.minM[0],
      0.0,
      this.tileRegionXZ.minM[1],
      this.tileRegionXZ.maxM[0],
      0.0,
      this.tileRegionXZ.maxM[1],
    );
    const bodyBounds = createMutableBox(
      boundsM.minM[0],
      boundsM.minM[1],
      boundsM.minM[2],
      boundsM.maxM[0],
      boundsM.maxM[1],
      boundsM.maxM[2],
    );
    this.addNodesRecursive(0, meshBounds, bodyBounds, waterBodyRenderDataIndex, this.treeDepth);
  }

  addOcean(
    polyXZ: readonly Vec2[],
    oceanBoundsM: WaterBounds3D,
    waterBodyRenderDataIndex: number,
  ): void {
    this.addOceanHoles(polyXZ.length >= 3 ? [polyXZ] : [], oceanBoundsM, waterBodyRenderDataIndex);
  }

  /**
   * Populates ocean tiles inside oceanBoundsM while carving out 0..N dry island cutout polygons.
   */
  addOceanHoles(
    islandPolysXZ: readonly (readonly Vec2[])[],
    oceanBoundsM: WaterBounds3D,
    waterBodyRenderDataIndex: number,
  ): void {
    if (this.isReadOnly || this.nodes.length === 0) return;
    const boxXZ: WaterZoneBoundsXZ = {
      minM: [oceanBoundsM.minM[0], oceanBoundsM.minM[2]],
      maxM: [oceanBoundsM.maxM[0], oceanBoundsM.maxM[2]],
    };
    const yBoundsM: readonly [number, number] = [oceanBoundsM.minM[1], oceanBoundsM.maxM[1]];
    const positivePolys: (readonly Vec2[])[] = [];
    for (let i = 0; i < islandPolysXZ.length; i++) {
      const poly = islandPolysXZ[i];
      if (poly !== undefined && poly.length >= 3) {
        positivePolys.push(orientPolygonPositiveXZ(poly));
      }
    }
    if (positivePolys.length === 0) {
      this.submitShrunkTileBox(
        boxXZ,
        yBoundsM,
        this.leafSizeM * OCEAN_LEAF_SHRINK_FACTOR,
        waterBodyRenderDataIndex,
      );
      return;
    }
    this.addOceanHolesRecursive(
      positivePolys,
      boxXZ,
      yBoundsM,
      true,
      this.treeDepth * 2,
      waterBodyRenderDataIndex,
    );
  }

  addLake(
    polyXZ: readonly Vec2[],
    lakeBoundsM: WaterBounds3D,
    waterBodyRenderDataIndex: number,
  ): void {
    if (this.isReadOnly || this.nodes.length === 0 || polyXZ.length < 3) return;
    const positivePoly = orientPolygonPositiveXZ(polyXZ);
    const root = requireWaterValue(this.nodes[0]).bounds;
    const rootBoxXZ: WaterZoneBoundsXZ = {
      minM: [root.minX, root.minZ],
      maxM: [root.maxX, root.maxZ],
    };
    this.addLakeRecursive(
      positivePoly,
      rootBoxXZ,
      [lakeBoundsM.minM[1], lakeBoundsM.maxM[1]],
      true,
      this.treeDepth * 2,
      waterBodyRenderDataIndex,
    );
  }

  addFarMesh(
    farMeshMaterialKey: string | undefined,
    innerRegionXZ: WaterZoneBoundsXZ,
    farDistanceMeshExtentM: number,
    farDistanceMeshHeightM: number,
    farWaterBodyIndex = 0,
  ): void {
    if (this.isReadOnly || farMeshMaterialKey === undefined || !(farDistanceMeshExtentM > 0.0)) {
      return;
    }

    const centerX = (innerRegionXZ.minM[0] + innerRegionXZ.maxM[0]) * 0.5;
    const centerZ = (innerRegionXZ.minM[1] + innerRegionXZ.maxM[1]) * 0.5;
    const sizeX = Math.max(0.0, innerRegionXZ.maxM[0] - innerRegionXZ.minM[0]);
    const sizeZ = Math.max(0.0, innerRegionXZ.maxM[1] - innerRegionXZ.minM[1]);
    const halfExtX = sizeX * 0.5;
    const halfExtZ = sizeZ * 0.5;

    const totalExtX = halfExtX + farDistanceMeshExtentM;
    const totalExtZ = halfExtZ + farDistanceMeshExtentM;
    this.farMeshBounds = createMutableBox(
      centerX - totalExtX,
      farDistanceMeshHeightM - WATER_FAR_MESH_HALF_HEIGHT_M,
      centerZ - totalExtZ,
      centerX + totalExtX,
      farDistanceMeshHeightM + WATER_FAR_MESH_HALF_HEIGHT_M,
      centerZ + totalExtZ,
    );
    this.farMeshMaterialKey = farMeshMaterialKey;
    this.farMeshWaterBodyIndex = Math.max(0, Math.trunc(farWaterBodyIndex));
    this.farMeshInstances = [];

    for (let i = 0; i < 8; i++) {
      const offset = requireWaterValue(FAR_MESH_TILE_OFFSETS_XZ[i]);
      const tilePosX = centerX + offset[0] * (halfExtX + 0.5 * farDistanceMeshExtentM);
      const tilePosZ = centerZ + offset[1] * (halfExtZ + 0.5 * farDistanceMeshExtentM);
      const tileScaleX = offset[0] === 0.0 ? sizeX : farDistanceMeshExtentM;
      const tileScaleZ = offset[1] === 0.0 ? sizeZ : farDistanceMeshExtentM;
      this.farMeshInstances.push(
        Object.freeze({
          worldPositionM: Object.freeze([tilePosX, farDistanceMeshHeightM, tilePosZ] as const),
          scaleXZ: Object.freeze([tileScaleX, tileScaleZ] as const),
        }),
      );
    }
  }

  /** Finalizes the tree for read-only traversal, pruning redundant uniform subtrees and indexing BFS order. */
  unlock(pruneRedundantNodes = true): void {
    if (pruneRedundantNodes && this.nodes.length > 1) {
      this.pruneRedundantSubtrees();
    }
    this.buildBreadthFirstOrder();
    this.isReadOnly = true;
  }

  private swapRemoveNode(nodeIndex: number, endIndex: number): void {
    if (nodeIndex === endIndex) return;
    const movedNode = requireWaterValue(this.nodes[endIndex]);
    this.nodes[nodeIndex] = movedNode;
    const movedParent = requireWaterValue(this.nodes[movedNode.parentIndex]);
    for (let i = 0; i < 4; i++) {
      const childIdx = movedNode.children[i as 0 | 1 | 2 | 3];
      if (childIdx > 0) {
        requireWaterValue(this.nodes[childIdx]).parentIndex = nodeIndex;
      }
      if (movedParent.children[i as 0 | 1 | 2 | 3] === endIndex) {
        movedParent.children[i as 0 | 1 | 2 | 3] = nodeIndex;
      }
    }
  }

  private pruneRedundantSubtrees(): void {
    let endIndex = this.nodes.length - 1;
    for (let nodeIndex = endIndex; nodeIndex > 0; nodeIndex--) {
      const current = requireWaterValue(this.nodes[nodeIndex]);
      const parent = requireWaterValue(this.nodes[current.parentIndex]);
      if (parent.hasCompleteSubtree && parent.isSubtreeSameWaterBody) {
        parent.children = [0, 0, 0, 0];
        this.swapRemoveNode(nodeIndex, endIndex);
        endIndex--;
      } else if (
        !current.hasMaterial &&
        current.hasCompleteSubtree &&
        current.isSubtreeSameWaterBody
      ) {
        for (let i = 0; i < 4; i++) {
          if (parent.children[i as 0 | 1 | 2 | 3] === nodeIndex) {
            parent.children[i as 0 | 1 | 2 | 3] = 0;
          }
        }
        this.swapRemoveNode(nodeIndex, endIndex);
        endIndex--;
      }
    }
    this.nodes.length = endIndex + 1;
  }

  private buildBreadthFirstOrder(): void {
    this.breadthFirstOrder = [];
    if (this.nodes.length === 0) return;
    const queue = new Int32Array(this.nodes.length);
    let front = 0;
    let count = 1;
    queue[0] = 0;
    let nextBfIndex = 0;

    while (count > 0) {
      const nodeIndex = queue[front] ?? 0;
      front = (front + 1) % queue.length;
      count--;

      const node = requireWaterValue(this.nodes[nodeIndex]);
      node.breadthFirstIndex = nextBfIndex++;
      this.breadthFirstOrder.push(nodeIndex);

      for (let i = 0; i < 4; i++) {
        const childIdx = node.children[i as 0 | 1 | 2 | 3];
        if (childIdx > 0 && childIdx < this.nodes.length) {
          queue[(front + count) % queue.length] = childIdx;
          count++;
        }
      }
    }
  }

  buildMaterialIndices(): void {
    const matToIdx = new Map<string, number>();
    const resolveIdx = (key: string | undefined): number => {
      if (key === undefined || key.length === 0) return -1;
      const existing = matToIdx.get(key);
      if (existing !== undefined) return existing;
      const assigned = matToIdx.size;
      matToIdx.set(key, assigned);
      return assigned;
    };

    for (let i = 0; i < this.waterBodyRenderData.length; i++) {
      const data = requireWaterValue(this.waterBodyRenderData[i]);
      data.materialIndex = resolveIdx(data.materialKey);
      data.riverToLakeMaterialIndex = resolveIdx(data.riverToLakeMaterialKey);
      data.riverToOceanMaterialIndex = resolveIdx(data.riverToOceanMaterialKey);
    }

    this.farMeshMaterialIndex = resolveIdx(this.farMeshMaterialKey);
    this.waterMaterials = new Array<string>(matToIdx.size);
    for (const [key, idx] of matToIdx) {
      this.waterMaterials[idx] = key;
    }
  }

  private updateNodeOverlapAndPriority(node: TileTreeNode, incomingIndex: number): void {
    const incoming = requireWaterValue(this.waterBodyRenderData[incomingIndex]);
    const current = requireWaterValue(this.waterBodyRenderData[node.waterBodyIndex]);

    if (
      incoming.bodyType === 'river' &&
      ((current.bodyType === 'lake' && incoming.riverToLakeMaterialKey !== undefined) ||
        (current.bodyType === 'ocean' && incoming.riverToOceanMaterialKey !== undefined))
    ) {
      if (
        node.transitionWaterBodyIndex === 0 ||
        current.priority >=
          requireWaterValue(this.waterBodyRenderData[node.transitionWaterBodyIndex]).priority
      ) {
        node.transitionWaterBodyIndex = node.waterBodyIndex;
      }
    } else if (
      current.bodyType === 'river' &&
      ((incoming.bodyType === 'lake' && current.riverToLakeMaterialKey !== undefined) ||
        (incoming.bodyType === 'ocean' && current.riverToOceanMaterialKey !== undefined))
    ) {
      if (
        node.transitionWaterBodyIndex === 0 ||
        incoming.priority >=
          requireWaterValue(this.waterBodyRenderData[node.transitionWaterBodyIndex]).priority
      ) {
        node.transitionWaterBodyIndex = incomingIndex;
      }
    }

    if (incoming.priority >= current.priority) {
      node.waterBodyIndex = incomingIndex;
      node.hasMaterial =
        requireWaterValue(this.waterBodyRenderData[node.waterBodyIndex]).materialKey !== undefined;
    }
  }

  private addNodesRecursive(
    nodeIndex: number,
    meshBounds: MutableBox3D,
    waterBodyBounds: MutableBox3D,
    incomingBodyIndex: number,
    lodLevel: number,
  ): void {
    const node = requireWaterValue(this.nodes[nodeIndex]);
    node.bounds.maxY = Math.max(node.bounds.maxY, waterBodyBounds.maxY);
    node.bounds.minY = Math.min(node.bounds.minY, waterBodyBounds.minY);

    this.updateNodeOverlapAndPriority(node, incomingBodyIndex);

    node.isSubtreeSameWaterBody = true;
    node.hasCompleteSubtree = true;
    if (lodLevel === 0) return;

    const halfSizeX = (node.bounds.maxX - node.bounds.minX) * 0.5;
    const halfSizeZ = (node.bounds.maxZ - node.bounds.minZ) * 0.5;
    let prevChild: TileTreeNode | undefined;

    for (let i = 0; i < 4; i++) {
      const slot = i as 0 | 1 | 2 | 3;
      let childIndex = node.children[slot];
      if (childIndex > 0) {
        const existingChild = requireWaterValue(this.nodes[childIndex]);
        if (
          boxesIntersectXZ(
            existingChild.bounds.minX,
            existingChild.bounds.minZ,
            existingChild.bounds.maxX,
            existingChild.bounds.maxZ,
            waterBodyBounds.minX,
            waterBodyBounds.minZ,
            waterBodyBounds.maxX,
            waterBodyBounds.maxZ,
          )
        ) {
          this.addNodesRecursive(
            childIndex,
            meshBounds,
            waterBodyBounds,
            incomingBodyIndex,
            lodLevel - 1,
          );
        }
      } else {
        const offset = requireWaterValue(QUAD_CHILD_OFFSETS_XZ[slot]);
        const cMinX = node.bounds.minX + halfSizeX * offset[0];
        const cMinZ = node.bounds.minZ + halfSizeZ * offset[1];
        const cMaxX = cMinX + halfSizeX;
        const cMaxZ = cMinZ + halfSizeZ;
        const hitsBody = boxesIntersectXZ(
          cMinX,
          cMinZ,
          cMaxX,
          cMaxZ,
          waterBodyBounds.minX,
          waterBodyBounds.minZ,
          waterBodyBounds.maxX,
          waterBodyBounds.maxZ,
        );
        const hitsMesh = boxesIntersectXZ(
          cMinX,
          cMinZ,
          cMaxX,
          cMaxZ,
          meshBounds.minX,
          meshBounds.minZ,
          meshBounds.maxX,
          meshBounds.maxZ,
        );
        if (hitsBody && hitsMesh && this.nodes.length < MAX_WATER_MESH_TREE_NODES) {
          childIndex = this.nodes.length;
          const childBounds = createMutableBox(
            cMinX,
            waterBodyBounds.minY,
            cMinZ,
            cMaxX,
            waterBodyBounds.maxY,
            cMaxZ,
          );
          this.nodes.push(createEmptyNode(childBounds, nodeIndex));
          node.children[slot] = childIndex;
          this.addNodesRecursive(
            childIndex,
            meshBounds,
            waterBodyBounds,
            incomingBodyIndex,
            lodLevel - 1,
          );
        }
      }

      if (childIndex > 0) {
        const childNode = requireWaterValue(this.nodes[childIndex]);
        if (prevChild === undefined) prevChild = childNode;
        if (!childNode.isSubtreeSameWaterBody || !canNodesMerge(childNode, prevChild)) {
          node.isSubtreeSameWaterBody = false;
        }
        prevChild = childNode;
        if (!childNode.hasCompleteSubtree) {
          node.hasCompleteSubtree = false;
        }
      } else {
        node.hasCompleteSubtree = false;
      }
    }
  }

  private submitShrunkTileBox(
    boxXZ: WaterZoneBoundsXZ,
    yBoundsM: readonly [number, number],
    shrinkM: number,
    waterBodyRenderDataIndex: number,
  ): void {
    const minX = boxXZ.minM[0] + shrinkM;
    const minZ = boxXZ.minM[1] + shrinkM;
    const maxX = boxXZ.maxM[0] - shrinkM;
    const maxZ = boxXZ.maxM[1] - shrinkM;
    if (maxX < minX || maxZ < minZ) return;
    this.addWaterTilesInsideBounds(
      {
        minM: [minX, yBoundsM[0], minZ],
        maxM: [maxX, yBoundsM[1], maxZ],
      },
      waterBodyRenderDataIndex,
    );
  }

  private addOceanHolesRecursive(
    polysXZ: readonly (readonly Vec2[])[],
    boxXZ: WaterZoneBoundsXZ,
    yBoundsM: readonly [number, number],
    splitAlongZ: boolean,
    depth: number,
    waterBodyRenderDataIndex: number,
  ): void {
    const boxArea = (boxXZ.maxM[0] - boxXZ.minM[0]) * (boxXZ.maxM[1] - boxXZ.minM[1]);
    if (!(boxArea > 0.0)) return;
    const areaEps = boxArea * POLY_COVERAGE_AREA_EPSILON_RATIO;
    const shrinkM = this.leafSizeM * OCEAN_LEAF_SHRINK_FACTOR;

    if (depth === 0) {
      let totalLandArea = 0.0;
      for (let i = 0; i < polysXZ.length; i++) {
        totalLandArea += computeSignedPolyAreaXZ(requireWaterValue(polysXZ[i]));
      }
      if (totalLandArea < boxArea - areaEps) {
        this.submitShrunkTileBox(boxXZ, yBoundsM, shrinkM, waterBodyRenderDataIndex);
      }
      return;
    }

    const midX = (boxXZ.minM[0] + boxXZ.maxM[0]) * 0.5;
    const midZ = (boxXZ.minM[1] + boxXZ.maxM[1]) * 0.5;
    const posPolys: (readonly Vec2[])[] = [];
    const negPolys: (readonly Vec2[])[] = [];
    let posArea = 0.0;
    let negArea = 0.0;
    for (let i = 0; i < polysXZ.length; i++) {
      const { positiveHalf, negativeHalf } = clipPolygonByAxisLineXZ(
        requireWaterValue(polysXZ[i]),
        [midX, midZ],
        splitAlongZ,
      );
      const aPos = computeSignedPolyAreaXZ(positiveHalf);
      if (aPos > 0.0) {
        posPolys.push(positiveHalf);
        posArea += aPos;
      }
      const aNeg = computeSignedPolyAreaXZ(negativeHalf);
      if (aNeg > 0.0) {
        negPolys.push(negativeHalf);
        negArea += aNeg;
      }
    }

    const posBox: WaterZoneBoundsXZ = splitAlongZ
      ? { minM: [boxXZ.minM[0], midZ], maxM: [boxXZ.maxM[0], boxXZ.maxM[1]] }
      : { minM: [midX, boxXZ.minM[1]], maxM: [boxXZ.maxM[0], boxXZ.maxM[1]] };
    if (posArea > areaEps) {
      this.addOceanHolesRecursive(
        posPolys,
        posBox,
        yBoundsM,
        !splitAlongZ,
        depth - 1,
        waterBodyRenderDataIndex,
      );
    } else {
      this.submitShrunkTileBox(posBox, yBoundsM, shrinkM, waterBodyRenderDataIndex);
    }

    const negBox: WaterZoneBoundsXZ = splitAlongZ
      ? { minM: [boxXZ.minM[0], boxXZ.minM[1]], maxM: [boxXZ.maxM[0], midZ] }
      : { minM: [boxXZ.minM[0], boxXZ.minM[1]], maxM: [midX, boxXZ.maxM[1]] };
    if (negArea > areaEps) {
      this.addOceanHolesRecursive(
        negPolys,
        negBox,
        yBoundsM,
        !splitAlongZ,
        depth - 1,
        waterBodyRenderDataIndex,
      );
    } else {
      this.submitShrunkTileBox(negBox, yBoundsM, shrinkM, waterBodyRenderDataIndex);
    }
  }

  private addLakeRecursive(
    polyXZ: readonly Vec2[],
    boxXZ: WaterZoneBoundsXZ,
    yBoundsM: readonly [number, number],
    splitAlongZ: boolean,
    depth: number,
    waterBodyRenderDataIndex: number,
  ): void {
    const boxArea = (boxXZ.maxM[0] - boxXZ.minM[0]) * (boxXZ.maxM[1] - boxXZ.minM[1]);
    if (!(boxArea > 0.0)) return;
    const areaEps = boxArea * POLY_COVERAGE_AREA_EPSILON_RATIO;
    const shrinkM = this.leafSizeM * LAKE_LEAF_SHRINK_FACTOR;

    if (depth === 0) {
      if (computeSignedPolyAreaXZ(polyXZ) > 0.0) {
        this.submitShrunkTileBox(boxXZ, yBoundsM, shrinkM, waterBodyRenderDataIndex);
      }
      return;
    }

    const midX = (boxXZ.minM[0] + boxXZ.maxM[0]) * 0.5;
    const midZ = (boxXZ.minM[1] + boxXZ.maxM[1]) * 0.5;
    const { positiveHalf, negativeHalf } = clipPolygonByAxisLineXZ(
      polyXZ,
      [midX, midZ],
      splitAlongZ,
    );
    const fullHalfThreshold = boxArea * 0.5 - areaEps;

    const posBox: WaterZoneBoundsXZ = splitAlongZ
      ? { minM: [boxXZ.minM[0], midZ], maxM: [boxXZ.maxM[0], boxXZ.maxM[1]] }
      : { minM: [midX, boxXZ.minM[1]], maxM: [boxXZ.maxM[0], boxXZ.maxM[1]] };
    const posArea = computeSignedPolyAreaXZ(positiveHalf);
    if (posArea > fullHalfThreshold) {
      this.submitShrunkTileBox(posBox, yBoundsM, shrinkM, waterBodyRenderDataIndex);
    } else if (posArea > 0.0) {
      this.addLakeRecursive(
        positiveHalf,
        posBox,
        yBoundsM,
        !splitAlongZ,
        depth - 1,
        waterBodyRenderDataIndex,
      );
    }

    const negBox: WaterZoneBoundsXZ = splitAlongZ
      ? { minM: [boxXZ.minM[0], boxXZ.minM[1]], maxM: [boxXZ.maxM[0], midZ] }
      : { minM: [boxXZ.minM[0], boxXZ.minM[1]], maxM: [midX, boxXZ.maxM[1]] };
    const negArea = computeSignedPolyAreaXZ(negativeHalf);
    if (negArea > fullHalfThreshold) {
      this.submitShrunkTileBox(negBox, yBoundsM, shrinkM, waterBodyRenderDataIndex);
    } else if (negArea > 0.0) {
      this.addLakeRecursive(
        negativeHalf,
        negBox,
        yBoundsM,
        !splitAlongZ,
        depth - 1,
        waterBodyRenderDataIndex,
      );
    }
  }

  private canRenderNode(
    node: TileTreeNode,
    densityLevel: number,
    forceCollapseDensityLevel: number,
    renderData: WaterBodyRenderData,
  ): boolean {
    return (
      renderData.materialIndex >= 0 &&
      node.isSubtreeSameWaterBody &&
      (densityLevel > forceCollapseDensityLevel || node.hasCompleteSubtree)
    );
  }

  private addNodeForRender(
    node: TileTreeNode,
    renderData: WaterBodyRenderData,
    densityLevel: number,
    lodLevel: number,
    desc: WaterTileTreeTraversalDesc,
    lodMorphingEnabled: boolean,
    bucketCounts: Int32Array,
    staging: StagingTileRecord[],
  ): void {
    let materialIndex = renderData.materialIndex;
    let nodeWaterBodyIndex = Math.max(0, renderData.waterBodyIndex);
    let baseHeightM =
      renderData.bodyType === 'river' ? node.bounds.maxY : renderData.surfaceBaseHeightM;

    if (node.transitionWaterBodyIndex > 0) {
      const transitionData = requireWaterValue(
        this.waterBodyRenderData[node.transitionWaterBodyIndex],
      );
      if (transitionData.bodyType === 'lake') {
        materialIndex =
          renderData.riverToLakeMaterialIndex >= 0
            ? renderData.riverToLakeMaterialIndex
            : renderData.materialIndex;
        nodeWaterBodyIndex = Math.max(0, transitionData.waterBodyIndex);
        baseHeightM = transitionData.surfaceBaseHeightM;
      } else if (transitionData.bodyType === 'ocean') {
        materialIndex =
          renderData.riverToOceanMaterialIndex >= 0
            ? renderData.riverToOceanMaterialIndex
            : renderData.materialIndex;
        nodeWaterBodyIndex = Math.max(0, transitionData.waterBodyIndex);
        baseHeightM = transitionData.surfaceBaseHeightM;
      }
    }

    if (materialIndex < 0 || desc.densityCount <= 0) return;

    const densityIndex = Math.min(densityLevel, desc.densityCount - 1);
    const bucketIndex = materialIndex * desc.densityCount + densityIndex;
    bucketCounts[bucketIndex] = (bucketCounts[bucketIndex] ?? 0) + 1;

    const centerX = (node.bounds.minX + node.bounds.maxX) * 0.5;
    const centerZ = (node.bounds.minZ + node.bounds.maxZ) * 0.5;
    const scaleX = node.bounds.maxX - node.bounds.minX;
    const scaleZ = node.bounds.maxZ - node.bounds.minZ;
    const isLowestLod = lodLevel === desc.lowestLod;
    const shouldMorph = lodMorphingEnabled && densityIndex !== desc.densityCount - 1;
    const canMorphTwice = densityIndex < desc.densityCount - 2;

    packWaterTileInstance(stagingPackScratch, 0, {
      translationWorldM: [centerX, baseHeightM, centerZ],
      scaleXZ: [scaleX, scaleZ],
      waterBodyIndex: nodeWaterBodyIndex,
      lodLevel,
      heightLodFactor: isLowestLod ? desc.heightMorph : 0.0,
      shouldMorph,
      canMorphTwice,
    });

    staging.push({
      bucketIndex,
      d0x: stagingPackScratch[0] ?? 0,
      d0y: stagingPackScratch[1] ?? 0,
      d0z: stagingPackScratch[2] ?? 0,
      d0w: stagingPackScratch[3] ?? 0,
      d1x: stagingPackScratch[4] ?? 0,
      d1y: stagingPackScratch[5] ?? 0,
      d1z: stagingPackScratch[6] ?? 0,
      d1w: stagingPackScratch[7] ?? 0,
      bodyIndex: nodeWaterBodyIndex,
      isFarMesh: false,
    });
  }

  private isNodeVisibleAndUnoccluded(
    node: TileTreeNode,
    frustum: WaterFrustum,
    desc: WaterTileTreeTraversalDesc,
  ): boolean {
    const { bounds } = node;
    if (!(bounds.maxY >= bounds.minY)) return false;
    const centerM: Vec3 = [
      (bounds.minX + bounds.maxX) * 0.5,
      (bounds.minY + bounds.maxY) * 0.5,
      (bounds.minZ + bounds.maxZ) * 0.5,
    ];
    const extentM: Vec3 = [
      (bounds.maxX - bounds.minX) * 0.5,
      (bounds.maxY - bounds.minY) * 0.5,
      (bounds.maxZ - bounds.minZ) * 0.5,
    ];
    const infoBounds = desc.waterInfoBoundsXZ;
    if (
      !frustum.intersectBox(centerM, extentM) ||
      !boxesIntersectXZ(
        bounds.minX,
        bounds.minZ,
        bounds.maxX,
        bounds.maxZ,
        infoBounds.minM[0],
        infoBounds.minM[1],
        infoBounds.maxM[0],
        infoBounds.maxM[1],
      )
    ) {
      return false;
    }

    const occ = desc.occlusionCullingResults;
    const farOffset = desc.occlusionCullingFarMeshOffset ?? 0;
    if (
      occ !== undefined &&
      node.breadthFirstIndex >= 0 &&
      node.breadthFirstIndex < farOffset &&
      node.breadthFirstIndex < occ.length &&
      occ[node.breadthFirstIndex] === true
    ) {
      return false;
    }
    return true;
  }

  private selectLodRefinement(
    node: TileTreeNode,
    densityLevel: number,
    lodLevel: number,
    desc: WaterTileTreeTraversalDesc,
    frustum: WaterFrustum,
    forceCollapse: number,
    lodMorphingEnabled: boolean,
    bucketCounts: Int32Array,
    staging: StagingTileRecord[],
  ): void {
    if (!this.isNodeVisibleAndUnoccluded(node, frustum, desc)) return;
    const renderData = requireWaterValue(this.waterBodyRenderData[node.waterBodyIndex]);
    if (this.canRenderNode(node, densityLevel, forceCollapse, renderData)) {
      this.addNodeForRender(
        node,
        renderData,
        densityLevel,
        lodLevel,
        desc,
        lodMorphingEnabled,
        bucketCounts,
        staging,
      );
      return;
    }
    for (let i = 0; i < 4; i++) {
      const childIdx = node.children[i as 0 | 1 | 2 | 3];
      if (childIdx > 0) {
        this.selectLodRefinement(
          requireWaterValue(this.nodes[childIdx]),
          densityLevel + 1,
          lodLevel,
          desc,
          frustum,
          forceCollapse,
          lodMorphingEnabled,
          bucketCounts,
          staging,
        );
      }
    }
  }

  private selectLod(
    node: TileTreeNode,
    lodLevel: number,
    desc: WaterTileTreeTraversalDesc,
    frustum: WaterFrustum,
    forceCollapse: number,
    lodMorphingEnabled: boolean,
    bucketCounts: Int32Array,
    staging: StagingTileRecord[],
  ): void {
    if (!this.isNodeVisibleAndUnoccluded(node, frustum, desc)) return;

    const renderData = requireWaterValue(this.waterBodyRenderData[node.waterBodyIndex]);
    const { bounds } = node;
    const closestDistM = Math.sqrt(
      squaredDistancePointToBoxXZ(
        bounds.minX,
        bounds.minZ,
        bounds.maxX,
        bounds.maxZ,
        desc.observerPositionM[0],
        desc.observerPositionM[2],
      ),
    );

    if (closestDistM > WaterSurfaceQuadtree.getLodDistance(lodLevel, desc.lodScaleM)) {
      if (this.canRenderNode(node, 0, forceCollapse, renderData)) {
        this.addNodeForRender(
          node,
          renderData,
          1,
          lodLevel + 1,
          desc,
          lodMorphingEnabled,
          bucketCounts,
          staging,
        );
      } else {
        for (let i = 0; i < 4; i++) {
          const childIdx = node.children[i as 0 | 1 | 2 | 3];
          if (childIdx > 0) {
            this.selectLodRefinement(
              requireWaterValue(this.nodes[childIdx]),
              2,
              lodLevel + 1,
              desc,
              frustum,
              forceCollapse,
              lodMorphingEnabled,
              bucketCounts,
              staging,
            );
          }
        }
      }
      return;
    }

    if (lodLevel === 0) {
      if (this.canRenderNode(node, 0, forceCollapse, renderData)) {
        this.addNodeForRender(
          node,
          renderData,
          0,
          lodLevel,
          desc,
          lodMorphingEnabled,
          bucketCounts,
          staging,
        );
      }
      return;
    }

    if (
      closestDistM > WaterSurfaceQuadtree.getLodDistance(lodLevel - 1, desc.lodScaleM) ||
      lodLevel === desc.lowestLod
    ) {
      if (this.canRenderNode(node, 0, forceCollapse, renderData)) {
        this.addNodeForRender(
          node,
          renderData,
          0,
          lodLevel,
          desc,
          lodMorphingEnabled,
          bucketCounts,
          staging,
        );
      } else {
        for (let i = 0; i < 4; i++) {
          const childIdx = node.children[i as 0 | 1 | 2 | 3];
          if (childIdx > 0) {
            this.selectLodRefinement(
              requireWaterValue(this.nodes[childIdx]),
              1,
              lodLevel,
              desc,
              frustum,
              forceCollapse,
              lodMorphingEnabled,
              bucketCounts,
              staging,
            );
          }
        }
      }
      return;
    }

    if (node.hasCompleteSubtree && node.isSubtreeSameWaterBody) {
      const halfX = (bounds.maxX - bounds.minX) * 0.5;
      const halfZ = (bounds.maxZ - bounds.minZ) * 0.5;
      for (let i = 0; i < 4; i++) {
        const offset = requireWaterValue(QUAD_CHILD_OFFSETS_XZ[i]);
        const cMinX = bounds.minX + halfX * offset[0];
        const cMinZ = bounds.minZ + halfZ * offset[1];
        const implicitChild: TileTreeNode = {
          bounds: createMutableBox(
            cMinX,
            bounds.minY,
            cMinZ,
            cMinX + halfX,
            bounds.maxY,
            cMinZ + halfZ,
          ),
          waterBodyIndex: node.waterBodyIndex,
          transitionWaterBodyIndex: node.transitionWaterBodyIndex,
          parentIndex: WATER_TILE_TREE_INVALID_PARENT,
          hasCompleteSubtree: true,
          isSubtreeSameWaterBody: true,
          hasMaterial: node.hasMaterial,
          children: [0, 0, 0, 0],
          breadthFirstIndex: -1,
        };
        this.selectLod(
          implicitChild,
          lodLevel - 1,
          desc,
          frustum,
          forceCollapse,
          lodMorphingEnabled,
          bucketCounts,
          staging,
        );
      }
    } else {
      for (let i = 0; i < 4; i++) {
        const childIdx = node.children[i as 0 | 1 | 2 | 3];
        if (childIdx > 0) {
          this.selectLod(
            requireWaterValue(this.nodes[childIdx]),
            lodLevel - 1,
            desc,
            frustum,
            forceCollapse,
            lodMorphingEnabled,
            bucketCounts,
            staging,
          );
        }
      }
    }
  }

  private appendVisibleFarMeshTiles(
    desc: WaterTileTreeTraversalDesc,
    frustum: WaterFrustum,
    bucketCounts: Int32Array,
    staging: StagingTileRecord[],
  ): void {
    if (
      this.farMeshInstances.length === 0 ||
      this.farMeshMaterialIndex < 0 ||
      desc.densityCount <= 0
    ) {
      return;
    }

    const bucketIndex = this.farMeshMaterialIndex * desc.densityCount + (desc.densityCount - 1);
    const occ = desc.occlusionCullingResults;
    const farOccOffset = desc.occlusionCullingFarMeshOffset ?? 0;

    for (let i = 0; i < this.farMeshInstances.length; i++) {
      const farInst = requireWaterValue(this.farMeshInstances[i]);
      const halfExtM: Vec3 = [
        farInst.scaleXZ[0] * 0.5,
        WATER_FAR_MESH_HALF_HEIGHT_M,
        farInst.scaleXZ[1] * 0.5,
      ];
      if (!frustum.intersectBox(farInst.worldPositionM, halfExtM)) continue;
      if (
        occ !== undefined &&
        farOccOffset + i >= 0 &&
        farOccOffset + i < occ.length &&
        occ[farOccOffset + i] === true
      ) {
        continue;
      }

      bucketCounts[bucketIndex] = (bucketCounts[bucketIndex] ?? 0) + 1;
      packWaterFarMeshTileInstance(
        stagingPackScratch,
        0,
        farInst.worldPositionM,
        farInst.scaleXZ,
        this.farMeshWaterBodyIndex,
      );
      staging.push({
        bucketIndex,
        d0x: stagingPackScratch[0] ?? 0,
        d0y: stagingPackScratch[1] ?? 0,
        d0z: stagingPackScratch[2] ?? 0,
        d0w: stagingPackScratch[3] ?? 0,
        d1x: stagingPackScratch[4] ?? 0,
        d1y: stagingPackScratch[5] ?? 0,
        d1z: stagingPackScratch[6] ?? 0,
        d1w: stagingPackScratch[7] ?? 0,
        bodyIndex: this.farMeshWaterBodyIndex,
        isFarMesh: true,
      });
    }
  }

  /**
   * Traverses the finalized tile tree and horizon skirt, scattering all visible tiles into a
   * contiguous 32-byte GPU instance buffer grouped by (materialIndex, densityIndex).
   */
  buildWaterTileInstanceData(
    desc: WaterTileTreeTraversalDesc,
    numQuadsLod0 = 1 << WATER_DEFAULT_TESSELLATION_FACTOR,
  ): WaterTileTreeTraversalOutput {
    if (!this.isReadOnly) {
      throw new Error('WaterSurfaceQuadtree must be finalized via unlock() before traversal');
    }

    const numMaterials = this.waterMaterials.length;
    const densityCount = Math.max(1, Math.trunc(desc.densityCount));
    const numBuckets = numMaterials * densityCount;
    const bucketCounts = new Int32Array(numBuckets);
    const staging: StagingTileRecord[] = [];
    const frustum = desc.frustum ?? WATER_UNBOUNDED_FRUSTUM;
    const forceCollapse = desc.forceCollapseDensityLevel ?? INT32_MAX;
    const lodMorphingEnabled = desc.lodMorphingEnabled !== false;

    if (this.nodes.length > 0 && numBuckets > 0) {
      this.selectLod(
        requireWaterValue(this.nodes[0]),
        this.treeDepth,
        desc,
        frustum,
        forceCollapse,
        lodMorphingEnabled,
        bucketCounts,
        staging,
      );
    }

    this.appendVisibleFarMeshTiles(desc, frustum, bucketCounts, staging);

    const instanceCount = staging.length;
    if (instanceCount === 0) {
      return Object.freeze({
        bucketInstanceCounts: bucketCounts,
        buckets: Object.freeze([]),
        instanceBytes: new Uint8Array(0),
        instanceCount: 0,
      });
    }

    const bucketWriteOffsets = new Int32Array(numBuckets);
    const bucketFirstBody = new Int32Array(numBuckets).fill(-1);
    const bucketHasFar = new Uint8Array(numBuckets);
    for (let i = 0; i < staging.length; i++) {
      const rec = requireWaterValue(staging[i]);
      if ((bucketFirstBody[rec.bucketIndex] ?? -1) < 0) {
        bucketFirstBody[rec.bucketIndex] = rec.bodyIndex;
      }
      if (rec.isFarMesh) bucketHasFar[rec.bucketIndex] = 1;
    }

    const buckets: WaterTileRenderBucket[] = [];
    let runningOffset = 0;
    for (let matIdx = 0; matIdx < numMaterials; matIdx++) {
      const materialKey = requireWaterValue(this.waterMaterials[matIdx]);
      for (let densityIdx = 0; densityIdx < densityCount; densityIdx++) {
        const bucketIdx = matIdx * densityCount + densityIdx;
        const count = bucketCounts[bucketIdx] ?? 0;
        if (count <= 0) continue;
        bucketWriteOffsets[bucketIdx] = runningOffset;
        buckets.push(
          Object.freeze({
            bucketIndex: bucketIdx,
            materialIndex: matIdx,
            materialKey,
            densityIndex: densityIdx,
            numQuadsPerTileSide: Math.max(2, numQuadsLod0 >>> densityIdx),
            firstInstance: runningOffset,
            instanceCount: count,
            representativeBodyIndex: Math.max(0, bucketFirstBody[bucketIdx] ?? 0),
            containsFarMesh: (bucketHasFar[bucketIdx] ?? 0) !== 0,
          }),
        );
        runningOffset += count;
      }
    }

    const instanceBytes = new Uint8Array(instanceCount * WATER_MESH_INSTANCE_STRIDE_BYTES);
    const instanceFloats = new Float32Array(instanceBytes.buffer);
    for (let i = 0; i < staging.length; i++) {
      const rec = requireWaterValue(staging[i]);
      const writeIdx = bucketWriteOffsets[rec.bucketIndex] ?? 0;
      bucketWriteOffsets[rec.bucketIndex] = writeIdx + 1;
      const base = writeIdx * 8;
      instanceFloats[base] = rec.d0x;
      instanceFloats[base + 1] = rec.d0y;
      instanceFloats[base + 2] = rec.d0z;
      instanceFloats[base + 3] = rec.d0w;
      instanceFloats[base + 4] = rec.d1x;
      instanceFloats[base + 5] = rec.d1y;
      instanceFloats[base + 6] = rec.d1z;
      instanceFloats[base + 7] = rec.d1w;
    }

    return Object.freeze({
      bucketInstanceCounts: bucketCounts,
      buckets: Object.freeze(buckets),
      instanceBytes,
      instanceCount,
    });
  }

  /**
   * Queries the base water surface height at worldXZ, preserving the containing ancestor's
   * base height on partial-coverage misses so shoreline bilinear filtering never dips to zero.
   */
  queryTileBaseHeightAtLocation(worldXZ: Vec2): {
    readonly exact: boolean;
    readonly heightM: number;
  } {
    if (this.nodes.length === 0 || !this.isReadOnly) {
      return { exact: false, heightM: 0.0 };
    }
    return this.queryNodeBaseHeightRecursive(0, worldXZ);
  }

  private queryNodeBaseHeightRecursive(
    nodeIndex: number,
    worldXZ: Vec2,
  ): { readonly exact: boolean; readonly heightM: number } {
    const node = requireWaterValue(this.nodes[nodeIndex]);
    const renderData = requireWaterValue(this.waterBodyRenderData[node.waterBodyIndex]);
    if (node.hasCompleteSubtree && node.isSubtreeSameWaterBody) {
      const heightM =
        renderData.bodyType === 'river' ? node.bounds.maxY : renderData.surfaceBaseHeightM;
      return { exact: true, heightM };
    }

    const [px, pz] = worldXZ;
    for (let i = 0; i < 4; i++) {
      const childIdx = node.children[i as 0 | 1 | 2 | 3];
      if (childIdx > 0) {
        const child = requireWaterValue(this.nodes[childIdx]);
        if (
          px >= child.bounds.minX &&
          px < child.bounds.maxX &&
          pz >= child.bounds.minZ &&
          pz < child.bounds.maxZ
        ) {
          return this.queryNodeBaseHeightRecursive(childIdx, worldXZ);
        }
      }
    }

    return { exact: false, heightM: renderData.surfaceBaseHeightM };
  }

  /** Bilinearly samples tile base water heights across the 4 nearest leaf-center corners. */
  queryInterpolatedTileBaseHeightAtLocation(worldXZ: Vec2): {
    readonly valid: boolean;
    readonly heightM: number;
  } {
    if (!(this.leafSizeM > 0.0) || this.nodes.length === 0 || !this.isReadOnly) {
      return { valid: false, heightM: 0.0 };
    }

    const originX = this.tileRegionXZ.minM[0] - this.leafSizeM * 0.5;
    const originZ = this.tileRegionXZ.minM[1] - this.leafSizeM * 0.5;
    const normX = (worldXZ[0] - originX) / this.leafSizeM;
    const normZ = (worldXZ[1] - originZ) / this.leafSizeM;
    const c00X = Math.floor(normX) * this.leafSizeM + originX;
    const c00Z = Math.floor(normZ) * this.leafSizeM + originZ;

    const s00 = this.queryTileBaseHeightAtLocation([c00X, c00Z]);
    const s10 = this.queryTileBaseHeightAtLocation([c00X + this.leafSizeM, c00Z]);
    const s01 = this.queryTileBaseHeightAtLocation([c00X, c00Z + this.leafSizeM]);
    const s11 = this.queryTileBaseHeightAtLocation([c00X + this.leafSizeM, c00Z + this.leafSizeM]);

    const validCount =
      (s00.exact ? 1 : 0) + (s10.exact ? 1 : 0) + (s01.exact ? 1 : 0) + (s11.exact ? 1 : 0);
    return {
      valid: validCount === 4,
      heightM: bilerp(
        s00.heightM,
        s10.heightM,
        s01.heightM,
        s11.heightM,
        fract(normX),
        fract(normZ),
      ),
    };
  }

  queryTileBoundsAtLocation(worldXZ: Vec2): {
    readonly foundLeaf: boolean;
    readonly boundsM: WaterBounds3D | undefined;
  } {
    if (this.nodes.length === 0 || !this.isReadOnly) {
      return { foundLeaf: false, boundsM: undefined };
    }
    return this.queryNodeBoundsRecursive(0, worldXZ);
  }

  private queryNodeBoundsRecursive(
    nodeIndex: number,
    worldXZ: Vec2,
  ): { readonly foundLeaf: boolean; readonly boundsM: WaterBounds3D } {
    const node = requireWaterValue(this.nodes[nodeIndex]);
    const [px, pz] = worldXZ;
    let childCount = 0;

    for (let i = 0; i < 4; i++) {
      const childIdx = node.children[i as 0 | 1 | 2 | 3];
      if (childIdx > 0) {
        childCount++;
        const child = requireWaterValue(this.nodes[childIdx]);
        if (
          px >= child.bounds.minX &&
          px < child.bounds.maxX &&
          pz >= child.bounds.minZ &&
          pz < child.bounds.maxZ
        ) {
          return this.queryNodeBoundsRecursive(childIdx, worldXZ);
        }
      }
    }

    return { foundLeaf: childCount === 0, boundsM: freezeBounds3D(node.bounds) };
  }

  /** Computes the elevation-driven minimum LOD level and fractional morph blend factor. */
  computeWaterLodParams(observerPositionM: Vec3, lodScaleM: number): WaterLodParams {
    const sampled = this.queryInterpolatedTileBaseHeightAtLocation([
      observerPositionM[0],
      observerPositionM[2],
    ]);
    const waterHeightForLodM = sampled.heightM;
    const safeLodScaleM = Math.max(lodScaleM, 1e-6);

    let scaledAlt = Math.abs(observerPositionM[1] - waterHeightForLodM) / safeLodScaleM;
    scaledAlt = Math.max(scaledAlt - 2.0, 0.0) * 2.0;

    const maxLod = Math.max(0, this.treeDepth - 1);
    const floatLod = clampNumber(scaledAlt > 0.0 ? Math.log2(scaledAlt) : 0.0, 0.0, maxLod);

    return Object.freeze({
      lowestLod: clampNumber(Math.floor(floatLod), 0, maxLod),
      heightLodFactor: fract(floatLod),
      waterHeightForLodM,
    });
  }

  /** Returns breadth-first node AABBs (plus optional far-mesh bounds) expanded for occlusion testing. */
  computeNodeBounds(
    maxNumBounds = 0,
    occlusionExpandBoundsAmountXZM = WATER_DEFAULT_OCCLUSION_CULL_EXPAND_XZ_M,
    includeFarMeshTiles = true,
  ): { readonly bounds: readonly WaterBounds3D[]; readonly farMeshOffset: number } {
    const numNodes = this.breadthFirstOrder.length;
    const limit = maxNumBounds > 0 ? Math.min(maxNumBounds, numNodes) : numNodes;
    const result: WaterBounds3D[] = [];

    for (let i = 0; i < limit; i++) {
      const nodeIdx = requireWaterValue(this.breadthFirstOrder[i]);
      const b = requireWaterValue(this.nodes[nodeIdx]).bounds;
      if (!(b.maxY >= b.minY)) continue;
      result.push(
        Object.freeze({
          minM: Object.freeze([
            b.minX - occlusionExpandBoundsAmountXZM,
            b.minY,
            b.minZ - occlusionExpandBoundsAmountXZM,
          ] as const),
          maxM: Object.freeze([
            b.maxX + occlusionExpandBoundsAmountXZM,
            b.maxY,
            b.maxZ + occlusionExpandBoundsAmountXZM,
          ] as const),
        }),
      );
    }

    const farMeshOffset = result.length;
    if (includeFarMeshTiles) {
      for (let i = 0; i < this.farMeshInstances.length; i++) {
        const farInst = requireWaterValue(this.farMeshInstances[i]);
        const hx = farInst.scaleXZ[0] * 0.5 + occlusionExpandBoundsAmountXZM;
        const hz = farInst.scaleXZ[1] * 0.5 + occlusionExpandBoundsAmountXZM;
        result.push(
          Object.freeze({
            minM: Object.freeze([
              farInst.worldPositionM[0] - hx,
              farInst.worldPositionM[1] - WATER_FAR_MESH_HALF_HEIGHT_M,
              farInst.worldPositionM[2] - hz,
            ] as const),
            maxM: Object.freeze([
              farInst.worldPositionM[0] + hx,
              farInst.worldPositionM[1] + WATER_FAR_MESH_HALF_HEIGHT_M,
              farInst.worldPositionM[2] + hz,
            ] as const),
          }),
        );
      }
    }

    return Object.freeze({ bounds: Object.freeze(result), farMeshOffset });
  }

  getNodeCount(): number {
    return this.nodes.length;
  }

  getLeafSizeM(): number {
    return this.leafSizeM;
  }

  getMaxLeafCount(): number {
    return this.maxLeafCount;
  }

  getTreeDepth(): number {
    return this.treeDepth;
  }

  getResolutionXZ(): readonly [number, number] {
    return Object.freeze([this.extentInTilesXZ[0] * 2, this.extentInTilesXZ[1] * 2]);
  }

  getTileRegionXZ(): WaterZoneBoundsXZ {
    return this.tileRegionXZ;
  }

  getWaterMaterials(): readonly string[] {
    return Object.freeze([...this.waterMaterials]);
  }

  getFarMeshInstances(): readonly WaterFarMeshInstance[] {
    return Object.freeze([...this.farMeshInstances]);
  }

  getBoundsM(): WaterBounds3D {
    if (this.nodes.length > 0) {
      const root = requireWaterValue(this.nodes[0]).bounds;
      if (root.maxY >= root.minY) {
        return freezeBounds3D(root);
      }
    }
    return Object.freeze({
      minM: Object.freeze([-1, -1, -1] as const),
      maxM: Object.freeze([1, 1, 1] as const),
    });
  }

  getBoundsIncludingFarMeshM(): WaterBounds3D {
    const base = this.getBoundsM();
    if (this.farMeshBounds === undefined) return base;
    const f = this.farMeshBounds;
    return Object.freeze({
      minM: Object.freeze([
        Math.min(base.minM[0], f.minX),
        Math.min(base.minM[1], f.minY),
        Math.min(base.minM[2], f.minZ),
      ] as const),
      maxM: Object.freeze([
        Math.max(base.maxM[0], f.maxX),
        Math.max(base.maxM[1], f.maxY),
        Math.max(base.maxM[2], f.maxZ),
      ] as const),
    });
  }
}

function expandBoundsMaxY(
  boundsM: WaterBounds3D,
  maxWaveHeightM: number,
  alreadyExpanded?: boolean,
): WaterBounds3D {
  if (alreadyExpanded) return boundsM;
  const wavePad = Math.max(0.0, maxWaveHeightM);
  if (wavePad === 0.0) return boundsM;
  return Object.freeze({
    minM: boundsM.minM,
    maxM: Object.freeze([boundsM.maxM[0], boundsM.maxM[1] + wavePad, boundsM.maxM[2]] as const),
  });
}

/**
 * Populates a WaterSurfaceQuadtree from zone dimensions, water body footprints, overlap priority
 * bands, wave-height vertical padding, and optional ocean horizon skirts.
 */
export class WaterTileTreeBuilder {
  private config: WaterTileTreeBuilderConfig | undefined;
  private bodies: WaterTileTreeBuilderBody[] = [];
  private treeDepth = 0;

  init(config: WaterTileTreeBuilderConfig): void {
    this.config = config;
    this.bodies = [];
    const maxDim = Math.max(config.extentInTilesXZ[0] * 2, config.extentInTilesXZ[1] * 2);
    const rootDim = waterRoundUpToPowerOfTwoU32(maxDim);
    this.treeDepth = Math.max(0, Math.round(Math.log2(rootDim)));
  }

  addWaterBody(body: WaterTileTreeBuilderBody): void {
    // Custom bodies render via their own explicit mesh rather than the zone tile tree.
    if (body.bodyType === 'custom') return;
    this.bodies.push(body);
  }

  buildTileTree(quadTree: WaterSurfaceQuadtree, gridPositionXZ: Vec2): boolean {
    const cfg = this.config;
    if (cfg === undefined) return false;

    const worldExtentX = cfg.tileSizeM * cfg.extentInTilesXZ[0];
    const worldExtentZ = cfg.tileSizeM * cfg.extentInTilesXZ[1];
    if (!(worldExtentX > 0.0 && worldExtentZ > 0.0)) return false;

    const waterWorldBoxXZ: WaterZoneBoundsXZ = {
      minM: [gridPositionXZ[0] - worldExtentX, gridPositionXZ[1] - worldExtentZ],
      maxM: [gridPositionXZ[0] + worldExtentX, gridPositionXZ[1] + worldExtentZ],
    };

    quadTree.initTree(waterWorldBoxXZ, cfg.tileSizeM, cfg.extentInTilesXZ);

    let farMeshHeightM = cfg.defaultFarDistanceMeshHeightM ?? 0.0;
    let farWaterBodyIndex = cfg.farWaterBodyIndex ?? 0;
    let hasOcean = false;

    for (let i = 0; i < this.bodies.length; i++) {
      const oceanFarMesh = this.addBodyToTree(
        quadTree,
        requireWaterValue(this.bodies[i]),
        waterWorldBoxXZ,
      );
      if (oceanFarMesh !== undefined) {
        farMeshHeightM = oceanFarMesh.farMeshHeightM;
        farWaterBodyIndex = oceanFarMesh.farWaterBodyIndex;
        hasOcean = true;
      }
    }

    const farExtentM = cfg.farDistanceMeshExtentM ?? 0.0;
    if (
      cfg.farDistanceMaterialKey !== undefined &&
      (hasOcean || cfg.useFarMeshWithoutOcean === true) &&
      farExtentM > 0.0
    ) {
      quadTree.addFarMesh(
        cfg.farDistanceMaterialKey,
        cfg.waterZoneBoundsXZ,
        farExtentM,
        farMeshHeightM,
        farWaterBodyIndex,
      );
    }

    quadTree.unlock(true);
    quadTree.buildMaterialIndices();
    return true;
  }

  private addBodyToTree(
    quadTree: WaterSurfaceQuadtree,
    body: WaterTileTreeBuilderBody,
    waterWorldBoxXZ: WaterZoneBoundsXZ,
  ): { readonly farMeshHeightM: number; readonly farWaterBodyIndex: number } | undefined {
    if (body.bodyType === 'custom') return undefined;
    if (
      !boxesIntersectXZ(
        body.boundsM.minM[0],
        body.boundsM.minM[2],
        body.boundsM.maxM[0],
        body.boundsM.maxM[2],
        waterWorldBoxXZ.minM[0],
        waterWorldBoxXZ.minM[1],
        waterWorldBoxXZ.maxM[0],
        waterWorldBoxXZ.maxM[1],
      )
    ) {
      return undefined;
    }

    const maxWaveHeightM = Math.max(0.0, body.maxWaveHeightM ?? 0.0);
    const expandedBounds = expandBoundsMaxY(
      body.boundsM,
      maxWaveHeightM,
      body.boundsAreWaveExpanded,
    );
    let priority = clampNumber(
      Math.trunc(body.overlapMaterialPriority ?? 0),
      WATER_MIN_BODY_OVERLAP_PRIORITY,
      WATER_MAX_BODY_OVERLAP_PRIORITY,
    );
    const isRiver = body.bodyType === 'river';
    const riverToLakeKey = isRiver ? body.riverToLakeMaterialKey : undefined;
    const riverToOceanKey = isRiver ? body.riverToOceanMaterialKey : undefined;

    if (riverToLakeKey !== undefined || riverToOceanKey !== undefined) {
      priority += RIVER_TRANSITION_PRIORITY_BAND_OFFSET;
    }

    const renderDataIndex = quadTree.addWaterBodyRenderData({
      bodyType: body.bodyType,
      materialKey: body.materialKey,
      riverToLakeMaterialKey: riverToLakeKey,
      riverToOceanMaterialKey: riverToOceanKey,
      surfaceBaseHeightM: body.surfaceBaseHeightM,
      boundsMinYM: expandedBounds.minM[1],
      boundsMaxYM: expandedBounds.maxM[1],
      maxWaveHeightM,
      priority,
      waterBodyIndex: body.waterBodyIndex,
    });

    this.insertBodyIntoTree(quadTree, body, expandedBounds, maxWaveHeightM, renderDataIndex);

    if (body.bodyType === 'ocean') {
      return {
        farMeshHeightM: body.surfaceBaseHeightM - maxWaveHeightM,
        farWaterBodyIndex: Math.max(0, body.waterBodyIndex),
      };
    }
    return undefined;
  }

  private insertBodyIntoTree(
    quadTree: WaterSurfaceQuadtree,
    body: WaterTileTreeBuilderBody,
    expandedBounds: WaterBounds3D,
    maxWaveHeightM: number,
    renderDataIndex: number,
  ): void {
    const polyBounds =
      body.polygonBoundsM !== undefined
        ? expandBoundsMaxY(body.polygonBoundsM, maxWaveHeightM)
        : expandedBounds;

    if (body.bodyType === 'river') {
      const boxes = body.riverBoxesM;
      if (boxes !== undefined && boxes.length > 0) {
        for (let b = 0; b < boxes.length; b++) {
          quadTree.addWaterTilesInsideBounds(
            expandBoundsMaxY(requireWaterValue(boxes[b]), maxWaveHeightM),
            renderDataIndex,
          );
        }
      } else {
        quadTree.addWaterTilesInsideBounds(expandedBounds, renderDataIndex);
      }
      return;
    }

    if (body.bodyType === 'lake') {
      const batches = body.polygonBatchesXZ ?? [];
      for (let p = 0; p < batches.length; p++) {
        const poly = requireWaterValue(batches[p]);
        if (poly.length >= 3) {
          quadTree.addLake(poly, polyBounds, renderDataIndex);
        }
      }
      return;
    }

    if (body.bodyType === 'ocean') {
      quadTree.addOceanHoles(body.polygonBatchesXZ ?? [], polyBounds, renderDataIndex);
    }
  }

  getLeafSizeM(): number {
    return this.config?.tileSizeM ?? 0.0;
  }

  getMaxLeafCount(): number {
    if (this.config === undefined) return 0;
    return this.config.extentInTilesXZ[0] * this.config.extentInTilesXZ[1] * 4;
  }

  getTreeDepth(): number {
    return this.treeDepth;
  }

  getResolutionXZ(): readonly [number, number] {
    if (this.config === undefined) return Object.freeze([0, 0]);
    return Object.freeze([this.config.extentInTilesXZ[0] * 2, this.config.extentInTilesXZ[1] * 2]);
  }
}

function intersectWaterZoneBoundsXZ(
  first: WaterZoneBoundsXZ,
  second: WaterZoneBoundsXZ,
): WaterZoneBoundsXZ {
  const minXM = Math.max(first.minM[0], second.minM[0]);
  const minZM = Math.max(first.minM[1], second.minM[1]);
  const maxXM = Math.min(first.maxM[0], second.maxM[0]);
  const maxZM = Math.min(first.maxM[1], second.maxM[1]);
  if (maxXM <= minXM || maxZM <= minZM) {
    return first;
  }
  return {
    minM: [minXM, minZM],
    maxM: [maxXM, maxZM],
  };
}

/** Builds a WaterSurfaceQuadtree for a WaterZoneViewWindow and its participating water bodies. */
export function buildWaterTileTreeForWindow(
  window: WaterZoneViewWindow,
  bodies: readonly WaterTileTreeBuilderBody[],
  farOptions?: {
    readonly farDistanceMaterialKey?: string | undefined;
    readonly farDistanceMeshExtentM?: number | undefined;
    readonly defaultFarDistanceMeshHeightM?: number | undefined;
    readonly useFarMeshWithoutOcean?: boolean | undefined;
    readonly farWaterBodyIndex?: number | undefined;
  },
): WaterSurfaceQuadtree {
  const builder = new WaterTileTreeBuilder();
  builder.init({
    waterZoneBoundsXZ: window.localTessellation
      ? intersectWaterZoneBoundsXZ(window.boundsXZ, window.zoneBoundsXZ)
      : window.zoneBoundsXZ,
    extentInTilesXZ: window.extentInTilesXZ,
    tileSizeM: window.effectiveTileSizeM,
    farDistanceMaterialKey: farOptions?.farDistanceMaterialKey,
    farDistanceMeshExtentM: farOptions?.farDistanceMeshExtentM,
    defaultFarDistanceMeshHeightM: farOptions?.defaultFarDistanceMeshHeightM,
    useFarMeshWithoutOcean: farOptions?.useFarMeshWithoutOcean,
    farWaterBodyIndex: farOptions?.farWaterBodyIndex,
  });
  for (let i = 0; i < bodies.length; i++) {
    builder.addWaterBody(requireWaterValue(bodies[i]));
  }
  const tree = new WaterSurfaceQuadtree();
  builder.buildTileTree(tree, window.quadTreeCenterXZ);
  return tree;
}

/**
 * Evaluates per-view LOD parameters, resolves camera frustum culling, traverses the tile tree and
 * far-mesh skirt, and returns contiguous 32-byte instanced draw buckets paired with density meshes.
 */
export function traverseWaterTileTreeForView(
  input: WaterViewTraversalInput,
): WaterViewTraversalResult {
  const { quadTree } = input;
  const constants = resolveWaterTileLodConstants(
    quadTree.getLeafSizeM(),
    quadTree.getTreeDepth(),
    input.tessellationFactor ?? WATER_DEFAULT_TESSELLATION_FACTOR,
    input.lodScale ?? WATER_DEFAULT_LOD_SCALE,
    input.forceCollapseDensityLevel ?? WATER_FORCE_COLLAPSE_DISABLED,
  );
  const densityMeshes = createWaterDensityMeshes(constants);
  const lodParams = quadTree.computeWaterLodParams(input.observerPositionM, constants.lodScaleM);
  const resolvedFrustum =
    input.frustum ??
    (input.viewProjectionMatrix !== undefined
      ? extractWaterFrustumFromViewProjection(input.viewProjectionMatrix)
      : undefined) ??
    WATER_UNBOUNDED_FRUSTUM;

  const traversalOutput = quadTree.buildWaterTileInstanceData(
    {
      lowestLod: lodParams.lowestLod,
      lodCount: quadTree.getTreeDepth(),
      densityCount: constants.densityCount,
      heightMorph: lodParams.heightLodFactor,
      forceCollapseDensityLevel: constants.forceCollapseDensityLevel,
      lodScaleM: constants.lodScaleM,
      observerPositionM: input.observerPositionM,
      frustum: resolvedFrustum,
      waterInfoBoundsXZ: input.waterInfoBoundsXZ ?? quadTree.getTileRegionXZ(),
      lodMorphingEnabled: input.lodMorphingEnabled !== false,
      occlusionCullingResults: input.occlusionCullingResults,
      occlusionCullingFarMeshOffset: input.occlusionCullingFarMeshOffset,
    },
    constants.numQuadsLod0,
  );

  return Object.freeze({
    ...traversalOutput,
    constants,
    lodParams,
    densityMeshes,
  });
}
