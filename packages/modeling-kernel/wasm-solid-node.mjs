import { readFileSync } from 'node:fs';
import {
  getModelingKernelSolidWasm,
  initBundledModelingKernelSolidWasmSync,
  registerModelingKernelWasmEnsurer,
} from './dist/wasm-solid.mjs';

export * from './dist/wasm-solid.mjs';

/** Load the bundled lean `runtime-core` modeling WASM synchronously on Node hosts. */
export function ensureModelingKernelSolidWasm() {
  enableModelingKernelSolidAutoInit();
  const cached = getModelingKernelSolidWasm();
  if (cached !== undefined) return cached;
  return initBundledModelingKernelSolidWasmSync(
    readFileSync(new URL('./dist/modeling_kernel_core.wasm', import.meta.url)),
  );
}

/** Explicitly opt into lazy `runtime-core` WASM auto-initialization on Node hosts. */
export function enableModelingKernelSolidAutoInit() {
  registerModelingKernelWasmEnsurer(
    ensureModelingKernelSolidWasm,
    'core',
  );
}

export async function loadModelingKernelSolid() {
  enableModelingKernelSolidAutoInit();
  return ensureModelingKernelSolidWasm();
}
