import { defineComponent, defineResource } from '@forgeax/engine-ecs';
// Realm-neutral controls and observations; native playback belongs to the Host.

import type { AssetHandle, AssetReferenceOwner, AudioError } from '@forgeax/engine-types';
import type { AcousticEnvironment, AcousticRoutes } from './acoustic-regions';
import type { AudioBus } from './audio-buses';
import type { MusicCommand, MusicState } from './music';

export type AudioSpatialModel = 'equalpower' | 'hrtf';

export const AudioSpatialModelValue = Object.freeze({
  equalpower: 0,
  hrtf: 1,
} as const);

export const AudioSource = defineComponent('AudioSource', {
  clip: { type: 'asset<audio>' },
  playing: { type: 'bool', default: false },
  loop: { type: 'bool', default: false },
  paused: { type: 'bool', default: false },
  playbackRate: { type: 'f32', default: 1 },
  fromPosition: { type: 'f32', default: 0 },
  volume: { type: 'f32', default: 1.0 },
  spatialBlend: { type: 'f32', default: 0 },
  spatialModel: {
    type: 'enum',
    default: AudioSpatialModelValue.equalpower,
    labels: AudioSpatialModelValue,
  },
  coneInnerAngle: { type: 'f32', default: 360 },
  coneOuterAngle: { type: 'f32', default: 360 },
  coneOuterGain: { type: 'f32', default: 0 },
  bus: { type: 'string', default: 'sfx' },
});

export const AudioListener = defineComponent('AudioListener', {});

export type BusName = string;

export const AUDIO_ENGINE_RESOURCE_KEY = defineResource<AudioBackend>('AudioEngine');

export interface AudioPlayOptions {
  readonly acousticRoutes?: AcousticRoutes;
  /** Initial decoded clip seconds; finite and non-negative. Defaults to zero. */
  readonly fromPosition?: number;
  /** Positive sample advance multiplier; pitch changes with speed. */
  readonly playbackRate?: number;
  readonly paused?: boolean;
  readonly loop: boolean;
  readonly volume: number;
  readonly spatialBlend: number;
  /** Spatial panning kernel: `'equalpower'` (default) or `'hrtf'` for XR binaural audio. */
  readonly spatialModel?: AudioSpatialModel;
  readonly bus: BusName;
  /** World position and normalized local -Z forward; origin/-Z when omitted. */
  readonly sourcePose?: AudioSourcePose;
  /** Degrees; configured when playback starts, omnidirectional by default. */
  readonly coneInnerAngle?: number;
  readonly coneOuterAngle?: number;
  readonly coneOuterGain?: number;
}

export interface AudioSourcePose {
  readonly positionX: number;
  readonly positionY: number;
  readonly positionZ: number;
  readonly forwardX: number;
  readonly forwardY: number;
  readonly forwardZ: number;
}

export interface AudioListenerPose extends AudioSourcePose {
  readonly upX: number;
  readonly upY: number;
  readonly upZ: number;
}

/** Caller generates a fresh request ID for each preparation, including rebuilds. */
export interface AudioPreparationReceipt {
  readonly requestId: string;
  readonly status: 'pending' | 'ready' | 'rejected';
  readonly sourceCount: number;
  readonly failure?: Pick<AudioError, 'code' | 'expected' | 'hint' | 'detail'>;
}

export interface AudioState {
  readonly preparation?: AudioPreparationReceipt;
  readonly cache?: {
    readonly sources: number;
    readonly encodedBytes: number;
    readonly decodedBytes: number;
    readonly bytesHighWater: number;
    readonly pendingPlays: number;
  };
  readonly music?: MusicState;
  readonly streaming?: {
    readonly encodedBytes: number;
    readonly pcmBytes: number;
    readonly pendingBytes: number;
    readonly pendingReads: number;
    readonly underruns: number;
  };
  readonly contextState: 'running' | 'suspended' | 'closed' | 'unavailable';
  readonly activeSourceCount: number | null;
  readonly lastError: AudioError | null;
}

export interface AudioBackend {
  /** Decode buffered clips without creating or playing voices. Request IDs must be fresh. */
  prepareClips?(
    requestId: string,
    assets: AssetReferenceOwner,
    clips: readonly AssetHandle<'audio'>[],
  ): () => void;
  /** prepare is Host-only; Worker intent backends reject it before publication. */
  music(command: MusicCommand): void;
  setAcousticRoutes(entityId: number, routes: AcousticRoutes): void;
  setAcousticEnvironment(environment: readonly AcousticEnvironment[]): void;
  reportError(error: AudioError): void;
  play(
    entityId: number,
    assets: AssetReferenceOwner,
    clip: AssetHandle<'audio'>,
    opts: AudioPlayOptions,
  ): void;
  stop(entityId: number): void;
  setVolume(entityId: number, volume: number): void;
  /** Global sample speed, multiplied by every voice's own playback rate. */
  setGlobalPlaybackRate(scale: number): void;
  setPlaybackRate(entityId: number, playbackRate: number): void;
  setPaused(entityId: number, paused: boolean): void;
  /** Seek an admitted or decoding source; does not start a stopped source. */
  seek(entityId: number, position: number): void;
  configureBuses(buses: readonly AudioBus[]): void;
  setBus(entityId: number, bus: BusName): void;
  setBusWet(bus: BusName, wet: number): void;
  /** Independent serial filter contribution; null removes only this owner's filter. */
  setBusLowPass(
    bus: BusName,
    owner: string,
    filter: { readonly cutoffHz: number; readonly q: number } | null,
  ): void;
  setBusSendGain(bus: BusName, target: BusName, gain: number): void;
  setBusVolume(busName: BusName, volume: number): void;
  setBusMute(busName: BusName, muted: boolean): void;
  setSourcePose(entityId: number, pose: AudioSourcePose): void;
  setListenerPose(pose: AudioListenerPose): void;
  getState(): AudioState;
  getActiveSourceCount(): number | null;
  destroy(): void;
}
