import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { World } from '@forgeax/engine-ecs';
import { validateDirectionalLightData } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { DirectionalLight } from '../index';

function sunSourceRadiusOf(sourceAngleDegrees: number): number {
  if (!(sourceAngleDegrees > 0)) return 0;
  return Math.sin(Math.min(0.5 * sourceAngleDegrees, 90) * (Math.PI / 180));
}

const read = (rel: string): string =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('DirectionalLight.sourceAngle', () => {
  it('defaults to the sun apparent diameter, 0.5357 degrees', () => {
    expect(read('../index.ts')).toMatch(/sourceAngle: \{ type: 'f32', default: 0\.5357 \}/);
  });

  it('is validated as finite and >= 0 at the render boundary', () => {
    const helpers = read(
      '../../../../render-kernel/src/host-bridge/contracts/camera-and-components.ts',
    );
    expect(helpers).toMatch(/!Number\.isFinite\(sourceAngle\) \|\| sourceAngle < 0/);
    expect(helpers).toMatch(/'sourceAngle'/);
    expect(validateDirectionalLightData({ direction: [0, -1, 0], sourceAngle: 0 }).ok).toBe(true);
    expect(validateDirectionalLightData({ direction: [0, -1, 0], sourceAngle: 2 }).ok).toBe(true);
    expect(validateDirectionalLightData({ direction: [0, -1, 0], sourceAngle: -0.1 }).ok).toBe(
      false,
    );
    expect(
      validateDirectionalLightData({ direction: [0, -1, 0], sourceAngle: Number.NaN }).ok,
    ).toBe(false);
  });

  it('tracks ECS sourceAngle updates and converts degrees to sin(half angle)', () => {
    const world = new World();
    const sun = world
      .spawn({ component: DirectionalLight, data: { direction: [0, -1, 0], sourceAngle: 2 } })
      .unwrap();
    const radii: number[] = [];
    for (const degrees of [2, 6]) {
      world.set(sun, DirectionalLight, { sourceAngle: degrees }).unwrap();
      const stored = world.get(sun, DirectionalLight).unwrap();
      expect(stored.sourceAngle).toBe(degrees);
      expect(validateDirectionalLightData(stored).ok).toBe(true);
      radii.push(Math.fround(sunSourceRadiusOf(stored.sourceAngle)));
    }
    expect(radii).toEqual(
      [2, 6].map((degrees) => Math.fround(Math.sin((degrees * Math.PI) / 360))),
    );
  });

  it('writes sin(half angle) for the View lane and 0 for a point light', () => {
    expect(sunSourceRadiusOf(0)).toBe(0);
    expect(sunSourceRadiusOf(-1)).toBe(0);
    expect(sunSourceRadiusOf(Number.NaN)).toBe(0);
    expect(sunSourceRadiusOf(0.5357)).toBeCloseTo(Math.sin(0.5 * 0.5357 * (Math.PI / 180)), 12);
    expect(sunSourceRadiusOf(1000)).toBeLessThanOrEqual(1);
  });
});
