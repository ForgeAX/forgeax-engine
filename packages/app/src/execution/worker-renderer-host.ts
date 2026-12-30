// Worker renderer host builder for OffscreenCanvas realms.
// Unconditionally constructs unified `KernelRenderHost` via `createKernelCompatRenderer`.

import type { AssetRegistry } from '@forgeax/engine-assets-runtime';
import type { Renderer, RendererOptions } from '@forgeax/engine-render';
import type {
  RendererHostAssembly,
  RendererHostBundlerOptions,
} from '@forgeax/engine-render/internal/host-contract';
import type { KernelRenderHost } from '@forgeax/engine-render/kernel';
import {
  createKernelCompatRenderer,
  type KernelBackendSelectionReport,
} from '@forgeax/engine-runtime';
import { buildKernelCompatOptions } from '@forgeax/engine-runtime/internal/renderer-host';
import type { AssetDecoderContributionRef } from '@forgeax/engine-types';
import type { AppWater } from '../types';
import { pickViewportHitEntity } from '../viewport-hit-picker';

export interface WorkerRendererArchitectureInput {
  readonly rendererOptions: RendererOptions;
  readonly gpuStub?: unknown;
  readonly rhiCapture?: boolean | undefined;
}

export type WorkerRendererHostBundlerOptions = RendererHostBundlerOptions | undefined;

export interface ConstructWorkerRendererHostParams extends WorkerRendererArchitectureInput {
  readonly canvas: OffscreenCanvas;
  readonly bundler: WorkerRendererHostBundlerOptions;
  /** Observes the WebGPU device a kernel creates for itself; RHI Debug attaches here. */
  readonly gpuDeviceObserver?: RendererOptions['gpuDeviceObserver'];
  /** The bootstrap's water; omitted, the host draws no water. */
  readonly water?: AppWater | undefined;
  /** Explicit or extension asset decoder contributions for this worker renderer. */
  readonly assetDecoderContributions?: readonly AssetDecoderContributionRef[] | undefined;
  /** Decoder selection mode (`'extend'` merges default 3D decoders; `'explicit'` installs only supplied). */
  readonly assetDecoderMode?: 'extend' | 'explicit' | undefined;
  /** Demand-driven pure-ESM Cordis render plugins installed onto the renderer slot host. */
  readonly renderPlugins?: NonNullable<
    Parameters<typeof createKernelCompatRenderer>[1]
  >['renderPlugins'];
  /** Target capability set used to prune unsupported render plugins. */
  readonly targetCapabilities?: NonNullable<
    Parameters<typeof createKernelCompatRenderer>[1]
  >['targetCapabilities'];
}

export interface ConstructedWorkerRendererHost {
  readonly architecture: 'kernel';
  readonly renderer: Renderer;
  readonly assets: AssetRegistry;
  readonly featureHost: RendererHostAssembly['featureHost'];
  readonly debugDrawHost: RendererHostAssembly['debugDrawHost'];
  readonly initialization: RendererHostAssembly['initialization'];
  readonly kernelHost?: KernelRenderHost | undefined;
  /** The WebGPU device the kernel created for itself; absent when it runs on WebGL2. */
  readonly gpuDevice?: GPUDevice | undefined;
  /** Backend selection and fallback evidence for the actually created host. */
  readonly backendSelection?: KernelBackendSelectionReport | undefined;
}

/**
 * Constructs a Worker renderer host on `OffscreenCanvas` via `createKernelCompatRenderer` (`KernelRenderHost`).
 */
export async function constructWorkerRendererHost(
  params: ConstructWorkerRendererHostParams,
): Promise<ConstructedWorkerRendererHost> {
  const compat = await createKernelCompatRenderer(params.canvas, {
    ...(params.water === undefined ? {} : { water: params.water.kernel }),
    ...buildKernelCompatOptions(params.canvas, params.rendererOptions, params.bundler),
    ...(params.assetDecoderContributions === undefined
      ? {}
      : { assetDecoderContributions: params.assetDecoderContributions }),
    ...(params.assetDecoderMode === undefined ? {} : { assetDecoderMode: params.assetDecoderMode }),
    ...(params.renderPlugins === undefined ? {} : { renderPlugins: params.renderPlugins }),
    ...(params.targetCapabilities === undefined
      ? {}
      : { targetCapabilities: params.targetCapabilities }),
    ...(params.gpuDeviceObserver === undefined
      ? {}
      : { gpuDeviceObserver: params.gpuDeviceObserver }),
    pickViewportHit: pickViewportHitEntity,
  });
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
    gpuDevice: compat.value.kernelRenderer.ownedGpuDevice,
    ...(compat.value.kernelRenderer.backendSelection === undefined
      ? {}
      : { backendSelection: compat.value.kernelRenderer.backendSelection }),
  };
}
