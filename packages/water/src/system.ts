import type { WaterRenderSource } from '@forgeax/engine-scene/internal';
import {
  err,
  isCurrentOutputPostProcessAbi,
  isMaterialDeformationProgramAbi,
  isMaterialProgramSystemInputs,
  isMaterialSurfaceModel,
  type MaterialProgramAbi,
  ok,
  type Result,
} from '@forgeax/engine-types';
import { waterBodyRenderBounds } from './body-geometry.js';
import {
  requireWaterValue,
  snapshotWaterBakedQueryGrid,
  type Vec2,
  type Vec3,
  WATER_MISSING_MATERIAL_ABI,
  type WaterBakedQueryGrid,
  type WaterBakedQueryPublication,
  type WaterBakedQuerySource,
  type WaterBodyAsset,
  type WaterBodySnapshot,
  type WaterDependencySnapshot,
  type WaterError,
  type WaterErrorCode,
  type WaterExclusionVolumeSnapshot,
  type WaterMaterialSlotStatus,
  WaterQueryFlags,
  type WaterQueryInput,
  type WaterQueryResult,
  type WaterTerrainQuerySample,
  type WaterZoneAsset,
  type WaterZoneBinding,
  type WaterZoneGroundQuerySnapshot,
  type WaterZoneGroundSnapshot,
  type WaterZoneTerrainProviderInput,
} from './contracts.js';
import { waterDependencyMeshView } from './dependency-mesh.js';
import { WaterFluidSimulationSystem } from './fluid-simulation.js';
import {
  pointBoundsXZ,
  transformPoint,
  waterMeshZoneTransformSupported,
} from './mesh-transforms.js';
import {
  queryWaterBodySnapshot,
  type WaterQueryBodySnapshot,
  waterQueryNeedsTerrain,
} from './query.js';
import { validateWaterRuntimeBody } from './validate.js';
import { finite, positive, safeInt } from './validation-schema.js';
import {
  selectWaterView,
  type WaterViewError,
  type WaterViewInput,
  type WaterViewState,
} from './view-state.js';
import {
  buildWaterMeshView,
  type WaterMeshBodyInput,
  type WaterMeshBuildInput,
  type WaterMeshViewInput,
  type WaterMeshViewReceipt,
} from './water-mesh.js';
import { waterBodyWaveOriginXZ } from './waves.js';
import { createWaterZoneViewWindow, type WaterZoneViewWindow } from './zone-view-window.js';

const IDENTITY_MATRIX = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
const EMPTY_FROZEN_LIST: readonly never[] = Object.freeze([]);
const isSafeInteger = safeInt();
const isAtLeastThree = safeInt(3);

const EMPTY_VIEW_INSPECTION: WaterSystemViewInspection = Object.freeze({
  activeZoneId: null,
  cameraSubmerged: false,
  cameraExcluded: false,
  visibleTileCount: 0,
  lodCount: 0,
});

const WATER_MATERIAL_SLOTS = [
  ['surface', 'surfaceMaterialGuid'],
  ['river-to-lake-transition', 'riverToLakeTransitionMaterialGuid'],
  ['river-to-ocean-transition', 'riverToOceanTransitionMaterialGuid'],
  ['water-info', 'waterInfoMaterialGuid'],
  ['lod', 'lodMaterialGuid'],
  ['underwater-post-process', 'underwaterPostProcessMaterialGuid'],
] as const;

export type WaterZoneLive = Readonly<{
  generation: number;
  worldMatrixM?: readonly number[];
  asset?: WaterZoneAsset;
}>;

export type WaterZoneResolver = (guid: string) => WaterZoneLive | undefined;

export type WaterZoneEnumerator = () => readonly Readonly<{
  guid: string;
  generation: number;
  asset: WaterZoneAsset;
}>[];

export type WaterZoneSnapshot = Readonly<{
  guid: string;
  generation: number;
  worldMatrixM: readonly number[];
  asset: WaterZoneAsset;
}>;

export type WaterDependencyResolver = (asset: WaterBodyAsset) => readonly WaterDependencySnapshot[];

export type WaterTerrainQueryResolver = (
  body: WaterQueryBodySnapshot,
  ground: WaterZoneGroundQuerySnapshot | undefined,
  positionM: readonly [number, number, number],
) => WaterTerrainQuerySample | undefined;

export type WaterMaterialResolution =
  | { readonly kind: 'unavailable' | 'invalid-kind' }
  | {
      readonly kind: 'valid';
      readonly asset: {
        readonly parent?: unknown;
        readonly surface?: { readonly model: string };
        readonly passes?: readonly { readonly name: string }[];
      };
      readonly publishedPasses?: readonly {
        readonly lightMode: string;
        readonly abis: readonly MaterialProgramAbi[];
      }[];
    };

export type WaterMaterialReferenceResolver = (guid: string) => WaterMaterialResolution;

export type WaterZoneMeshPublication = Readonly<{
  zoneGuid: string;
  zoneGeneration: number;
  waterInfoFormat: 'rgba16float' | 'rgba32float';
  viewId: string;
  publicationGeneration: number;
  sourceGenerations: Readonly<Record<string, number>>;
  current: boolean;
  receipt: WaterMeshViewReceipt;
}>;

export interface WaterSystemViewInspection {
  readonly activeZoneId: string | null;
  readonly cameraSubmerged: boolean;
  readonly cameraExcluded: boolean;
  readonly visibleTileCount: number;
  readonly lodCount: number;
}

type AdmittedBody = {
  readonly sourceAssetGuid: string;
  readonly sourcePublication?: WaterBodySnapshot['sourcePublication'];
  readonly instanceEntity?: number;
  version: string;
  asset: WaterBodyAsset;
  dependencies: readonly WaterDependencySnapshot[];
  worldMatrixM: readonly number[];
  exclusionVolumes: readonly WaterExclusionVolumeSnapshot[];
  generation: number;
  collisionGeneration: number;
  dirty: boolean;
  cachedBinding?: WaterZoneBinding;
  cachedZoneGeneration?: number;
  cachedZoneMatrix?: readonly number[];
  cachedSnapshot?: WaterBodySnapshot;
};

type ZoneGroundEntry = {
  snapshot: WaterZoneGroundSnapshot;
  query: WaterZoneGroundQuerySnapshot;
  pendingZoneGeneration?: number;
};

const createWaterError = (
  code: WaterErrorCode,
  expected: string,
  hint: string,
  detail?: unknown,
): Result<never, WaterError> =>
  err({ code, expected, hint, ...(detail === undefined ? {} : { detail }) });

const freezeList = <T>(list: readonly T[]): readonly T[] =>
  list.length === 0 ? EMPTY_FROZEN_LIST : Object.isFrozen(list) ? list : Object.freeze([...list]);

function areListsEqual<T>(
  left?: readonly T[],
  right?: readonly T[],
  equals: (a: T, b: T) => boolean = Object.is,
): boolean {
  if (left === right) return true;
  if (!left || !right || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (!equals(left[i] as T, right[i] as T)) return false;
  }
  return true;
}

function projectZoneTransformDomain(zone: WaterZoneAsset, worldMatrixM: readonly number[]) {
  const hx = zone.extentM.spanXM * 0.5;
  const hz = zone.extentM.spanZM * 0.5;
  const corners = (
    [
      [-hx, 0, -hz],
      [hx, 0, -hz],
      [hx, 0, hz],
      [-hx, 0, hz],
    ] as const
  ).map((pt) => transformPoint(worldMatrixM, pt));
  const [minX, minZ, maxX, maxZ] = pointBoundsXZ(corners, 2);
  const zoneScaleX = Math.hypot(worldMatrixM[0] ?? 1, worldMatrixM[1] ?? 0, worldMatrixM[2] ?? 0);
  const zoneScaleZ = Math.hypot(worldMatrixM[8] ?? 0, worldMatrixM[9] ?? 0, worldMatrixM[10] ?? 1);
  return { minX, minZ, maxX, maxZ, zoneScaleX, zoneScaleZ };
}

function resolveViewWindowInnerBounds(
  viewWindow: WaterZoneViewWindow,
  clipBounds?: WaterMeshViewInput['waterInfoBoundsXZ'],
): Readonly<{ minM: Vec2; maxM: Vec2 }> {
  return {
    minM: [
      Math.max(
        viewWindow.meshOriginXZ[0],
        viewWindow.centerXZ[0] - viewWindow.extentXZ[0] * 0.5,
        clipBounds?.minM[0] ?? -Infinity,
      ),
      Math.max(
        viewWindow.meshOriginXZ[1],
        viewWindow.centerXZ[1] - viewWindow.extentXZ[1] * 0.5,
        clipBounds?.minM[1] ?? -Infinity,
      ),
    ],
    maxM: [
      Math.min(
        viewWindow.meshOriginXZ[0] + viewWindow.meshExtentXZ[0],
        viewWindow.centerXZ[0] + viewWindow.extentXZ[0] * 0.5,
        clipBounds?.maxM[0] ?? Infinity,
      ),
      Math.min(
        viewWindow.meshOriginXZ[1] + viewWindow.meshExtentXZ[1],
        viewWindow.centerXZ[1] + viewWindow.extentXZ[1] * 0.5,
        clipBounds?.maxM[1] ?? Infinity,
      ),
    ],
  };
}

function resolveZoneFarConfig(
  zone: WaterZoneAsset,
  worldMatrixM: readonly number[],
  zoneScaleX: number,
  zoneScaleZ: number,
  innerBoundsXZ: Readonly<{ minM: Vec2; maxM: Vec2 }>,
): WaterMeshBuildInput['far'] {
  if (!zone.farExtentM) return undefined;
  return {
    extentM: [zone.farExtentM.spanXM * zoneScaleX, zone.farExtentM.spanZM * zoneScaleZ],
    innerBoundsXZ,
    ...(zone.farMaterialGuid ? { materialKey: zone.farMaterialGuid } : {}),
    ...(zone.farOwnerBodyGuid ? { ownerGuid: zone.farOwnerBodyGuid } : {}),
    ...(zone.farWaterLevelM !== undefined
      ? { waterLevelM: transformPoint(worldMatrixM, [0, zone.farWaterLevelM, 0])[1] }
      : {}),
  };
}

function isDenseFiniteVector(value: unknown, size: number): value is readonly number[] {
  if (!Array.isArray(value) || value.length !== size) return false;
  for (let i = 0; i < size; i++) {
    if (!finite(value[i])) return false;
  }
  return true;
}

const isValidTerrainProvider = (p: WaterZoneTerrainProviderInput | undefined): boolean =>
  Boolean(
    p &&
      isSafeInteger(p.entity) &&
      p.terrainGuid &&
      isSafeInteger(p.terrainVersion) &&
      isDenseFiniteVector(p.worldMatrixM, 16) &&
      isDenseFiniteVector(p.boundsXZ.minM, 2) &&
      isDenseFiniteVector(p.boundsXZ.maxM, 2),
  );

const sameTerrainProvider = (
  left: WaterZoneTerrainProviderInput,
  right: WaterZoneTerrainProviderInput,
): boolean =>
  left.entity === right.entity &&
  left.terrainGuid === right.terrainGuid &&
  left.terrainVersion === right.terrainVersion &&
  areListsEqual(left.worldMatrixM, right.worldMatrixM) &&
  areListsEqual(left.boundsXZ.minM, right.boundsXZ.minM) &&
  areListsEqual(left.boundsXZ.maxM, right.boundsXZ.maxM);

function detachTerrainProvider(
  provider: WaterZoneTerrainProviderInput,
): WaterZoneTerrainProviderInput {
  return Object.freeze({
    entity: provider.entity,
    terrainGuid: provider.terrainGuid,
    terrainVersion: provider.terrainVersion,
    worldMatrixM: freezeList(provider.worldMatrixM),
    boundsXZ: Object.freeze({
      minM: Object.freeze([provider.boundsXZ.minM[0], provider.boundsXZ.minM[1]] as const),
      maxM: Object.freeze([provider.boundsXZ.maxM[0], provider.boundsXZ.maxM[1]] as const),
    }),
    ...(provider.terrainAsset === undefined ? {} : { terrainAsset: provider.terrainAsset }),
  });
}

function freezeExclusionVolumes(
  volumes: readonly WaterExclusionVolumeSnapshot[],
): readonly WaterExclusionVolumeSnapshot[] {
  if (volumes.length === 0) return EMPTY_FROZEN_LIST;
  return Object.freeze(
    volumes.map(({ entity, centerM, halfExtentsM, worldMatrixM }) =>
      Object.freeze({
        entity,
        centerM: Object.freeze([centerM[0], centerM[1], centerM[2]] as const),
        halfExtentsM: Object.freeze([halfExtentsM[0], halfExtentsM[1], halfExtentsM[2]] as const),
        worldMatrixM: freezeList(worldMatrixM),
      }),
    ),
  );
}

const isValidBakedQueryGrid = (grid: WaterBakedQueryGrid): boolean =>
  isAtLeastThree(grid.width) &&
  isAtLeastThree(grid.height) &&
  finite(grid.originY) &&
  isDenseFiniteVector(grid.originXZ, 2) &&
  isDenseFiniteVector(grid.spacingXZ, 2) &&
  positive(grid.spacingXZ[0]) &&
  positive(grid.spacingXZ[1]) &&
  grid.samples instanceof Float32Array &&
  grid.samples.length === grid.width * grid.height * 4;

const UNBOUND_NO_ZONE_BINDING: WaterZoneBinding = Object.freeze({
  kind: 'zone-unbound',
  retryOnCatalogChange: true,
});

function resolveBodyZoneBinding(
  requestedZoneGuid: string | undefined,
  liveZone: WaterZoneLive | undefined,
  frozenZoneMatrix: readonly number[] | undefined,
): WaterZoneBinding {
  if (!requestedZoneGuid) return UNBOUND_NO_ZONE_BINDING;
  if (!liveZone || !frozenZoneMatrix) {
    return Object.freeze({
      kind: 'zone-unbound',
      requestedGuid: requestedZoneGuid,
      retryOnCatalogChange: true,
    });
  }
  return Object.freeze({
    kind: 'bound',
    zoneGuid: requestedZoneGuid,
    zoneGeneration: liveZone.generation,
    worldMatrixM: frozenZoneMatrix,
  });
}

function buildMeshBodyInput(
  guid: string,
  body: AdmittedBody,
  insertionOrder: number,
): WaterMeshBodyInput {
  const { asset, worldMatrixM } = body;
  const projectRingXZ = (ring: readonly Vec2[]) =>
    ring.map(([localX, localZ]): Vec2 => {
      const worldPoint = transformPoint(worldMatrixM, [localX, 0, localZ]);
      return [worldPoint[0], worldPoint[2]];
    });

  const oceanOffsetM = asset.type === 'ocean' ? Number(asset.heightOffsetM || 0) : 0;
  const baseHeightM = transformPoint(worldMatrixM, [0, asset.baseHeightM + oceanOffsetM, 0])[1];
  const meshPositions = body.dependencies.flatMap((dep) => {
    const view =
      dep.status === 'valid' && dep.kind === 'mesh'
        ? waterDependencyMeshView(dep.payload)
        : undefined;
    return view ? [view.position] : [];
  });
  const renderBounds = waterBodyRenderBounds(asset, worldMatrixM, meshPositions);
  const queryFootprint = asset.geometrySnapshot?.queryFootprint;
  const meshRings = asset.geometrySnapshot?.waterMeshFootprint?.rings;

  return {
    guid,
    generation: body.generation,
    type: asset.type,
    visible: asset.renderOptions?.visible !== false,
    affectsWaterMesh: asset.flags.affectsWaterMesh,
    priority: asset.overlapPriority,
    materialKey: asset.surfaceMaterialGuid,
    transitionMaterials: {
      ...(asset.riverToLakeTransitionMaterialGuid
        ? { lake: asset.riverToLakeTransitionMaterialGuid }
        : {}),
      ...(asset.riverToOceanTransitionMaterialGuid
        ? { ocean: asset.riverToOceanTransitionMaterialGuid }
        : {}),
    },
    insertionOrder,
    waveOriginXZ: waterBodyWaveOriginXZ({ asset, worldMatrixM }),
    baseHeightM,
    maxWaveHeightM: asset.maxWaveHeightM,
    ...(body.exclusionVolumes.length > 0 ? { exclusionVolumes: body.exclusionVolumes } : {}),
    ...(renderBounds
      ? {
          worldYBounds: [
            renderBounds.componentYM[0] - asset.maxWaveHeightM,
            renderBounds.componentYM[1] + asset.maxWaveHeightM,
          ] as const,
        }
      : {}),
    ...(meshRings
      ? { polygonRings: meshRings.map(projectRingXZ) }
      : queryFootprint
        ? {
            polygon: {
              outer: projectRingXZ(queryFootprint.outer),
              holes: queryFootprint.holes.map(projectRingXZ),
            },
          }
        : {}),
  };
}

function isPassSlotSupported(
  slot: WaterMaterialSlotStatus['slot'],
  pass: { readonly lightMode: string; readonly abis: readonly MaterialProgramAbi[] },
): boolean {
  if (slot === 'underwater-post-process') {
    return pass.lightMode === 'PostProcess' && pass.abis.some(isCurrentOutputPostProcessAbi);
  }
  if (slot === 'water-info') {
    return (
      pass.lightMode === 'WaterInfo' &&
      pass.abis.some(
        (abi) =>
          (abi.bindings === 'group-0' || abi.bindings === 'render-material') &&
          abi.sceneDepth === undefined,
      )
    );
  }
  return (
    pass.lightMode === 'Forward' &&
    pass.abis.some(
      (abi) =>
        abi.surface !== undefined &&
        isMaterialSurfaceModel(abi.surface.model) &&
        (abi.surface.deformation === undefined ||
          isMaterialDeformationProgramAbi(abi.surface.deformation)) &&
        (abi.systemInputs === undefined || isMaterialProgramSystemInputs(abi.systemInputs)),
    )
  );
}

/** Lean scene-local Water manager aligned to UE 5.8 `FWaterBodyManager`. */
export class WaterSystem {
  readonly fluid = new WaterFluidSimulationSystem();
  readonly #bodies = new Map<string, AdmittedBody>();
  #sceneGeneration = 0;
  readonly #zoneSlots = new Map<
    string,
    { zoneGuid: string; zoneGeneration: number; index: number }
  >();
  readonly #zoneGround = new Map<string, ZoneGroundEntry>();
  readonly #bakedGrids = new Map<
    string,
    { bodyGeneration: number; source: WaterBakedQuerySource }
  >();
  readonly #zoneMeshViews = new Map<string, WaterZoneMeshPublication>();
  readonly #meshViewObservers = new Map<string, Vec3>();
  readonly #zoneViewWindows = new Map<string, WaterZoneViewWindow>();
  readonly #viewStates = new Map<string, Result<WaterViewState, WaterViewError>>();
  readonly #viewInputs = new Map<string, WaterViewInput>();
  #cachedZoneSnapshots: readonly WaterZoneSnapshot[] = EMPTY_FROZEN_LIST;
  #sortedBodyGuids: readonly string[] | undefined;
  #cachedAllSnapshots: readonly WaterBodySnapshot[] = EMPTY_FROZEN_LIST;
  readonly #cachedZoneBodySnapshots = new Map<
    string,
    {
      readonly zoneGeneration: number;
      readonly sourceSnapshots: readonly WaterBodySnapshot[];
      readonly filtered: readonly WaterBodySnapshot[];
    }
  >();
  #publicationGeneration = 0;
  #meshEdgeOverlay = false;

  constructor(
    private readonly resolveZone: WaterZoneResolver,
    private readonly resolveDependencies: WaterDependencyResolver = () => EMPTY_FROZEN_LIST,
    private readonly enumerateZones: WaterZoneEnumerator = () => EMPTY_FROZEN_LIST,
    private readonly resolveTerrainQuery: WaterTerrainQueryResolver = () => undefined,
  ) {}

  get sceneGeneration(): number {
    return this.#sceneGeneration;
  }

  setMeshEdgeOverlayEnabled(enabled: boolean): void {
    this.#meshEdgeOverlay = enabled;
  }

  meshEdgeOverlayEnabled(): boolean {
    return this.#meshEdgeOverlay;
  }

  #requireBody(guid: string, expectedGeneration?: number): Result<AdmittedBody, WaterError> {
    const body = this.#bodies.get(guid);
    if (!body) {
      return createWaterError(
        'body-unregistered',
        `registered WaterBody ${guid}`,
        'mount Body first',
      );
    }
    if (expectedGeneration !== undefined && body.generation !== expectedGeneration) {
      return createWaterError(
        'stale-generation',
        'current Body generation',
        'use current Body generation',
      );
    }
    return ok(body);
  }

  #orderedBodyGuids(): readonly string[] {
    this.#sortedBodyGuids ??= [...this.#bodies.keys()].sort((a, b) => a.localeCompare(b));
    return this.#sortedBodyGuids;
  }

  #resolveLiveZoneMatrix(zone: {
    readonly guid: string;
    readonly generation: number;
    readonly asset: WaterZoneAsset;
  }): readonly number[] | undefined {
    const live = this.resolveZone(zone.guid);
    if (!live || live.generation !== zone.generation || (live.asset && live.asset !== zone.asset)) {
      return undefined;
    }
    return live.worldMatrixM ?? IDENTITY_MATRIX;
  }

  zoneSnapshots(): readonly WaterZoneSnapshot[] {
    const enumerated = this.enumerateZones();
    if (enumerated.length === 0) {
      this.#cachedZoneSnapshots = EMPTY_FROZEN_LIST;
      return EMPTY_FROZEN_LIST;
    }
    const previous = this.#cachedZoneSnapshots;
    const matchesCached = (
      zone: (typeof enumerated)[number],
      cached: WaterZoneSnapshot | undefined,
    ) => {
      if (
        cached?.guid !== zone.guid ||
        cached.generation !== zone.generation ||
        cached.asset !== zone.asset
      ) {
        return false;
      }
      const liveMatrix = this.#resolveLiveZoneMatrix(zone);
      return liveMatrix !== undefined && areListsEqual(cached.worldMatrixM, liveMatrix);
    };
    if (
      previous.length === enumerated.length &&
      enumerated.every((zone, i) => matchesCached(zone, previous[i]))
    ) {
      return previous;
    }

    const nextSnapshots: WaterZoneSnapshot[] = [];
    for (const zone of enumerated) {
      const liveMatrix = this.#resolveLiveZoneMatrix(zone);
      if (!liveMatrix) continue;
      const reusable = previous.find(
        (entry) =>
          entry.guid === zone.guid &&
          entry.generation === zone.generation &&
          entry.asset === zone.asset &&
          areListsEqual(entry.worldMatrixM, liveMatrix),
      );
      nextSnapshots.push(
        reusable ??
          Object.freeze({
            guid: zone.guid,
            generation: zone.generation,
            worldMatrixM: freezeList(liveMatrix),
            asset: zone.asset,
          }),
      );
    }
    this.#cachedZoneSnapshots = freezeList(nextSnapshots);
    return this.#cachedZoneSnapshots;
  }

  mountBody(
    guid: string,
    version: string,
    source: unknown,
    sourceAssetGuid = guid,
    worldMatrixM: readonly number[] = IDENTITY_MATRIX,
    sourcePublication?: WaterBodySnapshot['sourcePublication'],
    instanceEntity?: number,
  ): Result<WaterBodySnapshot, WaterError> {
    return this.hotReloadBody(
      guid,
      version,
      source,
      sourceAssetGuid,
      worldMatrixM,
      EMPTY_FROZEN_LIST,
      undefined,
      sourcePublication,
      instanceEntity,
    );
  }

  hotReloadBody(
    guid: string,
    version: string,
    source: unknown,
    sourceAssetGuid?: string,
    worldMatrixM?: readonly number[],
    exclusionVolumes?: readonly WaterExclusionVolumeSnapshot[],
    dependencies?: readonly WaterDependencySnapshot[],
    sourcePublication?: WaterBodySnapshot['sourcePublication'],
    instanceEntity?: number,
  ): Result<WaterBodySnapshot, WaterError> {
    const previous = this.#bodies.get(guid);
    const validated = validateWaterRuntimeBody(source);
    if (!validated.ok) return validated;
    const resolvedMatrix = worldMatrixM ?? previous?.worldMatrixM ?? IDENTITY_MATRIX;
    if (!isDenseFiniteVector(resolvedMatrix, 16)) {
      return createWaterError(
        'invalid-source',
        'finite 4x4 Scene world matrix',
        'repair Scene Transform',
      );
    }

    const asset = structuredClone(validated.value);
    const resolvedEntity = instanceEntity ?? previous?.instanceEntity;
    if (previous?.asset.zoneGuid !== asset.zoneGuid) {
      this.#zoneSlots.delete(guid);
    }
    this.#bakedGrids.delete(guid);
    if (!previous) this.#sortedBodyGuids = undefined;

    this.#bodies.set(guid, {
      sourceAssetGuid: sourceAssetGuid ?? previous?.sourceAssetGuid ?? guid,
      ...(resolvedEntity === undefined ? {} : { instanceEntity: resolvedEntity }),
      version,
      ...(sourcePublication === undefined
        ? {}
        : { sourcePublication: Object.freeze({ ...sourcePublication }) }),
      asset,
      dependencies: freezeList(dependencies ?? this.resolveDependencies(asset)),
      worldMatrixM: freezeList(resolvedMatrix),
      exclusionVolumes: exclusionVolumes
        ? freezeExclusionVolumes(exclusionVolumes)
        : (previous?.exclusionVolumes ?? EMPTY_FROZEN_LIST),
      generation: ++this.#sceneGeneration,
      collisionGeneration: this.#sceneGeneration,
      dirty: true,
    });
    return ok(requireWaterValue(this.snapshot(guid)));
  }

  #bumpBodyState(body: AdmittedBody, bumpCollision = true): void {
    body.generation = ++this.#sceneGeneration;
    if (bumpCollision) body.collisionGeneration = body.generation;
    body.dirty = true;
    delete body.cachedSnapshot;
  }

  updateInstanceTransform(guid: string, worldMatrixM: readonly number[]): Result<void, WaterError> {
    const bodyResult = this.#requireBody(guid);
    if (!bodyResult.ok) return bodyResult;
    if (!isDenseFiniteVector(worldMatrixM, 16)) {
      return createWaterError(
        'invalid-source',
        'finite 4x4 Scene world matrix',
        'repair Scene Transform',
      );
    }
    this.#bakedGrids.delete(guid);
    bodyResult.value.worldMatrixM = freezeList(worldMatrixM);
    this.#bumpBodyState(bodyResult.value);
    return ok(undefined);
  }

  unmountBody(guid: string): Result<void, WaterError> {
    if (!this.#bodies.delete(guid)) {
      return createWaterError(
        'body-unregistered',
        `registered WaterBody ${guid}`,
        'mount Body before unmounting',
      );
    }
    this.#sortedBodyGuids = undefined;
    this.#zoneSlots.delete(guid);
    this.#bakedGrids.delete(guid);
    this.#sceneGeneration++;
    return ok(undefined);
  }

  setExclusionVolumes(
    guid: string,
    volumes: readonly WaterExclusionVolumeSnapshot[],
  ): Result<boolean, WaterError> {
    const bodyResult = this.#requireBody(guid);
    if (!bodyResult.ok) return bodyResult;
    bodyResult.value.exclusionVolumes = freezeExclusionVolumes(volumes);
    this.#bumpBodyState(bodyResult.value, false);
    return ok(true);
  }

  clearDirty(guid: string): void {
    const body = this.#bodies.get(guid);
    if (body?.dirty) {
      body.dirty = false;
      delete body.cachedSnapshot;
    }
  }

  bindZoneIndex(
    bodyGuid: string,
    zoneGuid: string,
    zoneGeneration: number,
    index: number,
  ): Result<void, WaterError> {
    const bodyResult = this.#requireBody(bodyGuid);
    if (!bodyResult.ok) return bodyResult;
    if (
      this.resolveZone(zoneGuid)?.generation !== zoneGeneration ||
      bodyResult.value.asset.zoneGuid !== zoneGuid
    ) {
      return createWaterError(
        'stale-generation',
        'current bound WaterZone generation',
        'rebind against live WaterZone',
      );
    }
    this.#zoneSlots.set(bodyGuid, { zoneGuid, zoneGeneration, index });
    return ok(undefined);
  }

  zoneIndex(bodyGuid: string, zoneGuid: string, zoneGeneration: number): number | undefined {
    const slot = this.#zoneSlots.get(bodyGuid);
    return slot?.zoneGuid === zoneGuid &&
      slot.zoneGeneration === zoneGeneration &&
      this.resolveZone(zoneGuid)?.generation === zoneGeneration
      ? slot.index
      : undefined;
  }

  #storeZoneGround(
    zoneGuid: string,
    snapshot: WaterZoneGroundSnapshot,
    pendingZoneGeneration?: number,
  ): WaterZoneGroundQuerySnapshot {
    const providers = freezeList(
      snapshot.providers.map(({ entity, terrainGuid, terrainVersion, worldMatrixM, boundsXZ }) =>
        Object.freeze({ entity, terrainGuid, terrainVersion, worldMatrixM, boundsXZ }),
      ),
    );
    const query: WaterZoneGroundQuerySnapshot = Object.freeze({
      zoneGuid: snapshot.zoneGuid,
      zoneGeneration: snapshot.zoneGeneration,
      generation: snapshot.generation,
      pending: pendingZoneGeneration === snapshot.zoneGeneration,
      dirty: snapshot.dirty,
      providers,
    });
    this.#zoneGround.set(zoneGuid, {
      snapshot,
      query,
      ...(pendingZoneGeneration === undefined ? {} : { pendingZoneGeneration }),
    });
    return query;
  }

  observeZoneGroundInputs(
    zoneGuid: string,
    zoneGeneration: number,
    providers: readonly WaterZoneTerrainProviderInput[],
  ): WaterZoneGroundSnapshot | undefined {
    return this.reconcileZoneGroundInputs(zoneGuid, zoneGeneration, providers)
      ? this.zoneGroundSnapshot(zoneGuid)
      : undefined;
  }

  reconcileZoneGroundInputs(
    zoneGuid: string,
    zoneGeneration: number,
    providers: readonly WaterZoneTerrainProviderInput[],
  ): WaterZoneGroundQuerySnapshot | undefined {
    if (
      this.resolveZone(zoneGuid)?.generation !== zoneGeneration ||
      !Array.isArray(providers) ||
      Array.from(providers).some((p) => !isValidTerrainProvider(p))
    ) {
      return undefined;
    }
    let ordered = providers;
    for (let i = 1; i < providers.length; i++) {
      if ((providers[i]?.entity ?? 0) < (providers[i - 1]?.entity ?? 0)) {
        ordered = [...providers].sort((left, right) => left.entity - right.entity);
        break;
      }
    }
    const current = this.#zoneGround.get(zoneGuid);
    if (
      current?.snapshot.zoneGeneration === zoneGeneration &&
      areListsEqual(current.snapshot.providers, ordered, sameTerrainProvider)
    ) {
      return current.query.pending
        ? this.#storeZoneGround(zoneGuid, current.snapshot)
        : current.query;
    }
    return this.#storeZoneGround(
      zoneGuid,
      Object.freeze({
        zoneGuid,
        zoneGeneration,
        generation: ++this.#sceneGeneration,
        providers: freezeList(ordered.map(detachTerrainProvider)),
        dirty: true,
      }),
    );
  }

  markZoneGroundInputsPending(zoneGuid: string, zoneGeneration: number): void {
    if (this.resolveZone(zoneGuid)?.generation !== zoneGeneration) return;
    const current = this.#zoneGround.get(zoneGuid);
    const snapshot =
      current?.snapshot.zoneGeneration === zoneGeneration
        ? current.snapshot
        : Object.freeze({
            zoneGuid,
            zoneGeneration,
            generation: ++this.#sceneGeneration,
            providers: EMPTY_FROZEN_LIST,
            dirty: true,
          });
    this.#storeZoneGround(zoneGuid, snapshot, zoneGeneration);
  }

  zoneGroundSnapshot(zoneGuid: string): WaterZoneGroundSnapshot | undefined {
    return this.#zoneGround.get(zoneGuid)?.snapshot;
  }

  zoneGroundQuerySnapshot(zoneGuid: string): WaterZoneGroundQuerySnapshot | undefined {
    return this.#zoneGround.get(zoneGuid)?.query;
  }

  invalidateZoneGround(
    zoneGuid: string,
    zoneGeneration: number,
  ): Result<WaterZoneGroundSnapshot, WaterError> {
    const current = this.#zoneGround.get(zoneGuid);
    if (
      !current ||
      this.resolveZone(zoneGuid)?.generation !== zoneGeneration ||
      current.snapshot.zoneGeneration !== zoneGeneration
    ) {
      return createWaterError(
        'stale-generation',
        'current Zone generation',
        'reconcile live Zone first',
      );
    }
    const nextSnapshot = Object.freeze({
      ...current.snapshot,
      generation: ++this.#sceneGeneration,
      collisionGeneration: this.#sceneGeneration,
      dirty: true,
    });
    this.#storeZoneGround(zoneGuid, nextSnapshot, current.pendingZoneGeneration);
    return ok(nextSnapshot);
  }

  acceptZoneGround(zoneGuid: string, groundGeneration: number): Result<boolean, WaterError> {
    const current = this.#zoneGround.get(zoneGuid);
    if (!current || current.snapshot.generation !== groundGeneration) {
      return createWaterError(
        'stale-generation',
        'current Zone ground generation',
        'accept latest ground generation',
      );
    }
    if (!current.snapshot.dirty) return ok(false);
    const cleanSnapshot = Object.freeze({ ...current.snapshot, dirty: false });
    this.#storeZoneGround(zoneGuid, cleanSnapshot, current.pendingZoneGeneration);
    return ok(true);
  }

  unobserveZoneGround(zoneGuid: string): void {
    this.#zoneGround.delete(zoneGuid);
    this.#cachedZoneBodySnapshots.delete(zoneGuid);
  }

  #evaluateZoneMeshReceipt(
    zoneGuid: string,
    zoneGeneration: number,
    zone: WaterZoneAsset,
    worldMatrixM: readonly number[],
    view: WaterMeshViewInput,
    persistWindow: boolean,
  ): Result<
    { readonly receipt: WaterMeshViewReceipt; readonly sourceGenerations: Record<string, number> },
    WaterError
  > {
    if (!waterMeshZoneTransformSupported(worldMatrixM)) {
      return createWaterError(
        'invalid-source',
        'axis-aligned WaterZone transform',
        'remove unsupported rotation/shear',
      );
    }
    const { minX, minZ, maxX, maxZ, zoneScaleX, zoneScaleZ } = projectZoneTransformDomain(
      zone,
      worldMatrixM,
    );

    const sourceGenerations: Record<string, number> = {};
    const meshBodies: WaterMeshBodyInput[] = [];
    for (const guid of this.#orderedBodyGuids()) {
      const body = this.#bodies.get(guid);
      if (!body || body.asset.zoneGuid !== zoneGuid || !body.asset.flags.affectsWaterMesh) {
        continue;
      }
      sourceGenerations[guid] = body.generation;
      meshBodies.push(buildMeshBodyInput(guid, body, meshBodies.length));
    }

    const viewKey = `${zoneGuid}\u0000${view.viewId}`;
    const viewWindow = createWaterZoneViewWindow(
      { guid: zoneGuid, generation: zoneGeneration, worldMatrixM, asset: zone },
      view.viewId,
      view.observerM,
      this.#sceneGeneration,
      this.#zoneViewWindows.get(viewKey),
    );
    if (persistWindow) this.#zoneViewWindows.set(viewKey, viewWindow);

    const followsViewWindow = zone.farMeshBoundary === 'view-window';
    const farInnerBounds = followsViewWindow
      ? resolveViewWindowInnerBounds(viewWindow, view.waterInfoBoundsXZ)
      : { minM: [minX, minZ] as const, maxM: [maxX, maxZ] as const };
    const far = resolveZoneFarConfig(zone, worldMatrixM, zoneScaleX, zoneScaleZ, farInnerBounds);

    const builtMesh = buildWaterMeshView(
      {
        zoneGuid,
        zoneGeneration,
        originXZ: viewWindow.meshOriginXZ,
        extentM: viewWindow.meshExtentXZ,
        tileSizeM: zone.tileSizeM * zoneScaleX,
        tessellationFactor: zone.tessellationFactor,
        lodScale: zone.lodScale,
        ...(far ? { far } : {}),
        bodies: meshBodies,
      },
      followsViewWindow ? { ...view, waterInfoBoundsXZ: farInnerBounds } : view,
    );
    if (!builtMesh.ok) {
      return createWaterError(
        'invalid-source',
        builtMesh.error.expected,
        builtMesh.error.hint,
        builtMesh.error.detail,
      );
    }
    return ok({ receipt: builtMesh.value, sourceGenerations });
  }

  buildZoneMeshView(
    zoneGuid: string,
    zoneGeneration: number,
    zone: WaterZoneAsset,
    view: WaterMeshViewInput,
  ): Result<WaterZoneMeshPublication, WaterError> {
    const liveZone = this.resolveZone(zoneGuid);
    if (!liveZone || liveZone.generation !== zoneGeneration) {
      return createWaterError(
        'stale-generation',
        'current WaterZone generation',
        'rebuild against live WaterZone',
      );
    }
    const evaluated = this.#evaluateZoneMeshReceipt(
      zoneGuid,
      zoneGeneration,
      zone,
      liveZone.worldMatrixM ?? IDENTITY_MATRIX,
      view,
      true,
    );
    if (!evaluated.ok) return evaluated;

    const viewKey = `${zoneGuid}\u0000${view.viewId}`;
    const publication: WaterZoneMeshPublication = Object.freeze({
      zoneGuid,
      zoneGeneration,
      waterInfoFormat: zone.waterInfo.format === 'rgba32f' ? 'rgba32float' : 'rgba16float',
      viewId: view.viewId,
      publicationGeneration: ++this.#publicationGeneration,
      sourceGenerations: Object.freeze(evaluated.value.sourceGenerations),
      current: true,
      receipt: evaluated.value.receipt,
    });
    this.#zoneMeshViews.set(viewKey, publication);
    this.#meshViewObservers.set(viewKey, [view.observerM[0], view.observerM[1], view.observerM[2]]);
    return ok(publication);
  }

  zoneMeshView(zoneGuid: string, viewId: string): WaterZoneMeshPublication | undefined {
    const publication = this.#zoneMeshViews.get(`${zoneGuid}\u0000${viewId}`);
    if (!publication) return undefined;
    const isCurrent =
      this.resolveZone(zoneGuid)?.generation === publication.zoneGeneration &&
      Object.entries(publication.sourceGenerations).every(
        ([guid, generation]) => this.#bodies.get(guid)?.generation === generation,
      );
    return isCurrent === publication.current
      ? publication
      : Object.freeze({ ...publication, current: isCurrent });
  }

  acceptWaterMeshView(zoneGuid: string, viewId: string, publicationGeneration: number): boolean {
    return (
      this.#zoneMeshViews.get(`${zoneGuid}\u0000${viewId}`)?.publicationGeneration ===
      publicationGeneration
    );
  }

  #retireMeshViews(
    shouldRetire: (entry: { readonly zoneGuid: string; readonly viewId: string }) => boolean,
  ): void {
    for (const [key, entry] of this.#zoneMeshViews) {
      if (shouldRetire(entry)) {
        this.#zoneMeshViews.delete(key);
        this.#meshViewObservers.delete(key);
      }
    }
    for (const [key, entry] of this.#zoneViewWindows) {
      if (shouldRetire(entry)) this.#zoneViewWindows.delete(key);
    }
  }

  retireWaterMeshView(viewId: string): void {
    this.#retireMeshViews((entry) => entry.viewId === viewId);
  }

  retireWaterMeshZone(zoneGuid: string): void {
    this.#retireMeshViews((entry) => entry.zoneGuid === zoneGuid);
    this.#cachedZoneBodySnapshots.delete(zoneGuid);
  }

  retireWaterMeshViewsExcept(activeViewIds: Iterable<string>): void {
    const activeSet = new Set(activeViewIds);
    this.#retireMeshViews((entry) => !activeSet.has(entry.viewId));
  }

  bodyGeneration(guid: string): number | undefined {
    return this.#bodies.get(guid)?.generation;
  }

  snapshot(guid: string): WaterBodySnapshot | undefined {
    const body = this.#bodies.get(guid);
    if (!body) return undefined;
    const liveZone = body.asset.zoneGuid ? this.resolveZone(body.asset.zoneGuid) : undefined;
    const zoneMatrix = liveZone ? (liveZone.worldMatrixM ?? IDENTITY_MATRIX) : undefined;
    const zoneUnchanged =
      body.cachedBinding !== undefined &&
      body.cachedZoneGeneration === liveZone?.generation &&
      areListsEqual(body.cachedZoneMatrix, zoneMatrix);
    if (body.cachedSnapshot && zoneUnchanged) return body.cachedSnapshot;

    if (!zoneUnchanged) {
      if (liveZone === undefined) delete body.cachedZoneGeneration;
      else body.cachedZoneGeneration = liveZone.generation;
      if (zoneMatrix === undefined) delete body.cachedZoneMatrix;
      else body.cachedZoneMatrix = freezeList(zoneMatrix);
      body.cachedBinding = resolveBodyZoneBinding(
        body.asset.zoneGuid,
        liveZone,
        body.cachedZoneMatrix,
      );
    }

    body.cachedSnapshot = Object.freeze({
      guid,
      sourceAssetGuid: body.sourceAssetGuid,
      ...(body.instanceEntity === undefined ? {} : { instanceEntity: body.instanceEntity }),
      worldMatrixM: body.worldMatrixM,
      sourceVersion: body.version,
      ...(body.sourcePublication === undefined
        ? {}
        : { sourcePublication: body.sourcePublication }),
      sceneGeneration: body.generation,
      collisionGeneration: body.collisionGeneration,
      exclusionVolumes: body.exclusionVolumes,
      asset: body.asset,
      binding: requireWaterValue(body.cachedBinding),
      dependencies: body.dependencies,
      dirty: body.dirty,
    });
    return body.cachedSnapshot;
  }

  snapshots(zone?: Pick<WaterZoneSnapshot, 'guid' | 'generation'>): readonly WaterBodySnapshot[] {
    if (this.#bodies.size === 0) {
      this.#cachedAllSnapshots = EMPTY_FROZEN_LIST;
      return EMPTY_FROZEN_LIST;
    }
    if (zone) {
      const allSnapshots = this.snapshots();
      const cachedZone = this.#cachedZoneBodySnapshots.get(zone.guid);
      if (
        cachedZone?.zoneGeneration === zone.generation &&
        cachedZone.sourceSnapshots === allSnapshots
      ) {
        return cachedZone.filtered;
      }
      const filtered = freezeList(
        allSnapshots.filter(
          (b) =>
            b.binding.kind === 'bound' &&
            b.binding.zoneGuid === zone.guid &&
            b.binding.zoneGeneration === zone.generation,
        ),
      );
      this.#cachedZoneBodySnapshots.set(zone.guid, {
        zoneGeneration: zone.generation,
        sourceSnapshots: allSnapshots,
        filtered,
      });
      return filtered;
    }

    const orderedGuids = this.#orderedBodyGuids();
    const previousAll = this.#cachedAllSnapshots;
    if (
      previousAll.length === orderedGuids.length &&
      orderedGuids.every((guid, i) => this.snapshot(guid) === previousAll[i])
    ) {
      return previousAll;
    }
    this.#cachedAllSnapshots = Object.freeze(
      orderedGuids.map((guid) => requireWaterValue(this.snapshot(guid))),
    );
    return this.#cachedAllSnapshots;
  }

  #resolveQueryBodyKey(guid: string): string | undefined {
    if (this.#bodies.has(guid)) return guid;
    const normalized = guid.toLowerCase();
    let matchedKey: string | undefined;
    for (const [instanceKey, body] of this.#bodies) {
      if (body.sourceAssetGuid.toLowerCase() === normalized) {
        if (matchedKey !== undefined) return undefined;
        matchedKey = instanceKey;
      }
    }
    return matchedKey;
  }

  queryBody(guid: string, query: WaterQueryInput): Result<WaterQueryResult, WaterError> {
    if (query.baked !== undefined) {
      return createWaterError(
        'invalid-query-flags',
        'WaterSystem-owned baked grid',
        'omit caller-supplied baked grid',
      );
    }
    const resolvedKey = this.#resolveQueryBodyKey(guid);
    const bodySnapshot = resolvedKey !== undefined ? this.snapshot(resolvedKey) : undefined;
    if (!bodySnapshot || resolvedKey === undefined) {
      return createWaterError(
        'body-unregistered',
        `registered WaterBody ${guid}`,
        'mount Body before querying, or pass bodyId from inspectWaterScene(world).bodies',
      );
    }
    const bakedEntry = this.#bakedGrids.get(resolvedKey);
    const queryWithBaked =
      bakedEntry?.bodyGeneration === bodySnapshot.sceneGeneration
        ? { ...query, baked: bakedEntry.source }
        : query;
    const zoneGround =
      bodySnapshot.binding.kind === 'bound'
        ? this.#zoneGround.get(bodySnapshot.binding.zoneGuid)?.query
        : undefined;
    const terrainSample = waterQueryNeedsTerrain(bodySnapshot, queryWithBaked)
      ? this.resolveTerrainQuery(bodySnapshot, zoneGround, queryWithBaked.positionM)
      : undefined;
    return queryWaterBodySnapshot(bodySnapshot, queryWithBaked, terrainSample);
  }

  publishBakedQueryGrid(
    guid: string,
    bodyGeneration: number,
    publication: WaterBakedQueryPublication,
  ): Result<void, WaterError> {
    const bodyResult = this.#requireBody(guid, bodyGeneration);
    if (!bodyResult.ok) return bodyResult;
    if (!isValidBakedQueryGrid(publication.grid)) {
      return createWaterError(
        'invalid-source',
        'valid WaterBakedQueryGrid',
        'repair baked query grid',
      );
    }
    this.#bakedGrids.set(guid, {
      bodyGeneration,
      source: Object.freeze({
        enabled: publication.enabled,
        componentValid: publication.componentValid,
        dataValid: publication.dataValid,
        grid: snapshotWaterBakedQueryGrid(publication.grid),
      }),
    });
    return ok(undefined);
  }

  clearBakedQueryGrid(guid: string, bodyGeneration: number): Result<boolean, WaterError> {
    const bodyResult = this.#requireBody(guid, bodyGeneration);
    return bodyResult.ok ? ok(this.#bakedGrids.delete(guid)) : bodyResult;
  }

  hasBakedQueryGrid(guid: string, bodyGeneration: number): boolean {
    const bakedEntry = this.#bakedGrids.get(guid);
    return Boolean(
      bakedEntry?.bodyGeneration === bodyGeneration &&
        bakedEntry.source.enabled &&
        bakedEntry.source.dataValid,
    );
  }

  bakedQueryGrid(guid: string, bodyGeneration?: number): WaterBakedQueryGrid | undefined {
    const bakedEntry = this.#bakedGrids.get(guid);
    if (!bakedEntry) return undefined;
    return bodyGeneration === undefined || bakedEntry.bodyGeneration === bodyGeneration
      ? bakedEntry.source.grid
      : undefined;
  }

  #evaluateViewState(
    view: WaterViewInput,
    previouslyUnderwater = false,
    isBodyRendered?: (body: WaterBodySnapshot) => boolean,
  ): Result<WaterViewState, WaterViewError> {
    return selectWaterView({
      view,
      sceneGeneration: this.#sceneGeneration,
      bodies: this.snapshots(),
      previouslyUnderwater,
      ...(isBodyRendered ? { isBodyRendered } : {}),
      queryBody: (guid, query) => this.queryBody(guid, query),
    });
  }

  updateViewState(
    view: WaterViewInput,
    second?: ((body: WaterBodySnapshot) => boolean) | unknown,
    third?: (body: WaterBodySnapshot) => boolean,
  ): Result<WaterViewState, WaterViewError> {
    const isBodyRendered =
      typeof second === 'function' ? (second as (body: WaterBodySnapshot) => boolean) : third;
    const previous = this.#viewStates.get(view.viewId);
    const previouslyUnderwater = previous?.ok
      ? previous.value.visualPpActive || previous.value.audioUnderwater
      : false;
    const selected = this.#evaluateViewState(view, previouslyUnderwater, isBodyRendered);
    this.#viewStates.set(view.viewId, selected);
    this.#viewInputs.set(view.viewId, view);
    return selected;
  }

  viewState(viewId: string): Result<WaterViewState, WaterViewError> | undefined {
    return this.#viewStates.get(viewId);
  }

  releaseViewState(viewId: string): void {
    this.#viewStates.delete(viewId);
    this.#viewInputs.delete(viewId);
  }

  #resolveInspectedViewId(requestedViewId?: string): string | undefined {
    if (requestedViewId !== undefined) return requestedViewId;
    let selectedViewId: string | undefined;
    for (const viewId of this.#viewStates.keys()) selectedViewId = viewId;
    if (selectedViewId === undefined) {
      for (const pub of this.#zoneMeshViews.values()) selectedViewId = pub.viewId;
    }
    return selectedViewId;
  }

  #isObserverExcluded(positionM: Vec3, timeSeconds: number): boolean {
    for (const body of this.snapshots()) {
      if (body.exclusionVolumes.length === 0) continue;
      const result = this.queryBody(body.guid, {
        positionM,
        flags: WaterQueryFlags.ComputeLocation,
        timeSeconds,
      });
      if (result.ok && result.value.excluded) return true;
    }
    return false;
  }

  #summarizeViewInspection(
    viewState: WaterViewState | undefined,
    zoneReceipts: Iterable<{
      readonly zoneGuid: string;
      readonly receipt: WaterMeshViewReceipt;
      readonly requireNonEmptyForActiveZone: boolean;
    }>,
    observerPositionM: Vec3 | undefined,
    timeSeconds: number,
    fallbackZoneId: string | null = null,
  ): WaterSystemViewInspection {
    const selectedBody = viewState?.selectedBody
      ? this.snapshot(viewState.selectedBody)
      : undefined;
    let activeZoneId: string | null =
      selectedBody?.binding.kind === 'bound' ? selectedBody.binding.zoneGuid : null;
    let visibleTileCount = 0;
    const distinctLods = new Set<number>();

    for (const { zoneGuid, receipt, requireNonEmptyForActiveZone } of zoneReceipts) {
      if (
        activeZoneId === null &&
        (!requireNonEmptyForActiveZone || receipt.instances.length > 0)
      ) {
        activeZoneId = zoneGuid;
      }
      visibleTileCount += receipt.instances.length;
      for (const instance of receipt.instances) distinctLods.add(instance.lod0);
    }
    activeZoneId ??= fallbackZoneId;

    const cameraExcluded =
      observerPositionM !== undefined
        ? this.#isObserverExcluded(observerPositionM, timeSeconds)
        : false;
    const cameraSubmerged =
      !cameraExcluded &&
      Boolean(viewState && (viewState.audioUnderwater || viewState.intersection === 'underwater'));
    return {
      activeZoneId,
      cameraSubmerged,
      cameraExcluded,
      visibleTileCount,
      lodCount: distinctLods.size,
    };
  }

  inspectView(requestedViewId?: string): WaterSystemViewInspection {
    const targetViewId = this.#resolveInspectedViewId(requestedViewId);
    if (targetViewId === undefined) return { ...EMPTY_VIEW_INSPECTION };

    const viewStateResult = this.#viewStates.get(targetViewId);
    const receipts: {
      readonly zoneGuid: string;
      readonly receipt: WaterMeshViewReceipt;
      readonly requireNonEmptyForActiveZone: boolean;
    }[] = [];
    let fallbackObserverM: Vec3 | undefined;
    for (const [viewKey, publication] of this.#zoneMeshViews) {
      if (publication.viewId !== targetViewId) continue;
      fallbackObserverM ??= this.#meshViewObservers.get(viewKey);
      receipts.push({
        zoneGuid: publication.zoneGuid,
        receipt: publication.receipt,
        requireNonEmptyForActiveZone: false,
      });
    }
    const viewInput = this.#viewInputs.get(targetViewId);
    return this.#summarizeViewInspection(
      viewStateResult?.ok ? viewStateResult.value : undefined,
      receipts,
      viewInput?.positionM ?? fallbackObserverM,
      viewInput?.timeSeconds ?? 0,
    );
  }

  inspectViewAt(observerM: Vec3, timeSeconds = 0): WaterSystemViewInspection {
    if (!isDenseFiniteVector(observerM, 3)) return this.inspectView();
    const safeTimeSeconds = finite(timeSeconds) ? timeSeconds : 0;
    const evaluatedView = this.#evaluateViewState({
      viewId: 'inspect',
      traceGeneration: 1,
      positionM: observerM,
      timeSeconds: safeTimeSeconds,
      nearPlaneCornerDistanceM: 0.1,
      postProcessEnabled: true,
    });
    const zones = this.zoneSnapshots();
    const receipts = zones.flatMap((zoneSnapshot) => {
      const evaluated = this.#evaluateZoneMeshReceipt(
        zoneSnapshot.guid,
        zoneSnapshot.generation,
        zoneSnapshot.asset,
        zoneSnapshot.worldMatrixM,
        { viewId: 'inspect', observerM },
        false,
      );
      return evaluated.ok
        ? [
            {
              zoneGuid: zoneSnapshot.guid,
              receipt: evaluated.value.receipt,
              requireNonEmptyForActiveZone: true,
            },
          ]
        : [];
    });
    return this.#summarizeViewInspection(
      evaluatedView.ok ? evaluatedView.value : undefined,
      receipts,
      observerM,
      safeTimeSeconds,
      zones[0]?.guid ?? null,
    );
  }

  materialSourceBodies(
    materialGuid: string,
  ): readonly Readonly<{ guid: string; generation: number }>[] {
    const normalizedGuid = materialGuid.toLowerCase();
    const visitedGuids = new Set<string>();
    const owners: Readonly<{ guid: string; generation: number }>[] = [];
    const recordOwner = (guid?: string) => {
      if (!guid || visitedGuids.has(guid)) return;
      const body = this.#bodies.get(guid);
      if (body) {
        visitedGuids.add(guid);
        owners.push(Object.freeze({ guid, generation: body.generation }));
      }
    };

    for (const [guid, body] of this.#bodies) {
      if (
        WATER_MATERIAL_SLOTS.some(
          ([, field]) => body.asset[field]?.toLowerCase() === normalizedGuid,
        )
      ) {
        recordOwner(guid);
      }
    }
    for (const publication of this.#zoneMeshViews.values()) {
      for (const instance of publication.receipt.instances) {
        if (instance.materialKey.toLowerCase() === normalizedGuid) {
          recordOwner(instance.ownerGuid);
          recordOwner(instance.transitionBodyGuid);
        }
      }
    }
    return freezeList(owners);
  }

  materialStatuses(
    guid: string,
    resolveReference: WaterMaterialReferenceResolver,
  ): readonly WaterMaterialSlotStatus[] {
    const body = this.#bodies.get(guid);
    if (!body) return EMPTY_FROZEN_LIST;
    const statuses = WATER_MATERIAL_SLOTS.flatMap(([slot, field]) => {
      const materialGuid = body.asset[field];
      if (!materialGuid) return [];
      const resolution = resolveReference(materialGuid);
      const material =
        resolution.kind === 'valid'
          ? Object.freeze({
              form: 'root' as const,
              ...(resolution.asset.surface ? { surfaceModel: resolution.asset.surface.model } : {}),
              passes: Object.freeze(resolution.asset.passes?.map((pass) => pass.name) ?? []),
            })
          : undefined;
      const abiSupported =
        resolution.kind === 'valid' &&
        resolution.publishedPasses?.some((pass) => isPassSlotSupported(slot, pass)) === true;

      return [
        Object.freeze({
          slot,
          guid: materialGuid,
          reference: resolution.kind,
          ...(material
            ? {
                material,
                ...(abiSupported ? {} : { missingAbi: WATER_MISSING_MATERIAL_ABI[slot] }),
              }
            : {}),
          waterAbi: abiSupported ? ('supported' as const) : ('unsupported' as const),
        }),
      ];
    });
    return freezeList(statuses);
  }
}

export function createWaterRenderSource(water: WaterSystem): WaterRenderSource {
  return {
    get sceneGeneration() {
      return water.sceneGeneration;
    },
    forEachBody(visit) {
      for (const body of water.snapshots()) {
        const bound = body.binding.kind === 'bound';
        visit(
          body.instanceEntity,
          body.sceneGeneration,
          bound ? body.binding.zoneGuid : undefined,
          bound ? body.binding.zoneGeneration : 0,
        );
      }
    },
    dependencyGuids() {
      const guids = new Set<string>();
      for (const body of water.snapshots()) {
        for (const dep of body.dependencies) {
          if (dep.status === 'valid') guids.add(dep.guid);
        }
      }
      for (const zone of water.zoneSnapshots()) {
        if (zone.asset.farMaterialGuid) guids.add(zone.asset.farMaterialGuid);
      }
      return [...guids].sort();
    },
    materialOwner(entity, worldIdentity) {
      const bodySnapshot = water.snapshot(`scene-entity:${entity}`);
      if (!bodySnapshot || bodySnapshot.asset.flags.affectsWaterMesh) return undefined;
      const bound = bodySnapshot.binding.kind === 'bound';
      return {
        guid: bodySnapshot.guid,
        generation: bodySnapshot.sceneGeneration,
        worldIdentity,
        zoneGeneration: bound ? bodySnapshot.binding.zoneGeneration : 0,
        ...(bound ? { zoneGuid: bodySnapshot.binding.zoneGuid } : {}),
      };
    },
    materialSourceBodies: (materialGuid) => water.materialSourceBodies(materialGuid),
    hasBakedQueryGrid: (guid, generation) => water.hasBakedQueryGrid(guid, generation),
    materialDependencyPending: (guid, generation, materialGuid) => {
      const bodySnapshot = water.snapshot(guid);
      const normalizedGuid = materialGuid.toLowerCase();
      return Boolean(
        bodySnapshot?.sceneGeneration === generation &&
          bodySnapshot.dependencies.some(
            (dep) =>
              dep.kind === 'material' &&
              dep.guid.toLowerCase() === normalizedGuid &&
              dep.status === 'pending',
          ),
      );
    },
  };
}
