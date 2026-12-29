import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  createEngineWorkspaceRuntime,
  engineWorkspaceResultService,
  snapshotEngineWorkspace,
} from '@forgeax/engine-app/workspace';
import { createBackendHost } from '@forgeax/engine-devkit/host/backend';
import { defineTool, type ToolApi, toolJsonSchema } from '@forgeax/engine-tool-runtime';
import { sha256 } from '@forgeax/engine-types';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDevKitBackend, devKitBackendServerPlugin } from '../backend.js';
import { runResidentFastPathCli } from '../cli-fast-path.js';
import { createOperationHistoryStore } from '../operation-history.js';
import { createCoreUnifiedCommandContributions } from '../tools/core-unified-contributions.js';
import { ENGINE_WORKSPACE_CALL_SERVICE } from '../workspace-plugin.js';
import { createDevKitWorkspaceProvider } from '../workspace-provider.js';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

describe('Item 4 (R2-P1-07b): history artifact read schema/handler, initial projectTarget.generation, and fast-fail dotted help', () => {
  it('4.1 normalizes view.workspace.history.artifact.read schema in backend tool.list and reads by index, artifact, or default', async () => {
    const dir = await makeTempDir('forgeax-r25-m2-history-artifact-');
    const projectRoot = join(dir, 'project');
    await mkdir(projectRoot, { recursive: true });
    await writeFile(
      join(projectRoot, 'package.json'),
      '{"name":"history-fixture","type":"module"}',
    );
    await writeFile(
      join(projectRoot, 'forge.json'),
      JSON.stringify({
        schemaVersion: '3.0.0',
        id: 'history-fixture',
        name: 'History fixture',
        assetRoots: [],
        roots: {},
      }),
    );
    vi.stubEnv('FORGEAX_HISTORY_DIR', join(dir, 'history'));

    const pngPath = join(projectRoot, 'capture-shot.png');
    await writeFile(pngPath, PNG_1X1);
    const pngDigest = `sha256:${sha256(PNG_1X1)}`;

    const store = await createOperationHistoryStore(projectRoot);
    let recordedId = '';
    await store.track(
      'engine.run.capture',
      { root: projectRoot },
      async () => ({
        outcome: 'succeeded' as const,
        result: { ok: true },
        artifacts: [
          {
            kind: 'png' as const,
            uri: pngPath,
            mediaType: 'image/png',
            digest: pngDigest,
          },
        ],
      }),
      (id) => {
        recordedId = id;
      },
    );
    expect(recordedId).not.toBe('');

    const devkitBackend = await createDevKitBackend(projectRoot);
    const backend = devkitBackend.host;
    const client = backend.transport.connect({ kind: 'cli', sourceId: 'devkit-backend-client' });
    const frontendClient = backend.transport.connect({
      kind: 'frontend',
      sourceId: 'view-frontend',
    });
    const api = backend.context.get('toolApi') as ToolApi;

    // Register a mock View tool with the legacy Catch-22 schema (required: ['id', 'artifact'], no index).
    const mockViewProvider = api.registerProvider({
      providerId: 'mock-view-workspace',
      sourceId: 'view-workspace',
      realm: 'host',
      module: '@forgeax/view-workspace-core/backend',
      tools: [
        defineTool(
          {
            id: 'view.workspace.history.artifact.read',
            path: ['view', 'workspace', 'history', 'artifact', 'read'],
            title: 'Read operation history artifact',
            summary: 'Read persisted history artifact.',
            realm: 'host',
            argsSchema: toolJsonSchema({ type: 'object' }),
            resultSchema: toolJsonSchema({ type: 'object' }),
            inputSchema: {
              type: 'object',
              required: ['id', 'artifact'],
              properties: {
                id: { type: 'string', minLength: 1 },
                artifact: { type: 'string', minLength: 1 },
                connectionId: { type: 'string', minLength: 1 },
              },
              additionalProperties: false,
            },
            outputSchema: { type: 'object' },
            evidence: [],
          },
          async () => ({ ok: true }),
        ),
      ],
    });

    const backendFiber = backend.context.plugin(devKitBackendServerPlugin, {
      stop: () => {},
    });

    try {
      await backendFiber.await();

      // Verify backend tool.list normalizes view.workspace.history.artifact.read schema cleanly.
      const contract = (await client.request('engine.backend.tool.list', undefined)) as {
        commands: Array<{ id: string; argsSchema?: string }>;
      };
      const viewArtifactCmd = contract.commands.find(
        (cmd) => cmd.id === 'view.workspace.history.artifact.read',
      );
      expect(viewArtifactCmd?.argsSchema).toBeDefined();
      const publishedSchema = JSON.parse(viewArtifactCmd?.argsSchema ?? '{}') as {
        required?: string[];
        properties?: Record<string, unknown>;
        additionalProperties?: boolean;
      };
      expect(publishedSchema.required).toEqual(['id']);
      expect(publishedSchema.properties).toHaveProperty('id');
      expect(publishedSchema.properties).toHaveProperty('index');
      expect(publishedSchema.properties).toHaveProperty('artifact');
      expect(publishedSchema.additionalProperties).toBe(false);

      // Open project on workspace plugin so frontend caller can query history.
      await frontendClient.request(ENGINE_WORKSPACE_CALL_SERVICE, {
        operation: 'engine.project.open',
        args: { root: projectRoot },
      });

      // Read by index: 0, by artifact URI, by artifact basename, by digest, by '0', and omitted default.
      for (const extraArgs of [
        { index: 0 },
        { artifact: pngPath },
        { artifact: 'capture-shot.png' },
        { artifact: 'artifacts/0.png' },
        { artifact: pngDigest },
        { artifact: '0' },
        {},
      ]) {
        const read = (await frontendClient.request(ENGINE_WORKSPACE_CALL_SERVICE, {
          operation: 'engine.history.artifact.read',
          args: { root: projectRoot, id: recordedId, ...extraArgs },
        })) as { mediaType: string; digest: string; data: string };
        expect(read.mediaType).toBe('image/png');
        expect(read.digest).toBe(pngDigest);
        expect(Buffer.from(read.data, 'base64').equals(PNG_1X1)).toBe(true);
      }

      // Also verify core unified contributions support artifact selector directly.
      const coreTools = createCoreUnifiedCommandContributions(projectRoot);
      const coreArtifactRead = coreTools.find(
        (t) => t.descriptor.id === 'engine.history.artifact.read',
      );
      if (!coreArtifactRead) throw new Error('expected engine.history.artifact.read contribution');
      const coreApi = backend.context.get('toolApi') as ToolApi;
      const coreHandle = coreApi.registerProvider({
        providerId: 'test-core-history',
        sourceId: 'core-cli',
        realm: 'host',
        tools: [coreArtifactRead],
      });
      try {
        const byArtifact = await coreApi.run(
          'engine.history.artifact.read',
          { id: recordedId, artifact: pngPath },
          { sourceId: 'core-cli' },
        ).terminal;
        expect(byArtifact.outcome).toBe('succeeded');
        const byIndex = await coreApi.run(
          'engine.history.artifact.read',
          { id: recordedId, index: 0 },
          { sourceId: 'core-cli' },
        ).terminal;
        expect(byIndex.outcome).toBe('succeeded');
      } finally {
        await coreHandle.revoke('done');
      }
    } finally {
      await mockViewProvider.revoke('done');
      await backendFiber.dispose();
      await frontendClient.close();
      await client.close();
      await devkitBackend.dispose();
    }
  });

  it('4.2 always includes integer generation >= 1 on projectTarget from initial project-open ready state', async () => {
    const dir = await makeTempDir('forgeax-r25-m2-target-gen-');
    await writeFile(resolve(dir, 'package.json'), '{"name":"gen-fixture","type":"module"}');
    await writeFile(
      resolve(dir, 'forge.json'),
      JSON.stringify({
        schemaVersion: '3.0.0',
        id: 'gen-fixture',
        name: 'Gen fixture',
        assetRoots: [],
        roots: {},
      }),
    );

    const backend = await createBackendHost({});
    const provider = createDevKitWorkspaceProvider({
      hostBinding: { backend },
      viteServerFactory: async () =>
        ({
          resolvedUrls: { local: ['http://127.0.0.1:4199/'] },
          config: { plugins: [] },
          listen: async () => {},
          close: async () => {},
        }) as unknown as import('vite').ViteDevServer,
    });
    const runtime = createEngineWorkspaceRuntime(provider);
    try {
      const opened = await runtime.openProject({ root: dir });
      if (opened.status.phase === 'preparing') {
        await new Promise<void>((resolveReady, rejectReady) => {
          const timer = setTimeout(
            () => rejectReady(new Error('timed out waiting for starting')),
            10_000,
          );
          const unsub = opened.subscribeStatus(() => {
            if (opened.status.phase !== 'preparing') {
              clearTimeout(timer);
              unsub();
              resolveReady();
            }
          });
          if (opened.status.phase !== 'preparing') {
            clearTimeout(timer);
            unsub();
            resolveReady();
          }
        });
      }
      const status = opened.status;
      if (status.phase !== 'starting')
        throw new Error(`expected starting phase, got ${status.phase}`);
      const { sessionId, targetId } = status.document;

      // Connect browser page #1 and report initial ready WITHOUT explicit target.generation.
      const page1 = backend.transport.connect({
        kind: 'frontend',
        sourceId: `forgeax-workspace:${sessionId}:${targetId}`,
      });
      try {
        await page1.request(engineWorkspaceResultService(targetId), {
          kind: 'ready',
          id: 'ready-1',
          sessionId,
          targetId,
          project: { id: 'gen-fixture', root: opened.project.root, name: 'Gen fixture' },
          target: {
            sessionId,
            targetId,
            worldId: 'world-1',
            headed: true,
            width: 1280,
            height: 720,
          },
        });

        const snap1 = snapshotEngineWorkspace(runtime);
        expect(snap1.projectTarget?.generation).toBe(1);
        expect(Number.isSafeInteger(snap1.projectTarget?.generation)).toBe(true);

        // Simulate browser reload -> replacement page #2 reports ready -> generation advances to 2.
        await page1.close();
        const page2 = backend.transport.connect({
          kind: 'frontend',
          sourceId: `forgeax-workspace:${sessionId}:${targetId}`,
        });
        try {
          await page2.request(engineWorkspaceResultService(targetId), {
            kind: 'ready',
            id: 'ready-2',
            sessionId,
            targetId,
            project: { id: 'gen-fixture', root: opened.project.root, name: 'Gen fixture' },
            target: {
              sessionId,
              targetId,
              worldId: 'world-2',
              headed: true,
              width: 1280,
              height: 720,
            },
          });

          const snap2 = snapshotEngineWorkspace(runtime);
          expect(snap2.projectTarget?.generation).toBe(2);
        } finally {
          await Promise.resolve(page2.close());
        }
      } finally {
        await Promise.resolve(page1.close()).catch(() => {});
      }
    } finally {
      await runtime.dispose();
      await backend.dispose();
    }
  });

  it('4.3 fast-fails dotted help paths in <500ms with a space-separated suggestion', async () => {
    const dir = await makeTempDir('forgeax-r25-m2-help-dot-');

    for (const argv of [
      ['help', 'view', 'workspace', 'scene.pick', '--root', dir, '--json'],
      ['view', 'workspace', 'scene.pick', '--help', '--root', dir, '--json'],
      ['help', 'view.workspace.scene.pick', '--root', dir, '--json'],
    ]) {
      const started = performance.now();
      const result = await runResidentFastPathCli(argv, { presentation: 'compact' });
      const elapsedMs = performance.now() - started;

      expect(elapsedMs).toBeLessThan(500);
      expect(result).toBeDefined();
      expect(result?.ok).toBe(false);
      expect(result?.error?.code).toBe('tool-command-invalid-path');
      expect(result?.error?.hint).toContain('forgeax help view workspace scene pick');
    }
  });
});
