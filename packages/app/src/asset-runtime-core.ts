import {
  type AssetRegistry,
  type CatalogSource,
  createCatalogSource,
  type PackageFetcher,
} from '@forgeax/engine-assets-runtime';
import {
  type AssetDecoderContributionRef,
  type AssetKind,
  err,
  ok,
  type Result,
  type RuntimeAssetBinding,
} from '@forgeax/engine-types';

export type { AssetDecoderContributionRef } from '@forgeax/engine-types';

/** Decoder selection mode for App asset runtime assembly. */
export type AssetDecoderSelectionMode = 'extend' | 'explicit';

/** Explicit inputs accepted by the app's Registry assembly seam. */
export interface AssetRuntimeAssemblyOptions {
  readonly registry?: AssetRegistry;
  readonly catalogSource?: CatalogSource;
  readonly fetcher?: PackageFetcher;
  readonly decoderContributions?: readonly AssetDecoderContributionRef[];
  /**
   * `'extend'` (default): prepend the full default 3D decoder roster before any
   * `decoderContributions` extensions.
   * `'explicit'`: install only `decoderContributions ?? []` without silently
   * reinstalling default decoders for unselected domains.
   */
  readonly decoderMode?: AssetDecoderSelectionMode;
  /** Asset kinds that must be decodable before replacing a live catalog publication. */
  readonly requiredDecoderKinds?: readonly string[];
  readonly runtimeBinding?: RuntimeAssetBinding;
  /** Let the Runtime Pack provider mount its merged catalog as the first source. */
  readonly catalogOwner?: 'runtime-packs';
}

export interface AssetRuntimeAssemblyError {
  readonly code: 'asset-assembly-failed';
  readonly expected: string;
  readonly hint: string;
  readonly detail: { readonly kind: string; readonly cause: unknown };
}

export interface AssetRuntimeAssembly {
  readonly registry: AssetRegistry;
  readonly catalogSource: CatalogSource;
  readonly fetcher: PackageFetcher;
  readonly decoderContributions: readonly AssetDecoderContributionRef[];
  readonly ownsRegistry: boolean;
  dispose(): void;
}

export const DEFAULT_ASSET_CATALOG_URL = '/pack-index.json' as const;

function defaultAssetCatalogUrl(): string {
  return typeof document === 'undefined' || !document.baseURI
    ? DEFAULT_ASSET_CATALOG_URL
    : new URL(DEFAULT_ASSET_CATALOG_URL.slice(1), document.baseURI).href;
}

export interface AssetRuntimeAssemblyInstallOptions {
  readonly catalogSource?: CatalogSource;
  readonly fetcher?: PackageFetcher;
  readonly runtimeBinding?: RuntimeAssetBinding;
  readonly ownsRegistry?: boolean;
  readonly catalogOwner?: AssetRuntimeAssemblyOptions['catalogOwner'];
  readonly requiredDecoderKinds?: readonly string[];
}

export function assemblyError(kind: string, cause: unknown): AssetRuntimeAssemblyError {
  return {
    code: 'asset-assembly-failed',
    expected: 'one AssetRegistry with non-conflicting decoder contributions and one catalog source',
    hint: 'inspect the Registry owner, catalog source, and decoder contribution list before retrying App assembly',
    detail: { kind, cause },
  };
}

/** Validate that a single AssetRegistry owner is resolved before installing decoders or catalogs. */
export function resolveAssetRuntimeRegistry(
  rendererAssets: AssetRegistry | undefined,
  explicitRegistry: AssetRegistry | undefined,
): Result<AssetRegistry, AssetRuntimeAssemblyError> {
  if (
    rendererAssets !== undefined &&
    explicitRegistry !== undefined &&
    rendererAssets !== explicitRegistry
  )
    return err(
      assemblyError(
        'registry',
        new TypeError(
          'Renderer host already owns a different AssetRegistry; this App cannot be assembled with two registry owners',
        ),
      ),
    );
  const registry = explicitRegistry ?? rendererAssets;
  if (registry === undefined)
    return err(
      assemblyError(
        'registry',
        new TypeError(
          'AssetRuntimeAssembly requires an AssetRegistry from the renderer host or App options',
        ),
      ),
    );
  return ok(registry);
}

/**
 * Build the default catalog projection explicitly. A standalone app has no
 * game-specific RuntimeAssetBinding, so its shipped catalog is relative to the
 * document base. A binding replaces it with its fenced catalog URL; realms
 * without a document base retain the root-relative default.
 */
export function createDefaultAssetCatalogSource(
  runtimeBinding?: RuntimeAssetBinding,
  packIndexUrl: string = defaultAssetCatalogUrl(),
): CatalogSource {
  const expectedScope =
    runtimeBinding === undefined
      ? undefined
      : { scopeId: runtimeBinding.scopeId, generation: runtimeBinding.generation };
  return createCatalogSource({
    url: runtimeBinding?.catalogUrl ?? packIndexUrl,
    ...(expectedScope === undefined ? {} : { expectedScope }),
  });
}

/** Install decoder contributions and make the CatalogSource part of the same lease. */
export function assembleAssetRuntime(
  registry: AssetRegistry,
  contributions: readonly AssetDecoderContributionRef[],
  options: AssetRuntimeAssemblyInstallOptions = {},
): Result<AssetRuntimeAssembly, AssetRuntimeAssemblyError> {
  if (options.requiredDecoderKinds !== undefined && options.requiredDecoderKinds.length > 0) {
    const supplied = new Set(contributions.map((contribution) => contribution.kind.kind));
    for (const requiredKind of options.requiredDecoderKinds) {
      if (!supplied.has(requiredKind)) {
        return err(
          assemblyError(
            requiredKind,
            new Error(
              `missing required asset decoder for kind "${requiredKind}"; declare the decoder or use the full default roster`,
            ),
          ),
        );
      }
    }
  }

  const disposers: Array<() => void> = [];
  let catalogSource: CatalogSource | undefined;
  try {
    for (const contribution of contributions) {
      const lease = registry.installDecoder(
        contribution.kind as AssetKind<unknown>,
        contribution.decoder,
      );
      disposers.push(() => lease.dispose());
    }

    const mountBase = options.catalogOwner !== 'runtime-packs';
    if (options.runtimeBinding !== undefined) {
      if (mountBase) registry.configureRuntimeBinding(options.runtimeBinding);
      else registry.runtimeBinding = options.runtimeBinding;
    }
    catalogSource =
      options.catalogSource ??
      registry.catalogSource ??
      createDefaultAssetCatalogSource(options.runtimeBinding);
    if (mountBase && (catalogSource !== registry.catalogSource || options.fetcher !== undefined))
      registry.setCatalogSource(catalogSource, options.fetcher);
  } catch (cause) {
    for (const dispose of disposers.reverse()) dispose();
    return err(assemblyError(contributions[disposers.length]?.kind.kind ?? 'catalog', cause));
  }

  const installedCatalogSource = catalogSource;
  const ownsRegistry = options.ownsRegistry === true;
  let disposed = false;
  return ok({
    registry,
    catalogSource: installedCatalogSource,
    fetcher: (input, init) =>
      (installedCatalogSource.openPackage?.(input) ?? options.fetcher ?? globalThis.fetch)(
        input,
        init,
      ),
    decoderContributions: Object.freeze([...contributions]),
    ownsRegistry,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const dispose of disposers.reverse()) dispose();
      registry.clearCatalogSource();
      if (ownsRegistry) registry.dispose();
    },
  });
}
