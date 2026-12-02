import type { AssetGuid as EngineAssetGuid } from '@forgeax/engine-types';
import { AssetGuid } from './guid.js';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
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

/** Normalize values for deterministic JSON hashing (byte arrays, sorted keys, no undefined). */
export function canonicalJsonValue(value: unknown): unknown {
  if (value instanceof Uint8Array) return [...value];
  if (Array.isArray(value)) return value.map(canonicalJsonValue);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([a], [b]) => compareCanonicalStrings(a, b))
        .map(([key, entry]) => [key, canonicalJsonValue(entry)]),
    );
  return value;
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
