import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import {
  defineComponent,
  defineResource,
  defineSystem,
  defineSystemSet,
  type EntityHandle,
  type System,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import type { AssetGuid } from '@forgeax/engine-pack/guid';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin, type PluginDescriptor } from '@forgeax/engine-plugin/core';
import { GlobalTransform, worldDespawnScene, worldInstantiateScene } from '@forgeax/engine-scene';
import type { AssetHandle, Result, WorldAsset } from '@forgeax/engine-types';
import { err, ok } from '@forgeax/engine-types';
import type { LevelService } from '../levels/level-service';
import {
  WorldObject,
  WorldObjects,
  type WorldRegion,
  type WorldStateSnapshot,
} from './world-objects';
import {
  createWorldStreaming,
  describeFailure,
  retryDelay,
  type WorldCellStatus,
  type WorldStreaming,
  WorldStreamingError,
  type WorldStreamingOptions,
  type WorldStreamingStatus,
} from './world-streaming';

/**
 * Marks an entity whose world position drives streaming, such as the camera or a character.
 * Remove the component or the entity to stop it from holding cells.
 */
export const StreamingAnchor = defineComponent('StreamingAnchor', {});

export interface WorldStreamingPluginOptions
  extends Omit<WorldStreamingOptions, 'levels' | 'world' | 'objects'> {
  /** GUID of the cooked world, as `cookWorld` returns it. */
  readonly world: AssetGuid | string;
}

/** The open world: its cells, its objects, and the state a save keeps. */
export interface WorldStreamingService extends WorldStreaming {
  /**
   * Every detail cell over the region is active and drawn, and every object that belongs there
   * is placed. False until the manifest is loaded.
   */
  ready(region: WorldRegion): boolean;
  /**
   * Resolves `true` once `ready(region)` holds, or `false` when the world closes first. Spawn and
   * teleport use it behind a covered screen; streaming only reaches cells near an anchor.
   */
  settle(region: WorldRegion): Promise<boolean>;
  /**
   * Makes a root entity the game spawned a world object, kept when the ground under it leaves
   * and saved with the world. Returns its id. It comes back as a new entity.
   */
  adopt(root: EntityHandle): Result<string, WorldStreamingError>;
  /** Objects that have left their authored state. Before the manifest loads: what was restored. */
  snapshot(): WorldStateSnapshot;
  /**
   * Replaces every object with the snapshot's. Before the manifest loads it is kept and applied
   * on load, where a snapshot of another world fails into `inspect().objects.failure`.
   */
  restore(snapshot: WorldStateSnapshot): Result<void, WorldStreamingError>;
}

const NO_CELLS: WorldStreamingStatus = {
  cells: 0,
  live: 0,
  active: 0,
  prepared: 0,
  preparing: 0,
  failed: 0,
  exchanges: 0,
  exchangeRefusals: 0,
  evictions: 0,
};

const NO_OBJECTS: WorldStateSnapshot = { version: 1, spawned: 0, objects: [] };

/**
 * One open world: its manifest, the Scene that stays loaded with it, the streaming owner of its
 * cells and the owner of its objects. The manifest and the persistent Scene are fetched like any
 * cell: a failure is kept for inspection and tried again, later each time.
 */
class OpenWorld implements WorldStreamingService {
  positions = new Float32Array(12);
  private scheduler: WorldStreaming | undefined;
  private objects: WorldObjects | undefined;
  private manifest: AssetHandle<'world'> | undefined;
  /** GUID of the Scene that stays loaded, once the manifest named one. */
  private persistentGuid: string | undefined;
  private persistentScene: AssetHandle<'scene'> | undefined;
  private persistentRoot: EntityHandle | undefined;
  private opening = false;
  private closed = false;
  private attempts = 0;
  private retryAt = 0;
  private failure: string | undefined;
  private readonly now: () => number;
  /** Settles and a restore asked for before the manifest loaded. */
  private readonly early: { region: WorldRegion; resolve: (ready: boolean) => void }[] = [];
  private restored: WorldStateSnapshot | undefined;

  constructor(
    private readonly world: World,
    private readonly assets: AssetRegistry,
    private readonly levels: LevelService,
    private readonly options: WorldStreamingPluginOptions,
  ) {
    this.now = options.now ?? (() => performance.now());
  }

  update(anchors: ArrayLike<number>): void {
    if (this.closed) return;
    if (this.scheduler === undefined || this.persistentPending()) {
      if (!this.opening && this.now() >= this.retryAt) void this.open();
    }
    // Members enter the World here, inside the update, never from a download's continuation.
    if (
      this.persistentScene !== undefined &&
      this.persistentRoot === undefined &&
      this.now() >= this.retryAt
    ) {
      const placed = worldInstantiateScene(this.world, this.persistentScene);
      if (placed.ok) {
        this.persistentRoot = placed.value.root;
        this.failure = undefined;
        this.attempts = 0;
      } else this.fail(placed.error);
    }
    this.scheduler?.update(anchors);
    this.objects?.update();
  }

  ready(region: WorldRegion): boolean {
    return this.objects?.ready(region) ?? false;
  }

  settle(region: WorldRegion): Promise<boolean> {
    if (this.objects !== undefined) return this.objects.settle(region);
    if (this.closed) return Promise.resolve(false);
    return new Promise((resolve) => this.early.push({ region, resolve }));
  }

  adopt(root: EntityHandle): Result<string, WorldStreamingError> {
    if (this.objects !== undefined) return this.objects.adopt(root);
    return err(
      new WorldStreamingError('world-streaming-invalid-object', {
        subject: 'adopt: the manifest is not loaded yet',
      }),
    );
  }

  snapshot(): WorldStateSnapshot {
    return this.objects?.snapshot() ?? this.restored ?? NO_OBJECTS;
  }

  restore(snapshot: WorldStateSnapshot): Result<void, WorldStreamingError> {
    if (this.objects !== undefined) return this.objects.restore(snapshot);
    this.restored = snapshot;
    return ok(undefined);
  }

  private persistentPending(): boolean {
    return this.persistentGuid !== undefined && this.persistentScene === undefined;
  }

  private fail(error: unknown): void {
    this.failure = describeFailure(error);
    this.retryAt = this.now() + retryDelay(++this.attempts);
  }

  /** Creates the scheduler and the object owner for a loaded manifest. */
  private start(manifest: WorldAsset): void {
    const objects = new WorldObjects(this.world, this.assets, manifest, this.now);
    const created = createWorldStreaming({
      ...this.options,
      levels: this.levels,
      world: manifest,
      objects,
    });
    if (!created.ok) {
      this.fail(created.error);
      return;
    }
    // A snapshot that does not fit this world is reported in `inspect().objects.failure`.
    if (this.restored !== undefined) objects.restore(this.restored);
    this.restored = undefined;
    this.persistentGuid = manifest.persistent;
    this.scheduler = created.value;
    this.objects = objects;
    for (const { region, resolve } of this.early.splice(0))
      void objects.settle(region).then(resolve);
  }

  private async open(): Promise<void> {
    this.opening = true;
    try {
      if (this.scheduler === undefined) {
        const loaded = await this.assets.load(this.options.world, 'world');
        if (!loaded.ok) return this.fail(loaded.error);
        if (this.closed) return void this.assets.release(loaded.value);
        this.manifest = loaded.value;
        const manifest = this.assets.read<'world', WorldAsset>(loaded.value);
        if (!manifest.ok) return this.fail(manifest.error);
        this.start(manifest.value);
        if (this.scheduler === undefined) return;
      }
      if (this.persistentPending()) {
        const scene = await this.assets.load(this.persistentGuid as string, 'scene');
        if (!scene.ok) return this.fail(scene.error);
        if (this.closed) return void this.assets.release(scene.value);
        this.persistentScene = scene.value;
      }
      this.failure = undefined;
      this.attempts = 0;
    } catch (cause) {
      this.fail(cause);
    } finally {
      this.opening = false;
    }
  }

  inspect(): WorldStreamingStatus {
    const scheduled = this.scheduler?.inspect() ?? NO_CELLS;
    const status =
      this.objects === undefined ? scheduled : { ...scheduled, objects: this.objects.inspect() };
    if (this.scheduler !== undefined && !this.persistentPending() && this.failure === undefined)
      return status;
    return {
      ...status,
      manifest: {
        attempts: this.attempts,
        ...(this.failure === undefined ? {} : { failure: this.failure }),
      },
    };
  }

  cell(id: string): WorldCellStatus | undefined {
    const status = this.scheduler?.cell(id);
    const objects = this.objects?.cell(id);
    if (status === undefined || objects === undefined) return status;
    return { ...status, objects };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // Closing keeps no objects: they go before their cells, which then leave without collecting.
    this.objects?.close();
    for (const { resolve } of this.early.splice(0)) resolve(false);
    if (this.persistentRoot !== undefined) worldDespawnScene(this.world, this.persistentRoot);
    this.persistentRoot = undefined;
    await this.scheduler?.close();
    if (this.persistentScene !== undefined) this.assets.release(this.persistentScene);
    if (this.manifest !== undefined) this.assets.release(this.manifest);
    this.persistentScene = undefined;
    this.manifest = undefined;
  }
}

/** Schedule-local set that owns the streaming update; order gameplay sets against it. */
export const WorldStreamingSet = defineSystemSet({ name: 'world-streaming' });

const WORLD_STREAMING_KEY = defineResource<OpenWorld>('WorldStreaming');

/** Collects anchor positions from `GlobalTransform` and advances streaming once per update. */
export const WorldStreamingUpdate: System<readonly []> = defineSystem({
  name: 'world-streaming-update',
  queries: [],
  fn: (world) => {
    if (!world.hasResource(WORLD_STREAMING_KEY)) return;
    const driver = world.getResource(WORLD_STREAMING_KEY);
    const anchors = world.query({ read: [GlobalTransform], with: [StreamingAnchor] });
    let count = 0;
    if (anchors.ok) {
      for (const span of anchors.value.spans().unwrap()) {
        const matrices = span.get(GlobalTransform).world;
        if (driver.positions.length < (count + span.length) * 3) {
          const grown = new Float32Array(Math.max(driver.positions.length * 2, span.length * 3));
          grown.set(driver.positions.subarray(0, count * 3));
          driver.positions = grown;
        }
        for (let row = 0; row < span.length; row++) {
          driver.positions[count * 3] = matrices[row * 16 + 12] as number;
          driver.positions[count * 3 + 1] = matrices[row * 16 + 13] as number;
          driver.positions[count * 3 + 2] = matrices[row * 16 + 14] as number;
          count++;
        }
      }
    }
    driver.update(driver.positions.subarray(0, count * 3));
  },
});

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    worldStreaming: WorldStreamingService;
  }
}

export const WORLD_STREAMING_PLUGIN_ID = 'forgeax.app.streaming';

const WORLD_STREAMING_DESCRIPTOR: PluginDescriptor = {
  id: WORLD_STREAMING_PLUGIN_ID,
  displayName: 'World Streaming',
  realm: 'world',
  tier: 'domain',
  dependsOn: ['forgeax.app.levels'],
  origin: 'engine',
  summary:
    'Opens one cooked world and streams cells and persistent objects around StreamingAnchor entities.',
};

function makeWorldStreamingPlugin(options: WorldStreamingPluginOptions): Plugin {
  return definePlugin(WORLD_STREAMING_DESCRIPTOR, {
    name: 'world-streaming',
    inject: ['world', 'levels', 'assets'],
    provide: 'worldStreaming',
    apply(ctx) {
      const world = ctx.world;
      const assets = ctx.assets;
      if (!assets) throw new TypeError('World streaming requires the runtime asset owner');
      const streaming = new OpenWorld(world, assets, ctx.levels, options);
      ctx.provide('worldStreaming', streaming);
      ctx.effect(() => {
        // Cooked object Scenes name the component; adopted entities carry it too.
        const lease = world.components.register(WorldObject).unwrap();
        world.insertResource(WORLD_STREAMING_KEY, streaming);
        world.addSystems(Update, WorldStreamingSet, [WorldStreamingUpdate]).unwrap();
        return () => {
          world.removeSystem(Update, WorldStreamingUpdate);
          world.removeResource(WORLD_STREAMING_KEY);
          void streaming.close().finally(() => lease.dispose());
        };
      }, 'world-streaming/update');
    },
  });
}

/**
 * Opens one cooked world in the World realm and streams its cells around every
 * `StreamingAnchor`. Provides `worldStreaming` for inspection. Deactivating the plugin unloads
 * the world.
 */
export const worldStreamingPlugin: (options: WorldStreamingPluginOptions) => Plugin =
  /*#__PURE__*/ definePlugin(WORLD_STREAMING_DESCRIPTOR, makeWorldStreamingPlugin);
