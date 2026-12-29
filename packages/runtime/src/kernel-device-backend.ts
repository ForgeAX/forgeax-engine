import type { RendererOptions } from '@forgeax/engine-render';
import { ensureKernelModuleReady } from '@forgeax/engine-render-kernel';
import { isAndroidBrowserHost, resolveAndroidBrowserBackend } from './android-backend-policy';

export type KernelRequestedBackend = 'auto' | 'webgpu' | 'webgl2';
export type KernelDeviceBackend = 'webgpu' | 'webgl2';

export interface KernelAdapterInfo {
  readonly vendor: string;
  readonly architecture: string;
  readonly device: string;
  readonly description: string;
  readonly isFallbackAdapter: boolean | null;
}

export interface KernelBackendDecision {
  readonly requested: KernelRequestedBackend;
  readonly backend: KernelDeviceBackend;
  readonly reason: string;
  readonly isAndroidHost: boolean;
  /**
   * Whether primary backend selection already probed WebGPU adapter availability:
   * - `true`: an adapter was granted and admitted by host policy
   * - `false`: `navigator.gpu` was absent, no adapter was granted, or host policy rejected WebGPU
   * - `undefined`: explicit backend preference bypassed primary WebGPU probing
   */
  readonly webgpuAdapterProbed: boolean | undefined;
  /** True when the probed WebGPU adapter is a CPU software/fallback adapter (e.g. SwiftShader/llvmpipe). */
  readonly isSoftwareAdapter?: boolean | undefined;
  /** Adapter identity reported by the probed WebGPU adapter, when available. */
  readonly adapterInfo?: KernelAdapterInfo | undefined;
}

export function isSoftwareAdapterInfo(info: KernelAdapterInfo | undefined): boolean {
  if (info === undefined) return false;
  if (info.isFallbackAdapter === true) return true;
  const text =
    `${info.vendor} ${info.architecture} ${info.device} ${info.description}`.toLowerCase();
  return (
    text.includes('swiftshader') ||
    text.includes('llvmpipe') ||
    text.includes('lavapipe') ||
    text.includes('software') ||
    text.includes('subzero') ||
    text.includes('basic render driver')
  );
}

export function readWebGpuAdapterInfo(adapter: unknown): KernelAdapterInfo | undefined {
  if (adapter === null || typeof adapter !== 'object') return undefined;
  const candidate = adapter as {
    readonly isFallbackAdapter?: boolean;
    readonly info?: {
      readonly isFallbackAdapter?: boolean;
      readonly vendor?: string;
      readonly architecture?: string;
      readonly device?: string;
      readonly description?: string;
    };
    readonly adapterInfo?: {
      readonly isFallbackAdapter?: boolean;
      readonly vendor?: string;
      readonly architecture?: string;
      readonly device?: string;
      readonly description?: string;
    };
  };
  const info = candidate.info ?? candidate.adapterInfo;
  const fallbackFlag =
    typeof info?.isFallbackAdapter === 'boolean'
      ? info.isFallbackAdapter
      : typeof candidate.isFallbackAdapter === 'boolean'
        ? candidate.isFallbackAdapter
        : null;
  if (info === undefined && fallbackFlag === null) return undefined;
  return Object.freeze({
    vendor: typeof info?.vendor === 'string' ? info.vendor : '',
    architecture: typeof info?.architecture === 'string' ? info.architecture : '',
    device: typeof info?.device === 'string' ? info.device : '',
    description: typeof info?.description === 'string' ? info.description : '',
    isFallbackAdapter: fallbackFlag,
  });
}

function isSoftwareWebGpuAdapter(adapter: unknown): boolean {
  return isSoftwareAdapterInfo(readWebGpuAdapterInfo(adapter));
}

/**
 * Resolves the primary browser GPU backend for a single kernel creation attempt, carrying the
 * host policy and capability evidence so callers do not repeat backend selection.
 */
export async function resolveKernelDeviceBackend(options?: {
  readonly renderBackend?: RendererOptions['renderBackend'] | undefined;
  readonly androidBackendPolicy?: RendererOptions['androidBackendPolicy'] | undefined;
}): Promise<KernelBackendDecision> {
  const requested: KernelRequestedBackend = options?.renderBackend ?? 'auto';
  const isAndroidHost = isAndroidBrowserHost();
  if (requested === 'webgpu') {
    return {
      requested,
      backend: 'webgpu',
      reason: 'explicit-webgpu',
      isAndroidHost,
      webgpuAdapterProbed: undefined,
    };
  }
  if (requested === 'webgl2') {
    return {
      requested,
      backend: 'webgl2',
      reason: 'explicit-webgl2',
      isAndroidHost,
      webgpuAdapterProbed: undefined,
    };
  }
  const gpu = (
    globalThis.navigator as { gpu?: { requestAdapter?: () => Promise<unknown> } | null } | undefined
  )?.gpu;
  if (gpu === undefined || gpu === null || typeof gpu.requestAdapter !== 'function') {
    return {
      requested,
      backend: 'webgl2',
      reason: 'auto-webgpu-unavailable',
      isAndroidHost,
      webgpuAdapterProbed: false,
    };
  }
  if (isAndroidHost) {
    const resolution = await resolveAndroidBrowserBackend({
      policy: options?.androidBackendPolicy ?? 'permissive',
    });
    return resolution.backend === 'webgpu'
      ? {
          requested,
          backend: 'webgpu',
          reason: 'auto-android-webgpu',
          isAndroidHost: true,
          webgpuAdapterProbed: true,
        }
      : {
          requested,
          backend: 'webgl2',
          reason: `auto-android-webgl2:${resolution.reason}`,
          isAndroidHost: true,
          webgpuAdapterProbed: false,
        };
  }
  const adapter = await gpu.requestAdapter().catch(() => null);
  const adapterInfo = readWebGpuAdapterInfo(adapter);
  return adapter === undefined || adapter === null
    ? {
        requested,
        backend: 'webgl2',
        reason: 'auto-webgpu-adapter-unavailable',
        isAndroidHost: false,
        webgpuAdapterProbed: false,
      }
    : {
        requested,
        backend: 'webgpu',
        reason: 'auto-webgpu-adapter-available',
        isAndroidHost: false,
        webgpuAdapterProbed: true,
        ...(isSoftwareWebGpuAdapter(adapter) ? { isSoftwareAdapter: true } : {}),
        ...(adapterInfo === undefined ? {} : { adapterInfo }),
      };
}

/**
 * The browser GPU implementation a kernel that owns its device is created on. `'auto'` takes
 * WebGPU when the host grants an adapter and, on Android, when the Android policy admits it.
 */
export async function selectKernelDeviceBackend(options?: {
  readonly renderBackend?: RendererOptions['renderBackend'] | undefined;
  readonly androidBackendPolicy?: RendererOptions['androidBackendPolicy'] | undefined;
}): Promise<KernelDeviceBackend> {
  return (await resolveKernelDeviceBackend(options)).backend;
}

/**
 * Whether an already-selected WebGL2 host may run a diagnostic headless WebGPU capture twin for
 * `gpuDeviceObserver`. Separated from primary backend selection: reuses prior selection evidence
 * when available, never probes on Android or after a failed WebGPU attempt, and cannot promote
 * the rendering backend.
 */
export async function resolveWebGl2ObserverTwinAllowed(
  decision: KernelBackendDecision,
  actualBackend: KernelDeviceBackend,
  webgpuAttemptFailed: boolean,
): Promise<boolean> {
  if (actualBackend !== 'webgl2') return false;
  if (decision.isAndroidHost || webgpuAttemptFailed) return false;
  if (decision.webgpuAdapterProbed !== undefined) return decision.webgpuAdapterProbed;
  const gpu = (
    globalThis.navigator as { gpu?: { requestAdapter?: () => Promise<unknown> } | null } | undefined
  )?.gpu;
  if (gpu === undefined || gpu === null || typeof gpu.requestAdapter !== 'function') return false;
  const adapter = await gpu.requestAdapter().catch(() => null);
  return adapter !== undefined && adapter !== null;
}

/**
 * Whether a failed kernel creation may be retried on WebGL2: only for `'auto'`, and only when
 * WebGPU failed at its adapter or device, which is before the kernel binds the canvas.
 */
export function mayRetryKernelOnWebGl2(
  renderBackend: RendererOptions['renderBackend'] | undefined,
  attempted: 'webgpu' | 'webgl2',
  failure: string,
): boolean {
  return (
    (renderBackend ?? 'auto') === 'auto' &&
    attempted === 'webgpu' &&
    /kernel-wgpu-(adapter|device)-unavailable/.test(failure)
  );
}

/**
 * The initialized render-wasm module that contains the device-owning kernel for the selected
 * backend (or the full compatibility module when `backend` is omitted), or why this host
 * could not load it.
 */
export async function loadKernelWasmModule(
  backend?: KernelDeviceBackend,
): Promise<
  { readonly ok: true; readonly module: unknown } | { readonly ok: false; readonly reason: string }
> {
  try {
    const ns = (await ensureKernelModuleReady(backend === undefined ? undefined : { backend })) as
      | { createWasmWgpuKernelForCanvas?: unknown; kernelWasmMemory?: unknown }
      | undefined;
    if (
      ns !== undefined &&
      typeof ns.createWasmWgpuKernelForCanvas === 'function' &&
      typeof ns.kernelWasmMemory === 'function'
    ) {
      return { ok: true, module: ns };
    }
    return { ok: false, reason: 'the render-wasm payload has no device-owning kernel' };
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) };
  }
}
