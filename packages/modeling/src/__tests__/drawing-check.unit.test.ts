import { describe, expect, it } from 'vitest';
import { model } from '../edit/index';
import {
  attachDrawing,
  compareLines,
  type Drawing,
  type DrawingCheckOptions,
  type DrawingItem,
  maskIoU,
  silhouetteIoU,
} from '../recipes/index';

const square = (h: number, du = 0): [number, number][] => [
  [-h + du, -h],
  [h + du, -h],
  [h + du, h],
  [-h + du, h],
];

function boxModel() {
  const m = model();
  m.box({ size: [1, 1, 1] });
  // The box's top edge along z on the +x side, seen as a horizontal line in the right view.
  m.featureLine({
    name: 'edge',
    curve: {
      degree: 1,
      points: [
        [0.5, 0.5, -0.5],
        [0.5, 0.5, 0.5],
      ],
      knots: [0, 0, 1, 1],
    },
  });
  return m;
}

const views: Drawing['views'] = [
  { id: 'front', ortho: 'front' },
  { id: 'side', ortho: 'right' },
  { id: 'z0', section: { axis: 'z', at: 0 } },
];

function drawing(items: DrawingItem[]): Drawing {
  return { name: 'box sheet', views, items };
}

function findings(items: DrawingItem[], drawingOptions: true | DrawingCheckOptions = true) {
  const m = boxModel();
  expect(attachDrawing(m, drawing(items)).status).toBe('ok');
  return m
    .validate({ drawing: drawingOptions })
    .issues.filter((i) => i.code === 'drawing')
    .map((i) => i.detail);
}

describe('validate({ drawing })', () => {
  it('maskIoU counts overlap and each side alone', () => {
    const a = new Uint8Array([1, 1, 0, 0]);
    const b = new Uint8Array([0, 1, 1, 0]);
    const r = maskIoU(a, b);
    expect(r.ok && r.value).toEqual({ iou: 1 / 3, onlyA: 1, onlyB: 1 });
    expect(
      maskIoU(new Uint8Array(2), new Uint8Array(2)).ok &&
        maskIoU(new Uint8Array(2), new Uint8Array(2)),
    ).toMatchObject({ value: { iou: 1 } });
    expect(maskIoU(a, new Uint8Array(3)).ok).toBe(false);
  });

  it('compareLines measures max, back, and coverage directly without threshold gating', () => {
    const measured = compareLines(
      [
        [0.6, 0.5],
        [-0.6, 0.5],
      ],
      [
        [0.5, 0.5],
        [-0.5, 0.5],
      ],
      { reach: 0.05 },
    );
    expect(measured.max).toBeCloseTo(0, 12);
    expect(measured.back).toBeCloseTo(0, 12);
    expect(measured.coverage).toBeCloseTo(5 / 6, 6);
  });

  it('silhouetteIoU rasterises a session or its snapshot against a drawn outline', () => {
    const m = boxModel();
    const fit = silhouetteIoU(m, 'front', square(0.5), 0.005);
    const big = silhouetteIoU(m.snapshot(), 'front', square(0.6), 0.005);
    if (!fit.ok || !big.ok) throw new Error('iou');
    expect(fit.value.iou).toBeGreaterThan(0.98);
    expect(big.value.iou).toBeCloseTo(1 / 1.44, 2);
    expect(big.value.onlyB).toBe(0);
  });

  it('passes a drawing that matches the state under explicit tolerances and thresholds', () => {
    expect(
      findings(
        [
          {
            id: 'outline',
            view: 'front',
            role: 'silhouette',
            kind: 'curve',
            closed: true,
            curve: { kind: 'polyline', points: square(0.5) },
            tolerance: 0.005,
          },
          {
            id: 'cut',
            view: 'z0',
            role: 'section',
            kind: 'curve',
            closed: true,
            curve: { kind: 'polyline', points: square(0.5) },
            tolerance: 0.002,
          },
          {
            id: 'edge@side',
            view: 'side',
            role: 'feature',
            link: 'edge',
            kind: 'curve',
            curve: {
              kind: 'polyline',
              points: [
                [0.5, 0.5],
                [-0.5, 0.5],
              ],
            },
            tolerance: 0.002,
          },
          { id: 'a', view: 'side', role: 'package', kind: 'point', at: [-0.5, 0] },
          { id: 'b', view: 'side', role: 'package', kind: 'point', at: [0.5, 0] },
          {
            id: 'length',
            view: 'side',
            role: 'package',
            kind: 'dimension',
            measure: 'distance',
            refs: ['a', 'b'],
            value: 1,
            tolerance: 0.002,
          },
        ],
        { minIoU: 0.93, coverage: 0.98 },
      ),
    ).toEqual([]);
  });

  it('does not invent default IoU, coverage, or 2mm tolerances when omitted, while still reporting missing targets', () => {
    const unlabeled: DrawingItem[] = [
      {
        id: 'outline',
        view: 'front',
        role: 'silhouette',
        kind: 'curve',
        closed: true,
        curve: { kind: 'polyline', points: square(0.65) },
      },
      {
        id: 'cut',
        view: 'z0',
        role: 'section',
        kind: 'curve',
        closed: true,
        curve: { kind: 'polyline', points: square(0.5, 0.005) },
      },
      {
        id: 'edge@side',
        view: 'side',
        role: 'feature',
        link: 'edge',
        kind: 'curve',
        curve: {
          kind: 'polyline',
          points: [
            [0.6, 0.505],
            [-0.6, 0.505],
          ],
        },
      },
      {
        id: 'lost@side',
        view: 'side',
        role: 'feature',
        link: 'missing',
        kind: 'curve',
        curve: {
          kind: 'polyline',
          points: [
            [0, 0],
            [0.1, 0],
          ],
        },
      },
      { id: 'a', view: 'side', role: 'package', kind: 'point', at: [-0.5, 0] },
      { id: 'b', view: 'side', role: 'package', kind: 'point', at: [0.5, 0] },
      {
        id: 'length',
        view: 'side',
        role: 'package',
        kind: 'dimension',
        measure: 'distance',
        refs: ['a', 'b'],
        value: 1.1,
      },
    ];
    // Without explicit thresholds or item tolerances, only deterministic missing targets are flagged.
    expect(findings(unlabeled)).toEqual([
      {
        check: 'feature',
        drawing: 'box sheet',
        item: 'lost@side',
        view: 'side',
      },
    ]);
    // A section view that misses the geometry is still flagged without a fabricated tolerance.
    const m = boxModel();
    expect(
      attachDrawing(m, {
        name: 'miss sheet',
        views: [{ id: 'z5', section: { axis: 'z', at: 5 } }],
        items: [
          {
            id: 'cut-miss',
            view: 'z5',
            role: 'section',
            kind: 'curve',
            closed: true,
            curve: { kind: 'polyline', points: square(0.5) },
          },
        ],
      }).status,
    ).toBe('ok');
    expect(
      m
        .validate({ drawing: true })
        .issues.filter((i) => i.code === 'drawing')
        .map((i) => i.detail),
    ).toEqual([
      {
        check: 'section',
        drawing: 'miss sheet',
        item: 'cut-miss',
        view: 'z5',
      },
    ]);
  });

  it('rejects invalid drawing check options deterministically', () => {
    const m = boxModel();
    for (const bad of [{ minIoU: 1.5 }, { minIoU: -0.1 }, { coverage: 1.2 }, { reach: 0 }]) {
      const report = m.validate({ drawing: bad });
      expect(report.pass).toBe(false);
      expect(report.issues).toContainEqual(
        expect.objectContaining({
          code: 'drawing',
          severity: 'error',
          detail: expect.objectContaining({ check: 'options' }),
        }),
      );
    }
  });

  it('reports each check that a drawing falsifies when explicit tolerances/thresholds are set', () => {
    const got = findings(
      [
        {
          id: 'outline',
          view: 'front',
          role: 'silhouette',
          kind: 'curve',
          closed: true,
          curve: { kind: 'polyline', points: square(0.65) },
        },
        {
          id: 'cut',
          view: 'z0',
          role: 'section',
          kind: 'curve',
          closed: true,
          curve: { kind: 'polyline', points: square(0.5, 0.005) },
          tolerance: 0.002,
        },
        {
          id: 'edge@side',
          view: 'side',
          role: 'feature',
          link: 'edge',
          kind: 'curve',
          curve: {
            kind: 'polyline',
            points: [
              [0.5, 0.505],
              [-0.5, 0.505],
            ],
          },
          tolerance: 0.002,
        },
        {
          id: 'lost@side',
          view: 'side',
          role: 'feature',
          link: 'missing',
          kind: 'curve',
          curve: {
            kind: 'polyline',
            points: [
              [0, 0],
              [0.1, 0],
            ],
          },
        },
        { id: 'a', view: 'side', role: 'package', kind: 'point', at: [-0.5, 0] },
        { id: 'b', view: 'side', role: 'package', kind: 'point', at: [0.5, 0] },
        {
          id: 'length',
          view: 'side',
          role: 'package',
          kind: 'dimension',
          measure: 'distance',
          refs: ['a', 'b'],
          value: 1.1,
          tolerance: 0.002,
        },
      ],
      { minIoU: 0.93, coverage: 0.98 },
    );
    const by = (item: string) => got.find((d) => d.item === item);
    expect(by('outline')).toMatchObject({ check: 'silhouette' });
    expect(by('outline')?.iou as number).toBeLessThan(0.93);
    expect(by('cut')).toMatchObject({ check: 'section', tolerance: 0.002 });
    expect(by('cut')?.max as number).toBeCloseTo(0.005, 3);
    expect(by('edge@side')).toMatchObject({ check: 'feature', tolerance: 0.002 });
    expect(by('edge@side')?.max as number).toBeCloseTo(0.005, 4);
    expect(by('lost@side')).toEqual({
      check: 'feature',
      drawing: 'box sheet',
      item: 'lost@side',
      view: 'side',
    });
    expect(by('length')).toMatchObject({ check: 'dimension', value: 1.1, tolerance: 0.002 });
    expect(by('length')?.measured as number).toBeCloseTo(1, 12);
    expect(got.length).toBe(5);
  });

  it('compares a feature line over the span it shares with the drawing', () => {
    // Drawn 10 cm past each end of the 3D line: a declared inset passes, an undeclared one fails explicit coverage.
    const long = (inset?: number, opts: true | DrawingCheckOptions = { coverage: 0.98 }) =>
      findings(
        [
          {
            id: 'edge@side',
            view: 'side',
            role: 'feature',
            link: 'edge',
            kind: 'curve',
            curve: {
              kind: 'polyline',
              points: [
                [0.6, 0.5],
                [-0.6, 0.5],
              ],
            },
            tolerance: 0.002,
            ...(inset === undefined ? {} : { inset }),
          },
        ],
        opts,
      );
    expect(long(0.1)).toEqual([]);
    expect(long(undefined, true)).toEqual([]);
    expect(long()[0]?.coverage as number).toBeCloseTo(1 / 1.2, 1);
  });

  it('guards the shared span with explicit coverage, and takes designed insets explicitly', () => {
    const run = (
      z0: number,
      z1: number,
      item: Partial<DrawingItem> = {},
      drawingOptions: true | DrawingCheckOptions = { coverage: 0.98 },
    ) => {
      const m = model();
      m.box({ size: [1, 1, 1] });
      m.featureLine({
        name: 'edge',
        curve: {
          degree: 1,
          points: [
            [0.5, 0.5, z0],
            [0.5, 0.5, z1],
          ],
          knots: [0, 0, 1, 1],
        },
      });
      attachDrawing(
        m,
        drawing([
          {
            id: 'edge@side',
            view: 'side',
            role: 'feature',
            link: 'edge',
            kind: 'curve',
            curve: {
              kind: 'polyline',
              points: [
                [0.5, 0.5],
                [-0.5, 0.5],
              ],
            },
            tolerance: 0.002,
            ...item,
          } as DrawingItem,
        ]),
      );
      return m
        .validate({ drawing: drawingOptions })
        .issues.filter((i) => i.code === 'drawing')
        .map((i) => i.detail);
    };
    // The 3D line stops 20 % short: without coverage option it is not gated; with explicit coverage it fails.
    expect(run(-0.5, 0.3, {}, true)).toEqual([]);
    const short = run(-0.5, 0.3);
    expect(short[0]).toMatchObject({ check: 'feature', item: 'edge@side' });
    expect(short[0]?.coverage as number).toBeCloseTo(0.8, 1);
    // Inset 5 mm at each end of a 1 m line passes when the drawing declares it (inset 6 mm).
    expect(run(-0.495, 0.495, { inset: 0.006 } as Partial<DrawingItem>)).toEqual([]);
  });

  it('measures a 3-point angle at its vertex, and fails it rotated 2 degrees at a 1 degree tolerance', () => {
    const deg = Math.PI / 180;
    const angle = (rotate: number): DrawingItem[] => [
      { id: 'G1', view: 'side', role: 'pivot', kind: 'point', at: [0.5, 0] },
      { id: 'M2', view: 'side', role: 'pivot', kind: 'point', at: [0, 0] },
      {
        id: 'G2',
        view: 'side',
        role: 'pivot',
        kind: 'point',
        at: [Math.cos(60 * deg + rotate), Math.sin(60 * deg + rotate)],
      },
      {
        id: 'mu',
        view: 'side',
        role: 'linkage',
        kind: 'dimension',
        measure: 'angle',
        refs: ['G1', 'M2', 'G2'],
        value: 60 * deg,
        tolerance: deg,
      },
    ];
    expect(findings(angle(0))).toEqual([]);
    const off = findings(angle(2 * deg));
    expect(off[0]).toMatchObject({ check: 'dimension', item: 'mu' });
    expect(off[0]?.measured as number).toBeCloseTo(62 * deg, 9);
  });

  it('counts a cut only against the drawn piece whose span it falls in', () => {
    // Only the top half of the section is drawn: the cut's lower half answers to no piece.
    const top: [number, number][] = [
      [0.5, 0],
      [0.5, 0.5],
      [-0.5, 0.5],
      [-0.5, 0],
    ];
    expect(
      findings([
        {
          id: 'half',
          view: 'z0',
          role: 'section',
          kind: 'curve',
          curve: { kind: 'polyline', points: top },
          tolerance: 0.002,
        },
      ]),
    ).toEqual([]);
  });
});
