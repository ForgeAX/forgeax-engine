import { requireWaterValue } from './required-value.js';

// Dynamic fields are read only behind object and closed-key schema checks.
// biome-ignore lint/suspicious/noExplicitAny: closed-schema validation narrows dynamic records field by field
export type ValidationRecord = Record<string, any>;
export type ValidationRule = (value: unknown) => boolean;

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_RE = /^[0-9a-f]{64}$/i;

export const asRecord = (value: unknown): ValidationRecord | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as ValidationRecord)
    : undefined;
export const isRecord = (value: unknown): value is ValidationRecord =>
  asRecord(value) !== undefined;
const keyListCache = new Map<string, readonly string[]>();
function resolveKeyList(keys: readonly string[] | string): readonly string[] {
  if (typeof keys !== 'string') return keys;
  let cached = keyListCache.get(keys);
  if (cached === undefined) {
    cached = keys.split(' ').filter(Boolean);
    keyListCache.set(keys, cached);
  }
  return cached;
}

export function closedKeys(
  value: unknown,
  keys: readonly string[] | string,
): value is ValidationRecord {
  const record = asRecord(value);
  if (!record) return false;
  const allowed = resolveKeyList(keys);
  for (const key in record) {
    if (Object.hasOwn(record, key) && !allowed.includes(key)) return false;
  }
  return true;
}

export function fieldsOf(rule: ValidationRule, names: string): Record<string, ValidationRule> {
  const fields: Record<string, ValidationRule> = {};
  for (const name of resolveKeyList(names)) fields[name] = rule;
  return fields;
}

export const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
export const positive = (value: unknown): value is number => finite(value) && value > 0;
export const nonnegative = (value: unknown): value is number => finite(value) && value >= 0;
export const gpuFinite = (value: unknown): value is number =>
  finite(value) && Number.isFinite(Math.fround(value));
export const gpuPositive = (value: unknown): value is number =>
  gpuFinite(value) && Math.fround(value) > 0;
export const gpuNonneg = (value: unknown): value is number => gpuFinite(value) && value >= 0;

export const numRange =
  (min: number, max: number, openMin = false, openMax = false): ValidationRule =>
  (value) =>
    finite(value) &&
    (openMin ? value > min : value >= min) &&
    (openMax ? value < max : value <= max);
export const intRange =
  (min: number, max: number): ValidationRule =>
  (value) =>
    typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
export const safeInt =
  (min = 0, max = Number.MAX_SAFE_INTEGER): ValidationRule =>
  (value) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
export const pow2 =
  (min: number, max: number): ValidationRule =>
  (value) =>
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= min &&
    value <= max &&
    (value & (value - 1)) === 0;
export const u32: ValidationRule = intRange(0, 0xffffffff);

export const bool = (value: unknown): value is boolean => typeof value === 'boolean';
export const str = (value: unknown): value is string => typeof value === 'string';
export const hasText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;
export const trimmedText = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;
export const guid = (value: unknown): value is string =>
  typeof value === 'string' && GUID_RE.test(value);
export const sha256Hex = (value: unknown): value is string =>
  typeof value === 'string' && SHA256_RE.test(value);
export const lit =
  (expected: unknown): ValidationRule =>
  (value) =>
    value === expected;
export const enumOf =
  <T extends readonly unknown[]>(...values: T): ValidationRule =>
  (value) =>
    values.includes(value);
export const opt =
  (rule: ValidationRule): ValidationRule =>
  (value) =>
    value === undefined || rule(value);
export const nullable =
  (rule: ValidationRule): ValidationRule =>
  (value) =>
    value === null || rule(value);
export const anyVal: ValidationRule = () => true;

export function finiteVec(value: unknown, size: number): value is readonly number[] {
  if (!Array.isArray(value) || value.length !== size) return false;
  for (let index = 0; index < size; index++) if (!finite(value[index])) return false;
  return true;
}
export const vec =
  (size: number, item: ValidationRule = finite): ValidationRule =>
  (value) =>
    Array.isArray(value) && value.length === size && value.every(item);
export const arr =
  (item: ValidationRule, min = 0, max = Number.POSITIVE_INFINITY): ValidationRule =>
  (value) =>
    Array.isArray(value) && value.length >= min && value.length <= max && value.every(item);

function recordSchema(
  fields: Readonly<Record<string, ValidationRule>>,
  closed: boolean,
  extra?: (record: ValidationRecord) => boolean,
): (value: unknown) => value is ValidationRecord {
  const entries = Object.entries(fields);
  return (value: unknown): value is ValidationRecord => {
    const record = asRecord(value);
    if (!record) return false;
    if (closed) {
      for (const key in record) {
        if (Object.hasOwn(record, key) && !Object.hasOwn(fields, key)) return false;
      }
    }
    for (const [key, rule] of entries) {
      if (!rule(Object.hasOwn(record, key) ? record[key] : undefined)) return false;
    }
    return extra === undefined || extra(record);
  };
}
export const closedRecord = (
  fields: Readonly<Record<string, ValidationRule>>,
  extra?: (record: ValidationRecord) => boolean,
) => recordSchema(fields, true, extra);
export const openRecord = (
  fields: Readonly<Record<string, ValidationRule>>,
  extra?: (record: ValidationRecord) => boolean,
) => recordSchema(fields, false, extra);

export function isInvertibleAffineMatrix(
  matrix: unknown,
  affineTolerance: number,
  requireXZDeterminant = false,
): boolean {
  if (!finiteVec(matrix, 16)) return false;
  if (
    Math.abs(requireWaterValue(matrix[3])) > affineTolerance ||
    Math.abs(requireWaterValue(matrix[7])) > affineTolerance ||
    Math.abs(requireWaterValue(matrix[11])) > affineTolerance ||
    Math.abs(requireWaterValue(matrix[15]) - 1) > affineTolerance
  )
    return false;
  const a = requireWaterValue(matrix[0]),
    d = requireWaterValue(matrix[1]),
    g = requireWaterValue(matrix[2]);
  const b = requireWaterValue(matrix[4]),
    e = requireWaterValue(matrix[5]),
    h = requireWaterValue(matrix[6]);
  const c = requireWaterValue(matrix[8]),
    f = requireWaterValue(matrix[9]),
    i = requireWaterValue(matrix[10]);
  const det = a * (e * i - h * f) + d * (h * c - b * i) + g * (b * f - e * c);
  if (!Number.isFinite(det) || Math.abs(det) <= 1e-12) return false;
  if (!requireXZDeterminant) return true;
  const xzDet = a * i - c * g;
  return Number.isFinite(xzDet) && Math.abs(xzDet) > 1e-12;
}
