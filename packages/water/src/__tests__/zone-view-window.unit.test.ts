import { describe, expect, it } from 'vitest';
import type { WaterZoneAsset } from '../contracts.js';
import { WaterZoneRebuildFlags, type WaterZoneSnapshot } from '../system.js';
import { validateWaterAsset } from '../validate.js';
import { createWaterZoneViewWindow } from '../zone-view-window.js';

const asset: WaterZoneAsset = {
  kind: 'water-zone',
  extentM: { spanXM: 76, spanZM: 50 },
  tileSizeM: 3,
  tessellationFactor: 3,
  lodScale: 1,
  waterInfo: {
    resolution: { widthPx: 16, heightPx: 16 },
    format: 'rgba16f',
    blurRadius: 0,
    localTessellation: true,
  },
};

const zone = (local = true, scale = 1): WaterZoneSnapshot => ({
  guid: 'zone',
  waterZoneIndex: 0,
  generation: 1,
  meshGeneration: 1,
  waterInfoGeneration: 1,
  asset: { ...asset, waterInfo: { ...asset.waterInfo, localTessellation: local } },
  worldMatrixM: [scale, 0, 0, 0, 0, scale, 0, 0, 0, 0, scale, 0, 1, 2, 4, 1],
  boundsXZ: { minM: [-37, -21], maxM: [39, 29] },
  rebuildFlags: WaterZoneRebuildFlags.None,
  needsWaterInfoRebuild: false,
  needsWaterMeshRebuild: false,
});

describe('shared Zone view window', () => {
  it('uses the local default diameter and horizontal hysteresis while storing a single-GridSnapped XZ center', () => {
    const source = zone();
    const first = createWaterZoneViewWindow(source, 'main', [1, 5, 4], 1);
    expect(first.centerXZ).toEqual([0, 3]);
    expect(first.quadTreeCenterXZ).toEqual([0, 3]);
    expect(first.extentXZ).toEqual([512, 512]);
    expect(first.updateBoundsXZ).toEqual({ minM: [-106, -103], maxM: [106, 109] });
    expect(first.extentInTilesXZ).toEqual([128, 128]);
    expect(createWaterZoneViewWindow(source, 'main', [105.99, 500, 3], 1, first)).toBe(first);
    const moved = createWaterZoneViewWindow(source, 'main', [106, 500, 3], 1, first);
    expect(moved).not.toBe(first);
    expect(moved.centerXZ).toEqual([105, 3]);
    expect(createWaterZoneViewWindow(source, 'main', [0, 6, 3], 2, first)).not.toBe(first);
  });

  it('scales the diameter while retaining the world tile size and update margin', () => {
    const source = zone(true, 2);
    const window = createWaterZoneViewWindow(source, 'main', [4, 5, 7], 1);
    expect(window.centerXZ).toEqual([3, 6]);
    expect(window.extentXZ).toEqual([1024, 1024]);
    expect(window.updateBoundsXZ).toEqual({ minM: [-359, -356], maxM: [365, 368] });
    expect(window.extentInTilesXZ).toEqual([256, 256]);
    expect(window.effectiveTileSizeM * window.extentInTilesXZ[0] * 2).toBe(1536);
  });

  it('keeps global WaterInfo centered on the actor and independently snaps quadTreeCenterXZ', () => {
    const source = zone(false);
    const window = createWaterZoneViewWindow(source, 'main', [30, 10, 40], 1);
    expect(window.centerXZ).toEqual([1, 4]);
    expect(window.quadTreeCenterXZ).toEqual([0, 3]);
    expect(window.extentXZ).toEqual([76, 50]);
    expect(window.extentInTilesXZ).toEqual([16, 8]);
    expect(window.updateBoundsXZ).toBeUndefined();
    expect(createWaterZoneViewWindow(source, 'main', [500, 100, 500], 1, window)).toBe(window);
  });

  it('uses each authored horizontal local diameter and clamps update half-extents to 0.01m', () => {
    const source = zone();
    const configured = {
      ...source,
      asset: {
        ...source.asset,
        waterInfo: { ...source.asset.waterInfo, localExtentM: [76, 100, 50] as const },
      },
    };
    const window = createWaterZoneViewWindow(configured, 'main', [0, 0, 0], 1);
    expect(window.extentXZ).toEqual([76, 50]);
    expect(window.updateBoundsXZ).toEqual({ minM: [-0.01, -0.01], maxM: [0.01, 0.01] });
    expect(window.extentInTilesXZ).toEqual([16, 8]);
  });

  it('truncates positive fractional half-extent tile counts before pow2, with zero clamping to 1 half-tile', () => {
    const source = zone();
    const window = (x: number, z: number) =>
      createWaterZoneViewWindow(
        {
          ...source,
          asset: {
            ...source.asset,
            waterInfo: { ...source.asset.waterInfo, localExtentM: [x, 100, z] },
          },
        },
        'main',
        [0, 0, 0],
        1,
      );
    expect(window(48.2, 76).extentInTilesXZ).toEqual([8, 16]);
    expect(window(1, 2).extentInTilesXZ).toEqual([1, 1]);
  });

  it('rejects deprecated farMeshBoundary fields on WaterZone assets', () => {
    expect(validateWaterAsset(asset).ok).toBe(true);
    expect(
      validateWaterAsset({ ...asset, farMeshBoundary: 'view-window' } as unknown as WaterZoneAsset)
        .ok,
    ).toBe(false);
  });
});
