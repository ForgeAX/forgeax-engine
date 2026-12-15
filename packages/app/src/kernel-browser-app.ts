// Browser-mounted unified RenderKernel app host (`createKernelBrowserApp`).
// Connects HTMLCanvasElement sizing, `createKernelRenderer` (WebGPU with WebGL2 WASM fallback),
// `createKernelApp` (ECS World + Cordis + DebugDraw), camera aspect synchronization,
// and a `requestAnimationFrame` update/render loop without loading legacy RenderGraph paths.

import type { World } from '@forgeax/engine-ecs';
import type { Plugin } from '@forgeax/engine-plugin';
import type { Profiler } from '@forgeax/engine-profiler';
import { Camera } from '@forgeax/engine-render';
import {
  type CreateKernelRendererOptions,
  createKernelRenderer,
  type KernelRuntimeRenderer,
} from '@forgeax/engine-runtime';
import { err, ok, type Result } from '@forgeax/engine-types';
import { syncCanvasDrawingBuffer } from './canvas-sizing';
import {
  createKernelApp,
  type KernelApp,
  type KernelAppRenderOptions,
} from './kernel-render-plugin';
import { APP_PHASE_CATALOG } from './types';

export interface CreateKernelBrowserAppOptions extends CreateKernelRendererOptions {
  /** Optional pre-existing ECS `World`. */
  readonly world?: World | undefined;
  /** Automatically bind `@forgeax/engine-render/debug-draw` `DebugDrawSource` (default `true`). */
  readonly enableDebugDraw?: boolean | undefined;
  /** Optional extra Cordis plugins installed alongside `kernelRenderHostPlugin`. */
  readonly plugins?: readonly Plugin[] | undefined;
  /** Keep perspective `Camera.aspect` synchronized with canvas width / height (default `true`). */
  readonly syncAspect?: boolean | undefined;
  /** Optional `@forgeax/engine-profiler` instance for per-frame CPU phase recording. */
  readonly profiler?: Profiler | undefined;
  /** Optional callback invoked on uncaught update or render errors during the rAF loop. */
  readonly onError?: ((error: Error) => void) | undefined;
}

export interface KernelBrowserApp extends KernelApp {
  readonly renderer: KernelRuntimeRenderer;
  readonly canvas: HTMLCanvasElement;
  readonly running: boolean;
  resize(width: number, height: number): void;
  start(): Result<void, Error>;
  stop(): Result<void, Error>;
}

function readCanvasDimensions(
  canvas: HTMLCanvasElement,
  fallbackW: number,
  fallbackH: number,
): { readonly width: number; readonly height: number } {
  try {
    if (typeof canvas.getBoundingClientRect === 'function') {
      syncCanvasDrawingBuffer(canvas);
    }
  } catch {
    // Headless or mock canvas without DOM layout — fall back to explicit pixel dimensions.
  }
  const w = Math.max(1, (canvas.width || fallbackW || 640) | 0);
  const h = Math.max(1, (canvas.height || fallbackH || 360) | 0);
  return { width: w, height: h };
}

function syncCameraAspect(world: World, width: number, height: number): void {
  if (width <= 0 || height <= 0) return;
  const aspect = width / height;
  const qRes = world.query({ write: [Camera] });
  if (!qRes.ok) return;
  qRes.value.forEach((row) => {
    const cam = row.mut(Camera);
    if (cam.projection === 0 && Math.abs(cam.aspect - aspect) > 1e-4) {
      cam.aspect = aspect;
    }
  });
}

export async function createKernelBrowserAppLocal(
  canvas: HTMLCanvasElement,
  options: CreateKernelBrowserAppOptions = {},
): Promise<Result<KernelBrowserApp, Error>> {
  const initialDims = readCanvasDimensions(canvas, options.width ?? 640, options.height ?? 360);
  const rendererRes = await createKernelRenderer(canvas, {
    ...options,
    width: options.width ?? initialDims.width,
    height: options.height ?? initialDims.height,
  });
  if (!rendererRes.ok) {
    return err(
      rendererRes.error instanceof Error ? rendererRes.error : new Error(String(rendererRes.error)),
    );
  }
  const renderer = rendererRes.value;
  const appRes = await createKernelApp({
    renderer,
    world: options.world,
    width: renderer.width,
    height: renderer.height,
    enableDebugDraw: options.enableDebugDraw,
    plugins: options.plugins,
  });
  if (!appRes.ok) {
    renderer.dispose();
    return appRes;
  }
  const kernelApp = appRes.value;
  options.profiler?.registerPhaseCatalog('app', APP_PHASE_CATALOG);
  const shouldSyncAspect = options.syncAspect !== false;
  let running = false;
  let disposed = false;
  let rafHandle: number | null = null;
  let lastTimestampMs = -1;

  const syncDimensions = (): { readonly width: number; readonly height: number } => {
    const dims = readCanvasDimensions(canvas, renderer.width, renderer.height);
    if (dims.width !== renderer.width || dims.height !== renderer.height) {
      renderer.resize(dims.width, dims.height);
    }
    if (shouldSyncAspect) {
      syncCameraAspect(kernelApp.world, renderer.width, renderer.height);
    }
    return { width: renderer.width, height: renderer.height };
  };

  let resizeObserver: ResizeObserver | undefined;
  if (typeof ResizeObserver === 'function' && canvas instanceof Element) {
    resizeObserver = new ResizeObserver(() => {
      if (!disposed) syncDimensions();
    });
    resizeObserver.observe(canvas);
  }

  const runStep = (
    dtSeconds: number,
    stepOpts?: KernelAppRenderOptions & { readonly onUpdate?: ((dt: number) => void) | undefined },
  ) => {
    const session = options.profiler?.activeSession();
    const frameStarted = session?.beginFrame().ok === true;
    const totalStarted = frameStarted && session?.beginPhase('app', 'frame-total').ok === true;
    try {
      const dims = syncDimensions();
      const dt = Number.isFinite(dtSeconds) && dtSeconds >= 0 ? dtSeconds : 1 / 60;
      const updateStarted =
        frameStarted && session?.beginPhase('app', 'world-update-primary').ok === true;
      try {
        const updRes = kernelApp.world.update(dt);
        if (!updRes.ok && options.onError !== undefined) {
          options.onError(new Error(String(updRes.error)));
        }
      } finally {
        if (updateStarted) session?.endPhase();
      }
      const renderStarted = frameStarted && session?.beginPhase('app', 'renderer-draw').ok === true;
      try {
        return kernelApp.step(dt, {
          ...stepOpts,
          width: stepOpts?.width ?? dims.width,
          height: stepOpts?.height ?? dims.height,
        });
      } finally {
        if (renderStarted) session?.endPhase();
      }
    } finally {
      if (totalStarted) session?.endPhase();
      if (frameStarted) session?.endFrame();
    }
  };

  const scheduleNextFrame = (): void => {
    if (!running || disposed) return;
    if (typeof requestAnimationFrame !== 'function') return;
    rafHandle = requestAnimationFrame((nowMs) => {
      rafHandle = null;
      if (!running || disposed) return;
      const dt =
        lastTimestampMs < 0 ? 1 / 60 : Math.min(0.1, Math.max(0, (nowMs - lastTimestampMs) / 1000));
      lastTimestampMs = nowMs;
      try {
        const res = runStep(dt);
        if (!res.ok && options.onError !== undefined) {
          options.onError(new Error(res.error.message));
        }
      } catch (cause) {
        if (options.onError !== undefined) {
          options.onError(cause instanceof Error ? cause : new Error(String(cause)));
        }
      }
      scheduleNextFrame();
    });
  };

  return ok({
    get world() {
      return kernelApp.world;
    },
    get host() {
      return kernelApp.host;
    },
    get renderer() {
      return renderer;
    },
    get canvas() {
      return canvas;
    },
    get context() {
      return kernelApp.context;
    },
    get debugDraw() {
      return kernelApp.debugDraw;
    },
    get frameCount() {
      return kernelApp.frameCount;
    },
    get elapsedSeconds() {
      return kernelApp.elapsedSeconds;
    },
    get running() {
      return running;
    },
    resize(width: number, height: number) {
      renderer.resize(width, height);
      if (shouldSyncAspect) syncCameraAspect(kernelApp.world, renderer.width, renderer.height);
    },
    step(dtSeconds, stepOpts) {
      return runStep(dtSeconds, stepOpts);
    },
    render(renderOpts) {
      const dims = syncDimensions();
      return kernelApp.render({
        ...renderOpts,
        width: renderOpts?.width ?? dims.width,
        height: renderOpts?.height ?? dims.height,
      });
    },
    start() {
      if (disposed) return err(new Error('KernelBrowserApp is disposed'));
      if (running) return ok(undefined);
      running = true;
      lastTimestampMs = -1;
      scheduleNextFrame();
      return ok(undefined);
    },
    stop() {
      running = false;
      if (rafHandle !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafHandle);
        rafHandle = null;
      }
      return ok(undefined);
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      running = false;
      if (rafHandle !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafHandle);
        rafHandle = null;
      }
      resizeObserver?.disconnect();
      await kernelApp.dispose();
    },
  });
}
