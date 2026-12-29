import { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { Materials } from '@forgeax/engine-render-kernel';
import { terrainSampleHeight, terrainWeightsFromSlopeHeight } from '@forgeax/engine-terrain';
import { installTerrainAssetHooks, terrainContribution } from '@forgeax/engine-terrain/assets';
import { describe, expect, it } from 'vitest';
import { installDefaultAssetDecoders } from '../asset-contributions.js';

describe('default runtime asset decoders decouple Terrain cooker', () => {
  it('requires terrainAssetPlugin() / terrainContribution before creating runtime Terrain assets', () => {
    const assets = new AssetRegistry();
    installDefaultAssetDecoders(assets);
    try {
      const grass = assets
        .create(Materials.standard({ baseColor: [0.18, 0.45, 0.14, 1], roughness: 0.85 }))
        .unwrap();
      const missing = assets.create({
        kind: 'terrain',
        columns: 2,
        rows: 2,
        subsectionVertices: 2,
        spacing: 2,
        heights: new Float32Array([0, 0, 0, 0]),
        weights: new Float32Array([1, 1, 1, 1]),
        layers: [{ material: grass, blend: 'weight', period: 8 }],
      });
      expect(missing.ok).toBe(false);
    } finally {
      assets.dispose();
    }
  });

  it('creates a runtime Terrain asset once terrainContribution and its hooks are installed', () => {
    const assets = new AssetRegistry();
    installTerrainAssetHooks();
    installDefaultAssetDecoders(assets);
    assets.installDecoder(terrainContribution.kind, terrainContribution.decoder);
    try {
      const grass = assets
        .create(Materials.standard({ baseColor: [0.18, 0.45, 0.14, 1], roughness: 0.85 }))
        .unwrap();
      const rock = assets
        .create(Materials.standard({ baseColor: [0.35, 0.32, 0.3, 1], roughness: 0.92 }))
        .unwrap();
      const columns = 5;
      const rows = 5;
      const spacing = 2;
      const heights = new Float32Array(columns * rows);
      for (let z = 0; z < rows; z++) {
        for (let x = 0; x < columns; x++) heights[z * columns + x] = z * 2.5;
      }
      const weights = terrainWeightsFromSlopeHeight({
        columns,
        rows,
        spacing,
        heights,
        rules: [
          { maxHeight: 4, heightBlend: 1 },
          { minHeight: 4, heightBlend: 1 },
        ],
      }).unwrap();
      const handle = assets
        .create({
          kind: 'terrain',
          columns,
          rows,
          subsectionVertices: 2,
          spacing,
          heights,
          weights,
          layers: [
            { material: grass, blend: 'weight', period: 8 },
            { material: rock, blend: 'weight', period: 8 },
          ],
        })
        .unwrap();
      const terrain = assets.read(handle).unwrap();
      expect(terrain.sections.length).toBe(16);
      expect(terrainSampleHeight(terrain, 2, 2)).toBeCloseTo(5.0, 4);
    } finally {
      assets.dispose();
    }
  });
});
