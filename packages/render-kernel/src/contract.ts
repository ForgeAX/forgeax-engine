// Complete public RenderKernel V1 contract backed by the unified Rust `kernel-core` state machine.

import type { FrameRecorder } from './command-stream.js';

/** Required sampled-texture limit for the extended lighting scene layout. */
export const EXTENDED_LIGHTING_REQUIRED_SAMPLED_TEXTURES = 28;
/** Maximum simultaneous reflection probes packed into the scene probe table uniform buffer. */
export const MAX_SCENE_REFLECTION_PROBES = 16;
/** Byte size of `ReflectionProbeTableUniform`: 16-byte header + 16 * 48-byte probe entries + 16-byte pad. */
export const REFLECTION_PROBE_TABLE_UNIFORM_BYTES = 800;

import type {
  DynamicTextureDesc,
  DynamicTextureUploadSource,
  TextureFormatCode,
} from './dynamic-texture.js';
import type { KernelError, Result } from './errors.js';
import type {
  BufferId,
  DynamicTextureId,
  MaterialId,
  MeshId,
  SamplerId,
  ShaderProgramId,
  TextureId,
  TextureOrTempId,
} from './handles.js';
import type { SceneDeltaWriter } from './scene-delta.js';

export type KernelBackendMode = 'wasm';
export type KernelBackendKind = 'rust-wasm-rhi' | 'rust-wgpu-wasm' | 'rust-wgpu-native';

// SRP and the executing host share one culling and receipt contract.
import type {
  FrameSubmitReceipt,
  KernelCullParams,
  KernelCullSummary,
} from '@forgeax/engine-shader/kernel-srp';

export type {
  FrameSubmitReceipt,
  KernelCullParams,
  KernelCullSummary,
  KernelVisibleLightSummary,
} from '@forgeax/engine-shader/kernel-srp';
export {
  CULL_FLAG_COMPUTE_VISIBLE_BOUNDS,
  CULL_FLAG_CULL_LIGHTS,
  CULL_FLAG_INCLUDE_SHADOW_ONLY,
} from '@forgeax/engine-shader/kernel-srp';

export interface KernelSubmeshDesc {
  readonly firstIndex?: number;
  readonly indexCount?: number;
  readonly baseVertex?: number;
  readonly firstVertex?: number;
  readonly vertexCount?: number;
}

export interface KernelMeshVertexStreamDesc {
  readonly offset: number;
  readonly size: number;
  readonly arrayStride: number;
  readonly attributes: readonly GPUVertexAttribute[];
}

export interface KernelMeshCardBoundsDesc {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface KernelMeshCardProjectionDesc {
  readonly origin: readonly [number, number, number];
  readonly u: readonly [number, number, number];
  readonly v: readonly [number, number, number];
  readonly n: readonly [number, number, number];
  readonly width: number;
  readonly height: number;
  readonly depth: number;
  readonly isSplitLayer?: boolean | undefined;
}

export interface KernelMeshCardLayoutDesc {
  readonly bounds: KernelMeshCardBoundsDesc;
  readonly cards: readonly KernelMeshCardProjectionDesc[];
  readonly mostlyTwoSided?: boolean | undefined;
}

export interface KernelMeshDesc {
  readonly vertexLayoutId: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly isUint32Index?: boolean;
  readonly topology?: number;
  readonly submeshes?: readonly KernelSubmeshDesc[];
  /** Optional split vertex stream descriptors packed contiguously in a dedicated vertex buffer. */
  readonly vertexStreams?: readonly KernelMeshVertexStreamDesc[];
  /** Optional cooked offline MeshCardLayout artifact (bypasses runtime GPU VB/IB readback & voxel build). */
  readonly cardLayout?: KernelMeshCardLayoutDesc | undefined;
  readonly label?: string;
}

function isFiniteVec3(v: readonly number[] | undefined): v is readonly [number, number, number] {
  return (
    v !== undefined &&
    v.length === 3 &&
    Number.isFinite(v[0]) &&
    Number.isFinite(v[1]) &&
    Number.isFinite(v[2])
  );
}

function isFinitePositive(v: number): boolean {
  return v > 0 && Number.isFinite(v);
}

function normalizeKernelMeshCardProjection(
  c: KernelMeshCardProjectionDesc,
): KernelMeshCardProjectionDesc | undefined {
  if (
    !isFiniteVec3(c.origin) ||
    !isFiniteVec3(c.u) ||
    !isFiniteVec3(c.v) ||
    !isFiniteVec3(c.n) ||
    !isFinitePositive(c.width) ||
    !isFinitePositive(c.height) ||
    !isFinitePositive(c.depth)
  ) {
    return undefined;
  }
  return {
    origin: [c.origin[0], c.origin[1], c.origin[2]],
    u: [c.u[0], c.u[1], c.u[2]],
    v: [c.v[0], c.v[1], c.v[2]],
    n: [c.n[0], c.n[1], c.n[2]],
    width: c.width,
    height: c.height,
    depth: c.depth,
    ...(c.isSplitLayer !== undefined ? { isSplitLayer: c.isSplitLayer } : {}),
  };
}

/**
 * Normalizes a cooked `MeshCardLayout` artifact into the compact wire shape consumed by
 * `kernel-wgpu` (`NativeMeshCardLayout`). Returns `undefined` if bounds are invalid or no valid
 * cards are present (unless `mostlyTwoSided` is set), allowing clean runtime fallback.
 */
export function toKernelMeshCardLayoutDesc(
  layout:
    | {
        readonly bounds?: {
          readonly min?: readonly number[];
          readonly max?: readonly number[];
        };
        readonly cards?: readonly KernelMeshCardProjectionDesc[];
        readonly mostlyTwoSided?: boolean | undefined;
      }
    | undefined,
  mostlyTwoSided?: boolean,
): KernelMeshCardLayoutDesc | undefined {
  const min = layout?.bounds?.min;
  const max = layout?.bounds?.max;
  if (!isFiniteVec3(min) || !isFiniteVec3(max)) return undefined;
  if (min[0] > max[0] || min[1] > max[1] || min[2] > max[2]) return undefined;
  const rawCards = Array.isArray(layout?.cards) ? layout.cards : [];
  const cards: KernelMeshCardProjectionDesc[] = [];
  for (const c of rawCards) {
    if (cards.length >= 32) break;
    const normalized = normalizeKernelMeshCardProjection(c);
    if (normalized !== undefined) cards.push(normalized);
  }
  const twoSided = mostlyTwoSided ?? layout?.mostlyTwoSided === true;
  if (cards.length === 0 && !twoSided) return undefined;
  return {
    bounds: {
      min: [min[0], min[1], min[2]],
      max: [max[0], max[1], max[2]],
    },
    cards,
    ...(twoSided ? { mostlyTwoSided: true } : {}),
  };
}

/** Native-only storage image. R64Uint has no portable GPUTextureFormat equivalent. */
export const TEXTURE_FORMAT_R64_UINT = 43;

export interface KernelTextureDesc {
  readonly width: number;
  readonly height: number;
  readonly format: TextureFormatCode | typeof TEXTURE_FORMAT_R64_UINT;
  readonly usage?: number;
  readonly mipLevelCount?: number;
  readonly arrayLayerCount?: number;
  readonly sampleCount?: 1 | 4;
  /** Texture dimensionality (defaults to `'2d'`; `'3d'` uses `arrayLayerCount` as depth slices). */
  readonly dimension?: '2d' | '3d';
  /** Cube sampling on the RHI compatibility profile requires a cube binding view. */
  readonly textureBindingViewDimension?: 'cube';
  /** Optional existing TextureId to update in-place via writeTexture when dimensions/format match. */
  readonly updateTextureId?: TextureId;
  /** When true on a 6-layer RGBA16F cubemap, run native GGX PMREM + irradiance prefiltering. */
  readonly prefilterEnvCubemap?: boolean;
  /** Optional Gaussian pre-blur sigma applied before PMREM prefiltering (radians). */
  readonly prefilterBlurSigma?: number;
  readonly label?: string;
}

export interface KernelBufferDesc {
  readonly size: number;
  readonly usage: number;
  readonly label?: string;
}

export interface KernelSamplerDesc {
  readonly magFilter?: GPUFilterMode;
  readonly minFilter?: GPUFilterMode;
  readonly mipmapFilter?: GPUMipmapFilterMode;
  readonly addressModeU?: GPUAddressMode;
  readonly addressModeV?: GPUAddressMode;
  readonly addressModeW?: GPUAddressMode;
  readonly compare?: GPUCompareFunction;
  readonly maxAnisotropy?: number;
  readonly lodMinClamp?: number;
  readonly lodMaxClamp?: number;
  readonly label?: string;
}

export type KernelBlendMode =
  | 'none'
  | 'alpha'
  | 'premultiplied'
  | 'additive'
  | 'multiply'
  | 'subtractive';

export interface KernelColorTargetDesc {
  readonly format: GPUTextureFormat;
  readonly blendMode?: KernelBlendMode;
  readonly blendState?: GPUBlendState;
  readonly writeMask?: number;
}

export interface KernelStencilFaceState {
  readonly compare?: GPUCompareFunction;
  readonly failOp?: GPUStencilOperation;
  readonly depthFailOp?: GPUStencilOperation;
  readonly passOp?: GPUStencilOperation;
}

export interface KernelDepthStencilDesc {
  readonly format: GPUTextureFormat;
  readonly depthWriteEnabled?: boolean;
  readonly depthCompare?: GPUCompareFunction;
  readonly depthBias?: number;
  readonly depthBiasSlopeScale?: number;
  readonly depthBiasClamp?: number;
  readonly stencilFront?: KernelStencilFaceState;
  readonly stencilBack?: KernelStencilFaceState;
  readonly stencilReadMask?: number;
  readonly stencilWriteMask?: number;
}

export interface KernelCustomMaterialLayoutEntry {
  readonly binding: number;
  readonly visibility: 'vertex' | 'fragment' | 'vertex-fragment';
  readonly kind:
    | 'uniform-buffer'
    | 'read-only-storage-buffer'
    | 'texture-2d'
    | 'texture-3d'
    | 'texture-cube'
    | 'texture-2d-array'
    | 'texture-depth-2d'
    | 'texture-external'
    | 'sampler-filtering'
    | 'sampler-non-filtering'
    | 'sampler-comparison';
}

export type KernelCustomMaterialBinding =
  | {
      readonly binding: number;
      readonly kind: 'texture';
      readonly textureId?: TextureId | undefined;
      readonly cubeView?: boolean | undefined;
    }
  | {
      readonly binding: number;
      readonly kind: 'external-texture';
      /** Id set through `setExternalTexture` on a kernel that owns its WebGPU device. */
      readonly externalId?: number | undefined;
    }
  | {
      readonly binding: number;
      readonly kind: 'sampler';
      readonly samplerId?: SamplerId | undefined;
    }
  | {
      readonly binding: number;
      readonly kind: 'buffer';
      readonly bufferId?: BufferId | undefined;
      readonly offset?: number | undefined;
      readonly size?: number | undefined;
    };

/** One declared layout entry, in `GPUBindGroupLayoutEntry` shape. */
export interface KernelBindGroupLayoutEntry {
  readonly binding: number;
  /** `GPUShaderStage` flags. Absent: every stage of the program. */
  readonly visibility?: number;
  readonly buffer?: {
    readonly type?: GPUBufferBindingType;
    readonly hasDynamicOffset?: boolean;
    readonly minBindingSize?: number;
    readonly size?: number;
  };
  readonly sampler?: { readonly type?: GPUSamplerBindingType };
  readonly texture?: {
    readonly sampleType?: GPUTextureSampleType;
    readonly viewDimension?: GPUTextureViewDimension;
    readonly multisampled?: boolean;
  };
  readonly storageTexture?:
    | {
        readonly access?: GPUStorageTextureAccess;
        readonly format: GPUTextureFormat;
        readonly viewDimension?: GPUTextureViewDimension;
      }
    | { readonly access: 'atomic'; readonly format: 'r64uint'; readonly viewDimension?: '2d' };
}

export interface KernelShaderProgramDesc {
  readonly code: string;
  readonly vertexEntryPoint?: string;
  readonly fragmentEntryPoint?: string;
  readonly computeEntryPoint?: string;
  readonly layoutFamilyId: number;
  /**
   * Optional extra `@group(1)` bindings (`binding >= 1`) for `LAYOUT_FAMILY_SCENE_4BGL` shaders.
   * `@group(1) @binding(0)` remains the per-material uniform buffer; `@group(0/2/3)` stay shared
   * with standard 4-BGL pipelines.
   */
  readonly customMaterialLayout?: readonly KernelCustomMaterialLayoutEntry[];
  /**
   * Declared layout of every bind group, for programs outside `LAYOUT_FAMILY_SCENE_4BGL`.
   * With it a binding set built from the declaration always matches; without it each group
   * holds only the bindings the entry points statically use, and a set must match that exactly.
   */
  readonly bindGroupLayouts?: readonly (readonly KernelBindGroupLayoutEntry[])[];
  readonly vertexBufferLayouts?: readonly GPUVertexBufferLayout[];
  /**
   * Optional cap on bound split vertex streams when a mesh uses `KernelMeshDesc.vertexStreams`
   * (e.g. `1` for position-only depth prepass, `2` for shadow caster, `3` for masked depth).
   */
  readonly maxVertexStreamCount?: number;
  /**
   * Optional explicit bitmask of split vertex stream indices to bind when a mesh uses
   * `KernelMeshDesc.vertexStreams` (e.g. `0b101` binds stream 0 + stream 2 while skipping stream 1).
   * Takes precedence over `maxVertexStreamCount` when set.
   */
  readonly vertexStreamMask?: number;
  readonly colorFormats?: readonly GPUTextureFormat[];
  /** Per-target MRT color state descriptors (overrides `colorFormats` when present). */
  readonly colorTargets?: readonly KernelColorTargetDesc[];
  readonly depthFormat?: GPUTextureFormat;
  /** Explicit depth-stencil pipeline state (overrides `depthFormat` defaults when present). */
  readonly depthStencil?: KernelDepthStencilDesc;
  readonly sampleCount?: 1 | 4;
  readonly alphaToCoverage?: boolean;
  readonly blendMode?: KernelBlendMode;
  readonly blendState?: GPUBlendState;
  readonly cullMode?: GPUCullMode;
  readonly frontFace?: GPUFrontFace;
  readonly primitiveTopology?:
    | 'triangle-list'
    | 'triangle-strip'
    | 'line-list'
    | 'line-strip'
    | 'point-list';
  /** When true on a depth-only (`colorFormats: []`) shader, eagerly compiles the real depth-only PSO on registration. */
  readonly prewarmDepthOnly?: boolean;
  readonly label?: string;
}

export interface KernelReadbackResult {
  readonly width: number;
  readonly height: number;
  readonly format: GPUTextureFormat;
  readonly pixels: Uint8Array;
}

export interface HzbCullCounters {
  readonly earlyVisible: number;
  readonly earlyCulled: number;
  readonly lateDisoccluded: number;
  readonly lateOccluded: number;
}

export interface HzbMipReadback {
  readonly mipLevel: number;
  readonly width: number;
  readonly height: number;
  readonly data: Float32Array;
}

export interface KernelHzbInfo {
  readonly width: number;
  readonly height: number;
  readonly mipCount: number;
}

export interface KernelHzbController {
  getPrevHzbInfo(): KernelHzbInfo | undefined;
  readPrevHzbMip(mipLevel: number): Promise<HzbMipReadback | undefined>;
  readCullCounters(): Promise<HzbCullCounters | undefined>;
  getPyramidMemoryBytes(): number;
  isHistoryValid(): boolean;
}

export interface KernelMaterialDesc {
  readonly shaderProgramId: ShaderProgramId;
  readonly layoutFamilyId: number;
  readonly renderStateBits: number;
  readonly variantFlags?: number;
  readonly queue?: number;
  readonly baseColorTextureId?: TextureId;
  readonly normalTextureId?: TextureId;
  readonly metallicRoughnessTextureId?: TextureId;
  readonly emissiveTextureId?: TextureId;
  readonly occlusionTextureId?: TextureId;
  readonly samplerId?: SamplerId;
  readonly dynamicTextureIds?: readonly DynamicTextureId[];
  /** Custom `@group(1)` bindings matching the shader's `customMaterialLayout` (`binding >= 1`). */
  readonly customBindings?: readonly KernelCustomMaterialBinding[];
  readonly label?: string;
}

/** One outstanding native submission. Only its real receipt advances frame history.
 * Call finish(true) before another draw can mutate the prepared frame. */
export interface PendingFrameSubmission {
  finish(wait: boolean): Result<FrameSubmitReceipt, KernelError> | undefined;
}

/** An empty poll keeps the ticket live. Commit or discard each owner's history once. */
export function pendingFrameSubmission(
  read: PendingFrameSubmission['finish'],
): PendingFrameSubmission {
  let settled: Result<FrameSubmitReceipt, KernelError> | undefined;
  return { finish: (wait) => (settled ??= read(wait)) };
}

/** Resources created and owned by the kernel, including native desktop devices. */
export interface KernelOwnedAssetApi {
  /** Whether `createMesh` natively binds multi-buffer `KernelMeshDesc.vertexStreams`. */
  readonly supportsSplitVertexStreams?: boolean;
  createMesh(
    desc: KernelMeshDesc,
    vertexBytes: Uint8Array,
    indexBytes?: Uint8Array,
  ): Result<MeshId, KernelError>;
  updateMeshVertices?(id: MeshId, vertexBytes: Uint8Array): Result<void, KernelError>;
  updateMeshIndices?(
    id: MeshId,
    indexBytes: Uint8Array,
    byteOffset?: number,
  ): Result<void, KernelError>;
  updateMeshSubmeshes?(
    id: MeshId,
    submeshes: readonly KernelSubmeshDesc[],
  ): Result<void, KernelError>;
  destroyMesh(id: MeshId): Result<void, KernelError>;

  /** True when the backend executes `prefilterEnvCubemap` natively off the JS thread. */
  readonly nativeEnvPrefilter?: boolean;
  createTexture(desc: KernelTextureDesc, initialBytes?: Uint8Array): Result<TextureId, KernelError>;
  uploadTextureExternalImage?(
    id: TextureId,
    source: unknown,
    options: {
      readonly width: number;
      readonly height: number;
      readonly flipY?: boolean | undefined;
      readonly premultipliedAlpha?: boolean | undefined;
    },
  ): Result<void, KernelError>;
  destroyTexture(id: TextureId): Result<void, KernelError>;

  createDynamicTexture(desc: DynamicTextureDesc): Result<DynamicTextureId, KernelError>;
  /**
   * Returns `ok(true)` if dimensions changed and physical TextureView was reallocated,
   * or `ok(false)` for zero-rebuild same-size in-place update / unchanged revision.
   */
  uploadDynamicTexture(
    id: DynamicTextureId,
    revision: number,
    width: number,
    height: number,
    source: DynamicTextureUploadSource,
  ): Result<boolean, KernelError>;
  /**
   * Enqueues a non-blocking same-size dynamic texture upload in FIFO order without draining the
   * render thread. Callers must only use this when dimensions match the existing texture; use
   * `uploadDynamicTexture` on first upload or resize so View reallocation is observed.
   */
  uploadDynamicTextureAsync?(
    id: DynamicTextureId,
    revision: number,
    width: number,
    height: number,
    source: DynamicTextureUploadSource,
  ): Result<void, KernelError>;
  destroyDynamicTexture(id: DynamicTextureId): Result<void, KernelError>;

  createBuffer(desc: KernelBufferDesc, initialBytes?: Uint8Array): Result<BufferId, KernelError>;
  writeBuffer(id: BufferId, offset: number, bytes: Uint8Array): Result<void, KernelError>;
  destroyBuffer(id: BufferId): Result<void, KernelError>;
  /** Starts a non-blocking async GPU->CPU buffer readback and returns a poll ticket (0-stall PreExposure). */
  beginReadBuffer?(id: BufferId, size: number): number | undefined;
  /** Non-blockingly polls a ticket from `beginReadBuffer`; returns bytes when ready or `undefined` while pending. */
  pollReadBuffer?(ticketId: number): Uint8Array | undefined;

  createSampler(desc: KernelSamplerDesc): Result<SamplerId, KernelError>;
  destroySampler(id: SamplerId): Result<void, KernelError>;

  registerShaderProgram(desc: KernelShaderProgramDesc): Result<ShaderProgramId, KernelError>;
  destroyShaderProgram(id: ShaderProgramId): Result<void, KernelError>;

  createMaterial(
    desc: KernelMaterialDesc,
    initialParamBytes: Uint8Array,
  ): Result<MaterialId, KernelError>;
  destroyMaterial(id: MaterialId): Result<void, KernelError>;
}

/** Scene data the executor keeps on the device only while a culling consumer asks for it. */
export interface KernelSceneCulling {
  /** Creates or frees the per-row world-bounds buffer that `bindSceneBounds` names. */
  setBoundsEnabled(enabled: boolean): void;
  /** Bytes of the world-bounds buffer; 0 while it is not enabled. */
  boundsBytes(): number;
  /** Whether the device can draw indirectly with a first instance, which occluded draws need. */
  supportsIndirectDraws(): boolean;
  /** Creates or frees the buffers behind occluded draws (`bindSceneOcclusionDraws`). */
  setIndirectDrawsEnabled(enabled: boolean): void;
  /** Bytes of the occluded draws' buffers; 0 while they are not enabled. */
  indirectDrawsBytes(): number;
}

export type KernelFrameReadbackUnavailableReason =
  | 'none'
  | 'missing-handle-api'
  | 'missing-buffer-handle'
  | 'create-failed'
  | 'kernel-disposed';

export interface KernelFrameReadbackPoolStats {
  readonly maxSlots: number;
  readonly totalSlots: number;
  readonly availableSlots: number;
  readonly stagedInFrameSlots: number;
  readonly pendingMapSlots: number;
  readonly mappedUnconsumedSlots: number;
  readonly retiringSlots: number;
  readonly residentBytes: number;
  readonly peakInFlightSlots: number;
  readonly buffersCreated: number;
  readonly buffersDestroyed: number;
  readonly mapAsyncCalls: number;
  readonly saturatedDrops: number;
  readonly allocationFailures: number;
  readonly capabilityAvailable: boolean;
  readonly unavailableReason: KernelFrameReadbackUnavailableReason;
}

export interface KernelAssetApi extends KernelOwnedAssetApi {
  /** Request preparation of a hidden forward surface without submitting an object or a draw. */
  prewarmSurfacePipeline?(meshId: MeshId, materialId: MaterialId, queue: number): void;
  readonly sceneLighting?: KernelSceneLighting;
  readonly sceneCulling?: KernelSceneCulling;
  getShaderProgramCode?(id: ShaderProgramId): string | undefined;
  setForwardScreenSkylight?(bytes: Uint8Array): void;
  setForwardScreenSkySh?(bytes: Uint8Array): void;
  setForwardScreenPrefilter?(texId: TextureId | undefined): void;
  /** Binds the scene multi-probe CubeUV PMREM 2D-array texture and 800-byte probe table UBO (`forward_extras`). */
  setReflectionProbes?(
    ids: { readonly pmremArray: TextureId; readonly table: BufferId } | undefined,
  ): void;
  /** Binds Group 2 typed shadow arrays (`@binding(2)` CSM, `@binding(22)` Spot, `@binding(23)` Point); 0 restores fallback. */
  setSceneShadowArrays?(
    csmTexId: TextureId | 0,
    spotTexId: TextureId | 0,
    pointTexId: TextureId | 0,
  ): void;
  /** Phase-1 compatibility wrapper forwarding single CSM shadow texture id to `setSceneShadowArrays(texId, 0, 0)`. */
  setSceneShadowMap?(texId: TextureId | 0): void;
  /** Binds Group 2 Heitz 64x64 `rgba16float` LTC LUT textures (`@binding(24)` Lambert, `@binding(25)` GGX); 0 restores fallback. */
  setSceneLtcTextures?(lambertTexId: TextureId | 0, ggxTexId: TextureId | 0): void;
  /** Binds Group 2 inline planar reflection texture (`@binding(26)`) and 112-byte uniform buffer (`@binding(27)`); 0 restores fallback. */
  setScenePlanarReflection?(reflectionTexId: TextureId | 0, uniformBufId: BufferId | 0): void;
  uploadVisibleSurfaceData?(
    visibleSurfaceRows: Uint32Array,
    prevObjectsBytes: Uint8Array,
    temporalViewBytes: Uint8Array,
    twoPhase?: {
      readonly width: number;
      readonly height: number;
      readonly currVp: Float32Array;
      readonly prevVp: Float32Array;
      readonly resetHzb: boolean;
    },
  ): void;
  uploadOcclusionCullingData?(
    objectBoundsBytes: Uint8Array,
    byteLength: number,
    twoPhase?: {
      readonly width: number;
      readonly height: number;
      readonly currVp: Float32Array;
      readonly prevVp: Float32Array;
      readonly resetHzb: boolean;
      readonly frustumCullEnabled?: boolean | undefined;
    },
  ): void;
  getSceneRowToObjectId?(): ArrayLike<number>;
  getHzbController?(): KernelHzbController | undefined;
  resetVisibleSurfaceHzb?(): void;
  discardReadbackTicket?(
    ticketId: number,
    options?: { readonly retireSlot?: boolean | undefined },
  ): void;
  updateMaterialParams?(id: MaterialId, paramBytes: Uint8Array): Result<void, KernelError>;

  /** Uploads GPU skeletal joint palette matrices (64B mat4 per slot) for skinned 4-BGL meshes. */
  setSkinJoints?(slotOffset: number, jointMatrices: Float32Array): Result<void, KernelError>;

  /** Releases the id of an imported texture without destroying the caller's GPU texture. */
  unregisterBorrowedTexture?(id: TextureId): void;
  /** Overrides or clears a mesh's slot-0 GPU vertex buffer (e.g. Cloth/Flesh/GpuMeshVertexSource). */
  setMeshExternalVertexBuffer?(
    id: MeshId,
    bufferId: BufferId | undefined,
  ): Result<void, KernelError>;
  /** Writes a sub-region of an owned texture (e.g. RGBA32Uint pose palette upload). */
  writeTextureRegion?(
    id: TextureId,
    data: ArrayBuffer | ArrayBufferView,
    layout: {
      readonly offset?: number | undefined;
      readonly bytesPerRow: number;
      readonly rowsPerImage?: number | undefined;
    },
    origin: { readonly x: number; readonly y: number; readonly z: number },
    size: { readonly width: number; readonly height: number; readonly depthOrArrayLayers: number },
  ): Result<void, KernelError>;
  /** Reads bytes back from a GPU buffer (used by feature `readbacks`, e.g. Cloth/Flesh `observeVertex`). */
  readBuffer?(id: BufferId, size: number): Promise<Uint8Array | undefined>;
  beginReadBuffer?(id: BufferId, size: number): number | undefined;
  pollReadBuffer?(ticketId: number): Uint8Array | undefined;
  scheduleFrameReadBuffer?(id: BufferId, size: number): number | undefined;
  abandonStagedFrameReadBuffer?(ticketId: number): void;
  trimIdleFrameReadbackPool?(): void;
  releaseFrameReadbackPool?(): void;
  getFrameReadbackPoolStats?(): KernelFrameReadbackPoolStats;
  configureFrameReadbackPool?(options: { readonly maxSlots?: number | undefined }): void;
  /** The browser `GPUDevice` of a kernel that owns a WebGPU device. */
  nativeGpuDevice?(): GPUDevice | undefined;
  /**
   * Binds a 2D `GPUTexture` created on `nativeGpuDevice()` as a texture id. The caller keeps
   * the texture alive and releases the id with `unregisterBorrowedTexture`.
   */
  importGpuTexture?(texture: GPUTexture): Result<TextureId, KernelError>;
  /**
   * Binds a `GPUExternalTexture` imported on `nativeGpuDevice()` under `externalId` for custom
   * bindings of kind `external-texture`, or clears it. The browser expires the handle after the
   * current task, so it is set again before each frame that samples it.
   */
  setExternalTexture?(
    externalId: number,
    external: GPUExternalTexture | undefined,
  ): Result<void, KernelError>;
  /**
   * Copies a browser image source into mip 0 of a texture this kernel created with
   * `COPY_DST | RENDER_ATTACHMENT`. Present only on a kernel that owns a browser device.
   */
  copyExternalImageToTexture?(
    id: TextureId,
    source: KernelExternalImageSource,
    width: number,
    height: number,
    options?: {
      readonly flipY?: boolean | undefined;
      readonly premultipliedAlpha?: boolean | undefined;
    },
  ): Result<void, KernelError>;
}

/** A browser object whose pixels a kernel that owns a browser device can copy into a texture. */
export type KernelExternalImageSource =
  | HTMLVideoElement
  | VideoFrame
  | HTMLCanvasElement
  | OffscreenCanvas
  | ImageBitmap
  | HTMLImageElement
  | ImageData;

/** Kernel resources bound as the scene's IES and cookie arrays and per-light modifier rows. */
export interface KernelSceneLightModifierIds {
  readonly ies: TextureId | undefined;
  readonly cookie: TextureId | undefined;
  readonly sampler: SamplerId;
  readonly info: BufferId;
}

/**
 * Scene light modulation on an executor that binds kernel resources by id. Present only when
 * the device can carry the extended-lighting bindings.
 */
/** Observes the WebGPU device of a kernel that owns it; RHI Debug's recorder is one. */
export interface KernelGpuDeviceObserver {
  /**
   * Called before the kernel creates any resource on the device; a returned promise is
   * awaited. A WebGL2 kernel has no GPUDevice: when the host also has WebGPU, a headless WebGPU
   * twin of the kernel receives the same state changes and frame words, and its device is
   * reported instead. Without WebGPU on the host this is never called.
   */
  deviceCreated(device: GPUDevice): void | Promise<void>;
  /** Called after the kernel submitted a frame's commands. */
  frameSubmitted?(): void;
  /**
   * The reported device stopped showing the kernel's frames: the WebGPU twin of a WebGL2
   * kernel failed a call or allocated another id. Called once; `frameSubmitted` stops.
   */
  deviceRetired?(reason: string): void;
  /**
   * Lets a WebGL2 kernel that can report no device (no WebGPU on the host, so no twin) keep a
   * journal of its calls within this many bytes instead.
   */
  readonly journalBudgetBytes?: number | undefined;
  /**
   * Called once, in place of `deviceCreated`, when the kernel keeps a journal. `read` returns
   * the journal up to the last submitted frame, or why there is none; re-executing it on a
   * WebGPU kernel under a recorder yields the frame's tape.
   */
  journalCreated?(
    read: () =>
      | { readonly ok: true; readonly bytes: Uint8Array }
      | { readonly ok: false; readonly reason: string },
  ): void;
}

export interface KernelSceneLighting {
  /** Projection helpers compiled into every scene shader registered afterwards. */
  setProjectionSource(wgsl: string): void;
  setLightModifiers(ids: KernelSceneLightModifierIds | undefined): void;
  setLightFunctionAtlas(
    ids: { readonly atlas: TextureId; readonly info: BufferId } | undefined,
  ): void;
  getLightModifiers?(): KernelSceneLightModifierIds | undefined;
  getLightFunctionAtlas?(): { readonly atlas: TextureId; readonly info: BufferId } | undefined;
  /**
   * Binds the cloud layer's Beer shadow map for surfaces, or none. The view's
   * `cloudShadow` input says whether and how a surface reads it.
   */
  setCloudShadowMap(id: TextureId | undefined): void;
  /** Binds the scene multi-probe CubeUV PMREM 2D-array texture and 800-byte probe table uniform buffer. */
  setReflectionProbes?(
    ids: { readonly pmremArray: TextureId; readonly table: BufferId } | undefined,
  ): void;
  /** Writes tightly packed texels to one mip of one array layer. */
  writeTextureLayer(
    id: TextureId,
    mipLevel: number,
    layer: number,
    bytes: Uint8Array,
  ): Result<void, KernelError>;
}

export interface KernelDirectCustomDrawTexture {
  readonly slot: number;
  readonly textureId: TextureOrTempId;
  readonly depthAspect?: boolean | undefined;
  readonly cubeView?: boolean | undefined;
  readonly samplerSlot?: number | undefined;
  readonly samplerId?: SamplerId | undefined;
}

export interface KernelDirectCustomDrawDesc {
  readonly colorTargets: readonly TextureOrTempId[];
  readonly depthTarget?: TextureId | undefined;
  readonly clearColorOp: 'clear' | 'load';
  readonly clearDepthOp?: 'clear' | 'load' | undefined;
  readonly clearColor: readonly [number, number, number, number];
  readonly viewport?: readonly [number, number, number, number] | undefined;
  readonly scissor?: readonly [number, number, number, number] | undefined;
  readonly shaderId: ShaderProgramId;
  readonly meshId: MeshId;
  readonly indexCount: number;
  readonly vertexCount: number;
  readonly isUint32Index: boolean;
  readonly firstIndex: number;
  readonly baseVertex: number;
  readonly firstVertex: number;
  readonly uniformSlot?: number | undefined;
  readonly uniformBytes?: Uint8Array | undefined;
  readonly textures: readonly KernelDirectCustomDrawTexture[];
  /** When true, generates GPU mipmaps for any `colorTargets` allocated with `mipLevelCount > 1`. */
  readonly generateMips?: boolean | undefined;
  readonly flush?: boolean | undefined;
}

export interface KernelDirectClearDesc {
  readonly colorTargets: readonly TextureOrTempId[];
  readonly depthTarget?: TextureId | undefined;
  readonly clearColor: boolean;
  readonly clearDepth: boolean;
  readonly clearValue: readonly [number, number, number, number];
  readonly flush?: boolean | undefined;
}

/**
 * Minimal cross-backend kernel execution surface shared by WebGPU/Dawn and
 * Browser WebGL2 WASM closure (`WasmWgpuRenderKernel`), and Desktop Native
 * (`NativeRenderKernel`). Declarative `CompiledKernelGraph` executes identically on any target
 * implementing this interface.
 */
export interface RenderKernelExecutionTarget {
  readonly backendKind: KernelBackendKind;
  readonly assets?: Partial<KernelAssetApi>;
  /** Whether this backend supports compute shaders (`DownlevelFlags::COMPUTE_SHADERS` & non-zero workgroups). */
  readonly supportsCompute?: boolean | (() => boolean);
  /** Whether this backend supports the fixed 4-BGL storage-buffer scene layout (`LAYOUT_FAMILY_SCENE_4BGL`). */
  readonly supportsScene4Bgl?: boolean | (() => boolean);
  /** Prefer separate opaque programs for materials without physical layers. */
  readonly prefersSpecializedOpaquePbr?: boolean;
  /** Uniform shadow receivers can fetch raw depth quads with textureGather. */
  readonly supportsUniformShadowGather?: boolean;
  /** The current device enabled WGSL shader-f16. */
  readonly supportsShaderF16?: boolean;
  /** Enabled device features; adapter support alone is insufficient. */
  readonly textureCompressionBc?: boolean;
  readonly textureCompressionEtc2?: boolean;
  readonly textureCompressionAstc?: boolean;
  readonly float32Filterable?: boolean;
  timestampPeriodNanoseconds?(): number | undefined;
  /** False only for known empty scene probe and planar bindings. Unknown keeps the full path. */
  readonly hasSceneReflectionBindings?: boolean | undefined;
  /** Whether this backend carries forward-extras bindings (`17..=21`: HZB, SSR history, SSAO mask, probes). */
  readonly supportsForwardExtras?: boolean | (() => boolean);
  /** Whether this backend carries extended-lighting bindings (`8..=13, 15`: light functions, cookies, IES, cloud shadow). */
  readonly supportsExtendedLighting?: boolean | (() => boolean);
  /** Enabled typed reads and writes for single-sample 16-bit float storage textures. */
  readonly supportsR16FloatStorageLoad?: boolean | (() => boolean);
  readonly supportsRg16FloatStorageLoad?: boolean | (() => boolean);
  readonly supportsRgba16FloatStorageLoad?: boolean | (() => boolean);
  readonly supportsDepth32FloatStencil8?: boolean | (() => boolean);
  readonly supportsRg11b10ufloatRenderable?: boolean | (() => boolean);
  /** Whether the adapter supports `texture_depth_cube_array` (`@binding(23)` point shadows). */
  readonly supportsCubeArrayDepth?: boolean | (() => boolean);
  /** Whether `rgba16float` textures support linear filtering (hardware bilinear LTC LUT sampling). */
  readonly float16Filterable?: boolean | (() => boolean);
  readonly r16floatRenderable?: boolean | (() => boolean);
  readonly rg16floatRenderable?: boolean | (() => boolean);
  readonly rgba16floatRenderable?: boolean | (() => boolean);
  readonly rgba32floatRenderable?: boolean | (() => boolean);
  readonly supportsPrimitiveIndex?: boolean | (() => boolean);
  /** The active native device can atomically update one packed depth and identity word. */
  readonly supportsTextureAtomic64?: boolean;
  readonly maxColorAttachments?: number | (() => number);
  readonly maxColorAttachmentBytesPerSample?: number | (() => number);
  deviceLimits?(): Readonly<Record<string, number>> | undefined;
  peakMeshRetiringBytes?(): number | undefined;
  /** Whether this backend maintains a hardware-ray-traced scene TLAS (`BINDING_KIND_SCENE_TLAS`). */
  readonly supportsSceneAccel?: boolean | (() => boolean);
  /** Updates runtime camera-centered TLAS culling policy for hardware ray tracing. */
  setRtCullConfig?(config: KernelRtCullConfig | undefined): void;
  /** Latest native Lumen HWRT, Surface Cache, and Skinned RT runtime telemetry snapshot. */
  getLumenRuntimeStats?(): KernelLumenRuntimeStats | undefined;
  /** Binds Group 2 typed shadow arrays (`@binding(2)` CSM, `@binding(22)` Spot, `@binding(23)` Point); 0 restores fallback. */
  setSceneShadowArrays?(
    csmTexId: TextureId | 0,
    spotTexId: TextureId | 0,
    pointTexId: TextureId | 0,
  ): void;
  /** Phase-1 compatibility wrapper forwarding single CSM shadow texture id to `setSceneShadowArrays(texId, 0, 0)`. */
  setSceneShadowMap?(texId: TextureId | 0): void;
  /** Binds Group 2 Heitz 64x64 `rgba16float` LTC LUT textures (`@binding(24)` Lambert, `@binding(25)` GGX); 0 restores fallback. */
  setSceneLtcTextures?(lambertTexId: TextureId | 0, ggxTexId: TextureId | 0): void;
  /** Binds Group 2 inline planar reflection texture (`@binding(26)`) and 112-byte uniform buffer (`@binding(27)`); 0 restores fallback. */
  setScenePlanarReflection?(reflectionTexId: TextureId | 0, uniformBufId: BufferId | 0): void;
  /**
   * Bytes of device memory the kernel holds in its own meshes, textures, buffers, material
   * uniforms and acceleration structures, as it accounts them. Borrowed textures and graph
   * transients are not counted. Undefined once the kernel is disposed.
   */
  gpuMemoryBytes?(): number | undefined;
  /**
   * Resolves when the device has finished everything submitted before this call, and also once
   * the kernel is disposed or its device is lost, since nothing more completes.
   */
  onSubmittedWorkDone?(): Promise<void>;
  /** Physical extent of a backend-owned window, independent of the scene render extent. */
  getWindowPhysicalSize?(): Result<readonly [number, number], KernelError>;
  beginSceneDelta?(minBytes?: number): SceneDeltaWriter;
  commitSceneDelta?(writer: SceneDeltaWriter): Result<number, KernelError>;
  beginFrame(
    frameId: number,
    surfaceWidth: number,
    surfaceHeight: number,
  ): Result<FrameRecorder, KernelError>;
  cull(params: KernelCullParams): Result<KernelCullSummary, KernelError>;
  submitFrame(recorder: FrameRecorder): Result<FrameSubmitReceipt, KernelError>;
  /** Opt in only when one acquired reply covers both scene publication and display.
   * The caller must resolve it before another scene write or frame preparation. */
  readonly supportsQueuedSceneDelta?: boolean;
  /** Optional final display handoff. Other consumers keep synchronous receipts. */
  enqueueFrame?(
    recorder: FrameRecorder,
    culls: readonly KernelCullParams[],
    delta?: SceneDeltaWriter,
  ): Result<PendingFrameSubmission, KernelError>;
  /**
   * Names GPU passes by the label id they begin with (index 0 is the unnamed pass), so a
   * frame capture shows graph pass names.
   */
  setPassLabels?(labels: readonly string[]): void;
  /** Enables or disables native GPU timestamp pass timing (opt-in; zero overhead when off). */
  enablePassTiming?(maxPasses?: number, maxFrames?: number): boolean;
  /** Returns latest resolved GPU pass timing JSON (schema 1.0), or `''` if unavailable. */
  takePassTimingJson?(): string;
  preparePipelinedRecorder?(
    frameId: number,
    surfaceWidth: number,
    surfaceHeight: number,
  ): FrameRecorder;
  submitPipelinedFrameAsync?(
    recorder: FrameRecorder,
    payload?: {
      readonly delta?: SceneDeltaWriter | undefined;
      readonly culls?: readonly KernelCullParams[] | undefined;
    },
  ): Result<number, KernelError>;
  readbackTicket?(ticketId: number): Promise<Result<KernelReadbackResult, KernelError>>;
  readbackTicketSync?(ticketId: number): Result<KernelReadbackResult, KernelError>;
  abortInFlightReadbacks?(): void;
  recoverDevice?(): Result<number, KernelError>;
  flush?(): Result<void, KernelError>;
  trimPoolTextures?(): Result<number, KernelError>;
  /** Registers a listener invoked before `trimPoolTextures()` reclaims kernel pool resources. */
  registerTrimListener?(listener: () => void): () => void;
  /** Fast batched single-draw custom GLSL pass bypassing FrameRecorder & RenderGraph. */
  executeDirectCustomDraw?(desc: KernelDirectCustomDrawDesc): Result<void, KernelError>;
  /** Fast batched render-target clear pass bypassing FrameRecorder & RenderGraph. */
  executeDirectClear?(desc: KernelDirectClearDesc): Result<void, KernelError>;
  /** Flushes any deferred batched direct commands to the GPU queue. */
  flushDeferredCommands?(): Result<void, KernelError>;
  /** Begins a frame batch: the views submitted until it ends are one frame to observers. */
  beginFrameBatch?(): void;
  /** Ends the frame batch and reports its submitted views as one frame. */
  endFrameBatch?(): Result<void, KernelError>;
  /** Closes every open frame batch after an error; views already submitted stay submitted. */
  abortFrameBatch?(): void;
  /** Begins an observer frame scope so helper GPU submits coalesce into one `frameSubmitted`. */
  beginObserverFrame?(): void;
  /** Ends an observer frame scope and fires `frameSubmitted` once if any GPU work submitted. */
  endObserverFrame?(): void;
}

/** UE 5.9.0-aligned Surface Cache telemetry snapshot (15 core fields + occupancy & oversubscription). */
export interface KernelSurfaceCacheStats {
  readonly atlasSize: number;
  readonly meshCardsCount: number;
  readonly cardsCount: number;
  readonly pagesCount: number;
  readonly capturedThisFrame: number;
  readonly culledCards: number;
  readonly downgradedCards: number;
  readonly evictedPages: number;
  readonly feedbackRequestsReceived: number;
  readonly feedbackHiresUpgrades: number;
  readonly feedbackHiresDowngrades: number;
  readonly exposureEpochRecaches: number;
  readonly occupiedTexels: number;
  readonly totalTexels: number;
  readonly estimatedAtlasVramBytes: number;
  readonly atlasOccupancy: number;
  readonly oversubscribed: boolean;
}

/** Dynamic RT geometry & skeletal skinning telemetry snapshot (11 fields matching Rust `SkinnedRtStats`). */
export interface KernelSkinnedRtStats {
  readonly activePoseCount: number;
  readonly skinnedVbBytes: number;
  readonly totalVertexDispatches: number;
  readonly totalTriangleDispatches: number;
  readonly totalDynamicBlasBuilds: number;
  readonly totalBlasRefits: number;
  readonly totalPeriodicRebuilds: number;
  readonly totalRawTriDispatches: number;
  readonly totalWpoDispatches: number;
  readonly totalDynamicBlasSkipped: number;
  readonly totalDynamicPrimitivesSkipped: number;
}

/** GPU-written 64-byte `rc_stats` counters (`setup-indirect.wgsl`, 15 active u32 words). */
export interface KernelRadianceCacheStats {
  readonly frameIndex: number;
  readonly maxProbes: number;
  readonly activeProbes: number;
  readonly freeProbes: number;
  readonly allocatedThisFrame: number;
  readonly freedThisFrame: number;
  readonly tracedThisFrame: number;
  readonly overflowCount: number;
  readonly bucket0Count: number;
  readonly bucket0Downsample: number;
  readonly allocPtr: number;
  readonly freeTop: number;
  readonly maxUpdateBucket: number;
  readonly maxTraceCostFromMaxBucket: number;
  readonly octRes: number;
}

/** Unified kernel-side Lumen HWRT + Surface Cache + Skinned RT telemetry snapshot. */
export interface KernelLumenRuntimeStats {
  readonly rayQuery: boolean;
  readonly rtBlasCount: number;
  readonly rtCompactedBlasCount: number;
  readonly rtTlasInstanceCount: number;
  readonly rtFarFieldInstanceCount: number;
  readonly rtTriangleCount: number;
  readonly surfaceCache: KernelSurfaceCacheStats;
  readonly skinnedRt: KernelSkinnedRtStats;
}

export const EMPTY_KERNEL_SURFACE_CACHE_STATS: KernelSurfaceCacheStats = Object.freeze({
  atlasSize: 0,
  meshCardsCount: 0,
  cardsCount: 0,
  pagesCount: 0,
  capturedThisFrame: 0,
  culledCards: 0,
  downgradedCards: 0,
  evictedPages: 0,
  feedbackRequestsReceived: 0,
  feedbackHiresUpgrades: 0,
  feedbackHiresDowngrades: 0,
  exposureEpochRecaches: 0,
  occupiedTexels: 0,
  totalTexels: 0,
  estimatedAtlasVramBytes: 0,
  atlasOccupancy: 0,
  oversubscribed: false,
});

export const EMPTY_KERNEL_SKINNED_RT_STATS: KernelSkinnedRtStats = Object.freeze({
  activePoseCount: 0,
  skinnedVbBytes: 0,
  totalVertexDispatches: 0,
  totalTriangleDispatches: 0,
  totalDynamicBlasBuilds: 0,
  totalBlasRefits: 0,
  totalPeriodicRebuilds: 0,
  totalRawTriDispatches: 0,
  totalWpoDispatches: 0,
  totalDynamicBlasSkipped: 0,
  totalDynamicPrimitivesSkipped: 0,
});

/** Returns true when Surface Cache atlas occupancy exceeds 95% or OOM downgrades/evictions occurred. */
export function isSurfaceCacheAtlasOversubscribed(
  stats: Pick<KernelSurfaceCacheStats, 'atlasOccupancy' | 'downgradedCards' | 'evictedPages'>,
): boolean {
  return stats.atlasOccupancy > 0.95 || stats.downgradedCards > 0 || stats.evictedPages > 0;
}

/** Decodes the 64-byte GPU `rc_stats` readback buffer emitted by `setup-indirect.wgsl`. */
export function decodeRadianceCacheStats(bytes: Uint8Array): KernelRadianceCacheStats | undefined {
  if (bytes.byteLength < 60) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return {
    frameIndex: view.getUint32(0, true),
    maxProbes: view.getUint32(4, true),
    activeProbes: view.getUint32(8, true),
    freeProbes: view.getUint32(12, true),
    allocatedThisFrame: view.getUint32(16, true),
    freedThisFrame: view.getUint32(20, true),
    tracedThisFrame: view.getUint32(24, true),
    overflowCount: view.getUint32(28, true),
    bucket0Count: view.getUint32(32, true),
    bucket0Downsample: view.getUint32(36, true),
    allocPtr: view.getUint32(40, true),
    freeTop: view.getUint32(44, true),
    maxUpdateBucket: view.getUint32(48, true),
    maxTraceCostFromMaxBucket: view.getUint32(52, true),
    octRes: view.getUint32(56, true),
  };
}

/** UE 5.9.0 `RayTracing::ECullingMode` (`r.RayTracing.Culling`). */
export type KernelRtCullMode = 0 | 1 | 2 | 3;

/** UE 5.9.0 `r.RayTracing.Scene.BuildMode` (`0` = `PREFER_FAST_BUILD`, `1` = `PREFER_FAST_TRACE`). */
export type KernelRtTlasBuildMode = 'fast-build' | 'fast-trace';

/** UE 5.9.0 `r.RayTracing.Culling.Radius = 30000 cm` (300 m). */
export const DEFAULT_KERNEL_RT_CULL_MAX_DISTANCE = 300;
/** UE 5.9.0 `r.RayTracing.Culling.Angle = 1.0 deg` (~0.0174533 rad). */
export const DEFAULT_KERNEL_RT_CULL_MIN_SOLID_ANGLE_RAD = Math.PI / 180;
/** UE 5.9.0 `Lumen::GetFarFieldMaxTraceDistance()` default (10,000 m). */
export const DEFAULT_KERNEL_RT_FAR_FIELD_MAX_DISTANCE = 10_000;

/** Zero-ABI-churn tagged pair keys embedded in `CMD_PREPARE_SURFACE_CACHE` (`0x35`). */
export const RT_CULL_TAG_MAX_DISTANCE = 0xc000_0001;
export const RT_CULL_TAG_MIN_SOLID_ANGLE_RAD = 0xc000_0002;
export const RT_CULL_TAG_FAR_FIELD_MAX_DISTANCE = 0xc000_0003;
export const RT_CULL_TAG_FLAGS = 0xc000_0004;
export const RT_CULL_TAG_VIEW_DIR_X = 0xc000_0005;
export const RT_CULL_TAG_VIEW_DIR_Y = 0xc000_0006;
export const RT_CULL_TAG_VIEW_DIR_Z = 0xc000_0007;
export const RT_CULL_TAG_SC_TEXEL_DENSITY_SCALE = 0xc000_0008;
export const RT_CULL_TAG_SC_MIN_MAX_RES = 0xc000_0009;
export const RT_CULL_TAG_SC_CLIP_SPHERE_RADIUS = 0xc000_000a;
export const RT_CULL_TAG_EXTRA_VIEW_BASE = 0xc000_0010;

/** Runtime camera-centered TLAS culling, build mode, dynamic BLAS budget, & Surface Cache scalability policy. */
export interface KernelRtCullConfig {
  readonly cameraPos: readonly [number, number, number];
  /** NearField TLAS cull radius in meters (`0` disables; UE 5.9.0 default: `300`). */
  readonly maxDistance?: number | undefined;
  /** Minimum projected angular radius in radians (`0` disables; UE 5.9.0 default: `1 deg`). */
  readonly minSolidAngleRad?: number | undefined;
  /** FarField TLAS cull radius in meters (`0` disables; UE 5.9.0 default: `10000`). */
  readonly farFieldMaxDistance?: number | undefined;
  /** Distance to world AABB (`true`, UE default) vs bounding sphere (`false`). */
  readonly useDistanceToBox?: boolean | undefined;
  /** Per-instance culling for `InstancedMesh` batches (`true`, UE default). */
  readonly perInstanceCulling?: boolean | undefined;
  /** UE 5.9.0 `r.RayTracing.Culling` mode (`0`=off, `1`=behind, `2`=dist&angle, `3`=dist|angle). */
  readonly cullingMode?: KernelRtCullMode | undefined;
  /** Optional normalized camera forward direction for `cullingMode === 1`. */
  readonly viewDir?: readonly [number, number, number] | undefined;
  /** Optional dynamic BLAS / RT skinning primitive update cap (`0` = unlimited). */
  readonly maxDynamicBlasUpdatesPerFrame?: number | undefined;
  /** Whether RT skeletal mesh skinning is enabled (`r.RayTracing.Geometry.SkeletalMeshes`). */
  readonly rtSkinningEnabled?: boolean | undefined;
  /** UE 5.9.0 `r.RayTracing.Scene.BuildMode` (`'fast-build'` default, `'fast-trace'` @3/Ultra). */
  readonly tlasBuildMode?: KernelRtTlasBuildMode | undefined;
  /** UE 5.9.0 `r.MeshCardRepresentation.SkeletalMesh` (`true` default, `false` low). */
  readonly skeletalMeshCards?: boolean | undefined;
  /** UE 5.9.0 `r.LumenScene.SurfaceCache.CardTexelDensityScale` (`100` default, `50` low). */
  readonly cardTexelDensityScale?: number | undefined;
  /** UE 5.9.0 `r.LumenScene.SurfaceCache.CardMinResolution` (`4` default, `2` low/high/ultra). */
  readonly cardMinResolution?: number | undefined;
  /** UE 5.9.0 `r.LumenScene.SurfaceCache.CardMaxResolution` (`512` default, `256` low). */
  readonly cardMaxResolution?: number | undefined;
  /** UE 5.9.0 `r.LumenScene.SurfaceCache.CardClipSphereCulling.Radius` in meters (`0` default, `25` low). */
  readonly cardClipSphereRadius?: number | undefined;
  /** Optional additional active camera origins (up to 3 extra = `LUMEN_MAX_VIEWS = 4`) for multi-view Surface Cache distance. */
  readonly extraCameraPositions?: readonly (readonly [number, number, number])[] | undefined;
}

const RT_CULL_F32_SCRATCH = new Float32Array(1);
const RT_CULL_U32_SCRATCH = new Uint32Array(RT_CULL_F32_SCRATCH.buffer);

function rtCullF32ToBits(value: number): number {
  RT_CULL_F32_SCRATCH[0] = value;
  return RT_CULL_U32_SCRATCH[0] ?? 0;
}

function appendRtScAndExtraViewPairs(
  pairs: { readonly queue: number; readonly shaderId: ShaderProgramId }[],
  config: KernelRtCullConfig,
): void {
  if (config.cardTexelDensityScale !== undefined) {
    pairs.push({
      queue: RT_CULL_TAG_SC_TEXEL_DENSITY_SCALE,
      shaderId: rtCullF32ToBits(config.cardTexelDensityScale) as ShaderProgramId,
    });
  }
  if (config.cardMinResolution !== undefined || config.cardMaxResolution !== undefined) {
    const minRes = Math.max(0, Math.min(0xffff, Math.floor(config.cardMinResolution ?? 4)));
    const maxRes = Math.max(0, Math.min(0xffff, Math.floor(config.cardMaxResolution ?? 512)));
    pairs.push({
      queue: RT_CULL_TAG_SC_MIN_MAX_RES,
      shaderId: ((minRes | (maxRes << 16)) >>> 0) as ShaderProgramId,
    });
  }
  if (config.cardClipSphereRadius !== undefined) {
    pairs.push({
      queue: RT_CULL_TAG_SC_CLIP_SPHERE_RADIUS,
      shaderId: rtCullF32ToBits(config.cardClipSphereRadius) as ShaderProgramId,
    });
  }
  if (config.extraCameraPositions !== undefined) {
    const count = Math.min(3, config.extraCameraPositions.length);
    for (let i = 0; i < count; i++) {
      const pos = config.extraCameraPositions[i];
      if (pos === undefined) continue;
      const base = RT_CULL_TAG_EXTRA_VIEW_BASE + i * 3;
      pairs.push(
        { queue: base, shaderId: rtCullF32ToBits(pos[0]) as ShaderProgramId },
        { queue: base + 1, shaderId: rtCullF32ToBits(pos[1]) as ShaderProgramId },
        { queue: base + 2, shaderId: rtCullF32ToBits(pos[2]) as ShaderProgramId },
      );
    }
  }
}

/**
 * Encodes `KernelRtCullConfig` into zero-ABI-churn tagged `(queue, shaderId)` pairs
 * consumed by Rust `executor_rt::parse_rt_and_sc_config_from_phys_cmds`.
 */
export function encodeRtCullConfigPairs(
  config: KernelRtCullConfig,
): readonly { readonly queue: number; readonly shaderId: ShaderProgramId }[] {
  const maxDist = config.maxDistance ?? DEFAULT_KERNEL_RT_CULL_MAX_DISTANCE;
  const minAngle = config.minSolidAngleRad ?? DEFAULT_KERNEL_RT_CULL_MIN_SOLID_ANGLE_RAD;
  const ffDist = config.farFieldMaxDistance ?? DEFAULT_KERNEL_RT_FAR_FIELD_MAX_DISTANCE;
  const mode = (config.cullingMode ?? 3) & 0x3;
  const distToBox = config.useDistanceToBox !== false ? 1 << 2 : 0;
  const perInst = config.perInstanceCulling !== false ? 1 << 3 : 0;
  const rtSkin = config.rtSkinningEnabled !== false ? 1 << 4 : 0;
  const tlasFastTrace = config.tlasBuildMode === 'fast-trace' ? 1 << 5 : 0;
  const disableSkelCards = config.skeletalMeshCards === false ? 1 << 6 : 0;
  const dynCap = Math.max(
    0,
    Math.min(0x00ff_ffff, Math.floor(config.maxDynamicBlasUpdatesPerFrame ?? 0)),
  );
  const flags =
    (mode | distToBox | perInst | rtSkin | tlasFastTrace | disableSkelCards | (dynCap << 8)) >>> 0;
  const vd = config.viewDir;
  const pairs: { readonly queue: number; readonly shaderId: ShaderProgramId }[] = [
    { queue: RT_CULL_TAG_MAX_DISTANCE, shaderId: rtCullF32ToBits(maxDist) as ShaderProgramId },
    {
      queue: RT_CULL_TAG_MIN_SOLID_ANGLE_RAD,
      shaderId: rtCullF32ToBits(minAngle) as ShaderProgramId,
    },
    {
      queue: RT_CULL_TAG_FAR_FIELD_MAX_DISTANCE,
      shaderId: rtCullF32ToBits(ffDist) as ShaderProgramId,
    },
    { queue: RT_CULL_TAG_FLAGS, shaderId: flags as ShaderProgramId },
  ];
  if (vd !== undefined) {
    pairs.push(
      { queue: RT_CULL_TAG_VIEW_DIR_X, shaderId: rtCullF32ToBits(vd[0]) as ShaderProgramId },
      { queue: RT_CULL_TAG_VIEW_DIR_Y, shaderId: rtCullF32ToBits(vd[1]) as ShaderProgramId },
      { queue: RT_CULL_TAG_VIEW_DIR_Z, shaderId: rtCullF32ToBits(vd[2]) as ShaderProgramId },
    );
  }
  appendRtScAndExtraViewPairs(pairs, config);
  return pairs;
}

/** Why an injected fault rejects a frame submit; see `RendererOptions.deviceFaults`. */
export interface KernelSubmitFault {
  readonly code?: string | undefined;
  readonly hint?: string | undefined;
}

/** Transparent sort mode constants matching Rust `kernel-core::draw_list` and pre-deletion `TransparentSortConfig`. */
export const TRANSPARENT_SORT_MODE_LAYER_Z = 0;
export const TRANSPARENT_SORT_MODE_LAYER_Y = 1;
export const TRANSPARENT_SORT_MODE_LAYER_YZ = 2;
export const TRANSPARENT_SORT_MODE_DISTANCE = 3;
export const SORT_CONFIG_ENTITY_ORDER_FIRST = 1 << 4;

/**
 * Packs `(mode, yzAlpha, renderOrderFirst)` into the FXK1 `SceneDelta` `sortConfigBits` word.
 * Matches `kernel-core::draw_list::pack_transparent_sort_config_bits_ex` bit-for-bit.
 */
export function packTransparentSortConfigBits(
  mode: 0 | 1 | 2 | 3,
  yzAlpha = 1.0,
  renderOrderFirst = true,
): number {
  const code =
    mode === TRANSPARENT_SORT_MODE_LAYER_Z
      ? 1
      : mode === TRANSPARENT_SORT_MODE_LAYER_Y
        ? 2
        : mode === TRANSPARENT_SORT_MODE_LAYER_YZ
          ? 3
          : 4;
  const clamped = Number.isFinite(yzAlpha) ? Math.max(-31.999, Math.min(31.999, yzAlpha)) : 1.0;
  const q = Math.round(clamped * 1024) & 0xffff;
  const orderBit =
    renderOrderFirst || mode !== TRANSPARENT_SORT_MODE_DISTANCE
      ? SORT_CONFIG_ENTITY_ORDER_FIRST
      : 0;
  return (code | (1 << 3) | orderBit | (q << 16)) >>> 0;
}
