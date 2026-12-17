import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { isLocalEngineVersion, localEnginePackument } from '../local-engine-source.js';

it('recognises only versions produced by a local package build', () => {
  expect(isLocalEngineVersion('0.0.0-dev.7b9b7eddc23b')).toBe(true);
  expect(isLocalEngineVersion('1.4.0')).toBe(false);
  expect(isLocalEngineVersion('1.4.0-dev.1')).toBe(false);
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
