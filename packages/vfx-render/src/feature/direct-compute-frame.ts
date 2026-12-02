import type { RenderFeatureWork } from '@forgeax/engine-render';
import type { VfxArenaRange } from './instance-arena';
import { COUNTERS_BYTES } from './plan-declarations';

type Resource = RenderFeatureWork['resources'][number];
type Pass = RenderFeatureWork['passes'][number];
type Copy = Extract<Pass, { kind: 'copy' }>['copies'][number];
type Dispatch = Extract<Pass, { kind: 'compute' }>['dispatches'][number];

interface JobInput {
  program: string;
  ranges: readonly VfxArenaRange[];
  entries: readonly string[];
  runtime: ArrayBufferView;
  customStride: number;
}

interface Bucket {
  readonly program: string;
  readonly ranges: readonly VfxArenaRange[];
  readonly entries: readonly string[];
  bytes: Uint8Array;
  words: Uint32Array;
  count: number;
}

const JOB_BYTES = 352;
const TABLE_BYTES = 16 * JOB_BYTES;
const JOB_STRIDES_PREFIX = [112, 4, COUNTERS_BYTES, 20, 4, 4] as const;

const rangeKeys = new WeakMap<readonly VfxArenaRange[], string>();
const entryKeys = new WeakMap<readonly string[], string>();
function memoKey<T extends object>(
  cache: WeakMap<T, string>,
  list: T,
  build: (value: T) => string,
) {
  let key = cache.get(list);
  if (key === undefined) {
    key = build(list);
    if (Object.isFrozen(list)) cache.set(list, key);
  }
  return key;
}

function getOrCreate<K, V>(map: Map<K, V>, key: K, create: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = create();
    map.set(key, value);
  }
  return value;
}

interface Buckets {
  readonly list: Bucket[];
  readonly index: Map<string, Map<string, Map<string, Bucket>>>;
}
const createBuckets = (): Buckets => ({ list: [], index: new Map() });
interface Wave {
  readonly resets: Copy[];
  readonly buckets: Buckets;
}

/** Combine per-frame runtime transfers into arena-slab compute packets. */
export function createVfxDirectComputeFrame() {
  const waves = new Map<number, Wave>();
  const views = new Map<string, Buckets>();
  let nextPacket = 0;
  const append = (buckets: Buckets, input: JobInput) => {
    if (input.entries.length === 0) return;
    const byRanges = getOrCreate(buckets.index, input.program, () => new Map());
    const ranges = memoKey(rangeKeys, input.ranges, (list) => list.map((r) => r.name).join('|'));
    const byEntries = getOrCreate(byRanges, ranges, () => new Map());
    const entries = memoKey(entryKeys, input.entries, (list) => list.join(','));
    const bucket = getOrCreate(byEntries, entries, () => {
      const bytes = new Uint8Array(JOB_BYTES);
      const created: Bucket = {
        program: input.program,
        ranges: input.ranges,
        entries: input.entries,
        bytes,
        words: new Uint32Array(bytes.buffer),
        count: 0,
      };
      buckets.list.push(created);
      return created;
    });
    if (bucket.count >= 16) throw new RangeError('Direct VFX packet exceeds its arena slab');
    const at = bucket.count++ * JOB_BYTES;
    if (at + JOB_BYTES > bucket.bytes.byteLength) {
      const grown = new Uint8Array(Math.min(TABLE_BYTES, bucket.bytes.byteLength * 2));
      grown.set(bucket.bytes);
      bucket.bytes = grown;
      bucket.words = new Uint32Array(grown.buffer);
    }
    const { runtime, ranges: r } = input;
    bucket.bytes.set(
      runtime instanceof Uint8Array
        ? runtime
        : new Uint8Array(runtime.buffer, runtime.byteOffset, runtime.byteLength),
      at,
    );
    if (r.length !== JOB_STRIDES_PREFIX.length + 1)
      throw new RangeError('Unaligned direct VFX range');
    const words = bucket.words,
      offsets = (at + 320) >> 2;
    for (let i = 0; i < r.length; i++) {
      const range = r[i],
        stride = i < JOB_STRIDES_PREFIX.length ? JOB_STRIDES_PREFIX[i] : input.customStride;
      if (
        range === undefined ||
        stride === undefined ||
        !Number.isSafeInteger(range.offset / stride)
      )
        throw new RangeError('Unaligned direct VFX range');
      words[offsets + i] = range.offset / stride;
    }
    words[offsets + 7] = 1;
  };
  const control = 'vfx.batch-job-control';
  const emit = (buckets: Buckets, resources: Resource[], pending: Map<string, Dispatch[]>) => {
    for (const bucket of buckets.list) {
      const name = `vfx.batch-job-${nextPacket++}`,
        table = `${name}.table`,
        bindings = `${name}.bindings`;
      resources.push(
        {
          kind: 'buffer',
          name: table,
          size: TABLE_BYTES,
          usage: ['storage'],
          data: bucket.bytes.subarray(0, bucket.count * JOB_BYTES),
        },
        {
          kind: 'compute-bindings',
          name: bindings,
          program: bucket.program,
          entries: [
            ...[0, 2, 3, 4, 5, 6, 11].map((binding, i) => {
              const range = bucket.ranges[i];
              if (range === undefined) throw new RangeError('Missing direct VFX range');
              return { binding, resource: range.name };
            }),
            { binding: 1, resource: table },
            { binding: 12, resource: control },
          ],
        },
      );
      const dispatches = getOrCreate(pending, bucket.program, () => []);
      for (const entryPoint of bucket.entries)
        dispatches.push({ kind: 'direct', entryPoint, bindings, workgroups: [1, bucket.count] });
    }
  };
  const flush = (pending: Map<string, Dispatch[]>, passes: Pass[], scope: string) => {
    for (const [program, dispatches] of pending) {
      const bindings = dispatches[0]?.bindings;
      if (bindings === undefined) throw new Error('Missing direct VFX dispatch binding');
      passes.push({
        kind: 'compute',
        name: `vfx.batch-${scope}-${nextPacket++}`,
        program,
        bindings,
        dispatches,
      });
    }
    pending.clear();
  };
  return {
    simulation(input: JobInput & { tick: number; reset: readonly Copy[] }) {
      const wave = getOrCreate(waves, input.tick, () => ({ resets: [], buckets: createBuckets() }));
      wave.resets.push(...input.reset);
      append(wave.buckets, input);
    },
    projection(view: string, input: JobInput) {
      append(getOrCreate(views, view, createBuckets), input);
    },
    finishFrame(resources: Resource[], passes: Pass[]) {
      if (waves.size === 0 && views.size === 0) return;
      resources.push({
        kind: 'buffer',
        name: control,
        size: 16,
        usage: ['uniform'],
        data: new Uint32Array(4),
      });
      const pending = new Map<string, Dispatch[]>();
      for (const [tick, wave] of [...waves].sort((a, b) => a[0] - b[0])) {
        if (wave.resets.length) {
          flush(pending, passes, 'frame');
          passes.push({ kind: 'copy', name: `vfx.batch-reset-${tick}`, copies: wave.resets });
        }
        emit(wave.buckets, resources, pending);
      }
      flush(pending, passes, 'frame');
    },
    finishView(view: string, resources: Resource[], passes: Pass[]) {
      const buckets = views.get(view);
      if (buckets === undefined) return;
      const pending = new Map<string, Dispatch[]>();
      emit(buckets, resources, pending);
      flush(pending, passes, 'view');
    },
  };
}
