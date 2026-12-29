import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { nativeHostSource } from '../build/native-game-source.js';
import { createViteConfig } from '../host.js';
import { readProjectFacts } from '../project.js';

describe('DevKit automatic water closure wiring', () => {
  it('auto-enables appWater in production browser builds when source imports @forgeax/engine/water without a build root', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-water-auto-'));
    try {
      await mkdir(resolve(root, 'assets'), { recursive: true });
      await mkdir(resolve(root, 'node_modules/@forgeax'), { recursive: true });
      await symlink(
        resolve(import.meta.dirname, '../../../../packages/engine'),
        resolve(root, 'node_modules/@forgeax/engine'),
        'junction',
      );
      await writeFile(
        resolve(root, 'forge.json'),
        JSON.stringify({
          id: 'water-auto-game',
          name: 'Water Auto Game',
          schemaVersion: '3.0.0',
          roots: { engine: '019bd2b6-9d9a-74ec-9432-f7c554beff1d' },
        }),
      );
      await writeFile(resolve(root, 'package.json'), '{"name":"water-auto-game"}');
      await writeFile(
        resolve(root, 'assets/scene.pack.ts'),
        `import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';
import { createWaterMaterialAsset } from '@forgeax/engine/water';
export const sceneOwner = {
  name: 'test/water',
  apply() {
    createWaterMaterialAsset({ kind: 'custom' });
  },
};
export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: definePackageId('019bd2b6-9d9a-74ec-9432-f7c554beff1d'),
  build: () => ok({
    'plugin/scene': {
      kind: 'plugin',
      module: { specifier: './scene.pack.ts', export: 'sceneOwner' },
    },
  }),
});
`,
      );
      const facts = await readProjectFacts(root);
      if (!facts.ok) throw facts.error;
      await createViteConfig(facts.value, 'build');
      const mainTs = await readFile(resolve(root, '.forgeax/generated/main.ts'), 'utf8');
      const bootstrapTs = await readFile(
        resolve(root, '.forgeax/generated/execution-bootstrap.ts'),
        'utf8',
      );
      expect(mainTs).toContain("import { appWater } from '@forgeax/engine/water/app';");
      expect(mainTs).toContain('water: appWater');
      expect(bootstrapTs).toContain("import { appWater } from '@forgeax/engine/water/app';");
      expect(bootstrapTs).toContain('water: appWater');

      const nativeHost = nativeHostSource({}, { target: 'desktop' }, root);
      expect(nativeHost.imports).toContain(
        "import { kernelWater } from '@forgeax/engine/water/render';",
      );
      expect(nativeHost.graphics).toContain('water: kernelWater,');

      const nativeOptOut = nativeHostSource({ water: false }, { target: 'desktop' }, root);
      expect(nativeOptOut.imports).not.toContain('@forgeax/engine/water');
      expect(nativeOptOut.graphics).not.toContain('water: kernelWater');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('omits appWater and kernelWater when project has no water references', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-no-water-'));
    try {
      await mkdir(resolve(root, 'assets'), { recursive: true });
      await writeFile(
        resolve(root, 'forge.json'),
        JSON.stringify({
          id: 'no-water-game',
          name: 'No Water Game',
          schemaVersion: '3.0.0',
          roots: {},
        }),
      );
      await writeFile(resolve(root, 'package.json'), '{"name":"no-water-game"}');
      await writeFile(resolve(root, 'assets/scene.ts'), 'export const dry = true;\n');
      const facts = await readProjectFacts(root);
      if (!facts.ok) throw facts.error;
      await createViteConfig(facts.value, 'build');
      const mainTs = await readFile(resolve(root, '.forgeax/generated/main.ts'), 'utf8');
      const bootstrapTs = await readFile(
        resolve(root, '.forgeax/generated/execution-bootstrap.ts'),
        'utf8',
      );
      expect(mainTs).not.toContain('@forgeax/engine/water');
      expect(bootstrapTs).not.toContain('@forgeax/engine/water');

      const nativeHost = nativeHostSource({}, { target: 'desktop' }, root);
      expect(nativeHost.imports).not.toContain('@forgeax/engine/water');
      expect(nativeHost.graphics).not.toContain('water: kernelWater');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
