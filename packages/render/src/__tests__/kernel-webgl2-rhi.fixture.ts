import {
  type BindingSetId,
  type BufferId,
  gpuTextureFormatToCode,
  type KernelBindGroupLayoutEntry,
  type KernelColorAttachmentDesc,
  type KernelColorTargetDesc,
  type KernelTextureViewSubresource,
  type SamplerId,
  type ShaderProgramId,
  type TextureId,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';
import {
  type BindGroup,
  type BindGroupDescriptor,
  type BindGroupEntry,
  type BindGroupLayout,
  type BindGroupLayoutDescriptor,
  type Buffer,
  type BufferDescriptor,
  type CommandBuffer,
  type CommandEncoderDescriptor,
  type PipelineLayout,
  type PipelineLayoutDescriptor,
  type RenderPassDescriptor,
  type RenderPipeline,
  type RenderPipelineDescriptor,
  type Result,
  type RhiAdapter,
  type RhiCaps,
  type RhiCommandEncoder,
  type RhiDevice,
  RhiError,
  type RhiRenderPassEncoder,
  type Sampler,
  type SamplerDescriptor,
  type ShaderModule,
  type Texture,
  type TextureDescriptor,
  type TextureView,
  type TextureViewDescriptor,
} from '@forgeax/engine-rhi';
import { err, ok, type TextureAsset } from '@forgeax/engine-types';
import { ensureReady as ensureWgpuWasmReady } from '@forgeax/engine-wgpu-wasm';

const GPU_BUF_MAP_READ = 0x0001;

const FORMAT_BPP: Readonly<Record<string, number>> = {
  r8unorm: 1,
  rg8unorm: 2,
  r16float: 2,
  rg16float: 4,
  r32float: 4,
  r32uint: 4,
  rg32float: 8,
  rg32uint: 8,
  rgba8unorm: 4,
  'rgba8unorm-srgb': 4,
  bgra8unorm: 4,
  'bgra8unorm-srgb': 4,
  rgb10a2unorm: 4,
  rg11b10ufloat: 4,
  rgba16float: 8,
  rgba32float: 16,
  rgba32uint: 16,
};

interface KernelTexHandle {
  readonly kind: 'texture';
  readonly id: TextureId;
  readonly width: number;
  readonly height: number;
  readonly mipLevelCount: number;
  readonly arrayLayerCount: number;
  readonly format: GPUTextureFormat;
  readonly bpp: number;
}

interface KernelTexViewHandle {
  readonly kind: 'textureView';
  readonly tex: KernelTexHandle;
  readonly desc: TextureViewDescriptor;
}

interface PendingReadbackCopy {
  readonly ticketId: number;
  readonly promise: Promise<
    Result<
      { readonly width: number; readonly height: number; readonly pixels: Uint8Array },
      unknown
    >
  >;
  readonly dstOffset: number;
  readonly bytesPerRow: number;
  readonly copyWidth: number;
  readonly copyHeight: number;
  readonly bpp: number;
}

interface KernelBufHandle {
  readonly kind: 'buffer';
  readonly id: BufferId | 0;
  readonly size: number;
  readonly mapRead: boolean;
  readonly readbackBytes?: Uint8Array;
  readonly pendingCopies?: PendingReadbackCopy[];
}

interface KernelSamplerHandle {
  readonly kind: 'sampler';
  readonly id: SamplerId;
}

interface KernelShaderModuleHandle {
  readonly kind: 'shaderModule';
  readonly code: string;
  readonly label?: string;
}

interface KernelBglHandle {
  readonly kind: 'bgl';
  readonly entries: readonly KernelBindGroupLayoutEntry[];
}

interface KernelPipelineLayoutHandle {
  readonly kind: 'pipelineLayout';
  readonly bindGroupLayouts: readonly (readonly KernelBindGroupLayoutEntry[])[];
}

interface KernelRenderPipelineHandle {
  readonly kind: 'renderPipeline';
  readonly shaderId: ShaderProgramId;
}

interface KernelBindGroupHandle {
  readonly kind: 'bindGroup';
  readonly entries: readonly BindGroupEntry[];
}

type RecordedPassOp =
  | { readonly kind: 'pipeline'; readonly shaderId: ShaderProgramId }
  | { readonly kind: 'bindGroup'; readonly slot: number; readonly group: KernelBindGroupHandle }
  | {
      readonly kind: 'vb';
      readonly slot: number;
      readonly bufferId: BufferId;
      readonly offset: number;
    }
  | {
      readonly kind: 'draw';
      readonly vertexCount: number;
      readonly instanceCount: number;
      readonly firstVertex: number;
      readonly firstInstance: number;
    };

type RecordedCommand =
  | {
      readonly kind: 'renderPass';
      readonly colorAttachments: readonly KernelColorAttachmentDesc[];
      readonly ops: readonly RecordedPassOp[];
    }
  | {
      readonly kind: 'copyTexToBuf';
      readonly tex: KernelTexHandle;
      readonly mipLevel: number;
      readonly layer: number;
      readonly dstBuf: KernelBufHandle;
      readonly dstOffset: number;
      readonly bytesPerRow: number;
      readonly copyWidth: number;
      readonly copyHeight: number;
    };

interface KernelCommandBufferHandle {
  readonly kind: 'commandBuffer';
  readonly commands: readonly RecordedCommand[];
}

interface DeviceState {
  readonly kernel: WasmWgpuRenderKernel;
  readonly canvas: HTMLCanvasElement;
  readonly ownedCanvas: boolean;
  readonly textures: Set<TextureId>;
  readonly buffers: Set<BufferId>;
  readonly samplers: Set<SamplerId>;
  readonly shaders: Set<ShaderProgramId>;
  disposed: boolean;
}

const deviceStates = new WeakMap<object, DeviceState>();

function rhiErr(operation: string, cause: unknown): RhiError {
  const detail = cause instanceof Error ? cause.message : String(cause);
  return new RhiError('rhi-device-error', operation, 'valid WebGL2 kernel operation', detail);
}

function normalizeExtent3D(size: unknown): {
  width: number;
  height: number;
  depthOrArrayLayers: number;
} {
  if (Array.isArray(size)) {
    return {
      width: Number(size[0] ?? 1),
      height: Number(size[1] ?? 1),
      depthOrArrayLayers: Number(size[2] ?? 1),
    };
  }
  const s = size as { width?: number; height?: number; depthOrArrayLayers?: number };
  return {
    width: s.width ?? 1,
    height: s.height ?? 1,
    depthOrArrayLayers: s.depthOrArrayLayers ?? 1,
  };
}

function normalizeOrigin3D(origin: unknown): { x: number; y: number; z: number } {
  if (origin === undefined || origin === null) return { x: 0, y: 0, z: 0 };
  if (Array.isArray(origin)) {
    return { x: Number(origin[0] ?? 0), y: Number(origin[1] ?? 0), z: Number(origin[2] ?? 0) };
  }
  const o = origin as { x?: number; y?: number; z?: number };
  return { x: o.x ?? 0, y: o.y ?? 0, z: o.z ?? 0 };
}

function normalizeClearColor(clearValue: unknown): readonly [number, number, number, number] {
  if (Array.isArray(clearValue)) {
    return [
      Number(clearValue[0] ?? 0),
      Number(clearValue[1] ?? 0),
      Number(clearValue[2] ?? 0),
      Number(clearValue[3] ?? 0),
    ];
  }
  if (clearValue !== undefined && clearValue !== null && typeof clearValue === 'object') {
    const c = clearValue as { r?: number; g?: number; b?: number; a?: number };
    return [c.r ?? 0, c.g ?? 0, c.b ?? 0, c.a ?? 0];
  }
  return [0, 0, 0, 0];
}

function toUint8Array(data: ArrayBuffer | ArrayBufferView): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(data);
}

function detectWebGl2CompressionFeatures(canvas: HTMLCanvasElement): Set<string> {
  const features = new Set<string>();
  const gl = canvas.getContext('webgl2');
  if (!gl) return features;
  // Match wgpu-hal GLES feature detection for compressed texture families.
  if (
    gl.getExtension('WEBGL_compressed_texture_s3tc') &&
    gl.getExtension('WEBGL_compressed_texture_s3tc_srgb') &&
    gl.getExtension('EXT_texture_compression_rgtc') &&
    gl.getExtension('EXT_texture_compression_bptc')
  ) {
    features.add('texture-compression-bc');
  }
  if (gl.getExtension('WEBGL_compressed_texture_etc')) {
    features.add('texture-compression-etc2');
  }
  if (gl.getExtension('WEBGL_compressed_texture_astc')) {
    features.add('texture-compression-astc');
  }
  return features;
}

type KernelFrameRecorder = Extract<
  ReturnType<WasmWgpuRenderKernel['beginFrame']>,
  { readonly ok: true }
>['value'];

function parseSubresourceDimension(
  dim: TextureViewDescriptor['dimension'],
): KernelTextureViewSubresource['dimension'] | undefined {
  if (dim === '2d-array' || dim === 'cube' || dim === 'cube-array' || dim === '2d') {
    return dim;
  }
  return undefined;
}

function parseSubresourceAspect(
  aspect: TextureViewDescriptor['aspect'],
): KernelTextureViewSubresource['aspect'] | undefined {
  if (aspect === 'depth-only' || aspect === 'stencil-only' || aspect === 'all') {
    return aspect;
  }
  return undefined;
}

function hasExplicitSubresource(
  d: TextureViewDescriptor,
  dimension: KernelTextureViewSubresource['dimension'] | undefined,
  aspect: KernelTextureViewSubresource['aspect'] | undefined,
): boolean {
  if (dimension === '2d-array' || dimension === 'cube' || dimension === 'cube-array') return true;
  if ((d.baseMipLevel ?? 0) > 0 || d.mipLevelCount !== undefined) return true;
  if ((d.baseArrayLayer ?? 0) > 0) return true;
  return aspect !== undefined && aspect !== 'all';
}

function toSubresource(view: KernelTexViewHandle): KernelTextureViewSubresource | undefined {
  const d = view.desc;
  const dimension = parseSubresourceDimension(d.dimension);
  const aspect = parseSubresourceAspect(d.aspect);
  if (!hasExplicitSubresource(d, dimension, aspect)) return undefined;
  return {
    ...(d.baseMipLevel !== undefined ? { baseMipLevel: d.baseMipLevel } : {}),
    ...(d.mipLevelCount !== undefined ? { mipLevelCount: d.mipLevelCount } : {}),
    ...(d.baseArrayLayer !== undefined ? { baseArrayLayer: d.baseArrayLayer } : {}),
    ...(dimension !== undefined ? { dimension } : {}),
    ...(aspect !== undefined ? { aspect } : {}),
  };
}

function resolveRequestedWebGl2Features(
  available: ReadonlySet<string>,
  requiredFeatures: Iterable<string> | undefined,
): Result<Set<string>, RhiError> {
  if (requiredFeatures === undefined) return ok(new Set(available));
  const requested = new Set<string>();
  for (const f of requiredFeatures) {
    if (!available.has(f)) {
      return err(
        new RhiError(
          'rhi-device-error',
          'requestDevice',
          `supported feature ${f}`,
          `WebGL2 adapter does not advertise ${f}`,
        ),
      );
    }
    requested.add(f);
  }
  return ok(requested);
}

const DEFAULT_WEBGL2_LIMITS = {
  maxTextureDimension1D: 4096,
  maxTextureDimension2D: 4096,
  maxTextureDimension3D: 256,
  maxTextureArrayLayers: 256,
  maxBindGroups: 4,
  maxBindingsPerBindGroup: 640,
  maxDynamicUniformBuffersPerPipelineLayout: 8,
  maxDynamicStorageBuffersPerPipelineLayout: 0,
  maxSampledTexturesPerShaderStage: 16,
  maxSamplersPerShaderStage: 16,
  maxStorageBuffersPerShaderStage: 0,
  maxStorageTexturesPerShaderStage: 0,
  maxUniformBuffersPerShaderStage: 12,
  maxUniformBufferBindingSize: 16384,
  maxStorageBufferBindingSize: 0,
  minUniformBufferOffsetAlignment: 256,
  minStorageBufferOffsetAlignment: 256,
  maxVertexBuffers: 8,
  maxBufferSize: 268435456,
  maxVertexAttributes: 16,
  maxVertexBufferArrayStride: 2048,
  maxInterStageShaderVariables: 15,
  maxColorAttachments: 4,
  maxColorAttachmentBytesPerSample: 32,
  maxComputeWorkgroupStorageSize: 0,
  maxComputeInvocationsPerWorkgroup: 0,
  maxComputeWorkgroupSizeX: 0,
  maxComputeWorkgroupSizeY: 0,
  maxComputeWorkgroupSizeZ: 0,
  maxComputeWorkgroupsPerDimension: 0,
} as const;

function buildWebGl2Limits(rawLimits: Partial<Record<string, number>> | undefined) {
  return {
    ...DEFAULT_WEBGL2_LIMITS,
    ...(rawLimits ?? {}),
    maxComputeWorkgroupStorageSize: 0,
    maxComputeInvocationsPerWorkgroup: 0,
    maxComputeWorkgroupSizeX: 0,
    maxComputeWorkgroupSizeY: 0,
    maxComputeWorkgroupSizeZ: 0,
    maxComputeWorkgroupsPerDimension: 0,
  };
}

function encodeKernelBindGroup(
  rec: KernelFrameRecorder,
  entries: readonly BindGroupEntry[],
): BindingSetId {
  const builder = rec.beginBindingSet();
  for (const entry of entries) {
    const resource = entry.resource as
      | { kind: 'textureView'; value: TextureView }
      | { kind: 'sampler'; value: Sampler }
      | { kind: 'buffer'; value: { buffer: Buffer; offset?: number; size?: number } };
    if (resource.kind === 'textureView') {
      const view = resource.value as unknown as KernelTexViewHandle;
      const sub = toSubresource(view);
      if (sub !== undefined) {
        builder.bindTextureView(entry.binding, view.tex.id, sub);
      } else {
        builder.bindTexture(entry.binding, view.tex.id);
      }
    } else if (resource.kind === 'sampler') {
      const sampler = resource.value as unknown as KernelSamplerHandle;
      builder.bindSampler(entry.binding, sampler.id);
    } else if (resource.kind === 'buffer') {
      const buf = resource.value.buffer as unknown as KernelBufHandle;
      builder.bindBuffer(entry.binding, buf.id as BufferId, resource.value.offset ?? 0);
    }
  }
  return builder.finish();
}

function collectFrameBindGroups(
  rec: KernelFrameRecorder,
  allCommands: readonly RecordedCommand[],
): Map<KernelBindGroupHandle, BindingSetId> {
  const bgIds = new Map<KernelBindGroupHandle, BindingSetId>();
  for (const cmd of allCommands) {
    if (cmd.kind !== 'renderPass') continue;
    for (const op of cmd.ops) {
      if (op.kind !== 'bindGroup' || op.group.entries.length === 0 || bgIds.has(op.group)) continue;
      bgIds.set(op.group, encodeKernelBindGroup(rec, op.group.entries));
    }
  }
  return bgIds;
}

function encodeRenderPassOps(
  rec: KernelFrameRecorder,
  ops: readonly RecordedPassOp[],
  bgIds: ReadonlyMap<KernelBindGroupHandle, BindingSetId>,
): void {
  for (const op of ops) {
    if (op.kind === 'pipeline') {
      rec.setShaderPipeline(op.shaderId);
    } else if (op.kind === 'bindGroup') {
      const setId = bgIds.get(op.group);
      if (setId !== undefined) rec.rhiSetBindGroup(op.slot, setId);
    } else if (op.kind === 'vb') {
      rec.rhiSetVertexBuffer(op.slot, op.bufferId, op.offset);
    } else if (op.kind === 'draw') {
      rec.rhiDraw(op.vertexCount, op.instanceCount, op.firstVertex, op.firstInstance);
    }
  }
}

export async function ensureReady(): Promise<void> {
  await ensureWgpuWasmReady();
}

export async function createShaderModule(
  _device: RhiDevice,
  descriptor: { readonly code: string; readonly label?: string },
): Promise<Result<ShaderModule, RhiError>> {
  return ok({
    kind: 'shaderModule',
    code: descriptor.code,
    ...(descriptor.label !== undefined ? { label: descriptor.label } : {}),
  } as unknown as ShaderModule);
}

export function createShaderModuleImmediate(
  _device: RhiDevice,
  descriptor: { readonly code: string; readonly label?: string },
): Result<ShaderModule, RhiError> {
  return ok({
    kind: 'shaderModule',
    code: descriptor.code,
    ...(descriptor.label !== undefined ? { label: descriptor.label } : {}),
  } as unknown as ShaderModule);
}

/** Uploads a packed multi-mip TextureAsset (including block-compressed families) directly via the kernel. */
export function uploadPackedKernelTexture(device: RhiDevice, asset: TextureAsset): Texture {
  const state = deviceStates.get(device as unknown as object);
  if (!state) throw new Error('Device is not backed by a WasmWgpuRenderKernel');
  const mipLevelCount = asset.mips.kind === 'packed' ? asset.mips.levelCount : 1;
  const width = asset.shape.extent.width;
  const height = asset.shape.extent.height;
  const id = state.kernel.assets
    .createTexture(
      {
        width,
        height,
        format: gpuTextureFormatToCode(asset.format as GPUTextureFormat),
        mipLevelCount,
        arrayLayerCount: 1,
        usage: 0x04 | 0x02,
      },
      asset.data instanceof Uint8Array
        ? asset.data
        : new Uint8Array(asset.data.buffer, asset.data.byteOffset, asset.data.byteLength),
    )
    .unwrap();
  state.textures.add(id);
  return {
    kind: 'texture',
    id,
    width,
    height,
    mipLevelCount,
    arrayLayerCount: 1,
    format: asset.format as GPUTextureFormat,
    bpp: FORMAT_BPP[asset.format] ?? 4,
  } as unknown as Texture;
}

export function disposeDevice(device: RhiDevice): void {
  const state = deviceStates.get(device as unknown as object);
  if (!state || state.disposed) return;
  state.disposed = true;
  for (const id of state.shaders) state.kernel.assets.destroyShaderProgram(id);
  for (const id of state.textures) state.kernel.assets.destroyTexture(id);
  for (const id of state.buffers) state.kernel.assets.destroyBuffer(id);
  for (const id of state.samplers) state.kernel.assets.destroySampler(id);
  state.shaders.clear();
  state.textures.clear();
  state.buffers.clear();
  state.samplers.clear();
  state.kernel.dispose();
  if (state.ownedCanvas) {
    state.canvas.getContext('webgl2')?.getExtension('WEBGL_lose_context')?.loseContext();
    state.canvas.remove();
  }
}

export async function requestAdapter(
  _options?: unknown,
  providedCanvas?: HTMLCanvasElement,
): Promise<Result<RhiAdapter, RhiError>> {
  const mod = (await ensureWgpuWasmReady()) as unknown as WasmWgpuKernelModule;
  const probeCanvas = providedCanvas ?? document.createElement('canvas');
  const features = detectWebGl2CompressionFeatures(probeCanvas);

  const adapter: RhiAdapter = {
    features: features as unknown as ReadonlySet<string>,
    async requestDevice(descriptor?: { readonly requiredFeatures?: Iterable<string> }) {
      const requestedRes = resolveRequestedWebGl2Features(features, descriptor?.requiredFeatures);
      if (!requestedRes.ok) return requestedRes;
      const requested = requestedRes.value;

      const ownedCanvas = providedCanvas === undefined;
      const canvas = providedCanvas ?? document.createElement('canvas');
      if (ownedCanvas) {
        canvas.width = canvas.height = 8;
        document.body.append(canvas);
      }
      const kernel = await WasmWgpuRenderKernel.createForCanvas(mod, canvas, 'webgl2');
      const state: DeviceState = {
        kernel,
        canvas,
        ownedCanvas,
        textures: new Set(),
        buffers: new Set(),
        samplers: new Set(),
        shaders: new Set(),
        disposed: false,
      };
      const limits = buildWebGl2Limits(
        kernel.deviceLimits() as Partial<Record<string, number>> | undefined,
      );
      const caps: RhiCaps = {
        backendKind: 'wgpu-webgl2',
        compute: false,
        storageBuffer: false,
        storageTexture: false,
        indirectDraw: false,
        timestampQuery: false,
        float32Filterable: false,
        rgba16floatRenderable: kernel.supportsHdrColorTargets(),
        depth32floatStencil8: kernel.supportsDepth32FloatStencil8(),
        rg11b10ufloatRenderable: kernel.supportsRg11b10ufloatRenderable(),
      } as unknown as RhiCaps;

      let nextFrameId = 1;
      let nextTicketId = 1;

      const device = {
        caps,
        limits,
        features: requested,
        createTexture(desc: TextureDescriptor): Result<Texture, RhiError> {
          const ext = normalizeExtent3D(desc.size);
          const mipLevelCount = desc.mipLevelCount ?? 1;
          const arrayLayerCount = ext.depthOrArrayLayers;
          const format = desc.format as GPUTextureFormat;
          const res = kernel.assets.createTexture({
            width: ext.width,
            height: ext.height,
            format: gpuTextureFormatToCode(format),
            mipLevelCount,
            arrayLayerCount,
            sampleCount: (desc.sampleCount ?? 1) as 1 | 4,
            usage: desc.usage,
            ...(desc.label !== undefined ? { label: desc.label } : {}),
          });
          if (!res.ok) return err(rhiErr('createTexture', res.error));
          state.textures.add(res.value);
          const handle: KernelTexHandle = {
            kind: 'texture',
            id: res.value,
            width: ext.width,
            height: ext.height,
            mipLevelCount,
            arrayLayerCount,
            format,
            bpp: FORMAT_BPP[format] ?? 4,
          };
          return ok(handle as unknown as Texture);
        },
        destroyTexture(tex: Texture): Result<void, RhiError> {
          const h = tex as unknown as KernelTexHandle;
          if (!state.textures.has(h.id)) return ok(undefined);
          state.textures.delete(h.id);
          const res = kernel.assets.destroyTexture(h.id);
          return res.ok ? ok(undefined) : err(rhiErr('destroyTexture', res.error));
        },
        createTextureView(
          tex: Texture,
          desc: TextureViewDescriptor = {},
        ): Result<TextureView, RhiError> {
          const h = tex as unknown as KernelTexHandle;
          const view: KernelTexViewHandle = { kind: 'textureView', tex: h, desc };
          return ok(view as unknown as TextureView);
        },
        createBuffer(desc: BufferDescriptor): Result<Buffer, RhiError> {
          const mapRead = (desc.usage & GPU_BUF_MAP_READ) !== 0;
          if (mapRead) {
            const readbackBytes = new Uint8Array(desc.size);
            const pendingCopies: PendingReadbackCopy[] = [];
            const handle: KernelBufHandle & {
              mapAsync(
                mode: number,
              ): Promise<
                Result<{ getMappedRange(): Result<ArrayBuffer, RhiError>; unmap(): void }, RhiError>
              >;
            } = {
              kind: 'buffer',
              id: 0,
              size: desc.size,
              mapRead: true,
              readbackBytes,
              pendingCopies,
              async mapAsync(_mode: number) {
                const copies = pendingCopies.splice(0, pendingCopies.length);
                for (const copy of copies) {
                  const res = await copy.promise;
                  if (!res.ok) return err(rhiErr('buffer.mapAsync', res.error));
                  const { pixels } = res.value;
                  const tightRow = copy.copyWidth * copy.bpp;
                  for (let y = 0; y < copy.copyHeight; y += 1) {
                    const srcStart = y * tightRow;
                    const dstStart = copy.dstOffset + y * copy.bytesPerRow;
                    readbackBytes.set(pixels.subarray(srcStart, srcStart + tightRow), dstStart);
                  }
                }
                return ok({
                  getMappedRange() {
                    return ok(readbackBytes.buffer);
                  },
                  unmap() {},
                });
              },
            };
            return ok(handle as unknown as Buffer);
          }
          const res = kernel.assets.createBuffer({
            size: Math.max(4, desc.size),
            usage: desc.usage,
            ...(desc.label !== undefined ? { label: desc.label } : {}),
          });
          if (!res.ok) return err(rhiErr('createBuffer', res.error));
          state.buffers.add(res.value);
          const handle: KernelBufHandle = {
            kind: 'buffer',
            id: res.value,
            size: desc.size,
            mapRead: false,
          };
          return ok(handle as unknown as Buffer);
        },
        destroyBuffer(buf: Buffer): Result<void, RhiError> {
          const h = buf as unknown as KernelBufHandle;
          if (h.mapRead || h.id === 0 || !state.buffers.has(h.id)) return ok(undefined);
          state.buffers.delete(h.id);
          const res = kernel.assets.destroyBuffer(h.id);
          return res.ok ? ok(undefined) : err(rhiErr('destroyBuffer', res.error));
        },
        createSampler(desc: SamplerDescriptor = {}): Result<Sampler, RhiError> {
          const res = kernel.assets.createSampler({
            ...(desc.minFilter !== undefined ? { minFilter: desc.minFilter } : {}),
            ...(desc.magFilter !== undefined ? { magFilter: desc.magFilter } : {}),
            ...(desc.mipmapFilter !== undefined ? { mipmapFilter: desc.mipmapFilter } : {}),
            ...(desc.addressModeU !== undefined ? { addressModeU: desc.addressModeU } : {}),
            ...(desc.addressModeV !== undefined ? { addressModeV: desc.addressModeV } : {}),
            ...(desc.addressModeW !== undefined ? { addressModeW: desc.addressModeW } : {}),
            ...(desc.compare !== undefined ? { compare: desc.compare } : {}),
            ...(desc.maxAnisotropy !== undefined ? { maxAnisotropy: desc.maxAnisotropy } : {}),
            ...(desc.label !== undefined ? { label: desc.label } : {}),
          });
          if (!res.ok) return err(rhiErr('createSampler', res.error));
          state.samplers.add(res.value);
          const handle: KernelSamplerHandle = { kind: 'sampler', id: res.value };
          return ok(handle as unknown as Sampler);
        },
        createBindGroupLayout(desc: BindGroupLayoutDescriptor): Result<BindGroupLayout, RhiError> {
          const entries: KernelBindGroupLayoutEntry[] = Array.from(desc.entries, (e) => ({
            binding: e.binding,
            visibility: e.visibility,
            ...(e.buffer !== undefined ? { buffer: e.buffer } : {}),
            ...(e.sampler !== undefined ? { sampler: e.sampler } : {}),
            ...(e.texture !== undefined ? { texture: e.texture } : {}),
            ...(e.storageTexture !== undefined ? { storageTexture: e.storageTexture } : {}),
          }));
          const handle: KernelBglHandle = { kind: 'bgl', entries };
          return ok(handle as unknown as BindGroupLayout);
        },
        createPipelineLayout(desc: PipelineLayoutDescriptor): Result<PipelineLayout, RhiError> {
          const layouts = Array.from(
            desc.bindGroupLayouts,
            (l) => (l as unknown as KernelBglHandle).entries,
          );
          const handle: KernelPipelineLayoutHandle = {
            kind: 'pipelineLayout',
            bindGroupLayouts: layouts,
          };
          return ok(handle as unknown as PipelineLayout);
        },
        createBindGroup(desc: BindGroupDescriptor): Result<BindGroup, RhiError> {
          const handle: KernelBindGroupHandle = {
            kind: 'bindGroup',
            entries: Array.from(desc.entries),
          };
          return ok(handle as unknown as BindGroup);
        },
        createRenderPipeline(desc: RenderPipelineDescriptor): Result<RenderPipeline, RhiError> {
          const layout = desc.layout as unknown as KernelPipelineLayoutHandle;
          const vsMod = desc.vertex.module as unknown as KernelShaderModuleHandle;
          const fsMod = desc.fragment?.module as unknown as KernelShaderModuleHandle | undefined;
          const code = vsMod.code;
          if (fsMod !== undefined && fsMod.code !== code) {
            return err(
              rhiErr(
                'createRenderPipeline',
                'distinct vertex and fragment shader modules are not supported in single-module kernel registration',
              ),
            );
          }
          const colorTargets: KernelColorTargetDesc[] = Array.from(
            desc.fragment?.targets ?? [],
            (t) => {
              const target = t as {
                format: GPUTextureFormat;
                blend?: GPUBlendState;
                writeMask?: number;
              };
              return {
                format: target.format,
                ...(target.blend !== undefined ? { blendState: target.blend } : {}),
                ...(target.writeMask !== undefined ? { writeMask: target.writeMask } : {}),
              };
            },
          );
          const colorFormats = colorTargets.map((t) => t.format);
          const vertexBufferLayouts = (desc.vertex.buffers ?? []).filter(
            (b): b is GPUVertexBufferLayout => b !== null && b !== undefined,
          );
          const res = kernel.assets.registerShaderProgram({
            code,
            vertexEntryPoint: desc.vertex.entryPoint ?? 'vs_main',
            ...(desc.fragment !== undefined
              ? { fragmentEntryPoint: desc.fragment.entryPoint ?? 'fs_main' }
              : {}),
            layoutFamilyId: 0,
            bindGroupLayouts: layout.bindGroupLayouts,
            ...(vertexBufferLayouts.length > 0 ? { vertexBufferLayouts } : {}),
            colorFormats,
            colorTargets,
            ...(desc.primitive?.topology !== undefined
              ? { primitiveTopology: desc.primitive.topology }
              : {}),
            ...(desc.primitive?.cullMode !== undefined
              ? { cullMode: desc.primitive.cullMode }
              : {}),
            ...(desc.primitive?.frontFace !== undefined
              ? { frontFace: desc.primitive.frontFace }
              : {}),
            ...(desc.label !== undefined ? { label: desc.label } : {}),
          });
          if (!res.ok) return err(rhiErr('createRenderPipeline', res.error));
          state.shaders.add(res.value);
          const handle: KernelRenderPipelineHandle = {
            kind: 'renderPipeline',
            shaderId: res.value,
          };
          return ok(handle as unknown as RenderPipeline);
        },
        createCommandEncoder(
          _desc?: CommandEncoderDescriptor,
        ): Result<RhiCommandEncoder, RhiError> {
          const commands: RecordedCommand[] = [];
          const encoder = {
            beginRenderPass(desc: RenderPassDescriptor): RhiRenderPassEncoder {
              const colorAttachments: KernelColorAttachmentDesc[] = Array.from(
                desc.colorAttachments,
                (att) => {
                  const a = att as {
                    view: TextureView;
                    loadOp: 'clear' | 'load';
                    storeOp: 'store' | 'discard';
                    clearValue?: unknown;
                  };
                  const v = a.view as unknown as KernelTexViewHandle;
                  return {
                    texture: v.tex.id,
                    mipLevel: v.desc.baseMipLevel ?? 0,
                    arrayLayer: v.desc.baseArrayLayer ?? 0,
                    loadOp: a.loadOp,
                    storeOp: a.storeOp,
                    clearColor: normalizeClearColor(a.clearValue),
                  };
                },
              );
              const ops: RecordedPassOp[] = [];
              const pass = {
                setPipeline(pipeline: RenderPipeline) {
                  const p = pipeline as unknown as KernelRenderPipelineHandle;
                  ops.push({ kind: 'pipeline', shaderId: p.shaderId });
                },
                setBindGroup(slot: number, group: BindGroup) {
                  const g = group as unknown as KernelBindGroupHandle;
                  ops.push({ kind: 'bindGroup', slot, group: g });
                },
                setVertexBuffer(slot: number, buffer: Buffer, offset = 0, _size?: number) {
                  const b = buffer as unknown as KernelBufHandle;
                  ops.push({ kind: 'vb', slot, bufferId: b.id as BufferId, offset });
                },
                draw(vertexCount: number, instanceCount = 1, firstVertex = 0, firstInstance = 0) {
                  ops.push({
                    kind: 'draw',
                    vertexCount,
                    instanceCount,
                    firstVertex,
                    firstInstance,
                  });
                },
                end() {
                  commands.push({ kind: 'renderPass', colorAttachments, ops });
                },
              };
              return pass as unknown as RhiRenderPassEncoder;
            },
            copyTextureToBuffer(
              source: { texture: Texture; mipLevel?: number; origin?: unknown },
              destination: {
                buffer: Buffer;
                offset?: number;
                bytesPerRow?: number;
                rowsPerImage?: number;
              },
              copySize: unknown,
            ) {
              const tex = source.texture as unknown as KernelTexHandle;
              const dstBuf = destination.buffer as unknown as KernelBufHandle;
              const origin = normalizeOrigin3D(source.origin);
              const ext = normalizeExtent3D(copySize);
              const mip = source.mipLevel ?? 0;
              commands.push({
                kind: 'copyTexToBuf',
                tex,
                mipLevel: mip,
                layer: origin.z,
                dstBuf,
                dstOffset: destination.offset ?? 0,
                bytesPerRow: destination.bytesPerRow ?? ext.width * tex.bpp,
                copyWidth: ext.width,
                copyHeight: ext.height,
              });
            },
            finish(): Result<CommandBuffer, RhiError> {
              const handle: KernelCommandBufferHandle = { kind: 'commandBuffer', commands };
              return ok(handle as unknown as CommandBuffer);
            },
          };
          return ok(encoder as unknown as RhiCommandEncoder);
        },
        queue: {
          writeBuffer(
            buffer: Buffer,
            offset: number,
            data: ArrayBuffer | ArrayBufferView,
          ): Result<void, RhiError> {
            const b = buffer as unknown as KernelBufHandle;
            if (b.id === 0) return ok(undefined);
            const res = kernel.assets.writeBuffer(b.id, offset, toUint8Array(data));
            return res.ok ? ok(undefined) : err(rhiErr('queue.writeBuffer', res.error));
          },
          writeTexture(
            destination: { texture: Texture; mipLevel?: number; origin?: unknown },
            data: ArrayBuffer | ArrayBufferView,
            dataLayout: { offset?: number; bytesPerRow?: number; rowsPerImage?: number },
            size: unknown,
          ): Result<void, RhiError> {
            const tex = destination.texture as unknown as KernelTexHandle;
            const origin = normalizeOrigin3D(destination.origin);
            const ext = normalizeExtent3D(size);
            const bytes = toUint8Array(data);
            const mipLevel = destination.mipLevel ?? 0;
            const bytesPerRow = dataLayout.bytesPerRow ?? ext.width * tex.bpp;
            if (mipLevel === 0 && kernel.assets.writeTextureRegion !== undefined) {
              const res = kernel.assets.writeTextureRegion(
                tex.id,
                bytes,
                {
                  offset: dataLayout.offset ?? 0,
                  bytesPerRow,
                  ...(dataLayout.rowsPerImage !== undefined
                    ? { rowsPerImage: dataLayout.rowsPerImage }
                    : {}),
                },
                origin,
                ext,
              );
              return res.ok ? ok(undefined) : err(rhiErr('queue.writeTexture', res.error));
            }
            if (kernel.assets.sceneLighting !== undefined) {
              const res = kernel.assets.sceneLighting.writeTextureLayer(
                tex.id,
                mipLevel,
                origin.z,
                bytes,
              );
              return res.ok ? ok(undefined) : err(rhiErr('queue.writeTexture', res.error));
            }
            return err(
              rhiErr(
                'queue.writeTexture',
                `unsupported mipLevel ${mipLevel} writeTexture on WebGL2 kernel`,
              ),
            );
          },
          submit(commandBuffers: readonly CommandBuffer[]): Result<void, RhiError> {
            const allCommands: RecordedCommand[] = [];
            for (const cb of commandBuffers) {
              allCommands.push(...(cb as unknown as KernelCommandBufferHandle).commands);
            }
            if (allCommands.length === 0) return ok(undefined);
            const recRes = kernel.beginFrame(
              nextFrameId++,
              Math.max(1, canvas.width),
              Math.max(1, canvas.height),
            );
            if (!recRes.ok) return err(rhiErr('queue.submit.beginFrame', recRes.error));
            const rec = recRes.value;
            const bgIds = collectFrameBindGroups(rec, allCommands);
            const readbackRequests: {
              readonly cmd: Extract<RecordedCommand, { kind: 'copyTexToBuf' }>;
              readonly ticketId: number;
            }[] = [];

            for (const cmd of allCommands) {
              if (cmd.kind === 'renderPass') {
                rec.beginRenderPass({ colorAttachments: cmd.colorAttachments });
                encodeRenderPassOps(rec, cmd.ops, bgIds);
                rec.endRenderPass();
              } else if (cmd.kind === 'copyTexToBuf') {
                const ticketId = nextTicketId++;
                rec.requestReadback(cmd.tex.id, ticketId, cmd.mipLevel, cmd.layer);
                readbackRequests.push({ cmd, ticketId });
              }
            }

            const submitted = kernel.submitFrame(rec);
            if (!submitted.ok) return err(rhiErr('queue.submit', submitted.error));
            for (const req of readbackRequests) {
              req.cmd.dstBuf.pendingCopies?.push({
                ticketId: req.ticketId,
                promise: kernel.readbackTicket(req.ticketId),
                dstOffset: req.cmd.dstOffset,
                bytesPerRow: req.cmd.bytesPerRow,
                copyWidth: req.cmd.copyWidth,
                copyHeight: req.cmd.copyHeight,
                bpp: req.cmd.tex.bpp,
              });
            }
            return ok(undefined);
          },
          onSubmittedWorkDone(): Promise<void> {
            return kernel.onSubmittedWorkDone();
          },
        },
      } as unknown as RhiDevice;

      deviceStates.set(device as unknown as object, state);
      return ok(device);
    },
  } as unknown as RhiAdapter;

  return ok(adapter);
}

export const rhi = {
  requestAdapter,
};
