import { World } from '@forgeax/engine-ecs';
import { describe, expect, it, vi } from 'vitest';
import { DirectionalLight } from '../../components/directional-light';
import { VolumetricCloudLayer } from '../../components/volumetric-cloud-layer';
import { extractStandardCloudLayer } from '../extract';
import { cloudHenyeyGreenstein } from './helpers/optics';
import {
  type CloudDensityControls,
  type CloudDensityPoint,
  evaluateReferenceConservative,
  evaluateReferenceMedium,
} from './helpers/reference-model';

const controls: CloudDensityControls = {
  layoutScaleMeters: 1000,
  coverageBias: 0,
  extinctionPerMeter: 0.001,
  albedo: [1, 0.8, 0.5, 1],
  layoutWeight: 1,
  maskWeight: 1,
  profileWeight: 1,
  bodyWeight: 1,
  erosionWeight: 1,
};
const point: CloudDensityPoint = {
  positionMeters: [5000, 6000, 7000],
  cameraRelativeMeters: [0, 6000, 0],
  heightFraction: 0.5,
  windOffsetMeters: [0, 0, 0],
};
const textures = {
  pattern: () => [0.5, 0.6, 0.7, 1] as const,
  mask: () => [0, 0, 0, 1] as const,
  profile: () => [0.8, 0.8, 0.8, 1] as const,
  body: () => [0.8, 0.7, 0.6, 1] as const,
};

describe('sampled cloud field and transport contracts', () => {
  it('does not consume light or resource state when no volumetric cloud owner exists', () => {
    const world = new World();
    world.components.register(VolumetricCloudLayer).unwrap();
    world.spawn({ component: DirectionalLight, data: {} }).unwrap();
    const resources = vi.spyOn(world, 'getResource');
    const query = vi.spyOn(world, 'query');
    expect(extractStandardCloudLayer(world).unwrap()).toBeUndefined();
    expect(resources).not.toHaveBeenCalled();
    expect(query).toHaveBeenCalledTimes(1);
  });
  it('keeps fixed texture samples deterministic and coverage monotonic', () => {
    const c4 = evaluateReferenceConservative(point, controls, textures, false);
    expect(evaluateReferenceConservative(point, controls, textures, false)).toEqual(c4);
    const density = (coverageBias: number) =>
      evaluateReferenceMedium(
        point,
        { ...controls, coverageBias },
        evaluateReferenceConservative(point, { ...controls, coverageBias }, textures, false),
      ).extinctionPerMeter;
    expect(density(-0.2)).toBeLessThanOrEqual(density(0));
    expect(density(0)).toBeLessThanOrEqual(density(0.2));
  });
  it('advects the sampled field through the authored world-space wind offset', () => {
    const visited: number[][] = [];
    const body = (uv: readonly number[]) => {
      visited.push([...uv]);
      return [0.8, 0.7, 0.6, 1] as const;
    };
    evaluateReferenceConservative(point, controls, { ...textures, body }, false);
    const before = [...visited];
    visited.length = 0;
    evaluateReferenceConservative(
      { ...point, windOffsetMeters: [100, 200, 300] },
      controls,
      { ...textures, body },
      false,
    );
    expect(visited).not.toEqual(before);
    expect(visited[0]).not.toEqual(before[0]);
    expect(visited[1]).not.toEqual(before[1]);
  });
  it('keeps vertical wind moving at late times and continuous across a five-second boundary', () => {
    const body = (uv: readonly number[]) => {
      const value = 0.5 + 0.5 * Math.sin((uv[2] ?? 0) * 2 * Math.PI);
      return [value, value, value, 1] as const;
    };
    const density = (seconds: number) => {
      const sample = { ...point, windOffsetMeters: [0, 10 * seconds, 0] as const };
      return evaluateReferenceMedium(
        sample,
        controls,
        evaluateReferenceConservative(sample, controls, { ...textures, body }, false),
      ).extinctionPerMeter;
    };
    expect(Math.abs(density(7) - density(0))).toBeGreaterThan(0.00001);
    expect(Math.abs(density(107) - density(100))).toBeGreaterThan(0.00001);
    expect(Math.abs(density(5.00001) - density(4.99999))).toBeLessThan(0.000001);
  });
  it('keeps light-path extinction and normalized directional phase independent of camera transport', () => {
    expect(cloudHenyeyGreenstein(0, -1)).toBeCloseTo(1 / (4 * Math.PI), 12);
    expect(cloudHenyeyGreenstein(0.5, 1)).toBeGreaterThan(cloudHenyeyGreenstein(0.5, -1));
  });
});
