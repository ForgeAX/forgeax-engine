import { describe, expect, it } from 'vitest';
import { meshVolume } from '../../geom';
import { box, cylinder, sphere, torus, transformShape } from '../build';
import { tessellate } from '../tessellate';
import type { Shape, Surface } from '../types';
import { validate } from '../validate';
import { deviation, must, skewPlacement, tessellationGap, zTurn } from './placement-support';

function checkExactMove(part: Shape) {
  const p = skewPlacement(0.7);
  const moved = must(transformShape(part, p));

  const report = validate(moved);
  expect(report.ok, JSON.stringify(report.issues)).toBe(true);
  expect(report.shells[0]?.euler).toBe(validate(part).shells[0]?.euler);

  expect(deviation(part, moved, p)).toBeLessThanOrEqual(1e-12);

  const t0 = must(tessellate(part));
  const t1 = must(tessellate(moved));
  const v0 = meshVolume(t0);
  const v1 = meshVolume(t1);
  expect(Math.abs(v1 - v0)).toBeLessThanOrEqual(1e-9 * Math.abs(v0));
  const turned = must(transformShape(part, zTurn(0.7)));
  expect(Math.abs(meshVolume(must(tessellate(turned))) - v0)).toBeLessThanOrEqual(
    1e-9 * Math.abs(v0),
  );
  expect(tessellationGap(t0, t1, p)).toBeLessThanOrEqual(1e-9);
  return moved;
}

describe('transformShape moves analytic and NURBS geometry exactly', () => {
  it('moves analytic primitives under a skew-axis placement', () => {
    for (const part of [
      must(box({ size: [1.5, 2, 0.8] })),
      must(cylinder({ radius: 0.6, height: 1.8 })),
      must(sphere({ radius: 0.9 })),
      must(torus({ major: 1.2, minor: 0.35 })),
    ]) {
      checkExactMove(part);
    }
  });

  it('moves a rational quarter-circle surface exactly and keeps its weights', () => {
    const s2 = Math.SQRT1_2;
    const arc: Surface = {
      kind: 'nurbs',
      surface: {
        degreeU: 2,
        degreeV: 1,
        points: [
          [
            [1, 0, 0],
            [1, 0, 1],
          ],
          [
            [1, 1, 0],
            [1, 1, 1],
          ],
          [
            [0, 1, 0],
            [0, 1, 1],
          ],
        ],
        weights: [
          [1, 1],
          [s2, s2],
          [1, 1],
        ],
        knotsU: [0, 0, 0, 1, 1, 1],
        knotsV: [0, 0, 1, 1],
      },
    };
    const base = must(box({ size: [1, 1, 1] }));
    const shape = { ...base, vertices: [], curves: [], surfaces: [arc] } as Shape;
    const p = skewPlacement(0.7);
    const moved = must(transformShape(shape, p));
    const movedSurface = moved.surfaces[0];
    if (movedSurface?.kind !== 'nurbs') throw new Error('expected a NURBS surface');
    expect(movedSurface.surface.weights).toEqual(arc.kind === 'nurbs' ? arc.surface.weights : []);
    expect(deviation(shape, moved, p)).toBeLessThanOrEqual(1e-12);

    // The rational midpoint sits on the unit circle in the source plane; a non-rational copy would not.
    const unweighted: Shape = {
      ...shape,
      surfaces: [
        {
          kind: 'nurbs',
          surface: {
            degreeU: arc.surface.degreeU,
            degreeV: arc.surface.degreeV,
            points: arc.surface.points,
            knotsU: arc.surface.knotsU,
            knotsV: arc.surface.knotsV,
          },
        },
      ],
    };
    expect(deviation(shape, unweighted, p)).toBeGreaterThan(1e-3);
  });

  it('falsifier: NURBS control points left unmoved are caught by the sample check', () => {
    const patch: Surface = {
      kind: 'nurbs',
      surface: {
        degreeU: 1,
        degreeV: 1,
        points: [
          [
            [0, 0, 0],
            [0, 1, 0],
          ],
          [
            [1, 0, 0],
            [1, 1, 0],
          ],
        ],
        knotsU: [0, 0, 1, 1],
        knotsV: [0, 0, 1, 1],
      },
    };
    const base = must(box({ size: [1, 1, 1] }));
    const part = { ...base, vertices: [], curves: [], surfaces: [patch] } as Shape;
    const p = skewPlacement(0.7);
    const moved = must(transformShape(part, p));
    const unmoved = { ...moved, surfaces: part.surfaces, curves: part.curves };
    expect(deviation(part, unmoved, p)).toBeGreaterThan(1e-3);
  });
});
