import { definePlugin, type Plugin, type PluginDescriptor } from '@forgeax/engine-plugin/core';

export const RUNTIME_KERNEL_PLUGIN_ID = 'forgeax.kernel.runtime';

const RUNTIME_KERNEL_DESCRIPTOR: PluginDescriptor = {
  id: RUNTIME_KERNEL_PLUGIN_ID,
  displayName: 'Runtime Scheduler & Realm Bus',
  realm: 'shared',
  tier: 'kernel',
  origin: 'engine',
  summary:
    'L0 kernel-level plugin descriptor for the shared runtime scheduler, renderer factory, and realm publication bus.',
};

function makeRuntimeKernelPlugin(): Plugin {
  return definePlugin(RUNTIME_KERNEL_DESCRIPTOR, {
    name: RUNTIME_KERNEL_PLUGIN_ID,
    apply() {},
  });
}

/** Descriptor-bearing L0 kernel-level plugin marker for `@forgeax/engine-runtime`. */
export const runtimeKernelPlugin: () => Plugin = /*#__PURE__*/ definePlugin(
  RUNTIME_KERNEL_DESCRIPTOR,
  makeRuntimeKernelPlugin,
);
