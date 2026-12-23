import { World } from '@forgeax/engine-ecs';
import {
  Atmosphere,
  Camera,
  DEFAULT_STANDARD_PROFILE,
  DirectionalLight,
  Materials,
  ProjectedDecal,
  Skylight,
  SpotLight,
} from '@forgeax/engine-render';
import { Transform } from '@forgeax/engine-scene';
import { describe, expect, it } from 'vitest';
import { inspectForwardScreenShadowEligibility } from '../kernel-compat-inspection';
import { testAssets } from './helpers/runtime-assets';

function createBaseForwardWorld(): World {
  const world = new World();
  testAssets(world);
  world.spawn({ component: Camera }, { component: Transform, data: { pos: [0, 2, 6] } }).unwrap();
  world
    .spawn(
      { component: DirectionalLight, data: { intensity: 3, castShadow: true } },
      { component: Transform },
    )
    .unwrap();
  return world;
}

describe('inspectForwardScreenShadowEligibility', () => {
  it('yields automatic Route A when active ProjectedDecals are present so Route B pre-lighting decals run', () => {
    const world = createBaseForwardWorld();
    const assets = testAssets(world);
    try {
      const decalMat = assets.create(Materials.decal({ baseColor: [1, 0, 1, 1] })).unwrap();
      world
        .spawn(
          {
            component: ProjectedDecal,
            data: { material: decalMat, opacity: 0.9 },
          },
          { component: Transform },
        )
        .unwrap();

      const autoResult = inspectForwardScreenShadowEligibility(
        world,
        { ...DEFAULT_STANDARD_PROFILE, renderPath: 'forward', forwardPrepass: true },
        true,
      );
      expect(autoResult.eligible).toBe(false);
      expect(autoResult.reason).toBe('coverage');

      // Explicit opt-in to 'screen' retains Route A; post-opaque decal fallback handles decals.
      const explicitResult = inspectForwardScreenShadowEligibility(
        world,
        {
          ...DEFAULT_STANDARD_PROFILE,
          renderPath: 'forward',
          forwardPrepass: true,
          forwardDirectionalShadowReceiver: 'screen',
        },
        true,
      );
      expect(explicitResult.eligible).toBe(true);
    } finally {
      assets.dispose();
    }
  });

  it('disallows dedicated rgba8unorm FSS receiver for physical-atmosphere cubemap-only IBL while keeping r8unorm sun-only eligible', () => {
    const world = createBaseForwardWorld();
    const assets = testAssets(world);
    try {
      world.spawn({ component: Atmosphere }, { component: Transform }).unwrap();
      world
        .spawn({ component: Skylight, data: { intensity: 1 } }, { component: Transform })
        .unwrap();

      const sunOnlyResult = inspectForwardScreenShadowEligibility(
        world,
        { ...DEFAULT_STANDARD_PROFILE, renderPath: 'forward', forwardPrepass: true },
        true,
      );
      // Sun-only r8unorm sceneReceiver can sample texture_cube, but inline AO (rgba8unorm dedicated receiver) cannot.
      expect(sunOnlyResult.eligible).toBe(true);
      expect(sunOnlyResult.inlineAoPossible).toBe(false);

      // Adding a shadow-casting local light requires rgba8unorm dedicated receiver -> must yield.
      world
        .spawn(
          { component: SpotLight, data: { intensity: 10, range: 12, castShadow: true } },
          { component: Transform, data: { pos: [0, 3, 0] } },
        )
        .unwrap();
      const withSpotResult = inspectForwardScreenShadowEligibility(
        world,
        { ...DEFAULT_STANDARD_PROFILE, renderPath: 'forward', forwardPrepass: true },
        true,
      );
      expect(withSpotResult.eligible).toBe(false);
      expect(withSpotResult.reason).toBe('coverage');
    } finally {
      assets.dispose();
    }
  });

  it('keeps inline AO eligible when Skylight provides an explicit equirect (2D PMREM)', () => {
    const world = createBaseForwardWorld();
    const assets = testAssets(world);
    try {
      const equirect = assets
        .create({
          kind: 'equirect',
          width: 4,
          height: 2,
          format: 'rgba16float',
          colorSpace: 'linear',
          data: new Uint8Array(4 * 2 * 8),
        })
        .unwrap();
      world.spawn({ component: Atmosphere }, { component: Transform }).unwrap();
      world
        .spawn({ component: Skylight, data: { intensity: 1, equirect } }, { component: Transform })
        .unwrap();

      const result = inspectForwardScreenShadowEligibility(
        world,
        { ...DEFAULT_STANDARD_PROFILE, renderPath: 'forward', forwardPrepass: true },
        true,
      );
      expect(result.eligible).toBe(true);
      expect(result.inlineAoPossible).toBe(true);
    } finally {
      assets.dispose();
    }
  });
});
