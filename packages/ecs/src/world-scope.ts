import { err, ok, type Result } from '@forgeax/engine-types';
import { Entity } from './entity';
import type { EntityHandle } from './entity-handle';
import type { ScheduleScopeMismatchError } from './errors';
import type { QueryDescriptor } from './query/query';
import type { Resource } from './resource';
import type { System } from './schedule';
import type { ScheduleToken } from './schedule-token';
import type { ComponentData, EcsError, World } from './world';

/** A scope that has been closed owns nothing and accepts nothing. */
export class WorldScopeClosedError extends Error {
  override readonly name = 'WorldScopeClosedError';
  readonly code = 'world-scope-closed' as const;
  readonly expected = 'an open WorldScope';
  readonly hint =
    'The owning lifetime has ended. Create a new scope for the next run; work that completed late was discarded.';
  readonly detail = {};
  constructor() {
    super('Cannot add to a closed WorldScope.');
  }
}

/** One or more releases failed while a scope closed; every other release still ran. */
export class WorldScopeCloseError extends Error {
  override readonly name = 'WorldScopeCloseError';
  readonly code = 'world-scope-close-failed' as const;
  readonly expected = 'every owned system, resource, entity and deferred release to succeed';
  readonly hint = 'Inspect detail.failures; the scope is closed and holds nothing further.';
  readonly detail: { readonly failures: readonly unknown[] };
  constructor(failures: readonly unknown[]) {
    super(`WorldScope closed with ${failures.length} failed release(s).`);
    this.detail = { failures };
  }
}

/**
 * Owner of what one lifetime adds to a World: a game run, a phase, a level visit.
 * The World stays the only authority; the scope remembers handles and releases
 * them newest first when it closes.
 */
export interface WorldScope {
  /** False once `close()` has started. */
  readonly active: boolean;
  /** Spawn an entity owned by this scope. A closed scope spawns nothing. */
  spawn(...componentDatas: ComponentData[]): Result<EntityHandle, EcsError | WorldScopeClosedError>;
  /**
   * Take ownership of an existing entity. On a closed scope the entity is despawned
   * and the call fails, so work that finishes after its lifetime ended cannot leak.
   */
  adopt(entity: EntityHandle): Result<void, EcsError | WorldScopeClosedError>;
  /** Register a system that is removed when the scope closes. */
  addSystem<const Qs extends ReadonlyArray<QueryDescriptor>>(
    schedule: ScheduleToken,
    system: System<Qs>,
  ): Result<void, ScheduleScopeMismatchError | WorldScopeClosedError>;
  /** Insert a resource that is removed when the scope closes. */
  insertResource<T>(key: Resource<T>, value: NoInfer<T>): Result<void, WorldScopeClosedError>;
  /** Run `release` when the scope closes: leases, listeners, anything outside the World. */
  defer(release: () => void): Result<void, WorldScopeClosedError>;
  /**
   * Release everything newest first. Entities already despawned are skipped. Every
   * release is attempted; failures are reported together. Closing twice is a no-op.
   */
  close(): Result<void, WorldScopeCloseError>;
}

/** Owned entities are compacted when the list reaches this size and has doubled since. */
const ENTITY_COMPACTION_FLOOR = 64;

export function createWorldScope(world: World): WorldScope {
  let active = true;
  // Releases run newest first. Entities are kept apart so a long-lived scope whose
  // gameplay despawns its own spawns can drop stale handles.
  const releases: (() => unknown)[] = [];
  let entities: EntityHandle[] = [];
  let compactAt = ENTITY_COMPACTION_FLOOR;

  const own = (entity: EntityHandle): void => {
    if (entities.length >= compactAt) {
      entities = entities.filter((owned) => world.hasComponent(owned, Entity));
      compactAt = Math.max(ENTITY_COMPACTION_FLOOR, entities.length * 2);
    }
    entities.push(entity);
  };
  const closed = () => err(new WorldScopeClosedError());

  return {
    get active() {
      return active;
    },
    spawn(...componentDatas) {
      if (!active) return closed();
      const spawned = world.spawn(...componentDatas);
      if (spawned.ok) own(spawned.value);
      return spawned;
    },
    adopt(entity) {
      if (active) {
        own(entity);
        return ok(undefined);
      }
      const despawned = world.despawn(entity);
      return despawned.ok ? closed() : despawned;
    },
    addSystem(schedule, system) {
      if (!active) return closed();
      const added = world.addSystem(schedule, system);
      if (added.ok)
        releases.push(() => {
          // A system the game already removed is not a failure of this scope.
          if (!world.hasSystem(schedule, system)) return;
          const removed = world.removeSystem(schedule, system);
          if (!removed.ok) throw removed.error;
        });
      return added;
    },
    insertResource(key, value) {
      if (!active) return closed();
      world.insertResource(key, value);
      releases.push(() => world.removeResource(key));
      return ok(undefined);
    },
    defer(release) {
      if (!active) return closed();
      releases.push(release);
      return ok(undefined);
    },
    close() {
      if (!active) return ok(undefined);
      active = false;
      const failures: unknown[] = [];
      for (let index = releases.length - 1; index >= 0; index--) {
        try {
          (releases[index] as () => unknown)();
        } catch (cause) {
          failures.push(cause);
        }
      }
      releases.length = 0;
      // Systems and resources that read these entities are gone before the entities are.
      for (let index = entities.length - 1; index >= 0; index--) {
        const despawned = world.despawn(entities[index] as EntityHandle);
        if (!despawned.ok) failures.push(despawned.error);
      }
      entities = [];
      return failures.length === 0 ? ok(undefined) : err(new WorldScopeCloseError(failures));
    },
  };
}
