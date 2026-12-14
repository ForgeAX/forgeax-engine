import { defineResource } from '@forgeax/engine/ecs';
import { definePack } from '@forgeax/engine/pack/source';
import { physicsComponentsPlugin } from '@forgeax/engine/physics';
import physics3d from '@forgeax/engine/physics-rapier3d';
import { type Plugin, joinPluginFiber, mountPluginAsset } from '@forgeax/engine/plugin';
import { worldDespawnScene } from '@forgeax/engine/scene';
import { ok } from '@forgeax/engine/types';
import { playerVfxPlugin } from '../player/vfx/player-vfx-plugin.ts';
import { clocktowerPlayerPlugin } from '../player-adapter/clocktower-player-adapter.ts';
import {
  PACKAGE_IDS,
  PLUGIN_GUIDS,
  SCENE_GUIDS,
  guidText,
} from '../shared/asset-refs.ts';
import {
  BOSS_ENCOUNTER_HOOKS,
  type BossEncounterHooks,
} from '../shared/boss-hooks.ts';
import { SANCTUARY_SCENE_SOURCE_KEY } from '../viewer/viewer.pack.ts';

/** Read-only ECS World resource carrying frozen Boss encounter spatial anchors (`boss-hooks.ts`). */
export const BossEncounterHooksResource = defineResource<BossEncounterHooks>(
  'astral-clocktower/boss-encounter-hooks',
);

export interface SanctuaryWorldConfig {
  readonly scene: string;
  readonly lightFunction?: string;
  readonly atmosphere?: string;
  readonly shallowWater?: string;
  readonly clockworkAnim?: string;
  readonly viewer?: string;
}

/**
 * Instantiates `scene/sanctuary` with static physics schemas and `BOSS_ENCOUNTER_HOOKS` registered,
 * provides the `sanctuaryScene` service, and mounts the 5 engine-realm runtime plugins:
 * `light-function`, `atmosphere`, `shallow-water`, `clockwork-anim`, and `viewer`.
 */
export const sanctuaryWorld: Plugin.Object<SanctuaryWorldConfig> = {
  name: 'astral-clocktower/world',
  inject: ['world', 'assets', 'pluginPrograms'],
  async apply(ctx, config) {
    const assets = ctx.assets;
    if (!assets) {
      throw new Error('astral-clocktower/world requires the App-owned AssetRegistry');
    }

    await ctx.plugin(physicsComponentsPlugin());
    const physicsFork = ctx.plugin(physics3d);
    while (physicsFork.ctx.fiber.inertia) {
      await physicsFork.ctx.fiber.inertia;
    }

    const loading = new AbortController();
    ctx.effect(() => () => loading.abort(), 'astral-clocktower/scene-load');

    const childPluginGuids = [
      config.lightFunction ?? guidText(PLUGIN_GUIDS.lightFunction),
      config.atmosphere ?? guidText(PLUGIN_GUIDS.atmosphere),
      config.shallowWater ?? guidText(PLUGIN_GUIDS.shallowWater),
      config.clockworkAnim ?? guidText(PLUGIN_GUIDS.clockworkAnim),
      config.viewer ?? guidText(PLUGIN_GUIDS.viewer),
    ] as const;

    // Pre-read child plugin definitions in parallel while loading the scene asset.
    const childDefs = childPluginGuids.map(async (guid) => {
      await assets.readPluginDefinition(guid).catch(() => undefined);
      return guid;
    });

    const loaded = await assets.load(assets.parseGuid(config.scene), 'scene', {
      usage: 'render',
      signal: loading.signal,
    });
    if (loading.signal.aborted) {
      if (loaded.ok) assets.release(loaded.value).unwrap();
      return;
    }
    if (!loaded.ok) throw loaded.error;

    await ctx.effect(async function* () {
      const handle = loaded.value;
      yield () => {
        assets.release(handle).unwrap();
      };

      ctx.world.insertResource(BossEncounterHooksResource, BOSS_ENCOUNTER_HOOKS);
      yield () => {
        if (ctx.world.hasResource(BossEncounterHooksResource)) {
          ctx.world.removeResource(BossEncounterHooksResource);
        }
      };

      const root = assets.instantiate(handle, ctx.world).unwrap();
      yield () => {
        worldDespawnScene(ctx.world, root).unwrap();
      };

      yield ctx.provide('sanctuaryScene', {
        root,
        sceneSourceKey: SANCTUARY_SCENE_SOURCE_KEY,
      });

      for (const defPromise of childDefs) {
        const guid = await defPromise;
        const mounted = await mountPluginAsset(ctx, guid);
        if (!mounted.ok) throw mounted.error;
        yield joinPluginFiber(mounted.value);
      }

      const vfxFork = ctx.plugin(playerVfxPlugin, { floorY: 0 });
      yield joinPluginFiber(vfxFork.ctx.fiber);

      const playerFork = ctx.plugin(clocktowerPlayerPlugin);
      yield joinPluginFiber(playerFork.ctx.fiber);
    }, 'astral-clocktower/world-instance');
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.world,
  name: 'Astral Clocktower / World',
  build: () =>
    ok({
      'plugin/world': {
        kind: 'plugin',
        module: { specifier: './world.pack.ts', export: 'sanctuaryWorld' },
        config: {
          scene: { $asset: guidText(SCENE_GUIDS.sanctuary) },
          lightFunction: { $asset: guidText(PLUGIN_GUIDS.lightFunction) },
          atmosphere: { $asset: guidText(PLUGIN_GUIDS.atmosphere) },
          shallowWater: { $asset: guidText(PLUGIN_GUIDS.shallowWater) },
          clockworkAnim: { $asset: guidText(PLUGIN_GUIDS.clockworkAnim) },
          viewer: { $asset: guidText(PLUGIN_GUIDS.viewer) },
        },
      },
    }),
});
