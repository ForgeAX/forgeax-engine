import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { RenderError, Renderer, RendererOptions } from '@forgeax/engine-render';
import type { EngineEnvironmentError } from '@forgeax/engine-render/internal/backend-contract';
import type { BundlerOptions } from '@forgeax/engine-render/internal/host-contract';
import type { RhiCanvasTarget } from '@forgeax/engine-rhi';
import { ok, type Result } from '@forgeax/engine-types';
import { createPublicationAssets } from './asset-publication';
import { createRenderer } from './createRenderer';

/**
 * Kernel-backed internal compatibility shim for external submodule consumers
 * that import `constructRuntimeRendererHost` from `@forgeax/engine-runtime/internal/renderer-host`.
 */
export async function constructRuntimeRendererHost(
  canvas: unknown,
  options?: RendererOptions,
  bundler?: BundlerOptions,
): Promise<
  Result<
    { readonly renderer: Renderer; readonly assets: AssetRegistry },
    RenderError | EngineEnvironmentError
  >
> {
  const rendererRes = await createRenderer(canvas as RhiCanvasTarget, options, bundler);
  if (!rendererRes.ok) return rendererRes;
  try {
    const assets = await createPublicationAssets(
      bundler,
      options?.assetBudgetBytes === undefined
        ? undefined
        : { assetBudgetBytes: options.assetBudgetBytes },
    );
    return ok({ renderer: rendererRes.value, assets });
  } catch (cause) {
    await rendererRes.value.dispose();
    throw cause;
  }
}
