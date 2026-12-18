import { expect, it } from 'vitest';
import {
  decodeTerrainHeight,
  encodeTerrainHeight,
  TerrainHeightAtlasResidency,
  terrainHeightAtlas,
} from '../height-atlas';

const packedTile = (sectionIndex: number, height: number, width = 2, heightPx = 2) => {
  const bytes = new Uint8Array(width * heightPx * 4);
  const encoded = encodeTerrainHeight(height);
  for (let i = 0; i < width * heightPx; i++) bytes.set(encoded, i * 4);
  return { sectionIndex, width, height: heightPx, bytes };
};

it('round-trips raw finite f32 values without a global range', () => {
  for (const value of [-3e38, -1e8, -0.1, -0, 0, 0.1, 1e12, 3e38]) {
    const bytes = Uint8Array.from(encodeTerrainHeight(value));
    expect(Object.is(decodeTerrainHeight(bytes, 0), Math.fround(value))).toBe(true);
  }
});

it('bounds physical atlas axes for every admitted grid aspect ratio', () => {
  for (let n = 2; n <= 128; n *= 2) {
    for (let columns = n; columns * n <= 4194304; columns += n - 1) {
      const rows = Math.floor((Math.floor(4194304 / columns) - 1) / (n - 1)) * (n - 1) + 1;
      const atlas = terrainHeightAtlas({ columns, rows, subsectionVertices: n });
      if (atlas.width > 4096 || atlas.height > 4096 || atlas.width % n || atlas.height % n)
        throw new Error(`unbounded atlas: ${columns}x${rows} / ${n}`);
    }
  }
});

it('recovers logical section coordinates from admitted f32 section metres', () => {
  for (const count of [1, 3, 2047, 65535, 2097151]) {
    for (const spacing of [1e-20, 0.0003, 0.1, 0.37, 1, 137.21, 1e20]) {
      for (const index of [0, 1, Math.floor(count / 2), count - 1]) {
        if (index >= count) continue;
        const recovered = Math.round(
          Math.fround(Math.fround(index * spacing) / Math.fround(spacing)),
        );
        expect(recovered, `section ${index}, count ${count}, spacing ${spacing}`).toBe(index);
      }
    }
  }
});

it('rejects obsolete height-atlas publications after source replacement and preserves visible data on failure', () => {
  const residency = new TerrainHeightAtlasResidency(2, 64);
  const first = residency
    .publish({
      sourceGeneration: 2,
      sourceTimeSeconds: 1.5,
      simulationStep: 10,
      lastUseFence: 1,
      tiles: [packedTile(0, 4.5)],
    })
    .unwrap();
  expect(first).toMatchObject({
    generation: 2,
    sourceTimeSeconds: 1.5,
    simulationStep: 10,
    residentTileCount: 1,
    residentBytes: 16,
    retiringBytes: 0,
  });

  // Late obsolete generation, step, and time are rejected without touching visible tile 0.
  expect(
    residency.publish({
      sourceGeneration: 1,
      sourceTimeSeconds: 9.0,
      simulationStep: 99,
      lastUseFence: 2,
      tiles: [packedTile(0, 99)],
    }),
  ).toMatchObject({ ok: false, error: { code: 'terrain-atlas-stale-generation' } });
  expect(
    residency.publish({
      sourceGeneration: 2,
      sourceTimeSeconds: 2.0,
      simulationStep: 9,
      lastUseFence: 2,
      tiles: [packedTile(0, 99)],
    }),
  ).toMatchObject({ ok: false, error: { code: 'terrain-atlas-stale-step' } });
  expect(
    residency.publish({
      sourceGeneration: 2,
      sourceTimeSeconds: 1.0,
      simulationStep: 10,
      lastUseFence: 2,
      tiles: [packedTile(0, 99)],
    }),
  ).toMatchObject({ ok: false, error: { code: 'terrain-atlas-stale-time' } });

  // Failed invalid/over-capacity publication preserves previous visible tile data.
  expect(
    residency.publish({
      sourceGeneration: 3,
      sourceTimeSeconds: 2.0,
      simulationStep: 11,
      lastUseFence: 2,
      tiles: [packedTile(0, Number.NaN)],
    }),
  ).toMatchObject({ ok: false, error: { code: 'terrain-atlas-invalid-tile' } });
  expect(
    residency.publish({
      sourceGeneration: 3,
      sourceTimeSeconds: 2.0,
      simulationStep: 11,
      lastUseFence: 2,
      tiles: [packedTile(0, 1), packedTile(1, 2), packedTile(2, 3)],
    }),
  ).toMatchObject({ ok: false, error: { code: 'terrain-atlas-capacity-exceeded' } });

  const visible = residency.tile(0);
  expect(visible?.sourceGeneration).toBe(2);
  if (visible === undefined) throw new Error('expected visible tile 0');
  expect(decodeTerrainHeight(visible.bytes, 0)).toBe(4.5);

  // Moving across a seam replaces tiles, bounds concurrent bytes, and reclaims on fence completion.
  const moved = residency
    .publish({
      sourceGeneration: 3,
      sourceTimeSeconds: 2.5,
      simulationStep: 12,
      lastUseFence: 5,
      tiles: [packedTile(1, 8.25), packedTile(2, 9.5)],
    })
    .unwrap();
  expect(moved).toMatchObject({
    generation: 3,
    residentTileCount: 2,
    retiringTileCount: 1,
    residentBytes: 32,
    retiringBytes: 16,
    concurrentBytes: 48,
  });
  expect(residency.tile(0)).toBeUndefined();
  const tile1 = residency.tile(1);
  if (tile1 === undefined) throw new Error('expected visible tile 1');
  expect(decodeTerrainHeight(tile1.bytes, 0)).toBe(8.25);

  // Another replacement before fence completion hits byte budget cleanly while retaining generation 3.
  expect(
    residency.publish({
      sourceGeneration: 4,
      sourceTimeSeconds: 3.0,
      simulationStep: 13,
      lastUseFence: 6,
      tiles: [packedTile(2, 10), packedTile(3, 11)],
    }),
  ).toMatchObject({ ok: false, error: { code: 'terrain-atlas-capacity-exceeded' } });
  expect(residency.inspect().generation).toBe(3);

  expect(residency.completeFence(4)).toBe(0);
  expect(residency.completeFence(5)).toBe(16);
  expect(residency.inspect()).toMatchObject({
    retiringTileCount: 0,
    retiringBytes: 0,
    concurrentBytes: 32,
  });
  expect(
    residency.publish({
      sourceGeneration: 4,
      sourceTimeSeconds: 3.0,
      simulationStep: 13,
      lastUseFence: 6,
      tiles: [packedTile(2, 10), packedTile(3, 11)],
    }).ok,
  ).toBe(true);
});
