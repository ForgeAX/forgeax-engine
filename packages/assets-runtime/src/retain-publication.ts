import {
  createPackageResponse,
  type FixedPackPublication,
  fixedPublicationDependencies,
  matchesFixedDependency,
} from '@forgeax/engine-pack/runtime';
import type {
  Asset,
  AssetPublicationOutput,
  CatalogEntry,
  PackageFetcher,
} from '@forgeax/engine-types';
import type { AssetRegistry } from './asset-registry.js';
import { captureAssetPublication } from './capture-publication.js';
import type { CatalogSource } from './catalog-source.js';
import { runtimeAssetDecoders } from './internal/runtime-assets';
import { artifactUrl } from './registry/artifact-io.js';
import { preparePublicationPayloads } from './validate-publication.js';

type RetainedData = Asset | (() => Promise<Asset>);
interface RetainedAsset {
  readonly row: CatalogEntry;
  readonly asset: RetainedData;
  readonly digest: string;
  readonly generation: number;
  readonly recipe: {
    readonly fixed: FixedPackPublication;
    readonly dependencies: ReadonlyMap<string, RetainedAsset>;
    readonly outputs: readonly AssetPublicationOutput[];
    readonly assets: ReadonlyMap<string, RetainedData>;
  };
}

function retainedFetcher(packageUrl: string, blobs: FixedPackPublication['blobs']): PackageFetcher {
  const paths = new Map<string, string>();
  for (const path of Object.keys(blobs)) paths.set(artifactUrl(packageUrl, path), path);
  return async (input) => {
    const path = paths.get(String(input));
    if (!path) return createPackageResponse(new Uint8Array(), { status: 404 });
    const bytes = blobs[path];
    if (!(bytes instanceof Uint8Array))
      throw new TypeError('retained transport bytes are not resident');
    return createPackageResponse(bytes);
  };
}

function retainedPayload(
  outputRow: CatalogEntry,
  fixed: FixedPackPublication,
  dependencies: ReadonlyMap<string, RetainedAsset>,
  registry: AssetRegistry,
  retainedRow: (guid: string) => CatalogEntry | undefined,
  bound: PackageFetcher,
): () => Promise<Asset> {
  let pending: Promise<Asset> | undefined;
  // Public Ready payloads may have been edited; fixed bytes alone identify this version.
  return () => {
    if (!pending)
      pending = (async () => {
        const result = await preparePublicationPayloads(
          [outputRow],
          bound,
          undefined,
          { pack: fixed.pack, dependencies },
          runtimeAssetDecoders(registry),
          retainedRow,
        );
        const asset = result.unwrap().get(outputRow.guid);
        if (!asset) throw new TypeError(`missing retained payload ${outputRow.guid}`);
        return asset;
      })().then(
        (asset) => {
          // A fixed Mesh retains its verified artifact bytes. Concurrent
          // consumers share preparation, then own the decoded result.
          if (asset.kind === 'mesh') pending = undefined;
          return asset;
        },
        (error: unknown) => {
          pending = undefined;
          throw error;
        },
      );
    return pending;
  };
}

/** Retain fixed bytes once; domain data is prepared only when a generator actually reads it. */
export async function retainAssetPublications(
  registry: AssetRegistry,
  requested: ReadonlyMap<string, string>,
  entries: readonly CatalogEntry[],
  source: CatalogSource,
  fetcher: PackageFetcher,
  options: Omit<NonNullable<Parameters<typeof captureAssetPublication>[4]>, 'registry'> = {},
): Promise<ReadonlyMap<string, RetainedAsset>> {
  (await registry.enumerateCatalog()).unwrap();
  const rows = new Map<string, CatalogEntry>();
  for (const row of entries) rows.set(row.guid.toLowerCase(), row);
  const pins = new Map<string, RetainedAsset>();
  const ancestors = new Set<string>();
  // All sibling and transitive rows are admitted before the first generator can read a pin.
  const retainedRow = rows.get.bind(rows);
  const retain = async (guid: string): Promise<RetainedAsset> => {
    const prior = pins.get(guid);
    if (prior) return prior;
    options.signal?.throwIfAborted();
    const row = rows.get(guid);
    const publication = row?.publication;
    if (!row || !publication) throw new TypeError(`missing dependency publication ${guid}`);
    if (ancestors.has(row.packageUrl)) throw new TypeError('cyclic delivered dependency');
    const fixed = (
      await captureAssetPublication(row, entries, source, fetcher, { ...options, registry })
    ).unwrap();
    const dependencies = new Map<string, RetainedAsset>();
    ancestors.add(row.packageUrl);
    for (const [ref, evidence] of fixedPublicationDependencies(publication)) {
      const pin = await retain(ref);
      if (!matchesFixedDependency(evidence, pin))
        throw new TypeError(`dependency version changed ${ref}`);
      dependencies.set(ref, pin);
    }
    ancestors.delete(row.packageUrl);
    const assets = new Map<string, RetainedData>();
    const recipe = { fixed, dependencies, assets, outputs: publication.outputs };
    const bound = retainedFetcher(row.packageUrl, fixed.blobs);
    for (const output of publication.outputs) {
      const outputRow = rows.get(output.guid);
      if (!outputRow) throw new TypeError(`missing dependency sibling ${output.guid}`);
      const current = registry.catalogEntry(output.guid)?.publication;
      if (
        current?.generation !== publication.generation ||
        current.digest !== publication.digest ||
        current.outputSetDigest !== publication.outputSetDigest
      )
        throw new TypeError(`dependency changed during retention ${output.guid}`);
      const data = retainedPayload(outputRow, fixed, dependencies, registry, retainedRow, bound);
      assets.set(output.guid, data);
      pins.set(output.guid, {
        asset: data,
        row: outputRow,
        recipe,
        digest: output.digest,
        generation: publication.generation,
      });
    }
    const pin = pins.get(guid);
    if (!pin) throw new TypeError(`missing retained output ${guid}`);
    return pin;
  };
  for (const [guid, digest] of requested) {
    const pin = await retain(guid);
    if (pin.digest !== digest) throw new TypeError(`dependency version differs ${guid}`);
  }
  for (const guid of rows.keys()) if (!pins.has(guid)) rows.delete(guid);
  const selected = new Map<string, RetainedAsset>();
  for (const [guid, pin] of pins) if (requested.has(guid)) selected.set(guid, pin);
  return selected;
}
