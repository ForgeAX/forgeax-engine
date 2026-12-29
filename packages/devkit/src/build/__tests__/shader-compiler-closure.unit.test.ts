import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import type { Plugin, Rollup } from 'vite';
import { describe, expect, it } from 'vitest';
import { executionWorkerEntries } from '../execution-workers.js';

async function withProject(run: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(resolve(tmpdir(), 'forgeax-shader-compiler-closure-'));
  try {
    await mkdir(resolve(root, 'assets'), { recursive: true });
    await writeFile(resolve(root, 'forge.json'), JSON.stringify({ id: 'fixture', roots: {} }));
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function resolveShaderProgram(
  projectRoot: string,
  specifier = '@forgeax/engine-shader-compiler/program',
  closure?: { readonly shaderPublication?: 'compiled' | 'source' },
): Promise<unknown> {
  const realProgram = resolve(projectRoot, 'real-program.mjs');
  await writeFile(realProgram, 'export {};\n');
  const plugin = executionWorkerEntries(
    [],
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
    emitFile: () => 'shader-compiler-ref',
    error: (msg: string) => {
      throw new Error(msg);
    },
  } as unknown as Rollup.PluginContext;
  return resolveIdHook.call(context, specifier, resolve(projectRoot, 'assets/entry.ts'), {
    isEntry: false,
  });
}

describe('executionWorkerEntries shader compiler stubbing', () => {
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
      expect(await resolveShaderProgram(root)).toBe('\0forgeax:disabled-shader-compiler');
    });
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
      expect(await resolveShaderProgram(root)).not.toBe('\0forgeax:disabled-shader-compiler');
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
      expect(await resolveShaderProgram(root)).toBe('\0forgeax:disabled-shader-compiler');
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
        await resolveShaderProgram(root, '@forgeax/engine/shader-compiler/program', {
          shaderPublication: 'compiled',
        }),
      ).toBe('\0forgeax:disabled-shader-compiler');
    });
  });
});
