import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import {
  createLiveSyncProjectDirectory,
  prepareLiveSyncSharedInputs,
} from '../../scripts/live-sync-inputs.mjs';
import {
  NATIVE_GAME_ENTRY,
  PLAYER_CONFIG_FILE,
  PLAYER_CONFIG_SCHEMA,
} from '../build/native-layout.js';
import { DIST_MANIFEST_FILE } from '../dist.js';
import { buildProject } from '../host.js';
import { installMockPlayerHost } from './fixtures/player-mock-host.js';

async function listFiles(root: string, prefix = ''): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(resolve(root, prefix), { withFileTypes: true })) {
    const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) files.push(...(await listFiles(root, path)));
    else files.push(path);
  }
  return files;
}

it('builds one OS-independent Player game directory and starts it on a mock host', async () => {
  const sourceRoot = resolve(import.meta.dirname, '../../../..');
  const manifest =
    process.env.FORGEAX_SHARED_APP_INPUTS_MANIFEST ??
    resolve(sourceRoot, 'shared-build-inputs/manifest.json');
  const { root, temporaryRoot } = await createLiveSyncProjectDirectory(
    'forgeax-build-player-',
    sourceRoot,
    manifest,
  );
  try {
    await prepareLiveSyncSharedInputs({
      sourceRoot,
      projectRoot: root,
      temporaryRoot,
      manifestPath: manifest,
    });
    vi.stubEnv('FORGEAX_SHARED_APP_INPUTS_MANIFEST', manifest);
    await mkdir(resolve(root, 'assets'));
    await writeFile(resolve(root, 'package.json'), '{"name":"build-player","type":"module"}');
    await writeFile(
      resolve(root, 'forge.json'),
      JSON.stringify({
        schemaVersion: '3.0.0',
        id: 'build-player',
        name: 'Build player',
        roots: {},
      }),
    );
    const built = await buildProject({ root, target: 'native', player: true });
    if (!built.ok) throw built.error;
    const dist = resolve(root, 'dist');
    const files = await listFiles(dist);
    expect(files).toContain(NATIVE_GAME_ENTRY);
    expect(files).toContain(DIST_MANIFEST_FILE);
    expect(JSON.parse(await readFile(resolve(dist, PLAYER_CONFIG_FILE), 'utf8'))).toEqual({
      schemaVersion: PLAYER_CONFIG_SCHEMA,
      projectId: 'build-player',
      title: 'Build player',
      width: 1280,
      height: 720,
      fullscreen: false,
    });
    expect(files.filter((file) => file.endsWith('.node'))).toEqual([]);
    expect(files.filter((file) => file.startsWith('native/') || file.startsWith('audio/'))).toEqual(
      [],
    );
    const nodeImports: string[] = [];
    for (const file of files.filter((name) => /\.m?js$/.test(name))) {
      const source = await readFile(resolve(dist, file), 'utf8');
      for (const match of source.matchAll(/(?:from\s*|import\s*\(?\s*)["'](node:[^"']+)["']/g))
        nodeImports.push(`${file}: ${match[1]}`);
    }
    expect(nodeImports).toEqual([]);

    // Run the built entry against a schema-driven stand-in for the Player host. This
    // proves the wiring to the host contract, not rendering.
    const receipts: Record<string, unknown>[] = [];
    const failures: unknown[][] = [];
    const info = vi.spyOn(console, 'info').mockImplementation((line: unknown) => {
      if (typeof line === 'string' && line.includes('forgeax-player-receipt/1'))
        receipts.push(JSON.parse(line) as Record<string, unknown>);
    });
    const error = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      failures.push(args);
    });
    const mock = installMockPlayerHost(
      dist,
      resolve(sourceRoot, 'packages/native-runtime/schema/native-abi.schema.json'),
    );
    try {
      await import(/* @vite-ignore */ pathToFileURL(resolve(dist, NATIVE_GAME_ENTRY)).href);
      expect(failures).toEqual([]);
      expect(mock.calls('kernelCreate')).toBe(1);
      await vi.waitFor(() => expect(mock.calls('kernelRequestRedraw')).toBeGreaterThan(2), {
        timeout: 20_000,
      });
      expect(failures).toEqual([]);
      mock.requestClose();
      await vi.waitFor(() => expect(mock.exitRequests()).toBe(1), { timeout: 20_000 });
      expect(receipts.at(-1)).toMatchObject({ event: 'exit', exitCode: 0, platform: 'macos' });
      expect(mock.calls('kernelDispose')).toBe(1);
      expect(failures).toEqual([]);
    } finally {
      mock.restore();
      info.mockRestore();
      error.mockRestore();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}, 300_000);
