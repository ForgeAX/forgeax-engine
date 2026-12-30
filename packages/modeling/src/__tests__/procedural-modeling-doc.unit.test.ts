import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateMeshPayload } from '@forgeax/engine-geometry';
import {
  getModelingKernelWasm,
  initModelingKernelWasmSync,
  modelingKernelWasmUrl,
} from '@forgeax/modeling-kernel/wasm';
import { afterEach, describe, expect, it } from 'vitest';
import { loadModeling, modelingScope } from '../composable/index';

const require = createRequire(import.meta.url);
const ts = require('typescript') as typeof import('typescript');

const DOC_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../../features/procedural-modeling.md',
);
const PACKAGE_SRC_INDEX = resolve(dirname(fileURLToPath(import.meta.url)), '../index.ts');
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

const wasmBytes = readFileSync(modelingKernelWasmUrl());

function ensureWasm(): void {
  if (getModelingKernelWasm() === undefined) {
    initModelingKernelWasmSync(wasmBytes);
  }
}

function liveSolids(): number {
  const wasm = getModelingKernelWasm();
  return wasm === undefined ? 0 : wasm.mk_solid_live_count();
}

function extractTsSnippets(markdown: string): string[] {
  const blocks: string[] = [];
  for (const match of markdown.matchAll(/^```ts\s*\n([\s\S]*?)^```/gm)) {
    const code = match[1]?.trim();
    if (code) blocks.push(code);
  }
  return blocks;
}

function typecheckCombinedSnippets(source: string): string[] {
  const virtualFile = resolve(REPO_ROOT, 'packages/modeling/src/__tests__/__doc-snippet__.ts');
  const options: import('typescript').CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    strict: true,
    noUncheckedIndexedAccess: true,
    exactOptionalPropertyTypes: true,
    skipLibCheck: true,
    noEmit: true,
    types: [],
  };
  const host = ts.createCompilerHost(options);
  const originalGetSourceFile = host.getSourceFile.bind(host);
  const originalFileExists = host.fileExists.bind(host);
  const originalReadFile = host.readFile.bind(host);
  const sourceOverrides = new Map<string, string>([
    ['@forgeax/engine/modeling', PACKAGE_SRC_INDEX],
    ['@forgeax/engine-types', resolve(REPO_ROOT, 'packages/types/src/index.ts')],
    ['@forgeax/engine-pack/guid', resolve(REPO_ROOT, 'packages/pack/src/guid.ts')],
    [
      '@forgeax/modeling-kernel/geometry',
      resolve(REPO_ROOT, 'packages/modeling-kernel/src/geometry.ts'),
    ],
    ['@forgeax/modeling-kernel/wasm', resolve(REPO_ROOT, 'packages/modeling-kernel/src/wasm.ts')],
    [
      '@forgeax/modeling-kernel/wasm/auto',
      resolve(REPO_ROOT, 'packages/modeling-kernel/src/wasm-auto.ts'),
    ],
  ]);
  host.fileExists = (fileName) =>
    resolve(fileName) === virtualFile ? true : originalFileExists(fileName);
  host.readFile = (fileName) =>
    resolve(fileName) === virtualFile ? source : originalReadFile(fileName);
  host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
    if (resolve(fileName) === virtualFile) {
      return ts.createSourceFile(fileName, source, languageVersion, true, ts.ScriptKind.TS);
    }
    return originalGetSourceFile(fileName, languageVersion, onError, shouldCreate);
  };
  host.resolveModuleNameLiterals = (literals, containing) =>
    literals.map((literal) => {
      const mapped = sourceOverrides.get(literal.text);
      if (mapped !== undefined) {
        return { resolvedModule: { resolvedFileName: mapped, extension: ts.Extension.Ts } };
      }
      return ts.resolveModuleName(literal.text, containing, options, host);
    });

  const program = ts.createProgram([virtualFile], options, host);
  const targetFile = program.getSourceFile(virtualFile);
  if (targetFile === undefined) return ['failed to load virtual doc snippet source file'];
  const diagnostics = ts.getPreEmitDiagnostics(program, targetFile);
  return diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

describe('procedural-modeling.md executable doc snippets', () => {
  afterEach(() => {
    expect(liveSolids()).toBe(0);
  });

  it('compiles and executes both TypeScript snippets cleanly against real unified modeling_kernel.wasm', async () => {
    ensureWasm();
    const markdown = readFileSync(DOC_PATH, 'utf8');
    const snippets = extractTsSnippets(markdown);
    expect(snippets).toHaveLength(2);

    const [crateSnippet, shroudSnippet] = snippets as [string, string];
    // Strict TypeScript compile check against the public `@forgeax/engine/modeling` facade source.
    const combinedSource = `${crateSnippet}\n${shroudSnippet}\nvoid mesh;\nvoid out;\n`;
    expect(typecheckCombinedSnippets(combinedSource)).toEqual([]);

    // Transpile and execute both snippets verbatim (stripping only the static import line).
    const runnableBody = [
      crateSnippet.replace(/^import\s+\{[^}]+\}\s+from\s+'@forgeax\/engine\/modeling';\s*$/m, ''),
      shroudSnippet,
      'return { mesh, out };',
    ].join('\n');
    const transpiled = ts.transpileModule(runnableBody, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;

    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor as new (
      ...args: string[]
    ) => (
      loadModelingFn: typeof loadModeling,
      modelingScopeFn: typeof modelingScope,
    ) => Promise<{
      mesh: import('@forgeax/engine-types').MeshAsset;
      out: Readonly<
        Record<
          string,
          import('@forgeax/engine-types').MeshAsset | import('@forgeax/engine-types').MaterialAsset
        >
      >;
    }>;

    const result = await new AsyncFunction('loadModeling', 'modelingScope', transpiled)(
      loadModeling,
      modelingScope,
    );

    // Snippet 1: beveled crate MeshAsset
    expect(result.mesh.kind).toBe('mesh');
    expect(result.mesh.attributeStorage).toBe('interleaved');
    expect(result.mesh.vertices.byteLength).toBeGreaterThan(0);
    expect(result.mesh.indices?.length ?? 0).toBeGreaterThan(0);
    expect(result.mesh.materialSlots).toEqual([{ slotName: 'Default' }]);
    expect(validateMeshPayload(result.mesh)).toBeNull();

    // Snippet 2: Curved Sensor Shroud Pack output (watertight check runs inside snippet)
    const shroud = result.out['mesh/shroud'];
    expect(shroud?.kind).toBe('mesh');
    if (shroud?.kind === 'mesh') {
      expect(shroud.attributeStorage).toBe('interleaved');
      expect(shroud.vertices.byteLength).toBeGreaterThan(0);
      expect(shroud.indices?.length ?? 0).toBeGreaterThan(0);
      const slotNames = shroud.materialSlots.map((s) => s.slotName);
      expect(slotNames).toEqual(expect.arrayContaining(['alloy', 'glass', 'steel', 'trim']));
      expect(slotNames).not.toContain('Default');
      expect(validateMeshPayload(shroud)).toBeNull();
    }
  });
});
