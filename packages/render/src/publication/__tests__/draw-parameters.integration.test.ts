import { World } from '@forgeax/engine-ecs';
import { expect, it, vi } from 'vitest';
import { MeshDrawParameters } from '../../components/mesh-draw-parameters';
import { worldRenderResources } from '../resource-scope';

it('reads optional world parameters into caller storage across edits, removal and reuse', () => {
  const world = new World();
  const scope = worldRenderResources(world);
  world.components.register(MeshDrawParameters).unwrap();
  const ordinary = world.spawn().unwrap();
  const owner = world.spawn({ component: MeshDrawParameters, data: { x: 1, extraW: -2 } }).unwrap();
  const scratch = new Array<number>(8);
  const held = scope.drawParameters?.(owner);
  expect(held).toEqual([1, 0, 0, 0, 0, 0, 0, -2]);
  const get = vi.spyOn(world, 'get');
  try {
    for (let frame = 1; frame <= 32; frame++) {
      world.set(owner, MeshDrawParameters, { x: frame, extraZ: frame + 0.5 }).unwrap();
      expect(scope.drawParameters?.(ordinary, scratch)).toBeUndefined();
      expect(scope.drawParameters?.(owner, scratch)).toBe(scratch);
      expect(scratch).toEqual([frame, 0, 0, 0, 0, 0, frame + 0.5, -2]);
    }
    expect(get).not.toHaveBeenCalled();
  } finally {
    get.mockRestore();
  }
  world.despawn(owner).unwrap();
  const replacement = world.spawn({ component: MeshDrawParameters, data: { y: 3 } }).unwrap();
  expect(scope.drawParameters?.(owner, scratch)).toBeUndefined();
  expect(scope.drawParameters?.(replacement, scratch)).toBe(scratch);
  expect(scratch).toEqual([0, 3, 0, 0, 0, 0, 0, 0]);
  expect(held).toEqual([1, 0, 0, 0, 0, 0, 0, -2]);
});
