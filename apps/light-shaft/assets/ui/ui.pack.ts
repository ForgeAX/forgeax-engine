import type {} from '@forgeax/engine/app';
import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import { ok } from '@forgeax/engine/types';
import { uiAssetContribution } from '@forgeax/engine/ui';
import { PACKAGE_IDS, PLUGIN_KEYS, UI_REFS } from '../shared/asset-refs.ts';
import { createLightShaftHud } from './hud-controller.ts';

export const lightShaftUi: Plugin.Object<{ readonly hud: string }> = {
  name: 'light-shaft/ui',
  inject: ['assets', 'gameHost'],
  async apply(ctx, config) {
    const assets = ctx.get('assets') as unknown as AssetRegistry;
    const host = ctx.gameHost;
    if (!host) {
      throw new Error('light-shaft/ui requires GameHost');
    }
    await ctx.effect(async function* () {
      const lease = assets.installDecoder(uiAssetContribution.kind, uiAssetContribution.decoder);
      yield () => lease.dispose();

      const loaded = await assets.load(config.hud, uiAssetContribution.kind);
      if (!loaded.ok) throw loaded.error;
      yield () => assets.release(loaded.value).unwrap();

      const ui = await createLightShaftHud(assets.read(loaded.value).unwrap(), host);
      yield () => ui.dispose();
    }, 'light-shaft/ui');
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.uiPlugin,
  name: 'Light Shaft Showcase / UI Plugin',
  build: () =>
    ok({
      [PLUGIN_KEYS.frontendRoot]: {
        kind: 'plugin',
        module: { specifier: './ui.pack.ts', export: 'lightShaftUi' },
        config: {
          hud: { $asset: UI_REFS.hudGuidText },
        },
      },
    }),
});
