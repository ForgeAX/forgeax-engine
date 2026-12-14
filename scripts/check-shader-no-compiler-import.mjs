#!/usr/bin/env node
// AC-06 (c): @forgeax/engine-shader/src/**/*.ts must not import build-core.
//
// banned import set:
//   - @forgeax/engine-shader-compiler (and any subpath such as ./naga or ./program)
//   - @forgeax/engine-render-wasm       (Rust crate + raw bindings)
//   - legacy @forgeax/engine-naga / bare `naga` / `naga-wasm` symbols
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const root = process.argv[2] ?? 'packages/shader/src';
const pat =
  /(?:import\s+[^'"`]*from\s*|import\s*\(|require\s*\()\s*['"]((?:@forgeax\/engine-(?:shader-compiler|render-wasm|naga)|@forgeax\/engine\/(?:shader-compiler|render-wasm|naga)|@forgeax\/(?:shader-compiler|render-wasm|naga)|naga-wasm?)(?:\/[^'"`]*)?)['"]/;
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
    else if (p.endsWith('.ts')) {
      const m = readFileSync(p, 'utf8').match(pat);
      if (m) hits.push({ path: p, hit: m[0] });
    }
  }
}

walk(root);

if (hits.length > 0) {
  process.stderr.write(`AC-06 (c) FAIL: ${root} src imports contain banned packages:\n`);
  for (const h of hits) process.stderr.write(`  ${h.path}: ${h.hit}\n`);
  process.stderr.write(
    `[hint] @forgeax/engine-shader is runtime-only; route build-time work through @forgeax/engine-shader-compiler (including ./naga) / @forgeax/engine-vite-plugin-shader instead.\n`,
  );
  process.exit(1);
}
process.stdout.write(`AC-06 (c) OK: ${root} src import grep clean\n`);
