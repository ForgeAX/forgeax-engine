import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { compileCacheDirectory, pruneCompileCache } from '../compile-cache.js';

it('uses the platform user cache and honours the Node switches', () => {
  const fixtureHome = '/fixture/user';
  expect(compileCacheDirectory({}, 'darwin', fixtureHome)).toBe(
    join(fixtureHome, 'Library', 'Caches', 'ForgeaX', 'compile-cache'),
  );
  expect(compileCacheDirectory({}, 'linux', fixtureHome)).toBe(
    join(fixtureHome, '.cache', 'ForgeaX', 'compile-cache'),
  );
  expect(compileCacheDirectory({ XDG_CACHE_HOME: '/x' }, 'linux', fixtureHome)).toBe(
    join('/x', 'ForgeaX', 'compile-cache'),
  );
  expect(compileCacheDirectory({ LOCALAPPDATA: 'C:\\L' }, 'win32', 'C:\\U')).toBe(
    join('C:\\L', 'ForgeaX', 'compile-cache'),
  );
  expect(compileCacheDirectory({ NODE_COMPILE_CACHE: '/chosen' }, 'linux', fixtureHome)).toBe(
    '/chosen',
  );
  expect(
    compileCacheDirectory({ NODE_DISABLE_COMPILE_CACHE: '1' }, 'linux', fixtureHome),
  ).toBeUndefined();
});

it('removes the oldest entries once the cache is over its budget', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forgeax-compile-cache-'));
  try {
    const version = join(root, 'v24-arm64');
    await mkdir(version);
    for (const [index, name] of ['a', 'b', 'c', 'd'].entries()) {
      await writeFile(join(version, name), new Uint8Array(100));
      await utimes(join(version, name), 1000 + index, 1000 + index);
    }
    expect(await pruneCompileCache(root, 400)).toBe(0);
    expect(await pruneCompileCache(root, 399)).toBe(200);
    expect((await readdir(version)).sort()).toEqual(['c', 'd']);
    expect(await pruneCompileCache(undefined, 1)).toBe(0);
    expect(await pruneCompileCache(join(root, 'missing'), 1)).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
