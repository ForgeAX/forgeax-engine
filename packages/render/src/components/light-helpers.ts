import { SpawnLightInvalidBoundsError } from '../errors/component-validation';
// @forgeax/engine-render - host-side light helpers (M2 / w12).
//
// Pure-function single-shot conversion helpers for the SpotLight + PointLight
// extract path. Host calls each helper once per light entity per frame; the
// shader then sees only pre-computed `cos*` / `invRangeSquared` values. The
// runtime range owner is the revision-pinned Three r184 squared window; KHR
// values remain an import/reference boundary and are not substituted here.
//
// AC anchors: requirements AC-03 (deg -> rad -> cos host two-step
// conversion) + AC-08 (a + b) (KHR quartic + range = 0 NaN protection
// boundary).
//
// Plan-strategy anchors: D-S2 (cone unit deg API + cos shader optimization
// transparent to AI users) + D-S5 (Layer 1 host-side range = 0 ->
// invRangeSquared = 1e8 protects the 0 * Infinity = NaN intermediate).

import { err, ok, R_MIN, type Result } from '@forgeax/engine-types';

import { ShadowInvalidConfigError } from '../errors/render';
import { DirectionalLight } from './directional-light';
import { DirectionalShadowFilterValue } from './directional-shadow-filter';
import { PointLightShadow } from './point-light-shadow';
import { RectAreaLight } from './rect-area-light';
import { SpotLight } from './spot-light.js';

export type LightValidationError = SpawnLightInvalidBoundsError | ShadowInvalidConfigError;
export type LightValidationResult = Result<void, LightValidationError>;

const RANGE_ZERO_FALLBACK_INV_R2 = 1e8;
const DEG_TO_RAD = Math.PI / 180;
const PCSS_RADIUS_MIN = 0.0001;
const PCSS_RADIUS_MAX = 0.05;
const PCSS_PENUMBRA_MIN = 1;
const PCSS_PENUMBRA_MAX = 64;

/**
 * Convert SpotLight cone half-angle (degrees) to its cosine.
 *
 * Single-shot deg -> rad -> cos conversion executed once per spot light
 * entity per frame on the host; the GPU shader sees only `cosInner` /
 * `cosOuter`. The shader uses a hard step for equal cones and smoothstep
 * for an authored penumbra.
 *
 * @param deg cone half-angle in degrees (component schema field
 *            `innerConeDeg` / `outerConeDeg`)
 * @returns `cos(deg * pi / 180)`
 */
export function degToCos(deg: number): number {
  return Math.cos(deg * DEG_TO_RAD);
}

/**
 * Convert PointLight / SpotLight `range` (meters) to `1 / range^2`.
 *
 * Three-branch fold supplies `1 / range^2` for the Three r184 finite-range
 * window `clamp(1 - (d / range)^4, 0, 1)^2`:
 *
 *   - `range = +Infinity` -> `0` (no truncation; quartic factor collapses
 *     to `1`, falloff reduces to plain `1 / d^2`).
 *   - `range = 0` -> `1e8` (host safety boundary; glTF `range: 0` is mapped
 *     to the no-cutoff `Infinity` value before this helper is called).
 *   - `range > 0` -> `1 / (range * range)` (standard quartic factor).
 *
 * @param range meters (component schema field `range`); `+Infinity` is the
 *              KHR no-truncation default
 * @returns `1 / range^2` with three-branch NaN protection
 */
export function computeInvRangeSquared(range: number): number {
  if (range === Number.POSITIVE_INFINITY) return 0;
  if (range === 0) return RANGE_ZERO_FALLBACK_INV_R2;
  return 1 / (range * range);
}

/**
 * feat-20260709 M2 / D-1: shared zero/missing-direction validate for
 * DirectionalLight + SpotLight. `direction` has no layer-2 default, so an
 * omitted direction lands the array layer-3 all-zero -- the same illegal state
 * as an explicit zero vector. SSOT for the rejection so the two lights cannot
 * drift. Returns the structured error to reject, or `null` when the direction
 * is a valid non-zero vector.
 */
export function validateDirection(
  componentName: 'DirectionalLight' | 'SpotLight',
  direction: ArrayLike<number> | undefined,
): SpawnLightInvalidBoundsError | null {
  const dir = direction;
  if (dir === undefined || ((dir[0] ?? 0) === 0 && (dir[1] ?? 0) === 0 && (dir[2] ?? 0) === 0)) {
    return new SpawnLightInvalidBoundsError(
      componentName,
      'direction',
      dir === undefined ? [0, 0, 0] : [dir[0] ?? 0, dir[1] ?? 0, dir[2] ?? 0],
    );
  }
  return null;
}

const shadowLowerBound = (
  field: string,
  value: number,
  bound: number,
  operator: '>=' | '>',
  hint?: string,
) =>
  err(
    new ShadowInvalidConfigError(
      field,
      value,
      { kind: 'lower-bound', value: bound, operator },
      hint,
    ),
  );

const shadowRange = (field: string, value: number, min: number, max: number, hint?: string) =>
  err(new ShadowInvalidConfigError(field, value, { kind: 'range', min, max }, hint));

const shadowAllowed = (field: string, value: number, values: readonly number[], hint?: string) =>
  err(new ShadowInvalidConfigError(field, value, { kind: 'allowed-values', values }, hint));

const lightBounds = (
  component: ConstructorParameters<typeof SpawnLightInvalidBoundsError>[0],
  field: ConstructorParameters<typeof SpawnLightInvalidBoundsError>[1],
  value: ConstructorParameters<typeof SpawnLightInvalidBoundsError>[2],
) => err(new SpawnLightInvalidBoundsError(component, field, value));

const numField = (data: Readonly<Record<string, unknown>>, key: string, fallback: number): number =>
  (data[key] as number | undefined) ?? fallback;

const F32_MAX = 3.4028234663852886e38;

function validateMapSize(
  data: Readonly<Record<string, unknown>>,
  fallback: number,
): LightValidationResult {
  const mapSize = numField(data, 'mapSize', fallback);
  return !Number.isInteger(mapSize) || mapSize < 1
    ? shadowLowerBound('mapSize', mapSize, 1, '>=')
    : ok(undefined);
}

function validateDirectedLightData(
  componentName: 'DirectionalLight' | 'SpotLight',
  data: Readonly<Record<string, unknown>>,
): LightValidationResult {
  const directionError = validateDirection(
    componentName,
    data.direction as ArrayLike<number> | undefined,
  );
  if (directionError !== null) return err(directionError);
  const contactShadowLength = numField(data, 'contactShadowLength', 0);
  if (!Number.isFinite(contactShadowLength) || contactShadowLength < 0)
    return shadowLowerBound(
      'contactShadowLength',
      contactShadowLength,
      0,
      '>=',
      'a finite value >= 0 (0 disables contact shadows)',
    );
  if (componentName === 'DirectionalLight') {
    const sourceAngle = numField(
      data,
      'sourceAngle',
      DirectionalLight.fields.sourceAngle.default as number,
    );
    if (!Number.isFinite(sourceAngle) || sourceAngle < 0)
      return shadowLowerBound(
        'sourceAngle',
        sourceAngle,
        0,
        '>=',
        'a finite angle in degrees >= 0 (0 is a point light)',
      );
  }
  return ok(undefined);
}

function isNonsingularMat4(matrix: ArrayLike<number>): boolean {
  // Gaussian elimination checks rank without an absolute scale cutoff: valid
  // orthographic cameras may span very small or very large world distances.
  const rows = Float64Array.from(
    { length: 16 },
    (_, i) => matrix[(i % 4) * 4 + Math.floor(i / 4)] as number,
  );
  for (let col = 0; col < 4; col++) {
    const target = col * 4;
    let pivot = target;
    for (let row = col + 1; row < 4; row++) {
      if (Math.abs(rows[row * 4 + col] as number) > Math.abs(rows[pivot + col] as number))
        pivot = row * 4;
    }
    if (rows[pivot + col] === 0) return false;
    for (let lane = col; lane < 4; lane++)
      [rows[pivot + lane], rows[target + lane]] = [
        rows[target + lane] as number,
        rows[pivot + lane] as number,
      ];
    for (let row = col + 1; row < 4; row++) {
      const offset = row * 4;
      const factor = (rows[offset + col] as number) / (rows[target + col] as number);
      for (let lane = col + 1; lane < 4; lane++)
        rows[offset + lane] =
          (rows[offset + lane] as number) - factor * (rows[target + lane] as number);
    }
  }
  return true;
}

const isFiniteF32Vec = (
  values: ArrayLike<number> | undefined,
  len: number,
): values is ArrayLike<number> =>
  values?.length === len && Array.from(values).every((v) => Number.isFinite(Math.fround(v)));

/** Projection and update controls share the same admission in all light families. */
function validateShadowPolicy(
  data: Readonly<Record<string, unknown>>,
  kind: 'directional' | 'point' | 'spot',
): LightValidationResult {
  for (const field of ['shadowProjection', 'shadowBiasMode'] as const) {
    const value = numField(data, field, 0);
    if (value !== 0 && value !== 1) return shadowAllowed(field, value, [0, 1]);
  }
  for (const [field, fallback, min, max] of [
    ['shadowRadius', 1, 0, F32_MAX],
    ['shadowIntensity', 1, 0, 1],
    ['shadowMapAspect', 1, Number.MIN_VALUE, F32_MAX],
    ['shadowRevision', 0, 0, Number.MAX_SAFE_INTEGER],
  ] as const) {
    const value = numField(data, field, fallback);
    if (
      !Number.isFinite(value) ||
      value < min ||
      value > max ||
      (field === 'shadowRevision' && !Number.isSafeInteger(value))
    )
      return shadowRange(field, value, min, max);
  }
  if (kind !== 'directional') {
    const values = kind === 'point' ? [1, 6] : [1, 6, 7];
    const filter = numField(data, 'shadowFilter', 6);
    if (!values.includes(filter)) return shadowAllowed('shadowFilter', filter, values);
  }
  if (data.shadowProjection !== 1) return ok(undefined);
  if (kind === 'point')
    return isFiniteF32Vec(data.shadowPosition as ArrayLike<number> | undefined, 3)
      ? ok(undefined)
      : shadowRange('shadowPosition', 0, -F32_MAX, F32_MAX, 'three finite world-space coordinates');
  const matrix = data.shadowViewProjection as ArrayLike<number> | undefined;
  if (!isFiniteF32Vec(matrix, 16))
    return shadowLowerBound(
      'shadowViewProjection',
      0,
      0,
      '>',
      'a finite nonsingular reverse-Z world-to-clip matrix',
    );
  if (
    !isNonsingularMat4(matrix) ||
    (kind === 'directional' && ([3, 7, 11].some((i) => matrix[i] !== 0) || matrix[15] !== 1))
  )
    return shadowLowerBound(
      'shadowViewProjection',
      0,
      0,
      '>',
      kind === 'directional'
        ? 'a nonsingular orthographic reverse-Z matrix'
        : 'a nonsingular reverse-Z matrix',
    );
  return ok(undefined);
}

/** Validate directional-light payloads at the render owner boundary. */
export function validateDirectionalLightData(
  data: Readonly<Record<string, unknown>>,
): LightValidationResult {
  const directed = validateDirectedLightData('DirectionalLight', data);
  if (!directed.ok || data.castShadow !== true) return directed;
  const f = DirectionalLight.fields;
  const mapOk = validateMapSize(data, f.mapSize.default as number);
  if (!mapOk.ok) return mapOk;
  const policy = validateShadowPolicy(data, 'directional');
  if (!policy.ok) return policy;
  for (const [field, fallback, min, max, integer] of [
    ['cascadeCount', f.cascadeCount.default as number, 1, 4, true],
    ['splitLambda', f.splitLambda.default as number, 0, 1, false],
    ['cascadeBlend', 0.2, 0, 0.5, false],
  ] as const) {
    const value = numField(data, field, fallback);
    if (value < min || value > max || (integer && !Number.isInteger(value)))
      return shadowRange(field, value, min, max);
  }
  const shadowDistance = numField(data, 'shadowDistance', f.shadowDistance.default as number);
  if (shadowDistance <= 0) return shadowLowerBound('shadowDistance', shadowDistance, 0, '>');
  const shadowFilter = numField(data, 'shadowFilter', f.shadowFilter.default as number);
  const allowedFilters = Object.values(DirectionalShadowFilterValue);
  if (!Number.isFinite(shadowFilter) || !allowedFilters.includes(shadowFilter as never))
    return shadowAllowed(
      'shadowFilter',
      shadowFilter,
      allowedFilters,
      'one of [pcf1, pcf3, pcf5, pcssMedium, pcssHigh, pcfVogel, pcfSoft, variance]',
    );
  if (
    shadowFilter === DirectionalShadowFilterValue.pcssMedium ||
    shadowFilter === DirectionalShadowFilterValue.pcssHigh
  ) {
    const shadowAngularRadius = numField(data, 'shadowAngularRadius', 0.00465);
    // ECS stores this field as f32; both authored endpoints round outward.
    // Accept their stored representations, but not the adjacent out-of-range f32.
    if (
      !Number.isFinite(shadowAngularRadius) ||
      shadowAngularRadius < Math.fround(PCSS_RADIUS_MIN) ||
      shadowAngularRadius > Math.fround(PCSS_RADIUS_MAX)
    )
      return shadowRange(
        'shadowAngularRadius',
        shadowAngularRadius,
        PCSS_RADIUS_MIN,
        PCSS_RADIUS_MAX,
      );
    const maxPenumbraTexels = numField(data, 'maxPenumbraTexels', 32);
    if (
      !Number.isInteger(maxPenumbraTexels) ||
      maxPenumbraTexels < PCSS_PENUMBRA_MIN ||
      maxPenumbraTexels > PCSS_PENUMBRA_MAX
    )
      return shadowRange(
        'maxPenumbraTexels',
        maxPenumbraTexels,
        PCSS_PENUMBRA_MIN,
        PCSS_PENUMBRA_MAX,
        'a finite integer in [1, 64]',
      );
  }
  return ok(undefined);
}

/** Three light.distance selects the shadow far plane; unlimited lights use camera.far. */
export function resolvePunctualShadowFarPlane(
  range: number,
  nearPlane: number,
  fallback: number,
): Result<number, ShadowInvalidConfigError> {
  if (!Number.isFinite(nearPlane) || nearPlane <= 0)
    return shadowLowerBound('nearPlane', nearPlane, 0, '>', 'a finite value > 0');
  const farPlane = Number.isFinite(range) && range > 0 ? range : fallback;
  if (!Number.isFinite(farPlane) || farPlane <= nearPlane)
    return shadowLowerBound(
      'farPlane',
      farPlane,
      nearPlane,
      '>',
      'a finite far plane beyond nearPlane; reduce nearPlane for short-range lights',
    );
  return ok(farPlane);
}

function validatePunctualShadowData(
  data: Readonly<Record<string, unknown>>,
  component: typeof PointLightShadow | typeof SpotLight,
  range: number,
): LightValidationResult {
  const policy = validateShadowPolicy(data, component === PointLightShadow ? 'point' : 'spot');
  if (!policy.ok) return policy;
  const f = component.fields;
  const mapOk = validateMapSize(data, f.mapSize.default as number);
  if (!mapOk.ok) return mapOk;
  const projection = resolvePunctualShadowFarPlane(
    range,
    numField(data, 'nearPlane', f.nearPlane.default as number),
    numField(data, 'farPlane', f.farPlane.default as number),
  );
  if (!projection.ok) return projection;
  const pcfKernelSize = numField(data, 'pcfKernelSize', 3);
  if (!Number.isFinite(pcfKernelSize) || pcfKernelSize < 1)
    return shadowLowerBound(
      'pcfKernelSize',
      pcfKernelSize,
      1,
      '>=',
      'a finite footprint diameter >= 1',
    );
  return ok(undefined);
}

/** Validate spot-light payloads at the render owner boundary. */
export function validateSpotLightData(
  data: Readonly<Record<string, unknown>>,
): LightValidationResult {
  const directed = validateDirectedLightData('SpotLight', data);
  if (!directed.ok) return directed;
  const f = SpotLight.fields;
  const range = numField(data, 'range', f.range.default as number);
  if (typeof range !== 'number' || Number.isNaN(range) || range < 0)
    return lightBounds('SpotLight', 'range', range);
  const innerConeDeg = numField(data, 'innerConeDeg', f.innerConeDeg.default as number);
  const outerConeDeg = numField(data, 'outerConeDeg', f.outerConeDeg.default as number);
  if (!Number.isFinite(outerConeDeg) || outerConeDeg <= 0 || outerConeDeg > 90)
    return lightBounds('SpotLight', 'outerNinety', outerConeDeg);
  if (!Number.isFinite(innerConeDeg) || innerConeDeg < 0 || outerConeDeg < innerConeDeg)
    return lightBounds('SpotLight', 'innerOuter', outerConeDeg);
  return data.castShadow === true
    ? validatePunctualShadowData(data, SpotLight, range)
    : ok(undefined);
}

/** Validate point-light shadow payloads at the render owner boundary. */
export function validatePointLightShadowData(
  data: Readonly<Record<string, unknown>>,
): LightValidationResult {
  return validatePunctualShadowData(data, PointLightShadow, Infinity);
}

/** Validate rectangular area-light authoring facts before renderer admission. */
export function validateRectAreaLightData(
  data: Readonly<Record<string, unknown>>,
): LightValidationResult {
  const intensity = numField(data, 'intensity', 1);
  if (typeof intensity !== 'number' || !Number.isFinite(intensity) || intensity < 0)
    return lightBounds('RectAreaLight', 'intensity', intensity);
  const color = (data.color as ArrayLike<number> | undefined) ?? [1, 1, 1];
  if (
    color.length !== 3 ||
    Array.from(color).some((v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0)
  )
    return lightBounds('RectAreaLight', 'color', Array.from(color));
  for (const field of ['width', 'height', 'range'] as const) {
    const value = numField(data, field, RectAreaLight.fields[field].default as number);
    if (
      typeof value !== 'number' ||
      Number.isNaN(value) ||
      value <= 0 ||
      (field !== 'range' && !Number.isFinite(value))
    )
      return lightBounds('RectAreaLight', field, value);
  }
  return ok(undefined);
}

/** Validate the fixed 27-value SH payload and minimum finite radius. */
export function validateLightProbeData(
  data: Readonly<Record<string, unknown>>,
): LightValidationResult {
  const irradiance = data.irradiance as ArrayLike<number> | undefined;
  if (
    irradiance?.length !== 27 ||
    Array.from(irradiance).some((v) => typeof v !== 'number' || !Number.isFinite(v))
  )
    return lightBounds(
      'LightProbe',
      'irradiance',
      irradiance === undefined ? [] : Array.from(irradiance),
    );
  const radius = numField(data, 'radius', R_MIN);
  if (typeof radius !== 'number' || !Number.isFinite(radius) || radius < R_MIN)
    return lightBounds('LightProbe', 'radius', radius);
  return ok(undefined);
}
