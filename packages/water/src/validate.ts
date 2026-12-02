import {
  type Asset,
  canonicalJson,
  err,
  ok,
  type Result,
  sha256,
  WATER_ADVANCED_DEBUG_WRITER_ORDER,
  WATER_BODY_DEFAULT_SHAPE_DILATION_M,
  type WaterBodyGeometrySnapshot,
  type WaterWaveSetSource,
  type WaterWaveSource,
} from '@forgeax/engine-types';
import {
  BODY_COOKED_MESH_FIELDS,
  BODY_REFERENCE_FIELDS,
  copyFrozenWaterPayload,
  migrateWaterPayload,
  waterSplineDigestProjection,
} from './asset-payload.js';
import { resolveWaterSplinePoints } from './body-spline.js';
import type { WaterAsset, WaterBodyAsset, WaterBodySourceAsset, WaterError } from './contracts.js';
import { validWaterFluidConfiguration } from './fluid-simulation.js';
import { firstRingCrossing } from './polygon.js';
import { requireWaterValue } from './required-value.js';
import {
  anyVal,
  arr,
  asRecord,
  bool,
  closedKeys,
  closedRecord,
  enumOf,
  fieldsOf,
  finite,
  finiteVec,
  gpuFinite,
  gpuNonneg,
  gpuPositive,
  guid,
  hasText,
  intRange,
  isInvertibleAffineMatrix,
  isRecord,
  lit,
  nonnegative,
  nullable,
  numRange,
  opt,
  positive,
  pow2,
  safeInt,
  sha256Hex,
  str,
  u32,
  type ValidationRecord,
  type ValidationRule,
  vec,
} from './validation-schema.js';
import { MAX_WATER_MESH_TESSELLATION_FACTOR } from './water-mesh-budget.js';

const normalRtFmt = enumOf('rgba16float', 'rgba32float');
const bodyTypeRule = enumOf('river', 'lake', 'ocean', 'custom');
const optGuid = opt(guid);
const optNonneg = opt(nonnegative);
const guidList = arr(guid);
const posVec2 = vec(2, positive);
const unitRange = numRange(0, 1);
const cellRadius = intRange(0, 8);
const optionalClosed = (value: unknown, keys: readonly string[] | string) =>
  value === undefined || closedKeys(value, keys);
const invalidSource = (
  expected: string,
  hint: string,
  detail?: unknown,
): Result<never, WaterError> =>
  err({ code: 'invalid-source', expected, hint, ...(detail === undefined ? {} : { detail }) });

// ---- Polygon & spline helpers ----

function validPolygon(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 3) return false;
  for (const point of value) if (!finiteVec(point, 2)) return false;
  const points = value as readonly (readonly [number, number])[];
  let twiceArea = 0;
  for (let i = 0; i < points.length; i++) {
    const a = requireWaterValue(points[i]),
      b = requireWaterValue(points[(i + 1) % points.length]);
    if (a[0] === b[0] && a[1] === b[1]) return false;
    twiceArea += a[0] * b[1] - b[0] * a[1];
  }
  return (
    Number.isFinite(twiceArea) &&
    Math.abs(twiceArea) > Number.EPSILON &&
    firstRingCrossing(points) === undefined
  );
}

const validUnitQuat = (v: unknown): boolean =>
  finiteVec(v, 4) && Math.abs(Math.hypot(...v) - 1) <= 1e-5;
const validNonZeroQuat = (v: unknown): boolean => finiteVec(v, 4) && Math.hypot(...v) > 0;

function versionedSplineOrientationValid(point: ValidationRecord): boolean {
  const q = point.rotationQuat as readonly number[] | undefined;
  if (!validUnitQuat(q) || point.rollAngle !== 0) return false;
  const upLength = Math.hypot(...point.up);
  if (!Number.isFinite(upLength) || upLength <= 0) return false;
  const [qx, qy, qz, qw] = q as readonly [number, number, number, number];
  const expectedUp = [
    2 * (qx * qy - qw * qz),
    1 - 2 * (qx * qx + qz * qz),
    2 * (qy * qz + qw * qx),
  ];
  if (
    point.up.some(
      (value: number, axis: number) =>
        Math.abs(value / upLength - requireWaterValue(expectedUp[axis])) > 1e-5,
    )
  )
    return false;
  return (
    (point.arriveRotationQuat === undefined || validUnitQuat(point.arriveRotationQuat)) &&
    (point.leaveRotationQuat === undefined || validUnitQuat(point.leaveRotationQuat))
  );
}

const splinePointSchema = closedRecord({
  ...fieldsOf(finite, 'inputKey rollAngle velocityMPerSec audioIntensity'),
  ...fieldsOf(vec(3), 'positionM arriveTangentM leaveTangentM'),
  ...fieldsOf(opt(validNonZeroQuat), 'rotationQuat arriveRotationQuat leaveRotationQuat'),
  ...fieldsOf(nonnegative, 'widthM depthM'),
  interpolationMode: opt(enumOf('linear', 'curve', 'curve-clamped', 'curve-custom-tangent')),
  up: (v) => finiteVec(v, 3) && Math.hypot(...v) > 0,
  angleUnit: lit('degrees'),
});

function validSplinePoint(spline: ValidationRecord, point: unknown, index?: number): boolean {
  if (!splinePointSchema(point)) return false;
  if (index !== undefined && point.inputKey !== index) return false;
  if (spline.interpolationVersion !== 'water-spline/2') return true;
  if (!point.rotationQuat || !versionedSplineOrientationValid(point)) return false;
  return (
    (point.interpolationMode ?? 'curve') !== 'curve-custom-tangent' ||
    Boolean(point.arriveRotationQuat && point.leaveRotationQuat)
  );
}

// ---- Dispersive Ocean & Advanced Simulation schemas ----

const validDispersiveCollision = closedRecord({
  kind: enumOf('simple', 'distance-field'),
  collisionGroups: u32,
  maxElements: intRange(1, 100),
  fieldStepM: gpuPositive,
  maximumFieldSamplesPerColumn: intRange(2, 512),
});

const validDispersiveFoam = closedRecord({
  slopeThreshold: gpuNonneg,
  emissionPerSecond: gpuNonneg,
  decayPerSecond: gpuNonneg,
});

const periodicBoundary = closedRecord({ kind: lit('periodic') });
const absorbingBoundary = closedRecord({
  kind: lit('absorbing'),
  widthM: gpuPositive,
  dampingPerSecond: gpuPositive,
});

function validDispersiveSlabs(value: ValidationRecord): boolean {
  const slabs: unknown = value.sourceSlabBoundariesM;
  return (
    Array.isArray(slabs) &&
    slabs.length >= 5 &&
    slabs.length <= 65 &&
    (slabs.length - 1) % 4 === 0 &&
    slabs[0] === -value.referenceDepthM &&
    slabs[slabs.length - 1] === 0 &&
    slabs.every(
      (height, index) =>
        gpuFinite(height) &&
        (index === 0 || gpuPositive(Math.fround(height) - Math.fround(slabs[index - 1]))),
    )
  );
}

const dispersiveBaseFields: Record<string, ValidationRule> = {
  ...fieldsOf(gpuPositive, 'domainLengthM referenceDepthM gravityMPerSec2 maximumIntervalSeconds'),
  ...fieldsOf(opt(gpuNonneg), 'entryWaveMultiplier surfaceTransportMultiplier'),
  algorithm: lit('mode-projected-gravity/1'),
  fftResolution: pow2(8, 2048),
  centerXZ: vec(2, gpuFinite),
  baseHeightM: gpuFinite,
  sourceSlabBoundariesM: anyVal,
  collisions: validDispersiveCollision,
  waveDampingPerSecond: opt(gpuPositive),
  boundary: anyVal,
  foam: validDispersiveFoam,
  normalRtFormat: normalRtFmt,
  gridMesh: lit(null),
};

const dispersiveCrossCheck = (v: ValidationRecord): boolean =>
  gpuPositive(Math.fround(v.domainLengthM) / v.fftResolution) &&
  validDispersiveSlabs(v) &&
  (v.boundary?.kind === 'periodic'
    ? periodicBoundary(v.boundary)
    : absorbingBoundary(v.boundary) && v.boundary.widthM < v.domainLengthM / 2);

const validDispersiveOceanV1 = closedRecord(dispersiveBaseFields, dispersiveCrossCheck);
const validDispersiveOceanV2 = closedRecord(
  { ...dispersiveBaseFields, visualNormalDetailFft: anyVal },
  dispersiveCrossCheck,
);

const visualNormalDetailSchema = closedRecord(
  {
    ...fieldsOf(gpuPositive, 'domainLengthM normalDomainSizeM gravityMPerSec2 timeScale'),
    ...fieldsOf(gpuFinite, 'windAngleDegrees windSpeedMPerSec windAlignment slosh'),
    noiseTextureGuid: guid,
    fftResolution: pow2(8, 1024),
    phillipsAmplitude: gpuNonneg,
    normalRtFormat: normalRtFmt,
  },
  (c) =>
    gpuPositive(Math.fround(c.domainLengthM) / c.fftResolution) &&
    gpuPositive(Math.fround(c.normalDomainSizeM) / c.fftResolution),
);

const validVisualNormalDetailFft = (value: unknown, textureGuids: readonly string[]): boolean =>
  visualNormalDetailSchema(value) && textureGuids.includes(value.noiseTextureGuid);

const legacyOceanFftSchema = closedRecord({
  ...fieldsOf(finite, 'windAngleDegrees windSpeedMPerSec slosh chopHack'),
  ...fieldsOf(positive, 'domainLengthM normalDomainSizeM gravityMPerSec2 timeScale'),
  algorithm: lit('ocean-spectrum-fft/2'),
  noiseTextureGuid: guid,
  fftResolution: pow2(8, 1024),
  phillipsAmplitude: nonnegative,
  windAlignment: intRange(0, 20),
  twiddle: lit('positive'),
  normalization: lit('none'),
  normalRtFormat: normalRtFmt,
  gridMesh: nullable(closedRecord({ extentM: posVec2 })),
});

const rigidDisabled = closedRecord({ kind: lit('disabled') });
const rigidActive = closedRecord({
  kind: enumOf('simple', 'distance-field'),
  accurate: bool,
  useWaterHeightForCollision: bool,
  collisionGroups: u32,
  collisionOffsetCells: gpuFinite,
  overlapThicknessCells: gpuNonneg,
  softCollisionFalloffM: gpuNonneg,
  maxElements: intRange(1, 100),
});
const validAdvancedRigidMeshCollisions = (value: unknown): boolean =>
  asRecord(value)?.kind === 'disabled' ? rigidDisabled(value) : rigidActive(value);

const debugBaseSchema = closedRecord({
  enabled: bool,
  writers: arr(isRecord),
  foamEmission: bool,
});
const debugSpeedWriter = closedRecord({
  kind: lit('height-collider-speed'),
  speedMultiplier: gpuNonneg,
});
const debugKindWriter = closedRecord({ kind: hasText });

function validAdvancedDebug(
  value: unknown,
  profile: keyof typeof WATER_ADVANCED_DEBUG_WRITER_ORDER,
): boolean {
  if (!debugBaseSchema(value) || (profile !== 'river-shallow/2' && value.foamEmission))
    return false;
  const allowed: readonly string[] = WATER_ADVANCED_DEBUG_WRITER_ORDER[profile];
  const kinds = new Set<string>();
  return value.writers.every((writer: ValidationRecord) => {
    if (typeof writer.kind !== 'string' || !allowed.includes(writer.kind) || kinds.has(writer.kind))
      return false;
    kinds.add(writer.kind);
    return writer.kind === 'height-collider-speed'
      ? debugSpeedWriter(writer)
      : debugKindWriter(writer);
  });
}

const deltaSourceDefault = closedRecord({ kind: lit('source-default') });
const deltaAppCap = closedRecord({ kind: lit('application-cap'), maximumDeltaSeconds: positive });
const validAdvancedSubsteps = closedRecord({
  numSteps: intRange(1, 64),
  simSpeed: positive,
  timeStepSource: lit('frame-delta'),
  deltaLimit: (v) =>
    asRecord(v)?.kind === 'source-default' ? deltaSourceDefault(v) : deltaAppCap(v),
});

const foamCriterion = closedRecord(
  { range: vec(2), multiplier: nonnegative },
  (c) => c.range[0] <= c.range[1] && (c.multiplier === 0 || c.range[0] < c.range[1]),
);
const positiveOrderedRange: ValidationRule = (v) =>
  finiteVec(v, 2) &&
  requireWaterValue(v[0]) >= 0 &&
  requireWaterValue(v[1]) > requireWaterValue(v[0]);
const validAdvancedFoam = closedRecord(
  {
    advectionVelocityMultiplier: nonnegative,
    dissipationRatePerSecond: nonnegative,
    dissipationSubtractionPerSecond: nonnegative,
    minimum: nonnegative,
    maximum: nonnegative,
    emission: closedRecord({
      vorticity: foamCriterion,
      curvature: foamCriterion,
      speed: foamCriterion,
      depthDifference: foamCriterion,
      multiplier: nonnegative,
      maximum: nonnegative,
      depthRestrictionRangeM: positiveOrderedRange,
      speedRestrictionRangeMPerSec: positiveOrderedRange,
    }),
  },
  (f) => f.maximum >= f.minimum,
);

const validAdvancedShallowStage = closedRecord(
  {
    ...fieldsOf(
      bool,
      'keepWaterDepthInsideColliders distributeOverlapVolume complexUpwind upwind depthLimiter edgeDissipationEnabled runLiveSimulation followPawn waterInfoRequired beautyEnabled',
    ),
    ...fieldsOf(
      nonnegative,
      'initialDepthM frictionPerSecond advectionVelocityMultiplier velocityDissipationPerSecond thinFilmDepthM thinFilmDampingPerSecond overlapVolumeMultiplier',
    ),
    ...fieldsOf(positive, 'gravityMPerSec2 maximumVelocityMPerSec dryDepthM integrationDepthMax'),
    ...fieldsOf(
      cellRadius,
      'overlapRadiusCells postSimVelocityBlurRadiusCells normalSmoothingRadiusCells',
    ),
    stageProfile: enumOf('water-body-shallow/2', 'river-shallow/2'),
    gridResolution: vec(2, intRange(8, 1024)),
    extentM: posVec2,
    baseHeightM: finite,
    maximumDepthM: finite,
    advection: enumOf('bilinear', 'cubic'),
    collisionFalloff: numRange(0, 1, false, true),
    rigidMeshCollisions: validAdvancedRigidMeshCollisions,
    normalFoamRange: (v) =>
      vec(2, gpuFinite)(v) &&
      requireWaterValue((v as number[])[0]) <= requireWaterValue((v as number[])[1]),
    startFadeSeconds: gpuPositive,
    foam: validAdvancedFoam,
    debug: anyVal,
    materialGuids: guidList,
    normalRtFormat: normalRtFmt,
  },
  (s) =>
    s.maximumDepthM > s.dryDepthM &&
    s.initialDepthM <= s.maximumDepthM &&
    validAdvancedDebug(s.debug, s.stageProfile),
);

const riverBakeCommonFields: Record<string, ValidationRule> = {
  ...fieldsOf(guid, 'textureGuid sourceRecipeGuid sourceBodyGuid'),
  ...fieldsOf(
    safeInt(),
    'sourceBodyGeneration simulationGeneration sequence frameId deviceGeneration graphGeneration',
  ),
  ...fieldsOf(intRange(3, 1024), 'width height'),
  sourceRecipeVersion: hasText,
  originXZ: vec(2),
  originYM: finite,
  spacingXZ: posVec2,
};
const riverBakeGridV1 = closedRecord({
  version: lit('water-river-bake/1'),
  ...riverBakeCommonFields,
});
const riverBakeGridV2 = closedRecord(
  {
    version: lit('water-river-bake/2'),
    ...riverBakeCommonFields,
    normalTextureGuid: guid,
    normalBasis: lit('lattice-axis0-axis1-up/1'),
    sourceWorldMatrixM: vec(16),
    sourceGeometryProjectionHash: sha256Hex,
    sourceFrame: closedRecord({
      generation: safeInt(),
      sequence: safeInt(),
      step: safeInt(1),
      timeSeconds: nonnegative,
    }),
  },
  (g) =>
    g.sourceFrame.generation === g.simulationGeneration && g.sourceFrame.sequence === g.sequence,
);

function validRiverBakedGrid(
  value: unknown,
  bakeExtentM: readonly number[],
  gridResolution: readonly number[],
): boolean {
  const grid = asRecord(value);
  if (!grid) return false;
  if (grid.version === 'water-river-bake/1') return riverBakeGridV1(grid);
  return (
    riverBakeGridV2(grid) &&
    gridResolution[0] === grid.width &&
    gridResolution[1] === grid.height &&
    requireWaterValue(grid.spacingXZ[0]) === requireWaterValue(bakeExtentM[0]) / grid.width &&
    requireWaterValue(grid.spacingXZ[1]) === requireWaterValue(bakeExtentM[1]) / grid.height
  );
}

const riverBakeConfigSchema = closedRecord({
  sourceBodyGuid: guid,
  outputSourceKey: hasText,
  bakeExtentM: posVec2,
  queryFootprint: validPolygon,
  bakedGrid: anyVal,
});

// ---- Body geometry digests & vertical extrema ----

const COOKED_BODY_METADATA_FIELDS = [
  'riverSegmentMeshGuids',
  'waterGeometryVersion',
  'oceanCenterM',
  'geometryAuthoringWorldMatrixM',
  'geometrySnapshot',
] as const;
const COOKED_BODY_FIELDS = [...BODY_COOKED_MESH_FIELDS, ...COOKED_BODY_METADATA_FIELDS] as const;
const BODY_FIELDS = [
  'kind',
  'type',
  'spline',
  'baseHeightM',
  'fixedWaterDepthM',
  'overlapPriority',
  'maxWaveHeightM',
  'maxWaveHeightOffsetM',
  'channelDepthM',
  'shapeDilationM',
  'flags',
  'collision',
  'queryFootprint',
  'oceanExtentM',
  'centerOnWaterZone',
  'savedZoneLocationWorldXZ',
  'heightOffsetM',
  'transitionContinuity',
  'underwaterSettings',
  'geometryCook',
  'renderOptions',
  'waveBounds',
  ...BODY_REFERENCE_FIELDS,
  ...COOKED_BODY_METADATA_FIELDS,
] as const;

export function waterQueryFootprintDigest(
  source: WaterBodySourceAsset,
  footprint: Omit<WaterBodyGeometrySnapshot['queryFootprint'], 'digest'>,
  cooked?: Pick<WaterBodyAsset, 'oceanCenterM' | 'geometryAuthoringWorldMatrixM'>,
): string {
  return sha256(
    canonicalJson({
      version: footprint.version,
      inputs: {
        type: source.type,
        spline: waterSplineDigestProjection(source.spline),
        queryFootprint: source.queryFootprint,
        oceanExtentM: source.oceanExtentM,
        centerOnWaterZone: source.centerOnWaterZone,
        savedZoneLocationWorldXZ: source.savedZoneLocationWorldXZ,
        oceanCenterM: cooked?.oceanCenterM,
        geometryAuthoringWorldMatrixM: cooked?.geometryAuthoringWorldMatrixM,
        geometryCook: source.geometryCook,
      },
      outer: footprint.outer,
      holes: footprint.holes,
    }),
  );
}

export function waterMeshFootprintDigest(
  source: WaterBodySourceAsset,
  footprint: Omit<NonNullable<WaterBodyGeometrySnapshot['waterMeshFootprint']>, 'digest'>,
): string {
  return sha256(
    canonicalJson({
      version: footprint.version,
      meshGuid: source.type === 'custom' ? source.customMeshOverrideGuid : undefined,
      rings: footprint.rings,
    }),
  );
}

export function waterCollisionDescriptorDigest(
  source: WaterBodySourceAsset,
  descriptor: NonNullable<WaterBodyGeometrySnapshot['collisionDescriptor']> extends infer D
    ? D extends { digest: string }
      ? Omit<D, 'digest'>
      : never
    : never,
): string {
  const spline =
    source.type === 'river' || source.type === 'lake'
      ? waterSplineDigestProjection(source.spline)
      : undefined;
  return sha256(
    canonicalJson({
      version: descriptor.version,
      inputs: {
        type: source.type,
        spline,
        baseHeightM: source.baseHeightM,
        heightOffsetM: source.type === 'ocean' ? source.heightOffsetM : undefined,
        collision: source.collision,
      },
      footprint: descriptor.footprint,
      minimumYM: descriptor.minimumYM,
      maximumYM: descriptor.maximumYM,
      riverSegmentConvexes: descriptor.riverSegmentConvexes,
      ...(descriptor.version === 2
        ? {
            riverSegmentConvexTopCapVertexIndices: descriptor.riverSegmentConvexTopCapVertexIndices,
          }
        : {}),
      ...('customMesh' in descriptor ? { customMesh: descriptor.customMesh } : {}),
    }),
  );
}

/** Stable semantic identity for the River geometry and query facts carried by a Bake. */
export function waterRiverBakeGeometryProjectionHash(body: WaterBodyAsset): string | undefined {
  if (body.type !== 'river') return undefined;
  const geometry = body.geometrySnapshot;
  const descriptor = geometry?.collisionDescriptor;
  const convexes = descriptor?.riverSegmentConvexes;
  const topCaps = descriptor?.riverSegmentConvexTopCapVertexIndices;
  if (!geometry?.queryFootprint || !geometry.queryVolume) return undefined;
  if (
    !body.collision.enabled
      ? descriptor !== null
      : descriptor?.version !== 2 ||
        !convexes ||
        !topCaps ||
        convexes.length === 0 ||
        topCaps.length !== convexes.length ||
        convexes.some(
          (segment, segmentIndex) =>
            segment.length === 0 ||
            segment.length !== topCaps[segmentIndex]?.length ||
            segment.some((hull, hullIndex) => {
              const roles = topCaps[segmentIndex]?.[hullIndex];
              return (
                hull.length !== 8 ||
                roles?.length !== 4 ||
                roles.some((index, roleIndex) => index !== [4, 5, 6, 7][roleIndex])
              );
            }),
        )
  )
    return undefined;
  const spline = {
    closed: body.spline.closed,
    ...(body.spline.interpolationVersion === undefined
      ? {}
      : { interpolationVersion: waterSplineDigestProjection(body.spline).interpolationVersion }),
    ...(body.spline.metadataDefaults === undefined
      ? {}
      : {
          metadataDefaults: {
            widthM: body.spline.metadataDefaults.widthM,
            depthM: body.spline.metadataDefaults.depthM,
            velocityMPerSec: body.spline.metadataDefaults.velocityMPerSec,
          },
        }),
    points: body.spline.points.map((point) => ({
      inputKey: point.inputKey,
      ...(point.interpolationMode === undefined
        ? {}
        : { interpolationMode: point.interpolationMode }),
      ...(point.rotationQuat === undefined ? {} : { rotationQuat: point.rotationQuat }),
      ...(point.arriveRotationQuat === undefined
        ? {}
        : { arriveRotationQuat: point.arriveRotationQuat }),
      ...(point.leaveRotationQuat === undefined
        ? {}
        : { leaveRotationQuat: point.leaveRotationQuat }),
      positionM: point.positionM,
      arriveTangentM: point.arriveTangentM,
      leaveTangentM: point.leaveTangentM,
      up: point.up,
      rollAngle: point.rollAngle,
      angleUnit: point.angleUnit,
      widthM: point.widthM,
      depthM: point.depthM,
      velocityMPerSec: point.velocityMPerSec,
    })),
  };
  return sha256(
    canonicalJson({
      version: 'water-river-query-geometry/1',
      source: {
        spline,
        baseHeightM: body.baseHeightM,
        collision: {
          type: body.collision.type,
          enabled: body.collision.enabled,
          collisionHeightOffsetM: body.collision.collisionHeightOffsetM,
        },
        geometryCook: body.geometryCook,
      },
      queryFootprint: {
        version: geometry.queryFootprint.version,
        outer: geometry.queryFootprint.outer,
        holes: geometry.queryFootprint.holes,
      },
      queryVolume: {
        version: geometry.queryVolume.version,
        minimumYM: geometry.queryVolume.minimumYM,
        maximumYM: geometry.queryVolume.maximumYM,
      },
      collisionDescriptor:
        descriptor == null
          ? null
          : {
              version: descriptor.version,
              footprint: descriptor.footprint,
              minimumYM: descriptor.minimumYM,
              maximumYM: descriptor.maximumYM,
              riverSegmentConvexes: convexes,
              riverSegmentConvexTopCapVertexIndices: topCaps,
            },
    }),
  );
}

function hermiteRange(
  startY: number,
  endY: number,
  startTangentY: number,
  endTangentY: number,
  keyDelta: number,
  offsetStart = 0,
  offsetEnd = 0,
): readonly [number, number] {
  const a = 2 * startY - 2 * endY + keyDelta * (startTangentY + endTangentY);
  const b = -3 * startY + 3 * endY - keyDelta * (2 * startTangentY + endTangentY);
  const c = keyDelta * startTangentY - (offsetEnd - offsetStart);
  const d = startY - offsetStart;
  const evaluate = (t: number) => ((a * t + b) * t + c) * t + d;
  const values = [evaluate(0), evaluate(1)];
  const qa = 3 * a,
    qb = 2 * b,
    qc = c;
  const scale = Math.max(1, Math.abs(qa), Math.abs(qb), Math.abs(qc));
  if (Math.abs(qa) <= Number.EPSILON * scale * 8) {
    if (Math.abs(qb) > Number.EPSILON * scale * 8) {
      const root = -qc / qb;
      if (root > 0 && root < 1) values.push(evaluate(root));
    }
  } else {
    const discriminant = qb * qb - 4 * qa * qc;
    if (discriminant >= 0) {
      const root = Math.sqrt(discriminant);
      for (const t of [(-qb - root) / (2 * qa), (-qb + root) / (2 * qa)])
        if (t > 0 && t < 1) values.push(evaluate(t));
    }
  }
  return [Math.min(...values), Math.max(...values)];
}

function riverVerticalExtrema(source: WaterBodySourceAsset): readonly [number, number] {
  const points = resolveWaterSplinePoints(source.spline);
  let minimumY = Number.POSITIVE_INFINITY,
    maximumY = Number.NEGATIVE_INFINITY;
  const segmentCount = source.spline.closed ? points.length : points.length - 1;
  const closedKeyDelta =
    points.length > 1
      ? requireWaterValue(points[1]).inputKey - requireWaterValue(points[0]).inputKey
      : 1;
  for (let index = 0; index < segmentCount; index++) {
    const start = requireWaterValue(points[index]),
      end = requireWaterValue(points[(index + 1) % points.length]);
    const keyDelta = index === points.length - 1 ? closedKeyDelta : end.inputKey - start.inputKey;
    if (start.interpolationMode === 'linear') {
      minimumY = Math.min(
        minimumY,
        start.positionM[1] - start.depthM,
        end.positionM[1] - end.depthM,
      );
      maximumY = Math.max(maximumY, start.positionM[1], end.positionM[1]);
      continue;
    }
    const top = hermiteRange(
      start.positionM[1],
      end.positionM[1],
      start.leaveTangentM[1],
      end.arriveTangentM[1],
      keyDelta,
    );
    const bottom = hermiteRange(
      start.positionM[1],
      end.positionM[1],
      start.leaveTangentM[1],
      end.arriveTangentM[1],
      keyDelta,
      start.depthM,
      end.depthM,
    );
    minimumY = Math.min(minimumY, bottom[0]);
    maximumY = Math.max(maximumY, top[1]);
  }
  if (segmentCount === 0) {
    const point = requireWaterValue(points[0]);
    return [point.positionM[1] - point.depthM, point.positionM[1]];
  }
  return [minimumY, maximumY];
}

export function waterQueryVolume(
  source: WaterBodySourceAsset,
): Omit<WaterBodyGeometrySnapshot['queryVolume'], 'digest'> {
  const surface = source.baseHeightM + (source.type === 'ocean' ? (source.heightOffsetM ?? 0) : 0);
  const riverRange = source.type === 'river' ? riverVerticalExtrema(source) : undefined;
  const waveMinimum = riverRange?.[0] ?? surface;
  const waveMaximum = riverRange?.[1] ?? surface;
  let minimumYM =
    waveMinimum - Math.max(source.maxWaveHeightM, source.underwaterSettings?.maxDepthM ?? 0);
  let maximumYM = waveMaximum + source.maxWaveHeightM;
  if (source.collision.enabled && source.type === 'lake' && source.collision.channelDepthM) {
    minimumYM = Math.min(minimumYM, source.baseHeightM - source.collision.channelDepthM);
    maximumYM = Math.max(
      maximumYM,
      source.baseHeightM + (source.collision.collisionHeightOffsetM ?? 0),
    );
  }
  if (
    source.type === 'ocean' &&
    source.collision.enabled &&
    source.collision.collisionHalfHeightM
  ) {
    const center =
      surface -
      source.collision.collisionHalfHeightM +
      (source.collision.collisionHeightOffsetM ?? 0) / 2;
    const half =
      source.collision.collisionHalfHeightM + (source.collision.collisionHeightOffsetM ?? 0) / 2;
    minimumYM = Math.min(minimumYM, center - half);
    maximumYM = Math.max(maximumYM, center + half);
  }
  if (minimumYM === maximumYM) {
    minimumYM -= 5e-5;
    maximumYM += 5e-5;
  }
  return { version: 1, minimumYM, maximumYM };
}

export function waterQueryVolumeDigest(
  source: WaterBodySourceAsset,
  volume: Omit<WaterBodyGeometrySnapshot['queryVolume'], 'digest'>,
): string {
  return sha256(
    canonicalJson({
      version: volume.version,
      inputs: {
        type: source.type,
        spline: waterSplineDigestProjection(source.spline),
        baseHeightM: source.baseHeightM,
        heightOffsetM: source.heightOffsetM,
        maxWaveHeightM: source.maxWaveHeightM,
        underwaterSettings: source.underwaterSettings,
        collision: source.collision,
      },
      minimumYM: volume.minimumYM,
      maximumYM: volume.maximumYM,
    }),
  );
}

// ---- Geometry snapshot validation ----

const boundarySchema = closedRecord({ outer: validPolygon, holes: arr(validPolygon) });
const queryFootprintSchema = closedRecord({
  version: lit(1),
  digest: sha256Hex,
  outer: validPolygon,
  holes: arr(validPolygon),
});
const queryVolumeSchema = closedRecord(
  { version: lit(1), digest: sha256Hex, minimumYM: finite, maximumYM: finite },
  (v) => v.minimumYM < v.maximumYM,
);
const waterMeshFootprintSchema = closedRecord({
  version: lit(1),
  digest: sha256Hex,
  rings: arr(validPolygon, 1),
});
const riverConvexesRule = arr(arr(arr(vec(3), 4), 1));
const geometryCustomMeshSchema = closedRecord(
  {
    meshGuid: guid,
    vertices: arr(finite, 9),
    indices: arr(safeInt(), 3),
  },
  (m) =>
    m.vertices.length % 3 === 0 &&
    m.indices.length % 3 === 0 &&
    m.indices.every((index: number) => index < m.vertices.length / 3),
);
const collisionDescriptorSchema = closedRecord(
  {
    version: enumOf(1, 2),
    digest: sha256Hex,
    footprint: boundarySchema,
    minimumYM: finite,
    maximumYM: finite,
    riverSegmentConvexes: opt(riverConvexesRule),
    riverSegmentConvexTopCapVertexIndices: anyVal,
    customMesh: opt(geometryCustomMeshSchema),
  },
  (d) => d.minimumYM <= d.maximumYM && (d.minimumYM !== d.maximumYM || d.customMesh !== undefined),
);

function validGeometryRiverTopCaps(
  source: WaterBodySourceAsset,
  descriptor: ValidationRecord,
): boolean {
  const topCapRoles = descriptor.riverSegmentConvexTopCapVertexIndices;
  if (descriptor.version === 1)
    return (
      topCapRoles === undefined &&
      !Object.hasOwn(descriptor, 'riverSegmentConvexTopCapVertexIndices')
    );
  const convexes = descriptor.riverSegmentConvexes;
  return (
    source.type === 'river' &&
    descriptor.customMesh === undefined &&
    !Object.hasOwn(descriptor, 'customMesh') &&
    Array.isArray(convexes) &&
    Array.isArray(topCapRoles) &&
    topCapRoles.length === convexes.length &&
    topCapRoles.every(
      (segment: unknown, segmentIndex: number) =>
        Array.isArray(segment) &&
        segment.length === convexes[segmentIndex]?.length &&
        segment.every(
          (indices: unknown, hullIndex: number) =>
            convexes[segmentIndex]?.[hullIndex]?.length === 8 &&
            Array.isArray(indices) &&
            indices.length === 4 &&
            indices.every(
              (index: unknown, roleIndex: number) =>
                typeof index === 'number' &&
                Number.isSafeInteger(index) &&
                index === [4, 5, 6, 7][roleIndex],
            ),
        ),
    )
  );
}

function validGeometryDigests(
  asset: ValidationRecord,
  source: WaterBodySourceAsset,
  snapshot: ValidationRecord,
): boolean {
  const { queryFootprint: qf, queryVolume: qv, collisionDescriptor: descriptor } = snapshot;
  if (
    qv.digest !==
      waterQueryVolumeDigest(source, {
        version: 1,
        minimumYM: qv.minimumYM,
        maximumYM: qv.maximumYM,
      }) ||
    qf.digest !==
      waterQueryFootprintDigest(
        source,
        { version: 1, outer: qf.outer, holes: qf.holes },
        {
          oceanCenterM: asset.oceanCenterM,
          geometryAuthoringWorldMatrixM: asset.geometryAuthoringWorldMatrixM,
        },
      )
  )
    return false;
  if (descriptor === null) return !source.collision.enabled;
  return (
    source.collision.enabled &&
    (source.type !== 'river' || Boolean(descriptor.riverSegmentConvexes)) &&
    (source.type !== 'custom' ||
      source.collision.type !== 'custom-mesh' ||
      descriptor.customMesh?.meshGuid === source.collision.meshGuid) &&
    descriptor.digest ===
      waterCollisionDescriptorDigest(
        source,
        descriptor as NonNullable<WaterBodyGeometrySnapshot['collisionDescriptor']>,
      )
  );
}

function validGeometrySnapshot(asset: ValidationRecord): boolean {
  const snapshot = asset.geometrySnapshot;
  if (snapshot === undefined) return true;
  if (
    !closedKeys(snapshot, [
      'queryFootprint',
      'queryVolume',
      'waterMeshFootprint',
      'collisionDescriptor',
    ]) ||
    !queryFootprintSchema(snapshot.queryFootprint) ||
    !queryVolumeSchema(snapshot.queryVolume)
  )
    return false;
  const source = Object.fromEntries(
    Object.entries(asset).filter(
      ([key]) => !(COOKED_BODY_FIELDS as readonly string[]).includes(key),
    ),
  ) as WaterBodySourceAsset;
  const customWaterMeshOptIn = source.type === 'custom' && source.flags?.affectsWaterMesh === true;
  const wmf = snapshot.waterMeshFootprint;
  if (customWaterMeshOptIn !== (wmf !== undefined)) return false;
  if (
    wmf !== undefined &&
    (!waterMeshFootprintSchema(wmf) ||
      wmf.digest !== waterMeshFootprintDigest(source, { version: 1, rings: wmf.rings }))
  )
    return false;
  const descriptor = snapshot.collisionDescriptor;
  if (
    descriptor !== null &&
    (!collisionDescriptorSchema(descriptor) || !validGeometryRiverTopCaps(source, descriptor))
  )
    return false;
  return validGeometryDigests(asset, source, snapshot);
}

// ---- Brush schemas ----

const validBrushActorRules = closedRecord({
  falloff: closedRecord({
    mode: enumOf('width', 'angle'),
    widthM: nonnegative,
    angleDegrees: numRange(0, 360),
    edgeOffsetM: finite,
    zOffsetM: finite,
  }),
  blend: closedRecord({ type: enumOf('alpha', 'min', 'max', 'additive') }),
  blurring: closedRecord({ enabled: bool, radiusPx: safeInt(0, 4096) }),
  curlNoise: closedRecord({
    firstAmount: finite,
    firstTiling: finite,
    secondAmount: finite,
    secondTiling: finite,
  }),
  curves: closedRecord({
    useCurveChannel: bool,
    elevationCurveGuid: optGuid,
    channelEdgeOffsetM: finite,
    channelDepthM: nonnegative,
    curveRampWidthM: nonnegative,
  }),
  displacement: closedRecord(
    {
      enabled: bool,
      heightM: finite,
      textureTiling: nonnegative,
      textureGuid: optGuid,
      midpoint: finite,
      channel: intRange(0, 3),
      weightmapInfluence: finite,
    },
    (d) => !d.enabled || guid(d.textureGuid),
  ),
  smoothBlending: closedRecord({ innerDistanceM: nonnegative, outerDistanceM: nonnegative }),
  terracing: closedRecord({
    alpha: finite,
    spacingM: nonnegative,
    smoothness: finite,
    maskLengthM: nonnegative,
    maskStartOffsetM: finite,
  }),
  weightSettings: (value) => {
    if (!Array.isArray(value) || !value.every(validBrushWeight)) return false;
    const layers = new Set<string>();
    for (const s of value) {
      if (layers.has(s.layerName)) return false;
      layers.add(s.layerName);
    }
    return true;
  },
});

const validBrushWeight = closedRecord({
  layerName: hasText,
  falloffWidthM: nonnegative,
  edgeOffsetM: finite,
  modulationTextureGuid: optGuid,
  textureTiling: nonnegative,
  textureInfluence: finite,
  midpoint: finite,
  finalOpacity: finite,
});

const validBrushBodyActor = closedRecord({
  kind: lit('body'),
  actorId: opt(hasText),
  fullName: hasText,
  bodyType: bodyTypeRule,
  bodyGuid: guid,
  rules: validBrushActorRules,
});

const validBrushIslandSpline = closedRecord(
  {
    closed: lit(true),
    points: arr(isRecord, 3),
    interpolationVersion: opt(lit('water-spline/2')),
  },
  (spline) =>
    spline.points.every((point: unknown) => validSplinePoint(spline, point)) &&
    validPolygon(
      spline.points.map((point: { positionM: readonly number[] }) => [
        point.positionM[0],
        point.positionM[2],
      ]),
    ),
);

const validBrushIslandV1 = closedRecord({
  kind: lit('island'),
  actorId: opt(hasText),
  fullName: hasText,
  sourceKey: hasText,
  heightOffsetM: finite,
  spline: validBrushIslandSpline,
  rules: validBrushActorRules,
});

const validBrushIslandV0 = closedRecord({
  kind: lit('island'),
  actorId: opt(hasText),
  fullName: opt(hasText),
  sourceKey: hasText,
  heightOffsetM: opt(finite),
  spline: validBrushIslandSpline,
  rules: opt(validBrushActorRules),
  terrainRules: closedRecord({
    falloffWidthM: nonnegative,
    heightOffsetM: finite,
    weightLayer: str,
    weightValue: unitRange,
  }),
});

function validLayerIndices(value: unknown): boolean {
  const layers = asRecord(value);
  if (!layers) return false;
  const names = Object.keys(layers);
  const indices = new Set<number>();
  for (const name of names) {
    const index = layers[name];
    if (!name || !safeInt()(index)) return false;
    indices.add(index);
  }
  return names.length > 0 && indices.size === names.length;
}

const validBrushTerrainCapture = closedRecord({
  worldMatrixM: (m) => isInvertibleAffineMatrix(m, 1e-8, true),
  boundsXZ: closedRecord(
    { minM: vec(2), maxM: vec(2) },
    (b) => b.minM[0] < b.maxM[0] && b.minM[1] < b.maxM[1],
  ),
  resolutionPx: vec(2, safeInt(1)),
  layerNameToIndex: validLayerIndices,
});

// ---- Wave schemas & deterministic Simple Gerstner generator ----

const validWaveSchema = closedRecord(
  { directionXZ: vec(2), wavelengthM: positive, amplitudeM: nonnegative, steepness: finite },
  (w) => Math.hypot(w.directionXZ[0], w.directionXZ[1]) > 0,
);
const validWave = (value: unknown): value is WaterWaveSource => {
  const wave = asRecord(value);
  return (
    wave !== undefined &&
    finiteVec(wave.directionXZ, 2) &&
    Math.hypot(...wave.directionXZ) > 0 &&
    positive(wave.wavelengthM) &&
    nonnegative(wave.amplitudeM) &&
    finite(wave.steepness)
  );
};

export type WaterWaveGeneratorInput = Extract<
  WaterWaveSetSource['waveSource'],
  { readonly kind: 'generated' }
>;
export type WaterWaveGenerator = (
  source: WaterWaveGeneratorInput,
) => Result<readonly WaterWaveSource[], WaterError>;
export const SIMPLE_GERSTNER_WAVE_GENERATOR_ID = 'forgeax.gerstner.simple';
export const SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION = '1';
export type SimpleGerstnerWaveGeneratorConfig = Readonly<{
  count: number;
  randomness: number;
  wavelengthMinM: number;
  wavelengthMaxM: number;
  wavelengthFalloff: number;
  amplitudeMinM: number;
  amplitudeMaxM: number;
  amplitudeFalloff: number;
  windAngleDegrees: number;
  directionAngularSpreadDegrees: number;
  largeWaveSteepness: number;
  smallWaveSteepness: number;
  steepnessFalloff: number;
}>;

const validSimpleGerstnerConfig = closedRecord(
  {
    ...fieldsOf(
      nonnegative,
      'randomness wavelengthFalloff amplitudeMinM amplitudeMaxM amplitudeFalloff directionAngularSpreadDegrees largeWaveSteepness smallWaveSteepness steepnessFalloff',
    ),
    ...fieldsOf(positive, 'wavelengthMinM wavelengthMaxM'),
    count: safeInt(1, 4096),
    windAngleDegrees: numRange(-180, 180),
  },
  (c) => c.wavelengthMaxM >= c.wavelengthMinM && c.amplitudeMaxM >= c.amplitudeMinM,
);

function generateSimpleGerstner(
  source: WaterWaveGeneratorInput,
): Result<readonly WaterWaveSource[], WaterError> {
  if (!validSimpleGerstnerConfig(source.generatorConfig))
    return invalidSource(
      'Simple Gerstner config with bounded count/ranges, nonnegative falloffs and valid wind spread',
      'provide count, wavelength/amplitude ranges and falloffs, wind angle/spread, and steepness range',
    );
  if (!intRange(-2147483648, 2147483647)(source.seed))
    return invalidSource(
      'signed 32-bit deterministic wave seed',
      'use an integer seed in [-2147483648, 2147483647]',
    );
  const config = source.generatorConfig as unknown as SimpleGerstnerWaveGeneratorConfig;
  const f32 = Math.fround;
  const randomBits = new Uint32Array(1);
  const randomFloat = new Float32Array(randomBits.buffer);
  let seed = source.seed >>> 0;
  const random = () => {
    seed = (Math.imul(seed, 196314165) + 907633515) >>> 0;
    randomBits[0] = 0x3f800000 | (seed >>> 9);
    return f32(requireWaterValue(randomFloat[0]) - 1);
  };
  const range = (min: number, max: number) =>
    f32(f32(min) + f32(f32(f32(max) - f32(min)) * random()));
  const lerp = (min: number, max: number, alpha: number) =>
    f32(f32(min) + f32(f32(f32(max) - f32(min)) * alpha));
  const pow = (base: number, exponent: number) => f32(base ** exponent);
  const degreesToRadians = (degrees: number) => f32(f32(degrees) * f32(Math.PI / 180));
  const windAngle = degreesToRadians(config.windAngleDegrees);
  const windX = f32(Math.cos(windAngle));
  const windZ = f32(Math.sin(windAngle));
  const inverseCount = f32(1 / config.count);
  const randomnessMin = f32(f32(config.randomness) * f32(-inverseCount));
  const randomnessMax = f32(f32(config.randomness) * inverseCount);
  const waves: WaterWaveSource[] = [];
  for (let index = 0; index < config.count; index++) {
    const alpha = Math.max(
      0,
      Math.min(1, f32(f32(1 - f32(index / config.count)) + range(randomnessMin, randomnessMax))),
    );
    let directionXZ: readonly [number, number] = [windX, windZ];
    if (index > 0) {
      const angle = degreesToRadians(
        range(-config.directionAngularSpreadDegrees, config.directionAngularSpreadDegrees),
      );
      const cosine = f32(Math.cos(angle));
      const sine = f32(Math.sin(angle));
      directionXZ = [
        f32(f32(windX * cosine) - f32(windZ * sine)),
        f32(f32(windX * sine) + f32(windZ * cosine)),
      ];
    }
    const steepnessAlpha = pow(f32(index / config.count), config.steepnessFalloff);
    waves.push(
      Object.freeze({
        directionXZ: Object.freeze(directionXZ),
        wavelengthM: lerp(
          config.wavelengthMinM,
          config.wavelengthMaxM,
          pow(alpha, config.wavelengthFalloff),
        ),
        amplitudeM: Math.max(
          lerp(config.amplitudeMinM, config.amplitudeMaxM, pow(alpha, config.amplitudeFalloff)),
          0.0001,
        ),
        steepness: lerp(config.largeWaveSteepness, config.smallWaveSteepness, steepnessAlpha),
      }),
    );
  }
  return ok(Object.freeze(waves));
}

export class WaterWaveGeneratorRegistry {
  readonly #generators = new Map<string, WaterWaveGenerator>();
  register(
    generatorId: string,
    generatorVersion: string,
    generate: WaterWaveGenerator,
  ): Result<void, WaterError> {
    if (!generatorId.trim() || !generatorVersion.trim() || typeof generate !== 'function')
      return invalidSource(
        'a named, versioned deterministic Wave generator',
        'register a generator with its exact source generatorId and generatorVersion',
      );
    const key = `${generatorId}\u0000${generatorVersion}`;
    if (this.#generators.has(key))
      return invalidSource(
        `one immutable registration for ${generatorId}@${generatorVersion}`,
        'choose a new generator version instead of replacing an existing registration',
      );
    this.#generators.set(key, generate);
    return ok(undefined);
  }
  resolve(generatorId: string, generatorVersion: string): WaterWaveGenerator | undefined {
    return this.#generators.get(`${generatorId}\u0000${generatorVersion}`);
  }
}

const builtInWaveGenerators = new WaterWaveGeneratorRegistry();
builtInWaveGenerators.register(
  SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
  SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
  generateSimpleGerstner,
);

const plainNumericConfig = (value: unknown): boolean =>
  isRecord(value) &&
  Object.getPrototypeOf(value) === Object.prototype &&
  Object.values(value).every((entry) => bool(entry) || finite(entry));

// ---- Top-level payload validators ----

type CookedWaterAsset = Extract<Asset, { kind: `water-${string}` }>;

function waterPayloadIssue(value: unknown): string | undefined {
  const asset = asRecord(value);
  if (!asset) return 'a water asset object';
  switch (asset.kind) {
    case 'water-body':
      return validateWaterBodyPayload(asset);
    case 'water-zone':
      return validateWaterZonePayload(asset);
    case 'water-wave-set':
      return validateWaveSetSchema(asset) ?? validateWaveSetSource(asset);
    case 'water-brush-recipe':
      return (
        validateBrushRecipeSchema(asset) ??
        validateBrushRecipeInputs(asset) ??
        validateBrushRecipeDependencies(asset)
      );
    case 'water-simulation-recipe':
      return validateWaterSimulationRecipePayload(asset);
    default:
      return 'one of the five water asset kinds';
  }
}

export function validateWaterAsset(value: unknown): Result<WaterAsset, WaterError> {
  const migrated = migrateWaterPayload(value);
  const expected = waterPayloadIssue(migrated);
  return expected === undefined
    ? ok(migrated as WaterAsset)
    : invalidSource(expected, 'repair the water asset payload before publishing it');
}

export function validateWaterRuntimeBody(
  value: unknown,
): Result<import('./contracts.js').WaterBodyAsset, WaterError> {
  const checked = validateWaterAsset(value);
  if (!checked.ok || checked.value.kind !== 'water-body')
    return invalidSource(
      'valid m/Y-up WaterBody payload',
      'publish a WaterBody in the ForgeAX Pack coordinate convention',
    );
  const body = checked.value as WaterBodyAsset;
  if (
    !body.geometrySnapshot ||
    (body.collision.enabled && !body.geometrySnapshot.collisionDescriptor)
  )
    return invalidSource(
      'Pack-cooked WaterBody with digest-verified query and enabled collision descriptors',
      'cook this body through the Pack Water geometry cooker before runtime admission',
    );
  return ok(body);
}

const cookedWaveSetSchema = closedRecord(
  {
    kind: lit('water-wave-set'),
    sourceMode: enumOf('generated', 'predefined'),
    sourceSeed: anyVal,
    generatorId: anyVal,
    generatorVersion: anyVal,
    generatorConfig: anyVal,
    inputDigest: sha256Hex,
    waves: arr(validWaveSchema, 1),
    depthMaskM: nonnegative,
    maxWaveHeightM: nonnegative,
    timeSource: enumOf('fixed-step', 'scene-clock'),
  },
  (a) => {
    const provenance =
      a.sourceMode === 'generated'
        ? safeInt(Number.MIN_SAFE_INTEGER)(a.sourceSeed) &&
          hasText(a.generatorId) &&
          hasText(a.generatorVersion) &&
          plainNumericConfig(a.generatorConfig)
        : a.sourceSeed === undefined &&
          a.generatorId === undefined &&
          a.generatorVersion === undefined &&
          a.generatorConfig === undefined;
    if (!provenance) return false;
    const source =
      a.sourceMode === 'generated'
        ? {
            kind: 'generated',
            seed: a.sourceSeed,
            generatorId: a.generatorId,
            generatorVersion: a.generatorVersion,
            generatorConfig: a.generatorConfig,
          }
        : { kind: 'predefined', waves: a.waves };
    return a.inputDigest === sha256(canonicalJson(source));
  },
);

export function validateWaterRuntimeAsset(value: unknown): Result<CookedWaterAsset, WaterError> {
  if (asRecord(value)?.kind === 'water-wave-set')
    return cookedWaveSetSchema(value)
      ? ok(value as CookedWaterAsset)
      : invalidSource(
          'cooked WaveSet payload with resolved waves and source digest',
          'cook authored waveSource data before runtime admission',
        );
  const checked = validateWaterAsset(value);
  return checked.ok
    ? ok(checked.value as CookedWaterAsset)
    : (checked as Result<never, WaterError>);
}

// ---- Cooking entrypoints ----

function cookedBodyFieldError(source: WaterBodySourceAsset): WaterError | undefined {
  return COOKED_BODY_FIELDS.some((field) => Object.hasOwn(source, field))
    ? {
        code: 'invalid-source',
        expected:
          'WaterBody source without Pack-owned geometry outputs, snapshots or derived Ocean center',
        hint: 'remove derived geometry fields; the Pack cooker generates and digests those outputs',
      }
    : undefined;
}

function sourceKindIssue(
  source: WaterAsset,
  kind: WaterAsset['kind'],
  label: string,
): WaterError | undefined {
  const checked = validateWaterAsset(source);
  if (!checked.ok) return checked.error;
  return checked.value.kind === kind
    ? undefined
    : {
        code: 'invalid-source',
        expected: `${kind} source payload`,
        hint: `cook only a ${label} source`,
      };
}

function freezeValidatedSource<T extends WaterAsset>(
  source: T,
  kind: T['kind'],
  label: string,
): Result<T, WaterError> {
  const issue = sourceKindIssue(source, kind, label);
  return issue === undefined ? ok(copyFrozenWaterPayload(source)) : err(issue);
}

export function cookWaterBodySource(
  source: WaterBodySourceAsset,
): Result<WaterBodyAsset, WaterError> {
  const fields = cookedBodyFieldError(source);
  return fields === undefined
    ? freezeValidatedSource(source, 'water-body', 'WaterBody')
    : err(fields);
}

export function cookWaterZoneSource(
  source: import('./contracts.js').WaterZoneSourceAsset,
): Result<import('./contracts.js').WaterZoneAsset, WaterError> {
  return freezeValidatedSource(source, 'water-zone', 'WaterZone');
}

export function cookWaterWaveSetSource(
  source: WaterWaveSetSource,
  generators?: WaterWaveGeneratorRegistry | WaterWaveGenerator,
): Result<import('./contracts.js').WaterWaveSetAsset, WaterError> {
  const issue = sourceKindIssue(source, 'water-wave-set', 'WaterWaveSet');
  return issue === undefined ? cookAdmittedWaveSet(source, generators) : err(issue);
}

function cookAdmittedWaveSet(
  source: WaterWaveSetSource,
  generators?: WaterWaveGeneratorRegistry | WaterWaveGenerator,
): Result<import('./contracts.js').WaterWaveSetAsset, WaterError> {
  let waves: readonly WaterWaveSource[];
  if (source.waveSource.kind === 'generated') {
    const generate =
      builtInWaveGenerators.resolve(
        source.waveSource.generatorId,
        source.waveSource.generatorVersion,
      ) ??
      (generators instanceof WaterWaveGeneratorRegistry
        ? generators.resolve(source.waveSource.generatorId, source.waveSource.generatorVersion)
        : generators);
    if (!generate)
      return invalidSource(
        `registered deterministic generator ${source.waveSource.generatorId}@${source.waveSource.generatorVersion}`,
        'install the matching generator before cooking',
      );
    let first: Result<readonly WaterWaveSource[], WaterError>;
    let second: Result<readonly WaterWaveSource[], WaterError>;
    try {
      first = generate(source.waveSource);
      second = generate(source.waveSource);
    } catch {
      return invalidSource(
        'deterministic wave generator output',
        'fix the generator and cook again',
      );
    }
    if (!first.ok || !second.ok || canonicalJson(first.value) !== canonicalJson(second.value))
      return invalidSource(
        'repeatable deterministic output from the declared generator version',
        'fix the generator or source configuration',
      );
    waves = first.value;
  } else waves = source.waveSource.waves;
  if (!waves.length || !waves.every(validWave))
    return invalidSource(
      'at least one finite wave with non-zero direction and positive wavelength',
      'repair the wave list or generator output',
    );
  const generatedHeightBound = waves.reduce((sum, wave) => sum + wave.amplitudeM, 0);
  if (source.maxWaveHeightM < generatedHeightBound)
    return invalidSource(
      'maxWaveHeightM at least the sum of WaveSet wave amplitudes',
      'increase the conservative WaveSet height bound before cooking',
      { amplitudeBoundM: generatedHeightBound, maxWaveHeightM: source.maxWaveHeightM },
    );
  const generated = source.waveSource.kind === 'generated';
  return ok(
    copyFrozenWaterPayload({
      kind: 'water-wave-set',
      sourceMode: source.waveSource.kind,
      ...(generated
        ? {
            sourceSeed: source.waveSource.seed,
            generatorId: source.waveSource.generatorId,
            generatorVersion: source.waveSource.generatorVersion,
            generatorConfig: source.waveSource.generatorConfig,
          }
        : {}),
      inputDigest: sha256(canonicalJson(source.waveSource)),
      waves,
      depthMaskM: source.depthMaskM,
      maxWaveHeightM: source.maxWaveHeightM,
      timeSource: source.timeSource,
    }),
  );
}

export function cookWaterBrushRecipeSource(
  source: import('@forgeax/engine-types').WaterBrushRecipeSource,
): Result<import('./contracts.js').WaterBrushRecipeAsset, WaterError> {
  return freezeValidatedSource(source, 'water-brush-recipe', 'WaterBrushRecipe');
}

export function cookWaterSimulationRecipeSource(
  source: import('@forgeax/engine-types').WaterSimulationRecipeSource,
): Result<import('./contracts.js').WaterSimulationRecipeAsset, WaterError> {
  return freezeValidatedSource(source, 'water-simulation-recipe', 'WaterSimulationRecipe');
}

export function cookWaterAsset(
  source: unknown,
  options: {
    readonly waveGenerators?: WaterWaveGeneratorRegistry;
    readonly generateWaves?: WaterWaveGenerator;
  } = {},
): Result<CookedWaterAsset, WaterError> {
  const checked = validateWaterAsset(source);
  if (!checked.ok) return checked;
  const asset = checked.value;
  if (asset.kind === 'water-wave-set')
    return cookAdmittedWaveSet(asset, options.waveGenerators ?? options.generateWaves);
  if (asset.kind === 'water-body') {
    const fields = cookedBodyFieldError(asset);
    if (fields !== undefined) return err(fields);
  }
  return ok(copyFrozenWaterPayload(asset));
}

// ---- WaterBody validation ----

const transitionContinuitySchema = closedRecord(
  { target: lit('ocean'), endpoint: lit('end'), reachM: finite, blendWidthM: positive },
  (c) => c.reachM > c.blendWidthM,
);
const bodySplineSchema = closedRecord({
  closed: anyVal,
  points: anyVal,
  interpolationVersion: opt(lit('water-spline/2')),
  metadataDefaults: opt(
    closedRecord({
      widthM: nonnegative,
      depthM: nonnegative,
      velocityMPerSec: finite,
      audioIntensity: finite,
    }),
  ),
});
const bodyFlagsSchema = closedRecord({
  affectsWaterInfo: bool,
  affectsWaterMesh: bool,
  affectsLandscape: bool,
});
const underwaterSettingsSchema = closedRecord({
  enabled: bool,
  priority: (v) => typeof v === 'number' && Number.isInteger(v),
  blendRadiusM: optNonneg,
  blendWeight: opt(unitRange),
  maxDepthM: nonnegative,
});
const geometryCookSchema = closedRecord({
  splineToleranceM: positive,
  collisionToleranceM: positive,
});
const waveBoundsSchema = closedRecord(
  { minimumM: finite, maximumM: finite, edgeBlendWidthM: nonnegative },
  (b) => b.minimumM <= b.maximumM,
);

function validWaterGeometryProducts(asset: ValidationRecord): boolean {
  if (!optNonneg(asset.shapeDilationM)) return false;
  if (asset.waterGeometryVersion !== undefined && asset.waterGeometryVersion !== 2) return false;
  if (
    asset.type === 'custom' &&
    asset.flags?.affectsWaterMesh === true &&
    !guid(asset.customMeshOverrideGuid)
  )
    return false;
  if (
    asset.dilatedWaterInfoMeshGuid !== undefined &&
    (!guid(asset.dilatedWaterInfoMeshGuid) ||
      asset.type === 'custom' ||
      asset.flags?.affectsWaterInfo !== true ||
      asset.shapeDilationM === 0)
  )
    return false;
  if (asset.waterGeometryVersion === 2 && asset.flags?.affectsWaterInfo === true) {
    if (!guid(asset.waterInfoMeshGuid)) return false;
    if (
      asset.type !== 'custom' &&
      (asset.shapeDilationM ?? WATER_BODY_DEFAULT_SHAPE_DILATION_M) > 0 &&
      !guid(asset.dilatedWaterInfoMeshGuid)
    )
      return false;
  }
  return true;
}

const COLLISION_TYPES_BY_BODY: Readonly<Record<string, readonly string[]>> = {
  river: ['none', 'river-prism'],
  lake: ['none', 'polygon'],
  ocean: ['none', 'polygon'],
  custom: ['none', 'polygon', 'custom-mesh'],
};

function validCollision(value: unknown, bodyType: string): boolean {
  const c = asRecord(value);
  if (!c || !bool(c.enabled) || !COLLISION_TYPES_BY_BODY[bodyType]?.includes(c.type)) return false;
  if (!opt(arr(vec(2)))(c.points) || !optGuid(c.meshGuid)) return false;
  const isLakeOrOcean = bodyType === 'lake' || bodyType === 'ocean';
  if (isLakeOrOcean && c.points !== undefined) return false;
  if (c.type === 'none') return !c.enabled;
  if (c.type === 'river-prism') return c.points === undefined;
  if (c.type === 'custom-mesh') return c.points === undefined && (!c.enabled || guid(c.meshGuid));
  return isLakeOrOcean ? c.points === undefined : validPolygon(c.points);
}

function validateWaterBodyPayload(asset: ValidationRecord): string | undefined {
  if (
    asset.transitionContinuity !== undefined &&
    (asset.type !== 'river' || !transitionContinuitySchema(asset.transitionContinuity))
  )
    return 'optional River terminal continuity with finite positive blend width and longer endpoint reach';
  return (
    validateBodySchema(asset) ??
    validateBodySpline(asset) ??
    validateBodyAssetReferences(asset) ??
    validateBodyCollisionNumbers(asset) ??
    validateBodyCollisionExtent(asset) ??
    validateBodyOceanAndCustomSettings(asset) ??
    validateBodyRenderingSettings(asset)
  );
}

function validateBodySchema(asset: ValidationRecord): string | undefined {
  if (asset.type === 'custom' && asset.customMeshOverrideGuid === undefined) {
    if (asset.flags?.affectsWaterInfo === true)
      return 'Custom WaterInfo participation requires customMeshOverrideGuid';
    if (asset.flags?.affectsWaterMesh === true)
      return 'Custom WaterMesh participation requires customMeshOverrideGuid';
  }
  if (
    !closedKeys(asset, BODY_FIELDS) ||
    !bodySplineSchema(asset.spline) ||
    !closedKeys(asset.flags, 'affectsWaterInfo affectsWaterMesh affectsLandscape') ||
    !closedKeys(
      asset.collision,
      'collisionGroups type enabled points meshGuid channelDepthM collisionHalfHeightM collisionHalfExtentsM collisionHeightOffsetM',
    ) ||
    !opt(vec(16))(asset.geometryAuthoringWorldMatrixM) ||
    !optionalClosed(
      asset.underwaterSettings,
      'enabled priority maxDepthM blendRadiusM blendWeight',
    ) ||
    !optionalClosed(asset.geometryCook, 'splineToleranceM collisionToleranceM') ||
    !optionalClosed(asset.renderOptions, 'castShadow receiveShadow visible') ||
    !optionalClosed(asset.waveBounds, 'minimumM maximumM edgeBlendWidthM') ||
    !validGeometrySnapshot(asset)
  )
    return 'closed WaterBody schema using only ForgeAX meter fields and a digest-verified geometry snapshot';
  return validWaterGeometryProducts(asset)
    ? undefined
    : 'valid Pack water geometry version and required independent WaterInfo/Dilation mesh references';
}

function validateBodySpline(asset: ValidationRecord): string | undefined {
  const closed = asset.spline?.closed;
  const points = asset.spline?.points;
  if (
    !bodyTypeRule(asset.type) ||
    !bool(closed) ||
    !Array.isArray(points) ||
    points.length < 2 ||
    ((asset.type === 'river' || asset.type === 'custom') && closed) ||
    ((asset.type === 'lake' || asset.type === 'ocean') && (!closed || points.length < 3))
  )
    return 'River and Custom open splines, Lake and Ocean closed splines, and supported versioned Water spline interpolation';
  for (const [index, point] of points.entries())
    if (!validSplinePoint(asset.spline, point, index))
      return 'spline points use supported Water modes, canonical rotation keys for water-spline/2, sequential keys, finite positions, tangents, metadata and degree roll';
  return undefined;
}

function validBodyReferences(asset: ValidationRecord): boolean {
  if (!BODY_REFERENCE_FIELDS.every((field) => optGuid(asset[field]))) return false;
  if (!optGuid(asset.collision?.meshGuid)) return false;
  const segs = asset.riverSegmentMeshGuids;
  if (
    segs !== undefined &&
    (asset.type !== 'river' ||
      asset.renderOptions?.visible === false ||
      !guidList(segs) ||
      segs.length !== asset.spline.points.length - 1 ||
      new Set(segs).size !== segs.length)
  )
    return false;
  return (
    (asset.visibleMeshGuid === undefined || asset.type !== 'river') &&
    (asset.waterInfoMeshGuid === undefined || asset.flags?.affectsWaterInfo === true) &&
    (asset.brushShapeMeshGuid === undefined || asset.flags?.affectsLandscape === true) &&
    (asset.collisionMeshGuid === undefined ||
      (asset.collision?.enabled &&
        asset.type !== 'river' &&
        asset.collision.type !== 'custom-mesh'))
  );
}

function validBodyHeights(asset: ValidationRecord): boolean {
  const waveOffset = asset.maxWaveHeightOffsetM;
  return (
    finite(asset.baseHeightM) &&
    optNonneg(asset.fixedWaterDepthM) &&
    (asset.heightOffsetM === undefined ||
      (asset.type === 'ocean' && finite(asset.heightOffsetM))) &&
    typeof asset.overlapPriority === 'number' &&
    Number.isInteger(asset.overlapPriority) &&
    nonnegative(asset.maxWaveHeightM) &&
    (waveOffset === undefined ||
      (nonnegative(waveOffset) &&
        waveOffset <= asset.maxWaveHeightM &&
        (asset.type === 'river' || asset.type === 'lake'))) &&
    optNonneg(asset.channelDepthM)
  );
}

function validateBodyAssetReferences(asset: ValidationRecord): string | undefined {
  if (
    !validBodyReferences(asset) ||
    !validBodyHeights(asset) ||
    !bodyFlagsSchema(asset.flags) ||
    !validCollision(asset.collision, asset.type) ||
    !validPolygon(asset.queryFootprint)
  )
    return 'valid material/asset GUIDs, nonnegative fixed water depth, wave height and ShapeDilationM, Ocean-only heightOffsetM, complete body flags, collision and non-degenerate simple query polygon';
  return asset.overlapPriority < -8192 || asset.overlapPriority > 8191
    ? 'WaterBody overlapPriority in [-8192, 8191]'
    : undefined;
}

function validateBodyCollisionNumbers(asset: ValidationRecord): string | undefined {
  const c = asset.collision;
  if (!opt(u32)(c.collisionGroups)) return 'unsigned packed water collisionGroups';
  if (!opt(positive)(c.channelDepthM)) return 'positive Lake collision channelDepthM in meters';
  if (!opt(positive)(c.collisionHalfHeightM))
    return 'positive Ocean collisionHalfHeightM in meters';
  if (!opt(posVec2)(c.collisionHalfExtentsM))
    return 'positive Ocean world collision XZ half extents in meters';
  if (!opt(finite)(c.collisionHeightOffsetM)) return 'finite collisionHeightOffsetM in meters';
  return undefined;
}

function validateBodyCollisionExtent(asset: ValidationRecord): string | undefined {
  const c = asset.collision;
  if (asset.type === 'lake' && c.enabled) {
    if (c.channelDepthM === undefined) return 'Lake collision channelDepthM in meters';
    if (requireWaterValue(c.channelDepthM) + (c.collisionHeightOffsetM ?? 0) <= 0)
      return 'Lake collision half-height channelDepthM/2 + collisionHeightOffsetM/2 must be positive';
  }
  if (asset.type !== 'lake' && c.channelDepthM !== undefined)
    return 'Lake-only collision channelDepthM';
  if (asset.type === 'ocean' && c.enabled) {
    if (c.collisionHalfHeightM === undefined) return 'Ocean collisionHalfHeightM in meters';
    if (c.collisionHalfExtentsM === undefined)
      return 'Ocean collisionHalfExtentsM in world meters, independent of visible OceanExtents';
    if (2 * requireWaterValue(c.collisionHalfHeightM) + (c.collisionHeightOffsetM ?? 0) <= 0)
      return 'Ocean collision half-height collisionHalfHeightM + collisionHeightOffsetM/2 must be positive';
  }
  if (asset.type !== 'ocean' && c.collisionHalfHeightM !== undefined)
    return 'Ocean-only collisionHalfHeightM';
  if (asset.type !== 'ocean' && c.collisionHalfExtentsM !== undefined)
    return 'Ocean-only collisionHalfExtentsM';
  return undefined;
}

function validateBodyOceanAndCustomSettings(asset: ValidationRecord): string | undefined {
  if (asset.type === 'ocean' && !posVec2(asset.oceanExtentM))
    return 'positive Ocean body extent in meters independent from the Zone span';
  if (!opt(vec(2))(asset.oceanCenterM)) return 'finite actor-local Ocean visible center in meters';
  if (!opt(bool)(asset.centerOnWaterZone)) return 'boolean centerOnWaterZone setting';
  if (!opt(vec(2))(asset.savedZoneLocationWorldXZ))
    return 'finite saved Zone world XZ location in meters';
  if (
    asset.type !== 'ocean' &&
    (asset.oceanCenterM !== undefined ||
      asset.centerOnWaterZone !== undefined ||
      asset.savedZoneLocationWorldXZ !== undefined)
  )
    return 'Ocean-only center and saved Zone location fields';
  if (asset.type !== 'ocean' && asset.oceanExtentM !== undefined)
    return 'Ocean-only body extent in meters';
  if (asset.type === 'custom' && !optGuid(asset.customMeshOverrideGuid))
    return 'optional Custom override mesh GUID';
  if (asset.type !== 'custom' && asset.customMeshOverrideGuid !== undefined)
    return 'Custom-only override mesh on a Custom body';
  return undefined;
}

function validateBodyRenderingSettings(asset: ValidationRecord): string | undefined {
  if (asset.underwaterSettings !== undefined && !underwaterSettingsSchema(asset.underwaterSettings))
    return 'typed underwater settings in meters';
  if (asset.geometryCook !== undefined && !geometryCookSchema(asset.geometryCook))
    return 'typed geometry cook tolerances in meters';
  if (
    asset.renderOptions !== undefined &&
    Object.values(asset.renderOptions).some((value) => !bool(value))
  )
    return 'typed boolean render options';
  if (asset.waveBounds !== undefined && !waveBoundsSchema(asset.waveBounds))
    return 'typed meter wave bounds';
  return undefined;
}

// ---- WaterZone validation ----

const zoneGpuMeshSchema = closedRecord({
  supersampling: intRange(1, 8),
  msaaSamples: enumOf(1, 4),
  occlusion: enumOf('disabled', 'hzb', 'precise', 'hzb-precise'),
});
const zoneExtentSchema = closedRecord({ spanXM: positive, spanZM: positive });
const zoneWaterInfoSchema = closedRecord({
  resolution: closedRecord({
    widthPx: intRange(1, Number.MAX_SAFE_INTEGER),
    heightPx: intRange(1, Number.MAX_SAFE_INTEGER),
  }),
  format: enumOf('rgba16f', 'rgba32f'),
  blurRadius: nonnegative,
  localTessellation: bool,
  localExtentM: opt(vec(3, positive)),
});

function validFarZone(asset: ValidationRecord): boolean {
  const { farExtentM, farMaterialGuid, farMeshBoundary, farWaterLevelM, farOwnerBodyGuid } = asset;
  if (farExtentM !== undefined && !zoneExtentSchema(farExtentM)) return false;
  if (!optGuid(farMaterialGuid)) return false;
  if (farMeshBoundary === 'view-window') {
    if (
      !asset.waterInfo.localTessellation ||
      farExtentM === undefined ||
      farMaterialGuid === undefined
    )
      return false;
  } else if (farMeshBoundary !== undefined && farMeshBoundary !== 'zone') return false;
  if (farWaterLevelM === undefined) return farOwnerBodyGuid === undefined;
  return finite(farWaterLevelM) && farExtentM !== undefined && guid(farOwnerBodyGuid);
}

function validateWaterZonePayload(asset: ValidationRecord): string | undefined {
  if (
    !closedKeys(
      asset,
      'kind extentM tileSizeM tessellationFactor lodScale gpuMesh waterInfo farExtentM farMaterialGuid farMeshBoundary farWaterLevelM farOwnerBodyGuid priority',
    ) ||
    !closedKeys(asset.extentM, 'spanXM spanZM') ||
    !optionalClosed(asset.farExtentM, 'spanXM spanZM') ||
    !closedKeys(asset.waterInfo, 'resolution format blurRadius localTessellation localExtentM') ||
    !closedKeys(asset.waterInfo?.resolution, 'widthPx heightPx')
  )
    return 'closed WaterZone schema in meters and XZ';
  if (asset.gpuMesh !== undefined && !zoneGpuMeshSchema(asset.gpuMesh))
    return 'GPU WaterMesh supersampling 1..8, WebGPU MSAA 1/4 and a closed occlusion mode';
  if (
    !zoneExtentSchema(asset.extentM) ||
    !positive(asset.tileSizeM) ||
    !intRange(0, MAX_WATER_MESH_TESSELLATION_FACTOR)(asset.tessellationFactor) ||
    !positive(asset.lodScale) ||
    !zoneWaterInfoSchema(asset.waterInfo) ||
    !validFarZone(asset)
  )
    return `finite Zone dimensions, WaterInfo settings, ForgeAX-budgeted TessellationFactor in [0, ${MAX_WATER_MESH_TESSELLATION_FACTOR}], view-window far boundary with local tessellation, far extent and material, and paired no-Ocean far level/owner with far extent`;
  return undefined;
}

// ---- WaveSet validation ----

function validateWaveSetSchema(asset: ValidationRecord): string | undefined {
  const ws = asset.waveSource;
  if (
    !closedKeys(asset, ['kind', 'waveSource', 'depthMaskM', 'maxWaveHeightM', 'timeSource']) ||
    !closedKeys(
      ws,
      ws?.kind === 'generated'
        ? ['kind', 'seed', 'generatorId', 'generatorVersion', 'generatorConfig']
        : ['kind', 'waves'],
    ) ||
    (ws?.kind === 'predefined' &&
      (!Array.isArray(ws.waves) ||
        !ws.waves.every((wave: unknown) =>
          closedKeys(wave, ['directionXZ', 'wavelengthM', 'amplitudeM', 'steepness']),
        )))
  )
    return 'closed WaveSet schema with XZ and meter-valued waves';
  if (
    !enumOf('generated', 'predefined')(ws?.kind) ||
    !nonnegative(asset.depthMaskM) ||
    !nonnegative(asset.maxWaveHeightM) ||
    !enumOf('fixed-step', 'scene-clock')(asset.timeSource)
  )
    return 'wave source, nonnegative meter dimensions and time source';
  return undefined;
}

function validateWaveSetSource(asset: ValidationRecord): string | undefined {
  const ws = asset.waveSource;
  const waves = ws.kind === 'generated' ? [] : ws.waves;
  if (!Array.isArray(waves)) return 'predefined wave list';
  if (
    ws.kind === 'generated' &&
    (!safeInt(Number.MIN_SAFE_INTEGER)(ws.seed) ||
      !hasText(ws.generatorId) ||
      !hasText(ws.generatorVersion) ||
      !isRecord(ws.generatorConfig) ||
      Object.values(ws.generatorConfig).some((v) => !bool(v) && !finite(v)))
  )
    return 'generated wave safe-integer seed, generator id/version and finite record configuration';
  for (const wave of waves)
    if (!validWave(wave))
      return 'finite waves with non-zero XZ direction and positive meter wavelength';
  return undefined;
}

// ---- BrushRecipe validation ----

const legacyBrushDefaultsSchema = closedRecord({
  falloff: closedRecord({ type: hasText, widthM: nonnegative, strength: nonnegative }),
  blend: closedRecord({ type: hasText, alpha: unitRange }),
  heightRules: closedRecord({ mode: str, offsetM: finite, velocityMPerSec: finite }),
  weightRules: closedRecord({ layer: str, value: unitRange, blend: hasText }),
});

function validateBrushRecipeSchema(asset: ValidationRecord): string | undefined {
  if (
    !closedKeys(
      asset,
      'kind actorVersion baseTerrainGuid sourceBodyGuids orderedActors curves textures outputTerrainSourceKey rules terrainCapture',
    ) ||
    !enumOf(undefined, 0, 1)(asset.actorVersion) ||
    !closedKeys(asset.rules, 'falloff blend heightRules weightRules') ||
    !closedKeys(asset.rules?.falloff, 'type widthM strength') ||
    !closedKeys(asset.rules?.blend, 'type alpha') ||
    !closedKeys(asset.rules?.heightRules, 'mode offsetM velocityMPerSec') ||
    !closedKeys(asset.rules?.weightRules, 'layer value blend') ||
    !validBrushTerrainCapture(asset.terrainCapture)
  )
    return 'closed BrushRecipe schema with explicit Terrain pose, bounds, resolution and layer-name mapping';
  return undefined;
}

function validOrderedActors(actors: unknown, version: number): boolean {
  if (!Array.isArray(actors)) return false;
  const ids = new Set<string | undefined>();
  for (let i = 0; i < actors.length; i++) {
    const actor = actors[i];
    const valid =
      typeof actor === 'string'
        ? version === 0 && hasText(actor)
        : asRecord(actor)?.kind === 'body'
          ? version === 1 && validBrushBodyActor(actor)
          : version === 0
            ? validBrushIslandV0(actor)
            : validBrushIslandV1(actor);
    if (i in actors && !valid) return false;
    ids.add(
      typeof actor === 'string' ? actor : (actor?.actorId ?? actor?.sourceKey ?? actor?.bodyGuid),
    );
    if (ids.size <= i) return false;
  }
  return true;
}

function validateBrushRecipeInputs(asset: ValidationRecord): string | undefined {
  if (
    !guid(asset.baseTerrainGuid) ||
    !guidList(asset.sourceBodyGuids) ||
    !validOrderedActors(asset.orderedActors, asset.actorVersion ?? 0) ||
    !guidList(asset.curves) ||
    !guidList(asset.textures) ||
    !str(asset.outputTerrainSourceKey) ||
    !legacyBrushDefaultsSchema(asset.rules)
  )
    return 'base Terrain, source bodies, unique stable actor order, refs and finite legacy Brush defaults';
  return undefined;
}

function validateBrushRecipeDependencies(asset: ValidationRecord): string | undefined {
  const { rules } = asset;
  const layers = asset.terrainCapture.layerNameToIndex;
  if (
    asset.actorVersion === 1 &&
    (rules.falloff.type !== 'width' ||
      rules.falloff.widthM !== 0 ||
      rules.falloff.strength !== 1 ||
      rules.blend.type !== 'alpha' ||
      rules.blend.alpha !== 1 ||
      rules.heightRules.mode !== 'offset' ||
      rules.heightRules.offsetM !== 0 ||
      rules.heightRules.velocityMPerSec !== 0 ||
      rules.weightRules.value !== 0 ||
      !enumOf('add', 'additive')(rules.weightRules.blend))
  )
    return 'neutral legacy BrushRecipe globals for typed v1 actors; author operational settings in each actor rules record';
  const hasLayer = (name: string) => Object.prototype.propertyIsEnumerable.call(layers, name);
  const missingActorDep = (actor: ValidationRecord): boolean => {
    if (!isRecord(actor)) return false;
    const weights: ValidationRecord[] = actor.rules?.weightSettings ?? [];
    return (
      weights.some((s) => !hasLayer(s.layerName)) ||
      ((asset.actorVersion ?? 0) === 0 &&
        actor.kind === 'island' &&
        !hasLayer(actor.terrainRules.weightLayer)) ||
      (actor.kind === 'body' && !asset.sourceBodyGuids.includes(actor.bodyGuid)) ||
      Boolean(
        actor.rules?.curves.elevationCurveGuid &&
          !asset.curves.includes(actor.rules.curves.elevationCurveGuid),
      ) ||
      Boolean(
        actor.rules?.displacement.textureGuid &&
          !asset.textures.includes(actor.rules.displacement.textureGuid),
      ) ||
      weights.some((s) =>
        Boolean(s.modulationTextureGuid && !asset.textures.includes(s.modulationTextureGuid)),
      )
    );
  };
  return !hasLayer(rules.weightRules.layer) || asset.orderedActors.some(missingActorDep)
    ? 'every body/dependency and named weight layer resolves through the frozen recipe closure'
    : undefined;
}

// ---- SimulationRecipe validation ----

const FLUID_RECIPE_KEYS =
  'kind system configurationVersion solverMode terrainMode resolution virtualFps maxStepsPerFrame gridExtentM waveFoam targets injectionLimits maxImpulses impulseNoiseGuid parameters shallowFoamEnabled foamEnabled materialGuids textureGuids';
const ADVANCED_RECIPE_KEYS =
  'kind system configurationVersion enabledFeatures shallowStageConfig substepConfig riverBakeConfig oceanPatchConfig materialGuids textureGuids';

function validateWaterSimulationRecipePayload(asset: ValidationRecord): string | undefined {
  if (
    !closedKeys(
      asset,
      asset.system === 'fluid-simulation' ? FLUID_RECIPE_KEYS : ADVANCED_RECIPE_KEYS,
    )
  )
    return 'closed SimulationRecipe schema';
  if (!guidList(asset.materialGuids) || !guidList(asset.textureGuids))
    return 'simulation material and texture GUID lists';
  if (asset.system === 'fluid-simulation')
    return validWaterFluidConfiguration(asset) && guid(asset.impulseNoiseGuid)
      ? undefined
      : 'version-1 built-in fluid settings, empty materialGuids/textureGuids and per-channel injection limits';
  if (asset.system !== 'water-advanced') return 'fluid-simulation or water-advanced';
  return (
    validateAdvancedFeatureConfiguration(asset) ??
    validateAdvancedShallowConfiguration(asset) ??
    validateAdvancedRiverBakeConfiguration(asset) ??
    validateAdvancedOceanPatchConfiguration(asset) ??
    validateDisabledAdvancedConfiguration(asset)
  );
}

function validateAdvancedFeatureConfiguration(asset: ValidationRecord): string | undefined {
  const features = asset.enabledFeatures;
  if (
    !enumOf(1, 2)(asset.configurationVersion) ||
    !Array.isArray(features) ||
    new Set(features).size !== features.length ||
    features.some(
      (f: unknown) => !enumOf('shallow', 'shallowFoam', 'riverBake', 'oceanPatch')(String(f)),
    )
  )
    return 'closed advanced-water feature list';
  return asset.configurationVersion === 2 && !features.includes('oceanPatch')
    ? 'configuration version 2 requires the OceanPatch visual FFT child'
    : undefined;
}

function validateAdvancedShallowConfiguration(asset: ValidationRecord): string | undefined {
  if (
    asset.enabledFeatures.includes('shallow') &&
    (!validAdvancedShallowStage(asset.shallowStageConfig) ||
      !validAdvancedSubsteps(asset.substepConfig))
  )
    return 'closed shallow stage and positive substep configuration';
  if (
    asset.enabledFeatures.includes('shallowFoam') &&
    (!asset.enabledFeatures.includes('shallow') ||
      asset.shallowStageConfig?.stageProfile !== 'water-body-shallow/2')
  )
    return 'shallowFoam requires the WaterBody shallow stage profile';
  return undefined;
}

function validateAdvancedRiverBakeConfiguration(asset: ValidationRecord): string | undefined {
  if (!asset.enabledFeatures.includes('riverBake')) return undefined;
  const cfg = asset.riverBakeConfig;
  if (
    !asset.enabledFeatures.includes('shallow') ||
    !riverBakeConfigSchema(cfg) ||
    cfg.bakeExtentM.some((v: number, i: number) => v !== asset.shallowStageConfig?.extentM[i]) ||
    asset.shallowStageConfig?.stageProfile !== 'river-shallow/2' ||
    (cfg.bakedGrid !== undefined &&
      !validRiverBakedGrid(cfg.bakedGrid, cfg.bakeExtentM, asset.shallowStageConfig.gridResolution))
  )
    return 'River Bake requires shallow, a River source and positive extent with a simple query polygon';
  const grid = cfg.bakedGrid;
  if (
    grid?.version === 'water-river-bake/2' &&
    ![grid.textureGuid, grid.normalTextureGuid].every((textureGuid) =>
      asset.textureGuids.some(
        (declaredGuid: string) => declaredGuid.toLowerCase() === textureGuid.toLowerCase(),
      ),
    )
  )
    return 'version-2 River Bake requires both grid and direct solver-normal textures in the recipe texture closure';
  return undefined;
}

function validateAdvancedOceanPatchConfiguration(asset: ValidationRecord): string | undefined {
  if (!asset.enabledFeatures.includes('oceanPatch')) return undefined;
  const cfg = asset.oceanPatchConfig;
  const valid =
    cfg?.algorithm === 'mode-projected-gravity/1'
      ? asset.configurationVersion === 1
        ? validDispersiveOceanV1(cfg)
        : validDispersiveOceanV2(cfg) &&
          validVisualNormalDetailFft(cfg.visualNormalDetailFft, asset.textureGuids)
      : asset.configurationVersion === 1 &&
        legacyOceanFftSchema(cfg) &&
        asset.textureGuids.includes(cfg.noiseTextureGuid);
  return valid
    ? undefined
    : 'closed OceanPatch wind, texture, positive FFT, normal format and mesh flag';
}

function validateDisabledAdvancedConfiguration(asset: ValidationRecord): string | undefined {
  if (
    !asset.enabledFeatures.includes('shallow') &&
    (asset.shallowStageConfig !== undefined || asset.substepConfig !== undefined)
  )
    return 'shallow-only stage and substep configuration';
  if (!asset.enabledFeatures.includes('riverBake') && asset.riverBakeConfig !== undefined)
    return 'riverBake-only configuration';
  if (!asset.enabledFeatures.includes('oceanPatch') && asset.oceanPatchConfig !== undefined)
    return 'oceanPatch-only configuration';
  return undefined;
}
