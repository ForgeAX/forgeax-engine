import { initializeKernelModule } from '@forgeax/engine-render-kernel/kernel-module-runtime';

export interface EnsureKernelModuleReadyOptions {
  /**
   * Optional backend split selector so browsers only download the lean WebGPU or WebGL2
   * WASM module they actually need. Omitting it loads the full compatibility bundle.
   */
  readonly backend?: 'webgpu' | 'webgl2' | undefined;
  /**
   * Instantiates the kernel's WASM module on a host that cannot load the packaged payload
   * itself, such as a mini-game runtime with its own WebAssembly entry.
   */
  // forgeax-async-whitelist: wasm-bindgen — host or packaged WASM initialization
  readonly initFn?: () => Promise<unknown>;
}

type KernelCacheKey = 'default' | 'webgpu' | 'webgl2';

// forgeax-async-whitelist: wasm-bindgen — pending and settled initializations share one Promise per owner
let customInitPromise: Promise<unknown> | null = null;
const cachedPromises = new Map<KernelCacheKey, Promise<unknown>>();

/**
 * The initialized WASM module that contains the kernel. A host-provided `initFn` takes
 * precedence for the whole realm; otherwise each backend key caches independently so a
 * WebGPU -> WebGL2 fallback can lazily load the WebGL2 module without re-initializing WebGPU.
 * A failed attempt clears its slot and is retried by the next call.
 */
export function ensureKernelModuleReady(
  options: EnsureKernelModuleReadyOptions = {},
  // forgeax-async-whitelist: wasm-bindgen — cached WASM namespace initialization
): Promise<unknown> {
  if (options.initFn !== undefined) {
    customInitPromise ??= Promise.resolve()
      .then(options.initFn)
      .catch((cause: unknown) => {
        customInitPromise = null;
        throw cause;
      });
    return customInitPromise;
  }
  if (customInitPromise !== null) {
    return customInitPromise;
  }
  const key: KernelCacheKey = options.backend ?? 'default';
  let cached = cachedPromises.get(key);
  if (cached === undefined) {
    cached = Promise.resolve()
      .then(() => initializeKernelModule(options.backend))
      .catch((cause: unknown) => {
        if (cachedPromises.get(key) === cached) cachedPromises.delete(key);
        throw cause;
      });
    cachedPromises.set(key, cached);
  }
  return cached;
}

/** Test seam: forgets all shared initializations. */
export function resetKernelModuleForTests(): void {
  customInitPromise = null;
  cachedPromises.clear();
}
