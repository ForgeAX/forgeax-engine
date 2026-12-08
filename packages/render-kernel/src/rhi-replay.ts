// Zero-allocation linear physical command stream executor onto any @forgeax/engine-rhi device.
// Because every GPU command executes through RhiDevice/RhiCommandEncoder, @forgeax/engine-rhi-debug
// captures, decodes, inspects, and replays both TS Kernel and Rust WASM Kernel frames natively.

import type {
  BindGroup,
  BindGroupEntry,
  BindGroupLayout,
  Buffer,
  ComputePipeline,
  PipelineLayout,
  RenderPassColorAttachment,
  RenderPassDepthStencilAttachment,
  RenderPipeline,
  RhiCommandEncoder,
  RhiComputePassEncoder,
  RhiComputePipelineOps,
  RhiDevice,
  RhiRenderPassEncoder,
  RhiRenderPipelineOps,
  Sampler,
  ShaderModule,
  Texture,
  TextureView,
} from '@forgeax/engine-rhi';
import {
  BINDING_KIND_BUFFER,
  BINDING_KIND_DYNAMIC_TEXTURE,
  BINDING_KIND_SAMPLER,
  BINDING_KIND_TEMP_TEXTURE,
  BINDING_KIND_TEXTURE,
  BINDING_KIND_UNIFORM_SLICE,
  BINDING_TEX_CUBE_VIEW_FLAG,
  BINDING_TEX_SUBRESOURCE_FLAG,
  bitsToF32,
  LOAD_OP_LOAD,
  PHYS_BEGIN_COMPUTE_PASS,
  PHYS_BEGIN_RENDER_PASS,
  PHYS_COPY_BUFFER,
  PHYS_COPY_TEXTURE,
  PHYS_DEF_BINDING_SET,
  PHYS_DISPATCH,
  PHYS_DISPATCH_INDIRECT,
  PHYS_DRAW,
  PHYS_DRAW_FULLSCREEN,
  PHYS_DRAW_INDEXED,
  PHYS_DRAW_INDIRECT,
  PHYS_END_COMPUTE_PASS,
  PHYS_END_RENDER_PASS,
  PHYS_ENSURE_POOL_TEX,
  PHYS_GENERATE_MIPS,
  PHYS_REQUEST_READBACK,
  PHYS_RETIRE_POOL_TEX,
  PHYS_SET_BIND_GROUP,
  PHYS_SET_IB,
  PHYS_SET_PSO,
  PHYS_SET_SCISSOR,
  PHYS_SET_STENCIL_REF,
  PHYS_SET_VB,
  PHYS_SET_VIEWPORT,
  STORE_OP_DISCARD,
} from './command-stream.js';
import type {
  KernelBlendMode,
  KernelBufferDesc,
  KernelCreateShaderModuleImmediate,
  KernelDirectClearDesc,
  KernelDirectCustomDrawDesc,
  KernelMaterialDesc,
  KernelMeshDesc,
  KernelReadbackResult,
  KernelSamplerDesc,
  KernelShaderProgramDesc,
  KernelTextureDesc,
} from './contract.js';
import {
  type DynamicTextureDesc,
  type DynamicTextureUploadSource,
  isByteDynamicSource,
  textureFormatBlockLayout,
  textureFormatBytesPerPixel,
  textureFormatCodeToGPUTextureFormat,
} from './dynamic-texture.js';
import { type KernelError, kernelErr, ok, type Result } from './errors.js';
import { INVALID_HANDLE, TEMP_TEXTURE_TAG_BIT } from './handles.js';
import {
  BGL_SLOT_INSTANCES,
  BGL_SLOT_MATERIAL,
  BGL_SLOT_MESH_SCENE,
  BGL_SLOT_VIEW,
  LAYOUT_FAMILY_SCENE_4BGL,
  PASS_TAG_DEPTH_PREPASS,
  PASS_TAG_SHADOW_DEPTH,
  psoKeyBigInt,
  RENDER_STATE_ADDITIVE_BLEND,
  RENDER_STATE_ALPHA_BLEND,
} from './pso-key.js';
import { FrameBindGroupCache, RhiScene4BglState } from './rhi-scene-4bgl.js';

interface RhiMeshRecord {
  vb: Buffer;
  vbCapacityBytes: number;
  ib?: Buffer;
  ibCapacityBytes: number;
  readonly isUint32Index: boolean;
  readonly desc: KernelMeshDesc;
}

interface RhiTexRecord {
  texture: Texture;
  view: TextureView;
  cubeView?: TextureView;
  arrayView?: TextureView;
  depthView?: TextureView;
  width: number;
  height: number;
  format: GPUTextureFormat;
  samples: number;
  mipLevelCount: number;
  arrayLayerCount: number;
}

interface RhiShaderRecord {
  readonly module: ShaderModule;
  readonly desc: KernelShaderProgramDesc;
  fullscreenPipeline?: RenderPipeline;
  fullscreenPipelineMsaa?: RenderPipeline;
  directPipeline?: RenderPipeline;
  computePipeline?: ComputePipeline;
}

interface RhiMaterialRecord {
  readonly desc: KernelMaterialDesc;
  readonly uniformBuffer: Buffer;
  bindGroup?: BindGroup;
  customBindGroup?: BindGroup;
}

interface RhiPsoCacheEntry {
  readonly pipeline: RenderPipeline;
  readonly is4Bgl: boolean;
  readonly hasCustomMatLayout: boolean;
  readonly colorFormatKey: string;
}

interface RhiPoolTexRecord {
  texture: Texture;
  view: TextureView;
  depthView?: TextureView | undefined;
  width: number;
  height: number;
  format: GPUTextureFormat;
  samples: number;
  mipLevelCount: number;
  arrayLayerCount: number;
  is3d?: boolean;
}

interface PendingRhiReadback {
  readonly staging: Buffer;
  readonly width: number;
  readonly height: number;
  readonly unpaddedRow: number;
  readonly paddedRow: number;
  readonly format: GPUTextureFormat;
}

const MIPGEN_WGSL = /* wgsl */ `
@group(0) @binding(0) var src_tex: texture_2d<f32>;
@group(0) @binding(1) var src_smp: sampler;
struct VsOut {
  @builtin(position) pos: vec4<f32>,
  @location(0) uv: vec2<f32>,
};
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(vec2(-1.0, -1.0), vec2(3.0, -1.0), vec2(-1.0, 3.0));
  var uv = array<vec2<f32>, 3>(vec2(0.0, 1.0), vec2(2.0, 1.0), vec2(0.0, -1.0));
  var o: VsOut;
  o.pos = vec4<f32>(p[idx], 0.0, 1.0);
  o.uv = uv[idx];
  return o;
}
@fragment
fn fs_main(in: VsOut) -> @location(0) vec4<f32> {
  return textureSample(src_tex, src_smp, in.uv);
}
`;

const GPU_USAGE_MAP_READ = 0x0001;
const GPU_USAGE_COPY_DST = 0x0008;
const GPU_USAGE_INDEX = 0x0010;
const GPU_USAGE_VERTEX = 0x0020;
const GPU_USAGE_UNIFORM = 0x0040;
const GPU_TEX_COPY_SRC = 0x01;
const GPU_TEX_COPY_DST = 0x02;
const GPU_TEX_TEXTURE_BINDING = 0x04;
const GPU_TEX_RENDER_ATTACHMENT = 0x10;

function toGpuBlendState(mode?: KernelBlendMode): GPUBlendState | undefined {
  if (mode === 'alpha') {
    return {
      color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    };
  }
  if (mode === 'premultiplied') {
    return {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    };
  }
  if (mode === 'additive') {
    return {
      color: { srcFactor: 'src-alpha', dstFactor: 'one', operation: 'add' },
      alpha: { srcFactor: 'one', dstFactor: 'one', operation: 'add' },
    };
  }
  if (mode === 'multiply') {
    return {
      color: { srcFactor: 'zero', dstFactor: 'src', operation: 'add' },
      alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
    };
  }
  if (mode === 'subtractive') {
    return {
      color: { srcFactor: 'zero', dstFactor: 'one-minus-src', operation: 'add' },
      alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' },
    };
  }
  return undefined;
}

function buildRhiColorTargets(
  desc: KernelShaderProgramDesc,
  colorFormatsOverride?: readonly GPUTextureFormat[],
): GPUColorTargetState[] {
  const defaultBlend = desc.blendState ?? toGpuBlendState(desc.blendMode);
  if (desc.colorTargets !== undefined && desc.colorTargets.length > 0) {
    return desc.colorTargets.map((ct, idx) => {
      const blend =
        ct.blendState ??
        (ct.blendMode === 'none' ? undefined : (toGpuBlendState(ct.blendMode) ?? defaultBlend));
      const fmt =
        colorFormatsOverride !== undefined && colorFormatsOverride[idx] !== undefined
          ? (colorFormatsOverride[idx] as GPUTextureFormat)
          : ct.format;
      return {
        format: fmt,
        ...(blend === undefined ? {} : { blend }),
        ...(ct.writeMask === undefined ? {} : { writeMask: ct.writeMask }),
      };
    });
  }
  const formats =
    colorFormatsOverride !== undefined && colorFormatsOverride.length > 0
      ? colorFormatsOverride
      : (desc.colorFormats ?? ['rgba8unorm']);
  const fragIdx = desc.code.indexOf('@fragment');
  const hasFragLocation1 = fragIdx >= 0 && desc.code.slice(fragIdx).includes('@location(1)');
  return formats.map((format, index) => ({
    format,
    ...(defaultBlend === undefined ? {} : { blend: defaultBlend }),
    ...(index > 0 && !hasFragLocation1 ? { writeMask: 0 } : {}),
  }));
}

function buildRhiDepthStencil(
  desc: KernelShaderProgramDesc,
  defaultWrite: boolean,
  defaultCompare: GPUCompareFunction,
  depthFormatOverride?: GPUTextureFormat,
): GPUDepthStencilState | undefined {
  if (desc.depthStencil !== undefined) {
    const ds = desc.depthStencil;
    return {
      format: depthFormatOverride ?? ds.format,
      depthWriteEnabled: ds.depthWriteEnabled ?? defaultWrite,
      depthCompare: ds.depthCompare ?? defaultCompare,
      ...(ds.depthBias === undefined ? {} : { depthBias: ds.depthBias }),
      ...(ds.depthBiasSlopeScale === undefined
        ? {}
        : { depthBiasSlopeScale: ds.depthBiasSlopeScale }),
      ...(ds.depthBiasClamp === undefined ? {} : { depthBiasClamp: ds.depthBiasClamp }),
      ...(ds.stencilFront === undefined ? {} : { stencilFront: ds.stencilFront }),
      ...(ds.stencilBack === undefined ? {} : { stencilBack: ds.stencilBack }),
      ...(ds.stencilReadMask === undefined ? {} : { stencilReadMask: ds.stencilReadMask }),
      ...(ds.stencilWriteMask === undefined ? {} : { stencilWriteMask: ds.stencilWriteMask }),
    };
  }
  if (desc.depthFormat === undefined) return undefined;
  return {
    format: depthFormatOverride ?? desc.depthFormat,
    depthWriteEnabled: defaultWrite,
    depthCompare: defaultCompare,
  };
}

function formatHasStencilAspect(format: GPUTextureFormat | undefined): boolean {
  return (
    format === 'depth24plus-stencil8' || format === 'depth32float-stencil8' || format === 'stencil8'
  );
}

function isDepthOnlyShaderDesc(desc: KernelShaderProgramDesc): boolean {
  if (desc.fragmentEntryPoint !== undefined) return false;
  if (desc.colorFormats !== undefined && desc.colorFormats.length > 0) return false;
  if (desc.colorTargets !== undefined && desc.colorTargets.length > 0) return false;
  return desc.depthFormat !== undefined || desc.depthStencil !== undefined;
}

function decodeRenderStateDepthCompare(renderStateBits: number): GPUCompareFunction {
  const code = (renderStateBits >>> 1) & 0x3;
  if (code === 1) return 'greater-equal';
  if (code === 2) return 'less';
  if (code === 3) return 'always';
  return 'less-equal';
}

function decodeRenderStateCullMode(renderStateBits: number): GPUCullMode | undefined {
  const code = (renderStateBits >>> 3) & 0x3;
  if (code === 1) return 'back';
  if (code === 2) return 'front';
  return undefined;
}

function buildRhiPrimitiveState(
  desc: KernelShaderProgramDesc,
  renderStateBits: number,
): GPUPrimitiveState {
  const cullMode = desc.cullMode ?? decodeRenderStateCullMode(renderStateBits);
  return {
    topology: desc.primitiveTopology ?? 'triangle-list',
    ...(cullMode === undefined ? {} : { cullMode }),
    ...(desc.frontFace === undefined ? {} : { frontFace: desc.frontFace }),
  };
}

function resolveAlphaBlendDesc(
  desc: KernelShaderProgramDesc,
  renderStateBits: number,
): KernelShaderProgramDesc {
  if (desc.blendMode !== undefined || desc.blendState !== undefined) return desc;
  if ((renderStateBits & RENDER_STATE_ADDITIVE_BLEND) !== 0) {
    return { ...desc, blendMode: 'additive' as const };
  }
  if ((renderStateBits & RENDER_STATE_ALPHA_BLEND) !== 0) {
    return { ...desc, blendMode: 'alpha' as const };
  }
  return desc;
}

function buildRhiMultisampleState(
  desc: KernelShaderProgramDesc,
  sampleCountOverride?: 1 | 4,
): GPUMultisampleState {
  const count = desc.sampleCount ?? sampleCountOverride ?? 1;
  return {
    count,
    ...(count > 1 && desc.alphaToCoverage === true ? { alphaToCoverageEnabled: true } : {}),
  };
}

function buildRhiRenderPipelineDesc(
  shader: { desc: KernelShaderProgramDesc; module: ShaderModule },
  slotId: number,
  passTag: number,
  renderStateBits: number,
  pipelineLayout: import('@forgeax/engine-rhi').PipelineLayout | 'auto',
  sampleCountOverride?: 1 | 4,
  colorFormatsOverride?: readonly GPUTextureFormat[],
  depthFormatOverride?: GPUTextureFormat,
): Parameters<RhiDevice['createRenderPipeline']>[0] {
  const { desc, module } = shader;
  const depthOnly =
    passTag === PASS_TAG_SHADOW_DEPTH ||
    passTag === PASS_TAG_DEPTH_PREPASS ||
    isDepthOnlyShaderDesc(desc);
  const depthWrite = renderStateBits === 0 || (renderStateBits & 1) !== 0;
  const depthCompare = decodeRenderStateDepthCompare(renderStateBits);
  const rawDepthStencil = buildRhiDepthStencil(desc, depthWrite, depthCompare, depthFormatOverride);
  const depthStencil =
    rawDepthStencil !== undefined && depthOnly && desc.depthStencil === undefined
      ? { ...rawDepthStencil, depthBias: 2, depthBiasSlopeScale: 2.0, depthBiasClamp: 0.0 }
      : rawDepthStencil;
  const alphaBlendDesc = resolveAlphaBlendDesc(desc, renderStateBits);
  const label = desc.label ? `${desc.label}.pso.${slotId}` : `kernel.pso.${slotId}`;
  return {
    label,
    layout: pipelineLayout,
    vertex: {
      module,
      entryPoint: desc.vertexEntryPoint ?? 'vs_main',
      buffers: [...(desc.vertexBufferLayouts ?? [])],
    },
    ...(depthOnly
      ? desc.fragmentEntryPoint !== undefined
        ? {
            fragment: {
              module,
              entryPoint: desc.fragmentEntryPoint,
              targets: [],
            },
          }
        : {}
      : {
          fragment: {
            module,
            entryPoint: desc.fragmentEntryPoint ?? 'fs_main',
            targets: buildRhiColorTargets(alphaBlendDesc, colorFormatsOverride),
          },
        }),
    primitive: buildRhiPrimitiveState(desc, renderStateBits),
    ...(depthStencil === undefined ? {} : { depthStencil }),
    multisample: buildRhiMultisampleState(desc, sampleCountOverride),
  };
}

function alignBufferBytes4(bytes: Uint8Array): Uint8Array {
  const alignedLen = (bytes.byteLength + 3) & ~3;
  if (alignedLen === bytes.byteLength) return bytes;
  const padded = new Uint8Array(alignedLen);
  padded.set(bytes);
  return padded;
}

const MAX_DENSE_HANDLE_SLOT = 65_536;
const HANDLE_SLOT_MASK = 0xfffff;

/**
 * Owns physical `@forgeax/engine-rhi` handles indexed by kernel `u32` IDs and executes
 * resolved `PHYS_*` streams from `WasmRenderKernel`.
 */
export class RhiPhysicalExecutor {
  readonly device: RhiDevice;
  private readonly createShaderModuleImmediateFn: KernelCreateShaderModuleImmediate | undefined;
  private readonly meshes = new Map<number, RhiMeshRecord>();
  private readonly meshBySlot: (RhiMeshRecord | undefined)[] = [];
  private readonly meshIdBySlot: number[] = [];
  private readonly textures = new Map<number, RhiTexRecord>();
  private readonly dynamicTextures = new Map<number, RhiTexRecord>();
  private readonly buffers = new Map<number, Buffer>();
  private readonly samplers = new Map<number, Sampler>();
  private readonly shaders = new Map<number, RhiShaderRecord>();
  private readonly materials = new Map<number, RhiMaterialRecord>();
  private readonly matBgBySlot: (BindGroup | undefined)[] = [];
  private readonly matIdBySlot: number[] = [];
  private readonly customMatBgBySlot: (BindGroup | undefined)[] = [];
  private readonly customMatIdBySlot: number[] = [];
  private readonly poolTextures = new Map<number, RhiPoolTexRecord>();
  private readonly externalSurfaces = new Map<
    number,
    { texture: Texture; view: TextureView; width: number; height: number; format: GPUTextureFormat }
  >();
  private readonly externalPipelines = new Map<number, RenderPipeline>();
  private readonly psoByKey = new Map<bigint, RhiPsoCacheEntry>();
  private readonly psoBySlot = new Map<number, RhiPsoCacheEntry>();
  private readonly psoBySlotArr: (RhiPsoCacheEntry | undefined)[] = [];
  private readonly psoBySlotMsaa = new Map<number, RhiPsoCacheEntry>();
  private readonly frameBgCache = new FrameBindGroupCache();
  private readonly bgKeyScratch = new Int32Array(128);
  private readonly viewOffsetScratch = [0];
  private readonly frameBindingOffsets = new Map<number, number>();
  private readonly scene4Bgl: RhiScene4BglState | undefined;
  private frameUniformBuffer: Buffer | undefined;
  private frameUniformCapacity = 0;
  private batchEncoder: RhiCommandEncoder | undefined;
  private batchUniformBuf: Buffer | undefined;
  private batchUniformCapacity = 0;
  private batchUniformOffset = 0;
  private activeRenderPass: RhiRenderPassEncoder | undefined;
  private activePassSampleCount: 1 | 4 = 1;
  private activePassColorFormats: GPUTextureFormat[] = [];
  private activePassColorFormatKey = '';
  private activePassDepthFormat: GPUTextureFormat | undefined = undefined;
  private readonly psoByKeyByFmt = new Map<string, RhiPsoCacheEntry>();
  private activeRenderPipeline: RenderPipeline | undefined;
  private activePsoIs4Bgl = false;
  private activePsoHasCustomMatLayout = false;
  private boundScene4BglGroups = false;
  private currentViewOffset = 0;
  private currentExtraBindings = 0;
  private activeComputePass: RhiComputePassEncoder | undefined;
  private mipgenShader: ShaderModule | undefined;
  private mipgenSampler: Sampler | undefined;
  private readonly mipgenPipelines = new Map<GPUTextureFormat, RenderPipeline>();
  private readonly pendingReadbacks = new Map<number, PendingRhiReadback>();
  private nextSurfaceId = 1;
  private nextExternalPsoId = 100_000;

  constructor(device: RhiDevice, createShaderModuleImmediate?: KernelCreateShaderModuleImmediate) {
    this.device = device;
    this.createShaderModuleImmediateFn = createShaderModuleImmediate;
    this.scene4Bgl = RhiScene4BglState.create(device);
  }

  get supportsScene4Bgl(): boolean {
    return this.scene4Bgl !== undefined;
  }

  ensureSceneObjectsCapacity(totalBytes: number): boolean {
    return this.scene4Bgl?.ensureSceneObjectsCapacity(totalBytes) ?? false;
  }

  uploadSceneObjectsRange(byteOffset: number, packedBytes: Uint8Array): void {
    this.scene4Bgl?.uploadSceneObjectsRange(byteOffset, packedBytes);
  }

  uploadSceneObjects(packedBytes: Uint8Array): void {
    this.scene4Bgl?.uploadSceneObjects(packedBytes);
  }

  uploadSceneLights(packedBytes: Uint8Array): void {
    this.scene4Bgl?.uploadSceneLights(packedBytes);
  }

  uploadSkinJoints(slotOffset: number, jointMatrices: Float32Array): Result<void, KernelError> {
    this.scene4Bgl?.uploadSkinJoints(slotOffset, jointMatrices);
    return ok(undefined);
  }

  uploadInstanceRows(rows: Uint32Array): void {
    this.scene4Bgl?.uploadInstanceRows(rows);
  }

  updateMaterialParams(id: number, paramBytes: Uint8Array): Result<void, KernelError> {
    this.flushDeferredCommands();
    const rec = this.materials.get(id);
    if (rec === undefined) {
      return kernelErr(
        'kernel-handle-invalid',
        'RhiPhysicalExecutor.updateMaterialParams',
        'live MaterialId',
        'create material first',
        id,
      );
    }
    if (paramBytes.byteLength > 0) {
      const w = this.device.queue.writeBuffer(rec.uniformBuffer, 0, alignBufferBytes4(paramBytes));
      if (!w.ok) {
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor.updateMaterialParams',
          'material UBO write',
          w.error.hint,
          id,
        );
      }
    }
    return ok(undefined);
  }

  registerExternalSurface(
    texture: Texture,
    view: TextureView,
    width: number,
    height: number,
    format?: GPUTextureFormat,
  ): number {
    const id = this.nextSurfaceId++;
    const resolvedFormat =
      format ?? (texture as { readonly format?: GPUTextureFormat }).format ?? 'rgba8unorm';
    this.externalSurfaces.set(id, { texture, view, width, height, format: resolvedFormat });
    return id;
  }

  updateExternalSurface(
    id: number,
    texture: Texture,
    view: TextureView,
    width: number,
    height: number,
    format?: GPUTextureFormat,
  ): void {
    const resolvedFormat =
      format ?? (texture as { readonly format?: GPUTextureFormat }).format ?? 'rgba8unorm';
    this.externalSurfaces.set(id, { texture, view, width, height, format: resolvedFormat });
  }

  registerExternalPipeline(pipeline: RenderPipeline): number {
    const id = this.nextExternalPsoId++;
    this.externalPipelines.set(id, pipeline);
    return id;
  }

  getPoolTexture(poolSlotId: number): Texture | undefined {
    return this.poolTextures.get(poolSlotId)?.texture;
  }

  getDynamicTextureView(id: number): TextureView | undefined {
    return this.dynamicTextures.get(id)?.view;
  }

  createMesh(
    id: number,
    desc: KernelMeshDesc,
    vertexBytes: Uint8Array,
    indexBytes?: Uint8Array,
  ): Result<void, KernelError> {
    const vbSize = Math.max(4, (vertexBytes.byteLength + 3) & ~3);
    const vbRes = this.device.createBuffer({
      label: desc.label ? `${desc.label}.vb` : 'kernel.mesh.vb',
      size: vbSize,
      usage: GPU_USAGE_VERTEX | GPU_USAGE_COPY_DST,
    });
    if (!vbRes.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'vertex buffer creation',
        vbRes.error.hint,
        id,
      );
    }
    if (vertexBytes.byteLength > 0) {
      const wVb = this.device.queue.writeBuffer(vbRes.value, 0, alignBufferBytes4(vertexBytes));
      if (!wVb.ok) {
        this.device.destroyBuffer(vbRes.value);
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor',
          'vertex buffer write',
          wVb.error.hint,
          id,
        );
      }
    }
    let ib: Buffer | undefined;
    let ibCapacityBytes = 0;
    if (indexBytes !== undefined && indexBytes.byteLength > 0) {
      const ibSize = Math.max(4, (indexBytes.byteLength + 3) & ~3);
      const ibRes = this.device.createBuffer({
        label: desc.label ? `${desc.label}.ib` : 'kernel.mesh.ib',
        size: ibSize,
        usage: GPU_USAGE_INDEX | GPU_USAGE_COPY_DST,
      });
      if (!ibRes.ok) {
        this.device.destroyBuffer(vbRes.value);
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor',
          'index buffer creation',
          ibRes.error.hint,
          id,
        );
      }
      const wIb = this.device.queue.writeBuffer(ibRes.value, 0, alignBufferBytes4(indexBytes));
      if (!wIb.ok) {
        this.device.destroyBuffer(vbRes.value);
        this.device.destroyBuffer(ibRes.value);
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor',
          'index buffer write',
          wIb.error.hint,
          id,
        );
      }
      ib = ibRes.value;
      ibCapacityBytes = ibSize;
    }
    const rec: RhiMeshRecord = {
      vb: vbRes.value,
      vbCapacityBytes: Math.max(4, (vertexBytes.byteLength + 3) & ~3),
      ...(ib === undefined ? {} : { ib }),
      ibCapacityBytes,
      isUint32Index: desc.isUint32Index === true,
      desc,
    };
    this.meshes.set(id, rec);
    const slot = id & HANDLE_SLOT_MASK;
    if (slot < MAX_DENSE_HANDLE_SLOT) {
      this.meshBySlot[slot] = rec;
      this.meshIdBySlot[slot] = id;
    }
    return ok(undefined);
  }

  updateMeshVertices(id: number, vertexBytes: Uint8Array): Result<void, KernelError> {
    this.flushDeferredCommands();
    const rec = this.meshes.get(id);
    if (rec === undefined) {
      return kernelErr(
        'kernel-handle-invalid',
        'RhiPhysicalExecutor.updateMeshVertices',
        'live mesh handle',
        `mesh ${id} not found`,
        id,
      );
    }
    const alignedLen = Math.max(4, (vertexBytes.byteLength + 3) & ~3);
    if (alignedLen > rec.vbCapacityBytes) {
      const nextVb = this.device.createBuffer({
        label: rec.desc.label ? `${rec.desc.label}.vb` : 'kernel.mesh.vb',
        size: alignedLen,
        usage: GPU_USAGE_VERTEX | GPU_USAGE_COPY_DST,
      });
      if (!nextVb.ok) {
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor.updateMeshVertices',
          'vertex buffer grow',
          nextVb.error.hint,
          id,
        );
      }
      this.device.destroyBuffer(rec.vb);
      rec.vb = nextVb.value;
      rec.vbCapacityBytes = alignedLen;
    }
    if (vertexBytes.byteLength > 0) {
      const wVb = this.device.queue.writeBuffer(rec.vb, 0, alignBufferBytes4(vertexBytes));
      if (!wVb.ok) {
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor.updateMeshVertices',
          'vertex buffer write',
          wVb.error.hint,
          id,
        );
      }
    }
    return ok(undefined);
  }

  updateMeshIndices(id: number, indexBytes: Uint8Array, byteOffset = 0): Result<void, KernelError> {
    this.flushDeferredCommands();
    const rec = this.meshes.get(id);
    if (rec === undefined) {
      return kernelErr(
        'kernel-handle-invalid',
        'RhiPhysicalExecutor.updateMeshIndices',
        'live mesh handle',
        `mesh ${id} not found`,
        id,
      );
    }
    const alignedOffset = byteOffset >>> 0;
    const alignedLen = (indexBytes.byteLength + 3) & ~3;
    if (alignedLen === 0) return ok(undefined);
    if ((alignedOffset & 3) !== 0) {
      return kernelErr(
        'kernel-delta-malformed',
        'RhiPhysicalExecutor.updateMeshIndices',
        '4-byte aligned index byteOffset',
        `byteOffset=${alignedOffset}`,
        id,
      );
    }
    if (rec.ib === undefined || alignedOffset + alignedLen > rec.ibCapacityBytes) {
      if (alignedOffset !== 0) {
        return kernelErr(
          'kernel-delta-malformed',
          'RhiPhysicalExecutor.updateMeshIndices',
          'partial write within allocated index buffer',
          `offset=${alignedOffset} len=${alignedLen} cap=${rec.ibCapacityBytes}`,
          id,
        );
      }
      const nextIb = this.device.createBuffer({
        label: rec.desc.label ? `${rec.desc.label}.ib` : 'kernel.mesh.ib',
        size: Math.max(4, alignedLen),
        usage: GPU_USAGE_INDEX | GPU_USAGE_COPY_DST,
      });
      if (!nextIb.ok) {
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor.updateMeshIndices',
          'index buffer grow',
          nextIb.error.hint,
          id,
        );
      }
      if (rec.ib !== undefined) this.device.destroyBuffer(rec.ib);
      rec.ib = nextIb.value;
      rec.ibCapacityBytes = Math.max(4, alignedLen);
    }
    const wIb = this.device.queue.writeBuffer(rec.ib, alignedOffset, alignBufferBytes4(indexBytes));
    if (!wIb.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor.updateMeshIndices',
        'index buffer write',
        wIb.error.hint,
        id,
      );
    }
    return ok(undefined);
  }

  destroyMesh(id: number): void {
    this.flushDeferredCommands();
    const rec = this.meshes.get(id);
    if (rec === undefined) return;
    this.device.destroyBuffer(rec.vb);
    if (rec.ib !== undefined) this.device.destroyBuffer(rec.ib);
    this.meshes.delete(id);
    const slot = id & HANDLE_SLOT_MASK;
    if (slot < MAX_DENSE_HANDLE_SLOT && this.meshIdBySlot[slot] === id) {
      this.meshBySlot[slot] = undefined;
      this.meshIdBySlot[slot] = 0;
    }
  }

  createTexture(
    id: number,
    desc: KernelTextureDesc,
    initialBytes?: Uint8Array,
  ): Result<void, KernelError> {
    const format = textureFormatCodeToGPUTextureFormat(desc.format);
    const {
      blockWidth: bw,
      blockHeight: bh,
      bytesPerBlock: blockBytes,
    } = textureFormatBlockLayout(format);
    const rawW = Math.max(1, desc.width);
    const rawH = Math.max(1, desc.height);
    // WebGPU requires block-compressed textures to have physical dimensions divisible by block size.
    const width = Math.ceil(rawW / bw) * bw;
    const height = Math.ceil(rawH / bh) * bh;
    const requestedLayers = Math.max(1, desc.arrayLayerCount ?? 1);
    const maxMips = Math.floor(Math.log2(Math.max(width, height))) + 1;
    const mips = Math.min(Math.max(1, desc.mipLevelCount ?? 1), maxMips);
    const is3d = desc.dimension === '3d';
    const usage =
      (desc.usage ?? GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST | GPU_TEX_COPY_SRC) |
      GPU_TEX_COPY_DST;
    const texRes = this.device.createTexture({
      label: desc.label ?? 'kernel.texture',
      size: {
        width,
        height,
        depthOrArrayLayers: requestedLayers,
      },
      mipLevelCount: mips,
      sampleCount: is3d ? 1 : (desc.sampleCount ?? 1),
      ...(is3d ? { dimension: '3d' as const } : {}),
      format,
      usage,
    });
    if (!texRes.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'texture creation',
        texRes.error.hint,
        id,
      );
    }
    const viewRes = this.device.createTextureView(texRes.value, {});
    if (!viewRes.ok) {
      this.device.destroyTexture(texRes.value);
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'texture view creation',
        viewRes.error.hint,
        id,
      );
    }
    if (initialBytes !== undefined && initialBytes.byteLength > 0) {
      let offset = 0;
      for (let mip = 0; mip < mips; mip++) {
        const mw = Math.max(1, rawW >> mip);
        const mh = Math.max(1, rawH >> mip);
        const blocksX = Math.ceil(mw / bw);
        const blocksY = Math.ceil(mh / bh);
        const rowBytes = blocksX * blockBytes;
        const sliceBytes = rowBytes * blocksY;
        if (sliceBytes === 0 || offset + sliceBytes > initialBytes.byteLength) {
          break;
        }
        const uploadLayers =
          requestedLayers > 1 && offset + sliceBytes * requestedLayers <= initialBytes.byteLength
            ? requestedLayers
            : 1;
        const totalMipBytes = sliceBytes * uploadLayers;
        const mipSlice =
          offset === 0 && totalMipBytes === initialBytes.byteLength
            ? initialBytes
            : initialBytes.subarray(offset, offset + totalMipBytes);
        this.device.queue.writeTexture(
          { texture: texRes.value, mipLevel: mip },
          mipSlice,
          { offset: 0, bytesPerRow: rowBytes, rowsPerImage: blocksY },
          { width: blocksX * bw, height: blocksY * bh, depthOrArrayLayers: uploadLayers },
        );
        offset += totalMipBytes;
      }
    }
    this.textures.set(id, {
      texture: texRes.value,
      view: viewRes.value,
      width,
      height,
      format,
      samples: desc.sampleCount ?? 1,
      mipLevelCount: mips,
      arrayLayerCount: requestedLayers,
    });
    return ok(undefined);
  }

  destroyTexture(id: number): void {
    this.flushDeferredCommands();
    const rec = this.textures.get(id);
    if (rec === undefined) return;
    this.device.destroyTexture(rec.texture);
    this.textures.delete(id);
  }

  createDynamicTexture(id: number, desc: DynamicTextureDesc): Result<void, KernelError> {
    const format = textureFormatCodeToGPUTextureFormat(desc.format);
    const isFloat32 = format === 'rgba32float' || format === 'rg32float' || format === 'r32float';
    const texRes = this.device.createTexture({
      label: desc.label ?? 'kernel.dynamic-texture',
      size: {
        width: Math.max(1, desc.width),
        height: Math.max(1, desc.height),
        depthOrArrayLayers: 1,
      },
      format,
      usage: isFloat32
        ? GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST | GPU_TEX_COPY_SRC
        : GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST | GPU_TEX_COPY_SRC | GPU_TEX_RENDER_ATTACHMENT,
    });
    if (!texRes.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'dynamic texture creation',
        texRes.error.hint,
        id,
      );
    }
    const viewRes = this.device.createTextureView(texRes.value, {});
    if (!viewRes.ok) {
      this.device.destroyTexture(texRes.value);
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'dynamic texture view',
        viewRes.error.hint,
        id,
      );
    }
    this.dynamicTextures.set(id, {
      texture: texRes.value,
      view: viewRes.value,
      width: Math.max(1, desc.width),
      height: Math.max(1, desc.height),
      format,
      samples: 1,
      mipLevelCount: 1,
      arrayLayerCount: 1,
    });
    return ok(undefined);
  }

  uploadDynamicTexture(
    id: number,
    reallocated: boolean,
    width: number,
    height: number,
    source: DynamicTextureUploadSource,
  ): Result<void, KernelError> {
    this.flushDeferredCommands();
    const rec = this.dynamicTextures.get(id);
    if (rec === undefined) {
      return kernelErr(
        'kernel-handle-invalid',
        'RhiPhysicalExecutor',
        'live DynamicTextureId',
        'create dynamic texture first',
        id,
      );
    }
    if (reallocated) {
      const isFloat32 =
        rec.format === 'rgba32float' || rec.format === 'rg32float' || rec.format === 'r32float';
      const nextRes = this.device.createTexture({
        label: 'kernel.dynamic-texture.resized',
        size: { width: Math.max(1, width), height: Math.max(1, height), depthOrArrayLayers: 1 },
        format: rec.format,
        usage: isFloat32
          ? GPU_TEX_TEXTURE_BINDING | GPU_TEX_COPY_DST | GPU_TEX_COPY_SRC
          : GPU_TEX_TEXTURE_BINDING |
            GPU_TEX_COPY_DST |
            GPU_TEX_COPY_SRC |
            GPU_TEX_RENDER_ATTACHMENT,
      });
      if (!nextRes.ok) {
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor',
          'dynamic texture resize',
          nextRes.error.hint,
          id,
        );
      }
      const nextView = this.device.createTextureView(nextRes.value, {});
      if (!nextView.ok) {
        this.device.destroyTexture(nextRes.value);
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor',
          'dynamic texture view',
          nextView.error.hint,
          id,
        );
      }
      this.device.destroyTexture(rec.texture);
      rec.texture = nextRes.value;
      rec.view = nextView.value;
      rec.width = width;
      rec.height = height;
    }

    if (isByteDynamicSource(source)) {
      if (source.byteLength > 0) {
        this.device.queue.writeTexture(
          { texture: rec.texture },
          source,
          { bytesPerRow: Math.max(1, width) * 4, rowsPerImage: Math.max(1, height) },
          { width: Math.max(1, width), height: Math.max(1, height), depthOrArrayLayers: 1 },
        );
      }
    } else {
      const copyRes = this.device.queue.copyExternalImageToTexture(
        { source: source as GPUCopyExternalImageSource },
        { texture: rec.texture },
        { width: Math.max(1, width), height: Math.max(1, height) },
      );
      if (!copyRes.ok) {
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor',
          'external image copy',
          copyRes.error.hint,
          id,
        );
      }
    }
    return ok(undefined);
  }

  destroyDynamicTexture(id: number): void {
    this.flushDeferredCommands();
    const rec = this.dynamicTextures.get(id);
    if (rec === undefined) return;
    this.device.destroyTexture(rec.texture);
    this.dynamicTextures.delete(id);
  }

  createBuffer(
    id: number,
    desc: KernelBufferDesc,
    initialBytes?: Uint8Array,
  ): Result<void, KernelError> {
    const size = Math.max(4, (desc.size + 3) & ~3);
    const res = this.device.createBuffer({
      label: desc.label ?? 'kernel.buffer',
      size,
      usage: desc.usage | GPU_USAGE_COPY_DST,
    });
    if (!res.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'buffer creation',
        res.error.hint,
        id,
      );
    }
    if (initialBytes !== undefined && initialBytes.byteLength > 0) {
      const w = this.device.queue.writeBuffer(res.value, 0, alignBufferBytes4(initialBytes));
      if (!w.ok) {
        this.device.destroyBuffer(res.value);
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor',
          'buffer write',
          w.error.hint,
          id,
        );
      }
    }
    this.buffers.set(id, res.value);
    return ok(undefined);
  }

  writeBuffer(id: number, offset: number, bytes: Uint8Array): Result<void, KernelError> {
    this.flushDeferredCommands();
    const buf = this.buffers.get(id);
    if (buf === undefined) {
      return kernelErr(
        'kernel-handle-invalid',
        'RhiPhysicalExecutor',
        'live BufferId',
        'create buffer first',
        id,
      );
    }
    const res = this.device.queue.writeBuffer(buf, offset, alignBufferBytes4(bytes));
    if (!res.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'writeBuffer',
        res.error.hint,
        id,
      );
    }
    return ok(undefined);
  }

  destroyBuffer(id: number): void {
    this.flushDeferredCommands();
    const buf = this.buffers.get(id);
    if (buf === undefined) return;
    this.device.destroyBuffer(buf);
    this.buffers.delete(id);
  }

  createSampler(id: number, desc: KernelSamplerDesc): Result<void, KernelError> {
    const canAniso =
      desc.maxAnisotropy !== undefined &&
      desc.maxAnisotropy > 1 &&
      desc.magFilter === 'linear' &&
      desc.minFilter === 'linear' &&
      desc.mipmapFilter === 'linear';
    const maxAnisotropy = canAniso
      ? Math.max(1, Math.min(16, Math.floor(desc.maxAnisotropy as number)))
      : undefined;
    const res = this.device.createSampler({
      label: desc.label ?? 'kernel.sampler',
      ...(desc.magFilter === undefined ? {} : { magFilter: desc.magFilter }),
      ...(desc.minFilter === undefined ? {} : { minFilter: desc.minFilter }),
      ...(desc.mipmapFilter === undefined ? {} : { mipmapFilter: desc.mipmapFilter }),
      ...(desc.addressModeU === undefined ? {} : { addressModeU: desc.addressModeU }),
      ...(desc.addressModeV === undefined ? {} : { addressModeV: desc.addressModeV }),
      ...(desc.addressModeW === undefined ? {} : { addressModeW: desc.addressModeW }),
      ...(desc.compare === undefined ? {} : { compare: desc.compare }),
      ...(maxAnisotropy === undefined ? {} : { maxAnisotropy }),
    });
    if (!res.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'sampler creation',
        res.error.hint,
        id,
      );
    }
    this.samplers.set(id, res.value);
    return ok(undefined);
  }

  destroySampler(id: number): void {
    this.flushDeferredCommands();
    this.samplers.delete(id);
  }

  registerShaderProgram(id: number, desc: KernelShaderProgramDesc): Result<void, KernelError> {
    const shaderDesc = {
      label: desc.label ?? `kernel.shader.${id}`,
      code: desc.code,
    };
    let modRes: Result<ShaderModule, import('@forgeax/engine-rhi').RhiError>;
    if (this.createShaderModuleImmediateFn !== undefined) {
      modRes = this.createShaderModuleImmediateFn(this.device, shaderDesc);
    } else {
      const duck = this.device as RhiDevice & {
        createShaderModule?: (d: {
          label?: string | undefined;
          code: string;
        }) => Result<ShaderModule, import('@forgeax/engine-rhi').RhiError>;
      };
      if (typeof duck.createShaderModule !== 'function') {
        return kernelErr(
          'kernel-shader-compile-failed',
          'RhiPhysicalExecutor',
          'createShaderModuleImmediate backend factory',
          'pass createShaderModuleImmediate (e.g. from @forgeax/engine-rhi-webgpu, @forgeax/engine-rhi-null, or attachRecorder)',
          id,
        );
      }
      modRes = duck.createShaderModule(shaderDesc);
    }
    if (!modRes.ok) {
      return kernelErr(
        'kernel-shader-compile-failed',
        'RhiPhysicalExecutor',
        'valid WGSL module',
        modRes.error.hint,
        id,
      );
    }
    this.shaders.set(id, { module: modRes.value, desc });
    return ok(undefined);
  }

  destroyShaderProgram(id: number): void {
    this.flushDeferredCommands();
    this.shaders.delete(id);
  }

  createMaterial(
    id: number,
    desc: KernelMaterialDesc,
    initialParamBytes: Uint8Array,
  ): Result<void, KernelError> {
    const size = Math.max(16, (initialParamBytes.byteLength + 15) & ~15);
    const bufRes = this.device.createBuffer({
      label: desc.label ? `${desc.label}.ubo` : `kernel.material.${id}.ubo`,
      size,
      usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
    });
    if (!bufRes.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'material UBO',
        bufRes.error.hint,
        id,
      );
    }
    if (initialParamBytes.byteLength > 0) {
      const w = this.device.queue.writeBuffer(
        bufRes.value,
        0,
        alignBufferBytes4(initialParamBytes),
      );
      if (!w.ok) {
        this.device.destroyBuffer(bufRes.value);
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor',
          'material UBO write',
          w.error.hint,
          id,
        );
      }
    }
    this.materials.set(id, { desc, uniformBuffer: bufRes.value });
    return ok(undefined);
  }

  destroyMaterial(id: number): void {
    this.flushDeferredCommands();
    const rec = this.materials.get(id);
    if (rec === undefined) return;
    this.device.destroyBuffer(rec.uniformBuffer);
    this.materials.delete(id);
    const slot = id & HANDLE_SLOT_MASK;
    if (slot < MAX_DENSE_HANDLE_SLOT && this.matIdBySlot[slot] === id) {
      this.matBgBySlot[slot] = undefined;
      this.matIdBySlot[slot] = 0;
    }
    if (slot < MAX_DENSE_HANDLE_SLOT && this.customMatIdBySlot[slot] === id) {
      this.customMatBgBySlot[slot] = undefined;
      this.customMatIdBySlot[slot] = 0;
    }
  }

  private resolveTextureMeta(handle: number):
    | {
        texture: Texture;
        view: TextureView;
        depthView?: TextureView | undefined;
        width: number;
        height: number;
        format: GPUTextureFormat;
        mipLevelCount: number;
        arrayLayerCount: number;
      }
    | undefined {
    if (handle === INVALID_HANDLE) return undefined;
    if ((handle & TEMP_TEXTURE_TAG_BIT) !== 0) {
      const slot = handle & ~TEMP_TEXTURE_TAG_BIT;
      const pool = this.poolTextures.get(slot);
      return pool;
    }
    const ext = this.externalSurfaces.get(handle);
    if (ext !== undefined) {
      return {
        texture: ext.texture,
        view: ext.view,
        width: ext.width,
        height: ext.height,
        format: ext.format,
        mipLevelCount: 1,
        arrayLayerCount: 1,
      };
    }
    return this.textures.get(handle) ?? this.dynamicTextures.get(handle);
  }

  private resolveAttachmentView(
    handle: number,
    mipLevel: number,
    arrayLayer: number,
  ): TextureView | undefined {
    const meta = this.resolveTextureMeta(handle);
    if (meta === undefined) return undefined;
    if (
      mipLevel === 0 &&
      arrayLayer === 0 &&
      meta.mipLevelCount <= 1 &&
      meta.arrayLayerCount <= 1
    ) {
      return meta.view;
    }
    const viewRes = this.device.createTextureView(meta.texture, {
      dimension: '2d',
      baseMipLevel: Math.min(mipLevel, Math.max(0, meta.mipLevelCount - 1)),
      mipLevelCount: 1,
      baseArrayLayer: Math.min(arrayLayer, Math.max(0, meta.arrayLayerCount - 1)),
      arrayLayerCount: 1,
    });
    return viewRes.ok ? viewRes.value : meta.view;
  }

  private resolveBindingTextureView(
    handle: number,
    packedSubresource: number,
  ): TextureView | undefined {
    const meta = this.resolveTextureMeta(handle);
    if (meta === undefined) return undefined;
    if ((packedSubresource & BINDING_TEX_CUBE_VIEW_FLAG) !== 0) {
      return this.resolveEnvCubeTextureView(handle) ?? meta.view;
    }
    if ((packedSubresource & BINDING_TEX_SUBRESOURCE_FLAG) === 0) return meta.view;
    const baseMipLevel = Math.min(packedSubresource & 0xff, Math.max(0, meta.mipLevelCount - 1));
    const rawMipCount = (packedSubresource >>> 8) & 0xff;
    const mipLevelCount =
      rawMipCount === 0
        ? undefined
        : Math.min(rawMipCount, Math.max(1, meta.mipLevelCount - baseMipLevel));
    const baseArrayLayer = Math.min(
      (packedSubresource >>> 16) & 0xfff,
      Math.max(0, meta.arrayLayerCount - 1),
    );
    const aspectCode = (packedSubresource >>> 28) & 0x3;
    if (aspectCode === 1 && baseMipLevel === 0 && rawMipCount === 0 && baseArrayLayer === 0) {
      if (meta.depthView !== undefined) return meta.depthView;
      const dRes = this.device.createTextureView(meta.texture, { aspect: 'depth-only' });
      if (dRes.ok) {
        meta.depthView = dRes.value;
        return dRes.value;
      }
    }
    const aspect: GPUTextureAspect =
      aspectCode === 1 ? 'depth-only' : aspectCode === 2 ? 'stencil-only' : 'all';
    const viewRes = this.device.createTextureView(meta.texture, {
      aspect,
      baseMipLevel,
      ...(mipLevelCount === undefined ? {} : { mipLevelCount }),
      baseArrayLayer,
      ...(meta.arrayLayerCount > 1 ? { dimension: '2d', arrayLayerCount: 1 } : {}),
    });
    return viewRes.ok ? viewRes.value : meta.view;
  }

  private resolveAttachmentSampleCount(handle: number): 1 | 4 {
    if (handle === INVALID_HANDLE) return 1;
    if ((handle & TEMP_TEXTURE_TAG_BIT) !== 0) {
      return this.poolTextures.get(handle & ~TEMP_TEXTURE_TAG_BIT)?.samples === 4 ? 4 : 1;
    }
    return this.textures.get(handle)?.samples === 4 ? 4 : 1;
  }

  private resolveAttachmentFormat(handle: number): GPUTextureFormat | undefined {
    if (handle === INVALID_HANDLE) return undefined;
    if ((handle & TEMP_TEXTURE_TAG_BIT) !== 0) {
      return this.poolTextures.get(handle & ~TEMP_TEXTURE_TAG_BIT)?.format;
    }
    return this.textures.get(handle)?.format;
  }

  private createRenderPipelineEntry(
    shader: RhiShaderRecord,
    slotId: number,
    passTag: number,
    renderStateBits: number,
    layoutFamilyId: number,
    colorFormatsOverride: readonly GPUTextureFormat[] | undefined,
    colorFormatKey: string,
    depthFormatOverride?: GPUTextureFormat,
  ): RhiPsoCacheEntry | undefined {
    const is4Bgl =
      layoutFamilyId === LAYOUT_FAMILY_SCENE_4BGL ||
      shader.desc.layoutFamilyId === LAYOUT_FAMILY_SCENE_4BGL;
    if (is4Bgl && this.scene4Bgl === undefined) return undefined;
    let layout: PipelineLayout | 'auto' = 'auto';
    let hasCustomMatLayout = false;
    if (is4Bgl && this.scene4Bgl !== undefined) {
      if (shader.desc.customMaterialLayout !== undefined) {
        const custom = this.scene4Bgl.getOrCreateCustomMaterialLayout(
          shader.desc.customMaterialLayout,
        );
        if (custom === undefined) return undefined;
        layout = custom.pipelineLayout;
        hasCustomMatLayout = true;
      } else {
        layout = this.scene4Bgl.pipelineLayout;
      }
    }
    const psoRes = this.device.createRenderPipeline(
      buildRhiRenderPipelineDesc(
        shader,
        slotId,
        passTag,
        renderStateBits,
        layout,
        this.activePassSampleCount,
        colorFormatsOverride,
        depthFormatOverride,
      ),
    );
    if (!psoRes.ok) return undefined;
    return { pipeline: psoRes.value, is4Bgl, hasCustomMatLayout, colorFormatKey };
  }

  private lookupSlotPipeline(
    slotId: number,
    useMsaa: boolean,
    fmtKey: string,
  ): RhiPsoCacheEntry | undefined {
    const bySlot = useMsaa
      ? this.psoBySlotMsaa.get(slotId)
      : slotId < 65536
        ? this.psoBySlotArr[slotId]
        : this.psoBySlot.get(slotId);
    if (bySlot !== undefined && (fmtKey.length === 0 || bySlot.colorFormatKey === fmtKey)) {
      return bySlot;
    }
    return undefined;
  }

  private storeSlotPipeline(slotId: number, useMsaa: boolean, entry: RhiPsoCacheEntry): void {
    if (useMsaa) {
      this.psoBySlotMsaa.set(slotId, entry);
    } else if (slotId < 65536) {
      this.psoBySlotArr[slotId] = entry;
    } else {
      this.psoBySlot.set(slotId, entry);
    }
  }

  private getOrCreateFormatOverridePipeline(
    shader: RhiShaderRecord,
    key: bigint,
    w0: number,
    w2: number,
    w3: number,
    slotId: number,
    fmtKey: string,
    hasBaseColor: boolean,
    useDepthOverride: boolean,
  ): RhiPsoCacheEntry | undefined {
    const fullKey = `${key}:${fmtKey}`;
    let fmtEntry = this.psoByKeyByFmt.get(fullKey);
    if (fmtEntry !== undefined) return fmtEntry;
    const passTag = w0 & 0xff;
    const renderStateBits = (((w3 & 0xffff) << 16) | ((w2 >>> 16) & 0xffff)) >>> 0;
    const layoutFamilyId = (w3 >>> 16) & 0xffff;
    fmtEntry = this.createRenderPipelineEntry(
      shader,
      slotId,
      passTag,
      renderStateBits,
      layoutFamilyId,
      hasBaseColor ? this.activePassColorFormats : undefined,
      fmtKey,
      useDepthOverride ? this.activePassDepthFormat : undefined,
    );
    if (fmtEntry !== undefined) this.psoByKeyByFmt.set(fullKey, fmtEntry);
    return fmtEntry;
  }

  private getOrCreateRenderPipeline(
    w0: number,
    w1: number,
    w2: number,
    w3: number,
    slotId: number,
  ): RhiPsoCacheEntry | undefined {
    const useMsaa = this.activePassSampleCount === 4;
    const fmtKey = this.activePassColorFormatKey;
    const slotHit = this.lookupSlotPipeline(slotId, useMsaa, fmtKey);
    if (slotHit !== undefined) return slotHit;
    const ext = this.externalPipelines.get(slotId);
    if (ext !== undefined) {
      return { pipeline: ext, is4Bgl: false, hasCustomMatLayout: false, colorFormatKey: fmtKey };
    }
    const baseKey = psoKeyBigInt(w0, w1, w2, w3);
    const key = useMsaa ? baseKey | (4n << 128n) : baseKey;
    const shader = this.shaders.get((w1 >>> 8) & 0x00ff_ffff);
    if (shader === undefined) return undefined;
    const shaderFmtKey =
      shader.desc.colorTargets !== undefined
        ? shader.desc.colorTargets.map((ct) => ct.format).join('+')
        : (shader.desc.colorFormats ?? ['rgba8unorm']).join('+');
    const shaderDepthFmt = shader.desc.depthStencil?.format ?? shader.desc.depthFormat;
    const useDepthOverride =
      this.activePassDepthFormat !== undefined &&
      shaderDepthFmt !== undefined &&
      this.activePassDepthFormat !== shaderDepthFmt;
    const baseColorKey =
      this.activePassColorFormats.length > 0 ? this.activePassColorFormats.join('+') : '';
    if ((baseColorKey.length > 0 && baseColorKey !== shaderFmtKey) || useDepthOverride) {
      return this.getOrCreateFormatOverridePipeline(
        shader,
        key,
        w0,
        w2,
        w3,
        slotId,
        fmtKey,
        baseColorKey.length > 0,
        useDepthOverride,
      );
    }
    let entry = this.psoByKey.get(key);
    if (entry === undefined) {
      const passTag = w0 & 0xff;
      const renderStateBits = (((w3 & 0xffff) << 16) | ((w2 >>> 16) & 0xffff)) >>> 0;
      const layoutFamilyId = (w3 >>> 16) & 0xffff;
      entry = this.createRenderPipelineEntry(
        shader,
        slotId,
        passTag,
        renderStateBits,
        layoutFamilyId,
        undefined,
        shaderFmtKey,
      );
      if (entry === undefined) return undefined;
      this.psoByKey.set(key, entry);
    }
    this.storeSlotPipeline(slotId, useMsaa, entry);
    return entry;
  }

  private getOrCreateFullscreenPipeline(shaderId: number): RenderPipeline | undefined {
    const shader = this.shaders.get(shaderId);
    if (shader === undefined) return undefined;
    const useMsaa = this.activePassSampleCount === 4 && shader.desc.sampleCount === undefined;
    const cached = useMsaa ? shader.fullscreenPipelineMsaa : shader.fullscreenPipeline;
    if (cached !== undefined) return cached;
    const colorTargets = buildRhiColorTargets(shader.desc);
    const depthStencil = buildRhiDepthStencil(shader.desc, false, 'always');
    const res = this.device.createRenderPipeline({
      label: shader.desc.label ? `${shader.desc.label}.fullscreen` : `kernel.fs.${shaderId}`,
      layout: 'auto',
      vertex: {
        module: shader.module,
        entryPoint: shader.desc.vertexEntryPoint ?? 'vs_main',
        buffers: [],
      },
      fragment: {
        module: shader.module,
        entryPoint: shader.desc.fragmentEntryPoint ?? 'fs_main',
        targets: colorTargets,
      },
      ...(depthStencil === undefined ? {} : { depthStencil }),
      multisample: { count: useMsaa ? 4 : (shader.desc.sampleCount ?? 1) },
    });
    if (!res.ok) return undefined;
    if (useMsaa) {
      shader.fullscreenPipelineMsaa = res.value;
    } else {
      shader.fullscreenPipeline = res.value;
    }
    return res.value;
  }

  private getOrCreateComputePipeline(shaderId: number): ComputePipeline | undefined {
    const shader = this.shaders.get(shaderId);
    if (shader === undefined) return undefined;
    if (shader.computePipeline !== undefined) return shader.computePipeline;
    const res = this.device.createComputePipeline({
      label: shader.desc.label ? `${shader.desc.label}.compute` : `kernel.cs.${shaderId}`,
      layout: 'auto',
      compute: {
        module: shader.module,
        entryPoint: shader.desc.computeEntryPoint ?? 'cs_main',
      },
    });
    if (!res.ok) return undefined;
    shader.computePipeline = res.value;
    return res.value;
  }

  private uploadFrameUniforms(uniformData: Uint8Array): Result<void, KernelError> | undefined {
    if (uniformData.byteLength === 0) return undefined;
    if (
      this.frameUniformBuffer === undefined ||
      this.frameUniformCapacity < uniformData.byteLength
    ) {
      if (this.frameUniformBuffer !== undefined) {
        this.device.destroyBuffer(this.frameUniformBuffer);
      }
      const cap = Math.max(4096, uniformData.byteLength * 2);
      const bufRes = this.device.createBuffer({
        label: 'kernel.frame-uniform-ring',
        size: cap,
        usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
      });
      if (!bufRes.ok) {
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor',
          'frame uniform ring',
          bufRes.error.hint,
        );
      }
      this.frameUniformBuffer = bufRes.value;
      this.frameUniformCapacity = cap;
    }
    const w = this.device.queue.writeBuffer(
      this.frameUniformBuffer,
      0,
      alignBufferBytes4(uniformData),
    );
    if (!w.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'frame uniform write',
        w.error.hint,
      );
    }
    return undefined;
  }

  private execEnsurePoolTexture(
    physCmds: Uint32Array,
    cursor: number,
  ): Result<void, KernelError> | undefined {
    const slotId = physCmds[cursor + 1] as number;
    const fsd = physCmds[cursor + 2] as number;
    const format = textureFormatCodeToGPUTextureFormat(fsd & 0xff);
    const is3d = ((fsd >>> 24) & 1) !== 0;
    const samples = is3d ? 1 : Math.max(1, (fsd >>> 8) & 0xff);
    const width = Math.max(1, physCmds[cursor + 3] as number);
    const height = Math.max(1, physCmds[cursor + 4] as number);
    const lm = physCmds[cursor + 5] as number;
    const layers = Math.max(1, lm & 0xffff);
    const mips = Math.max(1, (lm >>> 16) & 0xffff);
    const rawUsage = physCmds[cursor + 6] as number;
    const usage = is3d
      ? (rawUsage | GPU_TEX_COPY_SRC | GPU_TEX_TEXTURE_BINDING) >>> 0
      : (rawUsage | GPU_TEX_COPY_SRC | GPU_TEX_RENDER_ATTACHMENT) >>> 0;
    const existing = this.poolTextures.get(slotId);
    if (
      existing === undefined ||
      existing.width !== width ||
      existing.height !== height ||
      existing.format !== format ||
      existing.samples !== samples ||
      existing.mipLevelCount !== mips ||
      existing.arrayLayerCount !== layers ||
      Boolean(existing.is3d) !== is3d
    ) {
      if (existing !== undefined) this.device.destroyTexture(existing.texture);
      const texRes = this.device.createTexture({
        label: `kernel.pool.${slotId}`,
        size: { width, height, depthOrArrayLayers: layers },
        mipLevelCount: mips,
        sampleCount: samples,
        ...(is3d ? { dimension: '3d' as const } : {}),
        format,
        usage,
      });
      if (!texRes.ok) {
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor',
          'pool texture',
          texRes.error.hint,
          slotId,
        );
      }
      const viewRes = this.device.createTextureView(texRes.value, {});
      if (!viewRes.ok) {
        this.device.destroyTexture(texRes.value);
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor',
          'pool view',
          viewRes.error.hint,
          slotId,
        );
      }
      this.poolTextures.set(slotId, {
        texture: texRes.value,
        view: viewRes.value,
        width,
        height,
        format,
        samples,
        mipLevelCount: mips,
        arrayLayerCount: layers,
        is3d,
      });
    }
    return undefined;
  }

  private buildDepthStencilAttachment(
    physCmds: Uint32Array,
    base: number,
  ): RenderPassDepthStencilAttachment | undefined {
    const depthHandle = physCmds[base] as number;
    const mipLayer = physCmds[base + 1] as number;
    const view = this.resolveAttachmentView(
      depthHandle,
      mipLayer & 0xffff,
      (mipLayer >>> 16) & 0xffff,
    );
    if (view === undefined) return undefined;
    const lsr = physCmds[base + 2] as number;
    const readOnly = ((lsr >>> 16) & 1) !== 0;
    const hasStencilFmt = formatHasStencilAspect(this.resolveAttachmentFormat(depthHandle));
    const hasStencilBits = ((lsr >>> 17) & 1) !== 0;
    const stencilReadOnly = ((lsr >>> 20) & 1) !== 0;
    return {
      view,
      ...(readOnly
        ? { depthReadOnly: true }
        : {
            depthLoadOp: (lsr & 0xff) === LOAD_OP_LOAD ? 'load' : 'clear',
            depthStoreOp: ((lsr >>> 8) & 0xff) === STORE_OP_DISCARD ? 'discard' : 'store',
            depthClearValue: bitsToF32(physCmds[base + 3] as number),
          }),
      ...(hasStencilFmt
        ? stencilReadOnly
          ? { stencilReadOnly: true }
          : {
              stencilLoadOp: hasStencilBits && ((lsr >>> 18) & 1) !== 0 ? 'load' : 'clear',
              stencilStoreOp: hasStencilBits && ((lsr >>> 19) & 1) !== 0 ? 'discard' : 'store',
              stencilClearValue: hasStencilBits ? (lsr >>> 24) & 0xff : 0,
            }
        : {}),
    };
  }

  private beginRenderPass(
    encoder: RhiCommandEncoder,
    physCmds: Uint32Array,
    cursor: number,
  ): RhiRenderPassEncoder {
    const labelId = physCmds[cursor + 1] as number;
    const meta = physCmds[cursor + 2] as number;
    const colorCount = meta & 0xff;
    const hasDepth = ((meta >>> 8) & 1) !== 0;
    this.activePassSampleCount =
      colorCount > 0
        ? this.resolveAttachmentSampleCount(physCmds[cursor + 3] as number)
        : hasDepth
          ? this.resolveAttachmentSampleCount(physCmds[cursor + 3 + colorCount * 8] as number)
          : 1;
    this.activePassColorFormats.length = 0;
    const colorAttachments: RenderPassColorAttachment[] = [];
    for (let c = 0; c < colorCount; c++) {
      const b = cursor + 3 + c * 8;
      const mipLayer = physCmds[b + 2] as number;
      const mip = mipLayer & 0xffff;
      const layer = (mipLayer >>> 16) & 0xffff;
      const attHandle = physCmds[b] as number;
      const view = this.resolveAttachmentView(attHandle, mip, layer);
      const resolveView = this.resolveAttachmentView(physCmds[b + 1] as number, mip, layer);
      const ls = physCmds[b + 3] as number;
      const loadOp = (ls & 0xff) === LOAD_OP_LOAD ? 'load' : 'clear';
      const storeOp = ((ls >>> 8) & 0xff) === STORE_OP_DISCARD ? 'discard' : 'store';
      if (view !== undefined) {
        const attFmt = this.resolveAttachmentFormat(attHandle);
        if (attFmt !== undefined) this.activePassColorFormats.push(attFmt);
        colorAttachments.push({
          view,
          ...(resolveView === undefined ? {} : { resolveTarget: resolveView }),
          loadOp,
          storeOp,
          clearValue: {
            r: bitsToF32(physCmds[b + 4] as number),
            g: bitsToF32(physCmds[b + 5] as number),
            b: bitsToF32(physCmds[b + 6] as number),
            a: bitsToF32(physCmds[b + 7] as number),
          },
        });
      }
    }
    const depthFormat = hasDepth
      ? this.resolveAttachmentFormat(physCmds[cursor + 3 + colorCount * 8] as number)
      : undefined;
    this.activePassDepthFormat = depthFormat;
    const baseColorKey =
      this.activePassColorFormats.length === colorAttachments.length &&
      this.activePassColorFormats.length > 0
        ? this.activePassColorFormats.join('+')
        : '';
    this.activePassColorFormatKey =
      depthFormat !== undefined && depthFormat !== 'depth32float'
        ? `${baseColorKey}@${depthFormat}`
        : baseColorKey;
    const depthAttachment = hasDepth
      ? this.buildDepthStencilAttachment(physCmds, cursor + 3 + colorCount * 8)
      : undefined;
    return encoder.beginRenderPass({
      label: `kernel.pass.${labelId}`,
      colorAttachments,
      ...(depthAttachment === undefined ? {} : { depthStencilAttachment: depthAttachment }),
    });
  }

  private execPassLifecycleOp(
    encoder: RhiCommandEncoder,
    opcode: number,
    physCmds: Uint32Array,
    cursor: number,
  ): boolean {
    switch (opcode) {
      case PHYS_BEGIN_RENDER_PASS: {
        this.activeRenderPipeline = undefined;
        this.activePsoIs4Bgl = false;
        this.activePsoHasCustomMatLayout = false;
        this.boundScene4BglGroups = false;
        this.currentViewOffset = 0;
        this.currentExtraBindings = 0;
        this.activeRenderPass = this.beginRenderPass(encoder, physCmds, cursor);
        return true;
      }
      case PHYS_END_RENDER_PASS: {
        if (this.activeRenderPass !== undefined) {
          this.activeRenderPass.end();
          this.activeRenderPass = undefined;
        }
        this.activeRenderPipeline = undefined;
        this.activePsoIs4Bgl = false;
        this.activePsoHasCustomMatLayout = false;
        this.boundScene4BglGroups = false;
        return true;
      }
      case PHYS_BEGIN_COMPUTE_PASS: {
        const labelId = physCmds[cursor + 1] as number;
        this.activeComputePass = encoder.beginComputePass({ label: `kernel.compute.${labelId}` });
        return true;
      }
      case PHYS_END_COMPUTE_PASS: {
        if (this.activeComputePass !== undefined) {
          this.activeComputePass.end();
          this.activeComputePass = undefined;
        }
        return true;
      }
      default:
        return false;
    }
  }

  private execRenderStateOp(
    pass: RhiRenderPassEncoder,
    opcode: number,
    physCmds: Uint32Array,
    cursor: number,
  ): boolean {
    switch (opcode) {
      case PHYS_SET_PSO: {
        const entry = this.getOrCreateRenderPipeline(
          physCmds[cursor + 1] as number,
          physCmds[cursor + 2] as number,
          physCmds[cursor + 3] as number,
          physCmds[cursor + 4] as number,
          physCmds[cursor + 5] as number,
        );
        if (entry !== undefined) {
          pass.setPipeline(entry.pipeline);
          this.activeRenderPipeline = entry.pipeline;
          this.activePsoIs4Bgl = entry.is4Bgl;
          this.activePsoHasCustomMatLayout = entry.hasCustomMatLayout;
          if (!entry.is4Bgl) {
            this.boundScene4BglGroups = false;
          } else if (!this.boundScene4BglGroups) {
            this.bindScene4BglPassGroups(pass, physCmds);
          }
        }
        return true;
      }
      case PHYS_SET_BIND_GROUP: {
        this.execRenderBindGroup(pass, physCmds, cursor);
        return true;
      }
      case PHYS_SET_VIEWPORT: {
        pass.setViewport?.(
          bitsToF32(physCmds[cursor + 1] as number),
          bitsToF32(physCmds[cursor + 2] as number),
          bitsToF32(physCmds[cursor + 3] as number),
          bitsToF32(physCmds[cursor + 4] as number),
          bitsToF32(physCmds[cursor + 5] as number),
          bitsToF32(physCmds[cursor + 6] as number),
        );
        return true;
      }
      case PHYS_SET_SCISSOR: {
        pass.setScissorRect?.(
          physCmds[cursor + 1] as number,
          physCmds[cursor + 2] as number,
          physCmds[cursor + 3] as number,
          physCmds[cursor + 4] as number,
        );
        return true;
      }
      case PHYS_SET_STENCIL_REF: {
        pass.setStencilReference?.(physCmds[cursor + 1] as number);
        return true;
      }
      default:
        return false;
    }
  }

  private execRenderDrawOp(
    pass: RhiRenderPassEncoder,
    opcode: number,
    physCmds: Uint32Array,
    cursor: number,
  ): boolean {
    switch (opcode) {
      case PHYS_DRAW: {
        pass.draw(
          physCmds[cursor + 1] as number,
          physCmds[cursor + 2] as number,
          physCmds[cursor + 3] as number,
          physCmds[cursor + 4] as number,
        );
        return true;
      }
      case PHYS_DRAW_INDIRECT: {
        const buf = this.buffers.get(physCmds[cursor + 1] as number);
        if (buf !== undefined) pass.drawIndirect(buf, physCmds[cursor + 2] as number);
        return true;
      }
      case PHYS_DRAW_FULLSCREEN: {
        const shaderId = physCmds[cursor + 1] as number;
        const bindingSetId = physCmds[cursor + 2] as number;
        const pso = this.getOrCreateFullscreenPipeline(shaderId);
        if (pso !== undefined) {
          this.activePsoIs4Bgl = false;
          this.activePsoHasCustomMatLayout = false;
          this.boundScene4BglGroups = false;
          this.activeRenderPipeline = pso;
          pass.setPipeline(pso);
          this.bindFrameSet(pass, pso, physCmds, bindingSetId);
          pass.draw(3, 1, 0, 0);
        }
        return true;
      }
      default:
        return false;
    }
  }

  private execComputeAndCopyOp(
    encoder: RhiCommandEncoder,
    opcode: number,
    physCmds: Uint32Array,
    cursor: number,
  ): void {
    switch (opcode) {
      case PHYS_DISPATCH: {
        if (this.activeComputePass !== undefined) {
          const shaderId = physCmds[cursor + 1] as number;
          const bindingSetId = physCmds[cursor + 2] as number;
          const pso = this.getOrCreateComputePipeline(shaderId);
          if (pso !== undefined) {
            this.activeComputePass.setPipeline(pso);
            this.bindFrameSet(this.activeComputePass, pso, physCmds, bindingSetId);
            this.activeComputePass.dispatchWorkgroups(
              physCmds[cursor + 5] as number,
              physCmds[cursor + 6] as number,
              physCmds[cursor + 7] as number,
            );
          }
        }
        break;
      }
      case PHYS_DISPATCH_INDIRECT: {
        if (this.activeComputePass !== undefined) {
          const shaderId = physCmds[cursor + 1] as number;
          const bindingSetId = physCmds[cursor + 2] as number;
          const buf = this.buffers.get(physCmds[cursor + 3] as number);
          const pso = this.getOrCreateComputePipeline(shaderId);
          if (pso !== undefined && buf !== undefined) {
            this.activeComputePass.setPipeline(pso);
            this.bindFrameSet(this.activeComputePass, pso, physCmds, bindingSetId);
            this.activeComputePass.dispatchWorkgroupsIndirect(buf, physCmds[cursor + 4] as number);
          }
        }
        break;
      }
      case PHYS_COPY_TEXTURE: {
        const src = this.resolveTextureMeta(physCmds[cursor + 1] as number);
        const dst = this.resolveTextureMeta(physCmds[cursor + 3] as number);
        if (src !== undefined && dst !== undefined) {
          const srcMeta = physCmds[cursor + 2] as number;
          const dstMeta = physCmds[cursor + 4] as number;
          encoder.copyTextureToTexture(
            {
              texture: src.texture,
              mipLevel: srcMeta & 0xffff,
              origin: { x: 0, y: 0, z: (srcMeta >>> 16) & 0xffff },
            },
            {
              texture: dst.texture,
              mipLevel: dstMeta & 0xffff,
              origin: { x: 0, y: 0, z: (dstMeta >>> 16) & 0xffff },
            },
            {
              width: Math.max(1, physCmds[cursor + 5] as number),
              height: Math.max(1, physCmds[cursor + 6] as number),
              depthOrArrayLayers: Math.max(1, physCmds[cursor + 7] as number),
            },
          );
        }
        break;
      }
      case PHYS_COPY_BUFFER: {
        const src = this.buffers.get(physCmds[cursor + 1] as number);
        const dst = this.buffers.get(physCmds[cursor + 3] as number);
        if (src !== undefined && dst !== undefined) {
          encoder.copyBufferToBuffer(
            src,
            physCmds[cursor + 2] as number,
            dst,
            physCmds[cursor + 4] as number,
            physCmds[cursor + 5] as number,
          );
        }
        break;
      }
      case PHYS_GENERATE_MIPS: {
        this.execGenerateMips(encoder, physCmds[cursor + 1] as number);
        break;
      }
      case PHYS_REQUEST_READBACK: {
        this.execRequestReadback(
          encoder,
          physCmds[cursor + 1] as number,
          physCmds[cursor + 2] as number,
          physCmds[cursor + 3] as number,
        );
        break;
      }
      default:
        break;
    }
  }

  private ensureMipgenPipeline(format: GPUTextureFormat): RenderPipeline | undefined {
    const cached = this.mipgenPipelines.get(format);
    if (cached !== undefined) return cached;
    if (this.mipgenShader === undefined) {
      const modRes = this.compileShaderModule({ label: 'kernel.mipgen.shader', code: MIPGEN_WGSL });
      if (modRes === undefined || !modRes.ok) return undefined;
      this.mipgenShader = modRes.value;
    }
    if (this.mipgenSampler === undefined) {
      const smpRes = this.device.createSampler({
        label: 'kernel.mipgen.sampler',
        magFilter: 'linear',
        minFilter: 'linear',
        mipmapFilter: 'linear',
        addressModeU: 'clamp-to-edge',
        addressModeV: 'clamp-to-edge',
      });
      if (!smpRes.ok) return undefined;
      this.mipgenSampler = smpRes.value;
    }
    const psoRes = this.device.createRenderPipeline({
      label: `kernel.mipgen.${format}`,
      layout: 'auto',
      vertex: { module: this.mipgenShader, entryPoint: 'vs_main', buffers: [] },
      fragment: { module: this.mipgenShader, entryPoint: 'fs_main', targets: [{ format }] },
      multisample: { count: 1 },
    });
    if (!psoRes.ok) return undefined;
    this.mipgenPipelines.set(format, psoRes.value);
    return psoRes.value;
  }

  private compileShaderModule(desc: {
    label?: string | undefined;
    code: string;
  }): Result<ShaderModule, import('@forgeax/engine-rhi').RhiError> | undefined {
    if (this.createShaderModuleImmediateFn !== undefined) {
      return this.createShaderModuleImmediateFn(this.device, desc);
    }
    const duck = this.device as RhiDevice & {
      createShaderModule?: (d: {
        label?: string | undefined;
        code: string;
      }) => Result<ShaderModule, import('@forgeax/engine-rhi').RhiError>;
    };
    return duck.createShaderModule?.(desc);
  }

  private execGenerateMips(encoder: RhiCommandEncoder, texHandle: number): void {
    const meta = this.resolveTextureMeta(texHandle);
    if (meta === undefined || meta.mipLevelCount <= 1) return;
    const pso = this.ensureMipgenPipeline(meta.format);
    if (pso === undefined || this.mipgenSampler === undefined) return;
    const ops = pso as RenderPipeline & Partial<RhiRenderPipelineOps>;
    if (typeof ops.getBindGroupLayout !== 'function') return;
    const layout = this.frameBgCache.getOrCreateLayout(
      pso as unknown as object,
      0,
      ops as { getBindGroupLayout(index: number): BindGroupLayout },
    );
    for (let layer = 0; layer < meta.arrayLayerCount; layer++) {
      for (let mip = 1; mip < meta.mipLevelCount; mip++) {
        const srcViewRes = this.device.createTextureView(meta.texture, {
          dimension: '2d',
          baseMipLevel: mip - 1,
          mipLevelCount: 1,
          baseArrayLayer: layer,
          arrayLayerCount: 1,
        });
        const dstViewRes = this.device.createTextureView(meta.texture, {
          dimension: '2d',
          baseMipLevel: mip,
          mipLevelCount: 1,
          baseArrayLayer: layer,
          arrayLayerCount: 1,
        });
        if (!srcViewRes.ok || !dstViewRes.ok) continue;
        const bgRes = this.device.createBindGroup({
          layout,
          entries: [
            { binding: 0, resource: { kind: 'textureView', value: srcViewRes.value } },
            { binding: 1, resource: { kind: 'sampler', value: this.mipgenSampler } },
          ],
        });
        if (!bgRes.ok) continue;
        const pass = encoder.beginRenderPass({
          label: `kernel.mipgen.${layer}.${mip}`,
          colorAttachments: [
            {
              view: dstViewRes.value,
              loadOp: 'clear',
              storeOp: 'store',
              clearValue: { r: 0, g: 0, b: 0, a: 0 },
            },
          ],
        });
        pass.setPipeline(pso);
        pass.setBindGroup(0, bgRes.value);
        pass.draw(3, 1, 0, 0);
        pass.end();
      }
    }
  }

  private execRequestReadback(
    encoder: RhiCommandEncoder,
    texHandle: number,
    ticketId: number,
    layerMip: number,
  ): void {
    const meta = this.resolveTextureMeta(texHandle);
    if (meta === undefined) return;
    const mip = layerMip & 0xffff;
    const layer = (layerMip >>> 16) & 0xffff;
    const width = Math.max(1, meta.width >>> mip);
    const height = Math.max(1, meta.height >>> mip);
    const bpp = textureFormatBytesPerPixel(meta.format);
    const unpaddedRow = width * bpp;
    const paddedRow = (unpaddedRow + 255) & ~255;
    const size = Math.max(4, paddedRow * height);
    const old = this.pendingReadbacks.get(ticketId);
    if (old !== undefined) {
      this.device.destroyBuffer(old.staging);
      this.pendingReadbacks.delete(ticketId);
    }
    const bufRes = this.device.createBuffer({
      label: `kernel.readback.${ticketId}`,
      size,
      usage: GPU_USAGE_COPY_DST | GPU_USAGE_MAP_READ,
    });
    if (!bufRes.ok) return;
    encoder.copyTextureToBuffer(
      { texture: meta.texture, mipLevel: mip, origin: { x: 0, y: 0, z: layer } },
      { buffer: bufRes.value, offset: 0, bytesPerRow: paddedRow, rowsPerImage: height },
      { width, height, depthOrArrayLayers: 1 },
    );
    this.pendingReadbacks.set(ticketId, {
      staging: bufRes.value,
      width,
      height,
      unpaddedRow,
      paddedRow,
      format: meta.format,
    });
  }

  async readbackTicket(ticketId: number): Promise<Result<KernelReadbackResult, KernelError>> {
    this.flushDeferredCommands();
    const pending = this.pendingReadbacks.get(ticketId);
    if (pending === undefined) {
      return kernelErr(
        'kernel-handle-invalid',
        'RhiPhysicalExecutor.readbackTicket',
        'queued readback ticket',
        'call requestReadback in frame before reading ticket',
        ticketId,
      );
    }
    this.pendingReadbacks.delete(ticketId);
    const totalBytes = pending.paddedRow * pending.height;
    try {
      const mapped = await pending.staging.mapAsync(1 /* GPUMapMode.READ */, 0, totalBytes);
      if (!mapped.ok) {
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor.readbackTicket',
          'buffer readback mapAsync',
          mapped.error.hint,
          ticketId,
        );
      }
      try {
        const range = mapped.value.getMappedRange(0, totalBytes);
        if (!range.ok) {
          return kernelErr(
            'kernel-backend-runtime-error',
            'RhiPhysicalExecutor.readbackTicket',
            'buffer readback getMappedRange',
            range.error.hint,
            ticketId,
          );
        }
        const src = new Uint8Array(range.value);
        const out = new Uint8Array(pending.unpaddedRow * pending.height);
        for (let row = 0; row < pending.height; row++) {
          out.set(
            src.subarray(row * pending.paddedRow, row * pending.paddedRow + pending.unpaddedRow),
            row * pending.unpaddedRow,
          );
        }
        return ok({
          width: pending.width,
          height: pending.height,
          format: pending.format,
          pixels: out,
        });
      } finally {
        mapped.value.unmap();
      }
    } finally {
      this.device.destroyBuffer(pending.staging);
    }
  }

  private executeCommand(
    encoder: RhiCommandEncoder,
    opcode: number,
    physCmds: Uint32Array,
    cursor: number,
  ): Result<void, KernelError> | undefined {
    switch (opcode) {
      case PHYS_ENSURE_POOL_TEX:
        return this.execEnsurePoolTexture(physCmds, cursor);
      case PHYS_RETIRE_POOL_TEX: {
        const slotId = physCmds[cursor + 1] as number;
        const existing = this.poolTextures.get(slotId);
        if (existing !== undefined) {
          this.device.destroyTexture(existing.texture);
          this.poolTextures.delete(slotId);
        }
        return undefined;
      }
      case PHYS_DEF_BINDING_SET: {
        const setId = physCmds[cursor + 1] as number;
        const wordLen = (physCmds[cursor] as number) >>> 16;
        if (wordLen !== 3 + 3 * (physCmds[cursor + 2] as number))
          return kernelErr(
            'kernel-command-stream-malformed',
            'RhiPhysicalExecutor',
            'complete binding set',
            'entry count does not match its command length',
          );
        this.frameBindingOffsets.set(setId, cursor);
        return undefined;
      }
    }
    if (this.execPassLifecycleOp(encoder, opcode, physCmds, cursor)) return undefined;
    if (this.activeRenderPass !== undefined) {
      if (this.execRenderStateOp(this.activeRenderPass, opcode, physCmds, cursor)) return undefined;
      if (this.execRenderDrawOp(this.activeRenderPass, opcode, physCmds, cursor)) return undefined;
    }
    this.execComputeAndCopyOp(encoder, opcode, physCmds, cursor);
    return undefined;
  }

  private bindHotMaterialGroup(pass: RhiRenderPassEncoder, matId: number): void {
    const slot = matId & HANDLE_SLOT_MASK;
    const useCustom = this.activePsoHasCustomMatLayout;
    const matBg = useCustom
      ? this.customMatIdBySlot[slot] === matId
        ? this.customMatBgBySlot[slot]
        : this.getOrCreateMaterialBindGroup(matId, true)
      : this.matIdBySlot[slot] === matId
        ? this.matBgBySlot[slot]
        : this.getOrCreateMaterialBindGroup(matId, false);
    if (matBg !== undefined) pass.setBindGroup(BGL_SLOT_MATERIAL, matBg);
  }

  private execHotRenderPassOp(
    pass: RhiRenderPassEncoder,
    opcode: number,
    physCmds: Uint32Array,
    cursor: number,
  ): boolean {
    if (opcode === PHYS_DRAW_INDEXED) {
      pass.drawIndexed(
        physCmds[cursor + 1] as number,
        physCmds[cursor + 2] as number,
        physCmds[cursor + 3] as number,
        (physCmds[cursor + 4] as number) | 0,
        physCmds[cursor + 5] as number,
      );
      return true;
    }
    if (opcode === PHYS_SET_BIND_GROUP) {
      if ((physCmds[cursor + 1] as number) !== BGL_SLOT_MATERIAL || !this.activePsoIs4Bgl) {
        return false;
      }
      this.bindHotMaterialGroup(pass, physCmds[cursor + 2] as number);
      return true;
    }
    if (opcode === PHYS_SET_VB) {
      const rawSlot = physCmds[cursor + 1] as number;
      const meshOrBuf = physCmds[cursor + 2] as number;
      const vbSlot = rawSlot & 0x7fff_ffff;
      let buf: Buffer | undefined;
      if ((rawSlot & 0x8000_0000) !== 0) {
        buf = this.buffers.get(meshOrBuf);
      } else {
        const slot = meshOrBuf & HANDLE_SLOT_MASK;
        const mesh = this.meshIdBySlot[slot] === meshOrBuf ? this.meshBySlot[slot] : undefined;
        buf =
          mesh !== undefined
            ? mesh.vb
            : (this.meshes.get(meshOrBuf)?.vb ?? this.buffers.get(meshOrBuf));
      }
      if (buf !== undefined) {
        pass.setVertexBuffer(vbSlot, buf, physCmds[cursor + 3] as number);
      }
      return true;
    }
    if (opcode === PHYS_SET_IB) {
      const meshOrBuf = physCmds[cursor + 1] as number;
      const slot = meshOrBuf & HANDLE_SLOT_MASK;
      const mesh = this.meshIdBySlot[slot] === meshOrBuf ? this.meshBySlot[slot] : undefined;
      const buf =
        mesh !== undefined
          ? mesh.ib
          : (this.meshes.get(meshOrBuf)?.ib ?? this.buffers.get(meshOrBuf));
      if (buf !== undefined) {
        pass.setIndexBuffer(
          buf,
          (physCmds[cursor + 2] as number) !== 0 ? 'uint32' : 'uint16',
          physCmds[cursor + 3] as number,
        );
      }
      return true;
    }
    return false;
  }

  private ensureBatchEncoder(): Result<RhiCommandEncoder, KernelError> {
    if (this.batchEncoder !== undefined) return ok(this.batchEncoder);
    const encRes = this.device.createCommandEncoder({ label: 'kernel.direct-batch' });
    if (!encRes.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'batch command encoder',
        encRes.error.hint,
      );
    }
    this.batchEncoder = encRes.value;
    return ok(encRes.value);
  }

  private ensureBatchUniformSlice(
    bytes: Uint8Array,
  ): Result<
    { readonly buffer: Buffer; readonly offset: number; readonly size: number },
    KernelError
  > {
    const aligned = (bytes.byteLength + 255) & ~255;
    if (
      this.batchUniformBuf === undefined ||
      this.batchUniformOffset + aligned > this.batchUniformCapacity
    ) {
      if (this.batchEncoder !== undefined) {
        const flushRes = this.flushDeferredCommands();
        if (!flushRes.ok) return flushRes;
      }
      if (this.batchUniformBuf === undefined || aligned > this.batchUniformCapacity) {
        if (this.batchUniformBuf !== undefined) {
          this.device.destroyBuffer(this.batchUniformBuf);
        }
        const cap = Math.max(65_536, this.batchUniformCapacity * 2, aligned * 2);
        const bufRes = this.device.createBuffer({
          label: 'kernel.direct-batch-uniforms',
          size: cap,
          usage: GPU_USAGE_UNIFORM | GPU_USAGE_COPY_DST,
        });
        if (!bufRes.ok) {
          return kernelErr(
            'kernel-backend-runtime-error',
            'RhiPhysicalExecutor',
            'batch uniform ring',
            bufRes.error.hint,
          );
        }
        this.batchUniformBuf = bufRes.value;
        this.batchUniformCapacity = cap;
      }
    }
    const offset = this.batchUniformOffset;
    this.batchUniformOffset += aligned;
    const w = this.device.queue.writeBuffer(this.batchUniformBuf, offset, alignBufferBytes4(bytes));
    if (!w.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'batch uniform write',
        w.error.hint,
      );
    }
    return ok({ buffer: this.batchUniformBuf, offset, size: bytes.byteLength });
  }

  private getOrCreateDirectPipeline(shaderId: number): RenderPipeline | undefined {
    const shader = this.shaders.get(shaderId);
    if (shader === undefined) return undefined;
    if (shader.directPipeline !== undefined) return shader.directPipeline;
    const res = this.device.createRenderPipeline(
      buildRhiRenderPipelineDesc(shader, shaderId, 0, 0, 'auto', 1),
    );
    if (!res.ok) return undefined;
    shader.directPipeline = res.value;
    return res.value;
  }

  private resolveDirectTexView(
    texId: number,
    depthAspect: boolean,
    cubeView: boolean,
  ): TextureView | undefined {
    if (cubeView) {
      return this.resolveEnvCubeTextureView(texId);
    }
    const rec = this.textures.get(texId) ?? this.dynamicTextures.get(texId);
    if (rec === undefined) return undefined;
    if (!depthAspect) return rec.view;
    if (rec.depthView !== undefined) return rec.depthView;
    const viewRes = this.device.createTextureView(rec.texture, { aspect: 'depth-only' });
    if (!viewRes.ok) return rec.view;
    rec.depthView = viewRes.value;
    return viewRes.value;
  }

  private fillDirectCustomKey(
    pso: object,
    desc: KernelDirectCustomDrawDesc,
    uniformSlice:
      | { readonly buffer: Buffer; readonly offset: number; readonly size: number }
      | undefined,
  ): number {
    const key = this.bgKeyScratch;
    const cache = this.frameBgCache;
    key[0] = cache.idOf(pso);
    key[1] = 0;
    let k = 2;
    if (uniformSlice !== undefined && desc.uniformSlot !== undefined) {
      key[k++] = (BINDING_KIND_UNIFORM_SLICE << 16) | desc.uniformSlot;
      key[k++] = cache.idOf(uniformSlice.buffer as unknown as object);
      key[k++] = uniformSlice.offset;
      key[k++] = uniformSlice.size;
    }
    for (let i = 0; i < desc.textures.length; i++) {
      if (k + 4 > key.length) return -1;
      const t = desc.textures[i] as KernelDirectCustomDrawDesc['textures'][number];
      const view = this.resolveDirectTexView(
        t.textureId,
        t.depthAspect === true,
        t.cubeView === true,
      );
      if (view !== undefined) {
        key[k++] = (BINDING_KIND_TEXTURE << 16) | t.slot;
        key[k++] = cache.idOf(view as unknown as object);
      }
      if (t.samplerSlot !== undefined && t.samplerId !== undefined) {
        const smp = this.samplers.get(t.samplerId);
        if (smp !== undefined) {
          key[k++] = (BINDING_KIND_SAMPLER << 16) | t.samplerSlot;
          key[k++] = cache.idOf(smp as unknown as object);
        }
      }
    }
    return k;
  }

  private buildDirectCustomBindGroup(
    pso: RenderPipeline,
    desc: KernelDirectCustomDrawDesc,
    uniformSlice:
      | { readonly buffer: Buffer; readonly offset: number; readonly size: number }
      | undefined,
  ): BindGroup | undefined {
    const ops = pso as RenderPipeline & Partial<RhiRenderPipelineOps>;
    if (typeof ops.getBindGroupLayout !== 'function') return undefined;
    const cache = this.frameBgCache;
    const k = this.fillDirectCustomKey(pso as unknown as object, desc, uniformSlice);
    if (k === 2) return undefined;
    if (k > 2) {
      const hit = cache.lookupFlat(this.bgKeyScratch, k);
      if (hit !== undefined) return hit;
    }
    const entries: BindGroupEntry[] = [];
    if (uniformSlice !== undefined && desc.uniformSlot !== undefined) {
      entries.push({
        binding: desc.uniformSlot,
        resource: {
          kind: 'buffer',
          value: {
            buffer: uniformSlice.buffer,
            offset: uniformSlice.offset,
            size: uniformSlice.size,
          },
        },
      });
    }
    for (let i = 0; i < desc.textures.length; i++) {
      const t = desc.textures[i] as KernelDirectCustomDrawDesc['textures'][number];
      const view = this.resolveDirectTexView(
        t.textureId,
        t.depthAspect === true,
        t.cubeView === true,
      );
      if (view !== undefined) {
        entries.push({ binding: t.slot, resource: { kind: 'textureView', value: view } });
      }
      if (t.samplerSlot !== undefined && t.samplerId !== undefined) {
        const smp = this.samplers.get(t.samplerId);
        if (smp !== undefined) {
          entries.push({ binding: t.samplerSlot, resource: { kind: 'sampler', value: smp } });
        }
      }
    }
    if (entries.length === 0) return undefined;
    const layout = cache.getOrCreateLayout(
      pso as unknown as object,
      0,
      ops as { getBindGroupLayout(index: number): BindGroupLayout },
    );
    const bgRes = this.device.createBindGroup({ layout, entries });
    if (!bgRes.ok) return undefined;
    if (k > 2) cache.storeFlat(this.bgKeyScratch, k, bgRes.value);
    return bgRes.value;
  }

  /** Flushes any deferred batched direct commands to the GPU queue in a single submit. */
  flushDeferredCommands(): Result<void, KernelError> {
    const encoder = this.batchEncoder;
    if (encoder === undefined) return ok(undefined);
    this.batchEncoder = undefined;
    this.batchUniformOffset = 0;
    const finRes = encoder.finish();
    if (!finRes.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'batch encoder.finish',
        finRes.error.hint,
      );
    }
    const subRes = this.device.queue.submit([finRes.value]);
    if (!subRes.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'batch queue.submit',
        subRes.error.hint,
      );
    }
    return ok(undefined);
  }

  private buildDirectColorAttachments(
    targets: readonly number[],
    loadOp: 'clear' | 'load',
    clearColor: readonly [number, number, number, number],
  ): RenderPassColorAttachment[] {
    const out: RenderPassColorAttachment[] = [];
    for (let i = 0; i < targets.length; i++) {
      const view = this.resolveAttachmentView(targets[i] as number, 0, 0);
      if (view !== undefined) {
        out.push({
          view,
          loadOp,
          storeOp: 'store',
          clearValue: {
            r: clearColor[0],
            g: clearColor[1],
            b: clearColor[2],
            a: clearColor[3],
          },
        });
      }
    }
    return out;
  }

  private buildDirectDepthAttachment(
    depthTarget: number | undefined,
    loadOp: 'clear' | 'load',
  ): RenderPassDepthStencilAttachment | undefined {
    if (depthTarget === undefined) return undefined;
    const view = this.resolveAttachmentView(depthTarget, 0, 0);
    if (view === undefined) return undefined;
    return {
      view,
      depthLoadOp: loadOp,
      depthStoreOp: 'store',
      depthClearValue: 1.0,
    };
  }

  /** Records a batched render-target clear pass without FrameRecorder or WASM planning overhead. */
  executeDirectClear(desc: KernelDirectClearDesc): Result<void, KernelError> {
    const colorAttachments = this.buildDirectColorAttachments(
      desc.colorTargets,
      desc.clearColor ? 'clear' : 'load',
      desc.clearValue,
    );
    if (colorAttachments.length === 0) return ok(undefined);
    const depthStencilAttachment = this.buildDirectDepthAttachment(
      desc.depthTarget,
      desc.clearDepth ? 'clear' : 'load',
    );
    const encRes = this.ensureBatchEncoder();
    if (!encRes.ok) return encRes;
    const pass = encRes.value.beginRenderPass({
      label: 'kernel.direct-clear',
      colorAttachments,
      ...(depthStencilAttachment === undefined ? {} : { depthStencilAttachment }),
    });
    pass.end();
    return desc.flush === true ? this.flushDeferredCommands() : ok(undefined);
  }

  /**
   * Records a batched single-draw custom GLSL pass (e.g. EffectComposer FullScreenQuad)
   * directly into the deferred command encoder, skipping FrameRecorder & RenderGraph.
   */
  executeDirectCustomDraw(desc: KernelDirectCustomDrawDesc): Result<void, KernelError> {
    const pso = this.getOrCreateDirectPipeline(desc.shaderId);
    const mesh = this.meshes.get(desc.meshId);
    if (pso === undefined || mesh === undefined) return ok(undefined);
    let uniformSlice:
      | { readonly buffer: Buffer; readonly offset: number; readonly size: number }
      | undefined;
    if (desc.uniformBytes !== undefined && desc.uniformBytes.byteLength > 0) {
      const uRes = this.ensureBatchUniformSlice(desc.uniformBytes);
      if (!uRes.ok) return uRes;
      uniformSlice = uRes.value;
    }
    const colorAttachments = this.buildDirectColorAttachments(
      desc.colorTargets,
      desc.clearColorOp,
      desc.clearColor,
    );
    if (colorAttachments.length === 0) return ok(undefined);
    const depthStencilAttachment = this.buildDirectDepthAttachment(
      desc.depthTarget,
      desc.clearDepthOp ?? 'load',
    );
    const encRes = this.ensureBatchEncoder();
    if (!encRes.ok) return encRes;
    const pass = encRes.value.beginRenderPass({
      label: 'kernel.direct-custom',
      colorAttachments,
      ...(depthStencilAttachment === undefined ? {} : { depthStencilAttachment }),
    });
    if (desc.viewport !== undefined) {
      pass.setViewport(
        desc.viewport[0],
        desc.viewport[1],
        desc.viewport[2],
        desc.viewport[3],
        0,
        1,
      );
    }
    if (desc.scissor !== undefined) {
      pass.setScissorRect(desc.scissor[0], desc.scissor[1], desc.scissor[2], desc.scissor[3]);
    }
    pass.setPipeline(pso);
    const bg = this.buildDirectCustomBindGroup(pso, desc, uniformSlice);
    if (bg !== undefined) pass.setBindGroup(0, bg);
    pass.setVertexBuffer(0, mesh.vb, 0);
    if (desc.indexCount > 0 && mesh.ib !== undefined) {
      pass.setIndexBuffer(mesh.ib, desc.isUint32Index ? 'uint32' : 'uint16', 0);
      pass.drawIndexed(desc.indexCount, 1, desc.firstIndex, desc.baseVertex, 0);
    } else if (desc.vertexCount > 0) {
      pass.draw(desc.vertexCount, 1, desc.firstVertex, 0);
    }
    pass.end();
    if (desc.generateMips === true) {
      for (let i = 0; i < desc.colorTargets.length; i++) {
        this.execGenerateMips(encRes.value, desc.colorTargets[i] as number);
      }
    }
    return desc.flush === true ? this.flushDeferredCommands() : ok(undefined);
  }

  /**
   * Replays one resolved physical command stream (`PHYS_*`) onto `this.device`
   * and submits a single command buffer (coalescing any prior deferred direct passes).
   */
  executePhysicalStream(physCmds: Uint32Array, uniformData: Uint8Array): Result<void, KernelError> {
    const uniformErr = this.uploadFrameUniforms(uniformData);
    if (uniformErr !== undefined) return uniformErr;
    this.scene4Bgl?.uploadViewUniforms(uniformData);

    this.frameBindingOffsets.clear();
    let encoder = this.batchEncoder;
    if (encoder !== undefined) {
      this.batchEncoder = undefined;
      this.batchUniformOffset = 0;
    } else {
      const encRes = this.device.createCommandEncoder({ label: 'kernel.frame' });
      if (!encRes.ok) {
        return kernelErr(
          'kernel-backend-runtime-error',
          'RhiPhysicalExecutor',
          'command encoder',
          encRes.error.hint,
        );
      }
      encoder = encRes.value;
    }

    this.activeRenderPass = undefined;
    this.activeComputePass = undefined;
    try {
      const physLen = physCmds.length;
      let cursor = 0;
      let pass: RhiRenderPassEncoder | undefined;
      while (cursor < physLen) {
        const hdr = physCmds[cursor] as number;
        const opcode = hdr & 0xffff;
        const wordLen = hdr >>> 16;
        if (wordLen === 0 || cursor + wordLen > physLen) {
          return kernelErr(
            'kernel-command-stream-malformed',
            'RhiPhysicalExecutor',
            'valid physical command',
            'word length out of bounds',
          );
        }
        if (pass === undefined || !this.execHotRenderPassOp(pass, opcode, physCmds, cursor)) {
          const cmdErr = this.executeCommand(encoder, opcode, physCmds, cursor);
          if (cmdErr !== undefined) return cmdErr;
          pass = this.activeRenderPass;
        }
        cursor += wordLen;
      }
    } finally {
      this.activeRenderPass = undefined;
      this.activePassSampleCount = 1;
      this.activePassColorFormats.length = 0;
      this.activePassColorFormatKey = '';
      this.activePassDepthFormat = undefined;
      this.activeComputePass = undefined;
    }

    const finRes = encoder.finish();
    if (!finRes.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'encoder.finish',
        finRes.error.hint,
      );
    }
    const subRes = this.device.queue.submit([finRes.value]);
    if (!subRes.ok) {
      return kernelErr(
        'kernel-backend-runtime-error',
        'RhiPhysicalExecutor',
        'queue.submit',
        subRes.error.hint,
      );
    }
    return ok(undefined);
  }

  private buildBindGroupEntries(words: Uint32Array, setId: number): BindGroupEntry[] | undefined {
    if (setId === INVALID_HANDLE) return undefined;
    const start = this.frameBindingOffsets.get(setId);
    if (start === undefined) return undefined;
    const entries: BindGroupEntry[] = [];
    const end = start + ((words[start] as number) >>> 16);
    for (let cursor = start + 3; cursor < end; cursor += 3) {
      const binding = words[cursor] as number;
      const slot = binding & 0xffff;
      const kind = binding >>> 16;
      const handle = words[cursor + 1] as number;
      const offset = words[cursor + 2] as number;
      if (kind === BINDING_KIND_DYNAMIC_TEXTURE) {
        const dyn = this.dynamicTextures.get(handle);
        if (dyn !== undefined)
          entries.push({ binding: slot, resource: { kind: 'textureView', value: dyn.view } });
      } else if (kind === BINDING_KIND_TEXTURE || kind === BINDING_KIND_TEMP_TEXTURE) {
        const view = this.resolveBindingTextureView(handle, offset);
        if (view !== undefined)
          entries.push({ binding: slot, resource: { kind: 'textureView', value: view } });
      } else if (kind === BINDING_KIND_BUFFER) {
        const buf = this.buffers.get(handle);
        if (buf !== undefined)
          entries.push({
            binding: slot,
            resource: { kind: 'buffer', value: { buffer: buf, offset } },
          });
      } else if (kind === BINDING_KIND_UNIFORM_SLICE) {
        if (this.frameUniformBuffer !== undefined) {
          entries.push({
            binding: slot,
            resource: {
              kind: 'buffer',
              value: {
                buffer: this.frameUniformBuffer,
                offset: handle,
                ...(offset > 0 ? { size: offset } : {}),
              },
            },
          });
        }
      } else if (kind === BINDING_KIND_SAMPLER) {
        const s = this.samplers.get(handle);
        if (s !== undefined)
          entries.push({ binding: slot, resource: { kind: 'sampler', value: s } });
      }
    }
    return entries.length > 0 ? entries : undefined;
  }

  private resolveEnvCubeTextureView(handle: number): TextureView | undefined {
    const tex = this.textures.get(handle);
    if (tex === undefined || tex.arrayLayerCount < 6) return undefined;
    if (tex.cubeView !== undefined) return tex.cubeView;
    const viewRes = this.device.createTextureView(tex.texture, {
      dimension: 'cube',
      baseArrayLayer: 0,
      arrayLayerCount: 6,
      baseMipLevel: 0,
      mipLevelCount: tex.mipLevelCount,
    });
    if (!viewRes.ok) return undefined;
    tex.cubeView = viewRes.value;
    return viewRes.value;
  }

  private resolveArrayTextureView(handle: number): TextureView | undefined {
    const tex = this.textures.get(handle);
    if (tex === undefined || tex.samples > 1) return undefined;
    if (tex.arrayView !== undefined) return tex.arrayView;
    const viewRes = this.device.createTextureView(tex.texture, {
      dimension: '2d-array',
      baseArrayLayer: 0,
      arrayLayerCount: tex.arrayLayerCount,
      baseMipLevel: 0,
      mipLevelCount: tex.mipLevelCount,
    });
    if (!viewRes.ok) return undefined;
    tex.arrayView = viewRes.value;
    return viewRes.value;
  }

  private bindScene4BglPassGroups(pass: RhiRenderPassEncoder, words: Uint32Array): void {
    const s4 = this.scene4Bgl;
    if (s4 === undefined) return;
    this.viewOffsetScratch[0] = this.currentViewOffset;
    pass.setBindGroup(BGL_SLOT_VIEW, s4.viewBindGroup, this.viewOffsetScratch);
    let shadowView: TextureView | undefined;
    let envCubeView: TextureView | undefined;
    let backdropView: TextureView | undefined;
    const start = this.frameBindingOffsets.get(this.currentExtraBindings);
    if (start !== undefined && this.currentExtraBindings !== INVALID_HANDLE) {
      const end = start + ((words[start] as number) >>> 16);
      for (let cursor = start + 3; cursor < end; cursor += 3) {
        const binding = words[cursor] as number;
        const kind = binding >>> 16;
        if (kind !== BINDING_KIND_TEXTURE && kind !== BINDING_KIND_TEMP_TEXTURE) continue;
        const slot = binding & 0xffff;
        const handle = words[cursor + 1] as number;
        if (slot === 0)
          shadowView = this.resolveBindingTextureView(handle, words[cursor + 2] as number);
        else if (slot === 1) envCubeView = this.resolveEnvCubeTextureView(handle);
        else if (slot === 2)
          backdropView = this.resolveBindingTextureView(handle, words[cursor + 2] as number);
      }
    }
    const sceneBg = s4.createMeshSceneBindGroup(shadowView, envCubeView, backdropView);
    if (sceneBg !== undefined) pass.setBindGroup(BGL_SLOT_MESH_SCENE, sceneBg);
    pass.setBindGroup(BGL_SLOT_INSTANCES, s4.instancesBindGroup);
    this.boundScene4BglGroups = true;
  }

  private getOrCreateMaterialBindGroup(
    matId: number,
    useCustomLayout: boolean,
  ): BindGroup | undefined {
    const s4 = this.scene4Bgl;
    const mat = this.materials.get(matId);
    if (s4 === undefined || mat === undefined) return undefined;
    const d = mat.desc;
    const customLayout = useCustomLayout
      ? this.shaders.get(d.shaderProgramId)?.desc.customMaterialLayout
      : undefined;
    if (customLayout !== undefined) {
      if (mat.customBindGroup !== undefined) return mat.customBindGroup;
      const bg = s4.createCustomMaterialBindGroup(
        customLayout,
        mat.uniformBuffer,
        d.customBindings,
        {
          resolveTexture: (texId) => this.textures.get(texId)?.view,
          resolveCubeTexture: (texId) => this.resolveEnvCubeTextureView(texId),
          resolveArrayTexture: (texId) => this.resolveArrayTextureView(texId),
          resolveSampler: (smpId) => this.samplers.get(smpId),
          resolveBuffer: (bufId) => this.buffers.get(bufId),
        },
      );
      if (bg !== undefined) {
        mat.customBindGroup = bg;
        const slot = matId & HANDLE_SLOT_MASK;
        if (slot < MAX_DENSE_HANDLE_SLOT) {
          this.customMatBgBySlot[slot] = bg;
          this.customMatIdBySlot[slot] = matId;
        }
      }
      return bg;
    }
    if (mat.bindGroup !== undefined) return mat.bindGroup;
    const bg = s4.createMaterialBindGroup({
      uniformBuffer: mat.uniformBuffer,
      baseColor:
        d.baseColorTextureId === undefined
          ? undefined
          : this.textures.get(d.baseColorTextureId)?.view,
      normal:
        d.normalTextureId === undefined ? undefined : this.textures.get(d.normalTextureId)?.view,
      metallicRoughness:
        d.metallicRoughnessTextureId === undefined
          ? undefined
          : this.textures.get(d.metallicRoughnessTextureId)?.view,
      emissive:
        d.emissiveTextureId === undefined
          ? undefined
          : this.textures.get(d.emissiveTextureId)?.view,
      occlusion:
        d.occlusionTextureId === undefined
          ? undefined
          : this.textures.get(d.occlusionTextureId)?.view,
      sampler: d.samplerId === undefined ? undefined : this.samplers.get(d.samplerId),
    });
    if (bg !== undefined) {
      mat.bindGroup = bg;
      const slot = matId & HANDLE_SLOT_MASK;
      if (slot < MAX_DENSE_HANDLE_SLOT) {
        this.matBgBySlot[slot] = bg;
        this.matIdBySlot[slot] = matId;
      }
    }
    return bg;
  }

  private execRenderBindGroup(
    pass: RhiRenderPassEncoder,
    physCmds: Uint32Array,
    cursor: number,
  ): void {
    const slot = physCmds[cursor + 1] as number;
    const setId = physCmds[cursor + 2] as number;
    const dynCount = physCmds[cursor + 3] as number;
    if (
      slot === BGL_SLOT_VIEW &&
      (dynCount > 0 || this.activeRenderPipeline === undefined || this.activePsoIs4Bgl)
    ) {
      this.currentExtraBindings = setId;
      this.currentViewOffset = dynCount > 0 ? (physCmds[cursor + 4] as number) : 0;
      this.boundScene4BglGroups = false;
      if (this.activePsoIs4Bgl) {
        this.bindScene4BglPassGroups(pass, physCmds);
      }
      return;
    }
    if (slot === BGL_SLOT_MATERIAL && this.activePsoIs4Bgl) {
      const matBg = this.getOrCreateMaterialBindGroup(setId, this.activePsoHasCustomMatLayout);
      if (matBg !== undefined) pass.setBindGroup(BGL_SLOT_MATERIAL, matBg);
      return;
    }
    if (this.activeRenderPipeline !== undefined && setId !== INVALID_HANDLE) {
      this.bindFrameSet(pass, this.activeRenderPipeline, physCmds, setId, slot);
    }
  }

  private fillFrameSetKey(
    pso: object,
    groupIndex: number,
    words: Uint32Array,
    start: number,
  ): number {
    const key = this.bgKeyScratch;
    const cache = this.frameBgCache;
    key[0] = cache.idOf(pso);
    key[1] = groupIndex;
    let k = 2;
    const end = start + ((words[start] as number) >>> 16);
    for (let cursor = start + 3; cursor < end; cursor += 3) {
      if (k + 4 > key.length) return -1;
      const binding = words[cursor] as number;
      const kind = binding >>> 16;
      const handle = words[cursor + 1] as number;
      const offset = words[cursor + 2] as number;
      if (kind === BINDING_KIND_UNIFORM_SLICE) {
        const buf = this.frameUniformBuffer;
        if (buf === undefined) continue;
        key[k++] = binding;
        key[k++] = cache.idOf(buf as unknown as object);
        key[k++] = handle;
        key[k++] = offset > 0 ? offset : -1;
      } else if (kind === BINDING_KIND_TEXTURE || kind === BINDING_KIND_TEMP_TEXTURE) {
        const view = this.resolveBindingTextureView(handle, offset);
        if (view === undefined) continue;
        key[k++] = binding;
        key[k++] = cache.idOf(view as unknown as object);
      } else if (kind === BINDING_KIND_SAMPLER) {
        const s = this.samplers.get(handle);
        if (s === undefined) continue;
        key[k++] = binding;
        key[k++] = cache.idOf(s as unknown as object);
      } else if (kind === BINDING_KIND_DYNAMIC_TEXTURE) {
        const dyn = this.dynamicTextures.get(handle);
        if (dyn === undefined) continue;
        key[k++] = binding;
        key[k++] = cache.idOf(dyn.view as unknown as object);
      } else if (kind === BINDING_KIND_BUFFER) {
        const buf = this.buffers.get(handle);
        if (buf === undefined) continue;
        key[k++] = binding;
        key[k++] = cache.idOf(buf as unknown as object);
        key[k++] = offset;
        key[k++] = -1;
      }
    }
    return k;
  }

  private bindFrameSet(
    pass: RhiRenderPassEncoder | RhiComputePassEncoder,
    pso: RenderPipeline | ComputePipeline,
    words: Uint32Array,
    setId: number,
    groupIndex = 0,
  ): void {
    const ops = pso as typeof pso & Partial<RhiRenderPipelineOps | RhiComputePipelineOps>;
    if (typeof ops.getBindGroupLayout !== 'function' || setId === INVALID_HANDLE) return;
    const start = this.frameBindingOffsets.get(setId);
    if (start === undefined) return;
    const kLen = this.fillFrameSetKey(pso as unknown as object, groupIndex, words, start);
    if (kLen === 2) return;
    if (kLen > 2) {
      const hit = this.frameBgCache.lookupFlat(this.bgKeyScratch, kLen);
      if (hit !== undefined) {
        pass.setBindGroup(groupIndex, hit);
        return;
      }
    }
    const entries = this.buildBindGroupEntries(words, setId);
    if (entries === undefined) return;
    const layout = this.frameBgCache.getOrCreateLayout(
      pso as unknown as object,
      groupIndex,
      ops as { getBindGroupLayout(index: number): BindGroupLayout },
    );
    const bgRes = this.device.createBindGroup({ layout, entries });
    if (!bgRes.ok) return;
    if (kLen > 2) {
      this.frameBgCache.storeFlat(this.bgKeyScratch, kLen, bgRes.value);
    }
    pass.setBindGroup(groupIndex, bgRes.value);
  }

  dispose(): void {
    for (const m of this.meshes.values()) {
      this.device.destroyBuffer(m.vb);
      if (m.ib !== undefined) this.device.destroyBuffer(m.ib);
    }
    for (const t of this.textures.values()) this.device.destroyTexture(t.texture);
    for (const t of this.dynamicTextures.values()) this.device.destroyTexture(t.texture);
    for (const b of this.buffers.values()) this.device.destroyBuffer(b);
    for (const m of this.materials.values()) this.device.destroyBuffer(m.uniformBuffer);
    for (const p of this.poolTextures.values()) this.device.destroyTexture(p.texture);
    for (const rb of this.pendingReadbacks.values()) this.device.destroyBuffer(rb.staging);
    if (this.frameUniformBuffer !== undefined) {
      this.device.destroyBuffer(this.frameUniformBuffer);
      this.frameUniformBuffer = undefined;
    }
    if (this.batchUniformBuf !== undefined) {
      this.device.destroyBuffer(this.batchUniformBuf);
      this.batchUniformBuf = undefined;
    }
    this.batchEncoder = undefined;
    this.batchUniformCapacity = 0;
    this.batchUniformOffset = 0;
    this.scene4Bgl?.dispose();
    this.pendingReadbacks.clear();
    this.mipgenPipelines.clear();
    this.mipgenShader = undefined;
    this.mipgenSampler = undefined;
    this.meshes.clear();
    this.meshBySlot.length = 0;
    this.meshIdBySlot.length = 0;
    this.textures.clear();
    this.dynamicTextures.clear();
    this.buffers.clear();
    this.samplers.clear();
    this.shaders.clear();
    this.materials.clear();
    this.matBgBySlot.length = 0;
    this.matIdBySlot.length = 0;
    this.customMatBgBySlot.length = 0;
    this.customMatIdBySlot.length = 0;
    this.poolTextures.clear();
    this.psoByKey.clear();
    this.psoBySlot.clear();
    this.psoBySlotArr.length = 0;
    this.psoBySlotMsaa.clear();
    this.frameBgCache.clear();
    this.frameBindingOffsets.clear();
    this.externalSurfaces.clear();
    this.externalPipelines.clear();
    this.activeRenderPipeline = undefined;
  }
}
