/** Actual frame work can be read from native arrays or a retained scene root.
 * Iterator results may be reused; captured row values remain independent. */
export interface FrameList<T> extends Iterable<T> {
  readonly length: number;
  at(index: number): T | undefined;
  slice(start?: number, end?: number): T[];
  filter(predicate: (value: T, index: number) => unknown): T[];
  map<U>(project: (value: T, index: number) => U): U[];
  some(predicate: (value: T, index: number) => unknown): boolean;
  every(predicate: (value: T, index: number) => unknown): boolean;
  reduce<U>(fold: (accumulated: U, value: T, index: number) => U, initial: U): U;
  find(predicate: (value: T, index: number) => unknown): T | undefined;
  entries(): IterableIterator<[number, T]>;
  findIndex(predicate: (value: T, index: number) => unknown): number;
  forEach(consume: (value: T, index: number) => void): void;
  flatMap<U>(project: (value: T, index: number) => U | readonly U[]): U[];
}

export const EMPTY_FRAME_ROWS: readonly never[] = Object.freeze([]);

export function normalizeIndex(index: number, length: number): number {
  index = Math.trunc(index) || 0;
  if (index < 0) index += length;
  return index >= 0 && index < length ? index : -1;
}

export function clampSliceIndex(index: number, length: number): number {
  index = Math.trunc(index) || 0;
  return index < 0 ? Math.max(0, length + index) : Math.min(index, length);
}

export function getOrSet<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}

export function getOrSetWeak<K extends WeakKey, V>(map: WeakMap<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}

export function growTypedArray<
  T extends Float32Array | Float64Array | Int32Array | Uint32Array | Uint8Array | Int8Array,
>(source: T, minLength: number, fill?: number): T {
  let capacity = Math.max(1, source.length);
  while (capacity < minLength) capacity *= 2;
  const Ctor = source.constructor as new (length: number) => T;
  const grown = new Ctor(capacity);
  if (fill !== undefined) grown.fill(fill);
  grown.set(source);
  return grown;
}

/** Shared single-result cursor: allocates once per walk, never per element. */
export abstract class ReusableIterator<T> implements IterableIterator<T> {
  protected readonly result: { value: T | undefined; done: boolean } = {
    value: undefined,
    done: false,
  };
  abstract next(): IteratorResult<T>;
  protected yieldValue(value: T): IteratorResult<T> {
    this.result.value = value;
    return this.result as IteratorResult<T>;
  }
  protected finish(): IteratorResult<T> {
    this.result.value = undefined;
    this.result.done = true;
    return this.result as IteratorResult<T>;
  }
  return(): IteratorResult<T> {
    return this.finish();
  }
  [Symbol.iterator](): IterableIterator<T> {
    return this;
  }
}

/** Verify an object keeps its class's own prototype and an unshadowed native member. */
export function hasNativeMember(
  target: object,
  prototype: object,
  key: PropertyKey,
  expected: unknown,
  getter = false,
): boolean {
  const desc = Object.getOwnPropertyDescriptor(prototype, key);
  return (
    Object.getPrototypeOf(target) === prototype &&
    Object.getOwnPropertyDescriptor(target, key) === undefined &&
    (getter ? desc?.get : desc?.value) === expected
  );
}

/** Shared operations enumerate requested execution work, never maintain a dense copy. */
export abstract class FrameListBase<T> implements FrameList<T> {
  abstract readonly length: number;
  abstract at(index: number): T | undefined;
  abstract [Symbol.iterator](): Iterator<T>;
  /** A view without a captured membership index keeps its ordinary traversal. */
  sparseRows(_kind: SparseRowKind): Iterable<T> {
    return this;
  }

  slice(start = 0, end = this.length): T[] {
    const result: T[] = [];
    const from = clampSliceIndex(start, this.length);
    const to = clampSliceIndex(end, this.length);
    for (let index = from; index < to; index++) result.push(this.at(index) as T);
    return result;
  }

  filter(predicate: (value: T, index: number) => unknown): T[] {
    const result: T[] = [];
    let index = 0;
    for (const value of this) if (predicate(value, index++)) result.push(value);
    return result;
  }

  map<U>(project: (value: T, index: number) => U): U[] {
    const result: U[] = [];
    let index = 0;
    for (const value of this) result.push(project(value, index++));
    return result;
  }

  some(predicate: (value: T, index: number) => unknown): boolean {
    let index = 0;
    for (const value of this) if (predicate(value, index++)) return true;
    return false;
  }

  every(predicate: (value: T, index: number) => unknown): boolean {
    let index = 0;
    for (const value of this) if (!predicate(value, index++)) return false;
    return true;
  }

  reduce<U>(fold: (accumulated: U, value: T, index: number) => U, initial: U): U {
    let index = 0;
    for (const value of this) initial = fold(initial, value, index++);
    return initial;
  }

  find(predicate: (value: T, index: number) => unknown): T | undefined {
    let index = 0;
    for (const value of this) if (predicate(value, index++)) return value;
    return undefined;
  }

  findIndex(predicate: (value: T, index: number) => unknown): number {
    let index = 0;
    for (const value of this) {
      if (predicate(value, index)) return index;
      index++;
    }
    return -1;
  }

  *entries(): IterableIterator<[number, T]> {
    let index = 0;
    for (const value of this) yield [index++, value];
  }

  forEach(consume: (value: T, index: number) => void): void {
    let index = 0;
    for (const value of this) consume(value, index++);
  }

  flatMap<U>(project: (value: T, index: number) => U | readonly U[]): U[] {
    const result: U[] = [];
    let index = 0;
    for (const value of this) {
      const projected = project(value, index++);
      if (Array.isArray(projected)) result.push(...projected);
      else result.push(projected as U);
    }
    return result;
  }
}

export interface FrameRange<T> {
  readonly start: number;
  readonly rows: FrameList<T>;
}

/** Joined pass ranges hold one reference per actual phase and preserve its address space. */
export class JoinedFrameRows<T> extends FrameListBase<T> {
  readonly length: number;
  constructor(readonly ranges: readonly FrameRange<T>[]) {
    super();
    const last = ranges.at(-1);
    this.length = last === undefined ? 0 : last.start + last.rows.length;
  }

  at(index: number): T | undefined {
    const i = normalizeIndex(index, this.length);
    if (i < 0) return undefined;
    const range = this.containing(i);
    return range?.rows.at(i - range.start);
  }

  /** Use the physical subtable after addressing when the pass owns this exact interval. */
  exactRange(start: number, length: number): FrameList<T> | undefined {
    const range = this.containing(start);
    return range?.start === start && range.rows.length === length ? range.rows : undefined;
  }

  protected containing(index: number) {
    let low = 0;
    let high = this.ranges.length - 1;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const range = this.ranges[mid] as FrameRange<T>;
      if (index < range.start) high = mid - 1;
      else low = mid;
    }
    return this.ranges[low];
  }

  *[Symbol.iterator](): IterableIterator<T> {
    for (const range of this.ranges) yield* range.rows;
  }
}

/** A fixed input and projection; construction does no work proportional to input size. */
export class FrameProjection<T, U> extends FrameListBase<U> {
  readonly #rowReader: object | undefined;
  readonly #source: FrameList<T>;
  readonly #project: (value: T, index: number) => U;
  constructor(
    readonly source: FrameList<T>,
    private readonly project: (value: T, index: number) => U,
    rowReader?: object,
  ) {
    super();
    this.#rowReader = rowReader;
    this.#source = source;
    this.#project = project;
  }
  static #isNativeProjection(
    list: object,
    key: PropertyKey,
    protoDesc: (d: PropertyDescriptor | undefined) => unknown,
    expected: unknown,
  ): list is FrameProjection<unknown, unknown> {
    if (!(#rowReader in list)) return false;
    const prototype = Object.getPrototypeOf(list);
    return !(
      (prototype !== FrameProjection.prototype &&
        prototype !== RetainedFrameProjection.prototype) ||
      Object.getOwnPropertyDescriptor(list, key) !== undefined ||
      (prototype === RetainedFrameProjection.prototype &&
        Object.getOwnPropertyDescriptor(prototype, key) !== undefined) ||
      protoDesc(Object.getOwnPropertyDescriptor(FrameProjection.prototype, key)) !== expected ||
      Object.getOwnPropertyDescriptor(list, 'source')?.value !== list.#source ||
      Object.getOwnPropertyDescriptor(list, 'project')?.value !== list.#project
    );
  }
  /** Only the unchanged native projection can delegate to its captured column reader. */
  static rowReaderOf(list: FrameList<unknown>, at: unknown): object | undefined {
    return at === frameProjectionAt &&
      FrameProjection.#isNativeProjection(list, 'length', (d) => d?.get, frameProjectionLength)
      ? list.#rowReader
      : undefined;
  }
  /** User-provided iterators, sources or mapping functions keep their ordinary read order. */
  static hasNativeIteration(list: Iterable<unknown>): list is FrameProjection<unknown, unknown> {
    return FrameProjection.#isNativeProjection(
      list,
      Symbol.iterator,
      (d) => d?.value,
      frameProjectionIterator,
    );
  }
  static iterationReaderOf(list: Iterable<unknown>): object | undefined {
    return FrameProjection.hasNativeIteration(list) ? list.#rowReader : undefined;
  }
  get length(): number {
    return this.source.length;
  }
  at(index: number): U | undefined {
    const i = normalizeIndex(index, this.length);
    return i < 0 ? undefined : this.project(this.source.at(i) as T, i);
  }
  [Symbol.iterator](): IterableIterator<U> {
    return new ProjectionIterator(this.source[Symbol.iterator](), this.project);
  }
}

const frameProjectionAt = FrameProjection.prototype.at;
const frameProjectionIterator = FrameProjection.prototype[Symbol.iterator];
const frameProjectionLength = Object.getOwnPropertyDescriptor(
  FrameProjection.prototype,
  'length',
)?.get;

/**
 * Projects each source step into one reused result object; consumers read the
 * value before the next step, so a walk allocates per walk, not per row.
 */
export class ProjectionIterator<T, U> extends ReusableIterator<U> {
  #index = 0;
  constructor(
    private readonly source: Iterator<T>,
    private readonly project: (value: T, index: number) => U,
  ) {
    super();
  }
  next(): IteratorResult<U> {
    const step = this.source.next();
    return step.done === true
      ? this.finish()
      : this.yieldValue(this.project(step.value, this.#index++));
  }
  override return(): IteratorResult<U> {
    this.source.return?.();
    return this.finish();
  }
}

/** Sparse source facts the retained scene root indexes while writing its rows. */
export type SparseRowKind =
  | 'terrain'
  | 'capsule'
  | 'skin'
  | 'pointsLines'
  | 'raster'
  | 'viewSource';

export interface RetainedRowFacts<U> {
  readonly lodCandidateCount: number;
  readonly terrainRowCount?: number | undefined;
  readonly allDefaultRenderLayers?: boolean;
  /** Captured raster membership proof; absent for ordinary/custom projections. */
  readonly rasterRowCount?: number | undefined;
  /** Rows carrying the sparse source fact, in row order. */
  sparseRows(kind: SparseRowKind): IterableIterator<U>;
}

/**
 * The retained scene root projection: it carries the facts its owner maintained
 * while writing the rows. Row results are fixed by the projector's own per-row
 * memo, so the list itself keeps no index-addressed copy.
 */
export class RetainedFrameProjection<T, U> extends FrameProjection<T, U> {
  constructor(
    source: FrameList<T>,
    project: (value: T, index: number) => U,
    /** Facts the owner maintained while writing the rows, so consumers need not walk them. */
    readonly facts?: RetainedRowFacts<U>,
    rowReader?: object,
  ) {
    super(source, project, rowReader);
  }

  override sparseRows(kind: SparseRowKind): Iterable<U> {
    const facts = this.facts;
    if (facts === undefined || !FrameProjection.hasNativeIteration(this)) return this;
    if (kind === 'terrain' && facts.terrainRowCount === 0) return EMPTY_FRAME_ROWS;
    return { [Symbol.iterator]: () => facts.sparseRows(kind) };
  }
}

/** Only an admitted retained projection owns its LOD count; custom mappings remain live. */
export function lodCandidateCountOf(
  list: FrameList<{ readonly lods?: readonly unknown[] | undefined }>,
): number {
  if (list instanceof RetainedFrameProjection && list.facts !== undefined)
    return list.facts.lodCandidateCount;
  return list.reduce((total, row) => total + ((row.lods?.length ?? 0) > 0 ? 1 : 0), 0);
}

/**
 * The rows that can carry a sparse source fact: the owner's index when the list is
 * a retained scene root or an indexed subset, otherwise the ordinary row traversal.
 */
export function sparseRowsOf<U>(list: FrameList<U>, kind: SparseRowKind): Iterable<U> {
  return list instanceof FrameListBase ? list.sparseRows(kind) : list;
}

/** Raster membership belongs to the captured root; borrowed/custom rows stay live. */
export function rasterRowsOf<U>(list: FrameList<U>): Iterable<U> {
  const facts = list instanceof RetainedFrameProjection ? list.facts : undefined;
  return facts?.rasterRowCount === undefined ? list : sparseRowsOf(list, 'raster');
}
