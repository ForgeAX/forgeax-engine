import type { RenderFeatureWork } from '@forgeax/engine-render';
import {
  isOwnedRenderFeatureProgramData,
  ownRenderFeatureProgramData,
} from '@forgeax/engine-render/internal';

type Resource = RenderFeatureWork['resources'][number];
type BufferResource = Extract<Resource, { readonly kind: 'buffer' }>;
type Bindings = Extract<Resource, { readonly kind: 'compute-bindings' }>;
type ArenaBuffer = Omit<BufferResource, 'uploads'> & {
  uploads?: { offset: number; data: ArrayBufferView }[];
};
export interface VfxArenaInstance {
  readonly prefix: string;
  readonly owner: string;
  readonly program: string;
}
export interface VfxArenaRange {
  readonly name: string;
  readonly offset: number;
  readonly size: number;
  readonly owner: string;
  readonly source: string;
  readonly scope: string;
  readonly layout: Layout;
  readonly slot: number;
  /** Lease key (`scope:source`), built once with the lease. */
  readonly lease: string;
}
/** Arena-private lease state carried on the same range object. */
interface Range extends VfxArenaRange {
  /** Set once the lease is deleted; a released range is never valid again. */
  released: boolean;
  /** Serial of the last retained frame that confirmed this lease. */
  retained: number;
}
function retainedStride(size: number, alignment: number, elementStride: number): number {
  if (!Number.isSafeInteger(elementStride) || elementStride <= 0) return NaN;
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const multiple = (alignment / gcd(alignment, elementStride)) * elementStride;
  return Math.ceil(size / multiple) * multiple;
}

function arenaBufferLimit(
  limits: Readonly<Partial<GPUSupportedLimits>> | undefined,
  usage: BufferResource['usage'],
): number {
  const maximum = limits?.maxBufferSize ?? 256 * 1024 * 1024;
  return usage.includes('storage')
    ? Math.min(maximum, limits?.maxStorageBufferBindingSize ?? 128 * 1024 * 1024)
    : maximum;
}

interface Layout {
  readonly id: number;
  readonly size: number;
  readonly stride: number;
  readonly capacity: number;
  readonly usage: BufferResource['usage'];
  readonly slots: (Range | undefined)[];
  lastUsed: number;
}

const ARENA_BINDING_VALUES = ['runtime', 'instances'] as const;
type BindingValues = Extract<Resource, { readonly kind: 'graphics-bindings' }>['values'];
/**
 * Arena-mapped values of one frozen producer values object, reused while the
 * mapped physical names match. Keyed weakly by the producer's own object.
 */
const mappedBindingValues = new WeakMap<
  object,
  {
    readonly runtime: string | undefined;
    readonly instances: string | undefined;
    readonly values: BindingValues;
  }
>();

function sameUsage(range: VfxArenaRange, resource: BufferResource): boolean {
  const usage = range.layout.usage;
  if (usage.length !== resource.usage.length) return false;
  for (let index = 0; index < usage.length; index++)
    if (usage[index] !== resource.usage[index]) return false;
  return true;
}

function remapEntries<T>(entries: readonly T[], remap: (entry: T) => T): readonly T[] {
  let changed: T[] | undefined;
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index] as T;
    const mapped = remap(entry);
    if (changed === undefined && mapped !== entry) changed = entries.slice(0, index);
    changed?.push(mapped);
  }
  return changed ?? entries;
}

/** Fixed slabs never relocate live simulation state when the roster grows. */
export function createVfxInstanceArena() {
  let generation: number | undefined;
  let serial = 0;
  let nextId = 0;
  const layouts = new Map<string, Layout>();
  const leases = new Map<string, Range>();
  // Scope -> binding resource name -> the last remapped declaration.
  let bindingLayouts = new Map<
    string,
    Map<string, { readonly source: Bindings; readonly resource: Bindings }>
  >();
  let spareBindingLayouts: typeof bindingLayouts = new Map();
  type FrameInput = {
    readonly liveOwners: ReadonlySet<string>;
    readonly generation: number;
    readonly limits?: Readonly<Partial<GPUSupportedLimits>>;
  };
  /**
   * Leases by scope and source name, maintained only when a lease is created
   * or deleted. Retaining a steady roster writes one serial per range; it no
   * longer rebuilds lease keys or per-frame lookup maps. A lookup accepts a
   * range only when the current retained frame confirmed it.
   */
  const leaseIndex = new Map<string, Map<string, Range>>();
  /** Serial of the open retained frame, consumed by the next pack. */
  let retainedSerial: number | undefined;
  // Per-pack scratch, cleared where it is filled. Nothing escapes a pack.
  const packInstances = new Map<string, VfxArenaInstance>();
  const packInstanceByName = new Map<string, VfxArenaInstance | undefined>();
  const packShared = new Map<string, Range>();
  const packLocal = new Map<string, Range>();
  const packArenas = new Map<string, ArenaBuffer>();
  const viewScopeKeys = new Map<string, string>();
  const viewScopeKey = (view: string) => {
    let key = viewScopeKeys.get(view);
    if (key === undefined) {
      if (viewScopeKeys.size >= 64) viewScopeKeys.clear();
      key = `view:${view}`;
      viewScopeKeys.set(view, key);
    }
    return key;
  };
  const addLease = (range: Range) => {
    leases.set(range.lease, range);
    let scoped = leaseIndex.get(range.scope);
    if (scoped === undefined) {
      scoped = new Map();
      leaseIndex.set(range.scope, scoped);
    }
    scoped.set(range.source, range);
  };
  const dropLease = (range: Range) => {
    leases.delete(range.lease);
    range.released = true;
    const scoped = leaseIndex.get(range.scope);
    if (scoped?.get(range.source) !== range) return;
    scoped.delete(range.source);
    if (scoped.size === 0) leaseIndex.delete(range.scope);
  };
  const begin = (input: FrameInput) => {
    if (generation !== input.generation) {
      generation = input.generation;
      layouts.clear();
      leases.forEach((lease) => {
        lease.released = true;
      });
      leases.clear();
      leaseIndex.clear();
      bindingLayouts.clear();
      nextId = 0;
    }
    serial += 1;
    leases.forEach((lease) => {
      if (input.liveOwners.has(lease.owner)) return;
      lease.layout.slots[lease.slot] = undefined;
      dropLease(lease);
    });
  };
  const pack = (input: {
    readonly work: readonly RenderFeatureWork[];
    readonly instances: readonly VfxArenaInstance[];
    readonly liveOwners: ReadonlySet<string>;
    readonly generation: number;
    /** Consume stock per-frame commands; never pass cached or borrowed commands. */
    readonly transferPasses?: boolean;
    readonly limits?: Readonly<Partial<GPUSupportedLimits>>;
  }): readonly RenderFeatureWork[] => {
    const retainedFrame = retainedSerial;
    if (retainedFrame === undefined) begin(input);
    const instances = packInstances;
    instances.clear();
    for (const row of input.instances) instances.set(row.prefix, row);
    // Resource names repeat across the works of one pack; resolve each once.
    const instanceByName = packInstanceByName;
    instanceByName.clear();
    const resolveInstance = (name: string) => {
      const marker = name.indexOf('.e-');
      const end = marker < 0 ? -1 : name.indexOf('.', marker + 3);
      if (end >= 0) return instances.get(name.slice(0, end));
      // Internal tests and non-stock naming keep the exact prefix boundary.
      return input.instances.find((row) => name.startsWith(`${row.prefix}.`));
    };
    const instanceFor = (name: string) => {
      if (instanceByName.has(name)) return instanceByName.get(name);
      const instance = resolveInstance(name);
      instanceByName.set(name, instance);
      return instance;
    };
    const uniformAlignment = input.limits?.minUniformBufferOffsetAlignment ?? 256;
    const storageAlignment = input.limits?.minStorageBufferOffsetAlignment ?? 256;
    retainedSerial = undefined;
    const retainedFrameIndex = retainedFrame === undefined ? undefined : leaseIndex.get('frame');
    const retainedRange = (index: Map<string, Range> | undefined, name: string) => {
      const range = index?.get(name);
      return range !== undefined && !range.released && range.retained === retainedFrame
        ? range
        : undefined;
    };
    // Ordinary arena declarations of this pack. Retained ranges are read from
    // the persistent index instead of being copied into per-frame maps.
    const shared = packShared;
    shared.clear();
    // The previous pack stays readable while the alternate table is refilled.
    const nextBindingLayouts = spareBindingLayouts;
    nextBindingLayouts.clear();
    const packed = input.work.map((work): RenderFeatureWork => {
      const scope = work.scope === 'frame' ? 'frame' : viewScopeKey(work.scope.view);
      let local = shared;
      if (work.scope !== 'frame') {
        local = packLocal;
        local.clear();
      }
      const retainedLocal =
        retainedFrame === undefined
          ? undefined
          : work.scope === 'frame'
            ? retainedFrameIndex
            : leaseIndex.get(scope);
      const arenas = packArenas;
      arenas.clear();
      const resources: Resource[] = [];
      const previousBindings = bindingLayouts.get(scope);
      let nextScopeBindings = nextBindingLayouts.get(scope);
      if (nextScopeBindings === undefined) {
        nextScopeBindings = new Map();
        nextBindingLayouts.set(scope, nextScopeBindings);
      }
      const keptBindings = nextScopeBindings;
      for (const resource of work.resources) {
        if (resource.kind !== 'buffer') continue;
        const instance = instanceFor(resource.name);
        const alignment = resource.usage.includes('uniform') ? uniformAlignment : storageAlignment;
        const stride = Math.ceil(resource.size / alignment) * alignment;
        const capacity = Math.min(
          16,
          Math.floor(arenaBufferLimit(input.limits, resource.usage) / stride),
        );
        // Unknown/provider resources retain ordinary admission and observation.
        if (
          instance === undefined ||
          !Number.isSafeInteger(resource.size) ||
          resource.size <= 0 ||
          !Number.isSafeInteger(stride) ||
          stride <= 0 ||
          capacity < 2 ||
          resource.uploads !== undefined ||
          (resource.data !== undefined &&
            (resource.data.byteLength > resource.size || resource.data.byteLength % 4 !== 0))
        ) {
          resources.push(resource);
          continue;
        }
        // The scope/source index names exactly the lease `${scope}:${name}`.
        let range = leaseIndex.get(scope)?.get(resource.name);
        if (range !== undefined && (range.size !== resource.size || !sameUsage(range, resource))) {
          range.layout.slots[range.slot] = undefined;
          dropLease(range);
          range = undefined;
        }
        if (range === undefined) {
          const leaseKey = `${scope}:${resource.name}`;
          const role = resource.name.slice(instance.prefix.length);
          const layoutKey = JSON.stringify([
            instance.program,
            scope,
            role,
            resource.size,
            resource.usage,
          ]);
          let layout = layouts.get(layoutKey);
          if (layout === undefined) {
            layout = {
              id: nextId++,
              size: resource.size,
              stride,
              capacity,
              usage: [...resource.usage],
              slots: [],
              lastUsed: serial,
            };
            layouts.set(layoutKey, layout);
          }
          let slot = layout.slots.indexOf(undefined);
          if (slot < 0) slot = layout.slots.length;
          range = {
            name: `vfx.arena-${layout.id}.slab-${Math.floor(slot / layout.capacity)}`,
            offset: (slot % layout.capacity) * layout.stride,
            size: resource.size,
            owner: instance.owner,
            source: resource.name,
            scope,
            layout,
            slot,
            lease: leaseKey,
            released: false,
            retained: -1,
          };
          layout.slots[slot] = range;
          addLease(range);
        }
        range.layout.lastUsed = serial;
        local.set(resource.name, range);
        let arena = arenas.get(range.name);
        if (arena === undefined) {
          arena = {
            kind: 'buffer',
            name: range.name,
            size: range.layout.stride * range.layout.capacity,
            usage: range.layout.usage,
          };
          arenas.set(range.name, arena);
        }
        if (resource.data !== undefined) {
          arena.uploads ??= [];
          arena.uploads.push({ offset: range.offset, data: resource.data });
        }
      }
      const range = (name: string) =>
        local.get(name) ??
        retainedRange(retainedLocal, name) ??
        (work.scope === 'frame'
          ? undefined
          : (shared.get(name) ?? retainedRange(retainedFrameIndex, name)));
      const at = (name: string, offset = 0, size?: number) => {
        const mapped = range(name);
        if (
          mapped !== undefined &&
          (!Number.isSafeInteger(offset) ||
            offset < 0 ||
            offset > mapped.size ||
            (size !== undefined &&
              (!Number.isSafeInteger(size) || size <= 0 || size > mapped.size - offset)))
        ) {
          // Internal stock declarations must not gain access to a neighbouring slot.
          throw new RangeError(`Invalid owned VFX arena range: ${name}`);
        }
        return mapped;
      };
      for (const arena of arenas.values()) resources.push(arena);
      for (const resource of work.resources) {
        if (resource.kind === 'buffer') continue;
        if (resource.kind === 'compute-bindings') {
          if (!resource.entries.some((entry) => range(entry.resource) !== undefined)) {
            resources.push(resource);
            continue;
          }
          const previous = previousBindings?.get(resource.name);
          if (
            previous?.source === resource &&
            resource.entries.every((entry, index) => {
              const mapped = at(entry.resource, entry.offset, entry.size);
              const old = previous.resource.entries[index];
              return (
                old !== undefined &&
                old.resource === (mapped?.name ?? entry.resource) &&
                (old.offset ?? 0) === (mapped?.offset ?? 0) + (entry.offset ?? 0) &&
                old.size ===
                  (entry.size ??
                    (mapped === undefined ? undefined : mapped.size - (entry.offset ?? 0)))
              );
            })
          ) {
            resources.push(previous.resource);
            keptBindings.set(resource.name, previous);
            continue;
          }
          const next: Bindings = {
            ...resource,
            entries: resource.entries.map((entry) => {
              const mapped = at(entry.resource, entry.offset, entry.size);
              return mapped === undefined
                ? entry
                : {
                    ...entry,
                    resource: mapped.name,
                    offset: mapped.offset + (entry.offset ?? 0),
                    size: entry.size ?? mapped.size - (entry.offset ?? 0),
                  };
            }),
          };
          const owned = isOwnedRenderFeatureProgramData(resource)
            ? ownRenderFeatureProgramData(next)
            : next;
          resources.push(owned);
          if (isOwnedRenderFeatureProgramData(resource))
            keptBindings.set(resource.name, {
              source: resource,
              resource: owned,
            });
        } else if (
          (resource.kind === 'vertex-data' || resource.kind === 'index-data') &&
          resource.buffer !== undefined
        ) {
          const mapped = at(resource.buffer, resource.offset, resource.size);
          resources.push(
            mapped === undefined
              ? resource
              : {
                  ...resource,
                  buffer: mapped.name,
                  offset: mapped.offset + (resource.offset ?? 0),
                  size: resource.size ?? mapped.size - (resource.offset ?? 0),
                },
          );
        } else if (resource.kind === 'graphics-bindings') {
          const source = resource.values;
          const runtimeName = source.runtime;
          const instancesName = source.instances;
          const runtime = typeof runtimeName === 'string' ? range(runtimeName)?.name : undefined;
          const instances =
            typeof instancesName === 'string' ? range(instancesName)?.name : undefined;
          if (runtime === undefined && instances === undefined) {
            resources.push(resource);
            continue;
          }
          const prior = mappedBindingValues.get(source);
          if (prior !== undefined && prior.runtime === runtime && prior.instances === instances) {
            resources.push({ ...resource, values: prior.values });
            continue;
          }
          const values: Record<string, unknown> = { ...source };
          for (const key of ARENA_BINDING_VALUES) {
            const mapped = key === 'runtime' ? runtime : instances;
            if (mapped !== undefined) values[key] = mapped;
          }
          const remapped = values as BindingValues;
          if (Object.isFrozen(source)) {
            Object.freeze(remapped);
            mappedBindingValues.set(source, { runtime, instances, values: remapped });
          }
          resources.push({ ...resource, values: remapped });
        } else resources.push(resource);
      }
      const passes = remapEntries(work.passes, (pass) => {
        if (pass.kind === 'copy') {
          const copies = remapEntries(pass.copies, (copy) => {
            const source = at(copy.source, copy.sourceOffset, copy.size),
              destination = at(copy.destination, copy.destinationOffset, copy.size);
            if (input.transferPasses && (source !== undefined || destination !== undefined)) {
              const owned = copy as { -readonly [Key in keyof typeof copy]: (typeof copy)[Key] };
              owned.source = source?.name ?? copy.source;
              owned.destination = destination?.name ?? copy.destination;
              owned.sourceOffset = (source?.offset ?? 0) + (copy.sourceOffset ?? 0);
              owned.destinationOffset = (destination?.offset ?? 0) + (copy.destinationOffset ?? 0);
              return owned;
            }
            return source === undefined && destination === undefined
              ? copy
              : {
                  ...copy,
                  source: source?.name ?? copy.source,
                  destination: destination?.name ?? copy.destination,
                  sourceOffset: (source?.offset ?? 0) + (copy.sourceOffset ?? 0),
                  destinationOffset: (destination?.offset ?? 0) + (copy.destinationOffset ?? 0),
                };
          });
          return copies === pass.copies ? pass : { ...pass, copies };
        }
        if (pass.kind === 'compute') {
          const dispatches = remapEntries(pass.dispatches, (dispatch) => {
            if (dispatch.kind !== 'indirect') return dispatch;
            const mapped = at(dispatch.resource, dispatch.offset, 12);
            if (input.transferPasses && mapped !== undefined) {
              const owned = dispatch as {
                -readonly [Key in keyof typeof dispatch]: (typeof dispatch)[Key];
              };
              owned.resource = mapped.name;
              owned.offset = mapped.offset + dispatch.offset;
              return owned;
            }
            return mapped === undefined
              ? dispatch
              : { ...dispatch, resource: mapped.name, offset: mapped.offset + dispatch.offset };
          });
          return dispatches === pass.dispatches ? pass : { ...pass, dispatches };
        }
        if (pass.kind !== 'raster' && pass.kind !== 'shadow-caster') return pass;
        const draws = remapEntries(pass.draws, (draw) => {
          if (draw.draw.kind !== 'draw-indirect' && draw.draw.kind !== 'draw-indexed-indirect')
            return draw;
          const mapped = at(
            draw.draw.resource,
            draw.draw.offset,
            draw.draw.kind === 'draw-indirect' ? 16 : 20,
          );
          if (input.transferPasses && mapped !== undefined) {
            const owned = draw.draw as {
              -readonly [Key in keyof typeof draw.draw]: (typeof draw.draw)[Key];
            };
            owned.resource = mapped.name;
            owned.offset = mapped.offset + (draw.draw.offset ?? 0);
            return draw;
          }
          return mapped === undefined
            ? draw
            : {
                ...draw,
                draw: {
                  ...draw.draw,
                  resource: mapped.name,
                  offset: mapped.offset + (draw.draw.offset ?? 0),
                },
              };
        });
        return draws === pass.draws ? pass : { ...pass, draws };
      });
      return { ...work, resources, passes };
    });
    layouts.forEach((layout, key) => {
      if (
        layout.lastUsed > serial - 8 ||
        layout.slots.some((slot) => slot !== undefined && input.liveOwners.has(slot.owner))
      )
        return;
      layouts.delete(key);
      leases.forEach((lease) => {
        if (lease.layout === layout) dropLease(lease);
      });
    });
    spareBindingLayouts = bindingLayouts;
    bindingLayouts = nextBindingLayouts;
    return packed;
  };
  return Object.assign(pack, {
    discardRetainedFrame: () => {
      retainedSerial = undefined;
    },
    beginRetainedFrame: (input: FrameInput) => {
      begin(input);
      const frame = serial;
      retainedSerial = frame;
      const retain = (entries: readonly VfxArenaRange[]) => {
        // One emitter's ranges share an owner; test each distinct run once.
        let owner: string | undefined;
        for (const entry of entries) {
          const range = entry as Range;
          if (range.released) return false;
          if (range.owner !== owner) {
            if (!input.liveOwners.has(range.owner)) return false;
            owner = range.owner;
          }
        }
        for (const entry of entries) {
          const range = entry as Range;
          range.layout.lastUsed = frame;
          range.retained = frame;
        }
        return true;
      };
      return {
        retain,
        supports: (size: number, usage: BufferResource['usage'], elementStride = 4) => {
          const alignment = usage.includes('uniform')
            ? (input.limits?.minUniformBufferOffsetAlignment ?? 256)
            : (input.limits?.minStorageBufferOffsetAlignment ?? 256);
          const stride = retainedStride(size, alignment, elementStride);
          return (
            Number.isSafeInteger(size) &&
            size > 0 &&
            Number.isSafeInteger(stride) &&
            stride > 0 &&
            Math.floor(arenaBufferLimit(input.limits, usage) / stride) >= 2
          );
        },
        acquire: (
          instance: VfxArenaInstance,
          name: string,
          size: number,
          usage: BufferResource['usage'],
          scope = 'frame',
          elementStride = 4,
        ): Range => {
          if (!Number.isSafeInteger(elementStride) || elementStride <= 0)
            throw new RangeError('Invalid retained VFX element stride');
          const alignment = usage.includes('uniform')
            ? (input.limits?.minUniformBufferOffsetAlignment ?? 256)
            : (input.limits?.minStorageBufferOffsetAlignment ?? 256);
          const stride = retainedStride(size, alignment, elementStride);
          const key = `${scope}:${name}`;
          let range = leases.get(key);
          if (
            range !== undefined &&
            range.size === size &&
            range.layout.stride === stride &&
            range.owner === instance.owner &&
            range.layout.usage.length === usage.length &&
            usage.every((item, index) => item === range?.layout.usage[index])
          ) {
            retain([range]);
            return range;
          }
          if (range !== undefined) {
            range.layout.slots[range.slot] = undefined;
            dropLease(range);
          }
          const capacity = Math.min(16, Math.floor(arenaBufferLimit(input.limits, usage) / stride));
          if (
            !Number.isSafeInteger(size) ||
            size <= 0 ||
            !Number.isSafeInteger(stride) ||
            stride <= 0 ||
            capacity < 2
          )
            throw new RangeError('Invalid retained VFX arena layout');
          const layoutKey = JSON.stringify([
            instance.program,
            scope,
            name.slice(instance.prefix.length),
            size,
            stride,
            usage,
          ]);
          let layout = layouts.get(layoutKey);
          if (layout === undefined) {
            layout = {
              id: nextId++,
              size,
              stride,
              capacity,
              usage: [...usage],
              slots: [],
              lastUsed: serial,
            };
            layouts.set(layoutKey, layout);
          }
          let slot = layout.slots.indexOf(undefined);
          if (slot < 0) slot = layout.slots.length;
          range = {
            name: `vfx.arena-${layout.id}.slab-${Math.floor(slot / layout.capacity)}`,
            offset: (slot % layout.capacity) * stride,
            size,
            owner: instance.owner,
            source: name,
            scope,
            layout,
            slot,
            lease: key,
            released: false,
            retained: -1,
          };
          layout.slots[slot] = range;
          addLease(range);
          retain([range]);
          return range;
        },
        declaration: (range: Range): BufferResource => ({
          kind: 'buffer',
          name: range.name,
          size: range.layout.stride * range.layout.capacity,
          usage: range.layout.usage,
        }),
      };
    },
  });
}
