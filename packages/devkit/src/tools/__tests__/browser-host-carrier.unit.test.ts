import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixtures = vi.hoisted(() => {
  const capturePage = {
    on: vi.fn(),
    off: vi.fn(),
    goto: vi.fn(async () => undefined),
    waitForFunction: vi.fn(async () => ({ jsonValue: async () => true, dispose: async () => {} })),
    waitForTimeout: vi.fn(async () => undefined),
    locator: vi.fn(),
    evaluate: vi.fn(async () => ({ ok: true, result: { captureId: 'capture-1' } })),
    screenshot: vi.fn(async () => Buffer.from('capture-png')),
    close: vi.fn(async () => undefined),
  };
  const replayPage = {
    on: vi.fn(),
    goto: vi.fn(async () => undefined),
    waitForFunction: vi.fn(async () => ({ jsonValue: async () => true, dispose: async () => {} })),
    evaluate: vi.fn(async () => ({
      ok: true,
      result: {
        actualCarrier: 'headed-private',
        operationTiming: {},
        trace: { events: [] },
        captureId: 'capture-1',
        drawCalls: 1,
        committedDrawIndex: 0,
        nonBlackPixels: 1,
        actionTrace: [],
        tape: {},
        profile: {},
        capturePng: { uri: 'data:image/png;base64,Yw==', width: 640, height: 360 },
        png: { uri: 'data:image/png;base64,cA==', width: 640, height: 360 },
        manifest: {
          identity: { runId: 'preview-1', snapshotDigest: 'sha256:test' },
          artifacts: [],
        },
        artifacts: [],
      },
    })),
    screenshot: vi.fn(async () => Buffer.from('replay-png')),
    close: vi.fn(async () => undefined),
  };
  const captureBrowser = {
    newPage: vi.fn(async () => capturePage),
    close: vi.fn(async (): Promise<void> => undefined),
  };
  const replayBrowser = {
    newPage: vi.fn(async () => replayPage),
    close: vi.fn(async () => undefined),
  };
  let launchCount = 0;
  const browserServers: { kill: ReturnType<typeof vi.fn> }[] = [];
  const launchServer = vi.fn(async (_options?: unknown) => {
    const browser = launchCount++ === 0 ? captureBrowser : replayBrowser;
    const server = {
      wsEndpoint: () => (browser === captureBrowser ? 'ws://capture' : 'ws://replay'),
      kill: vi.fn(async () => {}),
    };
    browserServers.push(server);
    return server;
  });
  const connect = vi.fn(async (endpoint: string) =>
    endpoint === 'ws://capture' ? captureBrowser : replayBrowser,
  );
  const server = {
    httpServer: {
      address: vi.fn(() => ({ address: '127.0.0.1', family: 'IPv4', port: 43125 })),
    },
    listen: vi.fn(async () => undefined),
    transformRequest: vi.fn(async () => ({ code: 'fixture' })),
    close: vi.fn(async () => undefined),
  };
  const createServer = vi.fn(async () => server);
  const createViteConfig = vi.fn(async () => ({}));
  const readProjectFacts = vi.fn(async (root: string) => ({
    ok: true as const,
    value: { root, projectId: 'fixture', packageManager: 'pnpm' },
  }));
  const reset = () => {
    launchCount = 0;
    browserServers.length = 0;
    capturePage.on.mockReset();
    for (const mock of [
      capturePage.off,
      capturePage.goto,
      capturePage.waitForFunction,
      capturePage.waitForTimeout,
      capturePage.locator,
      capturePage.evaluate,
      capturePage.screenshot,
      capturePage.close,
      replayPage.on,
      replayPage.goto,
      replayPage.waitForFunction,
      replayPage.evaluate,
      replayPage.screenshot,
      replayPage.close,
      captureBrowser.newPage,
      captureBrowser.close,
      replayBrowser.newPage,
      replayBrowser.close,
      launchServer,
      connect,
      server.httpServer.address,
      server.listen,
      server.transformRequest,
      server.close,
      createServer,
      createViteConfig,
      readProjectFacts,
    ])
      mock.mockClear();
  };
  return {
    capturePage,
    replayPage,
    captureBrowser,
    replayBrowser,
    launchServer,
    connect,
    browserServers,
    server,
    createServer,
    createViteConfig,
    readProjectFacts,
    reset,
  };
});

vi.mock('playwright', () => ({
  chromium: {
    launchServer: fixtures.launchServer,
    connect: fixtures.connect,
  },
}));
vi.mock('vite', () => ({ createServer: fixtures.createServer }));
vi.mock('../../host.js', () => ({ createViteConfig: fixtures.createViteConfig }));
vi.mock('../../project.js', () => ({ readProjectFacts: fixtures.readProjectFacts }));
vi.mock('@forgeax/engine-devkit/preview', () => ({ createResourcePreviewReport: vi.fn() }));
vi.mock('@forgeax/engine-tool-runtime', () => ({
  createPreviewArtifactManifest: vi.fn((value) => value),
  validatePreviewArtifactManifest: vi.fn(() => ({ ok: true, value: {} })),
}));

import { runBrowserResourcePreviewHost } from '../browser-host.js';

beforeEach(() => {
  // These protocol fixtures represent the ordinary unprivileged owner.
  if (process.platform === 'linux') vi.spyOn(process, 'geteuid').mockReturnValue(1000);
});

afterEach(() => {
  fixtures.reset();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function fixtureRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'forgeax-browser-host-carrier-'));
  await mkdir(join(root, '.forgeax'), { recursive: true });
  return root;
}

const recipe = {
  presentation: 'visible',
  viewport: { width: 640, height: 360 },
  frames: 1,
} as never;
const snapshot = { revision: 1, digest: 'sha256:test' } as never;
const defaultResource = { kind: 'mesh', guid: 'mesh-default', size: 64 } as const;

describe('one-shot Browser Host lifecycle boundary', () => {
  it('awaits browser retirement already started by cancellation', async () => {
    const root = await fixtureRoot();
    const controller = new AbortController();
    let release!: () => void;
    const retirement = new Promise<void>((resolve) => {
      release = resolve;
    });
    fixtures.captureBrowser.close.mockImplementationOnce(() => retirement);
    fixtures.capturePage.evaluate.mockImplementationOnce(async () => {
      controller.abort();
      throw new Error('capture cancelled');
    });
    let settled = false;
    const pending = runBrowserResourcePreviewHost(
      root,
      recipe,
      snapshot,
      'preview-1',
      controller.signal,
      defaultResource,
      { publish: false },
    ).then((result) => {
      settled = true;
      return result;
    });
    try {
      await vi.waitFor(() => expect(fixtures.captureBrowser.close).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      release();
      expect((await pending).ok).toBe(false);
    } finally {
      release();
      await pending;
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retires private native processes even when their browser connection is already closed', async () => {
    const root = await fixtureRoot();
    fixtures.replayBrowser.close.mockRejectedValueOnce(new Error('Browser connection closed'));
    try {
      await runBrowserResourcePreviewHost(
        root,
        recipe,
        snapshot,
        'preview-1',
        new AbortController().signal,
        defaultResource,
        { publish: false },
      );
      expect(fixtures.browserServers).toHaveLength(2);
      for (const server of fixtures.browserServers) expect(server.kill).toHaveBeenCalledOnce();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not launch replay after cancellation during capture retirement', async () => {
    const root = await fixtureRoot();
    const controller = new AbortController();
    fixtures.captureBrowser.close.mockImplementationOnce(async () => {
      controller.abort();
    });
    try {
      const result = await runBrowserResourcePreviewHost(
        root,
        recipe,
        snapshot,
        'preview-1',
        controller.signal,
        defaultResource,
        { publish: false },
      );
      expect(result.ok).toBe(false);
      expect(fixtures.launchServer).toHaveBeenCalledOnce();
      expect(fixtures.browserServers[0]?.kill).toHaveBeenCalledOnce();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('retires the native owner and closes a late browser connection once', async () => {
    const root = await fixtureRoot();
    const controller = new AbortController();
    fixtures.connect.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          queueMicrotask(() => {
            resolve(fixtures.captureBrowser);
            controller.abort();
          });
        }),
    );
    try {
      const result = await runBrowserResourcePreviewHost(
        root,
        recipe,
        snapshot,
        'preview-1',
        controller.signal,
        defaultResource,
        { publish: false },
      );
      expect(result.ok).toBe(false);
      expect(fixtures.launchServer).toHaveBeenCalledOnce();
      expect(fixtures.captureBrowser.close).toHaveBeenCalledOnce();
      expect(fixtures.browserServers[0]?.kill).toHaveBeenCalledOnce();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    undefined,
    'chrome',
  ])('uses shared browser discovery unless channel is explicit: %s', async (channel) => {
    const root = await fixtureRoot();
    const executable = join(root, 'installed-chromium');
    await writeFile(executable, 'fixture browser');
    vi.stubEnv('FORGEAX_BROWSER_EXECUTABLE', executable);
    vi.stubEnv('FORGEAX_CHROME_CHANNEL', channel);
    try {
      const result = await runBrowserResourcePreviewHost(
        root,
        recipe,
        snapshot,
        'preview-1',
        new AbortController().signal,
        defaultResource,
        { publish: false },
      );
      expect(result.ok).toBe(true);
      expect(fixtures.launchServer).toHaveBeenCalledTimes(2);
      for (const [options] of fixtures.launchServer.mock.calls as unknown as [
        Record<string, unknown>,
      ][]) {
        if (channel === undefined) {
          expect(options.executablePath).toBe(executable);
          expect(options.channel).toBeUndefined();
        } else {
          expect(options.channel).toBe(channel);
          expect(options.executablePath).toBeUndefined();
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('reuses the Engine canvas image for resource previews', async () => {
    const root = await fixtureRoot();
    fixtures.capturePage.evaluate.mockResolvedValueOnce({
      ok: true,
      result: {
        captureId: 'capture-resource-1',
        capturePng: { uri: 'data:image/png;base64,Yw==', width: 64, height: 64 },
      },
    } as never);
    try {
      const result = await runBrowserResourcePreviewHost(
        root,
        { presentation: 'hidden', viewport: { width: 640, height: 360 }, frames: 1 } as never,
        snapshot,
        'preview-resource-1',
        new AbortController().signal,
        { kind: 'mesh', guid: 'mesh-1', size: 64 },
        { publish: false },
      );
      expect(result).toMatchObject({ ok: true });
      expect(fixtures.capturePage.screenshot).not.toHaveBeenCalled();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps the complete capture when a skinned material capability is logged as an error', async () => {
    const root = await fixtureRoot();
    fixtures.capturePage.on.mockImplementation(
      (event: string, listener: (message: unknown) => void) => {
        if (event !== 'console') return;
        listener({
          type: () => 'error',
          text: () =>
            '[RenderSystem.extract (material-skin-attr-missing)] MaterialSkinAttrMissingError: missing skin attributes',
          location: () => ({ url: '' }),
        });
      },
    );
    fixtures.capturePage.evaluate.mockImplementationOnce(async () => ({
      ok: true,
      result: {
        recipe,
        snapshot,
        trace: { events: ['renderer-created', 'world-updated', 'draw-submitted'] },
        captureId: 'capture-skin-1',
        actionTrace: [],
        tape: {
          runId: 'preview-skin-1',
          jsonUri: 'data:application/octet-stream;base64,Yw==',
          blobUri: 'data:application/octet-stream;base64,Yg==',
          byteLength: 1,
        },
        profile: {
          captureId: 'profile-skin-1',
          uri: 'data:application/json;base64,e30=',
        },
        capturePng: { uri: 'data:image/png;base64,Yw==', width: 640, height: 360 },
        executeDurationMs: 1,
        captureDurationMs: 1,
        appErrors: [],
      },
    }));
    try {
      const result = await runBrowserResourcePreviewHost(
        root,
        recipe,
        snapshot,
        'preview-skin-1',
        new AbortController().signal,
        { kind: 'material', guid: 'material-skin-1', size: 64 },
        { publish: false },
      );
      expect(result).toMatchObject({
        ok: true,
        value: { capabilityFailure: { code: 'tool-preview-capability-unavailable' } },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps unrelated console errors fatal beside a known skin capability error', async () => {
    const root = await fixtureRoot();
    fixtures.capturePage.on.mockImplementation(
      (event: string, listener: (message: unknown) => void) => {
        if (event !== 'console') return;
        const makeMessage = (text: string) => ({
          type: () => 'error',
          text: () => text,
          location: () => ({ url: '' }),
        });
        listener(
          makeMessage(
            '[RenderSystem.extract (material-skin-attr-missing)] MaterialSkinAttrMissingError: missing skin attributes',
          ),
        );
        listener(makeMessage('unrelated preview page failure'));
      },
    );
    try {
      const result = await runBrowserResourcePreviewHost(
        root,
        recipe,
        snapshot,
        'preview-skin-mixed-1',
        new AbortController().signal,
        { kind: 'material', guid: 'material-skin-mixed-1', size: 64 },
        { publish: false },
      );
      expect(result).toMatchObject({
        ok: false,
        error: {
          code: 'tool-preview-browser-host-failed',
          detail: { phase: 'capture-page-runtime' },
        },
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
