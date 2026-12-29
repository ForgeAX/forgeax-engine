import { definePlugin, type Plugin, type PluginDescriptor } from '@forgeax/engine-plugin/core';

export const ASSETS_RUNTIME_KERNEL_PLUGIN_ID = 'forgeax.kernel.assets-runtime';

const ASSETS_RUNTIME_KERNEL_DESCRIPTOR: PluginDescriptor = {
  id: ASSETS_RUNTIME_KERNEL_PLUGIN_ID,
  displayName: 'Assets Runtime & GUID Registry',
  realm: 'shared',
  tier: 'kernel',
  origin: 'engine',
  summary:
    'L0 kernel-level plugin descriptor for the GUID-indexed AssetRegistry, loaders, and catalog publication fence.',
};

function makeAssetsRuntimeKernelPlugin(): Plugin {
  return definePlugin(ASSETS_RUNTIME_KERNEL_DESCRIPTOR, {
    name: ASSETS_RUNTIME_KERNEL_PLUGIN_ID,
    apply() {},
  });
}

/** Descriptor-bearing L0 kernel-level plugin marker for `@forgeax/engine-assets-runtime`. */
export const assetsRuntimeKernelPlugin: () => Plugin = /*#__PURE__*/ definePlugin(
  ASSETS_RUNTIME_KERNEL_DESCRIPTOR,
  makeAssetsRuntimeKernelPlugin,
);
