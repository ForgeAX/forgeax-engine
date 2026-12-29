import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type Component,
  type ComponentId,
  type ComponentSchema,
  componentDefinition,
  componentId,
  componentSchema,
  registeredComponentId,
  type ShapeOf,
  type TypedArrayFor,
} from '../component';
import { Disabled } from '../entity';
import { type EntityHandle, entityGeneration, entityIndex } from '../entity-handle';
import {
  createQueryDataRequiresFieldsError,
  createQueryDescriptorConflictError,
  createQueryIterationInvalidatedError,
  createQuerySpanUnavailableError,
  createRelationshipTargetReadonlyError,
  DerivedWriteActiveError,
  QueryBatchUnavailableError,
  type QueryDataRequiresFieldsError,
  type QueryDescriptorConflictError,
  QueryIterationActiveError,
  type QuerySpanUnavailableError,
  type QuerySpanUnavailableReason,
  worldPoisonedError,
} from '../errors';
import type { WorldExecutionState } from '../execution/shared-kernel';
import { DERIVED_WRITER, QUERY_ITERATING } from '../internal';
import { isRelationshipTarget, relationshipRole } from '../relationship-index';
import { type Archetype, type ArchetypeId, archetypeHasComponent } from '../storage/archetype';
import { CHANGE_CHUNK_SHIFT } from '../storage/change-column';
import { readComponentChanged, sparseTagIndex } from '../storage/change-detection';
import { columnWindow, type FieldView, type ManagedColumnReader } from '../storage/column';
import type { Table } from '../storage/table';
import { type WorldInternal, worldInternal } from '../world-internal';
import { type BatchLease, IndexedBatch, type QueryBatch, RangeBatch } from './batch';
import { createDerivedRangeWriter, type DerivedRangeWriter } from './derived-range-writer';

export interface QueryDescriptor<
  R extends readonly Component[] = readonly Component[],
  W extends readonly Component[] = readonly Component[],
  O extends readonly Component[] = readonly Component[],
> {
  readonly read?: R;
  readonly write?: W;
  readonly optional?: O;
  readonly with?: readonly Component[];
  readonly without?: readonly Component[];
  readonly changed?: readonly Component[];
  readonly added?: readonly Component[];
}

export type ReadonlyRowShape<C> =
  C extends Component<string, infer S> ? Readonly<ShapeOf<S>> : never;
export type MutableRowShape<C> =
  C extends Component<string, infer S>
    ? { -readonly [K in keyof ShapeOf<S>]: ShapeOf<S>[K] }
    : never;

type ColumnShapeForSchema<S extends ComponentSchema> = {
  [K in keyof S]: TypedArrayFor<S[K]>;
};

export type ReadonlyColumnShape<C> =
  C extends Component<string, infer S> ? Readonly<ColumnShapeForSchema<S>> : never;
export type MutableColumnShape<C> =
  C extends Component<string, infer S>
    ? { -readonly [K in keyof ColumnShapeForSchema<S>]: ColumnShapeForSchema<S>[K] }
    : never;

export interface QueryRow<
  R extends readonly Component[] = readonly Component[],
  W extends readonly Component[] = readonly Component[],
  O extends readonly Component[] = readonly Component[],
> {
  readonly entity: EntityHandle;
  /** Test component presence without materialising its row object. */
  has(component: R[number] | W[number] | O[number]): boolean;
  get<C extends R[number]>(component: C): ReadonlyRowShape<C>;
  get<C extends O[number]>(component: C): ReadonlyRowShape<C> | undefined;
  mut<C extends W[number]>(component: C): MutableRowShape<C>;
}

export interface QuerySpan<
  R extends readonly Component[] = readonly Component[],
  W extends readonly Component[] = readonly Component[],
> {
  /** Packed entity identities for this contiguous table range. */
  readonly entities: Readonly<Uint32Array>;
  readonly length: number;
  /** Table holding the span, and the table row of its first entity. */
  readonly tableId: number;
  readonly rowStart: number;
  get<C extends R[number]>(component: C): ReadonlyColumnShape<C>;
  mut<C extends W[number]>(component: C): MutableColumnShape<C>;
}

export interface Query<
  R extends readonly Component[] = readonly Component[],
  W extends readonly Component[] = readonly Component[],
  O extends readonly Component[] = readonly Component[],
> extends Iterable<QueryRow<R, W, O>> {
  /** Synchronously visit borrowed rows without allocating an iterator per traversal. */
  forEach(visit: (row: QueryRow<R, W, O>) => void): void;
  /**
   * Read one known entity without iterating the query's matching tables.
   * Structural descriptor constraints are applied; temporal `changed` and
   * `added` filters are intentionally not evaluated because this is an
   * identity-addressed read, not a version scan.
   */
  at(entity: EntityHandle): QueryRow<R, W, O> | undefined;
  /** Apply at() selection in input order. Each synchronous traversal lends one row to its visitor. */
  forEachAt(entities: Iterable<EntityHandle>, visit: (row: QueryRow<R, W, O>) => void): void;
  spans(): Result<Iterable<QuerySpan<R, W>>, QuerySpanUnavailableError>;
  /**
   * Accept every change visible now without visiting it: the next temporal
   * (`changed` / `added`) iteration starts after the current mutation epoch,
   * exactly as if this query had been iterated to completion here. Applies the
   * same readability and active-iteration guards as starting an iteration.
   */
  markObserved(): void;
  /** Borrow physical numeric columns with an explicit range or sparse row index. Read-only, non-temporal descriptors. */
  batches(): Result<Iterable<QueryBatch<R, W, O>>, QueryBatchUnavailableError>;
}

export type QueryCreationError = QueryDescriptorConflictError | QueryDataRequiresFieldsError;

interface WorldQueryAccess {
  readonly [worldInternal]: WorldInternal;
  readonly execution: WorldExecutionState;
}

interface CompiledDescriptor<
  R extends readonly Component[],
  W extends readonly Component[],
  O extends readonly Component[],
> {
  readonly descriptor: QueryDescriptor<R, W, O>;
  readonly requiredIds: readonly ComponentId[];
  readonly withoutIds: readonly ComponentId[];
  readonly changedIds: readonly ComponentId[];
  readonly addedIds: readonly ComponentId[];
  readonly sparseRoute: boolean;
}

/** Shared terminal step; iterator results are read immediately by consumers. */
/** Changed identities of one iteration, held in a query-owned typed buffer. */
export type ChangedEntities = Uint32Array & { [index: number]: EntityHandle };
const NO_CANDIDATES = new Uint32Array(0);
const CHANGE_CHUNK = 1 << CHANGE_CHUNK_SHIFT;
type TableComponentStorage = NonNullable<ReturnType<Table['storage']['get']>>;
const QUERY_DONE: IteratorReturnResult<undefined> = Object.freeze({
  done: true,
  value: undefined,
});

const ACCESS_ROLES = ['read', 'write', 'optional', 'with', 'without'] as const;
const TEMPORAL_ROLES = ['changed', 'added'] as const;
export const DESCRIPTOR_ROLES = [...ACCESS_ROLES, ...TEMPORAL_ROLES] as const;
const EMPTY_COMPONENT_IDS: readonly ComponentId[] = Object.freeze([]);
type Role = (typeof ACCESS_ROLES)[number];

function compileDescriptor<
  const R extends readonly Component[],
  const W extends readonly Component[],
  const O extends readonly Component[],
>(descriptor: QueryDescriptor<R, W, O>): Result<CompiledDescriptor<R, W, O>, QueryCreationError> {
  // Successful descriptors need one role per component. Allocate diagnostic
  // role lists only for conflicts, preserving first-component error order.
  const roles = new Map<Component, Role | Role[]>();
  for (const role of ACCESS_ROLES) {
    const components = descriptor[role];
    if (components === undefined) continue;
    for (const component of components) {
      const previous = roles.get(component);
      if (previous === undefined) roles.set(component, role);
      else if (typeof previous === 'string') roles.set(component, [previous, role]);
      else previous.push(role);
    }
  }
  for (const [component, role] of roles) {
    if (typeof role !== 'string') {
      return err(createQueryDescriptorConflictError(component.name, role));
    }
  }

  let requiredIds: ComponentId[] = [];
  const withoutIds: ComponentId[] = [];
  let sparseRoute = false;
  for (const [component, role] of roles) {
    if (
      (role === 'read' || role === 'write' || role === 'optional') &&
      componentDefinition(component).fieldNames.length === 0
    ) {
      return err(createQueryDataRequiresFieldsError(component.name));
    }
    if (role === 'optional') continue;
    if (role === 'without') withoutIds.push(componentId(component));
    else requiredIds.push(componentId(component));
    if (component.storage === 'sparse') sparseRoute = true;
  }

  let changedIds = EMPTY_COMPONENT_IDS;
  let addedIds = EMPTY_COMPONENT_IDS;
  let requiredSet: Set<ComponentId> | undefined;
  for (const role of TEMPORAL_ROLES) {
    const components = descriptor[role];
    if (components === undefined || components.length === 0) continue;
    requiredSet ??= new Set(requiredIds);
    const ids = new Set<ComponentId>();
    for (const component of components) {
      const id = componentId(component);
      ids.add(id);
      requiredSet.add(id);
      if (component.storage === 'sparse') sparseRoute = true;
    }
    if (role === 'changed') changedIds = [...ids];
    else addedIds = [...ids];
  }
  if (requiredSet !== undefined) requiredIds = [...requiredSet];
  const disabledId = componentId(Disabled);
  if (!requiredIds.includes(disabledId) && !withoutIds.includes(disabledId)) {
    withoutIds.push(disabledId);
  }
  return ok({ descriptor, requiredIds, withoutIds, changedIds, addedIds, sparseRoute });
}

class QueryRowFacade<
  R extends readonly Component[],
  W extends readonly Component[],
  O extends readonly Component[],
> implements QueryRow<R, W, O>
{
  entity = 0 as EntityHandle;
  private archetype: Archetype | undefined;

  constructor(private readonly world: WorldQueryAccess) {}

  bind(entity: EntityHandle, archetype: Archetype): this {
    this.entity = entity;
    this.archetype = archetype;
    return this;
  }

  has(component: R[number] | W[number] | O[number]): boolean {
    const id = componentId(component);
    return this.archetype !== undefined && archetypeHasComponent(this.archetype, id);
  }

  get<C extends R[number]>(component: C): ReadonlyRowShape<C>;
  get<C extends O[number]>(component: C): ReadonlyRowShape<C> | undefined;
  get(component: Component): Record<string, unknown> | undefined {
    if (!this.has(component)) {
      return undefined;
    }
    // Live row bound to its current archetype: read the columns directly,
    // without the Result carrier of the identity-addressed World.get.
    const owner = this.world[worldInternal];
    const records = owner.records;
    const slot = entityIndex(this.entity);
    if (
      records.isLive(slot, entityGeneration(this.entity)) &&
      owner.graph.archetypes[records.archetypeId[slot] as number] === this.archetype
    ) {
      const archetype = this.archetype as Archetype;
      return owner.readRow(archetype, component, records.tableRow[slot] ?? -1);
    }
    const result = owner.getQueryRow(this.entity, component);
    if (!result.ok) throw result.error;
    return result.value;
  }

  mut<C extends W[number]>(component: C): MutableRowShape<C> {
    const current = this.get(component);
    if (current === undefined) throw new Error(`Query row lacks ${component.name}.`);
    if (isRelationshipTarget(component)) {
      throw createRelationshipTargetReadonlyError(component.name, 'query row');
    }
    // Relationship sources must let the owner validate before recording
    // authored evidence. A stale/cyclic target therefore has zero mutation
    // side effects, while ordinary components retain the existing eager
    // `mut()` evidence semantics.
    const relationshipSource = relationshipRole(component)?.kind === 'source';
    if (!relationshipSource) {
      this.world[worldInternal].markComponentChanged(this.entity, componentId(component));
    }
    return new Proxy(current, {
      set: (target, property, value) => {
        if (typeof property !== 'string') return false;
        const result = this.world[worldInternal].setQueryRow(this.entity, component, {
          [property]: value,
        });
        if (!result.ok) throw result.error;
        (target as Record<string, unknown>)[property] = value;
        return true;
      },
    }) as MutableRowShape<C>;
  }
}

class QuerySpanFacade<R extends readonly Component[], W extends readonly Component[]>
  implements QuerySpan<R, W>
{
  constructor(
    private readonly world: WorldQueryAccess,
    private readonly table: Table,
    readonly rowStart: number,
    readonly length: number,
  ) {}

  get tableId(): number {
    return this.table.id;
  }

  /** Derived on demand: a changed-row span rarely needs its identity window. */
  get entities(): Readonly<Uint32Array> {
    return columnWindow(
      this.table.entities,
      this.rowStart,
      this.rowStart + this.length,
      undefined,
      this.rowStart === 0 && this.length === this.table.size,
    ) as Uint32Array;
  }

  get<C extends R[number]>(component: C): ReadonlyColumnShape<C> {
    return buildColumnShape(
      this.table,
      component,
      this.rowStart,
      this.length,
    ) as ReadonlyColumnShape<C>;
  }

  mut<C extends W[number]>(component: C): MutableColumnShape<C> {
    // A span exposes live column storage. Relationship source and target
    // columns must never obtain that raw write capability: source writes need
    // target-side maintenance and target writes are engine-owned projections.
    if (relationshipRole(component) !== undefined) {
      throw createRelationshipTargetReadonlyError(component.name, 'query span');
    }
    this.world[worldInternal].markComponentRangeChanged(
      this.table,
      componentId(component),
      this.rowStart,
      this.length,
    );
    return buildColumnShape(
      this.table,
      component,
      this.rowStart,
      this.length,
    ) as MutableColumnShape<C>;
  }
}

function buildColumnShape(
  table: Table,
  component: Component,
  rowStart: number,
  rowCount: number,
): Record<string, FieldView | ManagedColumnReader<string>> {
  const shape: Record<string, FieldView | ManagedColumnReader<string>> = {};
  const fields = table.storage.get(componentId(component))?.fields;
  if (fields === undefined) return shape;
  const definition = componentDefinition(component);
  const schema = componentSchema(component);
  const fullTable = rowStart === 0 && rowCount === table.size;
  for (let index = 0; index < definition.fieldNames.length; index++) {
    const fieldName = definition.fieldNames[index] as string;
    const column = fields.get(fieldName);
    if (column === undefined) continue;
    const fieldType = schema[fieldName];
    const plan = column.layout;
    const managed =
      plan.kind === 'string' ||
      plan.kind === 'unique' ||
      plan.kind === 'shared' ||
      plan.kind === 'asset' ||
      ((plan.kind === 'array' || plan.kind === 'fixed-array') && plan.reference === 'asset')
        ? fieldType
        : undefined;
    const start = rowStart * plan.arity;
    shape[fieldName] = columnWindow(
      column,
      start,
      start + rowCount * plan.arity,
      managed,
      fullTable,
    );
  }
  return shape;
}

/** Scan the chunks whose maxima exceed `since`; a row qualifies when every
 * predicate column reads a changed epoch in `(since, upper]`. */
function scanChangedChunks(
  entities: ArrayLike<number>,
  size: number,
  columns: ReadonlyArray<ArrayLike<number>>,
  width: number,
  chunks: ArrayLike<number> | undefined,
  since: number,
  upper: number,
  candidates: Uint32Array,
  count: number,
): number {
  for (let start = 0, chunk = 0; start < size; start += CHANGE_CHUNK, chunk++) {
    if (chunks !== undefined && (chunks[chunk] as number) <= since) continue;
    const end = Math.min(size, start + CHANGE_CHUNK);
    for (let row = start; row < end; row++) {
      let lane = 0;
      for (; lane < width; lane++) {
        const epoch = (columns[lane] as Float64Array)[row] as number;
        if (epoch <= since || epoch > upper) break;
      }
      if (lane === width) candidates[count++] = entities[row] as number;
    }
  }
  return count;
}

class ExecutableQuery<
  R extends readonly Component[],
  W extends readonly Component[],
  O extends readonly Component[],
> implements Query<R, W, O>
{
  protected active = false;
  private rowFacade: QueryRowFacade<R, W, O> | undefined;
  private spansResult: Result<Iterable<QuerySpan<R, W>>, QuerySpanUnavailableError> | undefined;
  private batchesResult:
    | Result<Iterable<QueryBatch<R, W, O>>, QueryBatchUnavailableError>
    | undefined;

  constructor(
    protected readonly world: WorldQueryAccess,
    protected readonly matches: QueryMatches,
  ) {}

  protected isTemporal(): boolean {
    return false;
  }

  protected collectChangedCandidates(_upper: number): number {
    return -1;
  }

  protected getChangedCandidates(): Uint32Array {
    return NO_CANDIDATES;
  }

  protected hasUnchangedInput(): boolean {
    return false;
  }

  protected hasFutureChangedInput(_upper: number): boolean {
    return false;
  }

  protected changeMatches(
    _entity: EntityHandle,
    _table: Table,
    _row: number,
    _upperBound: number,
  ): boolean {
    return true;
  }

  protected commitObserved(_observed: number): void {}

  [Symbol.iterator](): Iterator<QueryRow<R, W, O>> {
    return new ExecutableQuery.RowIterator(this);
  }

  [QUERY_ITERATING](): boolean {
    return this.active;
  }

  private borrowRow(entity: EntityHandle, archetype: Archetype): QueryRow<R, W, O> {
    let row = this.rowFacade;
    if (row === undefined) {
      row = new QueryRowFacade<R, W, O>(this.world);
      this.rowFacade = row;
    }
    return row.bind(entity, archetype);
  }

  private forEachSparse(
    owner: WorldInternal,
    structureEpoch: number,
    visit: (row: QueryRow<R, W, O>) => void,
  ): void {
    const matchedArchetypes = this.matches.matchedArchetypes;
    const archetypes = owner.graph.archetypes;
    for (let a = 0; a < matchedArchetypes.length; a++) {
      const archetype = archetypes[matchedArchetypes[a] ?? -1];
      if (archetype === undefined || archetype.size === 0) continue;
      const rows = archetype.rows;
      const entities = archetype.table.entities.view;
      for (let r = 0; r < archetype.size; r++) {
        if (owner.getStructureEpoch() !== structureEpoch)
          this.assertIterationReadable(structureEpoch);
        const entity = (entities[rows[r] ?? 0] ?? 0) as EntityHandle;
        visit(this.borrowRow(entity, archetype));
      }
    }
  }

  private forEachDense(
    owner: WorldInternal,
    structureEpoch: number,
    visit: (row: QueryRow<R, W, O>) => void,
  ): void {
    const matchedTables = this.matches.matchedTables;
    for (let t = 0; t < matchedTables.length; t++) {
      const table = matchedTables[t];
      if (table === undefined || table.size === 0) continue;
      const entities = table.entities.view;
      for (let r = 0; r < table.size; r++) {
        if (owner.getStructureEpoch() !== structureEpoch)
          this.assertIterationReadable(structureEpoch);
        const entity = (entities[r] ?? 0) as EntityHandle;
        const archetype = owner.getEntityArchetype(entity);
        if (archetype === undefined) continue;
        visit(this.borrowRow(entity, archetype));
      }
    }
  }

  forEach(visit: (row: QueryRow<R, W, O>) => void): void {
    const matches = this.matches;
    // A never-matched structural query has no rows to borrow. Refresh the
    // shared roster so a later spawn still enters the ordinary cursor path.
    if (!this.active && !matches.matchedTables.length && !matches.matchedArchetypes.length) {
      this.refreshMatches();
      if (!matches.matchedTables.length && !matches.matchedArchetypes.length) return;
    }
    const owner = this.world[worldInternal];
    this.beginIteration();
    const structureEpoch = owner.getStructureEpoch();
    try {
      this.refreshMatches();
      if (matches.compiled.sparseRoute) this.forEachSparse(owner, structureEpoch, visit);
      else this.forEachDense(owner, structureEpoch, visit);
      if (owner.getStructureEpoch() !== structureEpoch)
        this.assertIterationReadable(structureEpoch);
    } finally {
      this.endIteration(undefined);
    }
  }

  /** Shared observation state for row and span cursors. */
  private static readonly Iteration = class<
    R extends readonly Component[],
    W extends readonly Component[],
    O extends readonly Component[],
  > {
    protected readonly owner: WorldInternal;
    protected structureEpoch = 0;
    protected upperBound = 0;
    protected finished = false;

    constructor(protected readonly query: ExecutableQuery<R, W, O>) {
      this.owner = query.world[worldInternal];
    }

    protected start(): number {
      this.query.beginIteration();
      this.structureEpoch = this.owner.getStructureEpoch();
      this.upperBound = this.owner.getMutationEpoch();
      const changedCount = this.query.collectChangedCandidates(this.upperBound);
      if (changedCount < 0) this.query.refreshMatches();
      this.finished = false;
      return changedCount;
    }

    protected close(commit: boolean): void {
      if (this.finished) return;
      this.finished = true;
      this.query.endIteration(commit ? this.upperBound : undefined);
    }

    protected assertReadable(): void {
      try {
        this.query.assertIterationReadable(this.structureEpoch);
      } catch (cause) {
        this.close(false);
        throw cause;
      }
    }

    protected needsChangeRecheck(): boolean {
      return (
        this.owner.getMutationEpoch() !== this.upperBound &&
        this.query.hasFutureChangedInput(this.upperBound)
      );
    }
  };

  /** Single traversal and observation-commit cursor shared by forEach() and RowIterator. */
  protected static readonly RowIterator = class<
      R extends readonly Component[],
      W extends readonly Component[],
      O extends readonly Component[],
    >
    extends ExecutableQuery.Iteration<R, W, O>
    implements Iterator<QueryRow<R, W, O>>
  {
    private changedCount = -1;
    private changedIndex = 0;
    private row: QueryRowFacade<R, W, O> | undefined;
    private step: IteratorYieldResult<QueryRow<R, W, O>> | undefined;
    private archetypeIndex = 0;
    private tableIndex = 0;
    private rowIndex = 0;
    private advanceCallback: (() => IteratorResult<QueryRow<R, W, O>>) | undefined;
    private finishCallback: (() => IteratorResult<QueryRow<R, W, O>>) | undefined;
    constructor(query: ExecutableQuery<R, W, O>) {
      super(query);
      this.reset();
    }

    reset(): void {
      this.changedCount = this.start();
      this.changedIndex = this.rowIndex = 0;
      const unchanged = this.query.hasUnchangedInput();
      this.archetypeIndex = unchanged ? this.query.matches.matchedArchetypes.length : 0;
      this.tableIndex = unchanged ? this.query.matches.matchedTables.length : 0;
    }

    get next(): () => IteratorResult<QueryRow<R, W, O>> {
      this.advanceCallback ??= this.advance.bind(this);
      return this.advanceCallback;
    }

    get return(): () => IteratorResult<QueryRow<R, W, O>> {
      this.finishCallback ??= this.finish.bind(this);
      return this.finishCallback;
    }

    finish(): IteratorResult<QueryRow<R, W, O>> {
      this.close(false);
      return QUERY_DONE;
    }

    nextRow(): QueryRow<R, W, O> | undefined {
      if (this.finished) return undefined;
      if (this.query.isTemporal() || this.owner.getStructureEpoch() !== this.structureEpoch)
        this.assertReadable();
      if (this.changedCount >= 0) return this.nextChanged(this.changedCount);
      return this.query.matches.compiled.sparseRoute ? this.nextSparse() : this.nextDense();
    }

    private bindRow(entity: EntityHandle, archetype: Archetype): QueryRow<R, W, O> {
      let row = this.row;
      if (row === undefined) {
        row = new QueryRowFacade<R, W, O>(this.query.world);
        this.row = row;
      }
      return row.bind(entity, archetype);
    }

    private advance(): IteratorResult<QueryRow<R, W, O>> {
      const value = this.nextRow();
      if (value === undefined) return QUERY_DONE;
      let step = this.step;
      if (step === undefined) {
        step = { done: false, value };
        this.step = step;
      } else {
        step.value = value;
      }
      return step;
    }

    private nextChanged(changedCount: number): QueryRow<R, W, O> | undefined {
      const changed = this.query.getChangedCandidates();
      const recheck = this.needsChangeRecheck();
      while (this.changedIndex < changedCount) {
        const entity = changed[this.changedIndex++] as EntityHandle;
        const archetype = this.owner.getEntityArchetype(entity);
        if (archetype === undefined) continue;
        const records = this.owner.records;
        const tableRow = records.tableRow[entityIndex(entity)] ?? -1;
        if (
          recheck &&
          !this.query.changeMatches(entity, archetype.table, tableRow, this.upperBound)
        )
          continue;
        return this.bindRow(entity, archetype);
      }
      this.close(true);
      return undefined;
    }

    private nextDense(): QueryRow<R, W, O> | undefined {
      const matchedTables = this.query.matches.matchedTables;
      while (this.tableIndex < matchedTables.length) {
        const table = matchedTables[this.tableIndex];
        if (table === undefined || this.rowIndex >= table.size) {
          this.tableIndex += 1;
          this.rowIndex = 0;
          continue;
        }
        const currentTableRow = this.rowIndex++;
        const entity = (table.entities.view[currentTableRow] ?? 0) as EntityHandle;
        if (
          this.query.isTemporal() &&
          !this.query.changeMatches(entity, table, currentTableRow, this.upperBound)
        )
          continue;
        const recordArchetype = this.owner.getEntityArchetype(entity);
        if (recordArchetype === undefined) continue;
        return this.bindRow(entity, recordArchetype);
      }
      this.close(true);
      return undefined;
    }

    private nextSparse(): QueryRow<R, W, O> | undefined {
      const matchedArchetypes = this.query.matches.matchedArchetypes;
      while (this.archetypeIndex < matchedArchetypes.length) {
        const archetype = this.owner.graph.archetypes[matchedArchetypes[this.archetypeIndex] ?? -1];
        if (archetype === undefined || this.rowIndex >= archetype.size) {
          this.archetypeIndex += 1;
          this.rowIndex = 0;
          continue;
        }
        const currentArchetypeRow = this.rowIndex++;
        const currentTableRow = archetype.rows[currentArchetypeRow] ?? 0;
        const table = archetype.table;
        const entity = (table.entities.view[currentTableRow] ?? 0) as EntityHandle;
        if (
          this.query.isTemporal() &&
          !this.query.changeMatches(entity, table, currentTableRow, this.upperBound)
        )
          continue;
        return this.bindRow(entity, archetype);
      }
      this.close(true);
      return undefined;
    }
  };

  private matchingArchetype(entity: EntityHandle): Archetype | undefined {
    const archetype = this.world[worldInternal].getEntityArchetype(entity);
    return archetype !== undefined && this.archetypeMatches(archetype) ? archetype : undefined;
  }

  at(entity: EntityHandle): QueryRow<R, W, O> | undefined {
    const archetype = this.matchingArchetype(entity);
    return archetype === undefined
      ? undefined
      : new QueryRowFacade<R, W, O>(this.world).bind(entity, archetype);
  }

  forEachAt(entities: Iterable<EntityHandle>, visit: (row: QueryRow<R, W, O>) => void): void {
    let row: QueryRowFacade<R, W, O> | undefined;
    if (Array.isArray(entities)) {
      for (let index = 0; index < entities.length; index++) {
        const entity = entities[index] as EntityHandle;
        const archetype = this.matchingArchetype(entity);
        if (archetype === undefined) continue;
        row ??= new QueryRowFacade<R, W, O>(this.world);
        visit(row.bind(entity, archetype));
      }
      return;
    }
    for (const entity of entities) {
      const archetype = this.matchingArchetype(entity);
      if (archetype === undefined) continue;
      row ??= new QueryRowFacade<R, W, O>(this.world);
      visit(row.bind(entity, archetype));
    }
  }

  markObserved(): void {
    // A completed drain commits the mutation epoch captured when it began; with
    // no row visited in between that is the epoch at this call.
    this.beginIteration();
    this.endIteration(this.world[worldInternal].getMutationEpoch());
  }

  private static readonly SpanIterable = class<
    R extends readonly Component[],
    W extends readonly Component[],
    O extends readonly Component[],
  > implements Iterable<QuerySpan<R, W>>
  {
    constructor(private readonly query: ExecutableQuery<R, W, O>) {}

    [Symbol.iterator](): Iterator<QuerySpan<R, W>> {
      return new ExecutableQuery.SpanIterator(this.query);
    }
  };

  private static readonly SpanIterator = class<
      R extends readonly Component[],
      W extends readonly Component[],
      O extends readonly Component[],
    >
    extends ExecutableQuery.Iteration<R, W, O>
    implements Iterator<QuerySpan<R, W>>
  {
    private readonly changedCount: number;
    private tableIndex = 0;
    private changedIndex = 0;
    private advanceCallback: (() => IteratorResult<QuerySpan<R, W>>) | undefined;
    private finishCallback: (() => IteratorResult<QuerySpan<R, W>>) | undefined;

    constructor(query: ExecutableQuery<R, W, O>) {
      super(query);
      this.changedCount = this.start();
    }

    // Callbacks stay detached capabilities. The ordinary completion path does
    // not create an unused early-close callback or a separate close closure.
    get next(): () => IteratorResult<QuerySpan<R, W>> {
      this.advanceCallback ??= this.advance.bind(this);
      return this.advanceCallback;
    }

    get return(): () => IteratorResult<QuerySpan<R, W>> {
      this.finishCallback ??= this.finish.bind(this);
      return this.finishCallback;
    }

    private finish(): IteratorResult<QuerySpan<R, W>> {
      this.close(false);
      return QUERY_DONE;
    }

    private advance(): IteratorResult<QuerySpan<R, W>> {
      if (this.finished) return QUERY_DONE;
      this.assertReadable();
      if (this.changedCount >= 0) return this.nextChanged(this.changedCount);
      const matchedTables = this.query.matches.matchedTables;
      while (this.tableIndex < matchedTables.length) {
        const table = matchedTables[this.tableIndex++];
        if (table === undefined || table.size === 0) continue;
        return {
          done: false,
          value: new QuerySpanFacade<R, W>(this.query.world, table, 0, table.size),
        };
      }

      this.close(true);
      return QUERY_DONE;
    }

    private nextChanged(changedCount: number): IteratorResult<QuerySpan<R, W>> {
      const changed = this.query.getChangedCandidates();
      const recheck = this.needsChangeRecheck();
      while (this.changedIndex < changedCount) {
        const entity = changed[this.changedIndex++] as EntityHandle;
        const records = this.owner.records;
        const slot = entityIndex(entity);
        const archetype = this.owner.graph.archetypes[records.archetypeId[slot] ?? -1];
        const table = archetype?.table;
        const start = records.tableRow[slot] ?? -1;
        if (
          table === undefined ||
          (recheck && !this.query.changeMatches(entity, table, start, this.upperBound))
        )
          continue;
        let count = 1;
        while (this.changedIndex < changedCount) {
          const next = changed[this.changedIndex] as EntityHandle;
          const nextSlot = entityIndex(next);
          const nextArchetype = this.owner.graph.archetypes[records.archetypeId[nextSlot] ?? -1];
          const nextRow = records.tableRow[nextSlot] ?? -1;
          if (
            nextArchetype?.table !== table ||
            nextRow !== start + count ||
            (recheck && !this.query.changeMatches(next, table, nextRow, this.upperBound))
          )
            break;
          this.changedIndex++;
          count++;
        }
        return {
          done: false,
          value: new QuerySpanFacade<R, W>(this.query.world, table, start, count),
        };
      }
      this.close(true);
      return QUERY_DONE;
    }
  };

  spans(): Result<Iterable<QuerySpan<R, W>>, QuerySpanUnavailableError> {
    if (this.spansResult !== undefined) return this.spansResult;
    const reason = this.spanUnavailableReason();
    if (reason !== undefined) return err(createQuerySpanUnavailableError(reason));
    this.spansResult = ok(new ExecutableQuery.SpanIterable(this));
    return this.spansResult;
  }

  batches(): Result<Iterable<QueryBatch<R, W, O>>, QueryBatchUnavailableError> {
    if (this.batchesResult !== undefined) return this.batchesResult;
    const descriptor = this.matches.compiled.descriptor;
    if ((descriptor.write?.length ?? 0) > 0) {
      this.batchesResult = err(new QueryBatchUnavailableError('write-access'));
    } else if (this.isTemporal()) {
      this.batchesResult = err(new QueryBatchUnavailableError('temporal-filter'));
    } else {
      const lease: BatchLease = {
        structureEpoch: 0,
        active: false,
        generation: 0,
        assertReadable: () => this.assertIterationReadable(lease.structureEpoch, true),
      };
      const query = this;
      this.batchesResult = ok({
        [Symbol.iterator](): Iterator<QueryBatch<R, W, O>> {
          return new ExecutableQuery.BatchIterator(query, lease);
        },
      });
    }
    return this.batchesResult;
  }

  private static readonly BatchIterator = class<
    R extends readonly Component[],
    W extends readonly Component[],
    O extends readonly Component[],
  > implements Iterator<QueryBatch<R, W, O>>
  {
    private readonly owner: WorldInternal;
    private readonly descriptor: QueryDescriptor<R, W, O>;
    private readonly entries: readonly ArchetypeId[] | readonly Table[];
    private index = 0;
    private finished = false;
    private advanceCallback: (() => IteratorResult<QueryBatch<R, W, O>>) | undefined;
    private finishCallback: (() => IteratorResult<QueryBatch<R, W, O>>) | undefined;
    private readonly upper: number;

    constructor(
      private readonly query: ExecutableQuery<R, W, O>,
      private readonly lease: BatchLease,
    ) {
      const owner = query.world[worldInternal];
      const epoch = owner.getStructureEpoch();
      query.assertIterationReadable(epoch, true);
      query.beginIteration();
      lease.structureEpoch = epoch;
      lease.active = true;
      lease.generation++;
      this.owner = owner;
      this.upper = owner.getMutationEpoch();
      const compiled = query.matches.compiled;
      this.descriptor = compiled.descriptor as QueryDescriptor<R, W, O>;
      this.entries = compiled.sparseRoute
        ? query.matches.matchedArchetypes
        : query.matches.matchedTables;
    }

    get next(): () => IteratorResult<QueryBatch<R, W, O>> {
      this.advanceCallback ??= this.advance.bind(this);
      return this.advanceCallback;
    }

    get return(): () => IteratorResult<QueryBatch<R, W, O>> {
      this.finishCallback ??= this.finish.bind(this);
      return this.finishCallback;
    }

    private close(observed?: number): IteratorResult<QueryBatch<R, W, O>> {
      if (!this.finished) {
        this.finished = true;
        this.lease.active = false;
        this.query.endIteration(observed);
      }
      return QUERY_DONE;
    }

    private finish(): IteratorResult<QueryBatch<R, W, O>> {
      return this.close();
    }

    private advance(): IteratorResult<QueryBatch<R, W, O>> {
      if (this.finished) return QUERY_DONE;
      try {
        this.lease.assertReadable();
        if (this.index === 0) this.query.refreshMatches();
        while (this.index < this.entries.length) {
          const match = this.entries[this.index++];
          if (typeof match === 'number') {
            const arch = this.owner.graph.archetypes[match];
            if (arch === undefined || arch.size === 0) continue;
            this.lease.generation++;
            return {
              done: false,
              value: new IndexedBatch(
                arch.table,
                this.descriptor,
                this.lease,
                arch.rows,
                arch.size,
              ),
            };
          }
          if (match === undefined || match.size === 0) continue;
          this.lease.generation++;
          return {
            done: false,
            value: new RangeBatch(match, this.descriptor, this.lease, 0, match.size),
          };
        }
        return this.close(this.upper);
      } catch (cause) {
        this.close();
        throw cause;
      }
    }
  };

  [DERIVED_WRITER]<C extends W[number]>(
    component: C,
  ): Result<DerivedRangeWriter<R[number], C>, QuerySpanUnavailableError> {
    const reason = this.spanUnavailableReason();
    if (reason !== undefined) return err(createQuerySpanUnavailableError(reason));
    const descriptor = this.matches.compiled.descriptor;
    return ok(
      createDerivedRangeWriter<R[number], C>(
        this.world as unknown as import('../world').World,
        component,
        {
          tables: () => {
            this.refreshMatches();
            return this.matches.matchedTables;
          },
          readComponents: descriptor.read ?? [],
          writeComponents: descriptor.write ?? [],
        },
      ),
    );
  }

  private assertReadableChanges(): void {
    if (this.isTemporal()) {
      const error = this.worldReadError();
      if (error !== undefined) throw error;
    }
  }

  private worldReadError() {
    return this.world[worldInternal].isDerivedWriteActive()
      ? new DerivedWriteActiveError()
      : worldPoisonedError(this.world.execution);
  }

  private iterationError(epoch: number, strict = false) {
    const error = strict || this.isTemporal() ? this.worldReadError() : undefined;
    if (error !== undefined) return error;
    const current = this.world[worldInternal].getStructureEpoch();
    return current === epoch ? undefined : createQueryIterationInvalidatedError(epoch, current);
  }

  protected assertIterationReadable(epoch: number, strict = false): void {
    const error = this.iterationError(epoch, strict);
    if (error !== undefined) throw error;
  }

  protected endIteration(observed?: number): void {
    this.active = false;
    if (observed !== undefined) {
      this.assertReadableChanges();
      this.commitObserved(observed);
    }
  }

  protected beginIteration(): void {
    this.assertReadableChanges();
    if (this.active) throw new QueryIterationActiveError();
    this.active = true;
  }

  protected refreshMatches(): void {
    const graph = this.world[worldInternal].graph;
    // A World's storage rosters only append; membership changes mutate rows
    // within those same owners. Match each new owner once, on the route this
    // query consumes, and keep empty matches for later row repopulation. Every
    // query with the same descriptor content shares this monotonic roster.
    const matches = this.matches;
    if (matches.compiled.sparseRoute) {
      const matchedArchetypes = matches.matchedArchetypes;
      for (; matches.scannedStorageCount < graph.archetypes.length; matches.scannedStorageCount++) {
        const archetype = graph.archetypes[matches.scannedStorageCount];
        if (archetype !== undefined && this.archetypeMatches(archetype)) {
          matchedArchetypes.push(archetype.id);
        }
      }
    } else {
      const matchedTables = matches.matchedTables;
      for (; matches.scannedStorageCount < graph.tables.length; matches.scannedStorageCount++) {
        const table = graph.tables[matches.scannedStorageCount];
        if (table !== undefined && this.tableMatches(table)) matchedTables.push(table);
      }
    }
  }

  // Indexed loops: these run per candidate row on change-filtered iteration,
  // where for-of would allocate an array iterator per call when not inlined.
  private archetypeMatches(archetype: Archetype): boolean {
    const compiled = this.matches.compiled;
    const requiredIds = compiled.requiredIds;
    for (let index = 0; index < requiredIds.length; index++)
      if (!archetypeHasComponent(archetype, requiredIds[index] as ComponentId)) return false;
    const withoutIds = compiled.withoutIds;
    for (let index = 0; index < withoutIds.length; index++)
      if (archetypeHasComponent(archetype, withoutIds[index] as ComponentId)) return false;
    return true;
  }

  private tableMatches(table: Table): boolean {
    const compiled = this.matches.compiled;
    const requiredIds = compiled.requiredIds;
    for (let index = 0; index < requiredIds.length; index++)
      if (!table.storage.has(requiredIds[index] as ComponentId)) return false;
    const withoutIds = compiled.withoutIds;
    for (let index = 0; index < withoutIds.length; index++)
      if (table.storage.has(withoutIds[index] as ComponentId)) return false;
    return true;
  }

  private spanUnavailableReason(): QuerySpanUnavailableReason | undefined {
    const compiled = this.matches.compiled;
    if (compiled.sparseRoute) return 'sparse-component';
    const descriptor = compiled.descriptor;
    if ((descriptor.optional?.length ?? 0) > 0) return 'optional-data';
    // A writable relationship source would bypass the source owner (and its
    // materialized target/backpointer), while a target is an ECS-owned
    // projection. Keep read-only relationship inputs usable by Scene's
    // derived writer; only the descriptor's writable role is ineligible.
    const write = descriptor.write;
    if (write !== undefined) {
      for (let index = 0; index < write.length; index++) {
        if (relationshipRole(write[index] as Component) !== undefined) {
          return 'relationship-component';
        }
      }
    }
    return undefined;
  }
}

/**
 * Temporal (`changed` / `added`) query carrying its own observation cursor and
 * change-scan buffer. Structural queries skip these four fields completely.
 */
class TemporalQuery<
  R extends readonly Component[],
  W extends readonly Component[],
  O extends readonly Component[],
> extends ExecutableQuery<R, W, O> {
  private lastObservedEpoch = 0;
  private candidates: Uint32Array = NO_CANDIDATES;
  private candidateCount = 0;
  private probeColumns: Float64Array[] | undefined;
  private rowVisitor:
    | {
        reset(): void;
        nextRow(): QueryRow<R, W, O> | undefined;
        finish(): IteratorResult<QueryRow<R, W, O>>;
      }
    | undefined;

  /** Reuse RowIterator as the single temporal traversal, recheck, and observation authority. */
  override forEach(visit: (row: QueryRow<R, W, O>) => void): void {
    let cursor = this.rowVisitor;
    if (cursor === undefined) {
      cursor = new ExecutableQuery.RowIterator(this);
      this.rowVisitor = cursor;
    } else {
      cursor.reset();
    }
    try {
      for (let row = cursor.nextRow(); row !== undefined; row = cursor.nextRow()) visit(row);
    } finally {
      cursor.finish();
    }
  }

  protected override isTemporal(): boolean {
    return true;
  }

  protected override getChangedCandidates(): Uint32Array {
    return this.candidates;
  }

  protected override commitObserved(observed: number): void {
    this.lastObservedEpoch = observed;
  }

  protected override collectChangedCandidates(upper: number): number {
    const compiled = this.matches.compiled;
    const primary = compiled.changedIds[0] ?? compiled.addedIds[0];
    if (primary === undefined || compiled.sparseRoute) return -1;
    this.candidateCount = 0;
    if (this.hasUnchangedInput()) return 0;
    this.collectMatchedRows(upper);
    return this.candidateCount;
  }

  /**
   * Probe matched table rows. The primary changed column's chunk maxima skip
   * whole tables and 64-row chunks no write reached since the last observed
   * epoch; a chunk maximum never under-reports, so skipping is exact.
   */
  private collectMatchedRows(upper: number): void {
    this.refreshMatches();
    const matches = this.matches;
    const tables = matches.matchedTables;
    const changedIds = matches.compiled.changedIds;
    const addedIds = matches.compiled.addedIds;
    const since = this.lastObservedEpoch;
    let rows = 0;
    for (let index = 0; index < tables.length; index++) rows += (tables[index] as Table).size;
    if (this.candidates.length < rows)
      this.candidates = new Uint32Array(Math.max(64, rows, this.candidates.length * 2));
    let columns = this.probeColumns;
    if (columns === undefined) columns = this.probeColumns = [];
    const candidates = this.candidates;
    let count = 0;
    for (let index = 0; index < tables.length; index++) {
      const table = tables[index] as Table;
      const entities = table.entities.view;
      const size = table.size;
      // Dense table matches require each component in both temporal roles.
      let width = 0;
      let primary: TableComponentStorage | undefined;
      for (let id = 0; id < changedIds.length; id++) {
        const storage = table.storage.get(changedIds[id] as ComponentId) as TableComponentStorage;
        primary ??= storage;
        columns[width++] = storage.changed.epochs;
      }
      for (let id = 0; id < addedIds.length; id++)
        columns[width++] = (
          table.storage.get(addedIds[id] as ComponentId) as TableComponentStorage
        ).added;
      if (primary !== undefined && primary.changed.max <= since) continue;
      count = scanChangedChunks(
        entities,
        size,
        columns,
        width,
        primary?.changed.chunks,
        since,
        upper,
        candidates,
        count,
      );
    }
    this.candidateCount = count;
  }

  private hasChangedInputComparison(bound: number, greater: boolean): boolean {
    const epochs = this.world[worldInternal].componentMutationEpochs;
    const ids = this.matches.compiled.changedIds;
    for (let index = 0; index < ids.length; index++) {
      const epoch = epochs[ids[index] as ComponentId] ?? 0;
      if (greater ? epoch > bound : epoch <= bound) return true;
    }
    return false;
  }

  protected override hasUnchangedInput(): boolean {
    return this.hasChangedInputComparison(this.lastObservedEpoch, false);
  }

  /** Called after health/derived/structure fences. Added facts are unchanged
   * under that structure fence; unrelated value writes need no revalidation. */
  protected override hasFutureChangedInput(upper: number): boolean {
    return this.hasChangedInputComparison(upper, true);
  }

  /** Changed epoch of one input on a row: its table column, or its sparse tag set. */
  private changedEpoch(
    entity: EntityHandle,
    table: Table,
    row: number,
    componentId: ComponentId,
  ): number {
    const column = table.storage.get(componentId)?.changed;
    if (column !== undefined) return column.epochs[row] ?? 0;
    const owner = this.world[worldInternal];
    return readComponentChanged(owner.graph, owner.records, entityIndex(entity), componentId) ?? 0;
  }

  protected override changeMatches(
    entity: EntityHandle,
    table: Table,
    row: number,
    upperBound: number,
  ): boolean {
    const compiled = this.matches.compiled;
    const changedIds = compiled.changedIds;
    for (let index = 0; index < changedIds.length; index++) {
      const epoch = this.changedEpoch(entity, table, row, changedIds[index] as ComponentId);
      if (epoch <= this.lastObservedEpoch || epoch > upperBound) return false;
    }
    const addedIds = compiled.addedIds;
    for (let index = 0; index < addedIds.length; index++) {
      const componentId = addedIds[index] as ComponentId;
      const epoch =
        table.storage.get(componentId)?.added[row] ?? this.sparseAddedEpoch(componentId, entity);
      if (epoch <= this.lastObservedEpoch || epoch > upperBound) return false;
    }
    return true;
  }

  private sparseAddedEpoch(componentId: ComponentId, entity: EntityHandle): number {
    const set = this.world[worldInternal].graph.sparseTags.get(componentId);
    return set?.added[sparseTagIndex(set, entity)] ?? 0;
  }
}

function instantiateQuery<
  R extends readonly Component[],
  W extends readonly Component[],
  O extends readonly Component[],
>(world: WorldQueryAccess, matches: QueryMatches): ExecutableQuery<R, W, O> {
  const compiled = matches.compiled;
  return compiled.changedIds.length > 0 || compiled.addedIds.length > 0
    ? new TemporalQuery<R, W, O>(world, matches)
    : new ExecutableQuery<R, W, O>(world, matches);
}

/**
 * Compiled descriptor plus its append-only storage match roster. Matching is
 * purely structural, so every query of one World with the same descriptor
 * content shares one instance; cursors, change epochs and the iteration guard
 * remain per query. Per-frame `world.query(...)` calls therefore neither
 * recompile nor rescan the storage roster.
 */
class QueryMatches {
  readonly matchedArchetypes: ArchetypeId[] = [];
  readonly matchedTables: Table[] = [];
  scannedStorageCount = 0;
  constructor(
    readonly compiled: CompiledDescriptor<
      readonly Component[],
      readonly Component[],
      readonly Component[]
    >,
  ) {}
}

const sharedMatches = new WeakMap<WorldInternal, Map<number, QueryMatches[]>>();

// Allocation-free content key; equal hashes are confirmed by `sameDescriptor`.
function descriptorHash(descriptor: QueryDescriptor): number {
  let hash = 0x811c9dc5;
  for (let role = 0; role < DESCRIPTOR_ROLES.length; role++) {
    const components = descriptor[DESCRIPTOR_ROLES[role] as (typeof DESCRIPTOR_ROLES)[number]];
    hash = Math.imul(hash ^ (role + 1), 16777619);
    if (components === undefined) continue;
    for (let index = 0; index < components.length; index++) {
      const id = registeredComponentId(components[index] as Component);
      hash = Math.imul(hash ^ (id === undefined ? 0x7fffffff : id + 2), 16777619);
    }
  }
  return hash >>> 0;
}

function sameDescriptor(left: QueryDescriptor, right: QueryDescriptor): boolean {
  for (let role = 0; role < DESCRIPTOR_ROLES.length; role++) {
    const key = DESCRIPTOR_ROLES[role] as (typeof DESCRIPTOR_ROLES)[number];
    const a = left[key];
    const b = right[key];
    const length = a?.length ?? 0;
    if (length !== (b?.length ?? 0)) return false;
    for (let index = 0; index < length; index++)
      if ((a as readonly Component[])[index] !== (b as readonly Component[])[index]) return false;
  }
  return true;
}

export function createQuery<
  const R extends readonly Component[] = readonly [],
  const W extends readonly Component[] = readonly [],
  const O extends readonly Component[] = readonly [],
>(
  world: WorldQueryAccess,
  descriptor: QueryDescriptor<R, W, O>,
): Result<Query<R, W, O>, QueryCreationError> {
  const owner = world[worldInternal];
  let byHash = sharedMatches.get(owner);
  if (byHash === undefined) {
    byHash = new Map();
    sharedMatches.set(owner, byHash);
  }
  const hash = descriptorHash(descriptor);
  const bucket = byHash.get(hash);
  if (bucket !== undefined) {
    for (let index = 0; index < bucket.length; index++) {
      const candidate = bucket[index] as QueryMatches;
      if (sameDescriptor(candidate.compiled.descriptor, descriptor))
        return ok(instantiateQuery<R, W, O>(world, candidate));
    }
  }
  const compiled = compileDescriptor(descriptor);
  if (!compiled.ok) return compiled;
  const matches = new QueryMatches(compiled.value);
  if (bucket === undefined) byHash.set(hash, [matches]);
  else bucket.push(matches);
  return ok(instantiateQuery<R, W, O>(world, matches));
}
