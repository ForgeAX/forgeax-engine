import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveAssetLibraries } from '../asset-libraries.js';

const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function makeTempProject(): Promise<string> {
  const root = await mkdtemp(resolve(tmpdir(), 'forgeax-sdk-asset-lib-'));
  roots.push(root);
  await mkdir(resolve(root, 'node_modules/@forgeax/engine'), { recursive: true });
  return root;
}

describe('SDK manifest asset library discovery (D42)', () => {
  it('resolves @forgeax/engine/content from @forgeax/engine package.json#forgeax.assetLibraries without @forgeax/engine-content', async () => {
    const projectRoot = await makeTempProject();
    const engineRoot = resolve(projectRoot, 'node_modules/@forgeax/engine');
    const sdkContentAssets = resolve(engineRoot, 'content/assets');
    await mkdir(sdkContentAssets, { recursive: true });
    await writeFile(
      resolve(engineRoot, 'package.json'),
      JSON.stringify({
        name: '@forgeax/engine',
        version: '5.0.0',
        forgeax: {
          assetLibraries: {
            '@forgeax/engine/content': 'content/assets',
          },
        },
      }),
    );

    const result = await resolveAssetLibraries(projectRoot, ['@forgeax/engine/content']);
    expect(result).toEqual({
      ok: true,
      value: [{ specifier: '@forgeax/engine/content', root: await realpath(sdkContentAssets) }],
    });
  });

  it('resolves @forgeax/engine/content from authoring/engine-authoring.json#assetLibraries when package.json omits it', async () => {
    const projectRoot = await makeTempProject();
    const engineRoot = resolve(projectRoot, 'node_modules/@forgeax/engine');
    const authoringRoot = resolve(engineRoot, 'authoring');
    const authoringContentAssets = resolve(authoringRoot, 'content-assets');
    await mkdir(authoringContentAssets, { recursive: true });
    await writeFile(
      resolve(engineRoot, 'package.json'),
      JSON.stringify({ name: '@forgeax/engine', version: '5.0.0' }),
    );
    await writeFile(
      resolve(authoringRoot, 'engine-authoring.json'),
      JSON.stringify({
        engineVersion: '5.0.0',
        assetLibraries: {
          '@forgeax/engine/content': 'content-assets',
        },
      }),
    );

    const result = await resolveAssetLibraries(projectRoot, ['@forgeax/engine/content']);
    expect(result).toEqual({
      ok: true,
      value: [
        { specifier: '@forgeax/engine/content', root: await realpath(authoringContentAssets) },
      ],
    });
  });

  it('rejects SDK manifest assetLibraries paths that escape the SDK package root', async () => {
    const projectRoot = await makeTempProject();
    const engineRoot = resolve(projectRoot, 'node_modules/@forgeax/engine');
    await writeFile(
      resolve(engineRoot, 'package.json'),
      JSON.stringify({
        name: '@forgeax/engine',
        version: '5.0.0',
        forgeax: {
          assetLibraries: {
            '@forgeax/engine/content': '../outside',
          },
        },
      }),
    );

    const result = await resolveAssetLibraries(projectRoot, ['@forgeax/engine/content']);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: 'project-asset-library-invalid',
        detail: { specifier: '@forgeax/engine/content', package: '@forgeax/engine' },
      },
    });
  });
});
