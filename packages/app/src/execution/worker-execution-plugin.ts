import type { Plugin } from '@forgeax/engine-plugin/core';
import { definePlugin, type PluginDescriptor } from '@forgeax/engine-plugin/core';

export const BROWSER_APP_KERNEL_PLUGIN_ID = 'forgeax.app.browser-kernel';
export const WORKER_EXECUTION_PLUGIN_ID = 'forgeax.app.worker-execution';

const BROWSER_APP_KERNEL_DESCRIPTOR: PluginDescriptor = {
  id: BROWSER_APP_KERNEL_PLUGIN_ID,
  displayName: 'Browser App Kernel',
  realm: 'host',
  tier: 'kernel',
  capabilities: ['dom'],
  origin: 'engine',
  summary:
    'Thin browser App host kernel coordinating canvas sizing, configuration, and realm selection.',
};

const WORKER_EXECUTION_DESCRIPTOR: PluginDescriptor = {
  id: WORKER_EXECUTION_PLUGIN_ID,
  displayName: 'Worker Execution Kernel',
  realm: 'host',
  tier: 'kernel',
  capabilities: ['workers'],
  origin: 'engine',
  summary:
    'Optional Engine/Render/Task Worker execution orchestration with capability probing and frame credit.',
};

function makeBrowserAppKernelPlugin(): Plugin {
  return definePlugin(BROWSER_APP_KERNEL_DESCRIPTOR, {
    name: BROWSER_APP_KERNEL_PLUGIN_ID,
    apply() {},
  });
}

function makeWorkerExecutionPlugin(): Plugin {
  return definePlugin(WORKER_EXECUTION_DESCRIPTOR, {
    name: WORKER_EXECUTION_PLUGIN_ID,
    apply() {},
  });
}

/** Descriptor-bearing plugin marker for the thin browser App host kernel. */
export const browserAppKernelPlugin: () => Plugin = /*#__PURE__*/ definePlugin(
  BROWSER_APP_KERNEL_DESCRIPTOR,
  makeBrowserAppKernelPlugin,
);

/** Descriptor-bearing plugin marker for Worker-backed App execution orchestration. */
export const workerExecutionPlugin: () => Plugin = /*#__PURE__*/ definePlugin(
  WORKER_EXECUTION_DESCRIPTOR,
  makeWorkerExecutionPlugin,
);
