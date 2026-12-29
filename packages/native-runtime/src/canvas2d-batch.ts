// Reusable zero-allocation-per-op FXC2 binary Canvas2D command encoder.
// Matches `rust/src/batch/canvas2d_batch.rs` and `schema/native-abi.schema.json`.
import { CANVAS2D_BATCH_MAGIC, CANVAS2D_BATCH_VERSION, CANVAS2D_OP } from './abi-meta.generated.js';

const encoder = new TextEncoder();
const HEADER_BYTES = 9; // 4-byte magic ("FXC2") + 1-byte version + 4-byte opCount

export class Canvas2DBatchEncoder {
  private buf: ArrayBuffer;
  private u8: Uint8Array;
  private view: DataView;
  private pos = HEADER_BYTES;
  private opCount = 0;

  constructor(initialCapacity = 4096) {
    const cap = Math.max(initialCapacity, 256);
    this.buf = new ArrayBuffer(cap);
    this.u8 = new Uint8Array(this.buf);
    this.view = new DataView(this.buf);
    this.writeHeader();
  }

  private writeHeader(): void {
    this.u8[0] = CANVAS2D_BATCH_MAGIC.charCodeAt(0);
    this.u8[1] = CANVAS2D_BATCH_MAGIC.charCodeAt(1);
    this.u8[2] = CANVAS2D_BATCH_MAGIC.charCodeAt(2);
    this.u8[3] = CANVAS2D_BATCH_MAGIC.charCodeAt(3);
    this.u8[4] = CANVAS2D_BATCH_VERSION;
    this.view.setUint32(5, 0, true);
  }

  private ensure(extra: number): void {
    const needed = this.pos + extra;
    if (needed <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < needed) nextCap *= 2;
    const nextBuf = new ArrayBuffer(nextCap);
    const nextU8 = new Uint8Array(nextBuf);
    nextU8.set(this.u8.subarray(0, this.pos));
    this.buf = nextBuf;
    this.u8 = nextU8;
    this.view = new DataView(nextBuf);
  }

  private op(code: number): void {
    this.ensure(1);
    this.u8[this.pos++] = code;
    this.opCount++;
  }

  private putU8(v: number): void {
    this.ensure(1);
    this.u8[this.pos++] = v & 0xff;
  }

  private putU32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  private putU64(v: bigint): void {
    this.ensure(8);
    this.view.setBigUint64(this.pos, v, true);
    this.pos += 8;
  }

  private putF64(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  private putBytes(bytes: Uint8Array): void {
    this.ensure(4 + bytes.byteLength);
    this.view.setUint32(this.pos, bytes.byteLength >>> 0, true);
    this.pos += 4;
    this.u8.set(bytes, this.pos);
    this.pos += bytes.byteLength;
  }

  private putStr(text: string): void {
    const len = text.length;
    if (len === 0) {
      this.putU32(0);
      return;
    }
    this.ensure(4 + len);
    const lenPos = this.pos;
    let outPos = lenPos + 4;
    for (let i = 0; i < len; i++) {
      const code = text.charCodeAt(i);
      if (code >= 0x80) {
        this.pos = outPos;
        this.ensure((len - i) * 3);
        const res = encoder.encodeInto(i === 0 ? text : text.slice(i), this.u8.subarray(outPos));
        const written = outPos - (lenPos + 4) + res.written;
        this.view.setUint32(lenPos, written >>> 0, true);
        this.pos = outPos + res.written;
        return;
      }
      this.u8[outPos++] = code;
    }
    this.view.setUint32(lenPos, len >>> 0, true);
    this.pos = outPos;
  }

  private putF64Array(values: readonly number[]): void {
    this.ensure(4 + values.length * 8);
    this.view.setUint32(this.pos, values.length >>> 0, true);
    this.pos += 4;
    for (let i = 0; i < values.length; i++) {
      this.view.setFloat64(this.pos, values[i] ?? 0, true);
      this.pos += 8;
    }
  }

  private putStrArray(values: readonly string[]): void {
    this.putU32(values.length);
    for (let i = 0; i < values.length; i++) {
      this.putStr(values[i] ?? '');
    }
  }

  get pendingOps(): number {
    return this.opCount;
  }

  get byteLength(): number {
    return this.pos;
  }

  reset(): void {
    this.pos = HEADER_BYTES;
    this.opCount = 0;
    this.view.setUint32(5, 0, true);
  }

  /** Returns a zero-copy view of the encoded FXC2 batch. Call `reset()` after flushing. */
  finish(): Uint8Array {
    this.view.setUint32(5, this.opCount >>> 0, true);
    return this.u8.subarray(0, this.pos);
  }

  save(): this {
    this.op(CANVAS2D_OP.SAVE);
    return this;
  }

  restore(): this {
    this.op(CANVAS2D_OP.RESTORE);
    return this;
  }

  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): this {
    this.op(CANVAS2D_OP.SET_TRANSFORM);
    this.ensure(48);
    this.putF64(a);
    this.putF64(b);
    this.putF64(c);
    this.putF64(d);
    this.putF64(e);
    this.putF64(f);
    return this;
  }

  resetTransform(): this {
    this.op(CANVAS2D_OP.RESET_TRANSFORM);
    return this;
  }

  transform(a: number, b: number, c: number, d: number, e: number, f: number): this {
    this.op(CANVAS2D_OP.TRANSFORM);
    this.ensure(48);
    this.putF64(a);
    this.putF64(b);
    this.putF64(c);
    this.putF64(d);
    this.putF64(e);
    this.putF64(f);
    return this;
  }

  translate(x: number, y: number): this {
    this.op(CANVAS2D_OP.TRANSLATE);
    this.putF64(x);
    this.putF64(y);
    return this;
  }

  rotate(angle: number): this {
    this.op(CANVAS2D_OP.ROTATE);
    this.putF64(angle);
    return this;
  }

  scale(sx: number, sy: number): this {
    this.op(CANVAS2D_OP.SCALE);
    this.putF64(sx);
    this.putF64(sy);
    return this;
  }

  setGlobalAlpha(alpha: number): this {
    this.op(CANVAS2D_OP.SET_GLOBAL_ALPHA);
    this.putF64(alpha);
    return this;
  }

  setGlobalCompositeOperation(op: string): this {
    this.op(CANVAS2D_OP.SET_GLOBAL_COMPOSITE_OPERATION);
    this.putStr(op);
    return this;
  }

  setFillColor(css: string): this {
    this.op(CANVAS2D_OP.SET_FILL_COLOR);
    this.putStr(css);
    return this;
  }

  setStrokeColor(css: string): this {
    this.op(CANVAS2D_OP.SET_STROKE_COLOR);
    this.putStr(css);
    return this;
  }

  setFillLinearGradient(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    offsets: readonly number[],
    colors: readonly string[],
  ): this {
    this.op(CANVAS2D_OP.SET_FILL_LINEAR_GRADIENT);
    this.putF64(x0);
    this.putF64(y0);
    this.putF64(x1);
    this.putF64(y1);
    this.putF64Array(offsets);
    this.putStrArray(colors);
    return this;
  }

  setStrokeLinearGradient(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    offsets: readonly number[],
    colors: readonly string[],
  ): this {
    this.op(CANVAS2D_OP.SET_STROKE_LINEAR_GRADIENT);
    this.putF64(x0);
    this.putF64(y0);
    this.putF64(x1);
    this.putF64(y1);
    this.putF64Array(offsets);
    this.putStrArray(colors);
    return this;
  }

  setFillRadialGradient(
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number,
    offsets: readonly number[],
    colors: readonly string[],
  ): this {
    this.op(CANVAS2D_OP.SET_FILL_RADIAL_GRADIENT);
    this.putF64(x0);
    this.putF64(y0);
    this.putF64(r0);
    this.putF64(x1);
    this.putF64(y1);
    this.putF64(r1);
    this.putF64Array(offsets);
    this.putStrArray(colors);
    return this;
  }

  setStrokeRadialGradient(
    x0: number,
    y0: number,
    r0: number,
    x1: number,
    y1: number,
    r1: number,
    offsets: readonly number[],
    colors: readonly string[],
  ): this {
    this.op(CANVAS2D_OP.SET_STROKE_RADIAL_GRADIENT);
    this.putF64(x0);
    this.putF64(y0);
    this.putF64(r0);
    this.putF64(x1);
    this.putF64(y1);
    this.putF64(r1);
    this.putF64Array(offsets);
    this.putStrArray(colors);
    return this;
  }

  setLineWidth(w: number): this {
    this.op(CANVAS2D_OP.SET_LINE_WIDTH);
    this.putF64(w);
    return this;
  }

  setLineCap(cap: string): this {
    this.op(CANVAS2D_OP.SET_LINE_CAP);
    this.putStr(cap);
    return this;
  }

  setLineJoin(join: string): this {
    this.op(CANVAS2D_OP.SET_LINE_JOIN);
    this.putStr(join);
    return this;
  }

  setMiterLimit(limit: number): this {
    this.op(CANVAS2D_OP.SET_MITER_LIMIT);
    this.putF64(limit);
    return this;
  }

  setLineDash(dashes: readonly number[]): this {
    this.op(CANVAS2D_OP.SET_LINE_DASH);
    this.putF64Array(dashes);
    return this;
  }

  setLineDashOffset(offset: number): this {
    this.op(CANVAS2D_OP.SET_LINE_DASH_OFFSET);
    this.putF64(offset);
    return this;
  }

  setFont(font: string): this {
    this.op(CANVAS2D_OP.SET_FONT);
    this.putStr(font);
    return this;
  }

  setTextAlign(align: string): this {
    this.op(CANVAS2D_OP.SET_TEXT_ALIGN);
    this.putStr(align);
    return this;
  }

  setTextBaseline(baseline: string): this {
    this.op(CANVAS2D_OP.SET_TEXT_BASELINE);
    this.putStr(baseline);
    return this;
  }

  beginPath(): this {
    this.op(CANVAS2D_OP.BEGIN_PATH);
    return this;
  }

  pushPath(): this {
    this.op(CANVAS2D_OP.PUSH_PATH);
    return this;
  }

  popPath(): this {
    this.op(CANVAS2D_OP.POP_PATH);
    return this;
  }

  closePath(): this {
    this.op(CANVAS2D_OP.CLOSE_PATH);
    return this;
  }

  moveTo(x: number, y: number): this {
    this.op(CANVAS2D_OP.MOVE_TO);
    this.putF64(x);
    this.putF64(y);
    return this;
  }

  lineTo(x: number, y: number): this {
    this.op(CANVAS2D_OP.LINE_TO);
    this.putF64(x);
    this.putF64(y);
    return this;
  }

  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): this {
    this.op(CANVAS2D_OP.QUADRATIC_CURVE_TO);
    this.putF64(cpx);
    this.putF64(cpy);
    this.putF64(x);
    this.putF64(y);
    return this;
  }

  bezierCurveTo(
    cp1x: number,
    cp1y: number,
    cp2x: number,
    cp2y: number,
    x: number,
    y: number,
  ): this {
    this.op(CANVAS2D_OP.BEZIER_CURVE_TO);
    this.putF64(cp1x);
    this.putF64(cp1y);
    this.putF64(cp2x);
    this.putF64(cp2y);
    this.putF64(x);
    this.putF64(y);
    return this;
  }

  rect(x: number, y: number, w: number, h: number): this {
    this.op(CANVAS2D_OP.RECT);
    this.putF64(x);
    this.putF64(y);
    this.putF64(w);
    this.putF64(h);
    return this;
  }

  roundRect(x: number, y: number, w: number, h: number, r: number): this {
    this.op(CANVAS2D_OP.ROUND_RECT);
    this.putF64(x);
    this.putF64(y);
    this.putF64(w);
    this.putF64(h);
    this.putF64(r);
    return this;
  }

  arc(cx: number, cy: number, radius: number, start: number, end: number, ccw = false): this {
    this.op(CANVAS2D_OP.ARC);
    this.putF64(cx);
    this.putF64(cy);
    this.putF64(radius);
    this.putF64(start);
    this.putF64(end);
    this.putU8(ccw ? 1 : 0);
    return this;
  }

  ellipse(
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    rotation: number,
    start: number,
    end: number,
    ccw = false,
  ): this {
    this.op(CANVAS2D_OP.ELLIPSE);
    this.putF64(cx);
    this.putF64(cy);
    this.putF64(rx);
    this.putF64(ry);
    this.putF64(rotation);
    this.putF64(start);
    this.putF64(end);
    this.putU8(ccw ? 1 : 0);
    return this;
  }

  arcTo(x1: number, y1: number, x2: number, y2: number, radius: number): this {
    this.op(CANVAS2D_OP.ARC_TO);
    this.putF64(x1);
    this.putF64(y1);
    this.putF64(x2);
    this.putF64(y2);
    this.putF64(radius);
    return this;
  }

  clearRect(x: number, y: number, w: number, h: number): this {
    this.op(CANVAS2D_OP.CLEAR_RECT);
    this.putF64(x);
    this.putF64(y);
    this.putF64(w);
    this.putF64(h);
    return this;
  }

  fillRect(x: number, y: number, w: number, h: number): this {
    this.op(CANVAS2D_OP.FILL_RECT);
    this.putF64(x);
    this.putF64(y);
    this.putF64(w);
    this.putF64(h);
    return this;
  }

  strokeRect(x: number, y: number, w: number, h: number): this {
    this.op(CANVAS2D_OP.STROKE_RECT);
    this.putF64(x);
    this.putF64(y);
    this.putF64(w);
    this.putF64(h);
    return this;
  }

  fill(evenOdd = false): this {
    this.op(CANVAS2D_OP.FILL);
    this.putU8(evenOdd ? 1 : 0);
    return this;
  }

  stroke(): this {
    this.op(CANVAS2D_OP.STROKE);
    return this;
  }

  clip(evenOdd = false): this {
    this.op(CANVAS2D_OP.CLIP);
    this.putU8(evenOdd ? 1 : 0);
    return this;
  }

  fillText(text: string, x: number, y: number, maxWidth?: number): this {
    this.op(CANVAS2D_OP.FILL_TEXT);
    this.putStr(text);
    this.putF64(x);
    this.putF64(y);
    if (maxWidth !== undefined) {
      this.putU8(1);
      this.putF64(maxWidth);
    } else {
      this.putU8(0);
    }
    return this;
  }

  strokeText(text: string, x: number, y: number, maxWidth?: number): this {
    this.op(CANVAS2D_OP.STROKE_TEXT);
    this.putStr(text);
    this.putF64(x);
    this.putF64(y);
    if (maxWidth !== undefined) {
      this.putU8(1);
      this.putF64(maxWidth);
    } else {
      this.putU8(0);
    }
    return this;
  }

  drawImageCanvas(
    srcHandle: bigint,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): this {
    this.op(CANVAS2D_OP.DRAW_IMAGE_CANVAS);
    this.putU64(srcHandle);
    this.putF64(sx);
    this.putF64(sy);
    this.putF64(sw);
    this.putF64(sh);
    this.putF64(dx);
    this.putF64(dy);
    this.putF64(dw);
    this.putF64(dh);
    return this;
  }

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
  ): this {
    this.op(CANVAS2D_OP.DRAW_IMAGE_RGBA);
    this.putU32(imgW);
    this.putU32(imgH);
    this.putBytes(rgba);
    this.putF64(sx);
    this.putF64(sy);
    this.putF64(sw);
    this.putF64(sh);
    this.putF64(dx);
    this.putF64(dy);
    this.putF64(dw);
    this.putF64(dh);
    return this;
  }

  resize(width: number, height: number): this {
    this.op(CANVAS2D_OP.RESIZE);
    this.putU32(width);
    this.putU32(height);
    return this;
  }
}

export interface FlushableNativeCanvas2D {
  readonly width: number;
  readonly height: number;
  flushCommands(cmdBytes: Uint8Array): number | bigint;
  revision(): number;
  measureText(text: string): number;
  getImageData(sx: number, sy: number, sw: number, sh: number): Uint8Array;
  putImageData(rgba: Uint8Array, w: number, h: number, dx: number, dy: number): void;
  encodePngDataUrl(): string;
  drawImageCanvas?(
    src: unknown,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
  uploadToKernel?(
    kernel: unknown,
    texId: number,
    revision: number,
    lastUploadedRev: number,
  ): number;
}

const BATCHED_OPS = new Set([
  'save',
  'restore',
  'setTransform',
  'resetTransform',
  'transform',
  'translate',
  'rotate',
  'scale',
  'setGlobalAlpha',
  'setGlobalCompositeOperation',
  'setFillColor',
  'setStrokeColor',
  'setFillLinearGradient',
  'setStrokeLinearGradient',
  'setFillRadialGradient',
  'setStrokeRadialGradient',
  'setLineWidth',
  'setLineCap',
  'setLineJoin',
  'setMiterLimit',
  'setLineDash',
  'setLineDashOffset',
  'setFont',
  'setTextAlign',
  'setTextBaseline',
  'beginPath',
  'pushPath',
  'popPath',
  'closePath',
  'moveTo',
  'lineTo',
  'quadraticCurveTo',
  'bezierCurveTo',
  'rect',
  'roundRect',
  'arc',
  'ellipse',
  'arcTo',
  'clearRect',
  'fillRect',
  'strokeRect',
  'fill',
  'stroke',
  'clip',
  'fillText',
  'strokeText',
  'drawImageRgba',
  'resize',
]);

/**
 * Wraps any Phase 1a `.node` `NativeCanvas2D` handle exposing `flushCommands(Uint8Array)` so
 * fine-grained 2D draw/state calls coalesce into one `FXC2` batch per readback/upload.
 */
export function createBatchedCanvas2DHandle<T extends FlushableNativeCanvas2D>(
  raw: T,
): T & {
  flush(): number;
} {
  const batch = new Canvas2DBatchEncoder(4096);
  const flush = (): number => {
    if (batch.pendingOps === 0) return raw.revision();
    const rev = Number(raw.flushCommands(batch.finish()));
    batch.reset();
    return rev;
  };
  return new Proxy(raw as T & { flush(): number }, {
    get(target, prop, receiver) {
      if (prop === 'flush') return flush;
      if (typeof prop === 'string' && BATCHED_OPS.has(prop)) {
        const encMethod = (batch as unknown as Record<string, (...a: unknown[]) => unknown>)[prop];
        if (typeof encMethod === 'function') {
          return (...args: unknown[]) => {
            encMethod.apply(batch, args);
          };
        }
      }
      const value = Reflect.get(target, prop, receiver);
      if (typeof value === 'function') {
        return (...args: unknown[]) => {
          flush();
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return value;
    },
  });
}
