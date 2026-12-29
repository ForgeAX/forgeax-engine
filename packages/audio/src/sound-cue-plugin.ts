import { type DescribedPlugin, definePlugin, type Plugin } from '@forgeax/engine-plugin/core';
import { createSoundCuePlayer, SOUND_CUE_LIMITS } from './sound-cue.js';

/** Service exposed by {@link soundCuePlugin} for randomized, voice-pooled cues. */
export interface SoundCueService {
  readonly createPlayer: typeof createSoundCuePlayer;
  readonly limits: typeof SOUND_CUE_LIMITS;
}

declare module '@forgeax/engine-plugin/core' {
  interface CoreContextServices {
    soundCue?: SoundCueService;
  }
}

/** Fine-grained plugin providing randomized, cooldown-gated, voice-pooled sound cue playback. */
export const soundCuePlugin: DescribedPlugin<Plugin.Object> = /*#__PURE__*/ definePlugin(
  {
    id: 'forgeax.audio.sound-cue',
    displayName: 'Sound Cues',
    realm: 'world',
    dependsOn: ['forgeax.audio.core'],
    origin: 'engine',
    summary: 'Randomized, cooldown-gated, voice-pooled sound cue player service.',
  },
  {
    name: 'forgeax.audio.sound-cue',
    inject: ['world', 'audio'],
    provide: 'soundCue',
    apply(ctx) {
      ctx.provide('soundCue', {
        createPlayer: createSoundCuePlayer,
        limits: SOUND_CUE_LIMITS,
      });
    },
  },
);
