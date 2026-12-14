#!/usr/bin/env node
// AC-06 (a): production dist must not bundle build-time shader compiler
// surface (@forgeax/engine-shader-compiler including ./naga, or @forgeax/engine-render-wasm).
//
// banned pattern set:
//   - `@forgeax/engine-shader-compiler` (including `./naga` and `./program`)
//   - `@forgeax/engine-render-wasm`       (Rust crate + raw bindings)
//   - legacy `@forgeax/engine-naga` / `@forgeax/naga` / `@forgeax/render-wasm`
//   - `naga_wasm` / `naga_oil`          (literal symbol leakage from Naga WASM shims)
//
// Scope: defaults to packages/shader/dist (the @forgeax/engine-shader runtime
// bundle). Callers may pass an explicit dist root as argv[2].
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const root = process.argv[2] ?? 'packages/shader/dist';
const banned =
  /@forgeax\/(?:engine-)?(?:shader-compiler|render-wasm|naga)\b|naga_wasm|naga_oil|require\(["']naga|import.*["']naga/;
const exts = new Set(['.js', '.mjs', '.cjs']);
const hits = [];

function walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(p);
    else if (exts.has(p.slice(p.lastIndexOf('.')))) {
      const m = readFileSync(p, 'utf8').match(banned);
      if (m) hits.push({ path: p, hit: m[0] });
    }
  }
}

walk(root);

if (hits.length > 0) {
  process.stderr.write(
    `AC-06 (a) FAIL: ${root} contains banned build-core symbols (@forgeax/engine-shader-compiler | @forgeax/engine-render-wasm | naga_wasm | naga_oil):\n`,
  );
  for (const h of hits) process.stderr.write(`  ${h.path}: '${h.hit}'\n`);
  process.stderr.write(
    `[hint] @forgeax/engine-shader runtime bundle must never resolve through @forgeax/engine-shader-compiler (including ./naga) or @forgeax/engine-render-wasm. Trace the import chain from packages/shader/src.\n`,
  );
  process.exit(1);
}
process.stdout.write(`AC-06 (a) OK: no build-core symbols in ${root}\n`);
