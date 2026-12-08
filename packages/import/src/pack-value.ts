import { AssetGuid } from '@forgeax/engine-pack/guid';
import {
  type ArtifactDescriptor,
  type AssetGuid as AssetGuidType,
  type AssetRef,
  type ImportedArtifactBody,
  type ImportProduct,
  isDeepFrozenJson,
} from '@forgeax/engine-types';
import type { DdcPack, RunImportMeta } from './import-runner.js';
import { projectMaterialPayloadTransport } from './material-pack-transport.js';

export function need<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) throw new TypeError(message);
  return value;
}

export function mergeUniqueRefs(base: readonly AssetRef[], extra: readonly AssetRef[]): AssetRef[] {
  const merged = [...base];
  const seen = lowerGuidSet(base.map((ref) => ref.guid));
  for (const ref of extra) {
    const key = ref.guid.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(ref);
  }
  return merged;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function defined<T extends Record<string, unknown>>(
  values: T,
): { [K in keyof T]?: Exclude<T[K], undefined> } {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) if (v !== undefined) out[k] = v;
  return out as { [K in keyof T]?: Exclude<T[K], undefined> };
}

export function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function parseAssetGuid(value: AssetGuidType | string): AssetGuidType {
  if (typeof value !== 'string') return value;
  const parsed = AssetGuid.parse(value);
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
}

export function guidKey(guid: AssetGuidType | string): string {
  return (typeof guid === 'string' ? guid : AssetGuid.format(guid)).toLowerCase();
}

export function lowerGuidSet(guids: Iterable<string> = []): Set<string> {
  const set = new Set<string>();
  for (const guid of guids) set.add(guid.toLowerCase());
  return set;
}

export function lowerKindMap(kinds?: Iterable<readonly [string, string]>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [guid, kind] of kinds ?? []) map.set(guid.toLowerCase(), kind);
  return map;
}

export function buildArtifactDescriptor(
  path: string,
  bytes: Uint8Array,
  mediaType: string,
  digest: string,
  extras: {
    readonly contentEncoding?: ArtifactDescriptor['contentEncoding'];
    readonly delivery?: ImportedArtifactBody['delivery'];
    readonly assetCodec?: ImportedArtifactBody['assetCodec'];
  } = {},
): ArtifactDescriptor {
  return {
    path,
    mediaType,
    byteLength: bytes.byteLength,
    integrity: { algorithm: 'sha256' as const, digest },
    ...defined(extras),
  };
}

/**
 * Shared digest and Pack projection: supported numeric views become arrays,
 * rather than the indexed objects that JSON.stringify produces for native views.
 * Objects and arrays remain owned copies; primitive values need no view checks.
 */
export function normaliseForPack(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  // Deep-frozen JSON holds no byte views and cannot change: share it as is, so
  // later digests keep seeing one object.
  if (Object.isFrozen(value) && isDeepFrozenJson(value)) return value;
  if (
    ArrayBuffer.isView(value) &&
    !(value instanceof DataView) &&
    !(value instanceof BigInt64Array) &&
    !(value instanceof BigUint64Array)
  ) {
    return Array.from(value as unknown as ArrayLike<number>);
  }
  if (Array.isArray(value)) return value.map(normaliseForPack);
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, entry]) => [
      key,
      normaliseForPack(entry),
    ]),
  );
}

function defaultImportPackPayload(asset: ImportProduct<unknown>['assets'][number]): unknown {
  return asset.kind === 'material'
    ? projectMaterialPayloadTransport(asset.payload, asset.artifacts)
    : asset.payload;
}

/** Project validated producer assets to the canonical logical Pack v2 document. */
export function projectImportPack(
  product: Pick<ImportProduct<unknown>, 'assets'>,
  meta?: RunImportMeta,
  payload: (asset: ImportProduct<unknown>['assets'][number]) => unknown = defaultImportPackPayload,
): DdcPack {
  const declarations = meta && new Map(meta.subAssets.map((asset) => [asset.guid, asset]));
  return {
    schemaVersion: '2.0.0',
    kind: 'internal-text-package',
    ...defined({
      packageId: meta?.packageId,
      provenance: meta?.provenance,
      revision: meta?.revision,
      diagnostics: meta?.diagnostics,
    }),
    assets: product.assets.map((asset) => {
      const decl = declarations?.get(asset.guid);
      return {
        guid: asset.guid,
        kind: asset.kind,
        ...defined({
          sourceIndex: decl?.sourceIndex,
          sourceKey: decl?.sourceKey,
          relations: decl?.relations,
          name: asset.name,
        }),
        payload: normaliseForPack(payload(asset)) as Record<string, unknown>,
        refs: asset.refs.map((reference) => reference.guid),
        artifacts: asset.artifacts,
      };
    }),
  };
}
