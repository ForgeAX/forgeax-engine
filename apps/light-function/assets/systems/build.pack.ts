import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import { ok } from '@forgeax/engine/types';
import { projectConfiguration } from '../project-configuration.ts';
import { PACKAGE_IDS, PLUGIN_KEYS } from '../shared/asset-refs.ts';

export const build: Plugin = {
  name: 'light-function-courtyard/build',
  async apply(ctx) {
    await ctx.plugin(projectConfiguration);
  },
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.build,
  name: 'Light Function Courtyard / Build',
  build: () =>
    ok({
      [PLUGIN_KEYS.buildRoot]: {
        kind: 'plugin',
        module: { specifier: './build.pack.ts', export: 'build' },
      },
    }),
});
