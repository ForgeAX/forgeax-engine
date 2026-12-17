import type { AssetRegistry } from '@forgeax/engine-assets-runtime';

import { runtimeAssetReference } from '@forgeax/engine-assets-runtime/internal';

import type { EntityHandle } from '@forgeax/engine-ecs';

import {
  beginScheduleWork,
  defineResource,
  defineSystem,
  FixedUpdate,
  fixedStepIsDeferred,
  hasScheduleRunObservers,
  registerScheduleWork,
  Update,
  type World,
} from '@forgeax/engine-ecs';

import { createStateProjection, readEntityComponentEpoch } from '@forgeax/engine-ecs/projection';

import { worldRead } from '@forgeax/engine-ecs/world-read';

import { mat4, quat, vec3 } from '@forgeax/engine-math';

import {
  type BodyMotion,
  Collider,
  type DerivedPhysicsAdmissionState,
  type DerivedPhysicsCandidate,
  type DerivedPhysicsCollisionReceipt,
  DerivedPhysicsError,
  PhysicsSimulation,
  PhysicsSync,
  type PhysicsWorld,
  PhysicsWorldResource,
  PhysicsWritebackPhase,
  RigidBody,
  type RigidBodyType,
  RigidBodyTypeValue,
  rigidBodyTypeFromF32,
} from '@forgeax/engine-physics';

import type { Plugin } from '@forgeax/engine-plugin';
import type { ReceivedWorldSystems } from '@forgeax/engine-render';

import {
  ChildOf,
  GlobalTransform,
  PropagateTransforms,
  Transform,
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

import { terrainTranslationValid } from '@forgeax/engine-terrain';
import {
  type Asset,
  type AssetError,
  type AssetHandle,
  type AssetKind,
  canonicalJson,
  err,
  type MeshAsset,
  materialPassLightMode,
  ok,
  type Result,
  sha256,
  sha256Bytes,
  type TerrainAsset,
  type TextureAsset,
  unpackSlot,
  WATER_BODY_DEFAULT_SHAPE_DILATION_M,
  type WaterBodyAsset,
  type WaterZoneAsset,
} from '@forgeax/engine-types';
import {
  buildWaterPhysicsCandidateInput,
  validateWaterRuntimeBody,
  type WaterBakedQueryGrid,
  type WaterBodySnapshot,
  type WaterDependencySnapshot,
  type WaterDirtyKind,
  type WaterError,
  type WaterExclusionVolumeSnapshot,
  type WaterFluidError,
  type WaterFluidInstanceInput,
  type WaterMaterialResolution,
  type WaterMeshViewInput,
  type WaterOperationObserver,
  type WaterQueryBodySnapshot,
  type WaterSurfaceSourceDescriptor,
  WaterSystem,
  type WaterTerrainQuerySample,
  type WaterZoneGroundQuerySnapshot,
  type WaterZoneMeshPublication,
  type WaterZoneTerrainProviderInput,
  waterBodyQueryPrismParts,
} from '../index.js';
import { createWaterRenderSource, requireWaterValue, waterBodyReferences } from '../internal.js';
import { installWaterBuoyancy } from './water-buoyancy.js';
import { installWaterContactProbes } from './water-contact-probes.js';
import { appendImpulseRows, freshImpulses } from './water-fluid-impulse-stream';

import {
  WaterBuoyancy,
  WaterBuoyancyCompletion,
  WaterSceneCollisionReconcile,
  WaterSceneReconcile,
} from './water-system-order.js';

declare module '@forgeax/engine-plugin' {
  interface EngineContextServices {
    assets?: AssetRegistry;
  }
}

import { WATER_SYSTEM_RESOURCE, waterAssetDecoderContributions } from '../index.js';

/** A registry decodes water assets while one water install holds these leases. */
function leaseWaterDecoders(assets: AssetRegistry): () => void {
  const leases = waterAssetDecoderContributions.map((contribution) =>
    assets.installDecoder(contribution.kind as AssetKind<unknown>, contribution.decoder),
  );
  return () => {
    for (const lease of leases) lease.dispose();
  };
}

export const WATER_SCENE_STATUS_RESOURCE = defineResource<WaterSceneStatus>('WaterSceneStatus');

const SYSTEM = 'waterSceneReconcile';

const COLLISION_SYSTEM = 'waterSceneCollisionReconcile';

const WATER_SCENE_PROFILE_WORK = [
  'water/mesh/input-signature-match',
  'water/mesh/publication-signature-match',
  'water/mesh/publication-copy',
  'water/zone/ground-snapshot-copy',
] as const;

const COLLISION_RECEIPT_SYSTEM = 'waterSceneCollisionReceiptCommit';

const IDENTITY_MATRIX = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] as const;

function persistWaterSceneAssetSnapshot(
  state: Lifecycle,
  assets: WaterSceneAssetAccess,
  snapshot: WaterSceneAssetSnapshot,
): void {
  if (state.geometryMeshOwner === assets && versionedRegistryAccesses.has(assets as object))
    state.assetSnapshots.set(Number(snapshot.handle), snapshot);
}

function retireAssetSnapshot(state: Lifecycle, handle: AssetHandle, kind: string): void {
  const identity = Number(handle);
  const snapshot = state.assetSnapshots.get(identity);
  if (snapshot?.handle === handle && snapshot.kind === kind) state.assetSnapshots.delete(identity);
}

function retireTerrainProviderHandle(state: Lifecycle, index: number): void {
  const previous = state.terrainProviderHandles.get(index);
  if (!previous) return;
  state.terrainProviderHandles.delete(index);
  const identity = Number(previous.handle);
  const count = state.terrainProviderHandleCounts.get(identity) ?? 0;
  if (count > 1) {
    state.terrainProviderHandleCounts.set(identity, count - 1);
    return;
  }
  state.terrainProviderHandleCounts.delete(identity);
  retireAssetSnapshot(state, previous.handle, 'terrain');
}

function trackTerrainProviderHandle(
  state: Lifecycle,
  index: number,
  entity: EntityHandle | undefined,
  handle: AssetHandle | undefined,
): void {
  const previous = state.terrainProviderHandles.get(index);
  if (previous && (previous.entity !== entity || previous.handle !== handle))
    retireTerrainProviderHandle(state, index);
  if (entity === undefined || handle === undefined) return;
  if (previous?.entity === entity && previous.handle === handle) return;
  state.terrainProviderHandles.set(index, { entity, handle });
  const identity = Number(handle);
  state.terrainProviderHandleCounts.set(
    identity,
    (state.terrainProviderHandleCounts.get(identity) ?? 0) + 1,
  );
}

function hasOtherLiveBodyAssetOwner(
  state: Lifecycle,
  instanceId: string,
  handle: AssetHandle,
): boolean {
  for (const [owner, body] of state.bodies)
    if (owner !== instanceId && !body.retiring && body.handle === handle) return true;
  return false;
}

function impulseNoiseKind(assets: WaterSceneAssetAccess, guid: string): 'texture' | 'gpu-texture' {
  return assets.referenceKind?.(guid) === 'gpu-texture' ? 'gpu-texture' : 'texture';
}

function waterDependencyVersion(
  dependency: WaterDependencySnapshot | undefined,
): string | undefined {
  const version = (dependency as RegistryVersionedWaterDependency | undefined)?.version;
  return typeof version === 'string' ? version : undefined;
}

function waterDependencyRevision(
  dependency: WaterDependencySnapshot | undefined,
): string | undefined {
  if (dependency === undefined) return undefined;
  const version = waterDependencyVersion(dependency);
  if (version !== undefined) return `version:${version}`;
  if (dependency.payload === undefined) return undefined;
  const payload =
    dependency.kind === 'mesh' ? meshPayloadDigest(dependency.payload as MeshAsset) : undefined;
  return `digest:${payload ?? sha256(canonicalJson(dependency.payload))}`;
}

export interface WaterScenePluginOptions {
  /** Packed Physics membership/filter groups for every camera's underwater trace. */
  readonly underwaterTraceFilterMask?: number;
  /**
   * `'publish'` when another World steps this World's fluid simulations (a render Worker): the
   * impulses gameplay enqueues here are carried to it on `WaterFluidImpulseStream`.
   */
  readonly fluidImpulses?: 'publish';
}

/** Which way a World carries fluid impulses, and the stream sequence each receiver has applied. */
const fluidImpulseRoutes = new WeakMap<
  World,
  { readonly route: 'publish' | 'receive'; readonly applied: Map<number, number> }
>();

function publishFluidImpulses(world: World, water: WaterSystem, instanceId: string): void {
  const entity = Number(instanceId.slice('scene-entity:'.length)) as EntityHandle;
  const taken = water.fluid.takePendingImpulses(instanceId);
  const current = world.hasComponent(entity, WaterFluidImpulseStream)
    ? world.get(entity, WaterFluidImpulseStream)
    : undefined;
  if (current === undefined) {
    // Present from the start, so the receiver knows the stream before its first impulse.
    world.addComponent(entity, { component: WaterFluidImpulseStream, data: {} }).unwrap();
  }
  if (taken.length === 0) return;
  world
    .set(entity, WaterFluidImpulseStream, {
      sequence: ((current?.ok ? current.value.sequence : 0) + taken.length) >>> 0,
      rows: appendImpulseRows(current?.ok ? current.value.rows : [], taken),
    })
    .unwrap();
}

function receiveFluidImpulses(
  world: World,
  water: WaterSystem,
  instanceId: string,
  applied: Map<number, number>,
): void {
  const entity = Number(instanceId.slice('scene-entity:'.length)) as EntityHandle;
  if (!world.hasComponent(entity, WaterFluidImpulseStream)) return;
  const stream = world.get(entity, WaterFluidImpulseStream);
  if (!stream.ok) return;
  const { sequence, rows } = stream.value;
  const fresh = freshImpulses(sequence, rows, applied.get(entity));
  applied.set(entity, sequence);
  // The source already admitted each one; a refusal here (capacity, a moved grid) drops it.
  for (const impulse of fresh) water.fluid.enqueueImpulse(instanceId, impulse);
}

export function waterScenePlugin(options: WaterScenePluginOptions = {}): Plugin {
  return {
    name: 'water-scene',
    inject: ['world', 'assets'],
    apply(ctx) {
      if (!ctx.assets) return;
      const assets = ctx.assets;
      ctx.effect(() => leaseWaterDecoders(assets), 'water/asset-decoders');
      const world = ctx.world;
      const status = {
        duplicateZoneAssetGuids: Object.freeze([]) as readonly string[],
        invalidBodyTransforms: Object.freeze([]) as readonly string[],
        invalidZoneTransforms: Object.freeze([]) as readonly string[],
        invalidExclusionTransforms: Object.freeze([]) as readonly string[],
        invalidExclusionBodyEntities: Object.freeze([]) as readonly string[],
        unsupportedCustomParticipation: Object.freeze([]) as readonly string[],
        waterGeometryRecookRequired: Object.freeze(
          [],
        ) as WaterSceneStatus['waterGeometryRecookRequired'],
        waterGeometryMeshFailures: Object.freeze([]) as readonly WaterSceneGeometryMeshFailure[],
        waterDependencyFailures: Object.freeze([]) as readonly WaterSceneDependencyFailure[],
        waterCollisionFailures: Object.freeze([]) as WaterSceneStatus['waterCollisionFailures'],
      };
      const assetAccess = registryAccess(ctx.assets, status);
      const system = createWaterSystem(world, assetAccess);
      const lifecycle = states.get(world);
      if (lifecycle) lifecycle.assetRegistry = ctx.assets;
      if (options.underwaterTraceFilterMask !== undefined)
        system.setUnderwaterTraceFilterMask(options.underwaterTraceFilterMask).unwrap();
      world.insertResource(WATER_SYSTEM_RESOURCE, system);
      world.insertResource(WaterRenderSource, createWaterRenderSource(system));
      world.insertResource(WATER_SCENE_STATUS_RESOURCE, status);
      provideWaterInfoOutputGenerations(world);
      if (options.fluidImpulses === 'publish')
        fluidImpulseRoutes.set(world, { route: 'publish', applied: new Map() });
      const releaseBuoyancy = installWaterBuoyancy(world, system, (entity) =>
        waterSceneSnapshot(world, entity),
      );
      ctx.effect(() => () => releaseBuoyancy(), 'water/buoyancy-lifecycle');
      const releaseContactProbes = installWaterContactProbes(world, system, (entity) =>
        waterSceneSnapshot(world, entity),
      );
      ctx.effect(() => () => releaseContactProbes(), 'water/contact-probes-lifecycle');
      const waterSceneCollisionSystem = defineSystem({
        name: COLLISION_SYSTEM,
        sets: [WaterSceneCollisionReconcile],
        after: [PhysicsSync],
        before: [WaterBuoyancy, PhysicsSimulation],
        queries: [],
        fn: () => reconcileWaterSceneCollisions(world, system, status),
      });
      world.addSystem(FixedUpdate, waterSceneCollisionSystem).unwrap();
      const waterSceneCollisionReceiptSystem = defineSystem({
        name: COLLISION_RECEIPT_SYSTEM,
        after: [PhysicsWritebackPhase],
        before: [WaterBuoyancyCompletion],
        queries: [],
        fn: () => commitCompletedWaterCollisionReceipts(world, system, status),
      });
      world.addSystem(FixedUpdate, waterSceneCollisionReceiptSystem).unwrap();
      const waterSceneReconcileSystem = defineSystem({
        name: SYSTEM,
        sets: [WaterSceneReconcile],
        after: [PropagateTransforms],
        queries: [],
        fn: () => {
          if (!states.get(world)?.disposing) {
            reconcileWaterScene(world, assetAccess, system, status);
          }
        },
      });
      world.addSystem(Update, waterSceneReconcileSystem).unwrap();
      if (lifecycle)
        lifecycle.systems = [
          [FixedUpdate, waterSceneCollisionSystem],
          [FixedUpdate, waterSceneCollisionReceiptSystem],
          [Update, waterSceneReconcileSystem],
        ];
      const releaseProfileWork = WATER_SCENE_PROFILE_WORK.map((work) =>
        registerScheduleWork(world, work),
      );
      ctx.effect(
        () => () => {
          for (const release of releaseProfileWork) release();
          return beginWaterSceneDisposal(world, system);
        },
        'water/scene-lifecycle',
      );
    },
  };
}

/**
 * A render World that receives authored water components by replication owns its own water
 * system: the same reconcile as the Scene plugin's, run by the receiver after each applied
 * delta. Gameplay systems (collision, buoyancy, contact probes) stay with the source World.
 * A renderer takes this function in `RendererOptions.receivedWorldSystems`.
 */
export function installWaterRenderWorld(world: World, assets: AssetRegistry): ReceivedWorldSystems {
  const status = {
    duplicateZoneAssetGuids: Object.freeze([]) as readonly string[],
    invalidBodyTransforms: Object.freeze([]) as readonly string[],
    invalidZoneTransforms: Object.freeze([]) as readonly string[],
    invalidExclusionTransforms: Object.freeze([]) as readonly string[],
    invalidExclusionBodyEntities: Object.freeze([]) as readonly string[],
    unsupportedCustomParticipation: Object.freeze([]) as readonly string[],
    waterGeometryRecookRequired: Object.freeze(
      [],
    ) as WaterSceneStatus['waterGeometryRecookRequired'],
    waterGeometryMeshFailures: Object.freeze([]) as readonly WaterSceneGeometryMeshFailure[],
    waterDependencyFailures: Object.freeze([]) as readonly WaterSceneDependencyFailure[],
    waterCollisionFailures: Object.freeze([]) as WaterSceneStatus['waterCollisionFailures'],
  };
  const releaseDecoders = leaseWaterDecoders(assets);
  const assetAccess = registryAccess(assets, status);
  const system = createWaterSystem(world, assetAccess);
  const lifecycle = states.get(world);
  if (lifecycle) lifecycle.assetRegistry = assets;
  world.insertResource(WATER_SYSTEM_RESOURCE, system);
  world.insertResource(WaterRenderSource, createWaterRenderSource(system));
  world.insertResource(WATER_SCENE_STATUS_RESOURCE, status);
  provideWaterInfoOutputGenerations(world);
  fluidImpulseRoutes.set(world, { route: 'receive', applied: new Map() });
  return {
    reconcile: () => {
      if (!states.get(world)?.disposing) reconcileWaterScene(world, assetAccess, system, status);
    },
    dispose: () => {
      const disposed = beginWaterSceneDisposal(world, system);
      releaseDecoders();
      return disposed;
    },
  };
}

function currentWaterProfileObserver(world: World): WaterOperationObserver | undefined {
  return hasScheduleRunObservers(world)
    ? { begin: (work) => beginScheduleWork(world, work) }
    : undefined;
}

function waterCollisionAdmissionIsInFlight(
  world: World,
  water: WaterSystem,
  guid: string,
  entity: number,
): boolean {
  const pending = states.get(world)?.pendingCollision.get(entity);
  return (
    (pending?.pairedBake === true || pending?.stagedScene === true) &&
    pending.bodyGeneration !== undefined &&
    water.bakedQueryGridCandidatePhase(guid, pending.bodyGeneration, pending.revision) !== undefined
  );
}

function waterNativeSourceAttached(world: World, guid: string, entity: number): boolean {
  const sourceKey = `water:${guid}`;
  try {
    const receipt = world
      .getResource<PhysicsWorld>(PhysicsWorldResource)
      .getDerivedCollisionReceipt?.(entity);
    if (receipt !== undefined)
      return receipt.sourceKey === sourceKey && receipt.sourceTransform !== undefined;
    const pendingCandidate = states.get(world)?.pendingCollision.get(entity)?.candidate;
    return (
      pendingCandidate?.input.sourceKey === sourceKey &&
      pendingCandidate.input.sourceTransform !== undefined
    );
  } catch {
    return false;
  }
}

function waterNativeCollisionRetired(world: World, guid: string, entity: number): boolean {
  try {
    const receipt = world
      .getResource<PhysicsWorld>(PhysicsWorldResource)
      .getDerivedCollisionReceipt?.(entity);
    return (
      receipt?.sourceKey === `water:${guid}` &&
      receipt.shapes.length === 0 &&
      receipt.sourceTransform === undefined
    );
  } catch {
    return false;
  }
}

function createWaterSystem(world: World, assets: WaterSceneAssetAccess): WaterSystem {
  states.set(world, {
    bodies: new Map(),
    pendingCollision: new Map(),
    queryPrismParts: new Map(),
    geometryConsumerOutputs: new Map(),
    geometryConsumerGeneration: 0,
    queryConsumerGeneration: 0,
    zones: new Map(),
    zoneEntities: new Map(),
    zoneVersions: new Map(),
    assetSnapshots: new Map(),
    terrainProviderProjection: createStateProjection(world, [WaterTerrainProvider]),
    terrainProviderHandles: new Map(),
    terrainProviderHandleCounts: new Map(),
    leases: new Map(),
    riverBakeNormalAssets: new Map(),
    geometryMeshOwner: assets,
  });
  return new WaterSystem(
    (guid) => {
      const state = states.get(world);
      const zone = state?.zones.get(guid);
      if (!zone) return undefined;
      const { source, ...version } = zone;
      return source?.asset ? { ...version, asset: source.asset } : version;
    },
    (asset) => collectWaterDependencies(asset, assets),
    () => {
      const state = states.get(world);
      if (!state) return Object.freeze([]);
      const zones: { guid: string; generation: number; asset: WaterZoneAsset }[] = [];
      for (const [guid, zone] of state.zones) {
        if (zone.source?.asset)
          zones.push({ guid, generation: zone.generation, asset: zone.source.asset });
      }
      return Object.freeze(zones);
    },
    (body, ground, positionM) => sampleWaterTerrainForQuery(body, ground, positionM, world, assets),
  );
}

function sampleWaterTerrainForQuery(
  body: WaterQueryBodySnapshot,
  ground: WaterZoneGroundQuerySnapshot | undefined,
  positionM: readonly [number, number, number],
  world: World,
  assets: WaterSceneAssetAccess,
): WaterTerrainQuerySample | undefined {
  if (
    body.binding.kind !== 'bound' ||
    !ground ||
    ground.zoneGuid !== body.binding.zoneGuid ||
    ground.zoneGeneration !== body.binding.zoneGeneration
  )
    return undefined;
  const state = states.get(world);
  for (const provider of ground.providers) {
    if (
      positionM[0] < provider.boundsXZ.minM[0] ||
      positionM[0] > provider.boundsXZ.maxM[0] ||
      positionM[2] < provider.boundsXZ.minM[1] ||
      positionM[2] > provider.boundsXZ.maxM[1]
    )
      continue;
    const resolveQueryTerrain = () => {
      let terrain: TerrainAsset | undefined;
      if (
        state?.geometryMeshOwner === assets &&
        versionedRegistryAccesses.has(assets as object) &&
        !ground.pending
      ) {
        const providerEntity = provider.entity as EntityHandle;
        const currentProvider = world.get(providerEntity, WaterTerrainProvider);
        const handle = currentProvider.ok ? currentProvider.value.terrain : undefined;
        const tracked = state.terrainProviderHandles.get(unpackSlot(providerEntity));
        const currentAsset =
          handle === undefined
            ? undefined
            : (assets as RegistryWaterSceneAssetAccess)[waterSceneCurrentAssetMetadata]?.(handle);
        if (
          handle !== undefined &&
          tracked?.entity === providerEntity &&
          tracked.handle === handle &&
          currentAsset?.sourceGuid === provider.terrainGuid &&
          currentAsset.version === provider.terrainVersion &&
          currentAsset.kind === 'terrain'
        ) {
          const cached = state.assetSnapshots.get(Number(handle));
          if (
            cached?.handle === handle &&
            cached.sourceGuid === provider.terrainGuid &&
            cached.version === provider.terrainVersion &&
            cached.kind === 'terrain' &&
            cached.payload.kind === 'terrain'
          )
            terrain = cached.payload;
        }
      }
      const resolveTerrainDependencyFallback = () => {
        if (terrain === undefined) {
          const dependency = assets.dependency?.(provider.terrainGuid, 'terrain');
          const payload = dependency?.payload as TerrainAsset | undefined;
          terrain =
            dependency?.status === 'valid' &&
            waterDependencyVersion(dependency) === String(provider.terrainVersion) &&
            payload?.kind === 'terrain'
              ? payload
              : undefined;
        }
      };
      resolveTerrainDependencyFallback();
      return terrain;
    };
    const terrain = resolveQueryTerrain();
    if (
      !terrain ||
      terrain.columns < 2 ||
      terrain.rows < 2 ||
      !(terrain.spacing > 0) ||
      terrain.heights.length !== terrain.columns * terrain.rows
    )
      continue;
    const sampleQueryTerrainProvider = (terrain: TerrainAsset) => {
      const matrix = provider.worldMatrixM;
      if (!validMatrix(matrix)) return undefined;
      const translationX = matrix[12],
        translationY = matrix[13],
        translationZ = matrix[14];
      if (translationX === undefined || translationY === undefined || translationZ === undefined)
        return undefined;
      const localX = positionM[0] - translationX;
      const localZ = positionM[2] - translationZ;
      const maxX = (terrain.columns - 1) * terrain.spacing,
        maxZ = (terrain.rows - 1) * terrain.spacing;
      if (localX < 0 || localZ < 0 || localX > maxX || localZ > maxZ) return undefined;
      const fx = localX / terrain.spacing,
        fz = localZ / terrain.spacing;
      const x0 = Math.min(Math.floor(fx), terrain.columns - 2),
        z0 = Math.min(Math.floor(fz), terrain.rows - 2);
      const tx = fx - x0,
        tz = fz - z0;
      const heightAt = (x: number, z: number) => terrain.heights[z * terrain.columns + x];
      const h00 = heightAt(x0, z0),
        h10 = heightAt(x0 + 1, z0),
        h01 = heightAt(x0, z0 + 1),
        h11 = heightAt(x0 + 1, z0 + 1);
      if (h00 === undefined || h10 === undefined || h01 === undefined || h11 === undefined)
        return undefined;
      const top = h00 * (1 - tx) + h10 * tx;
      const bottom = h01 * (1 - tx) + h11 * tx;
      const heightM = top * (1 - tz) + bottom * tz + translationY;
      if (Number.isFinite(heightM))
        return Object.freeze({
          heightM,
          providerGuid: provider.terrainGuid,
          providerVersion: provider.terrainVersion,
          zoneGeneration: ground.zoneGeneration,
          groundGeneration: ground.generation,
        });
      return undefined;
    };
    const sampled = sampleQueryTerrainProvider(terrain);
    if (sampled !== undefined) return sampled;
  }
  return undefined;
}

function getPhysicsWorld(world: World): PhysicsWorld | undefined {
  try {
    return world.getResource<PhysicsWorld>(PhysicsWorldResource);
  } catch {
    return undefined;
  }
}

function getWaterSystem(world: World): WaterSystem | undefined {
  return world.hasResource(WATER_SYSTEM_RESOURCE)
    ? world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE)
    : undefined;
}

function requireWaterSystem(world: World, action: string): Result<WaterSystem, WaterError> {
  const water = getWaterSystem(world);
  return water
    ? ok(water)
    : err({
        code: 'missing-dependency',
        expected: 'a live WaterSystem resource',
        hint: `install waterScenePlugin before ${action}`,
      });
}

function beginWaterSceneDisposal(world: World, water: WaterSystem): Promise<void> | undefined {
  const state = states.get(world);
  if (!state) return;
  if (state.disposal) return state.disposal;
  state.disposing = true;
  water.clearViewStates();
  water.fluid.clear();
  for (const [schedule, system] of state.systems ?? []) world.removeSystem(schedule, system);
  const retirements = new Map<number, string>(
    [...state.bodies.values()].map((body) => [body.entity, `scene-entity:${body.entity}`]),
  );
  for (const snapshot of water.snapshots()) {
    if (!snapshot.guid.startsWith('scene-entity:')) continue;
    const entity = Number(snapshot.guid.slice('scene-entity:'.length));
    if (Number.isSafeInteger(entity) && !retirements.has(entity))
      retirements.set(entity, snapshot.guid);
  }
  const physics = getPhysicsWorld(world);
  const pending = state?.pendingCollision;
  const disposal = (async () => {
    const failures: unknown[] = [];
    for (const [entity, guid] of retirements) {
      const sourceKey = `water:${guid}`;
      const tried = new Set<object>();
      const pendingCollision = pending?.get(entity);
      const pendingCandidate = pendingCollision?.candidate;
      const currentReceipt = physics?.getDerivedCollisionReceipt?.(entity);
      const cancelQueuedWaterSceneBake = () => {
        if (
          (pendingCollision?.pairedBake || pendingCollision?.stagedScene) &&
          pendingCollision.bodyGeneration !== undefined &&
          pendingCandidate?.input.sourceKey === sourceKey &&
          water.bakedQueryGridCandidatePhase(
            guid,
            pendingCollision.bodyGeneration,
            pendingCollision.revision,
          ) === 'queued'
        ) {
          const cancelled = physics
            ? cancelWaterCollisionCandidate(physics, pendingCandidate)
            : err(new Error('PhysicsWorld is unavailable while cancelling a queued River Bake'));
          if (!cancelled.ok) {
            failures.push(cancelled.error);
            return true;
          }
          water.rejectBakedQueryGridCandidate(
            guid,
            pendingCollision.bodyGeneration,
            pendingCollision.revision,
          );
          pending?.delete(entity);
        }

        return false;
      };
      if (cancelQueuedWaterSceneBake()) continue;
      const hasCurrentSource = currentReceipt?.sourceKey === sourceKey;
      const hasPendingSource = pending?.get(entity)?.candidate?.input.sourceKey === sourceKey;
      if ((hasCurrentSource || hasPendingSource) && !physics?.retireDerivedSource) {
        failures.push(
          new DerivedPhysicsError(
            'derived-candidate-invalid',
            `Physics must confirm native Water source retirement for ${sourceKey}`,
            'retain the Water Scene until this Physics backend can retire or cancel its owned source',
            { entity, reason: 'source-retirement-unsupported' },
          ),
        );
        continue;
      }
      let retirementFailed = false;
      try {
        while (physics?.retireDerivedSource) {
          const candidate = pending?.get(entity)?.candidate;
          const receipt = physics.getDerivedCollisionReceipt?.(entity);
          const credential =
            candidate?.input.sourceKey === sourceKey && !tried.has(candidate)
              ? candidate
              : receipt?.sourceKey === sourceKey && !tried.has(receipt.publication)
                ? receipt.publication
                : undefined;
          if (!credential) break;
          tried.add(credential);
          const retired = await physics.retireDerivedSource(credential);
          if (retired.ok) continue;
          if (retired.error.code !== 'derived-candidate-stale') {
            failures.push(retired.error);
            retirementFailed = true;
            break;
          }
        }
        if (retirementFailed) continue;
        const releaseRetiredWaterSceneSource = () => {
          if (
            (pendingCollision?.pairedBake || pendingCollision?.stagedScene) &&
            pendingCollision.bodyGeneration !== undefined
          )
            water.rejectBakedQueryGridCandidate(
              guid,
              pendingCollision.bodyGeneration,
              pendingCollision.revision,
            );
          pending?.delete(entity);
          const released = releaseWaterRigidBody(world, guid, physics);
          if (!released.ok) failures.push(released.error);
        };
        releaseRetiredWaterSceneSource();
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Water scene source retirement failed');
    finishWaterSceneDisposal(world, water);
  })();
  state.disposal = disposal.catch((cause: unknown) => {
    if (states.get(world) === state) delete state.disposal;
    throw cause;
  });
  return state.disposal;
}

function finishWaterSceneDisposal(world: World, water: WaterSystem): void {
  const state = states.get(world);
  if (!state?.disposing) return;
  const unmountFailures = water.snapshots().flatMap((snapshot) => {
    const unmounted = water.unmountBody(snapshot.guid);
    return unmounted.ok ? [] : [unmounted.error];
  });
  if (unmountFailures.length)
    throw new AggregateError(unmountFailures, 'Water scene snapshots remained in native admission');
  const releaseFailures: unknown[] = [];
  for (const [guid, lease] of state.leases) {
    const released = water.releaseSnapshot(lease);
    if (!released.ok) releaseFailures.push(released.error);
    else state.leases.delete(guid);
  }
  if (releaseFailures.length)
    throw new AggregateError(releaseFailures, 'Water scene snapshot leases could not be released');
  for (const leases of state.riverBakeNormalAssets.values()) {
    leases.accepted?.snapshot.dispose();
    leases.candidate?.snapshot.dispose();
  }
  state.riverBakeNormalAssets.clear();
  water.removeOceanPatch();
  state.assetSnapshots.clear();
  state.terrainProviderHandles.clear();
  state.terrainProviderHandleCounts.clear();
  state.queryPrismParts.clear();
  state.geometryConsumerOutputs.clear();
  state.geometryMeshOwner?.disposeWaterGeometryMeshes?.();
  state.geometryMeshOwner?.disposeBodyDependencies?.();
  for (const [schedule, system] of state.systems ?? []) world.removeSystem(schedule, system);
  world.removeResource(WATER_SYSTEM_RESOURCE);
  world.removeResource(WaterRenderSource);
  world.removeResource(WATER_SCENE_STATUS_RESOURCE);
  states.delete(world);
}

function collisionFailureFields(
  reason: unknown,
): Pick<WaterSceneCollisionFailure, 'reason' | 'code' | 'expected' | 'hint' | 'detail'> {
  if (typeof reason !== 'object' || reason === null) return { reason: String(reason) };
  const value = reason as {
    code?: unknown;
    expected?: unknown;
    hint?: unknown;
    detail?: unknown;
    message?: unknown;
  };
  const fields: {
    reason: string;
    code?: string;
    expected?: string;
    hint?: string;
    detail?: unknown;
  } = {
    reason: typeof value.message === 'string' ? value.message : String(reason),
  };
  if (typeof value.code === 'string') fields.code = value.code;
  if (typeof value.expected === 'string') fields.expected = value.expected;
  if (typeof value.hint === 'string') fields.hint = value.hint;
  if (value.detail !== undefined) {
    try {
      const serialized = JSON.stringify(value.detail);
      if (serialized !== undefined) fields.detail = JSON.parse(serialized) as unknown;
    } catch {
      // Non-serializable detail stays available on the original error only.
    }
  }
  return fields;
}

function reportCollisionFailure(
  status: WaterSceneStatus | undefined,
  entity: number,
  bodyGuid: string,
  stage: WaterSceneCollisionFailure['stage'],
  reason: unknown,
): void {
  if (!status) return;
  const failures = status.waterCollisionFailures.filter((failure) => failure.entity !== entity);
  failures.push(Object.freeze({ entity, bodyGuid, stage, ...collisionFailureFields(reason) }));
  status.waterCollisionFailures = Object.freeze(failures);
}

function clearCollisionFailure(
  status: WaterSceneStatus | undefined,
  entity: number,
  keepOwnershipExit = false,
): void {
  if (!status || status.waterCollisionFailures.length === 0) return;
  status.waterCollisionFailures = Object.freeze(
    status.waterCollisionFailures.filter(
      (failure) =>
        failure.entity !== entity ||
        (keepOwnershipExit &&
          failure.code === 'invalid-source' &&
          typeof failure.detail === 'object' &&
          failure.detail !== null &&
          'sourceOwnershipExit' in failure.detail),
    ),
  );
}

function tryCancelPendingCandidate(
  physics: PhysicsWorld,
  candidate: DerivedPhysicsCandidate | undefined,
  reportFailure: (reason: unknown) => void,
): boolean {
  if (!candidate) return true;
  const cancelled = cancelWaterCollisionCandidate(physics, candidate);
  if (cancelled.ok) return true;
  reportFailure(cancelled.error);
  return false;
}

function retireWaterCollision(
  world: World,
  entity: number,
  status?: WaterSceneStatus,
  bodyGuid = '',
): boolean {
  if (!Number.isSafeInteger(entity) || entity < 0) return true;
  const physics = getPhysicsWorld(world);
  const reportFailure = (reason: unknown) =>
    reportCollisionFailure(status, entity, bodyGuid, 'retire', reason);
  const finish = () => {
    const released = releaseWaterRigidBody(world, bodyGuid, physics);
    if (!released.ok) {
      reportFailure(released.error);
      return false;
    }
    clearCollisionFailure(status, entity);
    return true;
  };
  if (!physics || !supportsCollisionCandidates(physics)) return finish();
  const pending = requireWaterValue(states.get(world)).pendingCollision;
  const previous = pending.get(entity);
  const current = physics.getDerivedCollisionReceipt?.(entity);
  const expectedSourceKey = `water:${bodyGuid}`;
  if (current && current.sourceKey !== expectedSourceKey) {
    if (!tryCancelPendingCandidate(physics, previous?.candidate, reportFailure)) return false;
    pending.delete(entity);
    return true;
  }
  if (
    previous?.retiring &&
    current?.sourceKey === expectedSourceKey &&
    current.publication.revision >= previous.revision &&
    current.shapes.length === 0
  ) {
    pending.delete(entity);
    return finish();
  }
  if (!current) {
    if (!tryCancelPendingCandidate(physics, previous?.candidate, reportFailure)) return false;
    pending.delete(entity);
    return finish();
  }
  const clearPreviousCandidate = () => {
    if (previous?.candidate && (!previous.retiring || previous.failed))
      return tryCancelPendingCandidate(physics, previous.candidate, reportFailure);
    if (previous?.retiring && previous.candidate && !previous.failed) {
      const failure = physics.getDerivedFailure?.(entity);
      if (failure?.revision !== previous.revision) return false;
      if (!tryCancelPendingCandidate(physics, previous.candidate, reportFailure)) return false;
      pending.set(entity, {
        revision: previous.revision,
        digest: previous.digest,
        sourceKey: previous.sourceKey,
        retiring: true,
        failed: true,
      });
      reportFailure(failure.error);
    }
    return true;
  };
  if (!clearPreviousCandidate()) return false;
  const sourceKey = current.sourceKey ?? previous?.sourceKey ?? expectedSourceKey;
  if (sourceKey !== expectedSourceKey) {
    pending.delete(entity);
    return true;
  }
  const admitRetirement = () => {
    const revision = Math.max(current.publication.revision, previous?.revision ?? 0) + 1;
    const digest = `retire:${bodyGuid}:${revision}`;
    const prepared = physics.prepareDerivedShapeCandidate({
      entity,
      sourceKey,
      revision,
      shapes: [],
    });
    if (!prepared.ok) {
      pending.set(entity, { revision, digest, sourceKey, retiring: true, failed: true });
      reportFailure(prepared.error);
      return false;
    }
    const admitted = physics.admitDerivedShapeCandidate(prepared.value);
    if (!admitted.ok) {
      reportFailure(admitted.error);
      const keepCandidate = !tryCancelPendingCandidate(physics, prepared.value, reportFailure);
      pending.set(entity, {
        revision,
        digest,
        sourceKey,
        retiring: true,
        failed: true,
        ...(keepCandidate ? { candidate: prepared.value } : {}),
      });
      return false;
    }
    pending.set(entity, { revision, digest, sourceKey, retiring: true, candidate: admitted.value });
    return false;
  };
  return admitRetirement();
}

function releaseWaterRigidBody(
  world: World,
  bodyGuid: string,
  physics?: PhysicsWorld,
): ReturnType<World['removeComponent']> {
  const mount = states.get(world)?.bodies.get(bodyGuid);
  if (
    mount?.ownedRigidBodyEpoch === undefined ||
    readEntityComponentEpoch(world, mount.entity as EntityHandle, RigidBody) !==
      mount.ownedRigidBodyEpoch ||
    world.hasComponent(mount.entity as EntityHandle, Collider)
  )
    return ok(undefined);
  const constraints = physics?.hasBody(mount.entity)
    ? physics.getBodyConstraintCount?.(mount.entity)
    : undefined;
  if (constraints && (!constraints.ok || constraints.value > 0)) return ok(undefined);
  return world.removeComponent(mount.entity as EntityHandle, RigidBody);
}

/** Match ordinary PhysicsSync's authored rigid frame; Native motion is guarded separately. */
function authoredWaterBodyPose(world: World, entity: EntityHandle, matrix: readonly number[]) {
  if (!world.hasComponent(entity, ChildOf)) {
    const transform = world.get(entity, Transform);
    if (!transform.ok) return undefined;
    return {
      position: [...transform.value.pos] as [number, number, number],
      rotation: [...transform.value.quat] as [number, number, number, number],
    };
  }
  const position = vec3.create();
  const rotation = quat.create();
  const scale = vec3.create();
  mat4.decompose(position, rotation, scale, matrix);
  quat.normalize(rotation, rotation);
  return {
    position: [position[0], position[1], position[2]] as [number, number, number],
    rotation: [rotation[0], rotation[1], rotation[2], rotation[3]] as [
      number,
      number,
      number,
      number,
    ],
  };
}

type BorrowedWaterBody = Readonly<{
  bodyType: RigidBodyType;
  pose: Pick<BodyMotion, 'position' | 'rotation'>;
  motion: BodyMotion;
}>;

function resolveBorrowedWaterBody(
  world: World,
  physics: PhysicsWorld,
  entity: number,
  snapshot: WaterBodySnapshot,
  existing: DerivedPhysicsCollisionReceipt | undefined,
): Result<BorrowedWaterBody | undefined, unknown> {
  if (snapshot.asset.type !== 'river' || existing?.sourceTransform !== undefined)
    return ok(undefined);
  const authored = world.get(entity as EntityHandle, RigidBody);
  if (!authored.ok) return ok(undefined);
  const bodyType = rigidBodyTypeFromF32(authored.value.type);
  if (bodyType === 'static' && !existing?.shapes.length) return ok(undefined);
  const motion = physics.getBodyMotion?.(entity);
  if (!motion?.ok)
    return err(
      motion && !motion.ok
        ? motion.error
        : 'Physics cannot read the authored River Native rigid pose',
    );
  const pose = authoredWaterBodyPose(world, entity as EntityHandle, snapshot.worldMatrixM);
  return pose === undefined
    ? err('Scene cannot read the authored River rigid pose')
    : ok({ bodyType, motion: motion.value, pose });
}

function independentWaterCollision(
  existing: DerivedPhysicsCollisionReceipt | undefined,
  accepted: WaterBodySnapshot['outputReceipts']['collision'],
  pending: PendingWaterCollision | undefined,
): boolean {
  return (
    existing !== undefined &&
    existing.sourceTransform === undefined &&
    existing.shapes.length > 0 &&
    accepted === undefined &&
    pending?.candidate?.candidateId !== existing.publication.candidateId
  );
}

function borrowedWaterNativePoseMatches(
  world: World,
  entity: number,
  borrowed: BorrowedWaterBody | undefined,
  native: DerivedPhysicsAdmissionState,
): boolean {
  if (borrowed === undefined) return true;
  const currentBody = world.get(entity as EntityHandle, RigidBody);
  return (
    currentBody.ok &&
    rigidBodyTypeFromF32(currentBody.value.type) === borrowed.bodyType &&
    sameVectorF32(native.position, borrowed.motion.position) &&
    sameVectorF32(native.rotation, borrowed.motion.rotation)
  );
}

function waterCollisionSourceMatrixMatches(
  source: DerivedPhysicsCandidate['input']['sourceTransform'],
  matrix: readonly number[],
): boolean {
  return source === undefined || sameMatrixF32(source.sceneMatrix, matrix);
}

function acceptedWaterNativeMotion(
  physics: PhysicsWorld,
  entity: number,
  borrowed: BorrowedWaterBody | undefined,
  sourceOwned: boolean,
  existing: DerivedPhysicsCollisionReceipt | undefined,
) {
  if (borrowed !== undefined) return ok(borrowed.motion);
  return sourceOwned && existing ? physics.getBodyMotion?.(entity) : undefined;
}

function waterCollisionRequiresGuard(
  source: DerivedPhysicsCandidate['input']['sourceTransform'],
  borrowed: BorrowedWaterBody | undefined,
): boolean {
  return source !== undefined || borrowed !== undefined;
}

function waterCollisionNativeBodyType(borrowed: BorrowedWaterBody | undefined): RigidBodyType {
  return borrowed?.bodyType ?? 'static';
}

function waterRiverTransformRequiresStaging(
  world: World,
  guid: string,
  entity: EntityHandle,
  snapshot: WaterBodySnapshot,
  mount: BodyMount | undefined,
): boolean {
  if (
    snapshot.outputReceipts.collision !== undefined ||
    waterNativeSourceAttached(world, guid, entity)
  )
    return true;
  return (
    mount?.ownedRigidBodyEpoch !== undefined &&
    mount.ownedRigidBodyEpoch === readEntityComponentEpoch(world, entity, RigidBody) &&
    !world.getResource<PhysicsWorld>(PhysicsWorldResource).getDerivedCollisionReceipt?.(entity)
  );
}

function readWaterCollisionAdmission(water: WaterSystem, guid: string) {
  const staged = water.sceneCandidateSnapshot(guid);
  const current = staged ?? water.snapshot(guid);
  const bakeRevision =
    current?.asset.type === 'river' && current.asset.collision.enabled
      ? water.bakedQueryGridCandidateOutputGeneration(guid, current.sceneGeneration)
      : undefined;
  return {
    current,
    stagedScene: staged !== undefined,
    pairedBake: bakeRevision !== undefined,
    currentOutputGeneration: bakeRevision ?? current?.outputGenerations.collision,
  };
}

type WaterCollisionRevision = Extract<PendingWaterCollision, { bodyGeneration: number }>;
interface WaterCollisionOwner {
  world: World;
  water: WaterSystem;
  physics: WaterCandidatePhysics;
  guid: string;
  entity: number;
  pending: Map<number, PendingWaterCollision>;
  status: WaterSceneStatus | undefined;
}

/** Physics can keep these callbacks until a later fixed step. Capture only the identity and pose needed to validate it. */
function admitWaterCollision(
  { world, water, physics, guid, entity, pending }: WaterCollisionOwner,
  prepared: DerivedPhysicsCandidate,
  revision: WaterCollisionRevision,
  worldMatrix: readonly number[],
  sourceTransform: DerivedPhysicsCandidate['input']['sourceTransform'],
  borrowed: BorrowedWaterBody | undefined,
  previousSourceKey: string | undefined,
  previousRevision: number | undefined,
  previousMotion: BodyMotion | undefined,
) {
  const { bodyGeneration, revision: outputGeneration, pairedBake, stagedScene } = revision;
  const candidateId = prepared.candidateId;
  const guarded = waterCollisionRequiresGuard(sourceTransform, borrowed);
  const currentCandidate = () => {
    const admission = readWaterCollisionAdmission(water, guid);
    return (
      admission.current?.sceneGeneration === bodyGeneration &&
      admission.currentOutputGeneration === outputGeneration &&
      admission.pairedBake === pairedBake &&
      pending.get(entity)?.candidate?.candidateId === candidateId
    );
  };
  const commit = (): Result<void, Error> => {
    if (guarded) {
      const proof = physics.getDerivedAdmission?.(entity);
      if (proof?.entity !== entity || proof.revision !== outputGeneration)
        return err(
          new Error(
            'Physics did not expose the matching borrowed source-owned River admission proof',
          ),
        );
    }
    if (!currentCandidate())
      return err(new Error('Water collision candidate changed before native Physics admission'));
    if (pairedBake || stagedScene) {
      const marked = water.markBakedQueryGridCandidateAdmitting(
        guid,
        bodyGeneration,
        outputGeneration,
      );
      if (!marked.ok) return err(new Error(marked.error.hint));
    }
    return ok(undefined);
  };
  if (!guarded) return physics.admitDerivedShapeCandidate(prepared, commit);
  const sourceMatches = (native: DerivedPhysicsAdmissionState) =>
    previousSourceKey === undefined
      ? native.source === undefined
      : native.source?.sourceKey === previousSourceKey &&
        native.source.revision === previousRevision &&
        previousMotion !== undefined &&
        sameVectorF32(native.position, previousMotion.position) &&
        sameVectorF32(native.rotation, previousMotion.rotation);
  const guard = (states: readonly DerivedPhysicsAdmissionState[]) => {
    const native = states[0];
    return (
      states.length === 1 &&
      native?.entity === entity &&
      native.candidateId === candidateId &&
      native.bodyType === waterCollisionNativeBodyType(borrowed) &&
      currentCandidate() &&
      !water.sceneCandidateRequiresBakedGrid(guid, bodyGeneration) &&
      sameMatrixF32(worldMatrixFor(world, entity), worldMatrix) &&
      waterCollisionSourceMatrixMatches(sourceTransform, worldMatrix) &&
      borrowedWaterNativePoseMatches(world, entity, borrowed, native) &&
      sourceMatches(native)
    );
  };
  return requireWaterValue(physics.admitDerivedShapeCandidate).call(
    physics,
    prepared,
    commit,
    guard,
  );
}

function retireSupersededBake(
  { physics, water, guid, entity, pending, status }: WaterCollisionOwner,
  previousBake: Extract<PendingWaterCollision, { bodyGeneration: number }>,
): boolean {
  if (previousBake.candidate) {
    const cancelled = physics.cancelDerivedShapeCandidate?.(previousBake.candidate);
    if (!cancelled?.ok) {
      reportCollisionFailure(
        status,
        entity,
        guid,
        'admit',
        cancelled?.error ?? 'could not cancel the superseded River Bake candidate',
      );
      return false;
    }
    water.releaseBakedQueryGridCandidate(guid, previousBake.bodyGeneration, previousBake.revision);
  }
  water.invalidate(guid, ['collision']);
  pending.delete(entity);
  return true;
}

function buildSceneWaterCollisionInput(
  { water, guid, entity }: WaterCollisionOwner,
  snapshot: WaterBodySnapshot,
  outputGeneration: number,
  stagedRiverBake: ReturnType<WaterSystem['bakedQueryGridCandidate']>,
  borrowedBody: BorrowedWaterBody | undefined,
) {
  const acceptedRiverBake =
    stagedRiverBake === undefined &&
    snapshot.asset.type === 'river' &&
    snapshot.asset.collision.enabled
      ? water.bakedQueryGrid(guid, snapshot.sceneGeneration)
      : undefined;
  const bakedRiverGrid =
    stagedRiverBake === null ? undefined : (stagedRiverBake ?? acceptedRiverBake?.grid);
  return buildWaterPhysicsCandidateInput({
    entity,
    sourceKey: `water:${guid}`,
    revision: outputGeneration,
    body: snapshot.asset,
    bodyWorldMatrixM: snapshot.worldMatrixM,
    exclusionVolumes: snapshot.exclusionVolumes,
    ...(borrowedBody === undefined ? {} : { borrowedBodyPose: borrowedBody.pose }),
    ...(bakedRiverGrid
      ? {
          riverBake: {
            bodyGeneration:
              bakedRiverGrid.lineage?.sourceBodyGeneration ?? snapshot.sceneGeneration,
            sourceBodyGuid: snapshot.sourceAssetGuid,
            grid: bakedRiverGrid,
          },
        }
      : {}),
  });
}

function cancelUncookedWaterCollision(
  { physics, water, guid, entity, pending }: WaterCollisionOwner,
  generation: number,
  revision: number,
  pairedBake: boolean,
): void {
  const failed = pending.get(entity);
  if (!failed?.candidate || physics.cancelDerivedShapeCandidate?.(failed.candidate)?.ok) {
    if (failed?.pairedBake || failed?.stagedScene)
      water.releaseBakedQueryGridCandidate(guid, failed.bodyGeneration, failed.revision);
    pending.delete(entity);
    if (pairedBake) water.rejectBakedQueryGridCandidate(guid, generation, revision);
  }
}

function recordWaterCollisionAdmission(
  { physics, water, guid }: WaterCollisionOwner,
  revision: WaterCollisionRevision,
  prepared: DerivedPhysicsCandidate,
  admitted: ReturnType<typeof admitWaterCollision>,
  remember: (candidate?: DerivedPhysicsCandidate, failed?: true) => void,
  reportFailure: (stage: 'admit', reason: unknown) => void,
): false {
  const { bodyGeneration, revision: outputGeneration, pairedBake, stagedScene } = revision;
  const discardBake = () => {
    if (pairedBake) water.rejectBakedQueryGridCandidate(guid, bodyGeneration, outputGeneration);
    else if (stagedScene)
      water.releaseBakedQueryGridCandidate(guid, bodyGeneration, outputGeneration);
  };
  if (!admitted.ok) {
    const cancelled = physics.cancelDerivedShapeCandidate?.(prepared);
    if (cancelled?.ok) {
      discardBake();
      remember(undefined, true);
    } else remember(prepared, true);
    reportFailure('admit', cancelled && !cancelled.ok ? cancelled.error : admitted.error);
    return false;
  }
  if (pairedBake || stagedScene) {
    const queued = water.markBakedQueryGridCandidateQueued(guid, bodyGeneration, outputGeneration);
    if (!queued.ok) {
      const cancelled = cancelWaterCollisionCandidate(physics, admitted.value);
      if (cancelled.ok) discardBake();
      else remember(admitted.value, true);
      reportFailure('admit', cancelled.ok ? queued.error : cancelled.error);
      return false;
    }
  }
  remember(admitted.value);
  return false;
}

function collisionBodyReady(
  { world, physics, guid, entity, status, pending }: WaterCollisionOwner,
  shapeCount: number,
  existing: DerivedPhysicsCollisionReceipt | undefined,
): boolean {
  if (shapeCount === 0 && !existing && !pending.has(entity)) return false;
  ensureWaterRigidBody(world, guid, entity, status);
  return physics.hasBody(entity);
}

function replacePendingWaterCollision(
  owner: WaterCollisionOwner,
  revision: WaterCollisionRevision,
): boolean {
  const { physics, water, guid, entity, pending, status } = owner;
  const previous = pending.get(entity);
  if (!previous) return true;
  const same =
    previous.revision === revision.revision &&
    previous.digest === revision.digest &&
    previous.bodyGeneration === revision.bodyGeneration &&
    previous.pairedBake === revision.pairedBake &&
    previous.stagedScene === revision.stagedScene;
  const failure = same ? physics.getDerivedFailure?.(entity) : undefined;
  const rejected = failure?.revision === revision.revision;
  if (rejected) reportCollisionFailure(status, entity, guid, 'admit', failure.error);
  else if (same && previous.candidate && !previous.failed) return false;
  if (previous.candidate) {
    const cancelled = physics.cancelDerivedShapeCandidate?.(previous.candidate);
    if (!cancelled?.ok) {
      if (!rejected)
        reportCollisionFailure(
          status,
          entity,
          guid,
          'admit',
          cancelled?.error ?? 'could not cancel the superseded Water collision candidate',
        );
      return false;
    }
  }
  if ((previous.candidate || rejected) && (previous.pairedBake || previous.stagedScene))
    water.releaseBakedQueryGridCandidate(guid, previous.bodyGeneration, previous.revision);
  if (rejected) pending.delete(entity);
  return true;
}

type WaterCandidatePhysics = PhysicsWorld &
  Required<Pick<PhysicsWorld, 'prepareDerivedShapeCandidate' | 'admitDerivedShapeCandidate'>>;
function supportsCollisionCandidates(physics: PhysicsWorld): physics is WaterCandidatePhysics {
  return !!physics.prepareDerivedShapeCandidate && !!physics.admitDerivedShapeCandidate;
}

function publishWaterCollision(
  world: World,
  water: WaterSystem,
  guid: string,
  entity: number,
  pending: Map<number, PendingWaterCollision>,
  acceptedBody: WaterBodySnapshot | undefined,
  status?: WaterSceneStatus,
): boolean {
  const physics = getPhysicsWorld(world);
  if (!physics || !supportsCollisionCandidates(physics)) return false;
  let snapshot = water.sceneCandidateSnapshot(guid) ?? acceptedBody;
  if (!snapshot) return false;
  let stagedRiverBake =
    snapshot.outputs.collision === 'not-requested'
      ? undefined
      : water.bakedQueryGridCandidate(guid, snapshot.sceneGeneration);
  const collisionRevision = (body: WaterBodySnapshot) =>
    stagedRiverBake === undefined
      ? body.outputGenerations.collision
      : (water.bakedQueryGridCandidateOutputGeneration(guid, body.sceneGeneration) ??
        body.outputGenerations.collision);
  let outputGeneration = collisionRevision(snapshot);
  const reportFailure = (
    stage: WaterSceneStatus['waterCollisionFailures'][number]['stage'],
    reason: unknown,
  ) => {
    reportCollisionFailure(status, entity, guid, stage, reason);
  };
  const clearFailure = () => clearCollisionFailure(status, entity, true);
  const existing = physics.getDerivedCollisionReceipt?.(entity);
  const accepted = snapshot.outputReceipts.collision;
  if (independentWaterCollision(existing, accepted, pending.get(entity))) {
    // A source key alone cannot transfer an independently accepted ordinary collision.
    clearFailure();
    return false;
  }
  const reuseAcceptedCollision = (snapshot: NonNullable<ReturnType<WaterSystem['snapshot']>>) => {
    if (
      stagedRiverBake === undefined &&
      snapshot.outputs.collision === 'ready' &&
      !snapshot.dirty.has('collision') &&
      accepted?.sourceVersion === snapshot.sourceVersion &&
      accepted.outputGeneration === outputGeneration &&
      existing?.sourceKey === `water:${guid}` &&
      existing.publication.revision === outputGeneration &&
      accepted.consumerGeneration === existing.publication.generation &&
      accepted.digest === existing.publication.inputDigest &&
      (existing.sourceTransform === undefined ||
        sameMatrixF32(existing.sourceTransform.sceneMatrix, snapshot.worldMatrixM)) &&
      physics.hasBody(entity)
    ) {
      if (accepted.sceneGeneration !== snapshot.sceneGeneration) {
        const refreshed = water.acceptOutput(guid, 'collision', outputGeneration, {
          generation: existing.publication.generation,
          digest: existing.publication.inputDigest,
        });
        if (refreshed.ok) {
          clearFailure();
          pending.delete(entity);
          return true;
        }
      } else {
        clearFailure();
        pending.delete(entity);
        return false;
      }
    }

    return undefined;
  };
  const reuseAcceptedCollisionFailure = reuseAcceptedCollision(snapshot);
  if (reuseAcceptedCollisionFailure !== undefined) return reuseAcceptedCollisionFailure;

  const owner = { world, water, guid, entity, pending, physics, status };
  const previousBake = pending.get(entity);
  if (
    previousBake?.pairedBake &&
    (previousBake.bodyGeneration !== snapshot.sceneGeneration || stagedRiverBake === undefined)
  ) {
    if (!retireSupersededBake(owner, previousBake)) return false;
    snapshot = water.snapshot(guid);
    if (!snapshot) return false;
    stagedRiverBake =
      snapshot.asset.type === 'river' && snapshot.asset.collision.enabled
        ? water.bakedQueryGridCandidate(guid, snapshot.sceneGeneration)
        : undefined;
    outputGeneration = collisionRevision(snapshot);
  }
  const pairedBake = stagedRiverBake !== undefined;
  const stagedScene = water.sceneCandidateSnapshot(guid) !== undefined;
  if (water.sceneCandidateRequiresBakedGrid(guid, snapshot.sceneGeneration)) {
    const failure: WaterError = {
      code: 'query-data-unavailable',
      expected: 'a qualified World-lattice River Bake for the staged Scene transform',
      hint: 'keep the accepted River pose and Bake active until a qualified replacement Bake or an explicit Bake clear is published',
      detail: { guid, bodyGeneration: snapshot.sceneGeneration, outputGeneration },
    };
    reportFailure('cook', failure);
    return false;
  }
  const borrowed = resolveBorrowedWaterBody(world, physics, entity, snapshot, existing);
  if (!borrowed.ok) {
    reportFailure('prepare', borrowed.error);
    return false;
  }
  const borrowedBody = borrowed.value;
  const input = buildSceneWaterCollisionInput(
    owner,
    snapshot,
    outputGeneration,
    stagedRiverBake,
    borrowedBody,
  );

  if (!input.ok) {
    cancelUncookedWaterCollision(owner, snapshot.sceneGeneration, outputGeneration, pairedBake);
    reportFailure('cook', input.error);
    return false;
  }
  if (!collisionBodyReady(owner, input.value.shapes.length, existing)) {
    clearFailure();
    return false;
  }

  const publishPreparedWaterCollision = (
    physics: WaterCandidatePhysics,
    snapshot: NonNullable<ReturnType<WaterSystem['snapshot']>>,
  ) => {
    const matching = matchingPreparedWaterCollision(existing, input.value, outputGeneration);
    if (matching) {
      const accepted = acceptWaterCollisionReceipt(
        water,
        guid,
        snapshot,
        outputGeneration,
        pairedBake,
        stagedScene,
        matching,
      );
      if (!accepted.ok) {
        reportFailure('admit', accepted.error);
        return false;
      }
      clearFailure();
      pending.delete(entity);
      return true;
    }
    const guardedSourceTransform = input.value.sourceTransform !== undefined;
    const guardedCollision = waterCollisionRequiresGuard(input.value.sourceTransform, borrowedBody);
    const revision = {
      bodyGeneration: snapshot.sceneGeneration,
      revision: outputGeneration,
      digest: input.value.inputDigest,
      pairedBake,
      stagedScene,
    };
    if (!replacePendingWaterCollision(owner, revision)) return false;
    const remember = (candidate?: DerivedPhysicsCandidate, failed?: true) => {
      const record: PendingWaterCollision = revision;
      if (candidate) record.candidate = candidate;
      if (failed) record.failed = true;
      pending.set(entity, record);
    };
    const rejectPreparation = (reason: unknown) => {
      if (stagedRiverBake !== undefined)
        water.rejectBakedQueryGridCandidate(guid, snapshot.sceneGeneration, outputGeneration);
      remember(undefined, true);
      reportFailure('prepare', reason);
      return false;
    };
    if (
      guardedCollision &&
      (!physics.admitDerivedShapeCandidate ||
        !physics.getDerivedAdmission ||
        (existing !== undefined && !physics.getBodyMotion))
    )
      return rejectPreparation({
        code: 'derived-candidate-invalid',
        expected:
          'Physics guarded admission and borrowed admission capabilities for a source-owned River pose',
        hint: 'use the Rapier PhysicsWorld candidate lifecycle for source-owned River collision geometry',
      });
    const acceptedMotion = acceptedWaterNativeMotion(
      physics,
      entity,
      borrowedBody,
      guardedSourceTransform,
      existing,
    );
    if (guardedSourceTransform && existing && !acceptedMotion?.ok)
      return rejectPreparation(
        acceptedMotion && !acceptedMotion.ok
          ? acceptedMotion.error
          : 'Physics cannot read the accepted River Native pose',
      );

    const candidateInput = guardedSourceTransform
      ? input.value
      : (({ bodyType: _bodyType, ...ordinaryInput }) => ordinaryInput)(input.value);
    const prepared = physics.prepareDerivedShapeCandidate(candidateInput);
    if (!prepared.ok) return rejectPreparation(prepared.error);

    const admitted = admitWaterCollision(
      owner,
      prepared.value,
      revision,
      snapshot.worldMatrixM,
      input.value.sourceTransform,
      borrowedBody,
      existing?.sourceKey,
      existing?.publication.revision,
      acceptedMotion?.ok ? acceptedMotion.value : undefined,
    );
    return recordWaterCollisionAdmission(
      owner,
      revision,
      prepared.value,
      admitted,
      remember,
      reportFailure,
    );
  };
  return publishPreparedWaterCollision(physics, snapshot);
}

function ensureWaterRigidBody(
  world: World,
  guid: string,
  entity: number,
  status?: WaterSceneStatus,
): void {
  if (!world.hasResource(PhysicsWorldResource)) return;
  const bodyEntity = entity as EntityHandle;
  if (!world.hasComponent(bodyEntity, RigidBody) && !world.hasComponent(bodyEntity, Collider)) {
    const added = world.addComponent(bodyEntity, {
      component: RigidBody,
      data: { type: RigidBodyTypeValue.static },
    });
    if (!added.ok) {
      reportCollisionFailure(status, entity, guid, 'prepare', added.error);
      return;
    }
    const state = states.get(world);
    const mount = state?.bodies.get(guid);
    if (mount)
      state?.bodies.set(guid, {
        ...mount,
        ownedRigidBodyEpoch: readEntityComponentEpoch(world, bodyEntity, RigidBody),
      });
  }
}

/** Consume the latest Scene intent at the guaranteed gap between native solves. */
export function reconcileWaterSceneCollisions(
  world: World,
  water: WaterSystem,
  status?: WaterSceneStatus,
): void {
  if (fixedStepIsDeferred(world)) return;
  const state = states.get(world);
  if (!state) return;
  if (state.disposing) {
    return;
  }
  for (const [instanceId, current] of state.bodies) {
    if (current.retiring) {
      if (retireWaterCollision(world, current.entity, status, instanceId)) {
        state.bodies.delete(instanceId);
        state.geometryConsumerOutputs.delete(instanceId);
      }
      continue;
    }
    const before = water.snapshot(instanceId);
    const refreshLease = publishWaterCollision(
      world,
      water,
      instanceId,
      current.entity,
      state.pendingCollision,
      before,
      status,
    );
    if (
      refreshLease ||
      before?.sceneGeneration !== water.bodyGeneration(instanceId) ||
      before?.outputs.collision !== water.bodyOutputStatus(instanceId, 'collision')
    )
      replaceSceneLease(state, water, instanceId);
  }
  reconcileRiverBakeNormalAssetLeases(world, water);
}

function acceptWaterCollisionReceipt(
  water: WaterSystem,
  guid: string,
  body: WaterBodySnapshot,
  revision: number,
  pairedBake: boolean,
  stagedScene: boolean,
  receipt: DerivedPhysicsCollisionReceipt,
): Result<boolean, WaterError> {
  const consumer = {
    generation: receipt.publication.generation,
    digest: receipt.publication.inputDigest,
  };
  if (pairedBake) return water.acceptBakedQueryGrid(guid, body.sceneGeneration, revision, consumer);
  if (stagedScene)
    return water.acceptRiverSceneCandidate(guid, body.sceneGeneration, revision, consumer);
  return body.asset.collision.enabled
    ? water.acceptOutput(guid, 'collision', revision, consumer)
    : ok(true);
}

function sameCollisionPublication(
  receipt: DerivedPhysicsCollisionReceipt,
  sourceKey: string,
  revision: number,
  digest: string | undefined,
): boolean {
  return (
    receipt.sourceKey === sourceKey &&
    receipt.publication.revision === revision &&
    receipt.publication.inputDigest === digest
  );
}

function matchingPreparedWaterCollision(
  receipt: DerivedPhysicsCollisionReceipt | undefined,
  input: DerivedPhysicsCandidate['input'],
  revision: number,
): DerivedPhysicsCollisionReceipt | undefined {
  if (!receipt || !sameCollisionPublication(receipt, input.sourceKey, revision, input.inputDigest))
    return undefined;
  const ids = receipt.publication.shapeIds;
  if (ids.length !== input.shapes.length) return undefined;
  for (let i = 0; i < ids.length; i++) if (ids[i] !== input.shapes[i]?.id) return undefined;
  return receipt;
}

function pendingWaterCollisionBody(
  water: WaterSystem,
  guid: string,
  candidate: PendingWaterCollision,
): WaterBodySnapshot | undefined {
  const admission = readWaterCollisionAdmission(water, guid);
  const body = admission.current;
  return body &&
    body.sceneGeneration === candidate.bodyGeneration &&
    admission.currentOutputGeneration === candidate.revision &&
    (!candidate.stagedScene || admission.stagedScene) &&
    (candidate.pairedBake ?? false) === admission.pairedBake
    ? body
    : undefined;
}

function matchesWaterCollisionReceipt(
  receipt: DerivedPhysicsCollisionReceipt,
  sourceKey: string,
  candidate: PendingWaterCollision,
  body: WaterBodySnapshot,
): boolean {
  if (!sameCollisionPublication(receipt, sourceKey, candidate.revision, candidate.digest))
    return false;
  return (
    !candidate.stagedScene ||
    body.asset.collision.enabled ||
    (receipt.shapes.length === 0 && receipt.sourceTransform === undefined)
  );
}

/** Commit the paired Bake query/native collision only after this fixed-step Physics publication. */
export function commitCompletedWaterCollisionReceipts(
  world: World,
  water: WaterSystem,
  status?: WaterSceneStatus,
): void {
  const state = states.get(world);
  const pending = state?.pendingCollision;
  const physics = getPhysicsWorld(world);
  if (
    !state ||
    state.disposing ||
    !pending ||
    !physics?.getDerivedCollisionReceipt ||
    !physics.hasBody
  )
    return;
  for (const [guid, mount] of state.bodies) {
    if (mount.retiring) continue;
    const candidate = pending.get(mount.entity);
    if (!candidate?.candidate) continue;
    const sourceKey = `water:${guid}`;
    if (candidate.sourceKey !== undefined && candidate.sourceKey !== sourceKey) continue;
    const body = pendingWaterCollisionBody(water, guid, candidate);
    if (body === undefined) continue;
    const receipt = physics.getDerivedCollisionReceipt(mount.entity);
    if (
      !receipt ||
      !matchesWaterCollisionReceipt(receipt, sourceKey, candidate, body) ||
      !physics.hasBody(mount.entity)
    )
      continue;

    const accepted = acceptWaterCollisionReceipt(
      water,
      guid,
      body,
      candidate.revision,
      candidate.pairedBake === true,
      candidate.stagedScene === true,
      receipt,
    );
    if (!accepted.ok) {
      reportCollisionFailure(status, mount.entity, guid, 'admit', accepted.error);
      continue;
    }
    replaceSceneLease(state, water, guid);
    pending.delete(mount.entity);
    clearCollisionFailure(status, mount.entity);
  }
  reconcileRiverBakeNormalAssetLeases(world, water);
}

function replaceSceneLease(state: Lifecycle, water: WaterSystem, instanceId: string): void {
  const previous = state.leases.get(instanceId);
  if (previous) water.releaseSnapshot(previous);
  const admitted = water.admitSnapshot(instanceId);
  if (admitted.ok) state.leases.set(instanceId, admitted.value);
  else state.leases.delete(instanceId);
}

function riverBakePairKey(lineage: WaterBakedQueryGrid['lineage'] | null): string | undefined {
  return lineage?.version === 'water-river-bake/2' ? canonicalJson(lineage) : undefined;
}

function reconcileRiverBakeNormalAssetLeases(world: World, water: WaterSystem): void {
  const state = states.get(world);
  if (!state) return;
  for (const [guid, leases] of state.riverBakeNormalAssets) {
    const acceptedKey = riverBakePairKey(water.bakedQueryLineage(guid, 'accepted'));
    const candidate = water.bakedQueryLineage(guid, 'candidate');
    if (leases.candidate && acceptedKey === leases.candidate.key) {
      if (leases.accepted !== leases.candidate) leases.accepted?.snapshot.dispose();
      leases.accepted = leases.candidate;
      delete leases.candidate;
    } else if (leases.candidate) {
      if (riverBakePairKey(candidate) !== leases.candidate.key) {
        leases.candidate.snapshot.dispose();
        delete leases.candidate;
      }
    }
    if (leases.accepted && acceptedKey !== leases.accepted.key && candidate === undefined) {
      leases.accepted.snapshot.dispose();
      delete leases.accepted;
    }
    if (!leases.accepted && !leases.candidate) state.riverBakeNormalAssets.delete(guid);
  }
}

/** Publish a decoded /2 pair while Runtime holds its exact normal Asset version through admission. */
export function publishWaterRiverBake(
  world: World,
  guid: string,
  bodyGeneration: number,
  grid: WaterBakedQueryGrid,
  normalTextureHandle: AssetHandle<'texture'>,
): Result<void, AssetError | WaterError> {
  const state = states.get(world);
  const assets = state?.assetRegistry;
  if (!state || state.disposing || !assets)
    return err({
      code: 'missing-dependency',
      expected: 'the active Water Scene Runtime with its AssetRegistry owner',
      hint: 'install waterScenePlugin and publish the paired River Bake through this Runtime boundary',
      detail: { guid, bodyGeneration },
    });
  const lineage = grid.lineage;
  if (lineage?.version !== 'water-river-bake/2')
    return err({
      code: 'query-data-unavailable',
      expected: 'a decoded /2 River Bake with exact solver-normal texture identity',
      hint: 'decode the complete grid and solver-normal pair before Runtime publication',
      detail: { guid, bodyGeneration, lineageVersion: lineage?.version },
    });
  const captured = assets.snapshot(normalTextureHandle);
  if (!captured.ok) return captured;
  const snapshot = captured.value;
  const revision = snapshot.version(normalTextureHandle);
  const loadedGuid = assets.guidOf(normalTextureHandle);
  const texture = snapshot.read<Asset>(normalTextureHandle);
  if (
    !revision.ok ||
    revision.value !== lineage.normalTextureRevision ||
    loadedGuid?.toLowerCase() !== lineage.normalTextureGuid.toLowerCase() ||
    !texture.ok ||
    texture.value.kind !== 'texture'
  ) {
    snapshot.dispose();
    return err({
      code: 'query-data-unavailable',
      expected: 'the exact loaded solver-normal GUID and revision decoded into this /2 pair',
      hint: 'retry from a Runtime Asset snapshot whose version still matches the captured Bake pair',
      detail: {
        guid,
        bodyGeneration,
        normalTextureGuid: lineage.normalTextureGuid,
        expectedRevision: lineage.normalTextureRevision,
        actualGuid: loadedGuid,
        actualRevision: revision.ok ? revision.value : undefined,
        assetKind: texture.ok ? texture.value.kind : undefined,
      },
    });
  }
  const water = getWaterSystem(world);
  if (!water) {
    snapshot.dispose();
    return err({
      code: 'missing-dependency',
      expected: 'the active WaterSystem resource installed by waterScenePlugin',
      hint: 'publish the River Bake only while its Water Scene is mounted',
      detail: { guid, bodyGeneration },
    });
  }
  const published = water.publishBakedQueryGrid(guid, bodyGeneration, {
    kind: 'durable-pack',
    enabled: true,
    componentValid: true,
    dataValid: true,
    grid,
  });
  if (!published.ok) {
    snapshot.dispose();
    return published;
  }
  const key = canonicalJson(lineage);
  const lease: RiverBakeNormalAssetLease = Object.freeze({
    key,
    handle: normalTextureHandle,
    guid: lineage.normalTextureGuid,
    revision: lineage.normalTextureRevision,
    snapshot,
  });
  const leases = state.riverBakeNormalAssets.get(guid) ?? {};
  if (leases.accepted?.key === key || leases.candidate?.key === key) {
    snapshot.dispose();
  } else {
    leases.candidate?.snapshot.dispose();
    leases.candidate = lease;
    state.riverBakeNormalAssets.set(guid, leases);
  }
  reconcileRiverBakeNormalAssetLeases(world, water);
  return published;
}

export type WaterSceneRiverBakeNormalTexture = Readonly<{
  guid: string;
  handle: AssetHandle<'texture'>;
  revision: number;
  texture: TextureAsset;
}>;

export function waterSceneRiverBakeNormalTexture(
  world: World,
  entity: number,
): WaterSceneRiverBakeNormalTexture | undefined {
  const state = states.get(world);
  const guid = `scene-entity:${entity}`;
  const lease = state?.riverBakeNormalAssets.get(guid)?.accepted;
  const water = getWaterSystem(world);
  if (!state || !lease || state.disposing || !water) return undefined;
  if (riverBakePairKey(water.bakedQueryLineage(guid, 'accepted')) !== lease.key) return undefined;
  const revision = lease.snapshot.version(lease.handle);
  const texture = lease.snapshot.read<Asset>(lease.handle);
  if (
    !revision.ok ||
    revision.value !== lease.revision ||
    !texture.ok ||
    texture.value.kind !== 'texture'
  )
    return undefined;
  return Object.freeze({
    guid: lease.guid,
    handle: lease.handle,
    revision: lease.revision,
    texture: texture.value,
  });
}

export function waterSceneSnapshot(world: World, entity: number): WaterBodySnapshot | undefined {
  return states.get(world)?.leases.get(`scene-entity:${entity}`)?.snapshot;
}

function provideWaterInfoOutputGenerations(world: World): void {
  world.insertResource(
    WaterInfoOutputGenerations,
    (entity) => waterSceneSnapshot(world, entity)?.outputGenerations.waterInfo,
  );
}

export function waterSceneWaterSurfaceSource(
  world: World,
  bodyGuid: string,
  source: 'live' | 'baked',
  sourceRecipeGuid?: string,
): WaterSurfaceSourceDescriptor | undefined {
  if (bodyGuid.length === 0) return undefined;
  return getWaterSystem(world)?.waterSurfaceSource(
    bodyGuid,
    world.identity,
    source,
    sourceRecipeGuid,
  );
}

export type WaterSceneWaterInfoMesh = Readonly<{ guid: string; version: string; mesh: MeshAsset }>;

export type WaterSceneWaterInfoGeometry = Readonly<{
  bodyEntity: number;
  bodyGuid: string;
  sourceAssetGuid: string;
  bodyTransformM: readonly number[];
  geometryGeneration: number;
  geometryReceipt: NonNullable<WaterBodySnapshot['outputReceipts']['geometry']>;
  undilated: WaterSceneWaterInfoMesh;
  dilated?: WaterSceneWaterInfoMesh;
}>;

function resolveValidMeshDependency(
  dependencies: readonly WaterDependencySnapshot[],
  guid: string,
  field: string,
):
  | {
      readonly dependency: WaterDependencySnapshot;
      readonly version: string;
      readonly mesh: MeshAsset;
    }
  | undefined {
  const lower = guid.toLowerCase();
  const dependency = dependencies.find(
    (item) => item.kind === 'mesh' && item.field === field && item.guid.toLowerCase() === lower,
  );
  const version = waterDependencyRevision(dependency);
  if (
    dependency?.status !== 'valid' ||
    version === undefined ||
    typeof dependency.payload !== 'object' ||
    dependency.payload === null ||
    (dependency.payload as Asset).kind !== 'mesh'
  )
    return undefined;
  return { dependency, version, mesh: dependency.payload as MeshAsset };
}

export function waterSceneWaterInfoGeometry(
  world: World,
  entity: number,
): WaterSceneWaterInfoGeometry | undefined {
  const snapshot = getWaterSystem(world)?.snapshot(`scene-entity:${entity}`);
  const receipt = snapshot?.outputReceipts.geometry;
  if (
    !snapshot ||
    snapshot.dirty.has('geometry') ||
    snapshot.outputs.geometry !== 'ready' ||
    !receipt ||
    receipt.outputGeneration !== snapshot.outputGenerations.geometry ||
    !snapshot.asset.flags.affectsWaterInfo ||
    !snapshot.asset.waterInfoMeshGuid
  )
    return undefined;
  const resolveMesh = (guid: string, field: string): WaterSceneWaterInfoMesh | undefined => {
    const found = resolveValidMeshDependency(snapshot.dependencies, guid, field);
    return found ? Object.freeze({ guid, version: found.version, mesh: found.mesh }) : undefined;
  };
  const undilated = resolveMesh(snapshot.asset.waterInfoMeshGuid, 'waterInfoMeshGuid');
  if (!undilated) return undefined;
  const dilated = snapshot.asset.dilatedWaterInfoMeshGuid
    ? resolveMesh(snapshot.asset.dilatedWaterInfoMeshGuid, 'dilatedWaterInfoMeshGuid')
    : undefined;
  if (snapshot.asset.dilatedWaterInfoMeshGuid && !dilated) return undefined;
  return Object.freeze({
    bodyEntity: entity,
    bodyGuid: snapshot.guid,
    sourceAssetGuid: snapshot.sourceAssetGuid,
    bodyTransformM: Object.freeze([...snapshot.worldMatrixM]),
    geometryGeneration: receipt.outputGeneration,
    geometryReceipt: Object.freeze({ ...receipt }),
    undilated,
    ...(dilated ? { dilated } : {}),
  });
}

export function waterSceneBuildMeshView(
  world: World,
  zoneEntity: number,
  view: WaterMeshViewInput,
): Result<WaterZoneMeshPublication, WaterError> {
  const state = states.get(world);
  const water = getWaterSystem(world);
  if (!state || !water)
    return err({
      code: 'missing-dependency',
      expected: 'a live waterScenePlugin and WaterSystem resource',
      hint: 'install waterScenePlugin before building Zone CPU WaterMesh views',
    });
  const live = state.zoneEntities.get(`scene-entity:${zoneEntity}`);
  if (!live?.asset)
    return err({
      code: 'zone-unbound',
      expected: 'a live WaterZoneInstance with an accepted Zone payload',
      hint: 'mount the Zone before requesting its CPU tile view',
    });
  return water.buildZoneMeshView(
    live.guid,
    live.generation,
    live.asset,
    view,
    currentWaterProfileObserver(world),
  );
}

export function waterSceneZoneSnapshot(world: World, zoneGuid: string) {
  const zone = states.get(world)?.zones.get(zoneGuid);
  const instance = zone?.source;
  if (!zone || !instance?.asset) return undefined;
  return Object.freeze({
    guid: zoneGuid,
    sourceRevision: instance.version,
    generation: zone.generation,
    worldMatrixM: Object.freeze([...zone.worldMatrixM]),
    asset: instance.asset,
  });
}

export function waterSceneBuildMeshViews(
  world: World,
  view: WaterMeshViewInput,
): readonly WaterZoneMeshPublication[] {
  const state = states.get(world);
  const system = getWaterSystem(world);
  if (!state || !system) return Object.freeze([]);
  const observe = currentWaterProfileObserver(world);
  const publications: WaterZoneMeshPublication[] = [];
  for (const [zoneGuid, zone] of state.zones) {
    const instance = zone.source;
    if (!instance?.asset) continue;
    const result = system.buildZoneMeshView(
      zoneGuid,
      zone.generation,
      instance.asset,
      view,
      observe,
    );
    if (result.ok) publications.push(result.value);
  }
  return Object.freeze(publications);
}

export function waterSceneMeshView(
  world: World,
  zoneGuid: string,
  viewId: string,
): WaterZoneMeshPublication | undefined {
  return getWaterSystem(world)?.zoneMeshView(zoneGuid, viewId, currentWaterProfileObserver(world));
}

/** Zone-owned Landscape input state for WaterInfo ground capture. */
export function waterSceneZoneGround(world: World, zoneGuid: string) {
  const water = requireWaterSystem(world, 'reading Zone ground input');
  return water.ok
    ? ok(water.value.zoneGroundSnapshot(zoneGuid, currentWaterProfileObserver(world)))
    : water;
}

export function invalidateWaterSceneZoneGround(
  world: World,
  zoneGuid: string,
  zoneGeneration: number,
) {
  const water = requireWaterSystem(world, 'invalidating Zone ground input');
  return water.ok
    ? water.value.invalidateZoneGround(zoneGuid, zoneGeneration, currentWaterProfileObserver(world))
    : water;
}

export function acceptWaterSceneZoneGround(world: World, zoneGuid: string, generation: number) {
  const water = requireWaterSystem(world, 'accepting Zone ground input');
  return water.ok ? water.value.acceptZoneGround(zoneGuid, generation) : water;
}

function replaceStatusValues(
  current: readonly string[],
  next: readonly string[],
): readonly string[] {
  if (current.length === next.length && current.every((value, index) => value === next[index]))
    return current;
  return Object.freeze([...next]);
}

function replaceRecookStatus(
  current: readonly WaterSceneGeometryRecookRequired[],
  next: readonly WaterSceneGeometryRecookRequired[],
): readonly WaterSceneGeometryRecookRequired[] {
  if (
    current.length === next.length &&
    current.every(
      (value, index) =>
        value.entity === next[index]?.entity && value.bodyGuid === next[index]?.bodyGuid,
    )
  )
    return current;
  return Object.freeze(next.map((value) => Object.freeze(value)));
}

function collectWaterZoneOwners(world: World, assets: WaterSceneAssetAccess, seen: Set<string>) {
  // A repeated GUID has no unique owner for this reconciliation.
  const zoneCandidates = new Map<
    string,
    { instanceId: string; entity: EntityHandle; handle: AssetHandle<'water-zone'> } | null
  >();
  for (const span of world
    .query({ read: [WaterZoneInstance] })
    .unwrap()
    .spans()
    .unwrap()) {
    const entities = span.entities;
    const zones = span.get(WaterZoneInstance).zone;
    for (let index = 0; index < span.length; index++) {
      const entity = entities[index] as EntityHandle;
      const instanceId = `scene-entity:${entity}`;
      seen.add(instanceId);
      const handle = zones.get(index) as AssetHandle<'water-zone'>;
      const guid = assets.sourceGuid(handle);
      if (guid)
        zoneCandidates.set(guid, zoneCandidates.has(guid) ? null : { instanceId, entity, handle });
    }
  }
  return zoneCandidates;
}

function changedWaterZones(previousZones: Lifecycle['zones'], zones: Lifecycle['zones']) {
  const changedZoneGuids = new Set<string>();
  for (const [guid, before] of previousZones) {
    const after = zones.get(guid);
    if (
      !after ||
      before.generation !== after.generation ||
      !sameMatrix(before.worldMatrixM, after.worldMatrixM)
    )
      changedZoneGuids.add(guid);
  }
  for (const guid of zones.keys()) {
    if (!previousZones.has(guid)) changedZoneGuids.add(guid);
  }
  return changedZoneGuids;
}

function indexWaterZones(
  nextZoneEntities: Lifecycle['zoneEntities'],
  seenZoneEntities: ReadonlySet<string>,
  zoneCandidates: ReturnType<typeof collectWaterZoneOwners>,
) {
  const zones: Lifecycle['zones'] = new Map();
  for (const [id, zone] of nextZoneEntities) {
    if (!seenZoneEntities.has(id) || zoneCandidates.get(zone.guid) === null) {
      nextZoneEntities.delete(id);
      continue;
    }
    zones.set(zone.guid, {
      handle: zone.handle,
      generation: zone.generation,
      version: zone.version,
      worldMatrixM: zone.worldMatrixM,
    });
  }
  // A pending reassignment can retain the previous asset. Resolve the first matching
  // payload once, against the accepted generation used by every reader.
  for (const zone of nextZoneEntities.values()) {
    const accepted = zones.get(zone.guid);
    if (accepted && !accepted.source && accepted.generation === zone.generation && zone.asset)
      accepted.source = zone;
  }
  return zones;
}

function reconcileWaterZones(
  state: Lifecycle,
  world: World,
  assets: WaterSceneAssetAccess,
  status: WaterSceneStatus | undefined,
  readWorldMatrix: (entity: number) => readonly number[],
) {
  const previousZones = state.zones;
  const seenZoneEntities = new Set<string>();
  const invalidZoneTransforms = new Set<string>();
  const nextZoneEntities = new Map(state.zoneEntities);
  const zoneCandidates = collectWaterZoneOwners(world, assets, seenZoneEntities);
  const duplicateZoneAssetGuids: string[] = [];
  for (const [guid, owner] of zoneCandidates) {
    if (owner === null) {
      duplicateZoneAssetGuids.push(guid);
      continue;
    }
    const { instanceId, entity, handle } = owner;
    const version = assets.version(handle);
    if (version === undefined) continue;
    const worldMatrixM = readWorldMatrix(entity);
    if (!validMatrix(worldMatrixM)) {
      invalidZoneTransforms.add(instanceId);
      continue;
    }
    const previous = state.zoneVersions.get(guid);
    const unchanged =
      state.zones.has(guid) &&
      previous?.handle === handle &&
      previous?.version === version &&
      sameMatrix(previous.worldMatrixM, worldMatrixM);
    const generation =
      previous && unchanged ? previous.generation : (previous?.generation ?? 0) + 1;
    const candidate = waterSceneAssetSnapshot(state, assets, handle, guid, version, 'water-zone');
    if (candidate === undefined) continue;
    if (!unchanged) state.zoneVersions.set(guid, { handle, version, generation, worldMatrixM });
    nextZoneEntities.set(instanceId, {
      handle,
      guid,
      generation,
      version,
      worldMatrixM,
      asset: candidate.payload as WaterZoneAsset,
    });
  }
  if (status) {
    status.duplicateZoneAssetGuids = replaceStatusValues(
      status.duplicateZoneAssetGuids,
      duplicateZoneAssetGuids.sort(),
    );
    status.invalidZoneTransforms = replaceStatusValues(
      status.invalidZoneTransforms,
      [...invalidZoneTransforms].sort(),
    );
  }
  state.zones = indexWaterZones(nextZoneEntities, seenZoneEntities, zoneCandidates);
  state.zoneEntities = nextZoneEntities;
  return {
    previousZones,
    nextZoneEntities,
    changedZoneGuids: changedWaterZones(previousZones, state.zones),
  };
}

export function reconcileWaterScene(
  world: World,
  assets: WaterSceneAssetAccess,
  water: WaterSystem,
  status?: WaterSceneStatus,
  readWorldMatrix: (entity: number) => readonly number[] = (entity) =>
    worldMatrixFor(world, entity),
): void {
  const state = states.get(world);
  if (!state) return;
  const { previousZones, nextZoneEntities, changedZoneGuids } = reconcileWaterZones(
    state,
    world,
    assets,
    status,
    readWorldMatrix,
  );
  const zoneBounds = new Map<string, { minM: [number, number]; maxM: [number, number] }>();
  const captureZoneBounds = (state: Lifecycle) => {
    for (const zone of state.zoneEntities.values()) {
      const acceptedZone = state.zones.get(zone.guid);
      if (!zone.asset || acceptedZone?.generation !== zone.generation) continue;
      const extent = zone.asset.extentM;
      const bounds = transformedXZBounds(
        zone.worldMatrixM,
        -extent.spanXM / 2,
        -extent.spanZM / 2,
        extent.spanXM / 2,
        extent.spanZM / 2,
      );
      if (bounds) zoneBounds.set(zone.guid, bounds);
    }
  };
  captureZoneBounds(state);
  const terrainProviderRows = world.query({ read: [WaterTerrainProvider] }).unwrap();
  const terrainProviderChanges = state.terrainProviderProjection.read();
  for (const index of terrainProviderChanges.indices) {
    const entity = state.terrainProviderProjection.entity(index);
    const handle =
      entity === undefined
        ? undefined
        : world[worldRead].getFieldValue(entity as EntityHandle, WaterTerrainProvider, 'terrain');
    trackTerrainProviderHandle(state, index, entity, handle as AssetHandle<'terrain'> | undefined);
  }
  terrainProviderChanges.accept();
  const terrainCandidates: WaterZoneTerrainProviderInput[] = [];
  const pendingTerrainEntities = new Set<number>();
  const collectTerrainCandidates = (state: Lifecycle) => {
    for (const span of terrainProviderRows.spans().unwrap()) {
      const entities = span.entities;
      const terrains = span.get(WaterTerrainProvider).terrain;
      for (let index = 0; index < span.length; index++) {
        const entity = entities[index] as EntityHandle;
        const provider = { terrain: terrains.get(index) as AssetHandle<'terrain'> };
        const terrainGuid = assets.sourceGuid(provider.terrain);
        const terrainVersion = assets.version(provider.terrain);
        const matrix = readWorldMatrix(entity);
        if (!terrainGuid || terrainVersion === undefined) {
          pendingTerrainEntities.add(entity);
          continue;
        }
        const candidate = waterSceneAssetSnapshot(
          state,
          assets,
          provider.terrain,
          terrainGuid,
          terrainVersion,
          'terrain',
        );
        if (
          candidate === undefined ||
          !terrainTranslationValid(candidate.payload as TerrainAsset, matrix)
        ) {
          pendingTerrainEntities.add(entity);
          continue;
        }
        const terrain = candidate.payload as TerrainAsset;
        const bounds = transformedXZBounds(
          matrix,
          0,
          0,
          (terrain.columns - 1) * terrain.spacing,
          (terrain.rows - 1) * terrain.spacing,
        );
        if (!bounds) {
          pendingTerrainEntities.add(entity);
          continue;
        }
        terrainCandidates.push({
          entity: entity,
          terrainGuid,
          terrainVersion,
          worldMatrixM: matrix,
          boundsXZ: bounds,
          terrainAsset: terrain,
        });
      }
    }
  };
  collectTerrainCandidates(state);
  const providersByZone = intersectWaterTerrainProvidersWithZones(
    [...zoneBounds].map(([guid, boundsXZ]) => ({ guid, boundsXZ })),
    terrainCandidates,
  );
  const pendingZoneGuids = new Set<string>();
  // An unreadable revision has no trustworthy bounds. The previous accepted
  // roster cannot rule out new overlaps after a move or footprint expansion.
  if (pendingTerrainEntities.size > 0)
    for (const zoneGuid of state.zones.keys()) pendingZoneGuids.add(zoneGuid);
  const reconcileSceneZoneGroundAndRetirement = (state: Lifecycle) => {
    for (const [zoneGuid, zone] of state.zones) {
      if (pendingZoneGuids.has(zoneGuid)) {
        water.markZoneGroundInputsPending(zoneGuid, zone.generation);
      } else {
        water.reconcileZoneGroundInputs(
          zoneGuid,
          zone.generation,
          providersByZone.get(zoneGuid) ?? [],
        );
      }
    }
    for (const [zoneGuid, previous] of previousZones) {
      const current = state.zones.get(zoneGuid);
      if (!current || current.handle !== previous.handle)
        retireAssetSnapshot(state, previous.handle, 'water-zone');
      if (!current) {
        water.unobserveZoneGround(zoneGuid);
        water.retireWaterMeshZone(zoneGuid);
      }
    }
  };
  reconcileSceneZoneGroundAndRetirement(state);

  const seenBodyInstances = new Set<string>();
  const invalidBodyTransforms = new Set<string>();
  const invalidExclusionTransforms = new Set<string>();
  const invalidExclusionBodyEntities = new Set<string>();
  const unsupportedCustomParticipation = new Set<string>();
  const waterGeometryRecookRequired: WaterSceneGeometryRecookRequired[] = [];
  const materialAdmissionFailures: WaterSceneDependencyFailure[] = [];
  const recordMaterialAdmissionFailure = (bodyGuid: string, error: WaterError) => {
    if (error.code !== 'query-data-unavailable') return;
    const detail = error.detail as { materialGuid?: unknown } | undefined;
    materialAdmissionFailures.push(
      Object.freeze({
        guid: typeof detail?.materialGuid === 'string' ? detail.materialGuid : bodyGuid,
        kind: 'material',
        code: error.code,
        expected: error.expected,
        hint: error.hint,
        detail: { bodyGuid, cause: error.detail },
      }),
    );
  };
  const desired = new Map<
    string,
    {
      entity: number;
      handle: AssetHandle<'water-body'>;
      assetSnapshot: WaterSceneAssetSnapshot;
      sourceAssetGuid: string;
      version: number;
      payload: WaterBodyAsset;
      worldMatrixM: readonly number[];
      queryParts?: readonly Float32Array[] | null;
      exclusionVolumes: WaterExclusionVolumeSnapshot[];
      dependencies: readonly WaterDependencySnapshot[];
      sourcePublication?: WaterBodySnapshot['sourcePublication'];
    }
  >();
  const collectDesiredBodies = (state: Lifecycle) => {
    for (const span of world
      .query({ read: [WaterBodyInstance] })
      .unwrap()
      .spans()
      .unwrap()) {
      const entities = span.entities;
      const bodies = span.get(WaterBodyInstance).body;
      for (let index = 0; index < span.length; index++) {
        const entity = entities[index] as EntityHandle;
        const instanceId = `scene-entity:${entity}`;
        seenBodyInstances.add(instanceId);
        const handle = bodies.get(index) as AssetHandle<'water-body'>;
        const guid = assets.sourceGuid(handle);
        const version = assets.version(handle);
        if (!guid || version === undefined) continue;
        const candidate = waterSceneAssetSnapshot(
          state,
          assets,
          handle,
          guid,
          version,
          'water-body',
          false,
        );
        if (candidate === undefined) continue;
        if (candidate.payload.kind !== 'water-body') continue;
        const payload = candidate.payload;
        const customWaterInfoSupported =
          payload.type === 'custom' &&
          payload.flags.affectsWaterInfo &&
          !!payload.customMeshOverrideGuid &&
          !!payload.waterInfoMeshGuid;
        if (
          payload.type === 'custom' &&
          payload.flags.affectsWaterInfo &&
          !customWaterInfoSupported
        )
          unsupportedCustomParticipation.add(instanceId);
        const worldMatrixM = readWorldMatrix(entity);
        if (!validMatrix(worldMatrixM)) {
          invalidBodyTransforms.add(instanceId);
          continue;
        }
        const waterBody = payload;
        const inspectGeometryTransform = () => {
          const geometryTransformMatches =
            waterBody.type === 'river'
              ? sameSplineMetric(
                  waterBody.geometryAuthoringWorldMatrixM ?? IDENTITY_MATRIX,
                  worldMatrixM,
                )
              : waterBody.geometryAuthoringWorldMatrixM &&
                (waterBody.type === 'lake'
                  ? sameMatrixBasisF32(waterBody.geometryAuthoringWorldMatrixM, worldMatrixM)
                  : sameMatrixF32(waterBody.geometryAuthoringWorldMatrixM, worldMatrixM));
          return geometryTransformMatches;
        };
        const geometryTransformMatches = inspectGeometryTransform();
        if (
          (waterBody.type === 'river' ||
            ((waterBody.type === 'lake' ||
              (waterBody.type === 'ocean' && waterBody.centerOnWaterZone !== false)) &&
              waterBody.geometryAuthoringWorldMatrixM)) &&
          !geometryTransformMatches
        ) {
          waterGeometryRecookRequired.push({
            entity: entity,
            bodyGuid: guid,
            code: 'requires-recook',
            expected:
              'Scene Body world transform matches the transform used for world-dependent Water geometry cooking',
            hint: 'recook the WaterBody with its current authoring world transform before accepting visible geometry at this placement',
          });
          continue;
        }
        desired.set(instanceId, {
          entity: entity,
          handle,
          assetSnapshot: candidate,
          sourceAssetGuid: guid,
          version,
          payload: waterBody,
          worldMatrixM,
          exclusionVolumes: [],
          dependencies: collectWaterDependencies(waterBody, assets),
          sourcePublication: candidate.sourcePublication,
        });
      }
    }
  };
  collectDesiredBodies(state);
  assets.syncWaterGeometryMeshes?.(
    [
      ...new Set(
        [...desired.values()].flatMap(
          (target) =>
            waterGeometryMeshReferences(target.payload)?.map((reference) => reference.guid) ?? [],
        ),
      ),
    ].sort(),
  );
  const fluidRecipeDependencies: { guid: string; kind: 'texture' | 'gpu-texture' }[] = [];
  for (const span of world
    .query({ read: [WaterFluidSimulation] })
    .unwrap()
    .spans()
    .unwrap()) {
    const recipes = span.get(WaterFluidSimulation).recipe;
    for (let index = 0; index < span.length; index++) {
      const recipe = assets.read(recipes.get(index) as AssetHandle<'water-simulation-recipe'>);
      if (recipe?.kind === 'water-simulation-recipe' && recipe.system === 'fluid-simulation')
        fluidRecipeDependencies.push({
          guid: recipe.impulseNoiseGuid,
          kind: impulseNoiseKind(assets, recipe.impulseNoiseGuid),
        });
    }
  }
  assets.syncBodyDependencies?.(
    collectWaterBodySubscriptions(
      assets,
      desired.values(),
      nextZoneEntities.values(),
      fluidRecipeDependencies,
    ),
  );
  const liveQueryGeometryKeys = new Set<string>();
  const liveBodyEntities = new Set<number>();
  for (const target of desired.values()) {
    liveQueryGeometryKeys.add(`${target.sourceAssetGuid}:${target.version}`);
    liveBodyEntities.add(target.entity);
  }
  for (const key of state.queryPrismParts.keys())
    if (!liveQueryGeometryKeys.has(key)) state.queryPrismParts.delete(key);
  for (const target of desired.values()) cacheWaterQueryPrismParts(world, target);
  const collectBodyExclusions = () => {
    for (const span of world
      .query({ read: [WaterExclusionVolume] })
      .unwrap()
      .spans()
      .unwrap()) {
      const entities = span.entities;
      const modes = span.get(WaterExclusionVolume).mode;
      for (let index = 0; index < span.length; index++) {
        const entity = entities[index] as EntityHandle;
        const instanceId = `scene-entity:${entity}`;
        const component = world.get(entity, WaterExclusionVolume).unwrap();
        const worldMatrixM = readWorldMatrix(entity);
        const mode = modes[index];
        const waterBodies = Array.from(component.waterBodies);
        if (
          !validMatrix(worldMatrixM) ||
          component.centerM.length !== 3 ||
          !Array.from(component.centerM).every(Number.isFinite) ||
          component.halfExtentsM.length !== 3 ||
          !Array.from(component.halfExtentsM).every(
            (value) => Number.isFinite(value) && value > 0,
          ) ||
          (mode !== WaterExclusionMode.addListedBodiesToExclusion &&
            mode !== WaterExclusionMode.removeListedBodiesFromExclusion)
        ) {
          invalidExclusionTransforms.add(instanceId);
          continue;
        }
        for (const bodyEntity of waterBodies)
          if (!liveBodyEntities.has(bodyEntity))
            invalidExclusionBodyEntities.add(`${instanceId}->scene-entity:${bodyEntity}`);
        const centerM = Array.from(component.centerM) as [number, number, number];
        const halfExtentsM = Array.from(component.halfExtentsM) as [number, number, number];
        const exclusionWorldMatrixM = Array.from(worldMatrixM);
        for (const target of desired.values()) {
          const listed = waterBodies.includes(target.entity);
          const excludes =
            mode === WaterExclusionMode.addListedBodiesToExclusion ? listed : !listed;
          if (
            excludes &&
            waterExclusionIntersectsSceneBody(
              world,
              target,
              centerM,
              halfExtentsM,
              exclusionWorldMatrixM,
            )
          )
            target.exclusionVolumes.push({
              entity: entity,
              centerM,
              halfExtentsM,
              worldMatrixM: exclusionWorldMatrixM,
            });
        }
      }
    }
  };
  collectBodyExclusions();
  const reconcileDesiredSceneBodies = (state: Lifecycle) => {
    for (const [instanceId, target] of desired) {
      const current = state.bodies.get(instanceId);
      if (current?.retiring) continue;
      if (waterCollisionAdmissionIsInFlight(world, water, instanceId, target.entity)) continue;
      let leaseUpdated = false;
      const activeSnapshot = water.snapshot(instanceId);
      const stagedSceneCandidate = water.sceneCandidateSnapshot(instanceId);
      const nativeSourceOwned = waterNativeSourceAttached(world, instanceId, target.entity);
      const recordMount = (handle = current?.handle ?? target.handle) =>
        state.bodies.set(instanceId, {
          ...current,
          entity: target.entity,
          handle,
          sourceAssetGuid: target.sourceAssetGuid,
          version: target.version,
          dependencies: target.dependencies,
        });
      if (
        current &&
        stagedSceneCandidate?.sourceVersion === String(target.version) &&
        stagedSceneCandidate.sourceAssetGuid === target.sourceAssetGuid &&
        sameMatrixF32(stagedSceneCandidate.worldMatrixM, target.worldMatrixM) &&
        canonicalJson(stagedSceneCandidate.dependencies) === canonicalJson(target.dependencies)
      ) {
        recordMount();
        continue;
      }
      const stageOwnedRiverReplacement = () => {
        const nativeSourceOwnedRiver =
          current !== undefined &&
          activeSnapshot?.asset.type === 'river' &&
          activeSnapshot.asset.collision.enabled &&
          nativeSourceOwned;
        if (current && nativeSourceOwnedRiver && target.payload.type !== 'river') {
          const refusal: WaterError = {
            code: 'invalid-source',
            expected:
              'the accepted source-owned River remains active until its exact empty static Native retirement is published',
            hint: 'remove the River Scene instance, wait for Native source retirement, then mount the replacement source',
            detail: {
              sourceOwnershipExit: true,
              guid: instanceId,
              acceptedSourceAssetGuid: activeSnapshot.sourceAssetGuid,
              requestedSourceAssetGuid: target.sourceAssetGuid,
              acceptedSourceVersion: activeSnapshot.sourceVersion,
              requestedSourceVersion: String(target.version),
              requestedType: target.payload.type,
              requestedCollisionEnabled: target.payload.collision.enabled,
            },
          };
          reportCollisionFailure(status, target.entity, instanceId, 'cook', refusal);
          return true;
        }
        const inspectGuardedRiverReplacement = () => {
          if (!current || target.payload.type !== 'river' || activeSnapshot?.asset.type !== 'river')
            return false;
          const collisionChanged =
            current.sourceAssetGuid !== target.sourceAssetGuid ||
            !sameMatrixF32(activeSnapshot.worldMatrixM, target.worldMatrixM) ||
            canonicalJson(activeSnapshot.asset.collision) !==
              canonicalJson(target.payload.collision) ||
            activeSnapshot.asset.geometrySnapshot?.collisionDescriptor?.digest !==
              target.payload.geometrySnapshot?.collisionDescriptor?.digest;
          return (
            (nativeSourceOwnedRiver &&
              (collisionChanged || activeSnapshot.sourceAssetGuid !== target.sourceAssetGuid)) ||
            (activeSnapshot.outputReceipts.collision !== undefined && collisionChanged) ||
            (!activeSnapshot.asset.collision.enabled &&
              target.payload.collision.enabled &&
              waterNativeCollisionRetired(world, instanceId, target.entity))
          );
        };
        const guardedRiverSourceReplacement = inspectGuardedRiverReplacement();
        if (current && guardedRiverSourceReplacement) {
          const staged = water.stageRiverReload(
            instanceId,
            String(target.version),
            target.payload,
            target.sourceAssetGuid,
            target.worldMatrixM,
            target.exclusionVolumes,
            target.dependencies,
            target.sourcePublication,
          );
          if (staged.ok) {
            recordMount();
            return true;
          }
          reportCollisionFailure(status, target.entity, instanceId, 'cook', staged.error);
          return true;
        }
        return false;
      };
      if (stageOwnedRiverReplacement()) continue;
      const updateSceneBodySource = () => {
        if (
          !current ||
          current.handle !== target.handle ||
          current.version !== target.version ||
          current.sourceAssetGuid !== target.sourceAssetGuid
        ) {
          const mounted = current
            ? water.hotReloadBody(
                instanceId,
                String(target.version),
                target.payload,
                target.sourceAssetGuid,
                target.worldMatrixM,
                target.sourcePublication,
              )
            : water.mountBody(
                instanceId,
                String(target.version),
                target.payload,
                target.sourceAssetGuid,
                target.worldMatrixM,
                target.sourcePublication,
                Number(target.entity),
              );
          if (!mounted.ok) {
            recordMaterialAdmissionFailure(instanceId, mounted.error);
            return true;
          }
          if (current) {
            const invalidated = dependencyInvalidations(
              target.payload,
              current.dependencies,
              target.dependencies,
            );
            if (invalidated.length) water.invalidate(instanceId, invalidated);
          }
          recordMount(target.handle);
          if (
            current &&
            current.handle !== target.handle &&
            !hasOtherLiveBodyAssetOwner(state, instanceId, current.handle)
          )
            retireAssetSnapshot(state, current.handle, 'water-body');
          leaseUpdated = true;
        } else {
          if (
            target.payload.type === 'river' &&
            target.payload.collision.enabled &&
            activeSnapshot !== undefined &&
            waterRiverTransformRequiresStaging(
              world,
              instanceId,
              target.entity as EntityHandle,
              activeSnapshot,
              current,
            ) &&
            !sameMatrixF32(activeSnapshot.worldMatrixM, target.worldMatrixM)
          ) {
            const staged = water.stageRiverTransform(
              instanceId,
              target.worldMatrixM,
              target.exclusionVolumes,
              target.dependencies,
            );
            if (staged.ok) return true;
            reportCollisionFailure(status, target.entity, instanceId, 'cook', staged.error);
            return true;
          }
          const refreshSceneBodyTransformAndDependencies = (
            currentBody: NonNullable<typeof current>,
          ) => {
            const previousGeneration = water.bodyGeneration(instanceId);
            const updated = water.updateInstanceTransform(instanceId, target.worldMatrixM);
            if (!updated.ok) invalidBodyTransforms.add(instanceId);
            const dependencies = collectWaterDependencies(target.payload, assets);
            const invalidated = dependencyInvalidations(
              target.payload,
              currentBody.dependencies,
              dependencies,
            );
            const refreshed = invalidated.length
              ? water.refreshDependencies(instanceId, invalidated)
              : undefined;
            const acceptedDependencies = refreshed?.ok ?? true;
            if (refreshed?.ok === false)
              recordMaterialAdmissionFailure(instanceId, refreshed.error);
            if (refreshed?.ok && refreshed.value) leaseUpdated = true;
            if (updated.ok && water.bodyGeneration(instanceId) !== previousGeneration)
              leaseUpdated = true;
            state.bodies.set(instanceId, {
              ...currentBody,
              ...(acceptedDependencies ? { dependencies } : {}),
            });
          };
          refreshSceneBodyTransformAndDependencies(current);
        }
        return false;
      };
      if (updateSceneBodySource()) continue;
      const publishSceneBodyAcceptance = () => {
        persistWaterSceneAssetSnapshot(state, assets, target.assetSnapshot);
        const exclusionsUpdated = water.setExclusionVolumes(instanceId, target.exclusionVolumes);
        if (exclusionsUpdated.ok && exclusionsUpdated.value) leaseUpdated = true;
        const beforeAcceptance = water.snapshot(instanceId);
        if (target.queryParts && target.queryParts.length > 0)
          publishWaterQuery(water, state, instanceId, target);
        if (beforeAcceptance)
          publishWaterGeometry(water, state, instanceId, target.dependencies, beforeAcceptance);
        if (target.payload.collision.enabled || state.pendingCollision.has(target.entity))
          ensureWaterRigidBody(world, instanceId, target.entity, status);
        const geometryStatus = water.bodyOutputStatus(instanceId, 'geometry');
        if (
          beforeAcceptance &&
          geometryStatus !== undefined &&
          (beforeAcceptance.outputs.geometry !== geometryStatus ||
            beforeAcceptance.outputs.query !== water.bodyOutputStatus(instanceId, 'query') ||
            beforeAcceptance.outputs.collision !== water.bodyOutputStatus(instanceId, 'collision'))
        )
          leaseUpdated = true;
        if (leaseUpdated) replaceSceneLease(state, water, instanceId);
      };
      publishSceneBodyAcceptance();
    }
  };
  reconcileDesiredSceneBodies(state);
  const retireMissingSceneBodies = (state: Lifecycle) => {
    for (const [instanceId, current] of state.bodies) {
      if (!seenBodyInstances.has(instanceId)) {
        if (!current.retiring) {
          const cancelPendingSceneBodyCollision = () => {
            const pending = state.pendingCollision.get(current.entity);
            const phase =
              (pending?.pairedBake || pending?.stagedScene) && pending.bodyGeneration !== undefined
                ? water.bakedQueryGridCandidatePhase(
                    instanceId,
                    pending.bodyGeneration,
                    pending.revision,
                  )
                : undefined;
            if (
              (pending?.pairedBake || pending?.stagedScene) &&
              pending.candidate &&
              (pending.candidate.state === 'queued' || pending.candidate.state === 'failed') &&
              phase !== undefined
            ) {
              const physics = getPhysicsWorld(world);
              const cancelled = physics
                ? cancelWaterCollisionCandidate(physics, pending.candidate)
                : err(
                    new Error('PhysicsWorld is unavailable while cancelling a queued River Bake'),
                  );
              if (!cancelled.ok) {
                reportCollisionFailure(
                  status,
                  current.entity,
                  instanceId,
                  'admit',
                  cancelled.error,
                );
                return true;
              }
              if (pending.pairedBake)
                water.rejectBakedQueryGridCandidate(
                  instanceId,
                  requireWaterValue(pending.bodyGeneration),
                  pending.revision,
                );
              else
                water.releaseBakedQueryGridCandidate(
                  instanceId,
                  requireWaterValue(pending.bodyGeneration),
                  pending.revision,
                );
              state.pendingCollision.delete(current.entity);
            }
            return false;
          };
          if (cancelPendingSceneBodyCollision()) continue;
          if (waterCollisionAdmissionIsInFlight(world, water, instanceId, current.entity)) continue;
          const unmounted = water.unmountBody(instanceId);
          if (!unmounted.ok) {
            reportCollisionFailure(status, current.entity, instanceId, 'admit', unmounted.error);
            continue;
          }
          const lease = state.leases.get(instanceId);
          if (lease) {
            const released = water.releaseSnapshot(lease);
            if (!released.ok) continue;
          }
          state.leases.delete(instanceId);
          state.bodies.set(instanceId, { ...current, retiring: true });
          if (!hasOtherLiveBodyAssetOwner(state, instanceId, current.handle))
            retireAssetSnapshot(state, current.handle, 'water-body');
        }
      }
    }
  };
  retireMissingSceneBodies(state);
  const refreshChangedZoneBodies = (state: Lifecycle) => {
    if (changedZoneGuids.size)
      for (const snapshot of water.snapshots()) {
        const mount = state.bodies.get(snapshot.guid);
        if (mount && waterCollisionAdmissionIsInFlight(world, water, snapshot.guid, mount.entity))
          continue;
        const zoneGuid = snapshot.asset.zoneGuid;
        if (!zoneGuid || !changedZoneGuids.has(zoneGuid)) continue;
        const invalidated: WaterDirtyKind[] = [];
        if (snapshot.asset.flags.affectsWaterInfo) invalidated.push('waterInfo' as const);
        if (snapshot.asset.flags.affectsWaterMesh) invalidated.push('waterMesh' as const);
        if (invalidated.length) {
          const refreshed = water.refreshDependencies(snapshot.guid, invalidated);
          if (!refreshed.ok) recordMaterialAdmissionFailure(snapshot.guid, refreshed.error);
          else {
            if (!refreshed.value) water.invalidate(snapshot.guid, invalidated);
            replaceSceneLease(state, water, snapshot.guid);
          }
        }
      }
  };
  refreshChangedZoneBodies(state);
  if (status) {
    status.invalidBodyTransforms = replaceStatusValues(
      status.invalidBodyTransforms,
      [...invalidBodyTransforms].sort(),
    );
    status.invalidExclusionTransforms = replaceStatusValues(
      status.invalidExclusionTransforms,
      [...invalidExclusionTransforms].sort(),
    );
    status.invalidExclusionBodyEntities = replaceStatusValues(
      status.invalidExclusionBodyEntities,
      [...invalidExclusionBodyEntities].sort(),
    );
    status.unsupportedCustomParticipation = replaceStatusValues(
      status.unsupportedCustomParticipation,
      [...unsupportedCustomParticipation].sort(),
    );
    status.waterGeometryRecookRequired = replaceRecookStatus(
      status.waterGeometryRecookRequired,
      waterGeometryRecookRequired.sort((a, b) => a.entity - b.entity),
    );
    status.waterDependencyFailures = Object.freeze(
      [
        ...status.waterDependencyFailures.filter(
          (failure) => failure.code !== 'query-data-unavailable',
        ),
        ...materialAdmissionFailures,
      ].sort((left, right) =>
        `${left.kind}:${left.guid}`.localeCompare(`${right.kind}:${right.guid}`),
      ),
    );
  }
  const fluidInputs: WaterFluidInstanceInput[] = [];
  const fluidFailures: WaterFluidError[] = [];
  const collectFluidInputs = () => {
    for (const span of world
      .query({ read: [WaterFluidSimulation] })
      .unwrap()
      .spans()
      .unwrap()) {
      const entities = span.entities;
      const columns = span.get(WaterFluidSimulation);
      for (let index = 0; index < span.length; index++) {
        const entity = entities[index] as EntityHandle;
        const component = {
          recipe: columns.recipe.get(index) as AssetHandle<'water-simulation-recipe'>,
          body: columns.body[index],
          enabled: columns.enabled[index] !== 0,
          resetRevision: columns.resetRevision[index] as number,
        };
        const instanceId = `scene-entity:${entity}`;
        const recipe = assets.read(component.recipe);
        const recipeGuid = assets.sourceGuid(component.recipe);
        const version = assets.version(component.recipe);
        const bodyGuid = `scene-entity:${component.body}`;
        const body = water.snapshot(bodyGuid);
        const matrix = readWorldMatrix(entity);
        const waveX = columns.waveFoamCenterM[index * 3];
        const waveY = columns.waveFoamCenterM[index * 3 + 1];
        const waveZ = columns.waveFoamCenterM[index * 3 + 2];
        if (
          recipe?.kind !== 'water-simulation-recipe' ||
          recipe.system !== 'fluid-simulation' ||
          recipeGuid === undefined ||
          version === undefined ||
          body === undefined ||
          !validMatrix(matrix) ||
          waveX === undefined ||
          waveY === undefined ||
          waveZ === undefined
        ) {
          fluidFailures.push({
            code: 'fluid-instance-invalid',
            expected: 'a loaded fluid recipe, specified live WaterBody and finite grid transform',
            hint: 'bind the saved Scene fluid component to its recipe and WaterBody entity',
            detail: { instanceId, field: 'scene-closure', reason: 'unresolved-scene-closure' },
          });
          continue;
        }
        const noiseKind = impulseNoiseKind(assets, recipe.impulseNoiseGuid);
        const { payload: _noisePayload, ...impulseNoiseDependency } = assets.dependency?.(
          recipe.impulseNoiseGuid,
          noiseKind,
        ) ?? { guid: recipe.impulseNoiseGuid, kind: noiseKind, status: 'unavailable' as const };
        fluidInputs.push({
          instanceId,
          recipeGuid,
          recipeVersion: String(version),
          recipe,
          bodyGuid,
          bodyGeneration: body.sceneGeneration,
          centerM: [matrix[12], matrix[13], matrix[14]],
          waveFoamCenterM: [waveX, waveY, waveZ],
          enabled: component.enabled,
          resetRevision: component.resetRevision,
          impulseNoiseDependency,
        });
      }
    }
  };
  collectFluidInputs();
  const reconciled = water.fluid.reconcile(fluidInputs);
  if (!reconciled.ok) fluidFailures.push(reconciled.error);
  const impulses = fluidImpulseRoutes.get(world);
  if (impulses !== undefined)
    for (const { instanceId } of fluidInputs)
      if (impulses.route === 'publish') publishFluidImpulses(world, water, instanceId);
      else receiveFluidImpulses(world, water, instanceId, impulses.applied);
  if (status) status.waterFluidFailures = Object.freeze(fluidFailures);
}

function waterGeometryMeshReferences(
  body: WaterBodyAsset,
): readonly { readonly guid: string; readonly field: string }[] | undefined {
  const references: { guid: string; field: string }[] = [];
  if (body.renderOptions?.visible !== false) {
    if (body.type === 'river') {
      const segments = body.riverSegmentMeshGuids ?? [];
      if (segments.length !== body.spline.points.length - 1) return undefined;
      for (const [index, guid] of segments.entries())
        references.push({ guid, field: `riverSegmentMeshGuids[${index}]` });
    } else if (body.type === 'custom') {
      if (!body.customMeshOverrideGuid) return undefined;
      references.push({ guid: body.customMeshOverrideGuid, field: 'customMeshOverrideGuid' });
    } else {
      if (!body.visibleMeshGuid) return undefined;
      references.push({ guid: body.visibleMeshGuid, field: 'visibleMeshGuid' });
    }
  }
  if (body.flags.affectsWaterInfo) {
    if (!body.waterInfoMeshGuid) return undefined;
    references.push({ guid: body.waterInfoMeshGuid, field: 'waterInfoMeshGuid' });
    const dilatedRequired =
      body.type !== 'custom' &&
      body.waterGeometryVersion === 2 &&
      (body.shapeDilationM ?? WATER_BODY_DEFAULT_SHAPE_DILATION_M) > 0;
    if (dilatedRequired && !body.dilatedWaterInfoMeshGuid) return undefined;
    if (body.dilatedWaterInfoMeshGuid) {
      references.push({ guid: body.dilatedWaterInfoMeshGuid, field: 'dilatedWaterInfoMeshGuid' });
    }
  }
  return references;
}

function meshPayloadDigest(mesh: MeshAsset): string | undefined {
  if (
    mesh.kind !== 'mesh' ||
    !(mesh.vertices instanceof Float32Array) ||
    mesh.vertices.length === 0 ||
    !mesh.attributes?.position
  )
    return undefined;
  const digestBuffer = (value: ArrayBuffer | ArrayBufferView | undefined) => {
    if (value === undefined) return undefined;
    const bytes =
      value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return sha256Bytes(bytes);
  };
  return sha256(
    canonicalJson({
      vertices: digestBuffer(mesh.vertices),
      indices: digestBuffer(mesh.indices),
      attributes: Object.fromEntries(
        Object.entries(mesh.attributes).map(([name, value]) => [name, digestBuffer(value)]),
      ),
      aabb: digestBuffer(mesh.aabb),
      submeshes: mesh.submeshes,
    }),
  );
}

function publishWaterGeometry(
  water: WaterSystem,
  state: Lifecycle,
  guid: string,
  sourceDependencies: readonly WaterDependencySnapshot[],
  snapshot: WaterBodySnapshot,
): void {
  if (!snapshot.dirty.has('geometry')) return;
  if (!snapshot.asset.geometrySnapshot || !validateWaterRuntimeBody(snapshot.asset).ok) return;
  const references = waterGeometryMeshReferences(snapshot.asset);
  if (!references) return;
  const resolved: { reference: (typeof references)[number]; version: string; mesh: MeshAsset }[] =
    [];
  for (const reference of references) {
    const found = resolveValidMeshDependency(sourceDependencies, reference.guid, reference.field);
    if (!found) return;
    resolved.push({ reference, version: found.version, mesh: found.mesh });
  }
  const inputKey = sha256(
    canonicalJson({
      bodyVersion: snapshot.sourceVersion,
      sourcePublication: snapshot.sourcePublication,
      outputGeneration: snapshot.outputGenerations.geometry,
      references: resolved.map(({ reference, version }) => ({
        guid: reference.guid.toLowerCase(),
        field: reference.field,
        revision: version,
      })),
    }),
  );
  let receipt = state.geometryConsumerOutputs.get(guid);
  if (receipt?.inputKey !== inputKey) {
    const meshes: { guid: string; revision: string; digest: string }[] = [];
    for (const { reference, version, mesh } of resolved) {
      const digest = meshPayloadDigest(mesh);
      if (digest === undefined) return;
      meshes.push({ guid: reference.guid.toLowerCase(), revision: version, digest });
    }
    receipt = {
      inputKey,
      generation: state.geometryConsumerGeneration + 1,
      digest: sha256(
        canonicalJson({
          consumer: 'water-scene-loaded-meshes/1',
          sourceAssetGuid: snapshot.sourceAssetGuid,
          sourceVersion: snapshot.sourceVersion,
          sourcePublication: snapshot.sourcePublication,
          outputGeneration: snapshot.outputGenerations.geometry,
          meshes,
          geometry: snapshot.asset.geometrySnapshot,
        }),
      ),
    };
  }
  const accepted = water.acceptOutput(guid, 'geometry', snapshot.outputGenerations.geometry, {
    generation: receipt.generation,
    digest: receipt.digest,
  });
  if (!accepted.ok) return;
  state.geometryConsumerGeneration = Math.max(state.geometryConsumerGeneration, receipt.generation);
  state.geometryConsumerOutputs.set(guid, receipt);
}

function publishWaterQuery(
  water: WaterSystem,
  state: Lifecycle,
  guid: string,
  target: SceneWaterBodyTarget,
): void {
  const snapshot = water.snapshot(guid);
  const cached = state.queryPrismParts.get(`${target.sourceAssetGuid}:${target.version}`);
  if (!snapshot?.dirty.has('query') || !cached || target.queryParts !== cached.parts) return;
  const consumerGeneration = state.queryConsumerGeneration + 1;
  const digest = sha256(
    canonicalJson({
      consumer: 'water-query-prism-exclusion/1',
      prism: cached.digest,
      instanceTransform: snapshot.worldMatrixM,
      exclusions: snapshot.exclusionVolumes,
    }),
  );
  const accepted = water.acceptOutput(guid, 'query', snapshot.outputGenerations.query, {
    generation: consumerGeneration,
    digest,
  });
  if (accepted.ok) state.queryConsumerGeneration = consumerGeneration;
}

function cancelWaterCollisionCandidate(
  physics: PhysicsWorld,
  candidate: DerivedPhysicsCandidate,
): Result<void, Error> {
  const cancelled = physics.cancelDerivedShapeCandidate?.(candidate);
  return (
    cancelled ?? err(new Error('Physics cannot confirm Water collision candidate cancellation'))
  );
}

function collectWaterDependencies(
  asset: WaterBodyAsset,
  assets: WaterSceneAssetAccess,
): readonly WaterDependencySnapshot[] {
  return collectWaterReferenceDependencies(waterBodyReferences(asset, 'scene'), assets);
}

function collectWaterReferenceDependencies(
  references: readonly Readonly<{ guid: string; kind: string; field: string }>[],
  assets: WaterSceneAssetAccess,
): readonly WaterDependencySnapshot[] {
  const dependencies = new Map<string, WaterDependencySnapshot>();
  const visit = (guid: string, kind: string, field: string, seen: Set<string>) => {
    const identity = `${kind}\u0000${guid}`;
    if (seen.has(identity)) return;
    seen.add(identity);
    const dependency = assets.dependency?.(guid, kind) ?? {
      guid,
      kind,
      status: 'unavailable' as const,
    };
    dependencies.set(`${field}\u0000${identity}`, { ...dependency, field });
    for (const parentGuid of assets.dependencyParents?.(guid, kind) ?? [])
      visit(parentGuid, 'material', field, seen);
  };
  for (const reference of references)
    visit(reference.guid, reference.kind, reference.field, new Set());
  return Object.freeze(
    [...dependencies.values()].sort((left, right) =>
      `${left.field}:${left.guid}`.localeCompare(`${right.field}:${right.guid}`),
    ),
  );
}

function collectWaterBodySubscriptions(
  assets: WaterSceneAssetAccess,
  bodies: Iterable<{ readonly dependencies: readonly WaterDependencySnapshot[] }>,
  zones: Iterable<{ readonly asset?: { readonly farMaterialGuid?: string } | undefined }>,
  fluid: readonly Pick<WaterDependencySnapshot, 'guid' | 'kind'>[],
) {
  const unique = new Map<string, { guid: string; kind: string }>();
  const retain = (dependency: { guid: string; kind: string }) => {
    if (dependency.kind !== 'mesh')
      unique.set(
        `${dependency.kind.toLowerCase()}\u0000${dependency.guid.toLowerCase()}`,
        dependency,
      );
  };
  for (const target of bodies) for (const dependency of target.dependencies) retain(dependency);
  for (const { asset } of zones) {
    if (asset?.farMaterialGuid === undefined) continue;
    for (const dependency of collectWaterReferenceDependencies(
      [{ guid: asset.farMaterialGuid, kind: 'material', field: 'farMaterialGuid' }],
      assets,
    ))
      retain(dependency);
  }
  for (const dependency of fluid) retain(dependency);
  return Array.from(unique.values(), ({ guid, kind }) => ({ guid, kind }));
}

function invalidateWaterMeshDependency(
  asset: WaterBodyAsset,
  field: WaterDependencySnapshot['field'],
  dirty: Set<WaterDirtyKind>,
) {
  if (field === 'collisionMeshGuid' || field === 'collision.meshGuid') dirty.add('collision');
  if (field === 'waterInfoMeshGuid' || field === 'dilatedWaterInfoMeshGuid') {
    dirty.add('waterInfo');
    dirty.add('geometry');
  }
  if (
    field === 'riverSegmentMeshGuids' ||
    field?.startsWith('riverSegmentMeshGuids[') ||
    field === 'visibleMeshGuid' ||
    field === 'customMeshOverrideGuid'
  ) {
    dirty.add('geometry');
    dirty.add('query');
    if (asset.flags.affectsWaterMesh) dirty.add('waterMesh');
    if (
      asset.flags.affectsWaterInfo &&
      (field === 'customMeshOverrideGuid' || field === 'visibleMeshGuid')
    )
      dirty.add('waterInfo');
  }
}

function dependencyInvalidations(
  asset: WaterBodyAsset,
  previous: readonly WaterDependencySnapshot[],
  next: readonly WaterDependencySnapshot[],
): WaterDirtyKind[] {
  const identity = (dependency: WaterDependencySnapshot) =>
    `${dependency.field}\u0000${dependency.kind}\u0000${dependency.guid}`;
  const current = new Map<string, WaterDependencySnapshot>();
  for (const dependency of next) current.set(identity(dependency), dependency);
  const dirty = new Set<WaterDirtyKind>();
  const invalidate = ({ kind, field }: WaterDependencySnapshot) => {
    if (kind === 'water-wave-set') {
      dirty.add('query');
      if (asset.flags.affectsWaterInfo) dirty.add('waterInfo');
      if (asset.flags.affectsWaterMesh) dirty.add('waterMesh');
    } else if (kind === 'mesh') {
      invalidateWaterMeshDependency(asset, field, dirty);
    } else if (kind === 'material') {
      dirty.add('material');
      if (field === 'waterInfoMaterialGuid' && asset.flags.affectsWaterInfo) dirty.add('waterInfo');
      if (
        [
          'surfaceMaterialGuid',
          'riverToLakeTransitionMaterialGuid',
          'riverToOceanTransitionMaterialGuid',
          'lodMaterialGuid',
        ].includes(field ?? '') &&
        asset.flags.affectsWaterMesh
      )
        dirty.add('waterMesh');
    }
  };
  for (const before of previous) {
    const key = identity(before);
    const after = current.get(key);
    current.delete(key);
    if (
      !after ||
      before.status !== after.status ||
      before.actualKind !== after.actualKind ||
      waterDependencyRevision(before) !== waterDependencyRevision(after)
    )
      invalidate(before);
  }
  for (const added of current.values()) invalidate(added);
  return [...dirty];
}

/** Resolve admitted material references through the Registry's owned asset closure. */
export function registryWaterMaterialReference(
  assets: AssetRegistry,
  guid: string,
): WaterMaterialResolution {
  const handle = runtimeAssetReference(assets, guid);
  if (handle === undefined) return { kind: 'unavailable' };
  try {
    const result = assets.read(handle as AssetHandle);
    if (!result.ok) return { kind: 'unavailable' };
    const material = result.value as Asset;
    if (material.kind !== 'material') return { kind: 'invalid-kind' };
    const parentGuid = assets
      .catalogEntry(guid)
      ?.refs?.find((reference) => assets.catalogEntry(reference)?.kind === 'material');
    const projection = assets.getMaterialProjectionForPayload(material);
    return {
      kind: 'valid',
      asset: { ...material, ...(parentGuid === undefined ? {} : { parent: parentGuid }) },
      ...(projection === undefined
        ? {}
        : {
            publishedPasses: projection.passes.flatMap((pass) => {
              const authoredPass = material.passes?.find((entry) => entry.name === pass.name);
              const lightMode =
                authoredPass === undefined ? undefined : materialPassLightMode(authoredPass);
              return lightMode === undefined
                ? []
                : [
                    {
                      lightMode,
                      abis: pass.programs.flatMap((program) =>
                        program.abi === undefined ? [] : [program.abi],
                      ),
                    },
                  ];
            }),
          }),
    };
  } catch {
    return { kind: 'unavailable' };
  }
}

function boundsOverlap(
  left: { readonly minM: readonly [number, number]; readonly maxM: readonly [number, number] },
  right: { readonly minM: readonly [number, number]; readonly maxM: readonly [number, number] },
): boolean {
  return (
    left.minM[0] <= right.maxM[0] &&
    left.maxM[0] >= right.minM[0] &&
    left.minM[1] <= right.maxM[1] &&
    left.maxM[1] >= right.minM[1]
  );
}

type ZoneGroundBounds = Readonly<{
  guid: string;
  boundsXZ: { readonly minM: readonly [number, number]; readonly maxM: readonly [number, number] };
}>;

export function intersectWaterTerrainProvidersWithZones(
  zones: readonly ZoneGroundBounds[],
  providers: readonly WaterZoneTerrainProviderInput[],
): ReadonlyMap<string, readonly WaterZoneTerrainProviderInput[]> {
  const result = new Map<string, WaterZoneTerrainProviderInput[]>();
  for (const zone of [...zones].sort((left, right) => left.guid.localeCompare(right.guid))) {
    const matches = providers
      .filter((provider) => boundsOverlap(provider.boundsXZ, zone.boundsXZ))
      .sort((left, right) => left.entity - right.entity);
    if (matches.length > 0) result.set(zone.guid, matches);
  }
  return result;
}

function worldMatrixFor(world: World, entity: number): readonly number[] {
  const result = world.get(entity as EntityHandle, GlobalTransform);
  return result.ok
    ? Array.from(result.value.world)
    : [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function waterExclusionIntersectsSceneBody(
  world: World,
  target: SceneWaterBodyTarget,
  centerM: readonly number[],
  halfExtentsM: readonly number[],
  exclusionWorldMatrixM: readonly number[],
): boolean {
  const queryParts = cacheWaterQueryPrismParts(world, target);
  return (
    queryParts !== null &&
    waterExclusionIntersectsQueryPrismParts(
      queryParts,
      target.worldMatrixM,
      centerM,
      halfExtentsM,
      exclusionWorldMatrixM,
    )
  );
}

export function waterExclusionIntersectsBody(
  body: WaterBodyAsset,
  bodyWorldMatrixM: readonly number[],
  centerM: readonly number[],
  halfExtentsM: readonly number[],
  exclusionWorldMatrixM: readonly number[],
): boolean {
  const query = waterBodyQueryPrismParts(body);
  if (!query.ok) return false;
  return waterExclusionIntersectsQueryPrismParts(
    query.value,
    bodyWorldMatrixM,
    centerM,
    halfExtentsM,
    exclusionWorldMatrixM,
  );
}

function sameMatrix(left: readonly number[], right: readonly number[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameF32QuantizedValue(left: number, right: number): boolean {
  return Math.abs(left - right) <= 4 * 2 ** -23 * Math.max(1, Math.abs(left), Math.abs(right));
}

function sameVectorF32(left: readonly number[], right: ArrayLike<number>): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => {
      const other = right[index];
      return other !== undefined && sameF32QuantizedValue(value, other);
    })
  );
}

function sameMatrixF32(left: readonly number[], right: readonly number[]): boolean {
  return isMatrix4(left) && isMatrix4(right) && sameVectorF32(left, right);
}

function sameMatrixBasisF32(left: readonly number[], right: readonly number[]): boolean {
  return (
    isMatrix4(left) &&
    isMatrix4(right) &&
    left.every(
      (value, index) =>
        (index >= 12 && index <= 14) ||
        (right[index] !== undefined && sameF32QuantizedValue(value, right[index] as number)),
    )
  );
}

import {
  type BodyMount,
  cacheWaterQueryPrismParts,
  isMatrix4,
  type Lifecycle,
  type PendingWaterCollision,
  type RegistryVersionedWaterDependency,
  type RegistryWaterSceneAssetAccess,
  type RiverBakeNormalAssetLease,
  registryAccess,
  type SceneWaterBodyTarget,
  sameSplineMetric,
  states,
  transformedXZBounds,
  validMatrix,
  versionedRegistryAccesses,
  type WaterSceneAssetAccess,
  type WaterSceneAssetSnapshot,
  type WaterSceneCollisionFailure,
  type WaterSceneDependencyFailure,
  type WaterSceneGeometryMeshFailure,
  type WaterSceneGeometryRecookRequired,
  type WaterSceneStatus,
  waterExclusionIntersectsQueryPrismParts,
  waterSceneAssetSnapshot,
  waterSceneCurrentAssetMetadata,
} from './water-scene-inputs';

export {
  resolveWaterSceneDependencyHandle,
  type WaterSceneAssetAccess,
  type WaterSceneCollisionFailure,
  type WaterSceneDependencyFailure,
  type WaterSceneGeometryMeshFailure,
  type WaterSceneGeometryRecookRequired,
  type WaterSceneStatus,
} from './water-scene-inputs';
