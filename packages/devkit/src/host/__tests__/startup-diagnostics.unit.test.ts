import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { formatDiagnosticsHeader, parseUserAgentEnvironment } from '../startup-diagnostics.js';
import { hostStartupScript } from '../startup-source.js';

class MinimalElement {
  id = '';
  textContent = '';
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  inert = false;
  nodeType = 1;
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }
  addEventListener(): void {}
  removeEventListener(): void {}
  focus(): void {}
  blur(): void {}
}

function createStartupHarness(options: {
  readonly versions?: { readonly game: string; readonly engine: string };
  readonly nativeHost?: { readonly environment: () => Record<string, unknown> };
  readonly navigator?: Record<string, unknown>;
  readonly webgl?: { readonly renderer: string; readonly vendor: string; readonly version: string };
  readonly location?: { readonly href: string; readonly origin: string; readonly search?: string };
  readonly fetch?: (url: string, init?: unknown) => Promise<unknown>;
}) {
  const elements = new Map<string, MinimalElement>(
    [
      '#app',
      '#forgeax-loading',
      '#forgeax-loading-status',
      '#forgeax-loading-slow',
      '#forgeax-loading-reload',
      '#forgeax-fatal',
      '#forgeax-fatal-message',
      '#forgeax-fatal-details',
      '#forgeax-fatal-copy',
      '#forgeax-fatal-copy-status',
      '#forgeax-fatal-reload',
    ].map((id) => {
      const el = new MinimalElement();
      el.id = id.slice(1);
      return [id, el];
    }),
  );
  let copiedText = '';
  let lostContextCalls = 0;
  const document = {
    visibilityState: 'visible',
    documentElement: new MinimalElement(),
    querySelector: (selector: string) => elements.get(selector) ?? null,
    createElement: (tag: string) => {
      if (tag === 'canvas' && options.webgl !== undefined) {
        const webgl = options.webgl;
        return {
          getContext: (kind: string) =>
            kind === 'webgl2'
              ? {
                  RENDERER: 0x1f01,
                  VENDOR: 0x1f00,
                  VERSION: 0x1f02,
                  getExtension: (name: string) => {
                    if (name === 'WEBGL_debug_renderer_info') {
                      return { UNMASKED_RENDERER_WEBGL: 0x9246, UNMASKED_VENDOR_WEBGL: 0x9245 };
                    }
                    if (name === 'WEBGL_lose_context') {
                      return {
                        loseContext: () => {
                          lostContextCalls += 1;
                        },
                      };
                    }
                    return null;
                  },
                  getParameter: (param: number) => {
                    if (param === 0x9246 || param === 0x1f01) return webgl.renderer;
                    if (param === 0x9245 || param === 0x1f00) return webgl.vendor;
                    if (param === 0x1f02) return webgl.version;
                    return '';
                  },
                }
              : null,
        };
      }
      return new MinimalElement();
    },
  };
  const host =
    options.nativeHost === undefined
      ? undefined
      : {
          document,
          events: { addEventListener() {}, removeEventListener() {} },
          surface: () => elements.get('#app'),
          now: () => 0,
          visible: () => true,
          reducedMotion: true,
          reload: () => {},
          clipboard: {
            writeText: async (text: string) => {
              copiedText = text;
            },
          },
          environment: options.nativeHost.environment,
        };
  const nav =
    options.navigator === undefined
      ? undefined
      : {
          ...options.navigator,
          clipboard: {
            writeText: async (text: string) => {
              copiedText = text;
            },
          },
        };
  const windowListeners = new Map<string, Array<(event: unknown) => void>>();
  const sandbox: Record<string, unknown> = {
    host,
    document,
    window: {
      addEventListener(type: string, fn: (event: unknown) => void) {
        const list = windowListeners.get(type) ?? [];
        list.push(fn);
        windowListeners.set(type, list);
      },
      removeEventListener(type: string, fn: (event: unknown) => void) {
        const list = windowListeners.get(type);
        if (list) {
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        }
      },
    },
    HTMLElement: MinimalElement,
    Node: MinimalElement,
    URL,
    URLSearchParams,
    AbortController,
    location: options.location ?? {
      href: 'http://127.0.0.1:52379/',
      origin: 'http://127.0.0.1:52379',
      search: '',
    },
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    navigator: nav,
    performance: { now: () => 0 },
    matchMedia: () => ({ matches: true }),
    setTimeout,
    clearTimeout,
    Promise,
    console: { warn() {}, error() {} },
  };
  sandbox.globalThis = sandbox;
  const script = hostStartupScript(
    true,
    host === undefined ? 'undefined' : 'host',
    undefined,
    undefined,
    undefined,
    options.versions,
  );
  const startup = runInNewContext(script, sandbox) as {
    fail(reason: unknown): void;
    bindSession(session: string, backendKind?: string, adapterInfo?: unknown): void;
    inspect(): { readonly diagnostics: string };
    destroy(): void;
  };
  return {
    startup,
    details: () => elements.get('#forgeax-fatal-details')?.textContent ?? '',
    copy: async () => {
      await runInNewContext(
        '(async () => { const b = document.querySelector("#forgeax-fatal-copy"); })()',
        sandbox,
      );
      return copiedText;
    },
    getCopied: () => copiedText,
    getLostContextCalls: () => lostContextCalls,
    dispatchWindow(type: string, event: unknown) {
      for (const fn of [...(windowListeners.get(type) ?? [])]) fn(event);
    },
    sandbox,
    elements,
  };
}

describe('startup diagnostics environment parser and formatter', () => {
  it('classifies Mac Chrome, Android WebView, Huawei WebView, iOS WKWebView, and Safari accurately', () => {
    expect(
      parseUserAgentEnvironment(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36',
      ),
    ).toEqual({ os: 'macOS 10.15.7', runtime: 'Chrome 135.0.0.0' });

    expect(
      parseUserAgentEnvironment(
        'Mozilla/5.0 (Linux; Android 12; PGZ110 Build/SP1A.210812.016; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/97.0.4692.98 Mobile Safari/537.36',
      ),
    ).toEqual({ os: 'Android 12', device: 'PGZ110', runtime: 'Android WebView 97.0.4692.98' });

    expect(
      parseUserAgentEnvironment(
        'Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.6778.260 Mobile Safari/537.36 MicroMessenger/8.0.50',
      ),
    ).toEqual({
      os: 'Android 10',
      runtime: 'Android WebView 131.0.6778.260 (WeChat 8.0.50)',
    });

    expect(
      parseUserAgentEnvironment(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50',
      ),
    ).toEqual({
      os: 'iOS 17.6.1',
      device: 'iPhone',
      runtime: 'iOS WKWebView (WebKit 605.1.15) (WeChat 8.0.50)',
    });

    expect(
      parseUserAgentEnvironment(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1',
      ),
    ).toEqual({
      os: 'iOS 18.3',
      device: 'iPhone',
      runtime: 'Safari 18.3 (WebKit 605.1.15)',
    });
  });

  it('formats a compact 3-line header and omits empty lines', () => {
    expect(
      formatDiagnosticsHeader(
        { game: '0.2.0', engine: '0.7.2' },
        {
          os: 'Android 15 (API 35)',
          device: 'Xiaomi 23077RABDC',
          arch: 'arm64',
          runtime: 'Native (V8 13.4.114)',
          backend: 'Vulkan',
          gpu: 'Adreno (TM) 740',
          driver: 'Qualcomm (512.744.0)',
        },
      ),
    ).toBe(
      [
        'App: game 0.2.0 | engine 0.7.2',
        'Env: Android 15 (API 35) · Xiaomi 23077RABDC arm64 | Native (V8 13.4.114)',
        'GPU: Vulkan | Adreno (TM) 740 | Qualcomm (512.744.0)',
      ].join('\n'),
    );
    expect(formatDiagnosticsHeader(undefined, {})).toBe('');
  });
});

describe('hostStartupScript compact diagnostics integration', () => {
  it('renders a compact 3-line header on Android WebView, enriches via UA-CH, releases WebGL probe, and appends UA only on Copy', async () => {
    const ua =
      'Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36';
    const harness = createStartupHarness({
      versions: { game: '1.2.0', engine: '0.7.2' },
      navigator: {
        userAgent: ua,
        maxTouchPoints: 5,
        userAgentData: {
          getHighEntropyValues: async () => ({
            platform: 'Android',
            platformVersion: '15.0.0',
            model: '23077RABDC',
            architecture: 'arm',
            fullVersionList: [{ brand: 'Android WebView', version: '131.0.6778.260' }],
          }),
        },
      },
      webgl: {
        renderer: 'Adreno (TM) 740',
        vendor: 'Qualcomm',
        version: 'WebGL 2.0 (OpenGL ES 3.2 V@0744.0)',
      },
    });
    harness.startup.fail({ code: 'plugin-startup-failed', message: 'boom' });
    expect(harness.getLostContextCalls()).toBe(1);
    expect(harness.details()).toContain('App: game 1.2.0 | engine 0.7.2');
    expect(harness.details()).not.toContain('UA: Mozilla/5.0');

    await new Promise((resolve) => setTimeout(resolve, 20));
    const enriched = harness.details();
    expect(enriched).toContain(
      'Env: Android 15 · 23077RABDC arm64 | Android WebView 131.0.6778.260',
    );
    expect(enriched).toContain('GPU: gpu:off | Qualcomm Adreno (TM) 740 | V@0744.0');
    expect(enriched).toContain('Error plugin-startup-failed: boom');
    expect(enriched).not.toContain('UA: Mozilla/5.0');

    // Trigger copyDiagnostics via startup UI subscription (same handler as the Copy button).
    let copied = '';
    const navClip = (
      harness.sandbox.navigator as { clipboard: { writeText: (t: string) => Promise<void> } }
    ).clipboard;
    navClip.writeText = async (t: string) => {
      copied = t;
    };
    const copyScript = hostStartupScript(
      true,
      'undefined',
      undefined,
      undefined,
      {
        failure: {
          html: '<button>Copy</button>',
          script: 'globalThis.__copy = screen.copyDiagnostics;',
        },
      },
      { game: '1.2.0', engine: '0.7.2' },
    );
    const startupWithUi = runInNewContext(copyScript, harness.sandbox) as {
      fail(reason: unknown): void;
      destroy(): void;
    };
    startupWithUi.fail({ code: 'plugin-startup-failed', message: 'boom' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await (harness.sandbox.__copy as () => Promise<boolean>)();
    expect(copied).toContain('App: game 1.2.0 | engine 0.7.2');
    expect(copied).toContain('Env: Android 15 · 23077RABDC arm64 | Android WebView 131.0.6778.260');
    expect(copied).toContain(`UA: ${ua}`);
    startupWithUi.destroy();
    harness.startup.destroy();
  });

  it('renders native OS, device model, V8, and Vulkan driver info on native mobile host', () => {
    const harness = createStartupHarness({
      versions: { game: '0.9.0', engine: '0.7.2' },
      nativeHost: {
        environment: () => ({
          os: 'Android 15 (API 35)',
          device: 'Xiaomi 23077RABDC',
          arch: 'arm64',
          runtime: 'Native (V8 13.4.114)',
          backend: 'Vulkan',
          gpu: 'Adreno (TM) 740',
          driver: 'Qualcomm Technologies Inc. Adreno Vulkan Driver (512.744.0)',
        }),
      },
    });
    harness.startup.fail(new Error('native asset missing'));
    const text = harness.details();
    expect(text).toContain('App: game 0.9.0 | engine 0.7.2');
    expect(text).toContain(
      'Env: Android 15 (API 35) · Xiaomi 23077RABDC arm64 | Native (V8 13.4.114)',
    );
    expect(text).toContain(
      'GPU: Vulkan | Adreno (TM) 740 | Qualcomm Technologies Inc. Adreno Vulkan Driver (512.744.0)',
    );
    expect(text).toContain('Error: native asset missing');
    harness.startup.destroy();
  });

  it('deduplicates Apple Inc. vendor on iOS WKWebView Apple GPU renderer', () => {
    const harness = createStartupHarness({
      versions: { game: '0.7.2', engine: '0.7.2' },
      navigator: {
        userAgent:
          'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148',
        maxTouchPoints: 5,
      },
      webgl: {
        renderer: 'Apple GPU',
        vendor: 'Apple Inc.',
        version: 'WebGL 2.0',
      },
    });
    harness.startup.fail(new Error('ios startup failure'));
    const text = harness.details();
    expect(text).toContain('Env: iOS 18.7 · iPhone | iOS WKWebView (WebKit 605.1.15)');
    expect(text).toContain('GPU: gpu:off | Apple GPU');
    expect(text).not.toContain('Apple Inc. Apple GPU');
    harness.startup.destroy();
  });

  it('omits blank separator lines, compacts failing fibers, and cleans Windows ANGLE D3D11 renderer', () => {
    const harness = createStartupHarness({
      versions: { game: '0.7.2', engine: '0.7.2' },
      navigator: {
        userAgent:
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
      },
      webgl: {
        renderer:
          'ANGLE (Intel, Intel(R) UHD Graphics 630 (0x00003E98) Direct3D11 vs_5_0 ps_5_0, D3D11)',
        vendor: 'Google Inc. (Intel)',
        version: 'WebGL 2.0 (OpenGL ES 3.0 Chromium)',
      },
    });
    harness.startup.fail({
      code: 'plugin-startup-failed',
      expected: 'the root and all required startup descendants to become ACTIVE',
      hint: 'inspect native dependencies and repair the owner',
      detail: {
        guid: 'forgeax:project-root',
        reason: 'failed',
        cleanup: 'completed',
        cause: new Error('simulated startup failure'),
        fibers: [
          { uid: 16, name: 'forgeax:project-root', state: 'loading', missingServices: [] },
          {
            uid: 17,
            name: 'empty/scene',
            state: 'failed',
            origin: {
              guid: '0c5bf4c1-bbd0-58e6-8ac9-1347fd716b81',
              program: 'project:assets/scene-owner.pack.ts#sceneOwner',
              evidence: {
                kind: 'publication',
                publication: { digest: 'sha256:40ea123831c286e0f39cf2cfff7eddbfe72d4b8a' },
              },
            },
            missingServices: [],
          },
        ],
      },
    });
    const text = harness.details();
    const lines = text.split('\n');
    expect(lines).not.toContain('');
    expect(text).toContain('GPU: gpu:off | Intel(R) UHD Graphics 630 | ANGLE D3D11');
    expect(text).not.toContain('vs_5_0');
    expect(text).toContain('detail.cause: Error: simulated startup failure');
    expect(text).toContain('fiber: empty/scene [failed] (assets/scene-owner.pack.ts#sceneOwner)');
    expect(text).not.toContain('sha256:');
    expect(text).not.toContain('detail.fibers[0]');
    expect(text).not.toContain('detail.guid: forgeax:project-root');
    expect(lines.length).toBeLessThanOrEqual(7);
    harness.startup.destroy();
  });

  it('shortens same-origin script URLs and probes MIME mismatch / HTTP status on ScriptResourceError', async () => {
    const mimeHarness = createStartupHarness({
      versions: { game: '0.7.2', engine: '0.7.2' },
      fetch: async () => ({
        ok: true,
        status: 200,
        statusText: 'OK',
        headers: {
          get: (k: string) =>
            k.toLowerCase() === 'content-type' ? 'text/html; charset=utf-8' : null,
        },
      }),
    });
    mimeHarness.dispatchWindow('error', {
      target: {
        tagName: 'SCRIPT',
        src: 'http://127.0.0.1:52379/assets/engine-dcc0632e.js?forgeax-startup-version=abc',
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const mimeText = mimeHarness.details();
    expect(mimeText).toContain('ScriptResourceError: startup resource failed to load');
    expect(mimeText).toContain('detail.source: /assets/engine-dcc0632e.js');
    expect(mimeText).not.toContain('http://127.0.0.1:52379');
    expect(mimeText).toContain('detail.reason: unexpected MIME text/html (expected JavaScript)');
    mimeHarness.startup.destroy();

    const notFoundHarness = createStartupHarness({
      versions: { game: '0.7.2', engine: '0.7.2' },
      fetch: async () => ({ ok: false, status: 404, statusText: 'Not Found' }),
    });
    notFoundHarness.dispatchWindow('error', {
      target: {
        tagName: 'SCRIPT',
        src: 'https://cdn.example.com/assets/chunk-123.js',
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    const notFoundText = notFoundHarness.details();
    expect(notFoundText).toContain('detail.source: cdn.example.com/assets/chunk-123.js');
    expect(notFoundText).toContain('detail.reason: HTTP 404 Not Found');
    notFoundHarness.startup.destroy();
  });

  it('preserves ErrorEvent message and short location when event.error is null and reports offline network failures', async () => {
    const nullErrHarness = createStartupHarness({
      versions: { game: '0.7.2', engine: '0.7.2' },
    });
    nullErrHarness.dispatchWindow('error', {
      error: null,
      message: 'SyntaxError: Unexpected token ??=',
      filename: 'http://127.0.0.1:52379/assets/app-123.js',
      lineno: 42,
      colno: 7,
    });
    const nullErrText = nullErrHarness.details();
    expect(nullErrText).toContain('ScriptError: SyntaxError: Unexpected token ??=');
    expect(nullErrText).toContain('detail.at: /assets/app-123.js:42:7');
    nullErrHarness.startup.destroy();

    const offlineHarness = createStartupHarness({
      versions: { game: '0.7.2', engine: '0.7.2' },
      navigator: { onLine: false, userAgent: 'Mozilla/5.0 Chrome/135.0.0.0' },
      fetch: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    offlineHarness.dispatchWindow('error', {
      target: { tagName: 'SCRIPT', src: 'http://127.0.0.1:52379/assets/engine.js' },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(offlineHarness.details()).toContain('detail.reason: network error (offline)');
    offlineHarness.startup.destroy();
  });
});
