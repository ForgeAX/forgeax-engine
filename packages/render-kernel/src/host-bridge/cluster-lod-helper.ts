import {
  buildClusterLodRayTracingProxy,
  type ClusterLodAssetTables,
  type ClusterLodFrameOptions,
  type ClusterLodRayTracingProxy,
  DEFAULT_CLUSTER_LOD_RT_PROXY_MAX_TRIANGLES,
  type KernelStandardFrameInput,
} from '@forgeax/engine-shader/kernel-srp';
import type { MeshAsset, Submesh } from '@forgeax/engine-types';
import { clusterTriangleIds } from '../pipeline/cluster-triangle-ids.js';
import {
  isClusterLodViewportMode,
  isClusterOrVisibilityViewportMode,
  isVisibilityViewportMode,
  type ViewportOutputMode,
} from './contracts/viewport-output-contract.js';

const RIGID_SCALE_EPS = 1e-3;
const RIGID_ORTHO_EPS = 1e-3;

export interface ExpandedClusterLodMesh {
  readonly expandedAsset: MeshAsset;
  readonly tables: ClusterLodAssetTables;
  readonly rayTracingProxy: ClusterLodRayTracingProxy;
}

export interface DecodedClusterLodBinLike {
  readonly header: {
    readonly attributeMask: number;
    readonly vertexStrideBytes: number;
    readonly vertexCount: number;
    readonly groupCount: number;
    readonly levelCount: number;
    readonly clusterCount: number;
    readonly inputCount: number;
    readonly boundsMin: readonly [number, number, number];
    readonly boundsMax: readonly [number, number, number];
    readonly boundsSphere: readonly [number, number, number, number];
  };
  readonly vertexBytes: Uint8Array;
  readonly groupsBytes: Uint8Array;
  readonly levelsBytes: Uint8Array;
  readonly clustersBytes: Uint8Array;
  /** Optional static FXCL raster metadata indexed by the original cluster ID. */
  readonly rasterBoundsBytes?: Uint8Array | undefined;
  readonly inputsBytes: Uint8Array;
  readonly indices: Uint32Array;
  readonly fallbackIndices: Uint32Array;
  readonly fallbackSubmeshes?: ClusterLodAssetTables['fallbackSubmeshes'];
  readonly clusterMaterialRanges?: ClusterLodAssetTables['clusterMaterialRanges'];
}

export function isClusterLodOptionEnabled(opt: unknown): boolean {
  if (opt === true) return true;
  if (opt === null || typeof opt !== 'object') return false;
  return (opt as { readonly enabled?: unknown }).enabled !== false;
}

function hasFiniteAffineBottomRow(m: ArrayLike<number>): boolean {
  if (m.length < 16) return false;
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(m[i] as number)) return false;
  }
  return (
    Math.abs(m[3] as number) <= 1e-5 &&
    Math.abs(m[7] as number) <= 1e-5 &&
    Math.abs(m[11] as number) <= 1e-5 &&
    Math.abs((m[15] as number) - 1) <= 1e-5
  );
}

export function isRigidUniformPositiveScaleMatrix(m: ArrayLike<number>): boolean {
  if (!hasFiniteAffineBottomRow(m)) return false;
  const [c0x, c0y, c0z] = [m[0] as number, m[1] as number, m[2] as number];
  const [c1x, c1y, c1z] = [m[4] as number, m[5] as number, m[6] as number];
  const [c2x, c2y, c2z] = [m[8] as number, m[9] as number, m[10] as number];
  const [s0, s1, s2] = [
    Math.hypot(c0x, c0y, c0z),
    Math.hypot(c1x, c1y, c1z),
    Math.hypot(c2x, c2y, c2z),
  ];
  if (!(s0 > 1e-6 && s1 > 1e-6 && s2 > 1e-6)) return false;
  const sAvg = (s0 + s1 + s2) / 3;
  if (
    Math.abs(s0 - sAvg) > RIGID_SCALE_EPS * sAvg ||
    Math.abs(s1 - sAvg) > RIGID_SCALE_EPS * sAvg ||
    Math.abs(s2 - sAvg) > RIGID_SCALE_EPS * sAvg
  ) {
    return false;
  }
  const invSq = 1 / (sAvg * sAvg);
  if (
    Math.abs((c0x * c1x + c0y * c1y + c0z * c1z) * invSq) > RIGID_ORTHO_EPS ||
    Math.abs((c0x * c2x + c0y * c2y + c0z * c2z) * invSq) > RIGID_ORTHO_EPS ||
    Math.abs((c1x * c2x + c1y * c2y + c1z * c2z) * invSq) > RIGID_ORTHO_EPS
  ) {
    return false;
  }
  const det =
    c0x * (c1y * c2z - c1z * c2y) - c0y * (c1x * c2z - c1z * c2x) + c0z * (c1x * c2y - c1y * c2x);
  return det > 0;
}

export function buildExpandedClusterLodMeshFromDecoded(
  asset: MeshAsset,
  generation: number,
  decoded: DecodedClusterLodBinLike,
  deriveAttributes: (
    attributeMask: number,
    expectedStrideBytes: number,
  ) => MeshAsset['attributes'] | undefined,
  maxRayTracingProxyTriangles = DEFAULT_CLUSTER_LOD_RT_PROXY_MAX_TRIANGLES,
): ExpandedClusterLodMesh | undefined {
  if (
    !asset.submeshes.length ||
    asset.submeshes.some((sub) => sub.topology !== undefined && sub.topology !== 'triangle-list')
  )
    return undefined;
  const parts = decoded.fallbackSubmeshes;
  if (asset.submeshes.length > 1 && parts?.length !== asset.submeshes.length) return undefined;
  const attributes = deriveAttributes(
    decoded.header.attributeMask,
    decoded.header.vertexStrideBytes,
  );
  if (attributes === undefined) return undefined;
  const vb = decoded.vertexBytes;
  if (vb.byteLength % 4 !== 0) return undefined;
  const alignedCopy =
    vb.byteOffset % 4 === 0
      ? new Float32Array(vb.buffer, vb.byteOffset, vb.byteLength / 4)
      : new Float32Array(vb.slice().buffer);
  const aabb = Float32Array.of(
    decoded.header.boundsMin[0],
    decoded.header.boundsMin[1],
    decoded.header.boundsMin[2],
    decoded.header.boundsMax[0],
    decoded.header.boundsMax[1],
    decoded.header.boundsMax[2],
  );
  const expandedSubmeshes: Submesh[] =
    parts && parts.length > 1
      ? parts.map((section, i) => ({
          indexOffset: section.firstIndex,
          indexCount: section.indexCount,
          vertexCount: decoded.header.vertexCount,
          materialSlot: asset.submeshes[i]?.materialSlot ?? section.materialSlot,
          topology: 'triangle-list',
        }))
      : [
          {
            indexOffset: 0,
            indexCount: decoded.fallbackIndices.length,
            vertexCount: decoded.header.vertexCount,
            materialSlot: asset.submeshes[0]?.materialSlot ?? 0,
            topology: 'triangle-list',
          },
        ];
  const tables: ClusterLodAssetTables = {
    generation,
    groupCount: decoded.header.groupCount,
    levelCount: decoded.header.levelCount,
    clusterCount: decoded.header.clusterCount,
    inputCount: decoded.header.inputCount,
    vertexCount: decoded.header.vertexCount,
    groupsBytes: decoded.groupsBytes,
    levelsBytes: decoded.levelsBytes,
    clustersBytes: decoded.clustersBytes,
    ...(decoded.rasterBoundsBytes ? { rasterBoundsBytes: decoded.rasterBoundsBytes } : {}),
    inputsBytes: decoded.inputsBytes,
    indices: decoded.indices,
    fallbackIndices: decoded.fallbackIndices,
    ...(expandedSubmeshes.length > 1
      ? {
          materialSlots: expandedSubmeshes.map((sub, index) => sub.materialSlot ?? index),
          fallbackSubmeshes: expandedSubmeshes.map((sub, index) => ({
            firstIndex: sub.indexOffset,
            indexCount: sub.indexCount,
            materialSlot: sub.materialSlot ?? index,
          })),
          clusterMaterialRanges: decoded.clusterMaterialRanges,
        }
      : {}),
    boundsMin: decoded.header.boundsMin,
    boundsMax: decoded.header.boundsMax,
    boundsSphere: decoded.header.boundsSphere,
  };
  // UE 5.9.0 Nanite::ERayTracingMode::Fallback: when a Cluster LOD asset exceeds the RT proxy
  // triangle cap, populate `expandedAsset` (used for BLAS / scene_rt_triangles / ortho Card
  // Capture) with a bounded coarse watertight DAG cut while keeping full-detail `tables` intact.
  const rayTracingProxy = buildClusterLodRayTracingProxy(tables, maxRayTracingProxyTriangles);
  const rtSubmeshes: Submesh[] = rayTracingProxy.usedCoarseCut
    ? rayTracingProxy.submeshes.map((section, i) => ({
        indexOffset: section.firstIndex,
        indexCount: section.indexCount,
        vertexCount: decoded.header.vertexCount,
        materialSlot: asset.submeshes[i]?.materialSlot ?? section.materialSlot,
        topology: 'triangle-list',
      }))
    : expandedSubmeshes;
  const expandedAsset: MeshAsset = {
    ...asset,
    attributeStorage: 'interleaved',
    vertices: alignedCopy,
    indices: rayTracingProxy.indices,
    attributes,
    aabb,
    submeshes: rtSubmeshes,
  };
  return { expandedAsset, tables, rayTracingProxy };
}

export interface HostViewportAndClusterPlanInput {
  readonly renderPath?: 'auto' | 'forward' | 'deferred' | undefined;
  readonly mrtGBuffer?: boolean | undefined;
  readonly compactGbuffer?: boolean | undefined;
  readonly gbufferNormalMode?: 'view' | 'world' | 'view-packed' | undefined;
  readonly forwardInlineSsrEnabled?: boolean | undefined;
  readonly requiresGBuffer: boolean;
  readonly clusterLod?: boolean | ClusterLodFrameOptions | undefined;
  readonly geometryRoutingDebug?: boolean | undefined;
  readonly geometryRoutingReadbackTicketId?: number | undefined;
  readonly clusterLodDebug?: boolean | undefined;
  readonly virtualShadowMap?:
    | boolean
    | import('@forgeax/engine-shader/kernel-srp').VirtualShadowMapOptions
    | undefined;
  readonly visibilityBuffer?: boolean | undefined;
  readonly visibilityBufferShadeMode?: 'surface' | 'fixed-value' | undefined;
  readonly visibilityForceManualIndexRaster?: boolean | undefined;
  readonly visibilityHitReadbackTicketId?: number | undefined;
  readonly visibilityMaskReadbackTicketId?: number | undefined;
  readonly visibilityGbufferReadbackTickets?: readonly [number, number, number, number] | undefined;
  readonly hasDisplayCameraViews?: boolean | undefined;
}

export interface HostViewportAndClusterPlan {
  readonly legacyVisActive: boolean;
  readonly isVbVis: boolean;
  readonly isClusterVis: boolean;
  readonly clusterOrVisMode: boolean;
  readonly clusterLodEnabled: boolean;
  readonly mrtGBuffer: boolean;
  readonly gbufNorm: 'view' | 'world' | 'view-packed' | undefined;
  readonly extraCompositeFields: Partial<KernelStandardFrameInput>;
}

function buildHostVisibilityBufferOptions(
  options: HostViewportAndClusterPlanInput,
  legacyVisActive: boolean,
  forceVisibilityBuffer: boolean,
): Partial<KernelStandardFrameInput> {
  const wantVb = forceVisibilityBuffer || options.visibilityBuffer === true;
  if (
    !wantVb &&
    options.visibilityBufferShadeMode === undefined &&
    options.visibilityHitReadbackTicketId === undefined &&
    options.visibilityMaskReadbackTicketId === undefined &&
    options.visibilityGbufferReadbackTickets === undefined
  ) {
    return {};
  }
  const multiView = options.hasDisplayCameraViews === true || legacyVisActive;
  return {
    ...(wantVb ? { visibilityBuffer: true } : {}),
    ...(options.visibilityBufferShadeMode !== undefined
      ? { visibilityBufferShadeMode: options.visibilityBufferShadeMode }
      : {}),
    ...(options.visibilityForceManualIndexRaster === true
      ? { visibilityForceManualIndexRaster: true }
      : {}),
    ...(multiView ? { visibilityMultiView: true } : {}),
    ...(options.visibilityHitReadbackTicketId !== undefined
      ? { visibilityHitReadbackTicketId: options.visibilityHitReadbackTicketId }
      : {}),
    ...(options.visibilityMaskReadbackTicketId !== undefined
      ? { visibilityMaskReadbackTicketId: options.visibilityMaskReadbackTicketId }
      : {}),
    ...(options.visibilityGbufferReadbackTickets !== undefined
      ? { visibilityGbufferReadbackTickets: options.visibilityGbufferReadbackTickets }
      : {}),
  };
}

function buildViewportExtraCompositeFields(
  options: HostViewportAndClusterPlanInput,
  wantDeferred: boolean,
  wantCompact: boolean,
  effectiveClusterLod: HostViewportAndClusterPlanInput['clusterLod'],
  isClusterVis: boolean,
  isRoutingVis: boolean,
  legacyVisActive: boolean,
  isVbVis: boolean,
  gbufNorm: 'view' | 'world' | 'view-packed' | undefined,
): Partial<KernelStandardFrameInput> {
  return {
    ...(wantDeferred ? { deferredPath: true } : {}),
    ...(wantCompact ? { compactGbuffer: true } : {}),
    ...(effectiveClusterLod !== undefined ? { clusterLod: effectiveClusterLod } : {}),
    ...(options.clusterLodDebug === true || isClusterVis ? { clusterLodDebug: true } : {}),
    ...(options.geometryRoutingDebug ||
    isRoutingVis ||
    options.geometryRoutingReadbackTicketId !== undefined
      ? {
          geometryRoutingDebug: true,
          geometryRoutingReadbackTicketId: options.geometryRoutingReadbackTicketId,
        }
      : {}),
    ...(options.virtualShadowMap !== undefined
      ? { virtualShadowMap: options.virtualShadowMap }
      : {}),
    ...buildHostVisibilityBufferOptions(options, legacyVisActive, isVbVis),
    gbufferNormalMode: gbufNorm,
  };
}

export function resolveHostViewportAndClusterPlan(
  options: HostViewportAndClusterPlanInput,
  vpMode: ViewportOutputMode,
  visActive: boolean,
): HostViewportAndClusterPlan {
  const isVbVis = isVisibilityViewportMode(vpMode);
  const isClusterVis = isClusterLodViewportMode(vpMode);
  const clusterOrVisMode = isClusterOrVisibilityViewportMode(vpMode);
  const legacyVisActive = visActive && !clusterOrVisMode;
  const effectiveClusterLod =
    options.clusterLod !== undefined && options.clusterLod !== false
      ? options.clusterLod
      : isClusterVis
        ? true
        : options.clusterLod;
  const clusterLodEnabled = isClusterLodOptionEnabled(effectiveClusterLod);
  const wantDeferred = (options.renderPath === 'deferred' && !legacyVisActive) || isVbVis;
  const wantCompact = options.compactGbuffer === true || isVbVis;
  const mrtGBuffer =
    legacyVisActive ||
    wantDeferred ||
    (options.forwardInlineSsrEnabled === true
      ? false
      : (options.mrtGBuffer ?? options.requiresGBuffer));
  const rawGbufNorm = legacyVisActive ? 'world' : options.gbufferNormalMode;
  const gbufNorm = wantCompact && rawGbufNorm === 'view' ? 'view-packed' : rawGbufNorm;
  const extraCompositeFields = buildViewportExtraCompositeFields(
    options,
    wantDeferred,
    wantCompact,
    effectiveClusterLod,
    isClusterVis,
    vpMode === 'geometry-routing',
    legacyVisActive,
    isVbVis,
    gbufNorm,
  );
  if (
    clusterLodEnabled &&
    (vpMode === 'visibility-triangles' || vpMode === 'visibility-overview')
  ) {
    Object.assign(extraCompositeFields, { [clusterTriangleIds]: true });
  }
  return {
    legacyVisActive,
    isVbVis,
    isClusterVis,
    clusterOrVisMode,
    clusterLodEnabled,
    mrtGBuffer,
    gbufNorm,
    extraCompositeFields,
  };
}
