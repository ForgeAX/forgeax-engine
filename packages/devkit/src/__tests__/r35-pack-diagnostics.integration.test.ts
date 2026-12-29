import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { workspacePackCookPlugin } from '../workspace-pack-cook.js';
import { createWorkspacePreparation } from '../workspace-preparation.js';
import { createDevKitWorkspaceProvider, DevKitWorkspaceError } from '../workspace-provider.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(resolve(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

const SHARED_PACKAGE_ID = '019fb7ce-3400-7000-8000-00000000d501';

const PACK_A = `import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('${SHARED_PACKAGE_ID}'),
  name: 'PackA',
  build: () =>
    ok({
      'sampler/a': {
        kind: 'sampler',
        magFilter: 'linear',
        minFilter: 'linear',
      },
    }),
});
`;

const PACK_B_COLLIDING = `import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('${SHARED_PACKAGE_ID}'),
  name: 'PackB',
  build: () =>
    ok({
      'sampler/a': {
        kind: 'sampler',
        magFilter: 'linear',
        minFilter: 'linear',
      },
    }),
});
`;

const PACK_C_BROKEN_PRODUCER = `import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { err } from '@forgeax/engine/types';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('019fb7ce-3400-7000-8000-00000000d502'),
  name: 'BrokenCookPack',
  build: () =>
    err({
      code: 'pack-parameter-apply-invalid',
      expected: 'a valid target field path on material/seaglass',
      hint: 'parameter roughness cannot bind unknown field values.roughness on material/seaglass',
      detail: { parameter: 'roughness', asset: 'material/seaglass', path: ['values', 'roughness'] },
    }),
});
`;

const GENERIC_WRAPPER_HINT = 'inspect the source, repair the producer, rebuild, verify, and retry';

describe('R35-2 Defect 5: non-syntax Pack error passthrough and activeCount clearing on failure', () => {
  it('clears active list and activeCount to 0 when preparation transitions to failed or ready', () => {
    vi.useFakeTimers();
    try {
      const preparation = createWorkspacePreparation(vi.fn());
      preparation.observe({ generation: 1, kind: 'stage', stage: 'inventory' });
      preparation.observe({
        generation: 1,
        kind: 'source',
        source: {
          phase: 'cook',
          sourcePath: 'assets/clouds/seaglass-swatch.pack.ts',
          completed: 0,
          total: 1,
        },
      });
      expect(preparation.read()).toMatchObject({ stage: 'produce', activeCount: 1 });

      preparation.observe({ generation: 1, kind: 'stage', stage: 'failed' });
      expect(preparation.read()).toMatchObject({
        stage: 'failed',
        activeCount: 0,
        active: [],
      });
      preparation.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes through pack-guid-collision and cook produce-failed root causes instead of generic wrapper text and clears activeCount', async () => {
    const root = await makeTempDir('forgeax-r35-pack-non-syntax-');
    await mkdir(resolve(root, 'assets/packs'), { recursive: true });
    await mkdir(resolve(root, 'node_modules/@forgeax'), { recursive: true });
    await symlink(
      resolve(import.meta.dirname, '../../../engine'),
      resolve(root, 'node_modules/@forgeax/engine'),
      'dir',
    );
    await writeFile(resolve(root, 'package.json'), '{"name":"pack-non-syntax","type":"module"}');
    await writeFile(
      resolve(root, 'forge.json'),
      JSON.stringify({
        schemaVersion: '3.0.0',
        id: 'pack-non-syntax',
        name: 'Pack non-syntax fixture',
        assetRoots: ['assets'],
        roots: {},
      }),
    );
    const packAPath = resolve(root, 'assets/packs/a.pack.ts');
    const packBPath = resolve(root, 'assets/packs/b.pack.ts');
    const packCPath = resolve(root, 'assets/packs/c.pack.ts');
    await writeFile(packAPath, PACK_A);

    const provider = createDevKitWorkspaceProvider({ headed: false });
    try {
      const opened = await provider.openProject({ root, generation: 1 });
      try {
        if (!provider.rebuildAssetSource) throw new Error('expected rebuildAssetSource');
        await provider.rebuildAssetSource({
          ...opened,
          sourcePath: 'assets/packs/a.pack.ts',
          mode: 'rebuild',
        });

        // 1. Introduce a duplicate packageId + sourceKey -> pack-guid-collision!
        await writeFile(packBPath, PACK_B_COLLIDING);
        let collisionErr: unknown;
        try {
          await provider.rebuildAssetSource({
            ...opened,
            sourcePath: 'assets/packs/b.pack.ts',
            mode: 'rebuild',
          });
        } catch (error) {
          collisionErr = error;
        }
        expect(collisionErr).toBeInstanceOf(DevKitWorkspaceError);
        const col = collisionErr as DevKitWorkspaceError;
        expect(col.code).toBe('pack-guid-collision');
        expect(col.hint).not.toBe(GENERIC_WRAPPER_HINT);

        const colPrep = opened.status.preparation;
        expect(colPrep?.stage).toBe('failed');
        expect(colPrep?.activeCount).toBe(0);
        expect(colPrep?.active).toEqual([]);
        expect(colPrep?.error?.code).toBe('pack-guid-collision');
        expect(colPrep?.error?.message).not.toBe(GENERIC_WRAPPER_HINT);

        // Remove colliding file and confirm recovery.
        await rm(packBPath, { force: true });
        await provider.rebuildAssetSource({
          ...opened,
          sourcePath: 'assets/packs/a.pack.ts',
          mode: 'rebuild',
        });
        expect(opened.status.preparation?.stage).toBe('ready');
        expect(opened.status.preparation?.activeCount).toBe(0);

        // 2. Introduce a cook/build failure (non-syntax) -> real error code & hint must pass through!
        await writeFile(packCPath, PACK_C_BROKEN_PRODUCER);
        let cookErr: unknown;
        try {
          await provider.rebuildAssetSource({
            ...opened,
            sourcePath: 'assets/packs/c.pack.ts',
            mode: 'rebuild',
          });
        } catch (error) {
          cookErr = error;
        }
        expect(cookErr).toBeInstanceOf(DevKitWorkspaceError);
        const cook = cookErr as DevKitWorkspaceError;
        expect(cook.code).toBe('pack-parameter-apply-invalid');
        expect(cook.hint).toContain('values.roughness');
        expect(cook.hint).not.toBe(GENERIC_WRAPPER_HINT);

        const cookPrep = opened.status.preparation;
        expect(cookPrep?.stage).toBe('failed');
        expect(cookPrep?.activeCount).toBe(0);
        expect(cookPrep?.active).toEqual([]);
        expect(cookPrep?.error?.code).toBe('pack-parameter-apply-invalid');
        expect(cookPrep?.error?.message).toContain('values.roughness');
      } finally {
        await provider.closeProject(opened);
      }
    } finally {
      await provider.dispose?.();
    }
  }, 120_000);

  it('preserves structured Pack error code and reason from workspacePackCookPlugin prepareContent', async () => {
    const plugin = workspacePackCookPlugin([
      {
        key: 'cloud-material',
        cook() {
          throw {
            code: 'pack-parameter-apply-invalid',
            expected: 'a valid cloud parameter binding',
            hint: 'unknown cloud parameter field values.roughness',
            detail: { field: 'values.roughness' },
          };
        },
      },
    ]);
    await expect(
      plugin.prepareContent({
        packageId: '01900000-0000-7000-8000-000000000055',
        sourcePath: '/project/assets/clouds/bad.pack.ts',
        dependencies: {},
        signal: new AbortController().signal,
        outputs: {
          'cloud/bad': { kind: 'cloud-material', execution: 'cooked', source: {} },
        },
      }),
    ).rejects.toMatchObject({
      code: 'pack-parameter-apply-invalid',
      hint: expect.stringContaining('values.roughness'),
    });
  });
});
