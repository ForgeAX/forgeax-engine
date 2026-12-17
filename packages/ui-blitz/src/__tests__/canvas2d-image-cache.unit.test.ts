import { afterEach, describe, expect, it } from 'vitest';
import {
  clearDecodedImageCanvasCache,
  type NativeCanvas2DConstructor,
  type NativeCanvas2DHandle,
  NativeCanvasRenderingContext2D,
} from '../canvas2d.js';

function createMockCanvasHarness() {
  const created: Array<{ w: number; h: number; disposed: boolean; putCount: number }> = [];
  const calls: Array<{ op: string; w?: number; h?: number }> = [];

  const makeHandle = (w: number, h: number): NativeCanvas2DHandle => {
    const rec = { w, h, disposed: false, putCount: 0 };
    created.push(rec);
    return {
      get width() {
        return rec.w;
      },
      get height() {
        return rec.h;
      },
      revision: () => 1,
      resize: (nw: number, nh: number) => {
        rec.w = nw;
        rec.h = nh;
      },
      dispose: () => {
        rec.disposed = true;
      },
      save: () => {},
      restore: () => {},
      setTransform: () => {},
      resetTransform: () => {},
      transform: () => {},
      translate: () => {},
      rotate: () => {},
      scale: () => {},
      setGlobalAlpha: () => {},
      setGlobalCompositeOperation: () => {},
      setFillColor: () => {},
      setStrokeColor: () => {},
      setFillLinearGradient: () => {},
      setStrokeLinearGradient: () => {},
      setFillRadialGradient: () => {},
      setStrokeRadialGradient: () => {},
      setLineWidth: () => {},
      setLineCap: () => {},
      setLineJoin: () => {},
      setMiterLimit: () => {},
      setLineDash: () => {},
      setLineDashOffset: () => {},
      setFont: () => {},
      setTextAlign: () => {},
      setTextBaseline: () => {},
      beginPath: () => {},
      closePath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      quadraticCurveTo: () => {},
      bezierCurveTo: () => {},
      rect: () => {},
      roundRect: () => {},
      arc: () => {},
      ellipse: () => {},
      arcTo: () => {},
      clearRect: () => {},
      fillRect: () => {},
      strokeRect: () => {},
      fill: () => {},
      stroke: () => {},
      clip: () => {},
      fillText: () => {},
      strokeText: () => {},
      measureText: () => 0,
      drawImageCanvas: (src: NativeCanvas2DHandle) => {
        calls.push({ op: 'drawImageCanvas', w: src.width, h: src.height });
      },
      drawImageRgba: (_rgba: Uint8Array, iw: number, ih: number) => {
        calls.push({ op: 'drawImageRgba', w: iw, h: ih });
      },
      putImageData: () => {
        rec.putCount += 1;
      },
      getImageData: (x: number, y: number, w: number, h: number) =>
        new Uint8Array(Math.max(0, w * h * 4 + (x & 0) + (y & 0))),
      encodePngDataUrl: () => 'data:,',
    } as unknown as NativeCanvas2DHandle;
  };

  class MockCanvasCtor {
    constructor(w: number, h: number) {
      // biome-ignore lint/correctness/noConstructorReturn: mock constructor returns stub handle
      return makeHandle(w, h);
    }
  }
  const Ctor = MockCanvasCtor as unknown as NativeCanvas2DConstructor;

  const targetHandle = makeHandle(512, 512);
  const ctx = new NativeCanvasRenderingContext2D({ width: 512, height: 512 }, targetHandle, Ctor);
  // Exclude the target canvas handle itself from backing counts.
  created.length = 0;

  return { ctx, created, calls };
}

function makeFakeImageBitmap(w: number, h: number) {
  const img = {
    width: w,
    height: h,
    data: new Uint8Array(w * h * 4),
    close() {
      img.data = new Uint8Array(0);
    },
  };
  return img;
}

describe('NativeCanvasRenderingContext2D decodedImageCanvasCache', () => {
  afterEach(() => {
    clearDecodedImageCanvasCache();
  });

  it('does not allocate a Rust Canvas2D backing for one-shot drawImage calls', () => {
    const { ctx, created, calls } = createMockCanvasHarness();
    for (let i = 0; i < 40; i++) {
      const bmp = makeFakeImageBitmap(512, 512);
      ctx.drawImage(bmp, 0, 0);
    }
    expect(created.length).toBe(0);
    expect(calls.length).toBe(40);
    expect(calls.every((c) => c.op === 'drawImageRgba')).toBe(true);
  });

  it('promotes repeated drawImage of the same image on 2nd draw and reuses it', () => {
    const { ctx, created, calls } = createMockCanvasHarness();
    const bmp = makeFakeImageBitmap(256, 256);

    ctx.drawImage(bmp, 0, 0);
    expect(created.length).toBe(0);
    expect(calls[0]?.op).toBe('drawImageRgba');

    ctx.drawImage(bmp, 0, 0);
    expect(created.length).toBe(1);
    expect(created[0]?.putCount).toBe(1);
    expect(calls[1]?.op).toBe('drawImageCanvas');

    ctx.drawImage(bmp, 0, 0);
    expect(created.length).toBe(1);
    expect(calls[2]?.op).toBe('drawImageCanvas');
  });

  it('evicts and disposes oldest backings when exceeding the 16 MiB LRU cache budget', () => {
    const { ctx, created } = createMockCanvasHarness();
    // Each 1024x1024 image is 4 MiB; promoting 6 of them = 24 MiB > 16 MiB cap -> at least 2 evicted.
    for (let i = 0; i < 6; i++) {
      const bmp = makeFakeImageBitmap(1024, 1024);
      ctx.drawImage(bmp, 0, 0);
      ctx.drawImage(bmp, 0, 0);
    }
    expect(created.length).toBe(6);
    const live = created.filter((c) => !c.disposed);
    const disposed = created.filter((c) => c.disposed);
    expect(live.length).toBeLessThanOrEqual(4);
    expect(disposed.length).toBeGreaterThanOrEqual(2);
  });

  it('disposes cached backing when image pixel data is replaced or closed', () => {
    const { ctx, created } = createMockCanvasHarness();
    const bmp = makeFakeImageBitmap(256, 256);
    ctx.drawImage(bmp, 0, 0);
    ctx.drawImage(bmp, 0, 0);
    expect(created.length).toBe(1);
    expect(created[0]?.disposed).toBe(false);

    bmp.close();
    ctx.drawImage(bmp, 0, 0);
    expect(created[0]?.disposed).toBe(true);
  });
});
