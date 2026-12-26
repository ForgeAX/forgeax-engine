import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { publicEngineFacades, publicEngineMembers } from '../public-facades.mjs';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

describe('public engine facades', () => {
  it('forwards default only for physical targets that declare one', async () => {
    const members = await publicEngineMembers(repositoryRoot, ['pack', 'physics', 'physics-rapier3d', 'types']);
    const facades = publicEngineFacades(members);
    const rapier3d = facades.find(({ source }) => source === '@forgeax/engine-physics-rapier3d');
    const types = facades.find(({ source }) => source === '@forgeax/engine-types');

    expect(rapier3d?.hasDefault).toBe(true);
    expect(types?.hasDefault).toBe(false);
    expect(facades.find(({ source }) => source === '@forgeax/engine-pack/ddc')?.hasDefault).toBe(false);
  });

  it('loads tool subpaths through the installed Engine and shares the Host protocol identity', async () => {
    const source = `
      import assert from 'node:assert/strict';
      import { GameProjectSchema } from '@forgeax/engine/devkit/project';
      import { HostAssemblyError as aggregate } from '@forgeax/engine/devkit/host';
      import { HostAssemblyError as protocol } from '@forgeax/engine/devkit/host/protocol';
      import material, { materialPreview } from '@forgeax/engine/devkit/preview/material';
      import { semanticDdcKey } from '@forgeax/engine/pack/ddc';
      assert.equal(aggregate, protocol);
      assert.equal(material.name, 'forgeax-preview-material');
      assert.equal(materialPreview.descriptor.id, 'asset.material.preview');
      assert.equal(typeof semanticDdcKey, 'function');
      assert.equal(GameProjectSchema.safeParse({}).success, false);
    `;
    await promisify(execFile)(process.execPath, ['--input-type=module', '-e', source], {
      cwd: resolve(repositoryRoot, 'packages/engine'),
    });
  });

  it('emits declarations for nested user-facing facade imports', async () => {
    const declaration = await readFile(
      resolve(repositoryRoot, 'packages/engine/dist/facades/pack/guid.d.ts'),
      'utf8',
    );

    expect(declaration).toContain("export * from '@forgeax/engine-pack/guid';");
  });

  it('resolves pack/source and pack/guid through CommonJS require(esm) without ERR_PACKAGE_PATH_NOT_EXPORTED', async () => {
    const source = `
      const assert = require('node:assert/strict');
      const packSource = require('@forgeax/engine/pack/source');
      const packGuid = require('@forgeax/engine/pack/guid');
      const pkgId = packSource.definePackageId('019bd2b6-9d9a-74ec-9432-f7c554beff1d');
      const guidA = packSource.AssetGuid.format(packSource.AssetGuid.derive(pkgId, 'plugin/engine'));
      const guidB = packGuid.AssetGuid.format(packGuid.AssetGuid.derive(pkgId, 'plugin/engine'));
      assert.equal(guidA, guidB);
      assert.match(guidA, /^[0-9a-f-]{36}$/);
    `;
    await promisify(execFile)(process.execPath, ['--input-type=commonjs', '-e', source], {
      cwd: resolve(repositoryRoot, 'packages/engine'),
    });
  });

  it('resolves the built Rapier3D default through the user-facing umbrella', async () => {
    const result = await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL('./fixtures/rapier-facade.mjs', import.meta.url)), 'descriptor',
    ], { cwd: repositoryRoot, timeout: 5000 });
    expect(JSON.parse(result.stdout.trim())).toMatchObject({ name: 'physics', provide: 'physics' });
  });

  it('keeps the Rapier3D plugin on the root physics component-token instance', async () => {
    const artifact = await readFile(resolve(repositoryRoot, 'packages/physics-rapier3d/dist/index.mjs'), 'utf8');
    expect(artifact).not.toContain('defineComponent');

    // Built native consumers share Node's ESM identity, not Vitest's transformed cache.
    // Keep the original five-second test bound, including child startup and disposal.
    const result = await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL('./fixtures/rapier-facade.mjs', import.meta.url)),
    ], { cwd: repositoryRoot, timeout: 5000 });
    expect(JSON.parse(result.stdout.trim())).toMatchObject({ sameToken: true, installed: true, released: true });
  });
});
