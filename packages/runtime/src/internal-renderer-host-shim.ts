import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { RenderError, Renderer, RendererOptions } from '@forgeax/engine-render';
import { RenderFeatureRegistrationConflictError } from '@forgeax/engine-render/internal';
import { EngineEnvironmentError } from '@forgeax/engine-render/internal/backend-contract';
import type { BundlerOptions } from '@forgeax/engine-render/internal/host-contract';
import { standard3dBrowserPlugin } from '@forgeax/engine-render-kernel/plugins/standard-3d-browser';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { RhiCanvasTarget } from '@forgeax/engine-types/internal/rhi';
import {
  createKernelCompatRenderer,
  type KernelCompatDebugDrawHost,
  type KernelCompatFeatureHost,
} from './createKernelCompatRenderer';
import { buildKernelCompatOptions } from './createRenderer';

/** The one `RendererOptions` projection; App hosts add only their own inputs to its result. */
export { buildKernelCompatOptions };

export interface RendererHostAssembly {
  readonly renderer: Renderer;
  readonly assets: AssetRegistry;
  readonly initialization: Promise<Result<void, RenderError>>;
  readonly debugDrawHost: KernelCompatDebugDrawHost;
  readonly featureHost: KernelCompatFeatureHost;
  readonly device?: unknown;
}

/**
 * Kernel-backed internal compatibility shim for external submodule consumers
 * and runtime tests that import `constructRuntimeRendererHost` from
 * `@forgeax/engine-runtime/internal/renderer-host`.
 *
 * Returns the single authoritative `{ renderer, assets, debugDrawHost, featureHost, device }`
 * created by `createKernelCompatRenderer` so registered shaders, textures, and materials
 * stay visible to both the caller's World and the renderer host.
 */
export async function constructRuntimeRendererHost(
  canvas: unknown,
  options?: RendererOptions,
  bundler?: BundlerOptions,
): Promise<Result<RendererHostAssembly, RenderError | EngineEnvironmentError>> {
  if (options !== undefined && 'rhi' in options && options.rhi === undefined) {
    return err(new EngineEnvironmentError('no usable rendering backend'));
  }
  try {
    const compat = await createKernelCompatRenderer(canvas as RhiCanvasTarget, {
      ...buildKernelCompatOptions(canvas as RhiCanvasTarget, options, bundler),
      renderPlugins: [standard3dBrowserPlugin()],
    });
    if (!compat.ok) {
      if (compat.error instanceof EngineEnvironmentError) return err(compat.error);
      if (compat.error instanceof RenderFeatureRegistrationConflictError) {
        return err(compat.error as unknown as RenderError);
      }
      return err(
        new EngineEnvironmentError('renderer construction failed', { webgpuError: compat.error }),
      );
    }
    if (bundler?.readShaderManifest === undefined) {
      const initialized = await compat.value.initialization;
      if (!initialized.ok) {
        await compat.value.renderer.dispose();
        return err(initialized.error);
      }
    }
    return ok({
      renderer: compat.value.renderer,
      assets: compat.value.assets,
      initialization: compat.value.initialization,
      debugDrawHost: compat.value.debugDrawHost,
      featureHost: compat.value.featureHost,
      device: compat.value.device,
    });
  } catch (cause) {
    if (cause instanceof EngineEnvironmentError) return err(cause);
    if (cause instanceof RangeError) {
      return err(new EngineEnvironmentError(cause.message, { webgpuError: cause }));
    }
    const detail = cause instanceof Error ? cause : new Error(String(cause));
    return err(new EngineEnvironmentError('renderer construction failed', { webgpuError: detail }));
  }
}
