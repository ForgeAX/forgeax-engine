import { World } from '@forgeax/engine-ecs';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { extractWorldToKernelFrame } from '../../bridge/view-extract';
import { Camera, DirectionalLight, perspective } from '../../index';

function spawnTestCamera(world: World): void {
  world
    .spawn(
      { component: Transform, data: { pos: [0, 2, 5] } },
      {
        component: Camera,
        data: perspective({ fov: Math.PI / 3, aspect: 1, near: 0.1, far: 100 }),
      },
    )
    .unwrap();
}

describe('DirectionalLight + Transform ECS extraction', () => {
  it('preserves explicit direction when entity also carries an identity Transform', () => {
    const world = new World();
    spawnTestCamera(world);
    world
      .spawn(
        { component: Transform, data: { pos: [0, 10, 0] } },
        {
          component: DirectionalLight,
          data: { direction: Float32Array.of(-0.6, -0.8, 0), intensity: 3.0, castShadow: true },
        },
      )
      .unwrap();

    const frame = extractWorldToKernelFrame(world, { width: 64, height: 64 });
    const sun = frame.lights?.find((l) => l.kind === 'directional');
    expect(sun).toBeDefined();
    expect(sun?.direction?.[0]).toBeCloseTo(-0.6, 5);
    expect(sun?.direction?.[1]).toBeCloseTo(-0.8, 5);
    expect(sun?.direction?.[2]).toBeCloseTo(0, 5);
  });

  it('falls back to straight down [0, -1, 0] when direction is omitted on an identity Transform', () => {
    const world = new World();
    spawnTestCamera(world);
    world
      .spawn(
        { component: Transform, data: { pos: [0, 10, 0] } },
        { component: DirectionalLight, data: { intensity: 3.0, castShadow: true } },
      )
      .unwrap();

    const frame = extractWorldToKernelFrame(world, { width: 64, height: 64 });
    const sun = frame.lights?.find((l) => l.kind === 'directional');
    expect(sun?.direction).toEqual([0, -1, 0]);
  });

  it('derives world -Z forward when direction is omitted and Transform is rotated', () => {
    const world = new World();
    spawnTestCamera(world);
    const pitch = -Math.PI / 4;
    world
      .spawn(
        {
          component: Transform,
          data: { pos: [0, 10, 0], quat: [Math.sin(pitch * 0.5), 0, 0, Math.cos(pitch * 0.5)] },
        },
        { component: DirectionalLight, data: { intensity: 3.0, castShadow: true } },
      )
      .unwrap();

    const frame = extractWorldToKernelFrame(world, { width: 64, height: 64 });
    const sun = frame.lights?.find((l) => l.kind === 'directional');
    expect(sun?.direction?.[0]).toBeCloseTo(0, 5);
    expect(sun?.direction?.[1]).toBeCloseTo(-Math.SQRT1_2, 5);
    expect(sun?.direction?.[2]).toBeCloseTo(-Math.SQRT1_2, 5);
  });
});
