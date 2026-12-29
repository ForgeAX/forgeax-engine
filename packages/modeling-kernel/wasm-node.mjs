import { readFileSync } from 'node:fs';
import {
  getLoadedModelingKernelTier,
  getModelingKernelWasm,
  initBundledModelingKernelWasmSync,
  registerModelingKernelWasmEnsurer,
  upgradeOrInitBundledFullWasmSync,
} from './dist/wasm.mjs';

export * from './dist/wasm.mjs';

// Pack workers and implicit callers reuse whichever tier is active, defaulting to full in Node.
export function ensureModelingKernelWasm() {
  enableModelingKernelAutoInit();
  const cached = getModelingKernelWasm();
  if (cached !== undefined) return cached;
  return initBundledModelingKernelWasmSync(
    readFileSync(new URL('./dist/modeling_kernel.wasm', import.meta.url)),
  );
}

/** Explicitly opt into lazy full-tier WASM auto-initialization on Node hosts. */
export function enableModelingKernelAutoInit() {
  registerModelingKernelWasmEnsurer(ensureModelingKernelWasm, 'full');
}

// Explicit loadModelingKernel() ensures the 'full' tier is active (upgrading 'poly' when 0 handles are live).
export async function loadModelingKernel() {
  enableModelingKernelAutoInit();
  const cached = getModelingKernelWasm();
  if (cached !== undefined && getLoadedModelingKernelTier() === 'full') return cached;
  return upgradeOrInitBundledFullWasmSync(
    readFileSync(new URL('./dist/modeling_kernel.wasm', import.meta.url)),
  );
}
