// Host-owned Web Audio playback. The root audio entry is safe in Workers.
export { AUDIO_ENGINE_RESOURCE_KEY, type AudioBackend } from '../audio-backend.js';
// audio listener sync system (GlobalTransform.world mat4 -> Web Audio listener)
export * from './host-audio-consumer';
export type { AudioStreamState } from './pcm-stream-player';
export {
  audioListenerSyncSystem,
  syncListenerFromWorldMatrix,
  WebAudioEngine,
} from './web-audio-engine';
