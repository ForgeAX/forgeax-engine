import { definePlugin } from '@forgeax/engine-plugin/core';

/** Native/WASM Blitz GPU UI capability descriptor plugin (WebGPU opt-in). */
export function uiBlitzPlugin() {
  return definePlugin(
    {
      id: 'forgeax:ui-blitz',
      displayName: 'UI Blitz (WebGPU)',
      realm: 'host',
      capabilities: ['webgpu'],
      origin: 'engine',
      summary: 'Declares the persistent Stylo/Blitz WebGPU UI backend.',
    },
    {
      name: 'ui-blitz',
      apply() {},
    },
  );
}
