// Per-view Visibility Buffer admission, DrawRow/MeshSlice/ShadingBin table builder,
// single-source compute shading program cache, persistent GPU work buffers, and recovery lifecycle.

import type { ClusterLodPreparedViewPlan } from '../cluster-lod/cluster-lod-controller.js';
import type { ClusterLodPreparedInstanceDraw } from '../cluster-lod/cluster-lod-types.js';
import type {
  DirectRowIndirectMaterialMeta,
  DirectRowIndirectObjectInfo,
} from '../direct-row-indirect.js';
import type {
  KernelAssetApi,
  KernelBindGroupLayoutEntry,
  KernelMeshVertexStreamDesc,
  RenderKernelExecutionTarget,
} from '../kernel-interfaces.js';
import type {
  BufferId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
} from '../kernel-primitives.js';
import {
  RENDER_STATE_DEPTH_GREATER_EQUAL,
  RENDER_STATE_DEPTH_WRITE,
  RENDER_STATE_FRONT_FACE_CW,
  RENDER_STATE_HAS_STENCIL_REF,
  RENDER_STATE_PLANNER_METADATA_MASK,
  VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
  VERTEX_LAYOUT_ID_STATIC_PACKED_24,
  VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40,
} from '../kernel-primitives.js';
import {
  collectActiveWaveEExtendedSlots,
  waveEMaterialTextureInputs,
} from '../material-input-primitives.js';
import {
  OBJ_FLAG_FRUSTUM_CULLED,
  OBJ_FLAG_MASKED,
  OBJ_FLAG_TRANSPARENT,
  OBJ_FLAG_VISIBLE,
} from '../scene-delta.js';
import { extractFrustumPlanes } from '../shadow-cache.js';
import { needsForwardInDeferred } from '../standard-renderer-helpers.js';
import type {
  CachedCustomShaderRecord,
  CachedMaterialRecord,
  CachedMeshRecord,
} from '../standard-renderer-resources.js';
import type { KernelResourceKey, KernelStandardMaterialInput } from '../types.js';
import {
  packVisibilityDrawRow,
  packVisibilityMeshLayoutId,
  packVisibilityMeshSlice,
  packVisibilityShadeUniform,
  VISIBILITY_BIN_META_BYTES,
  VISIBILITY_DRAW_ROW_BYTES,
  VISIBILITY_DRAW_ROW_WORDS,
  VISIBILITY_INDEX_KIND_NONE,
  VISIBILITY_INDEX_KIND_UINT16,
  VISIBILITY_INDEX_KIND_UINT32,
  VISIBILITY_INDIRECT_ARGS_STRIDE_BYTES,
  VISIBILITY_MESH_SLICE_BYTES,
  type VisibilityIndexKind,
  type VisibilityMeshSlice,
} from './barycentric-derivatives-wgsl.js';
import {
  type BuiltCompactShadeProgram,
  buildVisibilityCompactShadeProgram,
  type CompactShadeBindingEntry,
  type CompactShadeHdrStorageFormat,
  type CompactShadeShaderBuildInput,
  deriveVisibilityCompactShadeStructuralKey,
} from './compact-shade-shader.js';
import {
  checkStageResourceLimits,
  classifyVisibilityViewEligibility,
  type VisibilityDerivativePolicy,
  type VisibilityMaterialRejection,
  type VisibilityRequiredStageLimits,
  type VisibilityShadingBinKey,
  VisibilityShadingBinTable,
} from './material-eligibility.js';
import {
  buildFixedValueCompactShadeWgsl,
  buildFixedValueShadeBindGroupLayout,
  buildMaterialBinClearWgsl,
  buildMaterialBinCountWgsl,
  buildMaterialBinReserveWgsl,
  buildMaterialBinScatterWgsl,
  buildVisibilityRasterManualIndexWgsl,
  buildVisibilityRasterPrimitiveIndexWgsl,
  compactShadeBindingToLayoutEntry,
  MATERIAL_BIN_CLEAR_BGL,
  MATERIAL_BIN_COUNT_BGL,
  MATERIAL_BIN_RESERVE_BGL,
  MATERIAL_BIN_SCATTER_BGL,
  packVisibilityBinningUniform,
  VISIBILITY_BINNING_UNIFORM_BYTES,
  VISIBILITY_RASTER_MANUAL_INDEX_BGL,
  VISIBILITY_RASTER_PRIMITIVE_INDEX_BGL,
} from './vb-raster-binning-wgsl.js';
import {
  type PreparedVisibilityRasterDraw,
  type PreparedVisibilityShadeCommand,
  type VisibilityBufferActualLimits,
  type VisibilityBufferFailureStage,
  type VisibilityBufferFallbackTrigger,
  type VisibilityBufferFrameDiagnostics,
  type VisibilityBufferInspectionBuffers,
  type VisibilityBufferRasterMode,
  type VisibilityBufferRequiredLimits,
  type VisibilityBufferShadeMode,
  validateVisibilityBufferCapacity,
} from './vb-types.js';

const GPU_USAGE_UNIFORM_COPY_DST = 0x0040 | 0x0008 | 0x0004;
const GPU_USAGE_STORAGE_COPY_DST_SRC = 0x0080 | 0x0008 | 0x0004;
const GPU_USAGE_STORAGE_INDIRECT_COPY_DST_SRC = 0x0080 | 0x0100 | 0x0008 | 0x0004;
export const MAX_CACHED_SURFACE_SHADE_PROGRAMS = 256;

export interface VisibilityCustomSurfaceExtraSpec {
  readonly surfaceModuleWgsl: string;
  readonly extraBindings?: readonly CompactShadeBindingEntry[] | undefined;
  readonly forceTier0Layout?: boolean | undefined;
  readonly extraParamVec4Count?: number | undefined;
}

export interface VisibilityPrepareViewInput {
  readonly viewName?: string | undefined;
  readonly requested: boolean;
  readonly shadeMode?: VisibilityBufferShadeMode | undefined;
  readonly forceManualIndexRaster?: boolean | undefined;
  readonly deferredPath: boolean;
  readonly compactGbuffer: boolean;
  readonly compactGbufferChannels: boolean;
  readonly hasTemporalAttachment: boolean;
  readonly hasSubsurfaceAttachment: boolean;
  readonly hasVisibleSurfaceAttachment: boolean;
  readonly sampleCount: number;
  readonly multiView: boolean;
  readonly hasStencil: boolean;
  readonly velocityPrimedMainDepth: boolean;
  readonly twoPhaseOcclusion: boolean;
  readonly hasForwardOnlyDeferred: boolean;
  readonly unfoggedOpaque: boolean;
  readonly hdrFormat: GPUTextureFormat;
  readonly width: number;
  readonly height: number;
  readonly viewport?: readonly [number, number, number, number] | undefined;
  readonly layerMask: number;
  readonly viewProj: Float32Array;
  readonly customDeferredQueueSet: ReadonlySet<number>;
  readonly excludedNonDeferredQueueSet: ReadonlySet<number>;
  readonly rowToObjectId: ArrayLike<number> | undefined;
  readonly resolveObject: (objectId: number) => DirectRowIndirectObjectInfo | undefined;
  readonly meshesById: ReadonlyMap<MeshId, CachedMeshRecord>;
  readonly materialsByKey: ReadonlyMap<KernelResourceKey, CachedMaterialRecord>;
  readonly materialMetaById: ReadonlyMap<MaterialId, DirectRowIndirectMaterialMeta>;
  readonly customShaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>;
  readonly clusterLodPlan?: ClusterLodPreparedViewPlan | undefined;
}

export interface PreparedVisibilityViewPlan {
  readonly active: boolean;
  readonly diagnostics: VisibilityBufferFrameDiagnostics;
  readonly rasterMode: VisibilityBufferRasterMode;
  readonly shadeMode: VisibilityBufferShadeMode;
  readonly viewOriginX: number;
  readonly viewOriginY: number;
  readonly viewWidth: number;
  readonly viewHeight: number;
  readonly rasterDraws: readonly PreparedVisibilityRasterDraw[];
  readonly shadeCommands: readonly PreparedVisibilityShadeCommand[];
  readonly clearShaderId: ShaderProgramId;
  readonly countShaderId: ShaderProgramId;
  readonly reserveShaderId: ShaderProgramId;
  readonly scatterShaderId: ShaderProgramId;
  readonly manualRasterShaderId: ShaderProgramId;
  readonly resolvePrimitiveRasterShader: (vertexStrideBytes: number) => ShaderProgramId;
  readonly binningUniformBuffer: BufferId;
  readonly buffers: VisibilityBufferInspectionBuffers;
}

interface CompiledShadeEntry {
  readonly shaderId: ShaderProgramId;
  readonly version: number;
  readonly program: BuiltCompactShadeProgram;
  readonly allMaterialBindings: readonly CompactShadeBindingEntry[];
}

interface ValidatedMaterialShadeRecord {
  readonly shaderId: ShaderProgramId;
  readonly programVersion: number;
  readonly derivativePolicy: VisibilityDerivativePolicy;
  readonly materialBindings: readonly CompactShadeBindingEntry[];
}

interface PendingSurfaceShadeSlot {
  readonly matSlotKey: number;
  readonly cacheKey: string;
  readonly program: BuiltCompactShadeProgram;
  readonly extraCustomBindings: readonly CompactShadeBindingEntry[];
}

interface AdmissionFailure {
  readonly stage: VisibilityBufferFailureStage;
  readonly reason: string;
  readonly detail: string;
  readonly rejection?: VisibilityMaterialRejection | undefined;
  readonly trigger?: VisibilityBufferFallbackTrigger | undefined;
}

interface ResolvedViewportRect {
  readonly originX: number;
  readonly originY: number;
  readonly width: number;
  readonly height: number;
}

function emptyRequiredLimits(): VisibilityBufferRequiredLimits {
  return {
    storageTextures: 5,
    storageBuffers: 7,
    sampledTextures: 1,
    samplers: 0,
    uniformBuffers: 3,
    maxWorkgroupsPerDimension: 1,
    workBufferBytes: 0,
    binBufferBytes: 0,
    drawRowBufferBytes: 0,
    meshSliceBufferBytes: 0,
  };
}

function isWaveESynthesizedShaderKey(key: KernelResourceKey | undefined): boolean {
  if (key === undefined) return false;
  const s = String(key);
  return s.startsWith('__wave_e_') || s.startsWith('wave-e:');
}

export function queryVisibilityActualLimits(
  kernel: RenderKernelExecutionTarget,
  supportsCompute: boolean,
): VisibilityBufferActualLimits {
  const limits = kernel.deviceLimits?.();
  const supportsPrimitiveIndex =
    typeof kernel.supportsPrimitiveIndex === 'function'
      ? kernel.supportsPrimitiveIndex() === true
      : kernel.supportsPrimitiveIndex === true;
  return {
    supportsCompute,
    supportsPrimitiveIndex,
    storageTextures: limits?.maxStorageTexturesPerShaderStage ?? (supportsCompute ? 4 : 0),
    storageBuffers: limits?.maxStorageBuffersPerShaderStage ?? (supportsCompute ? 8 : 0),
    sampledTextures: limits?.maxSampledTexturesPerShaderStage ?? 16,
    samplers: limits?.maxSamplersPerShaderStage ?? 16,
    uniformBuffers: limits?.maxUniformBuffersPerShaderStage ?? 12,
    maxWorkgroupsPerDimension: limits?.maxComputeWorkgroupsPerDimension ?? 65535,
    maxStorageBufferBindingSize: limits?.maxStorageBufferBindingSize ?? 134_217_728,
    maxBufferSize: limits?.maxBufferSize ?? 268_435_456,
  };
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

function isQueueParticipatingInDeferredGbuffer(
  queue: number,
  hasForwardOnlyDeferred: boolean,
  customDeferredQueues: ReadonlySet<number>,
  excludedNonDeferredQueues: ReadonlySet<number>,
): boolean {
  if (queue < 0 || queue > 2500) return false;
  if (customDeferredQueues.has(queue)) return true;
  if (excludedNonDeferredQueues.has(queue)) return false;
  if (!hasForwardOnlyDeferred) return true;
  if (queue >= 2346 && queue <= 2348) return false;
  if (queue >= 2350 && queue <= 2448) return false;
  return queue !== 2488 && queue !== 2489;
}

function populateDeferredQueueBands(
  out: [number, number][],
  hasForwardOnlyDeferred: boolean,
  unfoggedOpaque: boolean,
  customDeferredQueues: ReadonlySet<number>,
  excludedNonDeferredQueues: ReadonlySet<number>,
): readonly (readonly [number, number])[] {
  out.length = 0;
  if (!hasForwardOnlyDeferred) {
    out.push([0, 2450], [2491, 2500]);
  } else {
    if (unfoggedOpaque) {
      out.push([0, 2342], [2344, 2345]);
    } else {
      out.push([0, 2345]);
    }
    out.push([2349, 2349], [2450, 2450]);
  }
  if (customDeferredQueues.size > 0) {
    const sortedCustom = Array.from(customDeferredQueues).sort((a, b) => a - b);
    for (const q of sortedCustom) {
      if (!excludedNonDeferredQueues.has(q) && !out.some(([lo, hi]) => q >= lo && q <= hi)) {
        out.push([q, q]);
      }
    }
  }
  out.push([2451, hasForwardOnlyDeferred ? 2487 : 2490]);
  if (hasForwardOnlyDeferred) out.push([2490, 2490]);
  return out;
}

function findQueueBandIndex(bands: readonly (readonly [number, number])[], queue: number): number {
  for (let i = 0; i < bands.length; i++) {
    const band = bands[i];
    if (band !== undefined && queue >= band[0] && queue <= band[1]) return i;
  }
  return -1;
}

function detectSplitLayoutId(mesh: CachedMeshRecord): number {
  const streams: readonly KernelMeshVertexStreamDesc[] | undefined = mesh.vertexStreams;
  if (mesh.hasSplitStreams !== true || streams === undefined || streams.length === 0) {
    return VERTEX_LAYOUT_ID_LEGACY_STATIC_48;
  }
  let hasTf32 = false;
  let hasColor = false;
  let extraUvMask = 0;
  for (const s of streams) {
    for (const a of s.attributes) {
      if (a.shaderLocation === 14) hasTf32 = true;
      else if (a.shaderLocation === 13) hasColor = true;
      else if (a.shaderLocation >= 6 && a.shaderLocation <= 12) {
        extraUvMask |= 1 << (a.shaderLocation - 6);
      }
    }
  }
  if (!hasTf32) {
    return packVisibilityMeshLayoutId({
      baseLayoutId: VERTEX_LAYOUT_ID_LEGACY_STATIC_48,
      legacySplitStreams: true,
      hasSeparateColorStream: hasColor,
      extraUvChannelMask: extraUvMask,
    });
  }
  const baseLayoutId =
    hasColor && extraUvMask === 0
      ? VERTEX_LAYOUT_ID_STATIC_PACKED_COLOR_40
      : VERTEX_LAYOUT_ID_STATIC_PACKED_24;
  return packVisibilityMeshLayoutId({
    baseLayoutId,
    hasSeparateColorStream: hasColor,
    extraUvChannelMask: extraUvMask,
  });
}

function hasNonDefaultDepthOrBlendRenderState(renderStateBits: number): boolean {
  const clean = renderStateBits & ~RENDER_STATE_PLANNER_METADATA_MASK;
  if ((renderStateBits & RENDER_STATE_HAS_STENCIL_REF) !== 0) return true;
  if ((clean & RENDER_STATE_DEPTH_WRITE) === 0) return true;
  const cmp = ((clean >>> 1) & 0x3) | (((clean >>> 7) & 0x1) << 2);
  if (cmp !== 0 && cmp !== 1) return true;
  const blendMask = (0x3 << 5) | (0x7 << 8);
  return (clean & blendMask) !== 0;
}

function normalizeVisibilityRasterStateBits(materialRenderStateBits: number): number {
  const cullBits = materialRenderStateBits & (0x3 << 3);
  const frontFaceBit = materialRenderStateBits & RENDER_STATE_FRONT_FACE_CW;
  return (
    (RENDER_STATE_DEPTH_WRITE | RENDER_STATE_DEPTH_GREATER_EQUAL | cullBits | frontFaceBit) >>> 0
  );
}

function resolveUnwrappedCustomShader(
  raw: KernelStandardMaterialInput,
  hasSurfaceModule: boolean,
  customShaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>,
): CachedCustomShaderRecord | undefined {
  if (hasSurfaceModule) return undefined;
  if (
    raw.customDeferredGbufferShaderKey !== undefined &&
    !isWaveESynthesizedShaderKey(raw.customDeferredGbufferShaderKey)
  ) {
    return customShaders.get(raw.customDeferredGbufferShaderKey);
  }
  if (raw.customShaderKey !== undefined && !isWaveESynthesizedShaderKey(raw.customShaderKey)) {
    return customShaders.get(raw.customShaderKey);
  }
  return undefined;
}

function buildMaterialEligibilityInput(
  mat: CachedMaterialRecord,
  includeIndexBuffer: boolean,
  hdrStorageFormat: CompactShadeHdrStorageFormat,
  customShaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>,
  actualLimits: VisibilityBufferActualLimits,
  splitStreams: boolean,
): {
  readonly input: CompactShadeShaderBuildInput;
  readonly extraCustomBindings: readonly CompactShadeBindingEntry[];
} {
  const raw = mat.input;
  const visSurface = (
    raw as KernelStandardMaterialInput & {
      readonly visibilitySurfaceSpec?: VisibilityCustomSurfaceExtraSpec | undefined;
    }
  ).visibilitySurfaceSpec;
  const surfaceModuleWgsl = visSurface?.surfaceModuleWgsl ?? raw.surfaceModuleWgsl;
  const extraCustomBindings = visSurface?.extraBindings ?? [];
  const customShaderRec = resolveUnwrappedCustomShader(
    raw,
    surfaceModuleWgsl !== undefined,
    customShaders,
  );
  const forwardOnly = needsForwardInDeferred({
    ...raw,
    customShaderKey: undefined,
    customDeferredGbufferShaderKey: undefined,
  });

  const input: CompactShadeShaderBuildInput = {
    shadingModel: raw.unlit === true ? 'unlit' : raw.shadingModel,
    ...(isWaveESynthesizedShaderKey(raw.customShaderKey)
      ? waveEMaterialTextureInputs(raw, splitStreams)
      : {
          extendedMapSlots: collectActiveWaveEExtendedSlots(raw),
          // Fixed standard materials bind one sampler at group 1 binding 2. The asset
          // bridge also records it per slot, but those records do not add bindings.
          extendedMaps: raw.customShaderKey === undefined ? undefined : raw.extendedMaps,
          standardReusesOcclusionFromMR: raw.standardReusesOcclusionFromMR,
        }),
    displacementMode: raw.displacementMode,
    directMultiscattering: raw.directMultiscattering,
    directMultiscatteringLut: raw.directMultiscatteringLut,
    environmentBrdfApprox: raw.environmentBrdfApprox,
    hasLocalClippingPlanes: (raw.clippingPlanes?.length ?? 0) > 0,
    localClipPlaneCount: raw.clippingPlanes?.length,
    alphaMode: raw.alphaMode,
    alphaHash: raw.alphaHash,
    alphaToCoverage: raw.alphaToCoverage,
    transparent: mat.transparent || raw.transparent,
    additive: raw.additive,
    premultipliedAlpha: raw.premultipliedAlpha,
    multiplicativeBlend: raw.multiplicativeBlend,
    unlit: mat.unlit || raw.unlit,
    forwardOnlyInDeferred: forwardOnly,
    thinTranslucentStage: raw.thinTranslucentStage,
    clearcoat: raw.clearcoat,
    clearcoatEnabled: raw.clearcoatEnabled,
    sheen: raw.sheen,
    sheenColor: raw.sheenColor,
    clothWeight: raw.clothWeight,
    anisotropy: raw.anisotropy ?? raw.anisotropyStrength,
    iridescence: raw.iridescence,
    transmission: raw.transmission,
    diffuseTransmission: raw.diffuseTransmission,
    twoSidedFoliage: raw.twoSidedFoliage,
    subsurfaceScatterMask: raw.subsurfaceScatterMask,
    skinned: mat.skinned || raw.skinned,
    tangentFrame32: raw.tangentFrame32,
    vertexColors: raw.vertexColors,
    triplanar: raw.triplanar,
    parallax: raw.parallax,
    normalMapSpace: raw.normalMapSpace,
    surfaceModuleWgsl,
    surfaceSwitches: raw.surfaceSwitches,
    forceTier0Layout: visSurface?.forceTier0Layout,
    extraParamVec4Count: visSurface?.extraParamVec4Count,
    includeIndexBuffer,
    hdrStorageFormat,
    depthWrite: raw.depthWrite,
    depthTest: raw.depthTest,
    depthCompare: raw.depthCompare,
    ...(customShaderRec !== undefined
      ? {
          customFragmentWgsl: customShaderRec.code,
          customEntryPoint: customShaderRec.options.fragmentEntryPoint ?? 'fs_gbuffer',
        }
      : {}),
    view: {
      compactGbuffer: true,
      compactChannels: false,
      withTemporal: false,
      sampleCount: 1,
      viewCount: 1,
      extraAttachmentCount: 0,
      deviceLimits: {
        maxStorageTexturesPerShaderStage: actualLimits.storageTextures,
        maxStorageBuffersPerShaderStage: actualLimits.storageBuffers,
        maxSampledTexturesPerShaderStage: actualLimits.sampledTextures,
        maxSamplersPerShaderStage: actualLimits.samplers,
        maxUniformBuffersPerShaderStage: actualLimits.uniformBuffers,
      },
    },
  };
  return { input, extraCustomBindings };
}

function resolveViewportRect(input: VisibilityPrepareViewInput): ResolvedViewportRect {
  const vp = input.viewport;
  if (vp === undefined) {
    return {
      originX: 0,
      originY: 0,
      width: Math.max(1, input.width | 0),
      height: Math.max(1, input.height | 0),
    };
  }
  const originX = Math.max(0, Math.floor(vp[0]));
  const originY = Math.max(0, Math.floor(vp[1]));
  return {
    originX,
    originY,
    width: Math.max(1, Math.min(input.width - originX, Math.floor(vp[2]))),
    height: Math.max(1, Math.min(input.height - originY, Math.floor(vp[3]))),
  };
}

function checkDrawMeshAdmission(
  obj: DirectRowIndirectObjectInfo,
  mesh: CachedMeshRecord,
  subIndexed: boolean,
): AdmissionFailure | undefined {
  if (obj.skinned || mesh.skinned) {
    const rej: VisibilityMaterialRejection = {
      code: 'vertex-deformation',
      source: 'skinned',
      detail: 'Skinned meshes are deferred to standard GBuffer rasterization in v1',
    };
    return { stage: 'draw-admission', reason: rej.code, detail: rej.detail, rejection: rej };
  }
  if ((mesh.topologyCode ?? 0) !== 0) {
    return {
      stage: 'draw-admission',
      reason: 'non-triangle-list',
      detail: 'Non-triangle-list topology requires standard GBuffer rasterization',
    };
  }
  if (mesh.hasExternalVb === true) {
    return {
      stage: 'draw-admission',
      reason: 'external-vertex-buffer',
      detail: 'External custom-stride vertex buffer requires standard GBuffer rasterization',
    };
  }
  const sub = mesh.submeshes[obj.submeshStart];
  if (
    !subIndexed &&
    mesh.hasSplitStreams === true &&
    ((sub?.firstVertex ?? 0) > 0 || (sub?.vertexCount ?? mesh.vertexCount) !== mesh.vertexCount)
  ) {
    return {
      stage: 'draw-admission',
      reason: 'split-stream-partial-submesh',
      detail: 'Partial non-indexed split-stream submesh requires standard GBuffer',
    };
  }
  return undefined;
}

function checkDrawStateAdmission(
  obj: DirectRowIndirectObjectInfo,
  mat: CachedMaterialRecord,
  matMeta: DirectRowIndirectMaterialMeta,
): AdmissionFailure | undefined {
  const objLodFade = (obj as { readonly params?: Float32Array }).params?.[4] ?? 0;
  if (
    objLodFade !== 0 ||
    ((obj.objFlags & OBJ_FLAG_MASKED) !== 0 && !mat.masked && !mat.canDiscard)
  ) {
    const rej: VisibilityMaterialRejection = {
      code: 'dithered-lod',
      detail: 'Dithered LOD crossfade draw requires standard GBuffer rasterization in v1',
    };
    return { stage: 'draw-admission', reason: rej.code, detail: rej.detail, rejection: rej };
  }
  if ((obj.objFlags & OBJ_FLAG_MASKED) !== 0) {
    const isWaveE = isWaveESynthesizedShaderKey(mat.input.customShaderKey);
    if (
      mat.masked ||
      (mat.input.alphaCutoff ?? 0) > 0 ||
      mat.input.alphaHash === true ||
      (mat.canDiscard && !isWaveE)
    ) {
      const rej: VisibilityMaterialRejection = {
        code: 'alpha-masked-or-discard',
        source: 'alpha-mode',
        detail: 'Masked or discarding draw requires standard GBuffer rasterization in v1',
      };
      return { stage: 'draw-admission', reason: rej.code, detail: rej.detail, rejection: rej };
    }
  }
  if (
    hasNonDefaultDepthOrBlendRenderState(matMeta.renderStateBits) ||
    (mat.input.depthBias ?? 0) !== 0 ||
    (mat.input.depthBiasSlopeScale ?? 0) !== 0
  ) {
    const rej: VisibilityMaterialRejection = {
      code: 'custom-depth-write',
      builtin: 'depth-state',
      detail: 'Non-default depth/stencil/bias state requires standard GBuffer rasterization',
    };
    return { stage: 'draw-admission', reason: rej.code, detail: rej.detail, rejection: rej };
  }
  return undefined;
}

function buildShadingBinKeyForDraw(
  obj: DirectRowIndirectObjectInfo,
  mat: CachedMaterialRecord,
  compiledMat: ValidatedMaterialShadeRecord,
  isIndexed: boolean,
  frontFace: 'ccw' | 'cw',
  hdrStorageFormat: CompactShadeHdrStorageFormat,
  rawIndexBufferId?: BufferId,
): VisibilityShadingBinKey {
  const customSamplerBindings: Array<{
    readonly binding: number;
    readonly samplerId: SamplerId | 0;
  }> = [{ binding: 2, samplerId: mat.samplerId ?? (0 as SamplerId) }];
  const rawCustom = mat.input.customBindings;
  if (rawCustom !== undefined) {
    for (let i = 0; i < rawCustom.length; i++) {
      const cb = rawCustom[i];
      if (cb?.kind === 'sampler') {
        customSamplerBindings.push({
          binding: 200 + i,
          samplerId: (cb.samplerId ?? 0) as SamplerId,
        });
      }
    }
  }
  return {
    computeProgramId: compiledMat.shaderId,
    computeProgramVersion: compiledMat.programVersion,
    compileConstants: [['frontFaceCw', frontFace === 'cw']],
    bindGroupLayoutKey: `${compiledMat.shaderId}:${isIndexed ? 1 : 0}`,
    textureBindings: [
      { binding: 1, textureViewId: mat.baseColorTexId ?? 0 },
      { binding: 3, textureViewId: mat.normalTexId ?? 0 },
      { binding: 4, textureViewId: mat.metallicRoughnessTexId ?? 0 },
      { binding: 5, textureViewId: mat.emissiveTexId ?? 0 },
      { binding: 6, textureViewId: mat.occlusionTexId ?? 0 },
      ...(mat.customBindingTexIds ?? []).map((tid, idx) => ({
        binding: 100 + idx,
        textureViewId: tid ?? 0,
      })),
    ],
    samplerBindings: customSamplerBindings,
    uniformBinding: {
      bufferId: obj.materialId,
      byteOffset: 0,
      byteLength: mat.params.byteLength,
    },
    materialParamVersion: mat.revision ?? 1,
    geometryPages: {
      vertexPageId: obj.meshId,
      indexPageId: !isIndexed
        ? null
        : rawIndexBufferId !== undefined
          ? `raw:${rawIndexBufferId}`
          : obj.meshId,
    },
    outputLayoutKey: `compact:${hdrStorageFormat}`,
    derivativePolicy: compiledMat.derivativePolicy,
  };
}

export class VisibilityBufferController {
  private readonly primitiveRasterShaders = new Map<number, ShaderProgramId>();
  private manualRasterShader: ShaderProgramId | undefined;
  private clearShader: ShaderProgramId | undefined;
  private countShader: ShaderProgramId | undefined;
  private reserveShader: ShaderProgramId | undefined;
  private scatterShader: ShaderProgramId | undefined;
  private readonly fixedShadeShaders = new Map<CompactShadeHdrStorageFormat, ShaderProgramId>();
  private readonly surfaceShadeCache = new Map<string, CompiledShadeEntry>();
  private nextShadeProgramVersion = 1;

  private countBuffer: BufferId | undefined;
  private cursorBuffer: BufferId | undefined;
  private stateBuffer: BufferId | undefined;
  private binMetaBuffer: BufferId | undefined;
  private indirectArgsBuffer: BufferId | undefined;
  private workBuffer: BufferId | undefined;
  private drawRowsBuffer: BufferId | undefined;
  private meshSlicesBuffer: BufferId | undefined;
  private binningUniformBuffer: BufferId | undefined;

  private binCapacity = 0;
  private pixelCapacity = 0;
  private drawRowCapacity = 0;
  private meshSliceCapacity = 0;

  private drawRowWordsScratch: Uint32Array | undefined;
  private drawRowBytesScratch: Uint8Array | undefined;
  private rowToObjectIdScratch: Uint32Array | undefined;
  private meshSliceBytesScratch: Uint8Array | undefined;
  private readonly binningUniformScratch = new Uint32Array(8);
  private readonly binningUniformBytesView = new Uint8Array(
    this.binningUniformScratch.buffer,
    this.binningUniformScratch.byteOffset,
    VISIBILITY_BINNING_UNIFORM_BYTES,
  );
  private readonly frustumScratch = new Float32Array(24);
  private readonly binTable = new VisibilityShadingBinTable();
  private readonly materialsByIdScratch = new Map<MaterialId, CachedMaterialRecord>();
  private readonly validatedMatScratch = new Map<number, ValidatedMaterialShadeRecord>();
  private readonly admittedMatSlotsScratch = new Set<number>();
  private readonly pendingShadeProgramsScratch = new Map<string, BuiltCompactShadeProgram>();
  private readonly pendingShadeSlotsScratch: PendingSurfaceShadeSlot[] = [];
  private readonly meshSliceByKeyScratch = new Map<string, number>();
  private readonly drawSubmeshSliceFastScratch = new Map<number, number>();
  private readonly drawMeshMatBinFastScratch = new Map<number, number>();
  private readonly meshSlicesScratch: VisibilityMeshSlice[] = [];
  private readonly queueBandsScratch: [number, number][] = [];
  private readonly customDeferredQueueScratch = new Set<number>();
  private readonly excludedNonDeferredQueueScratch = new Set<number>();
  private readonly binCommandScratch = new Map<number, PreparedVisibilityShadeCommand>();
  private readonly requiredStridesScratch = new Set<number>();
  private readonly bandBucketsScratch: number[][] = [];
  private readonly usedShaderIdsThisFrame = new Set<ShaderProgramId>();
  private readonly retiredBuffers: BufferId[] = [];
  private readonly retiredShaders: ShaderProgramId[] = [];
  private inBatch = false;
  private wgslBuildsThisFrame = 0;
  private totalWgslBuildCount = 0;

  private lastDiagnostics: VisibilityBufferFrameDiagnostics | undefined;
  private lastPlan: PreparedVisibilityViewPlan | undefined;
  private maxCachedPrograms: number;

  constructor(
    private readonly kernel: RenderKernelExecutionTarget,
    private readonly assets: KernelAssetApi,
    options?: { readonly maxCachedSurfaceShadePrograms?: number | undefined },
  ) {
    const cap = options?.maxCachedSurfaceShadePrograms;
    this.maxCachedPrograms =
      cap !== undefined && Number.isFinite(cap)
        ? Math.max(1, Math.trunc(cap))
        : MAX_CACHED_SURFACE_SHADE_PROGRAMS;
  }

  get maxCachedSurfaceShadePrograms(): number {
    return this.maxCachedPrograms;
  }

  setMaxCachedSurfaceShadePrograms(maxPrograms: number): void {
    this.maxCachedPrograms = Number.isFinite(maxPrograms)
      ? Math.max(1, Math.trunc(maxPrograms))
      : MAX_CACHED_SURFACE_SHADE_PROGRAMS;
    while (this.surfaceShadeCache.size > this.maxCachedPrograms) {
      const victimKey = this.findEvictableSurfaceShadeKey();
      if (victimKey === undefined) break;
      const evicted = this.surfaceShadeCache.get(victimKey);
      this.surfaceShadeCache.delete(victimKey);
      if (evicted !== undefined) this.retiredShaders.push(evicted.shaderId);
    }
  }

  get diagnostics(): VisibilityBufferFrameDiagnostics | undefined {
    return this.lastDiagnostics;
  }

  get currentPlan(): PreparedVisibilityViewPlan | undefined {
    return this.lastPlan;
  }

  get cachedSurfaceShadeProgramCount(): number {
    return this.surfaceShadeCache.size;
  }

  get pendingRetiredShaderCount(): number {
    return this.retiredShaders.length;
  }

  get cumulativeWgslBuildCount(): number {
    return this.totalWgslBuildCount;
  }

  hasWorkingGpuBuffers(): boolean {
    return (
      this.retiredBuffers.length > 0 ||
      this.countBuffer !== undefined ||
      this.cursorBuffer !== undefined ||
      this.stateBuffer !== undefined ||
      this.binMetaBuffer !== undefined ||
      this.indirectArgsBuffer !== undefined ||
      this.workBuffer !== undefined ||
      this.drawRowsBuffer !== undefined ||
      this.meshSlicesBuffer !== undefined ||
      this.binningUniformBuffer !== undefined
    );
  }

  hasRetainedState(): boolean {
    return (
      this.hasWorkingGpuBuffers() ||
      this.retiredShaders.length > 0 ||
      this.lastPlan !== undefined ||
      this.lastDiagnostics?.requested === true ||
      this.lastDiagnostics?.active === true
    );
  }

  prepareQueueSets(
    customDeferredList: readonly { readonly queue: number }[],
    customScreenShadowList: readonly { readonly queue: number }[],
    customGBufferList: readonly { readonly queue: number }[],
    hasForwardOnlyDeferred: boolean,
  ): {
    readonly customDeferredQueueSet: ReadonlySet<number>;
    readonly excludedNonDeferredQueueSet: ReadonlySet<number>;
  } {
    this.customDeferredQueueScratch.clear();
    for (const e of customDeferredList) this.customDeferredQueueScratch.add(e.queue);
    this.excludedNonDeferredQueueScratch.clear();
    for (const e of customScreenShadowList) this.excludedNonDeferredQueueScratch.add(e.queue);
    if (hasForwardOnlyDeferred) {
      for (const e of customGBufferList) {
        if (!this.customDeferredQueueScratch.has(e.queue)) {
          this.excludedNonDeferredQueueScratch.add(e.queue);
        }
      }
    }
    return {
      customDeferredQueueSet: this.customDeferredQueueScratch,
      excludedNonDeferredQueueSet: this.excludedNonDeferredQueueScratch,
    };
  }

  beginBatch(): void {
    this.flushRetiredBuffers();
    this.flushRetiredShaders();
    this.usedShaderIdsThisFrame.clear();
    this.inBatch = true;
  }

  endBatch(): void {
    this.inBatch = false;
    this.usedShaderIdsThisFrame.clear();
    this.flushRetiredBuffers();
  }

  private retireBuffer(id: BufferId | undefined): void {
    if (id === undefined) return;
    if (this.inBatch) this.retiredBuffers.push(id);
    else this.assets.destroyBuffer(id);
  }

  private flushRetiredBuffers(): void {
    for (const id of this.retiredBuffers) this.assets.destroyBuffer(id);
    this.retiredBuffers.length = 0;
  }

  private flushRetiredShaders(): void {
    for (const id of this.retiredShaders) this.assets.destroyShaderProgram(id);
    this.retiredShaders.length = 0;
  }

  releaseGpuBuffers(): void {
    this.flushRetiredBuffers();
    this.flushRetiredShaders();
    const all = [
      this.countBuffer,
      this.cursorBuffer,
      this.stateBuffer,
      this.binMetaBuffer,
      this.indirectArgsBuffer,
      this.workBuffer,
      this.drawRowsBuffer,
      this.meshSlicesBuffer,
      this.binningUniformBuffer,
    ];
    for (const b of all) {
      if (b !== undefined) this.assets.destroyBuffer(b);
    }
    this.clearBufferHandles();
  }

  private clearBufferHandles(): void {
    this.countBuffer = undefined;
    this.cursorBuffer = undefined;
    this.stateBuffer = undefined;
    this.binMetaBuffer = undefined;
    this.indirectArgsBuffer = undefined;
    this.workBuffer = undefined;
    this.drawRowsBuffer = undefined;
    this.meshSlicesBuffer = undefined;
    this.binningUniformBuffer = undefined;
    this.binCapacity = 0;
    this.pixelCapacity = 0;
    this.drawRowCapacity = 0;
    this.meshSliceCapacity = 0;
    this.lastPlan = undefined;
  }

  resetForRecovery(): void {
    this.primitiveRasterShaders.clear();
    this.manualRasterShader = undefined;
    this.clearShader = undefined;
    this.countShader = undefined;
    this.reserveShader = undefined;
    this.scatterShader = undefined;
    this.fixedShadeShaders.clear();
    this.surfaceShadeCache.clear();
    this.usedShaderIdsThisFrame.clear();
    this.retiredBuffers.length = 0;
    this.retiredShaders.length = 0;
    this.clearBufferHandles();
    this.inBatch = false;
  }

  dispose(): void {
    this.releaseGpuBuffers();
    for (const id of this.primitiveRasterShaders.values()) this.assets.destroyShaderProgram(id);
    this.primitiveRasterShaders.clear();
    for (const id of [
      this.manualRasterShader,
      this.clearShader,
      this.countShader,
      this.reserveShader,
      this.scatterShader,
    ]) {
      if (id !== undefined) this.assets.destroyShaderProgram(id);
    }
    this.manualRasterShader = undefined;
    this.clearShader = undefined;
    this.countShader = undefined;
    this.reserveShader = undefined;
    this.scatterShader = undefined;
    for (const id of this.fixedShadeShaders.values()) this.assets.destroyShaderProgram(id);
    this.fixedShadeShaders.clear();
    for (const entry of this.surfaceShadeCache.values()) {
      this.assets.destroyShaderProgram(entry.shaderId);
    }
    this.surfaceShadeCache.clear();
    this.usedShaderIdsThisFrame.clear();
  }

  private failPlan(
    input: VisibilityPrepareViewInput,
    actualLimits: VisibilityBufferActualLimits,
    stage: VisibilityBufferFailureStage | undefined,
    reason: string | undefined,
    detail: string | undefined,
    rejection?: VisibilityMaterialRejection,
    requiredLimits: VisibilityBufferRequiredLimits = emptyRequiredLimits(),
    trigger?: VisibilityBufferFallbackTrigger,
  ): PreparedVisibilityViewPlan {
    this.lastPlan = undefined;
    const selectedPipeline = input.deferredPath ? 'standard-deferred' : 'forward';
    const diagnostics: VisibilityBufferFrameDiagnostics = {
      view: input.viewName ?? 'main',
      requested: input.requested,
      active: false,
      selectedPipeline,
      shadeMode: input.shadeMode ?? 'surface',
      rasterMode: 'none',
      ...(stage !== undefined ? { firstFailingStage: stage } : {}),
      ...(reason !== undefined ? { reason } : {}),
      ...(detail !== undefined ? { detail } : {}),
      ...(rejection !== undefined ? { rejection } : {}),
      ...(trigger !== undefined ? { trigger } : {}),
      requiredLimits,
      actualLimits,
      drawRowCount: 0,
      meshSliceCount: 0,
      shaderProgramCount: 0,
      bindingComboCount: 0,
      pageComboCount: 0,
      finalBinCount: 0,
      wgslBuildCount: this.wgslBuildsThisFrame,
      peakMeshRetiringBytes: this.kernel.peakMeshRetiringBytes?.() ?? 0,
    };
    this.lastDiagnostics = diagnostics;
    const zero = 0 as BufferId;
    return {
      active: false,
      diagnostics,
      rasterMode: 'none',
      shadeMode: input.shadeMode ?? 'surface',
      viewOriginX: 0,
      viewOriginY: 0,
      viewWidth: input.width,
      viewHeight: input.height,
      rasterDraws: [],
      shadeCommands: [],
      clearShaderId: 0 as ShaderProgramId,
      countShaderId: 0 as ShaderProgramId,
      reserveShaderId: 0 as ShaderProgramId,
      scatterShaderId: 0 as ShaderProgramId,
      manualRasterShaderId: 0 as ShaderProgramId,
      resolvePrimitiveRasterShader: () => 0 as ShaderProgramId,
      binningUniformBuffer: zero,
      buffers: {
        width: input.width,
        height: input.height,
        binCount: 0,
        drawRowCount: 0,
        meshSliceCount: 0,
        countBuffer: zero,
        cursorBuffer: zero,
        stateBuffer: zero,
        binMetaBuffer: zero,
        indirectArgsBuffer: zero,
        workBuffer: zero,
        drawRowsBuffer: zero,
        meshSlicesBuffer: zero,
      },
    };
  }

  private checkViewLevelAdmission(
    input: VisibilityPrepareViewInput,
    actual: VisibilityBufferActualLimits,
  ): { reason: string; detail: string; rejection?: VisibilityMaterialRejection } | undefined {
    if (!input.deferredPath) {
      return {
        reason: 'not-deferred-path',
        detail: 'Visibility Buffer requires Standard Deferred',
      };
    }
    if (!actual.supportsCompute) {
      return { reason: 'compute-unsupported', detail: 'Backend does not support WebGPU compute' };
    }
    const viewRejection = classifyVisibilityViewEligibility({
      compactGbuffer: input.compactGbuffer,
      compactChannels: input.compactGbufferChannels,
      withTemporal: input.hasTemporalAttachment,
      sampleCount: input.sampleCount,
      viewCount: input.multiView ? 2 : 1,
      extraAttachmentCount:
        Number(input.hasSubsurfaceAttachment) + Number(input.hasVisibleSurfaceAttachment),
      deviceLimits: {
        maxStorageTexturesPerShaderStage: actual.storageTextures,
        maxStorageBuffersPerShaderStage: actual.storageBuffers,
        maxSampledTexturesPerShaderStage: actual.sampledTextures,
        maxSamplersPerShaderStage: actual.samplers,
        maxUniformBuffersPerShaderStage: actual.uniformBuffers,
      },
    });
    if (viewRejection !== undefined) {
      return {
        reason:
          viewRejection.code === 'extra-attachments-or-view-mode'
            ? viewRejection.source
            : viewRejection.code,
        detail: viewRejection.detail,
        rejection: viewRejection,
      };
    }
    return this.checkViewFeatureGates(input);
  }

  private checkViewFeatureGates(
    input: VisibilityPrepareViewInput,
  ): { reason: string; detail: string } | undefined {
    if (input.hasStencil) {
      return { reason: 'stencil-active', detail: 'Active stencil state requires standard GBuffer' };
    }
    if (input.velocityPrimedMainDepth) {
      return {
        reason: 'velocity-primed-depth',
        detail: 'Velocity-primed depth prepass requires standard GBuffer depth handoff',
      };
    }
    if (input.twoPhaseOcclusion) {
      return {
        reason: 'two-phase-occlusion',
        detail: 'Two-phase early/late occlusion retest requires standard GBuffer',
      };
    }
    if (input.hdrFormat !== 'rgba16float' && input.hdrFormat !== 'rgba32float') {
      return {
        reason: 'unsupported-hdr-storage-format',
        detail: `HDR format '${input.hdrFormat}' does not support write-only storage binding`,
      };
    }
    if (input.rowToObjectId === undefined) {
      return {
        reason: 'scene-rows-unavailable',
        detail: 'Backend does not expose committed scene row table',
      };
    }
    return undefined;
  }

  private getOrCompilePrimitiveRasterShader(
    vertexStrideBytes: number,
  ): ShaderProgramId | undefined {
    const stride = Math.max(12, vertexStrideBytes | 0);
    const cached = this.primitiveRasterShaders.get(stride);
    if (cached !== undefined) return cached;
    const reg = this.assets.registerShaderProgram({
      code: buildVisibilityRasterPrimitiveIndexWgsl(),
      vertexEntryPoint: 'vs_visibility',
      fragmentEntryPoint: 'fs_visibility',
      layoutFamilyId: 0,
      maxVertexStreamCount: 1,
      bindGroupLayouts: [VISIBILITY_RASTER_PRIMITIVE_INDEX_BGL],
      vertexBufferLayouts: [
        {
          arrayStride: stride,
          stepMode: 'vertex',
          attributes: [{ format: 'float32x3', offset: 0, shaderLocation: 0 }],
        },
      ],
      colorTargets: [
        { format: 'rg32uint', blendMode: 'none' },
        { format: 'r32uint', blendMode: 'none' },
      ],
      depthFormat: 'depth32float',
      label: `visibility-raster.primitive-index.s${stride}`,
    });
    if (!reg.ok) return undefined;
    this.primitiveRasterShaders.set(stride, reg.value);
    return reg.value;
  }

  private registerComputeShaderOnce(
    existing: ShaderProgramId | undefined,
    code: string,
    entryPoint: string,
    bgl: readonly KernelBindGroupLayoutEntry[],
    label: string,
  ): ShaderProgramId | undefined {
    if (existing !== undefined) return existing;
    const r = this.assets.registerShaderProgram({
      code,
      computeEntryPoint: entryPoint,
      layoutFamilyId: 0,
      bindGroupLayouts: [bgl],
      label,
    });
    return r.ok ? r.value : undefined;
  }

  private ensureCoreBinningShaders(needManualRaster: boolean): boolean {
    this.clearShader = this.registerComputeShaderOnce(
      this.clearShader,
      buildMaterialBinClearWgsl(),
      'cs_material_bin_clear',
      MATERIAL_BIN_CLEAR_BGL,
      'material-bin-clear',
    );
    this.countShader = this.registerComputeShaderOnce(
      this.countShader,
      buildMaterialBinCountWgsl(),
      'cs_material_bin_count',
      MATERIAL_BIN_COUNT_BGL,
      'material-bin-count',
    );
    this.reserveShader = this.registerComputeShaderOnce(
      this.reserveShader,
      buildMaterialBinReserveWgsl(),
      'cs_material_bin_reserve',
      MATERIAL_BIN_RESERVE_BGL,
      'material-bin-reserve',
    );
    this.scatterShader = this.registerComputeShaderOnce(
      this.scatterShader,
      buildMaterialBinScatterWgsl(),
      'cs_material_bin_scatter',
      MATERIAL_BIN_SCATTER_BGL,
      'material-bin-scatter',
    );
    if (
      this.clearShader === undefined ||
      this.countShader === undefined ||
      this.reserveShader === undefined ||
      this.scatterShader === undefined
    ) {
      return false;
    }
    if (needManualRaster && this.manualRasterShader === undefined) {
      const r = this.assets.registerShaderProgram({
        code: buildVisibilityRasterManualIndexWgsl(),
        vertexEntryPoint: 'vs_visibility_manual',
        fragmentEntryPoint: 'fs_visibility_manual',
        layoutFamilyId: 0,
        bindGroupLayouts: [VISIBILITY_RASTER_MANUAL_INDEX_BGL],
        vertexBufferLayouts: [],
        colorTargets: [
          { format: 'rg32uint', blendMode: 'none' },
          { format: 'r32uint', blendMode: 'none' },
        ],
        depthFormat: 'depth32float',
        label: 'visibility-raster.manual-index',
      });
      if (!r.ok) return false;
      this.manualRasterShader = r.value;
    }
    return true;
  }

  private getOrCompileFixedShadeShader(
    hdrFormat: CompactShadeHdrStorageFormat,
  ): ShaderProgramId | undefined {
    const cached = this.fixedShadeShaders.get(hdrFormat);
    if (cached !== undefined) return cached;
    const reg = this.assets.registerShaderProgram({
      code: buildFixedValueCompactShadeWgsl(hdrFormat),
      computeEntryPoint: 'cs_shade_fixed_compact_gbuffer',
      layoutFamilyId: 0,
      bindGroupLayouts: [buildFixedValueShadeBindGroupLayout(hdrFormat)],
      label: `shade-compact-gbuffer.fixed.${hdrFormat}`,
    });
    if (!reg.ok) return undefined;
    this.fixedShadeShaders.set(hdrFormat, reg.value);
    return reg.value;
  }

  private findEvictableSurfaceShadeKey(): string | undefined {
    for (const [key, entry] of this.surfaceShadeCache) {
      if (!this.usedShaderIdsThisFrame.has(entry.shaderId)) {
        return key;
      }
    }
    return undefined;
  }

  private countAvailableSurfaceShadeSlots(): number {
    let evictable = 0;
    for (const entry of this.surfaceShadeCache.values()) {
      if (!this.usedShaderIdsThisFrame.has(entry.shaderId)) evictable += 1;
    }
    return this.maxCachedPrograms - this.surfaceShadeCache.size + evictable;
  }

  private checkExtraMaterialLimits(
    baseLimits: VisibilityRequiredStageLimits,
    extraCustomBindings: readonly CompactShadeBindingEntry[],
    actualLimits: VisibilityBufferActualLimits,
    viewLimits: CompactShadeShaderBuildInput['view'],
  ):
    | { readonly ok: true; readonly reqSampled: number; readonly reqSamplers: number }
    | {
        readonly ok: false;
        readonly rejection: VisibilityMaterialRejection;
        readonly reason: string;
      } {
    const stageRej = checkStageResourceLimits(baseLimits, viewLimits?.deviceLimits);
    if (stageRej !== undefined) {
      return { ok: false, rejection: stageRej, reason: stageRej.code };
    }
    let extraTex = 0;
    let extraSmp = 0;
    for (const b of extraCustomBindings) {
      if (b.kind === 'material-texture') extraTex++;
      else if (b.kind === 'material-sampler') extraSmp++;
    }
    const reqSampled = baseLimits.sampledTextures + extraTex;
    const reqSamplers = baseLimits.samplers + extraSmp;
    if (reqSampled > actualLimits.sampledTextures || reqSamplers > actualLimits.samplers) {
      return {
        ok: false,
        reason: 'device-limits',
        rejection: {
          code: 'extra-attachments-or-view-mode',
          source: 'device-limits',
          detail: 'Material texture/sampler count exceeds compute stage device limits',
        },
      };
    }
    return { ok: true, reqSampled, reqSamplers };
  }

  private compileAndCacheSurfaceShadeProgram(
    cacheKey: string,
    program: BuiltCompactShadeProgram,
    extraCustomBindings: readonly CompactShadeBindingEntry[],
  ):
    | { readonly ok: true; readonly entry: CompiledShadeEntry }
    | { readonly ok: false; readonly reason: string; readonly detail: string } {
    let victimKey: string | undefined;
    if (this.surfaceShadeCache.size >= this.maxCachedPrograms) {
      victimKey = this.findEvictableSurfaceShadeKey();
      if (victimKey === undefined) {
        return {
          ok: false,
          reason: 'shade-program-cache-exhausted',
          detail: `Surface shade program cache exhausted: all ${this.maxCachedPrograms} cached compute programs are referenced in the current frame`,
        };
      }
    }
    const allBindings = [...program.bindings, ...extraCustomBindings];
    const bgl: KernelBindGroupLayoutEntry[] = allBindings.map(compactShadeBindingToLayoutEntry);
    const reg = this.assets.registerShaderProgram({
      code: program.wgsl,
      computeEntryPoint: program.entryPoint,
      layoutFamilyId: 0,
      bindGroupLayouts: [bgl],
      label: `shade-compact-gbuffer.t${program.tier}.${program.programKey.shadingModel}`,
    });
    if (!reg.ok) {
      return {
        ok: false,
        reason: 'compute-shader-registration-failed',
        detail: reg.error.message,
      };
    }
    if (victimKey !== undefined) {
      const evicted = this.surfaceShadeCache.get(victimKey);
      this.surfaceShadeCache.delete(victimKey);
      if (evicted !== undefined) this.retiredShaders.push(evicted.shaderId);
    }
    const baseMaterialBindings = program.bindings.filter(
      (b) => b.kind === 'material-texture' || b.kind === 'material-sampler',
    );
    const entry: CompiledShadeEntry = {
      shaderId: reg.value,
      version: this.nextShadeProgramVersion++,
      program,
      allMaterialBindings: [...baseMaterialBindings, ...extraCustomBindings],
    };
    this.surfaceShadeCache.set(cacheKey, entry);
    this.usedShaderIdsThisFrame.add(entry.shaderId);
    return { ok: true, entry };
  }

  private stageOrHitSurfaceShadeProgram(
    matSlotKey: number,
    buildInput: CompactShadeShaderBuildInput,
    extraCustomBindings: readonly CompactShadeBindingEntry[],
    actualLimits: VisibilityBufferActualLimits,
  ):
    | {
        readonly ok: true;
        readonly reqLimits: VisibilityRequiredStageLimits;
        readonly reqSampled: number;
        readonly reqSamplers: number;
      }
    | {
        readonly ok: false;
        readonly rejection?: VisibilityMaterialRejection;
        readonly reason: string;
        readonly detail: string;
      } {
    const cacheKey = deriveVisibilityCompactShadeStructuralKey(buildInput, extraCustomBindings);
    const cached = this.surfaceShadeCache.get(cacheKey);
    if (cached !== undefined) {
      const lim = this.checkExtraMaterialLimits(
        cached.program.requiredLimits,
        extraCustomBindings,
        actualLimits,
        buildInput.view,
      );
      if (!lim.ok) {
        return {
          ok: false,
          rejection: lim.rejection,
          reason: lim.reason,
          detail: lim.rejection.detail,
        };
      }
      this.surfaceShadeCache.delete(cacheKey);
      this.surfaceShadeCache.set(cacheKey, cached);
      this.usedShaderIdsThisFrame.add(cached.shaderId);
      this.validatedMatScratch.set(matSlotKey, {
        shaderId: cached.shaderId,
        programVersion: cached.version,
        derivativePolicy: cached.program.derivativePolicy,
        materialBindings: cached.allMaterialBindings,
      });
      return {
        ok: true,
        reqLimits: cached.program.requiredLimits,
        reqSampled: lim.reqSampled,
        reqSamplers: lim.reqSamplers,
      };
    }

    let program = this.pendingShadeProgramsScratch.get(cacheKey);
    if (program === undefined) {
      const built = buildVisibilityCompactShadeProgram(buildInput);
      if (!built.ok) {
        return {
          ok: false,
          rejection: built.rejection,
          reason: built.rejection.code,
          detail: built.rejection.detail,
        };
      }
      this.wgslBuildsThisFrame += 1;
      this.totalWgslBuildCount += 1;
      program = built.program;
      this.pendingShadeProgramsScratch.set(cacheKey, program);
    }

    const lim = this.checkExtraMaterialLimits(
      program.requiredLimits,
      extraCustomBindings,
      actualLimits,
      buildInput.view,
    );
    if (!lim.ok) {
      return {
        ok: false,
        rejection: lim.rejection,
        reason: lim.reason,
        detail: lim.rejection.detail,
      };
    }
    this.pendingShadeSlotsScratch.push({
      matSlotKey,
      cacheKey,
      program,
      extraCustomBindings,
    });
    return {
      ok: true,
      reqLimits: program.requiredLimits,
      reqSampled: lim.reqSampled,
      reqSamplers: lim.reqSamplers,
    };
  }

  private commitPendingSurfaceShadePrograms(): AdmissionFailure | undefined {
    if (this.pendingShadeSlotsScratch.length === 0) return undefined;
    const neededSlots = this.pendingShadeProgramsScratch.size;
    if (neededSlots > this.countAvailableSurfaceShadeSlots()) {
      return {
        stage: 'shader-compilation',
        reason: 'shade-program-cache-exhausted',
        detail: `Surface shade program cache exhausted: frame requires more than ${this.maxCachedPrograms} distinct compute programs`,
      };
    }
    for (let i = 0; i < this.pendingShadeSlotsScratch.length; i++) {
      const slot = this.pendingShadeSlotsScratch[i];
      if (slot === undefined) continue;
      let entry = this.surfaceShadeCache.get(slot.cacheKey);
      if (entry === undefined) {
        const compiled = this.compileAndCacheSurfaceShadeProgram(
          slot.cacheKey,
          slot.program,
          slot.extraCustomBindings,
        );
        if (!compiled.ok) {
          return {
            stage: 'shader-compilation',
            reason: compiled.reason,
            detail: compiled.detail,
          };
        }
        entry = compiled.entry;
      } else {
        this.usedShaderIdsThisFrame.add(entry.shaderId);
      }
      this.validatedMatScratch.set(slot.matSlotKey, {
        shaderId: entry.shaderId,
        programVersion: entry.version,
        derivativePolicy: entry.program.derivativePolicy,
        materialBindings: entry.allMaterialBindings,
      });
    }
    return undefined;
  }

  private ensureSingletonBinningBuffers(): boolean {
    if (this.stateBuffer === undefined) {
      const r = this.assets.createBuffer({
        size: 16,
        usage: GPU_USAGE_STORAGE_COPY_DST_SRC,
        label: 'visibility.bin-allocator-state',
      });
      if (!r.ok) return false;
      this.stateBuffer = r.value;
    }
    if (this.binningUniformBuffer === undefined) {
      const r = this.assets.createBuffer({
        size: VISIBILITY_BINNING_UNIFORM_BYTES,
        usage: GPU_USAGE_UNIFORM_COPY_DST,
        label: 'visibility.binning-uniform',
      });
      if (!r.ok) return false;
      this.binningUniformBuffer = r.value;
    }
    return true;
  }

  private ensurePerBinBuffers(needBins: number): boolean {
    if (
      this.countBuffer !== undefined &&
      this.cursorBuffer !== undefined &&
      this.binMetaBuffer !== undefined &&
      this.indirectArgsBuffer !== undefined &&
      this.binCapacity >= needBins
    ) {
      return true;
    }
    let cap = Math.max(16, this.binCapacity);
    while (cap < needBins) cap *= 2;
    const c1 = this.assets.createBuffer({
      size: cap * 4,
      usage: GPU_USAGE_STORAGE_COPY_DST_SRC,
      label: 'visibility.bin-counts',
    });
    const c2 = this.assets.createBuffer({
      size: cap * 4,
      usage: GPU_USAGE_STORAGE_COPY_DST_SRC,
      label: 'visibility.bin-cursors',
    });
    const meta = this.assets.createBuffer({
      size: cap * VISIBILITY_BIN_META_BYTES,
      usage: GPU_USAGE_STORAGE_COPY_DST_SRC,
      label: 'visibility.bin-meta',
    });
    const args = this.assets.createBuffer({
      size: cap * VISIBILITY_INDIRECT_ARGS_STRIDE_BYTES,
      usage: GPU_USAGE_STORAGE_INDIRECT_COPY_DST_SRC,
      label: 'visibility.bin-indirect-args',
    });
    if (!c1.ok || !c2.ok || !meta.ok || !args.ok) {
      for (const r of [c1, c2, meta, args]) {
        if (r.ok) this.assets.destroyBuffer(r.value);
      }
      return false;
    }
    this.retireBuffer(this.countBuffer);
    this.retireBuffer(this.cursorBuffer);
    this.retireBuffer(this.binMetaBuffer);
    this.retireBuffer(this.indirectArgsBuffer);
    this.countBuffer = c1.value;
    this.cursorBuffer = c2.value;
    this.binMetaBuffer = meta.value;
    this.indirectArgsBuffer = args.value;
    this.binCapacity = cap;
    return true;
  }

  private ensureGeometryWorkBuffers(
    needPixels: number,
    needDraws: number,
    needSlices: number,
  ): boolean {
    if (this.workBuffer === undefined || this.pixelCapacity < needPixels) {
      const cap = Math.max(64, needPixels);
      const r = this.assets.createBuffer({
        size: cap * 4,
        usage: GPU_USAGE_STORAGE_COPY_DST_SRC,
        label: 'visibility.work-items',
      });
      if (!r.ok) return false;
      this.retireBuffer(this.workBuffer);
      this.workBuffer = r.value;
      this.pixelCapacity = cap;
    }
    if (this.drawRowsBuffer === undefined || this.drawRowCapacity < needDraws) {
      let cap = Math.max(64, this.drawRowCapacity);
      while (cap < needDraws) cap *= 2;
      const r = this.assets.createBuffer({
        size: cap * VISIBILITY_DRAW_ROW_BYTES,
        usage: GPU_USAGE_STORAGE_COPY_DST_SRC,
        label: 'visibility.draw-rows',
      });
      if (!r.ok) return false;
      this.retireBuffer(this.drawRowsBuffer);
      this.drawRowsBuffer = r.value;
      this.drawRowCapacity = cap;
    }
    if (this.meshSlicesBuffer === undefined || this.meshSliceCapacity < needSlices) {
      let cap = Math.max(32, this.meshSliceCapacity);
      while (cap < needSlices) cap *= 2;
      const r = this.assets.createBuffer({
        size: cap * VISIBILITY_MESH_SLICE_BYTES,
        usage: GPU_USAGE_STORAGE_COPY_DST_SRC,
        label: 'visibility.mesh-slices',
      });
      if (!r.ok) return false;
      this.retireBuffer(this.meshSlicesBuffer);
      this.meshSlicesBuffer = r.value;
      this.meshSliceCapacity = cap;
    }
    return true;
  }

  private ensureGpuBuffers(
    pixelCount: number,
    binCount: number,
    drawRowCount: number,
    meshSliceCount: number,
  ): boolean {
    return (
      this.ensureSingletonBinningBuffers() &&
      this.ensurePerBinBuffers(Math.max(1, binCount)) &&
      this.ensureGeometryWorkBuffers(
        Math.max(1, pixelCount),
        Math.max(1, drawRowCount),
        Math.max(1, meshSliceCount),
      )
    );
  }

  private snapshotSceneRowToObjectId(rawRowView: ArrayLike<number>): Uint32Array {
    const rowCount = rawRowView.length;
    if (this.rowToObjectIdScratch === undefined || this.rowToObjectIdScratch.length < rowCount) {
      this.rowToObjectIdScratch = new Uint32Array(Math.max(256, rowCount * 2));
    }
    const dst = this.rowToObjectIdScratch;
    for (let i = 0; i < rowCount; i++) {
      dst[i] = rawRowView[i] ?? 0;
    }
    return dst;
  }

  private ensureDrawRowScratchCapacity(drawCount: number): Uint32Array {
    const neededWords = Math.max(1, drawCount) * VISIBILITY_DRAW_ROW_WORDS;
    if (this.drawRowWordsScratch === undefined) {
      this.drawRowWordsScratch = new Uint32Array(
        Math.max(256 * VISIBILITY_DRAW_ROW_WORDS, neededWords),
      );
      this.drawRowBytesScratch = new Uint8Array(
        this.drawRowWordsScratch.buffer,
        this.drawRowWordsScratch.byteOffset,
        this.drawRowWordsScratch.byteLength,
      );
    } else if (this.drawRowWordsScratch.length < neededWords) {
      const grown = new Uint32Array(Math.max(this.drawRowWordsScratch.length * 2, neededWords));
      grown.set(this.drawRowWordsScratch);
      this.drawRowWordsScratch = grown;
      this.drawRowBytesScratch = new Uint8Array(grown.buffer, grown.byteOffset, grown.byteLength);
    }
    return this.drawRowWordsScratch;
  }

  private ensureMeshSliceScratchCapacity(sliceCount: number): Uint8Array {
    const neededBytes = Math.max(1, sliceCount) * VISIBILITY_MESH_SLICE_BYTES;
    if (
      this.meshSliceBytesScratch === undefined ||
      this.meshSliceBytesScratch.byteLength < neededBytes
    ) {
      this.meshSliceBytesScratch = new Uint8Array(
        Math.max(64 * VISIBILITY_MESH_SLICE_BYTES, neededBytes * 2),
      );
    }
    return this.meshSliceBytesScratch;
  }

  private admitAndValidateMaterial(
    matSlotKey: number,
    mat: CachedMaterialRecord,
    subIndexed: boolean,
    shadeMode: VisibilityBufferShadeMode,
    hdrStorageFormat: CompactShadeHdrStorageFormat,
    customShaders: ReadonlyMap<KernelResourceKey, CachedCustomShaderRecord>,
    actualLimits: VisibilityBufferActualLimits,
    peakReqStage: { value: VisibilityRequiredStageLimits },
  ): AdmissionFailure | undefined {
    if (shadeMode === 'fixed-value') {
      const fixedId = this.getOrCompileFixedShadeShader(hdrStorageFormat);
      if (fixedId === undefined) {
        return {
          stage: 'shader-compilation',
          reason: 'fixed-shade-compile-failed',
          detail: 'Failed to compile fixed-value Compact GBuffer shader',
        };
      }
      this.validatedMatScratch.set(matSlotKey, {
        shaderId: fixedId,
        programVersion: 1,
        derivativePolicy: 'analytic-pixel',
        materialBindings: [],
      });
      return undefined;
    }

    const { input: buildIn, extraCustomBindings } = buildMaterialEligibilityInput(
      mat,
      subIndexed,
      hdrStorageFormat,
      customShaders,
      actualLimits,
      this.assets.supportsSplitVertexStreams === true,
    );
    const staged = this.stageOrHitSurfaceShadeProgram(
      matSlotKey,
      buildIn,
      extraCustomBindings,
      actualLimits,
    );
    if (!staged.ok) {
      return {
        stage: staged.rejection !== undefined ? 'material-eligibility' : 'shader-compilation',
        reason: staged.reason,
        detail: staged.detail,
        rejection: staged.rejection,
      };
    }
    const reqLimits = staged.reqLimits;
    const cur = peakReqStage.value;
    peakReqStage.value = {
      storageTextures: Math.max(cur.storageTextures, reqLimits.storageTextures),
      storageBuffers: Math.max(cur.storageBuffers, reqLimits.storageBuffers),
      sampledTextures: Math.max(cur.sampledTextures, staged.reqSampled),
      samplers: Math.max(cur.samplers, staged.reqSamplers),
      uniformBuffers: Math.max(cur.uniformBuffers, reqLimits.uniformBuffers),
    };
    return undefined;
  }

  private isRowEligibleDeferredCandidate(
    input: VisibilityPrepareViewInput,
    obj: DirectRowIndirectObjectInfo,
  ): boolean {
    if ((obj.objFlags & OBJ_FLAG_VISIBLE) === 0 || (obj.objFlags & OBJ_FLAG_TRANSPARENT) !== 0) {
      return false;
    }
    if ((obj.layerMask & input.layerMask) === 0) return false;
    return isQueueParticipatingInDeferredGbuffer(
      obj.queue,
      input.hasForwardOnlyDeferred,
      input.customDeferredQueueSet,
      input.excludedNonDeferredQueueSet,
    );
  }

  private validateParticipatingSceneRow(
    input: VisibilityPrepareViewInput,
    sceneRow: number,
    objectId: number,
    obj: DirectRowIndirectObjectInfo,
    shadeMode: VisibilityBufferShadeMode,
    hdrStorageFormat: CompactShadeHdrStorageFormat,
    actualLimits: VisibilityBufferActualLimits,
    peakReqStage: { value: VisibilityRequiredStageLimits },
    forceIndexed = false,
  ): AdmissionFailure | undefined {
    const trigger: VisibilityBufferFallbackTrigger = {
      objectId,
      sceneRow,
      meshId: obj.meshId,
      submeshIndex: obj.submeshStart,
      materialId: obj.materialId,
    };
    const mesh = input.meshesById.get(obj.meshId);
    const mat = this.materialsByIdScratch.get(obj.materialId);
    const matMeta = input.materialMetaById.get(obj.materialId);
    if (mesh === undefined || mat === undefined || matMeta === undefined) {
      return {
        stage: 'draw-admission',
        reason: 'missing-mesh-or-material-record',
        detail: `Scene row ${sceneRow} references an unresolved mesh or material handle`,
        trigger,
      };
    }
    const sub = mesh.submeshes[obj.submeshStart];
    const subIndexed =
      forceIndexed || (mesh.indexCount > 0 && (sub !== undefined ? sub.indexCount > 0 : true));
    const fail =
      checkDrawMeshAdmission(obj, mesh, subIndexed) ?? checkDrawStateAdmission(obj, mat, matMeta);
    if (fail !== undefined) return { ...fail, trigger };

    const matSlotKey = obj.materialId * 2 + (subIndexed ? 1 : 0);
    if (!this.admittedMatSlotsScratch.has(matSlotKey)) {
      this.admittedMatSlotsScratch.add(matSlotKey);
      const matFail = this.admitAndValidateMaterial(
        matSlotKey,
        mat,
        subIndexed,
        shadeMode,
        hdrStorageFormat,
        input.customShaders,
        actualLimits,
        peakReqStage,
      );
      if (matFail !== undefined) return { ...matFail, trigger };
    }
    return undefined;
  }

  private admitSceneRowsAndBucketByBand(
    input: VisibilityPrepareViewInput,
    rowToObjectId: Uint32Array,
    rowCount: number,
    bands: readonly (readonly [number, number])[],
    shadeMode: VisibilityBufferShadeMode,
    hdrStorageFormat: CompactShadeHdrStorageFormat,
    actualLimits: VisibilityBufferActualLimits,
    peakReqStage: { value: VisibilityRequiredStageLimits },
  ): AdmissionFailure | undefined {
    for (let b = 0; b < bands.length; b++) {
      const bucket = this.bandBucketsScratch[b];
      if (bucket !== undefined) bucket.length = 0;
      else this.bandBucketsScratch[b] = [];
    }

    for (let sceneRow = 0; sceneRow < rowCount; sceneRow++) {
      const objectId = rowToObjectId[sceneRow];
      if (!objectId) continue;
      const obj = input.resolveObject(objectId);
      if (obj === undefined || !this.isRowEligibleDeferredCandidate(input, obj)) continue;

      const fail = this.validateParticipatingSceneRow(
        input,
        sceneRow,
        objectId,
        obj,
        shadeMode,
        hdrStorageFormat,
        actualLimits,
        peakReqStage,
      );
      if (fail !== undefined) return fail;

      const bandIdx = findQueueBandIndex(bands, obj.queue);
      if (bandIdx < 0) continue;
      const visible =
        (obj.objFlags & OBJ_FLAG_FRUSTUM_CULLED) === 0 ||
        worldAabbIntersectsFrustum(
          obj.world,
          obj.offset,
          obj.localBoundsMin,
          obj.localBoundsMax,
          this.frustumScratch,
        );
      if (visible) (this.bandBucketsScratch[bandIdx] as number[]).push(sceneRow);
    }
    return undefined;
  }

  private emitBucketedRasterDraws(
    input: VisibilityPrepareViewInput,
    rowToObjectId: Uint32Array,
    bandCount: number,
    vp: ResolvedViewportRect,
    rasterMode: VisibilityBufferRasterMode,
    hdrStorageFormat: CompactShadeHdrStorageFormat,
  ): {
    readonly rasterDraws: PreparedVisibilityRasterDraw[];
    readonly meshSlices: VisibilityMeshSlice[];
  } {
    this.binTable.clear();
    this.meshSliceByKeyScratch.clear();
    this.drawSubmeshSliceFastScratch.clear();
    this.drawMeshMatBinFastScratch.clear();
    this.binCommandScratch.clear();
    this.requiredStridesScratch.clear();
    const meshSlices = this.meshSlicesScratch;
    meshSlices.length = 0;
    const rasterDraws: PreparedVisibilityRasterDraw[] = [];

    for (let b = 0; b < bandCount; b++) {
      const bucket = this.bandBucketsScratch[b];
      if (bucket === undefined) continue;
      for (let idx = 0; idx < bucket.length; idx++) {
        const sceneRow = bucket[idx] as number;
        const obj = input.resolveObject(rowToObjectId[sceneRow] as number);
        if (obj === undefined) continue;
        this.appendSingleRasterDraw(
          input,
          sceneRow,
          obj,
          vp,
          rasterMode,
          hdrStorageFormat,
          meshSlices,
          rasterDraws,
        );
      }
    }
    this.appendClusterLodRasterDraws(
      input,
      vp,
      rasterMode,
      hdrStorageFormat,
      meshSlices,
      rasterDraws,
    );
    return { rasterDraws, meshSlices };
  }

  private admitClusterLodPlanRows(
    input: VisibilityPrepareViewInput,
    shadeMode: VisibilityBufferShadeMode,
    hdrStorageFormat: CompactShadeHdrStorageFormat,
    actualLimits: VisibilityBufferActualLimits,
    peakReqStage: { value: VisibilityRequiredStageLimits },
  ): AdmissionFailure | undefined {
    const clPlan = input.clusterLodPlan;
    if (clPlan?.active !== true) return undefined;
    for (let i = 0; i < clPlan.draws.length; i++) {
      const clDraw = clPlan.draws[i];
      if (clDraw === undefined || clDraw.fallbackOnly === true) continue;
      const obj = input.resolveObject(clDraw.objectId);
      if (obj === undefined) continue;
      const fail = this.validateParticipatingSceneRow(
        input,
        clDraw.sceneRow,
        clDraw.objectId,
        obj,
        shadeMode,
        hdrStorageFormat,
        actualLimits,
        peakReqStage,
        true,
      );
      if (fail !== undefined) return fail;
    }
    return undefined;
  }

  private appendClusterLodRasterDraws(
    input: VisibilityPrepareViewInput,
    vp: ResolvedViewportRect,
    rasterMode: VisibilityBufferRasterMode,
    hdrStorageFormat: CompactShadeHdrStorageFormat,
    meshSlices: VisibilityMeshSlice[],
    rasterDraws: PreparedVisibilityRasterDraw[],
  ): void {
    const clPlan = input.clusterLodPlan;
    if (clPlan?.active !== true) return;
    for (let passPhase = 0; passPhase < 2; passPhase++) {
      const isFallbackPhase = passPhase === 1;
      for (let i = 0; i < clPlan.draws.length; i++) {
        const clDraw = clPlan.draws[i];
        if (clDraw === undefined || clDraw.fallbackOnly === true) continue;
        this.appendSingleClusterLodPhaseDraw(
          input,
          clDraw,
          isFallbackPhase,
          vp,
          rasterMode,
          hdrStorageFormat,
          meshSlices,
          rasterDraws,
        );
      }
    }
  }

  private appendSingleClusterLodPhaseDraw(
    input: VisibilityPrepareViewInput,
    clDraw: ClusterLodPreparedInstanceDraw,
    isFallbackPhase: boolean,
    vp: ResolvedViewportRect,
    rasterMode: VisibilityBufferRasterMode,
    hdrStorageFormat: CompactShadeHdrStorageFormat,
    meshSlices: VisibilityMeshSlice[],
    rasterDraws: PreparedVisibilityRasterDraw[],
  ): void {
    const obj = input.resolveObject(clDraw.objectId);
    const mesh = input.meshesById.get(clDraw.meshId);
    const mat = this.materialsByIdScratch.get(clDraw.materialId);
    const matMeta = input.materialMetaById.get(clDraw.materialId);
    if (obj === undefined || mesh === undefined || mat === undefined || matMeta === undefined) {
      return;
    }
    const compiledMat = this.validatedMatScratch.get(obj.materialId * 2 + 1);
    if (compiledMat === undefined) return;

    const rawIb = isFallbackPhase ? clDraw.fallbackIndexBuffer : clDraw.selectedIndexBuffer;
    const idxCap = isFallbackPhase ? clDraw.fallbackIndexCount : clDraw.outputCapacity;
    const firstIdx = isFallbackPhase ? (clDraw.fallbackFirstIndex ?? 0) : clDraw.selectedFirstIndex;
    const indirectOff = isFallbackPhase
      ? clDraw.fallbackDrawByteOffset
      : clDraw.selectedDrawByteOffset;
    if (rawIb === 0 || idxCap < 3) return;

    const strideBytes = mesh.vertexStrideBytes ?? 48;
    const rasterVb0StrideBytes =
      mesh.hasSplitStreams === true ? (mesh.vertexStreams?.[0]?.arrayStride ?? 12) : strideBytes;
    const rasterBits = normalizeVisibilityRasterStateBits(matMeta.renderStateBits);
    const frontFace: 'ccw' | 'cw' = (rasterBits & RENDER_STATE_FRONT_FACE_CW) !== 0 ? 'cw' : 'ccw';

    const meshSliceIdx = meshSlices.length;
    meshSlices.push({
      vertexByteBase: 0,
      vertexStride: strideBytes,
      vertexCount: mesh.vertexCount,
      indexByteBase: firstIdx * 4,
      indexCount: idxCap,
      indexKind: VISIBILITY_INDEX_KIND_UINT32,
      baseVertex: 0,
      layoutId: detectSplitLayoutId(mesh),
    });
    const binIndex = this.binTable.getOrAssign(
      buildShadingBinKeyForDraw(obj, mat, compiledMat, true, frontFace, hdrStorageFormat, rawIb),
    );
    if (!this.binCommandScratch.has(binIndex)) {
      this.binCommandScratch.set(binIndex, {
        binIndex,
        shaderId: compiledMat.shaderId,
        materialId: obj.materialId,
        meshId: obj.meshId,
        rawIndexBufferId: rawIb,
        includeIndexBuffer: true,
        frontFace,
        hdrStorageFormat,
        materialBindings: compiledMat.materialBindings,
        shadeUniformBytes: packVisibilityShadeUniform({
          binIndex,
          workWidth: vp.width,
          viewportOriginX: vp.originX,
          viewportOriginY: vp.originY,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
          frontFace,
        }),
      });
    }
    const drawRowIndex = rasterDraws.length;
    const drawWords = this.ensureDrawRowScratchCapacity(drawRowIndex + 1);
    packVisibilityDrawRow(drawWords, drawRowIndex * VISIBILITY_DRAW_ROW_WORDS, {
      bin: binIndex,
      meshSlice: meshSliceIdx,
      instanceRow: clDraw.sceneRow,
      materialRow: obj.materialId,
    });
    rasterDraws.push({
      drawRowIndex,
      instanceRow: clDraw.sceneRow,
      binIndex,
      meshId: obj.meshId,
      vertexStrideBytes: rasterVb0StrideBytes,
      hasSplitStreams: mesh.hasSplitStreams === true,
      isUint32Index: true,
      indexKind: VISIBILITY_INDEX_KIND_UINT32,
      indexCount: idxCap,
      firstIndex: firstIdx,
      baseVertex: 0,
      firstVertex: 0,
      vertexCount: mesh.vertexCount,
      renderStateBits: rasterBits,
      rawIndexBufferId: rawIb,
      indirectBuffer: clDraw.drawPairBuffer,
      indirectByteOffset: indirectOff,
    });
    if (rasterMode === 'primitive-index') {
      this.requiredStridesScratch.add(rasterVb0StrideBytes);
    }
  }

  private resolveOrInsertMeshSlice(
    meshId: MeshId,
    mesh: CachedMeshRecord,
    isIndexed: boolean,
    rawIndexCount: number,
    firstIndex: number,
    baseVertex: number,
    firstVertex: number,
    subVertexCount: number,
    indexKind: VisibilityIndexKind,
    strideBytes: number,
    meshSlices: VisibilityMeshSlice[],
  ): number {
    const layoutId = detectSplitLayoutId(mesh);
    const sliceVertexByteBase = isIndexed ? 0 : firstVertex * strideBytes;
    const sliceVertexCount = isIndexed ? mesh.vertexCount : subVertexCount;
    const indexElemBytes = mesh.isUint32Index ? 4 : 2;
    const sliceIndexByteBase = isIndexed ? firstIndex * indexElemBytes : 0;
    const effIndexCount = isIndexed ? rawIndexCount : 0;
    const effBaseVertex = isIndexed ? baseVertex : 0;
    const sliceKey = `${meshId}:${mesh.revision ?? 1}:${sliceVertexByteBase}:${strideBytes}:${sliceVertexCount}:${sliceIndexByteBase}:${effIndexCount}:${indexKind}:${effBaseVertex}:${layoutId}`;
    const existing = this.meshSliceByKeyScratch.get(sliceKey);
    if (existing !== undefined) return existing;
    const idx = meshSlices.length;
    meshSlices.push({
      vertexByteBase: sliceVertexByteBase,
      vertexStride: strideBytes,
      vertexCount: sliceVertexCount,
      indexByteBase: sliceIndexByteBase,
      indexCount: effIndexCount,
      indexKind,
      baseVertex: effBaseVertex,
      layoutId,
    });
    this.meshSliceByKeyScratch.set(sliceKey, idx);
    return idx;
  }

  private resolveDrawSubmeshRange(mesh: CachedMeshRecord, submeshStart: number) {
    const sub = mesh.submeshes[submeshStart];
    const rawIndexCount = sub !== undefined ? sub.indexCount : mesh.indexCount;
    const subVertexCount = sub !== undefined ? sub.vertexCount : mesh.vertexCount;
    const isIndexed = mesh.indexCount > 0 && rawIndexCount > 0;
    const indexKind: VisibilityIndexKind = !isIndexed
      ? VISIBILITY_INDEX_KIND_NONE
      : mesh.isUint32Index
        ? VISIBILITY_INDEX_KIND_UINT32
        : VISIBILITY_INDEX_KIND_UINT16;
    const strideBytes = mesh.vertexStrideBytes ?? 48;
    const rasterVb0StrideBytes =
      mesh.hasSplitStreams === true ? (mesh.vertexStreams?.[0]?.arrayStride ?? 12) : strideBytes;
    return {
      rawIndexCount,
      firstIndex: sub?.firstIndex ?? 0,
      baseVertex: sub?.baseVertex ?? 0,
      firstVertex: sub?.firstVertex ?? 0,
      subVertexCount,
      isIndexed,
      elemCount: isIndexed ? rawIndexCount : subVertexCount,
      indexKind,
      strideBytes,
      rasterVb0StrideBytes,
    };
  }

  private resolveFastMeshSliceForDraw(
    obj: DirectRowIndirectObjectInfo,
    mesh: CachedMeshRecord,
    rng: ReturnType<VisibilityBufferController['resolveDrawSubmeshRange']>,
    meshSlices: VisibilityMeshSlice[],
  ): number {
    const canFastSlice = obj.submeshStart >= 0 && obj.submeshStart < 1024;
    const fastSliceKey = canFastSlice ? obj.meshId * 1024 + obj.submeshStart : -1;
    if (canFastSlice) {
      const hit = this.drawSubmeshSliceFastScratch.get(fastSliceKey);
      if (hit !== undefined) return hit;
    }
    const idx = this.resolveOrInsertMeshSlice(
      obj.meshId,
      mesh,
      rng.isIndexed,
      rng.rawIndexCount,
      rng.firstIndex,
      rng.baseVertex,
      rng.firstVertex,
      rng.subVertexCount,
      rng.indexKind,
      rng.strideBytes,
      meshSlices,
    );
    if (canFastSlice) this.drawSubmeshSliceFastScratch.set(fastSliceKey, idx);
    return idx;
  }

  private resolveFastBinIndexForDraw(
    obj: DirectRowIndirectObjectInfo,
    mat: CachedMaterialRecord,
    compiledMat: ValidatedMaterialShadeRecord,
    isIndexed: boolean,
    frontFace: 'ccw' | 'cw',
    hdrStorageFormat: CompactShadeHdrStorageFormat,
  ): number {
    const canFastBin = obj.materialId >= 0 && obj.materialId < 1_048_576;
    const fastBinKey = canFastBin
      ? (obj.meshId * 2 + (isIndexed ? 1 : 0)) * 1_048_576 + obj.materialId
      : -1;
    if (canFastBin) {
      const hit = this.drawMeshMatBinFastScratch.get(fastBinKey);
      if (hit !== undefined) {
        this.binTable.incrementDrawCount(hit);
        return hit;
      }
    }
    const binIndex = this.binTable.getOrAssign(
      buildShadingBinKeyForDraw(obj, mat, compiledMat, isIndexed, frontFace, hdrStorageFormat),
    );
    if (canFastBin) this.drawMeshMatBinFastScratch.set(fastBinKey, binIndex);
    return binIndex;
  }

  private appendSingleRasterDraw(
    input: VisibilityPrepareViewInput,
    sceneRow: number,
    obj: DirectRowIndirectObjectInfo,
    vp: ResolvedViewportRect,
    rasterMode: VisibilityBufferRasterMode,
    hdrStorageFormat: CompactShadeHdrStorageFormat,
    meshSlices: VisibilityMeshSlice[],
    rasterDraws: PreparedVisibilityRasterDraw[],
  ): void {
    const mesh = input.meshesById.get(obj.meshId) as CachedMeshRecord;
    const mat = this.materialsByIdScratch.get(obj.materialId) as CachedMaterialRecord;
    const matMeta = input.materialMetaById.get(obj.materialId) as DirectRowIndirectMaterialMeta;
    const rng = this.resolveDrawSubmeshRange(mesh, obj.submeshStart);
    if (rng.elemCount < 3) return;

    const matCacheKey = obj.materialId * 2 + (rng.isIndexed ? 1 : 0);
    const compiledMat = this.validatedMatScratch.get(matCacheKey);
    if (compiledMat === undefined) return;

    const meshSliceIdx = this.resolveFastMeshSliceForDraw(obj, mesh, rng, meshSlices);
    const rasterBits = normalizeVisibilityRasterStateBits(matMeta.renderStateBits);
    const frontFace: 'ccw' | 'cw' = (rasterBits & RENDER_STATE_FRONT_FACE_CW) !== 0 ? 'cw' : 'ccw';
    const binIndex = this.resolveFastBinIndexForDraw(
      obj,
      mat,
      compiledMat,
      rng.isIndexed,
      frontFace,
      hdrStorageFormat,
    );
    if (!this.binCommandScratch.has(binIndex)) {
      this.binCommandScratch.set(binIndex, {
        binIndex,
        shaderId: compiledMat.shaderId,
        materialId: obj.materialId,
        meshId: obj.meshId,
        includeIndexBuffer: rng.isIndexed,
        frontFace,
        hdrStorageFormat,
        materialBindings: compiledMat.materialBindings,
        shadeUniformBytes: packVisibilityShadeUniform({
          binIndex,
          workWidth: vp.width,
          viewportOriginX: vp.originX,
          viewportOriginY: vp.originY,
          viewportWidth: vp.width,
          viewportHeight: vp.height,
          frontFace,
        }),
      });
    }

    const drawRowIndex = rasterDraws.length;
    const drawWords = this.ensureDrawRowScratchCapacity(drawRowIndex + 1);
    packVisibilityDrawRow(drawWords, drawRowIndex * VISIBILITY_DRAW_ROW_WORDS, {
      bin: binIndex,
      meshSlice: meshSliceIdx,
      instanceRow: sceneRow,
      materialRow: obj.materialId,
    });
    rasterDraws.push({
      drawRowIndex,
      instanceRow: sceneRow,
      binIndex,
      meshId: obj.meshId,
      vertexStrideBytes: rng.rasterVb0StrideBytes,
      hasSplitStreams: mesh.hasSplitStreams === true,
      isUint32Index: mesh.isUint32Index,
      indexKind: rng.indexKind,
      indexCount: rng.isIndexed ? rng.rawIndexCount : 0,
      firstIndex: rng.firstIndex,
      baseVertex: rng.baseVertex,
      firstVertex: rng.firstVertex,
      vertexCount: rng.subVertexCount,
      renderStateBits: rasterBits,
    });
    if (rasterMode === 'primitive-index') {
      this.requiredStridesScratch.add(rng.rasterVb0StrideBytes);
    }
  }

  private uploadPreparedViewTables(
    vp: ResolvedViewportRect,
    binCount: number,
    pixelCount: number,
    maxWorkgroupsPerDim: number,
    rasterDraws: readonly PreparedVisibilityRasterDraw[],
    meshSlices: readonly VisibilityMeshSlice[],
  ): void {
    if (rasterDraws.length > 0) {
      this.ensureDrawRowScratchCapacity(rasterDraws.length);
      const drawBytes = this.drawRowBytesScratch as Uint8Array;
      this.assets.writeBuffer(
        this.drawRowsBuffer as BufferId,
        0,
        drawBytes.subarray(0, rasterDraws.length * VISIBILITY_DRAW_ROW_BYTES),
      );
    }
    if (meshSlices.length > 0) {
      const sliceBytes = this.ensureMeshSliceScratchCapacity(meshSlices.length);
      for (let i = 0; i < meshSlices.length; i++) {
        const s = meshSlices[i];
        if (s !== undefined)
          packVisibilityMeshSlice(sliceBytes, i * VISIBILITY_MESH_SLICE_BYTES, s);
      }
      this.assets.writeBuffer(
        this.meshSlicesBuffer as BufferId,
        0,
        sliceBytes.subarray(0, meshSlices.length * VISIBILITY_MESH_SLICE_BYTES),
      );
    }
    packVisibilityBinningUniform(
      {
        viewOriginX: vp.originX,
        viewOriginY: vp.originY,
        viewWidth: vp.width,
        viewHeight: vp.height,
        binCount,
        maxWorkgroupsPerDim,
        totalPixels: pixelCount,
      },
      this.binningUniformScratch,
    );
    this.assets.writeBuffer(this.binningUniformBuffer as BufferId, 0, this.binningUniformBytesView);
  }

  private compileRasterShadersAndBuffers(
    rasterMode: VisibilityBufferRasterMode,
    pixelCount: number,
    binCount: number,
    drawCount: number,
    sliceCount: number,
  ): AdmissionFailure | undefined {
    if (!this.ensureCoreBinningShaders(rasterMode === 'manual-index' && drawCount > 0)) {
      return {
        stage: 'shader-compilation',
        reason: 'binning-shader-compile-failed',
        detail: 'Failed to compile Visibility Buffer binning or manual-index shader',
      };
    }
    if (rasterMode === 'primitive-index' && drawCount > 0) {
      for (const stride of this.requiredStridesScratch) {
        if (this.getOrCompilePrimitiveRasterShader(stride) === undefined) {
          return {
            stage: 'shader-compilation',
            reason: 'primitive-raster-compile-failed',
            detail: `Failed to compile primitive-index visibility raster shader (stride=${stride})`,
          };
        }
      }
    }
    if (!this.ensureGpuBuffers(pixelCount, binCount, drawCount, sliceCount)) {
      return {
        stage: 'capacity-validation',
        reason: 'gpu-buffer-allocation-failed',
        detail: 'Failed to allocate Visibility Buffer GPU work tables',
      };
    }
    return undefined;
  }

  prepareView(
    input: VisibilityPrepareViewInput,
    supportsComputeFlag: boolean,
  ): PreparedVisibilityViewPlan {
    this.wgslBuildsThisFrame = 0;
    if (!this.inBatch) {
      this.flushRetiredBuffers();
      this.flushRetiredShaders();
      this.usedShaderIdsThisFrame.clear();
    }
    const actualLimits = queryVisibilityActualLimits(this.kernel, supportsComputeFlag);

    if (!input.requested) {
      if (this.hasWorkingGpuBuffers()) this.releaseGpuBuffers();
      return this.failPlan(input, actualLimits, undefined, 'disabled', undefined);
    }

    const viewFail = this.checkViewLevelAdmission(input, actualLimits);
    if (viewFail !== undefined) {
      if (this.hasWorkingGpuBuffers()) this.releaseGpuBuffers();
      return this.failPlan(
        input,
        actualLimits,
        'view-admission',
        viewFail.reason,
        viewFail.detail,
        viewFail.rejection,
      );
    }

    const hdrStorageFormat: CompactShadeHdrStorageFormat =
      input.hdrFormat === 'rgba32float' ? 'rgba32float' : 'rgba16float';
    const shadeMode: VisibilityBufferShadeMode = input.shadeMode ?? 'surface';
    const rasterMode: VisibilityBufferRasterMode =
      actualLimits.supportsPrimitiveIndex && input.forceManualIndexRaster !== true
        ? 'primitive-index'
        : 'manual-index';
    const vp = resolveViewportRect(input);

    this.materialsByIdScratch.clear();
    for (const mat of input.materialsByKey.values()) {
      this.materialsByIdScratch.set(mat.materialId, mat);
      if (mat.skinnedMaterialId !== undefined) {
        this.materialsByIdScratch.set(mat.skinnedMaterialId, mat);
      }
    }
    this.validatedMatScratch.clear();
    this.admittedMatSlotsScratch.clear();
    this.pendingShadeProgramsScratch.clear();
    this.pendingShadeSlotsScratch.length = 0;

    const rawRowView = input.rowToObjectId as ArrayLike<number>;
    const rowCount = rawRowView.length;
    const rowToObjectId = this.snapshotSceneRowToObjectId(rawRowView);
    extractFrustumPlanes(input.viewProj, this.frustumScratch);

    const bands = populateDeferredQueueBands(
      this.queueBandsScratch,
      input.hasForwardOnlyDeferred,
      input.unfoggedOpaque,
      input.customDeferredQueueSet,
      input.excludedNonDeferredQueueSet,
    );
    const peakReqStage: { value: VisibilityRequiredStageLimits } = {
      value: {
        storageTextures: 5,
        storageBuffers: 7,
        sampledTextures: 1,
        samplers: 0,
        uniformBuffers: 3,
      },
    };

    const admitFail =
      this.admitSceneRowsAndBucketByBand(
        input,
        rowToObjectId,
        rowCount,
        bands,
        shadeMode,
        hdrStorageFormat,
        actualLimits,
        peakReqStage,
      ) ??
      this.admitClusterLodPlanRows(
        input,
        shadeMode,
        hdrStorageFormat,
        actualLimits,
        peakReqStage,
      ) ??
      this.commitPendingSurfaceShadePrograms();
    this.pendingShadeProgramsScratch.clear();
    this.pendingShadeSlotsScratch.length = 0;
    if (admitFail !== undefined) {
      return this.failPlan(
        input,
        actualLimits,
        admitFail.stage,
        admitFail.reason,
        admitFail.detail,
        admitFail.rejection,
        undefined,
        admitFail.trigger,
      );
    }

    const { rasterDraws, meshSlices } = this.emitBucketedRasterDraws(
      input,
      rowToObjectId,
      bands.length,
      vp,
      rasterMode,
      hdrStorageFormat,
    );
    const binSummary = this.binTable.summarize();
    const capCheck = validateVisibilityBufferCapacity({
      width: vp.width,
      height: vp.height,
      binCount: binSummary.finalBinCount,
      drawRowCount: rasterDraws.length,
      meshSliceCount: meshSlices.length,
      requiredStageLimits: peakReqStage.value,
      actualLimits,
    });
    if (!capCheck.ok) {
      return this.failPlan(
        input,
        actualLimits,
        'capacity-validation',
        capCheck.reason ?? 'capacity-overflow',
        capCheck.detail,
        undefined,
        capCheck.requiredLimits,
      );
    }

    const compileOrAllocFail = this.compileRasterShadersAndBuffers(
      rasterMode,
      capCheck.pixelCount,
      binSummary.finalBinCount,
      rasterDraws.length,
      meshSlices.length,
    );
    if (compileOrAllocFail !== undefined) {
      return this.failPlan(
        input,
        actualLimits,
        compileOrAllocFail.stage,
        compileOrAllocFail.reason,
        compileOrAllocFail.detail,
        undefined,
        capCheck.requiredLimits,
      );
    }

    this.uploadPreparedViewTables(
      vp,
      binSummary.finalBinCount,
      capCheck.pixelCount,
      actualLimits.maxWorkgroupsPerDimension,
      rasterDraws,
      meshSlices,
    );

    return this.buildActiveViewPlan(
      input,
      vp,
      rasterMode,
      shadeMode,
      binSummary,
      capCheck.requiredLimits,
      actualLimits,
      rasterDraws,
      meshSlices.length,
    );
  }

  private buildActiveViewPlan(
    input: VisibilityPrepareViewInput,
    vp: ResolvedViewportRect,
    rasterMode: VisibilityBufferRasterMode,
    shadeMode: VisibilityBufferShadeMode,
    binSummary: ReturnType<VisibilityShadingBinTable['summarize']>,
    requiredLimits: VisibilityBufferRequiredLimits,
    actualLimits: VisibilityBufferActualLimits,
    rasterDraws: readonly PreparedVisibilityRasterDraw[],
    meshSliceCount: number,
  ): PreparedVisibilityViewPlan {
    const shadeCommands: PreparedVisibilityShadeCommand[] = [];
    for (let b = 0; b < binSummary.finalBinCount; b++) {
      const cmd = this.binCommandScratch.get(b);
      if (cmd !== undefined) shadeCommands.push(cmd);
    }
    const diagnostics: VisibilityBufferFrameDiagnostics = {
      view: input.viewName ?? 'main',
      requested: true,
      active: true,
      selectedPipeline: 'visibility-buffer',
      shadeMode,
      rasterMode,
      requiredLimits,
      actualLimits,
      drawRowCount: rasterDraws.length,
      meshSliceCount,
      shaderProgramCount: binSummary.shaderProgramCount,
      bindingComboCount: binSummary.bindingComboCount,
      pageComboCount: binSummary.pageComboCount,
      finalBinCount: binSummary.finalBinCount,
      wgslBuildCount: this.wgslBuildsThisFrame,
      peakMeshRetiringBytes: this.kernel.peakMeshRetiringBytes?.() ?? 0,
    };
    this.lastDiagnostics = diagnostics;
    const plan: PreparedVisibilityViewPlan = {
      active: true,
      diagnostics,
      rasterMode,
      shadeMode,
      viewOriginX: vp.originX,
      viewOriginY: vp.originY,
      viewWidth: vp.width,
      viewHeight: vp.height,
      rasterDraws,
      shadeCommands,
      clearShaderId: this.clearShader as ShaderProgramId,
      countShaderId: this.countShader as ShaderProgramId,
      reserveShaderId: this.reserveShader as ShaderProgramId,
      scatterShaderId: this.scatterShader as ShaderProgramId,
      manualRasterShaderId: (this.manualRasterShader ?? 0) as ShaderProgramId,
      resolvePrimitiveRasterShader: (stride) =>
        this.primitiveRasterShaders.get(Math.max(12, stride | 0)) ?? (0 as ShaderProgramId),
      binningUniformBuffer: this.binningUniformBuffer as BufferId,
      buffers: {
        width: vp.width,
        height: vp.height,
        binCount: binSummary.finalBinCount,
        drawRowCount: rasterDraws.length,
        meshSliceCount,
        countBuffer: this.countBuffer as BufferId,
        cursorBuffer: this.cursorBuffer as BufferId,
        stateBuffer: this.stateBuffer as BufferId,
        binMetaBuffer: this.binMetaBuffer as BufferId,
        indirectArgsBuffer: this.indirectArgsBuffer as BufferId,
        workBuffer: this.workBuffer as BufferId,
        drawRowsBuffer: this.drawRowsBuffer as BufferId,
        meshSlicesBuffer: this.meshSlicesBuffer as BufferId,
      },
    };
    this.lastPlan = plan;
    return plan;
  }
}
