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
const CORE_MODELING_WASM_ASSET = /^assets\/modeling_kernel_core(?:-[^/]+)?\.wasm$/i;
const CORE_MODELING_WASM_ANY = /^assets\/modeling_kernel_core(?:-[^/]+)?\.wasm(?:\.gz)?$/i;
const MODELING_RUNTIME_JS_REF =
  /modeling_kernel(?:_[a-z0-9]+)?(?:-[^/"'`\s)]+)?\.wasm|@forgeax\/modeling-kernel\/wasm|\bloadModelingKernel(?:Poly|Solid)?\b|\bloadModeling\b/;
const FULL_OR_POLY_WASM_JS_REF =
  /modeling_kernel(?:-[^/"'`\s)]+)?\.wasm|modeling_kernel_(?:poly|offline|full)(?:-[^/"'`\s)]+)?\.wasm/i;
const CORE_WASM_MAX_GZIP_BYTES = 500_000;
const PACK_ID = '019fb7ce-4400-7000-8000-000000000001';
const CORE_ONLY_PLUGIN_PACK_ID = '019fb7ce-4400-7000-8000-000000000002';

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

async function auditCoreOnlyModelingBuild(distDir: string): Promise<{
  readonly coreWasm: Array<{
    readonly file: string;
    readonly bytes: number;
    readonly gzipBytes: number;
  }>;
  readonly nonCoreWasmFiles: string[];
  readonly fullOrPolyJsRefs: string[];
  readonly jsChunkCount: number;
}> {
  const files = await listFiles(distDir);
  const coreWasm: Array<{
    readonly file: string;
    readonly bytes: number;
    readonly gzipBytes: number;
  }> = [];
  const nonCoreWasmFiles: string[] = [];
  const fullOrPolyJsRefs: string[] = [];
  let jsChunkCount = 0;

  for (const file of files) {
    if (CORE_MODELING_WASM_ASSET.test(file)) {
      const bytes = await readFile(resolve(distDir, file));
      coreWasm.push({ file, bytes: bytes.byteLength, gzipBytes: gzipSync(bytes).byteLength });
    } else if (MODELING_WASM_FILE.test(file) && !CORE_MODELING_WASM_ANY.test(file)) {
      nonCoreWasmFiles.push(file);
    }
    if (!/\.[cm]?js$/.test(file)) continue;
    jsChunkCount += 1;
    const text = await readFile(resolve(distDir, file), 'utf8');
    const match = FULL_OR_POLY_WASM_JS_REF.exec(text);
    if (match !== null) {
      fullOrPolyJsRefs.push(`${file}: matched '${match[0]}'`);
    }
  }
  return { coreWasm, nonCoreWasmFiles, fullOrPolyJsRefs, jsChunkCount };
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

  it('cooks a .pack.ts modeling asset to binary MeshAsset with 0 B runtime modeling WASM', {
    timeout: 300_000,
  }, async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-modeling-zero-tax-pack-'));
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
    await writeFile(
      resolve(root, 'assets/prop.pack.ts'),
      `import { model, sel } from '@forgeax/engine/modeling/edit';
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
    );

    const built = await buildProject({ root });
    expect(built, JSON.stringify(built)).toMatchObject({ ok: true });

    const distDir = resolve(root, 'dist');
    const files = await listFiles(distDir);
    expect(files).toContain('pack-index.json');
    const parsedPackId = PackageId.parse(PACK_ID);
    if (!parsedPackId.ok) throw parsedPackId.error;
    const propGuid = AssetGuid.format(AssetGuid.derive(parsedPackId.value, 'mesh/prop'));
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
      const loaded = await registry.load(propGuid, 'mesh');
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
  });

  it('emits only lean modeling_kernel_core*.wasm (<= 500 KB gz) and 0 full/poly WASM in Vite production build', {
    timeout: 300_000,
  }, async () => {
    const parsedPackId = PackageId.parse(CORE_ONLY_PLUGIN_PACK_ID);
    if (!parsedPackId.ok) throw parsedPackId.error;
    const rootGuid = AssetGuid.format(AssetGuid.derive(parsedPackId.value, 'plugin/scene'));

    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-modeling-core-only-vite-'));
    tempDirs.push(root);
    await mkdir(resolve(root, 'assets'), { recursive: true });
    await linkEnginePackage(root);
    await Promise.all([
      writeFile(
        resolve(root, 'forge.json'),
        `${JSON.stringify({
          schemaVersion: '3.0.0',
          id: 'core-only-modeling-vite',
          name: 'Core-Only Modeling Vite Gate',
          roots: { engine: rootGuid },
        })}\n`,
      ),
      writeFile(
        resolve(root, 'package.json'),
        '{"name":"core-only-modeling-vite","type":"module"}\n',
      ),
      writeFile(resolve(root, 'main.ts'), 'export default () => undefined;\n'),
      writeFile(
        resolve(root, 'assets/plugins.pack.json'),
        `${JSON.stringify({
          schemaVersion: '3.0.0',
          packageId: CORE_ONLY_PLUGIN_PACK_ID,
          assets: {
            'plugin/scene': {
              kind: 'plugin',
              payload: { module: { specifier: '../scene-root.ts' } },
            },
          },
        })}\n`,
      ),
      writeFile(
        resolve(root, 'scene-root.ts'),
        `import { loadModeling, modelingScope } from '@forgeax/engine/modeling';

export default {
  name: 'core-only-modeling-vite-gate',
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
      ),
    ]);

    const built = await buildProject({ root });
    expect(built, JSON.stringify(built)).toMatchObject({ ok: true });

    const audit = await auditCoreOnlyModelingBuild(resolve(root, 'dist'));
    expect(audit.jsChunkCount).toBeGreaterThan(0);
    expect(audit.coreWasm.length).toBeGreaterThan(0);
    for (const artifact of audit.coreWasm) {
      expect(artifact.bytes, artifact.file).toBeGreaterThan(0);
      expect(artifact.gzipBytes, artifact.file).toBeLessThanOrEqual(CORE_WASM_MAX_GZIP_BYTES);
    }
    expect(audit.nonCoreWasmFiles).toEqual([]);
    expect(audit.fullOrPolyJsRefs).toEqual([]);
  });
});
