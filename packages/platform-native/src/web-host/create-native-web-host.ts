// Complete Zero-Node V8 Native Web Host bootstrapper (100% engine-generic).
import { getNativeCodecHost, registerNativeBasisTranscoder } from '@forgeax/engine-codec';
import {
  createNativeRenderKernel,
  createNativeWindowPointerLock,
  decodeNativeImageRgbaAsync,
  dispatchNativeWindowUiInput,
  loadNativeCanvas2DBinding,
  loadNativeCodecTranscoder,
  loadNativeUiDocumentBinding,
  type NativeWindowEvent,
  resolveNativeViewport,
} from '@forgeax/engine-render-kernel/native-cabi';
import { nativeUiBundleFile, openNativeUiBundle } from '@forgeax/engine-ui/native-bundle';
import {
  type BlitzUi,
  createBlitzUi,
  createNativeImage,
  UiElement,
  UiEvent,
  type UiNode,
} from '@forgeax/engine-ui-blitz';
import { type InstalledNativeGlobals, installNativeGlobals } from '../install-globals.js';
import type { NativeBridgeEvent, NativeBridgeTransport, NativeHostSpi } from '../spi.js';
import { createV8HostSpi } from '../v8-host-spi.js';
import {
  type BlitzUiOverlayController,
  createBlitzUiOverlayController,
  createNativeCaptureController,
  type NativeCaptureController,
  type NativeRenderKernelLike,
} from './blitz-overlay.js';
import { NativeKeyboardEvent } from './dom-events.js';
import { installWebDomShims } from './dom-shims.js';
import {
  createNativeImageBitmapFactory,
  createNativeVfsFetch,
  createNativeXmlHttpRequestClass,
  NativeImageBitmap,
  normalizeBundledFileUrl,
  readVfsAssetWithFallback,
} from './media.js';
import { installFastTextDecoder } from './text-decoder.js';
import {
  type CompiledUiOriginRule,
  compileUiOriginAllowlist,
  isAllowedExternalUiUrl,
  MAX_EXTERNAL_UI_RESOURCE_BYTES,
} from './ui-origin-policy.js';
import { parseNativeCliArg, sanitizeCssForBlitz } from './utils.js';
import { createNativeVideoMediaHost } from './video-media.js';
import {
  attachGpuCapsProbe,
  createGpuCapsProbe,
  createNativeDocumentProxy,
  createNativeWindowShim,
  type NativeIframeSrcHandler,
  type NativeViewportState,
} from './window-document.js';

export interface NativeHostGlobalsInfo {
  readonly platform?: string;
  readonly arch?: string;
  readonly args?: readonly string[];
  readonly assetRoot?: string;
  readonly dataRoot?: string;
  readonly v8Version?: string;
  readonly requestExit?: () => void;
}

export interface NativeExtensionMountSpec {
  readonly name: string;
  readonly path?: string;
  readonly cliArgName?: string;
}

export interface NativeWebHostBridgePayload {
  readonly plugin: string;
  readonly event: string;
  readonly payload: unknown;
}

export interface CreateNativeWebHostOptions {
  readonly origin?: string;
  readonly windowTitle?: string;
  readonly width?: number;
  readonly height?: number;
  readonly headless?: boolean;
  readonly enableUi?: boolean;
  readonly maxWorkers?: number;
  readonly maxInFlight?: number;
  readonly shadowMapSize?: number;
  readonly mainCanvasId?: string;
  readonly lang?: string;
  readonly locale?: string;
  readonly languages?: readonly string[];
  readonly userAgent?: string;
  readonly initialQuery?: string;
  readonly extraHeadStyle?: string;
  readonly bodyHtml?: string;
  readonly uiBundleManifestFile?: string;
  readonly primaryFontFamily?: string;
  readonly primaryFontPaths?: readonly string[];
  readonly extraFontPaths?: readonly string[];
  readonly bundlePathMarkers?: readonly string[];
  readonly assetPrefixes?: readonly string[];
  readonly passPrefix?: string;
  readonly extensions?: readonly NativeExtensionMountSpec[];
  readonly rewriteFileUrl?: (strippedPath: string, origin: string) => string | null;
  /**
   * Explicit HTTPS origin allowlist for external Blitz UI resources (such as static `<iframe>`
   * documents and their sub-resources). Default-deny when omitted or empty.
   */
  readonly allowedUiOrigins?: readonly string[];
  readonly onIframeSrc?: NativeIframeSrcHandler;
  readonly onBridgeEvent?: (event: NativeWebHostBridgePayload) => void;
  readonly onCloseRequested?: () => void;
  readonly onBeforeDispose?: (error: unknown) => Promise<void> | void;
  /**
   * Deprecated: previously controlled idle fallback to `presentUiOnly` after 3D frames had
   * already presented. Active 3D sessions now retain the last presented 3D swapchain frame
   * across hitches instead of clearing to black; use `host.setUiOnlyMode(true)` or
   * `host.presentUiOnlyFrame()` when intentionally presenting a pure-UI screen after 3D.
   */
  readonly uiOnlyIdleThresholdMs?: number;
  readonly target?: Record<string, unknown>;
}

export interface NativeWebHost {
  readonly spi: NativeHostSpi;
  readonly installed: InstalledNativeGlobals;
  readonly kernel: NativeRenderKernelLike;
  readonly blitzUi: BlitzUi;
  readonly overlay: BlitzUiOverlayController;
  readonly capture: NativeCaptureController;
  readonly document: Document;
  readonly window: EventTarget & Record<string, unknown>;
  readonly viewport: Readonly<NativeViewportState>;
  readonly cliArgs: readonly string[];
  readonly hostGlobals: NativeHostGlobalsInfo | undefined;
  readonly mobile: boolean;
  readonly headless: boolean;
  readonly enableUi: boolean;
  readonly uiBackdropSupported: boolean;
  /** Becomes `true` when the OS window emits `close-requested` (e.g., clicking the close button). */
  readonly closeRequested: boolean;
  /** Whether windowed fallback presentation is explicitly in UI-only mode after 3D has started. */
  readonly uiOnlyMode: boolean;
  readonly initialThreadStats: {
    readonly backendName: string;
    readonly adapterName: string;
    readonly surfaceFormat?: string;
    readonly textureCompressionBc?: boolean;
    readonly textureCompressionEtc2?: boolean;
    readonly textureCompressionAstc?: boolean;
  };
  readVfsAsset(relPath: string): Uint8Array;
  tryReadVfsAsset(relPath: string): Uint8Array | null;
  /** Pumps OS window events (Win32/Cocoa/mobile lifecycle) and routes input/resize/close. Returns `closeRequested`. */
  pollWindowEvents(): boolean;
  /** Presents Blitz UI directly onto the swapchain for menu/loading screens without a 3D scene. */
  presentUiOnlyFrame(nowMs?: number, force?: boolean): boolean;
  /**
   * Explicitly enables or disables UI-only swapchain presentation after 3D frames have started.
   * Automatically resets to `false` as soon as a 3D frame presents.
   */
  setUiOnlyMode(enabled: boolean): void;
  tickFrame(nowMs?: number): number;
  dispose(error?: unknown): Promise<void>;
}

/**
 * Extracts a normalized, traversal-free relative VFS path for a same-origin URL
 * (stripping query strings and hash fragments). Returns `null` for cross-origin URLs,
 * malformed paths, or any path containing `..`, backslashes, or NUL bytes.
 */
export function resolveSameOriginVfsAssetPath(resolvedUrl: string, origin: string): string | null {
  let baseOrigin: string;
  let parsed: URL;
  try {
    baseOrigin = new URL(origin).origin;
    parsed = new URL(resolvedUrl, baseOrigin);
  } catch {
    return null;
  }
  if (parsed.origin !== baseOrigin) return null;

  // Reject traversal attempts before URL dot-segment collapsing as well as after percent-decoding.
  const rawPath = (
    resolvedUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/u, '').split(/[?#]/)[0] ?? ''
  ).trim();
  for (const candidate of [rawPath, parsed.pathname]) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(candidate);
    } catch {
      return null;
    }
    if (decoded.includes('\0') || decoded.includes('\\')) return null;
    for (const seg of decoded.split('/')) {
      if (seg === '..') return null;
    }
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  const segments: string[] = [];
  for (const seg of decodedPath.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') return null;
    segments.push(seg);
  }
  return segments.length > 0 ? segments.join('/') : null;
}

export interface ExternalUiResourceResponse {
  readonly status: number;
  readonly body: Uint8Array;
  readonly finalUrl?: string;
}

export type ExternalUiResourceFetcher = (
  url: string,
  signal?: AbortSignal,
) => Promise<ExternalUiResourceResponse>;

export interface BlitzUiResourceReaderParams {
  readonly origin: string;
  readonly stylesheetUrl: string;
  readonly bundlePathMarkers?: readonly string[] | undefined;
  readonly rewriteFileUrl?: ((strippedPath: string, origin: string) => string | null) | undefined;
  readonly allowedUiOrigins?: readonly string[] | undefined;
  readonly fetchExternal?: ExternalUiResourceFetcher | undefined;
  readonly uiBundle: { readonly read: (url: string) => Promise<Uint8Array> };
  readonly tryReadVfsAsset: (rel: string) => Uint8Array | null;
  readonly decoder: { readonly decode: (bytes: Uint8Array) => string };
  readonly encoder?: TextEncoder | undefined;
}

/**
 * Creates the Blitz UI `resources.read(url, signal)` callback:
 * 1. Checks the packaged `native-ui.json` bundle first.
 * 2. Falls back to same-origin static VFS assets (e.g. `maps/map_flat.png?h=...`).
 * 3. For cross-origin `https:` URLs, remains default-deny unless the URL matches an explicit rule
 *    in `allowedUiOrigins` and an external HTTP fetcher is configured (enforcing 2xx status,
 *    post-redirect origin re-validation when reported, and a hard byte-size ceiling).
 */
export function createBlitzUiResourceReader(
  params: BlitzUiResourceReaderParams,
): (url: string, signal?: AbortSignal) => Promise<Uint8Array> {
  const encoder = params.encoder ?? new TextEncoder();
  const compiledOrigins: readonly CompiledUiOriginRule[] = compileUiOriginAllowlist(
    params.allowedUiOrigins,
  );
  return async (url: string, signal?: AbortSignal): Promise<Uint8Array> => {
    const resolvedUrl = normalizeBundledFileUrl(url, {
      origin: params.origin,
      ...(params.bundlePathMarkers ? { bundlePathMarkers: params.bundlePathMarkers } : {}),
      ...(params.rewriteFileUrl ? { rewriteFileUrl: params.rewriteFileUrl } : {}),
    });
    let bytes: Uint8Array;
    try {
      bytes = await params.uiBundle.read(resolvedUrl);
    } catch (bundleError) {
      const vfsPath = resolveSameOriginVfsAssetPath(resolvedUrl, params.origin);
      const vfsBytes = vfsPath !== null ? params.tryReadVfsAsset(vfsPath) : null;
      if (vfsBytes !== null) {
        bytes = vfsBytes;
      } else if (params.fetchExternal && isAllowedExternalUiUrl(resolvedUrl, compiledOrigins)) {
        if (signal?.aborted) throw signal.reason ?? new Error('UI resource request aborted');
        const response = await params.fetchExternal(resolvedUrl, signal);
        if (signal?.aborted) throw signal.reason ?? new Error('UI resource request aborted');
        if (response.finalUrl && !isAllowedExternalUiUrl(response.finalUrl, compiledOrigins)) {
          throw new Error(
            `External UI resource redirect target blocked by origin policy: ${response.finalUrl}`,
          );
        }
        if (response.status < 200 || response.status >= 300) {
          throw new Error(`External UI resource fetch failed (${response.status}): ${resolvedUrl}`);
        }
        if (response.body.byteLength > MAX_EXTERNAL_UI_RESOURCE_BYTES) {
          throw new RangeError(
            `External UI resource exceeds ${MAX_EXTERNAL_UI_RESOURCE_BYTES} bytes: ${resolvedUrl}`,
          );
        }
        bytes = response.body;
      } else {
        throw bundleError;
      }
    }
    return resolvedUrl === params.stylesheetUrl || /\.css(?:[?#]|$)/i.test(resolvedUrl)
      ? encoder.encode(sanitizeCssForBlitz(params.decoder.decode(bytes)))
      : bytes;
  };
}

function mountNativeExtensions(
  target: Record<string, unknown>,
  cliArgs: readonly string[],
  extensions: readonly NativeExtensionMountSpec[] | undefined,
): void {
  if (!extensions || extensions.length === 0) return;
  const nativeApi = target.__forgeaxNative as
    | {
        readonly extLoadLibrary?: (path: string) => string;
        readonly extHas?: (name: string) => boolean;
      }
    | undefined;
  if (!nativeApi) return;
  for (const ext of extensions) {
    const explicitPath =
      ext.path ?? (ext.cliArgName ? parseNativeCliArg(cliArgs, ext.cliArgName, '') : '');
    if (explicitPath && nativeApi.extLoadLibrary) {
      nativeApi.extLoadLibrary(explicitPath);
    } else {
      nativeApi.extHas?.(ext.name);
    }
  }
}

export function parseBridgeEventPayload(ev: NativeBridgeEvent): unknown {
  const raw =
    (ev as unknown as { payload?: unknown; payloadJson?: string }).payload ??
    (ev as unknown as { payloadJson?: string }).payloadJson;
  if (typeof raw === 'string') return raw ? JSON.parse(raw) : {};
  return raw ?? {};
}

export interface BridgeRoutingContext {
  readonly blitzUi: Pick<BlitzUi, 'input' | 'setSafeAreaInsets'> & Partial<Pick<BlitzUi, 'resize'>>;
  readonly kernel: Pick<NativeRenderKernelLike, 'trimPoolTextures'>;
  readonly window: EventTarget;
  readonly viewport: NativeViewportState;
  readonly mobile: boolean;
  readonly enableUi: boolean;
  readonly onMainCanvasResize?: (w: number, h: number) => void;
  readonly onBridgeEvent?: (event: NativeWebHostBridgePayload) => void;
}

function handleTouchBridgeEvent(parsed: Record<string, unknown>, ctx: BridgeRoutingContext): void {
  if (!ctx.enableUi) return;
  const phase = parsed.action as 'down' | 'move' | 'up' | 'cancel' | undefined;
  if (!phase) return;
  const scale = Math.max(1, ctx.viewport.pixelRatio);
  const lx = typeof parsed.logicalX === 'number' ? parsed.logicalX : Number(parsed.x ?? 0) / scale;
  const ly = typeof parsed.logicalY === 'number' ? parsed.logicalY : Number(parsed.y ?? 0) / scale;
  ctx.blitzUi.input.pointer({
    phase,
    pointerId: Number(parsed.pointerId ?? 1),
    x: lx,
    y: ly,
    pointerType: 'touch',
  });
}

function applySafeArea(sa: Record<string, unknown> | undefined, ctx: BridgeRoutingContext): void {
  if (!sa || !ctx.mobile) return;
  const top = typeof sa.top === 'number' ? sa.top : Number(sa.y ?? 0);
  const left = typeof sa.left === 'number' ? sa.left : Number(sa.x ?? 0);
  const right =
    typeof sa.right === 'number'
      ? sa.right
      : Math.max(
          0,
          ctx.viewport.logicalWidth - left - Number(sa.width ?? ctx.viewport.logicalWidth),
        );
  const bottom =
    typeof sa.bottom === 'number'
      ? sa.bottom
      : Math.max(
          0,
          ctx.viewport.logicalHeight - top - Number(sa.height ?? ctx.viewport.logicalHeight),
        );
  ctx.blitzUi.setSafeAreaInsets({ top, right, bottom, left });
}

function dispatchViewportResize(win: EventTarget): void {
  const vv = (win as { visualViewport?: EventTarget }).visualViewport;
  vv?.dispatchEvent(new Event('resize'));
  win.dispatchEvent(new Event('resize'));
}

function handleDisplayBridgeEvent(
  parsed: Record<string, unknown>,
  ctx: BridgeRoutingContext,
): void {
  const prevLogicalW = ctx.viewport.logicalWidth;
  const prevLogicalH = ctx.viewport.logicalHeight;
  const prevPixelRatio = ctx.viewport.pixelRatio;
  const prevPixelW = ctx.viewport.pixelWidth;
  const prevPixelH = ctx.viewport.pixelHeight;
  if (typeof parsed.width === 'number' && parsed.width > 0)
    ctx.viewport.logicalWidth = parsed.width;
  if (typeof parsed.height === 'number' && parsed.height > 0)
    ctx.viewport.logicalHeight = parsed.height;
  if (typeof parsed.pixelRatio === 'number' && parsed.pixelRatio > 0)
    ctx.viewport.pixelRatio = parsed.pixelRatio;
  if (typeof parsed.drawingWidth === 'number' && parsed.drawingWidth > 0)
    ctx.viewport.pixelWidth = parsed.drawingWidth;
  if (typeof parsed.drawingHeight === 'number' && parsed.drawingHeight > 0)
    ctx.viewport.pixelHeight = parsed.drawingHeight;
  const sizeChanged =
    ctx.viewport.logicalWidth !== prevLogicalW ||
    ctx.viewport.logicalHeight !== prevLogicalH ||
    ctx.viewport.pixelRatio !== prevPixelRatio ||
    ctx.viewport.pixelWidth !== prevPixelW ||
    ctx.viewport.pixelHeight !== prevPixelH;
  if (sizeChanged && ctx.enableUi && typeof ctx.blitzUi.resize === 'function') {
    const uiRaster = resolveBlitzUiRasterSize(ctx.viewport, ctx.mobile);
    ctx.blitzUi.resize(uiRaster.width, uiRaster.height, uiRaster.pixelRatio);
  }
  ctx.onMainCanvasResize?.(ctx.viewport.pixelWidth, ctx.viewport.pixelHeight);
  applySafeArea(parsed.safeArea as Record<string, unknown> | undefined, ctx);
  dispatchViewportResize(ctx.window);
}

function handleInputBridgeEvent(
  eventName: string,
  parsed: Record<string, unknown>,
  ctx: BridgeRoutingContext,
): boolean {
  if (eventName === 'touch') {
    handleTouchBridgeEvent(parsed, ctx);
    return true;
  }
  if (eventName === 'ime_value') {
    if (ctx.enableUi && typeof parsed.value === 'string') {
      ctx.blitzUi.input.text(parsed.value);
    }
    return true;
  }
  if (eventName === 'ime_confirm') {
    if (ctx.enableUi) {
      if (typeof parsed.value === 'string') {
        ctx.blitzUi.input.text(parsed.value);
      }
      ctx.blitzUi.input.commitText();
      ctx.blitzUi.input.confirm();
    }
    return true;
  }
  return false;
}

export function bindNativeImeBridge(params: {
  readonly blitzUi: Pick<BlitzUi, 'input'>;
  readonly bridge: Pick<NativeBridgeTransport, 'hasPlugin' | 'invoke'>;
  readonly enableUi: boolean;
}): () => void {
  const { blitzUi, bridge, enableUi } = params;
  if (!enableUi || !bridge.hasPlugin('forgeax.ime')) return () => {};
  let imeShown = false;

  const showForEditor = () => {
    const editor = blitzUi.input.focusedText();
    if (!editor) return;
    imeShown = true;
    void bridge.invoke('forgeax.ime', 'show', {
      value: editor.value,
      type: editor.type,
      multiline: editor.multiline,
      maxLength: editor.maxLength,
    });
  };
  const hideIfShown = () => {
    if (!imeShown) return;
    imeShown = false;
    void bridge.invoke('forgeax.ime', 'hide', {});
  };

  const unsubEdit =
    typeof blitzUi.input.subscribeTextEdit === 'function'
      ? blitzUi.input.subscribeTextEdit(showForEditor)
      : () => {};
  const unsubFocus =
    typeof blitzUi.input.subscribeFocus === 'function'
      ? blitzUi.input.subscribeFocus(() => {
          if (blitzUi.input.focusedText() === null) {
            hideIfShown();
          }
        })
      : () => {};

  return () => {
    unsubEdit();
    unsubFocus();
    hideIfShown();
  };
}

export function routeNativeBridgeEvent(ev: NativeBridgeEvent, ctx: BridgeRoutingContext): void {
  const payload = parseBridgeEventPayload(ev);
  if (
    ev.plugin === 'forgeax.input' &&
    handleInputBridgeEvent(ev.event, (payload ?? {}) as Record<string, unknown>, ctx)
  ) {
    return;
  }
  if (ev.plugin === 'forgeax.display' && ev.event === 'display') {
    handleDisplayBridgeEvent((payload ?? {}) as Record<string, unknown>, ctx);
    return;
  }
  if (ev.plugin === 'forgeax.lifecycle' && ev.event === 'memoryPressure') {
    console.warn('[forgeax-native] OS memoryPressure received -- trimming pool textures');
    ctx.kernel.trimPoolTextures?.();
    const g = globalThis as Record<string, unknown>;
    if (typeof g.gc === 'function') {
      (g.gc as () => void)();
    }
    if (
      typeof g.__forgeaxLowMemoryNotification === 'function' &&
      g.__forgeaxLowMemoryNotification !== g.gc
    ) {
      (g.__forgeaxLowMemoryNotification as () => void)();
    }
    return;
  }
  ctx.onBridgeEvent?.({ plugin: ev.plugin, event: ev.event, payload });
}

export interface WindowEventRoutingContext {
  readonly kernel: Pick<NativeRenderKernelLike, 'pollWindowEvents' | 'getWindowFacts'>;
  readonly blitzUi: Pick<BlitzUi, 'input' | 'resize' | 'setSafeAreaInsets'>;
  readonly overlay?: Pick<BlitzUiOverlayController, 'resize'>;
  readonly window: EventTarget;
  readonly viewport: NativeViewportState;
  readonly safeArea: { top: number; right: number; bottom: number; left: number };
  readonly mobile: boolean;
  readonly requestedWidth: number;
  readonly requestedHeight: number;
  readonly pointerLock?: ReturnType<typeof createNativeWindowPointerLock> | null;
  readonly syncFullscreen?: () => void;
  readonly onMainCanvasResize?: (w: number, h: number) => void;
  readonly onVisibilityChange?: (visible: boolean) => void;
  readonly onMinimizedChange?: (minimized: boolean) => void;
  readonly onCloseRequested?: () => void;
}

function resolveSafeAreaInsets(
  drawable:
    | {
        readonly width: number;
        readonly scaleFactor: number;
        readonly safeAreaTop?: number;
        readonly safeAreaRight?: number;
        readonly safeAreaBottom?: number;
        readonly safeAreaLeft?: number;
      }
    | undefined,
  pixelRatio: number,
): { top: number; right: number; bottom: number; left: number } {
  const insetScale = drawable && drawable.width > 0 ? drawable.scaleFactor / pixelRatio : 1;
  return {
    top: (drawable?.safeAreaTop ?? 0) * insetScale,
    right: (drawable?.safeAreaRight ?? 0) * insetScale,
    bottom: (drawable?.safeAreaBottom ?? 0) * insetScale,
    left: (drawable?.safeAreaLeft ?? 0) * insetScale,
  };
}

function safeAreaChanged(
  prev: {
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly left: number;
  },
  next: {
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
    readonly left: number;
  },
): boolean {
  return (
    next.top !== prev.top ||
    next.right !== prev.right ||
    next.bottom !== prev.bottom ||
    next.left !== prev.left
  );
}

function syncWindowViewportFromFacts(ctx: WindowEventRoutingContext): void {
  const factsRes = ctx.kernel.getWindowFacts();
  const drawable = factsRes.ok ? factsRes.value : undefined;
  const minimized = drawable !== undefined && (drawable.width === 0 || drawable.height === 0);
  ctx.onMinimizedChange?.(minimized);
  if (minimized || (ctx.mobile && drawable?.visible === false)) return;

  const next = resolveNativeViewport(drawable, {
    width: ctx.requestedWidth,
    height: ctx.requestedHeight,
    scaleFactor: 1,
  });
  const nextSafeArea = resolveSafeAreaInsets(drawable, next.pixelRatio);
  const sizeChanged =
    next.pixelWidth !== ctx.viewport.pixelWidth ||
    next.pixelHeight !== ctx.viewport.pixelHeight ||
    next.pixelRatio !== ctx.viewport.pixelRatio;
  const insetChanged = safeAreaChanged(ctx.safeArea, nextSafeArea);
  if (!sizeChanged && !insetChanged) return;

  Object.assign(ctx.viewport, next);
  Object.assign(ctx.safeArea, nextSafeArea);
  if (sizeChanged) {
    const uiRaster = resolveBlitzUiRasterSize(ctx.viewport, ctx.mobile);
    ctx.blitzUi.resize(uiRaster.width, uiRaster.height, uiRaster.pixelRatio);
    ctx.overlay?.resize(ctx.viewport.pixelWidth, ctx.viewport.pixelHeight);
    ctx.onMainCanvasResize?.(ctx.viewport.pixelWidth, ctx.viewport.pixelHeight);
  }
  if (insetChanged && ctx.mobile) {
    ctx.blitzUi.setSafeAreaInsets(nextSafeArea);
  }
  dispatchViewportResize(ctx.window);
}

function dispatchSingleNativeWindowEvent(
  ctx: WindowEventRoutingContext,
  ev: NativeWindowEvent,
  uiScale: number,
): boolean {
  let closed = false;
  if (ev.kind === 'close-requested') {
    closed = true;
    ctx.onCloseRequested?.();
    ctx.window.dispatchEvent(new Event('beforeunload'));
  }
  if (ev.kind === 'visibility') {
    ctx.onVisibilityChange?.(Boolean(ev.visible));
  }
  const editing =
    typeof ctx.blitzUi.input.focusedText === 'function' && ctx.blitzUi.input.focusedText() !== null;
  const handled = ctx.pointerLock
    ? ctx.pointerLock.route(ctx.blitzUi.input, ev, uiScale)
    : dispatchNativeWindowUiInput(ctx.blitzUi.input, ev, uiScale);
  if (ev.kind === 'focus') {
    ctx.window.dispatchEvent(new Event(ev.focused === false ? 'blur' : 'focus'));
  }
  if ((ev.kind === 'key-down' || ev.kind === 'key-up') && ev.code && (!editing || !handled)) {
    const type = ev.kind === 'key-down' ? 'keydown' : 'keyup';
    ctx.window.dispatchEvent(
      new NativeKeyboardEvent(type, {
        cancelable: true,
        code: ev.code,
        key: ev.key ?? ev.code,
        repeat: Boolean(ev.repeat),
        shiftKey: Boolean(ev.shiftKey),
        ctrlKey: Boolean(ev.ctrlKey),
        altKey: Boolean(ev.altKey),
        metaKey: Boolean(ev.metaKey),
      }),
    );
  }
  return closed;
}

export function pollAndRouteNativeWindowEvents(ctx: WindowEventRoutingContext): {
  readonly closed: boolean;
  readonly eventCount: number;
} {
  const evsRes = ctx.kernel.pollWindowEvents();
  const evs: readonly NativeWindowEvent[] = evsRes.ok ? evsRes.value : [];
  if (ctx.syncFullscreen && evs.length > 0) {
    ctx.syncFullscreen();
  }
  if (
    evs.some(
      (ev) => ev.kind === 'resized' || ev.kind === 'scale-changed' || ev.kind === 'visibility',
    )
  ) {
    syncWindowViewportFromFacts(ctx);
  }

  let closed = false;
  const uiScale = Math.max(1, ctx.viewport.pixelRatio);
  for (const ev of evs) {
    if (dispatchSingleNativeWindowEvent(ctx, ev, uiScale)) {
      closed = true;
    }
  }
  return { closed, eventCount: evs.length };
}

function buildInitialDocumentHtml(options: {
  readonly lang: string;
  readonly stylesheetUrl: string;
  readonly mainCanvasId: string;
  readonly extraHeadStyle: string;
  readonly bodyHtml: string;
}): string {
  return `<!doctype html>
<html lang="${options.lang}">
<head>
<meta charset="utf-8" />
<link rel="stylesheet" href="${options.stylesheetUrl}" />
<style>
html, body { background: transparent !important; width: 100%; height: 100%; margin: 0; padding: 0; overflow: hidden; }
[hidden] { display: none !important; }
#${options.mainCanvasId} { background: transparent !important; }
#ui { position: fixed; inset: 0; pointer-events: none; }
${options.extraHeadStyle}
</style>
</head>
<body>
${options.bodyHtml}
</body>
</html>`;
}

function readFirstExistingAsset(
  tryRead: (rel: string) => Uint8Array | null,
  paths: readonly string[],
): Uint8Array | null {
  for (const p of paths) {
    const bytes = tryRead(p);
    if (bytes && bytes.byteLength > 0) return bytes;
  }
  return null;
}

interface ResolvedHostConfig {
  readonly target: Record<string, unknown>;
  readonly hostGlobals: NativeHostGlobalsInfo | undefined;
  readonly cliArgs: readonly string[];
  readonly origin: string;
  readonly mobile: boolean;
  readonly maxWorkers: number;
  readonly requestedWidth: number;
  readonly requestedHeight: number;
  readonly headless: boolean;
  readonly enableUi: boolean;
  readonly mainCanvasId: string;
  readonly shadowMapSize: number;
}

function resolveHostConfig(
  options: CreateNativeWebHostOptions,
  spi: NativeHostSpi,
): ResolvedHostConfig {
  const target = options.target ?? (globalThis as unknown as Record<string, unknown>);
  const hostGlobals = target.__forgeaxHost as NativeHostGlobalsInfo | undefined;
  const cliArgs: readonly string[] = Array.isArray(hostGlobals?.args) ? hostGlobals.args : [];
  const mobile = spi.platform === 'android' || spi.platform === 'ios';
  return {
    target,
    hostGlobals,
    cliArgs,
    origin: options.origin ?? 'https://forgeax.local/',
    mobile,
    maxWorkers:
      options.maxWorkers ??
      Math.max(0, Number(parseNativeCliArg(cliArgs, 'max-workers', mobile ? '4' : '12'))),
    requestedWidth: options.width ?? Number(parseNativeCliArg(cliArgs, 'width', '1280')),
    requestedHeight: options.height ?? Number(parseNativeCliArg(cliArgs, 'height', '720')),
    headless:
      options.headless ?? parseNativeCliArg(cliArgs, 'headless', mobile ? '0' : '1') === '1',
    enableUi: options.enableUi ?? parseNativeCliArg(cliArgs, 'ui', '1') !== '0',
    mainCanvasId: options.mainCanvasId ?? 'game',
    shadowMapSize: options.shadowMapSize ?? 1024,
  };
}

function initKernelAndViewport(cfg: ResolvedHostConfig, options: CreateNativeWebHostOptions) {
  const kernelRes = createNativeRenderKernel({
    maxInFlight: options.maxInFlight ?? 2,
    ...(cfg.headless
      ? {}
      : {
          window: {
            title: options.windowTitle ?? 'ForgeAX Native V8 Host',
            width: cfg.requestedWidth,
            height: cfg.requestedHeight,
          },
        }),
  });
  if (!kernelRes.ok) throw kernelRes.error;
  const kernel = kernelRes.value;
  const statsRes = kernel.getThreadStats();
  if (!statsRes.ok) throw statsRes.error;

  const codecRes = loadNativeCodecTranscoder();
  if (codecRes.ok) registerNativeBasisTranscoder(codecRes.value);
  void getNativeCodecHost();

  const factsRes = kernel.getWindowFacts();
  const drawable = factsRes.ok ? factsRes.value : undefined;
  const resolved = resolveNativeViewport(drawable, {
    width: cfg.requestedWidth,
    height: cfg.requestedHeight,
    scaleFactor: 1,
  });
  const viewport: NativeViewportState = {
    pixelWidth: resolved.pixelWidth,
    pixelHeight: resolved.pixelHeight,
    logicalWidth: resolved.logicalWidth,
    logicalHeight: resolved.logicalHeight,
    pixelRatio: resolved.pixelRatio,
  };
  const safeArea = resolveSafeAreaInsets(drawable, resolved.pixelRatio);
  return { kernel, kStats0: statsRes.value, viewport, safeArea };
}

const MAX_MOBILE_UI_PIXEL_RATIO = 2;

export function resolveBlitzUiRasterSize(
  viewport: Pick<
    NativeViewportState,
    'pixelWidth' | 'pixelHeight' | 'logicalWidth' | 'logicalHeight' | 'pixelRatio'
  >,
  mobile: boolean,
  maxMobilePixelRatio = MAX_MOBILE_UI_PIXEL_RATIO,
): { readonly width: number; readonly height: number; readonly pixelRatio: number } {
  if (mobile && viewport.pixelRatio > maxMobilePixelRatio && maxMobilePixelRatio > 0) {
    const pixelRatio = maxMobilePixelRatio;
    return {
      width: Math.max(1, Math.round(viewport.logicalWidth * pixelRatio)),
      height: Math.max(1, Math.round(viewport.logicalHeight * pixelRatio)),
      pixelRatio,
    };
  }
  return {
    width: viewport.pixelWidth,
    height: viewport.pixelHeight,
    pixelRatio: viewport.pixelRatio,
  };
}

async function initBlitzUiRuntime(params: {
  readonly cfg: ResolvedHostConfig;
  readonly options: CreateNativeWebHostOptions;
  readonly viewport: NativeViewportState;
  readonly safeArea: { top: number; right: number; bottom: number; left: number };
  readonly decoder: { decode: (input: Uint8Array) => string };
  readonly readVfsAsset: (rel: string) => Uint8Array;
  readonly tryReadVfsAsset: (rel: string) => Uint8Array | null;
  readonly fetchExternal?: ExternalUiResourceFetcher | undefined;
}) {
  const {
    cfg,
    options,
    viewport,
    safeArea,
    decoder,
    readVfsAsset,
    tryReadVfsAsset,
    fetchExternal,
  } = params;
  const encoder = new TextEncoder();
  const uiBindingRes = loadNativeUiDocumentBinding();
  if (!uiBindingRes.ok) throw uiBindingRes.error;
  const canvas2dBindingRes = loadNativeCanvas2DBinding();
  if (!canvas2dBindingRes.ok) throw canvas2dBindingRes.error;

  const uiBundle = openNativeUiBundle(
    JSON.parse(decoder.decode(readVfsAsset(options.uiBundleManifestFile ?? nativeUiBundleFile))),
    cfg.origin,
    async (path: string) => readVfsAsset(path),
  );
  const stylesheetUrl = new URL(uiBundle.stylesheet, cfg.origin).href;
  const primaryFont =
    readFirstExistingAsset(
      tryReadVfsAsset,
      options.primaryFontPaths ?? ['fonts/inter-latin-wght-normal.woff2'],
    ) ?? new Uint8Array();

  const uiRaster = resolveBlitzUiRasterSize(viewport, cfg.mobile);
  const blitzUi = await createBlitzUi({
    native: uiBindingRes.value,
    nativeCanvas: canvas2dBindingRes.value as never,
    portableCheck: false,
    html: buildInitialDocumentHtml({
      lang: options.lang ?? 'en',
      stylesheetUrl,
      mainCanvasId: cfg.mainCanvasId,
      extraHeadStyle: options.extraHeadStyle ?? '',
      bodyHtml:
        options.bodyHtml ??
        `<canvas id="${cfg.mainCanvasId}" tabindex="0"></canvas>\n<div id="ui"></div>`,
    }),
    width: uiRaster.width,
    height: uiRaster.height,
    pixelRatio: uiRaster.pixelRatio,
    font: primaryFont,
    fontFamily: options.primaryFontFamily ?? 'Inter',
    resources: {
      baseUrl: cfg.origin,
      read: createBlitzUiResourceReader({
        origin: cfg.origin,
        stylesheetUrl,
        bundlePathMarkers: options.bundlePathMarkers,
        rewriteFileUrl: options.rewriteFileUrl,
        allowedUiOrigins: options.allowedUiOrigins,
        fetchExternal,
        uiBundle,
        tryReadVfsAsset,
        decoder,
        encoder,
      }),
    },
    onError(err) {
      console.error('[blitz-ui]', err);
    },
  });

  if (cfg.mobile) blitzUi.setSafeAreaInsets(safeArea);
  for (const fontPath of options.extraFontPaths ?? ['fonts/cjk.ttf']) {
    const bytes = tryReadVfsAsset(fontPath);
    if (bytes && bytes.byteLength > 0) blitzUi.addFont(bytes);
  }
  return { blitzUi, uiBundle, uiBackdropSupported: blitzUi.paintBackend() === 'vello_gpu' };
}

export interface OrderedDisposeStep {
  readonly label: string;
  readonly run: () => Promise<void> | void;
}

export function createOrderedDisposer(
  steps: readonly OrderedDisposeStep[],
  onBeforeDispose?: (error: unknown) => Promise<void> | void,
): (error?: unknown) => Promise<void> {
  let disposed = false;
  return async (error?: unknown) => {
    if (disposed) return;
    disposed = true;
    const [first, ...rest] = steps;
    if (first) {
      try {
        await first.run();
      } catch (e) {
        console.warn(`[forgeax-native] ${first.label}:`, e);
      }
    }
    if (onBeforeDispose) {
      try {
        await onBeforeDispose(error);
      } catch (e) {
        console.warn('[forgeax-native] onBeforeDispose:', e);
      }
    }
    for (const step of rest) {
      try {
        await step.run();
      } catch (e) {
        console.warn(`[forgeax-native] ${step.label}:`, e);
      }
    }
  };
}

function startBootWindowEventPump(
  cfg: ResolvedHostConfig,
  kernel: NativeRenderKernelLike,
  hostSetInterval: typeof globalThis.setInterval | undefined,
  hostClearInterval: typeof globalThis.clearInterval | undefined,
): { readonly stop: () => boolean } {
  let bootCloseRequested = false;
  let bootPumpTimer: ReturnType<typeof setInterval> | undefined;
  if (!cfg.headless) {
    const drainBoot = () => {
      const r = kernel.pollWindowEvents();
      if (r.ok && r.value.some((ev) => ev.kind === 'close-requested')) {
        bootCloseRequested = true;
      }
    };
    drainBoot();
    if (typeof hostSetInterval === 'function') {
      bootPumpTimer = hostSetInterval(drainBoot, 50);
    }
  }
  return {
    stop(): boolean {
      if (bootPumpTimer !== undefined && typeof hostClearInterval === 'function') {
        hostClearInterval(bootPumpTimer);
        bootPumpTimer = undefined;
      }
      return bootCloseRequested;
    },
  };
}

function setupDesktopWindowControls(params: {
  readonly cfg: ResolvedHostConfig;
  readonly kernel: NativeRenderKernelLike;
  readonly blitzUi: BlitzUi;
  readonly blitzDoc: BlitzUi['document'];
  readonly mainCanvasTag: NonNullable<ReturnType<BlitzUi['document']['getElementById']>>;
  readonly viewport: NativeViewportState;
}) {
  const { cfg, kernel, blitzUi, blitzDoc, mainCanvasTag, viewport } = params;
  const pointerLock =
    cfg.mobile || cfg.headless
      ? null
      : createNativeWindowPointerLock({
          setCursorGrab(locked) {
            const result = kernel.setPointerLock(locked);
            const ok = result.ok && result.value;
            if (locked && ok) {
              // Entering OS pointer lock transfers pointer ownership away from Blitz UI;
              // clear any active mouse contact silently so subsequent clicks after unlock
              // are not dropped by stale contact state, without firing a spurious pointercancel.
              blitzUi.input.cancel({ preserveFocus: true, silent: true });
            }
            return ok;
          },
          lockChanged() {
            const documentNode = blitzDoc as unknown as UiNode;
            queueMicrotask(() => documentNode.dispatchEvent(new UiEvent('pointerlockchange')));
          },
          dispatch({ type, ...properties }) {
            const init = { bubbles: true, cancelable: true };
            (mainCanvasTag as unknown as UiNode).dispatchEvent(
              Object.assign(new UiEvent(type, init), properties),
            );
          },
        });
  let mainW = viewport.pixelWidth;
  let mainH = viewport.pixelHeight;
  Object.defineProperties(mainCanvasTag, {
    width: {
      configurable: true,
      get: () => mainW,
      set: (v: number) => {
        mainW = Number(v) | 0;
      },
    },
    height: {
      configurable: true,
      get: () => mainH,
      set: (v: number) => {
        mainH = Number(v) | 0;
      },
    },
    clientWidth: { configurable: true, get: () => viewport.logicalWidth },
    clientHeight: { configurable: true, get: () => viewport.logicalHeight },
    ...(pointerLock
      ? {
          requestPointerLock: { configurable: true, value: pointerLock.request },
        }
      : {}),
    toDataURL: { configurable: true, value: () => '' },
  });

  const rootEl = blitzDoc.documentElement;
  const initialWindowFacts = kernel.getWindowFacts();
  let fullscreen =
    !cfg.headless && !cfg.mobile && initialWindowFacts.ok
      ? initialWindowFacts.value.fullscreen
      : undefined;
  const syncFullscreen = () => {
    if (fullscreen === undefined) return;
    const facts = kernel.getWindowFacts();
    if (!facts.ok || facts.value.fullscreen === fullscreen) return;
    fullscreen = facts.value.fullscreen;
    rootEl.dispatchEvent(new Event('fullscreenchange', { bubbles: true }));
  };
  const requestFullscreen = async (enabled: boolean) => {
    const requested = kernel.setWindowFullscreen(enabled);
    if (!requested.ok) throw requested.error;
    if (!requested.value) throw new Error('Native fullscreen is unavailable');
    syncFullscreen();
  };
  if (fullscreen !== undefined) {
    Object.defineProperty(rootEl, 'requestFullscreen', {
      configurable: true,
      value: () => requestFullscreen(true),
    });
  }
  return {
    pointerLock,
    rootEl,
    setMainCanvasSize: (w: number, h: number) => {
      mainW = w;
      mainH = h;
    },
    isFullscreenEnabled: () => fullscreen !== undefined,
    isFullscreen: () => Boolean(fullscreen),
    syncFullscreen: fullscreen !== undefined ? syncFullscreen : undefined,
    exitFullscreen: () => (fullscreen !== undefined ? requestFullscreen(false) : Promise.resolve()),
  };
}

export function createNativeWindowLoop(params: {
  readonly cfg: ResolvedHostConfig;
  readonly options: CreateNativeWebHostOptions;
  readonly kernel: NativeRenderKernelLike;
  readonly blitzUi: BlitzUi;
  readonly overlay: BlitzUiOverlayController;
  readonly winShim: ReturnType<typeof createNativeWindowShim>;
  readonly docProxy: Document;
  readonly viewport: NativeViewportState;
  readonly safeArea: { top: number; right: number; bottom: number; left: number };
  readonly controls: ReturnType<typeof setupDesktopWindowControls>;
  readonly bootCloseRequested: boolean;
  readonly setDocHidden: (hidden: boolean) => void;
  readonly isDocHidden: () => boolean;
  readonly hostSetInterval: typeof globalThis.setInterval | undefined;
  readonly hostClearInterval: typeof globalThis.clearInterval | undefined;
}) {
  const {
    cfg,
    options,
    kernel,
    blitzUi,
    overlay,
    winShim,
    docProxy,
    viewport,
    safeArea,
    controls,
    bootCloseRequested,
    setDocHidden,
    isDocHidden,
    hostSetInterval,
    hostClearInterval,
  } = params;
  let closeRequested = bootCloseRequested;
  const requestClose = (): void => {
    if (!closeRequested) {
      closeRequested = true;
      options.onCloseRequested?.();
    }
  };
  let windowMinimized = false;
  let lastWindowPollMs = -1000;
  let last3dPresentMs = -1000;
  let uiOnlyMode = false;
  let hostDisposed = false;

  const canPresentUiOnly = (): boolean =>
    !cfg.headless &&
    cfg.enableUi &&
    !closeRequested &&
    !hostDisposed &&
    !isDocHidden() &&
    !windowMinimized;

  // Never clear an active 3D swapchain to black just because a 3D frame hitched past an idle
  // threshold. Before the first 3D frame (`presentedFrames === 0`), present UI-only so boot
  // and initial menu/loading screens paint normally. Once 3D has presented, only enter UI-only
  // presentation when explicitly requested via `setUiOnlyMode(true)` or `presentUiOnlyFrame()`.
  const shouldPresentUiOnly = (): boolean =>
    canPresentUiOnly() && (overlay.presentedFrames === 0 || uiOnlyMode);

  const pumpWindowEvents = (nowMs = performance.now()): boolean => {
    if (cfg.headless || hostDisposed) return closeRequested;
    lastWindowPollMs = nowMs;
    const res = pollAndRouteNativeWindowEvents({
      kernel,
      blitzUi,
      overlay,
      window: winShim.window,
      viewport,
      safeArea,
      mobile: cfg.mobile,
      requestedWidth: cfg.requestedWidth,
      requestedHeight: cfg.requestedHeight,
      pointerLock: controls.pointerLock,
      ...(controls.syncFullscreen ? { syncFullscreen: controls.syncFullscreen } : {}),
      onMainCanvasResize: controls.setMainCanvasSize,
      onVisibilityChange: (visible) => {
        setDocHidden(!visible);
        docProxy.dispatchEvent(new Event('visibilitychange'));
      },
      onMinimizedChange: (minimized) => {
        windowMinimized = minimized;
      },
      onCloseRequested: requestClose,
    });
    if (res.closed) closeRequested = true;
    return closeRequested;
  };

  if (bootCloseRequested) {
    options.onCloseRequested?.();
  }

  let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
  if (!cfg.headless && typeof hostSetInterval === 'function') {
    keepaliveTimer = hostSetInterval(() => {
      if (hostDisposed) return;
      const nowMs = performance.now();
      if (nowMs - lastWindowPollMs >= 40) {
        pumpWindowEvents(nowMs);
        if (shouldPresentUiOnly()) {
          overlay.presentUiOnly(nowMs);
        }
      }
    }, 50);
  }

  return {
    get closeRequested() {
      return closeRequested;
    },
    requestClose,
    get uiOnlyMode() {
      return uiOnlyMode;
    },
    get last3dPresentMs() {
      return last3dPresentMs;
    },
    setUiOnlyMode(enabled: boolean): void {
      uiOnlyMode = Boolean(enabled);
    },
    pumpWindowEvents,
    presentUiOnlyFrame(nowMs = performance.now(), force = false): boolean {
      if (!canPresentUiOnly()) return false;
      return overlay.presentUiOnly(nowMs, force);
    },
    tickFrame(nowMs = performance.now()): number {
      if (!cfg.headless) pumpWindowEvents(nowMs);
      if (cfg.enableUi) overlay.beginTick(nowMs);
      const presentedBefore = overlay.presentedFrames;
      const drainStartRealMs = performance.now();
      const ran = winShim.drainRaf(nowMs);
      const postDrainNowMs = nowMs + Math.max(0, performance.now() - drainStartRealMs);
      if (overlay.presentedFrames > presentedBefore) {
        last3dPresentMs = postDrainNowMs;
        uiOnlyMode = false;
      } else if (cfg.enableUi && cfg.headless && overlay.presentedFrames === 0) {
        overlay.tick(nowMs);
      } else if (shouldPresentUiOnly()) {
        overlay.presentUiOnly(postDrainNowMs);
      }
      return ran;
    },
    stop() {
      hostDisposed = true;
      if (keepaliveTimer !== undefined && typeof hostClearInterval === 'function') {
        hostClearInterval(keepaliveTimer);
        keepaliveTimer = undefined;
      }
      controls.pointerLock?.exit();
    },
  };
}

function pickAssetUrlOptions(
  options: CreateNativeWebHostOptions,
): Pick<CreateNativeWebHostOptions, 'assetPrefixes' | 'bundlePathMarkers' | 'rewriteFileUrl'> {
  return {
    ...(options.assetPrefixes ? { assetPrefixes: options.assetPrefixes } : {}),
    ...(options.bundlePathMarkers ? { bundlePathMarkers: options.bundlePathMarkers } : {}),
    ...(options.rewriteFileUrl ? { rewriteFileUrl: options.rewriteFileUrl } : {}),
  };
}

// Re-sync live drawable facts after async UI boot: `bootPump` drains OS events (including
// initial Windows DPI scale / monitor-clamp resizes) so DWM never marks the window hung.
function syncPostBootDrawableFacts(params: {
  readonly cfg: ResolvedHostConfig;
  readonly kernel: NativeRenderKernelLike;
  readonly blitzUi: BlitzUi;
  readonly viewport: NativeViewportState;
  readonly safeArea: { top: number; right: number; bottom: number; left: number };
}): void {
  const { cfg, kernel, blitzUi, viewport, safeArea } = params;
  if (cfg.headless) return;
  const postBootFacts = kernel.getWindowFacts();
  const liveDrawable = postBootFacts.ok ? postBootFacts.value : undefined;
  if (!liveDrawable || liveDrawable.width <= 0 || liveDrawable.height <= 0) return;
  const next = resolveNativeViewport(liveDrawable, {
    width: cfg.requestedWidth,
    height: cfg.requestedHeight,
    scaleFactor: 1,
  });
  const nextSafeArea = resolveSafeAreaInsets(liveDrawable, next.pixelRatio);
  const sizeChanged =
    next.pixelWidth !== viewport.pixelWidth ||
    next.pixelHeight !== viewport.pixelHeight ||
    next.pixelRatio !== viewport.pixelRatio;
  if (sizeChanged) {
    Object.assign(viewport, next);
    const nextRaster = resolveBlitzUiRasterSize(viewport, cfg.mobile);
    blitzUi.resize(nextRaster.width, nextRaster.height, nextRaster.pixelRatio);
  }
  if (safeAreaChanged(safeArea, nextSafeArea)) {
    Object.assign(safeArea, nextSafeArea);
    if (cfg.mobile) blitzUi.setSafeAreaInsets(nextSafeArea);
  }
}

export async function createNativeWebHost(
  options: CreateNativeWebHostOptions = {},
): Promise<NativeWebHost> {
  const target = options.target ?? (globalThis as unknown as Record<string, unknown>);
  const hostSetInterval = target.setInterval as typeof globalThis.setInterval | undefined;
  const hostClearInterval = target.clearInterval as typeof globalThis.clearInterval | undefined;
  const decoder = installFastTextDecoder(target);
  const spi = createV8HostSpi();
  const cfg = resolveHostConfig(options, spi);
  const installed = installNativeGlobals({ spi, maxWorkers: cfg.maxWorkers, target });

  const { kernel, kStats0, viewport, safeArea } = initKernelAndViewport(cfg, options);
  mountNativeExtensions(target, cfg.cliArgs, options.extensions);

  // Immediately pump initial OS window creation events and keep pumping during async UI boot
  // so Windows DWM never flags the desktop window as "Not Responding" during initialization.
  const bootPump = startBootWindowEventPump(cfg, kernel, hostSetInterval, hostClearInterval);

  const tryReadVfsAsset = (relPath: string): Uint8Array | null =>
    readVfsAssetWithFallback(spi, relPath);
  const readVfsAsset = (relPath: string): Uint8Array => {
    const bytes = tryReadVfsAsset(relPath);
    if (!bytes) throw new Error(`Asset not found in VFS: ${relPath.replace(/^\/+/, '')}`);
    return bytes;
  };

  let blitzUi: BlitzUi;
  let uiBundle: ReturnType<typeof openNativeUiBundle>;
  let uiBackdropSupported: boolean;
  let bootCloseRequested = false;
  try {
    ({ blitzUi, uiBundle, uiBackdropSupported } = await initBlitzUiRuntime({
      cfg,
      options,
      viewport,
      safeArea,
      decoder,
      readVfsAsset,
      tryReadVfsAsset,
      fetchExternal: spi.httpRequest
        ? (() => {
            const httpRequest = spi.httpRequest;
            return async (url: string) => {
              const resp = await httpRequest({ url, method: 'GET' });
              return {
                status: resp.status,
                body: resp.body,
                ...(resp.finalUrl ? { finalUrl: resp.finalUrl } : {}),
              };
            };
          })()
        : undefined,
    }));
  } finally {
    bootCloseRequested = bootPump.stop();
  }

  syncPostBootDrawableFacts({ cfg, kernel, blitzUi, viewport, safeArea });

  let docHidden = false;
  const uiRaster = resolveBlitzUiRasterSize(viewport, cfg.mobile);
  const surfaceFormat = (kStats0.surfaceFormat as GPUTextureFormat | undefined) ?? 'rgba8unorm';
  const assetUrlOptions = pickAssetUrlOptions(options);
  const videoMedia = createNativeVideoMediaHost({
    kernel,
    blitzUi,
    spi,
    origin: cfg.origin,
    isDocumentHidden: () => docHidden,
    ...assetUrlOptions,
  });
  const overlay = createBlitzUiOverlayController({
    kernel,
    blitzUi,
    width: uiRaster.width,
    height: uiRaster.height,
    surfaceWidth: viewport.pixelWidth,
    surfaceHeight: viewport.pixelHeight,
    backdropSupported: uiBackdropSupported,
    surfaceFormat,
    onBeforeSync: (nowMs) => videoMedia.tick(nowMs),
    ...(options.passPrefix ? { passPrefix: options.passPrefix } : {}),
  });

  const blitzDoc = blitzUi.document;
  const mainCanvasTag = blitzDoc.getElementById(cfg.mainCanvasId);
  if (!mainCanvasTag) throw new Error(`Native document is missing #${cfg.mainCanvasId} canvas`);
  const controls = setupDesktopWindowControls({
    cfg,
    kernel,
    blitzUi,
    blitzDoc,
    mainCanvasTag,
    viewport,
  });

  const gpuCapsProbe = createGpuCapsProbe(kStats0);
  attachGpuCapsProbe(mainCanvasTag as unknown as Record<string, unknown>, gpuCapsProbe);

  let nativeImageCtor: (new (width?: number, height?: number) => unknown) | null = null;
  const docProxy = createNativeDocumentProxy({
    blitzUi,
    origin: cfg.origin,
    gpuCapsProbe,
    getImageCtor: () => nativeImageCtor,
    getPointerLockElement: () =>
      controls.pointerLock?.locked ? (mainCanvasTag as unknown as Element) : null,
    exitPointerLock: () => controls.pointerLock?.exit(),
    getFullscreenElement: () =>
      controls.isFullscreen() ? (controls.rootEl as unknown as Element) : null,
    fullscreenEnabled: controls.isFullscreenEnabled(),
    exitFullscreen: () => controls.exitFullscreen(),
    getHidden: () => docHidden,
    onVideoElement: (el) => videoMedia.attach(el),
    ...(options.onIframeSrc ? { onIframeSrc: options.onIframeSrc } : {}),
  });

  installWebDomShims({
    target,
    blitzUi,
    createElement: (tag) =>
      (blitzDoc.createElement.bind(blitzDoc) as (t: string) => Record<string, unknown>)(tag),
    attachGpuCapsProbe: (el) => attachGpuCapsProbe(el, gpuCapsProbe),
    getImageCtor: () => nativeImageCtor,
  });
  target.document = docProxy;

  const nativeFetch = createNativeVfsFetch({
    spi,
    origin: cfg.origin,
    ...assetUrlOptions,
    resolveUiBundlePath: (url) => uiBundle.resolve(url) ?? null,
  });
  target.fetch = nativeFetch;

  const nativeCreateImageBitmap = createNativeImageBitmapFactory(decodeNativeImageRgbaAsync);
  target.ImageBitmap = NativeImageBitmap;
  target.createImageBitmap = nativeCreateImageBitmap;

  const NativeImage = createNativeImage(async (source) => {
    const response = await nativeFetch(source);
    if (!response.ok) throw new Error(`Image fetch failed (${response.status}): ${source}`);
    const decoded = await decodeNativeImageRgbaAsync(new Uint8Array(await response.arrayBuffer()));
    if (!decoded.ok) throw decoded.error;
    return decoded.value;
  });
  nativeImageCtor = NativeImage;
  target.Image = NativeImage;

  const NativeXHR = createNativeXmlHttpRequestClass(nativeFetch);
  const initialQuery = options.initialQuery?.replace(/^\?/, '') ?? '';
  const baseHref = new URL('/index.html', cfg.origin).href;
  let requestWindowClose: (() => void) | null = null;
  let pendingWindowClose = false;
  const winShim = createNativeWindowShim({
    target,
    spi,
    documentProxy: docProxy,
    blitzDocument: blitzDoc as unknown as EventTarget,
    getComputedStyle: (el) => blitzUi.getComputedStyle(el),
    viewport,
    initialUrl: initialQuery ? `${baseHref}?${initialQuery}` : baseHref,
    mobile: cfg.mobile,
    ...(options.locale ? { locale: options.locale } : {}),
    ...(options.languages ? { languages: options.languages } : {}),
    ...(options.userAgent ? { userAgent: options.userAgent } : {}),
    localStorage: installed.localStorage,
    fetchFn: nativeFetch,
    createImageBitmapFn: nativeCreateImageBitmap,
    imageBitmapCtor: NativeImageBitmap,
    imageCtor: NativeImage,
    xhrCtor: NativeXHR,
    onClose: () => {
      if (requestWindowClose) requestWindowClose();
      else pendingWindowClose = true;
    },
  });

  target.__FORGEAX_DIRECT_KERNEL_OPTS__ = (canvas?: Element) => {
    if (canvas && (canvas as unknown) !== (mainCanvasTag as unknown)) {
      const offscreenFactory = (
        kernel as unknown as {
          readonly createOffscreenCanvasTarget?: (onFrame: (frame: unknown) => void) => unknown;
        }
      ).createOffscreenCanvasTarget;
      return {
        mode: 'direct-kernel',
        headless: true,
        outputFormat: 'rgba8unorm',
        shadowMapSize: cfg.shadowMapSize,
        ...(typeof offscreenFactory === 'function'
          ? {
              createCanvasTarget: () =>
                offscreenFactory.call(kernel, (frame) => {
                  if (
                    !cfg.headless &&
                    cfg.enableUi &&
                    canvas instanceof UiElement &&
                    canvas.isConnected
                  ) {
                    (
                      blitzUi as unknown as {
                        setCanvasTexture?: (el: UiElement, frame: unknown) => void;
                      }
                    ).setCanvasTexture?.(canvas, frame);
                  }
                }),
            }
          : { kernel }),
      };
    }
    return {
      mode: 'direct-kernel',
      kernel,
      headless: cfg.headless,
      outputFormat: surfaceFormat,
      getSurfaceSize: () => ({ width: viewport.pixelWidth, height: viewport.pixelHeight }),
      shadowMapSize: cfg.shadowMapSize,
      ...(cfg.enableUi ? { kernelFeatures: [overlay.feature] } : {}),
    };
  };

  const unsubscribeBridge = spi.bridge.subscribe((ev) => {
    try {
      routeNativeBridgeEvent(ev, {
        blitzUi,
        kernel,
        window: winShim.window,
        viewport,
        mobile: cfg.mobile,
        enableUi: cfg.enableUi,
        onMainCanvasResize: (w, h) => {
          controls.setMainCanvasSize(w, h);
          overlay.resize(w, h);
        },
        ...(options.onBridgeEvent ? { onBridgeEvent: options.onBridgeEvent } : {}),
      });
    } catch (err) {
      console.error('[forgeax-native] bridge event error:', err);
    }
  });

  const unsubscribeIme = bindNativeImeBridge({
    blitzUi,
    bridge: spi.bridge,
    enableUi: cfg.enableUi,
  });

  const capture = createNativeCaptureController({
    kernel,
    spi,
    ...(cfg.enableUi ? { blitzUi } : {}),
    getPixelSize: () => ({ width: viewport.pixelWidth, height: viewport.pixelHeight }),
  });

  const windowLoop = createNativeWindowLoop({
    cfg,
    options,
    kernel,
    blitzUi,
    overlay,
    winShim,
    docProxy,
    viewport,
    safeArea,
    controls,
    bootCloseRequested: bootCloseRequested || pendingWindowClose,
    setDocHidden: (hidden) => {
      docHidden = hidden;
    },
    isDocHidden: () => docHidden,
    hostSetInterval,
    hostClearInterval,
  });
  requestWindowClose = () => {
    windowLoop.requestClose();
  };

  const dispose = createOrderedDisposer(
    [
      {
        label: 'stopKeepaliveAndBridge',
        run: () => {
          windowLoop.stop();
          unsubscribeIme();
          unsubscribeBridge();
        },
      },
      { label: 'clearAllTimers', run: () => winShim.clearAllTimers() },
      { label: 'installed.dispose', run: () => installed.dispose() },
      { label: 'videoMedia.dispose', run: () => videoMedia.dispose() },
      { label: 'overlay.dispose', run: () => overlay.dispose() },
      { label: 'blitzUi.dispose', run: () => blitzUi.dispose() },
      { label: 'kernel.trimPoolTextures', run: () => kernel.trimPoolTextures?.() },
      { label: 'kernel.dispose', run: () => kernel.dispose() },
      { label: 'requestExit', run: () => cfg.hostGlobals?.requestExit?.() },
    ],
    options.onBeforeDispose,
  );

  return {
    spi,
    installed,
    kernel,
    blitzUi,
    overlay,
    capture,
    document: docProxy,
    window: winShim.window,
    viewport,
    cliArgs: cfg.cliArgs,
    hostGlobals: cfg.hostGlobals,
    mobile: cfg.mobile,
    headless: cfg.headless,
    enableUi: cfg.enableUi,
    uiBackdropSupported,
    get closeRequested() {
      return windowLoop.closeRequested;
    },
    get uiOnlyMode() {
      return windowLoop.uiOnlyMode;
    },
    initialThreadStats: kStats0,
    readVfsAsset,
    tryReadVfsAsset,
    pollWindowEvents(): boolean {
      return windowLoop.pumpWindowEvents(performance.now());
    },
    presentUiOnlyFrame(nowMs = performance.now(), force = false): boolean {
      return windowLoop.presentUiOnlyFrame(nowMs, force);
    },
    setUiOnlyMode(enabled: boolean): void {
      windowLoop.setUiOnlyMode(enabled);
    },
    tickFrame(nowMs = performance.now()): number {
      return windowLoop.tickFrame(nowMs);
    },
    dispose,
  };
}
