import { type AssetGuid as EngineAssetGuid, encodeBase64 } from '@forgeax/engine-types';
import { AssetGuid } from './guid.js';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
export const hasText = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0;
export const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string');
export const isSha256Digest = (value: unknown): value is string =>
  typeof value === 'string' && /^sha256:[0-9a-f]{64}$/i.test(value);

/** Locale-independent lexicographic ordering for canonical publication digests. */
export function compareCanonicalStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function normalizeCanonicalJson(value: unknown, base64Bytes: boolean): unknown {
  if (value instanceof Uint8Array) return base64Bytes ? encodeBase64(value) : [...value];
  if (Array.isArray(value)) return value.map((item) => normalizeCanonicalJson(item, base64Bytes));
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => compareCanonicalStrings(a, b))
        .map(([key, entry]) => [key, normalizeCanonicalJson(entry, base64Bytes)]),
    );
  return value;
}

/** Normalize values for deterministic JSON hashing (byte arrays, sorted keys, no undefined). */
export function canonicalJsonValue(value: unknown): unknown {
  return normalizeCanonicalJson(value, false);
}

/** Normalize values for deterministic JSON hashing with base64-encoded Uint8Arrays. */
export function canonicalJsonValueBase64(value: unknown): unknown {
  return normalizeCanonicalJson(value, true);
}

/** Batch dense numeric runs in JSON array serialization without allocating array-sized strings. */
export function writeJsonNumericArray(
  input: readonly unknown[],
  emit: (chunk: string) => void,
  emitOther: (item: unknown, index: number, present: boolean) => void,
  preserveHoles = false,
): void {
  emit('[');
  const numbers: number[] = [];
  Object.setPrototypeOf(numbers, null);
  let runStart = 0;
  const flush = () => {
    emit(`${runStart > 0 ? ',' : ''}${JSON.stringify(numbers).slice(1, -1)}`);
    numbers.length = 0;
  };
  const length = input.length;
  for (let index = 0; index < length; index++) {
    const present = !preserveHoles || index in input;
    const item = present ? input[index] : undefined;
    if (typeof item === 'number') {
      if (numbers.length === 0) runStart = index;
      numbers[numbers.length] = item;
      if (numbers.length === 1024) flush();
      continue;
    }
    if (numbers.length > 0) flush();
    if (index > 0) emit(',');
    emitOther(item, index, present);
  }
  if (numbers.length > 0) flush();
  emit(']');
}

/** Normalize authoring values for JSON serialization (16-byte GUIDs formatted as UUID strings). */
export function guidJsonValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return AssetGuid.format(value as EngineAssetGuid);
  if (Array.isArray(value)) return value.map(guidJsonValue);
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, guidJsonValue(item)]),
    );
  return value;
}
