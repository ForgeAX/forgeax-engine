// Standard Web/DOM global shims for Zero-Node V8 Host + Blitz UI runtimes.
import {
  type BlitzUi,
  UiComment,
  UiElement,
  UiNode,
  UiNodeFilter,
  UiShadowRoot,
  UiStyleSheet,
} from '@forgeax/engine-ui-blitz';
import { installNativeDomEventConstructors } from './dom-events.js';
import { sanitizeCssForBlitz } from './utils.js';
import { NativeCSS, patchAbortSignalStatics } from './web-globals.js';

export interface NativeDOMRectInit {
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
}

export class NativeDOMRectReadOnly {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;

  constructor(x = 0, y = 0, width = 0, height = 0) {
    this.x = Number(x);
    this.y = Number(y);
    this.width = Number(width);
    this.height = Number(height);
  }

  get top(): number {
    return Math.min(this.y, this.y + this.height);
  }
  get right(): number {
    return Math.max(this.x, this.x + this.width);
  }
  get bottom(): number {
    return Math.max(this.y, this.y + this.height);
  }
  get left(): number {
    return Math.min(this.x, this.x + this.width);
  }

  toJSON(): Record<string, number> {
    return {
      x: this.x,
      y: this.y,
      width: this.width,
      height: this.height,
      top: this.top,
      right: this.right,
      bottom: this.bottom,
      left: this.left,
    };
  }

  static fromRect(other?: NativeDOMRectInit): NativeDOMRectReadOnly {
    return new NativeDOMRectReadOnly(
      other?.x ?? 0,
      other?.y ?? 0,
      other?.width ?? 0,
      other?.height ?? 0,
    );
  }
}

export class NativeDOMRect extends NativeDOMRectReadOnly {
  declare x: number;
  declare y: number;
  declare width: number;
  declare height: number;

  static override fromRect(other?: NativeDOMRectInit): NativeDOMRect {
    return new NativeDOMRect(other?.x ?? 0, other?.y ?? 0, other?.width ?? 0, other?.height ?? 0);
  }
}

export class NativeDOMException extends Error {
  constructor(message = '', name = 'Error') {
    super(message);
    this.name = name;
  }
}

export class NativeImageData {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;

  constructor(a: Uint8ClampedArray | number, b: number, c?: number) {
    if (a instanceof Uint8ClampedArray) {
      this.data = a;
      this.width = b | 0;
      this.height = (c ?? Math.floor(a.length / (4 * Math.max(1, b)))) | 0;
    } else {
      this.width = a | 0;
      this.height = b | 0;
      this.data = new Uint8ClampedArray(this.width * this.height * 4);
    }
  }
}

export class NativeCSSStyleSheet extends UiStyleSheet {
  override replaceSync(text: string): void {
    super.replaceSync(sanitizeCssForBlitz(String(text)));
  }

  async replace(text: string): Promise<this> {
    this.replaceSync(text);
    return this;
  }
}

export class NativeHTMLProgressElement {
  static [Symbol.hasInstance](instance: unknown): boolean {
    return instance instanceof UiElement && instance.localName === 'progress';
  }

  get value(): number {
    const el = this as unknown as { getAttribute?: (k: string) => string | null };
    const raw = el.getAttribute?.('value');
    const n = raw == null || raw === '' ? 0 : Number(raw);
    return Number.isFinite(n) ? Math.max(0, n) : 0;
  }

  set value(v: number) {
    const el = this as unknown as { setAttribute?: (k: string, val: string) => void };
    const n = Number(v);
    el.setAttribute?.('value', String(Number.isFinite(n) ? Math.max(0, n) : 0));
  }

  get max(): number {
    const el = this as unknown as { getAttribute?: (k: string) => string | null };
    const raw = el.getAttribute?.('max');
    const n = raw == null || raw === '' ? 1 : Number(raw);
    return Number.isFinite(n) && n > 0 ? n : 1;
  }

  set max(v: number) {
    const el = this as unknown as { setAttribute?: (k: string, val: string) => void };
    const n = Number(v);
    el.setAttribute?.('max', String(Number.isFinite(n) && n > 0 ? n : 1));
  }
}

export class FallbackNumberFormat {
  private readonly locale: string;
  private readonly useGrouping: boolean;

  constructor(locale = 'en-US', options?: { readonly useGrouping?: boolean }) {
    this.locale = String(locale || 'en-US');
    this.useGrouping = options?.useGrouping !== false;
  }

  format(value: number): string {
    const n = Number(value);
    if (!Number.isFinite(n)) return String(n);
    const sign = n < 0 ? '-' : '';
    const [intPart = '0', fracPart] = Math.abs(n).toString().split('.');
    const grouped = this.useGrouping ? intPart.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : intPart;
    return fracPart !== undefined ? `${sign}${grouped}.${fracPart}` : `${sign}${grouped}`;
  }

  resolvedOptions(): { locale: string; useGrouping: boolean } {
    return { locale: this.locale, useGrouping: this.useGrouping };
  }
}

class NoopObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): never[] {
    return [];
  }
}

class NoopBroadcastChannel {
  onmessage: ((ev: unknown) => void) | null = null;
  constructor(public readonly name: string) {}
  postMessage(): void {}
  close(): void {}
  addEventListener(): void {}
  removeEventListener(): void {}
}

function makeTagClass(tag: string) {
  function NativeTagElement(): void {}
  Object.defineProperty(NativeTagElement, Symbol.hasInstance, {
    value: (instance: unknown): boolean =>
      instance instanceof UiElement && instance.localName === tag,
  });
  return NativeTagElement;
}

export function installUiElementAnimatePolyfill(): void {
  const proto = UiElement.prototype as { animate?: unknown };
  if (typeof proto.animate === 'function') return;
  proto.animate = (
    _keyframes?: unknown,
    options?: number | { readonly duration?: number; readonly delay?: number },
  ) => {
    let onfinish: (() => void) | null = null;
    let cancelled = false;
    const dur =
      typeof options === 'number'
        ? Math.max(0, options)
        : Math.max(0, Number(options?.duration ?? 0)) + Math.max(0, Number(options?.delay ?? 0));
    let resolveFinished: (() => void) | null = null;
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });
    const timer = setTimeout(
      () => {
        if (cancelled) return;
        cancelled = true;
        resolveFinished?.();
        onfinish?.();
      },
      Math.min(dur, 50),
    );
    return {
      get onfinish() {
        return onfinish;
      },
      set onfinish(fn: (() => void) | null) {
        onfinish = typeof fn === 'function' ? fn : null;
      },
      finished,
      play() {},
      pause() {},
      finish() {
        if (cancelled) return;
        cancelled = true;
        clearTimeout(timer);
        resolveFinished?.();
        onfinish?.();
      },
      cancel() {
        if (cancelled) return;
        cancelled = true;
        clearTimeout(timer);
        resolveFinished?.();
      },
      addEventListener() {},
      removeEventListener() {},
    };
  };
}

export interface InstallWebDomShimsOptions {
  readonly target: Record<string, unknown>;
  readonly blitzUi?: Pick<BlitzUi, 'customElements' | 'ResizeObserver'>;
  readonly createElement?: (tag: string) => Record<string, unknown>;
  readonly attachGpuCapsProbe?: (el: Record<string, unknown>) => Record<string, unknown>;
  readonly getImageCtor?: () => (new (width?: number, height?: number) => unknown) | null;
}

function hasWorkingIntlNumberFormat(target: Record<string, unknown>): boolean {
  const intl = target.Intl as
    | { NumberFormat?: new () => { format: (n: number) => string } }
    | undefined;
  if (!intl || typeof intl.NumberFormat !== 'function') return false;
  try {
    new intl.NumberFormat().format(1000);
    return true;
  } catch {
    return false;
  }
}

export function installWebDomShims(options: InstallWebDomShimsOptions): void {
  const { target, blitzUi, createElement, attachGpuCapsProbe, getImageCtor } = options;

  installUiElementAnimatePolyfill();

  target.NodeFilter = UiNodeFilter;
  target.ShadowRoot = UiShadowRoot;
  target.Node = UiNode;
  target.Comment = UiComment;
  target.Element = UiElement;
  target.HTMLElement = UiElement;
  target.SVGElement = UiElement;
  target.HTMLCanvasElement = makeTagClass('canvas');
  target.HTMLInputElement = makeTagClass('input');
  target.HTMLSelectElement = makeTagClass('select');
  target.HTMLTextAreaElement = makeTagClass('textarea');
  target.HTMLButtonElement = makeTagClass('button');
  target.HTMLFormElement = makeTagClass('form');
  target.HTMLAnchorElement = makeTagClass('a');
  target.HTMLDivElement = makeTagClass('div');
  target.HTMLSpanElement = makeTagClass('span');
  target.HTMLIFrameElement = makeTagClass('iframe');
  target.HTMLDialogElement = makeTagClass('dialog');
  target.HTMLVideoElement = makeTagClass('video');
  target.HTMLAudioElement = makeTagClass('audio');
  target.SVGImageElement = makeTagClass('image');
  target.HTMLProgressElement = NativeHTMLProgressElement;
  function NativeHTMLImageElement(): void {}
  Object.defineProperty(NativeHTMLImageElement, Symbol.hasInstance, {
    value: (instance: unknown): boolean => {
      const imageCtor = getImageCtor?.() ?? null;
      return (
        (imageCtor !== null && instance instanceof imageCtor) ||
        (instance instanceof UiElement && instance.localName === 'img')
      );
    },
  });
  target.HTMLImageElement = NativeHTMLImageElement;

  if (createElement) {
    target.Option = function NativeOption(
      text = '',
      value?: string,
      _defaultSelected?: boolean,
      selected?: boolean,
    ) {
      const el = createElement('option') as Record<string, unknown> & {
        textContent: string;
        setAttribute: (k: string, v: string) => void;
      };
      el.textContent = String(text);
      el.setAttribute('value', value !== undefined ? String(value) : String(text));
      if (selected) el.setAttribute('selected', '');
      return el;
    };
    target.OffscreenCanvas = function NativeOffscreenCanvas(w = 256, h = 256) {
      const raw = createElement('canvas');
      const el = (attachGpuCapsProbe ? attachGpuCapsProbe(raw) : raw) as {
        width: number;
        height: number;
      };
      el.width = w;
      el.height = h;
      return el;
    };
  }

  if (!hasWorkingIntlNumberFormat(target)) {
    const existingIntl = (target.Intl as Record<string, unknown> | undefined) ?? {};
    target.Intl = { ...existingIntl, NumberFormat: FallbackNumberFormat };
  }

  if (typeof target.DOMRectReadOnly !== 'function') target.DOMRectReadOnly = NativeDOMRectReadOnly;
  if (typeof target.DOMRect !== 'function') target.DOMRect = NativeDOMRect;
  if (typeof target.DOMException !== 'function') target.DOMException = NativeDOMException;
  if (typeof target.CSS === 'undefined') target.CSS = NativeCSS;
  patchAbortSignalStatics(target);
  installNativeDomEventConstructors(target);

  target.ImageData = NativeImageData;
  target.CSSStyleSheet = NativeCSSStyleSheet;
  target.BroadcastChannel = NoopBroadcastChannel;
  target.MutationObserver = NoopObserver;
  target.IntersectionObserver = NoopObserver;
  if (typeof target.PerformanceObserver !== 'function') {
    target.PerformanceObserver = NoopObserver;
  }
  if (blitzUi) {
    target.customElements = blitzUi.customElements;
    target.ResizeObserver = blitzUi.ResizeObserver;
  } else if (typeof target.ResizeObserver !== 'function') {
    target.ResizeObserver = NoopObserver;
  }
}
