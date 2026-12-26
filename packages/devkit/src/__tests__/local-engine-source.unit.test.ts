import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import {
  isForcedLocalEngineSource,
  isLocalEngineVersion,
  LOCAL_ENGINE_SOURCE_ENV,
  localEnginePackument,
  parseNpmPackFilename,
  shouldUseLocalEngineSource,
  withLocalEngineSource,
} from '../local-engine-source.js';

it('recognises only versions produced by a local package build', () => {
  expect(isLocalEngineVersion('0.0.0-dev.7b9b7eddc23b')).toBe(true);
  expect(isLocalEngineVersion('1.4.0')).toBe(false);
  expect(isLocalEngineVersion('1.4.0-dev.1')).toBe(false);
  expect(isLocalEngineVersion('0.8.0-skye.r1')).toBe(false);
});

it('supports explicit opt-in via FORGEAX_LOCAL_ENGINE_SOURCE without broadening published prereleases', () => {
  expect(isForcedLocalEngineSource({})).toBe(false);
  expect(isForcedLocalEngineSource({ [LOCAL_ENGINE_SOURCE_ENV]: '0' })).toBe(false);
  expect(isForcedLocalEngineSource({ [LOCAL_ENGINE_SOURCE_ENV]: '1' })).toBe(true);
  expect(isForcedLocalEngineSource({ [LOCAL_ENGINE_SOURCE_ENV]: 'true' })).toBe(true);
  expect(shouldUseLocalEngineSource('0.8.0-skye.r1', {})).toBe(false);
  expect(shouldUseLocalEngineSource('0.8.0-skye.r1', { [LOCAL_ENGINE_SOURCE_ENV]: '1' })).toBe(
    true,
  );
  expect(shouldUseLocalEngineSource('0.0.0-dev.abc', {})).toBe(true);
});

it('describes the running package as the only version of its name', () => {
  const bytes = new TextEncoder().encode('archive');
  const document = localEnginePackument(
    { name: '@forgeax/engine', version: '0.0.0-dev.abc', bin: { forgeax: 'x.mjs' } },
    { url: 'http://127.0.0.1:1/@forgeax/engine/-/e.tgz', bytes },
  ) as {
    'dist-tags': { latest: string };
    versions: Record<string, { bin: unknown; dist: { tarball: string; integrity: string } }>;
  };
  expect(document['dist-tags'].latest).toBe('0.0.0-dev.abc');
  const version = document.versions['0.0.0-dev.abc'];
  expect(version?.bin).toEqual({ forgeax: 'x.mjs' });
  expect(version?.dist.tarball).toBe('http://127.0.0.1:1/@forgeax/engine/-/e.tgz');
  expect(version?.dist.integrity).toBe(
    `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
  );
});

it('parses npm pack --json filename across array (npm 10/11), flat object, and keyed map (npm 12+) formats', () => {
  expect(parseNpmPackFilename(JSON.stringify([{ filename: 'forgeax-engine-0.8.0.tgz' }]))).toBe(
    'forgeax-engine-0.8.0.tgz',
  );
  expect(parseNpmPackFilename(JSON.stringify({ filename: 'forgeax-engine-0.8.0.tgz' }))).toBe(
    'forgeax-engine-0.8.0.tgz',
  );
  expect(
    parseNpmPackFilename(
      JSON.stringify({
        '@forgeax/engine': {
          id: '@forgeax/engine@0.8.0-skye.r1',
          name: '@forgeax/engine',
          version: '0.8.0-skye.r1',
          filename: 'forgeax-engine-0.8.0-skye.r1.tgz',
        },
      }),
      '@forgeax/engine',
    ),
  ).toBe('forgeax-engine-0.8.0-skye.r1.tgz');
  expect(
    parseNpmPackFilename(
      JSON.stringify({
        '@forgeax/engine': { filename: 'forgeax-engine-0.8.0-skye.r1.tgz' },
      }),
    ),
  ).toBe('forgeax-engine-0.8.0-skye.r1.tgz');
  expect(() => parseNpmPackFilename(JSON.stringify({}))).toThrow(/unexpected npm pack --json/);
});

it('serves a custom-versioned local package on loopback when FORGEAX_LOCAL_ENGINE_SOURCE=1', async () => {
  const pkgDir = await mkdtemp(join(tmpdir(), 'forgeax-local-src-test-'));
  try {
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@forgeax/engine', version: '0.8.0-skye.r1' }),
      'utf8',
    );
    let capturedArgs: readonly string[] = [];
    let fetchedVersion: string | undefined;
    await withLocalEngineSource(
      pkgDir,
      async (pnpmArgs) => {
        capturedArgs = pnpmArgs;
        const registryArg = pnpmArgs[0] ?? '';
        const registryUrl = registryArg.replace('--config.@forgeax:registry=', '');
        const res = await fetch(`${registryUrl}@forgeax/engine`);
        expect(res.status).toBe(200);
        const doc = (await res.json()) as { 'dist-tags': { latest: string } };
        fetchedVersion = doc['dist-tags'].latest;
      },
      { env: { [LOCAL_ENGINE_SOURCE_ENV]: '1' } },
    );
    expect(capturedArgs).toHaveLength(1);
    expect(capturedArgs[0]).toMatch(/^--config\.@forgeax:registry=http:\/\/127\.0\.0\.1:\d+\/$/);
    expect(fetchedVersion).toBe('0.8.0-skye.r1');
  } finally {
    await rm(pkgDir, { recursive: true, force: true });
  }
});

it('keeps non-0.0.0-dev versions on the registry by default and adds a recovery hint on missing-version errors', async () => {
  const pkgDir = await mkdtemp(join(tmpdir(), 'forgeax-local-src-hint-'));
  try {
    await writeFile(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name: '@forgeax/engine', version: '0.8.0-skye.r1' }),
      'utf8',
    );
    await expect(
      withLocalEngineSource(
        pkgDir,
        async (pnpmArgs) => {
          expect(pnpmArgs).toEqual([]);
          throw new Error(
            'ERR_PNPM_NO_MATCHING_VERSION No matching version found for @forgeax/engine@0.8.0-skye.r1',
          );
        },
        { env: {} },
      ),
    ).rejects.toThrow(
      /FORGEAX_LOCAL_ENGINE_SOURCE=1.*0\.0\.0-dev\.<tag>|0\.0\.0-dev\.<tag>.*FORGEAX_LOCAL_ENGINE_SOURCE=1/,
    );

    // Unrelated errors are rethrown without modification.
    const unrelated = new Error('ECONNRESET');
    await expect(
      withLocalEngineSource(
        pkgDir,
        async () => {
          throw unrelated;
        },
        { env: {} },
      ),
    ).rejects.toBe(unrelated);
  } finally {
    await rm(pkgDir, { recursive: true, force: true });
  }
});
