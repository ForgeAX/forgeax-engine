import { describe, expect, it } from 'vitest';
import { appendTackleDoorPreview, appendTackleShopBuilding, buildTackleDoorMeshes } from '../geometry/tackle-shop.ts';
import { appendFishBuyerShop } from '../geometry/island-harbor.ts';
import { buildTackleBossMeshes, tackleBossMaterialKeys } from '../geometry/tackle-boss.ts';
import { buildFishBuyerBossMeshes, fishBuyerBossMaterialKeys } from '../geometry/fish-buyer-boss.ts';
import { Batches } from '../geometry/reference-mesh.ts';
import { referenceMaterials } from '../materials/reference-materials.ts';
import { buildHarborWorkers } from '../world/harbor-workers.ts';
import { buildReferenceHarbor } from '../world/reference-harbor.ts';
import { HarborReference as cfg, GameConfig } from '../shared/game-config.ts';
import { hasKey } from '../shared/i18n.ts';
import { assetGuid, guidText } from '../shared/asset-refs.ts';
import { PACKAGE_IDS } from '../shared/package-ids.ts';
import { moveOnHarbor, setDoorBlockers, walkable } from '../shared/harbor-navigation.ts';
import {
  tackleDoorEntityKey,
  tackleDoorMeshKey,
  tackleDoorSpec,
  TACKLE_DOOR_LEAF_MATERIALS,
} from '../shared/tackle-door.ts';

type MeshLike = {
  attributes: { position: ArrayLike<number> };
  indices: ArrayLike<number> | { data?: ArrayLike<number> };
};

function vertexPositions(mesh: unknown): number[] {
  return Array.from((mesh as MeshLike).attributes.position);
}

function bounds(meshes: readonly unknown[]): { min: [number, number, number]; max: [number, number, number] } {
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const mesh of meshes) {
    const pos = vertexPositions(mesh);
    for (let i = 0; i < pos.length; i += 3) {
      for (let axis = 0; axis < 3; axis++) {
        min[axis] = Math.min(min[axis]!, pos[i + axis]!);
        max[axis] = Math.max(max[axis]!, pos[i + axis]!);
      }
    }
  }
  return { min, max };
}

describe('proceduralBig Catch tackle shop', () => {
  const building = cfg.buildings.find((b) => b.merchandise === 'tackle');

  it('is placed in the harbor rebuild table with Big Catch cabin dimensions', () => {
    expect(building).toBeDefined();
    const ext = building as typeof building & {
      body_size?: readonly [number, number];
      porch_depth?: number;
      base_height?: number;
      peak_height?: number;
    };
    expect(ext.body_size).toEqual([5.6, 6.4]);
    expect(ext.porch_depth).toBeGreaterThan(1);
    expect(ext.base_height).toBeGreaterThan(0.2);
    expect(ext.peak_height).toBeGreaterThan(building!.height);
  });

  it('builds the full exterior + porch + interior from procedural geometry only', () => {
    const b = building!;
    const batches = new Batches();
    appendTackleShopBuilding(batches, b);

    for (const key of [
      'bc_dark', 'bc_deck', 'bc_cedar', 'bc_int_wall', 'bc_light', 'bc_iron', 'bc_galv', 'bc_brass',
      'bc_glow', 'bc_bulb', 'bc_glass', 'bc_tin', 'bc_rope', 'bc_cooler', 'bc_red', 'bc_water',
      'bc_rod_dark', 'bc_rod_green', 'bc_fish_green', 'bc_pegboard',
      'bc_sign_main', 'bc_sign_bait', 'bc_sign_side', 'bc_sign_af', 'bc_sign_chalk', 'bc_sign_cooler',
      'stone', 'white', 'coral', 'shop_teal', 'shop_ochre', 'leaf_dark', 'fish_silver', 'bark',
    ]) {
      const batch = batches.parts.get(key);
      expect(batch, key).toBeDefined();
      expect(batch!.vertices.length / 8, key).toBeGreaterThan(0);
      expect(batch!.vertices.every(Number.isFinite), key).toBe(true);
      expect(batch!.indices.length, key).toBeGreaterThan(0);
    }

    // 所有批次的材质在材质包中都有对应定义；关键图案均已生成贴图/法线贴图
    const materials = referenceMaterials();
    for (const key of batches.parts.keys()) {
      expect(materials[`material/reference/${key}`], key).toBeDefined();
    }
    for (const key of ['bc_cedar', 'bc_deck', 'bc_tin', 'bc_int_wall']) {
      expect(materials[`texture/reference/${key}`], key).toBeDefined();
      expect(materials[`texture/reference/${key}_normal`], `${key}_normal`).toBeDefined();
    }
    for (const key of ['bc_sign_main', 'bc_sign_side', 'bc_sign_af', 'bc_sign_chalk', 'bc_sign_bait', 'bc_sign_cooler', 'bc_pegboard']) {
      expect(materials[`texture/reference/${key}`], key).toBeDefined();
    }
    // 预览合并（含关闭状态的门扇与 OPEN 挂牌）与主建筑一致可用
    const preview = new Batches();
    appendTackleShopBuilding(preview, b);
    appendTackleDoorPreview(preview);
    expect(preview.parts.get('bc_sign_open')?.indices.length ?? 0).toBeGreaterThan(0);
    // 玻璃与水体为半透明材质
    expect((cfg.materials as Record<string, { opacity?: number }>).bc_glass?.opacity).toBeLessThan(1);
    expect((cfg.materials as Record<string, { opacity?: number }>).bc_water?.opacity).toBeLessThan(1);

    // 几何范围合理：覆盖房屋 + 门廊 + 后院附属件，屋顶高度达到设计峰值
    const meshes = batches.assets('mesh/tackle_shop');
    const { min, max } = bounds(Object.values(meshes));
    const [cx, cz] = b.center as [number, number];
    expect(min[0]).toBeGreaterThan(cx - 4.6);
    expect(max[0]).toBeLessThan(cx + 4.6);
    expect(min[2]).toBeGreaterThan(cz - 7.6);
    expect(max[2]).toBeLessThan(cz + 7.6);
    expect(max[1]).toBeGreaterThan(cfg.plaza.height_m + b.height + 2.0);
  });

  it('signs the shop with localized text keys for textured boards', () => {
    for (const key of [
      'harbor.bc.sign.main1', 'harbor.bc.sign.main2', 'harbor.bc.sign.bait1', 'harbor.bc.sign.bait2',
      'harbor.bc.sign.side1', 'harbor.bc.sign.side2', 'harbor.bc.sign.open',
      'harbor.bc.sign.af.title', 'harbor.bc.sign.af.l1', 'harbor.bc.sign.af.foot',
      'harbor.bc.sign.chalk.title', 'harbor.bc.sign.chalk.l3', 'harbor.bc.sign.cooler',
    ]) {
      expect(hasKey(key), key).toBe(true);
    }
  });
});

describe('procedural fish buyer shop (fish_buyer_3d.html port)', () => {
  it('builds the FISH BUYER storefront, signage, props and interior from procedural geometry only', () => {
    const fish = cfg.buildings.find((b) => b.merchandise === 'fish');
    expect(fish).toBeDefined();
    const batches = new Batches();
    appendFishBuyerShop(batches, fish!);
    for (const key of [
      'fbb_siding', 'fbb_dock', 'fbb_tin', 'fbb_dark_timber', 'fbb_steel', 'fbb_galv', 'fbb_dark_iron',
      'fbb_glass', 'fbb_blue_crate', 'fbb_white_cooler', 'fbb_white', 'fbb_ice', 'fbb_silver_fish',
      'fbb_rope', 'fbb_hose', 'fbb_rubber', 'fbb_lamp_glow', 'fbb_sign_bulb', 'fbb_main_sign',
      'fbb_chalkboard', 'fbb_unload_label', 'fbb_scale_face', 'fbb_int_wall', 'fbb_ac_body',
      'fbb_lpg1', 'fbb_lpg2', 'fbb_log', 'fbb_ledger',
    ]) {
      const batch = batches.parts.get(key);
      expect(batch, key).toBeDefined();
      expect(batch!.vertices.length / 8, key).toBeGreaterThan(0);
      expect(batch!.vertices.every(Number.isFinite), key).toBe(true);
      expect(batch!.indices.length, key).toBeGreaterThan(0);
    }
    const materials = referenceMaterials();
    for (const key of batches.parts.keys()) {
      expect(materials[`material/reference/${key}`], key).toBeDefined();
    }
    for (const key of ['fbb_siding', 'fbb_dock', 'fbb_tin', 'fbb_flannel', 'fbb_main_sign', 'fbb_chalkboard', 'fbb_unload_label', 'fbb_scale_face']) {
      expect(materials[`texture/reference/${key}`], key).toBeDefined();
    }
    expect(materials['texture/reference/fbb_siding_bump']).toBeDefined();
    expect(materials['texture/reference/fbb_tin_bump']).toBeDefined();
    for (const key of [
      'harbor.fish_buyer.sign_main', 'harbor.fish_buyer.chalk_title',
      'harbor.fish_buyer.row1_name', 'harbor.fish_buyer.row4_price',
      'harbor.fish_buyer.unload_label',
    ]) {
      expect(hasKey(key), key).toBe(true);
    }
  });

  it('builds the fish buyer boss (boots / pants / flannel shirt / apron / beard / cap / clipboard)', () => {
    const meshes = buildFishBuyerBossMeshes();
    const materials = referenceMaterials();
    for (const key of fishBuyerBossMaterialKeys) {
      const mesh = meshes[`mesh/fish_buyer_boss/${key}`];
      expect(mesh, key).toBeDefined();
      expect(vertexPositions(mesh).every(Number.isFinite), key).toBe(true);
      expect(vertexPositions(mesh).length, key).toBeGreaterThan(0);
      expect(materials[`material/reference/${key}`], key).toBeDefined();
    }
    const { min, max } = bounds(Object.values(meshes));
    expect(min[1]).toBeGreaterThanOrEqual(-0.01);
    expect(max[1]).toBeGreaterThan(1.68);
    expect(max[1]).toBeLessThan(1.9);
  });
});

describe('Big Catch tackle shop boss', () => {
  const materials = referenceMaterials();

  it('builds every boss part (boots / cargo pants / plaid shirt / vest / clipboard / beard / cap)', () => {
    const meshes = buildTackleBossMeshes();
    for (const key of tackleBossMaterialKeys) {
      const mesh = meshes[`mesh/tackle_boss/${key}`];
      expect(mesh, key).toBeDefined();
      expect(vertexPositions(mesh).every(Number.isFinite), key).toBe(true);
      expect(vertexPositions(mesh).length, key).toBeGreaterThan(0);
      expect(materials[`material/reference/${key}`], key).toBeDefined();
    }
    // 格子衬衫与卡其马甲贴图存在
    expect(materials['texture/reference/boss_plaid']).toBeDefined();
    expect(materials['texture/reference/boss_vest']).toBeDefined();

    const { min, max } = bounds(Object.values(meshes));
    expect(min[1]).toBeGreaterThanOrEqual(-0.01);
    expect(max[1]).toBeGreaterThan(1.68);
    expect(max[1]).toBeLessThan(1.9);
    expect(max[0] - min[0]).toBeLessThan(0.95);
    // 夹板木纤板与记录纸
    expect(vertexPositions(meshes['mesh/tackle_boss/wood_light']).length).toBeGreaterThan(0);
    expect(vertexPositions(meshes['mesh/tackle_boss/white']).length).toBeGreaterThan(0);
  });

  it('selects the boss outfit from worker config and places the boss behind the shop counter', () => {
    const entities = buildHarborWorkers();
    const bossWorker = GameConfig.workers.find((worker) => worker.outfit === 'tackle_boss');
    expect(bossWorker).toBeDefined();
    const bossId = bossWorker!.id;

    const vest = entities[`worker_${bossId}_boss_vest`]!;
    const vestFilter = vest.components?.MeshFilter as { assetHandle?: string } | undefined;
    expect(vestFilter?.assetHandle).toBe(guidText(assetGuid(PACKAGE_IDS.geometry, 'mesh/tackle_boss/boss_vest')));

    const shirt = entities[`worker_${bossId}_shirt`]!;
    const shirtFilter = shirt.components?.MeshFilter as { assetHandle?: string } | undefined;
    expect(shirtFilter?.assetHandle).toBe(guidText(assetGuid(PACKAGE_IDS.geometry, 'mesh/tackle_boss/boss_plaid')));

    for (const worker of GameConfig.workers) {
      if (worker.id === bossId) continue;
      expect(entities[`worker_${worker.id}_boss_vest`], worker.id).toBeUndefined();
      if (worker.outfit === 'fish_buyer_boss') {
        const flannel = entities[`worker_${worker.id}_fbb_flannel`]!;
        const flannelFilter = flannel.components?.MeshFilter as { assetHandle?: string } | undefined;
        expect(flannelFilter?.assetHandle).toBe(guidText(assetGuid(PACKAGE_IDS.geometry, 'mesh/fish_buyer_boss/fbb_flannel')));
        continue;
      }
      const humanShirt = entities[`worker_${worker.id}_shirt`]!;
      const filter = humanShirt.components?.MeshFilter as { assetHandle?: string } | undefined;
      expect(filter?.assetHandle).toBe(guidText(assetGuid(PACKAGE_IDS.geometry, 'mesh/human/shirt')));
    }

    // 老板站在店内柜台后（建筑地块内部）
    const shop = cfg.buildings.find((b) => b.merchandise === 'tackle')!;
    const [cx, cz] = shop.center as [number, number];
    const [wd, dd] = shop.size as [number, number];
    expect(Math.abs(bossWorker!.position[0] - cx)).toBeLessThan(wd / 2);
    expect(Math.abs(bossWorker!.position[2] - cz)).toBeLessThan(dd / 2);
    expect(bossWorker!.position[1]).toBeGreaterThan(cfg.plaza.height_m);
  });
});

describe('Big Catch interactive double doors', () => {
  it('builds both leaves as separate hinged meshes and scene entities', () => {
    const meshes = buildTackleDoorMeshes();
    const materials = referenceMaterials();
    for (const leaf of ['a', 'b'] as const) {
      for (const material of TACKLE_DOOR_LEAF_MATERIALS[leaf]) {
        const mesh = meshes[tackleDoorMeshKey(leaf, material)];
        expect(mesh, `${leaf}/${material}`).toBeDefined();
        expect(vertexPositions(mesh).every(Number.isFinite), `${leaf}/${material}`).toBe(true);
        expect(vertexPositions(mesh).length, `${leaf}/${material}`).toBeGreaterThan(0);
        expect(materials[`material/reference/${material}`], material).toBeDefined();
      }
    }
    // 挂牌 mesh 与 OPEN 贴图材质均存在
    expect(meshes['mesh/tackle_door/a_bc_sign_open']).toBeDefined();
    expect(materials['texture/reference/bc_sign_open']).toBeDefined();

    // 场景中为每扇门的每种材质生成独立实体，位置落在门轴铰链上
    const harbor = buildReferenceHarbor();
    const spec = tackleDoorSpec();
    for (const leaf of ['a', 'b'] as const) {
      const hinge = leaf === 'a' ? spec.hingeA : spec.hingeB;
      for (const material of TACKLE_DOOR_LEAF_MATERIALS[leaf]) {
        const key = tackleDoorEntityKey(leaf, material);
        const entity = harbor[key];
        expect(entity, key).toBeDefined();
        const transform = entity!.components?.Transform as { pos?: number[] } | undefined;
        expect(transform?.pos).toEqual([hinge[0], hinge[1], hinge[2]]);
        const filter = entity!.components?.MeshFilter as { assetHandle?: string } | undefined;
        expect(filter?.assetHandle).toBe(
          guidText(assetGuid(PACKAGE_IDS.geometry, tackleDoorMeshKey(leaf, material))),
        );
      }
    }
  });

  it('lets the player approach the door, enter the shop when open and blocks the door when closed', () => {
    const door = tackleDoorSpec();
    const [dx, dz] = door.doorCenter;
    // 门前门廊可走近（不再被整栋建筑的碰撞盒挡住）
    expect(walkable(dx, dz)).toBe(true);
    expect(walkable(10.5, -19.2)).toBe(true);

    // 关门时门洞被门扇阻挡，开门后可从门洞走进室内
    setDoorBlockers([door.blocker]);
    try {
      expect(walkable(10.5, door.wallZ + 0.35)).toBe(false);
    } finally {
      setDoorBlockers([]);
    }
    const [mx, mz] = moveOnHarbor(10.5, -19.0, 0, 5.0);
    expect(mx).toBeCloseTo(10.5, 5);
    expect(mz).toBeGreaterThan(-15.5);
    expect(walkable(10.5, -14.8)).toBe(true);

    // 墙体与室内家具仍阻挡
    expect(walkable(8.5, door.wallZ)).toBe(false);
    expect(walkable(7.61, -14.8)).toBe(false);
    expect(walkable(12.2, -13.15)).toBe(false);
  });

  it('declares config-driven interaction parameters and localized prompt keys', () => {
    const spec = tackleDoorSpec();
    expect(spec.interaction.radius_m).toBeGreaterThan(0);
    expect(spec.interaction.talk_radius_m).toBeGreaterThan(0);
    expect(spec.interaction.open_angle_deg).toBeGreaterThan(45);
    expect(spec.interaction.swing_seconds).toBeGreaterThan(0);
    expect(spec.interaction.panel_kind).toBe('shop_tackle');
    expect(spec.talkCenter[0]).toBeGreaterThan(0);
    for (const key of [
      spec.interaction.prompt_door_open_key,
      spec.interaction.prompt_door_close_key,
      spec.interaction.prompt_talk_key,
    ]) {
      expect(hasKey(key), key).toBe(true);
    }
  });
});
