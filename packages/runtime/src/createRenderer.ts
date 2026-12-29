// Runtime is the host assembly facade. Standard createRenderer() calls route
// unconditionally onto the unified RenderKernel host (createKernelCompatRenderer).
import type { RenderError, Renderer, RendererOptions } from '@forgeax/engine-render';
import { RenderFeatureRegistrationConflictError } from '@forgeax/engine-render/internal';
import { EngineEnvironmentError } from '@forgeax/engine-render/internal/backend-contract';
import type { BundlerOptions } from '@forgeax/engine-render/internal/host-contract';
import { err, ok, type Result } from '@forgeax/engine-types';
import type { RhiCanvasTarget } from '@forgeax/engine-types/internal/rhi';
import {
  type CreateKernelCompatRendererOptions,
  createKernelCompatRenderer,
} from './createKernelCompatRenderer';
import { validateWorldPhysicsForDraw } from './kernel-compat-physics-validation';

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

const RHI_DEBUG_KERNEL_DEVICE_OBSERVER = Symbol.for('forgeax.rhiDebug.createKernelDeviceObserver');

function resolveRecorderDeviceObserver(
  canvas: RhiCanvasTarget,
  options: RendererOptions | undefined,
): CreateKernelCompatRendererOptions['gpuDeviceObserver'] {
  if (options?.gpuDeviceObserver !== undefined) return options.gpuDeviceObserver;
  const rhi = (options as { readonly rhi?: unknown } | undefined)?.rhi;
  if (typeof rhi !== 'object' || rhi === null) return undefined;
  const factory = Reflect.get(rhi, RHI_DEBUG_KERNEL_DEVICE_OBSERVER);
  if (typeof factory !== 'function') return undefined;
  const getSurface = (): unknown => {
    if (options?.renderBackend === 'webgl2') return undefined;
    const isRealCanvas =
      (typeof HTMLCanvasElement !== 'undefined' && canvas instanceof HTMLCanvasElement) ||
      (typeof OffscreenCanvas !== 'undefined' && canvas instanceof OffscreenCanvas);
    if (!isRealCanvas) return undefined;
    return (
      (canvas as { getContext?: (id: 'webgpu') => unknown }).getContext?.('webgpu') ?? undefined
    );
  };
  return (
    factory as (getSurface: () => unknown) => CreateKernelCompatRendererOptions['gpuDeviceObserver']
  )(getSurface);
}

function resolveCompatDeviceFaults(
  options: RendererOptions | undefined,
): CreateKernelCompatRendererOptions['deviceFaults'] {
  const faults = options?.deviceFaults;
  const instr = (
    options as
      | {
          readonly rhiInstrumentation?: {
            readonly beforeSubmit?: () =>
              | { readonly code?: string; readonly hint?: string }
              | undefined;
            readonly deviceLost?: () => Promise<{
              readonly reason: string;
              readonly message: string;
            }>;
          };
        }
      | undefined
  )?.rhiInstrumentation;
  const beforeSubmit = faults?.beforeSubmit ?? instr?.beforeSubmit;
  const deviceLost = faults?.deviceLost ?? instr?.deviceLost;
  if (beforeSubmit === undefined && deviceLost === undefined) return undefined;
  return {
    ...(beforeSubmit === undefined ? {} : { beforeSubmit }),
    ...(deviceLost === undefined ? {} : { deviceLost }),
  };
}

function positiveCanvasDimension(value: number | undefined): number | undefined {
  return typeof value === 'number' && value > 0 ? value : undefined;
}

type CreateRendererOptions = RendererOptions &
  Pick<CreateKernelCompatRendererOptions, 'renderPlugins' | 'targetCapabilities'>;

export function buildKernelCompatOptions(
  canvas: RhiCanvasTarget,
  options: CreateRendererOptions | undefined,
  bundler: BundlerOptions | undefined,
): CreateKernelCompatRendererOptions {
  const sized = canvas as { readonly width?: number; readonly height?: number } | null | undefined;
  const width = positiveCanvasDimension(sized?.width);
  const height = positiveCanvasDimension(sized?.height);
  const gpuDeviceObserver = resolveRecorderDeviceObserver(canvas, options);
  const deviceFaults = resolveCompatDeviceFaults(options);
  return {
    ...(bundler === undefined ? {} : { bundler }),
    ...(gpuDeviceObserver === undefined ? {} : { gpuDeviceObserver }),
    ...(deviceFaults === undefined ? {} : { deviceFaults }),
    ...(options?.gpuPassTiming === undefined ? {} : { gpuPassTiming: options.gpuPassTiming }),
    ...(options?.renderBackend === undefined ? {} : { renderBackend: options.renderBackend }),
    ...(options?.maxRenderShortSide === undefined
      ? {}
      : { maxRenderShortSide: options.maxRenderShortSide }),
    ...(options?.androidBackendPolicy === undefined
      ? {}
      : { androidBackendPolicy: options.androidBackendPolicy }),
    ...(options?.resolveRecoveryCanvas === undefined
      ? {}
      : { resolveRecoveryCanvas: options.resolveRecoveryCanvas }),
    ...(options?.features === undefined ? {} : { features: options.features }),
    ...(options?.receivedWorldSystems === undefined
      ? {}
      : { receivedWorldSystems: options.receivedWorldSystems }),
    ...(options?.water === undefined ? {} : { water: options.water }),
    ...(options?.standardProfile === undefined ? {} : { standardProfile: options.standardProfile }),
    ...(options?.outputColorSpace === undefined
      ? {}
      : { outputColorSpace: options.outputColorSpace }),
    ...(options?.surfaceAlphaMode === undefined
      ? {}
      : { surfaceAlphaMode: options.surfaceAlphaMode }),
    ...(options?.renderPlugins === undefined ? {} : { renderPlugins: options.renderPlugins }),
    ...(options?.targetCapabilities === undefined
      ? {}
      : { targetCapabilities: options.targetCapabilities }),
    ...buildDiagnosticCompatOptions(options),
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    validateWorldPhysics: validateWorldPhysicsForDraw,
  };
}

async function createKernelDefaultRenderer(
  canvas: RhiCanvasTarget,
  options: CreateRendererOptions | undefined,
  bundler: BundlerOptions | undefined,
): Promise<Result<Renderer, EngineEnvironmentError | RenderError>> {
  const compat = await createKernelCompatRenderer(
    canvas,
    buildKernelCompatOptions(canvas, options, bundler),
  );
  if (!compat.ok) {
    if (compat.error instanceof EngineEnvironmentError) return err(compat.error);
    if (compat.error instanceof RenderFeatureRegistrationConflictError) {
      return err(compat.error as unknown as RenderError);
    }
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
  options?: CreateRendererOptions,
  bundler?: BundlerOptions,
): Promise<Result<Renderer, EngineEnvironmentError | RenderError>> {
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
