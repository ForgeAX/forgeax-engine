import {
  DEFAULT_SKIN_PROFILE,
  resolveMaterialAsset,
  subsurfaceProfileShape,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { freezeRenderProfile, validateRenderProfile } from '../assembly/renderer-facade';
import { MaterialAuthoringContractError, Materials } from '../materials';
import { DEFAULT_STANDARD_PROFILE } from '../pipeline/standard-profile';

describe('ordinary Standard subsurface authoring', () => {
  it('keeps ordinary Standard materials inactive by default', () => {
    const material = Materials.standard({ baseColor: [1, 1, 1, 1] });
    expect(material.values?.profileShapeMm).toEqual([0, 0, 0]);
    expect(material.values?.scatterMask).toBe(0);
  });
  it.each([
    { profileShapeMm: [-1, 1, 1] as const },
    { profileShapeMm: [13, 1, 1] as const },
    { profileShapeMm: [NaN, 1, 1] as const },
    { scatterMask: -1 },
    { scatterMask: 2 },
    { scatterMask: NaN },
  ])('rejects invalid public values before publication: %j', (options) => {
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
  it('publishes the profile through ordinary values and parameter schema', () => {
    const material = Materials.standard({
      baseColor: [1, 0.6, 0.4, 1],
      profileShapeMm: [9, 6, 3],
      scatterMask: 0.5,
    });
    expect(material.values?.profileShapeMm).toEqual([9, 6, 3]);
    expect(material.values?.scatterMask).toBe(0.5);
    expect(material.parameters?.find((p) => p.name === 'profileShapeMm')?.type).toBe('vec3');
  });
});

it('admits and preserves the public subsurface quality selector', () => {
  for (const subsurfaceQuality of ['low', 'high'] as const) {
    const profile = {
      ...DEFAULT_STANDARD_PROFILE,
      renderPath: 'deferred' as const,
      subsurfaceQuality,
    };
    expect(validateRenderProfile(profile)).toBeUndefined();
    expect(freezeRenderProfile(profile).subsurfaceQuality).toBe(subsurfaceQuality);
  }
});

it('resolves an inherited profile into self-contained shader inputs', () => {
  const root = Materials.surface({
    shadingModel: 'subsurface-profile',
    baseColor: [1, 1, 1, 1],
    profile: 'skin',
  });
  const alternate = { ...DEFAULT_SKIN_PROFILE, meanFreePathMm: [1.5, 0.7, 0.3] as const };
  const materials = {
    root,
    skin: DEFAULT_SKIN_PROFILE,
    alternate,
    child: { kind: 'material', parent: 'root', subsurfaceProfile: 'alternate' } as const,
  };
  const inherited = resolveMaterialAsset('child', materials).unwrap().asset;
  expect(inherited.values?.profileShapeMm).toEqual(subsurfaceProfileShape(alternate));
  expect(inherited.subsurfaceProfile).toBeUndefined();
  expect(resolveMaterialAsset('published', { published: inherited }).unwrap().asset.values).toEqual(
    inherited.values,
  );
  expect(resolveMaterialAsset('root', { root }).ok).toBe(false);
  expect(
    resolveMaterialAsset('root', {
      ...materials,
      skin: { ...alternate, meanFreePathMm: [-1, 1, 1] },
    }).ok,
  ).toBe(false);
});
