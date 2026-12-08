import { runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { EntityHandle, World } from '@forgeax/engine-ecs';
import type {
  RenderFeaturePlan,
  RenderFeaturePlanContext,
  RenderFeatureSubmission,
} from '@forgeax/engine-render';
import { MeshFilter } from '@forgeax/engine-render';
import { ownRenderFeatureProgramData } from '@forgeax/engine-render/internal';
import { GlobalTransform } from '@forgeax/engine-scene';
import {
  err,
  type MaterialAsset,
  type MaterialSceneDepth,
  type MeshAsset,
  ok,
} from '@forgeax/engine-types';
import type { VfxDataInterfaceResource, VfxDataInterfaceTextureView } from '@forgeax/engine-vfx';
import {
  buildVfxRecoveryIntents,
  exactVfxRecoveryInputs,
  isParticleTopologyRenderer,
  isVfxFieldTransform,
  ParticleEffectPlayer,
  ParticleEffectWorldBounds,
  requiresExactVfxRecovery,
  type VfxGpuTickIntent as SourceVfxGpuTickIntent,
  VFX_GPU_EVENT_OUTPUT,
  VFX_GPU_OUTPUT_HEADER_BYTES,
  VFX_GPU_RUNTIME_RESOURCE_KEY,
  VFX_PARTICLE_CORE_STRIDE,
  type VfxDataInterfaceError,
  type VfxDataInterfaceRecoveryLease,
  type VfxGpuEffectAsset,
  type VfxGpuEventOutput,
  type VfxGpuRecoveryContext,
  type VfxGpuRecoveryError,
  type VfxGpuRuntime,
} from '@forgeax/engine-vfx';
import { RenderFeatureStageFailedError } from '../../../render/src/errors/render';
import type { RenderFeatureGpuProgramDescriptor } from '../../../render/src/features/prepared-gpu-work';
import {
  compileVfxComputeBatchProgram,
  type VfxComputeBatchProgram,
} from './batched-compute-program.js';
import type { ParticleRenderCamera } from './camera.js';
import { createVfxDirectComputeFrame } from './direct-compute-frame.js';
import {
  createVfxEmitterProgramOwner,
  emitterComputeProgram,
  emitterHasNoProviders,
  emitterStagePlan,
  reflectedDataInterfaceRequirements,
  simulationDispatches,
  WORKGROUP_SIZE,
} from './emitter-program.js';
import { createEmitterVisibility } from './emitter-visibility.js';
import { projectVfxEntryPointLayouts } from './entry-point-layouts';
import {
  encodeEventBuffer,
  eventCapacity,
  eventInputCapacity,
  VFX_EVENT_BYTES,
  VFX_EVENT_INPUT_BYTES,
} from './event-resources.js';
import { createVfxForceFieldPreparation } from './force-fields.js';
import {
  emptyVfxFramePlan,
  isEmptyVfxSource,
  vfxFrameAssetDependencies,
  vfxFrameRequiresPreparation,
} from './frame-admission.js';
import { createVfxGpuEventReadbacks, type VfxGpuOutputBatch } from './gpu-event-readbacks.js';
import {
  type EmitterGroup,
  type EmitterPreparation,
  type EmitterStream,
  type GroupNames,
  groupNames,
  type IntentOutcome,
  type IntentOutcomeState,
  type PlannedIntent,
  type ProgramRecord,
  planResolver,
  type RendererNames,
  type RuntimeState,
  rendererNames,
  type SharedViewProgram,
  type StreamRecord,
  type TickNames,
  tickNames,
} from './gpu-particle-stream-state.js';

import { submittedObservation, type VfxRenderObservation } from './inspect.js';
import { createVfxInstanceArena, type VfxArenaInstance } from './instance-arena.js';
import {
  adoptSubmittedRetained,
  createQueuedIntentResolution,
  createRecentQueuedIntents,
  createVfxIntentPayloads,
  createVfxIntentPublication,
  publishQueuedIntents,
  resolveRetainedIntent,
  retainedStreamKey,
  type VfxIntentReference,
} from './intent-publication.js';
import { isHostParticleMaterialSource, projectParticleMaterial } from './material-source.js';
import {
  createTopologyResourcePlan,
  PARTICLE_INPUT_SHADER_IDENTIFIERS,
  PARTICLE_SHADER_IDENTIFIERS,
  PARTICLE_UNLIT_MESH_SHADER_IDENTIFIERS,
  PARTICLE_WATER_SPHERE_SHADER_IDENTIFIER,
  particleMaterialPass,
  particleMaterialSceneDepthBinding,
  particleMaterialUsesBindings,
  particleMeshIndices,
  particleMeshVerticesCached,
  particleRendererRenderState,
  prepareParticleMaterialInputs,
} from './particle-resources.js';
import {
  BILLBOARD_INSTANCE_BYTES,
  batchStorageSizes,
  COUNTERS_BYTES,
  type ComputeDispatch,
  coalesceComputeWork,
  compareSharedDeclarations,
  computeBindingEntries,
  createInterner,
  fieldBufferName,
  MESH_INSTANCE_BYTES,
  maxRendererInputBytes,
  meshDrawRange,
  NO_DATA_INTERFACES,
  type ParticleVertexLayout,
  type PlanPass,
  type PlanResource,
  particleInstanceBytes,
  particleScratchBytes,
  particleVertexLayout,
  planName,
  preparedDataInterfaceResource,
  preparedWaterSurfaceResources,
  projectionDispatches,
  type RasterDraw,
  type RasterPass,
  type RendererOwnedDataInterface,
  rendererIndirectWords,
  requiredRange,
  sharedDataInterfaceResource,
  vertexLayoutId,
  viewBindingValues,
} from './plan-declarations.js';
import {
  directProjectionRows,
  directSimulationRanges,
  type GraphicsProgramDescriptor,
  graphicsProgramDescriptor,
  materialBindingValues,
  NO_COPIES,
  particleBindingValues,
  planObservation,
  STORAGE_USAGE,
  sameEntries,
  simulationEntries,
} from './plan-memos.js';
import {
  compareKeys,
  type GroupDeclarationRanges,
  remapTickPassRanges,
  reorderDeclarations,
  reorderStreamTickBlocks,
} from './plan-order.js';
import { resolveDataInterfaces, resolveFields } from './provider-resolution.js';
import { coalesceVfxRasterPasses } from './raster-passes.js';
import {
  type RetainedEmitterResources,
  retainEmitterResources,
  retainProjectionResources,
  uploadEmitterResource,
} from './retained-emitter-resources.js';
import {
  createRuntimeStorage,
  RUNTIME_BYTES,
  runtimeData,
  WATER_GRID_EMISSION_BYTES,
  waterGridEmissionData,
} from './runtime-uniform.js';
import { shareVfxGraphicsPrograms, vfxGraphicsProgramKey } from './shared-graphics-programs.js';
import type { VfxValidatedStagePlan } from './stage-plan.js';
import { retainTickCapacity } from './tick-capacity.js';

const IDENTITY_MATRIX = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const EMPTY_FIELDS: ReadonlySet<string> = new Set();
const NO_PREPARATION_PLAYERS: ReadonlySet<EntityHandle> = new Set();

function preparationPlayerSet(players?: readonly EntityHandle[]): ReadonlySet<EntityHandle> {
  return players === undefined || players.length === 0 ? NO_PREPARATION_PLAYERS : new Set(players);
}

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}

function makeWeakIdAssigner<K extends object>(): (key: K) => number {
  const ids = new WeakMap<K, number>();
  let next = 0;
  return (key: K) => {
    const prior = ids.get(key);
    if (prior !== undefined) return prior;
    const assigned = next++;
    ids.set(key, assigned);
    return assigned;
  };
}

function emptyObservation(frameNumber: number): VfxRenderObservation {
  return Object.freeze({ frameNumber, dispatches: 0, indirectDraws: 0, subjectOutputs: 0 });
}

function pruneWeakRefs<T extends object>(map: Map<number, WeakRef<T>>): void {
  for (const [id, ref] of map) if (!ref.deref()) map.delete(id);
}

type BufferResource = Extract<PlanResource, { readonly kind: 'buffer' }>;

function bufferResource(
  name: string,
  size: number,
  usage: BufferResource['usage'],
  data?: BufferResource['data'],
): BufferResource {
  return data === undefined
    ? { kind: 'buffer', name, size, usage }
    : { kind: 'buffer', name, size, usage, data };
}

export {
  type BillboardAdvancedSample,
  createVfxRenderInspectSnapshot,
  resolveBillboardAdvancedState,
  topologyRecoveryHint,
  type VfxRenderInspectInput,
  type VfxRenderObservation,
} from './inspect.js';

export function gpuParticleRenderFeature(
  options: GpuParticleFeatureOptions,
): VfxParticleRenderFeature {
  const gpuEventReadbacks = createVfxGpuEventReadbacks();
  const sourceEventStreams = new Map<number, WeakRef<VfxGpuEventOutput>>();
  const worldInterfaces = new Map<number, WeakRef<VfxDataInterfaceOwner>>();
  const interfacesFor = (entry: Pick<ExtractedWorld, 'worldId'>) =>
    worldInterfaces.get(entry.worldId)?.deref() ?? options.dataInterfaces;
  const packArenas = options.instanceArenas === true ? createVfxInstanceArena() : undefined;
  const pendingFrames = new Map<
    number,
    {
      readonly receipt?:
        | {
            readonly runtimeId: number;
            readonly ledger: RuntimeState['submitted'];
            readonly rebuilt: boolean;
            readonly outcomes: readonly IntentOutcome[];
            readonly gpuEvents: readonly VfxGpuOutputBatch[];
            readonly requiredPasses: readonly string[];
            readonly observation: VfxRenderObservation;
          }
        | undefined;
      readonly fields: ReadonlySet<string>;
      readonly generation: number;
    }
  >();
  const prepareFields = createVfxForceFieldPreparation();
  const uploadedFields = new Map<string, number>();
  const runtimeStates = new Map<number, RuntimeState>();
  const emitterPrograms = createVfxEmitterProgramOwner(
    immutableEmitters,
    emitterComputeProgram,
    compileVfxComputeBatchProgram,
  );
  const computeProgramIds = new WeakMap<object, number>();
  let nextComputeProgramId = 0;
  type ComputeBindings = Extract<PlanResource, { readonly kind: 'compute-bindings' }>;
  let bindingLayouts = new Map<
    string,
    { readonly emitter: VfxGpuTickIntent['emitter']; readonly resource: ComputeBindings }
  >();
  type StaticBuffer = Extract<PlanResource, { readonly kind: 'buffer' }>;
  let bufferLayouts = new Map<string, StaticBuffer>();
  let spareBindingLayouts: typeof bindingLayouts = new Map();
  let spareBufferLayouts: typeof bufferLayouts = new Map();
  const freshBindingLayouts = (): typeof bindingLayouts => {
    spareBindingLayouts.clear();
    return spareBindingLayouts;
  };
  const runtimeState = (identity: number): RuntimeState =>
    getOrCreate(runtimeStates, identity, () => ({
      submittedDeviceGeneration: undefined,
      submitted: undefined,
      emitters: new Map(),
      resolution: undefined,
      keys: undefined,
    }));
  const sourceRuntimes = new Map<number, VfxGpuRuntime>();
  const adoptedRetained = new Map<string, number>();
  const intentPublication = createVfxIntentPublication();
  const intentPayloads = createVfxIntentPayloads();
  let receiverSession: string | undefined;
  const recentQueued = createRecentQueuedIntents<PublishedIntent>();
  const receivedRetained = new Map<
    string,
    { readonly sequence: number; readonly intent: PublishedIntent }
  >();
  let lastObservation = emptyObservation(-1);
  let nextEmitterResourceId = 0;
  let planSerial = 0;
  let planningStarted = false;
  const STREAM_RETENTION_PLANS = 8;
  const emitterResource = (states: RuntimeState['emitters'], key: string) => {
    const state = getOrCreate(states, key, () => ({
      id: nextEmitterResourceId++,
      tickCapacity: 0,
      tickWindowPeak: 1,
      tickWindowStart: planSerial,
      seen: planSerial,
    }));
    state.seen = planSerial;
    return state;
  };
  const streamKeys = (
    state: RuntimeState,
    world: number,
    renderGeneration: number,
    runtime: number,
  ) => {
    let cache = state.keys;
    if (cache?.worldId !== world || cache.renderGeneration !== renderGeneration) {
      cache = {
        worldId: world,
        renderGeneration,
        groupPrefix:
          `vfx.w-${planName(world.toString(36), 8)}.` +
          `a-${planName(runtime.toString(36), 8)}.` +
          `r-${renderGeneration}.p-`,
        players: new Map(),
      };
      state.keys = cache;
    }
    const keys = cache;
    const stream = (player: EntityHandle, emitterId: string): StreamRecord => {
      const playerId = Number(player);
      const emitters = getOrCreate(keys.players, playerId, () => new Map());
      const record = getOrCreate(emitters, emitterId, () => {
        const baseKey = `${world}:${renderGeneration}:${playerId}:${emitterId}`;
        return {
          player: playerId,
          emitterId,
          stateKey: `${playerId}:${emitterId}`,
          baseKey,
          streamKey: `${runtime}:${baseKey}`,
          programs: new Map(),
          owners: new Map(),
          seen: planSerial,
        };
      });
      record.seen = planSerial;
      return record;
    };
    const program = (record: StreamRecord, fingerprint: string): ProgramRecord => {
      let program = record.programs.get(fingerprint);
      const resourceKey = program?.resourceKey ?? `${record.baseKey}:${fingerprint}`;
      const resource = emitterResource(state.emitters, resourceKey);
      if (program?.resource !== resource) {
        program = {
          key:
            keys.groupPrefix +
            `${planName(record.player.toString(36), 16)}.e-${resource.id.toString(36)}`,
          resourceKey,
          resource,
          instances: new Map(),
        };
        record.programs.set(fingerprint, program);
      }
      return program;
    };
    const owner = (record: StreamRecord, program: string): string =>
      getOrCreate(
        record.owners,
        program,
        () => `${runtime}:${renderGeneration}:${record.player}:${record.emitterId}:${program}`,
      );
    const instance = (
      record: StreamRecord,
      group: ProgramRecord,
      program: string,
    ): VfxArenaInstance =>
      getOrCreate(group.instances, program, () => ({
        prefix: group.key,
        program: `${program}.a-${runtime}.r-${renderGeneration}`,
        owner: owner(record, program),
      }));
    return { stream, program, owner, instance };
  };
  const pruneStreamKeys = (state: RuntimeState) => {
    const keys = state.keys;
    if (keys === undefined) return;
    for (const [player, emitters] of keys.players) {
      for (const [id, record] of emitters) {
        for (const [fingerprint, program] of record.programs)
          if (state.emitters.get(program.resourceKey) !== program.resource)
            record.programs.delete(fingerprint);
        if (record.programs.size === 0 && record.seen + STREAM_RETENTION_PLANS < planSerial)
          emitters.delete(id);
      }
      if (emitters.size === 0) keys.players.delete(player);
    }
  };
  const internedId = createInterner();
  const sharedProgramNames: string[] = [];
  const sharedProgramName = (id: number): string =>
    (sharedProgramNames[id] ??= `vfx.compute-program-${id}`);
  const worldId = makeWeakIdAssigner<World>();
  const runtimeId = makeWeakIdAssigner<VfxGpuRuntime>();
  type StreamKeys = ReturnType<typeof streamKeys>;
  type ResourceCopy = Extract<PlanPass, { kind: 'copy' }>['copies'][number];
  type ComputeProgramResource = Extract<PlanResource, { readonly kind: 'compute-program' }>;
  type NativePlan = ReturnType<NonNullable<RenderFeaturePlanContext['createNativePlan']>>;
  type RetainedArenaFrame = ReturnType<NonNullable<typeof packArenas>['beginRetainedFrame']>;
  type PlanView = RenderFeaturePlanContext['views'][number];
  type PlanTarget = PlanView['targets'][number];
  type RetainedProjection = NonNullable<ReturnType<typeof retainProjectionResources>>;
  /** Ledgers shared by every world resolved from one published frame. */
  interface FrameResolution {
    readonly context: RenderFeaturePlanContext;
    readonly emitterVisible: ReturnType<typeof createEmitterVisibility>;
    /** Retained streams this plan saw, published or cached. */
    readonly liveRetained: Set<string>;
    /** Per runtime, retained streams with neither a published nor a cached intent. */
    readonly missingRetained: Map<number, string[]>;
    /** Per runtime, queued intent references without a cached payload. */
    readonly missingIntents: Map<number, number[]>;
    readonly keys: Map<ExtractedWorld, StreamKeys>;
  }
  interface ViewWork {
    readonly view: PlanView;
    readonly resources: PlanResource[];
    readonly passes: PlanPass[];
    readonly opaque: RasterPass[];
    readonly blended: RasterPass[];
    readonly colorTarget: PlanTarget | undefined;
    readonly depthTarget: PlanTarget | undefined;
    /** Frozen raster attachment state shared by every draw of this view. */
    readonly attachments: {
      readonly color: RasterPass['colorAttachments'];
      readonly depth: RasterPass['depthStencilAttachment'];
      readonly sampled: readonly string[] | undefined;
    };
    /** Mesh geometry declared once per view, keyed by world, mesh source and vertex layout. */
    readonly meshGeometry: Map<string, SharedMeshGeometry>;
    /** Graphics programs and bindings declared once per view, keyed by shared program name. */
    readonly graphics: Map<string, SharedViewProgram>;
    readonly shared: PlanResource[];
  }
  interface FramePlan {
    readonly resolution: FrameResolution;
    readonly frame: ExtractedFrame;
    readonly runtimeScratch: ReturnType<typeof createRuntimeStorage>;
    readonly nativePlan: NativePlan | undefined;
    readonly resourceAdmission: NativePlan['resourceAdmission'];
    retainedArena: RetainedArenaFrame | undefined;
    readonly directCompute: ReturnType<typeof createVfxDirectComputeFrame>;
    readonly resources: PlanResource[];
    readonly passes: PlanPass[];
    readonly viewWork: readonly ViewWork[];
    readonly arenaInstances: VfxArenaInstance[];
    readonly sharedDataInterfaces: Map<string, PlanResource>;
    readonly sharedComputePrograms: Map<number, ComputeProgramResource>;
    readonly privateComputePrograms: Set<string>;
    readonly fieldNames: Set<string>;
    readonly nextBindingLayouts: typeof bindingLayouts;
    readonly groups: Map<string, EmitterGroup>;
    readonly streams: Map<string, EmitterStream>;
    readonly outcomes: IntentOutcome[];
    readonly liveArenaOwners: Set<string>;
    readonly emitterFacts: Map<ExtractedWorld, Map<VfxGpuTickIntent['emitter'], EmitterFrameFacts>>;
    resetZeroBytes: number;
  }
  interface GroupFacts {
    readonly group: EmitterGroup;
    readonly first: PlannedIntent | undefined;
    readonly firstIntent: VfxGpuTickIntent | EmitterPreparation;
    readonly latest: PlannedIntent | undefined;
    readonly latestTransform: Float32Array;
    readonly source: ExtractedEmitterState | undefined;
    readonly renderEnabled: boolean;
    readonly names: GroupNames;
    readonly sharedProgramId: number | undefined;
    readonly computeProgramName: string;
    readonly arenaInstance: VfxArenaInstance;
    readonly capacity: number;
    readonly renderers: readonly ParticleRenderer[];
    readonly meshes: readonly (MeshAsset | undefined)[];
    readonly meshKeys: readonly (string | number | undefined)[];
    readonly preparedProgram: ReturnType<typeof emitterPrograms>;
    readonly batchProgram: VfxComputeBatchProgram | undefined;
    readonly computeProgram: RenderFeatureGpuProgramDescriptor;
    readonly parameterBytes: number;
    readonly customStride: number;
    readonly hasEvents: boolean;
    readonly entryPoints: ReadonlySet<string>;
    readonly maxParticleInputBytes: number;
    readonly sharedInstanceBytes: number;
    readonly scratchBytes: number;
    readonly eventBufferBytes: number;
    readonly emitterFacts: EmitterFrameFacts;
    resetCopyList: ResourceCopy[] | undefined;
  }
  interface EmitterFrameFacts {
    readonly sharedProgramId: number | undefined;
    readonly sharedProgramName: string | undefined;
    readonly noProviders: boolean;
    readonly preparedProgram: ReturnType<typeof emitterPrograms>;
    readonly maxParticleInputBytes: number;
    readonly customStride: number;
    readonly batchCandidate: VfxComputeBatchProgram | undefined;
    readonly ordinaryComputeProgram: RenderFeatureGpuProgramDescriptor;
    readonly parameterBytes: number;
    readonly hasEvents: boolean;
    readonly entryPoints: ReadonlySet<string>;
    readonly sharedInstanceBytes: number;
    readonly scratchBytes: number;
    readonly eventBufferBytes: number;
    readonly resetZeroBytes: number;
    readonly hasMeshRenderer: boolean;
    readonly noMeshKeys: readonly undefined[];
    readonly dataInterfaceFree: boolean;
    readonly indirect: {
      readonly meshes: readonly (MeshAsset | undefined)[];
      readonly words: Uint32Array | undefined;
    }[];
    readonly renderers: (RendererFrameFacts | RenderFeatureStageFailedError | undefined)[];
  }
  interface RendererFrameFacts {
    readonly mesh: MeshAsset | undefined;
    readonly batch: VfxComputeBatchProgram | undefined;
    readonly statics: RendererStatics;
    readonly singleProjection: string | undefined;
    readonly dispatches: ComputeDispatch[];
  }
  interface GroupDataInterfaces {
    readonly bindings: Record<number, string>;
    readonly tickBindings?: ReadonlyMap<number, Readonly<Record<number, string>>>;
    readonly fieldBinding: number | undefined;
    readonly resources: PlanResource[];
  }
  interface GroupPlan extends GroupFacts {
    readonly dataInterfaces: GroupDataInterfaces;
    readonly indirectWords: Uint32Array;
    readonly programDeclaration: ComputeProgramResource;
    readonly retained: RetainedEmitterResources | undefined;
  }
  interface GroupView {
    readonly work: ViewWork;
    readonly camera: ParticleRenderCamera;
    readonly colorTarget: PlanTarget | undefined;
    readonly depthTarget: PlanTarget | undefined;
    readonly visible: boolean;
  }
  interface RendererStatics {
    readonly castsShadow: boolean;
    readonly material: MaterialAsset | undefined;
    readonly inputLanes: number;
    readonly hasParticleInputs: boolean;
    readonly materialPass: ReturnType<typeof particleMaterialPass>;
    readonly mesh: MeshAsset | undefined;
    readonly submesh: MeshAsset['submeshes'][number] | undefined;
    readonly indexFormat: 'uint16' | 'uint32';
    readonly materialBindingContract: Parameters<typeof particleMaterialUsesBindings>[0];
    readonly sceneDepthVersion: MaterialSceneDepth | undefined;
    readonly sceneDepthBinding: ReturnType<typeof particleMaterialSceneDepthBinding>;
    readonly renderState: ReturnType<typeof particleRendererRenderState>;
    readonly vertexLayout: ParticleVertexLayout;
    readonly instanceBytes: number;
    readonly historyBytes: number;
    readonly projectionBatch: VfxComputeBatchProgram | undefined;
  }
  /** One enabled renderer of a group in one view, with its material and geometry facts. */
  interface RendererView extends RendererStatics {
    readonly view: GroupView;
    readonly index: number;
    readonly renderer: ParticleRenderer;
    readonly names: RendererNames['view'];
    /** Frame-scope trail history the simulation writes. */
    readonly simulationHistory: string;
    readonly meshKey: string | number | undefined;
    readonly projectionProgram: string;
    readonly dispatches: readonly ComputeDispatch[];
  }
  interface SharedMeshGeometry {
    readonly mesh: MeshAsset;
    readonly geometry: string;
    readonly indexData?: { readonly resource: string; readonly format: 'uint16' | 'uint32' };
  }
  interface DrawGeometry {
    readonly vertexData: readonly { readonly slot: number; readonly resource: string }[];
    readonly indexData?: { readonly resource: string; readonly format: 'uint16' | 'uint32' };
  }

  const keysOf = (plan: FramePlan, entry: ExtractedWorld): StreamKeys => {
    const keys = plan.resolution.keys.get(entry);
    if (keys === undefined) throw new Error('Missing VFX stream keys');
    return keys;
  };
  /** Published mesh handles resolve through the feature asset resolver; inline meshes pass through. */
  const resolveWorldMeshes = (
    entry: PublishedWorld,
    context: RenderFeaturePlanContext,
  ): ReadonlyMap<string | number, MeshAsset> => {
    let meshes: Map<string | number, MeshAsset | number> | undefined;
    for (const [key, value] of entry.meshes) {
      if (typeof value !== 'number') continue;
      const resolved = context.resolveAsset?.(value);
      if (resolved === undefined) throw new Error('VFX requires the feature asset resolver');
      if (!resolved.ok) throw resolved.error;
      if (resolved.value.kind !== 'mesh') throw new Error('VFX requires a mesh asset');
      meshes ??= new Map(entry.meshes);
      meshes.set(key, resolved.value);
    }
    return (meshes ?? entry.meshes) as ReadonlyMap<string | number, MeshAsset>;
  };
  /** Terminal ledger of the runtime's current render and device generation, pruned to live intents. */
  const submittedLedger = (
    state: RuntimeState,
    entry: PublishedWorld,
    device: number,
  ): NonNullable<RuntimeState['submitted']> => {
    let submitted = state.submitted;
    if (submitted?.generation !== entry.renderGeneration || submitted.device !== device) {
      submitted = { generation: entry.renderGeneration, device, terminal: new Map() };
      state.submitted = submitted;
    }
    if (submitted.terminal.size > 0) {
      const live = new Set<number>();
      for (const intent of entry.intents) live.add(intent.sequence);
      for (const sequence of submitted.terminal.keys())
        if (!live.has(sequence)) submitted.terminal.delete(sequence);
    }
    return submitted;
  };
  const resolveEmitterStates = (
    entry: PublishedWorld,
    resolver: ReturnType<typeof planResolver>,
    keys: StreamKeys,
    context: RenderFeaturePlanContext,
  ): Map<string, ExtractedEmitterState> => {
    const emitterState = new Map<string, ExtractedEmitterState>();
    for (const source of entry.emitterState.values()) {
      const emitter = resolver.emitter(source.emitter);
      const key = keys.stream(source.player, emitter.id).stateKey;
      if (emitter.forceFields === undefined && source.forceFields === undefined) {
        // Neither side owns fields: the published row has no field member.
        emitterState.set(key, {
          ...(source as Omit<typeof source, 'forceFields'>),
          emitter,
        });
        continue;
      }
      const forceFields = resolveFields(emitter, source.forceFields, context, prepareFields);
      const { forceFields: _input, ...rest } = source;
      emitterState.set(key, {
        ...rest,
        emitter,
        ...(forceFields === undefined ? {} : { forceFields }),
      });
    }
    return emitterState;
  };
  /** Resolve one published world against the receiver's effect, stream and retained caches. */
  const resolveWorld = (resolution: FrameResolution, entry: PublishedWorld): ExtractedWorld => {
    const { context, emitterVisible } = resolution;
    const meshes = resolveWorldMeshes(entry, context);
    const camera = entry.camera;
    const views = context.views.map((view) => ({
      identity: view.identity,
      camera:
        view.selectedView ??
        entry.views.find((candidate) => candidate.identity === view.identity)?.camera ??
        camera,
    }));
    const state = runtimeState(entry.runtimeId);
    const submitted = submittedLedger(state, entry, context.generation);
    intentPayloads.begin(entry.runtimeId, entry.renderGeneration, [
      ...entry.intents,
      ...(entry.recovery ?? []).flatMap((row) => row.inputs),
    ]);
    const resolver = planResolver(state, entry.renderGeneration, context, prepareFields);
    const keys = streamKeys(state, entry.worldId, entry.renderGeneration, entry.runtimeId);
    const emitterState = resolveEmitterStates(entry, resolver, keys, context);
    const preparationPlayers = preparationPlayerSet(entry.preparationPlayers);
    const retained = new Map<string, RetainedEmitter>();
    const recovery: NonNullable<ExtractedWorld['recovery']>[number][] = [];
    const blockedRecovery = new Set<string>();
    const resolveRecoveryHistories = () => {
      for (const history of entry.recovery ?? []) {
        const inputs: VfxGpuTickIntent[] = [];
        let missing = false;
        const restore = createQueuedIntentResolution(
          resolution.missingIntents,
          entry.runtimeId,
          (p) => {
            const full = intentPayloads.resolve(
              entry.runtimeId,
              p as PublishedIntent | VfxIntentReference<PublishedIntent>,
            );
            return full === undefined ? undefined : resolver.intent(full);
          },
        );
        for (const published of history.inputs) {
          const restored = restore(published);
          if (restored) inputs.push(restored);
          else missing = true;
        }
        if (missing && state.submittedDeviceGeneration !== context.generation)
          blockedRecovery.add(keys.stream(history.player, history.emitterId).stateKey);
        recovery.push({ player: history.player, emitterId: history.emitterId, inputs });
      }
    };
    resolveRecoveryHistories();
    for (const row of entry.retained) {
      if (
        preparationPlayers.has(row.player) ||
        blockedRecovery.has(keys.stream(row.player, row.emitter.id).stateKey)
      )
        continue;
      const published = resolveRetainedIntent(
        receivedRetained,
        resolution,
        entry,
        row,
        recentQueued,
      );
      if (published === undefined) continue;
      const intent = resolver.intent(published);
      if (intent === undefined) continue;
      const key = keys.stream(row.player, intent.emitter.id).stateKey;
      const bounds = emitterState.get(key)?.worldBounds;
      retained.set(key, {
        player: row.player,
        localToWorld: row.localToWorld,
        intent,
        emitter: intent.emitter,
        visible: views.some((view) =>
          emitterVisible(intent.emitter, view.camera, row.localToWorld, bounds),
        ),
      });
    }
    const intents: VfxGpuTickIntent[] = [];
    const queued = createQueuedIntentResolution(resolution.missingIntents, entry.runtimeId, (p) => {
      const full = intentPayloads.resolve(entry.runtimeId, p as (typeof entry.intents)[number]);
      if (full !== undefined) recentQueued.remember(entry, full);
      return full === undefined ? undefined : resolver.intent(full);
    });
    for (const published of entry.intents) {
      if (blockedRecovery.has(keys.stream(published.player, published.emitter.id).stateKey))
        continue;
      const terminal = submitted.terminal.get(published.sequence);
      if (terminal === 'skipped' || terminal === 'deferred') continue;
      const intent = queued(published);
      if (intent === undefined) continue;
      if (terminal === undefined) {
        intents.push(intent);
      } else if (terminal === 'dispatched' && !preparationPlayers.has(intent.player)) {
        const key = keys.stream(intent.player, intent.emitter.id).stateKey;
        const prior = retained.get(key);
        const source = emitterState.get(key);
        const localToWorld = source?.localToWorld ?? IDENTITY_MATRIX;
        if (prior === undefined || prior.intent.sequence < intent.sequence)
          retained.set(key, {
            player: intent.player,
            emitter: intent.emitter,
            intent,
            localToWorld,
            visible: views.some((view) =>
              emitterVisible(intent.emitter, view.camera, localToWorld, source?.worldBounds),
            ),
          });
      }
    }
    resolver.finish();
    const resolved: ExtractedWorld = {
      ...entry,
      recovery,
      meshes,
      camera,
      views,
      emitterState,
      intents,
      retained: [...retained.values()],
    };
    resolution.keys.set(resolved, keys);
    return resolved;
  };
  /** Runtimes absent from this frame drop their state; stale pending frames retire. */
  const retireAbsentState = (frame: ExtractedFrame): void => {
    const liveRuntimes = new Set(frame.source === undefined ? [] : [frame.source.runtimeId]);
    for (const identity of runtimeStates.keys())
      if (!liveRuntimes.has(identity)) runtimeStates.delete(identity);
    intentPayloads.retire(liveRuntimes);
    for (const frameNumber of pendingFrames.keys())
      if (frameNumber + 4 < frame.frameNumber) pendingFrames.delete(frameNumber);
  };
  /** Native planning requires every emitter the frame references to be retainable. */
  const framePlansNatively = (frame: ExtractedFrame): boolean => {
    if (frame.source !== undefined) {
      const entry = frame.source;
      for (const { emitter } of entry.emitterState.values())
        if (!isRetainableEmitter(emitter)) return false;
      for (const { emitter } of entry.intents) if (!isRetainableEmitter(emitter)) return false;
      for (const { intent } of entry.retained)
        if (!isRetainableEmitter(intent.emitter)) return false;
    }
    return true;
  };
  const createFramePlan = (
    resolution: FrameResolution,
    frame: ExtractedFrame,
    runtimeScratch: ReturnType<typeof createRuntimeStorage>,
  ): FramePlan => {
    const { context } = resolution;
    const nativePlan =
      options.nativePlanning === true && framePlansNatively(frame)
        ? context.createNativePlan?.()
        : undefined;
    const frameWork = nativePlan?.scope('frame');
    const resources: PlanResource[] = frameWork?.resources ?? [];
    const passes: PlanPass[] = frameWork?.passes ?? [];
    // An empty producer still publishes frame feedback and retires old owners,
    // but has no per-view resources or raster work to prepare.
    const hasEmitters =
      frame.source !== undefined &&
      (frame.source.emitterState.size > 0 ||
        frame.source.intents.length > 0 ||
        frame.source.retained.length > 0);
    const viewWork = context.views
      .filter((view) => hasEmitters && view.render)
      .map((view): ViewWork => {
        const scope = nativePlan?.scope({ view: view.identity });
        const colorTarget =
          view.targets.find((target) => target.kind === 'color') ??
          view.targets.find((target) => target.kind === 'swapchain');
        const depthTarget = view.targets.find((target) => target.kind === 'depth');
        return {
          view,
          colorTarget,
          depthTarget,
          attachments: {
            color: Object.freeze([
              Object.freeze({
                target: colorTarget?.name ?? 'swapchain',
                loadOp: 'load' as const,
                storeOp: 'store' as const,
              }),
            ]),
            depth:
              depthTarget === undefined
                ? undefined
                : Object.freeze({
                    target: depthTarget.name,
                    depthLoadOp: 'load' as const,
                    depthStoreOp: 'store' as const,
                  }),
            sampled: depthTarget === undefined ? undefined : Object.freeze([depthTarget.name]),
          },
          resources: scope?.resources ?? [],
          passes: scope?.passes ?? [],
          opaque: [],
          blended: [],
          meshGeometry: new Map(),
          graphics: new Map(),
          shared: [],
        };
      });
    return {
      resolution,
      frame,
      runtimeScratch,
      nativePlan,
      resourceAdmission:
        options.retainedResources === true ? nativePlan?.resourceAdmission : undefined,
      retainedArena: undefined,
      directCompute: createVfxDirectComputeFrame(),
      resources,
      passes,
      viewWork,
      arenaInstances: [],
      sharedDataInterfaces: new Map(),
      sharedComputePrograms: new Map(),
      privateComputePrograms: new Set(),
      fieldNames: new Set(),
      nextBindingLayouts: freshBindingLayouts(),
      groups: new Map(),
      streams: new Map(),
      outcomes: [],
      liveArenaOwners: new Set(),
      emitterFacts: new Map(),
      resetZeroBytes: 0,
    };
  };
  /** Plain logical bindings of immutable emitters keep their identity across plans. */
  const computeBindings = (
    nextBindingLayouts: typeof bindingLayouts,
    name: string,
    program: string,
    intent: Pick<VfxGpuTickIntent, 'emitter'>,
    resources: () => Readonly<Record<number, string>>,
  ): ComputeBindings => {
    const emitter = intent.emitter;
    const retain = isRetainableEmitter(emitter);
    const previous = retain
      ? (nextBindingLayouts.get(name) ?? bindingLayouts.get(name))
      : undefined;
    if (previous?.emitter === emitter && previous.resource.program === program) {
      nextBindingLayouts.set(name, previous);
      return previous.resource;
    }
    const resource: ComputeBindings = {
      kind: 'compute-bindings',
      name,
      program,
      entries: computeBindingEntries(intent, resources()),
    };
    if (!retain) return resource;
    const owned = ownRenderFeatureProgramData(resource);
    nextBindingLayouts.set(name, { emitter, resource: owned });
    return owned;
  };

  const classifyQueuedIntents = (
    plan: FramePlan,
    entry: ExtractedWorld,
  ): RenderFeatureStageFailedError | undefined => {
    const { outcomes } = plan;
    const keys = keysOf(plan, entry);
    const blockedEmitters = new Set<string>();
    const preparationPlayers = preparationPlayerSet(entry.preparationPlayers);
    for (const intent of entry.intents) {
      if (preparationPlayers.has(intent.player)) {
        outcomes.push({ sequence: intent.sequence, state: 'skipped' });
        continue;
      }
      const record = keys.stream(intent.player, intent.emitter.id);
      const state = classifyIntent(plan, entry, record, intent, blockedEmitters);
      if (state instanceof RenderFeatureStageFailedError) return state;
      if (state !== 'deferred') outcomes.push({ sequence: intent.sequence, state });
    }
    return undefined;
  };
  /** Terminal state of one queued intent; an admitted intent joins its program group. */
  const classifyIntent = (
    plan: FramePlan,
    entry: ExtractedWorld,
    record: StreamRecord,
    intent: VfxGpuTickIntent,
    blockedEmitters: Set<string>,
  ): IntentOutcomeState | RenderFeatureStageFailedError => {
    const baseKey = record.baseKey;
    if (blockedEmitters.has(baseKey)) return 'deferred';
    const source = entry.emitterState.get(record.stateKey);
    if (source?.enabled === false) return holdIntent(intent, baseKey, blockedEmitters);
    const localToWorld = source?.localToWorld ?? IDENTITY_MATRIX;
    const visible = entry.views.some((view) =>
      plan.resolution.emitterVisible(
        intent.emitter,
        view.camera,
        localToWorld,
        source?.worldBounds,
      ),
    );
    if (!visible && intent.emitter.simulationWhenCulled !== 'continue')
      return holdIntent(intent, baseKey, blockedEmitters);
    const requirements = intent.emitter.reflection.dataInterfaces ?? [];
    if (
      requirements.length > 0 &&
      resolveDataInterfaces(intent, interfacesFor(entry), entry.portableDataInterfaces) ===
        undefined
    ) {
      blockedEmitters.add(baseKey);
      return 'deferred';
    }
    const stagePlan = emitterStagePlan(
      intent.emitter,
      intent.instanceGeneration,
      immutableEmitters,
    );
    if (!stagePlan.ok) return planFailure(stagePlan.error);
    const entryPoints =
      emitterPrograms(intent.emitter)?.entryPoints ??
      new Set(intent.emitter.reflection.entryPoints);
    const dispatchCount = simulationEntries(
      intent.emitter,
      immutableEmitters.has(intent.emitter),
      stagePlan.value,
      entryPoints,
      () => simulationDispatches(intent, stagePlan.value),
    ).length;
    if (dispatchCount === 0 && intent.emitter.renderers.length === 0) return 'skipped';
    const failure = admitIntent(plan, entry, record, {
      intent,
      localToWorld,
      stagePlan: stagePlan.value,
      visible,
      retained: false,
    });
    if (failure !== undefined) return failure;
    return dispatchCount > 0 ? 'dispatched' : 'skipped';
  };
  /** Join an admitted intent to its stream's program group; a group never mixes worlds or programs. */
  const admitIntent = (
    plan: FramePlan,
    entry: ExtractedWorld,
    record: StreamRecord,
    planned: PlannedIntent,
  ): RenderFeatureStageFailedError | undefined => {
    const intent = planned.intent;
    const program = keysOf(plan, entry).program(record, intent.programFingerprint);
    const key = program.key;
    let stream = plan.streams.get(record.streamKey);
    if (stream === undefined) {
      stream = { lastGroup: key, ranges: undefined };
      plan.streams.set(record.streamKey, stream);
    } else if (stream.lastGroup !== key) {
      stream.lastGroup = key;
      stream.ranges ??= [];
    }
    let group = plan.groups.get(key);
    if (group === undefined) {
      group = { key, record, program, entry, intents: [], stream };
      plan.groups.set(key, group);
    } else if (
      group.entry !== entry ||
      group.intents[0]?.intent.emitter.wgsl !== intent.emitter.wgsl ||
      group.intents[0]?.intent.emitter.capacity !== intent.emitter.capacity
    ) {
      return planFailure('emitter-group-program-mismatch');
    }
    group.intents.push(planned);
    return undefined;
  };
  /** Device recovery replays a retained stream's committed session as fresh ticks. */
  const recoveryRows = (
    retained: RetainedEmitter,
    intents: readonly VfxGpuTickIntent[],
    stagePlan: VfxValidatedStagePlan,
    visible: boolean,
  ): PlannedIntent[] =>
    intents.map((intent) => ({
      intent,
      localToWorld: retained.localToWorld,
      stagePlan,
      visible,
      retained: false,
    }));
  /** Recovery ticks precede admitted work only when that work continues the retained session. */
  const continuesSession = (group: EmitterGroup, retained: VfxGpuTickIntent): boolean => {
    const first = group.intents[0]?.intent;
    return first !== undefined && !first.reset && first.playCycle === retained.playCycle;
  };
  // A paused, culled or deferred emitter has no queued tick this frame.
  // Keep the last submitted emitter state as a render-only group so its
  // persistent particle/history buffers, projection and raster passes stay
  // alive until the player is reset. A queued intent admitted above owns
  // the frame; deferred/skipped work falls back to this retained lease.
  const keepRetainedGroups = (
    plan: FramePlan,
    entry: ExtractedWorld,
  ): RenderFeatureStageFailedError | undefined => {
    const keys = keysOf(plan, entry);
    const { submittedDeviceGeneration } = runtimeState(entry.runtimeId);
    const rebuildingDeviceState = submittedDeviceGeneration !== plan.resolution.context.generation;
    for (const retained of entry.retained) {
      const record = keys.stream(retained.player, retained.emitter.id);
      const program = keys.program(record, retained.intent.programFingerprint);
      const key = program.key;
      const stagePlan = emitterStagePlan(
        retained.intent.emitter,
        retained.intent.instanceGeneration,
        immutableEmitters,
      );
      if (!stagePlan.ok) return planFailure(stagePlan.error);
      const visible =
        retained.visible && (entry.emitterState.get(record.stateKey)?.enabled ?? true);
      let recoveryIntents: readonly VfxGpuTickIntent[] = [];
      if (rebuildingDeviceState) {
        const failure = entry.recoveryErrors?.find(
          (error) =>
            error.detail.player === retained.player &&
            error.detail.emitterId === retained.emitter.id,
        );
        if (failure) return planFailure(failure);
        if (requiresExactVfxRecovery(retained.intent)) {
          const history = entry.recovery?.find(
            (row) => row.player === retained.player && row.emitterId === retained.emitter.id,
          );
          const checked = exactVfxRecoveryInputs(retained.intent, history?.inputs ?? []);
          if (!checked.ok) return planFailure(checked.error);
          recoveryIntents = checked.value;
        } else recoveryIntents = buildVfxRecoveryIntents(retained.intent);
      }
      const admittedGroup = plan.groups.get(key);
      if (admittedGroup !== undefined) {
        if (recoveryIntents.length > 0 && continuesSession(admittedGroup, retained.intent))
          plan.groups.set(key, {
            ...admittedGroup,
            intents: [
              ...recoveryRows(retained, recoveryIntents, stagePlan.value, visible),
              ...admittedGroup.intents,
            ],
          });
        continue;
      }
      // A different program owns separate storage. Never recreate the
      // prior retained cycle alongside it on a replacement device.
      if (plan.streams.has(record.streamKey)) continue;
      plan.groups.set(key, {
        key,
        record,
        program,
        entry,
        stream: { lastGroup: key, ranges: undefined },
        intents:
          recoveryIntents.length === 0
            ? [
                {
                  intent: retained.intent,
                  localToWorld: retained.localToWorld,
                  stagePlan: stagePlan.value,
                  visible,
                  retained: true,
                },
              ]
            : recoveryRows(retained, recoveryIntents, stagePlan.value, visible),
      });
    }
    return undefined;
  };
  // Paused preparation is resource intent, never a fabricated tick.
  // It also parks a previously played emitter without retaining its last visible particles.
  const addPreparationGroups = (plan: FramePlan, entry: ExtractedWorld): void => {
    const keys = keysOf(plan, entry);
    for (const source of entry.emitterState.values()) {
      if (!source.prepareOnly || source.programFingerprint === undefined) continue;
      const record = keys.stream(source.player, source.emitter.id);
      if (plan.streams.has(record.streamKey)) continue;
      const program = keys.program(record, source.programFingerprint);
      const key = program.key;
      plan.groups.set(key, {
        key,
        record,
        program,
        entry,
        intents: [],
        stream: { lastGroup: key, ranges: undefined },
        preparation: {
          ...source,
          programFingerprint: source.programFingerprint,
          instanceGeneration: source.instanceGeneration ?? 0,
        },
      });
    }
  };
  /** Immutable emitters share one compute program identity across groups and plans. */
  const sharedComputeProgramId = (emitter: VfxGpuTickIntent['emitter']): number | undefined => {
    if (!immutableEmitters.has(emitter)) return undefined;
    let id = computeProgramIds.get(emitter);
    if (id === undefined) {
      id = nextComputeProgramId++;
      computeProgramIds.set(emitter, id);
    }
    return id;
  };
  const includeArenaOwner = (
    plan: FramePlan,
    keys: StreamKeys,
    player: EntityHandle,
    emitter: VfxGpuTickIntent['emitter'],
  ): void => {
    const id = computeProgramIds.get(emitter);
    if (id !== undefined)
      plan.liveArenaOwners.add(keys.owner(keys.stream(player, emitter.id), sharedProgramName(id)));
  };
  /** Shared program identities for every planned group, then the arena owners of every live stream. */
  const collectArenaOwners = (plan: FramePlan): void => {
    for (const group of plan.groups.values()) {
      const emitter = (group.intents[0]?.intent ?? group.preparation)?.emitter;
      if (emitter !== undefined) sharedComputeProgramId(emitter);
    }
    if (plan.frame.source !== undefined) {
      const entry = plan.frame.source;
      const keys = keysOf(plan, entry);
      for (const state of entry.emitterState.values())
        includeArenaOwner(plan, keys, state.player, state.emitter);
      for (const intent of entry.intents)
        includeArenaOwner(plan, keys, intent.player, intent.emitter);
      for (const retained of entry.retained)
        includeArenaOwner(plan, keys, retained.player, retained.emitter);
    }
  };
  const pruneStreamOwners = (liveArenaOwners: ReadonlySet<string>): void => {
    for (const state of runtimeStates.values()) {
      let pruned = false;
      for (const [key, emitter] of state.emitters) {
        // Retired streams release their identity after a short grace period;
        // the owner map otherwise grows with every player ever planned.
        if (emitter.seen + STREAM_RETENTION_PLANS < planSerial) {
          state.emitters.delete(key);
          pruned = true;
          continue;
        }
        const owner = emitter.resources?.ranges[0]?.owner;
        if (owner !== undefined && !liveArenaOwners.has(owner)) delete emitter.resources;
      }
      // Streams without storage (never admitted) age out on a slower sweep.
      if (pruned || planSerial % 64 === 0) pruneStreamKeys(state);
    }
  };
  /** The batched program applies when plan limits and the arena hold each of its storage slabs. */
  const admitBatchProgram = (
    plan: FramePlan,
    emitter: VfxGpuTickIntent['emitter'],
    candidate: VfxComputeBatchProgram | undefined,
    inputBytes: number,
  ): VfxComputeBatchProgram | undefined => {
    const arena = plan.retainedArena;
    if (candidate === undefined || arena === undefined) return undefined;
    const limits = plan.resolution.context.limits;
    if ((limits?.maxStorageBuffersPerShaderStage ?? 0) < 8) return undefined;
    const bindingLimit = Math.min(
      limits?.maxBufferSize ?? 256 * 1024 * 1024,
      limits?.maxStorageBufferBindingSize ?? 128 * 1024 * 1024,
    );
    if (bindingLimit < 16 * 352) return undefined;
    return batchStorageSizes(emitter, candidate.customStride, inputBytes).every(([size, stride]) =>
      arena.supports(size, STORAGE_USAGE, stride),
    )
      ? candidate
      : undefined;
  };
  const emitterFactsOf = (
    plan: FramePlan,
    entry: ExtractedWorld,
    emitter: VfxGpuTickIntent['emitter'],
  ): EmitterFrameFacts => {
    const table = getOrCreate(plan.emitterFacts, entry, () => new Map());
    const prior = table.get(emitter);
    if (prior !== undefined) return prior;
    const sharedProgramId = sharedComputeProgramId(emitter);
    const capacity = emitter.capacity;
    const renderers = emitter.renderers;
    const preparedProgram = emitterPrograms(emitter);
    const maxParticleInputBytes = maxRendererInputBytes(renderers);
    const layout = emitter.reflection.layout;
    const customStride = layout?.customLayout?.stride ?? 0;
    const scratchBytes = particleScratchBytes(emitter);
    let resetZeroBytes = Math.max(
      capacity * VFX_PARTICLE_CORE_STRIDE,
      capacity * 4,
      COUNTERS_BYTES,
      scratchBytes,
      customStride === 0 ? 0 : capacity * customStride,
    );
    for (const renderer of renderers)
      if (renderer.enabled !== false && renderer.kind === 'trail')
        resetZeroBytes = Math.max(
          resetZeroBytes,
          capacity * (Math.max(2, renderer.historyLength) + 1) * 16,
        );
    const hasMeshRenderer = renderers.some((renderer) => renderer.kind === 'mesh');
    const requirements =
      preparedProgram?.requirements ?? reflectedDataInterfaceRequirements(emitter);
    const facts: EmitterFrameFacts = {
      sharedProgramId,
      sharedProgramName:
        sharedProgramId === undefined ? undefined : sharedProgramName(sharedProgramId),
      noProviders: emitterHasNoProviders(emitter),
      preparedProgram,
      maxParticleInputBytes,
      customStride,
      batchCandidate: admitBatchProgram(
        plan,
        emitter,
        preparedProgram?.batch,
        maxParticleInputBytes,
      ),
      ordinaryComputeProgram: preparedProgram?.program ?? emitterComputeProgram(emitter),
      parameterBytes: layout?.parameters.size ?? 0,
      hasEvents: emitterHasEvents(emitter),
      entryPoints: preparedProgram?.entryPoints ?? new Set(emitter.reflection.entryPoints),
      sharedInstanceBytes:
        capacity *
        (Math.max(BILLBOARD_INSTANCE_BYTES, MESH_INSTANCE_BYTES) + maxParticleInputBytes),
      scratchBytes,
      eventBufferBytes: Math.max(
        4,
        eventInputCapacity(emitter) * VFX_EVENT_INPUT_BYTES +
          eventCapacity(emitter) * VFX_EVENT_BYTES,
      ),
      resetZeroBytes,
      hasMeshRenderer,
      noMeshKeys: renderers.map(() => undefined),
      dataInterfaceFree: requirements.length === 0,
      indirect: [],
      renderers: [],
    };
    table.set(emitter, facts);
    return facts;
  };
  /** Initial indirect arguments of one emitter for one resolved mesh list, derived once per plan. */
  const groupIndirectWords = (
    facts: EmitterFrameFacts,
    renderers: readonly ParticleRenderer[],
    meshes: readonly (MeshAsset | undefined)[],
  ): Uint32Array | undefined => {
    for (const row of facts.indirect)
      if (row.meshes.length === meshes.length && row.meshes.every((mesh, i) => mesh === meshes[i]))
        return row.words;
    const words = rendererIndirectWords(renderers, meshes);
    facts.indirect.push({ meshes, words });
    return words;
  };
  const describeGroup = (
    plan: FramePlan,
    group: EmitterGroup,
    firstIntent: VfxGpuTickIntent | EmitterPreparation,
  ): GroupFacts | RenderFeatureStageFailedError => {
    const first = group.intents[0];
    const latest = group.intents.at(-1) ?? first;
    const latestTransform = latest?.localToWorld ?? group.preparation?.localToWorld;
    if (latestTransform === undefined) return planFailure('emitter-transform-missing');
    const source = group.entry.emitterState.get(group.record.stateKey);
    const names = groupNames(group.program);
    const emitter = firstIntent.emitter;
    const emitterFacts = emitterFactsOf(plan, group.entry, emitter);
    const sharedProgramId = emitterFacts.sharedProgramId;
    const computeProgramName = emitterFacts.sharedProgramName ?? names.privateProgram;
    // Every row of a group shares its player/emitter stream record, so the
    // arena owner and its instance object stay identity-stable across plans.
    const arenaInstance = keysOf(plan, group.entry).instance(
      group.record,
      group.program,
      computeProgramName,
    );
    if (sharedProgramId !== undefined && emitterFacts.noProviders)
      plan.arenaInstances.push(arenaInstance);
    const renderers = emitter.renderers;
    const preparedProgram = emitterFacts.preparedProgram;
    // Every tick of a batched group must run the one admitted emitter program.
    const batchProgram =
      emitterFacts.batchCandidate !== undefined &&
      group.intents.every((row) => row.intent.emitter === emitter)
        ? emitterFacts.batchCandidate
        : undefined;
    const meshKeys = emitterFacts.hasMeshRenderer
      ? renderers.map((renderer) =>
          renderer.kind === 'mesh'
            ? typeof renderer.mesh !== 'object'
              ? renderer.mesh
              : `player:${firstIntent.player}`
            : undefined,
        )
      : emitterFacts.noMeshKeys;
    return {
      group,
      first,
      firstIntent,
      latest,
      latestTransform,
      source,
      renderEnabled: group.preparation === undefined && (source?.enabled ?? true),
      names,
      sharedProgramId,
      computeProgramName,
      arenaInstance,
      capacity: emitter.capacity,
      renderers,
      meshes: emitterFacts.hasMeshRenderer
        ? meshKeys.map((key) => (key === undefined ? undefined : group.entry.meshes.get(key)))
        : emitterFacts.noMeshKeys,
      meshKeys,
      preparedProgram,
      batchProgram,
      computeProgram: batchProgram?.descriptor ?? emitterFacts.ordinaryComputeProgram,
      parameterBytes: emitterFacts.parameterBytes,
      customStride: emitterFacts.customStride,
      hasEvents: emitterFacts.hasEvents,
      entryPoints: emitterFacts.entryPoints,
      maxParticleInputBytes: emitterFacts.maxParticleInputBytes,
      sharedInstanceBytes: emitterFacts.sharedInstanceBytes,
      scratchBytes: emitterFacts.scratchBytes,
      eventBufferBytes: emitterFacts.eventBufferBytes,
      emitterFacts,
      resetCopyList: undefined,
    };
  };
  /** Force fields need the emitter's field declaration and a finite invertible transform per row. */
  const fieldOwnerFailure = (group: EmitterGroup, emitter: VfxGpuTickIntent['emitter']) => {
    if (emitter.forceFields === undefined)
      return planFailure('emitter-force-field-declaration-missing');
    if (
      !group.intents.every((planned) => isVfxFieldTransform(planned.localToWorld)) ||
      (group.preparation !== undefined && !isVfxFieldTransform(group.preparation.localToWorld))
    )
      return planFailure({
        code: 'vfx-field-invalid',
        expected: 'finite invertible emitter transform',
        hint: 'repair the player Scene transform',
        detail: { path: 'player.transform' },
      });
    return undefined;
  };
  /** Declare one field revision's buffer and its upload; returns the buffer name. */
  const planForceFieldRevision = (
    plan: FramePlan,
    prefix: string,
    input: { readonly forceFields?: VfxGpuTickIntent['forceFields'] },
    resources: PlanResource[],
  ): string | RenderFeatureStageFailedError => {
    const fields = input.forceFields;
    if (fields === undefined) return planFailure('force-field-input-missing');
    if (!fields.ok) return planFailure(fields.error);
    const name = fieldBufferName(prefix, fields.value.revision);
    if (plan.fieldNames.has(name)) return name;
    plan.fieldNames.add(name);
    const prepared = fields.value;
    const generation = plan.resolution.context.generation;
    const predecessor =
      prepared.delta === undefined ? undefined : fieldBufferName(prefix, prepared.delta.from);
    const incremental =
      predecessor !== undefined &&
      (plan.fieldNames.has(predecessor) || uploadedFields.get(predecessor) === generation);
    resources.push(bufferResource(name, prepared.byteLength, ['storage', 'copy-src']));
    if (uploadedFields.get(name) === generation) return name;
    const copies: ResourceCopy[] = [];
    if (incremental && predecessor !== undefined) {
      if (!plan.fieldNames.has(predecessor)) {
        plan.fieldNames.add(predecessor);
        resources.push(bufferResource(predecessor, prepared.byteLength, ['storage', 'copy-src']));
      }
      copies.push({ source: predecessor, destination: name, size: prepared.byteLength });
    }
    const uploads = incremental ? (prepared.delta?.uploads ?? []) : prepared.uploads;
    for (let index = 0; index < uploads.length; index++) {
      const upload = uploads[index] as (typeof uploads)[number];
      if (upload.data.byteLength === 0) continue;
      const staging = `${name}.upload.${index}`;
      resources.push(bufferResource(staging, upload.data.byteLength, ['copy-src'], upload.data));
      copies.push({
        source: staging,
        destination: name,
        size: upload.data.byteLength,
        destinationOffset: upload.offset,
      });
    }
    if (copies.length > 0) plan.passes.push({ kind: 'copy', name: `${name}.prepare`, copies });
    return name;
  };
  const resolveWaterTextureView = (
    context: RenderFeaturePlanContext,
    view: VfxDataInterfaceTextureView,
  ) => {
    if (view.asset === undefined) return view;
    const resolvedView = context.resolveResidentTextureView?.(
      0,
      view.asset.guid,
      view.asset.revision,
    );
    if (!resolvedView?.ok) return undefined;
    return {
      value: resolvedView.value.view,
      retainResidency: () => ({ release: resolvedView.value.retain() }),
      ...(view.logicalTarget === undefined ? {} : { logicalTarget: view.logicalTarget }),
    };
  };
  const admitWaterSurface = (
    plan: FramePlan,
    groupKey: string,
    sequence: number,
    waterEmission: VfxGpuTickIntent['emitter']['waterGridEmission'],
    requirement: ReturnType<typeof reflectedDataInterfaceRequirements>[number],
    waterSurface: VfxDataInterfaceResource | undefined,
    resources: PlanResource[],
    bindings: Record<number, string>,
  ): RenderFeatureStageFailedError | undefined => {
    const identity = waterSurface?.waterSurface;
    if (
      requirement.waterEmissionBinding !== undefined &&
      (waterEmission === undefined ||
        identity === undefined ||
        identity.domain.resolution[0] * identity.domain.resolution[1] >
          waterEmission.scanCellCapacity)
    )
      return planFailure('water-emission-domain-unavailable');
    const sourcePair = waterSurface?.textureViewPair;
    const grid = sourcePair && resolveWaterTextureView(plan.resolution.context, sourcePair.grid);
    const solverNormal =
      sourcePair && resolveWaterTextureView(plan.resolution.context, sourcePair.solverNormal);
    const prefix = `${groupKey}.di-water-surface.tick-${sequence}`;
    const pair = preparedWaterSurfaceResources(
      prefix,
      grid && solverNormal ? { grid, solverNormal } : undefined,
      identity,
    );
    if (
      pair === undefined ||
      requirement.solverNormalBinding === undefined ||
      requirement.domainBinding === undefined ||
      requirement.solverNormalBinding === requirement.binding ||
      requirement.domainBinding === requirement.binding ||
      requirement.domainBinding === requirement.solverNormalBinding
    )
      return planFailure('water-surface-bindings-incompatible');
    resources.push(...pair);
    bindings[requirement.binding] = `${prefix}.grid`;
    bindings[requirement.solverNormalBinding] = `${prefix}.solver-normal`;
    bindings[requirement.domainBinding] = `${prefix}.domain`;
    if (requirement.waterEmissionBinding !== undefined) {
      if (waterEmission === undefined) return planFailure('water-emission-input-missing');
      const emissionName = `${prefix}.emission`;
      resources.push(
        bufferResource(
          emissionName,
          WATER_GRID_EMISSION_BYTES,
          ['uniform'],
          waterGridEmissionData(waterEmission),
        ),
      );
      bindings[requirement.waterEmissionBinding] = emissionName;
    }
    return undefined;
  };
  const declareSharedDataInterface = (
    plan: FramePlan,
    entry: ExtractedWorld,
    kind: RendererOwnedDataInterface,
  ): string | RenderFeatureStageFailedError => {
    const name = kind === 'noise' ? 'vfx.di-noise' : `vfx.a-${entry.runtimeId}.di-${kind}`;
    if (plan.sharedDataInterfaces.has(name)) return name;
    const resource = sharedDataInterfaceResource(entry, name, kind);
    if (resource === undefined) return planFailure('shared-data-interface-input-missing');
    plan.sharedDataInterfaces.set(name, resource);
    return name;
  };
  const planGroupDataInterfaces = (
    plan: FramePlan,
    facts: GroupFacts,
  ): GroupDataInterfaces | RenderFeatureStageFailedError => {
    const { group, firstIntent } = facts;
    if (facts.emitterFacts.dataInterfaceFree) return NO_DATA_INTERFACES;
    const resources: PlanResource[] = [],
      tickBindings = new Map<number, Readonly<Record<number, string>>>();
    let fieldBinding: number | undefined;
    const requirements =
      facts.preparedProgram?.requirements ??
      reflectedDataInterfaceRequirements(firstIntent.emitter);
    const inputs = group.intents.length ? group.intents.map((row) => row.intent) : [firstIntent];
    const resolveTickInterfaces = (input: (typeof inputs)[number]) => {
      const sequence = 'sequence' in input ? input.sequence : -1;
      const recovering = 'recovering' in input && input.recovering === true;
      const bindings: Record<number, string> = {};
      const resolved = resolveDataInterfaces(
        input,
        interfacesFor(group.entry),
        group.entry.portableDataInterfaces,
      );
      if (resolved === undefined)
        return planFailure({
          code: 'vfx-recovery-environment-unavailable',
          expected: 'exact producer snapshots for every recovery tick',
          hint: 'restore the source producer checkpoint/tape before resuming dependent GPU effects',
          detail: {
            player: input.player,
            emitter: input.emitter.id,
            tick: 'tick' in input ? input.tick : undefined,
            frame: 'recoveryContext' in input ? input.recoveryContext?.frameNumber : undefined,
          },
        });
      for (const requirement of requirements) {
        if (requirement.kind === 'force-fields') {
          const failure = fieldOwnerFailure(group, input.emitter);
          if (failure !== undefined) return failure;
          fieldBinding = requirement.binding;
          const name = planForceFieldRevision(plan, group.key, input, resources);
          if (name instanceof RenderFeatureStageFailedError) return name;
          bindings[requirement.binding] = name;
          continue;
        }
        if (requirement.kind === 'gpu-events' && recovering) {
          const name = `vfx.a-${group.entry.runtimeId}.di-gpu-events.recovery-sink`;
          if (!plan.sharedDataInterfaces.has(name))
            plan.sharedDataInterfaces.set(
              name,
              bufferResource(
                name,
                VFX_GPU_OUTPUT_HEADER_BYTES + 32,
                ['storage'],
                new Uint8Array(VFX_GPU_OUTPUT_HEADER_BYTES + 32),
              ),
            );
          bindings[requirement.binding] = name;
          continue;
        }
        const prepared = resolved.get(requirement.token)?.resource;
        if (requirement.kind === 'water-surface') {
          const waterFailure = admitWaterSurface(
            plan,
            group.key,
            sequence,
            input.emitter.waterGridEmission,
            requirement,
            resolved.get(requirement.token),
            resources,
            bindings,
          );
          if (waterFailure !== undefined) return waterFailure;
          continue;
        }
        if (prepared === undefined) {
          const name = declareSharedDataInterface(plan, group.entry, requirement.kind);
          if (name instanceof RenderFeatureStageFailedError) return name;
          bindings[requirement.binding] = name;
          continue;
        }
        const name = `${group.key}.di-${planName(requirement.kind)}.tick-${sequence}`;
        const resource = preparedDataInterfaceResource(name, prepared);
        if (resource === undefined) return planFailure('data-interface-resource-unavailable');
        resources.push(resource);
        bindings[requirement.binding] = name;
      }
      tickBindings.set(sequence, bindings);

      return undefined;
    };
    for (const input of inputs) {
      const failure = resolveTickInterfaces(input);
      if (failure !== undefined) return failure;
    }

    return {
      bindings: {
        ...(tickBindings.get('sequence' in firstIntent ? firstIntent.sequence : -1) ??
          tickBindings.values().next().value ??
          {}),
      },
      fieldBinding,
      resources,
      tickBindings,
    };
  };
  /** Each submitted tick keeps its own environment and force-field revision. */
  const tickDataInterfaceBindings = (
    gp: GroupPlan,
    input: { readonly sequence?: number; readonly forceFields?: VfxGpuTickIntent['forceFields'] },
  ): Readonly<Record<number, string>> => {
    const { fieldBinding } = gp.dataInterfaces;
    const bindings =
      (input.sequence === undefined
        ? undefined
        : gp.dataInterfaces.tickBindings?.get(input.sequence)) ?? gp.dataInterfaces.bindings;
    const field = input.forceFields,
      name = field?.ok ? fieldBufferName(gp.group.key, field.value.revision) : undefined;
    return fieldBinding === undefined || name === undefined
      ? bindings
      : { ...bindings, [fieldBinding]: name };
  };
  /** The group's reset copies, built on first use (resets and ordinary tick chains). */
  const resetCopiesOf = (gp: GroupPlan): ResourceCopy[] => {
    if (gp.resetCopyList !== undefined) return gp.resetCopyList;
    const copies = groupResetCopies(gp);
    for (let rendererIndex = 0; rendererIndex < gp.renderers.length; rendererIndex++) {
      const renderer = gp.renderers[rendererIndex] as (typeof gp.renderers)[number];
      if (renderer.enabled === false || renderer.kind !== 'trail') continue;
      copies.push({
        source: RESET_ZERO,
        destination: rendererNames(gp.group.program, rendererIndex).history,
        size: gp.capacity * (Math.max(2, renderer.historyLength) + 1) * 16,
      });
    }
    copies.push({
      source: gp.names.indirectInitial,
      destination: gp.names.indirect,
      size: gp.indirectWords.byteLength,
    });
    gp.resetCopyList = copies;
    return copies;
  };
  const groupResetCopies = (facts: GroupFacts): ResourceCopy[] => {
    const { names, capacity, customStride } = facts;
    return [
      {
        source: RESET_ZERO,
        destination: names.particles,
        size: capacity * VFX_PARTICLE_CORE_STRIDE,
      },
      { source: RESET_ZERO, destination: names.aliveIndices, size: capacity * 4 },
      { source: RESET_ZERO, destination: names.counters, size: COUNTERS_BYTES },
      { source: RESET_ZERO, destination: names.scratch, size: facts.scratchBytes },
      ...(customStride === 0
        ? []
        : [{ source: RESET_ZERO, destination: names.custom, size: capacity * customStride }]),
    ];
  };
  const declareComputeProgram = (plan: FramePlan, facts: GroupFacts): ComputeProgramResource => {
    const id = facts.sharedProgramId;
    if (id !== undefined) {
      const previous = plan.sharedComputePrograms.get(id);
      // The same program and preparation intent reuse the declaration already chosen.
      if (
        previous !== undefined &&
        (previous.preparePipelines === true) === (facts.source?.preparePipelines === true) &&
        previous.program === facts.computeProgram
      ) {
        if (facts.emitterFacts.noProviders)
          plan.privateComputePrograms.add(facts.computeProgramName);
        return previous;
      }
    }
    const declaration: ComputeProgramResource = {
      kind: 'compute-program',
      ...(facts.source?.preparePipelines ? { preparePipelines: true } : {}),
      name: facts.computeProgramName,
      program: facts.computeProgram,
    };
    if (id === undefined) return declaration;
    if (facts.emitterFacts.noProviders) plan.privateComputePrograms.add(facts.computeProgramName);
    const previous = plan.sharedComputePrograms.get(id);
    if (previous === undefined || declaration.preparePipelines)
      plan.sharedComputePrograms.set(id, declaration);
    return declaration;
  };
  /** A queued, non-retained reset rewrites the group's initial indirect arguments this frame. */
  const resetsThisFrame = (group: EmitterGroup): boolean =>
    group.intents.some((planned) => !planned.retained && planned.intent.reset);
  const keepBindingLayout = (
    plan: FramePlan,
    emitter: VfxGpuTickIntent['emitter'],
    resource: ComputeBindings,
  ) => {
    const prior = bindingLayouts.get(resource.name);
    plan.nextBindingLayouts.set(
      resource.name,
      prior?.emitter === emitter && prior.resource === resource ? prior : { emitter, resource },
    );
  };
  const simBindings = (
    gp: GroupPlan,
    runtime: string,
    slot5: string,
    slot6: string,
    events: string,
    params: string,
    extra: Readonly<Record<number, string>>,
    alive = gp.names.aliveIndices,
    counters = gp.names.counters,
    indirect = gp.names.indirect,
  ): Record<number, string> => ({
    0: gp.names.particles,
    1: runtime,
    2: alive,
    3: counters,
    4: indirect,
    5: slot5,
    6: slot6,
    ...(gp.hasEvents ? { 8: events } : {}),
    ...(gp.parameterBytes === 0 ? {} : { 10: params }),
    ...(gp.customStride === 0 ? {} : { 11: gp.names.custom }),
    ...extra,
  });
  const retainGroupStorage = (
    plan: FramePlan,
    facts: GroupFacts,
    declaration: ComputeProgramResource,
    indirectWords: Uint32Array,
  ): RetainedEmitterResources | undefined => {
    const { resourceAdmission, retainedArena } = plan;
    const emitter = facts.group.program.resource;
    if (
      resourceAdmission === undefined ||
      retainedArena === undefined ||
      facts.sharedProgramId === undefined ||
      !emitterHasNoProviders(facts.firstIntent.emitter)
    )
      return undefined;
    resourceAdmission.program(
      'frame',
      facts.computeProgramName,
      facts.computeProgram,
      declaration.preparePipelines,
    );
    const retained = retainEmitterResources({
      previous: emitter.resources,
      inputs: facts.hasEvents || facts.parameterBytes !== 0 ? 'frame' : 'retained',
      batch: facts.batchProgram,
      emitter: facts.firstIntent.emitter,
      instance: facts.arenaInstance,
      program: facts.computeProgramName,
      tickCapacity: emitter.tickCapacity,
      customStride: facts.customStride,
      sharedInstanceBytes: facts.sharedInstanceBytes,
      indirectBytes: indirectWords.byteLength,
      arena: retainedArena,
      admission: resourceAdmission,
    });
    if (retained === undefined) {
      delete emitter.resources;
      return undefined;
    }
    emitter.resources = retained;
    const views = plan.resolution.context.views;
    for (const view of retained.views.keys())
      if (!views.some((row) => row.identity === view)) retained.views.delete(view);
    for (const binding of retained.bindings)
      keepBindingLayout(plan, facts.firstIntent.emitter, binding);
    if (resetsThisFrame(facts.group))
      uploadEmitterResource(
        resourceAdmission,
        retained,
        facts.names.indirectInitial,
        indirectWords,
      );
    return retained;
  };
  const declareGroupStorage = (plan: FramePlan, gp: GroupPlan, coreRetained = false): void => {
    const { names, capacity, parameterBytes, customStride, latest, first } = gp;
    plan.resources.push(...gp.dataInterfaces.resources);
    if (gp.sharedProgramId === undefined) plan.resources.push(gp.programDeclaration);
    if (!coreRetained) {
      plan.resources.push(
        bufferResource(names.particles, capacity * VFX_PARTICLE_CORE_STRIDE, ['storage']),
        ...(customStride === 0
          ? []
          : [bufferResource(names.custom, capacity * customStride, ['storage'])]),
        bufferResource(names.aliveIndices, capacity * 4, ['storage', 'copy-src']),
        bufferResource(names.counters, COUNTERS_BYTES, ['storage', 'copy-src']),
        bufferResource(names.indirect, gp.indirectWords.byteLength, [
          'storage',
          'indirect',
          'copy-src',
        ]),
        bufferResource(
          names.indirectInitial,
          gp.indirectWords.byteLength,
          ['copy-src'],
          resetsThisFrame(gp.group) ? gp.indirectWords : undefined,
        ),
        bufferResource(names.scratch, gp.scratchBytes, ['storage']),
        bufferResource(names.sharedInstances, gp.sharedInstanceBytes, ['storage', 'vertex']),
      );
    }
    if (parameterBytes !== 0)
      plan.resources.push(
        bufferResource(
          names.parameters,
          parameterBytes,
          ['uniform'],
          latest?.intent.parameterBlock,
        ),
      );
    if (gp.hasEvents)
      plan.resources.push(
        bufferResource(
          names.projectionEventInputs,
          gp.eventBufferBytes,
          ['storage'],
          first === undefined ? undefined : encodeEventBuffer(first.intent),
        ),
      );
  };
  const declareTrailHistory = (plan: FramePlan, gp: GroupPlan): void => {
    if (gp.retained !== undefined) return;
    for (let rendererIndex = 0; rendererIndex < gp.renderers.length; rendererIndex++) {
      const renderer = gp.renderers[rendererIndex] as (typeof gp.renderers)[number];
      if (renderer.enabled === false || renderer.kind !== 'trail') continue;
      plan.resources.push(
        bufferResource(
          rendererNames(gp.group.program, rendererIndex).history,
          gp.capacity * (Math.max(2, renderer.historyLength) + 1) * 16,
          ['storage', 'copy-src'],
        ),
      );
    }
  };
  /** Batched simulation: each admitted tick becomes one direct compute job over retained ranges. */
  const planDirectTicks = (
    plan: FramePlan,
    gp: GroupPlan,
    retained: RetainedEmitterResources,
  ): RenderFeatureStageFailedError | undefined => {
    const { names, group } = gp;
    // One retained owner keeps one frozen range list for its lifetime.
    let ranges = directSimulationRanges.get(retained);
    if (ranges === undefined) {
      ranges = Object.freeze(
        [
          names.particles,
          names.aliveIndices,
          names.counters,
          names.indirect,
          names.scratch,
          names.sharedInstances,
          names.custom,
        ].map((name) => requiredRange(retained.byName, name, 'simulation')),
      );
      directSimulationRanges.set(retained, ranges);
    }
    for (let tickIndex = 0; tickIndex < group.intents.length; tickIndex++) {
      const planned = group.intents[tickIndex];
      if (planned === undefined) return planFailure('compute-tick-plan-unavailable');
      if (planned.retained) continue;
      const runtime = runtimeData(
        plan.runtimeScratch,
        planned.intent,
        group.entry.camera,
        undefined,
        planned.localToWorld,
      );
      const entries = simulationEntries(
        planned.intent.emitter,
        immutableEmitters.has(planned.intent.emitter),
        planned.stagePlan,
        gp.entryPoints,
        () => simulationDispatches(planned.intent, planned.stagePlan),
      );
      plan.directCompute.simulation({
        program: gp.computeProgramName,
        tick: tickIndex,
        reset: planned.intent.reset ? resetCopiesOf(gp) : NO_COPIES,
        ranges,
        customStride: gp.customStride,
        entries,
        runtime,
      });
    }
    return undefined;
  };
  /** Runtime, event and parameter inputs of one tick: uploaded into retained storage or declared. */
  const declareTickInputs = (
    plan: FramePlan,
    gp: GroupPlan,
    tick: TickNames,
    planned: PlannedIntent | undefined,
    live: PlannedIntent | undefined,
  ): void => {
    const admission = plan.resourceAdmission;
    const retained = gp.retained;
    const tickData =
      live === undefined
        ? undefined
        : runtimeData(
            retained?.inputs === 'retained' && admission !== undefined
              ? plan.runtimeScratch
              : undefined,
            live.intent,
            gp.group.entry.camera,
            undefined,
            live.localToWorld,
          );
    if (retained?.inputs === 'retained' && admission !== undefined) {
      if (tickData !== undefined)
        uploadEmitterResource(admission, retained, tick.runtime, tickData);
      return;
    }
    const { names, hasEvents, parameterBytes } = gp;
    const template = planned?.intent ?? gp.firstIntent;
    plan.resources.push(
      bufferResource(tick.runtime, RUNTIME_BYTES, ['uniform'], tickData),
      ...(hasEvents
        ? [
            bufferResource(
              tick.eventInputs,
              gp.eventBufferBytes,
              ['storage'],
              live === undefined ? undefined : encodeEventBuffer(live.intent),
            ),
          ]
        : []),
      ...(parameterBytes === 0
        ? []
        : [
            bufferResource(
              tick.parameters,
              parameterBytes,
              ['uniform'],
              live?.intent.parameterBlock,
            ),
          ]),
      computeBindings(plan.nextBindingLayouts, tick.bindings, gp.computeProgramName, template, () =>
        simBindings(
          gp,
          tick.runtime,
          names.scratch,
          names.sharedInstances,
          tick.eventInputs,
          tick.parameters,
          tickDataInterfaceBindings(gp, template),
        ),
      ),
    );
  };
  const planTrailHistoryWrites = (
    plan: FramePlan,
    gp: GroupPlan,
    tick: TickNames,
    planned: PlannedIntent,
    enabled: boolean,
  ): RenderFeatureStageFailedError | undefined => {
    const admission = plan.resourceAdmission;
    const retained = gp.retained;
    for (let rendererIndex = 0; rendererIndex < gp.renderers.length; rendererIndex++) {
      const renderer = gp.renderers[rendererIndex] as (typeof gp.renderers)[number];
      if (
        renderer.enabled === false ||
        renderer.kind !== 'trail' ||
        !gp.entryPoints.has('forgeax_vfx_trail_history_main')
      )
        continue;
      const history = rendererNames(gp.group.program, rendererIndex).history;
      const historyNames = tick.history[rendererIndex];
      if (historyNames === undefined) return planFailure('recovery-history-bindings-missing');
      const historyData = enabled
        ? runtimeData(
            retained?.inputs === 'retained' && admission !== undefined
              ? plan.runtimeScratch
              : undefined,
            planned.intent,
            gp.group.entry.camera,
            undefined,
            planned.localToWorld,
            renderer,
            rendererIndex,
          )
        : undefined;
      if (retained?.inputs === 'retained' && admission !== undefined) {
        if (historyData !== undefined)
          uploadEmitterResource(admission, retained, historyNames.runtime, historyData);
      } else
        plan.resources.push(
          bufferResource(historyNames.runtime, RUNTIME_BYTES, ['uniform'], historyData),
          computeBindings(
            plan.nextBindingLayouts,
            historyNames.bindings,
            gp.computeProgramName,
            planned.intent,
            () =>
              simBindings(
                gp,
                historyNames.runtime,
                history,
                gp.names.sharedInstances,
                tick.eventInputs,
                tick.parameters,
                tickDataInterfaceBindings(gp, planned.intent),
              ),
          ),
        );
      plan.passes.push({
        kind: 'compute',
        enabled,
        name: historyNames.write,
        program: gp.computeProgramName,
        bindings: historyNames.bindings,
        dispatches: [
          {
            kind: 'direct',
            entryPoint: 'forgeax_vfx_trail_history_main',
            workgroups: [Math.max(1, Math.ceil(renderer.capacity / WORKGROUP_SIZE))],
          },
        ],
      });
    }
    return undefined;
  };
  const recoveryTemporalOrder = (intent: VfxGpuTickIntent) => {
    if (!intent.recovering) return undefined;
    const points = (intent.recoveryContext?.dataInterfaces ?? []).flatMap((resource) =>
      resource.recovery?.temporal ? [resource.recovery.temporal] : [],
    );
    const first = points[0];
    if (!first) return undefined;
    if (
      points.some(
        (point) =>
          point.timeline !== first.timeline ||
          point.epoch !== first.epoch ||
          point.tick !== first.tick,
      )
    )
      return planFailure({
        code: 'vfx-recovery-timeline-conflict',
        expected: 'one coordinated producer timeline for a recovery compute tick',
        hint: 'publish the coupled producer snapshots at one native temporal point',
        detail: { player: intent.player, emitter: intent.emitter.id, tick: intent.tick },
      });
    return { ...first, phase: 'consumer' as const };
  };
  const planTickPasses = (
    plan: FramePlan,
    gp: GroupPlan,
  ): RenderFeatureStageFailedError | undefined => {
    const { group } = gp;
    for (let tickIndex = 0; tickIndex < group.program.resource.tickCapacity; tickIndex++) {
      const planned = group.intents[tickIndex] ?? gp.first;
      const enabled =
        planned !== undefined && tickIndex < group.intents.length && !planned.retained;
      const tick = tickNames(group.program, tickIndex, gp.renderers.length);
      declareTickInputs(plan, gp, tick, planned, enabled ? planned : undefined);
      if (planned === undefined) continue;
      const dispatches = simulationDispatches(planned.intent, planned.stagePlan).filter(
        (dispatch) => gp.entryPoints.has(dispatch.entryPoint),
      );
      if (dispatches.length === 0) continue;
      const tickPassStart = plan.passes.length;
      if (tickIndex === 0 || (enabled && planned.intent.reset))
        plan.passes.push({
          kind: 'copy',
          name: tick.reset,
          enabled: enabled && planned.intent.reset,
          copies: resetCopiesOf(gp),
        });
      plan.passes.push({
        kind: 'compute',
        enabled,
        name: tick.simulate,
        program: gp.computeProgramName,
        bindings: tick.bindings,
        dispatches,
      });
      const failure = planTrailHistoryWrites(plan, gp, tick, planned, enabled);
      if (failure !== undefined) return failure;
      const temporal = recoveryTemporalOrder(planned.intent);
      if (temporal instanceof RenderFeatureStageFailedError) return temporal;
      if (temporal)
        for (let index = tickPassStart; index < plan.passes.length; index++) {
          const pass = plan.passes[index];
          if (pass === undefined) throw new Error(`Missing VFX temporal pass ${index}`);
          if (pass.kind === 'compute' || pass.kind === 'copy')
            plan.passes[index] = { ...pass, temporal };
        }
      if (enabled)
        group.stream.ranges?.push({
          sequence: planned.intent.sequence,
          start: tickPassStart,
          end: plan.passes.length,
        });
    }
    return undefined;
  };
  /** Projection batching applies when the arena can hold each per-view projection slab. */
  const projectionBatchProgram = (
    plan: FramePlan,
    gp: GroupPlan,
    instanceBytes: number,
    historyBytes: number,
  ): VfxComputeBatchProgram | undefined => {
    const batch = gp.retained?.batch;
    const arena = plan.retainedArena;
    if (batch === undefined || arena?.supports(instanceBytes, STORAGE_USAGE) !== true)
      return undefined;
    return arena.supports(historyBytes, STORAGE_USAGE) &&
      arena.supports(gp.indirectWords.byteLength, STORAGE_USAGE, 20) &&
      arena.supports(COUNTERS_BYTES, STORAGE_USAGE, COUNTERS_BYTES)
      ? batch
      : undefined;
  };
  const describeRendererView = (
    plan: FramePlan,
    gp: GroupPlan,
    view: GroupView,
    index: number,
    renderer: ParticleRenderer,
  ): RendererView | RenderFeatureStageFailedError => {
    const mesh = gp.meshes[index];
    const batch = gp.retained?.batch;
    let facts = gp.emitterFacts.renderers[index];
    if (
      facts === undefined ||
      (!(facts instanceof RenderFeatureStageFailedError) &&
        (facts.mesh !== mesh || facts.batch !== batch))
    ) {
      facts = describeRenderer(plan, gp, index, renderer, mesh, batch);
      gp.emitterFacts.renderers[index] = facts;
    }
    if (facts instanceof RenderFeatureStageFailedError) return facts;
    const rendererRow = rendererNames(gp.group.program, index);
    return {
      ...facts.statics,
      view,
      index,
      renderer,
      names: rendererRow.view,
      simulationHistory: rendererRow.history,
      meshKey: gp.meshKeys[index],
      projectionProgram: facts.singleProjection ?? gp.computeProgramName,
      dispatches: facts.dispatches,
    };
  };
  /** Player-independent renderer facts for one emitter, world, mesh and batched storage. */
  const describeRenderer = (
    plan: FramePlan,
    gp: GroupPlan,
    index: number,
    renderer: ParticleRenderer,
    mesh: MeshAsset | undefined,
    batch: VfxComputeBatchProgram | undefined,
  ): RendererFrameFacts | RenderFeatureStageFailedError => {
    const { context } = plan.resolution;
    const topologyPlan = isParticleTopologyRenderer(renderer)
      ? createTopologyResourcePlan(renderer)
      : undefined;
    if (topologyPlan !== undefined && !topologyPlan.ok) return planFailure(topologyPlan.error);
    const publishedMaterial = gp.group.entry.materials.get(renderer.material);
    const reference = publishedMaterial?.reference;
    const resolvedMaterial =
      reference === undefined
        ? publishedMaterial
        : context.resolveMaterialTemplate?.(reference.handle, reference.revision);
    if (reference !== undefined && resolvedMaterial === undefined)
      return planFailure('particle-material-template-unavailable');
    const material = resolvedMaterial?.asset;
    const projection = resolvedMaterial?.projection;
    const preparedInputs = prepareParticleMaterialInputs(
      renderer,
      material,
      gp.firstIntent.emitter.reflection.renderers?.[index]?.materialInputDefinitions,
    );
    if (!preparedInputs.ok) return planFailure(preparedInputs.error);
    const hasParticleInputs = preparedInputs.value.lanes > 0;
    const materialPass = particleMaterialPass(
      renderer.kind,
      material,
      hasParticleInputs,
      projection === undefined ? undefined : { projection, context: context.materialContext },
      renderer.kind === 'mesh' && renderer.lighting === 'unlit',
      renderer.shading,
    );
    const materialContract = context.materialShaderBindingContract?.(materialPass.shader);
    const instanceBytes = particleInstanceBytes(
      renderer,
      gp.capacity,
      preparedInputs.value.stride,
      topologyPlan?.value.vertexBytes,
    );
    const historyBytes =
      renderer.kind === 'trail' ? gp.capacity * (Math.max(2, renderer.historyLength) + 1) * 16 : 16;
    const projectionBatch = projectionBatchProgram(plan, gp, instanceBytes, historyBytes);
    const statics: RendererStatics = {
      castsShadow: renderer.kind === 'mesh' && renderer.castShadows === true,
      material,
      inputLanes: preparedInputs.value.lanes,
      hasParticleInputs,
      materialPass,
      mesh,
      submesh: renderer.kind === 'mesh' ? mesh?.submeshes[renderer.submesh ?? 0] : undefined,
      indexFormat: mesh?.indices instanceof Uint32Array ? 'uint32' : 'uint16',
      materialBindingContract: materialContract?.bindings,
      sceneDepthVersion: materialPass.sceneDepth ?? materialContract?.sceneDepth,
      sceneDepthBinding: particleMaterialSceneDepthBinding(materialContract?.bindings),
      renderState: particleRendererRenderState(
        renderer.kind,
        renderer.kind === 'billboard' ? renderer.blend : undefined,
        materialPass.renderState,
      ),
      vertexLayout: particleVertexLayout(renderer, hasParticleInputs),
      instanceBytes,
      historyBytes,
      projectionBatch,
    };
    return {
      mesh,
      batch,
      statics,
      // Batched storage implies the emitter's shared program name.
      singleProjection:
        batch !== undefined && projectionBatch === undefined
          ? `${gp.computeProgramName}.single-projection`
          : undefined,
      dispatches: projectionDispatches(renderer, gp.capacity, gp.entryPoints),
    };
  };
  const retainRendererProjection = (
    plan: FramePlan,
    gp: GroupPlan,
    rv: RendererView,
  ): RetainedProjection | undefined => {
    const { retainedArena, resourceAdmission } = plan;
    if (
      gp.retained?.inputs !== 'retained' ||
      retainedArena === undefined ||
      resourceAdmission === undefined
    )
      return undefined;
    const retained = retainProjectionResources({
      frame: gp.retained,
      batch: rv.projectionBatch,
      instance: gp.arenaInstance,
      program: rv.projectionProgram,
      view: rv.view.work.view.identity,
      renderer: rv.index,
      instanceBytes: rv.instanceBytes,
      historyBytes: rv.historyBytes,
      indirectBytes: gp.indirectWords.byteLength,
      arena: retainedArena,
      admission: resourceAdmission,
    });
    if (retained?.binding !== undefined)
      keepBindingLayout(plan, gp.firstIntent.emitter, retained.binding);
    return retained;
  };
  const declareProjectionCopies = (
    gp: GroupPlan,
    rv: RendererView,
    retained: RetainedProjection | undefined,
  ): void => {
    const { names, view } = rv;
    const { resources, passes } = view.work;
    const indirectBytes = gp.indirectWords.byteLength;
    if (retained === undefined)
      resources.push(
        bufferResource(names.instances, rv.instanceBytes, ['storage', 'vertex']),
        bufferResource(names.history, rv.historyBytes, ['storage']),
        bufferResource(names.aliveIndices, gp.capacity * 4, ['storage']),
        bufferResource(names.counters, COUNTERS_BYTES, ['storage']),
        bufferResource(names.indirect, indirectBytes, ['storage', 'indirect']),
      );
    passes.push({
      kind: 'copy',
      name: names.copy,
      enabled: gp.renderEnabled && (view.visible || rv.castsShadow),
      copies: [
        { source: gp.names.aliveIndices, destination: names.aliveIndices, size: gp.capacity * 4 },
        { source: gp.names.counters, destination: names.counters, size: COUNTERS_BYTES },
        { source: gp.names.indirect, destination: names.indirect, size: indirectBytes },
        ...(rv.renderer.kind === 'trail'
          ? [{ source: rv.simulationHistory, destination: names.history, size: rv.historyBytes }]
          : []),
      ],
    });
  };
  const declareProjectionRuntime = (
    plan: FramePlan,
    gp: GroupPlan,
    rv: RendererView,
    retained: RetainedProjection | undefined,
  ): ArrayBufferView | undefined => {
    const admission = plan.resourceAdmission;
    const { names, view, renderer } = rv;
    const latest = gp.latest;
    const projectionData =
      latest === undefined
        ? undefined
        : runtimeData(
            retained !== undefined && admission !== undefined ? plan.runtimeScratch : undefined,
            latest.intent,
            view.camera,
            rv.material,
            gp.latestTransform,
            renderer,
            rv.index,
            rv.inputLanes,
            meshDrawRange(renderer, rv.mesh, rv.submesh),
            true,
          );
    if (retained !== undefined && admission !== undefined) {
      if (projectionData !== undefined && retained.runtime !== undefined)
        admission.upload(
          { view: view.work.view.identity },
          retained.runtime.name,
          retained.runtime.offset,
          projectionData,
        );
      return projectionData;
    }
    view.work.resources.push(
      bufferResource(names.runtime, RUNTIME_BYTES, ['uniform'], projectionData),
      computeBindings(
        plan.nextBindingLayouts,
        names.computeBindings,
        rv.projectionProgram,
        gp.firstIntent,
        () =>
          simBindings(
            gp,
            names.runtime,
            names.history,
            names.instances,
            gp.names.projectionEventInputs,
            gp.names.parameters,
            gp.dataInterfaces.bindings,
            names.aliveIndices,
            names.counters,
            names.indirect,
          ),
      ),
    );
    return undefined;
  };
  /** Project simulated particles into this view's instances, as a direct job or a compute pass. */
  const planRendererProjection = (
    plan: FramePlan,
    gp: GroupPlan,
    rv: RendererView,
  ): RetainedProjection | undefined | RenderFeatureStageFailedError => {
    const admission = plan.resourceAdmission;
    if (rv.projectionProgram !== gp.computeProgramName && admission !== undefined) {
      if (gp.preparedProgram === undefined) return planFailure('emitter-program-not-prepared');
      admission.program(
        'frame',
        rv.projectionProgram,
        gp.preparedProgram.program,
        gp.programDeclaration.preparePipelines,
      );
    }
    const retained = retainRendererProjection(plan, gp, rv);
    declareProjectionCopies(gp, rv, retained);
    const runtime = declareProjectionRuntime(plan, gp, rv, retained);
    const dispatches = rv.dispatches;
    const { names, view } = rv;
    const enabled = gp.renderEnabled && (view.visible || rv.castsShadow);
    if (retained?.batch !== undefined && gp.retained !== undefined) {
      if (enabled && runtime !== undefined) {
        const frame = gp.retained;
        const entries = dispatches.map((dispatch) => dispatch.entryPoint);
        let row = directProjectionRows.get(retained);
        if (row?.frame !== frame || !sameEntries(row.entries, entries)) {
          row = {
            frame,
            ranges: Object.freeze([
              requiredRange(frame.byName, gp.names.particles, 'frame'),
              requiredRange(retained.byName, names.aliveIndices, 'view'),
              requiredRange(retained.byName, names.counters, 'view'),
              requiredRange(retained.byName, names.indirect, 'view'),
              requiredRange(retained.byName, names.history, 'view'),
              requiredRange(retained.byName, names.instances, 'view'),
              requiredRange(frame.byName, gp.names.custom, 'frame'),
            ]),
            entries: Object.freeze(entries),
          };
          directProjectionRows.set(retained, row);
        }
        plan.directCompute.projection(view.work.view.identity, {
          program: gp.computeProgramName,
          customStride: gp.customStride,
          ranges: row.ranges,
          entries: row.entries,
          runtime,
        });
      }
    } else if (dispatches.length > 0) {
      view.work.passes.push({
        kind: 'compute',
        name: names.project,
        enabled,
        program: rv.projectionProgram,
        bindings: names.computeBindings,
        dispatches,
      });
    }
    return retained;
  };
  const declareGraphics = (
    gp: GroupPlan,
    rv: RendererView,
    projectionRuntime: string | undefined,
  ): { readonly program: string; readonly bindings: string[] } => {
    const { names, view, mesh } = rv;
    const identity = view.work.view.identity;
    const cached = names.graphics.get(identity);
    const descriptor = graphicsProgramDescriptor(cached?.descriptor, {
      shader: rv.materialPass.shader,
      preparePipelines: gp.source?.preparePipelines ? true : undefined,
      vertexLayout: rv.vertexLayout,
      particleInputLanes: rv.hasParticleInputs ? rv.inputLanes : undefined,
      colorFormat: view.colorTarget?.format ?? 'rgba8unorm-srgb',
      depthFormat: view.depthTarget?.format,
      sampleCount: view.colorTarget?.sampleCount ?? 1,
      topology: rv.submesh?.topology ?? 'triangle-list',
      indexFormat: mesh?.indices === undefined ? undefined : rv.indexFormat,
      renderState: rv.renderState,
    });
    let program = cached;
    if (program?.descriptor !== descriptor) {
      const key = vfxGraphicsProgramKey(descriptor);
      program = {
        descriptor,
        shared: key === undefined ? undefined : `vfx.graphics.p-${internedId(key)}`,
      };
      names.graphics.set(identity, program);
    }
    view.work.resources.push({
      kind: 'vertex-data',
      name: names.vertexData,
      layout: rv.vertexLayout,
      buffer: names.instances,
    });
    const sceneDepthBinding = rv.sceneDepthBinding;
    const shared = program.shared;
    if (shared !== undefined) return declareSharedGraphics(rv, descriptor, shared);
    view.work.resources.push(
      { kind: 'graphics-program', name: names.graphicsProgram, program: descriptor },
      {
        kind: 'graphics-bindings',
        name: names.graphicsBindings,
        program: names.graphicsProgram,
        values: particleBindingValues(
          names.bindingValues,
          identity,
          projectionRuntime,
          names.instances,
          sceneDepthBinding,
        ),
        ...(sceneDepthBinding !== undefined && view.depthTarget !== undefined
          ? { logicalTargets: { sceneDepth: view.depthTarget.name } }
          : {}),
      },
    );
    const drawBindings = [names.graphicsBindings];
    if (particleMaterialUsesBindings(rv.materialBindingContract))
      drawBindings.push(declareMaterialBindings(rv));
    return { program: names.graphicsProgram, bindings: drawBindings };
  };
  const declareSharedGraphics = (
    rv: RendererView,
    descriptor: GraphicsProgramDescriptor,
    shared: string,
  ): { readonly program: string; readonly bindings: string[] } => {
    const { view } = rv;
    const sceneDepthBinding = rv.sceneDepthBinding;
    const declared = getOrCreate(view.work.graphics, shared, () => {
      view.work.shared.push({ kind: 'graphics-program', name: shared, program: descriptor });
      return { bindings: new Map(), materials: new Map() };
    });
    const bindings = getOrCreate(declared.bindings, sceneDepthBinding, () => {
      const name = `${shared}.bindings${sceneDepthBinding === undefined ? '' : `.d-${sceneDepthBinding}`}`;
      view.work.shared.push({
        kind: 'graphics-bindings',
        name,
        program: shared,
        values: viewBindingValues(sceneDepthBinding),
        ...(sceneDepthBinding !== undefined && view.depthTarget !== undefined
          ? { logicalTargets: { sceneDepth: view.depthTarget.name } }
          : {}),
      });
      return name;
    });
    if (!particleMaterialUsesBindings(rv.materialBindingContract))
      return { program: shared, bindings: [bindings] };
    const material = rv.renderer.material;
    const materialBindings = getOrCreate(declared.materials, material, () => {
      const source = typeof material === 'number' ? `h${material}` : `s${internedId(material)}`;
      const name = `${shared}.material-bindings.${source}`;
      view.work.shared.push({
        kind: 'graphics-bindings',
        name,
        program: shared,
        values: Object.freeze({ group: 1, material: Object.freeze({ handle: material }) }),
      });
      return name;
    });
    return { program: shared, bindings: [bindings, materialBindings] };
  };
  const declareMaterialBindings = (rv: RendererView): string => {
    const { names } = rv;
    names.materialBindings ??= `${names.prefix}.material-bindings`;
    const materialBindings = names.materialBindings;
    rv.view.work.resources.push({
      kind: 'graphics-bindings',
      name: materialBindings,
      program: names.graphicsProgram,
      values: materialBindingValues(names.bindingValues, rv.renderer.material),
    });
    return materialBindings;
  };
  const sharedMeshGeometry = (
    gp: GroupPlan,
    rv: RendererView,
  ): SharedMeshGeometry | RenderFeatureStageFailedError => {
    const { mesh, meshKey } = rv;
    if (mesh === undefined || meshKey === undefined)
      return planFailure('renderer-mesh-input-missing');
    const work = rv.view.work;
    const world = gp.group.entry.worldId;
    const layout = vertexLayoutId(rv.vertexLayout);
    const key = `${world}:${typeof meshKey}:${meshKey}:${layout}`;
    const prior = work.meshGeometry.get(key);
    // One frame resolves one mesh object per world and source key.
    if (prior !== undefined)
      return prior.mesh === mesh ? prior : planFailure('renderer-mesh-identity-conflict');
    const geometryData = particleMeshVerticesCached(mesh);
    if (geometryData.length === 0) return planFailure('renderer-mesh-geometry-empty');
    const source = typeof meshKey === 'number' ? `h${meshKey}` : `s${internedId(meshKey)}`;
    const prefix = `vfx.w-${world}.mesh-${source}.l-${layout}`;
    const geometryBuffer = `${prefix}.geometry-buffer`;
    const geometry = `${prefix}.geometry`;
    work.shared.push(
      bufferResource(geometryBuffer, geometryData.byteLength, ['vertex'], geometryData),
      { kind: 'vertex-data', name: geometry, layout: rv.vertexLayout, buffer: geometryBuffer },
    );
    const indexUpload = particleMeshIndices(mesh);
    let indexData: DrawGeometry['indexData'];
    if (indexUpload !== undefined) {
      const indexBuffer = `${prefix}.index-buffer`;
      const indices = `${prefix}.indices`;
      work.shared.push(
        bufferResource(indexBuffer, indexUpload.byteLength, ['index'], indexUpload),
        { kind: 'index-data', name: indices, format: rv.indexFormat, buffer: indexBuffer },
      );
      indexData = { resource: indices, format: rv.indexFormat };
    }
    const shared: SharedMeshGeometry = {
      mesh,
      geometry,
      ...(indexData === undefined ? {} : { indexData }),
    };
    work.meshGeometry.set(key, shared);
    return shared;
  };
  /** Vertex and index streams of one renderer view; mesh renderers read their shared geometry. */
  const declareDrawGeometry = (
    gp: GroupPlan,
    rv: RendererView,
  ): DrawGeometry | RenderFeatureStageFailedError => {
    const { names } = rv;
    if (rv.renderer.kind !== 'mesh')
      return { vertexData: [{ slot: 0, resource: names.vertexData }] };
    const shared = sharedMeshGeometry(gp, rv);
    if (shared instanceof RenderFeatureStageFailedError) return shared;
    const vertexData = [
      { slot: 0, resource: shared.geometry },
      { slot: 1, resource: names.vertexData },
    ];
    return shared.indexData === undefined
      ? { vertexData }
      : { vertexData, indexData: shared.indexData };
  };
  const indirectDraw = (rv: RendererView, geometry: DrawGeometry): RasterDraw['draw'] => ({
    kind: geometry.indexData === undefined ? 'draw-indirect' : 'draw-indexed-indirect',
    resource: rv.names.indirect,
    offset: rv.index * 20,
  });
  const declareShadowCaster = (
    gp: GroupPlan,
    rv: RendererView,
    projectionRuntime: string | undefined,
    geometry: DrawGeometry,
  ): void => {
    const { names, view } = rv;
    view.work.resources.push(
      {
        kind: 'graphics-program',
        name: names.shadowProgram,
        program: {
          shader: 'forgeax::vfx-render.particles.mesh-shadow',
          ...(gp.source?.preparePipelines ? { preparePipelines: true } : {}),
          vertexLayout: rv.vertexLayout,
          ...(rv.hasParticleInputs ? { particleInputLanes: rv.inputLanes } : {}),
          colorFormats: [],
          depthFormat: 'depth32float',
          topology: rv.submesh?.topology ?? 'triangle-list',
          ...(rv.mesh?.indices === undefined ? {} : { indexFormat: rv.indexFormat }),
          renderState: { depthWriteEnabled: true, cullMode: 'none' },
        },
      },
      {
        kind: 'graphics-bindings',
        name: names.shadowBindings,
        program: names.shadowProgram,
        values: particleBindingValues(
          names.bindingValues,
          `shadow:${rv.view.work.view.identity}`,
          projectionRuntime,
          names.instances,
          undefined,
        ),
      },
    );
    view.work.passes.push({
      kind: 'shadow-caster',
      name: names.shadow,
      enabled: gp.renderEnabled,
      draws: [
        {
          program: names.shadowProgram,
          bindings: [names.shadowBindings],
          ...geometry,
          draw: indirectDraw(rv, geometry),
        },
      ],
    });
  };
  const rasterPass = (
    rv: RendererView,
    graphics: { readonly program: string; readonly bindings: string[] },
    geometry: DrawGeometry,
  ): RasterPass => {
    const { names, view } = rv;
    const { depthTarget } = view;
    const attachments = view.work.attachments;
    return {
      kind: 'raster',
      enabled: view.visible,
      name: names.raster,
      colorAttachments: attachments.color,
      ...(attachments.depth === undefined ? {} : { depthStencilAttachment: attachments.depth }),
      ...(rv.sceneDepthBinding !== undefined && depthTarget !== undefined
        ? {
            sampledTargets: attachments.sampled ?? [depthTarget.name],
            ...(rv.sceneDepthVersion === undefined ? {} : { sceneDepth: rv.sceneDepthVersion }),
          }
        : {}),
      draws: [
        {
          program: graphics.program,
          bindings: graphics.bindings,
          ...geometry,
          draw: indirectDraw(rv, geometry),
        },
      ],
    };
  };
  const planRendererView = (
    plan: FramePlan,
    gp: GroupPlan,
    rv: RendererView,
  ): RenderFeatureStageFailedError | undefined => {
    const projection = planRendererProjection(plan, gp, rv);
    if (projection instanceof RenderFeatureStageFailedError) return projection;
    const projectionRuntime = projection?.batch === undefined ? rv.names.runtime : undefined;
    const graphics = declareGraphics(gp, rv, projectionRuntime);
    const geometry = declareDrawGeometry(gp, rv);
    if (geometry instanceof RenderFeatureStageFailedError) return geometry;
    if (rv.castsShadow) declareShadowCaster(gp, rv, projectionRuntime, geometry);
    const work = rv.view.work;
    (rv.renderState?.blend === undefined ? work.opaque : work.blended).push(
      rasterPass(rv, graphics, geometry),
    );
    return undefined;
  };
  const planGroupView = (
    plan: FramePlan,
    gp: GroupPlan,
    work: ViewWork,
    camera: ParticleRenderCamera,
  ): RenderFeatureStageFailedError | undefined => {
    // Layers affect this camera's raster admission only. Hidden particles keep
    // their shared simulation, history, other-view visibility and GPU events.
    if (((gp.source?.renderLayers ?? 1) & (work.view.selectedView?.cullMask ?? 0xffffffff)) === 0)
      return undefined;
    const latest = gp.latest;
    const view: GroupView = {
      work,
      camera,
      colorTarget: work.colorTarget,
      depthTarget: work.depthTarget,
      visible:
        gp.renderEnabled &&
        latest !== undefined &&
        plan.resolution.emitterVisible(
          latest.intent.emitter,
          camera,
          gp.latestTransform,
          gp.source?.worldBounds,
        ) &&
        latest.visible,
    };
    for (let rendererIndex = 0; rendererIndex < gp.renderers.length; rendererIndex++) {
      const renderer = gp.renderers[rendererIndex] as (typeof gp.renderers)[number];
      // Disabled entries remain in the cooked renderer index space but do
      // not acquire projection, graphics, or shadow resources.
      if (renderer.enabled === false) continue;
      const rv = describeRendererView(plan, gp, view, rendererIndex, renderer);
      if (rv instanceof RenderFeatureStageFailedError) return rv;
      const failure = planRendererView(plan, gp, rv);
      if (failure !== undefined) return failure;
    }
    return undefined;
  };
  const planGroupViews = (
    plan: FramePlan,
    gp: GroupPlan,
  ): RenderFeatureStageFailedError | undefined => {
    // Older programs still simulate and acknowledge their ordered ticks,
    // but only this stream's final admitted program can be presented.
    if (gp.group.stream.lastGroup !== gp.group.key) return undefined;
    for (const work of plan.viewWork) {
      const camera =
        work.view.selectedView ??
        gp.group.entry.views.find((entry) => entry.identity === work.view.identity)?.camera;
      if (camera === undefined) continue;
      const failure = planGroupView(plan, gp, work, camera);
      if (failure !== undefined) return failure;
    }
    return undefined;
  };
  /** Declare one group's storage, simulation ticks and per-view draws, recording its declaration ranges. */
  const planGroup = (
    plan: FramePlan,
    group: EmitterGroup,
  ): RenderFeatureStageFailedError | undefined => {
    const firstIntent = group.intents[0]?.intent ?? group.preparation;
    if (firstIntent === undefined) return undefined;
    const facts = describeGroup(plan, group, firstIntent);
    if (facts instanceof RenderFeatureStageFailedError) return facts;
    const dataInterfaces = planGroupDataInterfaces(plan, facts);
    if (dataInterfaces instanceof RenderFeatureStageFailedError) return dataInterfaces;
    const indirectWords = groupIndirectWords(facts.emitterFacts, facts.renderers, facts.meshes);
    if (indirectWords === undefined) return planFailure('renderer-indirect-layout-unavailable');
    const programDeclaration = declareComputeProgram(plan, facts);
    const emitter = group.program.resource;
    retainTickCapacity(emitter, group.intents.length, planSerial);
    // Provider-owned data-interface resources keep per-frame declarations.
    const retained =
      dataInterfaces.resources.length === 0
        ? retainGroupStorage(plan, facts, programDeclaration, indirectWords)
        : undefined;
    // The facts object becomes the group plan: one record per group and plan.
    const gp = Object.assign(facts, {
      dataInterfaces,
      indirectWords,
      programDeclaration,
      retained,
    }) as GroupPlan;
    if (retained === undefined || retained.inputs === 'frame')
      declareGroupStorage(plan, gp, retained !== undefined);
    declareTrailHistory(plan, gp);
    plan.resetZeroBytes = Math.max(plan.resetZeroBytes, facts.emitterFacts.resetZeroBytes);
    const tickFailure =
      retained?.batch !== undefined
        ? planDirectTicks(plan, gp, retained)
        : planTickPasses(plan, gp);
    if (tickFailure !== undefined) return tickFailure;
    const viewFailure = planGroupViews(plan, gp);
    if (viewFailure !== undefined) return viewFailure;
    return undefined;
  };
  const declareGroups = (plan: FramePlan): RenderFeatureStageFailedError | undefined => {
    // Matching orders need neither range tracking nor a second copy of any declarations.
    let previous: EmitterGroup | undefined;
    let orderedGroups = true;
    for (const group of plan.groups.values()) {
      if (previous && compareKeys(previous, group) > 0) {
        orderedGroups = false;
        break;
      }
      previous = group;
    }
    if (orderedGroups) {
      for (const group of plan.groups.values()) {
        const failure = planGroup(plan, group);
        if (failure) return failure;
      }
      return undefined;
    }
    const authored = [...plan.groups.values()];
    const sorted = authored.slice().sort(compareKeys);
    const retained = plan.retainedArena !== undefined;
    const arrays: (PlanPass | PlanResource)[][] = retained
      ? [plan.passes, ...plan.viewWork.flatMap((work) => [work.passes, work.opaque, work.blended])]
      : [plan.resources, ...plan.viewWork.map((work) => work.resources)];
    const ranges = new Map<EmitterGroup, GroupDeclarationRanges>();
    const offsets = arrays.map((array) => array.length);
    let starts = offsets;
    for (const group of retained ? sorted : authored) {
      const failure = planGroup(plan, group);
      if (failure) return failure;
      const ends = arrays.map((array) => array.length);
      ranges.set(group, { starts, ends });
      starts = ends;
    }
    // The Arena needs stable key order. Commands, including translucent draws, use authored order.
    const frameIndices = retained ? ([] as number[]) : undefined;
    const ordered = (retained ? authored : sorted).map(
      (group) => ranges.get(group) as GroupDeclarationRanges,
    );
    reorderDeclarations(arrays, ordered, offsets, frameIndices);
    if (frameIndices) {
      for (const stream of plan.streams.values()) {
        if (stream.ranges) remapTickPassRanges(stream.ranges, frameIndices);
      }
    }
    return undefined;
  };
  const finishPlanOrder = (plan: FramePlan): void => {
    reorderStreamTickBlocks(plan.passes, plan.streams.values());
    for (const work of plan.viewWork) {
      if (work.shared.length === 0) continue;
      work.shared.sort(compareSharedDeclarations);
      for (const resource of work.shared) work.resources.push(resource);
    }
    if (plan.resetZeroBytes > 0)
      plan.resources.push(bufferResource(RESET_ZERO, plan.resetZeroBytes, ['copy-src']));
    const bindingsOf = (name: string) => plan.nextBindingLayouts.get(name)?.resource;
    coalesceComputeWork(plan.passes, plan.privateComputePrograms, bindingsOf);
    for (const work of plan.viewWork)
      coalesceComputeWork(work.passes, plan.privateComputePrograms, bindingsOf);
    plan.directCompute.finishFrame(plan.resources, plan.passes);
    for (const work of plan.viewWork)
      plan.directCompute.finishView(work.view.identity, work.resources, work.passes);
    // All emitters share each view's color/depth targets. Finish projection
    // and opaque coverage before blending, regardless of Player spawn order.
    // Keep authored ordering within each group and GPU particle sorting intact.
    for (const work of plan.viewWork)
      work.passes.push(
        ...coalesceVfxRasterPasses(work.opaque, 'opaque'),
        ...coalesceVfxRasterPasses(work.blended, 'blended'),
      );
  };
  const sourceFeedback = (plan: FramePlan, entry: ExtractedWorld) => {
    const acknowledged: number[] = [];
    const published: number[] = [];
    for (const { sequence, state } of plan.outcomes) {
      acknowledged.push(sequence);
      if (state === 'dispatched') published.push(sequence);
    }
    return {
      runtimeId: entry.runtimeId,
      renderGeneration: entry.renderGeneration,
      gpuEvents: entry.eventOutput
        ? gpuEventReadbacks.ready(
            entry.runtimeId,
            entry.eventOutput.epoch,
            plan.resolution.context.generation,
          )
        : [],
      visibility: [...entry.emitterState.values()].map((state) => ({
        player: state.player,
        emitter: state.emitter.id,
        visible: entry.views.some((view) =>
          plan.resolution.emitterVisible(
            state.emitter,
            view.camera,
            state.localToWorld,
            state.worldBounds,
          ),
        ),
      })),
      acknowledged,
      published,
      missingRetained: plan.resolution.missingRetained.get(entry.runtimeId) ?? [],
      missingIntents: plan.resolution.missingIntents.get(entry.runtimeId) ?? [],
    };
  };
  /** Only our generated metadata is retained, after every source read. */
  const retainBufferLayouts = (
    nextBufferLayouts: Map<string, StaticBuffer>,
    declarations: PlanResource[],
  ): void => {
    for (let index = 0; index < declarations.length; index += 1) {
      const resource = declarations[index];
      // Upload declarations keep their current bytes and ordinary lifetime.
      if (
        resource?.kind !== 'buffer' ||
        Object.hasOwn(resource, 'data') ||
        Object.hasOwn(resource, 'uploads')
      )
        continue;
      const previous = nextBufferLayouts.get(resource.name) ?? bufferLayouts.get(resource.name);
      const retained =
        previous !== undefined &&
        previous.size === resource.size &&
        previous.usage.length === resource.usage.length &&
        previous.usage.every((usage, index) => usage === resource.usage[index])
          ? previous
          : ownRenderFeatureProgramData(resource);
      nextBufferLayouts.set(resource.name, retained);
      declarations[index] = retained;
    }
  };
  /** Record the pending submission, publish source feedback, and hand the work to the Host. */
  const publishPlan = (plan: FramePlan): RenderFeaturePlan => {
    const { frame, nativePlan } = plan;
    const { context } = plan.resolution;
    const publishEventReadbacks = () => {
      const eventSource = frame.source,
        eventResource = eventSource ? `vfx.a-${eventSource.runtimeId}.di-gpu-events` : '';
      const readbacks =
        eventSource?.eventOutput && plan.sharedDataInterfaces.has(eventResource)
          ? gpuEventReadbacks.append({
              frame: frame.frameNumber,
              runtimeId: eventSource.runtimeId,
              ...eventSource.eventOutput,
              generation: context.generation,
              resource: eventResource,
              resources: plan.resources,
              passes: plan.passes,
            })
          : [];
      if (
        eventSource?.eventOutput &&
        plan.sharedDataInterfaces.has(eventResource) &&
        readbacks.length === 0
      ) {
        const output = plan.sharedDataInterfaces.get(eventResource);
        if (output?.kind === 'buffer' && output.data instanceof Uint8Array)
          new DataView(
            output.data.buffer,
            output.data.byteOffset,
            output.data.byteLength,
          ).setUint32(4, 0, true);
      }
      return readbacks;
    };
    const readbacks = publishEventReadbacks();
    const frameResources: PlanResource[] = [
      ...plan.sharedDataInterfaces.values(),
      ...[...plan.sharedComputePrograms]
        .sort((a, b) => a[0] - b[0])
        .map(([, resource]) => resource),
      ...plan.resources,
    ];
    projectVfxEntryPointLayouts([
      { resources: frameResources, passes: plan.passes },
      ...plan.viewWork,
    ]);
    const observation = planObservation(frame.frameNumber, [
      plan.passes,
      ...plan.viewWork.map((work) => work.passes),
    ]);
    const source = frame.source;
    const feedback = source === undefined ? undefined : sourceFeedback(plan, source);
    const requiredPasses: string[] = [];
    for (const pass of plan.passes) if (pass.enabled !== false) requiredPasses.push(pass.name);
    pendingFrames.set(frame.frameNumber, {
      receipt: source &&
        feedback && {
          runtimeId: source.runtimeId,
          ledger: runtimeStates.get(source.runtimeId)?.submitted,
          rebuilt: !plan.resolution.missingRetained.has(source.runtimeId),
          outcomes: plan.outcomes,
          gpuEvents: feedback.gpuEvents,
          requiredPasses,
          observation,
        },
      fields: plan.fieldNames,
      generation: context.generation,
    });
    const sourceRows = feedback === undefined ? [] : [feedback];
    for (const key of receivedRetained.keys())
      if (!plan.resolution.liveRetained.has(key)) receivedRetained.delete(key);
    recentQueued.endFrame();
    // Bound templates to the current successful producer roster. A removed
    // player or replaced program cannot keep its layouts alive indefinitely.
    spareBindingLayouts = bindingLayouts;
    bindingLayouts = plan.nextBindingLayouts;
    const nextBufferLayouts = spareBufferLayouts;
    nextBufferLayouts.clear();
    const work: import('@forgeax/engine-render').RenderFeatureWork[] = [
      {
        scope: 'frame',
        resources: frameResources,
        passes: plan.passes,
      },
      ...plan.viewWork.map(({ view, resources, passes }) => ({
        scope: { view: view.identity },
        resources,
        passes,
      })),
    ];
    const packed =
      packArenas?.({
        work:
          nativePlan === undefined ? work : work.map((row) => shareVfxGraphicsPrograms(row, true)),
        transferPasses: nativePlan !== undefined,
        instances: plan.arenaInstances,
        liveOwners: plan.liveArenaOwners,
        generation: context.generation,
        ...(context.limits === undefined ? {} : { limits: context.limits }),
      }) ?? work;
    for (const row of packed)
      retainBufferLayouts(nextBufferLayouts, row.resources as PlanResource[]);
    spareBufferLayouts = bufferLayouts;
    bufferLayouts = nextBufferLayouts;
    if (nativePlan === undefined) return { work: packed, sourceFeedback: sourceRows, readbacks };
    return nativePlan.finish(packed, sourceRows, { batchReadOnlyDepthRaster: true, readbacks });
  };
  const feature: VfxParticleRenderFeature = {
    identity: IDENTITY,
    ...(options.dependencies === undefined ? {} : { dependencies: options.dependencies }),
    capture: options.capture ?? 'all',
    placement: 'scene',
    ...(options.isolateViewGraph === true ? { viewGraph: 'transient' as const } : {}),
    requiredCapabilities: ['compute', 'indirectDrawing'],
    shaderModuleMode: 'immediate',
    requiredMaterialShaders: Object.freeze([
      ...Object.values(PARTICLE_SHADER_IDENTIFIERS),
      ...Object.values(PARTICLE_UNLIT_MESH_SHADER_IDENTIFIERS),
      ...Object.values(PARTICLE_INPUT_SHADER_IDENTIFIERS),
      PARTICLE_WATER_SPHERE_SHADER_IDENTIFIER,
    ]),
    extract: (context) => {
      let visibility: ReturnType<typeof createEmitterVisibility> | undefined;
      const resetExtractionSession = () => {
        for (const frameNumber of pendingFrames.keys()) {
          if (frameNumber + 4 < context.frameNumber) pendingFrames.delete(frameNumber);
        }
        sourceRuntimes.clear();
        if (context.receiverSession !== receiverSession) {
          receiverSession = context.receiverSession;
          adoptedRetained.clear();
          intentPublication.reset();
        }
      };
      resetExtractionSession();
      let extracted: PublishedWorld | undefined;
      let queuedSessions: Map<string, Set<string>> | undefined;
      const world = context.world;
      const scopedInterfaces = options.dataInterfacesForWorld?.(world);
      if (scopedInterfaces) worldInterfaces.set(worldId(world), new WeakRef(scopedInterfaces));
      pruneWeakRefs(worldInterfaces);
      const camera = world.hasResource(VFX_GPU_RUNTIME_RESOURCE_KEY)
        ? options.camera.read(world, context.views)
        : undefined;
      if (camera !== undefined) {
        visibility ??= createEmitterVisibility();
        const emitterVisible = visibility;
        const views = context.views.map((view) => ({
          identity: view.identity,
          camera: view.selectedView ?? camera,
        }));
        const capturedBounds = new Map<
          EntityHandle,
          { min: Float32Array; max: Float32Array } | undefined
        >();
        const playerBounds = (player: EntityHandle) => {
          if (!capturedBounds.has(player)) {
            const bounds = world.get(player, ParticleEffectWorldBounds);
            capturedBounds.set(
              player,
              bounds.ok
                ? {
                    min: new Float32Array(bounds.value.min),
                    max: new Float32Array(bounds.value.max),
                  }
                : undefined,
            );
          }
          return capturedBounds.get(player);
        };
        const visibleInAnyView = (
          emitter: VfxGpuTickIntent['emitter'],
          transform: Float32Array,
          player: EntityHandle,
        ) =>
          views.some((view) =>
            emitterVisible(emitter, view.camera, transform, playerBounds(player)),
          );
        const runtime = world.getResource(VFX_GPU_RUNTIME_RESOURCE_KEY);
        sourceRuntimes.set(runtimeId(runtime), runtime);
        const eventOutput = world.hasResource(VFX_GPU_EVENT_OUTPUT)
          ? world.getResource(VFX_GPU_EVENT_OUTPUT)
          : undefined;
        if (eventOutput) sourceEventStreams.set(runtimeId(runtime), new WeakRef(eventOutput));
        pruneWeakRefs(sourceEventStreams);
        const retained: PublishedWorld['retained'][number][] = [];
        const preparationPlayers = new Set<EntityHandle>();
        const emitterState = new Map<string, PublishedEmitterState>();
        // Every emitter of one effect references the same asset version; the
        // publisher's version ledger needs it once per extracted frame.
        const effectVersions = new Map<VfxGpuEffectAsset, { handle: number; revision: number }>();
        const emitterReference = (
          effect: VfxGpuEffectAsset,
          emitter: VfxGpuTickIntent['emitter'],
        ): Pick<PublishedIntent, 'emitter'> => {
          let version = effectVersions.get(effect);
          if (version === undefined) {
            version = runtime.effectVersion(effect);
            context.referenceAssetVersion?.({ ...version, value: effect });
            effectVersions.set(effect, version);
          }
          return {
            emitter: { effect: version.handle, revision: version.revision, id: emitter.id },
          };
        };
        // Player rows are read once per extracted frame and shared by every
        // emitter of the player: the ECS state cannot change during extract.
        interface PlayerFacts {
          readonly renderLayers: number;
          readonly preparePipelines: boolean;
          readonly prepareOnly: boolean;
          readonly consumed: boolean;
          /** Published copy of the Scene world transform, shared read-only by the player's rows. */
          world: Float32Array | undefined;
          worldSource: Float32Array | undefined;
        }
        const playerFacts = new Map<EntityHandle, PlayerFacts>();
        const factsOf = (player: EntityHandle): PlayerFacts =>
          getOrCreate(playerFacts, player, () => {
            const intent = world.get(player, ParticleEffectPlayer);
            return {
              renderLayers: intent.ok ? intent.value.renderLayers : 1,
              preparePipelines: intent.ok && intent.value.preparePipelines,
              prepareOnly: intent.ok && intent.value.preparePipelines && !intent.value.playing,
              consumed: options.playerConsumption?.isEnabled(world, player) ?? true,
              world: undefined,
              worldSource: undefined,
            };
          });
        const playerTransforms = new Map<EntityHandle, Float32Array>();
        const playerWorld = (player: EntityHandle): Float32Array =>
          getOrCreate(playerTransforms, player, () => {
            const read = world.get(player, GlobalTransform);
            return read.ok ? read.value.world : IDENTITY_MATRIX;
          });
        let identityCopy: Float32Array | undefined;
        /** Snapshot of one emitter transform; identical sources share one published copy. */
        const publishedTransform = (player: EntityHandle, localToWorld: Float32Array) => {
          if (localToWorld === IDENTITY_MATRIX) {
            identityCopy ??= new Float32Array(IDENTITY_MATRIX);
            return identityCopy;
          }
          const facts = factsOf(player);
          if (facts.world === undefined || facts.worldSource !== localToWorld) {
            facts.world = new Float32Array(localToWorld);
            facts.worldSource = localToWorld;
          }
          return facts.world;
        };
        const publishFields = (input: SourceVfxGpuTickIntent['forceFields']) => {
          if (input?.ok)
            for (const texture of runtime.fieldTextureVersions(input.value))
              context.referenceAssetVersion?.({
                handle: texture.handle,
                revision: texture.revision,
                value: texture.value,
              });
        };
        const portableDataInterfaces = new Map<string, VfxDataInterfaceResource>();
        const capturePortableInterfaces = (
          emitter: VfxGpuTickIntent['emitter'],
          generation: number,
        ) => {
          for (const requirement of emitter.reflection.dataInterfaces ?? []) {
            const key = `${requirement.token}:${generation}`;
            if (portableDataInterfaces.has(key)) continue;
            const provided = (scopedInterfaces ?? options.dataInterfaces)?.resolve(
              [requirement],
              generation,
              { frameNumber: context.frameNumber },
            );
            if (!provided?.ok) continue;
            const resource = provided.value.resources.find(
              (row) => row.token === requirement.token,
            );
            if (
              resource?.resource?.kind === 'feature-texture-reference' ||
              resource?.resource?.kind === 'uniform-data' ||
              resource?.resource?.kind === 'storage-data'
            )
              portableDataInterfaces.set(key, resource);
          }
        };
        const publishIntent = ({
          effect,
          emitter,
          ...intent
        }: SourceVfxGpuTickIntent): PublishedIntent => {
          publishFields(intent.forceFields);
          capturePortableInterfaces(emitter, intent.instanceGeneration);
          return { ...intent, ...emitterReference(effect, emitter) };
        };
        const materials = new Map<ParticleRenderer['material'], ExtractedMaterial>();
        const captureMaterials = options.material?.captureFrame?.(world) === true;
        const stockMaterials = captureMaterials && isHostParticleMaterialSource(options.material);
        const meshes = new Map<string | number, MeshAsset | number>();
        let meshFailure: RenderFeatureStageFailedError | undefined;
        const captureEmitter = (
          player: EntityHandle,
          emitter: VfxGpuTickIntent['emitter'],
          effect: VfxGpuEffectAsset,
          localToWorld: Float32Array,
          instanceGeneration = 0,
          forceFields?: SourceVfxGpuTickIntent['forceFields'],
        ) => {
          publishFields(forceFields);
          capturePortableInterfaces(emitter, instanceGeneration);
          const facts = factsOf(player);
          const prepareOnly = facts.prepareOnly;
          if (prepareOnly) preparationPlayers.add(player);
          const worldBounds = playerBounds(player);
          emitterState.set(`${Number(player)}:${emitter.id}`, {
            player,
            renderLayers: facts.renderLayers,
            ...(worldBounds === undefined ? {} : { worldBounds }),
            ...emitterReference(effect, emitter),
            ...(forceFields === undefined ? {} : { forceFields }),
            ...(facts.preparePipelines ? { preparePipelines: true } : {}),
            ...(prepareOnly
              ? {
                  prepareOnly: true,
                  programFingerprint: effect.program.fingerprint,
                  instanceGeneration,
                }
              : {}),
            enabled: facts.consumed && runtime.isEmitterSessionEnabled(player, emitter.id),
            localToWorld: publishedTransform(player, localToWorld),
          });
          captureResources(player, emitter);
        };
        const captureResources = (player: EntityHandle, emitter: VfxGpuTickIntent['emitter']) => {
          for (const renderer of emitter.renderers) {
            const material =
              captureMaterials && materials.has(renderer.material)
                ? undefined
                : options.material?.read(world, renderer.material);
            if (material !== undefined) {
              const projection = projectParticleMaterial(
                options.material,
                world,
                material,
                context.materialContext,
              );
              let asset = material;
              const cooked =
                context.referenceAsset === undefined
                  ? undefined
                  : Object.getOwnPropertyDescriptor(material, 'cooked');
              const reference =
                captureMaterials || (cooked?.enumerable === true && 'value' in cooked)
                  ? context.referenceAsset?.(renderer.material, material)
                  : undefined;
              if (
                stockMaterials &&
                reference !== undefined &&
                projection?.sourceTemplate !== undefined
              ) {
                const revision = runtimeAssets(world.assets).version(reference).unwrap();
                materials.set(renderer.material, { reference: { handle: reference, revision } });
              } else {
                // Cooked programs already cross through the exact asset/program closure.
                // Keep every authored field fresh; custom providers retain their full payload.
                if (cooked?.enumerable === true && 'value' in cooked && reference !== undefined) {
                  asset = { ...material };
                  delete (asset as MaterialAsset & { cooked?: unknown }).cooked;
                }
                materials.set(renderer.material, {
                  asset,
                  ...(projection === undefined ? {} : { projection }),
                });
              }
            }
            if (renderer.kind === 'mesh') {
              if (typeof renderer.mesh !== 'object') {
                const mesh = options.mesh?.read(world, renderer.mesh);
                if (mesh !== undefined)
                  meshes.set(renderer.mesh, context.referenceAsset?.(renderer.mesh, mesh) ?? mesh);
              } else {
                const filter = world.get(player, MeshFilter);
                const mesh = filter.ok
                  ? runtimeAssets(world.assets).resolveAsset<MeshAsset>(filter.value.assetHandle)
                  : filter;
                if (!mesh.ok) {
                  meshFailure ??= new RenderFeatureStageFailedError(
                    IDENTITY,
                    -1,
                    'extract',
                    'next-frame',
                    mesh.error,
                  );
                } else {
                  meshes.set(
                    `player:${player}`,
                    context.referenceAsset?.(filter.unwrap().assetHandle, mesh.value) ?? mesh.value,
                  );
                }
              }
            }
          }
        };
        runtime.forEachEmitterSource(
          world,
          ({ player, emitter, effect, instanceGeneration, forceFields }) => {
            const intent = runtime.lastCommittedEmitter(player, emitter.id);
            const localToWorld =
              (intent?.emitter ?? emitter).space === 'world'
                ? IDENTITY_MATRIX
                : playerWorld(player);
            const visible = visibleInAnyView(emitter, localToWorld, player);
            captureEmitter(player, emitter, effect, localToWorld, instanceGeneration, forceFields);
            if (intent !== undefined && !preparationPlayers.has(player)) {
              if (intent.emitter !== emitter) captureResources(player, intent.emitter);
              const published = publishIntent(intent);
              const adopted =
                adoptedRetained.get(
                  retainedStreamKey(
                    runtimeId(runtime),
                    runtime.renderGeneration ?? 0,
                    player,
                    intent.emitter.id,
                  ),
                ) === intent.sequence;
              retained.push({
                player,
                ...emitterReference(intent.effect, intent.emitter),
                intentSequence: intent.sequence,
                ...(adopted ? {} : { intent: published }),
                localToWorld: publishedTransform(player, localToWorld),
                visible,
              });
            }
          },
        );
        const intents = runtime.snapshot();
        for (const intent of intents) {
          if (preparationPlayers.has(intent.player)) continue;
          const localToWorld =
            intent.emitter.space === 'world' ? IDENTITY_MATRIX : playerWorld(intent.player);
          captureEmitter(
            intent.player,
            intent.emitter,
            intent.effect,
            localToWorld,
            intent.instanceGeneration,
            intent.forceFields,
          );
        }
        if (meshFailure !== undefined) return err(meshFailure);
        const sceneSdf = options.sceneSdf?.read(world);
        queuedSessions ??= new Map();
        const sessionKey = `${runtimeId(runtime)}:${runtime.renderGeneration ?? 0}`;
        const recovery: NonNullable<PublishedWorld['recovery']>[number][] = [];
        const recoveryErrors: VfxGpuRecoveryError[] = [];
        const recoverySessions = queuedSessions;
        const publishRecoveryHistories = () => {
          for (const row of retained) {
            const last = runtime.lastCommittedEmitter(row.player, row.emitter.id);
            if (!last || !requiresExactVfxRecovery(last)) continue;
            const captured = runtime.recoveryInputs(row.player, row.emitter.id);
            if (!captured.ok) {
              recoveryErrors.push(captured.error);
              continue;
            }
            recovery.push({
              player: row.player,
              emitterId: row.emitter.id,
              inputs: publishQueuedIntents(
                intentPublication,
                recoverySessions,
                sessionKey,
                captured.value,
                publishIntent,
                (input) => !input.forceFields,
                context.frameNumber,
              ),
            });
          }
        };
        publishRecoveryHistories();
        extracted = {
          ...(sceneSdf === undefined ? {} : { sceneSdf }),
          recovery,
          recoveryErrors,
          portableDataInterfaces: [...portableDataInterfaces.values()],
          worldId: worldId(world),
          ...(eventOutput === undefined
            ? {}
            : {
                eventOutput: {
                  epoch: eventOutput.epoch,
                  capacity: eventOutput.capacity,
                  channels: eventOutput.channels,
                },
              }),
          runtimeId: runtimeId(runtime),
          renderGeneration: runtime.renderGeneration ?? 0,
          camera,
          views,
          intents: publishQueuedIntents(
            intentPublication,
            queuedSessions,
            sessionKey,
            intents,
            publishIntent,
            (intent) => !intent.forceFields,
            context.frameNumber,
          ),
          preparationPlayers: [...preparationPlayers],
          retained,
          emitterState,
          materials,
          meshes,
        };
      }
      if (queuedSessions === undefined) intentPublication.reset();
      else intentPublication.retain(queuedSessions);
      return ok({ source: extracted, frameNumber: context.frameNumber });
    },
    assetDependencies: (frame) => vfxFrameAssetDependencies(frame.source),
    requiresPreparation: (frame) => vfxFrameRequiresPreparation(frame.source),
    plan: (sourceFrame, context) => {
      if (!planningStarted && isEmptyVfxSource(sourceFrame.source)) {
        pendingFrames.set(sourceFrame.frameNumber, {
          fields: EMPTY_FIELDS,
          generation: context.generation,
        });
        return emptyVfxFramePlan(sourceFrame.source, context);
      }
      planningStarted = true;
      const runtimeScratch = createRuntimeStorage();
      const emitterVisible = createEmitterVisibility();
      packArenas?.discardRetainedFrame();
      planSerial += 1;
      const resolution: FrameResolution = {
        context,
        emitterVisible,
        liveRetained: new Set(),
        missingRetained: new Map(),
        missingIntents: new Map(),
        keys: new Map(),
      };
      let frame: ExtractedFrame;
      try {
        frame = {
          ...sourceFrame,
          source:
            sourceFrame.source === undefined
              ? undefined
              : resolveWorld(resolution, sourceFrame.source),
        };
      } catch (cause) {
        return err(planFailure(cause));
      }
      retireAbsentState(frame);
      const plan = createFramePlan(resolution, frame, runtimeScratch);
      if (frame.source !== undefined) {
        const entry = frame.source;
        const failure = classifyQueuedIntents(plan, entry) ?? keepRetainedGroups(plan, entry);
        if (failure !== undefined) return err(failure);
        addPreparationGroups(plan, entry);
      }
      collectArenaOwners(plan);
      pruneStreamOwners(plan.liveArenaOwners);
      plan.retainedArena =
        plan.resourceAdmission === undefined
          ? undefined
          : packArenas?.beginRetainedFrame({
              liveOwners: plan.liveArenaOwners,
              generation: context.generation,
              ...(context.limits === undefined ? {} : { limits: context.limits }),
            });
      const failure = declareGroups(plan);
      if (failure) return err(failure);
      finishPlanOrder(plan);
      return ok<RenderFeaturePlan>(publishPlan(plan));
    },
    onFrameSubmitted: (frame, submission?: RenderFeatureSubmission) => {
      const pending = pendingFrames.get(frame.frameNumber);
      if (pending === undefined) return;
      pendingFrames.delete(frame.frameNumber);
      const { receipt } = pending;
      if (submission !== undefined) {
        const executed = submission.works.find((work) => work.scope === 'frame');
        if (executed === undefined) return;
        if (receipt && receipt.requiredPasses.length > 0) {
          const names = new Set(executed.passes.map((pass) => pass.name));
          if (receipt.requiredPasses.some((name) => !names.has(name))) return;
        }
      }
      if (receipt) {
        const state = runtimeStates.get(receipt.runtimeId);
        // A late submission only commits ticks to the runtime and device that planned them.
        if (!state || !receipt.ledger || state.submitted !== receipt.ledger) return;
        gpuEventReadbacks.submitted(receipt.runtimeId, receipt.gpuEvents);
        if (receipt.rebuilt) state.submittedDeviceGeneration = pending.generation;
        for (const { sequence, state: outcome } of receipt.outcomes)
          receipt.ledger.terminal.set(sequence, outcome);
      }
      for (const name of uploadedFields.keys())
        if (!pending.fields.has(name)) uploadedFields.delete(name);
      for (const name of pending.fields) uploadedFields.set(name, pending.generation);
      const planned = receipt?.observation;
      if (planned === undefined) {
        lastObservation = emptyObservation(frame.frameNumber);
      } else {
        lastObservation =
          submission === undefined ? planned : submittedObservation(frame.frameNumber, submission);
      }
    },
    onBufferReadback: (_frame, result) => gpuEventReadbacks.receive(result),
    onSourceFrameSubmitted: (frame, feedback) => {
      if (!Array.isArray(feedback)) return;
      for (const row of feedback as {
        runtimeId: number;
        gpuEvents?: readonly VfxGpuOutputBatch[];
        renderGeneration: number;
        acknowledged: number[];
        published: number[];
        visibility: { player: EntityHandle; emitter: string; visible: boolean }[];
        missingRetained?: string[];
        missingIntents?: number[];
      }[]) {
        const source =
          frame.source !== undefined && frame.source.runtimeId === row.runtimeId
            ? frame.source
            : undefined;
        intentPublication.forget(
          `${row.runtimeId}:${row.renderGeneration}`,
          row.missingIntents ?? [],
        );
        if (source !== undefined) {
          adoptSubmittedRetained(adoptedRetained, source, row.published, row.missingRetained ?? []);
        }
        const runtime = sourceRuntimes.get(row.runtimeId);
        if (
          source === undefined ||
          runtime === undefined ||
          runtime.renderGeneration !== row.renderGeneration
        )
          continue;
        for (const visibility of row.visibility)
          runtime.setEmitterCameraVisibility(
            visibility.player,
            visibility.emitter,
            visibility.visible,
          );
        const eventStream = sourceEventStreams.get(row.runtimeId)?.deref();
        if (eventStream)
          for (const batch of row.gpuEvents ?? [])
            if (batch.epoch === eventStream.epoch)
              eventStream.receive(batch.generation, batch.sequence, batch.events);
        const published = new Set(row.published);
        for (const intent of source.intents)
          if (published.has(intent.sequence))
            runtime.markEventDispatched(intent.player, intent.eventCounters);
        const commitRecoveryFeedback = () => {
          if (row.acknowledged.length > 0) {
            const contexts = new Map<number, VfxGpuRecoveryContext>();
            const recoveryOwners = new Map<number, readonly VfxDataInterfaceRecoveryLease[]>();
            const registry = interfacesFor(source);
            for (const intent of source.intents) {
              if (!published.has(intent.sequence)) continue;
              const requirements = runtime.recoveryCaptureRequirements(intent.sequence);
              if (requirements === undefined) continue;
              const state = source.emitterState.get(
                `${String(Number(intent.player))}:${intent.emitter.id}`,
              );
              const resources = (source.portableDataInterfaces ?? []).filter(
                (resource) =>
                  resource.generation === intent.instanceGeneration &&
                  requirements.some((requirement) => requirement.token === resource.token),
              );
              const owners: VfxDataInterfaceRecoveryLease[] = [];
              let error: VfxDataInterfaceError | undefined;
              for (const resource of resources) {
                if (!resource.recovery) continue;
                const retained = registry?.retainRecovery?.(resource);
                if (retained?.ok) {
                  if (retained.value) owners.push(retained.value);
                } else
                  error ??= retained?.error ?? {
                    code: 'vfx-data-interface-missing',
                    expected: 'a source owner retaining each exact recovery producer version',
                    hint: 'keep the producer checkpoint/tape alive for this VFX input cycle',
                    detail: { token: resource.token },
                  };
              }
              recoveryOwners.set(intent.sequence, owners);
              contexts.set(intent.sequence, {
                frameNumber: frame.frameNumber,
                localToWorld: state?.localToWorld ?? IDENTITY_MATRIX,
                dataInterfaces: resources,
                ...(error === undefined ? {} : { error }),
              });
            }
            runtime.commit(row.acknowledged, row.published, contexts, recoveryOwners);
          }
        };
        commitRecoveryFeedback();
      }
    },
    onSourceFrameDiscarded: (frame) => intentPublication.discard(frame.frameNumber),
    onFrameAborted: (frame) => {
      gpuEventReadbacks.abort(frame.frameNumber);
      pendingFrames.delete(frame.frameNumber);
    },
    inspect: () => lastObservation,
  };
  return feature;
}

import {
  type ExtractedEmitterState,
  type ExtractedFrame,
  type ExtractedMaterial,
  type ExtractedWorld,
  emitterHasEvents,
  type GpuParticleFeatureOptions,
  holdIntent,
  IDENTITY,
  immutableEmitters,
  isRetainableEmitter,
  type ParticleRenderer,
  type PublishedEmitterState,
  type PublishedIntent,
  type PublishedWorld,
  planFailure,
  RESET_ZERO,
  type RetainedEmitter,
  type VfxDataInterfaceOwner,
  type VfxGpuTickIntent,
  type VfxParticleRenderFeature,
} from './gpu-particle-publication';

export type { ExtractedWorld, PublishedWorld, VfxGpuTickIntent } from './gpu-particle-publication';
