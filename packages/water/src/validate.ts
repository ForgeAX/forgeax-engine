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
import type { WaterAsset, WaterBodyAsset, WaterBodySourceAsset, WaterError } from './contracts.js';
import { MAX_WATER_MESH_TESSELLATION_FACTOR, requireWaterValue } from './contracts.js';
import { validWaterFluidConfiguration } from './fluid-simulation.js';
import { firstRingCrossing, twiceSignedRingArea } from './polygon.js';
import {
  arr,
  asRecord,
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
import { validWaterWaveSource, waterWaveAmplitudeBound } from './waves.js';

const optionalGuid = opt(guid);
const optionalNonnegative = opt(nonnegative);
const guidArray = arr(guid);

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
  ...fieldsOf(finite, 'inputKey rollAngle velocityMPerSec audioIntensity'),
  ...fieldsOf(vec(3), 'positionM arriveTangentM leaveTangentM'),
  ...fieldsOf(
    opt((value) => finiteVec(value, 4) && Math.hypot(...value) > 0),
    'rotationQuat arriveRotationQuat leaveRotationQuat',
  ),
  ...fieldsOf(nonnegative, 'widthM depthM'),
  interpolationMode: opt(enumOf('linear', 'curve', 'curve-clamped', 'curve-custom-tangent')),
  up: (value) => finiteVec(value, 3) && Math.hypot(...value) > 0,
  angleUnit: lit('degrees'),
});

function validVersionedSplineQuaternion(point: ValidationRecord): boolean {
  const rotation = point.rotationQuat as readonly [number, number, number, number] | undefined;
  if (!validUnitQuaternion(rotation) || point.rollAngle !== 0 || !rotation) return false;
  const upLength = Math.hypot(...point.up);
  const expectedUp = waterQuaternionUp(rotation);
  return !point.up.some(
    (component: number, axis: number) =>
      Math.abs(component / upLength - requireWaterValue(expectedUp[axis])) > 1e-5,
  );
}

function validSplinePoint(spline: ValidationRecord, point: unknown, index: number): boolean {
  if (!splinePointSchema(point) || point.inputKey !== index) return false;
  if (spline.interpolationVersion !== 'water-spline/2') return true;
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
  source: WaterBodySourceAsset,
  surfaceY: number,
): readonly [number, number] {
  const { collision } = source;
  if (!collision.enabled) return [Infinity, -Infinity];
  const heightOffset = Number(collision.collisionHeightOffsetM || 0);
  if (source.type === 'lake' && collision.channelDepthM) {
    return [source.baseHeightM - collision.channelDepthM, source.baseHeightM + heightOffset];
  }
  if (source.type === 'ocean' && collision.collisionHalfHeightM) {
    return [surfaceY - 2 * collision.collisionHalfHeightM, surfaceY + heightOffset];
  }
  return [Infinity, -Infinity];
}

export function waterQueryVolume(
  source: WaterBodySourceAsset,
): Omit<WaterBodyGeometrySnapshot['queryVolume'], 'digest'> {
  const surfaceY =
    source.baseHeightM + (source.type === 'ocean' ? Number(source.heightOffsetM || 0) : 0);
  let waveMinY = surfaceY;
  let waveMaxY = surfaceY;
  if (source.type === 'river') {
    const splineBounds = waterSplineBounds(source.spline);
    waveMinY = splineBounds.minFloorYM;
    waveMaxY = splineBounds.maxM[1];
  }
  const [collisionMinY, collisionMaxY] = collisionVerticalRange(source, surfaceY);
  const underwaterDepth = Number(source.underwaterSettings?.maxDepthM || 0);
  const minimumYM = Math.min(
    waveMinY - Math.max(source.maxWaveHeightM, underwaterDepth),
    collisionMinY,
  );
  const maximumYM = Math.max(waveMaxY + source.maxWaveHeightM, collisionMaxY);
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
        version: enumOf(1, 2),
        digest: hasText,
        footprint: closedRecord(cookedBoundaryHeaderFields),
        ...fieldsOf(finite, 'minimumYM maximumYM'),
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
        (descriptor.version === 2
          ? !Object.hasOwn(descriptor, 'customMesh') &&
            Boolean(
              descriptor.riverSegmentConvexes && descriptor.riverSegmentConvexTopCapVertexIndices,
            )
          : !Object.hasOwn(descriptor, 'riverSegmentConvexTopCapVertexIndices')),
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
  ocean: ['none', 'polygon'],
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
    return (
      collision.collisionHalfHeightM !== undefined &&
      collision.collisionHalfExtentsM !== undefined &&
      2 * collision.collisionHalfHeightM + heightOffset > 0
    );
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
    'fixedWaterDepthM maxWaveHeightOffsetM channelDepthM shapeDilationM',
  ),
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
  maxWaveHeightM: nonnegative,
  flags: closedRecord(fieldsOf(bool, 'affectsWaterInfo affectsWaterMesh affectsLandscape')),
  collision: closedRecord({
    ...fieldsOf(opt(positive), 'channelDepthM collisionHalfHeightM'),
    collisionGroups: opt(u32),
    type: enumOf('none', 'river-prism', 'polygon', 'custom-mesh'),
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
  heightOffsetM: opt(finite),
  customMeshOverrideGuid: optionalGuid,
  underwaterSettings: opt(
    closedRecord({
      enabled: bool,
      priority: (value) => typeof value === 'number' && Number.isInteger(value),
      blendRadiusM: optionalNonnegative,
      blendWeight: opt(numRange(0, 1)),
      maxDepthM: nonnegative,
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
  const { type, spline, maxWaveHeightOffsetM: waveOffset } = asset;
  const pointCount = spline.points.length;
  const topologyValid =
    type === 'river' || type === 'custom'
      ? !spline.closed && pointCount >= 2
      : type === 'ocean'
        ? Boolean(spline.closed) && (pointCount === 0 || pointCount >= 3)
        : Boolean(spline.closed) && pointCount >= 3;
  if (!topologyValid) return false;
  if (
    waveOffset !== undefined &&
    (waveOffset > asset.maxWaveHeightM || (type !== 'river' && type !== 'lake'))
  ) {
    return false;
  }
  if (type === 'ocean') {
    return (
      Boolean(asset.oceanExtentM) &&
      asset.holes === undefined &&
      asset.customMeshOverrideGuid === undefined
    );
  }
  return (
    !OCEAN_ONLY_FIELDS.some((key) => asset[key] !== undefined) &&
    (type === 'lake' || asset.holes === undefined) &&
    (type === 'custom' || asset.customMeshOverrideGuid === undefined)
  );
}

function validateWaterBodyPayload(asset: ValidationRecord): string | undefined {
  if (!bodyRecordSchema(asset) || !validBodyTypeRules(asset)) {
    return 'closed WaterBody schema and type constraints';
  }
  if (
    !asset.spline.points.every((point: unknown, index: number) =>
      validSplinePoint(asset.spline, point, index),
    )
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
  tessellationFactor: intRange(0, MAX_WATER_MESH_TESSELLATION_FACTOR),
  lodScale: positive,
  waterInfo: closedRecord({
    resolution: closedRecord(fieldsOf(intRange(1, Number.MAX_SAFE_INTEGER), 'widthPx heightPx')),
    format: enumOf('rgba16f', 'rgba32f'),
    blurRadius: nonnegative,
    localTessellation: bool,
    localExtentM: opt(vec(3, positive)),
  }),
  farExtentM: opt(zoneExtentSchema),
  farMeshBoundary: opt(enumOf('zone', 'view-window')),
});

function validateWaterZonePayload(asset: ValidationRecord): string | undefined {
  if (!waterZoneSchema(asset)) return 'closed WaterZone schema without retired gpuMesh';
  if (
    asset.farMeshBoundary === 'view-window' &&
    (!asset.waterInfo.localTessellation || !asset.farExtentM || !asset.farMaterialGuid)
  ) {
    return 'view-window far boundary requires localTessellation, farExtentM, and farMaterialGuid';
  }
  const farPairingOk =
    asset.farWaterLevelM === undefined
      ? asset.farOwnerBodyGuid === undefined
      : asset.farExtentM !== undefined && guid(asset.farOwnerBodyGuid);
  return farPairingOk ? undefined : 'paired farWaterLevelM and farOwnerBodyGuid';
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

const generatedWaveSourceSchema = closedRecord(
  {
    ...fieldsOf(hasText, 'generatorId generatorVersion'),
    kind: lit('generated'),
    seed: safeInt(Number.MIN_SAFE_INTEGER),
    generatorConfig: isRecord,
  },
  (waveSource) =>
    Object.values(waveSource.generatorConfig).every((val) => bool(val) || finite(val)),
);

const waveSetCommonFields = {
  ...fieldsOf(nonnegative, 'depthMaskM maxWaveHeightM'),
  kind: lit('water-wave-set'),
  timeSource: enumOf('fixed-step', 'scene-clock'),
};

const waveSetSchema = closedRecord({
  ...waveSetCommonFields,
  waveSource: (waveSource) =>
    generatedWaveSourceSchema(waveSource) ||
    closedRecord({ kind: lit('predefined'), waves: arr(waveSchema) })(waveSource),
});

const cookedWaveSetSchema = closedRecord({
  ...waveSetCommonFields,
  ...fieldsOf(opt(hasText), 'generatorId generatorVersion'),
  sourceMode: enumOf('generated', 'predefined'),
  sourceSeed: opt(safeInt(Number.MIN_SAFE_INTEGER)),
  generatorConfig: opt(isRecord),
  inputDigest: hasText,
  waves: arr(waveSchema, 1),
});

function validFluidSimulationRecipe(asset: ValidationRecord): boolean {
  if (!guid(asset.impulseNoiseGuid)) return false;
  return validWaterFluidConfiguration(
    asset.terrainMode === 'none' ? { ...asset, terrainMode: 'constant-depth' } : asset,
  );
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

export const SIMPLE_GERSTNER_WAVE_GENERATOR_DEFAULTS: SimpleGerstnerWaveGeneratorConfig =
  Object.freeze({
    count: 16,
    randomness: 0.8,
    wavelengthMinM: 5.21,
    wavelengthMaxM: 60,
    wavelengthFalloff: 2,
    amplitudeMinM: 0.015,
    amplitudeMaxM: 0.18,
    amplitudeFalloff: 2,
    windAngleDegrees: 0,
    directionAngularSpreadDegrees: 60,
    largeWaveSteepness: 0.055,
    smallWaveSteepness: 0.025,
    steepnessFalloff: 1,
  });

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
  (config) =>
    config.wavelengthMaxM >= config.wavelengthMinM && config.amplitudeMaxM >= config.amplitudeMinM,
);

/** UE 5.8 UGerstnerWaterWaveGeneratorSimple::GenerateGerstnerWaves_Implementation with FRandomStream parity. */
function generateSimpleGerstner(
  source: WaterWaveGeneratorInput,
): Result<readonly WaterWaveSource[], WaterError> {
  if (
    !validSimpleGerstnerConfig(source.generatorConfig) ||
    !intRange(-2147483648, 2147483647)(source.seed)
  ) {
    return invalidSource('valid Simple Gerstner config and 32-bit seed', 'check generator config');
  }
  const config = source.generatorConfig as unknown as SimpleGerstnerWaveGeneratorConfig;
  const f32 = Math.fround;
  const seedBits = new Uint32Array(1);
  const floatView = new Float32Array(seedBits.buffer);
  let state = source.seed >>> 0;
  const nextRandom = () => {
    state = (Math.imul(state, 196314165) + 907633515) >>> 0;
    seedBits[0] = 0x3f800000 | (state >>> 9);
    return f32(requireWaterValue(floatView[0]) - 1);
  };
  const lerpF32 = (min: number, max: number, t: number) =>
    f32(f32(min) + f32(f32(f32(max) - f32(min)) * t));
  const toRadians = (deg: number) => f32(f32(deg) * f32(Math.PI / 180));

  const windRadians = toRadians(config.windAngleDegrees);
  const windX = f32(Math.cos(windRadians));
  const windZ = f32(Math.sin(windRadians));
  const invCount = f32(1 / config.count);
  const jitterMin = f32(f32(config.randomness) * f32(-invCount));
  const jitterMax = f32(f32(config.randomness) * invCount);
  const waves: WaterWaveSource[] = [];

  for (let i = 0; i < config.count; i++) {
    const ratio = f32(i / config.count);
    const jitter = lerpF32(jitterMin, jitterMax, nextRandom());
    const alpha = Math.max(0, Math.min(1, f32(f32(1 - ratio) + jitter)));
    let directionXZ: readonly [number, number] = [windX, windZ];
    if (i > 0) {
      const spreadDeg = lerpF32(
        -config.directionAngularSpreadDegrees,
        config.directionAngularSpreadDegrees,
        nextRandom(),
      );
      const spreadRadians = toRadians(spreadDeg);
      const cosSpread = f32(Math.cos(spreadRadians));
      const sinSpread = f32(Math.sin(spreadRadians));
      directionXZ = [
        f32(f32(windX * cosSpread) - f32(windZ * sinSpread)),
        f32(f32(windX * sinSpread) + f32(windZ * cosSpread)),
      ];
    }
    waves.push(
      Object.freeze({
        directionXZ: Object.freeze(directionXZ),
        wavelengthM: lerpF32(
          config.wavelengthMinM,
          config.wavelengthMaxM,
          f32(alpha ** config.wavelengthFalloff),
        ),
        amplitudeM: Math.max(
          lerpF32(
            config.amplitudeMinM,
            config.amplitudeMaxM,
            f32(alpha ** config.amplitudeFalloff),
          ),
          0.0001,
        ),
        steepness: lerpF32(
          config.largeWaveSteepness,
          config.smallWaveSteepness,
          f32(ratio ** config.steepnessFalloff),
        ),
      }),
    );
  }
  return ok(Object.freeze(waves));
}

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
    issue = waveSetSchema(asset) ? undefined : 'valid WaveSet schema';
  } else if (asset.kind === 'water-simulation-recipe') {
    issue =
      asset.system === 'fluid-simulation'
        ? validFluidSimulationRecipe(asset)
          ? undefined
          : 'valid fluid-simulation recipe'
        : advancedRecipeSchema(asset)
          ? undefined
          : 'valid water-advanced recipe';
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
  let waves: readonly WaterWaveSource[];
  if (waveSource.kind === 'generated') {
    const isBuiltIn =
      waveSource.generatorId === SIMPLE_GERSTNER_WAVE_GENERATOR_ID &&
      waveSource.generatorVersion === SIMPLE_GERSTNER_WAVE_GENERATOR_VERSION;
    const generator = isBuiltIn ? generateSimpleGerstner : generateWaves;
    if (!generator) {
      return invalidSource(
        `registered deterministic generator ${waveSource.generatorId}`,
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
  const resolvedWaves = resolveWaterWaveSetWaves(waveSource, generateWaves);
  if (!resolvedWaves.ok) return resolvedWaves;
  const waves = resolvedWaves.value;
  const amplitudeBoundM = waterWaveAmplitudeBound(waves);
  if (asset.maxWaveHeightM < amplitudeBoundM) {
    return invalidSource(
      'maxWaveHeightM at least WaveSet amplitude sum',
      'increase maxWaveHeightM',
      { amplitudeBoundM },
    );
  }
  return ok(
    Object.freeze({
      kind: 'water-wave-set',
      sourceMode: waveSource.kind,
      ...(waveSource.kind === 'generated'
        ? {
            sourceSeed: waveSource.seed,
            generatorId: waveSource.generatorId,
            generatorVersion: waveSource.generatorVersion,
            generatorConfig: waveSource.generatorConfig,
          }
        : {}),
      inputDigest: sha256(canonicalJson(waveSource)),
      waves,
      depthMaskM: asset.depthMaskM,
      maxWaveHeightM: asset.maxWaveHeightM,
      timeSource: asset.timeSource,
    }),
  );
}

export function cookWaterAsset(
  source: unknown,
  options: { readonly generateWaves?: WaterWaveGenerator } = {},
): Result<CookedWaterAsset, WaterError> {
  const checked = validateWaterAsset(source);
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
