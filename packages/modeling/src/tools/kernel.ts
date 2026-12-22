import { readFileSync } from 'node:fs';
import { err, ok, type Result } from '@forgeax/engine-types';
import {
  getModelingKernelWasm,
  initModelingKernelWasmSync,
  modelingKernelWasmUrl,
} from '@forgeax/modeling-kernel';
import { ModelingError } from '../errors';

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
        detail: { capability: 'modeling-kernel', cause: String(cause) },
        hint: 'build it with `pnpm --filter @forgeax/modeling-kernel build:wasm` and rebuild the package',
      }),
    );
  }
}
