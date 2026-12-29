// packages/render-wasm/src/index.ts — full compatibility ensureReady singleton wrapper.
//
// Keeps the merged wgpu + naga + composer WASM surface for existing callers and tests.
// Modular consumers import `@forgeax/engine-render-wasm/webgpu`, `/webgl2`, or `/composer`.

import init, * as wasm from '../pkg/render_wasm.js';
import { createWasmLoader } from './loader.js';

export type WgpuWasm = typeof wasm;

const loader = createWasmLoader<WgpuWasm>(
  {
    label: 'render-wasm',
    wasmUrl: () => new URL('../pkg/render_wasm_bg.wasm', import.meta.url),
    manifestUrl: () => new URL('../pkg/provenance.json', import.meta.url),
    glueBytesUrl: () => new URL('../dist/render_wasm_glue.bytes', import.meta.url),
    moduleUrl: import.meta.url,
  },
  init,
  wasm as WgpuWasm,
);

export const ensureReady = loader.ensureReady;

/** Identity of the successfully initialized native compiler, never a disk-only claim. */
export const getCompilerFingerprint = loader.getCompilerFingerprint;
