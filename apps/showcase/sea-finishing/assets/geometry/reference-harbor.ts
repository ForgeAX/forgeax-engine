import { HarborReference as cfg } from '../shared/game-config.ts';
import { Batches } from './reference-mesh.ts';
import { appendFishBuyerShop, appendIslandHarbor } from './island-harbor.ts';
import { appendTackleShopBuilding } from './tackle-shop.ts';

/**
 * 港湾参考场景网格构建（纪实海岛与港口双店）：
 * - 海岛地形 / 广场 / 道路 / 海堤 / 栈桥 / 灯塔 / 岬角码头 / 停泊渔船 / 海岸松林 / 草丛 / 蕨类 / 巨石；
 * - 两栋店铺：BIG CATCH 渔具店（细致版）与鲜鱼回收店（FISH BUYER）。
 */
export function buildReferenceHarborMeshes() {
  const batches = new Batches();
  appendIslandHarbor(batches);
  for (const b of cfg.buildings) {
    if (b.merchandise === 'tackle') appendTackleShopBuilding(batches, b);
    else appendFishBuyerShop(batches, b);
  }
  return batches.assets('mesh/reference');
}
