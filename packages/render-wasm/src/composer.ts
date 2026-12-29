// Standalone Naga + naga_oil shader composer singleton loader (no wgpu or kernel runtime).

import init, * as wasm from '../pkg/composer/render_wasm.js';
import { createWasmLoader } from './loader.js';

export type ComposerWasm = typeof wasm;

const loader = createWasmLoader<ComposerWasm>(
  {
    label: 'render-wasm/composer',
    wasmUrl: () => new URL('../pkg/composer/render_wasm_bg.wasm', import.meta.url),
    manifestUrl: () => new URL('../pkg/composer/provenance.json', import.meta.url),
    glueBytesUrl: () => new URL('../dist/render_wasm_composer_glue.bytes', import.meta.url),
    moduleUrl: import.meta.url,
  },
  init,
  wasm as ComposerWasm,
);

export const ensureReady = loader.ensureReady;

export const getCompilerFingerprint = loader.getCompilerFingerprint;

/** DAG-safe L0 kernel plugin descriptor (zero `@forgeax/engine-plugin` runtime dep). */
export const renderWasmComposerPlugin = /*#__PURE__*/ Object.freeze({
  name: 'forgeax.kernel.render-wasm.composer',
  apply() {},
  [Symbol.for('forgeax.plugin.descriptor')]: Object.freeze({
    id: 'forgeax.kernel.render-wasm.composer',
    displayName: 'Render WASM Shader Composer (Naga)',
    realm: 'render',
    tier: 'kernel',
    origin: 'engine',
    capabilities: Object.freeze(['webgpu']),
  }),
});
