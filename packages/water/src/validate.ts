import {
  type Asset,
  canonicalJson,
  err,
  ok,
  type Result,
  sha256,
  WATER_BODY_DEFAULT_SHAPE_DILATION_M,
  type WaterBodyGeometrySnapshot,
  type WaterWaveSetSource,
  type WaterWaveSource,
  waterBodyReferenceLayout,
} from '@forgeax/engine-types';
import { waterQuaternionUp, waterSplineBounds } from './body-spline.js';
import type { WaterAsset, WaterBodyAsset, WaterError } from './contracts.js';
import { requireWaterValue } from './contracts.js';
import type {
  ShallowWaterSettingsInit,
  ShallowWaterSimParametersInit,
} from './fluid-simulation.js';
import { firstRingCrossing, twiceSignedRingArea } from './polygon.js';
import {
  arr,
  asRecord,
  atLeast,
  bool,
  closedRecord,
  enumOf,
  fieldsOf,
  finite,
  finiteVec,
  guid,
  hasText,
  intRange,
  isRecord,
  lit,
  nonnegative,
  nullable,
  numRange,
  opt,
  positive,
  positiveVec2,
  pow2,
  safeInt,
  u32,
  type ValidationRecord,
  vec,
} from './validation-schema.js';
import {
  diagnoseSimpleGerstnerConfig,
  generateSimpleGerstnerWaves,
  SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS,
  SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
  SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
  type SimpleGerstnerWaveGeneratorConfig,
  validSimpleGerstnerConfig,
  validWaterWaveSource,
  waterWaveAmplitudeBound,
} from './waves.js';

const optionalGuid = opt(guid);
const optionalNonnegative = opt(nonnegative);
const guidArray = arr(guid);
/**  `WaterBody (ocean)::CollisionExtents = FVector(50000.f, 50000.f, 10000.f)` cm -> 100 m (`WaterBodyOceanComponent.cpp:41`). */
const DEFAULT_OCEAN_COLLISION_HALF_HEIGHT_M = 100;
/**  `WaterMesh::TessellationFactor` bounded to MAX_WATER_MESH_TESSELLATION_FACTOR (8 -> 256x256 quads/tile). */
const WATER_MESH_MIN_TESSELLATION_FACTOR = 1;
const WATER_MESH_MAX_TESSELLATION_FACTOR = 8;
/**  `WaterMesh::LODScale` ClampMin=0.5 (`WaterMeshComponent.h:156-157`). */
const WATER_MESH_MIN_LOD_SCALE = 0.5;
/**  `WaterZone::VelocityBlurRadius` ClampMin=0, ClampMax=16 (`WaterZoneActor.h:193-194`). */
const WATER_INFO_MIN_BLUR_RADIUS = 0;
const WATER_INFO_MAX_BLUR_RADIUS = 16;

function invalidSource(
  expected: string,
  hint: string,
  detail?: unknown,
): Result<never, WaterError> {
  return err({
    code: 'invalid-source',
    expected,
    hint,
    ...(detail === undefined ? {} : { detail }),
  });
}

const COOKED_BODY_FIELDS = [
  'riverSegmentMeshGuids',
  'visibleMeshGuid',
  'waterInfoMeshGuid',
  'dilatedWaterInfoMeshGuid',
  'collisionMeshGuid',
  'waterGeometryVersion',
  'oceanCenterM',
  'geometryAuthoringWorldMatrixM',
  'geometrySnapshot',
] as const;

const BODY_REFERENCE_FIELDS = waterBodyReferenceLayout()
  .registry.map(([field]) => field)
  .filter((field) => field !== 'collision.meshGuid' && field !== 'riverSegmentMeshGuids');

const OCEAN_ONLY_FIELDS = [
  'heightOffsetM',
  'oceanExtentM',
  'oceanCenterM',
  'centerOnWaterZone',
  'savedZoneLocationWorldXZ',
] as const;

function validAuthoredPolygon(value: unknown): boolean {
  if (!Array.isArray(value) || value.length < 3) return false;
  for (let i = 0; i < value.length; i++) {
    const current = value[i];
    const next = value[(i + 1) % value.length];
    if (!finiteVec(current, 2) || !finiteVec(next, 2)) return false;
    if (current[0] === next[0] && current[1] === next[1]) return false;
  }
  const points = value as readonly (readonly [number, number])[];
  const twiceArea = twiceSignedRingArea(points);
  return (
    Number.isFinite(twiceArea) &&
    Math.abs(twiceArea) > Number.EPSILON &&
    firstRingCrossing(points) === undefined
  );
}

const validCookedRingHeader = (value: unknown): boolean =>
  Array.isArray(value) && value.length >= 3 && finiteVec(value[0], 2);

const validUnitQuaternion = (value: unknown): boolean =>
  finiteVec(value, 4) && Math.abs(Math.hypot(...value) - 1) <= 1e-5;

const splinePointSchema = closedRecord({
  ...fieldsOf(finite, 'inputKey velocityMPerSec audioIntensity'),
  ...fieldsOf(vec(3), 'positionM arriveTangentM leaveTangentM'),
  ...fieldsOf(
    opt((value) => finiteVec(value, 4) && Math.hypot(...value) > 0),
    'rotationQuat arriveRotationQuat leaveRotationQuat',
  ),
  ...fieldsOf(nonnegative, 'widthM depthM'),
  interpolationMode: opt(enumOf('linear', 'curve', 'curve-clamped', 'curve-custom-tangent')),
  up: (value) => finiteVec(value, 3) && Math.hypot(...value) > 0,
});

function validVersionedSplineQuaternion(point: ValidationRecord): boolean {
  const rotation = point.rotationQuat as readonly [number, number, number, number] | undefined;
  if (!validUnitQuaternion(rotation) || !rotation) return false;
  const upLength = Math.hypot(...point.up);
  const expectedUp = waterQuaternionUp(rotation);
  return !point.up.some(
    (component: number, axis: number) =>
      Math.abs(component / upLength - requireWaterValue(expectedUp[axis])) > 1e-5,
  );
}

function validSplinePoint(point: unknown, index: number): boolean {
  if (!splinePointSchema(point) || point.inputKey !== index) return false;
  if (
    !validVersionedSplineQuaternion(point) ||
    !opt(validUnitQuaternion)(point.arriveRotationQuat) ||
    !opt(validUnitQuaternion)(point.leaveRotationQuat)
  ) {
    return false;
  }
  return (
    (point.interpolationMode ?? 'curve') !== 'curve-custom-tangent' ||
    Boolean(point.arriveRotationQuat && point.leaveRotationQuat)
  );
}

function collisionVerticalRange(
  source: WaterBodyAsset,
  surfaceY: number,
): readonly [number, number] {
  const { collision } = source;
  if (!collision?.enabled) return [Infinity, -Infinity];
  const baseHeightM = source.baseHeightM ?? 0;
  const heightOffset = Number(collision.collisionHeightOffsetM || 0);
  if (source.type === 'lake' && collision.channelDepthM) {
    return [baseHeightM - collision.channelDepthM, baseHeightM + heightOffset];
  }
  if (source.type === 'ocean') {
    const halfHeightM = collision.collisionHalfHeightM ?? DEFAULT_OCEAN_COLLISION_HALF_HEIGHT_M;
    if (halfHeightM > 0 && 2 * halfHeightM + heightOffset > 0) {
      return [surfaceY - 2 * halfHeightM, surfaceY + heightOffset];
    }
  }
  return [Infinity, -Infinity];
}

export function waterQueryVolume(
  source: WaterBodyAsset,
): Omit<WaterBodyGeometrySnapshot['queryVolume'], 'digest'> {
  const baseHeightM = source.baseHeightM ?? 0;
  const surfaceY =
    baseHeightM + (source.type === 'ocean' ? Math.max(0, Number(source.heightOffsetM || 0)) : 0);
  let waveMinY = surfaceY;
  let waveMaxY = surfaceY;
  if (source.type === 'river' && source.spline) {
    const splineBounds = waterSplineBounds(source.spline);
    waveMinY = splineBounds.minFloorYM;
    waveMaxY = splineBounds.maxM[1];
  }
  const [collisionMinY, collisionMaxY] = collisionVerticalRange(source, surfaceY);
  const underwaterDepth = Number(source.underwaterSettings?.maxDepthM || 0);
  const maxWaveHeightOffsetM = Math.max(0, source.maxWaveHeightOffsetM ?? 0);
  const minimumYM = Math.min(
    waveMinY - Math.max(maxWaveHeightOffsetM, underwaterDepth),
    collisionMinY,
  );
  const maximumYM = Math.max(waveMaxY + maxWaveHeightOffsetM, collisionMaxY);
  return minimumYM < maximumYM
    ? { version: 1, minimumYM, maximumYM }
    : { version: 1, minimumYM: minimumYM - 5e-5, maximumYM: maximumYM + 5e-5 };
}

// Lightweight structural and bounds validation for Pack-cooked geometry snapshots (avoids O(V+I) rescans).
const cookedBoundaryHeaderFields = {
  outer: validCookedRingHeader,
  holes: arr(validCookedRingHeader),
};

const geometrySnapshotSchema = closedRecord({
  queryFootprint: closedRecord({
    version: lit(1),
    digest: hasText,
    ...cookedBoundaryHeaderFields,
  }),
  queryVolume: closedRecord(
    { version: lit(1), digest: hasText, ...fieldsOf(finite, 'minimumYM maximumYM') },
    (volume) => volume.minimumYM < volume.maximumYM,
  ),
  waterMeshFootprint: opt(
    closedRecord({ version: lit(1), digest: hasText, rings: arr(validCookedRingHeader, 1) }),
  ),
  collisionDescriptor: nullable(
    closedRecord(
      {
        version: lit(1),
        digest: hasText,
        footprint: closedRecord(cookedBoundaryHeaderFields),
        ...fieldsOf(finite, 'minimumYM maximumYM'),
        box: opt(
          closedRecord({
            centerM: vec(3),
            halfExtentsM: vec(3, positive),
          }),
        ),
        ...fieldsOf(
          opt((value) => Array.isArray(value) && value.length >= 1),
          'riverSegmentConvexes riverSegmentConvexTopCapVertexIndices',
        ),
        customMesh: opt(
          closedRecord({
            meshGuid: guid,
            vertices: (value) =>
              Array.isArray(value) && value.length >= 9 && value.length % 3 === 0,
            indices: (value) => Array.isArray(value) && value.length >= 3 && value.length % 3 === 0,
          }),
        ),
      },
      (descriptor) =>
        descriptor.minimumYM <= descriptor.maximumYM &&
        (descriptor.minimumYM !== descriptor.maximumYM || descriptor.customMesh !== undefined) &&
        (descriptor.riverSegmentConvexTopCapVertexIndices === undefined ||
          (!Object.hasOwn(descriptor, 'customMesh') && Boolean(descriptor.riverSegmentConvexes))),
    ),
  ),
});

function validGeometrySnapshot(asset: ValidationRecord): boolean {
  const snapshot = asset.geometrySnapshot;
  if (snapshot === undefined) return true;
  const expectsCustomFootprint = asset.type === 'custom' && asset.flags.affectsWaterMesh === true;
  if (
    !geometrySnapshotSchema(snapshot) ||
    expectsCustomFootprint !== (snapshot.waterMeshFootprint !== undefined)
  ) {
    return false;
  }
  return snapshot.collisionDescriptor === null
    ? !asset.collision.enabled
    : Boolean(asset.collision.enabled);
}

const ALLOWED_COLLISION_TYPES: Readonly<Record<string, readonly string[]>> = {
  river: ['none', 'river-prism'],
  lake: ['none', 'polygon'],
  ocean: ['none', 'box'],
  custom: ['none', 'polygon', 'custom-mesh'],
};

function validBodyCollisionKind(bodyType: string, collision: ValidationRecord): boolean {
  if (!ALLOWED_COLLISION_TYPES[bodyType]?.includes(collision.type)) return false;
  if (collision.type === 'none') return !collision.enabled;
  if (collision.type === 'custom-mesh') {
    return collision.points === undefined && (!collision.enabled || guid(collision.meshGuid));
  }
  if (collision.type === 'polygon' && bodyType === 'custom') {
    return validAuthoredPolygon(collision.points);
  }
  return collision.points === undefined;
}

function validBodyCollisionExtents(bodyType: string, collision: ValidationRecord): boolean {
  if (bodyType !== 'lake' && collision.channelDepthM !== undefined) return false;
  if (
    bodyType !== 'ocean' &&
    (collision.collisionHalfHeightM !== undefined || collision.collisionHalfExtentsM !== undefined)
  ) {
    return false;
  }
  if (!collision.enabled) return true;
  const heightOffset = Number(collision.collisionHeightOffsetM || 0);
  if (bodyType === 'lake') {
    return collision.channelDepthM !== undefined && collision.channelDepthM + heightOffset > 0;
  }
  if (bodyType === 'ocean') {
    const halfHeightM = collision.collisionHalfHeightM ?? DEFAULT_OCEAN_COLLISION_HALF_HEIGHT_M;
    return 2 * halfHeightM + heightOffset > 0;
  }
  return true;
}

function validBodyProducts(asset: ValidationRecord): boolean {
  const segments = asset.riverSegmentMeshGuids as readonly string[] | undefined;
  if (
    segments !== undefined &&
    (asset.type !== 'river' ||
      asset.renderOptions?.visible === false ||
      segments.length !== asset.spline.points.length - 1 ||
      new Set(segments).size !== segments.length)
  ) {
    return false;
  }
  if (asset.type === 'custom') {
    if (asset.flags.affectsWaterMesh && !guid(asset.customMeshOverrideGuid)) return false;
    if (asset.dilatedWaterInfoMeshGuid !== undefined) return false;
  }
  if (asset.waterGeometryVersion !== 2 || !asset.flags.affectsWaterInfo) return true;
  const dilationM = Number(asset.shapeDilationM ?? WATER_BODY_DEFAULT_SHAPE_DILATION_M);
  return (
    guid(asset.waterInfoMeshGuid) &&
    (asset.type === 'custom' || dilationM <= 0 || guid(asset.dilatedWaterInfoMeshGuid))
  );
}

const bodyRecordSchema = closedRecord({
  ...Object.fromEntries(
    BODY_REFERENCE_FIELDS.map((field) => [
      field,
      field === 'surfaceMaterialGuid' ? guid : optionalGuid,
    ]),
  ),
  ...fieldsOf(
    optionalNonnegative,
    'fixedWaterDepthM targetWaveMaskDepthM channelDepthM shapeDilationM',
  ),
  maxWaveHeightOffsetM: opt(finite),
  kind: lit('water-body'),
  type: enumOf('river', 'lake', 'ocean', 'custom'),
  spline: closedRecord({
    closed: bool,
    points: arr(isRecord),
    interpolationVersion: opt(lit('water-spline/2')),
    metadataDefaults: opt(
      closedRecord({
        ...fieldsOf(nonnegative, 'widthM depthM'),
        ...fieldsOf(finite, 'velocityMPerSec audioIntensity'),
      }),
    ),
  }),
  baseHeightM: finite,
  overlapPriority: intRange(-8192, 8191),
  flags: closedRecord(fieldsOf(bool, 'affectsWaterInfo affectsWaterMesh affectsLandscape')),
  collision: closedRecord({
    ...fieldsOf(opt(positive), 'channelDepthM collisionHalfHeightM'),
    collisionGroups: opt(u32),
    type: enumOf('none', 'river-prism', 'polygon', 'box', 'custom-mesh'),
    enabled: bool,
    points: opt(arr(vec(2))),
    meshGuid: optionalGuid,
    collisionHalfExtentsM: opt(positiveVec2),
    collisionHeightOffsetM: opt(finite),
  }),
  queryFootprint: validAuthoredPolygon,
  holes: opt(arr(validAuthoredPolygon)),
  oceanExtentM: opt(positiveVec2),
  centerOnWaterZone: opt(bool),
  savedZoneLocationWorldXZ: opt(vec(2)),
  heightOffsetM: optionalNonnegative,
  customMeshOverrideGuid: optionalGuid,
  underwaterSettings: opt(
    closedRecord({
      enabled: opt(bool),
      priority: opt(finite),
      blendRadiusM: optionalNonnegative,
      blendWeight: opt(numRange(0, 1)),
      maxDepthM: optionalNonnegative,
    }),
  ),
  geometryCook: opt(closedRecord(fieldsOf(positive, 'splineToleranceM collisionToleranceM'))),
  renderOptions: opt(closedRecord(fieldsOf(opt(bool), 'castShadow receiveShadow visible'))),
  waveBounds: opt(
    closedRecord(
      { ...fieldsOf(finite, 'minimumM maximumM'), edgeBlendWidthM: nonnegative },
      (bounds) => bounds.minimumM <= bounds.maximumM,
    ),
  ),
  riverSegmentMeshGuids: opt(guidArray),
  waterGeometryVersion: opt(lit(2)),
  oceanCenterM: opt(vec(2)),
  geometryAuthoringWorldMatrixM: opt(vec(16)),
  geometrySnapshot: opt(isRecord),
});

function validBodyTypeRules(asset: ValidationRecord): boolean {
  const { type, spline } = asset;
  const pointCount = spline.points.length;
  const topologyValid =
    type === 'river' || type === 'custom'
      ? !spline.closed && pointCount >= 2
      : type === 'ocean'
        ? Boolean(spline.closed) && (pointCount === 0 || pointCount >= 3)
        : Boolean(spline.closed) && pointCount >= 3;
  if (!topologyValid) return false;
  if (type === 'ocean') {
    return asset.holes === undefined && asset.customMeshOverrideGuid === undefined;
  }
  return (
    !OCEAN_ONLY_FIELDS.some((key) => asset[key] !== undefined) &&
    asset.holes === undefined &&
    (type === 'custom' || asset.customMeshOverrideGuid === undefined)
  );
}

function validateWaterBodyPayload(asset: ValidationRecord): string | undefined {
  if (asset.holes !== undefined) {
    return 'WaterBody without input holes (Lake bodies do not support input holes; use a closed Ocean spline or WaterExclusionVolume for cutouts)';
  }
  if (!bodyRecordSchema(asset) || !validBodyTypeRules(asset)) {
    return 'closed WaterBody schema and type constraints';
  }
  if (
    !asset.spline.points.every((point: unknown, index: number) => validSplinePoint(point, index))
  ) {
    return 'valid WaterBody spline points';
  }
  if (
    !validBodyCollisionKind(asset.type, asset.collision) ||
    !validBodyCollisionExtents(asset.type, asset.collision)
  ) {
    return 'valid WaterBody collision';
  }
  if (
    asset.type === 'custom' &&
    asset.flags.affectsWaterInfo &&
    !guid(asset.customMeshOverrideGuid)
  ) {
    return 'Custom WaterInfo participation requires customMeshOverrideGuid';
  }
  return validBodyProducts(asset) && validGeometrySnapshot(asset)
    ? undefined
    : 'valid WaterBody geometry products and snapshot';
}

const zoneExtentSchema = closedRecord(fieldsOf(positive, 'spanXM spanZM'));
const waterZoneSchema = closedRecord({
  ...fieldsOf(optionalGuid, 'farMaterialGuid farOwnerBodyGuid'),
  ...fieldsOf(opt(finite), 'farWaterLevelM priority'),
  kind: lit('water-zone'),
  extentM: zoneExtentSchema,
  tileSizeM: positive,
  tessellationFactor: intRange(
    WATER_MESH_MIN_TESSELLATION_FACTOR,
    WATER_MESH_MAX_TESSELLATION_FACTOR,
  ),
  lodScale: atLeast(WATER_MESH_MIN_LOD_SCALE),
  waterInfo: closedRecord({
    resolution: closedRecord(fieldsOf(intRange(1, Number.MAX_SAFE_INTEGER), 'widthPx heightPx')),
    format: enumOf('rgba16f', 'rgba32f'),
    blurRadius: intRange(WATER_INFO_MIN_BLUR_RADIUS, WATER_INFO_MAX_BLUR_RADIUS),
    localTessellation: bool,
    localExtentM: opt(vec(3, positive)),
  }),
  farExtentM: opt(zoneExtentSchema),
});

const WATER_ZONE_ALLOWED_KEYS = new Set([
  'kind',
  'extentM',
  'tileSizeM',
  'tessellationFactor',
  'lodScale',
  'waterInfo',
  'farExtentM',
  'farMaterialGuid',
  'farOwnerBodyGuid',
  'farWaterLevelM',
  'priority',
]);

const WATER_INFO_ALLOWED_KEYS = new Set([
  'resolution',
  'format',
  'blurRadius',
  'localTessellation',
  'localExtentM',
]);

function diagnoseWaterInfoPayload(wi: unknown): string | undefined {
  if (typeof wi !== 'object' || wi === null || Array.isArray(wi)) {
    return 'WaterZone.waterInfo object';
  }
  const wiRec = wi as ValidationRecord;
  for (const key of Object.keys(wiRec)) {
    if (!WATER_INFO_ALLOWED_KEYS.has(key)) return `unexpected WaterZone.waterInfo key "${key}"`;
  }
  if (
    !closedRecord(fieldsOf(intRange(1, Number.MAX_SAFE_INTEGER), 'widthPx heightPx'))(
      wiRec.resolution,
    )
  ) {
    return 'WaterZone.waterInfo.resolution ({ widthPx >= 1, heightPx >= 1 } integers)';
  }
  if (!enumOf('rgba16f', 'rgba32f')(wiRec.format)) {
    return "WaterZone.waterInfo.format ('rgba16f' | 'rgba32f')";
  }
  if (!intRange(WATER_INFO_MIN_BLUR_RADIUS, WATER_INFO_MAX_BLUR_RADIUS)(wiRec.blurRadius)) {
    return `WaterZone.waterInfo.blurRadius (integer in [${WATER_INFO_MIN_BLUR_RADIUS}, ${WATER_INFO_MAX_BLUR_RADIUS}])`;
  }
  if (!bool(wiRec.localTessellation)) return 'WaterZone.waterInfo.localTessellation (boolean)';
  if (!opt(vec(3, positive))(wiRec.localExtentM)) {
    return 'WaterZone.waterInfo.localExtentM ([x > 0, y > 0, z > 0])';
  }
  return undefined;
}

function diagnoseWaterZonePayload(asset: ValidationRecord): string {
  for (const key of Object.keys(asset)) {
    if (!WATER_ZONE_ALLOWED_KEYS.has(key)) return `unexpected WaterZone key "${key}"`;
  }
  if (!zoneExtentSchema(asset.extentM)) return 'WaterZone.extentM ({ spanXM > 0, spanZM > 0 })';
  if (!positive(asset.tileSizeM)) return 'WaterZone.tileSizeM (> 0)';
  if (
    !intRange(
      WATER_MESH_MIN_TESSELLATION_FACTOR,
      WATER_MESH_MAX_TESSELLATION_FACTOR,
    )(asset.tessellationFactor)
  ) {
    return `WaterZone.tessellationFactor (integer in [${WATER_MESH_MIN_TESSELLATION_FACTOR}, ${WATER_MESH_MAX_TESSELLATION_FACTOR}])`;
  }
  if (!atLeast(WATER_MESH_MIN_LOD_SCALE)(asset.lodScale)) {
    return `WaterZone.lodScale (>= ${WATER_MESH_MIN_LOD_SCALE})`;
  }
  const wiIssue = diagnoseWaterInfoPayload(asset.waterInfo);
  if (wiIssue !== undefined) return wiIssue;
  if (!opt(zoneExtentSchema)(asset.farExtentM)) {
    return 'WaterZone.farExtentM ({ spanXM > 0, spanZM > 0 })';
  }
  if (!optionalGuid(asset.farMaterialGuid)) return 'WaterZone.farMaterialGuid (valid GUID)';
  if (!optionalGuid(asset.farOwnerBodyGuid)) return 'WaterZone.farOwnerBodyGuid (valid GUID)';
  if (!opt(finite)(asset.farWaterLevelM)) return 'WaterZone.farWaterLevelM (finite number)';
  if (!opt(finite)(asset.priority)) return 'WaterZone.priority (finite number)';
  return 'closed WaterZone schema';
}

function validateWaterZonePayload(asset: ValidationRecord): string | undefined {
  return waterZoneSchema(asset) ? undefined : diagnoseWaterZonePayload(asset);
}

const waveSchema = closedRecord(
  {
    directionXZ: vec(2),
    wavelengthM: positive,
    amplitudeM: nonnegative,
    steepness: finite,
  },
  (wave) => Math.hypot(wave.directionXZ[0], wave.directionXZ[1]) > 0,
);

const waveSetCommonFields = {
  kind: lit('water-wave-set'),
  maxWaveHeightM: nonnegative,
  timeSource: enumOf('fixed-step', 'scene-clock'),
};

const WAVE_SET_ALLOWED_KEYS = new Set(['kind', 'maxWaveHeightM', 'timeSource', 'waveSource']);
const PREDEFINED_WAVE_SOURCE_KEYS = new Set(['kind', 'waves']);
const GENERATED_WAVE_SOURCE_KEYS = new Set([
  'kind',
  'seed',
  'generatorId',
  'generatorVersion',
  'generatorConfig',
]);
const WAVE_ENTRY_KEYS = new Set(['directionXZ', 'wavelengthM', 'amplitudeM', 'steepness']);

function firstUnknownKey(
  record: ValidationRecord,
  allowed: ReadonlySet<string>,
): string | undefined {
  for (const key in record) {
    if (Object.hasOwn(record, key) && !allowed.has(key)) return key;
  }
  return undefined;
}

function validatePredefinedWaveEntry(entry: unknown, index: number): string | undefined {
  const wave = asRecord(entry);
  const prefix = `waveSource.waves[${index}]`;
  if (!wave) return `${prefix} must be an object`;
  const unknown = firstUnknownKey(wave, WAVE_ENTRY_KEYS);
  if (unknown !== undefined) return `${prefix}.${unknown} is not a supported wave key`;
  const dir = wave.directionXZ;
  if (!finiteVec(dir, 2) || Math.hypot(dir[0] ?? 0, dir[1] ?? 0) <= 0) {
    return `${prefix}.directionXZ must be a non-zero finite [x, z] vector`;
  }
  if (!positive(wave.wavelengthM)) {
    return `${prefix}.wavelengthM must be a finite number > 0 (got ${String(wave.wavelengthM)})`;
  }
  if (!nonnegative(wave.amplitudeM)) {
    return `${prefix}.amplitudeM must be a finite number >= 0 (got ${String(wave.amplitudeM)})`;
  }
  if (!finite(wave.steepness)) {
    return `${prefix}.steepness must be a finite number (got ${String(wave.steepness)})`;
  }
  return undefined;
}

function validatePredefinedWaveSource(ws: ValidationRecord): string | undefined {
  const unknown = firstUnknownKey(ws, PREDEFINED_WAVE_SOURCE_KEYS);
  if (unknown !== undefined)
    return `waveSource.${unknown} is not allowed for predefined waveSource`;
  if (!Array.isArray(ws.waves)) return 'waveSource.waves must be an array';
  for (let i = 0; i < ws.waves.length; i++) {
    const issue = validatePredefinedWaveEntry(ws.waves[i], i);
    if (issue !== undefined) return issue;
  }
  return undefined;
}

function validateCustomGeneratedWaveSource(ws: ValidationRecord): string | undefined {
  if (!hasText(ws.generatorVersion)) {
    return 'waveSource.generatorVersion must be a non-empty string for custom wave generators';
  }
  if (ws.kind !== 'generated') {
    return "waveSource.kind must be 'generated' for custom wave generators";
  }
  if (!safeInt(Number.MIN_SAFE_INTEGER)(ws.seed)) {
    return `waveSource.seed must be a safe integer for custom wave generators (got ${String(ws.seed)})`;
  }
  if (!isRecord(ws.generatorConfig)) {
    return 'waveSource.generatorConfig must be an object for custom wave generators';
  }
  for (const [key, val] of Object.entries(ws.generatorConfig)) {
    if (!bool(val) && !finite(val)) {
      return `waveSource.generatorConfig.${key} must be a finite number or boolean`;
    }
  }
  return undefined;
}

function validateGeneratedWaveSource(ws: ValidationRecord): string | undefined {
  const unknown = firstUnknownKey(ws, GENERATED_WAVE_SOURCE_KEYS);
  if (unknown !== undefined)
    return `waveSource.${unknown} is not a supported generated waveSource key`;
  if (ws.kind !== undefined && ws.kind !== 'generated') {
    return `waveSource.kind must be 'generated' or 'predefined' (got ${String(ws.kind)})`;
  }
  if (ws.seed !== undefined && !safeInt(Number.MIN_SAFE_INTEGER)(ws.seed)) {
    return `waveSource.seed must be a safe integer (got ${String(ws.seed)})`;
  }
  if (ws.generatorId !== undefined && !hasText(ws.generatorId)) {
    return 'waveSource.generatorId must be a non-empty string';
  }
  if (ws.generatorVersion !== undefined && !hasText(ws.generatorVersion)) {
    return 'waveSource.generatorVersion must be a non-empty string';
  }
  const genId = ws.generatorId;
  if (genId === undefined || genId === SIMPLE_GERSTNER_WAVE_GENERATOR_ID) {
    return ws.generatorConfig === undefined
      ? undefined
      : diagnoseSimpleGerstnerConfig(ws.generatorConfig);
  }
  return validateCustomGeneratedWaveSource(ws);
}

function validateWaveSetPayload(asset: ValidationRecord): string | undefined {
  const unknown = firstUnknownKey(asset, WAVE_SET_ALLOWED_KEYS);
  if (unknown !== undefined) return `WaveSet.${unknown} is not a supported WaveSet key`;
  if (!nonnegative(asset.maxWaveHeightM)) {
    return `WaveSet.maxWaveHeightM must be a non-negative finite number (got ${String(asset.maxWaveHeightM)})`;
  }
  if (asset.timeSource !== 'fixed-step' && asset.timeSource !== 'scene-clock') {
    return `WaveSet.timeSource must be 'fixed-step' or 'scene-clock' (got ${String(asset.timeSource)})`;
  }
  const ws = asRecord(asset.waveSource);
  if (!ws) return 'WaveSet.waveSource must be an object';
  return ws.kind === 'predefined'
    ? validatePredefinedWaveSource(ws)
    : validateGeneratedWaveSource(ws);
}

const cookedWaveSetSchema = closedRecord(
  {
    ...waveSetCommonFields,
    ...fieldsOf(opt(hasText), 'generatorId generatorVersion'),
    sourceMode: enumOf('generated', 'predefined'),
    sourceSeed: opt(safeInt(Number.MIN_SAFE_INTEGER)),
    generatorConfig: opt(isRecord),
    inputDigest: hasText,
    waves: arr(waveSchema),
  },
  (waveSet) =>
    waveSet.sourceMode !== 'generated' ||
    (waveSet.generatorId !== undefined &&
      waveSet.generatorId !== SIMPLE_GERSTNER_WAVE_GENERATOR_ID) ||
    waveSet.generatorConfig === undefined ||
    validSimpleGerstnerConfig(waveSet.generatorConfig),
);

const shallowWaterSimParametersSchema = closedRecord({
  worldGridSizeM: opt(positive),
  resolutionMaxAxis: opt(safeInt(1)),
});

const shallowWaterSettingsSchema = closedRecord({
  defaultShallowWaterSimulation: opt(nullable(closedRecord({ id: hasText }))),
  defaultShallowWaterCollisionNdc: opt(nullable(isRecord)),
  defaultOceanPatchSystem: opt(nullable(closedRecord({ id: hasText }))),
  shallowWaterSimParameters: opt(shallowWaterSimParametersSchema),
  waterMpc: opt(nullable(isRecord)),
  ...fieldsOf(
    opt(hasText),
    'gridCenterMpcName worldGridSizeMpcName resolutionMaxAxisMpcName normalRtMaterialName velocityRtMaterialName normalRtName velocityRtName',
  ),
  ...fieldsOf(opt(bool), 'useDefaultShallowWaterSubsystem outputVelocity visualizeActivePawn'),
  ...fieldsOf(opt(safeInt(0)), 'maxActivePawnNum maxImpulseForceNum'),
  physicsAssetProxiesDataAsset: opt(nullable(isRecord)),
});

export function validShallowWaterSimParameters(
  value: unknown,
): value is ShallowWaterSimParametersInit {
  return shallowWaterSimParametersSchema(value);
}

export function validShallowWaterSettings(value: unknown): value is ShallowWaterSettingsInit {
  return shallowWaterSettingsSchema(value);
}

const spectrumFftSchema = closedRecord({
  ...fieldsOf(finite, 'windAngleDegrees windSpeedMPerSec slosh chopHack'),
  ...fieldsOf(positive, 'domainLengthM normalDomainSizeM gravityMPerSec2 timeScale'),
  algorithm: lit('ocean-spectrum-fft/2'),
  noiseTextureGuid: guid,
  fftResolution: pow2(8, 1024),
  phillipsAmplitude: nonnegative,
  windAlignment: intRange(0, 20),
  twiddle: lit('positive'),
  normalization: lit('none'),
  normalRtFormat: enumOf('rgba16float', 'rgba32float'),
  gridMesh: nullable(closedRecord({ extentM: positiveVec2 })),
});

const advancedRecipeSchema = closedRecord(
  {
    ...fieldsOf(guidArray, 'materialGuids textureGuids'),
    kind: lit('water-simulation-recipe'),
    system: lit('water-advanced'),
    configurationVersion: lit(1),
    enabledFeatures: arr(enumOf('riverBake', 'oceanPatch')),
    riverBakeConfig: opt(
      closedRecord({
        sourceBodyGuid: guid,
        outputSourceKey: hasText,
        bakeExtentM: positiveVec2,
        queryFootprint: validAuthoredPolygon,
        bakedGrid: opt(isRecord),
      }),
    ),
    oceanPatchConfig: opt(spectrumFftSchema),
  },
  (asset) => {
    const features = asset.enabledFeatures as readonly string[];
    const textureGuids = asset.textureGuids as readonly string[];
    if (
      new Set(features).size !== features.length ||
      features.includes('oceanPatch') !== (asset.oceanPatchConfig !== undefined) ||
      features.includes('riverBake') !== (asset.riverBakeConfig !== undefined)
    ) {
      return false;
    }
    if (asset.oceanPatchConfig && !textureGuids.includes(asset.oceanPatchConfig.noiseTextureGuid)) {
      return false;
    }
    const grid = asset.riverBakeConfig?.bakedGrid as
      | { readonly textureGuid?: string; readonly normalTextureGuid?: string }
      | undefined;
    return (
      !grid ||
      (typeof grid.textureGuid === 'string' &&
        typeof grid.normalTextureGuid === 'string' &&
        [grid.textureGuid, grid.normalTextureGuid].every((id) =>
          textureGuids.some((declared) => declared.toLowerCase() === id.toLowerCase()),
        ))
    );
  },
);

export type WaterWaveGeneratorInput = Exclude<
  NonNullable<WaterWaveSetSource['waveSource']>,
  { readonly kind: 'predefined' }
>;
export type WaterWaveGenerator = (
  source: WaterWaveGeneratorInput,
) => Result<readonly WaterWaveSource[], WaterError>;
export {
  generateSimpleGerstnerWaves,
  SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS,
  SIMPLE_GERSTNER_WAVE_GENERATOR_ID,
  SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION,
  type SimpleGerstnerWaveGeneratorConfig,
  validSimpleGerstnerConfig,
};

type CookedWaterAsset = Extract<Asset, { kind: `water-${string}` }>;

export function validateWaterAsset(value: unknown): Result<WaterAsset, WaterError> {
  const asset = asRecord(value);
  if (!asset) return invalidSource('a water asset object', 'repair the water asset payload');
  let issue: string | undefined;
  if (asset.kind === 'water-body') {
    issue = validateWaterBodyPayload(asset);
  } else if (asset.kind === 'water-zone') {
    issue = validateWaterZonePayload(asset);
  } else if (asset.kind === 'water-wave-set') {
    issue = validateWaveSetPayload(asset);
  } else if (asset.kind === 'water-simulation-recipe') {
    issue = advancedRecipeSchema(asset) ? undefined : 'valid water-advanced recipe';
  } else {
    issue = 'one of the four water asset kinds';
  }
  return issue === undefined
    ? ok(value as WaterAsset)
    : invalidSource(issue, 'repair the water asset payload before publishing it');
}

export function validateWaterRuntimeBody(value: unknown): Result<WaterBodyAsset, WaterError> {
  const checked = validateWaterAsset(value);
  if (!checked.ok || checked.value.kind !== 'water-body') {
    return invalidSource(
      'valid m/Y-up WaterBody payload',
      'publish a WaterBody in the ForgeAX Pack coordinate convention',
    );
  }
  const body = checked.value as WaterBodyAsset;
  return body.geometrySnapshot &&
    (!body.collision.enabled || Boolean(body.geometrySnapshot.collisionDescriptor))
    ? ok(body)
    : invalidSource(
        'Pack-cooked WaterBody with query and enabled collision descriptors',
        'cook this body through buildWaterPackOutputs',
      );
}

export function validateWaterRuntimeAsset(value: unknown): Result<CookedWaterAsset, WaterError> {
  if (asRecord(value)?.kind === 'water-wave-set') {
    return cookedWaveSetSchema(value)
      ? ok(value as CookedWaterAsset)
      : invalidSource(
          'cooked WaveSet payload with resolved waves',
          'cook authored waveSource data',
        );
  }
  const checked = validateWaterAsset(value);
  return checked.ok ? ok(checked.value as CookedWaterAsset) : checked;
}

export function resolveWaterWaveSetWaves(
  waveSource: WaterWaveSetSource['waveSource'],
  generateWaves?: WaterWaveGenerator,
): Result<readonly WaterWaveSource[], WaterError> {
  if (!waveSource) {
    return invalidSource('valid wave source', 'provide waveSource');
  }
  let waves: readonly WaterWaveSource[];
  if (waveSource.kind !== 'predefined') {
    const isBuiltIn =
      waveSource.generatorId === SIMPLE_GERSTNER_WAVE_GENERATOR_ID &&
      waveSource.generatorVersion === SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION;
    const generator = isBuiltIn ? generateSimpleGerstnerWaves : generateWaves;
    if (!generator) {
      return invalidSource(
        `registered deterministic generator ${waveSource.generatorId ?? 'unknown'}`,
        'install the matching generator',
      );
    }
    const generated = generator(waveSource);
    if (!generated.ok) return generated;
    waves = generated.value;
  } else {
    waves = waveSource.waves;
  }
  if (!Array.isArray(waves) || !waves.every(validWaterWaveSource)) {
    return invalidSource('valid wave list', 'repair wave list');
  }
  return ok(waves);
}

function cookWaveSetAsset(
  asset: WaterWaveSetSource,
  generateWaves?: WaterWaveGenerator,
): Result<CookedWaterAsset, WaterError> {
  const { waveSource } = asset;
  if (!waveSource) {
    return invalidSource('valid wave source', 'provide waveSource');
  }
  const resolvedWaves = resolveWaterWaveSetWaves(waveSource, generateWaves);
  if (!resolvedWaves.ok) return resolvedWaves;
  const waves = resolvedWaves.value;
  const amplitudeBoundM = waterWaveAmplitudeBound(waves);
  const maxWaveHeightM = asset.maxWaveHeightM ?? amplitudeBoundM;
  if (maxWaveHeightM < amplitudeBoundM) {
    return invalidSource(
      'maxWaveHeightM at least WaveSet amplitude sum',
      'increase maxWaveHeightM',
      { amplitudeBoundM },
    );
  }
  const sourceMode = waveSource.kind === 'predefined' ? 'predefined' : 'generated';
  return ok(
    Object.freeze({
      kind: 'water-wave-set',
      sourceMode,
      ...(waveSource.kind !== 'predefined'
        ? {
            sourceSeed: waveSource.seed ?? 0,
            ...(waveSource.generatorId !== undefined
              ? { generatorId: waveSource.generatorId }
              : {}),
            ...(waveSource.generatorVersion !== undefined
              ? { generatorVersion: waveSource.generatorVersion }
              : {}),
            ...(waveSource.generatorConfig !== undefined
              ? { generatorConfig: waveSource.generatorConfig }
              : {}),
          }
        : {}),
      inputDigest: sha256(canonicalJson(waveSource)),
      waves,
      maxWaveHeightM,
      timeSource: asset.timeSource ?? 'scene-clock',
    }),
  );
}

export function normalizeWaveSetInput(
  raw: WaterWaveSetSource,
  generateWaves?: WaterWaveGenerator,
): Result<WaterWaveSetSource, WaterError> {
  const { waveSource: ws, maxWaveHeightM: rawMax, timeSource = 'scene-clock', ...rest } = raw;
  if (ws !== undefined && !isRecord(ws)) {
    return invalidSource('valid wave source', 'provide waveSource');
  }
  let waveSource: NonNullable<WaterWaveSetSource['waveSource']>;
  if (ws?.kind === 'predefined') {
    waveSource = Object.freeze({ ...ws });
  } else {
    const generatorId = ws?.generatorId ?? SIMPLE_GERSTNER_WAVE_GENERATOR_ID;
    const generatorVersion = ws?.generatorVersion ?? SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION;
    const isSimple =
      generatorId === SIMPLE_GERSTNER_WAVE_GENERATOR_ID &&
      generatorVersion === SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION;
    const baseConfig = isSimple ? SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS : {};
    const rawCfg = ws?.generatorConfig;
    if (rawCfg !== undefined && !isRecord(rawCfg)) {
      return invalidSource('valid generatorConfig object', 'provide generatorConfig record');
    }
    const generatorConfig = Object.freeze({ ...baseConfig, ...rawCfg }) as Readonly<
      Record<string, number | boolean>
    >;
    const seed = ws?.seed ?? 0;
    waveSource = Object.freeze({
      ...ws,
      kind: 'generated' as const,
      seed,
      generatorId,
      generatorVersion,
      generatorConfig,
    });
  }
  let maxWaveHeightM = rawMax;
  if (maxWaveHeightM === undefined) {
    const wavesRes = resolveWaterWaveSetWaves(waveSource, generateWaves);
    if (!wavesRes.ok) return wavesRes;
    maxWaveHeightM = waterWaveAmplitudeBound(wavesRes.value);
  }
  return ok(
    Object.freeze({
      ...rest,
      kind: 'water-wave-set' as const,
      waveSource,
      maxWaveHeightM,
      timeSource,
    }),
  );
}

export function cookWaterAsset(
  source: unknown,
  options: { readonly generateWaves?: WaterWaveGenerator } = {},
): Result<CookedWaterAsset, WaterError> {
  let candidate: unknown = source;
  const rawRecord = asRecord(source);
  if (rawRecord?.kind === 'water-wave-set' && !Array.isArray(source)) {
    const normalized = normalizeWaveSetInput(source as WaterWaveSetSource, options.generateWaves);
    if (!normalized.ok) return normalized;
    candidate = normalized.value;
  }
  const checked = validateWaterAsset(candidate);
  if (!checked.ok) return checked;
  const asset = checked.value;
  if (
    asset.kind === 'water-body' &&
    COOKED_BODY_FIELDS.some((field) => Object.hasOwn(asset, field))
  ) {
    return invalidSource(
      'WaterBody source without Pack-owned derived geometry fields',
      'remove derived geometry fields',
    );
  }
  return asset.kind === 'water-wave-set'
    ? cookWaveSetAsset(asset, options.generateWaves)
    : ok(Object.freeze({ ...asset }) as CookedWaterAsset);
}
