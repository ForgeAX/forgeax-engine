import { readFileSync } from 'node:fs';
import {
  getModelingKernelPolyWasm,
  initBundledModelingKernelPolyWasmSync,
  registerModelingKernelWasmEnsurer,
} from './dist/wasm-poly.mjs';

export * from './dist/wasm-poly.mjs';

// Reuse any already-loaded tier ('poly' or superset 'full'), otherwise load runtime-poly synchronously.
export function ensureModelingKernelPolyWasm() {
  const cached = getModelingKernelPolyWasm();
  if (cached !== undefined) return cached;
  return initBundledModelingKernelPolyWasmSync(
    readFileSync(new URL('./dist/modeling_kernel_poly.wasm', import.meta.url)),
  );
}

registerModelingKernelWasmEnsurer(ensureModelingKernelPolyWasm, 'poly');

export async function loadModelingKernelPoly() {
  return ensureModelingKernelPolyWasm();
}
