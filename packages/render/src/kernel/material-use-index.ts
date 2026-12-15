// Which materials the rendered ECS entities use, maintained by `EcsSceneSource` as entities
// are upserted and removed. Feature discovery (subsurface, order-independent transparency,
// frame-retention diagnostics) reads the distinct live materials and the entities behind a
// material instead of walking every `MeshRenderer` row each frame.

import type { EntityHandle } from '@forgeax/engine-ecs';

const NO_ENTITIES: ReadonlySet<EntityHandle> = new Set<EntityHandle>();

export class MaterialUseIndex {
  private readonly byEntity = new Map<EntityHandle, number[]>();
  private readonly useCounts = new Map<number, number>();
  private readonly firstSlotUsers = new Map<number, Set<EntityHandle>>();
  private readonly anySlotUsers = new Map<number, Set<EntityHandle>>();

  /** Record the material slots of a rendered entity. Unchanged slots allocate nothing. */
  set(entity: EntityHandle, materials: ArrayLike<unknown>): void {
    const previous = this.byEntity.get(entity);
    if (previous !== undefined) {
      if (sameSlots(previous, materials)) return;
      this.release(entity, previous);
    }
    const slots: number[] = new Array(materials.length);
    for (let i = 0; i < materials.length; i++) {
      const key = slotKey(materials[i]);
      slots[i] = key;
      if (key > 0) {
        this.useCounts.set(key, (this.useCounts.get(key) ?? 0) + 1);
        let anyUsers = this.anySlotUsers.get(key);
        if (anyUsers === undefined) {
          anyUsers = new Set();
          this.anySlotUsers.set(key, anyUsers);
        }
        anyUsers.add(entity);
      }
    }
    const first = slots[0];
    if (first !== undefined && first > 0) {
      let users = this.firstSlotUsers.get(first);
      if (users === undefined) {
        users = new Set();
        this.firstSlotUsers.set(first, users);
      }
      users.add(entity);
    }
    this.byEntity.set(entity, slots);
  }

  /** Forget an entity that is no longer rendered. */
  remove(entity: EntityHandle): void {
    const previous = this.byEntity.get(entity);
    if (previous === undefined) return;
    this.release(entity, previous);
    this.byEntity.delete(entity);
  }

  clear(): void {
    this.byEntity.clear();
    this.useCounts.clear();
    this.firstSlotUsers.clear();
    this.anySlotUsers.clear();
  }

  /** Distinct materials used by at least one rendered entity, in order of first use. */
  materials(): IterableIterator<number> {
    return this.useCounts.keys();
  }

  get materialCount(): number {
    return this.useCounts.size;
  }

  /** Rendered entities whose first material slot is `material`. */
  usersOfFirstSlot(material: number): ReadonlySet<EntityHandle> {
    return this.firstSlotUsers.get(material) ?? NO_ENTITIES;
  }

  /** Rendered entities using `material` in any slot (O(1) lookup for O(K) asset replacement). */
  usersOfAnySlot(material: number): ReadonlySet<EntityHandle> {
    return this.anySlotUsers.get(material) ?? NO_ENTITIES;
  }

  /** Every entity with recorded slots. */
  entities(): IterableIterator<EntityHandle> {
    return this.byEntity.keys();
  }

  private release(entity: EntityHandle, slots: readonly number[]): void {
    for (const key of slots) {
      if (key <= 0) continue;
      const count = (this.useCounts.get(key) ?? 0) - 1;
      if (count > 0) this.useCounts.set(key, count);
      else this.useCounts.delete(key);
      const anyUsers = this.anySlotUsers.get(key);
      if (anyUsers !== undefined) {
        anyUsers.delete(entity);
        if (anyUsers.size === 0) this.anySlotUsers.delete(key);
      }
    }
    const first = slots[0];
    if (first === undefined || first <= 0) return;
    const users = this.firstSlotUsers.get(first);
    if (users === undefined) return;
    users.delete(entity);
    if (users.size === 0) this.firstSlotUsers.delete(first);
  }
}

function slotKey(handle: unknown): number {
  const key = Number(handle ?? 0);
  return Number.isFinite(key) ? key : 0;
}

function sameSlots(previous: readonly number[], materials: ArrayLike<unknown>): boolean {
  if (previous.length !== materials.length) return false;
  for (let i = 0; i < previous.length; i++) {
    if (previous[i] !== slotKey(materials[i])) return false;
  }
  return true;
}
