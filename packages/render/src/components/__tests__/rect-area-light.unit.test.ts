import { World } from '@forgeax/engine-ecs';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { computeInvRangeSquared, validateRectAreaLightData } from '../light-helpers';
import { RectAreaLight } from '../rect-area-light';

describe('RectAreaLight contract', () => {
  it('preserves authored extents, color, intensity, and unlimited default range in ECS', () => {
    const world = new World();
    const entity = world
      .spawn(
        { component: Transform, data: { pos: [1, 2, 3] } },
        { component: RectAreaLight, data: { width: 4, height: 2, intensity: 3 } },
      )
      .unwrap();
    const stored = world.get(entity, RectAreaLight).unwrap();
    expect(stored.width).toBe(4);
    expect(stored.height).toBe(2);
    expect(stored.intensity).toBe(3);
    expect(Array.from(stored.color)).toEqual([1, 1, 1]);
    expect(stored.range).toBe(Infinity);
    expect(computeInvRangeSquared(stored.range)).toBe(0);
    expect(validateRectAreaLightData(stored).ok).toBe(true);
  });

  it('validates positive finite dimensions and rejects invalid emitter bounds', () => {
    expect(validateRectAreaLightData({ width: 2, height: 2, range: 20 }).ok).toBe(true);
    expect(validateRectAreaLightData({ width: 0, height: 2 }).ok).toBe(false);
    expect(validateRectAreaLightData({ width: 2, height: -1 }).ok).toBe(false);
    expect(validateRectAreaLightData({ width: Number.POSITIVE_INFINITY, height: 2 }).ok).toBe(
      false,
    );
    expect(validateRectAreaLightData({ intensity: -0.5 }).ok).toBe(false);
    expect(validateRectAreaLightData({ range: Number.NaN }).ok).toBe(false);
  });
});
