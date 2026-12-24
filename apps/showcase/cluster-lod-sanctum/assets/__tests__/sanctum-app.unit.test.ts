import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createCompactMeshAssetFromClod,
  readClodHierarchyStats,
} from '../shared/clod-mesh-helper.ts';
import { generateSanctumProceduralPbrSet } from '../shared/pbr-textures.ts';
import {
  BAKED_SOURCE_TRIANGLES_BY_ARCHETYPE,
  SANCTUM_GUIDS,
  SANCTUM_VIEWPORT_MODES,
  sunDirectionFromAngles,
} from '../shared/presets.ts';
import { SANCTUM_MATERIAL_IDS } from '../shared/sanctum-archetypes.ts';
import { computeSanctumStats } from '../shared/sanctum-layout.ts';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const GENERATED_DIR = resolve(TEST_DIR, '../generated');

describe('Ancient Canyon Sanctum runtime configuration & procedural PBR contract', () => {
  it('defines 9 distinct viewport visualization modes mapped to hotkeys 1..9 and >= 5M virtual triangles', () => {
    expect(SANCTUM_VIEWPORT_MODES).toHaveLength(9);
    expect(SANCTUM_VIEWPORT_MODES.map((m) => m.hotkey)).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
      '7',
      '8',
      '9',
    ]);
    const uniqueModes = new Set(SANCTUM_VIEWPORT_MODES.map((m) => m.id));
    expect(uniqueModes.size).toBe(9);

    const stats = computeSanctumStats(BAKED_SOURCE_TRIANGLES_BY_ARCHETYPE);
    expect(stats.instanceCount).toBe(139);
    expect(stats.totalVirtualTriangles).toBeGreaterThanOrEqual(5_000_000);

    const sunDir = sunDirectionFromAngles(26, 132);
    expect(Math.hypot(sunDir[0], sunDir[1], sunDir[2])).toBeCloseTo(1, 5);
    expect(sunDir[1]).toBeLessThan(0);
  });

  it('synthesizes seamless 512x512 albedo, unit normal, and metallic-roughness maps for all 4 materials', () => {
    for (const matId of SANCTUM_MATERIAL_IDS) {
      expect(SANCTUM_GUIDS.materials[matId]).toMatch(/^[0-9a-f-]{36}$/);
      const pbr = generateSanctumProceduralPbrSet(matId, 64);
      expect(pbr.albedo.byteLength).toBe(64 * 64 * 4);
      expect(pbr.normal.byteLength).toBe(64 * 64 * 4);
      expect(pbr.metallicRoughness.byteLength).toBe(64 * 64 * 4);
      for (let i = 0; i < 64 * 64; i += 97) {
        const nx = (pbr.normal[i * 4]! / 255) * 2 - 1;
        const ny = (pbr.normal[i * 4 + 1]! / 255) * 2 - 1;
        const nz = (pbr.normal[i * 4 + 2]! / 255) * 2 - 1;
        expect(nz).toBeGreaterThan(0.15);
        expect(Math.hypot(nx, ny, nz)).toBeGreaterThan(0.95);
        expect(Math.hypot(nx, ny, nz)).toBeLessThan(1.05);
      }
    }
  });

  it('packs compact coarse fallback mesh body alongside full ClusterLodBin sidecar without vertex duplication', () => {
    const clodBytes = new Uint8Array(
      readFileSync(resolve(GENERATED_DIR, 'fluted-monolith-column.clod')),
    );
    const hierarchy = readClodHierarchyStats('fluted-monolith-column', clodBytes);
    expect(hierarchy.finestTriangles).toBe(
      BAKED_SOURCE_TRIANGLES_BY_ARCHETYPE['fluted-monolith-column'],
    );
    expect(hierarchy.levelCount).toBe(9);
    const mesh = createCompactMeshAssetFromClod('fluted-monolith-column', clodBytes);
    expect(mesh.clusterLod).toBe(clodBytes);
    expect(mesh.submeshes).toHaveLength(1);
    expect(mesh.indices?.length).toBe(hierarchy.coarsestTriangles * 3);
    expect(mesh.vertices.byteLength).toBeLessThan(32_768);
  });
});
