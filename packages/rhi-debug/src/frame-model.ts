// @forgeax/engine-rhi-debug/src/frame-model -- v7 structural tape projection.

/// <reference types="@webgpu/types" />

import { type BindingAccess, layoutEntryAccess, wgslBindingAccess } from './binding-access';
import {
  categoryFor,
  createdHandles,
  type EventCategory,
  handleAccess,
  isWorkEvent,
  resourceKindForEvent,
} from './protocol/event-semantics';
import type { TapePassEntry, TapeWorkEntry } from './protocol/tape-index';
import { buildTapeIndex } from './protocol/tape-index';
import type { Tape } from './protocol/types';
import {
  computeTexture3dTotalBytes,
  computeTextureLayout,
  projectTextureExtent,
} from './texel-layout';
import type { HandleId, RecordedTlasInstance, RhiCallEvent } from './types';

type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  | JsonPrimitive
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export interface UnseededResource {
  readonly resourceId: string;
  readonly kind: 'buffer' | 'texture';
  readonly format: string | null;
  readonly sampleCount: number;
  /** Skipped by the capture's seed scope (`CaptureFrameOptions.seed`), not unavailable. */
  readonly omitted: boolean;
}

export interface CommandEntry {
  readonly eventIndex: number;
  readonly passIndex: number;
  readonly kind: string;
  readonly category: EventCategory;
  readonly isWork: boolean;
  readonly params: JsonValue;
  readonly group: readonly string[];
  readonly marker?: string;
}

export interface FramePass extends Omit<TapePassEntry, 'endEventIndex'> {
  readonly endEventIndex: number | null;
  readonly commandIndices: readonly number[];
  colorAttachmentViewHandleIds: readonly string[];
  /**
   * MSAA resolve target per color attachment, index-aligned with
   * `colorAttachmentViewHandleIds`; `null` for a single-sample attachment.
   */
  colorAttachmentResolveViewHandleIds: readonly (string | null)[];
  /** `3d` attachment depth slice per color attachment, index-aligned; `null` otherwise. */
  colorAttachmentDepthSlices: readonly (number | null)[];
  depthStencilViewHandleId: string | null;
}

export interface ResourceConsumer {
  readonly eventIndex: number;
  readonly workIndex: number | null;
  readonly access: 'read' | 'write';
}

export interface ResourceEntry {
  readonly resourceId: string;
  readonly kind: string;
  readonly origin: 'bootstrap' | 'frame';
  readonly createEventIndex: number | null;
  readonly destroyEventIndex: number | null;
  readonly descriptor: JsonValue | null;
  consumers: readonly ResourceConsumer[];
  readonly lifecycle: {
    readonly state: 'live' | 'destroyed' | 'unavailable';
    readonly byteEstimate: ResourceByteEstimate | null;
  };
}

export interface WorkBinding {
  readonly groupIndex: number;
  readonly binding: number;
  readonly bindGroupId: string;
  readonly resourceId: string | null;
  readonly resourceKind: string | null;
  readonly bufferOffset: number | null;
  readonly bufferSize: number | null;
  /** Offset applied by `setBindGroup` dynamic offsets; null for a static binding. */
  readonly dynamicOffset: number | null;
  /** From the explicit layout entry, else the pipeline's WGSL declaration. */
  readonly access: BindingAccess;
  /** Present for an acceleration-structure entry: the bound TLAS as of this work. */
  readonly accelerationStructure?: WorkAccelerationStructure;
}

export interface WorkAccelerationStructure {
  readonly tlasHandleId: string;
  readonly label: string | null;
  readonly status: 'built' | 'unbuilt';
  /** Instance count of the last build; 0 while unbuilt. */
  readonly instanceCount: number;
  /** BLAS handle ids referenced by the last build's instances, deduplicated in order. */
  readonly blasHandleIds: readonly string[];
}

export type WorkPipeline =
  | {
      readonly status: 'available';
      readonly pipelineHandleId: string;
      readonly kind: 'render' | 'compute';
      readonly descriptor: JsonValue;
      readonly shaders: readonly {
        readonly stage: 'vertex' | 'fragment' | 'compute';
        readonly moduleHandleId: string;
        readonly entryPoint: string | null;
        readonly source: string | null;
      }[];
      readonly reason?: never;
    }
  | {
      readonly status: 'unavailable';
      readonly reason: 'pipeline-not-bound' | 'descriptor-unavailable';
      readonly shaders: readonly [];
      readonly pipelineHandleId?: never;
      readonly kind?: never;
      readonly descriptor?: never;
    };

type PipelineEvent = Extract<
  RhiCallEvent,
  { kind: 'createRenderPipeline' | 'createComputePipeline' }
>;
type ShaderEvent = Extract<RhiCallEvent, { kind: 'createShaderModule' }>;

export interface WorkEntry extends TapeWorkEntry {
  readonly commandIndex: number;
  readonly drawCall: JsonValue;
  readonly pipeline: WorkPipeline;
  readonly bindings: readonly WorkBinding[];
  readonly vertexBuffers: readonly {
    readonly slot: number;
    readonly bufferHandleId: string;
    readonly offset: number;
    readonly size: number | null;
  }[];
  readonly indexBuffer: {
    readonly bufferHandleId: string;
    readonly format: string;
    readonly offset: number;
    readonly size: number | null;
  } | null;
  readonly attachments: {
    readonly colorViewHandleIds: readonly string[];
    /** Index-aligned with `colorViewHandleIds`; `null` without a resolve target. */
    readonly colorResolveViewHandleIds: readonly (string | null)[];
    /** Index-aligned with `colorViewHandleIds`; the written `3d` slice or `null`. */
    readonly colorDepthSlices: readonly (number | null)[];
    readonly depthStencilViewHandleId: string | null;
  } | null;
}

export interface FrameModel {
  readonly unseededResources: readonly UnseededResource[];
  readonly commands: readonly CommandEntry[];
  readonly passes: readonly FramePass[];
  readonly resources: readonly ResourceEntry[];
  readonly resourceLifecycle: ResourceLifecycleSummary;
  readonly works: readonly WorkEntry[];
}

function tlasState(
  tlasHandleId: string,
  label: string | null,
  instances: readonly RecordedTlasInstance[] | undefined,
): WorkAccelerationStructure {
  return {
    tlasHandleId,
    label,
    status: instances === undefined ? 'unbuilt' : 'built',
    instanceCount: instances?.length ?? 0,
    blasHandleIds: [...new Set(instances?.map((instance) => instance.blasHandleId))],
  };
}

function accelerationStructureBinding(
  resourceKind: string | undefined,
  resourceId: string | null | undefined,
  tlasStates: ReadonlyMap<string, WorkAccelerationStructure>,
): { readonly accelerationStructure?: WorkAccelerationStructure } {
  if (resourceKind !== 'accelerationStructure' || resourceId == null) return {};
  return {
    accelerationStructure: tlasStates.get(resourceId) ?? tlasState(resourceId, null, undefined),
  };
}

function jsonValue(value: unknown): JsonValue {
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'boolean'
  )
    return value;
  if (value === undefined) return null;
  if (Array.isArray(value)) return value.map(jsonValue);
  if (ArrayBuffer.isView(value))
    return Array.from(value as unknown as ArrayLike<unknown>, jsonValue);
  if (typeof value === 'object') {
    const output: Record<string, JsonValue> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (child !== undefined) output[key] = jsonValue(child);
    }
    return output;
  }
  return String(value);
}

function eventDescriptor(event: RhiCallEvent): JsonValue {
  return jsonValue(event);
}

// WebGPU consumes dynamic offsets in ascending binding order across the layout
// entries that declare `hasDynamicOffset`.
function dynamicOffsetsByBinding(
  layout: Extract<RhiCallEvent, { kind: 'createBindGroupLayout' }> | undefined,
  dynamicOffsets: readonly number[],
): ReadonlyMap<number, number> | undefined {
  if (layout === undefined || dynamicOffsets.length === 0) return undefined;
  const result = new Map<number, number>();
  const dynamicBindings = [...layout.desc.entries]
    .filter((entry) => entry.buffer?.hasDynamicOffset === true)
    .map((entry) => entry.binding)
    .sort((a, b) => a - b);
  for (const [index, binding] of dynamicBindings.entries()) {
    const offset = dynamicOffsets[index];
    if (offset !== undefined) result.set(binding, offset);
  }
  return result;
}

function bindingAccess(
  layout: Extract<RhiCallEvent, { kind: 'createBindGroupLayout' }> | undefined,
  binding: number,
  declared: () => BindingAccess | undefined,
): BindingAccess {
  if (layout) {
    for (const entry of layout.desc.entries) {
      if (entry.binding === binding) return layoutEntryAccess(entry);
    }
  }
  return declared() ?? 'unknown';
}

function workPipeline(
  pipelineId: string | undefined,
  pipelineEvents: ReadonlyMap<string, PipelineEvent>,
  shaderEvents: ReadonlyMap<string, ShaderEvent>,
): WorkPipeline {
  if (pipelineId === undefined)
    return { status: 'unavailable', shaders: [], reason: 'pipeline-not-bound' };
  const event = pipelineEvents.get(pipelineId);
  if (event === undefined)
    return { status: 'unavailable', shaders: [], reason: 'descriptor-unavailable' };
  const shaders: WorkPipeline['shaders'][number][] = [];
  const shaderRefs =
    event.kind === 'createRenderPipeline'
      ? [
          ['vertex', event.vertexShaderModuleHandleId, event.desc.vertex?.entryPoint] as const,
          [
            'fragment',
            event.fragmentShaderModuleHandleId,
            event.desc.fragment?.entryPoint,
          ] as const,
        ]
      : [['compute', event.computeShaderModuleHandleId, event.desc.compute.entryPoint] as const];
  for (const [stage, moduleId, entryPoint] of shaderRefs) {
    if (typeof moduleId !== 'string') continue;
    const shader = shaderEvents.get(moduleId);
    shaders.push({
      stage,
      moduleHandleId: moduleId,
      entryPoint: typeof entryPoint === 'string' ? entryPoint : null,
      source: shader?.wgslCode ?? null,
    });
  }
  return {
    status: 'available',
    pipelineHandleId: pipelineId,
    kind: event.kind === 'createRenderPipeline' ? 'render' : 'compute',
    descriptor: eventDescriptor(event),
    shaders,
  };
}

type BindGroupEvent = Extract<RhiCallEvent, { kind: 'createBindGroup' }>;
type BindGroupLayoutEvent = Extract<RhiCallEvent, { kind: 'createBindGroupLayout' }>;
type DerivedBindGroupLayoutEvent = Extract<RhiCallEvent, { kind: 'getBindGroupLayout' }>;
type PipelineLayoutEvent = Extract<RhiCallEvent, { kind: 'createPipelineLayout' }>;
type TapeIndex = ReturnType<typeof buildTapeIndex>;

function framePass(
  pass: TapePassEntry,
  begin: RhiCallEvent | undefined,
  commandIndices: readonly number[],
): FramePass {
  const color: string[] = [];
  const resolve: (string | null)[] = [];
  const slices: (number | null)[] = [];
  if (begin?.kind === 'beginRenderPass') {
    const descriptors = Array.from(begin.desc.colorAttachments);
    for (const [slot, id] of begin.colorAttachmentViewHandleIds.entries()) {
      if (typeof id !== 'string') continue;
      color.push(id);
      resolve.push(begin.colorAttachmentResolveTargetHandleIds?.[slot] ?? null);
      const depthSlice = descriptors[slot]?.depthSlice;
      slices.push(typeof depthSlice === 'number' ? depthSlice : null);
    }
  }
  return {
    ...pass,
    endEventIndex: pass.endEventIndex ?? null,
    commandIndices,
    colorAttachmentViewHandleIds: color,
    colorAttachmentResolveViewHandleIds: resolve,
    colorAttachmentDepthSlices: slices,
    depthStencilViewHandleId:
      begin?.kind === 'beginRenderPass' ? (begin.depthStencilViewHandleId ?? null) : null,
  };
}

function frameCommands(
  index: TapeIndex,
  events: readonly RhiCallEvent[],
): { readonly commands: CommandEntry[]; readonly passCommandIndices: number[][] } {
  const passCommandIndices = index.passes.map(() => [] as number[]);
  const commands: CommandEntry[] = [];
  const groupPath: string[] = [];
  for (const [eventIndex, event] of events.entries()) {
    const passIndex = index.passIndexByEvent[eventIndex] ?? -1;
    const isPush = event.kind === 'pushDebugGroup' || event.kind === 'passPushDebugGroup';
    const isPop = event.kind === 'popDebugGroup' || event.kind === 'passPopDebugGroup';
    const group = isPush ? [...groupPath, event.groupLabel] : [...groupPath];
    const marker =
      event.kind === 'insertDebugMarker' || event.kind === 'passInsertDebugMarker'
        ? event.markerLabel
        : undefined;
    const commandIndex = commands.length;
    commands.push({
      eventIndex,
      passIndex,
      kind: event.kind,
      category: categoryFor(event.kind),
      isWork: isWorkEvent(event.kind),
      params: eventDescriptor(event),
      group,
      ...(marker === undefined ? {} : { marker }),
    });
    if (passIndex >= 0) passCommandIndices[passIndex]?.push(commandIndex);
    if (isPush) groupPath.push(event.groupLabel);
    if (isPop) groupPath.pop();
  }
  return { commands, passCommandIndices };
}

/** Bootstrap creates and in-frame creates feed the same handle indexes. */
class CreatedHandleIndex {
  readonly pipelines = new Map<string, PipelineEvent>();
  readonly pipelineLayouts = new Map<string, PipelineLayoutEvent>();
  readonly shaders = new Map<string, ShaderEvent>();
  readonly bindGroups = new Map<string, BindGroupEvent>();
  readonly bindGroupLayouts = new Map<string, BindGroupLayoutEvent>();
  readonly derivedBindGroupLayouts = new Map<string, DerivedBindGroupLayoutEvent>();

  add(event: RhiCallEvent): void {
    if (event.kind === 'createRenderPipeline' || event.kind === 'createComputePipeline')
      this.pipelines.set(event.handleId, event);
    if (event.kind === 'createPipelineLayout') this.pipelineLayouts.set(event.handleId, event);
    if (event.kind === 'createShaderModule') this.shaders.set(event.handleId, event);
    if (event.kind === 'createBindGroup') this.bindGroups.set(event.handleId, event);
    if (event.kind === 'createBindGroupLayout') this.bindGroupLayouts.set(event.handleId, event);
    if (event.kind === 'getBindGroupLayout')
      this.derivedBindGroupLayouts.set(event.handleId, event);
  }

  layoutOf(bindGroup: BindGroupEvent | undefined): BindGroupLayoutEvent | undefined {
    if (bindGroup === undefined) return undefined;
    const direct = this.bindGroupLayouts.get(bindGroup.layoutHandleId);
    if (direct !== undefined) return direct;
    const derived = this.derivedBindGroupLayouts.get(bindGroup.layoutHandleId);
    if (derived === undefined) return undefined;
    const pipelineLayoutId = this.pipelines.get(derived.pipelineHandleId)?.layoutHandleId;
    if (pipelineLayoutId === undefined) return undefined;
    const bglId = this.pipelineLayouts.get(pipelineLayoutId)?.bglHandleIds[derived.index];
    return bglId === undefined ? undefined : this.bindGroupLayouts.get(bglId);
  }
}

/** TLAS build state as of the event cursor; bootstrap creates seed it. */
class TlasStates {
  readonly states = new Map<string, WorkAccelerationStructure>();

  apply(event: RhiCallEvent): void {
    if (event.kind === 'createTlas') {
      this.states.set(
        event.handleId,
        tlasState(event.handleId, event.desc.label ?? null, event.build?.instances),
      );
    }
    if (event.kind === 'buildAccelerationStructures')
      for (const { tlasHandleId, instances } of event.tlas)
        this.states.set(
          tlasHandleId,
          tlasState(tlasHandleId, this.states.get(tlasHandleId)?.label ?? null, instances),
        );
  }
}

type BuildingResource = Omit<ResourceEntry, 'consumers'> & { consumers: ResourceConsumer[] };

function unavailableResource(
  resourceId: string,
  kind: string,
  origin: ResourceEntry['origin'],
  createEventIndex: number | null,
  descriptor: JsonValue,
): BuildingResource {
  return {
    resourceId,
    kind,
    origin,
    createEventIndex,
    destroyEventIndex: null,
    descriptor,
    consumers: [],
    lifecycle: { state: 'unavailable', byteEstimate: null },
  };
}

function frameResources(tape: Tape, handles: CreatedHandleIndex, tlas: TlasStates) {
  const resources = new Map<string, BuildingResource>();
  const unseededResources: UnseededResource[] = [];
  for (const bootstrap of tape.bootstrap) {
    // Strict decoding validates each bootstrap create record against the same
    // RhiCallEvent union before FrameModel construction.
    const create = bootstrap.create as unknown as RhiCallEvent;
    handles.add(create);
    tlas.apply(create);
    if (
      (create.kind === 'createBuffer' || create.kind === 'createTexture') &&
      bootstrap.seed !== 'written' &&
      !bootstrap.initialData.some((slice) => slice.byteLength > 0)
    ) {
      unseededResources.push({
        resourceId: bootstrap.handleId,
        kind: create.kind === 'createBuffer' ? 'buffer' : 'texture',
        format: create.kind === 'createTexture' ? create.desc.format : null,
        sampleCount: create.kind === 'createTexture' ? (create.desc.sampleCount ?? 1) : 1,
        omitted: bootstrap.seed === 'omitted',
      });
    }
    resources.set(
      bootstrap.handleId,
      unavailableResource(
        bootstrap.handleId,
        bootstrap.kind,
        'bootstrap',
        null,
        jsonValue(bootstrap.create),
      ),
    );
  }
  for (const [eventIndex, event] of tape.events.entries()) {
    handles.add(event);
    const kind = resourceKindForEvent(event.kind);
    if (kind === undefined) continue;
    for (const handleId of createdHandles(event))
      resources.set(
        handleId,
        unavailableResource(handleId, kind, 'frame', eventIndex, eventDescriptor(event)),
      );
  }
  return { resources, unseededResources };
}

function applyResourceLifecycle(
  resources: Map<string, BuildingResource>,
  lifecycle: ResourceLifecycleSummary,
): void {
  for (const record of lifecycle.resources) {
    const resource = resources.get(record.handleId);
    if (resource === undefined) continue;
    resources.set(record.handleId, {
      ...resource,
      destroyEventIndex: record.destroyedEventIndex ?? null,
      lifecycle: { state: record.state, byteEstimate: record.byteEstimate },
    });
  }
}

interface BoundBindGroup {
  readonly bindGroupId: string;
  readonly dynamicOffsets: readonly number[];
}

interface BoundVertexBuffer {
  readonly bufferHandleId: string;
  readonly offset: number;
  readonly size: number | null;
}

/** Pipeline, vertex/index buffers and bind groups currently set on each pass encoder. */
class PassBindingState {
  readonly #pipeline = new Map<string, string>();
  readonly #vertexBuffers = new Map<string, Map<number, BoundVertexBuffer>>();
  readonly #indexBuffers = new Map<string, WorkEntry['indexBuffer']>();
  readonly #bindGroups = new Map<string, Map<number, BoundBindGroup>>();

  apply(event: RhiCallEvent, passHandleId: string): void {
    if (event.kind === 'resetRenderState') {
      this.#pipeline.delete(passHandleId);
      this.#vertexBuffers.delete(passHandleId);
      this.#indexBuffers.delete(passHandleId);
      this.#bindGroups.delete(passHandleId);
    }
    if (event.kind === 'setPipeline' || event.kind === 'setComputePipeline')
      this.#pipeline.set(passHandleId, event.pipelineHandleId);
    if (event.kind === 'setVertexBuffer') {
      const buffers = this.#vertexBuffers.get(passHandleId) ?? new Map();
      buffers.set(event.slot, {
        bufferHandleId: event.bufferHandleId,
        offset: event.offset ?? 0,
        size: event.size ?? null,
      });
      this.#vertexBuffers.set(passHandleId, buffers);
    }
    if (event.kind === 'setIndexBuffer')
      this.#indexBuffers.set(passHandleId, {
        bufferHandleId: event.bufferHandleId,
        format: event.format,
        offset: event.offset ?? 0,
        size: event.size ?? null,
      });
    if (event.kind === 'setBindGroup') {
      const groups = this.#bindGroups.get(passHandleId) ?? new Map();
      groups.set(event.index, {
        bindGroupId: event.bindGroupHandleId,
        dynamicOffsets: event.dynamicOffsets ?? [],
      });
      this.#bindGroups.set(passHandleId, groups);
    }
  }

  pipeline(passHandleId: string): string | undefined {
    return this.#pipeline.get(passHandleId);
  }

  bindGroups(passHandleId: string): ReadonlyMap<number, BoundBindGroup> {
    return this.#bindGroups.get(passHandleId) ?? new Map();
  }

  vertexBuffers(passHandleId: string): WorkEntry['vertexBuffers'] {
    return [...(this.#vertexBuffers.get(passHandleId)?.entries() ?? [])].map(([slot, buffer]) => ({
      slot,
      ...buffer,
    }));
  }

  indexBuffer(passHandleId: string): WorkEntry['indexBuffer'] {
    return this.#indexBuffers.get(passHandleId) ?? null;
  }
}

function workBindings(
  groups: ReadonlyMap<number, BoundBindGroup>,
  pipeline: WorkPipeline,
  handles: CreatedHandleIndex,
  tlasStates: ReadonlyMap<string, WorkAccelerationStructure>,
): WorkBinding[] {
  const bindings: WorkBinding[] = [];
  let declared: ReadonlyMap<string, BindingAccess> | undefined;
  for (const [groupIndex, { bindGroupId, dynamicOffsets }] of groups) {
    const bindGroup = handles.bindGroups.get(bindGroupId);
    const layout = handles.layoutOf(bindGroup);
    const dynamicOffsetByBinding = dynamicOffsetsByBinding(layout, dynamicOffsets);
    for (const [entryIndex, resourceId] of bindGroup?.resourceHandleIds.entries() ?? []) {
      const entry = bindGroup?.entries[entryIndex];
      bindings.push({
        groupIndex,
        binding: entry?.binding ?? entryIndex,
        bindGroupId,
        resourceId: resourceId ?? null,
        resourceKind: entry?.resourceKind ?? null,
        bufferOffset: entry?.bufferOffset ?? null,
        bufferSize: entry?.bufferSize ?? null,
        dynamicOffset: dynamicOffsetByBinding?.get(entry?.binding ?? entryIndex) ?? null,
        access: bindingAccess(layout, entry?.binding ?? entryIndex, () => {
          declared ??= wgslBindingAccess(pipeline.shaders.map((shader) => shader.source));
          return declared.get(`${groupIndex}:${entry?.binding ?? entryIndex}`);
        }),
        ...accelerationStructureBinding(entry?.resourceKind, resourceId, tlasStates),
      });
    }
  }
  return bindings;
}

function workAttachments(attachment: FramePass | undefined): WorkEntry['attachments'] {
  if (attachment === undefined) return null;
  return {
    colorViewHandleIds: attachment.colorAttachmentViewHandleIds,
    colorResolveViewHandleIds: attachment.colorAttachmentResolveViewHandleIds,
    colorDepthSlices: attachment.colorAttachmentDepthSlices,
    depthStencilViewHandleId: attachment.depthStencilViewHandleId,
  };
}

function frameWorks(
  index: TapeIndex,
  events: readonly RhiCallEvent[],
  resources: ReadonlyMap<string, BuildingResource>,
  handles: CreatedHandleIndex,
  tlas: TlasStates,
  passes: readonly FramePass[],
): WorkEntry[] {
  const works: WorkEntry[] = [];
  const state = new PassBindingState();
  let passCursor = 0;

  for (const [eventIndex, event] of events.entries()) {
    if (event === undefined) continue;
    tlas.apply(event);
    const passHandleId = 'passHandleId' in event ? event.passHandleId : '';
    state.apply(event, passHandleId);
    const work = index.works[works.length];
    const workIndex = work?.eventIndex === eventIndex ? work.workIndex : null;
    const access = handleAccess(event);
    for (const id of access.read)
      resources.get(id)?.consumers.push({ eventIndex, workIndex, access: 'read' });
    for (const id of access.written)
      resources.get(id)?.consumers.push({ eventIndex, workIndex, access: 'write' });
    if (work?.eventIndex !== eventIndex) continue;
    while (
      passCursor < passes.length &&
      (passes[passCursor]?.passIndex ?? Infinity) < work.passIndex
    )
      passCursor++;
    const pass = passes[passCursor];
    const pipeline = workPipeline(state.pipeline(passHandleId), handles.pipelines, handles.shaders);
    works.push({
      ...work,
      // frameCommands emits exactly one command per tape event, in order.
      commandIndex: eventIndex,
      drawCall: eventDescriptor(event),
      pipeline,
      bindings: workBindings(state.bindGroups(passHandleId), pipeline, handles, tlas.states),
      vertexBuffers: state.vertexBuffers(passHandleId),
      indexBuffer: state.indexBuffer(passHandleId),
      attachments: workAttachments(pass?.passIndex === work.passIndex ? pass : undefined),
    });
  }
  return works;
}

export function buildFrameModel(tape: Tape): FrameModel {
  const index = buildTapeIndex(tape);
  const events = tape.events;
  const { commands, passCommandIndices } = frameCommands(index, events);
  const handles = new CreatedHandleIndex();
  const tlas = new TlasStates();
  const { resources, unseededResources } = frameResources(tape, handles, tlas);
  const lifecycle = buildResourceLifecycle(tape);
  applyResourceLifecycle(resources, lifecycle);
  const passes = index.passes.map((pass) =>
    framePass(pass, events[pass.beginEventIndex], passCommandIndices[pass.passIndex] ?? []),
  );
  const works = frameWorks(index, events, resources, handles, tlas, passes);
  return {
    unseededResources,
    commands,
    passes,
    resources: [...resources.values()],
    resourceLifecycle: lifecycle,
    works,
  };
}

/** A byte estimate that distinguishes known descriptor size from unavailable GPU facts. */
export type ResourceByteEstimate =
  | {
      readonly status: 'known';
      readonly bytes: number;
      readonly basis: 'buffer-descriptor' | 'texture-tight-layout';
    }
  | {
      readonly status: 'unavailable';
      readonly reason:
        | 'non-memory-resource'
        | 'unsupported-texture-dimension'
        | 'unsupported-texture-format'
        | 'invalid-texture-size';
    };

export type ResourceKind =
  | 'buffer'
  | 'texture'
  | 'texture-view'
  | 'sampler'
  | 'bind-group-layout'
  | 'bind-group'
  | 'pipeline-layout'
  | 'render-pipeline'
  | 'compute-pipeline'
  | 'shader-module';

export type ResourceOrigin = 'engine' | 'swapchain';

export interface ResourceLifecycleEntry {
  readonly handleId: HandleId;
  readonly kind: ResourceKind;
  readonly origin: ResourceOrigin;
  readonly state: 'live' | 'destroyed';
  readonly createdEventIndex: number | null;
  readonly destroyedEventIndex?: number;
  readonly byteEstimate: ResourceByteEstimate;
}

export interface ResourceLifecycleSummary {
  /** This is the resource closure represented by the tape, not the whole device heap. */
  readonly scope: 'captured-tape-resource-closure';
  readonly counts: {
    readonly created: number;
    readonly destroyed: number;
    readonly live: number;
    /** Maximum API-observed live resources within this captured closure. */
    readonly peakLive: number;
    readonly destroyEvents: number;
    readonly unknownDestroyEvents: number;
  };
  readonly bytes: {
    readonly knownCreated: number;
    readonly knownDestroyed: number;
    readonly knownLive: number;
    /** Maximum simultaneously live descriptor payload; excludes unknown driver bytes. */
    readonly knownPeak: number;
    readonly unavailableCreated: number;
    readonly unavailableDestroyed: number;
    readonly unavailableLive: number;
    readonly unavailablePeak: number;
  };
  readonly originBreakdown: Readonly<
    Record<
      ResourceOrigin,
      {
        readonly created: number;
        readonly destroyed: number;
        readonly live: number;
        readonly knownCreated: number;
        readonly knownDestroyed: number;
        readonly knownLive: number;
        readonly unavailableCreated: number;
        readonly unavailableDestroyed: number;
        readonly unavailableLive: number;
      }
    >
  >;
  readonly availability: {
    readonly destroy: 'observed-buffer-texture';
    readonly retire: 'unavailable';
    readonly driverAllocation: 'unavailable';
  };
  readonly resources: readonly ResourceLifecycleEntry[];
}

function estimateBytes(event: RhiCallEvent): ResourceByteEstimate {
  if (event.kind === 'createBuffer') {
    return { status: 'known', bytes: event.desc.size, basis: 'buffer-descriptor' };
  }
  if (event.kind !== 'createTexture') {
    return { status: 'unavailable', reason: 'non-memory-resource' };
  }

  const dimension = event.desc.dimension ?? '2d';
  const size = projectTextureExtent(event.desc.size);
  if (size === undefined) return { status: 'unavailable', reason: 'invalid-texture-size' };
  if (dimension === '3d') {
    const total3d = computeTexture3dTotalBytes(
      event.desc.format,
      size.width,
      size.height,
      size.layerCount,
      event.desc.mipLevelCount ?? 1,
    );
    if (total3d === undefined) {
      return { status: 'unavailable', reason: 'unsupported-texture-format' };
    }
    return {
      status: 'known',
      bytes: total3d * (event.desc.sampleCount ?? 1),
      basis: 'texture-tight-layout',
    };
  }
  const layers = dimension === '1d' ? 1 : size.layerCount;
  const layout = computeTextureLayout(
    event.desc.format,
    size.width,
    size.height,
    layers,
    event.desc.mipLevelCount ?? 1,
  );
  if (layout === undefined) return { status: 'unavailable', reason: 'unsupported-texture-format' };
  return {
    status: 'known',
    bytes: layout.totalBytes * (event.desc.sampleCount ?? 1),
    basis: 'texture-tight-layout',
  };
}

const LIFECYCLE_RESOURCE_KINDS: Partial<Record<RhiCallEvent['kind'], ResourceKind>> = {
  createBuffer: 'buffer',
  createTexture: 'texture',
  createTextureView: 'texture-view',
  createSampler: 'sampler',
  createBindGroupLayout: 'bind-group-layout',
  createBindGroup: 'bind-group',
  createPipelineLayout: 'pipeline-layout',
  createRenderPipeline: 'render-pipeline',
  createComputePipeline: 'compute-pipeline',
  createShaderModule: 'shader-module',
};

function resourceIdentity(
  event: RhiCallEvent,
): { readonly kind: ResourceKind; readonly handleId: HandleId } | undefined {
  const kind = LIFECYCLE_RESOURCE_KINDS[event.kind];
  const [handleId] = createdHandles(event);
  return kind === undefined || handleId === undefined ? undefined : { kind, handleId };
}

function emptyOriginCounters() {
  return {
    created: 0,
    destroyed: 0,
    live: 0,
    knownCreated: 0,
    knownDestroyed: 0,
    knownLive: 0,
    unavailableCreated: 0,
    unavailableDestroyed: 0,
    unavailableLive: 0,
  };
}

function addBytes(
  bytes: { known: number; unavailable: number },
  estimate: ResourceByteEstimate,
): void {
  if (estimate.status === 'known') bytes.known += estimate.bytes;
  else bytes.unavailable++;
}

function accumulateOrigin(
  byOrigin: ReturnType<typeof emptyOriginCounters>,
  destroyed: boolean,
  estimate: ResourceByteEstimate,
): void {
  byOrigin.created++;
  if (destroyed) byOrigin.destroyed++;
  else byOrigin.live++;
  if (estimate.status === 'known') {
    byOrigin.knownCreated += estimate.bytes;
    if (destroyed) byOrigin.knownDestroyed += estimate.bytes;
    else byOrigin.knownLive += estimate.bytes;
  } else {
    byOrigin.unavailableCreated++;
    if (destroyed) byOrigin.unavailableDestroyed++;
    else byOrigin.unavailableLive++;
  }
}

/** Join initial v7 ownership to frame events; bootstrap creation has no frame event index. */
export function buildResourceLifecycle(
  tape: Pick<Tape, 'bootstrap' | 'events'>,
): ResourceLifecycleSummary {
  const { events } = tape;
  const records = new Map<
    HandleId,
    {
      readonly kind: ResourceKind;
      readonly origin: ResourceOrigin;
      readonly createdEventIndex: number | null;
      readonly byteEstimate: ResourceByteEstimate;
      destroyedEventIndex?: number;
    }
  >();
  const origins = new Map<HandleId, ResourceOrigin>();
  let destroyEvents = 0;
  let unknownDestroyEvents = 0;
  let liveCount = 0;
  let peakLive = 0;
  let knownLive = 0;
  let knownPeak = 0;
  let unavailableLive = 0;
  let unavailablePeak = 0;

  const recordCreate = (event: RhiCallEvent, eventIndex: number | null): boolean => {
    const identity = resourceIdentity(event);
    if (identity === undefined) return false;
    const origin: ResourceOrigin =
      event.kind === 'createTexture' && event.origin === 'swapchain'
        ? 'swapchain'
        : event.kind === 'createTextureView'
          ? (origins.get(event.sourceHandleId) ?? 'engine')
          : 'engine';
    origins.set(identity.handleId, origin);
    const byteEstimate = estimateBytes(event);
    records.set(identity.handleId, {
      kind: identity.kind,
      origin,
      createdEventIndex: eventIndex,
      byteEstimate,
    });
    liveCount++;
    if (byteEstimate.status === 'known') knownLive += byteEstimate.bytes;
    else unavailableLive++;
    peakLive = Math.max(peakLive, liveCount);
    knownPeak = Math.max(knownPeak, knownLive);
    unavailablePeak = Math.max(unavailablePeak, unavailableLive);
    return true;
  };
  for (const resource of tape.bootstrap)
    recordCreate(resource.create as unknown as RhiCallEvent, null);
  for (let eventIndex = 0; eventIndex < events.length; eventIndex++) {
    const event = events[eventIndex];
    if (event === undefined || recordCreate(event, eventIndex)) continue;
    if (event.kind !== 'destroyBuffer' && event.kind !== 'destroyTexture') continue;
    destroyEvents++;
    const record = records.get(event.handleId);
    const expectedKind = event.kind === 'destroyBuffer' ? 'buffer' : 'texture';
    if (
      record === undefined ||
      record.kind !== expectedKind ||
      record.destroyedEventIndex !== undefined
    ) {
      unknownDestroyEvents++;
      continue;
    }
    record.destroyedEventIndex = eventIndex;
    liveCount--;
    if (record.byteEstimate.status === 'known') knownLive -= record.byteEstimate.bytes;
    else unavailableLive--;
  }

  const resources: ResourceLifecycleEntry[] = [];
  const createdBytes = { known: 0, unavailable: 0 };
  const destroyedBytes = { known: 0, unavailable: 0 };
  const liveBytes = { known: 0, unavailable: 0 };
  const originBreakdown: Record<ResourceOrigin, ReturnType<typeof emptyOriginCounters>> = {
    engine: emptyOriginCounters(),
    swapchain: emptyOriginCounters(),
  };
  let destroyed = 0;

  for (const [handleId, record] of records) {
    const isDestroyed = record.destroyedEventIndex !== undefined;
    const state = isDestroyed ? 'destroyed' : 'live';
    if (isDestroyed) destroyed++;
    addBytes(createdBytes, record.byteEstimate);
    addBytes(isDestroyed ? destroyedBytes : liveBytes, record.byteEstimate);
    accumulateOrigin(originBreakdown[record.origin], isDestroyed, record.byteEstimate);
    resources.push({
      handleId,
      kind: record.kind,
      origin: record.origin,
      state,
      createdEventIndex: record.createdEventIndex,
      ...(record.destroyedEventIndex === undefined
        ? {}
        : { destroyedEventIndex: record.destroyedEventIndex }),
      byteEstimate: record.byteEstimate,
    });
  }

  return {
    scope: 'captured-tape-resource-closure',
    counts: {
      created: resources.length,
      destroyed,
      live: resources.length - destroyed,
      peakLive,
      destroyEvents,
      unknownDestroyEvents,
    },
    bytes: {
      knownCreated: createdBytes.known,
      knownDestroyed: destroyedBytes.known,
      knownLive: liveBytes.known,
      knownPeak,
      unavailableCreated: createdBytes.unavailable,
      unavailableDestroyed: destroyedBytes.unavailable,
      unavailableLive: liveBytes.unavailable,
      unavailablePeak,
    },
    originBreakdown,
    availability: {
      destroy: 'observed-buffer-texture',
      retire: 'unavailable',
      driverAllocation: 'unavailable',
    },
    resources,
  };
}
