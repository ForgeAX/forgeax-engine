import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

describe('tool runtime public import boundary', () => {
  it('exports portable contracts without engine live-resource imports', () => {
    const entry = resolve(packageRoot, 'src/index.ts');
    const program = ts.createProgram([entry], {
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      noLib: true,
      types: [],
    });
    const checker = program.getTypeChecker();
    const file = program.getSourceFile(entry);
    const module = file && checker.getSymbolAtLocation(file);
    if (!module) throw new Error('Missing public Tool Runtime module');
    const names = checker.getExportsOfModule(module).map((symbol) => symbol.name);
    expect(names).toEqual(expect.arrayContaining(['PreviewArtifactManifest', 'ToolCleanupCensus']));
    for (const source of program.getSourceFiles()) {
      if (program.isSourceFileFromExternalLibrary(source)) continue;
      expect(source.text).not.toMatch(/from ['"]@forgeax\/engine-(render|ecs|rhi)/);
      expect(source.text).not.toMatch(/World|Renderer|HTMLCanvasElement|GPUDevice/);
    }
  });

  it('keeps public terminal values limited to serializable result and ArtifactRef data', async () => {
    const source = await readFile(resolve(packageRoot, 'src/types.ts'), 'utf8');

    expect(source).toContain('readonly artifacts: readonly ArtifactRef[]');
    expect(source).toContain('readonly cleanup?: ToolCleanupReport');
    expect(source).not.toMatch(/readonly (world|renderer|canvas|toolRun|liveHandle)\??:/i);
  });
});
