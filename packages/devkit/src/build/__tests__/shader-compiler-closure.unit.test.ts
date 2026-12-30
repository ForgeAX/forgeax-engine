import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { Plugin, Rollup } from 'vite';
import { describe, expect, it } from 'vitest';
import {
  baseEngineContentCompilerGuids,
  type ExecutionWorkerShaderClosure,
  executionWorkerEntries,
} from '../execution-workers.js';

async function withProject(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(resolve(tmpdir(), 'forgeax-shader-compiler-closure-'));
  try {
    await mkdir(resolve(root, 'assets'), { recursive: true });
    await writeFile(
      resolve(root, 'forge.json'),
      JSON.stringify({ id: 'fixture', assetLibraries: ['@forgeax/engine/content'], roots: {} }),
    );
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function resolveShaderProgram(
  projectRoot: string,
  specifier = '@forgeax/engine-shader-compiler/program',
  closure?: ExecutionWorkerShaderClosure,
  importerRel = 'assets/entry.ts',
  runtimeImports: readonly string[] = [],
): Promise<{ readonly resolved: unknown; readonly emittedFiles: readonly string[] }> {
  const realProgram = resolve(projectRoot, 'real-program.mjs');
  await writeFile(realProgram, 'export {};\n');
  const emittedFiles: string[] = [];
  const plugin = executionWorkerEntries(
    runtimeImports,
    'browser',
    projectRoot,
    {},
    undefined,
    closure,
  ) as Plugin;
  const configHook = plugin.config;
  if (typeof configHook === 'function') {
    await configHook.call(
      {} as never,
      { root: projectRoot },
      { command: 'build', mode: 'production' },
    );
  }
  const configResolvedHook = plugin.configResolved;
  if (typeof configResolvedHook === 'function') {
    await configResolvedHook.call(
      {} as never,
      {
        base: '/',
        root: projectRoot,
        command: 'build',
        server: { fs: { allow: [] } },
      } as never,
    );
  }
  const resolveIdHook = plugin.resolveId;
  if (typeof resolveIdHook !== 'function') throw new Error('expected resolveId hook');
  const context = {
    resolve: async () => ({ id: realProgram, external: false }),
    emitFile: (file: { readonly id?: string }) => {
      emittedFiles.push(file.id ?? 'unknown');
      return 'shader-compiler-ref';
    },
    error: (msg: string) => {
      throw new Error(msg);
    },
  } as unknown as Rollup.PluginContext;
  const resolved = await resolveIdHook.call(context, specifier, resolve(projectRoot, importerRel), {
    isEntry: false,
  });
  return { resolved, emittedFiles };
}

describe('executionWorkerEntries shader compiler stubbing & host facade narrowing', () => {
  it('stubs @forgeax/engine-shader-compiler/program for an empty source project', async () => {
    await withProject(async (root) => {
      await writeFile(
        resolve(root, 'package.json'),
        JSON.stringify({ name: 'empty-fixture', type: 'module' }),
      );
      await writeFile(
        resolve(root, 'assets/world.scene.pack.json'),
        JSON.stringify({ assets: { 'world/empty': { kind: 'scene', payload: { entities: {} } } } }),
      );
      await mkdir(resolve(root, 'assets/__tests__'), { recursive: true });
      await writeFile(
        resolve(root, 'assets/__tests__/empty.test.ts'),
        `expect(manifest.assetLibraries).toEqual(['@forgeax/engine/content']);\n`,
      );
      expect((await resolveShaderProgram(root)).resolved).toBe(
        '\0forgeax:disabled-shader-compiler',
      );
    });
  });

  it('stubs compiler for a provably material-free MeshRenderer scene with empty materials', async () => {
    await withProject(async (root) => {
      await writeFile(
        resolve(root, 'package.json'),
        JSON.stringify({ name: 'minimal-3d-fixture', type: 'module' }),
      );
      await writeFile(
        resolve(root, 'assets/scene.pack.ts'),
        `export const cube = { MeshFilter: { assetHandle: 'custom-mesh' }, MeshRenderer: { materials: [] } };\n`,
      );
      const { resolved } = await resolveShaderProgram(
        root,
        '@forgeax/engine-shader-compiler/program',
        {
          shaderPublication: 'source',
          runtimePacks: false,
          vfx: false,
          hasSourceMaterialAssets: false,
          externalLibraryGuids: baseEngineContentCompilerGuids(),
        },
      );
      expect(resolved).toBe('\0forgeax:disabled-shader-compiler');
    });
  });

  it('keeps compiler when MeshRenderer has non-empty materials, EngineContent mesh/material GUIDs, .wgsl, vfx, or runtimePacks', async () => {
    const baseGuids = baseEngineContentCompilerGuids();
    const [firstContentGuid] = [...baseGuids];
    const positiveCases: Array<
      readonly [string, Record<string, string>, ExecutionWorkerShaderClosure]
    > = [
      [
        'non-empty MeshRenderer.materials',
        {
          'assets/scene.pack.ts': `export const cube = { MeshRenderer: { materials: [matGuid] } };\n`,
        },
        { shaderPublication: 'source', externalLibraryGuids: baseGuids },
      ],
      [
        'raw EngineContent mesh/material GUID alongside empty MeshRenderer',
        {
          'assets/scene.pack.ts': `export const cube = { MeshFilter: { assetHandle: '${firstContentGuid}' }, MeshRenderer: { materials: [] } };\n`,
        },
        { shaderPublication: 'source', externalLibraryGuids: baseGuids },
      ],
      [
        'EngineContent symbol import',
        {
          'assets/scene.pack.ts': `import { EngineContent } from '@forgeax/engine/content'; export const m = EngineContent.meshes.cube;\n`,
        },
        { shaderPublication: 'source', externalLibraryGuids: baseGuids },
      ],
      [
        'custom .wgsl source file',
        {
          'assets/custom.wgsl': `@fragment fn fs_main() -> @location(0) vec4<f32> { return vec4<f32>(1.0); }\n`,
        },
        { shaderPublication: 'source', externalLibraryGuids: baseGuids },
      ],
      [
        'vfx enabled in closure',
        { 'assets/scene.pack.ts': `export const cube = { MeshRenderer: { materials: [] } };\n` },
        { shaderPublication: 'source', vfx: true, externalLibraryGuids: baseGuids },
      ],
      [
        'runtimePacks enabled in closure',
        { 'assets/scene.pack.ts': `export const cube = { MeshRenderer: { materials: [] } };\n` },
        { shaderPublication: 'source', runtimePacks: true, externalLibraryGuids: baseGuids },
      ],
      [
        'conservative keep when externalLibraryGuids is omitted',
        { 'assets/scene.pack.ts': `export const cube = { MeshRenderer: { materials: [] } };\n` },
        { shaderPublication: 'source' },
      ],
    ];
    for (const [label, files, closure] of positiveCases) {
      await withProject(async (root) => {
        await writeFile(
          resolve(root, 'package.json'),
          JSON.stringify({ name: 'positive-fixture', type: 'module' }),
        );
        for (const [rel, content] of Object.entries(files)) {
          await writeFile(resolve(root, rel), content);
        }
        const { resolved } = await resolveShaderProgram(
          root,
          '@forgeax/engine-shader-compiler/program',
          closure,
        );
        expect(resolved, label).not.toBe('\0forgeax:disabled-shader-compiler');
      });
    }
  });

  it('keeps @forgeax/engine-shader-compiler/program for a source-publication project with Materials', async () => {
    await withProject(async (root) => {
      await writeFile(
        resolve(root, 'package.json'),
        JSON.stringify({ name: 'play-fixture', type: 'module' }),
      );
      await writeFile(
        resolve(root, 'assets/pack.ts'),
        `import { Materials } from '@forgeax/engine/render';\nexport const mat = Materials.unlit('#e0782c');\n`,
      );
      expect((await resolveShaderProgram(root)).resolved).not.toBe(
        '\0forgeax:disabled-shader-compiler',
      );
    });
  });

  it('stubs @forgeax/engine-shader-compiler/program for a compiled-publication project without explicit compiler imports', async () => {
    await withProject(async (root) => {
      await writeFile(
        resolve(root, 'package.json'),
        JSON.stringify({
          name: 'compiled-fixture',
          type: 'module',
          forgeax: { shaderPublication: 'compiled' },
        }),
      );
      await writeFile(
        resolve(root, 'assets/pack.ts'),
        `import { Materials } from '@forgeax/engine/render';\nexport const mat = Materials.unlit('#e0782c');\n`,
      );
      expect((await resolveShaderProgram(root)).resolved).toBe(
        '\0forgeax:disabled-shader-compiler',
      );
    });
  });

  it('stubs @forgeax/engine/shader-compiler/program when closure.shaderPublication is compiled', async () => {
    await withProject(async (root) => {
      await writeFile(
        resolve(root, 'package.json'),
        JSON.stringify({ name: 'facade-compiled-fixture', type: 'module' }),
      );
      await writeFile(
        resolve(root, 'assets/pack.ts'),
        `import { Materials } from '@forgeax/engine/render';\nexport const mat = Materials.unlit('#e0782c');\n`,
      );
      expect(
        (
          await resolveShaderProgram(root, '@forgeax/engine/shader-compiler/program', {
            shaderPublication: 'compiled',
          })
        ).resolved,
      ).toBe('\0forgeax:disabled-shader-compiler');
    });
  });

  it('skips emitting a strict facade for host-only @forgeax/engine/shader imports unless declared in runtimeImports', async () => {
    await withProject(async (root) => {
      await writeFile(
        resolve(root, 'package.json'),
        JSON.stringify({ name: 'host-shader-fixture', type: 'module' }),
      );
      const hostOnly = await resolveShaderProgram(
        root,
        '@forgeax/engine/shader',
        { runtimePacks: true },
        'main.ts',
        ['@forgeax/engine/geometry'],
      );
      expect(hostOnly.emittedFiles).toEqual([]);

      const runtimeDeclared = await resolveShaderProgram(
        root,
        '@forgeax/engine/shader',
        { runtimePacks: true },
        'main.ts',
        ['@forgeax/engine/shader'],
      );
      expect(runtimeDeclared.emittedFiles).toHaveLength(1);
    });
  });

  it('stubs @forgeax/engine-water from @forgeax/engine-import when closure.water is false and keeps it when true', async () => {
    await withProject(async (root) => {
      await mkdir(resolve(root, 'node_modules/@forgeax/engine-import/dist'), { recursive: true });
      await writeFile(
        resolve(root, 'node_modules/@forgeax/engine-import/package.json'),
        JSON.stringify({ name: '@forgeax/engine-import', type: 'module' }),
      );
      await writeFile(
        resolve(root, 'node_modules/@forgeax/engine-import/dist/browser.mjs'),
        'export {};\n',
      );
      const disabled = await resolveShaderProgram(
        root,
        '@forgeax/engine-water',
        { water: false },
        'node_modules/@forgeax/engine-import/dist/browser.mjs',
      );
      expect(disabled.resolved).toBe('\0forgeax:disabled-water-runtime-producer');

      const enabled = await resolveShaderProgram(
        root,
        '@forgeax/engine-water',
        { water: true },
        'node_modules/@forgeax/engine-import/dist/browser.mjs',
      );
      expect(enabled.resolved).not.toBe('\0forgeax:disabled-water-runtime-producer');
    });
  });

  it('stubs @forgeax/engine-rhi-debug from @forgeax/engine-app when closure.rhiDebug is false and keeps it when true', async () => {
    await withProject(async (root) => {
      await mkdir(resolve(root, 'node_modules/@forgeax/engine-app/dist'), { recursive: true });
      await writeFile(
        resolve(root, 'node_modules/@forgeax/engine-app/package.json'),
        JSON.stringify({ name: '@forgeax/engine-app', type: 'module' }),
      );
      await writeFile(
        resolve(root, 'node_modules/@forgeax/engine-app/dist/host-adapter.mjs'),
        'export {};\n',
      );
      const disabled = await resolveShaderProgram(
        root,
        '@forgeax/engine-rhi-debug',
        { rhiDebug: false },
        'node_modules/@forgeax/engine-app/dist/host-adapter.mjs',
      );
      expect(disabled.resolved).toBe('\0forgeax:disabled-rhi-debug');

      const enabled = await resolveShaderProgram(
        root,
        '@forgeax/engine-rhi-debug',
        { rhiDebug: true },
        'node_modules/@forgeax/engine-app/dist/host-adapter.mjs',
      );
      expect(enabled.resolved).not.toBe('\0forgeax:disabled-rhi-debug');
    });
  });
});
