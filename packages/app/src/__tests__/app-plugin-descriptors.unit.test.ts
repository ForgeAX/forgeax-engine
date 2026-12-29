import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ASSETS_RUNTIME_KERNEL_PLUGIN_ID,
  assetsRuntimeKernelPlugin,
} from '@forgeax/engine-assets-runtime';
import { World, worldPlugin } from '@forgeax/engine-ecs';
import { Context, readPluginDescriptor } from '@forgeax/engine-plugin/core';
import { RUNTIME_KERNEL_PLUGIN_ID, runtimeKernelPlugin } from '@forgeax/engine-runtime';
import { sceneHierarchyPlugin, scenePlugin } from '@forgeax/engine-scene';
import { describe, expect, it, vi } from 'vitest';
import {
  BROWSER_APP_KERNEL_PLUGIN_ID,
  browserAppKernelPlugin,
  WORKER_EXECUTION_PLUGIN_ID,
  workerExecutionPlugin,
} from '../browser';
import { createGameSaves, defineGameSaveFormat } from '../game-saves';
import type { LevelService } from '../levels/level-service';
import { LEVEL_SERVICE_PLUGIN_ID, levelServicePlugin } from '../levels-entry';
import { GAME_SAVES_PLUGIN_ID, gameSavesPlugin } from '../saves-entry';
import { WORLD_STREAMING_PLUGIN_ID, worldStreamingPlugin } from '../streaming-entry';
import { TOOL_PREVIEW_PLUGIN_ID, toolPreviewPlugin } from '../tool-preview-entry';
import type { EngineWorkspaceProvider } from '../workspace';
import {
  engineWorkspaceTargetToolsPlugin,
  WORKSPACE_PLUGIN_ID,
  workspaceMeshDisplayPlugin,
  workspacePlugin,
} from '../workspace-entry';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const distDir = join(appRoot, 'dist');

function collectStaticClosure(entryFile: string): {
  readonly files: readonly string[];
  readonly externals: readonly string[];
  readonly contents: ReadonlyMap<string, string>;
} {
  const seen = new Set<string>();
  const externals = new Set<string>();
  const contents = new Map<string, string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    const full = join(distDir, file);
    if (!existsSync(full)) return;
    seen.add(file);
    const text = readFileSync(full, 'utf8');
    contents.set(file, text);
    for (const match of text.matchAll(
      /^(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["'];?\s*$/gm,
    )) {
      const spec = match[1];
      if (!spec) continue;
      if (spec.startsWith('./')) visit(spec.slice(2));
      else externals.add(spec);
    }
  };
  visit(entryFile);
  return {
    files: [...seen].sort(),
    externals: [...externals].sort(),
    contents,
  };
}

function findEntryChunk(prefix: string): string {
  const match = readdirSync(distDir).find(
    (name) => name.startsWith(prefix) && name.endsWith('.mjs'),
  );
  if (match === undefined)
    throw new Error(`Missing built chunk starting with ${prefix} in ${distDir}`);
  return match;
}

describe('app plugin descriptors and thin-kernel isolation', () => {
  it('attaches frozen PluginDescriptors to every app kernel and optional subsystem plugin', () => {
    const levelDescriptor = readPluginDescriptor(levelServicePlugin);
    expect(levelDescriptor).toMatchObject({
      id: LEVEL_SERVICE_PLUGIN_ID,
      realm: 'world',
      tier: 'domain',
      origin: 'engine',
    });
    expect(Object.isFrozen(levelDescriptor)).toBe(true);
    expect(readPluginDescriptor(levelServicePlugin({} as LevelService))).toEqual(levelDescriptor);

    const streamingDescriptor = readPluginDescriptor(worldStreamingPlugin);
    expect(streamingDescriptor).toMatchObject({
      id: WORLD_STREAMING_PLUGIN_ID,
      realm: 'world',
      tier: 'domain',
      dependsOn: ['forgeax.app.levels'],
      origin: 'engine',
    });
    expect(
      readPluginDescriptor(worldStreamingPlugin({ world: '00000000-0000-0000-0000-000000000000' })),
    ).toEqual(streamingDescriptor);

    const saves = createGameSaves({
      read: async () => null,
      write: async () => undefined,
    });
    const savesDescriptor = readPluginDescriptor(gameSavesPlugin);
    expect(savesDescriptor).toMatchObject({
      id: GAME_SAVES_PLUGIN_ID,
      realm: 'host',
      tier: 'domain',
      origin: 'engine',
    });
    expect(readPluginDescriptor(gameSavesPlugin(saves))).toEqual(savesDescriptor);

    const previewDescriptor = readPluginDescriptor(toolPreviewPlugin);
    expect(previewDescriptor).toMatchObject({
      id: TOOL_PREVIEW_PLUGIN_ID,
      realm: 'host',
      tier: 'domain',
      capabilities: ['webgpu'],
      origin: 'engine',
    });
    expect(readPluginDescriptor(toolPreviewPlugin())).toEqual(previewDescriptor);

    const workspaceDescriptor = readPluginDescriptor(workspacePlugin);
    expect(workspaceDescriptor).toMatchObject({
      id: WORKSPACE_PLUGIN_ID,
      realm: 'host',
      tier: 'domain',
      origin: 'engine',
    });
    expect(
      readPluginDescriptor(
        workspacePlugin({
          openProject: async () => {
            throw new Error('unused');
          },
          closeProject: async () => undefined,
          listAssets: async () => [],
          openPreview: async () => {
            throw new Error('unused');
          },
        } as unknown as EngineWorkspaceProvider),
      ),
    ).toEqual(workspaceDescriptor);

    expect(readPluginDescriptor(workspaceMeshDisplayPlugin)).toMatchObject({
      id: 'forgeax.app.workspace.mesh-display',
      realm: 'host',
      tier: 'domain',
      origin: 'engine',
    });
    expect(readPluginDescriptor(engineWorkspaceTargetToolsPlugin)).toMatchObject({
      id: 'forgeax.app.workspace.target-tools',
      realm: 'host',
      tier: 'domain',
      origin: 'engine',
    });

    const browserKernelDescriptor = readPluginDescriptor(browserAppKernelPlugin);
    expect(browserKernelDescriptor).toMatchObject({
      id: BROWSER_APP_KERNEL_PLUGIN_ID,
      realm: 'host',
      tier: 'kernel',
      capabilities: ['dom'],
      origin: 'engine',
    });
    expect(readPluginDescriptor(browserAppKernelPlugin())).toEqual(browserKernelDescriptor);

    const workerDescriptor = readPluginDescriptor(workerExecutionPlugin);
    expect(workerDescriptor).toMatchObject({
      id: WORKER_EXECUTION_PLUGIN_ID,
      realm: 'host',
      tier: 'kernel',
      capabilities: ['workers'],
      origin: 'engine',
    });
    expect(readPluginDescriptor(workerExecutionPlugin())).toEqual(workerDescriptor);

    expect(readPluginDescriptor(worldPlugin(new World()))).toMatchObject({
      id: 'forgeax.ecs.world',
      realm: 'world',
      tier: 'kernel',
      origin: 'engine',
    });
    expect(readPluginDescriptor(scenePlugin())).toMatchObject({
      id: 'forgeax.scene',
      realm: 'world',
      tier: 'kernel',
      origin: 'engine',
    });
    expect(readPluginDescriptor(sceneHierarchyPlugin())).toMatchObject({
      id: 'forgeax.scene.hierarchy',
      realm: 'world',
      tier: 'kernel',
      origin: 'engine',
    });
    expect(readPluginDescriptor(runtimeKernelPlugin)).toMatchObject({
      id: RUNTIME_KERNEL_PLUGIN_ID,
      realm: 'shared',
      tier: 'kernel',
      origin: 'engine',
    });
    expect(readPluginDescriptor(runtimeKernelPlugin())).toMatchObject({
      id: RUNTIME_KERNEL_PLUGIN_ID,
      tier: 'kernel',
    });
    expect(readPluginDescriptor(assetsRuntimeKernelPlugin)).toMatchObject({
      id: ASSETS_RUNTIME_KERNEL_PLUGIN_ID,
      realm: 'shared',
      tier: 'kernel',
      origin: 'engine',
    });
    expect(readPluginDescriptor(assetsRuntimeKernelPlugin())).toMatchObject({
      id: ASSETS_RUNTIME_KERNEL_PLUGIN_ID,
      tier: 'kernel',
    });
  });

  it('provides services and disposes owned resources through Cordis Fiber effects', async () => {
    const slots = new Map<string, string>();
    const saves = createGameSaves({
      read: async (slot) => slots.get(slot) ?? null,
      write: async (slot, bytes) => {
        slots.set(slot, bytes);
      },
    });
    const format = defineGameSaveFormat<{
      readonly stage: string;
      readonly flags: readonly string[];
      readonly mode: 'normal' | 'hard';
    }>({
      version: 1,
      schema: {
        type: 'object',
        required: ['stage', 'flags', 'mode'],
        additionalProperties: false,
        properties: {
          stage: { type: 'string', minLength: 1 },
          flags: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true },
          mode: { enum: ['normal', 'hard'] },
        },
      },
    });

    const ctx = new Context();
    const savesFiber = await ctx.plugin(gameSavesPlugin(saves));
    const providedSaves = savesFiber.ctx.get('gameSaves');
    expect(providedSaves).toBe(saves);
    expect(
      (await format.write(saves, 'slot-1', { stage: 'intro', flags: ['a'], mode: 'normal' })).ok,
    ).toBe(true);
    expect(
      await format.write(saves, 'slot-2', { stage: 'intro', flags: ['a', 'a'], mode: 'normal' }),
    ).toMatchObject({
      ok: false,
      error: { code: 'invalid-save', reason: '$.flags[1]: must be unique' },
    });

    const previewFiber = await ctx.plugin(toolPreviewPlugin());
    expect(typeof previewFiber.ctx.get('toolPreview')?.createRecipe).toBe('function');

    const closeProject = vi.fn(async () => undefined);
    const provider = {
      openProject: async () => {
        throw new Error('unused');
      },
      closeProject,
      listAssets: async () => [],
      openPreview: async () => {
        throw new Error('unused');
      },
    } as unknown as EngineWorkspaceProvider;
    const workspaceFiber = await ctx.plugin(workspacePlugin(provider));
    expect(typeof workspaceFiber.ctx.get('engineWorkspace')?.dispose).toBe('function');

    await ctx.fiber.dispose();
  });

  it('removes @forgeax/engine-tool-runtime from game-saves source and keeps optional subsystems out of thin runtime dist closures', () => {
    const savesSource = readFileSync(join(appRoot, 'src', 'game-saves.ts'), 'utf8');
    expect(savesSource).not.toContain('@forgeax/engine-tool-runtime');

    const browser = collectStaticClosure('browser.mjs');
    const browserLocal = collectStaticClosure(findEntryChunk('browser-local-'));
    const engineWorker = collectStaticClosure(findEntryChunk('engine-worker-runtime-'));
    const renderWorker = collectStaticClosure(findEntryChunk('render-worker-runtime-'));

    for (const [label, graph] of [
      ['browser.mjs', browser],
      ['browser-local', browserLocal],
      ['engine-worker-runtime', engineWorker],
      ['render-worker-runtime', renderWorker],
    ] as const) {
      expect(graph.externals, `${label} must not import tool-runtime`).not.toContain(
        '@forgeax/engine-tool-runtime',
      );
      for (const file of graph.files) {
        expect(file, `${label} must not statically import optional entry ${file}`).not.toMatch(
          /^(?:levels|streaming|saves|tool-preview|workspace)-entry\.mjs$/,
        );
      }
      for (const [file, text] of graph.contents) {
        expect(text, `${label} -> ${file} must not pull tool-runtime`).not.toContain(
          '@forgeax/engine-tool-runtime',
        );
        expect(text, `${label} -> ${file} must not define tool-preview`).not.toMatch(
          /function createToolPreviewHost\b/,
        );
        expect(text, `${label} -> ${file} must not define workspace runtime`).not.toMatch(
          /function createEngineWorkspaceRuntime\b/,
        );
        expect(text, `${label} -> ${file} must not define world streaming`).not.toMatch(
          /function createWorldStreaming\b/,
        );
        expect(text, `${label} -> ${file} must not define AppLevelOwner`).not.toMatch(
          /class AppLevelOwner\b/,
        );
        expect(text, `${label} -> ${file} must not define levelServicePlugin`).not.toMatch(
          /function makeLevelServicePlugin\b/,
        );
      }
    }
  });
});
