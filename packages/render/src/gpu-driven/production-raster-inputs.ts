import { type BindGroup, type Buffer, err, ok, type Result, RhiError } from '@forgeax/engine-rhi';
import type { GpuScene, GpuSceneResourceFrame, GpuSceneTableBindingTarget } from '../gpu-scene';
import type { GpuSceneInputPreparation } from '../gpu-scene-inputs';
import type { MaterialTableBindingPreparation } from '../record/material-bg-assembly-cache';
import type { SkinTaskBinding } from '../record/skin-tasks';
import type { PersistentGpuDrivenState } from '../scene/render-scene';
import type { LiveRasterBatch, LiveRasterCache } from './live-raster';
import {
  type PreparedRasterBundleCache,
  type PreparedRasterWindowPreparation,
  prepareRasterWindows,
} from './prepared-raster-bundle';
import { remapRetainedRasterStorage } from './production-raster-encode';
import type { MaterialAbiRasterAdapter } from './production-raster-material';
import type { ShadowBatchProjections, ShadowProjectionSource } from './production-raster-shadow';
import {
  type GpuRasterInputPreparation,
  type RasterInputDemand,
  rasterInputCurrent,
  rasterInputTarget,
} from './raster-input-bindings';
import type { RetainedRasterEncodes } from './retained-raster-encode';
import { publishReadonlyMap } from './shadow-projection-publication';
import type { GpuDrivenView, ViewStorageTarget } from './view-gpu';
import { bindingPublication, type GpuViewInputPreparation } from './view-input-bindings';

interface ShadowObservation {
  readonly projections: object;
  readonly filtered: object;
  readonly executions: object;
  readonly artifacts: object;
}

/** Borrowed facts from the actual Production, not a second live-batch authority. */
export interface ProductionRasterInputs {
  readonly rigid: MaterialAbiRasterAdapter | undefined;
  readonly skin: MaterialAbiRasterAdapter | undefined;
  readonly main: LiveRasterCache | undefined;
  readonly shadows: ReadonlyMap<string, ShadowBatchProjections>;
  readonly shadowSources: WeakMap<ShadowBatchProjections, ShadowProjectionSource>;
  readonly unchanged: Map<string, ShadowObservation>;
  readonly retained: RetainedRasterEncodes;
}

function stale(): RhiError {
  return RhiError.invalidDescriptor(
    'complete current Production raster input projections and native bundle mappings',
    'finish numeric copying and prepare the actual idle main/shadow recording owners',
  );
}

function sameRows<K, V>(a: ReadonlyMap<K, V>, b: ReadonlyMap<K, V>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) if (b.get(key) !== value) return false;
  return true;
}

function sameOwners(expected: ProductionRasterInputs, now: ProductionRasterInputs): boolean {
  return (
    now.rigid === expected.rigid &&
    now.skin === expected.skin &&
    now.main === expected.main &&
    now.retained === expected.retained &&
    now.shadowSources === expected.shadowSources &&
    now.unchanged === expected.unchanged
  );
}

function sameWindows(
  windows: ReadonlyMap<LiveRasterBatch, LiveRasterBatch['visibleBindGroups']>,
): boolean {
  for (const [live, expected] of windows) if (live.visibleBindGroups !== expected) return false;
  return true;
}

interface CapturedShadowSource {
  readonly source: ShadowProjectionSource;
  readonly facts: ShadowProjectionSource;
}

function sameSources(
  state: ProductionRasterInputs,
  sources: ReadonlyMap<ShadowBatchProjections, CapturedShadowSource>,
): boolean {
  for (const [projection, { source, facts }] of sources) {
    if (state.shadowSources.get(projection) !== source) return false;
    if (Object.keys(source).length !== Object.keys(facts).length) return false;
    for (const key of Object.keys(facts) as (keyof ShadowProjectionSource)[])
      if (source[key] !== facts[key]) return false;
  }
  return true;
}

function captureProjectionFacts(state: ProductionRasterInputs, visible: ReadonlySet<Buffer>) {
  const liveWindows = new Map<LiveRasterBatch, LiveRasterBatch['visibleBindGroups']>();
  const sources = new Map<ShadowBatchProjections, CapturedShadowSource>();
  if (state.main !== undefined && visible.has(state.main.visibleBuffer))
    for (const live of state.main.value) liveWindows.set(live, live.visibleBindGroups);
  for (const projection of state.shadows.values()) {
    const source = state.shadowSources.get(projection);
    if (source === undefined || !visible.has(source.visibleBuffer)) continue;
    sources.set(projection, { source, facts: { ...source } });
  }
  return { liveWindows, sources };
}

type MapWindows = (
  groups: readonly BindGroup[],
  identity: object | undefined,
  adapter: MaterialAbiRasterAdapter | undefined,
) => readonly BindGroup[];

function projectMainInputs(
  state: ProductionRasterInputs,
  visible: ReadonlySet<Buffer>,
  map: MapWindows,
  identity: (value: unknown) => unknown,
  captured: ReadonlyMap<LiveRasterBatch, LiveRasterBatch['visibleBindGroups']>,
  pending: Map<LiveRasterBatch, LiveRasterBatch['visibleBindGroups']>,
  caches: Set<LiveRasterBatch['bundles']>,
  storage: ViewStorageTarget | undefined,
): LiveRasterCache | undefined {
  const main = state.main;
  if (main === undefined || !visible.has(main.visibleBuffer)) return main;
  for (const live of main.value) {
    const groups = captured.get(live);
    const skin = live.batch.prepared?.identity.deformation === 'skin';
    const binding = skin ? main.skinBindings : main.rigidBindings;
    const adapter = skin ? state.skin : state.rigid;
    pending.set(
      live,
      groups === undefined
        ? undefined
        : new Map(
            Array.from(groups, ([layout, { early, late }]) => [
              layout,
              {
                ...(early === undefined ? {} : { early: map(early, binding, adapter) }),
                ...(late === undefined ? {} : { late: map(late, binding, adapter) }),
              },
            ]),
          ),
    );
    caches.add(live.bundles);
  }
  return {
    ...main,
    visibleBuffer:
      storage !== undefined && main.visibleBuffer === storage.before.visible
        ? storage.after.visible
        : main.visibleBuffer,
    rigidBindings: identity(main.rigidBindings) as object,
    skinBindings: identity(main.skinBindings) as object | undefined,
  };
}

/** Scope comes from real View buffers and projection issuers, never a cache miss. */
function scopedAdapters(
  state: ProductionRasterInputs,
  scene: GpuScene,
  visible: ReadonlySet<Buffer>,
  target?: GpuSceneTableBindingTarget,
  storage = false,
): Result<readonly MaterialAbiRasterAdapter[], RhiError> {
  const adapters = new Set<MaterialAbiRasterAdapter>();
  const checkRole = (
    adapter: MaterialAbiRasterAdapter | undefined,
    identity: object | undefined,
  ) => {
    if (adapter === undefined || identity !== adapter.visibleBindingIdentity) return false;
    if (adapters.has(adapter)) return true;
    const status = adapter.inputBindingState(scene.inputs, target);
    if (status === 'foreign' || status === 'stale') return false;
    if (status === 'current' || storage) adapters.add(adapter);
    return true;
  };
  const main = state.main;
  if (main !== undefined && visible.has(main.visibleBuffer))
    for (const live of main.value) {
      const skin = live.batch.prepared?.identity.deformation === 'skin';
      if (
        !checkRole(skin ? state.skin : state.rigid, skin ? main.skinBindings : main.rigidBindings)
      )
        return err(stale());
    }
  for (const projections of state.shadows.values()) {
    const source = state.shadowSources.get(projections);
    if (source === undefined) return err(stale());
    if (!visible.has(source.visibleBuffer)) continue;
    for (const projection of projections.values()) {
      const skin = projection.deformation === 'skin';
      if (
        !checkRole(
          skin ? state.skin : state.rigid,
          skin ? source.skinVisibleBindingIdentity : source.visibleBindingIdentity,
        )
      )
        return err(stale());
    }
  }
  return ok([...adapters]);
}

/** Captures only existing demand; future graph/material windows still require preparation. */
export function prepareProductionRasterInputs(
  scene: GpuScene,
  input: RasterInputDemand,
  views: readonly GpuDrivenView[],
  read: () => ProductionRasterInputs,
  accept: (main: LiveRasterCache | undefined, shadows: ProductionRasterInputs['shadows']) => void,
  current: () => boolean,
  tables?: GpuSceneTableBindingTarget,
  materialPreparation?: MaterialTableBindingPreparation,
): Result<GpuViewInputPreparation, RhiError> {
  const before = read();
  const inputs = scene.inputs;
  const visible = new Set<Buffer>();
  const viewFacts: { view: GpuDrivenView; buffer: Buffer; skin: SkinTaskBinding | undefined }[] =
    [];
  const storage = input.kind === 'current' ? input.storage : undefined;
  for (const view of views) {
    const buffer = view.visibleBuffer;
    if (buffer === undefined) return err(stale());
    visible.add(buffer);
    const skin = view.skinTaskBinding();
    viewFacts.push({ view, buffer, skin: skin === undefined ? undefined : { ...skin } });
  }
  const scoped = scopedAdapters(before, scene, visible, tables, input.kind === 'current');
  if (!scoped.ok) return scoped;
  const adapters = scoped.value;
  const materialTasks: GpuRasterInputPreparation[] = [];
  const materialsByIdentity = new Map<object, GpuRasterInputPreparation>();
  const bundleTasks: PreparedRasterWindowPreparation[] = [];
  let retained: GpuViewInputPreparation | undefined;
  const remaps = new Map<unknown, unknown>();
  const windows = new Map<BindGroup, BindGroup>();
  const { liveWindows, sources } = captureProjectionFacts(before, visible);
  const nextWindows = new Map<LiveRasterBatch, LiveRasterBatch['visibleBindGroups']>();
  const observations = new Map(before.unchanged);
  const shadowRows = new Map(before.shadows);
  let nextShadows: ProductionRasterInputs['shadows'] = before.shadows;
  let nextMain = before.main;
  const nextSources: (readonly [ShadowBatchProjections, ShadowProjectionSource])[] = [];
  const nextObservations: (readonly [string, ShadowObservation])[] = [];
  let closed = false;
  let ready = false;
  const tableCurrent = () =>
    tables === undefined ||
    (tables.owner.inputs === inputs && tables.owner.capacityTargetMatches(tables));
  const stagingCurrent = () => !closed && tableCurrent();
  const rootCurrent = () => {
    if (!stagingCurrent() || !current() || !stagingCurrent()) return false;
    const now = read();
    for (const { view, buffer, skin } of viewFacts)
      if (view.visibleBuffer !== buffer || !sameSkinTask(view.skinTaskBinding(), skin))
        return false;
    if (
      closed ||
      !sameOwners(before, now) ||
      !sameRows(shadowRows, now.shadows) ||
      !sameRows(observations, now.unchanged) ||
      !sameWindows(liveWindows) ||
      !sameSources(now, sources)
    )
      return false;
    return true;
  };
  // Qualify the captured Production at transaction boundaries. Native bind
  // group creation also checks it before issuing another allocation. Bundle
  // and retained command staging use their own receipts until publication.
  const allCurrent = () =>
    rootCurrent() &&
    materialTasks.every((task) => task.isCurrent()) &&
    (materialPreparation?.isCurrent() ?? true) &&
    bundleTasks.every((task) => task.isCurrent()) &&
    (retained?.isCurrent() ?? true);
  const release = () => {
    closed = true;
    retained?.release();
    materialPreparation?.release();
    for (const task of bundleTasks) task.release();
    for (const task of materialTasks) task.release();
  };
  const prepareMaterials = (): Result<void, RhiError> => {
    const visibleBuffers = [...visible];
    for (const adapter of adapters) {
      if (!rootCurrent()) return err(stale());
      const task = adapter.prepareInputBindings(inputs, input, visibleBuffers, rootCurrent, tables);
      if (!task.ok) return task;
      materialTasks.push(task.value);
      const identity = task.value.bindingIdentity();
      if (identity === undefined) return err(stale());
      remaps.set(adapter.visibleBindingIdentity, identity);
      materialsByIdentity.set(adapter.visibleBindingIdentity, task.value);
    }
    return ok(undefined);
  };
  const api = bindingPublication(
    {
      isCurrent: () => ready && allCurrent(),
      publish: () => {
        const target = rasterInputTarget(inputs, input);
        // After Inputs commits, its private target has transferred to the current buffer.
        if (
          !ready ||
          !allCurrent() ||
          closed ||
          (target !== undefined && !inputs.isCurrentBuffer(target.buffer))
        )
          return err(stale());
        const held = retained?.publish();
        if (held !== undefined && !held.ok) return held;
        const bundles = publishBindings(bundleTasks);
        if (!bundles.ok) return bundles;
        const materials = publishBindings(materialTasks);
        if (!materials.ok) return materials;
        if (closed) return err(stale());
        for (const [live, groups] of nextWindows) live.visibleBindGroups = groups;
        for (const [projection, source] of nextSources)
          before.shadowSources.set(projection, source);
        for (const [key, observation] of nextObservations) before.unchanged.set(key, observation);
        const owners = materialPreparation?.publish();
        if (owners !== undefined && !owners.ok) return owners;
        if (closed) return err(stale());
        accept(nextMain, nextShadows);
        return ok(undefined);
      },
      release,
    },
    stale,
  );
  let accepted = false;
  try {
    if (!rootCurrent()) return err(stale());
    // Even a rigid-only scene preserves the original View-only pre-copy path.
    if (adapters.length === 0) {
      ready = true;
      accepted = true;
      return ok(api);
    }
    if (!rasterInputAvailable(scene, input)) return err(stale());
    remapPhysicalInputs(remaps, scene, tables, storage);
    const preparedMaterials = prepareMaterials();
    if (!preparedMaterials.ok) return preparedMaterials;
    const mapWindow = (window: BindGroup) => {
      const cached = windows.get(window);
      if (cached !== undefined) return cached;
      for (const task of materialTasks) {
        const replacement = task.replacement(window);
        if (replacement !== undefined) {
          windows.set(window, replacement);
          return replacement;
        }
      }
      throw RhiError.invalidDescriptor(
        storage === undefined ? 'a retained Scene raster window' : 'a retained View raster window',
        'resolve the bundle window in the original raster binding owner',
      );
    };
    const mapMaterial = (group: BindGroup): BindGroup => {
      if (materialPreparation === undefined) return group;
      const mapped = materialPreparation.replacement(group);
      if (mapped === undefined) throw stale();
      remaps.set(group, mapped);
      return mapped;
    };
    const mapWindows = (
      groups: readonly BindGroup[],
      binding: object | undefined,
      adapter: MaterialAbiRasterAdapter | undefined,
    ) => {
      if (
        adapter !== undefined &&
        adapters.includes(adapter) &&
        binding !== adapter.visibleBindingIdentity
      )
        throw stale();
      const task = binding === undefined ? undefined : materialsByIdentity.get(binding);
      return prepareRasterWindows(
        groups.map((window) => {
          const replacement = task === undefined ? window : task.replacement(window);
          if (replacement === undefined) throw stale();
          windows.set(window, replacement);
          return replacement;
        }),
      );
    };
    const caches = new Set<LiveRasterBatch['bundles']>();
    const identity = (value: unknown) => remaps.get(value) ?? value;
    nextMain = projectMainInputs(
      before,
      visible,
      mapWindows,
      identity,
      liveWindows,
      nextWindows,
      caches,
      storage,
    );
    const shadowNext = new Map<string, ShadowBatchProjections>();
    for (const [key, projections] of shadowRows) {
      const source = sources.get(projections)?.facts;
      if (source === undefined) {
        shadowNext.set(key, projections);
        continue;
      }
      const next = publishReadonlyMap(
        new Map(
          [...projections].map(([id, projection]) => {
            caches.add(projection.bundles);
            const binding =
              projection.deformation === 'skin'
                ? source.skinVisibleBindingIdentity
                : source.visibleBindingIdentity;
            const adapter = projection.deformation === 'skin' ? before.skin : before.rigid;
            return [
              id,
              {
                ...projection,
                visibleBindGroups: mapWindows(projection.visibleBindGroups, binding, adapter),
              },
            ] as const;
          }),
        ),
      );
      shadowNext.set(key, next);
      nextSources.push([
        next,
        {
          ...source,
          visibleBuffer: identity(source.visibleBuffer) as Buffer,
          visibleBindingIdentity: identity(source.visibleBindingIdentity) as object,
          skinVisibleBindingIdentity: identity(source.skinVisibleBindingIdentity) as
            | object
            | undefined,
        },
      ]);
      const observation = observations.get(key);
      if (observation !== undefined)
        nextObservations.push([key, { ...observation, projections: next }]);
    }
    nextShadows = publishReadonlyMap(shadowNext);
    const preparedBundles = prepareBundles(
      caches,
      bundleTasks,
      mapWindow,
      mapMaterial,
      stagingCurrent,
      storage,
    );
    if (!preparedBundles.ok) return preparedBundles;
    const mapped = before.retained.prepareInputs(
      remaps,
      (bundle) => {
        for (const task of bundleTasks) {
          const replacement = task.replacement(bundle);
          if (replacement !== undefined) return replacement;
        }
        return undefined;
      },
      stagingCurrent,
      (values) => remapRetainedRasterStorage(values, storage),
    );
    if (!mapped.ok) return mapped;
    retained = mapped.value;
    if (!allCurrent()) return err(stale());
    ready = true;
    accepted = true;
    return ok(api);
  } catch (cause) {
    if (cause instanceof RhiError) return err(cause);
    throw cause;
  } finally {
    if (!accepted) api.release();
  }
}

function sameSkinTask(
  now: SkinTaskBinding | undefined,
  expected: SkinTaskBinding | undefined,
): boolean {
  return expected === undefined
    ? now === undefined
    : now !== undefined &&
        now.data === expected.data &&
        now.auxiliary === expected.auxiliary &&
        now.dataOffset === expected.dataOffset &&
        now.auxiliaryOffset === expected.auxiliaryOffset &&
        now.dataSize === expected.dataSize &&
        now.auxiliarySize === expected.auxiliarySize;
}

function publishBindings(
  tasks: readonly (Pick<GpuViewInputPreparation, 'publish'> | undefined)[],
): Result<void, RhiError> {
  for (const task of tasks) {
    if (task === undefined) continue;
    const result = task.publish();
    if (!result.ok) return result;
  }
  return ok(undefined);
}

function prepareBundles(
  caches: ReadonlySet<PreparedRasterBundleCache>,
  tasks: PreparedRasterWindowPreparation[],
  mapWindow: (group: BindGroup) => BindGroup,
  mapMaterial: (group: BindGroup) => BindGroup,
  current: () => boolean,
  storage?: ViewStorageTarget,
): Result<void, RhiError> {
  for (const cache of caches) {
    const result = cache.prepareBindings((binding) => {
      // A View capacity change only replaces that View's physical buffers.
      // Retained variants for another View already have their actual bindings.
      if (storage !== undefined && binding.indirect !== storage.before.indirect) return binding;
      return {
        ...binding,
        windows: binding.windows.map(mapWindow),
        material: mapMaterial(binding.material),
        indirect: storage?.after.indirect ?? binding.indirect,
        indirectOffset:
          storage !== undefined && binding.indirectOffset >= storage.previousLateIndirectBase
            ? binding.indirectOffset - storage.previousLateIndirectBase + storage.lateIndirectBase
            : binding.indirectOffset,
      };
    }, current);
    if (!result.ok) return result;
    tasks.push(result.value);
  }

  return ok(undefined);
}

function rasterInputAvailable(scene: GpuScene, input: RasterInputDemand): boolean {
  const target = rasterInputTarget(scene.inputs, input);
  return target !== undefined && rasterInputCurrent(scene.inputs, input, target.buffer);
}
function remapPhysicalInputs(
  remaps: Map<unknown, unknown>,
  scene: GpuScene,
  tables: GpuSceneTableBindingTarget | undefined,
  storage: ViewStorageTarget | undefined,
): void {
  if (tables !== undefined) {
    remaps.set(scene.tableBindingIdentity, tables.identity);
    remaps.set(scene.primitiveBuffer, tables.geometry.primitiveBuffer);
    remaps.set(scene.instanceBuffer, tables.geometry.instanceBuffer);
    remaps.set(scene.transformBuffer, tables.geometry.transformBuffer);
    remaps.set(scene.materialBuffer, tables.materialBuffer);
  }
  if (storage !== undefined) {
    remaps.set(storage.before.visible, storage.after.visible);
    remaps.set(storage.before.view, storage.after.view);
    remaps.set(storage.before.indirect, storage.after.indirect);
  }
}

/** Capacity-only replacement borrows the actual accepted Inputs; it creates no Inputs candidate. */
export function prepareProductionStorageInputs(
  scene: GpuScene,
  storage: ViewStorageTarget,
  views: readonly GpuDrivenView[],
  read: () => ProductionRasterInputs,
  accept: (
    main: ProductionRasterInputs['main'],
    shadows: ProductionRasterInputs['shadows'],
  ) => void,
): Result<GpuViewInputPreparation, RhiError> {
  const buffer = storage.view.sceneInputBuffer;
  if (buffer === undefined || !storage.isCurrent() || !scene.inputs.isCurrentBuffer(buffer))
    return err(staleProduction());
  return prepareProductionRasterInputs(
    scene,
    { kind: 'current', storage, buffer },
    views,
    read,
    accept,
    storage.isCurrent,
  );
}

/** One Production's actual owned projections, never a complete Renderer claim. */
export function prepareProductionInputBindings(
  scene: GpuScene,
  preparation: GpuSceneInputPreparation,
  views: readonly GpuDrivenView[],
  current: () => boolean,
  finished: (task: GpuViewInputPreparation) => void,
  raster: () => ProductionRasterInputs,
  acceptRaster: (
    main: ProductionRasterInputs['main'],
    shadows: ProductionRasterInputs['shadows'],
  ) => void,
  tables?: GpuSceneTableBindingTarget,
  materialTables?: MaterialTableBindingPreparation,
): Result<GpuViewInputPreparation, RhiError> {
  const target = scene.inputs.preparationTarget(preparation);
  if (target === undefined || views.length === 0 || !current()) return err(staleProduction());
  const leases: GpuViewInputPreparation[] = [];
  let closed = false;
  const live = () =>
    !closed && current() && !closed && leases.every((lease) => lease.isCurrent()) && !closed;
  const api = bindingPublication(
    {
      isCurrent: live,
      publish: () => {
        if (!live() || !scene.inputs.isCurrentBuffer(target.buffer)) return err(staleProduction());
        // Raster owns dependent retained/native/window publications; the View pairs publish last.
        for (const lease of leases) {
          const published = lease.publish();
          if (!published.ok) return published;
        }
        return ok(undefined);
      },
      release: () => {
        closed = true;
        for (const lease of leases) lease.release();
        finished(api);
      },
    },
    staleProduction,
  );
  let accepted = false;
  try {
    const preparedRaster = prepareProductionRasterInputs(
      scene,
      { kind: 'successor', preparation },
      views,
      raster,
      acceptRaster,
      current,
      tables,
      materialTables,
    );
    if (!preparedRaster.ok) return preparedRaster;
    leases.push(preparedRaster.value);
    for (const view of views) {
      if (!current()) return err(staleProduction());
      const prepared = view.prepareInputBindings(scene, preparation, tables);
      if (!prepared.ok) return prepared;
      leases.push(prepared.value);
    }
    if (!current() || scene.inputs.preparationTarget(preparation) !== target)
      return err(staleProduction());
    accepted = true;
    return ok(api);
  } finally {
    if (!accepted) api.release();
  }
}

export function sameInputViews(a: readonly GpuDrivenView[], b: readonly GpuDrivenView[]): boolean {
  return a.length === b.length && a.every((view, index) => view === b[index]);
}

function staleProduction(): RhiError {
  return RhiError.invalidDescriptor(
    'the idle Production and its unchanged owned View/raster input projections',
    'release this preparation and retry after ordinary recording settles',
  );
}

export function bindSceneTables(
  raster: MaterialAbiRasterAdapter,
  scene: PersistentGpuDrivenState,
  view: GpuDrivenView,
): void {
  raster.ensureSceneTables(
    scene.scene.tableBindings.geometry,
    view.visibleSurfaceRowsBuffer,
    // Only morph rows read the arena; rigid scenes keep their raster groups (and
    // retained bundles) stable when the arena reallocates.
    scene.scene.hasMorphRows ? view.sceneInputBuffer : undefined,
    scene.scene.hasMorphRows ? scene.scene.inputs : undefined,
  );
}

export function readSourceResources<T, E>(
  active: Set<GpuSceneResourceFrame>,
  scene: GpuScene,
  consume: (resources: GpuSceneResourceFrame) => Result<T, E>,
): Result<T, E | RhiError> {
  const captured = scene.captureResources();
  if (!captured.ok) return captured;
  const resources = captured.value;
  active.add(resources);
  let result: Result<T, E> | undefined;
  let failure: { readonly cause: unknown } | undefined;
  try {
    result = consume(resources);
  } catch (cause) {
    failure = { cause };
  } finally {
    active.delete(resources);
    try {
      resources.release();
    } catch (cause) {
      failure = {
        cause:
          failure === undefined
            ? cause
            : new AggregateError(
                [failure.cause, cause],
                'Source preparation and read retirement failed',
              ),
      };
    }
  }
  if (failure !== undefined) throw failure.cause;
  if (result === undefined)
    throw new RhiError({
      code: 'internal-error',
      expected: 'one actual Source read result',
      hint: 'preserve the original read-domain failure',
    });
  return result;
}
