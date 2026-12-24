import { defineResource, type World } from '@forgeax/engine-ecs';
import { ResourceInvalidValueError } from '@forgeax/engine-render-kernel';
import { err, ok, type Result } from '@forgeax/engine-types';
export type TransparentSortConfig = Readonly<Record<'mode' | 'yzAlpha', number>>;
export const TRANSPARENT_SORT_CONFIG_KEY =
  defineResource<TransparentSortConfig>('TransparentSortConfig');
export const TRANSPARENT_SORT_MODE_LAYER_Z = 0;
export const TRANSPARENT_SORT_MODE_LAYER_Y = 1;
export const TRANSPARENT_SORT_MODE_LAYER_YZ = 2;
export const TRANSPARENT_SORT_MODE_DISTANCE = 3;
export const TransparentSort = Object.freeze({
  layerZ: TRANSPARENT_SORT_MODE_LAYER_Z,
  layerY: TRANSPARENT_SORT_MODE_LAYER_Y,
  layerYZ: TRANSPARENT_SORT_MODE_LAYER_YZ,
  distance: TRANSPARENT_SORT_MODE_DISTANCE,
  configure: setTransparentSortConfig,
} as const);
const DEFAULT_CONFIG: TransparentSortConfig = Object.freeze({
  mode: TRANSPARENT_SORT_MODE_LAYER_Z,
  yzAlpha: 1.0,
});
const VALID_MODES: ReadonlySet<number> = new Set<number>([
  TRANSPARENT_SORT_MODE_LAYER_Z,
  TRANSPARENT_SORT_MODE_LAYER_Y,
  TRANSPARENT_SORT_MODE_LAYER_YZ,
  TRANSPARENT_SORT_MODE_DISTANCE,
]);
const EXPECTED_MODE = 'mode \u2208 {0, 1, 2, 3}';
const HINT_MODE = '0=layer-z, 1=layer-y, 2=layer-yz, 3=distance';
export function getTransparentSortConfig(world: World): TransparentSortConfig {
  if (!world.hasResource(TRANSPARENT_SORT_CONFIG_KEY)) return DEFAULT_CONFIG;
  return world.getResource(TRANSPARENT_SORT_CONFIG_KEY);
}
export function setTransparentSortConfig(
  world: World,
  cfg: TransparentSortConfig,
): Result<void, ResourceInvalidValueError> {
  if (!VALID_MODES.has(cfg.mode)) {
    return err(
      new ResourceInvalidValueError(EXPECTED_MODE, HINT_MODE, {
        receivedMode: cfg.mode,
        receivedKey: TRANSPARENT_SORT_CONFIG_KEY.name,
      }),
    );
  }
  world.insertResource<TransparentSortConfig>(TRANSPARENT_SORT_CONFIG_KEY, {
    mode: cfg.mode,
    yzAlpha: cfg.yzAlpha,
  });
  return ok(undefined);
}
export interface ActiveCamera {
  readonly entity: number;
  readonly viewEntity?: number;
}
export const ACTIVE_CAMERA_KEY = defineResource<ActiveCamera>('ActiveCamera');
export function getActiveCamera(world: World): ActiveCamera | undefined {
  if (!world.hasResource(ACTIVE_CAMERA_KEY)) return undefined;
  return world.getResource(ACTIVE_CAMERA_KEY);
}
export function setActiveCamera(world: World, entity: number, viewEntity?: number): void {
  world.insertResource<ActiveCamera>(
    ACTIVE_CAMERA_KEY,
    viewEntity === undefined ? { entity } : { entity, viewEntity },
  );
}
export function selectActiveCameraIndex(
  cameraEntities: readonly number[],
  activeEntity: number | undefined,
): number {
  if (activeEntity === undefined) return -1;
  return cameraEntities.indexOf(activeEntity);
}
