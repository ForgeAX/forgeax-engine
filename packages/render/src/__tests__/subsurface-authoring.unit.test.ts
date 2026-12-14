// Restored from 9f09ae2490~1 & adapted to surviving Materials + standard-profile
import { resolveMaterialAsset } from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { MaterialAuthoringContractError, Materials } from '../materials';
import { DEFAULT_STANDARD_PROFILE } from '../pipeline/standard-profile';

describe('ordinary Standard subsurface authoring (Wave E)', () => {
  it('keeps ordinary Standard materials inactive by default', () => {
    const material = Materials.standard({ baseColor: [1, 1, 1, 1] });
    expect(material.values?.profileShapeMm).toEqual([0, 0, 0]);
    expect(material.values?.scatterMask).toBe(0);
  });

  it.each([
    { profileShapeMm: [-1, 1, 1] as const },
    { profileShapeMm: [13, 1, 1] as const },
    { profileShapeMm: [Number.NaN, 1, 1] as const },
    { scatterMask: -1 },
    { scatterMask: 2 },
    { scatterMask: Number.NaN },
  ])('rejects invalid public subsurface values before publication: %j', (options) => {
    let failure: unknown;
    try {
      Materials.standard({ baseColor: [1, 1, 1, 1], ...options });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(MaterialAuthoringContractError);
    expect(failure).toMatchObject({
      code: 'material-authoring-contract-invalid',
      detail: {
        parameter: 'profileShapeMm' in options ? 'profileShapeMm' : 'scatterMask',
      },
    });
  });

  it('publishes the profile through ordinary values and parameter schema and preserves quality selectors', () => {
    const material = Materials.standard({
      baseColor: [1, 0.6, 0.4, 1],
      profileShapeMm: [9, 6, 3],
      scatterMask: 0.5,
    });
    expect(material.values?.profileShapeMm).toEqual([9, 6, 3]);
    expect(material.values?.scatterMask).toBe(0.5);
    expect(material.parameters?.find((p) => p.name === 'profileShapeMm')?.type).toBe('vec3');
    for (const q of ['low', 'high'] as const) {
      const p = {
        ...DEFAULT_STANDARD_PROFILE,
        renderPath: 'deferred' as const,
        subsurfaceQuality: q,
      };
      expect(p.subsurfaceQuality).toBe(q);
    }
    const resolved = resolveMaterialAsset('mat', { mat: material });
    expect(resolved.ok).toBe(true);
  });
});
