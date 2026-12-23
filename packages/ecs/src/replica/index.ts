// @forgeax/engine-ecs/replica — keep a declared component set of one World current in another.
//
// A source reads the World's own change evidence (`StateProjection`), so a delta costs the rows
// that changed. A replica applies deltas with ordinary World writes. Entity and asset references
// are translated by field plan; no consumer-specific shaping happens on either side.
//
// The delta is plain data (numbers, arrays, typed arrays, strings) and survives structured clone.
// Fixed-size numeric array fields (positions, rotations, matrices) cross as one array per field
// and section, so a moved entity adds elements to a clone, not objects.

import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type Component,
  componentDefinition,
  isScalarFieldType,
  type ScalarFieldType,
  type ScalarLayout,
  type TypedArrayFor,
} from '../component';
import type { EntityHandle } from '../entity-handle';
import {
  createStateProjection,
  type StateProjection,
  type StateProjectionBatch,
} from '../projection/state-projection';
import { isRelationshipTarget, relationshipRole } from '../relationship-index';
import type { EcsError, World } from '../world';
import { worldRead } from '../world-read';

const SLOT_MASK = 0x00ff_ffff;
const NONE = -1;
// A deferred-reference key is `slot * COMPONENT_RADIX + declared component index`.
const COMPONENT_RADIX = 4096;

/** Values of one declared component for the entities whose value or membership changed. */
export interface WorldReplicaSection {
  /** Index into the declared component list. */
  readonly component: number;
  /** Source entity handles that carry a new value. */
  readonly entities: number[];
  /**
   * One object per entity with the fields that are not packed; present when the component has
   * such fields.
   */
  readonly values?: Record<string, unknown>[];
  /**
   * Each fixed-size numeric array field of the component: the entities' values in `entities`
   * order, field length elements each. Present when the component has such fields.
   */
  packed?: Record<string, TypedArrayFor<ScalarFieldType>>;
  /** Source entity handles whose membership changed and that do not hold this component. */
  readonly absent: number[];
  /**
   * Positions in `entities` of rows that bind a process-local reference at the source. Their
   * values carry the other fields; the receiver binds its own reference or leaves the component out.
   */
  local?: number[];
}

export interface WorldReplicaDelta {
  /** The receiver discards everything it holds before applying this delta. */
  readonly baseline: boolean;
  /** Names of the declared components; sent with a baseline so both sides prove the same set. */
  readonly components?: readonly string[];
  /** Source entity slots whose entity was despawned or replaced. */
  readonly removed: number[];
  readonly sections: WorldReplicaSection[];
}

export interface WorldReplicaRead {
  readonly delta: WorldReplicaDelta;
  /** Entity slots the World reported as changed for this read. */
  readonly visitedRows: number;
  /** Advance the source after the delta was handed over successfully. */
  accept(): void;
}

export interface WorldReplicaSource {
  /** Changes since the last accepted read; a baseline after creation or `invalidate()`. */
  read(): WorldReplicaRead;
  /** Make the next read a baseline, for a receiver that lost its state. */
  invalidate(): void;
}

/**
 * Process-local fields cannot leave their World: unique and shared references, and arrays of
 * shared references. A row that binds one (a camera drawing into a render target, for example)
 * means something only its own World can honour: it is sent without those fields and marked, and
 * the replica holds the component only when its owner binds a counterpart (`bindLocal`).
 */
function processLocalFields(component: Component): readonly string[] {
  const definition = componentDefinition(component);
  return definition.fieldNames.filter((name) => {
    const plan = definition.plan.fields[name];
    return (
      plan !== undefined &&
      (plan.kind === 'unique' || plan.kind === 'shared' || plan.reference === 'shared')
    );
  });
}

function replicableFields(component: Component): readonly string[] {
  const local = new Set(processLocalFields(component));
  return componentDefinition(component).fieldNames.filter((name) => !local.has(name));
}

interface PackedField {
  readonly name: string;
  readonly arity: number;
  readonly ctor: ScalarLayout['viewCtor'];
}

/** Fixed-size arrays of numbers: no references, so they cross as plain elements. */
function packedFields(component: Component): readonly PackedField[] {
  const plans = componentDefinition(component).plan.fields;
  const out: PackedField[] = [];
  for (const name of replicableFields(component)) {
    const plan = plans[name];
    if (
      plan?.kind !== 'fixed-array' ||
      plan.reference !== undefined ||
      !isScalarFieldType(plan.array.elementType)
    )
      continue;
    out.push({ name, arity: plan.arity, ctor: plan.element.viewCtor });
  }
  return out;
}

/** Replicable fields that cross inside each row's object. */
function rowFields(component: Component): readonly string[] {
  const packed = new Set(packedFields(component).map((field) => field.name));
  return replicableFields(component).filter((name) => !packed.has(name));
}

function isBound(value: unknown): boolean {
  if (value === null || value === undefined || value === 0) return false;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    return Array.from(value as unknown as ArrayLike<unknown>).some(isBound);
  }
  return true;
}

function copyFieldValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.slice();
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    return (value as unknown as { slice(): unknown }).slice();
  }
  return value;
}

/** Relationship targets are derived from their source component and never written directly. */
function declaredComponents(components: readonly Component[]): readonly Component[] {
  return components.filter((component) => !isRelationshipTarget(component));
}

/** One read in progress: the delta being built and what `accept` will record. */
class ReplicaReadWork {
  readonly sections: WorldReplicaSection[] = [];
  readonly removed: number[] = [];
  readonly slots: number[] = [];
  readonly handles: number[] = [];
  readonly emptied: boolean[] = [];
  private readonly bySection: (WorldReplicaSection | undefined)[];

  constructor(private readonly rows: readonly (readonly string[])[]) {
    this.bySection = new Array(rows.length);
  }

  section(component: number): WorldReplicaSection {
    let section = this.bySection[component];
    if (section === undefined) {
      section =
        (this.rows[component] as readonly string[]).length > 0
          ? { component, entities: [], values: [], absent: [] }
          : { component, entities: [], absent: [] };
      this.bySection[component] = section;
      this.sections.push(section);
    }
    return section;
  }

  /** Record the handle the replica holds for a slot once this read is accepted. */
  publish(slot: number, handle: number, emptied: boolean): void {
    this.slots.push(slot);
    this.handles.push(handle);
    this.emptied.push(emptied);
  }

  retire(slot: number, previous: number): void {
    if (previous !== NONE) this.removed.push(slot);
    this.publish(slot, NONE, false);
  }
}

class ReplicaSource implements WorldReplicaSource {
  private readonly declared: readonly Component[];
  private readonly fields: readonly (readonly string[])[];
  private readonly packed: readonly (readonly PackedField[])[];
  private readonly localFields: readonly (readonly string[])[];
  private readonly indexOf: Map<Component, number>;
  /** Per component and packed field: the column being filled by a read, and one value's scratch. */
  private readonly columns: TypedArrayFor<ScalarFieldType>[][];
  private readonly cells: readonly (readonly TypedArrayFor<ScalarFieldType>[])[];
  private readonly projection: StateProjection;
  // Source handle last published per entity slot; NONE when the replica holds nothing for it.
  // Handle 0 is a real entity, so the column is wider than a handle.
  private published = new Float64Array(256).fill(NONE);
  // Published slots whose live entity holds no declared component. The projection stops
  // reporting such a slot, so its despawn is checked here on each read.
  private readonly emptied = new Set<number>();
  private invalid = true;

  constructor(
    private readonly world: World,
    components: readonly Component[],
  ) {
    this.declared = declaredComponents(components);
    this.fields = this.declared.map(rowFields);
    this.packed = this.declared.map(packedFields);
    this.localFields = this.declared.map(processLocalFields);
    this.indexOf = new Map(this.declared.map((component, index) => [component, index]));
    this.columns = this.packed.map((fields) => fields.map((field) => new field.ctor(field.arity)));
    this.cells = this.packed.map((fields) => fields.map((field) => new field.ctor(field.arity)));
    this.projection = createStateProjection(world, this.declared);
  }

  invalidate(): void {
    this.invalid = true;
    this.projection.invalidate();
  }

  read(): WorldReplicaRead {
    const baseline = this.invalid;
    const batch = this.projection.read();
    const work = new ReplicaReadWork(this.fields);
    for (let cursor = 0; cursor < batch.indices.length; cursor++) {
      this.readSlot(batch.indices[cursor] as number, batch, baseline, work);
    }
    if (!baseline) this.retireDespawnedEmpties(work);
    this.closePacked(work);
    const delta: WorldReplicaDelta = baseline
      ? {
          baseline,
          components: this.declared.map((component) => component.name),
          removed: work.removed,
          sections: work.sections,
        }
      : { baseline, removed: work.removed, sections: work.sections };
    return {
      delta,
      visitedRows: batch.indices.length,
      accept: () => {
        batch.accept();
        this.commit(work, baseline);
      },
    };
  }

  private readSlot(
    slot: number,
    batch: StateProjectionBatch,
    baseline: boolean,
    work: ReplicaReadWork,
  ): void {
    const entity = this.projection.entity(slot);
    const previous = baseline ? NONE : (this.published[slot] ?? NONE);
    if (entity === undefined) {
      work.retire(slot, previous);
      return;
    }
    if (previous !== entity || batch.hasStructuralChange(slot)) {
      this.readMembership(slot, entity, previous, work);
      return;
    }
    for (const component of batch.changedComponents) {
      if (!this.projection.changed(entity, component)) continue;
      const index = this.indexOf.get(component) as number;
      this.pushValue(entity, index, work);
    }
    work.publish(slot, entity, false);
  }

  /** A new occupant or a component set change: send every held component, name the absent ones. */
  private readMembership(
    slot: number,
    entity: EntityHandle,
    previous: number,
    work: ReplicaReadWork,
  ): void {
    let present = 0;
    for (let component = 0; component < this.declared.length; component++) {
      if (this.world.hasComponent(entity, this.declared[component] as Component)) {
        this.pushValue(entity, component, work);
        present++;
      } else if (previous === entity) {
        work.section(component).absent.push(entity);
      }
    }
    if (present === 0 && previous !== entity) {
      work.retire(slot, previous);
      return;
    }
    // A reused slot retires the previous occupant before the new one is created.
    if (previous !== NONE && previous !== entity) work.removed.push(slot);
    // A live entity that lost its last declared component stays in the replica as an empty
    // entity, so references to it remain valid if it gains one again.
    work.publish(slot, entity, present === 0);
  }

  private retireDespawnedEmpties(work: ReplicaReadWork): void {
    if (this.emptied.size === 0) return;
    const visited = new Set(work.slots);
    for (const slot of this.emptied) {
      if (visited.has(slot) || this.projection.entity(slot) === this.published[slot]) continue;
      work.retire(slot, this.published[slot] as number);
    }
  }

  private pushValue(entity: EntityHandle, component: number, work: ReplicaReadWork): void {
    const declared = this.declared[component] as Component;
    const section = work.section(component);
    const row = section.entities.length;
    const packed = this.packed[component] as readonly PackedField[];
    const columns = this.columns[component] as TypedArrayFor<ScalarFieldType>[];
    const cells = this.cells[component] as readonly TypedArrayFor<ScalarFieldType>[];
    for (let index = 0; index < packed.length; index++) {
      const field = packed[index] as PackedField;
      const cell = cells[index] as TypedArrayFor<ScalarFieldType>;
      if (this.world[worldRead].copyArray(entity, declared, field.name, cell) !== field.arity) {
        const read = this.world.get(entity, declared);
        if (!read.ok) throw read.error;
        throw new Error(
          `[replica] ${declared.name}.${field.name} is not a ${field.arity}-element array`,
        );
      }
      let column = columns[index] as TypedArrayFor<ScalarFieldType>;
      if (column.length < (row + 1) * field.arity) {
        const grown = new field.ctor(column.length * 2);
        grown.set(column);
        columns[index] = column = grown;
      }
      column.set(cell, row * field.arity);
    }
    const names = this.fields[component] as readonly string[];
    const locals = this.localFields[component] as readonly string[];
    if (names.length > 0 || locals.length > 0) {
      const read = this.world.get(entity, declared);
      if (!read.ok) throw read.error;
      const source = read.value as Record<string, unknown>;
      if (names.length > 0) {
        const value: Record<string, unknown> = {};
        for (const name of names) value[name] = copyFieldValue(source[name]);
        section.values?.push(value);
      }
      for (const name of locals) {
        if (!isBound(source[name])) continue;
        section.local ??= [];
        section.local.push(row);
        break;
      }
    }
    section.entities.push(entity);
  }

  /** Give each section its packed fields, cut to its rows; the columns stay for the next read. */
  private closePacked(work: ReplicaReadWork): void {
    for (const section of work.sections) {
      const packed = this.packed[section.component] as readonly PackedField[];
      if (packed.length === 0) continue;
      const columns = this.columns[section.component] as TypedArrayFor<ScalarFieldType>[];
      const out: Record<string, TypedArrayFor<ScalarFieldType>> = {};
      for (let index = 0; index < packed.length; index++) {
        const field = packed[index] as PackedField;
        out[field.name] = (columns[index] as TypedArrayFor<ScalarFieldType>).slice(
          0,
          section.entities.length * field.arity,
        );
      }
      section.packed = out;
    }
  }

  private commit(work: ReplicaReadWork, baseline: boolean): void {
    if (baseline) {
      this.published.fill(NONE);
      this.emptied.clear();
    }
    for (let cursor = 0; cursor < work.slots.length; cursor++) {
      const slot = work.slots[cursor] as number;
      if (slot >= this.published.length) {
        let size = this.published.length;
        while (size <= slot) size *= 2;
        const next = new Float64Array(size).fill(NONE);
        next.set(this.published);
        this.published = next;
      }
      this.published[slot] = work.handles[cursor] as number;
      if (work.emptied[cursor] === true) this.emptied.add(slot);
      else this.emptied.delete(slot);
    }
    this.invalid = false;
  }
}

export function createWorldReplicaSource(
  world: World,
  components: readonly Component[],
): WorldReplicaSource {
  return new ReplicaSource(world, components);
}

export type WorldReplicaErrorCode =
  | 'replica-component-set-mismatch'
  | 'replica-section-shape'
  | 'replica-write-failed';

export class WorldReplicaError extends Error {
  readonly expected: string;
  readonly hint = 'Invalidate the source and apply its next baseline delta.';

  constructor(
    readonly code: WorldReplicaErrorCode,
    expected: string,
    readonly detail: { readonly component?: string; readonly cause?: EcsError },
  ) {
    super(`[${code}] expected ${expected}`);
    this.name = 'WorldReplicaError';
    this.expected = expected;
  }
}

export interface WorldReplicaOptions {
  /**
   * Translate a source asset handle of the given target kind into this World's handle. Return 0
   * for an asset this side does not hold yet; the row keeps a null reference until
   * `resolveReferences()` finds it.
   */
  readonly remapAsset?: (handle: number, target: string) => number;
  /**
   * Bind this World's counterparts for a row whose process-local references are bound at the
   * source. Return the fields to write with the row, or `undefined` when this side has no
   * counterpart: the replica then does not hold that component for the entity.
   */
  readonly bindLocal?: (
    component: Component,
    source: number,
    value: Readonly<Record<string, unknown>>,
  ) => Record<string, unknown> | undefined;
}

export interface WorldReplicaApplyStats {
  readonly spawned: number;
  readonly despawned: number;
  readonly written: number;
  /** Rows holding a null reference until its entity or asset arrives. */
  readonly pendingReferences: number;
}

export interface WorldReplica {
  apply(delta: WorldReplicaDelta): Result<WorldReplicaApplyStats, WorldReplicaError>;
  /** This World's entity for a source entity handle, while that exact source entity is held. */
  entity(source: number): EntityHandle | undefined;
  /** The source entity handle a replicated entity of this World stands for. */
  source(entity: EntityHandle): number | undefined;
  /** Original non-zero source asset handle when a replicated reference is still unresolved (0). */
  unresolvedAsset?(
    entity: EntityHandle,
    component: Component,
    field: string,
    index?: number,
  ): number | undefined;
  /** Visit each held source entity handle with its entity in this World. */
  forEach(visit: (source: number, entity: EntityHandle) => void): void;
  /**
   * Translate again the references that had no counterpart when their row was written. Entity
   * references are retried by `apply`; call this after assets this side was missing arrived.
   * Returns the rows still waiting.
   */
  resolveReferences(): Result<number, WorldReplicaError>;
  readonly size: number;
  /** Despawn every replicated entity. */
  clear(): void;
}

interface DeferredReferences {
  readonly source: number;
  readonly component: number;
  /** Original source handles of the row's reference fields, by position in its field list. */
  readonly originals: unknown[];
  /** This World's values last written for those fields; a retry that changes none writes nothing. */
  written: unknown[];
}

interface ReferenceField {
  readonly name: string;
  readonly kind: 'entity' | 'asset';
  readonly target: string;
}

function referenceFields(
  component: Component,
  names: readonly string[],
): readonly ReferenceField[] {
  const plans = componentDefinition(component).plan.fields;
  const out: ReferenceField[] = [];
  for (const name of names) {
    const plan = plans[name];
    if (plan === undefined) continue;
    const element = plan.array?.elementType;
    if (plan.kind === 'entity' || element === 'entity') {
      out.push({ name, kind: 'entity', target: '' });
    } else if (plan.kind === 'asset' || plan.reference === 'asset') {
      out.push({ name, kind: 'asset', target: plan.target ?? '' });
    }
  }
  return out;
}

function writeFailed(
  expected: string,
  cause: EcsError,
  component?: Component,
): Result<never, WorldReplicaError> {
  return err(
    new WorldReplicaError('replica-write-failed', expected, {
      ...(component === undefined ? {} : { component: component.name }),
      cause,
    }),
  );
}

class Replica implements WorldReplica {
  private readonly declared: readonly Component[];
  private readonly names: readonly string[];
  private readonly references: readonly (readonly ReferenceField[])[];
  private readonly rows: readonly (readonly string[])[];
  private readonly packed: readonly (readonly PackedField[])[];
  /** One value per packed field, and the row object written for a component without row fields. */
  private readonly cells: readonly (readonly TypedArrayFor<ScalarFieldType>[])[];
  private readonly packedRows: readonly Record<string, unknown>[];
  private readonly linked: readonly { source: Component; target: Component; field: string }[];
  private readonly localBySlot = new Map<number, EntityHandle>();
  private readonly sourceBySlot = new Map<number, number>();
  private readonly sourceByLocal = new Map<EntityHandle, number>();
  // References to a source entity or asset this replica does not hold yet. The source does not
  // resend the referring row when the target appears, so the original references are kept
  // until they resolve or the row is written again.
  private readonly deferred = new Map<number, DeferredReferences>();
  /** Scratch for one deferred row's translated reference fields. */
  private readonly patchValues: unknown[] = [];
  private unresolved = false;
  private readonly remapAsset: ((handle: number, target: string) => number) | undefined;
  private readonly bindLocal: WorldReplicaOptions['bindLocal'];

  constructor(
    private readonly world: World,
    components: readonly Component[],
    options: WorldReplicaOptions,
  ) {
    this.declared = declaredComponents(components);
    this.linked = this.declared.flatMap((source) => {
      const role = relationshipRole(source);
      return role?.kind === 'source' && role.linkedSpawn
        ? [{ source, target: role.target, field: role.targetField }]
        : [];
    });
    this.names = this.declared.map((component) => component.name);
    this.references = this.declared.map((component) =>
      referenceFields(component, replicableFields(component)),
    );
    this.rows = this.declared.map(rowFields);
    this.packed = this.declared.map(packedFields);
    this.cells = this.packed.map((fields) => fields.map((field) => new field.ctor(field.arity)));
    this.packedRows = this.declared.map(() => ({}));
    this.remapAsset = options.remapAsset;
    this.bindLocal = options.bindLocal;
  }

  get size(): number {
    return this.localBySlot.size;
  }

  entity = (source: number): EntityHandle | undefined => {
    const slot = source & SLOT_MASK;
    return this.sourceBySlot.get(slot) === source ? this.localBySlot.get(slot) : undefined;
  };

  source(entity: EntityHandle): number | undefined {
    return this.sourceByLocal.get(entity);
  }

  unresolvedAsset(
    entity: EntityHandle,
    component: Component,
    field: string,
    index?: number,
  ): number | undefined {
    const source = this.sourceByLocal.get(entity);
    if (source === undefined) return undefined;
    const compIdx = this.declared.indexOf(component);
    if (compIdx < 0) return undefined;
    const deferred = this.deferred.get((source & SLOT_MASK) * COMPONENT_RADIX + compIdx);
    const fields = this.references[compIdx];
    if (deferred === undefined || fields === undefined) return undefined;
    const fieldIdx = fields.findIndex((f) => f.name === field && f.kind === 'asset');
    if (fieldIdx < 0) return undefined;
    const orig = deferred.originals[fieldIdx];
    const writ = deferred.written[fieldIdx];
    if (index !== undefined) {
      if (!Array.isArray(orig) || !Array.isArray(writ) || writ[index] !== 0) return undefined;
      const raw = orig[index];
      return typeof raw === 'number' && raw > 0 ? raw : undefined;
    }
    return writ === 0 && typeof orig === 'number' && orig > 0 ? orig : undefined;
  }

  forEach(visit: (source: number, entity: EntityHandle) => void): void {
    for (const [local, source] of this.sourceByLocal) visit(source, local);
  }

  clear(): void {
    this.deferred.clear();
    for (const slot of [...this.localBySlot.keys()]) this.forget(slot);
  }

  apply(delta: WorldReplicaDelta): Result<WorldReplicaApplyStats, WorldReplicaError> {
    let despawned = 0;
    if (delta.baseline) {
      const sent = delta.components ?? [];
      if (
        sent.length !== this.names.length ||
        sent.some((name, index) => name !== this.names[index])
      ) {
        return err(
          new WorldReplicaError(
            'replica-component-set-mismatch',
            'the source and the replica to declare the same components in the same order',
            {},
          ),
        );
      }
      for (const slot of [...this.localBySlot.keys()]) if (this.forget(slot)) despawned++;
    }
    for (const slot of delta.removed) {
      const removed = this.forgetChanged(slot);
      if (!removed.ok) return removed;
      if (removed.value) despawned++;
    }
    // Entities exist before any value is written, so references resolve in one pass.
    const created = this.createEntities(delta);
    if (!created.ok) return created;
    let written = 0;
    for (const section of delta.sections) {
      const rows = this.applySection(section);
      if (!rows.ok) return rows;
      written += rows.value;
    }
    if (created.value.spawned > 0) {
      const resolved = this.resolveReferences();
      if (!resolved.ok) return resolved;
    }
    return ok({
      spawned: created.value.spawned,
      despawned: despawned + created.value.replaced,
      written,
      pendingReferences: this.deferred.size,
    });
  }

  resolveReferences(): Result<number, WorldReplicaError> {
    for (const [key, entry] of this.deferred) {
      const local = this.entity(entry.source);
      const component = this.declared[entry.component];
      const fields = this.references[entry.component];
      if (
        local === undefined ||
        component === undefined ||
        fields === undefined ||
        !this.world.hasComponent(local, component)
      ) {
        this.deferred.delete(key);
        continue;
      }
      this.unresolved = false;
      let gained = false;
      for (let index = 0; index < fields.length; index++) {
        const translated = this.translateField(
          fields[index] as ReferenceField,
          entry.originals[index],
        );
        if (!sameReference(translated, entry.written[index])) gained = true;
        this.patchValues[index] = translated;
      }
      // Still waiting on the same references: the row already holds these values.
      if (!gained) continue;
      const patch: Record<string, unknown> = {};
      for (let index = 0; index < fields.length; index++) {
        patch[(fields[index] as ReferenceField).name] = this.patchValues[index];
        entry.written[index] = this.patchValues[index];
      }
      const written = this.world.set(local, component as never, patch as never);
      if (!written.ok) return writeFailed('a deferred reference write', written.error, component);
      if (!this.unresolved) this.deferred.delete(key);
    }
    return ok(this.deferred.size);
  }

  // A delta retires old slots before applying new parent links. A replicated
  // child may have moved to a new parent on the source already. Preserve its
  // handle and unchanged rows until its own removal or link update arrives.
  // Local-only children still follow ordinary World cascade rules.
  private forgetChanged(slot: number): Result<boolean, WorldReplicaError> {
    const local = this.localBySlot.get(slot);
    if (local === undefined) return ok(false);
    for (const { source, target, field } of this.linked) {
      if (!this.world.hasComponent(local, target)) continue;
      const mirror = this.world.get(local, target);
      if (!mirror.ok) return writeFailed('a linked relationship mirror', mirror.error, target);
      // World.get detaches the target list, so removal cannot invalidate this walk.
      const children = (mirror.value as Record<string, unknown>)[field];
      if (!(children instanceof Uint32Array)) continue;
      for (const child of children) {
        if (!this.sourceByLocal.has(child as EntityHandle)) continue;
        const detached = this.world.removeChild(local, child as EntityHandle, source);
        if (!detached.ok) return writeFailed('a linked child detach', detached.error, source);
      }
    }
    return ok(this.forget(slot));
  }

  private forget(slot: number): boolean {
    const local = this.localBySlot.get(slot);
    if (local === undefined) return false;
    this.world.despawn(local);
    this.localBySlot.delete(slot);
    this.sourceBySlot.delete(slot);
    this.sourceByLocal.delete(local);
    return true;
  }

  private createEntities(
    delta: WorldReplicaDelta,
  ): Result<{ spawned: number; replaced: number }, WorldReplicaError> {
    let spawned = 0;
    let replaced = 0;
    for (const section of delta.sections) {
      for (const source of section.entities) {
        const slot = source & SLOT_MASK;
        if (this.sourceBySlot.get(slot) === source) continue;
        if (this.localBySlot.has(slot)) {
          const removed = this.forgetChanged(slot);
          if (!removed.ok) return removed;
          if (removed.value) replaced++;
        }
        const created = this.world.spawn();
        if (!created.ok) return writeFailed('an entity for a replicated row', created.error);
        this.localBySlot.set(slot, created.value);
        this.sourceBySlot.set(slot, source);
        this.sourceByLocal.set(created.value, source);
        spawned++;
      }
    }
    return ok({ spawned, replaced });
  }

  private applySection(section: WorldReplicaSection): Result<number, WorldReplicaError> {
    const component = this.declared[section.component];
    const fields = this.references[section.component];
    if (component === undefined || fields === undefined) {
      return err(
        new WorldReplicaError(
          'replica-component-set-mismatch',
          'a section for a declared component',
          {},
        ),
      );
    }
    if (!this.wellShaped(section)) {
      return err(
        new WorldReplicaError(
          'replica-section-shape',
          `a ${component.name} section with one value per entity for each field`,
          { component: component.name },
        ),
      );
    }
    let written = 0;
    let localCursor = 0;
    for (let row = 0; row < section.entities.length; row++) {
      const source = section.entities[row] as number;
      const local = this.entity(source);
      const bindsLocal = section.local?.[localCursor] === row;
      if (bindsLocal) localCursor++;
      if (local === undefined) continue;
      const value = this.rowValue(section, row, bindsLocal);
      if (bindsLocal) {
        const bound = this.bindLocal?.(component, source, value);
        if (bound === undefined) {
          if (this.world.hasComponent(local, component)) {
            const removed = this.world.removeComponent(local, component as never);
            if (!removed.ok) {
              return writeFailed('a replicated component removal', removed.error, component);
            }
          }
          continue;
        }
        Object.assign(value, bound);
      }
      if (fields.length > 0) this.translate(source, section.component, value, fields);
      const result = this.world.hasComponent(local, component)
        ? this.world.set(local, component as never, value as never)
        : this.world.addComponent(local, { component, data: value } as never);
      if (!result.ok) return writeFailed('a replicated component write', result.error, component);
      written++;
    }
    for (const source of section.absent) {
      const local = this.entity(source);
      if (local === undefined || !this.world.hasComponent(local, component)) continue;
      const result = this.world.removeComponent(local, component as never);
      if (!result.ok) return writeFailed('a replicated component removal', result.error, component);
    }
    return ok(written);
  }

  /** One object per entity when the component has row fields, and every packed field whole. */
  private wellShaped(section: WorldReplicaSection): boolean {
    const rows = section.entities.length;
    const hasRows = (this.rows[section.component] as readonly string[]).length > 0;
    if (hasRows ? section.values?.length !== rows : section.values !== undefined) return false;
    for (const field of this.packed[section.component] as readonly PackedField[]) {
      const column = section.packed?.[field.name];
      if (!(column instanceof field.ctor) || column.length !== rows * field.arity) return false;
    }
    return true;
  }

  /**
   * The object written for one entity: its row fields, with each packed field in a scratch value
   * the World copies on write. A bound row gains fields from its owner, so it never reuses the
   * shared object of a component without row fields.
   */
  private rowValue(
    section: WorldReplicaSection,
    row: number,
    bindsLocal: boolean,
  ): Record<string, unknown> {
    const value =
      section.values?.[row] ??
      (bindsLocal ? {} : (this.packedRows[section.component] as Record<string, unknown>));
    const packed = this.packed[section.component] as readonly PackedField[];
    const cells = this.cells[section.component] as readonly TypedArrayFor<ScalarFieldType>[];
    for (let index = 0; index < packed.length; index++) {
      const field = packed[index] as PackedField;
      const column = section.packed?.[field.name] as TypedArrayFor<ScalarFieldType>;
      const cell = cells[index] as TypedArrayFor<ScalarFieldType>;
      const start = row * field.arity;
      for (let element = 0; element < field.arity; element++)
        cell[element] = column[start + element] as number;
      value[field.name] = cell;
    }
    return value;
  }

  private translateEntity = (value: unknown): unknown => {
    if (typeof value !== 'number') return null;
    const local = this.entity(value);
    if (local === undefined) this.unresolved = true;
    return local ?? null;
  };

  private translateAsset(value: unknown, target: string): number {
    if (typeof value !== 'number' || value === 0) return 0;
    const local = this.remapAsset === undefined ? value : this.remapAsset(value, target);
    if (local === 0) this.unresolved = true;
    return local;
  }

  private translateField(field: ReferenceField, original: unknown): unknown {
    const one =
      field.kind === 'entity'
        ? this.translateEntity
        : (item: unknown) => this.translateAsset(item, field.target);
    return Array.isArray(original) ? original.map(one) : one(original);
  }

  private translate(
    source: number,
    component: number,
    value: Record<string, unknown>,
    fields: readonly ReferenceField[],
  ): void {
    const key = (source & SLOT_MASK) * COMPONENT_RADIX + component;
    this.deferred.delete(key);
    this.unresolved = false;
    const originals: unknown[] = [];
    const written: unknown[] = [];
    for (const field of fields) {
      const current = value[field.name];
      const original =
        Array.isArray(current) || ArrayBuffer.isView(current)
          ? Array.from(current as unknown as ArrayLike<unknown>)
          : current;
      originals.push(original);
      const translated = this.translateField(field, original);
      value[field.name] = translated;
      written.push(translated);
    }
    if (this.unresolved) this.deferred.set(key, { source, component, originals, written });
  }
}

/** Whether two translations of one reference field hold the same handles. */
function sameReference(a: unknown, b: unknown): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return a === b;
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index++) if (a[index] !== b[index]) return false;
  return true;
}

export function createWorldReplica(
  world: World,
  components: readonly Component[],
  options: WorldReplicaOptions = {},
): WorldReplica {
  return new Replica(world, components, options);
}
