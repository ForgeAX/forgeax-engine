import { quat } from '@forgeax/engine/math';
import { definePack } from '@forgeax/engine/pack/source';
import {
  Camera,
  DirectionalLight,
  Fog,
  MeshFilter,
  MeshRenderer,
  perspective,
  PointLight,
  SkyboxBackground,
  Skylight,
  ShadowParticipation,
  TONEMAP_ACES_FILMIC,
  Visibility,
  VisibilityStateValue,
} from '@forgeax/engine/render';
import { ChildOf, Name, Transform } from '@forgeax/engine/scene';
import type { SceneAsset, SceneEntity } from '@forgeax/engine/types';
import { err, ok } from '@forgeax/engine/types';
import { WaterBodyInstance, WaterZoneInstance, WaterTerrainProvider, WaterExclusionVolume } from '@forgeax/engine/water';

import { cookProceduralSky } from '../environment/procedural-sky.ts';
import { ambientReferencePhase } from '../shared/environment-cycle.ts';
import { buildHarborWorkers } from './harbor-workers.ts';
import { assetGuid, guidText } from '../shared/asset-refs.ts';
import { PACKAGE_IDS } from '../shared/package-ids.ts';
import { EA } from '../shared/ea-look.ts';
import { skyPhase, sunOutgoing } from '../shared/sky-look.ts';
import { GameConfig, HarborReference } from '../shared/game-config.ts';
import { buildReferenceHarbor } from './reference-harbor.ts';
import { seabedPlan, seabedRegions } from '../geometry/seabed-ecology.ts';
import { reefFishAt, reefFishHorizontalAt, reefFishPlan } from '../shared/reef-fish.ts';
import type { HarborLayout } from './harbor-layout.ts';
import { dockedBoatBoarding } from '../shared/harbor-boarding.ts';
import { buildFpHands } from './fp-hands.ts';
import { BOAT_COCKPIT, bowAnchorRoller, cockpitHalfWidthAt, DOCKED_BOAT_PARTS, type DockedBoatPartKey } from '../geometry/boat-hull.ts';
import { oceanGuidText } from '../shared/native-ocean.ts';

/** 相机注视点：直接读配表布局（harbor_scene_layout.camera.look_at）。 */
function harborCameraLookAt(): [number, number, number] {
  const cfg = GameConfig.harborLayout as unknown as {
    camera?: { look_at?: [number, number, number] };
  };
  return cfg.camera?.look_at ?? [0, 8, 48];
}

type Layout = {
  readonly island: {
    readonly center: readonly [number, number, number];
    readonly radius_m: number;
    readonly peak_m: number;
  };
  readonly quay: {
    readonly deck_y: number;
    readonly arc_start_deg: number;
    readonly arc_end_deg: number;
    readonly inner_radius_m: number;
    readonly outer_radius_m: number;
    readonly wall_below_m: number;
    readonly wall_above_m: number;
  };
  readonly pier: {
    readonly length_m: number;
    readonly width_m: number;
    readonly deck_y: number;
    readonly angle_deg: number;
  };
  readonly hotspots: readonly {
    readonly id: string;
    readonly arc_deg: number;
    readonly radius_frac: number;
  }[];
};

const CONTINUOUS_HDR = assetGuid(PACKAGE_IDS.sceneData, 'equirect/continuous_environment');


function entity(key: string, name: string, body: SceneEntity): readonly [string, SceneEntity] {
  return [key, { ...body, components: { Name: { value: name }, ...body.components } }];
}

/**
 * 港口系泊海钓中控艇（策划 §18.4，程序化多材质分批烘焙）。
 *
 * 船体采用深 V 船底 + 双色船壳 + 自排水高甲板（局部 y=0.42m，乘 scale 后严格高于海平面 y=0，
 * 即使在浪涌摇摆下也能通过深度缓冲彻底阻挡海面穿入船舱），配合流线中控台、T-Top 硬顶、
 * 雷达圆罩、双人驾驶靠椅、船艏 U 形软包坐垫、全周橡胶护舷条与双 150HP 流线舷外机。
 */
function buildDockedBoat(): Record<string, SceneEntity> {
  const layoutCfg = GameConfig.harborLayout as unknown as HarborLayout;
  const cfg = layoutCfg.docked_boat;
  // 船靠在码头右舷外侧（水面）：与码头平行，按配表 yaw_deg 朝向。
  const [bx, , bz] = dockedBoatBoarding().pivot;
  const boatScale = cfg.scale ?? 1.3;
  // 吃水深度从配表读取：龙骨在水下 draft_m，自排水主甲板严格高于水面 y=0。
  const by = -(cfg.draft_m ?? 0.32);
  const yaw = (cfg.yaw_deg * Math.PI) / 180;
  const boatQuat: [number, number, number, number] = [0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2)];

  const mat = (name: string) => guidText(assetGuid(PACKAGE_IDS.materials, `material/${name}`));
  const partMaterials: Record<DockedBoatPartKey, string> = {
    hull: mat(cfg.hull_material || 'hull_gelcoat'),
    amber: mat('boat_amber'),
    navy: mat(cfg.navy_material || 'boat_navy'),
    bottom: mat(cfg.bottom_material || 'boat_antifouling'),
    deck: mat(cfg.deck_material || 'boat_deck_teak'),
    rub_rail: mat(cfg.rub_rail_material || 'boat_rub_rail'),
    cushion: mat(cfg.cushion_material || 'boat_cushion'),
    console_dark: mat(cfg.console_dark_material || 'boat_console_dark'),
    screen: mat('screen_glow'),
    stainless: mat(cfg.stainless_material || 'stainless'),
    windshield: mat(cfg.windshield_material || 'boat_windshield'),
    motor_cowl: mat(cfg.motor_material || 'boat_motor_cowl'),
    motor_accent: mat(cfg.motor_accent_material || 'boat_motor_accent'),
    nav_red: mat('boat_nav_red'),
    nav_green: mat('boat_nav_green'),
    nav_white: mat('boat_nav_white'),
    fender: mat('boat_fender'),
    rope: mat('boat_rope'),
    rod: mat('rod_carbon'),
  };

  const out: Record<string, SceneEntity> = {};
  for (const part of DOCKED_BOAT_PARTS) {
    const isTransparent = part === 'windshield';
    out[`docked_boat_${part}`] = {
      components: {
        Name: { value: `DockedBoat_${part}` },
        Transform: {
          pos: [bx, by, bz],
          quat: boatQuat,
          scale: [boatScale, boatScale, boatScale],
        },
        MeshFilter: { assetHandle: guidText(assetGuid(PACKAGE_IDS.geometry, `mesh/boat/${part}`)) },
        MeshRenderer: { materials: [partMaterials[part]] },
        ...(isTransparent ? { ShadowParticipation: { cast: false, receive: false } } : {}),
      },
    };
  }
  return out;
}

/**
 * 系泊小艇：船阶 1「6 m Open Skiff」（策划 §18.4）。
 */
function seaScene(): SceneAsset {
  const phase = skyPhase();
  const sunDir = sunOutgoing();
  const hdr = guidText(CONTINUOUS_HDR);
  const layoutCfg = GameConfig.harborLayout as unknown as HarborLayout;
  const pierCfg = layoutCfg.pier;
  const islandC = layoutCfg.island.center;
  // 出生时的相机：站在 L 形码头主臂的中央通道上，朝海（-Z）看。
  // 左手是建筑与岸墙，右手是敞开的航道——这是概念图的构图。
  const camCfg = layoutCfg.camera;
  const camX = islandC[0] + (camCfg.stand_x_offset_m ?? 0);
  const boatZ = camCfg.stand_z;
  const eye = camCfg.height_m;
  const lookAt = camCfg.look_at ?? harborCameraLookAt();
  const camRot = Array.from(
    quat.fromLookAt(quat.create(), [camX, eye, boatZ], lookAt, [0, 1, 0]),
  ) as [number, number, number, number];
  const elev = phase?.sun_elevation_deg ?? EA.sunElevationDeg;
  const sunWarmth = elev > 0 && elev < 18 ? 1 - elev / 18 : 0;
  const noon = elev >= 18;
  // EA south_bay Sun: light_color = (0.9168, 0.8258, 0.7088), light_energy = 3.2
  const sunColor: [number, number, number] = noon
    ? [...EA.sunColorSrgb]
    : [
        EA.sunColorSrgb[0] * (0.65 + sunWarmth * 0.35),
        EA.sunColorSrgb[1] * (0.7 + sunWarmth * 0.3),
        EA.sunColorSrgb[2] * (0.55 + (1 - sunWarmth) * 0.45),
      ];
  // EA Environment: fog_light_color = (0.46, 0.58, 0.74), fog_density = 0.0007,
  // fog_sun_scatter = 0.08, fog_aerial_perspective = 1.0, fog_sky_affect = 0.0
  const fogDensity = noon ? EA.fogDensity : EA.fogDensity * ((phase?.fog_density ?? 0.007) / 0.007);

  const core: Record<string, SceneEntity> = Object.fromEntries([
    entity('ocean_zone', 'OceanZone', {
      components: { Transform: {}, WaterZoneInstance: { zone: oceanGuidText('zone/ocean') } },
    }),
    entity('open_sea', 'OpenSea', {
      components: {
        Transform: { pos: [0, 0, 0], quat: [0, 0, 0, 1] },
        WaterBodyInstance: { body: oceanGuidText('body/ocean') },
      },
    }),
    entity('sea_fog', 'SeaFog', {
      components: {
        Transform: { pos: [0, 0, 0], quat: [0, 0, 0, 1] },
        // EA Environment：fog_light_color (0.46, 0.58, 0.74)、density 0.0007、
        // sun_scatter 0.08、aerial_perspective 1.0、sky_affect 0.0。
        Fog: {
          color: [...EA.fogLightSrgb],
          density: fogDensity,
          heightFalloff: 0.006,
          maxOpacity: 0.9,
          skyOpacity: 0,
          sunScatter: EA.fogSunScatter,
        },
      },
    }),
    entity('sun', 'Sun', {
      components: {
        Transform: { pos: [0, 50, 0], quat: [0, 0, 0, 1] },
        DirectionalLight: {
          castShadow: HarborReference.lighting.castShadow,
          cascadeCount: HarborReference.lighting.cascadeCount,
          mapSize: HarborReference.lighting.mapSize,
          shadowDistance: HarborReference.lighting.shadowDistance,
          splitLambda: HarborReference.lighting.splitLambda,
          cascadeBlend: HarborReference.lighting.cascadeBlend,
          depthBias: HarborReference.lighting.depthBias,
          normalBias: HarborReference.lighting.normalBias,
          shadowFilter: HarborReference.lighting.shadowFilter,
          color: sunColor,
          // EA light_energy = 3.2。
          intensity: EA.sunEnergy,
          direction: [...sunDir],
        },
      },
    }),
    entity('skylight', 'Skylight', {
      components: {
        Transform: { pos: [0, 0, 0], quat: [0, 0, 0, 1] },
        Skylight: {
          equirect: hdr,
          intensity: GameConfig.proceduralSky.ambient_energy,
          color: [1, 1, 1],
        },
      },
    }),
    entity('skybox', 'Skybox', {
      components: {
        Transform: { pos: [0, 0, 0], quat: [0, 0, 0, 1] },
        SkyboxBackground: { equirect: hdr },
      },
    }),
    entity('environment_sky', 'EnvironmentSky', {
      components: {
        Transform: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [GameConfig.environment.sky_radius_m, GameConfig.environment.sky_radius_m, GameConfig.environment.sky_radius_m] },
        MeshFilter: { assetHandle: guidText(assetGuid(PACKAGE_IDS.geometry, 'mesh/environment_sky')) },
        MeshRenderer: { materials: [guidText(assetGuid(PACKAGE_IDS.materials, 'material/environment_sky'))] },
        ShadowParticipation: { cast: false, receive: false },
      },
    }),
    entity('night_fill', 'NightFill', {
      components: {
        Transform: { pos: [0, 0, 0], quat: [0, 0, 0, 1] },
        DirectionalLight: { castShadow: false, intensity: 0, color: GameConfig.environment.night_light_color as [number, number, number], direction: GameConfig.environment.night_light_direction as [number, number, number] },
      },
    }),
    entity('lightning_light', 'LightningLight', {
      components: {
        Transform: { pos: [0, 0, 0], quat: [0, 0, 0, 1] },
        DirectionalLight: { castShadow: false, intensity: 0, color: GameConfig.environment.lightning_color as [number, number, number], direction: [0, -1, 0] },
      },
    }),
    entity('fp_camera', 'SeaFPCamera', {
      components: {
        Transform: {
          pos: [camX, eye, boatZ],
          scale: [1, 1, 1],
          quat: camRot,
        },
        Camera: {
          ...perspective({
            fov: (GameConfig.fp.fov_deg * Math.PI) / 180,
            // 关闭引擎的 autoAspect：它每帧用可能过期的画布尺寸覆写 aspect，
            // 实测会写成 0.9789 而画布真实比例是 1.4123，画面因此被非等比拉伸。
            // 真实比例由 fp-rig 每帧写入。
            aspect: 1,
            autoAspect: false,
            near: 0.08,
            far: EA.farM,
          }),
          // EA Environment：tonemap_mode = 3 (ACES)、tonemap_exposure = 1.15、tonemap_white = 6.0。
          tonemap: TONEMAP_ACES_FILMIC,
          antialias: HarborReference.lighting.aa,
          exposure: 1.15,
          // EA glow_enabled / glow_intensity 0.1 / glow_strength 0.5 / glow_bloom 0.01：
          // 只让太阳与浪尖波光轻微发光。
          bloom: 1,
          bloomQuality: HarborReference.lighting.bloomQuality,
          bloomThreshold: 1.6,
          bloomIntensity: 0.12,
          bloomSmoothWidth: 0.5,
          bloomRadius: 0.15,
          clearColor: noon ? [0.46, 0.58, 0.74, 1] : [0.02, 0.04, 0.07, 1],
        },
      },
    }),
    entity('weather_rain', 'WeatherRain', {
      components: {
        Transform: { pos: [0, 0, 0], quat: [0, 0, 0, 1] },
        Visibility: { state: VisibilityStateValue.hidden },
        MeshFilter: { assetHandle: guidText(assetGuid(PACKAGE_IDS.geometry, 'mesh/weather_rain')) },
        MeshRenderer: { materials: [guidText(assetGuid(PACKAGE_IDS.materials, 'material/weather_rain'))] },
        ShadowParticipation: { cast: false, receive: false },
      },
    }),
    // 玩家的小艇不再挂在相机下（那样等于「人站在船外」）。
    // 它作为独立实体系泊在码头旁的水面，见 buildDockedBoat。
  ]);
  for (const [index, position] of GameConfig.environment.night_lamp_positions.entries()) {
    core[`night_lamp_${index}`] = {
      components: {
        Transform: { pos: position, quat: [0, 0, 0, 1] },
        PointLight: { intensity: 0, color: GameConfig.environment.night_lamp_color, range: GameConfig.environment.night_lamp_range_m },
      },
    };
  }

  // 第一人称只挂程序化鱼竿与渔轮；手臂和手部实体不创建。
  const hands = buildFpHands(
    {
      'mesh/fp_reel_body': assetGuid(PACKAGE_IDS.geometry, 'mesh/fp_reel_body'),
      'mesh/fp_reel_spool': assetGuid(PACKAGE_IDS.geometry, 'mesh/fp_reel_spool'),
      'mesh/fp_reel_rotor': assetGuid(PACKAGE_IDS.geometry, 'mesh/fp_reel_rotor'),
      'mesh/fp_reel_knob': assetGuid(PACKAGE_IDS.geometry, 'mesh/fp_reel_knob'),
      'mesh/rod_blank': assetGuid(PACKAGE_IDS.geometry, 'mesh/rod_blank'),
      'mesh/rod_blank_carbon': assetGuid(PACKAGE_IDS.geometry, 'mesh/rod_blank_carbon'),
      'mesh/rod_blank_telescopic': assetGuid(PACKAGE_IDS.geometry, 'mesh/rod_blank_telescopic'),
      'mesh/rod_grip': assetGuid(PACKAGE_IDS.geometry, 'mesh/rod_grip'),
      'mesh/rod_grip_eva': assetGuid(PACKAGE_IDS.geometry, 'mesh/rod_grip_eva'),
      'mesh/rod_grip_telescopic': assetGuid(PACKAGE_IDS.geometry, 'mesh/rod_grip_telescopic'),
      'mesh/slab': assetGuid(PACKAGE_IDS.geometry, 'mesh/slab'),
      'mesh/tape_ring': assetGuid(PACKAGE_IDS.geometry, 'mesh/tape_ring'),
      'mesh/rope': assetGuid(PACKAGE_IDS.geometry, 'mesh/rope'),
      'mesh/npc_hand': assetGuid(PACKAGE_IDS.geometry, 'mesh/npc_hand'),
      'mesh/fish_silvery': assetGuid(PACKAGE_IDS.geometry, 'mesh/fish_silvery'),
      'mesh/fish_pomfret': assetGuid(PACKAGE_IDS.geometry, 'mesh/fish_pomfret'),
      'mesh/fish_perch': assetGuid(PACKAGE_IDS.geometry, 'mesh/fish_perch'),
      'mesh/fish_bream': assetGuid(PACKAGE_IDS.geometry, 'mesh/fish_bream'),
      'mesh/fish_mackerel': assetGuid(PACKAGE_IDS.geometry, 'mesh/fish_mackerel'),
      'mesh/fish_cod': assetGuid(PACKAGE_IDS.geometry, 'mesh/fish_cod'),
      'mesh/fish_mahi': assetGuid(PACKAGE_IDS.geometry, 'mesh/fish_mahi'),
      'mesh/fish_billfish': assetGuid(PACKAGE_IDS.geometry, 'mesh/fish_billfish'),
      'mesh/fish_tuna': assetGuid(PACKAGE_IDS.geometry, 'mesh/fish_tuna'),
      'mesh/fishing_bobber': assetGuid(PACKAGE_IDS.geometry, 'mesh/fishing_bobber'),
      'mesh/water_ripple': assetGuid(PACKAGE_IDS.geometry, 'mesh/water_ripple'),
      'mesh/offshore_gunwale': assetGuid(PACKAGE_IDS.geometry, 'mesh/offshore_gunwale'),
      'mesh/boat_spray_port': assetGuid(PACKAGE_IDS.geometry, 'mesh/boat_spray_port'),
      'mesh/boat_spray_stbd': assetGuid(PACKAGE_IDS.geometry, 'mesh/boat_spray_stbd'),
      'mesh/boat_rooster_tail': assetGuid(PACKAGE_IDS.geometry, 'mesh/boat_rooster_tail'),
      'mesh/boat_wake_patch': assetGuid(PACKAGE_IDS.geometry, 'mesh/boat_wake_patch'),
      'mesh/guide_down_arrow': assetGuid(PACKAGE_IDS.geometry, 'mesh/guide_down_arrow'),
      'mesh/guide_beacon_ring': assetGuid(PACKAGE_IDS.geometry, 'mesh/guide_beacon_ring'),
      'mesh/guide_compass_arrow': assetGuid(PACKAGE_IDS.geometry, 'mesh/guide_compass_arrow'),
      'mesh/guide_ground_chevron': assetGuid(PACKAGE_IDS.geometry, 'mesh/guide_ground_chevron'),
      'mesh/guide_arc_segment': assetGuid(PACKAGE_IDS.geometry, 'mesh/guide_arc_segment'),
    },
    {
      'material/fp_skin_dorsal': assetGuid(PACKAGE_IDS.materials, 'material/fp_skin_dorsal'),
      'material/fp_sleeve': assetGuid(PACKAGE_IDS.materials, 'material/fp_sleeve'),
      'material/rod': assetGuid(PACKAGE_IDS.materials, 'material/rod'),
      'material/rod_carbon': assetGuid(PACKAGE_IDS.materials, 'material/rod_carbon'),
      'material/rod_telescopic': assetGuid(PACKAGE_IDS.materials, 'material/rod_telescopic'),
      'material/rod_grip_eva': assetGuid(PACKAGE_IDS.materials, 'material/rod_grip_eva'),
      'material/rod_grip_olive': assetGuid(PACKAGE_IDS.materials, 'material/rod_grip_olive'),
      'material/rod_cork': assetGuid(PACKAGE_IDS.materials, 'material/rod_cork'),
      'material/reel': assetGuid(PACKAGE_IDS.materials, 'material/reel'),
      'material/reel_carbon': assetGuid(PACKAGE_IDS.materials, 'material/reel_carbon'),
      'material/reel_olive': assetGuid(PACKAGE_IDS.materials, 'material/reel_olive'),
      'material/reel_metal': assetGuid(PACKAGE_IDS.materials, 'material/reel_metal'),
      'material/fishing_line': assetGuid(PACKAGE_IDS.materials, 'material/fishing_line'),
      'material/fish_silvery': assetGuid(PACKAGE_IDS.materials, 'material/fish_silvery'),
      'material/fish_pomfret': assetGuid(PACKAGE_IDS.materials, 'material/fish_pomfret'),
      'material/fish_perch': assetGuid(PACKAGE_IDS.materials, 'material/fish_perch'),
      'material/fish_bream': assetGuid(PACKAGE_IDS.materials, 'material/fish_bream'),
      'material/fish_mackerel': assetGuid(PACKAGE_IDS.materials, 'material/fish_mackerel'),
      'material/fish_cod': assetGuid(PACKAGE_IDS.materials, 'material/fish_cod'),
      'material/fish_mahi': assetGuid(PACKAGE_IDS.materials, 'material/fish_mahi'),
      'material/fish_billfish': assetGuid(PACKAGE_IDS.materials, 'material/fish_billfish'),
      'material/fish_tuna': assetGuid(PACKAGE_IDS.materials, 'material/fish_tuna'),
      'material/fishing_bobber': assetGuid(PACKAGE_IDS.materials, 'material/fishing_bobber'),
      'material/water_ripple': assetGuid(PACKAGE_IDS.materials, 'material/water_ripple'),
      'material/boat_wake': assetGuid(PACKAGE_IDS.materials, 'material/boat_wake'),
      'material/boat_spray': assetGuid(PACKAGE_IDS.materials, 'material/boat_spray'),
      'material/frp_white': assetGuid(PACKAGE_IDS.materials, 'material/frp_white'),
      'material/boat_console_dark': assetGuid(PACKAGE_IDS.materials, 'material/boat_console_dark'),
      'material/guide_gold': assetGuid(PACKAGE_IDS.materials, 'material/guide_gold'),
      'material/guide_ground': assetGuid(PACKAGE_IDS.materials, 'material/guide_ground'),
      'material/guide_aligned': assetGuid(PACKAGE_IDS.materials, 'material/guide_aligned'),
      'material/guide_ring': assetGuid(PACKAGE_IDS.materials, 'material/guide_ring'),
      'material/guide_cast_arrow': assetGuid(PACKAGE_IDS.materials, 'material/guide_cast_arrow'),
      'material/guide_cast_ring': assetGuid(PACKAGE_IDS.materials, 'material/guide_cast_ring'),
    },
  );

  const harbor = buildReferenceHarbor();
  harbor.reference_ground = { ...harbor.reference_ground!, components: {
    ...harbor.reference_ground!.components,
    WaterTerrainProvider: {},
  } };
  const seabed = seabedPlan();
  for (const { key, material } of seabedRegions(seabed)) {
    core[`seabed_${key}`] = {
      components: {
        Name: { value: `Seabed_${key}` },
        Transform: { pos: [0, 0, 0], quat: [0, 0, 0, 1] },
        MeshFilter: { assetHandle: guidText(assetGuid(PACKAGE_IDS.geometry, `mesh/seabed/${key}`)) },
        MeshRenderer: { materials: [guidText(assetGuid(PACKAGE_IDS.materials, `material/seabed/${material}`))] },
        ShadowParticipation: { cast: GameConfig.seabedEcology.cast_shadow, receive: GameConfig.seabedEcology.receive_shadow },
      },
    };
  }
  for (const fish of reefFishPlan(seabed.habitats)) {
    const initial = reefFishAt(fish, reefFishHorizontalAt(fish, 0), 0, 0);
    const size = initial.visible ? fish.lengthM : 0;
    core[fish.key] = {
      components: {
        Name: { value: fish.key },
        Transform: { pos: initial.position, quat: [0, Math.sin(initial.yaw / 2), 0, Math.cos(initial.yaw / 2)], scale: [size, size, size] },
        MeshFilter: { assetHandle: guidText(assetGuid(PACKAGE_IDS.geometry, `mesh/reef_fish/${fish.variant.id}`)) },
        MeshRenderer: { materials: [guidText(assetGuid(PACKAGE_IDS.materials, `material/reef_fish/${fish.variant.id}`))] },
        ShadowParticipation: { cast: false, receive: true },
      },
    };
  }
  // 系泊小艇：6 m 敞舱小艇（策划 §18.4 船阶 1），独立实体停在水面。
  const boat = buildDockedBoat();
  const boatRoot = 'docked_boat_rig';
  for (const [key, part] of Object.entries(boat)) {
    boat[key] = { ...part, components: { ...part.components, ChildOf: { parent: boatRoot } } };
  }
  boat[boatRoot] = { components: {
    Name: { value: 'DockedBoatRig' },
    Transform: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [1, 1, 1] },
  } };
  const anchor = GameConfig.harborLife.boat_voyage;
  for (const [key, mesh, material] of [
    ['boat_anchor', 'mesh/boat/anchor', anchor.anchor_material],
    ['boat_anchor_cable', 'mesh/rope', anchor.chain_material],
  ] as const) {
    boat[key] = { components: {
      Name: { value: key },
      Transform: { pos: bowAnchorRoller() },
      ChildOf: { parent: 'docked_boat_hull' },
      MeshFilter: { assetHandle: guidText(assetGuid(PACKAGE_IDS.geometry, mesh)) },
      MeshRenderer: { materials: [guidText(assetGuid(PACKAGE_IDS.materials, `material/${material}`))] },
    } };
  }
  const exclusion = GameConfig.nativeOcean.hull_exclusion;
  const minZ = BOAT_COCKPIT.zMin + exclusion.end_inset_m;
  const maxZ = BOAT_COCKPIT.zMax - exclusion.end_inset_m;
  const sectionLength = (maxZ - minZ) / exclusion.sections;
  for (let i = 0; i < exclusion.sections; i++) {
    const a = minZ + i * sectionLength;
    const b = a + sectionLength;
    const middle = (a + b) / 2;
    const width = Math.min(cockpitHalfWidthAt(a), cockpitHalfWidthAt(middle), cockpitHalfWidthAt(b)) - exclusion.width_inset_m;
    boat[`boat_water_exclusion_${i}`] = { components: {
      Name: { value: `BoatWaterExclusion_${i}` },
      Transform: {},
      ChildOf: { parent: 'docked_boat_hull' },
      WaterExclusionVolume: {
        mode: 0, waterBodies: ['open_sea'],
        centerM: [0, (exclusion.bottom_m + exclusion.top_m) / 2, middle],
        halfExtentsM: [width, (exclusion.top_m - exclusion.bottom_m) / 2, sectionLength / 2],
      },
    } };
  }
  boat.boat_cockpit_water = { components: {
    Name: { value: 'CockpitWater' },
    Transform: { pos: [0, 0, 0], quat: [0, 0, 0, 1], scale: [0, 0, 0] },
    ChildOf: { parent: 'docked_boat_hull' },
    MeshFilter: { assetHandle: guidText(assetGuid(PACKAGE_IDS.geometry, 'mesh/boat/cockpit_water')) },
    MeshRenderer: { materials: [guidText(assetGuid(PACKAGE_IDS.materials, 'material/boat_cockpit_water'))] },
    ShadowParticipation: { cast: false, receive: false },
  } };
  for (let i = 0; i < GameConfig.harborLife.boat_overtopping.splash_pool_size; i++) {
    core[`boat_splash_droplet_${i}`] = { components: {
      Name: { value: `BoatSplash_${i}` },
      Transform: { pos: [0, -100, 0], quat: [0, 0, 0, 1], scale: [0, 0, 0] },
      MeshFilter: { assetHandle: guidText(assetGuid(PACKAGE_IDS.geometry, 'mesh/boat/splash_droplet')) },
      MeshRenderer: {
        materials: [guidText(assetGuid(PACKAGE_IDS.materials, 'material/boat_splash_droplet'))],
        preparePipelines: i === 0 && GameConfig.fp.prepare_voyage_pipelines,
      },
      ShadowParticipation: { cast: false, receive: false },
    } };
  }
  const entities: Record<string, SceneEntity> = { ...core, ...hands, ...harbor, ...boat, ...buildHarborWorkers() };

  return { kind: 'scene', entities };
}

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.sceneData,
  sceneComponents: [
    Name,
    Transform,
    ChildOf,
    MeshFilter,
    MeshRenderer,
    ShadowParticipation,
    Camera,
    Visibility,
    DirectionalLight,
    PointLight,
    Skylight,
    SkyboxBackground,
    Fog,
    WaterZoneInstance,
    WaterBodyInstance,
    WaterTerrainProvider,
    WaterExclusionVolume,
  ],
  build: () => {
    try {
      return ok({
        'equirect/continuous_environment': cookProceduralSky(ambientReferencePhase, false).unwrap(),
        'scene/sea-fishing': seaScene(),
      });
    } catch (failure) {
      return err({
        code: 'pack-source-not-found',
        expected: 'sea scene pack build without throw',
        hint: '检查 GameConfig 与 HDRI 是否可读。',
        detail: { reason: failure instanceof Error ? failure.message : String(failure) },
      });
    }
  },
});
