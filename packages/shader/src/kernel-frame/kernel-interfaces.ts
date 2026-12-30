import type {
  BindingSetBuilder,
  FrameRecorder,
  KernelDrawRenderersDesc,
} from './command-stream.js';
import type { SceneDeltaWriter } from './scene-delta.js';

export * from './command-stream.js';

// Pure structural kernel asset, command-stream, and render-graph interfaces for Layer-2 RenderPath shader/UBO modules.
import type {
  BindingSetId,
  BufferId,
  CullId,
  DynamicTextureId,
  KernelError,
  LightId,
  MaterialId,
  MeshId,
  PipelineId,
  RenderObjectId,
  Result,
  SamplerId,
  ShaderProgramId,
  TextureFormatCode,
  TextureId,
  TextureOrTempId,
} from './kernel-primitives.js';

export type BrowserDynamicImageSource = unknown;
export type DynamicTextureUploadSource = Uint8Array | unknown;
export interface DynamicTextureDesc {
  readonly width: number;
  readonly height: number;
  readonly format: TextureFormatCode;
  readonly mipmapped?: boolean;
  readonly label?: string;
}
export interface DynamicTextureStats {
  readonly width: number;
  readonly height: number;
  readonly revision: number;
  readonly viewGeneration: number;
  readonly inPlaceUpdates: number;
  readonly reallocations: number;
}

export const EXTENDED_LIGHTING_REQUIRED_SAMPLED_TEXTURES = 28;
/** Maximum simultaneous reflection probes packed into the scene probe table uniform buffer. */
export const MAX_SCENE_REFLECTION_PROBES = 16;
/** Byte size of `ReflectionProbeTableUniform`: 16-byte header + 16 * 48-byte probe entries + 16-byte pad. */
export const REFLECTION_PROBE_TABLE_UNIFORM_BYTES = 800;

export type KernelBackendMode = 'wasm';
export type KernelBackendKind = 'rust-wasm-rhi' | 'rust-wgpu-wasm' | 'rust-wgpu-native';

export const CULL_FLAG_CULL_LIGHTS = 1 << 0;
export const CULL_FLAG_COMPUTE_VISIBLE_BOUNDS = 1 << 1;
export const CULL_FLAG_INCLUDE_SHADOW_ONLY = 1 << 2;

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

export interface KernelMeshDesc {
  readonly vertexLayoutId: number;
  readonly vertexCount: number;
  readonly indexCount: number;
  readonly isUint32Index?: boolean;
  readonly topology?: number;
  readonly submeshes?: readonly KernelSubmeshDesc[];
  /** Optional split vertex stream descriptors packed contiguously in a dedicated vertex buffer. */
  readonly vertexStreams?: readonly KernelMeshVertexStreamDesc[];
  readonly label?: string;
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

export interface KernelCullParams {
  readonly viewProj: Float32Array;
  readonly cameraPos: readonly [number, number, number];
  readonly layerMask?: number;
  readonly flags?: number;
  readonly lodBias?: number;
}

export interface KernelVisibleLightSummary {
  readonly lightId: LightId;
  readonly kind: 0 | 1 | 2;
  readonly castShadow: boolean;
  readonly cascadeCount: number;
  readonly screenCoverage: number;
}

export interface KernelCullSummary {
  readonly cullId: CullId;
  readonly candidateCount: number;
  readonly visibleOpaqueCount: number;
  readonly visibleMaskedCount: number;
  readonly visibleTransparentCount: number;
  readonly visibleShadowCasterCount: number;
  readonly visibleBoundsMin: readonly [number, number, number];
  readonly visibleBoundsMax: readonly [number, number, number];
  readonly visibleLights: readonly KernelVisibleLightSummary[];
}

export interface FrameSubmitReceipt {
  /** Queue acknowledgement only. The compatibility status reports admission,
   * not executed draws. The native flush barrier reports deferred failures. */
  readonly queued?: true;
  readonly frameId: number;
  readonly sceneRevision: number;
  readonly status: 'ready' | 'pending-pipelines' | 'failed';
  readonly submittedPassCount: number;
  readonly mergedPassCount: number;
  readonly executedPasses?: number | undefined;
  readonly submittedDrawCount: number;
  readonly submittedSceneDrawCount?: number | undefined;
  readonly submittedTriangleCount?: number | undefined;
  readonly submittedIndirectCount: number;
  readonly pendingPipelineCount: number;
  readonly firstMissingObjectId: RenderObjectId | 0;
  readonly firstMissingSubmesh: number;
  readonly poolTextureCount: number;
  readonly poolAllocations: number;
  readonly poolReuses: number;
  /** Exact resolved physical command stream words emitted for this frame (for RHI replay & parity). */
  readonly resolvedPhysicalCommands: Uint32Array;
  /** Compact submission coverage bitmap (1 bit per scene row). */
  readonly submittedBitmap: Uint32Array;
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
  destroyDynamicTexture(id: DynamicTextureId): Result<void, KernelError>;

  createBuffer(desc: KernelBufferDesc, initialBytes?: Uint8Array): Result<BufferId, KernelError>;
  writeBuffer(id: BufferId, offset: number, bytes: Uint8Array): Result<void, KernelError>;
  destroyBuffer(id: BufferId): Result<void, KernelError>;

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
  readonly allocationFailures?: number | undefined;
  readonly capabilityAvailable?: boolean | undefined;
  readonly unavailableReason?: KernelFrameReadbackUnavailableReason | undefined;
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
  /** Starts a non-blocking async GPU->CPU buffer readback and returns a poll ticket (0-stall PreExposure). */
  beginReadBuffer?(id: BufferId, size: number): number | undefined;
  /** Non-blockingly polls a ticket from `beginReadBuffer`; returns bytes when ready or `undefined` while pending. */
  pollReadBuffer?(ticketId: number): Uint8Array | undefined;
  /** Schedules an in-frame buffer copy into a bounded pooled `MAP_READ` slot (0 extra `queue.submit`). */
  scheduleFrameReadBuffer?(id: BufferId, size: number): number | undefined;
  /** Abandons an uncommitted in-frame readback ticket when frame submission is skipped or fails. */
  abandonStagedFrameReadBuffer?(ticketId: number): void;
  /** Releases only idle/available pooled `MAP_READ` buffers without touching any active consumer's slots. */
  trimIdleFrameReadbackPool?(): void;
  /** Releases idle pooled `MAP_READ` buffers and marks any pending-map slots for retirement on settle. */
  releaseFrameReadbackPool?(): void;
  /** Reads exact slot-state and resident-byte diagnostics for the in-frame readback pool. */
  getFrameReadbackPoolStats?(): KernelFrameReadbackPoolStats;
  /** Configures bounded in-frame readback pool capacity (`0` disables in-frame pooling). */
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
  /** False only for known empty scene probe and planar bindings. Unknown keeps the full path. */
  readonly hasSceneReflectionBindings?: boolean | undefined;
  /** Whether this backend carries forward-extras bindings (`17..=21`: HZB, SSR history, SSAO mask, probes). */
  readonly supportsForwardExtras?: boolean | (() => boolean);
  /** Whether this backend carries extended-lighting bindings (`8..=13, 15`: light functions, cookies, IES, cloud shadow). */
  readonly supportsExtendedLighting?: boolean | (() => boolean);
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

// Declarative cross-backend RenderGraph & RenderPipeline/RenderFeature contract over RenderKernel.
// Low-frequency topology/access/MSAA compilation runs in TS without requiring a TS RhiDevice;
// steady-state frames lower directly into FrameRecorder bytecode and execute identically on
// WebGPU/Dawn and Browser WebGL2 (WasmWgpuRenderKernel), and Desktop Native (kernel-wgpu).

export type KernelGraphResourceOrigin = 'transient' | 'imported' | 'surface';

export type KernelGraphTextureUsage =
  | 'color-write'
  | 'depth-write'
  | 'depth-read'
  | 'sampled-read'
  | 'storage-write'
  | 'copy-src'
  | 'copy-dst';

export type KernelGraphBufferUsage =
  | 'uniform-read'
  | 'storage-read'
  | 'storage-read-write'
  | 'vertex-read'
  | 'index-read'
  | 'indirect-read'
  | 'copy-src'
  | 'copy-dst';

export interface KernelGraphTextureDesc {
  readonly format: GPUTextureFormat;
  /** Explicit width in pixels; omit or 0 to derive from `surfaceSize.width * scale`. */
  readonly width?: number;
  /** Explicit height in pixels; omit or 0 to derive from `surfaceSize.height * scale`. */
  readonly height?: number;
  /** Resolution scale relative to `surfaceSize` when `width`/`height` are omitted (default 1). */
  readonly scale?: number;
  readonly sampleCount?: 1 | 4;
  readonly mipLevelCount?: number;
  /** When true, derives the complete mip chain `floor(log2(max(width, height))) + 1` from the compiled extent. */
  readonly fullMipChain?: boolean | undefined;
  readonly arrayLayerCount?: number;
  /** Texture dimensionality (`'3d'` uses `depth ?? arrayLayerCount` as depth slices). */
  readonly dimension?: '2d' | '3d';
  /** Explicit depth slice count when `dimension === '3d'`. */
  readonly depth?: number;
  readonly colorDomain?: number;
  /** Optional extra `GPUTextureUsageFlags` preserved on the created texture (e.g., `COPY_SRC`). */
  readonly usage?: number;
}

export interface KernelGraphImportedTextureDesc {
  readonly format: GPUTextureFormat;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly depth?: number | undefined;
  readonly dimension?: '2d' | '3d' | undefined;
  readonly sampleCount?: 1 | 4 | undefined;
  readonly arrayLayerCount?: number | undefined;
  readonly mipLevelCount?: number | undefined;
}

export interface KernelGraphTextureHandle {
  readonly kind: 'graph-texture';
  readonly id: number;
  readonly name: string;
  readonly origin: KernelGraphResourceOrigin;
  readonly format: GPUTextureFormat;
}

export interface KernelGraphTextureViewDesc {
  readonly baseMipLevel?: number;
  readonly mipLevelCount?: number;
  readonly baseArrayLayer?: number;
  readonly aspect?: 'all' | 'depth-only' | 'stencil-only';
}

export interface KernelGraphTextureViewHandle {
  readonly kind: 'graph-texture-view';
  readonly texture: KernelGraphTextureHandle;
  readonly baseMipLevel: number;
  readonly mipLevelCount?: number;
  readonly baseArrayLayer: number;
  readonly aspect: 'all' | 'depth-only' | 'stencil-only';
}

export type KernelGraphTextureRef = KernelGraphTextureHandle | KernelGraphTextureViewHandle;

export interface KernelGraphBufferHandle {
  readonly kind: 'graph-buffer';
  readonly id: number;
  readonly name: string;
}

export type KernelGraphLoadOp<Frame> = 'clear' | 'load' | ((frame: Frame) => 'clear' | 'load');
export type KernelGraphColorStoreOp = 'store' | 'discard' | 'auto';
export type KernelGraphClearColor<Frame> =
  | readonly [number, number, number, number]
  | ((frame: Frame) => readonly [number, number, number, number]);

export interface KernelGraphColorAttachment<Frame> {
  readonly target: KernelGraphTextureRef;
  readonly resolveTarget?: KernelGraphTextureRef;
  readonly mipLevel?: number | ((frame: Frame) => number);
  readonly arrayLayer?: number | ((frame: Frame) => number);
  readonly loadOp: KernelGraphLoadOp<Frame>;
  readonly storeOp?: KernelGraphColorStoreOp;
  readonly clearColor?: KernelGraphClearColor<Frame>;
}

export interface KernelGraphDepthAttachment<Frame> {
  readonly target: KernelGraphTextureRef;
  readonly loadOp?: KernelGraphLoadOp<Frame>;
  readonly storeOp?: 'store' | 'discard';
  readonly readOnly?: boolean;
  readonly clearDepth?: number;
  readonly stencilLoadOp?: KernelGraphLoadOp<Frame>;
  readonly stencilStoreOp?: 'store' | 'discard';
  readonly stencilReadOnly?: boolean;
  readonly clearStencil?: number;
}

export interface KernelGraphFrameResources {
  texture(ref: KernelGraphTextureRef): TextureOrTempId;
  buffer(handle: KernelGraphBufferHandle): BufferId;
  writeUniform(data: ArrayBufferView): { readonly offset: number; readonly length: number };
  beginBindingSet(): BindingSetBuilder;
  /** Binds a graph texture or subresource view (honoring mip/layer/aspect) into `builder`. */
  bindTexture(builder: BindingSetBuilder, slot: number, ref: KernelGraphTextureRef): void;
  /** Binds the engine-owned scene TLAS (`acceleration_structure`) into `builder`. */
  bindSceneTlas(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned `SceneRtInstance` storage buffer into `builder`. */
  bindSceneRtInstances(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned packed 48-byte triangle attribute storage buffer into `builder`. */
  bindSceneRtTriangles(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned bindless RT sampled texture array (`binding_array<texture_2d<f32>, 1024>`) into `builder`. */
  bindSceneRtTexTable(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned `SceneLightGpu` storage buffer into `builder`. */
  bindSceneLights(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned world-space 3D `LightTreeNode` BVH storage buffer into `builder`. */
  bindSceneLightTree(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned world bounds of the scene's object rows into `builder`. */
  bindSceneBounds(builder: BindingSetBuilder, slot: number): void;
  /** Binds the engine-owned instance-row indirection buffer into `builder`. */
  bindSceneInstanceRows(builder: BindingSetBuilder, slot: number): void;
  /** Binds the frame's occluded-draw arguments, slot-to-draw table and visible rows. */
  bindSceneOcclusionDraws(
    builder: BindingSetBuilder,
    argsSlot: number,
    slotDrawSlot: number,
    visibleRowsSlot: number,
  ): void;
  /** Binds the argument records of the first test and of the retest, to read their counts. */
  bindSceneOcclusionArguments(
    builder: BindingSetBuilder,
    firstSlot: number,
    retestSlot: number,
  ): void;
  /** Binds the retest's arguments, the slot-to-draw table and the retest's rows. */
  bindSceneOcclusionRetest(
    builder: BindingSetBuilder,
    argsSlot: number,
    slotDrawSlot: number,
    rowsSlot: number,
  ): void;
}

/** Declarative raster pass encoder lowering directly into `FrameRecorder` (zero JS heap allocs). */
export interface KernelGraphRasterEncoder {
  drawRenderers(desc: KernelDrawRenderersDesc): void;
  drawFullscreen(
    shader: ShaderProgramId,
    bindings?: BindingSetId | 0,
    uniformOffset?: number,
    uniformLength?: number,
  ): void;
  drawMesh(
    mesh: MeshId,
    material: MaterialId,
    transformUniformOffset: number,
    passTag?: number,
    passAttachmentId?: number,
  ): void;
  setShaderPipeline(
    shader: ShaderProgramId,
    renderStateBits?: number,
    passAttachmentId?: number,
    vertexLayoutId?: number,
  ): void;
  setPipeline(pso: PipelineId): void;
  setBindGroup(slot: number, bindingSet: BindingSetId, dynamicOffsets?: Uint32Array): void;
  setVertexBuffer(slot: number, bufferOrMesh: BufferId | MeshId, offsetBytes?: number): void;
  setIndexBuffer(
    bufferOrMesh: BufferId | MeshId,
    isUint32?: boolean,
    offsetBytes?: number,
    rawBuffer?: boolean,
  ): void;
  draw(
    vertexCount: number,
    instanceCount?: number,
    firstVertex?: number,
    firstInstance?: number,
  ): void;
  drawIndexed(
    indexCount: number,
    instanceCount?: number,
    firstIndex?: number,
    baseVertex?: number,
    firstInstance?: number,
  ): void;
  drawIndirect(indirectBuffer: BufferId, offsetBytes?: number): void;
  drawIndexedIndirect(indirectBuffer: BufferId, offsetBytes?: number): void;
  setViewport(
    x: number,
    y: number,
    width: number,
    height: number,
    minDepth?: number,
    maxDepth?: number,
  ): void;
  setScissor(x: number, y: number, width: number, height: number): void;
  setStencilReference(reference: number): void;
  /** Draws the frame's occluded draws again from the retest arguments and rows. */
  drawOcclusionRetest(): void;
}

/** Declarative compute pass encoder lowering directly into `FrameRecorder`. */
export interface KernelGraphComputeEncoder {
  dispatch(
    shader: ShaderProgramId,
    bindings: BindingSetId | 0,
    uniformOffset: number,
    uniformLength: number,
    x: number,
    y?: number,
    z?: number,
  ): void;
  dispatchIndirect(
    shader: ShaderProgramId,
    bindings: BindingSetId | 0,
    indirectBuffer: BufferId,
    offsetBytes?: number,
  ): void;
}

export interface KernelGraphRasterPassDesc<Frame> {
  readonly colorAttachments: readonly KernelGraphColorAttachment<Frame>[];
  readonly depthAttachment?: KernelGraphDepthAttachment<Frame>;
  /** Textures sampled or read inside this pass (used for RAW/WAR tracking and usage derivation). */
  readonly reads?: readonly KernelGraphTextureRef[];
  readonly bufferReads?: readonly KernelGraphBufferHandle[];
  readonly when?: (frame: Frame) => boolean;
  /** A pure frame predicate may run before preceding batch members prepare or encode. */
  readonly allowEarlyWhen?: boolean;
  /** Optional pre-pass hook for defining `BindingSet`s and writing frame uniforms before `beginRenderPass`. */
  readonly prepare?: (frame: Frame, resources: KernelGraphFrameResources) => void;
  readonly encode: (
    pass: KernelGraphRasterEncoder,
    frame: Frame,
    resources: KernelGraphFrameResources,
  ) => void;
}

export interface KernelGraphComputePassDesc<Frame> {
  readonly textureReads?: readonly KernelGraphTextureRef[];
  /** Storage textures written via `textureStore` in this compute pass (`STORAGE_BINDING`). */
  readonly textureWrites?: readonly KernelGraphTextureRef[];
  readonly bufferReads?: readonly KernelGraphBufferHandle[];
  readonly bufferWrites?: readonly KernelGraphBufferHandle[];
  readonly when?: (frame: Frame) => boolean;
  readonly prepare?: (frame: Frame, resources: KernelGraphFrameResources) => void;
  readonly encode: (
    pass: KernelGraphComputeEncoder,
    frame: Frame,
    resources: KernelGraphFrameResources,
  ) => void;
}

export interface KernelGraphCopyTexturePassDesc<Frame> {
  readonly source: KernelGraphTextureRef;
  readonly destination: KernelGraphTextureRef;
  readonly width?: number | ((frame: Frame) => number);
  readonly height?: number | ((frame: Frame) => number);
  readonly depth?: number | ((frame: Frame) => number);
  /** Texel origin of the copied region in the source and in the destination; the default is 0. */
  readonly origin?: (frame: Frame) => KernelGraphCopyTextureOrigin | undefined;
  readonly when?: (frame: Frame) => boolean;
}

export interface KernelGraphCopyTextureOrigin {
  readonly srcX: number;
  readonly srcY: number;
  readonly dstX?: number | undefined;
  readonly dstY?: number | undefined;
}

/** Rasterizes native UI against the specified color before it is composited. */
export interface KernelGraphNativeUiPassDesc {
  readonly backdrop: KernelGraphTextureHandle;
  /** Imported, persistent dynamic texture used by the native UI document. */
  readonly output: KernelGraphTextureHandle;
  /**
   * Optional unblitted 3D scene color texture to upscale as Draw #0 inside the same swapchain
   * RenderPass (`LoadOp::Clear`), eliminating a separate `standard-present-copy` pass.
   */
  readonly background?: KernelGraphTextureHandle | undefined;
  /** Optional pre-encode hook / predicate evaluated right before emitting `CMD_RASTER_NATIVE_UI`. */
  readonly when?: () => boolean;
}

export interface KernelGraphCopyBufferPassDesc<Frame> {
  readonly source: KernelGraphBufferHandle;
  readonly sourceOffset?: number;
  readonly destination: KernelGraphBufferHandle;
  readonly destinationOffset?: number;
  readonly byteLength: number;
  readonly when?: (frame: Frame) => boolean;
}

export interface KernelGraphCopyTextureToBufferPassDesc<Frame> {
  readonly source: KernelGraphTextureRef;
  readonly destination: KernelGraphBufferHandle;
  readonly width?: number | ((frame: Frame) => number);
  readonly height?: number | ((frame: Frame) => number);
  readonly bytesPerRow: number | ((frame: Frame) => number);
  readonly when?: (frame: Frame) => boolean;
}

export interface KernelGraphMipGenFilter {
  readonly shaderId: ShaderProgramId;
  readonly samplerId: SamplerId;
}

export interface KernelGraphReadbackPassDesc<Frame> {
  readonly source: KernelGraphTextureRef;
  readonly ticketId: number | ((frame: Frame) => number);
  readonly mipLevel?: number | ((frame: Frame) => number);
  readonly arrayLayer?: number | ((frame: Frame) => number);
  readonly when?: (frame: Frame) => boolean;
}

export interface KernelGraphSurfaceCachePrepareParams {
  readonly atlasSize: number;
  readonly defaultCardShaderId: ShaderProgramId;
  readonly cameraPos: readonly [number, number, number];
  readonly cachedPreExposure?: number | undefined;
  readonly maxCapturesPerFrame?: number | undefined;
  readonly customQueues?:
    | readonly { readonly queue: number; readonly shaderId: ShaderProgramId }[]
    | undefined;
}

export interface KernelGraphSurfaceCachePreparePassDesc<Frame> {
  readonly getParams: (frame: Frame) => KernelGraphSurfaceCachePrepareParams | undefined;
  readonly when?: (frame: Frame) => boolean;
}

export type KernelGraphPassKind =
  | 'raster'
  | 'compute'
  | 'copy-texture'
  | 'copy-texture-to-buffer'
  | 'native-ui'
  | 'surface-cache-prepare'
  | 'copy-buffer'
  | 'mipgen'
  | 'readback';

export type KernelGraphDependencyKind = 'RAW' | 'WAR' | 'WAW';

export interface KernelGraphDependencyInfo {
  readonly kind: KernelGraphDependencyKind;
  readonly resource: string;
  readonly fromPass: string;
  readonly toPass: string;
}

export interface KernelGraphResourceInfo {
  readonly name: string;
  readonly origin: KernelGraphResourceOrigin;
  readonly format: GPUTextureFormat;
  readonly width: number;
  readonly height: number;
  readonly sampleCount: 1 | 4;
  readonly mipLevelCount: number;
  readonly arrayLayerCount: number;
  readonly dimension?: '2d' | '3d';
  readonly derivedUsage: number;
  readonly firstPass: number;
  readonly lastPass: number;
  readonly estimatedBytes: number;
}

export interface KernelGraphColorAttachmentInfo {
  readonly target: string;
  readonly resolveTarget?: string | undefined;
  readonly resolveOmitted: boolean;
  readonly loadOp: 'clear' | 'load' | 'dynamic';
  readonly storeOp: 'store' | 'discard';
  readonly requestedStoreOp: KernelGraphColorStoreOp;
}

export interface KernelGraphDepthAttachmentInfo {
  readonly target: string;
  readonly loadOp: 'clear' | 'load' | 'dynamic';
  readonly storeOp: 'store' | 'discard';
  readonly readOnly: boolean;
  readonly stencilLoadOp?: 'clear' | 'load' | 'dynamic' | undefined;
  readonly stencilStoreOp?: 'store' | 'discard' | undefined;
  readonly stencilReadOnly: boolean;
}

export interface KernelGraphRasterBatchInfo {
  readonly batchId: number;
  readonly first: number;
  readonly last: number;
  readonly name: string;
  readonly names: readonly string[];
  /** GPU label when the final, optional color draw is skipped. */
  readonly nameWithoutTail?: string;
  readonly colorAttachments: readonly KernelGraphColorAttachmentInfo[];
  readonly depthAttachment?: KernelGraphDepthAttachmentInfo | undefined;
}

export interface KernelGraphPassInfo {
  readonly name: string;
  readonly kind: KernelGraphPassKind;
  readonly index: number;
  readonly rasterBatch: number;
  readonly rasterBatchNames?: readonly string[] | undefined;
  readonly autoDiscardedAttachments: readonly string[];
  readonly colorAttachments?: readonly KernelGraphColorAttachmentInfo[] | undefined;
  readonly depthAttachment?: KernelGraphDepthAttachmentInfo | undefined;
}

export interface CompiledKernelGraphInfo {
  readonly surfaceSize: { readonly width: number; readonly height: number };
  readonly resources: readonly KernelGraphResourceInfo[];
  readonly passes: readonly KernelGraphPassInfo[];
  readonly rasterBatches: readonly KernelGraphRasterBatchInfo[];
  readonly dependencies: readonly KernelGraphDependencyInfo[];
  readonly installedFeatures: readonly {
    readonly name: string;
    readonly stage: KernelRenderFeatureStage;
  }[];
}

export type KernelRenderFeatureStage =
  | 'before-shadow'
  | 'after-shadow'
  | 'environment'
  | 'before-scene'
  | 'before-opaque'
  | 'after-depth'
  /** Between the opaque pass and its occlusion retest pass: depth holds what the first pass drew. */
  | 'after-opaque-visible'
  | 'after-opaque'
  | 'before-medium'
  | 'before-transparent'
  | 'after-transparent'
  | 'scene'
  | 'before-post'
  | 'after-motion-blur'
  | 'after-tonemap'
  | 'post'
  | 'after-post'
  | 'before-present';

/** Named logical pipeline targets exposed to `KernelRenderFeature` authors. */
export interface KernelPipelineTargets {
  readonly sceneColor: KernelGraphTextureHandle;
  /** Multisampled HDR scene color target (`4x MSAA`) when Forward MSAA is active (`SceneTextures.Color.Target`). */
  readonly msaaColor?: KernelGraphTextureHandle;
  readonly sceneDepth?: KernelGraphTextureHandle;
  /** Single-sample resolved depth (`depth32float`) when `sceneDepth` is multisampled (4x MSAA). */
  readonly resolvedDepth?: KernelGraphTextureHandle;
  /** True when 4x MSAA uses a single-sample center-only prepass (`resolvedDepth`) instead of sampling 4x depth. */
  readonly usesMsaaCenterDepthOnly?: boolean | undefined;
  readonly shadowMap?: KernelGraphTextureHandle;
  /** Number of 2D array layers on `shadowMap` (`> 1` for typed CSM `2d-array` targets). */
  readonly shadowMapArrayLayers?: number | undefined;
  readonly ldrColor?: KernelGraphTextureHandle;
  /** Active color texture in the ping-pong chain (defaults to `sceneColor`). */
  readonly currentColor?: KernelGraphTextureHandle;
  readonly outputTarget: KernelGraphTextureHandle;
  /** Effective linear HDR format chosen for this view (`'rgba16float'` or `'rg11b10ufloat'`). */
  readonly hdrFormat?: GPUTextureFormat | undefined;
  /** Render-domain resolution scale relative to `outputTarget` (e.g. `0.5..1.0` for TemporalUpscaler). */
  readonly sceneScale?: number;
  /** Aligned render-domain extent when `sceneScale < 1` (matches `render-extent.ts` 8-px alignment). */
  readonly sceneExtent?: { readonly width: number; readonly height: number };
  /** Output surface extent known at graph compilation time when available. */
  readonly surfaceExtent?: { readonly width: number; readonly height: number } | undefined;
  /** True when the compiled graph includes post-opaque transparent draws. */
  readonly hasTransparent?: boolean | undefined;
  readonly extras?: Readonly<Record<string, KernelGraphTextureHandle>>;
  readonly extraBuffers?: Readonly<Record<string, KernelGraphBufferHandle>>;
  readonly extraBufferResolvers?: Readonly<Record<string, () => BufferId>>;
  readonly extraMeta?: Readonly<Record<string, unknown>>;
  /** Advance the active color texture so subsequent features and output passes read `next`. */
  setCurrentColor?(next: KernelGraphTextureHandle): void;
  /** Publish a named intermediate texture handle for downstream features. */
  setExtra?(name: string, handle: KernelGraphTextureHandle): void;
  /** Publish a named intermediate buffer handle and per-frame resolver for downstream passes. */
  setExtraBuffer?(name: string, handle: KernelGraphBufferHandle, resolveId?: () => BufferId): void;
  /** Publish named non-resource metadata for downstream features and passes. */
  setExtraMeta?(name: string, value: unknown): void;
}

/** Mutable pipeline target carrier constructed by pipeline builders for ping-pong handoff. */
export interface MutableKernelPipelineTargets extends KernelPipelineTargets {
  sceneColor: KernelGraphTextureHandle;
  sceneDepth?: KernelGraphTextureHandle;
  resolvedDepth?: KernelGraphTextureHandle;
  usesMsaaCenterDepthOnly?: boolean | undefined;
  shadowMap?: KernelGraphTextureHandle;
  ldrColor?: KernelGraphTextureHandle;
  currentColor: KernelGraphTextureHandle;
  outputTarget: KernelGraphTextureHandle;
  hdrFormat?: GPUTextureFormat | undefined;
  readonly sceneScale?: number;
  readonly sceneExtent?: { readonly width: number; readonly height: number };
  readonly surfaceExtent?: { readonly width: number; readonly height: number } | undefined;
  readonly extras: Record<string, KernelGraphTextureHandle>;
  readonly extraBuffers: Record<string, KernelGraphBufferHandle>;
  readonly extraBufferResolvers: Record<string, () => BufferId>;
  readonly extraMeta: Record<string, unknown>;
  setCurrentColor(next: KernelGraphTextureHandle): void;
  setExtra(name: string, handle: KernelGraphTextureHandle): void;
  setExtraBuffer(name: string, handle: KernelGraphBufferHandle, resolveId?: () => BufferId): void;
  setExtraMeta(name: string, value: unknown): void;
}

export interface KernelRenderFeature<Frame> {
  readonly name: string;
  readonly stage: KernelRenderFeatureStage;
  /** Optional feature names that must execute before this feature within the same stage (hard requirement). */
  readonly dependencies?: readonly string[];
  /** Optional peer feature names in the same stage that this feature must execute before (soft ordering). */
  readonly before?: readonly string[];
  /** Optional peer feature names in the same stage that this feature must execute after (soft ordering). */
  readonly after?: readonly string[];
  /** When explicitly `false`, this feature is skipped during graph compilation. */
  readonly enabled?: boolean;
  /** Optional structural cache key suffix evaluated before graph cache lookup. */
  readonly topologyKey?:
    | ((topology: {
        readonly surfaceWidth?: number | undefined;
        readonly surfaceHeight?: number | undefined;
        readonly renderScale?: number | undefined;
        readonly fixedSceneScale?: boolean | undefined;
        readonly hasTransparent?: boolean | undefined;
      }) => string)
    | undefined;
  /**
   * When true on a `before-present` feature, the feature consumes an unblitted `targets.currentColor`
   * directly into `targets.outputTarget` (e.g. TBDR fused 3D upscale + native UI), allowing the
   * standard graph to omit a standalone `standard-present-copy` pass.
   */
  readonly consumesUnblittedSceneColor?: boolean | undefined;
  /** When true on a post/after-tonemap feature, requests an unjittered output-domain depth pass (`output-depth`). */
  readonly needsOutputDepth?: boolean | undefined;
  /** Whether this feature requires a separate 1x depth texture for a multisampled view. */
  readonly needsResolvedDepth?: boolean | undefined;
  /** Request the current standard light grid in sampled form for a pass that owns its bind group. */
  readonly requiresLightGridTexture?: (() => boolean) | undefined;
  /** Prepare before SLW and return the scene draw. Only intersecting views also need refraction. */
  installBeforeWater?(
    builder: KernelRenderGraphBuilderLike<Frame>,
    targets: KernelPipelineTargets,
    backdrop?: KernelGraphTextureHandle,
  ): Result<() => Result<void, KernelError>, KernelError>;
  /**
   * True when the feature only samples `targets.sceneColor` and writes its own attachment
   * (handed on through `setCurrentColor`). Such a feature never renders into `sceneColor`,
   * so it does not pin the scene HDR format to `rgba16float`: enabling it keeps packed
   * `rg11b10ufloat` scenes packed and leaves pixels it does not touch unchanged.
   */
  readonly samplesSceneColorOnly?: boolean | undefined;
  /**
   * Optional hint for `'post'`-stage features that read `targets.sceneColor` (HDR) directly and
   * write `targets.outputTarget`, allowing the standard graph to omit allocating the unused
   * intermediate LDR tonemap target and skip the redundant built-in `standard-tonemap` pass.
   */
  readonly replacesTonemap?: boolean;
  /** Optional auto-exposure state reader exposed by the auto-exposure feature for zero-stall PreExposure feedback. */
  readonly autoExposureSource?: {
    readonly getReadStateBuffer: () => BufferId;
    readonly getMode: (cameraAutoMode?: string) => string;
  };
  /** Optional submission-batch scope hooks for features managing an internal history pool. */
  onBeginSubmissionScope?(): number;
  onCommitSubmissionScope?(epochs: ReadonlySet<number>): void;
  onDiscardSubmissionScope?(epochs: ReadonlySet<number>): void;
  install(
    builder: KernelRenderGraphBuilderLike<Frame>,
    targets: KernelPipelineTargets,
  ): Result<void, KernelError>;
  /** Optional lifecycle hook invoked only after a prepared frame is admitted by kernel submission. */
  readonly onFrameSubmitted?: () => void;
  /** Optional lifecycle hook invoked when a prepared frame is aborted or rejected before submission. */
  readonly onFrameDiscarded?: () => void;
  readonly getOpaqueIndirectOwnership?: () => {
    readonly diffuse: boolean;
    readonly specular: boolean;
  };
}

export interface KernelRenderPipeline<Frame> {
  readonly name: string;
  build(
    builder: KernelRenderGraphBuilderLike<Frame>,
    features: readonly KernelRenderFeature<Frame>[],
  ): Result<void, KernelError>;
}

/** Structural interface implemented by `KernelRenderGraphBuilder<Frame>`. */
export interface KernelRenderGraphBuilderLike<Frame> {
  createTexture(
    name: string,
    desc: KernelGraphTextureDesc,
  ): Result<KernelGraphTextureHandle, KernelError>;
  importTexture(
    name: string,
    desc: KernelGraphImportedTextureDesc,
    resolve: (frame: Frame) => TextureOrTempId,
  ): Result<KernelGraphTextureHandle, KernelError>;
  importSurface(
    name: string,
    desc: { readonly format: GPUTextureFormat },
    resolve?: (frame: Frame) => TextureOrTempId,
  ): Result<KernelGraphTextureHandle, KernelError>;
  importBuffer(
    name: string,
    resolve: (frame: Frame) => BufferId,
  ): Result<KernelGraphBufferHandle, KernelError>;
  view(
    texture: KernelGraphTextureHandle,
    desc: KernelGraphTextureViewDesc,
  ): KernelGraphTextureViewHandle;
  addRasterPass(name: string, desc: KernelGraphRasterPassDesc<Frame>): Result<void, KernelError>;
  addComputePass(name: string, desc: KernelGraphComputePassDesc<Frame>): Result<void, KernelError>;
  addCopyTexturePass(
    name: string,
    desc: KernelGraphCopyTexturePassDesc<Frame>,
  ): Result<void, KernelError>;
  addNativeUiPass(name: string, desc: KernelGraphNativeUiPassDesc): Result<void, KernelError>;
  addSurfaceCachePreparePass?(
    name: string,
    desc: KernelGraphSurfaceCachePreparePassDesc<Frame>,
  ): Result<void, KernelError>;
  addCopyBufferPass(
    name: string,
    desc: KernelGraphCopyBufferPassDesc<Frame>,
  ): Result<void, KernelError>;
  addCopyTextureToBufferPass?(
    name: string,
    desc: KernelGraphCopyTextureToBufferPassDesc<Frame>,
  ): Result<void, KernelError>;
  addMipGenPass(
    name: string,
    target: KernelGraphTextureHandle,
    when?: (frame: Frame) => boolean,
    filter?: (frame: Frame, format: GPUTextureFormat) => KernelGraphMipGenFilter | undefined,
  ): Result<void, KernelError>;
  addReadbackPass(
    name: string,
    desc: KernelGraphReadbackPassDesc<Frame>,
  ): Result<void, KernelError>;
  installFeatures(
    stage: KernelRenderFeatureStage,
    features: readonly KernelRenderFeature<Frame>[],
    targets: KernelPipelineTargets,
  ): Result<void, KernelError>;
  textureWriteRevision?(texture: KernelGraphTextureHandle): number;
}
