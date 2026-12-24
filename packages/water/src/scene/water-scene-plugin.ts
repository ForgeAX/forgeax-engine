import { type AssetRegistry, defineAssetKind } from '@forgeax/engine-assets-runtime';
import {
  runtimeAssetReference,
  runtimeAssetSource,
  runtimeAssets,
} from '@forgeax/engine-assets-runtime/internal';
import {
  type Component,
  defineResource,
  defineSystem,
  type EntityHandle,
  FixedUpdate,
  fixedStepIsDeferred,
  type QuerySpan,
  type ScheduleToken,
  type SystemToken,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import {
  Collider,
  PhysicsSimulation,
  PhysicsSync,
  type PhysicsWorld,
  PhysicsWorldResource,
  RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import type { Plugin } from '@forgeax/engine-plugin';
import type { ReceivedWorldSystems } from '@forgeax/engine-render';
import {
  GlobalTransform,
  PropagateTransforms,
  WaterBodyInstance,
  WaterExclusionMode,
  WaterExclusionVolume,
  WaterFluidImpulseStream,
  WaterFluidSimulation,
  WaterInfoOutputGenerations,
  WaterTerrainProvider,
  WaterZoneInstance,
} from '@forgeax/engine-scene';
import { WaterRenderSource } from '@forgeax/engine-scene/internal';
import { terrainHeight, terrainTranslationValid } from '@forgeax/engine-terrain';
import {
  type Asset,
  type AssetHandle,
  type AssetKind,
  err,
  materialPassLightMode,
  type Result,
  type TerrainAsset,
  type WaterBodyAsset,
  type WaterZoneAsset,
} from '@forgeax/engine-types';
import { waterAssetDecoderContributions, waterBodyReferences } from '../asset-decoder.js';
import { WaterBuoyancy, WaterSceneCollisionReconcile, WaterSceneReconcile } from '../contracts.js';
import {
  buildWaterPhysicsCandidateInput,
  WATER_SYSTEM_RESOURCE,
  type WaterBodySnapshot,
  type WaterDependencySnapshot,
  type WaterError,
  type WaterExclusionVolumeSnapshot,
  type WaterFluidError,
  type WaterFluidInstanceInput,
  type WaterFluidRecipe,
  type WaterMaterialResolution,
  type WaterMeshViewInput,
  type WaterQueryBodySnapshot,
  WaterSystem,
  type WaterTerrainQuerySample,
  type WaterZoneGroundQuerySnapshot,
  type WaterZoneMeshPublication,
  type WaterZoneTerrainProviderInput,
  waterBodyQueryPrismParts,
} from '../index.js';
import { createWaterRenderSource } from '../system.js';
import { installWaterBuoyancy } from './water-buoyancy.js';
import { installWaterContactProbes } from './water-contact-probes.js';
import { appendImpulseRows, freshImpulses } from './water-fluid-impulse-stream.js';

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    assets?: AssetRegistry;
  }
}

export type WaterSceneCollisionFailure = {
  readonly entity: number;
  readonly bodyGuid: string;
  readonly stage: 'cook' | 'prepare' | 'admit' | 'retire';
  readonly reason: string;
  readonly code?: string;
  readonly expected?: string;
  readonly hint?: string;
  readonly detail?: unknown;
};

export type WaterSceneGeometryMeshFailure = Readonly<{
  guid: string;
  code: string;
  expected: string;
  hint: string;
  detail?: unknown;
}>;

export type WaterSceneDependencyFailure = Readonly<{
  guid: string;
  kind: string;
  code: string;
  expected: string;
  hint: string;
  detail?: unknown;
}>;

export type WaterSceneGeometryRecookRequired = Readonly<{
  entity: number;
  bodyGuid: string;
  code: 'requires-recook';
  expected: string;
  hint: string;
}>;

export type WaterSceneStatus = {
  duplicateZoneAssetGuids: readonly string[];
  invalidBodyTransforms: readonly string[];
  invalidZoneTransforms: readonly string[];
  invalidExclusionTransforms: readonly string[];
  invalidExclusionBodyEntities: readonly string[];
  unsupportedCustomParticipation: readonly string[];
  waterGeometryRecookRequired: readonly WaterSceneGeometryRecookRequired[];
  waterGeometryMeshFailures: readonly WaterSceneGeometryMeshFailure[];
  waterDependencyFailures: readonly WaterSceneDependencyFailure[];
  waterCollisionFailures: readonly WaterSceneCollisionFailure[];
  waterFluidFailures?: readonly WaterFluidError[];
};

export interface WaterSceneAssetAccess {
  sourceGuid(handle: number): string | undefined;
  version(handle: number): number | undefined;
  read(handle: number): Asset | undefined;
  publication?(handle: number): WaterBodySnapshot['sourcePublication'];
  referenceKind?(guid: string): string | undefined;
  dependency?(guid: string, kind: string): WaterDependencySnapshot | undefined;
  syncWaterGeometryMeshes?(guids: readonly string[]): void;
  disposeWaterGeometryMeshes?(): void;
  syncBodyDependencies?(
    dependencies: readonly Pick<WaterDependencySnapshot, 'guid' | 'kind'>[],
  ): void;
  disposeBodyDependencies?(): void;
}

export interface WaterScenePluginOptions {
  readonly fluidImpulses?: 'publish';
}

type BoundsXZ = { minM: [number, number]; maxM: [number, number] };

type BodyMountRecord = {
  readonly entity: EntityHandle;
  readonly handle: AssetHandle<'water-body'>;
  readonly sourceAssetGuid: string;
  readonly version: number;
  readonly dependencies: readonly WaterDependencySnapshot[];
  readonly collisionSignature?: string;
};

type ZoneRecord = {
  readonly handle: AssetHandle<'water-zone'>;
  readonly guid: string;
  readonly generation: number;
  readonly version: number;
  readonly worldMatrixM: readonly number[];
  readonly asset: WaterZoneAsset;
};

type EnumeratedZoneSummary = Readonly<{
  guid: string;
  generation: number;
  asset: WaterZoneAsset;
}>;

type SceneLifecycleState = {
  readonly bodies: Map<string, BodyMountRecord>;
  readonly terrainBounds: Map<number, BoundsXZ>;
  zones: Map<string, ZoneRecord>;
  enumeratedZones: readonly EnumeratedZoneSummary[];
  readonly zoneVersions: Map<
    string,
    {
      handle: AssetHandle<'water-zone'>;
      version: number;
      generation: number;
      worldMatrixM: readonly number[];
    }
  >;
  assetOwner?: WaterSceneAssetAccess;
  systems?: readonly (readonly [ScheduleToken, SystemToken])[];
  disposing?: boolean;
};

type DesiredBodyTarget = {
  entity: EntityHandle;
  handle: AssetHandle<'water-body'>;
  sourceAssetGuid: string;
  version: number;
  payload: WaterBodyAsset;
  worldMatrixM: readonly number[];
  exclusions: WaterExclusionVolumeSnapshot[];
  dependencies: readonly WaterDependencySnapshot[];
  publication?: WaterBodySnapshot['sourcePublication'];
};

export const WATER_SCENE_STATUS_RESOURCE = defineResource<WaterSceneStatus>('WaterSceneStatus');
const EMPTY_FROZEN_LIST: readonly never[] = Object.freeze([]);
const IDENTITY_MATRIX: readonly number[] = Object.freeze([
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
]);
const scratchExclusionCorners = new Float64Array(24);
const lifecycleByWorld = new WeakMap<World, SceneLifecycleState>();
const fluidRoutesByWorld = new WeakMap<
  World,
  { readonly route: 'publish' | 'receive'; readonly applied: Map<number, number> }
>();

function isFiniteSlice(
  values: ArrayLike<number>,
  expectedLength: number,
  requirePositive = false,
): boolean {
  if (values.length !== expectedLength) return false;
  for (let i = 0; i < expectedLength; i++) {
    const value = Number(values[i]);
    if (!Number.isFinite(value) || (requirePositive && value <= 0)) return false;
  }
  return true;
}

function areSlicesEqual(left: ArrayLike<number>, right: ArrayLike<number>): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

const isValidWorldMatrix = (matrix: readonly number[]): boolean => isFiniteSlice(matrix, 16);
const areWorldMatricesEqual = (left: readonly number[], right: readonly number[]): boolean =>
  left.length === 16 && areSlicesEqual(left, right);
const freezeWorldMatrix = (matrix: readonly number[]): readonly number[] =>
  Object.isFrozen(matrix) ? matrix : Object.freeze([...matrix]);

function readEntityWorldMatrix(world: World, entity: EntityHandle): readonly number[] {
  const transformResult = world.get(entity, GlobalTransform);
  return transformResult.ok ? Array.from(transformResult.value.world) : IDENTITY_MATRIX;
}

function publishFrozenList<T>(
  previous: readonly T[] | undefined,
  next: readonly T[],
  equals: (a: T, b: T) => boolean = Object.is,
): readonly T[] {
  if (next.length === 0) {
    return previous && previous.length === 0 ? previous : EMPTY_FROZEN_LIST;
  }
  if (previous?.length === next.length && next.every((item, i) => equals(previous[i] as T, item))) {
    return previous;
  }
  return Object.isFrozen(next) ? next : Object.freeze(next as T[]);
}

const publishSortedStrings = (previous: readonly string[], next: string[]): readonly string[] =>
  publishFrozenList(previous, next.length > 1 ? next.sort() : next);

const sameCollisionFailure = (a: WaterSceneCollisionFailure, b: WaterSceneCollisionFailure) =>
  a.entity === b.entity &&
  a.bodyGuid === b.bodyGuid &&
  a.stage === b.stage &&
  a.reason === b.reason &&
  a.code === b.code;

const sameFluidFailure = (a: WaterFluidError, b: WaterFluidError) =>
  a.code === b.code &&
  a.expected === b.expected &&
  a.hint === b.hint &&
  a.detail.instanceId === b.detail.instanceId &&
  a.detail.reason === b.detail.reason;

function arrayLikeIncludes(values: ArrayLike<number>, target: number): boolean {
  for (let i = 0; i < values.length; i++) {
    if (Number(values[i]) === target) return true;
  }
  return false;
}

const doBoundsOverlapXZ = (
  left: { readonly minM: readonly [number, number]; readonly maxM: readonly [number, number] },
  right: { readonly minM: readonly [number, number]; readonly maxM: readonly [number, number] },
): boolean =>
  left.minM[0] <= right.maxM[0] &&
  left.maxM[0] >= right.minM[0] &&
  left.minM[1] <= right.maxM[1] &&
  left.maxM[1] >= right.minM[1];

type SpanColumnsOf<C extends Component> =
  QuerySpan<readonly [C]> extends { get(component: C): infer Cols } ? Cols : never;

function forEachComponentSpan<C extends Component>(
  world: World,
  component: C,
  visit: (entity: EntityHandle, index: number, columns: SpanColumnsOf<C>) => void,
): void {
  const spans = world
    .query({ read: [component] })
    .unwrap()
    .spans()
    .unwrap();
  for (const span of spans) {
    const columns = span.get(component);
    for (let index = 0; index < span.length; index++) {
      visit(span.entities[index] as EntityHandle, index, columns);
    }
  }
}

export function resolveWaterSceneDependencyHandle(
  kind: string,
  guid: string,
  meshHandles: ReadonlyMap<string, AssetHandle>,
  dependencyHandles: ReadonlyMap<string, AssetHandle>,
  fallback?: AssetHandle,
): AssetHandle | undefined {
  const lowerGuid = guid.toLowerCase();
  const handle =
    kind === 'mesh'
      ? meshHandles.get(lowerGuid)
      : dependencyHandles.get(`${kind.toLowerCase()}\u0000${lowerGuid}`);
  return handle ?? fallback;
}

function computeTransformedBoundsXZ(
  matrix: readonly number[],
  minX: number,
  minZ: number,
  maxX: number,
  maxZ: number,
): BoundsXZ | undefined {
  if (
    !isValidWorldMatrix(matrix) ||
    !Number.isFinite(minX) ||
    !Number.isFinite(minZ) ||
    !Number.isFinite(maxX) ||
    !Number.isFinite(maxZ) ||
    minX > maxX ||
    minZ > maxZ
  ) {
    return undefined;
  }
  let lowX = Infinity;
  let lowZ = Infinity;
  let highX = -Infinity;
  let highZ = -Infinity;

  for (let corner = 0; corner < 4; corner++) {
    const localX = corner < 2 ? minX : maxX;
    const localZ = corner % 2 === 0 ? minZ : maxZ;
    const worldX = (matrix[0] ?? 0) * localX + (matrix[8] ?? 0) * localZ + (matrix[12] ?? 0);
    const worldZ = (matrix[2] ?? 0) * localX + (matrix[10] ?? 0) * localZ + (matrix[14] ?? 0);
    if (!Number.isFinite(worldX) || !Number.isFinite(worldZ)) return undefined;
    lowX = Math.min(lowX, worldX);
    highX = Math.max(highX, worldX);
    lowZ = Math.min(lowZ, worldZ);
    highZ = Math.max(highZ, worldZ);
  }
  return { minM: [lowX, lowZ], maxM: [highX, highZ] };
}

function createAsyncDependencyPool<TFailure>(
  assets: AssetRegistry,
  createFailure: (
    guid: string,
    kind: string,
    error: { code: string; hint?: string; message?: string; detail?: unknown },
  ) => TFailure,
  publishFailures: (failures: readonly TFailure[]) => void,
) {
  const handles = new Map<string, AssetHandle>();
  const inFlight = new Set<string>();
  const failures = new Map<string, TFailure>();

  return {
    handles,
    inFlight,
    failures,
    sync(entries: readonly { key: string; guid: string; kind: string }[]) {
      if (handles.size > 0) {
        const desiredKeys = new Set(entries.map((entry) => entry.key));
        for (const [key, handle] of handles) {
          if (!desiredKeys.has(key)) {
            assets.release(handle);
            handles.delete(key);
          }
        }
      }
      for (const { key, guid, kind } of entries) {
        if (handles.has(key) || inFlight.has(key)) continue;
        inFlight.add(key);
        void assets.load(guid, defineAssetKind(kind)).then((result) => {
          inFlight.delete(key);
          let changed = false;
          if (result.ok) {
            changed = failures.delete(key);
            handles.set(key, result.value);
          } else {
            failures.set(key, createFailure(guid, kind, result.error));
            changed = true;
          }
          if (changed) {
            publishFailures(
              failures.size === 0 ? EMPTY_FROZEN_LIST : Object.freeze([...failures.values()]),
            );
          }
        });
      }
    },
    dispose() {
      for (const handle of handles.values()) assets.release(handle);
      handles.clear();
      failures.clear();
    },
  };
}

function createRegistryAccess(
  assets: AssetRegistry,
  status: WaterSceneStatus,
): WaterSceneAssetAccess {
  const meshPool = createAsyncDependencyPool<WaterSceneGeometryMeshFailure>(
    assets,
    (guid, _kind, error) => ({
      guid,
      code: error.code,
      expected: 'cooked Water geometry MeshAsset',
      hint: error.hint ?? error.message ?? error.code,
      detail: error.detail,
    }),
    (failures) => {
      status.waterGeometryMeshFailures = failures;
    },
  );

  const dependencyPool = createAsyncDependencyPool<WaterSceneDependencyFailure>(
    assets,
    (guid, kind, error) => ({
      guid,
      kind,
      code: error.code,
      expected: `valid ${kind} dependency`,
      hint: error.hint ?? error.message ?? error.code,
      detail: error.detail,
    }),
    (failures) => {
      status.waterDependencyFailures = failures;
    },
  );

  const payloadCache = new Map<number, { readonly version: number; readonly payload: Asset }>();
  const readVersion = (handle: number): number | undefined => {
    try {
      const result = runtimeAssets(assets).version(handle as AssetHandle);
      return result.ok ? result.value : undefined;
    } catch {
      return undefined;
    }
  };
  const readCachedPayload = (handle: number): Asset | undefined => {
    const version = readVersion(handle);
    if (version !== undefined) {
      const cached = payloadCache.get(handle);
      if (cached?.version === version) return cached.payload;
    }
    try {
      const result = assets.read(handle as AssetHandle);
      if (!result.ok) {
        payloadCache.delete(handle);
        return undefined;
      }
      const payload = result.value as Asset;
      if (version !== undefined) payloadCache.set(handle, { version, payload });
      return payload;
    } catch {
      return undefined;
    }
  };

  return {
    sourceGuid: (handle) => runtimeAssetSource(assets, handle),
    referenceKind: (guid) => assets.catalogEntry(guid)?.kind,
    version: readVersion,
    read: readCachedPayload,
    publication: (handle) => {
      try {
        const pub = assets.source(handle as AssetHandle).unwrapOr(undefined)?.publication;
        return pub
          ? {
              sourceRevision: pub.sourceRevision,
              generation: pub.generation,
              digest: pub.digest,
              outputSetDigest: pub.outputSetDigest,
            }
          : undefined;
      } catch {
        return undefined;
      }
    },
    dependency: (guid, kind) => {
      const catalogKind = assets.catalogEntry(guid)?.kind;
      if (catalogKind !== undefined && catalogKind !== kind) {
        return { guid, kind, status: 'invalid-kind', actualKind: catalogKind };
      }
      const handle = resolveWaterSceneDependencyHandle(
        kind,
        guid,
        meshPool.handles,
        dependencyPool.handles,
        runtimeAssetReference(assets, guid),
      );
      const lowerGuid = guid.toLowerCase();
      const poolKey = kind === 'mesh' ? lowerGuid : `${kind.toLowerCase()}\u0000${lowerGuid}`;
      if (handle === undefined) {
        const activePool = kind === 'mesh' ? meshPool : dependencyPool;
        if (activePool.inFlight.has(poolKey)) return { guid, kind, status: 'pending' };
        const failure = activePool.failures.get(poolKey);
        return failure
          ? { guid, kind, status: 'failed', failure }
          : { guid, kind, status: 'unavailable' };
      }
      const payload = readCachedPayload(handle);
      if (payload === undefined) return { guid, kind, status: 'unavailable' };
      return payload.kind === kind
        ? { guid, kind, status: 'valid', payload }
        : { guid, kind, status: 'invalid-kind', actualKind: payload.kind };
    },
    syncWaterGeometryMeshes: (guids) =>
      meshPool.sync(guids.map((guid) => ({ key: guid.toLowerCase(), guid, kind: 'mesh' }))),
    disposeWaterGeometryMeshes: () => {
      payloadCache.clear();
      meshPool.dispose();
    },
    syncBodyDependencies: (dependencies) =>
      dependencyPool.sync(
        dependencies.map((dep) => ({
          key: `${dep.kind.toLowerCase()}\u0000${dep.guid.toLowerCase()}`,
          guid: dep.guid,
          kind: dep.kind,
        })),
      ),
    disposeBodyDependencies: () => {
      payloadCache.clear();
      dependencyPool.dispose();
    },
  };
}

function leaseWaterDecoders(assets: AssetRegistry): () => void {
  const leases = waterAssetDecoderContributions.map((contribution) =>
    assets.installDecoder(contribution.kind as AssetKind<unknown>, contribution.decoder),
  );
  return () => {
    for (const lease of leases) lease.dispose();
  };
}

function createEmptySceneStatus(): WaterSceneStatus {
  return {
    duplicateZoneAssetGuids: EMPTY_FROZEN_LIST,
    invalidBodyTransforms: EMPTY_FROZEN_LIST,
    invalidZoneTransforms: EMPTY_FROZEN_LIST,
    invalidExclusionTransforms: EMPTY_FROZEN_LIST,
    invalidExclusionBodyEntities: EMPTY_FROZEN_LIST,
    unsupportedCustomParticipation: EMPTY_FROZEN_LIST,
    waterGeometryRecookRequired: EMPTY_FROZEN_LIST,
    waterGeometryMeshFailures: EMPTY_FROZEN_LIST,
    waterDependencyFailures: EMPTY_FROZEN_LIST,
    waterCollisionFailures: EMPTY_FROZEN_LIST,
  };
}

function collectBodyDependencies(
  asset: WaterBodyAsset,
  assets: WaterSceneAssetAccess,
): readonly WaterDependencySnapshot[] {
  const references = waterBodyReferences(asset, 'scene');
  if (references.length === 0) return EMPTY_FROZEN_LIST;
  return references.map(({ guid, kind, field }) => ({
    ...(assets.dependency?.(guid, kind) ?? { guid, kind, status: 'unavailable' as const }),
    field,
  }));
}

function sampleWaterTerrainForQuery(
  body: WaterQueryBodySnapshot,
  ground: WaterZoneGroundQuerySnapshot | undefined,
  positionM: readonly [number, number, number],
  water: WaterSystem,
): WaterTerrainQuerySample | undefined {
  if (body.binding.kind !== 'bound' || ground?.zoneGuid !== body.binding.zoneGuid) {
    return undefined;
  }
  const fullGround = water.zoneGroundSnapshot(ground.zoneGuid);
  if (!fullGround) return undefined;
  for (const provider of fullGround.providers) {
    if (
      positionM[0] < provider.boundsXZ.minM[0] ||
      positionM[0] > provider.boundsXZ.maxM[0] ||
      positionM[2] < provider.boundsXZ.minM[1] ||
      positionM[2] > provider.boundsXZ.maxM[1] ||
      !provider.terrainAsset
    ) {
      continue;
    }
    const localHeight = terrainHeight(
      provider.terrainAsset,
      positionM[0] - Number(provider.worldMatrixM[12]),
      positionM[2] - Number(provider.worldMatrixM[14]),
    );
    const heightM =
      localHeight === undefined ? undefined : localHeight + Number(provider.worldMatrixM[13]);
    if (heightM !== undefined && Number.isFinite(heightM)) {
      return {
        heightM,
        providerGuid: provider.terrainGuid,
        providerVersion: provider.terrainVersion,
        zoneGeneration: fullGround.zoneGeneration,
        groundGeneration: fullGround.generation,
      };
    }
  }
  return undefined;
}

function mountWaterSceneCore(world: World, assets: AssetRegistry) {
  const status = createEmptySceneStatus();
  const access = createRegistryAccess(assets, status);
  const state: SceneLifecycleState = {
    bodies: new Map(),
    terrainBounds: new Map(),
    zones: new Map(),
    enumeratedZones: EMPTY_FROZEN_LIST,
    zoneVersions: new Map(),
    assetOwner: access,
  };
  lifecycleByWorld.set(world, state);

  const system: WaterSystem = new WaterSystem(
    (guid) => state.zones.get(guid),
    (asset) => collectBodyDependencies(asset, access),
    () => state.enumeratedZones,
    (body, ground, positionM) => sampleWaterTerrainForQuery(body, ground, positionM, system),
  );

  world.insertResource(WATER_SYSTEM_RESOURCE, system);
  world.insertResource(WaterRenderSource, createWaterRenderSource(system));
  world.insertResource(WATER_SCENE_STATUS_RESOURCE, status);
  world.insertResource(
    WaterInfoOutputGenerations,
    (entity) => waterSceneSnapshot(world, entity)?.sceneGeneration,
  );
  return { status, access, state, system };
}

function disposeWaterScene(world: World, water: WaterSystem): void {
  const state = lifecycleByWorld.get(world);
  if (!state) return;
  state.disposing = true;
  for (const snapshot of water.snapshots()) water.unmountBody(snapshot.guid);
  state.assetOwner?.disposeWaterGeometryMeshes?.();
  state.assetOwner?.disposeBodyDependencies?.();
  for (const [schedule, systemToken] of state.systems ?? []) {
    world.removeSystem(schedule, systemToken);
  }
  world.removeResource(WATER_SYSTEM_RESOURCE);
  world.removeResource(WaterRenderSource);
  world.removeResource(WATER_SCENE_STATUS_RESOURCE);
  world.removeResource(WaterInfoOutputGenerations);
  lifecycleByWorld.delete(world);
}

export function waterScenePlugin(options: WaterScenePluginOptions = {}): Plugin {
  return {
    name: 'water-scene',
    inject: ['world', 'assets'],
    apply(context) {
      if (!context.assets) return;
      const { assets, world } = context;
      context.effect(() => leaseWaterDecoders(assets), 'water/asset-decoders');
      const { status, access, state, system } = mountWaterSceneCore(world, assets);
      if (options.fluidImpulses === 'publish') {
        fluidRoutesByWorld.set(world, { route: 'publish', applied: new Map() });
      }

      const releaseBuoyancy = installWaterBuoyancy(world, system, (entity) =>
        waterSceneSnapshot(world, entity),
      );
      const releaseProbes = installWaterContactProbes(world, system, (entity) =>
        waterSceneSnapshot(world, entity),
      );
      context.effect(() => () => releaseBuoyancy(), 'water/buoyancy-lifecycle');
      context.effect(() => () => releaseProbes(), 'water/contact-probes-lifecycle');

      const collisionSystem = defineSystem({
        name: 'waterSceneCollisionReconcile',
        sets: [WaterSceneCollisionReconcile],
        after: [PhysicsSync],
        before: [WaterBuoyancy, PhysicsSimulation],
        queries: [],
        fn: () => reconcileWaterSceneCollisions(world, system, status),
      });
      const reconcileSystem = defineSystem({
        name: 'waterSceneReconcile',
        sets: [WaterSceneReconcile],
        after: [PropagateTransforms],
        queries: [],
        fn: () => {
          if (!lifecycleByWorld.get(world)?.disposing) {
            reconcileWaterScene(world, access, system, status);
          }
        },
      });
      world.addSystem(FixedUpdate, collisionSystem).unwrap();
      world.addSystem(Update, reconcileSystem).unwrap();
      state.systems = [
        [FixedUpdate, collisionSystem],
        [Update, reconcileSystem],
      ];
      context.effect(() => () => disposeWaterScene(world, system), 'water/scene-lifecycle');
    },
  };
}

export function installWaterRenderWorld(world: World, assets: AssetRegistry): ReceivedWorldSystems {
  const releaseDecoders = leaseWaterDecoders(assets);
  const { status, access, system } = mountWaterSceneCore(world, assets);
  fluidRoutesByWorld.set(world, { route: 'receive', applied: new Map() });
  return {
    reconcile: () => {
      if (!lifecycleByWorld.get(world)?.disposing) {
        reconcileWaterScene(world, access, system, status);
      }
    },
    dispose: async () => {
      disposeWaterScene(world, system);
      releaseDecoders();
    },
  };
}

function syncSingleBodyCollision(
  world: World,
  physics: PhysicsWorld,
  state: SceneLifecycleState,
  guid: string,
  mount: BodyMountRecord,
  snapshot: WaterBodySnapshot,
): WaterSceneCollisionFailure | undefined {
  const collisionRevision = snapshot.collisionGeneration ?? snapshot.sceneGeneration;
  const collisionSignature = `${collisionRevision}:${snapshot.asset.collision.enabled}`;
  const { entity } = mount;
  if (mount.collisionSignature === collisionSignature && physics.hasBody(entity)) {
    return undefined;
  }
  const fail = (
    stage: WaterSceneCollisionFailure['stage'],
    reason: string,
    code?: string,
  ): WaterSceneCollisionFailure => ({
    entity,
    bodyGuid: guid,
    stage,
    reason,
    ...(code ? { code } : {}),
  });

  if (!world.hasComponent(entity, RigidBody) && !world.hasComponent(entity, Collider)) {
    const added = world.addComponent(entity, {
      component: RigidBody,
      data: { type: RigidBodyTypeValue.static },
    });
    if (!added.ok) return fail('prepare', String(added.error));
  }
  if (
    !physics.hasBody(entity) ||
    !physics.prepareDerivedShapeCandidate ||
    !physics.admitDerivedShapeCandidate
  ) {
    return undefined;
  }

  const candidateResult = buildWaterPhysicsCandidateInput({
    entity,
    sourceKey: `water:${guid}`,
    revision: collisionRevision,
    body: snapshot.asset,
    bodyWorldMatrixM: snapshot.worldMatrixM,
    exclusionVolumes: snapshot.exclusionVolumes,
  });
  if (!candidateResult.ok) {
    return fail('cook', candidateResult.error.hint, candidateResult.error.code);
  }

  const { bodyType: _unusedBodyType, ...candidateInput } = candidateResult.value;
  const prepared = physics.prepareDerivedShapeCandidate(candidateInput);
  if (!prepared.ok) return fail('prepare', prepared.error.message, prepared.error.code);
  const admitted = physics.admitDerivedShapeCandidate(prepared.value);
  if (!admitted.ok) return fail('admit', admitted.error.message, admitted.error.code);

  state.bodies.set(guid, { ...mount, collisionSignature });
  return undefined;
}

export function reconcileWaterSceneCollisions(
  world: World,
  water: WaterSystem,
  status?: WaterSceneStatus,
): void {
  if (fixedStepIsDeferred(world) || !world.hasResource(PhysicsWorldResource)) return;
  const state = lifecycleByWorld.get(world);
  if (!state || state.disposing) return;
  const physics = world.getResource<PhysicsWorld>(PhysicsWorldResource);
  if (!physics.prepareDerivedShapeCandidate || !physics.admitDerivedShapeCandidate) return;

  const failures: WaterSceneCollisionFailure[] = [];
  for (const [guid, mount] of state.bodies) {
    const bodySnapshot = water.snapshot(guid);
    const failure = bodySnapshot
      ? syncSingleBodyCollision(world, physics, state, guid, mount, bodySnapshot)
      : undefined;
    if (failure) failures.push(failure);
  }
  if (status) {
    status.waterCollisionFailures = publishFrozenList(
      status.waterCollisionFailures,
      failures,
      sameCollisionFailure,
    );
  }
}

export function intersectWaterTerrainProvidersWithZones(
  zones: readonly {
    readonly guid: string;
    readonly boundsXZ: {
      readonly minM: readonly [number, number];
      readonly maxM: readonly [number, number];
    };
  }[],
  providers: readonly WaterZoneTerrainProviderInput[],
): ReadonlyMap<string, readonly WaterZoneTerrainProviderInput[]> {
  const matchedByZone = new Map<string, WaterZoneTerrainProviderInput[]>();
  if (zones.length === 0 || providers.length === 0) return matchedByZone;
  for (const zone of [...zones].sort((left, right) => left.guid.localeCompare(right.guid))) {
    const overlapping = providers
      .filter((provider) => doBoundsOverlapXZ(provider.boundsXZ, zone.boundsXZ))
      .sort((left, right) => left.entity - right.entity);
    if (overlapping.length > 0) matchedByZone.set(zone.guid, overlapping);
  }
  return matchedByZone;
}

function collectActiveZones(
  state: SceneLifecycleState,
  world: World,
  assets: WaterSceneAssetAccess,
  status: WaterSceneStatus | undefined,
  readWorldMatrix: (entity: EntityHandle) => readonly number[],
): Map<string, ZoneRecord> {
  const previousZones = state.zones;
  const nextZones = new Map<string, ZoneRecord>();
  const seenGuids = new Set<string>();
  const duplicateGuids: string[] = [];
  const invalidTransforms: string[] = [];

  forEachComponentSpan(world, WaterZoneInstance, (entity, index, columns) => {
    const handle = columns.zone.get(index) as AssetHandle<'water-zone'>;
    const guid = assets.sourceGuid(handle);
    const version = assets.version(handle);
    const payload = assets.read(handle);
    if (!guid || version === undefined || payload?.kind !== 'water-zone') return;
    if (seenGuids.has(guid)) {
      duplicateGuids.push(guid);
      nextZones.delete(guid);
      return;
    }
    seenGuids.add(guid);

    const worldMatrixM = readWorldMatrix(entity);
    if (!isValidWorldMatrix(worldMatrixM)) {
      invalidTransforms.push(`scene-entity:${entity}`);
      return;
    }

    const previousVersion = state.zoneVersions.get(guid);
    const unchanged =
      previousVersion?.handle === handle &&
      previousVersion.version === version &&
      areWorldMatricesEqual(previousVersion.worldMatrixM, worldMatrixM);
    const generation = unchanged
      ? previousVersion.generation
      : (previousVersion?.generation ?? 0) + 1;
    const frozenMatrix = unchanged ? previousVersion.worldMatrixM : freezeWorldMatrix(worldMatrixM);
    if (!unchanged) {
      state.zoneVersions.set(guid, { handle, version, generation, worldMatrixM: frozenMatrix });
    }
    const zoneAsset = payload as WaterZoneAsset;
    const previousRecord = previousZones.get(guid);
    const zoneRecord =
      unchanged && previousRecord?.generation === generation && previousRecord.asset === zoneAsset
        ? previousRecord
        : {
            handle,
            guid,
            generation,
            version,
            worldMatrixM: frozenMatrix,
            asset: zoneAsset,
          };
    nextZones.set(guid, zoneRecord);
  });

  if (status) {
    status.duplicateZoneAssetGuids = publishSortedStrings(
      status.duplicateZoneAssetGuids,
      duplicateGuids,
    );
    status.invalidZoneTransforms = publishSortedStrings(
      status.invalidZoneTransforms,
      invalidTransforms,
    );
  }
  return nextZones;
}

function reconcileZonesAndTerrain(
  state: SceneLifecycleState,
  world: World,
  assets: WaterSceneAssetAccess,
  water: WaterSystem,
  status: WaterSceneStatus | undefined,
  readWorldMatrix: (entity: EntityHandle) => readonly number[],
): void {
  const previousZones = state.zones;
  const nextZones = collectActiveZones(state, world, assets, status, readWorldMatrix);
  const zonesIdentical =
    previousZones.size === nextZones.size &&
    [...previousZones].every(([guid, record]) => nextZones.get(guid) === record);
  if (!zonesIdentical) {
    state.zones = nextZones;
    state.enumeratedZones =
      nextZones.size === 0
        ? EMPTY_FROZEN_LIST
        : Object.freeze(
            [...nextZones.values()].map(({ guid, generation, asset }) =>
              Object.freeze({ guid, generation, asset }),
            ),
          );
  }

  const zoneBoundsByGuid = new Map<string, BoundsXZ>();
  for (const zone of state.zones.values()) {
    const halfSpanX = zone.asset.extentM.spanXM / 2;
    const halfSpanZ = zone.asset.extentM.spanZM / 2;
    const bounds = computeTransformedBoundsXZ(
      zone.worldMatrixM,
      -halfSpanX,
      -halfSpanZ,
      halfSpanX,
      halfSpanZ,
    );
    if (bounds) zoneBoundsByGuid.set(zone.guid, bounds);
  }

  const readyTerrains: WaterZoneTerrainProviderInput[] = [];
  const pendingTerrainBounds: BoundsXZ[] = [];
  const liveTerrainEntities = new Set<number>();

  forEachComponentSpan(world, WaterTerrainProvider, (entity, index, columns) => {
    const handle = columns.terrain.get(index) as AssetHandle<'terrain'>;
    const matrix = readWorldMatrix(entity);
    liveTerrainEntities.add(entity);

    const guid = assets.sourceGuid(handle);
    const version = assets.version(handle);
    const payload = guid && version !== undefined ? assets.read(handle) : undefined;
    if (
      !guid ||
      version === undefined ||
      payload?.kind !== 'terrain' ||
      !terrainTranslationValid(payload as TerrainAsset, matrix)
    ) {
      const retainedBounds =
        state.terrainBounds.get(entity) ??
        (isValidWorldMatrix(matrix)
          ? {
              minM: [matrix[12] ?? 0, matrix[14] ?? 0] as [number, number],
              maxM: [matrix[12] ?? 0, matrix[14] ?? 0] as [number, number],
            }
          : undefined);
      if (retainedBounds) pendingTerrainBounds.push(retainedBounds);
      return;
    }

    const terrain = payload as TerrainAsset;
    const bounds = computeTransformedBoundsXZ(
      matrix,
      0,
      0,
      (terrain.columns - 1) * terrain.spacing,
      (terrain.rows - 1) * terrain.spacing,
    );
    if (bounds) {
      state.terrainBounds.set(entity, bounds);
      readyTerrains.push({
        entity,
        terrainGuid: guid,
        terrainVersion: version,
        worldMatrixM: matrix,
        boundsXZ: bounds,
        terrainAsset: terrain,
      });
    }
  });

  for (const entity of state.terrainBounds.keys()) {
    if (!liveTerrainEntities.has(entity)) state.terrainBounds.delete(entity);
  }

  const providersByZone =
    readyTerrains.length > 0 && zoneBoundsByGuid.size > 0
      ? intersectWaterTerrainProvidersWithZones(
          [...zoneBoundsByGuid].map(([guid, boundsXZ]) => ({ guid, boundsXZ })),
          readyTerrains,
        )
      : undefined;
  for (const [zoneGuid, zone] of state.zones) {
    const zoneBounds = zoneBoundsByGuid.get(zoneGuid);
    const hasPendingTerrain =
      zoneBounds !== undefined &&
      pendingTerrainBounds.some((pendingBounds) => doBoundsOverlapXZ(pendingBounds, zoneBounds));
    if (hasPendingTerrain) {
      water.markZoneGroundInputsPending(zoneGuid, zone.generation);
    } else {
      water.reconcileZoneGroundInputs(
        zoneGuid,
        zone.generation,
        providersByZone?.get(zoneGuid) ?? EMPTY_FROZEN_LIST,
      );
    }
  }

  if (previousZones !== state.zones) {
    for (const zoneGuid of previousZones.keys()) {
      if (!state.zones.has(zoneGuid)) {
        water.unobserveZoneGround(zoneGuid);
        water.retireWaterMeshZone(zoneGuid);
      }
    }
  }
}

function computeVerticesAabbXZ(vertices: ArrayLike<number>, matrix: readonly number[]): BoundsXZ {
  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;

  for (let index = 0; index + 2 < vertices.length; index += 3) {
    const x = Number(vertices[index]);
    const y = Number(vertices[index + 1]);
    const z = Number(vertices[index + 2]);
    const worldX =
      (matrix[0] ?? 0) * x + (matrix[4] ?? 0) * y + (matrix[8] ?? 0) * z + (matrix[12] ?? 0);
    const worldZ =
      (matrix[2] ?? 0) * x + (matrix[6] ?? 0) * y + (matrix[10] ?? 0) * z + (matrix[14] ?? 0);
    minX = Math.min(minX, worldX);
    maxX = Math.max(maxX, worldX);
    minZ = Math.min(minZ, worldZ);
    maxZ = Math.max(maxZ, worldZ);
  }
  return { minM: [minX, minZ], maxM: [maxX, maxZ] };
}

export function waterExclusionIntersectsBody(
  body: WaterBodyAsset,
  bodyWorldMatrixM: readonly number[],
  centerM: readonly number[],
  halfExtentsM: readonly number[],
  exclusionWorldMatrixM: readonly number[],
): boolean {
  if (
    !isValidWorldMatrix(bodyWorldMatrixM) ||
    !isValidWorldMatrix(exclusionWorldMatrixM) ||
    centerM.length !== 3 ||
    halfExtentsM.length !== 3
  ) {
    return false;
  }
  const prismParts = waterBodyQueryPrismParts(body);
  if (!prismParts.ok) return false;

  const [cx, cy, cz] = [Number(centerM[0]), Number(centerM[1]), Number(centerM[2])];
  const [hx, hy, hz] = [Number(halfExtentsM[0]), Number(halfExtentsM[1]), Number(halfExtentsM[2])];

  let offset = 0;
  for (const signX of [-1, 1]) {
    for (const signY of [-1, 1]) {
      for (const signZ of [-1, 1]) {
        scratchExclusionCorners[offset++] = cx + signX * hx;
        scratchExclusionCorners[offset++] = cy + signY * hy;
        scratchExclusionCorners[offset++] = cz + signZ * hz;
      }
    }
  }
  const exclusionBoxXZ = computeVerticesAabbXZ(scratchExclusionCorners, exclusionWorldMatrixM);
  return prismParts.value.some((vertices) =>
    doBoundsOverlapXZ(computeVerticesAabbXZ(vertices, bodyWorldMatrixM), exclusionBoxXZ),
  );
}

function syncFluidImpulses(
  world: World,
  water: WaterSystem,
  entity: EntityHandle,
  instanceId: string,
): void {
  const routeState = fluidRoutesByWorld.get(world);
  if (!routeState) return;
  if (routeState.route === 'publish') {
    const pendingImpulses = water.fluid.takePendingImpulses(instanceId);
    const existing = world.hasComponent(entity, WaterFluidImpulseStream)
      ? world.get(entity, WaterFluidImpulseStream)
      : undefined;
    if (existing === undefined) {
      world.addComponent(entity, { component: WaterFluidImpulseStream, data: {} }).unwrap();
    }
    if (pendingImpulses.length === 0) return;
    const prevSeq = existing?.ok ? existing.value.sequence : 0;
    const prevRows = existing?.ok ? existing.value.rows : [];
    world
      .set(entity, WaterFluidImpulseStream, {
        sequence: (prevSeq + pendingImpulses.length) >>> 0,
        rows: appendImpulseRows(prevRows, pendingImpulses),
      })
      .unwrap();
    return;
  }

  if (!world.hasComponent(entity, WaterFluidImpulseStream)) return;
  const stream = world.get(entity, WaterFluidImpulseStream);
  if (!stream.ok) return;
  const fresh = freshImpulses(
    stream.value.sequence,
    stream.value.rows,
    routeState.applied.get(entity),
  );
  routeState.applied.set(entity, stream.value.sequence);
  for (const impulse of fresh) water.fluid.enqueueImpulse(instanceId, impulse);
}

function reconcileFluidSimulations(
  world: World,
  assets: WaterSceneAssetAccess,
  water: WaterSystem,
  status?: WaterSceneStatus,
): void {
  const fluidInputs: WaterFluidInstanceInput[] = [];
  const fluidTargets: { readonly entity: EntityHandle; readonly instanceId: string }[] = [];
  forEachComponentSpan(world, WaterFluidSimulation, (entity, index, columns) => {
    const handle = columns.recipe.get(index) as AssetHandle<'water-simulation-recipe'>;
    const recipeGuid = assets.sourceGuid(handle);
    const recipeVersion = assets.version(handle);
    const recipe = assets.read(handle);
    if (
      !recipeGuid ||
      recipeVersion === undefined ||
      recipe?.kind !== 'water-simulation-recipe' ||
      recipe.system !== 'fluid-simulation'
    ) {
      return;
    }
    const bodyGuid = `scene-entity:${Number(columns.body[index])}`;
    const bodySnapshot = water.snapshot(bodyGuid);
    if (!bodySnapshot) return;

    const matrix = readEntityWorldMatrix(world, entity);
    const waveFoamCenterM = world.get(entity, WaterFluidSimulation).unwrap().waveFoamCenterM;
    const noiseKind =
      assets.referenceKind?.(recipe.impulseNoiseGuid) === 'gpu-texture' ? 'gpu-texture' : 'texture';
    const impulseNoiseDependency = assets.dependency?.(recipe.impulseNoiseGuid, noiseKind) ?? {
      guid: recipe.impulseNoiseGuid,
      kind: noiseKind,
      status: 'unavailable' as const,
    };
    const instanceId = `scene-entity:${entity}`;
    fluidTargets.push({ entity, instanceId });
    fluidInputs.push({
      instanceId,
      recipeGuid,
      recipeVersion: String(recipeVersion),
      recipe: recipe as WaterFluidRecipe,
      bodyGuid,
      bodyGeneration: bodySnapshot.sceneGeneration,
      centerM: [Number(matrix[12]), Number(matrix[13]), Number(matrix[14])],
      waveFoamCenterM: [
        Number(waveFoamCenterM[0]),
        Number(waveFoamCenterM[1]),
        Number(waveFoamCenterM[2]),
      ],
      enabled: columns.enabled[index] !== 0,
      resetRevision: Number(columns.resetRevision[index]),
      impulseNoiseDependency,
    });
  });

  const reconcileResult = water.fluid.reconcile(fluidInputs);
  for (const target of fluidTargets) {
    syncFluidImpulses(world, water, target.entity, target.instanceId);
  }
  if (status) {
    status.waterFluidFailures = publishFrozenList(
      status.waterFluidFailures,
      reconcileResult.ok ? EMPTY_FROZEN_LIST : [reconcileResult.error],
      sameFluidFailure,
    );
  }
}

function collectDesiredBodies(
  world: World,
  assets: WaterSceneAssetAccess,
  readWorldMatrix: (entity: EntityHandle) => readonly number[],
) {
  const invalidBodyTransforms: string[] = [];
  const unsupportedCustomParticipation: string[] = [];
  const liveBodyEntities = new Set<number>();
  const desiredBodies = new Map<string, DesiredBodyTarget>();

  forEachComponentSpan(world, WaterBodyInstance, (entity, index, columns) => {
    const bodyId = `scene-entity:${entity}`;
    const handle = columns.body.get(index) as AssetHandle<'water-body'>;
    const sourceAssetGuid = assets.sourceGuid(handle);
    const version = assets.version(handle);
    const payload = assets.read(handle);
    if (!sourceAssetGuid || version === undefined || payload?.kind !== 'water-body') return;

    const bodyAsset = payload as WaterBodyAsset;
    if (
      bodyAsset.type === 'custom' &&
      bodyAsset.flags.affectsWaterInfo &&
      !(bodyAsset.customMeshOverrideGuid && bodyAsset.waterInfoMeshGuid)
    ) {
      unsupportedCustomParticipation.push(bodyId);
    }

    const worldMatrixM = readWorldMatrix(entity);
    if (!isValidWorldMatrix(worldMatrixM)) {
      invalidBodyTransforms.push(bodyId);
      return;
    }

    liveBodyEntities.add(entity);
    desiredBodies.set(bodyId, {
      entity,
      handle,
      sourceAssetGuid,
      version,
      payload: bodyAsset,
      worldMatrixM,
      exclusions: [],
      dependencies: EMPTY_FROZEN_LIST,
      publication: assets.publication?.(handle),
    });
  });

  return {
    desiredBodies,
    liveBodyEntities,
    invalidBodyTransforms,
    unsupportedCustomParticipation,
  };
}

function collectSceneExclusions(
  world: World,
  desiredBodies: Map<string, DesiredBodyTarget>,
  liveBodyEntities: ReadonlySet<number>,
  readWorldMatrix: (entity: EntityHandle) => readonly number[],
) {
  const invalidExclusionTransforms: string[] = [];
  const invalidExclusionBodyEntities: string[] = [];

  forEachComponentSpan(world, WaterExclusionVolume, (entity, index, columns) => {
    const exclusionId = `scene-entity:${entity}`;
    const volume = world.get(entity, WaterExclusionVolume).unwrap();
    const matrix = readWorldMatrix(entity);
    if (
      !isValidWorldMatrix(matrix) ||
      !isFiniteSlice(volume.centerM, 3) ||
      !isFiniteSlice(volume.halfExtentsM, 3, true)
    ) {
      invalidExclusionTransforms.push(exclusionId);
      return;
    }

    const targetBodies = volume.waterBodies;
    for (let i = 0; i < targetBodies.length; i++) {
      const targetEntity = Number(targetBodies[i]);
      if (!liveBodyEntities.has(targetEntity)) {
        invalidExclusionBodyEntities.push(`${exclusionId}->scene-entity:${targetEntity}`);
      }
    }

    const centerM: [number, number, number] = [
      Number(volume.centerM[0]),
      Number(volume.centerM[1]),
      Number(volume.centerM[2]),
    ];
    const halfExtentsM: [number, number, number] = [
      Number(volume.halfExtentsM[0]),
      Number(volume.halfExtentsM[1]),
      Number(volume.halfExtentsM[2]),
    ];
    const isAdditive = columns.mode[index] === WaterExclusionMode.addListedBodiesToExclusion;
    let frozenMatrix: readonly number[] | undefined;

    for (const desired of desiredBodies.values()) {
      const listed = arrayLikeIncludes(targetBodies, desired.entity);
      if (
        (isAdditive ? listed : !listed) &&
        waterExclusionIntersectsBody(
          desired.payload,
          desired.worldMatrixM,
          centerM,
          halfExtentsM,
          matrix,
        )
      ) {
        frozenMatrix ??= freezeWorldMatrix(matrix);
        desired.exclusions.push({ entity, centerM, halfExtentsM, worldMatrixM: frozenMatrix });
      }
    }
  });

  for (const desired of desiredBodies.values()) {
    if (desired.exclusions.length > 1) {
      desired.exclusions.sort((left, right) => left.entity - right.entity);
    }
  }
  return { invalidExclusionTransforms, invalidExclusionBodyEntities };
}

/**
 * Zero-allocation deep numeric equality for `WaterExclusionVolumeSnapshot[]`, fixing in-place
 * translation/rotation/scale/extents edits (`WaterBodyExclusionVolume.cpp:203-246`).
 */
function areExclusionVolumesEqual(
  previousList: readonly WaterExclusionVolumeSnapshot[],
  nextList: readonly WaterExclusionVolumeSnapshot[],
): boolean {
  if (previousList.length !== nextList.length) return false;
  for (let i = 0; i < previousList.length; i++) {
    const left = previousList[i];
    const right = nextList[i];
    if (
      !left ||
      !right ||
      left.entity !== right.entity ||
      !areSlicesEqual(left.centerM, right.centerM) ||
      !areSlicesEqual(left.halfExtentsM, right.halfExtentsM) ||
      !areSlicesEqual(left.worldMatrixM, right.worldMatrixM)
    ) {
      return false;
    }
  }
  return true;
}

function applyDesiredBodies(
  state: SceneLifecycleState,
  water: WaterSystem,
  desiredBodies: Map<string, DesiredBodyTarget>,
): void {
  for (const [bodyId, desired] of desiredBodies) {
    const currentMount = state.bodies.get(bodyId);
    const currentSnapshot = water.snapshot(bodyId);
    const bodyCoreUnchanged =
      currentMount !== undefined &&
      currentSnapshot !== undefined &&
      currentMount.handle === desired.handle &&
      currentMount.version === desired.version &&
      currentMount.sourceAssetGuid === desired.sourceAssetGuid &&
      areWorldMatricesEqual(currentSnapshot.worldMatrixM, desired.worldMatrixM) &&
      currentMount.dependencies.length === desired.dependencies.length &&
      currentMount.dependencies.every(
        (dep, i) =>
          dep.status === desired.dependencies[i]?.status &&
          dep.payload === desired.dependencies[i]?.payload,
      );

    if (!bodyCoreUnchanged) {
      const reloadResult = water.hotReloadBody(
        bodyId,
        String(desired.version),
        desired.payload,
        desired.sourceAssetGuid,
        desired.worldMatrixM,
        desired.exclusions,
        desired.dependencies,
        desired.publication,
        desired.entity,
      );
      if (reloadResult.ok) {
        state.bodies.set(bodyId, {
          entity: desired.entity,
          handle: desired.handle,
          sourceAssetGuid: desired.sourceAssetGuid,
          version: desired.version,
          dependencies: reloadResult.value.dependencies,
        });
      }
    } else if (
      currentSnapshot &&
      !areExclusionVolumesEqual(currentSnapshot.exclusionVolumes, desired.exclusions)
    ) {
      water.setExclusionVolumes(bodyId, desired.exclusions);
    }
  }

  for (const bodyId of state.bodies.keys()) {
    if (!desiredBodies.has(bodyId)) {
      water.unmountBody(bodyId);
      state.bodies.delete(bodyId);
    }
  }
}

export function reconcileWaterScene(
  world: World,
  assets: WaterSceneAssetAccess,
  water: WaterSystem,
  status?: WaterSceneStatus,
  readWorldMatrix?: (entity: number) => readonly number[],
): void {
  const state = lifecycleByWorld.get(world);
  if (!state) return;
  const resolveWorldMatrix: (entity: EntityHandle) => readonly number[] =
    readWorldMatrix ?? ((entity) => readEntityWorldMatrix(world, entity));

  reconcileZonesAndTerrain(state, world, assets, water, status, resolveWorldMatrix);
  const { desiredBodies, liveBodyEntities, invalidBodyTransforms, unsupportedCustomParticipation } =
    collectDesiredBodies(world, assets, resolveWorldMatrix);

  if (assets.syncWaterGeometryMeshes || assets.syncBodyDependencies) {
    const meshGuids = new Set<string>();
    const dependencyRefs = new Map<string, { guid: string; kind: string }>();
    for (const desired of desiredBodies.values()) {
      for (const ref of waterBodyReferences(desired.payload, 'scene')) {
        if (ref.kind === 'mesh') meshGuids.add(ref.guid);
        else dependencyRefs.set(`${ref.kind}:${ref.guid}`, { guid: ref.guid, kind: ref.kind });
      }
    }
    for (const zone of state.zones.values()) {
      if (zone.asset.farMaterialGuid) {
        dependencyRefs.set(`material:${zone.asset.farMaterialGuid}`, {
          guid: zone.asset.farMaterialGuid,
          kind: 'material',
        });
      }
    }
    assets.syncWaterGeometryMeshes?.(
      meshGuids.size === 0 ? EMPTY_FROZEN_LIST : [...meshGuids].sort(),
    );
    assets.syncBodyDependencies?.(
      dependencyRefs.size === 0 ? EMPTY_FROZEN_LIST : [...dependencyRefs.values()],
    );
  }
  for (const desired of desiredBodies.values()) {
    desired.dependencies = collectBodyDependencies(desired.payload, assets);
  }

  const { invalidExclusionTransforms, invalidExclusionBodyEntities } = collectSceneExclusions(
    world,
    desiredBodies,
    liveBodyEntities,
    resolveWorldMatrix,
  );
  applyDesiredBodies(state, water, desiredBodies);
  reconcileFluidSimulations(world, assets, water, status);

  if (status) {
    status.invalidBodyTransforms = publishSortedStrings(
      status.invalidBodyTransforms,
      invalidBodyTransforms,
    );
    status.invalidExclusionTransforms = publishSortedStrings(
      status.invalidExclusionTransforms,
      invalidExclusionTransforms,
    );
    status.invalidExclusionBodyEntities = publishSortedStrings(
      status.invalidExclusionBodyEntities,
      invalidExclusionBodyEntities,
    );
    status.unsupportedCustomParticipation = publishSortedStrings(
      status.unsupportedCustomParticipation,
      unsupportedCustomParticipation,
    );
    if (status.waterGeometryRecookRequired.length !== 0) {
      status.waterGeometryRecookRequired = EMPTY_FROZEN_LIST;
    }
  }
}

export function registryWaterMaterialReference(
  assets: AssetRegistry,
  guid: string,
): WaterMaterialResolution {
  const handle = runtimeAssetReference(assets, guid);
  if (handle === undefined) return { kind: 'unavailable' };
  const readResult = assets.read(handle as AssetHandle);
  if (!readResult.ok || (readResult.value as Asset).kind !== 'material') {
    return { kind: readResult.ok ? 'invalid-kind' : 'unavailable' };
  }

  const materialAsset = readResult.value as Extract<Asset, { kind: 'material' }>;
  const projection = assets.getMaterialProjectionForPayload(materialAsset);
  const publishedPasses = projection?.passes.flatMap((projectedPass) => {
    const authoredPass = materialAsset.passes?.find((entry) => entry.name === projectedPass.name);
    const lightMode = authoredPass ? materialPassLightMode(authoredPass) : undefined;
    return lightMode
      ? [
          {
            lightMode,
            abis: projectedPass.programs.flatMap((program) => (program.abi ? [program.abi] : [])),
          },
        ]
      : [];
  });

  return {
    kind: 'valid',
    asset: materialAsset,
    ...(publishedPasses === undefined ? {} : { publishedPasses }),
  };
}

const getWaterSystemResource = (world: World): WaterSystem | undefined =>
  world.hasResource(WATER_SYSTEM_RESOURCE) ? world.getResource(WATER_SYSTEM_RESOURCE) : undefined;

const unboundWaterSystemError = (): Result<never, WaterError> =>
  err({ code: 'zone-unbound', expected: 'WaterSystem resource', hint: 'install waterScenePlugin' });

export function waterSceneSnapshot(world: World, entity: number): WaterBodySnapshot | undefined {
  return getWaterSystemResource(world)?.snapshot(`scene-entity:${entity}`);
}

export function waterSceneZoneSnapshot(world: World, zoneGuid: string) {
  return getWaterSystemResource(world)
    ?.zoneSnapshots()
    .find((zone) => zone.guid === zoneGuid);
}

export function waterSceneZoneGround(world: World, zoneGuid: string) {
  return getWaterSystemResource(world)?.zoneGroundSnapshot(zoneGuid);
}

export function invalidateWaterSceneZoneGround(
  world: World,
  zoneGuid: string,
  zoneGeneration: number,
): Result<unknown, WaterError> {
  return (
    getWaterSystemResource(world)?.invalidateZoneGround(zoneGuid, zoneGeneration) ??
    unboundWaterSystemError()
  );
}

export function acceptWaterSceneZoneGround(
  world: World,
  zoneGuid: string,
  groundGeneration: number,
): Result<boolean, WaterError> {
  return (
    getWaterSystemResource(world)?.acceptZoneGround(zoneGuid, groundGeneration) ??
    unboundWaterSystemError()
  );
}

export function waterSceneBuildMeshView(
  world: World,
  zoneGuid: string,
  view: WaterMeshViewInput,
): Result<WaterZoneMeshPublication, WaterError> {
  const zone = waterSceneZoneSnapshot(world, zoneGuid);
  if (!zone) {
    return err({
      code: 'zone-unbound',
      expected: `mounted WaterZone ${zoneGuid}`,
      hint: 'spawn WaterZoneInstance first',
    });
  }
  return world
    .getResource(WATER_SYSTEM_RESOURCE)
    .buildZoneMeshView(zone.guid, zone.generation, zone.asset, view);
}

export function waterSceneBuildMeshViews(
  world: World,
  view: WaterMeshViewInput,
): readonly WaterZoneMeshPublication[] {
  const waterSystem = getWaterSystemResource(world);
  if (!waterSystem) return EMPTY_FROZEN_LIST;
  return waterSystem.zoneSnapshots().flatMap((zone) => {
    const built = waterSystem.buildZoneMeshView(zone.guid, zone.generation, zone.asset, view);
    return built.ok ? [built.value] : [];
  });
}

export function waterSceneMeshView(
  world: World,
  zoneGuid: string,
  viewId: string,
): WaterZoneMeshPublication | undefined {
  return getWaterSystemResource(world)?.zoneMeshView(zoneGuid, viewId);
}
