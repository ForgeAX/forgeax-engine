import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import { createStandaloneRuntimeAssetBinding } from '@forgeax/engine-types';
import { afterEach, describe, expect, it } from 'vitest';
import { createPluginPackInternal } from '../plugin-pack.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function readCount(path: string): Promise<number> {
  try {
    const content = (await readFile(path, 'utf8')).trim();
    return content === '' ? 0 : content.split('\n').length;
  } catch {
    return 0;
  }
}

function mustPackageId(raw: string): PackageId {
  const parsed = PackageId.parse(raw);
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
}

describe('incremental dev authored pack publication and immutable node_modules caching', () => {
  it('reuses immutable node_modules packs and unchanged project packs in O(1) while rebuilding only dirty packs', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'forgeax-incremental-dev-pub-')));
    tempDirs.push(root);

    const engineDir = join(root, 'node_modules', '@forgeax', 'engine', 'content', 'assets');
    const projectDir = join(root, 'assets');
    await mkdir(engineDir, { recursive: true });
    await mkdir(projectDir, { recursive: true });

    const engineBuilds = join(root, 'engine-builds.log');
    const cleanBuilds = join(root, 'clean-builds.log');
    const dirtyBuilds = join(root, 'dirty-builds.log');

    const enginePackageId = mustPackageId('01900000-0000-7000-8000-0000000000a1');
    const cleanPackageId = mustPackageId('01900000-0000-7000-8000-0000000000a2');
    const dirtyPackageId = mustPackageId('01900000-0000-7000-8000-0000000000a3');
    const engineSamplerGuid = AssetGuid.format(AssetGuid.derive(enginePackageId, 'engine/sampler'));

    const enginePackPath = join(engineDir, 'engine-defaults.pack.ts');
    const cleanPackPath = join(projectDir, 'clean.pack.ts');
    const dirtyHelperPath = join(projectDir, 'treadwheel-crane.ts');
    const dirtyPackPath = join(projectDir, 'scene-owner.pack.ts');

    await writeFile(
      enginePackPath,
      `import { appendFileSync } from 'node:fs';
export default {
  schemaVersion: '2.0.0',
  packageId: new Uint8Array(${JSON.stringify([...enginePackageId])}),
  build() {
    appendFileSync(${JSON.stringify(engineBuilds)}, 'build\\n');
    return { ok: true, value: { 'engine/sampler': { kind: 'sampler', magFilter: 'linear' } } };
  },
};`,
    );

    await writeFile(
      cleanPackPath,
      `import { appendFileSync } from 'node:fs';
export default {
  schemaVersion: '2.0.0',
  packageId: new Uint8Array(${JSON.stringify([...cleanPackageId])}),
  build() {
    appendFileSync(${JSON.stringify(cleanBuilds)}, 'build\\n');
    return { ok: true, value: { 'clean/sampler': { kind: 'sampler', magFilter: 'nearest' } } };
  },
};`,
    );

    await writeFile(dirtyHelperPath, `export const filterMode = 'linear';\n`);
    await writeFile(
      dirtyPackPath,
      `import { appendFileSync } from 'node:fs';
import { filterMode } from './treadwheel-crane.ts';
export default {
  schemaVersion: '2.0.0',
  packageId: new Uint8Array(${JSON.stringify([...dirtyPackageId])}),
  build() {
    appendFileSync(${JSON.stringify(dirtyBuilds)}, 'build\\n');
    return {
      ok: true,
      value: {
        'dirty/sampler': { kind: 'sampler', magFilter: filterMode },
        'dirty/scene': {
          kind: 'scene',
          entities: {
            root: { components: {} },
          },
          refs: [${JSON.stringify(engineSamplerGuid)}],
        },
      },
    };
  },
};`,
    );

    const binding = createStandaloneRuntimeAssetBinding('incremental-dev-test');
    const plugin = createPluginPackInternal({
      roots: [engineDir, projectDir],
      watch: false,
      runtimeBinding: binding,
      ddc: {
        buildCacheRoot: join(root, 'build-cache'),
        identityRoot: root,
        projectDdcRoot: join(root, 'project-ddc'),
      },
    });
    plugin.configureServer({ middlewares: { use() {} }, ws: { send() {} } });

    try {
      await plugin.ready();
      expect(await readCount(engineBuilds)).toBe(1);
      expect(await readCount(cleanBuilds)).toBe(1);
      expect(await readCount(dirtyBuilds)).toBe(1);

      const initialCatalog = plugin.catalogSnapshot();
      const engineRowBefore = initialCatalog.find((row) => row.sourceKey === 'engine/sampler');
      const cleanRowBefore = initialCatalog.find((row) => row.sourceKey === 'clean/sampler');
      const dirtyRowBefore = initialCatalog.find((row) => row.sourceKey === 'dirty/sampler');
      expect(engineRowBefore?.publication?.generation).toBe(1);
      expect(cleanRowBefore?.publication?.generation).toBe(1);
      expect(dirtyRowBefore?.publication?.generation).toBe(1);

      // Warm edit: modify ONLY treadwheel-crane.ts (imported by scene-owner.pack.ts).
      await writeFile(
        dirtyHelperPath,
        `// single comment line\nexport const filterMode = 'nearest';\n`,
      );
      const published = await plugin.rebuildCatalogInPlace([dirtyHelperPath]);
      expect(published).toBe(true);

      // Engine immutable pack and unchanged project pack must NOT rebuild.
      expect(await readCount(engineBuilds)).toBe(1);
      expect(await readCount(cleanBuilds)).toBe(1);
      // Only the dirty pack rebuilt once.
      expect(await readCount(dirtyBuilds)).toBe(2);

      const afterCatalog = plugin.catalogSnapshot();
      const engineRowAfter = afterCatalog.find((row) => row.sourceKey === 'engine/sampler');
      const cleanRowAfter = afterCatalog.find((row) => row.sourceKey === 'clean/sampler');
      const dirtyRowAfter = afterCatalog.find((row) => row.sourceKey === 'dirty/sampler');
      expect(engineRowAfter?.publication?.generation).toBe(1);
      expect(engineRowAfter?.packageUrl).toBe(engineRowBefore?.packageUrl);
      expect(cleanRowAfter?.publication?.generation).toBe(1);
      expect(cleanRowAfter?.packageUrl).toBe(cleanRowBefore?.packageUrl);
      expect(dirtyRowAfter?.publication?.generation).toBe(2);
      expect(dirtyRowAfter?.packageUrl).not.toBe(dirtyRowBefore?.packageUrl);
    } finally {
      await plugin.closeBundle();
    }
  }, 60_000);

  it('propagates dirtiness across readByGuid content dependencies while keeping unrelated packs cached', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'forgeax-incremental-dep-')));
    tempDirs.push(root);
    const assetsDir = join(root, 'assets');
    await mkdir(assetsDir, { recursive: true });

    const upstreamBuilds = join(root, 'upstream-builds.log');
    const consumerBuilds = join(root, 'consumer-builds.log');
    const unrelatedBuilds = join(root, 'unrelated-builds.log');

    const upstreamPkg = mustPackageId('01900000-0000-7000-8000-0000000000b1');
    const consumerPkg = mustPackageId('01900000-0000-7000-8000-0000000000b2');
    const unrelatedPkg = mustPackageId('01900000-0000-7000-8000-0000000000b3');
    const upstreamGuid = AssetGuid.derive(upstreamPkg, 'upstream/sampler');

    const upstreamPath = join(assetsDir, 'upstream.pack.ts');
    const consumerPath = join(assetsDir, 'consumer.pack.ts');
    const unrelatedPath = join(assetsDir, 'unrelated.pack.ts');

    const writeUpstream = (filter: 'linear' | 'nearest') =>
      writeFile(
        upstreamPath,
        `import { appendFileSync } from 'node:fs';
export default {
  schemaVersion: '2.0.0',
  packageId: new Uint8Array(${JSON.stringify([...upstreamPkg])}),
  build() {
    appendFileSync(${JSON.stringify(upstreamBuilds)}, 'build\\n');
    return { ok: true, value: { 'upstream/sampler': { kind: 'sampler', magFilter: '${filter}' } } };
  },
};`,
      );

    await writeUpstream('linear');
    await writeFile(
      consumerPath,
      `import { appendFileSync } from 'node:fs';
export default {
  schemaVersion: '2.0.0',
  packageId: new Uint8Array(${JSON.stringify([...consumerPkg])}),
  async build(ctx) {
    appendFileSync(${JSON.stringify(consumerBuilds)}, 'build\\n');
    const upstream = await ctx.readByGuid(new Uint8Array(${JSON.stringify([...upstreamGuid])}));
    if (!upstream.ok) return upstream;
    return {
      ok: true,
      value: {
        'consumer/sampler': { kind: 'sampler', magFilter: upstream.value.magFilter },
      },
    };
  },
};`,
    );
    await writeFile(
      unrelatedPath,
      `import { appendFileSync } from 'node:fs';
export default {
  schemaVersion: '2.0.0',
  packageId: new Uint8Array(${JSON.stringify([...unrelatedPkg])}),
  build() {
    appendFileSync(${JSON.stringify(unrelatedBuilds)}, 'build\\n');
    return { ok: true, value: { 'unrelated/sampler': { kind: 'sampler', magFilter: 'linear' } } };
  },
};`,
    );

    const binding = createStandaloneRuntimeAssetBinding('incremental-dep-test');
    const plugin = createPluginPackInternal({
      roots: [assetsDir],
      watch: false,
      runtimeBinding: binding,
      ddc: {
        buildCacheRoot: join(root, 'build-cache'),
        identityRoot: root,
        projectDdcRoot: join(root, 'project-ddc'),
      },
    });
    plugin.configureServer({ middlewares: { use() {} }, ws: { send() {} } });

    try {
      await plugin.ready();
      const upstreamBefore = await readCount(upstreamBuilds);
      const consumerBefore = await readCount(consumerBuilds);
      const unrelatedBefore = await readCount(unrelatedBuilds);
      expect(upstreamBefore).toBe(1);
      expect(consumerBefore).toBeGreaterThanOrEqual(1);
      expect(unrelatedBefore).toBe(1);

      await writeUpstream('nearest');
      const published = await plugin.rebuildCatalogInPlace([upstreamPath]);
      expect(published).toBe(true);

      // Upstream AND its readByGuid consumer rebuilt; unrelated pack stayed cached.
      expect(await readCount(upstreamBuilds)).toBe(upstreamBefore + 1);
      expect(await readCount(consumerBuilds)).toBeGreaterThan(consumerBefore);
      expect(await readCount(unrelatedBuilds)).toBe(unrelatedBefore);

      const consumerRow = plugin
        .catalogSnapshot()
        .find((row) => row.sourceKey === 'consumer/sampler');
      const unrelatedRow = plugin
        .catalogSnapshot()
        .find((row) => row.sourceKey === 'unrelated/sampler');
      expect(consumerRow?.publication?.generation).toBe(2);
      expect(unrelatedRow?.publication?.generation).toBe(1);
    } finally {
      await plugin.closeBundle();
    }
  }, 60_000);

  it('reuses a persistent session worker pool across scan and publish on consecutive .ts edits while keeping bare package imports warm and retiring cleanly on close', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'forgeax-persistent-pool-')));
    tempDirs.push(root);
    const barePkgDir = join(root, 'node_modules', 'fixture-warm-engine');
    const assetsDir = join(root, 'assets');
    await mkdir(barePkgDir, { recursive: true });
    await mkdir(assetsDir, { recursive: true });
    await writeFile(
      join(barePkgDir, 'package.json'),
      JSON.stringify({ name: 'fixture-warm-engine', type: 'module', exports: './index.mjs' }),
    );
    await writeFile(
      join(barePkgDir, 'index.mjs'),
      `globalThis.__warmBareEvalCount = (globalThis.__warmBareEvalCount ?? 0) + 1;
export const warmBareEvalCount = globalThis.__warmBareEvalCount;`,
    );

    const pkgId = mustPackageId('01900000-0000-7000-8000-0000000000c1');
    const helperPath = join(assetsDir, 'treadwheel-crane.ts');
    const packPath = join(assetsDir, 'scene-owner.pack.ts');
    const observationsLog = join(root, 'observations.log');

    await writeFile(helperPath, `export const filterMode = 'linear';\n`);
    await writeFile(
      packPath,
      `import { appendFileSync } from 'node:fs';
import { threadId } from 'node:worker_threads';
import { warmBareEvalCount } from 'fixture-warm-engine';
import { filterMode } from './treadwheel-crane.ts';
export default {
  schemaVersion: '2.0.0',
  packageId: new Uint8Array(${JSON.stringify([...pkgId])}),
  build() {
    appendFileSync(${JSON.stringify(observationsLog)}, JSON.stringify({ threadId, warmBareEvalCount, filterMode }) + '\\n');
    return { ok: true, value: { 'scene/sampler': { kind: 'sampler', magFilter: filterMode } } };
  },
};`,
    );

    const binding = createStandaloneRuntimeAssetBinding('persistent-pool-test');
    const plugin = createPluginPackInternal({
      roots: [assetsDir],
      watch: false,
      runtimeBinding: binding,
      ddc: {
        buildCacheRoot: join(root, 'build-cache'),
        identityRoot: root,
        projectDdcRoot: join(root, 'project-ddc'),
      },
    });
    plugin.configureServer({ middlewares: { use() {} }, ws: { send() {} } });

    try {
      await plugin.ready();
      // Edit 1
      await writeFile(helperPath, `// edit 1\nexport const filterMode = 'nearest';\n`);
      expect(await plugin.rebuildCatalogInPlace([helperPath])).toBe(true);
      // Edit 2
      await writeFile(helperPath, `// edit 2\nexport const filterMode = 'linear';\n`);
      expect(await plugin.rebuildCatalogInPlace([helperPath])).toBe(true);

      const lines = (await readFile(observationsLog, 'utf8'))
        .trim()
        .split('\n')
        .map(
          (line) =>
            JSON.parse(line) as { threadId: number; warmBareEvalCount: number; filterMode: string },
        );
      expect(lines.map((entry) => entry.filterMode)).toEqual(['linear', 'nearest', 'linear']);
      // All 3 builds reused the same persistent worker thread with bare package evaluated once.
      const distinctThreads = new Set(lines.map((entry) => entry.threadId));
      expect(distinctThreads.size).toBe(1);
      expect(lines.every((entry) => entry.warmBareEvalCount === 1)).toBe(true);
      expect(plugin.catalogSnapshot()[0]?.publication?.generation).toBe(3);
    } finally {
      await plugin.closeBundle();
    }
  }, 60_000);

  it('preserves clean packs declared runtime outputs across incremental hot reloads and still catches removed runtime outputs', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'forgeax-incremental-runtime-out-')));
    tempDirs.push(root);

    const projectDir = join(root, 'assets');
    await mkdir(projectDir, { recursive: true });

    const geometryBuilds = join(root, 'geometry-builds.log');
    const sceneBuilds = join(root, 'scene-builds.log');

    const geometryPackageId = mustPackageId('019fb7ce-3300-7000-8000-000000000000');
    const scenePackageId = mustPackageId('019fb7ce-3400-7000-8000-000000000000');
    const ironSphereGuid = AssetGuid.format(
      AssetGuid.derive(geometryPackageId, 'mesh/iron-sphere'),
    );
    const groundGuid = AssetGuid.format(AssetGuid.derive(geometryPackageId, 'mesh/ground'));

    const geometryPackPath = join(projectDir, 'geometry.pack.ts');
    const scenePackPath = join(projectDir, 'scene.pack.ts');

    const writeGeometry = async (withRuntimeOutput: boolean) => {
      await writeFile(
        geometryPackPath,
        `import { appendFileSync } from 'node:fs';
export function generateIronSphere() {
  return { ok: true, value: {} };
}
export default {
  schemaVersion: '2.0.0',
  packageId: new Uint8Array(${JSON.stringify([...geometryPackageId])}),
  ${
    withRuntimeOutput
      ? `runtime: {
    export: 'generateIronSphere',
    outputs: { 'mesh/iron-sphere': 'mesh' },
    dependencies: [],
  },`
      : ''
  }
  build() {
    appendFileSync(${JSON.stringify(geometryBuilds)}, 'build\\n');
    return {
      ok: true,
      value: {
        'mesh/ground': { kind: 'sampler', magFilter: 'linear' },
      },
    };
  },
};`,
      );
    };

    const writeScene = async (filterMode: 'linear' | 'nearest') => {
      await writeFile(
        scenePackPath,
        `import { appendFileSync } from 'node:fs';
export default {
  schemaVersion: '2.0.0',
  packageId: new Uint8Array(${JSON.stringify([...scenePackageId])}),
  build() {
    appendFileSync(${JSON.stringify(sceneBuilds)}, 'build\\n');
    return {
      ok: true,
      value: {
        'scene/params': { kind: 'sampler', magFilter: ${JSON.stringify(filterMode)} },
        'scene/showcase': {
          kind: 'scene',
          entities: {
            ground: {
              components: {
                MeshFilter: { assetHandle: ${JSON.stringify(groundGuid)} },
              },
            },
            sphere: {
              components: {
                MeshFilter: { assetHandle: ${JSON.stringify(ironSphereGuid)} },
              },
            },
          },
        },
      },
    };
  },
};`,
      );
    };

    await writeGeometry(true);
    await writeScene('linear');

    const binding = createStandaloneRuntimeAssetBinding('incremental-runtime-out-test');
    const plugin = createPluginPackInternal({
      roots: [projectDir],
      watch: false,
      runtimeBinding: binding,
      ddc: {
        buildCacheRoot: join(root, 'build-cache'),
        identityRoot: root,
        projectDdcRoot: join(root, 'project-ddc'),
      },
    });
    plugin.configureServer({ middlewares: { use() {} }, ws: { send() {} } });

    try {
      await plugin.ready();
      expect(await readCount(geometryBuilds)).toBe(1);
      expect(await readCount(sceneBuilds)).toBe(1);
      expect(
        plugin.catalogSnapshot().find((row) => row.sourceKey === 'scene/showcase')?.refs,
      ).toContain(ironSphereGuid);

      // Edit ONLY scene.pack.ts; geometry.pack.ts stays clean
      // and its declared runtime output (mesh/iron-sphere) must stay resolvable in worklist.
      await writeScene('nearest');
      const published = await plugin.rebuildCatalogInPlace([scenePackPath]);
      expect(published).toBe(true);
      expect(await readCount(geometryBuilds)).toBe(1);
      expect(await readCount(sceneBuilds)).toBe(2);

      // Reverse safety check: removing the declared runtime output from geometry.pack.ts
      // while scene.pack.ts stays untouched must still fail reference validation.
      await writeGeometry(false);
      const publishedAfterRemoval = await plugin.rebuildCatalogInPlace([geometryPackPath]);
      expect(publishedAfterRemoval).toBe(false);
      const degradedBinding = plugin.runtimeBinding();
      expect(degradedBinding?.status).toBe('degraded');
      expect(JSON.stringify(degradedBinding?.diagnostics)).toContain(
        'pack-output-reference-missing',
      );
      expect(JSON.stringify(degradedBinding?.diagnostics)).toContain(ironSphereGuid);
    } finally {
      await plugin.closeBundle();
    }
  }, 60_000);
});
