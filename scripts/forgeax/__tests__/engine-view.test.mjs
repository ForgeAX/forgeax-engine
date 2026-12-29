import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import {
  resolveViewSourceCommit,
  stageViewConsumerSkills,
  stageViewToolPackage,
  VIEW_TOOL_FILES,
} from '../engine-view.mjs';

const engineGuideRoot = resolve(import.meta.dirname, '../engine-view-guides');

async function fixture(imports) {
  const directory = await mkdtemp(resolve(tmpdir(), 'sdk-view-test-'));
  const view = resolve(directory, 'view');
  const output = resolve(directory, 'output');
  for (const path of ['dist/viewer', 'skills', 'scripts'])
    await mkdir(resolve(view, path), { recursive: true });
  for (const path of VIEW_TOOL_FILES.filter((file) => file.startsWith('scripts/')))
    await cp(resolve(import.meta.dirname, '../../../tools/view', path), resolve(view, path));
  await cp(resolve(import.meta.dirname, '../../../tools/view/skills'), resolve(view, 'skills'), {
    recursive: true,
  });
  await cp(
    resolve(import.meta.dirname, '../../../tools/view/start.mjs'),
    resolve(view, 'start.mjs'),
  );
  for (const file of ['host.pack.json', 'README.md', 'LICENSE'])
    await writeFile(
      resolve(view, file),
      file === 'LICENSE' ? 'Apache License Version 2.0' : 'fixture',
    );
  await writeFile(
    resolve(view, 'package.json'),
    JSON.stringify({
      name: '@forgeax/view',
      version: '0.2.0',
      license: 'Apache-2.0',
      bin: { view: 'dist/cli.mjs' },
      scripts: { build: 'build' },
      devDependencies: { typescript: '*' },
      exports: { '.': './dist/index.mjs', './build': './scripts/build-tool.mjs' },
      dependencies: {
        '@forgeax/engine': 'workspace:*',
        '@forgeax/view-viewer': 'workspace:*',
        react: '^19.1.0',
      },
    }),
  );
  await writeFile(
    resolve(view, 'dist/native-build.json'),
    JSON.stringify({ outputs: { 'frontend.mjs': { imports } } }),
  );
  await writeFile(resolve(view, 'dist/viewer/panel-graph.json'), 'private-source-paths');
  await writeFile(resolve(view, 'dist/index.mjs'), "export * from '@forgeax/engine-profiler';\n");
  return { directory, view, output };
}
test('the official tool has one Engine version and no private workspace dependency', async () => {
  const f = await fixture([{ external: true, path: '@forgeax/engine-profiler' }]);
  try {
    await stageViewToolPackage(f.view, f.output, '1.2.3', engineGuideRoot);
    const value = JSON.parse(await readFile(resolve(f.output, 'package.json')));
    assert.equal(value.private, true, 'View is an SDK-local tool, never an npm publication');
    assert.equal(value.version, '1.2.3');
    assert.ok(value.files.includes('start.mjs'));
    assert.equal(
      await readFile(resolve(f.output, 'start.mjs'), 'utf8'),
      await readFile(resolve(f.view, 'start.mjs'), 'utf8'),
    );
    assert.equal(
      await readFile(resolve(f.output, 'dist/index.mjs'), 'utf8'),
      "export * from '@forgeax/engine/profiler';\n",
    );
    assert.deepEqual(value.dependencies, {
      '@forgeax/engine': '1.2.3',
      react: '^19.1.0',
    });
    for (const key of ['bin', 'scripts', 'devDependencies', 'forgeax'])
      assert.equal(value[key], undefined);
    assert.equal(value.exports['./build'], undefined);
    assert.equal(value.license, 'Apache-2.0');
    for (const probe of [
      'browser-proof-workload.mjs',
      'verify-runtime-content-engine.mjs',
      'verify-game3d-workspace.mjs',
    ]) {
      assert.ok(value.files.includes(`scripts/${probe}`));
      const staged = await readFile(resolve(f.output, 'scripts', probe), 'utf8');
      const original = await readFile(resolve(f.view, 'scripts', probe), 'utf8');
      assert.equal(
        staged,
        original.replaceAll(/@forgeax\/engine-([a-z][a-z0-9-]*)/g, '@forgeax/engine/$1'),
      );
      assert.ok(!staged.includes('../packages/'), 'installed probes use public package imports');
      for (const [, specifier] of staged.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g))
        await readFile(resolve(f.output, 'scripts', specifier));
    }
    assert.ok(!value.files.includes('scripts'), 'contributor scripts remain outside the SDK');
    await assert.rejects(readFile(resolve(f.output, 'dist/native-build.json')), { code: 'ENOENT' });
    await assert.rejects(readFile(resolve(f.output, 'dist/viewer/panel-graph.json')), {
      code: 'ENOENT',
    });
  } finally {
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('Engine game onboarding receives View-owned consumer skills without contributor build helpers', async () => {
  const f = await fixture([]);
  try {
    const skills = resolve(f.directory, 'engine/skills');
    const ids = await stageViewConsumerSkills(f.view, skills, engineGuideRoot);
    assert.deepEqual(ids, ['forgeax-view-cli', 'forgeax-view-start']);
    for (const id of ids) {
      assert.deepEqual((await readdir(resolve(skills, id))).sort(), ['SKILL.md', 'SKILL.zh-CN.md']);
    }
    await stageViewToolPackage(f.view, f.output, '1.2.3', engineGuideRoot);
    for (const id of ids)
      assert.deepEqual((await readdir(resolve(f.output, 'skills', id))).sort(), [
        'SKILL.md',
        'SKILL.zh-CN.md',
      ]);
    const guide = await readFile(resolve(skills, 'forgeax-view-start/SKILL.md'), 'utf8');
    assert.match(guide, /forgeax project view/);
    assert.doesNotMatch(guide, /--build auto|Finish requested\s+game work/);
  } finally {
    await rm(f.directory, { recursive: true, force: true });
  }
});
test('publication rejects a workspace package that escaped the native bundle', async () => {
  const f = await fixture([{ external: true, path: '@forgeax/view-viewer' }]);
  try {
    await assert.rejects(
      stageViewToolPackage(f.view, f.output, '1.2.3', engineGuideRoot),
      /engine-view-unbundled-workspace-package/,
    );
  } finally {
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('the packed tool loads the real cold-import dependency outside its source checkout', async () => {
  const f = await fixture([]);
  const execute = promisify(execFile);
  try {
    await stageViewToolPackage(f.view, f.output, '1.2.3', engineGuideRoot);
    const packArguments = ['pack', '--ignore-scripts', '--json', '--pack-destination', f.directory];
    let npm = 'npm';
    if (process.platform === 'win32') {
      const npmCli = resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
      try {
        await access(npmCli);
      } catch (cause) {
        throw new Error(`SDK pack test requires the npm CLI bundled with Node: ${npmCli}`, {
          cause,
        });
      }
      npm = process.execPath;
      packArguments.unshift(npmCli);
    }
    await execute(npm, packArguments, { cwd: f.output });
    const archives = (await readdir(f.directory)).filter((name) => name.endsWith('.tgz'));
    assert.equal(archives.length, 1, 'npm pack must produce exactly one archive');
    const [filename] = archives;
    const installed = resolve(f.directory, 'installed');
    await mkdir(installed);
    await execute('tar', ['-xzf', resolve(f.directory, filename), '-C', installed]);
    await rm(f.view, { recursive: true, force: true });
    const { stdout: imported } = await execute(
      process.execPath,
      [
        '--input-type=module',
        '--eval',
        "import { importRuntimeContent } from './package/scripts/runtime-content-import.mjs'; import { savePreviewRhiEvidence } from './package/scripts/preview-rhi-evidence.mjs'; import { projectDocument } from './package/scripts/project-document.mjs'; console.log(typeof importRuntimeContent, typeof savePreviewRhiEvidence, typeof projectDocument);",
      ],
      { cwd: installed },
    );
    assert.equal(imported.trim(), 'function function function');
    const { stdout: help } = await execute(process.execPath, ['package/start.mjs', '--help'], {
      cwd: installed,
    });
    assert.match(help, /--project/);
    assert.match(help, /foreground/);
    await access(resolve(installed, 'package/skills/forgeax-view-start/SKILL.md'));
  } finally {
    await rm(f.directory, { recursive: true, force: true });
  }
});

test('resolveViewSourceCommit accepts in-tree monorepo tools/view and rejects dirty or stale nested git checkouts', async () => {
  const execute = promisify(execFile);
  const directory = await mkdtemp(resolve(tmpdir(), 'sdk-view-commit-test-'));
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  const git = (args, cwd) => execute('git', args, { cwd, env: gitEnv });
  try {
    const repo = resolve(directory, 'engine');
    const viewRoot = resolve(repo, 'tools/view');
    await mkdir(viewRoot, { recursive: true });
    await git(['init', '-b', 'main'], repo);
    await writeFile(resolve(viewRoot, 'LICENSE'), 'Apache-2.0\n');
    await writeFile(resolve(repo, 'README.md'), 'engine\n');
    await git(['add', '-A'], repo);
    await git(['commit', '-m', 'init monorepo with in-tree view'], repo);
    const head = (await git(['rev-parse', 'HEAD'], repo)).stdout.trim();

    // Clean in-tree tools/view resolves to engine HEAD (not the tree hash).
    assert.equal(await resolveViewSourceCommit({ root: repo, viewRoot }), head);

    // Dirty non-view file still fails allowDirty=false only if tools/view is dirty;
    // dirty file inside tools/view is rejected unless allowDirty=true.
    await writeFile(resolve(viewRoot, 'dirty.txt'), 'untracked\n');
    await assert.rejects(
      resolveViewSourceCommit({ root: repo, viewRoot }),
      /engine-view-source-mismatch/,
    );
    assert.equal(await resolveViewSourceCommit({ root: repo, viewRoot, allowDirty: true }), head);
    await rm(resolve(viewRoot, 'dirty.txt'));

    // Stale nested .git repo inside an in-tree tools/view is rejected.
    await git(['init', '-b', 'main'], viewRoot);
    await assert.rejects(
      resolveViewSourceCommit({ root: repo, viewRoot, allowDirty: true }),
      /engine-view-source-mismatch/,
    );
    await rm(resolve(viewRoot, '.git'), { recursive: true, force: true });

    // Legacy gitlink (160000 commit) continues to validate exact pinned commit.
    const legacyRepo = resolve(directory, 'legacy-engine');
    const viewOrigin = resolve(directory, 'view-origin');
    await mkdir(legacyRepo, { recursive: true });
    await mkdir(viewOrigin, { recursive: true });
    await git(['init', '-b', 'main'], viewOrigin);
    await writeFile(resolve(viewOrigin, 'LICENSE'), 'Apache-2.0\n');
    await git(['add', '-A'], viewOrigin);
    await git(['commit', '-m', 'view commit 1'], viewOrigin);
    const viewSha1 = (await git(['rev-parse', 'HEAD'], viewOrigin)).stdout.trim();
    await git(['init', '-b', 'main'], legacyRepo);
    await git(
      ['-c', 'protocol.file.allow=always', 'submodule', 'add', viewOrigin, 'tools/view'],
      legacyRepo,
    );
    await git(['commit', '-m', 'pin view submodule'], legacyRepo);
    const legacyViewRoot = resolve(legacyRepo, 'tools/view');
    assert.equal(
      await resolveViewSourceCommit({ root: legacyRepo, viewRoot: legacyViewRoot }),
      viewSha1,
    );
    await writeFile(resolve(legacyViewRoot, 'extra.txt'), 'drift\n');
    await git(['add', '-A'], legacyViewRoot);
    await git(['commit', '-m', 'unpinned view commit'], legacyViewRoot);
    await assert.rejects(
      resolveViewSourceCommit({ root: legacyRepo, viewRoot: legacyViewRoot }),
      /engine-view-source-mismatch/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
