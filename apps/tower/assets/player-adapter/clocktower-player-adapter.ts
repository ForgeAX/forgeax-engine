import type { EntityHandle, World } from '@forgeax/engine/ecs';
import type { Plugin } from '@forgeax/engine/plugin';
import { Camera } from '@forgeax/engine/render';
import { sceneEntity, worldResolveSceneEntity } from '@forgeax/engine/scene';
import {
  SoulsPlayerControllerResource,
  type SoulsPlayerHostAdapter,
  type SoulsPlayerRuntimeController,
  type SurfaceFeedbackEvent,
  createSoulsPlayerPlugin,
} from '../player/index.ts';
import {
  type SanctuaryMode,
  type ViewerQueryParams,
  parseViewerQuery,
} from '../shared/cameras.ts';
import {
  WaterRippleHooksResource,
  getActiveShallowWaterController,
} from '../water/shallow-water.pack.ts';

const SANCTUARY_SCENE_KEY = 'scene/sanctuary' as const;
const SANCTUARY_CAMERA_ENTITY_KEY = 'camera' as const;
const MODE_ARBITER_GLOBAL_SYMBOL = Symbol.for('astral-clocktower/sanctuary-mode-arbiter');

/** Canonical Astral Clocktower player spawn & practice dummy layout. */
export const CLOCKTOWER_PLAYER_SPAWN = Object.freeze({
  pos: [0, 0, 13.5] as const,
  yawRad: Math.PI,
});

export const CLOCKTOWER_DUMMY_LAYOUT = Object.freeze({
  spawnPos: [0, 0, 2.0] as const,
  secondarySpawnPos: [-3.5, 0, 0.5] as const,
});

export const CLOCKTOWER_ARENA_CAMERA_BOUNDS = Object.freeze({
  minX: -7.25,
  maxX: 7.25,
  minY: 0.45,
  maxY: 16.0,
  minZ: -17.05,
  maxZ: 17.95,
});

export const CLOCKTOWER_PLAYER_PROJECTION_KEY = 'sanctuary.player' as const;

export type ModeChangeListener = (mode: SanctuaryMode) => void;
export type QueryAppliedListener = (query: ViewerQueryParams) => void;

export interface SanctuaryModeArbiter {
  readonly getPlayerController: (world: World) => SoulsPlayerRuntimeController | undefined;
  readonly getMode: () => SanctuaryMode;
  readonly setMode: (mode: SanctuaryMode) => SanctuaryMode;
  readonly toggleMode: () => SanctuaryMode;
  readonly isPlayModeActive: () => boolean;
  readonly isOverlayOpen: () => boolean;
  readonly setOverlayOpen: (open: boolean) => void;
  readonly getLastQuery: () => ViewerQueryParams;
  readonly applyQuery: (query: ViewerQueryParams) => void;
  readonly subscribeModeChange: (listener: ModeChangeListener) => () => void;
  readonly subscribeQuery: (listener: QueryAppliedListener) => () => void;
}

function readWindowLocationSearch(): string {
  const search = (globalThis as { location?: { search?: string } }).location?.search;
  return typeof search === 'string' ? search : '';
}

export function createSanctuaryModeArbiter(initialSearch?: string): SanctuaryModeArbiter {
  let lastQuery: ViewerQueryParams = parseViewerQuery(
    initialSearch !== undefined ? initialSearch : readWindowLocationSearch(),
  );
  let mode: SanctuaryMode = lastQuery.mode;
  let overlayOpen = lastQuery.hud;

  const modeListeners = new Set<ModeChangeListener>();
  const queryListeners = new Set<QueryAppliedListener>();

  const notifyMode = (nextMode: SanctuaryMode): void => {
    for (const listener of modeListeners) {
      listener(nextMode);
    }
  };

  const setMode = (nextMode: SanctuaryMode): SanctuaryMode => {
    const resolved: SanctuaryMode = nextMode === 'play' ? 'play' : 'viewer';
    if (resolved !== mode) {
      mode = resolved;
      notifyMode(mode);
    }
    return mode;
  };

  return {
    getPlayerController: (world) =>
      world.hasResource(SoulsPlayerControllerResource)
        ? world.getResource(SoulsPlayerControllerResource)
        : undefined,
    getMode: () => mode,
    setMode,
    toggleMode: () => setMode(mode === 'play' ? 'viewer' : 'play'),
    isPlayModeActive: () => mode === 'play',
    isOverlayOpen: () => overlayOpen,
    setOverlayOpen: (open: boolean) => {
      overlayOpen = Boolean(open);
    },
    getLastQuery: () => lastQuery,
    applyQuery: (query: ViewerQueryParams) => {
      lastQuery = query;
      overlayOpen = query.hud;
      setMode(query.mode);
      for (const listener of queryListeners) {
        listener(query);
      }
    },
    subscribeModeChange: (listener: ModeChangeListener) => {
      modeListeners.add(listener);
      return () => {
        modeListeners.delete(listener);
      };
    },
    subscribeQuery: (listener: QueryAppliedListener) => {
      queryListeners.add(listener);
      return () => {
        queryListeners.delete(listener);
      };
    },
  };
}

let sharedModeArbiter: SanctuaryModeArbiter | undefined;

/**
 * Returns the process/realm-wide `SanctuaryModeArbiter` shared between
 * `viewer.pack.ts` and `clocktowerPlayerPlugin` even across isolated plugin bundles.
 */
export function getSanctuaryModeArbiter(): SanctuaryModeArbiter {
  if (sharedModeArbiter !== undefined) {
    return sharedModeArbiter;
  }
  const g = globalThis as Record<symbol, unknown>;
  const existing = g[MODE_ARBITER_GLOBAL_SYMBOL] as SanctuaryModeArbiter | undefined;
  if (existing !== undefined) {
    sharedModeArbiter = existing;
    return existing;
  }
  const created = createSanctuaryModeArbiter();
  sharedModeArbiter = created;
  g[MODE_ARBITER_GLOBAL_SYMBOL] = created;
  return created;
}

function resolveSanctuaryCameraEntity(
  world: World,
  sceneRoot?: EntityHandle,
  sceneSourceKey: string = SANCTUARY_SCENE_KEY,
): EntityHandle | undefined {
  if (sceneRoot !== undefined) {
    const resolved = worldResolveSceneEntity(
      world,
      sceneRoot,
      sceneEntity(sceneSourceKey, SANCTUARY_CAMERA_ENTITY_KEY),
    );
    if (resolved.ok) {
      return resolved.value;
    }
  }
  const qRes = world.query({ read: [Camera] });
  if (qRes.ok) {
    for (const row of qRes.value) {
      return row.entity;
    }
  }
  return undefined;
}

function forwardSurfaceRipple(world: World, evt: SurfaceFeedbackEvent): void {
  const hooks = world.hasResource(WaterRippleHooksResource)
    ? world.getResource(WaterRippleHooksResource)
    : getActiveShallowWaterController()?.getRippleHooks();
  hooks?.triggerStepRipple([evt.worldPos[0], evt.worldPos[2]], evt.radiusM, evt.strength);
}

export interface ClocktowerAdapterOptions {
  readonly world: World;
  readonly arbiter?: SanctuaryModeArbiter;
  readonly sceneRoot?: EntityHandle;
  readonly sceneSourceKey?: string;
}

/**
 * Builds the `SoulsPlayerHostAdapter` binding the local player systems
 * into the Astral Clocktower sanctuary without coupling the kit to any host file.
 */
export function createClocktowerPlayerAdapter(
  options: ClocktowerAdapterOptions,
): SoulsPlayerHostAdapter {
  const arbiter = options.arbiter ?? getSanctuaryModeArbiter();
  const query = arbiter.getLastQuery();

  return {
    spawn: {
      pos: CLOCKTOWER_PLAYER_SPAWN.pos,
      yawRad: CLOCKTOWER_PLAYER_SPAWN.yawRad,
    },
    arenaCameraBounds: CLOCKTOWER_ARENA_CAMERA_BOUNDS,
    resolveCameraEntity: (world) =>
      resolveSanctuaryCameraEntity(world, options.sceneRoot, options.sceneSourceKey),
    modeGate: {
      isPlayModeActive: () => arbiter.isPlayModeActive(),
      onRequestToggleMode: () => {
        arbiter.toggleMode();
      },
      isOverlayOpen: () => arbiter.isOverlayOpen(),
    },
    onSurfaceEvent: (evt) => {
      forwardSurfaceRipple(options.world, evt);
    },
    practiceDummy: {
      initialEnabled: query.dummy,
      initialAttacking: query.dummyAttack,
      spawnPos: CLOCKTOWER_DUMMY_LAYOUT.spawnPos,
      secondarySpawnPos: CLOCKTOWER_DUMMY_LAYOUT.secondarySpawnPos,
    },
    projectionKey: CLOCKTOWER_PLAYER_PROJECTION_KEY,
  };
}

/**
 * Astral Clocktower host plugin wrapping `createSoulsPlayerPlugin(adapter)`.
 * Mounted inside `assets/world/world.pack.ts` after `sanctuaryScene` and `playerVfxPlugin`.
 */
export const clocktowerPlayerPlugin: Plugin = {
  name: 'astral-clocktower/player-adapter',
  inject: ['world'],
  apply(ctx) {
    const world = ctx.world;
    const arbiter = getSanctuaryModeArbiter();
    const sceneService = ctx.get('sanctuaryScene', false) as
      | { readonly root: EntityHandle; readonly sceneSourceKey?: string }
      | undefined;

    const adapter = createClocktowerPlayerAdapter({
      world,
      arbiter,
      sceneRoot: sceneService?.root,
      sceneSourceKey: sceneService?.sceneSourceKey ?? SANCTUARY_SCENE_KEY,
    });

    const innerPlugin = createSoulsPlayerPlugin(adapter);
    ctx.plugin(innerPlugin, undefined);
    ctx.effect(
      () =>
        arbiter.subscribeQuery((q) => {
          const controller = arbiter.getPlayerController(world);
          if (controller === undefined) return;
          controller.setDummyEnabled(q.dummy);
          controller.setDummyAttacking(q.dummyAttack);
        }),
      'astral-clocktower/player-query-sync',
    );
  },
};
