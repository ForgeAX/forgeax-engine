#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gitHttpEnvironment } from '../../../scripts/lib/git-http-environment.mjs';

const defaultRoot = dirname(dirname(fileURLToPath(import.meta.url)));

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function runGit(args, cwd, extraEnv = {}, capture = false) {
  const fullArgs = ['-c', 'core.longpaths=true', ...args];
  const result = spawnSync('git', fullArgs, {
    cwd,
    env: { ...process.env, ...extraEnv, GIT_TERMINAL_PROMPT: '0' },
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    encoding: capture ? 'utf8' : undefined,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = capture && result.stderr ? `: ${result.stderr.trim()}` : '';
    throw new Error(`git ${args[0]} exited with ${result.status}${detail}`);
  }
  return capture ? result.stdout : '';
}

function fetchPinned(checkout, commit, environment) {
  const hasCommit = spawnSync('git', ['cat-file', '-e', `${commit}^{commit}`], {
    cwd: checkout,
    stdio: 'ignore',
  });
  if (hasCommit.status === 0) return;

  const args = ['-c', 'core.longpaths=true', 'fetch', '--depth=1', 'origin', commit];
  for (let attempt = 1; ; attempt += 1) {
    const result = spawnSync('git', args, {
      cwd: checkout,
      env: { ...environment, GIT_TERMINAL_PROMPT: '0' },
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status === 0) return;
    if (attempt === 4) throw new Error(`git fetch ${commit} failed after ${attempt} attempts`);
    process.stdout.write(`git fetch ${commit} failed (attempt ${attempt}/4); retrying\n`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, attempt * 15_000);
  }
}

async function computeExpectedStamp(root, patched) {
  const source = JSON.parse(await readFile(join(root, 'scripts/source.json'), 'utf8'));
  const patches = patched
    ? {
        rapier: sha256(await readFile(join(root, 'patches/rapier.patch'))),
        parry: sha256(await readFile(join(root, 'patches/parry.patch'))),
      }
    : {};
  const stampKey = sha256(JSON.stringify({ source, patched, patches }));
  return { source, patched, patches, stampKey };
}

async function verifyExistingTarget(targetDir, expected) {
  const stampPath = join(targetDir, '.rapier-source-stamp.json');
  if (!existsSync(stampPath)) return false;
  try {
    const stamp = JSON.parse(await readFile(stampPath, 'utf8'));
    if (stamp.stampKey !== expected.stampKey) return false;
    for (const name of ['rapier', 'parry']) {
      const checkout = join(targetDir, name);
      if (!existsSync(join(checkout, 'Cargo.toml'))) return false;
      const head = runGit(['rev-parse', 'HEAD'], checkout, {}, true).trim();
      if (head !== expected.source[name].commit) return false;
      const status = runGit(['status', '--porcelain'], checkout, {}, true);
      const statusHash = sha256(status);
      const diff = runGit(['diff', '--binary', 'HEAD'], checkout, {}, true);
      const diffHash = sha256(diff);
      if (statusHash !== stamp.worktree?.[name]?.statusHash) return false;
      if (diffHash !== stamp.worktree?.[name]?.diffHash) return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function ensureBareRepoCache(root, cacheRoot, name, spec) {
  const bareDir = join(cacheRoot, '.git-cache', `${name}.git`);
  if (!existsSync(join(bareDir, 'HEAD'))) {
    await mkdir(bareDir, { recursive: true });
    runGit(['init', '--bare', bareDir], root);
    runGit(['remote', 'add', 'origin', spec.url], bareDir);
  } else {
    const remotes = runGit(['remote'], bareDir, {}, true).split(/\r?\n/).filter(Boolean);
    if (!remotes.includes('origin')) {
      runGit(['remote', 'add', 'origin', spec.url], bareDir);
    } else {
      runGit(['remote', 'set-url', 'origin', spec.url], bareDir);
    }
  }
  fetchPinned(bareDir, spec.commit, gitHttpEnvironment(root, spec.url));
  return bareDir;
}

export async function prepareRapierSource(options = {}) {
  const root = resolve(options.root ?? defaultRoot);
  const patched = options.patched !== false;
  const cacheRoot = resolve(options.cacheRoot ?? join(root, '.rapier-src'));
  const targetDir = resolve(
    options.targetDir ?? join(cacheRoot, patched ? 'patched' : 'upstream'),
  );
  const verifyOnly = options.verifyOnly === true;

  const expected = await computeExpectedStamp(root, patched);
  const valid = await verifyExistingTarget(targetDir, expected);
  if (verifyOnly) {
    if (!valid) {
      throw new Error(
        `Prepared Rapier source at ${targetDir} is missing or out of sync with source.json/patches.`,
      );
    }
    return { targetDir, rapierDir: join(targetDir, 'rapier'), parryDir: join(targetDir, 'parry'), stampKey: expected.stampKey, reused: true };
  }
  if (valid && options.force !== true) {
    return { targetDir, rapierDir: join(targetDir, 'rapier'), parryDir: join(targetDir, 'parry'), stampKey: expected.stampKey, reused: true };
  }

  await rm(targetDir, { recursive: true, force: true });
  await mkdir(targetDir, { recursive: true });

  const worktree = {};
  for (const name of ['rapier', 'parry']) {
    const spec = expected.source[name];
    const bareDir = await ensureBareRepoCache(root, cacheRoot, name, spec);
    const checkout = join(targetDir, name);
    runGit(['init', checkout], root);
    runGit(['remote', 'add', 'origin', bareDir], checkout);
    runGit(['fetch', '--depth=1', 'origin', spec.commit], checkout);
    runGit(['checkout', '--detach', spec.commit], checkout);
    if (patched) {
      const patchPath = join(root, `patches/${name}.patch`);
      runGit(['apply', '--check', patchPath], checkout);
      runGit(['apply', patchPath], checkout);
      runGit(['add', '-N', '.'], checkout);
    }
    const status = runGit(['status', '--porcelain'], checkout, {}, true);
    const diff = runGit(['diff', '--binary', 'HEAD'], checkout, {}, true);
    worktree[name] = {
      commit: spec.commit,
      statusHash: sha256(status),
      diffHash: sha256(diff),
    };
  }

  await writeFile(
    join(targetDir, '.rapier-source-stamp.json'),
    `${JSON.stringify({ ...expected, worktree }, null, 2)}\n`,
  );

  return {
    targetDir,
    rapierDir: join(targetDir, 'rapier'),
    parryDir: join(targetDir, 'parry'),
    stampKey: expected.stampKey,
    reused: false,
  };
}

const isDirectEntry =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  const argv = process.argv.slice(2);
  const patched = !argv.includes('--unpatched');
  const verifyOnly = argv.includes('--verify');
  const force = argv.includes('--force');
  const json = argv.includes('--json');
  const dirIdx = argv.indexOf('--dir');
  const targetDir = dirIdx >= 0 && argv[dirIdx + 1] ? resolve(argv[dirIdx + 1]) : undefined;

  const res = await prepareRapierSource({
    patched,
    verifyOnly,
    force,
    ...(targetDir ? { targetDir } : {}),
  });
  if (json) {
    process.stdout.write(`${JSON.stringify(res)}\n`);
  } else {
    process.stdout.write(
      `[rapier-src] ${res.reused ? 'verified' : 'prepared'} ${patched ? 'patched' : 'upstream'} -> ${res.targetDir} (${res.stampKey.slice(0, 12)})\n`,
    );
  }
}
