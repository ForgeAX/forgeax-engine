import {
  createKernelRenderHost,
  type KernelRenderHost,
  type KernelRenderHostOptions,
} from '@forgeax/engine-render/kernel';
import {
  type KernelError,
  type KernelGpuDeviceObserver,
  type KernelSubmitFault,
  kernelErr,
  ok,
  type Result,
  type WasmWgpuKernelCanvas,
  type WasmWgpuKernelModule,
  WasmWgpuRenderKernel,
} from '@forgeax/engine-render-kernel';

export interface OwnedKernelRenderHost {
  readonly host: KernelRenderHost;
  readonly kernel: WasmWgpuRenderKernel;
  readonly surfaceFormat?: GPUTextureFormat | undefined;
  readonly deviceLost?: Promise<{ readonly reason: string; readonly message: string }> | undefined;
  readonly onDeviceError?: ((listener: (message: string) => void) => () => void) | undefined;
  readonly enablePassTiming?:
    | ((maxPassesPerFrame: number, maxFramesInFlight: number) => boolean)
    | undefined;
  readonly deviceLimits?: Readonly<Record<string, number>> | undefined;
  readonly timestampPeriodNanoseconds?: number | undefined;
  readonly takeFrameTiming?:
    | (() => ReturnType<WasmWgpuRenderKernel['takeFrameTiming']>)
    | undefined;
  readonly captureKernelJournal?:
    | (() => ReturnType<WasmWgpuRenderKernel['captureJournal']>)
    | undefined;
  readonly setSurfaceColorSpace?:
    | ((cs: 'srgb' | 'display-p3') => Result<boolean, KernelError>)
    | undefined;
  dispose(): void;
}

export type OwnedCanvasOptions = KernelRenderHostOptions & {
  readonly wgpuWasmModule: WasmWgpuKernelModule;
  readonly backend: 'webgpu' | 'webgl2';
  readonly gpuDeviceObserver?: KernelGpuDeviceObserver | undefined;
  readonly submitFault?: (() => KernelSubmitFault | undefined) | undefined;
  readonly surfaceAlphaMode?: 'opaque' | 'premultiplied' | undefined;
  readonly hostSurface?: ((d: GPUDevice) => () => GPUTexture | null | undefined) | undefined;
  readonly journalBudgetBytes?: number | undefined;
  readonly captureTwin?: boolean | undefined;
  readonly captureTwinModule?: WasmWgpuKernelModule | undefined;
};

export async function createKernelRenderHostForCanvas(
  canvas: WasmWgpuKernelCanvas | null,
  options: OwnedCanvasOptions,
): Promise<Result<OwnedKernelRenderHost, KernelError>> {
  let kernel: WasmWgpuRenderKernel;
  try {
    const kOpts: Record<string, unknown> = {};
    for (const k of [
      'gpuDeviceObserver',
      'submitFault',
      'surfaceAlphaMode',
      'hostSurface',
      'journalBudgetBytes',
      'captureTwin',
      'captureTwinModule',
    ] as const)
      if (options[k] !== undefined) kOpts[k] = options[k];
    kernel = await WasmWgpuRenderKernel.createForCanvas(
      options.wgpuWasmModule,
      canvas,
      options.backend,
      kOpts,
    );
  } catch (c) {
    return kernelErr(
      'kernel-surface-unavailable',
      'createKernelRenderHostForCanvas',
      canvas === null
        ? `a headless ${options.backend} device`
        : `a ${options.backend} device for the canvas`,
      c instanceof Error ? c.message : String(c),
    );
  }
  const outputFormat = kernel.surfaceFormat();
  const hr = createKernelRenderHost(kernel, {
    ...options,
    headless: canvas === null && options.hostSurface === undefined,
    ...(outputFormat ? { outputFormat } : {}),
    ...(options.hdrFormat === undefined && kernel.supportsHdrColorTargets()
      ? { hdrFormat: 'rgba16float' as const }
      : {}),
  });
  if (!hr.ok) {
    kernel.dispose();
    return hr;
  }
  let disposed = false;
  return ok({
    host: hr.value,
    kernel,
    surfaceFormat: outputFormat,
    deviceLost: kernel.deviceLost,
    onDeviceError: (l) => kernel.onDeviceError(l),
    setSurfaceColorSpace: (cs) => kernel.setSurfaceColorSpace(cs),
    enablePassTiming: (mp, mf) => kernel.enablePassTiming(mp, mf),
    deviceLimits: kernel.deviceLimits(),
    timestampPeriodNanoseconds: kernel.timestampPeriodNanoseconds(),
    takeFrameTiming: () => kernel.takeFrameTiming(),
    captureKernelJournal: () => kernel.captureJournal(),
    dispose() {
      if (!disposed) {
        disposed = true;
        hr.value.dispose();
        kernel.dispose();
      }
    },
  });
}
