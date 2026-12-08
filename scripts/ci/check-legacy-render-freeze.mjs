#!/usr/bin/env node
// Enforces the Legacy Direct-RHI Freeze policy:
// No new non-test source files may be added to `packages/render/src/world/`,
// `packages/render/src/pipeline/`, `packages/render/src/features/`, or
// `packages/render-graph/src/`. New rendering features MUST be authored as
// `KernelRenderFeature`s over `KernelRenderGraph` in `@forgeax/engine-render-kernel`.
// Bugfixes to existing files and deletions/migrations out of frozen directories remain allowed.

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const BASELINE_PATH = resolve(ROOT, 'scripts/ci/legacy-render-freeze-baseline.json');

const FROZEN_DIRS = [
  'packages/render/src/world',
  'packages/render/src/pipeline',
  'packages/render/src/features',
  'packages/render-graph/src',
];

function collectSourceFiles(dirAbs, out) {
  const entries = readdirSync(dirAbs);
  for (const name of entries) {
    if (name === '__tests__' || name === 'dist' || name === 'node_modules') continue;
    const full = join(dirAbs, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      collectSourceFiles(full, out);
    } else if (/\.(ts|mts|js|mjs|wgsl)$/.test(name) && !/\.test\./.test(name)) {
      out.push(relative(ROOT, full).replace(/\\/g, '/'));
    }
  }
}

const baseline = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
const allowed = new Set(baseline.files);

const current = [];
for (const dir of FROZEN_DIRS) {
  collectSourceFiles(resolve(ROOT, dir), current);
}
current.sort();

const violations = current.filter((f) => !allowed.has(f));
if (violations.length > 0) {
  console.error(
    `[legacy-render-freeze] FAIL: ${violations.length} new file(s) added to frozen direct-RHI directories:`,
  );
  for (const v of violations) {
    console.error(`  - ${v}`);
  }
  console.error(
    '[legacy-render-freeze] HINT: Implement new rendering features on KernelRenderGraph / KernelRenderFeature in @forgeax/engine-render-kernel instead.',
  );
  process.exit(1);
}

const retiredCount = baseline.files.length - current.length;
console.log(
  `[legacy-render-freeze] PASS current=${current.length} baseline=${baseline.files.length} retired=${Math.max(0, retiredCount)}`,
);
