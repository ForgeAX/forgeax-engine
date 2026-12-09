// @forgeax/engine-rhi-wgpu-native - a native wgpu `GPU` and native windows for Node.
//
// `createGpu()` returns a W3C-shaped `GPU` over the opt-in native addon (DX12 on
// Windows, Vulkan on Linux, Metal on macOS) with wgpu's Ray Query extension. A renderer owns its
// device on it through `installNavigatorGpu`. A missing addon is `adapter-unavailable`, never a crash.

import { RAY_QUERY_FEATURE, type RhiError, RhiError as RhiErrorClass } from '@forgeax/engine-rhi';
import { err, ok, type Result } from '@forgeax/engine-types';
import { loadNativeBinding, type NativeWindowBinding } from './binding';
import { NativeWindow, type NativeWindowOptions } from './window';

export type {
  NativePresentMode,
  NativeWindow,
  NativeWindowCanvas,
  NativeWindowEvent,
  NativeWindowFacts,
  NativeWindowOptions,
} from './window';

import {
  GPUInternalError,
  GPUOutOfMemoryError,
  GPUPipelineError,
  GPUUncapturedErrorEvent,
  GPUValidationError,
  NativeGPU,
} from './gpu';
import { nativeGpuFlags } from './objects';

export { NATIVE_ADDON_PATH } from './binding';
export type { NativeGPU, NativeGPUAdapter, NativeGPUDevice } from './gpu';

let gpu: Result<NativeGPU, RhiError> | undefined;

function hiddenNativeFeatures(): ReadonlySet<string> {
  return new Set(process.env.FORGEAX_WGPU_NATIVE_RAY_QUERY === 'off' ? [RAY_QUERY_FEATURE] : []);
}

/** Create an opt-in same-process native presentation target; no WebView or Rust World is involved. */
export function createNativeWindow(options: NativeWindowOptions): Result<NativeWindow, RhiError> {
  const binding = loadNativeBinding(options.addonPath);
  if (!binding.ok) return binding;
  try {
    const native = new binding.value.NativeWindow(
      JSON.stringify({
        title: options.title ?? 'ForgeAX',
        width: options.width,
        height: options.height,
        ...(options.presentMode === undefined ? {} : { presentMode: options.presentMode }),
        ...(options.fullscreen ? { fullscreen: true } : {}),
      }),
    );
    return ok(bindNativeWindow(native));
  } catch (cause) {
    return err(
      RhiErrorClass.unavailable(
        'the native addon can create a window on its calling thread',
        cause instanceof Error ? cause.message : String(cause),
      ),
    );
  }
}

/** Bind an opaque same-process native Surface created by an external GUI host. */
export function bindNativeWindow(native: NativeWindowBinding): NativeWindow {
  return new NativeWindow(native, hiddenNativeFeatures());
}

export type { NativeWindowBinding } from './binding';

/**
 * The process-wide native `GPU`; `adapter-unavailable` when the addon is not built.
 * `FORGEAX_WGPU_NATIVE_RAY_QUERY=off` withholds `wgpu-ray-query` from its adapters, so
 * the same device can run the non-ray-query lanes for comparison.
 */
export function createGpu(): Result<NativeGPU, RhiError> {
  if (gpu !== undefined) return gpu;
  const binding = loadNativeBinding();
  const hidden = hiddenNativeFeatures();
  gpu = binding.ok ? ok(new NativeGPU(binding.value, hidden)) : err(binding.error);
  return gpu;
}

/**
 * Install the native `GPU` as `navigator.gpu` with the W3C globals, the Node shape
 * `webgpu` (dawn.node) consumers use. Returns the installed `GPU`.
 */
export function installNavigatorGpu(target?: NativeGPU): Result<NativeGPU, RhiError> {
  const native = target === undefined ? createGpu() : ok(target);
  if (!native.ok) return native;
  Object.assign(globalThis as Record<string, unknown>, globals);
  if (!('navigator' in globalThis) || globalThis.navigator === undefined) {
    Object.defineProperty(globalThis, 'navigator', {
      value: {},
      configurable: true,
      writable: true,
    });
  }
  Object.defineProperty(globalThis.navigator, 'gpu', {
    value: native.value,
    configurable: true,
    writable: true,
  });
  return native;
}

/** The wgpu release the addon was built from, or `null` without the addon. */
export function nativeWgpuVersion(): string | null {
  const binding = loadNativeBinding();
  return binding.ok ? binding.value.wgpuVersion() : null;
}

/** W3C global constants and classes a WebGPU consumer may read from `globalThis`. */
export const globals = {
  ...nativeGpuFlags,
  GPUValidationError,
  GPUOutOfMemoryError,
  GPUInternalError,
  GPUPipelineError,
  GPUUncapturedErrorEvent,
} as const;
