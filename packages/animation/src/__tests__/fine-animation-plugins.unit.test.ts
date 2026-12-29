import { World } from '@forgeax/engine-ecs';
import { Context, readPluginDescriptor } from '@forgeax/engine-plugin/core';
import { MorphWeights } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { animationClipPlugin } from '../clip.js';
import { morphAnimationPlugin } from '../morph.js';
import { skeletalAnimationPlugin } from '../skeletal.js';
import { splineIkPlugin } from '../spline-ik.js';

describe('fine-grained animation sub-plugins', () => {
  it('exposes valid PluginDescriptor metadata and dependencies on every sub-plugin', () => {
    const entries = [
      { plugin: animationClipPlugin, id: 'forgeax.animation.clip' },
      { plugin: skeletalAnimationPlugin, id: 'forgeax.animation.skeletal' },
      {
        plugin: splineIkPlugin,
        id: 'forgeax.animation.spline-ik',
        dependsOn: ['forgeax.animation.skeletal'],
      },
      { plugin: morphAnimationPlugin, id: 'forgeax.animation.morph' },
    ];
    for (const entry of entries) {
      const desc = readPluginDescriptor(entry.plugin);
      expect(desc).toBeDefined();
      expect(desc?.id).toBe(entry.id);
      expect(desc?.realm).toBe('world');
      expect(desc?.origin).toBe('engine');
      expect(desc?.displayName.length).toBeGreaterThan(0);
      if (entry.dependsOn) expect(desc?.dependsOn).toEqual(entry.dependsOn);
    }
  });

  it('registers and disposes MorphWeights cleanly through morphAnimationPlugin', async () => {
    const world = new World();
    const ctx = new Context();
    ctx.provide('world', world);

    const fiber = await ctx.plugin(morphAnimationPlugin);
    expect(world.components.resolve(MorphWeights.name)).toBe(MorphWeights);
    await fiber.dispose();
    expect(world.components.resolve(MorphWeights.name)).toBeUndefined();
  });
});
