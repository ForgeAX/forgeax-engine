import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { executionWorkerEntries } from '../execution-workers.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('executionWorkerEntries optimizeDeps exclusion for @forgeax/modeling-kernel', () => {
  it('excludes @forgeax/modeling-kernel from Vite optimizeDeps with and without resolved @forgeax/engine', async () => {
    const plugin = executionWorkerEntries([]);
    const configHook = typeof plugin.config === 'function' ? plugin.config : plugin.config?.handler;
    expect(configHook).toBeTypeOf('function');
    if (!configHook) return;

    // Workspace root where @forgeax/engine resolves
    const workspaceRoot = resolve(import.meta.dirname, '../../../..');
    const withEngine = await configHook.call(
      {} as never,
      { root: workspaceRoot },
      { command: 'serve', mode: 'development' },
    );
    expect(withEngine?.optimizeDeps?.exclude).toContain('@forgeax/engine');
    expect(withEngine?.optimizeDeps?.exclude).toContain('@forgeax/modeling-kernel');

    // Isolated directory without @forgeax/engine installed
    const bareRoot = await mkdtemp(join(tmpdir(), 'forgeax-modeling-exclude-'));
    tempDirs.push(bareRoot);
    await mkdir(bareRoot, { recursive: true });
    const withoutEngine = await configHook.call(
      {} as never,
      { root: bareRoot },
      { command: 'serve', mode: 'development' },
    );
    expect(withoutEngine?.optimizeDeps?.exclude).toContain('@forgeax/engine');
    expect(withoutEngine?.optimizeDeps?.exclude).toContain('@forgeax/modeling-kernel');
  });
});
