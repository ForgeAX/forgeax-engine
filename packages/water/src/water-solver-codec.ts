import {
  PHYSICS_SOLVER_MAX_PAYLOAD_BYTES,
  PhysicsFixedError,
  type PhysicsFixedErrorCode,
  type PhysicsSolverOutput,
  type PhysicsSolverTask,
} from '@forgeax/engine-physics';
import { err, ok, type Result, sha256Bytes, WATER_BUOYANCY_DEFAULTS } from '@forgeax/engine-types';
import type { WaterBuoyancySolverSnapshot } from './async-buoyancy.js';
import {
  type WaterBuoyancyError,
  type WaterBuoyancyErrorDetail,
  type WaterBuoyancyFailure,
  type WaterBuoyancyStep,
  type WaterPontoonCoefficients,
  type WaterSplashWakeEvent,
  waterPontoonContact,
} from './buoyancy.js';
import type { WaterError, WaterErrorCode, WaterQueryField, WaterQueryResult } from './contracts.js';
import {
  isWaterResidualQueryError,
  isWaterResidualQuerySample,
  isWaterResidualQuerySource,
} from './query-residual.js';
import { validateWaterRuntimeAsset, validateWaterRuntimeBody } from './validate.js';
import {
  arr,
  asRecord,
  bool,
  closedKeys,
  closedRecord,
  enumOf,
  fieldsOf,
  finite,
  hasText,
  lit,
  nullable,
  openRecord,
  opt,
  positive,
  safeInt,
  u32,
  type ValidationRecord,
  type ValidationRule,
  vec,
} from './validation-schema.js';

const encoder = new TextEncoder(),
  decoder = new TextDecoder('utf-8', { fatal: true });
const nonnegInt = safeInt(0);
const vec3 = vec(3);
const vec4 = vec(4);
const anchorRule = enumOf('relative', 'socket');
const spaceRule = enumOf('root-local', 'socket-parent-local');
const invalid = (entity: number, reason: string) =>
  err(new PhysicsFixedError('fixed-input-invalid', { entity, reason }));

function finiteJson(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((child) => finiteJson(child, depth + 1));
  const row = asRecord(value);
  return !row || Object.values(row).every((child) => finiteJson(child, depth + 1));
}

function parse(bytes: Uint8Array, entity: number): Result<unknown, PhysicsFixedError> {
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength === 0 ||
    bytes.byteLength > PHYSICS_SOLVER_MAX_PAYLOAD_BYTES
  )
    return invalid(entity, 'Water solver payload exceeds the Physics byte capacity or is empty');
  try {
    const value: unknown = JSON.parse(decoder.decode(bytes));
    return finiteJson(value)
      ? ok(value)
      : invalid(entity, 'Water solver payload contains nonfinite numbers or excessive nesting');
  } catch {
    return invalid(entity, 'Water solver payload must be valid UTF-8 JSON');
  }
}

const dynamicsSchema = openRecord({
  ...fieldsOf(nonnegInt, 'entity generation completedStep nextFixedStep'),
  massKg: finite,
  ...fieldsOf(
    vec3,
    'positionM centerOfMassM localCenterOfMassM linearVelocityMps angularVelocityRadps principalInertiaKgM2',
  ),
  ...fieldsOf(vec4, 'rotation principalInertiaLocalRotation'),
});

const overlapSchema = openRecord({
  colliderId: hasText,
  ...fieldsOf(nonnegInt, 'entity generation bodyGeneration collisionGroups'),
});

const overlapsSchema = openRecord({
  ...fieldsOf(nonnegInt, 'rootEntity rootGeneration completedStep'),
  ...fieldsOf(arr(overlapSchema), 'current entered exited stale'),
});

const coefficientPointSchema = openRecord({
  id: hasText,
  enabled: bool,
  anchor: anchorRule,
  coefficientSpace: spaceRule,
  ...fieldsOf(vec3, 'coefficientPositionM massFramePositionM'),
});
const singularDiagSchema = openRecord({
  code: lit('sprung-axis-singular'),
  axis: enumOf('x', 'z'),
  determinantM2: finite,
  thresholdM2: lit(1e-14),
});
const coefficientsSchema = openRecord(
  {
    ...fieldsOf(bool, 'sourceSuccess centerPontoonsOnCOM'),
    sourceStatus: enumOf('computed', 'not-invoked'),
    branch: enumOf('unselected', 'inactive', 'single', 'pair', 'axis-x', 'axis-z', 'general'),
    centerOfMassM: vec3,
    points: arr(coefficientPointSchema, 0, 32),
    coefficients: arr(finite, 0, 32),
    diagnostics: arr(singularDiagSchema, 0, 32),
  },
  (row) => row.coefficients.length === row.points.length,
);
const coefficients = (value: unknown): value is WaterPontoonCoefficients =>
  coefficientsSchema(value);

const coefficientFailureByReason: Readonly<Record<string, ValidationRule>> = {
  'active-count': openRecord({ count: nonnegInt }),
  'non-finite-input': openRecord({
    field: enumOf('center-of-mass', 'coefficient-position'),
    pontoonIndex: opt(nonnegInt),
  }),
  'singular-general': openRecord({ determinantM4: finite, thresholdM4: lit(1e-18) }),
  'stored-fraction-invalid': openRecord({ weights: arr(finite, 0, 32) }),
  'cache-layout-mismatch': openRecord({ expectedCount: nonnegInt, actualCount: nonnegInt }),
};
const buoyancyDetailByKind: Readonly<Record<string, ValidationRule>> = {
  coefficient: (v) => {
    const r = asRecord(v);
    return !!r && typeof r.reason === 'string' && !!coefficientFailureByReason[r.reason]?.(r);
  },
  root: openRecord({ reason: lit('invalid-root-mass'), entity: nonnegInt, massKg: finite }),
  step: openRecord({
    reason: lit('overlap-step-mismatch'),
    dynamicsCompletedStep: nonnegInt,
    overlapCompletedStep: nonnegInt,
  }),
  input: openRecord({ reason: lit('time-settings-generation-geometry') }),
  settings: openRecord({
    reason: lit('velocity-pontoon-index'),
    velocityPontoonIndex: (v) => finite(v) && Number.isInteger(v),
    configuredCount: nonnegInt,
  }),
  physics: openRecord({
    reason: enumOf('backend-missing', 'dynamics-capability', 'force-capability'),
    entity: nonnegInt,
  }),
  configuration: openRecord({
    reason: enumOf(
      'retired',
      'cardinality',
      'enabled-mask',
      'root-transform-missing',
      'root-transform-invalid',
    ),
    entity: nonnegInt,
  }),
  socket: openRecord({
    reason: enumOf('not-descendant', 'stale-or-cyclic', 'detached', 'transform-missing'),
    socket: nonnegInt,
  }),
  candidate: openRecord({
    reason: enumOf('stale-collider', 'water-publication'),
    overlap: overlapSchema,
    bodyGuid: opt(hasText),
    bodyGeneration: opt(nonnegInt),
    collisionRevision: opt(nonnegInt),
  }),
  pontoon: openRecord({ reason: lit('disabled') }),
};
function buoyancyDetail(value: unknown): value is WaterBuoyancyErrorDetail {
  const row = asRecord(value);
  return !!row && typeof row.kind === 'string' && !!buoyancyDetailByKind[row.kind]?.(row);
}

const physicsCodes = {
  'fixed-body-missing': true,
  'fixed-input-invalid': true,
  'fixed-generation-stale': true,
  'fixed-step-stale': true,
  'fixed-operation-unavailable': true,
  'fixed-backend-failed': true,
} satisfies Record<PhysicsFixedErrorCode, true>;
const waterCodes = {
  'invalid-source': true,
  'missing-dependency': true,
  'stale-generation': true,
  'zone-unbound': true,
  'wave-upload-capacity-exceeded': true,
  'body-unregistered': true,
  'null-spline-metadata': true,
  'invalid-query-flags': true,
  'query-data-unavailable': true,
} satisfies Record<WaterErrorCode, true>;
const buoyancyCodes = {
  'buoyancy-config-invalid': true,
  'buoyancy-physics-unsupported': true,
  'buoyancy-candidate-rejected': true,
} satisfies Record<WaterBuoyancyError['code'], true>;

const physicsDetailBase = openRecord({
  entity: nonnegInt,
  reason: hasText,
  expected: opt(finite),
  actual: opt(finite),
});

function failure(value: unknown): WaterBuoyancyFailure | undefined {
  const row = asRecord(value);
  if (!row || !hasText(row.code) || !hasText(row.expected) || !hasText(row.hint)) return undefined;
  if (Object.hasOwn(physicsCodes, row.code)) {
    const detail = asRecord(row.detail);
    if (
      !detail ||
      !physicsDetailBase(detail) ||
      (detail.recovery !== undefined &&
        detail.recovery !== 'rebuild-required' &&
        !(detail.recovery === 'await-native-sync' && row.code === 'fixed-body-missing'))
    )
      return undefined;
    const restored = new PhysicsFixedError(
      row.code as PhysicsFixedErrorCode,
      detail as PhysicsFixedError['detail'],
    );
    return row.expected === restored.expected && row.hint === restored.hint ? restored : undefined;
  }
  if (Object.hasOwn(waterCodes, row.code)) return row as WaterError;
  if (
    !Object.hasOwn(buoyancyCodes, row.code) ||
    !buoyancyDetail(row.detail) ||
    !opt(coefficients)(row.coefficientSolve)
  )
    return undefined;
  return row as WaterBuoyancyError;
}

function restoreResult<T>(
  value: unknown,
  valid: (value: unknown) => value is T,
): Result<T, WaterBuoyancyFailure> | undefined {
  if (!closedKeys(value, 'ok value error')) return undefined;
  if (value.ok === true && value.error === undefined && valid(value.value)) return ok(value.value);
  const error = value.ok === false && value.value === undefined ? failure(value.error) : undefined;
  return error ? err(error) : undefined;
}
const nothing = (value: unknown): value is undefined => value === undefined;
const splineSchema = openRecord({
  ...fieldsOf(finite, 'key speedMps'),
  ...fieldsOf(vec3, 'positionM tangent'),
});
const queryValidSchema = closedRecord(
  {
    waterQueryFields: arr(
      enumOf('location', 'normal', 'depth', 'immersion', 'velocity', 'waves'),
      0,
      6,
    ),
  },
  (v) => new Set(v.waterQueryFields).size === v.waterQueryFields.length,
);
const terrainSampleSchema = openRecord({
  heightM: finite,
  providerGuid: hasText,
  ...fieldsOf(nonnegInt, 'providerVersion zoneGeneration groundGeneration'),
});
const waveInfoSchema = openRecord({
  ...fieldsOf(finite, 'timeSeconds heightM maxHeightM attenuation'),
  normalYUp: vec3,
});
const queryBaseSchema = openRecord({
  valid: queryValidSchema,
  bodyGuid: hasText,
  ...fieldsOf(nonnegInt, 'bodyGeneration adjustedFlags'),
  excluded: bool,
  source: enumOf('plane', 'terrain', 'spline', 'baked', 'exclusion'),
  ...fieldsOf(opt(vec3), 'locationM surfaceM normalYUp planeNormalYUp velocityMPerSec'),
  ...fieldsOf(opt(finite), 'depthM immersionM splineKey'),
  terrainSample: opt(terrainSampleSchema),
  waveInfo: opt(waveInfoSchema),
});

function restoreLocalResidual(row: ValidationRecord): boolean {
  if (row.localResidual === undefined) return true;
  if (row.excluded || !closedKeys(row.localResidual, 'ok value error')) return false;
  const residual = row.localResidual;
  if (
    residual.ok === true &&
    residual.error === undefined &&
    isWaterResidualQuerySample(residual.value) &&
    residual.value.bodyGuid === row.bodyGuid &&
    residual.value.bodyGeneration === row.bodyGeneration
  ) {
    row.localResidual = ok(residual.value);
    return true;
  }
  if (
    residual.ok === false &&
    residual.value === undefined &&
    isWaterResidualQueryError(residual.error)
  ) {
    row.localResidual = err(residual.error);
    return true;
  }
  return false;
}

function query(value: unknown): value is WaterQueryResult {
  if (!queryBaseSchema(value) || !restoreLocalResidual(value)) return false;
  value.valid = new Set(value.valid.waterQueryFields as WaterQueryField[]);
  return true;
}

const candidateBaseSchema = openRecord({
  overlap: overlapSchema,
  isInWater: bool,
  bodyGuid: opt(hasText),
  bodyGeneration: opt(nonnegInt),
  splineSample: opt(splineSchema),
});
function candidate(value: unknown): boolean {
  if (!candidateBaseSchema(value)) return false;
  const result = restoreResult(value.result, query);
  if (
    !result ||
    (result.ok &&
      (result.value.bodyGuid !== value.bodyGuid ||
        result.value.bodyGeneration !== value.bodyGeneration))
  )
    return false;
  value.result = result;
  return true;
}

const pontoonTraceBaseSchema = openRecord({
  ...fieldsOf(nonnegInt, 'physicsStep completedOverlapStep rootEntity rootGeneration queryFlags'),
  pontoonId: hasText,
  ...fieldsOf(bool, 'enabled inWater'),
  anchor: anchorRule,
  coefficientSpace: spaceRule,
  ...fieldsOf(
    finite,
    'fixedDeltaSeconds fixedTimeSeconds radiusM immersionM volumeM3 sprungMassKg coefficient rampCoefficientNPerM3 dampingN preCapForceN postCapForceN',
  ),
  ...fieldsOf(
    vec3,
    'coefficientPositionM massFramePositionM centerM queryPointM buoyancyForceN riverForceN dragForceN applicationPointM torqueNm',
  ),
  selectedBodyGuid: opt(hasText),
  selectedBodyGeneration: opt(nonnegInt),
  waterYM: opt(finite),
  splineSample: opt(splineSchema),
  candidateRoster: arr(candidate),
});
function pontoonTrace(value: unknown): boolean {
  if (!pontoonTraceBaseSchema(value)) return false;
  const result = restoreResult(value.result, nothing);
  if (!result) return false;
  value.result = result;
  return true;
}

const eqVec3 = (a: unknown, b: readonly [number, number, number]): boolean =>
  Array.isArray(a) && a.length === 3 && a.every((v, i) => v === b[i]);

function contactMatches(value: unknown, expected: WaterSplashWakeEvent['contact']): boolean {
  const row = asRecord(value);
  if (!row || row.kind !== expected.kind) return false;
  if (expected.kind === 'none')
    return Object.keys(row).length === 2 && row.reason === expected.reason;
  return (
    Object.keys(row).length === 4 &&
    row.radiusM === expected.radiusM &&
    eqVec3(row.positionM, expected.positionM) &&
    eqVec3(row.relativeVelocityMps, expected.relativeVelocityMps)
  );
}

function matchesStepOwnerClosure(admitted: WaterBuoyancyStep): boolean {
  if (
    new Set(admitted.pontoons.map((p) => p.pontoonId)).size !== admitted.pontoons.length ||
    new Set(admitted.splashWakeEvents.map((e) => e.pontoonId)).size !==
      admitted.splashWakeEvents.length ||
    admitted.pontoons.some(
      (p) =>
        p.rootEntity !== admitted.rootEntity ||
        p.rootGeneration !== admitted.rootGeneration ||
        p.physicsStep !== admitted.physicsStep ||
        p.completedOverlapStep !== admitted.dynamics.completedStep ||
        p.candidateRoster.some(
          (c) =>
            c.result.ok &&
            c.result.value.localResidual?.ok === true &&
            c.result.value.localResidual.value.queryPhysicsStep !== admitted.dynamics.completedStep,
        ),
    ) ||
    admitted.forceEvents.some(
      (e) =>
        e.rootEntity !== admitted.rootEntity ||
        e.rootGeneration !== admitted.rootGeneration ||
        e.physicsStep !== admitted.physicsStep,
    )
  )
    return false;
  for (const event of admitted.splashWakeEvents) {
    const point = admitted.pontoons.find((p) => p.pontoonId === event.pontoonId);
    if (
      point === undefined ||
      !point.enabled ||
      event.rootEntity !== admitted.rootEntity ||
      event.rootGeneration !== admitted.rootGeneration ||
      event.sourcePhysicsStep !== admitted.physicsStep ||
      event.queryTimeSeconds !== point.fixedTimeSeconds ||
      event.fixedDeltaSeconds !== point.fixedDeltaSeconds ||
      (event.bodyGuid === undefined) !== (event.bodyGeneration === undefined) ||
      (point.inWater &&
        (event.bodyGuid !== point.selectedBodyGuid ||
          event.bodyGeneration !== point.selectedBodyGeneration)) ||
      (event.phase === 'exited') === point.inWater ||
      event.positionM.some((v, i) => v !== point.centerM[i]) ||
      !contactMatches(event.contact, waterPontoonContact(point, admitted.dynamics))
    )
      return false;
  }
  return true;
}

const validCoefficientCache = openRecord({ enabledMask: u32, hit: bool });
const forceEventSchema = openRecord({
  ...fieldsOf(nonnegInt, 'physicsStep rootEntity rootGeneration bodyGeneration'),
  ...fieldsOf(hasText, 'pontoonId bodyGuid'),
  ...fieldsOf(vec3, 'positionM forceN torqueNm'),
});
const splashWakeEventSchema = openRecord({
  ...fieldsOf(nonnegInt, 'sourcePhysicsStep rootEntity rootGeneration'),
  pontoonId: hasText,
  phase: enumOf('entered', 'exited', 'wake'),
  bodyGuid: opt(hasText),
  bodyGeneration: opt(nonnegInt),
  ...fieldsOf(finite, 'queryTimeSeconds fixedDeltaSeconds'),
  ...fieldsOf(vec3, 'positionM forceN'),
});
const stepBaseSchema = openRecord(
  {
    coefficientCache: validCoefficientCache,
    dynamics: dynamicsSchema,
    overlaps: overlapsSchema,
    coefficientSolve: coefficientsSchema,
    pontoons: arr(pontoonTrace, 1, 32),
    ...fieldsOf(
      vec3,
      'riverAccelerationMps2 dragAccelerationMps2 angularAccelerationRadps2 angularDragTorqueNm',
    ),
    forceEvents: arr(forceEventSchema, 0, 32),
    splashWakeEvents: arr(splashWakeEventSchema, 0, 32),
  },
  (row) =>
    row.pontoons.length === row.coefficientSolve.points.length &&
    row.physicsStep === row.dynamics.nextFixedStep &&
    row.rootEntity === row.dynamics.entity &&
    row.rootGeneration === row.dynamics.generation,
);

function step(value: unknown): value is WaterBuoyancyStep {
  if (!stepBaseSchema(value)) return false;
  const force = restoreResult(value.bodyForceResult, nothing),
    torque = restoreResult(value.bodyTorqueResult, nothing);
  if (!force || !torque) return false;
  const admitted = value as unknown as WaterBuoyancyStep;
  if (!matchesStepOwnerClosure(admitted)) return false;
  // parse() owns the JSON tree exclusively. Freeze its admitted event records in place.
  for (const event of admitted.splashWakeEvents) {
    Object.freeze(event.positionM);
    Object.freeze(event.forceN);
    if (event.contact.kind !== 'none') {
      Object.freeze(event.contact.positionM);
      Object.freeze(event.contact.relativeVelocityMps);
    }
    Object.freeze(event.contact);
    Object.freeze(event);
  }
  Object.freeze(admitted.splashWakeEvents);
  value.bodyForceResult = force;
  value.bodyTorqueResult = torque;
  return true;
}

const buoyancySettings = Object.entries(WATER_BUOYANCY_DEFAULTS);
const boundZoneSchema = openRecord({
  kind: lit('bound'),
  zoneGuid: hasText,
  zoneGeneration: nonnegInt,
  worldMatrixM: vec(16),
});
const unboundZoneSchema = openRecord({
  kind: lit('zone-unbound'),
  retryOnCatalogChange: lit(true),
  requestedGuid: opt(hasText),
});
const solverZoneBinding: ValidationRule = (v) => boundZoneSchema(v) || unboundZoneSchema(v);

function solverResidualMatches(
  value: unknown,
  body: ValidationRecord,
  time: number | null,
  completedStep: number,
): boolean {
  if (value === undefined) return true;
  if (
    !isWaterResidualQuerySource(value) ||
    value.binding.bodyGuid !== body.guid ||
    value.binding.bodyGeneration !== body.sceneGeneration ||
    time === null
  )
    return false;
  const field = value.field;
  return (
    !field ||
    (field.timeSeconds <= time + 1e-7 &&
      (field.sourcePhysicsStep === null || field.sourcePhysicsStep <= completedStep))
  );
}

const snapshotPontoonSchema = openRecord({
  id: hasText,
  radiusM: positive,
  enabled: bool,
  anchor: anchorRule,
  ...fieldsOf(vec3, 'centerM coefficientPositionM'),
  previousWaterState: opt(
    openRecord({ inWater: bool, bodyGuid: opt(hasText), bodyGeneration: opt(nonnegInt) }),
  ),
});
const dependencySchema = openRecord(
  {
    guid: hasText,
    kind: lit('water-wave-set'),
    field: lit('waveSetGuid'),
    status: enumOf('valid', 'pending', 'unavailable', 'invalid-kind', 'failed'),
  },
  (dep) => {
    if (dep.status !== 'valid') return true;
    const wave = validateWaterRuntimeAsset(dep.payload);
    return wave.ok && wave.value.kind === 'water-wave-set';
  },
);
const snapshotBodySchema = openRecord({
  guid: hasText,
  sceneGeneration: nonnegInt,
  worldMatrixM: vec(16),
  exclusionVolumes: (v) => Array.isArray(v) && v.length === 0,
  binding: solverZoneBinding,
  asset: (v) => validateWaterRuntimeBody(v).ok,
  dependencies: arr(dependencySchema),
});
const snapshotCaptureBaseSchema = openRecord({
  ...fieldsOf(nonnegInt, 'entity groundGeneration'),
  terrainEntities: arr(nonnegInt),
  body: snapshotBodySchema,
});
const snapshotSettingsSchema: ValidationRule = (value) => {
  const settings = asRecord(value);
  return (
    !!settings &&
    Object.keys(settings).length === buoyancySettings.length &&
    buoyancySettings.every(([key, fallback]) =>
      typeof fallback === 'boolean' ? bool(settings[key]) : finite(settings[key]),
    )
  );
};
const snapshotBaseSchema = closedRecord({
  schema: lit('forgeax-water-solver/3'),
  nativePhysicsTimeSeconds: nullable(finite),
  sourceDynamics: dynamicsSchema,
  overlaps: overlapsSchema,
  coefficientResolution: validCoefficientCache,
  pontoons: arr(snapshotPontoonSchema, 1, 32),
  settings: snapshotSettingsSchema,
  bodies: (v) => Array.isArray(v),
});

function snapshot(value: unknown): value is WaterBuoyancySolverSnapshot {
  if (!snapshotBaseSchema(value)) return false;
  const resolution = value.coefficientResolution as ValidationRecord;
  const result = restoreResult(resolution.result, coefficients);
  if (
    !result ||
    (result.ok
      ? result.value.points.length !== value.pontoons.length
      : !Object.hasOwn(buoyancyCodes, result.error.code))
  )
    return false;
  const completedStep = value.sourceDynamics.completedStep as number;
  const nativeTime = value.nativePhysicsTimeSeconds as number | null;
  const bodiesOk = arr(
    (entry) =>
      snapshotCaptureBaseSchema(entry) &&
      solverResidualMatches(entry.localResidual, entry.body, nativeTime, completedStep),
    0,
    value.overlaps.current.length,
  )(value.bodies);
  if (!bodiesOk) return false;
  resolution.result = result;
  return true;
}

export function encodeWaterSolverSnapshot(
  snapshot: WaterBuoyancySolverSnapshot,
): Readonly<{ payload: Uint8Array; snapshotHash: string }> {
  const payload = encoder.encode(JSON.stringify(snapshot));
  return { payload, snapshotHash: sha256Bytes(payload) };
}

export function decodeWaterSolverSnapshot(
  task: PhysicsSolverTask,
): Result<WaterBuoyancySolverSnapshot, PhysicsFixedError> {
  const parsed = parse(task.payload, task.entity);
  if (!parsed.ok) return parsed;
  // The JSON reader strips a leading UTF-8 BOM before hashing the source text.
  const bytes = task.payload;
  const content =
    bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? bytes.subarray(3) : bytes;
  if (sha256Bytes(content) !== task.snapshotHash)
    return invalid(task.entity, 'Water snapshot digest mismatch');
  try {
    return snapshot(parsed.value)
      ? ok(parsed.value)
      : invalid(task.entity, 'Water solver Snapshot/3 shape is invalid');
  } catch {
    return invalid(task.entity, 'Water solver Snapshot/3 source admission failed');
  }
}

export function encodeWaterSolverResult(
  result: Result<WaterBuoyancyStep, WaterBuoyancyFailure>,
  entity: number,
): Result<Uint8Array, PhysicsFixedError> {
  try {
    const bytes = encoder.encode(
      JSON.stringify({ schema: 'forgeax-water-solver-output/2', result }, (key, value: unknown) => {
        if (typeof value === 'number' && !Number.isFinite(value))
          throw new RangeError('nonfinite Water output');
        if (key === 'valid' && value && typeof value === 'object' && 'values' in value)
          return { waterQueryFields: Array.from(value as ReadonlySet<WaterQueryField>) };
        if (value instanceof PhysicsFixedError)
          return {
            code: value.code,
            detail: value.detail,
            expected: value.expected,
            hint: value.hint,
            message: value.message,
          };
        return value;
      }),
    );
    return bytes.byteLength <= PHYSICS_SOLVER_MAX_PAYLOAD_BYTES
      ? ok(bytes)
      : invalid(entity, 'Water solver output exceeds the Physics byte capacity');
  } catch {
    return invalid(entity, 'Water solver output must contain finite serializable data');
  }
}

export function decodeWaterSolverOutput(
  output: PhysicsSolverOutput,
): Result<WaterBuoyancyStep, WaterBuoyancyFailure> {
  if (!output.result.ok) return output.result;
  const parsed = parse(output.result.value, output.entity);
  if (!parsed.ok) return parsed;
  if (
    !closedKeys(parsed.value, 'schema result') ||
    parsed.value.schema !== 'forgeax-water-solver-output/2'
  )
    return invalid(
      output.entity,
      'Water solver output requires version forgeax-water-solver-output/2',
    );
  try {
    const result = restoreResult(parsed.value.result, step);
    if (!result)
      return invalid(output.entity, 'Water solver output Result or nested trace shape is invalid');
    if (
      result.ok &&
      (result.value.rootEntity !== output.entity ||
        result.value.rootGeneration !== output.entityGeneration ||
        result.value.physicsStep !== output.solveStep ||
        result.value.dynamics.completedStep !== output.sourceStep ||
        result.value.pontoons.some((point) =>
          point.candidateRoster.some(
            (c) =>
              c.result.ok &&
              c.result.value.localResidual?.ok === true &&
              Math.abs(
                c.result.value.localResidual.value.queryPhysicsTimeSeconds -
                  output.outputTimestampSeconds,
              ) > 1e-7,
          ),
        ))
    )
      return invalid(
        output.entity,
        'Water solver output does not match its exact Physics identity',
      );
    return result;
  } catch {
    return invalid(output.entity, 'Water solver output trace admission failed');
  }
}
