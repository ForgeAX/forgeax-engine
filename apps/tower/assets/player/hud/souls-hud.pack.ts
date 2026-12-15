import { definePack } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { KIT_PACKAGE_IDS } from '../contracts/package-guids.ts';
import {
  SOULS_HUD_PLUGIN_GUID,
  SOULS_HUD_PLUGIN_SOURCE_KEY,
  SOULS_HUD_UI_GUID,
  type SoulsHudPluginConfig,
  type SoulsHudRuntimeOptions,
  type SoulsHudService,
  createSoulsHudRuntime,
  soulsHudPlugin,
} from './souls-hud-plugin.ts';

export {
  SOULS_HUD_PLUGIN_GUID,
  SOULS_HUD_PLUGIN_SOURCE_KEY,
  SOULS_HUD_UI_GUID,
  type SoulsHudPluginConfig,
  type SoulsHudRuntimeOptions,
  type SoulsHudService,
  createSoulsHudRuntime,
  soulsHudPlugin,
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: KIT_PACKAGE_IDS.hud,
  name: 'Souls Greatsword Player / HUD',
  build: () =>
    ok({
      [SOULS_HUD_PLUGIN_SOURCE_KEY]: {
        kind: 'plugin',
        module: { specifier: './souls-hud.pack.ts', export: 'soulsHudPlugin' },
        config: {
          layer: 40,
          uiGuid: SOULS_HUD_UI_GUID,
        },
      },
    }),
});
