import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createBackendHost } from '@forgeax/engine-devkit/host/backend';
import { afterEach, describe, expect, it, vi } from 'vitest';

const browserMocks = vi.hoisted(() => {
  let captureReady: string | null = null;
  let rootChildren = 1;
  let openShadowRoots = 1;
  let engineFrameId = 1;
  let canvasRendered = true;
  let adapterDevice = 'SwiftShader Device (LLVM)';
  let adapterAvailable = true;
  let rendererError: unknown = null;
  const canvasScreenshot = vi.fn(async (options?: { readonly style?: string }) => {
    const overlayHidden = options?.style?.includes('visibility: hidden') === true;
    return Buffer.from(canvasRendered || !overlayHidden ? 'canvas-rendered' : 'canvas-black');
  });
  const waitForCover = vi.fn(async () => undefined);
  const page = {
    on: vi.fn(),
    off: vi.fn(),
    goto: vi.fn(),
    waitForFunction: vi.fn(async (_predicate: unknown, value: unknown) => {
      if (
        value &&
        typeof value === 'object' &&
        'checkpoint' in value &&
        typeof value.checkpoint === 'string'
      )
        captureReady = value.checkpoint;
    }),
    waitForTimeout: vi.fn(),
    screenshot: vi.fn(async (options?: { readonly style?: string }) =>
      options?.style ? canvasScreenshot(options) : Buffer.from('compositor-png'),
    ),
    locator: vi.fn((_selector?: string) => ({
      waitFor: waitForCover,
      first: () => ({ boundingBox: async () => ({ x: 0, y: 0, width: 1280, height: 720 }) }),
    })),
    evaluate: vi.fn(async (callback: unknown) =>
      String(callback).includes('requestAdapter')
        ? {
            title: 'Persistent fixture',
            canvas: { width: 1280, height: 720 },
            domUi: { rootChildren, openShadowRoots, textWitness: rootChildren > 0 ? 'HUD' : '' },
            adapter: adapterAvailable ? { device: adapterDevice } : null,
            adapterError: adapterAvailable ? null : 'fixture adapter unavailable',
            engineFrameId,
            captureReady,
            fatalError: null,
            rendererError,
            userAgent: 'Chrome fixture',
          }
        : String(callback).includes('innerWidth')
          ? { width: 1280, height: 720 }
          : undefined,
    ),
  };
  const browser = {
    newPage: vi.fn(async () => page),
    version: vi.fn(() => '153.0.0.0'),
    once: vi.fn<(event: string, listener: () => void) => void>(),
    close: vi.fn(),
  };
  const server = {
    resolvedUrls: { local: ['http://127.0.0.1:43123/'] },
    listen: vi.fn(),
    close: vi.fn(),
  };
  return {
    page,
    canvasScreenshot,
    waitForCover,
    browser,
    server,
    launch: vi.fn(async () => browser),
    launchServer: vi.fn(async () => ({ once: vi.fn() })),
    createServer: vi.fn(async () => server),
    reset() {
      captureReady = null;
      rootChildren = 1;
      openShadowRoots = 1;
      engineFrameId = 1;
      canvasRendered = true;
      adapterDevice = 'SwiftShader Device (LLVM)';
      adapterAvailable = true;
      rendererError = null;
      for (const mock of [
        page.on,
        page.off,
        page.goto,
        page.waitForFunction,
        page.waitForTimeout,
        page.screenshot,
        page.locator,
        canvasScreenshot,
        waitForCover,
        page.evaluate,
        browser.newPage,
        browser.version,
        browser.once,
        browser.close,
        server.listen,
        server.close,
        this.launch,
        this.launchServer,
        this.createServer,
      ]) {
        mock.mockClear();
      }
    },
    setUiWitness(nextRootChildren: number, nextOpenShadowRoots: number) {
      rootChildren = nextRootChildren;
      openShadowRoots = nextOpenShadowRoots;
    },
    setCanvasRendered(nextCanvasRendered: boolean) {
      canvasRendered = nextCanvasRendered;
    },
    setAdapterDevice(value: string) {
      adapterDevice = value;
    },
    setAdapterAvailable(value: boolean) {
      adapterAvailable = value;
    },
    setRendererError(value: unknown) {
      rendererError = value;
    },
  };
});

const linux = vi.hoisted(() => ({
  accessSetpriv: vi.fn<(path: string) => Promise<void>>(),
  passwd: vi.fn<() => Promise<string>>(),
  chown: vi.fn<(path: string, uid: number, gid: number) => Promise<void>>(),
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    access: (path: string, mode?: number) =>
      path === '/usr/bin/setpriv' || path === '/bin/setpriv'
        ? linux.accessSetpriv(path)
        : fs.access(path, mode),
    readFile: (path: string, options?: BufferEncoding) =>
      path === '/etc/passwd' ? linux.passwd() : fs.readFile(path, options),
    chown: linux.chown,
  };
});

vi.mock('playwright', () => ({
  chromium: { launch: browserMocks.launch, launchServer: browserMocks.launchServer },
}));
vi.mock('vite', () => ({ createServer: browserMocks.createServer }));
vi.mock('../host.js', () => ({ createViteConfig: vi.fn(async () => ({})) }));
vi.mock('@forgeax/engine-image/parse-image', () => ({
  parseImage: (encoded: Uint8Array) => {
    const bytes = new Uint8Array(16 * 16 * 4);
    const rendered = Buffer.from(encoded).toString() !== 'canvas-black';
    for (let index = 0; index < 16 * 16; index += 1) {
      const value = rendered && index % 2 === 0 ? 255 : 0;
      bytes.set([value, 255 - value, value, 255], index * 4);
    }
    return { ok: true, value: { bytes, width: 16, height: 16 } };
  },
}));

import { browserLaunchArgs, createBrowserCapture } from '../browser-capture.js';
import { captureRenderFailure } from '../capture-render-failure.js';
import { launchChromiumBrowser, launchChromiumBrowserServer } from '../chromium-sandbox.js';
import { createViteConfig } from '../host.js';
import type { BrowserCarrierAdapter } from '../tools/display-carrier.js';

afterEach(() => {
  browserMocks.reset();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type PageHandler = (value: unknown) => void;
function pageHandler(event: string): PageHandler {
  const call = [...browserMocks.page.on.mock.calls].reverse().find(([name]) => name === event) as
    | [string, PageHandler]
    | undefined;
  if (call === undefined) throw new Error(`no ${event} listener`);
  return call[1];
}
function emitRequest(
  url: string,
  status: number | null,
  timing?: {
    startTime: number;
    requestStart: number;
    responseStart: number;
    responseEnd: number;
  },
) {
  const request = {
    url: () => url,
    resourceType: () => 'fetch',
    frame: () => undefined,
    failure: () => null,
    ...(timing === undefined ? {} : { timing: () => timing }),
  };
  pageHandler('request')(request);
  if (status !== null)
    pageHandler('response')({
      request: () => request,
      status: () => status,
      frame: () => undefined,
      headers: () => ({ 'server-timing': 'forgeax-freshness;dur=1.125, forgeax-freshness;dur=2' }),
    });
  return request;
}

describe('Chromium sandbox recovery', () => {
  it.each([
    {
      kind: 'browser',
      launch: launchChromiumBrowser,
      start: browserMocks.launch,
      error: 'Chromium sandboxing failed!',
    },
    {
      kind: 'server',
      launch: launchChromiumBrowserServer,
      start: browserMocks.launchServer,
      error: 'Failed to move to new namespace: PID namespaces supported',
    },
  ])('retries the same Chromium $kind after sandbox failure', async ({ launch, start, error }) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    start.mockRejectedValueOnce(new Error(error));
    const options = { channel: 'chrome', headless: true, args: ['--enable-unsafe-webgpu'] };

    await launch(options);

    expect(start).toHaveBeenCalledTimes(2);
    expect(start).toHaveBeenNthCalledWith(1, { ...options, chromiumSandbox: true });
    expect(start).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ ...options, chromiumSandbox: false }),
    );
  });
});

describe('software browser session', () => {
  it('gives Linux software rendering the whole readiness window during a release capture', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    expect(browserLaunchArgs('software', 'release', false)).toContain('--disable-gpu-watchdog');
    expect(browserLaunchArgs('hardware', 'release', false)).not.toContain('--disable-gpu-watchdog');
  });
  it.skipIf(process.geteuid === undefined).each([true, false])(
    'attempts a sandboxed browser child under Linux root (available=%s)',
    async (available) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      vi.spyOn(process, 'geteuid').mockReturnValue(0);
      vi.stubEnv('DISPLAY', undefined);
      vi.stubEnv('WAYLAND_DISPLAY', undefined);
      vi.stubEnv('SUDO_UID', undefined);
      vi.stubEnv('FORGEAX_TEST_BROWSER_SECRET', 'fixture');
      const root = await mkdtemp(resolve(tmpdir(), 'forgeax-root-sandbox-'));
      const executable = resolve(root, 'chrome');
      const capture = createBrowserCapture(root);
      const setpriv = available ? '/bin/setpriv' : '/usr/bin/setpriv';
      linux.accessSetpriv.mockImplementation(async (path) => {
        if (path !== setpriv) throw new Error('setpriv fixture not found');
      });
      linux.passwd.mockResolvedValue(
        'root:x:0:0::/root:/bin/sh\npwuser:x:1000:1000::/browser-fixture/pwuser:/bin/sh',
      );
      linux.chown.mockResolvedValue(undefined);
      if (!available) browserMocks.launch.mockRejectedValueOnce(new Error('namespace unavailable'));
      try {
        await Promise.all([
          writeFile(executable, ''),
          writeFile(
            resolve(root, 'forge.json'),
            '{"id":"privileged","name":"Privileged","schemaVersion":"3.0.0","roots":{}}',
          ),
          writeFile(resolve(root, 'package.json'), '{"name":"privileged"}'),
        ]);
        const opening = capture.open({
          browser: executable,
          backend: 'software',
          serverUrl: 'http://127.0.0.1:43123/',
        });
        if (available) {
          await expect(opening).resolves.toBeDefined();
        } else {
          await expect(opening).rejects.toMatchObject({
            code: 'browser-sandbox-root',
            detail: {
              browserStarted: false,
              reason: expect.stringContaining('namespace unavailable'),
            },
          });
        }
        expect(browserMocks.launch).toHaveBeenCalledOnce();
        const [launch] = browserMocks.launch.mock.calls[0] as unknown as [
          {
            executablePath: string;
            env: Record<string, string>;
            headless: boolean;
            chromiumSandbox: boolean;
          },
        ];
        expect(launch).toMatchObject({
          headless: true,
          chromiumSandbox: true,
          env: { FORGEAX_BROWSER_PROGRAM: executable, FORGEAX_BROWSER_UID: '1000' },
        });
        expect(launch.env.FORGEAX_TEST_BROWSER_SECRET).toBeUndefined();
        expect(linux.chown).toHaveBeenCalledWith(launch.env.FORGEAX_BROWSER_STATE, 1000, 1000);
        if (available) {
          const wrapper = await readFile(launch.executablePath, 'utf8');
          expect(launch.env.FORGEAX_BROWSER_SETPRIV).toBe(setpriv);
          expect(wrapper).toContain('exec "$FORGEAX_BROWSER_SETPRIV"');
          expect(wrapper).toContain('--clear-groups --no-new-privs');
          const onClose = browserMocks.browser.once.mock.calls[0];
          expect(onClose?.[0]).toBe('disconnected');
          await capture.close();
          onClose?.[1]();
        }
        await expect
          .poll(async () => {
            return readFile(launch.executablePath).then(
              () => true,
              () => false,
            );
          })
          .toBe(false);
      } finally {
        await capture.close();
        await rm(root, { recursive: true, force: true });
        const chowned = linux.chown.mock.lastCall?.[0];
        if (chowned !== undefined) await rm(dirname(chowned), { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.geteuid === undefined)(
    'captures after a Linux root sandbox setup failure',
    async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      vi.spyOn(process, 'geteuid').mockReturnValue(0);
      vi.stubEnv('DISPLAY', undefined);
      vi.stubEnv('WAYLAND_DISPLAY', undefined);
      vi.stubEnv('FORGEAX_TEST_BROWSER_SECRET', 'fixture');
      linux.accessSetpriv.mockResolvedValue(undefined);
      linux.passwd.mockResolvedValue('pwuser:x:1000:1000::/browser-fixture/pwuser:/bin/sh');
      linux.chown.mockRejectedValueOnce(
        Object.assign(new Error('unmapped identity'), { code: 'EINVAL' }),
      );
      const root = await mkdtemp(resolve(tmpdir(), 'forgeax-root-browser-recovery-'));
      const executable = resolve(root, 'chrome');
      const capture = createBrowserCapture(root);
      try {
        await Promise.all([
          writeFile(executable, ''),
          writeFile(
            resolve(root, 'forge.json'),
            '{"id":"recovery","name":"Recovery","schemaVersion":"3.0.0","roots":{}}',
          ),
          writeFile(resolve(root, 'package.json'), '{"name":"recovery"}'),
        ]);
        const session = await capture.open({
          browser: executable,
          backend: 'software',
          serverUrl: 'http://127.0.0.1:43123/',
        });
        const frame = await session.capture(undefined, { timeoutMs: 1000, waitMs: 0 });
        expect(frame.pixels.rendered).toBe(true);
        expect(await readFile(frame.output, 'utf8')).toBe('compositor-png');
        expect(browserMocks.launch).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            executablePath: executable,
            chromiumSandbox: false,
            env: expect.not.objectContaining({ FORGEAX_TEST_BROWSER_SECRET: expect.anything() }),
          }),
        );
      } finally {
        await capture.close();
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { message: 'probe-script-failed', elapsedMs: 0 },
    { message: 'Execution context was destroyed', elapsedMs: 120_001 },
  ])('does not retry startup failure outside its navigation budget: $message', async ({
    message,
    elapsedMs,
  }) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('DISPLAY', ':fixture');
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-probe-failure-'));
    const executable = resolve(root, 'chrome');
    const capture = createBrowserCapture(root);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1_000);
    const failure = new Error(message);
    browserMocks.page.evaluate.mockImplementationOnce(async () => {
      clock.mockReturnValue(1_000 + elapsedMs);
      throw failure;
    });
    try {
      await Promise.all([
        writeFile(executable, ''),
        writeFile(
          resolve(root, 'forge.json'),
          JSON.stringify({ id: 'probe', name: 'Probe', schemaVersion: '3.0.0', roots: {} }),
        ),
        writeFile(resolve(root, 'package.json'), JSON.stringify({ name: 'probe' })),
      ]);
      await expect(capture.open({ browser: executable, headless: true })).rejects.toBe(failure);
      expect(browserMocks.page.evaluate).toHaveBeenCalledTimes(1);
      expect(browserMocks.browser.close).toHaveBeenCalledTimes(1);
    } finally {
      await capture.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('returns a structured backend failure when auto has no adapter in either lane', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('DISPLAY', ':fixture');
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-no-adapter-'));
    const executable = resolve(root, 'chrome');
    await Promise.all([
      writeFile(executable, ''),
      writeFile(
        resolve(root, 'forge.json'),
        `${JSON.stringify({
          id: 'no-adapter',
          name: 'No Adapter',
          schemaVersion: '3.0.0',
          roots: {},
        })}\n`,
      ),
      writeFile(resolve(root, 'package.json'), `${JSON.stringify({ name: 'no-adapter' })}\n`),
    ]);
    browserMocks.setAdapterAvailable(false);
    const browser = createBrowserCapture(root);
    try {
      await expect(
        browser.open({ backend: 'auto', browser: executable, launchProfile: 'release' }),
      ).rejects.toMatchObject({
        code: 'browser-capture-backend-unavailable',
        detail: {
          requested: 'auto',
          actual: 'unknown',
          launchProfile: 'release',
          initialAdapterError: 'fixture adapter unavailable',
          fallbackAdapterError: 'fixture adapter unavailable',
        },
      });
      expect(browserMocks.launch).toHaveBeenCalledTimes(2);
      // The release page keeps the player's flags; only the software fallback adds
      // the unsafe flag that SwiftShader needs.
      expect(browserMocks.launch).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ args: expect.not.arrayContaining(['--enable-unsafe-webgpu']) }),
      );
      expect(browserMocks.launch).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ args: expect.arrayContaining(['--enable-unsafe-webgpu']) }),
      );
      expect(browserMocks.browser.close).toHaveBeenCalledTimes(2);
    } finally {
      await browser.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('forwards the exact borrowed Host to its owned project server', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('DISPLAY', ':fixture');
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-capture-host-'));
    const executable = resolve(root, 'chrome');
    const backend = await createBackendHost();
    const host = { backend, pairs: [] };
    const capture = createBrowserCapture(root);
    try {
      await Promise.all([
        writeFile(executable, ''),
        writeFile(
          resolve(root, 'forge.json'),
          JSON.stringify({ id: 'bound', name: 'Bound', schemaVersion: '3.0.0', roots: {} }),
        ),
        writeFile(resolve(root, 'package.json'), JSON.stringify({ name: 'bound' })),
      ]);
      const session = await capture.open({ host, browser: executable, headless: false });
      expect(createViteConfig).toHaveBeenLastCalledWith(
        expect.anything(),
        'serve',
        '/',
        expect.objectContaining({ host }),
      );
      await session.close();
      const client = backend.transport.connect();
      expect(client.connected).toBe(true);
      client.close();
    } finally {
      await capture.close();
      await backend.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps browser pointer-lock limitations observable without failing capture', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('DISPLAY', ':fixture');
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-pointer-lock-warning-'));
    const executable = resolve(root, 'chrome');
    await Promise.all([
      writeFile(executable, ''),
      writeFile(
        resolve(root, 'forge.json'),
        JSON.stringify({
          id: 'pointer-lock-warning',
          name: 'Pointer Lock Warning',
          schemaVersion: '3.0.0',
          roots: {},
        }),
      ),
      writeFile(resolve(root, 'package.json'), JSON.stringify({ name: 'pointer-lock-warning' })),
    ]);
    const capture = createBrowserCapture(root);
    try {
      const session = await capture.open({
        backend: 'auto',
        browser: executable,
        headless: true,
      });
      const consoleListener = browserMocks.page.on.mock.calls.find(
        ([event]) => event === 'console',
      )?.[1] as ((message: { type(): string; text(): string }) => void) | undefined;
      expect(consoleListener).toBeDefined();
      consoleListener?.({
        type: () => 'error',
        text: () =>
          'AppError: [AppError app-pointer-lock-failed] path: w3c; cause: WrongDocumentError: The root document of this element is not valid for pointer lock.',
      });
      expect(session.report()).toMatchObject({
        consoleErrors: [],
        inputWarnings: [expect.stringContaining('app-pointer-lock-failed')],
      });
      await session.close();
    } finally {
      await capture.close();
      await rm(root, { recursive: true, force: true });
    }
  });
  it('opens a single-html candidate directly with the release launch profile', async () => {
    browserMocks.setAdapterDevice('Hardware adapter');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('DISPLAY', ':fixture');
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-single-html-browser-'));
    const executable = resolve(root, 'chrome');
    const candidate = resolve(root, 'release', 'game-offline.html');
    await mkdir(resolve(root, 'release'), { recursive: true });
    await Promise.all([
      writeFile(executable, ''),
      writeFile(candidate, '<!doctype html><canvas></canvas>'),
      writeFile(
        resolve(root, 'forge.json'),
        `${JSON.stringify({
          id: 'single-html-browser-fixture',
          name: 'Single HTML Browser Fixture',
          schemaVersion: '3.0.0',
          roots: {},
        })}\n`,
      ),
      writeFile(
        resolve(root, 'package.json'),
        `${JSON.stringify({ name: 'single-html-browser-fixture' })}\n`,
      ),
      writeFile(resolve(root, 'main.ts'), 'export default {};\n'),
    ]);

    const browser = createBrowserCapture(root);
    const session = await browser.open({
      target: { kind: 'single-html', path: candidate },
      launchProfile: 'release',
      backend: 'hardware',
      browser: executable,
    });
    try {
      expect(browserMocks.createServer).not.toHaveBeenCalled();
      expect(browserMocks.launch).toHaveBeenCalledWith(
        expect.objectContaining({
          args: expect.not.arrayContaining(['--enable-unsafe-webgpu']),
        }),
      );
      expect(browserMocks.page.goto).toHaveBeenCalledWith(
        pathToFileURL(candidate).href,
        expect.objectContaining({ waitUntil: 'domcontentloaded' }),
      );
      expect(session.report()).toMatchObject({
        target: { kind: 'single-html', path: candidate },
        launchProfile: 'release',
      });
      emitRequest(pathToFileURL(candidate).href, 200);
      emitRequest('https://cdn.example.com/font.woff2', 200);
      emitRequest(pathToFileURL(resolve(root, 'release', 'late.bin')).href, null);
    } finally {
      await session.close();
      await browser.close();
    }
    const report = JSON.parse(await readFile(session.reportPath, 'utf8'));
    expect(report.ok).toBe(false);
    expect(report.requests).toMatchObject({ total: 3, okRequestCount: 2, https: 1, pending: 1 });
    expect(report.requests.notable.map(({ url }: { url: string }) => url)).toEqual([
      'https://cdn.example.com/font.woff2',
      pathToFileURL(resolve(root, 'release', 'late.bin')).href,
    ]);
    // HTTP 200 entries are stripped by default to keep run.json compact (<5 KB).
    expect(report.requests.entries).toBeUndefined();
  });

  it('reports a renderer error and a canvas that went flat after its witness as not rendered', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('DISPLAY', ':fixture');
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-renderer-error-'));
    const executable = resolve(root, 'chrome');
    await Promise.all([
      writeFile(executable, ''),
      writeFile(
        resolve(root, 'forge.json'),
        `${JSON.stringify({ id: 'renderer-error', name: 'Renderer Error', schemaVersion: '3.0.0', roots: {} })}\n`,
      ),
      writeFile(resolve(root, 'package.json'), `${JSON.stringify({ name: 'renderer-error' })}\n`),
      writeFile(resolve(root, 'main.ts'), 'export default {};\n'),
    ]);
    const session = await createBrowserCapture(root).open({
      backend: 'software',
      browser: executable,
      headless: false,
      deterministic: true,
      runId: 'renderer-error',
    });
    try {
      // The canvas witness is rendered; by the compositor image it is flat.
      browserMocks.canvasScreenshot
        .mockResolvedValueOnce(Buffer.from('canvas-rendered'))
        .mockResolvedValueOnce(Buffer.from('canvas-black'));
      const flat = await session.capture('flat', { purpose: 'observe' });
      expect(flat.pixels.rendered).toBe(false);
      expect(captureRenderFailure(flat)?.reason).toBe('flat-canvas');

      const submitFailed = {
        code: 'queue-submit-failed',
        message:
          'GPU validation: [Buffer "gpu-scene-material-table"] used in submit while destroyed',
        frame: 40,
        framesAgo: 1,
        count: 39,
      };
      browserMocks.setRendererError(submitFailed);
      const observed = await session.capture('observed', { purpose: 'observe' });
      expect(observed.pixels.rendered).toBe(true);
      expect(observed.runtime.rendererError).toEqual(submitFailed);
      expect(captureRenderFailure(observed)?.reason).toBe('renderer-error');
      const rejected = await session.capture('validated').then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(rejected).toMatchObject({
        code: 'browser-capture-runtime-failed',
        hint: expect.stringContaining(
          'GPU submit failed; the canvas is not presented (queue-submit-failed',
        ),
        detail: { reason: 'renderer-error', rendererError: submitFailed },
      });
    } finally {
      await session.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each([
    false,
    true,
  ])('keeps one page alive across ordered named checkpoint captures (timing=%s)', async (timingEnabled) => {
    vi.stubEnv('FORGEAX_WORKSPACE_TIMING', timingEnabled ? '1' : '0');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('DISPLAY', ':fixture');
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-software-session-'));
    const executable = resolve(root, 'chrome');
    await Promise.all([
      writeFile(executable, ''),
      writeFile(
        resolve(root, 'forge.json'),
        `${JSON.stringify({
          id: 'session-fixture',
          name: 'Session Fixture',
          schemaVersion: '3.0.0',
          roots: {},
        })}\n`,
      ),
      writeFile(resolve(root, 'package.json'), `${JSON.stringify({ name: 'session-fixture' })}\n`),
      writeFile(resolve(root, 'main.ts'), 'export default {};\n'),
    ]);

    const software = createBrowserCapture(root);
    const session = await software.open({
      backend: 'software',
      browser: executable,
      headless: false,
      deterministic: true,
      requireUi: true,
      runId: 'ordered-checkpoints',
    });
    expect(browserMocks.browser.newPage).toHaveBeenCalledWith(
      expect.objectContaining({ viewport: null }),
    );
    expect(browserMocks.launch).toHaveBeenCalledWith(
      expect.objectContaining({
        args: expect.not.arrayContaining(['--force-device-scale-factor=1']),
      }),
    );

    const timing = { startTime: 1000, requestStart: 2, responseStart: 7, responseEnd: -1 };
    const readyRequest = emitRequest(
      'http://127.0.0.1:43123/assets/ready.json?v=fixture&forgeaxBridge=owner-fixture',
      200,
      timing,
    );
    timing.responseEnd = 12;
    if (timingEnabled) pageHandler('requestfinished')(readyRequest);
    emitRequest(
      'http://127.0.0.1:43123/assets/hung.bin?forgeaxBridge=owner-fixture&v=fixture',
      null,
    );
    const first = await session.capture('spawn');
    expect(browserMocks.browser.close).not.toHaveBeenCalled();
    const second = await session.capture('boss-hit');
    expect(browserMocks.browser.newPage).toHaveBeenCalledTimes(1);
    // Per capture: canvas witness, compositor image, canvas witness after it.
    expect(browserMocks.page.screenshot).toHaveBeenCalledTimes(6);
    expect(browserMocks.canvasScreenshot).toHaveBeenCalledTimes(4);
    expect(browserMocks.waitForCover).toHaveBeenCalledTimes(2);
    expect(browserMocks.waitForCover.mock.invocationCallOrder[0]).toBeLessThan(
      browserMocks.page.screenshot.mock.invocationCallOrder[1] as number,
    );
    expect(browserMocks.waitForCover).toHaveBeenCalledWith({
      state: 'hidden',
      timeout: expect.any(Number),
    });
    expect(first.output).toMatch(/001-spawn\.png$/);
    expect(second.output).toMatch(/002-boss-hit\.png$/);
    expect(session.report().captures.map((capture) => capture.checkpoint)).toEqual([
      'spawn',
      'boss-hit',
    ]);

    await session.close();
    expect(browserMocks.browser.close).toHaveBeenCalledTimes(1);
    expect(browserMocks.server.close).toHaveBeenCalledTimes(1);
    const report = JSON.parse(await readFile(session.reportPath, 'utf8'));
    expect(JSON.stringify(report)).not.toContain('owner-fixture');
    if (timingEnabled) {
      expect(report.requests.entries).toHaveLength(2);
      expect(report.requests.entries[0]).toMatchObject({
        url: 'http://127.0.0.1:43123/assets/ready.json?v=fixture',
        timing,
        freshnessMs: 3.125,
      });
      expect(report.requests.entries[1].timing).toBeUndefined();
    } else {
      expect(report.requests.entries).toBeUndefined();
    }
    expect(report).toMatchObject({
      schemaVersion: '3.0.0',
      ok: true,
      runId: 'ordered-checkpoints',
      requests: {
        total: 2,
        failed: 0,
        resourceMisses: 0,
        pending: 1,
        notable: [
          { url: 'http://127.0.0.1:43123/assets/hung.bin?v=fixture', status: null, failed: false },
        ],
      },
      captures: [
        { index: 1, checkpoint: 'spawn', ok: true },
        { index: 2, checkpoint: 'boss-hit', ok: true },
      ],
    });

    const generic = createBrowserCapture(root);
    await expect(
      generic.open({ backend: 'hardware', browser: executable, requireUi: true }),
    ).rejects.toMatchObject({ code: 'browser-capture-backend-unavailable' });
    const autoSession = await generic.open({
      backend: 'auto',
      browser: executable,
      headless: true,
    });
    try {
      expect(browserMocks.launch).toHaveBeenLastCalledWith(
        expect.objectContaining({
          args: expect.arrayContaining([
            process.platform === 'win32'
              ? '--use-webgpu-adapter=swiftshader'
              : '--use-angle=swiftshader',
          ]),
        }),
      );
      expect(autoSession.report()).toMatchObject({
        backendRequested: 'auto',
        backend: 'software',
        fallbackReason: 'The browser selected a software adapter.',
      });
      expect(browserMocks.browser.newPage).toHaveBeenLastCalledWith(
        expect.objectContaining({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 }),
      );
    } finally {
      await generic.close();
    }
  });

  it('does not treat ShadowRoots outside the game UI root as mounted game UI', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('DISPLAY', ':fixture');
    browserMocks.setUiWitness(0, 15);
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-software-ui-witness-'));
    const executable = resolve(root, 'chrome');
    await Promise.all([
      writeFile(executable, ''),
      writeFile(
        resolve(root, 'forge.json'),
        `${JSON.stringify({
          id: 'ui-witness-fixture',
          name: 'UI Witness Fixture',
          schemaVersion: '3.0.0',
          roots: {},
        })}\n`,
      ),
      writeFile(
        resolve(root, 'package.json'),
        `${JSON.stringify({ name: 'ui-witness-fixture' })}\n`,
      ),
      writeFile(resolve(root, 'main.ts'), 'export default {};\n'),
    ]);

    const software = createBrowserCapture(root);
    const session = await software.open({
      backend: 'software',
      browser: executable,
      deterministic: true,
      requireUi: true,
    });
    try {
      await expect(session.capture('ready')).rejects.toMatchObject({
        code: 'browser-capture-ui-missing',
      });
      expect(session.report().captures).toEqual([
        expect.objectContaining({
          ok: false,
          runtime: expect.objectContaining({
            domUi: { rootChildren: 0, openShadowRoots: 15, textWitness: '' },
          }),
        }),
      ]);
    } finally {
      await session.close();
    }
  });

  it('reserves full composition for the settled capture within its original budget', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('DISPLAY', ':fixture');
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    browserMocks.setCanvasRendered(false);
    const screenshot = browserMocks.page.screenshot.getMockImplementation();
    if (screenshot === undefined)
      throw new Error('The screenshot fixture requires an implementation');
    browserMocks.page.screenshot.mockImplementation(async (options) => {
      if (options?.style) return browserMocks.canvasScreenshot(options);
      // Model the measured expensive software compositor without a wall-clock sleep.
      now += 100;
      return Buffer.from('compositor-png');
    });
    browserMocks.page.waitForTimeout.mockImplementation(async () => {
      now += 1;
      browserMocks.setCanvasRendered(true);
    });
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-settled-composition-'));
    const executable = resolve(root, 'chrome');
    await Promise.all([
      writeFile(executable, ''),
      writeFile(
        resolve(root, 'forge.json'),
        JSON.stringify({
          schemaVersion: '3.0.0',
          id: 'settled-capture',
          name: 'Settled',
          roots: {},
        }),
      ),
      writeFile(resolve(root, 'package.json'), '{"name":"settled-capture"}'),
      writeFile(resolve(root, 'main.ts'), 'export default {};\n'),
    ]);
    const browser = createBrowserCapture(root);
    try {
      const session = await browser.open({ backend: 'software', browser: executable });
      const capture = await session.capture(undefined, { timeoutMs: 150, waitMs: 10 });
      expect(capture.ok).toBe(true);
      expect(capture.pixels.rendered).toBe(true);
      expect(await readFile(capture.output, 'utf8')).toBe('compositor-png');
      expect(now).toBeLessThan(150);
      expect(
        browserMocks.page.screenshot.mock.calls.filter(([options]) => !options?.style),
      ).toHaveLength(1);
    } finally {
      await browser.close();
      browserMocks.page.screenshot.mockImplementation(screenshot);
      browserMocks.page.waitForTimeout.mockReset();
    }
  });

  it('does not treat visible page UI as proof that the game canvas rendered', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    browserMocks.page.waitForTimeout.mockImplementationOnce(async () => {
      now = 120_001;
    });
    vi.stubEnv('DISPLAY', ':fixture');
    browserMocks.setCanvasRendered(false);
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-software-canvas-witness-'));
    const executable = resolve(root, 'chrome');
    await Promise.all([
      writeFile(executable, ''),
      writeFile(
        resolve(root, 'forge.json'),
        `${JSON.stringify({
          id: 'canvas-witness-fixture',
          name: 'Canvas Witness Fixture',
          schemaVersion: '3.0.0',
          roots: {},
        })}\n`,
      ),
      writeFile(
        resolve(root, 'package.json'),
        `${JSON.stringify({ name: 'canvas-witness-fixture' })}\n`,
      ),
      writeFile(resolve(root, 'main.ts'), 'export default {};\n'),
    ]);

    const software = createBrowserCapture(root);
    const session = await software.open({
      backend: 'software',
      browser: executable,
      deterministic: true,
      requireUi: true,
    });
    try {
      await expect(session.capture('ready')).rejects.toMatchObject({
        code: 'browser-capture-runtime-failed',
      });
      expect(session.report().captures).toEqual([
        expect.objectContaining({
          ok: false,
          pixels: expect.objectContaining({ rendered: false }),
        }),
      ]);
      const observed = await session.capture('ready', { purpose: 'observe' });
      expect(observed).toMatchObject({ ok: true, pixels: { rendered: false } });
      expect(session.report().captures.map((capture) => capture.ok)).toEqual([false, true]);
      expect(browserMocks.page.screenshot).toHaveBeenCalled();
      expect(browserMocks.canvasScreenshot).toHaveBeenCalledWith(
        expect.objectContaining({ style: expect.stringContaining('visibility: hidden') }),
      );
    } finally {
      await session.close();
    }
  });

  it('attaches a borrowed carrier without preparing a private browser or display', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    if (process.geteuid !== undefined) vi.spyOn(process, 'geteuid').mockReturnValue(0);
    vi.stubEnv('DISPLAY', undefined);
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-borrowed-carrier-'));
    await Promise.all([
      writeFile(
        resolve(root, 'forge.json'),
        `${JSON.stringify({ id: 'borrowed-carrier-fixture', name: 'Borrowed carrier fixture', schemaVersion: '3.0.0', roots: {} })}\n`,
      ),
      writeFile(resolve(root, 'package.json'), '{"name":"borrowed-carrier-fixture"}\n'),
    ]);
    const target = {
      leaseId: 'lease-1',
      targetId: 'target-7',
      kind: 'browser-page',
      surfaceId: 'surface-7',
      run: { serviceId: 'engine-service', runId: 'run-1' },
      generation: 3,
      width: 1280,
      height: 720,
      gpu: 'software' as const,
    };
    const close = vi.fn(async () => undefined);
    const carrier = {
      select: vi.fn(async (request: unknown) => {
        expect(request).toMatchObject({
          run: target.run,
          generation: target.generation,
          headless: false,
          gpu: 'software',
          width: target.width,
          height: target.height,
          url: 'http://127.0.0.1:43123/',
        });
        return { carrier: 'borrowed' as const, target, release: close };
      }),
      attach: vi.fn(async () => ({
        page: browserMocks.page,
        target,
        execution: {
          kind: 'page' as const,
          ownerPage: browserMocks.page,
          realm: browserMocks.page,
        },
        close,
      })),
    } as unknown as BrowserCarrierAdapter;
    const browser = createBrowserCapture(root);
    const session = await browser.open({
      backend: 'software',
      headless: false,
      serverUrl: 'http://127.0.0.1:43123/',
      carrier,
      carrierRun: target.run,
      carrierGeneration: target.generation,
    });
    try {
      expect(carrier.select).toHaveBeenCalledTimes(1);
      expect(carrier.attach).toHaveBeenCalledTimes(1);
      expect(browserMocks.launch).not.toHaveBeenCalled();
      expect(session.report()).toMatchObject({
        carrier: 'borrowed',
        carrierTarget: target,
        browser: { executable: 'borrowed-carrier' },
      });
    } finally {
      await session.close();
      expect(close).toHaveBeenCalledTimes(1);
      expect(browserMocks.page.off).toHaveBeenCalledTimes(5);
      await browser.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps frame navigation scoped and clips its canvas from the owner compositor', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('DISPLAY', ':fixture');
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-borrowed-frame-'));
    const executable = resolve(root, 'chrome');
    await Promise.all([
      writeFile(executable, ''),
      writeFile(
        resolve(root, 'forge.json'),
        `${JSON.stringify({ id: 'borrowed-frame-fixture', name: 'Borrowed frame fixture', schemaVersion: '3.0.0', roots: {} })}\n`,
      ),
      writeFile(resolve(root, 'package.json'), '{"name":"borrowed-frame-fixture"}\n'),
    ]);
    const target = {
      leaseId: 'lease-frame-1',
      targetId: 'target-frame-7',
      kind: 'view-iframe',
      surfaceId: 'display-frame',
      run: { serviceId: 'engine-service', runId: 'frame-run-1' },
      generation: 4,
      width: 320,
      height: 240,
      gpu: 'software' as const,
    };
    const frameSurfaceScreenshot = vi.fn(async () => Buffer.from('compositor-png'));
    const frame = {
      goto: vi.fn(async () => undefined),
      waitForFunction: vi.fn(async () => undefined),
      waitForTimeout: vi.fn(async () => undefined),
      page: vi.fn(() => browserMocks.page),
      locator: vi.fn((selector: string) =>
        selector === 'canvas'
          ? {
              first: () => ({
                boundingBox: async () => ({ x: 120, y: 80, width: 320, height: 240 }),
              }),
            }
          : { screenshot: frameSurfaceScreenshot, waitFor: browserMocks.waitForCover },
      ),
      evaluate: vi.fn(async (callback: unknown) =>
        String(callback).includes('requestAdapter')
          ? {
              title: 'Frame fixture',
              canvas: { width: 320, height: 240 },
              domUi: { rootChildren: 1, openShadowRoots: 1, textWitness: 'HUD' },
              adapter: { device: 'SwiftShader Frame Device' },
              adapterError: null,
              engineFrameId: 4,
              captureReady: 'true',
              fatalError: null,
              userAgent: 'Chrome Frame fixture',
            }
          : undefined,
      ),
    };
    browserMocks.page.locator.mockImplementation(
      (selector?: string) =>
        (selector === '#display-frame'
          ? {
              count: vi.fn(async () => 1),
              elementHandle: vi.fn(async () => ({
                evaluate: vi.fn(async () => ({
                  tagName: 'IFRAME',
                  id: 'display-frame',
                  leaseId: target.leaseId,
                  generation: String(target.generation),
                })),
                contentFrame: vi.fn(async () => frame),
                dispose: vi.fn(async () => undefined),
              })),
              screenshot: frameSurfaceScreenshot,
            }
          : {
              first: () => ({
                boundingBox: async () => ({ x: 0, y: 0, width: 1280, height: 720 }),
              }),
            }) as never,
    );
    const close = vi.fn(async () => undefined);
    const carrier = {
      select: vi.fn(async () => ({ carrier: 'borrowed' as const, target, release: close })),
      attach: vi.fn(async () => ({
        page: browserMocks.page,
        target,
        execution: {
          kind: 'frame' as const,
          ownerPage: browserMocks.page,
          realm: frame,
          surfaceSelector: '#display-frame',
        },
        close,
      })),
    } as unknown as BrowserCarrierAdapter;
    const browser = createBrowserCapture(root);
    const session = await browser.open({
      backend: 'software',
      browser: executable,
      headless: false,
      deterministic: true,
      width: target.width,
      height: target.height,
      serverUrl: 'http://127.0.0.1:43123/?forgeaxBridge=owner-token',
      carrier,
      carrierRun: target.run,
      carrierGeneration: target.generation,
    });
    try {
      expect(session.page).toBe(browserMocks.page);
      // The live owner token reaches the carrier frame but no report or public URL.
      expect(frame.goto).toHaveBeenCalledWith(
        'http://127.0.0.1:43123/?forgeaxBridge=owner-token&forgeaxCapture=1',
        expect.objectContaining({ waitUntil: 'domcontentloaded' }),
      );
      expect(session.url).toBe('http://127.0.0.1:43123/?forgeaxCapture=1');
      expect(session.report().url).toBe('http://127.0.0.1:43123/?forgeaxCapture=1');
      expect(browserMocks.page.goto).not.toHaveBeenCalled();
      const capture = await session.capture('true');
      expect(capture.ok).toBe(true);
      expect(frameSurfaceScreenshot).toHaveBeenCalled();
      // The canvas witness before and after the compositor image.
      expect(browserMocks.page.screenshot).toHaveBeenCalledTimes(2);
      for (const call of browserMocks.page.screenshot.mock.calls)
        expect(call[0]).toMatchObject({
          clip: { x: 120, y: 80, width: 320, height: 240 },
          style: expect.stringContaining('visibility: hidden'),
        });
    } finally {
      await session.close();
      expect(close).toHaveBeenCalledTimes(1);
      await browser.close();
      await rm(root, { recursive: true, force: true });
      browserMocks.page.locator.mockImplementation(
        () =>
          ({
            waitFor: browserMocks.waitForCover,
            first: () => ({ boundingBox: async () => ({ x: 0, y: 0, width: 1280, height: 720 }) }),
          }) as never,
      );
    }
  });

  it('evicts the rejected hardware browser and caches software fallback across retained auto reloads', async () => {
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-retained-auto-'));
    const executable = resolve(root, 'chrome');
    await Promise.all([
      writeFile(executable, ''),
      writeFile(
        resolve(root, 'forge.json'),
        `${JSON.stringify({
          id: 'retained-auto',
          name: 'Retained Auto',
          schemaVersion: '3.0.0',
          roots: {},
        })}\n`,
      ),
      writeFile(resolve(root, 'package.json'), `${JSON.stringify({ name: 'retained-auto' })}\n`),
    ]);

    const launched: Array<{
      readonly close: ReturnType<typeof vi.fn>;
      readonly newContext: ReturnType<typeof vi.fn>;
      readonly args: readonly string[];
    }> = [];
    browserMocks.launch.mockImplementation((async (options?: {
      readonly args?: readonly string[];
    }) => {
      let connected = true;
      const close = vi.fn(async () => {
        connected = false;
      });
      const newContext = vi.fn(async () => ({
        newPage: vi.fn(async () => browserMocks.page),
        close: vi.fn(async () => undefined),
      }));
      const entry = { close, newContext, args: options?.args ?? [] };
      launched.push(entry);
      return {
        isConnected: () => connected,
        newContext,
        newPage: vi.fn(async () => browserMocks.page),
        version: vi.fn(() => '153.0.0.0'),
        once: vi.fn(),
        close,
      };
    }) as never);

    const capture = createBrowserCapture(root, { retainBrowser: true });
    try {
      const first = await capture.open({
        backend: 'auto',
        browser: executable,
        headless: true,
        serverUrl: 'http://127.0.0.1:43123/',
      });
      expect(launched).toHaveLength(2);
      // Rejected hardware browser was evicted and closed immediately instead of staying resident.
      expect(launched[0]?.close).toHaveBeenCalledTimes(1);
      expect(launched[1]?.close).toHaveBeenCalledTimes(0);
      await first.close();

      // Reloading with backend='auto' goes straight to the warm retained software browser.
      const second = await capture.open({
        backend: 'auto',
        browser: executable,
        headless: true,
        serverUrl: 'http://127.0.0.1:43123/',
      });
      expect(launched).toHaveLength(2);
      expect(launched[1]?.newContext).toHaveBeenCalledTimes(2);
      await second.close();

      await capture.close();
      expect(launched[1]?.close).toHaveBeenCalledTimes(1);
    } finally {
      await capture.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('latches the first WGSL warning without eviction by Invalid RenderPipeline spam and keeps run.json compact (<5 KB)', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.stubEnv('DISPLAY', ':fixture');
    const root = await mkdtemp(resolve(tmpdir(), 'forgeax-wgsl-latch-'));
    const executable = resolve(root, 'chrome');
    await Promise.all([
      writeFile(executable, ''),
      writeFile(
        resolve(root, 'forge.json'),
        `${JSON.stringify({ id: 'wgsl-latch', name: 'WGSL Latch', schemaVersion: '3.0.0', roots: {} })}\n`,
      ),
      writeFile(resolve(root, 'package.json'), `${JSON.stringify({ name: 'wgsl-latch' })}\n`),
      writeFile(resolve(root, 'main.ts'), 'export default {};\n'),
    ]);
    const browser = createBrowserCapture(root);
    const session = await browser.open({
      backend: 'software',
      browser: executable,
      headless: false,
      deterministic: true,
      runId: 'wgsl-latch',
    });
    try {
      // Simulate 250 HTTP 200 Vite module requests + 1 failed 404 request.
      for (let i = 0; i < 250; i++) {
        emitRequest(`http://127.0.0.1:43123/node_modules/.vite/deps/mod-${i}.js`, 200);
      }
      emitRequest('http://127.0.0.1:43123/assets/missing.png', 404);

      // Chromium/Dawn logs WGSL & WebGPU validation errors as console warnings.
      const onConsole = pageHandler('console');
      const wgslMsg = 'Error while parsing WGSL: :27:8 error: unresolved value "badUniform"';
      onConsole({ type: () => 'warning', text: () => wgslMsg, location: () => ({ url: '' }) });
      for (let i = 0; i < 20; i++) {
        onConsole({
          type: () => 'warning',
          text: () => '[Invalid RenderPipeline] is invalid.',
          location: () => ({ url: '' }),
        });
      }

      const rejected = await session.capture('frame').then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(rejected).toMatchObject({
        code: 'browser-capture-runtime-failed',
        hint: expect.stringContaining('unresolved value "badUniform"'),
        detail: {
          shaderError: {
            severity: 'shader-compile',
            message: wgslMsg,
            count: 21,
          },
        },
      });
    } finally {
      await session.close();
      await browser.close();
    }
    const rawReport = await readFile(session.reportPath, 'utf8');
    expect(Buffer.byteLength(rawReport)).toBeLessThan(5_000);
    const report = JSON.parse(rawReport);
    expect(report.ok).toBe(false);
    expect(report.shaderError).toMatchObject({
      severity: 'shader-compile',
      message: expect.stringContaining('unresolved value "badUniform"'),
      count: 21,
    });
    expect(report.requests).toMatchObject({
      total: 251,
      okRequestCount: 250,
      resourceMisses: 1,
    });
    expect(report.requests.entries).toBeUndefined();
    expect(report.requests.notable).toHaveLength(1);
    await rm(root, { recursive: true, force: true });
  });
});
