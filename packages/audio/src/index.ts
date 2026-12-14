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
export {
  type AcousticEnvironment,
  type AcousticParameter,
  AcousticRegion,
  type AcousticRoutes,
  AcousticShapeValue,
  acousticFailure,
  createAcousticRegionSystem,
  validateAcousticEnvironment,
  validateAcousticRoutes,
} from './acoustic-regions';
export {
  type AudioClipIdentity,
  audioContribution,
  validAudioStream,
} from './assets/audio-decoder';
export * from './audio-backend';
export * from './audio-buses';
export * from './audio-intent';
export * from './music';
export {
  type AudioPlaybackRateLease,
  AudioTickOrder,
  acquireAudioPlaybackRate,
  audioBackendPlugin,
  audioPlugin,
  audioTickSystem,
  listenerPoseFromWorldMatrix,
  sourcePoseFromWorldMatrix,
} from './plugin-factory';
export * from './sound-cue';
