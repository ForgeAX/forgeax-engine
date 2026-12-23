// Pure 1:1 SI-metric (m) & ForgeaX RH Y-up (+X right, +Y up, -Z forward, +Y CCW front-face) TypeScript translation of WaterMesh & CPU WaterQuadTree:
// - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterQuadTree.h (lines 15-363)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterQuadTree.cpp (lines 11-1112)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterQuadTreeBuilder.h (lines 12-61)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterQuadTreeBuilder.cpp (lines 11-226)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterMeshComponent.h (lines 63-95, 107-158)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterMeshComponent.cpp (lines 22-40, 205-246, 339-612)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterMeshSceneProxy.h (lines 24-98)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterMeshSceneProxy.cpp (lines 165-248, 486-706, 1184-1217, 1339-1358)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Public/WaterVertexFactory.h (lines 37-161)
// - Engine/Source/Runtime/Core/Public/GenericPlatform/GenericPlatformMath.h (Frac lines 450-459, ReverseMortonCode2 lines 847-855)
// - Engine/Source/Runtime/Engine/Private/ConvexVolume.cpp (FConvexVolume::IntersectBox, lines 160-223)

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

/**  WaterInstanceDataBuffers compact stride: 2 x float4 = 32 bytes per QuadTree / FarMesh tile instance. */
export const WATER_MESH_INSTANCE_STRIDE_BYTES = 32;

/**  WaterQuadTree.cpp:88 + FarMesh bit in InstanceData1.x. */
export const WATER_TILE_INSTANCE_FLAGS = Object.freeze({
  SHOULD_MORPH: 1 << 8,
  CAN_MORPH_TWICE: 1 << 9,
  FAR_MESH: 1 << 10,
} as const);

export interface WaterMeshInstanceDrawUpload {
  /** Packed 32-byte (2 x vec4<f32>) tile instances using WaterInstanceDataBuffers. */
  readonly instanceBytes: Uint8Array;
  readonly instanceCount: number;
}

const tilePackScratchBuffer = new ArrayBuffer(4);
const tilePackU32View = new Uint32Array(tilePackScratchBuffer);
const tilePackF32View = new Float32Array(tilePackScratchBuffer);

function bitcastUint32ToFloat32(word: number): number {
  tilePackU32View[0] = word >>> 0;
  return tilePackF32View[0] ?? 0;
}

export interface WaterQuadTreeTileInstanceInput {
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
 * Packs one 32-byte (2 x vec4<f32>) QuadTree tile instance using WaterQuadTree::AddNodeForRender
 * (WaterQuadTree.cpp:74-95 & WaterMeshVertexFactory:354-370).
 */
export function packWaterQuadTreeTileInstance(
  targetFloats: Float32Array,
  floatOffset: number,
  input: WaterQuadTreeTileInstanceInput,
): void {
  const lodByte = Math.max(0, Math.min(255, Math.trunc(input.lodLevel))) & 0xff;
  const morphBits =
    (input.shouldMorph ? WATER_TILE_INSTANCE_FLAGS.SHOULD_MORPH : 0) |
    (input.canMorphTwice ? WATER_TILE_INSTANCE_FLAGS.CAN_MORPH_TWICE : 0);
  const explicitWaveBody =
    input.waveBodyIndex !== undefined && input.waveBodyIndex !== input.waterBodyIndex
      ? (Math.max(0, Math.trunc(input.waveBodyIndex)) & 0xffff) << 16
      : 0;
  const packedChannel = (lodByte | morphBits | explicitWaveBody) >>> 0;

  targetFloats[floatOffset + 0] = input.translationWorldM[0];
  targetFloats[floatOffset + 1] = input.translationWorldM[1];
  targetFloats[floatOffset + 2] = input.translationWorldM[2];
  targetFloats[floatOffset + 3] = bitcastUint32ToFloat32(
    Math.max(0, Math.trunc(input.waterBodyIndex)),
  );

  targetFloats[floatOffset + 4] = bitcastUint32ToFloat32(packedChannel);
  targetFloats[floatOffset + 5] = input.heightLodFactor;
  targetFloats[floatOffset + 6] = input.scaleXZ[0];
  targetFloats[floatOffset + 7] = input.scaleXZ[1];
}

/**
 * Packs one 32-byte (2 x vec4<f32>) Ocean FarMesh tile instance using WaterQuadTree::BuildWaterTileInstanceData
 * (WaterQuadTree.cpp:808-809) with WATER_TILE_INSTANCE_FLAGS.FAR_MESH bit set.
 */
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
  targetFloats[floatOffset + 3] = bitcastUint32ToFloat32(Math.max(0, Math.trunc(waterBodyIndex)));

  targetFloats[floatOffset + 4] = bitcastUint32ToFloat32(WATER_TILE_INSTANCE_FLAGS.FAR_MESH);
  targetFloats[floatOffset + 5] = 0;
  targetFloats[floatOffset + 6] = scaleXZ[0];
  targetFloats[floatOffset + 7] = scaleXZ[1];
}

/**  WaterQuadTree::INVALID_PARENT = 0xFFFFFFF (WaterQuadTree.h:87). */
export const WATER_QUADTREE_INVALID_PARENT = 0x0fffffff;

/**  WaterMesh::TessellationFactor defaults & bounded clamp [1, MAX_WATER_MESH_TESSELLATION_FACTOR]. */
export const WATER_DEFAULT_TESSELLATION_FACTOR = 6;
export const WATER_MIN_TESSELLATION_FACTOR = 1;
export const WATER_MAX_TESSELLATION_FACTOR = MAX_WATER_MESH_TESSELLATION_FACTOR;

/**  WaterMesh::LODScale default = 1.0, ClampMin = 0.5 (WaterMeshComponent.h:156-157, WaterMeshSceneProxy.cpp:176). */
export const WATER_DEFAULT_LOD_SCALE = 1.0;
export const WATER_MIN_LOD_SCALE = 0.5;

/**  WaterMesh::ForceCollapseDensityLevel = -1 (disabled -> INT32_MAX) (WaterMeshComponent.h:88, WaterMeshSceneProxy.cpp:183-186). */
export const WATER_FORCE_COLLAPSE_DISABLED = -1;
const INT32_MAX = 0x7fffffff;
const INT16_MIN = -32768;

/**  WaterQuadTreeBuilder.cpp:53-54 — user-defined OverlapMaterialPriority clamp range [-8192, 8191]. */
export const WATER_MIN_BODY_OVERLAP_PRIORITY = -8192;
export const WATER_MAX_BODY_OVERLAP_PRIORITY = 8191;
const WATER_RIVER_TRANSITION_PRIORITY_SHIFT =
  WATER_MAX_BODY_OVERLAP_PRIORITY - WATER_MIN_BODY_OVERLAP_PRIORITY + 1;

/**  WaterQuadTree.cpp:703-704, 786 — FarMesh vertical half-extent = 1.0 cm -> 0.01 m. */
export const WATER_FAR_MESH_HALF_HEIGHT_M = 0.01;

/**  WaterQuadTree.cpp:997 — AddOceanRecursive leaf shrink = LeafSize * 0.25. */
const OCEAN_LEAF_SHRINK_FACTOR = 0.25;

/**  WaterQuadTree.cpp:1058 — AddLakeRecursive leaf shrink = LeafSize * 0.01. */
const LAKE_LEAF_SHRINK_FACTOR = 0.01;

/**  WaterQuadTree.cpp:996, 1057 — AreaEpsilon = BoxArea * 0.0001. */
const POLY_SPLIT_AREA_EPSILON_RATIO = 0.0001;

/**  WaterMeshSceneProxy.cpp:152 — r.Water.WaterMesh.OcclusionCullExpandBoundsAmountXY = 4800.0 cm -> 48.0 m. */
export const WATER_DEFAULT_OCCLUSION_CULL_EXPAND_XZ_M = 48.0;

/**
 * 8 surrounding FarMesh skirt offsets around WaterZoneBounds2D in ForgeaX horizontal (X, Z) coordinates.
 */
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

export type WaterQuadTreeBodyKind = 'river' | 'lake' | 'ocean';

/**
 * 1:1 WaterBodyRenderData (WaterQuadTree.h:15-74) in SI meters and ForgeaX Y-up.
 */
export interface WaterBodyRenderDataInput {
  readonly bodyType: WaterQuadTreeBodyKind;
  readonly materialKey: string | undefined;
  readonly riverToLakeMaterialKey?: string | undefined;
  readonly riverToOceanMaterialKey?: string | undefined;
  /** World Y height of the water surface plane (Lake / Ocean). */
  readonly surfaceBaseHeightM: number;
  readonly boundsMinYM: number;
  readonly boundsMaxYM: number;
  readonly maxWaveHeightM: number;
  readonly priority: number;
  /** Persistent row index in GPU WaterBodyData SSBO (@group(1) @binding(1)). */
  readonly waterBodyIndex: number;
}

export interface WaterBodyRenderData extends WaterBodyRenderDataInput {
  materialIndex: number;
  riverToLakeMaterialIndex: number;
  riverToOceanMaterialIndex: number;
}

/**
 * Base [-0.5, 0.5]^2 Morton Z-order tile mesh for one density level (WaterVertexFactory.h:37-161).
 */
export interface WaterTileMesh {
  readonly numQuadsPerSide: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly positions: Float32Array;
  readonly indices: Uint16Array | Uint32Array;
  readonly meshAsset: MeshAsset;
}

/**
 * Inward-pointing frustum half-space plane: dot(normal, pointM) + constant >= 0 inside frustum.
 */
export interface WaterFrustumPlane {
  readonly normal: Vec3;
  readonly constant: number;
}

/**
 * 6-plane convex frustum volume using FConvexVolume::IntersectBox (ConvexVolume.cpp:160-223).
 */
export interface WaterFrustum {
  readonly planes: readonly WaterFrustumPlane[];
  intersectBox(centerM: Vec3, halfExtentM: Vec3): boolean;
}

/**
 * 1:1 FViewWaterQuadTree::WaterLODParams (WaterMeshSceneProxy.h:44-49, WaterMeshSceneProxy.cpp:1339-1358).
 */
export interface WaterLodParams {
  readonly lowestLod: number;
  readonly heightLodFactor: number;
  readonly waterHeightForLodM: number;
}

/**
 * 1:1 WaterQuadTreeConstants (WaterMeshSceneProxy.h:24-38, WaterMeshSceneProxy.cpp:175-190).
 */
export interface WaterQuadTreeConstants {
  readonly lodScaleM: number;
  readonly numQuadsLod0: number;
  readonly densityCount: number;
  readonly forceCollapseDensityLevel: number;
}

/**
 * 1:1 WaterQuadTree::FTraversalDesc (WaterQuadTree.h:116-138).
 */
export interface WaterQuadTreeTraversalDesc {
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

/**
 * Batched instanced draw descriptor for one (MaterialIndex, DensityIndex) bucket
 * (WaterMeshSceneProxy.cpp:588-702).
 */
export interface WaterQuadTreeRenderBucket {
  readonly bucketIndex: number;
  readonly materialIndex: number;
  readonly materialKey: string;
  readonly densityIndex: number;
  readonly numQuadsPerTileSide: number;
  readonly firstInstance: number;
  readonly instanceCount: number;
  /** Representative GPU WaterBodyData index for draw-level uniform fallback (FarMesh / single-body draws). */
  readonly representativeBodyIndex: number;
  readonly containsFarMesh: boolean;
}

/**
 * 1:1 WaterQuadTree::FTraversalOutput + sorted contiguous 32-byte WaterInstanceDataBuffers upload
 * (WaterQuadTree.h:98-113, WaterMeshSceneProxy.cpp:588-705).
 */
export interface WaterQuadTreeTraversalOutput extends WaterMeshInstanceDrawUpload {
  readonly bucketInstanceCounts: Int32Array;
  readonly buckets: readonly WaterQuadTreeRenderBucket[];
}

export interface WaterFarMeshInstance {
  readonly worldPositionM: Vec3;
  readonly scaleXZ: Vec2;
}

/**
 * 1:1 WaterQuadTreeBuilder::WaterBody (WaterQuadTreeBuilder.h:16-36, WaterMeshComponent.cpp:341-546).
 */
export interface WaterQuadTreeBuilderBody {
  readonly bodyType: WaterBodyType;
  readonly materialKey: string | undefined;
  readonly riverToLakeMaterialKey?: string | undefined;
  readonly riverToOceanMaterialKey?: string | undefined;
  readonly boundsM: WaterBounds3D;
  readonly overlapMaterialPriority?: number | undefined;
  readonly waterBodyIndex: number;
  readonly surfaceBaseHeightM: number;
  readonly maxWaveHeightM?: number | undefined;
  /** When true, boundsM already includes +maxWaveHeightM vertical expansion (prevents double-padding). */
  readonly boundsAreWaveExpanded?: boolean | undefined;
  /** Closed 2D polygon batches in world XZ meters (Lake convex hulls/spline ring, or single Ocean coastline ring). */
  readonly polygonBatchesXZ?: readonly (readonly Vec2[])[] | undefined;
  /** Optional explicit 3D polygon bounds (defaults to boundsM expanded upward by maxWaveHeightM). */
  readonly polygonBoundsM?: WaterBounds3D | undefined;
  /** Per-segment or fallback 3D AABBs in world meters for River bodies (WaterMeshComponent.cpp:366-404). */
  readonly riverBoxesM?: readonly WaterBounds3D[] | undefined;
}

export interface WaterQuadTreeBuilderConfig {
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
  readonly quadTree: WaterQuadTree;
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

export interface WaterViewTraversalResult extends WaterQuadTreeTraversalOutput {
  readonly constants: WaterQuadTreeConstants;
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

interface QuadTreeNode {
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

function ueFrac(value: number): number {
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

/** 1:1 TBox::IntersectXY & TBox2::Intersect (Box.h:836-853, Box2D.h:599-612): inclusive edge overlap. */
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

/** 1:1 FBox2D::ComputeSquaredDistanceToPoint (Box2D.h:205-225). */
function computeSquaredDistanceToBoxXZ(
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
 * 1:1 FMath::ReverseMortonCode2 (GenericPlatformMath.h:847-855).
 * Compacts even bits of a 32-bit unsigned Morton index into a 16-bit coordinate.
 */
export function reverseMortonCode2(code: number): number {
  let x = (code >>> 0) & 0x55555555;
  x = ((x ^ (x >>> 1)) & 0x33333333) >>> 0;
  x = ((x ^ (x >>> 2)) & 0x0f0f0f0f) >>> 0;
  x = ((x ^ (x >>> 4)) & 0x00ff00ff) >>> 0;
  x = ((x ^ (x >>> 8)) & 0x0000ffff) >>> 0;
  return x;
}

/**
 * 1:1 WaterMesh vertex buffer + WaterMesh index buffer (WaterVertexFactory.h:37-161) in ForgeaX RH Y-up:
 * - Local vertex positions lie strictly in [-0.5, 0.5]^2 on (X, Z) with Y = 0;
 * - Indices are ordered by 2D Morton Z-order (`ReverseMortonCode2(Morton)`, `ReverseMortonCode2(Morton >> 1)`);
 * - Checkerboard alternating diagonal (`((squareX + squareZ) & 1) !== 0`) guarantees symmetric 4-way LOD morphing
 *   and +Y upward CCW front-facing triangles: (B - A) x (C - A) = (0, +dx * dz, 0).
 */
export function createWaterTileMesh(numQuadsPerSide: number): WaterTileMesh {
  const quads = Math.max(1, Math.trunc(numQuadsPerSide));
  const cached = tileMeshCache.get(quads);
  if (cached !== undefined) {
    return cached;
  }

  const numVertsPerSide = quads + 1;
  const vertexCount = numVertsPerSide * numVertsPerSide;
  const indexCount = quads * quads * 6;
  const positions = new Float32Array(vertexCount * 3);
  const interleaved8 = new Float32Array(vertexCount * 8);

  for (let vertZ = 0; vertZ < numVertsPerSide; vertZ++) {
    const v = vertZ / quads;
    const posZ = v - 0.5;
    for (let vertX = 0; vertX < numVertsPerSide; vertX++) {
      const u = vertX / quads;
      const posX = u - 0.5;
      const vIdx = vertZ * numVertsPerSide + vertX;
      const pBase = vIdx * 3;
      positions[pBase] = posX;
      positions[pBase + 1] = 0.0;
      positions[pBase + 2] = posZ;

      const iBase = vIdx * 8;
      interleaved8[iBase] = posX;
      interleaved8[iBase + 1] = 0.0;
      interleaved8[iBase + 2] = posZ;
      interleaved8[iBase + 3] = 0.0;
      interleaved8[iBase + 4] = 1.0;
      interleaved8[iBase + 5] = 0.0;
      interleaved8[iBase + 6] = u;
      interleaved8[iBase + 7] = v;
    }
  }

  // WaterVertexFactory.h:46-53: uint16 when NumQuadsPerSide < 256 (vertexCount <= 65536), else uint32.
  const indices = quads < 256 ? new Uint16Array(indexCount) : new Uint32Array(indexCount);
  const mortonLimit = waterRoundUpToPowerOfTwoU32(quads);
  const totalMortonCodes = mortonLimit * mortonLimit;
  let writeOffset = 0;

  for (let morton = 0; morton < totalMortonCodes; morton++) {
    const squareX = reverseMortonCode2(morton);
    const squareZ = reverseMortonCode2(morton >>> 1);
    if (squareX >= quads || squareZ >= quads) {
      continue;
    }
    const forwardDiagonal = ((squareX + squareZ) & 1) !== 0;
    const index0 = squareX + squareZ * numVertsPerSide;
    const index1 = index0 + 1;
    const index2 = index0 + numVertsPerSide;
    const index3 = index2 + 1;

    indices[writeOffset] = index3;
    indices[writeOffset + 1] = index1;
    indices[writeOffset + 2] = forwardDiagonal ? index2 : index0;
    indices[writeOffset + 3] = index0;
    indices[writeOffset + 4] = index2;
    indices[writeOffset + 5] = forwardDiagonal ? index1 : index3;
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

/**
 * 1:1 WaterMesh proxy constructor density ladder (WaterMeshSceneProxy.cpp:175-190, 211-227).
 */
export function resolveWaterQuadTreeConstants(
  leafSizeM: number,
  treeDepth: number,
  tessellationFactor = WATER_DEFAULT_TESSELLATION_FACTOR,
  lodScale = WATER_DEFAULT_LOD_SCALE,
  forceCollapseDensityLevel = WATER_FORCE_COLLAPSE_DISABLED,
): WaterQuadTreeConstants {
  const clampedTess = clampNumber(
    Math.trunc(tessellationFactor),
    WATER_MIN_TESSELLATION_FACTOR,
    WATER_MAX_TESSELLATION_FACTOR,
  );
  const numQuadsLod0 = 1 << clampedTess;
  const safeLeafSizeM = leafSizeM > 0 ? leafSizeM : WATER_DEFAULT_TILE_SIZE_M;
  const lodScaleM = safeLeafSizeM * Math.max(lodScale, WATER_MIN_LOD_SCALE);
  const effectiveTreeDepth = Math.max(1, Math.trunc(treeDepth));
  const densityCount = Math.max(1, Math.min(effectiveTreeDepth, clampedTess));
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

/**
 * Builds the density tile mesh ladder d in [0 .. densityCount - 1] with numQuads = max(2, numQuadsLod0 >> d)
 * (WaterMeshSceneProxy.cpp:211-227). FarMesh strictly binds densityMeshes[densityCount - 1].
 */
export function createWaterDensityMeshes(
  constants: WaterQuadTreeConstants,
): readonly WaterTileMesh[] {
  const meshes: WaterTileMesh[] = [];
  for (let d = 0; d < constants.densityCount; d++) {
    const numQuads = Math.max(2, constants.numQuadsLod0 >>> d);
    meshes.push(createWaterTileMesh(numQuads));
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
  if (!Number.isFinite(a + b + c + d)) {
    return undefined;
  }
  const len = Math.hypot(a, b, c);
  if (len <= 1e-12) {
    return undefined;
  }
  const inv = 1.0 / len;
  return Object.freeze({
    normal: Object.freeze([a * inv, b * inv, c * inv] as const),
    constant: d * inv,
  });
}

/**
 * Creates a 6-plane frustum volume from inward-pointing planes (dot(normal, p) + constant >= 0).
 * Implementation of FConvexVolume::IntersectBox (ConvexVolume.cpp:194-207).
 */
export function createWaterFrustumFromPlanes(planes: readonly WaterFrustumPlane[]): WaterFrustum {
  const frozenPlanes = Object.freeze([...planes]);
  return Object.freeze({
    planes: frozenPlanes,
    intersectBox(centerM: Vec3, halfExtentM: Vec3): boolean {
      const cx = centerM[0];
      const cy = centerM[1];
      const cz = centerM[2];
      const ex = Math.abs(halfExtentM[0]);
      const ey = Math.abs(halfExtentM[1]);
      const ez = Math.abs(halfExtentM[2]);
      for (let i = 0; i < frozenPlanes.length; i++) {
        const plane = requireWaterValue(frozenPlanes[i]);
        const nx = plane.normal[0];
        const ny = plane.normal[1];
        const nz = plane.normal[2];
        const signedDist = nx * cx + ny * cy + nz * cz + plane.constant;
        const pushOut = Math.abs(nx) * ex + Math.abs(ny) * ey + Math.abs(nz) * ez;
        if (signedDist + pushOut < 0.0) {
          return false;
        }
      }
      return true;
    },
  });
}

/**
 * Extracts 6 inward-pointing WebGPU clip-space frustum planes (-w <= x,y <= w, 0 <= z <= w)
 * from a column-major 4x4 view-projection matrix (handles both standard [0, 1] and Reversed-Z [1, 0]).
 */
export function extractWaterFrustumFromViewProjection(
  viewProj: ArrayLike<number>,
): WaterFrustum | undefined {
  if (viewProj.length < 16) {
    return undefined;
  }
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
    if (plane === undefined) {
      return undefined;
    }
    validPlanes.push(plane);
  }
  return createWaterFrustumFromPlanes(validPlanes);
}

/**
 * 1:1 SplitPolyWithLine (WaterQuadTree.cpp:935-978) on horizontal (X, Z) polygon vertices.
 */
function splitPolyWithLineXZ(
  poly: readonly Vec2[],
  linePointXZ: Vec2,
  splitAlongZ: boolean,
): { readonly poly0: Vec2[]; readonly poly1: Vec2[] } {
  const numVerts = poly.length;
  const poly0: Vec2[] = [];
  const poly1: Vec2[] = [];
  if (numVerts === 0) {
    return { poly0, poly1 };
  }

  const planeDist = new Float64Array(numVerts);
  for (let i = 0; i < numVerts; i++) {
    const pt = requireWaterValue(poly[i]);
    planeDist[i] = splitAlongZ ? pt[1] - linePointXZ[1] : pt[0] - linePointXZ[0];
  }

  for (let cur = 0; cur < numVerts; cur++) {
    const curPt = requireWaterValue(poly[cur]);
    const curDist = planeDist[cur] ?? 0.0;
    if (curDist > 0.0) {
      poly0.push(curPt);
    } else if (curDist < 0.0) {
      poly1.push(curPt);
    } else {
      // A vertex lying directly on the split line bounds both half-spaces;
      // omitting it from poly0 drops the positive half whenever edges meet the line at a vertex.
      poly0.push(curPt);
      poly1.push(curPt);
    }

    const next = (cur + 1) % numVerts;
    const nextDist = planeDist[next] ?? 0.0;
    if (curDist * nextDist < 0.0) {
      const nextPt = requireWaterValue(poly[next]);
      const alpha = -curDist / (nextDist - curDist);
      const hitPt: Vec2 = [
        curPt[0] + (nextPt[0] - curPt[0]) * alpha,
        curPt[1] + (nextPt[1] - curPt[1]) * alpha,
      ];
      poly0.push(hitPt);
      poly1.push(hitPt);
    }
  }

  return { poly0, poly1 };
}

/**
 * 1:1 CalcPoly2DArea (WaterQuadTree.cpp:980-990) shifted to poly[0] local origin
 * to eliminate LWC large-coordinate catastrophic cancellation (V3-NEW-03).
 */
function calcPoly2DAreaXZ(poly: readonly Vec2[]): number {
  const count = poly.length;
  if (count < 3) {
    return 0.0;
  }
  const origin = requireWaterValue(poly[0]);
  const ox = origin[0];
  const oz = origin[1];
  let resultArea = 0.0;
  for (let i = 0, j = count - 1; i < count; j = i++) {
    const vert0 = requireWaterValue(poly[i]);
    const vert1 = requireWaterValue(poly[j]);
    const v0x = vert0[0] - ox;
    const v0z = vert0[1] - oz;
    const v1x = vert1[0] - ox;
    const v1z = vert1[1] - oz;
    resultArea += v1x * v0z - v0x * v1z;
  }
  return resultArea * 0.5;
}

function normalizePositivePolyXZ(poly: readonly Vec2[]): readonly Vec2[] {
  if (poly.length < 3) {
    return poly;
  }
  return calcPoly2DAreaXZ(poly) < 0.0 ? [...poly].reverse() : poly;
}

function createEmptyNode(bounds: MutableBox3D, parentIndex: number): QuadTreeNode {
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

function canNodesMerge(a: QuadTreeNode, b: QuadTreeNode): boolean {
  return (
    a.waterBodyIndex === b.waterBodyIndex &&
    a.transitionWaterBodyIndex === b.transitionWaterBodyIndex
  );
}

/**
 * 1:1 CPU WaterQuadTree (WaterQuadTree.h:85-363, WaterQuadTree.cpp:11-1112).
 */
export class WaterQuadTree {
  private treeDepth = 0;
  private leafSizeM = 0;
  private maxLeafCount = 0;
  private extentInTilesXZ: readonly [number, number] = [0, 0];
  private tileRegionXZ: WaterZoneBoundsXZ = { minM: [0, 0], maxM: [0, 0] };
  private nodes: QuadTreeNode[] = [];
  private waterBodyRenderData: WaterBodyRenderData[] = [];
  private waterMaterials: string[] = [];
  private breadthFirstOrder: number[] = [];
  private farMeshInstances: WaterFarMeshInstance[] = [];
  private farMeshMaterialKey: string | undefined;
  private farMeshMaterialIndex = -1;
  private farMeshBounds: MutableBox3D | undefined;
  private farMeshWaterBodyIndex = 0;
  private isReadOnly = true;

  /** 1:1 WaterQuadTree::GetLODDistance (WaterQuadTree.h:213). */
  static getLodDistance(lodLevel: number, lodScaleM: number): number {
    return 2 ** (lodLevel + 1) * lodScaleM;
  }

  /** 1:1 WaterQuadTree::InitTree (WaterQuadTree.cpp:466-522). */
  initTree(
    boundsXZ: WaterZoneBoundsXZ,
    tileSizeM: number,
    extentInTilesXZ: readonly [number, number],
  ): void {
    const area = (boundsXZ.maxM[0] - boundsXZ.minM[0]) * (boundsXZ.maxM[1] - boundsXZ.minM[1]);
    if (!(area > 0.0) || !(tileSizeM > 0.0) || extentInTilesXZ[0] <= 0 || extentInTilesXZ[1] <= 0) {
      throw new Error(
        'WaterQuadTree.initTree requires positive bounds area, tileSizeM, and extentInTilesXZ',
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

    // Slot 0: defaulted "null" render data with INT16_MIN priority (WaterQuadTree.cpp:503-505).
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
    this.nodes = [createEmptyNode(rootBounds, WATER_QUADTREE_INVALID_PARENT)];
    this.isReadOnly = false;
  }

  private clearFarMesh(): void {
    this.farMeshInstances = [];
    this.farMeshMaterialKey = undefined;
    this.farMeshMaterialIndex = -1;
    this.farMeshBounds = undefined;
    this.farMeshWaterBodyIndex = 0;
  }

  /** 1:1 WaterQuadTree::AddWaterBodyRenderData (WaterQuadTree.h:165). */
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

  /** 1:1 WaterQuadTree::AddWaterTilesInsideBounds (WaterQuadTree.cpp:657-662). */
  addWaterTilesInsideBounds(boundsM: WaterBounds3D, waterBodyRenderDataIndex: number): void {
    if (this.isReadOnly || this.nodes.length === 0) {
      return;
    }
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

  /** 1:1 WaterQuadTree::AddOcean (WaterQuadTree.cpp:664-670). */
  addOcean(
    polyXZ: readonly Vec2[],
    oceanBoundsM: WaterBounds3D,
    waterBodyRenderDataIndex: number,
  ): void {
    this.addOceanHoles(polyXZ.length >= 3 ? [polyXZ] : [], oceanBoundsM, waterBodyRenderDataIndex);
  }

  /**
   * 1:1 WaterQuadTree::AddOcean (WaterQuadTree.cpp:664-670, 992-1051) generalized cleanly to 0..N
   * interior island coastline cutouts: carves dry land inside each island polygon and fills water
   * tiles outside within oceanBoundsM shrunk by LeafSize * 0.25.
   */
  addOceanHoles(
    islandPolysXZ: readonly (readonly Vec2[])[],
    oceanBoundsM: WaterBounds3D,
    waterBodyRenderDataIndex: number,
  ): void {
    if (this.isReadOnly || this.nodes.length === 0) {
      return;
    }
    const boxXZ: WaterZoneBoundsXZ = {
      minM: [oceanBoundsM.minM[0], oceanBoundsM.minM[2]],
      maxM: [oceanBoundsM.maxM[0], oceanBoundsM.maxM[2]],
    };
    const yBoundsM: readonly [number, number] = [oceanBoundsM.minM[1], oceanBoundsM.maxM[1]];
    const positivePolys: (readonly Vec2[])[] = [];
    for (let i = 0; i < islandPolysXZ.length; i++) {
      const poly = islandPolysXZ[i];
      if (poly !== undefined && poly.length >= 3) {
        positivePolys.push(normalizePositivePolyXZ(poly));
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

  /** 1:1 WaterQuadTree::AddLake (WaterQuadTree.cpp:672-678). */
  addLake(
    polyXZ: readonly Vec2[],
    lakeBoundsM: WaterBounds3D,
    waterBodyRenderDataIndex: number,
  ): void {
    if (this.isReadOnly || this.nodes.length === 0 || polyXZ.length < 3) {
      return;
    }
    const positivePoly = normalizePositivePolyXZ(polyXZ);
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

  /** 1:1 WaterQuadTree::AddFarMesh (WaterQuadTree.cpp:680-723). */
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

  /** 1:1 WaterQuadTree::Unlock (WaterQuadTree.cpp:524-655). */
  unlock(pruneRedundantNodes = true): void {
    if (pruneRedundantNodes && this.nodes.length > 1) {
      this.pruneRedundantSubtrees();
    }
    this.buildBreadthFirstOrder();
    this.isReadOnly = true;
  }

  private swapRemoveNode(nodeIndex: number, endIndex: number): void {
    if (nodeIndex === endIndex) {
      return;
    }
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
    if (this.nodes.length === 0) {
      return;
    }
    const queue = new Int32Array(this.nodes.length);
    let front = 0;
    let count = 0;
    queue[0] = 0;
    count = 1;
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

  /** 1:1 WaterQuadTree::BuildMaterialIndices (WaterQuadTree.cpp:725-762). */
  buildMaterialIndices(): void {
    const matToIdx = new Map<string, number>();
    const resolveIdx = (key: string | undefined): number => {
      if (key === undefined || key.length === 0) {
        return -1;
      }
      const existing = matToIdx.get(key);
      if (existing !== undefined) {
        return existing;
      }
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

  private updateNodeOverlapAndPriority(node: QuadTreeNode, incomingIndex: number): void {
    const incoming = requireWaterValue(this.waterBodyRenderData[incomingIndex]);
    const current = requireWaterValue(this.waterBodyRenderData[node.waterBodyIndex]);

    // WaterQuadTree.cpp:308-323: River -> Lake/Ocean transition material arbitration.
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

  /** 1:1 WaterQuadTree::FNode::AddNodes (WaterQuadTree.cpp:299-402). */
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
    if (lodLevel === 0) {
      return;
    }

    const halfSizeX = (node.bounds.maxX - node.bounds.minX) * 0.5;
    const halfSizeZ = (node.bounds.maxZ - node.bounds.minZ) * 0.5;
    let prevChild: QuadTreeNode | undefined;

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
        if (prevChild === undefined) {
          prevChild = childNode;
        }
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
    if (maxX < minX || maxZ < minZ) {
      return;
    }
    this.addWaterTilesInsideBounds(
      {
        minM: [minX, yBoundsM[0], minZ],
        maxM: [maxX, yBoundsM[1], maxZ],
      },
      waterBodyRenderDataIndex,
    );
  }

  /** 1:1 WaterQuadTree::AddOceanRecursive (WaterQuadTree.cpp:992-1051). */
  private addOceanHolesRecursive(
    polysXZ: readonly (readonly Vec2[])[],
    boxXZ: WaterZoneBoundsXZ,
    yBoundsM: readonly [number, number],
    hSplit: boolean,
    depth: number,
    waterBodyRenderDataIndex: number,
  ): void {
    const boxArea = (boxXZ.maxM[0] - boxXZ.minM[0]) * (boxXZ.maxM[1] - boxXZ.minM[1]);
    if (!(boxArea > 0.0)) {
      return;
    }
    const areaEpsilon = boxArea * POLY_SPLIT_AREA_EPSILON_RATIO;
    const shrinkM = this.leafSizeM * OCEAN_LEAF_SHRINK_FACTOR;

    if (depth === 0) {
      let totalLandArea = 0.0;
      for (let i = 0; i < polysXZ.length; i++) {
        totalLandArea += calcPoly2DAreaXZ(requireWaterValue(polysXZ[i]));
      }
      if (totalLandArea < boxArea - areaEpsilon) {
        this.submitShrunkTileBox(boxXZ, yBoundsM, shrinkM, waterBodyRenderDataIndex);
      }
      return;
    }

    const centerX = (boxXZ.minM[0] + boxXZ.maxM[0]) * 0.5;
    const centerZ = (boxXZ.minM[1] + boxXZ.maxM[1]) * 0.5;
    const polys0: (readonly Vec2[])[] = [];
    const polys1: (readonly Vec2[])[] = [];
    let area0 = 0.0;
    let area1 = 0.0;
    for (let i = 0; i < polysXZ.length; i++) {
      const { poly0, poly1 } = splitPolyWithLineXZ(
        requireWaterValue(polysXZ[i]),
        [centerX, centerZ],
        hSplit,
      );
      const a0 = calcPoly2DAreaXZ(poly0);
      if (a0 > 0.0) {
        polys0.push(poly0);
        area0 += a0;
      }
      const a1 = calcPoly2DAreaXZ(poly1);
      if (a1 > 0.0) {
        polys1.push(poly1);
        area1 += a1;
      }
    }

    const halfBox0: WaterZoneBoundsXZ = hSplit
      ? { minM: [boxXZ.minM[0], centerZ], maxM: [boxXZ.maxM[0], boxXZ.maxM[1]] }
      : { minM: [centerX, boxXZ.minM[1]], maxM: [boxXZ.maxM[0], boxXZ.maxM[1]] };
    if (area0 > areaEpsilon) {
      this.addOceanHolesRecursive(
        polys0,
        halfBox0,
        yBoundsM,
        !hSplit,
        depth - 1,
        waterBodyRenderDataIndex,
      );
    } else {
      this.submitShrunkTileBox(halfBox0, yBoundsM, shrinkM, waterBodyRenderDataIndex);
    }

    const halfBox1: WaterZoneBoundsXZ = hSplit
      ? { minM: [boxXZ.minM[0], boxXZ.minM[1]], maxM: [boxXZ.maxM[0], centerZ] }
      : { minM: [boxXZ.minM[0], boxXZ.minM[1]], maxM: [centerX, boxXZ.maxM[1]] };
    if (area1 > areaEpsilon) {
      this.addOceanHolesRecursive(
        polys1,
        halfBox1,
        yBoundsM,
        !hSplit,
        depth - 1,
        waterBodyRenderDataIndex,
      );
    } else {
      this.submitShrunkTileBox(halfBox1, yBoundsM, shrinkM, waterBodyRenderDataIndex);
    }
  }

  /** 1:1 WaterQuadTree::AddLakeRecursive (WaterQuadTree.cpp:1053-1112). */
  private addLakeRecursive(
    polyXZ: readonly Vec2[],
    boxXZ: WaterZoneBoundsXZ,
    yBoundsM: readonly [number, number],
    hSplit: boolean,
    depth: number,
    waterBodyRenderDataIndex: number,
  ): void {
    const boxArea = (boxXZ.maxM[0] - boxXZ.minM[0]) * (boxXZ.maxM[1] - boxXZ.minM[1]);
    if (!(boxArea > 0.0)) {
      return;
    }
    const areaEpsilon = boxArea * POLY_SPLIT_AREA_EPSILON_RATIO;
    const shrinkM = this.leafSizeM * LAKE_LEAF_SHRINK_FACTOR;

    if (depth === 0) {
      if (calcPoly2DAreaXZ(polyXZ) > 0.0) {
        this.submitShrunkTileBox(boxXZ, yBoundsM, shrinkM, waterBodyRenderDataIndex);
      }
      return;
    }

    const centerX = (boxXZ.minM[0] + boxXZ.maxM[0]) * 0.5;
    const centerZ = (boxXZ.minM[1] + boxXZ.maxM[1]) * 0.5;
    const { poly0, poly1 } = splitPolyWithLineXZ(polyXZ, [centerX, centerZ], hSplit);
    const fullHalfThreshold = boxArea * 0.5 - areaEpsilon;

    const halfBox0: WaterZoneBoundsXZ = hSplit
      ? { minM: [boxXZ.minM[0], centerZ], maxM: [boxXZ.maxM[0], boxXZ.maxM[1]] }
      : { minM: [centerX, boxXZ.minM[1]], maxM: [boxXZ.maxM[0], boxXZ.maxM[1]] };
    const area0 = calcPoly2DAreaXZ(poly0);
    if (area0 > fullHalfThreshold) {
      this.submitShrunkTileBox(halfBox0, yBoundsM, shrinkM, waterBodyRenderDataIndex);
    } else if (area0 > 0.0) {
      this.addLakeRecursive(
        poly0,
        halfBox0,
        yBoundsM,
        !hSplit,
        depth - 1,
        waterBodyRenderDataIndex,
      );
    }

    const halfBox1: WaterZoneBoundsXZ = hSplit
      ? { minM: [boxXZ.minM[0], boxXZ.minM[1]], maxM: [boxXZ.maxM[0], centerZ] }
      : { minM: [boxXZ.minM[0], boxXZ.minM[1]], maxM: [centerX, boxXZ.maxM[1]] };
    const area1 = calcPoly2DAreaXZ(poly1);
    if (area1 > fullHalfThreshold) {
      this.submitShrunkTileBox(halfBox1, yBoundsM, shrinkM, waterBodyRenderDataIndex);
    } else if (area1 > 0.0) {
      this.addLakeRecursive(
        poly1,
        halfBox1,
        yBoundsM,
        !hSplit,
        depth - 1,
        waterBodyRenderDataIndex,
      );
    }
  }

  /** 1:1 WaterQuadTree::FNode::CanRender (WaterQuadTree.cpp:132-138). */
  private canRenderNode(
    node: QuadTreeNode,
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

  /** 1:1 WaterQuadTree::FNode::AddNodeForRender (WaterQuadTree.cpp:11-95). */
  private addNodeForRender(
    node: QuadTreeNode,
    renderData: WaterBodyRenderData,
    densityLevel: number,
    lodLevel: number,
    desc: WaterQuadTreeTraversalDesc,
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

    if (materialIndex < 0 || desc.densityCount <= 0) {
      return;
    }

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

    packWaterQuadTreeTileInstance(stagingPackScratch, 0, {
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
    node: QuadTreeNode,
    frustum: WaterFrustum,
    desc: WaterQuadTreeTraversalDesc,
  ): boolean {
    const { bounds } = node;
    if (!(bounds.maxY >= bounds.minY)) {
      return false;
    }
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

  /** 1:1 WaterQuadTree::FNode::SelectLODRefinement (WaterQuadTree.cpp:141-178). */
  private selectLodRefinement(
    node: QuadTreeNode,
    densityLevel: number,
    lodLevel: number,
    desc: WaterQuadTreeTraversalDesc,
    frustum: WaterFrustum,
    forceCollapse: number,
    lodMorphingEnabled: boolean,
    bucketCounts: Int32Array,
    staging: StagingTileRecord[],
  ): void {
    if (!this.isNodeVisibleAndUnoccluded(node, frustum, desc)) {
      return;
    }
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

  /** 1:1 WaterQuadTree::FNode::SelectLOD (WaterQuadTree.cpp:180-297). */
  private selectLod(
    node: QuadTreeNode,
    lodLevel: number,
    desc: WaterQuadTreeTraversalDesc,
    frustum: WaterFrustum,
    forceCollapse: number,
    lodMorphingEnabled: boolean,
    bucketCounts: Int32Array,
    staging: StagingTileRecord[],
  ): void {
    if (!this.isNodeVisibleAndUnoccluded(node, frustum, desc)) {
      return;
    }

    const renderData = requireWaterValue(this.waterBodyRenderData[node.waterBodyIndex]);
    const { bounds } = node;
    const closestDistanceToTile = Math.sqrt(
      computeSquaredDistanceToBoxXZ(
        bounds.minX,
        bounds.minZ,
        bounds.maxX,
        bounds.maxZ,
        desc.observerPositionM[0],
        desc.observerPositionM[2],
      ),
    );

    if (closestDistanceToTile > WaterQuadTree.getLodDistance(lodLevel, desc.lodScaleM)) {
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
      closestDistanceToTile > WaterQuadTree.getLodDistance(lodLevel - 1, desc.lodScaleM) ||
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
        const implicitChild: QuadTreeNode = {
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
          parentIndex: WATER_QUADTREE_INVALID_PARENT,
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
    desc: WaterQuadTreeTraversalDesc,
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

    // WaterQuadTree.cpp:781: FarMesh strictly enters the lowest density bucket (DensityCount - 1).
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
      if (!frustum.intersectBox(farInst.worldPositionM, halfExtM)) {
        continue;
      }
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
   * 1:1 WaterQuadTree::BuildWaterTileInstanceData + WaterMesh proxy bucket scatter
   * (WaterQuadTree.cpp:764-824, WaterMeshSceneProxy.cpp:588-702).
   * Packs every visible tile into a contiguous 32-byte (2 x vec4<f32>) buffer sorted by (MaterialIndex, DensityIndex).
   */
  buildWaterTileInstanceData(
    desc: WaterQuadTreeTraversalDesc,
    numQuadsLod0 = 1 << WATER_DEFAULT_TESSELLATION_FACTOR,
  ): WaterQuadTreeTraversalOutput {
    if (!this.isReadOnly) {
      throw new Error('WaterQuadTree must be unlocked via unlock() before traversal');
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
      if (rec.isFarMesh) {
        bucketHasFar[rec.bucketIndex] = 1;
      }
    }

    const buckets: WaterQuadTreeRenderBucket[] = [];
    let runningOffset = 0;
    for (let matIdx = 0; matIdx < numMaterials; matIdx++) {
      const materialKey = requireWaterValue(this.waterMaterials[matIdx]);
      for (let densityIdx = 0; densityIdx < densityCount; densityIdx++) {
        const bucketIdx = matIdx * densityCount + densityIdx;
        const count = bucketCounts[bucketIdx] ?? 0;
        if (count <= 0) {
          continue;
        }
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
   * 1:1 WaterQuadTree::FNode::QueryBaseHeightAtLocation & WaterQuadTree::QueryTileBaseHeightAtLocation
   * (WaterQuadTree.cpp:404-438, 863-874).
   * Even on an incomplete-child miss (`exact: false`), preserves the containing ancestor node's SurfaceBaseHeight
   * so elevated alpine lakes never pollute shoreline height interpolation with Y = 0.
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

    const px = worldXZ[0];
    const pz = worldXZ[1];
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

  /**
   * 1:1 WaterQuadTree::QueryInterpolatedTileBaseHeightAtLocation (WaterQuadTree.cpp:826-861).
   * Samples 4 leaf-center-aligned corners and returns `valid: numValidSamples === 4` alongside bilinear `heightM`.
   */
  queryInterpolatedTileBaseHeightAtLocation(worldXZ: Vec2): {
    readonly valid: boolean;
    readonly heightM: number;
  } {
    if (!(this.leafSizeM > 0.0) || this.nodes.length === 0 || !this.isReadOnly) {
      return { valid: false, heightM: 0.0 };
    }

    const gridOriginX = this.tileRegionXZ.minM[0] - this.leafSizeM * 0.5;
    const gridOriginZ = this.tileRegionXZ.minM[1] - this.leafSizeM * 0.5;
    const normX = (worldXZ[0] - gridOriginX) / this.leafSizeM;
    const normZ = (worldXZ[1] - gridOriginZ) / this.leafSizeM;
    const corner00X = Math.floor(normX) * this.leafSizeM + gridOriginX;
    const corner00Z = Math.floor(normZ) * this.leafSizeM + gridOriginZ;

    const s00 = this.queryTileBaseHeightAtLocation([corner00X, corner00Z]);
    const s10 = this.queryTileBaseHeightAtLocation([corner00X + this.leafSizeM, corner00Z]);
    const s01 = this.queryTileBaseHeightAtLocation([corner00X, corner00Z + this.leafSizeM]);
    const s11 = this.queryTileBaseHeightAtLocation([
      corner00X + this.leafSizeM,
      corner00Z + this.leafSizeM,
    ]);

    const numValidSamples =
      (s00.exact ? 1 : 0) + (s10.exact ? 1 : 0) + (s01.exact ? 1 : 0) + (s11.exact ? 1 : 0);
    const heightM = bilerp(
      s00.heightM,
      s10.heightM,
      s01.heightM,
      s11.heightM,
      ueFrac(normX),
      ueFrac(normZ),
    );
    return { valid: numValidSamples === 4, heightM };
  }

  /** 1:1 WaterQuadTree::QueryTileBoundsAtLocation (WaterQuadTree.cpp:440-464, 876-887). */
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
    const px = worldXZ[0];
    const pz = worldXZ[1];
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

  /** 1:1 FViewWaterQuadTree::GetWaterLODParams (WaterMeshSceneProxy.cpp:1339-1358). */
  computeWaterLodParams(observerPositionM: Vec3, lodScaleM: number): WaterLodParams {
    const sampled = this.queryInterpolatedTileBaseHeightAtLocation([
      observerPositionM[0],
      observerPositionM[2],
    ]);
    const waterHeightForLodM = sampled.heightM;
    const safeLodScaleM = Math.max(lodScaleM, 1e-6);

    let distToWater = Math.abs(observerPositionM[1] - waterHeightForLodM) / safeLodScaleM;
    distToWater = Math.max(distToWater - 2.0, 0.0);
    distToWater *= 2.0;

    const maxLod = Math.max(0, this.treeDepth - 1);
    const rawLog2 = distToWater > 0.0 ? Math.log2(distToWater) : 0.0;
    const floatLod = clampNumber(rawLog2, 0.0, maxLod);

    return Object.freeze({
      lowestLod: clampNumber(Math.floor(floatLod), 0, maxLod),
      heightLodFactor: ueFrac(floatLod),
      waterHeightForLodM,
    });
  }

  /** 1:1 WaterQuadTree::ComputeNodeBounds (WaterQuadTree.cpp:899-932). */
  computeNodeBounds(
    maxNumBounds = 0,
    occlusionExpandBoundsAmountXZM = WATER_DEFAULT_OCCLUSION_CULL_EXPAND_XZ_M,
    includeFarMeshTiles = true,
  ): { readonly bounds: readonly WaterBounds3D[]; readonly farMeshOffset: number } {
    const numNodes = this.breadthFirstOrder.length;
    const clampedNumNodes = maxNumBounds > 0 ? Math.min(maxNumBounds, numNodes) : numNodes;
    const result: WaterBounds3D[] = [];

    for (let i = 0; i < clampedNumNodes; i++) {
      const nodeIdx = requireWaterValue(this.breadthFirstOrder[i]);
      const b = requireWaterValue(this.nodes[nodeIdx]).bounds;
      if (!(b.maxY >= b.minY)) {
        continue;
      }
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
    if (this.farMeshBounds === undefined) {
      return base;
    }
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
  if (alreadyExpanded) {
    return boundsM;
  }
  const wavePad = Math.max(0.0, maxWaveHeightM);
  if (wavePad === 0.0) {
    return boundsM;
  }
  return Object.freeze({
    minM: boundsM.minM,
    maxM: Object.freeze([boundsM.maxM[0], boundsM.maxM[1] + wavePad, boundsM.maxM[2]] as const),
  });
}

/**
 * 1:1 WaterQuadTreeBuilder (WaterQuadTreeBuilder.h:12-61, WaterQuadTreeBuilder.cpp:11-226)
 * & WaterMesh::RebuildWaterMesh body raster preparation (WaterMeshComponent.cpp:358-555).
 * - Strictly excludes `custom` (`EWaterBodyType::Transition`, `CanEverAffectWaterMesh() == false`);
 * - Applies `[-8192, 8191]` priority clamping + `+16384` transition River priority space boost;
 * - Expands body 3D vertical max bound by `maxWaveHeightM` (`WaterMeshComponent.cpp:378, 416, 515`);
 * - Places Ocean FarMesh at `SurfaceBaseHeight - MaxWaveHeight` (`WaterQuadTreeBuilder.cpp:164`).
 */
export class WaterQuadTreeBuilder {
  private config: WaterQuadTreeBuilderConfig | undefined;
  private bodies: WaterQuadTreeBuilderBody[] = [];
  private treeDepth = 0;

  init(config: WaterQuadTreeBuilderConfig): void {
    this.config = config;
    this.bodies = [];
    const maxDim = Math.max(config.extentInTilesXZ[0] * 2, config.extentInTilesXZ[1] * 2);
    const rootDim = waterRoundUpToPowerOfTwoU32(maxDim);
    this.treeDepth = Math.max(0, Math.round(Math.log2(rootDim)));
  }

  addWaterBody(body: WaterQuadTreeBuilderBody): void {
    // WaterBodyCustomComponent.h:24 & WaterMeshComponent.cpp:297, 538-540: Custom never affects WaterMesh.
    if (body.bodyType === 'custom') {
      return;
    }
    this.bodies.push(body);
  }

  buildWaterQuadTree(quadTree: WaterQuadTree, gridPositionXZ: Vec2): boolean {
    const cfg = this.config;
    if (cfg === undefined) {
      return false;
    }

    const worldExtentX = cfg.tileSizeM * cfg.extentInTilesXZ[0];
    const worldExtentZ = cfg.tileSizeM * cfg.extentInTilesXZ[1];
    if (!(worldExtentX > 0.0 && worldExtentZ > 0.0)) {
      return false;
    }

    const waterWorldBoxXZ: WaterZoneBoundsXZ = {
      minM: [gridPositionXZ[0] - worldExtentX, gridPositionXZ[1] - worldExtentZ],
      maxM: [gridPositionXZ[0] + worldExtentX, gridPositionXZ[1] + worldExtentZ],
    };

    quadTree.initTree(waterWorldBoxXZ, cfg.tileSizeM, cfg.extentInTilesXZ);

    let farMeshHeightM = cfg.defaultFarDistanceMeshHeightM ?? 0.0;
    let farWaterBodyIndex = cfg.farWaterBodyIndex ?? 0;
    let hasOcean = false;

    for (let i = 0; i < this.bodies.length; i++) {
      const oceanFarMesh = this.addBodyToQuadTree(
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

  private addBodyToQuadTree(
    quadTree: WaterQuadTree,
    body: WaterQuadTreeBuilderBody,
    waterWorldBoxXZ: WaterZoneBoundsXZ,
  ): { readonly farMeshHeightM: number; readonly farWaterBodyIndex: number } | undefined {
    if (body.bodyType === 'custom') {
      return undefined;
    }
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

    // WaterQuadTreeBuilder.cpp:109-113: elevate rivers with transitions into dedicated priority band.
    if (riverToLakeKey !== undefined || riverToOceanKey !== undefined) {
      priority += WATER_RIVER_TRANSITION_PRIORITY_SHIFT;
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

    this.insertBodyIntoQuadTree(quadTree, body, expandedBounds, maxWaveHeightM, renderDataIndex);

    if (body.bodyType === 'ocean') {
      return {
        farMeshHeightM: body.surfaceBaseHeightM - maxWaveHeightM,
        farWaterBodyIndex: Math.max(0, body.waterBodyIndex),
      };
    }
    return undefined;
  }

  private insertBodyIntoQuadTree(
    quadTree: WaterQuadTree,
    body: WaterQuadTreeBuilderBody,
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
    if (this.config === undefined) {
      return 0;
    }
    return this.config.extentInTilesXZ[0] * this.config.extentInTilesXZ[1] * 4;
  }

  getTreeDepth(): number {
    return this.treeDepth;
  }

  getResolutionXZ(): readonly [number, number] {
    if (this.config === undefined) {
      return Object.freeze([0, 0]);
    }
    return Object.freeze([this.config.extentInTilesXZ[0] * 2, this.config.extentInTilesXZ[1] * 2]);
  }
}

/**
 * Convenience helper constructing a CPU `WaterQuadTree` directly from a `WaterZoneViewWindow` and water bodies.
 */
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

export function buildWaterQuadTreeForWindow(
  window: WaterZoneViewWindow,
  bodies: readonly WaterQuadTreeBuilderBody[],
  farOptions?: {
    readonly farDistanceMaterialKey?: string | undefined;
    readonly farDistanceMeshExtentM?: number | undefined;
    readonly defaultFarDistanceMeshHeightM?: number | undefined;
    readonly useFarMeshWithoutOcean?: boolean | undefined;
    readonly farWaterBodyIndex?: number | undefined;
  },
): WaterQuadTree {
  const builder = new WaterQuadTreeBuilder();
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
  const quadTree = new WaterQuadTree();
  builder.buildWaterQuadTree(quadTree, window.quadTreeCenterXZ);
  return quadTree;
}

/**
 * 1:1 WaterMesh proxy::GetDynamicMeshElements per-view CPU QuadTree traversal
 * (WaterMeshSceneProxy.cpp:488-705):
 * Computes WaterLODParams, resolves 6-plane camera frustum culling, traverses QuadTree + FarMesh,
 * builds density tile meshes, and outputs contiguous 32-byte instanced draw buckets.
 */
export function traverseWaterQuadTreeForView(
  input: WaterViewTraversalInput,
): WaterViewTraversalResult {
  const { quadTree } = input;
  const constants = resolveWaterQuadTreeConstants(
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
