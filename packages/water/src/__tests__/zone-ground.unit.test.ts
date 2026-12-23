import { describe, expect, it } from 'vitest';
import type { WaterZoneAsset, WaterZoneTerrainProviderInput } from '../contracts.js';
import { WaterSystem, WaterZoneRebuildFlags } from '../system.js';

const zoneAsset: WaterZoneAsset = {
  kind: 'water-zone',
  extentM: { spanXM: 128, spanZM: 128 },
  tileSizeM: 16,
  tessellationFactor: 2,
  lodScale: 1,
  waterInfo: {
    resolution: { widthPx: 64, heightPx: 64 },
    format: 'rgba16f',
    blurRadius: 0,
    localTessellation: false,
  },
};

function requiredValue<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected defined value');
  return value;
}

function provider(
  entity: number,
  terrainGuid: string,
  terrainVersion: number,
  x = 0,
): WaterZoneTerrainProviderInput {
  return {
    entity,
    terrainGuid,
    terrainVersion,
    worldMatrixM: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, 0, 0, 1],
    boundsXZ: { minM: [x, 0], maxM: [x + 4, 4] },
  };
}

describe('WaterSystem zone ground providers & WaterInfo rebuild flags', () => {
  it('marks WaterInfo dirty on provider changes and clears dirty when acknowledged', () => {
    const water = new WaterSystem();
    water.upsertZone({ guid: 'zone/main', asset: zoneAsset, sourceVersion: 1 });

    const first = requiredValue(
      water.setZoneGroundProviders('zone/main', [
        provider(2, 'terrain/base', 7),
        provider(8, 'terrain/rock', 2),
      ]),
    );
    expect(first).toMatchObject({
      zoneGuid: 'zone/main',
      zoneGeneration: 1,
      providers: [
        { entity: 2, terrainGuid: 'terrain/base', terrainVersion: 7 },
        { entity: 8, terrainGuid: 'terrain/rock', terrainVersion: 2 },
      ],
      dirty: true,
    });
    expect(water.zoneSnapshot('zone/main')?.needsWaterInfoRebuild).toBe(true);

    water.acknowledgeZoneRebuild('zone/main', WaterZoneRebuildFlags.UpdateWaterInfoTexture);
    expect(water.zoneGroundSnapshot('zone/main')?.dirty).toBe(false);
    expect(water.zoneSnapshot('zone/main')?.needsWaterInfoRebuild).toBe(false);

    const second = requiredValue(
      water.setZoneGroundProviders('zone/main', [
        provider(2, 'terrain/derived', 1),
        provider(8, 'terrain/rock', 2),
      ]),
    );
    expect(second.generation).toBeGreaterThan(first.generation);
    expect(second.dirty).toBe(true);
    expect(water.zoneSnapshot('zone/main')?.needsWaterInfoRebuild).toBe(true);

    // Zone transform/version bump updates zoneGeneration and marks ground dirty.
    water.acknowledgeZoneRebuild('zone/main', WaterZoneRebuildFlags.All);
    water.upsertZone({ guid: 'zone/main', asset: zoneAsset, sourceVersion: 2 });
    const afterZoneUpdate = requiredValue(water.zoneGroundSnapshot('zone/main'));
    expect(afterZoneUpdate.zoneGeneration).toBe(2);
    expect(afterZoneUpdate.dirty).toBe(true);
  });

  it('deduplicates identical provider signatures and retains native TypedArray terrain payloads without deep-cloning', () => {
    const water = new WaterSystem();
    water.upsertZone({ guid: 'zone/main', asset: zoneAsset });
    const heights = new Float32Array([1, 2, 3, 4]);
    const terrainAsset = {
      kind: 'terrain',
      columns: 2,
      rows: 2,
      spacing: 2,
      heights,
    } as unknown as NonNullable<WaterZoneTerrainProviderInput['terrainAsset']>;

    const first = requiredValue(
      water.setZoneGroundProviders('zone/main', [
        { ...provider(2, 'terrain/two', 1, 2), terrainAsset },
        provider(8, 'terrain/eight', 2, 8),
      ]),
    );
    const sameAgain = requiredValue(
      water.setZoneGroundProviders('zone/main', [
        { ...provider(2, 'terrain/two', 1, 2), terrainAsset },
        provider(8, 'terrain/eight', 2, 8),
      ]),
    );
    expect(sameAgain.generation).toBe(first.generation);
    expect(water.zoneGroundSnapshot('zone/main')?.providers[0]?.terrainAsset?.heights).toBe(
      heights,
    );
  });

  it('returns undefined for unregistered zones and tracks pending terrain asset resolution until removed', () => {
    const water = new WaterSystem();
    expect(water.setZoneGroundProviders('zone/missing', [provider(1, 't', 1)])).toBeUndefined();

    water.upsertZone({ guid: 'zone/main', asset: zoneAsset });
    const unresolved = requiredValue(
      water.setZoneGroundProviders('zone/main', [provider(4, 'terrain/base', 4)]),
    );
    expect(water.zoneGroundQuerySnapshot('zone/main')).toMatchObject({
      generation: unresolved.generation,
      pending: true,
    });

    const terrainAsset = {
      kind: 'terrain',
      columns: 2,
      rows: 2,
      spacing: 2,
      heights: new Float32Array([2, 2, 2, 2]),
    } as unknown as NonNullable<WaterZoneTerrainProviderInput['terrainAsset']>;
    water.setZoneGroundProviders('zone/main', [
      { ...provider(4, 'terrain/base', 5), terrainAsset },
    ]);
    expect(water.zoneGroundQuerySnapshot('zone/main')?.pending).toBe(false);

    water.removeZone('zone/main');
    expect(water.zoneGroundSnapshot('zone/main')).toBeUndefined();
  });
});
