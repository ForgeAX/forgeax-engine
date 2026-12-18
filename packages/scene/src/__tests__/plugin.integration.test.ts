// @ts-expect-error The Vitest runtime provides Node's fs module; scene package declarations stay browser-safe.
import { readFileSync } from 'node:fs';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { describe, expect, it } from 'vitest';
import {
  ChildOf,
  GlobalTransform,
  sceneHierarchyPlugin,
  scenePlugin,
  Transform,
  WaterBodyInstance,
  WaterZoneInstance,
} from '../index';

describe('scenePlugin', () => {
  it('installs propagation without render or animation capabilities', async () => {
    const world = new World();
    const ctx = await createWorldContext(world, [scenePlugin()]);
    const root = world.spawn({ component: Transform, data: { pos: [4, 0, 0] } }).unwrap();
    const child = world
      .spawn(
        { component: Transform, data: { pos: [1, 0, 0] } },
        { component: ChildOf, data: { parent: root } },
      )
      .unwrap();
    world.update(1 / 60).unwrap();
    expect(world.get(child, GlobalTransform).unwrap().world[12]).toBeCloseTo(5);
    await ctx.fiber.dispose();
    expect(world.inspect().systems.some((system) => system.name === 'propagateTransforms')).toBe(
      false,
    );
  });

  it('registers water instance schemas for Scene-authored body and Zone bindings by default', async () => {
    const world = new World();
    const ctx = await createWorldContext(world, [scenePlugin()]);
    try {
      expect(world.components.resolve(WaterBodyInstance.name)).toBe(WaterBodyInstance);
      expect(world.components.resolve(WaterZoneInstance.name)).toBe(WaterZoneInstance);
      expect(WaterBodyInstance.fields.body.type).toBe('asset<water-body>');
      expect(WaterZoneInstance.fields.zone.type).toBe('asset<water-zone>');
    } finally {
      await ctx.fiber.dispose();
    }
  });

  it('isolates water component registration when using sceneHierarchyPlugin or water: false', async () => {
    for (const plugin of [sceneHierarchyPlugin(), scenePlugin({ water: false })]) {
      const world = new World();
      const ctx = await createWorldContext(world, [plugin]);
      try {
        expect(world.components.resolve(Transform.name)).toBe(Transform);
        expect(world.components.resolve(ChildOf.name)).toBe(ChildOf);
        expect(world.components.resolve(WaterBodyInstance.name)).toBeUndefined();
        expect(world.components.resolve(WaterZoneInstance.name)).toBeUndefined();

        const oldParent = world.spawn({ component: Transform, data: { pos: [10, 0, 0] } }).unwrap();
        const newParent = world.spawn({ component: Transform, data: { pos: [20, 0, 0] } }).unwrap();
        const mid = world
          .spawn(
            { component: Transform, data: { pos: [2, 0, 0] } },
            { component: ChildOf, data: { parent: oldParent } },
          )
          .unwrap();
        const leaf = world
          .spawn(
            { component: Transform, data: { pos: [3, 0, 0] } },
            { component: ChildOf, data: { parent: mid } },
          )
          .unwrap();
        world.update(1 / 60).unwrap();
        expect(world.get(leaf, GlobalTransform).unwrap().world[12]).toBeCloseTo(15);

        // Reparent mid to newParent and destroy oldParent in the same frame.
        world.set(mid, ChildOf, { parent: newParent }).unwrap();
        world.despawn(oldParent).unwrap();
        world.update(1 / 60).unwrap();
        expect(world.get(mid, GlobalTransform).unwrap().world[12]).toBeCloseTo(22);
        expect(world.get(leaf, GlobalTransform).unwrap().world[12]).toBeCloseTo(25);

        // Reuse the freed slot with a new root transform.
        const reused = world.spawn({ component: Transform, data: { pos: [-4, 0, 0] } }).unwrap();
        world.update(1 / 60).unwrap();
        expect(world.get(reused, GlobalTransform).unwrap().world[12]).toBeCloseTo(-4);
      } finally {
        await ctx.fiber.dispose();
      }
    }
  });

  it('keeps selectable hierarchy and path entrypoints free of water, debug, and navigation imports', () => {
    const collectClosure = (entryUrl: URL): string => {
      const visited = new Set<string>();
      const sources: string[] = [];
      const walk = (url: URL): void => {
        if (visited.has(url.href)) return;
        visited.add(url.href);
        const content = readFileSync(url, 'utf8');
        sources.push(content);
        for (const match of content.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
          walk(new URL(match[1] as string, url));
        }
      };
      walk(entryUrl);
      return sources.join('\n');
    };

    const hierarchyJs = collectClosure(new URL('../../dist/hierarchy.mjs', import.meta.url));
    expect(hierarchyJs).not.toContain('WaterBodyInstance');
    expect(hierarchyJs).not.toContain('WaterZoneInstance');
    expect(hierarchyJs).not.toContain('DebugLines');
    expect(hierarchyJs).not.toContain('sceneAssetContribution');
    expect(hierarchyJs).not.toContain('@forgeax/engine-navigation');

    const pathJs = collectClosure(new URL('../../dist/path/index.mjs', import.meta.url));
    expect(pathJs).not.toContain('@forgeax/engine-navigation');
    expect(pathJs).not.toContain('WaterBodyInstance');
    expect(pathJs).not.toContain('PathFollower');
  });
});
