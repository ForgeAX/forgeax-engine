import type { SceneEntity } from '@forgeax/engine/types';
import { GameConfig } from '../shared/game-config.ts';
import { harborWorkerVisible } from '../shared/npc-interact.ts';
import { tackleBossMaterialKeys } from '../geometry/tackle-boss.ts';
import { fishBuyerBossMaterialKeys } from '../geometry/fish-buyer-boss.ts';
import { humanMaterialKeys, referenceMeshEntity } from './reference-harbor.ts';

const BOSS_KEY_ALIAS: Partial<Record<(typeof tackleBossMaterialKeys)[number], string>> = {
  boss_plaid: 'shirt',
  boss_pants: 'pants',
  boss_boot: 'shoe',
  boss_beard: 'hair',
  boss_skin: 'skin',
};

/** 由 harbor_workers 配表 `outfit` 字段选择角色外观，禁止按 NPC id 写死。 */
const TACKLE_BOSS_OUTFIT = 'tackle_boss';
const FISH_BUYER_BOSS_OUTFIT = 'fish_buyer_boss';

export function buildHarborWorkers(): Record<string, SceneEntity> {
  const out: Record<string, SceneEntity> = {};
  for (const worker of GameConfig.workers) {
    const root = `worker_${worker.id}`;
    out[root] = { components: {
      Name: { value: root },
      Transform: { pos: worker.position, quat: [0, Math.sin(worker.yaw_rad / 2), 0, Math.cos(worker.yaw_rad / 2)], scale: harborWorkerVisible(worker) ? [1, 1, 1] : [0, 0, 0] },
    } };
    const isTackleBoss = worker.outfit === TACKLE_BOSS_OUTFIT;
    const isFishBuyerBoss = worker.outfit === FISH_BUYER_BOSS_OUTFIT;
    if (isTackleBoss) {
      for (const material of tackleBossMaterialKeys) {
        const suffix = BOSS_KEY_ALIAS[material] ?? material;
        const key = `${root}_${suffix}`;
        out[key] = referenceMeshEntity(key, `mesh/tackle_boss/${material}`, material, root);
      }
    } else if (isFishBuyerBoss) {
      for (const material of fishBuyerBossMaterialKeys) {
        const key = `${root}_${material}`;
        out[key] = referenceMeshEntity(key, `mesh/fish_buyer_boss/${material}`, material, root);
      }
    } else {
      for (const material of humanMaterialKeys) {
        const key = `${root}_${material}`;
        out[key] = referenceMeshEntity(key, `mesh/human/${material}`, material, root);
      }
    }
  }
  return out;
}
