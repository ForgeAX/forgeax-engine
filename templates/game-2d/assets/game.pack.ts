import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { joinPluginFiber, mountPluginAsset, type Plugin } from '@forgeax/engine/plugin';
import { ok } from '@forgeax/engine/types';

/** Mounts physics, then the rules, the view and the test projection, in that order. */
export const game: Plugin.Object<{ readonly children: readonly string[] }> = {
  name: 'game-2d',
  inject: ['assets', 'pluginPrograms'],
  async apply(ctx, config) {
    const definitions = config.children.map(async (guid) => {
      await ctx.assets?.readPluginDefinition(guid).catch(() => undefined);
      return guid;
    });
    await ctx.effect(async function* () {
      for (const definition of definitions) {
        const result = await mountPluginAsset(ctx, await definition);
        if (!result.ok) throw result.error;
        yield joinPluginFiber(result.value);
      }
    });
  },
};

const packageId = definePackageId('019fb7ce-4000-7000-8000-000000000000');

export default definePack({
  schemaVersion: '2.0.0', plugins: true,
  packageId,
  build: () => ok({
    'plugin/engine': {
      kind: 'plugin',
      module: { specifier: './game.pack.ts', export: 'game' },
      config: {
        children: [
          { $asset: 'fcc2dd41-9b1a-543c-8d47-5a44b8eb5b0f' },
          { $asset: 'e22714c0-94be-5f2a-be73-9abe2b5e3a00' },
          { $asset: '64a735fd-1786-5c0e-82ae-d80790367d34' },
          { $asset: '9378a860-de90-5bfc-b489-91953bc1ed6a' },
        ],
      },
    },
    'plugin/rules': { kind: 'plugin', module: { specifier: './game/rules.ts', export: 'rulesPlugin' } },
    'plugin/view': { kind: 'plugin', module: { specifier: './game/view.ts', export: 'viewPlugin' } },
    'plugin/projection': { kind: 'plugin', module: { specifier: './game/projection.ts', export: 'projection' } },
  }),
});
