import { type AssetVersion, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import {
  Disabled,
  defineResource,
  defineSystem,
  defineSystemSet,
  type EntityHandle,
  FixedUpdate,
  Time,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import type {
  VfxDataInterfaceError,
  VfxDataInterfaceRecoveryLease,
  VfxDataInterfaceRequirement,
  VfxDataInterfaceResource,
} from './data-interface.js';
import {
  exactVfxRecoveryInputs,
  requiresExactVfxRecovery,
  type VfxGpuRecoveryError,
  VfxRecoveryInputHistory,
} from './recovery-input-history.js';
import { countParticleSchedule, particleWarmupSteps } from './spawn-schedule.js';
export const VfxGpuUpdate = defineSystemSet({ name: 'vfx-gpu-update' });

import { createStateProjection } from '@forgeax/engine-ecs/projection';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import {
  type AssetHandle,
  err,
  type Result,
  type TextureAsset,
  unpackSlot,
} from '@forgeax/engine-types';
import type { ParticleEventSource } from './code-source.js';
import type { VfxEffectContractError, VfxValue, VfxValueMap } from './effect-contract.js';
import { createVfxEffectContract } from './effect-contract.js';
import {
  captureVfxFieldInputs,
  releaseVfxFieldInputs,
  type VfxFieldInputs,
  type VfxFieldTexture,
} from './force-field-inputs.js';
import type { VfxForceFieldError } from './force-fields.js';
import type { VfxGpuEffectAsset, VfxGpuEmitterProgram } from './gpu-program.js';
import {
  ParticleEffectInstance,
  type VfxChannelCounters,
  type VfxChannelInput,
  type VfxInstanceCommit,
  type VfxInstanceError,
  type VfxReplayInput,
} from './instance.js';
import { ParticleEffectPlayer } from './player.js';
import { validateVfxPlayerParameters } from './player-parameters.js';

export const VFX_GPU_RUNTIME_RESOURCE_KEY = defineResource<VfxGpuRuntime>('VfxGpuRuntime');

interface VfxInspectSnapshotInput {
  readonly layoutFingerprint: string;
  readonly parameterGeneration: number;
  readonly patchCount: number;
  readonly dataInterfaces?: unknown;
  readonly channels?: unknown;
  readonly stages?: unknown;
  readonly renderers?: unknown;
  readonly hmr?: unknown;
  readonly gpuTiming?: unknown;
  readonly error?: {
    readonly code: string;
    readonly expected: string;
    readonly hint: string;
    readonly detail: unknown;
  };
}

export function createVfxInspectSnapshot(input: VfxInspectSnapshotInput) {
  return {
    layout: { fingerprint: input.layoutFingerprint },
    values: { generation: input.parameterGeneration, patchCount: input.patchCount },
    ...(input.dataInterfaces === undefined ? {} : { dataInterfaces: input.dataInterfaces }),
    ...(input.channels === undefined ? {} : { channels: input.channels }),
    ...(input.stages === undefined ? {} : { stages: input.stages }),
    ...(input.renderers === undefined ? {} : { renderers: input.renderers }),
    ...(input.hmr === undefined ? {} : { hmr: input.hmr }),
    ...(input.gpuTiming === undefined ? {} : { gpuTiming: input.gpuTiming }),
    ...(input.error === undefined ? {} : { error: input.error }),
  } as const;
}

export interface VfxGpuRecoveryContext {
  readonly frameNumber: number;
  readonly localToWorld: Float32Array;
  /** Portable exact producer identities/uniforms captured in the submitted source frame. */
  readonly dataInterfaces: readonly VfxDataInterfaceResource[];
  readonly error?: VfxDataInterfaceError;
}

export interface VfxGpuTickIntent {
  readonly forceFields?: Result<readonly VfxFieldTexture[], VfxForceFieldError>;
  readonly sequence: number;
  readonly player: EntityHandle;
  readonly emitter: VfxGpuEmitterProgram;
  readonly effect: VfxGpuEffectAsset;
  readonly programFingerprint: string;
  readonly reset: boolean;
  readonly recovering?: true;
  readonly recoveryContext?: VfxGpuRecoveryContext;
  readonly delta: number;
  readonly initialDelta: number;
  readonly warmup?: boolean;
  readonly warmupSteps?: number;
  readonly elapsed: number;
  readonly worldElapsed: number;
  readonly phaseTick: number;
  readonly tick: number;
  readonly seed: number;
  readonly playCycle: number;
  readonly spawnCount: number;
  readonly waterGridEmission?: VfxGpuEmitterProgram['waterGridEmission'];
  readonly firstParticleId: number;
  readonly instanceGeneration: number;
  readonly instancePatchCount: number;
  readonly parameterBlock: Uint8Array;
  readonly canonicalPayload: Uint8Array;
  readonly replayInput: VfxReplayInput<VfxValueMap>;
  readonly channelInputs: VfxReplayInput<VfxValueMap>['channelInputs'];
  readonly eventCounters: VfxChannelCounters;
}

export interface VfxGpuEmitterInspectSnapshot {
  readonly id: string;
  readonly module: string;
  readonly capacity: number;
  readonly cameraVisible: boolean;
  readonly sessionEnabled: boolean;
  readonly phaseTick: number | null;
  readonly tick: number | null;
  readonly playCycle: number | null;
  readonly spawnCount: number;
  readonly firstParticleId: number;
  readonly reset: boolean;
  readonly schedule: VfxGpuEmitterProgram['schedule'];
  readonly bounds: VfxGpuEmitterProgram['bounds'];
  readonly simulationWhenCulled: VfxGpuEmitterProgram['simulationWhenCulled'];
  readonly renderers: readonly {
    readonly index: number;
    readonly kind: VfxGpuEmitterProgram['renderers'][number]['kind'];
    readonly enabled: boolean;
  }[];
  readonly stages: readonly string[];
  readonly dataInterfaces: readonly string[];
}

export interface VfxGpuEmitterSource {
  readonly forceFields?: Result<readonly VfxFieldTexture[], VfxForceFieldError>;
  readonly instanceGeneration: number;
  readonly player: EntityHandle;
  readonly emitter: VfxGpuEmitterProgram;
  readonly effect: VfxGpuEffectAsset;
}

export interface VfxGpuCommittedInspectSnapshot {
  readonly sequence: number;
  readonly tick: number;
  readonly phaseTick: number;
  readonly playCycle: number;
  readonly spawnCount: number;
  readonly firstParticleId: number;
  readonly reset: boolean;
  readonly instanceGeneration: number;
  readonly instancePatchCount: number;
}

export interface VfxGpuPlayerInspectSnapshot {
  readonly player: EntityHandle;
  readonly assetGuid: string;
  readonly programFingerprint: string;
  readonly seed: number;
  readonly delta: number;
  readonly playing: boolean;
  readonly values: {
    readonly layoutFingerprint: string;
    readonly generation: number;
    readonly pendingPatchCount: number;
  };
  readonly queuedIntents: number;
  readonly queuedTicks: number;
  readonly lastCommitted: VfxGpuCommittedInspectSnapshot | null;
  readonly channels: VfxChannelCounters;
  readonly emitters: readonly VfxGpuEmitterInspectSnapshot[];
  readonly diagnostics: readonly VfxGpuRuntimeDiagnostic[];
}

export interface VfxGpuRuntimeDiagnostic {
  readonly code:
    | 'vfx-intent-queue-overflow'
    | 'vfx-effect-unavailable'
    | 'vfx-player-invalid'
    | 'vfx-instance-commit-failed'
    | 'vfx-parameters-invalid'
    | VfxGpuRecoveryError['code'];
  readonly expected: string;
  readonly hint: string;
  readonly detail: {
    readonly player: EntityHandle;
    readonly emitterId?: string;
    readonly maxRecords?: number;
    readonly maxPayloadBytes?: number;
    readonly maxQueuedTicks?: number;
    /** `vfx-parameters-invalid`: the offending parameter name and the names the effect declares. */
    readonly parameter?: string;
    readonly actual?: unknown;
    readonly validNames?: readonly string[];
  };
}

interface VfxGpuPlayerInput {
  readonly player: EntityHandle;
  readonly effect: AssetHandle<'particle-effect'>;
  readonly playing: boolean;
  readonly seed: number;
  readonly timeScale: number;
  readonly preparePipelines: boolean;
  /** JSON object of per-Player parameter overrides; empty string means none. */
  readonly parameters: string;
}

function playerSource(world: World) {
  return {
    world,
    query: world.query({ read: [ParticleEffectPlayer] }).unwrap(),
    projection: createStateProjection(
      world,
      [ParticleEffectPlayer, Disabled],
      [ParticleEffectPlayer],
    ),
  };
}

interface PlayerState {
  readonly fields: Map<VfxGpuEmitterProgram, VfxFieldInputs>;
  effect: AssetHandle<'particle-effect'>;
  asset: VfxGpuEffectAsset;
  version: AssetVersion<VfxGpuEffectAsset>;
  contentRevision: number;
  emitterIds: ReadonlySet<string>;
  seed: number;
  playing: boolean;
  playCycle: number;
  elapsed: number[];
  rateRemainders: number[];
  nextParticleIds: number[];
  playCycles: number[];
  cameraVisible: boolean[];
  phaseTicks: number[];
  initialDeltas: number[];
  hasCommitted: boolean;
  pendingResets: boolean[];
}

/** A new play cycle starts on first play, definition or seed change, replay, or resume. */
function playerRestartRequested(
  previous: PlayerState | undefined,
  input: VfxGpuPlayerInput,
  contentRevision: number,
  replayRequested: boolean,
): boolean {
  return (
    previous === undefined ||
    previous.effect !== input.effect ||
    previous.contentRevision !== contentRevision ||
    previous.seed !== input.seed ||
    replayRequested ||
    (!previous.playing && input.playing)
  );
}

const EMPTY_CHANNEL_COUNTERS: VfxChannelCounters = Object.freeze({
  queued: 0,
  produced: 0,
  consumed: 0,
  dropped: 0,
  overflow: 0,
  fanOut: 0,
  recursionDepth: 0,
  lastSequence: -1,
});

function setEmitterFlag(
  table: Map<EntityHandle, Map<string, boolean>>,
  player: EntityHandle,
  emitterId: string,
  value: boolean,
): void {
  let values = table.get(player);
  if (values === undefined) {
    values = new Map();
    table.set(player, values);
  }
  values.set(emitterId, value);
}

function createPlayerState(
  input: VfxGpuPlayerInput,
  version: AssetVersion<VfxGpuEffectAsset>,
  contentRevision: number,
  playCycle: number,
  delta: number,
): PlayerState {
  const asset = version.value;
  const count = asset.program.emitters.length;
  return {
    fields: new Map(),
    effect: input.effect,
    asset,
    version,
    contentRevision,
    emitterIds: new Set(asset.program.emitters.map((emitter) => emitter.id)),
    seed: input.seed,
    playing: input.playing,
    playCycle,
    elapsed: new Array<number>(count).fill(0),
    rateRemainders: new Array<number>(count).fill(0),
    nextParticleIds: new Array<number>(count).fill(0),
    playCycles: new Array<number>(count).fill(playCycle),
    cameraVisible: new Array<boolean>(count).fill(true),
    phaseTicks: new Array<number>(count).fill(0),
    initialDeltas: new Array<number>(count).fill(delta * input.timeScale),
    hasCommitted: false,
    pendingResets: new Array<boolean>(count).fill(false),
  };
}

/** Event channels reach an emitter that produces events or consumes another emitter's events. */
function emitterChannelInputs(
  emitter: VfxGpuEmitterProgram,
  eventSources: readonly ParticleEventSource[],
  committedChannels: readonly VfxChannelInput[],
): readonly VfxChannelInput[] {
  return (emitter.events?.length ?? 0) > 0 || eventSources.length > 0 ? committedChannels : [];
}

function eventCounters(
  intent: Pick<VfxGpuTickIntent, 'channelInputs' | 'emitter'>,
  dropped: number,
  eventSources: readonly ParticleEventSource[],
): VfxChannelCounters {
  const inputs = intent.channelInputs;
  const events = [...(intent.emitter.events ?? []), ...eventSources];
  return Object.freeze({
    queued: inputs.length,
    produced: (intent.emitter.events?.length ?? 0) > 0 ? inputs.length : 0,
    consumed:
      eventSources.length > 0
        ? inputs.length * eventSources.reduce((total, event) => total + event.fanOut, 0)
        : 0,
    dropped,
    overflow: dropped > 0 ? 1 : 0,
    fanOut: events.reduce((total, event) => total + event.fanOut, 0),
    recursionDepth: events.reduce((depth, event) => Math.max(depth, event.recursionDepth), 0),
    lastSequence: inputs.at(-1)?.sequence ?? -1,
  });
}

export interface VfxGpuRuntimeOptions {
  readonly maxQueuedTicks?: number;
  readonly maxRecoveryRecords?: number;
  readonly maxRecoveryPayloadBytes?: number;
}

export class VfxGpuRuntime {
  readonly #maxQueuedTicks: number;
  readonly #recoveryRetained = new WeakSet<VfxGpuTickIntent>();
  readonly #recoveryOwners = new WeakMap<
    VfxGpuTickIntent,
    readonly VfxDataInterfaceRecoveryLease[]
  >();
  readonly #recoveryHistory: VfxRecoveryInputHistory;
  readonly #players = new Map<EntityHandle, PlayerState>();
  readonly #intentVersions = new WeakMap<
    VfxGpuTickIntent,
    {
      readonly effect: AssetVersion<VfxGpuEffectAsset>;
      readonly fields: readonly AssetVersion<TextureAsset>[];
    }
  >();
  readonly #fieldVersions = new WeakMap<
    readonly VfxFieldTexture[],
    readonly AssetVersion<TextureAsset>[]
  >();
  readonly #definitionVersions = new WeakMap<
    VfxGpuEffectAsset,
    { readonly handle: number; readonly revision: number }
  >();
  readonly #instances = new Map<EntityHandle, ParticleEffectInstance>();
  #source: ReturnType<typeof playerSource> | undefined;
  readonly #controls = new Map<number, VfxGpuPlayerInput>();
  readonly #playing = new Set<VfxGpuPlayerInput>();
  readonly #changedControls = new Set<number>();
  readonly #intents = new Map<number, VfxGpuTickIntent>();
  readonly #playerIntents = new Map<EntityHandle, Set<number>>();
  #intentSnapshot: readonly VfxGpuTickIntent[] | undefined = [];
  readonly #diagnostics: VfxGpuRuntimeDiagnostic[] = [];
  readonly #lastCommitted = new Map<EntityHandle, VfxGpuTickIntent>();
  readonly #lastCommittedByEmitter = new Map<EntityHandle, Map<string, VfxGpuTickIntent>>();
  readonly #eventCounters = new Map<EntityHandle, VfxChannelCounters>();
  readonly #cameraVisibility = new Map<EntityHandle, Map<string, boolean>>();
  readonly #sessionEnabled = new Map<EntityHandle, Map<string, boolean>>();
  readonly #replayRequests = new Set<EntityHandle>();
  readonly #replayInputs = new Map<EntityHandle, VfxReplayInput<VfxValueMap>>();
  #sequence = 0;
  #updates = 0;
  #renderGeneration = 0;

  constructor(options: VfxGpuRuntimeOptions = {}) {
    this.#maxQueuedTicks = options.maxQueuedTicks ?? 8;
    this.#recoveryHistory = new VfxRecoveryInputHistory(
      options.maxRecoveryRecords ?? 16384,
      options.maxRecoveryPayloadBytes ?? 128 * 1024 * 1024,
      (intent) => this.#recoveryRetained.add(intent),
      (intent) => {
        this.#recoveryRetained.delete(intent);
        this.#releaseIntent(intent);
      },
    );
  }

  /** Resource generation owned by the current VFX render attachment. */
  get renderGeneration(): number {
    return this.#renderGeneration;
  }

  /** Exact owner version used by local and Worker rendering; never a second asset identity. */
  effectVersion(effect: VfxGpuEffectAsset): {
    readonly handle: number;
    readonly revision: number;
  } {
    const version = this.#definitionVersions.get(effect);
    if (version === undefined) throw new TypeError('VFX definition has no retained asset version');
    return version;
  }

  fieldTextureVersions(input: readonly VfxFieldTexture[]): readonly AssetVersion<TextureAsset>[] {
    const textures = this.#fieldVersions.get(input);
    if (textures === undefined) throw new TypeError('VFX field has no retained texture versions');
    return textures;
  }

  #captureFields(
    world: World,
    state: PlayerState,
    emitter: VfxGpuEmitterProgram,
  ): VfxFieldInputs | undefined {
    if (emitter.forceFields === undefined) return undefined;
    const captured = captureVfxFieldInputs(
      world.assets,
      emitter.forceFields,
      state.fields.get(emitter),
    );
    state.fields.set(emitter, captured);
    if (captured.input.ok) this.#fieldVersions.set(captured.input.value, captured.textures);
    return captured;
  }

  #releaseFields(state: PlayerState | undefined): void {
    if (state === undefined) return;
    for (const fields of state.fields.values()) releaseVfxFieldInputs(fields);
    state.fields.clear();
  }

  #releaseIntent(intent: VfxGpuTickIntent): void {
    if (this.#recoveryRetained.has(intent)) return;
    const versions = this.#intentVersions.get(intent);
    versions?.effect.dispose();
    for (const texture of versions?.fields ?? []) texture.dispose();
    this.#intentVersions.delete(intent);
    for (const owner of this.#recoveryOwners.get(intent) ?? []) owner.release();
    this.#recoveryOwners.delete(intent);
  }

  #clearCommitted(player: EntityHandle): void {
    this.#recoveryHistory.clear(player);
    const emitters = this.#lastCommittedByEmitter.get(player);
    if (emitters !== undefined) for (const intent of emitters.values()) this.#releaseIntent(intent);
    this.#lastCommittedByEmitter.delete(player);
    this.#lastCommitted.delete(player);
  }

  snapshot(): readonly VfxGpuTickIntent[] {
    this.#intentSnapshot ??= [...this.#intents.values()];
    return this.#intentSnapshot;
  }

  diagnostics(): readonly VfxGpuRuntimeDiagnostic[] {
    return this.#diagnostics;
  }

  forEachEmitterSource(world: World, visitor: (source: VfxGpuEmitterSource) => void): void {
    this.#refreshPlayers(world, true);
    for (const [player, state] of this.#players) {
      const instanceGeneration = this.#instances.get(player)?.generation ?? 0;
      for (const emitter of state.asset.program.emitters) {
        const fields = this.#captureFields(world, state, emitter);
        visitor({
          player,
          emitter,
          ...(fields === undefined ? {} : { forceFields: fields.input }),
          effect: state.asset,
          instanceGeneration,
        });
      }
    }
  }

  recoveryCaptureRequirements(
    sequence: number,
  ): readonly VfxDataInterfaceRequirement[] | undefined {
    const intent = this.#intents.get(sequence);
    return intent && requiresExactVfxRecovery(intent)
      ? (intent.emitter.reflection.dataInterfaces ?? [])
      : undefined;
  }

  recoveryInputs(
    player: EntityHandle,
    emitterId: string,
  ): Result<readonly VfxGpuTickIntent[], VfxGpuRecoveryError> {
    return this.#recoveryHistory.inputs(player, emitterId);
  }

  lastCommitted(player: EntityHandle): VfxGpuTickIntent | undefined {
    return this.#lastCommitted.get(player);
  }

  lastCommittedEmitter(player: EntityHandle, emitterId: string): VfxGpuTickIntent | undefined {
    return this.#lastCommittedByEmitter.get(player)?.get(emitterId);
  }

  inspectPlayers(): readonly VfxGpuPlayerInspectSnapshot[] {
    return Object.freeze(
      [...this.#players.keys()]
        .sort((left, right) => Number(left) - Number(right))
        .flatMap((player) => {
          const snapshot = this.inspectPlayer(player);
          return snapshot === undefined ? [] : [snapshot];
        }),
    );
  }

  inspectPlayer(player: EntityHandle): VfxGpuPlayerInspectSnapshot | undefined {
    const state = this.#players.get(player);
    if (state === undefined) return undefined;
    const instance = this.#instances.get(player);
    const latest = state.asset.program.emitters.map((emitter) =>
      this.#latestIntent(player, emitter.id),
    );
    const lastIntent = latest.reduce<VfxGpuTickIntent | undefined>(
      (current, intent) =>
        intent !== undefined && (current === undefined || intent.sequence > current.sequence)
          ? intent
          : current,
      undefined,
    );
    const layoutFingerprint =
      state.asset.program.emitters.find((emitter) => emitter.reflection.layout !== undefined)
        ?.reflection.layout?.fingerprint ?? state.asset.program.fingerprint;
    const lastCommitted = this.#lastCommitted.get(player);
    const queuedTicks = new Set<number>();
    let queuedIntents = 0;
    for (const sequence of this.#playerIntents.get(player) ?? []) {
      const intent = this.#intents.get(sequence);
      if (intent === undefined) continue;
      queuedIntents += 1;
      queuedTicks.add(intent.tick);
    }
    return Object.freeze({
      player,
      assetGuid: state.asset.guid,
      programFingerprint: state.asset.program.fingerprint,
      seed: lastIntent?.seed ?? state.seed,
      delta: lastIntent?.delta ?? 0,
      playing: state.playing,
      values: Object.freeze({
        layoutFingerprint,
        generation: instance?.generation ?? lastIntent?.instanceGeneration ?? 0,
        pendingPatchCount: instance?.pendingPatchCount ?? 0,
      }),
      queuedIntents,
      queuedTicks: queuedTicks.size,
      lastCommitted:
        lastCommitted === undefined
          ? null
          : Object.freeze({
              sequence: lastCommitted.sequence,
              tick: lastCommitted.tick,
              phaseTick: lastCommitted.phaseTick,
              playCycle: lastCommitted.playCycle,
              spawnCount: lastCommitted.spawnCount,
              firstParticleId: lastCommitted.firstParticleId,
              reset: lastCommitted.reset,
              instanceGeneration: lastCommitted.instanceGeneration,
              instancePatchCount: lastCommitted.instancePatchCount,
            }),
      channels: this.eventCounters(player),
      emitters: Object.freeze(
        state.asset.program.emitters.map((emitter, index) => {
          const intent = latest[index];
          return Object.freeze({
            id: emitter.id,
            module: emitter.module,
            capacity: emitter.capacity,
            cameraVisible: this.#cameraVisibility.get(player)?.get(emitter.id) ?? true,
            sessionEnabled: this.isEmitterSessionEnabled(player, emitter.id),
            phaseTick: intent?.phaseTick ?? null,
            tick: intent?.tick ?? null,
            playCycle: intent?.playCycle ?? null,
            spawnCount: intent?.spawnCount ?? 0,
            firstParticleId: intent?.firstParticleId ?? 0,
            reset: intent?.reset ?? false,
            schedule: emitter.schedule,
            bounds: emitter.bounds,
            simulationWhenCulled: emitter.simulationWhenCulled,
            renderers: Object.freeze(
              emitter.renderers.map((renderer, rendererIndex) =>
                Object.freeze({
                  index: rendererIndex,
                  kind: renderer.kind,
                  enabled: renderer.enabled ?? true,
                }),
              ),
            ),
            stages: Object.freeze((emitter.reflection.stages ?? []).map((stage) => stage.id)),
            dataInterfaces: Object.freeze(
              (emitter.reflection.dataInterfaces ?? []).map((requirement) => requirement.token),
            ),
          });
        }),
      ),
      diagnostics: Object.freeze(
        this.#diagnostics.filter((diagnostic) => diagnostic.detail.player === player),
      ),
    });
  }

  eventCounters(player: EntityHandle): VfxChannelCounters {
    return (
      this.#eventCounters.get(player) ??
      this.#lastCommitted.get(player)?.eventCounters ??
      EMPTY_CHANNEL_COUNTERS
    );
  }

  markEventDispatched(player: EntityHandle, counters: VfxChannelCounters): void {
    const prior = this.#eventCounters.get(player);
    if (counters.produced === 0 && prior !== undefined) {
      this.#eventCounters.set(
        player,
        Object.freeze({
          ...prior,
          queued: 0,
          consumed: Math.max(prior.consumed, counters.consumed),
        }),
      );
      return;
    }
    this.#eventCounters.set(
      player,
      Object.freeze({ ...counters, queued: 0, consumed: counters.produced }),
    );
  }

  hasPlayer(player: EntityHandle): boolean {
    return this.#players.has(player);
  }

  attachInstance(player: EntityHandle, instance: ParticleEffectInstance): void {
    this.#instances.set(player, instance);
  }

  detachInstance(player: EntityHandle): void {
    this.#instances.delete(player);
  }

  getInstance(player: EntityHandle): ParticleEffectInstance | undefined {
    return this.#instances.get(player);
  }

  getOrCreateAcceptedInstance(player: EntityHandle): ParticleEffectInstance | undefined {
    const state = this.#players.get(player);
    return state === undefined
      ? undefined
      : (this.#instances.get(player) ?? this.#createInstance(player, state.asset));
  }

  setEmitterCameraVisibility(player: EntityHandle, emitterId: string, visible: boolean): void {
    setEmitterFlag(this.#cameraVisibility, player, emitterId, visible);
  }

  setEmitterSessionEnabled(player: EntityHandle, emitterId: string, enabled: boolean): void {
    setEmitterFlag(this.#sessionEnabled, player, emitterId, enabled);
  }

  isEmitterSessionEnabled(player: EntityHandle, emitterId: string): boolean {
    return this.#sessionEnabled.get(player)?.get(emitterId) ?? true;
  }

  replay(player: EntityHandle, input?: VfxReplayInput<VfxValueMap>): void {
    this.#discardQueuedIntents(player);
    this.#clearDiagnostics(player, 'vfx-intent-queue-overflow');
    this.#replayInputs.delete(player);
    if (input === undefined) this.#instances.delete(player);
    else this.#replayInputs.set(player, input);
    this.#replayRequests.add(player);
  }

  commit(
    sequence: number | readonly number[],
    publishedSequences?: readonly number[],
    recoveryContexts?: ReadonlyMap<number, VfxGpuRecoveryContext>,
    recoveryOwners?: ReadonlyMap<number, readonly VfxDataInterfaceRecoveryLease[]>,
  ): void {
    const acknowledged: Iterable<number> =
      typeof sequence === 'number' ? this.#intents.keys() : sequence;
    const published = publishedSequences === undefined ? undefined : new Set(publishedSequences);
    const committedPlayers = new Set<EntityHandle>();
    for (const number of acknowledged) {
      if (typeof sequence === 'number' && !(number <= sequence)) break;
      const intent = this.#takeIntent(number);
      const owners = recoveryOwners?.get(number);
      if (intent === undefined) {
        if (owners !== undefined) for (const owner of owners) owner.release();
        continue;
      }
      const committed = this.#withCommittedRecovery(intent, recoveryContexts?.get(number), owners);
      committedPlayers.add(committed.player);
      this.#publishCommittedEmitter(committed, published);
    }
    for (const player of committedPlayers) {
      this.#clearDiagnostics(player, 'vfx-intent-queue-overflow');
    }
  }

  #withCommittedRecovery(
    intent: VfxGpuTickIntent,
    source: VfxGpuRecoveryContext | undefined,
    owners: readonly VfxDataInterfaceRecoveryLease[] | undefined,
  ): VfxGpuTickIntent {
    if (source === undefined || !requiresExactVfxRecovery(intent)) {
      if (owners !== undefined) for (const owner of owners) owner.release();
      return intent;
    }

    const recoveryContext: VfxGpuRecoveryContext = Object.freeze({
      frameNumber: source.frameNumber,
      localToWorld: new Float32Array(source.localToWorld),
      ...(source.error === undefined ? {} : { error: source.error }),
      dataInterfaces: Object.freeze(
        source.dataInterfaces.map((resource) => Object.freeze(structuredClone(resource))),
      ),
    });
    const committed = Object.freeze({ ...intent, recoveryContext });
    if (owners !== undefined) this.#recoveryOwners.set(committed, owners);
    const versions = this.#intentVersions.get(intent);
    if (versions !== undefined) {
      this.#intentVersions.set(committed, versions);
      this.#intentVersions.delete(intent);
    }
    return committed;
  }

  #publishCommittedEmitter(
    intent: VfxGpuTickIntent,
    published: ReadonlySet<number> | undefined,
  ): void {
    const { player, emitter, sequence } = intent;
    const state = this.#players.get(player);
    if (
      !state?.emitterIds.has(emitter.id) ||
      (published !== undefined && !published.has(sequence))
    ) {
      this.#releaseIntent(intent);
      return;
    }

    state.hasCommitted = true;
    const priorCommitted = this.#lastCommitted.get(player);
    if (priorCommitted === undefined || priorCommitted.sequence < sequence)
      this.#lastCommitted.set(player, intent);
    let emitters = this.#lastCommittedByEmitter.get(player);
    if (emitters === undefined) {
      emitters = new Map();
      this.#lastCommittedByEmitter.set(player, emitters);
    }
    const priorEmitter = emitters.get(emitter.id);
    if (priorEmitter !== undefined && priorEmitter.sequence >= sequence) {
      this.#releaseIntent(intent);
      return;
    }

    if (requiresExactVfxRecovery(intent)) {
      const captured = this.#recoveryHistory.append(intent);
      if (!captured.ok) this.#report(captured.error);
    }
    if (priorEmitter !== undefined) this.#releaseIntent(priorEmitter);
    emitters.set(emitter.id, intent);
  }

  reset(player: EntityHandle): void {
    this.#discardQueuedIntents(player);
    this.#clearDiagnostics(player);
    this.#releaseFields(this.#players.get(player));
    this.#players.get(player)?.version.dispose();
    this.#players.delete(player);
    this.#instances.delete(player);
    this.#replayRequests.delete(player);
    this.#clearCommitted(player);
    this.#eventCounters.delete(player);
    this.#replayInputs.delete(player);
    this.#cameraVisibility.delete(player);
    this.#sessionEnabled.delete(player);
  }

  recover(): void {
    this.#renderGeneration += 1;
    for (const player of this.#players.keys()) this.reset(player);
    this.#players.clear();
    this.#instances.clear();
    this.#controls.clear();
    this.#playing.clear();
    this.#changedControls.clear();
    this.#source?.projection.invalidate();
    this.#intents.clear();
    this.#playerIntents.clear();
    this.#intentSnapshot = [];
    this.#diagnostics.length = 0;
    this.#lastCommitted.clear();
    this.#lastCommittedByEmitter.clear();
    this.#eventCounters.clear();
    this.#cameraVisibility.clear();
    this.#sessionEnabled.clear();
    this.#replayRequests.clear();
    this.#replayInputs.clear();
  }

  #report(diagnostic: VfxGpuRuntimeDiagnostic): void {
    if (
      this.#diagnostics.some(
        (prior) =>
          prior.code === diagnostic.code && prior.detail.player === diagnostic.detail.player,
      )
    )
      return;
    if (this.#diagnostics.length === 64) this.#diagnostics.shift();
    this.#diagnostics.push(diagnostic);
  }

  #reportPlayer(
    code: VfxGpuRuntimeDiagnostic['code'],
    player: EntityHandle,
    expected: string,
    hint: string,
    extra?: Omit<VfxGpuRuntimeDiagnostic['detail'], 'player'>,
  ): void {
    this.#report({ code, expected, hint, detail: { player, ...extra } });
  }

  #clearDiagnostics(player: EntityHandle, code?: VfxGpuRuntimeDiagnostic['code']): void {
    for (let index = this.#diagnostics.length - 1; index >= 0; index -= 1) {
      const diagnostic = this.#diagnostics[index];
      if (
        diagnostic?.detail.player === player &&
        (code === undefined || diagnostic.code === code)
      ) {
        this.#diagnostics.splice(index, 1);
      }
    }
  }

  #takeIntent(sequence: number): VfxGpuTickIntent | undefined {
    const intent = this.#intents.get(sequence);
    if (intent === undefined) return undefined;
    this.#intents.delete(sequence);
    const owned = this.#playerIntents.get(intent.player);
    owned?.delete(sequence);
    if (owned?.size === 0) this.#playerIntents.delete(intent.player);
    this.#intentSnapshot = undefined;
    return intent;
  }

  #discardQueuedIntents(player: EntityHandle): void {
    const owned = this.#playerIntents.get(player);
    if (owned === undefined) return;
    for (const sequence of owned) {
      const intent = this.#takeIntent(sequence);
      if (intent !== undefined) this.#releaseIntent(intent);
    }
  }

  #refreshPlayers(world: World, renderOnly: boolean): void {
    this.#source ??= playerSource(world);
    const source = this.#source;
    if (source.world !== world) throw new TypeError('one VFX runtime belongs to one World');
    const changes = source.projection.read();
    for (const index of changes.indices) {
      const entity = source.projection.entity(index);
      const row = entity === undefined ? undefined : source.query.at(entity);
      const previous = this.#controls.get(index);
      if (previous !== undefined) this.#playing.delete(previous);
      if (previous !== undefined && (previous.player !== entity || row === undefined))
        this.reset(previous.player);
      const player = row?.get(ParticleEffectPlayer);
      if (player === undefined || entity === undefined) {
        this.#controls.delete(index);
        this.#changedControls.delete(index);
        continue;
      }
      const input: VfxGpuPlayerInput = {
        player: entity,
        effect: player.effect,
        playing: player.playing,
        seed: player.seed,
        timeScale: player.timeScale,
        preparePipelines: player.preparePipelines,
        parameters: player.parameters,
      };
      this.#controls.set(index, input);
      this.#changedControls.add(index);
      if (input.playing) this.#playing.add(input);
      if (renderOnly && !this.#players.has(entity))
        this.#preparePlayer(world, this.#updates, 0, input, true);
      const state = this.#players.get(entity);
      // Parking is resource intent; ordinary changes keep their update boundary.
      if (state !== undefined && input.preparePipelines && !input.playing) state.playing = false;
    }
    changes.accept();
  }

  #worldElapsed = 0;
  readonly #appliedParameters = new WeakMap<
    ParticleEffectInstance,
    { readonly text: string; readonly keys: readonly string[]; readonly ok: boolean }
  >();

  advance(world: World, delta: number): void {
    this.#updates += 1;
    this.#worldElapsed = world.hasResource(Time) ? world.getResource(Time).elapsed : 0;
    const tick = this.#updates;
    this.#refreshPlayers(world, false);
    for (const player of this.#replayRequests) this.#changedControls.add(unpackSlot(player));
    for (const index of this.#changedControls) {
      const input = this.#controls.get(index);
      if (input !== undefined && !input.playing)
        this.#preparePlayer(world, tick, delta, input, false);
    }
    this.#changedControls.clear();
    for (const input of this.#playing) this.#preparePlayer(world, tick, delta, input, false);
  }

  #preparePlayer(
    world: World,
    tick: number,
    delta: number,
    input: VfxGpuPlayerInput,
    initializing: boolean,
  ): void {
    if (!Number.isFinite(input.timeScale) || input.timeScale < 0) {
      this.#reportPlayer(
        'vfx-player-invalid',
        input.player,
        'a finite non-negative particle timeScale',
        'repair ParticleEffectPlayer.timeScale and restart the player',
      );
      return;
    }
    this.#clearDiagnostics(input.player, 'vfx-player-invalid');
    const records = runtimeAssets(world.assets);
    const contentRevision = records.version(input.effect);
    const current = records.borrow<VfxGpuEffectAsset>(input.effect);
    if (
      !current.ok ||
      !contentRevision.ok ||
      current.value.kind !== 'particle-effect' ||
      current.value.schemaVersion !== 3
    ) {
      this.#reportPlayer(
        'vfx-effect-unavailable',
        input.player,
        'a loaded schemaVersion 3 GPU particle effect',
        'bind a valid particle effect from this World asset owner',
      );
      return;
    }
    this.#clearDiagnostics(input.player, 'vfx-effect-unavailable');
    const previous = this.#players.get(input.player);
    const replayRequested = !initializing && this.#replayRequests.delete(input.player);
    const restart = playerRestartRequested(previous, input, contentRevision.value, replayRequested);
    const version = this.#definitionVersion(world, input, previous, contentRevision.value);
    if (version === undefined) return;
    if (restart) this.#releaseFields(previous);
    const state =
      restart || previous === undefined
        ? createPlayerState(
            input,
            version,
            contentRevision.value,
            (previous?.playCycle ?? -1) + 1,
            delta,
          )
        : previous;
    this.#players.set(input.player, state);
    state.playing = input.playing;
    if (!input.playing && !replayRequested) {
      if (restart) state.pendingResets.fill(true);
      const existing = restart ? undefined : this.#instances.get(input.player);
      if (existing !== undefined) this.#applyPlayerParameters(input, existing);
      return;
    }
    const instance = this.#simulationInstance(input.player, state, restart);
    if (instance === undefined) return;
    this.#applyPlayerParameters(input, instance);
    const committed = this.#commitInstance(input, tick, instance, state, restart);
    if (committed === undefined) return;
    this.#queueEmitterTicks(world, input, tick, delta, state, restart, committed);
  }

  #definitionVersion(
    world: World,
    input: VfxGpuPlayerInput,
    previous: PlayerState | undefined,
    contentRevision: number,
  ): AssetVersion<VfxGpuEffectAsset> | undefined {
    if (
      previous !== undefined &&
      previous.effect === input.effect &&
      previous.contentRevision === contentRevision
    )
      return previous.version;
    const pinned = runtimeAssets(world.assets).pin<VfxGpuEffectAsset>(input.effect);
    if (!pinned.ok) {
      this.#reportPlayer(
        'vfx-effect-unavailable',
        input.player,
        'available fixed asset version capacity',
        'release completed work or increase the asset snapshot budget',
      );
      return undefined;
    }
    const version = pinned.value;
    this.#definitionVersions.set(version.value, {
      handle: version.handle,
      revision: version.revision,
    });
    if (previous !== undefined) this.#retireDefinition(input.player, previous, version);
    return version;
  }

  #retireDefinition(
    player: EntityHandle,
    previous: PlayerState,
    version: AssetVersion<VfxGpuEffectAsset>,
  ): void {
    previous.version.dispose();
    this.#instances.delete(player);
    const liveIds = new Set(version.value.program.emitters.map((emitter) => emitter.id));
    const committed = this.#lastCommittedByEmitter.get(player);
    let latest: VfxGpuTickIntent | undefined;
    if (committed !== undefined)
      for (const [id, intent] of committed) {
        if (!liveIds.has(id)) {
          this.#recoveryHistory.clear(player, id);
          this.#releaseIntent(intent);
          committed.delete(id);
        } else if (latest === undefined || latest.sequence < intent.sequence) latest = intent;
      }
    if (latest === undefined) this.#lastCommitted.delete(player);
    else this.#lastCommitted.set(player, latest);
  }

  #simulationInstance(
    player: EntityHandle,
    state: PlayerState,
    restart: boolean,
  ): ParticleEffectInstance | undefined {
    const asset = state.asset;
    let queuedForPlayer = 0;
    for (const sequence of this.#playerIntents.get(player) ?? []) {
      if (this.#intents.get(sequence)?.warmup !== true) queuedForPlayer++;
    }
    if (queuedForPlayer >= this.#maxQueuedTicks * Math.max(1, asset.program.emitters.length)) {
      if (restart) state.pendingResets.fill(true);
      if (state.hasCommitted) {
        this.#reportPlayer(
          'vfx-intent-queue-overflow',
          player,
          `at most ${this.#maxQueuedTicks} unconsumed simulation ticks`,
          'recover or restart the renderer; VFX does not silently discard simulation ticks',
          { maxQueuedTicks: this.#maxQueuedTicks },
        );
      }
      return undefined;
    }
    const instance = this.#instances.get(player) ?? this.#createInstance(player, asset);
    if (instance === undefined) {
      if (restart) state.pendingResets.fill(true);
      return undefined;
    }
    const hasActiveEmitter = asset.program.emitters.some((emitter) => {
      if (!this.isEmitterSessionEnabled(player, emitter.id)) return false;
      const cameraVisible = this.#cameraVisibility.get(player)?.get(emitter.id) ?? true;
      return cameraVisible || emitter.simulationWhenCulled === 'continue';
    });
    if (!hasActiveEmitter) {
      if (restart) state.pendingResets.fill(true);
      for (const [index, emitter] of asset.program.emitters.entries()) {
        state.cameraVisible[index] = this.#cameraVisibility.get(player)?.get(emitter.id) ?? true;
      }
      return undefined;
    }
    return instance;
  }

  #applyPlayerParameters(input: VfxGpuPlayerInput, instance: ParticleEffectInstance): undefined {
    const applied = this.#appliedParameters.get(instance);
    if (applied === undefined ? input.parameters === '' : applied.text === input.parameters) {
      if (applied === undefined || applied.ok)
        this.#clearDiagnostics(input.player, 'vfx-parameters-invalid');
      return;
    }
    const fields = instance.contract.reflection.parameters.fields;
    const validNames = fields.map((field) => field.name);
    const fail = (parameter: string | undefined, expected: string, actual?: unknown): undefined => {
      this.#appliedParameters.set(instance, {
        text: input.parameters,
        keys: applied?.keys ?? [],
        ok: false,
      });
      this.#reportPlayer(
        'vfx-parameters-invalid',
        input.player,
        expected,
        validNames.length === 0
          ? 'declare `parameters` on the particle effect source, or clear ParticleEffectPlayer.parameters'
          : `use a JSON object keyed by the effect's declared parameters: ${validNames.join(', ')}`,
        {
          validNames,
          ...(parameter === undefined ? {} : { parameter }),
          ...(actual === undefined ? {} : { actual }),
        },
      );
    };
    const checked = validateVfxPlayerParameters(input.parameters, fields);
    if (!checked.ok)
      return fail(checked.error.parameter, checked.error.expected, checked.error.actual);
    const overrides = checked.value;
    const patch: Record<string, VfxValue> = {};
    for (const key of applied?.keys ?? []) {
      const field = fields.find((candidate) => candidate.name === key);
      if (field !== undefined && !(key in overrides))
        patch[key] = field.defaultValue ?? instance.contract.defaults[key] ?? 0;
    }
    for (const [name, value] of Object.entries(overrides)) patch[name] = value;
    if (Object.keys(patch).length > 0) {
      const result = instance.patch(patch);
      if (!result.ok)
        return fail(result.error.detail.path, result.error.expected, result.error.detail.actual);
    }
    this.#appliedParameters.set(instance, {
      text: input.parameters,
      keys: Object.keys(overrides),
      ok: true,
    });
    this.#clearDiagnostics(input.player, 'vfx-parameters-invalid');
  }

  patchParameters(
    player: EntityHandle,
    values: VfxValueMap,
  ): Result<void, VfxInstanceError | VfxEffectContractError> {
    const instance = this.#instances.get(player);
    if (instance === undefined)
      return err({
        code: 'vfx-reflection-invalid',
        expected: 'a Player that has started simulating',
        hint: 'call patchParameters after the first Update that advanced this Player',
        detail: { path: 'player' },
      });
    const known = new Set(instance.contract.reflection.parameters.fields.map((f) => f.name));
    for (const name of Object.keys(values))
      if (!known.has(name))
        return err({
          code: 'vfx-value-unknown-field',
          expected: `a declared parameter (${[...known].join(', ') || 'none'})`,
          hint: 'use a name from the effect `parameters` table',
          detail: { path: name },
        });
    return instance.patch(values);
  }

  #commitInstance(
    input: VfxGpuPlayerInput,
    tick: number,
    instance: ParticleEffectInstance,
    state: PlayerState,
    restart: boolean,
  ): VfxInstanceCommit<VfxValueMap> | undefined {
    const replayInput = this.#replayInputs.get(input.player);
    this.#replayInputs.delete(input.player);
    const committed =
      replayInput === undefined
        ? instance.commit({ seed: input.seed, tick })
        : instance.replay(replayInput);
    if (committed.ok) return committed.value;
    if (restart) state.pendingResets.fill(true);
    this.#reportPlayer(
      'vfx-instance-commit-failed',
      input.player,
      'the current typed instance values to pack into the reflected GPU block',
      'repair the instance patch and retry at the next update',
    );
    return undefined;
  }

  #queueEmitterTicks(
    world: World,
    input: VfxGpuPlayerInput,
    tick: number,
    frameDelta: number,
    state: PlayerState,
    restart: boolean,
    committed: VfxInstanceCommit<VfxValueMap>,
  ): void {
    const asset = state.asset;
    const delta = frameDelta * input.timeScale;
    for (const [index, emitter] of asset.program.emitters.entries()) {
      const reset = this.#emitterTickReset(input.player, state, index, emitter, restart);
      if (reset === undefined) continue;
      if (
        delta === 0 &&
        !reset &&
        committed.patchCount === 0 &&
        committed.channelInputs.length === 0
      )
        continue;
      const warmupSteps = particleWarmupSteps(emitter.schedule);
      const queueStep = (stepDelta: number, stepReset: boolean, warmup: boolean): void => {
        const previousElapsed = state.elapsed[index] ?? 0;
        const scheduled = countParticleSchedule(
          emitter.schedule,
          emitter.id,
          input.seed,
          previousElapsed,
          previousElapsed + stepDelta,
          stepReset,
          state.rateRemainders[index] ?? 0,
        );
        state.rateRemainders[index] = scheduled.remainder;
        const firstParticleId = state.nextParticleIds[index] ?? 0;
        state.nextParticleIds[index] =
          firstParticleId +
          scheduled.count +
          (emitter.waterGridEmission?.maxParticlesPerFrame ?? 0);
        const eventSources = asset.program.emitters.flatMap((source) =>
          (source.events ?? []).filter((event) => event.subEmitter === emitter.id),
        );
        const channelInputs = warmup
          ? []
          : emitterChannelInputs(emitter, eventSources, committed.channelInputs);
        const phaseTick = state.phaseTicks[index] ?? 0;
        if (stepReset) state.initialDeltas[index] = stepDelta;
        const fields = this.#captureFields(world, state, emitter);
        const intent: VfxGpuTickIntent = Object.freeze({
          ...(fields === undefined ? {} : { forceFields: fields.input }),
          ...(warmupSteps === 0 ? {} : { warmup, warmupSteps }),
          sequence: this.#sequence++,
          player: input.player,
          emitter,
          effect: asset,
          programFingerprint: asset.program.fingerprint,
          reset: stepReset,
          delta: stepDelta,
          initialDelta: state.initialDeltas[index] ?? stepDelta,
          elapsed: previousElapsed + stepDelta,
          worldElapsed: this.#worldElapsed,
          phaseTick,
          tick,
          seed: input.seed,
          playCycle: state.playCycles[index] ?? state.playCycle,
          spawnCount: scheduled.count,
          firstParticleId,
          ...(emitter.waterGridEmission === undefined
            ? {}
            : { waterGridEmission: emitter.waterGridEmission }),
          instanceGeneration: committed.generation,
          instancePatchCount: warmup ? 0 : committed.patchCount,
          parameterBlock: committed.parameterBlock,
          canonicalPayload: committed.canonicalPayload,
          replayInput: committed.replayInput,
          channelInputs,
          eventCounters: eventCounters(
            { channelInputs, emitter },
            channelInputs.length === 0 ? 0 : committed.droppedCount,
            eventSources,
          ),
        });
        this.#queueIntent(intent, state.version, fields);
        state.elapsed[index] = previousElapsed + stepDelta;
        state.phaseTicks[index] = phaseTick + 1;
      };
      if (reset && warmupSteps > 0) {
        const step = (emitter.schedule.warmupSeconds ?? 0) / warmupSteps;
        for (let warmup = 0; warmup < warmupSteps; warmup++) queueStep(step, warmup === 0, true);
        queueStep(delta, false, false);
      } else queueStep(delta, reset, false);

      state.pendingResets[index] = false;
    }
  }

  #emitterTickReset(
    player: EntityHandle,
    state: PlayerState,
    index: number,
    emitter: VfxGpuEmitterProgram,
    restart: boolean,
  ): boolean | undefined {
    const cameraVisible = this.#cameraVisibility.get(player)?.get(emitter.id) ?? true;
    const becameVisible = cameraVisible && state.cameraVisible[index] === false;
    state.cameraVisible[index] = cameraVisible;
    const emitterRestart = restart || state.pendingResets[index] === true;
    if (!this.isEmitterSessionEnabled(player, emitter.id)) {
      if (emitterRestart) state.pendingResets[index] = true;
      return undefined;
    }
    if (!cameraVisible && emitter.simulationWhenCulled !== 'continue') {
      if (emitterRestart) state.pendingResets[index] = true;
      return undefined;
    }
    const visibilityRestart =
      becameVisible && emitter.simulationWhenCulled === 'restart-on-visible';
    if (visibilityRestart) {
      state.elapsed[index] = 0;
      state.rateRemainders[index] = 0;
      state.nextParticleIds[index] = 0;
      state.playCycles[index] = (state.playCycles[index] ?? state.playCycle) + 1;
      state.phaseTicks[index] = 0;
    }
    return emitterRestart || visibilityRestart;
  }

  #queueIntent(
    intent: VfxGpuTickIntent,
    effect: AssetVersion<VfxGpuEffectAsset>,
    fields: VfxFieldInputs | undefined,
  ): void {
    this.#intentVersions.set(intent, {
      effect: effect.retain(),
      fields: fields?.textures.map((texture) => texture.retain()) ?? [],
    });
    this.#intents.set(intent.sequence, intent);
    let owned = this.#playerIntents.get(intent.player);
    if (owned === undefined) {
      owned = new Set();
      this.#playerIntents.set(intent.player, owned);
    }
    owned.add(intent.sequence);
    this.#intentSnapshot = undefined;
  }

  #createInstance(
    player: EntityHandle,
    effect: VfxGpuEffectAsset,
  ): ParticleEffectInstance | undefined {
    const layout = effect.program.emitters.find(
      (emitter) => emitter.reflection.layout !== undefined,
    )?.reflection.layout;
    if (layout === undefined) {
      this.#reportPlayer(
        'vfx-effect-unavailable',
        player,
        'a Program v3 emitter reflection layout',
        'recook the effect with Program v3 reflection before starting the player',
      );
      return undefined;
    }
    try {
      const instance = new ParticleEffectInstance(createVfxEffectContract(layout), {
        channels: effect.program.emitters.flatMap((emitter) => emitter.channels ?? []),
      });
      this.#instances.set(player, instance);
      return instance;
    } catch {
      this.#reportPlayer(
        'vfx-instance-commit-failed',
        player,
        'a valid reflected VFX instance contract',
        'recook the effect with a valid reflection layout before starting the player',
      );
      return undefined;
    }
  }

  #latestIntent(player: EntityHandle, emitterId: string): VfxGpuTickIntent | undefined {
    let latest = this.#lastCommittedByEmitter.get(player)?.get(emitterId);
    for (const sequence of this.#playerIntents.get(player) ?? []) {
      const intent = this.#intents.get(sequence);
      if (intent === undefined || intent.emitter.id !== emitterId) continue;
      if (latest === undefined || intent.sequence > latest.sequence) latest = intent;
    }
    return latest;
  }
}

export function vfxGpuRuntimePlugin(options: VfxGpuRuntimeOptions = {}): Plugin {
  return definePlugin(
    {
      id: 'forgeax:vfx-gpu-runtime',
      displayName: 'VFX GPU Runtime',
      realm: 'world',
      capabilities: ['compute'],
      origin: 'engine',
      summary: 'Advances GPU particle effect simulations in Update.',
    },
    {
      name: 'vfx-gpu-runtime',
      inject: ['world'],
      apply(ctx) {
        const world = ctx.world;
        if (world.hasResource(VFX_GPU_RUNTIME_RESOURCE_KEY)) {
          throw new TypeError(`${VFX_GPU_RUNTIME_RESOURCE_KEY} already exists`);
        }
        const runtime = new VfxGpuRuntime(options);
        ctx.effect(() => {
          world.insertResource(VFX_GPU_RUNTIME_RESOURCE_KEY, runtime);
          return () => {
            runtime.recover();
            world.removeResource(VFX_GPU_RUNTIME_RESOURCE_KEY);
          };
        }, 'vfx/runtime-resource');
        ctx.effect(() => {
          const systemToken1 = defineSystem({
            name: 'vfx-gpu-runtime',
            sets: [VfxGpuUpdate],
            queries: [],
            after: [FixedUpdate],
            fn: (world) => runtime.advance(world, world.getResource(Time).delta),
          });
          world.addSystem(Update, systemToken1).unwrap();
          return () => world.removeSystem(Update, systemToken1);
        }, 'vfx/tick-system');
      },
    },
  );
}

export function buildVfxRecoveryIntents<T extends Omit<VfxGpuTickIntent, 'effect' | 'forceFields'>>(
  latest: T | undefined,
  exactInputs?: readonly T[],
): readonly T[] {
  if (latest === undefined) return [];
  if (requiresExactVfxRecovery(latest)) {
    const checked = exactVfxRecoveryInputs(latest, exactInputs ?? []);
    if (!checked.ok) throw Object.assign(new Error(checked.error.expected), checked.error);
    return checked.value;
  }
  const intents: T[] = [];
  const step =
    latest.phaseTick === 0 ? 0 : (latest.elapsed - latest.initialDelta) / latest.phaseTick;
  const warmupSteps = latest.warmupSteps ?? 0;
  const warmupDelta =
    warmupSteps === 0 ? 0 : (latest.emitter.schedule.warmupSeconds ?? 0) / warmupSteps;
  const committedWarmupSteps = Math.min(warmupSteps, latest.phaseTick + 1);
  const normalSteps = Math.max(0, latest.phaseTick + 1 - warmupSteps);
  const normalDelta =
    normalSteps === 0 ? 0 : (latest.elapsed - committedWarmupSteps * warmupDelta) / normalSteps;
  let elapsed = 0;
  let remainder = 0;
  let firstParticleId = 0;
  for (let phaseTick = 0; phaseTick <= latest.phaseTick; phaseTick += 1) {
    const delta =
      warmupSteps > 0
        ? phaseTick < warmupSteps
          ? warmupDelta
          : normalDelta
        : phaseTick === 0
          ? latest.initialDelta
          : step;
    const next = phaseTick === latest.phaseTick ? latest.elapsed : elapsed + delta;
    const scheduled = countParticleSchedule(
      latest.emitter.schedule,
      latest.emitter.id,
      latest.seed,
      elapsed,
      next,
      phaseTick === 0,
      remainder,
    );
    intents.push(
      Object.freeze({
        ...latest,
        recovering: true as const,
        ...(warmupSteps === 0 ? {} : { warmup: phaseTick < warmupSteps, warmupSteps }),
        reset: phaseTick === 0,
        delta,
        elapsed: next,
        phaseTick,
        tick:
          warmupSteps === 0
            ? latest.tick - latest.phaseTick + phaseTick
            : latest.tick -
              Math.max(0, latest.phaseTick - warmupSteps) +
              Math.max(0, phaseTick - warmupSteps),
        spawnCount: scheduled.count,
        ...(latest.waterGridEmission === undefined
          ? {}
          : { waterGridEmission: latest.waterGridEmission }),
        firstParticleId,
        channelInputs: Object.freeze([]),
        eventCounters: EMPTY_CHANNEL_COUNTERS,
      }),
    );
    elapsed = next;
    remainder = scheduled.remainder;
    firstParticleId += scheduled.count + (latest.waterGridEmission?.maxParticlesPerFrame ?? 0);
  }
  return Object.freeze(intents);
}
