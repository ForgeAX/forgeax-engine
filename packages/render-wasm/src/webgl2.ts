// WebGL2 fallback render-wasm singleton loader (loaded only when WebGPU is unavailable or disabled).

import init, * as wasm from '../pkg/webgl2/render_wasm.js';
import { createWasmLoader } from './loader.js';

export type WebGl2Wasm = typeof wasm;

const loader = createWasmLoader<WebGl2Wasm>(
  {
    label: 'render-wasm/webgl2',
    wasmUrl: () => new URL('../pkg/webgl2/render_wasm_bg.wasm', import.meta.url),
    manifestUrl: () => new URL('../pkg/webgl2/provenance.json', import.meta.url),
    glueBytesUrl: () => new URL('../dist/render_wasm_webgl2_glue.bytes', import.meta.url),
    moduleUrl: import.meta.url,
  },
  init,
  wasm as WebGl2Wasm,
);

export const ensureReady = loader.ensureReady;

export const getCompilerFingerprint = loader.getCompilerFingerprint;

/** DAG-safe L0 kernel plugin descriptor (zero `@forgeax/engine-plugin` runtime dep). */
export const renderWasmWebGl2Plugin = /*#__PURE__*/ Object.freeze({
  name: 'forgeax.kernel.render-wasm.webgl2',
  apply() {},
  [Symbol.for('forgeax.plugin.descriptor')]: Object.freeze({
    id: 'forgeax.kernel.render-wasm.webgl2',
    displayName: 'Render WASM Backend (WebGL2)',
    realm: 'render',
    tier: 'kernel',
    origin: 'engine',
    capabilities: Object.freeze(['webgl2']),
    fallbackGroup: 'forgeax.kernel.render-wasm',
    priority: 10,
  }),
});
