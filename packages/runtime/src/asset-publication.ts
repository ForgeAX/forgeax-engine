import { AssetRegistry, validateAssetBudgetBytes } from '@forgeax/engine-assets-runtime';
import type { BundlerOptions } from '@forgeax/engine-render/internal/host-contract';
import { postSpawnResolveJoints } from '../../render/src/scene-instances/post-spawn-resolve-joints';
import { installDefaultAssetDecoders } from './asset-contributions';
import { createEngineMetrics } from './engine-metrics-internal';
import { stagePublicationShaders } from './shader-publication';

/** Stage the source Registry and shader readiness before the App installs its decoder leases. */
export function stagePublicationAssets(
  bundler?: BundlerOptions,
  options: {
    readonly assetBudgetBytes?: number;
    readonly shaderPublication?: ReturnType<typeof stagePublicationShaders>;
  } = {},
) {
  if (options.assetBudgetBytes !== undefined) validateAssetBudgetBytes(options.assetBudgetBytes);
  const { catalog, ready } = options.shaderPublication ?? stagePublicationShaders(bundler);
  const assets = new AssetRegistry({
    shaderRegistry: catalog,
    importTransport: bundler?.importTransport,
    postSpawnHook: postSpawnResolveJoints,
    ...(options.assetBudgetBytes === undefined
      ? {}
      : { limits: { maxBytes: options.assetBudgetBytes } }),
  });
  if (assets._getMetrics?.() === null) assets.setMetrics(createEngineMetrics());
  return { assets, ready };
}

/** Obtain the source asset assembly after its CPU shader catalog is ready. */
export async function createPublicationAssets(
  bundler?: BundlerOptions,
  options?: { readonly assetBudgetBytes?: number },
): Promise<AssetRegistry> {
  const { assets, ready } = stagePublicationAssets(bundler, options);
  try {
    installDefaultAssetDecoders(assets);
    await ready;
    return assets;
  } catch (cause) {
    assets.dispose();
    throw cause;
  }
}
