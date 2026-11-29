import type { UiGpuFrame } from '@forgeax/engine-types';
import { parseHtmlAuthoring } from '@forgeax/engine-ui/authoring';
import type { NativeCanvas2DConstructor } from './canvas2d.js';
import { assertUiSupport, BlitzDocument, type UiElement } from './dom.js';
import { type BlitzDesktopInput, BlitzInput } from './input.js';
import { BlitzResources, type UiResources } from './resources.js';

export type {
  BlitzDesktopInput,
  BlitzUiInput,
  UiKeyInput,
  UiPointerInput,
  UiTextEditor,
} from './input.js';

import type { UiWasmHost } from './wasm-host.js';

export {
  createNativeCanvas,
  NATIVE_CANVAS_HANDLE,
  type NativeCanvas2DConstructor,
  type NativeCanvas2DHandle,
  NativeCanvasGradient,
  NativeCanvasRenderingContext2D,
  type NativeImageData,
  type NativeOffscreenCanvas,
} from './canvas2d.js';
export { UiDomError, UiElement, UiNode } from './dom.js';
export { gpuShaders } from './gpu-shaders.js';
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
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly borderRadius: number;
}

export interface BlitzUi {
  readonly document: Document;
  readonly input: BlitzDesktopInput;
  loadResources(): Promise<void>;
  addFont(bytes: Uint8Array, familyName?: string): void;
  paint(timeMs: number): Uint8Array | null;
  /** Zero-JS-copy Rust paint + pipelined GPU UI handoff into RenderKernel. Returns true if dirty & queued. */
  paintIntoKernel(timeMs: number, kernel: unknown, texId: number, revision: number): boolean;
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
  /** Optional native paint phase timing profile (`resolveUs`, `paintSceneUs`, `uploadedImageBytes`, `imageCount`, `dirtyPaints`). */
  paintProfile?(): {
    readonly resolveUs: number;
    readonly paintSceneUs: number;
    readonly uploadedImageBytes: number;
    readonly imageCount: number;
    readonly dirtyPaints: number;
  } | null;
  paintGpu(timeMs: number): UiGpuFrame | null;
  resize(width: number, height: number, pixelRatio?: number): void;
  setReducedMotion(reduce: boolean): void;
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
}

interface PromotedCanvasCoreOps {
  set_canvas_layer_promoted?: (id: bigint, promoted: boolean) => void;
  element_layer_rect?: (id: bigint) => Float64Array;
}

function isElementConnected(dom: BlitzDocument, el: UiElement): boolean {
  try {
    return el.isConnected;
  } catch {
    dom.canvases.delete(el);
    return false;
  }
}

function retireDetachedPromotedCanvases(
  dom: BlitzDocument,
  promotedState: Map<UiElement, PromotedCanvasState>,
): void {
  for (const [el, st] of promotedState) {
    let connected = false;
    try {
      connected = el.isConnected && dom.canvases.has(el);
    } catch {
      connected = false;
    }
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
  if (!isElementConnected(dom, el)) return undefined;

  if (!dom.promotedCanvases.has(el)) {
    dom.promotedCanvases.add(el);
    try {
      coreAny.set_canvas_layer_promoted?.(el.coreId, true);
    } catch {
      return undefined;
    }
  }

  let rect: Float64Array | undefined;
  try {
    rect = coreAny.element_layer_rect?.(el.coreId);
  } catch {
    return undefined;
  }
  if (!rect) return undefined;
  const width = rect[2] ?? 0;
  const height = rect[3] ?? 0;
  if (width <= 0.5 || height <= 0.5) return undefined;

  const st = ensurePromotedCanvasState(
    promotedState,
    el,
    Math.max(1, handle.width | 0),
    Math.max(1, handle.height | 0),
    allocateTexture,
    destroyTexture,
  );
  const nextRev = handle.uploadToKernel(targetKernel, st.texId, st.uploadSeq, st.lastUploadedRev);
  if (nextRev !== st.lastUploadedRev) {
    st.lastUploadedRev = nextRev;
    st.uploadSeq = (st.uploadSeq + 1) >>> 0 || 1;
  }
  return {
    texId: st.texId,
    x: rect[0] ?? 0,
    y: rect[1] ?? 0,
    width,
    height,
    borderRadius: rect[4] ?? 0,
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
  if (options.native) {
    core = options.native.with_resources(
      options.html,
      options.width,
      options.height,
      options.pixelRatio ?? 1,
      options.font ?? new Uint8Array(),
      options.fontFamily ?? null,
      options.resources?.baseUrl ?? 'https://forgeax-ui.invalid/',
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
      options.resources?.baseUrl ?? 'https://forgeax-ui.invalid/',
    ) as unknown as BlitzCoreDoc;
  }
  const resources = new BlitzResources(core, options.resources);
  let dom: BlitzDocument;
  try {
    if (options.reducedMotion !== undefined) core.set_reduced_motion(options.reducedMotion);
    dom = new BlitzDocument(core, options.onError, portableCheck, options.nativeCanvas);
  } catch (cause) {
    core.free();
    throw cause;
  }
  const input = new BlitzInput(dom);
  const promotedState = new Map<UiElement, PromotedCanvasState>();
  const activeLayers: BlitzCanvasLayer[] = [];
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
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
    },
    document: dom.root as unknown as Document,
    paint(timeMs: number): Uint8Array | null {
      dom.syncCanvases();
      dom.read('paint', (kernel) => kernel.set_time(timeMs));
      dom.time = timeMs;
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
    ): boolean {
      dom.syncCanvases();
      dom.read('paintIntoKernel', (kernel) => kernel.set_time(timeMs));
      dom.time = timeMs;
      dom.collect();
      const painted = dom.read('paintIntoKernel', (kernel) => {
        const k = kernel as unknown as {
          paint_into_kernel?: (target: unknown, id: number, rev: number) => boolean;
        };
        if (typeof k.paint_into_kernel === 'function') {
          return k.paint_into_kernel(targetKernel, texId, revision);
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
      if (disposed || dom.canvases.size === 0) return activeLayers;
      const coreAny = dom.core as unknown as PromotedCanvasCoreOps;
      if (
        typeof coreAny.set_canvas_layer_promoted !== 'function' ||
        typeof coreAny.element_layer_rect !== 'function'
      ) {
        return activeLayers;
      }

      retireDetachedPromotedCanvases(dom, promotedState);
      for (const el of dom.canvases) {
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
        };
      });
    },
    paintGpu(timeMs: number): UiGpuFrame | null {
      dom.syncCanvases();
      dom.read('paintGpu', (kernel) => kernel.set_time(timeMs));
      dom.time = timeMs;
      dom.collect();
      const frame = dom.read('paintGpu', (kernel) => kernel.paint_gpu()) as UiGpuFrame | null;
      if (frame !== null) resources.start(options.onError);
      return frame;
    },
    setReducedMotion(reduce: boolean): void {
      dom.read('setReducedMotion', (kernel) => kernel.set_reduced_motion(reduce));
    },
    resize(width: number, height: number, pixelRatio = 1): void {
      dom.read('resize', (kernel) => kernel.set_viewport(width, height, pixelRatio));
    },
    elementFromPoint(x: number, y: number): Element | null {
      const id = dom.read('elementFromPoint', (kernel) => kernel.hit(x, y));
      return id === 0n ? null : (dom.wrap(id) as unknown as Element);
    },
    getComputedStyle(element: Element): Pick<CSSStyleDeclaration, 'getPropertyValue'> {
      const node = element as unknown as { readonly realm: BlitzDocument; readonly coreId: bigint };
      if (node.realm !== dom) throw new TypeError('Element belongs to a different UI document');
      return {
        getPropertyValue: (property) =>
          dom.read('getComputedStyle', (kernel) => kernel.computed_style(node.coreId, property)),
      };
    },
    dispose,
  };
}
