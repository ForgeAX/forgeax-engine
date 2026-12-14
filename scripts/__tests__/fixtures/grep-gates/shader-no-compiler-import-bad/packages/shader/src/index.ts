// Violation fixture: @forgeax/engine-shader runtime package must not import
// @forgeax/engine-render-wasm (build-core). check-shader-no-compiler-import.mjs
// should exit 1.
import { ensureReady } from '@forgeax/engine-render-wasm';

export const init = async () => ensureReady();
