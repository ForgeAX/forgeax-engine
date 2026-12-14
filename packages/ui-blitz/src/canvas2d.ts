// Standard HTML5 CanvasRenderingContext2D facade backed by Rust `NativeCanvas2D` (`vello_cpu`).
// Normal painting shares native pixels directly. PNG serialization is opt-in.

import {
  createNativeDOMMatrix2D,
  type NativeDOMMatrix2D,
  NativePath2D,
  type Path2DTarget,
} from './path2d.js';

export interface NativeCanvas2DHandle {
  readonly width: number;
  readonly height: number;
  revision(): number;
  resize(width: number, height: number): void;
  dispose?(): void;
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
  pushPath?(): void;
  popPath?(): void;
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
  encodePngDataUrl(): string;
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
  readonly offsets: number[] = [];
  readonly colors: string[] = [];

  constructor(
    readonly kind: 'linear' | 'radial',
    readonly x0: number,
    readonly y0: number,
    readonly r0: number,
    readonly x1: number,
    readonly y1: number,
    readonly r1: number,
  ) {}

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
  filter: string;
  transform: readonly [number, number, number, number, number, number];
}

function applyPaintToNative(
  native: NativeCanvas2DHandle,
  isStroke: boolean,
  style: string | NativeCanvasGradient,
): void {
  if (typeof style === 'string') {
    native[isStroke ? 'setStrokeColor' : 'setFillColor'](style);
    return;
  }
  if (!(style instanceof NativeCanvasGradient)) return;
  if (style.kind === 'linear') {
    native[isStroke ? 'setStrokeLinearGradient' : 'setFillLinearGradient'](
      style.x0,
      style.y0,
      style.x1,
      style.y1,
      style.offsets,
      style.colors,
    );
  } else {
    native[isStroke ? 'setStrokeRadialGradient' : 'setFillRadialGradient'](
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

function isReplayablePath(value: unknown): value is { replayInto(target: Path2DTarget): void } {
  return (
    value instanceof NativePath2D ||
    (typeof value === 'object' &&
      value !== null &&
      typeof (value as { replayInto?: unknown }).replayInto === 'function')
  );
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

let canvasMeasureTextFontEpoch = 0;

/** Invalidates all Canvas2D `measureText` caches after a custom font is registered. */
export function bumpCanvasMeasureTextFontEpoch(): void {
  canvasMeasureTextFontEpoch++;
}

interface DecodedImageCanvasCacheEntry {
  dataRef: WeakRef<Uint8Array | Uint8ClampedArray>;
  w: number;
  h: number;
  handle: NativeCanvas2DHandle | undefined;
  bytes: number;
}

const MAX_DECODED_IMAGE_CANVAS_CACHE_BYTES = 16 * 1024 * 1024;
const MAX_DECODED_IMAGE_CANVAS_CACHE_ENTRIES = 64;

const decodedImageCanvasCache = new WeakMap<object, DecodedImageCanvasCacheEntry>();
const decodedImageCanvasLru = new Set<DecodedImageCanvasCacheEntry>();
let decodedImageCanvasLruBytes = 0;

function releaseDecodedImageCanvasBacking(entry: DecodedImageCanvasCacheEntry): void {
  if (entry.handle !== undefined) {
    decodedImageCanvasLru.delete(entry);
    decodedImageCanvasLruBytes = Math.max(0, decodedImageCanvasLruBytes - entry.bytes);
    const h = entry.handle;
    entry.handle = undefined;
    entry.bytes = 0;
    try {
      h.dispose?.();
    } catch {
      // Best-effort cleanup during eviction.
    }
  }
}

function touchDecodedImageCanvasLru(entry: DecodedImageCanvasCacheEntry): void {
  if (entry.handle === undefined) return;
  if (decodedImageCanvasLru.delete(entry)) {
    decodedImageCanvasLru.add(entry);
  }
}

function evictDecodedImageCanvasLruIfNeeded(incomingBytes: number): void {
  while (
    decodedImageCanvasLru.size > 0 &&
    (decodedImageCanvasLru.size >= MAX_DECODED_IMAGE_CANVAS_CACHE_ENTRIES ||
      decodedImageCanvasLruBytes + incomingBytes > MAX_DECODED_IMAGE_CANVAS_CACHE_BYTES)
  ) {
    const oldest = decodedImageCanvasLru.values().next().value;
    if (oldest === undefined) break;
    releaseDecodedImageCanvasBacking(oldest);
  }
}

/** Releases all cached Rust Canvas2D image-draw backings (used in tests and memory pressure trims). */
export function clearDecodedImageCanvasCache(): void {
  for (const entry of decodedImageCanvasLru) {
    releaseDecodedImageCanvasBacking(entry);
  }
}

export class NativeCanvasRenderingContext2D {
  readonly canvas: unknown;
  readonly [NATIVE_CANVAS_HANDLE]: NativeCanvas2DHandle;
  private readonly nativeCtor: NativeCanvas2DConstructor | undefined;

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
  filter = 'none';
  private matA = 1;
  private matB = 0;
  private matC = 0;
  private matD = 1;
  private matE = 0;
  private matF = 0;
  private readonly jsStack: SavedJsState[] = [];
  private measureTextEpoch = -1;
  private readonly measureTextCache = new Map<string, number>();

  constructor(
    canvas: unknown,
    native: NativeCanvas2DHandle,
    nativeCtor?: NativeCanvas2DConstructor,
  ) {
    this.canvas = canvas;
    this[NATIVE_CANVAS_HANDLE] = native;
    this.nativeCtor = nativeCtor;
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
      filter: this.filter,
      transform: [this.matA, this.matB, this.matC, this.matD, this.matE, this.matF],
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
      this.filter = prev.filter;
      [this.matA, this.matB, this.matC, this.matD, this.matE, this.matF] = prev.transform;
    }
    this.h.restore();
  }

  getTransform(): NativeDOMMatrix2D {
    return createNativeDOMMatrix2D(
      this.matA,
      this.matB,
      this.matC,
      this.matD,
      this.matE,
      this.matF,
    );
  }

  private applyTransformValues(
    a: number,
    b: number,
    c: number,
    d: number,
    e: number,
    f: number,
  ): void {
    if (![a, b, c, d, e, f].every(Number.isFinite)) return;
    const na = this.matA * a + this.matC * b;
    const nb = this.matB * a + this.matD * b;
    const nc = this.matA * c + this.matC * d;
    const nd = this.matB * c + this.matD * d;
    const ne = this.matA * e + this.matC * f + this.matE;
    const nf = this.matB * e + this.matD * f + this.matF;
    this.matA = na;
    this.matB = nb;
    this.matC = nc;
    this.matD = nd;
    this.matE = ne;
    this.matF = nf;
  }

  setTransform(a: number | DOMMatrix2DInit, b = 0, c = 0, d = 1, e = 0, f = 0): void {
    let ma: number;
    let mb: number;
    let mc: number;
    let md: number;
    let me: number;
    let mf: number;
    if (typeof a === 'object' && a !== null) {
      ma = a.a ?? a.m11 ?? 1;
      mb = a.b ?? a.m12 ?? 0;
      mc = a.c ?? a.m21 ?? 0;
      md = a.d ?? a.m22 ?? 1;
      me = a.e ?? a.m41 ?? 0;
      mf = a.f ?? a.m42 ?? 0;
    } else {
      ma = a;
      mb = b;
      mc = c;
      md = d;
      me = e;
      mf = f;
    }
    if ([ma, mb, mc, md, me, mf].every(Number.isFinite)) {
      this.matA = ma;
      this.matB = mb;
      this.matC = mc;
      this.matD = md;
      this.matE = me;
      this.matF = mf;
    }
    this.h.setTransform(ma, mb, mc, md, me, mf);
  }

  resetTransform(): void {
    this.matA = 1;
    this.matB = 0;
    this.matC = 0;
    this.matD = 1;
    this.matE = 0;
    this.matF = 0;
    this.h.resetTransform();
  }
  transform(a: number, b: number, c: number, d: number, e: number, f: number): void {
    this.applyTransformValues(a, b, c, d, e, f);
    this.h.transform(a, b, c, d, e, f);
  }
  translate(x: number, y: number): void {
    this.applyTransformValues(1, 0, 0, 1, x, y);
    this.h.translate(x, y);
  }
  rotate(angle: number): void {
    if (Number.isFinite(angle)) {
      const cos = Math.cos(angle);
      const sin = Math.sin(angle);
      this.applyTransformValues(cos, sin, -sin, cos, 0, 0);
    }
    this.h.rotate(angle);
  }
  scale(sx: number, sy: number): void {
    this.applyTransformValues(sx, 0, 0, sy, 0, 0);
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
  private withReplayablePath(
    path: { replayInto(target: Path2DTarget): void },
    fn: () => void,
  ): void {
    const pushPath = this.h.pushPath;
    const popPath = this.h.popPath;
    if (typeof pushPath === 'function' && typeof popPath === 'function') {
      pushPath.call(this.h);
      try {
        path.replayInto(this.h);
        fn();
      } finally {
        popPath.call(this.h);
      }
      return;
    }
    this.h.beginPath();
    try {
      path.replayInto(this.h);
      fn();
    } finally {
      this.h.beginPath();
    }
  }

  fill(pathOrRule?: NativePath2D | string, fillRule?: string): void {
    this.flushStyles();
    if (isReplayablePath(pathOrRule)) {
      this.withReplayablePath(pathOrRule, () => this.h.fill(fillRule === 'evenodd'));
      return;
    }
    this.h.fill(pathOrRule === 'evenodd');
  }
  stroke(path?: NativePath2D): void {
    this.flushStyles();
    if (isReplayablePath(path)) {
      this.withReplayablePath(path, () => this.h.stroke());
      return;
    }
    this.h.stroke();
  }
  clip(pathOrRule?: NativePath2D | string, fillRule?: string): void {
    if (isReplayablePath(pathOrRule)) {
      this.withReplayablePath(pathOrRule, () => this.h.clip(fillRule === 'evenodd'));
      return;
    }
    this.h.clip(pathOrRule === 'evenodd');
  }

  private resolveDrawImageRects(
    args: readonly number[],
    imgW: number,
    imgH: number,
  ): readonly [number, number, number, number, number, number, number, number] {
    if (args.length === 2) {
      return [0, 0, imgW, imgH, args[0] ?? 0, args[1] ?? 0, imgW, imgH];
    }
    if (args.length === 4) {
      return [0, 0, imgW, imgH, args[0] ?? 0, args[1] ?? 0, args[2] ?? imgW, args[3] ?? imgH];
    }
    if (args.length >= 8) {
      const sw = args[2] ?? imgW;
      const sh = args[3] ?? imgH;
      return [
        args[0] ?? 0,
        args[1] ?? 0,
        sw,
        sh,
        args[4] ?? 0,
        args[5] ?? 0,
        args[6] ?? sw,
        args[7] ?? sh,
      ];
    }
    return [0, 0, imgW, imgH, 0, 0, imgW, imgH];
  }

  private drawImageSelfBlit(
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void {
    const cw = Math.max(1, Math.floor(this.h.width));
    const ch = Math.max(1, Math.floor(this.h.height));
    const rx = Math.max(0, Math.floor(Math.min(sx, sx + sw)));
    const ry = Math.max(0, Math.floor(Math.min(sy, sy + sh)));
    const rw = Math.min(cw, Math.ceil(Math.max(sx, sx + sw))) - rx;
    const rh = Math.min(ch, Math.ceil(Math.max(sy, sy + sh))) - ry;
    if (rw <= 0 || rh <= 0) return;
    const snap = this.h.getImageData(rx, ry, rw, rh);
    const bytes = new Uint8Array(snap.buffer, snap.byteOffset, snap.byteLength);
    this.h.drawImageRgba(bytes, rw, rh, sx - rx, sy - ry, sw, sh, dx, dy, dw, dh);
  }

  private drawDecodedBufferImage(
    image: object,
    rawData: Uint8Array | Uint8ClampedArray,
    isImmutableImage: boolean,
    imgW: number,
    imgH: number,
    rects: readonly [number, number, number, number, number, number, number, number],
  ): void {
    const [sx, sy, sw, sh, dx, dy, dw, dh] = rects;
    const bytes =
      rawData instanceof Uint8Array
        ? rawData
        : new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength);
    if (isImmutableImage && this.nativeCtor) {
      const cached = decodedImageCanvasCache.get(image);
      if (
        cached === undefined ||
        cached.dataRef.deref() !== rawData ||
        cached.w !== imgW ||
        cached.h !== imgH
      ) {
        if (cached !== undefined) releaseDecodedImageCanvasBacking(cached);
        decodedImageCanvasCache.set(image, {
          dataRef: new WeakRef(rawData),
          w: imgW,
          h: imgH,
          handle: undefined,
          bytes: 0,
        });
      } else {
        const backingBytes = imgW * imgH * 4;
        if (cached.handle === undefined && backingBytes <= MAX_DECODED_IMAGE_CANVAS_CACHE_BYTES) {
          evictDecodedImageCanvasLruIfNeeded(backingBytes);
          const backing = new this.nativeCtor(imgW, imgH);
          backing.putImageData(bytes, imgW, imgH, 0, 0);
          cached.handle = backing;
          cached.bytes = backingBytes;
          decodedImageCanvasLru.add(cached);
          decodedImageCanvasLruBytes += backingBytes;
        }
        if (cached.handle !== undefined) {
          touchDecodedImageCanvasLru(cached);
          this.h.drawImageCanvas(cached.handle, sx, sy, sw, sh, dx, dy, dw, dh);
          return;
        }
      }
    }
    this.h.drawImageRgba(bytes, imgW, imgH, sx, sy, sw, sh, dx, dy, dw, dh);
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

    const rects = this.resolveDrawImageRects(args, imgW, imgH);
    if (srcHandle) {
      const [sx, sy, sw, sh, dx, dy, dw, dh] = rects;
      if (srcHandle === this.h) this.drawImageSelfBlit(sx, sy, sw, sh, dx, dy, dw, dh);
      else this.h.drawImageCanvas(srcHandle, sx, sy, sw, sh, dx, dy, dw, dh);
      return;
    }
    if (rec.data instanceof Uint8Array || rec.data instanceof Uint8ClampedArray) {
      const isImmutable = 'naturalWidth' in rec || 'complete' in rec || 'close' in rec;
      this.drawDecodedBufferImage(image, rec.data, isImmutable, imgW, imgH, rects);
    }
  }

  measureText(text: string): { width: number } {
    const str = String(text);
    if (this.measureTextEpoch !== canvasMeasureTextFontEpoch) {
      this.measureTextCache.clear();
      this.measureTextEpoch = canvasMeasureTextFontEpoch;
    }
    const key = `${this.stateFont}\0${str}`;
    const cached = this.measureTextCache.get(key);
    if (cached !== undefined) {
      return { width: cached };
    }
    const width = this.h.measureText(str);
    if (this.measureTextCache.size >= 512) {
      this.measureTextCache.clear();
    }
    this.measureTextCache.set(key, width);
    return { width };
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
