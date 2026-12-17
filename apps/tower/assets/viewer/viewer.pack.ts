import type { GameHost, GameProjectionValue } from '@forgeax/engine/app';
import type { AssetRegistry } from '@forgeax/engine/assets-runtime';
import {
  type EntityHandle,
  Time,
  Update,
  type World,
  defineSystem,
} from '@forgeax/engine/ecs';
import {
  INPUT_SNAPSHOT_RESOURCE_KEY,
  InputFrameStartScan,
  type InputSnapshot,
} from '@forgeax/engine/input';
import { definePack } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import {
  AmbientOcclusion,
  BLOOM_ENABLED,
  Camera,
  DepthOfField,
  Fog,
  LensEffects,
  LightFunction,
  MeshFilter,
  MeshRenderer,
  PlanarReflection,
  PointLight,
  ScreenSpaceReflection,
  Skylight,
  SpotLight,
  Visibility,
  VisibilityStateValue,
  readLightFunctionAtlasSettings,
  readLightFunctionAtlasStats,
  setLightFunctionAtlasSettings,
} from '@forgeax/engine/render';
import {
  Name,
  PropagateTransforms,
  sceneEntity,
  setTransformLookAt,
  worldResolveSceneEntity,
} from '@forgeax/engine/scene';
import { type AssetHandle, type MaterialValue, ok } from '@forgeax/engine/types';
import {
  GOD_RAY_BASE_VALUES,
  getActiveSanctuaryAtmosphereController,
} from '../lighting/atmosphere.pack.ts';
import {
  DEFAULT_SANCTUARY_POST_FX_CONFIG,
  tonemapValueFromMode,
} from '../lighting/post-process.pack.ts';
import {
  ATMOSPHERE_GUIDS,
  CUTAWAY_EAST_UPPER_TAG,
  CUTAWAY_ROOF_TAG,
  FULL_MOON_MATERIAL_GUID,
  LIGHT_FUNCTION_GUIDS,
  MATERIAL_GUIDS,
  PACKAGE_IDS,
  WATER_CAPTURE_CULL_MASK,
  WATER_GUIDS,
} from '../shared/asset-refs.ts';
import {
  CAMERA_BY_ID,
  DEFAULT_CAMERA_ID,
  REFERENCE_CAMERAS,
  type ReferenceCameraId,
  type ReferenceCameraSpec,
  type ViewerQueryParams,
  findCameraByQuery,
  parseViewerQuery,
} from '../shared/cameras.ts';
import {
  CLOCKWORK_CAPTURE_TIMESTAMPS,
  type ClockworkState,
} from '../shared/clockwork-contract.ts';
import {
  DEFAULT_LOOKDEV_STATE,
  FLOOR_BALANCE_PRESETS,
  type FloorBalancePresetId,
  type SanctuaryLookdevPatch,
  type SanctuaryLookdevState,
  mergeLookdevState,
} from '../shared/lookdev-contract.ts';
import { getActiveShallowWaterController } from '../water/shallow-water.pack.ts';
import { getSanctuaryModeArbiter } from '../player-adapter/clocktower-player-adapter.ts';
import {
  CLOCKWORK_DEFAULT_SPEED,
  CLOCKWORK_ENTITY_KEYS,
  type ClockworkAnimController,
  getActiveClockworkAnimController,
  installClockworkAnimation,
  setActiveClockworkAnimController,
} from './clockwork-anim.ts';

/** Canonical SceneAsset sourceKey authored by `assets/scene.pack.ts`. */
export const SANCTUARY_SCENE_SOURCE_KEY = 'scene/sanctuary' as const;

/**
 * Canonical SceneAsset entity keys expected from `assets/scene.pack.ts`.
 * `viewer.pack.ts` resolves these directly via `worldResolveSceneEntity` and falls back
 * gracefully to ECS component / `Name` queries if optional entities are absent.
 */
export const SANCTUARY_SCENE_KEYS = Object.freeze({
  camera: 'camera',
  fog: 'env-fog',
  roseWindowLight: 'light-rose-window',
  clockworkFrontFill: 'rose-clockwork-front-fill',
  shallowWater: 'shallow-water-sheet',
  godRaysRoot: 'god-rays-root',
  cutawayRoof: CUTAWAY_ROOF_TAG,
  cutawayEastUpper: CUTAWAY_EAST_UPPER_TAG,
  clockwork: CLOCKWORK_ENTITY_KEYS,
});

export interface SanctuarySceneService {
  readonly root: EntityHandle;
  readonly sceneSourceKey?: string;
}

declare module '@forgeax/engine/plugin' {
  interface EngineContextServices {
    sanctuaryScene: SanctuarySceneService;
    sanctuaryViewer: SanctuaryViewerController;
  }
}

/** Cross-realm MessagePort channels shared between `viewer.pack.ts` (engine) and `debug-hud` (frontend). */
export const SANCTUARY_VIEWER_STATE_CHANNEL = 'astral-clocktower/viewer-state' as const;
export const SANCTUARY_VIEWER_COMMAND_CHANNEL = 'astral-clocktower/viewer-command' as const;

export interface SanctuaryViewerSnapshot {
  readonly viewId: ReferenceCameraId;
  readonly viewLabel: string;
  readonly cameraPos: readonly [number, number, number];
  readonly cameraTarget: readonly [number, number, number];
  readonly fovDeg: number;
  readonly hudVisible: boolean;
  readonly clockwork: {
    readonly playing: boolean;
    readonly speed: number;
    readonly timeSec: number;
    readonly cyclePhase: number;
    readonly hourAngleRad: number;
    readonly minuteAngleRad: number;
    readonly innerRingAngleRad: number;
    readonly gearAnglesRad: readonly [number, number, number, number];
    readonly resolvedEntities: number;
  };
  readonly lightFunction: {
    readonly enabled: boolean;
    readonly debugPreview: boolean;
    readonly saturation: number;
    readonly atlasFormat: string;
    readonly activeLights: number;
    readonly uniqueSlots: number;
    readonly deduplicatedCount: number;
  };
  readonly water: {
    readonly visible: boolean;
    readonly planarEnabled: boolean;
    readonly planarDistortion: number;
  };
  readonly atmosphere: {
    readonly fogEnabled: boolean;
    readonly godRaysVisible: boolean;
  };
  readonly cutaway: {
    readonly hideRoof: boolean;
    readonly hideEastUpper: boolean;
  };
  readonly lookdev: SanctuaryLookdevState;
}

export interface SanctuaryViewerStateMessage {
  readonly channel: typeof SANCTUARY_VIEWER_STATE_CHANNEL;
  readonly kind: 'snapshot';
  readonly state: SanctuaryViewerSnapshot;
}

export type SanctuaryViewerCommand =
  | { readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL; readonly kind: 'request-snapshot' }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'apply-query';
      readonly search: string;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'set-camera';
      readonly view: string;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'set-camera-pose';
      readonly pos: readonly [number, number, number];
      readonly target: readonly [number, number, number];
      readonly fovDeg?: number;
    }
  | { readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL; readonly kind: 'reset-camera' }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'set-hud-visible';
      readonly visible: boolean;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'set-lf-enabled';
      readonly enabled: boolean;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'set-lf-pip';
      readonly debugPreview: boolean;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'set-lf-saturation';
      readonly saturation: number;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'set-clock-playing';
      readonly playing: boolean;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'toggle-clock-playing';
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'set-clock-speed';
      readonly speed: number;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'set-clock-time';
      readonly timeSec: number;
      readonly pause?: boolean;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'set-water-visible';
      readonly visible: boolean;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'set-planar-reflection';
      readonly enabled?: boolean;
      readonly distortion?: number;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'set-fog-enabled';
      readonly enabled: boolean;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'set-cutaway';
      readonly hideRoof?: boolean;
      readonly hideEastUpper?: boolean;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'patch-lookdev';
      readonly patch: SanctuaryLookdevPatch;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'apply-floor-preset';
      readonly preset: FloorBalancePresetId;
    }
  | {
      readonly channel: typeof SANCTUARY_VIEWER_COMMAND_CHANNEL;
      readonly kind: 'reset-lookdev';
    };

export interface SanctuaryViewerController {
  readonly getSnapshot: () => SanctuaryViewerSnapshot;
  readonly selectCamera: (viewOrHotkey: ReferenceCameraId | number | string) => boolean;
  readonly setCameraPose: (
    pos: readonly [number, number, number],
    target: readonly [number, number, number],
    fovDeg?: number,
  ) => void;
  readonly resetCamera: () => void;
  readonly setHudVisible: (visible: boolean) => void;
  readonly toggleHudVisible: () => boolean;
  readonly setLightFunctionEnabled: (enabled: boolean) => void;
  readonly setLightFunctionPip: (debugPreview: boolean) => void;
  readonly setLightFunctionSaturation: (saturation: number) => void;
  readonly setClockworkPlaying: (playing: boolean) => void;
  readonly toggleClockworkPlaying: () => boolean;
  readonly setClockworkSpeed: (speed: number) => void;
  readonly setClockworkTime: (timeSec: number, options?: { readonly pause?: boolean }) => ClockworkState;
  readonly setWaterVisible: (visible: boolean) => void;
  readonly setPlanarReflection: (patch: {
    readonly enabled?: boolean;
    readonly distortion?: number;
  }) => void;
  readonly setFogEnabled: (enabled: boolean) => void;
  readonly setCutaway: (patch: {
    readonly hideRoof?: boolean;
    readonly hideEastUpper?: boolean;
  }) => void;
  readonly patchLookdev: (patch: SanctuaryLookdevPatch) => SanctuaryLookdevState;
  readonly applyFloorPreset: (preset: FloorBalancePresetId) => SanctuaryLookdevState;
  readonly resetLookdev: () => SanctuaryLookdevState;
  readonly applyQuery: (query: ViewerQueryParams) => void;
}

export const SANCTUARY_VIEWER_GLOBAL_SYMBOL = Symbol.for('astral-clocktower/sanctuary-viewer');

let activeSanctuaryViewer: SanctuaryViewerController | undefined;

export function getActiveSanctuaryViewerController(): SanctuaryViewerController | undefined {
  return (
    activeSanctuaryViewer ??
    ((globalThis as Record<symbol, unknown>)[SANCTUARY_VIEWER_GLOBAL_SYMBOL] as
      | SanctuaryViewerController
      | undefined)
  );
}

const MAX_PITCH_RAD = (85 * Math.PI) / 180;
const MIN_ZOOM_DIST = 1.2;
const MAX_ZOOM_DIST = 90.0;
const ORBIT_RAD_PER_PX = 0.0052;
const LOOK_RAD_PER_PX = 0.0036;
const FLY_SPEED_MPS = 8.0;
const FLY_BOOST_MULT = 2.6;
const DEFAULT_FOG_DENSITY = DEFAULT_LOOKDEV_STATE.fogDensity;
const DEFAULT_PLANAR_DISTORTION = DEFAULT_LOOKDEV_STATE.planarDistortion;
const MIN_PLANAR_DISTORTION = 0.0;
const MAX_PLANAR_DISTORTION = 5.0;
const MIN_LF_SATURATION = 0.0;
const MAX_LF_SATURATION = 1.5;

interface SavedPlanarReflectionConfig {
  readonly normal: [number, number, number];
  readonly distance: number;
  readonly clipBias: number;
  distortion: number;
  readonly distanceFadeStartM: number;
  readonly distanceFadeEndM: number;
  readonly angleFadeStartDegrees: number;
  readonly angleFadeEndDegrees: number;
  readonly captureCullMask: number;
  readonly captureExtraFovDegrees: number;
  readonly resolutionScale: number;
  readonly generateMipmaps: boolean;
  readonly updateIntervalFrames: number;
}

function createDefaultPlanarConfig(): SavedPlanarReflectionConfig {
  return {
    normal: [0, 1, 0],
    distance: -0.02,
    clipBias: 0.002,
    distortion: DEFAULT_PLANAR_DISTORTION,
    distanceFadeStartM: 0.25,
    distanceFadeEndM: 0.55,
    angleFadeStartDegrees: 22,
    angleFadeEndDegrees: 35,
    captureCullMask: WATER_CAPTURE_CULL_MASK,
    captureExtraFovDegrees: 8,
    resolutionScale: 0.75,
    generateMipmaps: true,
    updateIntervalFrames: 1,
  };
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function asProjection<T>(value: T): GameProjectionValue {
  return value as unknown as GameProjectionValue;
}

function sphericalFromOffset(dx: number, dy: number, dz: number): {
  dist: number;
  yaw: number;
  pitch: number;
} {
  const dist = Math.max(1e-4, Math.hypot(dx, dy, dz));
  const yaw = Math.atan2(dx, dz);
  const pitch = Math.asin(clamp(dy / dist, -1, 1));
  return { dist, yaw, pitch };
}

function offsetFromSpherical(dist: number, yaw: number, pitch: number): [number, number, number] {
  const cosP = Math.cos(pitch);
  return [dist * cosP * Math.sin(yaw), dist * Math.sin(pitch), dist * cosP * Math.cos(yaw)];
}

function setEntityVisible(world: World, entity: EntityHandle, visible: boolean): void {
  const state = visible ? VisibilityStateValue.visible : VisibilityStateValue.hidden;
  if (world.hasComponent(entity, Visibility)) {
    const res = world.set(entity, Visibility, { state });
    if (!res.ok) return;
  } else {
    const res = world.addComponent(entity, { component: Visibility, data: { state } });
    if (!res.ok) return;
  }
}

function setEntityGroupVisible(
  world: World,
  entities: readonly EntityHandle[],
  visible: boolean,
): void {
  for (let i = 0; i < entities.length; i += 1) {
    setEntityVisible(world, entities[i]!, visible);
  }
}

function tryResolveKey(
  world: World,
  sceneRoot: EntityHandle | undefined,
  sceneSourceKey: string,
  key: string,
): EntityHandle | undefined {
  if (sceneRoot === undefined) return undefined;
  const resolved = worldResolveSceneEntity(world, sceneRoot, sceneEntity(sceneSourceKey, key));
  return resolved.ok ? resolved.value : undefined;
}

function collectMatchingEntities(
  world: World,
  sceneRoot: EntityHandle | undefined,
  sceneSourceKey: string,
  primaryKey: string,
  namePredicate: (lowerName: string) => boolean,
): EntityHandle[] {
  const found = new Set<EntityHandle>();
  const direct = tryResolveKey(world, sceneRoot, sceneSourceKey, primaryKey);
  if (direct !== undefined) {
    found.add(direct);
  }
  const queryRes = world.query({ read: [Name] });
  if (queryRes.ok) {
    for (const row of queryRes.value) {
      if (namePredicate(row.get(Name).value.trim().toLowerCase())) {
        found.add(row.entity);
      }
    }
  }
  return Array.from(found);
}

function resolveMainCamera(
  world: World,
  sceneRoot: EntityHandle | undefined,
  sceneSourceKey: string,
): EntityHandle {
  const direct = tryResolveKey(world, sceneRoot, sceneSourceKey, SANCTUARY_SCENE_KEYS.camera);
  if (direct !== undefined) return direct;
  const queryRes = world.query({ read: [Camera] });
  if (queryRes.ok) {
    for (const row of queryRes.value) {
      return row.entity;
    }
  }
  throw new Error('astral-clocktower/viewer requires a Camera entity in scene/sanctuary');
}

function resolveFogEntity(
  world: World,
  sceneRoot: EntityHandle | undefined,
  sceneSourceKey: string,
): EntityHandle | undefined {
  const direct = tryResolveKey(world, sceneRoot, sceneSourceKey, SANCTUARY_SCENE_KEYS.fog);
  if (direct !== undefined) return direct;
  const queryRes = world.query({ read: [Fog] });
  if (queryRes.ok) {
    for (const row of queryRes.value) {
      return row.entity;
    }
  }
  return undefined;
}

function resolveRoseLfSaturationKey(
  assets: AssetRegistry | undefined,
  material: AssetHandle<'material'> | undefined,
): 'uSaturation' | 'saturation' {
  if (assets === undefined || material === undefined) return 'uSaturation';
  const readMat = assets.read(material);
  if (readMat.ok && readMat.value && typeof readMat.value === 'object' && 'values' in readMat.value) {
    const values = (readMat.value as { values?: Record<string, unknown> }).values;
    if (values && 'saturation' in values && !('uSaturation' in values)) return 'saturation';
  }
  return 'uSaturation';
}

// Toggling fog off and on restores the authored density.
function readAuthoredFogDensity(world: World, fogEntity: EntityHandle | undefined): number {
  if (fogEntity === undefined || !world.hasComponent(fogEntity, Fog)) return DEFAULT_FOG_DENSITY;
  const fogData = world.get(fogEntity, Fog);
  return fogData.ok && Number.isFinite(fogData.value.density) && fogData.value.density > 0
    ? fogData.value.density
    : DEFAULT_FOG_DENSITY;
}

// Keep the authored plane and capture mask when toggling reflections.
function readAuthoredPlanar(world: World, cameraEntity: EntityHandle): {
  savedPlanar: SavedPlanarReflectionConfig;
  planarEnabled: boolean;
} {
  const savedPlanar = createDefaultPlanarConfig();
  const planarEnabled = world.hasComponent(cameraEntity, PlanarReflection);
  if (planarEnabled) {
    const pr = world.get(cameraEntity, PlanarReflection);
    if (pr.ok) {
      const d = pr.value;
      savedPlanar.normal[0] = d.normal[0] ?? 0;
      savedPlanar.normal[1] = d.normal[1] ?? 1;
      savedPlanar.normal[2] = d.normal[2] ?? 0;
      Object.assign(savedPlanar, {
        distance: d.distance,
        clipBias: d.clipBias,
        distortion: d.distortion,
        distanceFadeStartM: d.distanceFadeStartM,
        distanceFadeEndM: d.distanceFadeEndM,
        angleFadeStartDegrees: d.angleFadeStartDegrees,
        angleFadeEndDegrees: d.angleFadeEndDegrees,
        captureCullMask: d.captureCullMask,
        captureExtraFovDegrees: d.captureExtraFovDegrees,
        resolutionScale: d.resolutionScale,
        generateMipmaps: d.generateMipmaps,
        updateIntervalFrames: d.updateIntervalFrames,
      });
    }
  }
  return { savedPlanar, planarEnabled };
}

function readWindowLocationSearch(): string | undefined {
  const search = (globalThis as { location?: { search?: string } }).location?.search;
  return typeof search === 'string' && search.length > 0 ? search : undefined;
}

function isViewerCommand(raw: unknown): raw is SanctuaryViewerCommand {
  return (
    raw !== null &&
    typeof raw === 'object' &&
    'channel' in raw &&
    (raw as { channel?: unknown }).channel === SANCTUARY_VIEWER_COMMAND_CHANNEL &&
    'kind' in raw &&
    typeof (raw as { kind?: unknown }).kind === 'string'
  );
}

/**
 * Standalone deterministic clockwork animation plugin (`PLUGIN_GUIDS.clockworkAnim`).
 * Can be mounted independently in `world.pack.ts` before `sanctuaryViewer`, or omitted
 * (in which case `sanctuaryViewer` installs a fallback clockwork animation instance).
 */
export const clockworkAnimPlugin: Plugin = {
  name: 'astral-clocktower/clockwork-anim',
  inject: ['world'],
  provide: ['clockworkAnim'],
  apply(ctx) {
    const world = ctx.world;
    const sceneService = ctx.get('sanctuaryScene', false) as SanctuarySceneService | undefined;
    const search = readWindowLocationSearch();
    const initialQuery = search !== undefined ? parseViewerQuery(search) : undefined;

    ctx.effect(function* () {
      const controller = installClockworkAnimation(world, sceneService?.root, {
        sceneSourceKey: sceneService?.sceneSourceKey ?? SANCTUARY_SCENE_SOURCE_KEY,
        initialTimeSec: initialQuery?.clockTime ?? 0,
        initialPlaying: initialQuery ? initialQuery.clock === 'play' : true,
        initialSpeed: CLOCKWORK_DEFAULT_SPEED,
      });
      setActiveClockworkAnimController(controller);
      yield ctx.provide('clockworkAnim', controller);
      yield () => {
        if (getActiveClockworkAnimController() === controller) {
          setActiveClockworkAnimController(undefined);
        }
        controller.dispose();
      };
    }, 'astral-clocktower/clockwork-anim');
  },
};

/**
 * Interactive Stage 1 runtime viewer for Astral Clocktower (`PLUGIN_GUIDS.viewer`).
 *
 * Capabilities:
 * - Clean startup on `01_master`, debug HUD hidden by default (`hud: false`)
 * - Hotkeys `1`-`8` switch the 8 canonical cameras and automatically toggle `cutaway-roof`
 *   and `cutaway-east-upper` visibility groups (`02_overhead` hides roof; `04_cutaway` hides
 *   roof + east upper; all other views restore the full enclosed sanctuary)
 * - Left-drag Orbit, Right-drag free-look, Wheel zoom, `WASD` + `Q/E` fly (`Shift` boost),
 *   `R` reset view, `Space` toggle clockwork play/pause, `H` toggle collapsible debug HUD
 * - Full URL query parameter application via `parseViewerQuery` (both local and Worker modes)
 * - Live controls for RGB LightFunction, Atlas Debug PiP, LF saturation, clockwork playback
 *   & `t0/t1/t2` jumps, 2 cm shallow water visibility, `PlanarReflection` on/off + distortion,
 *   Fog/god-rays, and manual cutaway overrides
 * - Read-only `gameProjection` registration (`sanctuary.viewer`) for automated inspection
 */
export const sanctuaryViewer: Plugin = {
  name: 'astral-clocktower/viewer',
  inject: ['world', 'gameHost'],
  provide: ['sanctuaryViewer'],
  async apply(ctx) {
    const world = ctx.world;
    const host: GameHost | undefined = ctx.gameHost;
    if (host === undefined) {
      throw new Error('astral-clocktower/viewer requires the App-owned GameHost');
    }
    const assets = ctx.get('assets', false) as AssetRegistry | undefined;
    const sceneService = ctx.get('sanctuaryScene', false) as SanctuarySceneService | undefined;
    const sceneRoot = sceneService?.root;
    const sceneSourceKey = sceneService?.sceneSourceKey ?? SANCTUARY_SCENE_SOURCE_KEY;

    const cameraEntity = resolveMainCamera(world, sceneRoot, sceneSourceKey);
    const fogEntity = resolveFogEntity(world, sceneRoot, sceneSourceKey);

    const cutawayRoofEntities = collectMatchingEntities(
      world,
      sceneRoot,
      sceneSourceKey,
      SANCTUARY_SCENE_KEYS.cutawayRoof,
      (name) => name === CUTAWAY_ROOF_TAG || name.includes(CUTAWAY_ROOF_TAG),
    );
    const cutawayEastUpperEntities = collectMatchingEntities(
      world,
      sceneRoot,
      sceneSourceKey,
      SANCTUARY_SCENE_KEYS.cutawayEastUpper,
      (name) => name === CUTAWAY_EAST_UPPER_TAG || name.includes(CUTAWAY_EAST_UPPER_TAG),
    );
    const shallowWaterEntities = collectMatchingEntities(
      world,
      sceneRoot,
      sceneSourceKey,
      SANCTUARY_SCENE_KEYS.shallowWater,
      (name) => name === 'shallow-water-sheet' || name === 'shallow water sheet',
    );
    const godRayEntities = collectMatchingEntities(
      world,
      sceneRoot,
      sceneSourceKey,
      SANCTUARY_SCENE_KEYS.godRaysRoot,
      (name) => name.includes('god-ray') || name.includes('god ray') || name.includes('dust-mote'),
    );
    const roseSpotEntity =
      tryResolveKey(world, sceneRoot, sceneSourceKey, SANCTUARY_SCENE_KEYS.roseWindowLight) ??
      collectMatchingEntities(
        world,
        sceneRoot,
        sceneSourceKey,
        SANCTUARY_SCENE_KEYS.roseWindowLight,
        (name) => name.includes('rose-window') || name.includes('rose window'),
      ).find((e) => world.hasComponent(e, SpotLight));
    const eastLancetSpotEntities = collectMatchingEntities(
      world,
      sceneRoot,
      sceneSourceKey,
      'light-lancet-east-0',
      (name) => name.includes('lancet'),
    ).filter((e) => world.hasComponent(e, SpotLight));
    const skylightEntity =
      tryResolveKey(world, sceneRoot, sceneSourceKey, 'skylight') ??
      (() => {
        const res = world.query({ read: [Skylight] });
        if (res.ok) {
          for (const row of res.value) return row.entity;
        }
        return undefined;
      })();
    const vaultBounceEntities = collectMatchingEntities(
      world,
      sceneRoot,
      sceneSourceKey,
      'nave-vault-moon-bounce-center',
      (name) => name.includes('nave vault moonlight bounce') || name.includes('nave-vault-moon-bounce'),
    ).filter((e) => world.hasComponent(e, PointLight));

    const clockworkFrontFillEntity = collectMatchingEntities(
      world,
      sceneRoot,
      sceneSourceKey,
      SANCTUARY_SCENE_KEYS.clockworkFrontFill,
      (name) => name === 'rose clockwork front fill' || name === SANCTUARY_SCENE_KEYS.clockworkFrontFill,
    ).find((e) => world.hasComponent(e, PointLight));

    // Optional live material handles for zero-recompile Lookdev control.
    const loadedMaterialHandles: AssetHandle<'material'>[] = [];
    const tryLoadMaterial = async (
      guid: Parameters<AssetRegistry['load']>[0],
    ): Promise<AssetHandle<'material'> | undefined> => {
      if (assets === undefined) return undefined;
      try {
        const loaded = await assets.load(guid, 'material');
        if (loaded.ok) {
          loadedMaterialHandles.push(loaded.value);
          return loaded.value;
        }
      } catch {
        // Material may not be registered in headless unit tests.
      }
      return undefined;
    };

    const roseLfMatHandle = await tryLoadMaterial(LIGHT_FUNCTION_GUIDS.roseWindowMaterial);
    const lancetLfMatHandle = await tryLoadMaterial(LIGHT_FUNCTION_GUIDS.sideLancetMaterial);
    const stoneFloorMatHandle = await tryLoadMaterial(MATERIAL_GUIDS.stoneFloor);
    const roseGlassMatHandle = await tryLoadMaterial(MATERIAL_GUIDS.roseKaleidoscopeGlass);
    const lancetGlassMatHandle = await tryLoadMaterial(MATERIAL_GUIDS.glassLancet);
    const agedBronzeMatHandle = await tryLoadMaterial(MATERIAL_GUIDS.agedBronze);
    const clockworkBronzeMatHandle = await tryLoadMaterial(MATERIAL_GUIDS.clockworkBronze);
    const clockworkIronMatHandle = await tryLoadMaterial(MATERIAL_GUIDS.clockworkIron);
    const moonDiscMatHandle = await tryLoadMaterial(FULL_MOON_MATERIAL_GUID);
    const godRayMatHandle = await tryLoadMaterial(ATMOSPHERE_GUIDS.godRayMaterial);
    const shallowWaterMatHandle = await tryLoadMaterial(WATER_GUIDS.material);

    // `hall-floor-slab`, `rose-window-glass-kaleidoscope`, `shallow-water-sheet`, `full-moon-disc`,
    // and `god-ray-*` already declare explicit `MeshRenderer.materials` in `scene.pack.ts`.
    // Keep all other architecture/prop meshes on `materials: []` (mesh-slot defaultMaterial) so
    // `executeRenderTargetWorldDraw` does not deep-copy 150+ material assets every frame.

    let roseLfSaturationKey = resolveRoseLfSaturationKey(assets, roseLfMatHandle);
    let authoredFogDensity = readAuthoredFogDensity(world, fogEntity);
    const authoredPlanar = readAuthoredPlanar(world, cameraEntity);
    const savedPlanar = authoredPlanar.savedPlanar;
    let planarEnabled = authoredPlanar.planarEnabled;

    // Initialize Atlas & Lookdev defaults aligned with lookdev-contract.ts.
    const existingAtlas = readLightFunctionAtlasSettings(world);
    let lfEnabled = existingAtlas.enabled;
    let lfPip = false;
    let lfSaturation = DEFAULT_LOOKDEV_STATE.lfSaturation;
    let waterVisible = DEFAULT_LOOKDEV_STATE.waterVisible;
    let fogEnabled = DEFAULT_LOOKDEV_STATE.fogEnabled;
    let godRaysVisible = DEFAULT_LOOKDEV_STATE.godRaysVisible;
    let appliedGodRaysVisibility: boolean | undefined;
    let hideRoof = false;
    let hideEastUpper = false;
    let hudVisible = false;
    let lookdevState: SanctuaryLookdevState = {
      ...DEFAULT_LOOKDEV_STATE,
      fogDensity: authoredFogDensity,
      planarEnabled,
      planarDistortion: savedPlanar.distortion,
    };
    let lookdevRevision = 0;

    const modeArbiter = getSanctuaryModeArbiter();
    const initialSearch = readWindowLocationSearch();
    const initialQuery: ViewerQueryParams = parseViewerQuery(initialSearch ?? '');
    const initialCamSpec: ReferenceCameraSpec =
      CAMERA_BY_ID[initialQuery.view] ?? CAMERA_BY_ID[DEFAULT_CAMERA_ID];

    let viewId: ReferenceCameraId = initialCamSpec.id;
    let viewLabel = initialCamSpec.label;
    let activeFovDeg = initialCamSpec.fovDeg;
    const eye: [number, number, number] = [
      initialCamSpec.pos[0],
      initialCamSpec.pos[1],
      initialCamSpec.pos[2],
    ];
    const target: [number, number, number] = [
      initialCamSpec.target[0],
      initialCamSpec.target[1],
      initialCamSpec.target[2],
    ];

    await ctx.effect(async function* () {
      if (!modeArbiter.isPlayModeActive()) {
        host.setPointerLockAllowed?.(false);
      }

      if (loadedMaterialHandles.length > 0 && assets !== undefined) {
        const handlesToRelease = [...loadedMaterialHandles];
        yield () => {
          for (const handle of handlesToRelease) {
            assets.release(handle);
          }
        };
      }

      // Reuse already-mounted `clockworkAnimPlugin` or install a self-owned fallback cleanly.
      let ownClockwork = false;
      let clockwork =
        (ctx.get('clockworkAnim', false) as ClockworkAnimController | undefined) ??
        getActiveClockworkAnimController();
      if (clockwork === undefined) {
        clockwork = installClockworkAnimation(world, sceneRoot, {
          sceneSourceKey,
          initialTimeSec: initialQuery.clockTime ?? 0,
          initialPlaying: initialQuery.clock === 'play',
          initialSpeed: CLOCKWORK_DEFAULT_SPEED,
        });
        ownClockwork = true;
        setActiveClockworkAnimController(clockwork);
      }
      yield () => {
        if (ownClockwork && clockwork !== undefined) {
          if (getActiveClockworkAnimController() === clockwork) {
            setActiveClockworkAnimController(undefined);
          }
          clockwork.dispose();
        }
      };

      const syncCameraPose = (): void => {
        setTransformLookAt(world, cameraEntity, eye, target).unwrap();
      };

      const syncAtlasSettings = (): void => {
        setLightFunctionAtlasSettings(world, {
          enabled: lfEnabled,
          format: 'rgba8unorm',
          edgeSize: 2,
          slotResolution: 256,
          debugPreview: lfPip,
          debugPreviewLayout: {
            sizePx: 200,
            // Shift Atlas PiP cleanly left of the collapsible top-right Lookdev drawer when open.
            rightPx: hudVisible ? 348 : 16,
            topPx: 16,
            gridOpacity: 0.45,
          },
        });
      };

      const applyLfParams = (nextSat: number, nextGain = lookdevState.lfGain): void => {
        lfSaturation = round3(clamp(nextSat, MIN_LF_SATURATION, MAX_LF_SATURATION));
        const clampedGain = round3(clamp(nextGain, 0, 2.5));
        if (assets === undefined) return;
        if (roseLfMatHandle !== undefined) {
          const values: Record<string, MaterialValue | null> = {
            [roseLfSaturationKey]: lfSaturation,
            uGain: clampedGain,
          };
          const updated = assets.update(roseLfMatHandle, { values });
          if (!updated.ok) {
            const altKey = roseLfSaturationKey === 'uSaturation' ? 'saturation' : 'uSaturation';
            const retry = assets.update(roseLfMatHandle, {
              values: { [altKey]: lfSaturation, uGain: clampedGain },
            });
            if (retry.ok) {
              roseLfSaturationKey = altKey;
            }
          }
        }
        if (lancetLfMatHandle !== undefined) {
          assets.update(lancetLfMatHandle, {
            values: { uSaturation: lfSaturation, uGain: clampedGain },
          });
        }
      };

      const applyLfSaturation = (nextSat: number): void => {
        applyLfParams(nextSat, lookdevState.lfGain);
        lookdevState = mergeLookdevState(lookdevState, { lfSaturation });
        lookdevRevision += 1;
      };

      const applyCutawayState = (nextHideRoof: boolean, nextHideEastUpper: boolean): void => {
        hideRoof = nextHideRoof;
        hideEastUpper = nextHideEastUpper;
        setEntityGroupVisible(world, cutawayRoofEntities, !hideRoof);
        setEntityGroupVisible(world, cutawayEastUpperEntities, !hideEastUpper);
      };

      const applyWaterVisible = (visible: boolean): void => {
        waterVisible = visible;
        const sw = getActiveShallowWaterController();
        if (sw !== undefined) {
          sw.setWaterVisible(waterVisible);
        }
        setEntityGroupVisible(world, shallowWaterEntities, waterVisible);
      };

      const applyPlanarReflection = (
        nextEnabled: boolean,
        nextDistortion?: number,
      ): void => {
        if (nextDistortion !== undefined && Number.isFinite(nextDistortion)) {
          savedPlanar.distortion = round3(
            clamp(nextDistortion, MIN_PLANAR_DISTORTION, MAX_PLANAR_DISTORTION),
          );
        }
        planarEnabled = nextEnabled;
        const sw = getActiveShallowWaterController();
        if (sw !== undefined) {
          sw.setDistortion(savedPlanar.distortion);
          sw.setPlanarReflectionEnabled(planarEnabled);
        }
        const hasComp = world.hasComponent(cameraEntity, PlanarReflection);
        if (!planarEnabled) {
          if (hasComp) {
            world.removeComponent(cameraEntity, PlanarReflection).unwrap();
          }
          return;
        }
        if (hasComp) {
          world
            .set(cameraEntity, PlanarReflection, {
              distortion: savedPlanar.distortion,
            })
            .unwrap();
        } else {
          world
            .addComponent(cameraEntity, {
              component: PlanarReflection,
              data: {
                normal: [...savedPlanar.normal],
                distance: savedPlanar.distance,
                clipBias: savedPlanar.clipBias,
                distortion: savedPlanar.distortion,
                distanceFadeStartM: savedPlanar.distanceFadeStartM,
                distanceFadeEndM: savedPlanar.distanceFadeEndM,
                angleFadeStartDegrees: savedPlanar.angleFadeStartDegrees,
                angleFadeEndDegrees: savedPlanar.angleFadeEndDegrees,
                captureCullMask: savedPlanar.captureCullMask,
                captureExtraFovDegrees: savedPlanar.captureExtraFovDegrees,
                resolutionScale: savedPlanar.resolutionScale,
                generateMipmaps: savedPlanar.generateMipmaps,
                updateIntervalFrames: savedPlanar.updateIntervalFrames,
              },
            })
            .unwrap();
        }
      };

      const applyFogAndGodRays = (
        nextFogEnabled: boolean,
        nextGodRaysVisible = nextFogEnabled,
        nextFogDensity = authoredFogDensity,
        nextFogHeightFalloff = lookdevState.fogHeightFalloff,
      ): void => {
        fogEnabled = nextFogEnabled;
        godRaysVisible = nextGodRaysVisible;
        authoredFogDensity = nextFogDensity;
        const atmo = getActiveSanctuaryAtmosphereController();
        if (atmo !== undefined) {
          atmo.setFogParams({
            enabled: fogEnabled,
            density: authoredFogDensity,
            heightFalloff: nextFogHeightFalloff,
          });
        }
        if (fogEntity !== undefined && world.hasComponent(fogEntity, Fog)) {
          world
            .set(fogEntity, Fog, {
              density: fogEnabled ? authoredFogDensity : 0,
              heightFalloff: nextFogHeightFalloff,
            })
            .unwrap();
        }
        if (appliedGodRaysVisibility !== godRaysVisible) {
          atmo?.setGodRaysEnabled(godRaysVisible);
          setEntityGroupVisible(world, godRayEntities, godRaysVisible);
          appliedGodRaysVisibility = godRaysVisible;
        }
      };

      const applyClockworkFill = (next: SanctuaryLookdevState, prev: SanctuaryLookdevState): void => {
        if (next.clockworkFillIntensity !== prev.clockworkFillIntensity) {
          if (
            clockworkFrontFillEntity !== undefined &&
            world.hasComponent(clockworkFrontFillEntity, PointLight)
          ) {
            world.set(clockworkFrontFillEntity, PointLight, { intensity: next.clockworkFillIntensity }).unwrap();
          }
          if (assets !== undefined) {
            const fillRatio = next.clockworkFillIntensity / 28.0;
            if (clockworkBronzeMatHandle !== undefined) {
              assets.update(clockworkBronzeMatHandle, {
                values: { emissiveIntensity: round3(0.22 * fillRatio) },
              });
            }
            if (clockworkIronMatHandle !== undefined) {
              assets.update(clockworkIronMatHandle, {
                values: { emissiveIntensity: round3(0.18 * fillRatio) },
              });
            }
          }
        }
      };

      const applyLightingLookdev = (next: SanctuaryLookdevState, prev: SanctuaryLookdevState): void => {
        if (
          roseSpotEntity !== undefined &&
          world.hasComponent(roseSpotEntity, SpotLight) &&
          (next.roseSpotIntensity !== prev.roseSpotIntensity ||
            next.roseSpotOuterConeDeg !== prev.roseSpotOuterConeDeg)
        ) {
          const outer = next.roseSpotOuterConeDeg;
          const inner = Math.max(4, Math.min(outer - 1.5, outer * (10.5 / 13.5)));
          world
            .set(roseSpotEntity, SpotLight, {
              intensity: next.roseSpotIntensity,
              outerConeDeg: outer,
              innerConeDeg: round3(inner),
            })
            .unwrap();
        }
        if (next.eastLancetIntensity !== prev.eastLancetIntensity) {
          for (const lancetEntity of eastLancetSpotEntities) {
            if (world.hasComponent(lancetEntity, SpotLight)) {
              world.set(lancetEntity, SpotLight, { intensity: next.eastLancetIntensity }).unwrap();
            }
          }
        }
        if (
          skylightEntity !== undefined &&
          world.hasComponent(skylightEntity, Skylight) &&
          next.skylightIntensity !== prev.skylightIntensity
        ) {
          world.set(skylightEntity, Skylight, { intensity: next.skylightIntensity }).unwrap();
        }
        if (next.vaultBounceIntensity !== prev.vaultBounceIntensity) {
          for (const bounceEntity of vaultBounceEntities) {
            if (world.hasComponent(bounceEntity, PointLight)) {
              world.set(bounceEntity, PointLight, { intensity: next.vaultBounceIntensity }).unwrap();
            }
          }
        }
        applyClockworkFill(next, prev);
        if (next.candleIntensityScale !== prev.candleIntensityScale) {
          const atmo = getActiveSanctuaryAtmosphereController();
          if (atmo !== undefined) {
            atmo.setCandleIntensityScale(next.candleIntensityScale);
          }
        }
        if (next.lfSaturation !== prev.lfSaturation || next.lfGain !== prev.lfGain) {
          applyLfParams(next.lfSaturation, next.lfGain);
        }
      };

      const applyFloorLookdev = (next: SanctuaryLookdevState, prev: SanctuaryLookdevState): void => {
        if (
          stoneFloorMatHandle !== undefined &&
          assets !== undefined &&
          next.floorRoughness !== prev.floorRoughness
        ) {
          assets.update(stoneFloorMatHandle, {
            values: { roughness: next.floorRoughness },
          });
        }
        if (next.waterVisible !== prev.waterVisible) {
          applyWaterVisible(next.waterVisible);
        }
        if (
          next.planarEnabled !== prev.planarEnabled ||
          next.planarDistortion !== prev.planarDistortion
        ) {
          applyPlanarReflection(next.planarEnabled, next.planarDistortion);
        }

        const sw = getActiveShallowWaterController();
        if (sw !== undefined) {
          sw.setPuddleCoverage(next.puddleCoverage);
          sw.setPuddleEdgeWidth(next.puddleEdgeWidth);
          sw.setReflectionBoost(next.waterReflectionBoost);
          sw.setRippleStrength(next.waterRippleStrength);
          sw.setRippleSpeed(next.waterRippleSpeed);
        } else if (shallowWaterMatHandle !== undefined && assets !== undefined) {
          assets.update(shallowWaterMatHandle, {
            values: {
              puddleCoverage: next.puddleCoverage,
              puddleEdgeWidth: next.puddleEdgeWidth,
              reflectionBoost: next.waterReflectionBoost,
              rippleStrength: next.waterRippleStrength,
              rippleSpeed: next.waterRippleSpeed,
            },
          });
        }

        const hasSsr = world.hasComponent(cameraEntity, ScreenSpaceReflection);
        if (next.ssrEnabled) {
          if (hasSsr) {
            world
              .set(cameraEntity, ScreenSpaceReflection, { maxRoughness: next.ssrMaxRoughness })
              .unwrap();
          } else {
            world
              .addComponent(cameraEntity, {
                component: ScreenSpaceReflection,
                data: { maxDistance: 12, thickness: 0.12, maxRoughness: next.ssrMaxRoughness },
              })
              .unwrap();
          }
        } else if (hasSsr) {
          world.removeComponent(cameraEntity, ScreenSpaceReflection).unwrap();
        }
      };

      const applyMaterialLookdev = (next: SanctuaryLookdevState, prev: SanctuaryLookdevState): void => {
        if (assets !== undefined) {
          if (
            roseGlassMatHandle !== undefined &&
            next.roseGlassEmissive !== prev.roseGlassEmissive
          ) {
            assets.update(roseGlassMatHandle, {
              values: { emissiveIntensity: next.roseGlassEmissive },
            });
          }
          if (
            lancetGlassMatHandle !== undefined &&
            next.lancetGlassEmissive !== prev.lancetGlassEmissive
          ) {
            assets.update(lancetGlassMatHandle, {
              values: { emissiveIntensity: next.lancetGlassEmissive },
            });
          }
          if (
            next.clockworkRoughness !== prev.clockworkRoughness ||
            next.clockworkMetallic !== prev.clockworkMetallic
          ) {
            const cwPatch = {
              values: {
                roughness: next.clockworkRoughness,
                metallic: next.clockworkMetallic,
              },
            };
            if (agedBronzeMatHandle !== undefined) {
              assets.update(agedBronzeMatHandle, cwPatch);
            }
            if (clockworkBronzeMatHandle !== undefined) {
              assets.update(clockworkBronzeMatHandle, cwPatch);
            }
          }
          if (
            moonDiscMatHandle !== undefined &&
            next.moonDiscEmissive !== prev.moonDiscEmissive
          ) {
            assets.update(moonDiscMatHandle, {
              values: { emissiveIntensity: next.moonDiscEmissive },
            });
          }
        }
      };

      const applyAtmosphereLookdev = (next: SanctuaryLookdevState, prev: SanctuaryLookdevState): void => {
        if (
          next.fogEnabled !== prev.fogEnabled ||
          next.godRaysVisible !== prev.godRaysVisible ||
          next.fogDensity !== prev.fogDensity ||
          next.fogHeightFalloff !== prev.fogHeightFalloff
        ) {
          applyFogAndGodRays(
            next.fogEnabled,
            next.godRaysVisible,
            next.fogDensity,
            next.fogHeightFalloff,
          );
        }
        if (
          assets !== undefined &&
          godRayMatHandle !== undefined &&
          next.godRayScale !== prev.godRayScale
        ) {
          const [r, g, b, a] = GOD_RAY_BASE_VALUES.main.baseColor;
          assets.update(godRayMatHandle, {
            values: { baseColor: [r, g, b, round3(a * next.godRayScale)] },
          });
        }
      };

      const applyPostProcessingLookdev = (next: SanctuaryLookdevState): void => {
        world
          .set(cameraEntity, Camera, {
            tonemap: tonemapValueFromMode(next.tonemap),
            exposure: next.exposure,
            temperature: next.temperature,
            tint: next.tint,
            // Keep `colorLutStrength` at 0 on locked `ed-demo` to avoid per-frame 3D LUT
            // destroy/recreate churn and the frame-2048 `kernel-temp-texture-out-of-scope` crash.
            colorLutStrength: 0,
            bloom: next.bloomEnabled ? BLOOM_ENABLED : 0,
            bloomThreshold: next.bloomThreshold,
            bloomIntensity: next.bloomIntensity,
            bloomRadius: next.bloomRadius,
          })
          .unwrap();

        const hasAo = world.hasComponent(cameraEntity, AmbientOcclusion);
        if (next.aoEnabled) {
          if (hasAo) {
            world
              .set(cameraEntity, AmbientOcclusion, {
                enabled: true,
                intensity: next.aoIntensity,
                radius: next.aoRadius,
              })
              .unwrap();
          } else {
            world
              .addComponent(cameraEntity, {
                component: AmbientOcclusion,
                data: {
                  ...DEFAULT_SANCTUARY_POST_FX_CONFIG.ambientOcclusion,
                  enabled: true,
                  intensity: next.aoIntensity,
                  radius: next.aoRadius,
                },
              })
              .unwrap();
          }
        } else if (hasAo) {
          world
            .set(cameraEntity, AmbientOcclusion, {
              enabled: false,
              intensity: next.aoIntensity,
              radius: next.aoRadius,
            })
            .unwrap();
        }

        if (world.hasComponent(cameraEntity, LensEffects)) {
          world
            .set(cameraEntity, LensEffects, {
              vignetteIntensity: next.vignetteIntensity,
              vignetteRadius: next.vignetteRadius,
              grainIntensity: next.grainIntensity,
              chromaticAberration: next.chromaticAberration,
            })
            .unwrap();
        } else {
          world
            .addComponent(cameraEntity, {
              component: LensEffects,
              data: {
                ...DEFAULT_SANCTUARY_POST_FX_CONFIG.lensEffects,
                vignetteColor: [...DEFAULT_SANCTUARY_POST_FX_CONFIG.lensEffects.vignetteColor],
                vignetteIntensity: next.vignetteIntensity,
                vignetteRadius: next.vignetteRadius,
                grainIntensity: next.grainIntensity,
                chromaticAberration: next.chromaticAberration,
              },
            })
            .unwrap();
        }

        const hasDof = world.hasComponent(cameraEntity, DepthOfField);
        if (next.dofEnabled) {
          if (hasDof) {
            world
              .set(cameraEntity, DepthOfField, {
                focusDistance: next.dofFocusDistance,
                fStop: next.dofFStop,
              })
              .unwrap();
          } else {
            world
              .addComponent(cameraEntity, {
                component: DepthOfField,
                data: {
                  ...DEFAULT_SANCTUARY_POST_FX_CONFIG.depthOfField,
                  focusDistance: next.dofFocusDistance,
                  fStop: next.dofFStop,
                },
              })
              .unwrap();
          }
        } else if (hasDof) {
          world.removeComponent(cameraEntity, DepthOfField).unwrap();
        }
      };

      const applyLookdevToWorld = (next: SanctuaryLookdevState): void => {
        const prev = lookdevState;
        lookdevState = next;
        lookdevRevision += 1;

        applyLightingLookdev(next, prev);
        applyFloorLookdev(next, prev);
        applyMaterialLookdev(next, prev);
        applyAtmosphereLookdev(next, prev);
        applyPostProcessingLookdev(next);
      };

      const buildSnapshot = (): SanctuaryViewerSnapshot => {
        const cwState = clockwork!.getState();
        const atlasSettings = readLightFunctionAtlasSettings(world);
        const atlasStats = readLightFunctionAtlasStats(world);
        return {
          viewId,
          viewLabel,
          cameraPos: [round3(eye[0]), round3(eye[1]), round3(eye[2])],
          cameraTarget: [round3(target[0]), round3(target[1]), round3(target[2])],
          fovDeg: round3(activeFovDeg),
          hudVisible,
          clockwork: {
            playing: clockwork!.isPlaying(),
            speed: round3(clockwork!.getSpeed()),
            timeSec: round3(cwState.timeSec),
            cyclePhase: round3(cwState.cyclePhase),
            hourAngleRad: round3(cwState.hourAngleRad),
            minuteAngleRad: round3(cwState.minuteAngleRad),
            innerRingAngleRad: round3(cwState.innerRingAngleRad),
            gearAnglesRad: [
              round3(cwState.gearAnglesRad[0]),
              round3(cwState.gearAnglesRad[1]),
              round3(cwState.gearAnglesRad[2]),
              round3(cwState.gearAnglesRad[3]),
            ],
            resolvedEntities: clockwork!.getResolvedEntityCount(),
          },
          lightFunction: {
            enabled: atlasSettings.enabled,
            debugPreview: atlasSettings.debugPreview,
            saturation: lfSaturation,
            atlasFormat: atlasSettings.format,
            activeLights: atlasStats.activeLights,
            uniqueSlots: atlasStats.uniqueSlots,
            deduplicatedCount: atlasStats.deduplicatedCount,
          },
          water: {
            visible: waterVisible,
            planarEnabled,
            planarDistortion: savedPlanar.distortion,
          },
          atmosphere: {
            fogEnabled,
            godRaysVisible,
          },
          cutaway: {
            hideRoof,
            hideEastUpper,
          },
          lookdev: lookdevState,
        };
      };

      let lastBroadcastClockBucket = -1;
      let lastDiscreteKey = '';
      const broadcastState = (force = false): void => {
        const snap = buildSnapshot();
        const discreteKey = `${snap.viewId}|${snap.hudVisible}|${snap.clockwork.playing}|${snap.clockwork.speed}|${snap.lightFunction.enabled}|${snap.lightFunction.debugPreview}|${snap.lightFunction.saturation}|${snap.lightFunction.activeLights}|${snap.lightFunction.uniqueSlots}|${snap.water.visible}|${snap.water.planarEnabled}|${snap.water.planarDistortion}|${snap.atmosphere.fogEnabled}|${snap.atmosphere.godRaysVisible}|${snap.cutaway.hideRoof}|${snap.cutaway.hideEastUpper}|${lookdevRevision}`;
        if (!force && discreteKey === lastDiscreteKey) return;
        lastDiscreteKey = discreteKey;
        lastBroadcastClockBucket = Math.floor(snap.clockwork.timeSec * 4);
        const msg: SanctuaryViewerStateMessage = {
          channel: SANCTUARY_VIEWER_STATE_CHANNEL,
          kind: 'snapshot',
          state: snap,
        };
        host.port?.postMessage(msg);
      };

      const applyCameraSpec = (
        spec: ReferenceCameraSpec,
        options?: { readonly preserveCutaway?: boolean },
      ): void => {
        viewId = spec.id;
        viewLabel = spec.label;
        activeFovDeg = spec.fovDeg;
        eye[0] = spec.pos[0];
        eye[1] = spec.pos[1];
        eye[2] = spec.pos[2];
        target[0] = spec.target[0];
        target[1] = spec.target[1];
        target[2] = spec.target[2];
        if (!modeArbiter.isPlayModeActive()) {
          world
            .set(cameraEntity, Camera, {
              fov: (spec.fovDeg * Math.PI) / 180,
            })
            .unwrap();
          syncCameraPose();
          if (options?.preserveCutaway !== true) {
            applyCutawayState(spec.cutaway.hideRoof, spec.cutaway.hideEastUpper);
          }
        }
        broadcastState(true);
      };

      const applyQueryParams = (q: ViewerQueryParams): void => {
        const cam = CAMERA_BY_ID[q.view] ?? CAMERA_BY_ID[DEFAULT_CAMERA_ID];
        hudVisible = q.hud;
        modeArbiter.applyQuery(q);
        lfEnabled = q.lf;
        lfPip = q.lfPip;
        applyCameraSpec(cam);
        if (q.cutawayRoof !== undefined || q.cutawayEastUpper !== undefined) {
          applyCutawayState(
            q.cutawayRoof ?? cam.cutaway.hideRoof,
            q.cutawayEastUpper ?? cam.cutaway.hideEastUpper,
          );
        } else if (modeArbiter.isPlayModeActive()) {
          applyCutawayState(false, false);
        }
        if (!modeArbiter.isPlayModeActive()) {
          host.setPointerLockAllowed?.(false);
        }
        syncAtlasSettings();
        applyLfSaturation(q.lfSat);
        if (q.clockTime !== undefined) {
          clockwork!.jumpToTimestamp(q.clockTime, { pause: q.clock === 'pause' });
        } else {
          clockwork!.setPlaying(q.clock === 'play');
        }
        applyWaterVisible(q.water);
        applyPlanarReflection(q.planar);
        applyFogAndGodRays(q.fog, q.fog);
        lookdevState = mergeLookdevState(lookdevState, {
          lfSaturation: q.lfSat,
          waterVisible: q.water,
          planarEnabled: q.planar,
          fogEnabled: q.fog,
          godRaysVisible: q.fog,
        });
        lookdevRevision += 1;
        broadcastState(true);
      };

      const controller: SanctuaryViewerController = {
        getSnapshot: buildSnapshot,
        selectCamera: (viewOrHotkey) => {
          const resolved = findCameraByQuery(String(viewOrHotkey));
          if (resolved === undefined) return false;
          applyCameraSpec(resolved);
          return true;
        },
        setCameraPose: (pos, tgt, fovDeg) => {
          eye[0] = pos[0];
          eye[1] = pos[1];
          eye[2] = pos[2];
          target[0] = tgt[0];
          target[1] = tgt[1];
          target[2] = tgt[2];
          if (fovDeg !== undefined && Number.isFinite(fovDeg)) {
            activeFovDeg = clamp(fovDeg, 15, 110);
            world.set(cameraEntity, Camera, { fov: (activeFovDeg * Math.PI) / 180 }).unwrap();
          }
          syncCameraPose();
          broadcastState(true);
        },
        resetCamera: () => {
          applyCameraSpec(CAMERA_BY_ID[viewId] ?? CAMERA_BY_ID[DEFAULT_CAMERA_ID]);
        },
        setHudVisible: (visible) => {
          hudVisible = Boolean(visible);
          modeArbiter.setOverlayOpen(hudVisible);
          if (lfPip) syncAtlasSettings();
          broadcastState(true);
        },
        toggleHudVisible: () => {
          hudVisible = !hudVisible;
          modeArbiter.setOverlayOpen(hudVisible);
          if (lfPip) syncAtlasSettings();
          broadcastState(true);
          return hudVisible;
        },
        setLightFunctionEnabled: (enabled) => {
          lfEnabled = Boolean(enabled);
          syncAtlasSettings();
          broadcastState(true);
        },
        setLightFunctionPip: (debugPreview) => {
          lfPip = Boolean(debugPreview);
          syncAtlasSettings();
          broadcastState(true);
        },
        setLightFunctionSaturation: (saturation) => {
          applyLfSaturation(saturation);
          broadcastState(true);
        },
        setClockworkPlaying: (playing) => {
          clockwork!.setPlaying(playing);
          broadcastState(true);
        },
        toggleClockworkPlaying: () => {
          const next = clockwork!.togglePlaying();
          broadcastState(true);
          return next;
        },
        setClockworkSpeed: (speed) => {
          clockwork!.setSpeed(speed);
          broadcastState(true);
        },
        setClockworkTime: (timeSec, options) => {
          const state = clockwork!.jumpToTimestamp(timeSec, options);
          broadcastState(true);
          return state;
        },
        setWaterVisible: (visible) => {
          const next = Boolean(visible);
          applyWaterVisible(next);
          lookdevState = mergeLookdevState(lookdevState, { waterVisible: next });
          lookdevRevision += 1;
          broadcastState(true);
        },
        setPlanarReflection: (patch) => {
          const nextEnabled = patch.enabled ?? planarEnabled;
          applyPlanarReflection(nextEnabled, patch.distortion);
          lookdevState = mergeLookdevState(lookdevState, {
            planarEnabled: nextEnabled,
            ...(patch.distortion !== undefined ? { planarDistortion: savedPlanar.distortion } : {}),
          });
          lookdevRevision += 1;
          broadcastState(true);
        },
        setFogEnabled: (enabled) => {
          const next = Boolean(enabled);
          applyFogAndGodRays(next, next);
          lookdevState = mergeLookdevState(lookdevState, {
            fogEnabled: next,
            godRaysVisible: next,
          });
          lookdevRevision += 1;
          broadcastState(true);
        },
        setCutaway: (patch) => {
          applyCutawayState(
            patch.hideRoof ?? hideRoof,
            patch.hideEastUpper ?? hideEastUpper,
          );
          broadcastState(true);
        },
        patchLookdev: (patch) => {
          const next = mergeLookdevState(lookdevState, patch);
          applyLookdevToWorld(next);
          broadcastState(true);
          return next;
        },
        applyFloorPreset: (presetId) => {
          const spec = FLOOR_BALANCE_PRESETS[presetId];
          if (!spec) return lookdevState;
          const next = mergeLookdevState(lookdevState, spec.patch);
          applyLookdevToWorld(next);
          broadcastState(true);
          return next;
        },
        resetLookdev: () => {
          const next = mergeLookdevState(DEFAULT_LOOKDEV_STATE, {});
          applyLookdevToWorld(next);
          broadcastState(true);
          return next;
        },
        applyQuery: applyQueryParams,
      };

      activeSanctuaryViewer = controller;
      (globalThis as Record<symbol, unknown>)[SANCTUARY_VIEWER_GLOBAL_SYMBOL] = controller;
      yield ctx.provide('sanctuaryViewer', controller);
      yield () => {
        if (activeSanctuaryViewer === controller) {
          activeSanctuaryViewer = undefined;
        }
        const g = globalThis as Record<symbol, unknown>;
        if (g[SANCTUARY_VIEWER_GLOBAL_SYMBOL] === controller) {
          delete g[SANCTUARY_VIEWER_GLOBAL_SYMBOL];
        }
      };

      // Apply parsed URL query parameters (or clean defaults: 01_master, hud: false, lfSat: 0.72).
      applyQueryParams(initialQuery);

      // Restore active viewer preset & release Pointer Lock when returning from Play mode via Tab.
      const unsubscribeMode = modeArbiter.subscribeModeChange((nextMode) => {
        if (nextMode === 'viewer') {
          host.setPointerLockAllowed?.(false);
          applyCameraSpec(CAMERA_BY_ID[viewId] ?? CAMERA_BY_ID[DEFAULT_CAMERA_ID]);
        } else {
          applyCutawayState(false, false);
        }
      });
      yield unsubscribeMode;

      const applyControlCommand = (
        cmd: Exclude<SanctuaryViewerCommand, { kind: 'request-snapshot' | 'apply-query' }>,
      ): void => {
        switch (cmd.kind) {
          case 'set-camera':
            controller.selectCamera(cmd.view);
            break;
          case 'set-camera-pose':
            controller.setCameraPose(cmd.pos, cmd.target, cmd.fovDeg);
            break;
          case 'reset-camera':
            controller.resetCamera();
            break;
          case 'set-hud-visible':
            controller.setHudVisible(cmd.visible);
            break;
          case 'set-lf-enabled':
            controller.setLightFunctionEnabled(cmd.enabled);
            break;
          case 'set-lf-pip':
            controller.setLightFunctionPip(cmd.debugPreview);
            break;
          case 'set-lf-saturation':
            controller.setLightFunctionSaturation(cmd.saturation);
            break;
          case 'set-clock-playing':
            controller.setClockworkPlaying(cmd.playing);
            break;
          case 'toggle-clock-playing':
            controller.toggleClockworkPlaying();
            break;
          case 'set-clock-speed':
            controller.setClockworkSpeed(cmd.speed);
            break;
          case 'set-clock-time':
            controller.setClockworkTime(cmd.timeSec, { pause: cmd.pause });
            break;
          case 'set-water-visible':
            controller.setWaterVisible(cmd.visible);
            break;
          case 'set-planar-reflection':
            controller.setPlanarReflection({
              enabled: cmd.enabled,
              distortion: cmd.distortion,
            });
            break;
          case 'set-fog-enabled':
            controller.setFogEnabled(cmd.enabled);
            break;
          case 'set-cutaway':
            controller.setCutaway({
              hideRoof: cmd.hideRoof,
              hideEastUpper: cmd.hideEastUpper,
            });
            break;
          case 'patch-lookdev':
            controller.patchLookdev(cmd.patch);
            break;
          case 'apply-floor-preset':
            controller.applyFloorPreset(cmd.preset);
            break;
          case 'reset-lookdev':
            controller.resetLookdev();
            break;
        }
      };

      // Port-level requests are handled here; control changes use the viewer controller.
      const onPortMessage = (event: MessageEvent): void => {
        const cmd = event.data;
        if (!isViewerCommand(cmd)) return;
        if (cmd.kind === 'request-snapshot') {
          broadcastState(true);
          return;
        }
        if (cmd.kind === 'apply-query') {
          applyQueryParams(parseViewerQuery(cmd.search));
          return;
        }
        applyControlCommand(cmd);
      };

      host.port?.addEventListener('message', onPortMessage);
      host.port?.start();
      yield () => {
        host.port?.removeEventListener('message', onPortMessage);
      };

      // Register read-only diagnostic projection for `forgeax project play` and inspection tools.
      const unregisterProjection = host.gameProjection?.registerRead({
        id: 'sanctuary.viewer',
        title: 'Astral Clocktower Viewer',
        description:
          'Active camera preset and pose, clockwork time and angles, LightFunction Atlas/saturation, shallow water/PlanarReflection, fog/god-rays, and cutaway visibility states.',
        read: () => asProjection(buildSnapshot()),
      });
      if (unregisterProjection !== undefined) {
        yield unregisterProjection;
      }

      const applyPresetHotkeys = (input: InputSnapshot): boolean => {
        // 1-8 canonical verification cameras (auto-syncing cutaway-roof / cutaway-east-upper).
        let switchedPreset = false;
        for (let i = 0; i < REFERENCE_CAMERAS.length; i += 1) {
          const spec = REFERENCE_CAMERAS[i]!;
          if (input.keyboard.justPressedCode(`Digit${spec.hotkey}`)) {
            applyCameraSpec(spec);
            switchedPreset = true;
            break;
          }
        }

        // R resets the active camera preset and its canonical cutaway state.
        if (!switchedPreset && input.keyboard.justPressedCode('KeyR')) {
          controller.resetCamera();
          switchedPreset = true;
        }
        return switchedPreset;
      };

      const updatePointerNavigation = (input: InputSnapshot): boolean => {
        let moved = false;

        // Mouse left-drag: orbit eye around target.
        if (
          input.mouse.button(0) &&
          (input.mouse.movementDelta.x !== 0 || input.mouse.movementDelta.y !== 0)
        ) {
          const sph = sphericalFromOffset(
            eye[0] - target[0],
            eye[1] - target[1],
            eye[2] - target[2],
          );
          const nextYaw = sph.yaw - input.mouse.movementDelta.x * ORBIT_RAD_PER_PX;
          const nextPitch = clamp(
            sph.pitch + input.mouse.movementDelta.y * ORBIT_RAD_PER_PX,
            -MAX_PITCH_RAD,
            MAX_PITCH_RAD,
          );
          const off = offsetFromSpherical(sph.dist, nextYaw, nextPitch);
          eye[0] = target[0] + off[0];
          eye[1] = target[1] + off[1];
          eye[2] = target[2] + off[2];
          moved = true;
        }

        // Mouse right-drag: rotate look direction (target orbits around eye).
        if (
          input.mouse.button(2) &&
          (input.mouse.movementDelta.x !== 0 || input.mouse.movementDelta.y !== 0)
        ) {
          const sph = sphericalFromOffset(
            target[0] - eye[0],
            target[1] - eye[1],
            target[2] - eye[2],
          );
          const nextYaw = sph.yaw - input.mouse.movementDelta.x * LOOK_RAD_PER_PX;
          const nextPitch = clamp(
            sph.pitch - input.mouse.movementDelta.y * LOOK_RAD_PER_PX,
            -MAX_PITCH_RAD,
            MAX_PITCH_RAD,
          );
          const off = offsetFromSpherical(sph.dist, nextYaw, nextPitch);
          target[0] = eye[0] + off[0];
          target[1] = eye[1] + off[1];
          target[2] = eye[2] + off[2];
          moved = true;
        }

        // Scroll wheel: zoom eye distance toward/away from target.
        if (input.mouse.wheelDelta !== 0) {
          const dx = eye[0] - target[0];
          const dy = eye[1] - target[1];
          const dz = eye[2] - target[2];
          const dist = Math.max(1e-4, Math.hypot(dx, dy, dz));
          const zoomFactor = Math.exp(clamp(input.mouse.wheelDelta, -600, 600) * 0.0012);
          const nextDist = clamp(dist * zoomFactor, MIN_ZOOM_DIST, MAX_ZOOM_DIST);
          const scale = nextDist / dist;
          eye[0] = target[0] + dx * scale;
          eye[1] = target[1] + dy * scale;
          eye[2] = target[2] + dz * scale;
          moved = true;
        }
        return moved;
      };

      const updateFlyNavigation = (input: InputSnapshot, dt: number): boolean => {
        // WASD + Q/E free-fly (Shift boost).
        const forwardAxis =
          Number(input.keyboard.downCode('KeyW')) - Number(input.keyboard.downCode('KeyS'));
        const rightAxis =
          Number(input.keyboard.downCode('KeyD')) - Number(input.keyboard.downCode('KeyA'));
        const upAxis =
          Number(input.keyboard.downCode('KeyE')) - Number(input.keyboard.downCode('KeyQ'));

        if ((forwardAxis !== 0 || rightAxis !== 0 || upAxis !== 0) && dt > 0) {
          const boost =
            input.keyboard.downCode('ShiftLeft') || input.keyboard.downCode('ShiftRight')
              ? FLY_BOOST_MULT
              : 1;
          const step = FLY_SPEED_MPS * boost * dt;

          const fx = target[0] - eye[0];
          const fy = target[1] - eye[1];
          const fz = target[2] - eye[2];
          const fLen = Math.hypot(fx, fy, fz) || 1;
          const fwdX = fx / fLen;
          const fwdY = fy / fLen;
          const fwdZ = fz / fLen;

          let rx = -fwdZ;
          let rz = fwdX;
          const rLen = Math.hypot(rx, rz);
          if (rLen > 1e-4) {
            rx /= rLen;
            rz /= rLen;
          } else {
            rx = 1;
            rz = 0;
          }

          const moveX = (fwdX * forwardAxis + rx * rightAxis) * step;
          const moveY = (fwdY * forwardAxis + upAxis) * step;
          const moveZ = (fwdZ * forwardAxis + rz * rightAxis) * step;

          eye[0] += moveX;
          eye[1] += moveY;
          eye[2] += moveZ;
          target[0] += moveX;
          target[1] += moveY;
          target[2] += moveZ;
          return true;
        }
        return false;
      };

      const refreshHudTimeline = (): void => {
        // Keep live clockwork time & Atlas stats fresh in open HUD at ~4 Hz without spamming port.
        if (hudVisible) {
          const bucket = Math.floor(clockwork!.getTimeSec() * 4);
          if (bucket !== lastBroadcastClockBucket) {
            broadcastState(true);
          } else {
            broadcastState(false);
          }
        }
      };

      // Main input & camera navigation update system.
      const viewerSystem = defineSystem({
        name: 'astral-clocktower/viewer-update',
        after: [InputFrameStartScan],
        before: [PropagateTransforms],
        queries: [],
        fn: () => {
          if (!world.hasResource(INPUT_SNAPSHOT_RESOURCE_KEY)) return;
          const input = world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY);
          const dt = world.hasResource(Time) ? Math.min(0.1, world.getResource(Time).delta) : 0;

          // H toggles the collapsible top-right dark-gothic debug HUD drawer in both modes.
          if (input.keyboard.justPressedCode('KeyH')) {
            controller.toggleHudVisible();
          }

          // In Play mode, yield camera pose writeback, Pointer Lock, and viewer hotkeys.
          if (modeArbiter.isPlayModeActive()) {
            refreshHudTimeline();
            return;
          }

          const switchedPreset = applyPresetHotkeys(input);

          // Space toggles deterministic clockwork play/pause.
          if (input.keyboard.justPressedCode('Space')) {
            controller.toggleClockworkPlaying();
          }

          if (switchedPreset) return;

          const pointerMoved = updatePointerNavigation(input);
          const flyMoved = updateFlyNavigation(input, dt);
          if (pointerMoved || flyMoved) {
            syncCameraPose();
            if (hudVisible) broadcastState(true);
            return;
          }

          refreshHudTimeline();
        },
      });

      world.addSystem(Update, viewerSystem).unwrap();
      yield () => {
        world.removeSystem(Update, viewerSystem).unwrap();
      };
    }, 'astral-clocktower/viewer');
  },
};

export { CLOCKWORK_CAPTURE_TIMESTAMPS, LightFunction };

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_IDS.viewer,
  name: 'Astral Clocktower / Viewer & Clockwork Animation',
  build: () =>
    ok({
      'plugin/viewer': {
        kind: 'plugin',
        module: { specifier: './viewer.pack.ts', export: 'sanctuaryViewer' },
      },
      'plugin/clockwork-anim': {
        kind: 'plugin',
        module: { specifier: './viewer.pack.ts', export: 'clockworkAnimPlugin' },
      },
    }),
});
