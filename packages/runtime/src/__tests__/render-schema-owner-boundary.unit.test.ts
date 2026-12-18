import { World } from '@forgeax/engine-ecs';
import { Camera } from '@forgeax/engine-render';
import { extractWorldToKernelFrame } from '@forgeax/engine-render/kernel';
import { Transform } from '@forgeax/engine-scene';
import { expect, it } from 'vitest';

it('extractWorldToKernelFrame operates cleanly on a fresh World with canonical schemas', () => {
  const world = new World();
  world.spawn({ component: Transform, data: {} }, { component: Camera, data: {} }).unwrap();
  const frame = extractWorldToKernelFrame(world, { width: 64, height: 64 });
  expect(frame.objects).toEqual([]);
  expect(frame.width).toBe(64);
});
