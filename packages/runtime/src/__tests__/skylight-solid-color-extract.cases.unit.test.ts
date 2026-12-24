import { World } from '@forgeax/engine-ecs';
import { Skylight } from '@forgeax/engine-render';
import { extractWorldViewToKernel } from '@forgeax/engine-render/kernel';
import { describe, expect, it } from 'vitest';

describe('Skylight solid-color ambient extract', () => {
  it('Skylight with no equirect yields white default skyColor and intensity 1', () => {
    const world = new World();
    world.spawn({ component: Skylight, data: {} }).unwrap();
    const view = extractWorldViewToKernel(world, { width: 64, height: 64 });
    expect(view.skylight).toBeDefined();
    expect(view.skylight?.intensity).toBe(1);
    expect(Array.from(view.skylight?.skyColor ?? [])).toEqual([1, 1, 1]);
  });

  it('Skylight color + intensity flow through to extracted view verbatim', () => {
    const world = new World();
    world
      .spawn({ component: Skylight, data: { color: [0.25, 0.5, 0.75], intensity: 2.5 } })
      .unwrap();
    const view = extractWorldViewToKernel(world, { width: 64, height: 64 });
    expect(view.skylight?.intensity).toBeCloseTo(2.5, 5);
    expect(view.skylight?.skyColor[0]).toBeCloseTo(0.25, 5);
    expect(view.skylight?.skyColor[1]).toBeCloseTo(0.5, 5);
    expect(view.skylight?.skyColor[2]).toBeCloseTo(0.75, 5);
  });
});
