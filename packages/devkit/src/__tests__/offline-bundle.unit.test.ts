import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { testCommand } from '../commands.js';
import { findEngineOfflineBundle } from '../engine-authoring.js';
import { configureOfflineStore, offlineProjectInstallArgs } from '../engine-bootstrap.js';

const temporaryRoots: string[] = [];
const originalOfflineBundle = process.env.FORGEAX_ENGINE_OFFLINE_BUNDLE;

afterEach(async () => {
  if (originalOfflineBundle === undefined) delete process.env.FORGEAX_ENGINE_OFFLINE_BUNDLE;
  else process.env.FORGEAX_ENGINE_OFFLINE_BUNDLE = originalOfflineBundle;
  while (temporaryRoots.length > 0) {
    const root = temporaryRoots.pop();
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  }
});

describe('offline portable bundle discovery', () => {
  it('discovers an adjacent engine-bundle.json and store/pnpm by walking up from authoring root', async () => {
    const temp = await mkdtemp(resolve(tmpdir(), 'forgeax-offline-bundle-'));
    temporaryRoots.push(temp);
    const bundleRoot = resolve(temp, 'forgeax-engine-1.0.0');
    const authoringRoot = resolve(
      bundleRoot,
      'runtime',
      'node_modules',
      '@forgeax',
      'engine',
      'authoring',
    );
    const storeDir = resolve(bundleRoot, 'store', 'pnpm');
    await mkdir(authoringRoot, { recursive: true });
    await mkdir(storeDir, { recursive: true });
    await writeFile(
      resolve(bundleRoot, 'engine-bundle.json'),
      JSON.stringify({
        schemaVersion: '1.0.0',
        engineVersion: '1.0.0',
        offlineStore: 'store/pnpm',
        templateLocks: 'store/locks',
      }),
    );
    delete process.env.FORGEAX_ENGINE_OFFLINE_BUNDLE;

    const bundle = await findEngineOfflineBundle(authoringRoot);
    expect(bundle).toEqual({
      root: bundleRoot,
      storeDir,
      templateLocksDir: resolve(bundleRoot, 'store', 'locks'),
    });
  });

  it('honors FORGEAX_ENGINE_OFFLINE_BUNDLE when set explicitly', async () => {
    const temp = await mkdtemp(resolve(tmpdir(), 'forgeax-offline-env-'));
    temporaryRoots.push(temp);
    const bundleRoot = resolve(temp, 'bundle');
    const storeDir = resolve(bundleRoot, 'custom-store');
    await mkdir(storeDir, { recursive: true });
    await writeFile(
      resolve(bundleRoot, 'engine-bundle.json'),
      JSON.stringify({
        schemaVersion: '1.0.0',
        engineVersion: '1.0.0',
        offlineStore: 'custom-store',
        templateLocks: 'custom-locks',
      }),
    );
    process.env.FORGEAX_ENGINE_OFFLINE_BUNDLE = bundleRoot;

    const bundle = await findEngineOfflineBundle(resolve(temp, 'elsewhere'));
    expect(bundle).toEqual({
      root: bundleRoot,
      storeDir,
      templateLocksDir: resolve(bundleRoot, 'custom-locks'),
    });
  });

  it('returns undefined when no bundle metadata or offline store exists', async () => {
    const temp = await mkdtemp(resolve(tmpdir(), 'forgeax-offline-missing-'));
    temporaryRoots.push(temp);
    delete process.env.FORGEAX_ENGINE_OFFLINE_BUNDLE;
    expect(await findEngineOfflineBundle(temp)).toBeUndefined();
  });

  it('builds frozen offline and prefer-offline pnpm install args with the bundle store', () => {
    expect(offlineProjectInstallArgs('/opt/bundle/store/pnpm', true)).toEqual([
      'install',
      '--frozen-lockfile',
      '--offline',
      '--ignore-scripts',
      '--side-effects-cache=true',
      '--child-concurrency=1',
      '--config.minimum-release-age=0',
      '--store-dir',
      '/opt/bundle/store/pnpm',
    ]);
    expect(offlineProjectInstallArgs('/opt/bundle/store/pnpm', false)).toEqual([
      'install',
      '--no-frozen-lockfile',
      '--prefer-offline',
      '--ignore-scripts',
      '--side-effects-cache=true',
      '--child-concurrency=1',
      '--config.minimum-release-age=0',
      '--store-dir',
      '/opt/bundle/store/pnpm',
    ]);
  });

  it('loads vitest dynamically in testCommand without bundling vitest in runtime dependencies', async () => {
    const temp = await mkdtemp(resolve(tmpdir(), 'forgeax-dynamic-vitest-'));
    temporaryRoots.push(temp);
    await writeFile(
      resolve(temp, 'forge.json'),
      '{"id":"dyn-test","name":"Dyn Test","schemaVersion":"3.0.0","roots":{}}\n',
    );
    await writeFile(resolve(temp, 'package.json'), '{"name":"dyn-test","version":"0.0.0"}\n');

    const result = await testCommand({ root: temp });
    expect(result).toEqual({ ok: true, value: { root: await realpath(temp) } });
  }, 30_000);

  it('persists the canonical offline storeDir into pnpm-workspace.yaml without dropping workspace guards', async () => {
    const temp = await mkdtemp(resolve(tmpdir(), 'forgeax-offline-store-'));
    temporaryRoots.push(temp);
    const storeDir = resolve(temp, 'bundle', 'store', 'pnpm');
    await mkdir(storeDir, { recursive: true });
    const projectDir = resolve(temp, 'game');
    await mkdir(projectDir, { recursive: true });
    await writeFile(
      resolve(projectDir, 'pnpm-workspace.yaml'),
      'trustLockfile: true\nverifyDepsBeforeRun: install\nfrozenLockfile: true\n',
    );

    await configureOfflineStore(projectDir, storeDir);

    const parsed = parseYaml(await readFile(resolve(projectDir, 'pnpm-workspace.yaml'), 'utf8'));
    expect(parsed).toEqual({
      trustLockfile: true,
      verifyDepsBeforeRun: 'install',
      frozenLockfile: true,
      storeDir: await realpath(storeDir),
    });
  });
});
