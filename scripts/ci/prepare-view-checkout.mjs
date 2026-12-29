#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { hasExpandedSource } from '../lib/source-repository.mjs';
import { cleanRetiredViewSubmoduleCheckout } from './prepare-pnpm-workspace.mjs';
import { submoduleGitEnvironment } from './submodule-git-environment.mjs';

const root = process.cwd();
if (hasExpandedSource(root, 'tools/view', 'package.json')) {
  console.log('[view-checkout] expanded source already present');
} else {
  const entry = spawnSync('git', ['-C', root, 'ls-tree', 'HEAD', '--', 'tools/view'], {
    encoding: 'utf8',
  });
  if (entry.status === 0 && entry.stdout.startsWith('040000 tree ')) {
    cleanRetiredViewSubmoduleCheckout(root);
    if (!existsSync(resolve(root, 'tools/view/package.json'))) {
      console.error('[view-checkout] in-tree tools/view/package.json is missing');
      process.exitCode = 1;
    } else {
      console.log('[view-checkout] in-tree source already present');
    }
  } else {
    const result = spawnSync(
      'git',
      ['submodule', 'update', '--init', '--depth=1', '--', 'tools/view'],
      {
        cwd: root,
        env: submoduleGitEnvironment(root, 'tools/view'),
        stdio: 'inherit',
      },
    );
    if (result.error) console.error(`[view-checkout] ${result.error.message}`);
    process.exitCode = result.status ?? 1;
  }
}
