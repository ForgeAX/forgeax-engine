import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ENGINE_WORKSPACE_COMMAND_TOPIC,
  type EngineWorkspaceTarget,
  engineWorkspaceResultService,
} from '@forgeax/engine-app/workspace';
import { createBackendHost } from '@forgeax/engine-devkit/host/backend';
import type { HostTransportClient } from '@forgeax/engine-devkit/host/transport';
import { createServer, type ViteDevServer } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createViteConfig, isImmutableDevDependencyUrl } from '../host.js';
import { materializeViteDevPort } from '../loopback.js';
import { readProjectFacts } from '../project.js';
import { devKitWorkspacePlugin, ENGINE_WORKSPACE_CALL_SERVICE } from '../workspace-plugin.js';

const tempDirs: string[] = [];

async function makeProjectDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  await writeFile(
    resolve(dir, 'package.json'),
    '{"name":"r35-disconnect-fixture","type":"module"}',
  );
  await writeFile(
    resolve(dir, 'forge.json'),
    JSON.stringify({
      schemaVersion: '3.0.0',
      id: 'r35-disconnect-fixture',
      name: 'R35 Disconnect Fixture',
      assetRoots: [],
      roots: {},
    }),
  );
  return dir;
}

function fakeServer(localUrl = 'http://localhost:4199/') {
  return {
    resolvedUrls: { local: [localUrl] },
    config: { plugins: [] },
    listen: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  } as unknown as ViteDevServer;
}

function connectPage(
  backend: Awaited<ReturnType<typeof createBackendHost>>,
  target: Pick<EngineWorkspaceTarget, 'sessionId' | 'targetId'>,
): HostTransportClient {
  return backend.transport.connect({
    kind: 'frontend',
    sourceId: `forgeax-workspace:${target.sessionId}:${target.targetId}`,
  });
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})),
  );
});

describe('R35-2 Defect 3: disconnect recovery for play.stop and project.reopen without view-workspace-page-lost deadlock', () => {
  it('forces clean local cleanup on play.stop when Play has an adopted preview and disconnects mid-close', async () => {
    const root = await makeProjectDir('forgeax-r35-play-stop-deadlock-');
    const backend = await createBackendHost({});
    const viewClient = backend.transport.connect({ kind: 'frontend', sourceId: 'view-frontend' });
    const fiber = backend.context.plugin(devKitWorkspacePlugin, {
      hostBinding: { backend },
      readyTimeoutMs: 500,
      viteServerFactory: async () => fakeServer(),
    });
    const call = (operation: string, args: Record<string, unknown> = {}) =>
      viewClient.request(ENGINE_WORKSPACE_CALL_SERVICE, { operation, args });

    let editor: HostTransportClient | undefined;
    let game: HostTransportClient | undefined;
    try {
      await fiber.await();
      const opened = (await call('engine.project.open', { root })) as {
        project: { id: string; root: string; name: string };
      };
      let doc!: { sessionId: string; targetId: string };
      await vi.waitFor(
        async () => {
          const current = (await call('engine.workspace.get')) as {
            projectStatus: { document?: { sessionId: string; targetId: string } };
          };
          if (!current.projectStatus.document) throw new Error('waiting for document');
          doc = current.projectStatus.document;
        },
        { timeout: 10_000 },
      );
      editor = connectPage(backend, doc);
      await editor.request(engineWorkspaceResultService(doc.targetId), {
        kind: 'ready',
        id: 'editor-ready',
        sessionId: doc.sessionId,
        targetId: doc.targetId,
        project: opened.project,
        target: {
          sessionId: doc.sessionId,
          targetId: doc.targetId,
          worldId: 'editor-world-1',
          headed: true,
          width: 1280,
          height: 720,
        },
      });

      const started = (await call('engine.play.start', {
        projectId: opened.project.id,
      })) as { play: { target: { sessionId: string; targetId: string; generation: number } } };
      const gameTarget = started.play.target;
      game = connectPage(backend, gameTarget);
      game.subscribe<{ kind: string; operation?: string; id: string }>(
        ENGINE_WORKSPACE_COMMAND_TOPIC,
        (cmd) => {
          if (cmd.kind !== 'command') return;
          if (cmd.operation === 'camera.get') {
            void game?.request(engineWorkspaceResultService(gameTarget.targetId), {
              kind: 'result',
              id: cmd.id,
              sessionId: gameTarget.sessionId,
              targetId: gameTarget.targetId,
              ok: true,
              value: { camera: { position: [0, 2, 5] }, version: 1 },
            });
          } else if (cmd.operation === 'closePreview') {
            // Simulate browser tab dying right as play.stop tries to close the adopted Play preview!
            game?.close();
          }
        },
      );
      await game.request(engineWorkspaceResultService(gameTarget.targetId), {
        kind: 'ready',
        id: 'game-ready',
        sessionId: gameTarget.sessionId,
        targetId: gameTarget.targetId,
        project: opened.project,
        target: {
          sessionId: gameTarget.sessionId,
          targetId: gameTarget.targetId,
          worldId: 'play-world-1',
          headed: true,
          width: 1280,
          height: 720,
        },
      });

      // Run one Play command so awaitPlayTarget registers Play's target in `previews`.
      await call('engine.camera.get', {
        targetId: gameTarget.targetId,
        targetGeneration: gameTarget.generation,
      });

      // Clicking stop while Play's page dies mid-closePreview MUST succeed and clear Play (no page-lost deadlock!).
      const afterStop = (await call('engine.play.stop', {
        targetId: gameTarget.targetId,
        targetGeneration: gameTarget.generation,
      })) as { play: unknown };
      expect(afterStop.play).toBeNull();
    } finally {
      game?.close();
      editor?.close();
      await viewClient.close();
      await fiber.dispose();
      await backend.dispose();
    }
  });

  it('forces clean local cleanup on play.stop when Play disconnects before first ready (browserGeneration === 0)', async () => {
    const root = await makeProjectDir('forgeax-r35-play-early-lost-');
    const backend = await createBackendHost({});
    const viewClient = backend.transport.connect({ kind: 'frontend', sourceId: 'view-frontend' });
    const fiber = backend.context.plugin(devKitWorkspacePlugin, {
      hostBinding: { backend },
      readyTimeoutMs: 500,
      viteServerFactory: async () => fakeServer(),
    });
    const call = (operation: string, args: Record<string, unknown> = {}) =>
      viewClient.request(ENGINE_WORKSPACE_CALL_SERVICE, { operation, args });

    let editor: HostTransportClient | undefined;
    let game: HostTransportClient | undefined;
    try {
      await fiber.await();
      const opened = (await call('engine.project.open', { root })) as {
        project: { id: string; root: string; name: string };
      };
      let doc!: { sessionId: string; targetId: string };
      await vi.waitFor(
        async () => {
          const current = (await call('engine.workspace.get')) as {
            projectStatus: { document?: { sessionId: string; targetId: string } };
          };
          if (!current.projectStatus.document) throw new Error('waiting for document');
          doc = current.projectStatus.document;
        },
        { timeout: 10_000 },
      );
      editor = connectPage(backend, doc);
      await editor.request(engineWorkspaceResultService(doc.targetId), {
        kind: 'ready',
        id: 'editor-ready',
        sessionId: doc.sessionId,
        targetId: doc.targetId,
        project: opened.project,
        target: {
          sessionId: doc.sessionId,
          targetId: doc.targetId,
          worldId: 'editor-world-1',
          headed: true,
          width: 1280,
          height: 720,
        },
      });

      const started = (await call('engine.play.start', {
        projectId: opened.project.id,
      })) as { play: { target: { sessionId: string; targetId: string; generation: number } } };
      const gameTarget = started.play.target;
      // Connect Play transport, then disconnect BEFORE sending `ready`!
      game = connectPage(backend, gameTarget);
      await new Promise((r) => setTimeout(r, 20));
      game.close();
      await new Promise((r) => setTimeout(r, 30));

      // play.stop MUST NOT hang waiting on play.ready() or fail with page-lost!
      const afterStop = (await call('engine.play.stop', {
        targetId: gameTarget.targetId,
        targetGeneration: gameTarget.generation,
      })) as { play: unknown };
      expect(afterStop.play).toBeNull();
    } finally {
      game?.close();
      editor?.close();
      await viewClient.close();
      await fiber.dispose();
      await backend.dispose();
    }
  });

  it('reopens cleanly without page-lost deadlock when Editor has an open preview and dies mid-reopen', async () => {
    const root = await makeProjectDir('forgeax-r35-reopen-deadlock-');
    const backend = await createBackendHost({});
    const viewClient = backend.transport.connect({ kind: 'frontend', sourceId: 'view-frontend' });
    const fiber = backend.context.plugin(devKitWorkspacePlugin, {
      hostBinding: { backend },
      readyTimeoutMs: 500,
      viteServerFactory: async () => fakeServer(),
    });
    const call = (operation: string, args: Record<string, unknown> = {}) =>
      viewClient.request(ENGINE_WORKSPACE_CALL_SERVICE, { operation, args });

    let editor: HostTransportClient | undefined;
    try {
      await fiber.await();
      const opened = (await call('engine.project.open', { root })) as {
        project: { id: string; root: string; name: string };
      };
      let doc!: { sessionId: string; targetId: string };
      await vi.waitFor(
        async () => {
          const current = (await call('engine.workspace.get')) as {
            projectStatus: { document?: { sessionId: string; targetId: string } };
          };
          if (!current.projectStatus.document) throw new Error('waiting for document');
          doc = current.projectStatus.document;
        },
        { timeout: 10_000 },
      );
      editor = connectPage(backend, doc);
      editor.subscribe<{
        kind: string;
        operation?: string;
        id: string;
        input?: { previewTargetId?: string; asset?: unknown };
      }>(ENGINE_WORKSPACE_COMMAND_TOPIC, (cmd) => {
        if (cmd.kind !== 'command') return;
        if (cmd.operation === 'listAssets') {
          void editor?.request(engineWorkspaceResultService(doc.targetId), {
            kind: 'result',
            id: cmd.id,
            sessionId: doc.sessionId,
            targetId: doc.targetId,
            ok: true,
            value: [{ guid: 'scene-guid', kind: 'scene', previewable: true }],
          });
        } else if (cmd.operation === 'openPreview') {
          void editor?.request(engineWorkspaceResultService(doc.targetId), {
            kind: 'result',
            id: cmd.id,
            sessionId: doc.sessionId,
            targetId: doc.targetId,
            ok: true,
            value: {
              previewOwner: 'scene-owner-1',
              asset: cmd.input?.asset,
              target: {
                sessionId: doc.sessionId,
                targetId: cmd.input?.previewTargetId ?? doc.targetId,
                worldId: 'editor-world-1',
                headed: true,
                width: 1280,
                height: 720,
              },
            },
          });
        } else if (cmd.operation === 'closePreview') {
          // Browser dies right during preview teardown on reopen!
          editor?.close();
        }
      });
      await editor.request(engineWorkspaceResultService(doc.targetId), {
        kind: 'ready',
        id: 'editor-ready',
        sessionId: doc.sessionId,
        targetId: doc.targetId,
        project: opened.project,
        target: {
          sessionId: doc.sessionId,
          targetId: doc.targetId,
          worldId: 'editor-world-1',
          headed: true,
          width: 1280,
          height: 720,
        },
      });
      await call('engine.asset.open', {
        projectId: opened.project.id,
        guid: 'scene-guid',
        width: 1280,
        height: 720,
      });

      const reopened = (await call('engine.project.open', { root })) as {
        projectStatus: { sessionId: string };
      };
      expect(reopened.projectStatus.sessionId).not.toBe(doc.sessionId);
    } finally {
      editor?.close();
      await viewClient.close();
      await fiber.dispose();
      await backend.dispose();
    }
  });
});

describe('R35-2 Defect 4: 127.0.0.1 loopback normalization, persistent Vite cacheDir, and immutable dep Cache-Control', () => {
  it('normalizes localhost server URLs to 127.0.0.1 in workspace provider and defaults Vite server host & persistent cacheDir', async () => {
    const root = await makeProjectDir('forgeax-r35-loopback-and-cache-');
    const facts = await readProjectFacts(root);
    if (!facts.ok) throw facts.error;

    const config = await createViteConfig(facts.value, 'serve', '/', {
      server: { port: await materializeViteDevPort(), strictPort: true },
    });
    expect(config.server?.host).toBe('127.0.0.1');
    expect(config.cacheDir).toBe(resolve(root, '.forgeax', 'vite-cache', 'serve'));

    const backend = await createBackendHost({});
    const viewClient = backend.transport.connect({ kind: 'frontend', sourceId: 'view-frontend' });
    const fiber = backend.context.plugin(devKitWorkspacePlugin, {
      hostBinding: { backend },
      viteServerFactory: async () => fakeServer('http://localhost:43123/'),
    });
    try {
      await fiber.await();
      await viewClient.request(ENGINE_WORKSPACE_CALL_SERVICE, {
        operation: 'engine.project.open',
        args: { root },
      });
      await vi.waitFor(
        async () => {
          const state = (await viewClient.request(ENGINE_WORKSPACE_CALL_SERVICE, {
            operation: 'engine.workspace.get',
            args: {},
          })) as { projectStatus?: { document?: { url?: string } } };
          const url = state.projectStatus?.document?.url;
          if (!url) throw new Error('waiting for document url');
          expect(new URL(url).hostname).toBe('127.0.0.1');
          expect(new URL(url).port).toBe('43123');
        },
        { timeout: 10_000 },
      );
    } finally {
      await viewClient.close();
      await fiber.dispose();
      await backend.dispose();
    }
  });

  it('classifies immutable prebuilt dependency URLs accurately and never caches user sources or HTML documents', async () => {
    const projectRoot = '/workspace/my-game';

    // Immutable prebuilt / versioned deps and pure `.wasm` binaries MUST be cached.
    expect(
      isImmutableDevDependencyUrl('/node_modules/.vite/deps/three.js?v=12ab34cd', projectRoot),
    ).toBe(true);
    expect(
      isImmutableDevDependencyUrl(
        '/@fs/workspace/my-game/.forgeax/vite-cache/serve/deps/chunk-ABCDEF12.js?v=9988aabb',
        projectRoot,
      ),
    ).toBe(true);
    expect(
      isImmutableDevDependencyUrl(
        '/@fs/workspace/my-game/.forgeax/vite-cache/workspace-preview/deps/clipper2-ts.js?v=9988aabb',
        projectRoot,
      ),
    ).toBe(true);
    expect(
      isImmutableDevDependencyUrl(
        '/@fs/workspace/my-game/node_modules/.pnpm/@forgeax+engine@0.8.0/node_modules/@forgeax/engine/dist/render.mjs?v=12ab34cd',
        projectRoot,
      ),
    ).toBe(true);
    expect(
      isImmutableDevDependencyUrl(
        '/@fs/engine/packages/render/dist/chunk-A1B2C3D4.mjs?v=12ab34cd',
        projectRoot,
      ),
    ).toBe(true);
    expect(
      isImmutableDevDependencyUrl(
        '/@fs/workspace/my-game/node_modules/.pnpm/@forgeax+engine@0.8.0/node_modules/@forgeax/engine/dist/render_wasm_bg.wasm',
        projectRoot,
      ),
    ).toBe(true);

    // Unversioned JS/MJS modules (whose bare CJS imports Vite rewrites with `?v=<browserHash>`)
    // and unversioned dep paths MUST NOT be marked immutable, or Vite dep re-optimization causes
    // 504 (Outdated Optimize Dep) across reloads.
    expect(
      isImmutableDevDependencyUrl(
        '/@fs/workspace/my-game/.forgeax/vite-cache/serve/deps/clipper2-ts.js',
        projectRoot,
      ),
    ).toBe(false);
    expect(
      isImmutableDevDependencyUrl(
        '/@fs/workspace/my-game/node_modules/.pnpm/@forgeax+engine@0.8.0/node_modules/@forgeax/engine/dist/render.mjs',
        projectRoot,
      ),
    ).toBe(false);
    expect(
      isImmutableDevDependencyUrl(
        '/@fs/engine/packages/render/dist/chunk-A1B2C3D4.mjs',
        projectRoot,
      ),
    ).toBe(false);

    // User sources, HTML, generated entries, HMR timestamps, virtual modules, and cache-reset MUST NEVER be cached!
    expect(isImmutableDevDependencyUrl('/', projectRoot)).toBe(false);
    expect(isImmutableDevDependencyUrl('/index.html', projectRoot)).toBe(false);
    expect(isImmutableDevDependencyUrl('/game.html?forgeaxWorkspace=game', projectRoot)).toBe(
      false,
    );
    expect(isImmutableDevDependencyUrl('/main.ts', projectRoot)).toBe(false);
    expect(isImmutableDevDependencyUrl('/game-main.ts', projectRoot)).toBe(false);
    expect(
      isImmutableDevDependencyUrl(
        '/@fs/workspace/my-game/assets/clouds/cumulus.pack.ts',
        projectRoot,
      ),
    ).toBe(false);
    expect(
      isImmutableDevDependencyUrl('/@fs/workspace/my-game/assets/clouds/cumulus.wgsl', projectRoot),
    ).toBe(false);
    expect(isImmutableDevDependencyUrl('/@fs/workspace/my-game/src/game.ts', projectRoot)).toBe(
      false,
    );
    expect(isImmutableDevDependencyUrl('/__forgeax/pack/catalog', projectRoot)).toBe(false);
    expect(
      isImmutableDevDependencyUrl(
        '/@id/__x00__virtual:forgeax/plugin-programs/game/engine',
        projectRoot,
      ),
    ).toBe(false);
    expect(
      isImmutableDevDependencyUrl('/node_modules/.vite/deps/three.js?t=1700000000000', projectRoot),
    ).toBe(false);
    expect(
      isImmutableDevDependencyUrl(
        '/node_modules/.vite/deps/three.js?forgeax-startup-cache-reset=1',
        projectRoot,
      ),
    ).toBe(false);

    // Also verify real Vite serve middleware attaches immutable Cache-Control on prebuilt deps
    // and never attaches it on HTML documents or user source files.
    const root = await makeProjectDir('forgeax-r35-immutable-http-');
    const cachedDepDir = resolve(root, '.forgeax/vite-cache/serve/deps');
    await mkdir(cachedDepDir, { recursive: true });
    await writeFile(resolve(cachedDepDir, 'chunk-TEST1234.js'), 'export const dep = 1;\n');
    await mkdir(resolve(root, 'src'), { recursive: true });
    await writeFile(resolve(root, 'src/user-game.ts'), 'export const game = 1;\n');
    const facts = await readProjectFacts(root);
    if (!facts.ok) throw facts.error;
    const config = await createViteConfig(facts.value, 'serve', '/', {
      server: { port: await materializeViteDevPort(), strictPort: true },
    });
    const server = await createServer({
      ...config,
      optimizeDeps: { ...(config.optimizeDeps ?? {}), noDiscovery: true },
    });
    try {
      await server.listen();
      const baseUrl = `http://127.0.0.1:${(server.httpServer?.address() as { port: number }).port}`;
      const htmlRes = await fetch(`${baseUrl}/index.html`);
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get('cache-control') ?? '').not.toContain('immutable');
      await htmlRes.text();

      const depFsPath = `/@fs${resolve(cachedDepDir, 'chunk-TEST1234.js').replaceAll('\\', '/')}?v=12ab34cd`;
      const depRes = await fetch(`${baseUrl}${depFsPath}`);
      expect(depRes.status).toBe(200);
      expect(depRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable');
      await depRes.text();

      const userFsPath = `/@fs${resolve(root, 'src/user-game.ts').replaceAll('\\', '/')}`;
      const userRes = await fetch(`${baseUrl}${userFsPath}`);
      expect(userRes.status).toBe(200);
      expect(userRes.headers.get('cache-control') ?? '').not.toContain('immutable');
      await userRes.text();
    } finally {
      await server.close();
    }
  }, 60_000);
});
