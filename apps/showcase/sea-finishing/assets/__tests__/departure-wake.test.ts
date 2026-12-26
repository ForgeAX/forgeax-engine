import { describe, expect, it } from 'vitest';
import { buildBoatWakePatchMesh } from '../geometry/fish-mesh.ts';
import { cookBoatWakeFoam } from '../materials/boat-textures.ts';
import { departureWakeConfig, departureWakeKeys, sampleDepartureWakePatch } from '../shared/departure-wake.ts';

const originX = 7.7;
const originZ = -29.9;
const patchesAt = (travel: number, throttle = 1) => departureWakeKeys.map((_, index) =>
  sampleDepartureWakePatch(index, originX, originZ, travel, throttle));

describe('departure wake', () => {
  it('emits compact fragments only after the boat has moved and stays within configured length', () => {
    expect(patchesAt(0).every(patch => patch === null)).toBe(true);
    expect(patchesAt(30, 0).every(patch => patch === null)).toBe(true);
    const patches = patchesAt(36).filter(patch => patch !== null);
    expect(patches.length).toBeGreaterThan(30);
    for (const patch of patches) {
      expect(patch.behindM).toBeGreaterThan(0);
      expect(patch.behindM).toBeLessThan(departureWakeConfig.max_length_m);
      expect(patch.lengthM).toBeLessThanOrEqual(Math.max(...departureWakeConfig.center_length_m, ...departureWakeConfig.crest_length_m));
      expect(patch.widthM).toBeGreaterThan(0);
      expect(Number.isFinite(patch.yawRad)).toBe(true);
    }
  });

  it('keeps existing fragments on the travelled path, spreads them sideways and fades the oldest foam', () => {
    const before = patchesAt(25);
    const after = patchesAt(30);
    const persistent = before.flatMap((old, i) => {
      const next = after[i];
      return old && next && old.row === next.row ? [{ old, next }] : [];
    });
    expect(persistent.length).toBeGreaterThan(15);
    for (const { old, next } of persistent) {
      expect(next.z).toBeCloseTo(old.z, 8);
      expect(Math.abs(next.x - originX)).toBeGreaterThanOrEqual(Math.abs(old.x - originX));
    }
    const old = persistent.find(({ old, next }) => old.behindM > departureWakeConfig.max_length_m * departureWakeConfig.fade_start_ratio && next.strength < old.strength * 0.9);
    expect(old).toBeDefined();
  });

  it('distributes the foam across the widening wake rather than fixed tracks', () => {
    const cfg = departureWakeConfig;
    const patches = patchesAt(36).filter(patch => patch !== null).filter(patch => patch.behindM > cfg.near_dense_length_m && patch.behindM < 16);
    const rows = new Map<number, number[]>();
    for (const patch of patches) {
      const halfWidth = cfg.wake_start_half_width_m + patch.behindM * Math.tan(cfg.wake_spread_deg * Math.PI / 180);
      const normalized = (patch.x - originX) / halfWidth;
      expect(Math.abs(normalized)).toBeLessThanOrEqual(1);
      const entries = rows.get(patch.row) ?? [];
      entries.push(normalized);
      rows.set(patch.row, entries);
    }
    expect(rows.size).toBeGreaterThan(3);
    for (const crossSection of rows.values()) {
      expect(crossSection).toHaveLength(cfg.patches_per_row);
      expect(Math.min(...crossSection)).toBeLessThan(-0.55);
      expect(Math.max(...crossSection)).toBeGreaterThan(0.55);
      expect(crossSection.some(x => Math.abs(x) < 0.4)).toBe(true);
    }
  });

  it('adds extra central turbulence close to the stern without increasing the distant wake density', () => {
    const cfg = departureWakeConfig;
    const patches = patchesAt(36);
    const near: number[] = [];
    const far: number[] = [];
    const rows = new Map<number, number>();
    for (const patch of patches) {
      if (!patch) continue;
      rows.set(patch.row, (rows.get(patch.row) ?? 0) + 1);
    }
    for (const patch of patches) {
      if (!patch) continue;
      if (patch.behindM > 2 && patch.behindM < cfg.near_dense_length_m * 0.6) near.push(rows.get(patch.row)!);
      if (patch.behindM > cfg.near_dense_length_m && patch.behindM < 16) far.push(rows.get(patch.row)!);
    }
    expect(near.length).toBeGreaterThan(0);
    expect(far.length).toBeGreaterThan(0);
    expect(near.every(count => count === cfg.patches_per_row + cfg.near_extra_patches_per_row)).toBe(true);
    expect(far.every(count => count === cfg.patches_per_row)).toBe(true);
  });

  it('uses a flat unit patch with transparent borders and varied foam coverage', () => {
    const mesh = buildBoatWakePatchMesh();
    expect(mesh.aabb?.[1]).toBeCloseTo(0);
    expect(mesh.aabb?.[4]).toBeCloseTo(0);
    expect((mesh.aabb?.[3] ?? 0) - (mesh.aabb?.[0] ?? 0)).toBeCloseTo(1);
    const size = 64;
    const data = cookBoatWakeFoam(size).data as Uint8Array;
    const alphaAt = (x: number, y: number) => data[(y * size + x) * 4 + 3]!;
    for (let i = 0; i < size; i++) {
      expect(alphaAt(i, 0)).toBeLessThan(3);
      expect(alphaAt(0, i)).toBeLessThan(3);
      expect(alphaAt(i, size - 1)).toBeLessThan(3);
      expect(alphaAt(size - 1, i)).toBeLessThan(3);
    }
    const alpha = Array.from({ length: size * size }, (_, i) => data[i * 4 + 3]!);
    expect(Math.max(...alpha)).toBeGreaterThan(160);
    expect(alpha.filter(a => a > 20).length / alpha.length).toBeGreaterThan(0.2);
    expect(alpha.filter(a => a > 20).length / alpha.length).toBeLessThan(0.65);
  });
});
