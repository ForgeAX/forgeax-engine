import { World } from '@forgeax/engine-ecs';
import { Materials } from '@forgeax/engine-render-kernel';
import { assertMaterialAsset, isDeepFrozenJson } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { extractWorldViewToKernel } from '../bridge/view-extract';
import { DirectionalLight, DirectionalShadowFilterValue } from '../components/index';

describe('Mobile material and view inputs', () => {
  it('shares the Standard definition while keeping two Base Color instances independent and flat', () => {
    const a = Materials.standard({
      baseColor: [1, 0, 0, 1],
      roughness: 0.1,
      baseColorTexture: 'portrait-a',
    });
    const b = Materials.standard({
      baseColorTexture: 'portrait-b',
      baseColor: [0, 0, 1, 1],
      roughness: 0.8,
    });
    expect(a).not.toBe(b);
    expect(a.parameters).toBeDefined();
    expect(a.passes).toBeDefined();
    expect(a.parameters).toBe(b.parameters);
    expect(a.passes).toBe(b.passes);
    expect(isDeepFrozenJson(a.parameters ?? [])).toBe(true);
    expect(isDeepFrozenJson(a.passes ?? [])).toBe(true);
    expect(a.values).not.toBe(b.values);
    expect(a.values).toMatchObject({ baseColorTexture: 'portrait-a', roughness: 0.1 });
    expect(b.values).toMatchObject({ baseColorTexture: 'portrait-b', roughness: 0.8 });
    expect(a.values?.baseColor).not.toBe(b.values?.baseColor);
    expect(Object.keys(a)).toEqual([
      'kind',
      'domain',
      'colorSpace',
      'passes',
      'parameters',
      'values',
    ]);
    const serialized = JSON.parse(JSON.stringify(a));
    assertMaterialAsset(serialized);
    expect(serialized).toStrictEqual(a);
  });

  it('separates static roles and keeps explicit per-instance state out of shared definitions', () => {
    const options = { baseColor: [1, 1, 1, 1] as const, baseColorTexture: 'a' };
    const base = Materials.standard(options);
    const normal = Materials.standard({ ...options, normalTexture: 'normal' });
    expect(normal.parameters).not.toBe(base.parameters);
    expect(normal.parameters?.some((p) => p.name === 'normalTexture')).toBe(true);
    expect(base.parameters?.some((p) => p.name === 'normalTexture')).toBe(false);
    const skin = Materials.standard({ ...options, skinned: true });
    expect(skin.passes?.[0].program.module).toBe('forgeax::pbr-skin');
    expect(skin.passes).not.toBe(base.passes);
    const switches = { clearcoat: true };
    const coat = Materials.standard({ ...options, staticSwitches: switches, clearcoat: 0 });
    const wet = Materials.standard({
      ...options,
      clearcoat: 0.7,
      staticSwitches: { clearcoat: true },
    });
    expect(wet.passes).toBe(coat.passes);
    expect(wet.parameters).toBe(coat.parameters);
    expect(wet.values?.clearcoat).toBe(0.7);
    const bare = Materials.standard({
      ...options,
      clearcoat: 0.7,
      staticSwitches: { clearcoat: false },
    });
    expect(bare.passes).not.toBe(coat.passes);
    const state = { cullMode: 'none' as const };
    const override = Materials.standard({ ...options, renderState: state, queue: 2800 });
    expect(override.parameters).toBe(base.parameters);
    expect(override.passes).not.toBe(base.passes);
    expect(override.passes?.[0].program).toBe(base.passes?.[0].program);
    expect(override.passes?.[0].renderState).toMatchObject({ cullMode: 'none', queue: 2800 });
    expect(base.passes?.[0].renderState?.cullMode).toBeUndefined();
    expect(Object.isFrozen(state)).toBe(false);
    expect(Object.isFrozen(switches)).toBe(false);
    expect(Materials.standard(options).passes).toBe(base.passes);
    expect(() => Materials.standard({ ...options, normalScale: [1, Number.NaN] })).toThrow();
  });

  it('resolves an omitted filter per view without replacing any authored filter', () => {
    const world = new World();
    const sun = world
      .spawn({
        component: DirectionalLight,
        data: { direction: [0, -1, 0], castShadow: true, cascadeBlend: 0.35 },
      })
      .unwrap();
    world.update(0).unwrap();
    const mobile = () =>
      extractWorldViewToKernel(world, {
        width: 960,
        height: 540,
        defaultDirectionalShadowFilter: 'pcfMobile3',
      }).lights[0];
    expect(mobile()?.shadowFilter).toBe(8);
    expect(mobile()?.cascadeBlend).toBeCloseTo(0.35);
    expect(
      extractWorldViewToKernel(world, { width: 960, height: 540 }).lights[0]?.shadowFilter,
    ).toBe(6);
    for (const shadowFilter of Object.values(DirectionalShadowFilterValue)) {
      world.set(sun, DirectionalLight, { shadowFilter }).unwrap();
      expect(mobile()?.shadowFilter).toBe(shadowFilter);
    }
    world.set(sun, DirectionalLight, { castShadow: false }).unwrap();
    expect(mobile()?.castShadow).toBe(false);
  });
});
