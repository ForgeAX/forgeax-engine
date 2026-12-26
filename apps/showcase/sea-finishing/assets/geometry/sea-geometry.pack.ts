import { createBoxGeometry, createCapsuleGeometry, createConeGeometry, createCylinderGeometry, createSphereGeometry, createTorusGeometry } from '@forgeax/engine/geometry';
import { definePack } from '@forgeax/engine/pack/source';
import type { MeshAsset, TextureAsset } from '@forgeax/engine/types';
import { ok } from '@forgeax/engine/types';

import { buildFishingReelMeshes } from './fishing-reel.ts';
import { buildRainMesh } from './weather-rain.ts';
import { cookRainSurface } from './rain-surface.ts';
import { buildSeabedEcologyMeshes } from './seabed-ecology.ts';
import { reefFishVariants } from '../shared/reef-fish.ts';
import { MeshBatch } from './reference-mesh.ts';
import {
  buildBoatChineSprayMesh,
  buildBoatRoosterTailMesh,
  buildBoatWakePatchMesh,
  buildBobberMesh,
  buildFishMesh,
  buildOffshoreGunwaleMesh,
  buildWaterRippleMesh,
} from './fish-mesh.ts';
import { buildBeaconRingMesh, buildCompassArrowMesh, buildDownwardArrowMesh, buildGroundChevronMesh, buildGuideArcSegmentMesh } from './guide-mesh.ts';
import { buildBoatAnchorMesh, buildDockedBoatMeshes, buildSkiffHull, buildCockpitWaterMesh, buildBoatSplashDropletMesh } from './boat-hull.ts';
import { buildReferenceHarborMeshes } from './reference-harbor.ts';
import { buildReferenceHumanMeshes } from './reference-human.ts';
import { buildTackleBossMeshes } from './tackle-boss.ts';
import { buildTackleDoorMeshes } from './tackle-shop.ts';
import { buildFishBuyerBossMeshes } from './fish-buyer-boss.ts';
import {
  buildIslandGrass,
  buildIslandRock,
  buildIslandSand,
  buildIslandSeabed,
  configureIsland,
} from './island-terrain.ts';
import {
  buildGrassTuft,
  buildOffshoreRock,
  buildPalmCrown,
  buildPalmFrond,
  buildPalmTrunk,
  buildRocks,
  buildSeaCliff,
} from './vegetation.ts';
import { GameConfig } from '../shared/game-config.ts';
import {
  canopy,
  column,
  hipRoof,
  pitchedRoof,
  quayWall,
  railing,
  stairFlight,
  wall,
  windowFrame,
} from './architecture.ts';

/**
 * 建筑构件按**单位尺寸**生成，让 Transform 缩放得到任意尺寸。
 *
 * 关键：缩放不能是简单的 [w,h,d] 乘在「1×1×1 立方体」上——
 * 坡屋顶、栏杆、楼梯这类构件的形状在缩放时会变形。
 * 所以这里按构件类型选择「单位化」的方式：
 * - wall / column / quay：本来就是等比盒子，直接单位盒
 * - roof / canopy / stair / railing / window：保留真实形状，缩放当作「比例」，由调用方给 1
 */

/** 单位墙（1×1×1，带正确定向的法线）。 */
function buildArchWall(): MeshAsset {
  return wall(1, 1, 1);
}
/** 双坡屋顶：跨度 1、长 1、脊高 0.35、出檐 0.06、板厚 0.03（单位化）。 */
function buildArchGableRoof(): MeshAsset {
  return pitchedRoof(1, 1, 0.35, 0.06, 0.03);
}

/**
 * 定尺双坡屋顶：收购亭 / 店铺 / 终端的屋顶按**真实尺寸**烘焙，
 * 避免非等比缩放把坡面拉成一块斜板（这是「屋顶不像屋顶」的主因）。
 *
 * 参数：跨度（Z 向）、长度（X 向）、脊高。
 */
function archGable(spanM: number, lengthM: number, riseM: number): MeshAsset {
  return pitchedRoof(spanM, lengthM, riseM, 0.38, 0.13);
}

/** 定尺单坡雨棚。 */
function archCanopySized(widthM: number, depthM: number, riseM: number): MeshAsset {
  return canopy(widthM, depthM, riseM, 0.11);
}

/** 定尺栏杆。 */
function archRailingSized(lengthM: number): MeshAsset {
  return railing(lengthM, 1.05);
}

/** 定尺楼梯。 */
function archStairSized(widthM: number, riseM: number, steps: number, goingM: number): MeshAsset {
  return stairFlight(widthM, riseM, steps, goingM);
}

/** 四坡屋顶，同上。 */
function buildArchHipRoof(): MeshAsset {
  return hipRoof(1, 1, 0.35, 0.06, 0.03);
}

/** 单坡雨棚：宽 1、深 1、高差 0.28（朝向 +Z 下倾）。 */
function buildArchCanopy(): MeshAsset {
  return canopy(1, 1, 0.28, 0.03);
}

/** 窗框：1×1，框料宽 0.05。 */
function buildArchWindow(): MeshAsset {
  return windowFrame(1, 1, 0.05, 0.08);
}

/** 方柱：1×1×1。 */
function buildArchColumn(): MeshAsset {
  return column(1, 1);
}

/** 栏杆：长 1、高 1。 */
function buildArchRailing(): MeshAsset {
  return railing(1, 1);
}

/** 楼梯：宽 1、总高 1、8 级、踏面 0.12（沿 +Z 上行）。 */
function buildArchStair(): MeshAsset {
  return stairFlight(1, 1, 8, 0.12);
}

/** 护岸：长 1、下探 0.5、出水面 0.5、厚 0.25。 */
function buildArchQuay(): MeshAsset {
  return quayWall(1, 0.5, 0.5, 0.25);
}
import { PACKAGE_IDS } from '../shared/package-ids.ts';

/**
 * 程序化人体工学钓竿握把车削网格（总长 1m，沿 Y 轴 [-0.5, 0.5] 居中，含尾堵、掌心隆起、分段腰线与前收口）。
 */
function buildContouredGripMesh(profile: readonly (readonly [number, number])[], segs = 20): MeshAsset {
  const b = new MeshBatch();
  for (let i = 0; i < profile.length - 1; i++) {
    const [y0, r0] = profile[i]!;
    const [y1, r1] = profile[i + 1]!;
    b.surface((u, v) => {
      const a = u * Math.PI * 2;
      const r = r0 + (r1 - r0) * v;
      const y = y0 + (y1 - y0) * v;
      return [Math.cos(a) * r, y, Math.sin(a) * r];
    }, segs, 2, true);
  }
  return b.build();
}

function fpHandParts(): Record<string, MeshAsset | TextureAsset> {
  const boat = buildDockedBoatMeshes(Math.cos(((GameConfig.harborLayout.docked_boat.yaw_deg ?? 180) * Math.PI) / 180) >= 0 ? -1 : 1);
  return {
    ...buildFishingReelMeshes(),
    // 经典软木握把：喇叭尾堵 + 掌心饱满隆起 + 轮座收腰 + 前握微锥
    'mesh/rod_grip': buildContouredGripMesh([
      [-0.50, 0.002], [-0.50, 0.0195], [-0.46, 0.0185], [-0.42, 0.0155],
      [-0.20, 0.0172], [0.05, 0.0178], [0.22, 0.0156], [0.34, 0.0168],
      [0.46, 0.0158], [0.50, 0.0132], [0.50, 0.002],
    ]),
    // 碳素路亚分体 EVA 握把：防滑尾握 + 细腰碳素暴露段 + 人体工学前握
    'mesh/rod_grip_eva': buildContouredGripMesh([
      [-0.50, 0.002], [-0.50, 0.020], [-0.45, 0.019], [-0.30, 0.0162],
      [-0.24, 0.0115], [0.06, 0.0115], [0.12, 0.0165], [0.28, 0.0182],
      [0.44, 0.0158], [0.50, 0.0128], [0.50, 0.002],
    ]),
    // 伸缩矶钓防滑握把：微弧止滑凸节 + 前端收紧套环
    'mesh/rod_grip_telescopic': buildContouredGripMesh([
      [-0.50, 0.002], [-0.50, 0.0182], [-0.42, 0.0165], [-0.15, 0.0168],
      [0.12, 0.0160], [0.32, 0.0155], [0.46, 0.0145], [0.50, 0.0118], [0.50, 0.002],
    ]),
    // 船阶 1：6 m 敞舱小艇船体（放样：船壳 + 舷墙 + 内舱壁 + 舱底一体）
    'mesh/skiff_hull': buildSkiffHull(),
    'mesh/environment_sky': createSphereGeometry(1, 32, 24).unwrap(),
    'mesh/weather_rain': buildRainMesh(),
    // 港口停泊海钓中控艇（多材质分组精细网格：深V双色船体 + 自排水高甲板 + 中控台 + T-Top + 双舷外机）
    ...boat,
    'texture/rain_boat_surface': cookRainSurface(Object.values(boat), {
      size: GameConfig.environment.rain_boat_texture_size,
      bounds: GameConfig.environment.rain_boat_surface_bounds,
      heightMax: GameConfig.environment.rain_boat_surface_height_max_m,
    }),
  };
}

function handBlock(): MeshAsset {
  return createBoxGeometry(0.08, 0.14, 0.04).unwrap();
}

function unitCube(): MeshAsset {
  return createBoxGeometry(1, 1, 1).unwrap();
}

/**
 * 港内模块化零件。策划 §18.3 只允许砼、钢、铝、FRP、玻璃、塑料箱这一套当代材质语言，
 * 所以构件全部是圆柱 / 圆角柱 / 方箱 / 球 / 环这些工业形体，而不是随机盒子。
 */
function harborParts(): Record<string, MeshAsset> {
  return {
    // ── 建筑构件 ──
    // 圆形售货亭：鼓形亭身 + 斜置椭圆顶（概念图的标志性形体）
    'mesh/kiosk_drum': createCylinderGeometry(1.65, 1.72, 2.6, 20).unwrap(),
    'mesh/kiosk_oval_roof': createCylinderGeometry(2.15, 2.15, 0.30, 20).unwrap(),
    'mesh/kiosk_counter_ring': createCylinderGeometry(1.80, 1.80, 0.10, 20).unwrap(),
    // 远处群山/岛屿（低模，做背景剪影）
    'mesh/far_hill': createSphereGeometry(1, 12, 8).unwrap(),
    // 路灯杆与灯头
    'mesh/lamp_pole': createCylinderGeometry(0.055, 0.075, 1, 8).unwrap(),
    'mesh/lamp_head': createBoxGeometry(0.62, 0.10, 0.28).unwrap(),
    // 港口设施
    // 起重吊机：小吊臂（码头装卸用）
    'mesh/crane_base': createCylinderGeometry(0.42, 0.50, 1, 10).unwrap(),
    'mesh/crane_mast': createCylinderGeometry(0.14, 0.17, 1, 8).unwrap(),
    'mesh/crane_jib': createBoxGeometry(0.18, 0.18, 1).unwrap(),
    // 护舷轮胎（挂在码头边缘）
    'mesh/fender_tire': createTorusGeometry(0.28, 0.09, 8, 14).unwrap(),
    // 塑料桶（装饵/机油）
    'mesh/drum_barrel': createCylinderGeometry(0.28, 0.28, 1, 12).unwrap(),
    // 船用零件
    'mesh/boat_console': createBoxGeometry(1, 1, 1).unwrap(),
    'mesh/boat_seat': createBoxGeometry(1, 1, 1).unwrap(),
    'mesh/boat_motor': createBoxGeometry(1, 1, 1).unwrap(),
    'mesh/boat_t_top': createCylinderGeometry(0.05, 0.05, 1, 8).unwrap(),
    'mesh/boat_bimini': createBoxGeometry(1, 1, 1).unwrap(),
    // 栏杆立柱与横杆（1 m 长，沿 Y）
    'mesh/post': createCylinderGeometry(0.035, 0.035, 1, 10).unwrap(),
    // 系缆墩：下粗上细的砼墩
    'mesh/bollard': createCylinderGeometry(0.17, 0.21, 0.62, 12).unwrap(),
    // 系缆墩圆顶
    'mesh/bollard_cap': createSphereGeometry(0.17, 14, 8).unwrap(),
    // H1 FRP 圆角亭体（八边柱，圆角感来自低分段 + 平法线）
    'mesh/kiosk_body': createCylinderGeometry(0.86, 0.92, 1, 8).unwrap(),
    // H1 亭顶（碟形，用扁圆柱）
    'mesh/kiosk_roof': createCylinderGeometry(1.05, 0.95, 0.1, 12).unwrap(),
    // 台面 / 柜体 / 屏框等方件
    'mesh/slab': createBoxGeometry(1, 1, 1).unwrap(),
    // H5 气象杆
    'mesh/mast': createCylinderGeometry(0.055, 0.075, 1, 10).unwrap(),
    // H5 喇叭（锥体）
    'mesh/horn': createConeGeometry(0.16, 0.3, 14).unwrap(),
    // H3 碳素竿（高圆滑度程序化锥形竿节）
    'mesh/rod_blank': createCylinderGeometry(0.012, 0.02, 1, 16).unwrap(),
    'mesh/rod_blank_carbon': createCylinderGeometry(0.010, 0.017, 1, 16).unwrap(),
    'mesh/rod_blank_telescopic': createCylinderGeometry(0.014, 0.022, 1, 16).unwrap(),
    // NPC 躯干（胶囊，肩部最宽处靠额外肩块补足）
    'mesh/npc_torso': createCapsuleGeometry(0.195, 0.36, 6, 14).unwrap(),
    // NPC 肩（横向胶囊）
    'mesh/npc_shoulder': createCapsuleGeometry(0.085, 0.26, 4, 10).unwrap(),
    // NPC 头
    'mesh/npc_head': createSphereGeometry(0.115, 16, 12).unwrap(),
    // NPC 四肢（胶囊，1 m）
    'mesh/npc_limb': createCapsuleGeometry(0.058, 0.86, 4, 10).unwrap(),
    // NPC 前臂/小腿（短胶囊）
    'mesh/npc_forelimb': createCapsuleGeometry(0.05, 0.4, 4, 10).unwrap(),
    // NPC 手
    'mesh/npc_hand': createSphereGeometry(0.055, 12, 8).unwrap(),
    // NPC 脖
    'mesh/npc_neck': createCylinderGeometry(0.055, 0.06, 1, 10).unwrap(),
    // 缆绳（细长圆柱，用于系船）
    'mesh/rope': createCylinderGeometry(0.022, 0.022, 1, 6).unwrap(),
    // 防滑条（薄扁条）
    'mesh/grip_strip': createBoxGeometry(1, 1, 1).unwrap(),
    // NPC 帽顶（半球感的扁球）
    'mesh/npc_cap': createSphereGeometry(0.125, 14, 8).unwrap(),
    // NPC 鞋
    'mesh/npc_shoe': createBoxGeometry(0.11, 0.07, 0.24).unwrap(),
    // 卷尺（环）
    'mesh/tape_ring': createTorusGeometry(0.07, 0.022, 8, 16).unwrap(),
    // ── 岛屿地形 ──
    'mesh/island_sand': buildIslandSand(),
    'mesh/island_grass': buildIslandGrass(),
    'mesh/island_rock_face': buildIslandRock(),
    'mesh/island_seabed': buildIslandSeabed(),
    // ── 植被（真实尺寸烘焙）──
    'mesh/palm_trunk': buildPalmTrunk(6.5),
    'mesh/palm_crown': buildPalmCrown(9, 2.4),
    'mesh/palm_frond': buildPalmFrond(2.4),
    'mesh/bush': createSphereGeometry(0.55, 8, 6).unwrap(),
    'mesh/grass_tuft': buildGrassTuft(),
    'mesh/reef_rock': buildRocks(),
    'mesh/sea_cliff': buildSeaCliff(),
    'mesh/offshore_rock': buildOffshoreRock(),
    // ── 建筑构件（单位尺寸，用 Transform 缩放）──
    // 墙：1×1×1 但带正确绕向，靠缩放成具体尺寸（比 createBoxGeometry 省一倍的网格变体）
    'mesh/arch_wall': buildArchWall(),
    'mesh/arch_roof_gable': buildArchGableRoof(),
    'mesh/arch_roof_hip': buildArchHipRoof(),
    'mesh/arch_canopy': buildArchCanopy(),
    'mesh/arch_window': buildArchWindow(),
    'mesh/arch_column': buildArchColumn(),
    'mesh/arch_railing': buildArchRailing(),
    'mesh/arch_stair': buildArchStair(),
    'mesh/arch_quay': buildArchQuay(),
    // ── 定尺建筑部件（避免缩放变形）──
    // 收购亭：跨度 2.4、长 3.2、脊高 0.85
    'mesh/roof_buy': archGable(2.4, 3.2, 0.85),
    // 钓具店：跨度 4.0、长 5.0、脊高 1.15（最显眼的屋顶）
    'mesh/roof_shop': archGable(4.0, 5.0, 1.15),
    // 雨棚：店铺 3.9×1.9 挑出、终端 2.5×1.5
    'mesh/canopy_shop': archCanopySized(3.9, 1.9, 0.42),
    'mesh/canopy_task': archCanopySized(2.5, 1.5, 0.34),
    // 栏杆段（护岸后沿，1/6 平台宽）
    'mesh/rail_quay': archRailingSized(2.2),
    // 台阶：店铺门口 2 级、护岸下水梯
    'mesh/stair_shop': archStairSized(2.0, 0.25, 2, 0.30),
    'mesh/stair_quay': archStairSized(1.4, 0.55, 4, 0.28),
  };
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.geometry,
  build: () =>
    ok({
      // 岛屿尺寸来自配表，必须在生成地形网格前写入。
      ...(() => {
        const layout = GameConfig.harborLayout as {
          island?: { radius_m?: number; peak_m?: number };
        };
        configureIsland(layout.island?.radius_m ?? 30, layout.island?.peak_m ?? 6.0);
        return {};
      })(),
      // 单层海面：半径必须超过相机 far（24 km），否则海面边缘会出现在视锥内。
      'mesh/unit_cube': unitCube(),
      'mesh/hand': handBlock(),
      'mesh/rod': handBlock(),
      'mesh/fish_silvery': buildFishMesh('silvery'),
      'mesh/fish_pomfret': buildFishMesh('pomfret'),
      'mesh/fish_perch': buildFishMesh('perch'),
      'mesh/fish_bream': buildFishMesh('bream'),
      'mesh/fish_mackerel': buildFishMesh('mackerel'),
      'mesh/fish_cod': buildFishMesh('cod'),
      'mesh/fish_mahi': buildFishMesh('mahi'),
      'mesh/fish_billfish': buildFishMesh('billfish'),
      'mesh/fish_tuna': buildFishMesh('tuna'),
      ...Object.fromEntries(reefFishVariants.map(variant => [
        `mesh/reef_fish/${variant.id}`, buildFishMesh(variant.family, {
          rings: GameConfig.seabedEcology.reef_fish_body_rings,
          segments: GameConfig.seabedEcology.reef_fish_body_segments,
        }),
      ])),
      'mesh/fishing_bobber': buildBobberMesh(),
      'mesh/water_ripple': buildWaterRippleMesh(),
      'mesh/offshore_gunwale': buildOffshoreGunwaleMesh(),
      'mesh/boat_spray_port': buildBoatChineSprayMesh(-1),
      'mesh/boat_spray_stbd': buildBoatChineSprayMesh(1),
      'mesh/boat_rooster_tail': buildBoatRoosterTailMesh(),
      'mesh/boat_wake_patch': buildBoatWakePatchMesh(),
      'mesh/boat/cockpit_water': buildCockpitWaterMesh(),
      'mesh/boat/anchor': buildBoatAnchorMesh(),
      'mesh/boat/splash_droplet': buildBoatSplashDropletMesh(),
      'mesh/guide_down_arrow': buildDownwardArrowMesh(),
      'mesh/guide_beacon_ring': buildBeaconRingMesh(),
      'mesh/guide_compass_arrow': buildCompassArrowMesh(),
      'mesh/guide_ground_chevron': buildGroundChevronMesh(),
      'mesh/guide_arc_segment': buildGuideArcSegmentMesh(),
      ...fpHandParts(),
      ...harborParts(),
      ...(() => {
        const harbor = buildReferenceHarborMeshes();
        return { ...harbor, 'texture/rain_surface': cookRainSurface(Object.values(harbor)) };
      })(),
      ...buildSeabedEcologyMeshes(),
      ...buildReferenceHumanMeshes(),
      ...buildTackleBossMeshes(),
      ...buildTackleDoorMeshes(),
      ...buildFishBuyerBossMeshes(),
    }),
});
