import { defineComponent, defineResource, type World } from '@forgeax/engine-ecs';
import {
  DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
  EMPTY_LIGHT_FUNCTION_ATLAS_STATS,
  LIGHT_FUNCTION_DEFAULT_DISABLED_BRIGHTNESS,
  LIGHT_FUNCTION_DEFAULT_FADE_DISTANCE,
  LIGHT_FUNCTION_UV_MODE_VALUE,
  type LightFunctionAtlasSettingsData,
  type LightFunctionAtlasSettingsPatch,
  type LightFunctionAtlasStatsData,
  normalizeLightFunctionAtlasSettings,
} from '@forgeax/engine-render-kernel';

export {
  DEFAULT_LIGHT_FUNCTION_ATLAS_DEBUG_PREVIEW_LAYOUT,
  DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS,
  EMPTY_LIGHT_FUNCTION_ATLAS_STATS,
  LIGHT_FUNCTION_ATLAS_EDGE_SIZE_MAX,
  LIGHT_FUNCTION_ATLAS_EDGE_SIZE_MIN,
  LIGHT_FUNCTION_ATLAS_MAX_ATLAS_RESOLUTION,
  LIGHT_FUNCTION_ATLAS_SLOT_RESOLUTION_MIN,
  LIGHT_FUNCTION_ATLAS_SLOT_RESOLUTIONS,
  LIGHT_FUNCTION_DEFAULT_DISABLED_BRIGHTNESS,
  LIGHT_FUNCTION_DEFAULT_FADE_DISTANCE,
  LIGHT_FUNCTION_UV_MODE_VALUE,
  type LightFunctionAtlasDebugPreviewLayout,
  type LightFunctionAtlasSettingsData,
  type LightFunctionAtlasSettingsPatch,
  type LightFunctionAtlasSlotAssignment,
  type LightFunctionAtlasSlotResolution,
  type LightFunctionAtlasStatsData,
  normalizeLightFunctionAtlasSettings,
} from '@forgeax/engine-render-kernel';

export const LightFunction = defineComponent('LightFunction', {
  /** Cooked `MaterialAsset` in the `'light-function'` domain (`domain: 'light-function'`). */
  material: { type: 'asset<material>' },
  scale: { type: 'array<f32, 3>', default: new Float32Array([10, 10, 10]) },
  fadeDistance: { type: 'f32', default: LIGHT_FUNCTION_DEFAULT_FADE_DISTANCE },
  disabledBrightness: { type: 'f32', default: LIGHT_FUNCTION_DEFAULT_DISABLED_BRIGHTNESS },
  uvMode: {
    type: 'enum',
    labels: LIGHT_FUNCTION_UV_MODE_VALUE,
    default: LIGHT_FUNCTION_UV_MODE_VALUE.repeat,
  },
  anchor: { type: 'array<f32, 3>', default: new Float32Array([0, 0, 0]) },
  rollDeg: { type: 'f32', default: 0 },
  rectConeAngleDeg: { type: 'f32', default: 0 },
});
export const LightFunctionAtlasSettings = defineResource<LightFunctionAtlasSettingsData>(
  'LightFunctionAtlasSettings',
);
export function readLightFunctionAtlasSettings(world: World): LightFunctionAtlasSettingsData {
  if (!world.hasResource(LightFunctionAtlasSettings)) return DEFAULT_LIGHT_FUNCTION_ATLAS_SETTINGS;
  const cur = world.getResource<LightFunctionAtlasSettingsData>(LightFunctionAtlasSettings);
  return Object.isFrozen(cur) ? cur : normalizeLightFunctionAtlasSettings(cur);
}
export function setLightFunctionAtlasSettings(
  world: World,
  patch: LightFunctionAtlasSettingsPatch,
): LightFunctionAtlasSettingsData {
  const next = normalizeLightFunctionAtlasSettings(patch, readLightFunctionAtlasSettings(world));
  world.insertResource(LightFunctionAtlasSettings, next);
  return next;
}
export const LightFunctionAtlasStats =
  defineResource<LightFunctionAtlasStatsData>('LightFunctionAtlasStats');
const WORLD_LF_STATS = new WeakMap<World, LightFunctionAtlasStatsData>();
export function readLightFunctionAtlasStats(world: World): LightFunctionAtlasStatsData {
  return (
    WORLD_LF_STATS.get(world) ??
    (world.hasResource(LightFunctionAtlasStats)
      ? world.getResource<LightFunctionAtlasStatsData>(LightFunctionAtlasStats)
      : EMPTY_LIGHT_FUNCTION_ATLAS_STATS)
  );
}
export function publishLightFunctionAtlasStats(
  world: World,
  stats: LightFunctionAtlasStatsData,
): void {
  WORLD_LF_STATS.set(world, stats);
}
