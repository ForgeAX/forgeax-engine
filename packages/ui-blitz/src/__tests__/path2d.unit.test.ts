import { describe, expect, it } from 'vitest';
import { type NativeCanvas2DHandle, NativeCanvasRenderingContext2D } from '../canvas2d.js';
import { ensureGlobalPath2D, NativePath2D } from '../path2d.js';

interface RecordedCall {
  readonly op: string;
  readonly args: readonly unknown[];
}

function createRecordingHandle(): {
  handle: NativeCanvas2DHandle;
  calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const rec =
    (op: string) =>
    (...args: unknown[]): void => {
      calls.push({ op, args });
    };
  const handle: NativeCanvas2DHandle = {
    width: 128,
    height: 128,
    revision: () => 1,
    resize: rec('resize'),
    save: rec('save'),
    restore: rec('restore'),
    setTransform: rec('setTransform'),
    resetTransform: rec('resetTransform'),
    transform: rec('transform'),
    translate: rec('translate'),
    rotate: rec('rotate'),
    scale: rec('scale'),
    setGlobalAlpha: rec('setGlobalAlpha'),
    setGlobalCompositeOperation: rec('setGlobalCompositeOperation'),
    setFillColor: rec('setFillColor'),
    setStrokeColor: rec('setStrokeColor'),
    setFillLinearGradient: rec('setFillLinearGradient'),
    setStrokeLinearGradient: rec('setStrokeLinearGradient'),
    setFillRadialGradient: rec('setFillRadialGradient'),
    setStrokeRadialGradient: rec('setStrokeRadialGradient'),
    setLineWidth: rec('setLineWidth'),
    setLineCap: rec('setLineCap'),
    setLineJoin: rec('setLineJoin'),
    setMiterLimit: rec('setMiterLimit'),
    setLineDash: rec('setLineDash'),
    setLineDashOffset: rec('setLineDashOffset'),
    setFont: rec('setFont'),
    setTextAlign: rec('setTextAlign'),
    setTextBaseline: rec('setTextBaseline'),
    beginPath: rec('beginPath'),
    pushPath: rec('pushPath'),
    popPath: rec('popPath'),
    closePath: rec('closePath'),
    moveTo: rec('moveTo'),
    lineTo: rec('lineTo'),
    quadraticCurveTo: rec('quadraticCurveTo'),
    bezierCurveTo: rec('bezierCurveTo'),
    rect: rec('rect'),
    roundRect: rec('roundRect'),
    arc: rec('arc'),
    ellipse: rec('ellipse'),
    arcTo: rec('arcTo'),
    clearRect: rec('clearRect'),
    fillRect: rec('fillRect'),
    strokeRect: rec('strokeRect'),
    fill: rec('fill'),
    stroke: rec('stroke'),
    clip: rec('clip'),
    drawImageCanvas: rec('drawImageCanvas'),
    drawImageRgba: rec('drawImageRgba'),
    measureText: () => 0,
    fillText: rec('fillText'),
    strokeText: rec('strokeText'),
    getImageData: () => new Uint8Array(0),
    encodePngDataUrl: () => '',
    putImageData: rec('putImageData'),
  };
  return { handle, calls };
}

describe('NativePath2D and Canvas2D Path2D/getTransform integration', () => {
  it('parses SVG path commands including M/m, L/l, H/h, V/v, C/c, S/s, Q/q, T/t, A/a, Z', () => {
    const d = 'M10 20 30-5h10v-5c1 2 3 4 5 6s4 2 6 0q2-4 4 0t4 0a10 5 0 0120 0Z';
    const path = new NativePath2D(d);
    const { handle, calls } = createRecordingHandle();
    path.replayInto(handle);

    const ops = calls.map((c) => c.op);
    expect(ops).toEqual([
      'moveTo',
      'lineTo',
      'lineTo',
      'lineTo',
      'bezierCurveTo',
      'bezierCurveTo',
      'quadraticCurveTo',
      'quadraticCurveTo',
      'ellipse',
      'closePath',
    ]);
    expect(calls[0]?.args).toEqual([10, 20]);
    expect(calls[1]?.args).toEqual([30, -5]);
    expect(calls[2]?.args).toEqual([40, -5]);
    expect(calls[3]?.args).toEqual([40, -10]);
    // Smooth cubic reflects previous cp2 (43, -6) across (45, -4) -> (47, -2)
    expect(calls[5]?.args).toEqual([47, -2, 49, -2, 51, -4]);
    // Smooth quadratic reflects previous cp (53, -8) across (55, -4) -> (57, 0)
    expect(calls[7]?.args).toEqual([57, 0, 59, -4]);
    // Elliptical arc from (59, -4) to (79, -4) with rx=10, ry=5 -> center (69, -4)
    expect(calls[8]?.args[0]).toBeCloseTo(69, 6);
    expect(calls[8]?.args[1]).toBeCloseTo(-4, 6);
    expect(calls[8]?.args[2]).toBeCloseTo(10, 6);
    expect(calls[8]?.args[3]).toBeCloseTo(5, 6);
  });

  it('clones paths and supports addPath with a 2D affine transform', () => {
    const inner = new NativePath2D();
    inner.rect(0, 0, 10, 20);
    inner.roundRect(1, 2, 8, 6, [3, 3, 0, 0]);

    const outer = new NativePath2D(inner);
    outer.addPath(inner, { a: 2, b: 0, c: 0, d: 3, e: 15, f: 25 });

    const { handle, calls } = createRecordingHandle();
    outer.replayInto(handle);

    expect(calls.map((c) => c.op)).toEqual([
      'rect',
      'roundRect',
      'save',
      'transform',
      'rect',
      'roundRect',
      'restore',
    ]);
    expect(calls[3]?.args).toEqual([2, 0, 0, 3, 15, 25]);
  });

  it('preserves context current path via pushPath/popPath on fill/stroke/clip(path)', () => {
    const { handle, calls } = createRecordingHandle();
    const ctx = new NativeCanvasRenderingContext2D({}, handle);
    const p = new NativePath2D();
    p.arc(12, 14, 5, 0, Math.PI * 2);

    ctx.fill(p, 'evenodd');
    ctx.stroke(p);
    ctx.clip(p, 'nonzero');

    expect(calls.map((c) => c.op)).toEqual([
      'pushPath',
      'arc',
      'fill',
      'popPath',
      'pushPath',
      'arc',
      'stroke',
      'popPath',
      'pushPath',
      'arc',
      'clip',
      'popPath',
    ]);
    expect(calls[2]?.args).toEqual([true]);
    expect(calls[10]?.args).toEqual([false]);
  });

  it('tracks getTransform() and filter across transforms and save/restore', () => {
    const { handle } = createRecordingHandle();
    const ctx = new NativeCanvasRenderingContext2D({}, handle);

    expect(ctx.getTransform().isIdentity).toBe(true);
    expect(ctx.filter).toBe('none');

    ctx.save();
    ctx.filter = 'blur(4px)';
    ctx.translate(10, 20);
    ctx.scale(2, 3);
    const m = ctx.getTransform();
    expect(m.a).toBeCloseTo(2);
    expect(m.d).toBeCloseTo(3);
    expect(m.e).toBeCloseTo(10);
    expect(m.f).toBeCloseTo(20);
    expect(m.m41).toBeCloseTo(10);
    expect(m.m42).toBeCloseTo(20);
    expect(m.isIdentity).toBe(false);

    ctx.restore();
    expect(ctx.getTransform().isIdentity).toBe(true);
    expect(ctx.filter).toBe('none');
  });

  it('ensureGlobalPath2D installs only when undefined and never overrides existing global', () => {
    const g = globalThis as { Path2D?: unknown };
    const prev = g.Path2D;
    try {
      const sentinel = class CustomPath2D {};
      g.Path2D = sentinel;
      ensureGlobalPath2D();
      expect(g.Path2D).toBe(sentinel);

      delete g.Path2D;
      ensureGlobalPath2D();
      expect(g.Path2D).toBe(NativePath2D);
    } finally {
      if (prev === undefined) {
        delete g.Path2D;
      } else {
        g.Path2D = prev;
      }
    }
  });
});
