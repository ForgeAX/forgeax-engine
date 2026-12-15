import type { UiGpuFrame } from '@forgeax/engine-types';
import { gpuShaders } from '@forgeax/engine-ui-blitz';
import { createGpuUiRaster } from '../../../../packages/render/src/assembly/gpu-ui-raster.ts';

export type EngineRenderMode = 'webgpu' | 'cpu';

export interface GpuRasterHostStatus {
  readonly mode: EngineRenderMode;
  readonly available: boolean;
  readonly ready: boolean;
  readonly adapterLabel: string;
  readonly error?: string;
}

export interface GpuRasterReadback {
  readonly rgba: Uint8Array;
  readonly gpuRasterMs: number;
  readonly passCount: number;
  readonly adapterLabel: string;
}

type GpuUiRasterInstance = Awaited<ReturnType<typeof createGpuUiRaster>>;

interface InitializedHost {
  readonly device: GPUDevice;
  readonly raster: GpuUiRasterInstance;
  readonly adapterLabel: string;
}

const MODE_STORAGE_KEY = 'forgeax-ui-bench-render-mode';

let preferredMode: EngineRenderMode = (() => {
  try {
    const saved =
      typeof localStorage !== 'undefined' ? localStorage.getItem(MODE_STORAGE_KEY) : null;
    if (saved === 'webgpu' || saved === 'cpu') return saved;
  } catch {
    // Ignore storage restrictions.
  }
  return 'webgpu';
})();

let hostPromise: Promise<InitializedHost | null> | null = null;
let readyHost: InitializedHost | null = null;
let initError: string | undefined;
let executionQueue: Promise<void> = Promise.resolve();
const statusListeners = new Set<(status: GpuRasterHostStatus) => void>();

export function getPreferredRenderMode(): EngineRenderMode {
  return preferredMode;
}

export function setPreferredRenderMode(mode: EngineRenderMode): void {
  if (preferredMode === mode) return;
  preferredMode = mode;
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage restrictions.
  }
  notifyStatus();
}

export function onGpuRasterStatusChange(fn: (status: GpuRasterHostStatus) => void): () => void {
  statusListeners.add(fn);
  return () => statusListeners.delete(fn);
}

function getBrowserGpu(): GPU | null {
  if (typeof globalThis === 'undefined') return null;
  const gpu = (globalThis as { navigator?: { gpu?: GPU } }).navigator?.gpu;
  return gpu !== undefined && gpu !== null && typeof gpu === 'object' ? gpu : null;
}

function hasBrowserWebGpu(): boolean {
  return getBrowserGpu() !== null;
}

export function getGpuRasterHostStatus(): GpuRasterHostStatus {
  return {
    mode: preferredMode,
    available: hasBrowserWebGpu() && initError === undefined,
    ready: readyHost !== null,
    adapterLabel: readyHost?.adapterLabel ?? (hasBrowserWebGpu() ? 'WebGPU RHI' : 'CPU Ref'),
    ...(initError === undefined ? {} : { error: initError }),
  };
}

function notifyStatus(): void {
  const status = getGpuRasterHostStatus();
  for (const fn of statusListeners) fn(status);
}

function formatAdapterLabel(info: unknown): string {
  if (info !== null && typeof info === 'object') {
    const rec = info as {
      readonly description?: string;
      readonly device?: string;
      readonly vendor?: string;
      readonly architecture?: string;
    };
    const parts = [rec.description, rec.device, rec.vendor, rec.architecture].filter(
      (s): s is string => typeof s === 'string' && s.trim().length > 0,
    );
    if (parts.length > 0) return parts[0] as string;
  }
  return 'WebGPU RHI';
}

export async function ensureGpuRasterHost(): Promise<InitializedHost | null> {
  if (readyHost !== null) return readyHost;
  const gpu = getBrowserGpu();
  if (gpu === null) {
    initError = 'navigator.gpu unavailable in current environment';
    notifyStatus();
    return null;
  }
  if (hostPromise === null) {
    hostPromise = (async () => {
      try {
        const adapter = await gpu.requestAdapter();
        if (adapter === null) {
          initError = 'WebGPU adapter unavailable in current environment';
          notifyStatus();
          return null;
        }
        const device = await adapter.requestDevice();
        const raster = await createGpuUiRaster({
          device,
          shaders: gpuShaders,
          createShaderModule: async (owner, code) => owner.createShaderModule({ code }),
          retire: (owner, release) => void owner.queue.onSubmittedWorkDone().then(release, release),
        });
        const adapterLabel = formatAdapterLabel(adapter.info);
        readyHost = { device, raster, adapterLabel };
        initError = undefined;
        notifyStatus();
        return readyHost;
      } catch (err) {
        initError = err instanceof Error ? err.message : String(err);
        notifyStatus();
        return null;
      }
    })();
  }
  return hostPromise;
}

/**
 * Executes a prepared `UiGpuFrame` on the real ForgeAX Engine WebGPU RHI
 * sparse-strip rasterizer (`createGpuUiRaster`) and reads back RGBA8 pixels.
 * Serialized on an internal promise queue because the shared rasterizer owns
 * per-frame render targets.
 */
export function rasterizeUiGpuFrame(frame: UiGpuFrame): Promise<GpuRasterReadback | null> {
  let resolveOut: (value: GpuRasterReadback | null) => void = () => {};
  const resultPromise = new Promise<GpuRasterReadback | null>((resolve) => {
    resolveOut = resolve;
  });

  executionQueue = executionQueue.then(async () => {
    try {
      const host = await ensureGpuRasterHost();
      if (host === null) {
        resolveOut(null);
        return;
      }
      const start = performance.now();
      const { device, raster, adapterLabel } = host;
      raster.prepare(frame);
      const texture = raster.texture;
      if (texture === undefined) {
        resolveOut(null);
        return;
      }

      const width = frame.width;
      const height = frame.height;
      const bytesPerRow = Math.ceil((width * 4) / 256) * 256;
      const staging = device.createBuffer({
        label: 'forgeax-bench-ui-readback',
        size: bytesPerRow * height,
        usage: 0x01 | 0x08,
      });

      try {
        const encoder = device.createCommandEncoder({ label: 'forgeax-bench-ui-pass' });
        raster.encode(encoder);
        encoder.copyTextureToBuffer(
          { texture },
          { buffer: staging, bytesPerRow, rowsPerImage: height },
          { width, height, depthOrArrayLayers: 1 },
        );
        device.queue.submit([encoder.finish()]);
        await device.queue.onSubmittedWorkDone();

        await staging.mapAsync(1);
        const rgba = new Uint8Array(width * height * 4);
        try {
          const raw = new Uint8Array(staging.getMappedRange());
          for (let y = 0; y < height; y += 1) {
            rgba.set(raw.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
          }
        } finally {
          staging.unmap();
        }
        const gpuRasterMs = performance.now() - start;
        resolveOut({
          rgba,
          gpuRasterMs,
          passCount: frame.passes.length,
          adapterLabel,
        });
      } finally {
        staging.destroy();
      }
    } catch (err) {
      initError = err instanceof Error ? err.message : String(err);
      notifyStatus();
      resolveOut(null);
    }
  });

  return resultPromise;
}
