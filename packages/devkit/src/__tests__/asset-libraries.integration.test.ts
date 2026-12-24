import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import { createServer, type ViteDevServer } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createLiveSyncProjectDirectory,
  prepareLiveSyncSharedInputs,
} from '../../scripts/live-sync-inputs.mjs';
import { createViteConfig } from '../host.js';
import { materializeViteDevPort } from '../loopback.js';
import { readProjectFacts } from '../project.js';

const engineRoot = resolve(import.meta.dirname, '../../../engine');
const contentAssets = resolve(engineRoot, 'content/assets');
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

/** A project with the workspace Engine installed and one bare-name library under node_modules. */
async function project(assetLibraries?: readonly string[]): Promise<string> {
  const sourceRoot = resolve(import.meta.dirname, '../../../..');
  const manifestPath = process.env.FORGEAX_SHARED_APP_INPUTS_MANIFEST;
  const { root, temporaryRoot } = await createLiveSyncProjectDirectory(
    'forgeax-asset-libraries-',
    sourceRoot,
    manifestPath,
  );
  roots.push(temporaryRoot);
  if (manifestPath)
    await prepareLiveSyncSharedInputs({
      sourceRoot,
      projectRoot: root,
      temporaryRoot,
      manifestPath,
    });
  const kit = resolve(root, 'node_modules/studio-kit');
  await mkdir(resolve(root, 'assets'), { recursive: true });
  await mkdir(resolve(kit, 'kit'), { recursive: true });
  await mkdir(resolve(root, 'node_modules/@forgeax'), { recursive: true });
  await symlink(engineRoot, resolve(root, 'node_modules/@forgeax/engine'), 'dir');
  await Promise.all([
    writeFile(resolve(root, 'package.json'), '{"name":"library-game","type":"module"}'),
    writeFile(
      resolve(root, 'forge.json'),
      JSON.stringify({
        schemaVersion: '3.0.0',
        id: 'library-game',
        name: 'Library game',
        roots: {},
        ...(assetLibraries === undefined ? {} : { assetLibraries }),
      }),
    ),
    writeFile(
      resolve(kit, 'package.json'),
      JSON.stringify({ name: 'studio-kit', forgeax: { library: { assetRoot: 'kit' } } }),
    ),
    writeFile(
      resolve(kit, 'kit/kit.pack.ts'),
      `import { definePack, definePackageId } from '@forgeax/engine/pack/source';
       import { ok } from '@forgeax/engine/types';
       export default definePack({ schemaVersion: '2.0.0', name: 'Kit',
         packageId: definePackageId('019fc0e7-3000-7000-8000-000000000001'),
         build: () => ok({ 'sampler/kit': { kind: 'sampler', magFilter: 'linear' } }) });`,
    ),
  ]);
  return root;
}

async function catalogRows(
  root: string,
): Promise<readonly { readonly guid: string; readonly sourcePath?: string }[]> {
  const facts = await readProjectFacts(root);
  if (!facts.ok) throw facts.error;
  let server: ViteDevServer | undefined;
  try {
    const config = await createViteConfig(facts.value, 'serve', '/', {
      server: { port: await materializeViteDevPort(), strictPort: true },
    });
    server = await createServer(config);
    await server.listen();
    const producer = server.config.plugins.find(
      (plugin) => plugin.name === 'forgeax:pack',
    ) as unknown as {
      ready(): Promise<void>;
      catalogSnapshot(): readonly { readonly guid: string; readonly sourcePath?: string }[];
    };
    await producer.ready();
    return producer.catalogSnapshot();
  } finally {
    await server?.close();
  }
}

const parsePackageId = (id: string) => {
  const parsed = PackageId.parse(id);
  if (!parsed.ok) throw new Error(parsed.error.message);
  return parsed.value;
};
const meshPkg = parsePackageId('019fc0e7-1000-7000-8000-000000000001');
const texPkg = parsePackageId('019fc0e7-1000-7000-8000-000000000002');
const matPkg = parsePackageId('019fc0e7-1000-7000-8000-000000000003');
const contentGuids = [
  ...[
    'cube',
    'sphere',
    'cylinder',
    'cone',
    'torus',
    'capsule',
    'plane',
    'quad',
    'nine-slice-quad',
    'triangle',
  ].map((name) => AssetGuid.format(AssetGuid.derive(meshPkg, `mesh/${name}`))),
  AssetGuid.format(AssetGuid.derive(texPkg, 'texture/checker')),
  AssetGuid.format(AssetGuid.derive(texPkg, 'sampler/checker')),
  AssetGuid.format(AssetGuid.derive(matPkg, 'material/default')),
];

describe('forge.json assetLibraries', () => {
  it('admits the generated Preview environment through an explicit library declaration', async () => {
    const root = await project(['@forgeax/engine/devkit']);
    const facts = await readProjectFacts(root);
    if (!facts.ok) throw facts.error;
    expect(facts.value.assetLibraries).toEqual([
      {
        specifier: '@forgeax/engine/devkit',
        root: await realpath(resolve(engineRoot, '../devkit/assets/canonical-kit')),
      },
    ]);
    const rows = await catalogRows(root);
    expect(rows.some((row) => row.guid === '81eec382-392f-5a93-8998-0ecf11ef7990')).toBe(true);
  });

  it('resolves Engine facades and bare packages to their declared library roots', async () => {
    const root = await project(['@forgeax/engine/content', 'studio-kit']);
    const facts = await readProjectFacts(root);
    if (!facts.ok) throw facts.error;
    expect(facts.value.assetLibraries).toEqual([
      { specifier: '@forgeax/engine/content', root: await realpath(contentAssets) },
      {
        specifier: 'studio-kit',
        root: await realpath(resolve(root, 'node_modules/studio-kit/kit')),
      },
    ]);
  });

  it('reports unresolved and non-library specifiers as structured project failures', async () => {
    for (const [specifier, code] of [
      ['@forgeax/engine/does-not-exist', 'project-asset-library-unresolved'],
      ['missing-kit', 'project-asset-library-unresolved'],
      ['@forgeax/engine/geometry', 'project-asset-library-invalid'],
    ] as const) {
      const result = await readProjectFacts(await project([specifier]));
      expect(result, specifier).toMatchObject({
        ok: false,
        error: { code, detail: { specifier } },
      });
    }
  });

  it('catalogs mounted library assets under their specifier identities only when declared', async () => {
    const mounted = await catalogRows(await project(['@forgeax/engine/content', 'studio-kit']));
    for (const guid of contentGuids) {
      const row = mounted.find((entry) => entry.guid === guid);
      expect(row?.sourcePath, guid).toMatch(/^@forgeax\/engine\/content\/[a-z-]+\.pack\.ts$/);
    }
    expect(mounted.some((entry) => entry.sourcePath === 'studio-kit/kit.pack.ts')).toBe(true);

    const plain = await catalogRows(await project());
    expect(plain.filter((entry) => contentGuids.includes(entry.guid))).toEqual([]);
    expect(plain.some((entry) => entry.sourcePath?.startsWith('studio-kit/'))).toBe(false);
  }, 120_000);
});
