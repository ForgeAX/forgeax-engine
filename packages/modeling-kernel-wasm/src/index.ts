import type { ModelingKernelWasmExports } from './generated/modeling-kernel-abi';

export type { ModelingKernelWasmExports } from './generated/modeling-kernel-abi';

let cachedExports: ModelingKernelWasmExports | undefined;
let explicitInitialization = false;

/** Instantiate from caller-supplied WASM bytes (works in Browser, Worker, Node, and mini-games). */
export function initModelingKernelWasmSync(bytes: BufferSource): ModelingKernelWasmExports {
  const mod = new WebAssembly.Module(bytes);
  cachedExports = new WebAssembly.Instance(mod, {}).exports as unknown as ModelingKernelWasmExports;
  bundledLoad = undefined;
  explicitInitialization = true;
  return cachedExports;
}

export function initBundledModelingKernelWasmSync(bytes: BufferSource): ModelingKernelWasmExports {
  if (cachedExports !== undefined) return cachedExports;
  const mod = new WebAssembly.Module(bytes);
  cachedExports = new WebAssembly.Instance(mod, {}).exports as unknown as ModelingKernelWasmExports;
  return cachedExports;
}

/** Async instantiation from bytes or a `Response` (preferred in browsers for large modules). */
export async function initModelingKernelWasm(
  source: BufferSource | Response | PromiseLike<BufferSource | Response>,
): Promise<ModelingKernelWasmExports> {
  const instance = await instantiateModelingKernelWasm(source, true);
  explicitInitialization = true;
  return instance;
}

async function instantiateModelingKernelWasm(
  source: BufferSource | Response | PromiseLike<BufferSource | Response>,
  replace = false,
): Promise<ModelingKernelWasmExports> {
  if (!replace && cachedExports !== undefined) return cachedExports;
  const resolved = await source;
  if (typeof Response !== 'undefined' && resolved instanceof Response) {
    const result = await WebAssembly.instantiateStreaming(resolved, {});
    const exports = result.instance.exports as unknown as ModelingKernelWasmExports;
    cachedExports = replace ? exports : (cachedExports ?? exports);
    if (replace) bundledLoad = undefined;
    return cachedExports;
  }
  const result = await WebAssembly.instantiate(resolved as BufferSource, {});
  const exports = result.instance.exports as unknown as ModelingKernelWasmExports;
  cachedExports = replace ? exports : (cachedExports ?? exports);
  if (replace) bundledLoad = undefined;
  return cachedExports;
}

/** Return the initialized singleton WASM exports, or undefined if not yet loaded. */
export function getModelingKernelWasm(): ModelingKernelWasmExports | undefined {
  return cachedExports;
}

/** Legacy automatic dispatch uses explicit initialization while operators migrate. */
export function isModelingKernelExplicitlyInitialized(): boolean {
  return explicitInitialization;
}

/** Node can load its packaged bytes synchronously. Other hosts prepare the kernel first. */
export function ensureModelingKernelWasm(): ModelingKernelWasmExports | undefined {
  return cachedExports;
}

let bundledLoad: Promise<ModelingKernelWasmExports> | undefined;

/** Prepare the bundled kernel before running synchronous modeling operations. */
export function loadModelingKernel(): Promise<ModelingKernelWasmExports> {
  if (cachedExports !== undefined) return Promise.resolve(cachedExports);
  bundledLoad ??= instantiateModelingKernelWasm(
    fetch(modelingKernelWasmUrl()).then((response) => {
      if (!response.ok)
        throw new Error(`Could not load the modeling kernel (HTTP ${response.status})`);
      return response.arrayBuffer();
    }),
  ).catch((error: unknown) => {
    bundledLoad = undefined;
    throw error;
  });
  return bundledLoad;
}

/** Resolve the bundled `modeling_kernel.wasm` URL relative to this module. */
export function modelingKernelWasmUrl(): URL {
  const rel = import.meta.url.endsWith('/src/index.ts')
    ? '../dist/modeling_kernel.wasm'
    : './modeling_kernel.wasm';
  return new URL(rel, import.meta.url);
}
