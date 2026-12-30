// Browser host builder for unified `KernelRenderHost` (`createApp`).
// Wraps `createKernelCompatRenderer` with `@forgeax/engine-runtime/picking` ray picking so
// `tools/view` viewports, previews, and full-featured ECS apps run on `KernelRenderHost`.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { Renderer, RendererOptions } from '@forgeax/engine-render';
import type {
  BundlerOptions,
  RendererHostAssembly,
} from '@forgeax/engine-render/internal/host-contract';
import type { CreateKernelSurfaceSubsystem } from '@forgeax/engine-render/kernel';
import { createKernelCompatRenderer, EngineEnvironmentError } from '@forgeax/engine-runtime';
import { buildKernelCompatOptions } from '@forgeax/engine-runtime/internal/renderer-host';
import type { AssetDecoderContributionRef } from '@forgeax/engine-types';
import { err, ok, type Result } from '@forgeax/engine-types';
import { createLocalRenderProfiler } from './profile/local-render-profiler';
import { createRenderFeatureHost, type RenderFeatureHost } from './renderer-plugin';
import { pickViewportHitEntity } from './viewport-hit-picker';

export interface KernelCompatBrowserRendererHost {
  readonly renderer: Renderer;
  readonly debugDrawHost: RendererHostAssembly['debugDrawHost'];
  readonly featureHost: RenderFeatureHost;
  readonly assets: AssetRegistry;
}

export async function constructKernelBrowserRendererHost(
  canvas: HTMLCanvasElement,
  rendererOpts: RendererOptions,
  bundler: BundlerOptions | undefined,
  assets: AssetRegistry | undefined,
  gpuDeviceObserver?: NonNullable<
    Parameters<typeof createKernelCompatRenderer>[1]
  >['gpuDeviceObserver'],
  water?: CreateKernelSurfaceSubsystem,
  assetDecoderContributions?: readonly AssetDecoderContributionRef[],
  renderPlugins?: NonNullable<Parameters<typeof createKernelCompatRenderer>[1]>['renderPlugins'],
  targetCapabilities?: NonNullable<
    Parameters<typeof createKernelCompatRenderer>[1]
  >['targetCapabilities'],
): Promise<Result<KernelCompatBrowserRendererHost, EngineEnvironmentError>> {
  try {
    const localRenderProfiler = createLocalRenderProfiler(rendererOpts.profiler);
    const observedDevice =
      localRenderProfiler === undefined
        ? gpuDeviceObserver
        : localRenderProfiler.wrapDeviceObserver(gpuDeviceObserver);
    const compat = await createKernelCompatRenderer(canvas, {
      ...(water === undefined ? {} : { water }),
      ...buildKernelCompatOptions(canvas, rendererOpts, bundler),
      ...(assets === undefined ? {} : { assets }),
      ...(assetDecoderContributions === undefined ? {} : { assetDecoderContributions }),
      ...(renderPlugins === undefined ? {} : { renderPlugins }),
      ...(targetCapabilities === undefined ? {} : { targetCapabilities }),
      ...(observedDevice === undefined ? {} : { gpuDeviceObserver: observedDevice }),
      pickViewportHit: pickViewportHitEntity,
    });
    if (!compat.ok) {
      if (compat.error instanceof EngineEnvironmentError) return err(compat.error);
      return err(
        new EngineEnvironmentError('kernel compat renderer construction failed', {
          webgpuError: compat.error,
        }),
      );
    }
    const { renderer, debugDrawHost, featureHost, assets: hostAssets } = compat.value;
    return ok({
      renderer:
        localRenderProfiler === undefined ? renderer : localRenderProfiler.wrapRenderer(renderer),
      debugDrawHost: debugDrawHost as unknown as RendererHostAssembly['debugDrawHost'],
      featureHost: createRenderFeatureHost(
        featureHost as unknown as RendererHostAssembly['featureHost'],
      ),
      assets: hostAssets,
    });
  } catch (cause) {
    if (cause instanceof EngineEnvironmentError) return err(cause);
    return err(
      new EngineEnvironmentError('kernel compat renderer construction failed', {
        webgpuError: cause instanceof Error ? cause : new Error(String(cause)),
      }),
    );
  }
}
