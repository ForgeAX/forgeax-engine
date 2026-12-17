import { World } from '@forgeax/engine-ecs';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { extractWorldViewToKernel } from '../../kernel/ecs-extract';
import { Camera, orthographic, perspective } from '../camera';
import {
  DirectionalLight,
  DirectionalShadowFilterValue,
  directionalShadowQualityFromF32,
} from '../directional-light';

describe('Camera and directional shadow defaults', () => {
  it.each([
    perspective({ fov: 1, aspect: 1 }),
    orthographic({ left: -1, right: 1, bottom: -1, top: 1 }),
  ])('derives camera clipping from the component schema', (camera) => {
    expect(camera.near).toBe(0.1);
    expect(camera.far).toBe(2000);
  });

  it.each([
    [2000, undefined, 200],
    [1100, undefined, 200],
    [50, undefined, 50],
    [2000, 600, 600],
    [2000, 95, 95],
    [50, 95, 50],
  ])('fits directional shadow distance to camera far %s capped by shadow distance %s', (far, shadowDistance, expected) => {
    const world = new World();
    world
      .spawn(
        { component: Camera, data: perspective({ fov: 1, aspect: 1, far }) },
        { component: Transform, data: {} },
      )
      .unwrap();
    const sun = world
      .spawn({
        component: DirectionalLight,
        data: {
          direction: [0.2, -1, 0.1],
          castShadow: true,
          cascadeCount: 3,
          ...(shadowDistance === undefined ? {} : { shadowDistance }),
        },
      })
      .unwrap();
    world.update(0).unwrap();
    const light = world.get(sun, DirectionalLight).unwrap();
    expect(DirectionalLight.fields.cascadeCount.default).toBe(3);
    expect(light.splitLambda).toBe(0.5);
    expect(light.mapSize).toBe(2048);
    expect(light.shadowFilter).toBe(DirectionalShadowFilterValue.pcfVogel);
    const view = extractWorldViewToKernel(world, { width: 64, height: 64 });
    const extracted = view.lights.find((entry) => entry.kind === 'directional');
    expect(extracted?.castShadow).toBe(true);
    expect(extracted?.cascadeCount).toBe(3);
    expect(extracted?.splitLambda).toBe(0.5);
    expect(Math.min(far, extracted?.shadowDistance ?? 0)).toBe(expected);
  });

  it('distinguishes pcfVogel and pcf5 shadow filter quality contracts', () => {
    expect(directionalShadowQualityFromF32(DirectionalShadowFilterValue.pcfVogel)).toEqual({
      kind: 'pcf-vogel',
    });
    expect(directionalShadowQualityFromF32(DirectionalShadowFilterValue.pcf5)).toEqual({
      kind: 'pcf',
      kernel: 5,
    });
  });
});
