// Host-owned Web Audio playback. The root audio entry is safe in Workers.
import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { WebAudioEngine } from './web-audio-engine';

export { AUDIO_ENGINE_RESOURCE_KEY, type AudioBackend } from '../audio-backend.js';
// audio listener sync system (GlobalTransform.world mat4 -> Web Audio listener)
export * from './host-audio-consumer';
export type { AudioStreamState } from './pcm-stream-player';
export {
  audioListenerSyncSystem,
  syncListenerFromWorldMatrix,
  WebAudioEngine,
} from './web-audio-engine';

/** Constructor options forwarded to {@link WebAudioEngine}. */
export type WebAudioBackendPluginOptions = ConstructorParameters<typeof WebAudioEngine>[0];

/** Fine-grained Host plugin providing the Web Audio API playback backend. */
export const webaudioBackendPlugin: DescribedPlugin<
  Plugin.Object<WebAudioBackendPluginOptions | undefined>
> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.audio.webaudio',
    displayName: 'Web Audio Backend',
    realm: 'host',
    capabilities: ['webaudio'],
    fallbackGroup: 'audio-backend',
    priority: 100,
    origin: 'engine',
    summary: 'Host-owned Web Audio API playback backend.',
  },
  {
    name: 'forgeax.audio.webaudio',
    provide: 'audio',
    apply(ctx, options) {
      const engine = new WebAudioEngine(options);
      ctx.effect(() => () => engine.destroy(), 'audio/webaudio/backend');
      ctx.provide('audio', engine);
    },
  },
);
