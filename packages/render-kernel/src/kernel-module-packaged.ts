/** Browser, Worker and Node load the packaged wgpu-wasm payload through its one owner. */
// forgeax-async-whitelist: wasm-bindgen — delegates to the canonical WASM owner
export async function initializeKernelModule(): Promise<unknown> {
  const module = await import('@forgeax/engine-wgpu-wasm');
  return module.ensureReady();
}
