import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { defaultAssetDecoderContributions } from '@forgeax/engine-runtime';
import type { Result } from '@forgeax/engine-types';
import {
  type AssetRuntimeAssembly,
  type AssetRuntimeAssemblyError,
  type AssetRuntimeAssemblyOptions,
  assembleAssetRuntime,
  resolveAssetRuntimeRegistry,
} from './asset-runtime-core';

export {
  type AssetDecoderContributionRef,
  type AssetDecoderSelectionMode,
  type AssetRuntimeAssembly,
  type AssetRuntimeAssemblyError,
  type AssetRuntimeAssemblyInstallOptions,
  type AssetRuntimeAssemblyOptions,
  assembleAssetRuntime,
  assemblyError,
  createDefaultAssetCatalogSource,
  DEFAULT_ASSET_CATALOG_URL,
  resolveAssetRuntimeRegistry,
} from './asset-runtime-core';

/**
 * Resolve the one Registry for an App. Runtime Host construction already owns
 * an AssetRegistry and passes it through the Host assembly result.
 *
 * By default (`decoderMode !== 'explicit'`), prepends `defaultAssetDecoderContributions`
 * before any caller-supplied `decoderContributions` extensions. Pass
 * `decoderMode: 'explicit'` to install only `decoderContributions ?? []`.
 */
export function createAssetRuntimeAssembly(
  rendererAssets: AssetRegistry | undefined,
  options: AssetRuntimeAssemblyOptions = {},
): Result<AssetRuntimeAssembly, AssetRuntimeAssemblyError> {
  const resolved = resolveAssetRuntimeRegistry(rendererAssets, options.registry);
  if (!resolved.ok) return resolved;
  const contributions =
    options.decoderMode === 'explicit'
      ? (options.decoderContributions ?? [])
      : [...defaultAssetDecoderContributions, ...(options.decoderContributions ?? [])];
  return assembleAssetRuntime(resolved.value, contributions, {
    ...(options.catalogSource === undefined ? {} : { catalogSource: options.catalogSource }),
    ...(options.fetcher === undefined ? {} : { fetcher: options.fetcher }),
    ...(options.runtimeBinding === undefined ? {} : { runtimeBinding: options.runtimeBinding }),
    ...(options.requiredDecoderKinds === undefined
      ? {}
      : { requiredDecoderKinds: options.requiredDecoderKinds }),
    catalogOwner: options.catalogOwner,
  });
}
