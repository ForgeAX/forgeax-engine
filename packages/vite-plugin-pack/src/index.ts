export type {
  AssetHostRefreshPolicy,
  PluginPack,
  PluginPackDdcOptions,
  PluginPackOptions,
  PluginPackProgress,
  PluginPackSourceProgress,
} from './plugin-contract.js';
export { pluginPack, reloadAssetHost } from './plugin-pack.js';

import { definePlugin, type Plugin } from '@forgeax/engine-plugin/core';

/** Descriptor plugin identifying the Vite asset-pack build plugin. */
export function vitePackPlugin(): Plugin {
  return definePlugin(
    {
      id: 'forgeax.vite-plugin-pack',
      displayName: 'Vite Pack Plugin',
      realm: 'host',
      capabilities: ['native-fs'],
      origin: 'engine',
      summary: 'Build-time Vite plugin serving and cooking ForgeAX asset packs.',
    },
    {
      name: 'vite-plugin-pack',
      apply() {
        // Installed into Vite config via pluginPack().
      },
    },
  );
}
