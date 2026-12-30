// Per-object Reverse-Z depth + R32Uint scene velocity prepass (`standard-depth-velocity`)
// and authoritative `View` temporal matrix UBO for TAA, Motion Blur, and TemporalUpscaler.
// Consumes `SCENE_VELOCITY_WRITER_WGSL` directly from `@forgeax/engine-shader`.

import {
  SCENE_VELOCITY_INSTANCED_WGSL,
  SCENE_VELOCITY_MASKED_WGSL,
  SCENE_VELOCITY_SKINNED_UNIFORM_WGSL,
  SCENE_VELOCITY_SKINNED_WGSL,
  SCENE_VELOCITY_WRITER_WGSL,
} from '../../scene-velocity-source.js';
import {
  type ClusterLodConsumer,
  recordClusterLodConsumer,
} from '../cluster-lod/cluster-lod-consumers.js';
import {
  CLUSTER_LOD_DRAW_PAIR_BYTES,
  type ClusterLodPreparedInstanceDraw,
} from '../cluster-lod/cluster-lod-types.js';
import type {
  KernelAssetApi,
  KernelGraphFrameResources,
  KernelGraphRasterEncoder,
  KernelPipelineTargets,
  KernelRenderFeature,
  KernelRenderGraphBuilderLike,
} from '../kernel-interfaces.js';
import type {
  BindingSetId,
  BufferId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
  TextureOrTempId,
} from '../kernel-primitives.js';
import {
  type KernelError,
  ok,
  type Result,
  TEXTURE_FORMAT_R32_UINT,
  TEXTURE_FORMAT_RG32_UINT,
  TEXTURE_FORMAT_RGBA8_UNORM,
  type TextureFormatCode,
} from '../kernel-primitives.js';
import { kernelMat4Invert, projectionFar, resolveRenderScaledExtent } from '../math.js';
import type { KernelStandardPipelineFrame } from '../pipeline-types.js';
import {
  commitTemporalViewHistory,
  createTemporalViewHistorySnapshot,
  deriveTemporalViewEvaluationInput,
  evaluateTemporalViewResetReason,
  type TemporalViewEvaluationInput,
} from '../temporal-view-math.js';
import {
  INSTALL_AFTER_BASE_PASS_VELOCITY_META_KEY,
  resolveVelocityPassPlan,
  VELOCITY_PREPASS_POLICY_META_KEY,
  VelocityOutputPass,
  type VelocityPassPolicyInput,
} from './velocity-pass-policy.js';

const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

export interface RegisteredSceneVelocitySource {
  getVelocityViewBytes(): Uint8Array;
  isHistoryValid(): boolean;
}

const registeredVelocitySourceByTargets = new WeakMap<
  KernelPipelineTargets,
  RegisteredSceneVelocitySource
>();

export function getRegisteredSceneVelocitySource(
  targets: KernelPipelineTargets,
): RegisteredSceneVelocitySource | undefined {
  return registeredVelocitySourceByTargets.get(targets);
}

import {
  PREPASS_CENTER_DEPTH_EXTRA_KEY as EARLY_DEPTH_CENTER_EXTRA_SLOT,
  PREPASS_DISABLED_EXTRA_KEY as EARLY_DEPTH_DISABLED_EXTRA_SLOT,
  PREPASS_DEPTH_PRIMED_EXTRA_KEY as EARLY_DEPTH_PRIMED_EXTRA_SLOT,
  FEATURE_SCENE_VELOCITY,
  PREPASS_DEPTH_SEEDED_PROBE_META_KEY,
  SCENE_COVERAGE_EXTRA_KEY as SCENE_COVERAGE_EXTRA_SLOT,
  SCENE_TEMPORAL_MSAA_EXTRA_KEY as SCENE_TEMPORAL_MSAA_EXTRA_SLOT,
  SCENE_VELOCITY_DEPTH_EXTRA_KEY as SCENE_VELOCITY_DEPTH_EXTRA_SLOT,
  SCENE_VELOCITY_EXTRA_KEY as SCENE_VELOCITY_EXTRA_SLOT,
  TEMPORAL_UPSCALER_MATERIAL_CLASS_EXTRA_KEY as TEMPORAL_UPSCALER_MATERIAL_CLASS_EXTRA_SLOT,
} from '../feature-keys.js';

export {
  FEATURE_SCENE_VELOCITY,
  PREPASS_CENTER_DEPTH_EXTRA_KEY,
  PREPASS_DEPTH_PRIMED_EXTRA_KEY,
  PREPASS_DEPTH_SEEDED_PROBE_META_KEY,
  PREPASS_DISABLED_EXTRA_KEY,
  SCENE_COVERAGE_EXTRA_KEY,
  SCENE_SECONDARY_REACTIVITY_EXTRA_KEY,
  SCENE_TEMPORAL_MSAA_EXTRA_KEY,
  SCENE_VELOCITY_DEPTH_EXTRA_KEY,
  SCENE_VELOCITY_EXTRA_KEY,
  TEMPORAL_UPSCALER_MATERIAL_CLASS_EXTRA_KEY,
} from '../feature-keys.js';
export {
  type FullDepthPrepassInput,
  INSTALL_AFTER_BASE_PASS_VELOCITY_META_KEY,
  resolveVelocityPassPlan,
  shouldForceFullDepthPrepass,
  VELOCITY_PREPASS_POLICY_META_KEY,
  VelocityOutputPass,
  type VelocityPassPlan,
  type VelocityPassPolicyInput,
} from './velocity-pass-policy.js';
/** Matches `struct View` in `packages/shader/src/common.wgsl` (without optional light-function tail). */
export const SCENE_VELOCITY_VIEW_BYTES = 1408;

type VelocityDrawKind = 'rigid' | 'instanced' | 'skinned' | 'masked';

interface VelocityVariantShaderSet {
  readonly depthPrepass: ShaderProgramId;
  readonly velocityR32: ShaderProgramId;
  readonly velocityRg32: ShaderProgramId | undefined;
  readonly velocityR32ReadOnly: ShaderProgramId | undefined;
  readonly velocityRg32ReadOnly: ShaderProgramId | undefined;
  readonly coverage: ShaderProgramId | undefined;
  readonly msaaTemporal: ShaderProgramId | undefined;
}

function depthTargetHasStencil(format: GPUTextureFormat | undefined): boolean {
  return format === 'depth24plus-stencil8' || format === 'depth32float-stencil8';
}

function buildVelocityDepthAttachment(
  depthTarget: KernelPipelineTargets['sceneDepth'],
  loadOp: 'clear' | 'load',
  readOnly = false,
) {
  if (depthTarget === undefined) return {};
  const hasStencil = depthTargetHasStencil(depthTarget.format);
  if (readOnly) {
    // `FExclusiveDepthStencil:DepthRead_StencilWrite`:
    // depth is bound read-only while stencil remains writable when a stencil aspect is present.
    return {
      depthAttachment: {
        target: depthTarget,
        loadOp: 'load' as const,
        storeOp: 'store' as const,
        readOnly: true,
        ...(hasStencil
          ? {
              stencilLoadOp: 'load' as const,
              stencilStoreOp: 'store' as const,
              stencilReadOnly: false,
            }
          : {}),
      },
    };
  }
  if (loadOp === 'clear') {
    return {
      depthAttachment: {
        target: depthTarget,
        loadOp: 'clear' as const,
        storeOp: 'store' as const,
        clearDepth: 0.0,
        ...(hasStencil
          ? {
              stencilLoadOp: 'clear' as const,
              stencilStoreOp: 'store' as const,
              clearStencil: 0,
            }
          : {}),
      },
    };
  }
  return {
    depthAttachment: {
      target: depthTarget,
      loadOp: 'load' as const,
      storeOp: 'store' as const,
      ...(hasStencil ? { stencilLoadOp: 'load' as const, stencilStoreOp: 'store' as const } : {}),
    },
  };
}

function ensureVelocityIndirectBuffer(
  assets: KernelAssetApi,
  currentBuf: BufferId | undefined,
  currentCap: number,
  neededCount: number,
  label: string,
): { readonly buf: BufferId | undefined; readonly cap: number } {
  if (currentBuf !== undefined && currentCap >= neededCount) {
    return { buf: currentBuf, cap: currentCap };
  }
  if (currentBuf !== undefined) assets.destroyBuffer(currentBuf);
  const nextCap = Math.max(neededCount, 16);
  const bufRes = assets.createBuffer({
    size: nextCap * 20,
    usage: 0x0100 | 0x0008, // INDIRECT | COPY_DST
    label,
  });
  if (bufRes.ok) {
    return { buf: bufRes.value, cap: nextCap };
  }
  return { buf: undefined, cap: currentCap };
}

function packVelocityViewUbo(
  viewUboF32: Float32Array,
  frame: KernelStandardPipelineFrame,
  rw: number,
  rh: number,
  jitteredVp: Float32Array,
  unjitteredVp: Float32Array,
  prevUnjitteredVp: Float32Array,
  prevCamPos: Float32Array,
  historyTime: number,
  invVpScratch: Float32Array,
  near: number,
  far: number,
  isOrtho: boolean,
): void {
  // Populate 1408-byte View UBO (packages/shader/src/common.wgsl layout).
  viewUboF32.fill(0);
  viewUboF32.set(jitteredVp, 0); // worldViewProj @ byte 0
  viewUboF32[23] = rw; // viewportWidth @ float 23
  viewUboF32[24] = frame.camera.position[0]; // cameraPos @ floats 24..26
  viewUboF32[25] = frame.camera.position[1];
  viewUboF32[26] = frame.camera.position[2];
  viewUboF32[27] = rh; // viewportHeight @ float 27
  viewUboF32.set(invVpScratch, 44); // inverseViewProj @ byte 176 (float 44)
  viewUboF32.set(unjitteredVp, 196); // temporalCurrentViewProj @ byte 784 (float 196)
  viewUboF32.set(prevUnjitteredVp, 212); // temporalPreviousViewProj @ byte 848 (float 212)
  viewUboF32[228] = near; // temporalProjection @ byte 912 (float 228)
  viewUboF32[229] = far;
  viewUboF32[230] = isOrtho ? 1 : 0;
  viewUboF32[231] = 0;
  viewUboF32.set(prevCamPos, 232); // temporalPreviousCameraPos @ byte 928 (float 232)
  viewUboF32[235] = historyTime;
  viewUboF32[291] = Number.isFinite(frame.elapsedSeconds) ? (frame.elapsedSeconds as number) : 0;
}

const VB_SLOT_BUFFER_FLAG = 0x8000_0000;

export interface SceneVelocityCustomSurfaceSpec {
  readonly key: string;
  readonly code: string;
  readonly vertexBuf?: BufferId | undefined;
  readonly extraParams: Float32Array;
}

export interface SceneVelocityDrawItem {
  /** Optional scene RenderObjectId for Cluster LOD paired indirect draw expansion. */
  readonly objectId?: number | undefined;
  readonly meshId?: MeshId | undefined;
  readonly vertexBuf?: BufferId | undefined;
  /** Optional stream-0 vertex stride in bytes (`12` for split streams / raw pos buffer; `48` for unsplit WebGL2 / external morph VB). */
  readonly vertexStrideBytes?: number | undefined;
  readonly vertexCount: number;
  readonly indexBuf: BufferId | undefined;
  readonly indexCount: number;
  readonly firstIndex?: number | undefined;
  readonly isUint32: boolean;
  readonly currModel: Float32Array;
  readonly prevModel: Float32Array;
  /** True when the object moved relative to the previous frame or has invalid motion history. */
  readonly writeVelocity: boolean;
  /** True when previous-frame vertex deformation/displacement is valid; false writes INVALID_MOTION. */
  readonly motionValid: boolean;
  readonly reactive: number;
  /** Explicit pixel-animation flag (scrolling UV / animated surface content) propagated independently of reactive weight. */
  readonly hasPixelAnimation?: boolean | undefined;
  /** Material classification code (1=unlit, 2=regular-lit, 3=two-sided-foliage, 4=hair, 5=unclassified-custom) emitted on demand for thin-geometry coverage. */
  readonly materialClass?: number | undefined;
  /** True when the material renders via forward-only opaque in Deferred mode rather than writing Deferred GBuffer. */
  readonly forwardOnlyInDeferred?: boolean | undefined;
  /** Instance count for indirect/culled draws (defaults to 1; 0 skips rendering while preserving stable indirect row). */
  readonly instanceCount?: number | undefined;
  /** Force drawIndexedIndirect for this draw (e.g. GPU-claimed LOD chains). */
  readonly useIndirect?: boolean | undefined;
  /** Optional GPU-populated external indirect DrawIndexed buffer (e.g. Cluster LOD 40B DrawPair). */
  readonly externalIndirectBuf?: BufferId | undefined;
  readonly externalIndirectByteOffset?: number | undefined;
  /** Optional per-instance vertex buffer (`128 B/instance`: `[currMat4(16f), prevMat4(16f)]`, slot 1). */
  readonly instanceBuf?: BufferId | undefined;
  /** Conservative local box for an opted-in, storage-readable instance stream. */
  readonly instanceDepthBounds?: Float32Array | undefined;
  /** Optional dual joint palette buffers for skinned velocity (`currJoints` + `prevJoints`). */
  readonly currJointsBuf?: BufferId | undefined;
  /** Zero-based joint offset in the scene palette for the current pose. History is draw-local. */
  readonly sceneJointOffset?: number | undefined;
  readonly prevJointsBuf?: BufferId | undefined;
  readonly jointCount?: number | undefined;
  /** True when `currModel`/`prevModel` left-multiplies the affine blended skin matrix (matching `skin-matrix.wgsl` `params1.z > 0.5`). */
  readonly skinInLocalSpace?: boolean | undefined;
  /** Optional alpha-masked cutout threshold (`> 0` enables alpha-masked velocity/depth discard). */
  readonly alphaCutoff?: number | undefined;
  /** Optional albedo/baseColor texture bound for alpha-masked velocity discard (`.a`). */
  readonly alphaTextureId?: TextureId | undefined;
  /** Optional separate alpha-mask texture bound for `alphaTexture` materials (channel selected by `alphaTextureChannel`). */
  readonly alphaMaskTextureId?: TextureId | undefined;
  /** Channel index `0..3` (R/G/B/A, default `3`) sampled from `alphaMaskTextureId`. */
  readonly alphaTextureChannel?: number | undefined;
  /** Optional material sampler used when sampling masked cutout textures (defaults to `frame.defaultMaterialSampler`). */
  readonly alphaSamplerId?: SamplerId | undefined;
  /** Material `baseColorFactor.a` multiplier applied before cutout compare (default `1.0`). */
  readonly baseColorAlpha?: number | undefined;
  /** Optional 2x3 UV affine transform `[m0, m1, m2, m3, ox, oy]` matching `kernelWgslTransformUv`. */
  readonly uvTransform?: readonly [number, number, number, number, number, number] | undefined;
  /** Optional V-axis texture flip matching `forward-opaque`'s `flipYBaseColor` (`mat_flags & 16u`). */
  readonly flipY?: boolean | undefined;
  /** Optional hardware face culling mode matching `forward-opaque` (defaults to `'none'` when omitted). */
  readonly cullMode?: GPUCullMode | undefined;
  /** Optional compact 20B `[pos(3), uv(2)]` vertex buffer for alpha-masked velocity draws. */
  readonly maskedVertexBuf?: BufferId | undefined;
  /** Optional custom `surface_v1` `deform_vertex` velocity program and parameters. */
  readonly customSurfaceVelocity?: SceneVelocityCustomSurfaceSpec | undefined;
  /** Optional bitmask of render layers matched against `frame.camera.cullMask`. */
  readonly renderLayers?: number | undefined;
}

export interface SceneVelocityKernelFeatureOptions {
  /** When false (WebGL2), skinned velocity uses bounded 128-joint uniform palettes instead of storage buffers. */
  readonly supportsCompute?: boolean | undefined;
  /** Optional `EVelocityOutputPass` timing override (`depth-pass` / `base-pass` / `after-base-pass`). */
  readonly velocityOutputPass?: VelocityOutputPass | undefined;
}

export interface SceneVelocityKernelFeatureHandle {
  readonly feature: KernelRenderFeature<KernelStandardPipelineFrame>;
  setDraws(draws: readonly SceneVelocityDrawItem[], useIndirect?: boolean): void;
  setActive(active: boolean): boolean;
  isActive(): boolean;
  /** Controls optional `EVelocityOutputPass` timing override (`undefined` uses graph policy default). */
  setVelocityOutputPass?(pass: VelocityOutputPass | undefined): boolean;
  /** Controls whether output-res `standard-scene-coverage` is emitted at `renderScale < 1` (true for TAAU, false for TemporalUpscaler). */
  setEmitCoverage(emit: boolean): boolean;
  /** Controls on-demand input-resolution `temporalUpscalerMaterialClass` emission when compute thin-geometry detection is active. */
  setEmitMaterialClassification(emit: boolean): boolean;
  /** True when on-demand material classification emission is enabled. */
  emitsMaterialClassification(): boolean;
  /** True when any draw in the active batch carries an unclassified custom material (`materialClass === 5`). */
  hasUnclassifiedMaterialDraws(): boolean;
  /** Controls whether dynamic velocity draws emit `rg32uint` with previous `DeviceZ` in `.y` (enabled for TemporalUpscaler). */
  setEmitDepthVelocity(emit: boolean): boolean;
  /** True when `rg32uint` depth-velocity emission is active. */
  emitsDepthVelocity(): boolean;
  /** True when any draw carries per-draw `reactive > 0` and requires `rg32uint` responsive-bit output. */
  hasReactiveDraws(): boolean;
  resetHistory(): void;
  /** Returns the current frame's 1408-byte `View` UBO matching `packages/shader/src/common.wgsl`. */
  getVelocityViewBytes(): Uint8Array;
  /** Returns the active scene-velocity texture ID if allocated (for inspection/readback). */
  getVelocityTextureId(): TextureId | undefined;
  /** True once at least one prior frame has seeded `temporalPreviousViewProj`. */
  isHistoryValid(): boolean;
  dispose(): void;
}

const VELOCITY_POS_ATTRS: GPUVertexAttribute[] = [
  { shaderLocation: 0, offset: 0, format: 'float32x3' },
];

const VELOCITY_VERTEX_LAYOUTS: readonly GPUVertexBufferLayout[] = [
  { arrayStride: 12, stepMode: 'vertex', attributes: VELOCITY_POS_ATTRS },
];

function resolveVelocityPosStride(stride: number | undefined): number {
  return stride !== undefined && stride >= 12 && stride % 4 === 0 ? stride : 12;
}

function buildStridedRigidLayouts(stride: number): readonly GPUVertexBufferLayout[] {
  return stride === 12
    ? VELOCITY_VERTEX_LAYOUTS
    : [{ arrayStride: stride, stepMode: 'vertex', attributes: VELOCITY_POS_ATTRS }];
}

function buildStridedInstancedLayouts(stride: number): readonly GPUVertexBufferLayout[] {
  return stride === 12
    ? VELOCITY_INSTANCED_VERTEX_LAYOUTS
    : [
        { arrayStride: stride, stepMode: 'vertex', attributes: VELOCITY_POS_ATTRS },
        VELOCITY_INSTANCE_MAT4_LAYOUT,
      ];
}

const VELOCITY_INSTANCE_MAT4_LAYOUT: GPUVertexBufferLayout = {
  arrayStride: 128,
  stepMode: 'instance',
  attributes: [
    { shaderLocation: 1, offset: 0, format: 'float32x4' },
    { shaderLocation: 2, offset: 16, format: 'float32x4' },
    { shaderLocation: 3, offset: 32, format: 'float32x4' },
    { shaderLocation: 4, offset: 48, format: 'float32x4' },
    { shaderLocation: 5, offset: 64, format: 'float32x4' },
    { shaderLocation: 6, offset: 80, format: 'float32x4' },
    { shaderLocation: 7, offset: 96, format: 'float32x4' },
    { shaderLocation: 8, offset: 112, format: 'float32x4' },
  ],
};

const VELOCITY_INSTANCED_VERTEX_LAYOUTS: readonly GPUVertexBufferLayout[] = [
  { arrayStride: 12, stepMode: 'vertex', attributes: VELOCITY_POS_ATTRS },
  VELOCITY_INSTANCE_MAT4_LAYOUT,
];

const VELOCITY_SKINNED_VERTEX_LAYOUTS: readonly GPUVertexBufferLayout[] = [
  {
    arrayStride: 80,
    stepMode: 'vertex',
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 4, offset: 48, format: 'float32x4' },
      { shaderLocation: 5, offset: 64, format: 'float32x4' },
    ],
  },
];

const VELOCITY_MASKED_VERTEX_LAYOUTS: readonly GPUVertexBufferLayout[] = [
  {
    arrayStride: 20,
    stepMode: 'vertex',
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 2, offset: 12, format: 'float32x2' },
    ],
  },
];

const VELOCITY_CUSTOM_RIGID_VERTEX_LAYOUTS: readonly GPUVertexBufferLayout[] = [
  {
    arrayStride: 32,
    stepMode: 'vertex',
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x3' },
      { shaderLocation: 2, offset: 24, format: 'float32x2' },
    ],
  },
];

const VELOCITY_CUSTOM_INSTANCED_VERTEX_LAYOUTS: readonly GPUVertexBufferLayout[] = [
  {
    arrayStride: 32,
    stepMode: 'vertex',
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x3' },
      { shaderLocation: 2, offset: 24, format: 'float32x2' },
    ],
  },
  {
    arrayStride: 128,
    stepMode: 'instance',
    attributes: [
      { shaderLocation: 3, offset: 0, format: 'float32x4' },
      { shaderLocation: 4, offset: 16, format: 'float32x4' },
      { shaderLocation: 5, offset: 32, format: 'float32x4' },
      { shaderLocation: 6, offset: 48, format: 'float32x4' },
      { shaderLocation: 7, offset: 64, format: 'float32x4' },
      { shaderLocation: 8, offset: 80, format: 'float32x4' },
      { shaderLocation: 9, offset: 96, format: 'float32x4' },
      { shaderLocation: 10, offset: 112, format: 'float32x4' },
    ],
  },
];

const VELOCITY_CUSTOM_SKINNED_VERTEX_LAYOUTS: readonly GPUVertexBufferLayout[] = [
  {
    arrayStride: 80,
    stepMode: 'vertex',
    attributes: [
      { shaderLocation: 0, offset: 0, format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x3' },
      { shaderLocation: 2, offset: 24, format: 'float32x2' },
      { shaderLocation: 4, offset: 48, format: 'float32x4' },
      { shaderLocation: 5, offset: 64, format: 'float32x4' },
    ],
  },
];

function classifyVelocityDrawKind(item: SceneVelocityDrawItem): VelocityDrawKind {
  if (item.currJointsBuf !== undefined && item.prevJointsBuf !== undefined) return 'skinned';
  if (item.instanceBuf !== undefined) return 'instanced';
  if (
    item.customSurfaceVelocity === undefined &&
    item.alphaCutoff !== undefined &&
    item.alphaCutoff > 0 &&
    item.maskedVertexBuf !== undefined
  ) {
    return 'masked';
  }
  return 'rigid';
}

function computeVelocityTemporalMipBias(renderScale: number): number {
  const resolutionFraction = Math.max(1e-4, renderScale);
  const bias = -Math.max(-Math.log2(resolutionFraction), 0) - 0.3;
  const clamped = Math.min(Math.max(Math.max(bias, -2), -4), 4);
  const step = 8 / 1024;
  return Math.ceil(clamped / step) * step;
}

function resolveVelocitySurfaceMipBias(frame: KernelStandardPipelineFrame): number {
  const explicit = frame.surfaceMipBias ?? frame.camera.surfaceMipBias;
  if (explicit !== undefined && Number.isFinite(explicit)) return explicit;
  if (frame.temporalActive === true) {
    return computeVelocityTemporalMipBias(frame.renderScale ?? 1);
  }
  return 0;
}

function registerReadOnlyVelocityVariants(
  assets: KernelAssetApi,
  spec: {
    readonly code: string;
    readonly vertexEntryPoint: string;
    readonly velocityFragmentEntryPoint: string;
    readonly vertexBufferLayouts: readonly GPUVertexBufferLayout[];
    readonly maxVertexStreamCount?: number | undefined;
    readonly depthFormat: GPUTextureFormat;
    readonly cullMode: GPUCullMode;
    readonly labelPrefix: string;
  },
): {
  readonly velocityR32ReadOnly: ShaderProgramId | undefined;
  readonly velocityRg32ReadOnly: ShaderProgramId | undefined;
} {
  // `TStaticDepthStencilState<false, CF_DepthNearOrEqual>`.
  const readOnlyDepthStencil = {
    format: spec.depthFormat,
    depthWriteEnabled: false,
    depthCompare: 'greater-equal' as const,
  };
  const streamOpt =
    spec.maxVertexStreamCount === undefined
      ? {}
      : { maxVertexStreamCount: spec.maxVertexStreamCount };
  const r32RoRes = assets.registerShaderProgram({
    code: spec.code,
    vertexEntryPoint: spec.vertexEntryPoint,
    fragmentEntryPoint: spec.velocityFragmentEntryPoint,
    layoutFamilyId: 0,
    vertexBufferLayouts: spec.vertexBufferLayouts,
    ...streamOpt,
    colorTargets: [{ format: 'r32uint' }],
    depthStencil: readOnlyDepthStencil,
    sampleCount: 1,
    cullMode: spec.cullMode,
    primitiveTopology: 'triangle-list',
    label: `${spec.labelPrefix}.writer-ro`,
  });
  const rg32RoRes = assets.registerShaderProgram({
    code: spec.code,
    vertexEntryPoint: spec.vertexEntryPoint,
    fragmentEntryPoint: spec.velocityFragmentEntryPoint,
    layoutFamilyId: 0,
    vertexBufferLayouts: spec.vertexBufferLayouts,
    ...streamOpt,
    colorTargets: [{ format: 'rg32uint' }],
    depthStencil: readOnlyDepthStencil,
    sampleCount: 1,
    cullMode: spec.cullMode,
    primitiveTopology: 'triangle-list',
    label: `${spec.labelPrefix}.writer-rg32-ro`,
  });
  return {
    velocityR32ReadOnly: r32RoRes.ok ? r32RoRes.value : undefined,
    velocityRg32ReadOnly: rg32RoRes.ok ? rg32RoRes.value : undefined,
  };
}

function registerVelocityVariantShaders(
  assets: KernelAssetApi,
  spec: {
    readonly code: string;
    readonly vertexEntryPoint: string;
    readonly depthVertexEntryPoint?: string | undefined;
    readonly depthFragmentEntryPoint?: string | undefined;
    readonly velocityFragmentEntryPoint: string;
    readonly temporalFragmentEntryPoint: string;
    readonly vertexBufferLayouts: readonly GPUVertexBufferLayout[];
    readonly maxVertexStreamCount?: number | undefined;
    readonly depthFormat: GPUTextureFormat;
    readonly cullMode: GPUCullMode;
    readonly labelPrefix: string;
  },
): VelocityVariantShaderSet | undefined {
  const depthStencil = {
    format: spec.depthFormat,
    depthWriteEnabled: true,
    depthCompare: 'greater-equal' as const,
  };
  const streamOpt =
    spec.maxVertexStreamCount === undefined
      ? {}
      : { maxVertexStreamCount: spec.maxVertexStreamCount };
  const depthRes = assets.registerShaderProgram({
    code: spec.code,
    vertexEntryPoint: spec.depthVertexEntryPoint ?? spec.vertexEntryPoint,
    ...(spec.depthFragmentEntryPoint === undefined
      ? {}
      : { fragmentEntryPoint: spec.depthFragmentEntryPoint }),
    layoutFamilyId: 0,
    vertexBufferLayouts: spec.vertexBufferLayouts,
    ...streamOpt,
    colorFormats: [],
    depthStencil,
    sampleCount: 1,
    cullMode: spec.cullMode,
    primitiveTopology: 'triangle-list',
    label: `${spec.labelPrefix}.depth-prepass`,
  });
  if (!depthRes.ok) return undefined;

  const velRes = assets.registerShaderProgram({
    code: spec.code,
    vertexEntryPoint: spec.vertexEntryPoint,
    fragmentEntryPoint: spec.velocityFragmentEntryPoint,
    layoutFamilyId: 0,
    vertexBufferLayouts: spec.vertexBufferLayouts,
    ...streamOpt,
    colorTargets: [{ format: 'r32uint' }],
    depthStencil,
    sampleCount: 1,
    cullMode: spec.cullMode,
    primitiveTopology: 'triangle-list',
    label: `${spec.labelPrefix}.writer`,
  });
  if (!velRes.ok) {
    assets.destroyShaderProgram(depthRes.value);
    return undefined;
  }

  const rg32Res = assets.registerShaderProgram({
    code: spec.code,
    vertexEntryPoint: spec.vertexEntryPoint,
    fragmentEntryPoint: spec.velocityFragmentEntryPoint,
    layoutFamilyId: 0,
    vertexBufferLayouts: spec.vertexBufferLayouts,
    ...streamOpt,
    colorTargets: [{ format: 'rg32uint' }],
    depthStencil,
    sampleCount: 1,
    cullMode: spec.cullMode,
    primitiveTopology: 'triangle-list',
    label: `${spec.labelPrefix}.writer-rg32`,
  });
  const covRes = assets.registerShaderProgram({
    code: spec.code,
    vertexEntryPoint: spec.vertexEntryPoint,
    fragmentEntryPoint: spec.temporalFragmentEntryPoint,
    layoutFamilyId: 0,
    vertexBufferLayouts: spec.vertexBufferLayouts,
    ...streamOpt,
    colorTargets: [{ format: 'rgba16float' }],
    depthStencil,
    sampleCount: 1,
    cullMode: spec.cullMode,
    primitiveTopology: 'triangle-list',
    label: `${spec.labelPrefix}.coverage`,
  });
  const msaaRes = assets.registerShaderProgram({
    code: spec.code,
    vertexEntryPoint: spec.vertexEntryPoint,
    fragmentEntryPoint: spec.temporalFragmentEntryPoint,
    layoutFamilyId: 0,
    vertexBufferLayouts: spec.vertexBufferLayouts,
    ...streamOpt,
    colorTargets: [{ format: 'rgba16float' }],
    depthStencil,
    sampleCount: 4,
    cullMode: spec.cullMode,
    primitiveTopology: 'triangle-list',
    label: `${spec.labelPrefix}.msaa-temporal`,
  });
  const roVariants = registerReadOnlyVelocityVariants(assets, spec);
  return {
    depthPrepass: depthRes.value,
    velocityR32: velRes.value,
    velocityRg32: rg32Res.ok ? rg32Res.value : undefined,
    velocityR32ReadOnly: roVariants.velocityR32ReadOnly,
    velocityRg32ReadOnly: roVariants.velocityRg32ReadOnly,
    coverage: covRes.ok ? covRes.value : undefined,
    msaaTemporal: msaaRes.ok ? msaaRes.value : undefined,
  };
}

function destroyVelocityVariantShaders(
  assets: KernelAssetApi,
  set: VelocityVariantShaderSet | undefined,
): void {
  if (set === undefined) return;
  assets.destroyShaderProgram(set.depthPrepass);
  assets.destroyShaderProgram(set.velocityR32);
  if (set.velocityRg32 !== undefined) assets.destroyShaderProgram(set.velocityRg32);
  if (set.velocityR32ReadOnly !== undefined) assets.destroyShaderProgram(set.velocityR32ReadOnly);
  if (set.velocityRg32ReadOnly !== undefined) assets.destroyShaderProgram(set.velocityRg32ReadOnly);
  if (set.coverage !== undefined) assets.destroyShaderProgram(set.coverage);
  if (set.msaaTemporal !== undefined) assets.destroyShaderProgram(set.msaaTemporal);
}

function selectVariantShaderForMode(
  set: VelocityVariantShaderSet,
  mode: 'depth' | 'vel-r32' | 'vel-rg32' | 'vel-r32-ro' | 'vel-rg32-ro' | 'coverage' | 'msaa',
): ShaderProgramId {
  if (mode === 'depth') return set.depthPrepass;
  if (mode === 'vel-rg32') return set.velocityRg32 ?? set.velocityR32;
  if (mode === 'vel-r32-ro') return set.velocityR32ReadOnly ?? set.velocityR32;
  if (mode === 'vel-rg32-ro') {
    return (
      set.velocityRg32ReadOnly ?? set.velocityRg32 ?? set.velocityR32ReadOnly ?? set.velocityR32
    );
  }
  if (mode === 'coverage') return set.coverage ?? set.velocityR32;
  if (mode === 'msaa') return set.msaaTemporal ?? set.velocityR32;
  return set.velocityR32;
}

const IDENTITY_MAT4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

function emitVelocityIndexedOrIndirect(
  pass: KernelGraphRasterEncoder,
  it: SceneVelocityDrawItem,
  instCount: number,
  indirectBuffer: BufferId | undefined,
  indirectByteOffset: number,
): void {
  if (it.externalIndirectBuf !== undefined) {
    pass.drawIndexedIndirect(it.externalIndirectBuf, it.externalIndirectByteOffset ?? 0);
  } else if (indirectBuffer !== undefined && indirectByteOffset >= 0) {
    pass.drawIndexedIndirect(indirectBuffer, indirectByteOffset);
  } else {
    pass.drawIndexed(it.indexCount, instCount, it.firstIndex ?? 0, 0, 0);
  }
}

function resolveFeatureVelocityPlan(
  targets: KernelPipelineTargets,
  opts: {
    readonly hasCoveragePass: boolean;
    readonly emitMaterialClassification: boolean;
    readonly prepassCenterDepth: KernelPipelineTargets['sceneDepth'];
    readonly prepassDisabled: boolean;
    readonly msaaTemporalTarget: KernelPipelineTargets['sceneDepth'];
    readonly useIndirectDraws: boolean;
    readonly velocityOutputPass: VelocityOutputPass | undefined;
  },
) {
  const graphPolicy = targets.extraMeta?.[VELOCITY_PREPASS_POLICY_META_KEY] as
    | VelocityPassPolicyInput
    | undefined;
  return resolveVelocityPassPlan({
    ...graphPolicy,
    basePassOutputsVelocity:
      targets.extras?.deferredGbufVelocity !== undefined ||
      graphPolicy?.basePassOutputsVelocity === true,
    earlyMaskingOrCoverage:
      opts.hasCoveragePass ||
      opts.emitMaterialClassification ||
      graphPolicy?.earlyMaskingOrCoverage === true,
    prepassCenterDepth:
      opts.prepassCenterDepth !== undefined || graphPolicy?.prepassCenterDepth === true,
    prepassDisabled: opts.prepassDisabled || graphPolicy?.prepassDisabled === true,
    hasMsaaTemporalTarget:
      opts.msaaTemporalTarget !== undefined || graphPolicy?.hasMsaaTemporalTarget === true,
    hasSceneDepth: targets.sceneDepth !== undefined,
    gpuDrivenVelocity: opts.useIndirectDraws || graphPolicy?.gpuDrivenVelocity === true,
    requestedVelocityOutputPass:
      opts.velocityOutputPass ?? graphPolicy?.requestedVelocityOutputPass,
  });
}

function isVelocityDrawDrawable(
  item: SceneVelocityDrawItem | undefined,
  cullMask: number,
): item is SceneVelocityDrawItem {
  if (item === undefined || (item.indexCount <= 0 && item.vertexCount <= 0)) return false;
  return item.renderLayers === undefined || (item.renderLayers & cullMask) >>> 0 !== 0;
}

export function createSceneVelocityKernelFeature(
  assets: KernelAssetApi,
  options: SceneVelocityKernelFeatureOptions = {},
): Result<SceneVelocityKernelFeatureHandle, KernelError> {
  const supportsCompute = options.supportsCompute !== false;
  const velocityShaderRes = assets.registerShaderProgram({
    code: SCENE_VELOCITY_WRITER_WGSL,
    vertexEntryPoint: 'vs_scene_velocity',
    fragmentEntryPoint: 'fs_scene_velocity',
    layoutFamilyId: 0,
    vertexBufferLayouts: VELOCITY_VERTEX_LAYOUTS,
    maxVertexStreamCount: 1,
    colorTargets: [{ format: 'r32uint' }],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount: 1,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: 'kernel.scene-velocity.writer',
  });
  if (!velocityShaderRes.ok) return velocityShaderRes;
  const velocityShader: ShaderProgramId = velocityShaderRes.value;

  const depthPrepassShaderRes = assets.registerShaderProgram({
    code: SCENE_VELOCITY_WRITER_WGSL,
    vertexEntryPoint: 'vs_scene_velocity',
    layoutFamilyId: 0,
    vertexBufferLayouts: VELOCITY_VERTEX_LAYOUTS,
    maxVertexStreamCount: 1,
    colorFormats: [],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount: 1,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: 'kernel.scene-velocity.depth-prepass',
  });
  if (!depthPrepassShaderRes.ok) {
    assets.destroyShaderProgram(velocityShader);
    return depthPrepassShaderRes;
  }
  const depthPrepassShader: ShaderProgramId = depthPrepassShaderRes.value;

  const velocityRg32ShaderRes = assets.registerShaderProgram({
    code: SCENE_VELOCITY_WRITER_WGSL,
    vertexEntryPoint: 'vs_scene_velocity',
    fragmentEntryPoint: 'fs_scene_velocity',
    layoutFamilyId: 0,
    vertexBufferLayouts: VELOCITY_VERTEX_LAYOUTS,
    maxVertexStreamCount: 1,
    colorTargets: [{ format: 'rg32uint' }],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount: 1,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: 'kernel.scene-velocity.writer-rg32',
  });
  const velocityRg32Shader: ShaderProgramId | undefined = velocityRg32ShaderRes.ok
    ? velocityRg32ShaderRes.value
    : undefined;

  const msaaTemporalShaderRes = assets.registerShaderProgram({
    code: SCENE_VELOCITY_WRITER_WGSL,
    vertexEntryPoint: 'vs_scene_velocity',
    fragmentEntryPoint: 'fs_temporal_depth',
    layoutFamilyId: 0,
    vertexBufferLayouts: VELOCITY_VERTEX_LAYOUTS,
    maxVertexStreamCount: 1,
    colorTargets: [{ format: 'rgba16float' }],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount: 4,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: 'kernel.scene-velocity.msaa-temporal',
  });
  const msaaTemporalShader: ShaderProgramId | undefined = msaaTemporalShaderRes.ok
    ? msaaTemporalShaderRes.value
    : undefined;

  const coverageShaderRes = assets.registerShaderProgram({
    code: SCENE_VELOCITY_WRITER_WGSL,
    vertexEntryPoint: 'vs_scene_velocity',
    fragmentEntryPoint: 'fs_temporal_depth',
    layoutFamilyId: 0,
    vertexBufferLayouts: VELOCITY_VERTEX_LAYOUTS,
    maxVertexStreamCount: 1,
    colorTargets: [{ format: 'rgba16float' }],
    depthStencil: {
      format: 'depth32float',
      depthWriteEnabled: true,
      depthCompare: 'greater-equal',
    },
    sampleCount: 1,
    cullMode: 'none',
    primitiveTopology: 'triangle-list',
    label: 'kernel.scene-velocity.coverage',
  });
  const coverageShader: ShaderProgramId | undefined = coverageShaderRes.ok
    ? coverageShaderRes.value
    : undefined;

  const defaultRoVariants = registerReadOnlyVelocityVariants(assets, {
    code: SCENE_VELOCITY_WRITER_WGSL,
    vertexEntryPoint: 'vs_scene_velocity',
    velocityFragmentEntryPoint: 'fs_scene_velocity',
    vertexBufferLayouts: VELOCITY_VERTEX_LAYOUTS,
    maxVertexStreamCount: 1,
    depthFormat: 'depth32float',
    cullMode: 'none',
    labelPrefix: 'kernel.scene-velocity',
  });

  const rigidShaders: VelocityVariantShaderSet = {
    depthPrepass: depthPrepassShader,
    velocityR32: velocityShader,
    velocityRg32: velocityRg32Shader,
    velocityR32ReadOnly: defaultRoVariants.velocityR32ReadOnly,
    velocityRg32ReadOnly: defaultRoVariants.velocityRg32ReadOnly,
    coverage: coverageShader,
    msaaTemporal: msaaTemporalShader,
  };
  const variantShadersByKey = new Map<string, VelocityVariantShaderSet>([
    ['rigid|depth32float|none|12', rigidShaders],
  ]);
  const customVariantShadersByKey = new Map<
    string,
    { readonly set: VelocityVariantShaderSet; lastUsedStamp: number }
  >();
  let customShaderUseStamp = 0;
  let customVelParamScratch = new Float32Array(20);
  let customVelParamBytes = new Uint8Array(customVelParamScratch.buffer);
  let alphaSampler: SamplerId | undefined;
  let fallbackWhiteTex: TextureId | undefined;

  const ensureMaskedResources = ():
    | { readonly sampler: SamplerId; readonly white: TextureId }
    | undefined => {
    if (alphaSampler === undefined) {
      const sRes = assets.createSampler({
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'repeat',
        addressModeV: 'repeat',
        label: 'kernel.scene-velocity.alpha-sampler',
      });
      if (!sRes.ok) return undefined;
      alphaSampler = sRes.value;
    }
    if (fallbackWhiteTex === undefined) {
      const tRes = assets.createTexture(
        {
          width: 1,
          height: 1,
          format: TEXTURE_FORMAT_RGBA8_UNORM,
          usage: GPU_TEX_COPY_DST | GPU_TEX_TEXTURE_BINDING,
          label: 'kernel.scene-velocity.white-1x1',
        },
        new Uint8Array([255, 255, 255, 255]),
      );
      if (!tRes.ok) return undefined;
      fallbackWhiteTex = tRes.value;
    }
    return { sampler: alphaSampler, white: fallbackWhiteTex };
  };

  const ensureVariantShaders = (
    kind: VelocityDrawKind,
    depthFormat: GPUTextureFormat = 'depth32float',
    cullMode: GPUCullMode = 'none',
    vertexStrideBytes?: number,
  ): VelocityVariantShaderSet => {
    const stride = resolveVelocityPosStride(vertexStrideBytes);
    const strideKey = kind === 'rigid' || kind === 'instanced' ? stride : 0;
    const key = `${kind}|${depthFormat}|${cullMode}|${strideKey}`;
    const cached = variantShadersByKey.get(key);
    if (cached !== undefined) return cached;
    const fmtSuffix = depthFormat === 'depth32float' ? '' : `.${depthFormat}`;
    const cullSuffix = cullMode === 'none' ? '' : `.${cullMode}`;
    const strideSuffix = strideKey > 12 ? `.s${strideKey}` : '';
    const suffix = `${fmtSuffix}${cullSuffix}${strideSuffix}`;
    let created: VelocityVariantShaderSet | undefined;
    if (kind === 'rigid') {
      created = registerVelocityVariantShaders(assets, {
        code: SCENE_VELOCITY_WRITER_WGSL,
        vertexEntryPoint: 'vs_scene_velocity',
        velocityFragmentEntryPoint: 'fs_scene_velocity',
        temporalFragmentEntryPoint: 'fs_temporal_depth',
        vertexBufferLayouts: buildStridedRigidLayouts(stride),
        maxVertexStreamCount: 1,
        depthFormat,
        cullMode,
        labelPrefix: `kernel.scene-velocity.rigid${suffix}`,
      });
    } else if (kind === 'instanced') {
      created = registerVelocityVariantShaders(assets, {
        code: SCENE_VELOCITY_INSTANCED_WGSL,
        vertexEntryPoint: 'vs_scene_velocity',
        velocityFragmentEntryPoint: 'fs_scene_velocity',
        temporalFragmentEntryPoint: 'fs_temporal_depth',
        vertexBufferLayouts: buildStridedInstancedLayouts(stride),
        maxVertexStreamCount: 1,
        depthFormat,
        cullMode,
        labelPrefix: `kernel.scene-velocity.instanced${suffix}`,
      });
    } else if (kind === 'skinned') {
      created = registerVelocityVariantShaders(assets, {
        code: supportsCompute ? SCENE_VELOCITY_SKINNED_WGSL : SCENE_VELOCITY_SKINNED_UNIFORM_WGSL,
        vertexEntryPoint: 'vs_scene_velocity',
        velocityFragmentEntryPoint: 'fs_scene_velocity',
        temporalFragmentEntryPoint: 'fs_temporal_depth',
        vertexBufferLayouts: VELOCITY_SKINNED_VERTEX_LAYOUTS,
        depthFormat,
        cullMode,
        labelPrefix: `kernel.scene-velocity.skinned${suffix}`,
      });
    } else {
      created = registerVelocityVariantShaders(assets, {
        code: SCENE_VELOCITY_MASKED_WGSL,
        vertexEntryPoint: 'vs_scene_velocity_masked',
        depthFragmentEntryPoint: 'fs_scene_depth_masked',
        velocityFragmentEntryPoint: 'fs_scene_velocity_masked',
        temporalFragmentEntryPoint: 'fs_temporal_depth_masked',
        vertexBufferLayouts: VELOCITY_MASKED_VERTEX_LAYOUTS,
        depthFormat,
        cullMode,
        labelPrefix: `kernel.scene-velocity.masked${suffix}`,
      });
    }
    if (created !== undefined) {
      variantShadersByKey.set(key, created);
      return created;
    }
    return rigidShaders;
  };

  const ensureCustomSurfaceVariantShaders = (
    spec: SceneVelocityCustomSurfaceSpec,
    kind: VelocityDrawKind,
    depthFormat: GPUTextureFormat = 'depth32float',
    cullMode: GPUCullMode = 'none',
  ): VelocityVariantShaderSet => {
    const key = `${spec.key}|${kind}|${depthFormat}|${cullMode}`;
    const cached = customVariantShadersByKey.get(key);
    if (cached !== undefined) {
      cached.lastUsedStamp = customShaderUseStamp;
      return cached.set;
    }
    const vertexBufferLayouts =
      kind === 'skinned'
        ? VELOCITY_CUSTOM_SKINNED_VERTEX_LAYOUTS
        : kind === 'instanced'
          ? VELOCITY_CUSTOM_INSTANCED_VERTEX_LAYOUTS
          : VELOCITY_CUSTOM_RIGID_VERTEX_LAYOUTS;
    const created = registerVelocityVariantShaders(assets, {
      code: spec.code,
      vertexEntryPoint: 'vs_scene_velocity',
      depthVertexEntryPoint: 'vs_scene_velocity_depth',
      velocityFragmentEntryPoint: 'fs_scene_velocity',
      temporalFragmentEntryPoint: 'fs_temporal_depth',
      vertexBufferLayouts,
      depthFormat,
      cullMode,
      labelPrefix: `kernel.scene-velocity.custom.${kind}`,
    });
    if (created !== undefined) {
      if (customVariantShadersByKey.size >= 64) {
        let oldestKey: string | undefined;
        let oldestStamp = Number.POSITIVE_INFINITY;
        for (const [k, entry] of customVariantShadersByKey) {
          if (entry.lastUsedStamp < oldestStamp) {
            oldestStamp = entry.lastUsedStamp;
            oldestKey = k;
          }
        }
        if (oldestKey !== undefined) {
          const evicted = customVariantShadersByKey.get(oldestKey);
          destroyVelocityVariantShaders(assets, evicted?.set);
          customVariantShadersByKey.delete(oldestKey);
        }
      }
      customVariantShadersByKey.set(key, { set: created, lastUsedStamp: customShaderUseStamp });
      return created;
    }
    return ensureVariantShaders(kind, depthFormat, cullMode);
  };

  const resolveBuiltInMaterialClassShaderSpec = (kind: VelocityDrawKind) => {
    if (kind === 'instanced') {
      return {
        code: SCENE_VELOCITY_INSTANCED_WGSL,
        vertexBufferLayouts: VELOCITY_INSTANCED_VERTEX_LAYOUTS,
        maxStream: { maxVertexStreamCount: 1 },
      };
    }
    if (kind === 'skinned') {
      return {
        code: supportsCompute ? SCENE_VELOCITY_SKINNED_WGSL : SCENE_VELOCITY_SKINNED_UNIFORM_WGSL,
        vertexBufferLayouts: VELOCITY_SKINNED_VERTEX_LAYOUTS,
        maxStream: {},
      };
    }
    if (kind === 'masked') {
      return {
        code: SCENE_VELOCITY_MASKED_WGSL,
        vertexBufferLayouts: VELOCITY_MASKED_VERTEX_LAYOUTS,
        maxStream: { maxVertexStreamCount: 1 },
      };
    }
    return {
      code: SCENE_VELOCITY_WRITER_WGSL,
      vertexBufferLayouts: VELOCITY_VERTEX_LAYOUTS,
      maxStream: { maxVertexStreamCount: 1 },
    };
  };

  const resolveCustomMaterialClassLayouts = (kind: VelocityDrawKind) => {
    if (kind === 'skinned') return VELOCITY_CUSTOM_SKINNED_VERTEX_LAYOUTS;
    if (kind === 'instanced') return VELOCITY_CUSTOM_INSTANCED_VERTEX_LAYOUTS;
    return VELOCITY_CUSTOM_RIGID_VERTEX_LAYOUTS;
  };

  const matClassShadersByKey = new Map<string, ShaderProgramId>();
  const ensureMaterialClassShader = (
    kind: VelocityDrawKind,
    depthFormat: GPUTextureFormat,
    cullMode: GPUCullMode,
    customSpec: SceneVelocityCustomSurfaceSpec | undefined,
  ): ShaderProgramId | undefined => {
    const k = `${customSpec?.key ?? 'std'}|${kind}|${depthFormat}|${cullMode}`;
    const hit = matClassShadersByKey.get(k);
    if (hit !== undefined) return hit;
    const builtIn =
      customSpec === undefined ? resolveBuiltInMaterialClassShaderSpec(kind) : undefined;
    const code =
      customSpec !== undefined ? customSpec.code : (builtIn?.code ?? SCENE_VELOCITY_WRITER_WGSL);
    const isBuiltInMasked = customSpec === undefined && kind === 'masked';
    const vertexEntryPoint = isBuiltInMasked ? 'vs_scene_velocity_masked' : 'vs_scene_velocity';
    const fragmentEntryPoint = isBuiltInMasked
      ? 'fs_scene_material_class_masked'
      : 'fs_scene_material_class';
    const vertexBufferLayouts =
      customSpec !== undefined
        ? resolveCustomMaterialClassLayouts(kind)
        : (builtIn?.vertexBufferLayouts ?? VELOCITY_VERTEX_LAYOUTS);
    const maxStream = builtIn?.maxStream ?? {};
    const reg = assets.registerShaderProgram({
      code,
      vertexEntryPoint,
      fragmentEntryPoint,
      layoutFamilyId: 0,
      vertexBufferLayouts,
      ...maxStream,
      colorTargets: [{ format: 'rgba8unorm' }],
      depthStencil: {
        format: depthFormat,
        depthWriteEnabled: false,
        depthCompare: 'greater-equal',
      },
      sampleCount: 1,
      cullMode,
      primitiveTopology: 'triangle-list',
      label: `kernel.scene-velocity.mat-class.${kind}`,
    });
    if (!reg.ok) return undefined;
    matClassShadersByKey.set(k, reg.value);
    return reg.value;
  };

  let active = false;
  let velocityOutputPass: VelocityOutputPass | undefined = options.velocityOutputPass;
  let emitCoverage = true;
  let emitDepthVelocity = false;
  let emitMaterialClassification = false;
  let reactiveDrawsActive = false;
  let unclassifiedMaterialDrawsActive = false;
  let draws: readonly SceneVelocityDrawItem[] = [];
  let useIndirectDraws = false;
  let indirectBuf: BufferId | undefined;
  let indirectCapDraws = 0;
  let covIndirectBuf: BufferId | undefined;
  let covIndirectCapDraws = 0;
  let velocityTexId: TextureId | undefined;
  let velocityTexW = 0;
  let velocityTexH = 0;
  let velocityTexFmt: TextureFormatCode = 0 as TextureFormatCode;
  const destroyVelocityTex = (): void => {
    if (velocityTexId !== undefined) {
      assets.destroyTexture(velocityTexId);
      velocityTexId = undefined;
      velocityTexW = 0;
      velocityTexH = 0;
      velocityTexFmt = 0 as TextureFormatCode;
    }
  };
  const ensureVelocityTex = (
    frame: KernelStandardPipelineFrame,
    useRg32: boolean,
  ): TextureOrTempId => {
    const ext = resolveRenderScaledExtent(
      frame.width,
      frame.height,
      frame.renderScale,
      frame.fixedSceneScale,
    );
    const fmt: TextureFormatCode = useRg32 ? TEXTURE_FORMAT_RG32_UINT : TEXTURE_FORMAT_R32_UINT;
    if (
      velocityTexId !== undefined &&
      velocityTexW === ext.width &&
      velocityTexH === ext.height &&
      velocityTexFmt === fmt
    ) {
      return velocityTexId as TextureOrTempId;
    }
    destroyVelocityTex();
    const created = assets.createTexture({
      width: ext.width,
      height: ext.height,
      format: fmt,
      usage: GPU_TEX_TEXTURE_BINDING | GPU_TEX_RENDER_ATTACHMENT | GPU_TEX_COPY_SRC,
      label: 'scene-velocity',
    });
    if (!created.ok) return 0 as TextureOrTempId;
    velocityTexId = created.value;
    velocityTexW = ext.width;
    velocityTexH = ext.height;
    velocityTexFmt = fmt;
    return velocityTexId as TextureOrTempId;
  };
  const temporalHistory = createTemporalViewHistorySnapshot();
  let frameHistoryValid = false;
  let prevSubmittedElapsedSeconds = 0;
  let hasSubmittedElapsedSeconds = false;
  let pendingElapsedSeconds = 0;
  const prevCamPos = new Float32Array(3);
  const pendingUnjitteredVp = new Float32Array(IDENTITY_MAT4);
  const pendingCamPos = new Float32Array(3);
  let pendingEvalInput: TemporalViewEvaluationInput | undefined;
  let pendingCommitReady = false;
  const invVpScratch = new Float32Array(16);

  // 1408-byte View UBO matching `packages/shader/src/common.wgsl`
  const viewUboF32 = new Float32Array(SCENE_VELOCITY_VIEW_BYTES / 4);
  const viewUboBytes = new Uint8Array(viewUboF32.buffer);

  // Keep the common 400-byte ABI. Only skinned draws bind the extra joint offset vec4.
  const drawUboF32 = new Float32Array(104);
  const drawUboBytes = new Uint8Array(drawUboF32.buffer, 0, 400);
  const skinnedDrawUboBytes = new Uint8Array(drawUboF32.buffer);

  interface PreparedVelDraw {
    depthPartition?: { buffer: BufferId; offset: number } | undefined;
    clusterDraw?: ClusterLodPreparedInstanceDraw;
    readonly item: SceneVelocityDrawItem;
    readonly kind: VelocityDrawKind;
    readonly bg: BindingSetId;
    readonly covBg: BindingSetId;
  }

  const settleTemporalState = (submitted: boolean): void => {
    const input = pendingEvalInput;
    const ready = pendingCommitReady;
    pendingEvalInput = undefined;
    pendingCommitReady = false;
    if (!submitted || !ready || input === undefined) return;
    commitTemporalViewHistory(temporalHistory, input, pendingUnjitteredVp);
    prevCamPos.set(pendingCamPos);
    prevSubmittedElapsedSeconds = pendingElapsedSeconds;
    hasSubmittedElapsedSeconds = true;
  };

  const feature: KernelRenderFeature<KernelStandardPipelineFrame> = {
    name: FEATURE_SCENE_VELOCITY,
    stage: 'before-opaque',
    onFrameSubmitted: () => settleTemporalState(true),
    onFrameDiscarded: () => settleTemporalState(false),
    install(
      builder: KernelRenderGraphBuilderLike<KernelStandardPipelineFrame>,
      targets: KernelPipelineTargets,
    ) {
      if (!active) return ok(undefined);
      // Skip redundant opaque re-rasterization when Deferred GBuffer already wrote velocity.
      if (targets.extras?.deferredGbufVelocity !== undefined) {
        return ok(undefined);
      }
      const scale = targets.sceneScale;
      const useRg32 =
        (reactiveDrawsActive || emitDepthVelocity) && velocityRg32Shader !== undefined;
      const extentDesc =
        targets.sceneExtent !== undefined
          ? { width: targets.sceneExtent.width, height: targets.sceneExtent.height }
          : scale !== undefined && scale !== 1
            ? { scale }
            : {};
      const msaaTemporalTarget = targets.extras?.[SCENE_TEMPORAL_MSAA_EXTRA_SLOT];
      const prepassCenterDepth = targets.extras?.[EARLY_DEPTH_CENTER_EXTRA_SLOT];
      const prepassDisabled = targets.extras?.[EARLY_DEPTH_DISABLED_EXTRA_SLOT] !== undefined;
      const hasCoveragePass =
        emitCoverage && scale !== undefined && scale < 0.999 && coverageShader !== undefined;
      const preparedStatic: PreparedVelDraw[] = [];
      let instanceDepth: PreparedVelDraw[] | undefined;
      const preparedDynamic: PreparedVelDraw[] = [];
      const preparedCoverage: PreparedVelDraw[] = [];
      const occlusionCandidates: PreparedVelDraw[] = [];
      const needsVelocity = (item: SceneVelocityDrawItem) =>
        item.writeVelocity ||
        !item.motionValid ||
        item.reactive > 0 ||
        item.hasPixelAnimation === true;
      const covIndirectIndexByDraw: number[] = [];

      const writeItemMaskUniform = (
        item: SceneVelocityDrawItem,
        invW: number,
        invH: number,
        surfaceMipBias: number,
      ): void => {
        drawUboF32[85] = invW;
        drawUboF32[86] = invH;
        drawUboF32[87] = item.alphaCutoff ?? 0;
        const uvXf = item.uvTransform;
        if (uvXf !== undefined) {
          drawUboF32.set(uvXf, 88);
        } else {
          drawUboF32[88] = 1;
          drawUboF32[89] = 0;
          drawUboF32[90] = 0;
          drawUboF32[91] = 1;
          drawUboF32[92] = 0;
          drawUboF32[93] = 0;
        }
        drawUboF32[94] = surfaceMipBias;
        drawUboF32[95] = item.baseColorAlpha ?? 1;
        drawUboF32[96] = item.flipY === true ? 1 : 0;
        drawUboF32[97] = item.alphaMaskTextureId !== undefined ? 1 : 0;
        drawUboF32[98] =
          ((item.alphaTextureChannel ?? 3) & 3) |
          (((item.materialClass ?? 0) & 7) << 2) |
          (item.skinInLocalSpace === true ? 32 : 0);
        drawUboF32[99] = item.hasPixelAnimation === true ? 1 : 0;
        drawUboF32[100] = item.sceneJointOffset ?? 0;
      };

      const buildItemBindingSet = (
        res: KernelGraphFrameResources,
        item: SceneVelocityDrawItem,
        kind: VelocityDrawKind,
        invW: number,
        invH: number,
        surfaceMipBias: number,
        defaultMaterialSampler: SamplerId | undefined,
        currElapsed: number,
        prevElapsed: number,
      ): BindingSetId => {
        writeItemMaskUniform(item, invW, invH, surfaceMipBias);
        const slice = res.writeUniform(kind === 'skinned' ? skinnedDrawUboBytes : drawUboBytes);
        const b = res.beginBindingSet();
        b.bindUniformSlice(0, slice.offset, slice.length);
        if (
          kind === 'skinned' &&
          item.currJointsBuf !== undefined &&
          item.prevJointsBuf !== undefined
        ) {
          if (item.sceneJointOffset !== undefined) b.bindSceneSkinJoints(1);
          else b.bindBuffer(1, item.currJointsBuf);
          b.bindBuffer(2, item.prevJointsBuf);
        } else if (kind === 'masked') {
          const maskedRes = ensureMaskedResources();
          if (maskedRes !== undefined) {
            const fallbackSampler =
              defaultMaterialSampler && defaultMaterialSampler !== 0
                ? defaultMaterialSampler
                : maskedRes.sampler;
            b.bindTexture(1, item.alphaTextureId ?? maskedRes.white);
            b.bindSampler(2, item.alphaSamplerId ?? fallbackSampler);
            b.bindTexture(3, item.alphaMaskTextureId ?? maskedRes.white);
          }
        }
        if (item.customSurfaceVelocity !== undefined) {
          const extra = item.customSurfaceVelocity.extraParams;
          const extraFloats = Math.max(4, Math.ceil(extra.length / 4) * 4);
          const totalFloats = 4 + extraFloats;
          if (customVelParamScratch.length < totalFloats) {
            customVelParamScratch = new Float32Array(totalFloats);
            customVelParamBytes = new Uint8Array(customVelParamScratch.buffer);
          }
          customVelParamScratch.fill(0, 0, totalFloats);
          customVelParamScratch[0] = currElapsed;
          customVelParamScratch[1] = item.motionValid ? prevElapsed : currElapsed;
          customVelParamScratch.set(extra, 4);
          const customSlice = res.writeUniform(customVelParamBytes.subarray(0, totalFloats * 4));
          b.bindUniformSlice(3, customSlice.offset, customSlice.length);
        }
        return b.finish();
      };

      const clDrawsByObj = new Map<
        number,
        import('../cluster-lod/cluster-lod-types.js').ClusterLodPreparedInstanceDraw | null
      >();

      const indexClusterDraws = (
        clPlan: KernelStandardPipelineFrame['clusterLodMainPlan'],
      ): void => {
        clDrawsByObj.clear();
        // A missing draw normally uses the ordinary mesh. Only a proven frustum rejection
        // can suppress that fallback. Rebuild the index for each view, including reentry.
        if (clPlan?.frustumCulledObjectIds) {
          for (const id of clPlan.frustumCulledObjectIds) clDrawsByObj.set(id, null);
        }
        if (clPlan?.active === true) {
          for (let ci = 0; ci < clPlan.draws.length; ci++) {
            const cd = clPlan.draws[ci];
            if (cd !== undefined) clDrawsByObj.set(cd.objectId, cd);
          }
        }
      };

      const emitPreparedVelEntry = (
        res: KernelGraphFrameResources,
        item: SceneVelocityDrawItem,
        kind: VelocityDrawKind,
        jitteredVp: Float32Array,
        unjitteredVp: Float32Array,
        prevVpRef: Float32Array,
        near: number,
        safeFar: number,
        isOrtho: boolean,
        invRw: number,
        invRh: number,
        separateCovBg: boolean,
        invOutW: number,
        invOutH: number,
        surfaceMipBias: number,
        defaultMaterialSampler: SamplerId | undefined,
        currElapsed: number,
        prevElapsed: number,
      ): PreparedVelDraw => {
        drawUboF32.set(jitteredVp, 0);
        drawUboF32.set(unjitteredVp, 16);
        drawUboF32.set(prevVpRef, 32);
        drawUboF32.set(item.currModel, 48);
        drawUboF32.set(item.prevModel, 64);
        drawUboF32[80] = item.reactive;
        drawUboF32[81] = item.motionValid ? 1 : 0;
        drawUboF32[82] = near;
        drawUboF32[83] = safeFar;
        drawUboF32[84] = isOrtho ? 1 : 0;
        const bg = buildItemBindingSet(
          res,
          item,
          kind,
          invRw,
          invRh,
          surfaceMipBias,
          defaultMaterialSampler,
          currElapsed,
          prevElapsed,
        );
        const covBg = separateCovBg
          ? buildItemBindingSet(
              res,
              item,
              kind,
              invOutW,
              invOutH,
              surfaceMipBias,
              defaultMaterialSampler,
              currElapsed,
              prevElapsed,
            )
          : bg;
        const entry: PreparedVelDraw = { item, kind, bg, covBg };
        preparedCoverage.push(entry);
        if (needsVelocity(item)) preparedDynamic.push(entry);
        else {
          preparedStatic.push(entry);
          if (item.instanceDepthBounds) {
            instanceDepth ??= [];
            instanceDepth.push(entry);
          }
        }
        return entry;
      };

      const prepareDrawBindings = (
        frame: KernelStandardPipelineFrame,
        res: KernelGraphFrameResources,
        jitteredVp: Float32Array,
        unjitteredVp: Float32Array,
        prevVpRef: Float32Array,
        near: number,
        safeFar: number,
        isOrtho: boolean,
        rw: number,
        rh: number,
        outW: number,
        outH: number,
        cullMask: number,
        surfaceMipBias: number,
        defaultMaterialSampler: SamplerId | undefined,
        currElapsed: number,
        prevElapsed: number,
        dynamicOnly = false,
      ): void => {
        const invRw = 1 / Math.max(1, rw);
        const invRh = 1 / Math.max(1, rh);
        const separateCovBg = !dynamicOnly && hasCoveragePass && (rw !== outW || rh !== outH);
        const invOutW = 1 / Math.max(1, outW);
        const invOutH = 1 / Math.max(1, outH);
        const clPlan = frame.clusterLodMainPlan;
        indexClusterDraws(clPlan);
        for (let i = 0; i < draws.length; i++) {
          const item = draws[i];
          if (!isVelocityDrawDrawable(item, cullMask)) continue;
          const clDraw = item.objectId !== undefined ? clDrawsByObj.get(item.objectId) : undefined;
          if (clDraw === null) continue;
          if (clDraw !== undefined) {
            if (dynamicOnly && !needsVelocity(item)) continue;
            const effMotionValid = item.motionValid && !clDraw.cutChanged;
            const effWriteVel = item.writeVelocity || clDraw.cutChanged;
            const meshField = clDraw.hasSplitStreams
              ? { meshId: clDraw.meshId, vertexStrideBytes: 12 }
              : {};
            const selItem: SceneVelocityDrawItem = {
              ...item,
              ...meshField,
              indexBuf: clDraw.selectedIndexBuffer,
              indexCount: 1,
              isUint32: true,
              motionValid: effMotionValid,
              writeVelocity: effWriteVel,
              externalIndirectBuf: clDraw.drawPairBuffer,
              externalIndirectByteOffset: clDraw.selectedDrawByteOffset,
            };
            const fbItem: SceneVelocityDrawItem = {
              ...selItem,
              indexBuf: clDraw.fallbackIndexBuffer,
              motionValid: false,
              externalIndirectByteOffset: clDraw.fallbackDrawByteOffset,
            };
            const clKind = classifyVelocityDrawKind(selItem);
            const selected = emitPreparedVelEntry(
              res,
              selItem,
              clKind,
              jitteredVp,
              unjitteredVp,
              prevVpRef,
              near,
              safeFar,
              isOrtho,
              invRw,
              invRh,
              separateCovBg,
              invOutW,
              invOutH,
              surfaceMipBias,
              defaultMaterialSampler,
              currElapsed,
              prevElapsed,
            );
            // A cut discontinuity invalidates velocity, not the source transform.
            // The velocity pass consumes the restored pair after current-depth retest.
            if (clPlan?.occlusion && !needsVelocity(item)) occlusionCandidates.push(selected);
            const fallback = emitPreparedVelEntry(
              res,
              fbItem,
              clKind,
              jitteredVp,
              unjitteredVp,
              prevVpRef,
              near,
              safeFar,
              isOrtho,
              invRw,
              invRh,
              separateCovBg,
              invOutW,
              invOutH,
              surfaceMipBias,
              defaultMaterialSampler,
              currElapsed,
              prevElapsed,
            );
            selected.clusterDraw = fallback.clusterDraw = clDraw;
            continue;
          }
          if (dynamicOnly && !needsVelocity(item)) continue;
          const kind = classifyVelocityDrawKind(item);
          emitPreparedVelEntry(
            res,
            item,
            kind,
            jitteredVp,
            unjitteredVp,
            prevVpRef,
            near,
            safeFar,
            isOrtho,
            invRw,
            invRh,
            separateCovBg,
            invOutW,
            invOutH,
            surfaceMipBias,
            defaultMaterialSampler,
            currElapsed,
            prevElapsed,
          );
        }
      };

      const prepareDynamicIndirectArgs = (): void => {
        if (!useIndirectDraws || preparedDynamic.length === 0) return;
        const count = preparedDynamic.length;
        const ensured = ensureVelocityIndirectBuffer(
          assets,
          indirectBuf,
          indirectCapDraws,
          count,
          'kernel.scene-velocity.indirect',
        );
        indirectBuf = ensured.buf;
        indirectCapDraws = ensured.cap;
        if (indirectBuf === undefined) return;
        const args = new Uint32Array(count * 5);
        for (let i = 0; i < count; i++) {
          const entry = preparedDynamic[i];
          if (entry === undefined) continue;
          const it = entry.item;
          args[i * 5] = it.indexCount;
          args[i * 5 + 1] = it.instanceCount ?? 1;
          args[i * 5 + 2] = it.firstIndex ?? 0;
          args[i * 5 + 3] = 0;
          args[i * 5 + 4] = 0;
        }
        assets.writeBuffer(indirectBuf, 0, new Uint8Array(args.buffer));
      };

      const prepareCoverageIndirectArgs = (): void => {
        // Prepare indirect draw arguments for output-resolution coverage pass (TAAU + LOD chains).
        let covIndirectCount = 0;
        for (let i = 0; i < preparedCoverage.length; i++) {
          const entry = preparedCoverage[i];
          if (entry === undefined) {
            covIndirectIndexByDraw.push(-1);
            continue;
          }
          const it = entry.item;
          if (
            it.externalIndirectBuf === undefined &&
            (useIndirectDraws || it.useIndirect === true) &&
            (it.indexBuf !== undefined || it.meshId !== undefined) &&
            it.indexCount > 0
          ) {
            covIndirectIndexByDraw.push(covIndirectCount);
            covIndirectCount += 1;
          } else {
            covIndirectIndexByDraw.push(-1);
          }
        }
        if (covIndirectCount <= 0) return;
        const ensured = ensureVelocityIndirectBuffer(
          assets,
          covIndirectBuf,
          covIndirectCapDraws,
          covIndirectCount,
          'kernel.scene-coverage.indirect',
        );
        covIndirectBuf = ensured.buf;
        covIndirectCapDraws = ensured.cap;
        if (covIndirectBuf === undefined) return;
        const args = new Uint32Array(covIndirectCount * 5);
        let slot = 0;
        for (let i = 0; i < preparedCoverage.length; i++) {
          if ((covIndirectIndexByDraw[i] ?? -1) < 0) continue;
          const entry = preparedCoverage[i];
          if (entry === undefined) continue;
          const it = entry.item;
          args[slot * 5] = it.indexCount;
          args[slot * 5 + 1] = it.instanceCount ?? 1;
          args[slot * 5 + 2] = it.firstIndex ?? 0;
          args[slot * 5 + 3] = 0;
          args[slot * 5 + 4] = 0;
          slot += 1;
        }
        assets.writeBuffer(covIndirectBuf, 0, new Uint8Array(args.buffer));
      };

      const prepareDraws = (
        frame: KernelStandardPipelineFrame,
        res: KernelGraphFrameResources,
        dynamicOnly = false,
      ): void => {
        preparedStatic.length = 0;
        if (instanceDepth) instanceDepth.length = 0;
        preparedDynamic.length = 0;
        preparedCoverage.length = 0;
        occlusionCandidates.length = 0;
        covIndirectIndexByDraw.length = 0;
        if (frame.camera.skipTemporal === true) return;
        pendingCommitReady = false;
        pendingEvalInput = undefined;
        const { width: rw, height: rh } = resolveRenderScaledExtent(
          frame.width,
          frame.height,
          frame.renderScale,
          frame.fixedSceneScale,
        );
        const evalInput = deriveTemporalViewEvaluationInput(
          frame,
          Math.max(1, frame.width | 0),
          Math.max(1, frame.height | 0),
        );
        const resetReason = evaluateTemporalViewResetReason(evalInput, temporalHistory);
        const jitteredVp = frame.camera.viewProj;
        const unjitteredVp = frame.camera.unjitteredViewProj ?? jitteredVp;
        frameHistoryValid = resetReason === undefined;
        const currElapsed = Number.isFinite(frame.elapsedSeconds)
          ? (frame.elapsedSeconds as number)
          : 0;
        const prevElapsed =
          frameHistoryValid && hasSubmittedElapsedSeconds
            ? prevSubmittedElapsedSeconds
            : currElapsed;
        const prevVpRef = frameHistoryValid ? temporalHistory.prevUnjitteredViewProj : unjitteredVp;
        pendingCamPos.set(frame.camera.position);
        kernelMat4Invert(jitteredVp, invVpScratch);

        const near = frame.camera.near ?? 0.1;
        const rawFar = projectionFar(frame.camera) ?? 1000;
        const isOrtho =
          frame.camera.projection === 'orthographic' || (frame.camera.proj?.[15] ?? 0) > 0.5;
        const safeFar = Number.isFinite(rawFar) ? rawFar : isOrtho ? near + 1000 : 0;

        packVelocityViewUbo(
          viewUboF32,
          frame,
          rw,
          rh,
          jitteredVp,
          unjitteredVp,
          prevVpRef,
          frameHistoryValid ? prevCamPos : pendingCamPos,
          frameHistoryValid ? 1 + Math.max(0, currElapsed - prevElapsed) : 0,
          invVpScratch,
          near,
          safeFar,
          isOrtho,
        );
        prepareDrawBindings(
          frame,
          res,
          jitteredVp,
          unjitteredVp,
          prevVpRef,
          near,
          safeFar,
          isOrtho,
          rw,
          rh,
          frame.width,
          frame.height,
          frame.camera.cullMask ?? 0xffff_ffff,
          resolveVelocitySurfaceMipBias(frame),
          frame.defaultMaterialSampler,
          currElapsed,
          prevElapsed,
          dynamicOnly,
        );
        prepareDynamicIndirectArgs();
        if (!dynamicOnly) prepareCoverageIndirectArgs();

        pendingUnjitteredVp.set(unjitteredVp);
        pendingElapsedSeconds = currElapsed;
        pendingEvalInput = evalInput;
        customShaderUseStamp += 1;
      };

      const bindVelocityVertices = (
        pass: KernelGraphRasterEncoder,
        p: PreparedVelDraw,
        partition: PreparedVelDraw['depthPartition'],
      ) => {
        const it = p.item;
        const useMaskedBuf = p.kind === 'masked' && it.maskedVertexBuf !== undefined;
        if (it.customSurfaceVelocity?.vertexBuf !== undefined) {
          pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, it.customSurfaceVelocity.vertexBuf);
        } else if (useMaskedBuf && it.maskedVertexBuf !== undefined) {
          pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, it.maskedVertexBuf);
        } else if (it.meshId !== undefined) {
          pass.setVertexBuffer(0, it.meshId);
        } else if (it.vertexBuf !== undefined) {
          pass.setVertexBuffer((0 | VB_SLOT_BUFFER_FLAG) >>> 0, it.vertexBuf);
        } else {
          return false;
        }
        if (p.kind === 'instanced' && it.instanceBuf !== undefined) {
          pass.setVertexBuffer(
            (1 | VB_SLOT_BUFFER_FLAG) >>> 0,
            partition?.buffer ?? it.instanceBuf,
          );
        }
        return true;
      };

      const emitOneDraw = (
        pass: KernelGraphRasterEncoder,
        p: PreparedVelDraw,
        consumer: ClusterLodConsumer,
        bg: BindingSetId,
        instCount: number,
        indirectBuffer: BufferId | undefined,
        indirectByteOffset: number,
      ): void => {
        pass.setBindGroup(0, bg);
        const it = p.item;
        const partition =
          consumer === 'depth' || consumer === 'recovery' ? p.depthPartition : undefined;
        if (!bindVelocityVertices(pass, p, partition)) return;
        const useMeshIb = it.meshId !== undefined && it.indexBuf === undefined;
        if (it.indexCount > 0 && (useMeshIb || it.indexBuf !== undefined)) {
          if (useMeshIb && it.meshId !== undefined) {
            pass.setIndexBuffer(it.meshId, it.isUint32, 0, false);
          } else if (it.indexBuf !== undefined) {
            pass.setIndexBuffer(it.indexBuf, it.isUint32, 0, true);
          }
          if (partition)
            pass.drawIndexedIndirect(
              partition.buffer,
              partition.offset + (consumer === 'recovery' ? 32 : 0),
            );
          else
            emitVelocityIndexedOrIndirect(pass, it, instCount, indirectBuffer, indirectByteOffset);
          if (p.clusterDraw) {
            recordClusterLodConsumer(
              p.clusterDraw,
              consumer,
              it.externalIndirectByteOffset === p.clusterDraw.fallbackDrawByteOffset,
            );
          }
        } else {
          pass.draw(it.vertexCount, instCount, 0, 0);
        }
      };

      const emitList = (
        pass: KernelGraphRasterEncoder,
        list: readonly PreparedVelDraw[],
        mode: 'depth' | 'vel-r32' | 'vel-rg32' | 'vel-r32-ro' | 'vel-rg32-ro' | 'msaa',
        depthFormat: GPUTextureFormat,
        indirect: boolean,
        recovery = false,
      ): void => {
        if (list.length === 0) return;
        let boundShader: ShaderProgramId | undefined;
        for (let i = 0; i < list.length; i++) {
          const p = list[i];
          if (p === undefined) continue;
          if (
            recovery &&
            !p.depthPartition &&
            (p.item.externalIndirectBuf === undefined ||
              (p.item.externalIndirectByteOffset ?? 0) % CLUSTER_LOD_DRAW_PAIR_BYTES !== 0)
          )
            continue;
          const instCount = p.item.instanceCount ?? 1;
          if (!indirect && instCount <= 0) continue;
          const shaderSet =
            p.item.customSurfaceVelocity !== undefined
              ? ensureCustomSurfaceVariantShaders(
                  p.item.customSurfaceVelocity,
                  p.kind,
                  depthFormat,
                  p.item.cullMode ?? 'none',
                )
              : ensureVariantShaders(
                  p.kind,
                  depthFormat,
                  p.item.cullMode ?? 'none',
                  p.item.vertexStrideBytes,
                );
          const targetShader = selectVariantShaderForMode(shaderSet, mode);
          if (targetShader !== boundShader) {
            pass.setShaderPipeline(targetShader, 0, 0, 0);
            boundShader = targetShader;
          }
          emitOneDraw(
            pass,
            p,
            recovery ? 'recovery' : mode === 'depth' ? 'depth' : 'velocity',
            p.bg,
            instCount,
            indirect ? indirectBuf : undefined,
            indirect ? i * 20 : -1,
          );
        }
      };

      const installMsaaTemporalPass = (
        msaaTarget: NonNullable<typeof msaaTemporalTarget>,
        msaaDepthTarget: NonNullable<KernelPipelineTargets['sceneDepth']>,
      ): Result<void, KernelError> => {
        const msaaDepthFormat = msaaDepthTarget.format;
        targets.setExtra?.(EARLY_DEPTH_PRIMED_EXTRA_SLOT, msaaDepthTarget);
        return builder.addRasterPass('standard-depth-velocity', {
          when: (frame) => !frame.compositeOnly,
          colorAttachments: [
            {
              target: msaaTarget,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, -1, 1],
            },
          ],
          ...buildVelocityDepthAttachment(msaaDepthTarget, 'clear'),
          prepare(frame, res) {
            if (!active) return;
            prepareDraws(frame, res);
          },
          encode(pass, frame) {
            if (!active) return;
            const { width: rw, height: rh } = resolveRenderScaledExtent(
              frame.width,
              frame.height,
              frame.renderScale,
              frame.fixedSceneScale,
            );
            pass.setViewport(0, 0, rw, rh, 0, 1);
            pass.setScissor(0, 0, rw, rh);
            emitList(pass, preparedCoverage, 'msaa', msaaDepthFormat, false);
            pendingCommitReady = true;
          },
        });
      };

      const installSplitDepthVelocityPasses = (): Result<void, KernelError> => {
        const velTexRes = builder.importTexture(
          'standard-scene-velocity',
          {
            format: useRg32 ? 'rg32uint' : 'r32uint',
            ...extentDesc,
          },
          (frame) => ensureVelocityTex(frame, useRg32),
        );
        if (!velTexRes.ok) return velTexRes;
        const velTex = velTexRes.value;
        targets.setExtra?.(SCENE_VELOCITY_EXTRA_SLOT, velTex);
        registeredVelocitySourceByTargets.set(targets, {
          getVelocityViewBytes: () => viewUboBytes,
          isHistoryValid: () => frameHistoryValid,
        });

        let depthTarget = prepassCenterDepth ?? targets.sceneDepth;
        let primesMainDepth = prepassCenterDepth === undefined && !prepassDisabled;
        if (
          prepassCenterDepth === undefined &&
          (targets.extras?.msaaColor !== undefined || prepassDisabled)
        ) {
          const velDepthRes = builder.createTexture('standard-scene-velocity-depth', {
            format: 'depth32float',
            ...(scale !== undefined && scale !== 1 ? { scale } : {}),
          });
          if (!velDepthRes.ok) return velDepthRes;
          depthTarget = velDepthRes.value;
          primesMainDepth = false;
          targets.setExtra?.(SCENE_VELOCITY_DEPTH_EXTRA_SLOT, velDepthRes.value);
        } else if (prepassCenterDepth !== undefined) {
          targets.setExtra?.(SCENE_VELOCITY_DEPTH_EXTRA_SLOT, prepassCenterDepth);
        }
        if (primesMainDepth && depthTarget !== undefined) {
          targets.setExtra?.(EARLY_DEPTH_PRIMED_EXTRA_SLOT, depthTarget);
          targets.setExtraMeta?.(
            PREPASS_DEPTH_SEEDED_PROBE_META_KEY,
            () => active && (preparedStatic.length > 0 || preparedDynamic.length > 0),
          );
        }
        const splitDepthFormat: GPUTextureFormat = depthTarget?.format ?? 'depth32float';

        const passWhen = primesMainDepth
          ? (frame: KernelStandardPipelineFrame) => !frame.compositeOnly
          : (frame: KernelStandardPipelineFrame) => !frame.compositeOnly && active;

        const resolveClusterDepth = () =>
          primesMainDepth &&
          depthTarget !== undefined &&
          targets.extras?.['cluster-lod-occlusion-depth'] === depthTarget
            ? builder.view(depthTarget, { aspect: 'depth-only' })
            : undefined;
        const clusterDepth = resolveClusterDepth();
        const installStaticDepth = (): Result<void, KernelError> => {
          const testing = (frame: KernelStandardPipelineFrame) =>
            active && passWhen(frame) && frame.clusterLodMainPlan?.occlusion?.testing === true;
          if (clusterDepth) {
            // The main cut can omit its first index copy only after this
            // graph has admitted and bound both depth partitions.
            const prepareDepth = (
              frame: KernelStandardPipelineFrame,
              res: KernelGraphFrameResources,
            ) => {
              if (!active || !passWhen(frame)) return;
              prepareDraws(frame, res);
              frame.clusterLodMainPlan?.occlusion?.prepare(
                frame,
                res,
                clusterDepth,
                frameHistoryValid,
                occlusionCandidates,
              );
              if (instanceDepth?.length)
                frame.clusterLodMainPlan?.occlusion?.prepareInstanceDepth(res, instanceDepth);
            };
            targets.setExtraMeta?.('cluster-lod-prepare-depth', prepareDepth);
            const classify = builder.addComputePass('cluster-lod-hzb-main', {
              when: (frame) =>
                active && passWhen(frame) && frame.clusterLodMainPlan?.occlusion !== undefined,
              prepare(frame, res) {
                if (!frame.clusterLodMainPlan?.occlusion?.preparationAttempted)
                  prepareDepth(frame, res);
              },
              encode(pass, frame) {
                frame.clusterLodMainPlan?.occlusion?.main(pass);
              },
            });
            if (!classify.ok) return classify;
          }

          // Pass 1 (colorless, 0 B/px color bandwidth): static objects seed Reverse-Z depth.
          const prepassRes = builder.addRasterPass('standard-depth-prepass', {
            when: passWhen,
            colorAttachments: [],
            ...buildVelocityDepthAttachment(depthTarget, 'clear'),
            prepare(frame, res) {
              if (!active || (clusterDepth && frame.clusterLodMainPlan?.occlusion)) return;
              prepareDraws(frame, res);
            },
            encode(pass, frame) {
              if (!active) return;
              const { width: rw, height: rh } = resolveRenderScaledExtent(
                frame.width,
                frame.height,
                frame.renderScale,
                frame.fixedSceneScale,
              );
              pass.setViewport(0, 0, rw, rh, 0, 1);
              pass.setScissor(0, 0, rw, rh);
              emitList(pass, preparedStatic, 'depth', splitDepthFormat, false);
            },
          });
          if (!prepassRes.ok) return prepassRes;

          if (clusterDepth) {
            const retest = builder.addComputePass('cluster-lod-hzb-retest', {
              when: testing,
              textureReads: [clusterDepth],
              encode(pass, frame) {
                frame.clusterLodMainPlan?.occlusion?.post(pass);
              },
            });
            if (!retest.ok) return retest;
            const post = builder.addRasterPass('cluster-lod-depth-recovery', {
              when: testing,
              colorAttachments: [],
              ...buildVelocityDepthAttachment(depthTarget, 'load'),
              encode(pass, frame) {
                const { width: w, height: h } = resolveRenderScaledExtent(
                  frame.width,
                  frame.height,
                  frame.renderScale,
                  frame.fixedSceneScale,
                );
                pass.setViewport(0, 0, w, h, 0, 1);
                pass.setScissor(0, 0, w, h);
                emitList(pass, preparedStatic, 'depth', splitDepthFormat, false, true);
              },
            });
            if (!post.ok) return post;
            const restore = builder.addComputePass('cluster-lod-hzb-finalize', {
              when: testing,
              encode(pass, frame) {
                frame.clusterLodMainPlan?.occlusion?.restore(pass);
              },
            });
            if (!restore.ok) return restore;
          }

          return ok(undefined);
        };
        const staticDepth = installStaticDepth();
        if (!staticDepth.ok) return staticDepth;
        // Pass 2 (4 B/px r32uint): dynamic/moving objects depth-test against static depth and write both depth & velocity.
        const velocity = builder.addRasterPass('standard-depth-velocity', {
          when: passWhen,
          colorAttachments: [
            {
              target: velTex,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 0],
            },
          ],
          ...buildVelocityDepthAttachment(depthTarget, 'load'),
          encode(pass, frame) {
            if (!active) return;
            const { width: rw, height: rh } = resolveRenderScaledExtent(
              frame.width,
              frame.height,
              frame.renderScale,
              frame.fixedSceneScale,
            );
            pass.setViewport(0, 0, rw, rh, 0, 1);
            pass.setScissor(0, 0, rw, rh);
            emitList(
              pass,
              preparedDynamic,
              useRg32 ? 'vel-rg32' : 'vel-r32',
              splitDepthFormat,
              useIndirectDraws,
            );
            pendingCommitReady = true;
          },
        });
        if (!velocity.ok || !clusterDepth) return velocity;
        return builder.addComputePass('cluster-lod-hzb-history', {
          when: (frame) =>
            active && passWhen(frame) && frame.clusterLodMainPlan?.occlusion?.ready === true,
          textureReads: [clusterDepth],
          encode(pass, frame) {
            frame.clusterLodMainPlan?.occlusion?.publish(pass);
          },
        });
      };

      const installCoveragePass = (): Result<void, KernelError> => {
        const covTexRes = builder.createTexture('standard-scene-coverage', {
          format: 'rgba16float',
        });
        if (!covTexRes.ok) return covTexRes;
        const covDepthRes = builder.createTexture('standard-scene-coverage-depth', {
          format: 'depth32float',
        });
        if (!covDepthRes.ok) return covDepthRes;
        targets.setExtra?.(SCENE_COVERAGE_EXTRA_SLOT, covTexRes.value);
        return builder.addRasterPass('standard-scene-coverage', {
          when: (frame) => !frame.compositeOnly && active,
          colorAttachments: [
            {
              target: covTexRes.value,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, -1, 3],
            },
          ],
          depthAttachment: {
            target: covDepthRes.value,
            loadOp: 'clear',
            storeOp: 'store',
            clearDepth: 0.0,
          },
          encode(pass, frame) {
            pass.setViewport(0, 0, frame.width, frame.height, 0, 1);
            pass.setScissor(0, 0, frame.width, frame.height);
            let boundShader: ShaderProgramId | undefined;
            for (let i = 0; i < preparedCoverage.length; i++) {
              const p = preparedCoverage[i];
              if (p === undefined) continue;
              const covSlot = covIndirectIndexByDraw[i] ?? -1;
              const instCount = p.item.instanceCount ?? 1;
              if (covSlot < 0 && instCount <= 0) continue;
              const covShaderSet =
                p.item.customSurfaceVelocity !== undefined
                  ? ensureCustomSurfaceVariantShaders(
                      p.item.customSurfaceVelocity,
                      p.kind,
                      'depth32float',
                      p.item.cullMode ?? 'none',
                    )
                  : ensureVariantShaders(
                      p.kind,
                      'depth32float',
                      p.item.cullMode ?? 'none',
                      p.item.vertexStrideBytes,
                    );
              const targetShader = selectVariantShaderForMode(covShaderSet, 'coverage');
              if (targetShader !== boundShader) {
                pass.setShaderPipeline(targetShader, 0, 0, 0);
                boundShader = targetShader;
              }
              emitOneDraw(
                pass,
                p,
                'coverage',
                p.covBg,
                instCount,
                covSlot >= 0 ? covIndirectBuf : undefined,
                covSlot >= 0 ? covSlot * 20 : -1,
              );
            }
          },
        });
      };

      const installAfterBasePassVelocityPass = (): Result<void, KernelError> => {
        const velTexRes = builder.importTexture(
          'standard-scene-velocity',
          {
            format: useRg32 ? 'rg32uint' : 'r32uint',
            ...extentDesc,
          },
          (frame) => ensureVelocityTex(frame, useRg32),
        );
        if (!velTexRes.ok) return velTexRes;
        const velTex = velTexRes.value;
        targets.setExtra?.(SCENE_VELOCITY_EXTRA_SLOT, velTex);
        registeredVelocitySourceByTargets.set(targets, {
          getVelocityViewBytes: () => viewUboBytes,
          isHistoryValid: () => frameHistoryValid,
        });
        const depthTarget = targets.sceneDepth;
        const depthFormat: GPUTextureFormat = depthTarget?.format ?? 'depth32float';
        return builder.addRasterPass('standard-depth-velocity', {
          when: (frame) => !frame.compositeOnly && active,
          colorAttachments: [
            {
              target: velTex,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 0],
            },
          ],
          ...buildVelocityDepthAttachment(depthTarget, 'load', true),
          prepare(frame, res) {
            if (!active) return;
            prepareDraws(frame, res, true);
          },
          encode(pass, frame) {
            if (!active) return;
            const { width: rw, height: rh } = resolveRenderScaledExtent(
              frame.width,
              frame.height,
              frame.renderScale,
              frame.fixedSceneScale,
            );
            pass.setViewport(0, 0, rw, rh, 0, 1);
            pass.setScissor(0, 0, rw, rh);
            emitList(
              pass,
              preparedDynamic,
              useRg32 ? 'vel-rg32-ro' : 'vel-r32-ro',
              depthFormat,
              useIndirectDraws,
            );
            pendingCommitReady = true;
          },
        });
      };

      const velocityPlan = resolveFeatureVelocityPlan(targets, {
        hasCoveragePass,
        emitMaterialClassification,
        prepassCenterDepth,
        prepassDisabled,
        msaaTemporalTarget,
        useIndirectDraws,
        velocityOutputPass,
      });
      if (velocityPlan.outputPass === VelocityOutputPass.BasePass) {
        return ok(undefined);
      }
      if (velocityPlan.useAfterBasePassReadOnly) {
        targets.setExtraMeta?.(
          INSTALL_AFTER_BASE_PASS_VELOCITY_META_KEY,
          installAfterBasePassVelocityPass,
        );
        return ok(undefined);
      }

      // Case 3a (WebGPU 4x MSAA with temporal/motionBlur): write 4x sceneDepth + 4x rgba16float
      // `scene-temporal-msaa` in one pass, then `forward-screen-depth-resolve` resolves depth + motion.
      const primaryRes =
        msaaTemporalTarget !== undefined &&
        msaaTemporalShader !== undefined &&
        targets.sceneDepth !== undefined
          ? installMsaaTemporalPass(msaaTemporalTarget, targets.sceneDepth)
          : installSplitDepthVelocityPasses();
      if (!primaryRes.ok) return primaryRes;

      const installMaterialClassificationPass = (): Result<void, KernelError> => {
        if (!emitMaterialClassification) return ok(undefined);
        const hasDeferredGbuf = targets.extras?.deferredGbufNormalPacked !== undefined;
        const matDepthTarget =
          targets.extras?.[SCENE_VELOCITY_DEPTH_EXTRA_SLOT] ??
          prepassCenterDepth ??
          targets.sceneDepth;
        if (matDepthTarget === undefined) return ok(undefined);
        const matTexRes = builder.createTexture('standard-temporal-upscaler-material-class', {
          format: 'rgba8unorm',
          ...extentDesc,
        });
        if (!matTexRes.ok) return matTexRes;
        targets.setExtra?.(TEMPORAL_UPSCALER_MATERIAL_CLASS_EXTRA_SLOT, matTexRes.value);
        const matDepthFormat = matDepthTarget.format;
        return builder.addRasterPass('standard-material-class', {
          when: (frame) => !frame.compositeOnly && active,
          colorAttachments: [
            {
              target: matTexRes.value,
              loadOp: 'clear',
              storeOp: 'store',
              clearColor: [0, 0, 0, 0],
            },
          ],
          ...buildVelocityDepthAttachment(matDepthTarget, 'load'),
          encode(pass, frame) {
            if (!active) return;
            const { width: rw, height: rh } = resolveRenderScaledExtent(
              frame.width,
              frame.height,
              frame.renderScale,
              frame.fixedSceneScale,
            );
            pass.setViewport(0, 0, rw, rh, 0, 1);
            pass.setScissor(0, 0, rw, rh);
            let boundShader: ShaderProgramId | undefined;
            for (let i = 0; i < preparedCoverage.length; i++) {
              const p = preparedCoverage[i];
              if (p === undefined) continue;
              if (hasDeferredGbuf && p.item.forwardOnlyInDeferred !== true) continue;
              if ((p.item.materialClass ?? 0) <= 0) continue;
              const covSlot = covIndirectIndexByDraw[i] ?? -1;
              const instCount = p.item.instanceCount ?? 1;
              if (covSlot < 0 && instCount <= 0) continue;
              const targetShader = ensureMaterialClassShader(
                p.kind,
                matDepthFormat,
                p.item.cullMode ?? 'none',
                p.item.customSurfaceVelocity,
              );
              if (targetShader === undefined) continue;
              if (targetShader !== boundShader) {
                pass.setShaderPipeline(targetShader, 0, 0, 0);
                boundShader = targetShader;
              }
              emitOneDraw(
                pass,
                p,
                'materialClass',
                p.bg,
                instCount,
                covSlot >= 0 ? covIndirectBuf : undefined,
                covSlot >= 0 ? covSlot * 20 : -1,
              );
            }
          },
        });
      };

      const matClassRes = installMaterialClassificationPass();
      if (!matClassRes.ok) return matClassRes;

      if (hasCoveragePass) {
        const covPass = installCoveragePass();
        if (!covPass.ok) return covPass;
      }

      return ok(undefined);
    },
  };

  return ok({
    feature,
    setDraws(nextDraws: readonly SceneVelocityDrawItem[], useIndirect = false): void {
      draws = nextDraws;
      useIndirectDraws = useIndirect;
      reactiveDrawsActive = nextDraws.some((d) => d.reactive > 0 || d.hasPixelAnimation === true);
      unclassifiedMaterialDrawsActive = nextDraws.some((d) => d.materialClass === 5);
    },
    setActive(next: boolean): boolean {
      const changed = active !== next;
      active = next;
      if (!next) {
        settleTemporalState(false);
        temporalHistory.hasSubmitted = false;
        hasSubmittedElapsedSeconds = false;
      }
      return changed;
    },
    isActive(): boolean {
      return active;
    },
    setVelocityOutputPass(next: VelocityOutputPass | undefined): boolean {
      if (velocityOutputPass === next) return false;
      velocityOutputPass = next;
      return true;
    },
    setEmitCoverage(emit: boolean): boolean {
      if (emitCoverage === emit) return false;
      emitCoverage = emit;
      return true;
    },
    setEmitMaterialClassification(emit: boolean): boolean {
      if (emitMaterialClassification === emit) return false;
      emitMaterialClassification = emit;
      return true;
    },
    emitsMaterialClassification(): boolean {
      return emitMaterialClassification;
    },
    hasUnclassifiedMaterialDraws(): boolean {
      return unclassifiedMaterialDrawsActive;
    },
    setEmitDepthVelocity(emit: boolean): boolean {
      if (emitDepthVelocity === emit) return false;
      emitDepthVelocity = emit;
      return true;
    },
    emitsDepthVelocity(): boolean {
      return emitDepthVelocity;
    },
    hasReactiveDraws(): boolean {
      return reactiveDrawsActive;
    },
    resetHistory(): void {
      settleTemporalState(false);
      temporalHistory.hasSubmitted = false;
      hasSubmittedElapsedSeconds = false;
    },
    getVelocityViewBytes(): Uint8Array {
      return viewUboBytes;
    },
    getVelocityTextureId(): TextureId | undefined {
      return velocityTexId;
    },
    isHistoryValid(): boolean {
      return frameHistoryValid;
    },
    dispose(): void {
      destroyVelocityTex();
      if (indirectBuf !== undefined) {
        assets.destroyBuffer(indirectBuf);
        indirectBuf = undefined;
      }
      if (covIndirectBuf !== undefined) {
        assets.destroyBuffer(covIndirectBuf);
        covIndirectBuf = undefined;
      }
      for (const set of variantShadersByKey.values()) {
        destroyVelocityVariantShaders(assets, set);
      }
      variantShadersByKey.clear();
      for (const prog of matClassShadersByKey.values()) {
        assets.destroyShaderProgram(prog);
      }
      matClassShadersByKey.clear();
      for (const entry of customVariantShadersByKey.values()) {
        destroyVelocityVariantShaders(assets, entry.set);
      }
      customVariantShadersByKey.clear();
      if (alphaSampler !== undefined) {
        assets.destroySampler(alphaSampler);
        alphaSampler = undefined;
      }
      if (fallbackWhiteTex !== undefined) {
        assets.destroyTexture(fallbackWhiteTex);
        fallbackWhiteTex = undefined;
      }
    },
  });
}
