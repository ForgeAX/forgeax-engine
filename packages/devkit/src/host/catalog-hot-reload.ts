import { type AssetRegistry, defineAssetKind } from '@forgeax/engine-assets-runtime';
import type {
  AssetPublicationEnvelope,
  AssetPublicationTuple,
  CatalogDelta,
} from '@forgeax/engine-types';
import type { HostTransportClient } from './transport.js';

export const DEV_CATALOG_PUBLISHED_TOPIC = 'forgeax:devkit:catalog-published';

export interface DevCatalogHotReloadOptions {
  readonly transport?: HostTransportClient | undefined;
  readonly invalidateCatalogCache?: (() => void) | undefined;
  readonly onReload?: ((guid: string) => void) | undefined;
}

type PublicationSummary = Partial<AssetPublicationTuple & AssetPublicationEnvelope>;

function isRuntimePackCatalogEntry(
  entry: { readonly packageUrl?: string | undefined } | undefined,
): boolean {
  const url = entry?.packageUrl;
  return (
    typeof url === 'string' &&
    (url.startsWith('https://runtime-pack.invalid/') || url.startsWith('forgeax-runtime-pack://'))
  );
}

function samePublication(
  current: PublicationSummary | undefined,
  catalog: PublicationSummary | undefined,
): boolean {
  if (current === undefined || catalog === undefined) return false;
  return (
    current.generation === catalog.generation &&
    current.digest === catalog.digest &&
    current.outputSetDigest === catalog.outputSetDigest &&
    (current.sourceRevision === undefined ||
      catalog.sourceRevision === undefined ||
      current.sourceRevision === catalog.sourceRevision)
  );
}

/**
 * Subscribe a development AssetRegistry to Pack catalog updates so pure-asset
 * edits on disk immediately refresh resident entries without restarting Play:
 * - Unreferenced cached assets are evicted via `unload(guid)` so the next read
 *   or `inspectAsset` decodes the newly published generation.
 * - Actively held assets (such as live Play rendering handles) are reloaded in
 *   place via `reload(handle, { conflict: 'overwrite' })`.
 */
export function attachDevCatalogHotReload(
  assets: AssetRegistry,
  options: DevCatalogHotReloadOptions = {},
): () => void {
  let disposed = false;
  let queue: Promise<void> = Promise.resolve();
  let pendingCount = 0;

  const refreshResident = async (
    changedGuids: readonly string[] | undefined,
    removedGuids: readonly string[],
  ): Promise<void> => {
    if (disposed) return;
    const resident = new Map<string, string>();
    for (const entry of assets.inspect().assets) {
      resident.set(entry.guid.toLowerCase(), entry.kind);
    }
    for (const guid of removedGuids) {
      if (disposed) return;
      if (resident.has(guid.toLowerCase())) {
        assets.unload(guid);
        resident.delete(guid.toLowerCase());
      }
    }
    const candidates = changedGuids === undefined ? [...resident.keys()] : changedGuids;
    const seen = new Set<string>();
    for (const rawGuid of candidates) {
      if (disposed) return;
      const key = rawGuid.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      const kind = resident.get(key);
      if (kind === undefined) continue;

      const catalogEntry = assets.catalogEntry(rawGuid) ?? assets.catalogEntry(key);
      // Runtime-pack publications retain live resident content until explicit reload/reopen.
      if (isRuntimePackCatalogEntry(catalogEntry)) continue;
      const catalogPub = catalogEntry?.publication;

      // Evict unreferenced cached entries directly (e.g. projectTarget after inspectAsset).
      const unloaded = assets.unload(rawGuid);
      if (unloaded.ok && unloaded.value) continue;

      // Actively held entry (e.g. live Play handle): reload in place when stale.
      const loaded = await assets.load(rawGuid, defineAssetKind(kind));
      if (!loaded.ok) continue;
      const handle = loaded.value;
      try {
        const currentSource = assets.source(handle);
        const currentPub = currentSource.ok ? currentSource.value?.publication : undefined;
        if (catalogPub !== undefined && samePublication(currentPub, catalogPub)) {
          continue;
        }
        const reloaded = await assets.reload(handle, { conflict: 'overwrite' });
        if (reloaded.ok) options.onReload?.(rawGuid);
      } finally {
        assets.release(handle);
      }
    }
  };

  const enqueue = (task: () => Promise<void>): void => {
    pendingCount += 1;
    queue = queue
      .catch(() => {})
      .then(async () => {
        if (disposed) return;
        try {
          await task();
        } catch {
          // Development hot-reload failures stay non-fatal to preserve last-known-good rendering.
        }
      })
      .finally(() => {
        pendingCount -= 1;
      });
  };

  const unsubscribeCatalog = assets.subscribeCatalog((delta: CatalogDelta) => {
    if (disposed || delta.authority === 'degraded') return;
    const changed = [...delta.added, ...delta.changed]
      .filter((entry) => !isRuntimePackCatalogEntry(entry))
      .map((entry) => String(entry.guid));
    const removed = delta.removed.map((guid) => String(guid));
    if (changed.length === 0 && removed.length === 0) return;
    enqueue(() => refreshResident(changed, removed));
  });

  const unsubscribeTransport = options.transport?.subscribe(DEV_CATALOG_PUBLISHED_TOPIC, () => {
    if (disposed) return;
    enqueue(async () => {
      options.invalidateCatalogCache?.();
      const reconciled = await assets.reconcileCatalog();
      if (!reconciled.ok || disposed) return;
      await refreshResident(undefined, []);
    });
  });

  const rawEnumerate = assets.enumerateCatalog.bind(assets);
  assets.enumerateCatalog = async () => {
    while (pendingCount > 0) {
      await queue;
    }
    return rawEnumerate();
  };

  return () => {
    disposed = true;
    unsubscribeCatalog();
    unsubscribeTransport?.();
    assets.enumerateCatalog = rawEnumerate;
  };
}
