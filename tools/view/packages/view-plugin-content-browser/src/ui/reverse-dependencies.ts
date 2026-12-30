import type { CBAsset } from './types';

export interface CatalogDependencyInput {
  readonly guid: string;
  readonly refs?: readonly string[];
}

const CONSUMER_KIND_ORDER: Readonly<Record<string, number>> = {
  material: 0,
  'cloud-material-instance': 1,
  mesh: 2,
  scene: 3,
};

/** Derive `guid -> referencingGuids[]` strictly from authoritative Pack Catalog edges. */
export function buildReverseDependencyMap(
  entries: readonly CatalogDependencyInput[],
): Map<string, string[]> {
  const reverse = new Map<string, Set<string>>();
  for (const entry of entries) {
    const consumer = entry.guid;
    if (!consumer || !Array.isArray(entry.refs)) continue;
    for (const ref of entry.refs) {
      if (typeof ref !== 'string' || !ref || ref === consumer) continue;
      let consumers = reverse.get(ref);
      if (!consumers) {
        consumers = new Set<string>();
        reverse.set(ref, consumers);
      }
      consumers.add(consumer);
    }
  }
  const result = new Map<string, string[]>();
  for (const [guid, consumers] of reverse.entries()) {
    result.set(guid, [...consumers].sort((a, b) => a.localeCompare(b)));
  }
  return result;
}

export function collectReverseConsumers(
  targetGuid: string,
  reverseMap: ReadonlyMap<string, readonly string[]>,
  assets: readonly CBAsset[],
): CBAsset[] {
  const consumerGuids = reverseMap.get(targetGuid);
  if (!consumerGuids || consumerGuids.length === 0) return [];
  const byGuid = new Map(assets.map((asset) => [asset.guid, asset]));
  const out: CBAsset[] = [];
  for (const guid of consumerGuids) {
    const asset = byGuid.get(guid);
    if (asset) out.push(asset);
  }
  out.sort((left, right) => {
    const rankLeft = CONSUMER_KIND_ORDER[left.kind] ?? 10;
    const rankRight = CONSUMER_KIND_ORDER[right.kind] ?? 10;
    return rankLeft - rankRight || left.name.localeCompare(right.name) || left.guid.localeCompare(right.guid);
  });
  return out;
}

function extractCatalogEntryList(payload: unknown): {
  readonly list: readonly unknown[];
  readonly publications?: readonly unknown[];
} | null {
  if (Array.isArray(payload)) return { list: payload };
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (Array.isArray(record.entries)) {
    return {
      list: record.entries,
      ...(Array.isArray(record.publications) ? { publications: record.publications } : {}),
    };
  }
  if (record.entries && typeof record.entries === 'object') {
    const nested = record.entries as Record<string, unknown>;
    if (Array.isArray(nested.entries)) {
      return {
        list: nested.entries,
        ...(Array.isArray(nested.publications) ? { publications: nested.publications } : {}),
      };
    }
  }
  if (Array.isArray(record.assets)) return { list: record.assets };
  return null;
}

function readPublicationRefs(
  entry: Record<string, unknown>,
  guid: string,
  publications?: readonly unknown[],
): string[] | undefined {
  const rawPub = entry.publication && typeof entry.publication === 'object'
    ? entry.publication
    : typeof entry.publicationIndex === 'number' && publications
      ? publications[entry.publicationIndex]
      : undefined;
  if (!rawPub || typeof rawPub !== 'object') return undefined;
  const outputs = (rawPub as Record<string, unknown>).outputs;
  if (!Array.isArray(outputs)) return undefined;
  const match = outputs.find((out) => out && typeof out === 'object' && (out as Record<string, unknown>).guid === guid) as Record<string, unknown> | undefined;
  if (!match || !Array.isArray(match.refs)) return undefined;
  return match.refs.filter((ref): ref is string => typeof ref === 'string' && ref.length > 0);
}

/**
 * Accepts the authoritative Pack Catalog wire shapes:
 * - plain `CatalogEntry[]`
 * - `CompactCatalogWire` (`{ entries, publications, projections }`)
 * - `RuntimeCatalogWire` (`{ schemaVersion, entries: CatalogEntry[] | CompactCatalogWire }`)
 * - `{ assets: [...] }` fallback objects
 */
export function parseCatalogDependencyEntries(payload: unknown): CatalogDependencyInput[] {
  const extracted = extractCatalogEntryList(payload);
  if (!extracted) return [];
  const out: CatalogDependencyInput[] = [];
  for (const raw of extracted.list) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.guid !== 'string' || !entry.guid) continue;
    const refs = Array.isArray(entry.refs)
      ? entry.refs.filter((ref): ref is string => typeof ref === 'string' && ref.length > 0)
      : readPublicationRefs(entry, entry.guid, extracted.publications);
    out.push({ guid: entry.guid, ...(refs ? { refs } : {}) });
  }
  return out;
}

export function candidateCatalogJsonUrls(input: {
  readonly projectId?: string;
  readonly targetId?: string;
}): string[] {
  const projectId = input.projectId?.trim();
  if (!projectId) return [];
  const encodedProject = encodeURIComponent(projectId);
  const suffix = `/__pack/scopes/${encodedProject}/1/catalog.json`;
  const urls: string[] = [];
  const targetId = input.targetId?.trim();
  if (targetId) urls.push(`/__forgeax/engine-proxy/${encodeURIComponent(targetId)}${suffix}`);
  urls.push(`/__forgeax/engine-proxy/default${suffix}`);
  urls.push(suffix);
  return [...new Set(urls)];
}
