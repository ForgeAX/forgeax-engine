import { World } from '@forgeax/engine-ecs';
import { describe, expect, it } from 'vitest';
import { DirectionalLight, VolumetricFog, VolumetricFogSamplingValue } from '../index';
import {
  createWorldInternalView,
  extractVolumeSnapshot,
  type Severity,
} from '../render-system-extract';
import { MAX_VOLUMETRIC_FOG_OWNERS, type VolumetricFogAuthoring } from '../volume/component';
import { extractVolumetricFog, volumetricFogImportance } from '../volume/extract';

const box = (x: number, half = 1): VolumetricFogAuthoring['bounds'] => ({
  min: [x - half, -half, -half],
  max: [x + half, half, half],
});

const owner = (light: number, x: number, half = 1): VolumetricFogAuthoring => ({
  light: light as VolumetricFogAuthoring['light'],
  bounds: box(x, half),
  extinction: [0.1, 0.1, 0.1],
  albedo: [0.8, 0.8, 0.8],
  emission: [0, 0, 0],
  anisotropy: 0,
  maxDistance: 100,
  sampling: 'uniform',
});

describe('VolumetricFog owner budget', () => {
  it('ranks boxes by radius over distance and scores a camera inside a box as one', () => {
    const eye = [0, 0, 0] as const;
    expect(volumetricFogImportance(box(0), eye)).toBe(1);
    expect(volumetricFogImportance(box(10), eye)).toBeGreaterThan(
      volumetricFogImportance(box(20), eye),
    );
    // A large far medium can outrank a small near one, as screen size does.
    expect(volumetricFogImportance(box(20, 8), eye)).toBeGreaterThan(
      volumetricFogImportance(box(10, 0.5), eye),
    );
  });

  it('integrates the most important owners over budget instead of none', () => {
    // Twelve lamps along +x and the camera at the origin: the farthest drops.
    const inputs = Array.from({ length: MAX_VOLUMETRIC_FOG_OWNERS + 1 }, (_, index) =>
      owner(1, 4 + index * 3),
    );
    const reversed = [...inputs].reverse();
    const result = extractVolumetricFog(reversed, [0, 0, 0]).unwrap();
    if (result.status !== 'available') throw new Error('over budget must stay available');
    expect(result.fogs).toHaveLength(MAX_VOLUMETRIC_FOG_OWNERS);
    // Kept owners stay in input order; the farthest (input 0 here) is skipped.
    expect(result.kept).toEqual(Array.from({ length: MAX_VOLUMETRIC_FOG_OWNERS }, (_, i) => i + 1));
    expect(result.fogs[0]).toBe(reversed[1]);
    expect(result.budget).toMatchObject({
      code: 'volume-owner-budget-exceeded',
      detail: {
        ownerCount: MAX_VOLUMETRIC_FOG_OWNERS + 1,
        budget: MAX_VOLUMETRIC_FOG_OWNERS,
        dropped: [0],
      },
    });
    expect(result.budget?.message).toContain('most important');
    // Without a camera the first owners in input order render.
    const unranked = extractVolumetricFog(reversed).unwrap();
    expect(unranked.status === 'available' && unranked.kept.at(-1)).toBe(
      MAX_VOLUMETRIC_FOG_OWNERS - 1,
    );
    // Within budget there is no warning.
    const within = extractVolumetricFog(inputs.slice(1), [0, 0, 0]).unwrap();
    expect(within.status === 'available' && within.budget).toBeUndefined();
  });

  it('still rejects an invalid owner atomically', () => {
    const inputs = Array.from({ length: MAX_VOLUMETRIC_FOG_OWNERS + 1 }, (_, index) =>
      owner(1, 4 + index * 3),
    );
    const invalid = [...inputs.slice(0, -1), { ...owner(1, 90), maxDistance: -1 }];
    const result = extractVolumetricFog(invalid, [0, 0, 0]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('volume-invalid-parameters');
  });

  it('routes one engine warning per entry into the over-budget state', () => {
    const world = new World();
    const light = world
      .spawn({ component: DirectionalLight, data: { direction: [0, -1, 0], intensity: 1 } })
      .unwrap();
    const spawn = (x: number) =>
      world
        .spawn({
          component: VolumetricFog,
          data: {
            light,
            boundsMin: box(x).min,
            boundsMax: box(x).max,
            extinction: [0.1, 0.1, 0.1],
            albedo: [0.8, 0.8, 0.8],
            emission: [0, 0, 0],
            maxDistance: 100,
            sampling: VolumetricFogSamplingValue.uniform,
          },
        })
        .unwrap();
    const owners = Array.from({ length: MAX_VOLUMETRIC_FOG_OWNERS }, (_, index) =>
      spawn(4 + index * 3),
    );
    const routed: { code: string; severity: (typeof Severity)[keyof typeof Severity] }[] = [];
    const internal = {
      ...createWorldInternalView(world),
      _routeError(error: { code: string }, context: { severity: 'error' | 'warning' }) {
        routed.push({ code: error.code, severity: context.severity });
      },
    } as unknown as ReturnType<typeof createWorldInternalView>;
    const eye = [0, 0, 0] as const;
    const extract = () => extractVolumeSnapshot(world, undefined, internal, eye);
    expect(extract()).toMatchObject({ status: 'available' });
    expect(routed).toEqual([]);
    const far = spawn(200);
    for (let frame = 0; frame < 3; frame++) {
      const volume = extract();
      expect(volume?.status).toBe('available');
      // Eleven integrated owners; the far one is the one left out.
      if (volume?.status !== 'available') throw new Error('over budget must stay available');
      const drawn = [volume, ...(volume.additional ?? [])].map(
        (member) => member.fog?.bounds.min[0],
      );
      expect(drawn).toHaveLength(MAX_VOLUMETRIC_FOG_OWNERS);
      expect(drawn).not.toContain(199);
    }
    expect(routed).toEqual([{ code: 'volume-owner-budget-exceeded', severity: 'warning' }]);
    world.despawn(far).unwrap();
    extract();
    // Entering the state again reports again.
    spawn(300);
    extract();
    extract();
    expect(routed).toHaveLength(2);
    expect(owners).toHaveLength(MAX_VOLUMETRIC_FOG_OWNERS);
  });
});
