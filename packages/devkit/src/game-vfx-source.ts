/** Inert stub emitted in production builds when the project closure uses no VFX. */
export const emptyGameVfxSource = `export function createGameVfx() {
  return undefined;
}
`;

/** One native VFX assembly is constructed independently in each execution realm. */
export const gameVfxSource = `import { createVfxRuntimeHost } from '@forgeax/engine/vfx/render';
import { ParticleEffectPlayer } from '@forgeax/engine/vfx';
export function createGameVfx({ isolateViewGraph = true, instanceArenas = true, nativePlanning = true, retainedResources = true, dependencies = [] as readonly string[], providers = undefined as NonNullable<Parameters<typeof createVfxRuntimeHost>[0]>['providers'], providersForWorld = undefined as NonNullable<Parameters<typeof createVfxRuntimeHost>[0]>['providersForWorld'] } = {}) {
  const host = createVfxRuntimeHost({
    instanceArenas,
    nativePlanning,
    retainedResources,
    dependencies,
    ...(providers === undefined ? {} : { providers }),
    ...(providersForWorld === undefined ? {} : { providersForWorld }),
    ...(isolateViewGraph ? { isolateViewGraph: true } : {}),
    camera: { read: (_world, views) => views[0]?.selectedView },
  });
  return {
    feature: host.feature,
    plugin: {
      name: 'forgeax:game-vfx',
      inject: ['world', 'assets'],
      async apply(ctx) {
        // Scenes author players: their schema is registered before any scene can load.
        const player = ctx.world.components.register(ParticleEffectPlayer).unwrap();
        ctx.effect(() => () => player.dispose(), 'devkit/game-vfx-components');
        const attached = await host.attachWorld({ world: ctx.world, assets: ctx.assets });
        if (!attached.ok) throw attached.error;
        ctx.effect(() => async () => {
          const detached = await host.detachWorld({ world: ctx.world });
          if (!detached.ok) throw detached.error;
        }, 'devkit/game-vfx');
      },
    },
  };
}
`;
