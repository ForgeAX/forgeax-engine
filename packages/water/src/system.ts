import type { PhysicsWorld } from '@forgeax/engine-physics';
import {
  canonicalJson,
  encodeBase64,
  err,
  isCurrentOutputPostProcessAbi,
  isMaterialDeformationProgramAbi,
  isMaterialProgramSystemInputs,
  isMaterialSurfaceModel,
  ok,
  type Result,
} from '@forgeax/engine-types';
import {
  type WaterAdvancedError,
  type WaterAdvancedRecipe,
  WaterAdvancedSimulation,
  waterAdvancedOutputNames,
} from './advanced-simulation.js';
import { copyFrozenWaterPayload, hasWaterMaterialSlots } from './asset-payload.js';
import { waterBodyRenderBounds } from './body-geometry.js';
import {
  snapshotWaterBakedQueryGrid,
  snapshotWaterBakedQueryLineage,
  type Vec2,
  WATER_MISSING_MATERIAL_ABI,
  type WaterBakedQueryGrid,
  type WaterBakedQueryPublication,
  type WaterBodyAsset,
  type WaterBodySnapshot,
  type WaterDependencyArrayKind,
  type WaterDependencySnapshot,
  type WaterDirtyKind,
  type WaterError,
  type WaterExclusionVolumeSnapshot,
  type WaterMaterialSlotStatus,
  type WaterOperationObserver,
  type WaterOutputAvailability,
  type WaterOutputReceipt,
  type WaterQueryInput,
  type WaterQueryResult,
  type WaterSnapshotLease,
  type WaterSurfaceSourceDescriptor,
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
  inverseTransformPoint,
  pointBoundsXZ,
  transformPoint,
  waterMeshBodyTransformSupported,
  waterMeshZoneTransformSupported,
} from './mesh-transforms.js';
import { WaterOceanPatch } from './ocean-patch.js';
import { beginWaterOperation, endWaterOperation } from './operation-observation.js';
import {
  preparedWaterQueryNeedsTerrain,
  queryPreparedWaterBodySnapshot,
  queryWaterBodySnapshot,
  readonlySetView,
  type WaterQueryBodySnapshot,
} from './query.js';
import type { WaterResidualQueryBinding, WaterResidualQuerySource } from './query-residual.js';
import { prepareWaterQuerySpline, type WaterQuerySplinePreparation } from './query-spline.js';
import { requireWaterValue } from './required-value.js';
import { registerWaterSystemInternalAccess } from './system-internal.js';
import { validateWaterRuntimeBody, waterRiverBakeGeometryProjectionHash } from './validate.js';
import {
  finite,
  finiteVec,
  hasText,
  isRecord,
  positive,
  safeInt,
  vec,
} from './validation-schema.js';
import {
  selectPreparedWaterView,
  WATER_DEFAULT_UNDERWATER_TRACE_FILTER_MASK,
  type WaterViewAudioTransition,
  type WaterViewError,
  type WaterViewInput,
  type WaterViewState,
} from './view-state.js';
import {
  type WaterMeshBodyInput,
  type WaterMeshBuildInput,
  WaterMeshViewBuilder,
  type WaterMeshViewInput,
  type WaterMeshViewReceipt,
} from './water-mesh.js';
import {
  buildPreparedWaterWaveUploadBody,
  buildWaterWaveUploadPlan as packWaterWaveUploadPlan,
  prepareWaterBodyWaves,
  type WaterBodyWavePreparation,
  type WaterWaveUploadBody,
  type WaterWaveUploadPlan,
  type WaterWaveUploadSnapshotContext,
  waterBodyWaveOriginXZ,
} from './waves.js';
import { createWaterZoneViewWindow, type WaterZoneViewWindow } from './zone-view-window.js';

function initialDirty(asset: WaterBodyAsset): Set<WaterDirtyKind> {
  const dirty = new Set<WaterDirtyKind>(['geometry', 'query']);
  invalidateBodySurfaces(asset, dirty);
  if (asset.collision.enabled) dirty.add('collision');
  if (hasWaterMaterialSlots(asset)) dirty.add('material');
  return dirty;
}
function invalidateBodySurfaces(asset: WaterBodyAsset, dirty: Set<WaterDirtyKind>): void {
  if (asset.flags.affectsWaterInfo) dirty.add('waterInfo');
  if (asset.flags.affectsWaterMesh) dirty.add('waterMesh');
  if (asset.flags.affectsLandscape) dirty.add('terrainBrush');
}
const OUTPUT_KINDS: readonly WaterDirtyKind[] = [
  'geometry',
  'waterInfo',
  'waterMesh',
  'terrainBrush',
  'collision',
  'query',
  'material',
];
function outputGenerations(
  generation: number,
  previous?: ReadonlyMap<WaterDirtyKind, number>,
  changed: Iterable<WaterDirtyKind> = OUTPUT_KINDS,
): Map<WaterDirtyKind, number> {
  const result = new Map<WaterDirtyKind, number>();
  for (const kind of OUTPUT_KINDS) result.set(kind, previous?.get(kind) ?? generation);
  if (previous) for (const kind of changed) result.set(kind, generation);
  return result;
}
function sameBakedQueryGridFields(left: WaterBakedQueryGrid, right: WaterBakedQueryGrid): boolean {
  return (
    left.width === right.width &&
    left.height === right.height &&
    left.originY === right.originY &&
    left.originXZ[0] === right.originXZ[0] &&
    left.originXZ[1] === right.originXZ[1] &&
    left.spacingXZ[0] === right.spacingXZ[0] &&
    left.spacingXZ[1] === right.spacingXZ[1] &&
    left.samples.length === right.samples.length &&
    left.samples.every((sample, index) => Object.is(sample, right.samples[index]))
  );
}
function sameBakedQueryGrid(left: WaterBakedQueryGrid, right: WaterBakedQueryGrid): boolean {
  return (
    sameBakedQueryGridFields(left, right) &&
    canonicalJson(left.lineage ?? null) === canonicalJson(right.lineage ?? null)
  );
}
function bodyOutputStatus(
  body: Admitted,
  kind: WaterDirtyKind,
  zoneBound: boolean,
): WaterOutputAvailability {
  const asset = body.asset;
  switch (kind) {
    case 'waterInfo':
    case 'waterMesh':
      if (!(kind === 'waterInfo' ? asset.flags.affectsWaterInfo : asset.flags.affectsWaterMesh))
        return 'not-requested';
      if (!zoneBound) return 'zone-unbound';
      break;
    case 'terrainBrush':
      if (!asset.flags.affectsLandscape) return 'not-requested';
      break;
    case 'collision':
      if (!asset.collision.enabled) return 'not-requested';
      break;
    case 'material':
      if (!hasWaterMaterialSlots(asset)) return 'not-requested';
      break;
  }
  const receipt = body.acceptedOutputs.get(kind);
  if (!receipt) return 'unsupported';
  return body.dirty.has(kind) || receipt.outputGeneration !== body.outputGenerations.get(kind)
    ? 'stale'
    : 'ready';
}
/** Admitted Body fields contain only finite JSON scalars, closed records and arrays. */
function sameWaterField(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left == null || right == null) return left == null && right == null;
  if (typeof left !== 'object' || typeof right !== 'object') return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let i = 0; i < left.length; i++) {
      if (i in left !== i in right || !sameWaterField(left[i], right[i])) return false;
    }
    return true;
  }
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys) {
    if (
      !Object.hasOwn(right, key) ||
      !sameWaterField(
        (left as Record<string, unknown>)[key],
        (right as Record<string, unknown>)[key],
      )
    )
      return false;
  }
  return true;
}
function sameNumberSequence(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false;
  return true;
}
function isFiniteNumberSequence(values: readonly number[]): boolean {
  for (let index = 0; index < values.length; index++)
    if (!Number.isFinite(values[index])) return false;
  return true;
}
function sameZoneGroundProviderRoster(
  current: readonly WaterZoneTerrainProviderInput[],
  previous: readonly WaterZoneTerrainProviderInput[],
): boolean {
  if (current.length !== previous.length) return false;
  let ordered = current;
  for (let index = 1; index < current.length; index++) {
    const before = current[index - 1];
    const after = current[index];
    if (before === undefined || after === undefined) return false;
    if (before.entity > after.entity) {
      ordered = [...current].sort((left, right) => left.entity - right.entity);
      break;
    }
  }
  for (let index = 0; index < ordered.length; index++) {
    const provider = ordered[index];
    const retained = previous[index];
    if (
      provider === undefined ||
      retained === undefined ||
      provider.entity !== retained.entity ||
      provider.terrainGuid !== retained.terrainGuid ||
      provider.terrainVersion !== retained.terrainVersion ||
      !sameNumberSequence(provider.worldMatrixM, retained.worldMatrixM) ||
      !sameNumberSequence(provider.boundsXZ.minM, retained.boundsXZ.minM) ||
      !sameNumberSequence(provider.boundsXZ.maxM, retained.boundsXZ.maxM)
    )
      return false;
  }
  return true;
}
const BODY_GEOMETRY_FIELDS = [
  'type',
  'spline',
  'baseHeightM',
  'maxWaveHeightM',
  'maxWaveHeightOffsetM',
  'channelDepthM',
  'queryFootprint',
  'oceanExtentM',
  'oceanCenterM',
  'geometryCook',
] as const satisfies readonly (keyof WaterBodyAsset)[];
function bodyGeometryChanged(previous: WaterBodyAsset, asset: WaterBodyAsset): boolean {
  return (
    BODY_GEOMETRY_FIELDS.some((field) => !sameWaterField(previous[field], asset[field])) ||
    previous.geometrySnapshot?.queryFootprint.digest !==
      asset.geometrySnapshot?.queryFootprint.digest
  );
}
const BODY_MESH_MATERIAL_FIELDS = [
  'surfaceMaterialGuid',
  'riverToLakeTransitionMaterialGuid',
  'riverToOceanTransitionMaterialGuid',
  'lodMaterialGuid',
] as const satisfies readonly (keyof WaterBodyAsset)[];
function surfaceOutputChanged(before: boolean, after: boolean, inputChanged: boolean): boolean {
  return before !== after || (after && inputChanged);
}
function collisionSourceChanged(before: WaterBodyAsset, asset: WaterBodyAsset): boolean {
  return (
    before.type !== asset.type ||
    !sameWaterField(before.collision, asset.collision) ||
    before.geometrySnapshot?.collisionDescriptor?.digest !==
      asset.geometrySnapshot?.collisionDescriptor?.digest
  );
}
function meshRenderChanged(
  before: WaterBodyAsset,
  asset: WaterBodyAsset,
  render: boolean,
  meshMaterial: boolean,
): boolean {
  return (
    render ||
    meshMaterial ||
    before.customMeshOverrideGuid !== asset.customMeshOverrideGuid ||
    !sameWaterField(before.transitionContinuity, asset.transitionContinuity)
  );
}
function waterRenderChanged(before: WaterBodyAsset, asset: WaterBodyAsset, wave: boolean): boolean {
  return (
    wave ||
    before.zoneGuid !== asset.zoneGuid ||
    before.fixedWaterDepthM !== asset.fixedWaterDepthM ||
    !sameWaterField(before.renderOptions, asset.renderOptions)
  );
}
function waterQueryChanged(before: WaterBodyAsset, asset: WaterBodyAsset, wave: boolean): boolean {
  return (
    wave ||
    before.overlapPriority !== asset.overlapPriority ||
    !sameWaterField(before.underwaterSettings, asset.underwaterSettings) ||
    before.geometrySnapshot?.queryVolume.digest !== asset.geometrySnapshot?.queryVolume.digest
  );
}
function reloadChanges(
  previous: Admitted,
  asset: WaterBodyAsset,
  geometryChanged: boolean,
): Set<WaterDirtyKind> {
  const before = previous.asset;
  const changed = new Set<WaterDirtyKind>();
  const dilation = before.shapeDilationM !== asset.shapeDilationM;
  const height = before.heightOffsetM !== asset.heightOffsetM;
  const wave =
    geometryChanged ||
    height ||
    before.waveSetGuid !== asset.waveSetGuid ||
    !sameWaterField(before.waveBounds, asset.waveBounds);
  const render = waterRenderChanged(before, asset, wave);
  const meshMaterial = BODY_MESH_MATERIAL_FIELDS.some((field) => before[field] !== asset[field]);
  const infoMaterial = before.waterInfoMaterialGuid !== asset.waterInfoMaterialGuid;
  const geometryOutput = geometryChanged || dilation;
  if (geometryOutput) changed.add('geometry');
  if (waterQueryChanged(before, asset, wave)) changed.add('query');
  const flags = asset.flags;
  const prior = before.flags;
  if (
    surfaceOutputChanged(
      prior.affectsWaterInfo,
      flags.affectsWaterInfo,
      render || dilation || infoMaterial,
    )
  )
    changed.add('waterInfo');
  if (
    prior.affectsWaterMesh !== flags.affectsWaterMesh ||
    (flags.affectsWaterMesh && meshRenderChanged(before, asset, render, meshMaterial))
  )
    changed.add('waterMesh');
  if (
    surfaceOutputChanged(prior.affectsLandscape, flags.affectsLandscape, geometryOutput || height)
  )
    changed.add('terrainBrush');
  if (collisionSourceChanged(before, asset)) changed.add('collision');
  if (
    meshMaterial ||
    infoMaterial ||
    before.underwaterPostProcessMaterialGuid !== asset.underwaterPostProcessMaterialGuid
  )
    changed.add('material');
  return changed;
}
function buildZoneMeshBodyInput(
  guid: string,
  body: Admitted,
  insertionOrder: number,
): WaterMeshBodyInput {
  const { asset, worldMatrixM: m } = body;
  const localY = asset.baseHeightM + (asset.type === 'ocean' ? (asset.heightOffsetM ?? 0) : 0);
  const ringXZ = (points: readonly Vec2[]) =>
    points.map((p): Vec2 => {
      const t = transformPoint(m, [p[0], localY, p[1]]);
      return [t[0], t[2]];
    });
  const footprint =
    asset.type === 'lake' && asset.geometrySnapshot?.collisionDescriptor?.footprint
      ? asset.geometrySnapshot.collisionDescriptor.footprint
      : asset.geometrySnapshot?.queryFootprint;
  const polygonRings =
    asset.type === 'custom' && asset.geometrySnapshot?.waterMeshFootprint
      ? asset.geometrySnapshot.waterMeshFootprint.rings.map(ringXZ)
      : undefined;
  const polygon =
    asset.type === 'custom' && polygonRings
      ? undefined
      : footprint
        ? { outer: ringXZ(footprint.outer), holes: footprint.holes.map(ringXZ) }
        : asset.type === 'lake'
          ? { outer: ringXZ(asset.queryFootprint), holes: [] }
          : undefined;
  const baseHeightM = transformPoint(m, [0, localY, 0])[1];
  const worldYBounds = projectBodyVerticalBounds(body, baseHeightM);
  const transitionMaterials = {
    ...(asset.riverToLakeTransitionMaterialGuid
      ? { lake: asset.riverToLakeTransitionMaterialGuid }
      : {}),
    ...(asset.riverToOceanTransitionMaterialGuid
      ? { ocean: asset.riverToOceanTransitionMaterialGuid }
      : {}),
  };
  return {
    guid,
    generation: body.generation,
    type: asset.type,
    visible: asset.renderOptions?.visible !== false,
    affectsWaterMesh: asset.flags.affectsWaterMesh,
    priority: asset.overlapPriority,
    insertionOrder,
    materialKey: asset.surfaceMaterialGuid,
    waveOriginXZ: waterBodyWaveOriginXZ(body),
    ...(Object.keys(transitionMaterials).length > 0 ? { transitionMaterials } : {}),
    ...(asset.transitionContinuity === undefined
      ? {}
      : {
          transitionContinuity: {
            centerXZ: (() => {
              const p = transformPoint(m, requireWaterValue(asset.spline.points.at(-1)).positionM);
              return [p[0], p[2]] as const;
            })(),
            reachM: asset.transitionContinuity.reachM,
            blendWidthM: asset.transitionContinuity.blendWidthM,
          },
        }),
    baseHeightM,
    maxWaveHeightM: asset.maxWaveHeightM,
    worldYBounds,
    ...(polygon ? { polygon } : {}),
    ...(polygonRings ? { polygonRings } : {}),
  };
}

function projectBodyVerticalBounds(body: Admitted, baseHeightM: number): readonly [number, number] {
  const { asset, worldMatrixM: m } = body;
  const meshGuids =
    asset.type === 'river'
      ? (asset.riverSegmentMeshGuids ?? [])
      : asset.type === 'custom'
        ? [asset.customMeshOverrideGuid]
        : [asset.visibleMeshGuid];
  const meshPositions = body.dependencies.flatMap((d) => {
    if (d.status !== 'valid' || !meshGuids.includes(d.guid)) return [];
    const mesh = waterDependencyMeshView(d.payload, d.payloadArrayKinds);
    return mesh ? [mesh.position] : [];
  });
  const renderBounds = waterBodyRenderBounds(asset, m, meshPositions);
  const wave = asset.maxWaveHeightM;
  if (renderBounds) return [renderBounds.componentYM[0] - wave, renderBounds.componentYM[1] + wave];
  if (asset.type === 'river' && asset.geometrySnapshot) {
    const { queryVolume, queryFootprint } = asset.geometrySnapshot;
    const xY = requireWaterValue(m[1]),
      yY = requireWaterValue(m[5]),
      zY = requireWaterValue(m[9]),
      oY = requireWaterValue(m[13]);
    let minY = Infinity,
      maxY = -Infinity;
    for (const ring of [queryFootprint.outer, ...queryFootprint.holes])
      for (const [x, z] of ring) {
        const a = xY * x + yY * queryVolume.minimumYM + zY * z + oY;
        const b = xY * x + yY * queryVolume.maximumYM + zY * z + oY;
        minY = Math.min(minY, a, b);
        maxY = Math.max(maxY, a, b);
      }
    if (minY !== Infinity || maxY !== -Infinity) return [minY - wave, maxY + wave];
  }
  return [baseHeightM - wave, baseHeightM + wave];
}

function projectZoneMeshDomain(zone: WaterZoneAsset, worldMatrix: readonly number[]) {
  if (!waterMeshZoneTransformSupported(worldMatrix))
    return waterErr(
      'invalid-source',
      'an axis-aligned WaterZone transform with equal nonzero X/Z scale supported by the square WaterMesh tile ABI',
      'remove Zone rotation/pitch/roll and use uniform horizontal scale before building WaterMesh tiles',
    );
  const hx = zone.extentM.spanXM / 2,
    hz = zone.extentM.spanZM / 2;
  const corners = [
    [-hx, 0, -hz],
    [hx, 0, -hz],
    [hx, 0, hz],
    [-hx, 0, hz],
  ].map((p) => transformPoint(worldMatrix, p as [number, number, number]));
  const [minX, minZ, maxX, maxZ] = pointBoundsXZ(corners, 2);
  return ok({
    worldMatrix,
    originXZ: [minX, minZ] as const,
    extentX: maxX - minX,
    extentZ: maxZ - minZ,
    maxX,
    maxZ,
  });
}

function viewWindowInnerBounds(
  window: WaterZoneViewWindow,
  bounds?: WaterMeshViewInput['waterInfoBoundsXZ'],
): Readonly<{ minM: Vec2; maxM: Vec2 }> {
  return {
    minM: [
      Math.max(
        window.meshOriginXZ[0],
        window.centerXZ[0] - window.extentXZ[0] / 2,
        bounds?.minM[0] ?? -Infinity,
      ),
      Math.max(
        window.meshOriginXZ[1],
        window.centerXZ[1] - window.extentXZ[1] / 2,
        bounds?.minM[1] ?? -Infinity,
      ),
    ],
    maxM: [
      Math.min(
        window.meshOriginXZ[0] + window.meshExtentXZ[0],
        window.centerXZ[0] + window.extentXZ[0] / 2,
        bounds?.maxM[0] ?? Infinity,
      ),
      Math.min(
        window.meshOriginXZ[1] + window.meshExtentXZ[1],
        window.centerXZ[1] + window.extentXZ[1] / 2,
        bounds?.maxM[1] ?? Infinity,
      ),
    ],
  };
}

const IDENTITY_MATRIX = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
function copyFrozenSnapshot<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') return value;
  const object = value as object;
  const previous = seen.get(object);
  if (previous !== undefined) return previous as T;
  if (ArrayBuffer.isView(object)) {
    const view = object as ArrayBufferView & {
      slice?: () => unknown;
    };
    if (typeof view.slice === 'function') return view.slice() as T;
    const copy = new DataView(
      view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength),
    );
    seen.set(object, copy);
    return copy as T;
  }
  if (object instanceof ArrayBuffer) return object.slice(0) as T;
  const copy: object = Array.isArray(object) ? [] : Object.create(Object.getPrototypeOf(object));
  seen.set(object, copy);
  for (const key of Reflect.ownKeys(object))
    (copy as Record<PropertyKey, unknown>)[key] = copyFrozenSnapshot(
      (object as Record<PropertyKey, unknown>)[key],
      seen,
    );
  return Object.freeze(copy) as T;
}
const waterErr = (
  code: WaterError['code'],
  expected: string,
  hint: string,
  detail?: unknown,
): Result<never, WaterError> =>
  err({ code, expected, hint, ...(detail === undefined ? {} : { detail }) });

const nonnegInt = safeInt();
const posVec2 = vec(2, positive);
const posVec3 = vec(3, positive);
const validConsumerReceipt = (
  receipt: { readonly generation: number; readonly digest: string } | undefined,
): boolean => Boolean(receipt && nonnegInt(receipt.generation) && hasText(receipt.digest));

function isValidBakedGridPublication(publication: WaterBakedQueryPublication): boolean {
  const grid = isRecord(publication) ? publication.grid : undefined;
  return (
    isRecord(publication) &&
    isRecord(grid) &&
    publication.enabled === true &&
    publication.componentValid === true &&
    publication.dataValid === true &&
    safeInt(3)(grid.width) &&
    safeInt(3)(grid.height) &&
    finite(grid.originY) &&
    finiteVec(grid.originXZ, 2) &&
    posVec2(grid.spacingXZ) &&
    grid.samples instanceof Float32Array &&
    grid.samples.length === grid.width * grid.height * 4 &&
    grid.samples.every(Number.isFinite)
  );
}
export type WaterZoneResolver = (guid: string) =>
  | {
      readonly generation: number;
      readonly worldMatrixM?: readonly number[];
      readonly asset?: WaterZoneAsset;
    }
  | undefined;
export type WaterZoneEnumerator = () => readonly {
  readonly guid: string;
  readonly generation: number;
  readonly asset: WaterZoneAsset;
}[];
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
  | {
      readonly kind: 'unavailable' | 'invalid-kind';
    }
  | {
      readonly kind: 'valid';
      readonly asset: {
        readonly parent?: unknown;
        readonly surface?: {
          readonly model: string;
        };
        readonly passes?: readonly {
          readonly name: string;
        }[];
      };
      readonly publishedPasses?: readonly {
        readonly lightMode: string;
        readonly abis: readonly import('@forgeax/engine-types').MaterialProgramAbi[];
      }[];
    };
export type WaterMaterialReferenceResolver = (guid: string) => WaterMaterialResolution;
type ZoneSlot = {
  readonly zoneGuid: string;
  readonly zoneGeneration: number;
  readonly index: number;
};
type Admitted = {
  readonly sourceAssetGuid: string;
  readonly sourcePublication?: WaterBodySnapshot['sourcePublication'];
  readonly instanceEntity?: number;
  readonly version: string;
  readonly asset: WaterBodyAsset;
  readonly dependencies: readonly WaterDependencySnapshot[];
  readonly wavePreparation: WaterBodyWavePreparation;
  readonly splinePreparation: WaterQuerySplinePreparation;
  readonly worldMatrixM: readonly number[];
  readonly exclusionVolumes: readonly WaterExclusionVolumeSnapshot[];
  readonly generation: number;
  readonly outputGenerations: Map<WaterDirtyKind, number>;
  readonly dirty: Set<WaterDirtyKind>;
  readonly acceptedOutputs: Map<WaterDirtyKind, WaterOutputReceipt>;
};
function hasAttachedNativeRiverCollision(body: Admitted | undefined): boolean {
  return (
    body?.instanceEntity !== undefined &&
    body.asset.type === 'river' &&
    body.asset.collision.enabled &&
    body.acceptedOutputs.has('collision')
  );
}
export type WaterZoneMeshPublication = Readonly<{
  zoneGuid: string;
  zoneGeneration: number;
  waterInfoFormat: 'rgba16float' | 'rgba32float';
  viewId: string;
  publicationGeneration: number;
  sourceGenerations: Readonly<Record<string, number>>;
  waterMeshOutputGenerations: Readonly<Record<string, number>>;
  digest: string;
  current: boolean;
  receipt: WaterMeshViewReceipt;
}>;
export type WaterMeshOwnerRosterEntry = Readonly<{
  bodyGuid: string;
  bodyGeneration: number;
  zoneGuid: string;
  zoneGeneration: number;
  waterInfoFormat: 'rgba16float' | 'rgba32float';
}>;
type AcceptedMeshOwner = Readonly<{
  viewId: string;
  zoneGuid: string;
  identity: string | null;
}>;
type BakedQueryGridSource = NonNullable<WaterQueryInput['baked']>;
type BakedQueryGridCandidate = Readonly<{
  bodyGeneration: number;
  outputGeneration: number;
  source: BakedQueryGridSource | null;
  /** Scene transform waiting for its matching native source receipt. */
  sceneCandidate?: Admitted;
  readonly baseBodyGeneration?: number;
  /** The staged Scene cannot commit until it has a qualified replacement for its accepted Bake. */
  readonly requiresBakeReplacement?: boolean;
  /** An explicit clear opts the staged Scene into the base query path. */
  readonly explicitBakeClear?: boolean;
  phase?: 'queued' | 'admitting';
  deferredInvalidations?: readonly WaterDirtyKind[];
}>;
const bakedAdmissionPending = (
  guid: string,
  candidate: BakedQueryGridCandidate | undefined,
): WaterError => ({
  code: 'query-data-unavailable',
  expected:
    'the queued River Bake Physics candidate to be accepted or cancelled before changing its Body source',
  hint: 'retry the Body or Bake mutation after the matching Physics receipt is accepted or cancelled',
  detail: {
    guid,
    ...(candidate === undefined
      ? {}
      : {
          bodyGeneration: candidate.bodyGeneration,
          outputGeneration: candidate.outputGeneration,
        }),
  },
});
function waterMeshOwnerIdentity(entry: WaterMeshOwnerRosterEntry): string {
  return JSON.stringify([
    entry.bodyGuid,
    entry.bodyGeneration,
    entry.zoneGuid,
    entry.zoneGeneration,
    entry.waterInfoFormat,
  ]);
}
function sameMatrixF32(left: readonly number[], right: readonly number[]): boolean {
  return (
    left.length === 16 &&
    right.length === 16 &&
    left.every((value, index) => {
      const other = right[index];
      if (other === undefined || !Number.isFinite(value) || !Number.isFinite(other)) return false;
      const tolerance = 4 * 2 ** -23 * Math.max(1, Math.abs(value), Math.abs(other));
      return Math.abs(value - other) <= tolerance;
    })
  );
}
/** Scene-local CPU owner. Catalog and Zone payload ownership remain with Registry/Scene. */
export class WaterSystem {
  readonly fluid = new WaterFluidSimulationSystem();
  readonly #advanced = new Map<string, WaterAdvancedSimulation>();
  #oceanPatch: WaterOceanPatch | undefined;
  readonly #bodies = new Map<string, Admitted>();
  readonly #leases = new WeakMap<
    object,
    {
      readonly generationKey: string;
      released: boolean;
    }
  >();
  readonly #leaseCounts = new Map<string, number>();
  #sceneGeneration = 0;
  #zoneSlots = new Map<string, ZoneSlot>();
  readonly #zoneGround = new Map<string, WaterZoneGroundSnapshot>();
  readonly #zoneGroundQueries = new Map<string, WaterZoneGroundQuerySnapshot>();
  readonly #zoneGroundPending = new Map<string, WaterZoneGroundQuerySnapshot>();
  readonly #bakedQueryGrids = new Map<
    string,
    Readonly<{
      bodyGeneration: number;
      source: NonNullable<WaterQueryInput['baked']>;
    }>
  >();
  readonly #bakedQueryGridCandidates = new Map<string, BakedQueryGridCandidate>();
  #bakedQueryRevision = 0;
  readonly #zoneMeshViews = new Map<string, WaterZoneMeshPublication>();
  readonly #zoneMeshCandidates = new Map<string, WaterZoneMeshPublication>();
  readonly #zoneViewWindows = new Map<string, WaterZoneViewWindow>();
  readonly #zoneMeshBuildInputs = new WeakMap<
    WaterZoneMeshPublication,
    {
      signature: string;
      geometrySignature: string;
      lineage: number;
      builder: WaterMeshViewBuilder;
    }
  >();
  readonly #acceptedMeshOwners = new Map<string, AcceptedMeshOwner>();
  readonly #meshViewDevices = new Map<string, number>();
  #waterMeshPublicationGeneration = 0;
  #meshEdgeOverlayEnabled = false;
  readonly #viewStates = new Map<string, Result<WaterViewState, WaterViewError>>();
  readonly #audioStates = new Map<string, boolean>();
  readonly #audioListeners = new Set<(transition: WaterViewAudioTransition) => void>();
  #underwaterTraceFilterMask = WATER_DEFAULT_UNDERWATER_TRACE_FILTER_MASK;
  constructor(
    private readonly resolveZone: WaterZoneResolver,
    private readonly resolveDependencies: WaterDependencyResolver = () => [],
    private readonly enumerateZones: WaterZoneEnumerator = () => [],
    private readonly resolveTerrainQuery: WaterTerrainQueryResolver = () => undefined,
  ) {
    registerWaterSystemInternalAccess(
      this,
      Object.freeze({
        buildZoneMeshView: (zoneGuid, zoneGeneration, zone, view) =>
          this.#buildZoneMeshView(zoneGuid, zoneGeneration, zone, view),
        zoneMeshView: (zoneGuid, viewId) => this.#zoneMeshView(zoneGuid, viewId),
        waterMeshCandidateViews: (viewId) => this.#waterMeshCandidateViews(viewId),
        acceptWaterMeshView: (candidate) => this.#acceptWaterMeshView(candidate),
      }),
    );
  }
  setMeshEdgeOverlayEnabled(enabled: boolean): void {
    this.#meshEdgeOverlayEnabled = enabled;
  }
  meshEdgeOverlayEnabled(): boolean {
    return this.#meshEdgeOverlayEnabled;
  }
  /** Build CPU tile candidates for every accepted Zone and one render view. */
  buildLiveZoneMeshViews(
    view: WaterMeshViewInput,
    observe?: WaterOperationObserver,
  ): readonly WaterZoneMeshPublication[] {
    const publications: WaterZoneMeshPublication[] = [];
    for (const zone of this.enumerateZones()) {
      const result = this.buildZoneMeshView(zone.guid, zone.generation, zone.asset, view, observe);
      if (result.ok) publications.push(result.value);
    }
    return Object.freeze(publications);
  }
  /** Immutable accepted Zone payloads for renderer features and WaterInfo extraction. */
  zoneSnapshots(): readonly WaterZoneSnapshot[] {
    return Object.freeze(
      this.enumerateZones().flatMap((zone) => {
        const live = this.resolveZone(zone.guid);
        if (
          !live ||
          live.generation !== zone.generation ||
          (live.asset !== undefined && live.asset !== zone.asset)
        )
          return [];
        return [
          Object.freeze({
            guid: zone.guid,
            generation: zone.generation,
            worldMatrixM: Object.freeze([...(live.worldMatrixM ?? IDENTITY_MATRIX)]),
            asset: zone.asset,
          }),
        ];
      }),
    );
  }
  #blockingBake(guid: string): WaterError | undefined {
    const candidate = this.#bakedQueryGridCandidates.get(guid);
    if (candidate?.phase || candidate?.sceneCandidate !== undefined)
      return bakedAdmissionPending(guid, candidate);
    return undefined;
  }
  #buildAdmittedBody(
    sourceAssetGuid: string,
    instanceEntity: number | undefined,
    version: string,
    sourcePublication: WaterBodySnapshot['sourcePublication'],
    asset: WaterBodyAsset,
    dependencies: readonly WaterDependencySnapshot[],
    worldMatrixM: readonly number[],
    exclusionVolumes: Admitted['exclusionVolumes'],
    generation: number,
    outputGens: Map<WaterDirtyKind, number>,
    dirty: Set<WaterDirtyKind>,
    acceptedOutputs: Map<WaterDirtyKind, WaterOutputReceipt>,
  ): Admitted {
    return {
      sourceAssetGuid,
      ...(instanceEntity === undefined ? {} : { instanceEntity }),
      version,
      sourcePublication: sourcePublication && Object.freeze({ ...sourcePublication }),
      asset,
      dependencies,
      wavePreparation: prepareWaterBodyWaves({ asset, dependencies }),
      splinePreparation: prepareWaterQuerySpline(asset.spline),
      worldMatrixM: Object.freeze([...worldMatrixM]),
      exclusionVolumes,
      generation,
      outputGenerations: outputGens,
      dirty,
      acceptedOutputs,
    };
  }
  mountBody(
    guid: string,
    sourceVersion: string,
    source: unknown,
    sourceAssetGuid = guid,
    worldMatrixM: readonly number[] = IDENTITY_MATRIX,
    sourcePublication?: WaterBodySnapshot['sourcePublication'],
    instanceEntity?: number,
  ): Result<WaterBodySnapshot, WaterError> {
    const pending = this.#blockingBake(guid);
    if (pending) return err(pending);
    if (hasAttachedNativeRiverCollision(this.#bodies.get(guid)))
      return waterErr(
        'invalid-source',
        'an explicit River Native retirement before replacing an attached Scene Body',
        'unmount the River, wait for its matching Native retirement receipt, then mount the replacement',
        { guid, operation: 'mount-body' },
      );
    const validated = validateWaterRuntimeBody(source);
    if (!validated.ok) return validated;
    if (!validMatrix(worldMatrixM))
      return waterErr(
        'invalid-source',
        'finite 4x4 Scene world matrix in m/Y-up coordinates',
        'repair the Scene Transform before mounting the WaterBody instance',
      );
    this.#zoneSlots.delete(guid);
    this.#bakedQueryGrids.delete(guid);
    this.#bakedQueryGridCandidates.delete(guid);
    const asset = copyFrozenWaterPayload(validated.value);
    const dependencies = freezeDependencies(this.resolveDependencies(asset));
    const generation = ++this.#sceneGeneration;
    this.#oceanPatch?.invalidateQueryBody(guid, generation);
    this.#bodies.set(
      guid,
      this.#buildAdmittedBody(
        sourceAssetGuid,
        instanceEntity,
        sourceVersion,
        sourcePublication,
        asset,
        dependencies,
        worldMatrixM,
        Object.freeze([]),
        generation,
        outputGenerations(generation),
        initialDirty(asset),
        new Map(),
      ),
    );
    return ok(requireWaterValue(this.snapshot(guid)));
  }
  #validateReloadRetained(
    guid: string,
    sourceVersion: string,
    previous: Admitted | undefined,
    asset: WaterBodyAsset,
    sourceChanged: boolean,
    geometryChanged: boolean,
    transformChanged: boolean,
    collisionChanged: boolean,
    retainsBakedGrid: boolean,
  ): Result<void, WaterError> {
    if (
      hasAttachedNativeRiverCollision(previous) &&
      (asset.type !== 'river' ||
        sourceChanged ||
        geometryChanged ||
        transformChanged ||
        collisionChanged)
    )
      return waterErr(
        'invalid-source',
        'unchanged River collision geometry and full Scene matrix for a direct source-version rebind',
        'stage changed River geometry, collision, or pose until its matching Native receipt publishes',
        {
          guid,
          sourceAssetGuidChanged: sourceChanged,
          geometryChanged,
          transformChanged,
          collisionChanged,
          requestedType: asset.type,
        },
      );
    const acceptedBake = this.#bakedQueryGrids.get(guid);
    if (
      acceptedBake !== undefined &&
      previous !== undefined &&
      acceptedBake.bodyGeneration === previous.generation &&
      !retainsBakedGrid
    )
      return waterErr(
        'query-data-unavailable',
        'the accepted Bake to remain qualified for the current Body geometry and Scene matrix',
        'stage a qualified replacement Bake or explicitly clear the accepted Bake before reloading this Body',
        { guid, bodyGeneration: previous.generation, sourceVersion },
      );
    return ok(undefined);
  }
  #rebindReloadedOutputs(
    guid: string,
    sourceVersion: string,
    previous: Admitted | undefined,
    asset: WaterBodyAsset,
    exclusionVolumes: Admitted['exclusionVolumes'],
    changed: Set<WaterDirtyKind>,
    retainsBakedGrid: boolean,
  ) {
    if (!previous || !retainsBakedGrid || previous.asset.zoneGuid !== asset.zoneGuid)
      this.#zoneSlots.delete(guid);
    const acceptedOutputs = new Map(previous?.acceptedOutputs);
    if (previous?.exclusionVolumes.length && exclusionVolumes !== previous.exclusionVolumes) {
      changed.add('query');
      if (
        (previous.asset.type === 'ocean' && previous.asset.collision.enabled) ||
        (asset.type === 'ocean' && asset.collision.enabled)
      )
        changed.add('collision');
    }
    const dirty = new Set([...(previous?.dirty ?? []), ...changed]);
    const generation = ++this.#sceneGeneration;
    const collisionReceipt = acceptedOutputs.get('collision');
    if (
      previous &&
      collisionReceipt &&
      !dirty.has('collision') &&
      previous.asset.collision.enabled &&
      asset.collision.enabled
    )
      acceptedOutputs.set(
        'collision',
        Object.freeze({ ...collisionReceipt, sourceVersion, sceneGeneration: generation }),
      );
    const baked = this.#bakedQueryGrids.get(guid);
    this.#bakedQueryGridCandidates.delete(guid);
    this.#oceanPatch?.invalidateQueryBody(guid, generation);
    if (baked !== undefined && baked.bodyGeneration === previous?.generation && retainsBakedGrid)
      this.#bakedQueryGrids.set(guid, Object.freeze({ ...baked, bodyGeneration: generation }));
    return { dirty, acceptedOutputs, generation };
  }
  /** Invalid candidates leave the previously accepted Scene snapshot intact. */
  hotReloadBody(
    guid: string,
    sourceVersion: string,
    source: unknown,
    sourceAssetGuid = guid,
    worldMatrixM?: readonly number[],
    sourcePublication?: WaterBodySnapshot['sourcePublication'],
  ): Result<WaterBodySnapshot, WaterError> {
    const previous = this.#bodies.get(guid);
    const pending = this.#blockingBake(guid);
    if (pending) return err(pending);
    const validated = validateWaterRuntimeBody(source);
    if (!validated.ok) return validated;
    const worldMatrix = worldMatrixM ?? previous?.worldMatrixM ?? IDENTITY_MATRIX;
    if (!validMatrix(worldMatrix))
      return waterErr(
        'invalid-source',
        'finite 4x4 Scene world matrix in m/Y-up coordinates',
        'repair the Scene Transform before reloading the WaterBody',
      );
    const asset = copyFrozenWaterPayload(validated.value);
    const geometryChanged = previous ? bodyGeometryChanged(previous.asset, asset) : true;
    const transformChanged = previous
      ? !sameNumberSequence(previous.worldMatrixM, worldMatrix)
      : true;
    const sourceChanged = previous?.sourceAssetGuid !== sourceAssetGuid;
    const exclusionVolumes =
      previous && !sourceChanged && !transformChanged
        ? previous.exclusionVolumes
        : Object.freeze([]);
    const dependencies = freezeDependencies(this.resolveDependencies(asset));
    const changed =
      previous && !sourceChanged
        ? reloadChanges(previous, asset, geometryChanged)
        : initialDirty(asset);
    const retainsBakedGrid = !(geometryChanged || transformChanged || sourceChanged);
    const retainedSources = this.#validateReloadRetained(
      guid,
      sourceVersion,
      previous,
      asset,
      sourceChanged,
      geometryChanged,
      transformChanged,
      changed.has('collision'),
      retainsBakedGrid,
    );
    if (!retainedSources.ok) return retainedSources;
    const materialSources =
      previous && this.validateMaterialBakedSources(guid, asset, dependencies, retainsBakedGrid);
    if (materialSources !== undefined) return err(materialSources);
    const { dirty, acceptedOutputs, generation } = this.#rebindReloadedOutputs(
      guid,
      sourceVersion,
      previous,
      asset,
      exclusionVolumes,
      changed,
      retainsBakedGrid,
    );
    this.#bodies.set(
      guid,
      this.#buildAdmittedBody(
        sourceAssetGuid,
        previous?.instanceEntity,
        sourceVersion,
        sourcePublication,
        asset,
        dependencies,
        worldMatrix,
        exclusionVolumes,
        generation,
        outputGenerations(generation, previous?.outputGenerations, changed),
        dirty,
        acceptedOutputs,
      ),
    );
    return ok(requireWaterValue(this.snapshot(guid)));
  }
  updateInstanceTransform(guid: string, worldMatrixM: readonly number[]): Result<void, WaterError> {
    const body = this.#bodies.get(guid);
    const pending = this.#blockingBake(guid);
    if (pending) return err(pending);
    if (!body)
      return waterErr(
        'missing-dependency',
        'a mounted Body instance',
        'mount the Scene WaterBody before updating its Transform',
      );
    if (!validMatrix(worldMatrixM))
      return waterErr(
        'invalid-source',
        'finite 4x4 Scene world matrix in m/Y-up coordinates',
        'repair the Scene Transform before updating the WaterBody instance',
      );
    if (sameNumberSequence(body.worldMatrixM, worldMatrixM)) return ok(undefined);
    const acceptedBake = this.#bakedQueryGrids.get(guid);
    if (acceptedBake?.bodyGeneration === body.generation)
      return waterErr(
        'query-data-unavailable',
        'the accepted Bake to remain qualified for the current Scene matrix',
        'stage a qualified replacement Bake or explicitly clear the accepted Bake before moving this Body',
        { guid, bodyGeneration: body.generation },
      );
    if (hasAttachedNativeRiverCollision(body))
      return waterErr(
        'invalid-source',
        'the accepted full Scene matrix for a source-owned Native River collision',
        'stage the River transform and accept its paired Native receipt before updating the Body pose',
        { guid, operation: 'update-instance-transform' },
      );
    this.#zoneSlots.delete(guid);
    this.#bakedQueryGrids.delete(guid);
    const invalidated = new Set<WaterDirtyKind>(['geometry', 'query']);
    invalidateBodySurfaces(body.asset, invalidated);
    if (body.asset.collision.enabled) invalidated.add('collision');
    this.#commitBodyUpdate(guid, body, invalidated, {
      worldMatrixM: Object.freeze([...worldMatrixM]),
      exclusionVolumes: body.exclusionVolumes.length ? Object.freeze([]) : body.exclusionVolumes,
    });
    return ok(undefined);
  }
  /** Stage a collision-enabled River transform while its accepted pose/grid remain live. */
  stageRiverTransform(
    guid: string,
    worldMatrixM: readonly number[],
    exclusionVolumes: readonly WaterExclusionVolumeSnapshot[],
    dependencies?: readonly WaterDependencySnapshot[],
  ): Result<WaterBodySnapshot, WaterError> {
    const body = this.#bodies.get(guid);
    const previous = this.#bakedQueryGridCandidates.get(guid);
    if (!body)
      return waterErr(
        'missing-dependency',
        'a mounted River Body before staging its transform',
        'mount the Scene WaterBody before staging a River Bake transform',
      );
    if (body.asset.type !== 'river' || !body.asset.collision.enabled)
      return waterErr(
        'invalid-source',
        'an enabled-collision River Body with source-owned collision geometry',
        'use the Water Scene transform path for this River collision candidate',
        { guid, type: body.asset.type, collisionEnabled: body.asset.collision.enabled },
      );
    if (!validMatrix(worldMatrixM))
      return waterErr(
        'invalid-source',
        'finite 4x4 Scene world matrix in m/Y-up coordinates',
        'repair the Scene Transform before staging its River Bake replacement',
      );
    if (previous?.phase !== undefined) return err(bakedAdmissionPending(guid, previous));
    if (
      previous?.sceneCandidate !== undefined &&
      previous.baseBodyGeneration === body.generation &&
      sameNumberSequence(previous.sceneCandidate.worldMatrixM, worldMatrixM) &&
      canonicalJson(previous.sceneCandidate.exclusionVolumes) === canonicalJson(exclusionVolumes) &&
      canonicalJson(previous.sceneCandidate.dependencies) ===
        canonicalJson(dependencies ?? body.dependencies)
    )
      return ok(this.snapshotOf(guid, previous.sceneCandidate));
    const invalidated = new Set<WaterDirtyKind>(['geometry', 'query', 'collision']);
    invalidateBodySurfaces(body.asset, invalidated);
    const generation = ++this.#sceneGeneration;
    const candidateBody: Admitted = {
      ...body,
      worldMatrixM: Object.freeze([...worldMatrixM]),
      exclusionVolumes: copyFrozenSnapshot(exclusionVolumes),
      ...(dependencies === undefined ? {} : { dependencies: freezeDependencies(dependencies) }),
      generation,
      outputGenerations: outputGenerations(generation, body.outputGenerations, invalidated),
      dirty: new Set([...body.dirty, ...invalidated]),
      acceptedOutputs: new Map(body.acceptedOutputs),
    };
    return this.#stageRiverBody(guid, body.generation, candidateBody, false);
  }
  /** Stage a River source and Scene transform until its matching Native candidate publishes. */
  stageRiverReload(
    guid: string,
    sourceVersion: string,
    source: unknown,
    sourceAssetGuid: string,
    worldMatrixM: readonly number[],
    exclusionVolumes: readonly WaterExclusionVolumeSnapshot[],
    dependencies: readonly WaterDependencySnapshot[],
    sourcePublication?: WaterBodySnapshot['sourcePublication'],
  ): Result<WaterBodySnapshot, WaterError> {
    const active = this.#bodies.get(guid);
    const previous = this.#bakedQueryGridCandidates.get(guid);
    if (!active)
      return waterErr(
        'missing-dependency',
        'a mounted River Body before staging its source replacement',
        'mount the Scene WaterBody before staging a River source replacement',
      );
    if (previous?.phase !== undefined) return err(bakedAdmissionPending(guid, previous));
    const validated = validateWaterRuntimeBody(source);
    if (!validated.ok) return validated;
    if (validated.value.type !== 'river')
      return waterErr(
        'invalid-source',
        'a River replacement for a source-owned Native body',
        'retire the source-owned River before mounting a different Water Body kind',
        { guid, type: validated.value.type },
      );
    if (!validMatrix(worldMatrixM))
      return waterErr(
        'invalid-source',
        'finite 4x4 Scene world matrix in m/Y-up coordinates',
        'repair the Scene Transform before staging its River source replacement',
      );
    const asset = copyFrozenWaterPayload(validated.value);
    const frozenDependencies = freezeDependencies(dependencies);
    const matchesStagedSource = (): boolean =>
      Boolean(
        previous?.sceneCandidate !== undefined &&
          previous.baseBodyGeneration === active.generation &&
          previous.sceneCandidate.version === sourceVersion &&
          previous.sceneCandidate.sourceAssetGuid === sourceAssetGuid &&
          canonicalJson(previous.sceneCandidate.asset) === canonicalJson(asset) &&
          sameNumberSequence(previous.sceneCandidate.worldMatrixM, worldMatrixM) &&
          canonicalJson(previous.sceneCandidate.exclusionVolumes) ===
            canonicalJson(exclusionVolumes) &&
          canonicalJson(previous.sceneCandidate.dependencies) === canonicalJson(frozenDependencies),
      );
    if (matchesStagedSource() && previous?.sceneCandidate !== undefined)
      return ok(this.snapshotOf(guid, previous.sceneCandidate));

    const geometryChanged = bodyGeometryChanged(active.asset, asset);
    const transformChanged = !sameNumberSequence(active.worldMatrixM, worldMatrixM);
    const sourceChanged = active.sourceAssetGuid !== sourceAssetGuid;
    const changed = sourceChanged
      ? initialDirty(asset)
      : reloadChanges(active, asset, geometryChanged);
    const exclusionsChanged =
      canonicalJson(active.exclusionVolumes) !== canonicalJson(exclusionVolumes);
    const collectInvalidations = () => {
      const invalidated = new Set<WaterDirtyKind>([...changed, 'collision']);
      if (geometryChanged || transformChanged || sourceChanged) invalidated.add('geometry');
      if (geometryChanged || transformChanged || sourceChanged || exclusionsChanged)
        invalidated.add('query');
      invalidateBodySurfaces(asset, invalidated);
      if (exclusionVolumes.length) invalidated.add('query');

      return invalidated;
    };
    const invalidated = collectInvalidations();
    const generation = ++this.#sceneGeneration;
    const acceptedOutputs = new Map(active.acceptedOutputs);
    if (!asset.collision.enabled) acceptedOutputs.delete('collision');
    const candidateBody: Admitted = {
      ...active,
      sourceAssetGuid,
      version: sourceVersion,
      sourcePublication: sourcePublication && Object.freeze({ ...sourcePublication }),
      asset,
      dependencies: frozenDependencies,
      wavePreparation: prepareWaterBodyWaves({ asset, dependencies: frozenDependencies }),
      splinePreparation: prepareWaterQuerySpline(asset.spline),
      worldMatrixM: Object.freeze([...worldMatrixM]),
      exclusionVolumes: copyFrozenSnapshot(exclusionVolumes),
      generation,
      outputGenerations: outputGenerations(generation, active.outputGenerations, invalidated),
      dirty: new Set([...active.dirty, ...invalidated]),
      acceptedOutputs,
    };
    return this.#stageRiverBody(
      guid,
      active.generation,
      candidateBody,
      !geometryChanged && !transformChanged && !sourceChanged,
    );
  }
  #stageRiverBody(
    guid: string,
    baseBodyGeneration: number,
    body: Admitted,
    sameBakeInputs: boolean,
  ) {
    const published = this.#bakedQueryGrids.get(guid);
    const current = published?.bodyGeneration === baseBodyGeneration ? published : undefined;
    this.#bakedQueryGridCandidates.set(
      guid,
      Object.freeze({
        baseBodyGeneration,
        bodyGeneration: body.generation,
        outputGeneration: body.outputGenerations.get('collision') ?? body.generation,
        source: sameBakeInputs && current ? current.source : null,
        sceneCandidate: body,
        ...(current && !sameBakeInputs ? { requiresBakeReplacement: true } : {}),
      }),
    );
    return ok(this.snapshotOf(guid, body));
  }
  /** True when this staged River cannot move until a qualified replacement grid is available. */
  sceneCandidateRequiresBakedGrid(guid: string, bodyGeneration: number): boolean {
    const candidate = this.#bakedQueryGridCandidates.get(guid);
    if (candidate?.bodyGeneration !== bodyGeneration || candidate.sceneCandidate === undefined)
      return false;
    return (
      candidate.source === null &&
      candidate.explicitBakeClear !== true &&
      (candidate.requiresBakeReplacement === true ||
        candidate.sceneCandidate.dependencies.some(
          (dependency) =>
            dependency.kind === 'material' && dependency.materialRequiresBakedSource === true,
        ))
    );
  }
  #retireAdvanced(predicate: (simulation: WaterAdvancedSimulation) => boolean): void {
    for (const [key, simulation] of this.#advanced) {
      if (predicate(simulation)) {
        simulation.retire();
        this.#advanced.delete(key);
      }
    }
  }
  unmountBody(guid: string): Result<void, WaterError> {
    const admitting = this.#bakedQueryGridCandidates.get(guid);
    if (admitting?.phase) return err(bakedAdmissionPending(guid, admitting));
    this.#oceanPatch?.invalidateQueryBody(guid, undefined);
    this.#retireAdvanced((simulation) => simulation.body.guid === guid);
    if (this.#bodies.delete(guid)) this.#sceneGeneration += 1;
    for (const [viewId, state] of this.#viewStates)
      if (state.ok && state.value.selectedBody === guid) this.releaseViewState(viewId);
    this.#zoneSlots.delete(guid);
    this.#bakedQueryGrids.delete(guid);
    this.#bakedQueryGridCandidates.delete(guid);
    return ok(undefined);
  }
  createAdvancedSimulation(
    recipe: WaterAdvancedRecipe,
    bodyGuid: string,
  ): Result<WaterAdvancedSimulation, WaterAdvancedError> {
    const body = this.snapshot(bodyGuid);
    if (body === undefined)
      return err({
        code: 'water-advanced-invalid-input',
        expected: 'a mounted Body before creating its advanced simulation',
        hint: 'mount the Scene and resolve its current Body instance',
        detail: { recipeGuid: recipe.guid, generation: 0 },
      });
    const key = `${bodyGuid}:${recipe.guid}`;
    const previous = this.#advanced.get(key);
    if (previous && previous.body.generation !== body.sceneGeneration) {
      previous.retire();
      this.#advanced.delete(key);
    }
    if (this.#advanced.has(key))
      return err({
        code: 'water-advanced-invalid-input',
        expected: 'one advanced simulation per Body and recipe',
        hint: 'reset or remove the existing simulation before replacing its recipe',
        detail: { recipeGuid: recipe.guid, generation: body.sceneGeneration },
      });
    const created = WaterAdvancedSimulation.create(
      recipe,
      { guid: bodyGuid, sourceAssetGuid: body.sourceAssetGuid, generation: body.sceneGeneration },
      this,
    );
    if (created.ok) this.#advanced.set(key, created.value);
    return created;
  }
  advancedSimulations(): readonly WaterAdvancedSimulation[] {
    this.#retireAdvanced(
      (simulation) =>
        this.#bodies.get(simulation.body.guid)?.generation !== simulation.body.generation,
    );
    return [...this.#advanced.values()];
  }
  /** Returns one accepted Live or paired /2 Baked source without exposing GPU handles. */
  waterSurfaceSource(
    bodyGuid: string,
    worldIdentity: string,
    source: 'live' | 'baked',
    sourceRecipeGuid?: string,
  ): WaterSurfaceSourceDescriptor | undefined {
    const body = this.#bodies.get(bodyGuid);
    if (body === undefined || bodyGuid.length === 0 || worldIdentity.length === 0) return undefined;
    if (source === 'live') {
      const candidates = this.advancedSimulations().filter(
        (candidate) => candidate.body.guid === bodyGuid,
      );
      const simulation =
        sourceRecipeGuid === undefined
          ? candidates.length === 1
            ? candidates[0]
            : undefined
          : candidates.find((candidate) => candidate.recipe.guid === sourceRecipeGuid);
      if (simulation === undefined || simulation.body.generation !== body.generation)
        return undefined;
      const frame = simulation.frame();
      if (frame === undefined || frame.generation !== simulation.inspect().generation)
        return undefined;
      const [width, height] = frame.recipe.asset.shallowStageConfig.gridResolution;
      const spacingXZ = [
        frame.transform.extentM[0] / width,
        frame.transform.extentM[1] / height,
      ] as const;
      const localCenter: Vec2 = [
        -frame.transform.extentM[0] * 0.5 + spacingXZ[0] * 0.5,
        -frame.transform.extentM[1] * 0.5 + spacingXZ[1] * 0.5,
      ];
      const cosine = Math.cos(frame.transform.yawRadians),
        sine = Math.sin(frame.transform.yawRadians);
      const originXZ = Object.freeze<Vec2>([
        frame.transform.centerXZ[0] + cosine * localCenter[0] - sine * localCenter[1],
        frame.transform.centerXZ[1] + sine * localCenter[0] + cosine * localCenter[1],
      ]);
      const names = waterAdvancedOutputNames(frame.recipe.guid, bodyGuid, worldIdentity);
      return Object.freeze({
        bodyGuid,
        bodyBindingGeneration: body.generation,
        sourceBodyGeneration: frame.body.generation,
        source: 'live',
        sourceRecipeGuid: frame.recipe.guid,
        simulationGeneration: frame.generation,
        sequence: frame.sequence,
        sourceFrame: Object.freeze({
          generation: frame.generation,
          sequence: frame.sequence,
          step: frame.step,
          timeSeconds: frame.timeSeconds,
        }),
        domain: Object.freeze({
          originXZ,
          originY: frame.transform.heightOriginM,
          spacingXZ: Object.freeze<Vec2>(spacingXZ),
          resolution: Object.freeze([width, height]) as readonly [number, number],
          yawRadians: frame.transform.yawRadians,
          basis: 'lattice-axis0-axis1-up/1',
        }),
        textures: Object.freeze({
          kind: 'render-feature-output-pair',
          gridTarget: names.grid,
          solverNormalTarget: names.normal,
        }),
      });
    }
    const baked = this.#acceptedBake(bodyGuid, body.generation)?.grid;
    const lineage = baked?.lineage;
    if (
      baked === undefined ||
      lineage?.version !== 'water-river-bake/2' ||
      lineage.textureRevision === undefined ||
      lineage.normalTextureGuid.length === 0 ||
      !Number.isSafeInteger(lineage.normalTextureRevision) ||
      lineage.normalTextureRevision < 0 ||
      (sourceRecipeGuid !== undefined && lineage.sourceRecipeGuid !== sourceRecipeGuid) ||
      lineage.sourceBodyGuid.toLowerCase() !== body.sourceAssetGuid.toLowerCase()
    )
      return undefined;
    return Object.freeze({
      bodyGuid,
      bodyBindingGeneration: body.generation,
      sourceBodyGeneration: lineage.sourceBodyGeneration,
      source: 'baked',
      sourceRecipeGuid: lineage.sourceRecipeGuid,
      simulationGeneration: lineage.simulationGeneration,
      sequence: lineage.sequence,
      sourceFrame: Object.freeze({ ...lineage.sourceFrame }),
      domain: Object.freeze({
        originXZ: Object.freeze<Vec2>([...baked.originXZ]),
        originY: baked.originY,
        spacingXZ: Object.freeze<Vec2>([...baked.spacingXZ]),
        resolution: Object.freeze([baked.width, baked.height]) as readonly [number, number],
        // River Bake /2 captures its accepted query grid on a world-axis lattice.
        // The source matrix qualifies geometry/pose only; it does not rotate the grid.
        yawRadians: 0,
        basis: lineage.normalBasis,
      }),
      textures: Object.freeze({
        kind: 'pack-texture-pair',
        gridGuid: lineage.textureGuid,
        gridRevision: lineage.textureRevision,
        gridFormat: 'rgba16float',
        solverNormalGuid: lineage.normalTextureGuid,
        solverNormalRevision: lineage.normalTextureRevision,
        solverNormalFormat: lineage.normalTextureFormat,
      }),
    });
  }
  removeAdvancedSimulation(simulation: WaterAdvancedSimulation): void {
    this.#retireAdvanced((current) => current === simulation);
  }
  requestOceanPatch(recipe: WaterAdvancedRecipe): Result<WaterOceanPatch, WaterAdvancedError> {
    if (this.#oceanPatch) {
      if (
        this.#oceanPatch.recipe.guid === recipe.guid &&
        this.#oceanPatch.recipe.contentVersion === recipe.contentVersion
      )
        return ok(this.#oceanPatch);
      return err(
        this.#oceanPatch.failure(
          'water-advanced-invalid-input',
          'one OceanPatch recipe version per World',
          {
            accepted: {
              guid: this.#oceanPatch.recipe.guid,
              version: this.#oceanPatch.recipe.contentVersion,
            },
            requested: { guid: recipe.guid, version: recipe.contentVersion },
          },
        ),
      );
    }
    const created = WaterOceanPatch.create(recipe);
    if (created.ok) this.#oceanPatch = created.value;
    return created;
  }
  oceanPatch(): WaterOceanPatch | undefined {
    return this.#oceanPatch;
  }
  /** Opt in one Body generation to completed native-clock Ocean residuals. */
  configureOceanPatchQueries(
    binding: WaterResidualQueryBinding | undefined,
  ): Result<void, WaterError> {
    const patch = this.#oceanPatch;
    if (!binding) {
      patch?.configureQueryFeedback(undefined);
      return ok(undefined);
    }
    const body = this.snapshot(binding.bodyGuid),
      config = patch?.recipe.asset.oceanPatchConfig;
    const matrix = body?.worldMatrixM;
    const base =
      body && matrix
        ? Number(matrix[13]) +
          Number(matrix[5]) *
            (body.asset.baseHeightM +
              (body.asset.type === 'ocean' ? (body.asset.heightOffsetM ?? 0) : 0))
        : NaN;
    if (
      !patch ||
      config?.algorithm !== 'mode-projected-gravity/1' ||
      !body ||
      (body.asset.type !== 'ocean' && body.asset.type !== 'lake') ||
      body.sceneGeneration !== binding.bodyGeneration ||
      !binding.worldIdentity ||
      !Number.isFinite(binding.maximumAgeSeconds) ||
      binding.maximumAgeSeconds <= 0 ||
      binding.maximumAgeSeconds > 0.5 ||
      Math.abs(Number(matrix?.[1])) > 1e-6 ||
      Math.abs(Number(matrix?.[9])) > 1e-6 ||
      Math.abs(base - config.baseHeightM) > 1e-5
    )
      return waterErr(
        'query-data-unavailable',
        'one current flat Ocean/Lake Body and mode-projected patch with the same source reference height and an explicit native-clock age bound (0,.5] seconds',
        'publish a matching recipe/Body generation before enabling local residual queries',
        {
          binding,
          bodyGeneration: body?.sceneGeneration,
          bodyHeightM: base,
          sourceHeightM:
            config?.algorithm === 'mode-projected-gravity/1' ? config.baseHeightM : undefined,
        },
      );
    patch.configureQueryFeedback(binding);
    return ok(undefined);
  }
  prepareOceanPatchQueries(
    guid: string,
    generation: number,
    positions: readonly import('./contracts.js').Vec3[],
    receiver?: import('./query-residual.js').WaterResidualQueryReceiver,
  ): void {
    this.#oceanPatch?.requestQueryRegion(guid, generation, positions, receiver);
  }
  retainOceanPatchQueryReceivers(
    receivers: readonly import('./query-residual.js').WaterResidualQueryReceiver[],
  ): void {
    this.#oceanPatch?.retainQueryReceivers(receivers);
  }
  oceanPatchQuerySnapshot(guid: string): WaterResidualQuerySource | undefined {
    return this.#oceanPatch?.queryFeedbackSnapshot(guid);
  }
  oceanPatchQueryLifecycle(guid: string): string | undefined {
    return this.#oceanPatch?.queryLifecycleIdentity(guid);
  }
  removeOceanPatch(): void {
    this.#oceanPatch?.retire();
    this.#oceanPatch = undefined;
  }
  /** Replaces the Scene-associated exclusion set without dirtying shared tile or WaterInfo geometry. */
  setExclusionVolumes(
    guid: string,
    volumes: readonly WaterExclusionVolumeSnapshot[],
  ): Result<boolean, WaterError> {
    const body = this.#bodies.get(guid);
    const admitting = this.#bakedQueryGridCandidates.get(guid);
    if (admitting?.phase) return err(bakedAdmissionPending(guid, admitting));
    if (!body)
      return waterErr(
        'missing-dependency',
        'a mounted Body instance',
        'mount the Scene WaterBody before updating its exclusion volumes',
      );
    if (
      volumes.some(
        (volume) =>
          !nonnegInt(volume.entity) ||
          !finiteVec(volume.centerM, 3) ||
          !posVec3(volume.halfExtentsM) ||
          !validMatrix(volume.worldMatrixM),
      )
    )
      return waterErr(
        'invalid-source',
        'finite transformed 3D Scene exclusion boxes in meters',
        'repair the WaterExclusionVolume center, extents or Transform',
      );
    if (
      volumes.length === body.exclusionVolumes.length &&
      volumes.every((volume, index) => {
        const previous = body.exclusionVolumes[index];
        return (
          previous !== undefined &&
          volume.entity === previous.entity &&
          sameNumberSequence(volume.centerM, previous.centerM) &&
          sameNumberSequence(volume.halfExtentsM, previous.halfExtentsM) &&
          sameNumberSequence(volume.worldMatrixM, previous.worldMatrixM)
        );
      })
    )
      return ok(false);
    const candidate = freezeExclusions(volumes);
    const changed: WaterDirtyKind[] = ['query'];
    if (body.asset.type === 'ocean' && body.asset.collision.enabled) changed.push('collision');
    this.#commitBodyUpdate(guid, body, changed, { exclusionVolumes: candidate });
    return ok(true);
  }
  /** Full 3D body containment, independent of Physics publication. */
  isPointExcluded(guid: string, worldPositionM: readonly number[]): boolean {
    const body = this.#bodies.get(guid);
    return (
      !!body &&
      worldPositionM.length === 3 &&
      worldPositionM.every(Number.isFinite) &&
      body.exclusionVolumes.some((volume) => exclusionContainsPoint(volume, worldPositionM))
    );
  }
  /** Record one consumer's accepted output only for the current source and Scene generation. */
  acceptOutput(
    guid: string,
    kind: WaterDirtyKind,
    outputGeneration: number,
    consumerReceipt: {
      readonly generation: number;
      readonly digest: string;
    },
  ): Result<boolean, WaterError> {
    const body = this.#bodies.get(guid);
    if (!body)
      return waterErr(
        'missing-dependency',
        'a mounted Body snapshot',
        'mount the Scene WaterBody before accepting an output',
      );
    if (body.outputGenerations.get(kind) !== outputGeneration)
      return waterErr(
        'stale-generation',
        `the current ${kind} consumer generation for this Body instance`,
        'accept only the output built for the current consumer inputs',
      );
    if (!validConsumerReceipt(consumerReceipt))
      return waterErr(
        'invalid-source',
        'a detached consumer publication generation and input digest',
        'accept output only from a consumer publication receipt',
      );
    const requested = () =>
      kind === 'geometry' ||
      kind === 'query' ||
      (kind === 'waterInfo' && body.asset.flags.affectsWaterInfo) ||
      (kind === 'waterMesh' && body.asset.flags.affectsWaterMesh) ||
      (kind === 'terrainBrush' && body.asset.flags.affectsLandscape) ||
      (kind === 'collision' && body.asset.collision.enabled) ||
      (kind === 'material' && hasWaterMaterialSlots(body.asset));
    if (!requested())
      return waterErr(
        'invalid-source',
        `a requested ${kind} output`,
        'do not publish an output disabled by the accepted Body source',
      );
    const binding = body.asset.zoneGuid ? this.resolveZone(body.asset.zoneGuid) : undefined;
    if ((kind === 'waterInfo' || kind === 'waterMesh') && !binding)
      return waterErr(
        'zone-unbound',
        'a live Zone binding before accepting Zone-dependent output',
        'bind the Body to its live Zone before accepting this output',
      );
    const previousReceipt = body.acceptedOutputs.get(kind);
    const alreadyAccepted =
      previousReceipt?.outputGeneration === outputGeneration &&
      previousReceipt.consumerGeneration === consumerReceipt.generation &&
      previousReceipt.digest === consumerReceipt.digest &&
      !body.dirty.has(kind);
    body.acceptedOutputs.set(
      kind,
      Object.freeze({
        sourceVersion: body.version,
        sceneGeneration: body.generation,
        outputGeneration,
        consumerGeneration: consumerReceipt.generation,
        digest: consumerReceipt.digest,
      }),
    );
    body.dirty.delete(kind);
    return ok(!alreadyAccepted);
  }
  /** The ephemeral index is scoped by Zone generation and never becomes identity. */
  bindZoneIndex(
    bodyGuid: string,
    zoneGuid: string,
    zoneGeneration: number,
    index: number,
  ): Result<void, WaterError> {
    const body = this.#bodies.get(bodyGuid);
    const zone = this.resolveZone(zoneGuid);
    if (
      !body ||
      body.asset.zoneGuid !== zoneGuid ||
      !zone ||
      zone.generation !== zoneGeneration ||
      !Number.isInteger(zoneGeneration) ||
      zoneGeneration < 0 ||
      !Number.isInteger(index) ||
      index < 0
    )
      return waterErr(
        'stale-generation',
        'live body and Zone identity at the supplied generation',
        'bind using the live Scene Zone GUID, generation, and index',
      );
    this.#zoneSlots.set(bodyGuid, { zoneGuid, zoneGeneration, index });
    return ok(undefined);
  }
  zoneIndex(bodyGuid: string, zoneGuid: string, zoneGeneration: number): number | undefined {
    const slot = this.#zoneSlots.get(bodyGuid);
    const body = this.#bodies.get(bodyGuid);
    const liveZone = this.resolveZone(zoneGuid);
    if (
      !slot ||
      !body ||
      body.asset.zoneGuid !== zoneGuid ||
      slot.zoneGuid !== zoneGuid ||
      slot.zoneGeneration !== zoneGeneration ||
      liveZone?.generation !== zoneGeneration
    )
      return undefined;
    return slot.index;
  }
  /** Track the complete, deterministic set of live Terrain providers intersecting a Zone. */
  observeZoneGroundInputs(
    zoneGuid: string,
    zoneGeneration: number,
    providers: readonly WaterZoneTerrainProviderInput[],
    observe?: WaterOperationObserver,
  ): WaterZoneGroundSnapshot | undefined {
    const snapshot = this.updateZoneGroundInputs(zoneGuid, zoneGeneration, providers);
    return snapshot === undefined ? undefined : this.copyZoneGroundSnapshot(snapshot, observe);
  }
  /** Update accepted ground inputs for the Scene owner without materializing a detached Terrain copy. */
  reconcileZoneGroundInputs(
    zoneGuid: string,
    zoneGeneration: number,
    providers: readonly WaterZoneTerrainProviderInput[],
  ): WaterZoneGroundQuerySnapshot | undefined {
    if (this.updateZoneGroundInputs(zoneGuid, zoneGeneration, providers) === undefined)
      return undefined;
    return this.#zoneGroundQueries.get(zoneGuid);
  }
  /** Retain the accepted roster while a still-live provider awaits a readable candidate. */
  markZoneGroundInputsPending(zoneGuid: string, zoneGeneration: number): void {
    if (!zoneGuid || !Number.isSafeInteger(zoneGeneration) || zoneGeneration < 0) return;
    const previous = this.#zoneGroundPending.get(zoneGuid);
    if (previous?.zoneGeneration === zoneGeneration) return;
    const accepted = this.#zoneGroundQueries.get(zoneGuid);
    const base = accepted?.zoneGeneration === zoneGeneration ? accepted : undefined;
    this.#zoneGroundPending.set(
      zoneGuid,
      Object.freeze({
        zoneGuid,
        zoneGeneration,
        generation: base?.generation ?? 0,
        dirty: base?.dirty ?? true,
        pending: true,
        providers: base?.providers ?? Object.freeze([]),
      }),
    );
  }
  private refreshPendingZoneGroundQuery(zoneGuid: string): void {
    const pending = this.#zoneGroundPending.get(zoneGuid);
    const accepted = this.#zoneGroundQueries.get(zoneGuid);
    if (pending === undefined || accepted?.zoneGeneration !== pending.zoneGeneration) return;
    this.#zoneGroundPending.set(zoneGuid, Object.freeze({ ...accepted, pending: true }));
  }
  private updateZoneGroundInputs(
    zoneGuid: string,
    zoneGeneration: number,
    providers: readonly WaterZoneTerrainProviderInput[],
  ): WaterZoneGroundSnapshot | undefined {
    if (!zoneGuid || !Number.isSafeInteger(zoneGeneration) || zoneGeneration < 0) return undefined;
    const invalidProvider = (provider: WaterZoneTerrainProviderInput): boolean =>
      provider === undefined ||
      !Number.isSafeInteger(provider.entity) ||
      provider.entity < 0 ||
      !provider.terrainGuid ||
      !Number.isSafeInteger(provider.terrainVersion) ||
      provider.terrainVersion < 0 ||
      provider.worldMatrixM.length !== 16 ||
      !isFiniteNumberSequence(provider.worldMatrixM) ||
      provider.boundsXZ.minM.length !== 2 ||
      !isFiniteNumberSequence(provider.boundsXZ.minM) ||
      provider.boundsXZ.maxM.length !== 2 ||
      !isFiniteNumberSequence(provider.boundsXZ.maxM) ||
      (provider.terrainAsset !== undefined &&
        (provider.terrainAsset.kind !== 'terrain' ||
          provider.terrainAsset.columns < 2 ||
          provider.terrainAsset.rows < 2 ||
          provider.terrainAsset.heights.length !==
            provider.terrainAsset.columns * provider.terrainAsset.rows));
    for (const provider of providers) if (invalidProvider(provider)) return undefined;
    const previous = this.#zoneGround.get(zoneGuid);
    if (
      previous !== undefined &&
      previous.zoneGeneration === zoneGeneration &&
      sameZoneGroundProviderRoster(providers, previous.providers)
    ) {
      this.#zoneGroundPending.delete(zoneGuid);
      return previous;
    }
    const fixedProviders = Object.freeze(
      providers.map(copyZoneTerrainProvider).sort((left, right) => left.entity - right.entity),
    );
    const snapshot = Object.freeze({
      zoneGuid,
      zoneGeneration,
      generation: ++this.#sceneGeneration,
      providers: fixedProviders,
      dirty: true,
    });
    this.#zoneGround.set(zoneGuid, snapshot);
    this.#zoneGroundQueries.set(zoneGuid, this.makeZoneGroundQuerySnapshot(snapshot));
    this.#zoneGroundPending.delete(zoneGuid);
    return snapshot;
  }
  zoneGroundSnapshot(
    zoneGuid: string,
    observe?: WaterOperationObserver,
  ): WaterZoneGroundSnapshot | undefined {
    const snapshot = this.#zoneGround.get(zoneGuid);
    return snapshot === undefined ? undefined : this.copyZoneGroundSnapshot(snapshot, observe);
  }
  /** Borrow the immutable Zone ground generation and provider identity without copying Terrain payloads. */
  zoneGroundQuerySnapshot(zoneGuid: string): WaterZoneGroundQuerySnapshot | undefined {
    return this.#zoneGroundPending.get(zoneGuid) ?? this.#zoneGroundQueries.get(zoneGuid);
  }
  private copyZoneGroundSnapshot(
    snapshot: WaterZoneGroundSnapshot,
    observe?: WaterOperationObserver,
  ): WaterZoneGroundSnapshot {
    const scope = beginWaterOperation(observe, 'water/zone/ground-snapshot-copy');
    try {
      return Object.freeze({
        ...snapshot,
        providers: Object.freeze(snapshot.providers.map(copyZoneTerrainProvider)),
      });
    } finally {
      endWaterOperation(scope);
    }
  }
  private makeZoneGroundQuerySnapshot(
    snapshot: WaterZoneGroundSnapshot,
  ): WaterZoneGroundQuerySnapshot {
    return Object.freeze({
      zoneGuid: snapshot.zoneGuid,
      zoneGeneration: snapshot.zoneGeneration,
      generation: snapshot.generation,
      pending: false,
      dirty: snapshot.dirty,
      providers: Object.freeze(
        snapshot.providers.map((provider) =>
          Object.freeze({
            entity: provider.entity,
            terrainGuid: provider.terrainGuid,
            terrainVersion: provider.terrainVersion,
            worldMatrixM: provider.worldMatrixM,
            boundsXZ: provider.boundsXZ,
          }),
        ),
      ),
    });
  }
  zoneViewWindow(
    zoneGuid: string,
    viewId: string,
    positionM: ArrayLike<number>,
  ): WaterZoneViewWindow | undefined {
    if (positionM.length !== 3 || !Array.from(positionM).every(Number.isFinite)) return undefined;
    const zone = this.zoneSnapshots().find((candidate) => candidate.guid === zoneGuid);
    if (!zone) return undefined;
    const key = JSON.stringify([zoneGuid, viewId]);
    const window = createWaterZoneViewWindow(
      zone,
      viewId,
      positionM,
      this.#sceneGeneration,
      this.#zoneViewWindows.get(key),
    );
    this.#zoneViewWindows.set(key, window);
    return window;
  }
  /** Build a CPU quadtree candidate and return a detached caller-owned snapshot. */
  buildZoneMeshView(
    zoneGuid: string,
    zoneGeneration: number,
    zone: WaterZoneAsset,
    view: WaterMeshViewInput,
    observe?: WaterOperationObserver,
  ): Result<WaterZoneMeshPublication, WaterError> {
    const result = this.#buildZoneMeshView(zoneGuid, zoneGeneration, zone, view, observe);
    if (!result.ok) return result;
    const copyScope = beginWaterOperation(observe, 'water/mesh/publication-copy');
    try {
      return ok(copyFrozenSnapshot(result.value));
    } finally {
      endWaterOperation(copyScope);
    }
  }
  #zoneMeshBodies(zoneGuid: string) {
    const rows: { guid: string; body: Admitted; insertionOrder: number; meshGeneration: number }[] =
      [];
    let order = 0;
    for (const [guid, body] of this.#bodies) {
      const insertionOrder = order++;
      if (body.asset.zoneGuid === zoneGuid && body.asset.flags.affectsWaterMesh)
        rows.push({
          guid,
          body,
          insertionOrder,
          meshGeneration: requireWaterValue(body.outputGenerations.get('waterMesh')),
        });
    }
    return rows.sort((a, b) => a.guid.localeCompare(b.guid));
  }
  #buildZoneMeshView(
    zoneGuid: string,
    zoneGeneration: number,
    zone: WaterZoneAsset,
    view: WaterMeshViewInput,
    observe?: WaterOperationObserver,
  ): Result<WaterZoneMeshPublication, WaterError> {
    const liveZone = this.resolveZone(zoneGuid);
    const matchesAcceptedZone = (): boolean =>
      liveZone?.asset === zone ||
      (liveZone?.asset === undefined &&
        this.enumerateZones().some(
          (snapshot) =>
            snapshot.guid === zoneGuid &&
            snapshot.generation === zoneGeneration &&
            snapshot.asset === zone,
        ));
    if (
      !liveZone ||
      liveZone.generation !== zoneGeneration ||
      !matchesAcceptedZone() ||
      zone.kind !== 'water-zone'
    )
      return waterErr(
        'stale-generation',
        'the accepted live Zone asset and transform at the requested generation',
        'reconcile the Scene Zone and pass its accepted asset before building CPU WaterMesh tiles',
      );
    const key = JSON.stringify([zoneGuid, view.viewId]);
    // Accepted Body generations own their frozen geometry/material inputs. A live callback has no such proof.
    const signatureMatchScope = beginWaterOperation(observe, 'water/mesh/input-signature-match');
    let buildInputs: string | undefined;
    let committed: WaterZoneMeshPublication | undefined;
    const matchBuildInputs = () => {
      try {
        buildInputs =
          view.occluded === undefined
            ? canonicalJson({
                zone,
                zoneGeneration,
                worldMatrixM: liveZone.worldMatrixM ?? IDENTITY_MATRIX,
                bodies: [...this.#bodies].map(([guid, body]) => [
                  guid,
                  body.generation,
                  body.outputGenerations.get('waterMesh'),
                ]),
                observerM: view.observerM,
                frustumPlanes: view.frustumPlanes,
                waterInfoBoundsXZ: view.waterInfoBoundsXZ,
              })
            : undefined;
        committed = this.#zoneMeshViews.get(key);
        if (buildInputs !== undefined) {
          if (committed && this.#zoneMeshBuildInputs.get(committed)?.signature === buildInputs) {
            this.#zoneMeshCandidates.delete(key);
            return ok(committed);
          }
          const candidate = this.#zoneMeshCandidates.get(key);
          if (candidate && this.#zoneMeshBuildInputs.get(candidate)?.signature === buildInputs)
            return ok(candidate);
        }
      } finally {
        endWaterOperation(signatureMatchScope);
      }

      return undefined;
    };
    const retained = matchBuildInputs();
    if (retained !== undefined) return retained;
    const snapshots = this.#zoneMeshBodies(zoneGuid);
    if (snapshots.some(({ body }) => !waterMeshBodyTransformSupported(body.worldMatrixM)))
      return waterErr(
        'invalid-source',
        'WaterMesh Body transforms with a world-horizontal surface (translation, yaw and scale; no pitch or roll)',
        'remove Body pitch/roll before publishing the flat-XZ WaterMesh surface',
      );
    const zoneDomain = projectZoneMeshDomain(zone, liveZone.worldMatrixM ?? IDENTITY_MATRIX);
    if (!zoneDomain.ok) return zoneDomain;
    const { worldMatrix, originXZ, extentX, extentZ, maxX, maxZ } = zoneDomain.value;
    const bodies = snapshots.map(({ guid, body, insertionOrder }) =>
      buildZoneMeshBodyInput(guid, body, insertionOrder),
    );
    const prepareFarDomain = () => {
      const zoneScaleX = Math.hypot(
        requireWaterValue(worldMatrix[0]),
        requireWaterValue(worldMatrix[1]),
        requireWaterValue(worldMatrix[2]),
      );
      const zoneScaleZ = Math.hypot(
        requireWaterValue(worldMatrix[8]),
        requireWaterValue(worldMatrix[9]),
        requireWaterValue(worldMatrix[10]),
      );
      const tileSizeM = zone.tileSizeM * zoneScaleX;
      const hasOcean = bodies.some((b) => b.type === 'ocean' && b.visible && b.affectsWaterMesh);
      const followsViewWindow = zone.farMeshBoundary === 'view-window';
      if (
        followsViewWindow &&
        (!hasOcean ||
          !zone.waterInfo.localTessellation ||
          zone.farExtentM === undefined ||
          zone.farMaterialGuid === undefined)
      )
        return waterErr(
          'invalid-source',
          'view-window far mesh has an active Ocean owner, local tessellation, far extent and material',
          'enable local Ocean tessellation with far extent and material, or use the default zone boundary',
        );
      const farOwnerCandidates =
        !hasOcean && zone.farOwnerBodyGuid !== undefined
          ? snapshots.filter(
              ({ body }) =>
                body.sourceAssetGuid.toLowerCase() ===
                  requireWaterValue(zone.farOwnerBodyGuid).toLowerCase() &&
                body.asset.renderOptions?.visible !== false,
            )
          : [];
      if (!hasOcean && zone.farOwnerBodyGuid !== undefined && farOwnerCandidates.length !== 1)
        return waterErr(
          'invalid-source',
          'exactly one active visible WaterBody instance in this Zone matches farOwnerBodyGuid',
          'bind one matching Body instance to the Zone, or give repeated instances distinct source assets before publishing no-Ocean far tiles',
          { farOwnerBodyGuid: zone.farOwnerBodyGuid, matchCount: farOwnerCandidates.length },
        );
      const farOwner = farOwnerCandidates[0];
      const farWaterLevelM =
        !hasOcean && zone.farWaterLevelM !== undefined
          ? transformPoint(worldMatrix, [0, zone.farWaterLevelM, 0])[1]
          : undefined;
      const window = this.zoneViewWindow(zoneGuid, view.viewId, view.observerM);
      let farInnerBounds: Readonly<{ minM: Vec2; maxM: Vec2 }> = {
        minM: originXZ,
        maxM: [maxX, maxZ],
      };
      if (followsViewWindow) {
        if (window === undefined)
          return waterErr(
            'invalid-source',
            'view-window far mesh has an accepted Zone view window',
            'restore the current Zone view window before publishing its near and far mesh',
          );
        farInnerBounds = viewWindowInnerBounds(window, view.waterInfoBoundsXZ);
      }
      const far = zone.farExtentM
        ? {
            extentM: [
              zone.farExtentM.spanXM * zoneScaleX,
              zone.farExtentM.spanZM * zoneScaleZ,
            ] satisfies Vec2,
            innerBoundsXZ: farInnerBounds,
            ...(zone.farMaterialGuid ? { materialKey: zone.farMaterialGuid } : {}),
            ...(farOwner ? { ownerGuid: farOwner.guid } : {}),
            ...(farWaterLevelM === undefined ? {} : { waterLevelM: farWaterLevelM }),
          }
        : undefined;
      return ok({ tileSizeM, window, far, followsViewWindow, farInnerBounds });
    };
    const farDomain = prepareFarDomain();
    if (!farDomain.ok) return farDomain;
    const { tileSizeM, window, far, followsViewWindow, farInnerBounds } = farDomain.value;
    const buildState = this.#prepareZoneMeshBuilder(
      key,
      committed,
      {
        zoneGuid,
        zoneGeneration,
        originXZ: window?.meshOriginXZ ?? originXZ,
        extentM: window?.meshExtentXZ ?? [extentX, extentZ],
        tileSizeM,
        tessellationFactor: zone.tessellationFactor,
        lodScale: zone.lodScale,
        ...(zone.gpuMesh === undefined ? {} : { nearMesh: 'gpu' as const }),
        ...(far ? { far } : {}),
        bodies,
      },
      buildInputs ?? '',
    );
    const built = buildState.builder.build(
      followsViewWindow ? { ...view, waterInfoBoundsXZ: farInnerBounds } : view,
    );
    if (!built.ok)
      return waterErr(
        'invalid-source',
        'CPU WaterMesh build inputs derived from accepted Zone and Body snapshots',
        'retain the prior WaterMesh view and repair the invalid geometry or Zone settings',
        built.error.detail,
      );
    return this.#publishZoneMeshCandidate(
      key,
      zoneGuid,
      zoneGeneration,
      zone,
      view,
      bodies,
      snapshots,
      built.value,
      buildState,
      buildInputs,
      committed,
      observe,
    );
  }
  #publishZoneMeshCandidate(
    key: string,
    zoneGuid: string,
    zoneGeneration: number,
    zone: WaterZoneAsset,
    view: WaterMeshViewInput,
    bodies: readonly WaterMeshBodyInput[],
    snapshots: readonly { guid: string; body: Admitted; meshGeneration: number }[],
    receipt: WaterZoneMeshPublication['receipt'],
    buildState: {
      signature: string;
      geometrySignature: string;
      lineage: number;
      builder: WaterMeshViewBuilder;
    },
    buildInputs: string | undefined,
    committed: WaterZoneMeshPublication | undefined,
    observe: WaterOperationObserver | undefined,
  ): Result<WaterZoneMeshPublication, WaterError> {
    const waterInfoFormat: WaterZoneMeshPublication['waterInfoFormat'] =
      zone.waterInfo.format === 'rgba32f' ? 'rgba32float' : 'rgba16float';
    const sourceGenerations = Object.freeze(
      Object.fromEntries(snapshots.map(({ guid, body }) => [guid, body.generation])),
    );
    const waterMeshOutputGenerations = Object.freeze(
      Object.fromEntries(snapshots.map(({ guid, meshGeneration }) => [guid, meshGeneration])),
    );
    if (
      this.resolveZone(zoneGuid)?.generation !== zoneGeneration ||
      !snapshots.every(({ guid, body }) => this.#bodies.get(guid)?.generation === body.generation)
    )
      return waterErr(
        'stale-generation',
        'unchanged Zone and Body generations through mesh publication',
        'discard this build and retry with the current Scene snapshot',
      );
    const pubScope = beginWaterOperation(observe, 'water/mesh/publication-signature-match');
    let digest: string;
    try {
      digest = canonicalJson({
        zoneGuid,
        zoneGeneration,
        waterInfoFormat,
        sourceGenerations,
        waterMeshOutputGenerations,
        viewId: view.viewId,
        layout: receipt.layout,
        bodyOrder: bodies.map((b) => [b.guid, b.generation, b.materialKey]),
        instances: encodeBase64(receipt.instanceBytes),
        coverage: encodeBase64(receipt.coverageBytes),
      });
      if (committed?.digest === digest) {
        this.#zoneMeshCandidates.delete(key);
        if (buildInputs !== undefined) this.#zoneMeshBuildInputs.set(committed, buildState);
        return ok(committed);
      }
    } finally {
      endWaterOperation(pubScope);
    }
    const publication: WaterZoneMeshPublication = Object.freeze({
      zoneGuid,
      zoneGeneration,
      waterInfoFormat,
      viewId: view.viewId,
      publicationGeneration: ++this.#waterMeshPublicationGeneration,
      sourceGenerations,
      waterMeshOutputGenerations,
      digest,
      current: true,
      receipt,
    });
    if (buildState.lineage === 0) buildState.lineage = publication.publicationGeneration;
    this.#zoneMeshBuildInputs.set(publication, buildState);
    this.#zoneMeshCandidates.set(key, publication);
    return ok(publication);
  }
  #prepareZoneMeshBuilder(
    key: string,
    committed: WaterZoneMeshPublication | undefined,
    input: WaterMeshBuildInput,
    signature: string,
  ) {
    const geometrySignature = canonicalJson(input);
    const previous = this.#zoneMeshCandidates.get(key) ?? committed;
    const previousBuild =
      previous === undefined ? undefined : this.#zoneMeshBuildInputs.get(previous);
    return {
      signature,
      geometrySignature,
      lineage: previousBuild?.lineage ?? 0,
      builder:
        previousBuild?.geometrySignature === geometrySignature
          ? previousBuild.builder
          : new WaterMeshViewBuilder(input),
    };
  }
  zoneMeshView(
    zoneGuid: string,
    viewId: string,
    observe?: WaterOperationObserver,
  ): WaterZoneMeshPublication | undefined {
    const publication = this.#zoneMeshView(zoneGuid, viewId);
    if (publication === undefined) return undefined;
    const copyScope = beginWaterOperation(observe, 'water/mesh/publication-copy');
    try {
      return copyFrozenSnapshot(publication);
    } finally {
      endWaterOperation(copyScope);
    }
  }
  #zoneMeshView(zoneGuid: string, viewId: string): WaterZoneMeshPublication | undefined {
    const publication = this.#zoneMeshViews.get(JSON.stringify([zoneGuid, viewId]));
    if (!publication) return undefined;
    const current =
      this.resolveZone(zoneGuid)?.generation === publication.zoneGeneration &&
      Object.entries(publication.sourceGenerations).every(
        ([guid, generation]) => this.#bodies.get(guid)?.generation === generation,
      );
    return current === publication.current
      ? publication
      : Object.freeze({ ...publication, current });
  }
  /** Candidate views become the retained proxy only after their WaterInfo/wave closure is submitted. */
  waterMeshCandidateViews(
    viewId: string,
    observe?: WaterOperationObserver,
  ): readonly WaterZoneMeshPublication[] {
    const publications = this.#waterMeshCandidateViews(viewId);
    if (publications.length === 0) return Object.freeze([]);
    const copyScope = beginWaterOperation(observe, 'water/mesh/publication-copy');
    try {
      return Object.freeze(publications.map((publication) => copyFrozenSnapshot(publication)));
    } finally {
      endWaterOperation(copyScope);
    }
  }
  #waterMeshCandidateViews(viewId: string): readonly WaterZoneMeshPublication[] {
    return Object.freeze(
      [...this.#zoneMeshCandidates.values()].filter((publication) => publication.viewId === viewId),
    );
  }
  /** Retire a view's CPU proxy state when its camera or renderer device ends. */
  retireWaterMeshView(viewId: string): void {
    this.#retireMeshRows((row) => row.viewId === viewId);
    this.#meshViewDevices.delete(viewId);
  }
  /** Retire publications only when a Zone leaves the Scene, not during a failed replacement. */
  retireWaterMeshZone(zoneGuid: string): void {
    this.#retireMeshRows((row) => row.zoneGuid === zoneGuid);
  }
  retireWaterMeshViewsExcept(viewIds: Iterable<string>): void {
    const live = new Set(viewIds);
    this.#retireMeshRows((row) => !live.has(row.viewId));
    for (const id of this.#meshViewDevices.keys())
      if (!live.has(id)) this.#meshViewDevices.delete(id);
  }
  #retireMeshRows(
    retired: (row: { readonly viewId: string; readonly zoneGuid: string }) => boolean,
  ): void {
    for (const rows of [
      this.#zoneViewWindows,
      this.#zoneMeshViews,
      this.#zoneMeshCandidates,
      this.#acceptedMeshOwners,
    ])
      for (const [key, row] of rows) if (retired(row)) rows.delete(key);
  }
  observeWaterMeshViewDevice(viewId: string, deviceGeneration: number): void {
    const previous = this.#meshViewDevices.get(viewId);
    if (previous !== undefined && previous !== deviceGeneration) this.retireWaterMeshView(viewId);
    this.#meshViewDevices.set(viewId, deviceGeneration);
  }
  acceptWaterMeshView(zoneGuid: string, viewId: string, publicationGeneration: number): boolean {
    const key = JSON.stringify([zoneGuid, viewId]);
    const candidate = this.#zoneMeshCandidates.get(key);
    return candidate?.publicationGeneration === publicationGeneration
      ? this.#acceptWaterMeshView(candidate)
      : false;
  }
  #meshBodyAt(guid: string, generation: number, zoneGuid: string): Admitted | undefined {
    const body = this.#bodies.get(guid);
    return body?.generation === generation && body.asset.zoneGuid === zoneGuid ? body : undefined;
  }
  #acceptWaterMeshView(candidate: WaterZoneMeshPublication): boolean {
    const { zoneGuid, viewId } = candidate;
    const key = JSON.stringify([zoneGuid, viewId]);
    const committed = this.#zoneMeshViews.get(key);
    const live = this.#zoneMeshCandidates.get(key) ?? committed;
    const lineage = live && this.#zoneMeshBuildInputs.get(live)?.lineage;
    if (
      lineage === undefined ||
      this.#zoneMeshBuildInputs.get(candidate)?.lineage !== lineage ||
      (committed !== undefined &&
        committed.publicationGeneration > candidate.publicationGeneration) ||
      this.resolveZone(zoneGuid)?.generation !== candidate.zoneGeneration ||
      !Object.entries(candidate.sourceGenerations).every(([guid, generation]) => {
        const body = this.#meshBodyAt(guid, generation, zoneGuid);
        return (
          body?.asset.flags.affectsWaterMesh === true &&
          body.outputGenerations.get('waterMesh') === candidate.waterMeshOutputGenerations[guid]
        );
      }) ||
      !candidate.receipt.buckets.every((bucket) =>
        bucket.ownerDraws.every(
          (draw) => this.#meshBodyAt(draw.ownerGuid, draw.ownerGeneration, zoneGuid) !== undefined,
        ),
      )
    )
      return false;
    for (const [guid, outputGeneration] of Object.entries(candidate.waterMeshOutputGenerations)) {
      const accepted = this.acceptOutput(guid, 'waterMesh', outputGeneration, {
        generation: candidate.publicationGeneration,
        digest: candidate.digest,
      });
      if (!accepted.ok) return false;
    }
    this.#zoneMeshViews.set(key, candidate);
    if (this.#zoneMeshCandidates.get(key) === candidate) this.#zoneMeshCandidates.delete(key);
    for (const guid of Object.keys(candidate.sourceGenerations))
      this.#acceptedMeshOwners.set(JSON.stringify([viewId, guid]), {
        viewId,
        zoneGuid,
        identity: null,
      });
    for (const bucket of candidate.receipt.buckets)
      for (const draw of bucket.ownerDraws) {
        const owner = Object.freeze({
          bodyGuid: draw.ownerGuid,
          bodyGeneration: draw.ownerGeneration,
          zoneGuid,
          zoneGeneration: candidate.zoneGeneration,
          waterInfoFormat: candidate.waterInfoFormat,
        });
        this.#acceptedMeshOwners.set(JSON.stringify([viewId, draw.ownerGuid]), {
          viewId,
          zoneGuid,
          identity: waterMeshOwnerIdentity(owner),
        });
      }
    return true;
  }
  /** Exact CPU proxy generations that extraction can draw for one renderer view. */
  waterMeshOwnerRoster(
    viewId: string,
    observe?: WaterOperationObserver,
  ): readonly WaterMeshOwnerRosterEntry[] {
    const scope = beginWaterOperation(observe, 'water/mesh/owner-roster');
    try {
      const roster = new Map<string, WaterMeshOwnerRosterEntry>();
      const committedOwners = new Set<string>();
      const committedBodyGuids = new Set<string>();
      const addPublication = (publication: WaterZoneMeshPublication, candidate: boolean) => {
        const zone = this.resolveZone(publication.zoneGuid);
        if (publication.viewId !== viewId || zone === undefined) return;
        for (const bucket of publication.receipt.buckets)
          for (const draw of bucket.ownerDraws) {
            const body = this.#bodies.get(draw.ownerGuid);
            if (
              body === undefined ||
              publication.sourceGenerations[draw.ownerGuid] !== draw.ownerGeneration ||
              body.asset.flags.affectsWaterMesh !== true ||
              body.asset.renderOptions?.visible === false ||
              !body.asset.zoneGuid
            )
              continue;
            const entry = Object.freeze({
              bodyGuid: draw.ownerGuid,
              bodyGeneration: draw.ownerGeneration,
              zoneGuid: publication.zoneGuid,
              zoneGeneration: publication.zoneGeneration,
              waterInfoFormat: publication.waterInfoFormat,
            });
            const key = waterMeshOwnerIdentity(entry);
            const acceptedOwnerKey = JSON.stringify([viewId, draw.ownerGuid]);
            const accepted = this.#acceptedMeshOwners.get(acceptedOwnerKey);
            if (!candidate && accepted !== undefined && accepted.identity !== key) continue;
            const bodyZone = this.resolveZone(body.asset.zoneGuid);
            if (bodyZone === undefined) continue;
            const mismatchedCandidate = (): boolean =>
              candidate &&
              ((committedBodyGuids.has(draw.ownerGuid) && !committedOwners.has(key)) ||
                zone.generation !== publication.zoneGeneration ||
                body.generation !== draw.ownerGeneration ||
                body.asset.zoneGuid !== publication.zoneGuid ||
                bodyZone.generation !== publication.zoneGeneration);
            if (mismatchedCandidate()) continue;
            roster.set(key, entry);
            if (!candidate) {
              committedOwners.add(key);
              committedBodyGuids.add(draw.ownerGuid);
            }
          }
      };
      for (const publication of this.#zoneMeshViews.values()) addPublication(publication, false);
      for (const publication of this.#zoneMeshCandidates.values())
        addPublication(publication, true);
      // Keep the public enumeration order while inspecting only admitted mesh fields.
      const gpuOwners: WaterMeshOwnerRosterEntry[] = [];
      for (const [guid, body] of this.#bodies) {
        const zoneGuid = body.asset.zoneGuid;
        if (
          !body.asset.flags.affectsWaterMesh ||
          body.asset.renderOptions?.visible === false ||
          !zoneGuid ||
          body.dirty.has('geometry') ||
          !body.acceptedOutputs.has('geometry')
        )
          continue;
        const zone = this.resolveZone(zoneGuid);
        if (!zone?.asset?.gpuMesh) continue;
        gpuOwners.push(
          Object.freeze({
            bodyGuid: guid,
            bodyGeneration: body.generation,
            zoneGuid,
            zoneGeneration: zone.generation,
            waterInfoFormat:
              zone.asset.waterInfo.format === 'rgba32f' ? 'rgba32float' : 'rgba16float',
          }),
        );
      }
      gpuOwners.sort((a, b) => a.bodyGuid.localeCompare(b.bodyGuid));
      for (const entry of gpuOwners) roster.set(waterMeshOwnerIdentity(entry), entry);
      return Object.freeze([...roster.values()]);
    } finally {
      endWaterOperation(scope);
    }
  }
  /** Invalidate the Zone ground input after an accepted Terrain closure replacement. */
  invalidateZoneGround(
    zoneGuid: string,
    zoneGeneration: number,
    observe?: WaterOperationObserver,
  ): Result<WaterZoneGroundSnapshot, WaterError> {
    const previous = this.#zoneGround.get(zoneGuid);
    const live = this.resolveZone(zoneGuid);
    if (
      !previous ||
      !live ||
      live.generation !== zoneGeneration ||
      previous.zoneGeneration !== zoneGeneration
    )
      return waterErr(
        'stale-generation',
        'the accepted Terrain belongs to the current Zone generation',
        'reconcile the live Zone and Terrain provider before invalidating ground input',
      );
    const snapshot = Object.freeze({
      ...previous,
      generation: ++this.#sceneGeneration,
      dirty: true,
    });
    this.#zoneGround.set(zoneGuid, snapshot);
    this.#zoneGroundQueries.set(zoneGuid, this.makeZoneGroundQuerySnapshot(snapshot));
    this.refreshPendingZoneGroundQuery(zoneGuid);
    return ok(this.copyZoneGroundSnapshot(snapshot, observe));
  }
  /** A consumer may clear dirty only for the Zone input generation it actually read. */
  acceptZoneGround(zoneGuid: string, generation: number): Result<boolean, WaterError> {
    const previous = this.#zoneGround.get(zoneGuid);
    if (!previous || previous.generation !== generation)
      return waterErr(
        'stale-generation',
        'the current Zone ground input generation',
        'discard this WaterInfo ground result and recapture the current Terrain provider',
      );
    if (!previous.dirty) return ok(false);
    const snapshot = Object.freeze({ ...previous, dirty: false });
    this.#zoneGround.set(zoneGuid, snapshot);
    this.#zoneGroundQueries.set(zoneGuid, this.makeZoneGroundQuerySnapshot(snapshot));
    this.refreshPendingZoneGroundQuery(zoneGuid);
    return ok(true);
  }
  unobserveZoneGround(zoneGuid: string): void {
    this.#zoneGround.delete(zoneGuid);
    this.#zoneGroundQueries.delete(zoneGuid);
    this.#zoneGroundPending.delete(zoneGuid);
  }
  private resolveBodyZoneBinding(asset: WaterBodyAsset): WaterZoneBinding {
    const requestedGuid = asset.zoneGuid;
    const zone = requestedGuid ? this.resolveZone(requestedGuid) : undefined;
    const binding: WaterZoneBinding = zone
      ? {
          kind: 'bound',
          zoneGuid: requireWaterValue(requestedGuid),
          zoneGeneration: zone.generation,
          worldMatrixM: Object.freeze([...(zone.worldMatrixM ?? IDENTITY_MATRIX)]),
        }
      : {
          kind: 'zone-unbound',
          ...(requestedGuid ? { requestedGuid } : {}),
          retryOnCatalogChange: true,
        };
    return Object.freeze(binding);
  }
  /** Read live publication identity without copying unrelated outputs, receipts, or edit history. */
  bodyGeneration(guid: string): number | undefined {
    return this.#bodies.get(guid)?.generation;
  }
  bodyOutputStatus(guid: string, kind: WaterDirtyKind): WaterOutputAvailability | undefined {
    const body = this.#bodies.get(guid);
    if (!body) return undefined;
    const zoneBound =
      (kind !== 'waterInfo' && kind !== 'waterMesh') ||
      (!!body.asset.zoneGuid && !!this.resolveZone(body.asset.zoneGuid));
    return bodyOutputStatus(body, kind, zoneBound);
  }
  snapshot(guid: string): WaterBodySnapshot | undefined {
    const source = this.#bodies.get(guid);
    if (!source) return undefined;
    return this.snapshotOf(guid, source);
  }
  /** Detached target snapshot for the current staged River transform, if any. */
  sceneCandidateSnapshot(guid: string): WaterBodySnapshot | undefined {
    const candidate = this.#bakedQueryGridCandidates.get(guid);
    return candidate?.sceneCandidate === undefined
      ? undefined
      : this.snapshotOf(guid, candidate.sceneCandidate);
  }
  private snapshotOf(guid: string, source: Admitted): WaterBodySnapshot {
    const binding = this.resolveBodyZoneBinding(source.asset);
    const generations = Object.freeze(
      Object.fromEntries(source.outputGenerations),
    ) as WaterBodySnapshot['outputGenerations'];
    return Object.freeze({
      guid,
      sourceAssetGuid: source.sourceAssetGuid,
      ...(source.instanceEntity === undefined ? {} : { instanceEntity: source.instanceEntity }),
      worldMatrixM: source.worldMatrixM,
      sourceVersion: source.version,
      ...(source.sourcePublication ? { sourcePublication: source.sourcePublication } : {}),
      sceneGeneration: source.generation,
      outputGenerations: generations,
      exclusionVolumes: source.exclusionVolumes,
      asset: source.asset,
      binding,
      dependencies: source.dependencies,
      outputs: Object.freeze({
        geometry: bodyOutputStatus(source, 'geometry', binding.kind === 'bound'),
        waterInfo: bodyOutputStatus(source, 'waterInfo', binding.kind === 'bound'),
        waterMesh: bodyOutputStatus(source, 'waterMesh', binding.kind === 'bound'),
        terrainBrush: bodyOutputStatus(source, 'terrainBrush', binding.kind === 'bound'),
        collision: bodyOutputStatus(source, 'collision', binding.kind === 'bound'),
        query: bodyOutputStatus(source, 'query', binding.kind === 'bound'),
        material: bodyOutputStatus(source, 'material', binding.kind === 'bound'),
      }),
      outputReceipts: Object.freeze(Object.fromEntries(source.acceptedOutputs)),
      dirty: readonlySetView(new Set(source.dirty)),
    });
  }
  /** Query one body in this Scene's owner scope; no global body search is performed. */
  queryBody(
    guid: string,
    input: WaterQueryInput,
    observe?: WaterOperationObserver,
  ): Result<WaterQueryResult, WaterError> {
    const source = this.#bodies.get(guid);
    if (!source) return queryWaterBodySnapshot(undefined, input, undefined, 'synchronous', observe);
    const binding = this.resolveBodyZoneBinding(source.asset);
    const snapshot: WaterQueryBodySnapshot = Object.freeze({
      guid,
      sceneGeneration: source.generation,
      asset: source.asset,
      worldMatrixM: source.worldMatrixM,
      binding,
      dependencies: source.dependencies,
      exclusionVolumes: source.exclusionVolumes,
    });
    if (
      !input ||
      typeof input !== 'object' ||
      !Array.isArray(input.positionM) ||
      input.positionM.length !== 3 ||
      !Array.from(input.positionM).every(Number.isFinite)
    )
      return queryWaterBodySnapshot(snapshot, input, undefined, 'synchronous', observe);
    if (input.baked !== undefined)
      return waterErr(
        'query-data-unavailable',
        'Baked query data published by this WaterSystem for the current Body generation',
        'publish the accepted Baked grid with publishBakedQueryGrid and omit input.baked',
      );
    const ground =
      binding.kind === 'bound' ? this.#zoneGroundQueries.get(binding.zoneGuid) : undefined;
    const publishedBaked = this.#bakedQueryGrids.get(guid);
    const baked =
      publishedBaked?.bodyGeneration === snapshot.sceneGeneration
        ? publishedBaked.source
        : undefined;
    const effectiveInput = baked !== undefined ? { ...input, baked } : input;
    const preparation = source.wavePreparation;
    const terrainRoutingScope = beginWaterOperation(observe, 'water/query/terrain-routing');
    let needsTerrain: boolean;
    try {
      needsTerrain = preparedWaterQueryNeedsTerrain(snapshot, effectiveInput, preparation);
    } finally {
      endWaterOperation(terrainRoutingScope);
    }
    let terrainSample: WaterTerrainQuerySample | undefined;
    if (needsTerrain) {
      const terrainScope = beginWaterOperation(observe, 'water/query/terrain-sample');
      try {
        terrainSample = this.resolveTerrainQuery(snapshot, ground, input.positionM);
      } finally {
        endWaterOperation(terrainScope);
      }
    }
    const queried = queryPreparedWaterBodySnapshot(
      snapshot,
      effectiveInput,
      terrainSample,
      'synchronous',
      preparation,
      source.splinePreparation,
      observe,
    );
    if (!queried.ok || !this.#oceanPatch) return queried;
    const residualScope = beginWaterOperation(observe, 'water/query/residual-evaluation');
    try {
      return this.#oceanPatch.applyQueryResidual(queried.value, input);
    } finally {
      endWaterOperation(residualScope);
    }
  }
  #resolveBodyAtGeneration(guid: string, bodyGeneration: number): Admitted | undefined {
    const active = this.#bodies.get(guid);
    const pending = this.#bakedQueryGridCandidates.get(guid);
    return pending?.bodyGeneration === bodyGeneration ? (pending.sceneCandidate ?? active) : active;
  }
  /** Stage one Bake replacement; River query publication waits for its matching Physics receipt. */
  publishBakedQueryGrid(
    guid: string,
    bodyGeneration: number,
    publication: WaterBakedQueryPublication,
  ): Result<void, WaterError> {
    const body = this.#resolveBodyAtGeneration(guid, bodyGeneration);
    if (!body || body.generation !== bodyGeneration)
      return waterErr(
        'stale-generation',
        'the current WaterBody generation for its Baked source',
        'rebuild and publish the grid for the current body snapshot',
        { guid, expectedGeneration: bodyGeneration, actualGeneration: body?.generation },
      );
    if (!isValidBakedGridPublication(publication))
      return waterErr(
        'query-data-unavailable',
        'enabled current-generation Baked grid with finite RGBA samples and positive spacing',
        'repair the Baked capture before publishing it',
        { guid, bodyGeneration },
      );
    const { grid } = publication;
    const lane = this.#validateBakedPublicationLane(guid, bodyGeneration, body, publication, grid);
    if (!lane.ok) return lane;
    const candidateSource = Object.freeze({
      enabled: true,
      componentValid: true,
      dataValid: true,
      grid: snapshotWaterBakedQueryGrid(grid),
    });
    const pending = this.#bakedQueryGridCandidates.get(guid);
    if (pending?.bodyGeneration === bodyGeneration) {
      if (pending.source !== null && sameBakedQueryGridFields(pending.source.grid, grid)) {
        if (!sameBakedQueryGrid(pending.source.grid, grid))
          this.#bakedQueryGridCandidates.set(
            guid,
            Object.freeze({ ...pending, source: candidateSource }),
          );
        return ok(undefined);
      }
      if (pending.phase) return err(bakedAdmissionPending(guid, pending));
      if (pending.sceneCandidate !== undefined) {
        this.stageBakedQueryGridCandidate(guid, bodyGeneration, candidateSource);
        return ok(undefined);
      }
      return waterErr(
        'query-data-unavailable',
        'the staged River Bake candidate to finish or be rejected before replacement',
        'retain the last accepted grid and retry the new Bake after collision reconciliation',
        { guid, bodyGeneration, pendingOutputGeneration: pending.outputGeneration },
      );
    }
    const accepted = this.#bakedQueryGrids.get(guid);
    if (
      accepted?.bodyGeneration === bodyGeneration &&
      pending === undefined &&
      sameBakedQueryGridFields(accepted.source.grid, grid)
    ) {
      if (!sameBakedQueryGrid(accepted.source.grid, grid)) {
        this.#bakedQueryGrids.set(guid, Object.freeze({ bodyGeneration, source: candidateSource }));
        this.#bakedQueryRevision += 1;
      }
      return ok(undefined);
    }
    if (body.asset.type === 'river' && body.asset.collision.enabled) {
      this.stageBakedQueryGridCandidate(guid, bodyGeneration, candidateSource);
      return ok(undefined);
    }
    this.#bakedQueryGridCandidates.delete(guid);
    this.#bakedQueryGrids.set(guid, Object.freeze({ bodyGeneration, source: candidateSource }));
    this.#bakedQueryRevision += 1;
    return ok(undefined);
  }
  #validateBakedPublicationLane(
    guid: string,
    bodyGeneration: number,
    body: Admitted,
    source: WaterBakedQueryPublication,
    grid: WaterBakedQueryGrid,
  ): Result<void, WaterError> {
    const lineage = snapshotWaterBakedQueryLineage(grid.lineage);
    const declaredVersion = isRecord(grid.lineage) ? grid.lineage.version : undefined;
    if (declaredVersion === 'water-river-bake/2' && lineage?.version !== 'water-river-bake/2')
      return waterErr(
        'query-data-unavailable',
        'a complete /2 River Bake lineage with matching capture frame identity',
        'repair malformed version-2 capture metadata instead of publishing it as legacy data',
        { guid, bodyGeneration, lineageVersion: declaredVersion },
      );
    if (source.kind === 'durable-pack')
      return this.#validateDurableBakedCapture(guid, bodyGeneration, body, grid, lineage);
    if (source.kind !== 'live-capture')
      return waterErr(
        'invalid-source',
        'an explicit live-capture or durable-pack River Bake publication lane',
        'decode durable Pack texture bytes through decodeWaterRiverBake before publication',
        { guid, bodyGeneration },
      );
    if (
      lineage?.version === 'water-river-bake/1' &&
      (lineage.sourceBodyGeneration !== bodyGeneration ||
        lineage.sourceBodyGuid.toLowerCase() !== body.sourceAssetGuid.toLowerCase())
    )
      return waterErr(
        'query-data-unavailable',
        'same-generation live /1 River Bake capture with the current Body GUID',
        'capture a new live Bake after replacing or reloading the WaterBody',
        {
          guid,
          bodyGeneration,
          publication: 'live-capture',
          lineageVersion: lineage.version,
          sourceBodyGeneration: lineage.sourceBodyGeneration,
        },
      );
    if (lineage?.version === 'water-river-bake/2') {
      const geometryHash = waterRiverBakeGeometryProjectionHash(body.asset);
      if (
        lineage.sourceBodyGeneration !== bodyGeneration ||
        lineage.sourceBodyGuid.toLowerCase() !== body.sourceAssetGuid.toLowerCase() ||
        lineage.sourceGeometryProjectionHash !== geometryHash ||
        !sameMatrixF32(lineage.sourceWorldMatrixM, body.worldMatrixM)
      )
        return waterErr(
          'query-data-unavailable',
          'the same-generation live River Bake capture with its captured Body geometry and Scene matrix',
          'capture a new Bake after the current River source or full Scene matrix is admitted',
          { guid, bodyGeneration },
        );
    }
    return ok(undefined);
  }
  #matchesSimulationLattice(
    simulation: WaterAdvancedSimulation,
    grid: WaterBakedQueryGrid,
  ): boolean {
    const { transform } = simulation.inspect();
    const config = simulation.recipe.asset.riverBakeConfig;
    const resolution = simulation.recipe.asset.shallowStageConfig?.gridResolution;
    if (!config || !resolution || transform.yawRadians !== 0) return false;
    const expectedSpacing = [
      config.bakeExtentM[0] / resolution[0],
      config.bakeExtentM[1] / resolution[1],
    ];
    const expectedOrigin = [
      transform.centerXZ[0] - config.bakeExtentM[0] / 2 + requireWaterValue(expectedSpacing[0]) / 2,
      transform.centerXZ[1] - config.bakeExtentM[1] / 2 + requireWaterValue(expectedSpacing[1]) / 2,
    ];
    return (
      grid.width === resolution[0] &&
      grid.height === resolution[1] &&
      grid.originY === transform.heightOriginM &&
      grid.originXZ.every((value, index) => value === expectedOrigin[index]) &&
      grid.spacingXZ.every((value, index) => value === expectedSpacing[index])
    );
  }
  #validateDurableBakedCapture(
    guid: string,
    bodyGeneration: number,
    body: Admitted,
    grid: WaterBakedQueryGrid,
    lineage: ReturnType<typeof snapshotWaterBakedQueryLineage>,
  ): Result<void, WaterError> {
    const geometryHash = waterRiverBakeGeometryProjectionHash(body.asset);
    const durableMatches =
      body.asset.type === 'river' &&
      lineage?.version === 'water-river-bake/2' &&
      lineage.textureRevision !== undefined &&
      lineage.normalTextureRevision !== undefined &&
      lineage.sourceBodyGuid.toLowerCase() === body.sourceAssetGuid.toLowerCase() &&
      lineage.sourceFrame.generation === lineage.simulationGeneration &&
      lineage.sourceFrame.sequence === lineage.sequence &&
      lineage.sourceGeometryProjectionHash === geometryHash &&
      sameMatrixF32(lineage.sourceWorldMatrixM, body.worldMatrixM) &&
      geometryHash !== undefined;
    if (!durableMatches)
      return waterErr(
        'query-data-unavailable',
        'a durable /2 River Bake decoded from its loaded Pack texture and matching current Body GUID, geometry projection and complete Scene matrix',
        're-bake from the current River frame; version-1 Pack lineage is retained for decoding but cannot authorize cold publication',
        { guid, bodyGeneration, publication: 'durable-pack', lineageVersion: lineage?.version },
      );
    const matchingSimulation = [...this.#advanced.values()].find(
      (simulation) =>
        simulation.body.guid === guid &&
        simulation.body.generation === body.generation &&
        simulation.recipe.guid === lineage.sourceRecipeGuid,
    );
    if (matchingSimulation && !this.#matchesSimulationLattice(matchingSimulation, grid))
      return waterErr(
        'query-data-unavailable',
        'durable River Bake world lattice matching the current explicit capture domain placement, extent and resolution',
        'capture a replacement grid at the current shallow simulation placement before publishing the durable Pack source',
        { guid, bodyGeneration, sourceRecipeGuid: lineage.sourceRecipeGuid },
      );
    return ok(undefined);
  }
  /** Stage removal; River keeps its accepted query source until native collision catches up. */
  clearBakedQueryGrid(guid: string, bodyGeneration: number): Result<boolean, WaterError> {
    const body = this.#resolveBodyAtGeneration(guid, bodyGeneration);
    if (!body)
      return waterErr(
        'missing-dependency',
        'a mounted Body instance in this WaterSystem',
        'mount the Scene WaterBody before clearing its Baked query source',
        { guid, bodyGeneration },
      );
    if (body.generation !== bodyGeneration)
      return waterErr(
        'stale-generation',
        'the current WaterBody generation for its Baked source',
        'retry clearing the grid against the current Body snapshot',
        { guid, expectedGeneration: bodyGeneration, actualGeneration: body.generation },
      );
    const pending = this.#bakedQueryGridCandidates.get(guid);
    const published = this.#bakedQueryGrids.get(guid);
    if (pending?.phase) return err(bakedAdmissionPending(guid, pending));
    if (pending?.bodyGeneration === bodyGeneration && pending.sceneCandidate !== undefined) {
      if (!pending.explicitBakeClear)
        this.#bakedQueryGridCandidates.set(
          guid,
          Object.freeze({ ...pending, source: null, explicitBakeClear: true }),
        );
      return ok(true);
    }
    if (pending?.bodyGeneration === bodyGeneration && pending.source === null) return ok(true);
    if (pending?.bodyGeneration === bodyGeneration)
      return waterErr(
        'query-data-unavailable',
        'the staged River Bake candidate to finish or be rejected before clearing',
        'retain the last accepted grid and retry clearing after collision reconciliation',
        { guid, bodyGeneration, pendingOutputGeneration: pending.outputGeneration },
      );
    if (published?.bodyGeneration !== bodyGeneration && pending?.bodyGeneration !== bodyGeneration)
      return ok(false);
    if (body.asset.type === 'river' && body.asset.collision.enabled) {
      this.stageBakedQueryGridCandidate(guid, bodyGeneration, null);
      return ok(true);
    }
    this.#bakedQueryGridCandidates.delete(guid);
    const cleared = this.#bakedQueryGrids.delete(guid);
    if (cleared) this.#bakedQueryRevision += 1;
    return ok(cleared);
  }
  private stageBakedQueryGridCandidate(
    guid: string,
    bodyGeneration: number,
    source: BakedQueryGridSource | null,
  ): void {
    const previous = this.#bakedQueryGridCandidates.get(guid);
    const body = this.#resolveBodyAtGeneration(guid, bodyGeneration);
    if (!body || body.generation !== bodyGeneration) return;
    const outputGeneration = ++this.#sceneGeneration;
    const sceneCandidate = previous?.sceneCandidate;
    if (sceneCandidate !== undefined && previous !== undefined) {
      const outputGenerations = new Map(sceneCandidate.outputGenerations).set(
        'collision',
        outputGeneration,
      );
      const dirty = new Set(sceneCandidate.dirty).add('collision');
      const { phase: _phase, explicitBakeClear, ...kept } = previous;
      this.#bakedQueryGridCandidates.set(
        guid,
        Object.freeze({
          ...kept,
          bodyGeneration,
          outputGeneration,
          source,
          sceneCandidate: { ...sceneCandidate, outputGenerations, dirty },
          ...(source === null && explicitBakeClear === true ? { explicitBakeClear: true } : {}),
        }),
      );
      return;
    }
    this.#bakedQueryGridCandidates.set(
      guid,
      Object.freeze({
        bodyGeneration,
        outputGeneration,
        source,
        ...(previous?.baseBodyGeneration === undefined
          ? {}
          : { baseBodyGeneration: previous.baseBodyGeneration }),
      }),
    );
  }
  /** Availability reads never detach the grid or implicitly enable a material branch. */
  hasBakedQueryGrid(guid: string, bodyGeneration: number): boolean {
    return (
      this.#bodies.get(guid)?.generation === bodyGeneration &&
      this.#bakedQueryGrids.get(guid)?.bodyGeneration === bodyGeneration
    );
  }
  get bakedQueryRevision(): number {
    return this.#bakedQueryRevision;
  }
  #acceptedBake(guid: string, generation: number): BakedQueryGridSource | undefined {
    const accepted = this.#bakedQueryGrids.get(guid);
    return accepted?.bodyGeneration === generation ? accepted.source : undefined;
  }
  /** The current body's frozen lineage. Null marks a present Bake or staged clear without lineage. */
  bakedQueryLineage(
    guid: string,
    source: 'accepted' | 'candidate',
  ): WaterBakedQueryGrid['lineage'] | null {
    const generation = this.#bodies.get(guid)?.generation;
    if (generation === undefined) return undefined;
    if (source === 'accepted') {
      const accepted = this.#acceptedBake(guid, generation);
      return accepted === undefined ? undefined : (accepted.grid.lineage ?? null);
    }
    const candidate = this.#bakedQueryGridCandidates.get(guid);
    return candidate?.bodyGeneration === generation
      ? (candidate.source?.grid.lineage ?? null)
      : undefined;
  }
  /** Returns a detached snapshot so callers cannot mutate the accepted Baked closure. */
  bakedQueryGrid(
    guid: string,
    bodyGeneration: number,
  ): NonNullable<WaterQueryInput['baked']> | undefined {
    const published = this.#acceptedBake(guid, bodyGeneration);
    if (published === undefined) return undefined;
    const { grid } = published;
    return Object.freeze({
      enabled: true,
      componentValid: true,
      dataValid: true,
      grid: snapshotWaterBakedQueryGrid(grid),
    });
  }
  /** Candidate input for the existing River Physics publisher; accepted query data stays unchanged. */
  bakedQueryGridCandidate(
    guid: string,
    bodyGeneration: number,
  ): WaterBakedQueryGrid | null | undefined {
    const candidate = this.#bakedQueryGridCandidates.get(guid);
    if (candidate?.bodyGeneration !== bodyGeneration) return undefined;
    return candidate.source === null ? null : snapshotWaterBakedQueryGrid(candidate.source.grid);
  }
  /** Revision of the current staged Bake output, without changing the accepted collision snapshot. */
  bakedQueryGridCandidateOutputGeneration(
    guid: string,
    bodyGeneration: number,
  ): number | undefined {
    const candidate = this.#bakedQueryGridCandidates.get(guid);
    return candidate?.bodyGeneration === bodyGeneration ? candidate.outputGeneration : undefined;
  }
  #matchingCollisionCandidate(guid: string, bodyGeneration: number, outputGeneration: number) {
    const candidate = this.#bakedQueryGridCandidates.get(guid);
    if (
      candidate?.bodyGeneration !== bodyGeneration ||
      candidate.outputGeneration !== outputGeneration
    )
      return undefined;
    const staged = candidate.sceneCandidate;
    if (staged && staged.outputGenerations.get('collision') !== outputGeneration) return undefined;
    return (staged ?? this.#bodies.get(guid))?.generation === bodyGeneration
      ? candidate
      : undefined;
  }
  /** Lock this staged Bake immediately after its matching Physics candidate is queued. */
  markBakedQueryGridCandidateQueued(
    guid: string,
    bodyGeneration: number,
    outputGeneration: number,
  ): Result<void, WaterError> {
    const candidate = this.#matchingCollisionCandidate(guid, bodyGeneration, outputGeneration);
    if (!candidate)
      return waterErr(
        'stale-generation',
        'the current staged River Bake and collision candidate generations after Physics queueing',
        'cancel the queued Physics candidate and rebuild from the current Body snapshot',
        { guid, bodyGeneration, outputGeneration },
      );
    if (candidate.phase) return err(bakedAdmissionPending(guid, candidate));
    this.#bakedQueryGridCandidates.set(guid, Object.freeze({ ...candidate, phase: 'queued' }));
    return ok(undefined);
  }
  /** Mark the exact queued Bake as entering Physics native admission. */
  markBakedQueryGridCandidateAdmitting(
    guid: string,
    bodyGeneration: number,
    outputGeneration: number,
  ): Result<void, WaterError> {
    const candidate = this.#matchingCollisionCandidate(guid, bodyGeneration, outputGeneration);
    if (candidate?.phase !== 'queued')
      return waterErr(
        'stale-generation',
        'the current queued River Bake and collision candidate before native admission',
        'retain the last accepted Bake and rebuild the Physics candidate from the current snapshot',
        { guid, bodyGeneration, outputGeneration },
      );
    this.#bakedQueryGridCandidates.set(guid, Object.freeze({ ...candidate, phase: 'admitting' }));
    return ok(undefined);
  }
  /** Phase for the one current Bake candidate paired with Physics on this Body. */
  bakedQueryGridCandidatePhase(
    guid: string,
    bodyGeneration: number,
    outputGeneration: number,
  ): 'queued' | 'admitting' | undefined {
    const candidate = this.#bakedQueryGridCandidates.get(guid);
    if (
      candidate?.phase === undefined ||
      candidate.bodyGeneration !== bodyGeneration ||
      candidate.outputGeneration !== outputGeneration
    )
      return undefined;
    return candidate.phase;
  }
  /** Unlock a Bake candidate only after its paired queued Physics candidate was cancelled. */
  releaseBakedQueryGridCandidate(
    guid: string,
    bodyGeneration: number,
    outputGeneration: number,
  ): boolean {
    const candidate = this.#bakedQueryGridCandidates.get(guid);
    if (
      candidate?.bodyGeneration !== bodyGeneration ||
      candidate.outputGeneration !== outputGeneration
    )
      return false;
    const { phase: _phase, ...unlocked } = candidate;
    this.#bakedQueryGridCandidates.set(guid, Object.freeze(unlocked));
    return true;
  }
  #isAdmittableBakedCandidate(
    active: Admitted | undefined,
    candidate: BakedQueryGridCandidate | undefined,
    body: Admitted | undefined,
    bodyGeneration: number,
    outputGeneration: number,
    requireSceneCandidate: boolean,
  ): boolean {
    return (
      active !== undefined &&
      body !== undefined &&
      candidate !== undefined &&
      (!requireSceneCandidate || body.asset.type === 'river') &&
      body.generation === bodyGeneration &&
      candidate.bodyGeneration === bodyGeneration &&
      candidate.outputGeneration === outputGeneration &&
      candidate.phase === 'admitting' &&
      (candidate.sceneCandidate === undefined ||
        (candidate.baseBodyGeneration === active.generation &&
          body.outputGenerations.get('collision') === outputGeneration))
    );
  }
  #prepareActivatedBakedBody(
    body: Admitted,
    candidate: BakedQueryGridCandidate,
    outputGeneration: number,
    requireSceneCandidate: boolean,
  ): Admitted {
    if (requireSceneCandidate && !body.asset.collision.enabled) {
      const dirty = new Set(body.dirty);
      dirty.delete('collision');
      const acceptedOutputs = new Map(body.acceptedOutputs);
      acceptedOutputs.delete('collision');
      return { ...body, dirty, acceptedOutputs };
    }
    if (
      !requireSceneCandidate &&
      candidate.sceneCandidate === undefined &&
      body.outputGenerations.get('collision') !== outputGeneration
    )
      return {
        ...body,
        outputGenerations: new Map(body.outputGenerations).set('collision', outputGeneration),
        dirty: new Set([...body.dirty, 'collision' as const]),
      };
    return body;
  }
  #admitBakedCandidate(
    guid: string,
    bodyGeneration: number,
    outputGeneration: number,
    consumerReceipt: { readonly generation: number; readonly digest: string },
    requireSceneCandidate: boolean,
  ): Result<boolean, WaterError> {
    const active = this.#bodies.get(guid);
    const candidate = this.#bakedQueryGridCandidates.get(guid);
    const body = requireSceneCandidate
      ? candidate?.sceneCandidate
      : (candidate?.sceneCandidate ?? active);
    if (
      !this.#isAdmittableBakedCandidate(
        active,
        candidate,
        body,
        bodyGeneration,
        outputGeneration,
        requireSceneCandidate,
      ) ||
      !active ||
      !candidate ||
      !body
    )
      return waterErr(
        'stale-generation',
        requireSceneCandidate
          ? 'the current staged River source and matching Native collision receipt'
          : 'the current staged River Bake and collision candidate generations',
        requireSceneCandidate
          ? 'retain the accepted River source until its matching Native candidate publishes'
          : 'retain the last accepted Bake and retry the matching Physics candidate',
        { guid, bodyGeneration, outputGeneration },
      );
    if (
      candidate.sceneCandidate !== undefined &&
      this.sceneCandidateRequiresBakedGrid(guid, bodyGeneration)
    )
      return waterErr(
        'query-data-unavailable',
        requireSceneCandidate
          ? 'a qualified replacement World-lattice River Bake for the staged Scene transform'
          : 'a qualified replacement World-lattice Bake for the staged Scene transform',
        requireSceneCandidate
          ? 'retain the last accepted River pose and Bake until the matching collision candidate publishes'
          : 'retain the last accepted River transform and grid until its matching Bake is ready',
        { guid, bodyGeneration, outputGeneration },
      );
    if (requireSceneCandidate && !validConsumerReceipt(consumerReceipt))
      return waterErr(
        'invalid-source',
        'a detached Native collision publication generation and input digest',
        'accept the staged River candidate only from its matching Native receipt',
      );
    const activated = this.#prepareActivatedBakedBody(
      body,
      candidate,
      outputGeneration,
      requireSceneCandidate,
    );
    this.#bodies.set(guid, activated);
    if (!requireSceneCandidate || activated.asset.collision.enabled) {
      const accepted = this.acceptOutput(guid, 'collision', outputGeneration, consumerReceipt);
      if (!accepted.ok) {
        this.#bodies.set(guid, active);
        return accepted;
      }
      this.#commitBakedGrid(guid, candidate);
      return requireSceneCandidate ? ok(true) : accepted;
    }
    this.#commitBakedGrid(guid, candidate);
    return ok(true);
  }
  /** Commit a staged River source only after its matching Native receipt publishes. */
  acceptRiverSceneCandidate(
    guid: string,
    bodyGeneration: number,
    outputGeneration: number,
    consumerReceipt: { readonly generation: number; readonly digest: string },
  ): Result<boolean, WaterError> {
    return this.#admitBakedCandidate(guid, bodyGeneration, outputGeneration, consumerReceipt, true);
  }
  /** Commit the staged River grid with the exact collision output receipt in one synchronous turn. */
  acceptBakedQueryGrid(
    guid: string,
    bodyGeneration: number,
    outputGeneration: number,
    consumerReceipt: { readonly generation: number; readonly digest: string },
  ): Result<boolean, WaterError> {
    return this.#admitBakedCandidate(
      guid,
      bodyGeneration,
      outputGeneration,
      consumerReceipt,
      false,
    );
  }
  #commitBakedGrid(guid: string, candidate: BakedQueryGridCandidate): void {
    if (candidate.sceneCandidate !== undefined) {
      this.#zoneSlots.delete(guid);
      this.#oceanPatch?.invalidateQueryBody(guid, candidate.bodyGeneration);
    }
    if (candidate.source === null) this.#bakedQueryGrids.delete(guid);
    else
      this.#bakedQueryGrids.set(
        guid,
        Object.freeze({ bodyGeneration: candidate.bodyGeneration, source: candidate.source }),
      );
    this.#bakedQueryGridCandidates.delete(guid);
    this.#bakedQueryRevision += 1;
    if (candidate.deferredInvalidations?.length)
      this.invalidateNow(guid, candidate.deferredInvalidations);
  }
  /** Drop a staged candidate only after Runtime has cancelled its uncommitted Physics candidate. */
  rejectBakedQueryGridCandidate(
    guid: string,
    bodyGeneration: number,
    outputGeneration: number,
  ): boolean {
    const candidate = this.#bakedQueryGridCandidates.get(guid);
    if (
      candidate?.bodyGeneration !== bodyGeneration ||
      candidate.outputGeneration !== outputGeneration
    )
      return false;
    this.#bakedQueryGridCandidates.delete(guid);
    if (candidate.deferredInvalidations?.length)
      this.invalidateNow(guid, candidate.deferredInvalidations);
    return true;
  }
  /** Creates one view upload only from current snapshots; the callback fixes time, Zone indices and height sources. */
  buildWaveUploadPlan(
    resolveViewInput: (snapshot: WaterBodySnapshot) => WaterWaveUploadSnapshotContext | undefined,
  ): Result<WaterWaveUploadPlan, WaterError> {
    const bodies: WaterWaveUploadBody[] = [];
    for (const snapshot of this.snapshots()) {
      const context = resolveViewInput(snapshot);
      if (!context) continue;
      const body = buildPreparedWaterWaveUploadBody(
        snapshot,
        context,
        this.#bodies.get(snapshot.guid)?.wavePreparation,
      );
      if (!body.ok) return body;
      bodies.push(body.value);
    }
    return packWaterWaveUploadPlan(bodies);
  }
  /** Capture a fixed, validated CPU payload closure independent of Registry handle mutation. */
  admitSnapshot(guid: string): Result<WaterSnapshotLease, WaterError> {
    const snapshot = this.snapshot(guid);
    if (!snapshot)
      return waterErr(
        'missing-dependency',
        'a mounted Body snapshot',
        'mount the Scene WaterBody before admitting its snapshot',
      );
    return ok(this.createSnapshotLease(snapshot));
  }
  /** Give another CPU consumer its own release token for the same fixed generation. */
  retainSnapshot(lease: WaterSnapshotLease): Result<WaterSnapshotLease, WaterError> {
    const state = this.#leases.get(lease);
    if (!state || state.released)
      return waterErr(
        'stale-generation',
        'a live Water snapshot lease owned by this WaterSystem',
        'retain the current snapshot before releasing its lease',
      );
    return ok(this.createSnapshotLease(lease.snapshot));
  }
  releaseSnapshot(lease: WaterSnapshotLease): Result<void, WaterError> {
    const state = this.#leases.get(lease);
    if (!state || state.released)
      return waterErr(
        'stale-generation',
        'a live Water snapshot lease owned by this WaterSystem',
        'release each retained snapshot lease exactly once',
      );
    state.released = true;
    const remaining = (this.#leaseCounts.get(state.generationKey) ?? 1) - 1;
    if (remaining <= 0) this.#leaseCounts.delete(state.generationKey);
    else this.#leaseCounts.set(state.generationKey, remaining);
    return ok(undefined);
  }
  snapshotLeaseCount(guid: string, sceneGeneration: number, zoneGeneration?: number): number {
    const prefix = `${guid}\u0000${sceneGeneration}\u0000`;
    let count = 0;
    for (const [key, value] of this.#leaseCounts) {
      if (!key.startsWith(prefix)) continue;
      if (zoneGeneration !== undefined && !key.endsWith(`\u0000${zoneGeneration}`)) continue;
      count += value;
    }
    return count;
  }
  clearDirty(guid: string, kinds: readonly WaterDirtyKind[]): void {
    const admitted = this.#bodies.get(guid);
    if (!admitted) return;
    for (const kind of kinds) admitted.dirty.delete(kind);
  }
  invalidate(guid: string, kinds: readonly WaterDirtyKind[]): void {
    const candidate = this.#bakedQueryGridCandidates.get(guid);
    if (candidate?.phase) {
      this.#bakedQueryGridCandidates.set(
        guid,
        Object.freeze({
          ...candidate,
          deferredInvalidations: Object.freeze([
            ...new Set([...(candidate.deferredInvalidations ?? []), ...kinds]),
          ]),
        }),
      );
      return;
    }
    this.invalidateNow(guid, kinds);
  }
  #commitBodyUpdate(
    guid: string,
    body: Admitted,
    changed: Iterable<WaterDirtyKind>,
    patch: Partial<Admitted>,
    retainsBakedGrid = false,
  ): number {
    const dirty = new Set(body.dirty);
    for (const kind of changed) dirty.add(kind);
    const generation = ++this.#sceneGeneration;
    this.#bakedQueryGridCandidates.delete(guid);
    const baked = this.#bakedQueryGrids.get(guid);
    if (baked?.bodyGeneration === body.generation && retainsBakedGrid)
      this.#bakedQueryGrids.set(guid, Object.freeze({ ...baked, bodyGeneration: generation }));
    this.#oceanPatch?.invalidateQueryBody(guid, generation);
    this.#bodies.set(guid, {
      ...body,
      ...patch,
      generation,
      outputGenerations: outputGenerations(generation, body.outputGenerations, changed),
      dirty,
    });
    return generation;
  }
  private invalidateNow(guid: string, kinds: readonly WaterDirtyKind[]): void {
    const admitted = this.#bodies.get(guid);
    if (!admitted) return;
    const retainsBakedGrid = kinds.every(
      (kind) =>
        kind === 'material' || kind === 'waterMesh' || kind === 'waterInfo' || kind === 'collision',
    );
    this.#commitBodyUpdate(guid, admitted, kinds, {}, retainsBakedGrid);
  }
  refreshDependencies(guid: string, kinds: readonly WaterDirtyKind[]): Result<boolean, WaterError> {
    const admitted = this.#bodies.get(guid);
    const admitting = this.#bakedQueryGridCandidates.get(guid);
    if (admitting?.phase) return err(bakedAdmissionPending(guid, admitting));
    if (!admitted)
      return waterErr(
        'missing-dependency',
        'a mounted Body snapshot',
        'mount the Scene WaterBody before refreshing its dependency closure',
      );
    const candidate = freezeDependencies(this.resolveDependencies(admitted.asset));
    const retainsBakedGrid = kinds.every(
      (kind) => kind === 'material' || kind === 'waterMesh' || kind === 'waterInfo',
    );
    const materialSources = this.validateMaterialBakedSources(
      guid,
      admitted.asset,
      candidate,
      retainsBakedGrid,
    );
    if (materialSources !== undefined) return err(materialSources);
    const priorByIdentity = new Map(
      admitted.dependencies.map((dependency) => [
        `${dependency.field}\u0000${dependency.kind}\u0000${dependency.guid}`,
        dependency,
      ]),
    );
    const dependencies: readonly WaterDependencySnapshot[] = Object.freeze(
      candidate.map((dependency) => {
        if (
          dependency.status !== 'unavailable' &&
          dependency.status !== 'pending' &&
          dependency.status !== 'failed'
        )
          return dependency;
        const previous = priorByIdentity.get(
          `${dependency.field}\u0000${dependency.kind}\u0000${dependency.guid}`,
        );
        return previous?.status === 'valid' ? previous : dependency;
      }),
    );
    const rejected = dependencies.find((dependency) => {
      if (dependency.status === 'valid') return false;
      if (dependency.field === 'zoneGuid' && dependency.status === 'unavailable') return false;
      const previous = priorByIdentity.get(
        `${dependency.field}\u0000${dependency.kind}\u0000${dependency.guid}`,
      );
      return (
        dependency.status === 'invalid-kind' ||
        previous === undefined ||
        previous.status === 'valid'
      );
    });
    if (rejected)
      return waterErr(
        'missing-dependency',
        `a valid ${rejected.kind} dependency ${rejected.guid}`,
        'keep the last accepted Water closure and retry after the Catalog dependency is available',
        { field: rejected.field, status: rejected.status, actualKind: rejected.actualKind },
      );
    if (canonicalJson(dependencies) === canonicalJson(admitted.dependencies)) return ok(false);
    this.#zoneSlots.delete(guid);
    this.#commitBodyUpdate(
      guid,
      admitted,
      kinds,
      {
        dependencies,
        wavePreparation: prepareWaterBodyWaves({ asset: admitted.asset, dependencies }),
      },
      retainsBakedGrid,
    );
    return ok(true);
  }
  private validateMaterialBakedSources(
    guid: string,
    asset: WaterBodyAsset,
    dependencies: readonly WaterDependencySnapshot[],
    retainsOwnBakedGrid: boolean,
  ): WaterError | undefined {
    const body = this.#bodies.get(guid);
    if (body === undefined) return undefined;
    for (const dependency of dependencies) {
      const field = dependency.field;
      if (
        dependency.kind !== 'material' ||
        dependency.materialRequiresBakedSource !== true ||
        field === undefined ||
        asset[field as keyof WaterBodyAsset] !== dependency.guid
      )
        continue;
      const previous = body.dependencies.find(
        (entry) =>
          entry.field === field && entry.guid === dependency.guid && entry.kind === 'material',
      );
      if (previous !== undefined && canonicalJson(previous) === canonicalJson(dependency)) continue;
      const sources = this.materialSlotSourceBodies(guid, body.generation, field);
      for (const [bodyGuid, bodyGeneration] of sources) {
        if (
          (bodyGuid !== guid || retainsOwnBakedGrid) &&
          this.hasBakedQueryGrid(bodyGuid, bodyGeneration)
        )
          continue;
        return {
          code: 'query-data-unavailable',
          expected:
            'current-generation Baked data for every Body sampled by the candidate material closure',
          hint: 'retain the accepted material closure, publish the missing Body Baked grid and retry',
          detail: { field, materialGuid: dependency.guid, bodyGuid, bodyGeneration },
        };
      }
    }
    return undefined;
  }
  private materialSlotSourceBodies(
    guid: string,
    generation: number,
    field: string,
  ): ReadonlyMap<string, number> {
    const sources = new Map([[guid, generation]]);
    if (
      field !== 'riverToLakeTransitionMaterialGuid' &&
      field !== 'riverToOceanTransitionMaterialGuid'
    )
      return sources;
    const targetType = field === 'riverToLakeTransitionMaterialGuid' ? 'lake' : 'ocean';
    const add = (publication: WaterZoneMeshPublication) => {
      for (const bucket of publication.receipt.buckets)
        for (const draw of bucket.ownerDraws) {
          if (draw.ownerGuid !== guid || draw.ownerGeneration !== generation) continue;
          for (const instance of draw.instances) {
            const targetGuid = instance.transitionBodyGuid;
            if (instance.transitionRenderIndex === 0 || targetGuid === undefined) continue;
            const target = this.#bodies.get(targetGuid);
            if (
              target?.asset.type === targetType &&
              target.generation === instance.transitionBodyGeneration
            )
              sources.set(targetGuid, target.generation);
          }
        }
    };
    for (const publication of this.#zoneMeshViews.values()) add(publication);
    for (const publication of this.#zoneMeshCandidates.values()) add(publication);
    return sources;
  }
  /** Current sampled Bodies, including nonzero transition targets from real mesh receipts. */
  materialSourceBodies(
    materialGuid: string,
  ): readonly Readonly<{ guid: string; generation: number }>[] {
    const identity = materialGuid.toLowerCase();
    const sources = new Map<string, number>();
    const farZones = new Set(
      this.zoneSnapshots()
        .filter((zone) => zone.asset.farMaterialGuid?.toLowerCase() === identity)
        .map((zone) => zone.guid),
    );
    const fields = [
      'surfaceMaterialGuid',
      'lodMaterialGuid',
      'waterInfoMaterialGuid',
      'riverToLakeTransitionMaterialGuid',
      'riverToOceanTransitionMaterialGuid',
      'underwaterPostProcessMaterialGuid',
    ] as const;
    for (const [guid, body] of this.#bodies) {
      for (const field of fields) {
        if (body.asset[field]?.toLowerCase() !== identity) continue;
        for (const [sampledGuid, generation] of this.materialSlotSourceBodies(
          guid,
          body.generation,
          field,
        ))
          sources.set(sampledGuid, generation);
      }
      const binding = farZones.size === 0 ? undefined : this.snapshot(guid)?.binding;
      if (binding?.kind === 'bound' && farZones.has(binding.zoneGuid))
        sources.set(guid, body.generation);
    }
    return Object.freeze(
      [...sources].map(([guid, generation]) => Object.freeze({ guid, generation })),
    );
  }
  snapshots(zone?: Pick<WaterZoneSnapshot, 'guid' | 'generation'>): readonly WaterBodySnapshot[] {
    const bodies: WaterBodySnapshot[] = [];
    for (const [guid, source] of this.#bodies) {
      if (zone !== undefined && source.asset.zoneGuid !== zone.guid) continue;
      const body = requireWaterValue(this.snapshot(guid));
      if (
        zone === undefined ||
        (body.binding.kind === 'bound' &&
          body.binding.zoneGuid === zone.guid &&
          body.binding.zoneGeneration === zone.generation)
      )
        bodies.push(body);
    }
    return Object.freeze(bodies.sort((a, b) => a.guid.localeCompare(b.guid)));
  }
  setUnderwaterTraceFilterMask(mask: number): Result<void, WaterViewError> {
    if (!Number.isInteger(mask) || mask < 0 || mask > 0xffff_ffff)
      return err({
        code: 'water-view-input-invalid',
        expected: 'a packed unsigned 32-bit Physics collision filter',
        hint: 'configure the WaterSystem underwater trace membership and filter groups',
        detail: { field: 'underwaterTraceFilterMask' },
      });
    this.#underwaterTraceFilterMask = mask;
    return ok(undefined);
  }
  underwaterTraceFilterMask(): number {
    return this.#underwaterTraceFilterMask;
  }
  updateViewState(
    view: WaterViewInput,
    physics: Pick<PhysicsWorld, 'sweepSphereAll'> | undefined,
    isBodyRendered?: (body: WaterBodySnapshot) => boolean,
  ): Result<WaterViewState, WaterViewError> {
    const result = selectPreparedWaterView(
      {
        view,
        physics,
        bodies: this.snapshots(),
        sceneGeneration: this.#sceneGeneration,
        collisionFilterMask: this.#underwaterTraceFilterMask,
        ...(isBodyRendered === undefined ? {} : { isBodyRendered }),
        queryBody: (guid, query) => this.queryBody(guid, query),
      },
      (body) => {
        const admitted = this.#bodies.get(body.guid);
        return admitted?.generation === body.sceneGeneration ? admitted.wavePreparation : undefined;
      },
    );
    this.#viewStates.set(view.viewId, result);
    return result;
  }
  /** Simulation consumes the latest selected-view depths on the following Update tick. */
  updateAudioState(): void {
    for (const result of this.#viewStates.values()) {
      if (!result.ok) continue;
      const state = result.value;
      if (
        state.selectedBody !== undefined &&
        this.#bodies.get(state.selectedBody)?.generation !== state.selectedBodyGeneration
      )
        continue;
      const previous = this.#audioStates.get(state.viewId) ?? false;
      this.#audioStates.set(state.viewId, state.audioUnderwater);
      if (previous !== state.audioUnderwater) {
        const transition = Object.freeze({
          viewId: state.viewId,
          traceGeneration: state.traceGeneration,
          underwater: state.audioUnderwater,
          immersionDepthM: state.immersionDepthM,
        });
        for (const listener of this.#audioListeners) listener(transition);
      }
    }
  }
  viewState(viewId: string): Result<WaterViewState, WaterViewError> | undefined {
    return this.#viewStates.get(viewId);
  }
  releaseViewState(viewId: string): void {
    this.#viewStates.delete(viewId);
    this.#audioStates.delete(viewId);
  }
  /** Retire a World/renderer view roster without emitting gameplay enter/exit edges. */
  clearViewStates(): void {
    this.#viewStates.clear();
    this.#audioStates.clear();
  }
  /** Games choose their own audio policy from positive-immersion enter/exit edges. */
  onAudioUnderwaterStateChanged(
    listener: (transition: WaterViewAudioTransition) => void,
  ): () => void {
    this.#audioListeners.add(listener);
    return () => {
      this.#audioListeners.delete(listener);
    };
  }
  materialStatuses(
    guid: string,
    isReferenceValid: WaterMaterialReferenceResolver,
  ): readonly WaterMaterialSlotStatus[] {
    const body = this.#bodies.get(guid);
    if (!body) return Object.freeze([]);
    const slots = [
      ['surface', body.asset.surfaceMaterialGuid],
      ['river-to-lake-transition', body.asset.riverToLakeTransitionMaterialGuid],
      ['river-to-ocean-transition', body.asset.riverToOceanTransitionMaterialGuid],
      ['water-info', body.asset.waterInfoMaterialGuid],
      ['lod', body.asset.lodMaterialGuid],
      ['underwater-post-process', body.asset.underwaterPostProcessMaterialGuid],
    ] as const;
    return Object.freeze(
      slots.flatMap(([slot, materialGuid]) => {
        if (materialGuid === undefined) return [];
        const resolved = isReferenceValid(materialGuid);
        const material =
          resolved.kind === 'valid'
            ? Object.freeze({
                form: resolved.asset.parent === undefined ? ('root' as const) : ('child' as const),
                ...(resolved.asset.surface ? { surfaceModel: resolved.asset.surface.model } : {}),
                passes: Object.freeze(resolved.asset.passes?.map((pass) => pass.name) ?? []),
              })
            : undefined;
        const supported =
          resolved.kind === 'valid' &&
          resolved.publishedPasses?.some((pass) => {
            if (slot === 'underwater-post-process')
              return (
                pass.lightMode === 'PostProcess' && pass.abis.some(isCurrentOutputPostProcessAbi)
              );
            if (slot === 'water-info')
              return (
                pass.lightMode === 'WaterInfo' &&
                pass.abis.some(
                  (abi) =>
                    (abi.bindings === 'group-0' || abi.bindings === 'render-material') &&
                    abi.sceneDepth === undefined &&
                    abi.vertexInputs.length === 2 &&
                    abi.vertexInputs.some(
                      (input) => input.location === 0 && input.format === 'float32x4',
                    ) &&
                    abi.vertexInputs.some(
                      (input) => input.location === 1 && input.format === 'float32x2',
                    ),
                )
              );
            return (
              pass.lightMode === 'Forward' &&
              pass.abis.some(
                (abi) =>
                  abi.surface !== undefined &&
                  isMaterialSurfaceModel(abi.surface.model) &&
                  (abi.surface.deformation === undefined ||
                    isMaterialDeformationProgramAbi(abi.surface.deformation)) &&
                  (abi.systemInputs === undefined ||
                    isMaterialProgramSystemInputs(abi.systemInputs)),
              )
            );
          }) === true;
        return [
          Object.freeze({
            slot,
            guid: materialGuid,
            reference: resolved.kind,
            ...(material
              ? { material, ...(supported ? {} : { missingAbi: WATER_MISSING_MATERIAL_ABI[slot] }) }
              : {}),
            waterAbi: supported ? ('supported' as const) : ('unsupported' as const),
          }),
        ];
      }),
    );
  }
  get sceneGeneration(): number {
    return this.#sceneGeneration;
  }
  private createSnapshotLease(snapshot: WaterBodySnapshot): WaterSnapshotLease {
    const bindingIdentity =
      snapshot.binding.kind === 'bound'
        ? `bound:${snapshot.binding.zoneGuid}\u0000${snapshot.binding.zoneGeneration}`
        : `unbound:${snapshot.binding.requestedGuid ?? '-'}`;
    const generationKey = `${snapshot.guid}\u0000${snapshot.sceneGeneration}\u0000${bindingIdentity}`;
    const lease = Object.freeze({ snapshot });
    this.#leases.set(lease, { generationKey, released: false });
    this.#leaseCounts.set(generationKey, (this.#leaseCounts.get(generationKey) ?? 0) + 1);
    return lease;
  }
}
function validMatrix(value: readonly number[]): boolean {
  return Array.isArray(value) && value.length === 16 && isFiniteNumberSequence(value);
}
function exclusionContainsPoint(
  volume: WaterExclusionVolumeSnapshot,
  worldPositionM: readonly number[],
): boolean {
  const local = inverseTransformPoint(volume.worldMatrixM, worldPositionM);
  if (local === undefined) return false;
  return local.every(
    (value, axis) =>
      Math.abs(value - requireWaterValue(volume.centerM[axis])) <=
      requireWaterValue(volume.halfExtentsM[axis]) + 1e-8,
  );
}
function freezeDependencies(
  dependencies: readonly WaterDependencySnapshot[],
): readonly WaterDependencySnapshot[] {
  const arrayKind = (value: unknown): WaterDependencyArrayKind | undefined => {
    if (value instanceof Float32Array) return 'float32';
    if (value instanceof Uint16Array) return 'uint16';
    if (value instanceof Uint32Array) return 'uint32';
    if (value instanceof ArrayBuffer) return 'array-buffer';
    if (ArrayBuffer.isView(value)) return 'other';
    return undefined;
  };
  const clone = (value: unknown): unknown => {
    if (ArrayBuffer.isView(value))
      return Object.freeze(Array.from(value as unknown as ArrayLike<number>));
    if (value instanceof ArrayBuffer) return Object.freeze(Array.from(new Uint8Array(value)));
    if (Array.isArray(value)) return Object.freeze(value.map(clone));
    if (value && typeof value === 'object')
      return Object.freeze(
        Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, clone(entry)])),
      );
    return value;
  };
  const meshArrayKinds = (payload: unknown): WaterDependencySnapshot['payloadArrayKinds'] => {
    if (
      !payload ||
      typeof payload !== 'object' ||
      (
        payload as {
          kind?: unknown;
        }
      ).kind !== 'mesh'
    )
      return undefined;
    const mesh = payload as {
      vertices?: unknown;
      indices?: unknown;
      attributes?: Record<string, unknown>;
    };
    const attributes = Object.fromEntries(
      Object.entries(mesh.attributes ?? {}).flatMap(([name, value]) => {
        const kind = arrayKind(value);
        return kind === undefined ? [] : [[name, kind]];
      }),
    );
    const vertices = arrayKind(mesh.vertices);
    const indices = arrayKind(mesh.indices);
    return Object.freeze({
      ...(vertices === undefined ? {} : { vertices }),
      ...(indices === undefined ? {} : { indices }),
      attributes: Object.freeze(attributes),
    });
  };
  return Object.freeze(
    dependencies.map((dependency) => {
      const payloadArrayKinds = meshArrayKinds(dependency.payload) ?? dependency.payloadArrayKinds;
      return Object.freeze({
        ...dependency,
        ...(dependency.payload === undefined ? {} : { payload: clone(dependency.payload) }),
        ...(payloadArrayKinds === undefined ? {} : { payloadArrayKinds }),
      });
    }),
  );
}
function copyZoneTerrainProvider(
  provider: WaterZoneTerrainProviderInput,
): WaterZoneTerrainProviderInput {
  return Object.freeze({
    ...provider,
    ...(provider.terrainAsset ? { terrainAsset: copyFrozenSnapshot(provider.terrainAsset) } : {}),
    worldMatrixM: Object.freeze([...provider.worldMatrixM]),
    boundsXZ: Object.freeze({
      minM: Object.freeze([...provider.boundsXZ.minM]) as readonly [number, number],
      maxM: Object.freeze([...provider.boundsXZ.maxM]) as readonly [number, number],
    }),
  });
}
function freezeExclusions(
  volumes: readonly WaterExclusionVolumeSnapshot[],
): readonly WaterExclusionVolumeSnapshot[] {
  return Object.freeze(
    volumes.map(({ entity, centerM, halfExtentsM, worldMatrixM }) =>
      Object.freeze({
        entity,
        centerM: Object.freeze([...centerM]) as WaterExclusionVolumeSnapshot['centerM'],
        halfExtentsM: Object.freeze([
          ...halfExtentsM,
        ]) as WaterExclusionVolumeSnapshot['halfExtentsM'],
        worldMatrixM: Object.freeze([...worldMatrixM]),
      }),
    ),
  );
}
