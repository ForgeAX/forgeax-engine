// Standard HTML5 CanvasRenderingContext2D facade backed by Rust `NativeCanvas2D` (`vello_cpu`).
// Eliminates external native canvas packages and PNG/base64 round-trips across all platforms.

export interface NativeCanvas2DHandle {
  readonly width: number;
  readonly height: number;
  revision(): number;
  resize(width: number, height: number): void;
  save(): void;
  restore(): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  resetTransform(): void;
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  scale(sx: number, sy: number): void;
  setGlobalAlpha(alpha: number): void;
  setGlobalCompositeOperation(op: string): void;
  setFillColor(css: string): void;
  setStrokeColor(css: string): void;
  setFillLinearGradient(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    offsets: number[],
    colors: string[],
  ): void;
  setStrokeLinearGradient(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    offsets: number[],
    colors: string[],
  ): void;
  setFillRadialGradient(
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number,
    offsets: number[],
    colors: string[],
  ): void;
  setStrokeRadialGradient(
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number,
    offsets: number[],
    colors: string[],
  ): void;
  setLineWidth(w: number): void;
  setLineCap(cap: string): void;
  setLineJoin(join: string): void;
  setMiterLimit(limit: number): void;
  setLineDash(dashes: number[]): void;
  setLineDashOffset(offset: number): void;
  setFont(font: string): void;
  setTextAlign(align: string): void;
  setTextBaseline(baseline: string): void;
  beginPath(): void;
  closePath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  bezierCurveTo(cp1x: number, cp1y: number, cp2x: number, cp2y: number, x: number, y: number): void;
  rect(x: number, y: number, w: number, h: number): void;
  roundRect(x: number, y: number, w: number, h: number, r: number): void;
  arc(cx: number, cy: number, radius: number, start: number, end: number, ccw: boolean): void;
  ellipse(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    rotation: number,
    start: number,
    end: number,
    ccw: boolean,
  ): void;
  arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void;
  clearRect(x: number, y: number, w: number, h: number): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  strokeRect(x: number, y: number, w: number, h: number): void;
  fill(evenOdd?: boolean): void;
  stroke(): void;
  clip(evenOdd?: boolean): void;
  drawImageCanvas(
    src: NativeCanvas2DHandle,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
  drawImageRgba(
    rgba: Uint8Array,
    imgW: number,
    imgH: number,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
  measureText(text: string): number;
  fillText(text: string, x: number, y: number, maxWidth?: number | null): void;
  strokeText(text: string, x: number, y: number, maxWidth?: number | null): void;
  getImageData(sx: number, sy: number, sw: number, sh: number): Uint8Array;
  putImageData(rgba: Uint8Array, w: number, h: number, dx: number, dy: number): void;
  uploadToKernel?(
    kernel: unknown,
    texId: number,
    revision: number,
    lastUploadedRev: number,
  ): number;
}

export interface NativeCanvas2DConstructor {
  new (width: number, height: number): NativeCanvas2DHandle;
}

export const NATIVE_CANVAS_HANDLE = Symbol('forgeaxNativeCanvas2D');

export class NativeCanvasGradient {
  readonly kind: 'linear' | 'radial';
  readonly x0: number;
  readonly y0: number;
  readonly r0: number;
  readonly x1: number;
  readonly y1: number;
  readonly r1: number;
  readonly offsets: number[] = [];
  readonly colors: string[] = [];

  constructor(
    kind: 'linear' | 'radial',
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number,
  ) {
    this.kind = kind;
    this.x0 = x0;
    this.y0 = y0;
    this.r0 = r0;
    this.x1 = x1;
    this.y1 = y1;
    this.r1 = r1;
  }

  addColorStop(offset: number, color: string): void {
    this.offsets.push(Number(offset));
    this.colors.push(String(color));
  }
}

export interface NativeImageData {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
}

interface SavedJsState {
  fillStyle: string | NativeCanvasGradient;
  strokeStyle: string | NativeCanvasGradient;
  lineWidth: number;
  lineCap: string;
  lineJoin: string;
  miterLimit: number;
  lineDash: number[];
  lineDashOffset: number;
  globalAlpha: number;
  globalCompositeOperation: string;
  font: string;
  textAlign: string;
  textBaseline: string;
  shadowBlur: number;
  shadowColor: string;
  shadowOffsetX: number;
  shadowOffsetY: number;
  imageSmoothingEnabled: boolean;
}

function applyPaintToNative(
  native: NativeCanvas2DHandle,
  isStroke: boolean,
  style: string | NativeCanvasGradient,
): void {
  if (typeof style === 'string') {
    if (isStroke) native.setStrokeColor(style);
    else native.setFillColor(style);
    return;
  }
  if (style instanceof NativeCanvasGradient) {
    if (style.kind === 'linear') {
      if (isStroke) {
        native.setStrokeLinearGradient(
          style.x0,
          style.y0,
          style.x1,
          style.y1,
          style.offsets,
          style.colors,
        );
      } else {
        native.setFillLinearGradient(
          style.x0,
          style.y0,
          style.x1,
          style.y1,
          style.offsets,
          style.colors,
        );
      }
    } else if (isStroke) {
      native.setStrokeRadialGradient(
        style.x0,
        style.y0,
        style.r0,
        style.x1,
        style.y1,
        style.r1,
        style.offsets,
        style.colors,
      );
    } else {
      native.setFillRadialGradient(
        style.x0,
        style.y0,
        style.r0,
        style.x1,
        style.y1,
        style.r1,
        style.offsets,
        style.colors,
      );
    }
  }
}

function resolveNativeHandle(source: unknown): NativeCanvas2DHandle | undefined {
  if (typeof source !== 'object' || source === null) return undefined;
  const direct = (source as Record<symbol, unknown>)[NATIVE_CANVAS_HANDLE];
  if (direct && typeof direct === 'object') return direct as NativeCanvas2DHandle;
  const ctxGetter = (source as { getContext?: (k: string) => unknown }).getContext;
  if (typeof ctxGetter === 'function') {
    const ctx = ctxGetter.call(source, '2d');
    if (ctx && typeof ctx === 'object') {
      const h = (ctx as Record<symbol, unknown>)[NATIVE_CANVAS_HANDLE];
      if (h && typeof h === 'object') return h as NativeCanvas2DHandle;
    }
  }
  return undefined;
}

export class NativeCanvasRenderingContext2D {
  readonly canvas: unknown;
  readonly [NATIVE_CANVAS_HANDLE]: NativeCanvas2DHandle;

  private stateFillStyle: string | NativeCanvasGradient = '#000000';
  private stateStrokeStyle: string | NativeCanvasGradient = '#000000';
  private stateLineWidth = 1;
  private stateLineCap = 'butt';
  private stateLineJoin = 'miter';
  private stateMiterLimit = 10;
  private stateLineDash: number[] = [];
  private stateLineDashOffset = 0;
  private stateGlobalAlpha = 1;
  private stateGlobalCompositeOperation = 'source-over';
  private stateFont = '10px sans-serif';
  private stateTextAlign = 'start';
  private stateTextBaseline = 'alphabetic';
  shadowBlur = 0;
  shadowColor = 'rgba(0, 0, 0, 0)';
  shadowOffsetX = 0;
  shadowOffsetY = 0;
  imageSmoothingEnabled = true;
  private readonly jsStack: SavedJsState[] = [];

  constructor(canvas: unknown, native: NativeCanvas2DHandle) {
    this.canvas = canvas;
    this[NATIVE_CANVAS_HANDLE] = native;
  }

  private get h(): NativeCanvas2DHandle {
    return this[NATIVE_CANVAS_HANDLE];
  }

  /** Re-sync mutable gradient stops if caller mutated gradient after assigning fillStyle/strokeStyle. */
  private flushStyles(): void {
    if (this.stateFillStyle instanceof NativeCanvasGradient) {
      applyPaintToNative(this.h, false, this.stateFillStyle);
    }
    if (this.stateStrokeStyle instanceof NativeCanvasGradient) {
      applyPaintToNative(this.h, true, this.stateStrokeStyle);
    }
  }

  get fillStyle(): string | NativeCanvasGradient {
    return this.stateFillStyle;
  }
  set fillStyle(v: string | NativeCanvasGradient) {
    if (typeof v === 'string' || v instanceof NativeCanvasGradient) {
      this.stateFillStyle = v;
      applyPaintToNative(this.h, false, v);
    }
  }

  get strokeStyle(): string | NativeCanvasGradient {
    return this.stateStrokeStyle;
  }
  set strokeStyle(v: string | NativeCanvasGradient) {
    if (typeof v === 'string' || v instanceof NativeCanvasGradient) {
      this.stateStrokeStyle = v;
      applyPaintToNative(this.h, true, v);
    }
  }

  get lineWidth(): number {
    return this.stateLineWidth;
  }
  set lineWidth(v: number) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) {
      this.stateLineWidth = n;
      this.h.setLineWidth(n);
    }
  }

  get lineCap(): string {
    return this.stateLineCap;
  }
  set lineCap(v: string) {
    this.stateLineCap = String(v);
    this.h.setLineCap(this.stateLineCap);
  }

  get lineJoin(): string {
    return this.stateLineJoin;
  }
  set lineJoin(v: string) {
    this.stateLineJoin = String(v);
    this.h.setLineJoin(this.stateLineJoin);
  }

  get miterLimit(): number {
    return this.stateMiterLimit;
  }
  set miterLimit(v: number) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) {
      this.stateMiterLimit = n;
      this.h.setMiterLimit(n);
    }
  }

  get lineDashOffset(): number {
    return this.stateLineDashOffset;
  }
  set lineDashOffset(v: number) {
    const n = Number(v);
    if (Number.isFinite(n)) {
      this.stateLineDashOffset = n;
      this.h.setLineDashOffset(n);
    }
  }

  get globalAlpha(): number {
    return this.stateGlobalAlpha;
  }
  set globalAlpha(v: number) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0 && n <= 1) {
      this.stateGlobalAlpha = n;
      this.h.setGlobalAlpha(n);
    }
  }

  get globalCompositeOperation(): string {
    return this.stateGlobalCompositeOperation;
  }
  set globalCompositeOperation(v: string) {
    this.stateGlobalCompositeOperation = String(v);
    this.h.setGlobalCompositeOperation(this.stateGlobalCompositeOperation);
  }

  get font(): string {
    return this.stateFont;
  }
  set font(v: string) {
    this.stateFont = String(v);
    this.h.setFont(this.stateFont);
  }

  get textAlign(): string {
    return this.stateTextAlign;
  }
  set textAlign(v: string) {
    this.stateTextAlign = String(v);
    this.h.setTextAlign(this.stateTextAlign);
  }

  get textBaseline(): string {
    return this.stateTextBaseline;
  }
  set textBaseline(v: string) {
    this.stateTextBaseline = String(v);
    this.h.setTextBaseline(this.stateTextBaseline);
  }

  setLineDash(segments: Iterable<number>): void {
    const arr = Array.from(segments, Number).filter((n) => Number.isFinite(n) && n >= 0);
    this.stateLineDash = arr;
    this.h.setLineDash(arr);
  }
  getLineDash(): number[] {
    return [...this.stateLineDash];
  }

  save(): void {
    this.jsStack.push({
      fillStyle: this.stateFillStyle,
      strokeStyle: this.stateStrokeStyle,
      lineWidth: this.stateLineWidth,
      lineCap: this.stateLineCap,
      lineJoin: this.stateLineJoin,
      miterLimit: this.stateMiterLimit,
      lineDash: [...this.stateLineDash],
      lineDashOffset: this.stateLineDashOffset,
      globalAlpha: this.stateGlobalAlpha,
      globalCompositeOperation: this.stateGlobalCompositeOperation,
      font: this.stateFont,
      textAlign: this.stateTextAlign,
      textBaseline: this.stateTextBaseline,
      shadowBlur: this.shadowBlur,
      shadowColor: this.shadowColor,
      shadowOffsetX: this.shadowOffsetX,
      shadowOffsetY: this.shadowOffsetY,
      imageSmoothingEnabled: this.imageSmoothingEnabled,
    });
    this.h.save();
  }

  restore(): void {
    const prev = this.jsStack.pop();
    if (prev) {
      this.stateFillStyle = prev.fillStyle;
      this.stateStrokeStyle = prev.strokeStyle;
      this.stateLineWidth = prev.lineWidth;
      this.stateLineCap = prev.lineCap;
      this.stateLineJoin = prev.lineJoin;
      this.stateMiterLimit = prev.miterLimit;
      this.stateLineDash = prev.lineDash;
      this.stateLineDashOffset = prev.lineDashOffset;
      this.stateGlobalAlpha = prev.globalAlpha;
      this.stateGlobalCompositeOperation = prev.globalCompositeOperation;
      this.stateFont = prev.font;
      this.stateTextAlign = prev.textAlign;
      this.stateTextBaseline = prev.textBaseline;
      this.shadowBlur = prev.shadowBlur;
      this.shadowColor = prev.shadowColor;
      this.shadowOffsetX = prev.shadowOffsetX;
      this.shadowOffsetY = prev.shadowOffsetY;
      this.imageSmoothingEnabled = prev.imageSmoothingEnabled;
    }
    this.h.restore();
  }

  setTransform(a: number | DOMMatrix2DInit, b = 0, c = 0, d = 1, e = 0, f = 0): void {
    if (typeof a === 'object' && a !== null) {
      this.h.setTransform(
        a.a ?? a.m11 ?? 1,
        a.b ?? a.m12 ?? 0,
        a.c ?? a.m21 ?? 0,
        a.d ?? a.m22 ?? 1,
        a.e ?? a.m41 ?? 0,
        a.f ?? a.m42 ?? 0,
      );
      return;
    }
    this.h.setTransform(a, b, c, d, e, f);
  }

  resetTransform(): void {
    this.h.resetTransform();
  }
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.h.transform(a, b, c, d, e, f);
  }
  translate(x: number, y: number): void {
    this.h.translate(x, y);
  }
  rotate(angle: number): void {
    this.h.rotate(angle);
  }
  scale(sx: number, sy: number): void {
    this.h.scale(sx, sy);
  }

  createLinearGradient(x0: number, y0: number, x1: number, y1: number): NativeCanvasGradient {
    return new NativeCanvasGradient('linear', x0, y0, 0, x1, y1, 0);
  }
  createRadialGradient(
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number,
  ): NativeCanvasGradient {
    return new NativeCanvasGradient('radial', x0, y0, r0, x1, y1, r1);
  }
  createPattern(): null {
    return null;
  }

  beginPath(): void {
    this.h.beginPath();
  }
  closePath(): void {
    this.h.closePath();
  }
  moveTo(x: number, y: number): void {
    this.h.moveTo(x, y);
  }
  lineTo(x: number, y: number): void {
    this.h.lineTo(x, y);
  }
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void {
    this.h.quadraticCurveTo(cpx, cpy, x, y);
  }
  bezierCurveTo(
    cp1x: number,
    cp1y: number,
    cp2x: number,
    cp2y: number,
    x: number,
    y: number,
  ): void {
    this.h.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, x, y);
  }
  rect(x: number, y: number, w: number, h: number): void {
    this.h.rect(x, y, w, h);
  }
  roundRect(x: number, y: number, w: number, h: number, radii: number | number[] = 0): void {
    const r = Array.isArray(radii) ? (radii[0] ?? 0) : Number(radii ?? 0);
    this.h.roundRect(x, y, w, h, r);
  }
  arc(
    cx: number,
    cy: number,
    radius: number,
    startAngle: number,
    endAngle: number,
    counterclockwise = false,
  ): void {
    this.h.arc(cx, cy, radius, startAngle, endAngle, Boolean(counterclockwise));
  }
  ellipse(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
    counterclockwise = false,
  ): void {
    this.h.ellipse(cx, cy, rx, ry, rotation, startAngle, endAngle, Boolean(counterclockwise));
  }
  arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): void {
    this.h.arcTo(x1, y1, x2, y2, radius);
  }

  clearRect(x: number, y: number, w: number, h: number): void {
    this.h.clearRect(x, y, w, h);
  }
  fillRect(x: number, y: number, w: number, h: number): void {
    this.flushStyles();
    this.h.fillRect(x, y, w, h);
  }
  strokeRect(x: number, y: number, w: number, h: number): void {
    this.flushStyles();
    this.h.strokeRect(x, y, w, h);
  }
  fill(fillRule?: string): void {
    this.flushStyles();
    this.h.fill(fillRule === 'evenodd');
  }
  stroke(): void {
    this.flushStyles();
    this.h.stroke();
  }
  clip(fillRule?: string): void {
    this.h.clip(fillRule === 'evenodd');
  }

  drawImage(image: unknown, ...args: number[]): void {
    if (!image || typeof image !== 'object') return;
    const srcHandle = resolveNativeHandle(image);
    const rec = image as {
      width?: number;
      height?: number;
      naturalWidth?: number;
      naturalHeight?: number;
      data?: Uint8Array | Uint8ClampedArray;
    };
    const imgW = srcHandle ? srcHandle.width : Math.floor(rec.naturalWidth ?? rec.width ?? 0);
    const imgH = srcHandle ? srcHandle.height : Math.floor(rec.naturalHeight ?? rec.height ?? 0);
    if (imgW <= 0 || imgH <= 0) return;

    let sx = 0;
    let sy = 0;
    let sw = imgW;
    let sh = imgH;
    let dx = 0;
    let dy = 0;
    let dw = imgW;
    let dh = imgH;
    if (args.length === 2) {
      [dx = 0, dy = 0] = args;
    } else if (args.length === 4) {
      [dx = 0, dy = 0, dw = imgW, dh = imgH] = args;
    } else if (args.length >= 8) {
      [sx = 0, sy = 0, sw = imgW, sh = imgH, dx = 0, dy = 0, dw = sw, dh = sh] = args;
    }

    if (srcHandle) {
      this.h.drawImageCanvas(srcHandle, sx, sy, sw, sh, dx, dy, dw, dh);
      return;
    }
    if (rec.data instanceof Uint8Array || rec.data instanceof Uint8ClampedArray) {
      const bytes =
        rec.data instanceof Uint8Array
          ? rec.data
          : new Uint8Array(rec.data.buffer, rec.data.byteOffset, rec.data.byteLength);
      this.h.drawImageRgba(bytes, imgW, imgH, sx, sy, sw, sh, dx, dy, dw, dh);
    }
  }

  measureText(text: string): { width: number } {
    return { width: this.h.measureText(String(text)) };
  }
  fillText(text: string, x: number, y: number, maxWidth?: number): void {
    this.flushStyles();
    this.h.fillText(String(text), x, y, maxWidth ?? null);
  }
  strokeText(text: string, x: number, y: number, maxWidth?: number): void {
    this.flushStyles();
    this.h.strokeText(String(text), x, y, maxWidth ?? null);
  }

  createImageData(w: number | NativeImageData, h?: number): NativeImageData {
    const width = typeof w === 'object' ? w.width : Math.max(1, Math.floor(w));
    const height = typeof w === 'object' ? w.height : Math.max(1, Math.floor(h ?? 1));
    return { width, height, data: new Uint8ClampedArray(width * height * 4) };
  }

  getImageData(sx: number, sy: number, sw: number, sh: number): NativeImageData {
    const w = Math.max(1, Math.floor(sw));
    const h = Math.max(1, Math.floor(sh));
    const raw = this.h.getImageData(Math.floor(sx), Math.floor(sy), w, h);
    const data = new Uint8ClampedArray(raw.buffer, raw.byteOffset, raw.byteLength);
    return { width: w, height: h, data };
  }

  putImageData(imageData: NativeImageData, dx: number, dy: number): void {
    if (!imageData?.data) return;
    const bytes = new Uint8Array(
      imageData.data.buffer,
      imageData.data.byteOffset,
      imageData.data.byteLength,
    );
    this.h.putImageData(bytes, imageData.width, imageData.height, Math.floor(dx), Math.floor(dy));
  }
}

export interface NativeOffscreenCanvas {
  width: number;
  height: number;
  readonly [NATIVE_CANVAS_HANDLE]: NativeCanvas2DHandle;
  getContext(kind: '2d', opts?: unknown): NativeCanvasRenderingContext2D | null;
  getContext(kind: string, opts?: unknown): NativeCanvasRenderingContext2D | null;
}

export function createNativeCanvas(
  Ctor: NativeCanvas2DConstructor,
  width = 300,
  height = 150,
): NativeOffscreenCanvas {
  let cw = Math.max(1, Math.floor(width));
  let ch = Math.max(1, Math.floor(height));
  const native = new Ctor(cw, ch);
  let ctx: NativeCanvasRenderingContext2D | null = null;
  const canvas: NativeOffscreenCanvas = {
    get width() {
      return cw;
    },
    set width(v: number) {
      const next = Math.max(1, Math.floor(Number(v) || 1));
      cw = next;
      native.resize(cw, ch);
    },
    get height() {
      return ch;
    },
    set height(v: number) {
      const next = Math.max(1, Math.floor(Number(v) || 1));
      ch = next;
      native.resize(cw, ch);
    },
    [NATIVE_CANVAS_HANDLE]: native,
    getContext(kind: string): NativeCanvasRenderingContext2D | null {
      if (kind !== '2d') return null;
      if (!ctx) ctx = new NativeCanvasRenderingContext2D(canvas, native);
      return ctx;
    },
  };
  return canvas;
}
