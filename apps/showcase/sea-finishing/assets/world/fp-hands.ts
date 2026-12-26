import type { SceneEntity } from '@forgeax/engine/types';
import type { AssetGuid } from '@forgeax/engine/pack/guid';
import { guidText } from '../shared/asset-refs.ts';
import { isFirstPersonHandEntity } from '../shared/fishing-channel.ts';
import { fishingPose, pose, rig, v3, type Pose } from '../fp/fishing-pose.ts';
import { hookedTackleKeys } from '../fp/hooked-fish.ts';
import { GUIDE_TURN_ARC_SEGMENTS } from '../geometry/guide-mesh.ts';
import { GameConfig, fishSpeciesRows, type FishMeshFamily } from '../shared/game-config.ts';
import { departureWakeKeys } from '../shared/departure-wake.ts';

export const SEA_SCHOOL_FAMILIES: readonly FishMeshFamily[] = [
  'silvery', 'silvery', 'silvery', 'silvery',
  'perch', 'perch', 'perch', 'perch',
  'cod', 'cod',
  'tuna', 'tuna',
  'billfish', 'billfish',
];

export const CATCH_FAMILIES: readonly FishMeshFamily[] = ['silvery', 'pomfret', 'perch', 'bream', 'mackerel', 'cod', 'mahi', 'billfish', 'tuna'];

export type FpHandMeshKey =
  | 'mesh/rod_blank' | 'mesh/rod_blank_carbon' | 'mesh/rod_blank_telescopic'
  | 'mesh/rod_grip' | 'mesh/rod_grip_eva' | 'mesh/rod_grip_telescopic'
  | 'mesh/slab' | 'mesh/tape_ring' | 'mesh/rope' | 'mesh/npc_hand'
  | 'mesh/fp_reel_body' | 'mesh/fp_reel_spool' | 'mesh/fp_reel_rotor' | 'mesh/fp_reel_knob'
  | 'mesh/fish_silvery' | 'mesh/fish_pomfret' | 'mesh/fish_perch' | 'mesh/fish_bream' | 'mesh/fish_mackerel' | 'mesh/fish_cod' | 'mesh/fish_mahi' | 'mesh/fish_billfish' | 'mesh/fish_tuna'
  | 'mesh/fishing_bobber' | 'mesh/water_ripple' | 'mesh/offshore_gunwale'
  | 'mesh/boat_spray_port' | 'mesh/boat_spray_stbd' | 'mesh/boat_rooster_tail' | 'mesh/boat_wake_patch'
  | 'mesh/guide_down_arrow' | 'mesh/guide_beacon_ring' | 'mesh/guide_compass_arrow' | 'mesh/guide_ground_chevron' | 'mesh/guide_arc_segment';

export type FpHandMaterialKey =
  | 'material/rod' | 'material/rod_carbon' | 'material/rod_telescopic'
  | 'material/rod_grip_eva' | 'material/rod_grip_olive' | 'material/rod_cork'
  | 'material/reel' | 'material/reel_carbon' | 'material/reel_olive' | 'material/reel_metal'
  | 'material/fishing_line'
  | 'material/fish_silvery' | 'material/fish_pomfret' | 'material/fish_perch' | 'material/fish_bream' | 'material/fish_mackerel' | 'material/fish_cod' | 'material/fish_mahi' | 'material/fish_billfish' | 'material/fish_tuna'
  | 'material/fishing_bobber' | 'material/water_ripple' | 'material/boat_wake' | 'material/boat_spray' | 'material/frp_white'
  | 'material/boat_console_dark'
  | 'material/guide_gold' | 'material/guide_aligned' | 'material/guide_ring' | 'material/guide_ground'
  | 'material/guide_cast_arrow' | 'material/guide_cast_ring';

export function buildFpHands(
  meshes: Record<string, AssetGuid>,
  materials: Record<string, AssetGuid>,
): Record<string, SceneEntity> {
  const out: Record<string, SceneEntity> = {};
  const poses = fishingPose(0, 0, rig.idle_bend_m, 0);
  const add = (key: string, mesh: FpHandMeshKey, material: FpHandMaterialKey, transform: Pose, parent?: string) => {
    out[key] = {
      components: {
        Name: { value: key },
        Transform: transform,
        ...(parent ? { ChildOf: { parent } } : {}),
        MeshFilter: { assetHandle: guidText(meshes[mesh]) },
        MeshRenderer: { materials: [guidText(materials[material])] },
      },
    };
  };

  out.fp_fishing_rig = {
    components: {
      Name: { value: 'FPFishingRig' },
      Transform: poses.fp_fishing_rig!,
      ChildOf: { parent: 'fp_camera' },
    },
  };

  for (const [key, transform] of Object.entries(poses)) {
    if (key === 'fp_fishing_rig' || isFirstPersonHandEntity(key)) continue;
    let mesh: FpHandMeshKey = 'mesh/rope';
    let material: FpHandMaterialKey = 'material/reel';
    if (key === 'fp_rod_grip') { mesh = 'mesh/rod_grip'; material = 'material/rod_cork'; }
    else if (key.startsWith('fp_rod_')) { mesh = 'mesh/rod_blank'; material = 'material/rod'; }
    else if (key.startsWith('fp_guide_')) mesh = 'mesh/tape_ring';
    else if (key === 'fp_reel_body' || key === 'fp_reel_spool' || key === 'fp_reel_rotor' || key === 'fp_reel_knob') mesh = `mesh/${key}`;
    if (key === 'fp_reel_knob') material = 'material/rod_cork';
    if (key === 'fp_reel_spool' || key === 'fp_reel_rotor' || key.startsWith('fp_band_')) material = 'material/reel_metal';
    if (key.startsWith('fp_thread_') || key === 'fp_idle_leader') material = 'material/fishing_line';
    if (key.startsWith('fp_idle_hook_')) material = 'material/reel_metal';
    add(key, mesh, material, transform, 'fp_fishing_rig');
  }

  const profiles = {
    carbon: { blank: 'mesh/rod_blank_carbon', grip: 'mesh/rod_grip_eva', blankMaterial: 'material/rod_carbon', gripMaterial: 'material/rod_grip_eva', reelMaterial: 'material/reel_carbon' },
    telescopic: { blank: 'mesh/rod_blank_telescopic', grip: 'mesh/rod_grip_telescopic', blankMaterial: 'material/rod_telescopic', gripMaterial: 'material/rod_grip_olive', reelMaterial: 'material/reel_olive' },
  } as const;
  for (const style of ['carbon', 'telescopic'] as const) {
    const profile = profiles[style];
    for (let i = 0; i < rig.rod_segments; i++) add(`fp_variant_${style}_rod_${i}`, profile.blank, profile.blankMaterial, poses[`fp_rod_${i}`]!, 'fp_fishing_rig');
    add(`fp_variant_${style}_grip`, profile.grip, profile.gripMaterial, poses.fp_rod_grip!, 'fp_fishing_rig');
    add(`fp_variant_${style}_reel_body`, 'mesh/fp_reel_body', profile.reelMaterial, poses.fp_reel_body!, 'fp_fishing_rig');
    add(`fp_variant_${style}_reel_foot`, 'mesh/rope', profile.reelMaterial, poses.fp_reel_foot!, 'fp_fishing_rig');
    add(`fp_variant_${style}_reel_axle`, 'mesh/rope', profile.reelMaterial, poses.fp_reel_axle!, 'fp_fishing_rig');
    add(`fp_variant_${style}_reel_handle`, 'mesh/rope', profile.gripMaterial, poses.fp_reel_handle!, 'fp_fishing_rig');
    add(`fp_variant_${style}_reel_knob`, 'mesh/fp_reel_knob', profile.gripMaterial, poses.fp_reel_knob!, 'fp_fishing_rig');
    add(`fp_variant_${style}_reel_spool`, 'mesh/fp_reel_spool', 'material/reel_metal', poses.fp_reel_spool!, 'fp_fishing_rig');
    add(`fp_variant_${style}_reel_rotor`, 'mesh/fp_reel_rotor', 'material/reel_metal', poses.fp_reel_rotor!, 'fp_fishing_rig');
    for (let i = 0; i < rig.detail.gripBandCount; i++) add(`fp_variant_${style}_band_${i}`, 'mesh/rope', profile.gripMaterial, poses[`fp_band_${i}`]!, 'fp_fishing_rig');
    for (const [key, transform] of Object.entries(poses)) {
      if (key.startsWith('fp_guide_')) add(`fp_variant_${style}_${key}`, 'mesh/tape_ring', 'material/reel_metal', transform, 'fp_fishing_rig');
      else if (key.startsWith('fp_stem_')) add(`fp_variant_${style}_${key}`, 'mesh/rope', profile.reelMaterial, transform, 'fp_fishing_rig');
    }
  }

  // 鱼线分段
  for (let i = 0; i < rig.line_segments; i++) {
    add(`fishing_line_${i}`, 'mesh/rope', 'material/fishing_line', pose([0, 0, 0], [0, 0, 0, 1], [0, 0, 0]));
  }
  for (const key of hookedTackleKeys) {
    add(key, 'mesh/rope', key === 'fishing_hook_leader' ? 'material/fishing_line' : 'material/reel_metal', pose([0, 0, 0], [0, 0, 0, 1], [0, 0, 0]));
  }

  // 程序化双锥浮漂 + 落水/咬钩双涟漪环
  add('fishing_float', 'mesh/fishing_bobber', 'material/fishing_bobber', pose([0, 0, 0], [0, 0, 0, 1], [0, 0, 0]));
  add('fishing_ripple', 'mesh/water_ripple', 'material/water_ripple', pose([0, 0, 0], [0, 0, 0, 1], [0, 0, 0]));
  add('fishing_ripple_b', 'mesh/water_ripple', 'material/water_ripple', pose([0, 0, 0], [0, 0, 0, 1], [0, 0, 0]));

  // 五大品系程序化上钩鱼（含默认 fishing_catch 别名，兼容既有检测）
  add('fishing_catch', 'mesh/fish_silvery', 'material/fish_silvery', pose([0, 0, 0], [0, 0, 0, 1], [0, 0, 0]));
  for (const family of CATCH_FAMILIES) {
    add(`fishing_catch_${family}`, `mesh/fish_${family}`, `material/fish_${family}`, pose([0, 0, 0], [0, 0, 0, 1], [0, 0, 0]));
  }
  add('museum_backdrop', 'mesh/slab', 'material/boat_console_dark', pose([0, 0, -3], [0, 0, 0, 1], [0, 0, 0]), 'fp_camera');
  out.museum_backdrop = {
    components: {
      ...out.museum_backdrop!.components,
      ShadowParticipation: { cast: false, receive: false },
    },
  };
  for (const species of fishSpeciesRows) {
    const key = `museum_fish_${species.id}`;
    add(key, `mesh/fish_${species.mesh_family}`, `material/fish_${species.mesh_family}`, pose([0, 0, -3], [0, 0, 0, 1], [0, 0, 0]), 'fp_camera');
    out[key] = {
      components: {
        ...out[key]!.components,
        ShadowParticipation: { cast: false, receive: false },
      },
    };
  }
  out.museum_light = {
    components: {
      Name: { value: 'MuseumAquariumLight' },
      Transform: pose([0, -200, 0]),
      ChildOf: { parent: 'fp_camera' },
      PointLight: { color: [0.94, 0.98, 1.0], intensity: 2.2, range: 2.5 },
    },
  };

  // 海中实时游动的 14 条程序化鱼群（在码头浅海和出海钓点周围水域可见游动）
  for (let i = 0; i < SEA_SCHOOL_FAMILIES.length; i++) {
    const family = SEA_SCHOOL_FAMILIES[i]!;
    add(`sea_fish_${i}`, `mesh/fish_${family}`, `material/fish_${family}`, pose([0, -50, 0], [0, 0, 0, 1], [0, 0, 0]));
  }

  // 出海第一人称局部玻璃钢船舷（出海时激活并随海浪摇晃，码头岸钓时隐藏）
  add('offshore_gunwale', 'mesh/offshore_gunwale', 'material/frp_white', pose([0, -100, 0], [0, 0, 0, 1], [0, 0, 0]));

  // 乘船出海启航破浪水花及逐片贴合海面的碎泡沫尾流。
  const addWakePart = (key: string, mesh: FpHandMeshKey, mat: FpHandMaterialKey) => {
    add(key, mesh, mat, pose([0, -100, 0], [0, 0, 0, 1], [0, 0, 0]));
    // Only the first hidden instance of each material needs to prepare its pipeline.
    const preparePipelines = GameConfig.fp.prepare_voyage_pipelines && (key === 'depart_spray_port' || key === 'depart_rooster');
    out[key] = {
      components: {
        ...out[key]!.components,
        MeshRenderer: { materials: [guidText(materials[mat])], preparePipelines },
        ShadowParticipation: { cast: false, receive: false },
      },
    };
  };
  addWakePart('depart_spray_port', 'mesh/boat_spray_port', 'material/boat_spray');
  addWakePart('depart_spray_stbd', 'mesh/boat_spray_stbd', 'material/boat_spray');
  addWakePart('depart_rooster', 'mesh/boat_rooster_tail', 'material/boat_wake');
  for (const key of departureWakeKeys) addWakePart(key, 'mesh/boat_wake_patch', 'material/boat_wake');

  // 结算观察窗后面的深色挡板，避免 3D 鱼后面露出码头
  add('reward_backdrop', 'mesh/slab', 'material/boat_console_dark', pose([0, -50, 0], [0, 0, 0, 1], [0, 0, 0]));
  out.reward_backdrop = {
    components: {
      ...out.reward_backdrop!.components,
      ShadowParticipation: { cast: false, receive: false },
    },
  };

  // 新手 3D 空间引导：地面跳动向下大箭头 + 呼吸光圈 + 海面翠青抛竿靶标 + 主角眼前方向指引双态箭头
  add('guide_beacon_arrow', 'mesh/guide_down_arrow', 'material/guide_gold', pose([0, -100, 0], [0, 0, 0, 1], [0, 0, 0]));
  add('guide_beacon_ring', 'mesh/guide_beacon_ring', 'material/guide_ring', pose([0, -100, 0], [0, 0, 0, 1], [0, 0, 0]));
  add('guide_cast_arrow', 'mesh/guide_down_arrow', 'material/guide_cast_arrow', pose([0, -100, 0], [0, 0, 0, 1], [0, 0, 0]));
  add('guide_cast_ring', 'mesh/guide_beacon_ring', 'material/guide_cast_ring', pose([0, -100, 0], [0, 0, 0, 1], [0, 0, 0]));
  add('guide_compass_turn', 'mesh/guide_compass_arrow', 'material/guide_gold', pose([0, -100, 0], [0, 0, 0, 1], [0, 0, 0]));
  add('guide_compass_aligned', 'mesh/guide_compass_arrow', 'material/guide_aligned', pose([0, -100, 0], [0, 0, 0, 1], [0, 0, 0]));
  for (let i = 0; i < GUIDE_TURN_ARC_SEGMENTS; i++) {
    add(`guide_arc_turn_${i}`, 'mesh/guide_arc_segment', 'material/guide_gold', pose([0, -100, 0], [0, 0, 0, 1], [0, 0, 0]));
    add(`guide_arc_aligned_${i}`, 'mesh/guide_arc_segment', 'material/guide_aligned', pose([0, -100, 0], [0, 0, 0, 1], [0, 0, 0]));
  }

  for (let i = 0; i < GameConfig.tutorialNavigation.ground_arrow_count; i++) {
    const key = `guide_route_arrow_${i}`;
    add(key, 'mesh/guide_ground_chevron', 'material/guide_ground', pose([0, -100, 0], [0, 0, 0, 1], [0, 0, 0]));
    out[key] = { components: { ...out[key]!.components, ShadowParticipation: { cast: false, receive: false } } };
  }
  for (const key of ['guide_beacon_arrow', 'guide_beacon_ring', 'guide_cast_arrow', 'guide_cast_ring']) {
    out[key] = { components: { ...out[key]!.components, ShadowParticipation: { cast: false, receive: false } } };
  }

  out.fp_fill_light = {
    components: {
      Name: { value: 'FpFillLight' },
      Transform: pose(v3(rig.fill_position)),
      ChildOf: { parent: 'fp_camera' },
      PointLight: { color: rig.fill_color, intensity: rig.fill_intensity, range: rig.fill_range_m },
    },
  };
  return out;
}
