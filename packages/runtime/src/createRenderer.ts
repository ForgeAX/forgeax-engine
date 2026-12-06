// Runtime is the host assembly facade. Standard createRenderer() calls route
// unconditionally onto the unified RenderKernel host (createKernelCompatRenderer).
import type { RenderError, Renderer, RendererOptions } from '@forgeax/engine-render';
import { EngineEnvironmentError } from '@forgeax/engine-render/internal/backend-contract';
import type { BundlerOptions } from '@forgeax/engine-render/internal/host-contract';
import type { RhiCanvasTarget } from '@forgeax/engine-rhi';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  type CreateKernelCompatRendererOptions,
  createKernelCompatRenderer,
} from './createKernelCompatRenderer';

function buildDiagnosticCompatOptions(
  options: RendererOptions | undefined,
): Partial<CreateKernelCompatRendererOptions> {
  if (options === undefined) return {};
  const renderAblation = (
    options as { readonly renderAblation?: CreateKernelCompatRendererOptions['renderAblation'] }
  ).renderAblation;
  return {
    ...(options.featureTextureReadbackBudgetBytes === undefined
      ? {}
      : { featureTextureReadbackBudgetBytes: options.featureTextureReadbackBudgetBytes }),
    ...(options.ssrIdentity === undefined ? {} : { ssrIdentity: options.ssrIdentity }),
    ...(options.captureReflectionFallbackReadback === undefined
      ? {}
      : { captureReflectionFallbackReadback: options.captureReflectionFallbackReadback }),
    ...(options.staticShadowBudgetBytes === undefined
      ? {}
      : { staticShadowBudgetBytes: options.staticShadowBudgetBytes }),
    ...(options.shadowWorkload === undefined ? {} : { shadowWorkload: options.shadowWorkload }),
    ...(renderAblation === undefined ? {} : { renderAblation }),
    ...(options.profiler === undefined ? {} : { profiler: options.profiler }),
    ...(options.ui === undefined ? {} : { ui: options.ui }),
    ...(options.publicationSource === undefined
      ? {}
      : { publicationSource: options.publicationSource }),
    ...(options.pipelineLibrary === undefined ? {} : { pipelineLibrary: options.pipelineLibrary }),
    ...(options.backgroundPipelineLibrary === undefined
      ? {}
      : { backgroundPipelineLibrary: options.backgroundPipelineLibrary }),
    ...(options.backgroundPipelineLibraryConcurrency === undefined
      ? {}
      : { backgroundPipelineLibraryConcurrency: options.backgroundPipelineLibraryConcurrency }),
    ...(options.captureGpuTimings === undefined
      ? {}
      : { captureGpuTimings: options.captureGpuTimings }),
    ...(options.textureMipSkip === undefined ? {} : { textureMipSkip: options.textureMipSkip }),
    ...(options.dynamicGeometryMeshBudgetBytes === undefined
      ? {}
      : { dynamicGeometryMeshBudgetBytes: options.dynamicGeometryMeshBudgetBytes }),
    ...(options.assetBudgetBytes === undefined
      ? {}
      : { assetBudgetBytes: options.assetBudgetBytes }),
  };
}

function buildKernelCompatOptions(
  canvas: RhiCanvasTarget,
  options: RendererOptions | undefined,
  bundler: BundlerOptions | undefined,
): CreateKernelCompatRendererOptions {
  const sized = canvas as { readonly width?: number; readonly height?: number } | null | undefined;
  const width = typeof sized?.width === 'number' && sized.width > 0 ? sized.width : undefined;
  const height = typeof sized?.height === 'number' && sized.height > 0 ? sized.height : undefined;
  return {
    ...(bundler === undefined ? {} : { bundler }),
    ...(options?.rhi === undefined ? {} : { rhi: options.rhi }),
    ...(options?.rhiInstrumentation === undefined
      ? {}
      : { rhiInstrumentation: options.rhiInstrumentation }),
    ...(options?.gpuPassTiming === undefined ? {} : { gpuPassTiming: options.gpuPassTiming }),
    ...(options?.renderBackend === undefined ? {} : { renderBackend: options.renderBackend }),
    ...(options?.androidBackendPolicy === undefined
      ? {}
      : { androidBackendPolicy: options.androidBackendPolicy }),
    ...(options?.features === undefined ? {} : { features: options.features }),
    ...(options?.standardProfile === undefined ? {} : { standardProfile: options.standardProfile }),
    ...(options?.surfaceAlphaMode === undefined
      ? {}
      : { surfaceAlphaMode: options.surfaceAlphaMode }),
    ...buildDiagnosticCompatOptions(options),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
  };
}

async function createKernelDefaultRenderer(
  canvas: RhiCanvasTarget,
  options: RendererOptions | undefined,
  bundler: BundlerOptions | undefined,
): Promise<Result<Renderer, EngineEnvironmentError | RenderError>> {
  const compat = await createKernelCompatRenderer(
    canvas,
    buildKernelCompatOptions(canvas, options, bundler),
  );
  if (!compat.ok) {
    if (compat.error instanceof EngineEnvironmentError) return err(compat.error);
    return err(
      new EngineEnvironmentError('renderer construction failed', { webgpuError: compat.error }),
    );
  }
  const initialized = await compat.value.initialization;
  if (!initialized.ok) {
    await compat.value.renderer.dispose();
    return err(initialized.error);
  }
  return ok(compat.value.renderer);
}

/**
 * Assemble the sole public renderer host.
 *
 * Runtime owns backend selection and partial-construction cleanup. Render owns
 * the scene/frame contract; successful construction returns the host that
 * exposes attach, draw, inspect, observe, and recover. Expected failures are
 * structured Result errors at the owning boundary; environment failures retain
 * EngineEnvironmentError recovery guidance for the caller.
 */
export async function createRenderer(
  canvas: RhiCanvasTarget,
  options?: RendererOptions,
  bundler?: BundlerOptions,
): Promise<Result<Renderer, EngineEnvironmentError | RenderError>> {
  if (options !== undefined && 'rhi' in options && options.rhi === undefined) {
    return err(new EngineEnvironmentError('no usable rendering backend'));
  }
  try {
    return await createKernelDefaultRenderer(canvas, options, bundler);
  } catch (cause) {
    if (cause instanceof EngineEnvironmentError) return err(cause);
    if (cause instanceof RangeError) {
      return err(new EngineEnvironmentError(cause.message, { webgpuError: cause }));
    }
    const detail = cause instanceof Error ? cause : new Error(String(cause));
    return err(new EngineEnvironmentError('renderer construction failed', { webgpuError: detail }));
  }
}
