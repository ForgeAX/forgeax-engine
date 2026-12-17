import type {
  WaterBodyOwner,
  WaterGpuMeshDraw,
  WaterMeshDrawSelection,
  WaterMeshInput,
  WaterMeshOwnerSelection,
  WaterMeshSelection,
  WaterMeshSelectionView,
  WaterRenderSource,
  WaterTargetFormat,
} from '@forgeax/engine-scene/internal';
import type { WaterBodySnapshot } from './contracts.js';
import { buildWaterGpuMeshZone, type WaterGpuMeshZone } from './gpu-mesh-source.js';
import type { WaterSystem, WaterZoneMeshPublication, WaterZoneSnapshot } from './system.js';
import {
  buildWaterZoneMeshViewForRenderer,
  waterZoneMeshViewForRenderer,
} from './system-internal.js';
import type { WaterMeshOwnerDraw, WaterMeshViewInput } from './water-mesh.js';
import { createWaterMeshLayoutReceipt } from './water-mesh-abi.js';

function sceneEntityNumber(guid: string): number | undefined {
  const match = /^scene-entity:(\d+)$/.exec(guid);
  return match === null ? undefined : Number(match[1]);
}

function sceneEntity(guid: string): number | undefined {
  const entity = sceneEntityNumber(guid);
  return Number.isSafeInteger(entity) ? entity : undefined;
}

function targetFormat(format: string): WaterTargetFormat {
  return format === 'rgba32f' ? 'rgba32float' : 'rgba16float';
}

function ownerRosterKey(
  bodyGuid: string,
  bodyGeneration: number,
  zoneGuid: string,
  zoneGeneration: number,
  format: string,
): string {
  return JSON.stringify([bodyGuid, bodyGeneration, zoneGuid, zoneGeneration, format]);
}

function drawTransitions(draw: WaterMeshOwnerDraw) {
  return draw.instances.flatMap((instance, instanceIndex) =>
    instance.transitionRenderIndex === 0 ||
    instance.transitionBodyGuid === undefined ||
    instance.transitionBodyGeneration === undefined
      ? []
      : [
          Object.freeze({
            instanceIndex,
            bodyGuid: instance.transitionBodyGuid,
            bodyGeneration: instance.transitionBodyGeneration,
          }),
        ],
  );
}

function drawLocalAabb(draw: WaterMeshOwnerDraw): Float32Array {
  let minX = Infinity,
    minY = Infinity,
    minZ = Infinity,
    maxX = -Infinity,
    maxY = -Infinity,
    maxZ = -Infinity;
  for (const instance of draw.instances) {
    minX = Math.min(minX, instance.originXZ[0]);
    minY = Math.min(minY, instance.yMinM);
    minZ = Math.min(minZ, instance.originXZ[1]);
    maxX = Math.max(maxX, instance.originXZ[0] + instance.extentXZ[0]);
    maxY = Math.max(maxY, instance.yMaxM);
    maxZ = Math.max(maxZ, instance.originXZ[1] + instance.extentXZ[1]);
  }
  return new Float32Array([minX, minY, minZ, maxX, maxY, maxZ]);
}

type OwnerDraw =
  | { readonly materialKey: string; readonly draw: WaterMeshOwnerDraw }
  | {
      readonly materialKey: string;
      readonly gpu: WaterGpuMeshDraw;
      readonly source: WaterGpuMeshZone;
    };

type OwnerDraws = {
  bodyGuid: string;
  bodyGeneration: number;
  zoneGuid: string;
  zoneGeneration: number;
  targetFormat: WaterTargetFormat;
  draws: OwnerDraw[];
};

type OwnerViews = Omit<OwnerDraws, 'draws'> & {
  readonly views: Map<string, readonly OwnerDraw[]>;
};

function drawSelection(selection: OwnerDraw): WaterMeshDrawSelection {
  if ('gpu' in selection) {
    const { source, gpu } = selection;
    const bytes = new Uint8Array(0);
    return {
      materialGuid: selection.materialKey,
      drawKey: [gpu.zoneKey, gpu.materialBucket],
      mesh: source.mesh,
      localAabb: new Float32Array([
        source.originXZ[0],
        source.yMin,
        source.originXZ[1],
        source.originXZ[0] + source.extentXZ[0],
        source.yMax,
        source.originXZ[1] + source.extentXZ[1],
      ]),
      instanceCount: 1,
      bytes,
      coverageBytes: bytes,
      layout: createWaterMeshLayoutReceipt(bytes, bytes),
      transitionTargets: Object.freeze([]),
      gpu,
    };
  }
  const { draw } = selection;
  return {
    materialGuid: selection.materialKey,
    drawKey: draw.drawKey,
    mesh: draw.mesh,
    localAabb: drawLocalAabb(draw),
    instanceCount: draw.instances.length,
    bytes: draw.instanceBytes,
    coverageBytes: draw.coverageBytes,
    layout: draw.layout,
    transitionTargets: Object.freeze(drawTransitions(draw)),
  };
}

function groupPublication(
  publication: WaterZoneMeshPublication,
  roster: ReadonlySet<string>,
): Map<string, OwnerDraws> {
  const groups = new Map<string, OwnerDraws>();
  for (const bucket of publication.receipt.buckets)
    for (const draw of bucket.ownerDraws) {
      if (publication.sourceGenerations[draw.ownerGuid] !== draw.ownerGeneration) continue;
      const rosterKey = ownerRosterKey(
        draw.ownerGuid,
        draw.ownerGeneration,
        publication.zoneGuid,
        publication.zoneGeneration,
        publication.waterInfoFormat,
      );
      if (!roster.has(rosterKey)) continue;
      const owner = groups.get(rosterKey) ?? {
        bodyGuid: draw.ownerGuid,
        bodyGeneration: draw.ownerGeneration,
        zoneGuid: publication.zoneGuid,
        zoneGeneration: publication.zoneGeneration,
        targetFormat: publication.waterInfoFormat,
        draws: [],
      };
      owner.draws.push({ materialKey: bucket.materialKey, draw });
      groups.set(rosterKey, owner);
    }
  return groups;
}

function meshInput(
  water: WaterSystem,
  viewIdentities: readonly string[],
  retireOtherViews: boolean,
): WaterMeshInput {
  const bodies = water.snapshots();
  if (retireOtherViews) water.retireWaterMeshViewsExcept(viewIdentities);
  const bodiesPresent = bodies.some((body) => body.asset.flags.affectsWaterMesh);
  const zones = bodiesPresent && viewIdentities.length > 0 ? water.zoneSnapshots() : [];
  const bodyFacts = bodies.map((body) => {
    const receipt = (kind: 'geometry' | 'waterInfo') => {
      const value = body.outputReceipts[kind];
      return value === undefined ? null : [value.outputGeneration, value.digest];
    };
    return [
      body.guid,
      body.sourceVersion,
      body.sceneGeneration,
      body.binding.kind,
      body.binding.kind === 'bound' ? body.binding.zoneGuid : (body.binding.requestedGuid ?? null),
      body.binding.kind === 'bound' ? body.binding.zoneGeneration : 0,
      body.asset.flags.affectsWaterMesh,
      body.asset.renderOptions?.visible !== false,
      body.outputs.geometry,
      body.outputGenerations.geometry,
      body.dirty.has('geometry'),
      receipt('geometry'),
      body.outputs.waterInfo,
      body.outputGenerations.waterInfo,
      body.dirty.has('waterInfo'),
      receipt('waterInfo'),
    ];
  });
  const zoneFacts = zones.map((zone) => [
    zone.guid,
    zone.generation,
    ...zone.worldMatrixM,
    zone.asset.extentM.spanXM,
    zone.asset.extentM.spanZM,
    zone.asset.tileSizeM,
    zone.asset.tessellationFactor,
    zone.asset.lodScale,
    zone.asset.waterInfo.format,
    zone.asset.farExtentM ?? null,
    zone.asset.farMaterialGuid ?? null,
    zone.asset.gpuMesh ?? null,
  ]);
  const ownerRostersByView = new Map<string, ReadonlySet<string>>();
  const ownerRosterFacts = bodiesPresent
    ? viewIdentities.map((viewIdentity) => {
        const ownerKeys = water
          .waterMeshOwnerRoster(viewIdentity)
          .map((owner) =>
            ownerRosterKey(
              owner.bodyGuid,
              owner.bodyGeneration,
              owner.zoneGuid,
              owner.zoneGeneration,
              owner.waterInfoFormat,
            ),
          )
          .sort();
        ownerRostersByView.set(viewIdentity, new Set(ownerKeys));
        return [viewIdentity, ownerKeys];
      })
    : null;
  const materialGuids = new Set<string>();
  for (const body of bodies) {
    if (!body.asset.flags.affectsWaterMesh) continue;
    for (const guid of [
      body.asset.surfaceMaterialGuid,
      body.asset.riverToLakeTransitionMaterialGuid,
      body.asset.riverToOceanTransitionMaterialGuid,
    ])
      if (guid !== undefined) materialGuids.add(guid);
  }
  for (const zone of zones)
    if (zone.asset.farMaterialGuid !== undefined) materialGuids.add(zone.asset.farMaterialGuid);
  return {
    bodiesPresent,
    bodyEntities: bodies.map((body) => sceneEntity(body.guid)),
    materialGuids: [...materialGuids].sort(),
    key: JSON.stringify([bodyFacts, zoneFacts, ownerRosterFacts, water.bakedQueryRevision]),
    meshEntities() {
      const entities: number[] = [];
      for (const body of bodies) {
        if (!body.asset.flags.affectsWaterMesh || body.binding.kind !== 'bound') continue;
        const entity = sceneEntity(body.guid);
        if (entity !== undefined) entities.push(entity);
      }
      return entities;
    },
    select: (worldIdentity, views, visibleMeshEntities) =>
      selectMeshOwners(
        water,
        bodies,
        zones,
        ownerRostersByView,
        worldIdentity,
        views,
        visibleMeshEntities,
      ),
    boundOwner(entity, worldIdentity) {
      const guid = `scene-entity:${entity}`;
      const body = bodies.find(
        (candidate) => candidate.guid === guid && candidate.binding.kind === 'bound',
      );
      const binding = body?.binding;
      if (body === undefined || binding?.kind !== 'bound') return undefined;
      const zone = zones.find(
        (candidate) =>
          candidate.guid === binding.zoneGuid && candidate.generation === binding.zoneGeneration,
      );
      if (zone === undefined) return undefined;
      return {
        guid: body.guid,
        generation: body.sceneGeneration,
        worldIdentity,
        zoneGuid: binding.zoneGuid,
        zoneGeneration: binding.zoneGeneration,
        targetFormat: targetFormat(zone.asset.waterInfo.format),
      };
    },
  };
}

type SelectionFailure = { tag: string; expected: string; actual?: string };

interface ZonePublications {
  readonly committed: WaterZoneMeshPublication[];
  readonly candidates: WaterZoneMeshPublication[];
  readonly failedZones: { readonly guid: string; readonly generation: number }[];
}

/** Each zone's committed publication for this view, and the candidate built now. */
function zonePublications(
  water: WaterSystem,
  zones: readonly WaterZoneSnapshot[],
  view: WaterMeshSelectionView,
): ZonePublications {
  const publications: ZonePublications = { committed: [], candidates: [], failedZones: [] };
  for (const zone of zones) {
    const input: WaterMeshViewInput = {
      viewId: view.viewIdentity,
      observerM: [view.position[0] ?? 0, view.position[1] ?? 0, view.position[2] ?? 0],
      ...(view.frustumPlanes === undefined ? {} : { frustumPlanes: view.frustumPlanes }),
    };
    const built = buildWaterZoneMeshViewForRenderer(
      water,
      zone.guid,
      zone.generation,
      zone.asset,
      input,
    );
    const committed = waterZoneMeshViewForRenderer(water, zone.guid, view.viewIdentity);
    if (committed !== undefined) publications.committed.push(committed);
    if (built.ok) publications.candidates.push(built.value);
    else publications.failedZones.push({ guid: zone.guid, generation: zone.generation });
  }
  return publications;
}

/** Committed owners first. A candidate may replace its own key, never a body committed under another. */
function publicationOwners(
  publications: ZonePublications,
  roster: ReadonlySet<string>,
): Map<string, OwnerDraws> {
  const selectedForView = new Map<string, OwnerDraws>();
  const committedOwnerKeys = new Set<string>();
  const committedBodyGuids = new Set<string>();
  for (const publication of publications.committed)
    for (const [ownerKey, owner] of groupPublication(publication, roster)) {
      if (selectedForView.has(ownerKey)) continue;
      selectedForView.set(ownerKey, owner);
      committedOwnerKeys.add(ownerKey);
      committedBodyGuids.add(owner.bodyGuid);
    }
  for (const publication of publications.candidates)
    for (const [ownerKey, owner] of groupPublication(publication, roster)) {
      if (committedBodyGuids.has(owner.bodyGuid) && !committedOwnerKeys.has(ownerKey)) continue;
      selectedForView.set(ownerKey, owner);
    }
  return selectedForView;
}

/** The GPU WaterMesh draws of one zone, added to the owner of its first source body. */
function addGpuMeshOwner(
  selectedForView: Map<string, OwnerDraws>,
  failures: SelectionFailure[],
  worldIdentity: string,
  zone: WaterZoneSnapshot,
  bodies: readonly WaterBodySnapshot[],
  view: WaterMeshSelectionView,
  roster: ReadonlySet<string>,
  visibleMeshEntities: ReadonlySet<number>,
  publications: ZonePublications,
): void {
  const format = targetFormat(zone.asset.waterInfo.format);
  const admittedBodies = bodies.filter((body) => {
    const entity = body.instanceEntity ?? sceneEntity(body.guid);
    return (
      entity !== undefined &&
      visibleMeshEntities.has(entity) &&
      roster.has(
        ownerRosterKey(body.guid, body.sceneGeneration, zone.guid, zone.generation, format),
      )
    );
  });
  const built = buildWaterGpuMeshZone(worldIdentity, zone, admittedBodies, {
    identity: view.viewIdentity,
    position: view.position,
    farTiles:
      (
        publications.candidates.find((p) => p.zoneGuid === zone.guid) ??
        publications.committed.find((p) => p.zoneGuid === zone.guid)
      )?.receipt.instances ?? [],
  });
  if (!built.ok) {
    failures.push({ tag: 'water-gpu-mesh-source', expected: built.error.expected });
    return;
  }
  const source = built.value;
  if (source === undefined) return;
  const anchor = source.bodies[0];
  if (anchor === undefined) {
    failures.push({
      tag: 'water-gpu-mesh-source',
      expected: 'a non-empty Water GPU mesh source body roster',
      actual: 'empty body roster',
    });
    return;
  }
  const key = ownerRosterKey(anchor.guid, anchor.generation, zone.guid, zone.generation, format);
  selectedForView.set(key, {
    bodyGuid: anchor.guid,
    bodyGeneration: anchor.generation,
    zoneGuid: zone.guid,
    zoneGeneration: zone.generation,
    targetFormat: format,
    draws: [
      ...(selectedForView.get(key)?.draws ?? []),
      ...source.materials.map((materialKey, materialBucket) => ({
        materialKey,
        source,
        gpu: {
          zoneKey: source.key,
          materialBucket,
          viewIndex: 0,
          viewCount: 1,
          materialCount: source.materials.length,
          tileCapacity: source.tileCapacity,
          sourceBodies: source.bodies.map((b) => ({ guid: b.guid, generation: b.generation })),
        },
      })),
    ],
  });
}

/** A bound WaterMesh body of a zone whose view failed to build, with no retained owner. */
function reportNotReadyBodies(
  failures: SelectionFailure[],
  failedZones: ZonePublications['failedZones'],
  bodies: readonly WaterBodySnapshot[],
  selectedForView: ReadonlyMap<string, OwnerDraws>,
): void {
  const selectedOwnerGuids = new Set([...selectedForView.values()].map((o) => o.bodyGuid));
  for (const zone of failedZones)
    for (const body of bodies) {
      if (
        body.asset.zoneGuid !== zone.guid ||
        !body.asset.flags.affectsWaterMesh ||
        body.binding.kind !== 'bound' ||
        body.binding.zoneGeneration !== zone.generation ||
        selectedOwnerGuids.has(body.guid)
      )
        continue;
      failures.push({
        tag: 'water-mesh-not-ready',
        expected:
          'a current or retained generation-qualified WaterMesh publication and matching WaterInfo/wave closure',
      });
    }
}

function addViewOwners(
  selectedOwners: Map<string, OwnerViews>,
  selectedForView: ReadonlyMap<string, OwnerDraws>,
  viewIdentity: string,
): void {
  for (const [ownerKey, owner] of selectedForView) {
    const selected = selectedOwners.get(ownerKey) ?? {
      bodyGuid: owner.bodyGuid,
      bodyGeneration: owner.bodyGeneration,
      zoneGuid: owner.zoneGuid,
      zoneGeneration: owner.zoneGeneration,
      targetFormat: owner.targetFormat,
      views: new Map<string, readonly OwnerDraw[]>(),
    };
    selected.views.set(viewIdentity, owner.draws);
    selectedOwners.set(ownerKey, selected);
  }
}

function ownerSelections(
  selectedOwners: ReadonlyMap<string, OwnerViews>,
): WaterMeshOwnerSelection[] {
  const owners: WaterMeshOwnerSelection[] = [];
  for (const owner of selectedOwners.values()) {
    const entity = sceneEntity(owner.bodyGuid);
    if (entity === undefined) continue;
    owners.push({
      entity,
      bodyGuid: owner.bodyGuid,
      bodyGeneration: owner.bodyGeneration,
      zoneGuid: owner.zoneGuid,
      zoneGeneration: owner.zoneGeneration,
      targetFormat: owner.targetFormat,
      draws: (viewIdentity) => (owner.views.get(viewIdentity) ?? []).map(drawSelection),
      viewIdentities: [...owner.views.keys()].sort(),
    });
  }
  return owners;
}

function selectMeshOwners(
  water: WaterSystem,
  bodies: readonly WaterBodySnapshot[],
  zones: readonly WaterZoneSnapshot[],
  ownerRostersByView: ReadonlyMap<string, ReadonlySet<string>>,
  worldIdentity: string,
  views: readonly WaterMeshSelectionView[],
  visibleMeshEntities: ReadonlySet<number>,
): WaterMeshSelection {
  const failures: SelectionFailure[] = [];
  const selectedOwners = new Map<string, OwnerViews>();
  for (const view of views) {
    const roster = ownerRostersByView.get(view.viewIdentity) ?? new Set<string>();
    const publications = zonePublications(water, zones, view);
    const selectedForView = publicationOwners(publications, roster);
    for (const zone of zones)
      if (zone.asset.gpuMesh)
        addGpuMeshOwner(
          selectedForView,
          failures,
          worldIdentity,
          zone,
          bodies,
          view,
          roster,
          visibleMeshEntities,
          publications,
        );
    reportNotReadyBodies(failures, publications.failedZones, bodies, selectedForView);
    addViewOwners(selectedOwners, selectedForView, view.viewIdentity);
  }
  return { owners: ownerSelections(selectedOwners), failures };
}

/** What a renderer asks this water system. One source per system; its identity stands for it. */
export function createWaterRenderSource(water: WaterSystem): WaterRenderSource {
  return {
    get sceneGeneration() {
      return water.sceneGeneration;
    },
    forEachBody(visit) {
      for (const body of water.snapshots())
        visit(
          body.instanceEntity ?? sceneEntityNumber(body.guid),
          body.sceneGeneration,
          body.binding.kind === 'bound' ? body.binding.zoneGuid : undefined,
          body.binding.kind === 'bound' ? body.binding.zoneGeneration : 0,
        );
    },
    dependencyGuids() {
      const guids: string[] = [];
      for (const body of water.snapshots())
        for (const dependency of body.dependencies) guids.push(dependency.guid);
      return guids;
    },
    materialOwner(entity, worldIdentity): WaterBodyOwner | undefined {
      const body = water.snapshot(`scene-entity:${entity}`);
      if (body === undefined || body.asset.flags.affectsWaterMesh) return undefined;
      const binding = body.binding;
      const zone =
        binding.kind === 'bound'
          ? water
              .zoneSnapshots()
              .find(
                (candidate) =>
                  candidate.guid === binding.zoneGuid &&
                  candidate.generation === binding.zoneGeneration,
              )
          : undefined;
      return {
        guid: body.guid,
        generation: body.sceneGeneration,
        worldIdentity,
        zoneGeneration: binding.kind === 'bound' ? binding.zoneGeneration : 0,
        ...(zone === undefined
          ? {}
          : { zoneGuid: zone.guid, targetFormat: targetFormat(zone.asset.waterInfo.format) }),
      };
    },
    materialSourceBodies: (materialGuid) => water.materialSourceBodies(materialGuid),
    hasBakedQueryGrid: (bodyGuid, bodyGeneration) =>
      water.hasBakedQueryGrid(bodyGuid, bodyGeneration),
    materialDependencyPending(bodyGuid, bodyGeneration, materialGuid) {
      const body = water.snapshot(bodyGuid);
      return (
        body?.sceneGeneration === bodyGeneration &&
        body.dependencies.find((item) => item.guid === materialGuid && item.kind === 'material')
          ?.status === 'pending'
      );
    },
    meshInput: (viewIdentities, retireOtherViews) =>
      meshInput(water, viewIdentities, retireOtherViews),
  };
}
