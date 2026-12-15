import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import {
  classifyCompatibilityChanges,
  collectLocalChanges,
  evaluatePullRequestCompatibility,
  evaluatePullRequestFromGit,
  findReviewDeclaration,
  reviewDeclaration,
} from '../check-webgpu-compatibility.mjs';

test('classifies changed owner packages, native bypasses, WGSL, @webgpu/types and wgpu pin while ignoring unrelated files', () => {
  const root = mkdtempSync(join(tmpdir(), 'gpu-surface-'));
  const write = (name, text) => {
    const path = join(root, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };
  try {
    execFileSync('git', ['init', '-q', root]);
    write('packages/rhi-debug/src/webgpu-adapter/device.ts', 'device.createTexture({usage: 2})');
    write('apps/new/src/raw.ts', 'navigator.gpu.requestAdapter()');
    write('packages/shader/src/a.wgsl', '@compute @workgroup_size(1) fn main() {}');
    write('packages/rhi-debug/src/webgpu-adapter/__tests__/a.test.ts', 'navigator.gpu');
    write(
      'apps/hello/sprite/scripts/smoke-dawn.mjs',
      "// webgpu backend smoke\nconst mode = 'webgpu';",
    );
    write('packages/plain/src/plain.ts', 'const unrelated = 1;');

    const entries = [
      { file: 'packages/rhi-debug/src/webgpu-adapter/device.ts', status: 'modified' },
      { file: 'apps/new/src/raw.ts', status: 'added' },
      { file: 'packages/shader/src/a.wgsl', status: 'added' },
      { file: 'packages/rhi-debug/src/webgpu-adapter/__tests__/a.test.ts', status: 'modified' },
      { file: 'apps/hello/sprite/scripts/smoke-dawn.mjs', status: 'modified' },
      { file: 'packages/plain/src/plain.ts', status: 'modified' },
      { file: 'packages/rhi-debug/src/index.ts', status: 'removed' },
      { file: 'packages/modeling', status: 'modified' },
      { file: 'third_party/wgpu', status: 'modified' },
      {
        file: 'packages/rhi-debug/package.json',
        status: 'modified',
        patch: '-    "@webgpu/types": "0.1.73"\n+    "@webgpu/types": "0.1.74"',
      },
      {
        file: 'apps/old/src/bypass.ts',
        status: 'removed',
        patch: '-const adapter = await navigator.gpu.requestAdapter();',
      },
    ];

    assert.deepEqual(classifyCompatibilityChanges(entries, root), [
      { file: '@webgpu/types', change: 'changed' },
      { file: 'apps/new/src/raw.ts', change: 'added' },
      { file: 'apps/old/src/bypass.ts', change: 'removed' },
      { file: 'packages/rhi-debug/src/index.ts', change: 'removed' },
      { file: 'packages/rhi-debug/src/webgpu-adapter/device.ts', change: 'changed' },
      { file: 'packages/shader/src/a.wgsl', change: 'added' },
      { file: 'third_party/wgpu', change: 'changed' },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reviews tracked shader links from checkouts without native symlinks', () => {
  const root = mkdtempSync(join(tmpdir(), 'gpu-surface-link-'));
  const git = (args, input) => execFileSync('git', args, { cwd: root, encoding: 'utf8', input });
  const target = 'packages/shader/src/material.wgsl';
  const alias = 'apps/hello/src/material.wgsl';
  const link = '../../../packages/shader/src/material.wgsl';
  try {
    git(['init', '-q']);
    mkdirSync(join(root, 'packages/shader/src'), { recursive: true });
    mkdirSync(join(root, 'apps/hello/src'), { recursive: true });
    writeFileSync(join(root, target), '@compute @workgroup_size(1) fn main() {}');
    writeFileSync(join(root, alias), link);
    const blob = git(['hash-object', '-w', '--stdin'], link).trim();
    git(['update-index', '--add', '--cacheinfo', `120000,${blob},${alias}`]);

    assert.deepEqual(
      classifyCompatibilityChanges(
        [
          { file: alias, status: 'modified' },
          { file: target, status: 'modified' },
        ],
        root,
      ),
      [
        { file: alias, change: 'changed' },
        { file: target, change: 'changed' },
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('validates WebGPU-Compatibility-Review declarations cleanly', () => {
  assert.deepEqual(reviewDeclaration(''), { ok: false, reason: 'missing' });
  assert.deepEqual(reviewDeclaration('WebGPU-Compatibility-Review: too short'), {
    ok: false,
    reason: 'too-short',
  });
  assert.deepEqual(
    reviewDeclaration(
      'WebGPU-Compatibility-Review: first concrete review decision\nWebGPU-Compatibility-Review: second concrete review decision',
    ),
    { ok: false, reason: 'duplicate' },
  );
  assert.deepEqual(
    reviewDeclaration(
      'Summary\n\nWebGPU-Compatibility-Review: Verified WGSL binding layout and Dawn/Chromium parity',
    ),
    {
      ok: true,
      value: 'Verified WGSL binding layout and Dawn/Chromium parity',
    },
  );
  assert.deepEqual(
    findReviewDeclaration([
      'Regular commit without trailer',
      'fix(rhi): guard texture usage\n\nWebGPU-Compatibility-Review: Verified descriptor validation and WebGL2 fallback',
    ]),
    {
      ok: true,
      value: 'Verified descriptor validation and WebGL2 fallback',
    },
  );
});

test('PR evaluation passes without review line when no compatibility inputs changed, and enforces review line when they did', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gpu-surface-pr-'));
  const write = (name, text) => {
    const path = join(root, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, text);
  };
  try {
    execFileSync('git', ['init', '-q', root]);
    write('packages/modeling-kernel/src/index.ts', 'export const ok = true;\n');
    write('packages/rhi-debug/src/webgpu-adapter/device.ts', 'export const gpu = 1;\n');

    const unaffected = await evaluatePullRequestCompatibility({
      repository: 'ForgeAX/forgeax-engine',
      pr: { number: 10, body: 'Modeling-only PR' },
      directory: root,
      api: async (endpoint) => {
        if (endpoint.includes('/files')) {
          return [{ filename: 'packages/modeling-kernel/src/index.ts', status: 'modified' }];
        }
        throw new Error(`Unexpected endpoint: ${endpoint}`);
      },
    });
    assert.equal(unaffected.ok, true);
    assert.deepEqual(unaffected.changes, []);

    const missingReview = await evaluatePullRequestCompatibility({
      repository: 'ForgeAX/forgeax-engine',
      pr: { number: 11, body: 'Changes RHI without review line' },
      directory: root,
      api: async (endpoint) => {
        if (endpoint.includes('/files')) {
          return [
            { filename: 'packages/rhi-debug/src/webgpu-adapter/device.ts', status: 'modified' },
          ];
        }
        if (endpoint.endsWith('/pulls/11')) {
          return { body: 'Changes RHI without review line' };
        }
        if (endpoint.includes('/commits')) {
          return [{ commit: { message: 'fix(rhi): tweak device' } }];
        }
        throw new Error(`Unexpected endpoint: ${endpoint}`);
      },
    });
    assert.equal(missingReview.ok, false);
    assert.match(missingReview.error, /packages\/rhi-debug\/src\/webgpu-adapter\/device\.ts/);
    assert.match(missingReview.error, /WebGPU-Compatibility-Review:/);

    const liveBodyReviewed = await evaluatePullRequestCompatibility({
      repository: 'ForgeAX/forgeax-engine',
      pr: { number: 12, body: 'Stale webhook body without review line' },
      directory: root,
      api: async (endpoint) => {
        if (endpoint.includes('/files')) {
          return [
            { filename: 'packages/rhi-debug/src/webgpu-adapter/device.ts', status: 'modified' },
          ];
        }
        if (endpoint.endsWith('/pulls/12')) {
          return {
            body: 'Updated PR body\n\nWebGPU-Compatibility-Review: Checked texture usage flags against Dawn and Chrome',
          };
        }
        throw new Error(`Unexpected endpoint: ${endpoint}`);
      },
    });
    assert.equal(liveBodyReviewed.ok, true);
    assert.equal(liveBodyReviewed.changes.length, 1);

    const commitReviewed = await evaluatePullRequestCompatibility({
      repository: 'ForgeAX/forgeax-engine',
      pr: { number: 13, body: 'PR body without line' },
      directory: root,
      api: async (endpoint) => {
        if (endpoint.includes('/files')) {
          return [
            { filename: 'packages/rhi-debug/src/webgpu-adapter/device.ts', status: 'modified' },
          ];
        }
        if (endpoint.endsWith('/pulls/13')) {
          return { body: 'PR body without line' };
        }
        if (endpoint.includes('/commits')) {
          return [
            {
              commit: {
                message:
                  'fix(rhi): handle limits\n\nWebGPU-Compatibility-Review: Audited adapter limits and fallback behavior',
              },
            },
          ];
        }
        throw new Error(`Unexpected endpoint: ${endpoint}`);
      },
    });
    assert.equal(commitReviewed.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('shallow clone PR git diff resolves merge-base after main advances and checks only PR changes', () => {
  const work = mkdtempSync(join(tmpdir(), 'gpu-surface-shallow-'));
  const originDir = join(work, 'origin');
  const cloneDir = join(work, 'clone');
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: gitEnv });
  try {
    mkdirSync(originDir, { recursive: true });
    git(originDir, ['init', '-q', '-b', 'main']);
    mkdirSync(join(originDir, 'packages/rhi-debug/src'), { recursive: true });
    mkdirSync(join(originDir, 'packages/plain/src'), { recursive: true });
    writeFileSync(join(originDir, 'packages/rhi-debug/src/a.ts'), 'export const a = 1;\n');
    writeFileSync(join(originDir, 'packages/plain/src/b.ts'), 'export const b = 1;\n');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-q', '-m', 'base']);

    // Feature branch touches only an unrelated non-WebGPU file.
    git(originDir, ['checkout', '-q', '-b', 'feat-plain']);
    writeFileSync(join(originDir, 'packages/plain/src/b.ts'), 'export const b = 2;\n');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-q', '-m', 'plain change']);

    // Meanwhile main advances and changes RHI in another merged PR.
    git(originDir, ['checkout', '-q', 'main']);
    writeFileSync(join(originDir, 'packages/rhi-debug/src/a.ts'), 'export const a = 2;\n');
    git(originDir, ['add', '.']);
    git(originDir, ['commit', '-q', '-m', 'unrelated main RHI PR']);
    const mainSha = git(originDir, ['rev-parse', 'HEAD']).trim();

    // Shallow depth=1 clone of the feature branch (matches actions/checkout@v5).
    git(work, [
      'clone',
      '-q',
      '--depth=1',
      '--branch',
      'feat-plain',
      `file://${originDir}`,
      cloneDir,
    ]);

    const plainResult = evaluatePullRequestFromGit({
      pr: { base: { sha: mainSha }, body: 'Plain PR' },
      directory: cloneDir,
    });
    assert.equal(plainResult.ok, true);
    assert.deepEqual(plainResult.changes, []);

    // Now add a real RHI change on the PR branch and verify review enforcement.
    writeFileSync(join(cloneDir, 'packages/rhi-debug/src/c.ts'), 'export const c = 1;\n');
    git(cloneDir, ['add', 'packages/rhi-debug/src/c.ts']);
    git(cloneDir, ['commit', '-q', '-m', 'touch rhi']);

    const unreviewed = evaluatePullRequestFromGit({
      pr: { base: { sha: mainSha }, body: 'No review' },
      directory: cloneDir,
    });
    assert.equal(unreviewed.ok, false);
    assert.deepEqual(unreviewed.changes, [
      { file: 'packages/rhi-debug/src/c.ts', change: 'added' },
    ]);

    const reviewed = evaluatePullRequestFromGit({
      pr: {
        base: { sha: mainSha },
        body: 'WebGPU-Compatibility-Review: Verified new RHI helper against Dawn and WebKit',
      },
      directory: cloneDir,
    });
    assert.equal(reviewed.ok, true);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});

test('local diff collects branch and working-tree compatibility changes against base', () => {
  const root = mkdtempSync(join(tmpdir(), 'gpu-surface-local-'));
  const git = (args) =>
    execFileSync('git', args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'test',
        GIT_AUTHOR_EMAIL: 'test@example.com',
        GIT_COMMITTER_NAME: 'test',
        GIT_COMMITTER_EMAIL: 'test@example.com',
      },
    });
  try {
    git(['init', '-q', '-b', 'main']);
    mkdirSync(join(root, 'packages/rhi-debug/src'), { recursive: true });
    mkdirSync(join(root, 'packages/plain/src'), { recursive: true });
    writeFileSync(join(root, 'packages/rhi-debug/src/a.ts'), 'export const a = 1;\n');
    writeFileSync(join(root, 'packages/plain/src/b.ts'), 'export const b = 1;\n');
    git(['add', '.']);
    git(['commit', '-q', '-m', 'base']);
    git(['checkout', '-q', '-b', 'feat']);
    writeFileSync(join(root, 'packages/rhi-debug/src/a.ts'), 'export const a = 2;\n');
    git(['add', 'packages/rhi-debug/src/a.ts']);
    git(['commit', '-q', '-m', 'touch rhi']);
    writeFileSync(join(root, 'packages/plain/src/b.ts'), 'export const b = 2;\n');

    const local = collectLocalChanges(root, 'main');
    assert.deepEqual(classifyCompatibilityChanges(local.entries, root), [
      { file: 'packages/rhi-debug/src/a.ts', change: 'changed' },
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('no centralized checked-in compatibility snapshot file exists and ci-core gates build fanout', () => {
  assert.equal(existsSync('scripts/ci/webgpu-compatibility-surface.json'), false);

  const ciWorkflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
  const [coreId, core] = Object.entries(ciWorkflow.jobs).find(([, job]) => job.name === 'ci-core');
  const position = core.steps.findIndex(
    (step) => step.name === 'WebGPU compatibility surface review',
  );
  const install = core.steps.findIndex((step) => step.name === 'Install (frozen)');
  const build = core.steps.findIndex((step) => step.name === 'Build package JavaScript once');
  assert.ok(install >= 0 && position > install && build > position);
  assert.match(core.steps[position].run, /node scripts\/ci\/check-webgpu-compatibility\.mjs/);
  assert.equal(
    Object.values(ciWorkflow.jobs)
      .flatMap((job) => job.steps ?? [])
      .filter((step) => step.name === 'WebGPU compatibility surface review').length,
    1,
  );
  assert.ok(ciWorkflow.jobs['primary-pnpm'].needs.includes(coreId));
});
