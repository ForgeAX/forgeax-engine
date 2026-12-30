// @perf-budget-skip: real consumer production build checking 0 B modeling WASM and JS isolation.
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { createCatalogSource } from '@forgeax/engine-assets-runtime';
import { AssetGuid, PackageId } from '@forgeax/engine-pack/guid';
import { createPublicationAssets } from '@forgeax/engine-runtime/internal/asset-publication';
import { afterEach, describe, expect, it } from 'vitest';
import { openShaderManifestPublication } from '../../../../../scripts/lib/shader-manifest.mjs';
import { buildProject } from '../../host.js';

const MODELING_WASM_FILE = /modeling_kernel(?:_[a-z0-9]+)?(?:-[^/]+)?\.wasm(?:\.gz)?$/i;
const UNIFIED_MODELING_WASM_ASSET = /^assets\/modeling_kernel(?:-[^/]+)?\.wasm$/i;
const UNIFIED_MODELING_WASM_ANY = /^assets\/modeling_kernel(?:-[^/]+)?\.wasm(?:\.gz)?$/i;
const MODELING_RUNTIME_JS_REF =
  /modeling_kernel(?:_[a-z0-9]+)?(?:-[^/"'`\s)]+)?\.wasm|@forgeax\/modeling-kernel\/wasm|\bloadModelingKernel(?:Poly)?\b|\bloadModeling\b/;
const OTHER_TIER_WASM_JS_REF = /modeling_kernel_(?:core|poly|offline|full)(?:-[^/"'`\s)]+)?\.wasm/i;
const PACK_ID = '019fb7ce-4400-7000-8000-000000000001';
const UNIFIED_PLUGIN_PACK_ID = '019fb7ce-4400-7000-8000-000000000002';
const SOLID_PACK_ID = '019fb7ce-4400-7000-8000-000000000003';
const FOLIAGE_PACK_ID = '019fb7ce-4400-7000-8000-000000000004';
const FOLIAGE_RUNTIME_PACK_ID = '019fb7ce-4400-7000-8000-000000000005';
const MIXED_PLUGIN_MODELING_PACK_ID = '019fb7ce-4400-7000-8000-000000000006';
const FOLIAGE_PLUS_OFFLINE_PACK_ID = '019fb7ce-4400-7000-8000-000000000007';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function listFiles(root: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(resolve(root, prefix), { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) {
      files.push(...(await listFiles(root, rel)));
    } else {
      files.push(rel);
    }
  }
  return files;
}

async function auditZeroModelingWasm(distDir: string): Promise<{
  readonly wasmFiles: string[];
  readonly jsRefs: string[];
  readonly distFileCount: number;
}> {
  const files = await listFiles(distDir);
  const wasmFiles = files.filter((file) => MODELING_WASM_FILE.test(file));
  const jsRefs: string[] = [];
  for (const file of files) {
    if (!/\.[cm]?js$/.test(file)) continue;
    const text = await readFile(resolve(distDir, file), 'utf8');
    const match = MODELING_RUNTIME_JS_REF.exec(text);
    if (match !== null) {
      jsRefs.push(`${file}: matched '${match[0]}'`);
    }
  }
  return { wasmFiles, jsRefs, distFileCount: files.length };
}

async function auditUnifiedModelingBuild(distDir: string): Promise<{
  readonly unifiedWasm: Array<{
    readonly file: string;
    readonly bytes: number;
    readonly gzipBytes: number;
  }>;
  readonly otherWasmFiles: string[];
  readonly otherTierJsRefs: string[];
  readonly jsChunkCount: number;
}> {
  const files = await listFiles(distDir);
  const unifiedWasm: Array<{
    readonly file: string;
    readonly bytes: number;
    readonly gzipBytes: number;
  }> = [];
  const otherWasmFiles: string[] = [];
  const otherTierJsRefs: string[] = [];
  let jsChunkCount = 0;

  for (const file of files) {
    if (UNIFIED_MODELING_WASM_ASSET.test(file)) {
      const bytes = await readFile(resolve(distDir, file));
      unifiedWasm.push({ file, bytes: bytes.byteLength, gzipBytes: gzipSync(bytes).byteLength });
    } else if (MODELING_WASM_FILE.test(file) && !UNIFIED_MODELING_WASM_ANY.test(file)) {
      otherWasmFiles.push(file);
    }
    if (!/\.[cm]?js$/.test(file)) continue;
    jsChunkCount += 1;
    const text = await readFile(resolve(distDir, file), 'utf8');
    const match = OTHER_TIER_WASM_JS_REF.exec(text);
    if (match !== null) {
      otherTierJsRefs.push(`${file}: matched '${match[0]}'`);
    }
  }
  return { unifiedWasm, otherWasmFiles, otherTierJsRefs, jsChunkCount };
}

function shouldCopyTemplateEntry(source: string): boolean {
  const normalized = source.replaceAll('\\', '/');
  return (
    !normalized.includes('/node_modules') &&
    !normalized.includes('/.forgeax') &&
    !normalized.endsWith('/dist') &&
    !normalized.includes('/dist/')
  );
}

async function linkEnginePackage(root: string): Promise<void> {
  await mkdir(resolve(root, 'node_modules/@forgeax'), { recursive: true });
  await symlink(
    resolve(import.meta.dirname, '../../../../engine'),
    resolve(root, 'node_modules/@forgeax/engine'),
    'dir',
  );
}

async function buildAndVerifyZeroTaxPack(options: {
  readonly prefix: string;
  readonly packId: string;
  readonly meshKey: string;
  readonly packSource: string;
}): Promise<void> {
  const root = await mkdtemp(resolve(tmpdir(), options.prefix));
  tempDirs.push(root);
  await mkdir(resolve(root, 'assets'), { recursive: true });
  await linkEnginePackage(root);
  await writeFile(resolve(root, 'package.json'), '{"name":"zero-tax-pack","type":"module"}\n');
  await writeFile(
    resolve(root, 'forge.json'),
    `${JSON.stringify({
      schemaVersion: '3.0.0',
      id: 'zero-tax-pack',
      name: 'Zero-Tax Pack Fixture',
      roots: {},
    })}\n`,
  );
  await writeFile(resolve(root, 'assets/prop.pack.ts'), options.packSource);

  const built = await buildProject({ root });
  expect(built, JSON.stringify(built)).toMatchObject({ ok: true });

  const distDir = resolve(root, 'dist');
  const files = await listFiles(distDir);
  expect(files).toContain('pack-index.json');
  const parsedPackId = PackageId.parse(options.packId);
  if (!parsedPackId.ok) throw parsedPackId.error;
  const meshGuid = AssetGuid.format(AssetGuid.derive(parsedPackId.value, options.meshKey));
  const fetchLocal = async (input: RequestInfo | URL) => {
    const path = new URL(String(input), 'https://zero-tax.invalid/').pathname;
    try {
      return new Response(await readFile(resolve(distDir, `.${path}`)));
    } catch {
      return new Response('missing', { status: 404 });
    }
  };
  const publication = openShaderManifestPublication(resolve(distDir, 'shaders/manifest.json'));
  let registry: Awaited<ReturnType<typeof createPublicationAssets>> | undefined;
  try {
    registry = await createPublicationAssets({ shaderManifestUrl: publication.url });
    registry.setCatalogSource(
      createCatalogSource({ url: 'https://zero-tax.invalid/pack-index.json', fetch: fetchLocal }),
      fetchLocal,
    );
    const loaded = await registry.load(meshGuid, 'mesh');
    expect(loaded, JSON.stringify(loaded)).toMatchObject({ ok: true });
    if (loaded.ok) {
      registry.release(loaded.value).unwrap();
    }
  } finally {
    registry?.dispose();
    publication.dispose();
  }

  const audit = await auditZeroModelingWasm(distDir);
  expect(audit.wasmFiles).toEqual([]);
  expect(audit.jsRefs).toEqual([]);
}

async function buildPluginFixture(options: {
  readonly prefix: string;
  readonly id: string;
  readonly name: string;
  readonly packId: string;
  readonly sceneRootSource: string;
}): Promise<string> {
  const parsedPackId = PackageId.parse(options.packId);
  if (!parsedPackId.ok) throw parsedPackId.error;
  const rootGuid = AssetGuid.format(AssetGuid.derive(parsedPackId.value, 'plugin/scene'));

  const root = await mkdtemp(resolve(tmpdir(), options.prefix));
  tempDirs.push(root);
  await mkdir(resolve(root, 'assets'), { recursive: true });
  await linkEnginePackage(root);
  await Promise.all([
    writeFile(
      resolve(root, 'forge.json'),
      `${JSON.stringify({
        schemaVersion: '3.0.0',
        id: options.id,
        name: options.name,
        roots: { engine: rootGuid },
      })}\n`,
    ),
    writeFile(
      resolve(root, 'package.json'),
      `${JSON.stringify({ name: options.id, type: 'module' })}\n`,
    ),
    writeFile(resolve(root, 'main.ts'), 'export default () => undefined;\n'),
    writeFile(
      resolve(root, 'assets/plugins.pack.json'),
      `${JSON.stringify({
        schemaVersion: '3.0.0',
        packageId: options.packId,
        assets: {
          'plugin/scene': {
            kind: 'plugin',
            payload: { module: { specifier: '../scene-root.ts' } },
          },
        },
      })}\n`,
    ),
    writeFile(resolve(root, 'scene-root.ts'), options.sceneRootSource),
  ]);

  const built = await buildProject({ root });
  expect(built, JSON.stringify(built)).toMatchObject({ ok: true });
  return resolve(root, 'dist');
}

describe('Gate B: zero-tax modeling WASM bundle gate', () => {
  it('emits 0 B modeling WASM and 0 modeling loader references in templates/empty dist', {
    timeout: 300_000,
  }, async () => {
    const templateRoot = resolve(import.meta.dirname, '../../../../../templates/empty');
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-modeling-zero-tax-empty-'));
    tempDirs.push(root);
    await cp(templateRoot, root, { recursive: true, filter: shouldCopyTemplateEntry });
    await linkEnginePackage(root);

    const built = await buildProject({ root });
    expect(built, JSON.stringify(built)).toMatchObject({ ok: true });

    const distDir = resolve(root, 'dist');
    const audit = await auditZeroModelingWasm(distDir);
    expect(audit.distFileCount).toBeGreaterThan(0);
    expect(audit.wasmFiles).toEqual([]);
    expect(audit.jsRefs).toEqual([]);
  });

  it('cooks a legacy /edit .pack.ts modeling asset to binary MeshAsset with 0 B runtime modeling WASM', {
    timeout: 300_000,
  }, async () => {
    await buildAndVerifyZeroTaxPack({
      prefix: 'forgeax-modeling-zero-tax-pack-',
      packId: PACK_ID,
      meshKey: 'mesh/prop',
      packSource: `import { model, sel } from '@forgeax/engine/modeling/edit';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('${PACK_ID}'),
  build: () => {
    const m = model();
    m.box({ size: [1.0, 0.5, 0.6], tag: 'body' });
    m.bevel(sel.facing('+y').boundary(), { width: 0.04, segments: 2 });
    m.uv.project({ mode: 'box', scale: 1 });
    return m.finish({ key: 'prop' });
  },
});
`,
    });
  });

  it('cooks a composable Solid .pack.ts modeling asset to binary MeshAsset with 0 B runtime modeling WASM', {
    timeout: 300_000,
  }, async () => {
    await buildAndVerifyZeroTaxPack({
      prefix: 'forgeax-modeling-zero-tax-solid-pack-',
      packId: SOLID_PACK_ID,
      meshKey: 'mesh/solid-prop',
      packSource: `import { modelingScope } from '@forgeax/engine/modeling';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('${SOLID_PACK_ID}'),
  build: () =>
    modelingScope((m) =>
      m
        .box([1.0, 0.5, 0.6], { material: 'alloy' })
        .bevel('top', { width: 0.04, segments: 2 })
        .unwrapUvs()
        .finish({ key: 'solid-prop' }),
    ),
});
`,
    });
  });

  it('cooks a foliage-only createRibbonGeometry .pack.ts asset with 0 B runtime modeling WASM and 0 loader refs', {
    timeout: 300_000,
  }, async () => {
    await buildAndVerifyZeroTaxPack({
      prefix: 'forgeax-modeling-zero-tax-foliage-pack-',
      packId: FOLIAGE_PACK_ID,
      meshKey: 'mesh/ribbon',
      packSource: `import { createRibbonGeometry } from '@forgeax/engine/modeling';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('${FOLIAGE_PACK_ID}'),
  build: () => {
    const built = createRibbonGeometry({
      length: 1.2,
      width: 0.18,
      droop: 0.6,
      uSegments: 2,
      vSegments: 4,
    });
    if (!built.ok) return built;
    return { ok: true, value: { 'mesh/ribbon': built.value } };
  },
});
`,
    });
  });

  it('emits 0 B modeling WASM and 0 loader references for runtime foliage-only createRibbonGeometry Vite build', {
    timeout: 300_000,
  }, async () => {
    const distDir = await buildPluginFixture({
      prefix: 'forgeax-modeling-foliage-only-vite-',
      id: 'foliage-only-modeling-vite',
      name: 'Foliage-Only Modeling Vite Gate',
      packId: FOLIAGE_RUNTIME_PACK_ID,
      sceneRootSource: `import { createRibbonGeometry } from '@forgeax/engine/modeling';

export default {
  name: 'foliage-only-modeling-vite-gate',
  apply() {
    const built = createRibbonGeometry({
      length: 1.2,
      width: 0.18,
      droop: 0.6,
      uSegments: 2,
      vSegments: 4,
    });
    if (!built.ok) throw built.error;
    return built.value;
  },
};
`,
    });

    const audit = await auditZeroModelingWasm(distDir);
    expect(audit.distFileCount).toBeGreaterThan(0);
    expect(audit.wasmFiles).toEqual([]);
    expect(audit.jsRefs).toEqual([]);
  });

  it('emits 0 B modeling WASM when a single .pack.ts mixes a runtime plugin export with build-time /edit modeling', {
    timeout: 300_000,
  }, async () => {
    const parsedPackId = PackageId.parse(MIXED_PLUGIN_MODELING_PACK_ID);
    if (!parsedPackId.ok) throw parsedPackId.error;
    const rootGuid = AssetGuid.format(AssetGuid.derive(parsedPackId.value, 'plugin/mixed'));
    const meshGuid = AssetGuid.format(AssetGuid.derive(parsedPackId.value, 'mesh/mixed-prop'));

    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-modeling-mixed-pack-'));
    tempDirs.push(root);
    await mkdir(resolve(root, 'assets'), { recursive: true });
    await linkEnginePackage(root);
    await writeFile(resolve(root, 'package.json'), '{"name":"mixed-pack","type":"module"}\n');
    await writeFile(
      resolve(root, 'forge.json'),
      `${JSON.stringify({
        schemaVersion: '3.0.0',
        id: 'mixed-pack',
        name: 'Mixed Plugin + Modeling Pack',
        roots: { engine: rootGuid },
      })}\n`,
    );
    await writeFile(
      resolve(root, 'assets/mixed.pack.ts'),
      `import { model, sel } from '@forgeax/engine/modeling/edit';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';
import type { Plugin } from '@forgeax/engine/plugin';
import { ok } from '@forgeax/engine/types';

const PACKAGE_ID = definePackageId('${MIXED_PLUGIN_MODELING_PACK_ID}');

function buildMixedProp() {
  const m = model();
  m.box({ size: [1.0, 0.5, 0.6], tag: 'body' });
  m.bevel(sel.facing('+y').boundary(), { width: 0.04, segments: 2 });
  m.uv.project({ mode: 'box', scale: 1 });
  return m.finish({ key: 'mixed-prop' });
}

export const mixedRuntimePlugin: Plugin.Object = {
  name: 'mixed-pack/runtime',
  apply() {},
};

export default definePack({
  schemaVersion: '2.0.0',
  plugins: true,
  packageId: PACKAGE_ID,
  build: () => {
    const built = buildMixedProp();
    if (!built.ok) return built;
    return ok({
      ...built.value,
      'plugin/mixed': {
        kind: 'plugin',
        module: { specifier: './mixed.pack.ts', export: 'mixedRuntimePlugin' },
      },
    });
  },
});
`,
    );

    const built = await buildProject({ root });
    expect(built, JSON.stringify(built)).toMatchObject({ ok: true });

    const distDir = resolve(root, 'dist');
    const fetchLocal = async (input: RequestInfo | URL) => {
      const path = new URL(String(input), 'https://zero-tax.invalid/').pathname;
      try {
        return new Response(await readFile(resolve(distDir, `.${path}`)));
      } catch {
        return new Response('missing', { status: 404 });
      }
    };
    const publication = openShaderManifestPublication(resolve(distDir, 'shaders/manifest.json'));
    let registry: Awaited<ReturnType<typeof createPublicationAssets>> | undefined;
    try {
      registry = await createPublicationAssets({ shaderManifestUrl: publication.url });
      registry.setCatalogSource(
        createCatalogSource({ url: 'https://zero-tax.invalid/pack-index.json', fetch: fetchLocal }),
        fetchLocal,
      );
      const loaded = await registry.load(meshGuid, 'mesh');
      expect(loaded, JSON.stringify(loaded)).toMatchObject({ ok: true });
      if (loaded.ok) registry.release(loaded.value).unwrap();
    } finally {
      registry?.dispose();
      publication.dispose();
    }

    const audit = await auditZeroModelingWasm(distDir);
    expect(audit.distFileCount).toBeGreaterThan(0);
    expect(audit.wasmFiles).toEqual([]);
    expect(audit.jsRefs).toEqual([]);
  });

  it('emits 0 B modeling WASM when foliage runtime coexists with a build-time modelingScope .pack.ts', {
    timeout: 300_000,
  }, async () => {
    const parsedPackId = PackageId.parse(FOLIAGE_PLUS_OFFLINE_PACK_ID);
    if (!parsedPackId.ok) throw parsedPackId.error;
    const rootGuid = AssetGuid.format(AssetGuid.derive(parsedPackId.value, 'plugin/foliage'));

    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-foliage-plus-offline-pack-'));
    tempDirs.push(root);
    await mkdir(resolve(root, 'assets'), { recursive: true });
    await linkEnginePackage(root);
    await writeFile(
      resolve(root, 'package.json'),
      '{"name":"foliage-plus-offline","type":"module"}\n',
    );
    await writeFile(
      resolve(root, 'forge.json'),
      `${JSON.stringify({
        schemaVersion: '3.0.0',
        id: 'foliage-plus-offline',
        name: 'Foliage Runtime + Offline Modeling Pack',
        roots: { engine: rootGuid },
      })}\n`,
    );
    await writeFile(
      resolve(root, 'assets/offline.pack.ts'),
      `import { modelingScope } from '@forgeax/engine/modeling';
import { definePack, definePackageId } from '@forgeax/engine/pack/source';

export default definePack({
  schemaVersion: '2.0.0',
  packageId: definePackageId('${SOLID_PACK_ID}'),
  build: () =>
    modelingScope((m) =>
      m
        .box([1.0, 0.5, 0.6], { material: 'alloy' })
        .bevel('top', { width: 0.04, segments: 2 })
        .unwrapUvs()
        .finish({ key: 'offline-prop' }),
    ),
});
`,
    );
    await writeFile(
      resolve(root, 'assets/plugins.pack.json'),
      `${JSON.stringify({
        schemaVersion: '3.0.0',
        packageId: FOLIAGE_PLUS_OFFLINE_PACK_ID,
        assets: {
          'plugin/foliage': {
            kind: 'plugin',
            payload: { module: { specifier: '../foliage-root.ts' } },
          },
        },
      })}\n`,
    );
    await writeFile(
      resolve(root, 'foliage-root.ts'),
      `import { createRibbonGeometry } from '@forgeax/engine/modeling';

export default {
  name: 'foliage-plus-offline/runtime',
  apply() {
    const built = createRibbonGeometry({
      length: 1.2,
      width: 0.18,
      droop: 0.6,
      uSegments: 2,
      vSegments: 4,
    });
    if (!built.ok) throw built.error;
    return built.value;
  },
};
`,
    );

    const built = await buildProject({ root });
    expect(built, JSON.stringify(built)).toMatchObject({ ok: true });

    const audit = await auditZeroModelingWasm(resolve(root, 'dist'));
    expect(audit.distFileCount).toBeGreaterThan(0);
    expect(audit.wasmFiles).toEqual([]);
    expect(audit.jsRefs).toEqual([]);
  });

  it('emits only the unified modeling_kernel*.wasm carrier and 0 core/poly/offline WASM in Vite production build', {
    timeout: 300_000,
  }, async () => {
    const distDir = await buildPluginFixture({
      prefix: 'forgeax-modeling-unified-vite-',
      id: 'unified-modeling-vite',
      name: 'Unified Modeling Vite Gate',
      packId: UNIFIED_PLUGIN_PACK_ID,
      sceneRootSource: `import { loadModeling, modelingScope } from '@forgeax/engine/modeling';

export default {
  name: 'unified-modeling-vite-gate',
  async apply() {
    await loadModeling();
    const built = modelingScope((m) =>
      m
        .box([1.0, 0.5, 0.6], { material: 'visor' })
        .bevel('top', { width: 0.04, segments: 2 })
        .unwrapUvs()
        .toMeshAsset({ key: 'probe' }),
    );
    if (!built.ok) throw built.error;
    return built.value;
  },
};
`,
    });

    const audit = await auditUnifiedModelingBuild(distDir);
    expect(audit.jsChunkCount).toBeGreaterThan(0);
    expect(audit.unifiedWasm.length).toBe(1);
    for (const artifact of audit.unifiedWasm) {
      expect(artifact.bytes, artifact.file).toBeGreaterThan(0);
      expect(artifact.gzipBytes, artifact.file).toBeGreaterThan(0);
      expect(artifact.gzipBytes, artifact.file).toBeLessThan(artifact.bytes);
      process.stdout.write(
        `[modeling-zero-tax] ${artifact.file}: ${artifact.bytes}B raw / ${artifact.gzipBytes}B gz\n`,
      );
    }
    expect(audit.otherWasmFiles).toEqual([]);
    expect(audit.otherTierJsRefs).toEqual([]);
  });
});
