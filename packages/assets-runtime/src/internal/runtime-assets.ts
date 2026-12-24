import type { AssetHandle, AssetReferenceOwner, Result } from '@forgeax/engine-types';
import type { AssetRegistry } from '../asset-registry';
import type { CatalogSource } from '../catalog-source';
import { type MeshRange, prepareRuntimeMeshRanges } from '../runtime-mesh';
import type { AssetRecords } from './asset-records';
import type { AdoptedAssetSource, AssetSource } from './asset-source';
import type { DecoderRegistry } from './decoder-registry';

interface RuntimeAssetOwner {
  readonly records: AssetRecords;
  readonly sources: Map<string, AssetHandle>;
  readonly origins: Map<number, AdoptedAssetSource>;
  readonly decoders: DecoderRegistry;
  materialDeclaration(payload: object): object | undefined;
  source(): AssetSource | undefined;
  ownsPublicationReads(): boolean;
  ownsSnapshot(): boolean;
}

const key = Symbol.for('forgeax.assets.runtime-records');
const unwrapOwnerSymbol = Symbol.for('forgeax.assets.unwrap-runtime-owner');
const realm = globalThis as typeof globalThis & { [key: symbol]: unknown };
if (realm[key] === undefined) realm[key] = new WeakMap<object, RuntimeAssetOwner>();
const owners = realm[key] as WeakMap<object, RuntimeAssetOwner>;

function resolveRuntimeOwnerObject(owner: object | undefined): object | undefined {
  if (owner === undefined) return undefined;
  if (owners.has(owner)) return owner;
  const unwrap = (owner as unknown as Record<symbol, (() => object) | undefined>)[
    unwrapOwnerSymbol
  ];
  if (typeof unwrap === 'function') {
    const raw = unwrap.call(owner);
    if (raw !== undefined && owners.has(raw)) return raw;
  }
  return undefined;
}

function getRuntimeOwner(owner: object | undefined): RuntimeAssetOwner | undefined {
  const raw = resolveRuntimeOwnerObject(owner);
  return raw === undefined ? undefined : owners.get(raw);
}

export function installRuntimeAssets(owner: object, runtime: RuntimeAssetOwner): void {
  if (owners.has(owner)) throw new TypeError('runtime asset owner is already installed');
  owners.set(owner, runtime);
  Object.defineProperty(owner, unwrapOwnerSymbol, {
    value: () => owner,
    configurable: true,
  });
}

/** Fixed publication preparation uses the same installed domain decoders as ordinary loads. */
export function runtimeAssetDecoders(owner: AssetReferenceOwner): DecoderRegistry {
  const decoders = getRuntimeOwner(owner)?.decoders;
  if (decoders === undefined) throw new TypeError('a runtime asset owner is required');
  return decoders;
}

/** Only the original snapshot provider may supply current records for synchronous copies. */
export function runtimeAssets(owner: object, access: 'direct-snapshot'): AssetRecords | undefined;
/** Package-internal borrowed reads. Public Registry reads always return owned copies. */
export function runtimeAssets(owner: AssetReferenceOwner | undefined): AssetRecords;
export function runtimeAssets(
  owner: object | undefined,
  access?: 'direct-snapshot',
): AssetRecords | undefined {
  if (access === 'direct-snapshot') {
    // Proxies can synthesize handles. Never unwrap them or bypass custom snapshots.
    const runtime = owner && owners.get(owner);
    return runtime?.ownsSnapshot?.() ? runtime.records : undefined;
  }
  const records = getRuntimeOwner(owner)?.records;
  if (records === undefined) throw new TypeError('a runtime asset owner is required');
  return records;
}

/** Identity of the admitted fields and passes. Value-only patches retain their declaration. */
export function runtimeMaterialDeclaration(
  owner: AssetReferenceOwner,
  payload: object,
): object | undefined {
  return getRuntimeOwner(owner)?.materialDeclaration(payload);
}

/** Commit admitted mesh content ranges with a producer's existing asset adoption. */
export function adoptWithMeshRanges<T, E>(
  owner: AssetReferenceOwner,
  adopt: () => Result<T, E>,
  edits: () =>
    | readonly {
        readonly handle: AssetHandle<'mesh'>;
        readonly input: readonly MeshRange[];
      }[]
    | undefined,
) {
  return runtimeAssets(owner).adoptClosure(adopt, {
    edits,
    prepare: prepareRuntimeMeshRanges,
  });
}

/** Borrow a source identity already adopted by this owner; it grants no new hold. */
export function runtimeAssetReference(
  owner: AssetReferenceOwner,
  guid: string,
): AssetHandle | undefined {
  return getRuntimeOwner(owner)?.sources.get(guid.toLowerCase());
}

/** Narrow the World reference seam to its installed runtime service for domain work. */
export function runtimeAssetRegistry(owner: AssetReferenceOwner | undefined): AssetRegistry {
  const raw = resolveRuntimeOwnerObject(owner);
  if (raw === undefined) throw new TypeError('a runtime asset owner is required');
  return raw as AssetRegistry;
}

export function runtimeAssetSource(owner: AssetReferenceOwner, handle: number): string | undefined {
  return getRuntimeOwner(owner)?.origins.get(handle)?.guid;
}

/**
 * Give a handle received from another registry the GUID it has at its source, so a reference by
 * GUID resolves here. A handle this registry loaded itself keeps the origin it was loaded with.
 */
export function bindReceivedAsset(
  owner: AssetReferenceOwner,
  handle: AssetHandle,
  guid: string,
  kind: string,
): void {
  const runtime = getRuntimeOwner(owner);
  if (runtime === undefined) return;
  const key = guid.toLowerCase();
  runtime.sources.set(key, handle);
  const origin = runtime.origins.get(handle as number);
  if (origin !== undefined && origin.received !== true) return;
  runtime.origins.set(handle as number, {
    guid: key,
    kind,
    revision: 0,
    source: undefined,
    publication: undefined,
    contentKey: undefined,
    received: true,
  });
}

/** Withdraw the identity `bindReceivedAsset` gave a handle. */
export function unbindReceivedAsset(
  owner: AssetReferenceOwner,
  handle: AssetHandle,
  guid: string,
): void {
  const runtime = getRuntimeOwner(owner);
  if (runtime === undefined) return;
  const key = guid.toLowerCase();
  if (runtime.sources.get(key) === handle) runtime.sources.delete(key);
  if (runtime.origins.get(handle as number)?.received === true) {
    runtime.origins.delete(handle as number);
  }
}

/** The accepted Catalog owner, without taking a directory snapshot. */
export function runtimeAssetCatalog(
  owner: AssetReferenceOwner,
): AssetSource['catalog'] | undefined {
  return getRuntimeOwner(owner)?.source()?.catalog;
}

/** Ask the installed owner, even when this package entry has its own class copy. */
export function runtimeAssetOwnsPublicationReads(owner: AssetReferenceOwner): boolean {
  return owners.get(owner)?.ownsPublicationReads?.() === true;
}

/** Reuse I/O only within the exact active source transport owner. */
export function runtimeSourceReader(
  owner: AssetReferenceOwner | undefined,
  catalog: CatalogSource,
): AssetSource | undefined {
  const source = owner === undefined ? undefined : owners.get(owner)?.source();
  return source?.catalogSource === catalog ? source : undefined;
}
