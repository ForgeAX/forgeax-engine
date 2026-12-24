import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { LIVE_BRIDGE_OWNER_PARAM } from '../live-bridge-url.js';

const fixtures = vi.hoisted(() => {
  const emitter = () => {
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    return {
      on(event: string, listener: (...args: unknown[]) => void) {
        const set = listeners.get(event) ?? new Set();
        set.add(listener);
        listeners.set(event, set);
        return this;
      },
      once(event: string, listener: (...args: unknown[]) => void) {
        const wrapped = (...args: unknown[]) => {
          listeners.get(event)?.delete(wrapped);
          listener(...args);
        };
        return this.on(event, wrapped);
      },
      off(event: string, listener: (...args: unknown[]) => void) {
        listeners.get(event)?.delete(listener);
        return this;
      },
      emit(event: string, ...args: unknown[]) {
        for (const listener of listeners.get(event) ?? []) listener(...args);
        return true;
      },
      setEncoding() {
        return this;
      },
    };
  };

  let closed = false;
  const page = {
    isClosed: vi.fn(() => closed),
    waitForFunction: vi.fn(
      async (_fn?: unknown, _arg?: unknown, _options?: { readonly timeout?: number }) => ({
        jsonValue: async () => true,
        dispose: async () => {},
      }),
    ),
    evaluate: vi.fn(async (): Promise<unknown> => 7),
    bringToFront: vi.fn(async () => undefined),
  };
  let consoleErrors: string[] = [];
  const reloadUrls: string[] = [];
  const session = {
    page,
    url: 'http://127.0.0.1:43129/',
    reportPath: '/tmp/run.json',
    capture: vi.fn(),
    reload: vi.fn(async (nextUrl: string) => {
      reloadUrls.push(nextUrl);
      // Clean in-place reload resets recorded console/page errors.
      consoleErrors = [];
    }),
    close: vi.fn(async () => {
      closed = true;
    }),
    report: vi.fn(() => ({
      backend: 'hardware' as const,
      carrier: 'private-browser' as const,
      pageErrors: [] as string[],
      consoleErrors,
    })),
  };
  const browser = {
    open: vi.fn(async () => {
      closed = false;
      return session;
    }),
    warmup: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
  };

  let nextReloadMode: 'ready' | 'syntax-error' = 'ready';
  const child = Object.assign(emitter(), {
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdout: emitter(),
    stderr: { pipe: vi.fn() },
    stdin: {
      writable: true,
      write: vi.fn((chunk: string) => {
        const msg = JSON.parse(chunk.trim()) as { type: string; generation: number };
        if (msg.type === 'reload') {
          queueMicrotask(() => {
            if (nextReloadMode === 'syntax-error') {
              child.stdout.emit(
                'data',
                `${JSON.stringify({
                  error:
                    'scriptable-pack-load-failed: SyntaxError in src/hero.ts:18:4: Unexpected token',
                  errorDetail: {
                    code: 'scriptable-pack-load-failed',
                    hint: 'SyntaxError in src/hero.ts:18:4: Unexpected token',
                    detail: { sourcePath: '/project/src/hero.ts', line: 18, column: 4 },
                  },
                  generation: msg.generation,
                })}\n`,
              );
            } else {
              child.stdout.emit(
                'data',
                `${JSON.stringify({
                  ready: true,
                  inPlace: true,
                  generation: msg.generation,
                  url: 'http://127.0.0.1:43129/',
                  inputPaths: ['/project/src/hero.ts'],
                  inputVersion: fixtures.diskVersion,
                })}\n`,
              );
            }
          });
        }
        return true;
      }),
    },
    kill: vi.fn(() => {
      child.exitCode = 0;
      child.emit('exit', 0, null);
      child.emit('close', 0, null);
      return true;
    }),
  });

  const spawn = vi.fn((_cmd: string, args: readonly string[]) => {
    child.exitCode = null;
    child.signalCode = null;
    const generation = Number(args[3]);
    queueMicrotask(() => {
      child.stdout.emit(
        'data',
        `${JSON.stringify({
          ready: true,
          generation,
          url: 'http://127.0.0.1:43129/',
          inputPaths: ['/project/src/hero.ts'],
          inputVersion: fixtures.diskVersion,
        })}\n`,
      );
    });
    return child;
  });

  const fixtures = {
    diskVersion: 'v1',
    setClosed(value: boolean) {
      closed = value;
    },
    setConsoleErrors(errs: string[]) {
      consoleErrors = errs;
    },
    setNextReloadMode(mode: 'ready' | 'syntax-error') {
      nextReloadMode = mode;
    },
    reloadUrls,
    page,
    session,
    browser,
    child,
    spawn,
    readLiveProjectInputs: vi.fn(async () => fixtures.diskVersion),
  };
  return fixtures;
});

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: fixtures.spawn,
}));
vi.mock('../browser-capture.js', () => ({
  createBrowserCapture: vi.fn(() => fixtures.browser),
  runtimeWitness: vi.fn(async () => ({
    fatalError: null,
    rendererError: null,
    canvas: { width: 1280, height: 720 },
  })),
}));
vi.mock('../live-project-inputs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../live-project-inputs.js')>()),
  readLiveProjectInputs: fixtures.readLiveProjectInputs,
}));
vi.mock('../project.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../project.js')>()),
  readProjectStartupTimeoutMs: vi.fn(async () => ({ ok: true, value: 10_000 })),
}));

const { runLiveDevDaemon } = await import('../live-dev.js');

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

async function httpJson(port: number, path: string, method: 'GET' | 'POST', body?: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { 'content-type': 'application/json', connection: 'close' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return res.json() as Promise<Record<string, unknown>>;
}

function connectBridge(port: number, token: string, worldIdentity: string) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/bridge?${LIVE_BRIDGE_OWNER_PARAM}=${token}`);
  ws.on('message', (raw) => {
    const msg = JSON.parse(String(raw)) as { id?: number; type?: string };
    if (msg.type === 'status' && msg.id !== undefined) {
      ws.send(JSON.stringify({ type: 'result', id: msg.id, payload: { worldIdentity } }));
    }
  });
  return ws;
}

function extractBridgeToken(url: string): string {
  return new URL(url).searchParams.get(LIVE_BRIDGE_OWNER_PARAM) ?? '';
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  vi.clearAllMocks();
  fixtures.browser.warmup.mockImplementation(async () => undefined);
  fixtures.page.waitForFunction.mockImplementation(async () => ({
    jsonValue: async () => true,
    dispose: async () => {},
  }));
  fixtures.diskVersion = 'v1';
  fixtures.setClosed(false);
  fixtures.reloadUrls.length = 0;
  fixtures.setConsoleErrors([]);
  fixtures.setNextReloadMode('ready');
});

describe('live-dev warm BrowserContext/Page reuse and structured error recovery', () => {
  it('reuses the warm session in place on warm edits, preserves syntax errors, and recovers without cold restart', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-live-warm-'));
    tempDirs.push(root);
    await mkdir(join(root, '.forgeax'), { recursive: true });
    const port = await freePort();

    let activeBridge: WebSocket | undefined;
    let worldSeq = 0;

    // Connect a bridge whenever the page opens or reloads with a fresh bridgeToken.
    fixtures.browser.open.mockImplementation(async (opts?: { serverUrl?: string }) => {
      const token = opts?.serverUrl ? extractBridgeToken(opts.serverUrl) : '';
      activeBridge?.close();
      activeBridge = connectBridge(port, token, `world-${++worldSeq}`);
      await new Promise<void>((done) => activeBridge?.once('open', () => done()));
      await new Promise((r) => setTimeout(r, 40));
      return fixtures.session;
    });
    fixtures.session.reload.mockImplementation(async (nextUrl: string) => {
      fixtures.reloadUrls.push(nextUrl);
      fixtures.setConsoleErrors([]);
      const token = extractBridgeToken(nextUrl);
      activeBridge?.close();
      activeBridge = connectBridge(port, token, `world-${++worldSeq}`);
      await new Promise<void>((done) => activeBridge?.once('open', () => done()));
      await new Promise((r) => setTimeout(r, 40));
    });

    const controller = new AbortController();
    const daemon = runLiveDevDaemon(root, port, join(root, '.forgeax/session.json'), {
      headless: true,
      signal: controller.signal,
    });

    try {
      await vi.waitFor(
        async () => {
          expect(await httpJson(port, '/status', 'GET')).toMatchObject({
            ok: true,
            value: { phase: 'ready', bridgeConnected: true },
          });
        },
        { timeout: 5_000 },
      );

      expect(fixtures.spawn).toHaveBeenCalledTimes(1);
      expect(fixtures.browser.open).toHaveBeenCalledTimes(1);
      expect(fixtures.session.close).not.toHaveBeenCalled();

      // 1. Warm 1-line edit -> in-place refresh reuses BOTH project host AND warm BrowserContext/Page!
      fixtures.setConsoleErrors(['stale previous console error']);
      fixtures.diskVersion = 'v2';
      const reloadRes = await httpJson(port, '/reload', 'POST');
      expect(reloadRes).toMatchObject({ ok: true, value: { phase: 'ready' } });

      // Child was NOT respawned, browser.open was NOT called again, session was NOT closed!
      expect(fixtures.spawn).toHaveBeenCalledTimes(1);
      expect(fixtures.browser.open).toHaveBeenCalledTimes(1);
      expect(fixtures.session.close).not.toHaveBeenCalled();
      expect(fixtures.session.reload).toHaveBeenCalledTimes(1);
      // Stale console errors were reset on in-place reload.
      expect(fixtures.session.report().consoleErrors).toEqual([]);

      // 2. Intentional TS syntax error -> preserves exact code, file path, line number, and message!
      fixtures.setNextReloadMode('syntax-error');
      fixtures.diskVersion = 'v3';
      const failedRes = await httpJson(port, '/reload', 'POST');
      expect(failedRes).toMatchObject({
        ok: false,
        error: {
          code: 'live-not-ready',
          detail: {
            errorDetail: {
              code: 'scriptable-pack-load-failed',
              detail: { sourcePath: '/project/src/hero.ts', line: 18, column: 4 },
            },
          },
        },
      });
      expect(String((failedRes.error as { hint?: string }).hint)).toContain('src/hero.ts:18:4');

      // 3. Fixing the syntax error recovers in-place WITHOUT respawning child or reopening browser!
      fixtures.setNextReloadMode('ready');
      fixtures.diskVersion = 'v4';
      const recovered = await httpJson(port, '/reload', 'POST');
      expect(recovered).toMatchObject({ ok: true, value: { phase: 'ready' } });
      expect(fixtures.spawn).toHaveBeenCalledTimes(1);
      expect(fixtures.browser.open).toHaveBeenCalledTimes(1);
      expect(fixtures.session.reload).toHaveBeenCalledTimes(2);
    } finally {
      activeBridge?.close();
      controller.abort();
      await daemon;
    }
  });

  it('fails fast on initial produce-failed without waiting for slow browser warmup and releases unused browser', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-live-failfast-'));
    tempDirs.push(root);
    await mkdir(join(root, '.forgeax'), { recursive: true });
    const port = await freePort();

    let releaseWarmup: (() => void) | undefined;
    fixtures.browser.warmup.mockImplementation(
      () =>
        new Promise<undefined>((resolveWarmup) => {
          releaseWarmup = () => resolveWarmup(undefined);
        }),
    );
    fixtures.spawn.mockImplementationOnce((_cmd: string, args: readonly string[]) => {
      fixtures.child.exitCode = null;
      fixtures.child.signalCode = null;
      const generation = Number(args[3]);
      queueMicrotask(() => {
        fixtures.child.stdout.emit(
          'data',
          `${JSON.stringify({
            error: 'produce-failed: WaveSet invalid-source',
            errorDetail: { code: 'produce-failed', hint: 'WaveSet invalid-source' },
            generation,
          })}\n`,
        );
      });
      return fixtures.child;
    });

    const controller = new AbortController();
    const daemon = runLiveDevDaemon(root, port, join(root, '.forgeax/session.json'), {
      headless: true,
      signal: controller.signal,
    });

    try {
      const startedAt = Date.now();
      await vi.waitFor(
        async () => {
          expect(await httpJson(port, '/status', 'GET')).toMatchObject({
            ok: true,
            value: { phase: 'failed' },
          });
        },
        { timeout: 3_000 },
      );
      // Settled into failed immediately without blocking on the pending browser warmup.
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      expect(fixtures.browser.open).not.toHaveBeenCalled();

      // When the in-flight warmup resolves later, the unused browser is released in the background.
      releaseWarmup?.();
      await vi.waitFor(() => {
        expect(fixtures.browser.close).toHaveBeenCalled();
      });
    } finally {
      releaseWarmup?.();
      controller.abort();
      await daemon;
    }
  });

  it('grants /look at least the 25s first-frame floor after a slow reload while honoring short explicit readyTimeoutMs', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-live-look-floor-'));
    tempDirs.push(root);
    await mkdir(join(root, '.forgeax'), { recursive: true });
    const port = await freePort();

    let activeBridge: WebSocket | undefined;
    let worldSeq = 0;
    const realDateNow = Date.now;
    let clockOffsetMs = 0;
    const dateNowSpy = vi
      .spyOn(Date, 'now')
      .mockImplementation(() => realDateNow() + clockOffsetMs);

    const startupOverlayTimeouts: number[] = [];
    fixtures.page.waitForFunction.mockImplementation(
      async (_fn: unknown, arg?: unknown, options?: { readonly timeout?: number }) => {
        if (arg === undefined) {
          startupOverlayTimeouts.push(options?.timeout ?? -1);
          const timeoutError = Object.assign(
            new Error(`page.waitForFunction: Timeout ${options?.timeout ?? 0}ms exceeded.`),
            { name: 'TimeoutError' },
          );
          throw timeoutError;
        }
        return { jsonValue: async () => true, dispose: async () => {} };
      },
    );

    fixtures.browser.open.mockImplementation(async (opts?: { serverUrl?: string }) => {
      const token = opts?.serverUrl ? extractBridgeToken(opts.serverUrl) : '';
      activeBridge?.close();
      activeBridge = connectBridge(port, token, `world-${++worldSeq}`);
      await new Promise<void>((done) => activeBridge?.once('open', () => done()));
      await new Promise((r) => setTimeout(r, 40));
      return fixtures.session;
    });
    fixtures.session.reload.mockImplementation(async (nextUrl: string) => {
      // Simulate an in-flight reload consuming 108.4s of the 120s /look readiness budget.
      clockOffsetMs += 108_407;
      fixtures.reloadUrls.push(nextUrl);
      fixtures.setConsoleErrors([]);
      const token = extractBridgeToken(nextUrl);
      activeBridge?.close();
      activeBridge = connectBridge(port, token, `world-${++worldSeq}`);
      await new Promise<void>((done) => activeBridge?.once('open', () => done()));
      await new Promise((r) => setTimeout(r, 40));
    });

    const controller = new AbortController();
    const daemon = runLiveDevDaemon(root, port, join(root, '.forgeax/session.json'), {
      headless: true,
      signal: controller.signal,
    });

    try {
      await vi.waitFor(
        async () => {
          expect(await httpJson(port, '/status', 'GET')).toMatchObject({
            ok: true,
            value: { phase: 'ready', bridgeConnected: true },
          });
        },
        { timeout: 5_000 },
      );

      // Trigger an edit reload and send /look with default 120s budget.
      fixtures.diskVersion = 'v2';
      const slowReloadLook = await httpJson(port, '/look', 'POST', {});
      expect(fixtures.session.reload).toHaveBeenCalledTimes(1);
      expect(slowReloadLook).toMatchObject({
        ok: false,
        error: { code: 'live-not-ready', detail: { startupWaited: true } },
      });
      // Remaining budget was ~11.6s, so the 25s first-frame floor must have been granted.
      expect(startupOverlayTimeouts[0]).toBe(25_000);

      // Short explicit readyTimeoutMs (500ms) must still be strictly respected without inflation.
      const shortLook = await httpJson(port, '/look', 'POST', { readyTimeoutMs: 500 });
      expect(shortLook).toMatchObject({
        ok: false,
        error: { code: 'live-not-ready', detail: { startupWaited: true } },
      });
      expect(startupOverlayTimeouts[1]).toBeGreaterThan(0);
      expect(startupOverlayTimeouts[1]).toBeLessThanOrEqual(500);
    } finally {
      dateNowSpy.mockRestore();
      activeBridge?.close();
      controller.abort();
      await daemon;
    }
  });

  it('publishes startupStage transitions on GET /status and clears startupStage on ready', async () => {
    const root = await mkdtemp(join(tmpdir(), 'forgeax-live-stages-'));
    tempDirs.push(root);
    await mkdir(join(root, '.forgeax'), { recursive: true });
    // Allow macOS FSEvents to flush setup directory creation before attaching the watcher.
    await new Promise((r) => setTimeout(r, 150));
    const port = await freePort();

    let activeBridge: WebSocket | undefined;
    let releaseBrowserOpen: (() => void) | undefined;
    const browserOpenEntered = new Promise<void>((resolve) => {
      fixtures.browser.open.mockImplementation(async (opts?: { serverUrl?: string }) => {
        resolve();
        await new Promise<void>((done) => {
          releaseBrowserOpen = done;
        });
        const token = opts?.serverUrl ? extractBridgeToken(opts.serverUrl) : '';
        activeBridge?.close();
        activeBridge = connectBridge(port, token, 'world-stage-1');
        await new Promise<void>((done) => activeBridge?.once('open', () => done()));
        await new Promise((r) => setTimeout(r, 40));
        return fixtures.session;
      });
    });

    let readySnapshot:
      | {
          phase?: string | undefined;
          startupStage?: string | undefined;
          bridgeConnected?: boolean | undefined;
        }
      | undefined;
    let resolveReady: (() => void) | undefined;
    const daemonReady = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });

    const controller = new AbortController();
    const daemon = runLiveDevDaemon(root, port, join(root, '.forgeax/session.json'), {
      headless: true,
      signal: controller.signal,
      onReady: (status) => {
        readySnapshot = status;
        resolveReady?.();
      },
    });

    try {
      await browserOpenEntered;
      const launchingStatus = await httpJson(port, '/status', 'GET');
      expect(launchingStatus).toMatchObject({
        ok: true,
        value: { phase: 'starting', startupStage: 'launching-browser' },
      });
      releaseBrowserOpen?.();

      await daemonReady;
      expect(readySnapshot).toMatchObject({ phase: 'ready', bridgeConnected: true });
      expect(readySnapshot?.startupStage).toBeUndefined();
    } finally {
      releaseBrowserOpen?.();
      activeBridge?.close();
      controller.abort();
      await daemon;
    }
  });
});
