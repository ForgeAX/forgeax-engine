// Worker renderer host builder for OffscreenCanvas realms.
// Unconditionally constructs unified `KernelRenderHost` via `createKernelCompatRenderer`.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import { pickDisplay, pickTriangleDisplay } from '@forgeax/engine-picking';
import type { Renderer, RendererOptions } from '@forgeax/engine-render';
import type {
  RendererHostAssembly,
  RendererHostBundlerOptions,
} from '@forgeax/engine-render/internal/host-contract';
import type { KernelRenderHost } from '@forgeax/engine-render/kernel';
import {
  createKernelCompatRenderer,
  type KernelCompatViewportHitPicker,
} from '@forgeax/engine-runtime';

export interface WorkerRendererArchitectureInput {
  readonly rendererOptions: RendererOptions;
  readonly gpuStub?: unknown;
  readonly rhiCapture?: boolean | undefined;
}

export type WorkerRendererHostBundlerOptions = RendererHostBundlerOptions | undefined;

export interface ConstructWorkerRendererHostParams extends WorkerRendererArchitectureInput {
  readonly canvas: OffscreenCanvas;
  readonly bundler: WorkerRendererHostBundlerOptions;
}

export interface ConstructedWorkerRendererHost {
  readonly architecture: 'kernel';
  readonly renderer: Renderer;
  readonly assets: AssetRegistry;
  readonly featureHost: RendererHostAssembly['featureHost'];
  readonly debugDrawHost: RendererHostAssembly['debugDrawHost'];
  readonly initialization: RendererHostAssembly['initialization'];
  readonly kernelHost?: KernelRenderHost | undefined;
  readonly gpuDevice?: GPUDevice | undefined;
}

/** Ray-picking resolver shared by OffscreenCanvas KernelRenderHost workers. */
export function createWorkerViewportHitPicker(): KernelCompatViewportHitPicker {
  return (world, request, mapping) => {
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
  };
}

type KernelWorkerCompatOptions = NonNullable<Parameters<typeof createKernelCompatRenderer>[1]> & {
  readonly rhiInstrumentation?: RendererOptions['rhiInstrumentation'];
  readonly gpuPassTiming?: RendererOptions['gpuPassTiming'];
  readonly profiler?: RendererOptions['profiler'];
};

function buildKernelWorkerDiagnosticOptions(rendererOptions: RendererOptions) {
  return {
    ...(rendererOptions.rhiInstrumentation === undefined
      ? {}
      : { rhiInstrumentation: rendererOptions.rhiInstrumentation }),
    ...(rendererOptions.gpuPassTiming === undefined
      ? {}
      : { gpuPassTiming: rendererOptions.gpuPassTiming }),
    ...(rendererOptions.profiler === undefined ? {} : { profiler: rendererOptions.profiler }),
    ...(rendererOptions.ssrIdentity === undefined
      ? {}
      : { ssrIdentity: rendererOptions.ssrIdentity }),
    ...(rendererOptions.staticShadowBudgetBytes === undefined
      ? {}
      : { staticShadowBudgetBytes: rendererOptions.staticShadowBudgetBytes }),
    ...(rendererOptions.shadowWorkload === undefined
      ? {}
      : { shadowWorkload: rendererOptions.shadowWorkload }),
    ...(rendererOptions.pipelineLibrary === undefined
      ? {}
      : { pipelineLibrary: rendererOptions.pipelineLibrary }),
    ...(rendererOptions.backgroundPipelineLibrary === undefined
      ? {}
      : { backgroundPipelineLibrary: rendererOptions.backgroundPipelineLibrary }),
    ...(rendererOptions.backgroundPipelineLibraryConcurrency === undefined
      ? {}
      : {
          backgroundPipelineLibraryConcurrency:
            rendererOptions.backgroundPipelineLibraryConcurrency,
        }),
    ...(rendererOptions.captureReflectionFallbackReadback === undefined
      ? {}
      : {
          captureReflectionFallbackReadback: rendererOptions.captureReflectionFallbackReadback,
        }),
    ...(rendererOptions.featureTextureReadbackBudgetBytes === undefined
      ? {}
      : {
          featureTextureReadbackBudgetBytes: rendererOptions.featureTextureReadbackBudgetBytes,
        }),
    ...(rendererOptions.textureMipSkip === undefined
      ? {}
      : { textureMipSkip: rendererOptions.textureMipSkip }),
    ...(rendererOptions.dynamicGeometryMeshBudgetBytes === undefined
      ? {}
      : { dynamicGeometryMeshBudgetBytes: rendererOptions.dynamicGeometryMeshBudgetBytes }),
    ...(rendererOptions.assetBudgetBytes === undefined
      ? {}
      : { assetBudgetBytes: rendererOptions.assetBudgetBytes }),
  };
}

function buildKernelWorkerOptions(
  canvas: OffscreenCanvas,
  rendererOptions: RendererOptions,
  bundler: WorkerRendererHostBundlerOptions,
): KernelWorkerCompatOptions {
  return {
    ...(bundler === undefined ? {} : { bundler }),
    ...(rendererOptions.rhi === undefined ? {} : { rhi: rendererOptions.rhi }),
    ...(rendererOptions.renderBackend === undefined
      ? {}
      : { renderBackend: rendererOptions.renderBackend }),
    ...(rendererOptions.androidBackendPolicy === undefined
      ? {}
      : { androidBackendPolicy: rendererOptions.androidBackendPolicy }),
    ...(rendererOptions.features === undefined ? {} : { features: rendererOptions.features }),
    ...(rendererOptions.standardProfile === undefined
      ? {}
      : { standardProfile: rendererOptions.standardProfile }),
    ...buildKernelWorkerDiagnosticOptions(rendererOptions),
    width: canvas.width > 0 ? canvas.width : undefined,
    height: canvas.height > 0 ? canvas.height : undefined,
    pickViewportHit: createWorkerViewportHitPicker(),
  };
}

function isNativeGpuDevice(value: unknown): value is GPUDevice {
  return (
    value !== undefined &&
    value !== null &&
    typeof (value as GPUDevice).createBuffer === 'function' &&
    typeof (value as GPUDevice).createShaderModule === 'function' &&
    typeof (value as GPUDevice).createRenderPipelineAsync === 'function' &&
    typeof (value as GPUDevice).createCommandEncoder === 'function'
  );
}

function resolveNativeGpuDevice(
  compatValue: { readonly renderer: unknown; readonly device?: unknown },
  capturedDevice: GPUDevice | undefined,
): GPUDevice | undefined {
  const fromRenderer = (
    compatValue.renderer as { readonly nativeDevice?: () => unknown }
  ).nativeDevice?.();
  if (isNativeGpuDevice(fromRenderer)) return fromRenderer;
  const fromValue = compatValue.device;
  if (isNativeGpuDevice(fromValue)) return fromValue;
  const unwrappedValue = (fromValue as { readonly nativeDevice?: unknown } | undefined)
    ?.nativeDevice;
  if (isNativeGpuDevice(unwrappedValue)) return unwrappedValue;
  return isNativeGpuDevice(capturedDevice) ? capturedDevice : undefined;
}

async function createKernelCompatCapturingDevice(
  canvas: OffscreenCanvas,
  options: KernelWorkerCompatOptions,
) {
  let capturedDevice: GPUDevice | undefined;
  const adapterProto = typeof GPUAdapter === 'function' ? GPUAdapter.prototype : undefined;
  const originalRequestDevice = adapterProto?.requestDevice;
  if (adapterProto !== undefined && typeof originalRequestDevice === 'function') {
    adapterProto.requestDevice = async function (
      this: GPUAdapter,
      descriptor?: GPUDeviceDescriptor,
    ) {
      const device = await originalRequestDevice.call(this, descriptor);
      capturedDevice = device;
      return device;
    };
  }
  try {
    const compat = await createKernelCompatRenderer(canvas, options);
    return { compat, capturedDevice };
  } finally {
    if (adapterProto !== undefined && originalRequestDevice !== undefined) {
      adapterProto.requestDevice = originalRequestDevice;
    }
  }
}

/**
 * Constructs a Worker renderer host on `OffscreenCanvas` via `createKernelCompatRenderer` (`KernelRenderHost`).
 */
export async function constructWorkerRendererHost(
  params: ConstructWorkerRendererHostParams,
): Promise<ConstructedWorkerRendererHost> {
  const { compat, capturedDevice } = await createKernelCompatCapturingDevice(
    params.canvas,
    buildKernelWorkerOptions(params.canvas, params.rendererOptions, params.bundler),
  );
  if (!compat.ok) {
    throw compat.error;
  }
  return {
    architecture: 'kernel',
    renderer: compat.value.renderer,
    assets: compat.value.assets,
    featureHost: compat.value.featureHost as unknown as RendererHostAssembly['featureHost'],
    debugDrawHost: compat.value.debugDrawHost as unknown as RendererHostAssembly['debugDrawHost'],
    initialization: compat.value.initialization,
    kernelHost: compat.value.host,
    gpuDevice: resolveNativeGpuDevice(compat.value, capturedDevice),
  };
}
