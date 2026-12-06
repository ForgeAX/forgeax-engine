import type {
  BindGroup,
  BindGroupLayout,
  Buffer,
  ComputePipeline,
  PipelineLayout,
  RhiBindingResource,
  RhiComputePassEncoder,
  RhiComputePipelineOps,
  RhiDevice,
  Sampler,
  ShaderModule,
  TextureView,
} from '@forgeax/engine-rhi';
import { PipelineRecipeState } from '@forgeax/engine-rhi';
import {
  type BindGroupLayoutDescriptor,
  err,
  isDeepFrozenJson,
  ok,
  type Result,
  type ShaderEntryPointReads,
  ShaderSource,
  shaderSourceDescriptor,
} from '@forgeax/engine-types';
import { DeviceScope } from '../device/device-scope';
import {
  type RenderError,
  type RenderFeaturePreparationFailedDetail,
  RenderFeaturePreparationFailedError,
} from '../errors/render';
import { GPU_SHADER_STAGE_COMPUTE } from '../gpu-stage';
import type { GraphBufferAccess, GraphTextureAccess } from '../graph-types';
import { sameValue } from '../same-value';

type PipelineBuilderShaderModuleFactory = {
  createShaderModule(desc: {
    readonly label?: string | undefined;
    readonly code: string;
  }): Result<ShaderModule, import('@forgeax/engine-rhi').RhiError>;
  isPending?(error: unknown): boolean;
};

import {
  isSceneDataTarget,
  type SceneDataTarget,
  sceneDataTargetOwner,
} from '../temporal/scene-data';
import {
  allocateFeatureTexture,
  featureTextureUsage,
  type OwnedFeatureTexture,
  type RenderFeatureSamplerDescriptor,
  type RenderFeatureTextureDescriptor,
} from './feature-texture';
import {
  isRenderFeatureTextureSource,
  type RenderFeatureTextureSource,
} from './feature-texture-source';
import { featureResourceKey } from './frame-plan';
import type {
  RenderFeaturePassDeclaration,
  RenderFeaturePlan,
  RenderFeatureResourceDeclaration,
  RenderFeatureWork,
  RenderFeatureWorkScope,
} from './plan';
import type { RenderFeatureTargetHandle } from './targets';
import type { RenderFeatureTextureReference } from './texture-source';
import type { RenderFeatureGpuBufferInitialization, RenderFeatureShaderModuleMode } from './types';

/** A graph target that can be late-bound at encode time. */
export type RenderFeatureComputeTarget =
  | string
  | RenderFeatureTargetHandle
  | SceneDataTarget
  | RenderFeatureTextureReference;

declare const RenderFeatureGpuProgramBrand: unique symbol;
export interface RenderFeatureGpuProgramRef {
  readonly [RenderFeatureGpuProgramBrand]: void;
  readonly generation: number;
}

declare const RenderFeatureGpuBufferBrand: unique symbol;
export interface RenderFeatureGpuBufferRef {
  readonly [RenderFeatureGpuBufferBrand]: void;
  readonly name: string;
  readonly generation: number;
}

declare const RenderFeatureGpuTextureViewBrand: unique symbol;
export interface RenderFeatureGpuTextureViewRef {
  readonly [RenderFeatureGpuTextureViewBrand]: void;
  readonly name: string;
  readonly generation: number;
}

declare const RenderFeatureGpuSamplerBrand: unique symbol;
export interface RenderFeatureGpuSamplerRef {
  readonly [RenderFeatureGpuSamplerBrand]: void;
  readonly name: string;
  readonly generation: number;
}

export type RenderFeatureGpuPreparedResourceRef =
  | { readonly kind: 'buffer'; readonly reference: RenderFeatureGpuBufferRef }
  | { readonly kind: 'texture-view'; readonly reference: RenderFeatureGpuTextureViewRef }
  | { readonly kind: 'sampler'; readonly reference: RenderFeatureGpuSamplerRef };

declare const RenderFeatureGpuBindingsBrand: unique symbol;
export interface RenderFeatureGpuBindingsRef {
  readonly [RenderFeatureGpuBindingsBrand]: void;
  readonly generation: number;
}

export type RenderFeatureGpuBufferUsage = keyof typeof BUFFER_USAGE;

export interface RenderFeatureGpuProgramDescriptor {
  readonly wgsl: string | ShaderSource;
  readonly entryPoints: readonly string[];
  readonly bindings?: readonly BindGroupLayoutDescriptor[];
  /** Cooked reads for the selected entry points. Entries sharing a recipe must share a layout. */
  readonly entryPointReads?: readonly ShaderEntryPointReads[];
}

export interface RenderFeatureGpuBufferDescriptor {
  /** Replace storage transactionally when its committed content identity changes. */
  readonly allocationKey?: string;
  readonly size: number;
  readonly usage: readonly RenderFeatureGpuBufferUsage[];
  readonly data?: ArrayBufferView;
  readonly initialization?: RenderFeatureGpuBufferInitialization;
  /** Ordered writes to disjoint or deliberately overlapping buffer ranges. */
  readonly uploads?: readonly { readonly offset: number; readonly data: ArrayBufferView }[];
}

export interface RenderFeatureGpuBindingsDescriptor {
  readonly program: RenderFeatureGpuProgramRef;
  readonly entries: readonly (
    | {
        readonly binding: number;
        readonly buffer: RenderFeatureGpuBufferRef;
        readonly offset?: number;
        readonly size?: number;
      }
    | {
        readonly binding: number;
        readonly resource: RenderFeatureGpuPreparedResourceRef;
        readonly offset?: number;
        readonly size?: number;
      }
  )[];
}

export interface RenderFeatureGpuPrepare {
  prepareFeatureTextureReference(
    name: string,
    source: RenderFeatureTextureSource,
  ): Result<RenderFeatureGpuTextureViewRef, RenderError>;
  prepareOwnedTexture(
    name: string,
    descriptor: RenderFeatureTextureDescriptor,
  ): Result<RenderFeatureGpuTextureViewRef, RenderError>;
  prepareOwnedSampler(
    name: string,
    descriptor: RenderFeatureSamplerDescriptor,
  ): Result<RenderFeatureGpuSamplerRef, RenderError>;
  prepareTextureAlias(
    name: string,
    source: RenderFeatureGpuTextureViewRef,
  ): Result<RenderFeatureGpuTextureViewRef, RenderError>;
  retainBindings(references: readonly RenderFeatureGpuBindingsRef[]): Result<void, RenderError>;
  prepareProgram(
    name: string,
    descriptor: RenderFeatureGpuProgramDescriptor,
    waitForCompletion?: boolean,
  ): Result<RenderFeatureGpuProgramRef, RenderError>;
  prepareBuffer(
    name: string,
    descriptor: RenderFeatureGpuBufferDescriptor,
  ): Result<RenderFeatureGpuBufferRef, RenderError>;
  /** Adopt a provider-owned resident buffer without taking destruction ownership. */
  prepareBufferResource(
    name: string,
    resource: Buffer,
    descriptor: Pick<RenderFeatureGpuBufferDescriptor, 'size' | 'usage'>,
  ): Result<RenderFeatureGpuBufferRef, RenderError>;
  prepareTextureView(
    name: string,
    resource: TextureView | undefined,
    logicalTarget?: RenderFeatureComputeTarget,
    acquireResidencyLease?: () => PreparedGraphicsResourceLease,
  ): Result<RenderFeatureGpuTextureViewRef, RenderError>;
  prepareSampler(name: string, resource: Sampler): Result<RenderFeatureGpuSamplerRef, RenderError>;
  prepareBindings(
    name: string,
    descriptor: RenderFeatureGpuBindingsDescriptor,
  ): Result<RenderFeatureGpuBindingsRef, RenderError>;
}

interface RenderFeatureGpuDispatchBase {
  readonly entryPoint: string;
  readonly bindings?: RenderFeatureGpuBindingsRef;
}

export type RenderFeatureGpuDispatch = RenderFeatureGpuDispatchBase &
  (
    | {
        readonly workgroups: readonly [number, number?, number?];
        readonly indirect?: never;
      }
    | {
        readonly workgroups?: never;
        readonly indirect: {
          readonly buffer: RenderFeatureGpuBufferRef;
          readonly offset: number;
        };
      }
  );

/** Direct counts are unsigned frame data; omitted Y/Z axes default to one. */
export function validRenderFeatureWorkgroups(
  workgroups: readonly (number | undefined)[],
  limit = 0xffff_ffff,
): boolean {
  if (!Array.isArray(workgroups) || workgroups.length < 1 || workgroups.length > 3) return false;
  const maximum = Math.min(limit, 0xffff_ffff);
  for (let axis = 0; axis < workgroups.length; axis += 1) {
    const count = workgroups[axis];
    if (axis !== 0 && count === undefined) continue;
    if (count === undefined || !Number.isInteger(count) || count < 0 || count > maximum)
      return false;
  }
  return true;
}

export interface RenderFeatureGpuComputePassDescriptor {
  readonly program: RenderFeatureGpuProgramRef;
  readonly bindings: RenderFeatureGpuBindingsRef;
  readonly dispatches: readonly RenderFeatureGpuDispatch[];
}

export interface RenderFeatureResolvedGpuComputePass {
  readonly textures?: readonly {
    readonly name: string;
    readonly owned: OwnedFeatureTexture;
    readonly access: GraphTextureAccess;
  }[];
  readonly sampledTargets?: readonly RenderFeatureComputeTarget[];
  readonly storageTargets?: readonly RenderFeatureComputeTarget[];
  readonly buffers: readonly {
    readonly name: string;
    readonly buffer: Buffer;
    readonly size: number;
    readonly physicalUsage: number;
    readonly access: GraphBufferAccess;
  }[];
  readonly dispatches: readonly (
    | {
        readonly pipeline: ComputePipeline;
        readonly bindGroup: BindGroup;
        readonly resolveBindGroup?: (
          resolve: (target: RenderFeatureComputeTarget) => TextureView,
        ) => BindGroup;
        readonly workgroups: readonly [number, number, number];
      }
    | {
        readonly pipeline: ComputePipeline;
        readonly bindGroup: BindGroup;
        readonly resolveBindGroup?: (
          resolve: (target: RenderFeatureComputeTarget) => TextureView,
        ) => BindGroup;
        readonly indirectBuffer: Buffer;
        readonly indirectOffset: number;
      }
  )[];
}

export interface RenderFeatureResolvedGpuBuffer {
  readonly buffer: Buffer;
  readonly size: number;
  readonly physicalUsage: number;
}

export function encodeRenderFeatureGpuComputePass(
  pass: RhiComputePassEncoder,
  work: RenderFeatureResolvedGpuComputePass,
  resolveTarget?: (target: RenderFeatureComputeTarget) => TextureView,
): void {
  // A compute pass keeps its pipeline and bind groups across dispatches, so
  // consecutive dispatches that share them skip the redundant set calls.
  let pipeline: ComputePipeline | undefined;
  let bindGroup: BindGroup | undefined;
  for (const dispatch of work.dispatches) {
    if (dispatch.pipeline !== pipeline) {
      pass.setPipeline(dispatch.pipeline);
      pipeline = dispatch.pipeline;
    }
    if (dispatch.resolveBindGroup !== undefined && resolveTarget === undefined) {
      throw new Error('Graph texture resolver required for sampled compute work');
    }
    const group =
      dispatch.resolveBindGroup !== undefined && resolveTarget !== undefined
        ? dispatch.resolveBindGroup(resolveTarget)
        : dispatch.bindGroup;
    if (group !== bindGroup) {
      pass.setBindGroup(0, group);
      bindGroup = group;
    }
    if ('workgroups' in dispatch) pass.dispatchWorkgroups(...dispatch.workgroups);
    else pass.dispatchWorkgroupsIndirect(dispatch.indirectBuffer, dispatch.indirectOffset);
  }
}

type NamedBindingEntries = Extract<
  RenderFeatureResourceDeclaration,
  { readonly kind: 'compute-bindings' }
>['entries'];

interface NamedBindingResources {
  readonly buffers: ReadonlyMap<string, RenderFeatureGpuBufferRef>;
  readonly resources: ReadonlyMap<string, RenderFeatureGpuPreparedResourceRef>;
}

declare const RenderFeatureGpuResourceDomainBrand: unique symbol;
export interface RenderFeatureGpuResourceDomain {
  readonly [RenderFeatureGpuResourceDomainBrand]: void;
}

export interface RenderFeatureGpuPrepareSession extends RenderFeatureGpuPrepare {
  readMappedBuffer(name: string): Promise<Result<Uint8Array, RenderError>>;
  resolveOwnedTexture(name: string): { view: TextureView; owned: OwnedFeatureTexture } | undefined;
  resolveTextureCube(name: string): TextureView | undefined;
  resolveTexture(name: string): TextureView | undefined;
  resolveNamedBuffer(name: string): RenderFeatureResolvedGpuBuffer | undefined;
  /** Programs must pass current preparation before a captured domain is retained. */
  captureResourceDomain(input: {
    readonly programs: readonly RenderFeatureGpuProgramRef[];
    readonly buffers: readonly RenderFeatureGpuBufferRef[];
    readonly bindings: readonly RenderFeatureGpuBindingsRef[];
  }): Result<RenderFeatureGpuResourceDomain, RenderError>;
  retainResourceDomain(domain: RenderFeatureGpuResourceDomain): Result<boolean, RenderError>;
  writeBuffer(
    reference: RenderFeatureGpuBufferRef,
    offset: number,
    data: ArrayBufferView,
  ): Result<void, RenderError>;
  /** Host-private native work resolves names inside the existing validation walk. */
  prepareNamedBindings(
    name: string,
    descriptor: {
      readonly program: RenderFeatureGpuProgramRef;
      readonly entries: NamedBindingEntries;
    },
    resources: NamedBindingResources,
  ): Result<RenderFeatureGpuBindingsRef, RenderError>;
  beginFrame(): void;
  readonly changedResourceNames: ReadonlySet<string>;
  retainResources(matches: (name: string) => boolean): void;
  resolveComputePass(
    featureIdentity: string,
    descriptor: RenderFeatureGpuComputePassDescriptor,
  ): Result<RenderFeatureResolvedGpuComputePass, RenderError>;
  resolveBuffer(reference: RenderFeatureGpuBufferRef): RenderFeatureResolvedGpuBuffer | undefined;
  commitFrame(): readonly PreparedGraphicsResourceLease[];
  abortFrame(): Result<void, RenderError>;
  dispose(): Result<void, RenderError>;
}

export interface PreparedGraphicsResourceLease {
  release(evict?: boolean): Result<void, RenderError>;
}

const NO_RESOURCE_LEASES: readonly PreparedGraphicsResourceLease[] = Object.freeze([]);

interface ProgramLayouts {
  readonly reflected: BindGroupLayoutDescriptor | undefined;
  readonly bindGroupLayout?: BindGroupLayout | undefined;
  readonly pipelineLayout: 'auto' | PipelineLayout;
}

interface PreparingProgram extends Pick<ProgramLayouts, 'reflected' | 'bindGroupLayout'> {
  readonly module: ShaderModule;
  readonly pipelines: Map<string, ComputePipeline>;
  pending: number;
  error?: RenderError;
}

interface ProgramItem extends FrameResource {
  readonly completionQualified: boolean;
  /** Detached descriptor used for exact warm-frame equality checks. */
  readonly descriptor: RenderFeatureGpuProgramDescriptor;
  readonly reference: RenderFeatureGpuProgramRef;
  readonly module: ShaderModule;
  readonly pipelines: ReadonlyMap<string, ComputePipeline>;
  readonly bindGroupLayout?: BindGroupLayout;
  readonly bindingLayouts: ReadonlyMap<
    number,
    { readonly type: GPUBufferBindingType; readonly minBindingSize: number }
  >;
  readonly textureBindings: ReadonlyMap<
    number,
    'sampled' | 'storage-write' | 'storage-read' | 'storage-read-write'
  >;
}

interface BufferItem extends FrameResource {
  readonly allocationKey?: string;
  /** Unaligned size the owned buffer was declared with. */
  readonly requestedSize: number;
  readonly reference: RenderFeatureGpuBufferRef;
  readonly buffer: Buffer;
  readonly size: number;
  readonly physicalUsage: number;
  readonly owned: boolean;
  initializedContent?: Readonly<{ readonly version: string; readonly byteLength: number }>;
}

interface TextureViewItem extends FrameResource {
  readonly owned?: OwnedFeatureTexture;
  readonly borrowed?: OwnedFeatureTexture;
  readonly source?: RenderFeatureTextureSource;
  readonly aliasOf?: TextureViewItem;
  readonly logicalTarget?: RenderFeatureComputeTarget;
  readonly resource: TextureView | undefined;
  readonly reference: RenderFeatureGpuTextureViewRef;
  readonly residencyLease?: PreparedGraphicsResourceLease;
}

interface SamplerItem extends FrameResource {
  readonly descriptorKey?: string;
  readonly resource: Sampler;
  readonly reference: RenderFeatureGpuSamplerRef;
}

interface BindingResourceItem {
  readonly binding: number;
  readonly offset?: number;
  readonly size?: number;
  readonly resource?: RhiBindingResource;
  readonly buffer?: BufferItem;
  readonly textureView?: TextureViewItem;
  readonly sampler?: SamplerItem;
}

interface BindingsItem extends FrameResource {
  readonly reference: RenderFeatureGpuBindingsRef;
  readonly program: ProgramItem;
  readonly entries: readonly BindingResourceItem[];
  readonly buffers: readonly { readonly binding: number; readonly item: BufferItem }[];
  readonly bindGroup: BindGroup;
}

/**
 * VFX fixed-tick queues can briefly shrink when the host consumes one tick
 * earlier than the next one is published. Keep those named allocations warm
 * for a bounded window so a q-slot oscillation does not create/destroy a GPU
 * buffer on every frame. The parking policy is deliberately scoped to the
 * native VFX feature; generic feature resources retain the old immediate
 * retirement contract until they publish the same lifetime proof.
 */
const VFX_PARKED_RESOURCE_FRAME_LIMIT = 8;
const VFX_PARKED_RESOURCE_LIMIT = 256;
const COMPILED_PROGRAM_CACHE_LIMIT = 64;

const BUFFER_USAGE = {
  storage: 0x0080,
  uniform: 0x0040,
  indirect: 0x0100,
  vertex: 0x0020,
  index: 0x0010,
  'copy-src': 0x0004,
  'map-read': 0x0001,
} as const;
const COPY_DST = 0x0008;

function alignedSize(size: number): number {
  return Math.max(4, Math.ceil(size / 4) * 4);
}

function invalidBufferDescriptor(
  descriptor: Pick<RenderFeatureGpuBufferDescriptor, 'size' | 'usage'>,
): boolean {
  return (
    !Number.isSafeInteger(descriptor.size) ||
    descriptor.size <= 0 ||
    !Number.isSafeInteger(alignedSize(descriptor.size)) ||
    descriptor.usage.length === 0 ||
    descriptor.usage.some((role) => !Object.hasOwn(BUFFER_USAGE, role)) ||
    (descriptor.usage.includes('map-read') && descriptor.usage.length !== 1)
  );
}

function graphAccess(type: GPUBufferBindingType): GraphBufferAccess {
  switch (type) {
    case 'uniform':
      return 'uniform-read';
    case 'read-only-storage':
      return 'storage-read';
    case 'storage':
      return 'storage-read-write';
  }
}

function bytes(value: ArrayBufferView): Uint8Array {
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

function failure(
  featureIdentity: string,
  operation: string,
  kind: RenderFeaturePreparationFailedDetail['resourceKind'],
  name: string,
  reason: string,
  recovery: 'next-frame' | 'renderer-recover' = 'renderer-recover',
): RenderFeaturePreparationFailedError {
  return new RenderFeaturePreparationFailedError(
    featureIdentity,
    -1,
    operation,
    kind,
    name,
    reason,
    recovery,
  );
}

/** The owned buffer item when it was declared with this size and usage bit set. */
function ownedBufferMatching(
  item: BufferItem | undefined,
  requestedSize: number,
  physicalUsage: number,
  allocationKey?: string,
): BufferItem | undefined {
  return item?.owned === true &&
    item.requestedSize === requestedSize &&
    item.physicalUsage === physicalUsage &&
    item.allocationKey === allocationKey
    ? item
    : undefined;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const source = ownedProgramSources.get(value);
    return `{${Object.keys(value as Record<string, unknown>)
      // Descriptor keys are canonicalized by code unit, not locale.  These
      // descriptors are generated every frame; avoiding locale collation
      // keeps the stable spelling deterministic and removes a per-call
      // ICU-backed comparator from the prepared-resource hot path.
      .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
      .map(
        (key) =>
          `${key}:${stable(key === 'wgsl' && source !== undefined ? source.identity : (value as Record<string, unknown>)[key])}`,
      )
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

function stableTarget(value: unknown): string {
  return isSceneDataTarget(value)
    ? `${stable(value)}:${stable(sceneDataTargetOwner(value))}`
    : stable(value);
}

type ComputeAccessSummary = Omit<RenderFeatureResolvedGpuComputePass, 'dispatches'>;
/**
 * The graph accesses of one compute pass are a pure function of its program,
 * per-dispatch binding items and indirect buffer items (all immutable). The
 * last proven summary is kept on the pass's first binding item (one pass owner)
 * and reused while every item is identical.
 */
const computeAccessSummaries = new WeakMap<
  BindingsItem,
  {
    readonly program: ProgramItem;
    readonly bindings: readonly BindingsItem[];
    readonly indirect: readonly (BufferItem | undefined)[];
    readonly summary: ComputeAccessSummary;
  }
>();
function sameItems<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
  return true;
}
function computeAccessSummary(
  featureIdentity: string,
  program: ProgramItem,
  dispatchBindings: readonly BindingsItem[],
  indirectItems: readonly (BufferItem | undefined)[],
): Result<ComputeAccessSummary, RenderError> {
  const owner = dispatchBindings[0];
  const cached = owner === undefined ? undefined : computeAccessSummaries.get(owner);
  if (
    cached !== undefined &&
    cached.program === program &&
    sameItems(cached.bindings, dispatchBindings) &&
    sameItems(cached.indirect, indirectItems)
  )
    return ok(cached.summary);
  const resolvedBuffers = new Map<BufferItem, Set<GraphBufferAccess>>();
  for (const item of dispatchBindings) {
    if (item === undefined) continue;
    for (const entry of item.buffers) {
      const access = program.bindingLayouts.get(entry.binding);
      if (access === undefined) {
        return err(
          failure(
            featureIdentity,
            'resolve-gpu-compute',
            'bindings',
            item.name,
            `buffer-layout-unavailable:${entry.binding}`,
          ),
        );
      }
      const derived = graphAccess(access.type);
      const prior = resolvedBuffers.get(entry.item) ?? new Set<GraphBufferAccess>();
      if (prior.size > 0 && !prior.has(derived)) {
        if (prior.has('storage-read-write') || derived === 'storage-read-write') {
          resolvedBuffers.set(entry.item, new Set(['storage-read-write']));
          continue;
        }
        return err(
          failure(
            featureIdentity,
            'resolve-gpu-compute',
            'bindings',
            item.name,
            `buffer-access-conflict:${entry.binding}`,
          ),
        );
      }
      prior.add(derived);
      resolvedBuffers.set(entry.item, prior);
    }
  }
  for (const item of indirectItems) {
    if (item === undefined) continue;
    const accesses = resolvedBuffers.get(item) ?? new Set<GraphBufferAccess>();
    accesses.add('indirect-read');
    resolvedBuffers.set(item, accesses);
  }
  const { sampledTargets, storageTargets, textures } = computeTextureAccesses(
    program,
    dispatchBindings,
  );
  const summary: ComputeAccessSummary = Object.freeze({
    textures: Object.freeze(textures),
    sampledTargets: Object.freeze([...sampledTargets]),
    storageTargets: Object.freeze([...storageTargets]),
    buffers: Object.freeze(
      [...resolvedBuffers].flatMap(([item, accesses]) =>
        [...accesses].map((access) => ({
          name: item.name,
          buffer: item.buffer,
          size: item.size,
          physicalUsage: item.physicalUsage,
          access,
        })),
      ),
    ),
  });
  if (owner !== undefined)
    computeAccessSummaries.set(owner, {
      program,
      bindings: [...dispatchBindings],
      indirect: [...indirectItems],
      summary,
    });
  return ok(summary);
}

function cloneDescriptorValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return Object.freeze(value.map((child) => cloneDescriptorValue(child)));
  }
  if (value !== null && typeof value === 'object' && !ArrayBuffer.isView(value)) {
    return Object.freeze(
      Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, child]) => [
          key,
          cloneDescriptorValue(child),
        ]),
      ),
    );
  }
  if (ArrayBuffer.isView(value)) {
    const source = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return new Uint8Array(source);
  }
  return value;
}

function cloneProgramDescriptor(
  descriptor: RenderFeatureGpuProgramDescriptor,
): RenderFeatureGpuProgramDescriptor {
  if (isOwnedRenderFeatureProgramData(descriptor)) return descriptor;
  return cloneDescriptorValue(descriptor) as RenderFeatureGpuProgramDescriptor;
}

const ownedProgramData = new WeakSet<object>();
/** Whether a deep-frozen JSON tree holds a cooked program, scanned once per node. */
const frozenProgramScans = new WeakMap<object, boolean>();
const ownedProgramKeys = new WeakMap<object, string>();
const ownedProgramSources = new WeakMap<object, ShaderSource>();
const ownedProgramStates = new WeakMap<object, ReadonlyMap<string, PipelineRecipeState>>();

const PROGRAM_SOURCE_LIMIT = 128;
/**
 * One source per program text. Descriptors cooked separately from equal text
 * (one per effect asset, plus its batched form) then share one content identity
 * instead of hashing the same text again for every descriptor object.
 */
const programSources = new Map<string, ShaderSource>();
function programSource(text: string): ShaderSource {
  const prior = programSources.get(text);
  if (prior !== undefined) return prior;
  if (programSources.size >= PROGRAM_SOURCE_LIMIT) {
    for (const oldest of programSources.keys()) {
      programSources.delete(oldest);
      break;
    }
  }
  const source = new ShaderSource([text]);
  programSources.set(text, source);
  return source;
}

/** Detach cooked program data once; mutable declarations still use exact checks. */
export function ownRenderFeatureProgramData<T>(value: T): T {
  return ownRenderFeatureProgramDataWith(value);
}

/**
 * @internal Detach program data, substituting nodes for which `reuse` returns an
 * already owned, content-equal value. The caller proves that equality; every other
 * node is copied and frozen in one pass that also checks it is plain JSON data.
 */
export function ownRenderFeatureProgramDataWith<T>(
  value: T,
  reuse?: (node: object) => object | undefined,
): T {
  if (isOwnedRenderFeatureProgramData(value)) return value;
  const state = { plain: true };
  const owned = ownProgramNode(value, state, reuse) as T;
  if (state.plain && owned !== null && typeof owned === 'object') ownedProgramData.add(owned);
  return owned;
}

/**
 * One walk replaces the former clone + source plain-JSON walk + frozen-copy walk.
 * The copy keeps the former clone semantics exactly (enumerable string keys,
 * accessor values read once, views copied as bytes); any non-JSON trait only
 * clears `state.plain`, so such a copy is detached but never marked owned.
 * Owned subtrees and deep-frozen plain JSON subtrees are immutable and are
 * shared, not copied.
 */
function ownProgramNode(
  value: unknown,
  state: { plain: boolean },
  reuse: ((node: object) => object | undefined) | undefined,
): unknown {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type !== 'object') {
    if (type !== 'string' && type !== 'number' && type !== 'boolean') state.plain = false;
    return value;
  }
  const node = value as object;
  const sourceField = Object.getOwnPropertyDescriptor(node, 'wgsl');
  const entriesField = Object.getOwnPropertyDescriptor(node, 'entryPoints');
  const programNode =
    (typeof sourceField?.value === 'string' || ShaderSource.is(sourceField?.value)) &&
    Array.isArray(entriesField?.value);
  if (ownedProgramData.has(node)) return node;
  if (!containsProgram(node) && adoptsByIdentity(node)) return node;
  if (reuse !== undefined) {
    const substitute = reuse(node);
    if (substitute !== undefined && ownedProgramData.has(substitute)) return substitute;
  }
  if (ArrayBuffer.isView(node)) {
    state.plain = false;
    return new Uint8Array(new Uint8Array(node.buffer, node.byteOffset, node.byteLength));
  }
  const array = Array.isArray(node);
  if (!array) {
    const prototype = Object.getPrototypeOf(node);
    if (prototype !== Object.prototype && prototype !== null) state.plain = false;
  }
  const keys = Reflect.ownKeys(node);
  const out: Record<string, unknown> = array
    ? (new Array((node as unknown[]).length) as unknown as Record<string, unknown>)
    : {};
  copyProgramProperties(node, out, keys, state, reuse);
  if (programNode && state.plain) {
    const source = ShaderSource.is(out.wgsl) ? out.wgsl : programSource(out.wgsl as string);
    Object.defineProperty(out, 'wgsl', { enumerable: true, get: () => source.read() });
    ownedProgramSources.set(out, source);
    ownedProgramStates.set(
      out,
      new Map(
        (out.entryPoints as string[]).map((entryPoint) => [
          entryPoint,
          new PipelineRecipeState('compute', { compute: { entryPoint } }),
        ]),
      ),
    );
    ownedProgramKeys.set(out, stable(out));
    ownedProgramData.add(out);
  }
  return Object.freeze(out);
}

function copyProgramProperties(
  node: object,
  out: Record<string, unknown>,
  keys: readonly PropertyKey[],
  state: { plain: boolean },
  reuse: ((node: object) => object | undefined) | undefined,
): void {
  const array = Array.isArray(node);
  for (const key of keys) {
    if (typeof key !== 'string') {
      state.plain = false;
      continue;
    }
    if (array && key === 'length') continue;
    const descriptor = Object.getOwnPropertyDescriptor(node, key);
    if (descriptor === undefined) continue;
    if (descriptor.enumerable !== true) {
      state.plain = false;
      continue;
    }
    let child: unknown;
    if ('value' in descriptor) child = descriptor.value;
    else {
      state.plain = false;
      child = (node as Record<string, unknown>)[key];
    }
    const copied =
      key === 'wgsl' && ShaderSource.is(child) ? child : ownProgramNode(child, state, reuse);
    if (key === '__proto__')
      Object.defineProperty(out, key, {
        value: copied,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    else out[key] = copied;
  }
}

/**
 * Owned data is shared as is. A deep-frozen plain JSON subtree can no longer
 * change either, so owning it needs no copy: it is adopted by identity, and
 * large cooked facts (material ABIs the asset owner retains frozen) stay one
 * shared instance.
 */
function containsProgram(node: object): boolean {
  const known = frozenProgramScans.get(node);
  if (known !== undefined) return known;
  const source = Object.getOwnPropertyDescriptor(node, 'wgsl');
  const entries = Object.getOwnPropertyDescriptor(node, 'entryPoints');
  if (
    (typeof source?.value === 'string' || ShaderSource.is(source?.value)) &&
    Array.isArray(entries?.value)
  )
    return true;
  if (!isDeepFrozenJson(node)) return true;
  const found = Object.values(node).some(
    (value) => value !== null && typeof value === 'object' && containsProgram(value),
  );
  // Only a deep-frozen JSON tree can never change, so only its answer is permanent.
  frozenProgramScans.set(node, found);
  return found;
}

function adoptsByIdentity(node: object): boolean {
  if (ownedProgramData.has(node)) return true;
  if (!isDeepFrozenJson(node)) return false;
  ownedProgramData.add(node);
  return true;
}

export function isOwnedRenderFeatureProgramData(value: unknown): boolean {
  return value !== null && typeof value === 'object' && ownedProgramData.has(value);
}

declare const RenderFeatureNativePlanBrand: unique symbol;
export interface RenderFeatureNativePlanToken {
  readonly [RenderFeatureNativePlanBrand]: void;
}

export interface RenderFeatureNativePlanOwner {
  readonly transaction: object;
  readonly featureIdentity: string;
  readonly frameNumber: number;
  readonly generation: number;
  readonly views: readonly { readonly identity: string; readonly render: boolean }[];
}

export interface RenderFeatureNativeScopeWork {
  scope: RenderFeatureWorkScope;
  resources: RenderFeatureResourceDeclaration[];
  passes: RenderFeaturePassDeclaration[];
}

declare const RenderFeatureNativeResourceDomainBrand: unique symbol;
export interface RenderFeatureNativeResourceDomain {
  readonly [RenderFeatureNativeResourceDomainBrand]: void;
}

export interface RenderFeatureNativeResourceAdmission {
  program(
    scope: RenderFeatureWorkScope,
    name: string,
    descriptor: RenderFeatureGpuProgramDescriptor,
    waitForCompletion?: boolean,
  ): void;
  retain(scope: RenderFeatureWorkScope, domain: RenderFeatureNativeResourceDomain): boolean;
  admit(
    scope: RenderFeatureWorkScope,
    resources: readonly RenderFeatureResourceDeclaration[],
  ): RenderFeatureNativeResourceDomain;
  upload(scope: RenderFeatureWorkScope, name: string, offset: number, data: ArrayBufferView): void;
}

export interface RenderFeatureNativePlanBuilder {
  scope(scope: RenderFeatureWorkScope): RenderFeatureNativeScopeWork;
  readonly resourceAdmission?: RenderFeatureNativeResourceAdmission | undefined;
  finish(
    finalWork: readonly RenderFeatureWork[],
    sourceFeedback?: unknown,
    // The producer permits adjacent view raster draws to share their usage
    // scope; no storage/provider ordering barrier depends on the pass boundary.
    // Host still proves current non-writing pipeline state and actual readiness.
    options?: {
      readonly batchReadOnlyDepthRaster?: true;
      /** Readback requests belong to this exact Host publication, not a copied plan. */
      readonly readbacks?: RenderFeaturePlan['readbacks'];
    },
  ): RenderFeaturePlan;
}

interface NativePlanPublication extends RenderFeatureNativePlanOwner {
  readonly batchReadOnlyDepthRaster?: true;
  readonly work: readonly RenderFeatureWork[];
  readonly resourceAdmission?: RenderFeatureNativeResourceAdmission | undefined;
  consumed: boolean;
}

const nativePlanPublications = new WeakMap<object, NativePlanPublication>();

/**
 * @internal Host-bound creator of the primary private work, never an adapter for
 * borrowed declarations. Finish transfers the exact work; the creator must stop
 * mutating it. Only bounded owner facts are detached, never declaration trees.
 */
export function createRenderFeatureNativePlanBuilder(
  input: RenderFeatureNativePlanOwner,
  createResourceAdmission?: () => RenderFeatureNativeResourceAdmission,
): RenderFeatureNativePlanBuilder {
  const { transaction, featureIdentity, frameNumber, generation } = input;
  const views = input.views.map(({ identity, render }) => ({ identity, render }));
  const viewNames = new Set(views.map((view) => view.identity));
  if (viewNames.size !== views.length) throw new Error('Duplicate native plan view');
  let scopes: Map<string, RenderFeatureNativeScopeWork> | undefined;
  let closed = false;
  const scopeKey = (scope: RenderFeatureWorkScope): string => {
    if (scope === 'frame') return 'frame';
    if (scope === null || typeof scope !== 'object' || !viewNames.has(scope.view))
      throw new Error('Unknown native plan scope');
    return `view:${scope.view}`;
  };
  let resourceAdmission: RenderFeatureNativeResourceAdmission | undefined;
  let guardedAdmission: RenderFeatureNativeResourceAdmission | undefined;
  const admission = () => {
    if (guardedAdmission === undefined && createResourceAdmission !== undefined) {
      if (closed) throw new Error('Native plan builder is closed');
      resourceAdmission = createResourceAdmission();
      guardedAdmission = Object.fromEntries(
        Object.entries(resourceAdmission).map(([name, method]) => [
          name,
          (scope: RenderFeatureWorkScope, ...args: unknown[]) => {
            if (closed) throw new Error('Native plan builder is closed');
            scopeKey(scope);
            return (method as (scope: RenderFeatureWorkScope, ...args: unknown[]) => unknown)(
              scope,
              ...args,
            );
          },
        ]),
      ) as unknown as RenderFeatureNativeResourceAdmission;
    }
    return guardedAdmission;
  };
  return {
    get resourceAdmission() {
      return admission();
    },
    scope: (scope) => {
      if (closed) throw new Error('Native plan builder is closed');
      const key = scopeKey(scope);
      let work = scopes?.get(key);
      if (work === undefined) {
        work = {
          scope: scope === 'frame' ? 'frame' : { view: scope.view },
          resources: [],
          passes: [],
        };
        scopes ??= new Map();
        scopes.set(key, work);
      }
      return work;
    },
    finish: (finalWork, sourceFeedback, options) => {
      if (closed) throw new Error('Native plan builder is closed');
      closed = true;
      let admitted: Set<string> | undefined;
      for (const work of finalWork) {
        const key = scopeKey(work.scope);
        if (
          !scopes?.has(key) ||
          admitted?.has(key) === true ||
          !Array.isArray(work.resources) ||
          !Array.isArray(work.passes)
        )
          throw new Error('Native plan work must use each created scope at most once');
        admitted ??= new Set();
        admitted.add(key);
      }
      const native = {} as RenderFeatureNativePlanToken;
      const planned: RenderFeaturePlan = {
        work: [],
        native,
        ...(sourceFeedback === undefined ? {} : { sourceFeedback }),
        ...(options?.readbacks === undefined ? {} : { readbacks: options.readbacks }),
      };
      nativePlanPublications.set(planned, {
        transaction,
        featureIdentity,
        frameNumber,
        generation,
        views,
        ...(options?.batchReadOnlyDepthRaster === true ? { batchReadOnlyDepthRaster: true } : {}),
        work: finalWork,
        ...(resourceAdmission === undefined ? {} : { resourceAdmission }),
        consumed: false,
      });
      return planned;
    },
  };
}

/** @internal Match an issued wrapper without observing any borrowed properties. */
export function isRenderFeatureNativePlan(value: unknown): boolean {
  return value !== null && typeof value === 'object' && nativePlanPublications.has(value);
}

/** @internal The admission is recovered only from the consumed Host publication. */
export function renderFeatureNativeResourceAdmission(
  planned: object,
): RenderFeatureNativeResourceAdmission | undefined {
  const publication = nativePlanPublications.get(planned);
  return publication?.consumed === true ? publication.resourceAdmission : undefined;
}

/** @internal Producer permission only; current prepared pipeline authority still
 * proves read-only state and actual readiness before any pass is combined. */
export function renderFeatureNativeDepthBatchPermission(planned: object): boolean {
  const publication = nativePlanPublications.get(planned);
  return publication?.consumed === true && publication.batchReadOnlyDepthRaster === true;
}

/** @internal A successful Host consumption closes this exact publication. */
export function consumeRenderFeatureNativePlan(
  planned: unknown,
  expected: RenderFeatureNativePlanOwner,
): readonly RenderFeatureWork[] | undefined {
  if (planned === null || typeof planned !== 'object') return undefined;
  const publication = nativePlanPublications.get(planned);
  if (
    publication === undefined ||
    publication.consumed ||
    publication.transaction !== expected.transaction ||
    publication.featureIdentity !== expected.featureIdentity ||
    publication.frameNumber !== expected.frameNumber ||
    publication.generation !== expected.generation ||
    publication.views.length !== expected.views.length ||
    !publication.views.every(
      (view, index) =>
        view.identity === expected.views[index]?.identity &&
        view.render === expected.views[index]?.render,
    )
  )
    return undefined;
  publication.consumed = true;
  return publication.work;
}

function rhiReason(error: unknown): string {
  if (error === null || typeof error !== 'object') return String(error);
  const code = 'code' in error ? String(error.code) : 'webgpu-runtime-error';
  const hint =
    'hint' in error ? String(error.hint) : error instanceof Error ? error.message : String(error);
  const detail = 'detail' in error && error.detail !== undefined ? `:${stable(error.detail)}` : '';
  return `${code}:${hint}${detail}`;
}

interface FrameResource {
  readonly name: string;
  readonly reference: { readonly generation: number };
  touchedAt?: number;
  retiringAt?: number | undefined;
}

const NO_NEW_RESOURCES: readonly never[] = [];

type ParkedResource<T> = { readonly item: T; readonly frame: number };

/** Opaque refs live until their last graph retires. Active names change transactionally. */
class FrameResourceIndex<T extends FrameResource> {
  readonly named = new Map<string, T>();
  readonly refs = new Map<object, T>();
  private added: T[] = [];
  private readonly previous = new Map<string, T | undefined>();

  constructor(readonly parked?: Map<string, ParkedResource<T>>) {}

  current(name: string): T | undefined {
    return this.named.get(name) ?? this.parked?.get(name)?.item;
  }

  isCurrent(item: T, generation: number): boolean {
    return (
      item.reference.generation === generation &&
      this.refs.get(item.reference) === item &&
      this.current(item.name) === item
    );
  }

  private setName(item: T, candidate: boolean): void {
    const name = item.name;
    if (candidate) {
      if (!this.previous.has(name)) this.previous.set(name, this.named.get(name));
    } else {
      this.parked?.delete(name);
    }
    this.named.set(name, item);
  }

  activate(item: T, candidate: boolean): void {
    if (!this.named.has(item.name)) this.setName(item, candidate);
  }

  admit(item: T, candidate: boolean, changed: Set<string>): void {
    this.setName(item, candidate);
    this.refs.set(item.reference, item);
    if (candidate) this.added.push(item);
    changed.add(item.name);
  }

  rollback(): readonly T[] {
    for (const [name, old] of this.previous) {
      if (old === undefined) this.named.delete(name);
      else this.named.set(name, old);
    }
    if (this.previous.size) this.previous.clear();
    if (this.added.length === 0) return NO_NEW_RESOURCES;
    const added = this.added;
    for (const item of added) this.refs.delete(item.reference);
    this.added = [];
    return added;
  }

  commit(): void {
    // Candidate names shadow parked entries. Deferring eviction until acceptance
    // preserves both their contents and their age order across a rejected frame.
    if (this.parked?.size) for (const name of this.previous.keys()) this.parked.delete(name);
    this.clearJournal();
  }

  private clearJournal(): void {
    if (this.previous.size) this.previous.clear();
    if (this.added.length) this.added.length = 0;
  }

  dispose(): void {
    this.named.clear();
    this.refs.clear();
    this.parked?.clear();
    this.clearJournal();
  }
}

function createRenderFeatureGpuWorkSession(input: {
  readonly resolveFeatureTexture?: (
    source: RenderFeatureTextureSource,
  ) => { view: TextureView; owned: OwnedFeatureTexture } | undefined;
  readonly device: RhiDevice;
  readonly shaderModuleFactory: PipelineBuilderShaderModuleFactory;
  readonly generation: number;
  readonly featureIdentity: string;
}): RenderFeatureGpuPrepareSession {
  const deviceScope = DeviceScope.create(input.generation, `feature/${input.featureIdentity}`);
  const parkedPrograms = new Map<string, ParkedResource<ProgramItem>>();
  const programs = new FrameResourceIndex(parkedPrograms);
  // Program code/layout belongs to the device session; playback names own
  // separate references and buffers. Bound retention across idle generations.
  const compiledPrograms = new Map<string, ProgramItem>();
  let disposed = false;
  const preparingPrograms = new Map<string, PreparingProgram>();
  const parkedBuffers = new Map<string, ParkedResource<BufferItem>>();
  const buffers = new FrameResourceIndex(parkedBuffers);
  const textureViews = new FrameResourceIndex<TextureViewItem>();
  const samplers = new FrameResourceIndex<SamplerItem>();
  const parkedBindings = new Map<string, ParkedResource<BindingsItem>>();
  const bindings = new FrameResourceIndex(parkedBindings);
  let resourceDomains = new WeakMap<
    RenderFeatureGpuResourceDomain,
    {
      readonly programs: readonly ProgramItem[];
      readonly buffers: readonly BufferItem[];
      readonly bindings: readonly BindingsItem[];
      readonly textures: readonly TextureViewItem[];
      readonly samplers: readonly SamplerItem[];
    }
  >();
  const cubeViews = new WeakMap<OwnedFeatureTexture, TextureView>();
  const parksUntouched = input.featureIdentity === 'forgeax.vfx-render.gpu-particles';
  let frameSerial = 0;
  let touchEpoch = 0;
  let candidate = false;
  const indexes = [programs, buffers, bindings, textureViews, samplers];

  const changedResourceNames = new Set<string>();
  const destroyedBuffers = new WeakSet<Buffer>();
  const fail = (
    stage: string,
    kind: Parameters<typeof failure>[2],
    name: string,
    reason: string,
    recovery?: 'next-frame' | 'renderer-recover',
  ) => err(failure(input.featureIdentity, stage, kind, name, reason, recovery));
  const namedRef = <T>(name: string) => Object.freeze({ name, generation: input.generation }) as T;
  const admitNamed = <T extends FrameResource>(
    index: FrameResourceIndex<T>,
    item: T,
    touchItem: (value: T) => void = touch,
  ) => {
    index.admit(item, candidate, changedResourceNames);
    touchItem(item);
    return ok(item.reference);
  };
  const reuseTextureView = (prior: TextureViewItem) => {
    touchTextureView(prior);
    return ok(prior.reference) as Result<RenderFeatureGpuTextureViewRef, RenderError>;
  };
  const admitTextureView = (
    name: string,
    fields: Omit<TextureViewItem, 'name' | 'reference' | 'touchedAt' | 'retiringAt'>,
  ) =>
    admitNamed(
      textureViews,
      { name, reference: namedRef<RenderFeatureGpuTextureViewRef>(name), ...fields },
      touchTextureView,
    ) as Result<RenderFeatureGpuTextureViewRef, RenderError>;
  const hasResourceReferences = (): boolean => indexes.some((index) => index.refs.size !== 0);
  const mapping = new Map<Buffer, Promise<void>>();
  const destroyBuffers = (items: Iterable<BufferItem>): Result<void, RenderError> => {
    let first: RenderError | undefined;
    for (const item of items) {
      if (!item.owned || destroyedBuffers.has(item.buffer)) continue;
      const pending = mapping.get(item.buffer);
      if (pending) {
        void pending.then(() => destroyBuffers([item]));
        continue;
      }
      destroyedBuffers.add(item.buffer);
      const result = input.device.destroyBuffer(item.buffer);
      if (!result.ok && first === undefined)
        first = failure(
          input.featureIdentity,
          'retire-gpu-buffer',
          'vertex-data',
          item.name,
          result.error.code,
        );
    }
    return first === undefined ? ok(undefined) : err(first);
  };
  const destroyTextures = (items: Iterable<TextureViewItem>): Result<void, RenderError> => {
    let first: RenderError | undefined;
    for (const item of items) {
      if (!item.owned) continue;
      const result = item.owned.release();
      if (!result.ok && first === undefined)
        first = failure(
          input.featureIdentity,
          'retire-gpu-texture',
          'texture-view',
          item.name,
          result.error.code,
        );
    }
    return first === undefined ? ok(undefined) : err(first);
  };
  const abortFrame = (): Result<void, RenderError> => {
    if (!candidate) return ok(undefined);
    candidate = false;
    if (!hasResourceReferences()) return ok(undefined);
    programs.rollback();
    const createdBuffers = buffers.rollback();
    bindings.rollback();
    const createdViews = textureViews.rollback();
    samplers.rollback();
    const texturesDestroyed = destroyTextures(createdViews);
    const buffersDestroyed = destroyBuffers(createdBuffers);
    let firstError = !texturesDestroyed.ok
      ? texturesDestroyed.error
      : !buffersDestroyed.ok
        ? buffersDestroyed.error
        : undefined;
    for (const item of createdViews) {
      const result = item.residencyLease?.release(false);
      if (result !== undefined && !result.ok) firstError ??= result.error;
    }
    return firstError === undefined ? ok(undefined) : err(firstError);
  };

  // A parked bind group must not retain a borrowed view, sampler, or buffer
  // whose producer may replace the underlying handle while this feature is
  // dormant. Owned buffers are generation-local and can safely be revived.
  const canParkBinding = (item: BindingsItem): boolean =>
    item.entries.every(
      (entry) =>
        entry.textureView === undefined &&
        entry.sampler === undefined &&
        (entry.buffer === undefined || entry.buffer.owned),
    );

  const activateBindings = (item: BindingsItem): void => {
    bindings.activate(item, candidate);
    programs.activate(item.program, candidate);
    for (const entry of item.buffers) buffers.activate(entry.item, candidate);
  };

  const touch = (item: FrameResource): void => {
    if (item.retiringAt !== undefined) item.retiringAt = undefined;
    item.touchedAt = touchEpoch;
  };
  const touchTextureView = (item: TextureViewItem): void => {
    if (item.aliasOf) touchTextureView(item.aliasOf);
    touch(item);
  };
  const touchBindings = (item: BindingsItem): void => {
    // A binding's immutable closure is touched together, including domains.
    if (item.touchedAt === touchEpoch) return;
    touch(item);
    touch(item.program);
    for (const entry of item.entries) {
      if (entry.buffer !== undefined) touch(entry.buffer);
      if (entry.textureView !== undefined) touchTextureView(entry.textureView);
      if (entry.sampler !== undefined) touch(entry.sampler);
    }
  };

  const currentProgram = (item: ProgramItem) => programs.isCurrent(item, input.generation);
  const currentBuffer = (item: BufferItem) => buffers.isCurrent(item, input.generation);
  const currentTexture = (item: TextureViewItem): boolean => {
    if (!textureViews.isCurrent(item, input.generation)) return false;
    if (item.source) {
      const target = input.resolveFeatureTexture?.(item.source);
      return target?.owned === item.borrowed && target?.view === item.resource;
    }
    return !!item.owned || !!item.aliasOf?.owned;
  };
  const currentSampler = (item: SamplerItem) =>
    item.descriptorKey !== undefined && samplers.isCurrent(item, input.generation);
  const currentBindings = (item: BindingsItem) => bindings.isCurrent(item, input.generation);

  function reuseActiveProgram(
    name: string,
    descriptor: RenderFeatureGpuProgramDescriptor,
    complete: (item: ProgramItem) => boolean,
  ): RenderFeatureGpuProgramRef | undefined {
    const prior = programs.current(name);
    if (
      prior === undefined ||
      !complete(prior) ||
      !sameProgramDescriptor(prior.descriptor, descriptor)
    )
      return undefined;
    programs.activate(prior, candidate);
    touch(prior);
    return prior.reference;
  }

  function hasPendingProgramCapacity(): boolean {
    if (preparingPrograms.size < COMPILED_PROGRAM_CACHE_LIMIT) return true;
    // Reclaim settled work left by a previous plan while retaining in-flight compiles.
    for (const [key, state] of preparingPrograms) {
      if (state.pending !== 0) continue;
      preparingPrograms.delete(key);
      break;
    }
    return preparingPrograms.size < COMPILED_PROGRAM_CACHE_LIMIT;
  }

  const admitProgram = (item: ProgramItem) =>
    admitNamed(programs, item) as Result<RenderFeatureGpuProgramRef, RenderError>;

  const compileProgramEntries = (
    name: string,
    descriptor: RenderFeatureGpuProgramDescriptor,
    programKey: string,
    preparing: PreparingProgram | undefined,
    createAsync: RhiDevice['createComputePipelineAsync'],
    module: ShaderModule,
    { reflected, bindGroupLayout, pipelineLayout }: ProgramLayouts,
    preparationFailure: (
      reason: string,
      recovery?: 'next-frame' | 'renderer-recover',
    ) => RenderError,
  ): Result<Map<string, ComputePipeline>, RenderError> => {
    const pipelineMap = preparing?.pipelines ?? new Map<string, ComputePipeline>();
    if (preparing === undefined && createAsync !== undefined) {
      const state: PreparingProgram = {
        module,
        reflected,
        ...(bindGroupLayout === undefined ? {} : { bindGroupLayout }),
        pipelines: pipelineMap,
        pending: descriptor.entryPoints.length,
      };
      preparingPrograms.set(programKey, state);
      const settle = (entryPoint: string, result: Result<ComputePipeline, unknown>) => {
        if (disposed || preparingPrograms.get(programKey) !== state) return;
        if (result.ok) state.pipelines.set(entryPoint, result.value);
        else state.error ??= preparationFailure(rhiReason(result.error));
        state.pending--;
      };
      for (const entryPoint of descriptor.entryPoints) {
        try {
          const selected = selectProgramPipeline(
            input.device,
            descriptor,
            entryPoint,
            pipelineLayout,
            module,
            true,
          );
          const create = () =>
            createAsync.call(input.device, {
              label: `${name}.${entryPoint}`,
              layout: pipelineLayout,
              compute: { module: module, entryPoint },
            });
          const completion = completeProgramSelection(selected, create);
          // forgeax-async-whitelist: dom-native - observe actual backend compute compilation completion.
          if ('ok' in completion) settle(entryPoint, completion);
          else
            void completion.then(
              (result) => settle(entryPoint, result),
              (cause) => settle(entryPoint, err(cause)),
            );
        } catch (cause) {
          settle(entryPoint, err(cause));
        }
      }
      if (state.pending > 0)
        return err(preparationFailure('rhi-not-available:pipeline-pending', 'next-frame'));
      if (state.error !== undefined) return err(state.error);
    }
    if (preparing === undefined && createAsync === undefined)
      for (const entryPoint of descriptor.entryPoints) {
        const selected = selectProgramPipeline(
          input.device,
          descriptor,
          entryPoint,
          pipelineLayout,
          module,
          false,
        );
        const pipeline = immediateProgramSelection(selected, () =>
          input.device.createComputePipeline({
            label: `${name}.${entryPoint}`,
            layout: pipelineLayout,
            compute: { module: module, entryPoint },
          }),
        );
        if (!pipeline.ok) return err(preparationFailure(rhiReason(pipeline.error)));
        pipelineMap.set(entryPoint, pipeline.value);
      }
    return ok(pipelineMap);
  };

  const reuseCompiledProgram = (
    name: string,
    descriptor: RenderFeatureGpuProgramDescriptor,
    programKey: string,
    complete: (item: ProgramItem) => boolean,
  ): Result<RenderFeatureGpuProgramRef, RenderError> | undefined => {
    const compiled = compiledPrograms.get(programKey);
    if (compiled !== undefined && complete(compiled)) {
      compiledPrograms.delete(programKey);
      compiledPrograms.set(programKey, compiled);
      const item = {
        ...compiled,
        name,
        // Equivalent recipes share native programs, but an admitted immutable
        // alias keeps its own detached descriptor for the existing identity check.
        descriptor: isOwnedRenderFeatureProgramData(descriptor) ? descriptor : compiled.descriptor,
        reference: Object.freeze({ generation: input.generation }) as RenderFeatureGpuProgramRef,
      };
      return admitProgram(item);
    }
    return undefined;
  };

  const unavailableProgram = (
    preparing: PreparingProgram | undefined,
    asyncAvailable: boolean,
    preparationFailure: (reason: string, recovery: 'next-frame') => RenderError,
  ): RenderError | undefined => {
    if (preparing?.error !== undefined) return preparing.error;
    if (preparing !== undefined && preparing.pending > 0)
      return preparationFailure('rhi-not-available:pipeline-pending', 'next-frame');
    if (preparing === undefined && asyncAvailable && !hasPendingProgramCapacity())
      return preparationFailure('rhi-not-available:pipeline-pending', 'next-frame');
    return undefined;
  };

  const prepareProgram: RenderFeatureGpuPrepare['prepareProgram'] = (
    name,
    descriptor,
    waitForCompletion = false,
  ) => {
    const source = ownedProgramSources.get(descriptor);
    const createAsync = waitForCompletion ? input.device.createComputePipelineAsync : undefined;
    const complete = (item: ProgramItem) => createAsync === undefined || item.completionQualified;
    const active = reuseActiveProgram(name, descriptor, complete);
    if (active !== undefined) return ok(active);
    if (
      name.length === 0 ||
      (source?.length ?? descriptor.wgsl.length) === 0 ||
      descriptor.entryPoints.length === 0
    )
      return fail('prepare-gpu-program', 'pipeline', name, 'descriptor-invalid');
    const programKey = programDescriptorKey(descriptor);
    const alias = reuseCompiledProgram(name, descriptor, programKey, complete);
    if (alias !== undefined) return alias;
    const preparing = preparingPrograms.get(programKey);
    const preparationFailure = (
      reason: string,
      recovery: 'next-frame' | 'renderer-recover' = 'renderer-recover',
    ) => failure(input.featureIdentity, 'prepare-gpu-program', 'pipeline', name, reason, recovery);
    const blocked = unavailableProgram(preparing, createAsync !== undefined, preparationFailure);
    if (blocked !== undefined) return err(blocked);
    const module =
      preparing === undefined
        ? input.shaderModuleFactory.createShaderModule(
            source?.descriptor(name) ?? shaderSourceDescriptor(descriptor.wgsl, name),
          )
        : ok(preparing.module);
    if (!module.ok) {
      return err(
        preparationFailure(
          rhiReason(module.error),
          input.shaderModuleFactory.isPending?.(module.error) === true
            ? 'next-frame'
            : 'renderer-recover',
        ),
      );
    }
    const layouts = computeProgramLayouts(
      input.device,
      descriptor,
      name,
      preparing,
      preparationFailure,
    );
    if (!layouts.ok) return layouts;
    const { reflected, bindGroupLayout } = layouts.value;
    const compiledEntries = compileProgramEntries(
      name,
      descriptor,
      programKey,
      preparing,
      createAsync,
      module.value,
      layouts.value,
      preparationFailure,
    );
    if (!compiledEntries.ok) return compiledEntries;
    const pipelineMap = compiledEntries.value;
    preparingPrograms.delete(programKey);
    const reference = Object.freeze({ generation: input.generation }) as RenderFeatureGpuProgramRef;
    const { bindingLayouts, textureBindings } = programBindingTypes(reflected);
    const item = {
      name,
      completionQualified: preparing !== undefined || createAsync !== undefined,
      descriptor: cloneProgramDescriptor(descriptor),
      reference,
      module: module.value,
      pipelines: pipelineMap,
      bindingLayouts,
      textureBindings,
      ...(bindGroupLayout === undefined ? {} : { bindGroupLayout }),
    };

    compiledPrograms.set(programKey, item);
    if (compiledPrograms.size > COMPILED_PROGRAM_CACHE_LIMIT) {
      const oldest = compiledPrograms.keys().next().value;
      if (oldest !== undefined) compiledPrograms.delete(oldest);
    }
    return admitProgram(item);
  };

  const prepareBuffer: RenderFeatureGpuPrepare['prepareBuffer'] = (name, descriptor) => {
    if (invalidBufferDescriptor(descriptor))
      return fail('prepare-gpu-buffer', 'vertex-data', name, 'descriptor-invalid');
    const uploadFailure = (reason: string) => fail('write-gpu-buffer', 'vertex-data', name, reason);
    const rawInitialization: unknown = descriptor.initialization;
    if (!validBufferInitialization(rawInitialization, descriptor))
      return uploadFailure('initialization-invalid');
    const initialization = rawInitialization;
    const invalidUpload = bufferUploadFailure(descriptor);
    if (invalidUpload !== undefined) return uploadFailure(invalidUpload);
    const usage = descriptor.usage.reduce((bits, key) => bits | BUFFER_USAGE[key], COPY_DST);
    let item = ownedBufferMatching(
      buffers.current(name),
      descriptor.size,
      usage,
      descriptor.allocationKey,
    );
    if (item === undefined) {
      const size = alignedSize(descriptor.size);
      const created = input.device.createBuffer({ label: name, size, usage });
      if (!created.ok) return fail('prepare-gpu-buffer', 'vertex-data', name, created.error.code);
      item = {
        name,
        ...(descriptor.allocationKey === undefined
          ? {}
          : { allocationKey: descriptor.allocationKey }),
        requestedSize: descriptor.size,
        reference: namedRef<RenderFeatureGpuBufferRef>(name),
        buffer: created.value,
        size,
        physicalUsage: usage,
        owned: true,
      };
      buffers.admit(item, candidate, changedResourceNames);
    }
    buffers.activate(item, candidate);
    touch(item);
    const writeFailure = writeBufferContent(input.device, item, descriptor, initialization);
    if (writeFailure !== undefined) return uploadFailure(writeFailure);
    return ok(item.reference);
  };

  const prepareBufferResource: RenderFeatureGpuPrepare['prepareBufferResource'] = (
    name,
    resource,
    descriptor,
  ) => {
    if (name.length === 0 || invalidBufferDescriptor(descriptor))
      return fail('prepare-gpu-buffer-resource', 'uniform-data', name, 'descriptor-invalid');
    const size = alignedSize(descriptor.size);
    const usage = descriptor.usage.reduce((bits, key) => bits | BUFFER_USAGE[key], COPY_DST);
    const prior = buffers.named.get(name);
    if (
      prior !== undefined &&
      prior.buffer === resource &&
      prior.size === size &&
      prior.physicalUsage === usage &&
      !prior.owned
    ) {
      touch(prior);
      return ok(prior.reference);
    }
    return admitNamed(buffers, {
      name,
      requestedSize: descriptor.size,
      reference: namedRef<RenderFeatureGpuBufferRef>(name),
      buffer: resource,
      size,
      physicalUsage: usage,
      owned: false,
    }) as Result<RenderFeatureGpuBufferRef, RenderError>;
  };

  const prepareTextureView: RenderFeatureGpuPrepare['prepareTextureView'] = (
    name,
    resource,
    logicalTarget,
    acquireResidencyLease,
  ) => {
    if (name.length === 0)
      return fail('prepare-gpu-texture-view', 'texture-view', name, 'descriptor-invalid');
    const prior = textureViews.named.get(name);
    if (
      prior !== undefined &&
      prior.resource === resource &&
      stableTarget(prior.logicalTarget) === stableTarget(logicalTarget)
    )
      return reuseTextureView(prior);
    const residencyLease = acquireResidencyLease?.();
    return admitTextureView(name, {
      resource,
      ...(residencyLease === undefined ? {} : { residencyLease }),
      ...(logicalTarget === undefined ? {} : { logicalTarget }),
    });
  };

  const prepareSampler: RenderFeatureGpuPrepare['prepareSampler'] = (name, resource) => {
    if (name.length === 0)
      return fail('prepare-gpu-sampler', 'sampler', name, 'descriptor-invalid');
    const prior = samplers.named.get(name);
    if (prior !== undefined && prior.resource === resource) {
      touch(prior);
      return ok(prior.reference);
    }
    return admitNamed(samplers, {
      name,
      resource,
      reference: namedRef<RenderFeatureGpuSamplerRef>(name),
    }) as Result<RenderFeatureGpuSamplerRef, RenderError>;
  };
  const prepareOwnedTexture: RenderFeatureGpuPrepare['prepareOwnedTexture'] = (
    name,
    descriptor,
  ) => {
    const usage = featureTextureUsage(descriptor);
    if (usage === 0) return fail('prepare-gpu-texture', 'texture-view', name, 'descriptor-invalid');
    const prior = textureViews.named.get(name);
    const owned = prior?.owned;
    if (
      prior &&
      owned &&
      owned.graph.format === descriptor.format &&
      owned.graph.usage === usage &&
      owned.graph.size.width === descriptor.width &&
      owned.graph.size.height === descriptor.height &&
      owned.graph.size.depthOrArrayLayers === (descriptor.layers ?? 1) &&
      owned.dimension === (descriptor.dimension ?? '2d') &&
      owned.consumer === descriptor.consumer
    )
      return reuseTextureView(prior);
    const created = allocateFeatureTexture(deviceScope, input.device, name, descriptor, usage);
    if (!created.ok)
      return fail('prepare-gpu-texture', 'texture-view', name, rhiReason(created.error));
    return admitTextureView(name, { resource: created.value.view, owned: created.value });
  };
  const prepareOwnedSampler: RenderFeatureGpuPrepare['prepareOwnedSampler'] = (
    name,
    descriptor,
  ) => {
    const prior = samplers.named.get(name);
    const descriptorKey = stable(descriptor);
    if (prior?.descriptorKey === descriptorKey) {
      touch(prior);
      return ok(prior.reference);
    }
    const created = input.device.createSampler({ ...descriptor, label: name });
    if (!created.ok) return fail('prepare-gpu-sampler', 'sampler', name, rhiReason(created.error));
    return admitNamed(samplers, {
      name,
      reference: namedRef<RenderFeatureGpuSamplerRef>(name),
      resource: created.value,
      descriptorKey,
    }) as Result<RenderFeatureGpuSamplerRef, RenderError>;
  };
  const prepareTextureAlias: RenderFeatureGpuPrepare['prepareTextureAlias'] = (name, source) => {
    const original = textureViews.refs.get(source as object);
    if (
      !original ||
      source.generation !== input.generation ||
      original.aliasOf ||
      name === original.name
    )
      return fail('prepare-gpu-texture-alias', 'texture-view', name, 'source-invalid');
    const prior = textureViews.named.get(name);
    if (prior?.aliasOf === original) return reuseTextureView(prior);
    return admitTextureView(name, { resource: original.resource, aliasOf: original });
  };

  const bindingFailure = (name: string, reason: string) =>
    fail('prepare-gpu-bindings', 'bindings', name, reason);

  const prepareBindings = (
    name: string,
    descriptor:
      | RenderFeatureGpuBindingsDescriptor
      | {
          readonly program: RenderFeatureGpuProgramRef;
          readonly entries: NamedBindingEntries;
        },
    named?: NamedBindingResources,
  ): Result<RenderFeatureGpuBindingsRef, RenderError> => {
    const program = programs.refs.get(descriptor.program as object);
    if (program === undefined || descriptor.program.generation !== input.generation) {
      return bindingFailure(name, 'program-unavailable');
    }
    const prior = bindings.current(name);
    const entryItems: BindingResourceItem[] = [];
    const previousEntry = (binding: number): BindingResourceItem | undefined => {
      const entry = prior?.program === program ? prior.entries[entryItems.length] : undefined;
      return entry?.binding === binding ? entry : undefined;
    };
    const bufferEntry = (
      entry: Pick<
        RenderFeatureGpuBindingsDescriptor['entries'][number],
        'binding' | 'offset' | 'size'
      >,
      item: BufferItem,
    ): Result<BindingResourceItem, RenderError> => {
      const offset = entry.offset ?? 0;
      const size = entry.size ?? item.size - offset;
      const layout = program.bindingLayouts.get(entry.binding);
      const reject = (reason: string) => bindingFailure(name, `${reason}:${entry.binding}`);
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        offset > item.size ||
        size > item.size - offset ||
        (layout?.type !== 'uniform' && size % 4 !== 0)
      )
        return reject('buffer-range-invalid');
      const alignment =
        layout?.type === 'uniform'
          ? (input.device.limits.minUniformBufferOffsetAlignment ?? 256)
          : (input.device.limits.minStorageBufferOffsetAlignment ?? 256);
      if (offset % alignment !== 0) return reject('buffer-offset-unaligned');
      if (
        layout !== undefined &&
        (!Number.isSafeInteger(layout.minBindingSize) ||
          layout.minBindingSize < 0 ||
          size < layout.minBindingSize)
      )
        return reject('buffer-binding-too-small');
      const previous = previousEntry(entry.binding);
      if (previous?.buffer === item && previous.offset === offset && previous.size === size)
        return ok(previous);
      return ok({
        binding: entry.binding,
        offset,
        size,
        resource: {
          kind: 'buffer',
          value: {
            buffer: item.buffer,
            ...(entry.offset === undefined ? {} : { offset }),
            ...(entry.size === undefined ? {} : { size }),
          },
        },
        buffer: item,
      });
    };
    for (const entry of descriptor.entries) {
      const namedBuffer = named?.buffers.get((entry as NamedBindingEntries[number]).resource);
      if (named === undefined ? 'buffer' in entry : namedBuffer !== undefined) {
        const raw = entry as Extract<
          RenderFeatureGpuBindingsDescriptor['entries'][number],
          { readonly buffer: RenderFeatureGpuBufferRef }
        >;
        const item = buffers.refs.get((named === undefined ? raw.buffer : namedBuffer) as object);
        if (
          item === undefined ||
          (named === undefined ? raw.buffer : (namedBuffer as RenderFeatureGpuBufferRef))
            .generation !== input.generation
        ) {
          return bindingFailure(name, 'buffer-unavailable');
        }
        const ranged = bufferEntry(entry, item);
        if (!ranged.ok) return ranged;
        entryItems.push(ranged.value);
        continue;
      }
      const prepared = (
        named === undefined
          ? (
              entry as Extract<
                RenderFeatureGpuBindingsDescriptor['entries'][number],
                { readonly resource: RenderFeatureGpuPreparedResourceRef }
              >
            ).resource
          : named.resources.get((entry as NamedBindingEntries[number]).resource)
      ) as RenderFeatureGpuPreparedResourceRef;
      if (named !== undefined && prepared === undefined) {
        return bindingFailure(name, `resource-unavailable:${entry.binding}`);
      }
      if (prepared.reference.generation !== input.generation) {
        return bindingFailure(name, 'resource-generation-mismatch');
      }
      if (prepared.kind === 'buffer') {
        const item = buffers.refs.get(prepared.reference as object);
        if (item === undefined) {
          return bindingFailure(name, 'buffer-unavailable');
        }
        const ranged = bufferEntry(entry, item);
        if (!ranged.ok) return ranged;
        entryItems.push(ranged.value);
        continue;
      }
      if (entry.offset !== undefined || entry.size !== undefined)
        return bindingFailure(name, `buffer-range-on-non-buffer:${entry.binding}`);
      if (prepared.kind === 'texture-view') {
        const item = textureViews.refs.get(prepared.reference as object);
        if (item === undefined) {
          return bindingFailure(name, 'texture-view-unavailable');
        }
        const previous = previousEntry(entry.binding);
        if (previous?.textureView === item) {
          entryItems.push(previous);
          continue;
        }
        entryItems.push({
          binding: entry.binding,
          ...(item.resource === undefined
            ? {}
            : { resource: { kind: 'textureView' as const, value: item.resource } }),
          textureView: item,
        });
        continue;
      }
      const item = samplers.refs.get(prepared.reference as object);
      if (item === undefined) {
        return bindingFailure(name, 'sampler-unavailable');
      }
      const previous = previousEntry(entry.binding);
      if (previous?.sampler === item) {
        entryItems.push(previous);
        continue;
      }
      entryItems.push({
        binding: entry.binding,
        resource: { kind: 'sampler', value: item.resource },
        sampler: item,
      });
    }
    if (
      prior !== undefined &&
      prior.program === program &&
      prior.entries.length === entryItems.length &&
      prior.entries.every((entry, index) => {
        const next = entryItems[index];
        return (
          next !== undefined &&
          entry.binding === next.binding &&
          entry.offset === next.offset &&
          entry.size === next.size &&
          entry.buffer === next.buffer &&
          entry.textureView === next.textureView &&
          entry.sampler === next.sampler
        );
      })
    ) {
      activateBindings(prior);
      touchBindings(prior);
      return ok(prior.reference);
    }
    const firstPipeline = program.pipelines.values().next().value as
      | (ComputePipeline & RhiComputePipelineOps)
      | undefined;
    const layout = program.bindGroupLayout ?? firstPipeline?.getBindGroupLayout(0);
    if (layout === undefined) {
      return bindingFailure(name, 'layout-unavailable');
    }
    const hasLateTextures = entryItems.some(
      (entry) => entry.textureView?.logicalTarget !== undefined,
    );
    const hasMissingResource = entryItems.some((entry) => entry.resource === undefined);
    if (hasMissingResource && !hasLateTextures) {
      return bindingFailure(name, 'texture-view-unavailable');
    }
    const created = hasLateTextures
      ? undefined
      : input.device.createBindGroup({
          label: name,
          layout,
          entries: entryItems.map((entry) => ({
            binding: entry.binding,
            resource: entry.resource as RhiBindingResource,
          })),
        });
    if (created !== undefined && !created.ok) {
      return bindingFailure(name, created.error.code);
    }
    const reference = Object.freeze({
      generation: input.generation,
    }) as RenderFeatureGpuBindingsRef;
    const item = {
      name,
      reference,
      program,
      entries: entryItems,
      buffers: entryItems.flatMap((entry) =>
        entry.buffer === undefined ? [] : [{ binding: entry.binding, item: entry.buffer }],
      ),
      // A bind group with semantic targets is created once the graph resolves
      // the current generation's physical views. The placeholder is never
      // encoded because resolveComputePass installs resolveBindGroup.
      bindGroup: created?.value as BindGroup,
    };
    bindings.admit(item, candidate, changedResourceNames);
    touchBindings(item);
    return ok(reference);
  };

  const currentOwnedBuffer = (item: BufferItem | undefined): item is BufferItem =>
    item?.owned === true && currentBuffer(item);
  const captureResourceDomain: RenderFeatureGpuPrepareSession['captureResourceDomain'] = (
    source,
  ) => {
    const reject = (reason: string) =>
      fail('capture-gpu-resources', 'bindings', 'resource-domain', reason);
    if (disposed || !candidate) return reject('frame-unavailable');
    const domainPrograms = new Set<ProgramItem>();
    const domainBuffers = new Set<BufferItem>();
    const domainBindings = new Set<BindingsItem>();
    const domainTextures = new Set<TextureViewItem>(),
      domainSamplers = new Set<SamplerItem>();
    for (const reference of source.programs) {
      const item = programs.refs.get(reference);
      if (item === undefined || !currentProgram(item)) return reject('program-unavailable');
      domainPrograms.add(item);
    }
    for (const reference of source.buffers) {
      const item = buffers.refs.get(reference);
      if (!currentOwnedBuffer(item)) return reject('buffer-unavailable');
      domainBuffers.add(item);
    }
    for (const reference of source.bindings) {
      const item = bindings.refs.get(reference);
      if (item === undefined || !currentBindings(item) || !currentProgram(item.program))
        return reject('bindings-unavailable');
      domainBindings.add(item);
      domainPrograms.add(item.program);
      for (const entry of item.entries) {
        if (entry.textureView) {
          if (!currentTexture(entry.textureView)) return reject('texture-owner-unavailable');
          domainTextures.add(entry.textureView);
        }
        if (entry.sampler) {
          if (!currentSampler(entry.sampler)) return reject('sampler-owner-unavailable');
          domainSamplers.add(entry.sampler);
        }
        if (entry.buffer === undefined) continue;
        if (!currentOwnedBuffer(entry.buffer)) return reject('buffer-unavailable');
        domainBuffers.add(entry.buffer);
      }
    }
    const domain = Object.freeze({}) as RenderFeatureGpuResourceDomain;
    resourceDomains.set(domain, {
      programs: [...domainPrograms],
      buffers: [...domainBuffers],
      bindings: [...domainBindings],
      textures: [...domainTextures],
      samplers: [...domainSamplers],
    });
    return ok(domain);
  };
  const retainResourceDomain: RenderFeatureGpuPrepareSession['retainResourceDomain'] = (domain) => {
    const retained = resourceDomains.get(domain);
    if (
      disposed ||
      !candidate ||
      retained === undefined ||
      !retained.programs.every(currentProgram) ||
      !retained.buffers.every(currentBuffer) ||
      !retained.bindings.every(currentBindings) ||
      !retained.textures.every(currentTexture) ||
      !retained.samplers.every(currentSampler)
    )
      return ok(false);
    // Validate the complete closure before publishing any revived names.
    for (const item of retained.programs) {
      programs.activate(item, candidate);
      touch(item);
    }
    for (const item of retained.buffers) {
      buffers.activate(item, candidate);
      touch(item);
    }
    for (const item of retained.textures) touchTextureView(item);
    for (const item of retained.samplers) touch(item);
    for (const item of retained.bindings) {
      bindings.activate(item, candidate);
      touch(item);
    }
    return ok(true);
  };
  const writeBuffer: RenderFeatureGpuPrepareSession['writeBuffer'] = (reference, offset, data) => {
    const item = buffers.refs.get(reference);
    const reject = (reason: string) =>
      fail('write-gpu-buffer', 'vertex-data', item?.name ?? 'buffer', reason);
    if (disposed || !candidate || item === undefined || !currentBuffer(item))
      return reject('buffer-unavailable');
    if (
      !ArrayBuffer.isView(data) ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset % 4 !== 0 ||
      data.byteLength % 4 !== 0 ||
      offset > item.size ||
      data.byteLength > item.size - offset ||
      (item.physicalUsage & COPY_DST) === 0
    )
      return reject('upload-range-invalid');
    buffers.activate(item, candidate);
    touch(item);
    const written = input.device.queue.writeBuffer(item.buffer, offset, bytes(data));
    return written.ok ? ok(undefined) : reject(written.error.code);
  };

  return {
    changedResourceNames,
    captureResourceDomain,
    retainResourceDomain,
    writeBuffer,
    beginFrame: () => {
      if (candidate)
        throw new Error('Feature GPU frame must commit or abort before beginning another frame');
      candidate = true;
      touchEpoch++;
      if (changedResourceNames.size) changedResourceNames.clear();
    },
    retainResources: (matches) => {
      if (!hasResourceReferences()) return;
      for (const item of programs.named.values()) if (matches(item.name)) touch(item);
      for (const item of buffers.named.values()) if (matches(item.name)) touch(item);
      for (const item of textureViews.named.values())
        if (matches(item.name)) touchTextureView(item);
      for (const item of samplers.named.values()) if (matches(item.name)) touch(item);
      for (const item of bindings.named.values()) if (matches(item.name)) touchBindings(item);
    },
    retainBindings: (references) => {
      for (const reference of references) {
        const item = bindings.refs.get(reference as object);
        if (item === undefined || reference.generation !== input.generation)
          return fail(
            'retain-gpu-bindings',
            'bindings',
            'persistent-bindings',
            'bindings-unavailable',
          );
        activateBindings(item);
        touchBindings(item);
      }
      return ok(undefined);
    },
    prepareProgram,
    prepareBuffer,
    prepareBufferResource,
    prepareTextureView,
    prepareFeatureTextureReference: (name, source) => {
      const target = isRenderFeatureTextureSource(source)
        ? input.resolveFeatureTexture?.(source)
        : undefined;
      if (!target)
        return fail('prepare-feature-texture', 'texture-view', name, 'producer-unavailable');
      const prior = textureViews.named.get(name);
      if (prior?.borrowed === target.owned) return reuseTextureView(prior);
      return admitTextureView(name, { resource: target.view, borrowed: target.owned, source });
    },
    prepareOwnedTexture,
    prepareOwnedSampler,
    prepareTextureAlias,
    resolveOwnedTexture: (name) => {
      const item = textureViews.named.get(name),
        root = item?.aliasOf ?? item;
      if (!item || !root?.owned || !item.resource || item.touchedAt !== touchEpoch)
        return undefined;
      touchTextureView(item);
      return { view: item.resource, owned: root.owned };
    },
    resolveTextureCube: (name) => {
      const item = textureViews.named.get(name),
        owned = item?.owned ?? item?.aliasOf?.owned;
      if (!item || !owned || owned.graph.size.depthOrArrayLayers !== 6) return undefined;
      touchTextureView(item);
      const prior = cubeViews.get(owned);
      if (prior) return prior;
      const created = input.device.createTextureView(owned.texture, {
        dimension: 'cube',
        baseArrayLayer: 0,
        arrayLayerCount: 6,
      });
      if (!created.ok) return undefined;
      cubeViews.set(owned, created.value);
      return created.value;
    },
    resolveTexture: (name) => {
      const item = textureViews.named.get(name);
      if (item) touchTextureView(item);
      return item?.resource;
    },
    readMappedBuffer: async (name) => {
      const item = buffers.named.get(name);
      const readbackFail = (reason: string) => fail('readback', 'vertex-data', name, reason);
      if (!item || !(item.physicalUsage & 1) || mapping.has(item.buffer))
        return readbackFail('not-readable');
      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });
      mapping.set(item.buffer, pending);
      try {
        const mapped = await item.buffer.mapAsync(1, 0, item.size);
        if (!mapped.ok) return readbackFail(mapped.error.code);
        try {
          const range = mapped.value.getMappedRange(0, item.size);
          return range.ok
            ? ok(new Uint8Array(range.value).slice())
            : readbackFail(range.error.code);
        } finally {
          mapped.value.unmap();
        }
      } catch {
        return readbackFail('map-failed');
      } finally {
        mapping.delete(item.buffer);
        release();
      }
    },
    resolveNamedBuffer: (name) => {
      const item = buffers.named.get(name);
      if (!item) return undefined;
      touch(item);
      return { buffer: item.buffer, size: item.size, physicalUsage: item.physicalUsage };
    },
    prepareSampler,
    prepareBindings,
    prepareNamedBindings: (name, descriptor, resources) =>
      prepareBindings(name, descriptor, resources),
    resolveComputePass: (featureIdentity, descriptor) => {
      const program = programs.refs.get(descriptor.program as object);
      const binding = bindings.refs.get(descriptor.bindings as object);
      const dispatchBindings = descriptor.dispatches.map((dispatch) =>
        dispatch.bindings === undefined ? binding : bindings.refs.get(dispatch.bindings as object),
      );
      if (
        program === undefined ||
        binding === undefined ||
        binding.program !== program ||
        dispatchBindings.some((item) => item === undefined) ||
        dispatchBindings.some((item) => item?.program !== program) ||
        descriptor.program.generation !== input.generation ||
        descriptor.bindings.generation !== input.generation
      ) {
        const reason =
          program === undefined
            ? 'program-unavailable'
            : binding === undefined
              ? 'bindings-unavailable'
              : binding.program !== program
                ? 'bindings-program-mismatch'
                : dispatchBindings.some((item) => item === undefined)
                  ? 'dispatch-bindings-unavailable'
                  : dispatchBindings.some((item) => item?.program !== program)
                    ? 'dispatch-bindings-program-mismatch'
                    : 'generation-mismatch';
        return err(
          failure(
            featureIdentity,
            'resolve-gpu-compute',
            'bindings',
            program?.name ?? 'program',
            reason,
          ),
        );
      }
      touch(program);
      touchBindings(binding);
      for (const dispatchBinding of dispatchBindings) {
        if (dispatchBinding !== undefined) touchBindings(dispatchBinding);
      }
      const indirectItems = descriptor.dispatches.map((dispatch) =>
        dispatch.indirect === undefined
          ? undefined
          : buffers.refs.get(dispatch.indirect.buffer as object),
      );
      for (let index = 0; index < descriptor.dispatches.length; index++) {
        const dispatch = descriptor.dispatches[index] as (typeof descriptor.dispatches)[number];
        const indirectItem = indirectItems[index];
        const invalidDirect =
          dispatch.workgroups !== undefined &&
          !validRenderFeatureWorkgroups(
            dispatch.workgroups,
            input.device.limits.maxComputeWorkgroupsPerDimension,
          );
        const invalidIndirect =
          dispatch.indirect !== undefined &&
          (indirectItem === undefined ||
            dispatch.indirect.buffer.generation !== input.generation ||
            (indirectItem.physicalUsage & BUFFER_USAGE.indirect) === 0 ||
            !Number.isInteger(dispatch.indirect.offset) ||
            dispatch.indirect.offset < 0 ||
            dispatch.indirect.offset % 4 !== 0 ||
            dispatch.indirect.offset + 12 > indirectItem.size);
        if (
          program.pipelines.get(dispatch.entryPoint) === undefined ||
          invalidDirect ||
          invalidIndirect
        ) {
          return err(
            failure(
              featureIdentity,
              'resolve-gpu-compute',
              'pipeline',
              dispatch.entryPoint,
              !program.pipelines.has(dispatch.entryPoint)
                ? 'entry-point-unavailable'
                : invalidDirect
                  ? 'workgroup-count-invalid'
                  : 'indirect-dispatch-invalid',
            ),
          );
        }
        if (indirectItem !== undefined) touch(indirectItem);
      }
      const resolvedDispatches: RenderFeatureResolvedGpuComputePass['dispatches'][number][] = [];
      let emptyDispatches = 0;
      for (let index = 0; index < descriptor.dispatches.length; index++) {
        const dispatch = descriptor.dispatches[index] as (typeof descriptor.dispatches)[number];
        const pipeline = program.pipelines.get(dispatch.entryPoint);
        const dispatchBinding = dispatchBindings[index];
        if (pipeline === undefined || dispatchBinding === undefined) continue;
        // Validate the complete declaration above, then omit empty commands.
        // Bindings still contribute every resource/access below, preserving
        // graph topology and lifetime when a later frame becomes nonempty.
        if (dispatch.workgroups?.includes(0)) {
          emptyDispatches += 1;
          continue;
        }
        const lateBindings = dispatchBinding.entries.some(
          (entry) => entry.textureView?.logicalTarget !== undefined,
        )
          ? {
              resolveBindGroup: (resolve: (target: RenderFeatureComputeTarget) => TextureView) => {
                const layout =
                  program.bindGroupLayout ??
                  (pipeline as ComputePipeline & RhiComputePipelineOps).getBindGroupLayout(0);
                const created = input.device.createBindGroup({
                  label: dispatchBinding.name,
                  layout,
                  entries: dispatchBinding.entries.map((entry) => ({
                    binding: entry.binding,
                    resource:
                      entry.textureView?.logicalTarget === undefined
                        ? (entry.resource as RhiBindingResource)
                        : {
                            kind: 'textureView' as const,
                            value: resolve(entry.textureView.logicalTarget),
                          },
                  })),
                });
                if (!created.ok) throw created.error;
                return created.value;
              },
            }
          : {};

        if (dispatch.workgroups !== undefined) {
          resolvedDispatches.push({
            pipeline,
            bindGroup: dispatchBinding.bindGroup,
            ...lateBindings,
            workgroups: [
              dispatch.workgroups[0],
              dispatch.workgroups[1] ?? 1,
              dispatch.workgroups[2] ?? 1,
            ],
          });
          continue;
        }
        const indirectItem = indirectItems[index];
        if (indirectItem === undefined) continue;
        resolvedDispatches.push({
          pipeline,
          bindGroup: dispatchBinding.bindGroup,
          ...lateBindings,
          indirectBuffer: indirectItem.buffer,
          indirectOffset: dispatch.indirect.offset,
        });
      }
      if (resolvedDispatches.length + emptyDispatches !== descriptor.dispatches.length) {
        return err(
          failure(
            featureIdentity,
            'resolve-gpu-compute',
            'bindings',
            program.name,
            'resolved-resource-unavailable',
          ),
        );
      }
      const access = computeAccessSummary(
        featureIdentity,
        program,
        dispatchBindings as readonly BindingsItem[],
        indirectItems,
      );
      if (!access.ok) return access;
      return ok({ ...access.value, dispatches: resolvedDispatches });
    },
    resolveBuffer: (reference) => {
      const item = buffers.refs.get(reference as object);
      if (item !== undefined) {
        buffers.activate(item, candidate);
        touch(item);
      }
      return item === undefined
        ? undefined
        : { buffer: item.buffer, size: item.size, physicalUsage: item.physicalUsage };
    },
    abortFrame,
    commitFrame: () => {
      if (!candidate) return NO_RESOURCE_LEASES;
      candidate = false;
      frameSerial += 1;
      // No prepared references means there are no active, parked or pending
      // retirement resources to visit. In-flight retirement retains its refs.
      if (!hasResourceReferences()) return NO_RESOURCE_LEASES;
      for (const index of indexes) index.commit();
      const prune = <T extends FrameResource>(
        index: FrameResourceIndex<T>,
        canPark?: (item: T) => boolean,
      ): void => {
        for (const [name, item] of index.named) {
          if (item.touchedAt === touchEpoch) continue;
          index.named.delete(name);
          if (parksUntouched && canPark?.(item))
            index.parked?.set(name, { item, frame: frameSerial });
        }
      };
      prune(bindings, canParkBinding);
      prune(programs, () => true);
      prune(buffers, (item) => item.owned);
      prune(textureViews);
      prune(samplers);
      const evict = <T>(
        parked: Map<string, ParkedResource<T>>,
        removeDependencies: (item: T) => void,
      ): void => {
        for (const [name, entry] of parked) {
          if (
            entry.frame > frameSerial - VFX_PARKED_RESOURCE_FRAME_LIMIT &&
            parked.size <= VFX_PARKED_RESOURCE_LIMIT
          )
            break;
          parked.delete(name);
          removeDependencies(entry.item);
        }
      };
      evict(parkedBuffers, (item) => {
        for (const [name, entry] of parkedBindings)
          if (entry.item.buffers.some((buffer) => buffer.item === item))
            parkedBindings.delete(name);
      });
      evict(parkedPrograms, (item) => {
        for (const [name, entry] of parkedBindings)
          if (entry.item.program === item) parkedBindings.delete(name);
      });
      evict(parkedBindings, () => {});
      // Every resource in one submission is protected by the same queue fence.
      // A later touch cancels its retirement without changing the active name.
      const fence = frameSerial;
      const releases: ((buffers: BufferItem[], views: TextureViewItem[]) => void)[] = [];
      const retire = <T extends FrameResource>(
        index: FrameResourceIndex<T>,
        collect?: (item: T, buffers: BufferItem[], views: TextureViewItem[]) => void,
      ): void => {
        let pending: T[] | undefined;
        for (const item of index.refs.values()) {
          if (
            item.touchedAt === touchEpoch ||
            item.retiringAt !== undefined ||
            index.current(item.name) === item
          )
            continue;
          item.retiringAt = fence;
          pending ??= [];
          pending.push(item);
        }
        if (!pending) return;
        const items = pending;
        releases.push((buffers, views) => {
          for (const item of items) {
            if (item.retiringAt !== fence || disposed) continue;
            index.refs.delete(item.reference);
            collect?.(item, buffers, views);
          }
        });
      };
      retire(programs);
      retire(buffers, (item, owned) => owned.push(item));
      retire(bindings);
      retire(textureViews, (item, _buffers, views) => {
        const result = item.residencyLease?.release(true);
        if (result !== undefined && !result.ok) throw result.error;
        views.push(item);
      });
      retire(samplers);
      if (!releases.length) return NO_RESOURCE_LEASES;
      let released = false;
      return [
        {
          release: () => {
            if (released) return ok(undefined);
            released = true;
            const buffers: BufferItem[] = [];
            const views: TextureViewItem[] = [];
            try {
              for (const release of releases) release(buffers, views);
            } finally {
              releases.length = 0;
            }
            const texturesDestroyed = destroyTextures(views);
            const buffersDestroyed = destroyBuffers(buffers);
            return !texturesDestroyed.ok ? texturesDestroyed : buffersDestroyed;
          },
        },
      ];
    },
    dispose: () => {
      disposed = true;
      preparingPrograms.clear();
      candidate = false;
      for (const item of textureViews.refs.values()) item.residencyLease?.release(true);
      const destroyed = destroyBuffers(buffers.refs.values());
      const texturesDestroyed = destroyTextures(textureViews.refs.values());
      deviceScope.dispose();
      for (const index of indexes) index.dispose();
      resourceDomains = new WeakMap();
      changedResourceNames.clear();
      compiledPrograms.clear();
      return !texturesDestroyed.ok ? texturesDestroyed : destroyed;
    },
  };
}

/**
 * RenderSystem's one owner for persistent feature GPU work.
 *
 * Sessions remain private to this module. The host asks for a session for the
 * current feature and generation, while this owner is the only place that
 * retains the per-feature prepared GPU state and recreates it after recovery.
 */
export interface RenderFeatureGpuWorkOwner {
  /** Resolve declared names from a producer's frame work. */
  resolveTextureCube(featureIdentity: string, name: string): TextureView | undefined;
  resolveTexture(featureIdentity: string, name: string): TextureView | undefined;
  resolveNamedBuffer(
    featureIdentity: string,
    name: string,
  ): RenderFeatureResolvedGpuBuffer | undefined;
  beginFeature(
    featureIdentity: string,
    generation: number,
    shaderModuleMode?: RenderFeatureShaderModuleMode,
  ): RenderFeatureGpuPrepareSession;
  resolveBuffer(
    featureIdentity: string,
    reference: RenderFeatureGpuBufferRef,
  ): RenderFeatureResolvedGpuBuffer | undefined;
  dispose(): Result<void, RenderError>;
}

export function createRenderFeatureGpuWorkOwner(input: {
  readonly getDevice: () => RhiDevice;
  readonly getShaderModuleFactory: () => PipelineBuilderShaderModuleFactory;
  readonly getImmediateShaderModuleFactory?: () => PipelineBuilderShaderModuleFactory;
}): RenderFeatureGpuWorkOwner {
  const sessions = new Map<
    string,
    {
      generation: number;
      shaderModuleMode: RenderFeatureShaderModuleMode;
      session: RenderFeatureGpuPrepareSession;
    }
  >();
  let disposed = false;

  const owner: RenderFeatureGpuWorkOwner = {
    resolveTextureCube: (featureIdentity, name) =>
      sessions.get(featureIdentity)?.session.resolveTextureCube(featureResourceKey('frame', name)),
    resolveTexture: (featureIdentity, name) =>
      sessions.get(featureIdentity)?.session.resolveTexture(featureResourceKey('frame', name)),
    resolveNamedBuffer: (featureIdentity, name) =>
      sessions.get(featureIdentity)?.session.resolveNamedBuffer(featureResourceKey('frame', name)),
    beginFeature: (featureIdentity, generation, requestedShaderModuleMode = 'validated') => {
      if (disposed) {
        throw new Error('Render feature GPU work owner is disposed.');
      }
      const shaderModuleMode = requestedShaderModuleMode;
      const existing = sessions.get(featureIdentity);
      if (existing?.generation === generation && existing.shaderModuleMode === shaderModuleMode) {
        existing.session.beginFrame();
        return existing.session;
      }
      if (existing !== undefined) existing.session.dispose();
      const shaderModuleFactory =
        shaderModuleMode === 'immediate'
          ? (input.getImmediateShaderModuleFactory?.() ?? input.getShaderModuleFactory())
          : input.getShaderModuleFactory();
      const session = createRenderFeatureGpuWorkSession({
        device: input.getDevice(),
        shaderModuleFactory,
        generation,
        featureIdentity,
        resolveFeatureTexture: (source) => {
          const producer = sessions.get(source.owner);
          return producer?.generation === generation
            ? producer.session.resolveOwnedTexture(featureResourceKey('frame', source.name))
            : undefined;
        },
      });
      sessions.set(featureIdentity, { generation, shaderModuleMode, session });
      session.beginFrame();
      return session;
    },
    resolveBuffer: (featureIdentity, reference) =>
      sessions.get(featureIdentity)?.session.resolveBuffer(reference),
    dispose: () => {
      if (disposed) return ok(undefined);
      disposed = true;
      let first: RenderError | undefined;
      for (const { session } of sessions.values()) {
        const disposed = session.dispose();
        if (!disposed.ok && first === undefined) first = disposed.error;
      }
      sessions.clear();
      return first === undefined ? ok(undefined) : err(first);
    },
  };
  return owner;
}

/**
 * Project a cooked program onto its dispatch ABI. The prepared feature API
 * shares a bind group across compatible entries. A different ABI is prepared
 * as a separate program recipe against the same shader module.
 */
function programBindingTypes(
  reflected: BindGroupLayoutDescriptor | undefined,
): Pick<ProgramItem, 'bindingLayouts' | 'textureBindings'> {
  const bindingLayouts = new Map<number, { type: GPUBufferBindingType; minBindingSize: number }>();
  const textureBindings = new Map<
    number,
    'sampled' | 'storage-write' | 'storage-read' | 'storage-read-write'
  >();
  for (const entry of reflected?.entries ?? []) {
    if (entry.buffer !== undefined) {
      bindingLayouts.set(entry.binding, {
        type: entry.buffer.type ?? 'uniform',
        minBindingSize: entry.buffer.minBindingSize ?? 0,
      });
    }
    if (entry.texture !== undefined) {
      textureBindings.set(entry.binding, 'sampled');
    } else if (entry.storageTexture !== undefined) {
      textureBindings.set(
        entry.binding,
        entry.storageTexture.access === 'write-only'
          ? 'storage-write'
          : entry.storageTexture.access === 'read-only'
            ? 'storage-read'
            : 'storage-read-write',
      );
    }
  }
  return { bindingLayouts, textureBindings };
}

function computeProgramLayouts(
  device: RhiDevice,
  descriptor: RenderFeatureGpuProgramDescriptor,
  name: string,
  preparing: PreparingProgram | undefined,
  preparationFailure: (reason: string) => RenderError,
): Result<ProgramLayouts, RenderError> {
  let reflected = preparing?.reflected;
  let bindGroupLayout = preparing?.bindGroupLayout;
  let pipelineLayout: 'auto' | PipelineLayout = 'auto';
  if (preparing === undefined) {
    const selectedLayout = preparedComputeLayout(descriptor);
    if (!selectedLayout.ok) return err(preparationFailure(selectedLayout.error));
    reflected = selectedLayout.value;
    if (reflected !== undefined) {
      const storageCount = reflected.entries.filter(
        (entry) =>
          (entry.visibility & 4) !== 0 &&
          (entry.buffer?.type === 'storage' || entry.buffer?.type === 'read-only-storage'),
      ).length;
      const storageLimit = device.limits.maxStorageBuffersPerShaderStage;
      if (storageCount > storageLimit) {
        return err(
          preparationFailure(`storage-buffer-binding-limit:${storageCount}>${storageLimit}`),
        );
      }
      const createdLayout = device.createBindGroupLayout({
        ...(reflected.label === undefined ? {} : { label: reflected.label }),
        entries: reflected.entries.map((entry) => ({
          binding: entry.binding,
          visibility: entry.visibility,
          ...(entry.buffer === undefined ? {} : { buffer: entry.buffer }),
          ...(entry.sampler === undefined ? {} : { sampler: entry.sampler }),
          ...(entry.texture === undefined ? {} : { texture: entry.texture }),
          ...(entry.storageTexture === undefined ? {} : { storageTexture: entry.storageTexture }),
        })),
      });
      if (!createdLayout.ok) {
        return err(preparationFailure(createdLayout.error.code));
      }
      bindGroupLayout = createdLayout.value;
      const createdPipelineLayout = device.createPipelineLayout({
        label: `${name}.layout`,
        bindGroupLayouts: [bindGroupLayout],
      });
      if (!createdPipelineLayout.ok) {
        return err(preparationFailure(createdPipelineLayout.error.code));
      }
      pipelineLayout = createdPipelineLayout.value;
    }
  }
  return ok({ reflected, bindGroupLayout, pipelineLayout });
}

function validBufferInitialization(
  rawInitialization: unknown,
  descriptor: RenderFeatureGpuBufferDescriptor,
): rawInitialization is RenderFeatureGpuBufferInitialization | undefined {
  if (
    rawInitialization !== undefined &&
    (rawInitialization === null ||
      typeof rawInitialization !== 'object' ||
      Array.isArray(rawInitialization))
  )
    return false;
  const initialization = rawInitialization as RenderFeatureGpuBufferInitialization | undefined;
  if (
    initialization !== undefined &&
    (typeof initialization.version !== 'string' ||
      initialization.version.length === 0 ||
      !Number.isSafeInteger(initialization.byteLength) ||
      initialization.byteLength <= 0 ||
      initialization.byteLength > descriptor.size ||
      initialization.byteLength % 4 !== 0 ||
      typeof initialization.copyInto !== 'function' ||
      descriptor.allocationKey !== initialization.version)
  )
    return false;
  return true;
}

function bufferUploadFailure(descriptor: RenderFeatureGpuBufferDescriptor): string | undefined {
  if (descriptor.data !== undefined && descriptor.data.byteLength > descriptor.size)
    return 'data-exceeds-size';
  if (descriptor.uploads !== undefined) {
    if (!Array.isArray(descriptor.uploads)) return 'uploads-invalid';
    for (const upload of descriptor.uploads) {
      if (
        upload === null ||
        typeof upload !== 'object' ||
        !ArrayBuffer.isView(upload.data) ||
        !Number.isSafeInteger(upload.offset) ||
        upload.offset < 0 ||
        upload.offset % 4 !== 0 ||
        upload.data.byteLength % 4 !== 0 ||
        upload.offset > descriptor.size ||
        upload.data.byteLength > descriptor.size - upload.offset
      )
        return 'upload-range-invalid';
    }
  }
  return undefined;
}

function writeBufferContent(
  device: RhiDevice,
  item: BufferItem,
  descriptor: RenderFeatureGpuBufferDescriptor,
  initialization: RenderFeatureGpuBufferInitialization | undefined,
): string | undefined {
  const initializedBytes = initialization?.byteLength ?? item.initializedContent?.byteLength ?? 0;
  const dynamicWritesOverlapInitialization =
    (descriptor.data?.byteLength ?? 0) > 0 ||
    (descriptor.uploads?.some(
      (upload) => upload.offset < initializedBytes && upload.offset + upload.data.byteLength > 0,
    ) ??
      false);
  if (
    initialization !== undefined &&
    (dynamicWritesOverlapInitialization ||
      item.initializedContent?.version !== initialization.version ||
      item.initializedContent?.byteLength !== initialization.byteLength)
  ) {
    delete item.initializedContent;
    let copied = false;
    const data = new Uint8Array(initialization.byteLength);
    try {
      copied = initialization.copyInto(data) === true;
    } catch {
      copied = false;
    }
    if (!copied) return 'initial-data-copy-failed';
    const written = device.queue.writeBuffer(item.buffer, 0, data);
    if (!written.ok) return written.error.code;
    if (!dynamicWritesOverlapInitialization)
      item.initializedContent = {
        version: initialization.version,
        byteLength: initialization.byteLength,
      };
  } else if (dynamicWritesOverlapInitialization) {
    delete item.initializedContent;
  }
  if (descriptor.data !== undefined) {
    const written = device.queue.writeBuffer(item.buffer, 0, bytes(descriptor.data));
    if (!written.ok) return written.error.code;
  }
  for (const upload of descriptor.uploads ?? []) {
    const written = device.queue.writeBuffer(item.buffer, upload.offset, bytes(upload.data));
    if (!written.ok) return written.error.code;
  }
  return undefined;
}

function preparedComputeLayout(
  descriptor: RenderFeatureGpuProgramDescriptor,
): Result<BindGroupLayoutDescriptor | undefined, string> {
  const abi = descriptor.bindings?.[0];
  if (descriptor.bindings !== undefined && descriptor.bindings.length !== 1)
    return err('one-bind-group-required');
  const metadata = descriptor.entryPointReads;
  if (metadata === undefined) return ok(abi);
  if (abi === undefined) return err('entry-reads-require-explicit-bindings');
  let slots: ReadonlySet<number> | undefined;
  for (const compute of descriptor.entryPoints) {
    const entry = metadata.find((item) => item.stage === 'compute' && item.name === compute);
    if (entry === undefined) return err('entry-reads-unavailable');
    const selected = new Set<number>();
    for (const { group, binding } of entry.bindings) {
      if (group !== 0) return err('entry-reads-unavailable');
      selected.add(binding);
    }
    if (slots !== undefined && !sameComputeSlots(slots, selected))
      return err('entry-points-require-separate-binding-layouts');
    slots = selected;
  }
  const entries = abi.entries.flatMap((entry) =>
    slots?.has(entry.binding) ? [{ ...entry, visibility: GPU_SHADER_STAGE_COMPUTE }] : [],
  );
  if (entries.length !== slots?.size) return err('entry-bindings-incomplete');
  return ok({ ...abi, entries });
}

function sameComputeSlots(left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
  if (left.size !== right.size) return false;
  for (const binding of left) if (!right.has(binding)) return false;
  return true;
}

function programDescriptorKey(descriptor: RenderFeatureGpuProgramDescriptor): string {
  if (!isOwnedRenderFeatureProgramData(descriptor)) return stable(descriptor);
  const existing = ownedProgramKeys.get(descriptor);
  if (existing !== undefined) return existing;
  const key = stable(descriptor);
  ownedProgramKeys.set(descriptor, key);
  return key;
}

function sameProgramDescriptor(
  left: RenderFeatureGpuProgramDescriptor,
  right: RenderFeatureGpuProgramDescriptor,
): boolean {
  if (left === right) return true;
  if (isOwnedRenderFeatureProgramData(left) && isOwnedRenderFeatureProgramData(right))
    return programDescriptorKey(left) === programDescriptorKey(right);
  return sameValue(left, right);
}

type ProgramPipelineSelection =
  | Result<ComputePipeline | undefined, unknown>
  | Promise<Result<ComputePipeline | undefined, unknown>>
  | undefined;

function selectProgramPipeline(
  device: RhiDevice,
  descriptor: RenderFeatureGpuProgramDescriptor,
  entryPoint: string,
  layout: PipelineLayout | 'auto',
  module: ShaderModule,
  completed: boolean,
): ProgramPipelineSelection {
  const state = ownedProgramStates.get(descriptor)?.get(entryPoint);
  return state === undefined
    ? undefined
    : device.pipelineLibrary?.selectCompute?.(state, { layout, compute: module }, completed);
}

function completeProgramSelection(
  selected: ProgramPipelineSelection,
  create: () => Result<ComputePipeline, unknown> | Promise<Result<ComputePipeline, unknown>>,
): Result<ComputePipeline, unknown> | Promise<Result<ComputePipeline, unknown>> {
  if (selected === undefined) return create();
  if ('ok' in selected)
    return selected.ok && selected.value === undefined
      ? create()
      : (selected as Result<ComputePipeline, unknown>);
  return selected.then((result) => {
    if (result.ok && result.value === undefined) throw new Error('Selected pipeline disappeared');
    return result as Result<ComputePipeline, unknown>;
  });
}

function immediateProgramSelection(
  selected: ProgramPipelineSelection,
  create: () => Result<ComputePipeline, unknown>,
): Result<ComputePipeline, unknown> {
  if (selected !== undefined && 'ok' in selected && (!selected.ok || selected.value !== undefined))
    return selected as Result<ComputePipeline, unknown>;
  return create();
}

function computeTextureAccesses(program: ProgramItem, dispatchBindings: readonly BindingsItem[]) {
  const sampledTargets = new Set<RenderFeatureComputeTarget>();
  const storageTargets = new Set<RenderFeatureComputeTarget>();
  const textures: NonNullable<RenderFeatureResolvedGpuComputePass['textures']>[number][] = [];
  for (const item of dispatchBindings) {
    for (const entry of item?.entries ?? []) {
      const textureView = entry.textureView;
      const owned = textureView?.owned ?? textureView?.borrowed ?? textureView?.aliasOf?.owned;
      if (owned && textureView) {
        const role = program.textureBindings.get(entry.binding) ?? 'sampled';
        const access: GraphTextureAccess =
          role === 'sampled'
            ? 'sampled-read'
            : role === 'storage-read'
              ? 'storage-read'
              : role === 'storage-write'
                ? 'storage-write'
                : 'storage-read-write';
        if (!textures.some((row) => row.owned === owned && row.access === access))
          textures.push({ name: textureView.name, owned, access });
      }
      const target = entry.textureView?.logicalTarget;
      if (target === undefined) continue;
      const role = program.textureBindings.get(entry.binding) ?? 'sampled';
      if (role === 'sampled') sampledTargets.add(target);
      else storageTargets.add(target);
    }
  }
  return { sampledTargets, storageTargets, textures };
}
