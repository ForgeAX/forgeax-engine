import {
  type Component,
  Disabled,
  defineSystem,
  defineSystemSet,
  type EntityHandle,
  type ShapeOf,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import { createStateProjection } from '@forgeax/engine-ecs/projection';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import { GlobalTransform, PropagateTransforms } from '@forgeax/engine-scene';
import { AudioError } from '@forgeax/engine-types';
import {
  AUDIO_ENGINE_RESOURCE_KEY,
  type AudioBackend,
  AudioListener,
  AudioSource,
  type AudioSourcePose,
  type BusName,
} from './audio-backend';

/** Scene and listener forward both use local -Z. Scale does not affect direction. */
export function sourcePoseFromWorldMatrix(world: Float32Array): AudioSourcePose {
  const length = Math.hypot(world[8] ?? 0, world[9] ?? 0, world[10] ?? 0);
  return {
    positionX: world[12] ?? 0,
    positionY: world[13] ?? 0,
    positionZ: world[14] ?? 0,
    forwardX: length > 0 ? -(world[8] ?? 0) / length : 0,
    forwardY: length > 0 ? -(world[9] ?? 0) / length : 0,
    forwardZ: length > 0 ? -(world[10] ?? 0) / length : -1,
  };
}

export function listenerPoseFromWorldMatrix(world: Float32Array) {
  const upLength = Math.hypot(world[4] ?? 0, world[5] ?? 0, world[6] ?? 0) || 1;
  return {
    ...sourcePoseFromWorldMatrix(world),
    upX: (world[4] ?? 0) / upLength,
    upY: (world[5] ?? 0) / upLength,
    upZ: (world[6] ?? 0) / upLength,
  };
}

const ORIGIN_SOURCE_POSE: AudioSourcePose = {
  positionX: 0,
  positionY: 0,
  positionZ: 0,
  forwardX: 0,
  forwardY: 0,
  forwardZ: -1,
};

function samePose(left: AudioSourcePose | undefined, right: AudioSourcePose): boolean {
  return (
    left !== undefined &&
    left.positionX === right.positionX &&
    left.positionY === right.positionY &&
    left.positionZ === right.positionZ &&
    left.forwardX === right.forwardX &&
    left.forwardY === right.forwardY &&
    left.forwardZ === right.forwardZ
  );
}

interface SourceState {
  entity: EntityHandle;
  bus: string;
  fromPosition: number;
  pose: AudioSourcePose | undefined;
  spatial: boolean;
  volume: number;
  playbackRate: number;
  paused: boolean;
}

type TickBackend = AudioBackend;

function createTickState(world: World) {
  const query = world.query({ read: [AudioSource], optional: [GlobalTransform] });
  if (!query.ok) return;
  return {
    query: query.value,
    projection: createStateProjection(
      world,
      [AudioSource, GlobalTransform, Disabled],
      [AudioSource],
    ),
    // Only accepted playing controls belong here. Clip content stays with assets
    // and each publication; idle sources have no parallel Audio metadata.
    sources: new Map<number, SourceState>(),
    retry: new Set<number>(),
  };
}

const states = new WeakMap<
  World,
  WeakMap<TickBackend, NonNullable<ReturnType<typeof createTickState>>>
>();

function stateFor(world: World, backend: TickBackend) {
  let backends = states.get(world);
  if (backends === undefined) {
    backends = new WeakMap();
    states.set(world, backends);
  }
  let state = backends.get(backend);
  if (state === undefined) {
    state = createTickState(world);
    if (state !== undefined) backends.set(backend, state);
  }
  return state;
}

type AudioSourceData =
  typeof AudioSource extends Component<string, infer S> ? Readonly<ShapeOf<S>> : never;
type TickState = NonNullable<ReturnType<typeof createTickState>>;

function syncActiveSource(
  backend: TickBackend,
  entity: EntityHandle,
  source: AudioSourceData,
  previous: SourceState,
  pose: AudioSourcePose | undefined,
): void {
  if (pose !== undefined && !samePose(previous.pose, pose)) {
    backend.setSourcePose(entity, pose);
    previous.pose = pose;
  }
  if (previous.bus !== source.bus) {
    backend.setBus(entity, source.bus);
    previous.bus = source.bus;
  }
  if (previous.volume !== source.volume) {
    backend.setVolume(entity, source.volume);
    previous.volume = source.volume;
  }
  if (previous.playbackRate !== source.playbackRate) {
    backend.setPlaybackRate(entity, source.playbackRate);
    previous.playbackRate = source.playbackRate;
  }
  if (previous.paused !== source.paused) {
    backend.setPaused(entity, source.paused);
    previous.paused = source.paused;
  }
  if (previous.fromPosition !== source.fromPosition) {
    backend.seek(entity, source.fromPosition);
    previous.fromPosition = source.fromPosition;
  }
}

function startActiveSource(
  world: World,
  backend: TickBackend,
  state: TickState,
  index: number,
  entity: EntityHandle,
  source: AudioSourceData,
  spatial: boolean,
  pose: AudioSourcePose | undefined,
): boolean {
  if (world.assets === undefined) return false;
  backend.play(entity, world.assets, source.clip, {
    fromPosition: source.fromPosition,
    loop: source.loop === true,
    volume: source.volume,
    paused: source.paused,
    playbackRate: source.playbackRate,
    spatialBlend: source.spatialBlend,
    bus: source.bus as BusName,
    ...(pose === undefined ? {} : { sourcePose: pose }),
    coneInnerAngle: source.coneInnerAngle,
    coneOuterAngle: source.coneOuterAngle,
    coneOuterGain: source.coneOuterGain,
  });
  state.sources.set(index, {
    entity,
    bus: source.bus,
    fromPosition: source.fromPosition,
    spatial,
    pose,
    volume: source.volume,
    playbackRate: source.playbackRate,
    paused: source.paused,
  });
  return true;
}

export function audioTickSystem(world: World, backend: TickBackend): void {
  const state = stateFor(world, backend);
  if (state === undefined) return;
  const batch = state.projection.read();
  for (const index of batch.indices) state.retry.add(index);
  for (const index of state.retry) {
    try {
      const entity = state.projection.entity(index);
      const row = entity === undefined ? undefined : state.query.at(entity);
      let previous = state.sources.get(index);
      if (previous !== undefined && (previous.entity !== entity || row === undefined)) {
        backend.stop(previous.entity);
        state.sources.delete(index);
        previous = undefined;
      }
      const source = row?.get(AudioSource);
      if (source === undefined || source.playing !== true) {
        if (previous !== undefined) {
          backend.stop(previous.entity);
          state.sources.delete(index);
        }
        state.retry.delete(index);
        continue;
      }
      if (entity === undefined) continue;
      const spatial = previous?.spatial ?? source.spatialBlend > 0;
      const matrix = spatial ? row?.get(GlobalTransform)?.world : undefined;
      const pose = spatial
        ? matrix === undefined
          ? ORIGIN_SOURCE_POSE
          : sourcePoseFromWorldMatrix(matrix)
        : undefined;
      if (previous === undefined) {
        if (!startActiveSource(world, backend, state, index, entity, source, spatial, pose))
          continue;
      } else syncActiveSource(backend, entity, source, previous, pose);
      state.retry.delete(index);
    } catch (cause) {
      if (!(cause instanceof AudioError)) throw cause;
    }
  }
  batch.accept();
}

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    audio?: AudioBackend;
  }
}

export interface AudioPlaybackRateLease {
  readonly active: boolean;
  readonly scale: number;
  set(scale: number): void;
  release(): void;
}
const playbackRateOwners = new WeakMap<AudioBackend, Set<{ scale: number }>>();
function assertValidRate(scale: number): void {
  if (!Number.isFinite(scale) || scale <= 0)
    throw new RangeError('Audio playback scale must be finite and positive');
}
/** Minimum active contribution wins. Release removes only this caller's contribution. */
export function acquireAudioPlaybackRate(backend: AudioBackend, scale = 1): AudioPlaybackRateLease {
  assertValidRate(scale);
  let owned = playbackRateOwners.get(backend);
  if (!owned) {
    owned = new Set();
    playbackRateOwners.set(backend, owned);
  }
  const entry = { scale };
  let active = true;
  const publish = () => {
    let minimum = Infinity;
    for (const item of owned) minimum = Math.min(minimum, item.scale);
    backend.setGlobalPlaybackRate(owned.size ? minimum : 1);
  };
  owned.add(entry);
  publish();
  return {
    get active() {
      return active;
    },
    get scale() {
      return entry.scale;
    },
    set(next) {
      assertValidRate(next);
      if (!active) throw new Error('Audio playback rate lease has been released');
      entry.scale = next;
      publish();
    },
    release() {
      if (!active) return;
      active = false;
      owned.delete(entry);
      publish();
    },
  };
}

export const AudioTickOrder = /* @__PURE__ */ defineSystemSet({ name: 'audio-tick' });

export function audioBackendPlugin(backend: AudioBackend): Plugin {
  return definePlugin(
    {
      id: 'forgeax:audio-backend',
      displayName: 'Audio Backend',
      realm: 'host',
      origin: 'engine',
      summary: 'Provides the active AudioBackend service to audio ECS systems.',
    },
    {
      name: 'audio-backend',
      provide: 'audio',
      apply(ctx) {
        ctx.provide('audio', backend);
      },
    },
  );
}

const AUDIO_COMPONENTS: readonly Component[] = [AudioSource, AudioListener];

function registerAudioComponents(world: World): () => void {
  const leases = AUDIO_COMPONENTS.map((component) => world.components.register(component).unwrap());
  return () => {
    for (let index = leases.length - 1; index >= 0; index -= 1) leases[index]?.dispose();
  };
}

export function audioPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax:audio',
      displayName: 'Audio',
      realm: 'world',
      dependsOn: ['forgeax:audio-backend'],
      origin: 'engine',
      summary: 'Registers audio ECS components, resource key, and transform-synced audio tick.',
    },
    {
      name: 'audio',
      inject: ['world', 'audio'],
      apply(ctx) {
        const world = ctx.world;
        const backend = ctx.audio;
        if (backend === undefined) throw new Error('Cordis activated audio without its provider');
        ctx.effect(() => registerAudioComponents(world), 'audio/components');
        ctx.effect(() => {
          world.insertResource(AUDIO_ENGINE_RESOURCE_KEY, backend);
          return () => {
            world.removeResource(AUDIO_ENGINE_RESOURCE_KEY);
          };
        }, 'audio/resource');
        ctx.effect(() => {
          const systemToken1 = defineSystem({
            sets: [AudioTickOrder],
            name: 'audio-tick',
            after: [PropagateTransforms],
            queries: [],
            fn: () => {
              audioTickSystem(world, backend);
            },
          });
          world.addSystem(Update, systemToken1).unwrap();
          return () => {
            world.removeSystem(Update, systemToken1);
          };
        }, 'audio/tick');
        ctx.effect(() => {
          const systemToken2 = defineSystem({
            name: 'audio-listener-sync',
            after: [PropagateTransforms],
            queries: [],
            fn: () => {
              const listeners = world.query({ read: [GlobalTransform], with: [AudioListener] });
              if (!listeners.ok) return;
              for (const span of listeners.value.spans().unwrap()) {
                if (span.length === 0) continue;
                const matrix = span.get(GlobalTransform).world.subarray(0, 16);
                const pose = listenerPoseFromWorldMatrix(matrix);
                backend.setListenerPose(pose);
                return;
              }
            },
          });
          world.addSystem(Update, systemToken2).unwrap();
          return () => world.removeSystem(Update, systemToken2);
        }, 'audio/listener-sync');
      },
    },
  );
}
