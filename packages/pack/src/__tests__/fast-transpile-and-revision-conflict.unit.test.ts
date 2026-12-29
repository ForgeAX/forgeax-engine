import { mkdir, mkdtemp, realpath, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCatalogProjection } from '../catalog-builder.js';
import {
  createPackScanCache,
  isImmutablePackagePath,
  STANDARD_SCRIPTABLE_PACK_SCAN_OPTIONS,
  scanInventory,
} from '../scanner.js';
import {
  createScriptablePackModuleExecutorPool,
  createScriptablePackSourceSnapshot,
  loadScriptablePack,
} from '../scriptable-pack-node.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

describe('fast ScriptablePack transpile, enum fallback, and syntax diagnostics', () => {
  it('handles strip-compatible TS, JSON import attributes, enum/namespace fallback, and content-addressed cache reuse', async () => {
    const root = await makeTempDir('pack-fast-transpile-');
    const enumHelper = join(root, 'enum-helper.ts');
    const stableHelper = join(root, 'stable-helper.ts');
    const mutableHelper = join(root, 'mutable-helper.ts');
    const dataJson = join(root, 'data.json');
    const packPath = join(root, 'scene.pack.ts');

    await writeFile(dataJson, JSON.stringify({ scale: 7 }));
    await writeFile(
      enumHelper,
      `export enum Mode { Low = 1, High = 2 }
export namespace Tags { export const label = 'ok'; }`,
    );
    await writeFile(
      stableHelper,
      `export interface Config { readonly weight: number; }
export const baseWeight: number = 10;`,
    );
    await writeFile(mutableHelper, `export const dynamicOffset: number = 1;`);
    await writeFile(
      packPath,
      `import type { Config } from './stable-helper.ts';
import { baseWeight } from './stable-helper.ts';
import { dynamicOffset } from './mutable-helper.ts';
import { Mode, Tags } from './enum-helper.ts';
import data from './data.json' with { type: 'json' };
const cfg: Config = { weight: baseWeight + dynamicOffset + Mode.High + data.scale };
export default {
  schemaVersion: '2.0.0',
  packageId: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]),
  name: Tags.label,
  build() {
    return {
      ok: true,
      value: {
        sampler: { kind: 'sampler', magFilter: cfg.weight === 20 ? 'linear' : 'nearest' },
      },
    };
  },
};`,
    );

    const postedTranspiles: Array<readonly string[]> = [];
    const origPostMessage = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (...args: Parameters<Worker['postMessage']>): void {
      const msg = args[0] as
        | { kind?: string; sourcePath?: string; transpiles?: Array<{ filename: string }> }
        | undefined;
      if (msg?.kind === 'load' && msg.sourcePath === packPath) {
        postedTranspiles.push((msg.transpiles ?? []).map((entry) => entry.filename).sort());
      }
      Reflect.apply(origPostMessage, this, args);
    };

    const pool = createScriptablePackModuleExecutorPool({ maxWorkers: 1, maxTasksPerWorker: 2 });
    try {
      const snap1 = createScriptablePackSourceSnapshot();
      const exec1 = await pool.acquire();
      const loaded1 = await loadScriptablePack(packPath, {
        executor: exec1,
        sourceSnapshot: snap1,
      });
      expect(loaded1.ok).toBe(true);
      if (!loaded1.ok) throw loaded1.error;
      const built1 = await loaded1.value.build({
        packageId: loaded1.value.packageId,
        readByGuid: async () => {
          throw new Error('unexpected read');
        },
      } as never);
      expect(built1).toEqual({
        ok: true,
        value: { sampler: { kind: 'sampler', magFilter: 'linear' } },
      });
      expect(postedTranspiles[0]).toEqual([]);

      // Edit only mutableHelper; unchanged files (packPath, stableHelper, enumHelper) must be
      // served from the SHA-256 content-addressed transpile cache on the next snapshot.
      await writeFile(mutableHelper, `export const dynamicOffset: number = 2;`);
      const snap2 = createScriptablePackSourceSnapshot();
      const exec2 = await pool.acquire();
      const loaded2 = await loadScriptablePack(packPath, {
        executor: exec2,
        sourceSnapshot: snap2,
      });
      expect(loaded2.ok).toBe(true);
      if (!loaded2.ok) throw loaded2.error;
      const built2 = await loaded2.value.build({
        packageId: loaded2.value.packageId,
        readByGuid: async () => {
          throw new Error('unexpected read');
        },
      } as never);
      expect(built2).toEqual({
        ok: true,
        value: { sampler: { kind: 'sampler', magFilter: 'nearest' } },
      });
      expect(postedTranspiles[1]).toEqual([enumHelper, packPath, stableHelper].sort());
      expect(postedTranspiles[1]).not.toContain(mutableHelper);
    } finally {
      Worker.prototype.postMessage = origPostMessage;
      await pool.dispose();
    }
  }, 30_000);

  it('preserves file path, line, column, and message on TypeScript syntax errors', async () => {
    const root = await makeTempDir('pack-syntax-err-');
    const packPath = join(root, 'broken.pack.ts');
    await writeFile(packPath, `const ok = 1;\nexport const broken = ;\n`);

    const snapshot = createScriptablePackSourceSnapshot();
    const result = await loadScriptablePack(packPath, {
      metadataOnly: true,
      sourceSnapshot: snapshot,
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected failure');
    expect(result.error.code).toBe('pack-source-syntax-error');
    expect(String(result.error.detail.diagnostic)).toContain(packPath);
    expect(String(result.error.detail.diagnostic)).toMatch(/:2:\d+:/);
    expect(String(result.error.detail.diagnostic)).toContain('TypeScript transpile failed');
  }, 30_000);
});

describe('pack-source-revision-conflict preservation', () => {
  it('emits pack-source-revision-conflict directly from scanInventory and buildCatalogProjection (never wrapped in pack-malformed-meta)', async () => {
    const root = await makeTempDir('pack-revision-conflict-');
    const packPath = join(root, 'scene.pack.ts');
    const makeSource = (tag: string) => `export default {
  schemaVersion: '2.0.0',
  packageId: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 22]),
  name: ${JSON.stringify(tag)},
  build: () => ({ ok: true, value: {} }),
};`;
    await writeFile(packPath, makeSource('v1'));

    const snapshot = createScriptablePackSourceSnapshot();
    // Populate snapshot before mutating on disk to deterministically trigger snapshot verification conflict.
    const initial = await scanInventory([root], {
      scriptablePack: { metadataOnly: true, sourceSnapshot: snapshot },
    });
    expect(initial.ok).toBe(true);

    // Mutate file on disk while reusing the snapshot (models a rapid mid-scan burst edit).
    await writeFile(packPath, makeSource('v2-edited-mid-scan'));

    const conflicted = await scanInventory([root], {
      scriptablePack: { metadataOnly: true, sourceSnapshot: snapshot },
    });
    expect(conflicted.ok).toBe(false);
    if (conflicted.ok) throw new Error('expected conflict');
    expect(conflicted.error.code).toBe('pack-source-revision-conflict');
    expect(conflicted.error.code).not.toBe('pack-malformed-meta');
    expect(conflicted.error.detail).toMatchObject({
      code: 'pack-source-revision-conflict',
      path: packPath,
      reason: expect.any(String),
    });

    const catalog = await buildCatalogProjection([root], {
      scanOptions: { scriptablePack: { metadataOnly: true, sourceSnapshot: snapshot } },
      importerPolicy: () => ({
        disposition: 'publish',
        expected: 'fixture',
        hint: 'fixture',
      }),
    });
    expect(catalog.authority).toBe('degraded');
    expect(catalog.diagnostics).toHaveLength(1);
    expect(catalog.diagnostics[0]?.code).toBe('pack-source-revision-conflict');
    expect(catalog.diagnostics[0]?.path).toBe(packPath);
    expect(catalog.diagnostics[0]?.cause?.code).toBe('pack-source-revision-conflict');
  }, 30_000);

  it('emits pack-source-mutation-unsupported directly from scanInventory and buildCatalogProjection (never wrapped in pack-malformed-meta)', async () => {
    const root = await makeTempDir('pack-live-isolation-err-');
    const packPath = join(root, 'scene.pack.ts');
    await writeFile(
      packPath,
      `import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import { createRenderer } from '@forgeax/engine/render';
export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('01900000-0000-7000-8000-000000000023'),
  name: 'Bad Live Import',
  parameters: [
    {
      name: 'exposure',
      type: 'f32',
      default: 1,
      apply: { asset: 'scene/main', path: ['entities', 'cam', 'components', 'Camera', 'exposure'] },
    },
  ],
  build: () => {
    void createRenderer;
    return { ok: true, value: {} };
  },
});`,
    );

    const scanned = await scanInventory([root], {
      scriptablePack: { metadataOnly: true },
    });
    expect(scanned.ok).toBe(false);
    if (scanned.ok) throw new Error('expected pack-source-mutation-unsupported');
    expect(scanned.error.code).toBe('pack-source-mutation-unsupported');
    expect(scanned.error.code).not.toBe('pack-malformed-meta');
    expect(scanned.error.hint).toContain('createRenderer from @forgeax/engine/render');
    expect(scanned.error.hint).not.toContain('meta.schema.json');
    expect(scanned.error.detail).toMatchObject({
      code: 'pack-source-mutation-unsupported',
      sourcePath: packPath,
      reason: expect.stringContaining('createRenderer from @forgeax/engine/render'),
    });

    const catalog = await buildCatalogProjection([root], {
      scanOptions: { scriptablePack: { metadataOnly: true } },
      importerPolicy: () => ({
        disposition: 'publish',
        expected: 'fixture',
        hint: 'fixture',
      }),
    });
    expect(catalog.authority).toBe('degraded');
    expect(catalog.diagnostics).toHaveLength(1);
    expect(catalog.diagnostics[0]?.code).toBe('pack-source-mutation-unsupported');
    expect(catalog.diagnostics[0]?.path).toBe(packPath);
    expect(catalog.diagnostics[0]?.hint).toContain('createRenderer from @forgeax/engine/render');
    expect(catalog.diagnostics[0]?.cause?.code).toBe('pack-source-mutation-unsupported');
  }, 30_000);
});

describe('incremental PackScanCache and immutable node_modules packs', () => {
  it('detects immutable node_modules paths and skips re-scanning unchanged and immutable packs', async () => {
    const root = await makeTempDir('pack-scan-cache-');
    const engineDir = join(root, 'node_modules', '@forgeax', 'engine', 'content', 'assets');
    const projectDir = join(root, 'assets');
    await mkdir(engineDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    const enginePack = join(engineDir, 'engine-builtin.pack.ts');
    const cleanPack = join(projectDir, 'clean.pack.ts');
    const dirtyPack = join(projectDir, 'dirty.pack.ts');
    const dirtyDep = join(projectDir, 'helper.ts');

    expect(isImmutablePackagePath(enginePack)).toBe(true);
    expect(isImmutablePackagePath(cleanPack)).toBe(false);

    const makePack = (idByte: number, extra = '') => `${extra}
export default {
  schemaVersion: '2.0.0',
  packageId: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, ${idByte}]),
  build: () => ({ ok: true, value: {} }),
};`;

    await writeFile(enginePack, makePack(31));
    await writeFile(cleanPack, makePack(32));
    await writeFile(dirtyDep, `export const v = 1;\n`);
    await writeFile(dirtyPack, makePack(33, `import { v } from './helper.ts'; void v;`));

    const scanCache = createPackScanCache();
    const runScan = async (): Promise<string[]> => {
      const workerLoads: string[] = [];
      const origPostMessage = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (...args: Parameters<Worker['postMessage']>): void {
        const msg = args[0] as { kind?: string; sourcePath?: string } | undefined;
        if (msg?.kind === 'load' && msg.sourcePath !== undefined) workerLoads.push(msg.sourcePath);
        Reflect.apply(origPostMessage, this, args);
      };
      try {
        const result = await scanInventory([engineDir, projectDir], {
          scanCache,
          scriptablePack: {
            ...STANDARD_SCRIPTABLE_PACK_SCAN_OPTIONS,
            metadataOnly: true,
          },
        });
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.value.declarations.size).toBe(3);
      } finally {
        Worker.prototype.postMessage = origPostMessage;
      }
      return workerLoads.sort();
    };

    // Cold scan loads all 3 packs.
    expect(await runScan()).toEqual([cleanPack, dirtyPack, enginePack].sort());
    expect(scanCache.size).toBe(3);

    // Warm scan with no edits spawns ZERO workers.
    expect(await runScan()).toEqual([]);

    // Edit dirtyDep (different size/mtime): ONLY dirtyPack is re-scanned.
    await writeFile(dirtyDep, `export const v = 12345; // changed\n`);
    expect(await runScan()).toEqual([dirtyPack]);

    // Same-size, preserved-mtime edit on dirtyDep + explicit invalidate: ONLY dirtyPack is re-scanned.
    const before = await stat(dirtyDep);
    await writeFile(dirtyDep, `export const v = 54321; // changed\n`);
    await utimes(dirtyDep, before.atime, before.mtime);
    scanCache.invalidate([dirtyDep]);
    expect(await runScan()).toEqual([dirtyPack]);

    // Immutable enginePack is never re-scanned even if untouched.
    expect(await runScan()).toEqual([]);
  }, 30_000);

  it('borrows a caller-owned persistent executor pool across consecutive scans and executes edited .ts code fresh while preserving bare package cache', async () => {
    const root = await makeTempDir('pack-shared-pool-scan-');
    const barePkgDir = join(root, 'node_modules', 'fixture-engine-sim');
    await mkdir(barePkgDir, { recursive: true });
    await writeFile(
      join(barePkgDir, 'package.json'),
      JSON.stringify({ name: 'fixture-engine-sim', type: 'module', exports: './index.mjs' }),
    );
    await writeFile(
      join(barePkgDir, 'index.mjs'),
      `globalThis.__fixtureBareLoads = (globalThis.__fixtureBareLoads ?? 0) + 1;
export const bareLoadCount = globalThis.__fixtureBareLoads;`,
    );

    const helperPath = join(root, 'helper.ts');
    const packPath = join(root, 'scene.pack.ts');
    await writeFile(helperPath, `export const label = 'rev-1';\n`);
    await writeFile(
      packPath,
      `import { bareLoadCount } from 'fixture-engine-sim';
import { label } from './helper.ts';
export default {
  schemaVersion: '2.0.0',
  packageId: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 44]),
  name: label + '|bare:' + bareLoadCount,
  build: () => ({ ok: true, value: {} }),
};`,
    );

    const pool = createScriptablePackModuleExecutorPool({ maxWorkers: 1, maxTasksPerWorker: 32 });
    try {
      const scan1 = await scanInventory([root], {
        executors: pool,
        scriptablePack: { ...STANDARD_SCRIPTABLE_PACK_SCAN_OPTIONS, metadataOnly: true },
      });
      expect(scan1.ok).toBe(true);
      if (!scan1.ok) throw scan1.error;
      const decl1 = scan1.value.declarations.get(packPath);
      expect(decl1?.format === 'pack.ts' ? decl1.definition.name : undefined).toBe('rev-1|bare:1');

      // Mutate imported .ts file and re-scan using the same borrowed pool:
      // local .ts code must execute fresh ('rev-2'), while bare package stays cached in V8 ('bare:1').
      await writeFile(helperPath, `export const label = 'rev-2';\n`);
      const scan2 = await scanInventory([root], {
        executors: pool,
        scriptablePack: { ...STANDARD_SCRIPTABLE_PACK_SCAN_OPTIONS, metadataOnly: true },
      });
      expect(scan2.ok).toBe(true);
      if (!scan2.ok) throw scan2.error;
      const decl2 = scan2.value.declarations.get(packPath);
      expect(decl2?.format === 'pack.ts' ? decl2.definition.name : undefined).toBe('rev-2|bare:1');
    } finally {
      await pool.dispose();
    }
  }, 30_000);
});
