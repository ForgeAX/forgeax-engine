import type {} from '@forgeax/engine/app';
import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import { ok } from '@forgeax/engine/types';
import { uiAssetContribution } from '@forgeax/engine/ui';
import { PACKAGE_IDS, PLUGIN_KEYS, UI_REFS } from '../shared/asset-refs.ts';
import { createCourtyardHud } from './hud-controller.ts';

export const courtyardUi: Plugin.Object<{ readonly hud: string }> = {
  name: 'light-function-courtyard/ui',
  inject: ['assets', 'gameHost'],
  async apply(ctx, config) {
    const assets = ctx.get('assets') as unknown as AssetRegistry;
    const host = ctx.gameHost;
    if (!host) {
      throw new Error('light-function-courtyard/ui requires GameHost');
    }
    await ctx.effect(async function* () {
      const canvas = host.canvas;
      if (canvas !== undefined && 'setAttribute' in canvas) {
        // Keep the full CSS viewport while bounding the demo's pixel workload.
        for (const [attribute, value] of [
          ['data-forgeax-render-width-limit', '1920'],
          ['data-forgeax-render-height-limit', '1080'],
        ] as const) {
          if (canvas.hasAttribute(attribute)) continue;
          canvas.setAttribute(attribute, value);
          yield () => {
            if (canvas.getAttribute(attribute) === value) canvas.removeAttribute(attribute);
          };
        }
      }
      const lease = assets.installDecoder(uiAssetContribution.kind, uiAssetContribution.decoder);
      yield () => lease.dispose();

      const loaded = await assets.load(config.hud, uiAssetContribution.kind);
      if (!loaded.ok) throw loaded.error;
      yield () => assets.release(loaded.value).unwrap();

      const ui = await createCourtyardHud(assets.read(loaded.value).unwrap(), host);
      yield () => ui.dispose();
    }, 'light-function-courtyard/ui');
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.uiPlugin,
  name: 'Light Function Courtyard / UI Plugin',
  build: () =>
    ok({
      [PLUGIN_KEYS.frontendRoot]: {
        kind: 'plugin',
        module: { specifier: './ui.pack.ts', export: 'courtyardUi' },
        config: {
          hud: { $asset: UI_REFS.hudGuidText },
        },
      },
    }),
});
