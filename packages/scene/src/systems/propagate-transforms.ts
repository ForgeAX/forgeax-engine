import {
  Disabled,
  defineSystem,
  defineSystemSet,
  type EcsError,
  ENTITY_NULL_RAW,
  type EntityHandle,
  FixedUpdate,
  type Query,
  type System,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import {
  createEntityLookup,
  type DerivedColumnBinding,
  type DerivedRangeCursor,
  type DerivedRangeWriter,
  type EntityLookup,
  getDerivedWriter,
} from '@forgeax/engine-ecs/internal';
import { type RemovedComponentsCursor, worldRead } from '@forgeax/engine-ecs/world-read';
import { err, ok, type Result } from '@forgeax/engine-types';
import { ChildOf, Children } from '../components/children';
import { GlobalTransform, Transform, TransformTreeChanged } from '../components/transform';
import { SceneError } from '../errors';
import { publishPresentationTransforms, registerTransformInterpolation } from '../presentation';

export const TransformSet = defineSystemSet({ name: 'transform' });
export const TransformFixedSet = defineSystemSet({ name: 'transform-fixed' });

/**
 * Optional, test-owned counters for the parent-first executor. The counters
 * are disabled unless a caller brackets a run with begin/end; production
 * propagation therefore pays only one predictable branch per instrumented
 * event. They are deliberately not a second execution state or a public
 * dirty/cache contract.
 */
export interface TransformPropagationTrace {
  hierarchyRootInvocations: number;
  hierarchyRootCursorReuses: number;
  hierarchyRootCursorAllocations: number;
  hierarchyEntityLookups: number;
  hierarchyRowsEvaluated: number;
  hierarchyEdgesVisited: number;
  hierarchyPublishedRows: number;
  hierarchyPublishedRuns: number;
  hierarchyResidualParentProbes: number;
  flatStructuralRootRows: number;
}

let propagationTrace: TransformPropagationTrace | undefined;

function emptyPropagationTrace(): TransformPropagationTrace {
  return {
    hierarchyRootInvocations: 0,
    hierarchyRootCursorReuses: 0,
    hierarchyRootCursorAllocations: 0,
    hierarchyEntityLookups: 0,
    hierarchyRowsEvaluated: 0,
    hierarchyEdgesVisited: 0,
    hierarchyPublishedRows: 0,
    hierarchyPublishedRuns: 0,
    hierarchyResidualParentProbes: 0,
    flatStructuralRootRows: 0,
  };
}

export function beginTransformPropagationTrace(): void {
  propagationTrace = emptyPropagationTrace();
}

export function endTransformPropagationTrace(): TransformPropagationTrace {
  const trace = propagationTrace;
  propagationTrace = undefined;
  return trace ?? emptyPropagationTrace();
}

function growTypedArray<T extends Float64Array | Int32Array | Uint8Array>(
  Ctor: { new (length: number): T },
  prev: T,
  capacity: number,
): T {
  const next = new Ctor(capacity);
  next.set(prev);
  return next;
}

// Grow the walk stamps to cover `slot` and mark it with this walk.
function stampWalk(scratch: Scratch, slot: number, walkId: number): void {
  if (slot >= scratch.walkStamp.length) {
    scratch.walkStamp = growTypedArray(
      Int32Array,
      scratch.walkStamp,
      Math.max(slot + 1, scratch.walkStamp.length * 2),
    );
  }
  scratch.walkStamp[slot] = walkId;
}

function countPropagation(name: keyof TransformPropagationTrace, amount = 1): void {
  const trace = propagationTrace;
  if (trace !== undefined) trace[name] += amount;
}

/**
 * Parent-first visit order of the last dense run. A later dense run over the
 * same roots and the same structure epoch replays it instead of walking.
 */
class VisitOrder {
  // Each row names its binding, row within that binding, and parent visit.
  // Roots come first. Their negative binding numbers select the flat writer.
  rows: Int32Array;
  readonly roots: Float64Array;
  changed: Uint8Array;
  count: number;

  constructor(
    readonly structure: number,
    roots: Float64Array,
    rootRowLength: number,
    members: number,
  ) {
    this.count = rootRowLength / 3;
    this.roots = new Float64Array(this.count);
    const capacity = Math.max(this.count, members);
    this.rows = new Int32Array(capacity * 3);
    this.changed = new Uint8Array(capacity);
    for (let at = 0; at < this.count; at++) {
      const base = at * 3;
      this.roots[at] = roots[base] as number;
      this.rows[base] = -1 - (roots[base + 1] as number);
      this.rows[base + 1] = roots[base + 2] as number;
      this.rows[base + 2] = -1;
    }
  }

  matches(structure: number, roots: Float64Array, rootRowLength: number): boolean {
    if (structure !== this.structure || rootRowLength !== this.roots.length * 3) return false;
    for (let at = 0; at < this.roots.length; at++) {
      const base = at * 3;
      if (
        this.roots[at] !== roots[base] ||
        this.rows[base] !== -1 - (roots[base + 1] as number) ||
        this.rows[base + 1] !== roots[base + 2]
      )
        return false;
    }
    return true;
  }

  append(binding: number, row: number, parent: number): number {
    const at = this.count++;
    // The query count normally covers the complete forest, including its roots.
    if (at === this.changed.length) {
      const capacity = Math.max(1, at * 2);
      this.rows = growTypedArray(Int32Array, this.rows, capacity * 3);
      this.changed = new Uint8Array(capacity);
    }
    const base = at * 3;
    this.rows[base] = binding;
    this.rows[base + 1] = row;
    this.rows[base + 2] = parent;
    return at;
  }
}

interface Scratch {
  world: World;
  /** DFS stack: entity, binding (hierarchy index, or -1 - index for a root's flat binding), row, changed. */
  hierarchyStackEntities: Float64Array;
  hierarchyStackBindings: Int32Array;
  hierarchyStackRows: Int32Array;
  hierarchyStackChanged: Uint8Array;
  hierarchyStackOrder: Int32Array;
  hierarchyChildCursor: DerivedRangeCursor;
  hierarchyTouched: number[];
  flatCursor: DerivedRangeCursor;
  flatTouched: number[];
  seeds: EntityHandle[];
  /** Entity slots that lost their ChildOf this run; their world no longer follows a parent. */
  detachedFlags: Uint8Array;
  detachedSlots: number[];
  roots: EntityHandle[];
  /** (entity, bindingIndex, row) of each root written this run. */
  rootRows: Float64Array;
  rootRowCount: number;
  /** Whether each entry in `rootRows` changed this run, indexed by root slot. */
  rootChanged: Uint8Array;
  /** Mutation epoch when the previous run finished; later epochs are "changed". */
  lastRun: number;
  /** TransformTreeChanged and ChildOf.parent by entity. */
  treeLookup: EntityLookup;
  /** Block words and first index of the Children array `readChildren` located. */
  childrenWords: Uint32Array;
  childrenBase: number;
  /** Children.entities and GlobalTransform by entity. */
  childrenLookup: EntityLookup;
  markOrphans: RemovedComponentsCursor;
  removedTransforms: RemovedComponentsCursor;
  removedGlobals: RemovedComponentsCursor;
  removedDisabled: RemovedComponentsCursor;
  reenabled: EntityHandle[];
  reenabledEpoch: number;
  reenabledNext: number;
  /** Last walk that flagged each slot; a walk meeting its own stamp has cycled. */
  walkStamp: Int32Array;
  walkId: number;
  /** Rows cut from a broken or cyclic edge, re-derived as local roots. */
  fallbackRoots: EntityHandle[];
  cutMembers: EntityHandle[];
  walkError: SceneError | undefined;
  syncOrphans: RemovedComponentsCursor;
  dirtyTransforms?: Query<readonly []>;
  dirtyParents?: Query<readonly []>;
  addedGlobals?: Query<readonly []>;
  /** GlobalTransform writes from outside this owner; their rows are re-derived. */
  dirtyGlobals?: Query<readonly []>;
  editedGlobals: EntityHandle[];
  dirtyRoots?: Query<readonly []>;
  /** Every parentless entity that lists children, flagged or not. */
  allRoots?: Query<readonly []>;
  /** Entities whose Transform or GlobalTransform was removed since the previous run. */
  lostPairs: EntityHandle[];
  transformSpans: (SpanItem | undefined)[];
  transformSpanCount: number;
  /** Tables holding a hierarchy member, for the dense check. */
  treeTables: Int32Array;
  treeTableCount: number;
  /** Hierarchy rows counted by the last dense check; 0 when unknown. */
  treeRows: number;
  parentSpans: (SpanItem | undefined)[];
  parentSpanCount: number;
  addedSpans: (SpanItem | undefined)[];
  addedSpanCount: number;
  /** This run flagged only the roots; every listed child is entered. */
  dense: boolean;
  order: VisitOrder | undefined;
  /** Structure epoch seen by the previous dense check. */
  lastStructure: number;
  /** A hierarchy error was reported; the cheap replay path could hide its repeats. */
  broken: boolean;
  hierarchyQuery?: HierarchyQuery;
  transformQuery?: TransformQuery;
  hierarchyWriter?: HierarchyWriter;
  transformWriter?: TransformWriter;
  missingGlobalQuery?: MissingGlobalQuery;
  missingTransformQuery?: MissingTransformQuery;
}

type HierarchyQuery = Query<
  readonly [typeof Transform, typeof ChildOf],
  readonly [typeof GlobalTransform]
>;
type TransformQuery = Query<readonly [typeof Transform], readonly [typeof GlobalTransform]>;
type HierarchyWriter = DerivedRangeWriter<
  typeof Transform | typeof ChildOf,
  typeof GlobalTransform
>;
type TransformWriter = DerivedRangeWriter<typeof Transform, typeof GlobalTransform>;
type HierarchyBinding = DerivedColumnBinding<
  typeof Transform | typeof ChildOf,
  typeof GlobalTransform
>;
type TransformBinding = DerivedColumnBinding<typeof Transform, typeof GlobalTransform>;
type MissingGlobalQuery = Query<readonly [], readonly [], readonly []>;
type MissingTransformQuery = Query<readonly [], readonly [], readonly []>;

interface RegistrationLease {
  refs: number;
  releasePresentation: () => void;
}

const SCRATCH = new WeakMap<World, Scratch>();
const REGISTRATION_LEASES = new WeakMap<World, RegistrationLease>();
const EMPTY_F64 = new Float64Array(0);
const EMPTY_I32 = new Int32Array(0);
const EMPTY_U8 = new Uint8Array(0);

function pairError<T = void>(entity: EntityHandle, expected: string): Result<T, SceneError> {
  return err(
    new SceneError({
      code: 'hierarchy-broken',
      expected,
      hint: 'attach both Transform and GlobalTransform at scene authoring or import time, then retry propagation',
      detail: { entity, parent: entity },
    }),
  );
}

function queriesReady(scratch: Scratch): boolean {
  return (
    scratch.hierarchyQuery !== undefined &&
    scratch.transformQuery !== undefined &&
    scratch.hierarchyWriter !== undefined &&
    scratch.transformWriter !== undefined &&
    scratch.missingGlobalQuery !== undefined &&
    scratch.missingTransformQuery !== undefined
  );
}

function ensureQueries(world: World, scratch: Scratch): Result<void, SceneError> {
  if (queriesReady(scratch)) return ok(undefined);
  scratch.dirtyTransforms ??= world.query({ changed: [Transform] }).unwrap();
  scratch.dirtyParents ??= world.query({ changed: [ChildOf] }).unwrap();
  scratch.addedGlobals ??= world.query({ added: [GlobalTransform] }).unwrap();
  scratch.dirtyGlobals ??= world.query({ changed: [GlobalTransform] }).unwrap();
  scratch.dirtyRoots ??= world
    .query({ with: [Children], without: [ChildOf], changed: [TransformTreeChanged] })
    .unwrap();
  scratch.allRoots ??= world.query({ with: [Children], without: [ChildOf] }).unwrap();
  const hierarchy = world.query({
    read: [Transform, ChildOf],
    write: [GlobalTransform],
  });
  const transform = world.query({
    read: [Transform],
    write: [GlobalTransform],
  });
  const missingGlobal = world.query({
    with: [Transform],
    without: [GlobalTransform],
  });
  const missingTransform = world.query({
    with: [GlobalTransform],
    without: [Transform],
  });
  if (!hierarchy.ok || !transform.ok || !missingGlobal.ok || !missingTransform.ok) {
    return pairError(0 as EntityHandle, 'valid Transform and GlobalTransform pair queries');
  }
  const hierarchyWriter = getDerivedWriter(hierarchy.value, GlobalTransform);
  const transformWriter = getDerivedWriter(transform.value, GlobalTransform);
  if (!hierarchyWriter.ok || !transformWriter.ok) {
    return pairError(0 as EntityHandle, 'dense Transform and ChildOf derived bindings');
  }
  scratch.hierarchyQuery = hierarchy.value as HierarchyQuery;
  scratch.transformQuery = transform.value as TransformQuery;
  scratch.hierarchyWriter = hierarchyWriter.value as HierarchyWriter;
  scratch.transformWriter = transformWriter.value as TransformWriter;
  scratch.missingGlobalQuery = missingGlobal.value as MissingGlobalQuery;
  scratch.missingTransformQuery = missingTransform.value as MissingTransformQuery;
  return ok(undefined);
}

function firstMatchingEntity(query: MissingGlobalQuery): EntityHandle | undefined {
  let first: EntityHandle | undefined;
  query.forEach((row) => {
    if (first === undefined) first = row.entity;
  });
  return first;
}

function validateTransformPairs(world: World, scratch: Scratch): Result<void, SceneError> {
  const queryResult = ensureQueries(world, scratch);
  if (!queryResult.ok) return queryResult;
  const { missingGlobalQuery, missingTransformQuery } = scratch;
  if (missingGlobalQuery === undefined || missingTransformQuery === undefined) {
    return pairError(0 as EntityHandle, 'valid Transform and GlobalTransform pair queries');
  }
  const noGlobal = firstMatchingEntity(missingGlobalQuery);
  if (noGlobal !== undefined)
    return pairError(noGlobal, 'each Transform entity to carry a GlobalTransform pair');
  const noTransform = firstMatchingEntity(missingTransformQuery);
  if (noTransform !== undefined)
    return pairError(noTransform, 'each GlobalTransform entity to carry a Transform pair');
  return ok(undefined);
}

function scratchFor(world: World): Scratch {
  const existing = SCRATCH.get(world);
  if (existing !== undefined) return existing;
  const created: Scratch = {
    world,
    hierarchyStackEntities: new Float64Array(64),
    hierarchyStackBindings: new Int32Array(64),
    hierarchyStackRows: new Int32Array(64),
    hierarchyStackChanged: new Uint8Array(64),
    hierarchyStackOrder: new Int32Array(64),
    hierarchyChildCursor: { bindingIndex: -1, row: -1 },
    hierarchyTouched: [],
    flatCursor: { bindingIndex: -1, row: -1 },
    flatTouched: [],
    seeds: [],
    detachedFlags: new Uint8Array(1024),
    detachedSlots: [],
    roots: [],
    rootRows: EMPTY_F64,
    rootRowCount: 0,
    rootChanged: EMPTY_U8,
    lastRun: 0,
    treeLookup: createEntityLookup(
      world,
      [TransformTreeChanged, ChildOf, Children, Transform, GlobalTransform, Disabled],
      [[1, 'parent']],
    ),
    childrenWords: new Uint32Array(0),
    childrenBase: 0,
    childrenLookup: createEntityLookup(world, [Children, GlobalTransform], [[0, 'entities']]),
    editedGlobals: [],
    lostPairs: [],
    transformSpans: [],
    transformSpanCount: 0,
    treeTables: EMPTY_I32,
    treeTableCount: 0,
    treeRows: 0,
    parentSpans: [],
    parentSpanCount: 0,
    addedSpans: [],
    addedSpanCount: 0,
    dense: false,
    order: undefined,
    lastStructure: -1,
    broken: false,
    markOrphans: { value: 0 },
    removedTransforms: { value: 0 },
    removedGlobals: { value: 0 },
    removedDisabled: { value: 0 },
    reenabled: [],
    reenabledEpoch: 0,
    reenabledNext: 0,
    walkStamp: new Int32Array(1024),
    walkId: 0,
    fallbackRoots: [],
    cutMembers: [],
    walkError: undefined,
    syncOrphans: { value: 0 },
  };
  SCRATCH.set(world, created);
  return created;
}

function composeFlatColumns(
  positions: ArrayLike<number>,
  rotations: ArrayLike<number>,
  scales: ArrayLike<number>,
  worlds: Float32Array,
  count: number,
  worldBase: number,
  sourceRow = 0,
): void {
  for (let row = 0; row < count; row += 1) {
    const position = (sourceRow + row) * 3;
    const rotation = (sourceRow + row) * 4;
    const world = (worldBase + row) * 16;
    const x = rotations[rotation] ?? 0;
    const y = rotations[rotation + 1] ?? 0;
    const z = rotations[rotation + 2] ?? 0;
    const w = rotations[rotation + 3] ?? 1;
    const sx = scales[position] ?? 1;
    const sy = scales[position + 1] ?? 1;
    const sz = scales[position + 2] ?? 1;
    if (x === 0 && y === 0 && z === 0 && (w === 1 || w === -1)) {
      worlds[world] = sx;
      worlds[world + 1] = 0;
      worlds[world + 2] = 0;
      worlds[world + 3] = 0;
      worlds[world + 4] = 0;
      worlds[world + 5] = sy;
      worlds[world + 6] = 0;
      worlds[world + 7] = 0;
      worlds[world + 8] = 0;
      worlds[world + 9] = 0;
      worlds[world + 10] = sz;
      worlds[world + 11] = 0;
      worlds[world + 12] = positions[position] ?? 0;
      worlds[world + 13] = positions[position + 1] ?? 0;
      worlds[world + 14] = positions[position + 2] ?? 0;
      worlds[world + 15] = 1;
      continue;
    }
    const x2 = x + x;
    const y2 = y + y;
    const z2 = z + z;
    const xx = x * x2;
    const xy = x * y2;
    const xz = x * z2;
    const yy = y * y2;
    const yz = y * z2;
    const zz = z * z2;
    const wx = w * x2;
    const wy = w * y2;
    const wz = w * z2;

    worlds[world] = (1 - (yy + zz)) * sx;
    worlds[world + 1] = (xy + wz) * sx;
    worlds[world + 2] = (xz - wy) * sx;
    worlds[world + 3] = 0;
    worlds[world + 4] = (xy - wz) * sy;
    worlds[world + 5] = (1 - (xx + zz)) * sy;
    worlds[world + 6] = (yz + wx) * sy;
    worlds[world + 7] = 0;
    worlds[world + 8] = (xz + wy) * sz;
    worlds[world + 9] = (yz - wx) * sz;
    worlds[world + 10] = (1 - (xx + yy)) * sz;
    worlds[world + 11] = 0;
    worlds[world + 12] = positions[position] ?? 0;
    worlds[world + 13] = positions[position + 1] ?? 0;
    worlds[world + 14] = positions[position + 2] ?? 0;
    worlds[world + 15] = 1;
  }
}

function composeFlatRange(
  binding: TransformBinding,
  base: number,
  start: number,
  count: number,
  context: unknown,
): void {
  const local = context as TransformColumnShape;
  const row = base + start;
  composeFlatColumns(local.pos, local.quat, local.scale, worldColumn(binding), count, row, row);
}

interface TransformColumnShape {
  readonly pos: ArrayLike<number>;
  readonly quat: ArrayLike<number>;
  readonly scale: ArrayLike<number>;
}

interface OutputColumnShape {
  readonly world: Float32Array;
}

function transformColumns(binding: TransformBinding | HierarchyBinding): TransformColumnShape {
  return binding.read as unknown as TransformColumnShape;
}

function worldColumn(binding: TransformBinding | HierarchyBinding): Float32Array {
  return (binding.write as unknown as OutputColumnShape).world;
}

function hierarchyError(
  code: 'hierarchy-broken' | 'hierarchy-cycle',
  entity: EntityHandle,
  parent: EntityHandle,
  expected: string,
  hint: string,
): SceneError {
  return new SceneError({ code, expected, hint, detail: { entity, parent } });
}

function countHierarchyEvaluation(local: TransformColumnShape): void {
  if (propagationTrace !== undefined && 'parent' in local)
    propagationTrace.hierarchyRowsEvaluated++;
}

function worldRowEquals(
  worlds: Float32Array,
  o: number,
  m0: number,
  m1: number,
  m2: number,
  m4: number,
  m5: number,
  m6: number,
  m8: number,
  m9: number,
  m10: number,
  m12: number,
  m13: number,
  m14: number,
): boolean {
  return (
    worlds[o] === Math.fround(m0) &&
    worlds[o + 1] === Math.fround(m1) &&
    worlds[o + 2] === Math.fround(m2) &&
    worlds[o + 3] === 0 &&
    worlds[o + 4] === Math.fround(m4) &&
    worlds[o + 5] === Math.fround(m5) &&
    worlds[o + 6] === Math.fround(m6) &&
    worlds[o + 7] === 0 &&
    worlds[o + 8] === Math.fround(m8) &&
    worlds[o + 9] === Math.fround(m9) &&
    worlds[o + 10] === Math.fround(m10) &&
    worlds[o + 11] === 0 &&
    worlds[o + 12] === Math.fround(m12) &&
    worlds[o + 13] === Math.fround(m13) &&
    worlds[o + 14] === Math.fround(m14) &&
    worlds[o + 15] === 1
  );
}

function pushPair(out: number[], count: number, bindingIndex: number, row: number): number {
  if (count + 1 < out.length) {
    out[count] = bindingIndex;
    out[count + 1] = row;
  } else if (count < out.length) {
    out[count] = bindingIndex;
    out.push(row);
  } else {
    out.push(bindingIndex, row);
  }
  return count + 2;
}

function pushRootRow(
  scratch: Scratch,
  entity: EntityHandle,
  bindingIndex: number,
  row: number,
  changed: boolean,
): void {
  const base = scratch.rootRowCount;
  if (base + 3 > scratch.rootRows.length) {
    scratch.rootRows = growTypedArray(
      Float64Array,
      scratch.rootRows,
      scratch.rootRows.length === 0 ? 12 : Math.max(base + 3, scratch.rootRows.length * 2),
    );
  }
  const rootIndex = base / 3;
  if (rootIndex >= scratch.rootChanged.length) {
    scratch.rootChanged = growTypedArray(
      Uint8Array,
      scratch.rootChanged,
      scratch.rootChanged.length === 0
        ? 4
        : Math.max(rootIndex + 1, scratch.rootChanged.length * 2),
    );
  }
  scratch.rootRows[base] = entity;
  scratch.rootRows[base + 1] = bindingIndex;
  scratch.rootRows[base + 2] = row;
  scratch.rootChanged[rootIndex] = Number(changed);
  scratch.rootRowCount = base + 3;
}

function reserveRootRows(scratch: Scratch, rootCount: number): void {
  if (scratch.rootChanged.length > 64 && rootCount * 4 < scratch.rootChanged.length) {
    scratch.rootRows = rootCount === 0 ? EMPTY_F64 : new Float64Array(rootCount * 3);
    scratch.rootChanged = rootCount === 0 ? EMPTY_U8 : new Uint8Array(rootCount);
    return;
  }
  if (rootCount === 0) return;
  if (rootCount * 3 > scratch.rootRows.length) {
    scratch.rootRows = growTypedArray(
      Float64Array,
      scratch.rootRows,
      scratch.rootRows.length === 0
        ? rootCount * 3
        : Math.max(rootCount * 3, scratch.rootRows.length * 2),
    );
  }
  if (rootCount > scratch.rootChanged.length) {
    scratch.rootChanged = growTypedArray(
      Uint8Array,
      scratch.rootChanged,
      scratch.rootChanged.length === 0
        ? rootCount
        : Math.max(rootCount, scratch.rootChanged.length * 2),
    );
  }
}

function composeBindingRow(
  binding: TransformBinding | HierarchyBinding,
  row: number,
  parentWorld: Float32Array | undefined,
  parentRow: number,
  touched: number[],
  touchedCount: number,
  bindingIndex: number,
  compareExisting = false,
): number {
  // Hierarchy bindings carry the parent column; flat structural-root repair
  // uses the same numeric kernel but is intentionally counted separately.
  const local = transformColumns(binding);
  countHierarchyEvaluation(local);
  const positions = local.pos;
  const rotations = local.quat;
  const scales = local.scale;
  const worlds = worldColumn(binding);
  if (parentWorld === undefined && !compareExisting) {
    composeFlatColumns(positions, rotations, scales, worlds, 1, row, row);
    return pushPair(touched, touchedCount, bindingIndex, row);
  }
  // Round intermediate local matrix entries via Math.fround (matching the
  // matrix path's Float32 local buffer); positions already come from Float32Array.
  const position = row * 3;
  const rotation = row * 4;
  const x = rotations[rotation] as number;
  const y = rotations[rotation + 1] as number;
  const z = rotations[rotation + 2] as number;
  const w = rotations[rotation + 3] as number;
  const sx = scales[position] as number;
  const sy = scales[position + 1] as number;
  const sz = scales[position + 2] as number;
  const b30 = positions[position] as number;
  const b31 = positions[position + 1] as number;
  const b32 = positions[position + 2] as number;
  let m0: number;
  let m1: number;
  let m2: number;
  let m4: number;
  let m5: number;
  let m6: number;
  let m8: number;
  let m9: number;
  let m10: number;
  let m12: number;
  let m13: number;
  let m14: number;
  if (x === 0 && y === 0 && z === 0 && (w === 1 || w === -1)) {
    if (parentWorld !== undefined) {
      const p = parentRow * 16;
      const a00 = parentWorld[p] as number;
      const a01 = parentWorld[p + 1] as number;
      const a02 = parentWorld[p + 2] as number;
      const a10 = parentWorld[p + 4] as number;
      const a11 = parentWorld[p + 5] as number;
      const a12 = parentWorld[p + 6] as number;
      const a20 = parentWorld[p + 8] as number;
      const a21 = parentWorld[p + 9] as number;
      const a22 = parentWorld[p + 10] as number;
      if (sx === 1 && sy === 1 && sz === 1) {
        m0 = a00;
        m1 = a01;
        m2 = a02;
        m4 = a10;
        m5 = a11;
        m6 = a12;
        m8 = a20;
        m9 = a21;
        m10 = a22;
      } else {
        m0 = a00 * sx;
        m1 = a01 * sx;
        m2 = a02 * sx;
        m4 = a10 * sy;
        m5 = a11 * sy;
        m6 = a12 * sy;
        m8 = a20 * sz;
        m9 = a21 * sz;
        m10 = a22 * sz;
      }
      m12 = a00 * b30 + a10 * b31 + a20 * b32 + (parentWorld[p + 12] as number);
      m13 = a01 * b30 + a11 * b31 + a21 * b32 + (parentWorld[p + 13] as number);
      m14 = a02 * b30 + a12 * b31 + a22 * b32 + (parentWorld[p + 14] as number);
    } else {
      m0 = sx;
      m1 = 0;
      m2 = 0;
      m4 = 0;
      m5 = sy;
      m6 = 0;
      m8 = 0;
      m9 = 0;
      m10 = sz;
      m12 = b30;
      m13 = b31;
      m14 = b32;
    }
  } else {
    const x2 = x + x;
    const y2 = y + y;
    const z2 = z + z;
    const xx = x * x2;
    const xy = x * y2;
    const xz = x * z2;
    const yy = y * y2;
    const yz = y * z2;
    const zz = z * z2;
    const wx = w * x2;
    const wy = w * y2;
    const wz = w * z2;
    const b00 = Math.fround((1 - (yy + zz)) * sx);
    const b01 = Math.fround((xy + wz) * sx);
    const b02 = Math.fround((xz - wy) * sx);
    const b10 = Math.fround((xy - wz) * sy);
    const b11 = Math.fround((1 - (xx + zz)) * sy);
    const b12 = Math.fround((yz + wx) * sy);
    const b20 = Math.fround((xz + wy) * sz);
    const b21 = Math.fround((yz - wx) * sz);
    const b22 = Math.fround((1 - (xx + yy)) * sz);
    if (parentWorld !== undefined) {
      // Global = Parent * Local for affine matrices (last column 0, 0, 0, 1),
      // column-major, in mat4.multiply's term order.
      const p = parentRow * 16;
      const a00 = parentWorld[p] as number;
      const a01 = parentWorld[p + 1] as number;
      const a02 = parentWorld[p + 2] as number;
      const a10 = parentWorld[p + 4] as number;
      const a11 = parentWorld[p + 5] as number;
      const a12 = parentWorld[p + 6] as number;
      const a20 = parentWorld[p + 8] as number;
      const a21 = parentWorld[p + 9] as number;
      const a22 = parentWorld[p + 10] as number;
      const a30 = parentWorld[p + 12] as number;
      const a31 = parentWorld[p + 13] as number;
      const a32 = parentWorld[p + 14] as number;
      m0 = a00 * b00 + a10 * b01 + a20 * b02;
      m1 = a01 * b00 + a11 * b01 + a21 * b02;
      m2 = a02 * b00 + a12 * b01 + a22 * b02;
      m4 = a00 * b10 + a10 * b11 + a20 * b12;
      m5 = a01 * b10 + a11 * b11 + a21 * b12;
      m6 = a02 * b10 + a12 * b11 + a22 * b12;
      m8 = a00 * b20 + a10 * b21 + a20 * b22;
      m9 = a01 * b20 + a11 * b21 + a21 * b22;
      m10 = a02 * b20 + a12 * b21 + a22 * b22;
      m12 = a00 * b30 + a10 * b31 + a20 * b32 + a30;
      m13 = a01 * b30 + a11 * b31 + a21 * b32 + a31;
      m14 = a02 * b30 + a12 * b31 + a22 * b32 + a32;
    } else {
      m0 = b00;
      m1 = b01;
      m2 = b02;
      m4 = b10;
      m5 = b11;
      m6 = b12;
      m8 = b20;
      m9 = b21;
      m10 = b22;
      m12 = b30;
      m13 = b31;
      m14 = b32;
    }
  }
  const o = row * 16;
  if (
    compareExisting &&
    worldRowEquals(worlds, o, m0, m1, m2, m4, m5, m6, m8, m9, m10, m12, m13, m14)
  )
    return touchedCount;
  worlds[o] = m0;
  worlds[o + 1] = m1;
  worlds[o + 2] = m2;
  worlds[o + 3] = 0;
  worlds[o + 4] = m4;
  worlds[o + 5] = m5;
  worlds[o + 6] = m6;
  worlds[o + 7] = 0;
  worlds[o + 8] = m8;
  worlds[o + 9] = m9;
  worlds[o + 10] = m10;
  worlds[o + 11] = 0;
  worlds[o + 12] = m12;
  worlds[o + 13] = m13;
  worlds[o + 14] = m14;
  worlds[o + 15] = 1;
  return pushPair(touched, touchedCount, bindingIndex, row);
}

function releaseScratch(world: World): void {
  const scratch = SCRATCH.get(world);
  if (scratch === undefined) return;
  SCRATCH.delete(world);
}

function derivedWriteError(cause: EcsError, bindingIndex: number): SceneError {
  return new SceneError({
    code: 'hierarchy-broken',
    expected: 'derived GlobalTransform range publication to succeed',
    hint: cause.hint ?? 'retry propagation on a healthy World',
    detail: {
      kind: 'derived-write',
      entity: 0 as EntityHandle,
      parent: 0 as EntityHandle,
      bindingIndex,
      base: 0,
      start: 0,
      count: 0,
      cause,
    },
  });
}

/**
 * Locate a child once for the whole edge: its hierarchy binding and row land
 * in `cursor`, and `scratch.treeLookup` holds its tree marker and parent.
 */
function findHierarchyLocation(
  writer: HierarchyWriter,
  bindings: readonly HierarchyBinding[],
  entity: EntityHandle,
  cursor: DerivedRangeCursor,
  scratch: Scratch,
): HierarchyBinding | undefined {
  countPropagation('hierarchyEntityLookups');
  const lookup = scratch.treeLookup;
  if (!lookup.get(entity)) return undefined;
  const bindingIndex = writer.bindingOfTable(lookup.tableId);
  const binding = bindings[bindingIndex];
  const row = lookup.row;
  if (binding === undefined || row >= binding.rowCapacity) return undefined;
  cursor.bindingIndex = bindingIndex;
  cursor.row = row;
  return binding;
}

function countPublishedRows(touched: readonly number[], ranges: number): void {
  const trace = propagationTrace;
  if (trace === undefined) return;
  trace.hierarchyPublishedRows += touched.length / 2;
  trace.hierarchyPublishedRuns += ranges;
}

// A mismatched Children entry is an error unless its row was detached.
function noteMismatch(
  scratch: Scratch,
  current: SceneError | undefined,
  child: EntityHandle,
  parent: EntityHandle,
): SceneError | undefined {
  if (scratch.detachedFlags[scratch.treeLookup.slot] === 2) return current;
  return noteHierarchyError(
    current,
    hierarchyError(
      'hierarchy-broken',
      child,
      parent,
      'each Children entry to name its parent in ChildOf',
      'repair the hierarchy with world.reparent or ChildOf edits; a mismatched entry also means a cycle',
    ),
  );
}

function noteHierarchyError(current: SceneError | undefined, next: SceneError): SceneError {
  if (current === undefined) return next;
  const currentEntity = Number(current.detail?.entity ?? Number.MAX_SAFE_INTEGER);
  const nextEntity = Number(next.detail?.entity ?? Number.MAX_SAFE_INTEGER);
  return nextEntity < currentEntity ||
    (nextEntity === currentEntity && next.code.localeCompare(current.code) < 0)
    ? next
    : current;
}

/**
 * Flat rows (no ChildOf, no Children) from already-collected Transform-changed
 * or GlobalTransform-added spans: GlobalTransform = Transform.
 */
function syncFlatFromSpans(
  scratch: Scratch,
  spans: SpanList,
  spanCount: number,
): Result<void, SceneError> {
  if (spanCount === 0) return ok(undefined);
  const writer = scratch.transformWriter;
  if (writer === undefined)
    return pairError(0 as EntityHandle, 'a valid flat Transform write query');
  const bindings = writer.bindings as readonly TransformBinding[];
  const lookup = scratch.treeLookup;
  let bindingIndex = 0;
  try {
    for (let index = 0; index < spanCount; index++) {
      const span = spans[index];
      if (span === undefined || span.length === 0) continue;
      if (!lookup.at(span.tableId, span.rowStart)) continue;
      const changedCols = lookup.columns.changed;
      if (
        changedCols[1] !== undefined ||
        changedCols[2] !== undefined ||
        changedCols[3] === undefined ||
        changedCols[4] === undefined ||
        changedCols[5] !== undefined
      )
        continue;
      bindingIndex = writer.bindingOfTable(span.tableId);
      const binding = bindings[bindingIndex];
      if (binding === undefined)
        return pairError(span.entities[0] as EntityHandle, 'a live dense Transform range');
      const written = writer.writeRange(
        bindingIndex,
        span.rowStart,
        0,
        span.length,
        composeFlatRange,
        binding.read,
      );
      if (!written.ok) return err(derivedWriteError(written.error, bindingIndex));
    }
  } catch (cause) {
    return err(derivedWriteError(cause as EcsError, bindingIndex));
  }
  return ok(undefined);
}

/**
 * Write flat rows from the Transform binding with no parent, publishing only
 * the rows it recomputed. `accept` filters each located entity.
 */
function writeLocalRows(
  scratch: Scratch,
  entities: readonly EntityHandle[],
  accept: ((entity: EntityHandle) => boolean) | undefined,
  recordRoots: boolean,
  since = 0,
): Result<void, SceneError> {
  const writer = scratch.transformWriter;
  if (writer === undefined)
    return pairError(0 as EntityHandle, 'dense Transform and GlobalTransform derived bindings');
  const bindings = writer.bindings as readonly TransformBinding[];
  const cursor = scratch.flatCursor;
  const touched = scratch.flatTouched;
  const read = scratch.world[worldRead];
  let touchedCount = 0;
  const published = writer.writeRows(touched, () => {
    for (let index = 0; index < entities.length; index++) {
      const entity = entities[index] as EntityHandle;
      if (!writer.locateEntity(entity, cursor) || (accept !== undefined && !accept(entity)))
        continue;
      const binding = bindings[cursor.bindingIndex];
      if (binding === undefined) continue;
      if (!recordRoots) {
        touchedCount = composeBindingRow(
          binding,
          cursor.row,
          undefined,
          0,
          touched,
          touchedCount,
          cursor.bindingIndex,
          reenabledRow(scratch, entity) && reuseReenabledPose(scratch),
        );
      } else {
        const changed = isRootChanged(scratch, read, since, entity);
        if (changed) {
          touchedCount = composeBindingRow(
            binding,
            cursor.row,
            undefined,
            0,
            touched,
            touchedCount,
            cursor.bindingIndex,
            reenabledRow(scratch, entity) && reuseReenabledPose(scratch),
          );
        }
        pushRootRow(scratch, entity, cursor.bindingIndex, cursor.row, changed);
      }
    }
    touched.length = touchedCount;
  });
  return published.ok ? ok(undefined) : err(derivedWriteError(published.error, -1));
}

function collectEntities(query: Query<readonly []> | undefined, out: EntityHandle[]): void {
  query?.forEach((row) => {
    out.push(row.entity);
  });
}

function readOrphans(world: World, cursor: RemovedComponentsCursor, out: EntityHandle[]): void {
  world[worldRead].readRemoved(ChildOf, cursor, (entity) => {
    out.push(entity);
  });
}

/**
 * Locate one entity's Children in place and return its count; entries are
 * `childrenWords[childrenBase + i]`. Nothing here edits Children, so the
 * location stays valid while the caller walks it.
 */
function readChildren(scratch: Scratch, tableId: number, row: number): number {
  const lookup = scratch.childrenLookup;
  if (!lookup.at(tableId, row)) return 0;
  const location = lookup.columns.fields[0]?.view;
  if (location === undefined) return 0;
  const base = lookup.row * 3;
  const count = location[base + 2] as number;
  if (count === 0) return 0;
  scratch.childrenWords = lookup.arrays.u32(location[base] as number);
  scratch.childrenBase = (location[base + 1] as number) >>> 2;
  return count;
}

/** Reads the child `findHierarchyLocation` just located. */
function childTreeChanged(scratch: Scratch, since: number): boolean {
  if (scratch.dense) return true;
  const lookup = scratch.treeLookup;
  return (lookup.columns.changed[0]?.epochs[lookup.row] ?? 0) > since;
}

/** Share of the hierarchy's rows that must have changed to flag only the roots. */
const DENSE_NUMERATOR = 1;
const DENSE_DENOMINATOR = 2;
/** With a stable structure the order is recorded or replayed from this share (1/20). */
const REPLAY_DENOMINATOR = 20;

type SpanItem =
  ReturnType<ReturnType<Query<readonly []>['spans']>['unwrap']> extends Iterable<infer Item>
    ? Item
    : never;
type SpanList = readonly (SpanItem | undefined)[];

function clearSpans(out: (SpanItem | undefined)[], count: number): void {
  for (let index = 0; index < count; index++) out[index] = undefined;
}

/** A change-filtered query lists each window once, so its spans are kept. */
function collectSpans(
  query: Query<readonly []> | undefined,
  out: (SpanItem | undefined)[],
): number {
  let count = 0;
  for (const span of query?.spans().unwrap() ?? []) {
    if (count < out.length) out[count] = span;
    else out.push(span);
    count += 1;
  }
  return count;
}

function listRows(spans: SpanList, count: number): number {
  let rows = 0;
  for (let index = 0; index < count; index++) rows += (spans[index] as SpanItem).length;
  return rows;
}

function pushTreeTable(scratch: Scratch, tableId: number): void {
  const count = scratch.treeTableCount;
  if (count === scratch.treeTables.length) {
    scratch.treeTables = growTypedArray(
      Int32Array,
      scratch.treeTables,
      scratch.treeTables.length === 0 ? 4 : count * 2,
    );
  }
  scratch.treeTables[count] = tableId;
  scratch.treeTableCount = count + 1;
}

function hasTreeTable(tables: Int32Array, count: number, tableId: number): boolean {
  for (let index = 0; index < count; index++) if (tables[index] === tableId) return true;
  return false;
}

function countTreeMembers(scratch: Scratch): number {
  scratch.treeTableCount = 0;
  let members = 0;
  const bindings = scratch.hierarchyWriter?.bindings;
  if (bindings !== undefined) {
    for (let index = 0; index < bindings.length; index++) {
      const binding = bindings[index] as HierarchyBinding;
      const size = binding.rowCapacity;
      if (size === 0) continue;
      pushTreeTable(scratch, binding.tableId);
      members += size;
    }
  }
  for (const span of scratch.allRoots?.spans().unwrap() ?? []) {
    pushTreeTable(scratch, span.tableId);
    members += span.length;
  }
  return members;
}

/**
 * Whether this run can skip the per-seed walks: the hierarchy has not changed
 * shape since the previous run and most of its rows were rewritten, so
 * flagging every root and entering every listed child costs less than
 * flagging the ancestors of each seed. A change-filtered query lists its
 * spans once per window, so the caller passes the lists it will walk.
 */
function denseRun(
  scratch: Scratch,
  transformSpans: SpanList,
  transformSpanCount: number,
  parentSpanCount: number,
  addedSpanCount: number,
): boolean {
  // Any of these can move a row under another parent without advancing the
  // structure epoch, so the recorded order no longer describes the tree.
  const reshaped =
    scratch.detachedSlots.length > 0 ||
    scratch.lostPairs.length > 0 ||
    scratch.editedGlobals.length > 0 ||
    scratch.seeds.length > 0 ||
    listRows(scratch.parentSpans, parentSpanCount) > 0 ||
    listRows(scratch.addedSpans, addedSpanCount) > 0;
  if (reshaped) {
    scratch.order = undefined;
    scratch.treeRows = 0;
    return false;
  }
  // The member count only steers the choice, so a stale one is safe: it is
  // recounted whenever the changed rows could reach half of it.
  const structure = scratch.world.getStructureEpoch();
  const stable = scratch.lastStructure === structure;
  scratch.lastStructure = structure;
  if (scratch.order?.structure !== structure) scratch.order = undefined;
  const cached = scratch.order !== undefined;
  const share = (cached || stable) && !scratch.broken ? REPLAY_DENOMINATOR : DENSE_DENOMINATOR;
  if (
    scratch.treeRows > 0 &&
    listRows(transformSpans, transformSpanCount) * share < scratch.treeRows
  )
    return false;
  const members = countTreeMembers(scratch);
  scratch.treeRows = members;
  const tables = scratch.treeTables;
  const tableCount = scratch.treeTableCount;
  let dirty = 0;
  for (let index = 0; index < transformSpanCount; index++) {
    const span = transformSpans[index] as SpanItem;
    if (hasTreeTable(tables, tableCount, span.tableId)) dirty += span.length;
  }
  if (dirty === 0) return false;
  return dirty * share >= members * DENSE_NUMERATOR;
}

/**
 * Reads everything the run depends on, once: removals and the change-filtered
 * span lists. Returns the run's result when it was dense and is already done,
 * and undefined when the per-seed walks must follow.
 */
function readRunInputs(
  world: World,
  scratch: Scratch,
  since: number,
  globalsTouched: boolean,
): Result<void, SceneError> | undefined {
  // Removals are read before any walk, so the dense check sees every change.
  const read = world[worldRead];
  const orphans = scratch.seeds;
  orphans.length = 0;
  readOrphans(world, scratch.markOrphans, orphans);
  const lost = scratch.lostPairs;
  lost.length = 0;
  const readLost = (entity: EntityHandle): void => {
    lost.push(entity);
  };
  read.readRemoved(Transform, scratch.removedTransforms, readLost);
  read.readRemoved(GlobalTransform, scratch.removedGlobals, readLost);
  clearSpans(scratch.transformSpans, scratch.transformSpanCount);
  scratch.transformSpanCount =
    read.getComponentEpoch(Transform) > since
      ? collectSpans(scratch.dirtyTransforms, scratch.transformSpans)
      : 0;
  clearSpans(scratch.parentSpans, scratch.parentSpanCount);
  scratch.parentSpanCount =
    read.getComponentEpoch(ChildOf) > since
      ? collectSpans(scratch.dirtyParents, scratch.parentSpans)
      : 0;
  clearSpans(scratch.addedSpans, scratch.addedSpanCount);
  scratch.addedSpanCount = globalsTouched
    ? collectSpans(scratch.addedGlobals, scratch.addedSpans)
    : 0;
  if (
    !denseRun(
      scratch,
      scratch.transformSpans,
      scratch.transformSpanCount,
      scratch.parentSpanCount,
      scratch.addedSpanCount,
    )
  )
    return undefined;
  scratch.dense = true;
  const flagged = flagAllRoots(scratch);
  return flagged === undefined ? ok(undefined) : err(flagged);
}

function setDetachedFlag(scratch: Scratch, slot: number, flag: 1 | 2): void {
  if (slot >= scratch.detachedFlags.length) {
    scratch.detachedFlags = growTypedArray(
      Uint8Array,
      scratch.detachedFlags,
      Math.max(slot + 1, scratch.detachedFlags.length * 2),
    );
  }
  scratch.detachedFlags[slot] = flag;
  scratch.detachedSlots.push(slot);
}

function reserveTreeEpoch(
  lookup: EntityLookup,
  current: number,
  bindingIndex: number,
): Result<number, SceneError> {
  if (current !== 0) return ok(current);
  const reserved = lookup.nextEpoch();
  return reserved.ok ? reserved : err(derivedWriteError(reserved.error, bindingIndex));
}

/** Flag every root once; the walk then enters each listed child. */
function flagAllRoots(scratch: Scratch): SceneError | undefined {
  const allRoots = scratch.allRoots;
  if (allRoots === undefined) return undefined;
  const lookup = scratch.treeLookup;
  let epoch = 0;
  let failure: SceneError | undefined;
  allRoots.forEach((row) => {
    if (failure !== undefined) return;
    if (!lookup.get(row.entity)) return;
    if (lookup.columns.changed[0] === undefined || lookup.columns.changed[3] === undefined) return;
    if (epoch === 0) {
      const reserved = reserveTreeEpoch(lookup, 0, -1);
      if (!reserved.ok) {
        failure = reserved.error;
        return;
      }
      epoch = reserved.value;
    }
    lookup.markChanged(0, epoch);
  });
  return failure;
}

function hasDirtyTreeInputs(scratch: Scratch, edited: readonly EntityHandle[]): boolean {
  return (
    edited.length > 0 ||
    scratch.transformSpanCount > 0 ||
    scratch.parentSpanCount > 0 ||
    scratch.addedSpanCount > 0 ||
    scratch.seeds.length > 0 ||
    scratch.detachedSlots.length > 0 ||
    scratch.lostPairs.length > 0
  );
}

function cutLostPairs(
  world: World,
  scratch: Scratch,
  cut: (
    code: 'hierarchy-broken' | 'hierarchy-cycle',
    child: EntityHandle,
    parent: EntityHandle,
  ) => void,
): void {
  const read = world[worldRead];
  const tree = scratch.treeLookup;
  for (let i = 0; i < scratch.lostPairs.length; i++) {
    const entity = scratch.lostPairs[i] as EntityHandle;
    if (
      tree.get(entity) &&
      tree.columns.changed[3] !== undefined &&
      tree.columns.changed[4] !== undefined
    )
      continue;
    if (!scratch.childrenLookup.get(entity)) continue;
    const count = readChildren(scratch, scratch.childrenLookup.tableId, scratch.childrenLookup.row);
    for (let index = 0; index < count; index++) {
      const child = scratch.childrenWords[scratch.childrenBase + index] as EntityHandle;
      if (read.getFieldValue(child, ChildOf, 'parent') === entity)
        cut('hierarchy-broken', child, entity);
    }
  }
  scratch.lostPairs.length = 0;
}

function markCutMembers(scratch: Scratch): void {
  const { fallbackRoots, cutMembers, treeLookup } = scratch;
  for (let i = 0; i < fallbackRoots.length; i++) cutMembers.push(fallbackRoots[i] as EntityHandle);
  for (let i = 0; i < cutMembers.length; i++) {
    if (!treeLookup.get(cutMembers[i] as EntityHandle)) continue;
    // 2 marks a cut row: its own error already names the edge.
    setDetachedFlag(scratch, treeLookup.slot, 2);
  }
  cutMembers.length = 0;
}

function clearDetachedSlots(scratch: Scratch): void {
  const { detachedSlots, detachedFlags } = scratch;
  for (let i = 0; i < detachedSlots.length; i++) detachedFlags[detachedSlots[i] as number] = 0;
  detachedSlots.length = 0;
}

function collectEditedGlobals(world: World, scratch: Scratch, since: number): boolean {
  const edited = scratch.editedGlobals;
  edited.length = 0;
  const globalsTouched = world[worldRead].getComponentEpoch(GlobalTransform) > since;
  if (globalsTouched) collectEntities(scratch.dirtyGlobals, edited);
  for (let index = 0; index < scratch.reenabled.length; index++)
    edited.push(scratch.reenabled[index] as EntityHandle);
  return globalsTouched;
}

function isFlatOnlySpan(
  group: number,
  locatedTable: boolean,
  columns: EntityLookup['columns'],
): boolean {
  return (
    group !== 1 &&
    locatedTable &&
    columns.changed[1] === undefined &&
    columns.changed[2] === undefined
  );
}

/**
 * Flag TransformTreeChanged on every ancestor of a changed Transform, a
 * changed ChildOf, a new GlobalTransform or an orphaned entity. A marker
 * already flagged since the last run (and not merely added) means the rest of
 * the path is flagged too.
 */
function markDirtyTrees(
  world: World,
  scratch: Scratch,
  since: number,
  runStart: number,
): Result<void, SceneError> {
  const lookup = scratch.treeLookup;
  // Every marker flagged by this pass shares one epoch, reserved on first use.
  let epoch = 0;
  // Siblings arrive together; a parent already walked from a previous seed
  // would stop its own walk at once.
  let walkedParent: EntityHandle | undefined;
  let failure: SceneError | undefined;
  const fallbackRoots = scratch.fallbackRoots;
  fallbackRoots.length = 0;
  const cutMembers = scratch.cutMembers;
  cutMembers.length = 0;
  scratch.walkError = undefined;
  scratch.dense = false;
  // Edited globals are read before this run writes any, so the list holds
  // only outside writes.
  const globalsTouched = collectEditedGlobals(world, scratch, since);
  const edited = scratch.editedGlobals;
  const dense = readRunInputs(world, scratch, since, globalsTouched);
  if (dense !== undefined) return dense;
  const orphans = scratch.seeds;
  if (!hasDirtyTreeInputs(scratch, edited)) return ok(undefined);
  // A cut row keeps its subtree finite: it is re-derived as a local root.
  const cut = (
    code: 'hierarchy-broken' | 'hierarchy-cycle',
    child: EntityHandle,
    parent: EntityHandle,
  ): void => {
    scratch.walkError = noteHierarchyError(
      scratch.walkError,
      code === 'hierarchy-cycle'
        ? hierarchyError(
            code,
            child,
            parent,
            'a ChildOf chain that ends at a root',
            'break the cycle with world.reparent or by removing one ChildOf',
          )
        : hierarchyError(
            code,
            child,
            parent,
            'each ChildOf parent to be alive with Transform and GlobalTransform',
            'reparent or detach the child before despawning the parent or removing its transform',
          ),
    );
    fallbackRoots.push(child);
  };
  // Every member of a cycle is cut; only `closing` is re-derived as a root, so
  // the members below it are reached once from it and not reported again.
  const cutCycle = (closing: EntityHandle, parent: EntityHandle, steps: number): void => {
    countPropagation('hierarchyResidualParentProbes', steps);
    cut('hierarchy-cycle', closing, parent);
    let member = parent;
    for (let guard = 0; member !== closing && guard < steps; guard++) {
      cutMembers.push(member);
      const above = world[worldRead].getFieldValue(member, ChildOf, 'parent');
      if (above === undefined) break;
      member = above as EntityHandle;
    }
  };
  const cutBroken = (child: EntityHandle | undefined, next: EntityHandle): void => {
    if (child !== undefined) cut('hierarchy-broken', child, next);
  };
  // The walked parent was flagged by this walk: `closing` closes a cycle.
  const cutIfFlagged = (
    closing: EntityHandle,
    parent: EntityHandle,
    walkId: number,
    steps: number,
  ): void => {
    if (lookup.get(parent) && scratch.walkStamp[lookup.slot] === walkId)
      cutCycle(closing, parent, steps);
  };
  // `tableId` >= 0 names the seed's already-known table row.
  const walkUp = (entity: EntityHandle, tableId: number, seedRow: number): boolean => {
    const walkId = ++scratch.walkId;
    let next = entity;
    // The row whose ChildOf names `next`.
    let child: EntityHandle | undefined;
    let steps = 0;
    let located = tableId >= 0 && lookup.at(tableId, seedRow);
    let seed = true;
    while (true) {
      const found = located || lookup.get(next);
      located = false;
      const columns = lookup.columns;
      const row = lookup.row;
      const changedColumn = columns.changed[0];
      if (
        !found ||
        changedColumn === undefined ||
        columns.changed[3] === undefined ||
        columns.changed[5] !== undefined
      ) {
        cutBroken(child, next);
        break;
      }
      if (seed) {
        seed = false;
        // A seed with a parent is found by the walk's own-input check, so only
        // its ancestors are flagged; a parentless seed is itself a dirty root.
        const above = columns.fields[0]?.view[row];
        // The null raw id and an absent column both fail the bound check.
        if ((above as number) < ENTITY_NULL_RAW) {
          if (above === walkedParent) break;
          walkedParent = above as EntityHandle;
          child = next;
          next = above as EntityHandle;
          continue;
        }
      }
      const slot = lookup.slot;
      const changed = changedColumn.epochs[row] as number;
      if (changed > runStart) {
        // Flagged by this very walk: the chain cycles back through `child`.
        if (scratch.walkStamp[slot] === walkId) cutCycle(child as EntityHandle, next, steps);
        break;
      }
      if (changed > since && !((columns.added[0]?.[row] as number) > since)) break;
      const reserved = reserveTreeEpoch(lookup, epoch, -1);
      if (!reserved.ok) {
        failure = reserved.error;
        return false;
      }
      epoch = reserved.value;
      lookup.markChanged(0, epoch);
      stampWalk(scratch, slot, walkId);
      steps += 1;
      const parent = columns.fields[0]?.view[row];
      if (!((parent as number) < ENTITY_NULL_RAW)) break;
      if (parent === walkedParent) {
        cutIfFlagged(next, parent as EntityHandle, walkId, steps);
        break;
      }
      if (next === entity) walkedParent = parent as EntityHandle;
      child = next;
      next = parent as EntityHandle;
    }
    return true;
  };
  const transformSpans = scratch.transformSpans;
  const parentSpans = scratch.parentSpans;
  const addedSpans = scratch.addedSpans;
  for (const entity of edited) if (!walkUp(entity, -1, 0)) return err(failure as SceneError);
  // Seeds are walked straight from their query spans; no seed array is built.
  for (let group = 0; group < 3; group++) {
    const spans = group === 0 ? transformSpans : group === 1 ? parentSpans : addedSpans;
    const spanCount =
      group === 0
        ? scratch.transformSpanCount
        : group === 1
          ? scratch.parentSpanCount
          : scratch.addedSpanCount;
    for (let spanIndex = 0; spanIndex < spanCount; spanIndex++) {
      const span = spans[spanIndex] as SpanItem;
      const entities = span.entities;
      const tableId = span.tableId;
      const rowStart = span.rowStart;
      // One location per span: flat rows have no parent or children to flag,
      // and a seed whose ChildOf parent was just walked stops at its first step.
      const locatedTable = lookup.at(tableId, rowStart);
      if (isFlatOnlySpan(group, locatedTable, lookup.columns)) continue;
      const parents = locatedTable ? lookup.columns.fields[0]?.view : undefined;
      for (let row = 0; row < span.length; row++) {
        if (parents !== undefined && parents[rowStart + row] === walkedParent) continue;
        if (!walkUp(entities[row] as EntityHandle, tableId, rowStart + row))
          return err(failure as SceneError);
      }
    }
  }
  clearDetachedSlots(scratch);
  for (const entity of orphans) {
    if (scratch.treeLookup.get(entity)) {
      setDetachedFlag(scratch, scratch.treeLookup.slot, 1);
    }
    if (!walkUp(entity, -1, 0)) {
      orphans.length = 0;
      return err(failure as SceneError);
    }
  }
  orphans.length = 0;
  // A parent that lost its transform pair leaves its children without a
  // parent GlobalTransform; they are cut like a stale parent.
  cutLostPairs(world, scratch, cut);
  markCutMembers(scratch);
  return ok(undefined);
}

function growHierarchyStack(scratch: Scratch, needed: number): void {
  if (needed <= scratch.hierarchyStackRows.length) return;
  const capacity = Math.max(needed, scratch.hierarchyStackRows.length * 2);
  scratch.hierarchyStackEntities = growTypedArray(
    Float64Array,
    scratch.hierarchyStackEntities,
    capacity,
  );
  scratch.hierarchyStackBindings = growTypedArray(
    Int32Array,
    scratch.hierarchyStackBindings,
    capacity,
  );
  scratch.hierarchyStackRows = growTypedArray(Int32Array, scratch.hierarchyStackRows, capacity);
  scratch.hierarchyStackChanged = growTypedArray(
    Uint8Array,
    scratch.hierarchyStackChanged,
    capacity,
  );
  scratch.hierarchyStackOrder = growTypedArray(Int32Array, scratch.hierarchyStackOrder, capacity);
}

/** A row's own Transform, ChildOf, Children or GlobalTransform changed since `since`. */
function ownRowChanged(columns: EntityLookup['columns'], row: number, since: number): boolean {
  // An absent column reads undefined, which never compares greater.
  return (
    (columns.changed[3]?.epochs[row] as number) > since ||
    (columns.changed[1]?.epochs[row] as number) > since ||
    (columns.changed[4]?.epochs[row] as number) > since ||
    (columns.added[4]?.[row] as number) > since
  );
}

/** The derived marker reserves one epoch for re-entry without changing a published pose. */
function reenabledAt(scratch: Scratch): boolean {
  const { treeLookup, reenabledEpoch } = scratch;
  return (
    reenabledEpoch !== 0 && treeLookup.columns.changed[0]?.epochs[treeLookup.row] === reenabledEpoch
  );
}

/** Preserve authored change evidence even if the reenabled row computes an equal matrix. */
function reuseReenabledPose(scratch: Scratch): boolean {
  const lookup = scratch.treeLookup;
  return reenabledAt(scratch) && !ownRowChanged(lookup.columns, lookup.row, scratch.lastRun);
}

function childOwnChange(scratch: Scratch, row: number, since: number): boolean {
  return ownRowChanged(scratch.treeLookup.columns, row, since) || reenabledAt(scratch);
}

function reenabledRow(scratch: Scratch, entity: EntityHandle): boolean {
  return scratch.reenabledEpoch !== 0 && scratch.treeLookup.get(entity) && reenabledAt(scratch);
}

function isRootChanged(
  scratch: Scratch,
  read: World[typeof worldRead],
  since: number,
  entity: EntityHandle,
): boolean {
  return (
    (scratch.treeLookup.get(entity) &&
      (scratch.detachedFlags[scratch.treeLookup.slot] ?? 0) !== 0) ||
    reenabledRow(scratch, entity) ||
    read.getChangedEpoch(entity, Transform) > since ||
    read.getChangedEpoch(entity, GlobalTransform) > since ||
    read.getAddedEpoch(entity, GlobalTransform) > since
  );
}

/** Re-derive every cached row in parent-first order; the walk is not repeated. */
function replayOrder(
  order: VisitOrder,
  scratch: Scratch,
  bindings: readonly HierarchyBinding[],
  transformBindings: readonly TransformBinding[],
  touched: number[],
  touchedCount: number,
  since: number,
): number {
  const lookup = scratch.treeLookup;
  const { rows, roots, changed } = order;
  const rootChanged = scratch.rootChanged;
  for (let at = 0; at < roots.length; at++) changed[at] = rootChanged[at] as number;
  for (let at = roots.length; at < order.count; at++) {
    const base = at * 3;
    const bindingIndex = rows[base] as number;
    const binding = bindings[bindingIndex] as HierarchyBinding;
    const row = rows[base + 1] as number;
    const parent = rows[base + 2] as number;
    const recompute =
      changed[parent] === 1 ||
      (lookup.at(binding.tableId, row) && ownRowChanged(lookup.columns, row, since));
    changed[at] = Number(recompute);
    countPropagation('hierarchyEdgesVisited');
    if (!recompute) continue;
    const parentBase = parent * 3;
    const encoded = rows[parentBase] as number;
    const parentBinding = encoded >= 0 ? bindings[encoded] : transformBindings[-1 - encoded];
    touchedCount = composeBindingRow(
      binding,
      row,
      worldColumn(parentBinding as TransformBinding | HierarchyBinding),
      rows[parentBase + 1] as number,
      touched,
      touchedCount,
      bindingIndex,
    );
  }
  return touchedCount;
}

/**
 * Re-derive every flagged tree from its root. A child is skipped when neither
 * its own marker nor its parent's GlobalTransform changed; a child whose
 * ChildOf does not name the parent that lists it is reported and not entered.
 */
function pushHierarchyChild(
  scratch: Scratch,
  depth: number,
  child: EntityHandle,
  bindingIndex: number,
  row: number,
  recompute: boolean,
  recorded: VisitOrder | undefined,
  parentOrder: number,
): number {
  if (recorded !== undefined)
    scratch.hierarchyStackOrder[depth] = recorded.append(bindingIndex, row, parentOrder);
  if (scratch.treeLookup.columns.changed[2] === undefined) return depth;
  scratch.hierarchyStackEntities[depth] = child;
  scratch.hierarchyStackBindings[depth] = bindingIndex;
  scratch.hierarchyStackRows[depth] = row;
  scratch.hierarchyStackChanged[depth] = Number(recompute);
  return depth + 1;
}

function propagateParentTransforms(
  world: World,
  scratch: Scratch,
  since: number,
): Result<void, SceneError> {
  const hierarchyWriter = scratch.hierarchyWriter;
  const transformWriter = scratch.transformWriter;
  if (hierarchyWriter === undefined || transformWriter === undefined) {
    return err(
      new SceneError({
        code: 'hierarchy-broken',
        expected: 'paired Transform and GlobalTransform derived bindings',
        hint: 'register the scene components before running TransformPropagation',
      }),
    );
  }
  const roots = scratch.roots;
  roots.length = 0;
  const read = world[worldRead];
  if (read.getComponentEpoch(TransformTreeChanged) > since)
    collectEntities(scratch.dirtyRoots, roots);
  for (const entity of scratch.fallbackRoots) roots.push(entity);
  scratch.fallbackRoots.length = 0;
  if (roots.length === 0) {
    reserveRootRows(scratch, 0);
    return ok(undefined);
  }
  reserveRootRows(scratch, roots.length);
  scratch.rootRowCount = 0;
  const rootWrite = writeLocalRows(scratch, roots, undefined, true, since);
  if (!rootWrite.ok) return rootWrite;
  const rootRows = scratch.rootRows;
  const rootRowCount = scratch.rootRowCount;
  const rootChanged = scratch.rootChanged;
  const bindings = hierarchyWriter.bindings as readonly HierarchyBinding[];
  const transformBindings = transformWriter.bindings as readonly TransformBinding[];
  const cursor = scratch.hierarchyChildCursor;
  const touched = scratch.hierarchyTouched;
  let touchedCount = 0;
  let firstError: SceneError | undefined;
  let recorded: VisitOrder | undefined;
  const structure = world.getStructureEpoch();
  const recording = scratch.dense;
  const published = hierarchyWriter.writeRows(touched, () => {
    if (recording && scratch.order?.matches(structure, rootRows, rootRowCount)) {
      touchedCount = replayOrder(
        scratch.order,
        scratch,
        bindings,
        transformBindings,
        touched,
        touchedCount,
        since,
      );
      touched.length = touchedCount;
      return;
    }
    scratch.order = undefined;
    if (recording) recorded = new VisitOrder(structure, rootRows, rootRowCount, scratch.treeRows);
    for (let located = 0; located < rootRowCount; located += 3) {
      const rootIndex = located / 3;
      const root = rootRows[located] as EntityHandle;
      const rootBinding = transformBindings[rootRows[located + 1] as number];
      const rootRow = rootRows[located + 2] as number;
      if (rootBinding === undefined) continue;
      countPropagation('hierarchyRootInvocations');
      countPropagation('hierarchyRootCursorReuses');
      scratch.hierarchyStackEntities[0] = root;
      scratch.hierarchyStackBindings[0] = -1 - (rootRows[located + 1] as number);
      scratch.hierarchyStackRows[0] = rootRow;
      scratch.hierarchyStackChanged[0] = rootChanged[rootIndex] as number;
      scratch.hierarchyStackOrder[0] = rootIndex;
      let depth = 1;
      while (depth > 0) {
        depth -= 1;
        const parent = scratch.hierarchyStackEntities[depth] as EntityHandle;
        const encoded = scratch.hierarchyStackBindings[depth] as number;
        const parentBinding = (
          encoded >= 0 ? bindings[encoded] : transformBindings[-1 - encoded]
        ) as TransformBinding | HierarchyBinding;
        const parentRow = scratch.hierarchyStackRows[depth] as number;
        const ownChanged = scratch.hierarchyStackChanged[depth] === 1;
        const parentOrder = scratch.hierarchyStackOrder[depth] as number;
        const count = readChildren(scratch, parentBinding.tableId, parentRow);
        if (count === 0) continue;
        const parentWorld = worldColumn(parentBinding);
        const parentGlobalChanged = scratch.childrenLookup.columns.changed[1];
        growHierarchyStack(scratch, depth + count);
        const parentChanged =
          ownChanged || (parentGlobalChanged?.epochs[scratch.childrenLookup.row] as number) > since;
        const children = scratch.childrenWords;
        const first = scratch.childrenBase;
        for (let index = 0; index < count; index++) {
          const child = children[first + index] as EntityHandle;
          // A cut cycle member may still list itself further down.
          if (child === root) continue;
          countPropagation('hierarchyEdgesVisited');
          const binding = findHierarchyLocation(hierarchyWriter, bindings, child, cursor, scratch);
          if (binding === undefined) {
            firstError = missingHierarchyChild(world, child, parent, firstError);
            continue;
          }
          const row = cursor.row;
          const bindingIndex = cursor.bindingIndex;
          // A changed parent recomputes every child, so the child's own
          // epochs matter only when the parent did not change.
          let ownChange = false;
          if (!parentChanged) {
            ownChange = childOwnChange(scratch, row, since);
            if (!ownChange && !childTreeChanged(scratch, since)) continue;
          }
          if (scratch.treeLookup.columns.fields[0]?.view[row] !== parent) {
            firstError = noteMismatch(scratch, firstError, child, parent);
            continue;
          }
          const recompute = parentChanged || ownChange;
          if (recompute)
            touchedCount = composeBindingRow(
              binding,
              row,
              parentWorld,
              parentRow,
              touched,
              touchedCount,
              bindingIndex,
              reuseReenabledPose(scratch),
            );
          depth = pushHierarchyChild(
            scratch,
            depth,
            child,
            bindingIndex,
            row,
            recompute,
            recorded,
            parentOrder,
          );
        }
      }
    }
    touched.length = touchedCount;
  });
  if (!published.ok)
    firstError = noteHierarchyError(firstError, derivedWriteError(published.error, -1));
  else countPublishedRows(touched, published.value);
  if (recorded !== undefined && firstError === undefined) scratch.order = recorded;
  return firstError === undefined ? ok(undefined) : err(firstError);
}

/** Flat rows: changed or newly paired ones, then orphans not already covered. */
function syncSimpleTransforms(
  world: World,
  scratch: Scratch,
  since: number,
): Result<void, SceneError> {
  const changed = syncFlatFromSpans(scratch, scratch.transformSpans, scratch.transformSpanCount);
  if (!changed.ok) return changed;
  const added = syncFlatFromSpans(scratch, scratch.addedSpans, scratch.addedSpanCount);
  if (!added.ok) return added;
  const orphans = scratch.seeds;
  orphans.length = 0;
  readOrphans(world, scratch.syncOrphans, orphans);
  // Flat rows whose GlobalTransform was written from outside, re-derived like orphans.
  for (const entity of scratch.editedGlobals) orphans.push(entity);
  scratch.editedGlobals.length = 0;
  if (orphans.length === 0) return ok(undefined);
  const read = world[worldRead];
  const result = writeLocalRows(
    scratch,
    orphans,
    (entity) => {
      if (
        read.getFieldValue(entity, ChildOf, 'parent') !== undefined ||
        read.getArrayLength(entity, Children, 'entities') !== undefined ||
        read.getChangedEpoch(entity, Transform) > since ||
        read.getAddedEpoch(entity, GlobalTransform) > since
      )
        return false;
      countPropagation('flatStructuralRootRows');
      return true;
    },
    false,
  );
  orphans.length = 0;
  return result;
}

// Every change filter observes the same window: writes after this owner's
// previous run, excluding the markers and globals that run wrote itself.
function finishRun(world: World, scratch: Scratch): void {
  scratch.dirtyTransforms?.markObserved();
  scratch.dirtyParents?.markObserved();
  scratch.addedGlobals?.markObserved();
  scratch.dirtyGlobals?.markObserved();
  scratch.dirtyRoots?.markObserved();
  scratch.lastRun = world[worldRead].getMutationEpoch();
}

export function propagateTransforms(world: World): Result<void, SceneError> {
  const scratch = scratchFor(world);
  const pairs = validateTransformPairs(world, scratch);
  if (!pairs.ok) return pairs;
  const since = scratch.lastRun;
  const enabledError = markReenabledTransforms(world, scratch);
  if (enabledError !== undefined) return err(enabledError);
  const runStart = world[worldRead].getMutationEpoch();
  try {
    const marked = markDirtyTrees(world, scratch, since, runStart);
    if (!marked.ok) return marked;
    const hierarchy = propagateParentTransforms(world, scratch, since);
    const simple = syncSimpleTransforms(world, scratch, since);
    finishRun(world, scratch);
    const walked = scratch.walkError;
    scratch.walkError = undefined;
    if (walked !== undefined || !hierarchy.ok) {
      scratch.broken = true;
      scratch.order = undefined;
    }
    if (!hierarchy.ok)
      return err(
        walked === undefined ? hierarchy.error : noteHierarchyError(walked, hierarchy.error),
      );
    if (walked !== undefined) return err(walked);
    if (simple.ok) scratch.removedDisabled.value = scratch.reenabledNext;
    return simple;
  } finally {
    clearSpans(scratch.transformSpans, scratch.transformSpanCount);
    scratch.transformSpanCount = 0;
    clearSpans(scratch.parentSpans, scratch.parentSpanCount);
    scratch.parentSpanCount = 0;
    clearSpans(scratch.addedSpans, scratch.addedSpanCount);
    scratch.addedSpanCount = 0;
  }
}

export const PropagateTransforms: System<readonly []> = defineSystem({
  name: 'propagateTransforms',
  commands: 'none',
  after: [FixedUpdate],
  queries: [],
  fn: (world) => {
    const result = propagateTransforms(world);
    if (!result.ok) throw result.error;
    publishPresentationTransforms(world);
    // This owner's presentation writes are not changes for the next run.
    finishRun(world, scratchFor(world));
  },
});

export const PropagateTransformsFixed: System<readonly []> = defineSystem({
  name: 'propagateTransformsFixed',
  commands: 'none',
  queries: [],
  fn: (world) => {
    const result = propagateTransforms(world);
    if (!result.ok) throw result.error;
  },
});

function releaseRegistrationLease(world: World): void {
  const lease = REGISTRATION_LEASES.get(world);
  if (lease === undefined) return;
  lease.refs -= 1;
  if (lease.refs !== 0) return;
  lease.releasePresentation();
  world.removeSystem(FixedUpdate, PropagateTransformsFixed);
  world.removeSystem(Update, PropagateTransforms);
  REGISTRATION_LEASES.delete(world);
  releaseScratch(world);
}

export function registerPropagateTransforms(
  world: World,
  options: { before?: import('@forgeax/engine-ecs').SystemOrderReference } = {},
): () => void {
  const existing = REGISTRATION_LEASES.get(world);
  if (existing !== undefined) {
    existing.refs += 1;
  } else {
    world.addSystems(Update, TransformSet, [PropagateTransforms]).unwrap();
    if (options.before !== undefined)
      world
        .replaceSystem(Update, PropagateTransforms, {
          ...PropagateTransforms,
          before: [options.before],
        })
        .unwrap();
    world.addSystems(FixedUpdate, TransformFixedSet, [PropagateTransformsFixed]).unwrap();
    REGISTRATION_LEASES.set(world, {
      refs: 1,
      releasePresentation: registerTransformInterpolation(world),
    });
  }
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    releaseRegistrationLease(world);
  };
}

/** Schedule pose rechecks for reenabled rows without publishing GlobalTransform writes. */
function markReenabledTransforms(world: World, scratch: Scratch): SceneError | undefined {
  const lookup = scratch.treeLookup;
  scratch.reenabled.length = 0;
  scratch.reenabledEpoch = 0;
  let failure: SceneError | undefined;
  let epoch = 0;
  const previous = scratch.removedDisabled.value;
  let next: number;
  try {
    world[worldRead].readRemoved(Disabled, scratch.removedDisabled, (entity) => {
      if (
        !lookup.get(entity) ||
        lookup.columns.changed[4] === undefined ||
        lookup.columns.changed[5] !== undefined
      )
        return;
      const reserved = reserveTreeEpoch(lookup, epoch, entity);
      if (!reserved.ok) {
        failure = reserved.error;
        return;
      }
      epoch = reserved.value;
      lookup.markChanged(0, epoch);
      scratch.reenabled.push(entity);
    });
    next = scratch.removedDisabled.value;
  } finally {
    scratch.removedDisabled.value = previous;
  }
  if (failure !== undefined) return failure;
  scratch.reenabledEpoch = epoch;
  scratch.reenabledNext = next;
  return undefined;
}

/** A wholly disabled valid edge is outside propagation; malformed children remain errors. */
function missingHierarchyChild(
  world: World,
  child: EntityHandle,
  parent: EntityHandle,
  previous: SceneError | undefined,
): SceneError | undefined {
  if (
    world.hasComponent(child, Disabled) &&
    world.hasComponent(child, Transform) &&
    world.hasComponent(child, GlobalTransform) &&
    world[worldRead].getFieldValue(child, ChildOf, 'parent') === parent &&
    world[worldRead].hasRelationshipEdge(ChildOf, child, parent)
  )
    return previous;
  return noteHierarchyError(
    previous,
    hierarchyError(
      'hierarchy-broken',
      child,
      parent,
      'each Children entry to carry Transform, GlobalTransform and ChildOf',
      'repair the child component pair before retrying propagation',
    ),
  );
}
