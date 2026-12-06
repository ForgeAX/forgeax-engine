// Browser host builder for unified `KernelRenderHost` (`createApp`).
// Wraps `createKernelCompatRenderer` with `@forgeax/engine-picking` ray picking so
// `tools/view` viewports, previews, and full-featured ECS apps run on `KernelRenderHost`.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { pickDisplay, pickTriangleDisplay } from '@forgeax/engine-picking';
import type { Renderer, RendererOptions } from '@forgeax/engine-render';
import type {
  BundlerOptions,
  RendererHostAssembly,
} from '@forgeax/engine-render/internal/host-contract';
import { createKernelCompatRenderer, EngineEnvironmentError } from '@forgeax/engine-runtime';
import { err, ok, type Result } from '@forgeax/engine-types';
import { createRenderFeatureHost, type RenderFeatureHost } from './renderer-plugin';

export interface KernelCompatBrowserRendererHost {
  readonly renderer: Renderer;
  readonly debugDrawHost: RendererHostAssembly['debugDrawHost'];
  readonly featureHost: RenderFeatureHost;
  readonly assets: AssetRegistry;
}

function pickBrowserViewportHit(
  world: Parameters<typeof pickTriangleDisplay>[0],
  request: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  },
  mapping: Parameters<typeof pickTriangleDisplay>[3],
) {
  const tri = pickTriangleDisplay(
    world,
    request.x,
    request.y,
    mapping,
    request.width,
    request.height,
  );
  if (tri.status === 'hit') return tri.hit.entity;
  if (tri.status === 'miss') return null;
  const bounds = pickDisplay(world, request.x, request.y, mapping, request.width, request.height);
  return bounds?.entity ?? null;
}

function buildDiagnosticCompatOptions(rendererOpts: RendererOptions) {
  return {
    ...(rendererOpts.featureTextureReadbackBudgetBytes === undefined
      ? {}
      : {
          featureTextureReadbackBudgetBytes: rendererOpts.featureTextureReadbackBudgetBytes,
        }),
    ...(rendererOpts.ssrIdentity === undefined ? {} : { ssrIdentity: rendererOpts.ssrIdentity }),
    ...(rendererOpts.captureReflectionFallbackReadback === undefined
      ? {}
      : {
          captureReflectionFallbackReadback: rendererOpts.captureReflectionFallbackReadback,
        }),
    ...(rendererOpts.staticShadowBudgetBytes === undefined
      ? {}
      : { staticShadowBudgetBytes: rendererOpts.staticShadowBudgetBytes }),
    ...(rendererOpts.shadowWorkload === undefined
      ? {}
      : { shadowWorkload: rendererOpts.shadowWorkload }),
    ...(rendererOpts.profiler === undefined ? {} : { profiler: rendererOpts.profiler }),
    ...(rendererOpts.ui === undefined ? {} : { ui: rendererOpts.ui }),
    ...(rendererOpts.pipelineLibrary === undefined
      ? {}
      : { pipelineLibrary: rendererOpts.pipelineLibrary }),
    ...(rendererOpts.backgroundPipelineLibrary === undefined
      ? {}
      : { backgroundPipelineLibrary: rendererOpts.backgroundPipelineLibrary }),
    ...(rendererOpts.backgroundPipelineLibraryConcurrency === undefined
      ? {}
      : {
          backgroundPipelineLibraryConcurrency: rendererOpts.backgroundPipelineLibraryConcurrency,
        }),
    ...(rendererOpts.dynamicGeometryMeshBudgetBytes === undefined
      ? {}
      : { dynamicGeometryMeshBudgetBytes: rendererOpts.dynamicGeometryMeshBudgetBytes }),
    ...(rendererOpts.assetBudgetBytes === undefined
      ? {}
      : { assetBudgetBytes: rendererOpts.assetBudgetBytes }),
    ...(rendererOpts.textureMipSkip === undefined
      ? {}
      : { textureMipSkip: rendererOpts.textureMipSkip }),
    ...(rendererOpts.captureGpuTimings === undefined
      ? {}
      : { captureGpuTimings: rendererOpts.captureGpuTimings }),
  };
}

function buildCoreCompatOptions(
  rendererOpts: RendererOptions,
  bundler: BundlerOptions | undefined,
  assets: AssetRegistry | undefined,
) {
  return {
    ...(bundler === undefined ? {} : { bundler }),
    ...(rendererOpts.rhi === undefined ? {} : { rhi: rendererOpts.rhi }),
    ...(rendererOpts.rhiInstrumentation === undefined
      ? {}
      : { rhiInstrumentation: rendererOpts.rhiInstrumentation }),
    ...(rendererOpts.gpuPassTiming === undefined
      ? {}
      : { gpuPassTiming: rendererOpts.gpuPassTiming }),
    ...(rendererOpts.renderBackend === undefined
      ? {}
      : { renderBackend: rendererOpts.renderBackend }),
    ...(rendererOpts.androidBackendPolicy === undefined
      ? {}
      : { androidBackendPolicy: rendererOpts.androidBackendPolicy }),
    ...(assets === undefined ? {} : { assets }),
    ...(rendererOpts.features === undefined ? {} : { features: rendererOpts.features }),
    ...(rendererOpts.standardProfile === undefined
      ? {}
      : { standardProfile: rendererOpts.standardProfile }),
    ...(rendererOpts.surfaceAlphaMode === undefined
      ? {}
      : { surfaceAlphaMode: rendererOpts.surfaceAlphaMode }),
  };
}

export async function constructKernelBrowserRendererHost(
  canvas: HTMLCanvasElement,
  rendererOpts: RendererOptions,
  bundler: BundlerOptions | undefined,
  assets: AssetRegistry | undefined,
): Promise<Result<KernelCompatBrowserRendererHost, EngineEnvironmentError>> {
  try {
    const compat = await createKernelCompatRenderer(canvas, {
      ...buildCoreCompatOptions(rendererOpts, bundler, assets),
      ...buildDiagnosticCompatOptions(rendererOpts),
      width: canvas.width > 0 ? canvas.width : undefined,
      height: canvas.height > 0 ? canvas.height : undefined,
      pickViewportHit: pickBrowserViewportHit,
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
      renderer,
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
