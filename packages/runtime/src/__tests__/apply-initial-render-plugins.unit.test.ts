import { definePlugin } from '@forgeax/engine-plugin/core';
import {
  DEFAULT_BROWSER_TARGET_CAPABILITIES,
  mountRenderPluginsSync,
  RenderPluginSlotRegistry,
} from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { applyInitialRenderPlugins } from '../kernel-compat-helpers.js';

describe('applyInitialRenderPlugins', () => {
  it('skips plugins already installed synchronously by KernelRenderHost.create', async () => {
    const slots = new RenderPluginSlotRegistry();
    let applyCount = 0;
    const probe = definePlugin(
      {
        id: 'forgeax.test.no-double-mount',
        displayName: 'No Double Mount Probe',
        realm: 'render',
        tier: 'domain',
        origin: 'engine',
        capabilities: ['webgpu'],
      },
      {
        name: 'forgeax.test.no-double-mount',
        apply() {
          applyCount += 1;
        },
      },
    );
    mountRenderPluginsSync(slots, [probe], DEFAULT_BROWSER_TARGET_CAPABILITIES);
    expect(applyCount).toBe(1);
    expect(slots.hasPlugin('forgeax.test.no-double-mount')).toBe(true);

    await applyInitialRenderPlugins(slots, {
      renderPlugins: [probe],
      targetCapabilities: DEFAULT_BROWSER_TARGET_CAPABILITIES,
    });
    expect(applyCount).toBe(1);
    slots.dispose();
  });
});
