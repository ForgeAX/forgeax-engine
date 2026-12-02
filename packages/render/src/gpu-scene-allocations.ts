import { dynamicCapacity, shouldShrinkCapacity } from './dynamic-capacity';
import { GPU_SCENE_PRIMITIVE_FLAGS } from './gpu-scene-row-encoding';
import { type InstanceOrdinalOrder, matchInstanceOrdinals } from './instance-generations';
import type { GpuSceneMotion, RenderSceneSlot } from './scene/render-scene-types';
import type { StableRangeAllocator } from './stable-range-allocator';

type AddressRun = { first: number; count: number };

export class GpuScenePreviousRows {
  private readonly runs: AddressRun[] = [];
  private capacity = 0;
  private used = 0;
  private run = 0;
  private next = 0;
  private after = 0;
  private smallSubmissions = 0;
  private repack = -1;

  constructor(private readonly allocator: StableRangeAllocator) {}

  take(): number {
    this.used++;
    if (this.next < this.after) return this.next++;
    const reserved = this.runs[this.run];
    if (reserved !== undefined) {
      this.run++;
      this.next = reserved.first + 1;
      this.after = reserved.first + reserved.count;
      return reserved.first;
    }
    const row = this.allocator.allocate(1);
    const tail = this.runs[this.run - 1];
    if (tail !== undefined && tail.count < 1024 && row === tail.first + tail.count) tail.count++;
    else {
      this.runs.push({ first: row, count: 1 });
      this.run++;
    }
    this.capacity++;
    return row;
  }

  sourceReleased(): void {
    if (this.repack < 0) this.repack = 0;
  }

  submitted(): boolean {
    const demand = this.used;
    this.run = this.next = this.after = this.used = 0;
    let released = false;
    if (this.repack >= 0) {
      const end = Math.min(this.repack + 32, this.runs.length);
      while (this.repack < end) {
        const range = this.runs[this.repack++] as AddressRun;
        const start = this.allocator.moveScratchLower(range.first, range.count);
        released ||= start !== range.first;
        range.first = start;
      }
      if (this.repack >= this.runs.length) this.repack = -1;
    }
    if (!shouldShrinkCapacity(demand, this.capacity)) {
      this.smallSubmissions = 0;
      return released;
    }
    if (++this.smallSubmissions < 16) return released;
    const keep = dynamicCapacity(demand);
    for (let i = 0; i < 32 && this.capacity > keep; i++) {
      const tail = this.runs[this.runs.length - 1] as AddressRun;
      const count = Math.min(tail.count, this.capacity - keep);
      tail.count -= count;
      this.allocator.release(tail.first + tail.count, count);
      if (tail.count === 0) this.runs.pop();
      this.capacity -= count;
      released = true;
    }
    return released;
  }

  clear(): void {
    this.runs.length = 0;
    this.repack = -1;
    this.run = this.next = this.after = this.used = this.capacity = this.smallSubmissions = 0;
  }
}

export type GpuSceneTemporalSnapshot = Readonly<GpuSceneMotion>;

export function previousInstanceOrdinals(
  current: NonNullable<RenderSceneSlot['snapshot']['instances']> | undefined,
  temporal: GpuSceneTemporalSnapshot | undefined,
): InstanceOrdinalOrder | undefined {
  const previous = temporal?.previousInstances;
  const currentGenerations = current?.generations;
  const previousGenerations = previous?.generations;
  if (
    temporal?.motionValid !== true ||
    current === undefined ||
    previous === undefined ||
    currentGenerations === undefined ||
    previousGenerations === undefined ||
    currentGenerations.length !== current.instanceCount ||
    previousGenerations.length !== previous.instanceCount ||
    current.transforms.length < current.instanceCount * 16 ||
    previous.transforms.length < previous.instanceCount * 16
  )
    return undefined;
  return temporal.instanceOrderGenerations === currentGenerations &&
    temporal.instanceOrder !== undefined
    ? temporal.instanceOrder
    : matchInstanceOrdinals(currentGenerations, previousGenerations);
}

export function instanceIdentityChanged(
  resident: Uint32Array | undefined,
  current: Uint32Array | undefined,
  ordinal: number,
): boolean {
  return resident === undefined || current === undefined
    ? resident !== current
    : resident[ordinal] !== current[ordinal];
}

export function primitiveTemporalFlags(
  resetPrevious: boolean,
  temporal: GpuSceneTemporalSnapshot | undefined,
): number {
  if (temporal === undefined) return 0;
  return (
    (temporal.reactive ? GPU_SCENE_PRIMITIVE_FLAGS.reactive : 0) |
    (resetPrevious || !temporal.motionValid ? GPU_SCENE_PRIMITIVE_FLAGS.motionInvalid : 0)
  );
}

export interface SlotAllocation<Mesh, Ranges> {
  readonly mesh: Mesh | undefined;
  readonly recordIndex: number;
  readonly instanceStart: number;
  readonly instanceCount: number;
  readonly transformStart: number;
  readonly instanceTransformStart: number;
  readonly instanceCapacity: number;
  readonly materialRanges: Ranges;
}

export interface PrimitiveAllocationResidency {
  invalidated: boolean;
}

const ALLOC_RECORD = 0,
  ALLOC_INSTANCE_START = 1,
  ALLOC_INSTANCE_COUNT = 2,
  ALLOC_TRANSFORM_START = 3,
  ALLOC_INSTANCE_TRANSFORM_START = 4,
  ALLOC_INSTANCE_CAPACITY = 5,
  ALLOC_WIDTH = 6;

export const SlotWrite = { pose: 0, instances: 1, full: 2, reset: 3 } as const;
export type SlotWrite = (typeof SlotWrite)[keyof typeof SlotWrite];

function growU32(source: Uint32Array, length: number): Uint32Array<ArrayBuffer> {
  const next = new Uint32Array(length);
  next.set(source);
  return next;
}

/** Slot-indexed GPU Scene allocations as numeric columns plus interned Mesh/range columns. */
export class PrimitiveAllocations<Mesh, Ranges> {
  private columns = new Uint32Array(64 * ALLOC_WIDTH);
  private slotStamps = new Uint32Array(64);
  private writeClasses = new Uint32Array(64);
  private writeEpoch = 0;
  private meshes: (Mesh | undefined)[] = [];
  private ranges: (Ranges | undefined)[] = [];
  private publications: Float64Array | undefined;
  private readonly residencies = new Map<number, PrimitiveAllocationResidency>();
  private nextStamp = 0;
  private count = 0;

  get size(): number {
    return this.count;
  }
  has(slot: number): boolean {
    return Boolean(this.slotStamps[slot]);
  }
  private field(slot: number, column: number): number | undefined {
    return this.has(slot) ? this.columns[slot * ALLOC_WIDTH + column] : undefined;
  }
  recordIndex(slot: number): number | undefined {
    return this.field(slot, ALLOC_RECORD);
  }
  stamp(slot: number): number {
    return this.slotStamps[slot] ?? 0;
  }
  materialRanges(slot: number): Ranges | undefined {
    return this.ranges[slot];
  }
  instanceStart(slot: number): number | undefined {
    return this.field(slot, ALLOC_INSTANCE_START);
  }
  instanceCount(slot: number): number {
    return this.field(slot, ALLOC_INSTANCE_COUNT) ?? 0;
  }
  transformStart(slot: number): number | undefined {
    return this.field(slot, ALLOC_TRANSFORM_START);
  }
  instanceTransformStart(slot: number): number | undefined {
    return this.field(slot, ALLOC_INSTANCE_TRANSFORM_START);
  }
  get(slot: number): SlotAllocation<Mesh, Ranges> | undefined {
    if (!this.has(slot)) return undefined;
    const base = slot * ALLOC_WIDTH;
    const columns = this.columns;
    return {
      mesh: this.meshes[slot],
      recordIndex: columns[base + ALLOC_RECORD] as number,
      instanceStart: columns[base + ALLOC_INSTANCE_START] as number,
      instanceCount: columns[base + ALLOC_INSTANCE_COUNT] as number,
      transformStart: columns[base + ALLOC_TRANSFORM_START] as number,
      instanceTransformStart: columns[base + ALLOC_INSTANCE_TRANSFORM_START] as number,
      instanceCapacity: columns[base + ALLOC_INSTANCE_CAPACITY] as number,
      materialRanges: this.ranges[slot] as Ranges,
    };
  }
  set(
    slot: number,
    allocation: SlotAllocation<Mesh, Ranges>,
    residency?: PrimitiveAllocationResidency,
  ): void {
    if (!Number.isSafeInteger(slot) || slot < 0)
      throw new RangeError('GPU Scene allocations are addressed by non-negative slots');
    this.ensure(slot);
    this.invalidateResidency(slot);
    if (residency !== undefined) this.residencies.set(slot, residency);
    if (this.publications !== undefined) this.publications[slot] = 0;
    const base = slot * ALLOC_WIDTH;
    const columns = this.columns;
    columns[base + ALLOC_RECORD] = allocation.recordIndex;
    columns[base + ALLOC_INSTANCE_START] = allocation.instanceStart;
    columns[base + ALLOC_INSTANCE_COUNT] = allocation.instanceCount;
    columns[base + ALLOC_TRANSFORM_START] = allocation.transformStart;
    columns[base + ALLOC_INSTANCE_TRANSFORM_START] = allocation.instanceTransformStart;
    columns[base + ALLOC_INSTANCE_CAPACITY] = allocation.instanceCapacity;
    this.meshes[slot] = allocation.mesh;
    this.ranges[slot] = allocation.materialRanges;
    if (!this.has(slot)) this.count++;
    this.nextStamp = (this.nextStamp % 0xfffffffe) + 1;
    this.slotStamps[slot] = this.nextStamp;
  }
  resizeInstances(slot: number, instanceCount: number): void {
    if (!this.has(slot)) throw new RangeError('GPU Scene allocation unavailable');
    const base = slot * ALLOC_WIDTH;
    if (instanceCount > (this.columns[base + ALLOC_INSTANCE_CAPACITY] as number))
      throw new RangeError('GPU Scene instance resize exceeds the reserved capacity');
    this.columns[base + ALLOC_INSTANCE_COUNT] = instanceCount;
    if (this.publications !== undefined) this.publications[slot] = 0;
  }
  beginWrites(): void {
    if (this.writeEpoch === 0xfffffffc) {
      this.writeClasses.fill(0);
      this.writeEpoch = 0;
    }
    this.writeEpoch += 4;
  }
  requireWrite(slot: number, kind: SlotWrite): void {
    const next = this.writeEpoch + kind;
    if ((this.writeClasses[slot] ?? 0) < next) this.writeClasses[slot] = next;
  }
  writeClass(slot: number): SlotWrite {
    const mark = this.writeClasses[slot] ?? 0;
    return mark < this.writeEpoch ? SlotWrite.pose : ((mark & 3) as SlotWrite);
  }
  prepareSlot(slot: number): void {
    this.ensure(slot);
    this.publications ??= new Float64Array(this.slotStamps.length);
  }
  acceptPublication(slot: number, version: number): void {
    if (!this.has(slot)) throw new RangeError('GPU Scene allocation unavailable');
    this.publications ??= new Float64Array(this.slotStamps.length);
    this.publications[slot] = version;
  }
  publicationVersion(slot: number): number {
    return this.publications?.[slot] ?? 0;
  }
  delete(slot: number): void {
    if (!this.has(slot)) return;
    this.invalidateResidency(slot);
    this.slotStamps[slot] = 0;
    if (this.publications !== undefined) this.publications[slot] = 0;
    this.meshes[slot] = undefined;
    this.ranges[slot] = undefined;
    this.count--;
  }
  *keys(): Generator<number> {
    const stamps = this.slotStamps;
    for (let slot = 0; slot < stamps.length && this.count > 0; slot++)
      if (stamps[slot] !== 0) yield slot;
  }
  clear(): void {
    for (const residency of this.residencies.values()) residency.invalidated = true;
    this.residencies.clear();
    this.columns = new Uint32Array(0);
    this.slotStamps = new Uint32Array(0);
    this.writeClasses = new Uint32Array(0);
    this.writeEpoch = 0;
    this.publications = undefined;
    this.meshes = [];
    this.ranges = [];
    this.count = 0;
  }
  private invalidateResidency(slot: number): void {
    const residency = this.residencies.get(slot);
    if (residency === undefined) return;
    residency.invalidated = true;
    this.residencies.delete(slot);
  }
  private ensure(slot: number): void {
    if (slot < this.slotStamps.length) return;
    let capacity = Math.max(64, this.slotStamps.length);
    while (capacity <= slot) capacity *= 2;
    this.slotStamps = growU32(this.slotStamps, capacity);
    this.writeClasses = growU32(this.writeClasses, capacity);
    if (this.publications !== undefined) {
      const publications = new Float64Array(capacity);
      publications.set(this.publications);
      this.publications = publications;
    }
    this.columns = growU32(this.columns, capacity * ALLOC_WIDTH);
  }
}
