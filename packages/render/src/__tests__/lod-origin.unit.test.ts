import { mat4 } from '@forgeax/engine-math';
import { describe, expect, it } from 'vitest';
import {
  projectedHeightForBounds,
  projectedHeightForCandidate,
} from '../gpu-driven/batch-topology';
import { selectLod } from '../scene/visibility/lod-selector';
import { equivalentOriginProjectionCases } from './lod-projection-harness';

describe('ordinary mesh LOD origin invariance', () => {
  it('keeps coverage and selected LOD for equal world bounds after local translation, rotation and scale', () => {
    for (const pair of equivalentOriginProjectionCases()) {
      const height = (item: typeof pair.baseline) =>
        projectedHeightForCandidate(
          {
            snapshot: { localAabb: item.aabb, transform: { world: item.world } },
          } as Parameters<typeof projectedHeightForCandidate>[0],
          item.camera,
        );
      const baseline = height(pair.baseline);
      const shifted = height(pair.shifted);
      expect(baseline).toBeGreaterThan(0.3);
      expect(shifted).toBeCloseTo(baseline, 6);
      const level = (projectedHeight: number) =>
        selectLod({
          levels: [{ screenSize: 0.3 }, { screenSize: 0.08 }],
          projectedHeight,
          previousLevel: 0,
          hysteresis: 0.08,
          ready: [true, true, true],
          historyValid: false,
        }).level;
      expect(level(baseline)).toBe(0);
      expect(level(shifted)).toBe(0);
    }
  });
});

describe('Instances LOD reference', () => {
  // A 25 m tree bound, a 37 degree camera and the conifer chain [0.8, 0.09]:
  // the levels switch at about 102 m and 910 m.
  const aabb = Float32Array.of(-4, 0, -4, 4, 25, 4);
  const camera = {
    position: [0, 2, 0] as [number, number, number],
    projection: 'perspective' as const,
    fov: (37 * Math.PI) / 180,
    orthoTop: 1,
    orthoBottom: -1,
  };
  const level = (projectedHeight: number) =>
    selectLod({
      levels: [{ screenSize: 0.8 }, { screenSize: 0.09 }],
      projectedHeight,
      previousLevel: 0,
      hysteresis: 0,
      ready: [true, true, true],
      historyValid: false,
    }).level;
  const composed = (root: Float32Array, x: number, z: number, scale = 1) => {
    const instance = mat4.fromTranslation(mat4.create(), [x, 0, z]);
    mat4.multiply(instance, instance, mat4.fromScaling(mat4.create(), [scale, scale, scale]));
    return mat4.multiply(mat4.create(), root, instance);
  };

  it('selects each instance from its composed root * instance matrix, not the root', () => {
    const root = mat4.fromTranslation(mat4.create(), [5, 0, -5]);
    const rootOnly = level(projectedHeightForBounds(aabb, root, camera));
    const levels = [
      [0, 20],
      [0, -120],
      [0, -1000],
      [300, 0],
    ].map(([x, z]) =>
      level(projectedHeightForBounds(aabb, composed(root, x ?? 0, z ?? 0), camera)),
    );
    expect(rootOnly).toBe(0);
    expect(levels).toEqual([0, 1, 2, 1]);
    // Instance scale enlarges the bound as well as the distance it is seen at.
    expect(level(projectedHeightForBounds(aabb, composed(root, 0, -1000, 6), camera))).toBe(1);
  });

  it('reselects every instance from the moving camera without a re-split', () => {
    const root = mat4.fromTranslation(mat4.create(), [0, 0, 0]);
    const far = composed(root, 0, -1000);
    expect(level(projectedHeightForBounds(aabb, far, camera))).toBe(2);
    const near = { ...camera, position: [0, 2, -960] as [number, number, number] };
    expect(level(projectedHeightForBounds(aabb, far, near))).toBe(0);
  });
});
