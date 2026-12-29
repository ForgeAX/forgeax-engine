#!/usr/bin/env node
// ensure-wasm.mjs — postinstall best-effort hydration of the render-wasm pkg/.
// Thin config over scripts/lib/ensure-wasm-lib.mjs (shared with -fbx, -codec).
//
// pkg/ is a wasm-pack build artifact, not committed (ufbx-style release; see
// .gitignore). The TS entry STATICALLY imports pkg/render_wasm.js, so a no-Rust
// clone with an empty pkg/ fails to typecheck — this fills that gap at install
// time. Failure is non-fatal (graceful degradation): the typecheck/build that
// needs pkg/ fails later with a clear error if neither release nor toolchain
// is available.

import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PKG = join(SCRIPT_DIR, '..', 'pkg');
const presenceMarkers = [
  join(PKG, 'render_wasm.js'),
  join(PKG, 'provenance.json'),
  join(PKG, 'webgpu', 'render_wasm.js'),
  join(PKG, 'webgpu', 'provenance.json'),
  join(PKG, 'webgl2', 'render_wasm.js'),
  join(PKG, 'webgl2', 'provenance.json'),
  join(PKG, 'composer', 'render_wasm.js'),
  join(PKG, 'composer', 'provenance.json'),
];
const { verifyArtifactProvenance, verifyProvenance } = await import('./provenance.mjs');
let ready = false;
if (presenceMarkers.every(existsSync)) {
  try {
    if (existsSync(join(SCRIPT_DIR, '..', 'Cargo.toml'))) {
      const { resolveAsset } = await import('./content-key.mjs');
      const source = await resolveAsset();
      await verifyProvenance({
        expectedSourceContentKey: `sha256-${source.sha256}`,
        requireVariants: true,
      });
    } else {
      const manifest = await verifyArtifactProvenance();
      await verifyProvenance({
        expectedSourceContentKey: manifest.sourceContentKey,
        requireVariants: true,
      });
    }
    ready = true;
    process.stdout.write('[render-wasm] pkg/ WASM and provenance already present -- skipping fetch.\n');
    process.exit(0);
  } catch (error) {
    process.stderr.write(`[render-wasm] existing pkg/ provenance rejected: ${error.message}\n`);
  }
}
const { ensureWasm } = await import('../../../scripts/lib/ensure-wasm-lib.mjs');

process.exit(
  ensureWasm({
    pkgLabel: 'render-wasm',
    presenceMarkers,
    ready,
    fetchScript: join(SCRIPT_DIR, 'fetch-wasm.mjs'),
    skipEnv: process.env.FORGEAX_SKIP_WGPU_WASM_FETCH && !process.env.FORGEAX_SKIP_RENDER_WASM_FETCH ? 'FORGEAX_SKIP_WGPU_WASM_FETCH' : 'FORGEAX_SKIP_RENDER_WASM_FETCH',
    buildHint:
      'pnpm -F @forgeax/engine-render-wasm fetch-wasm  (needs network + published release)\n' +
      '        or pnpm -F @forgeax/engine-render-wasm build:wasm  (needs Rust + wasm-pack)',
  }),
);
