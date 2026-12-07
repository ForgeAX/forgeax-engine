import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ok } from '@forgeax/engine-types';
import { afterEach, expect, it } from 'vitest';
import { temporaryDirectories } from '../../../../scripts/test/temporary-directories.mjs';
import type { ScriptablePackBuildProduct } from '../scriptable-pack-build-core.js';
import { createScriptablePackProductCache } from '../scriptable-pack-product-cache.js';
import { packDefinition } from './fixtures/pack-definition.js';

const revision = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const scratch = temporaryDirectories();
afterEach(scratch.clear);

/** A cooker whose sources are named modules; a payload lists the modules it was built from. */
function moduleCooker(text: Record<string, string>) {
  return {
    key: 'material',
    cacheIdentity: () => JSON.stringify(text),
    cacheScope: {
      of: (outputs: readonly { readonly payload: unknown }[]) => {
        const modules: string[] = [];
        for (const { payload } of outputs) {
          const listed = (payload as { readonly modules?: readonly string[] }).modules;
          if (listed === undefined) return undefined;
          modules.push(...listed);
        }
        return modules;
      },
      identity: (scope: readonly string[]) =>
        JSON.stringify([Object.keys(text).sort(), scope.map((module) => text[module])]),
    },
    cook() {
      throw new Error('the cache never cooks');
    },
  };
}

async function fixture(text: Record<string, string>, payload: object) {
  const root = await scratch.make('forgeax-pack-product-scope-');
  const sourcePath = join(root, 'fixture.pack.ts');
  await writeFile(sourcePath, 'source');
  const subject = {
    sourcePath,
    sourceClosure: [{ path: sourcePath, digest: revision('source') }],
    definition: packDefinition('01900000-0000-7000-8000-0000000000e7', () => ok({})),
  };
  const product = {
    product: {
      assets: [{ guid: '01900000-0000-7000-8000-0000000000e8', kind: 'material', payload }],
    },
    stagedOutputs: [],
    externalEvidence: [],
    inputFingerprint: 'sha256:source',
  } as unknown as ScriptablePackBuildProduct;
  const open = () =>
    createScriptablePackProductCache({ root, outputVersions: {}, cookers: [moduleCooker(text)] });
  await (await open()).write(subject, product);
  // Each read opens the cache again, as a rebuilt project server does.
  const hit = async () => (await (await open()).read(subject, async () => undefined)) !== undefined;
  return { hit };
}

it('keeps a product when a cooker source outside its scope changes', async () => {
  const text = { used: 'a', unused: 'b' };
  const { hit } = await fixture(text, { modules: ['used'] });
  expect(await hit()).toBe(true);
  text.unused = 'b2';
  expect(await hit()).toBe(true);
  text.used = 'a2';
  expect(await hit()).toBe(false);
});

it('drops a scoped product when the set of cooker sources changes', async () => {
  const text: Record<string, string> = { used: 'a' };
  const { hit } = await fixture(text, { modules: ['used'] });
  text.added = 'c';
  expect(await hit()).toBe(false);
});

it('keeps the complete cooker identity for a product that does not name its sources', async () => {
  const text = { used: 'a', unused: 'b' };
  const { hit } = await fixture(text, {});
  expect(await hit()).toBe(true);
  text.unused = 'b2';
  expect(await hit()).toBe(false);
});
