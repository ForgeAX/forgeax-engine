import { describe, expect, it } from 'vitest';
import type { WaterZoneTerrainProviderInput } from '../contracts.js';
import { WaterSystem } from '../system.js';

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

describe('WaterSystem zone ground inputs', () => {
  it('keeps changed provider inputs dirty until the exact generation is accepted', () => {
    let zoneGeneration = 3;
    const water = new WaterSystem((guid) =>
      guid === 'zone/main' ? { generation: zoneGeneration } : undefined,
    );
    const first = requiredValue(
      water.observeZoneGroundInputs('zone/main', zoneGeneration, [
        provider(8, 'terrain/rock', 2),
        provider(2, 'terrain/base', 7),
      ]),
    );
    expect(first).toMatchObject({
      zoneGuid: 'zone/main',
      zoneGeneration: 3,
      providers: [
        { entity: 2, terrainGuid: 'terrain/base', terrainVersion: 7 },
        { entity: 8, terrainGuid: 'terrain/rock', terrainVersion: 2 },
      ],
      dirty: true,
    });
    expect(water.acceptZoneGround('zone/main', first.generation)).toMatchObject({
      ok: true,
      value: true,
    });
    expect(water.zoneGroundSnapshot('zone/main')?.dirty).toBe(false);

    const second = requiredValue(
      water.observeZoneGroundInputs('zone/main', zoneGeneration, [
        provider(2, 'terrain/derived', 1),
        provider(8, 'terrain/rock', 2),
      ]),
    );
    expect(second.generation).toBeGreaterThan(first.generation);
    expect(second.dirty).toBe(true);
    expect(water.acceptZoneGround('zone/main', first.generation)).toMatchObject({
      ok: false,
      error: { code: 'stale-generation' },
    });
    expect(water.acceptZoneGround('zone/main', second.generation)).toMatchObject({
      ok: true,
      value: true,
    });

    zoneGeneration++;
    expect(water.invalidateZoneGround('zone/main', 3)).toMatchObject({
      ok: false,
      error: { code: 'stale-generation' },
    });
    const refreshed = requiredValue(
      water.observeZoneGroundInputs('zone/main', zoneGeneration, [
        provider(2, 'terrain/derived', 1),
        provider(8, 'terrain/rock', 2),
      ]),
    );
    expect(refreshed.zoneGeneration).toBe(zoneGeneration);
    expect(water.invalidateZoneGround('zone/main', zoneGeneration)).toMatchObject({
      ok: true,
      value: { dirty: true },
    });
  });

  it('reuses sorted provider rosters and retains native TypedArray terrain payloads without deep-cloning', () => {
    const water = new WaterSystem(() => ({ generation: 1 }));
    const heights = new Float32Array([1, 2, 3, 4]);
    const terrainAsset = {
      kind: 'terrain',
      columns: 2,
      rows: 2,
      spacing: 2,
      heights,
    } as unknown as NonNullable<WaterZoneTerrainProviderInput['terrainAsset']>;

    const first = requiredValue(
      water.reconcileZoneGroundInputs('zone/main', 1, [
        provider(8, 'terrain/eight', 2, 8),
        { ...provider(2, 'terrain/two', 1, 2), terrainAsset },
      ]),
    );
    expect(first.providers.map(({ entity }) => entity)).toEqual([2, 8]);
    const sameSorted = requiredValue(
      water.reconcileZoneGroundInputs('zone/main', 1, [
        { ...provider(2, 'terrain/two', 1, 2), terrainAsset },
        provider(8, 'terrain/eight', 2, 8),
      ]),
    );
    expect(sameSorted).toBe(first);
    expect(water.zoneGroundSnapshot('zone/main')?.providers[0]?.terrainAsset?.heights).toBe(
      heights,
    );
  });

  it('rejects sparse or nonfinite provider values without overwriting accepted ground state', () => {
    const water = new WaterSystem(() => ({ generation: 1 }));
    const base = provider(4, 'terrain/base', 4);
    const accepted = requiredValue(water.reconcileZoneGroundInputs('zone/main', 1, [base]));
    const sparseMatrix = [...base.worldMatrixM];
    delete sparseMatrix[5];
    expect(
      water.reconcileZoneGroundInputs('zone/main', 1, [{ ...base, terrainVersion: Number.NaN }]),
    ).toBeUndefined();
    expect(
      water.reconcileZoneGroundInputs('zone/main', 1, [{ ...base, worldMatrixM: sparseMatrix }]),
    ).toBeUndefined();
    expect(
      water.reconcileZoneGroundInputs('zone/main', 1, new Array<WaterZoneTerrainProviderInput>(1)),
    ).toBeUndefined();
    expect(water.zoneGroundQuerySnapshot('zone/main')).toBe(accepted);
  });

  it('holds the last accepted ground generation while a live provider revision is pending and clears on unobserve', () => {
    const water = new WaterSystem(() => ({ generation: 1 }));
    const initial = requiredValue(
      water.reconcileZoneGroundInputs('zone/main', 1, [provider(4, 'terrain/base', 4)]),
    );
    water.markZoneGroundInputsPending('zone/main', 1);
    expect(water.zoneGroundQuerySnapshot('zone/main')).toMatchObject({
      generation: initial.generation,
      pending: true,
    });
    const ready = requiredValue(
      water.reconcileZoneGroundInputs('zone/main', 1, [provider(4, 'terrain/base', 4)]),
    );
    expect(ready.pending).toBe(false);
    water.unobserveZoneGround('zone/main');
    expect(water.zoneGroundSnapshot('zone/main')).toBeUndefined();
  });
});
