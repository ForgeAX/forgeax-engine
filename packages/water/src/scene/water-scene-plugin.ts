// SI-metric (m, m/s) & ForgeaX RH Y-up ECS Scene Plugin for Water lifecycle:
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterSubsystem.cpp (lines 179-386, 417-456, 632-767)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterZoneActor.cpp (lines 94-101, 277-451, 724-750)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyComponent.cpp (lines 387-490)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterBodyExclusionVolume.cpp (lines 33-141)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/WaterTerrainComponent.cpp (lines 12-88)
// - Engine/Plugins/Experimental/Water/Source/Runtime/Private/BuoyancyManager.cpp (lines 106-389)

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import {
  runtimeAssetReference,
  runtimeAssetRegistry,
  runtimeAssetSource,
  runtimeAssets,
} from '@forgeax/engine-assets-runtime/internal';
import {
  type Component,
  defineResource,
  defineSystem,
  ENTITY_NULL_RAW,
  type EntityHandle,
  FixedTime,
  FixedUpdate,
  fixedStepIsDeferred,
  Time,
  Update,
  type World,
} from '@forgeax/engine-ecs';
import { mat4 } from '@forgeax/engine-math';
import {
  type DerivedPhysicsCandidate,
  type DerivedPhysicsPublication,
  PhysicsSimulation,
  PhysicsSync,
  type PhysicsWorld,
  PhysicsWorldResource,
  type RigidBody,
  RigidBodyTypeValue,
} from '@forgeax/engine-physics';
import type { Plugin } from '@forgeax/engine-plugin';
import { definePlugin } from '@forgeax/engine-plugin/core';
import {
  Camera,
  type InstallReceivedWorldSystems,
  MeshFilter,
  type ReceivedWorldSystems,
  resolveVisibility,
  type VisibilitySnapshot,
} from '@forgeax/engine-render';
import {
  Children,
  GlobalTransform,
  PropagateTransforms,
  PropagateTransformsFixed,
  Transform,
} from '@forgeax/engine-scene';
import { Terrain } from '@forgeax/engine-terrain';
import {
  type AssetKind,
  type AssetReferenceOwner,
  type MaterialAsset,
  type MeshAsset,
  ok,
  type TerrainAsset,
} from '@forgeax/engine-types';
import { waterAssetDecoderContributions, waterBodyReferences } from '../asset-decoder.js';
import { registerWaterAssetExtensions } from '../asset-registration.js';
import { WATER_OCEAN_DEFAULT_EXTENT_M } from '../body-geometry.js';
import type { WaterSplashWakeEvent } from '../buoyancy.js';
import {
  type Vec2,
  type Vec3,
  WATER_BUOYANCY_RESOURCE,
  WATER_MISSING_MATERIAL_ABI,
  WATER_SYSTEM_RESOURCE,
  type WaterBodyAsset,
  WaterBuoyancy,
  type WaterBuoyancyState,
  type WaterDependencyLoadFailure,
  type WaterDependencySnapshot,
  type WaterMaterialSlotName,
  type WaterMaterialSlotStatus,
  WaterSceneCollisionReconcile,
  WaterSceneReconcile,
  type WaterZoneAsset,
  type WaterZoneTerrainProviderInput,
} from '../contracts.js';
import { type WaterDependencyMeshView, waterDependencyMeshView } from '../dependency-mesh.js';
import { SHALLOW_WATER_DEFAULT_IMPACT_TRACKER_ACTIVE_FOR_SECONDS } from '../fluid-simulation.js';
import { SINGLE_LAYER_WATER_PASS_MODULE } from '../material-family.js';
import { transformPoint } from '../mesh-transforms.js';
import { registerWaterRenderWorldPublication } from '../render/world-publication.js';
import {
  doWaterBoundsIntersectXZ,
  type WaterExclusionVolumeRecord,
  WaterSystem,
} from '../system.js';
import {
  WATER_DEFAULT_TILE_SIZE_M,
  WATER_LOCAL_TESSELLATION_EXTENT_M,
  type WaterZoneBoundsXZ,
  waterGridSnapM,
} from '../zone-view-window.js';
import {
  registerWaterSceneComponents,
  syncWaterOceanFftStateReplication,
  syncWaterShallowColliderReplication,
  syncWaterShallowWaterSettingsReplication,
  WaterBodyInstance,
  WaterExclusionMode,
  WaterExclusionVolume,
  WaterFluidImpulseStream,
  WaterFluidSimulation,
  WaterInfoOutputGenerations,
  WaterTerrainProvider,
  WaterZoneInstance,
} from './components.js';
import {
  isEntityVisibleAndEnabled as isEntityActiveInScene,
  isEntityAlive,
  isValidRawEntityNumber,
  readAssetHandleVersion,
  readEntityWorldMatrix,
} from './ecs-helpers.js';
import { installWaterBuoyancy, subscribeWaterBuoyancyEvents } from './water-buoyancy.js';
import {
  appendImpulseRows,
  markWorldPublishesBuoyancyImpulses,
  type ShallowWaterStreamImpactInput,
} from './water-fluid-impulse-stream.js';

export interface WaterSceneDependencyFailure {
  readonly ownerGuid: string;
  readonly ownerKind: 'water-body' | 'water-zone';
  readonly entity?: number | undefined;
  readonly dependencyGuid: string;
  readonly expectedKind: string;
  readonly field?: string | undefined;
  readonly failure: WaterDependencyLoadFailure;
}

export interface WaterSceneStatus {
  readonly sceneGeneration: number;
  readonly activeZoneCount: number;
  readonly implicitZoneActive: boolean;
  readonly activeBodyCount: number;
  readonly activeExclusionCount: number;
  readonly activeTerrainProviderCount: number;
  readonly pendingDependencyCount: number;
  readonly dependencyFailures: readonly WaterSceneDependencyFailure[];
  readonly collisionPublishedBodyCount: number;
  readonly collisionFailureCount: number;
}

export interface WaterScenePluginOptions {
  readonly fluidImpulses?: 'publish' | undefined;
}

export const WATER_SCENE_STATUS_RESOURCE = defineResource<WaterSceneStatus>('WaterSceneStatus');

const IMPLICIT_DEFAULT_WATER_ZONE_GUID = 'water-zone:implicit-default';
const DEFAULT_IMPLICIT_ZONE_SPAN_M = 512.0;
const MAX_IMPLICIT_ZONE_SPAN_M = 4096.0;
const DEFAULT_ZONE_TESSELLATION_FACTOR = 6;
const DEFAULT_ZONE_LOD_SCALE = 1.0;
const DEFAULT_WATER_INFO_RES_PX = 512;
const DEFAULT_WATER_INFO_BLUR_RADIUS = 1;
const DEFAULT_NEAR_PLANE_CORNER_DISTANCE_M = 0.25;
const MAX_HIERARCHY_DEPTH = 32;

const EMPTY_WATER_SCENE_STATUS: WaterSceneStatus = Object.freeze({
  sceneGeneration: 1,
  activeZoneCount: 0,
  implicitZoneActive: false,
  activeBodyCount: 0,
  activeExclusionCount: 0,
  activeTerrainProviderCount: 0,
  pendingDependencyCount: 0,
  dependencyFailures: Object.freeze([]),
  collisionPublishedBodyCount: 0,
  collisionFailureCount: 0,
});

function readHandleRevision(owner: AssetReferenceOwner, handle: number): number {
  return readAssetHandleVersion(runtimeAssets(owner), handle);
}

function readHandleGuid(owner: AssetReferenceOwner, handle: number, prefix: string): string {
  const fromSource = runtimeAssetSource(owner, handle);
  if (fromSource && fromSource.length > 0) {
    return fromSource;
  }
  try {
    const registry = runtimeAssetRegistry(owner);
    const fromRegistry = registry.guidOf(handle);
    if (fromRegistry && fromRegistry.length > 0) {
      return fromRegistry;
    }
  } catch {
    // Owner may be a lightweight test reader without full AssetRegistry wrapping.
  }
  return `${prefix}:${handle}`;
}

interface CookedMaterialAbiProjection {
  readonly authored?: MaterialAsset | undefined;
  readonly sourceClosure?: readonly string[] | undefined;
  readonly programs?:
    | readonly {
        readonly selections?: readonly { readonly pass?: unknown }[] | undefined;
      }[]
    | undefined;
  readonly resolved?:
    | {
        readonly passes?: readonly unknown[] | undefined;
        readonly domain?: unknown;
        readonly surface?: { readonly model?: unknown; readonly module?: unknown } | undefined;
      }
    | undefined;
}

function collectPassEntryTokens(passList: unknown, sink: Set<string>): void {
  if (!Array.isArray(passList)) return;
  for (const entry of passList) {
    if (typeof entry === 'string' && entry.length > 0) {
      sink.add(entry);
      continue;
    }
    if (entry === null || typeof entry !== 'object') continue;
    const rec = entry as {
      readonly name?: unknown;
      readonly pass?: unknown;
      readonly program?: { readonly module?: unknown } | undefined;
      readonly renderState?:
        | { readonly tags?: { readonly LightMode?: unknown } | undefined }
        | undefined;
    };
    if (typeof rec.name === 'string' && rec.name.length > 0) {
      sink.add(rec.name);
    }
    if (typeof rec.pass === 'string' && rec.pass.length > 0) {
      sink.add(rec.pass);
    }
    const lightMode = rec.renderState?.tags?.LightMode;
    if (typeof lightMode === 'string' && lightMode.length > 0) {
      sink.add(lightMode);
    }
    const progModule = rec.program?.module;
    if (typeof progModule === 'string' && progModule.length > 0) {
      sink.add(progModule);
    }
  }
}

function extractMaterialCookedProjection(
  material: MaterialAsset,
): CookedMaterialAbiProjection | undefined {
  const cooked = (material as { readonly cooked?: unknown }).cooked;
  return cooked !== null && typeof cooked === 'object'
    ? (cooked as CookedMaterialAbiProjection)
    : undefined;
}

function extractMaterialPassNames(material: MaterialAsset): readonly string[] {
  const names = new Set<string>();
  collectPassEntryTokens(material.passes, names);

  const cooked = extractMaterialCookedProjection(material);
  if (cooked !== undefined) {
    collectPassEntryTokens(cooked.resolved?.passes, names);
    collectPassEntryTokens(cooked.authored?.passes, names);
    if (Array.isArray(cooked.programs)) {
      for (const prog of cooked.programs) {
        if (prog && Array.isArray(prog.selections)) {
          for (const sel of prog.selections) {
            if (sel && typeof sel.pass === 'string' && sel.pass.length > 0) {
              names.add(sel.pass);
            }
          }
        }
      }
    }
  }

  const rasterSources = (
    material as { readonly rasterSources?: { readonly passes?: unknown } | undefined }
  ).rasterSources;
  if (rasterSources !== undefined) {
    collectPassEntryTokens(rasterSources.passes, names);
  }

  return Object.freeze([...names]);
}

function isSurfaceSlotAbiSupported(
  surfaceDecl: { readonly model?: unknown; readonly module?: unknown } | undefined,
  closure: readonly string[],
  passes: readonly string[],
): boolean {
  return (
    surfaceDecl?.model === 'single-layer-water' ||
    surfaceDecl?.module === SINGLE_LAYER_WATER_PASS_MODULE ||
    closure.includes(SINGLE_LAYER_WATER_PASS_MODULE) ||
    closure.includes('forgeax_material::single_layer_water_surface_v1') ||
    passes.includes(SINGLE_LAYER_WATER_PASS_MODULE) ||
    passes.includes('single-layer-water') ||
    passes.includes('surface') ||
    passes.includes('forward')
  );
}

function isWaterInfoSlotAbiSupported(
  closure: readonly string[],
  passes: readonly string[],
): boolean {
  return (
    passes.includes('water-info') ||
    passes.includes('WaterInfo') ||
    passes.includes('forgeax_material::water_info_raster_water') ||
    closure.includes('forgeax_material::water_info_raster_water') ||
    passes.includes('forward')
  );
}

function isPostProcessSlotAbiSupported(
  domain: unknown,
  closure: readonly string[],
  passes: readonly string[],
): boolean {
  return (
    domain === 'post-process' ||
    closure.includes('forgeax_material::water_underwater') ||
    passes.includes('post-process') ||
    passes.includes('PostProcess') ||
    passes.includes('after-tonemap') ||
    passes.includes('after-transparent')
  );
}

function isMaterialSlotAbiSupported(
  slot: WaterMaterialSlotName,
  material: MaterialAsset,
  passes: readonly string[],
): boolean {
  const cooked = extractMaterialCookedProjection(material);
  const closure = Array.isArray(cooked?.sourceClosure) ? cooked.sourceClosure : [];
  const surfaceDecl = material.surface ?? cooked?.resolved?.surface ?? cooked?.authored?.surface;
  const domain = material.domain ?? cooked?.resolved?.domain ?? cooked?.authored?.domain;

  if (
    slot === 'surface' ||
    slot === 'river-to-lake-transition' ||
    slot === 'river-to-ocean-transition'
  ) {
    return isSurfaceSlotAbiSupported(surfaceDecl, closure, passes);
  }
  if (slot === 'water-info') {
    return isWaterInfoSlotAbiSupported(closure, passes);
  }
  return isPostProcessSlotAbiSupported(domain, closure, passes);
}

/**
 * Resolves and validates a referenced material asset against Water material slot contracts.
 */
export function registryWaterMaterialReference(
  registry: AssetReferenceOwner | undefined,
  slot: WaterMaterialSlotName,
  guid: string,
): WaterMaterialSlotStatus {
  if (!registry || guid.length === 0) {
    return Object.freeze({
      slot,
      guid,
      reference: 'unavailable',
      waterAbi: 'unsupported',
      missingAbi: WATER_MISSING_MATERIAL_ABI[slot],
    });
  }

  const handle = runtimeAssetReference(registry, guid);
  if (handle === undefined || handle <= 0) {
    return Object.freeze({
      slot,
      guid,
      reference: 'unavailable',
      waterAbi: 'unsupported',
      missingAbi: WATER_MISSING_MATERIAL_ABI[slot],
    });
  }

  const records = runtimeAssets(registry);
  const stored = records.resolveStoredAsset<MaterialAsset>(handle);
  if (!stored.ok) {
    return Object.freeze({
      slot,
      guid,
      reference: 'unavailable',
      waterAbi: 'unsupported',
      missingAbi: WATER_MISSING_MATERIAL_ABI[slot],
    });
  }
  if ((stored.value as { readonly kind?: string }).kind !== 'material') {
    return Object.freeze({
      slot,
      guid,
      reference: 'invalid-kind',
      waterAbi: 'unsupported',
      missingAbi: WATER_MISSING_MATERIAL_ABI[slot],
    });
  }

  const mat = stored.value;
  const passes = extractMaterialPassNames(mat);
  const form: 'root' | 'child' =
    (mat as { readonly parent?: unknown }).parent !== undefined ? 'child' : 'root';
  const supported = isMaterialSlotAbiSupported(slot, mat, passes);

  return Object.freeze({
    slot,
    guid,
    reference: 'valid',
    material: Object.freeze({
      form,
      ...(typeof mat.surface === 'string' ? { surfaceModel: mat.surface } : {}),
      passes,
    }),
    waterAbi: supported ? 'supported' : 'unsupported',
    ...(supported ? {} : { missingAbi: WATER_MISSING_MATERIAL_ABI[slot] }),
  });
}

interface HeldAsyncHandle {
  readonly key: string;
  readonly guid: string;
  readonly kind: string;
  readonly handle: number;
}

interface CachedLoadFailure {
  readonly catalogSignature: string;
  readonly failure: WaterDependencyLoadFailure;
}

/**
 * Managed async dependency loader with catalog-version failure gating, stale-key eviction,
 * and strict `disposed` guards so missing assets never trigger 60Hz load storms and late
 * promise completions never leak `AssetRegistry` reference counts.
 */
class WaterAsyncDependencyPool {
  private readonly loadedHandles = new Map<string, HeldAsyncHandle>();
  private readonly inFlightKeys = new Set<string>();
  private readonly failures = new Map<string, CachedLoadFailure>();
  private desiredKeys = new Set<string>();
  private passDesiredKeys = new Set<string>();
  private disposed = false;

  beginPass(): void {
    this.passDesiredKeys = new Set<string>();
  }

  resolveDependency(
    owner: AssetReferenceOwner | undefined,
    guid: string,
    expectedKind: string,
    field?: string,
  ): WaterDependencySnapshot {
    if (!owner || this.disposed) {
      return Object.freeze({
        guid,
        kind: expectedKind,
        ...(field !== undefined ? { field } : {}),
        status: 'unavailable',
      });
    }

    const key = `${expectedKind}:${guid.toLowerCase()}`;
    this.passDesiredKeys.add(key);

    // 1. Synchronous borrow from already-adopted registry records (zero async load overhead).
    const existingHandle = runtimeAssetReference(owner, guid);
    if (existingHandle !== undefined && existingHandle > 0) {
      return this.inspectAdoptedHandle(owner, existingHandle, guid, expectedKind, field);
    }

    const held = this.loadedHandles.get(key);
    if (held !== undefined) {
      return this.inspectAdoptedHandle(owner, held.handle, guid, expectedKind, field);
    }

    let registry: AssetRegistry | undefined;
    try {
      registry = runtimeAssetRegistry(owner);
    } catch {
      registry = undefined;
    }

    if (!registry) {
      return Object.freeze({
        guid,
        kind: expectedKind,
        ...(field !== undefined ? { field } : {}),
        status: 'unavailable',
      });
    }

    // 2. Catalog-signature failure cooldown: never re-issue assets.load() at 60Hz until catalog mutates.
    const catSig = this.readCatalogSignature(registry, guid);
    const cachedFailure = this.failures.get(key);
    if (cachedFailure !== undefined) {
      if (cachedFailure.catalogSignature === catSig) {
        return Object.freeze({
          guid,
          kind: expectedKind,
          ...(field !== undefined ? { field } : {}),
          status: 'failed',
          failure: cachedFailure.failure,
        });
      }
      this.failures.delete(key);
    }

    // 3. Kick off single in-flight async load.
    if (!this.inFlightKeys.has(key)) {
      this.inFlightKeys.add(key);
      const activeRegistry = registry;
      void activeRegistry
        .load(guid, { kind: expectedKind } as AssetKind<unknown, string>)
        .then((res) => {
          this.inFlightKeys.delete(key);
          if (this.disposed || !this.desiredKeys.has(key)) {
            if (res.ok) {
              activeRegistry.release(res.value);
            }
            return;
          }
          if (res.ok) {
            this.failures.delete(key);
            this.loadedHandles.set(key, {
              key,
              guid,
              kind: expectedKind,
              handle: Number(res.value),
            });
          } else {
            const errRec = res.error as {
              readonly code?: unknown;
              readonly hint?: unknown;
              readonly message?: unknown;
            };
            this.failures.set(key, {
              catalogSignature: this.readCatalogSignature(activeRegistry, guid),
              failure: Object.freeze({
                code: typeof errRec.code === 'string' ? errRec.code : 'dependency-load-failed',
                expected: `${expectedKind} asset ${guid}`,
                hint:
                  typeof errRec.hint === 'string'
                    ? errRec.hint
                    : typeof errRec.message === 'string'
                      ? errRec.message
                      : 'Verify asset catalog entry',
              }),
            });
          }
        })
        .catch((cause: unknown) => {
          this.inFlightKeys.delete(key);
          if (this.disposed || !this.desiredKeys.has(key)) {
            return;
          }
          this.failures.set(key, {
            catalogSignature: this.readCatalogSignature(activeRegistry, guid),
            failure: Object.freeze({
              code: 'dependency-load-exception',
              expected: `${expectedKind} asset ${guid}`,
              hint: cause instanceof Error ? cause.message : String(cause),
            }),
          });
        });
    }

    return Object.freeze({
      guid,
      kind: expectedKind,
      ...(field !== undefined ? { field } : {}),
      status: 'pending',
    });
  }

  endPass(owner: AssetReferenceOwner | undefined): void {
    this.desiredKeys = this.passDesiredKeys;

    for (const failedKey of [...this.failures.keys()]) {
      if (!this.desiredKeys.has(failedKey)) {
        this.failures.delete(failedKey);
      }
    }

    let registry: AssetRegistry | undefined;
    if (owner !== undefined) {
      try {
        registry = runtimeAssetRegistry(owner);
      } catch {
        registry = undefined;
      }
    }

    for (const [key, held] of [...this.loadedHandles.entries()]) {
      if (!this.desiredKeys.has(key)) {
        this.loadedHandles.delete(key);
        registry?.release(held.handle);
      }
    }
  }

  readDependencyRevision(
    owner: AssetReferenceOwner | undefined,
    guid: string | undefined,
    expectedKind: string,
  ): number | undefined {
    if (!owner || !guid || guid.length === 0) {
      return undefined;
    }
    const existingHandle = runtimeAssetReference(owner, guid);
    if (existingHandle !== undefined && existingHandle > 0) {
      return readHandleRevision(owner, existingHandle);
    }
    const held = this.loadedHandles.get(`${expectedKind}:${guid.toLowerCase()}`);
    if (held !== undefined && held.handle > 0) {
      return readHandleRevision(owner, held.handle);
    }
    return undefined;
  }

  dispose(owner: AssetReferenceOwner | undefined): void {
    if (this.disposed) return;
    this.disposed = true;

    let registry: AssetRegistry | undefined;
    if (owner !== undefined) {
      try {
        registry = runtimeAssetRegistry(owner);
      } catch {
        registry = undefined;
      }
    }

    for (const held of this.loadedHandles.values()) {
      registry?.release(held.handle);
    }
    this.loadedHandles.clear();
    this.inFlightKeys.clear();
    this.failures.clear();
    this.desiredKeys.clear();
    this.passDesiredKeys.clear();
  }

  private readCatalogSignature(registry: AssetRegistry, guid: string): string {
    const entry = registry.catalogEntry(guid);
    if (!entry) {
      return 'catalog:absent';
    }
    const entryRecord = entry as unknown as {
      readonly kind?: unknown;
      readonly sourceKey?: unknown;
      readonly hash?: unknown;
    };
    return `catalog:${String(entryRecord.kind ?? '')}:${String(entryRecord.sourceKey ?? '')}:${String(entryRecord.hash ?? '')}`;
  }

  private inspectAdoptedHandle(
    owner: AssetReferenceOwner,
    handle: number,
    guid: string,
    expectedKind: string,
    field: string | undefined,
  ): WaterDependencySnapshot {
    const records = runtimeAssets(owner);
    const kindRes = records.kind(handle);
    if (!kindRes.ok) {
      return Object.freeze({
        guid,
        kind: expectedKind,
        ...(field !== undefined ? { field } : {}),
        status: 'unavailable',
      });
    }
    if (kindRes.value !== expectedKind) {
      return Object.freeze({
        guid,
        kind: expectedKind,
        ...(field !== undefined ? { field } : {}),
        actualKind: kindRes.value,
        status: 'invalid-kind',
      });
    }
    const stored = records.resolveStoredAsset(handle);
    if (!stored.ok) {
      return Object.freeze({
        guid,
        kind: expectedKind,
        ...(field !== undefined ? { field } : {}),
        status: 'unavailable',
      });
    }
    return Object.freeze({
      guid,
      kind: expectedKind,
      ...(field !== undefined ? { field } : {}),
      actualKind: kindRes.value,
      payload: stored.value,
      status: 'valid',
    });
  }
}

interface CollisionBodyRecord {
  readonly entity: number;
  readonly bodyGuid: string;
  collisionGeneration: number;
  credential: DerivedPhysicsPublication | DerivedPhysicsCandidate;
}

/**
 * Coordinates 3D Boolean-subtracted physics sensor shapes in `FixedUpdate` strictly before
 * `waterBuoyancy` and `PhysicsSimulation`.
 */
/**
 * Ensures every active collision-enabled `WaterBodyInstance` entity owns a static `RigidBody`
 * host (`Transform` + `RigidBody(static)`) when a `PhysicsWorld` is present, using
 * `ocean WaterBody` / `lake WaterBody` / `river WaterBody` / `custom WaterBody` out-of-the-box
 * collision components (`WaterBodyComponent.cpp:108`, `WaterBodyOceanComponent.cpp:595-675`).
 */
function ensureWaterCollisionHostRigidBodies(world: World): void {
  if (!world.hasResource(PhysicsWorldResource)) {
    return;
  }
  const owner = world.assets;
  if (!owner) {
    return;
  }
  const rbComp = world.components.resolve('RigidBody') as typeof RigidBody | undefined;
  if (!rbComp) {
    return;
  }
  const query = world.query({ read: [WaterBodyInstance] });
  if (!query.ok) {
    return;
  }
  const visibility = resolveVisibility(world);
  const records = runtimeAssets(owner);
  const missingHostEntities: EntityHandle[] = [];

  query.value.forEach((row) => {
    if (!isEntityActiveInScene(world, row.entity, visibility)) return;
    if (world.hasComponent(row.entity, rbComp)) return;
    const handle = Number(row.get(WaterBodyInstance).body);
    if (handle <= 0) return;
    const resolved = records.resolveStoredAsset<WaterBodyAsset>(handle);
    if (!resolved.ok || resolved.value.kind !== 'water-body') return;
    if (!resolved.value.collision.enabled || resolved.value.collision.type === 'none') return;
    missingHostEntities.push(row.entity);
  });

  if (missingHostEntities.length === 0) {
    return;
  }

  const txComp =
    (world.components.resolve('Transform') as typeof Transform | undefined) ?? Transform;
  const gtxComp =
    (world.components.resolve('GlobalTransform') as typeof GlobalTransform | undefined) ??
    GlobalTransform;
  const scratchPos = new Float32Array(3);
  const scratchQuat = new Float32Array([0, 0, 0, 1]);
  const scratchScale = new Float32Array([1, 1, 1]);

  for (const entity of missingHostEntities) {
    if (!world.hasComponent(entity, txComp)) {
      if (world.hasComponent(entity, gtxComp)) {
        const gtx = world.get(entity, gtxComp);
        if (gtx.ok) {
          mat4.decompose(
            scratchPos as unknown as Parameters<typeof mat4.decompose>[0],
            scratchQuat as unknown as Parameters<typeof mat4.decompose>[1],
            scratchScale as unknown as Parameters<typeof mat4.decompose>[2],
            gtx.value.world,
          );
          world
            .addComponent(entity, {
              component: txComp,
              data: {
                pos: new Float32Array(scratchPos),
                quat: new Float32Array(scratchQuat),
                scale: new Float32Array(scratchScale),
              },
            })
            .unwrap();
        } else {
          world.addComponent(entity, { component: txComp, data: {} }).unwrap();
        }
      } else {
        world.addComponent(entity, { component: txComp, data: {} }).unwrap();
      }
    }
    if (!world.hasComponent(entity, rbComp)) {
      world
        .addComponent(entity, {
          component: rbComp,
          data: { type: RigidBodyTypeValue.static },
        })
        .unwrap();
    }
  }
}

class WaterCollisionCoordinator {
  private readonly activeByEntity = new Map<number, CollisionBodyRecord>();
  private lastFailureCount = 0;

  get publishedCount(): number {
    return this.activeByEntity.size;
  }

  get failureCount(): number {
    return this.lastFailureCount;
  }

  reconcile(world: World, water: WaterSystem): void {
    if (!world.hasResource(PhysicsWorldResource)) {
      this.activeByEntity.clear();
      this.lastFailureCount = 0;
      return;
    }
    ensureWaterCollisionHostRigidBodies(world);
    const physics = world.getResource<PhysicsWorld>(PhysicsWorldResource);
    if (!physics.prepareDerivedShapeCandidate || !physics.admitDerivedShapeCandidate) {
      this.lastFailureCount = 0;
      return;
    }

    const desiredEntities = new Set<number>();
    let failures = 0;
    for (const bodySnap of water.snapshots()) {
      const outcome = this.reconcileSingleBodyCollision(world, water, physics, bodySnap);
      if (outcome === 'active') {
        if (bodySnap.instanceEntity !== undefined) {
          desiredEntities.add(bodySnap.instanceEntity);
        }
      } else if (outcome === 'failed') {
        failures += 1;
      }
    }

    this.retireStaleBodyCollisions(physics, desiredEntities);
    this.lastFailureCount = failures;
  }

  private reconcileSingleBodyCollision(
    world: World,
    water: WaterSystem,
    physics: PhysicsWorld,
    bodySnap: ReturnType<WaterSystem['snapshots']>[number],
  ): 'skipped' | 'active' | 'failed' {
    const entity = bodySnap.instanceEntity;
    if (
      entity === undefined ||
      !bodySnap.asset.collision.enabled ||
      bodySnap.asset.collision.type === 'none'
    ) {
      return 'skipped';
    }

    const collisionGen = bodySnap.collisionGeneration ?? bodySnap.sceneGeneration;
    const existing = this.activeByEntity.get(entity);
    if (
      existing !== undefined &&
      existing.bodyGuid === bodySnap.guid &&
      existing.collisionGeneration === collisionGen
    ) {
      const latestPub = physics.getDerivedPublication?.(entity);
      if (latestPub !== undefined) {
        existing.credential = latestPub;
      }
      return 'active';
    }
    if (existing !== undefined && existing.bodyGuid !== bodySnap.guid) {
      this.activeByEntity.delete(entity);
      const prevPub = physics.getDerivedPublication?.(entity);
      void physics.retireDerivedSource?.(prevPub ?? existing.credential);
    }

    const candidateInputRes = water.physicsCandidate(bodySnap.guid);
    if (!candidateInputRes.ok) {
      return 'failed';
    }
    const candidateInput = candidateInputRes.value;
    if (!candidateInput || candidateInput.shapes.length === 0) {
      return 'skipped';
    }
    if (!physics.prepareDerivedShapeCandidate || !physics.admitDerivedShapeCandidate) {
      return 'skipped';
    }

    const prepared = physics.prepareDerivedShapeCandidate({
      ...candidateInput,
      bodyType: 'static',
      worldIdentity: world,
    });
    if (!prepared.ok) {
      return 'failed';
    }

    const admitted = physics.admitDerivedShapeCandidate(prepared.value, () => ok(undefined));
    if (!admitted.ok) {
      physics.cancelDerivedShapeCandidate?.(prepared.value);
      return 'failed';
    }

    const publication = physics.getDerivedPublication?.(entity);
    this.activeByEntity.set(entity, {
      entity,
      bodyGuid: bodySnap.guid,
      collisionGeneration: collisionGen,
      credential: publication ?? admitted.value,
    });
    return 'active';
  }

  private retireStaleBodyCollisions(
    physics: PhysicsWorld,
    desiredEntities: ReadonlySet<number>,
  ): void {
    for (const [entity, record] of [...this.activeByEntity.entries()]) {
      if (!desiredEntities.has(entity)) {
        this.activeByEntity.delete(entity);
        const latestPub = physics.getDerivedPublication?.(entity);
        void physics.retireDerivedSource?.(latestPub ?? record.credential);
      }
    }
  }

  dispose(world: World): void {
    const physics = world.hasResource(PhysicsWorldResource)
      ? world.getResource<PhysicsWorld>(PhysicsWorldResource)
      : undefined;
    if (physics?.retireDerivedSource) {
      for (const [entity, record] of this.activeByEntity.entries()) {
        const latestPub = physics.getDerivedPublication?.(entity);
        void physics.retireDerivedSource(latestPub ?? record.credential);
      }
    }
    this.activeByEntity.clear();
    this.lastFailureCount = 0;
  }
}

interface DiscoveredZoneEntity {
  readonly entity: number;
  readonly guid: string;
  readonly version: number;
  readonly worldMatrixM: readonly number[];
  readonly asset: WaterZoneAsset;
}

interface DiscoveredBodyEntity {
  readonly entity: number;
  readonly guid: string;
  readonly sourceAssetGuid: string;
  readonly version: number;
  readonly worldMatrixM: readonly number[];
  readonly asset: WaterBodyAsset;
}

function collectAuthoredZones(
  world: World,
  visibility: VisibilitySnapshot,
): readonly DiscoveredZoneEntity[] {
  const owner = world.assets;
  if (!owner) return Object.freeze([]);
  const query = world.query({ read: [WaterZoneInstance] });
  if (!query.ok) return Object.freeze([]);

  const records = runtimeAssets(owner);
  const byGuid = new Map<string, DiscoveredZoneEntity>();
  const duplicateGuids = new Set<string>();

  query.value.forEach((row) => {
    if (!isEntityActiveInScene(world, row.entity, visibility)) return;
    const handle = Number(row.get(WaterZoneInstance).zone);
    if (handle <= 0) return;
    const resolved = records.resolveStoredAsset<WaterZoneAsset>(handle);
    if (!resolved.ok || resolved.value.kind !== 'water-zone') return;
    const guid = readHandleGuid(owner, handle, 'water-zone');
    if (duplicateGuids.has(guid)) return;
    if (byGuid.has(guid)) {
      byGuid.delete(guid);
      duplicateGuids.add(guid);
      return;
    }
    byGuid.set(guid, {
      entity: Number(row.entity),
      guid,
      version: readHandleRevision(owner, handle),
      worldMatrixM: readEntityWorldMatrix(world, row.entity),
      asset: resolved.value,
    });
  });

  return Object.freeze([...byGuid.values()]);
}

function collectAuthoredBodies(
  world: World,
  visibility: VisibilitySnapshot,
): readonly DiscoveredBodyEntity[] {
  const owner = world.assets;
  if (!owner) return Object.freeze([]);
  const query = world.query({ read: [WaterBodyInstance] });
  if (!query.ok) return Object.freeze([]);

  const records = runtimeAssets(owner);
  const out: DiscoveredBodyEntity[] = [];
  const usedGuids = new Set<string>();

  query.value.forEach((row) => {
    if (!isEntityActiveInScene(world, row.entity, visibility)) return;
    const handle = Number(row.get(WaterBodyInstance).body);
    if (handle <= 0) return;
    const resolved = records.resolveStoredAsset<WaterBodyAsset>(handle);
    if (!resolved.ok || resolved.value.kind !== 'water-body') return;

    const entityNum = Number(row.entity);
    const sourceAssetGuid = readHandleGuid(owner, handle, 'water-body');
    const guid = usedGuids.has(sourceAssetGuid)
      ? `${sourceAssetGuid}#entity-${entityNum}`
      : sourceAssetGuid;
    usedGuids.add(guid);

    out.push({
      entity: entityNum,
      guid,
      sourceAssetGuid,
      version: readHandleRevision(owner, handle),
      worldMatrixM: readEntityWorldMatrix(world, row.entity),
      asset: resolved.value,
    });
  });

  out.sort((left, right) => left.entity - right.entity);
  return Object.freeze(out);
}

function estimateBodyFootprintXZ(body: DiscoveredBodyEntity): WaterZoneBoundsXZ {
  const { asset, worldMatrixM } = body;
  if (asset.type === 'ocean') {
    const ext = asset.oceanExtentM ?? WATER_OCEAN_DEFAULT_EXTENT_M;
    const origin = transformPoint(worldMatrixM, [0, 0, 0]);
    const hx = Math.max(1.0, Math.abs(ext[0]) * 0.5);
    const hz = Math.max(1.0, Math.abs(ext[1]) * 0.5);
    return {
      minM: [origin[0] - hx, origin[2] - hz],
      maxM: [origin[0] + hx, origin[2] + hz],
    };
  }

  const ring = asset.geometrySnapshot?.queryFootprint.outer ?? asset.queryFootprint;
  if (ring.length > 0) {
    let minX = Number.POSITIVE_INFINITY;
    let minZ = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxZ = Number.NEGATIVE_INFINITY;
    for (const pt of ring) {
      const wp = transformPoint(worldMatrixM, [pt[0], asset.baseHeightM, pt[1]]);
      if (wp[0] < minX) minX = wp[0];
      if (wp[0] > maxX) maxX = wp[0];
      if (wp[2] < minZ) minZ = wp[2];
      if (wp[2] > maxZ) maxZ = wp[2];
    }
    return { minM: [minX, minZ], maxM: [maxX, maxZ] };
  }

  const origin = transformPoint(worldMatrixM, [0, 0, 0]);
  return {
    minM: [origin[0] - 64.0, origin[2] - 64.0],
    maxM: [origin[0] + 64.0, origin[2] + 64.0],
  };
}

/**
 * Synthesizes an implicit default `WaterZone` using C++ defaults
 * (`WaterZoneActor.cpp:94-101`) whenever the scene contains QuadTree-eligible water bodies
 * without any authored `WaterZoneInstance`.
 */
function buildImplicitDefaultZone(
  bodies: readonly DiscoveredBodyEntity[],
): { readonly asset: WaterZoneAsset; readonly worldMatrixM: readonly number[] } | undefined {
  const autoZonedBodies = bodies.filter(
    (b) =>
      b.asset.type !== 'custom' &&
      b.asset.flags.affectsWaterMesh !== false &&
      b.asset.customMeshOverrideGuid === undefined &&
      (b.asset.zoneGuid === undefined || b.asset.zoneGuid.length === 0),
  );
  if (autoZonedBodies.length === 0) {
    return undefined;
  }

  let minX = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (const body of autoZonedBodies) {
    const box = estimateBodyFootprintXZ(body);
    if (box.minM[0] < minX) minX = box.minM[0];
    if (box.minM[1] < minZ) minZ = box.minM[1];
    if (box.maxM[0] > maxX) maxX = box.maxM[0];
    if (box.maxM[1] > maxZ) maxZ = box.maxM[1];
  }

  const centerX = waterGridSnapM((minX + maxX) * 0.5, WATER_DEFAULT_TILE_SIZE_M);
  const centerZ = waterGridSnapM((minZ + maxZ) * 0.5, WATER_DEFAULT_TILE_SIZE_M);
  const spanXM = Math.min(
    MAX_IMPLICIT_ZONE_SPAN_M,
    Math.max(
      DEFAULT_IMPLICIT_ZONE_SPAN_M,
      Math.ceil((maxX - minX + WATER_DEFAULT_TILE_SIZE_M * 2.0) / WATER_DEFAULT_TILE_SIZE_M) *
        WATER_DEFAULT_TILE_SIZE_M,
    ),
  );
  const spanZM = Math.min(
    MAX_IMPLICIT_ZONE_SPAN_M,
    Math.max(
      DEFAULT_IMPLICIT_ZONE_SPAN_M,
      Math.ceil((maxZ - minZ + WATER_DEFAULT_TILE_SIZE_M * 2.0) / WATER_DEFAULT_TILE_SIZE_M) *
        WATER_DEFAULT_TILE_SIZE_M,
    ),
  );

  const asset: WaterZoneAsset = Object.freeze({
    kind: 'water-zone',
    extentM: Object.freeze({ spanXM, spanZM }),
    tileSizeM: WATER_DEFAULT_TILE_SIZE_M,
    tessellationFactor: DEFAULT_ZONE_TESSELLATION_FACTOR,
    lodScale: DEFAULT_ZONE_LOD_SCALE,
    waterInfo: Object.freeze({
      resolution: Object.freeze({
        widthPx: DEFAULT_WATER_INFO_RES_PX,
        heightPx: DEFAULT_WATER_INFO_RES_PX,
      }),
      format: 'rgba16f',
      blurRadius: DEFAULT_WATER_INFO_BLUR_RADIUS,
      localTessellation: false,
      localExtentM: WATER_LOCAL_TESSELLATION_EXTENT_M,
    }),
  });

  const worldMatrixM = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, centerX, 0, centerZ, 1]);

  return { asset, worldMatrixM };
}

function computeMeshViewBoundsXZ(
  meshView: WaterDependencyMeshView,
  worldMatrixM: readonly number[],
): WaterZoneBoundsXZ | undefined {
  const { position } = meshView;
  if (position.count <= 0) return undefined;
  let minLX = Number.POSITIVE_INFINITY;
  let minLY = Number.POSITIVE_INFINITY;
  let minLZ = Number.POSITIVE_INFINITY;
  let maxLX = Number.NEGATIVE_INFINITY;
  let maxLY = Number.NEGATIVE_INFINITY;
  let maxLZ = Number.NEGATIVE_INFINITY;

  for (let v = 0; v < position.count; v += 1) {
    const base = position.offset + v * position.stride;
    const x = Number(position.data[base] ?? 0);
    const y = Number(position.data[base + 1] ?? 0);
    const z = Number(position.data[base + 2] ?? 0);
    if (x < minLX) minLX = x;
    if (y < minLY) minLY = y;
    if (z < minLZ) minLZ = z;
    if (x > maxLX) maxLX = x;
    if (y > maxLY) maxLY = y;
    if (z > maxLZ) maxLZ = z;
  }

  let minWX = Number.POSITIVE_INFINITY;
  let minWZ = Number.POSITIVE_INFINITY;
  let maxWX = Number.NEGATIVE_INFINITY;
  let maxWZ = Number.NEGATIVE_INFINITY;

  for (let mask = 0; mask < 8; mask += 1) {
    const lx = (mask & 1) === 0 ? minLX : maxLX;
    const ly = (mask & 2) === 0 ? minLY : maxLY;
    const lz = (mask & 4) === 0 ? minLZ : maxLZ;
    const wp = transformPoint(worldMatrixM, [lx, ly, lz]);
    if (wp[0] < minWX) minWX = wp[0];
    if (wp[0] > maxWX) maxWX = wp[0];
    if (wp[2] < minWZ) minWZ = wp[2];
    if (wp[2] > maxWZ) maxWZ = wp[2];
  }

  return Object.freeze({
    minM: Object.freeze<Vec2>([minWX, minWZ]),
    maxM: Object.freeze<Vec2>([maxWX, maxWZ]),
  });
}

function computeTerrainBoundsXZ(
  terrain: TerrainAsset,
  worldMatrixM: readonly number[],
): WaterZoneBoundsXZ | undefined {
  if (terrain.columns < 2 || terrain.rows < 2 || !(terrain.spacing > 0)) {
    return undefined;
  }
  const minY = Number(terrain.heightRange?.[0] ?? 0);
  const maxY = Number(terrain.heightRange?.[1] ?? 0);
  const maxLX = (terrain.columns - 1) * terrain.spacing;
  const maxLZ = (terrain.rows - 1) * terrain.spacing;

  let minWX = Number.POSITIVE_INFINITY;
  let minWZ = Number.POSITIVE_INFINITY;
  let maxWX = Number.NEGATIVE_INFINITY;
  let maxWZ = Number.NEGATIVE_INFINITY;

  for (let mask = 0; mask < 8; mask += 1) {
    const lx = (mask & 1) === 0 ? 0 : maxLX;
    const ly = (mask & 2) === 0 ? minY : maxY;
    const lz = (mask & 4) === 0 ? 0 : maxLZ;
    const wp = transformPoint(worldMatrixM, [lx, ly, lz]);
    if (wp[0] < minWX) minWX = wp[0];
    if (wp[0] > maxWX) maxWX = wp[0];
    if (wp[2] < minWZ) minWZ = wp[2];
    if (wp[2] > maxWZ) maxWZ = wp[2];
  }

  return Object.freeze({
    minM: Object.freeze<Vec2>([minWX, minWZ]),
    maxM: Object.freeze<Vec2>([maxWX, maxWZ]),
  });
}

interface CollectedGroundProvider {
  readonly zoneOverride: string | undefined;
  readonly input: WaterZoneTerrainProviderInput;
}

function expandProviderSubtreeEntities(
  world: World,
  rootEntity: EntityHandle,
  outEntities: EntityHandle[],
  visited: Set<number>,
  depth = 0,
): void {
  if (depth > MAX_HIERARCHY_DEPTH || !isEntityAlive(world, rootEntity)) return;
  const id = Number(rootEntity);
  if (visited.has(id)) return;
  visited.add(id);
  outEntities.push(rootEntity);

  if (!world.hasComponent(rootEntity, Children)) return;
  const childrenRead = world.get(rootEntity, Children);
  if (!childrenRead.ok) return;
  const list = childrenRead.value.entities;
  for (let idx = 0; idx < list.length; idx += 1) {
    const childRaw = Number(list[idx] ?? ENTITY_NULL_RAW);
    if (isValidRawEntityNumber(childRaw)) {
      expandProviderSubtreeEntities(
        world,
        childRaw as EntityHandle,
        outEntities,
        visited,
        depth + 1,
      );
    }
  }
}

/**
 * 1:1 `WaterTerrainProvider::GetTerrainPrimitives` (`WaterTerrainComponent.cpp:12-44`) +
 * `WaterZone::bAutoIncludeLandscapesAsTerrain = true` (`WaterZoneActor.cpp:724-750`).
 * Recursively traverses `ChildOf` / `Children` subtrees under every `WaterTerrainProvider`.
 */
function collectSceneGroundProviders(
  world: World,
  visibility: VisibilitySnapshot,
): readonly CollectedGroundProvider[] {
  const owner = world.assets;
  if (!owner) return Object.freeze([]);
  const records = runtimeAssets(owner);
  const collected: CollectedGroundProvider[] = [];
  const seenKeys = new Set<string>();

  const admitTerrainHandle = (
    entityNum: number,
    handle: number,
    worldMatrixM: readonly number[],
    zoneOverride: string | undefined,
  ) => {
    if (handle <= 0) return;
    const res = records.resolveStoredAsset<TerrainAsset>(handle);
    if (!res.ok || res.value.kind !== 'terrain') return;
    const boundsXZ = computeTerrainBoundsXZ(res.value, worldMatrixM);
    if (!boundsXZ) return;
    const terrainGuid = readHandleGuid(owner, handle, 'terrain');
    const dedup = `terrain:${entityNum}:${terrainGuid}:${zoneOverride ?? '*'}`;
    if (seenKeys.has(dedup)) return;
    seenKeys.add(dedup);
    collected.push({
      zoneOverride,
      input: Object.freeze({
        entity: entityNum,
        terrainGuid,
        terrainVersion: readHandleRevision(owner, handle),
        worldMatrixM,
        boundsXZ,
        terrainAsset: res.value,
        sourceKind: 'terrain' as const,
      }),
    });
  };

  const admitMeshHandle = (
    entityNum: number,
    handle: number,
    worldMatrixM: readonly number[],
    zoneOverride: string | undefined,
  ) => {
    if (handle <= 0) return;
    const res = records.resolveStoredAsset<MeshAsset>(handle);
    if (!res.ok || res.value.kind !== 'mesh') return;
    const view = waterDependencyMeshView(res.value);
    if (!view) return;
    const boundsXZ = computeMeshViewBoundsXZ(view, worldMatrixM);
    if (!boundsXZ) return;
    const meshGuid = readHandleGuid(owner, handle, 'mesh');
    const dedup = `mesh:${entityNum}:${meshGuid}:${zoneOverride ?? '*'}`;
    if (seenKeys.has(dedup)) return;
    seenKeys.add(dedup);
    collected.push({
      zoneOverride,
      input: Object.freeze({
        entity: entityNum,
        terrainGuid: meshGuid,
        terrainVersion: readHandleRevision(owner, handle),
        worldMatrixM,
        boundsXZ,
        sourceKind: 'mesh' as const,
      }),
    });
  };

  const meshFilterComp =
    (world.components.resolve('MeshFilter') as Component | undefined) ?? MeshFilter;
  const terrainComp =
    (world.components.resolve('Terrain') as typeof Terrain | undefined) ?? Terrain;

  const providerQuery = world.query({ read: [WaterTerrainProvider] });
  if (providerQuery.ok) {
    providerQuery.value.forEach((row) => {
      if (!isEntityActiveInScene(world, row.entity, visibility)) return;
      const val = row.get(WaterTerrainProvider);
      const rawOverride = String(val.waterZoneOverride ?? '').trim();
      const zoneOverride = rawOverride.length > 0 ? rawOverride : undefined;

      const directTerrainHandle = Number(val.terrain ?? 0);
      if (directTerrainHandle > 0) {
        admitTerrainHandle(
          Number(row.entity),
          directTerrainHandle,
          readEntityWorldMatrix(world, row.entity),
          zoneOverride,
        );
      }

      const subtree: EntityHandle[] = [];
      expandProviderSubtreeEntities(world, row.entity, subtree, new Set<number>());
      for (const member of subtree) {
        if (!isEntityActiveInScene(world, member, visibility)) continue;
        const memberNum = Number(member);
        const memberMatrix = readEntityWorldMatrix(world, member);

        if (world.hasComponent(member, terrainComp)) {
          const trRead = world.get(member, terrainComp);
          if (trRead.ok) {
            admitTerrainHandle(
              memberNum,
              Number((trRead.value as { readonly asset?: unknown }).asset ?? 0),
              memberMatrix,
              zoneOverride,
            );
          }
        }
        if (world.hasComponent(member, meshFilterComp)) {
          const mfRead = world.get(member, meshFilterComp);
          if (mfRead.ok) {
            admitMeshHandle(
              memberNum,
              Number((mfRead.value as { readonly assetHandle?: unknown }).assetHandle ?? 0),
              memberMatrix,
              zoneOverride,
            );
          }
        }
      }
    });
  }

  //  WaterZone::bAutoIncludeLandscapesAsTerrain = true (WaterZoneActor.cpp:724-750).
  const autoTerrainQuery = world.query({ read: [terrainComp] });
  if (autoTerrainQuery.ok) {
    autoTerrainQuery.value.forEach((row) => {
      if (!isEntityActiveInScene(world, row.entity, visibility)) return;
      const trRead = world.get(row.entity, terrainComp);
      if (!trRead.ok) return;
      const handle = Number((trRead.value as { readonly asset?: unknown }).asset ?? 0);
      admitTerrainHandle(
        Number(row.entity),
        handle,
        readEntityWorldMatrix(world, row.entity),
        undefined,
      );
    });
  }

  return Object.freeze(collected);
}

function collectSceneExclusionVolumes(
  world: World,
  visibility: VisibilitySnapshot,
): readonly WaterExclusionVolumeRecord[] {
  const query = world.query({ read: [WaterExclusionVolume] });
  if (!query.ok) return Object.freeze([]);

  const out: WaterExclusionVolumeRecord[] = [];
  query.value.forEach((row) => {
    if (!isEntityActiveInScene(world, row.entity, visibility)) return;
    const data = row.get(WaterExclusionVolume);
    const modeNum = Number(data.mode);
    const mode =
      modeNum === WaterExclusionMode.addListedBodiesToExclusion
        ? 'addListedBodiesToExclusion'
        : 'removeListedBodiesFromExclusion';
    const cx = Number(data.centerM[0] ?? 0);
    const cy = Number(data.centerM[1] ?? 0);
    const cz = Number(data.centerM[2] ?? 0);
    const hx = Math.max(0, Math.abs(Number(data.halfExtentsM[0] ?? 1)));
    const hy = Math.max(0, Math.abs(Number(data.halfExtentsM[1] ?? 1)));
    const hz = Math.max(0, Math.abs(Number(data.halfExtentsM[2] ?? 1)));

    const listedEntities: number[] = [];
    for (let idx = 0; idx < data.waterBodies.length; idx += 1) {
      const target = Number(data.waterBodies[idx] ?? ENTITY_NULL_RAW);
      if (isValidRawEntityNumber(target)) {
        listedEntities.push(target);
      }
    }

    out.push(
      Object.freeze({
        entity: Number(row.entity),
        mode,
        waterBodies: Object.freeze(listedEntities),
        centerM: Object.freeze<Vec3>([
          Number.isFinite(cx) ? cx : 0,
          Number.isFinite(cy) ? cy : 0,
          Number.isFinite(cz) ? cz : 0,
        ]),
        halfExtentsM: Object.freeze<Vec3>([
          Number.isFinite(hx) ? hx : 1,
          Number.isFinite(hy) ? hy : 1,
          Number.isFinite(hz) ? hz : 1,
        ]),
        worldMatrixM: readEntityWorldMatrix(world, row.entity),
      }),
    );
  });

  out.sort((left, right) => left.entity - right.entity);
  return Object.freeze(out);
}

function collectBodyDependencies(
  pool: WaterAsyncDependencyPool,
  owner: AssetReferenceOwner | undefined,
  body: DiscoveredBodyEntity,
  failuresOut: WaterSceneDependencyFailure[],
  counter: { pending: number },
): readonly WaterDependencySnapshot[] {
  const deps: WaterDependencySnapshot[] = [];
  for (const ref of waterBodyReferences(body.asset, 'scene')) {
    if (body.asset.flags.affectsWaterMesh && ref.field.startsWith('riverSegmentMeshGuids')) {
      continue;
    }
    const snap = pool.resolveDependency(owner, ref.guid, ref.kind, ref.field);
    deps.push(snap);
    if (snap.status === 'pending') {
      counter.pending += 1;
    } else if (snap.status === 'failed') {
      failuresOut.push(
        Object.freeze({
          ownerGuid: body.guid,
          ownerKind: 'water-body',
          entity: body.entity,
          dependencyGuid: ref.guid,
          expectedKind: ref.kind,
          field: ref.field,
          failure: snap.failure,
        }),
      );
    }
  }
  return Object.freeze(deps);
}

function resolveSceneCameraNearCornerDistanceM(camData: Record<string, unknown>): number {
  const isOrtho = camData.projection === 1 || camData.projection === 'orthographic';
  if (isOrtho) {
    const left = Number.isFinite(Number(camData.left)) ? Number(camData.left) : -1;
    const rawRight = Number(camData.right);
    const right = Number.isFinite(rawRight) && rawRight > left ? rawRight : left + 2;
    const bottom = Number.isFinite(Number(camData.bottom)) ? Number(camData.bottom) : -1;
    const rawTop = Number(camData.top);
    const top = Number.isFinite(rawTop) && rawTop > bottom ? rawTop : bottom + 2;
    return Math.hypot(
      Math.max(Math.abs(left), Math.abs(right)),
      Math.max(Math.abs(bottom), Math.abs(top)),
    );
  }
  const nearM = Math.max(1e-4, Number(camData.near ?? 0.1));
  const fovRad = Number(camData.fov ?? Math.PI / 3);
  const aspect = Math.max(0.1, Number(camData.aspect ?? 1.777));
  if (Number.isFinite(nearM) && Number.isFinite(fovRad) && fovRad > 0 && fovRad < Math.PI) {
    const halfH = nearM * Math.tan(fovRad * 0.5);
    const halfW = halfH * aspect;
    return Math.hypot(halfW, halfH);
  }
  return DEFAULT_NEAR_PLANE_CORNER_DISTANCE_M;
}

function evaluateAuthoritativePrimaryCameraView(
  world: World,
  water: WaterSystem,
  visibility: VisibilitySnapshot,
  traceGeneration: number,
): void {
  const camComp = (world.components.resolve('Camera') as typeof Camera | undefined) ?? Camera;
  const query = world.query({ read: [camComp] });
  if (!query.ok) return;

  let primaryCamEntity: EntityHandle | undefined;
  let nearPlaneCornerDistanceM = DEFAULT_NEAR_PLANE_CORNER_DISTANCE_M;

  query.value.forEach((row) => {
    if (primaryCamEntity !== undefined) return;
    if (!isEntityActiveInScene(world, row.entity, visibility)) return;
    primaryCamEntity = row.entity;

    nearPlaneCornerDistanceM = resolveSceneCameraNearCornerDistanceM(
      row.get(camComp) as Record<string, unknown>,
    );
  });

  if (primaryCamEntity === undefined) return;
  const camMatrix = readEntityWorldMatrix(world, primaryCamEntity);
  const positionM: Vec3 = [
    Number(camMatrix[12] ?? 0),
    Number(camMatrix[13] ?? 0),
    Number(camMatrix[14] ?? 0),
  ];

  water.updateViewState({
    viewId: 'main',
    viewKind: 'primary',
    traceGeneration,
    positionM,
    timeSeconds: water.getWaterTimeSeconds(),
    nearPlaneCornerDistanceM,
    postProcessEnabled: true,
  });
}

interface MountedWaterSceneRuntime {
  readonly world: World;
  readonly isReplicaWorld: boolean;
  readonly water: WaterSystem;
  readonly dependencyPool: WaterAsyncDependencyPool;
  readonly collisionCoordinator: WaterCollisionCoordinator;
  readonly outputGenerationByBodyEntity: Map<number, number>;
  traceGeneration: number;
  disposed: boolean;
  enqueueFluidSplashEvent(event: WaterSplashWakeEvent): void;
  prepareCollisionHosts(): void;
  reconcileUpdate(): void;
  reconcileFixedCollisions(): void;
  dispose(): void;
}

function readWorldDeltaSeconds(world: World): number {
  if (!world.hasResource(Time)) return 0.0;
  const timeRes = world.getResource(Time) as {
    readonly dt?: unknown;
    readonly delta?: unknown;
    readonly elapsed?: unknown;
  };
  const dt = Number(timeRes.dt ?? timeRes.delta ?? 0.0);
  return Number.isFinite(dt) && dt > 0.0 ? dt : 0.0;
}

function readFixedElapsedSeconds(world: World): number {
  if (world.hasResource(Time)) {
    const elapsed = Number(world.getResource(Time).elapsed);
    if (Number.isFinite(elapsed)) return elapsed;
  }
  if (world.hasResource(FixedTime)) {
    const fixed = world.getResource(FixedTime) as { readonly elapsed?: unknown };
    const elapsed = Number(fixed.elapsed ?? 0.0);
    if (Number.isFinite(elapsed)) return elapsed;
  }
  return 0.0;
}

interface ActiveFluidSimTarget {
  readonly simEntity: EntityHandle;
  readonly bodyEntityNum: number | undefined;
  readonly enabled: boolean;
}

function collectActiveFluidSimTargets(
  world: World,
  visibility: VisibilitySnapshot,
): ActiveFluidSimTarget[] {
  const simQuery = world.query({ read: [WaterFluidSimulation] });
  if (!simQuery.ok) return [];
  const spans = simQuery.value.spans();
  if (!spans.ok) return [];

  const simTargets: ActiveFluidSimTarget[] = [];
  for (const span of spans.value) {
    const col = span.get(WaterFluidSimulation);
    for (let idx = 0; idx < span.length; idx += 1) {
      const simEntity = span.entities[idx] as EntityHandle | undefined;
      if (simEntity === undefined || !isEntityActiveInScene(world, simEntity, visibility)) {
        continue;
      }
      const rawBody = Number(col.body[idx] ?? ENTITY_NULL_RAW);
      simTargets.push({
        simEntity,
        bodyEntityNum: isValidRawEntityNumber(rawBody) ? rawBody : undefined,
        enabled: col.enabled[idx] !== 0,
      });
    }
  }
  return simTargets;
}

function ensureFluidImpulseStreamComponents(
  world: World,
  simTargets: readonly ActiveFluidSimTarget[],
): void {
  // Ensure every active WaterFluidSimulation owns a WaterFluidImpulseStream outside QuerySpan iteration.
  for (const target of simTargets) {
    if (!world.hasComponent(target.simEntity, WaterFluidImpulseStream)) {
      world
        .addComponent(target.simEntity, {
          component: WaterFluidImpulseStream,
          data: {
            sequence: 0,
            rows: new Float32Array(0),
          },
        })
        .unwrap();
    }
  }
}

function buildSplashStreamImpact(
  evt: WaterSplashWakeEvent,
): ShallowWaterStreamImpactInput | undefined {
  if (!evt.waterBodyGuid || evt.contact.kind !== 'water-plane-intersection') return undefined;
  const contact = evt.contact;
  const vx = Number(contact.relativeVelocityMps[0] ?? 0);
  const vy = Number(contact.relativeVelocityMps[1] ?? 0);
  const vz = Number(contact.relativeVelocityMps[2] ?? 0);
  const relSpeed = Math.hypot(vx, vy, vz);
  if (!Number.isFinite(relSpeed) || relSpeed < 0.15) return undefined;
  return {
    positionM: {
      x: Number(contact.positionM[0] ?? 0),
      y: Number(contact.positionM[1] ?? 0),
      z: Number(contact.positionM[2] ?? 0),
    },
    velocityMps: { x: vx, y: vy, z: vz },
    radiusM: Math.max(0.15, Number(contact.radiusM ?? 0.25)),
    lifetimeSeconds: SHALLOW_WATER_DEFAULT_IMPACT_TRACKER_ACTIVE_FOR_SECONDS,
    kind: 'splash',
    startOffsetSeconds: 0,
  };
}

function collectSplashStreamImpacts(splashEvents: readonly WaterSplashWakeEvent[]): {
  readonly allImpacts: ShallowWaterStreamImpactInput[];
  readonly impactsByBodyGuid: Map<string, ShallowWaterStreamImpactInput[]>;
} {
  const impactsByBodyGuid = new Map<string, ShallowWaterStreamImpactInput[]>();
  const allImpacts: ShallowWaterStreamImpactInput[] = [];
  for (const evt of splashEvents) {
    const impact = buildSplashStreamImpact(evt);
    if (impact === undefined) continue;
    allImpacts.push(impact);
    if (evt.waterBodyGuid === undefined) continue;
    const list = impactsByBodyGuid.get(evt.waterBodyGuid);
    if (list) list.push(impact);
    else impactsByBodyGuid.set(evt.waterBodyGuid, [impact]);
  }
  return { allImpacts, impactsByBodyGuid };
}

function resolveFluidSimTargetImpacts(
  target: ActiveFluidSimTarget,
  simTargetCount: number,
  water: WaterSystem,
  impactsByBodyGuid: ReadonlyMap<string, readonly ShallowWaterStreamImpactInput[]>,
  allImpacts: readonly ShallowWaterStreamImpactInput[],
): readonly ShallowWaterStreamImpactInput[] | undefined {
  if (target.bodyEntityNum !== undefined) {
    const snap = water.snapshotByEntity(target.bodyEntityNum);
    if (snap !== undefined) {
      return impactsByBodyGuid.get(snap.guid) ?? impactsByBodyGuid.get(snap.sourceAssetGuid);
    }
    return impactsByBodyGuid.get(`scene-entity:${target.bodyEntityNum}`);
  }
  const sameEntityNum = Number(target.simEntity);
  const sameEntitySnap = water.snapshotByEntity(sameEntityNum);
  if (sameEntitySnap !== undefined) {
    return (
      impactsByBodyGuid.get(sameEntitySnap.guid) ??
      impactsByBodyGuid.get(sameEntitySnap.sourceAssetGuid)
    );
  }
  return (
    impactsByBodyGuid.get(`scene-entity:${sameEntityNum}`) ??
    (simTargetCount === 1 ? allImpacts : undefined)
  );
}

function publishWaterFluidImpulseStreams(
  world: World,
  water: WaterSystem,
  visibility: VisibilitySnapshot,
  splashEvents: readonly WaterSplashWakeEvent[],
): void {
  const simTargets = collectActiveFluidSimTargets(world, visibility);
  if (simTargets.length === 0) return;

  ensureFluidImpulseStreamComponents(world, simTargets);
  if (splashEvents.length === 0) return;

  const { allImpacts, impactsByBodyGuid } = collectSplashStreamImpacts(splashEvents);
  if (allImpacts.length === 0) return;

  for (const target of simTargets) {
    if (!target.enabled) continue;
    const matched = resolveFluidSimTargetImpacts(
      target,
      simTargets.length,
      water,
      impactsByBodyGuid,
      allImpacts,
    );
    if (!matched || matched.length === 0) continue;

    const existing = world.get(target.simEntity, WaterFluidImpulseStream);
    const currentSeq = existing.ok ? Number(existing.value.sequence) >>> 0 : 0;
    const currentRows = existing.ok ? existing.value.rows : new Float32Array(0);
    const nextRows = appendImpulseRows(currentRows, matched);
    world
      .set(target.simEntity, WaterFluidImpulseStream, {
        sequence: (currentSeq + matched.length) >>> 0,
        rows: new Float32Array(nextRows),
      })
      .unwrap();
  }
}

function mountWaterSceneCore(
  world: World,
  options: {
    readonly isReplicaWorld: boolean;
    readonly explicitAssets?: AssetRegistry | undefined;
    readonly publishFluidImpulses?: boolean | undefined;
  },
): MountedWaterSceneRuntime {
  const getAssetOwner = (): AssetReferenceOwner | undefined =>
    options.explicitAssets ?? world.assets;

  const dependencyPool = new WaterAsyncDependencyPool();
  const collisionCoordinator = new WaterCollisionCoordinator();
  const outputGenerationByBodyEntity = new Map<number, number>();
  const queuedFluidSplashEvents: WaterSplashWakeEvent[] = [];
  const queuedFluidSplashSet = new Set<WaterSplashWakeEvent>();
  let lastPublishedSplashEventsRef: readonly WaterSplashWakeEvent[] | undefined;

  const water = new WaterSystem({
    isGameWorld: true,
    dependencyResolver: (guid, kind, field) =>
      dependencyPool.resolveDependency(getAssetOwner(), guid, kind, field),
    materialReferenceResolver: (slot, guid) =>
      registryWaterMaterialReference(getAssetOwner(), slot, guid),
  });

  const disposeComponents = registerWaterSceneComponents(world);
  world.insertResource(WATER_SYSTEM_RESOURCE, water);
  world.insertResource(WATER_SCENE_STATUS_RESOURCE, EMPTY_WATER_SCENE_STATUS);
  world.insertResource(WaterInfoOutputGenerations, (bodyEntity: number) =>
    outputGenerationByBodyEntity.get(bodyEntity),
  );

  const syncZonesPhase = (
    authoredZones: readonly DiscoveredZoneEntity[],
    authoredBodies: readonly DiscoveredBodyEntity[],
    owner: AssetReferenceOwner | undefined,
    includeAsyncDependencies: boolean,
    failures: WaterSceneDependencyFailure[],
    pendingCounter: { pending: number },
    pendingZoneGuids: Set<string>,
  ): boolean => {
    const activeZoneGuids = new Set<string>();
    let implicitZoneActive = false;

    if (authoredZones.length > 0) {
      for (const zone of authoredZones) {
        activeZoneGuids.add(zone.guid);
        if (includeAsyncDependencies && zone.asset.farMaterialGuid) {
          const farSnap = dependencyPool.resolveDependency(
            owner,
            zone.asset.farMaterialGuid,
            'material',
            'farMaterialGuid',
          );
          if (farSnap.status === 'pending') {
            pendingCounter.pending += 1;
            pendingZoneGuids.add(zone.guid);
          } else if (farSnap.status === 'failed') {
            failures.push(
              Object.freeze({
                ownerGuid: zone.guid,
                ownerKind: 'water-zone',
                entity: zone.entity,
                dependencyGuid: zone.asset.farMaterialGuid,
                expectedKind: 'material',
                field: 'farMaterialGuid',
                failure: farSnap.failure,
              }),
            );
          }
        }
        water.upsertZone({
          guid: zone.guid,
          entity: zone.entity,
          sourceVersion: zone.version,
          worldMatrixM: zone.worldMatrixM,
          asset: zone.asset,
        });
      }
    } else {
      const implicit = buildImplicitDefaultZone(authoredBodies);
      if (implicit !== undefined) {
        implicitZoneActive = true;
        activeZoneGuids.add(IMPLICIT_DEFAULT_WATER_ZONE_GUID);
        water.upsertZone({
          guid: IMPLICIT_DEFAULT_WATER_ZONE_GUID,
          sourceVersion: 1,
          worldMatrixM: implicit.worldMatrixM,
          asset: implicit.asset,
        });
      }
    }

    for (const existingZone of water.zoneSnapshots()) {
      if (!activeZoneGuids.has(existingZone.guid)) {
        water.removeZone(existingZone.guid);
      }
    }
    return implicitZoneActive;
  };

  const syncGroundPhase = (visibility: VisibilitySnapshot): number => {
    const allGroundProviders = collectSceneGroundProviders(world, visibility);
    for (const zoneSnap of water.zoneSnapshots()) {
      const zoneBounds = zoneSnap.boundsXZ;
      const matching: WaterZoneTerrainProviderInput[] = [];
      for (const entry of allGroundProviders) {
        if (entry.zoneOverride !== undefined && entry.zoneOverride !== zoneSnap.guid) {
          continue;
        }
        if (
          zoneBounds !== undefined &&
          !doWaterBoundsIntersectXZ(entry.input.boundsXZ, zoneBounds)
        ) {
          continue;
        }
        matching.push(entry.input);
      }
      water.setZoneGroundProviders(zoneSnap.guid, matching);
    }
    return allGroundProviders.length;
  };

  const syncBodiesPhase = (
    authoredBodies: readonly DiscoveredBodyEntity[],
    owner: AssetReferenceOwner | undefined,
    includeAsyncDependencies: boolean,
    failures: WaterSceneDependencyFailure[],
    pendingCounter: { pending: number },
    pendingZoneGuids: Set<string>,
  ): void => {
    const activeBodyGuids = new Set<string>();
    outputGenerationByBodyEntity.clear();

    for (const body of authoredBodies) {
      activeBodyGuids.add(body.guid);
      const waveSetRev = dependencyPool.readDependencyRevision(
        owner,
        body.asset.waveSetGuid,
        'water-wave-set',
      );
      const sourceVersion: string | number =
        waveSetRev !== undefined && waveSetRev > 1
          ? `${body.version}:ws${waveSetRev}`
          : body.version;
      const existingSnap = water.snapshot(body.guid);
      const sourceRevChanged =
        existingSnap !== undefined && existingSnap.sourceVersion !== String(sourceVersion);
      const dependencies =
        includeAsyncDependencies || sourceRevChanged
          ? collectBodyDependencies(dependencyPool, owner, body, failures, pendingCounter)
          : (existingSnap?.dependencies ?? Object.freeze([]));

      const mounted = water.upsertBody({
        guid: body.guid,
        sourceAssetGuid: body.sourceAssetGuid,
        instanceEntity: body.entity,
        worldMatrixM: body.worldMatrixM,
        sourceVersion,
        asset: body.asset,
        dependencies,
      });

      const hasPendingDep = dependencies.some((dep) => dep.status === 'pending');
      if (hasPendingDep && mounted.binding.kind === 'bound') {
        pendingZoneGuids.add(mounted.binding.zoneGuid);
      }
      if (includeAsyncDependencies && !hasPendingDep) {
        water.acknowledgeBodyDirty(mounted.guid);
      }

      if (
        mounted.binding.kind === 'bound' &&
        mounted.asset.type !== 'custom' &&
        mounted.asset.flags.affectsWaterInfo &&
        mounted.asset.flags.affectsWaterMesh
      ) {
        const zoneSnap = water.zoneSnapshot(mounted.binding.zoneGuid);
        outputGenerationByBodyEntity.set(
          body.entity,
          zoneSnap?.waterInfoGeneration ?? zoneSnap?.generation ?? 1,
        );
      }
    }

    for (const existingBody of water.snapshots()) {
      if (!activeBodyGuids.has(existingBody.guid)) {
        water.unmountBody(existingBody.guid);
      }
    }
  };

  const syncSceneGraphToWaterSystem = (
    includeAsyncDependencies: boolean,
  ): {
    readonly implicitZoneActive: boolean;
    readonly groundProviderCount: number;
    readonly pendingCount: number;
    readonly failures: readonly WaterSceneDependencyFailure[];
  } => {
    const visibility = resolveVisibility(world);
    const owner = getAssetOwner();
    const failures: WaterSceneDependencyFailure[] = [];
    const pendingCounter = { pending: 0 };

    if (includeAsyncDependencies) {
      dependencyPool.beginPass();
    }

    const pendingZoneGuids = new Set<string>();
    const authoredZones = collectAuthoredZones(world, visibility);
    const authoredBodies = collectAuthoredBodies(world, visibility);
    const implicitZoneActive = syncZonesPhase(
      authoredZones,
      authoredBodies,
      owner,
      includeAsyncDependencies,
      failures,
      pendingCounter,
      pendingZoneGuids,
    );
    const groundProviderCount = syncGroundPhase(visibility);
    syncBodiesPhase(
      authoredBodies,
      owner,
      includeAsyncDependencies,
      failures,
      pendingCounter,
      pendingZoneGuids,
    );
    water.setExclusionVolumes(collectSceneExclusionVolumes(world, visibility));

    if (includeAsyncDependencies) {
      for (const zoneSnap of water.zoneSnapshots()) {
        if (
          !pendingZoneGuids.has(zoneSnap.guid) &&
          water.zoneGroundQuerySnapshot(zoneSnap.guid)?.pending !== true
        ) {
          water.acknowledgeZoneRebuild(zoneSnap.guid);
        }
      }
      dependencyPool.endPass(owner);
    }

    return {
      implicitZoneActive,
      groundProviderCount,
      pendingCount: pendingCounter.pending,
      failures: Object.freeze(failures),
    };
  };

  const runtime: MountedWaterSceneRuntime = {
    world,
    isReplicaWorld: options.isReplicaWorld,
    water,
    dependencyPool,
    collisionCoordinator,
    outputGenerationByBodyEntity,
    traceGeneration: 0,
    disposed: false,

    enqueueFluidSplashEvent(event: WaterSplashWakeEvent): void {
      if (this.disposed || !options.publishFluidImpulses) return;
      if (!queuedFluidSplashSet.has(event)) {
        queuedFluidSplashSet.add(event);
        queuedFluidSplashEvents.push(event);
      }
    },

    prepareCollisionHosts(): void {
      if (this.disposed || this.isReplicaWorld || fixedStepIsDeferred(world)) {
        return;
      }
      ensureWaterCollisionHostRigidBodies(world);
    },

    reconcileFixedCollisions(): void {
      if (this.disposed || this.isReplicaWorld || fixedStepIsDeferred(world)) {
        return;
      }
      water.setFixedStepTimeSeconds(readFixedElapsedSeconds(world));
      syncSceneGraphToWaterSystem(false);
      collisionCoordinator.reconcile(world, water);
    },

    reconcileUpdate(): void {
      if (this.disposed) return;

      const deltaSeconds = readWorldDeltaSeconds(world);
      if (world.hasResource(Time)) {
        const elapsed = Number(world.getResource(Time).elapsed);
        if (Number.isFinite(elapsed)) {
          water.setSmoothedWorldTimeSeconds(elapsed);
        }
      }

      const syncSummary = syncSceneGraphToWaterSystem(true);

      if (!this.isReplicaWorld) {
        ensureWaterCollisionHostRigidBodies(world);
        const visibility = resolveVisibility(world);
        this.traceGeneration += 1;
        evaluateAuthoritativePrimaryCameraView(world, water, visibility, this.traceGeneration);
        syncWaterShallowColliderReplication(world);
        syncWaterOceanFftStateReplication(world, true);
        syncWaterShallowWaterSettingsReplication(world, true);
        if (options.publishFluidImpulses) {
          markWorldPublishesBuoyancyImpulses(world);
          if (world.hasResource(WATER_BUOYANCY_RESOURCE)) {
            const buoyancy = world.getResource<WaterBuoyancyState>(WATER_BUOYANCY_RESOURCE);
            if (buoyancy.splashWakeEvents !== lastPublishedSplashEventsRef) {
              lastPublishedSplashEventsRef = buoyancy.splashWakeEvents;
              for (const evt of buoyancy.splashWakeEvents) {
                if (!queuedFluidSplashSet.has(evt)) {
                  queuedFluidSplashSet.add(evt);
                  queuedFluidSplashEvents.push(evt);
                }
              }
            }
          }
          const drainedSplashEvents =
            queuedFluidSplashEvents.length > 0 ? queuedFluidSplashEvents.splice(0) : [];
          queuedFluidSplashSet.clear();
          publishWaterFluidImpulseStreams(world, water, visibility, drainedSplashEvents);
        }
      }

      water.tick(deltaSeconds);

      const status: WaterSceneStatus = Object.freeze({
        sceneGeneration: water.sceneGeneration,
        activeZoneCount: water.numWaterZones,
        implicitZoneActive: syncSummary.implicitZoneActive,
        activeBodyCount: water.numWaterBodies,
        activeExclusionCount: water.exclusionVolumes().length,
        activeTerrainProviderCount: syncSummary.groundProviderCount,
        pendingDependencyCount: syncSummary.pendingCount,
        dependencyFailures: syncSummary.failures,
        collisionPublishedBodyCount: collisionCoordinator.publishedCount,
        collisionFailureCount: collisionCoordinator.failureCount,
      });
      world.insertResource(WATER_SCENE_STATUS_RESOURCE, status);
    },

    dispose(): void {
      if (this.disposed) return;
      this.disposed = true;

      const owner = getAssetOwner();
      dependencyPool.dispose(owner);
      collisionCoordinator.dispose(world);
      outputGenerationByBodyEntity.clear();
      water.clear();

      if (world.hasResource(WaterInfoOutputGenerations)) {
        world.removeResource(WaterInfoOutputGenerations);
      }
      if (world.hasResource(WATER_SCENE_STATUS_RESOURCE)) {
        world.removeResource(WATER_SCENE_STATUS_RESOURCE);
      }
      if (world.hasResource(WATER_SYSTEM_RESOURCE)) {
        world.removeResource(WATER_SYSTEM_RESOURCE);
      }
      disposeComponents();
    },
  };

  return runtime;
}

function leaseWaterAssetDecoders(assets: AssetRegistry | undefined): () => void {
  registerWaterAssetExtensions();
  if (!assets) {
    return () => {};
  }
  const leases: { dispose(): void }[] = [];
  type InstallDecoderArgs = Parameters<AssetRegistry['installDecoder']>;
  for (const contribution of waterAssetDecoderContributions) {
    try {
      leases.push(
        assets.installDecoder(
          contribution.kind as InstallDecoderArgs[0],
          contribution.decoder as InstallDecoderArgs[1],
        ),
      );
    } catch {
      // Decoder may already be pre-installed by explicit realm bootstrap.
    }
  }
  return () => {
    for (let idx = leases.length - 1; idx >= 0; idx -= 1) {
      leases[idx]?.dispose();
    }
  };
}

/**
 * Installs Water ECS systems onto an authoritative `World`:
 * 1. `FixedUpdate`: `waterSceneCollisionReconcile` (`after: [PhysicsSync], before: [WaterBuoyancy, PhysicsSimulation]`)
 * 2. `FixedUpdate`: `waterBuoyancy` & `waterBuoyancyCompletion` (`S2B`)
 * 3. `Update`: `waterSceneReconcile` (`after: [PropagateTransforms]`)
 */
export function waterScenePlugin(options: WaterScenePluginOptions = {}): Plugin {
  return definePlugin(
    {
      id: 'forgeax:water-scene',
      displayName: 'Water Scene',
      realm: 'world',
      origin: 'engine',
      summary: 'Mounts water bodies, zones, buoyancy, and fluid reconciliation onto a World.',
    },
    {
      name: 'water-scene',
      inject: ['world'],
      apply(ctx) {
        registerWaterRenderWorldPublication();
        const world = ctx.world;
        const explicitAssets = ctx.get('assets', false) as AssetRegistry | undefined;
        const disposeDecoders = leaseWaterAssetDecoders(explicitAssets);
        const runtime = mountWaterSceneCore(world, {
          isReplicaWorld: false,
          explicitAssets,
          publishFluidImpulses: options.fluidImpulses === 'publish',
        });

        const collisionHostPrepSystem = defineSystem({
          name: 'waterSceneCollisionHostPrep',
          before: [PropagateTransformsFixed, PhysicsSync],
          queries: [],
          fn: () => runtime.prepareCollisionHosts(),
        });

        const collisionSystem = defineSystem({
          name: 'waterSceneCollisionReconcile',
          sets: [WaterSceneCollisionReconcile],
          after: [PhysicsSync],
          before: [WaterBuoyancy, PhysicsSimulation],
          queries: [],
          fn: () => runtime.reconcileFixedCollisions(),
        });

        const sceneReconcileSystem = defineSystem({
          name: 'waterSceneReconcile',
          sets: [WaterSceneReconcile],
          after: [PropagateTransforms],
          queries: [],
          fn: () => runtime.reconcileUpdate(),
        });

        world.addSystem(FixedUpdate, collisionHostPrepSystem).unwrap();
        world.addSystem(FixedUpdate, collisionSystem).unwrap();
        world.addSystem(Update, sceneReconcileSystem).unwrap();
        const disposeBuoyancy = installWaterBuoyancy(world, runtime.water, (entity) =>
          runtime.water.snapshotByEntity(entity),
        );
        const disposeBuoyancySplashSub =
          options.fluidImpulses === 'publish'
            ? subscribeWaterBuoyancyEvents(world, {
                onEnteredWater: (evt) => runtime.enqueueFluidSplashEvent(evt),
                onExitedWater: (evt) => runtime.enqueueFluidSplashEvent(evt),
              })
            : () => {};

        ctx.effect(
          () => () => {
            disposeBuoyancySplashSub();
            disposeBuoyancy();
            world.removeSystem(FixedUpdate, collisionHostPrepSystem);
            world.removeSystem(FixedUpdate, collisionSystem);
            world.removeSystem(Update, sceneReconcileSystem);
            runtime.dispose();
            disposeDecoders();
          },
          'water/scene-plugin',
        );
      },
    },
  );
}

/**
 * Installs read-only Water scene reconciliation onto a Split-Worker Render `replicaWorld`.
 */
export const installWaterRenderWorld: InstallReceivedWorldSystems = (
  world: World,
  assets: AssetRegistry,
): ReceivedWorldSystems => {
  registerWaterRenderWorldPublication();
  const disposeDecoders = leaseWaterAssetDecoders(assets);
  const runtime = mountWaterSceneCore(world, {
    isReplicaWorld: true,
    explicitAssets: assets,
  });

  return {
    reconcile(): void {
      runtime.reconcileUpdate();
    },
    dispose(): Promise<void> | undefined {
      runtime.dispose();
      disposeDecoders();
      return undefined;
    },
  };
};
