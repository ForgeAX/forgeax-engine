// In-WASM RenderKernel backed by `WasmWgpuRenderKernel` inside `@forgeax/engine-render-wasm`.
// Executes SceneDelta, Cull, and PHYS_* replay in a single WASM crossing without bouncing back through TS RHI.

import type { FrameRecorder } from './command-stream.js';
import type {
  FrameSubmitReceipt,
  HzbCullCounters,
  HzbMipReadback,
  KernelAssetApi,
  KernelBufferDesc,
  KernelCullParams,
  KernelCullSummary,
  KernelExternalImageSource,
  KernelFrameReadbackPoolStats,
  KernelGpuDeviceObserver,
  KernelHzbController,
  KernelHzbInfo,
  KernelMaterialDesc,
  KernelMeshDesc,
  KernelSamplerDesc,
  KernelSceneLightModifierIds,
  KernelShaderProgramDesc,
  KernelSubmitFault,
  KernelTextureDesc,
  KernelVisibleLightSummary,
  RenderKernelExecutionTarget,
} from './contract.js';
import { TEXTURE_FORMAT_R64_UINT } from './contract.js';
import {
  type DynamicTextureDesc,
  type DynamicTextureUploadSource,
  isByteDynamicSource,
} from './dynamic-texture.js';
import { type KernelError, kernelErr, ok, type Result } from './errors.js';
import type { KernelFrameTimingHandle, KernelPassTimingSample } from './gpu-pass-timing.js';
import type {
  BufferId,
  DynamicTextureId,
  MaterialId,
  MeshId,
  RenderObjectId,
  SamplerId,
  ShaderProgramId,
  TextureId,
} from './handles.js';
import {
  KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL,
  kernelSceneLightModulationWgsl,
} from './pipeline/shared-shaders.js';
import { SceneDeltaWriter } from './scene-delta.js';
import { WasmFrameStaging, wrapWasmCall } from './wasm-frame-staging.js';
import {
  isPooledFrameReadbackTicket,
  WasmWgpuFrameReadbackPool,
} from './wasm-wgpu-frame-readback-pool.js';
import { type JournaledWasmWgpuKernel, journalWasmWgpuKernel } from './wasm-wgpu-journal';
import { type MirroredWasmWgpuKernel, mirrorWasmWgpuKernel } from './wasm-wgpu-mirror';

/** The order in which the Rust kernel's `device_limits` reports its device's limits. */
export const KERNEL_DEVICE_LIMIT_NAMES = [
  'maxTextureDimension2D',
  'maxTextureArrayLayers',
  'maxSampledTexturesPerShaderStage',
  'maxSamplersPerShaderStage',
  'maxUniformBuffersPerShaderStage',
  'maxStorageBuffersPerShaderStage',
  'maxBindGroups',
  'maxVertexAttributes',
  'maxColorAttachments',
  'maxColorAttachmentBytesPerSample',
  'maxStorageTexturesPerShaderStage',
  'maxComputeWorkgroupsPerDimension',
  'maxStorageBufferBindingSize',
  'maxBufferSize',
] as const;

export interface RawWasmWgpuKernel {
  free(): void;
  surface_format?(): string | undefined;
  hdr_color_targets?(): boolean;
  set_surface_display_p3?(enabled: boolean): boolean;
  resize_surface?(width: number, height: number): void;
  set_host_surface_texture?(texture: unknown): void;
  set_capture_resolved(enabled: boolean): void;
  supports_compute?(): boolean;
  supports_scene_4bgl(): boolean;
  supports_forward_extras?(): boolean;
  supports_rg11b10ufloat_renderable?(): boolean;
  supports_depth32float_stencil8?(): boolean;
  supports_hzb_occlusion?(): boolean;
  supports_indirect_first_instance?(): boolean;
  supports_primitive_index?(): boolean;
  peak_mesh_retiring_bytes?(): number;
  supports_cube_array_depth?(): boolean;
  supports_float16_filterable?(): boolean;
  float16_storage_load_mask?(): number;
  supports_r16float_renderable?(): boolean;
  supports_rg16float_renderable?(): boolean;
  supports_rgba16float_renderable?(): boolean;
  supports_rgba32float_renderable?(): boolean;
  gpu_memory_bytes(): number;
  trim_pool_textures?(): number;
  create_mesh(
    vertexLayoutId: number,
    vertexData: Uint8Array,
    indexData: Uint8Array | null | undefined,
    indexCount: number,
    vertexCount: number,
    isUint32Index: boolean,
    topology: number,
    label?: string | null,
  ): number;
  set_mesh_submeshes?(id: number, packed: Uint32Array): void;
  set_mesh_vertex_streams?(id: number, streamsJson: string): void;
  set_mesh_external_vertex_buffer?(id: number, bufferId: number): void;
  update_mesh_vertices?(id: number, vertexData: Uint8Array): void;
  update_mesh_indices?(id: number, indexData: Uint8Array, byteOffset: number): void;
  unregister_borrowed_texture?(id: number): void;
  destroy_mesh(id: number): void;
  create_texture(
    width: number,
    height: number,
    formatCode: number,
    usage: number,
    data: Uint8Array | null | undefined,
    mipLevelCount: number,
    arrayLayerCount: number,
    sampleCount: number,
    label?: string | null,
    dimension?: string | null,
  ): number;
  destroy_texture(id: number): void;
  copy_external_image_to_texture?(
    id: number,
    source: unknown,
    width: number,
    height: number,
    flipY?: boolean | null,
    premultipliedAlpha?: boolean | null,
  ): void;
  native_device?(): unknown;
  native_buffer?(id: number): unknown;
  supports_extended_lighting?(): boolean;
  set_pass_labels?(labels: string[]): void;
  enable_pass_timing?(maxPasses: number, maxFrames: number): boolean;
  timestamp_period_ns?(): number | undefined;
  device_limits?(): Uint32Array;
  take_pass_timing_ticket?(): number;
  poll_pass_timing?(ticket: number): BigUint64Array | undefined;
  release_pass_timing?(ticket: number): void;
  set_scene_light_function_atlas?(atlas: number, info: number): void;
  set_scene_cloud_shadow?(map: number): void;
  set_scene_bounds_enabled?(enabled: boolean): void;
  scene_bounds_bytes?(): number;
  set_scene_occlusion_draws_enabled?(enabled: boolean): void;
  scene_occlusion_draws_bytes?(): number;
  supports_occlusion_draws?(): boolean;
  set_scene_light_modifiers?(ies: number, cookie: number, sampler: number, info: number): void;
  set_reflection_probes?(pmremArray: number, table: number): void;
  set_scene_shadow_arrays?(csmTexId: number, spotTexId: number, pointTexId: number): void;
  set_scene_shadow_map?(texId: number): void;
  set_scene_ltc_textures?(lambertTexId: number, ggxTexId: number): void;
  set_scene_planar_reflection?(reflectionTexId: number, uniformBufId: number): void;
  set_forward_screen_skylight?(bytes: Uint8Array): void;
  set_forward_screen_sky_sh?(bytes: Uint8Array): void;
  set_forward_screen_prefilter?(texId: number): void;
  upload_visible_surface_data?(
    visibleSurfaceRows: Uint32Array,
    prevObjectsBytes: Uint8Array,
    temporalViewBytes: Uint8Array,
  ): void;
  set_visible_surface_two_phase?(
    enabled: boolean,
    width: number,
    height: number,
    currVp: Float32Array,
    prevVp: Float32Array,
    resetHzb: boolean,
  ): void;
  upload_occlusion_culling_data?(
    objectBoundsBytes: Uint8Array,
    byteLen: number,
    width: number,
    height: number,
    currVp: Float32Array,
    prevVp: Float32Array,
    resetHzb: boolean,
    frustumCullEnabled: boolean,
  ): void;
  reset_visible_surface_hzb?(): void;
  scene_row_to_object_id_ptr?(): number;
  scene_row_to_object_id_len?(): number;
  hzb_prev_info?(): Uint32Array | undefined;
  hzb_pyramid_memory_bytes?(): number;
  hzb_is_history_valid?(): boolean;
  begin_hzb_read_cull_counters?(): number;
  begin_hzb_read_prev_mip?(mipLevel: number): number;
  write_texture_layer?(id: number, mipLevel: number, layer: number, bytes: Uint8Array): void;
  write_texture_region?(
    id: number,
    bytes: Uint8Array,
    offset: number,
    bytesPerRow: number,
    rowsPerImage: number | null | undefined,
    originX: number,
    originY: number,
    originZ: number,
    width: number,
    height: number,
    depthOrArrayLayers: number,
  ): void;
  import_gpu_texture?(id: number, texture: unknown): void;
  set_external_texture?(id: number, external: unknown): void;
  create_dynamic_texture(width: number, height: number, formatCode: number): number;
  upload_dynamic_texture(
    id: number,
    revision: number,
    width: number,
    height: number,
    data: Uint8Array,
  ): boolean;
  destroy_dynamic_texture(id: number): void;
  create_buffer(
    size: number,
    usage: number,
    data?: Uint8Array | null,
    label?: string | null,
  ): number;
  write_buffer(id: number, offset: number, data: Uint8Array): void;
  destroy_buffer(id: number): void;
  create_sampler(
    hash: number,
    addressModeU?: string | null,
    addressModeV?: string | null,
    addressModeW?: string | null,
    magFilter?: string | null,
    minFilter?: string | null,
    mipmapFilter?: string | null,
    compare?: string | null,
    label?: string | null,
    maxAnisotropy?: number | null,
  ): number;
  destroy_sampler(id: number): void;
  register_shader_program(
    code: string,
    vertexEntryPoint: string | null | undefined,
    fragmentEntryPoint: string | null | undefined,
    computeEntryPoint: string | null | undefined,
    layoutFamilyId: number,
    vertexLayoutsJson: string | null | undefined,
    colorFormatsJson: string | null | undefined,
    depthFormat: string | null | undefined,
    sampleCount: number,
    blendMode: string | null | undefined,
    primitiveTopology: string | null | undefined,
    label?: string | null,
    extraStateJson?: string | null,
  ): number;
  destroy_shader_program(id: number): void;
  /** Takes the JSON form of `KernelMaterialDesc`, as the native binding does. */
  create_material(descJson: string, paramBytes: Uint8Array): number;
  update_material_params?(id: number, paramBytes: Uint8Array): void;
  set_skin_joints?(slotOffset: number, jointMatrices: Float32Array): void;
  destroy_material(id: number): void;
  ensure_delta_buffer(minBytes: number): number;
  delta_buffer_capacity(): number;
  commit_scene_delta_len(byteLen: number): number;
  begin_frame(frameId: number, surfaceWidth: number, surfaceHeight: number): void;
  /** Closes the active frame without submitting it. */
  abandon_frame?(): void;
  begin_frame_batch?(): void;
  end_frame_batch?(): void;
  abort_frame_batch?(): void;
  cull_vp_ptr(): number;
  cull(
    camX: number,
    camY: number,
    camZ: number,
    layerMask: number,
    flags: number,
    lodBias: number,
  ): number;
  cull_summary_ptr(): number;
  cull_lights_ptr(): number;
  ensure_cmd_buffer(minWords: number): number;
  cmd_buffer_capacity(): number;
  submit_frame_words(wordLen: number, uniformData: Uint8Array): number;
  prewarm_surface_pipelines?(bindings: Uint32Array): number;
  /** The first device error since the last call (a kernel that owns its device). */
  take_device_error?(): string | undefined;
  resolved_cmds_ptr(): number;
  resolved_cmds_len(): number;
  receipt_ptr(): number;
  submitted_scene_draw_count?(): number;
  submitted_triangle_count?(): number;
  submitted_bitmap_ptr(): number;
  submitted_bitmap_len(): number;
  object_count(): number;
  /** Requests completion of everything submitted so far; returns the serial it completes as. */
  begin_submitted_work_done(): number;
  /** The highest `begin_submitted_work_done` serial the device has finished. */
  completed_work_serial(): number;
  begin_readback_ticket(ticketId: number): void;
  /** Returns `undefined` while the readback's map is outstanding. */
  poll_readback_ticket(ticketId: number):
    | {
        readonly width: number;
        readonly height: number;
        readonly format: GPUTextureFormat;
        readonly pixels: Uint8Array;
      }
    | undefined;
  abort_in_flight_readbacks?(): void;
  discard_readback_ticket?(ticketId: number): void;
  begin_read_buffer?(id: number, size: number): number;
  poll_read_buffer?(ticketId: number): Uint8Array | undefined;
}

interface LinkedBlitzPainter {
  paint(kernel: RawWasmWgpuKernel, document: unknown, target: number, reset: boolean): boolean;
  free(): void;
}

export interface WasmWgpuKernelModule {
  /** Only the linked carrier exports the native Vello painter. */
  readonly BlitzPainter?: new () => LinkedBlitzPainter;
  kernelWasmMemory: () => WebAssembly.Memory;
  /** Creates a kernel that owns its device; with a canvas it presents to it, else it is headless. */
  createWasmWgpuKernelForCanvas?: (
    canvas: WasmWgpuKernelCanvas | null,
    backend: 'webgpu' | 'webgl2',
    onDeviceLost: (reason: string, message: string) => void,
    onDeviceCreated?: ((device: GPUDevice) => void | Promise<void>) | null,
    premultipliedAlpha?: boolean | null,
    disableIndirectFirstInstance?: boolean | null,
  ) => Promise<RawWasmWgpuKernel>;
}

/**
 * A host canvas that is not a DOM canvas, such as a mini-game canvas. A WebGL2 kernel can
 * present to it: it needs the context, the backing size, and nothing of the DOM.
 */
export interface HostWebGl2Canvas {
  readonly width: number;
  readonly height: number;
  getContext(kind: 'webgl2', attributes?: unknown): unknown;
  addEventListener?: unknown;
}

/** What a device-owning kernel can present to itself. */
export type WasmWgpuKernelCanvas = HTMLCanvasElement | OffscreenCanvas | HostWebGl2Canvas;

/** Why an owning kernel's device stopped working. */
export interface WasmWgpuDeviceLostInfo {
  readonly reason: string;
  readonly message: string;
}

export interface WasmWgpuKernelOptions {
  readonly captureResolved?: boolean | undefined;
  readonly adapterName?: string | undefined;
  readonly backendName?: string | undefined;
}

/**
 * How long a readback may wait for its staging buffer's map before it is reported failed. A map
 * completes only after the device has executed every frame submitted before it, and a software
 * rasterizer can hold tens of seconds of queued frames, so the bound is far above one frame. A
 * lost device rejects the map at once and does not wait for it.
 */
const READBACK_MAP_TIMEOUT_MS = 120_000;

/** Stands in for a freed kernel: every call is rejected as `kernel-disposed`. */
const DISPOSED_KERNEL = new Proxy(
  {},
  {
    get: () => () => {
      throw 'kernel-disposed';
    },
  },
) as RawWasmWgpuKernel;

/**
 * Deduplicates immutable `GPUShaderModule` compilation by WGSL source on a WebGPU `GPUDevice`.
 * Multi-entry-point WGSL modules (DoF, TemporalUpscaler, HZB, etc.) register several shader programs from the
 * same source string; caching at the device boundary shares one compiled module across entry
 * points without leaking references past device loss or disposal.
 */
function installShaderModuleCache(device: GPUDevice): () => void {
  const ownDesc = Object.getOwnPropertyDescriptor(device, 'createShaderModule');
  const ownCreate =
    typeof ownDesc?.value === 'function'
      ? (ownDesc.value as GPUDevice['createShaderModule'])
      : undefined;
  const cache = new Map<string, GPUShaderModule>();
  const cachedCreate: GPUDevice['createShaderModule'] = function createShaderModule(
    this: GPUDevice,
    descriptor: GPUShaderModuleDescriptor,
  ): GPUShaderModule {
    const code = descriptor.code;
    const cacheable = typeof code === 'string' && descriptor.compilationHints === undefined;
    if (cacheable) {
      const existing = cache.get(code);
      if (existing !== undefined) return existing;
    }
    const base =
      ownCreate ?? (Object.getPrototypeOf(device) as GPUDevice | null)?.createShaderModule;
    if (typeof base !== 'function') {
      throw new TypeError('GPUDevice.createShaderModule is unavailable');
    }
    const module = base.call(this, descriptor);
    if (cacheable) cache.set(code, module);
    return module;
  };
  Object.defineProperty(device, 'createShaderModule', {
    configurable: true,
    writable: true,
    value: cachedCreate,
  });
  return () => {
    cache.clear();
  };
}

/** The optional pipeline state of a shader program as JSON; `null` when none is set. */
function shaderProgramExtraJson(desc: KernelShaderProgramDesc): string | null {
  const extra = {
    colorTargets: desc.colorTargets,
    depthStencil: desc.depthStencil,
    blendState: desc.blendState,
    customMaterialLayout: desc.customMaterialLayout,
    bindGroupLayouts: desc.bindGroupLayouts,
    alphaToCoverage: desc.alphaToCoverage,
    cullMode: desc.cullMode,
    frontFace: desc.frontFace,
    maxVertexStreamCount: desc.maxVertexStreamCount,
    vertexStreamMask: desc.vertexStreamMask,
    prewarmDepthOnly: desc.prewarmDepthOnly,
  };
  // JSON.stringify omits the unset fields.
  return Object.values(extra).some((value) => value !== undefined) ? JSON.stringify(extra) : null;
}

interface WorkDoneWaiter {
  /** A polled wgpu serial or the state of a browser queue notification. */
  fence: number | 'pending' | 'done';
  readonly resolve: () => void;
}

export class WasmWgpuRenderKernel
  extends WasmFrameStaging<RawWasmWgpuKernel>
  implements RenderKernelExecutionTarget
{
  readonly backendKind = 'rust-wgpu-wasm' as const;
  readonly mode = 'wasm' as const;
  readonly supportsSceneAccel = false;
  /** Settles when the kernel's device is lost. */
  deviceLost?: Promise<WasmWgpuDeviceLostInfo>;
  private readonly deviceErrorListeners = new Set<(message: string) => void>();
  private readonly trimListeners = new Set<() => void>();
  private hzbController: KernelHzbController | undefined;
  private submitFault: (() => KernelSubmitFault | undefined) | undefined;

  /**
   * Reports validation, out-of-memory and internal errors of the device this kernel owns, as
   * wgpu formats them. A device reports them after the submit that caused them; the kernel
   * reads them once per submitted frame. Returns the unsubscribe.
   */
  setPreViewTranslation(tx: number, ty: number, tz: number): void {
    const raw = this.raw as unknown as {
      set_pre_view_translation?: (x: number, y: number, z: number) => void;
    };
    raw.set_pre_view_translation?.(tx, ty, tz);
  }

  setObjectWorldOriginF64(objectId: number, ox: number, oy: number, oz: number): void {
    const raw = this.raw as unknown as {
      set_object_world_origin_f64?: (id: number, x: number, y: number, z: number) => void;
    };
    raw.set_object_world_origin_f64?.(objectId >>> 0, ox, oy, oz);
  }

  removeObjectWorldOriginF64(objectId: number): void {
    const raw = this.raw as unknown as {
      remove_object_world_origin_f64?: (id: number) => void;
    };
    raw.remove_object_world_origin_f64?.(objectId >>> 0);
  }

  onDeviceError(listener: (message: string) => void): () => void {
    this.deviceErrorListeners.add(listener);
    return () => {
      this.deviceErrorListeners.delete(listener);
    };
  }
  private releaseSurfaceListeners: (() => void) | undefined;
  /** Marks an owned device as released, so its destruction is not reported as a loss. */
  private releaseOwnedDevice: (() => void) | undefined;
  /** The canvas an owning kernel presents to; its backing size is the surface size. */
  private surfaceCanvas: WasmWgpuKernelCanvas | undefined;
  /** Reports a lost WebGL2 context of a canvas that has no events; asked once per frame. */
  private surfaceLost: (() => boolean) | undefined;
  private surfaceWidth = 0;
  private surfaceHeight = 0;
  readonly assets: KernelAssetApi;

  private readonly mod: WasmWgpuKernelModule;
  private blitzPainter: LinkedBlitzPainter | undefined;

  /** Pass two bindings from this same WASM instance, never a serialized frame. */
  paintBlitzUi(document: unknown, target: number, reset: boolean): boolean {
    if (this.disposed || this.rawPoisoned) throw new Error('kernel-disposed');
    const Painter = this.mod.BlitzPainter;
    if (!Painter) throw new Error('Linked Blitz painter is unavailable on this kernel');
    this.blitzPainter ??= new Painter();
    return this.blitzPainter.paint(this.raw, document, target, reset);
  }

  protected raw: RawWasmWgpuKernel;
  private ownedDevice: GPUDevice | undefined;
  private rawPoisoned = false;
  private poisonedRaw: RawWasmWgpuKernel | undefined;
  private readonly lightsOut: KernelVisibleLightSummary[] = [];
  private lastRevision = 0;
  private nextBorrowedTextureId = 0x4000_0000;
  private sceneLightModulationWgsl: string | undefined;
  private passTimingCapacity = 0;
  private readonly staleTimingTickets: number[] = [];
  private readonly staleReadBufferTickets: number[] = [];
  private staleReadBufferDrainPending = false;
  private readonly frameReadbackPool = new WasmWgpuFrameReadbackPool({
    hasBufferHandleCapability: () =>
      !this.disposed &&
      !this.rawPoisoned &&
      typeof this.raw.native_buffer === 'function' &&
      this.raw.native_device?.() !== undefined,
    createRawBuffer: (size, usage, label) => {
      const res = wrapWasmCall('WasmWgpuRenderKernel.createReadbackSlot', () =>
        this.raw.create_buffer(size, usage, null, label),
      );
      return res.ok ? res.value : undefined;
    },
    getRawBufferHandle: (id) => {
      if (this.disposed || this.rawPoisoned || typeof this.raw.native_buffer !== 'function') {
        return undefined;
      }
      const res = wrapWasmCall(
        'WasmWgpuRenderKernel.nativeBuffer',
        () => this.raw.native_buffer?.(id),
        id,
      );
      return res.ok ? (res.value as GPUBuffer | undefined) : undefined;
    },
    destroyRawBuffer: (id) => {
      this.clearBoundBufferCache(id);
      wrapWasmCall(
        'WasmWgpuRenderKernel.destroyReadbackSlot',
        () => this.raw.destroy_buffer(id),
        id,
      );
    },
    isKernelAlive: () => !this.disposed && !this.rawPoisoned,
  });
  private readonly boundLightModifiers = new Uint32Array(4);
  private sceneRowToObjectIdScratch = new Uint32Array(0);
  private boundLightFunctionAtlas = 0;
  private boundCloudShadow = 0;
  private boundLightFunctionInfo = 0;
  private boundReflectionProbePmrem = 0;
  private boundReflectionProbeTable = 0;
  private boundShadowCsm = 0;
  private boundShadowSpot = 0;
  private boundShadowPoint = 0;
  private boundLtcLambert = 0;
  private boundLtcGgx = 0;
  private boundPlanarReflectionTex = 0;
  private boundPlanarReflectionBuf = 0;

  /**
   * Creates a kernel that owns its device. With a canvas it presents to that canvas itself;
   * with `null` it is headless and renders into its own textures.
   */
  private frameSubmitted: (() => void) | undefined;
  /** Open frame batches; the views submitted inside one are a single frame to the observer. */
  private frameBatchDepth = 0;
  private frameBatchSubmitted = false;
  private observerFrameDepth = 0;
  private observerFrameSubmitted = false;
  private journal: JournaledWasmWgpuKernel | undefined;
  /** Callers waiting for submitted work, in request order. */
  private readonly workDoneWaiters: WorkDoneWaiter[] = [];
  private workDoneClosed = false;
  private workDonePoll: ReturnType<typeof setTimeout> | undefined;
  private workDoneEmptyPolls = 0;
  private readonly pendingSurfacePipelines: number[] = [];
  /** The browser queue that announces completion; `null` on a device without one. */
  private workDoneQueue: GPUQueue | null | undefined;
  /** Live headless WebGPU capture twin following a WebGL2 kernel, if any. */
  private captureTwin:
    | Pick<MirroredWasmWgpuKernel, 'paceSubmittedWork' | 'releaseWaiters'>
    | undefined;
  /** The texture of a canvas-like host target the next frame presents to. */
  private hostSurfaceTexture: (() => GPUTexture | null | undefined) | undefined;

  static async createForCanvas(
    mod: WasmWgpuKernelModule,
    canvas: WasmWgpuKernelCanvas | null,
    backend: 'webgpu' | 'webgl2',
    options?: WasmWgpuKernelOptions & {
      readonly gpuDeviceObserver?: KernelGpuDeviceObserver | undefined;
      /**
       * Fixture seam: called before each frame's commands are submitted; a returned fault
       * rejects that submit as a backend runtime error and the kernel submits nothing.
       */
      readonly submitFault?: (() => KernelSubmitFault | undefined) | undefined;
      /**
       * Keeps a journal of the kernel's calls within this many bytes, for capture where no
       * WebGPU device can be recorded (`captureJournal`). Unused when a WebGPU twin runs.
       */
      readonly journalBudgetBytes?: number | undefined;
      /** `false` keeps a WebGL2 kernel from running a WebGPU twin for the observer. */
      readonly captureTwin?: boolean | undefined;
      /** Optional WebGPU-capable module used to construct a headless capture twin for a WebGL2 kernel. */
      readonly captureTwinModule?: WasmWgpuKernelModule | undefined;
      /** How the page composites the canvas; `'opaque'` when omitted. */
      readonly surfaceAlphaMode?: 'opaque' | 'premultiplied' | undefined;
      /** Omits `indirect-first-instance` from requested WebGPU device features (for capability-gate testing). */
      readonly disableIndirectFirstInstance?: boolean | undefined;
      /**
       * A presentation target the kernel cannot bind itself, such as a Node window or a test
       * target. Called once with the kernel's WebGPU device to configure the target; the
       * function it returns yields the texture each frame presents to. Needs `canvas` to be
       * `null` and the WebGPU backend.
       */
      readonly hostSurface?:
        | ((device: GPUDevice) => () => GPUTexture | null | undefined)
        | undefined;
    },
  ): Promise<WasmWgpuRenderKernel> {
    if (mod.createWasmWgpuKernelForCanvas === undefined) {
      throw new Error('this render-wasm payload cannot create a device-owning kernel');
    }
    // Disposal destroys the device; that is not a loss to report.
    let disposed = false;
    let reportLost: (info: WasmWgpuDeviceLostInfo) => void = () => {};
    const deviceLost = new Promise<WasmWgpuDeviceLostInfo>((resolve) => {
      reportLost = (info) => {
        if (!disposed) resolve(info);
      };
    });
    const observer = options?.gpuDeviceObserver;
    const clearShaderCaches: (() => void)[] = [];
    const clearAllShaderCaches = (): void => {
      for (const clear of clearShaderCaches) clear();
      clearShaderCaches.length = 0;
    };
    let createdDevice: GPUDevice | undefined;
    const onWebGpuDeviceCreated = async (device: GPUDevice): Promise<void> => {
      createdDevice = device;
      clearShaderCaches.push(installShaderModuleCache(device));
      await observer?.deviceCreated(device);
    };
    const primary = await mod.createWasmWgpuKernelForCanvas(
      canvas,
      backend,
      (reason, message) => reportLost({ reason, message }),
      backend === 'webgpu' ? onWebGpuDeviceCreated : null,
      options?.surfaceAlphaMode === 'premultiplied',
      options?.disableIndirectFirstInstance === true,
    );
    // A WebGL2 kernel has no GPUDevice to observe. With an observer and WebGPU on the host, a
    // headless WebGPU twin follows it and the observer receives the twin's device.
    let retireTwin: (reason: string) => void = () => {};
    const twin =
      backend === 'webgl2' && observer !== undefined && options?.captureTwin !== false
        ? await WasmWgpuRenderKernel.createCaptureTwin(
            mod,
            options?.captureTwinModule,
            primary,
            canvas,
            observer,
            (reason) => retireTwin(reason),
            (clear) => clearShaderCaches.push(clear),
          )
        : undefined;
    // An explicit budget journals any kernel; the observer's applies where it gets no device.
    const journalBudget =
      options?.journalBudgetBytes ??
      (backend === 'webgl2' ? observer?.journalBudgetBytes : undefined);
    const journal =
      twin === undefined && journalBudget !== undefined
        ? journalWasmWgpuKernel(primary, () => mod.kernelWasmMemory().buffer, journalBudget, {
            width: canvas?.width ?? 1,
            height: canvas?.height ?? 1,
            format: primary.surface_format?.() ?? 'rgba8unorm',
          })
        : undefined;
    const raw = twin?.raw ?? journal?.raw ?? primary;
    const kernel = new WasmWgpuRenderKernel(mod, raw, options);
    kernel.ownedDevice = createdDevice;
    kernel.captureTwin = twin;
    kernel.journal = journal;
    kernel.submitFault = options?.submitFault;
    if (journal !== undefined && backend === 'webgl2') observer?.journalCreated?.(journal.encode);
    kernel.frameSubmitted = observer?.frameSubmitted?.bind(observer);
    retireTwin = (reason) => {
      // The twin no longer shows this kernel's frames, so its frames must not close a capture.
      kernel.frameSubmitted = undefined;
      observer?.deviceRetired?.(reason);
    };
    kernel.deviceLost = deviceLost;
    // A lost device finishes nothing more; its waiters are released, not left pending.
    void deviceLost.then(() => {
      clearAllShaderCaches();
      kernel.releaseWorkDoneWaiters();
    });
    kernel.releaseOwnedDevice = () => {
      disposed = true;
      clearAllShaderCaches();
    };
    if (canvas === null) {
      if (options?.hostSurface !== undefined) kernel.bindHostSurface(options.hostSurface);
      return kernel;
    }
    if (backend === 'webgl2') kernel.watchWebGl2ContextLoss(canvas, reportLost);
    kernel.surfaceCanvas = canvas;
    kernel.surfaceWidth = canvas.width;
    kernel.surfaceHeight = canvas.height;
    return kernel;
  }

  /** A headless WebGPU kernel that follows `primary` so the observer has a device to record. */
  private static async createCaptureTwin(
    mod: WasmWgpuKernelModule,
    captureTwinModule: WasmWgpuKernelModule | undefined,
    primary: RawWasmWgpuKernel,
    canvas: WasmWgpuKernelCanvas | null,
    observer: KernelGpuDeviceObserver,
    retired: (reason: string) => void,
    onCacheCreated?: (clear: () => void) => void,
  ): Promise<MirroredWasmWgpuKernel | undefined> {
    const twinMod = captureTwinModule ?? mod;
    const second = await twinMod
      .createWasmWgpuKernelForCanvas?.(
        null,
        'webgpu',
        () => {},
        async (device) => {
          onCacheCreated?.(installShaderModuleCache(device));
          await observer.deviceCreated(device);
        },
        false,
      )
      .catch(() => undefined);
    if (second === undefined) return undefined;
    return mirrorWasmWgpuKernel(
      primary,
      second,
      () => mod.kernelWasmMemory().buffer,
      { width: canvas?.width ?? 1, height: canvas?.height ?? 1 },
      retired,
      () => twinMod.kernelWasmMemory().buffer,
    );
  }

  private bindHostSurface(
    hostSurface: (device: GPUDevice) => () => GPUTexture | null | undefined,
  ): void {
    const device = this.raw.native_device?.() as GPUDevice | undefined;
    if (device === undefined || this.raw.set_host_surface_texture === undefined) {
      this.dispose();
      throw new Error('kernel-wgpu-host-surface-needs-webgpu');
    }
    this.hostSurfaceTexture = hostSurface(device);
    // Bound once now so the kernel reports the target's format before the first frame.
    this.raw.set_host_surface_texture(this.hostSurfaceTexture() ?? null);
  }

  /** wgpu's WebGL2 device does not observe its context; the canvas is its loss signal. */
  private watchWebGl2ContextLoss(
    canvas: WasmWgpuKernelCanvas,
    reportLost: (info: WasmWgpuDeviceLostInfo) => void,
  ): void {
    if (typeof canvas.addEventListener === 'function') {
      const target = canvas as HTMLCanvasElement | OffscreenCanvas;
      const onContextLost = (event: Event): void => {
        // A context is restorable only when its loss event was cancelled.
        event.preventDefault();
        reportLost({ reason: 'unknown', message: 'WebGL context lost' });
      };
      target.addEventListener('webglcontextlost', onContextLost, { once: true });
      this.releaseSurfaceListeners = () =>
        target.removeEventListener('webglcontextlost', onContextLost);
      return;
    }
    // A host canvas without events: its context is asked before each frame begins.
    const context = (canvas as HostWebGl2Canvas).getContext('webgl2') as {
      isContextLost?: () => boolean;
    } | null;
    this.surfaceLost = () => {
      if (context?.isContextLost?.() !== true) return false;
      reportLost({ reason: 'unknown', message: 'WebGL context lost' });
      return true;
    };
  }

  /**
   * The journal of this kernel's calls up to the last submitted frame, for re-execution under
   * a recorder; `undefined` when the kernel was created without a journal budget.
   */
  captureJournal(): ReturnType<JournaledWasmWgpuKernel['encode']> | undefined {
    return this.journal?.encode();
  }

  /** Whether an owning kernel's device renders and filters `rgba16float` targets. */
  supportsHdrColorTargets(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    return this.raw.hdr_color_targets?.() === true;
  }

  /**
   * Presents an owning kernel's surface in `colorSpace`. The value is whether the surface now
   * presents in it; an unsupported Display P3 request leaves the surface in sRGB.
   */
  setSurfaceColorSpace(colorSpace: 'srgb' | 'display-p3'): Result<boolean, KernelError> {
    return this.callRaw(
      'WasmWgpuRenderKernel.setSurfaceColorSpace',
      () => this.raw.set_surface_display_p3?.(colorSpace === 'display-p3') === true,
    );
  }

  /** The format of the surface an owning kernel presents to. */
  surfaceFormat(): GPUTextureFormat | undefined {
    if (this.disposed || this.rawPoisoned) return undefined;
    return this.raw.surface_format?.() as GPUTextureFormat | undefined;
  }

  private constructor(
    mod: WasmWgpuKernelModule,
    raw: RawWasmWgpuKernel,
    options?: WasmWgpuKernelOptions,
  ) {
    super();
    this.mod = mod;
    this.raw = raw;
    if (options?.captureResolved) {
      this.raw.set_capture_resolved(true);
    }
    this.assets = this.createAssetApi();
  }

  /**
   * Detects whether a synchronous JS exception or trap unwound across a `wasm-bindgen`
   * `&mut self` frame, leaving the Rust `WasmRefCell` permanently borrowed. Once poisoned,
   * every further call into that WASM handle (including `free()`) throws a recursive-use
   * aliasing error, so the wrapper retires `raw` cleanly and tears down the owned device in JS.
   */
  private detectPoisonedRaw(): boolean {
    if (this.rawPoisoned || this.disposed) return this.rawPoisoned;
    if (typeof this.raw.object_count !== 'function') return false;
    try {
      this.raw.object_count();
      return false;
    } catch {
      this.rawPoisoned = true;
      this.poisonedRaw = this.raw;
      this.raw = DISPOSED_KERNEL;
      this.releaseWorkDoneWaiters();
      return true;
    }
  }

  private callRaw<T>(owner: string, fn: () => T, handle?: number): Result<T, KernelError> {
    if (this.disposed || this.rawPoisoned) {
      return kernelErr('kernel-disposed', owner, 'live kernel', 'disposed', handle);
    }
    const res = wrapWasmCall(owner, fn, handle);
    if (!res.ok) {
      this.detectPoisonedRaw();
    }
    return res;
  }

  override beginSceneDelta(minBytes = 64 * 1024): SceneDeltaWriter {
    if (this.disposed || this.rawPoisoned) {
      return new SceneDeltaWriter(minBytes);
    }
    return super.beginSceneDelta(minBytes);
  }

  protected mem(): ArrayBuffer {
    return this.mod.kernelWasmMemory().buffer;
  }

  setCaptureResolved(enabled: boolean): void {
    if (this.disposed || this.rawPoisoned) return;
    this.raw.set_capture_resolved(enabled);
  }

  supportsCompute(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    if (typeof this.raw.supports_compute === 'function') {
      return this.raw.supports_compute() === true;
    }
    return this.raw.supports_scene_4bgl();
  }

  get hasSceneReflectionBindings(): boolean {
    return (
      this.boundReflectionProbePmrem !== 0 ||
      this.boundReflectionProbeTable !== 0 ||
      this.boundPlanarReflectionTex !== 0 ||
      this.boundPlanarReflectionBuf !== 0
    );
  }

  get supportsUniformShadowGather(): boolean {
    // The browser supplies a GPUDevice for WebGPU only. WebGL2 exposes ESSL 3.00.
    return this.ownedDevice !== undefined;
  }

  private deviceHas(feature: GPUFeatureName): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    const device = this.ownedDevice ?? (this.raw.native_device?.() as GPUDevice | undefined);
    return device?.features?.has(feature) === true;
  }

  get supportsShaderF16(): boolean {
    return this.deviceHas('shader-f16');
  }
  get textureCompressionBc(): boolean {
    return this.deviceHas('texture-compression-bc');
  }
  get textureCompressionEtc2(): boolean {
    return this.deviceHas('texture-compression-etc2');
  }
  get textureCompressionAstc(): boolean {
    return this.deviceHas('texture-compression-astc');
  }
  get float32Filterable(): boolean {
    return this.deviceHas('float32-filterable');
  }

  supportsScene4Bgl(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    return this.raw.supports_scene_4bgl();
  }

  supportsForwardExtras(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    if (typeof this.raw.supports_forward_extras === 'function') {
      return this.raw.supports_forward_extras() === true;
    }
    return this.raw.supports_scene_4bgl();
  }

  supportsExtendedLighting(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    return this.raw.supports_extended_lighting?.() === true;
  }

  supportsRg11b10ufloatRenderable(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    return this.raw.supports_rg11b10ufloat_renderable?.() === true;
  }

  private storageLoadMask(): number {
    if (this.disposed || this.rawPoisoned) return 0;
    return this.raw.float16_storage_load_mask?.() ?? 0;
  }

  supportsR16FloatStorageLoad(): boolean {
    return (this.storageLoadMask() & 1) !== 0;
  }

  supportsRg16FloatStorageLoad(): boolean {
    return (this.storageLoadMask() & 2) !== 0;
  }

  supportsRgba16FloatStorageLoad(): boolean {
    return (this.storageLoadMask() & 4) !== 0;
  }

  supportsDepth32FloatStencil8(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    return this.raw.supports_depth32float_stencil8?.() === true;
  }

  supportsHzbOcclusion(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    return this.raw.supports_hzb_occlusion?.() === true;
  }

  supportsIndirectFirstInstance(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    return this.raw.supports_indirect_first_instance?.() === true;
  }

  supportsPrimitiveIndex(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    return this.raw.supports_primitive_index?.() === true;
  }

  peakMeshRetiringBytes(): number | undefined {
    if (this.disposed || this.rawPoisoned) return undefined;
    return this.raw.peak_mesh_retiring_bytes?.() ?? 0;
  }

  supportsCubeArrayDepth(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    return this.raw.supports_cube_array_depth?.() === true;
  }

  float16Filterable(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    if (typeof this.raw.supports_float16_filterable === 'function') {
      return this.raw.supports_float16_filterable() === true;
    }
    return this.raw.hdr_color_targets?.() === true;
  }

  r16floatRenderable(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    if (typeof this.raw.supports_r16float_renderable === 'function') {
      return this.raw.supports_r16float_renderable() === true;
    }
    return this.raw.hdr_color_targets?.() === true;
  }

  rg16floatRenderable(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    if (typeof this.raw.supports_rg16float_renderable === 'function') {
      return this.raw.supports_rg16float_renderable() === true;
    }
    return this.raw.hdr_color_targets?.() === true;
  }

  rgba16floatRenderable(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    if (typeof this.raw.supports_rgba16float_renderable === 'function') {
      return this.raw.supports_rgba16float_renderable() === true;
    }
    return this.raw.hdr_color_targets?.() === true;
  }

  rgba32floatRenderable(): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    if (typeof this.raw.supports_rgba32float_renderable === 'function') {
      return this.raw.supports_rgba32float_renderable() === true;
    }
    return this.raw.hdr_color_targets?.() === true;
  }

  maxColorAttachments(): number {
    return this.deviceLimits()?.maxColorAttachments ?? (this.supportsScene4Bgl() ? 8 : 4);
  }

  maxColorAttachmentBytesPerSample(): number {
    return this.deviceLimits()?.maxColorAttachmentBytesPerSample ?? 32;
  }

  setSceneShadowArrays(
    csmTexId: TextureId | 0,
    spotTexId: TextureId | 0,
    pointTexId: TextureId | 0,
  ): void {
    if (this.disposed || this.rawPoisoned) return;
    const csm = csmTexId >>> 0;
    const spot = spotTexId >>> 0;
    const point = pointTexId >>> 0;
    if (
      csm === this.boundShadowCsm &&
      spot === this.boundShadowSpot &&
      point === this.boundShadowPoint
    ) {
      return;
    }
    this.boundShadowCsm = csm;
    this.boundShadowSpot = spot;
    this.boundShadowPoint = point;
    this.raw.set_scene_shadow_arrays?.(csm, spot, point);
  }

  setSceneShadowMap(texId: TextureId | 0): void {
    this.setSceneShadowArrays(texId, 0, 0);
  }

  setSceneLtcTextures(lambertTexId: TextureId | 0, ggxTexId: TextureId | 0): void {
    if (this.disposed || this.rawPoisoned) return;
    const lambert = lambertTexId >>> 0;
    const ggx = ggxTexId >>> 0;
    if (lambert === this.boundLtcLambert && ggx === this.boundLtcGgx) return;
    this.boundLtcLambert = lambert;
    this.boundLtcGgx = ggx;
    this.raw.set_scene_ltc_textures?.(lambert, ggx);
  }

  setScenePlanarReflection(reflectionTexId: TextureId | 0, uniformBufId: BufferId | 0): void {
    if (this.disposed || this.rawPoisoned) return;
    const tex = reflectionTexId >>> 0;
    const buf = uniformBufId >>> 0;
    if (tex === this.boundPlanarReflectionTex && buf === this.boundPlanarReflectionBuf) return;
    this.boundPlanarReflectionTex = tex;
    this.boundPlanarReflectionBuf = buf;
    this.raw.set_scene_planar_reflection?.(tex, buf);
  }

  private clearBoundTextureCache(id: number): void {
    const u = id >>> 0;
    if (this.boundShadowCsm === u) this.boundShadowCsm = 0;
    if (this.boundShadowSpot === u) this.boundShadowSpot = 0;
    if (this.boundShadowPoint === u) this.boundShadowPoint = 0;
    if (this.boundLtcLambert === u) this.boundLtcLambert = 0;
    if (this.boundLtcGgx === u) this.boundLtcGgx = 0;
    if (this.boundPlanarReflectionTex === u) this.boundPlanarReflectionTex = 0;
    if (this.boundReflectionProbePmrem === u) this.boundReflectionProbePmrem = 0;
    if (this.boundLightFunctionAtlas === u) this.boundLightFunctionAtlas = 0;
    if (this.boundCloudShadow === u) this.boundCloudShadow = 0;
    if (this.boundLightModifiers[0] === u) this.boundLightModifiers[0] = 0;
    if (this.boundLightModifiers[1] === u) this.boundLightModifiers[1] = 0;
  }

  private clearBoundBufferCache(id: number): void {
    const u = id >>> 0;
    if (this.boundPlanarReflectionBuf === u) this.boundPlanarReflectionBuf = 0;
    if (this.boundReflectionProbeTable === u) this.boundReflectionProbeTable = 0;
    if (this.boundLightFunctionInfo === u) this.boundLightFunctionInfo = 0;
    if (this.boundLightModifiers[3] === u) this.boundLightModifiers[3] = 0;
  }

  private createWaveDSceneAssetApi(): Pick<
    KernelAssetApi,
    | 'setSceneShadowArrays'
    | 'setSceneShadowMap'
    | 'setSceneLtcTextures'
    | 'setScenePlanarReflection'
  > {
    return {
      setSceneShadowArrays: (csm, spot, point) => this.setSceneShadowArrays(csm, spot, point),
      setSceneShadowMap: (texId) => this.setSceneShadowMap(texId),
      setSceneLtcTextures: (lambert, ggx) => this.setSceneLtcTextures(lambert, ggx),
      setScenePlanarReflection: (tex, buf) => this.setScenePlanarReflection(tex, buf),
    };
  }

  registerTrimListener(listener: () => void): () => void {
    this.trimListeners.add(listener);
    return () => {
      this.trimListeners.delete(listener);
    };
  }

  trimPoolTextures(): Result<number, KernelError> {
    if (this.disposed || this.rawPoisoned)
      return kernelErr('kernel-disposed', 'WasmWgpuRenderKernel', 'live kernel', 'disposed');
    for (const listener of this.trimListeners) {
      listener();
    }
    return this.callRaw(
      'WasmWgpuRenderKernel.trimPoolTextures',
      () => this.raw.trim_pool_textures?.() ?? 0,
    );
  }

  abortInFlightReadbacks(): void {
    if (this.disposed || this.rawPoisoned) return;
    try {
      this.raw.abort_in_flight_readbacks?.();
    } catch {
      this.detectPoisonedRaw();
    }
  }

  gpuMemoryBytes(): number | undefined {
    return this.disposed || this.rawPoisoned ? undefined : this.raw.gpu_memory_bytes();
  }

  private createOptionalMeshAssetApi(): Pick<
    KernelAssetApi,
    'setMeshExternalVertexBuffer' | 'updateMeshVertices' | 'updateMeshIndices'
  > {
    return {
      ...(typeof this.raw.set_mesh_external_vertex_buffer === 'function'
        ? {
            setMeshExternalVertexBuffer: (id: MeshId, bufferId: BufferId | undefined) =>
              wrapWasmCall(
                'WasmWgpuRenderKernel.setMeshExternalVertexBuffer',
                () => this.raw.set_mesh_external_vertex_buffer?.(id, bufferId ?? 0),
                id,
              ),
          }
        : {}),
      ...(typeof this.raw.update_mesh_vertices === 'function'
        ? {
            updateMeshVertices: (id: MeshId, vertexBytes: Uint8Array) =>
              wrapWasmCall(
                'WasmWgpuRenderKernel.updateMeshVertices',
                () => this.raw.update_mesh_vertices?.(id, vertexBytes),
                id,
              ),
          }
        : {}),
      ...(typeof this.raw.update_mesh_indices === 'function'
        ? {
            updateMeshIndices: (id: MeshId, indexBytes: Uint8Array, byteOffset = 0) =>
              wrapWasmCall(
                'WasmWgpuRenderKernel.updateMeshIndices',
                () => this.raw.update_mesh_indices?.(id, indexBytes, byteOffset),
                id,
              ),
          }
        : {}),
    };
  }

  private createSceneLightingAssetApi(): Pick<
    KernelAssetApi,
    | 'setReflectionProbes'
    | 'sceneLighting'
    | 'setForwardScreenSkylight'
    | 'setForwardScreenSkySh'
    | 'setForwardScreenPrefilter'
  > {
    const supportsExtendedLighting = this.raw.supports_extended_lighting?.() === true;
    // Bindings 20-21 (reflection probes) belong to `forward_extras` (>= 16 sampled textures),
    // not `extended_lighting` (>= 28 sampled textures & >= 7 SSBOs).
    const supportsForwardExtras =
      typeof this.raw.supports_forward_extras === 'function'
        ? this.raw.supports_forward_extras() === true
        : supportsExtendedLighting || this.raw.supports_scene_4bgl();
    const setReflectionProbesFn =
      supportsForwardExtras && typeof this.raw.set_reflection_probes === 'function'
        ? (ids: { readonly pmremArray: TextureId; readonly table: BufferId } | undefined) => {
            if (this.disposed || this.rawPoisoned) return;
            const pmrem = ids?.pmremArray ?? 0;
            const table = ids?.table ?? 0;
            if (
              pmrem === this.boundReflectionProbePmrem &&
              table === this.boundReflectionProbeTable
            ) {
              return;
            }
            this.boundReflectionProbePmrem = pmrem;
            this.boundReflectionProbeTable = table;
            this.raw.set_reflection_probes?.(pmrem, table);
          }
        : undefined;
    return {
      ...(setReflectionProbesFn !== undefined
        ? { setReflectionProbes: setReflectionProbesFn }
        : {}),
      ...(supportsExtendedLighting
        ? {
            sceneLighting: {
              setProjectionSource: (wgsl: string) => {
                this.sceneLightModulationWgsl = kernelSceneLightModulationWgsl(wgsl);
              },
              setLightModifiers: (ids: KernelSceneLightModifierIds | undefined) => {
                if (this.disposed || this.rawPoisoned) return;
                // Rebinding rebuilds the scene bind groups, so an unchanged set is skipped.
                const bound = this.boundLightModifiers;
                const next = [ids?.ies ?? 0, ids?.cookie ?? 0, ids?.sampler ?? 0, ids?.info ?? 0];
                if (next.every((id, i) => bound[i] === id)) return;
                bound.set(next);
                this.raw.set_scene_light_modifiers?.(
                  ids?.ies ?? 0,
                  ids?.cookie ?? 0,
                  ids?.sampler ?? 0,
                  ids?.info ?? 0,
                );
              },
              setLightFunctionAtlas: (
                ids: { readonly atlas: TextureId; readonly info: BufferId } | undefined,
              ) => {
                if (this.disposed || this.rawPoisoned) return;
                const atlas = ids?.atlas ?? 0;
                const info = ids?.info ?? 0;
                if (atlas === this.boundLightFunctionAtlas && info === this.boundLightFunctionInfo)
                  return;
                this.boundLightFunctionAtlas = atlas;
                this.boundLightFunctionInfo = info;
                this.raw.set_scene_light_function_atlas?.(atlas, info);
              },
              getLightModifiers: (): KernelSceneLightModifierIds | undefined => {
                const bound = this.boundLightModifiers;
                if (bound[2] === 0 || bound[3] === 0) {
                  return undefined;
                }
                return {
                  ies: bound[0] !== 0 ? (bound[0] as TextureId) : undefined,
                  cookie: bound[1] !== 0 ? (bound[1] as TextureId) : undefined,
                  sampler: bound[2] as SamplerId,
                  info: bound[3] as BufferId,
                };
              },
              getLightFunctionAtlas: ():
                | { readonly atlas: TextureId; readonly info: BufferId }
                | undefined => {
                if (this.boundLightFunctionAtlas === 0 || this.boundLightFunctionInfo === 0) {
                  return undefined;
                }
                return {
                  atlas: this.boundLightFunctionAtlas as TextureId,
                  info: this.boundLightFunctionInfo as BufferId,
                };
              },
              setCloudShadowMap: (id: TextureId | undefined) => {
                if (this.disposed || this.rawPoisoned) return;
                const map = id ?? 0;
                if (map === this.boundCloudShadow) return;
                this.boundCloudShadow = map;
                this.raw.set_scene_cloud_shadow?.(map);
              },
              ...(setReflectionProbesFn !== undefined
                ? { setReflectionProbes: setReflectionProbesFn }
                : {}),
              writeTextureLayer: (
                id: TextureId,
                mipLevel: number,
                layer: number,
                bytes: Uint8Array,
              ) =>
                this.callRaw(
                  'WasmWgpuRenderKernel.writeTextureLayer',
                  () => this.raw.write_texture_layer?.(id, mipLevel, layer, bytes),
                  id,
                ),
            },
          }
        : {}),
      ...(typeof this.raw.set_forward_screen_skylight === 'function'
        ? {
            setForwardScreenSkylight: (bytes: Uint8Array) => {
              if (!this.disposed && !this.rawPoisoned)
                this.raw.set_forward_screen_skylight?.(bytes);
            },
          }
        : {}),
      ...(typeof this.raw.set_forward_screen_sky_sh === 'function'
        ? {
            setForwardScreenSkySh: (bytes: Uint8Array) => {
              if (!this.disposed && !this.rawPoisoned) this.raw.set_forward_screen_sky_sh?.(bytes);
            },
          }
        : {}),
      ...(typeof this.raw.set_forward_screen_prefilter === 'function'
        ? {
            setForwardScreenPrefilter: (texId: TextureId | undefined) => {
              if (!this.disposed && !this.rawPoisoned)
                this.raw.set_forward_screen_prefilter?.(texId ?? 0);
            },
          }
        : {}),
    };
  }

  private createCullingAndHzbAssetApi(): Pick<
    KernelAssetApi,
    | 'sceneCulling'
    | 'uploadVisibleSurfaceData'
    | 'uploadOcclusionCullingData'
    | 'getSceneRowToObjectId'
    | 'resetVisibleSurfaceHzb'
    | 'getHzbController'
  > {
    return {
      ...(typeof this.raw.set_scene_bounds_enabled === 'function'
        ? {
            sceneCulling: {
              setBoundsEnabled: (enabled: boolean) => {
                if (!this.disposed && !this.rawPoisoned)
                  this.raw.set_scene_bounds_enabled?.(enabled);
              },
              boundsBytes: () =>
                this.disposed || this.rawPoisoned ? 0 : (this.raw.scene_bounds_bytes?.() ?? 0),
              supportsIndirectDraws: () =>
                this.disposed || this.rawPoisoned
                  ? false
                  : (this.raw.supports_occlusion_draws?.() ?? false),
              setIndirectDrawsEnabled: (enabled: boolean) => {
                if (!this.disposed && !this.rawPoisoned)
                  this.raw.set_scene_occlusion_draws_enabled?.(enabled);
              },
              indirectDrawsBytes: () =>
                this.disposed || this.rawPoisoned
                  ? 0
                  : (this.raw.scene_occlusion_draws_bytes?.() ?? 0),
            },
          }
        : {}),
      ...(typeof this.raw.upload_visible_surface_data === 'function'
        ? {
            uploadVisibleSurfaceData: (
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
            ) => {
              if (!this.disposed && !this.rawPoisoned) {
                this.raw.upload_visible_surface_data?.(
                  visibleSurfaceRows,
                  prevObjectsBytes,
                  temporalViewBytes,
                );
                if (typeof this.raw.set_visible_surface_two_phase === 'function') {
                  if (twoPhase !== undefined) {
                    this.raw.set_visible_surface_two_phase(
                      true,
                      twoPhase.width,
                      twoPhase.height,
                      twoPhase.currVp,
                      twoPhase.prevVp,
                      twoPhase.resetHzb,
                    );
                  } else {
                    const empty = new Float32Array(0);
                    this.raw.set_visible_surface_two_phase(false, 0, 0, empty, empty, false);
                  }
                }
              }
            },
          }
        : {}),
      ...(this.raw.supports_hzb_occlusion?.() === true &&
      typeof this.raw.upload_occlusion_culling_data === 'function'
        ? {
            uploadOcclusionCullingData: (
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
            ) => {
              if (this.disposed || this.rawPoisoned) return;
              if (twoPhase === undefined) {
                const empty = new Float32Array(0);
                this.raw.upload_occlusion_culling_data?.(
                  objectBoundsBytes,
                  byteLength,
                  0,
                  0,
                  empty,
                  empty,
                  false,
                  true,
                );
                return;
              }
              this.raw.upload_occlusion_culling_data?.(
                objectBoundsBytes,
                byteLength,
                twoPhase.width,
                twoPhase.height,
                twoPhase.currVp,
                twoPhase.prevVp,
                twoPhase.resetHzb,
                twoPhase.frustumCullEnabled !== false,
              );
            },
            getSceneRowToObjectId: (): ArrayLike<number> => {
              if (this.disposed || this.rawPoisoned) return [];
              const len = this.raw.scene_row_to_object_id_len?.() ?? 0;
              if (len === 0) return [];
              const ptr = this.raw.scene_row_to_object_id_ptr?.() ?? 0;
              // Copy out of WASM linear memory into an owned scratch buffer so a
              // subsequent WASM allocation (e.g. shader/buffer registration during
              // prepareFrame) that triggers memory.grow() cannot detach the view.
              if (this.sceneRowToObjectIdScratch.length < len) {
                this.sceneRowToObjectIdScratch = new Uint32Array(len);
              }
              this.sceneRowToObjectIdScratch.set(new Uint32Array(this.mem(), ptr, len));
              return this.sceneRowToObjectIdScratch.subarray(0, len);
            },
            resetVisibleSurfaceHzb: () => {
              if (!this.disposed && !this.rawPoisoned) this.raw.reset_visible_surface_hzb?.();
            },
            getHzbController: (): KernelHzbController | undefined => {
              if (this.disposed || this.rawPoisoned || this.raw.supports_hzb_occlusion?.() !== true)
                return undefined;
              this.hzbController ??= this.createHzbController();
              return this.hzbController;
            },
          }
        : {}),
    };
  }

  private createNativeAndTransferAssetApi(): Pick<
    KernelAssetApi,
    | 'nativeGpuDevice'
    | 'importGpuTexture'
    | 'unregisterBorrowedTexture'
    | 'setExternalTexture'
    | 'discardReadbackTicket'
    | 'writeTextureRegion'
    | 'readBuffer'
    | 'copyExternalImageToTexture'
    | 'uploadTextureExternalImage'
  > {
    const unregisterRaw = this.raw.unregister_borrowed_texture?.bind(this.raw);
    // A caller may release an import after the kernel is disposed; its textures are gone then.
    const unregister =
      unregisterRaw === undefined
        ? undefined
        : (id: number): void => {
            if (!this.disposed && !this.rawPoisoned) unregisterRaw(id);
          };
    return {
      ...(this.raw.native_device !== undefined &&
      this.raw.import_gpu_texture !== undefined &&
      unregister !== undefined
        ? {
            nativeGpuDevice: () =>
              this.disposed || this.rawPoisoned
                ? this.ownedDevice
                : (this.raw.native_device?.() as GPUDevice | undefined),
            importGpuTexture: (texture: GPUTexture) => {
              const id = this.nextBorrowedTextureId++ as TextureId;
              const imported = wrapWasmCall(
                'WasmWgpuRenderKernel.importGpuTexture',
                () => this.raw.import_gpu_texture?.(id, texture),
                id,
              );
              return imported.ok ? ok(id) : imported;
            },
            unregisterBorrowedTexture: (id: TextureId) => {
              this.clearBoundTextureCache(id);
              unregister(id);
            },
            ...(this.raw.set_external_texture === undefined
              ? {}
              : {
                  setExternalTexture: (
                    externalId: number,
                    external: GPUExternalTexture | undefined,
                  ) =>
                    wrapWasmCall(
                      'WasmWgpuRenderKernel.setExternalTexture',
                      () => this.raw.set_external_texture?.(externalId, external),
                      externalId,
                    ),
                }),
          }
        : {}),
      ...(typeof this.raw.discard_readback_ticket === 'function' ||
      this.raw.native_device !== undefined
        ? {
            discardReadbackTicket: (
              ticketId: number,
              options?: { readonly retireSlot?: boolean | undefined },
            ) => {
              if (this.disposed || this.rawPoisoned) return;
              if (isPooledFrameReadbackTicket(ticketId)) {
                this.frameReadbackPool.discardTicket(ticketId, options?.retireSlot === true);
                return;
              }
              if (
                ticketId >>> 0 >= 0x8000_0001 &&
                typeof this.raw.poll_read_buffer === 'function'
              ) {
                // Buffer readbacks start `GPUBuffer.mapAsync()` immediately inside `begin_read_buffer`;
                // destroying the staging buffer while `mapAsync` is pending triggers a fatal N-API
                // `AsyncRunner::Reject` crash in `dawn.node`. Retire via `poll_read_buffer` on settlement.
                this.retireReadBufferTicket(ticketId >>> 0);
                return;
              }
              this.raw.discard_readback_ticket?.(ticketId);
            },
          }
        : {}),
      ...(this.raw.native_device !== undefined
        ? {
            scheduleFrameReadBuffer: (id: BufferId, size: number): number | undefined =>
              this.disposed || this.rawPoisoned
                ? undefined
                : this.frameReadbackPool.scheduleFrameReadBuffer(id, size),
            abandonStagedFrameReadBuffer: (ticketId: number): void => {
              this.frameReadbackPool.abandonStagedTicket(ticketId);
            },
            trimIdleFrameReadbackPool: (): void => {
              this.frameReadbackPool.trimIdleSlots();
            },
            releaseFrameReadbackPool: (): void => {
              this.frameReadbackPool.releaseAll(false);
            },
            getFrameReadbackPoolStats: (): KernelFrameReadbackPoolStats =>
              this.frameReadbackPool.stats(),
            configureFrameReadbackPool: (opts: {
              readonly maxSlots?: number | undefined;
            }): void => {
              this.frameReadbackPool.configure(opts);
            },
          }
        : {}),
      ...(typeof this.raw.write_texture_region === 'function'
        ? {
            writeTextureRegion: (
              id: TextureId,
              data: ArrayBuffer | ArrayBufferView,
              layout: {
                readonly offset?: number | undefined;
                readonly bytesPerRow: number;
                readonly rowsPerImage?: number | undefined;
              },
              origin: { readonly x: number; readonly y: number; readonly z: number },
              size: {
                readonly width: number;
                readonly height: number;
                readonly depthOrArrayLayers: number;
              },
            ) => {
              const bytes =
                data instanceof Uint8Array
                  ? data
                  : ArrayBuffer.isView(data)
                    ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                    : new Uint8Array(data);
              return wrapWasmCall(
                'WasmWgpuRenderKernel.writeTextureRegion',
                () =>
                  this.raw.write_texture_region?.(
                    id,
                    bytes,
                    layout.offset ?? 0,
                    layout.bytesPerRow,
                    layout.rowsPerImage ?? null,
                    origin.x,
                    origin.y,
                    origin.z,
                    size.width,
                    size.height,
                    size.depthOrArrayLayers,
                  ),
                id,
              );
            },
          }
        : {}),
      ...(typeof this.raw.begin_read_buffer === 'function' &&
      typeof this.raw.poll_read_buffer === 'function'
        ? {
            beginReadBuffer: (id: BufferId, size: number): number | undefined => {
              if (this.disposed) return undefined;
              this.drainStaleReadBufferTickets();
              const ticketRes = wrapWasmCall(
                'WasmWgpuRenderKernel.beginReadBuffer',
                () => this.raw.begin_read_buffer?.(id, size),
                id,
              );
              return ticketRes.ok ? ticketRes.value : undefined;
            },
            pollReadBuffer: (ticketId: number): Uint8Array | undefined => {
              if (this.disposed) return undefined;
              if (isPooledFrameReadbackTicket(ticketId)) {
                return this.frameReadbackPool.pollReadBuffer(ticketId);
              }
              const polled = wrapWasmCall(
                'WasmWgpuRenderKernel.pollReadBuffer',
                () => this.raw.poll_read_buffer?.(ticketId),
                ticketId,
              );
              return polled.ok ? polled.value : undefined;
            },
            readBuffer: async (id: BufferId, size: number): Promise<Uint8Array | undefined> => {
              if (this.disposed) return undefined;
              const owner = 'WasmWgpuRenderKernel.readBuffer';
              const ticketRes = wrapWasmCall(
                owner,
                () => this.raw.begin_read_buffer?.(id, size),
                id,
              );
              if (!ticketRes.ok || ticketRes.value === undefined) return undefined;
              const ticketId = ticketRes.value;
              const deadline = performance.now() + READBACK_MAP_TIMEOUT_MS;
              for (;;) {
                if (this.disposed) return undefined;
                const polled = wrapWasmCall(
                  owner,
                  () => this.raw.poll_read_buffer?.(ticketId),
                  ticketId,
                );
                if (!polled.ok) return undefined;
                if (polled.value !== undefined) return polled.value;
                if (performance.now() > deadline) {
                  this.retireReadBufferTicket(ticketId);
                  return undefined;
                }
                await new Promise<void>((resolve) => setTimeout(resolve, 0));
              }
            },
          }
        : {}),
      ...(this.raw.copy_external_image_to_texture !== undefined
        ? {
            copyExternalImageToTexture: (
              id: TextureId,
              source: KernelExternalImageSource,
              width: number,
              height: number,
              options?: {
                readonly flipY?: boolean | undefined;
                readonly premultipliedAlpha?: boolean | undefined;
              },
            ) =>
              wrapWasmCall(
                'WasmWgpuRenderKernel.copyExternalImageToTexture',
                () =>
                  this.raw.copy_external_image_to_texture?.(
                    id,
                    source,
                    width,
                    height,
                    options?.flipY ?? false,
                    options?.premultipliedAlpha ?? false,
                  ),
                id,
              ),
            uploadTextureExternalImage: (
              id: TextureId,
              source: unknown,
              options: {
                readonly width: number;
                readonly height: number;
                readonly flipY?: boolean | undefined;
                readonly premultipliedAlpha?: boolean | undefined;
              },
            ) =>
              wrapWasmCall(
                'WasmWgpuRenderKernel.uploadTextureExternalImage',
                () =>
                  this.raw.copy_external_image_to_texture?.(
                    id,
                    source,
                    options.width,
                    options.height,
                    options.flipY ?? false,
                    options.premultipliedAlpha ?? false,
                  ),
                id,
              ),
          }
        : {}),
    };
  }

  private createAssetApi(): KernelAssetApi {
    return {
      supportsSplitVertexStreams: typeof this.raw.set_mesh_vertex_streams === 'function',
      ...(typeof this.raw.prewarm_surface_pipelines === 'function'
        ? {
            prewarmSurfacePipeline: (meshId: MeshId, materialId: MaterialId, queue: number) => {
              if (!this.disposed && !this.rawPoisoned)
                this.pendingSurfacePipelines.push(meshId, materialId, queue);
            },
          }
        : {}),
      createMesh: (desc: KernelMeshDesc, vertexBytes: Uint8Array, indexBytes?: Uint8Array) => {
        if (this.disposed)
          return kernelErr('kernel-disposed', 'WasmWgpuRenderKernel', 'live kernel', 'disposed');
        const idRes = wrapWasmCall('WasmWgpuRenderKernel.createMesh', () =>
          this.raw.create_mesh(
            desc.vertexLayoutId,
            vertexBytes,
            indexBytes ?? null,
            desc.indexCount,
            desc.vertexCount,
            desc.isUint32Index === true,
            desc.topology ?? 0,
            desc.label ?? null,
          ),
        );
        if (!idRes.ok) return idRes;
        if (
          desc.submeshes !== undefined &&
          desc.submeshes.length > 0 &&
          typeof this.raw.set_mesh_submeshes === 'function'
        ) {
          const packed = new Uint32Array(desc.submeshes.length * 5);
          for (let i = 0; i < desc.submeshes.length; i++) {
            const s = desc.submeshes[i];
            if (s === undefined) continue;
            packed[i * 5] = (s.firstIndex ?? 0) >>> 0;
            packed[i * 5 + 1] = (s.indexCount ?? 0) >>> 0;
            packed[i * 5 + 2] = (s.baseVertex ?? 0) | 0;
            packed[i * 5 + 3] = (s.firstVertex ?? 0) >>> 0;
            packed[i * 5 + 4] = (s.vertexCount ?? 0) >>> 0;
          }
          this.raw.set_mesh_submeshes(idRes.value, packed);
        }
        if (
          desc.vertexStreams !== undefined &&
          desc.vertexStreams.length > 0 &&
          typeof this.raw.set_mesh_vertex_streams === 'function'
        ) {
          const vsRes = wrapWasmCall(
            'WasmWgpuRenderKernel.setMeshVertexStreams',
            () =>
              this.raw.set_mesh_vertex_streams?.(idRes.value, JSON.stringify(desc.vertexStreams)),
            idRes.value,
          );
          if (!vsRes.ok) return vsRes;
        }
        return ok(idRes.value as MeshId);
      },
      ...this.createOptionalMeshAssetApi(),
      destroyMesh: (id: MeshId) =>
        wrapWasmCall('WasmWgpuRenderKernel.destroyMesh', () => this.raw.destroy_mesh(id), id),
      createTexture: (desc: KernelTextureDesc, initialBytes?: Uint8Array) => {
        if (desc.format === TEXTURE_FORMAT_R64_UINT) {
          return kernelErr(
            'kernel-capability-unsupported',
            'WasmWgpuRenderKernel.createTexture',
            'atomic r64uint storage',
            'native devices only',
          );
        }
        const idRes = wrapWasmCall('WasmWgpuRenderKernel.createTexture', () =>
          this.raw.create_texture(
            desc.width,
            desc.height,
            desc.format,
            desc.usage ?? 0,
            initialBytes ?? null,
            desc.mipLevelCount ?? 1,
            desc.arrayLayerCount ?? 1,
            desc.sampleCount ?? 1,
            desc.label ?? null,
            desc.dimension ?? null,
          ),
        );
        if (!idRes.ok) return idRes;
        return ok(idRes.value as TextureId);
      },
      destroyTexture: (id: TextureId) => {
        this.clearBoundTextureCache(id);
        return wrapWasmCall(
          'WasmWgpuRenderKernel.destroyTexture',
          () => this.raw.destroy_texture(id),
          id,
        );
      },
      createDynamicTexture: (desc: DynamicTextureDesc) => {
        const idRes = wrapWasmCall('WasmWgpuRenderKernel.createDynamicTexture', () =>
          this.raw.create_dynamic_texture(desc.width, desc.height, desc.format),
        );
        if (!idRes.ok) return idRes;
        return ok(idRes.value as DynamicTextureId);
      },
      uploadDynamicTexture: (
        id: DynamicTextureId,
        revision: number,
        width: number,
        height: number,
        source: DynamicTextureUploadSource,
      ) => {
        if (!isByteDynamicSource(source)) {
          return kernelErr(
            'kernel-capability-unsupported',
            'WasmWgpuRenderKernel.uploadDynamicTexture',
            'byte-backed DynamicTextureUploadSource',
            'canvas/image sources are not directly uploadable inside render-wasm',
            id,
          );
        }
        return wrapWasmCall(
          'WasmWgpuRenderKernel.uploadDynamicTexture',
          () => this.raw.upload_dynamic_texture(id, revision, width, height, source),
          id,
        );
      },
      destroyDynamicTexture: (id: DynamicTextureId) => {
        this.clearBoundTextureCache(id);
        return wrapWasmCall(
          'WasmWgpuRenderKernel.destroyDynamicTexture',
          () => this.raw.destroy_dynamic_texture(id),
          id,
        );
      },
      createBuffer: (desc: KernelBufferDesc, initialBytes?: Uint8Array) => {
        const idRes = wrapWasmCall('WasmWgpuRenderKernel.createBuffer', () =>
          this.raw.create_buffer(desc.size, desc.usage, initialBytes ?? null, desc.label ?? null),
        );
        if (!idRes.ok) return idRes;
        return ok(idRes.value as BufferId);
      },
      writeBuffer: (id: BufferId, offset: number, bytes: Uint8Array) =>
        wrapWasmCall(
          'WasmWgpuRenderKernel.writeBuffer',
          () => this.raw.write_buffer(id, offset, bytes),
          id,
        ),
      destroyBuffer: (id: BufferId) => {
        this.clearBoundBufferCache(id);
        return wrapWasmCall(
          'WasmWgpuRenderKernel.destroyBuffer',
          () => this.raw.destroy_buffer(id),
          id,
        );
      },
      createSampler: (desc: KernelSamplerDesc) => {
        const idRes = wrapWasmCall('WasmWgpuRenderKernel.createSampler', () =>
          this.raw.create_sampler(
            1,
            desc.addressModeU ?? null,
            desc.addressModeV ?? null,
            desc.addressModeW ?? null,
            desc.magFilter ?? null,
            desc.minFilter ?? null,
            desc.mipmapFilter ?? null,
            desc.compare ?? null,
            desc.label ?? null,
            desc.maxAnisotropy ?? null,
          ),
        );
        if (!idRes.ok) return idRes;
        return ok(idRes.value as SamplerId);
      },
      destroySampler: (id: SamplerId) => {
        if (this.boundLightModifiers[2] === id >>> 0) this.boundLightModifiers[2] = 0;
        return wrapWasmCall(
          'WasmWgpuRenderKernel.destroySampler',
          () => this.raw.destroy_sampler(id),
          id,
        );
      },
      registerShaderProgram: (source: KernelShaderProgramDesc) => {
        if (
          source.bindGroupLayouts?.some((group) =>
            group.some((entry) => entry.storageTexture?.access === 'atomic'),
          )
        ) {
          return kernelErr(
            'kernel-capability-unsupported',
            'WasmWgpuRenderKernel.registerShaderProgram',
            'atomic r64uint storage',
            'native devices only',
          );
        }
        const modulation = this.sceneLightModulationWgsl;
        const desc =
          modulation === undefined
            ? source
            : {
                ...source,
                code: source.code.replace(KERNEL_LIGHT_FUNCTION_FALLBACK_WGSL, () => modulation),
              };
        const vblJson = desc.vertexBufferLayouts ? JSON.stringify(desc.vertexBufferLayouts) : null;
        const cfJson = desc.colorFormats ? JSON.stringify(desc.colorFormats) : null;
        const extraJson = shaderProgramExtraJson(desc);
        const idRes = wrapWasmCall('WasmWgpuRenderKernel.registerShaderProgram', () =>
          this.raw.register_shader_program(
            desc.code,
            desc.vertexEntryPoint ?? null,
            desc.fragmentEntryPoint ?? null,
            desc.computeEntryPoint ?? null,
            desc.layoutFamilyId,
            vblJson,
            cfJson,
            desc.depthFormat ?? null,
            desc.sampleCount ?? 1,
            desc.blendMode ?? null,
            desc.primitiveTopology ?? null,
            desc.label ?? null,
            extraJson,
          ),
        );
        if (!idRes.ok) return idRes;
        return ok(idRes.value as ShaderProgramId);
      },
      destroyShaderProgram: (id: ShaderProgramId) =>
        wrapWasmCall(
          'WasmWgpuRenderKernel.destroyShaderProgram',
          () => this.raw.destroy_shader_program(id),
          id,
        ),
      createMaterial: (desc: KernelMaterialDesc, initialParamBytes: Uint8Array) => {
        const idRes = wrapWasmCall('WasmWgpuRenderKernel.createMaterial', () =>
          this.raw.create_material(
            JSON.stringify({ ...desc, queue: desc.queue ?? 1000 }),
            initialParamBytes,
          ),
        );
        if (!idRes.ok) return idRes;
        return ok(idRes.value as MaterialId);
      },
      ...(typeof this.raw.update_material_params === 'function'
        ? {
            updateMaterialParams: (id: MaterialId, paramBytes: Uint8Array) =>
              wrapWasmCall(
                'WasmWgpuRenderKernel.updateMaterialParams',
                () => this.raw.update_material_params?.(id, paramBytes),
                id,
              ),
          }
        : {}),
      destroyMaterial: (id: MaterialId) =>
        wrapWasmCall(
          'WasmWgpuRenderKernel.destroyMaterial',
          () => this.raw.destroy_material(id),
          id,
        ),
      ...(typeof this.raw.set_skin_joints === 'function'
        ? {
            setSkinJoints: (slotOffset: number, jointMatrices: Float32Array) =>
              this.callRaw('WasmWgpuRenderKernel.setSkinJoints', () =>
                this.raw.set_skin_joints?.(slotOffset, jointMatrices),
              ),
          }
        : {}),
      ...this.createSceneLightingAssetApi(),
      ...this.createWaveDSceneAssetApi(),
      ...this.createCullingAndHzbAssetApi(),
      ...this.createNativeAndTransferAssetApi(),
    };
  }

  private createHzbController(): KernelHzbController {
    return {
      getPrevHzbInfo: (): KernelHzbInfo | undefined => {
        if (this.disposed) return undefined;
        const info = this.raw.hzb_prev_info?.();
        if (info === undefined || info.length < 3) return undefined;
        return {
          width: info[0] as number,
          height: info[1] as number,
          mipCount: info[2] as number,
        };
      },
      getPyramidMemoryBytes: (): number => {
        if (this.disposed) return 0;
        return this.raw.hzb_pyramid_memory_bytes?.() ?? 0;
      },
      isHistoryValid: (): boolean => {
        if (this.disposed) return false;
        return this.raw.hzb_is_history_valid?.() === true;
      },
      readCullCounters: async (): Promise<HzbCullCounters | undefined> => {
        if (this.disposed || typeof this.raw.begin_hzb_read_cull_counters !== 'function') {
          return undefined;
        }
        const owner = 'WasmWgpuRenderKernel.hzb.readCullCounters';
        const ticketRes = wrapWasmCall(owner, () => this.raw.begin_hzb_read_cull_counters?.());
        if (!ticketRes.ok || ticketRes.value === undefined) return undefined;
        const ticketId = ticketRes.value;
        const deadline = performance.now() + READBACK_MAP_TIMEOUT_MS;
        for (;;) {
          if (this.disposed) return undefined;
          const polled = wrapWasmCall(owner, () => this.raw.poll_read_buffer?.(ticketId), ticketId);
          if (!polled.ok) return undefined;
          const bytes = polled.value;
          if (bytes !== undefined) {
            if (bytes.byteLength < 16) return undefined;
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            return {
              earlyVisible: view.getUint32(0, true),
              earlyCulled: view.getUint32(4, true),
              lateDisoccluded: view.getUint32(8, true),
              lateOccluded: view.getUint32(12, true),
            };
          }
          if (performance.now() > deadline) {
            this.raw.discard_readback_ticket?.(ticketId);
            return undefined;
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      },
      readPrevHzbMip: async (mipLevel: number): Promise<HzbMipReadback | undefined> => {
        if (this.disposed || typeof this.raw.begin_hzb_read_prev_mip !== 'function') {
          return undefined;
        }
        const owner = 'WasmWgpuRenderKernel.hzb.readPrevHzbMip';
        const ticketRes = wrapWasmCall(
          owner,
          () => this.raw.begin_hzb_read_prev_mip?.(mipLevel >>> 0),
          mipLevel,
        );
        if (!ticketRes.ok || ticketRes.value === undefined) return undefined;
        const ticketId = ticketRes.value;
        const deadline = performance.now() + READBACK_MAP_TIMEOUT_MS;
        for (;;) {
          if (this.disposed) return undefined;
          const polled = wrapWasmCall(
            owner,
            () => this.raw.poll_readback_ticket(ticketId),
            ticketId,
          );
          if (!polled.ok) return undefined;
          const res = polled.value;
          if (res !== undefined) {
            const px = res.pixels;
            const data =
              (px.byteOffset & 3) === 0
                ? new Float32Array(px.buffer, px.byteOffset, px.byteLength >>> 2)
                : new Float32Array(px.slice().buffer);
            return {
              mipLevel,
              width: res.width,
              height: res.height,
              data,
            };
          }
          if (performance.now() > deadline) {
            this.raw.discard_readback_ticket?.(ticketId);
            return undefined;
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      },
    };
  }

  commitSceneDelta(writer: SceneDeltaWriter): Result<number, KernelError> {
    if (this.disposed || this.rawPoisoned)
      return kernelErr('kernel-disposed', 'WasmWgpuRenderKernel', 'live kernel', 'disposed');
    const slice = writer.finish();
    if (slice.buffer !== this.mem()) {
      const ptr = this.raw.ensure_delta_buffer(slice.byteLength);
      new Uint8Array(this.mem(), ptr, slice.byteLength).set(slice);
    }
    const res = this.callRaw('WasmWgpuRenderKernel.commitSceneDelta', () =>
      this.raw.commit_scene_delta_len(slice.byteLength),
    );
    if (!res.ok) return res;
    this.lastRevision = res.value;
    return res;
  }

  beginFrame(
    frameId: number,
    surfaceWidth: number,
    surfaceHeight: number,
  ): Result<FrameRecorder, KernelError> {
    if (this.disposed || this.rawPoisoned) {
      return kernelErr('kernel-disposed', 'WasmWgpuRenderKernel', 'live kernel', 'disposed');
    }
    if (this.surfaceLost?.() === true) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'WasmWgpuRenderKernel.beginFrame',
        'a live WebGL2 context',
        'the WebGL context was lost; recover the renderer',
      );
    }
    const canvas = this.surfaceCanvas;
    if (
      canvas !== undefined &&
      (canvas.width !== this.surfaceWidth || canvas.height !== this.surfaceHeight)
    ) {
      const resized = this.callRaw('WasmWgpuRenderKernel.beginFrame', () =>
        this.raw.resize_surface?.(canvas.width, canvas.height),
      );
      if (!resized.ok) return resized;
      this.surfaceWidth = canvas.width;
      this.surfaceHeight = canvas.height;
    }
    const begun = this.beginWasmFrame(
      'WasmWgpuRenderKernel',
      'WasmWgpuRenderKernel.beginFrame',
      frameId,
      surfaceWidth,
      surfaceHeight,
    );
    if (!begun.ok) this.detectPoisonedRaw();
    return begun;
  }

  cull(params: KernelCullParams): Result<KernelCullSummary, KernelError> {
    if (this.disposed || this.rawPoisoned) {
      return kernelErr('kernel-disposed', 'WasmWgpuRenderKernel.cull', 'live kernel', 'disposed');
    }
    const res = this.cullWasm(params, 'WasmWgpuRenderKernel.cull', this.lightsOut);
    if (!res.ok) this.detectPoisonedRaw();
    return res;
  }

  private notifyAfterFrameSubmit(): void {
    if (this.frameBatchDepth > 0) this.frameBatchSubmitted = true;
    else if (this.observerFrameDepth > 0) this.observerFrameSubmitted = true;
    else this.frameSubmitted?.();
    if (this.deviceErrorListeners.size > 0) {
      const deviceError = this.raw.take_device_error?.();
      if (deviceError !== undefined)
        for (const listener of this.deviceErrorListeners) listener(deviceError);
    }
  }

  submitFrame(recorder: FrameRecorder): Result<FrameSubmitReceipt, KernelError> {
    if (this.activeFrameId === undefined) {
      return kernelErr(
        'kernel-command-stream-malformed',
        'WasmWgpuRenderKernel.submitFrame',
        'active frame',
        'call beginFrame first',
      );
    }
    const frameId = this.activeFrameId;
    this.activeFrameId = undefined;
    if (this.disposed || this.rawPoisoned) {
      this.pendingSurfacePipelines.length = 0;
      this.frameReadbackPool.onFrameSubmitFailed();
      return kernelErr(
        'kernel-disposed',
        'WasmWgpuRenderKernel.submitFrame',
        'live kernel',
        'disposed',
      );
    }

    this.frameReadbackPool.recordStagedCopies(recorder);
    const slice = recorder.commandSlice;
    if (slice.buffer !== this.mem()) {
      const ptr = this.raw.ensure_cmd_buffer(slice.length);
      new Uint32Array(this.mem(), ptr, slice.length).set(slice);
    }

    const fault = this.submitFault?.();
    if (fault !== undefined) {
      this.pendingSurfacePipelines.length = 0;
      this.frameReadbackPool.onFrameSubmitFailed();
      this.raw.abandon_frame?.();
      return kernelErr(
        'kernel-backend-runtime-error',
        'WasmWgpuRenderKernel',
        fault.code ?? 'submit-fault',
        fault.hint ?? fault.code ?? 'the submit was rejected by an injected fault',
      );
    }
    if (this.passTimingCapacity > 0) {
      const staleTicket = this.raw.take_pass_timing_ticket?.() ?? 0;
      if (staleTicket !== 0) this.retireTimingTicket(staleTicket);
      this.drainStaleTimingTickets();
    }
    this.drainStaleReadBufferTickets();
    const submitRes = this.callRaw('WasmWgpuRenderKernel.submitFrame', () => {
      // A host target hands out its current texture per frame; a resize replaces it.
      if (this.hostSurfaceTexture !== undefined)
        this.raw.set_host_surface_texture?.(this.hostSurfaceTexture() ?? null);
      const executed = this.raw.submit_frame_words(slice.length, recorder.uniformDataSlice);
      if (this.pendingSurfacePipelines.length > 0) {
        const bindings = Uint32Array.from(this.pendingSurfacePipelines);
        this.pendingSurfacePipelines.length = 0;
        this.raw.prewarm_surface_pipelines?.(bindings);
      }
      return executed;
    });
    if (!submitRes.ok) {
      this.pendingSurfacePipelines.length = 0;
      this.frameReadbackPool.onFrameSubmitFailed();
      return submitRes;
    }
    this.frameReadbackPool.onFrameSubmitted(this.frameBatchDepth > 0);
    this.notifyAfterFrameSubmit();

    const rPtr = this.raw.receipt_ptr();
    const r = new Uint32Array(this.mem(), rPtr, 10);
    const bPtr = this.raw.submitted_bitmap_ptr();
    const bLen = this.raw.submitted_bitmap_len();
    const physLen = this.raw.resolved_cmds_len();
    const resolvedPhysicalCommands =
      physLen > 0
        ? new Uint32Array(new Uint32Array(this.mem(), this.raw.resolved_cmds_ptr(), physLen))
        : new Uint32Array(0);
    const submittedSceneDrawCount = this.raw.submitted_scene_draw_count?.();
    const submittedTriangleCount = this.raw.submitted_triangle_count?.();

    return ok({
      frameId,
      sceneRevision: this.lastRevision,
      status: (r[4] as number) > 0 ? 'pending-pipelines' : 'ready',
      submittedPassCount: r[0] as number,
      mergedPassCount: r[1] as number,
      submittedDrawCount: r[2] as number,
      submittedSceneDrawCount,
      submittedTriangleCount,
      submittedIndirectCount: r[3] as number,
      pendingPipelineCount: r[4] as number,
      firstMissingObjectId: r[5] as number as RenderObjectId | 0,
      firstMissingSubmesh: r[6] as number,
      poolTextureCount: r[7] as number,
      poolAllocations: r[8] as number,
      poolReuses: r[9] as number,
      resolvedPhysicalCommands,
      submittedBitmap: new Uint32Array(new Uint32Array(this.mem(), bPtr, bLen)),
    });
  }

  /**
   * Times every executed pass with GPU timestamps from the next frame on. Returns false when
   * the device has no timestamp queries.
   */
  setPassLabels(labels: readonly string[]): void {
    if (this.disposed || this.rawPoisoned) return;
    this.raw.set_pass_labels?.([...labels]);
  }

  enablePassTiming(maxPassesPerFrame: number, maxFramesInFlight: number): boolean {
    if (this.disposed || this.rawPoisoned) return false;
    if (this.raw.enable_pass_timing?.(maxPassesPerFrame, maxFramesInFlight) !== true) return false;
    this.passTimingCapacity = maxPassesPerFrame;
    return true;
  }

  /** Limits of the device this kernel owns, keyed by their WebGPU names. */
  deviceLimits(): Readonly<Record<string, number>> | undefined {
    if (this.disposed || this.rawPoisoned) return undefined;
    const values = this.raw.device_limits?.();
    if (values === undefined) return undefined;
    const limits: Record<string, number> = {};
    for (let i = 0; i < KERNEL_DEVICE_LIMIT_NAMES.length; i++) {
      const name = KERNEL_DEVICE_LIMIT_NAMES[i];
      const value = values[i];
      if (name !== undefined && value !== undefined) limits[name] = value;
    }
    return limits;
  }

  /** Nanoseconds per timestamp tick, or undefined when the device cannot time passes. */
  timestampPeriodNanoseconds(): number | undefined {
    if (this.disposed || this.rawPoisoned) return undefined;
    return this.raw.timestamp_period_ns?.() ?? undefined;
  }

  /** The pass timings of the frame submitted last; undefined when that frame was not timed. */
  takeFrameTiming(): KernelFrameTimingHandle | undefined {
    if (this.disposed || this.rawPoisoned) return undefined;
    const ticket = this.raw.take_pass_timing_ticket?.() ?? 0;
    if (ticket === 0) return undefined;
    const owner = 'WasmWgpuRenderKernel.frameTiming';
    let settled = false;
    return {
      resolve: async () => {
        const period = this.timestampPeriodNanoseconds() ?? 1;
        const deadline = performance.now() + READBACK_MAP_TIMEOUT_MS;
        for (;;) {
          if (this.disposed || settled) {
            return kernelErr('kernel-disposed', owner, 'a live timing ticket', 'released');
          }
          const polled = wrapWasmCall(owner, () => this.raw.poll_pass_timing?.(ticket), ticket);
          if (!polled.ok) {
            settled = true;
            return polled;
          }
          const words = polled.value;
          if (words !== undefined) {
            settled = true;
            const passes: KernelPassTimingSample[] = [];
            for (let at = 1; at + 3 < words.length; at += 4) {
              const beginningTick = words[at + 2] ?? 0n;
              const endTick = words[at + 3] ?? 0n;
              const invertedTicks = endTick < beginningTick;
              passes.push({
                labelId: Number(words[at] ?? 0n),
                passKind: words[at + 1] === 1n ? 'compute' : 'raster',
                executionIndex: passes.length,
                beginningTick,
                endTick,
                durationNanoseconds: invertedTicks ? 0 : Number(endTick - beginningTick) * period,
                equalTicks: endTick === beginningTick,
                invertedTicks,
              });
            }
            return ok({
              timestampPeriodNanoseconds: period,
              passCapacity: this.passTimingCapacity,
              droppedPassCount: Number(words[0] ?? 0n),
              passes,
            });
          }
          if (performance.now() > deadline) {
            settled = true;
            this.raw.release_pass_timing?.(ticket);
            return kernelErr(
              'kernel-backend-runtime-error',
              owner,
              'the timing map to complete',
              `ticket ${ticket} was still mapping after ${READBACK_MAP_TIMEOUT_MS} ms`,
            );
          }
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      },
      release: () => {
        if (settled || this.disposed || this.rawPoisoned) return;
        settled = true;
        this.retireTimingTicket(ticket);
      },
    };
  }

  private drainStaleTimingTickets(): void {
    if (this.disposed || this.rawPoisoned || this.staleTimingTickets.length === 0) return;
    let write = 0;
    for (let i = 0; i < this.staleTimingTickets.length; i++) {
      const ticket = this.staleTimingTickets[i];
      if (ticket === undefined || ticket === 0) continue;
      try {
        const polled = this.raw.poll_pass_timing?.(ticket);
        if (polled === undefined) {
          this.staleTimingTickets[write++] = ticket;
        }
      } catch {
        // Ticket already freed or invalid; drop it.
      }
    }
    this.staleTimingTickets.length = write;
  }

  private retireTimingTicket(ticket: number): void {
    if (ticket === 0 || this.disposed || this.rawPoisoned) return;
    try {
      const polled = this.raw.poll_pass_timing?.(ticket);
      if (polled === undefined) {
        this.staleTimingTickets.push(ticket);
      }
    } catch {
      // Ticket already freed or invalid.
    }
  }

  private drainStaleReadBufferTickets(): void {
    if (this.disposed || this.rawPoisoned || this.staleReadBufferTickets.length === 0) return;
    let write = 0;
    for (let i = 0; i < this.staleReadBufferTickets.length; i++) {
      const ticket = this.staleReadBufferTickets[i];
      if (ticket === undefined || ticket === 0) continue;
      try {
        const polled = this.raw.poll_read_buffer?.(ticket);
        if (polled === undefined) {
          this.staleReadBufferTickets[write++] = ticket;
        }
      } catch {
        // Ticket already freed or invalid; drop it.
      }
    }
    this.staleReadBufferTickets.length = write;
    if (write > 0) {
      this.scheduleStaleReadBufferDrain();
    }
  }

  private scheduleStaleReadBufferDrain(): void {
    if (this.staleReadBufferDrainPending || this.disposed || this.rawPoisoned) return;
    this.staleReadBufferDrainPending = true;
    const runDrain = () => {
      this.staleReadBufferDrainPending = false;
      this.drainStaleReadBufferTickets();
    };
    const device = this.raw.native_device?.() as GPUDevice | undefined;
    if (device?.queue !== undefined && typeof device.queue.onSubmittedWorkDone === 'function') {
      void device.queue.onSubmittedWorkDone().then(runDrain, runDrain);
      return;
    }
    setTimeout(runDrain, 0);
  }

  private retireReadBufferTicket(ticket: number): void {
    const norm = ticket >>> 0;
    if (norm === 0 || this.disposed || this.rawPoisoned) return;
    this.drainStaleReadBufferTickets();
    try {
      const polled = this.raw.poll_read_buffer?.(norm);
      if (polled === undefined) {
        this.staleReadBufferTickets.push(norm);
        this.scheduleStaleReadBufferDrain();
      }
    } catch {
      // Ticket already freed or invalid.
    }
  }

  /**
   * Resolves when the device has finished everything submitted before this call. It also
   * resolves when the kernel is disposed or its device is lost, since nothing more completes.
   */
  onSubmittedWorkDone(): Promise<void> {
    if (this.workDoneClosed || this.disposed || this.rawPoisoned) return Promise.resolve();
    if (this.workDoneQueue === undefined) {
      const device = this.raw.native_device?.() as GPUDevice | undefined;
      const q = device?.queue;
      this.workDoneQueue = typeof q?.onSubmittedWorkDone === 'function' ? q : null;
    }
    const queue = this.workDoneQueue;
    const primaryDone = new Promise<void>((resolve) => {
      if (queue === null) {
        this.workDoneWaiters.push({ fence: this.raw.begin_submitted_work_done(), resolve });
        if (this.workDonePoll === undefined) this.workDoneEmptyPolls = 0;
        this.scheduleWorkDonePoll();
        return;
      }
      // Web wgpu implements its serial with this same queue promise. Register once and
      // settle in the notification task, even when a later frame is still in flight.
      const completion = queue.onSubmittedWorkDone();
      const waiter: WorkDoneWaiter = { fence: 'pending', resolve };
      this.workDoneWaiters.push(waiter);
      const wake = () => {
        waiter.fence = 'done';
        if (this.workDoneWaiters[0] === waiter) this.settleWorkDoneWaiters();
      };
      void completion.then(wake, wake);
    });
    const twinPaced = this.captureTwin?.paceSubmittedWork();
    if (twinPaced === undefined) return primaryDone;
    return Promise.all([primaryDone, twinPaced]).then(() => {});
  }

  /** Resolves every waiter the device has finished; returns how many still wait. */
  private settleWorkDoneWaiters(): number {
    if (this.workDoneClosed || this.disposed || this.rawPoisoned) return 0;
    this.drainStaleTimingTickets();
    this.drainStaleReadBufferTickets();
    const completed = this.workDoneQueue === null ? this.raw.completed_work_serial() : 0;
    let settled = 0;
    for (const waiter of this.workDoneWaiters) {
      if (typeof waiter.fence === 'number' ? waiter.fence > completed : waiter.fence === 'pending')
        break;
      waiter.resolve();
      settled += 1;
    }
    if (settled > 0) {
      this.workDoneWaiters.splice(0, settled);
      this.workDoneEmptyPolls = 0;
    }
    return this.workDoneWaiters.length;
  }

  /**
   * One adaptive-backoff timer serves every waiter of a device that completes work only when polled
   * (such as WebGL2 fence syncs), coalescing empty busy-queue polls while staying prompt when idle.
   */
  private scheduleWorkDonePoll(): void {
    if (this.workDonePoll !== undefined) return;
    const delayMs = this.workDoneEmptyPolls === 0 ? 1 : this.workDoneEmptyPolls === 1 ? 4 : 8;
    this.workDonePoll = setTimeout(() => {
      this.workDonePoll = undefined;
      if (this.workDoneClosed || this.disposed || this.rawPoisoned) return;
      this.workDoneEmptyPolls += 1;
      if (this.settleWorkDoneWaiters() > 0) {
        this.scheduleWorkDonePoll();
      }
    }, delayMs);
  }

  private releaseWorkDoneWaiters(): void {
    this.workDoneClosed = true;
    this.workDoneQueue = undefined;
    if (this.workDonePoll !== undefined) {
      clearTimeout(this.workDonePoll);
      this.workDonePoll = undefined;
    }
    this.workDoneEmptyPolls = 0;
    this.captureTwin?.releaseWaiters();
    for (const waiter of this.workDoneWaiters.splice(0)) waiter.resolve();
  }

  async readbackTicket(
    ticketId: number,
  ): Promise<Result<import('./contract.js').KernelReadbackResult, KernelError>> {
    if (this.disposed || this.rawPoisoned)
      return kernelErr('kernel-disposed', 'WasmWgpuRenderKernel', 'live kernel', 'disposed');
    const owner = 'WasmWgpuRenderKernel.readbackTicket';
    const begun = this.callRaw(owner, () => this.raw.begin_readback_ticket(ticketId), ticketId);
    if (!begun.ok) return begun;
    // WebGL2 completes the map on the first poll; browser WebGPU completes it between tasks.
    const deadline = performance.now() + READBACK_MAP_TIMEOUT_MS;
    for (;;) {
      if (this.disposed || this.rawPoisoned)
        return kernelErr('kernel-disposed', owner, 'live kernel', 'disposed');
      const polled = this.callRaw(owner, () => this.raw.poll_readback_ticket(ticketId), ticketId);
      if (!polled.ok) return polled;
      if (polled.value !== undefined) return ok(polled.value);
      if (performance.now() > deadline) {
        return kernelErr(
          'kernel-backend-runtime-error',
          owner,
          'the readback map to complete',
          `ticket ${ticketId} was still mapping after ${READBACK_MAP_TIMEOUT_MS} ms`,
        );
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  beginObserverFrame(): void {
    this.observerFrameDepth += 1;
  }

  endObserverFrame(): void {
    this.observerFrameDepth = Math.max(0, this.observerFrameDepth - 1);
    if (this.observerFrameDepth > 0 || !this.observerFrameSubmitted) return;
    this.observerFrameSubmitted = false;
    if (this.frameBatchDepth > 0) this.frameBatchSubmitted = true;
    else this.frameSubmitted?.();
  }

  beginFrameBatch(): void {
    this.frameBatchDepth += 1;
    if (!this.disposed && !this.rawPoisoned) {
      this.raw.begin_frame_batch?.();
    }
  }

  endFrameBatch(): Result<void, KernelError> {
    if (!this.disposed && !this.rawPoisoned) {
      const endRes = this.callRaw('WasmWgpuRenderKernel.endFrameBatch', () => {
        this.raw.end_frame_batch?.();
      });
      if (!endRes.ok) {
        this.frameReadbackPool.onBatchAborted();
        this.frameBatchDepth = 0;
        this.frameBatchSubmitted = false;
        return endRes;
      }
    }
    const nextDepth = Math.max(0, this.frameBatchDepth - 1);
    this.closeFrameBatch(nextDepth);
    if (nextDepth === 0) {
      this.frameReadbackPool.onBatchFlushed();
    }
    return ok(undefined);
  }

  abortFrameBatch(): void {
    this.frameReadbackPool.onBatchAborted();
    if (!this.disposed && !this.rawPoisoned) {
      try {
        this.raw.abort_frame_batch?.();
      } catch {
        // Ignore abort cleanup errors on poisoned/disposed kernels.
      }
    }
    this.frameBatchDepth = 0;
    this.frameBatchSubmitted = false;
  }

  /** Reports one submitted frame for the views a finished batch already sent to the device. */
  private closeFrameBatch(depth: number): void {
    this.frameBatchDepth = depth;
    if (depth > 0 || !this.frameBatchSubmitted) return;
    this.frameBatchSubmitted = false;
    this.frameSubmitted?.();
  }

  dispose(): void {
    if (this.disposed) return;
    this.frameReadbackPool.releaseAll(true);
    this.drainStaleReadBufferTickets();
    this.disposed = true;
    this.sceneRowToObjectIdScratch = new Uint32Array(0);
    this.staleTimingTickets.length = 0;
    this.staleReadBufferTickets.length = 0;
    this.pendingSurfacePipelines.length = 0;
    this.releaseSurfaceListeners?.();
    this.releaseOwnedDevice?.();
    this.releaseWorkDoneWaiters();
    this.blitzPainter?.free();
    this.blitzPainter = undefined;
    const raw = this.poisonedRaw ?? this.raw;
    this.poisonedRaw = undefined;
    this.raw = DISPOSED_KERNEL;
    const ownedDevice = this.ownedDevice;
    this.ownedDevice = undefined;
    try {
      raw.free();
    } catch {
      // A synchronous JS exception unwinding through a wasm-bindgen `&mut self` frame leaves the
      // Rust WasmRefCell borrowed; `free()` already unregistered the finalizer before throwing,
      // so destroy the owned GPUDevice directly from JS.
      ownedDevice?.destroy();
    }
  }
}
