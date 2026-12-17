import { initializeKernelModule } from '@forgeax/engine-render-kernel/kernel-module-runtime';

export interface EnsureKernelModuleReadyOptions {
  /**
   * Instantiates the kernel's WASM module on a host that cannot load the packaged payload
   * itself, such as a mini-game runtime with its own WebAssembly entry.
   */
  // forgeax-async-whitelist: wasm-bindgen — host or packaged WASM initialization
  readonly initFn?: () => Promise<unknown>;
}

// forgeax-async-whitelist: wasm-bindgen — pending and settled initialization share one Promise
let cachedPromise: Promise<unknown> | null = null;

/**
 * The initialized WASM module that contains the kernel. Every caller shares one
 * initialization; the first call decides the initializer and a failed attempt is retried by
 * the next call.
 */
export function ensureKernelModuleReady(
  options: EnsureKernelModuleReadyOptions = {},
  // forgeax-async-whitelist: wasm-bindgen — cached WASM namespace initialization
): Promise<unknown> {
  // Stay synchronous so callers receive the cached Promise itself.
  cachedPromise ??= Promise.resolve()
    .then(options.initFn ?? initializeKernelModule)
    .catch((cause: unknown) => {
      cachedPromise = null;
      throw cause;
    });
  return cachedPromise;
}

/** Test seam: forgets the shared initialization. */
export function resetKernelModuleForTests(): void {
  cachedPromise = null;
}
