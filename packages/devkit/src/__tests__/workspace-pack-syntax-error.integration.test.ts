import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { ENGINE_WORKSPACE_STATE_TOPIC } from '@forgeax/engine-app/workspace';
import { createBackendHost } from '@forgeax/engine-devkit/host/backend';
import { afterEach, describe, expect, it } from 'vitest';
import { devKitWorkspacePlugin, ENGINE_WORKSPACE_CALL_SERVICE } from '../workspace-plugin.js';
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

const VALID_CUMULUS_PACK = `import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('019fb7ce-3200-7000-8000-00000000c10e'),
  name: 'Cumulus',
  build: () =>
    ok({
      'cloud/cumulus': {
        kind: 'cloud-material',
        execution: 'cooked',
        source: {
          version: 2,
          source: 'cumulus.wgsl',
          parameters: {
            coverage: { kind: 'scalar', unit: 'unitless', default: 0.62, range: [0, 1] },
            density: { kind: 'scalar', unit: 'm^-1', default: 0.011, range: [0, 0.08] },
          },
        },
      },
    }),
});
`;

// Line 17 introduces an explicit TypeScript syntax error (unexpected token `=`).
const BROKEN_CUMULUS_PACK = `import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { ok } from '@forgeax/engine/types';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('019fb7ce-3200-7000-8000-00000000c10e'),
  name: 'Cumulus',
  build: () =>
    ok({
      'cloud/cumulus': {
        kind: 'cloud-material',
        execution: 'cooked',
        source: {
          version: 2,
          source: 'cumulus.wgsl',
          parameters: {
            coverage: { kind: 'scalar', unit: 'unitless', default: = 0.88, range: [0, 1] },
            density: { kind: 'scalar', unit: 'm^-1', default: 0.011, range: [0, 0.08] },
          },
        },
      },
    }),
});
`;

const CUMULUS_WGSL = `fn evaluateVolume(context: VolumeContext, parameters: VolumeParameters, d: vec4f) -> VolumeSample {
  return VolumeSample(vec3f(parameters.density * parameters.coverage), vec3f(0.95), vec3f(0.0), 1.0);
}
`;

interface PreparationWithError {
  readonly stage: string;
  readonly error?: {
    readonly code: string;
    readonly message: string;
    readonly hint?: string;
    readonly filePath?: string;
    readonly line?: number;
    readonly column?: number;
    readonly diagnosticMessage?: string;
  };
}

describe('Item 3 (R2-P1-04): structured pack-source-syntax-error passthrough and preparation.error', () => {
  it('surfaces pack-source-syntax-error on rebuild and cold-cook, populates preparation.error, and clears on restore', async () => {
    const root = await makeTempDir('forgeax-r25-m2-pack-syntax-');
    await mkdir(resolve(root, 'assets/clouds'), { recursive: true });
    await mkdir(resolve(root, 'node_modules/@forgeax'), { recursive: true });
    await symlink(
      resolve(import.meta.dirname, '../../../engine'),
      resolve(root, 'node_modules/@forgeax/engine'),
      'dir',
    );
    await writeFile(
      resolve(root, 'package.json'),
      '{"name":"pack-syntax-fixture","type":"module"}',
    );
    await writeFile(
      resolve(root, 'forge.json'),
      JSON.stringify({
        schemaVersion: '3.0.0',
        id: 'pack-syntax-fixture',
        name: 'Pack syntax fixture',
        assetRoots: ['assets'],
        roots: {},
      }),
    );
    const cumulusPath = resolve(root, 'assets/clouds/cumulus.pack.ts');
    await writeFile(resolve(root, 'assets/clouds/cumulus.wgsl'), CUMULUS_WGSL);
    await writeFile(cumulusPath, VALID_CUMULUS_PACK);

    const provider = createDevKitWorkspaceProvider({ headed: false });
    try {
      const opened = await provider.openProject({ root, generation: 1 });
      try {
        if (!provider.rebuildAssetSource) throw new Error('expected rebuildAssetSource capability');
        // Wait for initial project server & catalog readiness via an initial rebuild check.
        const initialRebuild = await provider.rebuildAssetSource({
          ...opened,
          sourcePath: 'assets/clouds/cumulus.pack.ts',
          mode: 'rebuild',
        });
        expect(initialRebuild).toMatchObject({
          mode: 'rebuild',
          sourcePath: 'assets/clouds/cumulus.pack.ts',
          published: true,
        });
        const initialPrep = opened.status.preparation as PreparationWithError | undefined;
        expect(initialPrep?.stage).toBe('ready');
        expect(initialPrep?.error).toBeUndefined();

        // 1. Introduce TS syntax error in cumulus.pack.ts and invoke rebuild & cold-cook.
        await writeFile(cumulusPath, BROKEN_CUMULUS_PACK);

        for (const mode of ['rebuild', 'cold-cook'] as const) {
          let caught: unknown;
          try {
            await provider.rebuildAssetSource({
              ...opened,
              sourcePath: 'assets/clouds/cumulus.pack.ts',
              mode,
            });
          } catch (error) {
            caught = error;
          }
          expect(caught).toBeInstanceOf(DevKitWorkspaceError);
          const err = caught as DevKitWorkspaceError;
          expect(err.code).toBe('pack-source-syntax-error');
          expect(err.hint).toContain('assets/clouds/cumulus.pack.ts');
          expect(err.detail).toMatchObject({
            filePath: 'assets/clouds/cumulus.pack.ts',
            line: 17,
            column: expect.any(Number),
            diagnosticMessage: expect.any(String),
          });
          expect(Number(err.detail.column)).toBeGreaterThan(0);
          expect(String(err.detail.diagnosticMessage).length).toBeGreaterThan(0);
        }

        // 2. projectStatus.preparation must carry structured error while failed.
        const failedPrep = opened.status.preparation as PreparationWithError | undefined;
        expect(failedPrep?.stage).toBe('failed');
        expect(failedPrep?.error).toMatchObject({
          code: 'pack-source-syntax-error',
          message: expect.any(String),
          hint: expect.any(String),
          filePath: 'assets/clouds/cumulus.pack.ts',
          line: 17,
          column: expect.any(Number),
          diagnosticMessage: expect.any(String),
        });
        expect(failedPrep?.error?.column).toBeGreaterThan(0);
        expect((failedPrep?.error?.diagnosticMessage ?? '').length).toBeGreaterThan(0);

        // 3. Restore valid cumulus.pack.ts and rebuild -> recovers to ready and clears error.
        await writeFile(cumulusPath, VALID_CUMULUS_PACK);
        const recovered = await provider.rebuildAssetSource({
          ...opened,
          sourcePath: 'assets/clouds/cumulus.pack.ts',
          mode: 'rebuild',
        });
        expect(recovered).toMatchObject({
          mode: 'rebuild',
          sourcePath: 'assets/clouds/cumulus.pack.ts',
          published: true,
        });
        const recoveredPrep = opened.status.preparation as PreparationWithError | undefined;
        expect(recoveredPrep?.stage).toBe('ready');
        expect(recoveredPrep?.error).toBeUndefined();
      } finally {
        await provider.closeProject(opened);
      }
    } finally {
      await provider.dispose?.();
    }
  }, 60_000);

  it('propagates structured error through devKitWorkspacePlugin tools and ENGINE_WORKSPACE_STATE_TOPIC', async () => {
    const root = await makeTempDir('forgeax-r25-m2-pack-syntax-plugin-');
    await mkdir(resolve(root, 'assets/clouds'), { recursive: true });
    await mkdir(resolve(root, 'node_modules/@forgeax'), { recursive: true });
    await symlink(
      resolve(import.meta.dirname, '../../../engine'),
      resolve(root, 'node_modules/@forgeax/engine'),
      'dir',
    );
    await writeFile(resolve(root, 'package.json'), '{"name":"pack-syntax-plugin","type":"module"}');
    await writeFile(
      resolve(root, 'forge.json'),
      JSON.stringify({
        schemaVersion: '3.0.0',
        id: 'pack-syntax-plugin',
        name: 'Pack syntax plugin',
        assetRoots: ['assets'],
        roots: {},
      }),
    );
    const cumulusPath = resolve(root, 'assets/clouds/cumulus.pack.ts');
    await writeFile(resolve(root, 'assets/clouds/cumulus.wgsl'), CUMULUS_WGSL);
    await writeFile(cumulusPath, VALID_CUMULUS_PACK);

    const backend = await createBackendHost();
    const client = backend.transport.connect({ kind: 'frontend', sourceId: 'view-frontend' });
    const publishedStates: Array<{ projectStatus?: { preparation?: PreparationWithError } }> = [];
    const unsubscribeState = client.subscribe(ENGINE_WORKSPACE_STATE_TOPIC, (payload) => {
      publishedStates.push(payload as { projectStatus?: { preparation?: PreparationWithError } });
    });
    const fiber = backend.context.plugin(devKitWorkspacePlugin, {
      hostBinding: { backend },
      headed: false,
    });
    const call = (operation: string, args: Record<string, unknown> = {}) =>
      client.request(ENGINE_WORKSPACE_CALL_SERVICE, { operation, args });

    try {
      await fiber.await();
      const opened = (await call('engine.project.open', { root })) as {
        project: { id: string };
      };
      const projectId = opened.project.id;

      // Baseline rebuild succeeds.
      const okRebuild = (await call('engine.asset.source.rebuild', {
        projectId,
        sourcePath: 'assets/clouds/cumulus.pack.ts',
      })) as { published?: boolean };
      expect(okRebuild.published).toBe(true);

      // Break cumulus.pack.ts -> rebuild & cold-cook reject with structured pack-source-syntax-error.
      await writeFile(cumulusPath, BROKEN_CUMULUS_PACK);
      for (const op of ['engine.asset.source.rebuild', 'engine.asset.source.cold-cook'] as const) {
        let caught: unknown;
        try {
          await call(op, {
            projectId,
            sourcePath: 'assets/clouds/cumulus.pack.ts',
          });
        } catch (error) {
          caught = error;
        }
        expect(caught).toBeDefined();
        const err = caught as {
          code?: string;
          hint?: string;
          detail?: Record<string, unknown>;
        };
        expect(err.code).toBe('pack-source-syntax-error');
        expect(err.hint).toContain('assets/clouds/cumulus.pack.ts');
        expect(err.detail).toMatchObject({
          code: 'pack-source-syntax-error',
          filePath: 'assets/clouds/cumulus.pack.ts',
          line: 17,
          column: expect.any(Number),
          diagnosticMessage: expect.any(String),
        });
      }

      // Wire engine.workspace.get and ENGINE_WORKSPACE_STATE_TOPIC both expose preparation.error.
      const failedState = (await call('engine.workspace.get')) as {
        projectStatus?: { preparation?: PreparationWithError };
      };
      expect(failedState.projectStatus?.preparation?.stage).toBe('failed');
      expect(failedState.projectStatus?.preparation?.error).toMatchObject({
        code: 'pack-source-syntax-error',
        filePath: 'assets/clouds/cumulus.pack.ts',
        line: 17,
        column: expect.any(Number),
        diagnosticMessage: expect.any(String),
      });
      expect(
        publishedStates.some(
          (s) => s.projectStatus?.preparation?.error?.code === 'pack-source-syntax-error',
        ),
      ).toBe(true);

      // Restore valid file -> rebuild succeeds and clears preparation.error on wire.
      await writeFile(cumulusPath, VALID_CUMULUS_PACK);
      const recovered = (await call('engine.asset.source.rebuild', {
        projectId,
        sourcePath: 'assets/clouds/cumulus.pack.ts',
      })) as { published?: boolean };
      expect(recovered.published).toBe(true);

      let readyState = (await call('engine.workspace.get')) as {
        projectStatus?: { preparation?: PreparationWithError };
      };
      expect(readyState.projectStatus?.preparation?.error).toBeUndefined();
      // If Vite's filesystem watcher kicked off a trailing in-place rebuild for the restored file, wait briefly for it to settle.
      const deadline = Date.now() + 5_000;
      while (readyState.projectStatus?.preparation?.stage !== 'ready' && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
        readyState = (await call('engine.workspace.get')) as {
          projectStatus?: { preparation?: PreparationWithError };
        };
      }
      expect(readyState.projectStatus?.preparation?.stage).toBe('ready');
      expect(readyState.projectStatus?.preparation?.error).toBeUndefined();
    } finally {
      unsubscribeState();
      await client.close();
      await fiber.dispose();
      await backend.dispose();
    }
  }, 60_000);
});
