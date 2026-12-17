/** Browser, Worker and Node load the packaged render-wasm payload through its one owner. */
// forgeax-async-whitelist: wasm-bindgen — delegates to the canonical WASM owner
export async function initializeKernelModule(): Promise<unknown> {
  const module = await import('@forgeax/engine-render-wasm');
  return module.ensureReady();
}
