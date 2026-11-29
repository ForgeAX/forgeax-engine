// @forgeax/engine-audio -- public barrel (feat-20260527-audio-system M1 / w10)
//
// Single-entry surface: AI users import `@forgeax/engine-audio` and discover
// the full audio subsystem surface in one go (charter P1 progressive disclosure).
//
// Re-exports from @forgeax/engine-types (error model SSOT):
//   AudioError, AudioErrorCode, AudioErrorDetail, AUDIO_ERROR_HINTS
//
// Package-internal exports:
//   AudioBackend interface, BusName, AudioPlayOptions, AudioSourcePose, AudioState,
//   AUDIO_ENGINE_RESOURCE_KEY
//   AudioSource component, AudioListener component

export {
  AUDIO_ERROR_HINTS,
  type AudioClipAsset,
  AudioError,
  type AudioErrorCode,
  type AudioErrorDetail,
} from '@forgeax/engine-types';
export * from './acoustic-controls';
export { AcousticRegion, AcousticShapeValue, createAcousticRegionSystem } from './acoustic-regions';
export { audioContribution } from './assets/audio-decoder';
export type {
  AudioListenerPose,
  AudioPlayOptions,
  AudioPreparationReceipt,
  AudioSourcePose,
  AudioState,
} from './audio-backend';
export {
  AUDIO_ENGINE_RESOURCE_KEY,
  type AudioBackend,
  type BusName,
} from './audio-backend';
export * from './audio-buses';
export * from './audio-intent';
export { admitAudioStream, validAudioStream } from './audio-stream';
export * from './audio-tick-system';
export type { AudioClipIdentity } from './clip-publication';
export { AudioListener, AudioSource } from './components';
export * from './music';
export { type AudioPlaybackRateLease, acquireAudioPlaybackRate } from './playback-rate';
export { audioPlugin } from './plugin-factory';
export { audioBackendPlugin } from './plugin-service';
export { AudioTickOrder } from './system-order';
