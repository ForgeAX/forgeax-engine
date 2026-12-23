// Thin read-only Water scene diagnostic inspector consuming public state from
// WaterSystem, KernelWaterSystems, WaterBuoyancy, and WaterViewState.

import type { World } from '@forgeax/engine-ecs';
import {
  type Vec2,
  type Vec3,
  WATER_BUOYANCY_RESOURCE,
  WATER_SYSTEM_RESOURCE,
  type WaterBodyType,
  type WaterBuoyancyState,
  type WaterZoneBinding,
} from '../contracts.js';
import { transformPoint } from '../mesh-transforms.js';
import type { WaterSystem } from '../system.js';
import type { WaterIntersection, WaterViewState } from '../view-state.js';
import type { WaterZoneBoundsXZ } from '../zone-view-window.js';
import { WaterInfoOutputGenerations } from './components.js';
import { WATER_SCENE_STATUS_RESOURCE, type WaterSceneStatus } from './water-scene-plugin.js';

export interface KernelWaterUnderwaterInspectionStatus {
  readonly cameraUnderwater: boolean;
  readonly audioUnderwater: boolean;
  readonly postProcessActive: boolean;
  readonly intersection: WaterIntersection;
  readonly selectedBodyGuid: string | undefined;
  readonly immersionDepthM: number;
  readonly waveSurfaceYM: number;
  readonly waterBodyRenderIndex: number;
}

export interface KernelWaterDiagnosticEntryView {
  readonly identity: string;
  readonly status: string;
}

export interface KernelWaterDiagnosticSource {
  readonly hasSurfaces: boolean;
  readonly hasAnimatedSurfaces: boolean;
  readonly isCameraUnderwater: false;
  readonly underwaterStatus: KernelWaterUnderwaterInspectionStatus;
  waterInfoStatus?(): { readonly active: boolean };
  diagnostics(): readonly KernelWaterDiagnosticEntryView[];
}

export interface WaterSceneInspectOptions {
  readonly viewId?: string | undefined;
  readonly observerPositionM?: Vec3 | undefined;
  readonly kernelWater?: KernelWaterDiagnosticSource | undefined;
}

export type WaterSceneIssueCode =
  | 'zone-unbound'
  | 'dependency-failed'
  | 'collision-failed'
  | 'buoyancy-failed';

export interface WaterSceneIssue {
  readonly code: WaterSceneIssueCode;
  readonly targetGuid?: string | undefined;
  readonly entity?: number | undefined;
  readonly message: string;
}

export interface WaterSceneZoneInspection {
  readonly guid: string;
  readonly entity?: number | undefined;
  readonly waterZoneIndex: number;
  readonly generation: number;
  readonly meshGeneration: number;
  readonly waterInfoGeneration: number;
  readonly extentM: Readonly<{ spanXM: number; spanZM: number }>;
  readonly boundsXZ?: WaterZoneBoundsXZ | undefined;
  readonly tileSizeM: number;
  readonly tessellationFactor: number;
  readonly lodScale: number;
  readonly localTessellation: boolean;
  readonly needsWaterInfoRebuild: boolean;
  readonly needsWaterMeshRebuild: boolean;
  readonly groundProviderCount: number;
}

export interface WaterSceneBodyInspection {
  readonly guid: string;
  readonly sourceAssetGuid: string;
  readonly entity?: number | undefined;
  readonly waterBodyIndex: number;
  readonly type: WaterBodyType;
  readonly binding: WaterZoneBinding;
  readonly sceneGeneration: number;
  readonly collisionGeneration: number;
  readonly hasWaves: boolean;
  readonly waveCount: number;
  readonly maxWaveHeightM: number;
  readonly hasBakedQueryGrid: boolean;
  readonly collisionEnabled: boolean;
  readonly collisionType: string;
  readonly exclusionCount: number;
  readonly dirty: boolean;
  readonly waterInfoOutputGeneration?: number | undefined;
}

export interface WaterSceneExclusionInspection {
  readonly entity: number;
  readonly mode: 'addListedBodiesToExclusion' | 'removeListedBodiesFromExclusion';
  readonly centerM: Vec3;
  readonly halfExtentsM: Vec3;
  readonly worldCenterM: Vec3;
  readonly worldBoundsM: Readonly<{ minM: Vec3; maxM: Vec3 }>;
  readonly listedBodyCount: number;
}

export interface WaterSceneWaterInfoInspection {
  readonly zoneCount: number;
  readonly pendingRebuildZoneGuids: readonly string[];
  readonly totalGroundProviderCount: number;
  readonly kernelFeatureStatus: 'active' | 'disabled' | 'unavailable';
}

export interface WaterSceneQuadTreeZoneInspection {
  readonly zoneGuid: string;
  readonly viewId: string;
  readonly localTessellation: boolean;
  readonly windowCenterXZ: Vec2;
  readonly windowExtentXZ: Vec2;
  readonly quadTreeCenterXZ: Vec2;
  readonly effectiveTileSizeM: number;
  readonly extentInTilesXZ: readonly [number, number];
  readonly visibleInstanceCount?: number | undefined;
  readonly bucketCount?: number | undefined;
}

export interface WaterSceneBuoyancyInspection {
  readonly installed: boolean;
  readonly stepEntityCount: number;
  readonly submergedEntityCount: number;
  readonly pontoonsInWaterCount: number;
  readonly forceEventCount: number;
  readonly splashWakeEventCount: number;
  readonly failureCount: number;
}

export interface WaterSceneUnderwaterInspection {
  readonly cameraSubmerged: boolean;
  readonly audioUnderwater: boolean;
  readonly cameraUnderwaterDepthM: number;
  readonly compositeUnderwaterFlag: false;
  readonly activePostProcessBodyGuid?: string | undefined;
  readonly activeIntersection: WaterIntersection;
  readonly views: readonly WaterViewState[];
  readonly kernelStatus?: KernelWaterUnderwaterInspectionStatus | undefined;
}

export interface WaterSceneInspection {
  readonly installed: boolean;
  readonly sceneGeneration: number;
  readonly waterTimeSeconds: number;
  readonly smoothedWorldTimeSeconds: number;
  readonly globalMaxWaveHeightM: number;
  readonly oceanFloodHeightM: number;
  readonly implicitZoneActive: boolean;
  readonly cameraSubmerged: boolean;
  readonly zones: readonly WaterSceneZoneInspection[];
  readonly bodies: readonly WaterSceneBodyInspection[];
  readonly exclusions: readonly WaterSceneExclusionInspection[];
  readonly waterInfo: WaterSceneWaterInfoInspection;
  readonly quadTree: readonly WaterSceneQuadTreeZoneInspection[];
  readonly buoyancy: WaterSceneBuoyancyInspection;
  readonly underwater: WaterSceneUnderwaterInspection;
  readonly issues: readonly WaterSceneIssue[];
}

function inspectZonesAndQuadTrees(
  water: WaterSystem,
  options: WaterSceneInspectOptions | undefined,
): {
  readonly zones: readonly WaterSceneZoneInspection[];
  readonly quadTree: readonly WaterSceneQuadTreeZoneInspection[];
  readonly pendingRebuildZoneGuids: readonly string[];
  readonly totalGroundProviders: number;
} {
  const viewId = options?.viewId ?? 'main';
  const observerM = options?.observerPositionM ?? water?.primaryViewStates()[0]?.positionM;
  const zonesOut: WaterSceneZoneInspection[] = [];
  const quadTreesOut: WaterSceneQuadTreeZoneInspection[] = [];
  const pendingWaterInfoGuids: string[] = [];
  let totalGroundProviders = 0;

  for (const snap of water.zoneSnapshots()) {
    const ground = water.zoneGroundSnapshot(snap.guid);
    const groundCount = ground?.providers.length ?? 0;
    totalGroundProviders += groundCount;

    const needsInfo = snap.needsWaterInfoRebuild === true;
    const needsMesh = snap.needsWaterMeshRebuild === true;
    if (needsInfo) {
      pendingWaterInfoGuids.push(snap.guid);
    }

    zonesOut.push(
      Object.freeze({
        guid: snap.guid,
        ...(snap.entity !== undefined ? { entity: snap.entity } : {}),
        waterZoneIndex: snap.waterZoneIndex ?? water.waterZoneIndex(snap.guid) ?? 0,
        generation: snap.generation,
        meshGeneration: snap.meshGeneration ?? snap.generation,
        waterInfoGeneration: snap.waterInfoGeneration ?? snap.generation,
        extentM: snap.asset.extentM,
        ...(snap.boundsXZ !== undefined ? { boundsXZ: snap.boundsXZ } : {}),
        tileSizeM: snap.asset.tileSizeM,
        tessellationFactor: snap.asset.tessellationFactor,
        lodScale: snap.asset.lodScale,
        localTessellation: snap.asset.waterInfo.localTessellation,
        needsWaterInfoRebuild: needsInfo,
        needsWaterMeshRebuild: needsMesh,
        groundProviderCount: groundCount,
      }),
    );

    if (observerM !== undefined) {
      const pub = water.buildZoneMeshView(snap.guid, viewId, observerM);
      if (pub !== undefined) {
        quadTreesOut.push(
          Object.freeze({
            zoneGuid: snap.guid,
            viewId,
            localTessellation: pub.window.localTessellation,
            windowCenterXZ: pub.window.centerXZ,
            windowExtentXZ: pub.window.extentXZ,
            quadTreeCenterXZ: pub.window.quadTreeCenterXZ,
            effectiveTileSizeM: pub.window.effectiveTileSizeM,
            extentInTilesXZ: pub.window.extentInTilesXZ,
            visibleInstanceCount: pub.traversal.instanceCount,
            bucketCount: pub.traversal.buckets.length,
          }),
        );
      }
    } else {
      const win = water.zoneViewWindow(snap.guid, viewId);
      if (win !== undefined) {
        quadTreesOut.push(
          Object.freeze({
            zoneGuid: snap.guid,
            viewId,
            localTessellation: win.localTessellation,
            windowCenterXZ: win.centerXZ,
            windowExtentXZ: win.extentXZ,
            quadTreeCenterXZ: win.quadTreeCenterXZ,
            effectiveTileSizeM: win.effectiveTileSizeM,
            extentInTilesXZ: win.extentInTilesXZ,
          }),
        );
      }
    }
  }

  return {
    zones: Object.freeze(zonesOut),
    quadTree: Object.freeze(quadTreesOut),
    pendingRebuildZoneGuids: Object.freeze(pendingWaterInfoGuids),
    totalGroundProviders,
  };
}

function inspectBodies(
  water: WaterSystem,
  readOutputGen: ((entity: number) => number | undefined) | undefined,
  issuesOut: WaterSceneIssue[],
): readonly WaterSceneBodyInspection[] {
  const bodiesOut: WaterSceneBodyInspection[] = [];

  for (const snap of water.snapshots()) {
    const cookedWaves = water.cookedWaveSet(snap.guid);
    const waveCount = cookedWaves?.waves.length ?? 0;
    const maxWaveM =
      (cookedWaves?.maxWaveHeightM ?? 0.0) + (snap.asset.maxWaveHeightOffsetM ?? 0.0);
    const outputGen =
      snap.instanceEntity !== undefined && readOutputGen !== undefined
        ? readOutputGen(snap.instanceEntity)
        : undefined;

    if (
      snap.binding.kind === 'zone-unbound' &&
      snap.asset.type !== 'custom' &&
      snap.asset.flags.affectsWaterMesh
    ) {
      issuesOut.push(
        Object.freeze({
          code: 'zone-unbound',
          targetGuid: snap.guid,
          ...(snap.instanceEntity !== undefined ? { entity: snap.instanceEntity } : {}),
          message:
            snap.binding.requestedGuid !== undefined
              ? `WaterBody ${snap.guid} requested WaterZone ${snap.binding.requestedGuid} which is not registered`
              : `WaterBody ${snap.guid} does not overlap any active WaterZone`,
        }),
      );
    }

    bodiesOut.push(
      Object.freeze({
        guid: snap.guid,
        sourceAssetGuid: snap.sourceAssetGuid,
        ...(snap.instanceEntity !== undefined ? { entity: snap.instanceEntity } : {}),
        waterBodyIndex: water.waterBodyIndex(snap.guid) ?? 0,
        type: snap.asset.type,
        binding: snap.binding,
        sceneGeneration: snap.sceneGeneration,
        collisionGeneration: snap.collisionGeneration ?? snap.sceneGeneration,
        hasWaves: waveCount > 0,
        waveCount,
        maxWaveHeightM: waveCount > 0 ? Math.max(0.0, maxWaveM) : 0.0,
        hasBakedQueryGrid: water.hasBakedQueryGrid(snap.guid),
        collisionEnabled: snap.asset.collision.enabled,
        collisionType: snap.asset.collision.type,
        exclusionCount: snap.exclusionVolumes.length,
        dirty: snap.dirty,
        ...(outputGen !== undefined ? { waterInfoOutputGeneration: outputGen } : {}),
      }),
    );
  }

  return Object.freeze(bodiesOut);
}

function inspectExclusions(water: WaterSystem): readonly WaterSceneExclusionInspection[] {
  return Object.freeze(
    water.exclusionVolumes().map((vol) => {
      const m = vol.worldMatrixM;
      const worldCenterM = Object.freeze<Vec3>(transformPoint(m, vol.centerM));
      const [hx, hy, hz] = vol.halfExtentsM;
      const extX = Math.abs(m[0] ?? 1) * hx + Math.abs(m[4] ?? 0) * hy + Math.abs(m[8] ?? 0) * hz;
      const extY = Math.abs(m[1] ?? 0) * hx + Math.abs(m[5] ?? 1) * hy + Math.abs(m[9] ?? 0) * hz;
      const extZ = Math.abs(m[2] ?? 0) * hx + Math.abs(m[6] ?? 0) * hy + Math.abs(m[10] ?? 1) * hz;
      const worldBoundsM = Object.freeze({
        minM: Object.freeze<Vec3>([
          worldCenterM[0] - extX,
          worldCenterM[1] - extY,
          worldCenterM[2] - extZ,
        ]),
        maxM: Object.freeze<Vec3>([
          worldCenterM[0] + extX,
          worldCenterM[1] + extY,
          worldCenterM[2] + extZ,
        ]),
      });
      return Object.freeze({
        entity: vol.entity,
        mode:
          vol.mode === 0 || vol.mode === 'addListedBodiesToExclusion'
            ? ('addListedBodiesToExclusion' as const)
            : ('removeListedBodiesFromExclusion' as const),
        centerM: vol.centerM,
        halfExtentsM: vol.halfExtentsM,
        worldCenterM,
        worldBoundsM,
        listedBodyCount: vol.waterBodies.length,
      });
    }),
  );
}

function inspectBuoyancyState(
  state: WaterBuoyancyState | undefined,
  issuesOut: WaterSceneIssue[],
): WaterSceneBuoyancyInspection {
  if (!state) {
    return Object.freeze({
      installed: false,
      stepEntityCount: 0,
      submergedEntityCount: 0,
      pontoonsInWaterCount: 0,
      forceEventCount: 0,
      splashWakeEventCount: 0,
      failureCount: 0,
    });
  }

  let submergedEntityCount = 0;
  let pontoonsInWaterCount = 0;
  let failureCount = 0;

  for (const stepEntry of state.steps) {
    if (!stepEntry.result.ok) {
      failureCount += 1;
      issuesOut.push(
        Object.freeze({
          code: 'buoyancy-failed',
          entity: stepEntry.entity,
          message: `Buoyancy step failed on entity ${stepEntry.entity}: ${stepEntry.result.error.code}`,
        }),
      );
      continue;
    }
    if (stepEntry.result.value.inWaterBody) {
      submergedEntityCount += 1;
    }
    pontoonsInWaterCount += stepEntry.result.value.numPontoonsInWater;
  }

  return Object.freeze({
    installed: true,
    stepEntityCount: state.steps.length,
    submergedEntityCount,
    pontoonsInWaterCount,
    forceEventCount: state.forceEvents.length,
    splashWakeEventCount: state.splashWakeEvents.length,
    failureCount,
  });
}

function inspectUnderwaterState(
  water: WaterSystem | undefined,
  options: WaterSceneInspectOptions | undefined,
): WaterSceneUnderwaterInspection {
  const views = water ? water.primaryViewStates() : Object.freeze([]);
  const preferredView =
    options?.viewId !== undefined
      ? (views.find((v) => v.viewId === options.viewId) ?? views[0])
      : views[0];

  const kernelStatus = options?.kernelWater?.underwaterStatus;
  //  WaterSubsystem.cpp:782-800, 982-1011: PossiblyIntersectingWater is strictly a near-plane
  // frustum broadphase hint (dry air above wave crests has depthUnderwaterM === -1 && !visualPpActive).
  const viewSubmerged =
    preferredView !== undefined &&
    (preferredView.depthUnderwaterM > 0 ||
      preferredView.visualPpActive ||
      preferredView.audioUnderwater ||
      preferredView.intersection === 'underwater');
  const cameraSubmerged = Boolean(viewSubmerged || kernelStatus?.cameraUnderwater);
  const audioUnderwater = water?.isUnderwaterForAudio ?? false;
  const cameraUnderwaterDepthM = water?.cameraUnderwaterDepthM ?? -1.0;

  return Object.freeze({
    cameraSubmerged,
    audioUnderwater,
    cameraUnderwaterDepthM,
    compositeUnderwaterFlag: false,
    ...(preferredView?.selectedBody !== undefined
      ? { activePostProcessBodyGuid: preferredView.selectedBody }
      : {}),
    activeIntersection: preferredView?.intersection ?? 'above-water',
    views,
    ...(kernelStatus !== undefined ? { kernelStatus } : {}),
  });
}

function appendSceneStatusIssues(
  status: WaterSceneStatus | undefined,
  issuesOut: WaterSceneIssue[],
): void {
  if (!status) return;
  for (const depFail of status.dependencyFailures) {
    issuesOut.push(
      Object.freeze({
        code: 'dependency-failed',
        targetGuid: depFail.ownerGuid,
        ...(depFail.entity !== undefined ? { entity: depFail.entity } : {}),
        message: `${depFail.ownerKind} ${depFail.ownerGuid} failed loading ${depFail.expectedKind} ${depFail.dependencyGuid}: ${depFail.failure.code}`,
      }),
    );
  }
  if (status.collisionFailureCount > 0) {
    issuesOut.push(
      Object.freeze({
        code: 'collision-failed',
        message: `${status.collisionFailureCount} water body physics collision admission(s) failed`,
      }),
    );
  }
}

/**
 * Produces an immutable diagnostic snapshot of the active Water scene.
 */
export function inspectWaterScene(
  world: World,
  options?: WaterSceneInspectOptions,
): WaterSceneInspection {
  const water = world.hasResource(WATER_SYSTEM_RESOURCE)
    ? world.getResource<WaterSystem>(WATER_SYSTEM_RESOURCE)
    : undefined;
  const status = world.hasResource(WATER_SCENE_STATUS_RESOURCE)
    ? world.getResource<WaterSceneStatus>(WATER_SCENE_STATUS_RESOURCE)
    : undefined;
  const buoyancyState = world.hasResource(WATER_BUOYANCY_RESOURCE)
    ? world.getResource<WaterBuoyancyState>(WATER_BUOYANCY_RESOURCE)
    : undefined;
  const readOutputGen = world.hasResource(WaterInfoOutputGenerations)
    ? world.getResource(WaterInfoOutputGenerations)
    : undefined;

  const issues: WaterSceneIssue[] = [];
  appendSceneStatusIssues(status, issues);

  const resolveWaterInfoFeatureStatus = (
    zones: readonly WaterSceneZoneInspection[],
  ): 'active' | 'disabled' | 'unavailable' => {
    if (options?.kernelWater !== undefined) {
      const directActive = options.kernelWater.waterInfoStatus?.().active;
      const waterInfoDiag = options.kernelWater
        .diagnostics()
        .find((entry) => entry.identity.includes('water-info'));
      if (directActive === true || waterInfoDiag?.status === 'active') return 'active';
      return waterInfoDiag !== undefined || directActive !== undefined ? 'disabled' : 'unavailable';
    }
    if (water !== undefined && zones.length > 0 && zones.every((z) => z.waterInfoGeneration > 0)) {
      return 'active';
    }
    return 'unavailable';
  };

  const buoyancy = inspectBuoyancyState(buoyancyState, issues);
  const underwater = inspectUnderwaterState(water, options);

  if (!water) {
    return Object.freeze({
      installed: false,
      sceneGeneration: 0,
      waterTimeSeconds: 0.0,
      smoothedWorldTimeSeconds: 0.0,
      globalMaxWaveHeightM: 0.0,
      oceanFloodHeightM: 0.0,
      implicitZoneActive: false,
      cameraSubmerged: underwater.cameraSubmerged,
      zones: Object.freeze([]),
      bodies: Object.freeze([]),
      exclusions: Object.freeze([]),
      waterInfo: Object.freeze({
        zoneCount: 0,
        pendingRebuildZoneGuids: Object.freeze([]),
        totalGroundProviderCount: 0,
        kernelFeatureStatus: resolveWaterInfoFeatureStatus([]),
      }),
      quadTree: Object.freeze([]),
      buoyancy,
      underwater,
      issues: Object.freeze(issues),
    });
  }

  const zoneBundle = inspectZonesAndQuadTrees(water, options);
  const bodies = inspectBodies(water, readOutputGen, issues);
  const exclusions = inspectExclusions(water);

  return Object.freeze({
    installed: true,
    sceneGeneration: water.sceneGeneration,
    waterTimeSeconds: water.getWaterTimeSeconds(),
    smoothedWorldTimeSeconds: water.getSmoothedWorldTimeSeconds(),
    globalMaxWaveHeightM: water.globalMaxWaveHeightM,
    oceanFloodHeightM: water.getOceanFloodHeightM(),
    implicitZoneActive: status?.implicitZoneActive ?? false,
    cameraSubmerged: underwater.cameraSubmerged,
    zones: zoneBundle.zones,
    bodies,
    exclusions,
    waterInfo: Object.freeze({
      zoneCount: zoneBundle.zones.length,
      pendingRebuildZoneGuids: zoneBundle.pendingRebuildZoneGuids,
      totalGroundProviderCount: zoneBundle.totalGroundProviders,
      kernelFeatureStatus: resolveWaterInfoFeatureStatus(zoneBundle.zones),
    }),
    quadTree: zoneBundle.quadTree,
    buoyancy,
    underwater,
    issues: Object.freeze(issues),
  });
}
