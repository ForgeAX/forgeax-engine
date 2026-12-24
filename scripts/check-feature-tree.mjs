#!/usr/bin/env node
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import {
  ENGINE_FEATURES_FILE,
  loadFeatureTree,
  renderFeatureTreeMarkdown,
  validateFeatureTree,
} from './lib/feature-tree.mjs';

export function checkFeatureTree(root = process.cwd()) {
  let tree;
  try {
    tree = loadFeatureTree(root);
  } catch (error) {
    return {
      ok: false,
      errors: [
        `failed to load ${ENGINE_FEATURES_FILE}: ${error instanceof Error ? error.message : String(error)}`,
      ],
      stats: null,
      tree: null,
    };
  }
  const result = validateFeatureTree(root, tree);
  return { ...result, tree };
}

function main() {
  const args = new Set(process.argv.slice(2));
  const root = resolve(process.env.FORGEAX_ROOT ?? process.cwd());
  const result = checkFeatureTree(root);
  if (!result.ok) {
    console.error(`[feature-tree] FAIL (${result.errors.length} violation(s))`);
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  if (args.has('--print-tree')) {
    process.stdout.write(renderFeatureTreeMarkdown(result.tree));
    return;
  }
  const { nodes, leaves, packages, workspacePackages, docs, docLineLimit } = result.stats;
  console.log(
    `[feature-tree] PASS nodes=${nodes} packages=${packages}/${workspacePackages} leaves=${leaves} docs=${docs} maxDocLines=${docLineLimit}`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
