import { describe, expect, it } from 'vitest';
import type { ColorImage } from '../tools/image-metrics';
import { readPng } from '../tools/image-metrics';
import { checkReferenceOptions, readReference } from '../tools/visual-reference';

type Rect = readonly [number, number, number, number];

/** A cream sheet with dark rectangles; `clear` rectangles are painted back to the background. */
function sheet(
  width: number,
  height: number,
  fill: readonly Rect[],
  clear: readonly Rect[] = [],
): ColorImage {
  const rgb = new Float32Array(width * height * 3).fill(0.95);
  const paint = (r: Rect, value: number) => {
    for (let y = r[1]; y < r[3]; y++)
      for (let x = r[0]; x < r[2]; x++)
        rgb.fill(value, (y * width + x) * 3, (y * width + x) * 3 + 3);
  };
  for (const r of fill) paint(r, 0.2);
  for (const r of clear) paint(r, 0.95);
  return { width, height, rgb };
}

/**
 * A 0.4 x 0.8 x 1.2 m box drawn as front (40 x 80 px), right (120 x 80 px) and top (40 x 120 px)
 * panels behind thin rules, with caption marks above each view.
 */
const BOX_SHEET = () =>
  sheet(
    600,
    200,
    [
      [80, 60, 120, 140],
      [240, 60, 360, 140],
      [480, 40, 520, 160],
      [199, 0, 201, 200],
      [399, 0, 401, 200],
      [90, 8, 110, 14],
      [290, 8, 310, 14],
      [490, 8, 510, 14],
    ],
    [],
  );

describe('model.reference sheet intake', () => {
  it('splits at the rules, drops captions and scales the views to one object', () => {
    const read = readReference(BOX_SHEET(), { height: 0.8 });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const { report, images } = read.value;
    expect(report.split).toBe('separators');
    expect(report.size).toEqual({ x: 0.4, y: 0.8, z: 1.2 });
    expect(report.disagreements).toEqual([]);
    expect(report.views.map((v) => [v.view, v.bbox, v.extent])).toEqual([
      ['front', [80, 60, 120, 140], [0.4, 0.8]],
      ['right', [240, 60, 360, 140], [1.2, 0.8]],
      ['top', [480, 40, 520, 160], [0.4, 1.2]],
    ]);
    expect(report.views.every((v) => v.dropped.parts === 1 && v.coverage === 1)).toBe(true);
    expect(images.map(([view]) => view)).toEqual(['front', 'right', 'top']);
    const front = readPng((images[0] as (typeof images)[number])[1]);
    expect([front.image.width, front.image.height]).toEqual([40, 80]);
    expect(front.alpha.every((a) => a === 255)).toBe(true);
  });

  it('erases a ground line that overhangs a wide-based subject and keeps a plinth', () => {
    // A boot-like subject: its sole spans two thirds of the drawn ground line under it.
    const lined = readReference(
      sheet(200, 200, [
        [60, 60, 140, 150],
        [40, 150, 160, 152],
      ]),
      {
        views: ['front'],
        height: 0.9,
      },
    );
    expect(lined.ok).toBe(true);
    if (!lined.ok) return;
    expect(lined.value.report.views[0]?.groundRows).toBe(2);
    expect(lined.value.report.views[0]?.extent[0]).toBeCloseTo(0.8, 6);
    // The same outline with a six-row base of its own: the rows above the foot are as wide.
    const plinth = readReference(
      sheet(200, 200, [
        [60, 60, 140, 146],
        [40, 146, 160, 152],
      ]),
      {
        views: ['front'],
        height: 0.92,
      },
    );
    expect(plinth.ok).toBe(true);
    if (!plinth.ok) return;
    expect(plinth.value.report.views[0]?.groundRows).toBe(0);
    expect(plinth.value.report.views[0]?.extent[0]).toBeCloseTo(1.2, 6);
  });

  it('erases the overhang of a waterline drawn above the keels', () => {
    // Twin hulls 100 px across whose keels reach 6 rows below a two-row line drawn 20 px past each side.
    const image = sheet(240, 200, [
      [70, 60, 170, 140],
      [80, 140, 100, 146],
      [140, 140, 160, 146],
      [50, 138, 190, 140],
    ]);
    const read = readReference(image, { views: ['front'], height: 0.86 });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.report.views[0]?.groundRows).toBe(2);
    expect(read.value.report.views[0]?.extent[0]).toBeCloseTo(1.0, 6);
    expect(read.value.report.views[0]?.extent[1]).toBeCloseTo(0.86, 6);
  });

  it('traces a part counter-clockwise from the ground line and a hole clockwise', () => {
    const image = sheet(200, 200, [[50, 40, 150, 160]], [[80, 80, 120, 120]]);
    const read = readReference(image, { views: ['front'], height: 1.2 });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const [outer, hole] = read.value.report.views[0]?.outlines ?? [];
    const signed = (points: readonly (readonly [number, number])[]) =>
      points.reduce((sum, p, i) => {
        const q = points[(i + 1) % points.length] as readonly [number, number];
        return sum + (p[0] * q[1] - q[0] * p[1]) / 2;
      }, 0);
    expect(outer?.hole).toBe(false);
    expect(outer?.points).toHaveLength(4);
    expect(signed(outer?.points ?? [])).toBeCloseTo(1.0 * 1.2, 6);
    expect(Math.min(...(outer?.points ?? []).map((p) => p[1]))).toBe(0);
    expect(Math.max(...(outer?.points ?? []).map((p) => p[0]))).toBeCloseTo(0.5, 6);
    expect(hole?.hole).toBe(true);
    expect(signed(hole?.points ?? [])).toBeCloseTo(-0.4 * 0.4, 6);
    expect(read.value.images[0]?.[1]).toBeDefined();
    const keyed = readPng((read.value.images[0] as readonly [string, Uint8Array])[1]);
    expect(keyed.alpha[40 * 100 + 50]).toBe(0);
  });

  it('reports an axis two views measure differently and keeps the first view', () => {
    const image = sheet(600, 200, [
      [80, 60, 120, 140],
      [240, 60, 360, 140],
      [480, 50, 520, 150],
      [199, 0, 201, 200],
      [399, 0, 401, 200],
    ]);
    const read = readReference(image, { height: 0.8 });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.report.size.z).toBe(1.2);
    expect(read.value.report.disagreements).toEqual([
      { axis: 'z', lengths: { right: 1.2, top: 1 }, spread: 0.16667 },
    ]);
  });

  it('splits at the widest gutters without rules and keeps a detached part', () => {
    const image = sheet(600, 200, [
      [80, 60, 120, 140],
      [130, 100, 140, 140],
      [240, 60, 360, 140],
      [480, 40, 520, 160],
    ]);
    const read = readReference(image, { height: 0.8 });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    expect(read.value.report.split).toBe('gutters');
    expect(read.value.report.views[0]?.bbox).toEqual([80, 60, 140, 140]);
    expect(read.value.report.views[0]?.outlines).toHaveLength(2);
  });

  it('drops a detached remnant of a ruled line under a subject', () => {
    const image = sheet(200, 200, [
      [60, 40, 140, 150],
      [70, 190, 180, 192],
    ]);
    const read = readReference(image, { views: ['front'], height: 1.1 });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const view = read.value.report.views[0];
    expect(view?.bbox).toEqual([60, 40, 140, 150]);
    expect(view?.dropped.parts).toBe(1);
  });

  it('fails closed on a blank panel, a missing panel and a plan view alone', () => {
    const blank = readReference(sheet(600, 200, [[80, 60, 120, 140]]), {
      panels: [
        [0, 0, 200, 200],
        [200, 0, 400, 200],
        [400, 0, 600, 200],
      ],
    });
    expect(blank.ok ? undefined : blank.error.code).toBe('view-empty');
    const single = readReference(sheet(600, 200, [[80, 60, 120, 140]]));
    expect(single.ok ? undefined : single.error.code).toBe('panels-not-found');
    const plan = readReference(sheet(200, 200, [[50, 40, 150, 160]]), { views: ['top'] });
    expect(plan.ok ? undefined : plan.error.code).toBe('scale-unresolved');
  });

  it('rejects malformed options', () => {
    expect(checkReferenceOptions({ views: ['front', 'front'] })).toBeDefined();
    expect(checkReferenceOptions({ height: 0 })).toBeDefined();
    expect(checkReferenceOptions({ panels: [[0, 0, 10, 10]] })).toBeDefined();
    expect(checkReferenceOptions({ views: ['top'], panels: [[0, 0, 10, 10]] })).toBeUndefined();
  });
});
