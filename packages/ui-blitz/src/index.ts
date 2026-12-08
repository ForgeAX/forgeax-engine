import type { UiGpuFrame } from '@forgeax/engine-types';
import { parseHtmlAuthoring } from '@forgeax/engine-ui/authoring';
import type { NativeCanvas2DConstructor } from './canvas2d.js';
import { assertUiSupport, BlitzDocument, UiElement } from './dom.js';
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
  /** Optional native N-API `NativeUiDocument` class (Zero-WASM across all 4 native platforms). */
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
  ): readonly BlitzCanvasLayer[];
  /** Active native Blitz raster backend ('vello_gpu' | 'vello_cpu' | 'wasm'). */
  paintBackend(): string;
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
}

interface PromotedCanvasCoreOps {
  set_canvas_layer_promoted?: (id: bigint, promoted: boolean) => void;
  element_layer_rect?: (id: bigint) => Float64Array;
}

function retireDetachedPromotedCanvases(
  dom: BlitzDocument,
  promotedState: Map<UiElement, PromotedCanvasState>,
  activeCanvases: readonly UiElement[],
): void {
  if (promotedState.size === 0) return;
  for (const [el, st] of promotedState) {
    const connected = activeCanvases.includes(el) && dom.hasRegisteredCanvas(el);
    if (!connected) {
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
    };
    promotedState.set(el, st);
  } else if (st.texWidth !== cw || st.texHeight !== ch) {
    st.texWidth = cw;
    st.texHeight = ch;
    st.lastUploadedRev = -1;
  }
  return st;
}

function syncSinglePromotedCanvas(
  dom: BlitzDocument,
  coreAny: PromotedCanvasCoreOps,
  promotedState: Map<UiElement, PromotedCanvasState>,
  el: UiElement,
  targetKernel: unknown,
  allocateTexture: (width: number, height: number) => number,
  destroyTexture: (texId: number) => void,
): BlitzCanvasLayer | undefined {
  const handle = el.nativeCanvasHandle;
  if (!handle || typeof handle.uploadToKernel !== 'function') return undefined;

  if (!dom.promotedCanvases.has(el)) {
    dom.promotedCanvases.add(el);
    try {
      coreAny.set_canvas_layer_promoted?.(el.coreId, true);
    } catch {
      return undefined;
    }
  }

  const layoutEpoch = dom.layoutMutationEpoch;
  const existing = promotedState.get(el);
  let rect: Float64Array | undefined;
  if (
    existing !== undefined &&
    existing.lastLayoutEpoch === layoutEpoch &&
    existing.lastLayerRect !== undefined
  ) {
    rect = existing.lastLayerRect;
  } else {
    try {
      rect = coreAny.element_layer_rect?.(el.coreId);
    } catch {
      return undefined;
    }
  }
  if (!rect) return undefined;
  const [x = 0, y = 0, width = 0, height = 0, borderRadius = 0, viewportWidth, viewportHeight] =
    rect;
  if (width <= 0.5 || height <= 0.5) return undefined;
  if (!viewportWidth || !viewportHeight)
    throw new Error('Promoted canvas geometry requires the native UI viewport dimensions');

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
  const activeLayers: BlitzCanvasLayer[] = [];
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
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
    dispose();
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
      dom.syncCanvases();
      dom.read('paint', (kernel) => kernel.set_time(timeMs));
      dom.time = timeMs;
      resizeObservers.flush();
      dom.collect();
      const bytes = dom.read('paint', (kernel) => kernel.paint());
      if (bytes.length > 0) resources.start(options.onError);
      return bytes.length === 0 ? null : bytes;
    },
    paintIntoKernel(
      timeMs: number,
      targetKernel: unknown,
      texId: number,
      revision: number,
      backdrop = false,
    ): boolean {
      dom.syncCanvases();
      dom.read('paintIntoKernel', (kernel) => kernel.set_time(timeMs));
      dom.time = timeMs;
      resizeObservers.flush();
      dom.collect();
      const painted = dom.read('paintIntoKernel', (kernel) => {
        const k = kernel as unknown as {
          paint_into_kernel?: (
            target: unknown,
            id: number,
            rev: number,
            backdrop: boolean,
          ) => boolean;
        };
        if (typeof k.paint_into_kernel === 'function') {
          return k.paint_into_kernel(targetKernel, texId, revision, backdrop);
        }
        return false;
      });
      if (painted) resources.start(options.onError);
      return painted;
    },
    syncPromotedCanvases(
      targetKernel: unknown,
      allocateTexture: (width: number, height: number) => number,
      destroyTexture: (texId: number) => void,
    ): readonly BlitzCanvasLayer[] {
      activeLayers.length = 0;
      if (disposed) return activeLayers;
      const activeCanvases = dom.activeCanvases();
      if (activeCanvases.length === 0 && promotedState.size === 0) return activeLayers;
      const coreAny = dom.core as unknown as PromotedCanvasCoreOps;
      if (
        typeof coreAny.set_canvas_layer_promoted !== 'function' ||
        typeof coreAny.element_layer_rect !== 'function'
      ) {
        return activeLayers;
      }

      retireDetachedPromotedCanvases(dom, promotedState, activeCanvases);
      for (let i = 0; i < activeCanvases.length; i++) {
        const el = activeCanvases[i] as UiElement;
        const layer = syncSinglePromotedCanvas(
          dom,
          coreAny,
          promotedState,
          el,
          targetKernel,
          allocateTexture,
          destroyTexture,
        );
        if (layer !== undefined) activeLayers.push(layer);
      }
      return activeLayers;
    },
    paintBackend(): string {
      return dom.read('paintBackend', (kernel) => {
        const k = kernel as unknown as { paint_backend?: () => string };
        return typeof k.paint_backend === 'function' ? k.paint_backend() : 'wasm';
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
      dom.syncCanvases();
      dom.read('paintGpu', (kernel) => kernel.set_time(timeMs));
      dom.time = timeMs;
      resizeObservers.flush();
      dom.collect();
      const frame = dom.read('paintGpu', (kernel) => kernel.paint_gpu()) as UiGpuFrame | null;
      if (frame !== null) resources.start(options.onError);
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
    },
    setReducedMotion(reduce: boolean): void {
      dom.read('setReducedMotion', (kernel) => kernel.set_reduced_motion(reduce));
      dom.bumpLayoutMutationEpoch();
    },
    resize(width: number, height: number, pixelRatio = 1): void {
      deviceScale = pixelRatio;
      dom.read('resize', (kernel) => kernel.set_viewport(width, height, pixelRatio));
      dom.bumpLayoutMutationEpoch();
    },
    elementFromPoint(x: number, y: number): Element | null {
      const id = dom.read('elementFromPoint', (kernel) => kernel.hit(x, y));
      return id === 0n ? null : (dom.wrap(id) as unknown as Element);
    },
    getComputedStyle(element: Element): Pick<CSSStyleDeclaration, 'getPropertyValue'> {
      const node = element as unknown as { readonly realm: BlitzDocument; readonly coreId: bigint };
      if (node.realm !== dom) throw new TypeError('Element belongs to a different UI document');
      const getPropertyValue = (property: string) =>
        dom.read('getComputedStyle', (kernel) => kernel.computed_style(node.coreId, property));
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
