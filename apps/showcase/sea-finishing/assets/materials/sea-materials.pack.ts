import { definePack } from '@forgeax/engine/pack/source';
import { Materials } from '@forgeax/engine/render';
import type { MaterialAsset, MaterialParameter } from '@forgeax/engine/types';
import { ok, standardSurfaceParameters } from '@forgeax/engine/types';

import { cloudHorizonStart, cookWeatherCloudTexture } from '../environment/weather-clouds.ts';
import { cookSkinNormal } from './skin-texture.ts';
import {
  cookBoatCushionNormal,
  cookBoatDeckTeakAlbedo,
  cookBoatDeckTeakNormal,
  cookBoatSprayMist,
  cookBoatWakeFoam,
} from './boat-textures.ts';
import {
  cookCarbonWeaveAlbedo,
  cookCarbonWeaveNormal,
  cookCorkGripAlbedo,
  cookCorkGripNormal,
  cookEvaGripNormal,
} from './rod-textures.ts';
import { referenceMaterials } from './reference-materials.ts';
import { coastalDepthTexture } from './coastal-depth.ts';
import { cookFishAlbedo, cookFishNormal, cookReefFishAlbedo } from './realistic-fish-skin.ts';
import { cookCoralSurface } from './coral-surface.ts';
import { oceanSpectrum, rainOceanWaveValues, RAIN_WAVE_CAPACITY } from '../shared/native-ocean.ts';
import { reefFishVariants } from '../shared/reef-fish.ts';
import type { FishMeshFamily } from '../shared/game-config.ts';
import { GameConfig, HarborReference } from '../shared/game-config.ts';
import { assetGuid, guidText } from '../shared/asset-refs.ts';
import { EA } from '../shared/ea-look.ts';
import { PACKAGE_IDS } from '../shared/package-ids.ts';
import { departureWakeConfig } from '../shared/departure-wake.ts';
import { SKIFF } from '../geometry/boat-hull.ts';
import { dockedBoatBoarding } from '../shared/harbor-boarding.ts';
import { boatWaterFrame } from '../shared/boat-water-frame.ts';

const std = Materials.standard;
const SKIN_DETAIL = guidText(assetGuid(PACKAGE_IDS.materials, 'texture/fp_skin_normal'));
const boatPaint = HarborReference.boat_finish.colors;
const BOAT_TEAK_ALBEDO = guidText(assetGuid(PACKAGE_IDS.materials, 'texture/boat_deck_teak'));
const BOAT_TEAK_NORMAL = guidText(assetGuid(PACKAGE_IDS.materials, 'texture/boat_deck_teak_normal'));
const BOAT_CUSHION_NORMAL = guidText(assetGuid(PACKAGE_IDS.materials, 'texture/boat_cushion_normal'));
const BOAT_WAKE_TEX = guidText(assetGuid(PACKAGE_IDS.materials, 'texture/boat_wake'));
const BOAT_SPRAY_TEX = guidText(assetGuid(PACKAGE_IDS.materials, 'texture/boat_spray'));
const ROD_CARBON_ALBEDO = guidText(assetGuid(PACKAGE_IDS.materials, 'texture/rod_carbon_albedo'));
const ROD_CARBON_NORMAL = guidText(assetGuid(PACKAGE_IDS.materials, 'texture/rod_carbon_normal'));
const ROD_CORK_ALBEDO = guidText(assetGuid(PACKAGE_IDS.materials, 'texture/rod_cork_albedo'));
const ROD_CORK_NORMAL = guidText(assetGuid(PACKAGE_IDS.materials, 'texture/rod_cork_normal'));
const ROD_EVA_NORMAL = guidText(assetGuid(PACKAGE_IDS.materials, 'texture/rod_eva_normal'));
const FISH_FAMILIES = ['silvery', 'pomfret', 'perch', 'bream', 'mackerel', 'cod', 'mahi', 'billfish', 'tuna'] as const satisfies readonly FishMeshFamily[];
const fishTex = (family: FishMeshFamily) => guidText(assetGuid(PACKAGE_IDS.materials, `texture/fish_${family}`));
const fishNormalTex = (family: FishMeshFamily) => guidText(assetGuid(PACKAGE_IDS.materials, `texture/fish_${family}_normal`));
const fishSkin = (family: FishMeshFamily, metallic: number, roughness: number, specular: number): MaterialAsset => std({
  baseColor: [1, 1, 1, 1],
  baseColorTexture: { texture: fishTex(family) },
  normalTexture: { texture: fishNormalTex(family) },
  normalScale: [0.85, 0.85],
  metallic,
  roughness,
  specular,
});

const parameter = (name: string, type: MaterialParameter['type']): MaterialParameter => ({ name, type });

export default definePack({
  schemaVersion: '2.0.0',
  packageId: PACKAGE_IDS.materials,
  name: 'Sea Finishing / Materials',
  build: () => {
    const coralSurface = cookCoralSurface();
    return ok({
      ...referenceMaterials(),
      'texture/seabed/coral_color': coralSurface.color,
      'texture/seabed/coral_normal': coralSurface.normal,
      'material/seabed/rocks': std({
        baseColor: [1, 1, 1, 1],
        normalTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, 'texture/reference/rock_normal')) },
        normalScale: [GameConfig.seabedEcology.rock_normal_strength, GameConfig.seabedEcology.rock_normal_strength],
        roughness: GameConfig.seabedEcology.rock_roughness, metallic: 0,
      }),
      'material/seabed/coral': std({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, 'texture/seabed/coral_color')) },
        normalTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, 'texture/seabed/coral_normal')) },
        normalScale: [GameConfig.seabedEcology.coral_normal_strength, GameConfig.seabedEcology.coral_normal_strength],
        roughness: GameConfig.seabedEcology.coral_roughness, metallic: 0,
        renderState: { cullMode: 'none' },
      }),
      ...Object.fromEntries(reefFishVariants.flatMap(variant => [
        [`texture/reef_fish/${variant.id}`, cookReefFishAlbedo(variant.family, variant.palette, GameConfig.seabedEcology.reef_fish_texture_size)],
        [`material/reef_fish/${variant.id}`, std({
          baseColor: [1, 1, 1, 1],
          baseColorTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, `texture/reef_fish/${variant.id}`)) },
          normalTexture: { texture: fishNormalTex(variant.family) },
          normalScale: [GameConfig.seabedEcology.reef_fish_normal_strength, GameConfig.seabedEcology.reef_fish_normal_strength],
          metallic: GameConfig.seabedEcology.reef_fish_metallic,
          roughness: GameConfig.seabedEcology.reef_fish_roughness,
          specular: GameConfig.seabedEcology.reef_fish_specular,
        })],
      ])),
      'texture/coastal_depth': coastalDepthTexture(),
      'texture/reference/sand': coastalDepthTexture(true),
      'texture/weather_clouds': cookWeatherCloudTexture(),
      'material/environment_sky': {
        kind: 'material', colorSpace: 'linear',
        surface: { model: 'standard', module: 'sea_finishing::environment_sky' },
        passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' }, renderState: { tags: { LightMode: 'Forward' }, cullMode: 'none', depthWriteEnabled: false, fog: false } }],
        parameters: standardSurfaceParameters([parameter('cloudTexture', 'texture'), parameter('windMps', 'vec2'), parameter('tileMeters', 'f32'), parameter('coverage', 'f32'), parameter('softness', 'f32'), parameter('horizonFadeStart', 'f32'), parameter('horizonFade', 'f32'), parameter('cloudColor', 'vec3'), parameter('opacity', 'f32'), parameter('cloudHeight', 'f32'), parameter('horizonColor', 'vec3'), parameter('zenithColor', 'vec3'), parameter('sunDirection', 'vec3'), parameter('sunColor', 'vec3'), parameter('sunRadius', 'f32'), parameter('sunEnergy', 'f32'), parameter('sunHaloPower', 'f32'), parameter('sunHaloEnergy', 'f32'), parameter('nightAmount', 'f32'), parameter('starDensity', 'f32'), parameter('starIntensity', 'f32'), parameter('moonDirection', 'vec3'), parameter('moonRadius', 'f32'), parameter('moonColor', 'vec3'),
          parameter('lightningFlash', 'f32'), parameter('lightningAzimuth', 'f32'), parameter('lightningSeed', 'f32'),
          parameter('lightningElevations', 'vec2'), parameter('lightningJagged', 'f32'), parameter('lightningCore', 'f32'),
          parameter('lightningGlow', 'f32'), parameter('lightningColor', 'vec3'), parameter('lightningEnergy', 'f32'), parameter('lightningSkyFlash', 'f32'),
          parameter('horizonWarmth', 'f32'), parameter('sunwardPower', 'f32')]),
        values: {
          cloudTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, 'texture/weather_clouds')) },
          windMps: GameConfig.environment.cloud_wind_mps as [number, number],
          tileMeters: GameConfig.environment.cloud_tile_m,
          coverage: GameConfig.weather.Clear_Calm.cloud_coverage,
          softness: GameConfig.environment.cloud_softness,
          horizonFadeStart: cloudHorizonStart,
          horizonFade: GameConfig.environment.cloud_horizon_fade,
          cloudColor: GameConfig.environment.cloud_day_color as [number, number, number],
          opacity: GameConfig.environment.cloud_opacity,
          cloudHeight: GameConfig.environment.cloud_height_m,
          horizonColor: GameConfig.proceduralSky.horizon_color as [number, number, number],
          zenithColor: [0.1, 0.28, 0.65],
          sunDirection: [0, -1, 0],
          sunColor: GameConfig.proceduralSky.sun_color as [number, number, number],
          sunRadius: GameConfig.proceduralSky.sun_radius_rad,
          sunEnergy: GameConfig.proceduralSky.sun_energy,
          sunHaloPower: GameConfig.proceduralSky.sun_halo_power,
          sunHaloEnergy: GameConfig.proceduralSky.sun_halo_energy,
          nightAmount: 0,
          starDensity: GameConfig.environment.star_density,
          starIntensity: GameConfig.environment.star_intensity,
          moonDirection: GameConfig.environment.night_light_direction as [number, number, number],
          moonRadius: GameConfig.environment.moon_radius_rad,
          moonColor: GameConfig.environment.moon_color as [number, number, number],
          lightningFlash: 0,
          lightningAzimuth: 0,
          lightningSeed: 0,
          lightningElevations: GameConfig.environment.lightning_elevation_range_deg.map(value => value * Math.PI / 180),
          lightningJagged: GameConfig.environment.lightning_jagged_deg * Math.PI / 180,
          lightningCore: GameConfig.environment.lightning_core_width_deg * Math.PI / 180,
          lightningGlow: GameConfig.environment.lightning_glow_width_deg * Math.PI / 180,
          lightningColor: GameConfig.environment.lightning_color,
          lightningEnergy: GameConfig.environment.lightning_bolt_energy,
          lightningSkyFlash: GameConfig.environment.lightning_sky_flash,
          horizonWarmth: 0,
          sunwardPower: GameConfig.environment.sky_horizon_sunward_power,
        },
      } satisfies MaterialAsset,
      'material/weather_rain': {
        kind: 'material',
        colorSpace: 'linear',
        surface: { model: 'standard', module: 'sea_finishing::weather_rain' },
        passes: [{
          name: 'forward',
          program: { module: 'forgeax_material::standard' },
          renderState: {
            tags: { LightMode: 'Forward' }, cullMode: 'none', depthWriteEnabled: false, fog: false,
            blend: {
              color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
              alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
            },
          },
        }],
        parameters: standardSurfaceParameters([
          parameter('cameraOrigin', 'vec3'),
          parameter('rainIntensity', 'f32'), parameter('volume', 'vec3'), parameter('rainWidth', 'f32'),
          parameter('streakLength', 'f32'), parameter('fallSpeed', 'f32'), parameter('wind', 'vec2'),
          parameter('rainColor', 'vec3'), parameter('opacity', 'f32'),
          parameter('nearFade', 'vec2'), parameter('farFade', 'vec2'),
          parameter('surfaceMap', 'texture'), parameter('surfaceBounds', 'vec4'), parameter('surfaceHeightMax', 'f32'),
          parameter('boatSurfaceMap', 'texture'), parameter('boatBounds', 'vec4'), parameter('boatHeightMax', 'f32'),
          parameter('boatOrigin', 'vec3'), parameter('boatAxisX', 'vec3'), parameter('boatAxisY', 'vec3'),
          parameter('boatAxisZ', 'vec3'), parameter('boatScale', 'f32'),
          parameter('splashAge', 'f32'), parameter('splashRadius', 'f32'), parameter('splashHeight', 'f32'),
          parameter('splashOpacity', 'f32'), parameter('splashSurfaceOffset', 'f32'),
          parameter('depthTexture', 'texture'), parameter('depthBounds', 'vec4'), parameter('depthEncodingMeters', 'f32'),
          parameter('depthEdgeFeatherFraction', 'f32'),
          parameter('waveMaskDepth', 'f32'), parameter('waterBaseHeight', 'f32'), parameter('fixedWaterDepth', 'f32'),
          ...Array.from({ length: RAIN_WAVE_CAPACITY }, (_, i) => parameter(`waterWave${i}`, 'vec4')),
        ]),
        values: {
          cameraOrigin: [0, 0, 0],
          rainIntensity: GameConfig.weather[GameConfig.session.default_weather_id as keyof typeof GameConfig.weather].rain_intensity,
          volume: GameConfig.environment.rain_volume_m,
          rainWidth: GameConfig.environment.rain_width_m,
          streakLength: GameConfig.environment.rain_streak_m,
          fallSpeed: GameConfig.environment.rain_fall_speed_mps,
          wind: GameConfig.environment.rain_wind_mps,
          rainColor: GameConfig.environment.rain_color,
          opacity: GameConfig.environment.rain_opacity,
          nearFade: GameConfig.environment.rain_near_fade_m,
          farFade: GameConfig.environment.rain_far_fade_m,
          surfaceMap: { texture: guidText(assetGuid(PACKAGE_IDS.geometry, 'texture/rain_surface')) },
          surfaceBounds: GameConfig.environment.rain_surface_bounds,
          surfaceHeightMax: GameConfig.environment.rain_surface_height_max_m,
          boatSurfaceMap: { texture: guidText(assetGuid(PACKAGE_IDS.geometry, 'texture/rain_boat_surface')) },
          boatBounds: GameConfig.environment.rain_boat_surface_bounds,
          boatHeightMax: GameConfig.environment.rain_boat_surface_height_max_m,
          boatOrigin: [0, 0, 0],
          boatAxisX: [1, 0, 0],
          boatAxisY: [0, 1, 0],
          boatAxisZ: [0, 0, 1],
          boatScale: 0,
          splashAge: GameConfig.environment.rain_splash_age_seconds,
          splashRadius: GameConfig.environment.rain_splash_radius_m,
          splashHeight: GameConfig.environment.rain_splash_height_m,
          splashOpacity: GameConfig.environment.rain_splash_opacity,
          splashSurfaceOffset: GameConfig.environment.rain_splash_surface_offset_m,
          depthTexture: { texture: guidText(assetGuid(PACKAGE_IDS.materials, 'texture/coastal_depth')) },
          depthBounds: HarborReference.water.depthBounds,
          depthEncodingMeters: HarborReference.water.depthEncodingMeters,
          depthEdgeFeatherFraction: HarborReference.water.depthEdgeFeatherFraction,
          waveMaskDepth: GameConfig.nativeOcean.zone.wave_mask_depth_m,
          waterBaseHeight: GameConfig.nativeOcean.zone.base_height_m,
          fixedWaterDepth: GameConfig.nativeOcean.zone.fixed_depth_m,
          ...rainOceanWaveValues(oceanSpectrum(GameConfig.weather[GameConfig.session.default_weather_id as keyof typeof GameConfig.weather].wave_scale).cpu),
        },
      } satisfies MaterialAsset,
      // 第一人称皮肤细节法线：毛孔 + 皱纹
      'texture/fp_skin_normal': cookSkinNormal(),
      // 海钓艇程序化贴图：EVA 仿柚木防滑甲板 + 菱格皮革坐垫
      'texture/boat_deck_teak': cookBoatDeckTeakAlbedo(),
      'texture/boat_deck_teak_normal': cookBoatDeckTeakNormal(),
      'texture/boat_cushion_normal': cookBoatCushionNormal(),
      'texture/boat_wake': cookBoatWakeFoam(),
      'texture/boat_spray': cookBoatSprayMist(),
      // 钓竿碳纤维编织、天然软木与防滑 EVA 握把程序化贴图
      'texture/rod_carbon_albedo': cookCarbonWeaveAlbedo(),
      'texture/rod_carbon_normal': cookCarbonWeaveNormal(),
      'texture/rod_cork_albedo': cookCorkGripAlbedo(),
      'texture/rod_cork_normal': cookCorkGripNormal(),
      'texture/rod_eva_normal': cookEvaGripNormal(),
      ...Object.fromEntries(FISH_FAMILIES.map((family) => [`texture/fish_${family}`, cookFishAlbedo(family)])),
      ...Object.fromEntries(FISH_FAMILIES.map((family) => [`texture/fish_${family}_normal`, cookFishNormal(family)])),
      // EA 近海：FFT clipmap 半透明透射水面
      'material/hand': std({
        baseColor: [0.82, 0.65, 0.52, 1],
        metallic: 0,
        roughness: 0.55,
      }),
      'material/rod': std({
        baseColor: GameConfig.fishing.detail.rodColor as [number,number,number,number],
        metallic: 0.18,
        roughness: 0.24,
        specular: 0.65,
        normalTexture: { texture: ROD_CARBON_NORMAL },
        normalScale: [0.35, 0.35],
      }),
      'material/rod_carbon': std({
        baseColor: [0.85, 0.90, 0.96, 1],
        baseColorTexture: { texture: ROD_CARBON_ALBEDO },
        normalTexture: { texture: ROD_CARBON_NORMAL },
        normalScale: [0.7, 0.7],
        metallic: 0.38,
        roughness: 0.22,
        specular: 0.72,
      }),
      'material/rod_telescopic': std({
        baseColor: [0.15, 0.28, 0.17, 1],
        normalTexture: { texture: ROD_CARBON_NORMAL },
        normalScale: [0.45, 0.45],
        metallic: 0.22,
        roughness: 0.30,
        specular: 0.55,
      }),
      'material/rod_grip_eva': std({
        baseColor: [0.08, 0.095, 0.105, 1],
        normalTexture: { texture: ROD_EVA_NORMAL },
        normalScale: [0.85, 0.85],
        metallic: 0,
        roughness: 0.86,
      }),
      'material/rod_grip_olive': std({
        baseColor: [0.24, 0.20, 0.12, 1],
        normalTexture: { texture: ROD_EVA_NORMAL },
        normalScale: [0.75, 0.75],
        metallic: 0,
        roughness: 0.84,
      }),
      'material/reel_carbon': std({baseColor:[0.055,0.065,0.08,1],metallic:0.42,roughness:0.3}),
      'material/reel_olive': std({baseColor:[0.16,0.21,0.13,1],metallic:0.35,roughness:0.4}),
      'material/concrete': std({ baseColor: [0.62, 0.64, 0.66, 1], metallic: 0, roughness: 0.82 }),
      // 造化码头：砼面层是偏暖的浅灰，有轻微磨光
      'material/pier_deck': std({ baseColor: [0.52, 0.535, 0.55, 1], metallic: 0, roughness: 0.66 }),
      // 造化黄色安全线
      'material/safety_yellow': std({ baseColor: [0.86, 0.66, 0.12, 1], metallic: 0, roughness: 0.55 }),
      // 造化木栈桥：深灰褐防腐木
      'material/dock_wood': std({ baseColor: [0.24, 0.21, 0.18, 1], metallic: 0, roughness: 0.78 }),
      // 木板墙板（老韩收购亭的暖色构件）
      'material/wood_panel': std({
        baseColor: [0.42, 0.33, 0.24, 1],
        metallic: 0,
        roughness: 0.74,
        normalTexture: { texture: SKIN_DETAIL },
        normalScale: [0.4, 0.4],
      }),
      // 金属屋面板：浅灰银，微金属感，雨棚/屋顶常用
      'material/roof_metal': std({
        baseColor: [0.56, 0.58, 0.60, 1],
        metallic: 0.45,
        roughness: 0.42,
      }),
      // 深色屋面：店铺/终端雨棚用的深蓝灰压型板
      'material/roof_dark': std({
        baseColor: [0.22, 0.26, 0.30, 1],
        metallic: 0.35,
        roughness: 0.52,
      }),
      // 造化岩壁：偏绿灰的深色岩石
      'material/rock_face': std({ baseColor: [0.22, 0.24, 0.21, 1], metallic: 0, roughness: 0.92 }),
      'material/steel': std({ baseColor: [0.45, 0.48, 0.52, 1], metallic: 0.65, roughness: 0.42 }),
      'material/stainless': std({ baseColor: [0.78, 0.8, 0.82, 1], metallic: 0.85, roughness: 0.28 }),
      'material/frp_white': std({ baseColor: [0.92, 0.94, 0.96, 1], metallic: 0, roughness: 0.38 }),
      'material/frp_blue': std({ baseColor: [0.72, 0.82, 0.9, 1], metallic: 0, roughness: 0.4 }),
      'material/glass': std({
        baseColor: [0.75, 0.88, 0.95, 0.55],
        metallic: 0.1,
        roughness: 0.08,
      }),
      'material/aluminum': std({ baseColor: [0.7, 0.72, 0.74, 1], metallic: 0.75, roughness: 0.35 }),
      'material/container_paint': std({ baseColor: [0.55, 0.58, 0.62, 1], metallic: 0.15, roughness: 0.45 }),
      'material/screen_glow': std({
        baseColor: boatPaint.screen as [number, number, number, number],
        metallic: 0,
        roughness: 0.2,
        emissive: boatPaint.glow as [number, number, number],
      }),
      'material/led_panel': std({
        baseColor: [0.9, 0.35, 0.2, 1],
        metallic: 0,
        roughness: 0.25,
        emissive: [0.5, 0.15, 0.05],
      }),
      'material/hull_gelcoat': std({ baseColor: boatPaint.gelcoat as [number, number, number, number], metallic: 0, roughness: 0.22, specular: 0.72 }),
      // 海钓艇双色涂装与专业船用材质
      'material/boat_navy': std({ baseColor: boatPaint.navy as [number, number, number, number], metallic: 0.14, roughness: 0.20, specular: 0.78 }),
      'material/boat_amber': std({
        baseColor: boatPaint.amber as [number, number, number, number],
        roughness: boatPaint.amberRoughness, metallic: boatPaint.amberMetallic,
      }),
      'material/boat_antifouling': std({ baseColor: [0.27, 0.085, 0.075, 1], metallic: 0, roughness: 0.76 }),
      'material/boat_deck_teak': std({
        baseColor: [1, 1, 1, 1],
        baseColorTexture: { texture: BOAT_TEAK_ALBEDO },
        normalTexture: { texture: BOAT_TEAK_NORMAL },
        normalScale: [0.75, 0.75],
        metallic: 0,
        roughness: 0.78,
      }),
      'material/boat_rub_rail': std({ baseColor: boatPaint.rail as [number, number, number, number], metallic: 0.05, roughness: 0.68 }),
      'material/boat_cushion': std({
        baseColor: [0.91, 0.89, 0.84, 1],
        normalTexture: { texture: BOAT_CUSHION_NORMAL },
        normalScale: [HarborReference.boat_finish.quilt.normal, HarborReference.boat_finish.quilt.normal],
        metallic: 0,
        roughness: 0.56,
      }),
      'material/boat_console_dark': std({ baseColor: [0.10, 0.12, 0.15, 1], metallic: 0.16, roughness: 0.44 }),
      'material/boat_windshield': std({
        baseColor: [0.09, 0.21, 0.27, 0.52],
        metallic: 0.12,
        roughness: 0.08,
        specular: 0.9,
        renderState: {
          cullMode: 'none',
          depthWriteEnabled: false,
          blend: {
            color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
            alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
          },
        },
      }),
      'material/boat_motor_cowl': std({ baseColor: boatPaint.motor as [number, number, number, number], metallic: 0.55, roughness: 0.20, specular: 0.85 }),
      'material/boat_motor_accent': std({ baseColor: [0.78, 0.82, 0.86, 1], metallic: 0.80, roughness: 0.22 }),
      'material/boat_nav_red': std({ baseColor: [0.85, 0.10, 0.06, 1], metallic: 0.1, roughness: 0.25, emissive: [0.9, 0.08, 0.04] }),
      'material/boat_nav_green': std({ baseColor: [0.08, 0.78, 0.26, 1], metallic: 0.1, roughness: 0.25, emissive: [0.06, 0.82, 0.22] }),
      'material/boat_nav_white': std({ baseColor: [0.96, 0.94, 0.86, 1], metallic: 0, roughness: 0.2, emissive: [0.95, 0.92, 0.82] }),
      'material/boat_fender': std({ baseColor: [0.10, 0.22, 0.39, 1], metallic: 0.04, roughness: 0.40 }),
      'material/boat_rope': std({ baseColor: [0.78, 0.74, 0.65, 1], metallic: 0, roughness: 0.88 }),
      'material/land': std({ baseColor: [0.42, 0.48, 0.38, 1], metallic: 0, roughness: 0.88 }),
      // 远景山影：偏冷的灰绿，靠雾气自然淡出
      'material/far_hill': std({
        baseColor: [0.36, 0.40, 0.36, 1],
        metallic: 0,
        roughness: 0.95,
      }),
      // 塑料货箱（灰）
      'material/harbor_crate': std({
        baseColor: [0.52, 0.55, 0.56, 1],
        metallic: 0,
        roughness: 0.62,
      }),
      // 橡胶（护舷轮胎）：几乎全黑的哑光
      'material/rubber': std({
        baseColor: [0.10, 0.10, 0.11, 1],
        metallic: 0,
        roughness: 0.95,
      }),
      // 沙滩：浅暖白，粗糙，带细颗粒
      'material/island_sand': std({
        baseColor: [0.72, 0.68, 0.58, 1],
        metallic: 0,
        roughness: 0.94,
        normalTexture: { texture: SKIN_DETAIL },
        normalScale: [0.35, 0.35],
      }),
      // 草地：饱和的黄绿，是岛上最大面积的颜色
      'material/island_grass': std({
        baseColor: [0.31, 0.42, 0.22, 1],
        metallic: 0,
        roughness: 0.9,
        normalTexture: { texture: SKIN_DETAIL },
        normalScale: [0.6, 0.6],
      }),
      // 岩壁：暖灰褐，潮湿处偏暗
      'material/island_rock': std({
        baseColor: [0.33, 0.31, 0.28, 1],
        metallic: 0,
        roughness: 0.93,
        normalTexture: { texture: SKIN_DETAIL },
        normalScale: [0.85, 0.85],
      }),
      // 海床：暗青绿
      'material/island_seabed': std({
        baseColor: [0.17, 0.23, 0.21, 1],
        metallic: 0,
        roughness: 0.96,
      }),
      // 棕榈树干：灰褐带纹
      'material/palm_trunk': std({
        baseColor: [0.36, 0.30, 0.23, 1],
        metallic: 0,
        roughness: 0.88,
        normalTexture: { texture: SKIN_DETAIL },
        normalScale: [0.9, 0.9],
      }),
      // 棕榈叶：偏亮的黄绿（比草地亮，逆光时透光感）
      'material/palm_leaf': std({
        baseColor: [0.30, 0.45, 0.19, 1],
        metallic: 0,
        roughness: 0.72,
        specular: 0.35,
      }),
      // 灌木：深绿
      'material/island_bush': std({
        baseColor: [0.22, 0.33, 0.17, 1],
        metallic: 0,
        roughness: 0.86,
      }),
      // 礁石：深灰，湿滑高光
      'material/reef_rock': std({
        baseColor: [0.29, 0.28, 0.26, 1],
        metallic: 0,
        roughness: 0.78,
        specular: 0.5,
        normalTexture: { texture: SKIN_DETAIL },
        normalScale: [1.0, 1.0],
      }),
      'material/npc_han': std({ baseColor: [0.78, 0.52, 0.42, 1], metallic: 0, roughness: 0.62 }),
      'material/npc_axi': std({ baseColor: [0.35, 0.42, 0.55, 1], metallic: 0, roughness: 0.55 }),
      'material/npc_liu': std({ baseColor: [0.48, 0.52, 0.5, 1], metallic: 0, roughness: 0.5 }),
      // §13.4 NPC 造型要点：当代海岸工装色
      'material/npc_skin': std({ baseColor: [0.8, 0.63, 0.52, 1], metallic: 0, roughness: 0.6 }),
      'material/fp_skin_dorsal': std({baseColor:[0.44,0.26,0.20,1],metallic:0,roughness:0.72,specular:0.22,normalTexture:{texture:SKIN_DETAIL},normalScale:[0.3,0.3]}),
      'material/fp_sleeve': std({baseColor:[0.11,0.15,0.22,1],metallic:0,roughness:0.96,specular:0.08,normalTexture:{texture:SKIN_DETAIL},normalScale:[0.16,0.16]}),
      // 软木握把：天然软木反照率 + 皮孔法线贴图
      'material/rod_cork': std({
        baseColor: [0.95, 0.92, 0.88, 1],
        baseColorTexture: { texture: ROD_CORK_ALBEDO },
        metallic: 0,
        roughness: 0.86,
        normalTexture: { texture: ROD_CORK_NORMAL },
        normalScale: [0.95, 0.95],
      }),
      // 渔轮：阳极氧化石墨灰 + 抛光铝合金线杯
      'material/reel': std({ baseColor: [0.16, 0.18, 0.21, 1], metallic: 0.62, roughness: 0.28, specular: 0.72 }),
      'material/reel_metal': std({baseColor:GameConfig.fishing.detail.metalColor as [number,number,number,number],metallic:0.88,roughness:0.22,specular:0.85}),
      'material/fishing_line': std({baseColor:GameConfig.fishing.detail.lineColor as [number,number,number,number],metallic:0,roughness:0.6}),
      'material/fish_silvery': fishSkin('silvery', 0.24, 0.26, 0.62),
      'material/fish_pomfret': fishSkin('pomfret', 0.34, 0.20, 0.72),
      'material/fish_perch': fishSkin('perch', 0.14, 0.34, 0.45),
      'material/fish_bream': fishSkin('bream', 0.20, 0.26, 0.58),
      'material/fish_mackerel': fishSkin('mackerel', 0.28, 0.22, 0.68),
      'material/fish_cod': fishSkin('cod', 0.10, 0.38, 0.38),
      'material/fish_mahi': fishSkin('mahi', 0.22, 0.24, 0.64),
      'material/fish_billfish': fishSkin('billfish', 0.26, 0.22, 0.68),
      'material/fish_tuna': fishSkin('tuna', 0.28, 0.22, 0.70),
      'material/fishing_bobber': std({ baseColor: [0.92, 0.24, 0.14, 1], metallic: 0.05, roughness: 0.28, emissive: [0.22, 0.05, 0.02] }),
      'material/water_ripple': std({
        baseColor: [0.92, 0.97, 1.0, 0.72],
        metallic: 0,
        roughness: 0.35,
        emissive: [0.28, 0.36, 0.40],
        renderState: {
          depthWriteEnabled: false,
          blend: {
            color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
            alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
          },
        },
      }),
      // 泡沫保留纹理透明度，裁掉水隙后再写入深度，避免整张贴片遮住海面。
      'material/boat_wake': std({
        baseColor: [departureWakeConfig.foam_tint[0]!, departureWakeConfig.foam_tint[1]!, departureWakeConfig.foam_tint[2]!, departureWakeConfig.foam_opacity],
        baseColorTexture: { texture: BOAT_WAKE_TEX },
        metallic: 0,
        roughness: departureWakeConfig.foam_roughness,
        emissive: [departureWakeConfig.foam_emissive[0]!, departureWakeConfig.foam_emissive[1]!, departureWakeConfig.foam_emissive[2]!],
        alphaMode: 'preserve',
        alphaCutoff: departureWakeConfig.foam_alpha_cutoff,
        queue: 2450,
        renderState: {
          cullMode: 'none',
          depthWriteEnabled: true,
        },
      }),
      'material/boat_spray': std({
        baseColor: [departureWakeConfig.foam_tint[0]!, departureWakeConfig.foam_tint[1]!, departureWakeConfig.foam_tint[2]!, departureWakeConfig.spray_opacity],
        baseColorTexture: { texture: BOAT_SPRAY_TEX },
        metallic: 0,
        roughness: departureWakeConfig.foam_roughness,
        emissive: [departureWakeConfig.foam_emissive[0]!, departureWakeConfig.foam_emissive[1]!, departureWakeConfig.foam_emissive[2]!],
        alphaMode: 'preserve',
        queue: 3011,
        renderState: {
          cullMode: 'none',
          depthWriteEnabled: false,
          blend: {
            color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
            alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
          },
        },
      }),
      'material/boat_cockpit_water': {
        kind: 'material', colorSpace: 'linear',
        surface: { model: 'standard', module: 'sea_finishing::boat_cockpit_water' },
        passes: [{ name: 'forward', program: { module: 'forgeax_material::standard' },
          renderState: { tags: { LightMode: 'Forward' }, cullMode: 'none', depthWriteEnabled: false, fog: false,
            blend: {
              color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
              alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
            },
          },
        }],
        parameters: standardSurfaceParameters([parameter('levelM', 'f32'), parameter('slope', 'vec2'), parameter('surfaceOffsetM', 'f32'),
          parameter('waterTint', 'vec3'), parameter('reflectionTint', 'vec3'), parameter('opacityDepthM', 'f32'),
          parameter('maxOpacity', 'f32'), parameter('rippleAmplitude', 'f32'), parameter('rippleScale', 'f32'), parameter('rippleSpeed', 'f32'),
          parameter('sunDirection', 'vec3'), parameter('sunRadiance', 'vec3')]),
        values: {
          sunDirection: [0, -1, 0], sunRadiance: [0, 0, 0],
          levelM: 0, slope: [0, 0], surfaceOffsetM: GameConfig.harborLife.boat_overtopping.pool_surface_offset_m,
          waterTint: GameConfig.harborLife.boat_overtopping.pool_tint,
          reflectionTint: GameConfig.harborLife.boat_overtopping.pool_reflection_tint,
          opacityDepthM: GameConfig.harborLife.boat_overtopping.pool_opacity_depth_m,
          maxOpacity: GameConfig.harborLife.boat_overtopping.pool_max_opacity,
          rippleAmplitude: GameConfig.harborLife.boat_overtopping.pool_ripple_amplitude_m,
          rippleScale: GameConfig.harborLife.boat_overtopping.pool_ripple_scale,
          rippleSpeed: GameConfig.harborLife.boat_overtopping.pool_ripple_speed,
        },
      } satisfies MaterialAsset,
      'material/boat_splash_droplet': std({
        baseColor: [...GameConfig.harborLife.boat_overtopping.splash_tint as [number, number, number], GameConfig.harborLife.boat_overtopping.splash_opacity],
        metallic: 0, roughness: 0.12, specular: 0.75, alphaMode: 'preserve', queue: 3011,
        renderState: { depthWriteEnabled: false, blend: {
          color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
          alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
        } },
      }),
      // 新手引导 3D 箭头与地面光圈高亮自发光材质（金黄未对准/指引 + 翠绿已对准 + 呼吸光圈）
      'material/guide_gold': std({
        baseColor: GameConfig.tutorialNavigation.walk_arrow_color as [number, number, number, number],
        metallic: 0.25,
        roughness: 0.24,
        emissive: GameConfig.tutorialNavigation.walk_arrow_emissive as [number, number, number],
        renderState: { cullMode: 'none' },
      }),
      'material/guide_ground': std({
        baseColor: GameConfig.tutorialNavigation.walk_ground_color as [number, number, number, number],
        emissive: GameConfig.tutorialNavigation.walk_ground_emissive as [number, number, number],
        metallic: 0,
        roughness: 0.85,
        renderState: {
          cullMode: 'none', depthWriteEnabled: false,
          blend: {
            color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
            alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
          },
        },
      }),
      'material/guide_aligned': std({
        baseColor: [0.24, 0.96, 0.68, 1],
        metallic: 0.2,
        roughness: 0.22,
        emissive: [0.18, 0.92, 0.58],
        renderState: { cullMode: 'none' },
      }),
      'material/guide_ring': std({
        baseColor: GameConfig.tutorialNavigation.walk_ring_color as [number, number, number, number],
        metallic: 0.1,
        roughness: 0.3,
        emissive: GameConfig.tutorialNavigation.walk_ring_emissive as [number, number, number],
        renderState: {
          depthWriteEnabled: false,
          blend: {
            color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
            alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
          },
        },
      }),
      // 海面抛竿落点标靶专属翠青水色材质（与陆地金色步行箭头鲜明区分）
      'material/guide_cast_arrow': std({
        baseColor: GameConfig.tutorialNavigation.cast_arrow_color as [number, number, number, number],
        metallic: 0.18,
        roughness: 0.22,
        emissive: GameConfig.tutorialNavigation.cast_arrow_emissive as [number, number, number],
      }),
      'material/guide_cast_ring': std({
        baseColor: GameConfig.tutorialNavigation.cast_ring_color as [number, number, number, number],
        metallic: 0.08,
        roughness: 0.26,
        emissive: GameConfig.tutorialNavigation.cast_ring_emissive as [number, number, number],
        renderState: {
          depthWriteEnabled: false,
          blend: {
            color: { operation: 'add', srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha' },
            alpha: { operation: 'add', srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
          },
        },
      }),
      'material/npc_hair': std({ baseColor: [0.12, 0.1, 0.09, 1], metallic: 0, roughness: 0.72 }),
      // 老韩：防水围裙（深靛）+ 乳胶手套（浅灰）
      'material/apron': std({ baseColor: [0.13, 0.19, 0.26, 1], metallic: 0, roughness: 0.52 }),
      'material/glove': std({ baseColor: [0.68, 0.72, 0.74, 1], metallic: 0, roughness: 0.34 }),
      // 阿汐：航海夹克（深藏青）
      'material/jacket': std({ baseColor: [0.15, 0.22, 0.32, 1], metallic: 0, roughness: 0.48 }),
      // 小刘：品牌工装（暖橙）
      'material/workwear': std({ baseColor: [0.62, 0.33, 0.13, 1], metallic: 0, roughness: 0.55 }),
    });
  },
});
