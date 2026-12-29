import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  configureEngineBuildCache,
  findBundledViewHost,
  readEngineBuildCache,
} from '../engine-authoring.js';

const originalAuthoringRoot = process.env.FORGEAX_ENGINE_AUTHORING_ROOT;
const temporaryRoots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(resolve(tmpdir(), prefix)));
  temporaryRoots.push(dir);
  return dir;
}

async function writeAuthoringManifest(authoringRoot: string, version: string): Promise<void> {
  await mkdir(resolve(authoringRoot, 'build-cache'), { recursive: true });
  await writeFile(
    resolve(authoringRoot, 'engine-authoring.json'),
    JSON.stringify({
      engineVersion: version,
      engineCommit: '0000000',
      requirements: { node: '>=22.13.0', pnpm: '>=10.0.0', pnpmStoreFormat: '10' },
      packages: [],
      templates: [],
      skills: [],
      artifacts: [],
    }),
  );
}

afterEach(async () => {
  if (originalAuthoringRoot === undefined) delete process.env.FORGEAX_ENGINE_AUTHORING_ROOT;
  else process.env.FORGEAX_ENGINE_AUTHORING_ROOT = originalAuthoringRoot;
  await Promise.all(
    temporaryRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('readEngineBuildCache', () => {
  it('prefers explicit .forgeax/engine-build-cache.json over bundled fallback', async () => {
    const projectRoot = await makeTempDir('forgeax-cache-explicit-');
    const explicitAuthoring = await makeTempDir('forgeax-cache-explicit-seed-');
    const envAuthoring = await makeTempDir('forgeax-cache-env-seed-');
    await writeAuthoringManifest(explicitAuthoring, '1.0.0');
    await writeAuthoringManifest(envAuthoring, '1.0.0');
    await configureEngineBuildCache(explicitAuthoring, projectRoot);
    process.env.FORGEAX_ENGINE_AUTHORING_ROOT = envAuthoring;

    expect(await readEngineBuildCache(projectRoot)).toBe(resolve(explicitAuthoring, 'build-cache'));
  });

  it('falls back to FORGEAX_ENGINE_AUTHORING_ROOT/build-cache when project reference is absent or stale', async () => {
    const projectRoot = await makeTempDir('forgeax-cache-fallback-');
    const envAuthoring = await makeTempDir('forgeax-cache-env-');
    await writeAuthoringManifest(envAuthoring, '1.0.0');
    process.env.FORGEAX_ENGINE_AUTHORING_ROOT = envAuthoring;

    expect(await readEngineBuildCache(projectRoot)).toBe(resolve(envAuthoring, 'build-cache'));

    await mkdir(resolve(projectRoot, '.forgeax'), { recursive: true });
    await writeFile(
      resolve(projectRoot, '.forgeax/engine-build-cache.json'),
      JSON.stringify(resolve(projectRoot, 'deleted-cache-dir')),
    );
    expect(await readEngineBuildCache(projectRoot)).toBe(resolve(envAuthoring, 'build-cache'));
  });

  it('discovers installed node_modules/@forgeax/engine/authoring/build-cache when versions match', async () => {
    delete process.env.FORGEAX_ENGINE_AUTHORING_ROOT;
    const projectRoot = await makeTempDir('forgeax-cache-installed-');
    const engineRoot = resolve(projectRoot, 'node_modules/@forgeax/engine');
    await mkdir(engineRoot, { recursive: true });
    await writeFile(
      resolve(engineRoot, 'package.json'),
      JSON.stringify({ name: '@forgeax/engine', version: '2.3.4' }),
    );
    await writeAuthoringManifest(resolve(engineRoot, 'authoring'), '2.3.4');

    expect(await readEngineBuildCache(projectRoot)).toBe(
      resolve(engineRoot, 'authoring/build-cache'),
    );
  });

  it('rejects installed authoring/build-cache on version mismatch and preserves env isolation', async () => {
    delete process.env.FORGEAX_ENGINE_AUTHORING_ROOT;
    const projectRoot = await makeTempDir('forgeax-cache-mismatch-');
    const engineRoot = resolve(projectRoot, 'node_modules/@forgeax/engine');
    await mkdir(engineRoot, { recursive: true });
    await writeFile(
      resolve(engineRoot, 'package.json'),
      JSON.stringify({ name: '@forgeax/engine', version: '2.3.4' }),
    );
    await writeAuthoringManifest(resolve(engineRoot, 'authoring'), '2.3.5');

    expect(await readEngineBuildCache(projectRoot)).toBeUndefined();

    // Fix version match, then verify explicit missing FORGEAX_ENGINE_AUTHORING_ROOT isolates tests.
    await writeAuthoringManifest(resolve(engineRoot, 'authoring'), '2.3.4');
    process.env.FORGEAX_ENGINE_AUTHORING_ROOT = resolve(projectRoot, 'missing-authoring');
    expect(await readEngineBuildCache(projectRoot)).toBeUndefined();
  });
});

describe('findBundledViewHost', () => {
  it('discovers tools/view/host.pack.json inside the monorepo source checkout when authoring env is unset', async () => {
    delete process.env.FORGEAX_ENGINE_AUTHORING_ROOT;
    const hostPack = await findBundledViewHost();
    expect(hostPack).toBe(resolve(import.meta.dirname, '../../../../tools/view/host.pack.json'));
  });

  it('respects FORGEAX_ENGINE_AUTHORING_ROOT isolation when set to a directory without View', async () => {
    const isolated = await makeTempDir('forgeax-view-isolated-');
    await writeAuthoringManifest(isolated, '1.0.0');
    process.env.FORGEAX_ENGINE_AUTHORING_ROOT = isolated;
    expect(await findBundledViewHost()).toBeUndefined();
  });
});
