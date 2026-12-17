#!/usr/bin/env node
// MVP-2.5 dual-path smoke test: (A) engine SDK install + (C) production grep.
// (A) `@forgeax/engine-shader-compiler/naga` and `@forgeax/engine-render-wasm` resolve cleanly from packages/shader-compiler.
// (C) Invoke the three AC-06 grep scripts (dist + dep graph + src); all must exit 0.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

const consumerPkg = join(root, 'packages', 'shader-compiler', 'package.json');
const require = createRequire(consumerPkg);
try {
  const pkg = JSON.parse(readFileSync(consumerPkg, 'utf8'));
  if (!pkg.exports?.['./naga']) {
    throw new Error('missing ./naga subpath export in @forgeax/engine-shader-compiler');
  }
  const resolved = require.resolve('@forgeax/engine-render-wasm/package.json');
  process.stdout.write(
    `MVP-2.5 (A) OK: @forgeax/engine-shader-compiler/naga + @forgeax/engine-render-wasm resolved at ${resolved}\n`,
  );
} catch (e) {
  process.stderr.write(
    `MVP-2.5 (A) FAIL: cannot resolve @forgeax/engine-shader-compiler/naga -> @forgeax/engine-render-wasm (run pnpm install): ${e instanceof Error ? e.message : String(e)}\n`,
  );
  process.exit(1);
}

const scripts = [
  'check-shader-no-naga-in-dist.mjs',
  'check-shader-runtime-deps.mjs',
  'check-shader-no-compiler-import.mjs',
];
for (const s of scripts) {
  const r = spawnSync(process.execPath, [join(root, 'scripts', s)], {
    cwd: root,
    encoding: 'utf8',
    stdio: 'inherit',
  });
  if (r.status !== 0) {
    process.stderr.write(`MVP-2.5 (C) FAIL: ${s} exited with status ${r.status}\n`);
    process.exit(1);
  }
}
process.stdout.write('MVP-2.5 (C) OK: AC-06 triple gate all green\n');
