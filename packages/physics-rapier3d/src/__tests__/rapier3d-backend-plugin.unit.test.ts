import { readPluginDescriptor } from '@forgeax/engine-plugin/core';
import { describe, expect, it } from 'vitest';
import { rapier3dBackendPlugin } from '../backend.js';
import defaultPlugin from '../plugin.js';

describe('rapier3dBackendPlugin', () => {
  it('exposes valid fallbackGroup/priority descriptor and matches default export', () => {
    expect(defaultPlugin).toBe(rapier3dBackendPlugin);
    const desc = readPluginDescriptor(rapier3dBackendPlugin);
    expect(desc).toMatchObject({
      id: 'forgeax.physics.rapier3d',
      realm: 'world',
      fallbackGroup: 'physics-backend',
      priority: 100,
      origin: 'engine',
    });
    expect(desc?.displayName.length).toBeGreaterThan(0);
  });
});
