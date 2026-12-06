import { World } from '@forgeax/engine-ecs';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { extractWorldViewToKernel } from '../../kernel/ecs-extract';
import { Camera, perspective } from '../camera';
import { DirectionalLight } from '../directional-light';
import {
  computeInvRangeSquared,
  resolvePunctualShadowFarPlane,
  validateDirectionalLightData,
  validateSpotLightData,
} from '../light-helpers';
import { PointLight } from '../point-light';
import { PointLightShadow } from '../point-light-shadow';
import { RectAreaLight } from '../rect-area-light';
import { SpotLight } from '../spot-light';

describe('punctual light defaults', () => {
  it('keeps bare light shadows off and admits only explicit per-light requests', () => {
    const world = new World();
    world
      .spawn(
        { component: Transform, data: {} },
        {
          component: Camera,
          data: perspective({ fov: 1, aspect: 1 }),
        },
      )
      .unwrap();
    const sun = world
      .spawn({ component: DirectionalLight, data: { direction: [0.2, -1, 0.1] } })
      .unwrap();
    const spot = world
      .spawn(
        { component: Transform, data: {} },
        {
          component: SpotLight,
          data: { direction: [0, -1, 0] },
        },
      )
      .unwrap();
    world.spawn({ component: Transform, data: {} }, { component: PointLight, data: {} }).unwrap();
    world.update(0).unwrap();
    const extract = () => extractWorldViewToKernel(world, { width: 64, height: 64 }).lights;
    const off = extract();
    expect(validateDirectionalLightData({ direction: [0, -1, 0], mapSize: 0 }).ok).toBe(true);
    expect(validateSpotLightData({ direction: [0, -1, 0], mapSize: 0 }).ok).toBe(true);
    expect(world.get(sun, DirectionalLight).unwrap().castShadow).toBe(false);
    expect(world.get(spot, SpotLight).unwrap().castShadow).toBe(false);
    expect(off.find((light) => light.kind === 'directional')?.castShadow).toBe(false);
    expect(off.find((light) => light.kind === 'spot')?.castShadow).toBeUndefined();
    expect(off.find((light) => light.kind === 'point')?.castShadow).toBeUndefined();

    world.set(sun, DirectionalLight, { castShadow: true }).unwrap();
    world.set(spot, SpotLight, { castShadow: true }).unwrap();
    const on = extract();
    expect(on.find((light) => light.kind === 'directional')?.castShadow).toBe(true);
    expect(on.find((light) => light.kind === 'spot')?.castShadow).toBe(true);

    world.set(sun, DirectionalLight, { castShadow: false }).unwrap();
    world.set(spot, SpotLight, { castShadow: false }).unwrap();
    const disabled = extract();
    expect(disabled.find((light) => light.kind === 'directional')?.castShadow).toBe(false);
    expect(disabled.find((light) => light.kind === 'spot')?.castShadow).toBeUndefined();
  });

  it('transports no cutoff and a full-falloff 60-degree spot through actual extraction', () => {
    const world = new World();
    const point = world
      .spawn({ component: Transform, data: {} }, { component: PointLight, data: {} })
      .unwrap();
    const spot = world
      .spawn(
        { component: Transform, data: {} },
        { component: SpotLight, data: { direction: [0, -1, 0] } },
      )
      .unwrap();
    world.update(0).unwrap();
    expect(world.get(point, PointLight).unwrap().range).toBe(Infinity);
    expect(validateSpotLightData(world.get(spot, SpotLight).unwrap()).ok).toBe(true);
    const lights = extractWorldViewToKernel(world, { width: 64, height: 64 }).lights;
    const extractedPoint = lights.find((light) => light.kind === 'point');
    const extractedSpot = lights.find((light) => light.kind === 'spot');
    expect(extractedPoint?.range).toBeGreaterThanOrEqual(1e9);
    expect(extractedSpot?.range).toBeGreaterThanOrEqual(1e9);
    expect(extractedSpot?.innerConeCos).toBeCloseTo(1, 6);
    expect(extractedSpot?.outerConeCos).toBeCloseTo(0.5, 6);
    expect(computeInvRangeSquared(Infinity)).toBe(0);
    expect(computeInvRangeSquared(10)).toBe(0.01);
  });

  it.each([
    [Infinity, undefined, 500],
    [Infinity, 150, 150],
    [120, 50, 120],
    [20, 500, 20],
  ])('uses light range %s or unlimited fallback %s for both shadow projections', (range, fallback, expected) => {
    const world = new World();
    const shadow = fallback === undefined ? {} : { farPlane: fallback };
    world
      .spawn(
        { component: Transform, data: {} },
        { component: PointLight, data: { range } },
        { component: PointLightShadow, data: shadow },
      )
      .unwrap();
    world
      .spawn(
        { component: Transform, data: {} },
        {
          component: SpotLight,
          data: { direction: [0, 0, -1], range, castShadow: true, ...shadow },
        },
      )
      .unwrap();
    world.update(0).unwrap();
    const lights = extractWorldViewToKernel(world, { width: 64, height: 64 }).lights;
    const point = lights.find((light) => light.kind === 'point');
    const spot = lights.find((light) => light.kind === 'spot');
    if (point === undefined || spot === undefined) throw new Error('Missing shadow projection');
    expect(point.shadowNear).toBe(0.5);
    expect(spot.shadowNear).toBe(0.5);
    expect(point.shadowDistance).toBe(expected);
    expect(spot.shadowDistance).toBe(expected);
    expect(resolvePunctualShadowFarPlane(range, 0.5, fallback ?? 500).unwrap()).toBe(expected);
  });

  it.each([0.1, 0.5])('rejects a finite shadow range %s at or inside the near plane', (range) => {
    expect(resolvePunctualShadowFarPlane(range, 0.5, 500).ok).toBe(false);
    expect(validateSpotLightData({ direction: [0, -1, 0], range, castShadow: true }).ok).toBe(
      false,
    );
    expect(validateSpotLightData({ direction: [0, -1, 0], range, castShadow: false }).ok).toBe(
      true,
    );
  });

  it('defaults RectAreaLight to a 10 x 10 emitter without a distance cutoff', () => {
    const world = new World();
    const area = world
      .spawn({ component: Transform, data: {} }, { component: RectAreaLight, data: {} })
      .unwrap();
    world.update(0).unwrap();
    const stored = world.get(area, RectAreaLight).unwrap();
    expect(stored.width).toBe(10);
    expect(stored.height).toBe(10);
    expect(stored.range).toBe(Infinity);
    expect(computeInvRangeSquared(stored.range)).toBe(0);
  });

  it.each([true, false])('validates cone geometry independently of castShadow=%s', (castShadow) => {
    const data = { direction: [0, -1, 0], castShadow };
    expect(validateSpotLightData({ ...data, innerConeDeg: 30, outerConeDeg: 30 }).ok).toBe(true);
    expect(validateSpotLightData({ ...data, innerConeDeg: 0, outerConeDeg: 60 }).ok).toBe(true);
    // The default inner angle admits any authored outer angle on its own.
    expect(validateSpotLightData({ ...data, outerConeDeg: 20 }).ok).toBe(true);
    for (const [innerConeDeg, outerConeDeg] of [
      [31, 30],
      [-1, 30],
      [NaN, 30],
      [0, NaN],
      [0, 0],
      [0, 91],
    ]) {
      expect(validateSpotLightData({ ...data, innerConeDeg, outerConeDeg }).ok).toBe(false);
    }
    expect(validateSpotLightData({ ...data, range: -1 }).ok).toBe(false);
  });
});
