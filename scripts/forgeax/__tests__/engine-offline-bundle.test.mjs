import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { packOfflineEngineZip } from '../engine-offline-bundle.mjs';
import { writePackageArchive } from '../engine-package-lib.mjs';
import { stageViewToolPackage } from '../engine-view.mjs';
import { readEngineArchiveBundleInputs } from '../pack-offline-zip-from-tgz.mjs';
import { engineReleaseNotes } from '../release-policy.mjs';

const execute = promisify(execFile);

test('engineReleaseNotes includes portable offline zip instructions when provided', () => {
  const withoutZip = engineReleaseNotes('0.8.0');
  assert.match(withoutZip, /npm install -g @forgeax\/engine@0\.8\.0/);
  assert.doesNotMatch(withoutZip, /portable offline zip/);

  const withZip = engineReleaseNotes('0.8.0', {
    offlineZipName: 'forgeax-engine-0.8.0-darwin-arm64.zip',
  });
  assert.match(withZip, /unzip forgeax-engine-0\.8\.0-darwin-arm64\.zip/);
  assert.match(withZip, /\.\/forgeax-engine-0\.8\.0\/bin\/forgeax project new/);
});

test('stageViewToolPackage omits source map files from staged View dist', async () => {
  const temp = await mkdtemp(resolve(tmpdir(), 'forgeax-view-strip-maps-'));
  try {
    const viewRoot = resolve(temp, 'view');
    const outRoot = resolve(temp, 'staged');
    const guideRoot = resolve(temp, 'guides');
    await mkdir(resolve(viewRoot, 'dist/viewer'), { recursive: true });
    await mkdir(resolve(viewRoot, 'skills/forgeax-view-cli'), { recursive: true });
    await mkdir(resolve(viewRoot, 'skills/forgeax-view-start'), { recursive: true });
    await mkdir(resolve(viewRoot, 'scripts'), { recursive: true });
    await mkdir(guideRoot, { recursive: true });

    await writeFile(resolve(viewRoot, 'dist/viewer/app.js'), 'export const ok = 1;\n');
    await writeFile(resolve(viewRoot, 'dist/viewer/app.js.map'), '{"version":3}\n');
    await writeFile(resolve(viewRoot, 'dist/native-build.json'), '{"outputs":{}}\n');
    await writeFile(resolve(viewRoot, 'start.mjs'), 'export {};\n');
    await writeFile(resolve(viewRoot, 'host.pack.json'), '{}\n');
    await writeFile(resolve(viewRoot, 'README.md'), '# view\n');
    await writeFile(resolve(viewRoot, 'LICENSE'), 'Apache-2.0\n');
    for (const file of [
      'browser-proof-workload.mjs',
      'project-document.mjs',
      'runtime-content-import.mjs',
      'verify-runtime-content-engine.mjs',
      'verify-game3d-workspace.mjs',
      'preview-rhi-evidence.mjs',
    ]) {
      await writeFile(resolve(viewRoot, 'scripts', file), 'export {};\n');
    }
    for (const name of ['SKILL.md', 'SKILL.zh-CN.md']) {
      await writeFile(
        resolve(viewRoot, 'skills/forgeax-view-cli', name),
        'Header\n\nSee ../forgeax-view-start/SKILL.md\n\n> [!IMPORTANT]\nKeep\n',
      );
      await writeFile(resolve(viewRoot, 'skills/forgeax-view-start', name), '# start\n');
      await writeFile(resolve(guideRoot, name.replace('SKILL', 'VIEW-CLI-INTRO')), 'Intro guide\n');
      await writeFile(resolve(guideRoot, name.replace('SKILL', 'VIEW-START')), 'Start guide\n');
    }
    await writeFile(
      resolve(viewRoot, 'package.json'),
      JSON.stringify({
        name: '@forgeax/view',
        version: '0.0.0',
        dependencies: { '@forgeax/engine': 'workspace:*' },
        exports: { '.': './dist/index.mjs', './build': './dist/build.mjs' },
      }),
    );

    await stageViewToolPackage(viewRoot, outRoot, '0.8.0', guideRoot);
    assert.equal(
      await readFile(resolve(outRoot, 'dist/viewer/app.js'), 'utf8'),
      'export const ok = 1;\n',
    );
    await assert.rejects(() => stat(resolve(outRoot, 'dist/viewer/app.js.map')));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('packOfflineEngineZip builds a clean symlink-free portable zip with offline store and locks', async () => {
  const temp = await mkdtemp(resolve(tmpdir(), 'forgeax-offline-zip-test-'));
  try {
    const version = '0.8.0-test.1';
    const pkgStage = resolve(temp, 'pkg-stage');
    const pkgRoot = resolve(pkgStage, 'package');
    await mkdir(resolve(pkgRoot, 'dist/bin'), { recursive: true });
    await mkdir(resolve(pkgRoot, 'authoring'), { recursive: true });
    await writeFile(
      resolve(pkgRoot, 'package.json'),
      JSON.stringify({
        name: '@forgeax/engine',
        version,
        type: 'module',
        bin: { forgeax: './dist/bin/forgeax.mjs' },
        dependencies: {},
      }),
    );
    await writeFile(
      resolve(pkgRoot, 'dist/bin/forgeax.mjs'),
      'console.log(JSON.stringify({ ok: true, bundle: process.env.FORGEAX_ENGINE_OFFLINE_BUNDLE ?? null }));\n',
    );
    await writeFile(
      resolve(pkgRoot, 'authoring/engine-authoring.json'),
      JSON.stringify({ engineVersion: version, templates: [], skills: [], artifacts: [] }),
    );
    const engineTgz = resolve(temp, `forgeax-engine-${version}.tgz`);
    await writePackageArchive(pkgStage, engineTgz, { releaseVersion: version });

    const zipPath = resolve(
      temp,
      `forgeax-engine-${version}-${process.platform}-${process.arch}.zip`,
    );
    const result = await packOfflineEngineZip({
      engineArchive: engineTgz,
      templateManifests: [
        {
          id: 'empty',
          manifest: {
            name: '@local/empty',
            version: '0.0.0',
            private: true,
            dependencies: { '@forgeax/engine': version },
          },
          workspaceYaml: 'enableGlobalVirtualStore: false\n',
        },
      ],
      destination: zipPath,
      version,
      pnpmVersion: '12.15.0',
    });

    assert.equal(result.path, zipPath);
    assert.ok(result.bytes > 0);
    assert.match(result.sha256, /^[0-9a-f]{64}$/);

    // Extract to a fresh directory and verify clean top-level layout and offline launcher execution.
    const extractDir = resolve(temp, 'extracted');
    await mkdir(extractDir, { recursive: true });
    await execute('unzip', ['-q', zipPath, '-d', extractDir]);

    const bundleRoot = resolve(extractDir, `forgeax-engine-${version}`);
    const metadata = JSON.parse(await readFile(resolve(bundleRoot, 'engine-bundle.json'), 'utf8'));
    assert.equal(metadata.engineVersion, version);
    assert.equal(metadata.offlineStore, 'store/pnpm');
    assert.equal(metadata.templateLocks, 'store/locks');
    const lockText = await readFile(
      resolve(bundleRoot, 'store/locks/empty.pnpm-lock.yaml'),
      'utf8',
    );
    assert.match(lockText, new RegExp(version.replaceAll('.', '\\.')));
    assert.doesNotMatch(lockText, /127\.0\.0\.1/);

    const launched = await execute(resolve(bundleRoot, 'bin/forgeax'), []);
    const payload = JSON.parse(launched.stdout.trim());
    assert.equal(payload.ok, true);
    assert.equal(payload.bundle, await realpath(bundleRoot));

    // Verify zero-network offline project install from the extracted bundle's store + lockfile!
    const projectDir = resolve(temp, 'offline-game');
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      resolve(projectDir, 'package.json'),
      JSON.stringify({
        name: '@local/my-offline-game',
        version: '0.0.0',
        private: true,
        dependencies: { '@forgeax/engine': version },
      }),
    );
    await writeFile(
      resolve(projectDir, 'pnpm-workspace.yaml'),
      'enableGlobalVirtualStore: false\n',
    );
    await writeFile(resolve(projectDir, 'pnpm-lock.yaml'), lockText);
    await execute(
      'corepack',
      [
        'pnpm@12.15.0',
        'install',
        '--frozen-lockfile',
        '--offline',
        '--ignore-scripts',
        '--config.minimum-release-age=0',
        '--store-dir',
        resolve(bundleRoot, 'store/pnpm'),
      ],
      {
        cwd: projectDir,
        env: { ...process.env, XDG_CACHE_HOME: resolve(temp, 'empty-cache') },
      },
    );
    const installedManifest = JSON.parse(
      await readFile(resolve(projectDir, 'node_modules/@forgeax/engine/package.json'), 'utf8'),
    );
    assert.equal(installedManifest.version, version);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test('readEngineArchiveBundleInputs reads version, pnpm, and templates from a sealed engine tarball', async () => {
  const temp = await mkdtemp(resolve(tmpdir(), 'forgeax-archive-inputs-'));
  try {
    const version = '0.8.0-dev.9.deadbeef1234';
    const pkgStage = resolve(temp, 'pkg-stage');
    const pkgRoot = resolve(pkgStage, 'package');
    await mkdir(resolve(pkgRoot, 'authoring/templates/empty'), { recursive: true });
    await writeFile(
      resolve(pkgRoot, 'package.json'),
      JSON.stringify({ name: '@forgeax/engine', version }),
    );
    await writeFile(
      resolve(pkgRoot, 'authoring/engine-authoring.json'),
      JSON.stringify({
        engineVersion: version,
        requirements: { node: '>=22.13.0', pnpm: '12.15.0' },
        templates: [{ id: 'empty', root: 'templates/empty' }],
      }),
    );
    await writeFile(
      resolve(pkgRoot, 'authoring/templates/empty/package.json'),
      JSON.stringify({ name: '@local/empty', dependencies: { '@forgeax/engine': version } }),
    );
    await writeFile(
      resolve(pkgRoot, 'authoring/templates/empty/pnpm-workspace.yaml'),
      'frozenLockfile: true\n',
    );
    const engineTgz = resolve(temp, `forgeax-engine-${version}.tgz`);
    await writePackageArchive(pkgStage, engineTgz, { releaseVersion: version });

    const inputs = await readEngineArchiveBundleInputs(engineTgz);
    assert.equal(inputs.version, version);
    assert.equal(inputs.pnpmVersion, '12.15.0');
    assert.equal(inputs.templateManifests.length, 1);
    assert.equal(inputs.templateManifests[0].id, 'empty');
    assert.equal(inputs.templateManifests[0].manifest.dependencies['@forgeax/engine'], version);
    assert.equal(inputs.templateManifests[0].workspaceYaml, 'frozenLockfile: true\n');
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
