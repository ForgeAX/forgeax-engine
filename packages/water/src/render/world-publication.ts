import { runtimeAssetReference, runtimeAssets } from '@forgeax/engine-assets-runtime/internal';
import type { Component, EntityHandle, World } from '@forgeax/engine-ecs';
import { MeshFilter } from '@forgeax/engine-render';
import {
  registerRenderWorldAssetDependencyCollector,
  registerRenderWorldComponents,
} from '@forgeax/engine-render/internal';
import { ChildOf } from '@forgeax/engine-scene';
import type { MaterialAsset, TerrainAsset } from '@forgeax/engine-types';
import { waterBodyReferences } from '../asset-decoder.js';
import { WaterContent } from '../content.js';
import type { WaterBodyAsset, WaterZoneAsset } from '../contracts.js';
import { projectWorldBox8Corners } from '../internal-math.js';
import {
  syncWaterOceanFftStateReplication,
  syncWaterShallowColliderReplication,
  syncWaterShallowWaterSettingsReplication,
  WATER_OCEAN_FFT_RESOURCE,
  WATER_RENDER_WORLD_COMPONENTS,
  WaterBodyInstance,
  WaterFluidSimulation,
  WaterOceanFftState,
  WaterTerrainProvider,
  WaterZoneInstance,
} from '../scene/components.js';
import {
  readEntityWorldMatrix as readPublicationWorldMatrix,
  resolveWorldComponent,
} from '../scene/ecs-helpers.js';

function addGuidHandle(
  registry: NonNullable<World['assets']>,
  guid: string | undefined,
  into: Set<number>,
): number | undefined {
  if (typeof guid !== 'string' || guid.length === 0) return undefined;
  const handle = runtimeAssetReference(registry, guid);
  if (handle !== undefined && handle > 0) {
    into.add(handle);
    return handle;
  }
  return undefined;
}

function collectMaterialClosureHandles(
  registry: NonNullable<World['assets']>,
  initialMaterialHandle: number | undefined,
  into: Set<number>,
): void {
  const records = runtimeAssets(registry);
  let cursor = initialMaterialHandle;
  const visited = new Set<number>();
  while (cursor !== undefined && !visited.has(cursor) && visited.size < 16) {
    visited.add(cursor);
    const matRes = records.resolveStoredAsset<MaterialAsset>(cursor);
    if (!matRes.ok || matRes.value.kind !== 'material') break;
    const mat = matRes.value;
    const vals = mat.values as Record<string, unknown> | undefined;
    if (vals !== undefined) {
      for (const value of Object.values(vals)) {
        if (typeof value === 'string') addGuidHandle(registry, value, into);
        else if (value !== null && typeof value === 'object') {
          const rec = value as { readonly texture?: unknown; readonly guid?: unknown };
          if (typeof rec.texture === 'number' && rec.texture > 0) into.add(rec.texture);
          else if (typeof rec.texture === 'string') addGuidHandle(registry, rec.texture, into);
          if (typeof rec.guid === 'string') addGuidHandle(registry, rec.guid, into);
        }
      }
    }
    const depRes = records.dependencies(cursor);
    if (depRes.ok) {
      for (const dep of depRes.value) into.add(dep);
    }
    const parentRef = (mat as { readonly parent?: unknown }).parent;
    if (typeof parentRef === 'string') cursor = addGuidHandle(registry, parentRef, into);
    else if (typeof parentRef === 'number' && parentRef > 0) {
      into.add(parentRef);
      cursor = parentRef;
    } else {
      cursor = undefined;
    }
  }
}

function collectBodyClosureHandles(
  registry: NonNullable<World['assets']>,
  bodyHandle: number,
  into: Set<number>,
): void {
  into.add(bodyHandle);
  const records = runtimeAssets(registry);
  const bodyRes = records.resolveStoredAsset<WaterBodyAsset>(bodyHandle);
  if (!bodyRes.ok || bodyRes.value.kind !== 'water-body') return;
  for (const reference of waterBodyReferences(bodyRes.value, 'registry')) {
    const resolved = addGuidHandle(registry, reference.guid, into);
    if (reference.kind === 'material') {
      collectMaterialClosureHandles(registry, resolved, into);
    }
  }
}

function collectZoneClosureHandles(
  registry: NonNullable<World['assets']>,
  zoneHandle: number,
  into: Set<number>,
): void {
  into.add(zoneHandle);
  const records = runtimeAssets(registry);
  const zoneRes = records.resolveStoredAsset<WaterZoneAsset>(zoneHandle);
  if (!zoneRes.ok || zoneRes.value.kind !== 'water-zone') return;
  const farMatGuid =
    zoneRes.value.farMaterialGuid ??
    (zoneRes.value.farExtentM !== undefined ? WaterContent.materials['far-mesh'] : undefined);
  const farMat = addGuidHandle(registry, farMatGuid, into);
  collectMaterialClosureHandles(registry, farMat, into);
}

function readAttachedAssetHandle<T extends Component>(
  world: World,
  entity: EntityHandle,
  canonical: T,
  field: string,
): number {
  let comp: Component | undefined = world.hasComponent(entity, canonical)
    ? canonical
    : world.components.resolve(canonical.name);
  if (!comp || !world.hasComponent(entity, comp)) {
    const attached = world.componentsOf(entity);
    comp = attached.ok
      ? attached.value.find((candidate) => candidate.name === canonical.name)
      : undefined;
  }
  if (!comp || !world.hasComponent(entity, comp)) return 0;
  const read = world.get(entity, comp);
  if (!read.ok) return 0;
  return Number((read.value as Record<string, unknown>)[field] ?? 0);
}

type PublicationBoundsXZ = Readonly<{
  minX: number;
  minZ: number;
  maxX: number;
  maxZ: number;
}>;

function projectBox3DToBoundsXZ(
  matrix: readonly number[],
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): PublicationBoundsXZ | undefined {
  const projected = projectWorldBox8Corners(matrix, minX, minY, minZ, maxX, maxY, maxZ);
  return projected
    ? { minX: projected.minX, minZ: projected.minZ, maxX: projected.maxX, maxZ: projected.maxZ }
    : undefined;
}

function doPublicationBoundsOverlapXZ(
  left: PublicationBoundsXZ,
  right: PublicationBoundsXZ,
): boolean {
  return (
    left.minX <= right.maxX &&
    left.maxX >= right.minX &&
    left.minZ <= right.maxZ &&
    left.maxZ >= right.minZ
  );
}

function collectActiveWaterZoneBoundsXZ(
  world: World,
  records: ReturnType<typeof runtimeAssets>,
): PublicationBoundsXZ[] {
  const zoneBoundsList: PublicationBoundsXZ[] = [];
  const zoneQuery = world.query({ read: [WaterZoneInstance] });
  if (!zoneQuery.ok) return zoneBoundsList;
  zoneQuery.value.forEach((row) => {
    const zoneHandle = Number(row.get(WaterZoneInstance).zone);
    if (zoneHandle <= 0) return;
    const zoneRes = records.resolveStoredAsset<WaterZoneAsset>(zoneHandle);
    if (!zoneRes.ok || zoneRes.value.kind !== 'water-zone') return;
    const halfSpanX = zoneRes.value.extentM.spanXM * 0.5;
    const halfSpanZ = zoneRes.value.extentM.spanZM * 0.5;
    const matrix = readPublicationWorldMatrix(world, row.entity);
    const bounds = projectBox3DToBoundsXZ(
      matrix,
      -halfSpanX,
      0,
      -halfSpanZ,
      halfSpanX,
      0,
      halfSpanZ,
    );
    if (bounds) zoneBoundsList.push(bounds);
  });
  return zoneBoundsList;
}

function addResolvedAssetHandle(
  records: ReturnType<typeof runtimeAssets>,
  handle: number,
  into: Set<number>,
): void {
  if (handle > 0 && records.resolveStoredAsset(handle).ok) {
    into.add(handle);
  }
}

function collectExplicitTerrainProviderDependencies(
  world: World,
  registry: NonNullable<World['assets']>,
  records: ReturnType<typeof runtimeAssets>,
  into: Set<number>,
): Set<number> {
  const explicitProviderEntities = new Set<number>();
  const providerQuery = world.query({ read: [WaterTerrainProvider] });
  if (!providerQuery.ok) return explicitProviderEntities;
  const spans = providerQuery.value.spans();
  if (!spans.ok) return explicitProviderEntities;

  for (const span of spans.value) {
    const terrainCol = span.get(WaterTerrainProvider).terrain;
    for (let index = 0; index < span.length; index++) {
      addResolvedAssetHandle(records, Number(terrainCol.get(index)), into);
      const entity = span.entities[index] as EntityHandle | undefined;
      if (entity === undefined) continue;
      explicitProviderEntities.add(entity);
      const providerRead = world.get(entity, WaterTerrainProvider);
      const rawZoneOverride = providerRead.ok
        ? (providerRead.value as { readonly waterZoneOverride?: string }).waterZoneOverride?.trim()
        : undefined;
      if (rawZoneOverride && rawZoneOverride.length > 0) {
        addGuidHandle(registry, rawZoneOverride, into);
      }
      const terrainComp = resolveWorldComponent(world, 'Terrain');
      if (terrainComp !== undefined) {
        addResolvedAssetHandle(
          records,
          readAttachedAssetHandle(world, entity, terrainComp, 'asset'),
          into,
        );
      }
      addResolvedAssetHandle(
        records,
        readAttachedAssetHandle(world, entity, MeshFilter, 'assetHandle'),
        into,
      );
    }
  }
  return explicitProviderEntities;
}

function hasTerrainProviderAncestor(
  world: World,
  entity: EntityHandle,
  explicitProviderEntities: ReadonlySet<number>,
): boolean {
  let cur: EntityHandle | null = entity;
  for (let depth = 0; depth < 32 && cur !== null; depth++) {
    const currentEntity: EntityHandle = cur;
    if (explicitProviderEntities.has(Number(currentEntity))) return true;
    const link = world.get(currentEntity, ChildOf);
    cur = link.ok ? link.value.parent : null;
  }
  return false;
}

function collectDescendantTerrainProviderDependencies(
  world: World,
  records: ReturnType<typeof runtimeAssets>,
  explicitProviderEntities: ReadonlySet<number>,
  into: Set<number>,
): void {
  const meshFilterComp =
    (world.components.resolve('MeshFilter') as Component | undefined) ?? MeshFilter;
  const meshQuery = world.query({ read: [meshFilterComp] });
  if (meshQuery.ok) {
    meshQuery.value.forEach((row) => {
      if (!hasTerrainProviderAncestor(world, row.entity, explicitProviderEntities)) return;
      addResolvedAssetHandle(
        records,
        readAttachedAssetHandle(world, row.entity, MeshFilter, 'assetHandle'),
        into,
      );
    });
  }

  const childTerrainComp = resolveWorldComponent(world, 'Terrain');
  if (childTerrainComp !== undefined) {
    const childTerrainQuery = world.query({ read: [childTerrainComp] });
    if (childTerrainQuery.ok) {
      childTerrainQuery.value.forEach((row) => {
        if (!hasTerrainProviderAncestor(world, row.entity, explicitProviderEntities)) return;
        addResolvedAssetHandle(
          records,
          readAttachedAssetHandle(world, row.entity, childTerrainComp, 'asset'),
          into,
        );
      });
    }
  }
}

function computeTerrainPublicationBoundsXZ(
  world: World,
  entity: EntityHandle,
  terrain: TerrainAsset,
): PublicationBoundsXZ | undefined {
  const range = terrain.heightRange;
  if (terrain.columns < 2 || terrain.rows < 2 || !(terrain.spacing > 0) || range.length !== 2) {
    return undefined;
  }
  const matrix = readPublicationWorldMatrix(world, entity);
  return projectBox3DToBoundsXZ(
    matrix,
    0,
    range[0],
    0,
    (terrain.columns - 1) * terrain.spacing,
    range[1],
    (terrain.rows - 1) * terrain.spacing,
  );
}

function collectAutoIncludedLandscapeDependencies(
  world: World,
  records: ReturnType<typeof runtimeAssets>,
  explicitProviderEntities: ReadonlySet<number>,
  into: Set<number>,
): void {
  // Automatically publish overlapping Terrain assets across split-worker boundaries
  // even when the Terrain entity does not attach an explicit WaterTerrainProvider component.
  const zoneBoundsList = collectActiveWaterZoneBoundsXZ(world, records);
  if (zoneBoundsList.length === 0) return;

  const terrainComp = resolveWorldComponent(world, 'Terrain');
  if (terrainComp === undefined) return;
  const autoTerrainQuery = world.query({ read: [terrainComp] });
  if (!autoTerrainQuery.ok) return;
  const autoSpans = autoTerrainQuery.value.spans();
  if (!autoSpans.ok) return;

  for (const span of autoSpans.value) {
    const terrainCol = (
      span.get(terrainComp) as unknown as { readonly asset: { get(i: number): number } }
    ).asset;
    for (let index = 0; index < span.length; index++) {
      const entity = span.entities[index] as EntityHandle | undefined;
      if (entity === undefined || explicitProviderEntities.has(entity)) continue;
      const terrainHandle = Number(terrainCol.get(index));
      if (terrainHandle <= 0) continue;
      const terrainRes = records.resolveStoredAsset<TerrainAsset>(terrainHandle);
      if (!terrainRes.ok || terrainRes.value.kind !== 'terrain') continue;
      const terrainBounds = computeTerrainPublicationBoundsXZ(world, entity, terrainRes.value);
      if (
        terrainBounds &&
        zoneBoundsList.some((zoneBounds) => doPublicationBoundsOverlapXZ(terrainBounds, zoneBounds))
      ) {
        into.add(terrainHandle);
      }
    }
  }
}

function collectTerrainProviderDependencies(
  world: World,
  registry: NonNullable<World['assets']>,
  into: Set<number>,
): void {
  const records = runtimeAssets(registry);
  const explicitProviderEntities = collectExplicitTerrainProviderDependencies(
    world,
    registry,
    records,
    into,
  );
  if (explicitProviderEntities.size > 0) {
    collectDescendantTerrainProviderDependencies(world, records, explicitProviderEntities, into);
  }
  collectAutoIncludedLandscapeDependencies(world, records, explicitProviderEntities, into);
}

function collectOceanFftDependencies(
  world: World,
  registry: NonNullable<World['assets']>,
  into: Set<number>,
): void {
  if (world.hasResource(WATER_OCEAN_FFT_RESOURCE)) {
    addGuidHandle(registry, world.getResource(WATER_OCEAN_FFT_RESOURCE).noiseTextureGuid, into);
  }
  const oceanQuery = world.query({ read: [WaterOceanFftState] });
  if (!oceanQuery.ok) return;
  oceanQuery.value.forEach((row) => {
    const noiseGuid = row.get(WaterOceanFftState).noiseTextureGuid;
    if (noiseGuid.length > 0) addGuidHandle(registry, noiseGuid, into);
  });
}

function collectWaterRenderWorldAssetDependencies(world: World, into: Set<number>): void {
  // Publisher runs collectRenderWorldAssetDependencies immediately before readReplica()
  // (publisher.ts:899 -> 924), so late Update edits to Collider or WATER_OCEAN_FFT_RESOURCE
  // are mirrored into WATER_RENDER_WORLD_COMPONENTS in the same publication packet.
  syncWaterShallowColliderReplication(world);
  syncWaterOceanFftStateReplication(world, true);
  syncWaterShallowWaterSettingsReplication(world, true);

  const registry = world.assets;
  if (registry === undefined) return;

  const bodyQuery = world.query({ read: [WaterBodyInstance] });
  if (bodyQuery.ok) {
    bodyQuery.value.forEach((row) => {
      const bodyHandle = Number(row.get(WaterBodyInstance).body);
      if (bodyHandle > 0) collectBodyClosureHandles(registry, bodyHandle, into);
    });
  }

  const zoneQuery = world.query({ read: [WaterZoneInstance] });
  if (zoneQuery.ok) {
    zoneQuery.value.forEach((row) => {
      const zoneHandle = Number(row.get(WaterZoneInstance).zone);
      if (zoneHandle > 0) collectZoneClosureHandles(registry, zoneHandle, into);
    });
  }

  const fluidQuery = world.query({ read: [WaterFluidSimulation] });
  if (fluidQuery.ok) {
    const records = runtimeAssets(registry);
    fluidQuery.value.forEach((row) => {
      const recipeHandle = Number(row.get(WaterFluidSimulation).recipe);
      if (recipeHandle > 0) {
        into.add(recipeHandle);
        const deps = records.dependencies(recipeHandle);
        if (deps.ok) {
          for (const dep of deps.value) into.add(dep);
        }
      }
    });
  }

  collectTerrainProviderDependencies(world, registry, into);
  collectOceanFftDependencies(world, registry, into);
}

let registered = false;

export function registerWaterRenderWorldPublication(): void {
  if (registered) return;
  registered = true;
  registerRenderWorldComponents(WATER_RENDER_WORLD_COMPONENTS);
  registerRenderWorldAssetDependencyCollector(collectWaterRenderWorldAssetDependencies);
}

export function withWaterRenderWorldPublication<T>(value: T): T {
  registerWaterRenderWorldPublication();
  return value;
}
