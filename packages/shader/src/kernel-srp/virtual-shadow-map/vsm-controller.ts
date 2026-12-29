// Runtime controller for optional WebGPU two-level Virtual Shadow Maps (VSM):
// - Zero allocation / zero passes when disabled; deterministic retirement on disable, unsupported requests & pool resize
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
  KernelError,
  MaterialId,
  MeshId,
  Result,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from '../kernel-primitives.js';
import { RENDER_STATE_FRONT_FACE_CW } from '../kernel-primitives.js';
import {
  OBJ_FLAG_CAST_SHADOW,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_STATIC,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
} from '../scene-delta.js';
import type { ChangedShadowBoundsTracker } from '../shadow-cache.js';
import { resolveStandardShadowBiases } from '../standard-renderer-helpers.js';
import type {
  CachedCustomShaderRecord,
  CachedMaterialRecord,
  CachedMeshRecord,
} from '../standard-renderer-resources.js';
import type {
  KernelResourceKey,
  KernelStandardCameraInput,
  KernelStandardLightInput,
} from '../types.js';
import {
  decodeVirtualShadowMapAttribution,
  type VirtualShadowMapAttributionSnapshot,
} from './vsm-attribution.js';
import { VsmDynamicBudgetFeedbackController } from './vsm-budget-feedback.js';
import {
  packVsmRasterDraws,
  VSM_INITIAL_REGULAR_CAPACITY,
  VsmCasterUpload,
} from './vsm-caster-upload.js';
import {
  buildVsmCustomBindGroupLayouts,
  buildVsmCustomMaskedAdapterWgsl,
  canUseStandardVsmRasterForCustomShadow,
  resolveVsmMeshRasterLayout,
  resolveVsmShadowCullStateBits,
} from './vsm-custom-raster.js';
import {
  computeConservativeLightPageRect,
  computeNearLayerVsmProjection,
  copyVsmRetainedProjectionState,
  createVsmRetainedProjectionState,
  type ResolvedVsmLevelSelectionPlan,
  resetVsmRetainedProjectionState,
  resolveEffectiveVsmActiveLevelMasks,
  resolveVirtualShadowMapLevelSelection,
  VSM_DEFAULT_NORMALIZED_LIGHT_DIR,
  type VsmActiveLevelLayerMasks,
  type VsmPageRect,
  type VsmProjectionResult,
} from './vsm-math.js';
import { resolveOpaqueRasterLayout } from './vsm-opaque-layout.js';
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
import { VsmPlanPublication } from './vsm-plan-lifetime.js';
import {
  buildVsmCopyProjectedShadowWgsl,
  buildVsmDebugViewportWgsl,
  buildVsmDirectionalProjectionWgsl,
  buildVsmRasterMaskedWgsl,
  buildVsmRasterOpaqueWgsl,
  VSM_COPY_PROJECTED_SHADOW_BGL,
  VSM_DEBUG_VIEWPORT_BGL,
  VSM_DIRECTIONAL_PROJECTION_BGL,
  VSM_RASTER_CLUSTER_GROUP1_BGL,
  VSM_RASTER_DRAW_UNIFORM_BYTES,
  VSM_RASTER_DRAW_UNIFORM_STRIDE,
  VSM_RASTER_MASKED_GROUP1_BGL,
  VSM_RASTER_OPAQUE_GROUP1_BGL,
  VSM_RASTER_REFERENCES_GROUP1_BGL,
  VSM_RASTER_SHARED_GROUP0_BGL,
  VSM_RASTER_SKINNED_MASKED_GROUP1_BGL,
  VSM_RASTER_SKINNED_OPAQUE_GROUP1_BGL,
} from './vsm-raster-projection-wgsl.js';
import {
  ALL_WORK_SLICES,
  CLUSTER_SLICE,
  type DynamicWorkBuffers,
  type PoolBuffers,
  poolBufferIds,
  RASTER_SLICE,
  REGULAR_SLICE,
  VsmRetirementOwner,
  workBufferGroup,
} from './vsm-retirement-owner.js';
import { normalizeVsmSmrtOptions } from './vsm-smrt-wgsl.js';
import {
  buildVsmInitDirtySlotsSeparateWgsl,
  buildVsmMergeStaticSlotsWgsl,
  VSM_INIT_DIRTY_SLOTS_SEPARATE_BGL,
  VSM_MERGE_STATIC_SLOTS_BGL,
} from './vsm-static-cache.js';
import {
  computeVsmPageTableBytes,
  computeVsmTableEntries,
  decodeVirtualShadowMapCounters,
  decodeVirtualShadowMapOwnership,
  type NormalizedVirtualShadowMapOptions,
  normalizeVirtualShadowMapOptions,
  type VirtualShadowMapCacheMode,
  type VirtualShadowMapClipmapLevelCount,
  type VirtualShadowMapCostAccounting,
  type VirtualShadowMapDebugMode,
  type VirtualShadowMapDirtyTarget,
  type VirtualShadowMapFallbackReason,
  type VirtualShadowMapFrameDiagnostics,
  type VirtualShadowMapGpuTelemetry,
  type VirtualShadowMapInspectionBuffers,
  type VirtualShadowMapInvalidationKind,
  type VirtualShadowMapOptions,
  type VirtualShadowMapOwnershipSnapshot,
  VSM_COUNTERS_BYTES,
  VSM_COUNTERS_WORDS,
  VSM_DEFAULT_CLIPMAP_LEVELS,
  VSM_DEFAULT_MAX_WINDOW_INDEX_POOL_BYTES,
  VSM_FRAME_FLAG_ATTRIBUTION_STATS,
  VSM_FRAME_FLAG_DIRTY_MIDDLE,
  VSM_FRAME_FLAG_DIRTY_NEAR,
  VSM_FRAME_FLAG_DIRTY_OUTER,
  VSM_FRAME_FLAG_DISABLE_BOUNDS_CONVERGENCE,
  VSM_FRAME_FLAG_RESET_MIDDLE_ONLY,
  VSM_FRAME_FLAG_SEPARATE_STATIC_CACHE,
  VSM_HARD_MAX_PHYSICAL_PAGES,
  VSM_INVALIDATION_BOUNDS_OVERFLOW,
  VSM_INVALIDATION_COLD_START,
  VSM_INVALIDATION_CONFIG_CHANGED,
  VSM_INVALIDATION_DEPTH_RANGE,
  VSM_INVALIDATION_LIGHT_DIRECTION,
  VSM_INVALIDATION_MANUAL,
  VSM_INVALIDATION_NONE,
  VSM_INVALIDATION_STOP_REBUILD,
  VSM_MAX_INVALID_BOXES,
  VSM_MAX_INVALID_RECTS,
  VSM_PAGE_BYTES,
  VSM_PAGE_TABLE_DIM,
  VSM_WINDOW_LEVEL_TRAILER_COUNT,
} from './vsm-types.js';
import {
  recordVsmPreparation,
  resumeVsmPreparation,
  suspendVsmPreparation,
  type VsmWriteFailure,
} from './vsm-upload-status.js';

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
  readonly skinned?: boolean | undefined;
  readonly customAdapter?: boolean | undefined;
  readonly customAlphaHash?: boolean | undefined;
  readonly vertexLayoutId: number;
  readonly cluster?: boolean | 'references';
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
  readonly skinned: boolean;
  readonly isStatic: boolean;
  readonly customMaterialId?: MaterialId | undefined;
  readonly baseColorTexId: TextureId;
  readonly samplerId: SamplerId;
  readonly sceneRow: number;
  readonly alphaCutoff: number;
  readonly albedoAlpha: number;
  readonly flipY: boolean;
  readonly uvTransform: readonly [number, number, number, number, number, number];
}

export interface VsmPreparedClusterBatchWindow {
  readonly references: boolean;
  readonly isStaticBatch: boolean;
  readonly batch: ClusterLodBatchDispatchPlan;
  readonly cullUniformBytes: Uint8Array;
  readonly baseDrawOffsetU32: number;
  readonly instanceDraws: readonly {
    readonly meshId: MeshId;
    readonly positionStrideWords: number;
    readonly positionOffsetWords: number;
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
  readonly initDirtySlotsSeparate: ShaderProgramId;
  readonly mergeStaticSlots: ShaderProgramId;
  readonly cullRegularCasters: ShaderProgramId;
  readonly initClusterWindows: ShaderProgramId;
  readonly countClustersWindow: ShaderProgramId;
  readonly reserveClustersWindow: ShaderProgramId;
  readonly cullClustersWindow: ShaderProgramId;
  readonly finishClustersWindow: ShaderProgramId;
  readonly copyProjectedShadow: ShaderProgramId;
  readonly directionalProjection: ShaderProgramId;
  readonly debugViewport: ShaderProgramId;
  readonly resolveRasterShader: (spec: VsmRasterMeshLayoutSpec) => ShaderProgramId;
}

export interface PreparedVirtualShadowMapPlan {
  readonly active: boolean;
  readonly clipmapLevels: VirtualShadowMapClipmapLevelCount;
  readonly tableEntries: number;
  readonly uncachedFullReset: boolean;
  readonly cacheMode: VirtualShadowMapCacheMode;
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
  readonly staticDepthPoolBuffer?: BufferId | undefined;
  readonly separateStaticCache?: boolean | undefined;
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
  readonly projectedShadowReadbackBuffer: BufferId;
  readonly projectedWidth: number;
  readonly projectedHeight: number;
  readonly regularDraws: readonly VsmPreparedRegularDraw[];
  readonly clusterBatches: readonly VsmPreparedClusterBatchWindow[];
  readonly clusterViews: readonly ClusterLodPreparedViewPlan[];
  readonly diagnostics: VirtualShadowMapFrameDiagnostics;
}

export interface PrepareVirtualShadowMapFrameInput {
  readonly options: boolean | VirtualShadowMapOptions | undefined;
  readonly debugModeOverride?: VirtualShadowMapDebugMode | undefined;
  readonly externalShadowCastersRevision?: number | undefined;
  readonly supportsCompute: boolean;
  readonly deferredPath: boolean;
  readonly forwardDepthReceiver?: boolean;
  readonly isMsaa: boolean;
  readonly hdrFormat: GPUTextureFormat;
  readonly viewWidth: number;
  readonly viewHeight: number;
  readonly camera: KernelStandardCameraInput;
  readonly lights: readonly KernelStandardLightInput[] | undefined;
  readonly shadowLightIdx: number;
  readonly hasContactShadow: boolean;
  readonly defaultWhiteTexture: TextureId;
  readonly defaultMaterialSampler: SamplerId;
  readonly rowToObjectId: ArrayLike<number> | undefined;
  readonly resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
  readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
  readonly materialsByKey: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>;
  readonly materialsById: ReadonlyMap<MaterialId, CachedMaterialRecord>;
  readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
  readonly customShaders?: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord> | undefined;
  readonly clusterController: ClusterLodController;
  readonly clusterConfig: ResolvedClusterLodConfig;
}

function createCasterBounds() {
  return {
    min: [0, 0, 0] as [number, number, number],
    max: [0, 0, 0] as [number, number, number],
  };
}

function transformWorldAabb(
  localMin: readonly [number, number, number],
  localMax: readonly [number, number, number],
  world: ArrayLike<number>,
  off: number,
  bounds = createCasterBounds(),
) {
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

  bounds.min[0] = wcx - wex;
  bounds.min[1] = wcy - wey;
  bounds.min[2] = wcz - wez;
  bounds.max[0] = wcx + wex;
  bounds.max[1] = wcy + wey;
  bounds.max[2] = wcz + wez;
  return bounds;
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
  if (mode === 'vsm-wanted-level') return 5;
  if (mode === 'vsm-sampled-level') return 6;
  if (mode === 'vsm-cross-level-reason') return 7;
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

// Window ID occupies the high byte of each packed index. Unrepresentable
// meshes use the existing regular caster path, including non-f32 positions.
function canPullClusterPositions(mesh: CachedMeshRecord, limit: number): boolean {
  if (mesh.vertexCount > 0x1_000000) return false;
  if (mesh.hasSplitStreams !== true) {
    const stride = mesh.vertexStrideBytes ?? 48;
    return stride >= 12 && stride % 4 === 0 && mesh.vertexCount * stride <= limit;
  }
  const streams = mesh.vertexStreams;
  const first = streams?.[0];
  const pos = first?.attributes.find((attr) => attr.shaderLocation === 0);
  if (!streams || !first || !pos || pos.format !== 'float32x3') return false;
  return (
    first.arrayStride % 4 === 0 &&
    (first.offset + pos.offset) % 4 === 0 &&
    streams.every((stream) => stream.offset + stream.size <= limit)
  );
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
  _input: PrepareVirtualShadowMapFrameInput,
  _lightMask: number,
): VirtualShadowMapFallbackReason | undefined {
  // Skinned casters and Tier 1/Tier 2 custom shadow casters are now rasterized natively by VSM.
  return undefined;
}

interface VsmClusterCacheKey {
  readonly enabled: boolean;
  readonly target: number | undefined;
  readonly admitted: ReadonlyMap<number, number> | undefined;
}

interface VsmBatchRollbackSnapshot {
  readonly committedProjState: ReturnType<typeof createVsmRetainedProjectionState>;
  readonly committedFrameIndex: number;
  readonly committedSubmissionSerial: number;
  readonly committedClusterCfgKey: VsmClusterCacheKey | undefined;
  readonly committedExternalShadowRev: number | undefined;
  readonly committedWasRotatingUncached: boolean;
  readonly committedCameraHistoryKey: string | null;
  readonly committedSeparateStaticCache: boolean;
  readonly poolRef: PoolBuffers | undefined;
  readonly consumedWorldBoxes: number[];
  readonly consumedWorldBoxIsStatic: boolean[];
  consumedCameraCut: boolean;
  consumedBoundsOverflow: boolean;
  consumedManualInvalidate: boolean;
  consumedDirtyLevelMask: number;
  hadTentativeViewCommit: boolean;
  poolMutatedInBatch: boolean;
}

type ReceiverShaders = Pick<VsmShaderBundle, 'markPages' | 'directionalProjection'>;
type SharedShaders = Omit<
  VsmShaderBundle,
  keyof ReceiverShaders | 'debugViewport' | 'resolveRasterShader'
>;

class InterruptedPreparation extends Error {}

// This exported controller supports subclassing and transparent proxies.
const prepareCurrentFrame = Symbol('prepareCurrentFrame');
const disposeResources = Symbol('disposeResources');
const updateRetirementDiagnostics = Symbol('updateRetirementDiagnostics');
const releaseUnusedBuffers = Symbol('releaseUnusedBuffers');
const replaceWorkSlices = Symbol('replaceWorkSlices');
const preparingFrame = Symbol('preparingFrame');
const flushUpload = Symbol('flushUpload');
const writeFrameInput = Symbol('writeFrameInput');
const checkPreparation = Symbol('checkPreparation');
const publication = Symbol('publication');
const disposingResources = Symbol('disposingResources');

export class VirtualShadowMapController {
  private [preparingFrame] = false;
  private [disposingResources] = false;
  private readonly committedProjState = createVsmRetainedProjectionState();
  private readonly stagedProjState = createVsmRetainedProjectionState();
  private pool: PoolBuffers | undefined;
  private work: DynamicWorkBuffers | undefined;
  private projectedReadback:
    | {
        buffer: BufferId;
        bytes: number;
        width: number;
        height: number;
        usedInSubmittedFrame: boolean;
      }
    | undefined;
  private compiledShaders: SharedShaders | undefined;
  private readonly receivers = new Map<boolean, ReceiverShaders>();
  private readonly debugViewportShaders = new Map<GPUTextureFormat, ShaderProgramId>();
  private readonly rasterShaders = new Map<string, ShaderProgramId>();

  private readonly pendingWorldBoxes: number[] = [];
  private readonly pendingWorldBoxIsStatic: boolean[] = [];
  private pendingBoundsOverflow = false;
  private pendingManualInvalidate = false;
  private pendingDirtyLevelMask = 0;

  private committedFrameIndex = 0;
  private committedSubmissionSerial = 0;
  private stagedFrameIndex = 0;
  private committedClusterCfgKey: VsmClusterCacheKey | undefined;
  private stagedClusterCfgKey: VsmClusterCacheKey | undefined;
  private readonly admissionBounds: number[] = [];
  private committedExternalShadowRev: number | undefined = undefined;
  private stagedExternalShadowRev: number | undefined = undefined;
  private committedWasRotatingUncached = false;
  private stagedWasRotatingUncached = false;
  private committedCameraHistoryKey: string | null = null;
  private stagedCameraHistoryKey: string | null = null;
  private committedSeparateStaticCache = false;
  private stagedSeparateStaticCache = false;
  private pendingCameraCut = false;
  private stagedConsumedCameraCut = false;
  private stagedConsumedBoxFloats = 0;
  private stagedConsumedOverflow = false;
  private stagedConsumedManual = false;
  private stagedConsumedDirtyLevelMask = 0;
  private hasPreparedUncommittedFrame = false;
  private batchDepth = 0;
  private batchRollbackSnapshot: VsmBatchRollbackSnapshot | undefined;
  private batchRollbackProjScratch: ReturnType<typeof createVsmRetainedProjectionState> | undefined;

  private deviceEpoch = 1;
  private prepareEpoch = 0;
  private diagnosticTickets: { active: number; expired: Set<number> } | undefined;
  private peakBufferBytes = 0;
  private replacementPeakBytes = 0;
  private poolAllocations = 0;
  private poolRetirements = 0;
  private deviceRecoveryResets = 0;
  private droppedLateReadbacks = 0;
  private stagedDynamicBudgetEnabled = false;
  private stagedDynamicLodBias = 0;
  private readonly budgetFeedback = new VsmDynamicBudgetFeedbackController();
  private readonly retirementQueue = new VsmRetirementOwner();
  private lastCompletedTelemetry: VirtualShadowMapGpuTelemetry | undefined;
  private lastDiagnostics: VirtualShadowMapFrameDiagnostics | undefined;
  private readonly [publication] = new VsmPlanPublication();

  private readonly frameUboScratch = new Uint8Array(VSM_FRAME_UNIFORM_BYTES);
  private readonly invalidRectsScratch = new Uint8Array(VSM_MAX_INVALID_RECTS * 16);
  private readonly casterUpload = new VsmCasterUpload(VSM_REGULAR_CASTER_STRIDE_BYTES);
  private readonly drawUpload = new VsmCasterUpload(
    VSM_RASTER_DRAW_UNIFORM_BYTES,
    VSM_RASTER_DRAW_UNIFORM_STRIDE,
  );
  private rowSnapshotScratch = new Uint32Array(256);

  constructor(
    private readonly kernel: RenderKernelExecutionTarget,
    private readonly assets: KernelAssetApi,
  ) {}

  get diagnostics(): VirtualShadowMapFrameDiagnostics | undefined {
    return this.lastDiagnostics;
  }

  get currentPlan(): PreparedVirtualShadowMapPlan | undefined {
    return this[publication].current;
  }

  hasRetainedState(): boolean {
    return (
      this.pool !== undefined ||
      this.work !== undefined ||
      this.retirementQueue.pendingCount > 0 ||
      this.compiledShaders !== undefined ||
      this.debugViewportShaders.size > 0 ||
      this.rasterShaders.size > 0
    );
  }

  invalidate(target: VirtualShadowMapDirtyTarget = 'all'): void {
    if (target === 'near') {
      this.pendingDirtyLevelMask |= VSM_FRAME_FLAG_DIRTY_NEAR;
    } else if (target === 'middle') {
      this.pendingDirtyLevelMask |= VSM_FRAME_FLAG_DIRTY_MIDDLE;
    } else if (target === 'outer') {
      this.pendingDirtyLevelMask |= VSM_FRAME_FLAG_DIRTY_OUTER;
    } else {
      this.pendingManualInvalidate = true;
    }
  }

  invalidateLevel(target: VirtualShadowMapDirtyTarget): void {
    this.invalidate(target);
  }

  /** Marks an explicit camera cut so pre-cut async pressure feedback is discarded before polling. */
  notifyCameraCut(): void {
    this.pendingCameraCut = true;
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
    isStatic = true,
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
        this.committedProjState.coarseLightVp,
        (2 * VSM_PAGE_TABLE_DIM) / this.committedProjState.coarseSide,
      );
      if (hitPrevLayer === undefined) return;
    }
    if (this.pendingWorldBoxes.length >= VSM_MAX_INVALID_BOXES * 6) {
      this.pendingBoundsOverflow = true;
      return;
    }
    this.pendingWorldBoxes.push(minX, minY, minZ, maxX, maxY, maxZ);
    this.pendingWorldBoxIsStatic.push(isStatic);
  }

  /**
   * Captures Old + New world-space AABBs from `ChangedShadowBoundsTracker` BEFORE CSM resets them.
   * Trackers arrive in `[staticShadowChanges, dynamicShadowChanges]` pairs (`(t & 1) === 0` is static).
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
      const isStaticTracker = (t & 1) === 0;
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
          isStaticTracker,
        );
        if (this.pendingBoundsOverflow) break;
      }
    }
  }

  private readPublishedCommittedProjState() {
    return this.batchDepth > 0 && this.batchRollbackSnapshot !== undefined
      ? this.batchRollbackSnapshot.committedProjState
      : this.committedProjState;
  }

  private readPublishedSubmissionSerial(): number {
    return this.batchDepth > 0 && this.batchRollbackSnapshot !== undefined
      ? this.batchRollbackSnapshot.committedSubmissionSerial
      : this.committedSubmissionSerial;
  }

  private hasUnflushedBatchMutation(): boolean {
    const snap = this.batchRollbackSnapshot;
    return (
      this.batchDepth > 0 &&
      snap !== undefined &&
      (snap.hadTentativeViewCommit || snap.poolMutatedInBatch)
    );
  }

  private hasPendingInvalidationState(): boolean {
    return (
      this.pendingWorldBoxes.length > 0 ||
      this.pendingCameraCut ||
      this.pendingBoundsOverflow ||
      this.pendingManualInvalidate ||
      this.pendingDirtyLevelMask !== 0
    );
  }

  private ensureBatchRollbackSnapshot(): VsmBatchRollbackSnapshot | undefined {
    if (this.batchDepth === 0) return undefined;
    if (this.batchRollbackSnapshot !== undefined) return this.batchRollbackSnapshot;
    if (this.batchRollbackProjScratch === undefined) {
      this.batchRollbackProjScratch = createVsmRetainedProjectionState();
    }
    copyVsmRetainedProjectionState(this.committedProjState, this.batchRollbackProjScratch);
    this.batchRollbackSnapshot = {
      committedProjState: this.batchRollbackProjScratch,
      committedFrameIndex: this.committedFrameIndex,
      committedSubmissionSerial: this.committedSubmissionSerial,
      committedClusterCfgKey: this.committedClusterCfgKey,
      committedExternalShadowRev: this.committedExternalShadowRev,
      committedWasRotatingUncached: this.committedWasRotatingUncached,
      committedCameraHistoryKey: this.committedCameraHistoryKey,
      committedSeparateStaticCache: this.committedSeparateStaticCache,
      poolRef: this.pool,
      consumedWorldBoxes: [],
      consumedWorldBoxIsStatic: [],
      consumedCameraCut: false,
      consumedBoundsOverflow: false,
      consumedManualInvalidate: false,
      consumedDirtyLevelMask: 0,
      hadTentativeViewCommit: false,
      poolMutatedInBatch: false,
    };
    return this.batchRollbackSnapshot;
  }

  private readCommittedLightDirection(): readonly [number, number, number] | null {
    const p = this.readPublishedCommittedProjState();
    if (!p.initialized) return null;
    return [p.lightDirX, p.lightDirY, p.lightDirZ];
  }

  private readCommittedShadowLayerMask(): number | null {
    const p = this.readPublishedCommittedProjState();
    return p.initialized ? p.shadowLayerMask : null;
  }

  private readCommittedMiddleShadowLayerMask(): number | null {
    const p = this.readPublishedCommittedProjState();
    return p.initialized ? p.middleShadowLayerMask : null;
  }

  private readCommittedOuterShadowLayerMask(): number | null {
    const p = this.readPublishedCommittedProjState();
    return p.initialized ? p.outerShadowLayerMask : null;
  }

  beginFrameBatch(): void {
    this.batchDepth += 1;
    this.budgetFeedback.beginFrameBatch();
  }

  /** Publishes batch-staged VSM state and feedback tickets ONLY when the outermost frame batch succeeds. */
  endFrameBatch(): void {
    if (this.batchDepth === 0) return;
    this.batchDepth -= 1;
    this.budgetFeedback.endFrameBatch(true, this.assets, this.deviceEpoch);
    if (this.batchDepth > 0) return;
    const snap = this.batchRollbackSnapshot;
    this.batchRollbackSnapshot = undefined;
    if (snap !== undefined && (snap.hadTentativeViewCommit || snap.poolMutatedInBatch)) {
      this.prepareEpoch += 1;
    }
    if (snap?.hadTentativeViewCommit && this.lastDiagnostics?.active) {
      this.lastDiagnostics = {
        ...this.lastDiagnostics,
        dynamicBudget: this.budgetFeedback.snapshot(),
        committedSubmissionSerial: this.committedSubmissionSerial,
        committedProjectionGeneration: this.committedProjState.projectionGeneration,
        committedLightDirection: this.readCommittedLightDirection(),
        committedShadowLayerMask: this.readCommittedShadowLayerMask(),
        committedMiddleShadowLayerMask: this.readCommittedMiddleShadowLayerMask(),
        committedOuterShadowLayerMask: this.readCommittedOuterShadowLayerMask(),
        submissionState: 'committed',
      };
    }
  }

  private restoreBatchRollbackSnapshot(snap: VsmBatchRollbackSnapshot): void {
    copyVsmRetainedProjectionState(snap.committedProjState, this.committedProjState);
    this.committedFrameIndex = snap.committedFrameIndex;
    this.committedSubmissionSerial = snap.committedSubmissionSerial;
    this.committedClusterCfgKey = snap.committedClusterCfgKey;
    this.committedExternalShadowRev = snap.committedExternalShadowRev;
    this.committedWasRotatingUncached = snap.committedWasRotatingUncached;
    this.committedCameraHistoryKey = snap.committedCameraHistoryKey;
    this.committedSeparateStaticCache = snap.committedSeparateStaticCache;
    const poolChanged = this.pool !== snap.poolRef || snap.poolMutatedInBatch;
    if (poolChanged) resetVsmRetainedProjectionState(this.committedProjState);
    // Restoring the published projection cannot undo page writes from submitted views.
    if (poolChanged || snap.hadTentativeViewCommit) {
      if (this.pool !== undefined) {
        this.pool.lastCommittedSerial = 0;
      }
      this.pendingManualInvalidate = true;
    }
    if (snap.consumedWorldBoxes.length > 0 && !this.pendingBoundsOverflow) {
      const totalFloats = snap.consumedWorldBoxes.length + this.pendingWorldBoxes.length;
      if (totalFloats > VSM_MAX_INVALID_BOXES * 6) {
        this.pendingBoundsOverflow = true;
        this.pendingWorldBoxes.length = 0;
        this.pendingWorldBoxIsStatic.length = 0;
      } else {
        this.pendingWorldBoxes.unshift(...snap.consumedWorldBoxes);
        this.pendingWorldBoxIsStatic.unshift(...snap.consumedWorldBoxIsStatic);
      }
    }
    if (snap.consumedCameraCut) this.pendingCameraCut = true;
    if (snap.consumedBoundsOverflow) this.pendingBoundsOverflow = true;
    if (snap.consumedManualInvalidate) this.pendingManualInvalidate = true;
    if (snap.consumedDirtyLevelMask !== 0) {
      this.pendingDirtyLevelMask |= snap.consumedDirtyLevelMask;
    }
  }

  /** Rolls back all uncommitted projections, dirty-box consumptions, and feedback tickets when a batch aborts or fails to flush. */
  abortFrameBatch(): void {
    this.batchDepth = 0;
    this.prepareEpoch += 1;
    const snap = this.batchRollbackSnapshot;
    this.batchRollbackSnapshot = undefined;
    const hadStaged = this.hasPreparedUncommittedFrame;
    const hadTentative = snap?.hadTentativeViewCommit === true || snap?.poolMutatedInBatch === true;
    if (snap !== undefined) {
      this.restoreBatchRollbackSnapshot(snap);
    }
    copyVsmRetainedProjectionState(this.committedProjState, this.stagedProjState);
    this.stagedFrameIndex = this.committedFrameIndex;
    this.stagedClusterCfgKey = this.committedClusterCfgKey;
    this.stagedExternalShadowRev = this.committedExternalShadowRev;
    this.stagedWasRotatingUncached = this.committedWasRotatingUncached;
    this.stagedCameraHistoryKey = this.committedCameraHistoryKey;
    this.stagedSeparateStaticCache = this.committedSeparateStaticCache;
    this.stagedConsumedCameraCut = false;
    this.stagedConsumedBoxFloats = 0;
    this.stagedConsumedOverflow = false;
    this.stagedConsumedManual = false;
    this.stagedConsumedDirtyLevelMask = 0;
    this.stagedDynamicBudgetEnabled = false;
    this.stagedDynamicLodBias = 0;
    this.hasPreparedUncommittedFrame = false;
    this[publication].clear();
    this.budgetFeedback.abortFrameBatch(this.assets, this.deviceEpoch);
    if ((hadStaged || hadTentative) && this.lastDiagnostics?.active) {
      this.lastDiagnostics = {
        ...this.lastDiagnostics,
        dynamicBudget: this.budgetFeedback.snapshot(),
        committedSubmissionSerial: this.committedSubmissionSerial,
        committedProjectionGeneration: this.committedProjState.projectionGeneration,
        committedLightDirection: this.readCommittedLightDirection(),
        committedShadowLayerMask: this.readCommittedShadowLayerMask(),
        committedMiddleShadowLayerMask: this.readCommittedMiddleShadowLayerMask(),
        committedOuterShadowLayerMask: this.readCommittedOuterShadowLayerMask(),
        submissionState: 'discarded',
      };
    }
  }

  private consumeStagedInvalidations(rollback: VsmBatchRollbackSnapshot | undefined): void {
    if (this.stagedConsumedCameraCut) {
      if (rollback !== undefined) rollback.consumedCameraCut = true;
      this.pendingCameraCut = false;
    }
    if (this.stagedConsumedBoxFloats > 0) {
      const removed = this.pendingWorldBoxes.splice(0, this.stagedConsumedBoxFloats);
      const removedKinds = this.pendingWorldBoxIsStatic.splice(
        0,
        Math.floor(this.stagedConsumedBoxFloats / 6),
      );
      if (rollback !== undefined) {
        rollback.consumedWorldBoxes.push(...removed);
        rollback.consumedWorldBoxIsStatic.push(...removedKinds);
      }
    }
    if (this.stagedConsumedOverflow) {
      if (rollback !== undefined) rollback.consumedBoundsOverflow = true;
      this.pendingBoundsOverflow = false;
    }
    if (this.stagedConsumedManual) {
      if (rollback !== undefined) rollback.consumedManualInvalidate = true;
      this.pendingManualInvalidate = false;
    }
    if (this.stagedConsumedDirtyLevelMask !== 0) {
      if (rollback !== undefined) {
        rollback.consumedDirtyLevelMask |= this.stagedConsumedDirtyLevelMask;
      }
      this.pendingDirtyLevelMask &= ~this.stagedConsumedDirtyLevelMask;
    }
    if (rollback !== undefined) rollback.hadTentativeViewCommit = true;
    this.stagedConsumedCameraCut = false;
    this.stagedConsumedBoxFloats = 0;
    this.stagedConsumedOverflow = false;
    this.stagedConsumedManual = false;
    this.stagedConsumedDirtyLevelMask = 0;
  }

  private commitStagedBudgetFeedback(): void {
    if (this.pool !== undefined && this.stagedDynamicBudgetEnabled) {
      this.budgetFeedback.commitStagedOrIssue({
        enabled: true,
        assets: this.assets,
        deviceEpoch: this.deviceEpoch,
        poolBufferId: this.pool.countersBuffer,
        poolCapacity: this.pool.maxPhysicalPages,
        clipmapLevels: this.pool.clipmapLevels,
        projectionGeneration: this.committedProjState.projectionGeneration,
        committedFrameIndex: this.committedFrameIndex,
        submittedLodBias: this.stagedDynamicLodBias,
        onStaleDropped: () => {
          this.droppedLateReadbacks += 1;
        },
      });
      return;
    }
    this.budgetFeedback.abandonStaged(this.assets, this.deviceEpoch);
    this.budgetFeedback.drainOrphanTickets(this.assets, this.deviceEpoch);
  }

  /** Commits staged projection state and consumes pending invalidations ONLY after `submitFrame` succeeds (deferred until outer batch flush when inside an open batch). */
  commitPreparedFrame(): void {
    if (!this.hasPreparedUncommittedFrame) return;
    const rollback = this.batchDepth > 0 ? this.batchRollbackSnapshot : undefined;
    copyVsmRetainedProjectionState(this.stagedProjState, this.committedProjState);
    this.committedFrameIndex = this.stagedFrameIndex;
    this.committedSubmissionSerial += 1;
    this.prepareEpoch += 1;
    if (this.pool !== undefined) {
      // A batch abort rolls back publication, but a submitted view can still read this pool.
      this.pool.usedInSubmittedFrame = true;
      this.pool.lastCommittedSerial = this.committedSubmissionSerial;
    }
    if (this.work !== undefined) this.work.submittedSlices = ALL_WORK_SLICES;
    if (this.projectedReadback !== undefined) this.projectedReadback.usedInSubmittedFrame = true;
    this.committedClusterCfgKey = this.stagedClusterCfgKey;
    this.committedExternalShadowRev = this.stagedExternalShadowRev;
    this.committedWasRotatingUncached = this.stagedWasRotatingUncached;
    this.committedCameraHistoryKey = this.stagedCameraHistoryKey;
    this.committedSeparateStaticCache = this.stagedSeparateStaticCache;
    this.consumeStagedInvalidations(rollback);
    this.hasPreparedUncommittedFrame = false;
    this.commitStagedBudgetFeedback();
    if (this.lastDiagnostics?.active) {
      this.lastDiagnostics = {
        ...this.lastDiagnostics,
        dynamicBudget: this.budgetFeedback.snapshot(),
        committedSubmissionSerial: this.readPublishedSubmissionSerial(),
        committedProjectionGeneration: this.readPublishedCommittedProjState().projectionGeneration,
        committedLightDirection: this.readCommittedLightDirection(),
        committedShadowLayerMask: this.readCommittedShadowLayerMask(),
        committedMiddleShadowLayerMask: this.readCommittedMiddleShadowLayerMask(),
        committedOuterShadowLayerMask: this.readCommittedOuterShadowLayerMask(),
        submissionState: rollback !== undefined ? 'prepared' : 'committed',
      };
    }
  }

  /** Preserves prior committed projection state and all pending AABB invalidations when a frame fails before GPU submit. */
  discardPreparedFrame(): void {
    this.prepareEpoch += 1;
    copyVsmRetainedProjectionState(this.committedProjState, this.stagedProjState);
    this.stagedFrameIndex = this.committedFrameIndex;
    this.stagedClusterCfgKey = this.committedClusterCfgKey;
    this.stagedExternalShadowRev = this.committedExternalShadowRev;
    this.stagedWasRotatingUncached = this.committedWasRotatingUncached;
    this.stagedCameraHistoryKey = this.committedCameraHistoryKey;
    this.stagedSeparateStaticCache = this.committedSeparateStaticCache;
    this.stagedConsumedCameraCut = false;
    this.stagedConsumedBoxFloats = 0;
    this.stagedConsumedOverflow = false;
    this.stagedConsumedManual = false;
    this.stagedConsumedDirtyLevelMask = 0;
    this.stagedDynamicBudgetEnabled = false;
    this.stagedDynamicLodBias = 0;
    const hadStaged = this.hasPreparedUncommittedFrame;
    this.hasPreparedUncommittedFrame = false;
    this[publication].clear();
    if (hadStaged && this.lastDiagnostics?.active) {
      this.lastDiagnostics = {
        ...this.lastDiagnostics,
        committedSubmissionSerial: this.readPublishedSubmissionSerial(),
        committedProjectionGeneration: this.readPublishedCommittedProjState().projectionGeneration,
        committedLightDirection: this.readCommittedLightDirection(),
        committedShadowLayerMask: this.readCommittedShadowLayerMask(),
        committedMiddleShadowLayerMask: this.readCommittedMiddleShadowLayerMask(),
        committedOuterShadowLayerMask: this.readCommittedOuterShadowLayerMask(),
        submissionState: 'discarded',
      };
    }
    this.budgetFeedback.abandonStaged(this.assets, this.deviceEpoch);
  }

  /** Drops stale GPU handles after WebGPU device loss and resets projection to cold start. */
  recover(): void {
    this.diagnosticTickets = undefined;
    this.deviceEpoch += 1;
    this.prepareEpoch += 1;
    this.deviceRecoveryResets += 1;
    this.pool = undefined;
    this.work = undefined;
    if (!this[preparingFrame]) this.casterUpload.releaseBeyond(0);
    this.projectedReadback = undefined;
    this.compiledShaders = undefined;
    this.receivers.clear();
    this.debugViewportShaders.clear();
    this.rasterShaders.clear();
    this.pendingWorldBoxes.length = 0;
    this.pendingWorldBoxIsStatic.length = 0;
    this.pendingBoundsOverflow = false;
    this.pendingManualInvalidate = false;
    this.pendingDirtyLevelMask = 0;
    this.committedClusterCfgKey = undefined;
    this.stagedClusterCfgKey = undefined;
    this.committedExternalShadowRev = undefined;
    this.stagedExternalShadowRev = undefined;
    this.committedWasRotatingUncached = false;
    this.stagedWasRotatingUncached = false;
    this.committedSeparateStaticCache = false;
    this.stagedSeparateStaticCache = false;
    this.committedCameraHistoryKey = null;
    this.stagedCameraHistoryKey = null;
    this.pendingCameraCut = false;
    this.stagedConsumedCameraCut = false;
    this.stagedConsumedDirtyLevelMask = 0;
    this.hasPreparedUncommittedFrame = false;
    this.batchDepth = 0;
    this.batchRollbackSnapshot = undefined;
    this.stagedDynamicBudgetEnabled = false;
    this.stagedDynamicLodBias = 0;
    this.retirementQueue.dropOnDeviceRecovery();
    this.budgetFeedback.dropOnDeviceRecovery();
    this[publication].clear();
    resetVsmRetainedProjectionState(this.committedProjState);
    resetVsmRetainedProjectionState(this.stagedProjState);
  }

  dispose(): void {
    if (this[disposingResources]) return;
    this[disposingResources] = true;
    try {
      this[disposeResources]();
    } catch (error) {
      if (!(error instanceof InterruptedPreparation)) throw error;
    } finally {
      if (!this[preparingFrame]) this.casterUpload.releaseBeyond(0);
      this[disposingResources] = false;
    }
  }

  private [disposeResources](): void {
    this.diagnosticTickets = undefined;
    this.batchDepth = 0;
    this.batchRollbackSnapshot = undefined;
    this.batchRollbackProjScratch = undefined;
    this.retireAllResources(false, true);
    this.retirementQueue.flushImmediate(this.assets, (isPool) =>
      this[updateRetirementDiagnostics](isPool),
    );
    this.budgetFeedback.reclaimAndReset(this.assets, this.deviceEpoch, false, true);
    this.lastDiagnostics = undefined;
    this.lastCompletedTelemetry = undefined;
  }

  private [updateRetirementDiagnostics](countAsPoolRetirement = false): void {
    if (countAsPoolRetirement) this.poolRetirements += 1;
    if (this.lastDiagnostics !== undefined) {
      const { buffers } = this.lastDiagnostics;
      this.lastDiagnostics = {
        ...this.lastDiagnostics,
        // A later registration can fail after the old inspection handles have left.
        buffers: buffers?.pageTableBuffer === this.pool?.pageTableBuffer ? buffers : undefined,
        activeBufferBytes: this.computeActiveBufferBytes(),
        peakBufferBytes: this.peakBufferBytes,
        replacementPeakBytes: this.replacementPeakBytes,
        retiringBufferBytes: this.retirementQueue.retiringBytes,
        lifecycle: {
          ...this.lastDiagnostics.lifecycle,
          poolRetirements: this.poolRetirements,
          pendingRetirements: this.retirementQueue.pendingCount,
          retiringBufferBytes: this.retirementQueue.retiringBytes,
        },
      };
    }
  }

  private recordDroppedLateReadback(): void {
    this.droppedLateReadbacks += 1;
    if (this.lastDiagnostics !== undefined) {
      this.lastDiagnostics = {
        ...this.lastDiagnostics,
        lifecycle: {
          ...this.lastDiagnostics.lifecycle,
          droppedLateReadbacks: this.droppedLateReadbacks,
        },
      };
    }
  }

  // Desktop exposes the same copy via begin/poll only. Keep room in its
  // 64-ticket table for the other readers. Expired copies cannot be cancelled.
  private async readDiagnosticBuffer(id: BufferId, size: number): Promise<Uint8Array | undefined> {
    if (this.assets.readBuffer) return this.assets.readBuffer(id, size);
    const { beginReadBuffer, pollReadBuffer } = this.assets;
    if (!beginReadBuffer || !pollReadBuffer) return undefined;
    this.diagnosticTickets ??= { active: 0, expired: new Set<number>() };
    const pending = this.diagnosticTickets;
    for (const ticket of pending.expired) {
      if (pollReadBuffer.call(this.assets, ticket) !== undefined) pending.expired.delete(ticket);
    }
    if (pending.expired.size || pending.active >= 12) return undefined;
    const ticket = beginReadBuffer.call(this.assets, id, size);
    if (ticket === undefined) return undefined;
    pending.active++;
    const deadline = performance.now() + 10_000;
    try {
      while (this.diagnosticTickets === pending) {
        const bytes = pollReadBuffer.call(this.assets, ticket);
        if (bytes !== undefined) return bytes.byteOffset % 4 === 0 ? bytes : new Uint8Array(bytes);
        if (performance.now() >= deadline) {
          pending.expired.add(ticket);
          break;
        }
        await new Promise<void>((resolve) => setTimeout(resolve, 1));
      }
      return undefined;
    } finally {
      pending.active--;
    }
  }

  private captureCommittedReadbackContext() {
    const p = this.pool;
    if (
      p === undefined ||
      (!this.assets.readBuffer && !(this.assets.beginReadBuffer && this.assets.pollReadBuffer)) ||
      this.hasPreparedUncommittedFrame ||
      this.hasUnflushedBatchMutation() ||
      this.committedSubmissionSerial === 0 ||
      p.lastCommittedSerial !== this.committedSubmissionSerial
    ) {
      return undefined;
    }
    return {
      pool: p,
      epoch: this.deviceEpoch,
      prepareEpoch: this.prepareEpoch,
      serial: this.committedSubmissionSerial,
      frameIndex: this.committedFrameIndex,
      generation: this.committedProjState.projectionGeneration,
    };
  }

  private isCommittedReadbackValid(
    ctx: NonNullable<ReturnType<VirtualShadowMapController['captureCommittedReadbackContext']>>,
  ): boolean {
    return (
      !this.hasPreparedUncommittedFrame &&
      !this.hasUnflushedBatchMutation() &&
      this.deviceEpoch === ctx.epoch &&
      this.prepareEpoch === ctx.prepareEpoch &&
      this.committedSubmissionSerial === ctx.serial &&
      this.pool === ctx.pool &&
      ctx.pool.lastCommittedSerial === ctx.serial
    );
  }

  async readGpuOwnership(): Promise<VirtualShadowMapOwnershipSnapshot | undefined> {
    const ctx = this.captureCommittedReadbackContext();
    if (ctx === undefined) return undefined;
    const maxSlots = ctx.pool.maxPhysicalPages;
    const ptByteLen = ctx.pool.pageTableBytes;
    const tableEntries = ctx.pool.tableEntries;
    const slotBytesLen = maxSlots * 16;
    const [ptBytes, pfBytes, smBytes] = await Promise.all([
      this.readDiagnosticBuffer(ctx.pool.pageTableBuffer, ptByteLen),
      this.readDiagnosticBuffer(ctx.pool.pageFlagsBuffer, ptByteLen),
      this.readDiagnosticBuffer(ctx.pool.slotMetaBuffer, slotBytesLen),
    ]);
    if (
      ptBytes === undefined ||
      pfBytes === undefined ||
      smBytes === undefined ||
      ptBytes.byteLength < ptByteLen ||
      pfBytes.byteLength < ptByteLen ||
      smBytes.byteLength < slotBytesLen
    ) {
      return undefined;
    }
    if (!this.isCommittedReadbackValid(ctx)) {
      this.recordDroppedLateReadback();
      return undefined;
    }
    return decodeVirtualShadowMapOwnership({
      pageTableWords: new Uint32Array(ptBytes.buffer, ptBytes.byteOffset, tableEntries),
      pageFlagsWords: new Uint32Array(pfBytes.buffer, pfBytes.byteOffset, tableEntries),
      slotMetaWords: new Uint32Array(smBytes.buffer, smBytes.byteOffset, maxSlots * 4),
      maxPhysicalPages: maxSlots,
      frameIndex: ctx.frameIndex,
      committedSubmissionSerial: ctx.serial,
      projectionGeneration: ctx.generation,
      clipmapLevels: ctx.pool.clipmapLevels,
    });
  }

  async readGpuTelemetry(): Promise<VirtualShadowMapGpuTelemetry | undefined> {
    const ctx = this.captureCommittedReadbackContext();
    if (ctx === undefined) return this.lastCompletedTelemetry;
    const bytes = await this.readDiagnosticBuffer(ctx.pool.countersBuffer, VSM_COUNTERS_BYTES);
    if (bytes === undefined || bytes.byteLength < VSM_COUNTERS_BYTES) return undefined;
    if (!this.isCommittedReadbackValid(ctx)) {
      this.recordDroppedLateReadback();
      return this.lastCompletedTelemetry;
    }
    const words = new Uint32Array(bytes.buffer, bytes.byteOffset, VSM_COUNTERS_WORDS);
    const decoded = decodeVirtualShadowMapCounters(words, ctx.frameIndex, ctx.generation);
    this.lastCompletedTelemetry = decoded;
    if (this.lastDiagnostics !== undefined) {
      this.lastDiagnostics = { ...this.lastDiagnostics, lastCompletedGpuTelemetry: decoded };
    }
    return decoded;
  }

  private summarizeClusterBatchSlices(plan: PreparedVirtualShadowMapPlan): {
    readonly nearClusterInstanceCount: number;
    readonly middleClusterInstanceCount: number;
    readonly outerClusterInstanceCount: number;
    readonly clusterBatchSlices: readonly {
      readonly baseDrawOffsetU32: number;
      readonly batchSize: number;
      readonly levelIndex: 0 | 1 | 2;
      readonly coarse: boolean;
      readonly references: boolean;
    }[];
  } {
    let nearClusterInstanceCount = 0;
    let middleClusterInstanceCount = 0;
    let outerClusterInstanceCount = 0;
    const clusterBatchSlices = plan.clusterBatches.map((cb) => {
      const u32 = new Uint32Array(cb.cullUniformBytes.buffer, cb.cullUniformBytes.byteOffset, 8);
      const rawLevel = (u32[7] ?? 0) & 0xff;
      const levelIndex: 0 | 1 | 2 = rawLevel === 0 ? 0 : rawLevel === 1 ? 1 : 2;
      if (levelIndex === 0) nearClusterInstanceCount += cb.batch.batchSize;
      else if (levelIndex === 1) middleClusterInstanceCount += cb.batch.batchSize;
      else outerClusterInstanceCount += cb.batch.batchSize;
      return {
        baseDrawOffsetU32: cb.baseDrawOffsetU32,
        batchSize: cb.batch.batchSize,
        levelIndex,
        coarse: levelIndex === 2,
        references: cb.references,
      };
    });
    return {
      nearClusterInstanceCount,
      middleClusterInstanceCount,
      outerClusterInstanceCount,
      clusterBatchSlices,
    };
  }

  private async fetchOptionalWorkBufferWords(
    bufId: BufferId | undefined,
    wordCount: number,
  ): Promise<Uint32Array | undefined> {
    if (!bufId || wordCount <= 0) return undefined;
    const bytes = await this.readDiagnosticBuffer(bufId, wordCount * 4);
    if (!bytes || bytes.byteLength < wordCount * 4) return undefined;
    return new Uint32Array(bytes.buffer, bytes.byteOffset, wordCount);
  }

  private async fetchOptionalProjectedShadow(
    plan: PreparedVirtualShadowMapPlan,
  ): Promise<
    { readonly width: number; readonly height: number; readonly rgba: Uint8Array } | undefined
  > {
    if (plan.projectedShadowReadbackBuffer === 0) return undefined;
    const need = plan.projectedWidth * plan.projectedHeight * 4;
    if (need <= 0) return undefined;
    const raw = await this.readDiagnosticBuffer(plan.projectedShadowReadbackBuffer, need);
    if (raw === undefined || raw.byteLength < need) return undefined;
    return {
      width: plan.projectedWidth,
      height: plan.projectedHeight,
      rgba: new Uint8Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + need)),
    };
  }

  async readGpuAttribution(): Promise<VirtualShadowMapAttributionSnapshot | undefined> {
    const ctx = this.captureCommittedReadbackContext();
    const plan = this[publication].current;
    if (ctx === undefined || plan === undefined) return undefined;
    const p = ctx.pool;
    const winWords = (p.maxRasterWindows + VSM_WINDOW_LEVEL_TRAILER_COUNT) * 8;
    const regWords = plan.regularCasterCount * (5 + p.maxRasterWindows);
    const clWords =
      plan.totalClusterWindowPairs > 0
        ? VSM_CLUSTER_WIN_COUNTERS_HEADER_WORDS +
          plan.totalClusterWindowPairs * VSM_CLUSTER_WIN_COUNTERS_SLOT_WORDS
        : 0;
    const [cBytes, wBytes, pfBytes, regularIndirectWords, clusterWinCountersWords] =
      await Promise.all([
        this.readDiagnosticBuffer(p.countersBuffer, VSM_COUNTERS_BYTES),
        this.readDiagnosticBuffer(p.windowsBuffer, winWords * 4),
        this.readDiagnosticBuffer(p.pageFlagsBuffer, p.pageTableBytes),
        this.fetchOptionalWorkBufferWords(this.work?.regularIndirectArgsBuffer, regWords),
        this.fetchOptionalWorkBufferWords(this.work?.clusterWindowCountersBuffer, clWords),
      ]);
    const validCore =
      cBytes !== undefined &&
      cBytes.byteLength >= VSM_COUNTERS_BYTES &&
      wBytes !== undefined &&
      wBytes.byteLength >= winWords * 4 &&
      pfBytes !== undefined &&
      pfBytes.byteLength >= p.pageTableBytes;
    if (!validCore) return undefined;
    if (!this.isCommittedReadbackValid(ctx)) {
      this.recordDroppedLateReadback();
      return undefined;
    }
    const usedPoolWords = Math.min(
      this.work?.clusterPoolWordsU32 ?? 0,
      clusterWinCountersWords?.[4] ?? 0,
      2_097_152,
    );
    const clusterWindowIndicesWords =
      usedPoolWords > 0 && !plan.clusterBatches.some((batch) => batch.references)
        ? await this.fetchOptionalWorkBufferWords(
            this.work?.clusterWindowIndicesBuffer,
            usedPoolWords,
          )
        : undefined;
    if (!this.isCommittedReadbackValid(ctx)) {
      this.recordDroppedLateReadback();
      return undefined;
    }
    const projectedShadow = await this.fetchOptionalProjectedShadow(plan);
    if (!this.isCommittedReadbackValid(ctx)) {
      this.recordDroppedLateReadback();
      return undefined;
    }
    const slices = this.summarizeClusterBatchSlices(plan);
    return decodeVirtualShadowMapAttribution({
      frameIndex: ctx.frameIndex,
      projectionGeneration: ctx.generation,
      clipmapLevels: p.clipmapLevels,
      cacheMode: plan.cacheMode,
      boundsConvergenceEnabled: plan.diagnostics.boundsConvergenceEnabled,
      poolCapacityPages: p.maxPhysicalPages,
      maxRasterWindows: p.maxRasterWindows,
      regularCasterCount: plan.regularCasterCount,
      nearClusterInstanceCount: slices.nearClusterInstanceCount,
      middleClusterInstanceCount: slices.middleClusterInstanceCount,
      outerClusterInstanceCount: slices.outerClusterInstanceCount,
      clusterBatchSlices: slices.clusterBatchSlices,
      countersWords: new Uint32Array(cBytes.buffer, cBytes.byteOffset, VSM_COUNTERS_WORDS),
      windowsWords: new Uint32Array(wBytes.buffer, wBytes.byteOffset, winWords),
      pageFlagsWords: new Uint32Array(pfBytes.buffer, pfBytes.byteOffset, p.tableEntries),
      regularIndirectWords,
      clusterWinCountersWords,
      clusterWindowIndicesWords,
      clusterWinCountersHeaderWords: VSM_CLUSTER_WIN_COUNTERS_HEADER_WORDS,
      ...(projectedShadow !== undefined ? { projectedShadow } : {}),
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

  private retireBufferList(
    buffers: readonly BufferId[],
    bytes: number,
    usedInSubmittedFrame: boolean,
    countAsPoolRetirement: boolean,
    publish: () => void,
    forceImmediate = false,
    rollback?: () => void,
    unusedAfterTransfer?: readonly BufferId[],
  ): void {
    const epoch = this.prepareEpoch;
    const device = this.deviceEpoch;
    let transferred = false;
    try {
      this.retirementQueue.transfer(
        {
          kernel: this.kernel,
          assets: this.assets,
          deviceEpoch: this.deviceEpoch,
          buffers,
          bytes,
          usedInSubmittedFrame: !forceImmediate && usedInSubmittedFrame,
          countAsPoolRetirement,
          onRetired: (isPool) => this[updateRetirementDiagnostics](isPool),
        },
        () => this.prepareEpoch === epoch,
        () => {
          transferred = true;
          this[publication].clear();
          this.hasPreparedUncommittedFrame = false;
          publish();
        },
      );
    } catch (error) {
      if (this.prepareEpoch === epoch) this.discardPreparedFrame();
      throw error;
    } finally {
      if (device === this.deviceEpoch) {
        if (!transferred) rollback?.();
        else if (unusedAfterTransfer) this[releaseUnusedBuffers](unusedAfterTransfer);
        if (device === this.deviceEpoch) this[updateRetirementDiagnostics]();
      }
    }
    if (device !== this.deviceEpoch || (!forceImmediate && this.prepareEpoch !== epoch))
      throw new InterruptedPreparation();
  }

  private recordBatchPendingBeforeRetire(): void {
    const snap = this.batchDepth > 0 ? this.batchRollbackSnapshot : undefined;
    if (snap === undefined) return;
    snap.poolMutatedInBatch = true;
    if (this.pendingWorldBoxes.length > 0) {
      snap.consumedWorldBoxes.push(...this.pendingWorldBoxes);
    }
    if (this.pendingBoundsOverflow) snap.consumedBoundsOverflow = true;
    if (this.pendingManualInvalidate) snap.consumedManualInvalidate = true;
    if (this.pendingDirtyLevelMask !== 0) {
      snap.consumedDirtyLevelMask |= this.pendingDirtyLevelMask;
    }
  }

  private retireAllResources(countAsPoolRetirement: boolean, forceImmediate = false): void {
    this.prepareEpoch += 1;
    this.hasPreparedUncommittedFrame = false;
    this[publication].clear();
    this.budgetFeedback.reclaimAndReset(this.assets, this.deviceEpoch, true, false);
    if (this.pool !== undefined) {
      const oldPool = this.pool;
      this.retireBufferList(
        poolBufferIds(oldPool),
        oldPool.coreBytes,
        oldPool.usedInSubmittedFrame,
        countAsPoolRetirement,
        () => {
          this.pool = undefined;
        },
        forceImmediate,
      );
    }
    // A later group may fail to register after the pool has already left.
    resetVsmRetainedProjectionState(this.committedProjState);
    resetVsmRetainedProjectionState(this.stagedProjState);
    if (this.work !== undefined) this[replaceWorkSlices](this.work, 0, undefined, forceImmediate);
    if (this.projectedReadback !== undefined) {
      const oldProj = this.projectedReadback;
      this.retireBufferList(
        [oldProj.buffer],
        oldProj.bytes,
        oldProj.usedInSubmittedFrame,
        false,
        () => {
          this.projectedReadback = undefined;
        },
        forceImmediate,
      );
    }
    this.recordBatchPendingBeforeRetire();
    if (this.compiledShaders !== undefined) {
      const sh = this.compiledShaders;
      for (const id of [
        sh.resetPages,
        sh.applyInvalidations,
        sh.shiftSlots,
        sh.classifyResident,
        sh.pairMissing,
        sh.finalizeWindows,
        sh.clearDirtySlots,
        sh.initDirtySlotsSeparate,
        sh.mergeStaticSlots,
        sh.cullRegularCasters,
        sh.initClusterWindows,
        sh.countClustersWindow,
        sh.reserveClustersWindow,
        sh.cullClustersWindow,
        sh.finishClustersWindow,
        sh.copyProjectedShadow,
      ]) {
        if (id !== 0) this.assets.destroyShaderProgram(id);
      }
      this.compiledShaders = undefined;
    }
    for (const shaders of this.receivers.values()) {
      this.assets.destroyShaderProgram(shaders.markPages);
      this.assets.destroyShaderProgram(shaders.directionalProjection);
    }
    this.receivers.clear();
    for (const id of this.debugViewportShaders.values()) this.assets.destroyShaderProgram(id);
    this.debugViewportShaders.clear();
    for (const id of this.rasterShaders.values()) this.assets.destroyShaderProgram(id);
    this.rasterShaders.clear();
    this.pendingWorldBoxes.length = 0;
    this.pendingWorldBoxIsStatic.length = 0;
    this.pendingBoundsOverflow = false;
    this.pendingManualInvalidate = false;
    this.pendingDirtyLevelMask = 0;
    this.committedClusterCfgKey = undefined;
    this.stagedClusterCfgKey = undefined;
    this.committedExternalShadowRev = undefined;
    this.stagedExternalShadowRev = undefined;
    this.committedWasRotatingUncached = false;
    this.stagedWasRotatingUncached = false;
    this.committedSeparateStaticCache = false;
    this.stagedSeparateStaticCache = false;
    this.stagedConsumedDirtyLevelMask = 0;
  }

  private createBuf(size: number, usage: number, label: string): BufferId | undefined {
    const aligned = align16(size);
    const res = this.assets.createBuffer({ size: aligned, usage, label }, new Uint8Array(aligned));
    return res.ok ? res.value : undefined;
  }

  private [releaseUnusedBuffers](buffers: readonly (BufferId | undefined)[]): void {
    const device = this.deviceEpoch;
    for (const id of buffers) {
      if (id) this.assets.destroyBuffer(id);
      if (this.deviceEpoch !== device) return;
    }
  }

  private ensurePoolBuffers(
    clipmapLevels: VirtualShadowMapClipmapLevelCount,
    maxPhysicalPages: number,
    maxRasterWindows: number,
  ): PoolBuffers | undefined {
    const cur = this.pool;
    if (
      cur !== undefined &&
      cur.clipmapLevels === clipmapLevels &&
      cur.maxPhysicalPages === maxPhysicalPages &&
      cur.maxRasterWindows === maxRasterWindows
    ) {
      return cur;
    }
    const oldActiveBytes = this.computeActiveBufferBytes();
    const tableEntries = computeVsmTableEntries(clipmapLevels);
    const pageTableBytes = computeVsmPageTableBytes(clipmapLevels);
    const poolBytes = maxPhysicalPages * VSM_PAGE_BYTES;
    const slotMetaBytes = align16(maxPhysicalPages * 16);
    const workListsBytes = align16(computeVsmWorkListsWords(maxPhysicalPages, clipmapLevels) * 4);
    const windowsBytes = align16(
      (maxRasterWindows + VSM_WINDOW_LEVEL_TRAILER_COUNT) * VSM_WINDOW_STRIDE_BYTES,
    );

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
      pageTableBytes,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      'vsm.shadow-page-table',
    );
    const pageFlags = this.createBuf(
      pageTableBytes,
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
      this[releaseUnusedBuffers](all);
      return undefined;
    }

    const coreBytes =
      align16(VSM_FRAME_UNIFORM_BYTES) +
      align16(VSM_MAX_INVALID_RECTS * 16) +
      align16(pageTableBytes) * 2 +
      slotMetaBytes +
      align16(poolBytes) +
      align16(VSM_COUNTERS_BYTES) +
      workListsBytes +
      windowsBytes +
      16;

    const priorRetiring = this.retirementQueue.retiringBytes;
    if (oldActiveBytes > 0 || priorRetiring > 0) {
      const transientPeak = oldActiveBytes + priorRetiring + coreBytes;
      if (transientPeak > this.replacementPeakBytes) this.replacementPeakBytes = transientPeak;
      if (transientPeak > this.peakBufferBytes) this.peakBufferBytes = transientPeak;
    }
    const next: PoolBuffers = {
      clipmapLevels,
      tableEntries,
      pageTableBytes,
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
      usedInSubmittedFrame: false,
      lastCommittedSerial: 0,
    };
    if (cur === undefined) {
      this.pool = next;
      this.poolAllocations += 1;
    } else {
      this.retireBufferList(
        poolBufferIds(cur),
        cur.coreBytes,
        cur.usedInSubmittedFrame,
        true,
        () => {
          this.pool = next;
          this.poolAllocations += 1;
          this.committedClusterCfgKey = undefined;
          resetVsmRetainedProjectionState(this.committedProjState);
          resetVsmRetainedProjectionState(this.stagedProjState);
        },
        false,
        () => {
          this[releaseUnusedBuffers](all);
        },
      );
      this.budgetFeedback.onPoolOrConfigReset(this.assets, this.deviceEpoch, () => {
        this.droppedLateReadbacks += 1;
      });
    }
    this.prepareEpoch += 1;
    return this.pool;
  }

  private ensureStaticDepthPool(pool: PoolBuffers): BufferId | undefined {
    if (pool.staticDepthPoolBuffer !== undefined) return pool.staticDepthPoolBuffer;
    const buf = this.createBuf(
      pool.poolBytes,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      'vsm.shadow-static-depth-pool',
    );
    if (buf === undefined) return undefined;
    pool.staticDepthPoolBuffer = buf;
    pool.coreBytes += align16(pool.poolBytes);
    return buf;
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
    let cap = cur?.regularCap ?? VSM_INITIAL_REGULAR_CAPACITY;
    while (cap < needReg) cap *= 2;
    const winCap = Math.max(cur?.regularMaxWindows ?? 0, maxRasterWindows);
    const castersBytes = align16(cap * VSM_REGULAR_CASTER_STRIDE_BYTES);
    const indirectBytes = align16(cap * (5 + winCap) * 4);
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
      this[releaseUnusedBuffers]([castersBuf, indirectBuf]);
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
    needClusterDraws: number,
    needIdxCap: number,
  ):
    | {
        readonly reused: boolean;
        readonly pairCap: number;
        readonly drawCap: number;
        readonly poolWordsU32: number;
        readonly countersBuf: BufferId;
        readonly indicesBuf: BufferId;
        readonly indirectBuf: BufferId;
        readonly bytes: number;
      }
    | undefined {
    let pairCap = cur?.clusterPairCap ?? 16;
    while (pairCap < needClusterPairs) pairCap *= 2;
    // Both packed indices and references carry the window ID. Only counters
    // scale with window pairs. Each caster retains one 20-byte indirect slot.
    let drawCap = cur?.clusterDrawCap ?? 1;
    while (drawCap < needClusterDraws) drawCap *= 2;
    const targetPoolWords = this.computeBoundedClusterPoolWords(pairCap, needIdxCap);
    const reused =
      cur !== undefined &&
      cur.clusterPairCap >= needClusterPairs &&
      cur.clusterDrawCap >= needClusterDraws &&
      cur.clusterPoolWordsU32 >= targetPoolWords;
    if (reused && cur !== undefined) {
      return {
        reused: true,
        pairCap: cur.clusterPairCap,
        drawCap: cur.clusterDrawCap,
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
    const indirectBytes = align16(drawCap * 20);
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
      this[releaseUnusedBuffers]([countersBuf, indicesBuf, indirectBuf]);
      return undefined;
    }
    return {
      reused: false,
      pairCap,
      drawCap,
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
    const unused: BufferId[] = [];
    if (reg && !reg.reused) unused.push(reg.castersBuf, reg.indirectBuf);
    if (cl && !cl.reused) unused.push(cl.countersBuf, cl.indicesBuf, cl.indirectBuf);
    if (dr && !dr.reused) unused.push(dr.drawsBuf);
    this[releaseUnusedBuffers](unused);
  }

  private [replaceWorkSlices](
    cur: DynamicWorkBuffers,
    reused: number,
    next: DynamicWorkBuffers | undefined,
    forceImmediate: boolean,
    rollback?: () => void,
  ): void {
    const removed = ALL_WORK_SLICES & ~reused;
    const waiting = forceImmediate ? 0 : removed & cur.submittedSlices;
    const group = workBufferGroup(cur, waiting || removed);
    // Register the submitted subset first. A failed registration must leave
    // all old slices intact. Newly allocated siblings can then be released.
    const unused =
      waiting && waiting !== removed ? workBufferGroup(cur, removed & ~waiting).buffers : undefined;
    this.retireBufferList(
      group.buffers,
      group.bytes,
      waiting !== 0,
      false,
      () => {
        this.work = next;
      },
      forceImmediate,
      rollback,
      unused,
    );
  }

  private ensureProjectedReadbackBuffer(
    enabled: boolean,
    viewWidth: number,
    viewHeight: number,
  ): BufferId {
    const w = Math.max(1, Math.trunc(viewWidth));
    const h = Math.max(1, Math.trunc(viewHeight));
    const cur = this.projectedReadback;
    if (!enabled) {
      if (cur !== undefined) {
        this.retireBufferList([cur.buffer], cur.bytes, cur.usedInSubmittedFrame, false, () => {
          this.projectedReadback = undefined;
        });
      }
      return 0 as BufferId;
    }
    const neededBytes = align16(w * h * 4);
    if (cur !== undefined && cur.bytes >= neededBytes && cur.width === w && cur.height === h) {
      return cur.buffer;
    }
    const oldActive = this.computeActiveBufferBytes();
    const buf = this.createBuf(
      neededBytes,
      GPU_USAGE_STORAGE_COPY_DST_SRC,
      'vsm.projected-shadow-readback',
    );
    if (buf === undefined) return 0 as BufferId;
    const priorRetiring = this.retirementQueue.retiringBytes;
    if (oldActive > 0 || priorRetiring > 0) {
      const peak = oldActive + priorRetiring + neededBytes;
      this.replacementPeakBytes = Math.max(this.replacementPeakBytes, peak);
      this.peakBufferBytes = Math.max(this.peakBufferBytes, peak);
    } else {
      this.peakBufferBytes = Math.max(this.peakBufferBytes, neededBytes);
    }
    const next = {
      buffer: buf,
      bytes: neededBytes,
      width: w,
      height: h,
      usedInSubmittedFrame: false,
    };
    if (cur === undefined) {
      this.projectedReadback = next;
    } else {
      this.retireBufferList(
        [cur.buffer],
        cur.bytes,
        cur.usedInSubmittedFrame,
        false,
        () => {
          this.projectedReadback = next;
        },
        false,
        () => {
          this.assets.destroyBuffer(buf);
        },
      );
    }
    return buf;
  }

  private ensureDynamicWorkBuffers(
    regularCount: number,
    maxRasterWindows: number,
    clusterInstanceCount: number,
    windowIndexCapacityU32: number,
  ): DynamicWorkBuffers | undefined {
    const cur = this.work;
    const device = this.deviceEpoch;
    const oldActive = this.computeActiveBufferBytes();
    const reg = this.ensureRegularWorkSlice(cur, Math.max(1, regularCount), maxRasterWindows);
    const cl = reg
      ? this.ensureClusterWorkSlice(
          cur,
          Math.max(1, clusterInstanceCount * maxRasterWindows),
          clusterInstanceCount,
          Math.max(12, windowIndexCapacityU32),
        )
      : undefined;
    const dr = cl
      ? this.ensureRasterDrawUniformSlice(cur, Math.max(1, regularCount + clusterInstanceCount))
      : undefined;
    if (!reg || !cl || !dr) {
      if (this.deviceEpoch === device) this.rollbackFailedWorkSlices(reg, cl, dr);
      return undefined;
    }

    const newlyAllocatedBytes =
      (reg.reused ? 0 : reg.bytes) + (cl.reused ? 0 : cl.bytes) + (dr.reused ? 0 : dr.bytes);
    const priorRetiring = this.retirementQueue.retiringBytes;
    if ((oldActive > 0 || priorRetiring > 0) && newlyAllocatedBytes > 0) {
      const peak = oldActive + priorRetiring + newlyAllocatedBytes;
      this.replacementPeakBytes = Math.max(this.replacementPeakBytes, peak);
      this.peakBufferBytes = Math.max(this.peakBufferBytes, peak);
    }
    // Replacing one slice cannot release the last reader of its siblings.
    const reused =
      (reg.reused ? REGULAR_SLICE : 0) |
      (cl.reused ? CLUSTER_SLICE : 0) |
      (dr.reused ? RASTER_SLICE : 0);
    const next: DynamicWorkBuffers = {
      submittedSlices: (cur?.submittedSlices ?? 0) & reused,
      regularCap: reg.cap,
      regularMaxWindows: reg.maxWindows,
      regularCastersBuffer: reg.castersBuf,
      regularIndirectArgsBuffer: reg.indirectBuf,
      regularBytes: reg.bytes,
      clusterPairCap: cl.pairCap,
      clusterDrawCap: cl.drawCap,
      clusterPoolWordsU32: cl.poolWordsU32,
      clusterWindowCountersBuffer: cl.countersBuf,
      clusterWindowIndicesBuffer: cl.indicesBuf,
      clusterIndirectArgsBuffer: cl.indirectBuf,
      clusterBytes: cl.bytes,
      rasterDrawCap: dr.drawCap,
      rasterDrawsBuffer: dr.drawsBuf,
      rasterDrawBytes: dr.bytes,
    };
    if (cur !== undefined && reused !== ALL_WORK_SLICES) {
      this[replaceWorkSlices](cur, reused, next, false, () =>
        this.rollbackFailedWorkSlices(reg, cl, dr),
      );
    } else {
      this.work = next;
    }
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

  private compileCoreShaders(): SharedShaders | undefined {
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
        'initDirtySlotsSeparate',
        buildVsmInitDirtySlotsSeparateWgsl(),
        'cs_vsm_init_dirty_slots_separate',
        VSM_INIT_DIRTY_SLOTS_SEPARATE_BGL,
        'vsm.init-dirty-slots-separate',
      ],
      [
        'mergeStaticSlots',
        buildVsmMergeStaticSlotsWgsl(),
        'cs_vsm_merge_static_slots',
        VSM_MERGE_STATIC_SLOTS_BGL,
        'vsm.merge-static-slots',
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
      [
        'copyProjectedShadow',
        buildVsmCopyProjectedShadowWgsl(),
        'cs_vsm_copy_projected',
        VSM_COPY_PROJECTED_SHADOW_BGL,
        'vsm.copy-projected-shadow',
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

    return compiled as SharedShaders;
  }

  private ensureReceiverShaders(forward: boolean): ReceiverShaders | undefined {
    const existing = this.receivers.get(forward);
    if (existing) return existing;
    const layout = (entries: readonly KernelBindGroupLayoutEntry[]) =>
      forward ? entries.filter(({ binding }) => binding < 3 || binding > 6) : entries;
    const markPages = this.regCompute(
      buildVsmMarkPagesWgsl(forward),
      'cs_vsm_mark_pages',
      layout(VSM_MARK_PAGES_BGL),
      forward ? 'vsm.forward-mark-pages' : 'vsm.mark-pages',
    );
    if (markPages === undefined) return undefined;
    const projection = this.assets.registerShaderProgram({
      code: buildVsmDirectionalProjectionWgsl(forward),
      vertexEntryPoint: 'vs_main',
      fragmentEntryPoint: 'fs_vsm_directional_projection',
      layoutFamilyId: 0,
      bindGroupLayouts: [layout(VSM_DIRECTIONAL_PROJECTION_BGL)],
      colorFormats: ['rgba8unorm'],
      label: forward ? 'vsm.forward-directional-projection' : 'vsm.directional-projection',
    });
    if (!projection.ok) {
      this.assets.destroyShaderProgram(markPages);
      return undefined;
    }
    const shaders = { markPages, directionalProjection: projection.value };
    this.receivers.set(forward, shaders);
    return shaders;
  }

  private ensureShaders(
    hdrFormat: GPUTextureFormat,
    forward: boolean,
  ): VsmShaderBundle | undefined {
    if (this.compiledShaders === undefined) {
      this.compiledShaders = this.compileCoreShaders();
      if (this.compiledShaders === undefined) return undefined;
    }
    const receiver = this.ensureReceiverShaders(forward);
    if (!receiver) return undefined;
    const debugViewport = forward
      ? (0 as ShaderProgramId)
      : this.getOrCompileDebugViewportShader(hdrFormat);
    if (debugViewport === undefined) return undefined;
    return {
      ...this.compiledShaders,
      ...receiver,
      debugViewport,
      resolveRasterShader: (spec) => this.getOrCompileRasterShader(spec),
    };
  }

  private getOrCompileRasterShader(spec: VsmRasterMeshLayoutSpec): ShaderProgramId {
    const cached = this.rasterShaders.get(spec.key);
    if (cached !== undefined) return cached;

    const program = this.registerRasterShader(spec);
    if (program !== 0) this.rasterShaders.set(spec.key, program);
    return program;
  }

  private registerRasterShader(spec: VsmRasterMeshLayoutSpec): ShaderProgramId {
    const isSkinned = spec.skinned === true && !spec.cluster;
    const isCustom = spec.customAdapter === true && !spec.cluster;
    const res = this.assets.registerShaderProgram({
      code: isCustom
        ? buildVsmCustomMaskedAdapterWgsl({
            skinned: isSkinned,
            alphaHash: spec.customAlphaHash,
          })
        : spec.masked
          ? buildVsmRasterMaskedWgsl(isSkinned)
          : buildVsmRasterOpaqueWgsl(spec.cluster, isSkinned),
      vertexEntryPoint: isCustom
        ? 'vs_vsm_raster_custom'
        : spec.masked
          ? 'vs_vsm_raster_masked'
          : 'vs_vsm_raster_opaque',
      fragmentEntryPoint: isCustom
        ? 'fs_vsm_raster_custom'
        : spec.masked
          ? 'fs_vsm_raster_masked'
          : 'fs_vsm_raster_opaque',
      layoutFamilyId: 0,
      ...(spec.cluster
        ? {}
        : spec.vertexStreamMask !== undefined
          ? { vertexStreamMask: spec.vertexStreamMask }
          : { maxVertexStreamCount: spec.maxVertexStreamCount ?? 1 }),
      bindGroupLayouts: isCustom
        ? buildVsmCustomBindGroupLayouts(isSkinned)
        : [
            VSM_RASTER_SHARED_GROUP0_BGL,
            spec.cluster
              ? spec.cluster === 'references'
                ? VSM_RASTER_REFERENCES_GROUP1_BGL
                : VSM_RASTER_CLUSTER_GROUP1_BGL
              : spec.masked
                ? isSkinned
                  ? VSM_RASTER_SKINNED_MASKED_GROUP1_BGL
                  : VSM_RASTER_MASKED_GROUP1_BGL
                : isSkinned
                  ? VSM_RASTER_SKINNED_OPAQUE_GROUP1_BGL
                  : VSM_RASTER_OPAQUE_GROUP1_BGL,
          ],
      vertexBufferLayouts: spec.layouts,
      colorTargets: [{ format: 'r8unorm', blendMode: 'none', writeMask: 0 }],
      label: `vsm.raster.${spec.key}`,
    });
    return res.ok ? res.value : (0 as ShaderProgramId);
  }

  private computeActiveBufferBytes(): number {
    const poolCore = this.pool?.coreBytes ?? 0;
    const workBytes =
      this.work === undefined
        ? 0
        : this.work.regularBytes + this.work.clusterBytes + this.work.rasterDrawBytes;
    const total = poolCore + workBytes + (this.projectedReadback?.bytes ?? 0);
    const liveWithRetiring = total + this.retirementQueue.retiringBytes;
    if (liveWithRetiring > this.peakBufferBytes) this.peakBufferBytes = liveWithRetiring;
    if (liveWithRetiring > this.replacementPeakBytes) {
      this.replacementPeakBytes = liveWithRetiring;
    }
    return total;
  }

  private buildCostAccounting(
    active: boolean,
    fineAttributionAtomicsActive: boolean,
    backgroundReadbackActive: boolean,
  ): VirtualShadowMapCostAccounting {
    if (!active) {
      return {
        state: 'disabled',
        residentCounterWords: 0,
        residentCounterBytes: 0,
        residentWindowTrailerBytes: 0,
        fineAttributionAtomicsActive: false,
        backgroundReadbackActive: false,
      };
    }
    return {
      state: fineAttributionAtomicsActive ? 'attributing' : 'enabled-unattributed',
      residentCounterWords: VSM_COUNTERS_WORDS,
      residentCounterBytes: align16(VSM_COUNTERS_BYTES),
      residentWindowTrailerBytes: VSM_WINDOW_LEVEL_TRAILER_COUNT * VSM_WINDOW_STRIDE_BYTES,
      fineAttributionAtomicsActive,
      backgroundReadbackActive,
    };
  }

  private buildInactiveDiagnostics(
    enabled: boolean,
    reason: VirtualShadowMapFallbackReason,
    cpuPrepMs: number,
    frameIndex: number,
    clipmapLevels: VirtualShadowMapClipmapLevelCount = VSM_DEFAULT_CLIPMAP_LEVELS,
  ): VirtualShadowMapFrameDiagnostics {
    const activeBytes = this.computeActiveBufferBytes();
    const retiringBytes = this.retirementQueue.retiringBytes;
    const committedDir = this.readCommittedLightDirection();
    const committedMask = this.readCommittedShadowLayerMask();
    const committedMidMask = this.readCommittedMiddleShadowLayerMask();
    const committedOuterMask = this.readCommittedOuterShadowLayerMask();
    const diag: VirtualShadowMapFrameDiagnostics = {
      enabled,
      active: false,
      fallbackReason: reason,
      clipmapLevels,
      levels: [],
      selectionThresholds: {
        nearMaxDistance: 0,
        middleMaxDistance: 0,
        effectiveLodBias: 0,
        distanceMetric: 'radial-3d',
      },
      dynamicBudget: this.budgetFeedback.snapshot(),
      cacheMode: 'uncached',
      dirtyLevelMask: 0,
      boundsConvergenceEnabled: true,
      costAccounting: this.buildCostAccounting(false, false, false),
      frameIndex,
      committedSubmissionSerial: this.readPublishedSubmissionSerial(),
      projectionGeneration: this.readPublishedCommittedProjState().projectionGeneration,
      committedProjectionGeneration: this.readPublishedCommittedProjState().projectionGeneration,
      submissionState: 'discarded',
      lightDirection: committedDir ?? VSM_DEFAULT_NORMALIZED_LIGHT_DIR,
      committedLightDirection: committedDir,
      shadowLayerMask: committedMask ?? 0xffff_ffff,
      committedShadowLayerMask: committedMask,
      middleShadowLayerMask: committedMidMask ?? committedMask ?? 0xffff_ffff,
      committedMiddleShadowLayerMask: committedMidMask,
      outerShadowLayerMask: committedOuterMask ?? committedMask ?? 0xffff_ffff,
      committedOuterShadowLayerMask: committedOuterMask,
      resetReason: null,
      fullWidth: 0,
      middleFullWidth: 0,
      outerFullWidth: 0,
      worldPerTexel: 0,
      worldPerPage: 0,
      deltaPageX: 0,
      deltaPageY: 0,
      middleDeltaPageX: 0,
      middleDeltaPageY: 0,
      outerDeltaPageX: 0,
      outerDeltaPageY: 0,
      poolPages: this.pool?.maxPhysicalPages ?? 0,
      poolBytes: this.pool?.poolBytes ?? 0,
      activeBufferBytes: activeBytes,
      retiringBufferBytes: retiringBytes,
      peakBufferBytes: this.peakBufferBytes,
      replacementPeakBytes: this.replacementPeakBytes,
      csmFallbackBytes: 0,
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
        pendingRetirements: this.retirementQueue.pendingCount,
        retiringBufferBytes: retiringBytes,
        deviceRecoveryResets: this.deviceRecoveryResets,
        droppedLateReadbacks: this.droppedLateReadbacks,
      },
      lastCompletedGpuTelemetry: this.lastCompletedTelemetry,
    };
    this.lastDiagnostics = diag;
    this[publication].clear();
    return diag;
  }

  private checkPreconditions(
    input: PrepareVirtualShadowMapFrameInput,
    clipmapLevels: VirtualShadowMapClipmapLevelCount,
  ):
    | {
        readonly ok: true;
        readonly dirLight: KernelStandardLightInput;
        readonly masks: VsmActiveLevelLayerMasks;
      }
    | { readonly ok: false; readonly reason: VirtualShadowMapFallbackReason } {
    if (!input.supportsCompute) return { ok: false, reason: 'compute-unsupported' };
    if (!input.deferredPath && !input.forwardDepthReceiver)
      return { ok: false, reason: 'non-deferred-path' };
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

    const masks = resolveEffectiveVsmActiveLevelMasks(dirLight, clipmapLevels);
    const unsupportedReason = findUnsupportedCasterReason(input, masks.unionMask);
    if (unsupportedReason !== undefined) {
      return { ok: false, reason: unsupportedReason };
    }
    return { ok: true, dirLight, masks };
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

  private prepareRegularDraw(
    sceneRow: number,
    obj: DirectRowIndirectObjectInfo,
    input: PrepareVirtualShadowMapFrameInput,
    proj: VsmProjectionResult,
    levelAcceptMask: number,
    draws: readonly VsmPreparedRegularDraw[],
    bounds: ReturnType<typeof createCasterBounds>,
  ): VsmPreparedRegularDraw | undefined {
    const mesh = input.meshesById.get(obj.meshId);
    const mat = input.materialsById.get(obj.materialId);
    const matMeta = input.materialMetaById.get(obj.materialId);
    const isTransparent = mat?.transparent === true || (obj.objFlags & OBJ_FLAG_TRANSPARENT) !== 0;
    if (!mesh || !mat || !matMeta || isTransparent) return undefined;

    const wb = transformWorldAabb(
      obj.localBoundsMin,
      obj.localBoundsMax,
      obj.world,
      obj.offset,
      bounds,
    );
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
    const skinned = obj.skinned === true;
    const customRec =
      mat.input.customShadowShaderKey !== undefined
        ? input.customShaders?.get(mat.input.customShadowShaderKey)
        : undefined;
    const useTier2Custom =
      mat.input.customShadowShaderKey !== undefined &&
      !canUseStandardVsmRasterForCustomShadow(mat.input, customRec);
    const masked = matState.masked || useTier2Custom;
    const baseLayout =
      masked || skinned
        ? resolveVsmMeshRasterLayout(mesh, masked, skinned)
        : resolveOpaqueRasterLayout(mesh, draws[draws.length - 1]?.rasterLayout);
    const rasterLayout: VsmRasterMeshLayoutSpec = useTier2Custom
      ? {
          ...baseLayout,
          key: `cust:${mat.input.alphaHash ? 'ah:' : ''}${baseLayout.key}`,
          customAdapter: true,
          customAlphaHash: mat.input.alphaHash === true,
        }
      : baseLayout;
    const renderStateBits = resolveVsmShadowCullStateBits(
      (matMeta.renderStateBits & VSM_RASTER_STATE_MASK) >>> 0,
      mat.input,
    );

    const meshId = obj.meshId;
    const isUint32Index = mesh.isUint32Index;
    const isStatic = (obj.objFlags & OBJ_FLAG_STATIC) !== 0;
    const customMaterialId = useTier2Custom ? obj.materialId : undefined;
    const casterIndex = draws.length;
    // Keep culling in JS precision. Only the GPU record rounds the accepted bounds.
    const { f32, u32 } = this.casterUpload;
    f32[0] = wb.min[0];
    f32[1] = wb.min[1];
    f32[2] = wb.min[2];
    u32[3] = levelAcceptMask >>> 0;
    f32[4] = wb.max[0];
    f32[5] = wb.max[1];
    f32[6] = wb.max[2];
    u32[7] = isStatic ? 1 : 0;
    u32[9] = sub.firstIndex >>> 0;
    u32[8] = sub.indexCount >>> 0;
    u32[10] = sub.baseVertex >>> 0;
    u32[11] = sub.vertexCount >>> 0;
    this.casterUpload.append(casterIndex);

    return {
      casterIndex,
      meshId,
      isUint32Index,
      rasterLayout,
      renderStateBits,
      masked: matState.masked,
      skinned,
      isStatic,
      ...(customMaterialId !== undefined ? { customMaterialId } : {}),
      baseColorTexId: matState.baseColorTexId,
      samplerId: matState.samplerId,
      sceneRow,
      alphaCutoff: matState.alphaCutoff,
      albedoAlpha: matState.albedoAlpha,
      flipY: matState.flipY,
      uvTransform: matState.uvTransform,
    };
  }

  private collectRegularCasters(
    input: PrepareVirtualShadowMapFrameInput,
    proj: VsmProjectionResult,
    nearMask: number,
    middleMask: number,
    outerMask: number,
    clusterLevelMasks: ReadonlyMap<number, number>,
  ): VsmPreparedRegularDraw[] {
    // The admitted count and destination buffer are only known after collection.
    this.casterUpload.begin(0, true);
    const rows = input.rowToObjectId;
    if (rows === undefined) return [];
    const hasMid = proj.clipmapLevels === 3;
    const out: VsmPreparedRegularDraw[] = [];
    const bounds = createCasterBounds();
    for (let sceneRow = 0; sceneRow < rows.length; sceneRow++) {
      const objId = rows[sceneRow];
      if (!objId) continue;
      const obj = input.resolveObject(objId);
      if (obj === undefined || (obj.objFlags & VISIBLE_SHADOW_CASTER) !== VISIBLE_SHADOW_CASTER) {
        continue;
      }
      const requestedLevels =
        ((obj.layerMask & nearMask) !== 0 ? 1 : 0) |
        ((obj.layerMask & outerMask) !== 0 ? 2 : 0) |
        (hasMid && (obj.layerMask & middleMask) !== 0 ? 4 : 0);
      // Admission is per clipmap. A saturated level still needs an ordinary draw,
      // while the same object's admitted levels already have indirect cluster draws.
      const levelAcceptMask = requestedLevels & ~(clusterLevelMasks.get(objId) ?? 0);
      if (levelAcceptMask === 0) continue;
      const draw = this.prepareRegularDraw(
        sceneRow,
        obj,
        input,
        proj,
        levelAcceptMask,
        out,
        bounds,
      );
      if (draw !== undefined) out.push(draw);
    }
    return out;
  }

  private appendInvalidRects(
    proj: VsmProjectionResult,
    boxes: readonly number[],
    rects: VsmPageRect[],
    isStaticFlags?: readonly boolean[] | undefined,
  ): void {
    for (let i = 0; i < boxes.length; i += 6) {
      const isStatic = isStaticFlags?.[i / 6] ?? true;
      const minX = boxes[i] ?? 0;
      const minY = boxes[i + 1] ?? 0;
      const minZ = boxes[i + 2] ?? 0;
      const maxX = boxes[i + 3] ?? 0;
      const maxY = boxes[i + 4] ?? 0;
      const maxZ = boxes[i + 5] ?? 0;
      const r = computeConservativeLightPageRect(minX, minY, minZ, maxX, maxY, maxZ, proj.lightVp);
      if (r !== undefined) rects.push({ ...r, isStatic });
      if (proj.clipmapLevels === 3) {
        const mid = computeConservativeLightPageRect(
          minX,
          minY,
          minZ,
          maxX,
          maxY,
          maxZ,
          proj.middleLightVp,
        );
        if (mid !== undefined) {
          rects.push({
            minPageX: mid.minPageX,
            minPageY: VSM_PAGE_TABLE_DIM + mid.minPageY,
            maxPageX: mid.maxPageX,
            maxPageY: VSM_PAGE_TABLE_DIM + mid.maxPageY,
            isStatic,
          });
        }
      }
      const scale = VSM_PAGE_TABLE_DIM / proj.coarseSide;
      const coarse = computeConservativeLightPageRect(
        minX,
        minY,
        minZ,
        maxX,
        maxY,
        maxZ,
        proj.coarseLightVp,
        2 * scale,
      );
      if (coarse)
        rects.push({
          minPageX: Math.floor(coarse.minPageX / scale),
          minPageY: proj.outerPageRow + Math.floor(coarse.minPageY / scale),
          maxPageX: Math.floor(coarse.maxPageX / scale),
          maxPageY: proj.outerPageRow + Math.floor(coarse.maxPageY / scale),
          isStatic,
        });
    }
  }

  private resolveStopRotationTransition(
    fullReasonCode: number,
    reasons: VirtualShadowMapInvalidationKind[],
  ): {
    readonly fullReasonCode: number;
    readonly stopRebuildReason: VirtualShadowMapInvalidationKind | null;
  } {
    if (!this.committedWasRotatingUncached || fullReasonCode !== VSM_INVALIDATION_NONE) {
      return { fullReasonCode, stopRebuildReason: null };
    }
    reasons.push('uncached-stop-rebuild');
    return {
      fullReasonCode: VSM_INVALIDATION_STOP_REBUILD,
      stopRebuildReason: 'uncached-stop-rebuild',
    };
  }

  private isUntrackedExternalShadowRevision(externalShadowRev: number | undefined): boolean {
    return (
      this.committedExternalShadowRev !== undefined &&
      externalShadowRev !== undefined &&
      externalShadowRev !== this.committedExternalShadowRev &&
      this.pendingWorldBoxes.length === 0
    );
  }

  private collectBaseFullInvalidation(
    projResetReason: VirtualShadowMapInvalidationKind | undefined,
    clusterCfgChanged: boolean,
    externalShadowRev: number | undefined,
    reasons: VirtualShadowMapInvalidationKind[],
  ): {
    readonly fullReasonCode: number;
    readonly primaryResetReason: VirtualShadowMapInvalidationKind | null;
  } {
    let fullReasonCode = VSM_INVALIDATION_NONE;
    let primaryResetReason: VirtualShadowMapInvalidationKind | null = null;
    if (projResetReason !== undefined) {
      reasons.push(projResetReason);
      fullReasonCode = resetReasonToCode(projResetReason);
      primaryResetReason = projResetReason;
    }
    if (clusterCfgChanged) {
      if (!reasons.includes('config-changed')) reasons.push('config-changed');
      if (fullReasonCode === VSM_INVALIDATION_NONE) {
        fullReasonCode = VSM_INVALIDATION_CONFIG_CHANGED;
        primaryResetReason = 'config-changed';
      }
    }
    if (this.pendingManualInvalidate || this.isUntrackedExternalShadowRevision(externalShadowRev)) {
      reasons.push('manual-invalidation');
      if (fullReasonCode === VSM_INVALIDATION_NONE) {
        fullReasonCode = VSM_INVALIDATION_MANUAL;
        primaryResetReason = 'manual-invalidation';
      }
    }
    if (this.pendingBoundsOverflow) {
      reasons.push('bounds-history-overflow');
      if (primaryResetReason === null) primaryResetReason = 'bounds-history-overflow';
      fullReasonCode = VSM_INVALIDATION_BOUNDS_OVERFLOW;
    }
    return { fullReasonCode, primaryResetReason };
  }

  private evaluatePendingInvalidations(
    proj: VsmProjectionResult,
    clusterCfgChanged: boolean,
    externalShadowRev: number | undefined,
  ): {
    readonly reasons: readonly VirtualShadowMapInvalidationKind[];
    readonly rects: readonly VsmPageRect[];
    readonly fullReasonCode: number;
    readonly primaryResetReason: VirtualShadowMapInvalidationKind | null;
    readonly dirtyLevelMask: number;
  } {
    const reasons: VirtualShadowMapInvalidationKind[] = [];
    const base = this.collectBaseFullInvalidation(
      proj.resetReason,
      clusterCfgChanged,
      externalShadowRev,
      reasons,
    );
    const stopTrans = this.resolveStopRotationTransition(base.fullReasonCode, reasons);
    const fullReasonCode = stopTrans.fullReasonCode;
    const primaryResetReason = base.primaryResetReason ?? stopTrans.stopRebuildReason;

    const isCached = fullReasonCode === VSM_INVALIDATION_NONE;
    const allowedDirtyMask =
      proj.clipmapLevels === 3
        ? VSM_FRAME_FLAG_DIRTY_NEAR | VSM_FRAME_FLAG_DIRTY_MIDDLE | VSM_FRAME_FLAG_DIRTY_OUTER
        : VSM_FRAME_FLAG_DIRTY_NEAR | VSM_FRAME_FLAG_DIRTY_OUTER;
    const dirtyLevelMask = isCached ? this.pendingDirtyLevelMask & allowedDirtyMask : 0;
    if (dirtyLevelMask !== 0 || (isCached && proj.middleLevelResetOnly)) {
      reasons.push('level-dirty');
    }

    const rects: VsmPageRect[] = [];
    if (isCached) {
      this.appendInvalidRects(proj, this.pendingWorldBoxes, rects, this.pendingWorldBoxIsStatic);
      this.appendInvalidRects(proj, this.admissionBounds, rects);
    }
    if (rects.length > 0) reasons.push('bounds-update');

    this.stagedWasRotatingUncached = proj.resetReason === 'light-direction-changed';
    this.stagedExternalShadowRev = externalShadowRev;
    this.stagedConsumedBoxFloats = this.pendingWorldBoxes.length;
    this.stagedConsumedOverflow = this.pendingBoundsOverflow;
    this.stagedConsumedManual = this.pendingManualInvalidate;
    this.stagedConsumedDirtyLevelMask = this.pendingDirtyLevelMask;
    return {
      reasons,
      rects,
      fullReasonCode,
      primaryResetReason,
      dirtyLevelMask,
    };
  }

  // A successful backend write may synchronously discard this view or replace
  // the device. The old buffer IDs can already belong to another generation.
  private [checkPreparation](epoch: number): void {
    if (epoch !== this.prepareEpoch) throw new InterruptedPreparation();
  }

  private canReuseCasterUploads(work: DynamicWorkBuffers): boolean {
    // Only a complete submission is a valid upload comparison source.
    return (
      work.submittedSlices === ALL_WORK_SLICES &&
      this[publication].canCompareUploads &&
      !this.hasPreparedUncommittedFrame
    );
  }

  private [writeFrameInput](
    epoch: number,
    buffer: BufferId,
    bytes: Uint8Array,
    offset = 0,
  ): Result<void, KernelError> {
    const assets = this.assets;
    const write = assets.writeBuffer;
    this[checkPreparation](epoch);
    const result = Function.prototype.call.call(write, assets, buffer, offset, bytes);
    if (result.ok) this[checkPreparation](epoch);
    return result;
  }

  private [flushUpload](
    epoch: number,
    upload: VsmCasterUpload,
    buffer: BufferId,
    count: number,
  ): VsmWriteFailure | undefined {
    const bytes = upload.dirtyRange();
    if (bytes) {
      const result = this[writeFrameInput](epoch, buffer, bytes, bytes.byteOffset);
      if (!result.ok) return result;
    } else {
      this[checkPreparation](epoch);
    }
    upload.markUploaded(count);
    return undefined;
  }

  private uploadCasterAndDrawUniformBuffers(
    epoch: number,
    work: DynamicWorkBuffers,
    maxRasterWindows: number,
    regularDraws: readonly VsmPreparedRegularDraw[],
    clusterViews: readonly ClusterLodPreparedViewPlan[],
    meshesById: ReadonlyMap<MeshId, CachedMeshRecord>,
    resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined,
    windowIndexCapacityU32: number,
    fineClusterReferences: boolean,
  ):
    | {
        readonly regularDraws: readonly VsmPreparedRegularDraw[];
        readonly clusterBatches: readonly VsmPreparedClusterBatchWindow[];
        readonly totalClusterPairs: number;
        readonly totalRasterDrawCount: number;
      }
    | VsmWriteFailure {
    const upload = this.casterUpload;
    if (!this.canReuseCasterUploads(work)) upload.requireFullWrite(regularDraws.length);
    const failure = this[flushUpload](
      epoch,
      upload,
      work.regularCastersBuffer,
      regularDraws.length,
    );
    if (failure) return failure;

    const clusterBatches: VsmPreparedClusterBatchWindow[] = [];
    let baseDrawOffsetU32 = 0;
    for (const clusterViewPlan of clusterViews) {
      const byBatch = new Map<string, ClusterLodPreparedViewPlan['draws'][number][]>();
      for (const draw of clusterViewPlan.draws) {
        if (draw.fallbackOnly === true || draw.batchKey === undefined) continue;
        const rows = byBatch.get(draw.batchKey);
        if (rows) rows.push(draw);
        else byBatch.set(draw.batchKey, [draw]);
      }
      for (const batch of clusterViewPlan.dispatches) {
        const batchDraws = byBatch.get(batch.batchKey) ?? [];
        const mesh = meshesById.get(batch.asset.meshId);
        const stream = mesh?.hasSplitStreams ? mesh.vertexStreams?.[0] : undefined;
        const attr = stream?.attributes.find((a) => a.shaderLocation === 0);
        const positionOffsetWords = ((stream?.offset ?? 0) + (attr?.offset ?? 0)) / 4;
        const instanceDraws = batchDraws.map((d) => ({
          meshId: d.meshId,
          sceneRow: d.sceneRow,
          positionStrideWords: d.vertexStrideBytes / 4,
          positionOffsetWords,
          renderStateBits: (d.renderStateBits & VSM_RASTER_STATE_MASK) >>> 0,
        }));
        const levelIndex: 0 | 1 | 2 =
          clusterViewPlan.viewKey === 'vsm-near-0'
            ? 0
            : clusterViewPlan.viewKey === 'vsm-middle-1'
              ? 1
              : 2;
        // Keep explicit index caps exact. Small assets cannot exceed the
        // default pair limit and benefit from indexed vertex reuse.
        const isStaticBatch =
          batchDraws.length > 0 &&
          batchDraws.every(
            (d) => ((resolveObject(d.objectId)?.objFlags ?? 0) & OBJ_FLAG_STATIC) !== 0,
          );
        const references =
          fineClusterReferences && batch.asset.tables.indices.length > windowIndexCapacityU32;
        clusterBatches.push({
          batch,
          references,
          isStaticBatch,
          cullUniformBytes: packVsmClusterWindowCullUniform({
            references,
            levelIndex,
            isStaticBatch,
            batchSize: batch.batchSize,
            groupCount: batch.asset.tables.groupCount,
            clusterCount: batch.asset.tables.clusterCount,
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

    const totalRasterDrawCount = packVsmRasterDraws(
      this.drawUpload,
      this.canReuseCasterUploads(work),
      maxRasterWindows,
      regularDraws,
      clusterBatches,
    );
    const drawFailure = this[flushUpload](
      epoch,
      this.drawUpload,
      work.rasterDrawsBuffer,
      totalRasterDrawCount,
    );
    if (drawFailure) return drawFailure;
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

  private prepareSingleClusterViewSpec(
    safeInput: PrepareVirtualShadowMapFrameInput,
    proj: VsmProjectionResult,
    spec: {
      readonly viewKey: string;
      readonly vp: Float32Array;
      readonly resolution: number;
      readonly layerMask: number;
    },
    storageLimit: number,
  ): ClusterLodPreparedViewPlan {
    const { vp, resolution } = spec;
    const projYScale = Math.hypot(vp[1] ?? 0, vp[5] ?? 0, vp[9] ?? 0);
    return safeInput.clusterController.prepareView(
      {
        enabled: true,
        emitDebugMeta: false,
        view: {
          viewKey: spec.viewKey,
          isShadow: true,
          orthographicCutOnly: true,
          viewProjMatrix: vp,
          cullViewProjMatrix: proj.cullLightVp,
          camWorldOrigin: proj.lightCameraPos,
          camWorldForward: proj.lightDir,
          projYScale: projYScale > 1e-8 ? projYScale : 1,
          viewportWidth: resolution,
          viewportHeight: resolution,
          near: 0.1,
          isOrthographic: true,
          targetPixelsPerEdge: safeInput.clusterConfig.shadowTargetPixelsPerEdge,
          maxShadowInstances: safeInput.clusterConfig.maxShadowInstances,
        },
        layerMask: spec.layerMask,
        maxBatchByteBudgetOverride: safeInput.clusterConfig.maxBatchByteBudgetOverride,
        tierSafetyMultiplier: safeInput.clusterConfig.tierSafetyMultiplier,
        rowToObjectId: safeInput.rowToObjectId,
        resolveObject: (objectId) => {
          const o = safeInput.resolveObject(objectId);
          if (!o || (o.objFlags & OBJ_FLAG_CAST_SHADOW) === 0) return undefined;
          const mesh = safeInput.meshesById.get(o.meshId);
          return mesh && canPullClusterPositions(mesh, storageLimit) ? o : undefined;
        },
        meshesById: safeInput.meshesById,
        materialsById: safeInput.materialsById,
        materialMetaById: safeInput.materialMetaById,
      },
      safeInput.supportsCompute,
    );
  }

  private prepareClusterLodViews(
    safeInput: PrepareVirtualShadowMapFrameInput,
    proj: VsmProjectionResult,
    nearMask: number,
    middleMask: number,
    outerMask: number,
  ): {
    readonly clusterViews: readonly ClusterLodPreparedViewPlan[];
    readonly clusterLevelMasks: ReadonlyMap<number, number>;
    readonly totalClusterInstances: number;
    readonly clusterAdmission?: VirtualShadowMapFrameDiagnostics['clusterAdmission'];
    readonly mixed?: boolean;
    readonly clusterInputCandidateCount: number;
  } {
    const clusterLevelMasks = new Map<number, number>();
    if (!safeInput.clusterConfig.enabled || !safeInput.clusterController.hasRegisteredAssets) {
      return {
        clusterViews: [],
        clusterLevelMasks,
        clusterInputCandidateCount: 0,
        totalClusterInstances: 0,
      };
    }

    const storageLimit = this.queryDeviceStorageLimitBytes();
    const viewSpecs =
      proj.clipmapLevels === 3
        ? [
            {
              viewKey: 'vsm-outer-2',
              vp: proj.coarseLightVp,
              resolution: proj.coarseSide * 128,
              layerMask: outerMask,
              levelBit: 2,
            },
            {
              viewKey: 'vsm-middle-1',
              vp: proj.middleLightVp,
              resolution: 16384,
              layerMask: middleMask,
              levelBit: 4,
            },
            {
              viewKey: 'vsm-near-0',
              vp: proj.lightVp,
              resolution: 16384,
              layerMask: nearMask,
              levelBit: 1,
            },
          ]
        : [
            {
              viewKey: 'vsm-outer-1',
              vp: proj.coarseLightVp,
              resolution: proj.coarseSide * 128,
              layerMask: outerMask,
              levelBit: 2,
            },
            {
              viewKey: 'vsm-near-0',
              vp: proj.lightVp,
              resolution: 16384,
              layerMask: nearMask,
              levelBit: 1,
            },
          ];
    const clusterViews: ClusterLodPreparedViewPlan[] = [];
    const clusterAdmission: NonNullable<
      VirtualShadowMapFrameDiagnostics['clusterAdmission']
    >[number][] = [];
    let mixed = false;
    let clusterInputCandidateCount = 0;
    let totalClusterInstances = 0;
    for (const spec of viewSpecs) {
      const plan = this.prepareSingleClusterViewSpec(safeInput, proj, spec, storageLimit);
      if (
        plan.failedObjectIds.length > 0 ||
        (!plan.active && plan.diagnostics.reason !== undefined)
      ) {
        mixed = true;
      }
      let fallbackOnly = 0;
      for (const d of plan.draws) {
        if (d.fallbackOnly) {
          fallbackOnly++;
          mixed = true;
          continue;
        }
        clusterLevelMasks.set(d.objectId, (clusterLevelMasks.get(d.objectId) ?? 0) | spec.levelBit);
      }
      clusterAdmission.push({
        view: spec.viewKey,
        admitted: plan.draws.length - fallbackOnly,
        fallbackOnly,
        rejected: plan.diagnostics.rejectedInstances,
      });
      if (!plan.active) continue;
      clusterViews.push(plan);
      for (const b of plan.dispatches) {
        totalClusterInstances += b.batchSize;
        clusterInputCandidateCount += b.asset.tables.clusterCount * b.batchSize;
      }
    }
    return {
      clusterViews,
      clusterLevelMasks,
      clusterInputCandidateCount,
      clusterAdmission,
      totalClusterInstances,
      mixed,
    };
  }

  private failPrepare(
    reason: VirtualShadowMapFallbackReason,
    t0: number,
    nextFrameIndex: number,
    retirePoolOnFallback: boolean,
    clipmapLevels: VirtualShadowMapClipmapLevelCount = VSM_DEFAULT_CLIPMAP_LEVELS,
  ): undefined {
    this.discardPreparedFrame();
    if (retirePoolOnFallback && this.hasRetainedState()) {
      this.retireAllResources(true);
    }
    this.buildInactiveDiagnostics(
      true,
      reason,
      performance.now() - t0,
      nextFrameIndex,
      clipmapLevels,
    );
    return undefined;
  }

  private writePreparedFrameUniformAndInvalidRects(args: {
    readonly epoch: number;
    readonly pool: PoolBuffers;
    readonly proj: VsmProjectionResult;
    readonly selection: ResolvedVsmLevelSelectionPlan;
    readonly dirLight: KernelStandardLightInput;
    readonly opts: NormalizedVirtualShadowMapOptions;
    readonly debugMode: VirtualShadowMapDebugMode | undefined;
    readonly inv: ReturnType<VirtualShadowMapController['evaluatePendingInvalidations']>;
    readonly fullLayerInvalidated: boolean;
    readonly effectiveProjectionGeneration: number;
    readonly effectiveDeltaPageX: number;
    readonly effectiveDeltaPageY: number;
    readonly effectiveMiddleDeltaPageX: number;
    readonly effectiveMiddleDeltaPageY: number;
    readonly effectiveOuterDeltaPageX: number;
    readonly effectiveOuterDeltaPageY: number;
    readonly maxPhysicalPages: number;
    readonly maxRasterWindows: number;
    readonly nextFrameIndex: number;
    readonly regularCasterCount: number;
    readonly viewWidth: number;
    readonly viewHeight: number;
    readonly hasContactShadow: boolean;
    readonly separateStaticCacheActive: boolean;
  }): Result<void, KernelError> {
    const { pool, proj, selection, dirLight, opts, inv, fullLayerInvalidated } = args;
    if (inv.rects.length > 0) {
      const result = this[writeFrameInput](
        args.epoch,
        pool.invalidRectsBuffer,
        packVsmInvalidRects(inv.rects, this.invalidRectsScratch).subarray(0, inv.rects.length * 16),
      );
      if (!result.ok) return result;
    }
    const fineAttributionActive = opts.attributionStatsEnabled || args.debugMode !== undefined;
    const frameModeFlags =
      inv.dirtyLevelMask |
      (!fullLayerInvalidated && proj.middleLevelResetOnly ? VSM_FRAME_FLAG_RESET_MIDDLE_ONLY : 0) |
      (opts.boundsConvergenceEnabled ? 0 : VSM_FRAME_FLAG_DISABLE_BOUNDS_CONVERGENCE) |
      (fineAttributionActive ? VSM_FRAME_FLAG_ATTRIBUTION_STATS : 0) |
      (args.separateStaticCacheActive ? VSM_FRAME_FLAG_SEPARATE_STATIC_CACHE : 0);
    const { filterProfile, marginTexels } = resolveFilterProfileAndMargin(dirLight.shadowFilter);
    const smrt = normalizeVsmSmrtOptions(opts.smrt, dirLight.shadowFilter);
    const smrtHalfAngle =
      dirLight.shadowAngularRadius !== undefined && Number.isFinite(dirLight.shadowAngularRadius)
        ? Math.max(0, Math.min(0.25, dirLight.shadowAngularRadius))
        : 0.004675;
    const biases = resolveStandardShadowBiases(dirLight, proj.lightVp);
    const coarse: VsmProjectionResult = {
      ...proj,
      middleDeltaPageX: args.effectiveMiddleDeltaPageX,
      middleDeltaPageY: args.effectiveMiddleDeltaPageY,
      coarseDeltaX: args.effectiveOuterDeltaPageX,
      coarseDeltaY: args.effectiveOuterDeltaPageY,
    };
    return this[writeFrameInput](
      args.epoch,
      pool.frameUniformBuffer,
      packVsmFrameUniform(
        {
          lightVp: proj.lightVp,
          coarse,
          worldPerTexel: proj.worldPerTexel,
          depthSpan: proj.depthSpan,
          constantBias: dirLight.shadowBiasMode === 'constant',
          lightDir: proj.lightDir,
          depthBias: biases.shadowBias,
          normalBias: biases.shadowNormalBias,
          filterMarginTexels: marginTexels,
          maxPhysicalPages: args.maxPhysicalPages,
          maxRasterWindows: args.maxRasterWindows,
          frameIndex: args.nextFrameIndex,
          projectionGeneration: args.effectiveProjectionGeneration,
          deltaPageX: args.effectiveDeltaPageX,
          deltaPageY: args.effectiveDeltaPageY,
          projectionReset: fullLayerInvalidated,
          fullInvalidationReasonCode: inv.fullReasonCode,
          invalidRectCount: inv.rects.length,
          regularCasterCount: args.regularCasterCount,
          viewWidth: args.viewWidth,
          viewHeight: args.viewHeight,
          debugModeCode: resolveDebugModeCode(args.debugMode),
          hasContactShadow: args.hasContactShadow,
          filterProfile,
          frameModeFlags,
          nearMaxDistance: selection.nearMaxDistance,
          middleMaxDistance: selection.middleMaxDistance,
          effectiveLodBias: selection.effectiveLodBias,
          selectionOrigin: selection.selectionOrigin,
          distanceMetric: selection.distanceMetric,
          clipToNearLightVp: selection.clipToNearLightVp,
          feedbackEnabled: opts.dynamicBudget.enabled,
          smrtEnabled: smrt.enabled,
          smrtSinHalfAngle: Math.sin(smrtHalfAngle),
          smrtRayLengthScale: smrt.rayLengthScale,
          smrtExtrapolateMaxSlope: smrt.extrapolateMaxSlope,
          smrtTexelDitherScale: smrt.texelDitherScale,
          smrtRayCount: smrt.rayCount,
          smrtSamplesPerRay: smrt.samplesPerRay,
        },
        this.frameUboScratch,
      ),
    );
  }

  private summarizePreparedLevelDescriptors(
    proj: VsmProjectionResult,
    nearDx: number,
    nearDy: number,
    midDx: number,
    midDy: number,
    outerDx: number,
    outerDy: number,
  ) {
    return proj.levels.map((l) => ({
      level: l.level,
      fullWidth: l.fullWidth,
      worldPerPage: l.worldPerPage,
      worldPerTexel: l.worldPerTexel,
      pageDim: l.pageDim,
      pageTableRowOffset: l.pageTableRowOffset,
      pageTableEntryOffset: l.pageTableEntryOffset,
      deltaPageX: l.level === 'near' ? nearDx : l.level === 'middle' ? midDx : outerDx,
      deltaPageY: l.level === 'near' ? nearDy : l.level === 'middle' ? midDy : outerDy,
    }));
  }

  private buildActiveFrameDiagnostics(args: {
    readonly opts: NormalizedVirtualShadowMapOptions;
    readonly debugMode: VirtualShadowMapDebugMode | undefined;
    readonly proj: VsmProjectionResult;
    readonly selection: ReturnType<typeof resolveVirtualShadowMapLevelSelection>;
    readonly cacheMode: VirtualShadowMapCacheMode;
    readonly separateStaticCacheActive: boolean;
    readonly inv: ReturnType<VirtualShadowMapController['evaluatePendingInvalidations']>;
    readonly nextFrameIndex: number;
    readonly effectiveProjectionGeneration: number;
    readonly effectiveDeltaPageX: number;
    readonly effectiveDeltaPageY: number;
    readonly effectiveMiddleDeltaPageX: number;
    readonly effectiveMiddleDeltaPageY: number;
    readonly effectiveOuterDeltaPageX: number;
    readonly effectiveOuterDeltaPageY: number;
    readonly maxPhysicalPages: number;
    readonly pool: PoolBuffers;
    readonly fullLayerInvalidated: boolean;
    readonly regularCasterCount: number;
    readonly clusterInstanceCandidateCount: number;
    readonly clusterInputCandidateCount: number;
    readonly clusterAdmission: VirtualShadowMapFrameDiagnostics['clusterAdmission'];
    readonly maxRasterWindows: number;
    readonly cpuPrepMs: number;
  }): VirtualShadowMapFrameDiagnostics {
    const { opts, debugMode, proj, selection, inv, pool } = args;
    const activeBufferBytes = this.computeActiveBufferBytes();
    const retiringBufferBytes = this.retirementQueue.retiringBytes;
    const fineAttributionActive = opts.attributionStatsEnabled || debugMode !== undefined;
    const buffers: VirtualShadowMapInspectionBuffers = {
      pageTableBuffer: pool.pageTableBuffer,
      pageFlagsBuffer: pool.pageFlagsBuffer,
      slotMetaBuffer: pool.slotMetaBuffer,
      depthPoolBuffer: pool.depthPoolBuffer,
      countersBuffer: pool.countersBuffer,
      windowsBuffer: pool.windowsBuffer,
      clearIndirectBuffer: pool.clearIndirectBuffer,
    };
    return {
      enabled: true,
      active: true,
      ...(debugMode !== undefined ? { debugMode } : {}),
      clipmapLevels: proj.clipmapLevels,
      levels: this.summarizePreparedLevelDescriptors(
        proj,
        args.effectiveDeltaPageX,
        args.effectiveDeltaPageY,
        args.effectiveMiddleDeltaPageX,
        args.effectiveMiddleDeltaPageY,
        args.effectiveOuterDeltaPageX,
        args.effectiveOuterDeltaPageY,
      ),
      selectionThresholds: {
        nearMaxDistance: selection.nearMaxDistance,
        middleMaxDistance: selection.middleMaxDistance,
        effectiveLodBias: selection.effectiveLodBias,
        distanceMetric: selection.distanceMetric,
      },
      dynamicBudget: this.budgetFeedback.snapshot(),
      cacheMode: args.cacheMode,
      separateStaticCacheActive: args.separateStaticCacheActive,
      dirtyLevelMask: inv.dirtyLevelMask,
      boundsConvergenceEnabled: opts.boundsConvergenceEnabled,
      costAccounting: this.buildCostAccounting(
        true,
        fineAttributionActive,
        opts.dynamicBudget.enabled,
      ),
      frameIndex: args.nextFrameIndex,
      committedSubmissionSerial: this.readPublishedSubmissionSerial(),
      projectionGeneration: args.effectiveProjectionGeneration,
      committedProjectionGeneration: this.readPublishedCommittedProjState().projectionGeneration,
      submissionState: 'prepared',
      lightDirection: proj.lightDir,
      committedLightDirection: this.readCommittedLightDirection(),
      shadowLayerMask: proj.shadowLayerMask,
      committedShadowLayerMask: this.readCommittedShadowLayerMask(),
      middleShadowLayerMask: proj.middleShadowLayerMask,
      committedMiddleShadowLayerMask: this.readCommittedMiddleShadowLayerMask(),
      outerShadowLayerMask: proj.outerShadowLayerMask,
      committedOuterShadowLayerMask: this.readCommittedOuterShadowLayerMask(),
      resetReason: inv.primaryResetReason,
      fullWidth: proj.fullWidth,
      middleFullWidth: proj.middleFullWidth,
      outerFullWidth: proj.outerFullWidth,
      worldPerTexel: proj.worldPerTexel,
      worldPerPage: proj.worldPerPage,
      deltaPageX: args.effectiveDeltaPageX,
      deltaPageY: args.effectiveDeltaPageY,
      middleDeltaPageX: args.effectiveMiddleDeltaPageX,
      middleDeltaPageY: args.effectiveMiddleDeltaPageY,
      outerDeltaPageX: args.effectiveOuterDeltaPageX,
      outerDeltaPageY: args.effectiveOuterDeltaPageY,
      poolPages: args.maxPhysicalPages,
      poolBytes: pool.poolBytes,
      activeBufferBytes,
      retiringBufferBytes,
      peakBufferBytes: this.peakBufferBytes,
      replacementPeakBytes: this.replacementPeakBytes,
      csmFallbackBytes: 0,
      invalidationReasons: inv.reasons,
      invalidRectCount: inv.rects.length,
      fullLayerInvalidated: args.fullLayerInvalidated,
      regularCasterCandidateCount: args.regularCasterCount,
      clusterInstanceCandidateCount: args.clusterInstanceCandidateCount,
      clusterInputCandidateCount: args.clusterInputCandidateCount,
      clusterAdmission: args.clusterAdmission,
      maxRasterWindows: args.maxRasterWindows,
      cpuPrepMs: args.cpuPrepMs,
      gpuPassTimingsMs: null,
      gpuTimingUnavailableReason: 'timestamp-query-not-enabled',
      lifecycle: {
        poolAllocations: this.poolAllocations,
        poolRetirements: this.poolRetirements,
        pendingRetirements: this.retirementQueue.pendingCount,
        retiringBufferBytes,
        deviceRecoveryResets: this.deviceRecoveryResets,
        droppedLateReadbacks: this.droppedLateReadbacks,
      },
      buffers,
      lastCompletedGpuTelemetry: this.lastCompletedTelemetry,
    };
  }

  private resetOnDisabledOption(): undefined {
    const hadRetained = this.hasRetainedState();
    const shouldTrackBatch =
      this.batchDepth > 0 &&
      (hadRetained || this.committedSubmissionSerial > 0 || this.hasPendingInvalidationState());
    const snap = shouldTrackBatch ? this.ensureBatchRollbackSnapshot() : undefined;
    if (snap !== undefined) {
      if (this.pendingCameraCut) snap.consumedCameraCut = true;
      snap.poolMutatedInBatch = true;
      snap.hadTentativeViewCommit = true;
    }
    this.hasPreparedUncommittedFrame = false;
    this.stagedDynamicBudgetEnabled = false;
    this.stagedDynamicLodBias = 0;
    this.committedCameraHistoryKey = null;
    this.stagedCameraHistoryKey = null;
    this.budgetFeedback.reclaimAndReset(this.assets, this.deviceEpoch, true, false);
    if (hadRetained) this.retireAllResources(true);
    this.pendingCameraCut = false;
    this.stagedConsumedCameraCut = false;
    this.lastDiagnostics = undefined;
    this[publication].clear();
    return undefined;
  }

  private acquirePrepareResources(
    input: PrepareVirtualShadowMapFrameInput,
    opts: NormalizedVirtualShadowMapOptions,
    t0: number,
    nextFrameIndex: number,
  ) {
    if (!input.deferredPath && (input.debugModeOverride ?? opts.debugMode) !== undefined) {
      return this.failPrepare('non-deferred-path', t0, nextFrameIndex, true, opts.clipmapLevels);
    }
    if (opts.belowMinimumCoverageCapacity) {
      this.failPrepare(
        'below-minimum-coverage-capacity',
        t0,
        nextFrameIndex,
        true,
        opts.clipmapLevels,
      );
      return undefined;
    }
    const snapRows = this.snapshotSceneRows(input.rowToObjectId);
    const safeInput =
      snapRows === input.rowToObjectId ? input : { ...input, rowToObjectId: snapRows };
    const pre = this.checkPreconditions(safeInput, opts.clipmapLevels);
    if (!pre.ok) {
      this.failPrepare(pre.reason, t0, nextFrameIndex, true, opts.clipmapLevels);
      return undefined;
    }
    const maxPhysicalPages = this.resolvePoolPageBudget(opts);
    if (maxPhysicalPages < 1) {
      this.failPrepare('storage-limit-exceeded', t0, nextFrameIndex, true, opts.clipmapLevels);
      return undefined;
    }
    const pool = this.ensurePoolBuffers(
      opts.clipmapLevels,
      maxPhysicalPages,
      opts.maxRasterWindows,
    );
    const shaders = this.ensureShaders(input.hdrFormat, !input.deferredPath);
    if (pool === undefined || shaders === undefined) {
      this.failPrepare('resource-allocation-failed', t0, nextFrameIndex, false, opts.clipmapLevels);
      return undefined;
    }
    return {
      safeInput,
      dirLight: pre.dirLight,
      masks: pre.masks,
      maxPhysicalPages,
      pool,
      shaders,
    };
  }

  private resolveEffectiveLevelDeltas(proj: VsmProjectionResult, fullLayerInvalidated: boolean) {
    const resetMid = fullLayerInvalidated || proj.middleLevelResetOnly;
    return {
      effectiveDeltaPageX: fullLayerInvalidated ? 0 : proj.deltaPageX,
      effectiveDeltaPageY: fullLayerInvalidated ? 0 : proj.deltaPageY,
      effectiveMiddleDeltaPageX: resetMid ? 0 : proj.middleDeltaPageX,
      effectiveMiddleDeltaPageY: resetMid ? 0 : proj.middleDeltaPageY,
      effectiveOuterDeltaPageX: fullLayerInvalidated ? 0 : proj.coarseDeltaX,
      effectiveOuterDeltaPageY: fullLayerInvalidated ? 0 : proj.coarseDeltaY,
    };
  }

  // Scene edits already contribute old and new bounds through the shadow
  // tracker. A stationary caster can also switch between cluster and regular
  // raster when another row enters the light frustum. Include both sides of
  // that admission change in the same bounded invalidation budget.
  private addAdmissionBounds(input: PrepareVirtualShadowMapFrameInput, id: number): boolean {
    if (this.pendingWorldBoxes.length + this.admissionBounds.length >= VSM_MAX_INVALID_BOXES * 6)
      return false;
    const obj = input.resolveObject(id);
    if (!obj || (obj.objFlags & VISIBLE_SHADOW_CASTER) !== VISIBLE_SHADOW_CASTER) return false;
    const { min, max } = transformWorldAabb(
      obj.localBoundsMin,
      obj.localBoundsMax,
      obj.world,
      obj.offset,
    );
    if (!min.every(Number.isFinite) || !max.every(Number.isFinite)) return false;
    this.admissionBounds.push(min[0], min[1], min[2], max[0], max[1], max[2]);
    return true;
  }

  /** Returns true when the change cannot be covered by local invalidations. */
  private stageClusterAdmission(
    input: PrepareVirtualShadowMapFrameInput,
    { mixed, clusterLevelMasks }: ReturnType<VirtualShadowMapController['prepareClusterLodViews']>,
  ): boolean {
    this.admissionBounds.length = 0;
    const previous = this.committedClusterCfgKey;
    const { enabled, shadowTargetPixelsPerEdge: target } = input.clusterConfig;
    // Each plan owns a fresh mask map. Keep its submitted version until commit
    // so discarded preparations and aborted batches can recompute the delta.
    const admitted = mixed ? clusterLevelMasks : undefined;
    this.stagedClusterCfgKey = { enabled, target, admitted };
    if (!previous) return false;
    if (previous.enabled !== enabled || previous.target !== target) return true;
    const old = previous.admitted;
    if (!old || !admitted) return old !== admitted;
    for (const [id, mask] of old) {
      if (admitted.get(id) !== mask && !this.addAdmissionBounds(input, id)) return true;
    }
    for (const id of admitted.keys()) {
      if (!old.has(id) && !this.addAdmissionBounds(input, id)) return true;
    }
    return false;
  }

  private evaluatePressureDiscontinuity(
    input: PrepareVirtualShadowMapFrameInput,
    proj: VsmProjectionResult,
    clusterCfgChanged: boolean,
  ): { readonly cameraHistoryKey: string; readonly hasDiscontinuity: boolean } {
    const cameraHistoryKey = `${input.camera.viewHistoryKey ?? ''}:${input.camera.historyVersion ?? 0}`;
    const cameraHistoryCut =
      this.committedCameraHistoryKey !== null &&
      this.committedCameraHistoryKey !== cameraHistoryKey;
    const cameraTeleportCut =
      proj.resetReason === 'depth-range-shift' ||
      proj.cameraOriginDiscontinuity ||
      (this.committedProjState.initialized &&
        proj.resetReason === undefined &&
        (Math.abs(proj.deltaPageX) >= VSM_PAGE_TABLE_DIM ||
          Math.abs(proj.deltaPageY) >= VSM_PAGE_TABLE_DIM));
    const manualOrConfig =
      this.pendingManualInvalidate ||
      this.pendingBoundsOverflow ||
      proj.resetReason === 'config-changed' ||
      clusterCfgChanged ||
      this.isUntrackedExternalShadowRevision(input.externalShadowCastersRevision);
    return {
      cameraHistoryKey,
      hasDiscontinuity:
        this.pendingCameraCut || cameraHistoryCut || cameraTeleportCut || manualOrConfig,
    };
  }

  private resolveSeparateStaticPoolState(
    pool: PoolBuffers,
    opts: NormalizedVirtualShadowMapOptions,
    regularCasters: readonly VsmPreparedRegularDraw[],
    clusterBatches: readonly { readonly isStaticBatch: boolean }[],
    resetReason: VirtualShadowMapInvalidationKind | undefined,
  ): {
    readonly staticDepthPoolBuffer: BufferId | undefined;
    readonly separateStaticReady: boolean;
  } {
    let hasStatic = false;
    let hasDynamic = false;
    for (let i = 0; i < regularCasters.length; i++) {
      if (regularCasters[i]?.isStatic) hasStatic = true;
      else hasDynamic = true;
    }
    for (let i = 0; i < clusterBatches.length; i++) {
      if (clusterBatches[i]?.isStaticBatch) hasStatic = true;
      else hasDynamic = true;
    }
    const wantSeparateStatic = opts.separateStaticCache && hasStatic && hasDynamic;
    const staticDepthPoolBuffer = wantSeparateStatic
      ? this.ensureStaticDepthPool(pool)
      : pool.staticDepthPoolBuffer;
    const separateStaticReady = wantSeparateStatic && staticDepthPoolBuffer !== undefined;
    if (separateStaticReady && !this.committedSeparateStaticCache && resetReason === undefined) {
      this.pendingManualInvalidate = true;
    }
    return { staticDepthPoolBuffer, separateStaticReady };
  }

  private stageDynamicBudgetAndDiagnostics(
    opts: NormalizedVirtualShadowMapOptions,
    pool: PoolBuffers,
    maxPhysicalPages: number,
    clipmapLevels: VirtualShadowMapClipmapLevelCount,
    dynamicLodBias: number,
    nextFrameIndex: number,
    cameraHistoryKey: string,
    diagnostics: VirtualShadowMapFrameDiagnostics,
  ): VirtualShadowMapFrameDiagnostics {
    this.stagedFrameIndex = nextFrameIndex;
    this.stagedCameraHistoryKey = cameraHistoryKey;
    this.stagedConsumedCameraCut = this.pendingCameraCut;
    this.stagedDynamicBudgetEnabled = opts.dynamicBudget.enabled;
    this.stagedDynamicLodBias = opts.dynamicBudget.enabled ? dynamicLodBias : 0;
    if (!opts.dynamicBudget.enabled) return diagnostics;
    this.budgetFeedback.stageBeforeSubmit({
      enabled: true,
      assets: this.assets,
      deviceEpoch: this.deviceEpoch,
      poolBufferId: pool.countersBuffer,
      poolCapacity: maxPhysicalPages,
      clipmapLevels,
      submittedLodBias: this.stagedDynamicLodBias,
      onStaleDropped: () => {
        this.droppedLateReadbacks += 1;
      },
    });
    return { ...diagnostics, dynamicBudget: this.budgetFeedback.snapshot() };
  }

  prepareFrame(input: PrepareVirtualShadowMapFrameInput): PreparedVirtualShadowMapPlan | undefined {
    if (this[preparingFrame] || this[disposingResources]) return undefined;
    this[preparingFrame] = true;
    const parent = suspendVsmPreparation(this);
    try {
      const epoch = this.prepareEpoch + 1;
      if (this.hasPreparedUncommittedFrame) {
        this.discardPreparedFrame();
      } else {
        this.prepareEpoch = epoch;
        this[publication].begin();
        this.budgetFeedback.abandonStaged(this.assets, this.deviceEpoch);
      }
      this[checkPreparation](epoch);
      const result = this[prepareCurrentFrame](input);
      recordVsmPreparation(parent, this, result);
      return result && 'ok' in result ? undefined : result;
    } catch (error) {
      this[publication].clear();
      if (error instanceof InterruptedPreparation) return undefined;
      throw error;
    } finally {
      // An interrupted or rejected collection must not pin a larger staging area.
      this.casterUpload.releaseBeyond(this.work?.regularCap ?? 0);
      resumeVsmPreparation(parent);
      this[preparingFrame] = false;
    }
  }

  private [prepareCurrentFrame](
    input: PrepareVirtualShadowMapFrameInput,
  ): PreparedVirtualShadowMapPlan | VsmWriteFailure | undefined {
    const t0 = performance.now();
    const opts = normalizeVirtualShadowMapOptions(input.options);
    if (!opts.enabled) return this.resetOnDisabledOption();
    if (this.batchDepth > 0) this.ensureBatchRollbackSnapshot();

    const debugMode = input.debugModeOverride ?? opts.debugMode;
    const nextFrameIndex = this.committedFrameIndex + 1;
    const acq = this.acquirePrepareResources(input, opts, t0, nextFrameIndex);
    if (acq === undefined) return undefined;
    const { safeInput, maxPhysicalPages, pool, shaders, dirLight, masks } = acq;
    const epoch = this.prepareEpoch;
    const {
      clipmapLevels,
      maxRasterWindows,
      maxWindowClusterIndices: windowIndexCapacityU32,
    } = opts;

    const cameraForward = extractCameraForward(input.camera);
    copyVsmRetainedProjectionState(this.committedProjState, this.stagedProjState);
    const proj = computeNearLayerVsmProjection(
      {
        cameraPos: input.camera.position,
        cameraForward,
        lightDir: dirLight.direction,
        shadowLayerMask: masks.nearMask,
        middleShadowLayerMask: masks.middleMask,
        outerShadowLayerMask: masks.outerMask,
        clipmapLevels,
        firstLevelExtent: opts.firstLevelExtent,
        ...(opts.middleLevelExtentExplicit ? { middleLevelExtent: opts.middleLevelExtent } : {}),
        snapPages: opts.snapPages,
        maxPhysicalPages,
        shadowDistance: dirLight.shadowDistance,
      },
      this.stagedProjState,
    );

    const clPrep = this.prepareClusterLodViews(
      safeInput,
      proj,
      masks.nearMask,
      masks.middleMask,
      masks.outerMask,
    );
    const clusterCfgChanged = this.stageClusterAdmission(safeInput, clPrep);
    const disc = this.evaluatePressureDiscontinuity(
      input,
      proj,
      clusterCfgChanged || this.admissionBounds.length !== 0,
    );
    if (disc.hasDiscontinuity && opts.dynamicBudget.enabled) {
      this.budgetFeedback.onPressureDiscontinuity(this.assets, this.deviceEpoch, () => {
        this.droppedLateReadbacks += 1;
      });
    }

    const dynamicLodBias = this.budgetFeedback.pollBeforePrepare({
      options: opts.dynamicBudget,
      assets: this.assets,
      deviceEpoch: this.deviceEpoch,
      poolBufferId: pool.countersBuffer,
      poolCapacity: maxPhysicalPages,
      clipmapLevels,
      committedGeneration: this.committedProjState.projectionGeneration,
      currentFrameIndex: nextFrameIndex,
      onStaleDropped: () => {
        this.droppedLateReadbacks += 1;
      },
    });

    const { marginTexels } = resolveFilterProfileAndMargin(dirLight.shadowFilter);
    const selection = resolveVirtualShadowMapLevelSelection({
      clipmapLevels: proj.clipmapLevels,
      firstLevelExtent: proj.fullWidth,
      middleLevelExtent: proj.middleFullWidth,
      outerLevelExtent: proj.outerFullWidth,
      snapPages: opts.snapPages,
      shadowDistance: dirLight.shadowDistance ?? proj.fullWidth,
      cameraPosition: input.camera.position,
      cameraForward,
      clipmapOrigin: proj.clipmapOrigin,
      policy: opts.levelSelectionPolicy,
      dynamicLodBias: opts.dynamicBudget.enabled ? dynamicLodBias : 0,
      dynamicBudgetEnabled: opts.dynamicBudget.enabled,
      filterMarginTexels: marginTexels,
    });

    const regularCasters = this.collectRegularCasters(
      safeInput,
      proj,
      masks.nearMask,
      masks.middleMask,
      masks.outerMask,
      clPrep.clusterLevelMasks,
    );
    this[checkPreparation](epoch);
    const projectedShadowReadbackBuffer = this.ensureProjectedReadbackBuffer(
      opts.captureProjectedShadowEnabled,
      input.viewWidth,
      input.viewHeight,
    );
    const work = this.ensureDynamicWorkBuffers(
      regularCasters.length,
      maxRasterWindows,
      clPrep.totalClusterInstances,
      windowIndexCapacityU32,
    );
    if (work === undefined) {
      return this.failPrepare(
        'resource-allocation-failed',
        t0,
        nextFrameIndex,
        false,
        clipmapLevels,
      );
    }

    const uploaded = this.uploadCasterAndDrawUniformBuffers(
      epoch,
      work,
      maxRasterWindows,
      regularCasters,
      clPrep.clusterViews,
      input.meshesById,
      safeInput.resolveObject,
      windowIndexCapacityU32,
      opts.fineClusterReferences,
    );

    if ('ok' in uploaded) {
      this.failPrepare('resource-allocation-failed', t0, nextFrameIndex, false, clipmapLevels);
      return uploaded;
    }
    const { staticDepthPoolBuffer, separateStaticReady } = this.resolveSeparateStaticPoolState(
      pool,
      opts,
      regularCasters,
      uploaded.clusterBatches,
      proj.resetReason,
    );

    const inv = this.evaluatePendingInvalidations(
      proj,
      clusterCfgChanged,
      input.externalShadowCastersRevision,
    );
    const fullLayerInvalidated = inv.fullReasonCode !== VSM_INVALIDATION_NONE;
    const separateStaticCacheActive =
      separateStaticReady && inv.fullReasonCode !== VSM_INVALIDATION_LIGHT_DIRECTION;
    this.stagedSeparateStaticCache = separateStaticCacheActive;
    const cacheMode: VirtualShadowMapCacheMode = fullLayerInvalidated ? 'uncached' : 'cached';
    if (fullLayerInvalidated && proj.resetReason === undefined) {
      this.stagedProjState.projectionGeneration =
        (this.stagedProjState.projectionGeneration + 1) >>> 0;
    }
    const effectiveProjectionGeneration = this.stagedProjState.projectionGeneration;
    const {
      effectiveDeltaPageX,
      effectiveDeltaPageY,
      effectiveMiddleDeltaPageX,
      effectiveMiddleDeltaPageY,
      effectiveOuterDeltaPageX,
      effectiveOuterDeltaPageY,
    } = this.resolveEffectiveLevelDeltas(proj, fullLayerInvalidated);

    const frame = this.writePreparedFrameUniformAndInvalidRects({
      epoch,
      pool,
      proj,
      selection,
      dirLight,
      opts,
      debugMode,
      inv,
      fullLayerInvalidated,
      effectiveProjectionGeneration,
      effectiveDeltaPageX,
      effectiveDeltaPageY,
      effectiveMiddleDeltaPageX,
      effectiveMiddleDeltaPageY,
      effectiveOuterDeltaPageX,
      effectiveOuterDeltaPageY,
      maxPhysicalPages,
      maxRasterWindows,
      nextFrameIndex,
      regularCasterCount: regularCasters.length,
      viewWidth: input.viewWidth,
      viewHeight: input.viewHeight,
      hasContactShadow: input.hasContactShadow,
      separateStaticCacheActive,
    });

    if (!frame.ok) {
      this.failPrepare('resource-allocation-failed', t0, nextFrameIndex, false, clipmapLevels);
      return frame;
    }
    const diagnostics = this.buildActiveFrameDiagnostics({
      opts,
      debugMode,
      proj,
      selection,
      cacheMode,
      separateStaticCacheActive,
      inv,
      nextFrameIndex,
      effectiveProjectionGeneration,
      effectiveDeltaPageX,
      effectiveDeltaPageY,
      effectiveMiddleDeltaPageX,
      effectiveMiddleDeltaPageY,
      effectiveOuterDeltaPageX,
      effectiveOuterDeltaPageY,
      maxPhysicalPages,
      pool,
      fullLayerInvalidated,
      regularCasterCount: regularCasters.length,
      clusterInstanceCandidateCount: clPrep.clusterLevelMasks.size,
      clusterInputCandidateCount: clPrep.clusterInputCandidateCount,
      clusterAdmission: clPrep.clusterAdmission,
      maxRasterWindows,
      cpuPrepMs: performance.now() - t0,
    });
    const finalDiagnostics = this.stageDynamicBudgetAndDiagnostics(
      opts,
      pool,
      maxPhysicalPages,
      clipmapLevels,
      dynamicLodBias,
      nextFrameIndex,
      disc.cameraHistoryKey,
      diagnostics,
    );

    const plan: PreparedVirtualShadowMapPlan = {
      active: true,
      clipmapLevels: proj.clipmapLevels,
      tableEntries: proj.tableEntries,
      uncachedFullReset: fullLayerInvalidated,
      cacheMode,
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
      ...(staticDepthPoolBuffer !== undefined ? { staticDepthPoolBuffer } : {}),
      separateStaticCache: separateStaticCacheActive,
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
      projectedShadowReadbackBuffer,
      projectedWidth: Math.max(1, Math.trunc(input.viewWidth)),
      projectedHeight: Math.max(1, Math.trunc(input.viewHeight)),
      regularDraws: uploaded.regularDraws,
      clusterBatches: uploaded.clusterBatches,
      clusterViews: clPrep.clusterViews,
      diagnostics: finalDiagnostics,
    };
    // A synchronous cancellation leaves feedback with the original device.
    if (this.prepareEpoch !== epoch) {
      this.budgetFeedback.abandonStaged(this.assets, this.deviceEpoch);
      throw new InterruptedPreparation();
    }
    this.hasPreparedUncommittedFrame = true;
    this.lastDiagnostics = finalDiagnostics;
    this[publication].publish(plan);
    return plan;
  }
}
