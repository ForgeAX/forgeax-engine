import {
  isDirectionalShadowCaster,
  resolveEffectiveShadowTileDim,
} from '@forgeax/engine-shader/kernel-frame';
import { describe, expect, it } from 'vitest';
import {
  type RenderQualityGroups,
  resolveRenderQualityBudgets,
} from '../host-bridge/contracts/quality.js';
import { KernelRenderHostBase } from '../host-bridge/host-base.js';
import { buildDirectionalLightKernelInput as directional } from '../host-bridge/scene-helpers.js';

import { LIGHT_RECORD_WORDS, SCENE_DELTA_HEADER_BYTES, SceneDeltaWriter } from '../scene-delta.js';

const low: RenderQualityGroups = {
  resolution: 'low',
  shading: 'low',
  shadows: 'low',
  ambientOcclusion: 'low',
  globalIllumination: 'low',
  reflections: 'low',
  textures: 'low',
  volumetrics: 'low',
};

class BudgetHost extends KernelRenderHostBase {
  static resolve(shadows: RenderQualityGroups['shadows'], limit?: number) {
    const host = Object.create(BudgetHost.prototype) as BudgetHost;
    host.qualityBudgets = resolveRenderQualityBudgets(
      { ...low, shadows },
      limit === undefined ? undefined : { shadowCascades: limit },
    );
    return host.applyQualityShadowBudgets.bind(host);
  }
}
describe('directional shadow budget', () => {
  it('keeps zero-cascade suns out of primary selection, allocation and packed shadow slots', () => {
    const sun = directional(1, { castShadow: true, cascadeCount: 1, mapSize: 512 });
    const zero = { ...sun, id: 2, cascadeCount: 0, shadowMapSize: 2048 };
    const local = { ...sun, id: 3, kind: 'spot' as const, cascadeCount: 0 };
    const lights = [zero, sun, local];
    const bytes = new SceneDeltaWriter().reset(1, 0).setLights(lights).finish();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const slots = lights.map((_, i) => {
      const bits = view.getUint32(
        SCENE_DELTA_HEADER_BYTES + 8 + i * LIGHT_RECORD_WORDS * 4 + 4,
        true,
      );
      return [(bits >>> 8) & 1, (bits >>> 16) & 255];
    });
    expect(slots).toEqual([
      [0, 0],
      [1, 1],
      [1, 2],
    ]);
    expect(lights.findIndex(isDirectionalShadowCaster)).toBe(1);
    expect(resolveEffectiveShadowTileDim(lights, 1024, false)).toBe(512);
  });
  it('caps requested cascades without enabling casting or changing the source', () => {
    const sun = directional(1, { castShadow: true, cascadeCount: 4 });
    const off = directional(2, { castShadow: false, cascadeCount: 4 });
    const zero = directional(3, { castShadow: true, cascadeCount: 0 });
    const lights = [sun, off, zero];
    const resolved = BudgetHost.resolve('low')(lights);
    expect(resolved[0]).toMatchObject({ castShadow: true, cascadeCount: 1, shadowMapSize: 512 });
    expect(resolved[1]).toBe(off);
    expect(resolved[2]).toMatchObject({ castShadow: false, cascadeCount: 0 });
    expect(BudgetHost.resolve('medium')(lights)[0]?.cascadeCount).toBe(2);
    expect(BudgetHost.resolve('high')(lights)[0]?.cascadeCount).toBe(4);
    expect(sun.cascadeCount).toBe(4);
  });
  it('drops all light shadow maps for off while keeping illumination, authored data and disabled ceilings', () => {
    const sun = directional(1, {
      castShadow: true,
      intensity: 3,
      cascadeCount: 4,
      contactShadowLength: 0.8,
    });
    const lights = [sun, { ...sun, kind: 'spot' as const }, { ...sun, kind: 'point' as const }];
    const off = BudgetHost.resolve('off')(lights);
    for (const light of off) expect(light).toMatchObject({ castShadow: false, intensity: 3 });
    expect(off[0]).toMatchObject({ cascadeCount: 0, contactShadowLength: 0 });
    expect(lights.every((l) => l.castShadow)).toBe(true);
    expect(
      resolveRenderQualityBudgets(
        { ...low, shadows: 'off' },
        { shadowMapSize: 1024, shadowCascades: 2 },
      ),
    ).toMatchObject({ shadowMapSize: 0, shadowCascades: 0 });
    expect(BudgetHost.resolve('low')(lights)[0]).toMatchObject({
      castShadow: true,
      cascadeCount: 1,
      contactShadowLength: 0.8,
    });
  });
  it('lets a zero project limit veto even implicit cascades without dropping sunlight or spot shadows', () => {
    const sun = directional(1, { castShadow: true, intensity: 2 });
    const spot = { ...sun, kind: 'spot' as const };
    const [light, local] = BudgetHost.resolve('low', 0)([sun, { ...spot, castShadow: true }]);
    expect(light).toMatchObject({ intensity: 2, castShadow: false, cascadeCount: 0 });
    expect(local).toMatchObject({ castShadow: true, cascadeCount: 1 });
    expect(() => BudgetHost.resolve('low', -1)).toThrow();
  });
});
