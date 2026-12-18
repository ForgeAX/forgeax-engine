import { type BlitzUi, createBlitzUi } from '@forgeax/engine-ui-blitz';
import type { BrowserBenchAssets } from './assets.ts';
import { createBenchResourceLoader } from './assets.ts';
import { getPreferredRenderMode, rasterizeUiGpuFrame } from './gpu-raster-host.ts';
import { applyTogglesToDocument } from './runner.ts';
import type { BenchCase, UiSafeAreaInsets } from './types.ts';

export interface LiveFrameTelemetry {
  readonly backend: 'engine-webgpu-rhi' | 'engine-cpu-ref';
  readonly frameMs: number;
  readonly dirtyCount: number;
  readonly adapterLabel?: string;
}

export interface LiveEngineSessionOptions {
  readonly benchCase: BenchCase;
  readonly assets: BrowserBenchAssets;
  readonly canvas: HTMLCanvasElement;
  readonly mirrorCanvas?: HTMLCanvasElement;
  readonly observeEl?: HTMLElement;
  readonly pixelRatio: number;
  readonly safeAreaInsets?: UiSafeAreaInsets;
  readonly reducedMotion?: boolean;
  readonly activeToggles?: ReadonlySet<string>;
  readonly onFrame?: (telemetry: LiveFrameTelemetry) => void;
  readonly onStatusChange?: (active: boolean) => void;
}

export interface LiveEngineSession {
  readonly ui: BlitzUi;
  getLastPixels(): Uint8Array | null;
  paintNow(): void;
  setSafeAreaInsets(insets: UiSafeAreaInsets): void;
  setReducedMotion(reduce: boolean): void;
  pause(): void;
  resume(): void;
  dispose(): void;
}

export interface LazyLiveSessionHandle {
  dispose(): void;
}

const activeSessions = new Set<LiveEngineSession>();
const canvasSessions = new WeakMap<HTMLCanvasElement, LiveEngineSession>();
const canvasMountTokens = new WeakMap<HTMLCanvasElement, number>();
let visibilityWired = false;

function ensureGlobalVisibilityListener(): void {
  if (visibilityWired || typeof document === 'undefined') return;
  visibilityWired = true;
  document.addEventListener('visibilitychange', () => {
    for (const session of activeSessions) {
      if (document.hidden) session.pause();
      else session.resume();
    }
  });
}

export function getActiveLiveSessionCount(): number {
  return activeSessions.size;
}

export function disposeAllLiveSessions(): void {
  for (const session of [...activeSessions]) {
    session.dispose();
  }
  activeSessions.clear();
}

function isScrollableAxis(el: Element, deltaX: number, deltaY: number): boolean {
  const canScrollY = el.scrollHeight > el.clientHeight + 1;
  const canScrollX = el.scrollWidth > el.clientWidth + 1;
  if (Math.abs(deltaY) >= Math.abs(deltaX)) {
    return canScrollY || (deltaY === 0 && canScrollX);
  }
  return canScrollX || canScrollY;
}

function hasScrollableTargetAt(
  ui: BlitzUi,
  x: number,
  y: number,
  deltaX: number,
  deltaY: number,
): boolean {
  let node: Element | null = ui.elementFromPoint(x, y);
  while (node !== null) {
    if (isScrollableAxis(node, deltaX, deltaY)) return true;
    node = node.parentElement;
  }
  return false;
}

const CAPTURED_KEYS = new Set([
  ' ',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Tab',
  'Backspace',
  'Home',
  'End',
  'PageUp',
  'PageDown',
]);

function shouldPreventDefaultKey(ev: KeyboardEvent): boolean {
  return !ev.metaKey && !ev.ctrlKey && CAPTURED_KEYS.has(ev.key);
}

function paintRgbaToCanvas(
  canvas: HTMLCanvasElement,
  rgba: Uint8Array,
  physW: number,
  physH: number,
  cssW: number,
  cssH: number,
): void {
  if (canvas.width !== physW || canvas.height !== physH) {
    canvas.width = physW;
    canvas.height = physH;
  }
  canvas.style.width = `${cssW}px`;
  canvas.style.height = `${cssH}px`;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return;
  const copy = new Uint8ClampedArray(rgba.byteLength);
  copy.set(rgba);
  ctx.putImageData(new ImageData(copy, physW, physH), 0, 0);
}

/**
 * Mounts a persistent, real-time interactive ForgeAX Engine UI session directly
 * onto a target `<canvas>`:
 * - Keeps a real `@forgeax/engine-ui-blitz` `BlitzUi` instance alive
 * - Forwards live pointer / wheel / keyboard / drag events into `ui.input`
 * - Runs a dirty-gated rAF loop (zero GPU/CPU work on idle frames)
 * - Auto-pauses when scrolled out of viewport (`IntersectionObserver`) or when
 *   the browser tab is hidden (`visibilitychange`)
 */
export async function mountLiveEngineSession(
  opts: LiveEngineSessionOptions,
): Promise<LiveEngineSession> {
  ensureGlobalVisibilityListener();

  const { benchCase, assets, canvas, mirrorCanvas, pixelRatio } = opts;
  const mountToken = (canvasMountTokens.get(canvas) ?? 0) + 1;
  canvasMountTokens.set(canvas, mountToken);
  canvasSessions.get(canvas)?.dispose();
  canvasSessions.delete(canvas);

  const cssW = benchCase.width;
  const cssH = benchCase.height;
  const physW = Math.max(1, Math.round(cssW * pixelRatio));
  const physH = Math.max(1, Math.round(cssH * pixelRatio));

  const ui = await createBlitzUi({
    wasm: assets.wasm,
    html: benchCase.html,
    width: physW,
    height: physH,
    pixelRatio,
    font: assets.font,
    fontFamily: assets.fontFamily,
    portableCheck: false,
    resources: createBenchResourceLoader(),
    onError: () => {},
  });

  const makeDisposedStub = (): LiveEngineSession => {
    try {
      ui.dispose();
    } catch {
      // Safe cleanup if already disposed.
    }
    return {
      ui,
      getLastPixels: () => null,
      paintNow() {},
      setSafeAreaInsets() {},
      setReducedMotion() {},
      pause() {},
      resume() {},
      dispose() {},
    };
  };

  if (canvasMountTokens.get(canvas) !== mountToken) {
    return makeDisposedStub();
  }

  if (assets.extraFonts !== undefined) {
    for (const ef of assets.extraFonts) {
      ui.addFont(ef.bytes, ef.family);
    }
  }
  if (opts.safeAreaInsets !== undefined) {
    ui.setSafeAreaInsets(opts.safeAreaInsets);
  }
  if (opts.reducedMotion !== undefined) {
    ui.setReducedMotion(opts.reducedMotion);
  }
  if (benchCase.setup !== undefined) {
    await benchCase.setup(ui.document, ui);
    if (canvasMountTokens.get(canvas) !== mountToken) {
      return makeDisposedStub();
    }
  }
  applyTogglesToDocument(ui.document, benchCase, opts.activeToggles, ui);

  let disposed = false;
  let paused = false;
  let inViewport = true;
  let rafId = 0;
  let inFlight = false;
  let dirtyCount = 0;
  let lastPixels: Uint8Array | null = null;
  const startTime = performance.now();

  const isRunning = (): boolean => !disposed && !paused && inViewport && !document.hidden;

  const paintFrame = async (timeMs: number): Promise<void> => {
    if (disposed || inFlight) return;
    inFlight = true;
    try {
      const mode = getPreferredRenderMode();
      const tryWebGpu = mode === 'webgpu' && typeof navigator !== 'undefined' && 'gpu' in navigator;

      if (tryWebGpu) {
        const t0 = performance.now();
        const gpuFrame = ui.paintGpu(timeMs);
        if (gpuFrame === null) return;
        const prepMs = performance.now() - t0;
        const readback = await rasterizeUiGpuFrame(gpuFrame);
        if (disposed) return;
        if (readback !== null) {
          dirtyCount += 1;
          lastPixels = readback.rgba;
          paintRgbaToCanvas(canvas, readback.rgba, physW, physH, cssW, cssH);
          if (mirrorCanvas !== undefined) {
            paintRgbaToCanvas(mirrorCanvas, readback.rgba, physW, physH, cssW, cssH);
          }
          opts.onFrame?.({
            backend: 'engine-webgpu-rhi',
            frameMs: prepMs + readback.gpuRasterMs,
            dirtyCount,
            adapterLabel: readback.adapterLabel,
          });
          return;
        }
      }

      const t0 = performance.now();
      const bytes = ui.paint(timeMs);
      if (bytes === null || disposed) return;
      const elapsed = performance.now() - t0;
      dirtyCount += 1;
      lastPixels = bytes;
      paintRgbaToCanvas(canvas, bytes, physW, physH, cssW, cssH);
      if (mirrorCanvas !== undefined) {
        paintRgbaToCanvas(mirrorCanvas, bytes, physW, physH, cssW, cssH);
      }
      opts.onFrame?.({
        backend: 'engine-cpu-ref',
        frameMs: elapsed,
        dirtyCount,
      });
    } finally {
      inFlight = false;
    }
  };

  const tick = (now: number): void => {
    rafId = 0;
    if (!isRunning()) return;
    void paintFrame(Math.max(0, now - startTime));
    rafId = requestAnimationFrame(tick);
  };

  const scheduleLoop = (): void => {
    if (!isRunning() || rafId !== 0) return;
    rafId = requestAnimationFrame(tick);
  };

  const stopLoop = (): void => {
    if (rafId !== 0) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
  };

  // Map pointer coordinates from canvas CSS box to engine logical viewport
  const toLogical = (ev: PointerEvent | WheelEvent): { x: number; y: number } => {
    const rect = canvas.getBoundingClientRect();
    const scaleX = rect.width > 0 ? cssW / rect.width : 1;
    const scaleY = rect.height > 0 ? cssH / rect.height : 1;
    return {
      x: (ev.clientX - rect.left) * scaleX,
      y: (ev.clientY - rect.top) * scaleY,
    };
  };

  const toPointerType = (pt: string): 'mouse' | 'touch' | 'pen' =>
    pt === 'touch' || pt === 'pen' ? pt : 'mouse';

  canvas.tabIndex = 0;
  canvas.style.outline = 'none';
  canvas.style.touchAction = 'none';

  const onPointerDown = (ev: PointerEvent): void => {
    if (disposed) return;
    canvas.focus({ preventScroll: true });
    try {
      canvas.setPointerCapture(ev.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture.
    }
    const { x, y } = toLogical(ev);
    ui.input.pointer({
      phase: 'down',
      pointerId: ev.pointerId || 1,
      pointerType: toPointerType(ev.pointerType),
      pressure: ev.pressure,
      x,
      y,
    });
    void paintFrame(Math.max(0, performance.now() - startTime));
  };

  const onPointerMove = (ev: PointerEvent): void => {
    if (disposed) return;
    const { x, y } = toLogical(ev);
    ui.input.pointer({
      phase: 'move',
      pointerId: ev.pointerId || 1,
      pointerType: toPointerType(ev.pointerType),
      pressure: ev.pressure,
      x,
      y,
    });
  };

  const onPointerUp = (ev: PointerEvent): void => {
    if (disposed) return;
    const { x, y } = toLogical(ev);
    ui.input.pointer({
      phase: 'up',
      pointerId: ev.pointerId || 1,
      pointerType: toPointerType(ev.pointerType),
      pressure: ev.pressure,
      x,
      y,
    });
    void paintFrame(Math.max(0, performance.now() - startTime));
  };

  const onPointerCancel = (ev: PointerEvent): void => {
    if (disposed) return;
    const { x, y } = toLogical(ev);
    ui.input.pointer({
      phase: 'cancel',
      pointerId: ev.pointerId || 1,
      pointerType: toPointerType(ev.pointerType),
      x,
      y,
    });
  };

  const onWheel = (ev: WheelEvent): void => {
    if (disposed) return;
    const { x, y } = toLogical(ev);
    if (hasScrollableTargetAt(ui, x, y, ev.deltaX, ev.deltaY)) {
      ev.preventDefault();
      ev.stopPropagation();
    }
    ui.input.wheel({
      x,
      y,
      deltaX: ev.deltaX,
      deltaY: ev.deltaY,
      altKey: ev.altKey,
      ctrlKey: ev.ctrlKey,
      metaKey: ev.metaKey,
      shiftKey: ev.shiftKey,
    });
    void paintFrame(Math.max(0, performance.now() - startTime));
  };

  const onPointerLeave = (): void => {
    if (disposed) return;
    ui.input.pointer({
      phase: 'move',
      pointerId: 1,
      pointerType: 'mouse',
      x: -1,
      y: -1,
    });
  };

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (disposed) return;
    if (shouldPreventDefaultKey(ev)) {
      ev.preventDefault();
    }
    ui.input.key({
      type: 'keydown',
      key: ev.key,
      code: ev.code,
      repeat: ev.repeat,
      altKey: ev.altKey,
      ctrlKey: ev.ctrlKey,
      metaKey: ev.metaKey,
      shiftKey: ev.shiftKey,
      ...(ev.key.length === 1 ? { nativeText: { text: ev.key } } : {}),
    });
    void paintFrame(Math.max(0, performance.now() - startTime));
  };

  const onKeyUp = (ev: KeyboardEvent): void => {
    if (disposed) return;
    ui.input.key({
      type: 'keyup',
      key: ev.key,
      code: ev.code,
      altKey: ev.altKey,
      ctrlKey: ev.ctrlKey,
      metaKey: ev.metaKey,
      shiftKey: ev.shiftKey,
    });
  };

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', onPointerCancel);
  canvas.addEventListener('pointerleave', onPointerLeave);
  canvas.addEventListener('wheel', onWheel, { passive: false });
  canvas.addEventListener('keydown', onKeyDown);
  canvas.addEventListener('keyup', onKeyUp);

  let observer: IntersectionObserver | null = null;
  if (typeof IntersectionObserver !== 'undefined') {
    observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (!entry || disposed) return;
        const nextVisible = entry.isIntersecting;
        if (nextVisible === inViewport) return;
        inViewport = nextVisible;
        if (inViewport) {
          scheduleLoop();
          opts.onStatusChange?.(true);
        } else {
          stopLoop();
          opts.onStatusChange?.(false);
        }
      },
      { rootMargin: '80px 0px' },
    );
    observer.observe(opts.observeEl ?? canvas);
  }

  const session: LiveEngineSession = {
    ui,
    getLastPixels: () => lastPixels,
    paintNow() {
      if (disposed) return;
      void paintFrame(Math.max(0, performance.now() - startTime));
    },
    setSafeAreaInsets(insets) {
      if (disposed) return;
      ui.setSafeAreaInsets(insets);
      void paintFrame(Math.max(0, performance.now() - startTime));
    },
    setReducedMotion(reduce) {
      if (disposed) return;
      ui.setReducedMotion(reduce);
      void paintFrame(Math.max(0, performance.now() - startTime));
    },
    pause() {
      paused = true;
      stopLoop();
      opts.onStatusChange?.(false);
    },
    resume() {
      if (disposed) return;
      paused = false;
      scheduleLoop();
      opts.onStatusChange?.(isRunning());
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopLoop();
      observer?.disconnect();
      observer = null;
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerCancel);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('keydown', onKeyDown);
      canvas.removeEventListener('keyup', onKeyUp);
      if (canvasSessions.get(canvas) === session) {
        canvasSessions.delete(canvas);
      }
      activeSessions.delete(session);
      try {
        ui.dispose();
      } catch {
        // Safe cleanup if already disposed.
      }
    },
  };

  canvasSessions.set(canvas, session);
  activeSessions.add(session);

  // Paint initial frame immediately; abort cleanly if superseded during async GPU readback
  await paintFrame(0);
  if (disposed || canvasMountTokens.get(canvas) !== mountToken) {
    session.dispose();
    return session;
  }
  scheduleLoop();
  opts.onStatusChange?.(isRunning());

  return session;
}

interface LazyPoolEntry {
  evict(): void;
}

const lazyPool: LazyPoolEntry[] = [];
const DEFAULT_MAX_LAZY_SESSIONS = 4;

function touchLazyPool(entry: LazyPoolEntry, maxLiveSessions: number): void {
  const idx = lazyPool.indexOf(entry);
  if (idx !== -1) lazyPool.splice(idx, 1);
  lazyPool.push(entry);
  while (lazyPool.length > maxLiveSessions) {
    const oldest = lazyPool.shift();
    if (oldest !== undefined && oldest !== entry) {
      oldest.evict();
    }
  }
}

function removeFromLazyPool(entry: LazyPoolEntry): void {
  const idx = lazyPool.indexOf(entry);
  if (idx !== -1) lazyPool.splice(idx, 1);
}

interface QueuedPointerEvent {
  readonly phase: 'down' | 'move' | 'up';
  readonly pointerId: number;
  readonly pointerType: 'mouse' | 'touch' | 'pen';
  readonly pressure: number;
  readonly x: number;
  readonly y: number;
}

function toQueuedPointer(
  canvas: HTMLCanvasElement,
  cssW: number,
  cssH: number,
  phase: 'down' | 'move' | 'up',
  ev: PointerEvent,
): QueuedPointerEvent {
  const rect = canvas.getBoundingClientRect();
  const scaleX = rect.width > 0 ? cssW / rect.width : 1;
  const scaleY = rect.height > 0 ? cssH / rect.height : 1;
  const pt = ev.pointerType;
  return {
    phase,
    pointerId: ev.pointerId || 1,
    pointerType: pt === 'touch' || pt === 'pen' ? pt : 'mouse',
    pressure: ev.pressure,
    x: (ev.clientX - rect.left) * scaleX,
    y: (ev.clientY - rect.top) * scaleY,
  };
}

/**
 * Attaches an on-demand interactive ForgeAX Engine UI session to a specimen
 * `<canvas>`. Static frames consume zero WASM memory; moving the pointer over
 * the canvas pre-warms the live session so clicks/toggles respond immediately,
 * and an LRU cap bounds concurrent live WASM instances per page.
 */
export function attachLazyLiveEngineSession(
  opts: LiveEngineSessionOptions & { readonly maxLiveSessions?: number },
): LazyLiveSessionHandle {
  const { canvas, benchCase } = opts;
  const maxLive = opts.maxLiveSessions ?? DEFAULT_MAX_LAZY_SESSIONS;

  let disposed = false;
  let activeSession: LiveEngineSession | null = null;
  let mounting: Promise<void> | null = null;
  const pendingEvents: QueuedPointerEvent[] = [];

  const poolEntry: LazyPoolEntry = {
    evict() {
      if (activeSession !== null) {
        activeSession.dispose();
        activeSession = null;
      }
      if (!disposed) {
        wireBootstrap();
      }
    },
  };

  const replayPending = (session: LiveEngineSession): void => {
    if (pendingEvents.length === 0) return;
    for (const queued of pendingEvents.splice(0)) {
      session.ui.input.pointer(queued);
    }
    session.paintNow();
  };

  const ensureMounted = (): void => {
    if (disposed || activeSession !== null || mounting !== null) return;
    mounting = mountLiveEngineSession(opts)
      .then((session) => {
        mounting = null;
        if (disposed) {
          session.dispose();
          return;
        }
        activeSession = session;
        unwireBootstrap();
        touchLazyPool(poolEntry, maxLive);
        replayPending(session);
      })
      .catch(() => {
        mounting = null;
        pendingEvents.length = 0;
      });
  };

  const onBootstrapEnter = (): void => {
    ensureMounted();
  };

  const onBootstrapDown = (ev: PointerEvent): void => {
    if (disposed || activeSession !== null) return;
    canvas.focus({ preventScroll: true });
    pendingEvents.push(toQueuedPointer(canvas, benchCase.width, benchCase.height, 'down', ev));
    ensureMounted();
  };

  const onBootstrapUp = (ev: PointerEvent): void => {
    if (disposed || activeSession !== null || pendingEvents.length === 0) return;
    pendingEvents.push(toQueuedPointer(canvas, benchCase.width, benchCase.height, 'up', ev));
  };

  const wireBootstrap = (): void => {
    canvas.addEventListener('pointerenter', onBootstrapEnter);
    canvas.addEventListener('pointerdown', onBootstrapDown);
    canvas.addEventListener('pointerup', onBootstrapUp);
  };

  const unwireBootstrap = (): void => {
    canvas.removeEventListener('pointerenter', onBootstrapEnter);
    canvas.removeEventListener('pointerdown', onBootstrapDown);
    canvas.removeEventListener('pointerup', onBootstrapUp);
  };

  wireBootstrap();

  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      unwireBootstrap();
      pendingEvents.length = 0;
      removeFromLazyPool(poolEntry);
      if (activeSession !== null) {
        activeSession.dispose();
        activeSession = null;
      }
    },
  };
}
