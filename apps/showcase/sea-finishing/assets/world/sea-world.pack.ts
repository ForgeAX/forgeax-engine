import { definePack } from '@forgeax/engine/pack/source';
import { joinPluginFiber, mountPluginAsset, type Plugin } from '@forgeax/engine/plugin';
import { worldDespawnScene, worldGetSceneInstanceState } from '@forgeax/engine/scene';
import { ok } from '@forgeax/engine/types';

import { assetGuid, guidText } from '../shared/asset-refs.ts';
import { PACKAGE_IDS } from '../shared/package-ids.ts';

export const world: Plugin.Object<{ readonly children: readonly string[] }> = {
  name: 'sea-finishing/world',
  inject: ['world', 'assets', 'pluginPrograms'],
  async apply(ctx, config) {
    const assets = ctx.assets;
    if (!assets) throw new Error('sea-finishing/world requires assets');
    const sceneGuid = assetGuid(PACKAGE_IDS.sceneData, 'scene/sea-fishing');
    const loaded = await assets.load(sceneGuid, 'scene');
    if (!loaded.ok) throw loaded.error;
    await ctx.effect(async function* () {
      const handle = loaded.value;
      yield () => assets.release(handle).unwrap();
      const root = assets.instantiate(handle, ctx.world).unwrap();
      yield () => worldDespawnScene(ctx.world, root).unwrap();
      const instance = worldGetSceneInstanceState(ctx.world, root).unwrap();
      yield ctx.provide('seaScene', {
        root,
        sceneGuid: guidText(sceneGuid),
        sceneSourceKey: instance.sceneSourceKey ?? '',
      });
      for (const guid of config.children) {
        const child = await mountPluginAsset(ctx, guid);
        if (!child.ok) throw child.error;
        yield joinPluginFiber(child.value);
      }
    });
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.world,
  build: () =>
    ok({
      'plugin/world': {
        kind: 'plugin',
        module: { specifier: './sea-world.pack.ts', export: 'world' },
        config: {
          children: [
            { $asset: guidText(assetGuid(PACKAGE_IDS.fp, 'plugin/fp')) },
            { $asset: guidText(assetGuid(PACKAGE_IDS.fp, 'plugin/fishing')) },
            { $asset: guidText(assetGuid(PACKAGE_IDS.sky, 'plugin/sky')) },
          ],
        },
      },
    }),
});