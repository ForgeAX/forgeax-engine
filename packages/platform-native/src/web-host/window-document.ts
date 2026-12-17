// Document Proxy, GPU Caps Probe, and Window/RAF shims for Native Web Hosts.
import { type BlitzUi, createSessionHistory } from '@forgeax/engine-ui-blitz';
import type { NativeHostSpi } from '../spi.js';
import { installNativeDomEventConstructors } from './dom-events.js';
import { NativeCSS } from './web-globals.js';

export interface NativeGpuCapsStats {
  readonly backendName: string;
  readonly adapterName: string;
  readonly textureCompressionBc?: boolean;
  readonly textureCompressionEtc2?: boolean;
  readonly textureCompressionAstc?: boolean;
}

export interface NativeIframeStubWindow {
  postMessage(message: unknown, targetOrigin?: string): void;
  focus(): void;
}

export type NativeIframeSrcHandler = (
  src: string,
  stubWindow: NativeIframeStubWindow,
  origin: string,
) => void;

export interface NativeViewportState {
  pixelWidth: number;
  pixelHeight: number;
  logicalWidth: number;
  logicalHeight: number;
  pixelRatio: number;
}

export function createGpuCapsProbe(stats: NativeGpuCapsStats): Record<string, unknown> {
  const exts: string[] = [
    'WEBGL_debug_renderer_info',
    'WEBGL_lose_context',
    'EXT_texture_filter_anisotropic',
  ];
  if (stats.textureCompressionBc) {
    exts.push(
      'WEBGL_compressed_texture_s3tc',
      'WEBGL_compressed_texture_s3tc_srgb',
      'EXT_texture_compression_rgtc',
      'EXT_texture_compression_bptc',
    );
  }
  if (stats.textureCompressionEtc2) exts.push('WEBGL_compressed_texture_etc');
  if (stats.textureCompressionAstc) exts.push('WEBGL_compressed_texture_astc');
  const extSet = new Set(exts.map((e) => e.toLowerCase()));

  return {
    RENDERER: 0x1f01,
    VENDOR: 0x1f00,
    MAX_TEXTURE_SIZE: 0x0d33,
    MAX_ARRAY_TEXTURE_LAYERS: 0x88ff,
    getSupportedExtensions: () => [...exts],
    getExtension: (name: string) => {
      const low = String(name ?? '').toLowerCase();
      if (!extSet.has(low)) return null;
      if (low === 'webgl_debug_renderer_info') {
        return { UNMASKED_RENDERER_WEBGL: 0x9246, UNMASKED_VENDOR_WEBGL: 0x9245 };
      }
      if (low === 'webgl_lose_context') return { loseContext() {} };
      if (low === 'ext_texture_filter_anisotropic') {
        return { MAX_TEXTURE_MAX_ANISOTROPY_EXT: 0x84ff };
      }
      return {};
    },
    getParameter: (param: number) => {
      if (param === 0x9246 || param === 0x1f01) return stats.adapterName || stats.backendName;
      if (param === 0x9245 || param === 0x1f00) return stats.backendName;
      if (param === 0x0d33) return 16384;
      if (param === 0x88ff) return 2048;
      if (param === 0x84ff) return 16;
      return null;
    },
  };
}

export function attachGpuCapsProbe(
  el: Record<string, unknown>,
  probe: Record<string, unknown>,
): Record<string, unknown> {
  const origGetContext =
    typeof el.getContext === 'function'
      ? (el.getContext as (...a: unknown[]) => unknown).bind(el)
      : null;
  Object.defineProperty(el, 'getContext', {
    value: (ctxType: string, ...args: unknown[]) => {
      if (ctxType === 'webgl2' || ctxType === 'webgl' || ctxType === 'experimental-webgl') {
        return probe;
      }
      if (ctxType === 'webgpu') {
        return {
          canvas: el,
          configure() {},
          unconfigure() {},
          getCurrentTexture() {
            return null;
          },
        };
      }
      return origGetContext ? origGetContext(ctxType, ...args) : null;
    },
    configurable: true,
    writable: true,
  });
  return el;
}

function attachMediaElementStub(el: Record<string, unknown>): void {
  let paused = true;
  Object.defineProperties(el, {
    paused: { get: () => paused, configurable: true },
    ended: { get: () => false, configurable: true },
    duration: { get: () => Number.NaN, configurable: true },
    readyState: { get: () => 0, configurable: true },
    volume: { value: 1, writable: true, configurable: true },
    muted: { value: false, writable: true, configurable: true },
    loop: { value: false, writable: true, configurable: true },
    currentTime: { value: 0, writable: true, configurable: true },
    play: {
      value: () => {
        paused = false;
        return Promise.resolve();
      },
      configurable: true,
    },
    pause: {
      value: () => {
        paused = true;
      },
      configurable: true,
    },
    load: { value: () => {}, configurable: true },
    canPlayType: { value: () => '', configurable: true },
  });
}

function attachIframeStub(
  el: Record<string, unknown>,
  origin: string,
  onIframeSrc?: NativeIframeSrcHandler,
): void {
  let source = '';
  const stubWindow: NativeIframeStubWindow = {
    postMessage() {},
    focus() {},
  };
  Object.defineProperties(el, {
    contentWindow: { get: () => stubWindow, configurable: true },
    src: {
      get: () => source,
      set(value: string) {
        source = String(value ?? '');
        onIframeSrc?.(source, stubWindow, origin);
      },
      configurable: true,
    },
  });
}

export interface CreateNativeDocumentProxyOptions {
  readonly blitzUi: Pick<BlitzUi, 'document' | 'loadResources'> &
    Partial<Pick<BlitzUi, 'elementFromPoint'>>;
  readonly origin: string;
  readonly gpuCapsProbe: Record<string, unknown>;
  readonly getImageCtor: () => (new (width?: number, height?: number) => unknown) | null;
  readonly onIframeSrc?: NativeIframeSrcHandler;
  readonly onVideoElement?: (el: Record<string, unknown>) => void;
  readonly getPointerLockElement?: () => Element | null;
  readonly exitPointerLock?: () => void;
  readonly getFullscreenElement?: () => Element | null;
  readonly fullscreenEnabled?: boolean;
  readonly exitFullscreen?: () => Promise<void>;
  readonly getHidden?: () => boolean;
}

const UNHANDLED_DOCUMENT_PROP = Symbol('unhandledDocumentProp');

function readNativeDocumentStateProp(
  prop: string | symbol,
  target: Record<string, unknown>,
  options: CreateNativeDocumentProxyOptions,
): unknown {
  if (prop === 'defaultView') {
    return (globalThis as unknown as { window?: unknown }).window ?? null;
  }
  if (prop === 'hidden') return options.getHidden?.() ?? false;
  if (prop === 'visibilityState') return options.getHidden?.() ? 'hidden' : 'visible';
  if (prop === 'pointerLockElement') return options.getPointerLockElement?.() ?? null;
  if (prop === 'fullscreenElement') return options.getFullscreenElement?.() ?? null;
  if (prop === 'activeElement') {
    return 'activeElement' in target ? (target.activeElement ?? null) : null;
  }
  return UNHANDLED_DOCUMENT_PROP;
}

export function createNativeDocumentProxy(options: CreateNativeDocumentProxyOptions): Document {
  const { blitzUi, gpuCapsProbe, getImageCtor, onIframeSrc } = options;
  const blitzDoc = blitzUi.document;
  const origCreateElement = blitzDoc.createElement.bind(blitzDoc);
  const origCreateElementNS = blitzDoc.createElementNS.bind(blitzDoc);
  const originHref = new URL(options.origin).origin;
  const baseUri = new URL('/index.html', options.origin).href;

  const docFonts = new (class extends EventTarget {
    get ready() {
      return blitzUi.loadResources();
    }
    check() {
      return true;
    }
    async load() {
      await blitzUi.loadResources();
      return [];
    }
  })();

  const staticProps: Record<string, unknown> = {
    hasFocus: () => !(options.getHidden?.() ?? false),
    baseURI: baseUri,
    referrer: '',
    fullscreenEnabled: options.fullscreenEnabled ?? false,
    exitPointerLock: options.exitPointerLock ?? (() => {}),
    exitFullscreen: options.exitFullscreen ?? (async () => {}),
    execCommand: () => false,
    fonts: docFonts,
  };

  return new Proxy(blitzDoc as unknown as Record<string, unknown>, {
    get(target, prop, receiver) {
      const stateProp = readNativeDocumentStateProp(prop, target, options);
      if (stateProp !== UNHANDLED_DOCUMENT_PROP) return stateProp;
      if (prop === 'elementFromPoint') {
        return (x: number, y: number) =>
          typeof blitzUi.elementFromPoint === 'function' ? blitzUi.elementFromPoint(x, y) : null;
      }
      if (prop === 'createElement') {
        return (tag: string, ...rest: unknown[]) => {
          const el = (origCreateElement as (t: string, ...a: unknown[]) => Record<string, unknown>)(
            tag,
            ...rest,
          );
          const lower = typeof tag === 'string' ? tag.toLowerCase() : '';
          if (lower === 'canvas') attachGpuCapsProbe(el, gpuCapsProbe);
          else if (lower === 'iframe') attachIframeStub(el, originHref, onIframeSrc);
          else if (lower === 'video') {
            if (options.onVideoElement) options.onVideoElement(el);
            else attachMediaElementStub(el);
          } else if (lower === 'audio') attachMediaElementStub(el);
          return el;
        };
      }
      if (prop === 'createElementNS') {
        return (ns: string | null, tag: string) => {
          const imageCtor = getImageCtor();
          if (
            ns === 'http://www.w3.org/1999/xhtml' &&
            typeof tag === 'string' &&
            tag.toLowerCase() === 'img' &&
            imageCtor
          ) {
            return new imageCtor();
          }
          return origCreateElementNS(ns, tag);
        };
      }
      if (prop === 'getElementsByTagName') {
        return (tag: string) =>
          (target as { querySelectorAll?: (s: string) => unknown[] }).querySelectorAll?.(tag) ?? [];
      }
      if (typeof prop === 'string' && Object.hasOwn(staticProps, prop)) {
        return staticProps[prop];
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  }) as unknown as Document;
}

export const DOM_WINDOW_FORWARDED_EVENTS = new Set<string>([
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
  'dragstart',
  'drag',
  'dragenter',
  'dragleave',
  'dragover',
  'drop',
  'dragend',
  'mousedown',
  'mousemove',
  'mouseup',
  'click',
  'dblclick',
  'wheel',
]);

export interface CreateNativeWindowShimOptions {
  readonly target: Record<string, unknown>;
  readonly spi: Pick<NativeHostSpi, 'platform' | 'arch'>;
  readonly documentProxy: Document;
  readonly blitzDocument: EventTarget;
  readonly getComputedStyle: (el: Element) => unknown;
  readonly viewport: NativeViewportState;
  readonly initialUrl: string;
  readonly mobile: boolean;
  readonly locale?: string;
  readonly languages?: readonly string[];
  readonly userAgent?: string;
  readonly localStorage: unknown;
  readonly fetchFn: unknown;
  readonly createImageBitmapFn: unknown;
  readonly imageBitmapCtor: unknown;
  readonly imageCtor: unknown;
  readonly xhrCtor?: unknown;
  readonly onClose?: () => void;
}

export interface NativeWindowShimHandle {
  readonly window: EventTarget & Record<string, unknown>;
  readonly sessionStorage: Storage;
  readonly rafQueue: Map<number, (time: number) => void>;
  drainRaf(nowMs: number): number;
  clearAllTimers(): void;
}

function createMemorySessionStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    getItem: (k: string) => map.get(String(k)) ?? null,
    setItem: (k: string, v: string) => {
      map.set(String(k), String(v));
    },
    removeItem: (k: string) => {
      map.delete(String(k));
    },
    clear: () => {
      map.clear();
    },
  };
}

function evaluateInteractionMediaFeature(
  name: string,
  value: string,
  mobile: boolean,
): boolean | null | undefined {
  if (name === 'pointer' || name === 'any-pointer') {
    if (value === 'coarse') return mobile;
    if (value === 'fine') return !mobile;
    if (value === 'none') return false;
    return null;
  }
  if (name === 'hover' || name === 'any-hover') {
    if (value === 'none') return mobile;
    if (value === 'hover') return !mobile;
    return null;
  }
  return undefined;
}

function evaluateViewportMediaFeature(
  name: string,
  value: string,
  viewport: NativeViewportState,
): boolean | null {
  if (name === 'orientation') {
    const landscape = viewport.logicalWidth >= viewport.logicalHeight;
    if (value === 'landscape') return landscape;
    if (value === 'portrait') return !landscape;
    return null;
  }
  const pxMatch = /^(-?(?:\d+\.?\d*|\.\d+))\s*px$/i.exec(value);
  if (pxMatch) {
    const px = Number(pxMatch[1]);
    if (name === 'min-width') return viewport.logicalWidth >= px;
    if (name === 'max-width') return viewport.logicalWidth <= px;
    if (name === 'min-height') return viewport.logicalHeight >= px;
    if (name === 'max-height') return viewport.logicalHeight <= px;
  }
  return null;
}

function evaluateMediaFeature(
  rawFeature: string,
  mobile: boolean,
  viewport: NativeViewportState,
): boolean | null {
  const m = /^\s*([a-z-]+)\s*(?::\s*([^)]+))?\s*$/i.exec(rawFeature);
  const rawName = m?.[1];
  if (!m || rawName === undefined) return null;
  const name = rawName.toLowerCase();
  const value = (m[2] ?? '').trim().toLowerCase();
  const interaction = evaluateInteractionMediaFeature(name, value, mobile);
  if (interaction !== undefined) return interaction;
  if (name === 'prefers-reduced-motion') {
    if (value === 'no-preference') return true;
    if (value === 'reduce') return false;
    return null;
  }
  return evaluateViewportMediaFeature(name, value, viewport);
}

function evaluateMediaQueryList(
  query: string,
  mobile: boolean,
  viewport: NativeViewportState,
): boolean {
  const branches = query
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (branches.length === 0) return false;
  for (const branch of branches) {
    const negated = /^not\s+/i.test(branch);
    const body = branch.replace(/^(?:not|only)\s+/i, '').trim();
    const parts = body.split(/\s+and\s+/i).map((p) => p.trim());
    let branchMatched = true;
    for (const part of parts) {
      if (!part || /^all$/i.test(part) || /^screen$/i.test(part)) continue;
      if (/^print$/i.test(part)) {
        branchMatched = false;
        break;
      }
      const paren = /^\((.+)\)$/.exec(part);
      const inner = paren?.[1];
      if (inner === undefined) {
        branchMatched = false;
        break;
      }
      const res = evaluateMediaFeature(inner, mobile, viewport);
      if (res !== true) {
        branchMatched = false;
        break;
      }
    }
    if (negated ? !branchMatched : branchMatched) return true;
  }
  return false;
}

function createNativeMatchMedia(mobile: boolean, viewport: NativeViewportState) {
  return (query: string) => {
    const q = String(query);
    return {
      media: q,
      get matches() {
        return evaluateMediaQueryList(q, mobile, viewport);
      },
      onchange: null,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    };
  };
}

export function createNativeWindowShim(
  options: CreateNativeWindowShimOptions,
): NativeWindowShimHandle {
  const { target, spi, documentProxy, blitzDocument, viewport, mobile } = options;
  const rafQueue = new Map<number, (time: number) => void>();
  let nextRafId = 1;
  const sessionStorage = createMemorySessionStorage();
  const matchMedia = createNativeMatchMedia(mobile, viewport);
  const domEvents = installNativeDomEventConstructors(target);
  const cssNamespace = target.CSS ?? NativeCSS;
  const visualViewport = Object.defineProperties(new EventTarget(), {
    width: { get: () => viewport.logicalWidth, configurable: true, enumerable: true },
    height: { get: () => viewport.logicalHeight, configurable: true, enumerable: true },
    scale: { value: 1, configurable: true, enumerable: true },
    offsetLeft: { value: 0, configurable: true, enumerable: true },
    offsetTop: { value: 0, configurable: true, enumerable: true },
    pageLeft: { value: 0, configurable: true, enumerable: true },
    pageTop: { value: 0, configurable: true, enumerable: true },
  });

  let winObj!: EventTarget & Record<string, unknown>;
  const sessionHistory = createSessionHistory(options.initialUrl, (state) => {
    winObj.dispatchEvent(Object.assign(new Event('popstate'), { state }));
  });

  const getComputedStyleSafe = (el: Element) => {
    try {
      return options.getComputedStyle(el);
    } catch {
      return { getPropertyValue: () => '' };
    }
  };

  const requestAnimationFrameFn = (cb: (t: number) => void) => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  const cancelAnimationFrameFn = (id: number) => {
    rafQueue.delete(id);
  };

  const rawSetTimeout = globalThis.setTimeout.bind(globalThis);
  const rawClearTimeout = globalThis.clearTimeout.bind(globalThis);
  const rawSetInterval = globalThis.setInterval.bind(globalThis);
  const rawClearInterval = globalThis.clearInterval.bind(globalThis);
  const activeTimeouts = new Set<ReturnType<typeof setTimeout>>();
  const activeIntervals = new Set<ReturnType<typeof setInterval>>();

  const trackedSetTimeout = ((
    cb: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    const id = rawSetTimeout(
      (...cbArgs: unknown[]) => {
        activeTimeouts.delete(id);
        if (typeof cb === 'function') cb(...cbArgs);
      },
      ms,
      ...args,
    );
    activeTimeouts.add(id);
    return id;
  }) as typeof setTimeout;

  const trackedClearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
    if (id !== undefined) activeTimeouts.delete(id);
    rawClearTimeout(id);
  }) as typeof clearTimeout;

  const trackedSetInterval = ((
    cb: (...args: unknown[]) => void,
    ms?: number,
    ...args: unknown[]
  ) => {
    const id = rawSetInterval(cb, ms, ...args);
    activeIntervals.add(id);
    return id;
  }) as typeof setInterval;

  const trackedClearInterval = ((id?: ReturnType<typeof setInterval>) => {
    if (id !== undefined) activeIntervals.delete(id);
    rawClearInterval(id);
  }) as typeof clearInterval;

  const clearAllTimers = (): void => {
    for (const id of activeTimeouts) rawClearTimeout(id);
    activeTimeouts.clear();
    for (const id of activeIntervals) rawClearInterval(id);
    activeIntervals.clear();
    rafQueue.clear();
  };

  const windowProperties = {
    get innerWidth() {
      return viewport.logicalWidth;
    },
    get innerHeight() {
      return viewport.logicalHeight;
    },
    get devicePixelRatio() {
      return viewport.pixelRatio;
    },
    document: documentProxy,
    crypto: target.crypto,
    localStorage: options.localStorage,
    sessionStorage,
    indexedDB: target.indexedDB,
    crossOriginIsolated: true,
    history: sessionHistory.history,
    location: {
      get href() {
        return sessionHistory.location().href;
      },
      get origin() {
        return sessionHistory.location().origin;
      },
      get pathname() {
        return sessionHistory.location().pathname;
      },
      get search() {
        return sessionHistory.location().search;
      },
      get hash() {
        return sessionHistory.location().hash;
      },
      assign(url: string) {
        sessionHistory.history.pushState(null, '', String(url));
        winObj.dispatchEvent(new Event('popstate'));
      },
      replace(url: string) {
        sessionHistory.history.replaceState(null, '', String(url));
        winObj.dispatchEvent(new Event('popstate'));
      },
      reload() {
        winObj.dispatchEvent(new Event('popstate'));
      },
    },
    navigator: {
      ...((target.navigator as Record<string, unknown> | undefined) ?? {}),
      userAgent: options.userAgent ?? `ForgeAX-V8-Host/${spi.platform}-${spi.arch}`,
      language: options.locale ?? 'en-US',
      languages: [...(options.languages ?? [options.locale ?? 'en-US'])],
      maxTouchPoints: mobile ? 5 : 0,
    },
    performance,
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: trackedSetInterval,
    clearInterval: trackedClearInterval,
    requestAnimationFrame: requestAnimationFrameFn,
    cancelAnimationFrame: cancelAnimationFrameFn,
    getComputedStyle: getComputedStyleSafe,
    matchMedia,
    CSS: cssNamespace,
    visualViewport,
    scrollTo() {},
    scrollBy() {},
    focus() {},
    blur() {},
    close() {
      options.onClose?.();
    },
    ...domEvents,
    NodeFilter: target.NodeFilter,
    ShadowRoot: target.ShadowRoot,
    Node: target.Node,
    Comment: target.Comment,
    Element: target.Element,
    HTMLElement: target.HTMLElement,
    SVGElement: target.SVGElement,
    URL: target.URL,
    Blob: target.Blob,
    Headers: target.Headers,
    Request: target.Request,
    Response: target.Response,
    ReadableStream: target.ReadableStream,
    WritableStream: target.WritableStream,
    TransformStream: target.TransformStream,
    CompressionStream: target.CompressionStream,
    DecompressionStream: target.DecompressionStream,
    Worker: target.Worker,
    fetch: options.fetchFn,
    createImageBitmap: options.createImageBitmapFn,
    ImageBitmap: options.imageBitmapCtor,
    Image: options.imageCtor,
    ...(options.xhrCtor ? { XMLHttpRequest: options.xhrCtor } : {}),
    ...(mobile ? { ontouchstart: null } : {}),
  };

  winObj = Object.defineProperties(
    new EventTarget(),
    Object.getOwnPropertyDescriptors(windowProperties),
  ) as unknown as EventTarget & Record<string, unknown>;
  const origAdd = EventTarget.prototype.addEventListener.bind(winObj);
  const origRemove = EventTarget.prototype.removeEventListener.bind(winObj);

  winObj.addEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    listenerOpts?: boolean | AddEventListenerOptions,
  ) => {
    if (DOM_WINDOW_FORWARDED_EVENTS.has(type)) {
      blitzDocument.addEventListener(type, listener, listenerOpts);
      return;
    }
    origAdd(type, listener, listenerOpts);
  };
  winObj.removeEventListener = (
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    listenerOpts?: boolean | EventListenerOptions,
  ) => {
    if (DOM_WINDOW_FORWARDED_EVENTS.has(type)) {
      blitzDocument.removeEventListener(type, listener, listenerOpts);
      return;
    }
    origRemove(type, listener, listenerOpts);
  };

  target.window = winObj;
  target.self = winObj;
  target.location = winObj.location;
  target.history = winObj.history;
  target.navigator = winObj.navigator;
  target.sessionStorage = sessionStorage;
  target.CSS = cssNamespace;
  target.visualViewport = visualViewport;
  target.matchMedia = matchMedia;
  target.getComputedStyle = getComputedStyleSafe;
  target.setTimeout = trackedSetTimeout;
  target.clearTimeout = trackedClearTimeout;
  target.setInterval = trackedSetInterval;
  target.clearInterval = trackedClearInterval;
  target.requestAnimationFrame = requestAnimationFrameFn;
  target.cancelAnimationFrame = cancelAnimationFrameFn;
  target.close = winObj.close;
  if (options.xhrCtor) target.XMLHttpRequest = options.xhrCtor;
  if (mobile) target.ontouchstart = null;
  Object.defineProperties(target, {
    innerWidth: { get: () => viewport.logicalWidth, configurable: true },
    innerHeight: { get: () => viewport.logicalHeight, configurable: true },
    devicePixelRatio: { get: () => viewport.pixelRatio, configurable: true },
  });

  return {
    window: winObj,
    sessionStorage,
    rafQueue,
    drainRaf(nowMs: number): number {
      const pending = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, cb] of pending) cb(nowMs);
      return pending.length;
    },
    clearAllTimers,
  };
}
