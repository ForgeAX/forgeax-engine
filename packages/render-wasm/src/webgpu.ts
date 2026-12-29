// Lean WebGPU-only render-wasm singleton loader (no WebGL2/glow/wgpu-core, no Naga/naga_oil).

import init, * as wasm from '../pkg/webgpu/render_wasm.js';
import { createWasmLoader } from './loader.js';

export type WebGpuWasm = typeof wasm;

const loader = createWasmLoader<WebGpuWasm>(
  {
    label: 'render-wasm/webgpu',
    wasmUrl: () => new URL('../pkg/webgpu/render_wasm_bg.wasm', import.meta.url),
    manifestUrl: () => new URL('../pkg/webgpu/provenance.json', import.meta.url),
    glueBytesUrl: () => new URL('../dist/render_wasm_webgpu_glue.bytes', import.meta.url),
    moduleUrl: import.meta.url,
  },
  init,
  wasm as WebGpuWasm,
);

export const ensureReady = loader.ensureReady;

export const getCompilerFingerprint = loader.getCompilerFingerprint;

/** DAG-safe L0 kernel plugin descriptor (zero `@forgeax/engine-plugin` runtime dep). */
export const renderWasmWebGpuPlugin = /*#__PURE__*/ Object.freeze({
  name: 'forgeax.kernel.render-wasm.webgpu',
  apply() {},
  [Symbol.for('forgeax.plugin.descriptor')]: Object.freeze({
    id: 'forgeax.kernel.render-wasm.webgpu',
    displayName: 'Render WASM Backend (WebGPU)',
    realm: 'render',
    tier: 'kernel',
    origin: 'engine',
    capabilities: Object.freeze(['webgpu']),
    fallbackGroup: 'forgeax.kernel.render-wasm',
    priority: 20,
  }),
});
