import { describe, expect, it } from 'vitest';
import { buildReferenceHumanMeshes } from '../geometry/reference-human.ts';
import { buildFishBuyerBossMeshes } from '../geometry/fish-buyer-boss.ts';
import { buildTackleBossMeshes } from '../geometry/tackle-boss.ts';
import { assetGuid, guidText } from '../shared/asset-refs.ts';
import { GameConfig, HarborReference } from '../shared/game-config.ts';
import { PACKAGE_IDS } from '../shared/package-ids.ts';
import { buildHarborWorkers } from '../world/harbor-workers.ts';

describe('procedural harbor crew', () => {
  const entities = buildHarborWorkers();
  const models = [
    ['harbor_guide', buildReferenceHumanMeshes, 'guide'],
    ['tackle_boss', buildTackleBossMeshes, 'outfitter'],
    ['fish_buyer_boss', buildFishBuyerBossMeshes, 'buyer'],
  ] as const;

  for (const [outfit, build, role] of models) {
    it(`binds every ${role} material once and colors every skin vertex including the hands`, () => {
      const worker = GameConfig.workers.find((row) => row.outfit === outfit)!;
      const parts = Object.values(entities).filter(
        (e) => (e.components.ChildOf as { parent?: string } | undefined)?.parent === `worker_${worker.id}`,
      );
      const handles = parts.map((e) => (e.components.MeshFilter as { assetHandle: string }).assetHandle);
      const meshes = build();
      const expected = Object.keys(meshes).map((path) => guidText(assetGuid(PACKAGE_IDS.geometry, path)));
      expect(handles.sort()).toEqual(expected.sort());

      const { skin, guide_sole: sole } = HarborReference.crew_detail[role].materials;
      for (const [path, mesh] of Object.entries(meshes)) {
        const material = path.split('/').at(-1)!;
        expect(Object.hasOwn(HarborReference.materials, material), path).toBe(true);
        const { position, normal, color } = mesh.attributes;
        if (!(position instanceof Float32Array && normal instanceof Float32Array)) {
          throw new Error(`Missing float vertex data for ${path}`);
        }
        expect(position.every(Number.isFinite), path).toBe(true);
        let maxError = 0;
        for (let n = 0; n < normal.length; n += 3) {
          const len = Math.hypot(normal[n]!, normal[n + 1]!, normal[n + 2]!);
          maxError = Math.max(maxError, Math.abs(1 - len));
        }
        expect(maxError, path).toBeLessThan(1e-4);
        if (material === skin) {
          expect(color?.length).toBe((position.length / 3) * 4);
          expect(color?.every((value) => value >= 0 && value <= 1)).toBe(true);
          expect(color?.some((value) => value < 1)).toBe(true);
        }
        if (material === sole) expect(mesh.aabb?.[1]).toBeCloseTo(0, 5);
      }
    });
  }
});
