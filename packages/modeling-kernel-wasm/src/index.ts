import type { ModelingKernelWasmExports } from './generated/modeling-kernel-abi';

export type { ModelingKernelWasmExports } from './generated/modeling-kernel-abi';

let cachedExports: ModelingKernelWasmExports | undefined;

/** Instantiate from caller-supplied WASM bytes (works in Browser, Worker, Node, and mini-games). */
export function initModelingKernelWasmSync(bytes: BufferSource): ModelingKernelWasmExports {
  const mod = new WebAssembly.Module(bytes);
  const instance = new WebAssembly.Instance(mod, {});
  cachedExports = instance.exports as unknown as ModelingKernelWasmExports;
  return cachedExports;
}

/** Async instantiation from bytes or a `Response` (preferred in browsers for large modules). */
export async function initModelingKernelWasm(
  source: BufferSource | Response | PromiseLike<Response>,
): Promise<ModelingKernelWasmExports> {
  if (cachedExports !== undefined) return cachedExports;
  const resolved = await source;
  if (typeof Response !== 'undefined' && resolved instanceof Response) {
    const result = await WebAssembly.instantiateStreaming(resolved, {});
    cachedExports = result.instance.exports as unknown as ModelingKernelWasmExports;
    return cachedExports;
  }
  const result = await WebAssembly.instantiate(resolved as BufferSource, {});
  cachedExports = result.instance.exports as unknown as ModelingKernelWasmExports;
  return cachedExports;
}

/** Return the initialized singleton WASM exports, or undefined if not yet loaded. */
export function getModelingKernelWasm(): ModelingKernelWasmExports | undefined {
  return cachedExports;
}

/** Resolve the bundled `modeling_kernel.wasm` URL relative to this module. */
export function modelingKernelWasmUrl(): URL {
  const rel = import.meta.url.endsWith('/src/index.ts')
    ? '../dist/modeling_kernel.wasm'
    : './modeling_kernel.wasm';
  return new URL(rel, import.meta.url);
}
