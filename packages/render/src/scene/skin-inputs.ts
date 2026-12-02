import type { Mat4 } from '@forgeax/engine-math';
import { RhiError } from '@forgeax/engine-rhi';
import {
  MAX_SHADOW_CAPSULES_PER_SKELETON,
  SHADOW_CAPSULE_STRIDE,
  type ShadowCapsuleSet,
} from '@forgeax/engine-types';
import type { GpuInputArena } from '../gpu-input-arena';
import { StableRangeAllocator } from '../stable-range-allocator';

const ABSENT = 0xffffffff;
const PAGE_WORDS = 256;
const SKELETONS = 0;
const BINDINGS = 1;
const POSES = 2;
const F32_EXPONENT = 0x7f800000;
const F32_MIN = 2 ** -126;
const F32_MAX = 3.4028234663852886e38;
const F32_ULP = 2 ** -23;

type Shift = 0 | 8 | 16 | 24 | 32 | 40 | 48 | 56;

function invalid(expected: string): RhiError {
  return RhiError.invalidDescriptor(
    expected,
    'admit complete Skin facts and keep the owning input root until its last actual reader retires',
  );
}

function u32(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff)
    throw invalid('complete u32 Skin identities and addresses');
}

function jointMatrixStart(length: number, offset?: number): number {
  if (offset === undefined) {
    if (length === 16) return 0;
  } else if (Number.isSafeInteger(offset) && offset >= 0 && offset + 16 <= length) return offset;
  throw invalid('one finite presentation matrix per joint');
}

function sameJointWords(
  before: Int32Array,
  base: number,
  words: Int32Array,
  start: number,
): boolean {
  for (let lane = 0; lane < 16; lane++)
    if (before[base + lane] !== words[start + lane]) return false;
  return true;
}

function disjoint(a: Float32Array, b: Float32Array): void {
  if (
    a.buffer === b.buffer &&
    a.byteOffset < b.byteOffset + b.byteLength &&
    b.byteOffset < a.byteOffset + a.byteLength
  )
    throw invalid('disjoint Skin output and scratch storage');
}

/** Static Skeleton admission facts; the GPU rows store representable f32 values. */
export function skeletonDefinitionValid(
  count: number,
  inverseBinds: Float32Array,
  capsules?: ShadowCapsuleSet,
): boolean {
  if (!Number.isSafeInteger(count) || count <= 0 || inverseBinds.length !== count * 16)
    return false;
  for (const value of inverseBinds)
    if (!Number.isFinite(value) || !Number.isFinite(Math.fround(value))) return false;
  if (capsules === undefined) return true;
  const { joints, shapes } = capsules;
  if (
    !(joints instanceof Uint16Array) ||
    !(shapes instanceof Float32Array) ||
    joints.length > MAX_SHADOW_CAPSULES_PER_SKELETON ||
    shapes.length !== joints.length * SHADOW_CAPSULE_STRIDE
  )
    return false;
  for (const joint of joints) if (joint >= count) return false;
  for (let lane = 0; lane < shapes.length; lane++) {
    const value = Math.fround(shapes[lane] as number);
    if (!Number.isFinite(value) || (lane % SHADOW_CAPSULE_STRIDE === 6 && !(value > 0)))
      return false;
  }
  return true;
}

function releaseSlotId(state: State, id: number): void {
  try {
    state.slots.release(id, 1);
  } catch (cause) {
    state.failed = true;
    throw cause;
  }
}

interface State {
  readonly slots: StableRangeAllocator;
  frames: number;
  revision: number;
  disposed: boolean;
  failed: boolean;
}

export interface SkinInputSlot {
  readonly id: number;
  readonly kind: 'source' | 'skeleton';
}

/** Logical identity only: never retains the source tree, World, or GPU arena. */
class Slot implements SkinInputSlot {
  #holders = 1;
  #retired = false;
  readonly #state: State;
  constructor(
    state: State,
    readonly id: number,
    readonly kind: SkinInputSlot['kind'],
  ) {
    this.#state = state;
    Object.freeze(this);
  }
  belongsTo(state: State): boolean {
    return this.#state === state;
  }
  get active(): boolean {
    return !this.#retired && !this.#state.disposed;
  }
  retain(): void {
    if (!this.active) throw invalid('a live logical Skin identity');
    this.#holders++;
  }
  release(): void {
    if (--this.#holders === 0) releaseSlotId(this.#state, this.id);
  }
  retire(): void {
    if (this.#retired) return;
    this.#retired = true;
    this.release();
  }
}

interface Row {
  readonly address: number;
  readonly words: number;
  readonly kind: 'pose' | 'skeleton' | 'binding';
  readonly owner: Slot;
  readonly skeleton: Slot | undefined;
  holders: number;
}

type Page = { address: number; holders: number; jointCount: number } & (
  | { readonly shift: 0; readonly entries: Map<number, Row> }
  | { readonly shift: Exclude<Shift, 0>; readonly entries: Map<number, Page> }
);

type LeafPage = Extract<Page, { readonly shift: 0 }>;

/** These private native Maps have no caller-owned iteration behavior. */
function copyEntries<T>(previous: ReadonlyMap<number, T> | undefined): Map<number, T> {
  const entries = new Map<number, T>();
  previous?.forEach((value, key) => {
    entries.set(key, value);
  });
  return entries;
}

function keyByte(space: number, key: number | undefined, shift: Shift): number {
  return shift >= 32 ? (space >>> (shift - 32)) & 255 : ((key as number) >>> shift) & 255;
}

function find(root: Page | undefined, space: number, key: number): Row | undefined {
  let page = root;
  while (page !== undefined && page.shift !== 0)
    page = page.entries.get(keyByte(space, key, page.shift));
  return page?.entries.get(key & 255);
}

function releaseRange(inputs: GpuInputArena, state: State, address: number, words: number): void {
  try {
    inputs.releaseDescriptor(address, words);
  } catch (cause) {
    state.failed = true;
    throw cause;
  }
}

function retirementFailure(
  previous: AggregateError | undefined,
  cause: unknown,
  message: string,
): AggregateError {
  if (previous === undefined) return new AggregateError([cause], message, { cause });
  previous.errors.push(cause);
  return previous;
}

export function rollbackOnError(cause: unknown, message: string, cleanup: () => void): never {
  try {
    cleanup();
  } catch (error) {
    throw new AggregateError([cause, error], message, { cause });
  }
  throw cause;
}

function runRetirements(message: string, steps: readonly (() => void)[]): void {
  let failure: AggregateError | undefined;
  for (const step of steps) {
    try {
      step();
    } catch (cause) {
      failure = retirementFailure(failure, cause, message);
    }
  }
  if (failure !== undefined) throw failure;
}

function retireRow(inputs: GpuInputArena, state: State, row: Row): void {
  if (--row.holders !== 0) return;
  runRetirements('Skin row retirement failed', [
    () => releaseRange(inputs, state, row.address, row.words),
    () => row.owner.release(),
    () => row.skeleton?.release(),
  ]);
}

function retireEntries(inputs: GpuInputArena, state: State, page: Page): void {
  let failure: AggregateError | undefined;
  const retire = page.shift === 0 ? retireRow : retirePage;
  for (const entry of page.entries.values()) {
    try {
      (retire as (inputs: GpuInputArena, state: State, value: unknown) => void)(
        inputs,
        state,
        entry,
      );
    } catch (cause) {
      failure = retirementFailure(failure, cause, 'Skin page children retirement failed');
    }
  }
  page.entries.clear();
  if (failure !== undefined) throw failure;
}

function retirePage(inputs: GpuInputArena, state: State, page: Page | undefined): void {
  if (page === undefined || --page.holders !== 0) return;
  runRetirements('Skin page retirement failed', [
    () => retireEntries(inputs, state, page),
    () => releaseRange(inputs, state, page.address, PAGE_WORDS),
  ]);
}

/** Latest joint matrices of one source namespace. Joints reach the GPU only
 * as whole Binding poses, so a joint edit costs no row or tree path. */
class JointStore {
  readonly cells = new Map<number, number>();
  matrices = new Int32Array(64 * 16);
  readonly free: number[] = [];
  size = 0;
  newCell(entity: number): number {
    let cell = this.free.pop();
    if (cell === undefined) {
      cell = this.size++;
      if (cell * 16 === this.matrices.length) {
        const matrices = new Int32Array(cell * 32);
        matrices.set(this.matrices);
        this.matrices = matrices;
      }
    }
    this.cells.set(entity, cell);
    return cell;
  }
}

/** One dependency per actually bound source joint. All its readers see the
 * same cell, including removal and reuse by a different entity. */
interface PoseJoint {
  readonly entity: number;
  readers: PoseBinding | Set<PoseBinding>;
  cell: number;
}

interface PoseBinding {
  readonly source: Slot;
  readonly hash: number;
  readonly slots: Set<number>;
  /** Non-owning. Fixed roots retain the physical rows they reference. */
  row?: Row | undefined;
  unlinked?: Set<number> | undefined;
  readonly joints: PoseJoint[];
  /** Count unique absent dependencies, even when the palette repeats a joint. */
  missing: number;
  changed: number;
  previous?: PoseBinding | undefined;
  next?: PoseBinding | undefined;
  ticket: number;
  /** Epoch of the last published pose; -1 republishes once complete. */
  published: number;
}

function addPoseReader(joint: PoseJoint, pose: PoseBinding): boolean {
  const readers = joint.readers;
  if (readers instanceof Set) {
    if (readers.has(pose)) return false;
    readers.add(pose);
  } else {
    if (readers === pose) return false;
    joint.readers = new Set([readers, pose]);
  }
  return true;
}

function removePoseReader(joint: PoseJoint, pose: PoseBinding): boolean {
  const readers = joint.readers;
  if (!(readers instanceof Set)) return readers !== pose;
  readers.delete(pose);
  if (readers.size === 1) joint.readers = readers.values().next().value as PoseBinding;
  return readers.size !== 0;
}

function matchesPose(pose: PoseBinding, source: Slot, data: DataView, count: number): boolean {
  if (pose.source !== source || pose.joints.length !== count) return false;
  for (let i = 0; i < count; i++)
    if (pose.joints[i]?.entity !== data.getUint32(16 + i * 4, true)) return false;
  return true;
}

class PoseBindings {
  private readonly buckets = new Map<number, PoseBinding[]>();
  private readonly slots = new Map<number, PoseBinding>();
  private readonly joints = new Map<Slot, Map<number, PoseJoint>>();
  private first: PoseBinding | undefined;
  private last: PoseBinding | undefined;
  sequence = 0;
  private update(joint: PoseJoint, cell: number, epoch: number): void {
    const availability = Number(cell < 0) - Number(joint.cell < 0);
    joint.cell = cell;
    const readers = joint.readers;
    if (readers instanceof Set) {
      for (const pose of readers) this.changed(pose, availability, epoch);
    } else this.changed(readers, availability, epoch);
  }

  private changed(pose: PoseBinding, availability: number, epoch: number): void {
    pose.missing += availability;
    pose.changed = epoch;
    this.enqueue(pose);
  }

  enqueue(pose: PoseBinding): void {
    if (pose.ticket !== 0 || pose.slots.size === 0) return;
    pose.ticket = ++this.sequence;
    pose.previous = this.last;
    if (this.last === undefined) this.first = pose;
    else this.last.next = pose;
    this.last = pose;
  }

  private dequeue(pose: PoseBinding): void {
    if (pose.ticket === 0) return;
    if (pose.previous === undefined) this.first = pose.next;
    else pose.previous.next = pose.next;
    if (pose.next === undefined) this.last = pose.previous;
    else pose.next.previous = pose.previous;
    pose.previous = pose.next = undefined;
    pose.ticket = 0;
  }

  /** Newly queued writes stay pending past this capture's publication boundary. */
  take(through: number): PoseBinding | undefined {
    const pose = this.first;
    if (pose === undefined || pose.ticket > through) return undefined;
    this.dequeue(pose);
    return pose;
  }

  joint(source: Slot, entity: number, cell: number, epoch: number): void {
    const joint = this.joints.get(source)?.get(entity);
    if (joint === undefined) return;
    this.update(joint, cell, epoch);
  }

  removeSource(source: Slot, epoch: number): void {
    const joints = this.joints.get(source);
    if (joints === undefined) return;
    for (const joint of joints.values()) this.update(joint, -1, epoch);
  }

  private create(
    source: Slot,
    data: DataView,
    count: number,
    hash: number,
    store?: JointStore,
  ): PoseBinding {
    let sourceJoints = this.joints.get(source);
    if (sourceJoints === undefined) {
      sourceJoints = new Map();
      this.joints.set(source, sourceJoints);
    }
    const pose: PoseBinding = {
      source,
      hash,
      joints: [],
      missing: 0,
      changed: 0,
      slots: new Set(),
      ticket: 0,
      published: -1,
    };
    for (let i = 0; i < count; i++) {
      const entity = data.getUint32(16 + i * 4, true);
      let joint = sourceJoints.get(entity);
      if (joint === undefined) {
        joint = { entity, cell: store?.cells.get(entity) ?? -1, readers: pose };
        sourceJoints.set(entity, joint);
        if (joint.cell < 0) pose.missing++;
      } else if (addPoseReader(joint, pose) && joint.cell < 0) pose.missing++;
      pose.joints.push(joint);
    }
    const bucket = this.buckets.get(hash);
    if (bucket === undefined) this.buckets.set(hash, [pose]);
    else bucket.push(pose);
    return pose;
  }

  bind(
    slot: number,
    source: Slot,
    data: DataView,
    count: number,
    hash: number,
    store?: JointStore,
  ): void {
    const bucket = this.buckets.get(hash);
    let pose: PoseBinding | undefined;
    if (bucket !== undefined)
      for (const candidate of bucket) {
        if (matchesPose(candidate, source, data, count)) {
          pose = candidate;
          break;
        }
      }
    if (pose !== undefined && this.slots.get(slot) === pose) return;
    this.unbind(slot);
    pose ??= this.create(source, data, count, hash, store);
    pose.slots.add(slot);
    if (pose.published >= 0) {
      pose.unlinked ??= new Set();
      pose.unlinked.add(slot);
    }
    this.slots.set(slot, pose);
    this.enqueue(pose);
  }

  unbind(slot: number): void {
    const pose = this.slots.get(slot);
    if (pose === undefined) return;
    this.slots.delete(slot);
    pose.slots.delete(slot);
    pose.unlinked?.delete(slot);
    if (pose.slots.size !== 0) return;
    this.dequeue(pose);
    const sourceJoints = this.joints.get(pose.source) as Map<number, PoseJoint>;
    for (const joint of pose.joints)
      if (!removePoseReader(joint, pose)) sourceJoints.delete(joint.entity);
    if (sourceJoints.size === 0) this.joints.delete(pose.source);
    const bucket = this.buckets.get(pose.hash) as PoseBinding[];
    if (bucket.length === 1) this.buckets.delete(pose.hash);
    else bucket.splice(bucket.indexOf(pose), 1);
  }

  clear(): void {
    this.slots.clear();
    this.buckets.clear();
    this.joints.clear();
    this.first = this.last = undefined;
  }
}

/** All GPU-readable Skin facts have one owning root, including static Binding bytes. */
export class SkinInputs {
  private current: Page | undefined;
  private readonly state: State = {
    slots: new StableRangeAllocator(),
    frames: 0,
    revision: 0,
    disposed: false,
    failed: false,
  };
  /** Last exclusive leaf path. Sharing only changes through capture (root
   * holders) or path copy (a new root), so the root identity validates it. */
  private leaf: { root: Page; space: number; high: number; page: LeafPage } | undefined;
  private readonly scratch = new DataView(new ArrayBuffer(4));
  /** Local/foreign inputs are checked and converted before the live row is changed. */
  private readonly jointWords = new Int32Array(16);
  private readonly jointFloats = new Float32Array(this.jointWords.buffer);
  private readonly stores = new Map<Slot, JointStore>();
  private readonly poses = new PoseBindings();
  private epoch = 1;
  private poseWords = new Uint32Array(1 + 64 * 16);
  private poseView = new DataView(this.poseWords.buffer);
  private readonly pageWords = new Uint32Array(PAGE_WORDS);
  private readonly pageView = new DataView(this.pageWords.buffer);
  constructor(private readonly inputs: GpuInputArena) {
    this.state.slots.reset(3);
  }

  private healthy(): void {
    if (this.state.disposed || this.state.failed) throw invalid('a live healthy Skin input owner');
    this.inputs.assertLive();
  }

  private slot(value: SkinInputSlot, kind: SkinInputSlot['kind']): Slot {
    if (
      !(value instanceof Slot) ||
      !value.belongsTo(this.state) ||
      value.kind !== kind ||
      !value.active
    )
      throw invalid(`a live ${kind} identity from this Skin input owner`);
    return value;
  }

  source(): SkinInputSlot {
    this.healthy();
    return this.identity('source');
  }

  private identity(kind: SkinInputSlot['kind']): Slot {
    const id = this.state.slots.allocate(1);
    try {
      u32(id);
      return new Slot(this.state, id, kind);
    } catch (cause) {
      rollbackOnError(cause, 'Skin identity rollback failed', () => releaseSlotId(this.state, id));
    }
  }

  private clearKey(space: number, key: number): void {
    if (find(this.current, space, key) !== undefined) this.replace(space, key, undefined);
  }

  /** A resource identity survives missing/invalid versions without rewriting its Bindings. */
  reserveSkeleton(): SkinInputSlot {
    this.healthy();
    return this.identity('skeleton');
  }

  clearSkeleton(value: SkinInputSlot): void {
    this.healthy();
    this.clearKey(SKELETONS, this.slot(value, 'skeleton').id);
  }

  skeleton(count: number, inverseBinds: Float32Array, capsules?: ShadowCapsuleSet): SkinInputSlot {
    this.healthy();
    const slot = this.identity('skeleton');
    try {
      this.updateSkeleton(slot, count, inverseBinds, capsules);
    } catch (cause) {
      rollbackOnError(cause, 'Skeleton admission rollback failed', () => slot.retire());
    }
    return slot;
  }

  private allocate(words: number, kind: Row['kind'], owner: Slot, skeleton?: Slot): Row {
    const address = this.inputs.allocateDescriptor(words);
    let retained = false;
    try {
      owner.retain();
      retained = true;
      skeleton?.retain();
      return { address, words, kind, owner, skeleton, holders: 1 };
    } catch (cause) {
      rollbackOnError(cause, 'Skin allocation rollback failed', () =>
        runRetirements('Skin allocation rollback failed', [
          () => {
            if (retained) owner.release();
          },
          () => releaseRange(this.inputs, this.state, address, words),
        ]),
      );
    }
  }

  private writeRow(row: Row, write: (data: DataView) => void, message: string): DataView {
    const data = new DataView(new ArrayBuffer(row.words * 4));
    try {
      write(data);
    } catch (cause) {
      rollbackOnError(cause, message, () => retireRow(this.inputs, this.state, row));
    }
    return data;
  }

  private publish(
    space: number,
    key: number | ReadonlySet<number>,
    row: Row,
    data: DataView,
  ): void {
    try {
      this.inputs.writeDescriptor(row.address, data, row.words);
      if (typeof key === 'number') this.replace(space, key, row);
      else for (const slot of key) this.replace(space, slot, row);
    } catch (cause) {
      rollbackOnError(cause, 'Skin publication rollback failed', () =>
        retireRow(this.inputs, this.state, row),
      );
    }
    retireRow(this.inputs, this.state, row);
  }

  setJoint(source: SkinInputSlot, entity: number, world: Float32Array, offset?: number): void {
    const slot = this.jointSource(source, entity);
    const first = jointMatrixStart(world.length, offset);
    for (let lane = 0; lane < 16; lane++) {
      const value = world[first + lane];
      if (value === undefined || !Number.isFinite(value))
        throw invalid('finite presentation joint matrices');
      this.jointFloats[lane] = value;
      if (((this.jointWords[lane] as number) & F32_EXPONENT) === F32_EXPONENT)
        throw invalid('representable finite presentation joint matrices');
    }
    this.admitJointWords(slot, entity, this.jointWords, 0);
  }

  /** Borrow an ordinary publication buffer synchronously; only the words in this row are read. */
  setPublishedJoint(
    source: SkinInputSlot,
    entity: number,
    words: Int32Array<ArrayBuffer>,
    offset: number,
  ): void {
    const slot = this.jointSource(source, entity);
    const first = jointMatrixStart(words.length, offset);
    for (let lane = 0; lane < 16; lane++) {
      const word = words[first + lane] as number;
      if ((word & F32_EXPONENT) === F32_EXPONENT)
        throw invalid('finite presentation joint matrices');
    }
    this.admitJointWords(slot, entity, words, first);
  }

  private jointSource(source: SkinInputSlot, entity: number): Slot {
    this.healthy();
    const slot = this.slot(source, 'source');
    u32(entity);
    return slot;
  }

  private admitJointWords(slot: Slot, entity: number, words: Int32Array, first: number): void {
    let store = this.stores.get(slot);
    const known = store?.cells.get(entity);
    // Match the physical f32 words, including signed zero.
    if (
      store !== undefined &&
      known !== undefined &&
      sameJointWords(store.matrices, known * 16, words, first)
    )
      return;
    if (store === undefined) {
      store = new JointStore();
      this.stores.set(slot, store);
    }
    const cell = known ?? store.newCell(entity);
    const start = cell * 16;
    for (let lane = 0; lane < 16; lane++)
      store.matrices[start + lane] = words[first + lane] as number;
    this.poses.joint(slot, entity, cell, ++this.epoch);
  }

  removeJoint(source: SkinInputSlot, entity: number): void {
    const slot = this.jointSource(source, entity);
    const store = this.stores.get(slot);
    const cell = store?.cells.get(entity);
    if (store === undefined || cell === undefined) return;
    store.cells.delete(entity);
    store.free.push(cell);
    this.poses.joint(slot, entity, -1, ++this.epoch);
  }

  /** Publish each Binding whose joints changed as one immutable pose row:
   * [count, count × 16 f32] in Binding order. An incomplete pose has no row. */
  private flushPoses(): void {
    const until = this.poses.sequence;
    const through = this.epoch;
    for (let pose = this.poses.take(until); pose !== undefined; pose = this.poses.take(until)) {
      try {
        this.flushPose(pose, through);
      } catch (cause) {
        this.poses.enqueue(pose);
        throw cause;
      }
    }
  }

  private flushPose(pose: PoseBinding, through: number): void {
    const store = this.stores.get(pose.source);
    const count = pose.joints.length;
    if (pose.missing !== 0 || store === undefined) {
      for (const slot of pose.slots) this.clearKey(POSES, slot);
      pose.row = pose.unlinked = undefined;
      pose.published = -1;
      return;
    }
    if (pose.changed <= pose.published) {
      const pending = pose.unlinked;
      if (pending === undefined) return;
      if (pose.row !== undefined && pose.row.holders > 0) {
        for (const slot of pending) this.replace(POSES, slot, pose.row);
        pose.unlinked = undefined;
        return;
      }
    }
    const words = 1 + count * 16;
    if (this.poseWords.length < words) {
      this.poseWords = new Uint32Array(words);
      this.poseView = new DataView(this.poseWords.buffer);
    }
    const out = this.poseWords,
      matrices = store.matrices;
    this.poseWords[0] = count;
    for (let index = 0; index < count; index++) {
      const from = (pose.joints[index] as PoseJoint).cell * 16,
        to = 1 + index * 16;
      for (let lane = 0; lane < 16; lane++) out[to + lane] = matrices[from + lane] as number;
    }
    const row = this.allocate(words, 'pose', pose.source);
    this.publish(POSES, pose.slots, row, this.poseView);
    pose.row = row;
    pose.unlinked = undefined;
    pose.published = through;
  }

  updateSkeleton(
    skeleton: SkinInputSlot,
    count: number,
    inverseBinds: Float32Array,
    capsules?: ShadowCapsuleSet,
  ): void {
    this.healthy();
    const slot = this.slot(skeleton, 'skeleton');
    if (!Number.isSafeInteger(count) || count <= 0 || inverseBinds.length !== count * 16)
      throw invalid('one complete inverse bind per declared Skeleton joint');
    const capsuleJoints = capsules?.joints,
      capsuleShapes = capsules?.shapes,
      capsuleCount = capsuleJoints?.length;
    if (
      capsules !== undefined &&
      (!(capsuleJoints instanceof Uint16Array) ||
        !(capsuleShapes instanceof Float32Array) ||
        capsuleCount === undefined ||
        capsuleCount > MAX_SHADOW_CAPSULES_PER_SKELETON ||
        capsuleShapes.length !== capsuleCount * SHADOW_CAPSULE_STRIDE)
    )
      throw invalid('complete bounded Skeleton shadow capsules');
    const capsuleBase = 1 + count * 16;
    const words = capsuleBase + 1 + (capsuleCount ?? 0) * 8;
    const previous = find(this.current, SKELETONS, slot.id);
    const checkFloat = (
      value: number | undefined,
      byteOffset: number,
      wordOffset: number,
      positive: boolean,
      equal: boolean,
      data?: DataView,
    ): boolean => {
      if (value === undefined || !Number.isFinite(value))
        throw invalid('finite representable Skeleton values');
      const target = data ?? this.scratch;
      const off = data === undefined ? 0 : byteOffset;
      target.setFloat32(off, value, true);
      const captured = target.getFloat32(off, true);
      if (!Number.isFinite(captured) || (positive && !(captured > 0)))
        throw invalid('finite representable Skeleton values');
      return (
        equal &&
        previous !== undefined &&
        this.scratch.getUint32(0, true) === this.inputs.readWord(previous.address + wordOffset)
      );
    };
    const encodeCapsules = (equal: boolean, data?: DataView): boolean => {
      if (capsuleJoints === undefined || capsuleShapes === undefined) return equal;
      if (
        capsuleJoints.length !== capsuleCount ||
        capsuleShapes.length !== capsuleCount * SHADOW_CAPSULE_STRIDE
      )
        throw invalid('complete captured Skeleton capsule arrays');
      for (let index = 0; index < capsuleJoints.length; index++) {
        const joint = capsuleJoints[index] as number;
        if (!Number.isInteger(joint) || joint < 0 || joint >= count)
          throw invalid('Skeleton capsule joint positions inside the declared Skeleton');
        const base = capsuleBase + 1 + index * 8;
        if (data !== undefined) data.setUint32(base * 4, joint, true);
        else if (equal && previous !== undefined)
          equal = this.inputs.readWord(previous.address + base) === joint;
        for (let lane = 0; lane < SHADOW_CAPSULE_STRIDE; lane++)
          equal = checkFloat(
            capsuleShapes[index * SHADOW_CAPSULE_STRIDE + lane],
            (base + 1 + lane) * 4,
            base + 1 + lane,
            lane === 6,
            equal,
            data,
          );
      }
      return equal;
    };
    const pass = (data?: DataView): boolean => {
      let equal =
        data === undefined &&
        previous !== undefined &&
        previous.words === words &&
        this.inputs.readWord(previous.address) === count &&
        this.inputs.readWord(previous.address + capsuleBase) === (capsuleCount ?? ABSENT);
      data?.setUint32(0, count, true);
      for (let lane = 0; lane < count * 16; lane++)
        equal = checkFloat(inverseBinds[lane], (lane + 1) * 4, 1 + lane, false, equal, data);
      data?.setUint32(capsuleBase * 4, capsuleCount ?? ABSENT, true);
      return encodeCapsules(equal, data);
    };
    if (pass()) return;
    const row = this.allocate(words, 'skeleton', slot);
    this.publish(
      SKELETONS,
      slot.id,
      row,
      this.writeRow(row, pass, 'Skeleton capture rollback failed'),
    );
  }

  bind(
    bindingSlot: number,
    source: SkinInputSlot,
    skeleton: SkinInputSlot,
    joints: ArrayLike<number>,
    affinePoint = false,
  ): void {
    this.healthy();
    u32(bindingSlot);
    const namespace = this.slot(source, 'source');
    const asset = this.slot(skeleton, 'skeleton');
    const count = joints.length;
    u32(count);
    if (count === 0 || count > 0xffffffff - 4)
      throw invalid('a nonempty bounded ordered Skin binding');
    const previous = find(this.current, BINDINGS, bindingSlot);
    let hash = namespace.id;
    const pass = (data?: DataView): boolean => {
      let equal =
        data === undefined &&
        previous !== undefined &&
        this.inputs.readWord(previous.address) === count &&
        this.inputs.readWord(previous.address + 1) === namespace.id &&
        this.inputs.readWord(previous.address + 2) === asset.id &&
        this.inputs.readWord(previous.address + 3) === Number(affinePoint);
      if (data !== undefined) {
        data.setUint32(0, count, true);
        data.setUint32(4, namespace.id, true);
        data.setUint32(8, asset.id, true);
        data.setUint32(12, Number(affinePoint), true);
      }
      for (let index = 0; index < count; index++) {
        const entity = joints[index];
        if (entity === undefined) throw invalid('complete ordered joint identities');
        u32(entity);
        if (data !== undefined) {
          data.setUint32((4 + index) * 4, entity, true);
          hash = Math.imul(hash ^ entity, 16777619);
        } else if (
          equal &&
          previous !== undefined &&
          this.inputs.readWord(previous.address + 4 + index) !== entity
        )
          equal = false;
      }
      if (joints.length !== count) throw invalid('stable ordered Skin binding extent');
      return equal;
    };
    if (pass()) return;
    const row = this.allocate(4 + count, 'binding', namespace, asset);
    const data = this.writeRow(row, pass, 'Skin binding capture rollback failed');
    this.publish(BINDINGS, bindingSlot, row, data);
    this.poses.bind(bindingSlot, namespace, data, count, hash, this.stores.get(namespace));
  }

  unbind(bindingSlot: number): void {
    this.healthy();
    u32(bindingSlot);
    this.poses.unbind(bindingSlot);
    this.clearKey(POSES, bindingSlot);
    this.clearKey(BINDINGS, bindingSlot);
  }

  remove(value: SkinInputSlot): void {
    this.healthy();
    const slot = this.slot(value, value.kind);
    if (slot.kind === 'source') {
      // Its Bindings stay admitted but can never complete a pose again.
      this.stores.delete(slot);
      this.poses.removeSource(slot, ++this.epoch);
    } else this.clearKey(SKELETONS, slot.id);
    slot.retire();
  }

  /** The leaf for (space, key) when every page on its path has one holder. */
  private exclusiveLeaf(space: number, key: number): LeafPage | undefined {
    const root = this.current;
    if (root === undefined || root.holders !== 1) return undefined;
    const high = key >>> 8;
    const memo = this.leaf;
    if (memo !== undefined && memo.root === root && memo.space === space && memo.high === high)
      return memo.page;
    let page: Page | undefined = root;
    while (page !== undefined && page.holders === 1 && page.shift !== 0)
      page = page.entries.get(keyByte(space, key, page.shift));
    if (page?.shift !== 0 || page.holders !== 1) return undefined;
    this.leaf = { root, space, high, page };
    return page;
  }

  private replace(space: number, key: number | undefined, row: Row | undefined): void {
    if (row !== undefined && key !== undefined) {
      const page = this.exclusiveLeaf(space, key);
      // An exclusive leaf takes a replacement or a new key in place: bulk
      // admission writes one descriptor word instead of copying its path.
      if (page !== undefined) {
        const at = key & 255;
        const previous = page.entries.get(at);
        try {
          page.entries.set(at, row);
          this.inputs.writeDescriptorWord(page.address, PAGE_WORDS, at, row.address);
        } catch (cause) {
          rollbackOnError(cause, 'Exclusive Skin row rollback failed', () => {
            try {
              if (previous === undefined) page.entries.delete(at);
              else page.entries.set(at, previous);
              this.inputs.writeDescriptorWord(
                page.address,
                PAGE_WORDS,
                at,
                previous?.address ?? ABSENT,
              );
            } catch (cleanup) {
              this.state.failed = true;
              throw cleanup;
            }
          });
        }
        row.holders++;
        const delta =
          (row.kind === 'binding' ? row.words - 4 : 0) -
          (previous?.kind === 'binding' ? previous.words - 4 : 0);
        if (delta !== 0) {
          for (let ancestor = this.current; ancestor !== undefined; ) {
            ancestor.jointCount += delta;
            ancestor =
              ancestor.shift === 0
                ? undefined
                : ancestor.entries.get(keyByte(space, key, ancestor.shift));
          }
        }
        if (previous !== undefined) retireRow(this.inputs, this.state, previous);
        this.state.revision++;
        return;
      }
    }
    const next = this.copy(this.current, space, key, row, 56);
    const previous = this.current;
    this.current = next;
    retirePage(this.inputs, this.state, previous);
    this.state.revision++;
  }

  private copy(
    previous: Page | undefined,
    space: number,
    key: number | undefined,
    row: Row | undefined,
    shift: Shift,
  ): Page | undefined {
    const at = keyByte(space, key, shift);
    let page: Page;
    if (shift === 0) {
      if (previous !== undefined && previous.shift !== 0) throw invalid('a terminal Skin page');
      const entries = copyEntries(previous?.entries);
      if (row === undefined) entries.delete(at);
      else entries.set(at, row);
      if (entries.size === 0) return undefined;
      let jointCount = 0;
      entries.forEach((retained) => {
        retained.holders++;
        if (retained.kind === 'binding') jointCount += retained.words - 4;
      });
      page = { shift, entries, address: 0, holders: 1, jointCount };
    } else {
      if (previous?.shift === 0) throw invalid('a branch Skin page');
      const entries = copyEntries(previous?.entries);
      let child: Page | undefined;
      try {
        child =
          shift === 32 && key === undefined
            ? undefined
            : this.copy(entries.get(at), space, key, row, (shift - 8) as Shift);
        if (child === undefined) entries.delete(at);
        else entries.set(at, child);
      } catch (cause) {
        rollbackOnError(cause, 'Skin path rollback failed', () =>
          retirePage(this.inputs, this.state, child),
        );
      }
      if (entries.size === 0) return undefined;
      let jointCount = 0;
      entries.forEach((retained, index) => {
        if (index !== at) retained.holders++;
        jointCount += retained.jointCount;
      });
      page = { shift, entries, address: 0, holders: 1, jointCount };
    }
    let address: number | undefined;
    try {
      address = this.inputs.allocateDescriptor(PAGE_WORDS);
      this.pageWords.fill(ABSENT);
      page.entries.forEach((entry, index) => {
        this.pageWords[index] = entry.address;
      });
      this.inputs.writeDescriptor(address, this.pageView, PAGE_WORDS);
      page.address = address;
      return page;
    } catch (cause) {
      rollbackOnError(cause, 'Skin page rollback failed', () =>
        runRetirements('Skin page rollback failed', [
          () => {
            if (address !== undefined) releaseRange(this.inputs, this.state, address, PAGE_WORDS);
          },
          () => retireEntries(this.inputs, this.state, page),
        ]),
      );
    }
  }

  capture(): SkinInputFrame {
    this.healthy();
    this.flushPoses();
    return retainFrame(this.inputs, this.state, this.current, this.state.revision);
  }

  dispose(): void {
    if (this.state.disposed) return;
    this.state.disposed = true;
    const previous = this.current;
    this.current = undefined;
    this.leaf = undefined;
    this.stores.clear();
    this.poses.clear();
    retirePage(this.inputs, this.state, previous);
  }
}

function copyPalette(
  source: Float32Array,
  target: Float32Array,
  offset: number,
  lanes: number,
): void {
  if (target === source) source.copyWithin(offset, 0, lanes);
  else if (source.length === lanes) target.set(source, offset);
  else if (source.buffer === target.buffer) target.set(source.subarray(0, lanes), offset);
  else for (let lane = 0; lane < lanes; lane++) target[offset + lane] = source[lane] as number;
}

/** One reference increment on the exact fixed root; never samples the latest Scene. */
function retainFrame(
  inputs: GpuInputArena,
  state: State,
  page: Page | undefined,
  revision: number,
): SkinInputFrame {
  if (state.frames >= 128) throw invalid('fewer than 128 retained Skin frames');
  if (page !== undefined) page.holders++;
  try {
    const frame = new SkinInputFrame(inputs, state, page, revision);
    state.frames++;
    return frame;
  } catch (cause) {
    rollbackOnError(cause, 'Skin frame rollback failed', () => retirePage(inputs, state, page));
  }
}

/** No per-binding pin table: the captured owning root protects every GPU-readable row. */
export class SkinInputFrame {
  readonly root: number;
  /** Conservative task capacity, derived only on known Binding edits. */
  readonly jointCapacity: number;
  #page: Page | undefined;
  #inputs: GpuInputArena | undefined;
  #state: State | undefined;
  /** Per-slot `bounds` results; valid for the life of this immutable root. */
  readonly #boundsMemo = new Map<
    number,
    { envelopes: Float32Array; radius: number; ok: boolean; box: Float32Array }
  >();
  constructor(
    inputs: GpuInputArena,
    state: State,
    page: Page | undefined,
    /** Semantic input version remains fixed even after a released physical page is reused. */
    readonly inputRevision: number,
  ) {
    this.root = page?.address ?? ABSENT;
    this.jointCapacity = page?.jointCount ?? 0;
    this.#inputs = inputs;
    this.#state = state;
    this.#page = page;
    Object.freeze(this);
  }
  /** False once the frame's arena retired; later diagnostic readers treat its bounds as unknown. */
  get readable(): boolean {
    return this.#state !== undefined && this.#inputs?.live === true;
  }
  private live(): GpuInputArena {
    const inputs = this.#inputs;
    if (this.#state === undefined || inputs === undefined)
      throw invalid('a retained fixed Skin frame');
    inputs.assertLive();
    return inputs;
  }
  private liveSlot(slot: number): GpuInputArena {
    const inputs = this.live();
    u32(slot);
    return inputs;
  }
  #resolvedCount = 0;
  #resolvedSkeleton: Row | undefined;
  #resolvedPose: Row | undefined;
  #resolve(inputs: GpuInputArena, slot: number, needPose: boolean): boolean {
    const binding = find(this.#page, BINDINGS, slot);
    if (binding?.kind !== 'binding') return false;
    const count = inputs.readWord(binding.address);
    const skeleton = find(this.#page, SKELETONS, inputs.readWord(binding.address + 2));
    if (skeleton?.kind !== 'skeleton' || inputs.readWord(skeleton.address) !== count) return false;
    const pose = needPose ? find(this.#page, POSES, slot) : undefined;
    if (needPose && (pose?.kind !== 'pose' || inputs.readWord(pose.address) !== count))
      return false;
    this.#resolvedCount = count;
    this.#resolvedSkeleton = skeleton;
    this.#resolvedPose = pose;
    return true;
  }
  jointCount(slot: number): number | undefined {
    const inputs = this.liveSlot(slot);
    const row = find(this.#page, BINDINGS, slot);
    return row?.kind === 'binding' ? inputs.readWord(row.address) : undefined;
  }
  available(slot: number): boolean {
    return this.#resolve(this.liveSlot(slot), slot, true);
  }
  matrix(slot: number, index: number, out: Mat4): boolean {
    const inputs = this.liveSlot(slot);
    if (!Number.isInteger(index) || index < 0) throw invalid('a complete Skin joint position');
    if (out.length !== 16) throw invalid('one caller-owned Skin joint matrix output');
    if (!this.#resolve(inputs, slot, true) || index >= this.#resolvedCount) return false;
    const relative = 1 + index * 16;
    if (
      !inputs.readMatrixProducts(
        out,
        0,
        (this.#resolvedPose as Row).address + relative,
        (this.#resolvedSkeleton as Row).address + relative,
        1,
      )
    )
      throw invalid('finite composed Skin matrices');
    return true;
  }
  /** Actual CPU visibility/shadow demand from shared Mesh envelopes. A false
   * result leaves the output untouched and grants no culling permission.
   * Work follows used joints, never vertices, World entities or Skin consumers.
   */
  bounds(
    slot: number,
    envelopes: Float32Array | undefined,
    displacementRadius: number,
    out: Float32Array,
    matrix: Mat4,
    inverse: Mat4,
    meshWorld?: ArrayLike<number>,
    meshWorldOffset = 0,
  ): boolean {
    const inputs = this.liveSlot(slot);
    if (
      envelopes === undefined ||
      !Number.isFinite(displacementRadius) ||
      !Number.isFinite(Math.fround(displacementRadius)) ||
      displacementRadius < 0
    )
      return false;
    if (out.length < 6) throw invalid('six caller-owned Skin bound coordinates');
    if (matrix.length !== 16 || inverse.length !== 16)
      throw invalid('complete Skin matrix and inverse-bind scratch outputs');
    disjoint(matrix, inverse);
    disjoint(out, matrix);
    disjoint(out, inverse);
    disjoint(out, envelopes);
    disjoint(matrix, envelopes);
    disjoint(inverse, envelopes);
    // The held root is immutable, so the result is a pure function of the slot,
    // the shared envelope table and the radius. A cached refusal leaves `out` untouched.
    let memo = this.#boundsMemo.get(slot);
    if (memo === undefined || memo.envelopes !== envelopes || memo.radius !== displacementRadius) {
      const box = new Float32Array(6);
      memo = {
        envelopes,
        radius: displacementRadius,
        ok: this.#computeBounds(inputs, slot, envelopes, displacementRadius, box, matrix, inverse),
        box,
      };
      this.#boundsMemo.set(slot, memo);
    }
    if (!memo.ok) return false;
    if (meshWorld === undefined) out.set(memo.box);
    else {
      // Independent intervals for blended xyz and (1 - sum) * mesh translation.
      const minSum = envelopes[0] as number,
        maxSum = envelopes[1] as number;
      for (let axis = 0; axis < 3; axis++) {
        const t = meshWorld[meshWorldOffset + 12 + axis] as number;
        const first = (1 - minSum) * t,
          second = (1 - maxSum) * t;
        const low = (memo.box[axis] as number) + Math.min(first, second);
        const high = (memo.box[axis + 3] as number) + Math.max(first, second);
        const padding =
          F32_ULP *
            (64 * (1 + maxSum) * Math.abs(t) + 4 * Math.max(Math.abs(low), Math.abs(high))) +
          64 * F32_MIN;
        matrix[axis] = low - padding;
        matrix[axis + 3] = high + padding;
        if (!Number.isFinite(matrix[axis]) || !Number.isFinite(matrix[axis + 3])) return false;
      }
      for (let lane = 0; lane < 6; lane++) out[lane] = matrix[lane] as number;
    }
    return true;
  }
  #computeBounds(
    inputs: GpuInputArena,
    slot: number,
    envelopes: Float32Array,
    displacementRadius: number,
    out: Float32Array,
    matrix: Mat4,
    inverse: Mat4,
  ): boolean {
    const minimumSum = envelopes[0] as number,
      maximumSum = envelopes[1] as number,
      required = envelopes[2] as number,
      used = envelopes[3] as number;
    if (
      !this.#resolve(inputs, slot, true) ||
      !Number.isFinite(minimumSum) ||
      minimumSum < F32_MIN ||
      !Number.isFinite(maximumSum) ||
      maximumSum < minimumSum ||
      !Number.isInteger(required) ||
      required < 1 ||
      required > this.#resolvedCount ||
      !Number.isInteger(used) ||
      used < 1 ||
      envelopes.length !== 4 + used * 8
    )
      return false;
    const count = this.#resolvedCount,
      skeleton = this.#resolvedSkeleton as Row,
      pose = this.#resolvedPose as Row,
      radius = Math.max(displacementRadius, Math.fround(displacementRadius)),
      limit = F32_MAX / (1 + 64 * F32_ULP);
    out[0] = out[1] = out[2] = Infinity;
    out[3] = out[4] = out[5] = -Infinity;
    let magnitude = 1,
      localMagnitude = 1;
    for (let index = 0; index < used; index++) {
      const base = 4 + index * 8,
        jointIndex = envelopes[base + 3] as number;
      if (!Number.isInteger(jointIndex) || jointIndex < 0 || jointIndex >= count) return false;
      inputs.readFloatWords(pose.address + 1 + jointIndex * 16, matrix);
      inputs.readFloatWords(skeleton.address + 1 + jointIndex * 16, inverse);
      if (
        matrix[3] !== 0 ||
        matrix[7] !== 0 ||
        matrix[11] !== 0 ||
        matrix[15] !== 1 ||
        inverse[3] !== 0 ||
        inverse[7] !== 0 ||
        inverse[11] !== 0 ||
        inverse[15] !== 1
      )
        return false;
      let localSum = 1;
      for (let axis = 0; axis < 3; axis++)
        localSum += Math.max(
          Math.abs((envelopes[base + axis] as number) - radius),
          Math.abs((envelopes[base + 4 + axis] as number) + radius),
        );
      localMagnitude = Math.max(localMagnitude, localSum);
      for (let axis = 0; axis < 3; axis++) {
        let low = 0,
          high = 0,
          absolute = 0,
          compositionError = 0;
        for (let column = 0; column < 4; column++) {
          let coefficient = 0,
            products = 0;
          for (let lane = 0; lane < 4; lane++) {
            const left = matrix[lane * 4 + axis] as number,
              right = inverse[column * 4 + lane] as number;
            if (
              (left !== 0 && Math.abs(left) < F32_MIN) ||
              (right !== 0 && Math.abs(right) < F32_MIN)
            )
              return false;
            const product = left * right;
            coefficient += product;
            products += Math.abs(product);
          }
          if (products > limit) return false;
          coefficient = Math.fround(coefficient);
          const error = products === 0 ? 0 : 64 * F32_ULP * products + 64 * F32_MIN;
          if ((Math.abs(coefficient) + error) * Math.max(1, maximumSum) > limit) return false;
          if (column === 3) {
            low += coefficient;
            high += coefficient;
            absolute += Math.abs(coefficient);
            compositionError += error;
          } else {
            const a = envelopes[base + column] as number,
              b = envelopes[base + 4 + column] as number;
            if (!Number.isFinite(a) || !Number.isFinite(b) || a > b) return false;
            let from = a - radius,
              to = b + radius;
            if (Math.abs(from) > F32_MAX || Math.abs(to) > F32_MAX) return false;
            if (from > 0 && from < F32_MIN) from = 0;
            if (to < 0 && to > -F32_MIN) to = 0;
            const first = coefficient * from,
              second = coefficient * to;
            low += Math.min(first, second);
            high += Math.max(first, second);
            absolute += Math.max(Math.abs(first), Math.abs(second));
            compositionError += error * Math.max(Math.abs(from), Math.abs(to));
          }
        }
        low -= compositionError;
        high += compositionError;
        magnitude = Math.max(magnitude, absolute + compositionError);
        out[axis] = Math.min(out[axis] as number, low);
        out[axis + 3] = Math.max(out[axis + 3] as number, high);
      }
    }
    const padding =
      64 * F32_ULP * magnitude * Math.max(1, maximumSum) +
      Math.max(64 * F32_MIN, (256 * F32_MIN) / minimumSum) * localMagnitude;
    for (let axis = 0; axis < 3; axis++) {
      const lo = out[axis] as number,
        hi = out[axis + 3] as number;
      const low = Math.fround(
        Math.min(lo, lo * minimumSum, lo * maximumSum, hi * minimumSum, hi * maximumSum) - padding,
      );
      const high = Math.fround(
        Math.max(hi, lo * minimumSum, lo * maximumSum, hi * minimumSum, hi * maximumSum) + padding,
      );
      if (!Number.isFinite(low) || !Number.isFinite(high)) return false;
      out[axis] = low;
      out[axis + 3] = high;
    }
    return true;
  }

  /** Static capsule membership belongs to the same fixed Skeleton row as its inverse binds. */
  capsuleCount(slot: number): number | undefined {
    const inputs = this.liveSlot(slot);
    if (!this.#resolve(inputs, slot, false)) return undefined;
    const capsules = inputs.readWord(
      (this.#resolvedSkeleton as Row).address + 1 + this.#resolvedCount * 16,
    );
    return capsules === ABSENT ? undefined : capsules;
  }

  /** Actual CPU shadow demand only. False, including a composed-matrix overflow, invalidates the caller's whole task output. */
  capsules(slot: number, out: Float32Array, matrix: Mat4): boolean {
    const inputs = this.live();
    const count = this.capsuleCount(slot);
    if (count === undefined || !this.#resolve(inputs, slot, true)) return false;
    if (out.length < count * 8) throw invalid('enough caller-owned world-capsule output');
    if (matrix.length !== 16) throw invalid('one caller-owned Skin capsule matrix');
    disjoint(out, matrix);
    const skeleton = this.#resolvedSkeleton as Row,
      pose = this.#resolvedPose as Row,
      joints = this.#resolvedCount,
      capsuleBase = skeleton.address + 2 + joints * 16;
    for (let index = 0; index < count; index++) {
      const base = capsuleBase + index * 8,
        joint = inputs.readWord(base),
        relative = 1 + joint * 16;
      if (
        joint >= joints ||
        !inputs.readMatrixProducts(
          matrix,
          0,
          pose.address + relative,
          skeleton.address + relative,
          1,
        )
      )
        return false;
      for (let endpoint = 0; endpoint < 2; endpoint++) {
        // Read scalars from the arena without borrowing its replaceable backing store.
        const x = inputs.readFloatWord(base + 1 + endpoint * 3),
          y = inputs.readFloatWord(base + 2 + endpoint * 3),
          z = inputs.readFloatWord(base + 3 + endpoint * 3),
          target = index * 8 + endpoint * 4;
        for (let lane = 0; lane < 3; lane++)
          out[target + lane] =
            (matrix[lane] as number) * x +
            (matrix[4 + lane] as number) * y +
            (matrix[8 + lane] as number) * z +
            (matrix[12 + lane] as number);
      }
      let scale = 0;
      for (let col = 0; col < 12; col += 4)
        scale += Math.hypot(
          matrix[col] as number,
          matrix[col + 1] as number,
          matrix[col + 2] as number,
        );
      out[index * 8 + 3] = (inputs.readFloatWord(base + 7) * scale) / 3;
      out[index * 8 + 7] = 0;
      for (let lane = 0; lane < 8; lane++)
        if (!Number.isFinite(out[index * 8 + lane]))
          throw invalid('finite world-space Skin capsules');
    }
    return true;
  }

  /** Compose into task-owned storage. False leaves it untouched. Numerical overflow invalidates the entire output. */
  palette(slot: number, out: Float32Array): boolean {
    const inputs = this.liveSlot(slot);
    if (!this.#resolve(inputs, slot, true)) return false;
    if (out.length < this.#resolvedCount * 16)
      throw invalid('enough caller-owned Skin palette output');
    if (!this.compose(inputs, out)) throw invalid('finite composed Skin matrices');
    return true;
  }

  private compose(inputs: GpuInputArena, out: Float32Array, offset = 0): boolean {
    return inputs.readMatrixProducts(
      out,
      offset,
      (this.#resolvedPose as Row).address + 1,
      (this.#resolvedSkeleton as Row).address + 1,
      this.#resolvedCount,
    );
  }
  palettes(
    slot: number,
    previous: SkinInputFrame | undefined,
    currentOut: Float32Array,
    previousOut: Float32Array | undefined,
    previousPalette?: Float32Array,
  ): 0 | 1 | 3 {
    const inputs = this.liveSlot(slot);
    if (!this.#resolve(inputs, slot, true)) return 0;
    const lanes = this.#resolvedCount * 16,
      history = previousOut ?? currentOut,
      offset = previousOut === undefined ? lanes : 0;
    if (currentOut.length < lanes || history.length < offset + lanes)
      throw invalid('enough caller-owned current and previous Skin palette output');
    if (previousOut !== undefined) disjoint(currentOut, previousOut);
    const compatible = previous !== undefined && this.#historyCompatible(inputs, previous, slot);
    if (!this.compose(inputs, currentOut)) return 0;
    if (compatible) {
      const reused =
        previousPalette !== undefined && previousPalette.length >= lanes
          ? previousPalette
          : this.#page === previous.#page && this.inputRevision === previous.inputRevision
            ? currentOut
            : undefined;
      if (reused !== undefined) {
        copyPalette(reused, history, offset, lanes);
        return 3;
      }
      const prevInputs = previous.live();
      if (
        previous.#resolve(prevInputs, slot, true) &&
        previous.compose(prevInputs, history, offset)
      )
        return 3;
    }
    copyPalette(currentOut, history, offset, lanes);
    return 1;
  }

  /**
   * The captured root this live frame reads. A held root is immutable, so two
   * frames with the same live root compose equal palettes. A memo that outlives
   * the frame must compare inputRevision too: exclusive writes may reuse its page.
   */
  inputRoot(): object | undefined {
    return this.#state === undefined ? undefined : this.#page;
  }

  historyCompatible(previous: SkinInputFrame, slot: number): boolean {
    const inputs = this.liveSlot(slot);
    return this.available(slot) && this.#historyCompatible(inputs, previous, slot);
  }
  /** History compatibility once the current pose is known to be available. */
  #historyCompatible(inputs: GpuInputArena, previous: SkinInputFrame, slot: number): boolean {
    previous.live();
    if (this.#state !== previous.#state || !previous.available(slot)) return false;
    const binding = find(this.#page, BINDINGS, slot);
    const prior = find(previous.#page, BINDINGS, slot);
    if (binding === undefined || binding !== prior) return false;
    const skeletonSlot = inputs.readWord(binding.address + 2);
    return (
      find(this.#page, SKELETONS, skeletonSlot) === find(previous.#page, SKELETONS, skeletonSlot)
    );
  }
  /** Transfer a submitted frame's input lifetime to history/completion without per-Binding pins. */
  retain(): SkinInputFrame {
    const inputs = this.live();
    return retainFrame(inputs, this.#state as State, this.#page, this.inputRevision);
  }
  release(): void {
    const state = this.#state;
    if (state === undefined) return;
    const inputs = this.#inputs as GpuInputArena,
      page = this.#page;
    this.#inputs = undefined;
    this.#state = undefined;
    this.#page = undefined;
    this.#boundsMemo.clear();
    state.frames--;
    retirePage(inputs, state, page);
  }
}
