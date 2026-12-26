import { definePack } from '@forgeax/engine/pack/source';
import { mountPluginAsset, type Plugin } from '@forgeax/engine/plugin';
import { ok } from '@forgeax/engine/types';

import { assetGuid, guidText } from './shared/asset-refs.ts';
import { PACKAGE_IDS } from './shared/package-ids.ts';

export const game: Plugin.Object<{ readonly children: readonly string[] }> = {
  name: 'sea-finishing',
  inject: ['assets', 'pluginPrograms'],
  async apply(ctx, config) {
    await ctx.effect(async function* () {
      for (const guid of config.children) {
        const result = await mountPluginAsset(ctx, guid);
        if (!result.ok) throw result.error;
        yield result.value.dispose;
      }
    });
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.game,
  build: () =>
    ok({
      'plugin/build': {
        kind: 'plugin', module: { specifier: './game-build.ts', export: 'build' },
        config: { cameraConfigPath: 'configs/fp_camera_config.json' },
      },
      'plugin/engine': {
        kind: 'plugin',
        module: { specifier: './game.pack.ts', export: 'game' },
        config: {
          children: [{ $asset: guidText(assetGuid(PACKAGE_IDS.world, 'plugin/world')) }],
        },
      },
    }),
});
