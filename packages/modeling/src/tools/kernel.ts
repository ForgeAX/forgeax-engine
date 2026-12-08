import { readFileSync } from 'node:fs';
import { ModelingError } from '@forgeax/engine-modeling';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  getModelingKernelWasm,
  initModelingKernelWasmSync,
  modelingKernelWasmUrl,
} from '@forgeax/modeling-kernel';

/**
 * Load the modeling kernel payload into this Node process, once. Sessions created afterwards
 * run their supported operators in the kernel, and `composeSurface` becomes available. The
 * MeshJob cook Worker does this itself; scripts, tests and benchmarks call it explicitly so
 * they measure the backend a cooked asset runs on.
 */
export function initModelingKernel(): Result<void, ModelingError> {
  if (getModelingKernelWasm() !== undefined) return ok(undefined);
  try {
    initModelingKernelWasmSync(readFileSync(modelingKernelWasmUrl()));
    return ok(undefined);
  } catch (cause) {
    return err(
      new ModelingError({
        code: 'model-capability-unavailable',
        expected: 'the modeling kernel payload is built and loadable',
        detail: { capability: 'modeling-kernel-wasm', cause: String(cause) },
        hint: 'build it with `pnpm --filter @forgeax/modeling-kernel-wasm build:wasm` and rebuild the package',
      }),
    );
  }
}
