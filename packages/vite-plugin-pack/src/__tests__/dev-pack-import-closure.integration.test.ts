import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NativeCooker } from '@forgeax/engine-pack/native-cooker';
import { createStandaloneRuntimeAssetBinding } from '@forgeax/engine-types';
import { expect, it, onTestFinished, vi } from 'vitest';
import { createPluginPackInternal } from '../plugin-pack.js';

// A Pack's derived data depends on every local module it executes, not only
// its own file: editing a module it reaches only through another helper must
// miss the product and transport caches and recook, across server owners.
it('recooks an authored Pack when a module it only imports transitively changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'forgeax-dev-pack-import-closure-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'fixture.pack.ts');
  const helper = join(root, 'env', 'leaf.ts');
  const cache = join(root, 'build-cache');
  await mkdir(join(root, 'env'));
  await writeFile(
    join(root, 'env', 'middle.ts'),
    `import { LEAF } from './leaf.ts';\nexport const TEXT = LEAF;\n`,
  );
  await writeFile(
    path,
    `import { TEXT } from './env/middle.ts';
    export default {
      schemaVersion: '2.0.0', packageId: new Uint8Array(16).fill(81),
      build() { return { ok: true, value: {
        room: { kind: 'fixture-binary', execution: 'cooked', source: { text: TEXT } }
      } }; }
    };`,
  );
  const cook = vi.fn<NativeCooker['cook']>(({ guid, source }) => ({
    guid,
    payload: { kind: 'fixture-binary', ...(source as object) },
    refs: [],
    artifacts: {
      body: {
        mediaType: 'application/octet-stream',
        bytes: new TextEncoder().encode(JSON.stringify(source)),
      },
    },
    inputFingerprint: JSON.stringify(source),
  }));
  const serve = async (scope: string) => {
    const plugin = createPluginPackInternal({
      roots: [path],
      watch: false,
      cookers: [{ key: 'fixture-binary', cacheIdentity: () => 'fixture/1', cook }],
      runtimeBinding: createStandaloneRuntimeAssetBinding(scope),
      ddc: { buildCacheRoot: cache, identityRoot: root, projectDdcRoot: join(root, 'project-ddc') },
    });
    try {
      plugin.configureServer({ middlewares: { use() {} }, ws: { send() {} } });
      await plugin.ready();
      const [row] = plugin.catalogSnapshot();
      expect(row?.publication).toBeDefined();
      return row?.publication?.digest;
    } finally {
      await plugin.closeBundle();
    }
  };
  await writeFile(helper, `export const LEAF = 'first';\n`);
  const first = await serve('first');
  expect(await serve('second')).toBe(first);
  expect(cook).toHaveBeenCalledTimes(1);
  await writeFile(helper, `export const LEAF = 'edited';\n`);
  expect(await serve('edited')).not.toBe(first);
  expect(cook).toHaveBeenCalledTimes(2);
  expect(cook.mock.calls[1]?.[0].source).toEqual({ text: 'edited' });
});
