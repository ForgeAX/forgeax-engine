// biome-ignore lint/suspicious/noExplicitAny: closed-schema validation narrows dynamic records field by field
export type ValidationRecord = Record<string, any>;
export type ValidationRule = (value: unknown) => boolean;

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const asRecord = (value: unknown): ValidationRecord | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as ValidationRecord)
    : undefined;

export const isRecord = (value: unknown): value is ValidationRecord =>
  asRecord(value) !== undefined;

export function mergeDefined(
  ...sources: readonly (Readonly<Record<string, unknown>> | undefined)[]
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const source of sources) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}

export function fieldsOf(rule: ValidationRule, names: string): Record<string, ValidationRule> {
  const fields: Record<string, ValidationRule> = {};
  for (const name of names.split(' ')) {
    if (name) fields[name] = rule;
  }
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
    intRange(min, max)(value) && ((value as number) & ((value as number) - 1)) === 0;

export const u32: ValidationRule = intRange(0, 0xffffffff);
export const bool = (value: unknown): value is boolean => typeof value === 'boolean';
export const hasText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;
export const guid = (value: unknown): value is string =>
  typeof value === 'string' && GUID_RE.test(value);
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
  return Array.isArray(value) && value.length === size && value.every(finite);
}

export const vec =
  (size: number, item: ValidationRule = finite): ValidationRule =>
  (value) =>
    Array.isArray(value) && value.length === size && value.every(item);

export const positiveVec2 = vec(2, positive);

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
