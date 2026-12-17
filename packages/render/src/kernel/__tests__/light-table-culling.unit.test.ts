import type { KernelStandardLightInput } from '@forgeax/engine-render-kernel';
import { describe, expect, it } from 'vitest';
import { cullFinitePunctualLightsByFrustum } from '../kernel-render-host-helpers';

const view = (x: number) => new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -x, 0, 0, 1]);
const point = (id: number, x: number): KernelStandardLightInput => ({
  id,
  kind: 'point',
  position: [x, 0, 0],
  range: 0.1,
  color: [1, 1, 1],
  intensity: 1,
});
const projector: KernelStandardLightInput = {
  ...point(27, 0.4),
  kind: 'spot',
  range: 10,
  castShadow: true,
};
// Force the >8-light path. The first light is only visible in the first
// camera. The second constrained row is a cookie, with a different light ID.
const lights = [
  point(9, -0.7),
  point(11, 0),
  point(37, 0),
  point(63, 0),
  point(2, 0),
  point(7, 0.7),
  point(6, 0),
  projector,
  point(5, 0.7),
  point(99, 3),
];

describe('per-view culling of shared scene light tables', () => {
  it('keeps projector and modifier rows stable across the main and reflection frusta', () => {
    const indexed = new Set([27, 5]);
    const planes = new Float64Array(24);
    for (const offset of [0, 0.8, -0.8]) {
      const visible = cullFinitePunctualLightsByFrustum(lights, view(offset), planes, indexed);
      expect(visible[7]).toBe(projector);
      expect(visible[8]?.id).toBe(5);
      expect(visible).toHaveLength(9);
    }
  });

  it('only pins through the last bound row and clears the restriction for ordinary lights', () => {
    const planes = new Float64Array(24);
    const indexed = new Set([27]);
    const culled = cullFinitePunctualLightsByFrustum(lights, view(-0.8), planes, indexed);
    expect(culled).toEqual(lights.slice(0, 8));
    indexed.clear();
    const visible = cullFinitePunctualLightsByFrustum(lights, view(0.8), planes, indexed);
    expect(visible).toEqual(lights.slice(1, 9));
    expect(visible).toEqual(cullFinitePunctualLightsByFrustum(lights, view(0.8), planes));
  });
});
