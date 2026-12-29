import type { Asset, AssetRef } from '@forgeax/engine-types';
import { expect, it } from 'vitest';
import { registerWaterAssetExtensions } from '../../../water/src/asset-registration.js';
import { validateAssetReferences } from '../prepare-payload.js';

registerWaterAssetExtensions();

const recipeGuid = '019ffa97-7000-7000-8000-000000000011';
const noiseGuid = '019ffa97-7000-7000-8000-000000000012';
const bodyGuid = '019ffa97-7000-7000-8000-000000000013';
const recipe: Asset = {
  kind: 'water-simulation-recipe',
  system: 'water-advanced',
  configurationVersion: 1,
  enabledFeatures: ['oceanPatch'],
  materialGuids: [],
  textureGuids: [noiseGuid],
  oceanPatchConfig: {
    algorithm: 'ocean-spectrum-fft/2',
    noiseTextureGuid: noiseGuid,
    fftResolution: 64,
    domainLengthM: 2.5,
    normalDomainSizeM: 1.5,
    gravityMPerSec2: 9.8,
    phillipsAmplitude: 3.0,
    windAngleDegrees: 180,
    windSpeedMPerSec: 0.55,
    windAlignment: 1,
    timeScale: 2.5,
    slosh: 0,
    chopHack: 0,
    twiddle: 'positive',
    normalization: 'none',
    normalRtFormat: 'rgba16float',
    gridMesh: null,
  },
};

it('resolves the ocean spectrum noise through the water-advanced recipe texture closure', () => {
  const references: readonly AssetRef[] = [{ guid: noiseGuid }];
  expect(
    validateAssetReferences(recipe, recipeGuid, references, (guid) =>
      guid === noiseGuid ? 'texture' : undefined,
    ),
  ).toBeUndefined();
});

it('rejects a missing or wrong-kind ordinary texture edge for the ocean spectrum noise', () => {
  expect(
    validateAssetReferences(recipe, recipeGuid, [], (guid) =>
      guid === noiseGuid ? 'texture' : undefined,
    ),
  ).toMatchObject({
    code: 'asset-parse-failed',
    detail: { dependencyGuid: noiseGuid, actualKind: 'missing-ref-edge' },
  });
  expect(
    validateAssetReferences(recipe, recipeGuid, [{ guid: noiseGuid }], () => 'material'),
  ).toMatchObject({
    code: 'asset-parse-failed',
    detail: { dependencyGuid: noiseGuid, expectedKind: 'texture', actualKind: 'material' },
  });
});

it('requires declared reference edges for riverBakeConfig.sourceBodyGuid and oceanPatchConfig.noiseTextureGuid', () => {
  const combined: Asset = {
    ...recipe,
    enabledFeatures: ['riverBake', 'oceanPatch'],
    textureGuids: [],
    riverBakeConfig: {
      sourceBodyGuid: bodyGuid,
      outputSourceKey: 'texture/river-bake',
      bakeExtentM: [16, 16],
      queryFootprint: [
        [-8, -8],
        [8, -8],
        [8, 8],
        [-8, 8],
      ],
    },
  };
  const references: readonly AssetRef[] = [{ guid: bodyGuid }, { guid: noiseGuid }];
  const resolveKind = (guid: string) =>
    guid === bodyGuid ? 'water-body' : guid === noiseGuid ? 'texture' : undefined;
  expect(validateAssetReferences(combined, recipeGuid, references, resolveKind)).toBeUndefined();
  expect(
    validateAssetReferences(combined, recipeGuid, [{ guid: noiseGuid }], resolveKind),
  ).toMatchObject({
    code: 'asset-parse-failed',
    detail: {
      dependencyGuid: bodyGuid,
      expectedKind: 'water-body',
      actualKind: 'missing-ref-edge',
    },
  });
  expect(
    validateAssetReferences(combined, recipeGuid, [{ guid: bodyGuid }], resolveKind),
  ).toMatchObject({
    code: 'asset-parse-failed',
    detail: { dependencyGuid: noiseGuid, expectedKind: 'texture', actualKind: 'missing-ref-edge' },
  });
});
