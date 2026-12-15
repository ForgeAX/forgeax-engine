import { err, ok } from '@forgeax/engine-types';
import { UiComment, UiElement, UiNode } from '@forgeax/engine-ui-blitz';
import { describe, expect, it, vi } from 'vitest';
import {
  createNativeV8BuildDefaults,
  createNativeV8UnicodeRegexPlugin,
  createNativeV8WorkerPlugins,
  createNativeV8ZeroNodePlugin,
  DEFAULT_ZERO_WASM_STUBS,
} from '../vite.js';
import {
  bindNativeImeBridge,
  createBlitzUiOverlayController,
  createBlitzUiResourceReader,
  createGpuCapsProbe,
  createNativeCaptureController,
  createNativeDocumentProxy,
  createNativeImageBitmapFactory,
  createNativeVfsFetch,
  createNativeWindowShim,
  createNativeXmlHttpRequestClass,
  createOrderedDisposer,
  cssEscape,
  cssSupports,
  DOM_WINDOW_FORWARDED_EVENTS,
  decodeBase64ToBytes,
  FallbackNumberFormat,
  FastChunkedTextDecoder,
  guessMimeType,
  hasNativeCliFlag,
  installFastTextDecoder,
  installNativeDomEventConstructors,
  installWebDomShims,
  NativeCSS,
  NativeCustomEvent,
  NativeDOMException,
  NativeDOMRect,
  NativeDOMRectReadOnly,
  NativeFocusEvent,
  NativeHTMLProgressElement,
  NativeImageBitmap,
  NativeImageData,
  NativeInputEvent,
  NativeKeyboardEvent,
  NativeMouseEvent,
  NativePointerEvent,
  NativeTouchEvent,
  NativeUIEvent,
  NativeWheelEvent,
  normalizeBundledFileUrl,
  parseBridgeEventPayload,
  parseNativeCliArg,
  patchAbortSignalStatics,
  pollAndRouteNativeWindowEvents,
  readVfsAssetWithFallback,
  resizeRgbaBitmap,
  resolveBlitzUiRasterSize,
  resolveSameOriginVfsAssetPath,
  routeNativeBridgeEvent,
  sanitizeCssForBlitz,
} from '../web-compat.js';
import { createNativeWindowLoop } from '../web-host/create-native-web-host.js';

describe('FastChunkedTextDecoder & Response text/json patch', () => {
  it('decodes multi-byte UTF-8 including surrogate pairs and >16KB chunked payloads', () => {
    const decoder = new FastChunkedTextDecoder();
    const encoder = new TextEncoder();
    const sample = 'Hello \u00e9 \u4e2d\u6587 \ud83d\ude80 '.repeat(1200);
    const bytes = encoder.encode(sample);
    expect(bytes.byteLength).toBeGreaterThan(20_000);
    expect(decoder.decode(bytes)).toBe(sample);
    expect(decoder.decode(new Uint8Array(0))).toBe('');
    expect(decoder.decode(null)).toBe('');
  });

  it('installs FastChunkedTextDecoder and patches Response.prototype.{text,json}', async () => {
    class MockResponse {
      private readonly buf: ArrayBuffer;
      constructor(text: string) {
        const bytes = new TextEncoder().encode(text);
        this.buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
      async arrayBuffer() {
        return this.buf;
      }
      async text() {
        return 'unpatched';
      }
      async json() {
        return null;
      }
    }
    const target: Record<string, unknown> = { Response: MockResponse };
    installFastTextDecoder(target);
    expect(target.TextDecoder).toBe(FastChunkedTextDecoder);
    const resp = new MockResponse('{"ok":true,"label":"\u4f60\u597d"}');
    expect(await resp.json()).toEqual({ ok: true, label: '\u4f60\u597d' });
  });

  it('preserves native C++ TextDecoder when __forgeaxUtf8Decode is present', () => {
    class NativeCppTextDecoder {
      readonly encoding = 'utf-8';
      decode() {
        return 'from-cpp';
      }
    }
    const target: Record<string, unknown> = {
      __forgeaxUtf8Decode: () => 'from-cpp',
      TextDecoder: NativeCppTextDecoder,
    };
    const dec = installFastTextDecoder(target);
    expect(target.TextDecoder).toBe(NativeCppTextDecoder);
    expect(dec.decode(new Uint8Array([1]))).toBe('from-cpp');
  });
});

describe('Native Web Host utilities', () => {
  it('parses CLI arguments and flags in both --k=v and --k v forms', () => {
    const args = ['--width=1920', '--height', '1080', '--capture', '--headless=0'];
    expect(parseNativeCliArg(args, 'width', '1280')).toBe('1920');
    expect(parseNativeCliArg(args, 'height', '720')).toBe('1080');
    expect(parseNativeCliArg(args, 'missing', 'fallback')).toBe('fallback');
    expect(hasNativeCliFlag(args, 'capture')).toBe(true);
    expect(hasNativeCliFlag(args, 'headless')).toBe(false);
    expect(hasNativeCliFlag(args, 'unknown')).toBe(false);
  });

  it('sanitizes unsupported Blitz CSS rules and units', () => {
    const raw =
      '.box { container-type: inline-size; width: 50cqw; height: 100dvh; min-height: 80svh; max-width: 90cqmax; }';
    const out = sanitizeCssForBlitz(raw);
    expect(out).not.toContain('container-type');
    expect(out).toContain('50vw');
    expect(out).toContain('100vh');
    expect(out).toContain('80vh');
    expect(out).toContain('90vmax');
  });

  it('decodes base64 and infers MIME types', () => {
    const bytes = decodeBase64ToBytes('SGVsbG8=');
    expect(new FastChunkedTextDecoder().decode(bytes)).toBe('Hello');
    expect(guessMimeType('/ui/app.css?v=1')).toBe('text/css; charset=utf-8');
    expect(guessMimeType('/tex/a.webp')).toBe('image/webp');
    expect(guessMimeType('/bin/data.unknown')).toBe('application/octet-stream');
  });
});

describe('Web/DOM global shims', () => {
  it('installs DOMRect, DOMException, FallbackNumberFormat, and media/progress constructors', () => {
    const target: Record<string, unknown> = {};
    installWebDomShims({ target });

    expect(target.DOMRectReadOnly).toBe(NativeDOMRectReadOnly);
    expect(target.DOMRect).toBe(NativeDOMRect);
    expect(target.DOMException).toBe(NativeDOMException);
    expect(target.HTMLProgressElement).toBe(NativeHTMLProgressElement);
    expect(target.ImageData).toBe(NativeImageData);

    const rect = NativeDOMRect.fromRect({ x: 10, y: 20, width: -5, height: 30 });
    expect(rect.left).toBe(5);
    expect(rect.right).toBe(10);
    expect(rect.top).toBe(20);
    expect(rect.bottom).toBe(50);

    const nf = new FallbackNumberFormat('en-US');
    expect(nf.format(1234567.89)).toBe('1,234,567.89');
    expect(nf.format(-4200)).toBe('-4,200');

    const imgData = new NativeImageData(4, 2);
    expect(imgData.data.byteLength).toBe(32);

    const domErr = new NativeDOMException('aborted', 'AbortError');
    expect(domErr).toBeInstanceOf(Error);
    expect(domErr.name).toBe('AbortError');

    expect(target.UIEvent).toBe(NativeUIEvent);
    expect(target.KeyboardEvent).toBe(NativeKeyboardEvent);
    expect(target.MouseEvent).toBe(NativeMouseEvent);
    expect(target.PointerEvent).toBe(NativePointerEvent);
    expect(target.WheelEvent).toBe(NativeWheelEvent);
    expect(target.FocusEvent).toBe(NativeFocusEvent);
    expect(target.TouchEvent).toBe(NativeTouchEvent);
    expect(target.InputEvent).toBe(NativeInputEvent);
    expect(target.CustomEvent).toBe(NativeCustomEvent);
    expect(target.Node).toBe(UiNode);
    expect(target.Comment).toBe(UiComment);
    expect(target.Element).toBe(UiElement);
  });

  it('mounts standard DOM Event and Comment/Node constructors on global target and host.window and dispatches KeyboardEvent', () => {
    const target: Record<string, unknown> = {};
    installWebDomShims({ target });
    const events = installNativeDomEventConstructors(target);
    const blitzDoc = new EventTarget();
    const shim = createNativeWindowShim({
      target,
      spi: { platform: 'android', arch: 'arm64' },
      documentProxy: blitzDoc as unknown as Document,
      blitzDocument: blitzDoc,
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      viewport: {
        pixelWidth: 2772,
        pixelHeight: 1272,
        logicalWidth: 792,
        logicalHeight: 363,
        pixelRatio: 3.5,
      },
      initialUrl: 'https://app.local/index.html',
      mobile: true,
      localStorage: {},
      fetchFn: () => Promise.resolve(new Response()),
      createImageBitmapFn: () => Promise.resolve(null),
      imageBitmapCtor: NativeImageBitmap,
      imageCtor: class {},
    });

    expect(shim.window.Comment).toBe(UiComment);
    expect(shim.window.Node).toBe(UiNode);

    for (const name of [
      'UIEvent',
      'KeyboardEvent',
      'MouseEvent',
      'PointerEvent',
      'WheelEvent',
      'FocusEvent',
      'TouchEvent',
      'InputEvent',
      'CustomEvent',
    ] as const) {
      expect(target[name]).toBe(events[name]);
      expect(shim.window[name]).toBe(events[name]);
    }

    const kb = new NativeKeyboardEvent('keydown', {
      code: 'KeyW',
      key: 'w',
      repeat: true,
      shiftKey: true,
      ctrlKey: true,
      altKey: false,
      metaKey: false,
      location: NativeKeyboardEvent.DOM_KEY_LOCATION_LEFT,
      keyCode: 87,
    });
    expect(kb).toBeInstanceOf(Event);
    expect(kb).toBeInstanceOf(NativeUIEvent);
    expect(kb.code).toBe('KeyW');
    expect(kb.key).toBe('w');
    expect(kb.repeat).toBe(true);
    expect(kb.location).toBe(1);
    expect(kb.keyCode).toBe(87);
    expect(kb.which).toBe(87);
    expect(kb.getModifierState('Shift')).toBe(true);
    expect(kb.getModifierState('Control')).toBe(true);
    expect(kb.getModifierState('Alt')).toBe(false);

    const receivedCodes: string[] = [];
    shim.window.addEventListener('keydown', (e) => {
      receivedCodes.push((e as NativeKeyboardEvent).code);
    });
    shim.window.dispatchEvent(new NativeKeyboardEvent('keydown', { code: 'KeyW' }));
    expect(receivedCodes).toEqual(['KeyW']);

    const mouse = new NativeMouseEvent('mousedown', {
      clientX: 120,
      clientY: 80,
      button: 2,
      buttons: 2,
      movementX: 5,
      movementY: -3,
      ctrlKey: true,
    });
    expect(mouse).toBeInstanceOf(Event);
    expect(mouse).toBeInstanceOf(NativeUIEvent);
    expect(mouse.clientX).toBe(120);
    expect(mouse.pageX).toBe(120);
    expect(mouse.offsetY).toBe(80);
    expect(mouse.button).toBe(2);
    expect(mouse.movementY).toBe(-3);
    expect(mouse.getModifierState('Control')).toBe(true);

    const ptr = new NativePointerEvent('pointerdown', {
      pointerId: 7,
      pointerType: 'touch',
      isPrimary: true,
      pressure: 0.5,
      width: 24,
      height: 24,
      clientX: 300,
      clientY: 400,
    });
    expect(ptr).toBeInstanceOf(NativeMouseEvent);
    expect(ptr.pointerId).toBe(7);
    expect(ptr.pointerType).toBe('touch');
    expect(ptr.isPrimary).toBe(true);
    expect(ptr.pressure).toBe(0.5);
    expect(ptr.width).toBe(24);
    expect(ptr.getCoalescedEvents()).toEqual([ptr]);

    const wheel = new NativeWheelEvent('wheel', {
      deltaX: 1,
      deltaY: -120,
      deltaZ: 0,
      deltaMode: NativeWheelEvent.DOM_DELTA_PIXEL,
    });
    expect(wheel).toBeInstanceOf(Event);
    expect(wheel).toBeInstanceOf(NativeMouseEvent);
    expect(wheel.deltaY).toBe(-120);
    expect(wheel.deltaMode).toBe(0);

    const focusTarget = new EventTarget();
    const focusEv = new NativeFocusEvent('focusout', { relatedTarget: focusTarget });
    expect(focusEv).toBeInstanceOf(NativeUIEvent);
    expect(focusEv.relatedTarget).toBe(focusTarget);

    const touchEv = new NativeTouchEvent('touchstart', {
      touches: [{ identifier: 1 }],
      targetTouches: [{ identifier: 1 }],
      changedTouches: [{ identifier: 1 }],
    });
    expect(touchEv).toBeInstanceOf(NativeUIEvent);
    expect(touchEv.touches).toHaveLength(1);
    expect(touchEv.changedTouches).toHaveLength(1);

    const inputEv = new NativeInputEvent('input', {
      data: 'a',
      inputType: 'insertText',
    });
    expect(inputEv).toBeInstanceOf(NativeUIEvent);
    expect(inputEv.data).toBe('a');
    expect(inputEv.inputType).toBe('insertText');

    const customEv = new NativeCustomEvent('hud:sync', { detail: { speed: 42 } });
    expect(customEv).toBeInstanceOf(Event);
    expect(customEv.detail).toEqual({ speed: 42 });

    expect(target.CSS).toBe(NativeCSS);
    expect(shim.window.CSS).toBe(NativeCSS);
    expect((shim.window.visualViewport as { width: number; height: number }).width).toBe(792);
    expect((shim.window.visualViewport as { width: number; height: number }).height).toBe(363);
  });

  it('implements W3C CSSOM CSS.escape and CSS.supports across edge characters and mounts CSS/AbortSignal.timeout/any', async () => {
    // Leading digits, hyphen + digit, single hyphen, custom property prefix
    expect(cssEscape('0abc')).toBe('\\30 abc');
    expect(cssEscape('9')).toBe('\\39 ');
    expect(cssEscape('-0abc')).toBe('-\\30 abc');
    expect(cssEscape('-1')).toBe('-\\31 ');
    expect(cssEscape('-')).toBe('\\-');
    expect(cssEscape('--accent-1')).toBe('--accent-1');
    expect(cssEscape('-foo')).toBe('-foo');
    // Null U+0000 -> U+FFFD, control characters 0x01..0x1F and 0x7F
    expect(cssEscape('a\0b')).toBe('a\uFFFDb');
    expect(cssEscape('\x01\x1f\x7f')).toBe('\\1 \\1f \\7f ');
    // ASCII punctuation & quotes
    expect(cssEscape('box:1.2#a[k="v"]')).toBe('box\\:1\\.2\\#a\\[k\\=\\"v\\"\\]');
    // Non-ASCII Unicode (CJK + emoji) stays unescaped
    const unicodeId = '\u80cc\u5305-01_\u{1f525}';
    expect(cssEscape(unicodeId)).toBe(unicodeId);
    expect(() => (cssEscape as () => string)()).toThrow(TypeError);

    // CSS.supports 1-arg and 2-arg forms
    expect(cssSupports('display', 'grid')).toBe(true);
    expect(cssSupports('--accent', '#ff0000')).toBe(true);
    expect(cssSupports('display', '')).toBe(false);
    expect(cssSupports('bad prop!', '1')).toBe(false);
    expect(cssSupports('(display: flex)')).toBe(true);
    expect(cssSupports('selector(:is(a))')).toBe(true);
    expect(cssSupports('')).toBe(false);
    expect(cssSupports('invalid')).toBe(false);

    // AbortSignal.timeout & AbortSignal.any polyfill on minimal V8Host AbortController/AbortSignal
    class MinimalSignal extends EventTarget {
      aborted = false;
      reason: unknown = undefined;
    }
    class MinimalController {
      readonly signal = new MinimalSignal();
      abort(reason?: unknown): void {
        if (this.signal.aborted) return;
        this.signal.aborted = true;
        this.signal.reason = reason ?? new Error('AbortError');
        this.signal.dispatchEvent(new Event('abort'));
      }
    }
    const g: Record<string, unknown> = {
      AbortSignal: MinimalSignal,
      AbortController: MinimalController,
      setTimeout,
    };
    patchAbortSignalStatics(g);
    const sigCtor = g.AbortSignal as {
      timeout: (ms: number) => AbortSignal;
      any: (signals: Iterable<AbortSignal>) => AbortSignal;
    };
    const timed = sigCtor.timeout(10);
    expect(timed.aborted).toBe(false);
    await new Promise((r) => setTimeout(r, 35));
    expect(timed.aborted).toBe(true);
    expect((timed.reason as Error).name).toBe('TimeoutError');

    const c1 = new MinimalController();
    const c2 = new MinimalController();
    const merged = sigCtor.any([
      c1.signal as unknown as AbortSignal,
      c2.signal as unknown as AbortSignal,
    ]);
    expect(merged.aborted).toBe(false);
    c2.abort('cancelled');
    expect(merged.aborted).toBe(true);
    expect(merged.reason).toBe('cancelled');
  });
});

describe('RGBA bitmap resizing, createImageBitmap, VFS fetch, and XHR', () => {
  it('downsamples RGBA via exact integer box filter and bilinear fallback', () => {
    // 4x4 uniform RGBA -> 2x2 exact box filter
    const src = new Uint8Array(4 * 4 * 4);
    for (let i = 0; i < src.length; i += 4) {
      src[i] = 100;
      src[i + 1] = 150;
      src[i + 2] = 200;
      src[i + 3] = 255;
    }
    const box = resizeRgbaBitmap(src, 4, 4, 2, 2);
    expect(box.byteLength).toBe(2 * 2 * 4);
    expect(Array.from(box.slice(0, 4))).toEqual([100, 150, 200, 255]);

    // 3x3 -> 2x2 bilinear path
    const src3 = new Uint8Array(3 * 3 * 4).fill(120);
    const bil = resizeRgbaBitmap(src3, 3, 3, 2, 2);
    expect(bil.byteLength).toBe(2 * 2 * 4);
    expect(bil[0]).toBe(120);
  });

  it('creates ImageBitmap from Uint8Array, ImageData, and 2D canvas with resizeWidth', async () => {
    const decodeRgba = (_bytes: Uint8Array) =>
      ok({ width: 4, height: 4, data: new Uint8Array(4 * 4 * 4).fill(200) });
    const createBitmap = createNativeImageBitmapFactory(decodeRgba);

    const fromBytes = await createBitmap(new Uint8Array([1, 2, 3]), { resizeWidth: 2 });
    expect(fromBytes).toBeInstanceOf(NativeImageBitmap);
    expect(fromBytes.width).toBe(2);
    expect(fromBytes.height).toBe(2);
    fromBytes.close();
    expect(fromBytes.data.byteLength).toBe(0);

    const mockCanvas = {
      width: 2,
      height: 2,
      getContext: (k: string) =>
        k === '2d' ? { getImageData: () => ({ data: new Uint8ClampedArray(16).fill(80) }) } : null,
    };
    const fromCanvas = await createBitmap(mockCanvas);
    expect(fromCanvas.width).toBe(2);
    expect(fromCanvas.height).toBe(2);
    expect(fromCanvas.data[0]).toBe(80);
  });

  it('resolves file:// bundle URLs, data: URLs, VFS assets, and XHR requests', async () => {
    const origin = 'https://app.local/';
    expect(normalizeBundledFileUrl('file:///var/app/bundle/ui/icon.svg', { origin })).toBe(
      'https://app.local/ui/icon.svg',
    );

    const assets = new Map<string, Uint8Array>([
      ['bundle/config.json', new TextEncoder().encode('{"hello":"world"}')],
      ['assets/tex.png', new Uint8Array([137, 80, 78, 71])],
    ]);
    const fetchFn = createNativeVfsFetch({
      origin,
      spi: {
        assetExists: (p) => assets.has(p),
        readAsset: (p) => {
          const hit = assets.get(p);
          if (!hit) throw new Error(`missing ${p}`);
          return hit;
        },
      },
    });

    const dataRes = await fetchFn('data:text/plain;base64,SGVsbG8=');
    expect(dataRes.ok).toBe(true);
    expect(await dataRes.text()).toBe('Hello');

    const vfsRes = await fetchFn('https://app.local/config.json');
    expect(vfsRes.status).toBe(200);
    expect(await vfsRes.json()).toEqual({ hello: 'world' });

    const missingRes = await fetchFn('https://app.local/nope.json');
    expect(missingRes.status).toBe(404);

    const NativeXHR = createNativeXmlHttpRequestClass(fetchFn);
    const loaded = await new Promise<unknown>((resolve, reject) => {
      const xhr = new NativeXHR();
      xhr.responseType = 'json';
      xhr.open('GET', 'https://app.local/config.json');
      xhr.onload = () => resolve(xhr.response);
      xhr.onerror = () => reject(new Error('xhr error'));
      xhr.send();
    });
    expect(loaded).toEqual({ hello: 'world' });
  });

  it('strips leading assets/ prefix as VFS fallback for fetch and direct SPI reads while preserving exact-path precedence and traversal guards', async () => {
    const origin = 'https://app.local/';
    const enc = new TextEncoder();
    const indexRootBytes = enc.encode('{"items":["entry_a"]}');
    const ktxBundleBytes = new Uint8Array([0xab, 0x4b, 0x54, 0x58]);
    const exactAssetsBytes = enc.encode('exact-assets-wins');
    const shadowedRootBytes = enc.encode('root-fallback');
    const mapPngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const secretBytes = enc.encode('top-secret');

    const assets = new Map<string, Uint8Array>([
      ['data/index.json', indexRootBytes],
      ['bundle/textures/surface.ktx2', ktxBundleBytes],
      ['assets/shared.txt', exactAssetsBytes],
      ['shared.txt', shadowedRootBytes],
      ['maps/map_flat.png', mapPngBytes],
      ['../secret.png', secretBytes],
    ]);
    const spi = {
      assetExists: (p: string) => assets.has(p),
      readAsset: (p: string) => {
        const hit = assets.get(p);
        if (!hit) throw new Error(`missing ${p}`);
        return hit;
      },
    };

    // Direct helper: root fallback, bundle fallback, exact assets/ precedence, traversal guard
    expect(readVfsAssetWithFallback(spi, '/assets/data/index.json')).toBe(indexRootBytes);
    expect(readVfsAssetWithFallback(spi, './assets/textures/surface.ktx2')).toBe(ktxBundleBytes);
    expect(readVfsAssetWithFallback(spi, 'assets/shared.txt')).toBe(exactAssetsBytes);
    expect(readVfsAssetWithFallback(spi, 'assets/../secret.png')).toBeNull();
    expect(readVfsAssetWithFallback(spi, 'assets/sub\\file.png')).toBeNull();
    expect(readVfsAssetWithFallback(spi, 'assets/a\0b.png')).toBeNull();

    // createNativeVfsFetch: relative & same-origin /assets/... URLs with query strings
    const fetchFn = createNativeVfsFetch({ origin, spi });
    const indexRes = await fetchFn('/assets/data/index.json');
    expect(indexRes.status).toBe(200);
    expect(await indexRes.json()).toEqual({ items: ['entry_a'] });

    const ktxRes = await fetchFn('https://app.local/assets/textures/surface.ktx2?h=123');
    expect(ktxRes.status).toBe(200);
    expect(new Uint8Array(await ktxRes.arrayBuffer())).toEqual(ktxBundleBytes);

    const exactRes = await fetchFn('/assets/shared.txt');
    expect(exactRes.status).toBe(200);
    expect(await exactRes.text()).toBe('exact-assets-wins');

    const missingRes = await fetchFn('/assets/data/missing.json');
    expect(missingRes.status).toBe(404);

    const traversalRes = await fetchFn('/assets/../secret.png');
    expect(traversalRes.status).toBe(404);

    // Blitz UI resource reader backed by readVfsAssetWithFallback
    const readUi = createBlitzUiResourceReader({
      origin,
      stylesheetUrl: 'https://app.local/assets/app.css',
      uiBundle: {
        read: async (url) => {
          throw new Error(`not in native-ui bundle: ${url}`);
        },
      },
      tryReadVfsAsset: (rel) => readVfsAssetWithFallback(spi, rel),
      decoder: new TextDecoder(),
    });
    expect(await readUi('https://app.local/assets/maps/map_flat.png?h=35fa96dfa1')).toBe(
      mapPngBytes,
    );
  });
});

describe('Window shim, bridge routing, capture controller, and ordered exit', () => {
  it('forwards DOM pointer events to blitzDocument, exposes ontouchstart on mobile, and drains RAF', () => {
    const target: Record<string, unknown> = {};
    const blitzDoc = new EventTarget();
    const docProxy = blitzDoc as unknown as Document;
    const viewport = {
      pixelWidth: 1170,
      pixelHeight: 2532,
      logicalWidth: 390,
      logicalHeight: 844,
      pixelRatio: 3,
    };
    const shim = createNativeWindowShim({
      target,
      spi: { platform: 'ios', arch: 'arm64' },
      documentProxy: docProxy,
      blitzDocument: blitzDoc,
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      viewport,
      initialUrl: 'https://app.local/index.html?mode=1',
      mobile: true,
      localStorage: {},
      fetchFn: () => Promise.resolve(new Response()),
      createImageBitmapFn: () => Promise.resolve(null),
      imageBitmapCtor: NativeImageBitmap,
      imageCtor: class {},
    });

    expect('ontouchstart' in shim.window).toBe(true);
    expect(target.innerWidth).toBe(390);
    expect(target.innerHeight).toBe(844);
    expect(target.devicePixelRatio).toBe(3);
    expect(DOM_WINDOW_FORWARDED_EVENTS.has('pointerdown')).toBe(true);

    let firedAfterClear = false;
    const setT = target.setTimeout as typeof setTimeout;
    setT(() => {
      firedAfterClear = true;
    }, 5);
    shim.clearAllTimers();
    expect(firedAfterClear).toBe(false);

    let receivedPointer = false;
    shim.window.addEventListener('pointerdown', () => {
      receivedPointer = true;
    });
    blitzDoc.dispatchEvent(new Event('pointerdown'));
    expect(receivedPointer).toBe(true);

    const times: number[] = [];
    const reqRaf = shim.window.requestAnimationFrame as (cb: (t: number) => void) => number;
    reqRaf((t) => times.push(t));
    expect(shim.drainRaf(16.6)).toBe(1);
    expect(times).toEqual([16.6]);
  });

  it('routes forgeax.input touch, forgeax.display safeArea, and forgeax.lifecycle memoryPressure', () => {
    const pointerSpy = vi.fn();
    const resizeSpy = vi.fn();
    const safeAreaSpy = vi.fn();
    const trimSpy = vi.fn();
    const vv = new EventTarget();
    const win = Object.assign(new EventTarget(), { visualViewport: vv });
    let resized = false;
    let vvResized = false;
    win.addEventListener('resize', () => {
      resized = true;
    });
    vv.addEventListener('resize', () => {
      vvResized = true;
    });
    const viewport = {
      pixelWidth: 1170,
      pixelHeight: 2532,
      logicalWidth: 390,
      logicalHeight: 844,
      pixelRatio: 3,
    };
    const ctx = {
      blitzUi: {
        input: { pointer: pointerSpy } as never,
        resize: resizeSpy,
        setSafeAreaInsets: safeAreaSpy,
      },
      kernel: { trimPoolTextures: trimSpy },
      window: win,
      viewport,
      mobile: true,
      enableUi: true,
    };

    // Supports both already-parsed ev.payload and raw payloadJson strings
    expect(
      parseBridgeEventPayload({
        plugin: 'forgeax.input',
        event: 'touch',
        payload: { action: 'down', x: 300, y: 600 },
      }),
    ).toEqual({ action: 'down', x: 300, y: 600 });

    routeNativeBridgeEvent(
      {
        plugin: 'forgeax.input',
        event: 'touch',
        payload: { action: 'down', pointerId: 2, x: 300, y: 600 },
      },
      ctx,
    );
    expect(pointerSpy).toHaveBeenCalledWith({
      phase: 'down',
      pointerId: 2,
      x: 100,
      y: 200,
      pointerType: 'touch',
    });

    routeNativeBridgeEvent(
      {
        plugin: 'forgeax.display',
        event: 'display',
        payload: {
          width: 844,
          height: 390,
          pixelRatio: 3,
          drawingWidth: 2532,
          drawingHeight: 1170,
          safeArea: { top: 0, right: 47, bottom: 21, left: 47 },
        },
      },
      ctx,
    );
    expect(viewport.logicalWidth).toBe(844);
    expect(resizeSpy).toHaveBeenCalledWith(1688, 780, 2);
    expect(safeAreaSpy).toHaveBeenCalledWith({ top: 0, right: 47, bottom: 21, left: 47 });
    expect(resized).toBe(true);
    expect(vvResized).toBe(true);

    const g = globalThis as Record<string, unknown>;
    const prevLowMem = g.__forgeaxLowMemoryNotification;
    const prevGc = g.gc;
    const callOrder: string[] = [];
    const lowMemSpy = vi.fn(() => void callOrder.push('lowMem'));
    const gcSpy = vi.fn(() => void callOrder.push('gc'));
    g.__forgeaxLowMemoryNotification = lowMemSpy;
    g.gc = gcSpy;
    try {
      routeNativeBridgeEvent(
        { plugin: 'forgeax.lifecycle', event: 'memoryPressure', payload: {} },
        ctx,
      );
      expect(trimSpy).toHaveBeenCalledTimes(1);
      expect(lowMemSpy).toHaveBeenCalledTimes(1);
      expect(gcSpy).toHaveBeenCalledTimes(1);
      expect(callOrder).toEqual(['gc', 'lowMem']);

      // When __forgeaxLowMemoryNotification aliases gc (as in V8 Host), invoke once without double GC stall.
      const sharedSpy = vi.fn();
      g.gc = sharedSpy;
      g.__forgeaxLowMemoryNotification = sharedSpy;
      routeNativeBridgeEvent(
        { plugin: 'forgeax.lifecycle', event: 'memoryPressure', payload: {} },
        ctx,
      );
      expect(sharedSpy).toHaveBeenCalledTimes(1);
    } finally {
      g.__forgeaxLowMemoryNotification = prevLowMem;
      g.gc = prevGc;
    }
  });

  it('bridges forgeax.ime show/hide and routes forgeax.input ime_value and ime_confirm', () => {
    const invokeSpy = vi.fn(async () => ok(undefined));
    const textSpy = vi.fn();
    const commitSpy = vi.fn();
    const confirmSpy = vi.fn();
    let editListener: (() => void) | null = null;
    let focusListener: (() => void) | null = null;
    let currentEditor: {
      value: string;
      type: string;
      multiline: boolean;
      maxLength: number;
    } | null = { value: '', type: 'text', multiline: false, maxLength: 24 };

    const blitzUi = {
      input: {
        text: textSpy,
        commitText: commitSpy,
        confirm: confirmSpy,
        focusedText: () => currentEditor,
        subscribeTextEdit: (fn: () => void) => {
          editListener = fn;
          return () => {
            editListener = null;
          };
        },
        subscribeFocus: (fn: () => void) => {
          focusListener = fn;
          return () => {
            focusListener = null;
          };
        },
      } as never,
      setSafeAreaInsets: vi.fn(),
    };

    // Host without forgeax.ime plugin stays a silent no-op.
    const noopUnsub = bindNativeImeBridge({
      blitzUi,
      bridge: { hasPlugin: () => false, invoke: invokeSpy as never },
      enableUi: true,
    });
    noopUnsub();
    expect(invokeSpy).not.toHaveBeenCalled();

    // Host with forgeax.ime plugin shows on text-edit activation and hides on blur/dispose.
    const unsub = bindNativeImeBridge({
      blitzUi,
      bridge: { hasPlugin: (p) => p === 'forgeax.ime', invoke: invokeSpy as never },
      enableUi: true,
    });
    expect(editListener).toBeTypeOf('function');
    expect(focusListener).toBeTypeOf('function');

    (editListener as (() => void) | null)?.();
    expect(invokeSpy).toHaveBeenCalledWith('forgeax.ime', 'show', {
      value: '',
      type: 'text',
      multiline: false,
      maxLength: 24,
    });

    // Inbound ime_value & ime_confirm route to Blitz UI text/commitText/confirm.
    const routeCtx = {
      blitzUi,
      kernel: { trimPoolTextures: vi.fn() },
      window: new EventTarget(),
      viewport: {
        pixelWidth: 2772,
        pixelHeight: 1272,
        logicalWidth: 792,
        logicalHeight: 363,
        pixelRatio: 3.5,
      },
      mobile: true,
      enableUi: true,
    };
    routeNativeBridgeEvent(
      { plugin: 'forgeax.input', event: 'ime_value', payload: { value: 'UbpaTest' } },
      routeCtx,
    );
    expect(textSpy).toHaveBeenCalledWith('UbpaTest');

    routeNativeBridgeEvent(
      { plugin: 'forgeax.input', event: 'ime_confirm', payload: {} },
      routeCtx,
    );
    expect(commitSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy).toHaveBeenCalledTimes(1);

    // Blur hides soft keyboard once; second blur is idempotent.
    currentEditor = null;
    (focusListener as (() => void) | null)?.();
    (focusListener as (() => void) | null)?.();
    expect(invokeSpy).toHaveBeenCalledWith('forgeax.ime', 'hide', {});
    expect(invokeSpy).toHaveBeenCalledTimes(2);

    // Dispose hides if still shown and removes subscriptions.
    currentEditor = { value: 'abc', type: 'text', multiline: false, maxLength: 24 };
    (editListener as (() => void) | null)?.();
    unsub();
    expect(invokeSpy).toHaveBeenCalledTimes(4);
    expect(invokeSpy).toHaveBeenLastCalledWith('forgeax.ime', 'hide', {});
    expect(editListener).toBeNull();
    expect(focusListener).toBeNull();
  });

  it('executes ordered teardown calling onBeforeDispose strictly before Blitz/Kernel disposal', async () => {
    const order: string[] = [];
    const dispose = createOrderedDisposer(
      [
        { label: 'unsubscribeBridge', run: () => void order.push('unsubscribeBridge') },
        { label: 'installed.dispose', run: () => void order.push('installed.dispose') },
        { label: 'blitzUi.dispose', run: () => void order.push('blitzUi.dispose') },
        { label: 'kernel.dispose', run: () => void order.push('kernel.dispose') },
        { label: 'requestExit', run: () => void order.push('requestExit') },
      ],
      async () => {
        order.push('game.exit');
      },
    );
    await dispose();
    await dispose(); // idempotent
    expect(order).toEqual([
      'unsubscribeBridge',
      'game.exit',
      'installed.dispose',
      'blitzUi.dispose',
      'kernel.dispose',
      'requestExit',
    ]);
  });

  it('captures readback pixels and exposes GPU caps probe extensions', () => {
    const written = new Map<string, Uint8Array>();
    const pixels = new Uint8Array([255, 255, 255, 255, 0, 0, 0, 255]);
    const capture = createNativeCaptureController({
      kernel: {
        readbackTicketSync: () =>
          ok({ width: 2, height: 1, format: 'rgba8unorm', pixels }) as never,
      },
      spi: {
        writeDataAtomic: (name, bytes) => {
          written.set(name, bytes);
        },
      },
      getPixelSize: () => ({ width: 2, height: 1 }),
    });
    const host = {
      render: vi.fn((_s: unknown, _c: unknown, _o?: Record<string, unknown>) => 'ok'),
    };
    capture.attach({ directHost: host });
    capture.arm('test_scene');
    host.render({}, {}, {});
    expect(written.has('capture_test_scene_2x1_rgba8unorm.rgba')).toBe(true);
    expect(capture.summary).toContain('nonBlack=50.0%');

    const probe = createGpuCapsProbe({
      backendName: 'Metal',
      adapterName: 'Apple GPU',
      textureCompressionBc: true,
      textureCompressionAstc: true,
    });
    const exts = (probe.getSupportedExtensions as () => string[])();
    expect(exts).toContain('WEBGL_compressed_texture_s3tc');
    expect(exts).toContain('WEBGL_compressed_texture_astc');
    expect(
      createNativeCaptureController({
        kernel: { readbackTicketSync: () => err(new Error('fail')) as never },
        spi: { writeDataAtomic: () => {} },
        getPixelSize: () => ({ width: 1, height: 1 }),
      }).summary,
    ).toBe('none');
  });

  it('calls blitzUi.syncPromotedCanvases with kernel.rawNativeHandle before paintIntoKernel on tick', () => {
    const order: string[] = [];
    const rawHandle = { tag: 'raw-kernel-handle' };
    let nextTexId = 10;
    const destroyedTexIds: number[] = [];
    const kernel = {
      rawNativeHandle: rawHandle,
      assets: {
        createDynamicTexture: () => ok(nextTexId++),
        destroyDynamicTexture: (id: number) => {
          destroyedTexIds.push(id);
        },
      },
    };
    const syncPromotedCanvases = vi.fn(
      (
        targetKernel: unknown,
        alloc: (w: number, h: number) => number,
        destroy: (id: number) => void,
      ) => {
        order.push('syncPromotedCanvases');
        expect(targetKernel).toBe(rawHandle);
        const texId = alloc(160, 160);
        destroy(texId);
        return [
          {
            texId,
            x: 0,
            y: 0,
            width: 160,
            height: 160,
            borderRadius: 8,
            viewportRect: [0, 0, 0.25, 0.25] as const,
          },
        ];
      },
    );
    const paintIntoKernel = vi.fn(() => {
      order.push('paintIntoKernel');
      return false;
    });
    const overlay = createBlitzUiOverlayController({
      kernel: kernel as never,
      blitzUi: { syncPromotedCanvases, paintIntoKernel } as never,
      width: 1280,
      height: 720,
      backdropSupported: true,
    });
    order.length = 0;
    overlay.tick(16.67);
    expect(syncPromotedCanvases).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['syncPromotedCanvases', 'paintIntoKernel']);
    expect(destroyedTexIds).toEqual([11]);
    overlay.dispose();
  });

  it('defers Blitz UI sync via beginTick so skipped empty rAF ticks pay zero UI work and active 3D frames sync once', () => {
    const syncPromotedCanvases = vi.fn(() => []);
    const paintIntoKernel = vi.fn(() => true);
    const kernel = {
      rawNativeHandle: 42n,
      assets: {
        createDynamicTexture: () => ({ ok: true as const, value: 10 }),
        destroyDynamicTexture: vi.fn(),
      },
    };
    const overlay = createBlitzUiOverlayController({
      kernel: kernel as never,
      blitzUi: { syncPromotedCanvases, paintIntoKernel } as never,
      width: 1280,
      height: 720,
      backdropSupported: true,
    });
    paintIntoKernel.mockClear();
    syncPromotedCanvases.mockClear();

    let promotedWhen: (() => boolean) | undefined;
    const builderStub = {
      addRasterPass: (_name: string, desc: { when?: () => boolean }) => {
        if (desc.when) promotedWhen = desc.when;
        return { ok: true as const, value: undefined };
      },
      importTexture: () => ({ ok: true as const, value: 1 }),
      addNativeUiPass: () => ({ ok: true as const, value: undefined }),
    };
    overlay.feature.install(builderStub as never, { outputTarget: 0 } as never);
    expect(promotedWhen).toBeDefined();

    // Empty/skipped rAF tick: beginTick called, 3D render skipped -> zero UI work.
    overlay.beginTick(8.33);
    expect(syncPromotedCanvases).toHaveBeenCalledTimes(0);
    expect(paintIntoKernel).toHaveBeenCalledTimes(0);

    // Active 3D frame: render evaluates promotedWhen -> syncs UI once at current tick timestamp.
    overlay.beginTick(16.67);
    expect(promotedWhen?.()).toBe(false);
    expect(promotedWhen?.()).toBe(false); // idempotent within the same tick
    expect(syncPromotedCanvases).toHaveBeenCalledTimes(1);
    expect(paintIntoKernel).toHaveBeenCalledTimes(1);
    expect(paintIntoKernel).toHaveBeenCalledWith(16.67, 42n, 10, expect.any(Number), true);

    // Subsequent skipped tick again pays zero UI work.
    overlay.beginTick(25.0);
    expect(syncPromotedCanvases).toHaveBeenCalledTimes(1);
    expect(paintIntoKernel).toHaveBeenCalledTimes(1);
    overlay.dispose();
  });

  it('presents UI-only frames directly to the native swapchain with throttling, resize, and cleanup', () => {
    const ops: string[] = [];
    const beginFrames: Array<[number, number, number]> = [];
    const destroyedShaders: number[] = [];
    const destroyedSamplers: number[] = [];
    const destroyedDynTex: number[] = [];
    let nextShaderId = 100;

    const makeRecorder = () => ({
      writeUniform: () => ({ offset: 0, length: 32 }),
      beginBindingSet: () => {
        const b = {
          bindDynamicTexture: () => b,
          bindSampler: () => b,
          bindUniformSlice: () => b,
          finish: () => 7,
        };
        return b;
      },
      beginRenderPass: (desc: {
        colorAttachments: readonly { loadOp: string; isSurface?: boolean }[];
      }) => {
        const att = desc.colorAttachments[0];
        if (att) {
          ops.push(`beginPass:${att.loadOp}:surface=${String(att.isSurface)}`);
        }
      },
      drawFullscreen: (shaderId: number) => {
        ops.push(`drawFullscreen:${shaderId}`);
      },
      endRenderPass: () => {
        ops.push('endPass');
      },
      rasterNativeUi: () => {
        ops.push('rasterNativeUi');
      },
    });

    const registeredFormats: string[] = [];
    const kernel = {
      rawNativeHandle: 99n,
      getThreadStats: () => ok({ surfaceFormat: 'bgra8unorm' }),
      assets: {
        createDynamicTexture: () => ok(10),
        destroyDynamicTexture: (id: number) => void destroyedDynTex.push(id),
        createSampler: () => ok(50),
        destroySampler: (id: number) => void destroyedSamplers.push(id),
        registerShaderProgram: (desc: { colorFormats?: readonly string[] }) => {
          if (desc.colorFormats?.[0]) registeredFormats.push(desc.colorFormats[0]);
          return ok(nextShaderId++);
        },
        destroyShaderProgram: (id: number) => void destroyedShaders.push(id),
      },
      beginFrame: (frameId: number, w: number, h: number) => {
        beginFrames.push([frameId, w, h]);
        return ok(makeRecorder());
      },
      submitFrame: () => {
        ops.push('submitFrame');
        return ok(undefined);
      },
    };

    const syncPromotedCanvases = vi.fn(() => [
      {
        texId: 22,
        x: 0,
        y: 0,
        width: 128,
        height: 128,
        borderRadius: 4,
        viewportRect: [0, 0, 0.2, 0.2] as const,
      },
    ]);
    const paintIntoKernel = vi.fn(() => true);

    const overlay = createBlitzUiOverlayController({
      kernel: kernel as never,
      blitzUi: { syncPromotedCanvases, paintIntoKernel } as never,
      width: 640,
      height: 360,
      surfaceWidth: 1280,
      surfaceHeight: 720,
      backdropSupported: true,
    });

    // First present succeeds using physical swapchain size (1280x720) and live surfaceFormat
    expect(overlay.presentUiOnly(100)).toBe(true);
    expect(overlay.uiOnlyPresentedFrames).toBe(1);
    expect(registeredFormats).toEqual(['bgra8unorm', 'bgra8unorm']);
    expect(beginFrames).toEqual([[1, 1280, 720]]);
    expect(ops).toEqual([
      'beginPass:clear:surface=true',
      'drawFullscreen:101',
      'endPass',
      'rasterNativeUi',
      'beginPass:load:surface=true',
      'drawFullscreen:100',
      'endPass',
      'submitFrame',
    ]);

    // Within 16ms throttle window -> skipped unless force=true
    expect(overlay.presentUiOnly(108)).toBe(false);
    expect(overlay.uiOnlyPresentedFrames).toBe(1);

    // Resize updates subsequent swapchain present dimensions; force=true bypasses throttle
    overlay.resize(1920, 1080);
    expect(overlay.presentUiOnly(110, true)).toBe(true);
    expect(overlay.uiOnlyPresentedFrames).toBe(2);
    expect(beginFrames[1]).toEqual([2, 1920, 1080]);

    overlay.dispose();
    expect(destroyedShaders).toEqual([101, 100]);
    expect(destroyedSamplers).toEqual([50]);
    expect(destroyedDynTex).toEqual([10]);
  });

  it('pumps desktop window events for resize, minimize, close, focus, visibility, and keyboard/pointer routing', () => {
    const win = new EventTarget();
    const receivedEvents: string[] = [];
    const receivedKeyCodes: string[] = [];
    win.addEventListener('resize', () => receivedEvents.push('resize'));
    win.addEventListener('beforeunload', () => receivedEvents.push('beforeunload'));
    win.addEventListener('blur', () => receivedEvents.push('blur'));
    win.addEventListener('focus', () => receivedEvents.push('focus'));
    win.addEventListener('keydown', (e) => {
      receivedKeyCodes.push((e as Event & { code?: string }).code ?? '');
    });

    const viewport = {
      pixelWidth: 1280,
      pixelHeight: 720,
      logicalWidth: 1280,
      logicalHeight: 720,
      pixelRatio: 1,
    };
    const safeArea = { top: 0, right: 0, bottom: 0, left: 0 };
    const blitzResize = vi.fn();
    const overlayResize = vi.fn();
    const mainCanvasResize = vi.fn();
    const onVisibility = vi.fn();
    const onMinimized = vi.fn();
    const onClose = vi.fn();
    const syncFullscreen = vi.fn();
    let focusedTextVal: unknown = null;
    const keyInputSpy = vi.fn(() => true);
    const pointerInputSpy = vi.fn(() => true);
    const pointerLockRoute = vi.fn(() => true);

    let queuedEvents: unknown[] = [
      { kind: 'resized', width: 2560, height: 1440 },
      { kind: 'pointer-down', x: 400, y: 200, button: 0, pointerId: 1 },
      { kind: 'key-down', code: 'KeyW', key: 'w' },
      { kind: 'focus', focused: false },
      { kind: 'visibility', visible: false },
      { kind: 'close-requested' },
    ];
    let windowFacts = {
      width: 2560,
      height: 1440,
      scaleFactor: 2,
      fullscreen: false,
      visible: true,
    };

    const res = pollAndRouteNativeWindowEvents({
      kernel: {
        pollWindowEvents: () => ok(queuedEvents as never),
        getWindowFacts: () => ok(windowFacts as never),
      },
      blitzUi: {
        resize: blitzResize,
        setSafeAreaInsets: vi.fn(),
        input: {
          focusedText: () => focusedTextVal,
          key: keyInputSpy,
          pointer: pointerInputSpy,
          wheel: vi.fn(),
          text: vi.fn(),
          focus: vi.fn(),
        } as never,
      },
      overlay: { resize: overlayResize },
      window: win,
      viewport,
      safeArea,
      mobile: false,
      requestedWidth: 1280,
      requestedHeight: 720,
      pointerLock: { route: pointerLockRoute } as never,
      syncFullscreen,
      onMainCanvasResize: mainCanvasResize,
      onVisibilityChange: onVisibility,
      onMinimizedChange: onMinimized,
      onCloseRequested: onClose,
    });

    expect(res).toEqual({ closed: true, eventCount: 6 });
    expect(syncFullscreen).toHaveBeenCalledTimes(1);
    expect(viewport).toEqual({
      pixelWidth: 2560,
      pixelHeight: 1440,
      logicalWidth: 1280,
      logicalHeight: 720,
      pixelRatio: 2,
    });
    expect(blitzResize).toHaveBeenCalledWith(2560, 1440, 2);
    expect(overlayResize).toHaveBeenCalledWith(2560, 1440);
    expect(mainCanvasResize).toHaveBeenCalledWith(2560, 1440);
    expect(pointerLockRoute).toHaveBeenCalledTimes(6);
    expect(onVisibility).toHaveBeenCalledWith(false);
    expect(onMinimized).toHaveBeenCalledWith(false);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(receivedEvents).toEqual(['resize', 'blur', 'beforeunload']);
    expect(receivedKeyCodes).toEqual(['KeyW']);

    // Minimized window (0x0 on Windows) must not overwrite viewport or resize Blitz UI,
    // and focused text editing suppresses global window keydown dispatch.
    focusedTextVal = { tagName: 'INPUT' };
    queuedEvents = [
      { kind: 'resized', width: 0, height: 0 },
      { kind: 'key-down', code: 'KeyA', key: 'a' },
    ];
    windowFacts = { width: 0, height: 0, scaleFactor: 2, fullscreen: false, visible: false };
    blitzResize.mockClear();
    onMinimized.mockClear();

    const minRes = pollAndRouteNativeWindowEvents({
      kernel: {
        pollWindowEvents: () => ok(queuedEvents as never),
        getWindowFacts: () => ok(windowFacts as never),
      },
      blitzUi: {
        resize: blitzResize,
        setSafeAreaInsets: vi.fn(),
        input: {
          focusedText: () => focusedTextVal,
          key: keyInputSpy,
          pointer: pointerInputSpy,
          wheel: vi.fn(),
          text: vi.fn(),
          focus: vi.fn(),
        } as never,
      },
      overlay: { resize: overlayResize },
      window: win,
      viewport,
      safeArea,
      mobile: false,
      requestedWidth: 1280,
      requestedHeight: 720,
      onMinimizedChange: onMinimized,
    });

    expect(minRes).toEqual({ closed: false, eventCount: 2 });
    expect(onMinimized).toHaveBeenCalledWith(true);
    expect(blitzResize).not.toHaveBeenCalled();
    expect(viewport.pixelWidth).toBe(2560);
    expect(receivedKeyCodes).toEqual(['KeyW']);

    // Steady-state mobile redraw ticks skip redundant getWindowFacts() JSON polling;
    // visibility/resized transitions still sync viewport & safeArea.
    const mobileFactsSpy = vi.fn(() =>
      ok({
        width: 2772,
        height: 1272,
        scaleFactor: 3.5,
        fullscreen: true,
        visible: true,
        safeAreaLeft: 42,
      } as never),
    );
    const mobileSafeAreaSpy = vi.fn();
    const mobileViewport = {
      pixelWidth: 2772,
      pixelHeight: 1272,
      logicalWidth: 2772 / 3.5,
      logicalHeight: 1272 / 3.5,
      pixelRatio: 3.5,
    };
    const mobileSafeArea = { top: 0, right: 0, bottom: 0, left: 0 };
    pollAndRouteNativeWindowEvents({
      kernel: {
        pollWindowEvents: () => ok([{ kind: 'redraw' }] as never),
        getWindowFacts: mobileFactsSpy,
      },
      blitzUi: {
        resize: vi.fn(),
        setSafeAreaInsets: mobileSafeAreaSpy,
        input: {
          focusedText: () => null,
          key: vi.fn(),
          pointer: vi.fn(),
          wheel: vi.fn(),
          text: vi.fn(),
          focus: vi.fn(),
        } as never,
      },
      window: new EventTarget(),
      viewport: mobileViewport,
      safeArea: mobileSafeArea,
      mobile: true,
      requestedWidth: 2772,
      requestedHeight: 1272,
    });
    expect(mobileFactsSpy).not.toHaveBeenCalled();

    pollAndRouteNativeWindowEvents({
      kernel: {
        pollWindowEvents: () => ok([{ kind: 'visibility', visible: true }] as never),
        getWindowFacts: mobileFactsSpy,
      },
      blitzUi: {
        resize: vi.fn(),
        setSafeAreaInsets: mobileSafeAreaSpy,
        input: {
          focusedText: () => null,
          key: vi.fn(),
          pointer: vi.fn(),
          wheel: vi.fn(),
          text: vi.fn(),
          focus: vi.fn(),
        } as never,
      },
      window: new EventTarget(),
      viewport: mobileViewport,
      safeArea: mobileSafeArea,
      mobile: true,
      requestedWidth: 2772,
      requestedHeight: 1272,
    });
    expect(mobileFactsSpy).toHaveBeenCalledTimes(1);
    expect(mobileSafeAreaSpy).toHaveBeenCalledWith({ top: 0, right: 0, bottom: 0, left: 42 });
  });

  it('exposes live pointerLockElement, fullscreenElement, and visibilityState on createNativeDocumentProxy', async () => {
    const fakeCanvas = { id: 'game' } as unknown as Element;
    const fakeRoot = { tagName: 'HTML' } as unknown as Element;
    let locked = false;
    let fullscreen = false;
    let hidden = false;
    const exitPointerLock = vi.fn(() => {
      locked = false;
    });
    const exitFullscreen = vi.fn(async () => {
      fullscreen = false;
    });

    const fakeBlitzDoc = Object.assign(new EventTarget(), {
      createElement: (tag: string) => ({ tagName: tag.toUpperCase() }),
      createElementNS: (_ns: string, tag: string) => ({ tagName: tag.toUpperCase() }),
      documentElement: fakeRoot,
    });
    const doc = createNativeDocumentProxy({
      blitzUi: { document: fakeBlitzDoc } as never,
      origin: 'https://forgeax.local/',
      gpuCapsProbe: {},
      getImageCtor: () => null,
      getPointerLockElement: () => (locked ? fakeCanvas : null),
      exitPointerLock,
      getFullscreenElement: () => (fullscreen ? fakeRoot : null),
      fullscreenEnabled: true,
      exitFullscreen,
      getHidden: () => hidden,
    });

    expect(doc.pointerLockElement).toBeNull();
    expect(doc.fullscreenElement).toBeNull();
    expect(doc.fullscreenEnabled).toBe(true);
    expect(doc.hidden).toBe(false);
    expect(doc.visibilityState).toBe('visible');
    expect(doc.hasFocus()).toBe(true);

    locked = true;
    fullscreen = true;
    hidden = true;
    expect(doc.pointerLockElement).toBe(fakeCanvas);
    expect(doc.fullscreenElement).toBe(fakeRoot);
    expect(doc.hidden).toBe(true);
    expect(doc.visibilityState).toBe('hidden');
    expect(doc.hasFocus()).toBe(false);

    doc.exitPointerLock();
    await doc.exitFullscreen();
    expect(exitPointerLock).toHaveBeenCalledTimes(1);
    expect(exitFullscreen).toHaveBeenCalledTimes(1);
    expect(doc.pointerLockElement).toBeNull();
    expect(doc.fullscreenElement).toBeNull();
  });
});

describe('@forgeax/engine-platform-native/vite plugins', () => {
  it('enforces zero node:* imports, stubs zero-WASM modules, and lowers non-ICU Unicode regexes', () => {
    const zeroNode = createNativeV8ZeroNodePlugin({ engineRoot: '/tmp/fake-engine' });
    const ctx = {
      error(msg: string): never {
        throw new Error(msg);
      },
      emitFile: () => 'id',
    };
    expect(() => zeroNode.resolveId?.call(ctx, 'node:fs', 'a.ts')).toThrow(/Forbidden node:\*/);
    for (const stub of DEFAULT_ZERO_WASM_STUBS) {
      const id = zeroNode.resolveId?.call(ctx, stub, 'a.ts');
      expect(id).toBe(`\0zero-wasm-stub:${stub}`);
      expect(zeroNode.load?.(id ?? '')).toContain('WASM fallback disabled');
    }

    const regexPlugin = createNativeV8UnicodeRegexPlugin();
    const lowered = regexPlugin.transform?.(
      'const re = /\\p{Script=Han}|\\p{L}|\\p{Cc}|\\p{Cf}/gu;',
      'src/app.ts',
    );
    expect(lowered?.code).toContain('[\\u4e00-\\u9fff]');
    expect(lowered?.code).not.toContain('\\p{');
    expect(regexPlugin.transform?.('body { color: red; }', 'src/app.css')).toBeNull();

    const workerPlugins = createNativeV8WorkerPlugins({ engineRoot: '/tmp/fake-engine' });
    expect(workerPlugins).toHaveLength(2);

    const defaults = createNativeV8BuildDefaults({
      outDir: '/tmp/out',
      input: '/tmp/entry.ts',
    });
    expect(defaults.reportCompressedSize).toBe(false);
    expect(defaults.cssCodeSplit).toBe(false);
  });

  it('caps mobile Blitz UI raster DPR at 2x while preserving logical CSS layout and desktop native DPR', () => {
    // High-DPI Android phone (e.g. 2772x1272 @ 3.5x -> logical 792x363.4)
    const androidUi = resolveBlitzUiRasterSize(
      {
        pixelWidth: 2772,
        pixelHeight: 1272,
        logicalWidth: 2772 / 3.5,
        logicalHeight: 1272 / 3.5,
        pixelRatio: 3.5,
      },
      true,
    );
    expect(androidUi.pixelRatio).toBe(2);
    expect(androidUi.width).toBe(1584);
    expect(androidUi.height).toBe(727);

    // Desktop HiDPI stays at native pixel resolution
    const desktopUi = resolveBlitzUiRasterSize(
      {
        pixelWidth: 2560,
        pixelHeight: 1440,
        logicalWidth: 1280,
        logicalHeight: 720,
        pixelRatio: 2,
      },
      false,
    );
    expect(desktopUi).toEqual({ width: 2560, height: 1440, pixelRatio: 2 });
  });

  it('normalizes same-origin static VFS URLs and rejects traversal or cross-origin paths', () => {
    const origin = 'https://app.local';
    expect(
      resolveSameOriginVfsAssetPath('https://app.local/maps/map_flat.png?h=35fa96dfa1', origin),
    ).toBe('maps/map_flat.png');
    expect(resolveSameOriginVfsAssetPath('/maps/sub%20dir/icon.png#v2', origin)).toBe(
      'maps/sub dir/icon.png',
    );
    expect(resolveSameOriginVfsAssetPath('maps/./map_flat.png?a=1', origin)).toBe(
      'maps/map_flat.png',
    );
    // Reject traversal attempts (raw, collapsed, percent-encoded, backslashes, NUL) & cross-origin
    expect(resolveSameOriginVfsAssetPath('https://app.local/../secret.png', origin)).toBeNull();
    expect(
      resolveSameOriginVfsAssetPath('https://app.local/a/../../secret.png', origin),
    ).toBeNull();
    expect(resolveSameOriginVfsAssetPath('https://app.local/%2e%2e/secret.png', origin)).toBeNull();
    expect(resolveSameOriginVfsAssetPath('https://app.local/maps\\map.png', origin)).toBeNull();
    expect(resolveSameOriginVfsAssetPath('https://app.local/maps/a%00b.png', origin)).toBeNull();
    expect(
      resolveSameOriginVfsAssetPath('https://evil.example/maps/map_flat.png', origin),
    ).toBeNull();
  });

  it('falls back to static VFS assets when Blitz UI uiBundle.read misses (preserving CSS sanitization and traversal protection)', async () => {
    const origin = 'https://app.local';
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const vfsMap = new Map<string, Uint8Array>([
      ['maps/map_flat.png', pngBytes],
      ['styles/extra.css', new TextEncoder().encode('.card { color: red; }')],
    ]);
    const bundleBytes = new Uint8Array([1, 2, 3]);
    const uiBundleRead = vi.fn(async (url: string) => {
      if (new URL(url, origin).href === 'https://app.local/assets/bundled.png') {
        return bundleBytes;
      }
      throw new Error(`not in native-ui bundle: ${url}`);
    });
    const tryReadVfsAsset = vi.fn((rel: string) => vfsMap.get(rel) ?? null);

    const read = createBlitzUiResourceReader({
      origin,
      stylesheetUrl: 'https://app.local/assets/app.css',
      uiBundle: { read: uiBundleRead },
      tryReadVfsAsset,
      decoder: new TextDecoder(),
    });

    // 1. Bundle hit stays on uiBundle without touching VFS fallback
    expect(await read('/assets/bundled.png')).toBe(bundleBytes);
    expect(tryReadVfsAsset).not.toHaveBeenCalled();

    // 2. Bundle miss with cache-busting query string falls back to VFS
    expect(await read('https://app.local/maps/map_flat.png?h=35fa96dfa1')).toBe(pngBytes);
    expect(tryReadVfsAsset).toHaveBeenCalledWith('maps/map_flat.png');

    // 3. Static CSS from VFS fallback still runs through sanitizeCssForBlitz
    const cssOut = await read('/styles/extra.css?v=2');
    expect(new TextDecoder().decode(cssOut)).toContain('color: red');

    // 4. Traversal and cross-origin URLs never hit tryReadVfsAsset and rethrow the bundle error
    tryReadVfsAsset.mockClear();
    await expect(read('https://app.local/%2e%2e/maps/map_flat.png')).rejects.toThrow(
      'not in native-ui bundle',
    );
    await expect(read('https://evil.example/maps/map_flat.png')).rejects.toThrow(
      'not in native-ui bundle',
    );
    expect(tryReadVfsAsset).not.toHaveBeenCalled();

    // 5. Missing from both bundle and VFS rethrows the bundle error
    await expect(read('https://app.local/maps/missing.png')).rejects.toThrow(
      'not in native-ui bundle',
    );
  });

  it('never clears active 3D swapchain via presentUiOnly on 400ms+ stutters and stamps last3dPresentMs post-drainRaf', () => {
    let fakeNowMs = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNowMs);
    try {
      let keepaliveCb: (() => void) | undefined;
      const clearedIntervals: unknown[] = [];
      let presentedFrames = 0;
      const presentUiOnly = vi.fn(() => true);
      const pollWindowEvents = vi.fn(() => ok([]));
      let render3dOnDrain = false;
      let drainDurationMs = 0;

      const loop = createNativeWindowLoop({
        cfg: {
          headless: false,
          enableUi: true,
          mobile: false,
          requestedWidth: 1280,
          requestedHeight: 720,
        } as never,
        options: {},
        kernel: {
          pollWindowEvents,
          getWindowFacts: () =>
            ok({ width: 1280, height: 720, scaleFactor: 1, fullscreen: false, visible: true }),
        } as never,
        blitzUi: {
          resize: vi.fn(),
          setSafeAreaInsets: vi.fn(),
          input: {
            focusedText: () => null,
            key: vi.fn(),
            pointer: vi.fn(),
            wheel: vi.fn(),
            text: vi.fn(),
            focus: vi.fn(),
          },
        } as never,
        overlay: {
          get presentedFrames() {
            return presentedFrames;
          },
          beginTick: vi.fn(),
          tick: vi.fn(),
          resize: vi.fn(),
          presentUiOnly,
        } as never,
        winShim: {
          window: new EventTarget() as never,
          drainRaf: () => {
            fakeNowMs += drainDurationMs;
            if (render3dOnDrain) presentedFrames++;
            return 1;
          },
        } as never,
        docProxy: new EventTarget() as never,
        viewport: {
          pixelWidth: 1280,
          pixelHeight: 720,
          logicalWidth: 1280,
          logicalHeight: 720,
          pixelRatio: 1,
        },
        safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
        controls: {
          pointerLock: null,
          rootEl: null as never,
          setMainCanvasSize: vi.fn(),
          isFullscreenEnabled: () => false,
          isFullscreen: () => false,
          exitFullscreen: () => Promise.resolve(),
          syncFullscreen: () => {},
        },
        bootCloseRequested: false,
        setDocHidden: vi.fn(),
        isDocHidden: () => false,
        hostSetInterval: ((cb: () => void) => {
          keepaliveCb = cb;
          return 77 as unknown as ReturnType<typeof setInterval>;
        }) as unknown as typeof globalThis.setInterval,
        hostClearInterval: ((id: unknown) => {
          clearedIntervals.push(id);
        }) as unknown as typeof globalThis.clearInterval,
      });

      // 1. Before any 3D frame presents (`presentedFrames === 0`), boot/menu UI-only presents work.
      loop.tickFrame(fakeNowMs);
      expect(presentUiOnly).toHaveBeenCalledTimes(1);
      fakeNowMs += 60;
      keepaliveCb?.();
      expect(presentUiOnly).toHaveBeenCalledTimes(2);

      // 2. First 3D frame takes 400ms inside drainRaf -> last3dPresentMs MUST reflect post-drainRaf time.
      presentUiOnly.mockClear();
      pollWindowEvents.mockClear();
      render3dOnDrain = true;
      drainDurationMs = 400;
      const frameStartMs = fakeNowMs;
      loop.tickFrame(frameStartMs);
      expect(presentedFrames).toBe(1);
      expect(loop.last3dPresentMs).toBe(frameStartMs + 400);
      expect(presentUiOnly).toHaveBeenCalledTimes(0);

      // 3. Even if keepalive fires 450ms later AND subsequent ticks skip 3D for 1000ms+,
      // active 3D gameplay MUST NEVER clear the swapchain to black via presentUiOnly (0 calls),
      // while OS window events keep pumping cleanly.
      render3dOnDrain = false;
      drainDurationMs = 0;
      fakeNowMs += 450;
      keepaliveCb?.();
      expect(pollWindowEvents).toHaveBeenCalled();
      expect(presentUiOnly).toHaveBeenCalledTimes(0);

      fakeNowMs += 600;
      loop.tickFrame(fakeNowMs);
      fakeNowMs += 500;
      keepaliveCb?.();
      expect(presentUiOnly).toHaveBeenCalledTimes(0);

      // 4. Explicit `setUiOnlyMode(true)` allows intentional pure-UI screens after 3D,
      // and automatically clears back to `false` as soon as a 3D frame resumes.
      loop.setUiOnlyMode(true);
      expect(loop.uiOnlyMode).toBe(true);
      fakeNowMs += 60;
      loop.tickFrame(fakeNowMs);
      expect(presentUiOnly).toHaveBeenCalledTimes(1);

      render3dOnDrain = true;
      fakeNowMs += 16;
      loop.tickFrame(fakeNowMs);
      expect(loop.uiOnlyMode).toBe(false);
      expect(presentUiOnly).toHaveBeenCalledTimes(1);

      loop.stop();
      expect(clearedIntervals).toEqual([77]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('delegates document.elementFromPoint and activeElement to Blitz UI, forwards dblclick, and evaluates responsive matchMedia', () => {
    const fakeHit = { tagName: 'BUTTON', id: 'slot-1' } as unknown as Element;
    const fakeFocused = { tagName: 'INPUT', id: 'chat-input' } as unknown as Element;
    const elementFromPoint = vi.fn((x: number, y: number) =>
      x === 12 && y === 34 ? fakeHit : null,
    );
    const blitzDoc = Object.assign(new EventTarget(), {
      activeElement: fakeFocused,
      createElement: () => ({}),
      createElementNS: () => ({}),
    });

    const docProxy = createNativeDocumentProxy({
      blitzUi: {
        document: blitzDoc as unknown as Document,
        loadResources: async () => {},
        elementFromPoint,
      },
      origin: 'https://app.local/',
      gpuCapsProbe: {},
      getImageCtor: () => null,
    });

    expect(docProxy.elementFromPoint(12, 34)).toBe(fakeHit);
    expect(docProxy.elementFromPoint(0, 0)).toBeNull();
    expect(elementFromPoint).toHaveBeenCalledWith(12, 34);
    expect(docProxy.activeElement).toBe(fakeFocused);
    expect(DOM_WINDOW_FORWARDED_EVENTS.has('dblclick')).toBe(true);

    const target: Record<string, unknown> = {};
    const viewport = {
      pixelWidth: 2400,
      pixelHeight: 1080,
      logicalWidth: 873,
      logicalHeight: 393,
      pixelRatio: 2.75,
    };
    const onClose = vi.fn();
    const shim = createNativeWindowShim({
      target,
      spi: { platform: 'android', arch: 'arm64' },
      documentProxy: docProxy,
      blitzDocument: blitzDoc,
      getComputedStyle: () => ({ getPropertyValue: () => '' }),
      viewport,
      initialUrl: 'https://app.local/index.html',
      mobile: true,
      localStorage: {},
      fetchFn: () => Promise.resolve(new Response()),
      createImageBitmapFn: () => Promise.resolve(null),
      imageBitmapCtor: NativeImageBitmap,
      imageCtor: class {},
      onClose,
    });

    (shim.window.close as () => void)();
    (target.close as () => void)();
    expect(onClose).toHaveBeenCalledTimes(2);

    const mm = shim.window.matchMedia as (q: string) => { matches: boolean };
    expect(mm('(pointer: coarse)').matches).toBe(true);
    expect(mm('(any-pointer: coarse)').matches).toBe(true);
    expect(mm('(hover: none)').matches).toBe(true);
    expect(mm('(pointer: fine)').matches).toBe(false);
    expect(mm('(max-height: 460px)').matches).toBe(true);
    expect(mm('(min-height: 500px)').matches).toBe(false);
    expect(mm('(orientation: landscape)').matches).toBe(true);
    expect(mm('(orientation: portrait)').matches).toBe(false);
    expect(mm('screen and (min-width: 800px) and (max-height: 460px)').matches).toBe(true);
    expect(mm('(prefers-reduced-motion: no-preference)').matches).toBe(true);

    let dblReceived = false;
    shim.window.addEventListener('dblclick', () => {
      dblReceived = true;
    });
    blitzDoc.dispatchEvent(new Event('dblclick'));
    expect(dblReceived).toBe(true);
  });
  it('routes vello_gpu L2-B/L3 compositor with 1x1 sentinel texture, skips bottom canvas & fullscreen composite, and honors Oracle fallback', () => {
    const createdDims: Array<[number, number]> = [];
    let nextTexId = 50;
    let compositorActive = true;
    const kernel = {
      rawNativeHandle: 99n,
      assets: {
        createDynamicTexture: (desc: { width: number; height: number }) => {
          createdDims.push([desc.width, desc.height]);
          return ok(nextTexId++);
        },
        destroyDynamicTexture: vi.fn(),
        createSampler: () => ok(1),
        createShaderProgram: () => ok(200),
      },
      beginFrame: () =>
        ok({
          writeUniform: () => ({ offset: 0, length: 32 }),
          beginBindingSet: () => {
            const b = {
              bindDynamicTexture: () => b,
              bindSampler: () => b,
              bindUniformSlice: () => b,
              finish: () => 1,
            };
            return b;
          },
          beginRenderPass: vi.fn(),
          drawFullscreen: vi.fn(),
          endRenderPass: vi.fn(),
          rasterNativeUi: vi.fn(),
        }),
      submitFrame: () => ok(undefined),
    };
    const syncPromotedCanvases = vi.fn(() => [
      {
        texId: 61,
        x: 10,
        y: 20,
        width: 128,
        height: 128,
        borderRadius: 0,
        viewportRect: [0, 0, 0.1, 0.1] as const,
        compositedInNativeUi: true,
      },
    ]);
    const paintIntoKernel = vi.fn(() => true);
    const overlay = createBlitzUiOverlayController({
      kernel: kernel as never,
      blitzUi: {
        paintBackend: () => 'vello_gpu',
        isCompositorActive: () => compositorActive,
        syncPromotedCanvases,
        paintIntoKernel,
      } as never,
      width: 2560,
      height: 1440,
      backdropSupported: false,
    });

    // 1x1 sentinel UI dynamic texture allocated instead of 2560x1440 (saves 14.75 MiB VRAM!).
    expect(createdDims[0]).toEqual([1, 1]);

    const passWhens = new Map<string, () => boolean>();
    let nativeUiPassRegistered = false;
    const builderStub = {
      addRasterPass: (name: string, desc: { when?: () => boolean }) => {
        if (desc.when) passWhens.set(name, desc.when);
        return ok(undefined);
      },
      importTexture: () => ok(1),
      addNativeUiPass: () => {
        nativeUiPassRegistered = true;
        return ok(undefined);
      },
    };
    overlay.feature.install(builderStub as never, { outputTarget: 0 } as never);
    // Even with backdropSupported=false, vello_gpu registers addNativeUiPass directly onto target.
    expect(nativeUiPassRegistered).toBe(true);

    overlay.beginTick(16.67);
    // Bottom promoted-canvases pass is skipped because compositedInNativeUi === true!
    expect(passWhens.get('forgeax-blitz-promoted-canvases')?.()).toBe(false);
    // Trailing fullscreen ui-composite pass is skipped while still counting presentedFrames!
    expect(passWhens.get('forgeax-blitz-ui-composite')?.()).toBe(false);
    expect(overlay.presentedFrames).toBe(1);

    // When Golden Oracle disables L2-B/L3 compositor, trailing fullscreen composite re-enables automatically.
    compositorActive = false;
    expect(passWhens.get('forgeax-blitz-ui-composite')?.()).toBe(true);
    overlay.dispose();
  });
});
