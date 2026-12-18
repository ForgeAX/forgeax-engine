import { materialContribution } from '@forgeax/engine-render';
import {
  type MaterialAsset,
  type SubsurfaceProfileAsset,
  subsurfaceProfileShape,
} from '@forgeax/engine-types';
import { describe, expect, it } from 'vitest';
import { AssetRegistry } from '../asset-registry.js';
import { createCatalogSource } from '../catalog-source.js';
import { subsurfaceProfileContribution } from '../loaders/contributions.js';
import { catalogPack } from './fixtures/catalog-pack';

const PROFILE_GUID = '01900000-0000-7000-8000-000000000801';
const MAT_A_GUID = '01900000-0000-7000-8000-000000000802';
const MAT_B_GUID = '01900000-0000-7000-8000-000000000803';
const PACKAGE_URL = 'https://subsurface.invalid/shared-profile.pack.json';

function makeSkinMaterial(baseColor: readonly [number, number, number, number]): MaterialAsset {
  return {
    kind: 'material',
    domain: 'surface',
    staticSwitches: { subsurfaceDiffusion: true },
    passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' } }],
    parameters: [
      { name: 'baseColor', type: 'vec4' },
      { name: 'profileShapeMm', type: 'vec3' },
      { name: 'scatterMask', type: 'f32' },
    ],
    values: {
      baseColor: [...baseColor],
      profileShapeMm: [3.67, 1.37, 0.68],
      scatterMask: 0.9,
    },
    subsurfaceProfile: PROFILE_GUID,
  };
}

describe('shared SubsurfaceProfileAsset runtime propagation', () => {
  it('propagates assets.update on a shared subsurface-profile asset to all dependent materials', async () => {
    const initialProfile: SubsurfaceProfileAsset = {
      kind: 'subsurface-profile',
      surfaceAlbedo: [0.9, 0.55, 0.45],
      meanFreePathMm: [2.4, 1.1, 0.5],
    };
    const matA = makeSkinMaterial([1, 0.85, 0.8, 1]);
    const matB = makeSkinMaterial([0.85, 0.72, 0.66, 1]);

    const published = catalogPack(
      [
        {
          guid: PROFILE_GUID,
          kind: 'subsurface-profile',
          payload: initialProfile,
          refs: [],
          artifacts: {},
        },
        { guid: MAT_A_GUID, kind: 'material', payload: matA, refs: [PROFILE_GUID], artifacts: {} },
        { guid: MAT_B_GUID, kind: 'material', payload: matB, refs: [PROFILE_GUID], artifacts: {} },
      ],
      {
        scopeId: 'sss-shared',
        sourcePath: 'skins.pack.ts',
        sourceRevision: 'v1',
        packageUrl: PACKAGE_URL,
      },
    );
    const packJson = JSON.stringify(published.pack);
    const fetcher: typeof fetch = async (input) => {
      if (String(input) === PACKAGE_URL) {
        return new Response(packJson, {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response('', { status: 404 });
    };

    const assets = new AssetRegistry({ scopeId: 'sss-shared' });
    assets.installDecoder(
      subsurfaceProfileContribution.kind,
      subsurfaceProfileContribution.decoder,
    );
    assets.installDecoder(materialContribution.kind, materialContribution.decoder);
    assets.setCatalogSource(createCatalogSource({ entries: published.rows }), fetcher);

    const profileHandle = (
      await assets.load(assets.parseGuid(PROFILE_GUID), subsurfaceProfileContribution.kind)
    ).unwrap();
    const matAHandle = (await assets.load(assets.parseGuid(MAT_A_GUID), 'material')).unwrap();
    const matBHandle = (await assets.load(assets.parseGuid(MAT_B_GUID), 'material')).unwrap();

    const expectedInitial = subsurfaceProfileShape(initialProfile);
    expect(expectedInitial).toBeDefined();
    expect(assets.read(matAHandle).unwrap().values?.profileShapeMm).toEqual(expectedInitial);
    expect(assets.read(matBHandle).unwrap().values?.profileShapeMm).toEqual(expectedInitial);

    const revABefore = assets.revision(matAHandle).unwrap();
    const revBBefore = assets.revision(matBHandle).unwrap();

    // Update the shared profile once — both dependent materials must update together!
    const nextMeanFreePathMm = [4.0, 2.0, 1.0] as const;
    assets.update(profileHandle, { meanFreePathMm: nextMeanFreePathMm }).unwrap();
    const expectedNext = subsurfaceProfileShape({
      ...initialProfile,
      meanFreePathMm: nextMeanFreePathMm,
    });
    expect(expectedNext).toBeDefined();

    expect(assets.read(matAHandle).unwrap().values?.profileShapeMm).toEqual(expectedNext);
    expect(assets.read(matBHandle).unwrap().values?.profileShapeMm).toEqual(expectedNext);
    expect(assets.revision(matAHandle).unwrap()).toBeGreaterThan(revABefore);
    expect(assets.revision(matBHandle).unwrap()).toBeGreaterThan(revBBefore);

    assets.dispose();
  });
});
