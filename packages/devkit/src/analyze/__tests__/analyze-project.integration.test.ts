import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sortedFilePaths } from '../../filesystem-path.js';
import { buildProject } from '../../host.js';
import { analyzeProject } from '../index.js';
import { MODULARITY_MRI_SCHEMA_VERSION } from '../types.js';

const requireFromHere = createRequire(import.meta.url);

async function measureArtifactSizes(dir: string, predicate: (path: string) => boolean) {
  const paths = (await sortedFilePaths(dir)).filter(predicate);
  const entries = await Promise.all(
    paths.map(async (path) => [path, (await readFile(resolve(dir, path))).byteLength] as const),
  );
  return Object.fromEntries(entries);
}

describe('analyzeProject integration', () => {
  it('adds zero JS/WASM byte delta vs buildProject and emits a complete MRI report + offline HTML', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-analyze-integration-'));
    try {
      await mkdir(resolve(root, 'assets'), { recursive: true });
      await Promise.all([
        writeFile(
          resolve(root, 'forge.json'),
          `${JSON.stringify({
            id: 'analyze-smoke',
            name: 'Analyze Smoke',
            schemaVersion: '3.0.0',
            roots: {},
          })}\n`,
        ),
        writeFile(resolve(root, 'package.json'), '{"name":"analyze-smoke","type":"module"}\n'),
        writeFile(resolve(root, 'helper.ts'), 'export const helperValue = 42;\n'),
        writeFile(
          resolve(root, 'main.ts'),
          "import { helperValue } from './helper.js';\nexport default () => helperValue;\n",
        ),
      ]);

      const baselineDir = resolve(root, 'dist-baseline');
      const analyzeDir = resolve(root, 'dist-analyze');
      const htmlOut = resolve(root, 'mri-report.html');

      const baseline = await buildProject({ root, outDir: 'dist-baseline' });
      expect(baseline.ok).toBe(true);
      if (!baseline.ok) return;

      const analyzed = await analyzeProject({
        root,
        outDir: 'dist-analyze',
        html: 'mri-report.html',
      });
      expect(analyzed.ok).toBe(true);
      if (!analyzed.ok) return;

      const isCodeOrWasm = (path: string) => /\.(?:mjs|js|wasm)$/.test(path);
      const baselineSizes = await measureArtifactSizes(baselineDir, isCodeOrWasm);
      const analyzedSizes = await measureArtifactSizes(analyzeDir, isCodeOrWasm);
      expect(analyzedSizes).toEqual(baselineSizes);

      const report = analyzed.value;
      expect(report.schemaVersion).toBe(MODULARITY_MRI_SCHEMA_VERSION);
      expect(report.target).toBe('browser');
      expect(report.project.id).toBe('analyze-smoke');
      expect(report.summary.totalFiles).toBe(report.files.length);
      expect(report.summary.enginePackagesTotal).toBeGreaterThan(0);
      expect(report.packages.some((pkg) => pkg.kind === 'engine' && !pkg.used)).toBe(true);
      expect(report.packages.some((pkg) => pkg.used && pkg.pullChain !== undefined)).toBe(true);

      expect(report.architecture).toBeDefined();
      expect(report.architecture?.plugins.length).toBeGreaterThan(0);
      expect(report.architecture?.coverage.totalPackages).toBe(49);
      expect(report.architecture?.coverage.sideEffectsFalseCount).toBe(49);
      expect(report.architecture?.targetMatrix).toHaveLength(5);

      const schemaPath = resolve(
        import.meta.dirname,
        '../../../../../schemas/modularity-mri.schema.json',
      );
      const schema = JSON.parse(await readFile(schemaPath, 'utf8')) as Record<string, unknown>;
      const Ajv2020 = requireFromHere('ajv/dist/2020') as new (opts: {
        strict: boolean;
      }) => {
        compile: (s: Record<string, unknown>) => { (d: unknown): boolean; errors?: unknown };
      };
      const ajv = new Ajv2020({ strict: false });
      const validate = ajv.compile(schema);
      expect(validate(report), JSON.stringify(validate.errors)).toBe(true);

      expect(report.wasm.length).toBeGreaterThan(0);
      for (const wasmEntry of report.wasm) {
        expect(wasmEntry.sections.length).toBeGreaterThan(0);
        const sectionSum = wasmEntry.sections.reduce((sum, s) => sum + s.rawBytes, 0);
        expect(sectionSum + 8).toBe(wasmEntry.rawBytes);
        expect(wasmEntry.debugNameBytes).toBeGreaterThanOrEqual(0);
      }

      const html = await readFile(htmlOut, 'utf8');
      expect(html).toMatch(/^<!doctype html>/i);
      expect(html).toContain(MODULARITY_MRI_SCHEMA_VERSION);
      expect(html).not.toMatch(/<(?:script|link|img)[^>]+(?:src|href)=["']https?:\/\//i);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
