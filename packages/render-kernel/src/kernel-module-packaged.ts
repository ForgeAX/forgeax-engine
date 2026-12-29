export type KernelModuleBackend = 'webgpu' | 'webgl2';

function defaultKernelBackend(): KernelModuleBackend {
  const gpu = (globalThis.navigator as { gpu?: unknown } | undefined)?.gpu;
  return gpu !== undefined && gpu !== null ? 'webgpu' : 'webgl2';
}

/** Browser, Worker and Node load the matching split render-wasm payload through its one owner. */
// forgeax-async-whitelist: wasm-bindgen — delegates to the canonical WASM owner
export async function initializeKernelModule(backend?: KernelModuleBackend): Promise<unknown> {
  const selected = backend ?? defaultKernelBackend();
  if (selected === 'webgpu') {
    const module = await import('@forgeax/engine-render-wasm/webgpu');
    return module.ensureReady();
  }
  const module = await import('@forgeax/engine-render-wasm/webgl2');
  return module.ensureReady();
}
