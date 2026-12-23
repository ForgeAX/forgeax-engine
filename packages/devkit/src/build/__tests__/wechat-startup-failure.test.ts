// @vitest-environment jsdom
import { runInNewContext } from 'node:vm';
import { canvasAspectPlugin } from '@forgeax/engine-app';
import { AssetRegistry, assetsPlugin } from '@forgeax/engine-assets-runtime';
import { createWorldContext, World } from '@forgeax/engine-ecs';
import { makeCompositeBackend } from '@forgeax/engine-input';
import type { Context, Plugin } from '@forgeax/engine-plugin';
import { inspectPluginFiber } from '@forgeax/engine-plugin';
import { Camera, orthographic, perspective, type RendererOptions } from '@forgeax/engine-render';
import { ShaderRegistry } from '@forgeax/engine-shader';
import { DEFAULT_LOAD_PROGRESS_LABELS } from '@forgeax/engine-types';
import { ParticleEffectPlayer, VFX_GPU_RUNTIME_RESOURCE_KEY } from '@forgeax/engine-vfx';
import { createVfxRuntimeHost } from '@forgeax/engine-vfx/render';
import { transformWithOxc } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import { gameVfxSource } from '../../game-vfx-source.js';
import { gameRenderFeaturesSource } from '../../host/render-feature-contributions.js';
import type { StartupUiOptions } from '../../host/startup-ui.js';
import type { ProjectFacts } from '../../types.js';
import { wechatHostSource } from '../wechat.js';
import { configurationHostScope } from './configuration-host.fixture';

const primary = {
  code: 'plugin-startup-failed',
  expected: 'the root and all required startup descendants to become ACTIVE',
  hint: 'repair the activation owner',
  detail: { reason: 'timeout', cleanup: 'completed' },
};
const cleanupError = {
  code: 'device-operation-failed',
  detail: { operation: 'renderer-event', cause: { code: 'render-system-no-camera' } },
};

async function host(
  activate: (emitError: (error: unknown) => void) => Promise<unknown>,
  rhiDebug = false,
  startupUi: StartupUiOptions = {},
) {
  let sceneAdmission: (() => unknown) | undefined;
  let inputAllowed = true;
  const warn = vi.fn();
  let audioError: ((error: unknown) => void) | undefined;
  const audioOwners: { destroy: ReturnType<typeof vi.fn> }[] = [];
  const releases: string[] = [];
  const captureLifecycle: string[] = [];
  const graphicsOptions: RendererOptions[] = [];
  const createGameVfx = vi.fn(
    runInNewContext(
      `${(await transformWithOxc(gameVfxSource.replace(/^import .*;$/gm, '').replace('export function', 'function'), 'game-vfx.ts', { lang: 'ts' })).code}\ncreateGameVfx`,
      { createVfxRuntimeHost, ParticleEffectPlayer },
    ),
  );
  const features = gameRenderFeaturesSource(process.cwd(), process.cwd());
  const featureCode = (
    await transformWithOxc(
      features.replace(/^import .*;$/gm, '').replace('export function', 'function'),
      'game-render-features.ts',
      { lang: 'ts' },
    )
  ).code;
  const createGameRenderFeatures = runInNewContext(`${featureCode}\ncreateGameRenderFeatures`, {});
  const captures: { captureFrame(): Promise<unknown>; dispose(): Promise<{ ok: true }> }[] = [];
  const observers: object[] = [];
  const listeners = new Set<(error: unknown) => void>();
  const emitError = (error: unknown) => {
    for (const listener of listeners) listener(error);
  };
  const unwrap = <T>(value: T) => ({ unwrap: () => value });
  const canvas = { width: 1, height: 1 };
  const displayListeners = new Set<(event: unknown) => void>();
  let pluginContext: Context | undefined;
  let world: World | undefined;
  let executionFault: unknown = null;
  let completeFrame: (() => void) | undefined;
  const platform = {
    canvas,
    display: () => unwrap({ width: 1280, height: 720, pixelRatio: 1 }),
    now: () => unwrap(performance.now()),
    visible: () => true,
    subscribe: (listener: (event: unknown) => void) => {
      displayListeners.add(listener);
      return unwrap(() => displayListeners.delete(listener));
    },
    dispose: () => {},
  };
  const renderer = {
    inspect: () => ({ state: 'alive' }),
    dispose: () => {
      captureLifecycle.push('renderer');
    },
  };
  const app = {
    rhiCapture: undefined as unknown,
    renderer,
    pluginContext: {},
    world: { identity: 'world-1' },
    execution: { report: () => ({ engine: { health: 'running' }, fault: executionFault }) },
    onError(listener: (error: unknown) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start: () => unwrap(undefined),
    pause: () => unwrap(undefined),
    dispose: async () => {
      await pluginContext?.fiber.dispose();
      releases.push('app');
      captureLifecycle.push('app');
      return unwrap(undefined);
    },
  };
  const nativeWgpu = { UiDocument: class {}, initializeNativeWgpu: vi.fn() };
  const source = wechatHostSource({ name: 'Native startup' } as ProjectFacts, '/native', rhiDebug, {
    startupUi,
  })
    .replace(/^import .*;$/gm, '')
    .replace('export function start(', 'function start(')
    .replace("import('./wechat-game.ts')", 'loadGame()');
  const running = runInNewContext(
    `${source}\n({ start, stop: () => dispose?.(), inspect: () => globalThis.__forgeaxGameInspection.renderer(), inspection: () => globalThis.__forgeaxGameInspection })`,
    {
      ...configurationHostScope,
      canvasAspectPlugin,
      inspectPluginFiber,
      createGameVfx,
      createGameRenderFeatures,
      AbortController,
      console: { info: vi.fn(), error: vi.fn(), warn },
      setTimeout,
      clearTimeout,
      wx: { createCanvas: () => canvas, getStorageSync: () => '', setStorageSync() {} },
      WXWebAssembly: {},
      createWechatPlatform: () => unwrap(platform),
      nativeWgpu,
      createWechatWgpuHost: () => unwrap({}),
      createWechatPackageFetcher: () => async () => ({
        arrayBuffer: async () => new ArrayBuffer(0),
      }),
      createBlitzUi: async ({ html, native }: { html: string; native: unknown }) => {
        expect(nativeWgpu.initializeNativeWgpu).toHaveBeenCalled();
        expect(native).toBe(nativeWgpu.UiDocument);
        document.open();
        document.write(html);
        document.close();
        return { document, resize: () => {}, dispose: () => {} };
      },
      gpuShaders: {},
      createWechatInputBackend: () =>
        unwrap({
          detach: () => {},
          setInputAllowed: (allowed: boolean) => {
            inputAllowed = allowed;
          },
        }),
      createWechatAudioBackend: (
        _source: unknown,
        _platform: unknown,
        { onError }: { onError: (error: unknown) => void },
      ) => {
        audioError = onError;
        const audio = {
          destroy: vi.fn(() => {
            releases.push('audio');
          }),
        };
        audioOwners.push(audio);
        return audio;
      },
      ensureReady: async ({ initFn }: { initFn: () => Promise<unknown> }) => {
        expect(await initFn()).toBe(nativeWgpu);
        captureLifecycle.push('ready');
      },
      createKernelDeviceRecorder: (surface: () => unknown) => {
        expect(captureLifecycle.at(-1)).toBe('ready');
        // A WeChat canvas has no WebGPU surface to record.
        expect(surface()).toBeUndefined();
        let finish: ((value: unknown) => void) | undefined;
        const recorder = {
          captureFrame: () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
          dispose: async () => {
            captureLifecycle.push('recorder');
            finish?.({ ok: false, error: { code: 'capture-unavailable' } });
            return { ok: true as const };
          },
        };
        captures.push(recorder);
        const observer = {};
        observers.push(observer);
        return { observer, attachment: recorder };
      },
      createRhiCapture: (recorder: unknown) => recorder,
      kernelWater: () => undefined,
      createKernelCompatRenderer: async (_canvas: unknown, options: RendererOptions) => {
        graphicsOptions.push(options);
        // The kernel owns the device on the canvas's WebGL2 context; no RHI is lent.
        expect(options.renderBackend).toBe('webgl2');
        expect('rhi' in options).toBe(false);
        expect('rhiInstrumentation' in options).toBe(false);
        expect(options.gpuDeviceObserver).toBe(rhiDebug ? observers.at(-1) : undefined);
        return {
          ok: true,
          value: {
            renderer,
            assets: new AssetRegistry({
              shaderRegistry: new ShaderRegistry({ manifestUrl: undefined }),
            }),
            initialization: Promise.resolve({ ok: true }),
          },
        };
      },
      forgeaxBundlerAdapter: () => ({}),
      World,
      createCatalogSource: () => ({}),
      createApp: async (args: {
        world: World;
        assets: AssetRegistry;
        plugins: Plugin[];
        sceneAdmission?: () => unknown;
        rhiCapture?: unknown;
        onFrameSubmitted(detail: object): void;
        onFrameCompleted(detail: object): void;
      }) => {
        world = args.world;
        executionFault = null;
        completeFrame = () => {
          const detail = {
            worldIdentity: args.world.identity,
            deviceGeneration: 1,
            frameId: 1,
            presentation: 'ready',
          };
          args.onFrameSubmitted(detail);
          args.onFrameCompleted(detail);
        };
        pluginContext = await createWorldContext(world, [
          assetsPlugin(args.assets),
          ...args.plugins,
        ]);
        app.pluginContext = pluginContext;
        app.world = world;
        sceneAdmission = args.sceneAdmission;
        app.rhiCapture = args.rhiCapture;
        return unwrap(app);
      },
      enginePrograms: () => ({}),
      runtimeBinding: { scopeId: 'native-test' },
      authored: [],
      imports: {},
      programHost: {},
      inputBackendPlugin: () => ({ name: 'test-input-backend', apply() {} }),
      makeCompositeBackend,
      inputPlugin: () => ({ name: 'test-input', apply() {} }),
      audioBackendPlugin: (backend: unknown) => ({
        name: 'test-audio-backend',
        backend,
        apply() {},
      }),
      audioPlugin: () => ({ name: 'test-audio', apply() {} }),
      loadGame: async () => ({ activate: () => activate(emitError) }),
    },
  ) as {
    start(): Promise<void>;
    stop(): Promise<void>;
    inspect(): { phase: string; execution?: unknown; startupError?: unknown };
    inspection():
      | {
          plugins(): { fibers: ReturnType<typeof inspectPluginFiber>[]; truncated: boolean };
          rhiCapture?: { captureFrame(): Promise<unknown> };
        }
      | undefined;
  };
  await running.start();
  return {
    ...running,
    emitError,
    failExecution(error: unknown) {
      executionFault = error;
      emitError(error);
    },
    completeFrame: () => completeFrame?.(),
    sceneAdmission: () => sceneAdmission?.(),
    inputAllowed: () => inputAllowed,
    audioOwners,
    warn,
    emitAudioError: (error: unknown) => audioError?.(error),
    releases,
    captures,
    captureLifecycle,
    graphicsOptions,
    createGameVfx,
    context: () => pluginContext,
    world: () => {
      if (world === undefined) throw new Error('Host World is missing');
      return world;
    },
    display: (width: number, height: number, pixelRatio = 1) => {
      for (const listener of displayListeners)
        listener({ kind: 'display', display: { width, height, pixelRatio } });
    },
  };
}

describe('native Host startup failure ownership', () => {
  it('keeps audio diagnostics out of scene admission and uses the native shader compiler', async () => {
    const running = await host(async () => ({ dispose: async () => {} }));
    try {
      await vi.waitFor(() => expect(running.sceneAdmission()).toBe('scene'));
      running.emitAudioError(cleanupError);
      expect(running.warn).toHaveBeenCalledWith('ForgeAX native audio failed', cleanupError);
      expect(running.sceneAdmission()).toBe('scene');
    } finally {
      await running.stop();
    }
  });

  it.each([
    'none',
    'custom',
  ] as const)('retains native diagnostics with %s project UI', async (mode) => {
    const startupUi: StartupUiOptions =
      mode === 'none'
        ? { loading: 'none', failure: 'none' }
        : {
            loading: { html: '<h1>My game</h1>' },
            failure: {
              html: '<p id="native-project-failure"></p>',
              script: `screen.subscribe(state => { screen.root.querySelector('p').textContent = state.diagnostics; });
            return () => { screen.document.body.dataset.nativeUiDisposed = 'yes'; };`,
            },
          };
    const running = await host(
      async () => {
        throw primary;
      },
      false,
      startupUi,
    );
    try {
      await vi.waitFor(() => expect(running.inspect().phase).toBe('failed'));
      expect(running.inspect().startupError).toBe(primary);
      expect(running.inputAllowed()).toBe(false);
      expect(document.querySelector('#forgeax-loading-brand')).toBeNull();
      expect(document.querySelector('#forgeax-fatal-details')).toBeNull();
      if (mode === 'none') {
        expect(document.querySelector('#forgeax-loading')).toBeNull();
        expect(document.querySelector('#forgeax-fatal')).toBeNull();
      } else {
        expect(document.querySelector('#native-project-failure')?.textContent).toContain(
          'plugin-startup-failed',
        );
      }
    } finally {
      await running.stop();
    }
    if (mode === 'custom') expect(document.body.dataset.nativeUiDisposed).toBe('yes');
  });

  it('projects actual native Fiber states and missing services through the existing inspection owner', async () => {
    const running = await host(async () => ({ dispose: async () => {} }));
    try {
      await vi.waitFor(() => expect(running.inspect().phase).toBe('ready'));
      running.context()?.plugin({ name: 'await-native-service', inject: ['absent'], apply() {} });
      const plugins = running.inspection()?.plugins();
      expect(plugins?.truncated).toBe(false);
      expect(plugins?.fibers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'await-native-service',
            state: 'pending',
            missingServices: ['absent'],
          }),
          expect.objectContaining({ name: 'test-input', state: 'active', missingServices: [] }),
        ]),
      );
    } finally {
      await running.stop();
    }
  });

  it('attaches the same native VFX owner before game activation and replaces it after Host retirement', async () => {
    const running = await host(async () => ({ dispose: async () => {} }));
    const firstWorld = running.world();
    try {
      expect(running.createGameVfx).toHaveBeenCalledTimes(1);
      expect(firstWorld.hasResource(VFX_GPU_RUNTIME_RESOURCE_KEY)).toBe(true);
      const first = running.createGameVfx.mock.results[0]?.value;
      expect(running.graphicsOptions[0]?.features).toEqual([first.feature]);
      const selectedView = {
        position: new Float32Array([3, 4, 5]),
        right: new Float32Array([1, 0, 0]),
        up: new Float32Array([0, 1, 0]),
        viewProjection: new Float32Array(16),
      };
      const extracted = first.feature
        .extract({
          world: firstWorld,
          frameNumber: 1,
          views: [{ identity: 'main', selectedView }],
        })
        .unwrap();
      expect(extracted.source.camera).toBe(selectedView);
      await running.start();
      expect(firstWorld.hasResource(VFX_GPU_RUNTIME_RESOURCE_KEY)).toBe(false);
      expect(running.world().hasResource(VFX_GPU_RUNTIME_RESOURCE_KEY)).toBe(true);
      expect(running.createGameVfx).toHaveBeenCalledTimes(2);
      const second = running.createGameVfx.mock.results[1]?.value;
      expect(second.feature).not.toBe(first.feature);
      expect(running.graphicsOptions[1]?.features).toEqual([second.feature]);
    } finally {
      await running.stop();
    }
    expect(running.world().hasResource(VFX_GPU_RUNTIME_RESOURCE_KEY)).toBe(false);
  });

  it('updates ordinary perspective cameras across native orientation changes and retires the policy', async () => {
    const running = await host(async () => ({ dispose: async () => {} }));
    const world = running.world();
    const camera = world
      .spawn({ component: Camera, data: perspective({ fov: Math.PI / 4, aspect: 16 / 9 }) })
      .unwrap();
    const fixed = world
      .spawn({ component: Camera, data: perspective({ fov: 1, aspect: 1.25, autoAspect: false }) })
      .unwrap();
    const ortho = world
      .spawn({ component: Camera, data: orthographic({ left: -2, right: 2, bottom: -1, top: 1 }) })
      .unwrap();
    const orthoBefore = world.get(ortho, Camera).unwrap();
    try {
      for (const [width, height] of [
        [844, 390],
        [390, 844],
        [844, 390],
      ] as const) {
        running.display(width, height, 3);
        world.update(1 / 60).unwrap();
        expect(world.get(camera, Camera).unwrap().aspect).toBeCloseTo(width / height, 6);
        expect(world.get(fixed, Camera).unwrap().aspect).toBe(1.25);
        expect(world.get(ortho, Camera).unwrap()).toEqual(orthoBefore);
      }
    } finally {
      await running.stop();
    }
    expect(world.inspect().systems.map((system) => system.name)).not.toContain(
      'app-sync-camera-aspect',
    );
  });

  it('omits recorder code and capture fields from ordinary publication', () => {
    const source = wechatHostSource({ name: 'Published game' } as ProjectFacts, '/native');
    expect(source).not.toMatch(
      /createKernelDeviceRecorder|rhiCapture|gpuDeviceObserver|rhiInstrumentation|engine\/rhi-debug/,
    );
  });

  it('shares the diagnostic recorder and releases a pending old capture before replacement', async () => {
    const running = await host(async () => ({ dispose: async () => {} }), true);
    try {
      await vi.waitFor(() => expect(running.inspect().phase).toBe('ready'));
      const old = running.inspection()?.rhiCapture;
      if (old === undefined) throw new Error('diagnostic capture is missing');
      expect(old).toBe(running.captures[0]);
      const pending = old.captureFrame();
      await running.start();
      await vi.waitFor(() => expect(running.inspect().phase).toBe('ready'));
      expect(await pending).toMatchObject({ ok: false, error: { code: 'capture-unavailable' } });
      expect(running.inspection()?.rhiCapture).toBe(running.captures[1]);
      expect(running.captureLifecycle).toEqual(['ready', 'app', 'renderer', 'recorder', 'ready']);
    } finally {
      await running.stop();
    }
    expect(running.inspection()).toBeUndefined();
    expect(running.captureLifecycle.slice(-3)).toEqual(['app', 'renderer', 'recorder']);
  });

  it('replaces one native audio owner after each App retirement and destroys it on Host stop', async () => {
    const running = await host(async () => ({ dispose: async () => {} }));
    try {
      await vi.waitFor(() => expect(running.inspect().phase).toBe('ready'));
      expect(running.audioOwners).toHaveLength(1);
      expect(running.audioOwners[0]?.destroy).not.toHaveBeenCalled();
      await running.start();
      await vi.waitFor(() => expect(running.inspect().phase).toBe('ready'));
      expect(running.audioOwners).toHaveLength(2);
      expect(running.audioOwners[0]?.destroy).toHaveBeenCalledTimes(1);
      expect(running.audioOwners[1]?.destroy).not.toHaveBeenCalled();
      expect(running.releases).toEqual(['app', 'audio']);
    } finally {
      await running.stop();
      await running.stop();
    }
    expect(running.audioOwners[1]?.destroy).toHaveBeenCalledTimes(1);
    expect(running.releases).toEqual(['app', 'audio', 'app', 'audio']);
  });

  it('admits a scene only after activation commits, then withdraws it on failure', async () => {
    let commit!: (game: unknown) => void;
    const running = await host(
      () =>
        new Promise((resolve) => {
          commit = resolve;
        }),
    );
    try {
      await vi.waitFor(() => expect(running.inspect().phase).toBe('scene'));
      expect(running.sceneAdmission()).toBe('ui-only');
      expect(running.inputAllowed()).toBe(false);
      commit({ dispose: async () => {} });
      await vi.waitFor(() => expect(running.inspect().phase).toBe('ready'));
      expect(running.sceneAdmission()).toBe('scene');
      running.failExecution(cleanupError);
      expect(running.sceneAdmission()).toBe('ui-only');
    } finally {
      commit({ dispose: async () => {} });
      await running.stop();
    }
  });

  it('preserves activation rejection ahead of App errors emitted by its cleanup', async () => {
    const running = await host(async (emitError) => {
      // Native plugin activation disposes children before its promise rejects.
      // Removing Camera emits this App error while the original result is pending.
      emitError(cleanupError);
      await Promise.resolve();
      throw primary;
    });
    try {
      await vi.waitFor(() => expect(running.inspect().phase).toBe('failed'));
      const failure = running.inspect().startupError as {
        cause?: unknown;
        detail?: { appErrors?: unknown[] };
      };
      expect(failure.cause ?? failure).toBe(primary);
      expect(failure.detail?.appErrors).toEqual([cleanupError]);
      const details = document.querySelector('#forgeax-fatal-details')?.textContent ?? '';
      expect(details).toContain('plugin-startup-failed');
      expect(details).toContain('reason: timeout');
      expect(details).toContain('render-system-no-camera');
      expect(details.indexOf('plugin-startup-failed')).toBeLessThan(
        details.indexOf('render-system-no-camera'),
      );
    } finally {
      await running.stop();
    }
  });

  it('retains an unaccompanied activation failure without wrapping it', async () => {
    const running = await host(async () => {
      throw primary;
    });
    try {
      await vi.waitFor(() => expect(running.inspect().phase).toBe('failed'));
      expect(running.inspect().startupError).toBe(primary);
    } finally {
      await running.stop();
    }
  });

  it('does not commit successful activation after an App startup error', async () => {
    const running = await host(async (emitError) => {
      emitError(cleanupError);
      return { dispose: async () => {} };
    });
    try {
      await vi.waitFor(() => expect(running.inspect().phase).toBe('failed'));
      expect(running.inspect().startupError).toBe(cleanupError);
      expect(document.querySelector('#forgeax-fatal-details')?.textContent).toContain(
        'render-system-no-camera',
      );
    } finally {
      await running.stop();
    }
  });

  it('requires an App execution fault after entry and retains its first cause', async () => {
    const running = await host(async () => ({ dispose: async () => {} }));
    try {
      await vi.waitFor(() => expect(running.inspect().phase).toBe('ready'));
      running.completeFrame();
      await vi.waitFor(() => expect(running.inputAllowed()).toBe(true));
      running.emitError({ code: 'app-pointer-lock-failed' });
      running.emitError(cleanupError);
      expect(running.inspect()).toMatchObject({ phase: 'ready' });
      expect(running.inspect().startupError).toBeUndefined();
      expect(running.sceneAdmission()).toBe('scene');
      expect(running.inputAllowed()).toBe(true);
      running.failExecution(cleanupError);
      expect(running.inspect()).toMatchObject({ phase: 'failed', startupError: cleanupError });
      expect(running.sceneAdmission()).toBe('ui-only');
      expect(running.inputAllowed()).toBe(false);
      expect(document.querySelector('#forgeax-fatal-message')?.textContent).toBe(
        DEFAULT_LOAD_PROGRESS_LABELS.host.runtimeFailed,
      );
      running.emitError({ code: 'cleanup-failed' });
      expect(running.inspect().startupError).toBe(cleanupError);
      expect(document.querySelector('#forgeax-fatal-details')?.textContent).not.toContain(
        'cleanup-failed',
      );
    } finally {
      await running.stop();
    }
  });
});
