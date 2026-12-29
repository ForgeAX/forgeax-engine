/** A native bundle carries no packaged payload; its host passes the initializer. */
// forgeax-async-whitelist: wasm-bindgen — rejects the missing native initialization owner
export async function initializeKernelModule(_backend?: 'webgpu' | 'webgl2'): Promise<never> {
  throw new Error(
    'The kernel WASM module has no packaged payload on this target; call ensureKernelModuleReady({ initFn }) with the host initializer first.',
  );
}
