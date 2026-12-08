import { readFileSync } from 'node:fs';
import { getModelingKernelWasm, initBundledModelingKernelWasmSync } from './dist/index.mjs';

export * from './dist/index.mjs';

// Pack workers acquire the same module instance as explicit WASM callers.
export function ensureModelingKernelWasm() {
  const cached = getModelingKernelWasm();
  if (cached !== undefined) return cached;
  return initBundledModelingKernelWasmSync(
    readFileSync(new URL('./dist/modeling_kernel.wasm', import.meta.url)),
  );
}

export async function loadModelingKernel() {
  return ensureModelingKernelWasm();
}
