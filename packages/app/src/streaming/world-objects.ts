import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { defineComponent, type EntityHandle, type World } from '@forgeax/engine-ecs';
import { rootsToSceneAsset } from '@forgeax/engine-runtime';
import {
  ChildOf,
  collectSubtree,
  Transform,
  worldDespawnScene,
  worldInstantiateScene,
} from '@forgeax/engine-scene';
import type {
  AssetHandle,
  SceneAsset,
  SceneEntity,
  WorldAsset,
  WorldAssetCell,
} from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import { referencedKey } from './cook/scene-bounds';
import { WorldIndex } from './world-index';
import {
  describeFailure,
  retryDelay,
  type WorldObjectHost,
  WorldStreamingError,
} from './world-streaming';

/**
 * Identity of a world object. The cook writes the authored root key on every object root;
 * `adopt` gives an entity the game spawned `spawn/<n>`.
 */
export const WorldObject = defineComponent('WorldObject', { id: { type: 'string' } });

/** Ground rectangle in meters: minimum x, minimum z, maximum x, maximum z. */
export type WorldRegion = readonly [number, number, number, number];

export type WorldObjectSnapshot =
  | { readonly id: string; readonly destroyed: true }
  | {
      readonly id: string;
      /** Cell whose object Scene authored it; that Scene's assets load before it is placed. */
      readonly source?: string;
      /** Cell it waits for. Absent when no detail cell lies under it. */
      readonly home?: string;
      readonly at: readonly [number, number, number];
      readonly state: SceneAsset;
    };

/** Every object that has left its authored state. Objects not listed are as authored. */
export interface WorldStateSnapshot {
  readonly version: 1;
  /** Objects adopted so far; the next adopted object takes the next number. */
  readonly spawned: number;
  readonly objects: readonly WorldObjectSnapshot[];
}

export interface WorldObjectsStatus {
  readonly live: number;
  /** Objects kept as records until the ground under them is active. */
  readonly waiting: number;
  readonly destroyed: number;
  /** The latest failure to restore, place or collect an object, until a placement succeeds. */
  readonly failure?: string;
}

/** The object Scene of one cell. Loaded while its cell is active or an object from it needs it. */
interface Source {
  readonly guid: string;
  scene: AssetHandle<'scene'> | undefined;
  loading: boolean;
  attempts: number;
  retryAt: number;
  failure: string | undefined;
  users: number;
}

interface Entry {
  readonly id: string;
  /** Cell index of the object Scene that authored it. */
  readonly source: number | undefined;
  /** Cell index it waits for while not placed; `NO_HOME` when no detail cell lies under it. */
  home: number;
  readonly at: [number, number, number];
  /** What it is placed from. Kept while placed: a failed collection falls back to it. */
  state: SceneAsset | undefined;
  destroyed: boolean;
  /** Despawned to remove it: a Scene instance root, or the adopted entity. */
  root: EntityHandle | undefined;
  /** The entity whose `Transform` is the object's position. */
  anchor: EntityHandle | undefined;
  /** The Scene created to place it, released when it is removed. */
  handle: AssetHandle<'scene'> | undefined;
  /** Holds one user of its source while placed or about to be. */
  holds: boolean;
  attempts: number;
  retryAt: number;
}

interface Settle {
  readonly region: WorldRegion;
  readonly resolve: (ready: boolean) => void;
}

/** A point no detail cell lies under, and the answer for a supported point. */
const NO_HOME = -1;

function contains(bounds: WorldAssetCell['bounds'], x: number, z: number): boolean {
  return x >= bounds[0] && x <= bounds[3] && z >= bounds[2] && z <= bounds[5];
}

function overlaps(bounds: WorldAssetCell['bounds'], region: WorldRegion): boolean {
  return (
    bounds[0] <= region[2] &&
    bounds[3] >= region[0] &&
    bounds[2] <= region[3] &&
    bounds[5] >= region[1]
  );
}

function rootPosition(entity: SceneEntity | undefined): [number, number, number] {
  const components = entity?.components as
    | Record<string, { pos?: ArrayLike<number> } | undefined>
    | undefined;
  const pos = components?.[Transform.name]?.pos;
  return [Number(pos?.[0] ?? 0), Number(pos?.[1] ?? 0), Number(pos?.[2] ?? 0)];
}

/** The authored objects of one object Scene, by id: their entities and root key. */
function authoredObjects(scene: SceneAsset): Map<string, { scene: SceneAsset; root: string }> {
  const parentOf = new Map<string, string>();
  for (const [key, entity] of Object.entries(scene.entities)) {
    const parent = referencedKey(
      (entity.components as Record<string, { parent?: unknown } | undefined>)[ChildOf.name]?.parent,
    );
    if (parent !== undefined && scene.entities[parent] !== undefined) parentOf.set(key, parent);
  }
  const objects = new Map<string, { scene: SceneAsset; root: string }>();
  for (const key of Object.keys(scene.entities).sort()) {
    let root = key;
    for (let up = parentOf.get(root); up !== undefined && up !== key; up = parentOf.get(root))
      root = up;
    const components = scene.entities[root]?.components as Record<
      string,
      { id?: unknown } | undefined
    >;
    const id = components[WorldObject.name]?.id;
    if (typeof id !== 'string' || id === '') continue;
    let object = objects.get(id);
    if (object === undefined) {
      object = { scene: { kind: 'scene', entities: {} }, root };
      objects.set(id, object);
    }
    (object.scene.entities as Record<string, SceneEntity>)[key] = scene.entities[
      key
    ] as SceneEntity;
  }
  return objects;
}

function invalid(subject: string) {
  return err(new WorldStreamingError('world-streaming-invalid-object', { subject }));
}

function checkObject(
  object: WorldObjectSnapshot,
  cells: ReadonlyMap<string, number>,
): string | undefined {
  if ('destroyed' in object) return undefined;
  if (object.source !== undefined && !cells.has(object.source)) return 'source';
  if (object.home !== undefined && !cells.has(object.home)) return 'home';
  if (!Array.isArray(object.at) || object.at.length !== 3 || !object.at.every(Number.isFinite))
    return 'at';
  if (object.state?.kind !== 'scene') return 'state';
  return undefined;
}

/**
 * The interactive objects of an open world, and records of those that are not placed.
 *
 * Invariant: every placed object stands on supported ground. A point is supported when every
 * detail cell whose bounds hold it is active. An object is placed once that holds. It is collected
 * into a record and removed when a cell under it is about to leave, or when it moves onto ground
 * that is not supported, and then waits for that cell.
 */
export class WorldObjects implements WorldObjectHost {
  private readonly cellIndex = new Map<string, number>();
  private readonly detail: WorldIndex;
  private readonly isDetail: Uint8Array;
  private readonly active: Uint8Array;
  /** Active cells whose authored objects are not yet placed. */
  private readonly authoredPending = new Set<number>();
  private readonly sources: (Source | undefined)[];
  private readonly entries = new Map<string, Entry>();
  private readonly live = new Set<Entry>();
  /** Records by the cell they wait for; `NO_HOME` holds those no cell lies under. */
  private readonly waiting = new Map<number, Set<Entry>>();
  private readonly settles: Settle[] = [];
  private spawned = 0;
  private failure: string | undefined;
  private closed = false;

  constructor(
    private readonly world: World,
    private readonly assets: AssetRegistry,
    private readonly manifest: WorldAsset,
    private readonly now: () => number,
  ) {
    const replaced = new Set<number>();
    for (const cell of manifest.cells) if (cell.replaces !== undefined) replaced.add(cell.replaces);
    this.isDetail = new Uint8Array(manifest.cells.length);
    this.active = new Uint8Array(manifest.cells.length);
    this.sources = manifest.cells.map((cell, index) => {
      this.cellIndex.set(cell.id, index);
      // A cell other cells replace is a proxy: it has no collision and supports nothing.
      if (!replaced.has(index)) this.isDetail[index] = 1;
      if (cell.objects === undefined) return undefined;
      return {
        guid: cell.objects,
        scene: undefined,
        loading: false,
        attempts: 0,
        retryAt: 0,
        failure: undefined,
        users: 0,
      };
    });
    // Ground only: height does not decide which cell holds a point.
    this.detail = new WorldIndex(
      manifest.cells.map(({ bounds }) => ({
        min: [bounds[0], 0, bounds[2]],
        max: [bounds[3], 0, bounds[5]],
      })),
      manifest.cellSize,
    );
  }

  show(cell: WorldAssetCell): void {
    const index = this.cellIndex.get(cell.id);
    if (this.closed || index === undefined || this.active[index] === 1) return;
    this.active[index] = 1;
    if (this.sources[index] === undefined) return;
    this.use(index);
    this.authoredPending.add(index);
  }

  hide(cell: WorldAssetCell): void {
    const index = this.cellIndex.get(cell.id);
    if (this.closed || index === undefined || this.active[index] === 0) return;
    for (const entry of [...this.live])
      if (this.refresh(entry) && contains(cell.bounds, entry.at[0], entry.at[2]))
        this.collect(entry, index);
    this.active[index] = 0;
    for (const entry of this.waiting.get(index) ?? []) this.letGo(entry);
    if (this.sources[index] === undefined) return;
    this.authoredPending.delete(index);
    this.unuse(index);
  }

  /** Checks placed objects, loads object Scenes, and places what can be placed. */
  update(): void {
    if (this.closed) return;
    for (const entry of [...this.live]) {
      if (!this.refresh(entry)) continue;
      const unsupported = this.inactiveUnder(entry.at);
      if (unsupported !== NO_HOME) this.collect(entry, unsupported);
    }
    for (const index of [...this.authoredPending]) this.placeAuthored(index);
    for (const [home, entries] of [...this.waiting])
      if (home === NO_HOME || this.active[home] === 1)
        for (const entry of [...entries]) this.placeRecord(entry);
    // After placement has taken its holds: a Scene still wanted is kept, a new one starts loading.
    this.pumpSources();
    for (let i = this.settles.length - 1; i >= 0; i--) {
      const settle = this.settles[i] as Settle;
      if (!this.ready(settle.region)) continue;
      this.settles.splice(i, 1);
      settle.resolve(true);
    }
  }

  /** Every detail cell over the region is active, and every object that belongs there placed. */
  ready(region: WorldRegion): boolean {
    const centre: [number, number, number] = [
      (region[0] + region[2]) / 2,
      0,
      (region[1] + region[3]) / 2,
    ];
    const radius = Math.hypot(region[2] - region[0], region[3] - region[1]) / 2;
    let ready = true;
    this.detail.query(centre, radius, (index) => {
      const cell = this.manifest.cells[index] as WorldAssetCell;
      if (!ready || this.isDetail[index] === 0 || !overlaps(cell.bounds, region)) return;
      ready =
        this.active[index] === 1 &&
        !this.authoredPending.has(index) &&
        (this.waiting.get(index)?.size ?? 0) === 0;
    });
    return ready;
  }

  /** Resolves `true` once the region is ready, or `false` when the world closes first. */
  settle(region: WorldRegion): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (this.ready(region)) return Promise.resolve(true);
    return new Promise((resolve) => this.settles.push({ region, resolve }));
  }

  /**
   * Makes a root entity the game spawned a world object: it is kept when the ground under it
   * leaves, and saved with the world. It comes back as a new entity. Its assets stay the game's
   * to keep loaded.
   */
  adopt(root: EntityHandle): Result<string, WorldStreamingError> {
    if (this.closed) return invalid('adopt: the world is closed');
    if (this.world.hasComponent(root, ChildOf)) return invalid('adopt: the entity has a parent');
    if (this.world.hasComponent(root, WorldObject))
      return invalid('adopt: the entity is a world object already');
    const position = this.world.get(root, Transform);
    if (!position.ok) return invalid('adopt: the entity has no Transform');
    const at: [number, number, number] = [
      position.value.pos[0] as number,
      position.value.pos[1] as number,
      position.value.pos[2] as number,
    ];
    const id = `spawn/${this.spawned + 1}`;
    const added = this.world.addComponent(root, { component: WorldObject, data: { id } });
    if (!added.ok) return invalid(`adopt: ${describeFailure(added.error)}`);
    this.spawned++;
    const entry = this.entry(id, undefined, NO_HOME, at);
    entry.root = root;
    entry.anchor = root;
    this.live.add(entry);
    return ok(id);
  }

  snapshot(): WorldStateSnapshot {
    const objects: WorldObjectSnapshot[] = [];
    for (const id of [...this.entries.keys()].sort()) {
      const entry = this.entries.get(id) as Entry;
      if (entry.destroyed) {
        objects.push({ id, destroyed: true });
        continue;
      }
      let state = entry.state;
      let home = entry.home;
      if (entry.root !== undefined && this.refresh(entry)) {
        const collected = rootsToSceneAsset(this.assets, this.world, [entry.root]);
        if (collected.ok) state = collected.value;
        else this.failure = describeFailure(collected.error);
        home = this.firstUnder(entry.at);
      }
      if (state === undefined) continue;
      const cells = this.manifest.cells;
      objects.push({
        id,
        ...(entry.source === undefined ? {} : { source: cells[entry.source]?.id as string }),
        ...(home === NO_HOME ? {} : { home: cells[home]?.id as string }),
        at: [...entry.at],
        state,
      });
    }
    return { version: 1, spawned: this.spawned, objects };
  }

  /** Replaces every object with the snapshot's: placed objects are removed and placed again. */
  restore(snapshot: WorldStateSnapshot): Result<void, WorldStreamingError> {
    if (this.closed) return invalid('restore: the world is closed');
    const checked = this.checkSnapshot(snapshot);
    if (!checked.ok) {
      this.failure = describeFailure(checked.error);
      return checked;
    }
    for (const entry of [...this.live]) this.remove(entry);
    for (const entry of this.entries.values()) this.letGo(entry);
    this.entries.clear();
    this.waiting.clear();
    this.spawned = snapshot.spawned;
    for (const object of snapshot.objects) {
      if ('destroyed' in object) {
        this.entry(object.id, undefined, NO_HOME, [0, 0, 0]).destroyed = true;
        continue;
      }
      const source = object.source === undefined ? undefined : this.cellIndex.get(object.source);
      const home =
        object.home === undefined ? NO_HOME : (this.cellIndex.get(object.home) as number);
      const entry = this.entry(object.id, source, NO_HOME, [...object.at] as [
        number,
        number,
        number,
      ]);
      entry.state = object.state;
      this.wait(entry, home);
    }
    for (let index = 0; index < this.active.length; index++)
      if (this.active[index] === 1 && this.sources[index] !== undefined)
        this.authoredPending.add(index);
    return ok(undefined);
  }

  inspect(): WorldObjectsStatus {
    let waiting = 0;
    let destroyed = 0;
    for (const entry of this.entries.values())
      if (entry.destroyed) destroyed++;
      else if (entry.root === undefined) waiting++;
    return {
      live: this.live.size,
      waiting,
      destroyed,
      ...(this.failure === undefined ? {} : { failure: this.failure }),
    };
  }

  /** For an active cell with objects: whether they are placed, and why its Scene last failed. */
  cell(id: string): { readonly placed: boolean; readonly failure?: string } | undefined {
    const index = this.cellIndex.get(id);
    const source = index === undefined ? undefined : this.sources[index];
    if (index === undefined || source === undefined || this.active[index] === 0) return undefined;
    return {
      placed: !this.authoredPending.has(index) && (this.waiting.get(index)?.size ?? 0) === 0,
      ...(source.failure === undefined ? {} : { failure: source.failure }),
    };
  }

  /** Removes every object without keeping it, and releases every object Scene. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const entry of [...this.live]) this.remove(entry);
    for (const source of this.sources) {
      if (source === undefined) continue;
      if (source.scene !== undefined) this.assets.release(source.scene);
      source.scene = undefined;
      source.users = 0;
    }
    for (const settle of this.settles.splice(0)) settle.resolve(false);
  }

  private entry(
    id: string,
    source: number | undefined,
    home: number,
    at: [number, number, number],
  ): Entry {
    const entry: Entry = {
      id,
      source,
      home,
      at,
      state: undefined,
      destroyed: false,
      root: undefined,
      anchor: undefined,
      handle: undefined,
      holds: false,
      attempts: 0,
      retryAt: 0,
    };
    this.entries.set(id, entry);
    return entry;
  }

  /** Reads a placed object's position. A despawned object becomes a destroyed record. */
  private refresh(entry: Entry): boolean {
    const position = this.world.get(entry.anchor as EntityHandle, Transform);
    if (!position.ok) {
      this.remove(entry);
      entry.destroyed = true;
      entry.state = undefined;
      return false;
    }
    entry.at[0] = position.value.pos[0] as number;
    entry.at[1] = position.value.pos[1] as number;
    entry.at[2] = position.value.pos[2] as number;
    return true;
  }

  /** The first inactive detail cell under the point, or `NO_HOME` when the point is supported. */
  private inactiveUnder(at: readonly number[]): number {
    return this.under(at, true);
  }

  /** The first detail cell under the point, or `NO_HOME`. */
  private firstUnder(at: readonly number[]): number {
    return this.under(at, false);
  }

  private under(at: readonly number[], inactiveOnly: boolean): number {
    const x = at[0] as number;
    const z = at[2] as number;
    let found = NO_HOME;
    this.detail.query([x, 0, z], 0, (index) => {
      if (this.isDetail[index] === 0 || (inactiveOnly && this.active[index] === 1)) return;
      if (!contains((this.manifest.cells[index] as WorldAssetCell).bounds, x, z)) return;
      if (found === NO_HOME || index < found) found = index;
    });
    return found;
  }

  private pumpSources(): void {
    for (const source of this.sources) {
      if (source === undefined) continue;
      if (source.users === 0 && source.scene !== undefined) {
        this.assets.release(source.scene);
        source.scene = undefined;
      }
      const due = this.now() >= source.retryAt;
      if (source.users > 0 && source.scene === undefined && !source.loading && due)
        void this.load(source);
    }
  }

  private async load(source: Source): Promise<void> {
    source.loading = true;
    try {
      const loaded = await this.assets.load(source.guid, 'scene');
      if (!loaded.ok) return this.failSource(source, loaded.error);
      if (this.closed || source.users === 0) return void this.assets.release(loaded.value);
      source.scene = loaded.value;
      source.failure = undefined;
      source.attempts = 0;
    } catch (cause) {
      this.failSource(source, cause);
    } finally {
      source.loading = false;
    }
  }

  private failSource(source: Source, error: unknown): void {
    source.failure = describeFailure(error);
    source.retryAt = this.now() + retryDelay(++source.attempts);
  }

  private use(index: number): void {
    (this.sources[index] as Source).users++;
  }

  private unuse(index: number): void {
    (this.sources[index] as Source).users--;
  }

  /** Places the authored objects of an active cell that have no record. */
  private placeAuthored(index: number): void {
    const source = this.sources[index] as Source;
    if (source.scene === undefined) return;
    const scene = this.assets.read<'scene', SceneAsset>(source.scene);
    if (!scene.ok) {
      this.failSource(source, scene.error);
      return;
    }
    this.authoredPending.delete(index);
    for (const [id, object] of authoredObjects(scene.value)) {
      if (this.entries.has(id)) continue;
      const entry = this.entry(
        id,
        index,
        NO_HOME,
        rootPosition(object.scene.entities[object.root]),
      );
      entry.state = object.scene;
      const unsupported = this.inactiveUnder(entry.at);
      if (unsupported === NO_HOME) this.place(entry);
      else this.wait(entry, unsupported);
    }
  }

  /** Places a record whose home is active, once its ground is supported and its Scene loaded. */
  private placeRecord(entry: Entry): void {
    const unsupported = this.inactiveUnder(entry.at);
    if (unsupported !== NO_HOME) {
      if (unsupported !== entry.home) this.wait(entry, unsupported);
      return;
    }
    this.hold(entry);
    if (entry.source !== undefined && this.sources[entry.source]?.scene === undefined) return;
    if (this.now() < entry.retryAt) return;
    this.waiting.get(entry.home)?.delete(entry);
    this.place(entry);
  }

  private place(entry: Entry): void {
    this.hold(entry);
    const created = this.assets.create(entry.state as SceneAsset);
    if (!created.ok) {
      this.failPlacement(entry, created.error);
      return;
    }
    const handle = created.value as AssetHandle<'scene'>;
    const placed = worldInstantiateScene(this.world, handle);
    if (!placed.ok) {
      this.assets.release(handle);
      this.failPlacement(entry, placed.error);
      return;
    }
    entry.handle = handle;
    entry.root = placed.value.root;
    entry.anchor = this.anchorOf(placed.value.root);
    entry.attempts = 0;
    this.failure = undefined;
    this.live.add(entry);
  }

  private failPlacement(entry: Entry, error: unknown): void {
    this.failure = describeFailure(error);
    entry.retryAt = this.now() + retryDelay(++entry.attempts);
    this.wait(entry, entry.home);
  }

  /** The first entity under an instance root with a `Transform`: the object's own root. */
  private anchorOf(root: EntityHandle): EntityHandle {
    for (const raw of collectSubtree(this.world, root)) {
      const entity = raw as EntityHandle;
      if (entity !== root && this.world.hasComponent(entity, Transform)) return entity;
    }
    return root;
  }

  /** Keeps the object's state as a record that waits for `home`, and removes it. */
  private collect(entry: Entry, home: number): void {
    const collected = rootsToSceneAsset(this.assets, this.world, [entry.root as EntityHandle]);
    // On failure the object returns to the state it was last placed with.
    if (collected.ok) entry.state = collected.value;
    else this.failure = describeFailure(collected.error);
    this.remove(entry);
    if (entry.state === undefined) entry.destroyed = true;
    else this.wait(entry, home);
  }

  private wait(entry: Entry, home: number): void {
    this.waiting.get(entry.home)?.delete(entry);
    entry.home = home;
    if (home !== NO_HOME && this.active[home] === 0) this.letGo(entry);
    let list = this.waiting.get(home);
    if (list === undefined) {
      list = new Set();
      this.waiting.set(home, list);
    }
    list.add(entry);
  }

  /** Takes one user of the object's source Scene, so it loads or stays loaded. */
  private hold(entry: Entry): void {
    if (entry.holds || entry.source === undefined) return;
    entry.holds = true;
    this.use(entry.source);
  }

  private letGo(entry: Entry): void {
    if (!entry.holds || entry.source === undefined) return;
    entry.holds = false;
    this.unuse(entry.source);
  }

  /** Despawns a placed object and releases what placed it. */
  private remove(entry: Entry): void {
    this.live.delete(entry);
    const { root, handle } = entry;
    entry.root = undefined;
    entry.anchor = undefined;
    entry.handle = undefined;
    if (handle !== undefined) {
      if (root !== undefined) worldDespawnScene(this.world, root);
      this.assets.release(handle);
    } else if (root !== undefined) {
      for (const raw of [...collectSubtree(this.world, root)].reverse())
        this.world.despawn(raw as EntityHandle);
    }
    this.letGo(entry);
  }

  private checkSnapshot(snapshot: WorldStateSnapshot): Result<void, WorldStreamingError> {
    if (snapshot?.version !== 1) return invalid('restore: version');
    if (!Number.isInteger(snapshot.spawned) || snapshot.spawned < 0)
      return invalid('restore: spawned');
    if (!Array.isArray(snapshot.objects)) return invalid('restore: objects');
    const ids = new Set<string>();
    for (const object of snapshot.objects) {
      if (typeof object?.id !== 'string' || ids.has(object.id))
        return invalid(`restore: object id ${String(object?.id)}`);
      ids.add(object.id);
      const field = checkObject(object, this.cellIndex);
      if (field !== undefined) return invalid(`restore: ${object.id} ${field}`);
    }
    return ok(undefined);
  }
}
