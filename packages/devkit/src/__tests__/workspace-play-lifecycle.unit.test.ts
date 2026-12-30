import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  ENGINE_WORKSPACE_COMMAND_TOPIC,
  type EngineWorkspaceTarget,
  engineWorkspaceResultService,
} from '@forgeax/engine-app/workspace';
import { createBackendHost } from '@forgeax/engine-devkit/host/backend';
import type { HostTransportClient } from '@forgeax/engine-devkit/host/transport';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createViteConfig } from '../host.js';
import { DevKitProjectPages } from '../host-binding.js';
import { readProjectFacts } from '../project.js';
import { devKitWorkspacePlugin, ENGINE_WORKSPACE_CALL_SERVICE } from '../workspace-plugin.js';

const tempDirs: string[] = [];

async function makeProjectDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  await writeFile(
    resolve(dir, 'package.json'),
    '{"name":"play-lifecycle-fixture","type":"module"}',
  );
  await writeFile(
    resolve(dir, 'forge.json'),
    JSON.stringify({
      schemaVersion: '3.0.0',
      id: 'play-lifecycle-fixture',
      name: 'Play lifecycle fixture',
      assetRoots: [],
      roots: {},
    }),
  );
  return dir;
}

function fakeServer() {
  return {
    resolvedUrls: { local: ['http://127.0.0.1:4198/'] },
    config: { plugins: [] },
    listen: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  } as unknown as import('vite').ViteDevServer;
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

describe('Item 6: Play transport disconnect recovery and headed play.ready extent alignment', () => {
  it('6.1a tears down stale Play when headed browser dies silently mid-Play and allows immediate Play restart without backend stop', async () => {
    const root = await makeProjectDir('forgeax-r25-m2-play-disconnect-');
    const backend = await createBackendHost({});
    const viewClient = backend.transport.connect({ kind: 'frontend', sourceId: 'view-frontend' });
    const fiber = backend.context.plugin(devKitWorkspacePlugin, {
      hostBinding: { backend },
      readyTimeoutMs: 120,
      viteServerFactory: async () => fakeServer(),
    });
    const call = (operation: string, args: Record<string, unknown> = {}) =>
      viewClient.request(ENGINE_WORKSPACE_CALL_SERVICE, { operation, args });

    let editor1: HostTransportClient | undefined;
    let editor2: HostTransportClient | undefined;
    let game1: HostTransportClient | undefined;
    let game2: HostTransportClient | undefined;
    try {
      await fiber.await();
      const opened = (await call('engine.project.open', { root })) as {
        project: { id: string; root: string; name: string };
        projectStatus: { phase: string; document?: { sessionId: string; targetId: string } };
      };
      // Wait for Vite fakeServer to publish starting document.
      let doc!: { sessionId: string; targetId: string };
      await vi.waitFor(
        async () => {
          const current = (await call('engine.workspace.get')) as typeof opened;
          if (!current.projectStatus.document) throw new Error('waiting for starting document');
          doc = current.projectStatus.document;
        },
        { timeout: 10_000 },
      );

      // 1. Editor connects and becomes ready.
      editor1 = connectPage(backend, doc);
      await editor1.request(engineWorkspaceResultService(doc.targetId), {
        kind: 'ready',
        id: 'editor-ready-1',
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

      // 2. Start Play and connect Play iframe #1 (which will NOT respond to closeWorkspace,
      //    simulating a silently dead browser tab whose WS didn't finish close handshake).
      const startedPlay = (await call('engine.play.start', {
        projectId: opened.project.id,
      })) as { play: { target: { sessionId: string; targetId: string } } };
      const gameTarget1 = startedPlay.play.target;
      game1 = connectPage(backend, gameTarget1);
      await game1.request(engineWorkspaceResultService(gameTarget1.targetId), {
        kind: 'ready',
        id: 'game-ready-1',
        sessionId: gameTarget1.sessionId,
        targetId: gameTarget1.targetId,
        project: opened.project,
        target: {
          sessionId: gameTarget1.sessionId,
          targetId: gameTarget1.targetId,
          worldId: 'play-world-1',
          headed: true,
          width: 1576,
          height: 1584,
        },
      });

      // 3. Browser window closes mid-Play: editor1 disconnects while game1 never answers closeWorkspace!
      editor1.close();
      await vi.waitFor(
        async () => {
          const afterDisconnect = (await call('engine.workspace.get')) as {
            play: unknown;
            projectStatus: { phase: string };
          };
          expect(afterDisconnect.play).toBeNull();
          expect(afterDisconnect.projectStatus.phase).toBe('starting');
        },
        { timeout: 5_000 },
      );

      // 4. User reopens View URL: editor2 reconnects on the SAME backend without backend stop!
      editor2 = connectPage(backend, doc);
      await editor2.request(engineWorkspaceResultService(doc.targetId), {
        kind: 'ready',
        id: 'editor-ready-2',
        sessionId: doc.sessionId,
        targetId: doc.targetId,
        project: opened.project,
        target: {
          sessionId: doc.sessionId,
          targetId: doc.targetId,
          worldId: 'editor-world-2',
          headed: true,
          width: 1280,
          height: 720,
        },
      });

      // 5. Starting Play #2 succeeds cleanly without engine-workspace-target-busy or transport-lost!
      const startedPlay2 = (await call('engine.play.start', {
        projectId: opened.project.id,
      })) as { play: { target: { sessionId: string; targetId: string } } };
      expect(startedPlay2.play.target.targetId).not.toBe(gameTarget1.targetId);
      const gameTarget2 = startedPlay2.play.target;
      game2 = connectPage(backend, gameTarget2);
      game2.subscribe<{ kind: string; operation?: string; id: string }>(
        ENGINE_WORKSPACE_COMMAND_TOPIC,
        (cmd) => {
          if (cmd.kind === 'command' && cmd.operation === 'closeWorkspace') {
            void game2?.request(engineWorkspaceResultService(gameTarget2.targetId), {
              kind: 'result',
              id: cmd.id,
              sessionId: gameTarget2.sessionId,
              targetId: gameTarget2.targetId,
              ok: true,
              value: { cleanup: 'completed' },
            });
          }
        },
      );
      await game2.request(engineWorkspaceResultService(gameTarget2.targetId), {
        kind: 'ready',
        id: 'game-ready-2',
        sessionId: gameTarget2.sessionId,
        targetId: gameTarget2.targetId,
        project: opened.project,
        target: {
          sessionId: gameTarget2.sessionId,
          targetId: gameTarget2.targetId,
          worldId: 'play-world-2',
          headed: true,
          width: 1576,
          height: 1584,
        },
      });
      const runningState = (await call('engine.workspace.get')) as {
        play: { phase: string; target: { worldId: string } } | null;
      };
      expect(runningState.play?.phase).toBe('running');
      expect(runningState.play?.target.worldId).toBe('play-world-2');
    } finally {
      game2?.close();
      game1?.close();
      editor2?.close();
      editor1?.close();
      await viewClient.close();
      await fiber.dispose();
      await backend.dispose();
    }
  });

  it('6.1b clears stale Play on transport-lost project failure so project reopen recovers cleanly without backend stop', async () => {
    const root = await makeProjectDir('forgeax-r25-m2-play-reopen-');
    const backend = await createBackendHost({});
    const viewClient = backend.transport.connect({ kind: 'frontend', sourceId: 'view-frontend' });
    const fiber = backend.context.plugin(devKitWorkspacePlugin, {
      hostBinding: { backend },
      readyTimeoutMs: 120,
      viteServerFactory: async () => fakeServer(),
    });
    const call = (operation: string, args: Record<string, unknown> = {}) =>
      viewClient.request(ENGINE_WORKSPACE_CALL_SERVICE, { operation, args });

    let editor1: HostTransportClient | undefined;
    let game1: HostTransportClient | undefined;
    try {
      await fiber.await();
      const opened = (await call('engine.project.open', { root })) as {
        project: { id: string; root: string; name: string };
        projectStatus: { phase: string; document?: { sessionId: string; targetId: string } };
      };
      let doc!: { sessionId: string; targetId: string };
      await vi.waitFor(
        async () => {
          const current = (await call('engine.workspace.get')) as typeof opened;
          if (!current.projectStatus.document) throw new Error('waiting for starting document');
          doc = current.projectStatus.document;
        },
        { timeout: 10_000 },
      );

      editor1 = connectPage(backend, doc);
      await editor1.request(engineWorkspaceResultService(doc.targetId), {
        kind: 'ready',
        id: 'editor-ready-1',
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

      const startedPlay = (await call('engine.play.start', {
        projectId: opened.project.id,
      })) as { play: { target: { sessionId: string; targetId: string; url?: string } } };
      const gameTarget1 = startedPlay.play.target;
      const upstreamOrigin = gameTarget1.url ? new URL(gameTarget1.url).origin : undefined;
      game1 = connectPage(backend, gameTarget1);
      await game1.request(engineWorkspaceResultService(gameTarget1.targetId), {
        kind: 'ready',
        id: 'game-ready-1',
        sessionId: gameTarget1.sessionId,
        targetId: gameTarget1.targetId,
        project: opened.project,
        target: {
          sessionId: gameTarget1.sessionId,
          targetId: gameTarget1.targetId,
          worldId: 'play-world-1',
          headed: true,
          width: 1280,
          height: 720,
          // Simulate a DPR > 1 proxied iframe echoing the View shell origin.
          url: 'http://127.0.0.1:65435/game.html?forgeaxWorkspace=game&proxied=1',
        },
      });
      await vi.waitFor(
        async () => {
          const current = (await call('engine.workspace.get')) as {
            play: { target: { url?: string } } | null;
          };
          expect(current.play?.target.url).toBe(gameTarget1.url);
          if (upstreamOrigin !== undefined) {
            expect(new URL(current.play?.target.url ?? '').origin).toBe(upstreamOrigin);
          }
        },
        { timeout: 5_000 },
      );

      // Editor suffers transport-lost / page failure while Play is running.
      await editor1.request(engineWorkspaceResultService(doc.targetId), {
        kind: 'failed',
        id: 'editor-lost',
        sessionId: doc.sessionId,
        targetId: doc.targetId,
        error: {
          code: 'engine-workspace-page-lost',
          expected: 'the Engine workspace browser page to remain connected',
          hint: 'The headed page was destroyed or navigated away.',
          detail: { reason: 'transport-lost', cleanup: 'unconfirmed' },
        },
      });

      await vi.waitFor(
        async () => {
          const failed = (await call('engine.workspace.get')) as { play: unknown };
          expect(failed.play).toBeNull();
        },
        { timeout: 5_000 },
      );

      // Reopening project succeeds cleanly without backend stop!
      const reopened = (await call('engine.project.open', { root })) as {
        project: { id: string };
        play: unknown;
      };
      expect(reopened.project.id).toBe(opened.project.id);
      expect(reopened.play).toBeNull();
    } finally {
      game1?.close();
      editor1?.close();
      await viewClient.close();
      await fiber.dispose();
      await backend.dispose();
    }
  });

  it('6.2 waits for headed Play canvas extent frame alignment before resolving and wires helper in game-main.ts', async () => {
    const { waitForWorkspacePlayExtentFrame } = await import('../host/frontend.js');

    // Simulate a canvas initially at 1280x720 with frame 1 at 1280x720 that resizes to 1576x1584 on layout.
    const listeners = new Map<string, Set<() => void>>();
    const canvas = {
      width: 1280,
      height: 720,
      forgeaxFrameProgress: {
        submitted: {
          frameId: 1,
          worldIdentity: 'world-play-1',
          displayMapping: { camera: { view: [] }, width: 1280, height: 720 },
        },
      },
      addEventListener(type: string, listener: () => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type: string, listener: () => void) {
        listeners.get(type)?.delete(listener);
      },
      dispatch(type: string) {
        for (const listener of [...(listeners.get(type) ?? [])]) listener();
      },
    };

    let syncCalls = 0;
    const syncCanvas = () => {
      syncCalls += 1;
      // On the second layout sync tick, container finishes laying out to 1576x1584.
      if (syncCalls >= 2) {
        canvas.width = 1576;
        canvas.height = 1584;
      }
    };

    let settled = false;
    const waiting = waitForWorkspacePlayExtentFrame(
      canvas as unknown as Parameters<typeof waitForWorkspacePlayExtentFrame>[0],
      'world-play-1',
      syncCanvas,
      {
        headed: true,
        timeoutMs: 2_000,
        scheduleFrame: (cb) => {
          const timer = setTimeout(() => cb(performance.now()), 5);
          return timer as unknown as number;
        },
        cancelFrame: (id) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
      },
    ).then((extent) => {
      settled = true;
      return extent;
    });

    // Wait for layout sync to resize canvas to 1576x1584 (frame is still 1280x720 -> mismatch!).
    await new Promise((r) => setTimeout(r, 30));
    expect(canvas.width).toBe(1576);
    expect(canvas.height).toBe(1584);
    expect(settled).toBe(false);

    // Emit frame 2 still at 1280x720 -> must NOT resolve yet!
    canvas.forgeaxFrameProgress.submitted = {
      frameId: 2,
      worldIdentity: 'world-play-1',
      displayMapping: { camera: { view: [] }, width: 1280, height: 720 },
    };
    canvas.dispatch('forgeax:frame-submitted');
    await new Promise((r) => setTimeout(r, 15));
    expect(settled).toBe(false);

    // Emit frame 3 matching 1576x1584 -> resolves immediately with aligned extent!
    canvas.forgeaxFrameProgress.submitted = {
      frameId: 3,
      worldIdentity: 'world-play-1',
      displayMapping: { camera: { view: [] }, width: 1576, height: 1584 },
    };
    canvas.dispatch('forgeax:frame-submitted');
    const resolved = await waiting;
    expect(resolved).toEqual({ width: 1576, height: 1584 });

    // Headless mode returns immediately without waiting for frames.
    const headlessStart = performance.now();
    const headlessExtent = await waitForWorkspacePlayExtentFrame(
      {
        width: 1280,
        height: 720,
        addEventListener() {},
        removeEventListener() {},
      } as unknown as Parameters<typeof waitForWorkspacePlayExtentFrame>[0],
      'world-headless',
      () => {},
      { headed: false, timeoutMs: 2_000 },
    );
    expect(performance.now() - headlessStart).toBeLessThan(50);
    expect(headlessExtent).toEqual({ width: 1280, height: 720 });

    // Also verify generated game-main.ts wires waitForWorkspacePlayExtentFrame.
    const root = await makeProjectDir('forgeax-r25-m2-game-main-extent-');
    const facts = await readProjectFacts(root);
    if (!facts.ok) throw facts.error;
    const backend = await createBackendHost({});
    try {
      const config = await createViteConfig(facts.value, 'serve', '/', {
        host: {
          backend,
          pages: new DevKitProjectPages(),
          workspace: {
            execution: 'preview',
            sessionId: 'sess-extent',
            targetId: 'target-extent',
            admissionToken: 'token-extent',
          },
        },
      });
      if (!config.root) throw new Error('expected generated serve root');
      const gameMain = await readFile(resolve(config.root, 'game-main.ts'), 'utf8');
      expect(gameMain).toContain('waitForWorkspacePlayExtentFrame');
      expect(gameMain).toContain('waitForWorkspacePlayFirstFrame');
    } finally {
      await backend.dispose();
    }
  });

  it('6.3 waits for a ready completed frame before reporting Play ready and respects abort', async () => {
    const { waitForWorkspacePlayFirstFrame } = await import('../host/frontend.js');
    const listeners = new Map<string, Set<(event: Event) => void>>();
    const canvas = {
      width: 1280,
      height: 720,
      forgeaxFrameProgress: {} as {
        completed?: { worldIdentity?: string; presentation?: string };
      },
      addEventListener(type: string, listener: (event: Event) => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type: string, listener: (event: Event) => void) {
        listeners.get(type)?.delete(listener);
      },
      dispatch(type: string, detail: { worldIdentity?: string; presentation?: string }) {
        canvas.forgeaxFrameProgress.completed = detail;
        for (const listener of [...(listeners.get(type) ?? [])]) {
          listener({ detail } as unknown as Event);
        }
      },
    };

    let done = false;
    const waiting = waitForWorkspacePlayFirstFrame(
      canvas as unknown as Parameters<typeof waitForWorkspacePlayFirstFrame>[0],
      'play-world-ready',
      { timeoutMs: 2_000 },
    ).then((ok) => {
      done = true;
      return ok;
    });

    canvas.dispatch('forgeax:frame-completed', {
      worldIdentity: 'other-world',
      presentation: 'ready',
    });
    canvas.dispatch('forgeax:frame-completed', {
      worldIdentity: 'play-world-ready',
      presentation: 'pending',
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(done).toBe(false);

    canvas.dispatch('forgeax:frame-completed', {
      worldIdentity: 'play-world-ready',
      presentation: 'ready',
    });
    expect(await waiting).toBe(true);
    expect(
      await waitForWorkspacePlayFirstFrame(
        canvas as unknown as Parameters<typeof waitForWorkspacePlayFirstFrame>[0],
        'play-world-ready',
        { timeoutMs: 50 },
      ),
    ).toBe(true);

    const abortController = new AbortController();
    const abortedWait = waitForWorkspacePlayFirstFrame(
      canvas as unknown as Parameters<typeof waitForWorkspacePlayFirstFrame>[0],
      'play-world-aborted',
      { timeoutMs: 2_000, signal: abortController.signal },
    );
    abortController.abort();
    expect(await abortedWait).toBe(false);
  });
});
