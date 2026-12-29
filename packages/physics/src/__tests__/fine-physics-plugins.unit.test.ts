import { World } from '@forgeax/engine-ecs';
import { Context, readPluginDescriptor } from '@forgeax/engine-plugin/core';
import { describe, expect, it } from 'vitest';
import { physicsCharacterPlugin } from '../character.js';
import { CharacterController, Collider, RigidBody } from '../components.js';
import { physicsDebugPlugin } from '../debug.js';
import { Joint } from '../joint.js';
import { physicsJointsPlugin } from '../joints.js';
import { physicsQueryPlugin } from '../query.js';
import { physicsRigidBodyPlugin } from '../rigid-body.js';
import { PhysicsDebugLines } from '../simulation-control.js';

describe('fine-grained physics sub-plugins', () => {
  it('exposes valid PluginDescriptor metadata and dependencies on every sub-plugin', () => {
    const entries = [
      { plugin: physicsRigidBodyPlugin, id: 'forgeax.physics.rigid-body' },
      {
        plugin: physicsCharacterPlugin,
        id: 'forgeax.physics.character',
        dependsOn: ['forgeax.physics.rigid-body'],
      },
      {
        plugin: physicsJointsPlugin,
        id: 'forgeax.physics.joints',
        dependsOn: ['forgeax.physics.rigid-body'],
      },
      {
        plugin: physicsQueryPlugin,
        id: 'forgeax.physics.query',
        dependsOn: ['forgeax.physics.rigid-body'],
      },
      { plugin: physicsDebugPlugin, id: 'forgeax.physics.debug' },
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

  it('activates and disposes each sub-plugin cleanly in isolation', async () => {
    const world = new World();
    const ctx = new Context();
    ctx.provide('world', world);

    const rigidFiber = await ctx.plugin(physicsRigidBodyPlugin);
    expect(world.components.resolve(RigidBody.name)).toBe(RigidBody);
    expect(world.components.resolve(Collider.name)).toBe(Collider);
    expect(world.components.resolve(CharacterController.name)).toBeUndefined();
    expect(world.components.resolve(Joint.name)).toBeUndefined();

    const charFiber = await ctx.plugin(physicsCharacterPlugin);
    expect(world.components.resolve(CharacterController.name)).toBe(CharacterController);

    const jointFiber = await ctx.plugin(physicsJointsPlugin);
    expect(world.components.resolve(Joint.name)).toBe(Joint);

    const queryFiber = await ctx.plugin(physicsQueryPlugin);
    expect(typeof ctx.get('physicsQuery')?.createLayers).toBe('function');

    const debugFiber = await ctx.plugin(physicsDebugPlugin, { enabled: true });
    expect(world.getResource(PhysicsDebugLines).enabled).toBe(true);

    await debugFiber.dispose();
    expect(world.hasResource(PhysicsDebugLines)).toBe(false);
    await queryFiber.dispose();
    await jointFiber.dispose();
    expect(world.components.resolve(Joint.name)).toBeUndefined();
    await charFiber.dispose();
    expect(world.components.resolve(CharacterController.name)).toBeUndefined();
    await rigidFiber.dispose();
    expect(world.components.resolve(RigidBody.name)).toBeUndefined();
  });
});
