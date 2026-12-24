#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, rmSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitHttpEnvironment } from '../lib/git-http-environment.mjs';
import { hasExpandedSource } from '../lib/source-repository.mjs';
import { cleanRetiredModelingSubmoduleCheckout } from './prepare-pnpm-workspace.mjs';

const STALE_SUBMODULE_LOCKS = [
  'shallow.lock',
  'index.lock',
  'config.lock',
  'HEAD.lock',
  'FETCH_HEAD.lock',
  'packed-refs.lock',
];

function isCurrentActionsWorkspace(root, env = process.env) {
  const workspace = env.GITHUB_WORKSPACE;
  return (
    env.GITHUB_ACTIONS === 'true' &&
    workspace !== undefined &&
    existsSync(workspace) &&
    existsSync(root) &&
    realpathSync(workspace) === realpathSync(root)
  );
}

export function cleanPreCheckoutSubmoduleLocks(root, ownedDirectory, checked, path, logTag) {
  if (!isCurrentActionsWorkspace(root) || !existsSync(ownedDirectory)) return false;
  const checkoutTime = Math.max(
    0,
    ...['HEAD', 'FETCH_HEAD', 'index']
      .map((name) => resolve(root, checked(['rev-parse', '--git-path', name])))
      .filter(existsSync)
      .map((file) => statSync(file).mtimeMs),
  );
  let removed = false;
  for (const lockName of STALE_SUBMODULE_LOCKS) {
    const lock = resolve(ownedDirectory, lockName);
    if (existsSync(lock) && statSync(lock).mtimeMs <= checkoutTime) {
      rmSync(lock, { force: true });
      removed = true;
      console.error(`[${logTag}] removed pre-checkout ${lockName} path=${path}`);
    }
  }
  return removed;
}

export function prepareSourceCheckout(root = process.cwd(), path = 'third_party/wgpu') {
  if (!['third_party/wgpu', 'third_party/blitz', 'packages/modeling'].includes(path)) {
    throw new Error(`[source-checkout] unknown source owner: ${path}`);
  }
  const entry = path === 'packages/modeling' ? 'package.json' : 'Cargo.toml';
  if (hasExpandedSource(root, path, entry)) return { path, status: 'expanded' };
  const env = gitHttpEnvironment(root, 'https://github.com');
  const run = (args) => spawnSync('git', args, { cwd: root, env, encoding: 'utf8' });
  const checked = (args) => {
    const result = run(args);
    if (result.status !== 0)
      throw new Error(
        `[source-checkout] ${args[0]} failed: ${result.stderr || result.error?.message}`,
      );
    return result.stdout.trim();
  };
  const sourceEntry = checked(['ls-tree', 'HEAD', '--', path]);
  // Reused runners can retain nested Git metadata from the former Modeling submodule.
  if (path === 'packages/modeling' && sourceEntry.startsWith('040000 tree ')) {
    if (!existsSync(resolve(root, path, entry)))
      throw new Error(`expanded-source-missing: ${path}/${entry}`);
    cleanRetiredModelingSubmoduleCheckout(root);
    return { path, status: 'expanded' };
  }
  const pin = sourceEntry.match(/^160000 commit ([a-f0-9]{40})\t/);
  if (!pin) throw new Error(`[source-checkout] missing gitlink: ${path}`);
  const expected = pin[1];

  const initialized = existsSync(resolve(root, path, '.git'));
  const ownedDirectory = resolve(root, checked(['rev-parse', '--git-path', `modules/${path}`]));
  if (initialized) {
    const gitDirectory = checked(['-C', path, 'rev-parse', '--absolute-git-dir']);
    if (realpathSync(resolve(gitDirectory)) !== realpathSync(ownedDirectory)) {
      throw new Error(`[source-checkout] refusing foreign submodule Git directory: ${path}`);
    }
  }
  cleanPreCheckoutSubmoduleLocks(root, ownedDirectory, checked, path, 'source-checkout');

  if (initialized && existsSync(resolve(root, path, entry))) {
    const currentHead = run(['-C', path, 'rev-parse', '--verify', 'HEAD']);
    if (currentHead.status === 0 && currentHead.stdout.trim() === expected) {
      const dirty = run(['-C', path, 'status', '--porcelain']);
      if (dirty.status === 0 && dirty.stdout.trim() === '') {
        return { path, commit: expected };
      }
    } else if (currentHead.status !== 0) {
      checked(['submodule', 'sync', '--', path]);
      if (run(['-C', path, 'cat-file', '-e', `${expected}^{commit}`]).status !== 0) {
        checked(['-C', path, 'fetch', '--no-tags', '--depth=1', 'origin', expected]);
        checked(['-C', path, 'cat-file', '-e', `${expected}^{commit}`]);
      }
      checked(['-C', path, 'update-ref', '--no-deref', 'HEAD', expected]);
    }
  }

  checked(['submodule', 'sync', '--', path]);
  checked(['submodule', 'update', '--init', '--force', '--depth=1', '--', path]);
  const actual = checked(['-C', path, 'rev-parse', 'HEAD']);
  if (actual !== expected)
    throw new Error(`[source-checkout] pin mismatch: expected ${expected}, actual ${actual}`);
  return { path, commit: actual };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const paths = process.argv.slice(2);
  if (paths.length === 0) paths.push('third_party/wgpu', 'third_party/blitz');
  console.log(JSON.stringify(paths.map((path) => prepareSourceCheckout(process.cwd(), path))));
}
