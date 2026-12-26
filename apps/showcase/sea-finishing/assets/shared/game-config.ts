import fpCamera from '../../configs/fp_camera_config.json' with { type: 'json' };
import gameSession from '../../configs/game_session.json' with { type: 'json' };
import harborHotspots from '../../configs/harbor_hotspot.json' with { type: 'json' };
import harborSceneLayout from '../../configs/harbor_scene_layout.json' with { type: 'json' };
import shopCatalog from '../../configs/shop_catalog.json' with { type: 'json' };
import skyTimeOfDay from '../../configs/sky_time_of_day.json' with { type: 'json' };
import weatherSea from '../../configs/weather_sea_profile.json' with { type: 'json' };
import fishingRig from '../../configs/fishing_rig.json' with { type: 'json' };
import harborLife from '../../configs/harbor_life.json' with { type: 'json' };
import harborWorkers from '../../configs/harbor_workers.json' with { type: 'json' };
import proceduralSky from '../../configs/procedural_sky.json' with { type: 'json' };
import environmentCycle from '../../configs/environment_cycle.json' with { type: 'json' };
import environmentDebug from '../../configs/environment_debug.json' with { type: 'json' };
import seabedEcology from '../../configs/seabed_ecology.json' with { type: 'json' };
import harborRebuild from '../../configs/harbor_rebuild.json' with { type: 'json' };
import fishSpecies from '../../configs/fish_species.json' with { type: 'json' };
import fishingSpots from '../../configs/fishing_spots.json' with { type: 'json' };
import boatTiers from '../../configs/boat_tiers.json' with { type: 'json' };
import fishingContracts from '../../configs/fishing_contracts.json' with { type: 'json' };
import tutorialSteps from '../../configs/tutorial_steps.json' with { type: 'json' };
import tutorialNavigationConfig from '../../configs/tutorial_navigation.json' with { type: 'json' };
import rodChangeConfig from '../../configs/rod_change.json' with { type: 'json' };
import uiTheme from '../../configs/ui_theme.json' with { type: 'json' };
import openingCinematic from '../../configs/opening_cinematic.json' with { type: 'json' };
import nativeOcean from '../../configs/native_ocean.json' with { type: 'json' };

export const HarborReference = harborRebuild.default;

export type GameMode = 'fishing' | 'harbor';
export type FishMeshFamily = 'silvery' | 'pomfret' | 'perch' | 'bream' | 'mackerel' | 'cod' | 'mahi' | 'billfish' | 'tuna';
export type FishGrade = 'S' | 'M' | 'L' | 'XL';
export type SeaLayer = 'L0' | 'L1' | 'L2' | 'L3';

export type ShopItemRow = {
  readonly id: string;
  readonly tab: string;
  readonly sub_tab: string;
  readonly name_key: string;
  readonly coin_price: number;
  readonly tier: number;
  readonly rod_class: number;
  readonly rod_visual: string;
  readonly cast_bonus_m: number;
  readonly drag_assist: number;
  readonly line_pe: number;
  readonly strength_kgf: number;
  readonly pack_count: number;
  readonly bite_bonus: number;
  readonly bundle_items: readonly string[];
};

export type FishSpeciesRow = {
  readonly id: string;
  readonly name_key: string;
  readonly layer: SeaLayer;
  readonly mesh_family: FishMeshFamily;
  readonly typical_weight_kg: number;
  readonly weight_range_kg: readonly [number, number];
  readonly burst_kgf: number;
  readonly sustain_kgf: number;
  readonly pe_min: number;
  readonly rod_min: number;
  readonly base_price: number;
  readonly preferred_weather: readonly string[];
  readonly preferred_tod: readonly string[];
  readonly preferred_bait: string;
  readonly swim_depth_m: number;
  readonly base_length_m: number;
  readonly is_legendary: boolean;
  readonly fight_rhythm: {
    readonly hits: number;
    readonly cyclesPerSecond: number;
    readonly hitWindow: number;
    readonly biteDelayRangeSeconds: readonly [number, number];
    readonly biteSizeMultiplier: readonly number[];
    readonly judgementWindowRatios: readonly [number, number, number, number];
    readonly feedbackSeconds: number;
    readonly roundSeconds: number;
    readonly targetRange: readonly [number, number];
    readonly sizeHitBonus: readonly number[];
    readonly sizeSpeedMultiplier: readonly number[];
  };
};

export type FishingSpotRow = {
  readonly id: string;
  readonly name_key: string;
  readonly clue_key: string;
  readonly layer: SeaLayer;
  readonly is_offshore: boolean;
  readonly min_boat_tier: number;
  readonly world_pos: readonly [number, number, number];
  readonly water_depth_m: number;
  readonly wave_mul: number;
  readonly recommended_bait: string;
  readonly recommended_pe: number;
  readonly target_fish_ids: readonly string[];
};

export type BoatTierRow = {
  readonly id: string;
  readonly tier: number;
  readonly name_key: string;
  readonly desc_key: string;
  readonly unlock_layer: SeaLayer;
  readonly coin_price: number;
  readonly min_encyclopedia: number;
  readonly sway_scale: number;
  readonly stability_bonus: number;
};

export type FishingContractRow = {
  readonly id: string;
  readonly title_key: string;
  readonly spot_id: string;
  readonly fish_id: string;
  readonly min_grade: FishGrade;
  readonly count: number;
  readonly reward_coins: number;
  readonly is_legendary: boolean;
};

/** `$format=map` 导出的表是对象；UI 按行遍历，这里统一转成数组并保留 id。 */
function rows<T>(table: unknown): readonly T[] {
  if (Array.isArray(table)) return table as T[];
  return Object.values(table as Record<string, T>);
}

export const harborHotspotRows = rows<{
  readonly id: string;
  readonly npc_id: string;
  readonly name_key: string;
  readonly blurb_key: string;
  readonly panel_kind: string;
}>(harborHotspots);

export const shopCatalogRows = rows<ShopItemRow>(shopCatalog);
export const fishSpeciesRows = rows<FishSpeciesRow>(fishSpecies);
export const fishingSpotRows = rows<FishingSpotRow>(fishingSpots);
export type TutorialStepKind = 'story' | 'reach_point' | 'catch_fish' | 'harbor_action' | 'equip_gear' | 'sail_offshore' | 'deliver_contract' | 'upgrade_boat';
export type TutorialGuideMode = 'none' | 'walk' | 'cast' | 'interact';

export type TutorialStepRow = {
  readonly id: string;
  readonly order: number;
  readonly kind: TutorialStepKind;
  readonly guide_mode: TutorialGuideMode;
  readonly speaker_key: string;
  readonly title_key: string;
  readonly desc_key: string;
  readonly hint_key: string;
  readonly summary_key: string;
  readonly dialogue_npc_id?: string | null;
  readonly dialogue_reply_key?: string | null;
  readonly speech_key?: string | null;
  readonly speech_speaker_key?: string | null;
  readonly speech_seconds?: number | null;
  readonly first_bite_delay_seconds?: number | null;
  readonly target_pos: readonly [number, number, number] | readonly [];
  readonly target_ref?: 'boat_boarding' | null;
  readonly target_spot_id?: string | null;
  readonly arrive_radius_m: number;
  readonly approach_pos?: readonly number[];
  readonly approach_radius_m?: number | null;
  readonly approach_summary_key?: string | null;
  readonly arrived_summary_key?: string | null;
  readonly show_ground_beacon: boolean;
  readonly show_compass_arrow: boolean;
  readonly quick_action: string;
  readonly reward_coins: number;
};

export const boatTierRows = rows<BoatTierRow>(boatTiers).slice().sort((a, b) => a.tier - b.tier);
export const fishingContractRows = rows<FishingContractRow>(fishingContracts);
export const tutorialStepRows = rows<TutorialStepRow>(tutorialSteps).slice().sort((a, b) => a.order - b.order);
export type OpeningShotRow = {
  readonly id: string;
  readonly order: number;
  readonly duration_seconds: number;
  readonly fade_seconds: number;
  readonly start_pos: readonly [number, number, number];
  readonly end_pos: readonly [number, number, number];
  readonly start_look_at: readonly [number, number, number];
  readonly end_look_at: readonly [number, number, number];
  readonly speaker_key: string;
  readonly caption_key: string;
  readonly title_key?: string | null;
};
export const openingShotRows = rows<OpeningShotRow>(openingCinematic).slice().sort((a, b) => a.order - b.order);


export type SkyOfDayRow = typeof skyTimeOfDay.clear_noon;
export type WeatherSeaRow = typeof weatherSea.Clear_Calm;
export type EnvironmentDebugParameter = keyof typeof environmentDebug;
export type EnvironmentDebugRow = Omit<typeof environmentDebug.sunIntensity, 'id'> & { readonly id: EnvironmentDebugParameter };
export const environmentDebugRows = rows<EnvironmentDebugRow>(environmentDebug);
export const skyOfDayRows = rows<SkyOfDayRow>(skyTimeOfDay);
export const weatherSeaRows = rows<WeatherSeaRow>(weatherSea);

export const GameConfig = {
  fp: fpCamera.default,
  session: gameSession,
  sky: skyTimeOfDay,
  weather: weatherSea,
  harbor: harborHotspots,
  harborLayout: harborSceneLayout.default,
  fishing: fishingRig.default,
  harborLife: harborLife.default,
  nativeOcean: nativeOcean.default,
  workers: Object.values(harborWorkers),
  proceduralSky: proceduralSky.default,
  environment: environmentCycle.default,
  environmentDebug,
  seabedEcology: seabedEcology.default,
  shop: shopCatalog as unknown as Record<string, ShopItemRow>,
  fishSpecies: fishSpecies as unknown as Record<string, FishSpeciesRow>,
  fishingSpots: fishingSpots as unknown as Record<string, FishingSpotRow>,
  boatTiers: boatTiers as unknown as Record<string, BoatTierRow>,
  contracts: fishingContracts as unknown as Record<string, FishingContractRow>,
  tutorialSteps: tutorialSteps as unknown as Record<string, TutorialStepRow>,
  tutorialNavigation: tutorialNavigationConfig.default,
  rodChange: rodChangeConfig.default,
  uiTheme: uiTheme.default,
} as const;

export function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const n = parseInt(h.length === 3 ? h.replace(/(.)/g, '$1$1') : h, 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
