import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import { particleEffectContribution } from './gpu-loader.js';
import { ParticleEffectPlayer } from './player.js';

/** Register ParticleEffectPlayer schema and particle-effect asset decoder contribution. */
export function vfxCorePlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax:vfx-core',
      displayName: 'VFX Core',
      realm: 'shared',
      origin: 'engine',
      summary: 'Registers the ParticleEffectPlayer component and particle-effect asset decoder.',
    },
    {
      name: 'vfx-core',
      inject: ['world'],
      apply(ctx) {
        const lease = ctx.world.components.register(ParticleEffectPlayer).unwrap();
        ctx.effect(() => () => lease.dispose(), 'vfx/player-component');
        const assets = ctx.get('assets', false) as
          | {
              installDecoder(kind: unknown, decoder: unknown): { dispose(): void } | void;
            }
          | undefined;
        if (assets) {
          const decoderLease = assets.installDecoder(
            particleEffectContribution.kind,
            particleEffectContribution.decoder,
          );
          if (decoderLease && typeof decoderLease.dispose === 'function') {
            ctx.effect(() => () => decoderLease.dispose(), 'vfx/decoder');
          }
        }
      },
    },
  );
}
