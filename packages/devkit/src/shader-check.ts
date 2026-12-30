import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import {
  collectMaterialSources,
  compileShader,
  materialShaderSourceRoots,
  reachableShaderImportIds,
} from '@forgeax/engine-shader-compiler';
import { sha256 } from '@forgeax/engine-types';
import { build as viteBuild } from 'vite';
import { createViteConfig } from './host.js';
import { commandError, readProjectFacts } from './project.js';
import type { CommandResult, ShaderCheckOptions } from './types.js';
import { completeCommand, failCommand } from './types.js';

export async function shaderCheckCommand(
  options: ShaderCheckOptions = {},
): Promise<CommandResult<unknown>> {
  const facts = await readProjectFacts(options.root);
  if (!facts.ok) return facts;
  const target = options.path === undefined ? undefined : resolve(facts.value.root, options.path);
  if (target !== undefined) {
    try {
      const source = await readFile(target, 'utf8');
      const engineRoots = materialShaderSourceRoots();
      const sources = await collectMaterialSources(
        [
          ...facts.value.assetRoots.map((root) => resolve(facts.value.root, root)),
          dirname(target),
          ...engineRoots,
        ],
        engineRoots,
      );
      const records = [...sources.engine, ...sources.project].filter(
        (record) => record.path !== target,
      );
      const imports = Object.fromEntries(records.map((record) => [record.moduleId, record.source]));
      const reachable = reachableShaderImportIds(source, imports);
      const dependencies = records.filter((record) => reachable.has(record.moduleId));
      for (const moduleId of reachable) {
        const matches = dependencies.filter((record) => record.moduleId === moduleId);
        if (matches.length > 1)
          return failCommand(
            'shader-module-id-duplicate',
            'one source per imported module identity',
            'Remove the duplicate source from the selected dependency closure.',
            { moduleId, paths: matches.map((record) => record.path) },
          );
      }
      const compiled = await compileShader(source, {
        id: target,
        imports: Object.fromEntries(dependencies.map((record) => [record.moduleId, record.source])),
      });
      if (!compiled.ok)
        return { ok: false, error: commandError(compiled.error, 'shader-check-failed') };
      return completeCommand({
        root: facts.value.root,
        path: target,
        scope: 'source',
        sourceDigest: `sha256:${sha256(source)}`,
        dependencies: dependencies.map((record) => record.path).sort(),
      });
    } catch (cause) {
      return { ok: false, error: commandError(cause, 'shader-check-failed') };
    }
  }
  const { checkProjectInlineWgsl } = await import('./inline-wgsl-check.js');
  const inlineWgsl = await checkProjectInlineWgsl(facts.value);
  if (inlineWgsl.failures.length > 0) {
    return failCommand(
      'project-inline-wgsl-invalid',
      'every inline surfaceWgsl and GpuTextures.bakePbr WGSL snippet to pass offline Naga validation',
      inlineWgsl.failures
        .slice(0, 3)
        .map((f) => `${f.file}:${f.line} (${f.kind}): ${f.hint}`)
        .join(' | '),
      {
        checked: inlineWgsl.checked,
        skippedDynamic: inlineWgsl.skippedDynamic,
        failures: inlineWgsl.failures,
      },
    );
  }
  const temporary = await mkdtemp(resolve(tmpdir(), 'forgeax-shader-check-'));
  const previous = process.cwd();
  try {
    process.chdir(facts.value.root);
    const config = await createViteConfig(facts.value, 'build');
    await viteBuild({
      ...config,
      build: {
        ...config.build,
        outDir: temporary,
        emptyOutDir: true,
        write: true,
      },
    });
    return {
      ok: true,
      value: {
        root: facts.value.root,
        path: null,
        scope: 'project',
        inlineWgsl: {
          checked: inlineWgsl.checked,
          skippedDynamic: inlineWgsl.skippedDynamic,
        },
      },
    };
  } catch (cause) {
    return { ok: false, error: commandError(cause, 'shader-check-failed') };
  } finally {
    process.chdir(previous);
    await rm(temporary, { recursive: true, force: true });
  }
}
