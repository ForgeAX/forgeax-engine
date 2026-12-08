import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type Vec3,
  type WaterError,
  WaterQueryFlags,
  type WaterQueryInput,
  type WaterQueryResult,
} from './contracts.js';
import {
  arr,
  closedRecord,
  fieldsOf,
  finite,
  hasText,
  intRange,
  lit,
  numRange,
  opt,
  positive,
  safeInt,
  str,
  vec,
} from './validation-schema.js';

export type WaterResidualQueryReceiver = Readonly<{ entity: number; generation: number }>;

const nonnegInt = safeInt(0);
const vec2 = vec(2);
const receiverSchema = closedRecord({ entity: nonnegInt, generation: nonnegInt });

export function isWaterResidualQueryReceiver(value: unknown): value is WaterResidualQueryReceiver {
  return receiverSchema(value);
}

export type WaterResidualQueryBinding = Readonly<{
  worldIdentity: string;
  bodyGuid: string;
  bodyGeneration: number;
  maximumAgeSeconds: number;
}>;
export type WaterResidualQueryRegion = Readonly<{
  offset: readonly [number, number];
  size: readonly [number, number];
}>;
export type WaterResidualQueryDomain = Readonly<{
  resolution: number;
  centerXZ: readonly [number, number];
  domainLengthM: number;
  baseHeightM: number;
  yawRadians: number;
}>;
export type WaterResidualQueryField = WaterResidualQueryRegion &
  WaterResidualQueryDomain &
  Readonly<{
    binding: WaterResidualQueryBinding;
    recipeGuid: string;
    recipeVersion: string;
    patchGeneration: number;
    deviceGeneration: number;
    sourceSequence: number;
    sourcePhysicsStep: number;
    timeSeconds: number;
    simulationTimeSeconds: number;
    completedFrame: number;
    resolution: number;
    centerXZ: readonly [number, number];
    domainLengthM: number;
    baseHeightM: number;
    yawRadians: number;
    /** Plane zero is the full field; each following plane excludes the corresponding native receiver. */
    receivers?: readonly WaterResidualQueryReceiver[];
    /** Exact source cells, X-fast within each plane. Tile edges never become patch boundaries. */
    heightsM: Float32Array | readonly number[];
  }>;
export type WaterResidualQuerySource = Readonly<{
  binding: WaterResidualQueryBinding;
  domain: WaterResidualQueryDomain;
  field?: WaterResidualQueryField;
}>;
export type WaterResidualQuerySample = Readonly<{
  worldIdentity: string;
  bodyGuid: string;
  bodyGeneration: number;
  recipeGuid: string;
  recipeVersion: string;
  patchGeneration: number;
  deviceGeneration: number;
  sourceSequence: number;
  sourcePhysicsStep: number;
  timeSeconds: number;
  simulationTimeSeconds: number;
  completedFrame: number;
  ageSeconds: number;
  maximumAgeSeconds: number;
  queryPhysicsStep: number;
  queryPhysicsTimeSeconds: number;
  heightM: number;
  weight: number;
  receiver?: WaterResidualQueryReceiver;
}>;

const RESIDUAL_QUERY_REASONS = Object.freeze({
  'body-generation': true,
  'source-binding': true,
  'not-completed': true,
  'native-clock-unavailable': true,
  'future-step': true,
  'future-time': true,
  expired: true,
  'outside-completed-tile': true,
  'region-request-limit': true,
  'region-limit': true,
  'unissued-readback': true,
  'retired-readback': true,
  'readback-unavailable': true,
  'nonfinite-readback': true,
  'receiver-unavailable': true,
  'receiver-limit': true,
});
export type WaterResidualQueryError = Readonly<{
  code: 'query-data-unavailable';
  expected: string;
  hint: string;
  detail: Readonly<{
    kind: 'local-residual';
    reason: keyof typeof RESIDUAL_QUERY_REASONS;
    ageSeconds?: number;
    maximumCellsPerAxis?: number;
  }>;
}>;
export type WaterResidualQueryResult = Result<WaterResidualQuerySample, WaterResidualQueryError>;

export function residualQueryFailure(
  reason: WaterResidualQueryError['detail']['reason'],
  detail?: Pick<WaterResidualQueryError['detail'], 'ageSeconds' | 'maximumCellsPerAxis'>,
): WaterResidualQueryError {
  return {
    code: 'query-data-unavailable',
    expected: 'a current completed local residual covering this query on the native Physics clock',
    hint: 'refresh the bounded query region and wait for its completed GPU sample',
    detail: {
      kind: 'local-residual',
      reason,
      ...detail,
    },
  };
}

const errorSchema = closedRecord({
  code: lit('query-data-unavailable'),
  expected: str,
  hint: str,
  detail: closedRecord({
    kind: lit('local-residual'),
    reason: (v) => typeof v === 'string' && Object.hasOwn(RESIDUAL_QUERY_REASONS, v),
    ...fieldsOf(opt(finite), 'ageSeconds maximumCellsPerAxis'),
  }),
});

export function isWaterResidualQueryError(value: unknown): value is WaterResidualQueryError {
  return errorSchema(value);
}

const sampleSchema = closedRecord(
  {
    ...fieldsOf(hasText, 'worldIdentity bodyGuid recipeGuid recipeVersion'),
    ...fieldsOf(
      nonnegInt,
      'bodyGeneration patchGeneration deviceGeneration sourceSequence sourcePhysicsStep completedFrame queryPhysicsStep',
    ),
    ...fieldsOf(
      finite,
      'timeSeconds simulationTimeSeconds ageSeconds maximumAgeSeconds queryPhysicsTimeSeconds heightM weight',
    ),
    receiver: opt(receiverSchema),
  },
  (row) =>
    (!Object.hasOwn(row, 'receiver') || row.receiver !== undefined) &&
    row.queryPhysicsStep >= row.sourcePhysicsStep &&
    row.timeSeconds >= 0 &&
    row.maximumAgeSeconds > 0 &&
    row.maximumAgeSeconds <= 0.5 &&
    row.ageSeconds >= 0 &&
    row.ageSeconds <= row.maximumAgeSeconds &&
    row.queryPhysicsTimeSeconds >= row.timeSeconds - 1e-7 &&
    Math.abs(row.ageSeconds - Math.max(0, row.queryPhysicsTimeSeconds - row.timeSeconds)) < 1e-7 &&
    row.weight >= 0 &&
    row.weight <= 1,
);

export function isWaterResidualQuerySample(value: unknown): value is WaterResidualQuerySample {
  return sampleSchema(value);
}

const bindingSchema = closedRecord({
  ...fieldsOf(hasText, 'worldIdentity bodyGuid'),
  bodyGeneration: nonnegInt,
  maximumAgeSeconds: numRange(0, 0.5, true, false),
});
const domainSchema = closedRecord({
  resolution: intRange(1, 4096),
  centerXZ: vec2,
  domainLengthM: positive,
  ...fieldsOf(finite, 'baseHeightM yawRadians'),
});
const receiversSchema = (value: unknown): boolean =>
  value === undefined ||
  (arr(receiverSchema, 0, 32)(value) &&
    new Set(
      (value as readonly WaterResidualQueryReceiver[]).map((r) => `${r.entity}:${r.generation}`),
    ).size === (value as readonly unknown[]).length);
const completedFieldSchema = closedRecord(
  {
    binding: bindingSchema,
    ...fieldsOf(hasText, 'recipeGuid recipeVersion'),
    ...fieldsOf(
      nonnegInt,
      'patchGeneration deviceGeneration sourceSequence sourcePhysicsStep completedFrame',
    ),
    resolution: intRange(1, 4096),
    domainLengthM: positive,
    ...fieldsOf(finite, 'timeSeconds simulationTimeSeconds baseHeightM yawRadians'),
    ...fieldsOf(vec2, 'centerXZ offset size'),
    receivers: receiversSchema,
    heightsM: arr(finite),
  },
  (field) =>
    field.offset.every((o: number) => Number.isSafeInteger(o) && o >= 0 && o < field.resolution) &&
    field.size.every(
      (s: number) => Number.isSafeInteger(s) && s > 0 && s <= Math.min(128, field.resolution),
    ) &&
    field.heightsM.length ===
      field.size[0] * field.size[1] * (1 + (field.receivers ? field.receivers.length : 0)),
);
const sourceSchema = closedRecord(
  { binding: bindingSchema, domain: domainSchema, field: opt(completedFieldSchema) },
  (source) => {
    const field = source.field;
    if (field === undefined) return true;
    return (
      ['worldIdentity', 'bodyGuid', 'bodyGeneration', 'maximumAgeSeconds'].every(
        (k) => field.binding[k] === source.binding[k],
      ) &&
      ['resolution', 'domainLengthM', 'baseHeightM', 'yawRadians'].every(
        (k) => field[k] === source.domain[k],
      ) &&
      field.centerXZ[0] === source.domain.centerXZ[0] &&
      field.centerXZ[1] === source.domain.centerXZ[1]
    );
  },
);

/** Shared wire admission for the bounded detached Worker source. */
export function isWaterResidualQuerySource(value: unknown): value is WaterResidualQuerySource {
  return sourceSchema(value);
}

/** Matches shallowSampleCells and shallowComposeNormal, including the original four-cell edge. */
export function composeWaterQueryResidual(
  result: WaterQueryResult,
  input: WaterQueryInput,
  source: WaterResidualQuerySource | undefined,
): Result<WaterQueryResult, WaterError> {
  if (!source || result.excluded || (input.flags & WaterQueryFlags.IncludeWaves) === 0)
    return ok(result);
  const unavailable = (error: WaterResidualQueryError) =>
    ok(Object.freeze({ ...result, localResidual: err(error) }));
  const { binding, field, domain } = source;
  if (binding.bodyGuid !== result.bodyGuid || binding.bodyGeneration !== result.bodyGeneration)
    return unavailable(residualQueryFailure('body-generation'));
  const c = Math.cos(domain.yawRadians),
    s = Math.sin(domain.yawRadians);
  const dx = input.positionM[0] - domain.centerXZ[0],
    dz = input.positionM[2] - domain.centerXZ[1];
  const uv = [
    (c * dx + s * dz) / domain.domainLengthM + 0.5,
    (-s * dx + c * dz) / domain.domainLengthM + 0.5,
  ] as const;
  if (uv.some((value) => value < 0 || value > 1)) return ok(result);
  if (!field) return unavailable(residualQueryFailure('not-completed'));
  if (
    field.binding.worldIdentity !== binding.worldIdentity ||
    field.binding.bodyGuid !== binding.bodyGuid ||
    field.binding.bodyGeneration !== binding.bodyGeneration ||
    field.binding.maximumAgeSeconds !== binding.maximumAgeSeconds
  )
    return unavailable(residualQueryFailure('source-binding'));
  const clock = completedResidualClock(input, field, binding);
  if (!clock.ok) return unavailable(clock.error);
  const { age, native } = clock.value;
  let plane = 0;
  if (input.receiver !== undefined) {
    if (!isWaterResidualQueryReceiver(input.receiver))
      return unavailable(residualQueryFailure('receiver-unavailable'));
    const index =
      field.receivers?.findIndex(
        (receiver) =>
          receiver.entity === input.receiver?.entity &&
          receiver.generation === input.receiver.generation,
      ) ?? -1;
    if (index < 0) return unavailable(residualQueryFailure('receiver-unavailable'));
    plane = index + 1;
  }
  return composeCompletedWaterResidual(result, input, field, uv, plane, c, s, binding, age, native);
}

function composeCompletedWaterResidual(
  result: WaterQueryResult,
  input: WaterQueryInput,
  field: WaterResidualQueryField,
  uv: readonly [number, number],
  plane: number,
  c: number,
  s: number,
  binding: WaterResidualQueryBinding,
  age: number,
  native: NonNullable<WaterQueryInput['nativePhysics']>,
): Result<WaterQueryResult, WaterError> {
  const unavailable = (error: WaterResidualQueryError) =>
    ok(Object.freeze({ ...result, localResidual: err(error) }));
  const n = field.resolution,
    pixel = uv.map((value) => value * n - 0.5);
  const ix = Math.floor(pixel[0] ?? 0),
    iz = Math.floor(pixel[1] ?? 0);
  const tx = (pixel[0] ?? 0) - ix,
    tz = (pixel[1] ?? 0) - iz;
  const clamp = (value: number) => Math.max(0, Math.min(n - 1, value));
  const height = (x: number, z: number): number | undefined => {
    const atX = (((x - field.offset[0]) % n) + n) % n,
      atZ = (((z - field.offset[1]) % n) + n) % n;
    if (atX < 0 || atZ < 0 || atX >= field.size[0] || atZ >= field.size[1]) return;
    return field.heightsM[plane * field.size[0] * field.size[1] + atZ * field.size[0] + atX];
  };
  const corners = [
    [clamp(ix), clamp(iz)],
    [clamp(ix + 1), clamp(iz)],
    [clamp(ix), clamp(iz + 1)],
    [clamp(ix + 1), clamp(iz + 1)],
  ] as const;
  const values = corners.map(([x, z]) => {
    const eta = height(x, z),
      left = height(x - 1, z),
      right = height(x + 1, z),
      down = height(x, z - 1),
      up = height(x, z + 1);
    if ([eta, left, right, down, up].some((value) => value === undefined)) return undefined;
    const normal: Vec3 = [
      (-(Number(right) - Number(left)) * n) / (2 * field.domainLengthM),
      1,
      (-(Number(up) - Number(down)) * n) / (2 * field.domainLengthM),
    ];
    const length = Math.hypot(...normal);
    return [Number(eta), normal[0] / length, normal[1] / length, normal[2] / length] as const;
  });
  if (values.some((value) => value === undefined))
    return unavailable(residualQueryFailure('outside-completed-tile'));
  const mix = (lane: number) => {
    const a = Number(values[0]?.[lane]) * (1 - tx) + Number(values[1]?.[lane]) * tx;
    const b = Number(values[2]?.[lane]) * (1 - tx) + Number(values[3]?.[lane]) * tx;
    return a * (1 - tz) + b * tz;
  };
  const edges = [Math.min(uv[0], 1 - uv[0]) * n, Math.min(uv[1], 1 - uv[1]) * n];
  const t = Math.max(0, Math.min(1, Math.min(...edges) / 4)),
    weight = t * t * (3 - 2 * t);
  const gradient = (((6 * t * (1 - t)) / 4) * n) / field.domainLengthM;
  const gx = Number(edges[0]) <= Number(edges[1]) ? (uv[0] > 0.5 ? -gradient : gradient) : 0;
  const gz = Number(edges[0]) > Number(edges[1]) ? (uv[1] > 0.5 ? -gradient : gradient) : 0;
  const eta = mix(0),
    nx = c * mix(1) - s * mix(3),
    nz = s * mix(1) + c * mix(3);
  const baseNormal = result.normalYUp ?? [0, 1, 0];
  const normal: Vec3 = [
    baseNormal[0] / Math.max(baseNormal[1], 0.0001) +
      (nx / Math.max(mix(2), 0.0001)) * weight -
      eta * (c * gx - s * gz),
    1,
    baseNormal[2] / Math.max(baseNormal[1], 0.0001) +
      (nz / Math.max(mix(2), 0.0001)) * weight -
      eta * (s * gx + c * gz),
  ];
  const normalLength = Math.hypot(...normal),
    displacement = eta * weight;
  return ok(
    Object.freeze({
      ...result,
      ...(result.surfaceM
        ? {
            surfaceM: [
              result.surfaceM[0],
              result.surfaceM[1] + displacement,
              result.surfaceM[2],
            ] satisfies Vec3,
          }
        : {}),
      ...(result.normalYUp
        ? {
            normalYUp: [
              normal[0] / normalLength,
              normal[1] / normalLength,
              normal[2] / normalLength,
            ] satisfies Vec3,
          }
        : {}),
      ...(result.depthM === undefined ? {} : { depthM: Math.max(0, result.depthM + displacement) }),
      ...(result.immersionM === undefined ? {} : { immersionM: result.immersionM + displacement }),
      localResidual: ok({
        worldIdentity: binding.worldIdentity,
        recipeGuid: field.recipeGuid,
        recipeVersion: field.recipeVersion,
        bodyGuid: binding.bodyGuid,
        bodyGeneration: binding.bodyGeneration,
        patchGeneration: field.patchGeneration,
        deviceGeneration: field.deviceGeneration,
        sourceSequence: field.sourceSequence,
        sourcePhysicsStep: field.sourcePhysicsStep,
        timeSeconds: field.timeSeconds,
        completedFrame: field.completedFrame,
        ageSeconds: Math.max(0, age),
        simulationTimeSeconds: field.simulationTimeSeconds,
        maximumAgeSeconds: binding.maximumAgeSeconds,
        queryPhysicsStep: native.completedStep,
        queryPhysicsTimeSeconds: native.timeSeconds,
        heightM: displacement,
        weight,
        ...(input.receiver === undefined ? {} : { receiver: input.receiver }),
      }),
    }),
  );
}

function completedResidualClock(
  input: WaterQueryInput,
  field: WaterResidualQueryField,
  binding: WaterResidualQueryBinding,
): Result<
  { readonly age: number; readonly native: NonNullable<WaterQueryInput['nativePhysics']> },
  WaterResidualQueryError
> {
  const native = input.nativePhysics;
  if (
    !native ||
    !Number.isFinite(native.timeSeconds) ||
    !Number.isSafeInteger(native.completedStep)
  )
    return err(residualQueryFailure('native-clock-unavailable'));
  const age = native.timeSeconds - field.timeSeconds;
  if (native.completedStep < field.sourcePhysicsStep)
    return err(residualQueryFailure('future-step'));
  if (age < -1e-7 || age > binding.maximumAgeSeconds)
    return err(residualQueryFailure(age < 0 ? 'future-time' : 'expired', { ageSeconds: age }));
  return ok({ age, native });
}
