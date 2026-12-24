import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { main as prepareInputs } from '../prepare-ci-inputs.mjs';

const script = resolve(import.meta.dirname, '../prepare-source-checkout.mjs');

test('Source preparation restores the Engine pin without accessing unrelated private submodules', async (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), 'forgeax-wgpu-checkout-'));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const env = { ...process.env, GIT_ALLOW_PROTOCOL: 'file' };
  const git = (cwd, ...args) => {
    const result = spawnSync('git', args, { cwd, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const source = resolve(temporary, 'source');
  const root = resolve(temporary, 'engine');
  for (const path of [source, root]) {
    git(temporary, 'init', '-q', path);
    git(path, 'config', 'user.name', 'CI test');
    git(path, 'config', 'user.email', 'ci@example.invalid');
  }
  writeFileSync(resolve(source, 'Cargo.toml'), '[package]\nname = "fixture"\n');
  writeFileSync(resolve(source, 'source.rs'), 'old source\n');
  writeFileSync(resolve(source, 'package.json'), '{"name":"fixture-modeling"}\n');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'source');
  const previous = git(source, 'rev-parse', 'HEAD');
  writeFileSync(resolve(source, 'source.rs'), 'pinned source\n');
  git(source, 'commit', '-qam', 'update source');
  const expected = git(source, 'rev-parse', 'HEAD');
  git(root, 'submodule', 'add', source, 'third_party/wgpu');
  git(root, 'submodule', 'add', source, 'third_party/blitz');
  git(root, 'submodule', 'add', source, 'packages/modeling');
  git(root, 'config', '-f', '.gitmodules', 'submodule.assets.path', 'forgeax-engine-assets');
  git(
    root,
    'config',
    '-f',
    '.gitmodules',
    'submodule.assets.url',
    resolve(temporary, 'inaccessible-assets'),
  );
  git(root, 'update-index', '--add', '--cacheinfo', `160000,${expected},forgeax-engine-assets`);
  git(root, 'add', '.gitmodules');
  git(root, 'commit', '-qm', 'pin');
  git(root, 'submodule', 'deinit', '--force', '--', 'third_party/wgpu');
  git(root, 'submodule', 'deinit', '--force', '--', 'third_party/blitz');
  git(root, 'submodule', 'deinit', '--force', '--', 'packages/modeling');
  writeFileSync(resolve(source, 'source.rs'), 'newer unselected source\n');
  git(source, 'commit', '-qam', 'advance upstream');
  for (let index = 0; index < 2; index += 1) {
    const result = spawnSync(process.execPath, [script], { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), [
      { path: 'third_party/wgpu', commit: expected },
      { path: 'third_party/blitz', commit: expected },
    ]);
  }
  await t.test(
    'explicit Modeling preparation restores its exact pin without unrelated private sources',
    () => {
      const prepared = spawnSync(process.execPath, [script, 'packages/modeling'], {
        cwd: root,
        env,
        encoding: 'utf8',
      });
      assert.equal(prepared.status, 0, prepared.stderr);
      assert.deepEqual(JSON.parse(prepared.stdout), [
        { path: 'packages/modeling', commit: expected },
      ]);
      git(root, '-C', 'packages/modeling', 'checkout', '--detach', previous);
      const restored = spawnSync(process.execPath, [script, 'packages/modeling'], {
        cwd: root,
        env,
        encoding: 'utf8',
      });
      assert.equal(restored.status, 0, restored.stderr);
      assert.equal(git(root, '-C', 'packages/modeling', 'rev-parse', 'HEAD'), expected);
      assert.ok(existsSync(resolve(root, 'packages/modeling/package.json')));
    },
  );
  await t.test(
    'consumer preparation updates existing stale checkouts before admitting inputs',
    async () => {
      for (const path of ['third_party/wgpu', 'third_party/blitz']) {
        git(root, '-C', path, 'checkout', '--detach', previous);
        assert.ok(existsSync(resolve(root, path, 'Cargo.toml')));
      }
      mkdirSync(resolve(root, 'scripts/ci'), { recursive: true });
      writeFileSync(
        resolve(root, 'scripts/ci/build-artifact-contract.json'),
        JSON.stringify({ consumers: { fixture: { requiredArtifactClasses: ['engine-dist'] } } }),
      );
      const receipt = await prepareInputs(['--consumer', 'fixture', '--mode', 'restore'], {
        root,
        runCommand: async ([node, command, ...args], options) => {
          assert.equal(command, 'scripts/ci/prepare-source-checkout.mjs');
          const result = spawnSync(node, [script, ...args], { ...options, env, encoding: 'utf8' });
          return { status: result.status, failure: result.stderr };
        },
      });
      assert.equal(receipt.source, 'pending');
      for (const path of ['third_party/wgpu', 'third_party/blitz']) {
        assert.equal(git(root, '-C', path, 'rev-parse', 'HEAD'), expected);
      }
    },
  );
  await t.test(
    'explicit Modeling preparation exits 0 as an idempotent no-op when packages/modeling is a monorepo directory',
    () => {
      const monorepo = resolve(temporary, 'monorepo-engine');
      git(temporary, 'init', '-q', monorepo);
      git(monorepo, 'config', 'user.name', 'CI test');
      git(monorepo, 'config', 'user.email', 'ci@example.invalid');
      mkdirSync(resolve(monorepo, 'packages/modeling'), { recursive: true });
      writeFileSync(
        resolve(monorepo, 'packages/modeling/package.json'),
        '{"name":"@forgeax/engine-modeling"}\n',
      );
      git(monorepo, 'add', 'packages/modeling/package.json');
      git(monorepo, 'commit', '-qm', 'monorepo modeling');
      writeFileSync(
        resolve(monorepo, 'packages/modeling/.git'),
        'gitdir: ../../.git/modules/packages/modeling\n',
      );
      mkdirSync(resolve(monorepo, 'packages/modeling/src'));
      const stale = resolve(monorepo, 'packages/modeling/src/legacy.ts');
      writeFileSync(stale, 'export const obsolete = true;\n');
      const workspaceEnv = { ...env, GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: monorepo };
      const prepared = spawnSync(process.execPath, [script, 'packages/modeling'], {
        cwd: monorepo,
        env: workspaceEnv,
        encoding: 'utf8',
      });
      assert.equal(prepared.status, 0, prepared.stderr);
      assert.deepEqual(JSON.parse(prepared.stdout), [
        { path: 'packages/modeling', status: 'expanded' },
      ]);
      assert.equal(existsSync(stale), false);
      assert.equal(existsSync(resolve(monorepo, 'packages/modeling/.git')), false);
      assert.equal(existsSync(resolve(monorepo, 'packages/modeling/package.json')), true);
    },
  );
  await t.test(
    'Actions workspace recovers pre-checkout submodule shallow.lock and index.lock while preserving active post-checkout locks',
    () => {
      // Simulate a shallow submodule clone whose previous cancelled job left shallow.lock & index.lock behind.
      const shallowClone = resolve(temporary, 'shallow-actions-engine');
      git(temporary, 'init', '-q', shallowClone);
      git(shallowClone, 'config', 'user.name', 'CI test');
      git(shallowClone, 'config', 'user.email', 'ci@example.invalid');
      git(shallowClone, 'submodule', 'add', '--depth=1', `file://${source}`, 'third_party/wgpu');
      git(shallowClone, 'submodule', 'add', '--depth=1', `file://${source}`, 'third_party/blitz');
      git(shallowClone, 'add', '.gitmodules');
      git(shallowClone, 'commit', '-qm', 'initial shallow pin');

      const initialShallowPin = git(source, 'rev-parse', 'HEAD');
      // Advance upstream and pin the new commit in parent without updating third_party/blitz.
      writeFileSync(resolve(source, 'source.rs'), 'post-lock-recovery source\n');
      git(source, 'commit', '-qam', 'advance for lock test');
      const nextPin = git(source, 'rev-parse', 'HEAD');
      git(shallowClone, 'update-index', '--cacheinfo', `160000,${nextPin},third_party/blitz`);
      git(shallowClone, 'commit', '-qm', 'advance blitz pin');

      const blitzGitDir = resolve(
        shallowClone,
        git(shallowClone, 'rev-parse', '--git-path', 'modules/third_party/blitz'),
      );
      const headMtimeSec = statSync(resolve(shallowClone, '.git/HEAD')).mtimeMs / 1000;
      const shallowLock = resolve(blitzGitDir, 'shallow.lock');
      const indexLock = resolve(blitzGitDir, 'index.lock');
      writeFileSync(shallowLock, '');
      writeFileSync(indexLock, '');
      utimesSync(shallowLock, headMtimeSec - 30, headMtimeSec - 30);
      utimesSync(indexLock, headMtimeSec - 30, headMtimeSec - 30);

      // Outside GITHUB_ACTIONS, foreign/local locks are never deleted automatically.
      const localFail = spawnSync(process.execPath, [script, 'third_party/blitz'], {
        cwd: shallowClone,
        env: { ...env, GITHUB_ACTIONS: 'false' },
        encoding: 'utf8',
      });
      assert.notEqual(localFail.status, 0);
      assert.equal(existsSync(shallowLock), true);

      // Inside the current Actions workspace, pre-checkout locks are reaped and the new pin is fetched cleanly.
      const actionsEnv = { ...env, GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: shallowClone };
      const recovered = spawnSync(process.execPath, [script, 'third_party/blitz'], {
        cwd: shallowClone,
        env: actionsEnv,
        encoding: 'utf8',
      });
      assert.equal(recovered.status, 0, recovered.stderr);
      assert.match(recovered.stderr, /removed pre-checkout shallow\.lock path=third_party\/blitz/);
      assert.match(recovered.stderr, /removed pre-checkout index\.lock path=third_party\/blitz/);
      assert.equal(existsSync(shallowLock), false);
      assert.equal(existsSync(indexLock), false);
      assert.equal(git(shallowClone, '-C', 'third_party/blitz', 'rev-parse', 'HEAD'), nextPin);

      // Active post-checkout lock (mtime strictly after checkout) is preserved rather than clobbered.
      git(
        shallowClone,
        'update-index',
        '--cacheinfo',
        `160000,${initialShallowPin},third_party/blitz`,
      );
      git(shallowClone, 'commit', '-qm', 'rewind blitz pin for active lock check');
      const activeLock = resolve(blitzGitDir, 'index.lock');
      writeFileSync(activeLock, '');
      const futureSec = statSync(resolve(shallowClone, '.git/index')).mtimeMs / 1000 + 120;
      utimesSync(activeLock, futureSec, futureSec);
      const activeRejected = spawnSync(process.execPath, [script, 'third_party/blitz'], {
        cwd: shallowClone,
        env: actionsEnv,
        encoding: 'utf8',
      });
      assert.notEqual(activeRejected.status, 0);
      assert.equal(existsSync(activeLock), true);
    },
  );
  assert.equal(existsSync(resolve(root, 'forgeax-engine-assets/.git')), false);
});
