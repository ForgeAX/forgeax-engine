import type {
  Buffer,
  BufferDescriptor,
  RenderPassColorAttachment,
  RhiCommandEncoder,
  RhiDevice,
  RhiRenderPassEncoder,
  Texture,
  TextureFormat,
  TextureView,
} from '@forgeax/engine-rhi';
import {
  err,
  mipDimension,
  numMipLevels,
  ok,
  type Result,
  textureFormatBlock,
} from '@forgeax/engine-types';
import {
  GPU_TEXTURE_USAGE_COPY_DST,
  GPU_TEXTURE_USAGE_COPY_SRC,
  GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
  GPU_TEXTURE_USAGE_TEXTURE_BINDING,
} from '../gpu-texture-usage';
import type { TransmissionDemand } from './projection';

export class BackdropGraphError extends Error {
  readonly code: string;
  readonly expected: string;
  readonly hint: string;
  readonly detail: Readonly<Record<string, unknown>> | undefined;

  constructor(input: {
    readonly code: string;
    readonly expected: string;
    readonly hint: string;
    readonly detail?: Readonly<Record<string, unknown>>;
  }) {
    super(`${input.code}: ${input.expected}`);
    this.name = 'BackdropGraphError';
    this.code = input.code;
    this.expected = input.expected;
    this.hint = input.hint;
    this.detail = input.detail;
  }
}

export interface BackdropGraphTexture {
  readonly kind: 'texture';
  readonly id: number;
  readonly label: string;
  readonly format: TextureFormat;
  readonly sampleCount: 1 | 4;
}

export interface BackdropGraphTextureView {
  readonly kind: 'texture-view';
  readonly id: number;
  readonly textureId: number;
  readonly label: string;
  readonly baseMipLevel: number;
  readonly mipLevelCount: number;
}

export interface BackdropGraphBuffer {
  readonly kind: 'buffer';
  readonly id: number;
  readonly label: string;
}

export type BackdropGraphAccess =
  | {
      readonly resource: BackdropGraphTextureView;
      readonly usage: 'color-attachment' | 'sampled-read' | 'copy-src' | 'copy-dst';
    }
  | {
      readonly resource: BackdropGraphBuffer;
      readonly usage: 'copy-src' | 'copy-dst';
    };

export interface BackdropGraphResourceResolver {
  texture(handle: BackdropGraphTexture): Result<Texture, BackdropGraphError>;
  textureView(handle: BackdropGraphTextureView): Result<TextureView, BackdropGraphError>;
  buffer(handle: BackdropGraphBuffer): Result<Buffer, BackdropGraphError>;
}

export interface BackdropRenderPipelineTarget {
  readonly texture: BackdropGraphTexture;
  readonly view: BackdropGraphTextureView;
  readonly format: TextureFormat;
  readonly sampleCount: 1 | 4;
}

export interface BackdropRenderPipelineFrame {
  readonly encoder: RhiCommandEncoder;
}

export interface BackdropRenderPipelineTopology {
  readonly transmissionDemand?: TransmissionDemand;
  readonly singleLayerMedium?: boolean;
  readonly transparency?: { readonly weightedBlended?: boolean };
}

interface DeclaredTexture {
  readonly id: number;
  readonly label: string;
  readonly format: TextureFormat;
  readonly size: 'surface' | { readonly width: number; readonly height: number };
  readonly sampleCount: 1 | 4;
  readonly mipLevelCount: number;
}

interface DeclaredView {
  readonly id: number;
  readonly textureId: number;
  readonly label: string;
  readonly dimension: '2d';
  readonly baseMipLevel: number;
  readonly mipLevelCount: number;
  readonly baseArrayLayer: number;
  readonly arrayLayerCount: number;
}

interface DeclaredBuffer {
  readonly id: number;
  readonly label: string;
  readonly descriptor: BufferDescriptor;
  readonly resolve: () => Buffer;
}

type DeclaredPass<Frame extends BackdropRenderPipelineFrame> =
  | {
      readonly kind: 'raster';
      readonly name: string;
      readonly accesses: readonly BackdropGraphAccess[];
      readonly colorAttachments: readonly {
        readonly view: BackdropGraphTextureView;
        readonly loadOp: 'clear' | 'load';
        readonly storeOp: 'store' | 'discard';
        readonly clearValue?: {
          readonly r: number;
          readonly g: number;
          readonly b: number;
          readonly a: number;
        };
      }[];
      readonly encode?: (args: {
        readonly pass: RhiRenderPassEncoder;
        readonly frame: Frame;
        readonly resources: BackdropGraphResourceResolver;
      }) => void;
      readonly encodeDirect?: (
        pass: RhiRenderPassEncoder,
        frame: Frame,
        resources: BackdropGraphResourceResolver,
      ) => void;
    }
  | {
      readonly kind: 'copy';
      readonly name: string;
      readonly accesses: readonly BackdropGraphAccess[];
      readonly encode?: (args: {
        readonly encoder: RhiCommandEncoder;
        readonly frame: Frame;
        readonly resources: BackdropGraphResourceResolver;
      }) => void;
      readonly encodeDirect?: (
        encoder: RhiCommandEncoder,
        frame: Frame,
        resources: BackdropGraphResourceResolver,
      ) => void;
    };

export interface CompiledBackdropRenderGraph<Frame extends BackdropRenderPipelineFrame> {
  inspect(): {
    readonly passes: readonly { readonly name: string; readonly kind: 'raster' | 'copy' }[];
    readonly resources: readonly {
      readonly label: string;
      readonly descriptor: {
        readonly format: TextureFormat;
        readonly mipLevelCount: number;
        readonly width: number;
        readonly height: number;
      };
      readonly byteSize: number;
    }[];
  };
  execute(frame: Frame): Result<void, BackdropGraphError>;
  retire(): Promise<Result<void, BackdropGraphError>>;
}

/** RHI-backed transient graph builder for transmission backdrop & color mip verification. */
export class BackdropRenderGraphBuilder<
  Frame extends BackdropRenderPipelineFrame = BackdropRenderPipelineFrame,
> {
  private readonly textures: DeclaredTexture[] = [];
  private readonly views: DeclaredView[] = [];
  private readonly buffers: DeclaredBuffer[] = [];
  private readonly passes: DeclaredPass<Frame>[] = [];

  createTexture(
    label: string,
    desc: {
      readonly format: TextureFormat;
      readonly size: 'surface' | { readonly width: number; readonly height: number };
      readonly sampleCount?: 1 | 4;
      readonly mipLevelCount?: number;
    },
  ): Result<BackdropGraphTexture, BackdropGraphError> {
    const id = this.textures.length;
    const sampleCount = desc.sampleCount ?? 1;
    const mipLevelCount = Math.max(1, desc.mipLevelCount ?? 1);
    this.textures.push({
      id,
      label,
      format: desc.format,
      size: desc.size,
      sampleCount,
      mipLevelCount,
    });
    return ok({ kind: 'texture', id, label, format: desc.format, sampleCount });
  }

  view(
    texture: BackdropGraphTexture,
    desc: {
      readonly label?: string;
      readonly dimension?: '2d';
      readonly baseMipLevel?: number;
      readonly mipLevelCount?: number;
      readonly baseArrayLayer?: number;
      readonly arrayLayerCount?: number;
    } = {},
  ): Result<BackdropGraphTextureView, BackdropGraphError> {
    const decl = this.textures[texture.id];
    if (decl === undefined) {
      return err(
        new BackdropGraphError({
          code: 'resource-descriptor-invalid',
          expected: 'valid graph texture',
          hint: 'create the texture before creating a view',
        }),
      );
    }
    const id = this.views.length;
    const baseMipLevel = desc.baseMipLevel ?? 0;
    const mipLevelCount = desc.mipLevelCount ?? Math.max(1, decl.mipLevelCount - baseMipLevel);
    const label = desc.label ?? `${texture.label}.view-${id}`;
    this.views.push({
      id,
      textureId: texture.id,
      label,
      dimension: desc.dimension ?? '2d',
      baseMipLevel,
      mipLevelCount,
      baseArrayLayer: desc.baseArrayLayer ?? 0,
      arrayLayerCount: desc.arrayLayerCount ?? 1,
    });
    return ok({
      kind: 'texture-view',
      id,
      textureId: texture.id,
      label,
      baseMipLevel,
      mipLevelCount,
    });
  }

  importBuffer(
    label: string,
    descriptor: BufferDescriptor,
    resolve: () => Buffer,
  ): Result<BackdropGraphBuffer, BackdropGraphError> {
    const id = this.buffers.length;
    this.buffers.push({ id, label, descriptor, resolve });
    return ok({ kind: 'buffer', id, label });
  }

  addRasterPass(
    name: string,
    desc: Omit<Extract<DeclaredPass<Frame>, { readonly kind: 'raster' }>, 'kind' | 'name'>,
  ): Result<void, BackdropGraphError> {
    this.passes.push({ kind: 'raster', name, ...desc });
    return ok(undefined);
  }

  addCopyPass(
    name: string,
    desc: Omit<Extract<DeclaredPass<Frame>, { readonly kind: 'copy' }>, 'kind' | 'name'>,
  ): Result<void, BackdropGraphError> {
    this.passes.push({ kind: 'copy', name, ...desc });
    return ok(undefined);
  }

  compile(options: {
    readonly device: RhiDevice;
    readonly surfaceSize: { readonly width: number; readonly height: number };
  }): Result<CompiledBackdropRenderGraph<Frame>, BackdropGraphError> {
    const { device, surfaceSize } = options;
    const usedTextureIds = new Set<number>();
    const usageByTexture = new Map<number, number>();
    for (const pass of this.passes) {
      for (const access of pass.accesses) {
        if (access.resource.kind !== 'texture-view') continue;
        const tid = access.resource.textureId;
        usedTextureIds.add(tid);
        let bit = 0;
        if (access.usage === 'color-attachment') bit = GPU_TEXTURE_USAGE_RENDER_ATTACHMENT;
        else if (access.usage === 'sampled-read') bit = GPU_TEXTURE_USAGE_TEXTURE_BINDING;
        else if (access.usage === 'copy-src') bit = GPU_TEXTURE_USAGE_COPY_SRC;
        else if (access.usage === 'copy-dst') bit = GPU_TEXTURE_USAGE_COPY_DST;
        usageByTexture.set(tid, (usageByTexture.get(tid) ?? 0) | bit);
      }
    }

    const physicalTextures = new Map<number, Texture>();
    const physicalViews = new Map<number, TextureView>();
    const resourceSummaries: {
      readonly label: string;
      readonly descriptor: {
        readonly format: TextureFormat;
        readonly mipLevelCount: number;
        readonly width: number;
        readonly height: number;
      };
      readonly byteSize: number;
    }[] = [];

    const cleanup = () => {
      for (const tex of physicalTextures.values()) device.destroyTexture(tex);
      physicalTextures.clear();
      physicalViews.clear();
    };

    for (const decl of this.textures) {
      if (!usedTextureIds.has(decl.id)) continue;
      const extent = decl.size === 'surface' ? surfaceSize : decl.size;
      const usage =
        (usageByTexture.get(decl.id) ?? 0) |
        GPU_TEXTURE_USAGE_TEXTURE_BINDING |
        GPU_TEXTURE_USAGE_RENDER_ATTACHMENT |
        GPU_TEXTURE_USAGE_COPY_SRC |
        GPU_TEXTURE_USAGE_COPY_DST;
      const texRes = device.createTexture({
        label: decl.label,
        size: { width: extent.width, height: extent.height, depthOrArrayLayers: 1 },
        format: decl.format,
        sampleCount: decl.sampleCount,
        mipLevelCount: decl.mipLevelCount,
        usage,
      });
      if (!texRes.ok) {
        cleanup();
        return err(
          new BackdropGraphError({
            code: 'resource-allocation-failed',
            expected: `allocate texture ${decl.label}`,
            hint: texRes.error.hint,
          }),
        );
      }
      physicalTextures.set(decl.id, texRes.value);
      const bpp = textureFormatBlock(decl.format).bytesPerBlock;
      let byteSize = 0;
      for (let m = 0; m < decl.mipLevelCount; m++) {
        byteSize +=
          mipDimension(extent.width, m) * mipDimension(extent.height, m) * bpp * decl.sampleCount;
      }
      resourceSummaries.push({
        label: decl.label,
        descriptor: {
          format: decl.format,
          mipLevelCount: decl.mipLevelCount,
          width: extent.width,
          height: extent.height,
        },
        byteSize,
      });
    }

    for (const v of this.views) {
      const tex = physicalTextures.get(v.textureId);
      if (tex === undefined) continue;
      const viewRes = device.createTextureView(tex, {
        label: v.label,
        dimension: v.dimension,
        baseMipLevel: v.baseMipLevel,
        mipLevelCount: v.mipLevelCount,
        baseArrayLayer: v.baseArrayLayer,
        arrayLayerCount: v.arrayLayerCount,
      });
      if (!viewRes.ok) {
        cleanup();
        return err(
          new BackdropGraphError({
            code: 'resource-allocation-failed',
            expected: `create view ${v.label}`,
            hint: viewRes.error.hint,
          }),
        );
      }
      physicalViews.set(v.id, viewRes.value);
    }

    const buffers = this.buffers.slice();
    const passes = this.passes.slice();
    const resolver: BackdropGraphResourceResolver = {
      texture(handle) {
        const tex = physicalTextures.get(handle.id);
        return tex !== undefined
          ? ok(tex)
          : err(
              new BackdropGraphError({
                code: 'resource-missing',
                expected: `texture ${handle.label}`,
                hint: 'ensure the texture is referenced by a pass',
              }),
            );
      },
      textureView(handle) {
        const view = physicalViews.get(handle.id);
        return view !== undefined
          ? ok(view)
          : err(
              new BackdropGraphError({
                code: 'resource-missing',
                expected: `view ${handle.label}`,
                hint: 'ensure the view is referenced by a pass',
              }),
            );
      },
      buffer(handle) {
        const b = buffers[handle.id];
        return b !== undefined
          ? ok(b.resolve())
          : err(
              new BackdropGraphError({
                code: 'resource-missing',
                expected: `buffer ${handle.label}`,
                hint: 'ensure the buffer was imported into this graph',
              }),
            );
      },
    };

    return ok({
      inspect: () => ({
        passes: passes.map((p) => ({ name: p.name, kind: p.kind })),
        resources: resourceSummaries,
      }),
      execute(frame) {
        for (const pass of passes) {
          if (pass.kind === 'copy') {
            if (pass.encodeDirect !== undefined) pass.encodeDirect(frame.encoder, frame, resolver);
            else pass.encode?.({ encoder: frame.encoder, frame, resources: resolver });
          } else {
            const colorAttachments: RenderPassColorAttachment[] = pass.colorAttachments.map(
              (a) => ({
                view: resolver.textureView(a.view).unwrap(),
                loadOp: a.loadOp,
                storeOp: a.storeOp,
                ...(a.clearValue === undefined ? {} : { clearValue: a.clearValue }),
              }),
            );
            const rp = frame.encoder.beginRenderPass({ label: pass.name, colorAttachments });
            if (pass.encodeDirect !== undefined) pass.encodeDirect(rp, frame, resolver);
            else pass.encode?.({ pass: rp, frame, resources: resolver });
            rp.end();
          }
        }
        return ok(undefined);
      },
      async retire() {
        await device.queue.onSubmittedWorkDone();
        cleanup();
        return ok(undefined);
      },
    });
  }
}

export function createRenderPipelineTarget<Frame extends BackdropRenderPipelineFrame>(
  graph: BackdropRenderGraphBuilder<Frame>,
  label: string,
  desc: {
    readonly format: TextureFormat;
    readonly size: 'surface' | { readonly width: number; readonly height: number };
    readonly sampleCount?: 1 | 4;
    readonly mipLevelCount?: number;
  },
): Result<BackdropRenderPipelineTarget, BackdropGraphError> {
  const tex = graph.createTexture(label, desc);
  if (!tex.ok) return tex;
  const view = graph.view(tex.value, { label: `${label}.view` });
  if (!view.ok) return view;
  return ok({
    texture: tex.value,
    view: view.value,
    format: desc.format,
    sampleCount: desc.sampleCount ?? 1,
  });
}

export const TRANSMISSION_BACKDROP_PHASES = [
  'opaque-resolve',
  'transmission-backdrop-copy',
  'transmission-backdrop-mip',
  'transmission-forward',
  'transparent',
  'temporal',
] as const;

export type TransmissionBackdropPhase = (typeof TRANSMISSION_BACKDROP_PHASES)[number];

const NO_TRANSMISSION: TransmissionDemand = { activeCount: 0, needsRoughMips: false };

export function transmissionDemandForTopology(
  topology: BackdropRenderPipelineTopology,
): TransmissionDemand {
  return topology.transmissionDemand ?? NO_TRANSMISSION;
}

export interface TransmissionBackdropTopologyInput {
  readonly demand: TransmissionDemand;
  readonly sourceSampleCount: 1 | 4;
}

export interface TransmissionBackdropTopology {
  readonly active: boolean;
  readonly sourceSampleCount: 1 | 4;
  readonly copyCount: number;
  readonly mipCount: number;
  readonly submitCount: 1;
  readonly aliasCount: 0;
  readonly phases: readonly TransmissionBackdropPhase[];
}

/**
 * Which Standard transmission and backdrop consumers are active for the
 * scene; sorted transmission excludes weighted blending and
 * the single-layer medium.
 */
export function standardTransmissionRoute(topology: BackdropRenderPipelineTopology) {
  const demand = transmissionDemandForTopology(topology);
  const backdropDemand = {
    activeCount: demand.activeCount + (topology.singleLayerMedium === true ? 1 : 0),
    needsRoughMips: demand.needsRoughMips,
  };
  const transmissionActive = demand.activeCount !== 0;
  return {
    demand,
    backdropDemand,
    transmissionActive,
    backdropActive: backdropDemand.activeCount !== 0,
    sorted:
      transmissionActive &&
      topology.transparency?.weightedBlended !== true &&
      topology.singleLayerMedium !== true,
  };
}

export function resolveTransmissionBackdropTopology(
  input: TransmissionBackdropTopologyInput,
): TransmissionBackdropTopology {
  if (input.demand.activeCount === 0) {
    return {
      active: false,
      sourceSampleCount: input.sourceSampleCount,
      copyCount: 0,
      mipCount: 0,
      submitCount: 1,
      aliasCount: 0,
      phases: [],
    };
  }
  const phases: TransmissionBackdropPhase[] = ['opaque-resolve', 'transmission-backdrop-copy'];
  if (input.demand.needsRoughMips) phases.push('transmission-backdrop-mip');
  phases.push('transmission-forward', 'transparent', 'temporal');
  return {
    active: true,
    sourceSampleCount: input.sourceSampleCount,
    copyCount: 1,
    mipCount: input.demand.needsRoughMips ? 1 : 0,
    submitCount: 1,
    aliasCount: 0,
    phases,
  };
}

export interface TransmissionCapabilityFacts {
  readonly format: string;
  readonly renderAttachment: boolean;
  readonly copySrc: boolean;
  readonly textureBinding: boolean;
  readonly mipView: boolean;
  readonly filteringSampler: boolean;
  readonly bindGroupLayout: boolean;
  readonly msaaResolve: boolean;
  readonly resourceCreation: boolean;
  /** Accepted as diagnostic input only; it never changes the verdict. */
  readonly backendKind?: string | undefined;
}

export type TransmissionCapabilityFact =
  | 'format'
  | 'renderAttachment'
  | 'copySrc'
  | 'textureBinding'
  | 'mipView'
  | 'filteringSampler'
  | 'bindGroupLayout'
  | 'msaaResolve'
  | 'resourceCreation';

/** Probe the complete backdrop descriptor once per device generation. */
export function probeTransmissionCapability(
  device: RhiDevice,
  format: TextureFormat = 'rgba16float',
): TransmissionCapabilityFacts {
  const formatSupported =
    format === 'rgba16float'
      ? device.caps.rgba16floatRenderable
      : format === 'rgba32float' &&
        device.caps.float32Filterable &&
        device.features.has('float32-filterable') &&
        device.features.has('float32-blendable');
  const texture = formatSupported
    ? device.createTexture({
        label: 'transmission-capability-probe',
        size: { width: 2, height: 2, depthOrArrayLayers: 1 },
        format,
        usage:
          GPU_TEXTURE_USAGE_COPY_SRC |
          GPU_TEXTURE_USAGE_TEXTURE_BINDING |
          GPU_TEXTURE_USAGE_RENDER_ATTACHMENT,
        mipLevelCount: 2,
        sampleCount: 1,
        dimension: '2d',
        textureBindingViewDimension: '2d',
      })
    : undefined;
  let resourceCreation = false;
  let renderAttachment = false;
  let copySrc = false;
  let textureBinding = false;
  let mipView = false;
  let filteringSampler = false;
  let bindGroupLayout = false;
  if (texture?.ok === true) {
    resourceCreation = true;
    copySrc = true;
    const view = device.createTextureView(texture.value, { baseMipLevel: 0, mipLevelCount: 1 });
    const mip = device.createTextureView(texture.value, { baseMipLevel: 1, mipLevelCount: 1 });
    renderAttachment = view.ok;
    textureBinding = view.ok;
    mipView = mip.ok;
    const sampler = device.createSampler({
      minFilter: 'linear',
      magFilter: 'linear',
      mipmapFilter: 'linear',
    });
    filteringSampler = sampler.ok;
    const layout = device.createBindGroupLayout({
      label: 'transmission-capability-probe',
      entries: [
        { binding: 0, visibility: 2, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 1, visibility: 2, sampler: { type: 'filtering' } },
      ],
    });
    bindGroupLayout = layout.ok;
    device.destroyTexture(texture.value);
  }
  return {
    format,
    renderAttachment: formatSupported && renderAttachment,
    copySrc,
    textureBinding,
    mipView,
    filteringSampler,
    bindGroupLayout,
    msaaResolve: formatSupported && renderAttachment,
    resourceCreation,
  };
}

export type TransmissionCapabilityVerdict =
  | { readonly ok: true; readonly missing: readonly [] }
  | { readonly ok: false; readonly missing: readonly TransmissionCapabilityFact[] };

export function evaluateTransmissionCapability(
  facts: TransmissionCapabilityFacts,
): TransmissionCapabilityVerdict {
  const missing: TransmissionCapabilityFact[] = [];
  if (facts.format !== 'rgba16float' && facts.format !== 'rgba32float') missing.push('format');
  for (const field of [
    'renderAttachment',
    'copySrc',
    'textureBinding',
    'mipView',
    'filteringSampler',
    'bindGroupLayout',
    'msaaResolve',
    'resourceCreation',
  ] as const) {
    if (!facts[field]) missing.push(field);
  }
  return missing.length === 0 ? { ok: true, missing: [] } : { ok: false, missing };
}

export type TransmissionAdmissionResult =
  | {
      readonly ok: true;
      readonly published: true;
      readonly generation: number;
      readonly demand: TransmissionDemand;
    }
  | {
      readonly ok: false;
      readonly published: false;
      readonly generation: number;
      readonly demand: TransmissionDemand;
      readonly missing: readonly TransmissionCapabilityFact[];
    };

export interface TransmissionBackdropExtent {
  readonly width: number;
  readonly height: number;
}

/** Detached physical facts committed with a backdrop candidate. */
export interface TransmissionBackdropResourceFacts {
  readonly extent: TransmissionBackdropExtent;
  readonly format: string;
  /** Total resident mip levels, including level zero. */
  readonly mipCount: number;
  readonly bytes: number;
  readonly deviceGeneration: number;
}

export type TransmissionLifecycleState =
  | 'inactive'
  | 'resident'
  | 'recovering'
  | 'device-lost'
  | 'failed';

export type TransmissionRecoveryState =
  | 'idle'
  | 'compatible-lkg'
  | 'rebuild-required'
  | 'recovered'
  | 'failed';

export interface TransmissionCandidateAdmissionInspection {
  readonly generation: number;
  readonly demand: TransmissionDemand;
  readonly capability: TransmissionCapabilityVerdict;
  readonly lifecycle: TransmissionLifecycleState;
  readonly lastKnownGood: boolean;
  readonly recovery: TransmissionRecoveryState;
  readonly resource?: TransmissionBackdropResourceFacts;
}

function sameDemand(left: TransmissionDemand, right: TransmissionDemand): boolean {
  return (
    left.activeCount === right.activeCount &&
    left.needsRoughMips === right.needsRoughMips &&
    left.needsBackPass === right.needsBackPass
  );
}

function cloneResource(
  resource: TransmissionBackdropResourceFacts,
): TransmissionBackdropResourceFacts {
  return {
    ...resource,
    extent: { ...resource.extent },
  };
}

function resourceCompatible(
  current: TransmissionBackdropResourceFacts | undefined,
  candidate: TransmissionBackdropResourceFacts | undefined,
): boolean {
  if (candidate === undefined) return true;
  if (current === undefined) return false;
  return (
    current.deviceGeneration === candidate.deviceGeneration &&
    current.format === candidate.format &&
    current.mipCount === candidate.mipCount &&
    current.extent.width === candidate.extent.width &&
    current.extent.height === candidate.extent.height
  );
}

/** Candidate/LKG fence for the private backdrop topology. */
export class TransmissionCandidateAdmission {
  private generation = 0;
  private demand: TransmissionDemand = { activeCount: 0, needsRoughMips: false };
  private capability: TransmissionCapabilityVerdict = { ok: true, missing: [] };
  private lifecycle: TransmissionLifecycleState = 'inactive';
  private lastKnownGood = false;
  private recovery: TransmissionRecoveryState = 'idle';
  private resource: TransmissionBackdropResourceFacts | undefined;

  admit(
    demand: TransmissionDemand,
    facts: TransmissionCapabilityFacts,
    resource?: TransmissionBackdropResourceFacts,
  ): TransmissionAdmissionResult {
    const verdict = evaluateTransmissionCapability(facts);
    this.capability = verdict;
    if (!verdict.ok) {
      const compatible =
        this.lastKnownGood &&
        sameDemand(this.demand, demand) &&
        resourceCompatible(this.resource, resource);
      if (!compatible && this.lastKnownGood) {
        this.resource = undefined;
        this.lastKnownGood = false;
      }
      this.lifecycle = compatible ? 'resident' : 'failed';
      this.recovery = compatible ? 'compatible-lkg' : 'rebuild-required';
      return {
        ok: false,
        published: false,
        generation: this.generation,
        demand: this.demand,
        missing: verdict.missing,
      };
    }
    this.generation += 1;
    this.demand = demand;
    this.resource = resource === undefined ? undefined : cloneResource(resource);
    this.lastKnownGood = demand.activeCount > 0 && resource !== undefined;
    this.lifecycle = demand.activeCount > 0 ? 'resident' : 'inactive';
    this.recovery = this.generation === 1 ? 'idle' : 'recovered';
    return { ok: true, published: true, generation: this.generation, demand };
  }

  inspect(): { readonly generation: number; readonly demand: TransmissionDemand } {
    return { generation: this.generation, demand: this.demand };
  }

  markDeviceLost(): void {
    this.resource = undefined;
    this.lastKnownGood = false;
    this.lifecycle = this.demand.activeCount > 0 ? 'device-lost' : 'inactive';
    this.recovery = this.demand.activeCount > 0 ? 'rebuild-required' : 'idle';
  }

  markRecoveryStarted(): void {
    this.resource = undefined;
    this.lastKnownGood = false;
    this.lifecycle = this.demand.activeCount > 0 ? 'recovering' : 'inactive';
    this.recovery = this.demand.activeCount > 0 ? 'rebuild-required' : 'idle';
  }

  inspectLifecycle(): TransmissionCandidateAdmissionInspection {
    return {
      generation: this.generation,
      demand: { ...this.demand },
      capability: this.capability.ok
        ? { ok: true, missing: [] }
        : { ok: false, missing: [...this.capability.missing] },
      lifecycle: this.lifecycle,
      lastKnownGood: this.lastKnownGood,
      recovery: this.recovery,
      ...(this.resource === undefined ? {} : { resource: cloneResource(this.resource) }),
    };
  }
}

export interface TransmissionBackdropGraphInput<
  Frame extends BackdropRenderPipelineFrame = BackdropRenderPipelineFrame,
> {
  readonly name?: string;
  readonly graph: BackdropRenderGraphBuilder<Frame>;
  /** The resolved single-sample source; MSAA source is never copied directly. */
  readonly source: BackdropRenderPipelineTarget;
  readonly demand: TransmissionDemand;
  readonly copySize: { readonly width: number; readonly height: number };
  /** Graph surface extent; the backdrop and its rough-mip scratch derive their levels from it. */
  readonly surfaceSize: { readonly width: number; readonly height: number };
  readonly encodeRoughMip?: TransmissionBackdropMipEncoder<Frame> | undefined;
  readonly includeConsumerPasses?: boolean;
}

export interface TransmissionBackdropMipEncoderContext<
  Frame extends BackdropRenderPipelineFrame = BackdropRenderPipelineFrame,
> {
  readonly pass: RhiRenderPassEncoder;
  readonly frame: Frame;
  readonly resources: BackdropGraphResourceResolver;
  readonly source: BackdropGraphTextureView;
  readonly destination: BackdropGraphTextureView;
  readonly format: TextureFormat;
  readonly level: number;
}

export type TransmissionBackdropMipEncoder<
  Frame extends BackdropRenderPipelineFrame = BackdropRenderPipelineFrame,
> = (context: TransmissionBackdropMipEncoderContext<Frame>) => void;

function roughMipEncoderMissing(): BackdropGraphError {
  return new BackdropGraphError({
    code: 'resource-descriptor-invalid',
    expected: 'rough transmission mip generation to use the existing fullscreen/downsample owner',
    hint: 'provide encodeRoughMip from the renderer-owned downsample path before enabling rough transmission',
    detail: {
      resourceLabel: 'transmission-backdrop',
      field: 'roughMipEncoder',
      expected: 'renderer-owned fullscreen/downsample encoder',
      actual: 'missing',
    },
  });
}

export interface TransmissionBackdropGraph {
  readonly topology: TransmissionBackdropTopology;
  readonly backdrop: BackdropRenderPipelineTarget | undefined;
  readonly mipViews: readonly BackdropGraphTextureView[];
}

/**
 * Adds the private backdrop and its ordered consumers to the caller's graph.
 * The returned target stays inside the Standard pipeline owner; no public
 * render-target or per-object copy is created.
 */
export function addTransmissionBackdropPasses<
  Frame extends BackdropRenderPipelineFrame = BackdropRenderPipelineFrame,
>(
  input: TransmissionBackdropGraphInput<Frame>,
): Result<TransmissionBackdropGraph, BackdropGraphError> {
  const topology = resolveTransmissionBackdropTopology({
    demand: input.demand,
    sourceSampleCount: input.source.sampleCount,
  });
  if (!topology.active) {
    return ok({ topology, backdrop: undefined, mipViews: [] });
  }

  if (topology.mipCount > 0 && input.encodeRoughMip === undefined) {
    return err(roughMipEncoderMissing());
  }

  const label = input.name ?? 'transmission-backdrop';
  const mipLevelCount = topology.mipCount === 0 ? 1 : numMipLevels(input.copySize);
  const backdrop = createRenderPipelineTarget(input.graph, label, {
    format: input.source.format,
    size: input.surfaceSize,
    sampleCount: 1,
    mipLevelCount,
  });
  if (!backdrop.ok) return backdrop;
  const mip0 = input.graph.view(backdrop.value.texture, {
    label: `${label}.mip-0`,
    baseMipLevel: 0,
    mipLevelCount: 1,
  });
  if (!mip0.ok) return mip0;
  const mipViews: BackdropGraphTextureView[] = [mip0.value];
  for (let level = 1; level < mipLevelCount; level += 1) {
    const mip = input.graph.view(backdrop.value.texture, {
      label: `${label}.mip-${level}`,
      baseMipLevel: level,
      mipLevelCount: 1,
    });
    if (!mip.ok) return mip;
    mipViews.push(mip.value);
  }

  const copy = input.graph.addCopyPass(`${label}-copy`, {
    accesses: [
      { resource: input.source.view, usage: 'copy-src' },
      { resource: mip0.value, usage: 'copy-dst' },
    ],
    encodeDirect: (encoder, _graphframe, resources) => {
      const source = resources.texture(input.source.texture);
      const target = resources.texture(backdrop.value.texture);
      if (!source.ok) throw source.error;
      if (!target.ok) throw target.error;
      encoder.copyTextureToTexture(
        { texture: source.value, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        { texture: target.value, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        { ...input.copySize, depthOrArrayLayers: 1 },
      );
    },
  });
  if (!copy.ok) return copy;

  if (topology.mipCount > 0) {
    const encodeRoughMip = input.encodeRoughMip;
    if (encodeRoughMip === undefined) return err(roughMipEncoderMissing());
    const levelSize = (level: number) => ({
      width: mipDimension(input.surfaceSize.width, level),
      height: mipDimension(input.surfaceSize.height, level),
    });
    const scratch = input.graph.createTexture(`${label}-scratch`, {
      format: backdrop.value.format,
      size: levelSize(1),
      sampleCount: 1,
      mipLevelCount: mipLevelCount - 1,
    });
    if (!scratch.ok) return scratch;
    for (let level = 1; level < mipViews.length; level += 1) {
      const source = mipViews[level - 1];
      const destination = mipViews[level];
      if (source === undefined || destination === undefined) {
        return err(
          new BackdropGraphError({
            code: 'resource-descriptor-invalid',
            expected: 'every rough transmission mip level to have a graph view',
            hint: 'rebuild the backdrop mip chain before adding its raster passes',
            detail: {
              resourceLabel: label,
              field: 'mipViews',
              expected: `mip views for level ${level - 1} and ${level}`,
              actual: 'missing',
            },
          }),
        );
      }
      const scratchView = input.graph.view(scratch.value, {
        label: `${label}-scratch.mip-${level - 1}`,
        baseMipLevel: level - 1,
        mipLevelCount: 1,
      });
      if (!scratchView.ok) return scratchView;
      const mip = input.graph.addRasterPass(
        level === 1 ? `${label}-mip` : `${label}-mip-${level}`,
        {
          accesses: [
            { resource: source, usage: 'sampled-read' },
            { resource: scratchView.value, usage: 'color-attachment' },
          ] satisfies BackdropGraphAccess[],
          colorAttachments: [
            {
              view: scratchView.value,
              clearValue: { r: 0, g: 0, b: 0, a: 1 },
              loadOp: 'clear',
              storeOp: 'store',
            },
          ],
          encodeDirect: (pass, frame, resources) =>
            encodeRoughMip({
              pass,
              frame,
              resources,
              source,
              destination: scratchView.value,
              format: backdrop.value.format,
              level,
            }),
        },
      );
      if (!mip.ok) return mip;
      const copied = input.graph.addCopyPass(`${label}-mip-copy-${level}`, {
        accesses: [
          { resource: scratchView.value, usage: 'copy-src' },
          { resource: destination, usage: 'copy-dst' },
        ],
        encodeDirect: (encoder, _graphframe, resources) => {
          const from = resources.texture(scratch.value);
          const to = resources.texture(backdrop.value.texture);
          if (!from.ok) throw from.error;
          if (!to.ok) throw to.error;
          encoder.copyTextureToTexture(
            { texture: from.value, mipLevel: level - 1, origin: { x: 0, y: 0, z: 0 } },
            { texture: to.value, mipLevel: level, origin: { x: 0, y: 0, z: 0 } },
            { ...levelSize(level), depthOrArrayLayers: 1 },
          );
        },
      });
      if (!copied.ok) return copied;
    }
  }

  if (input.includeConsumerPasses !== false) {
    const transmission = input.graph.addRasterPass('transmission-forward', {
      accesses: [
        { resource: mip0.value, usage: 'sampled-read' },
        { resource: input.source.view, usage: 'color-attachment' },
      ],
      colorAttachments: [{ view: input.source.view, loadOp: 'load', storeOp: 'store' }],
      encodeDirect: () => undefined,
    });
    if (!transmission.ok) return transmission;

    for (const name of ['transparent', 'temporal'] as const) {
      const pass = input.graph.addRasterPass(name, {
        accesses: [{ resource: input.source.view, usage: 'color-attachment' }],
        colorAttachments: [{ view: input.source.view, loadOp: 'load', storeOp: 'store' }],
        encodeDirect: () => undefined,
      });
      if (!pass.ok) return pass;
    }
  }

  return ok({ topology, backdrop: backdrop.value, mipViews });
}
