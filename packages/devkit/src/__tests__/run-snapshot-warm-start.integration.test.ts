import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { produceScriptablePackProducts } from '@forgeax/engine-import';
import { definePackageId } from '@forgeax/engine-pack/source';
import { ok, sha256 } from '@forgeax/engine-types';
import { afterEach, describe, expect, it } from 'vitest';
import { createRunSnapshot } from '../run-snapshot.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

describe('Item 1 (R2-P1-02): snapshot warm-start shared DDC reuse for @forgeax/engine packs', () => {
  it('reuses shared DDC cleanly across consecutive cold -> stop -> warm run snapshots without pack-source-output-invalid', async () => {
    const base = await makeTempDir('forgeax-r25-m2-warm-start-');
    const project = join(base, 'game');
    const engineDep = join(project, 'node_modules/@forgeax/engine');
    const checkerDir = join(engineDep, 'content/assets');
    const sharedDdc = join(base, 'shared-ddc');

    await mkdir(checkerDir, { recursive: true });
    await writeFile(
      join(project, 'package.json'),
      JSON.stringify({
        name: 'warm-start-repro',
        version: '1.0.0',
        dependencies: { '@forgeax/engine': '0.8.0' },
      }),
    );
    await writeFile(
      join(engineDep, 'package.json'),
      JSON.stringify({
        name: '@forgeax/engine',
        version: '0.8.0',
        files: ['content'],
      }),
    );
    const checkerSource = 'export default { kind: "checker-fixture" };\n';
    await writeFile(join(checkerDir, 'checker.pack.ts'), checkerSource);

    let buildCalls = 0;
    const buildInSnapshot = async (runLabel: string) => {
      const snapDir = join(base, `inputs-${runLabel}`);
      const snapshot = await createRunSnapshot(project, snapDir);
      try {
        const checkerPath = await realpath(
          join(snapshot.root, 'node_modules/@forgeax/engine/content/assets/checker.pack.ts'),
        );
        const bytes = await readFile(checkerPath);
        const digest = `sha256:${sha256(bytes)}`;
        const buildCacheRoot = join(snapshot.root, '.forgeax', 'build-cache');
        const result = await produceScriptablePackProducts({
          sources: [
            {
              sourcePath: checkerPath,
              displaySourcePath: '@forgeax/engine/content/assets/checker.pack.ts',
              sourceClosure: [{ path: checkerPath, digest }],
              publicationGeneration: 1,
              policy: {
                base: '/',
                packagePath: '/__forgeax-ddc/checker.runtime-pack.json',
                artifactPath: (guid: string, localKey: string) =>
                  `/__forgeax-ddc/${guid}/${localKey}`,
              },
              definition: {
                schemaVersion: '2.0.0',
                packageId: definePackageId('01900000-0000-7000-8000-0000000000a1'),
                build: () => {
                  buildCalls += 1;
                  return ok({
                    'sampler/checker': {
                      kind: 'sampler' as const,
                      magFilter: 'linear' as const,
                      minFilter: 'linear' as const,
                    },
                  });
                },
              },
            },
          ],
          buildCacheRoot,
          buildCacheSharedRoot: sharedDdc,
          cacheIdentityRoot: snapshot.root,
        });
        return { result, checkerPath };
      } finally {
        await snapshot.dispose();
      }
    };

    const run1 = await buildInSnapshot('run-1');
    expect(run1.result.ok).toBe(true);
    expect(buildCalls).toBe(1);

    const run2 = await buildInSnapshot('run-2');
    expect(run2.result.ok).toBe(true);
    expect(buildCalls).toBe(1);

    const run3 = await buildInSnapshot('run-3');
    expect(run3.result.ok).toBe(true);
    expect(buildCalls).toBe(1);
  });
});
