import { createRuntimePackPublication } from '@forgeax/engine-pack/runtime';
import { ok, type WaterSimulationRecipeAsset, type WaterZoneAsset } from '@forgeax/engine-types';
import { expect, it, vi } from 'vitest';
import { AssetRegistry } from '../../../assets-runtime/src/asset-registry';
import { createCatalogSource } from '../../../assets-runtime/src/catalog-source';
import { waterAssetDecoderContributions } from '../asset-decoder';

const waterSimulationRecipeContribution = waterAssetDecoderContributions.find(
  (entry) => entry.kind.kind === 'water-simulation-recipe',
);
const waterZoneContribution = waterAssetDecoderContributions.find(
  (entry) => entry.kind.kind === 'water-zone',
);
if (!waterSimulationRecipeContribution || !waterZoneContribution) {
  throw new Error('Missing expected Water asset decoder contributions');
}

const guid = '019ffa97-7000-7000-8000-000000000011';
const noise = '019ffa97-7000-7000-8000-000000000013';
const fftRecipe: WaterSimulationRecipeAsset = {
  kind: 'water-simulation-recipe',
  system: 'water-advanced',
  configurationVersion: 1,
  enabledFeatures: ['oceanPatch'],
  materialGuids: [],
  textureGuids: [noise],
  oceanPatchConfig: {
    algorithm: 'ocean-spectrum-fft/2',
    windAngleDegrees: 180,
    windSpeedMPerSec: 0.55,
    noiseTextureGuid: noise,
    fftResolution: 128,
    domainLengthM: 2.5,
    normalDomainSizeM: 1.5,
    gravityMPerSec2: 9.8,
    phillipsAmplitude: 0.0003,
    windAlignment: 0,
    timeScale: 2.5,
    slosh: 1,
    chopHack: 5,
    twiddle: 'positive',
    normalization: 'none',
    normalRtFormat: 'rgba16float',
    gridMesh: null,
  },
};

const zonePayload: WaterZoneAsset = {
  kind: 'water-zone',
  extentM: { spanXM: 256, spanZM: 256 },
  tileSizeM: 16,
  tessellationFactor: 4,
  lodScale: 1,
  waterInfo: {
    resolution: { widthPx: 256, heightPx: 256 },
    format: 'rgba16f',
    blurRadius: 1,
    localTessellation: false,
  },
};

it('resolves spectral FFT recipe texture dependencies during prepare', () => {
  const reference = vi.fn(() => ok(1));
  expect(
    waterSimulationRecipeContribution.decoder.prepare?.(fftRecipe, { reference } as never),
  ).toMatchObject({ ok: true });
  expect(reference).toHaveBeenCalledTimes(2);
  expect(reference).toHaveBeenNthCalledWith(1, noise, 'texture');
  expect(reference).toHaveBeenNthCalledWith(2, noise, 'texture');
});

it('rejects retired dispersive mode-projected-gravity recipes and gpuMesh zones', () => {
  const reference = vi.fn(() => ok(1));
  const dispersive = {
    ...fftRecipe,
    textureGuids: [],
    oceanPatchConfig: {
      algorithm: 'mode-projected-gravity/1',
      fftResolution: 32,
      domainLengthM: 16,
    },
  };
  expect(
    waterSimulationRecipeContribution.decoder.prepare?.(dispersive, { reference } as never),
  ).toMatchObject({ ok: false });
  expect(
    waterZoneContribution.decoder.validate?.({
      ...zonePayload,
      gpuMesh: { supersampling: 1, msaaSamples: 1, occlusion: 'disabled' },
    }),
  ).toMatchObject({ ok: false });
});

it('loads and republishes a WaterZone asset through a fresh real asset registry', async () => {
  const packageUrl = 'https://water.invalid/local.pack.json';
  const publication = createRuntimePackPublication({
    scopeId: 'asset-runtime',
    sourcePath: 'local-water.pack',
    sourceRevision: 'cold-1',
    packageUrl,
    pack: {
      assets: [{ guid, kind: 'water-zone', refs: [], artifacts: {}, payload: zonePayload }],
    },
  });
  for (let cold = 0; cold < 2; cold++) {
    const assets = new AssetRegistry();
    assets.installDecoder(waterZoneContribution.kind, waterZoneContribution.decoder);
    assets.setCatalogSource(
      createCatalogSource({
        entries: [
          {
            guid,
            kind: 'water-zone',
            packageUrl,
            sourcePath: 'local-water.pack',
            publication: publication.publication,
          },
        ],
        fetch: async () => new Response(JSON.stringify(publication.pack)),
      }),
    );
    try {
      const loaded = await assets.load(guid, waterZoneContribution.kind);
      expect(loaded.ok, loaded.ok ? '' : JSON.stringify(loaded.error)).toBe(true);
      const handle = loaded.unwrap();
      expect(assets.read(handle).unwrap()).toEqual(zonePayload);
      expect(assets.create(zonePayload).ok).toBe(true);
      expect(assets.source(handle).unwrap()?.publication?.sourceRevision).toBe('cold-1');
      assets.release(handle);
    } finally {
      assets.dispose();
    }
  }
});
