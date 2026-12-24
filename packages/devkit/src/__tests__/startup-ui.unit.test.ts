// @vitest-environment jsdom
import { runInNewContext } from 'node:vm';
import * as load from '@forgeax/engine-types';
import { parseHtmlAuthoring } from '@forgeax/engine-ui/authoring';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  hostStartupDocument,
  hostStartupScript,
  startupProgressSource,
} from '../host/startup-source.js';
import { type StartupUiOptions, validateStartupUi } from '../host/startup-ui.js';

function fixture(ui: StartupUiOptions, browser = false) {
  document.open();
  document.write(hostStartupDocument('My Game', undefined, undefined, ui));
  document.close();
  const reload = vi.fn();
  const writeText = vi.fn().mockResolvedValue(undefined);
  // The same code runs through browser globals and the native Host port.
  const host = {
    document,
    events: window,
    surface: () => document.querySelector('#app'),
    now: () => performance.now(),
    visible: () => true,
    reducedMotion: false,
    reload,
    clipboard: { writeText },
  };
  const startup = runInNewContext(
    hostStartupScript(true, browser ? 'undefined' : 'host', undefined, undefined, ui),
    {
      host,
      document,
      window,
      HTMLElement,
      Node,
      console,
      setTimeout,
      clearTimeout,
      location: { search: '', reload },
      navigator: { clipboard: { writeText } },
    },
  );
  startup.bindSession('world');
  const present = (worldIdentity = 'world', presentation = 'ready') => {
    const detail = { worldIdentity, presentation, frameId: 1, deviceGeneration: 1 };
    startup.submitted(detail);
    startup.enter(detail);
  };
  return { startup, reload, writeText, present };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('project startup presentation', () => {
  it('accepts the complete shared startup document in portable UI authoring', () => {
    expect(
      parseHtmlAuthoring(hostStartupDocument('Portable game'), 'startup.html', {
        portableOnly: true,
        context: 'document',
      }).diagnostics,
    ).toEqual([]);
  }, 5000);

  it.each([
    false,
    true,
  ])('shows measured load work until the ready frame (browser=%s)', (browser) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const page = fixture({}, browser);
    const progress = runInNewContext(
      `${startupProgressSource()}
startupProgress`,
      {
        ...load,
        startupCover: page.startup,
      },
    );
    try {
      const percent = () =>
        Number(document.querySelector('#forgeax-loading-progress')?.getAttribute('aria-valuenow'));
      load.addLoadWork('assets', { total: 2, done: 1 });
      vi.advanceTimersByTime(150);
      expect(percent()).toBeGreaterThan(0);
      expect(percent()).toBeLessThan(100);
      expect(document.querySelector<HTMLElement>('#forgeax-loading-fill')?.style.width).toBe(
        `${percent()}%`,
      );
      load.addLoadWork('assets', { done: 1 });
      page.startup.prepare();
      progress.firstFrame();
      page.present('world', 'pending');
      expect(load.readLoadProgress()?.finished).toBe(false);
      expect(percent()).toBeLessThan(100);
      page.present();
      expect(percent()).toBe(100);
      expect(load.readLoadProgress()?.finished).toBe(true);
      load.beginLoadSession('next', load.ENGINE_STARTUP_PHASES);
      progress.dispose();
      expect(load.readLoadProgress()?.finished).toBe(false);
    } finally {
      progress.dispose();
      load.endLoadSession('next');
      page.startup.destroy();
    }
  });

  it.each([
    false,
    true,
  ])('allows a black screen without bypassing readiness (browser=%s)', async (browser) => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = fixture({ loading: 'none', failure: 'none' }, browser);
    try {
      expect(document.querySelector('#forgeax-loading')).toBeNull();
      expect(document.querySelector('#forgeax-fatal')).toBeNull();
      expect(
        getComputedStyle(document.querySelector('#app-shell') as HTMLElement).backgroundColor,
      ).toBe('rgb(0, 0, 0)');
      expect(document.documentElement.dataset.forgeaxInput).toBe('closed');
      page.startup.prepare();
      page.present('stale-world');
      expect(document.documentElement.dataset.forgeaxInput).toBe('closed');
      page.present();
      expect(document.documentElement.dataset.forgeaxInput).toBe('open');
      await vi.advanceTimersByTimeAsync(150);
      page.startup.fail({ code: 'runtime-broken', hint: 'recover game' }, { fault: {} });
      expect(document.documentElement.dataset.forgeaxInput).toBe('closed');
      expect(page.startup.inspect()).toMatchObject({
        phase: 'failed',
        diagnostics: expect.stringContaining('runtime-broken'),
      });
      expect(console.warn).toHaveBeenCalledWith(
        '[ForgeAX game failure]',
        expect.any(String),
        expect.stringContaining('runtime-broken'),
      );
    } finally {
      page.startup.destroy();
    }
  });

  it('replaces both trees, streams state, copies data without built-in nodes, and disposes callbacks', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = fixture({
      loading: {
        html: '<h1 id="custom-loading">My studio</h1>',
        css: '#forgeax-loading { display: flex; color: red; background: rgb(16, 21, 27); }',
        script: `const label = screen.root.querySelector('h1');
          screen.subscribe(state => { label.textContent = state.progress.percent + ':' + state.phase + ':' + state.slow; });
          return () => { screen.document.body.dataset.loadingDisposed = 'yes'; };`,
      },
      failure: {
        css: '#forgeax-fatal { display: flex; }',
        html: '<p></p><button>Copy</button><button id="retry">Try again</button>',
        script: `screen.subscribe(state => { screen.root.querySelector('p').textContent = state.message + state.diagnostics + ':' + state.copyStatus; });
          screen.root.querySelector('button').addEventListener('click', () => screen.copyDiagnostics());
          screen.root.querySelector('#retry').addEventListener('click', screen.reload);
          return () => { screen.document.body.dataset.failureDisposed = 'yes'; };`,
      },
    });
    try {
      expect(document.querySelector('#forgeax-loading-brand')).toBeNull();
      expect(getComputedStyle(document.querySelector('h1') as HTMLElement).color).toBe(
        'rgb(255, 0, 0)',
      );
      expect(document.querySelector('#forgeax-fatal-details')).toBeNull();
      expect(
        getComputedStyle(document.querySelector('#forgeax-loading') as HTMLElement).display,
      ).toBe('flex');
      expect(
        getComputedStyle(document.querySelector('#forgeax-fatal') as HTMLElement).display,
      ).toBe('none');
      expect(
        getComputedStyle(document.querySelector('#forgeax-loading') as HTMLElement).backgroundColor,
      ).toBe('rgb(16, 21, 27)');
      page.startup.progress({ percent: 42, activity: 'Textures', detail: 'x', elapsed: '1 s' });
      expect(document.querySelector('h1')?.textContent).toBe('42:loading:false');
      await vi.advanceTimersByTimeAsync(59999);
      expect(document.querySelector('h1')?.textContent).toBe('42:loading:false');
      await vi.advanceTimersByTimeAsync(1);
      expect(document.querySelector('h1')?.textContent).toBe('42:loading:true');
      page.startup.fail({ code: 'assets-missing', hint: 'Upload pack' });
      expect(document.querySelector('#forgeax-loading')?.getAttribute('style')).toContain(
        'display: none',
      );
      expect(document.querySelector('#forgeax-fatal p')?.textContent).toContain('assets-missing');
      expect(
        getComputedStyle(document.querySelector('#forgeax-fatal') as HTMLElement).display,
      ).toBe('flex');
      (document.querySelector('#forgeax-fatal button') as HTMLButtonElement).click();
      await vi.advanceTimersByTimeAsync(0);
      expect(page.writeText).toHaveBeenCalledWith(expect.stringContaining('Upload pack'));
      expect(document.querySelector('#forgeax-fatal p')?.textContent).toContain(':copied');
      (document.querySelector('#retry') as HTMLButtonElement).click();
      expect(page.reload).toHaveBeenCalledOnce();
      expect(document.body.dataset.loadingDisposed).toBe('yes');
      expect(document.body.dataset.failureDisposed).toBe('yes');
    } finally {
      page.startup.destroy();
    }
  });

  it('retires the custom loading script after readiness and keeps failure presentation available', async () => {
    vi.useFakeTimers();
    const page = fixture({
      loading: {
        html: '<p>Only my game</p>',
        script: `screen.subscribe(state => { screen.root.dataset.phase = state.phase; }); return () => { screen.root.dataset.disposed = 'yes'; };`,
      },
    });
    try {
      page.startup.prepare();
      page.present();
      expect(document.querySelector('#forgeax-loading')?.getAttribute('data-phase')).toBe('fading');
      await vi.advanceTimersByTimeAsync(150);
      expect(document.querySelector('#forgeax-loading')?.getAttribute('data-disposed')).toBe('yes');
      expect(document.querySelector('#forgeax-fatal-message')).not.toBeNull();
    } finally {
      page.startup.destroy();
    }
  });

  it('contains presentation exceptions without admitting input or losing diagnostics', () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = fixture({
      loading: { html: '<p>Game</p>', script: 'throw new Error("broken theme");' },
    });
    try {
      expect(document.documentElement.dataset.forgeaxInput).toBe('closed');
      page.startup.fail(new Error('original failure'));
      expect(document.querySelector('#forgeax-fatal-details')?.textContent).toContain(
        'original failure',
      );
    } finally {
      page.startup.destroy();
    }
  });

  it('validates the closed configuration and parses scripts before generating hosts', () => {
    expect(() =>
      validateStartupUi({
        loading: 'none',
        failure: { html: '', css: '', script: 'return () => {};' },
      }),
    ).not.toThrow();
    for (const input of [
      { foo: true },
      { loading: false },
      { failure: { html: '', other: '' } },
      { loading: { html: '<script>bad()</script>' } },
      { loading: { html: '', script: 'import x from "x";' } },
    ])
      expect(() => validateStartupUi(input)).toThrow();
    expect(() => validateStartupUi({ title: 'My Game', theme: 'dark' })).toThrow(
      'devkitAppOptions.startupUi must contain only loading and failure (unexpected: title, theme)',
    );
  });

  it('prepends concise rootCause and first user stack frame ahead of nested startup diagnostics', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const page = fixture({});
    try {
      const leaf = Object.assign(new Error('Invalid UV buffer length'), {
        code: 'procedural-geometry-invalid',
        expected: 'uvs.length === vertexCount * 2',
        hint: 'Check UV emission in buildArch().',
        stack: [
          'Error: Invalid UV buffer length',
          '    at bootstrap (http://127.0.0.1:5173/node_modules/@forgeax/engine-app/execution-bootstrap.ts:44:7)',
          '    at buildArch (http://127.0.0.1:5173/src/arch.ts:62:9)',
        ].join('\n'),
      });
      page.startup.fail({
        code: 'app-execution-bootstrap-failed',
        message: 'Bootstrap failed',
        detail: {
          cause: {
            code: 'plugin-fiber-failed',
            message: 'Fiber failed',
            detail: { cause: leaf },
          },
        },
      });
      const diagnostics = String(page.startup.inspect().diagnostics);
      const lines = diagnostics.split('\n');
      const rootLineIndex = lines.findIndex((line) => line.startsWith('rootCause: '));
      const treeLineIndex = lines.findIndex((line) =>
        line.includes('app-execution-bootstrap-failed'),
      );
      expect(rootLineIndex).toBeGreaterThanOrEqual(0);
      expect(treeLineIndex).toBeGreaterThan(rootLineIndex);
      expect(lines[rootLineIndex]).toContain('procedural-geometry-invalid');
      expect(lines[rootLineIndex]).toContain('uvs.length === vertexCount * 2');
      expect(diagnostics).toContain('at: at buildArch (http://127.0.0.1:5173/src/arch.ts:62:9)');
    } finally {
      page.startup.destroy();
    }
  });
});

it('extends the game viewport under cutouts without padding the whole canvas', () => {
  const html = hostStartupDocument('Mobile');
  const page = new DOMParser().parseFromString(html, 'text/html');
  expect(page.querySelector('meta[name="viewport"]')?.getAttribute('content')).toContain(
    'viewport-fit=cover',
  );
});
