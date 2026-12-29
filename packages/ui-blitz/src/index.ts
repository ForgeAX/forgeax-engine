import type { UiGpuFrame } from '@forgeax/engine-types';
import { parseHtmlAuthoring } from '@forgeax/engine-ui/authoring';
import { bumpCanvasMeasureTextFontEpoch, type NativeCanvas2DConstructor } from './canvas2d.js';
import { assertUiSupport, BlitzDocument, UiDomError, UiElement } from './dom.js';
import { type BlitzDesktopInput, BlitzInput } from './input.js';
import { ensureGlobalPath2D, NativePath2D } from './path2d.js';
import { createResizeObservers } from './resize-observer.js';
import { BlitzResources, type UiResources } from './resources.js';

export type {
  BlitzDesktopInput,
  BlitzUiInput,
  UiKeyInput,
  UiPointerInput,
  UiTextEditor,
  UiWheelInput,
} from './input.js';
export { UiWheelEvent } from './input.js';

import type { UiWasmHost } from './wasm-host.js';

export * from './canvas2d.js';
export { escapeCssIdentifier } from './css.js';
export {
  UiComment,
  UiDomError,
  UiElement,
  UiEvent,
  UiNode,
  UiNodeFilter,
  UiShadowRoot,
  UiStyleSheet,
} from './dom.js';
export { gpuShaders } from './gpu-shaders.js';
export { createSessionHistory } from './history.js';

export { createNativeImage, type NativeImagePixels } from './image.js';
export {
  createNativeDOMMatrix2D,
  ensureGlobalPath2D,
  type NativeDOMMatrix2D,
  NativePath2D,
  type Path2DTarget,
} from './path2d.js';
export { uiBlitzPlugin } from './plugin.js';
export { UiResourceError, type UiResources } from './resources.js';
export type { UiWasmHost } from './wasm-host.js';

export interface NativeUiDocumentBinding {
  with_resources(
    html: string,
    width: number,
    height: number,
    scale: number,
    font: Uint8Array,
    fontFamily?: string | null,
    baseUrl?: string | null,
  ): unknown;
}

export interface BlitzUiOptions {
  readonly wasm?: UiWasmHost;
  /** Document class supplied by the native host or the already initialized, linked WASM module. */
  readonly native?: NativeUiDocumentBinding;
  /** Optional native N-API `NativeCanvas2D` constructor for first-class `<canvas>` elements inside Blitz. */
  readonly nativeCanvas?: NativeCanvas2DConstructor;
  /** Set false to bypass strict portable CSS/HTML validation when mounting full browser UI into native Stylo/Blitz. */
  readonly portableCheck?: boolean;
  readonly html: string;
  readonly width: number;
  readonly height: number;
  readonly pixelRatio?: number;
  readonly reducedMotion?: boolean;
  readonly font?: Uint8Array;
  /** CSS alias shared by the bootstrap face and companion @font-face subsets. */
  readonly fontFamily?: string;
  readonly resources?: UiResources;
  readonly onError: (error: unknown) => void;
  readonly signal?: AbortSignal;
}

export interface BlitzCanvasLayer {
  readonly texId: number;
  /** Geometry in physical UI viewport pixels. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly borderRadius: number;
  /** [x, y, width, height] relative to the UI viewport, with a top-left origin. */
  readonly viewportRect: readonly [number, number, number, number];
  /** True when bound into the native L3 GPU Compositor (`DrawPromotedCanvas`) in CSS Z-order. */
  readonly compositedInNativeUi?: boolean;
}

export interface UiSafeAreaInsets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export interface BlitzUi {
  readonly document: Document;
  readonly customElements: BlitzDocument['customElements'];
  readonly ResizeObserver: typeof ResizeObserver;
  readonly Path2D: typeof NativePath2D;
  readonly input: BlitzDesktopInput;
  loadResources(): Promise<void>;
  setCanvasTexture(
    element: Element,
    texture: { id: number; width: number; height: number; dynamic?: boolean } | null,
  ): void;
  addFont(bytes: Uint8Array, familyName?: string): void;
  paint(timeMs: number): Uint8Array | null;
  /** Zero-JS-copy Rust paint + pipelined GPU UI handoff into RenderKernel. Returns true if dirty & queued. */
  paintIntoKernel(
    timeMs: number,
    kernel: unknown,
    texId: number,
    revision: number,
    backdrop?: boolean,
  ): boolean;
  /**
   * Synchronizes all connected `<canvas>` elements as decoupled GPU compositor layers.
   * Each canvas uploads directly to its own small `DynamicTexture` only when its revision
   * advances — zero Stylo CSS recalc, zero Taffy relayout, and zero full-screen `vello_gpu` redraw.
   */
  syncPromotedCanvases(
    kernel: unknown,
    allocateTexture: (width: number, height: number) => number,
    destroyTexture: (texId: number) => void,
    timeMs?: number,
  ): readonly BlitzCanvasLayer[];
  /** Active native Blitz raster backend ('vello_gpu' | 'vello_cpu' | 'wasm'). */
  paintBackend(): string;
  /** True when the native L2-B/L3 GPU Compositor is active on the current frame. */
  isCompositorActive?(): boolean;
  /** Enables or disables L2-B/L3 GPU Compositor (for Golden Oracle full-scene comparison). */
  setCompositorEnabled?(enabled: boolean): void;
  /** Last native paint phase timings and cumulative attempt and queue counts. */
  paintProfile?(): {
    readonly resolveUs: number;
    readonly paintSceneUs: number;
    readonly uploadedImageBytes: number;
    readonly imageCount: number;
    readonly dirtyPaints: number;
    readonly paintAttempts: number | null;
  } | null;
  paintGpu(timeMs: number): UiGpuFrame | null;
  resize(width: number, height: number, pixelRatio?: number): void;
  setReducedMotion(reduce: boolean): void;
  /** Supply viewport safe-area insets in CSS pixels for the native document. */
  setSafeAreaInsets(insets: UiSafeAreaInsets): void;
  elementFromPoint(x: number, y: number): Element | null;
  getComputedStyle(element: Element): Pick<CSSStyleDeclaration, 'getPropertyValue'>;
  dispose(): void;
}

interface PromotedCanvasState {
  texId: number;
  texWidth: number;
  texHeight: number;
  lastUploadedRev: number;
  uploadSeq: number;
  destroyFn: (texId: number) => void;
  lastLayoutEpoch: number;
  lastLayerRect: Float64Array | undefined;
  boundEncodedTexId: number;
  boundWidth: number;
  boundHeight: number;
}

interface PromotedCanvasCoreOps {
  set_canvas_layer_promoted?: (id: bigint, promoted: boolean) => void;
  set_canvas_texture?: (id: bigint, texture: number, width: number, height: number) => void;
  paint_backend?: () => string;
  is_compositor_active?: () => boolean;
  set_compositor_enabled?: (enabled: boolean) => void;
  element_layer_rect?: (id: bigint) => Float64Array;
  batch_geometry?: (ids: BigUint64Array) => Float64Array;
}

interface NativeZOrderCache {
  paintBackendFn: PromotedCanvasCoreOps['paint_backend'];
  paintBackend: string | undefined;
  compositorFn: PromotedCanvasCoreOps['is_compositor_active'];
  setCanvasTexFn: PromotedCanvasCoreOps['set_canvas_texture'];
  compositorDirty: boolean;
  supported: boolean | undefined;
}

function createNativeZOrderCache(): NativeZOrderCache {
  return {
    paintBackendFn: undefined,
    paintBackend: undefined,
    compositorFn: undefined,
    setCanvasTexFn: undefined,
    compositorDirty: true,
    supported: undefined,
  };
}

function getCachedPaintBackend(coreAny: PromotedCanvasCoreOps, cache: NativeZOrderCache): string {
  const fn = coreAny.paint_backend;
  if (cache.paintBackend !== undefined && cache.paintBackendFn === fn) {
    return cache.paintBackend;
  }
  cache.paintBackendFn = fn;
  cache.paintBackend = typeof fn === 'function' ? fn.call(coreAny) : 'wasm';
  return cache.paintBackend;
}

function isNativeZOrderCanvasSupported(
  coreAny: PromotedCanvasCoreOps,
  cache: NativeZOrderCache,
): boolean {
  const setTexFn = coreAny.set_canvas_texture;
  const backendFn = coreAny.paint_backend;
  const compFn = coreAny.is_compositor_active;
  if (
    !cache.compositorDirty &&
    cache.supported !== undefined &&
    cache.setCanvasTexFn === setTexFn &&
    cache.paintBackendFn === backendFn &&
    cache.compositorFn === compFn
  ) {
    return cache.supported;
  }
  cache.setCanvasTexFn = setTexFn;
  cache.compositorFn = compFn;
  cache.compositorDirty = false;
  if (typeof setTexFn !== 'function') {
    cache.supported = false;
    return false;
  }
  const backend = getCachedPaintBackend(coreAny, cache);
  if (backend !== 'vello_gpu') {
    cache.supported = false;
    return false;
  }
  cache.supported = typeof compFn === 'function' ? compFn.call(coreAny) : true;
  return cache.supported;
}

function retireDetachedPromotedCanvases(
  dom: BlitzDocument,
  coreAny: PromotedCanvasCoreOps,
  promotedState: Map<UiElement, PromotedCanvasState>,
  activeCanvases: readonly UiElement[],
  onCoreMutate?: () => void,
): void {
  if (promotedState.size === 0) return;
  for (const [el, st] of promotedState) {
    const connected = activeCanvases.includes(el) && dom.hasRegisteredCanvas(el);
    if (!connected) {
      if (st.boundEncodedTexId !== 0) {
        try {
          coreAny.set_canvas_texture?.(el.coreId, 0, 0, 0);
          onCoreMutate?.();
        } catch {
          // Node may already be collected.
        }
      }
      try {
        st.destroyFn(st.texId);
      } catch {
        // Ignore already-freed texture errors.
      }
      promotedState.delete(el);
      dom.promotedCanvases.delete(el);
    }
  }
}

function ensurePromotedCanvasState(
  promotedState: Map<UiElement, PromotedCanvasState>,
  el: UiElement,
  cw: number,
  ch: number,
  allocateTexture: (width: number, height: number) => number,
  destroyTexture: (texId: number) => void,
): PromotedCanvasState {
  let st = promotedState.get(el);
  if (!st) {
    st = {
      texId: allocateTexture(cw, ch),
      texWidth: cw,
      texHeight: ch,
      lastUploadedRev: -1,
      uploadSeq: 1,
      destroyFn: destroyTexture,
      lastLayoutEpoch: -1,
      lastLayerRect: undefined,
      boundEncodedTexId: 0,
      boundWidth: 0,
      boundHeight: 0,
    };
    promotedState.set(el, st);
  } else if (st.texWidth !== cw || st.texHeight !== ch) {
    st.texWidth = cw;
    st.texHeight = ch;
    st.lastUploadedRev = -1;
  }
  return st;
}

/**
 * Wire-format `borderRadius` sentinel emitted by `element_layer_rect` / `batch_geometry`
 * when a `<canvas>` is visible (`CanvasPromotionState::Inline`) but must demote to inline
 * UI painting because CSS effects or an opaque ancestor background prevent promotion.
 */
const CANVAS_LAYER_INLINE_BORDER_RADIUS = -1;

function ensureCanvasMarkedPromoted(
  dom: BlitzDocument,
  coreAny: PromotedCanvasCoreOps,
  el: UiElement,
  nativeZOrderCanvas: boolean,
): boolean {
  if (dom.promotedCanvases.has(el)) return true;
  dom.promotedCanvases.add(el);
  if (nativeZOrderCanvas) return true;
  try {
    coreAny.set_canvas_layer_promoted?.(el.coreId, true);
    return true;
  } catch {
    return false;
  }
}

function resolvePromotedCanvasRect(
  coreAny: PromotedCanvasCoreOps,
  existing: PromotedCanvasState | undefined,
  batchedRects: Map<bigint, Float64Array> | undefined,
  layoutEpoch: number,
  coreId: bigint,
): Float64Array | undefined {
  if (existing?.lastLayoutEpoch === layoutEpoch && existing.lastLayerRect !== undefined) {
    return existing.lastLayerRect;
  }
  if (batchedRects?.has(coreId)) return batchedRects.get(coreId);
  try {
    return coreAny.element_layer_rect?.(coreId);
  } catch {
    return undefined;
  }
}

function handleZeroSizedPromotedCanvas(
  coreAny: PromotedCanvasCoreOps,
  existing: PromotedCanvasState | undefined,
  hiddenLayoutEpochs: WeakMap<UiElement, number>,
  el: UiElement,
  layoutEpoch: number,
  rect: Float64Array,
  onCoreMutate?: () => void,
): void {
  if (existing === undefined) {
    hiddenLayoutEpochs.set(el, layoutEpoch);
    return;
  }
  if (existing.boundEncodedTexId !== 0) {
    try {
      coreAny.set_canvas_texture?.(el.coreId, 0, 0, 0);
      onCoreMutate?.();
    } catch {
      // Ignore stale node errors.
    }
    existing.boundEncodedTexId = 0;
  }
  existing.lastLayoutEpoch = layoutEpoch;
  existing.lastLayerRect = rect;
}

function bindNativeZOrderCanvasTexture(
  coreAny: PromotedCanvasCoreOps,
  el: UiElement,
  st: PromotedCanvasState,
  onCoreMutate?: () => void,
): void {
  const encodedTexId = (st.texId | 0x80000000) >>> 0;
  if (
    st.boundEncodedTexId === encodedTexId &&
    st.boundWidth === st.texWidth &&
    st.boundHeight === st.texHeight
  ) {
    return;
  }
  try {
    coreAny.set_canvas_texture?.(el.coreId, encodedTexId, st.texWidth, st.texHeight);
    onCoreMutate?.();
    st.boundEncodedTexId = encodedTexId;
    st.boundWidth = st.texWidth;
    st.boundHeight = st.texHeight;
  } catch {
    // Fallback cleanly if binding fails.
  }
}

function rectNumber(rect: Float64Array, index: number): number {
  const value = rect[index];
  return value === undefined ? 0 : value;
}

function syncSinglePromotedCanvas(
  dom: BlitzDocument,
  coreAny: PromotedCanvasCoreOps,
  promotedState: Map<UiElement, PromotedCanvasState>,
  hiddenLayoutEpochs: WeakMap<UiElement, number>,
  batchedRects: Map<bigint, Float64Array> | undefined,
  layoutEpoch: number,
  el: UiElement,
  nativeZOrderCanvas: boolean,
  targetKernel: unknown,
  allocateTexture: (width: number, height: number) => number,
  destroyTexture: (texId: number) => void,
  onCoreMutate?: () => void,
): BlitzCanvasLayer | undefined {
  const handle = el.nativeCanvasHandle;
  if (!handle || typeof handle.uploadToKernel !== 'function') return undefined;

  const existing = promotedState.get(el);
  if (existing === undefined && hiddenLayoutEpochs.get(el) === layoutEpoch) return undefined;
  const rect = resolvePromotedCanvasRect(coreAny, existing, batchedRects, layoutEpoch, el.coreId);
  if (!rect) return undefined;
  const x = rectNumber(rect, 0);
  const y = rectNumber(rect, 1);
  const width = rectNumber(rect, 2);
  const height = rectNumber(rect, 3);
  const borderRadius = rectNumber(rect, 4);
  const viewportWidth = rect[5];
  const viewportHeight = rect[6];
  if (width <= 0.5 || height <= 0.5) {
    if (borderRadius <= CANVAS_LAYER_INLINE_BORDER_RADIUS && dom.promotedCanvases.has(el)) {
      dom.promotedCanvases.delete(el);
      try {
        coreAny.set_canvas_layer_promoted?.(el.coreId, false);
        onCoreMutate?.();
      } catch {
        // Ignore stale node errors during demotion.
      }
    }
    handleZeroSizedPromotedCanvas(
      coreAny,
      existing,
      hiddenLayoutEpochs,
      el,
      layoutEpoch,
      rect,
      onCoreMutate,
    );
    return undefined;
  }
  if (!ensureCanvasMarkedPromoted(dom, coreAny, el, nativeZOrderCanvas)) return undefined;
  hiddenLayoutEpochs.delete(el);
  if (!viewportWidth || !viewportHeight) {
    throw new Error('Promoted canvas geometry requires the native UI viewport dimensions');
  }

  const st = ensurePromotedCanvasState(
    promotedState,
    el,
    Math.max(1, handle.width | 0),
    Math.max(1, handle.height | 0),
    allocateTexture,
    destroyTexture,
  );
  st.lastLayoutEpoch = layoutEpoch;
  st.lastLayerRect = rect;
  const nextRev = handle.uploadToKernel(targetKernel, st.texId, st.uploadSeq, st.lastUploadedRev);
  if (nextRev !== st.lastUploadedRev) {
    st.lastUploadedRev = nextRev;
    st.uploadSeq = (st.uploadSeq + 1) >>> 0 || 1;
  }
  if (nativeZOrderCanvas) bindNativeZOrderCanvasTexture(coreAny, el, st, onCoreMutate);
  const composited = nativeZOrderCanvas && st.boundEncodedTexId !== 0;
  return {
    texId: st.texId,
    x,
    y,
    width,
    height,
    borderRadius,
    viewportRect: [
      x / viewportWidth,
      y / viewportHeight,
      width / viewportWidth,
      height / viewportHeight,
    ],
    ...(composited ? { compositedInNativeUi: true } : {}),
  };
}

function tickPromotedCanvasClock(
  dom: BlitzDocument,
  clockGate: FrameClockGate,
  timeMs: number,
): void {
  const prevTime = dom.time;
  clockGate.recordFrameClock(dom, 'syncPromotedCanvases', timeMs);
  if (clockGate.shouldTick(timeMs)) {
    clockGate.syncCoreClock(dom, 'syncPromotedCanvases', timeMs);
    if (timeMs !== prevTime) dom.bumpVisualStyleEpoch();
  }
}

function collectStalePromotedCanvasIds(
  dom: BlitzDocument,
  coreAny: PromotedCanvasCoreOps,
  promotedState: Map<UiElement, PromotedCanvasState>,
  hiddenCanvasEpochs: WeakMap<UiElement, number>,
  activeCanvases: readonly UiElement[],
  layoutEpoch: number,
  nativeZOrder: boolean,
): bigint[] | undefined {
  let staleIds: bigint[] | undefined;
  for (let i = 0; i < activeCanvases.length; i++) {
    const el = activeCanvases[i] as UiElement;
    const handle = el.nativeCanvasHandle;
    if (!handle || typeof handle.uploadToKernel !== 'function') continue;
    if (!ensureCanvasMarkedPromoted(dom, coreAny, el, nativeZOrder)) continue;
    const existing = promotedState.get(el);
    if (existing === undefined && hiddenCanvasEpochs.get(el) === layoutEpoch) continue;
    if (existing?.lastLayoutEpoch === layoutEpoch && existing.lastLayerRect !== undefined) {
      continue;
    }
    if (staleIds === undefined) staleIds = [];
    staleIds.push(el.coreId);
  }
  return staleIds;
}

function batchStalePromotedCanvasRects(
  dom: BlitzDocument,
  coreAny: PromotedCanvasCoreOps,
  promotedState: Map<UiElement, PromotedCanvasState>,
  hiddenCanvasEpochs: WeakMap<UiElement, number>,
  activeCanvases: readonly UiElement[],
  layoutEpoch: number,
  nativeZOrder: boolean,
  deviceScale: number,
  resizeObservers: { collectTargetIds(out: Set<bigint>): void },
): Map<bigint, Float64Array> | undefined {
  if (typeof coreAny.batch_geometry !== 'function') return undefined;
  const staleIds = collectStalePromotedCanvasIds(
    dom,
    coreAny,
    promotedState,
    hiddenCanvasEpochs,
    activeCanvases,
    layoutEpoch,
    nativeZOrder,
  );
  if (staleIds === undefined) return undefined;
  try {
    const batchIdSet = new Set<bigint>(staleIds);
    resizeObservers.collectTargetIds(batchIdSet);
    const shared = dom.getBatchedGeometry(Array.from(batchIdSet), deviceScale);
    if (shared === undefined) return undefined;
    const batchedRects = new Map<bigint, Float64Array>();
    for (const staleId of staleIds) {
      const full = shared.get(staleId);
      if (full !== undefined) batchedRects.set(staleId, full.subarray(7, 14));
    }
    return batchedRects;
  } catch {
    return undefined;
  }
}

interface ClockScheduleCoreOps {
  needs_clock_tick?: () => boolean;
  next_animation_wake_ms?: () => number;
  set_time(timeMs: number): void;
  mutations?: { readonly pendingOps?: number };
}

const CORE_MUTATING_METHODS = [
  'attach_shadow',
  'set_attribute',
  'show_modal',
  'insert',
  'remove',
  'set_text_content',
  'set_inner_html',
  'set_style_prop',
  'remove_style_prop',
  'set_style',
  'set_viewport',
  'set_safe_area_insets',
  'set_reduced_motion',
  'show_validation_message',
  'focus',
  'select_input_text',
  'keyboard_focus',
  'set_hover',
  'set_hover_at',
  'set_active',
  'scroll_to',
  'scroll_into_view',
  'scroll_by_user',
  'scrollbar_pointer',
  'set_select_index',
  'set_option_selected',
  'select_key',
  'select_pointer',
  'select_close',
  'set_input_checked',
  'set_input_value',
  'reset_form',
  'range_pointer',
  'range_key',
  'number_step',
  'input_step',
  'set_input_text',
  'set_input_selection',
  'resource_response',
  'resource_failed',
  'add_font',
  'set_canvas_image',
  'set_canvas_layer_promoted',
  'set_canvas_texture',
  'set_compositor_enabled',
  'set_compositor_layer_budget',
  'sync_canvas_node',
  'reset_gpu_image_cache',
] as const;

interface FrameClockGate {
  markDirty(): void;
  recordFrameClock(dom: BlitzDocument, operation: string, timeMs: number): void;
  shouldTick(timeMs: number): boolean;
  syncCoreClock(dom: BlitzDocument, operation: string, timeMs: number): void;
  afterPaint(): void;
}

function pendingNativeMutationOps(core: ClockScheduleCoreOps): number {
  return core.mutations?.pendingOps ?? 0;
}

function createFrameClockGate(
  core: ConstructorParameters<typeof BlitzDocument>[0],
): FrameClockGate {
  const schedCore = core as unknown as ClockScheduleCoreOps;
  let hostDirty = true;
  let lastCoreTimeMs = Number.NaN;
  let pendingClockMs = Number.NaN;
  let cachedNeedsClockTick = true;
  let cachedNextWakeMs = Number.NEGATIVE_INFINITY;
  let internalClockSync = false;

  const origSetTime = schedCore.set_time;
  if (typeof origSetTime === 'function') {
    Object.defineProperty(core, 'set_time', {
      configurable: true,
      writable: true,
      value(this: unknown, timeMs: number) {
        const res = origSetTime.call(this, timeMs);
        lastCoreTimeMs = timeMs;
        pendingClockMs = timeMs;
        if (!internalClockSync) hostDirty = true;
        return res;
      },
    });
  }

  for (const name of CORE_MUTATING_METHODS) {
    const fn = (core as unknown as Record<string, unknown>)[name];
    if (typeof fn !== 'function') continue;
    const orig = fn as (...args: unknown[]) => unknown;
    Object.defineProperty(core, name, {
      configurable: true,
      writable: true,
      value(this: unknown, a0?: unknown, a1?: unknown, a2?: unknown, a3?: unknown) {
        if (Number.isFinite(pendingClockMs) && pendingClockMs !== lastCoreTimeMs) {
          internalClockSync = true;
          try {
            schedCore.set_time(pendingClockMs);
          } finally {
            internalClockSync = false;
          }
        }
        hostDirty = true;
        // biome-ignore lint/complexity/noArguments: avoid rest-parameter array allocation on every native UI mutation.
        switch (arguments.length) {
          case 0:
            return orig.call(this);
          case 1:
            return orig.call(this, a0);
          case 2:
            return orig.call(this, a0, a1);
          case 3:
            return orig.call(this, a0, a1, a2);
          case 4:
            return orig.call(this, a0, a1, a2, a3);
          default: {
            // biome-ignore lint/complexity/noArguments: fallback path for >4 native arguments.
            const rest = Array.prototype.slice.call(arguments);
            return orig.apply(this, rest);
          }
        }
      },
    });
  }

  const refreshSchedule = () => {
    const wakeFn = schedCore.next_animation_wake_ms;
    const needsFn = schedCore.needs_clock_tick;
    if (typeof wakeFn !== 'function' && typeof needsFn !== 'function') {
      cachedNeedsClockTick = true;
      cachedNextWakeMs = Number.NEGATIVE_INFINITY;
      return;
    }
    cachedNeedsClockTick = typeof needsFn === 'function' ? Boolean(needsFn.call(schedCore)) : false;
    cachedNextWakeMs =
      typeof wakeFn === 'function'
        ? wakeFn.call(schedCore)
        : cachedNeedsClockTick
          ? Number.NEGATIVE_INFINITY
          : Number.POSITIVE_INFINITY;
  };

  const isClockDue = (timeMs: number): boolean =>
    timeMs !== lastCoreTimeMs && (cachedNeedsClockTick || timeMs >= cachedNextWakeMs);

  return {
    markDirty() {
      hostDirty = true;
    },
    recordFrameClock(dom, operation, timeMs) {
      const floorMs = Number.isFinite(pendingClockMs) ? pendingClockMs : lastCoreTimeMs;
      if (
        !Number.isFinite(timeMs) ||
        timeMs < 0 ||
        (Number.isFinite(floorMs) && timeMs < floorMs)
      ) {
        if (
          Number.isFinite(floorMs) &&
          (!Number.isFinite(lastCoreTimeMs) || floorMs > lastCoreTimeMs)
        ) {
          internalClockSync = true;
          try {
            dom.read(operation, (kernel) => kernel.set_time(floorMs));
            lastCoreTimeMs = floorMs;
          } finally {
            internalClockSync = false;
          }
        }
        dom.read(operation, (kernel) => kernel.set_time(timeMs));
      }
      pendingClockMs = timeMs;
      dom.time = timeMs;
    },
    shouldTick(timeMs) {
      return hostDirty || pendingNativeMutationOps(schedCore) > 0 || isClockDue(timeMs);
    },
    syncCoreClock(dom, operation, timeMs) {
      if (timeMs === lastCoreTimeMs) return;
      internalClockSync = true;
      try {
        if (dom.isDisposed) throw new UiDomError(operation, 'UI document disposed');
        try {
          dom.core.set_time(timeMs);
        } catch (cause) {
          throw new UiDomError(operation, cause);
        }
      } finally {
        internalClockSync = false;
      }
      lastCoreTimeMs = timeMs;
      pendingClockMs = timeMs;
      hostDirty = true;
    },
    afterPaint() {
      hostDirty = false;
      refreshSchedule();
    },
  };
}

/** A document-local standard subset; it never replaces browser globals. */
export async function createBlitzUi(options: BlitzUiOptions): Promise<BlitzUi> {
  options.signal?.throwIfAborted();
  const portableCheck = options.portableCheck ?? true;
  if (portableCheck) {
    assertUiSupport(
      'createBlitzUi',
      parseHtmlAuthoring(options.html, '<ui-document>', { portableOnly: true, context: 'document' })
        .diagnostics,
    );
  }
  type BlitzCoreDoc = ConstructorParameters<typeof BlitzDocument>[0];
  let core: BlitzCoreDoc;
  const baseUrl = options.resources?.baseUrl ?? 'https://forgeax-ui.invalid/';
  if (options.native) {
    core = options.native.with_resources(
      options.html,
      options.width,
      options.height,
      options.pixelRatio ?? 1,
      options.font ?? new Uint8Array(),
      options.fontFamily ?? null,
      baseUrl,
    ) as BlitzCoreDoc;
  } else {
    if (!options.wasm) {
      throw new Error('createBlitzUi requires either options.native or options.wasm');
    }
    const binding = await import('../pkg/ui-native.mjs');
    await binding.initialize(options.wasm);
    options.signal?.throwIfAborted();
    core = binding.UiDocument.with_resources(
      options.html,
      options.width,
      options.height,
      options.pixelRatio ?? 1,
      options.font ?? new Uint8Array(),
      options.fontFamily,
      baseUrl,
    ) as unknown as BlitzCoreDoc;
  }
  const clockGate = createFrameClockGate(core);
  let lastPaintKernel: unknown;
  let lastPaintTexture: number | undefined;
  const resources = new BlitzResources(core, options.resources);
  let dom: BlitzDocument;
  try {
    if (options.reducedMotion !== undefined) core.set_reduced_motion(options.reducedMotion);
    if (options.nativeCanvas !== undefined) ensureGlobalPath2D();
    dom = new BlitzDocument(core, options.onError, portableCheck, options.nativeCanvas, baseUrl);
  } catch (cause) {
    core.free();
    throw cause;
  }
  const input = new BlitzInput(dom);
  let deviceScale = options.pixelRatio ?? 1;
  const resizeObservers = createResizeObservers(dom, () => deviceScale);
  const promotedState = new Map<UiElement, PromotedCanvasState>();
  const hiddenCanvasEpochs = new WeakMap<UiElement, number>();
  const nativeZOrderCache = createNativeZOrderCache();
  const activeLayers: BlitzCanvasLayer[] = [];
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    lastPaintKernel = undefined;
    resizeObservers.dispose();
    for (const st of promotedState.values()) {
      try {
        st.destroyFn(st.texId);
      } catch {
        // Best-effort cleanup of promoted layer textures.
      }
    }
    promotedState.clear();
    dom.promotedCanvases.clear();
    options.signal?.removeEventListener('abort', dispose);
    const failures: unknown[] = [];
    for (const release of [() => resources.dispose(), () => input.dispose(), () => dom.dispose()]) {
      try {
        release();
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'UI disposal failed');
  };
  options.signal?.addEventListener('abort', dispose, { once: true });
  try {
    await resources.load();
    options.signal?.throwIfAborted();
  } catch (cause) {
    try {
      dispose();
    } catch {
      // Preserve the primary resource/abort failure rather than masking it with disposal errors.
    }
    throw cause;
  }
  return {
    input,
    loadResources: () => resources.load(),
    addFont(bytes: Uint8Array, familyName?: string): void {
      dom.read('addFont', (kernel) => {
        const k = kernel as unknown as {
          add_font?: (b: Uint8Array, f?: string | null) => void;
        };
        if (typeof k.add_font === 'function') k.add_font(bytes, familyName ?? null);
      });
      dom.bumpLayoutMutationEpoch();
      bumpCanvasMeasureTextFontEpoch();
      dom.root.fonts.notifyLoaded();
    },
    document: dom.root as unknown as Document,
    customElements: dom.customElements,
    ResizeObserver: resizeObservers.ResizeObserver,
    Path2D: NativePath2D,
    setCanvasTexture(element, texture) {
      if (
        !(element instanceof UiElement) ||
        element.realm !== dom ||
        (element.localName !== 'canvas' && element.localName !== 'video')
      )
        throw new TypeError('Expected a canvas or video owned by this Blitz document');
      dom.read('canvasTexture', (core) => {
        const native = core as typeof core & {
          set_canvas_texture?: (id: bigint, texture: number, width: number, height: number) => void;
        };
        if (native.set_canvas_texture === undefined)
          throw new Error('Canvas textures require the native GPU painter');
        const encodedId = texture
          ? texture.dynamic
            ? (texture.id | 0x80000000) >>> 0
            : texture.id >>> 0
          : 0;
        native.set_canvas_texture(
          element.coreId,
          encodedId,
          texture?.width ?? 0,
          texture?.height ?? 0,
        );
      });
    },
    paint(timeMs: number): Uint8Array | null {
      clockGate.recordFrameClock(dom, 'paint', timeMs);
      dom.syncCanvases();
      resizeObservers.flush();
      dom.collect();
      if (!clockGate.shouldTick(timeMs)) {
        return null;
      }
      clockGate.syncCoreClock(dom, 'paint', timeMs);
      const bytes = dom.read('paint', (kernel) => kernel.paint());
      clockGate.afterPaint();
      if (bytes.length > 0) {
        nativeZOrderCache.compositorDirty = true;
        dom.bumpVisualStyleEpoch();
        resources.start(options.onError);
      }
      return bytes.length === 0 ? null : bytes;
    },
    paintIntoKernel(
      timeMs: number,
      targetKernel: unknown,
      texId: number,
      revision: number,
      backdrop = false,
    ): boolean {
      const linked = targetKernel as
        | { paintBlitzUi?: (doc: unknown, id: number, reset: boolean) => boolean }
        | undefined;
      const reset =
        linked?.paintBlitzUi !== undefined &&
        (targetKernel !== lastPaintKernel || texId !== lastPaintTexture);
      if (reset) clockGate.markDirty();
      clockGate.recordFrameClock(dom, 'paintIntoKernel', timeMs);
      dom.syncCanvases();
      resizeObservers.flush();
      dom.collectAuto();
      if (!clockGate.shouldTick(timeMs)) {
        return false;
      }
      clockGate.syncCoreClock(dom, 'paintIntoKernel', timeMs);
      if (dom.isDisposed) throw new UiDomError('paintIntoKernel', 'UI document disposed');
      let painted = false;
      try {
        const kernel = dom.core;
        const k = kernel as unknown as {
          paint_into_kernel?: (
            target: unknown,
            id: number,
            rev: number,
            backdrop: boolean,
          ) => boolean;
        };
        if (typeof k.paint_into_kernel === 'function') {
          painted = k.paint_into_kernel(targetKernel, texId, revision, backdrop);
        } else if (linked?.paintBlitzUi) {
          const queued = linked.paintBlitzUi(kernel, texId, reset);
          if (queued) {
            lastPaintKernel = targetKernel;
            lastPaintTexture = texId;
          }
          painted = queued;
        }
      } catch (cause) {
        throw new UiDomError('paintIntoKernel', cause);
      }
      clockGate.afterPaint();
      if (painted) {
        nativeZOrderCache.compositorDirty = true;
        dom.markPainted();
        resources.start(options.onError);
      }
      return painted;
    },
    syncPromotedCanvases(
      targetKernel: unknown,
      allocateTexture: (width: number, height: number) => number,
      destroyTexture: (texId: number) => void,
      timeMs?: number,
    ): readonly BlitzCanvasLayer[] {
      activeLayers.length = 0;
      if (disposed) return activeLayers;
      if (timeMs !== undefined) tickPromotedCanvasClock(dom, clockGate, timeMs);
      const activeCanvases = dom.activeCanvases();
      if (activeCanvases.length === 0 && promotedState.size === 0) return activeLayers;
      const coreAny = dom.core as unknown as PromotedCanvasCoreOps;
      if (
        typeof coreAny.set_canvas_layer_promoted !== 'function' ||
        typeof coreAny.element_layer_rect !== 'function'
      ) {
        return activeLayers;
      }

      const markDirty = () => clockGate.markDirty();
      retireDetachedPromotedCanvases(dom, coreAny, promotedState, activeCanvases, markDirty);
      if (activeCanvases.length === 0) return activeLayers;
      const nativeZOrder = isNativeZOrderCanvasSupported(coreAny, nativeZOrderCache);
      const coreVersion = dom.getCoreLayoutVersion();
      // A DOM mutation can dirty geometry before the native layout advances.
      const layoutEpoch =
        coreVersion >= 0 ? coreVersion + dom.layoutMutationEpoch : dom.rectMutationEpoch;
      const batchedRects = batchStalePromotedCanvasRects(
        dom,
        coreAny,
        promotedState,
        hiddenCanvasEpochs,
        activeCanvases,
        layoutEpoch,
        nativeZOrder,
        deviceScale,
        resizeObservers,
      );
      for (let i = 0; i < activeCanvases.length; i++) {
        const el = activeCanvases[i] as UiElement;
        const layer = syncSinglePromotedCanvas(
          dom,
          coreAny,
          promotedState,
          hiddenCanvasEpochs,
          batchedRects,
          layoutEpoch,
          el,
          nativeZOrder,
          targetKernel,
          allocateTexture,
          destroyTexture,
          markDirty,
        );
        if (layer !== undefined) activeLayers.push(layer);
      }
      return activeLayers;
    },
    paintBackend(): string {
      return dom.read('paintBackend', (kernel) =>
        getCachedPaintBackend(kernel as unknown as PromotedCanvasCoreOps, nativeZOrderCache),
      );
    },
    isCompositorActive(): boolean {
      return dom.read('isCompositorActive', (kernel) => {
        const k = kernel as unknown as PromotedCanvasCoreOps;
        const backend = getCachedPaintBackend(k, nativeZOrderCache);
        if (backend !== 'vello_gpu') return false;
        const active =
          typeof k.is_compositor_active === 'function' ? k.is_compositor_active() : true;
        nativeZOrderCache.compositorFn = k.is_compositor_active;
        nativeZOrderCache.setCanvasTexFn = k.set_canvas_texture;
        nativeZOrderCache.compositorDirty = false;
        nativeZOrderCache.supported = typeof k.set_canvas_texture === 'function' && active;
        return active;
      });
    },
    setCompositorEnabled(enabled: boolean): void {
      clockGate.markDirty();
      nativeZOrderCache.compositorDirty = true;
      dom.read('setCompositorEnabled', (kernel) => {
        const k = kernel as unknown as PromotedCanvasCoreOps;
        k.set_compositor_enabled?.(enabled);
      });
    },
    paintProfile() {
      return dom.read('paintProfile', (kernel) => {
        const k = kernel as unknown as { paint_profile?: () => Float64Array };
        if (typeof k.paint_profile !== 'function') return null;
        const p = k.paint_profile();
        return {
          resolveUs: p[0] ?? 0,
          paintSceneUs: p[1] ?? 0,
          uploadedImageBytes: p[2] ?? 0,
          imageCount: p[3] ?? 0,
          dirtyPaints: p[4] ?? 0,
          paintAttempts: Number.isFinite(p[5]) ? (p[5] ?? null) : null,
        };
      });
    },
    paintGpu(timeMs: number): UiGpuFrame | null {
      clockGate.recordFrameClock(dom, 'paintGpu', timeMs);
      dom.syncCanvases();
      resizeObservers.flush();
      dom.collect();
      if (!clockGate.shouldTick(timeMs)) {
        return null;
      }
      clockGate.syncCoreClock(dom, 'paintGpu', timeMs);
      const frame = dom.read('paintGpu', (kernel) => kernel.paint_gpu()) as UiGpuFrame | null;
      clockGate.afterPaint();
      if (frame !== null) {
        nativeZOrderCache.compositorDirty = true;
        dom.bumpVisualStyleEpoch();
        resources.start(options.onError);
      }
      return frame;
    },
    setSafeAreaInsets({ top, right, bottom, left }: UiSafeAreaInsets): void {
      dom.read('setSafeAreaInsets', (kernel) => {
        const binding = kernel as BlitzCoreDoc & {
          set_safe_area_insets(top: number, right: number, bottom: number, left: number): void;
        };
        binding.set_safe_area_insets(top, right, bottom, left);
      });
      dom.bumpLayoutMutationEpoch();
      if (dom.hasActiveFocus()) dom.reconcileFocus(undefined, true);
    },
    setReducedMotion(reduce: boolean): void {
      dom.read('setReducedMotion', (kernel) => kernel.set_reduced_motion(reduce));
      dom.bumpLayoutMutationEpoch();
      if (dom.hasActiveFocus()) dom.reconcileFocus(undefined, true);
    },
    resize(width: number, height: number, pixelRatio = 1): void {
      deviceScale = pixelRatio;
      dom.read('resize', (kernel) => kernel.set_viewport(width, height, pixelRatio));
      dom.bumpLayoutMutationEpoch();
      if (dom.hasActiveFocus()) dom.reconcileFocus(undefined, true);
    },
    elementFromPoint(x: number, y: number): Element | null {
      const id = dom.read('elementFromPoint', (kernel) => kernel.hit(x, y));
      return id === 0n ? null : (dom.wrap(id) as unknown as Element);
    },
    getComputedStyle(element: Element): Pick<CSSStyleDeclaration, 'getPropertyValue'> {
      const node = element as unknown as UiElement;
      if (node.realm !== dom) throw new TypeError('Element belongs to a different UI document');
      const getPropertyValue = (property: string) => node.getComputedStyleValue(property);
      return new Proxy(
        { getPropertyValue },
        {
          get(target, name) {
            if (name === 'getPropertyValue') return target.getPropertyValue;
            if (typeof name !== 'string') return undefined;
            return getPropertyValue(name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`));
          },
        },
      );
    },
    dispose,
  };
}
