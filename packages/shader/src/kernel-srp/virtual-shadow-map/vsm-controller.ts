// Runtime controller for optional WebGPU near-layer Virtual Shadow Maps (VSM):
// - Zero allocation / zero passes when disabled; deterministic retirement on disable, fallback & pool resize
// - Consumes `ChangedShadowBoundsTracker` old+new AABBs across rootObjects & sceneSources BEFORE CSM clears them
// - Stages projection & pending world-AABB invalidations during `prepareFrame`, committing ONLY after GPU submit succeeds
// - Prepares GPU page lifecycle, regular/alpha-cutout caster draws, and bounded Cluster LOD window culling
// - Epoch-, generation-, and buffer-identity-guarded asynchronous counter readback + device-loss `recover()` reset

import type {
  ClusterLodBatchDispatchPlan,
  ClusterLodController,
  ClusterLodPreparedViewPlan,
} from '../cluster-lod/cluster-lod-controller.js';
import type { ResolvedClusterLodConfig } from '../cluster-lod/cluster-lod-renderer-bridge.js';
import type {
  DirectRowIndirectMaterialMeta,
  DirectRowIndirectObjectInfo,
} from '../direct-row-indirect.js';
import type {
  KernelAssetApi,
  KernelBindGroupLayoutEntry,
  KernelShaderProgramDesc,
  RenderKernelExecutionTarget,
} from '../kernel-interfaces.js';
import type {
  BufferId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../kernel-primitives.js';
import { RENDER_STATE_FRONT_FACE_CW } from '../kernel-primitives.js';
import {
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
} from '../scene-delta.js';
import type { ChangedShadowBoundsTracker } from '../shadow-cache.js';
import { resolveStandardShadowBiases } from '../standard-renderer-helpers.js';
import type { CachedMaterialRecord, CachedMeshRecord } from '../standard-renderer-resources.js';
import type {
  KernelResourceKey,
  KernelStandardCameraInput,
  KernelStandardLightInput,
} from '../types.js';
import {
  computeConservativeLightPageRect,
  computeNearLayerVsmProjection,
  copyVsmRetainedProjectionState,
  createVsmRetainedProjectionState,
  resetVsmRetainedProjectionState,
  type VsmPageRect,
  type VsmProjectionResult,
} from './vsm-math.js';
import {
  buildVsmAllocatePagesWgsl,
  buildVsmClearDirtySlotsWgsl,
  buildVsmCullClustersEmitWgsl,
  buildVsmCullRegularCastersWgsl,
  buildVsmFinishClustersWindowWgsl,
  buildVsmMarkPagesWgsl,
  buildVsmPrepareAndInvalidateWgsl,
  computeVsmWorkListsWords,
  packVsmClusterWindowCullUniform,
  packVsmFrameUniform,
  packVsmInvalidRects,
  VSM_ALLOCATE_PAGES_BGL,
  VSM_CLEAR_DIRTY_SLOTS_BGL,
  VSM_CLUSTER_WIN_COUNTERS_HEADER_WORDS,
  VSM_CLUSTER_WIN_COUNTERS_SLOT_WORDS,
  VSM_CULL_CLUSTERS_EMIT_BGL,
  VSM_CULL_REGULAR_CASTERS_BGL,
  VSM_FINISH_CLUSTERS_WINDOW_BGL,
  VSM_FRAME_UNIFORM_BYTES,
  VSM_MARK_PAGES_BGL,
  VSM_PREPARE_INVALIDATE_BGL,
  VSM_REGULAR_CASTER_STRIDE_BYTES,
  VSM_WINDOW_STRIDE_BYTES,
} from './vsm-page-wgsl.js';
import {
  buildVsmDebugViewportWgsl,
  buildVsmDirectionalProjectionWgsl,
  buildVsmRasterMaskedWgsl,
  buildVsmRasterOpaqueWgsl,
  packVsmRasterDrawUniform,
  VSM_DEBUG_VIEWPORT_BGL,
  VSM_DIRECTIONAL_PROJECTION_BGL,
  VSM_RASTER_DRAW_UNIFORM_STRIDE,
  VSM_RASTER_MASKED_GROUP1_BGL,
  VSM_RASTER_OPAQUE_GROUP1_BGL,
  VSM_RASTER_SHARED_GROUP0_BGL,
} from './vsm-raster-projection-wgsl.js';
import {
  decodeVirtualShadowMapCounters,
  type NormalizedVirtualShadowMapOptions,
  normalizeVirtualShadowMapOptions,
  type VirtualShadowMapDebugMode,
  type VirtualShadowMapFallbackReason,
  type VirtualShadowMapFrameDiagnostics,
  type VirtualShadowMapGpuTelemetry,
  type VirtualShadowMapInspectionBuffers,
  type VirtualShadowMapInvalidationKind,
  type VirtualShadowMapOptions,
  VSM_COUNTERS_BYTES,
  VSM_COUNTERS_WORDS,
  VSM_DEFAULT_MAX_WINDOW_INDEX_POOL_BYTES,
  VSM_HARD_MAX_PHYSICAL_PAGES,
  VSM_INVALIDATION_BOUNDS_OVERFLOW,
  VSM_INVALIDATION_COLD_START,
  VSM_INVALIDATION_CONFIG_CHANGED,
  VSM_INVALIDATION_DEPTH_RANGE,
  VSM_INVALIDATION_LIGHT_DIRECTION,
  VSM_INVALIDATION_NONE,
  VSM_MAX_INVALID_RECTS,
  VSM_PAGE_BYTES,
  VSM_PAGE_TABLE_BYTES,
} from './vsm-types.js';

const GPU_USAGE_UNIFORM_COPY_DST = 0x0040 | 0x0008 | 0x0004;
const GPU_USAGE_STORAGE_COPY_DST_SRC = 0x0080 | 0x0008 | 0x0004;
const GPU_USAGE_STORAGE_INDEX_COPY_DST_SRC = 0x0080 | 0x0010 | 0x0008 | 0x0004;
const GPU_USAGE_STORAGE_INDIRECT_COPY_DST_SRC = 0x0080 | 0x0100 | 0x0008 | 0x0004;

const DEFAULT_MAX_STORAGE_BINDING_BYTES = 134_217_728; // 128 MiB WebGPU baseline
const MIN_STORAGE_BUFFERS_PER_STAGE = 8;
const VSM_RASTER_STATE_MASK = (0x3 << 3) | RENDER_STATE_FRONT_FACE_CW;
const VISIBLE_SHADOW_CASTER = OBJ_FLAG_VISIBLE | OBJ_FLAG_CAST_SHADOW;

const align16 = (size: number): number => Math.max(16, (size + 15) & ~15);

export interface VsmRasterMeshLayoutSpec {
  readonly key: string;
  readonly masked: boolean;
  readonly vertexLayoutId: number;
  readonly vertexStreamMask?: number | undefined;
  readonly maxVertexStreamCount?: number | undefined;
  readonly layouts: NonNullable<KernelShaderProgramDesc['vertexBufferLayouts']>;
}

export interface VsmPreparedRegularDraw {
  readonly casterIndex: number;
  readonly meshId: MeshId;
  readonly isUint32Index: boolean;
  readonly rasterLayout: VsmRasterMeshLayoutSpec;
  readonly renderStateBits: number;
  readonly masked: boolean;
  readonly baseColorTexId: TextureId;
  readonly samplerId: SamplerId;
  readonly sceneRow: number;
  readonly alphaCutoff: number;
  readonly albedoAlpha: number;
  readonly flipY: boolean;
  readonly uvTransform: readonly [number, number, number, number, number, number];
}

export interface VsmPreparedClusterBatchWindow {
  readonly batch: ClusterLodBatchDispatchPlan;
  readonly cullUniformBytes: Uint8Array;
  readonly baseDrawOffsetU32: number;
  readonly instanceDraws: readonly {
    readonly meshId: MeshId;
    readonly rasterLayout: VsmRasterMeshLayoutSpec;
    readonly sceneRow: number;
    readonly renderStateBits: number;
  }[];
}

export interface VsmShaderBundle {
  readonly resetPages: ShaderProgramId;
  readonly applyInvalidations: ShaderProgramId;
  readonly shiftSlots: ShaderProgramId;
  readonly markPages: ShaderProgramId;
  readonly classifyResident: ShaderProgramId;
  readonly pairMissing: ShaderProgramId;
  readonly finalizeWindows: ShaderProgramId;
  readonly clearDirtySlots: ShaderProgramId;
  readonly cullRegularCasters: ShaderProgramId;
  readonly initClusterWindows: ShaderProgramId;
  readonly countClustersWindow: ShaderProgramId;
  readonly reserveClustersWindow: ShaderProgramId;
  readonly cullClustersWindow: ShaderProgramId;
  readonly finishClustersWindow: ShaderProgramId;
  readonly directionalProjection: ShaderProgramId;
  readonly debugViewport: ShaderProgramId;
  readonly resolveRasterShader: (spec: VsmRasterMeshLayoutSpec) => ShaderProgramId;
}

export interface PreparedVirtualShadowMapPlan {
  readonly active: boolean;
  readonly debugMode: VirtualShadowMapDebugMode | undefined;
  readonly maxPhysicalPages: number;
  readonly maxRasterWindows: number;
  readonly regularCasterCount: number;
  readonly totalClusterWindowPairs: number;
  readonly totalRasterDrawCount: number;
  readonly windowIndexCapacityU32: number;
  readonly hasContactShadow: boolean;
  readonly defaultWhiteTexture: TextureId;
  readonly defaultSampler: SamplerId;
  readonly shaders: VsmShaderBundle;
  readonly frameUniformBuffer: BufferId;
  readonly invalidRectsBuffer: BufferId;
  readonly pageTableBuffer: BufferId;
  readonly pageFlagsBuffer: BufferId;
  readonly slotMetaBuffer: BufferId;
  readonly depthPoolBuffer: BufferId;
  readonly countersBuffer: BufferId;
  readonly workListsBuffer: BufferId;
  readonly windowsBuffer: BufferId;
  readonly clearIndirectBuffer: BufferId;
  readonly regularCastersBuffer: BufferId;
  readonly regularIndirectArgsBuffer: BufferId;
  readonly clusterWindowCountersBuffer: BufferId;
  readonly clusterWindowIndicesBuffer: BufferId;
  readonly clusterIndirectArgsBuffer: BufferId;
  readonly rasterDrawsBuffer: BufferId;
  readonly regularDraws: readonly VsmPreparedRegularDraw[];
  readonly clusterBatches: readonly VsmPreparedClusterBatchWindow[];
  readonly clusterViewPlan: ClusterLodPreparedViewPlan | undefined;
  readonly diagnostics: VirtualShadowMapFrameDiagnostics;
}

export interface PrepareVirtualShadowMapFrameInput {
  readonly options: boolean | VirtualShadowMapOptions | undefined;
  readonly debugModeOverride?: VirtualShadowMapDebugMode | undefined;
  readonly externalShadowCastersRevision?: number | undefined;
  readonly supportsCompute: boolean;
  readonly deferredPath: boolean;
  readonly isMsaa: boolean;
  readonly hdrFormat: GPUTextureFormat;
  readonly viewWidth: number;
  readonly viewHeight: number;
  readonly camera: KernelStandardCameraInput;
  readonly lights: readonly KernelStandardLightInput[] | undefined;
  readonly shadowLightIdx: number;
  readonly hasContactShadow: boolean;
  readonly csmFallbackBytes: number;
  readonly defaultWhiteTexture: TextureId;
  readonly defaultMaterialSampler: SamplerId;
  readonly rowToObjectId: ArrayLike<number> | undefined;
  readonly resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
  readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
  readonly materialsByKey: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>;
  readonly materialsById: ReadonlyMap<MaterialId, CachedMaterialRecord>;
  readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
  readonly clusterController: ClusterLodController;
  readonly clusterConfig: ResolvedClusterLodConfig;
}

interface PoolBuffers {
  maxPhysicalPages: number;
  maxRasterWindows: number;
  frameUniformBuffer: BufferId;
  invalidRectsBuffer: BufferId;
  pageTableBuffer: BufferId;
  pageFlagsBuffer: BufferId;
  slotMetaBuffer: BufferId;
  depthPoolBuffer: BufferId;
  countersBuffer: BufferId;
  workListsBuffer: BufferId;
  windowsBuffer: BufferId;
  clearIndirectBuffer: BufferId;
  poolBytes: number;
  coreBytes: number;
}

interface DynamicWorkBuffers {
  regularCap: number;
  regularMaxWindows: number;
  regularCastersBuffer: BufferId;
  regularIndirectArgsBuffer: BufferId;
  regularBytes: number;
  clusterPairCap: number;
  clusterPoolWordsU32: number;
  clusterWindowCountersBuffer: BufferId;
  clusterWindowIndicesBuffer: BufferId;
  clusterIndirectArgsBuffer: BufferId;
  clusterBytes: number;
  rasterDrawCap: number;
  rasterDrawsBuffer: BufferId;
  rasterDrawBytes: number;
}

interface CandidateRegularCaster {
  readonly sceneRow: number;
  readonly meshId: MeshId;
  readonly isUint32Index: boolean;
  readonly rasterLayout: VsmRasterMeshLayoutSpec;
  readonly renderStateBits: number;
  readonly firstIndex: number;
  readonly indexCount: number;
  readonly baseVertex: number;
  readonly vertexCount: number;
  readonly worldMin: readonly [number, number, number];
  readonly worldMax: readonly [number, number, number];
  readonly masked: boolean;
  readonly alphaCutoff: number;
  readonly albedoAlpha: number;
  readonly flipY: boolean;
  readonly baseColorTexId: TextureId;
  readonly samplerId: SamplerId;
  readonly uvTransform: readonly [number, number, number, number, number, number];
}

function transformWorldAabb(
  localMin: readonly [number, number, number],
  localMax: readonly [number, number, number],
  world: ArrayLike<number>,
  off: number,
): {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
} {
  const cx = 0.5 * (localMin[0] + localMax[0]);
  const cy = 0.5 * (localMin[1] + localMax[1]);
  const cz = 0.5 * (localMin[2] + localMax[2]);
  const ex = 0.5 * Math.abs(localMax[0] - localMin[0]);
  const ey = 0.5 * Math.abs(localMax[1] - localMin[1]);
  const ez = 0.5 * Math.abs(localMax[2] - localMin[2]);

  const m0 = world[off] ?? 1;
  const m1 = world[off + 1] ?? 0;
  const m2 = world[off + 2] ?? 0;
  const m4 = world[off + 4] ?? 0;
  const m5 = world[off + 5] ?? 1;
  const m6 = world[off + 6] ?? 0;
  const m8 = world[off + 8] ?? 0;
  const m9 = world[off + 9] ?? 0;
  const m10 = world[off + 10] ?? 1;
  const m12 = world[off + 12] ?? 0;
  const m13 = world[off + 13] ?? 0;
  const m14 = world[off + 14] ?? 0;

  const wcx = m0 * cx + m4 * cy + m8 * cz + m12;
  const wcy = m1 * cx + m5 * cy + m9 * cz + m13;
  const wcz = m2 * cx + m6 * cy + m10 * cz + m14;

  const wex = Math.abs(m0) * ex + Math.abs(m4) * ey + Math.abs(m8) * ez;
  const wey = Math.abs(m1) * ex + Math.abs(m5) * ey + Math.abs(m9) * ez;
  const wez = Math.abs(m2) * ex + Math.abs(m6) * ey + Math.abs(m10) * ez;

  return {
    min: [wcx - wex, wcy - wey, wcz - wez],
    max: [wcx + wex, wcy + wey, wcz + wez],
  };
}

function extractCameraForward(
  camera: KernelStandardCameraInput,
): readonly [number, number, number] {
  const v = camera.view;
  if (v !== undefined && v.length >= 16) {
    const fx = -(v[2] ?? 0);
    const fy = -(v[6] ?? 0);
    const fz = -(v[10] ?? -1);
    const len = Math.hypot(fx, fy, fz);
    if (len > 1e-5) return [fx / len, fy / len, fz / len];
  }
  const vp = camera.viewProj;
  if (vp !== undefined && vp.length >= 16) {
    const wx = vp[3] ?? 0;
    const wy = vp[7] ?? 0;
    const wz = vp[11] ?? 0;
    const wLen = Math.hypot(wx, wy, wz);
    if (wLen > 1e-5) return [wx / wLen, wy / wLen, wz / wLen];
  }
  return [0, 0, -1];
}

function resolveDebugModeCode(mode: VirtualShadowMapDebugMode | undefined): number {
  if (mode === 'vsm-pages') return 1;
  if (mode === 'vsm-slots') return 2;
  if (mode === 'vsm-invalidation') return 3;
  if (mode === 'vsm-fallback') return 4;
  return 0;
}

function resolveFilterProfileAndMargin(shadowFilter: number | undefined): {
  readonly filterProfile: number;
  readonly marginTexels: number;
} {
  const raw =
    shadowFilter !== undefined && Number.isFinite(shadowFilter)
      ? Math.max(0, Math.min(15, Math.round(shadowFilter)))
      : 0;
  const profile = raw === 0 ? 6 : raw;
  if (profile === 1) return { filterProfile: 1, marginTexels: 1.5 };
  if (profile === 3) return { filterProfile: 3, marginTexels: 3.5 };
  return { filterProfile: profile === 2 ? 2 : 6, marginTexels: 2.5 };
}

function resolveOpaqueRasterLayout(
  mesh: CachedMeshRecord | undefined,
  fallbackStride: number,
): VsmRasterMeshLayoutSpec {
  const split = mesh?.hasSplitStreams === true;
  const stride = split
    ? (mesh?.vertexStreams?.[0]?.arrayStride ?? 12)
    : Math.max(12, mesh?.vertexStrideBytes ?? fallbackStride);
  const posAttr = split
    ? (mesh?.vertexStreams?.[0]?.attributes.find((a) => a.shaderLocation === 0) ?? {
        shaderLocation: 0,
        offset: 0,
        format: 'float32x3' as const,
      })
    : { shaderLocation: 0, offset: 0, format: 'float32x3' as const };
  return {
    key: `op:${stride}:${posAttr.offset}:${posAttr.format}`,
    masked: false,
    vertexLayoutId: 0,
    maxVertexStreamCount: 1,
    layouts: [
      {
        arrayStride: stride,
        stepMode: 'vertex',
        attributes: [{ shaderLocation: 0, offset: posAttr.offset, format: posAttr.format }],
      },
    ],
  };
}

function resolveMaskedSplitRasterLayout(
  mesh: CachedMeshRecord,
): VsmRasterMeshLayoutSpec | undefined {
  const streams = mesh.vertexStreams;
  if (mesh.hasSplitStreams !== true || streams === undefined || streams.length < 2) {
    return undefined;
  }
  const posStream = streams[0];
  if (posStream === undefined) return undefined;
  const posAttr = posStream.attributes.find((a) => a.shaderLocation === 0) ?? {
    shaderLocation: 0,
    offset: 0,
    format: 'float32x3' as const,
  };
  for (let sIdx = 1; sIdx < streams.length; sIdx++) {
    const st = streams[sIdx];
    const uvAttr = st?.attributes.find((a) => a.shaderLocation === 2);
    if (st === undefined || uvAttr === undefined) continue;
    const mask = (1 << 0) | (1 << sIdx);
    return {
      key: `mk:sp:${mask}:${posStream.arrayStride}:${posAttr.offset}:${st.arrayStride}:${uvAttr.offset}:${uvAttr.format}`,
      masked: true,
      vertexLayoutId: 1,
      vertexStreamMask: mask,
      layouts: [
        {
          arrayStride: posStream.arrayStride,
          stepMode: 'vertex',
          attributes: [{ shaderLocation: 0, offset: posAttr.offset, format: posAttr.format }],
        },
        {
          arrayStride: st.arrayStride,
          stepMode: 'vertex',
          attributes: [{ shaderLocation: 2, offset: uvAttr.offset, format: uvAttr.format }],
        },
      ],
    };
  }
  return undefined;
}

function resolveMeshRasterLayout(mesh: CachedMeshRecord, masked: boolean): VsmRasterMeshLayoutSpec {
  if (!masked) {
    return resolveOpaqueRasterLayout(mesh, 48);
  }
  const splitSpec = resolveMaskedSplitRasterLayout(mesh);
  if (splitSpec !== undefined) return splitSpec;
  const stride = Math.max(20, mesh.vertexStrideBytes ?? 48);
  const uvOffset = stride >= 32 ? 24 : 12;
  return {
    key: `mk:in:${stride}:${uvOffset}`,
    masked: true,
    vertexLayoutId: 0,
    maxVertexStreamCount: 1,
    layouts: [
      {
        arrayStride: stride,
        stepMode: 'vertex',
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 2, offset: uvOffset, format: 'float32x2' },
        ],
      },
    ],
  };
}

function resetReasonToCode(reason: VirtualShadowMapInvalidationKind): number {
  if (reason === 'cold-start') return VSM_INVALIDATION_COLD_START;
  if (reason === 'light-direction-changed') return VSM_INVALIDATION_LIGHT_DIRECTION;
  if (reason === 'depth-range-shift') return VSM_INVALIDATION_DEPTH_RANGE;
  return VSM_INVALIDATION_CONFIG_CHANGED;
}

function countDirectionalShadowLights(
  lights: readonly KernelStandardLightInput[] | undefined,
): number {
  if (lights === undefined) return 0;
  let count = 0;
  for (let i = 0; i < lights.length; i++) {
    const l = lights[i];
    const isDir = l?.kind === 'directional' || l?.kind === undefined;
    if (isDir && l?.castShadow === true) count += 1;
  }
  return count;
}

function findUnsupportedCasterReason(
  input: PrepareVirtualShadowMapFrameInput,
  lightMask: number,
): VirtualShadowMapFallbackReason | undefined {
  const rows = input.rowToObjectId;
  if (rows === undefined) return undefined;
  for (let r = 0; r < rows.length; r++) {
    const objId = rows[r];
    if (!objId) continue;
    const obj = input.resolveObject(objId);
    const activeCaster =
      obj !== undefined &&
      (obj.objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER &&
      (obj.layerMask & lightMask) !== 0;
    if (!activeCaster) continue;
    if (obj.skinned) return 'unsupported-caster-skinning';
    const mat = input.materialsById.get(obj.materialId);
    if (mat?.input.customShadowShaderKey !== undefined) {
      return 'unsupported-caster-custom-shadow';
    }
  }
  return undefined;
}

export class VirtualShadowMapController {
  private readonly committedProjState = createVsmRetainedProjectionState();
  private readonly stagedProjState = createVsmRetainedProjectionState();
  private pool: PoolBuffers | undefined;
  private work: DynamicWorkBuffers | undefined;
  private compiledShaders:
    | Omit<VsmShaderBundle, 'debugViewport' | 'resolveRasterShader'>
    | undefined;
  private readonly debugViewportShaders = new Map<GPUTextureFormat, ShaderProgramId>();
  private readonly rasterShaders = new Map<string, ShaderProgramId>();

  private readonly pendingWorldBoxes: number[] = [];
  private pendingBoundsOverflow = false;
  private pendingManualInvalidate = false;

  private committedFrameIndex = 0;
  private stagedFrameIndex = 0;
  private committedClusterCfgKey = '';
  private stagedClusterCfgKey = '';
  private committedExternalShadowRev: number | undefined = undefined;
  private stagedExternalShadowRev: number | undefined = undefined;
  private stagedConsumedBoxFloats = 0;
  private stagedConsumedOverflow = false;
  private stagedConsumedManual = false;
  private hasPreparedUncommittedFrame = false;

  private deviceEpoch = 1;
  private peakBufferBytes = 0;
  private replacementPeakBytes = 0;
  private poolAllocations = 0;
  private poolRetirements = 0;
  private deviceRecoveryResets = 0;
  private droppedLateReadbacks = 0;
  private readbackInFlight = false;
  private lastCompletedTelemetry: VirtualShadowMapGpuTelemetry | undefined;
  private lastDiagnostics: VirtualShadowMapFrameDiagnostics | undefined;
  private lastPlan: PreparedVirtualShadowMapPlan | undefined;

  private readonly frameUboScratch = new Uint8Array(VSM_FRAME_UNIFORM_BYTES);
  private readonly invalidRectsScratch = new Uint8Array(VSM_MAX_INVALID_RECTS * 16);
  private regularCasterScratch = new Float32Array(16 * 12);
  private rasterDrawsScratch = new Uint8Array(32 * VSM_RASTER_DRAW_UNIFORM_STRIDE);
  private rowSnapshotScratch = new Uint32Array(256);

  constructor(
    private readonly kernel: RenderKernelExecutionTarget,
    private readonly assets: KernelAssetApi,
  ) {}

  get diagnostics(): VirtualShadowMapFrameDiagnostics | undefined {
    return this.lastDiagnostics;
  }

  get currentPlan(): PreparedVirtualShadowMapPlan | undefined {
    return this.lastPlan;
  }

  hasRetainedState(): boolean {
    return (
      this.pool !== undefined ||
      this.work !== undefined ||
      this.compiledShaders !== undefined ||
      this.debugViewportShaders.size > 0 ||
      this.rasterShaders.size > 0
    );
  }

  invalidate(): void {
    this.pendingManualInvalidate = true;
  }

  markBoundsOverflow(): void {
    this.pendingBoundsOverflow = true;
  }

  /**
   * Records a single world-space AABB invalidation. When `committedProjState.initialized` is true,
   * finite boxes completely outside the last committed near-layer `lightVp` cannot overlap any
   * resident cached virtual page and are culled immediately so distant movers never trigger the
   * 128-box overflow cap.
   */
  recordInvalidatedWorldBounds(
    minX: number,
    minY: number,
    minZ: number,
    maxX: number,
    maxY: number,
    maxZ: number,
  ): void {
    if (this.pendingBoundsOverflow) return;
    if (this.committedProjState.initialized) {
      const hitPrevLayer = computeConservativeLightPageRect(
        minX,
        minY,
        minZ,
        maxX,
        maxY,
        maxZ,
        this.committedProjState.lightVp,
      );
      if (hitPrevLayer === undefined) return;
    }
    if (this.pendingWorldBoxes.length >= VSM_MAX_INVALID_RECTS * 6) {
      this.pendingBoundsOverflow = true;
      return;
    }
    this.pendingWorldBoxes.push(minX, minY, minZ, maxX, maxY, maxZ);
  }

  /**
   * Captures Old + New world-space AABBs from `ChangedShadowBoundsTracker` BEFORE CSM resets them.
   * No-op with zero allocations while VSM is disabled and has no live pool.
   */
  capturePendingShadowBounds(
    enabledHint: boolean,
    trackers: readonly ChangedShadowBoundsTracker[],
  ): void {
    if (!enabledHint && this.pool === undefined) return;
    for (let t = 0; t < trackers.length; t++) {
      const tr = trackers[t];
      if (tr === undefined || !tr.hasChanges) continue;
      if (tr.isUnbounded) {
        this.pendingBoundsOverflow = true;
        continue;
      }
      const count = tr.count;
      const raw = tr.rawBoxes;
      for (let i = 0; i < count; i++) {
        const base = i * 6;
        this.recordInvalidatedWorldBounds(
          raw[base] ?? 0,
          raw[base + 1] ?? 0,
          raw[base + 2] ?? 0,
          raw[base + 3] ?? 0,
          raw[base + 4] ?? 0,
          raw[base + 5] ?? 0,
        );
        if (this.pendingBoundsOverflow) break;
      }
    }
  }

  /** Commits staged projection state and consumes pending invalidations ONLY after `submitFrame` succeeds. */
  commitPreparedFrame(): void {
    if (!this.hasPreparedUncommittedFrame) return;
    copyVsmRetainedProjectionState(this.stagedProjState, this.committedProjState);
    this.committedFrameIndex = this.stagedFrameIndex;
    this.committedClusterCfgKey = this.stagedClusterCfgKey;
    this.committedExternalShadowRev = this.stagedExternalShadowRev;
    if (this.stagedConsumedBoxFloats > 0) {
      this.pendingWorldBoxes.splice(0, this.stagedConsumedBoxFloats);
    }
    if (this.stagedConsumedOverflow) this.pendingBoundsOverflow = false;
    if (this.stagedConsumedManual) this.pendingManualInvalidate = false;
    this.stagedConsumedBoxFloats = 0;
    this.stagedConsumedOverflow = false;
    this.stagedConsumedManual = false;
    this.hasPreparedUncommittedFrame = false;
    this.scheduleAsyncTelemetryPoll();
  }

  /** Preserves prior committed projection state and all pending AABB invalidations when a frame fails before GPU submit. */
  discardPreparedFrame(): void {
    this.stagedConsumedBoxFloats = 0;
    this.stagedConsumedOverflow = false;
    this.stagedConsumedManual = false;
    this.hasPreparedUncommittedFrame = false;
  }

  /** Drops stale GPU handles after WebGPU device loss and resets projection to cold start. */
  recover(): void {
    this.deviceEpoch += 1;
    this.deviceRecoveryResets += 1;
    this.pool = undefined;
    this.work = undefined;
    this.compiledShaders = undefined;
    this.debugViewportShaders.clear();
    this.rasterShaders.clear();
    this.pendingWorldBoxes.length = 0;
    this.pendingBoundsOverflow = false;
    this.pendingManualInvalidate = false;
    this.committedClusterCfgKey = '';
    this.stagedClusterCfgKey = '';
    this.committedExternalShadowRev = undefined;
    this.stagedExternalShadowRev = undefined;
    this.hasPreparedUncommittedFrame = false;
    this.readbackInFlight = false;
    this.lastPlan = undefined;
    resetVsmRetainedProjectionState(this.committedProjState);
    resetVsmRetainedProjectionState(this.stagedProjState);
  }

  dispose(): void {
    this.retireAllResources(false);
    this.lastDiagnostics = undefined;
    this.lastCompletedTelemetry = undefined;
  }

  async readGpuTelemetry(): Promise<VirtualShadowMapGpuTelemetry | undefined> {
    const p = this.pool;
    const readBuf = this.assets.readBuffer;
    if (p === undefined || readBuf === undefined) return this.lastCompletedTelemetry;
    const countersBuf = p.countersBuffer;
    const expectedEpoch = this.deviceEpoch;
    const activeGen = this.hasPreparedUncommittedFrame
      ? this.stagedProjState.projectionGeneration
      : this.committedProjState.projectionGeneration;
    const snapFrame = this.hasPreparedUncommittedFrame
      ? this.stagedFrameIndex
      : this.committedFrameIndex;
    const bytes = await readBuf.call(this.assets, countersBuf, VSM_COUNTERS_BYTES);
    if (bytes === undefined || bytes.byteLength < VSM_COUNTERS_BYTES) return undefined;
    const curGen = this.hasPreparedUncommittedFrame
      ? this.stagedProjState.projectionGeneration
      : this.committedProjState.projectionGeneration;
    if (
      this.deviceEpoch !== expectedEpoch ||
      curGen !== activeGen ||
      this.pool?.countersBuffer !== countersBuf
    ) {
      this.droppedLateReadbacks += 1;
      return this.lastCompletedTelemetry;
    }
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, VSM_COUNTERS_WORDS);
    const decoded = decodeVirtualShadowMapCounters(words, snapFrame, activeGen);
    this.lastCompletedTelemetry = decoded;
    if (this.lastDiagnostics !== undefined) {
      this.lastDiagnostics = { ...this.lastDiagnostics, lastCompletedGpuTelemetry: decoded };
    }
    return decoded;
  }

  private scheduleAsyncTelemetryPoll(): void {
    if (
      this.committedFrameIndex <= 1 ||
      this.readbackInFlight ||
      this.pool === undefined ||
      this.assets.readBuffer === undefined
    ) {
      return;
    }
    this.readbackInFlight = true;
    const expectedEpoch = this.deviceEpoch;
    const expectedGen = this.committedProjState.projectionGeneration;
    const snapFrame = this.committedFrameIndex;
    const countersBuf = this.pool.countersBuffer;
    void this.assets
      .readBuffer(countersBuf, VSM_COUNTERS_BYTES)
      .then((bytes) => {
        this.readbackInFlight = false;
        if (bytes === undefined || bytes.byteLength < VSM_COUNTERS_BYTES) return;
        if (
          this.deviceEpoch !== expectedEpoch ||
          this.committedProjState.projectionGeneration !== expectedGen ||
          this.pool?.countersBuffer !== countersBuf
        ) {
          this.droppedLateReadbacks += 1;
          return;
        }
        const words = new Uint32Array(bytes.buffer, bytes.byteOffset, VSM_COUNTERS_WORDS);
        const decoded = decodeVirtualShadowMapCounters(words, snapFrame, expectedGen);
        if (
          this.lastCompletedTelemetry !== undefined &&
          snapFrame < this.lastCompletedTelemetry.frameIndex
        ) {
          this.droppedLateReadbacks += 1;
          return;
        }
        this.lastCompletedTelemetry = decoded;
        if (this.lastDiagnostics !== undefined) {
          this.lastDiagnostics = { ...this.lastDiagnostics, lastCompletedGpuTelemetry: decoded };
        }
      })
      .catch(() => {
        this.readbackInFlight = false;
      });
  }

  private queryDeviceStorageLimitBytes(): number {
    const lim = this.kernel.deviceLimits?.();
    const maxStorage = lim?.maxStorageBufferBindingSize ?? DEFAULT_MAX_STORAGE_BINDING_BYTES;
    const maxBuf = lim?.maxBufferSize ?? DEFAULT_MAX_STORAGE_BINDING_BYTES;
    return Math.max(0, Math.min(maxStorage, maxBuf));
  }

  private queryStorageByteCeiling(explicitMaxBytes: number | undefined): number {
    const devCap = this.queryDeviceStorageLimitBytes();
    if (
      explicitMaxBytes !== undefined &&
      Number.isFinite(explicitMaxBytes) &&
      explicitMaxBytes > 0
    ) {
      return Math.min(devCap, Math.trunc(explicitMaxBytes));
    }
    return devCap;
  }

  private resolvePoolPageBudget(opts: NormalizedVirtualShadowMapOptions): number {
    const ceilingBytes = this.queryStorageByteCeiling(opts.maxPoolBytes);
    const maxByBytes = Math.floor(ceilingBytes / VSM_PAGE_BYTES);
    return Math.min(VSM_HARD_MAX_PHYSICAL_PAGES, maxByBytes, opts.maxPhysicalPages);
  }

  private retireAllResources(countAsPoolRetirement: boolean): void {
    if (this.pool !== undefined) {
      for (const b of [
        this.pool.frameUniformBuffer,
        this.pool.invalidRectsBuffer,
        this.pool.pageTableBuffer,
        this.pool.pageFlagsBuffer,
        this.pool.slotMetaBuffer,
        this.pool.depthPoolBuffer,
        this.pool.countersBuffer,
        this.pool.workListsBuffer,
        this.pool.windowsBuffer,
        this.pool.clearIndirectBuffer,
      ]) {
        if (b !== 0) this.assets.destroyBuffer(b);
      }
      this.pool = undefined;
      if (countAsPoolRetirement) this.poolRetirements += 1;
    }
    if (this.work !== undefined) {
      for (const b of [
        this.work.regularCastersBuffer,
        this.work.regularIndirectArgsBuffer,
        this.work.clusterWindowCountersBuffer,
        this.work.clusterWindowIndicesBuffer,
        this.work.clusterIndirectArgsBuffer,
        this.work.rasterDrawsBuffer,
      ]) {
        if (b !== 0) this.assets.destroyBuffer(b);
      }
      this.work = undefined;
    }
    if (this.compiledShaders !== undefined) {
      const sh = this.compiledShaders;
      for (const id of [
        sh.resetPages,
        sh.applyInvalidations,
        sh.shiftSlots,
        sh.markPages,
        sh.classifyResident,
        sh.pairMissing,
        sh.finalizeWindows,
        sh.clearDirtySlots,
        sh.cullRegularCasters,
        sh.initClusterWindows,
        sh.countClustersWindow,
        sh.reserveClustersWindow,
        sh.cullClustersWindow,
        sh.finishClustersWindow,
        sh.directionalProjection,
      ]) {
        if (id !== 0) this.assets.destroyShaderProgram(id);
      }
      this.compiledShaders = undefined;
    }
    for (const id of this.debugViewportShaders.values()) this.assets.destroyShaderProgram(id);
    this.debugViewportShaders.clear();
    for (const id of this.rasterShaders.values()) this.assets.destroyShaderProgram(id);
    this.rasterShaders.clear();
    this.pendingWorldBoxes.length = 0;
    this.pendingBoundsOverflow = false;
    this.pendingManualInvalidate = false;
    this.committedClusterCfgKey = '';
    this.stagedClusterCfgKey = '';
    this.committedExternalShadowRev = undefined;
    this.stagedExternalShadowRev = undefined;
    this.hasPreparedUncommittedFrame = false;
    this.lastPlan = undefined;
    resetVsmRetainedProjectionState(this.committedProjState);
    resetVsmRetainedProjectionState(this.stagedProjState);
  }

  private createBuf(size: number, usage: number, label: string): BufferId | undefined {
    const aligned = align16(size);
    const res = this.assets.createBuffer({ size: aligned, usage, label }, new Uint8Array(aligned));
    return res.ok ? res.value : undefined;
  }

  private ensurePoolBuffers(
    maxPhysicalPages: number,
    maxRasterWindows: number,
  ): PoolBuffers | undefined {
    const cur = this.pool;
    if (
      cur !== undefined &&
      cur.maxPhysicalPages === maxPhysicalPages &&
      cur.maxRasterWindows === maxRasterWindows
    ) {
      return cur;
    }
    const oldActiveBytes = this.computeActiveBufferBytes();
    const poolBytes = maxPhysicalPages * VSM_PAGE_BYTES;
    const slotMetaBytes = align16(maxPhysicalPages * 16);
    const workListsBytes = align16(computeVsmWorkListsWords(maxPhysicalPages) * 4);
    const windowsBytes = align16(maxRasterWindows * VSM_WINDOW_STRIDE_BYTES);

    const frameUbo = this.createBuf(
      VSM_FRAME_UNIFORM_BYTES,
      GPU_USAGE_UNIFORM_COPY_DST,
      'vsm.frame-ubo',
    );
    const invRects = this.createBuf(
      VSM_MAX_INVALID_RECTS * 16,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      'vsm.invalid-rects',
    );
    const pageTable = this.createBuf(
      VSM_PAGE_TABLE_BYTES,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      'vsm.shadow-page-table',
    );
    const pageFlags = this.createBuf(
      VSM_PAGE_TABLE_BYTES,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      'vsm.shadow-page-flags',
    );
    const slotMeta = this.createBuf(slotMetaBytes, GPU_USAGE_STORAGE_COPY_DST_SRC, 'vsm.slot-meta');
    const depthPool = this.createBuf(
      poolBytes,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      'vsm.shadow-depth-pool',
    );
    const counters = this.createBuf(
      VSM_COUNTERS_BYTES,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      'vsm.counters',
    );
    const workLists = this.createBuf(
      workListsBytes,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      'vsm.work-lists',
    );
    const windows = this.createBuf(
      windowsBytes,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      'vsm.raster-windows',
    );
    const clearIndirect = this.createBuf(
      16,
      GPU_USAGE_STORAGE_INDIRECT_COPY_DST_SRC,
      'vsm.clear-indirect',
    );

    const all = [
      frameUbo,
      invRects,
      pageTable,
      pageFlags,
      slotMeta,
      depthPool,
      counters,
      workLists,
      windows,
      clearIndirect,
    ];
    if (all.some((b) => b === undefined)) {
      for (const b of all) if (b !== undefined) this.assets.destroyBuffer(b);
      return undefined;
    }

    const coreBytes =
      align16(VSM_FRAME_UNIFORM_BYTES) +
      align16(VSM_MAX_INVALID_RECTS * 16) +
      align16(VSM_PAGE_TABLE_BYTES) * 2 +
      slotMetaBytes +
      align16(poolBytes) +
      align16(VSM_COUNTERS_BYTES) +
      workListsBytes +
      windowsBytes +
      16;

    if (oldActiveBytes > 0) {
      const transientPeak = oldActiveBytes + coreBytes;
      if (transientPeak > this.replacementPeakBytes) this.replacementPeakBytes = transientPeak;
    }
    if (cur !== undefined) {
      for (const b of [
        cur.frameUniformBuffer,
        cur.invalidRectsBuffer,
        cur.pageTableBuffer,
        cur.pageFlagsBuffer,
        cur.slotMetaBuffer,
        cur.depthPoolBuffer,
        cur.countersBuffer,
        cur.workListsBuffer,
        cur.windowsBuffer,
        cur.clearIndirectBuffer,
      ]) {
        this.assets.destroyBuffer(b);
      }
      this.poolRetirements += 1;
      this.committedClusterCfgKey = '';
      resetVsmRetainedProjectionState(this.committedProjState);
      resetVsmRetainedProjectionState(this.stagedProjState);
    }

    this.poolAllocations += 1;
    this.pool = {
      maxPhysicalPages,
      maxRasterWindows,
      frameUniformBuffer: frameUbo as BufferId,
      invalidRectsBuffer: invRects as BufferId,
      pageTableBuffer: pageTable as BufferId,
      pageFlagsBuffer: pageFlags as BufferId,
      slotMetaBuffer: slotMeta as BufferId,
      depthPoolBuffer: depthPool as BufferId,
      countersBuffer: counters as BufferId,
      workListsBuffer: workLists as BufferId,
      windowsBuffer: windows as BufferId,
      clearIndirectBuffer: clearIndirect as BufferId,
      poolBytes,
      coreBytes,
    };
    return this.pool;
  }

  private ensureRegularWorkSlice(
    cur: DynamicWorkBuffers | undefined,
    needReg: number,
    maxRasterWindows: number,
  ):
    | {
        readonly reused: boolean;
        readonly cap: number;
        readonly maxWindows: number;
        readonly castersBuf: BufferId;
        readonly indirectBuf: BufferId;
        readonly bytes: number;
      }
    | undefined {
    const reused =
      cur !== undefined &&
      cur.regularCap >= needReg &&
      cur.regularMaxWindows >= maxRasterWindows &&
      cur.regularIndirectArgsBuffer !== 0;
    if (reused && cur !== undefined) {
      return {
        reused: true,
        cap: cur.regularCap,
        maxWindows: cur.regularMaxWindows,
        castersBuf: cur.regularCastersBuffer,
        indirectBuf: cur.regularIndirectArgsBuffer,
        bytes: cur.regularBytes,
      };
    }
    let cap = cur?.regularCap ?? 16;
    while (cap < needReg) cap *= 2;
    const winCap = Math.max(cur?.regularMaxWindows ?? 0, maxRasterWindows);
    const castersBytes = align16(cap * VSM_REGULAR_CASTER_STRIDE_BYTES);
    const indirectBytes = align16(Math.max(1, cap * winCap) * 20);
    const castersBuf = this.createBuf(
      castersBytes,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      'vsm.regular-casters',
    );
    const indirectBuf = this.createBuf(
      indirectBytes,
      GPU_USAGE_STORAGE_INDIRECT_COPY_DST_SRC,
      'vsm.regular-indirect-args',
    );
    if (!castersBuf || !indirectBuf) {
      if (castersBuf) this.assets.destroyBuffer(castersBuf);
      if (indirectBuf) this.assets.destroyBuffer(indirectBuf);
      return undefined;
    }
    return {
      reused: false,
      cap,
      maxWindows: winCap,
      castersBuf,
      indirectBuf,
      bytes: castersBytes + indirectBytes,
    };
  }

  private computeBoundedClusterPoolWords(pairCap: number, perWindowIdxCap: number): number {
    const devStorageLimit = this.queryDeviceStorageLimitBytes();
    const maxPoolBytes = Math.max(
      VSM_PAGE_BYTES,
      Math.min(VSM_DEFAULT_MAX_WINDOW_INDEX_POOL_BYTES, devStorageLimit - 4096),
    );
    const maxPoolWords = Math.max(192, Math.floor(maxPoolBytes / 4));
    const desiredWords = Math.max(192, pairCap * perWindowIdxCap);
    return Math.min(desiredWords, maxPoolWords);
  }

  private ensureClusterWorkSlice(
    cur: DynamicWorkBuffers | undefined,
    needClusterPairs: number,
    needIdxCap: number,
  ):
    | {
        readonly reused: boolean;
        readonly pairCap: number;
        readonly poolWordsU32: number;
        readonly countersBuf: BufferId;
        readonly indicesBuf: BufferId;
        readonly indirectBuf: BufferId;
        readonly bytes: number;
      }
    | undefined {
    let pairCap = cur?.clusterPairCap ?? 16;
    while (pairCap < needClusterPairs) pairCap *= 2;
    const targetPoolWords = this.computeBoundedClusterPoolWords(pairCap, needIdxCap);
    const reused =
      cur !== undefined &&
      cur.clusterPairCap >= needClusterPairs &&
      cur.clusterPoolWordsU32 >= targetPoolWords;
    if (reused && cur !== undefined) {
      return {
        reused: true,
        pairCap: cur.clusterPairCap,
        poolWordsU32: cur.clusterPoolWordsU32,
        countersBuf: cur.clusterWindowCountersBuffer,
        indicesBuf: cur.clusterWindowIndicesBuffer,
        indirectBuf: cur.clusterIndirectArgsBuffer,
        bytes: cur.clusterBytes,
      };
    }
    const poolWords = Math.max(cur?.clusterPoolWordsU32 ?? 0, targetPoolWords);
    const countersBytes = align16(
      (VSM_CLUSTER_WIN_COUNTERS_HEADER_WORDS + pairCap * VSM_CLUSTER_WIN_COUNTERS_SLOT_WORDS) * 4,
    );
    const indicesBytes = align16(poolWords * 4);
    const indirectBytes = align16(pairCap * 20);
    const countersBuf = this.createBuf(
      countersBytes,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      'vsm.cluster-win-counters',
    );
    const indicesBuf = this.createBuf(
      indicesBytes,
      GPU_USAGE_STORAGE_INDEX_COPY_DST_SRC,
      'vsm.cluster-win-indices',
    );
    const indirectBuf = this.createBuf(
      indirectBytes,
      GPU_USAGE_STORAGE_INDIRECT_COPY_DST_SRC,
      'vsm.cluster-indirect-args',
    );
    if (!countersBuf || !indicesBuf || !indirectBuf) {
      if (countersBuf) this.assets.destroyBuffer(countersBuf);
      if (indicesBuf) this.assets.destroyBuffer(indicesBuf);
      if (indirectBuf) this.assets.destroyBuffer(indirectBuf);
      return undefined;
    }
    return {
      reused: false,
      pairCap,
      poolWordsU32: poolWords,
      countersBuf,
      indicesBuf,
      indirectBuf,
      bytes: countersBytes + indicesBytes + indirectBytes,
    };
  }

  private ensureRasterDrawUniformSlice(
    cur: DynamicWorkBuffers | undefined,
    needDraws: number,
  ):
    | {
        readonly reused: boolean;
        readonly drawCap: number;
        readonly drawsBuf: BufferId;
        readonly bytes: number;
      }
    | undefined {
    const reused =
      cur !== undefined && cur.rasterDrawCap >= needDraws && cur.rasterDrawsBuffer !== 0;
    if (reused && cur !== undefined) {
      return {
        reused: true,
        drawCap: cur.rasterDrawCap,
        drawsBuf: cur.rasterDrawsBuffer,
        bytes: cur.rasterDrawBytes,
      };
    }
    let drawCap = cur?.rasterDrawCap ?? 32;
    while (drawCap < needDraws) drawCap *= 2;
    const bytes = align16(drawCap * VSM_RASTER_DRAW_UNIFORM_STRIDE);
    const drawsBuf = this.createBuf(bytes, GPU_USAGE_UNIFORM_COPY_DST, 'vsm.raster-draws-ubo');
    if (!drawsBuf) return undefined;
    return { reused: false, drawCap, drawsBuf, bytes };
  }

  private rollbackFailedWorkSlices(
    reg: ReturnType<VirtualShadowMapController['ensureRegularWorkSlice']>,
    cl: ReturnType<VirtualShadowMapController['ensureClusterWorkSlice']>,
    dr: ReturnType<VirtualShadowMapController['ensureRasterDrawUniformSlice']>,
  ): void {
    if (reg && !reg.reused) {
      this.assets.destroyBuffer(reg.castersBuf);
      this.assets.destroyBuffer(reg.indirectBuf);
    }
    if (cl && !cl.reused) {
      this.assets.destroyBuffer(cl.countersBuf);
      this.assets.destroyBuffer(cl.indicesBuf);
      this.assets.destroyBuffer(cl.indirectBuf);
    }
    if (dr && !dr.reused) this.assets.destroyBuffer(dr.drawsBuf);
  }

  private destroyReplacedWorkSlices(
    cur: DynamicWorkBuffers | undefined,
    regReused: boolean,
    clReused: boolean,
    drReused: boolean,
  ): void {
    if (cur === undefined) return;
    if (!regReused) {
      this.assets.destroyBuffer(cur.regularCastersBuffer);
      this.assets.destroyBuffer(cur.regularIndirectArgsBuffer);
    }
    if (!clReused) {
      this.assets.destroyBuffer(cur.clusterWindowCountersBuffer);
      this.assets.destroyBuffer(cur.clusterWindowIndicesBuffer);
      this.assets.destroyBuffer(cur.clusterIndirectArgsBuffer);
    }
    if (!drReused) {
      this.assets.destroyBuffer(cur.rasterDrawsBuffer);
    }
  }

  private ensureDynamicWorkBuffers(
    regularCount: number,
    maxRasterWindows: number,
    clusterPairCount: number,
    windowIndexCapacityU32: number,
  ): DynamicWorkBuffers | undefined {
    const cur = this.work;
    const oldActive = this.computeActiveBufferBytes();
    const reg = this.ensureRegularWorkSlice(cur, Math.max(1, regularCount), maxRasterWindows);
    const cl = reg
      ? this.ensureClusterWorkSlice(
          cur,
          Math.max(1, clusterPairCount),
          Math.max(12, windowIndexCapacityU32),
        )
      : undefined;
    const dr = cl
      ? this.ensureRasterDrawUniformSlice(
          cur,
          Math.max(1, regularCount * maxRasterWindows + clusterPairCount),
        )
      : undefined;
    if (!reg || !cl || !dr) {
      this.rollbackFailedWorkSlices(reg, cl, dr);
      return undefined;
    }

    const newlyAllocatedBytes =
      (reg.reused ? 0 : reg.bytes) + (cl.reused ? 0 : cl.bytes) + (dr.reused ? 0 : dr.bytes);
    if (oldActive > 0 && newlyAllocatedBytes > 0) {
      this.replacementPeakBytes = Math.max(
        this.replacementPeakBytes,
        oldActive + newlyAllocatedBytes,
      );
    }
    this.destroyReplacedWorkSlices(cur, reg.reused, cl.reused, dr.reused);

    this.work = {
      regularCap: reg.cap,
      regularMaxWindows: reg.maxWindows,
      regularCastersBuffer: reg.castersBuf,
      regularIndirectArgsBuffer: reg.indirectBuf,
      regularBytes: reg.bytes,
      clusterPairCap: cl.pairCap,
      clusterPoolWordsU32: cl.poolWordsU32,
      clusterWindowCountersBuffer: cl.countersBuf,
      clusterWindowIndicesBuffer: cl.indicesBuf,
      clusterIndirectArgsBuffer: cl.indirectBuf,
      clusterBytes: cl.bytes,
      rasterDrawCap: dr.drawCap,
      rasterDrawsBuffer: dr.drawsBuf,
      rasterDrawBytes: dr.bytes,
    };
    return this.work;
  }

  private regCompute(
    code: string,
    entry: string,
    bgl: readonly KernelBindGroupLayoutEntry[],
    label: string,
  ): ShaderProgramId | undefined {
    const r = this.assets.registerShaderProgram({
      code,
      computeEntryPoint: entry,
      layoutFamilyId: 0,
      bindGroupLayouts: [bgl],
      label,
    });
    return r.ok ? r.value : undefined;
  }

  private getOrCompileDebugViewportShader(
    hdrFormat: GPUTextureFormat,
  ): ShaderProgramId | undefined {
    const cached = this.debugViewportShaders.get(hdrFormat);
    if (cached !== undefined) return cached;
    const dbgRes = this.assets.registerShaderProgram({
      code: buildVsmDebugViewportWgsl(),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_vsm_debug_viewport',
      layoutFamilyId: 0,
      bindGroupLayouts: [VSM_DEBUG_VIEWPORT_BGL],
      colorFormats: [hdrFormat],
      label: `vsm.debug-viewport.${hdrFormat}`,
    });
    if (!dbgRes.ok) return undefined;
    this.debugViewportShaders.set(hdrFormat, dbgRes.value);
    return dbgRes.value;
  }

  private compileCoreShaders():
    | Omit<VsmShaderBundle, 'debugViewport' | 'resolveRasterShader'>
    | undefined {
    const prepCode = buildVsmPrepareAndInvalidateWgsl();
    const allocCode = buildVsmAllocatePagesWgsl();
    const clEmitCode = buildVsmCullClustersEmitWgsl();
    const specs = [
      ['resetPages', prepCode, 'cs_vsm_reset_pages', VSM_PREPARE_INVALIDATE_BGL, 'vsm.reset-pages'],
      [
        'applyInvalidations',
        prepCode,
        'cs_vsm_apply_invalidations',
        VSM_PREPARE_INVALIDATE_BGL,
        'vsm.apply-invalidations',
      ],
      ['shiftSlots', prepCode, 'cs_vsm_shift_slots', VSM_PREPARE_INVALIDATE_BGL, 'vsm.shift-slots'],
      [
        'markPages',
        buildVsmMarkPagesWgsl(),
        'cs_vsm_mark_pages',
        VSM_MARK_PAGES_BGL,
        'vsm.mark-pages',
      ],
      [
        'classifyResident',
        allocCode,
        'cs_vsm_classify_resident',
        VSM_ALLOCATE_PAGES_BGL,
        'vsm.classify-resident',
      ],
      ['pairMissing', allocCode, 'cs_vsm_pair_missing', VSM_ALLOCATE_PAGES_BGL, 'vsm.pair-missing'],
      [
        'finalizeWindows',
        allocCode,
        'cs_vsm_finalize_windows',
        VSM_ALLOCATE_PAGES_BGL,
        'vsm.finalize-windows',
      ],
      [
        'clearDirtySlots',
        buildVsmClearDirtySlotsWgsl(),
        'cs_vsm_clear_dirty_slots',
        VSM_CLEAR_DIRTY_SLOTS_BGL,
        'vsm.clear-dirty-slots',
      ],
      [
        'cullRegularCasters',
        buildVsmCullRegularCastersWgsl(),
        'cs_vsm_cull_regular_casters',
        VSM_CULL_REGULAR_CASTERS_BGL,
        'vsm.cull-regular',
      ],
      [
        'initClusterWindows',
        clEmitCode,
        'cs_vsm_init_cluster_windows',
        VSM_CULL_CLUSTERS_EMIT_BGL,
        'vsm.init-cluster-windows',
      ],
      [
        'countClustersWindow',
        clEmitCode,
        'cs_vsm_count_clusters_window',
        VSM_CULL_CLUSTERS_EMIT_BGL,
        'vsm.count-clusters-window',
      ],
      [
        'reserveClustersWindow',
        clEmitCode,
        'cs_vsm_reserve_clusters_window',
        VSM_CULL_CLUSTERS_EMIT_BGL,
        'vsm.reserve-clusters-window',
      ],
      [
        'cullClustersWindow',
        clEmitCode,
        'cs_vsm_cull_clusters_window',
        VSM_CULL_CLUSTERS_EMIT_BGL,
        'vsm.cull-clusters-window',
      ],
      [
        'finishClustersWindow',
        buildVsmFinishClustersWindowWgsl(),
        'cs_vsm_finish_clusters_window',
        VSM_FINISH_CLUSTERS_WINDOW_BGL,
        'vsm.finish-clusters-window',
      ],
    ] as const;

    const compiled: Partial<Record<(typeof specs)[number][0], ShaderProgramId>> = {};
    const createdIds: ShaderProgramId[] = [];
    for (const [field, code, entry, bgl, label] of specs) {
      const id = this.regCompute(code, entry, bgl, label);
      if (id === undefined) {
        for (const prev of createdIds) this.assets.destroyShaderProgram(prev);
        return undefined;
      }
      compiled[field] = id;
      createdIds.push(id);
    }

    const projRes = this.assets.registerShaderProgram({
      code: buildVsmDirectionalProjectionWgsl(),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_vsm_directional_projection',
      layoutFamilyId: 0,
      bindGroupLayouts: [VSM_DIRECTIONAL_PROJECTION_BGL],
      colorFormats: ['rgba8unorm'],
      label: 'vsm.directional-projection',
    });
    if (!projRes.ok) {
      for (const prev of createdIds) this.assets.destroyShaderProgram(prev);
      return undefined;
    }

    return {
      ...(compiled as Required<typeof compiled>),
      directionalProjection: projRes.value,
    };
  }

  private ensureShaders(hdrFormat: GPUTextureFormat): VsmShaderBundle | undefined {
    if (this.compiledShaders === undefined) {
      this.compiledShaders = this.compileCoreShaders();
      if (this.compiledShaders === undefined) return undefined;
    }
    const debugViewport = this.getOrCompileDebugViewportShader(hdrFormat);
    if (debugViewport === undefined) return undefined;
    return {
      ...this.compiledShaders,
      debugViewport,
      resolveRasterShader: (spec) => this.getOrCompileRasterShader(spec),
    };
  }

  private getOrCompileRasterShader(spec: VsmRasterMeshLayoutSpec): ShaderProgramId {
    const cached = this.rasterShaders.get(spec.key);
    if (cached !== undefined) return cached;

    const res = this.assets.registerShaderProgram({
      code: spec.masked ? buildVsmRasterMaskedWgsl() : buildVsmRasterOpaqueWgsl(),
      vertexEntryPoint: spec.masked ? 'vs_vsm_raster_masked' : 'vs_vsm_raster_opaque',
      fragmentEntryPoint: spec.masked ? 'fs_vsm_raster_masked' : 'fs_vsm_raster_opaque',
      layoutFamilyId: 0,
      ...(spec.vertexStreamMask !== undefined
        ? { vertexStreamMask: spec.vertexStreamMask }
        : { maxVertexStreamCount: spec.maxVertexStreamCount ?? 1 }),
      bindGroupLayouts: [
        VSM_RASTER_SHARED_GROUP0_BGL,
        spec.masked ? VSM_RASTER_MASKED_GROUP1_BGL : VSM_RASTER_OPAQUE_GROUP1_BGL,
      ],
      vertexBufferLayouts: spec.layouts,
      colorTargets: [{ format: 'r8unorm', blendMode: 'none', writeMask: 0 }],
      label: `vsm.raster.${spec.key}`,
    });
    if (!res.ok) return 0 as ShaderProgramId;
    this.rasterShaders.set(spec.key, res.value);
    return res.value;
  }

  private computeActiveBufferBytes(): number {
    const poolCore = this.pool?.coreBytes ?? 0;
    const workBytes =
      this.work === undefined
        ? 0
        : this.work.regularBytes + this.work.clusterBytes + this.work.rasterDrawBytes;
    const total = poolCore + workBytes;
    if (total > this.peakBufferBytes) this.peakBufferBytes = total;
    if (total > this.replacementPeakBytes) this.replacementPeakBytes = total;
    return total;
  }

  private buildInactiveDiagnostics(
    enabled: boolean,
    reason: VirtualShadowMapFallbackReason,
    csmFallbackBytes: number,
    cpuPrepMs: number,
    frameIndex: number,
  ): VirtualShadowMapFrameDiagnostics {
    const activeBytes = this.computeActiveBufferBytes();
    const diag: VirtualShadowMapFrameDiagnostics = {
      enabled,
      active: false,
      fallbackReason: reason,
      frameIndex,
      projectionGeneration: this.committedProjState.projectionGeneration,
      fullWidth: 0,
      worldPerTexel: 0,
      worldPerPage: 0,
      deltaPageX: 0,
      deltaPageY: 0,
      poolPages: this.pool?.maxPhysicalPages ?? 0,
      poolBytes: this.pool?.poolBytes ?? 0,
      activeBufferBytes: activeBytes,
      peakBufferBytes: this.peakBufferBytes,
      replacementPeakBytes: this.replacementPeakBytes,
      csmFallbackBytes,
      invalidationReasons: [],
      invalidRectCount: 0,
      fullLayerInvalidated: false,
      regularCasterCandidateCount: 0,
      clusterInstanceCandidateCount: 0,
      clusterInputCandidateCount: 0,
      maxRasterWindows: 0,
      cpuPrepMs,
      gpuPassTimingsMs: null,
      gpuTimingUnavailableReason: 'timestamp-query-not-enabled',
      lifecycle: {
        poolAllocations: this.poolAllocations,
        poolRetirements: this.poolRetirements,
        deviceRecoveryResets: this.deviceRecoveryResets,
        droppedLateReadbacks: this.droppedLateReadbacks,
      },
      lastCompletedGpuTelemetry: this.lastCompletedTelemetry,
    };
    this.lastDiagnostics = diag;
    this.lastPlan = undefined;
    return diag;
  }

  private checkPreconditions(
    input: PrepareVirtualShadowMapFrameInput,
  ):
    | { readonly ok: true; readonly dirLight: KernelStandardLightInput }
    | { readonly ok: false; readonly reason: VirtualShadowMapFallbackReason } {
    if (!input.supportsCompute) return { ok: false, reason: 'compute-unsupported' };
    if (!input.deferredPath) return { ok: false, reason: 'non-deferred-path' };
    if (input.isMsaa) return { ok: false, reason: 'msaa-unsupported' };

    const lim = this.kernel.deviceLimits?.();
    if (
      lim !== undefined &&
      (lim.maxStorageBuffersPerShaderStage ?? 8) < MIN_STORAGE_BUFFERS_PER_STAGE
    ) {
      return { ok: false, reason: 'storage-limit-exceeded' };
    }
    if (this.queryDeviceStorageLimitBytes() < VSM_PAGE_BYTES) {
      return { ok: false, reason: 'storage-limit-exceeded' };
    }

    const dirShadowCount = countDirectionalShadowLights(input.lights);
    if (dirShadowCount === 0 || input.shadowLightIdx < 0) {
      return { ok: false, reason: 'no-directional-shadow-light' };
    }
    if (dirShadowCount > 1) {
      return { ok: false, reason: 'multiple-directional-shadow-lights' };
    }
    const dirLight = input.lights?.[input.shadowLightIdx];
    if (dirLight === undefined) return { ok: false, reason: 'no-directional-shadow-light' };

    const lightMask = (dirLight.shadowLayerMask ?? 0xffff_ffff) >>> 0;
    const unsupportedReason = findUnsupportedCasterReason(input, lightMask);
    if (unsupportedReason !== undefined) {
      return { ok: false, reason: unsupportedReason };
    }
    return { ok: true, dirLight };
  }

  private resolveRegularCasterMaterialState(
    obj: DirectRowIndirectObjectInfo,
    mat: CachedMaterialRecord,
    input: PrepareVirtualShadowMapFrameInput,
  ) {
    const masked =
      mat.masked || (obj.objFlags & OBJ_FLAG_MASKED) !== 0 || (mat.input.alphaCutoff ?? 0) > 0;
    const p = mat.params;
    return {
      masked,
      alphaCutoff: p[6] ?? mat.input.alphaCutoff ?? 0.5,
      albedoAlpha: p[3] ?? mat.baseColor[3] ?? 1.0,
      flipY: (Math.round(p[7] ?? 0) & 16) !== 0 || mat.input.flipYBaseColor === true,
      baseColorTexId: mat.baseColorTexId ?? input.defaultWhiteTexture,
      samplerId: mat.samplerId ?? input.defaultMaterialSampler,
      uvTransform: mat.input.uvTransform ?? [1, 0, 0, 1, 0, 0],
    };
  }

  private resolveRegularCasterSubmesh(mesh: CachedMeshRecord, submeshStart: number | undefined) {
    const subIdx = Math.max(0, Math.min(mesh.submeshes.length - 1, submeshStart ?? 0));
    return (
      mesh.submeshes[subIdx] ?? {
        firstIndex: 0,
        indexCount: mesh.indexCount,
        baseVertex: 0,
        firstVertex: 0,
        vertexCount: mesh.vertexCount,
      }
    );
  }

  private buildCandidateRegularCaster(
    sceneRow: number,
    obj: DirectRowIndirectObjectInfo,
    input: PrepareVirtualShadowMapFrameInput,
    proj: VsmProjectionResult,
  ): CandidateRegularCaster | undefined {
    const mesh = input.meshesById.get(obj.meshId);
    const mat = input.materialsById.get(obj.materialId);
    const matMeta = input.materialMetaById.get(obj.materialId);
    const isTransparent = mat?.transparent === true || (obj.objFlags & OBJ_FLAG_TRANSPARENT) !== 0;
    if (!mesh || !mat || !matMeta || isTransparent) return undefined;

    const wb = transformWorldAabb(obj.localBoundsMin, obj.localBoundsMax, obj.world, obj.offset);
    if (
      computeConservativeLightPageRect(
        wb.min[0],
        wb.min[1],
        wb.min[2],
        wb.max[0],
        wb.max[1],
        wb.max[2],
        proj.cullLightVp,
      ) === undefined
    ) {
      return undefined;
    }

    const sub = this.resolveRegularCasterSubmesh(mesh, obj.submeshStart);
    if (sub.indexCount <= 0) return undefined;
    const matState = this.resolveRegularCasterMaterialState(obj, mat, input);

    return {
      sceneRow,
      meshId: obj.meshId,
      isUint32Index: mesh.isUint32Index,
      rasterLayout: resolveMeshRasterLayout(mesh, matState.masked),
      renderStateBits: (matMeta.renderStateBits & VSM_RASTER_STATE_MASK) >>> 0,
      firstIndex: sub.firstIndex,
      indexCount: sub.indexCount,
      baseVertex: sub.baseVertex,
      vertexCount: sub.vertexCount,
      worldMin: wb.min,
      worldMax: wb.max,
      ...matState,
    };
  }

  private collectRegularCasters(
    input: PrepareVirtualShadowMapFrameInput,
    proj: VsmProjectionResult,
    lightMask: number,
    clusterHandledObjectIds: ReadonlySet<number>,
  ): CandidateRegularCaster[] {
    const rows = input.rowToObjectId;
    if (rows === undefined) return [];
    const out: CandidateRegularCaster[] = [];
    for (let sceneRow = 0; sceneRow < rows.length; sceneRow++) {
      const objId = rows[sceneRow];
      if (!objId || clusterHandledObjectIds.has(objId)) continue;
      const obj = input.resolveObject(objId);
      const isCaster =
        obj !== undefined &&
        (obj.objFlags & VISIBLE_SHADOW_CASTER) === VISIBLE_SHADOW_CASTER &&
        (obj.layerMask & lightMask) !== 0;
      if (!isCaster) continue;
      const candidate = this.buildCandidateRegularCaster(sceneRow, obj, input, proj);
      if (candidate !== undefined) out.push(candidate);
    }
    return out;
  }

  private projectPendingInvalidRects(proj: VsmProjectionResult): VsmPageRect[] {
    const rects: VsmPageRect[] = [];
    for (let i = 0; i < this.pendingWorldBoxes.length; i += 6) {
      const r = computeConservativeLightPageRect(
        this.pendingWorldBoxes[i] ?? 0,
        this.pendingWorldBoxes[i + 1] ?? 0,
        this.pendingWorldBoxes[i + 2] ?? 0,
        this.pendingWorldBoxes[i + 3] ?? 0,
        this.pendingWorldBoxes[i + 4] ?? 0,
        this.pendingWorldBoxes[i + 5] ?? 0,
        proj.lightVp,
      );
      if (r !== undefined) rects.push(r);
    }
    return rects;
  }

  private evaluatePendingInvalidations(
    proj: VsmProjectionResult,
    clusterCfgKey: string,
    externalShadowRev: number | undefined,
  ): {
    readonly reasons: readonly VirtualShadowMapInvalidationKind[];
    readonly rects: readonly VsmPageRect[];
    readonly fullReasonCode: number;
  } {
    const reasons: VirtualShadowMapInvalidationKind[] = [];
    let fullReasonCode = VSM_INVALIDATION_NONE;
    if (proj.resetReason !== undefined) {
      reasons.push(proj.resetReason);
      fullReasonCode = resetReasonToCode(proj.resetReason);
    }
    const cfgChanged =
      this.committedClusterCfgKey !== '' && this.committedClusterCfgKey !== clusterCfgKey;
    const extRevChanged =
      this.committedExternalShadowRev !== undefined &&
      externalShadowRev !== undefined &&
      externalShadowRev !== this.committedExternalShadowRev &&
      this.pendingWorldBoxes.length === 0;
    if (cfgChanged) {
      reasons.push('config-changed');
      if (fullReasonCode === VSM_INVALIDATION_NONE)
        fullReasonCode = VSM_INVALIDATION_CONFIG_CHANGED;
    }
    if (this.pendingManualInvalidate || extRevChanged) {
      reasons.push('manual-invalidation');
      if (fullReasonCode === VSM_INVALIDATION_NONE)
        fullReasonCode = VSM_INVALIDATION_CONFIG_CHANGED;
    }
    if (this.pendingBoundsOverflow) {
      reasons.push('bounds-history-overflow');
      fullReasonCode = VSM_INVALIDATION_BOUNDS_OVERFLOW;
    }

    const rects =
      fullReasonCode === VSM_INVALIDATION_NONE && this.pendingWorldBoxes.length > 0
        ? this.projectPendingInvalidRects(proj)
        : [];
    if (rects.length > 0) reasons.push('bounds-update');

    this.stagedClusterCfgKey = clusterCfgKey;
    this.stagedExternalShadowRev = externalShadowRev;
    this.stagedConsumedBoxFloats = this.pendingWorldBoxes.length;
    this.stagedConsumedOverflow = this.pendingBoundsOverflow;
    this.stagedConsumedManual = this.pendingManualInvalidate;
    return { reasons, rects, fullReasonCode };
  }

  private packAllRasterDrawUniforms(
    work: DynamicWorkBuffers,
    maxRasterWindows: number,
    regularDraws: readonly VsmPreparedRegularDraw[],
    clusterBatches: readonly VsmPreparedClusterBatchWindow[],
  ): number {
    let totalDraws = 0;
    for (let w = 0; w < maxRasterWindows; w++) {
      totalDraws += regularDraws.length;
      for (const cb of clusterBatches) totalDraws += cb.instanceDraws.length;
    }
    if (totalDraws === 0) return 0;

    const needBytes = totalDraws * VSM_RASTER_DRAW_UNIFORM_STRIDE;
    if (this.rasterDrawsScratch.byteLength < needBytes) {
      this.rasterDrawsScratch = new Uint8Array(
        Math.max(needBytes, this.rasterDrawsScratch.byteLength * 2),
      );
    }
    this.rasterDrawsScratch.fill(0, 0, needBytes);

    let cursor = 0;
    for (let w = 0; w < maxRasterWindows; w++) {
      for (let c = 0; c < regularDraws.length; c++) {
        const rd = regularDraws[c] as VsmPreparedRegularDraw;
        const off = cursor * VSM_RASTER_DRAW_UNIFORM_STRIDE;
        packVsmRasterDrawUniform(
          {
            sceneRow: rd.sceneRow,
            windowIndex: w,
            alphaCutoff: rd.alphaCutoff,
            albedoAlpha: rd.albedoAlpha,
            flipY: rd.flipY,
            masked: rd.masked,
            uvTransform: rd.uvTransform,
          },
          this.rasterDrawsScratch.subarray(off, off + 64),
        );
        cursor += 1;
      }
      for (const cb of clusterBatches) {
        for (let inst = 0; inst < cb.instanceDraws.length; inst++) {
          const id = cb.instanceDraws[inst];
          if (id === undefined) continue;
          const off = cursor * VSM_RASTER_DRAW_UNIFORM_STRIDE;
          packVsmRasterDrawUniform(
            {
              sceneRow: id.sceneRow,
              windowIndex: w,
              alphaCutoff: 0,
              albedoAlpha: 1,
              flipY: false,
              masked: false,
            },
            this.rasterDrawsScratch.subarray(off, off + 64),
          );
          cursor += 1;
        }
      }
    }
    this.assets.writeBuffer(
      work.rasterDrawsBuffer,
      0,
      this.rasterDrawsScratch.subarray(0, needBytes),
    );
    return cursor;
  }

  private uploadCasterAndDrawUniformBuffers(
    work: DynamicWorkBuffers,
    maxRasterWindows: number,
    regularCasters: readonly CandidateRegularCaster[],
    clusterViewPlan: ClusterLodPreparedViewPlan | undefined,
    meshesById: ReadonlyMap<MeshId, CachedMeshRecord>,
    windowIndexCapacityU32: number,
  ): {
    readonly regularDraws: readonly VsmPreparedRegularDraw[];
    readonly clusterBatches: readonly VsmPreparedClusterBatchWindow[];
    readonly totalClusterPairs: number;
    readonly totalRasterDrawCount: number;
  } {
    if (regularCasters.length > 0) {
      const needFloats = regularCasters.length * 12;
      if (this.regularCasterScratch.length < needFloats) {
        this.regularCasterScratch = new Float32Array(needFloats * 2);
      }
      const f32 = this.regularCasterScratch;
      const u32 = new Uint32Array(f32.buffer);
      for (let i = 0; i < regularCasters.length; i++) {
        const c = regularCasters[i] as CandidateRegularCaster;
        const b = i * 12;
        f32[b] = c.worldMin[0];
        f32[b + 1] = c.worldMin[1];
        f32[b + 2] = c.worldMin[2];
        f32[b + 3] = 0;
        f32[b + 4] = c.worldMax[0];
        f32[b + 5] = c.worldMax[1];
        f32[b + 6] = c.worldMax[2];
        f32[b + 7] = 0;
        u32[b + 8] = c.indexCount >>> 0;
        u32[b + 9] = c.firstIndex >>> 0;
        u32[b + 10] = c.baseVertex >>> 0;
        u32[b + 11] = c.vertexCount >>> 0;
      }
      this.assets.writeBuffer(
        work.regularCastersBuffer,
        0,
        new Uint8Array(f32.buffer, 0, needFloats * 4),
      );
    }

    const regularDraws: VsmPreparedRegularDraw[] = regularCasters.map((c, casterIndex) => ({
      casterIndex,
      meshId: c.meshId,
      isUint32Index: c.isUint32Index,
      rasterLayout: c.rasterLayout,
      renderStateBits: c.renderStateBits,
      masked: c.masked,
      baseColorTexId: c.baseColorTexId,
      samplerId: c.samplerId,
      sceneRow: c.sceneRow,
      alphaCutoff: c.alphaCutoff,
      albedoAlpha: c.albedoAlpha,
      flipY: c.flipY,
      uvTransform: c.uvTransform,
    }));

    const clusterBatches: VsmPreparedClusterBatchWindow[] = [];
    let baseDrawOffsetU32 = 0;
    if (clusterViewPlan?.active === true) {
      for (const batch of clusterViewPlan.dispatches) {
        const batchDraws = clusterViewPlan.draws.filter(
          (d) => d.batchKey === batch.batchKey && d.fallbackOnly !== true,
        );
        const instanceDraws = batchDraws.map((d) => ({
          meshId: d.meshId,
          sceneRow: d.sceneRow,
          rasterLayout: resolveOpaqueRasterLayout(meshesById.get(d.meshId), d.vertexStrideBytes),
          renderStateBits: (d.renderStateBits & VSM_RASTER_STATE_MASK) >>> 0,
        }));
        clusterBatches.push({
          batch,
          cullUniformBytes: packVsmClusterWindowCullUniform({
            batchSize: batch.batchSize,
            groupCount: batch.asset.tables.groupCount,
            clusterCount: batch.asset.tables.clusterCount,
            decisionStrideU32: batch.decisionStrideU32,
            windowIndexCapacityU32,
            maxRasterWindows,
            baseDrawOffsetU32,
          }),
          baseDrawOffsetU32,
          instanceDraws,
        });
        baseDrawOffsetU32 += batch.batchSize * maxRasterWindows;
      }
    }

    const totalRasterDrawCount = this.packAllRasterDrawUniforms(
      work,
      maxRasterWindows,
      regularDraws,
      clusterBatches,
    );
    return {
      regularDraws,
      clusterBatches,
      totalClusterPairs: baseDrawOffsetU32,
      totalRasterDrawCount,
    };
  }

  private snapshotSceneRows(raw: ArrayLike<number> | undefined): Uint32Array | undefined {
    if (raw === undefined) return undefined;
    const n = raw.length;
    if (this.rowSnapshotScratch.length < n) {
      this.rowSnapshotScratch = new Uint32Array(Math.max(256, n * 2));
    }
    for (let i = 0; i < n; i++) {
      this.rowSnapshotScratch[i] = raw[i] ?? 0;
    }
    return this.rowSnapshotScratch.subarray(0, n);
  }

  private prepareClusterLodDecisionsView(
    safeInput: PrepareVirtualShadowMapFrameInput,
    proj: VsmProjectionResult,
    lightMask: number,
  ): {
    readonly clusterViewPlan: ClusterLodPreparedViewPlan | undefined;
    readonly clusterHandledIds: ReadonlySet<number>;
    readonly clusterInputCandidateCount: number;
  } {
    const clusterHandledIds = new Set<number>();
    if (!safeInput.clusterConfig.enabled || !safeInput.clusterController.hasRegisteredAssets) {
      return { clusterViewPlan: undefined, clusterHandledIds, clusterInputCandidateCount: 0 };
    }
    const projYScale = Math.hypot(proj.lightVp[1] ?? 0, proj.lightVp[5] ?? 0, proj.lightVp[9] ?? 0);
    const clusterViewPlan = safeInput.clusterController.prepareView(
      {
        enabled: true,
        emitDebugMeta: false,
        view: {
          viewKey: 'vsm-near-0',
          isShadow: true,
          decisionsOnly: true,
          viewProjMatrix: proj.lightVp,
          cullViewProjMatrix: proj.cullLightVp,
          camWorldOrigin: proj.lightCameraPos,
          camWorldForward: proj.lightDir,
          projYScale: projYScale > 1e-8 ? projYScale : 1,
          viewportWidth: 16384,
          viewportHeight: 16384,
          near: 0.1,
          isOrthographic: true,
          targetPixelsPerEdge: safeInput.clusterConfig.shadowTargetPixelsPerEdge,
          maxShadowInstances: safeInput.clusterConfig.maxShadowInstances,
        },
        layerMask: lightMask,
        maxBatchByteBudgetOverride: safeInput.clusterConfig.maxBatchByteBudgetOverride,
        tierSafetyMultiplier: safeInput.clusterConfig.tierSafetyMultiplier,
        rowToObjectId: safeInput.rowToObjectId,
        resolveObject: (objectId) => {
          const o = safeInput.resolveObject(objectId);
          return o !== undefined && (o.objFlags & OBJ_FLAG_CAST_SHADOW) !== 0 ? o : undefined;
        },
        meshesById: safeInput.meshesById,
        materialsById: safeInput.materialsById,
        materialMetaById: safeInput.materialMetaById,
      },
      safeInput.supportsCompute,
    );
    let clusterInputCandidateCount = 0;
    if (clusterViewPlan.active) {
      for (const d of clusterViewPlan.draws) {
        if (d.fallbackOnly !== true) clusterHandledIds.add(d.objectId);
      }
      for (const b of clusterViewPlan.dispatches) {
        clusterInputCandidateCount += b.asset.tables.clusterCount * b.batchSize;
      }
    }
    return { clusterViewPlan, clusterHandledIds, clusterInputCandidateCount };
  }

  private failPrepare(
    reason: VirtualShadowMapFallbackReason,
    csmFallbackBytes: number,
    t0: number,
    nextFrameIndex: number,
    retirePoolOnFallback: boolean,
  ): undefined {
    this.hasPreparedUncommittedFrame = false;
    if (retirePoolOnFallback && this.hasRetainedState()) {
      this.retireAllResources(true);
    }
    this.buildInactiveDiagnostics(
      true,
      reason,
      csmFallbackBytes,
      performance.now() - t0,
      nextFrameIndex,
    );
    return undefined;
  }

  prepareFrame(input: PrepareVirtualShadowMapFrameInput): PreparedVirtualShadowMapPlan | undefined {
    const t0 = performance.now();
    const opts = normalizeVirtualShadowMapOptions(input.options);
    if (!opts.enabled) {
      this.hasPreparedUncommittedFrame = false;
      if (this.hasRetainedState()) this.retireAllResources(true);
      this.lastDiagnostics = undefined;
      this.lastPlan = undefined;
      return undefined;
    }

    const debugMode = input.debugModeOverride ?? opts.debugMode;
    const nextFrameIndex = this.committedFrameIndex + 1;
    const snapRows = this.snapshotSceneRows(input.rowToObjectId);
    const safeInput =
      snapRows === input.rowToObjectId ? input : { ...input, rowToObjectId: snapRows };

    const pre = this.checkPreconditions(safeInput);
    if (!pre.ok) {
      return this.failPrepare(pre.reason, input.csmFallbackBytes, t0, nextFrameIndex, true);
    }

    const maxPhysicalPages = this.resolvePoolPageBudget(opts);
    if (maxPhysicalPages < 1) {
      return this.failPrepare(
        'storage-limit-exceeded',
        input.csmFallbackBytes,
        t0,
        nextFrameIndex,
        true,
      );
    }

    const { maxRasterWindows, maxWindowClusterIndices: windowIndexCapacityU32 } = opts;
    const pool = this.ensurePoolBuffers(maxPhysicalPages, maxRasterWindows);
    const shaders = this.ensureShaders(input.hdrFormat);
    if (pool === undefined || shaders === undefined) {
      return this.failPrepare(
        'resource-allocation-failed',
        input.csmFallbackBytes,
        t0,
        nextFrameIndex,
        false,
      );
    }

    const dirLight = pre.dirLight;
    copyVsmRetainedProjectionState(this.committedProjState, this.stagedProjState);
    const proj = computeNearLayerVsmProjection(
      {
        cameraPos: input.camera.position,
        cameraForward: extractCameraForward(input.camera),
        lightDir: dirLight.direction ?? [-0.5, -1.0, -0.3],
        firstLevelExtent: opts.firstLevelExtent,
        snapPages: opts.snapPages,
        shadowDistance: dirLight.shadowDistance,
      },
      this.stagedProjState,
    );

    const lightMask = (dirLight.shadowLayerMask ?? 0xffff_ffff) >>> 0;
    const clPrep = this.prepareClusterLodDecisionsView(safeInput, proj, lightMask);
    const regularCasters = this.collectRegularCasters(
      safeInput,
      proj,
      lightMask,
      clPrep.clusterHandledIds,
    );
    const totalClusterInstances =
      clPrep.clusterViewPlan?.dispatches.reduce((acc, d) => acc + d.batchSize, 0) ?? 0;
    const totalClusterPairs = totalClusterInstances * maxRasterWindows;

    const work = this.ensureDynamicWorkBuffers(
      regularCasters.length,
      maxRasterWindows,
      totalClusterPairs,
      windowIndexCapacityU32,
    );
    if (work === undefined) {
      return this.failPrepare(
        'resource-allocation-failed',
        input.csmFallbackBytes,
        t0,
        nextFrameIndex,
        false,
      );
    }

    const clusterCfgKey = `${input.clusterConfig.enabled ? 1 : 0}:${input.clusterConfig.shadowTargetPixelsPerEdge ?? ''}`;
    const inv = this.evaluatePendingInvalidations(
      proj,
      clusterCfgKey,
      input.externalShadowCastersRevision,
    );
    if (inv.rects.length > 0) {
      this.assets.writeBuffer(
        pool.invalidRectsBuffer,
        0,
        packVsmInvalidRects(inv.rects, this.invalidRectsScratch).subarray(0, inv.rects.length * 16),
      );
    }

    const { filterProfile, marginTexels } = resolveFilterProfileAndMargin(dirLight.shadowFilter);
    const biases = resolveStandardShadowBiases(dirLight, proj.lightVp);
    this.assets.writeBuffer(
      pool.frameUniformBuffer,
      0,
      packVsmFrameUniform(
        {
          lightVp: proj.lightVp,
          worldPerTexel: proj.worldPerTexel,
          depthSpan: proj.depthSpan,
          constantBias: dirLight.shadowBiasMode === 'constant',
          lightDir: proj.lightDir,
          depthBias: biases.shadowBias,
          normalBias: biases.shadowNormalBias,
          filterMarginTexels: marginTexels,
          maxPhysicalPages,
          maxRasterWindows,
          frameIndex: nextFrameIndex,
          projectionGeneration: proj.projectionGeneration,
          deltaPageX: proj.deltaPageX,
          deltaPageY: proj.deltaPageY,
          projectionReset: proj.resetReason !== undefined,
          fullInvalidationReasonCode: inv.fullReasonCode,
          invalidRectCount: inv.rects.length,
          regularCasterCount: regularCasters.length,
          viewWidth: input.viewWidth,
          viewHeight: input.viewHeight,
          debugModeCode: resolveDebugModeCode(debugMode),
          hasContactShadow: input.hasContactShadow,
          filterProfile,
        },
        this.frameUboScratch,
      ),
    );

    const uploaded = this.uploadCasterAndDrawUniformBuffers(
      work,
      maxRasterWindows,
      regularCasters,
      clPrep.clusterViewPlan,
      input.meshesById,
      windowIndexCapacityU32,
    );

    const activeBufferBytes = this.computeActiveBufferBytes();
    const cpuPrepMs = performance.now() - t0;
    const buffers: VirtualShadowMapInspectionBuffers = {
      pageTableBuffer: pool.pageTableBuffer,
      pageFlagsBuffer: pool.pageFlagsBuffer,
      slotMetaBuffer: pool.slotMetaBuffer,
      depthPoolBuffer: pool.depthPoolBuffer,
      countersBuffer: pool.countersBuffer,
      windowsBuffer: pool.windowsBuffer,
      clearIndirectBuffer: pool.clearIndirectBuffer,
    };

    const diagnostics: VirtualShadowMapFrameDiagnostics = {
      enabled: true,
      active: true,
      ...(debugMode !== undefined ? { debugMode } : {}),
      frameIndex: nextFrameIndex,
      projectionGeneration: proj.projectionGeneration,
      fullWidth: proj.fullWidth,
      worldPerTexel: proj.worldPerTexel,
      worldPerPage: proj.worldPerPage,
      deltaPageX: proj.deltaPageX,
      deltaPageY: proj.deltaPageY,
      poolPages: maxPhysicalPages,
      poolBytes: pool.poolBytes,
      activeBufferBytes,
      peakBufferBytes: this.peakBufferBytes,
      replacementPeakBytes: this.replacementPeakBytes,
      csmFallbackBytes: input.csmFallbackBytes,
      invalidationReasons: inv.reasons,
      invalidRectCount: inv.rects.length,
      fullLayerInvalidated: inv.fullReasonCode !== VSM_INVALIDATION_NONE,
      regularCasterCandidateCount: regularCasters.length,
      clusterInstanceCandidateCount: totalClusterInstances,
      clusterInputCandidateCount: clPrep.clusterInputCandidateCount,
      maxRasterWindows,
      cpuPrepMs,
      gpuPassTimingsMs: null,
      gpuTimingUnavailableReason: 'timestamp-query-not-enabled',
      lifecycle: {
        poolAllocations: this.poolAllocations,
        poolRetirements: this.poolRetirements,
        deviceRecoveryResets: this.deviceRecoveryResets,
        droppedLateReadbacks: this.droppedLateReadbacks,
      },
      buffers,
      lastCompletedGpuTelemetry: this.lastCompletedTelemetry,
    };

    this.stagedFrameIndex = nextFrameIndex;
    this.hasPreparedUncommittedFrame = true;
    this.lastDiagnostics = diagnostics;

    const plan: PreparedVirtualShadowMapPlan = {
      active: true,
      debugMode,
      maxPhysicalPages,
      maxRasterWindows,
      regularCasterCount: regularCasters.length,
      totalClusterWindowPairs: uploaded.totalClusterPairs,
      totalRasterDrawCount: uploaded.totalRasterDrawCount,
      windowIndexCapacityU32,
      hasContactShadow: input.hasContactShadow,
      defaultWhiteTexture: input.defaultWhiteTexture,
      defaultSampler: input.defaultMaterialSampler,
      shaders,
      frameUniformBuffer: pool.frameUniformBuffer,
      invalidRectsBuffer: pool.invalidRectsBuffer,
      pageTableBuffer: pool.pageTableBuffer,
      pageFlagsBuffer: pool.pageFlagsBuffer,
      slotMetaBuffer: pool.slotMetaBuffer,
      depthPoolBuffer: pool.depthPoolBuffer,
      countersBuffer: pool.countersBuffer,
      workListsBuffer: pool.workListsBuffer,
      windowsBuffer: pool.windowsBuffer,
      clearIndirectBuffer: pool.clearIndirectBuffer,
      regularCastersBuffer: work.regularCastersBuffer,
      regularIndirectArgsBuffer: work.regularIndirectArgsBuffer,
      clusterWindowCountersBuffer: work.clusterWindowCountersBuffer,
      clusterWindowIndicesBuffer: work.clusterWindowIndicesBuffer,
      clusterIndirectArgsBuffer: work.clusterIndirectArgsBuffer,
      rasterDrawsBuffer: work.rasterDrawsBuffer,
      regularDraws: uploaded.regularDraws,
      clusterBatches: uploaded.clusterBatches,
      clusterViewPlan: clPrep.clusterViewPlan,
      diagnostics,
    };
    this.lastPlan = plan;
    return plan;
  }
}
