import { describe, expect, it } from 'vitest';
import { EditMesh } from '../../mesh';
import { qualityOf } from './helpers/quality';

describe('quad scaled Jacobian on known face shapes', () => {
  it.each([
    {
      shape: 'square',
      positions: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 1],
      ],
      expected: 1,
    },
    {
      shape: 'equilateral triangle',
      positions: [
        [0, 0],
        [1, 0],
        [0.5, Math.sqrt(3) / 2],
      ],
      expected: Math.sin(Math.PI / 3),
    },
    {
      shape: 'rhombus',
      positions: [
        [0, 0],
        [1, 0],
        [1.5, Math.sqrt(3) / 2],
        [0.5, Math.sqrt(3) / 2],
      ],
      expected: Math.sin(Math.PI / 3),
    },
    {
      shape: 'coincident corners',
      positions: [
        [0, 0],
        [1, 0],
        [1, 1],
        [0, 0],
      ],
      expected: 0,
    },
  ])('measures a $shape', ({ positions, expected }) => {
    const mesh = new EditMesh();
    expect(
      mesh.addFace(positions.map(([x, y]) => mesh.addVertex(x as number, y as number, 0))).ok,
    ).toBe(true);
    const measured = qualityOf(mesh).scaledJacobian;
    expect(measured.min).toBeCloseTo(expected, 12);
    expect(measured.mean).toBeCloseTo(expected, 12);
  });

  it('preserves the negative sign of an inverted corner', () => {
    const mesh = new EditMesh();
    const corners = [
      [3, 0],
      [5, 2],
      [5, 0],
      [3, 1.5],
    ].map(([x, y]) => mesh.addVertex(x as number, y as number, 0));
    expect(mesh.addFace(corners).ok).toBe(true);
    expect(qualityOf(mesh).scaledJacobian.min).toBeLessThan(0);
  });

  it('classifies tiny triangle/quad elements as degenerate in the summary', () => {
    const mesh = new EditMesh();
    const triangle = [mesh.addVertex(0, 0, 0), mesh.addVertex(1, 0, 0), mesh.addVertex(0, 1, 0)];
    expect(mesh.addFace(triangle).ok).toBe(true);
    const tinySquare = [
      mesh.addVertex(2, 0, 0),
      mesh.addVertex(2 + 1e-8, 0, 0),
      mesh.addVertex(2 + 1e-8, 1e-8, 0),
      mesh.addVertex(2, 1e-8, 0),
    ];
    expect(mesh.addFace(tinySquare).ok).toBe(true);

    const local = qualityOf(mesh).scaledJacobian;
    // The right triangle contributes sin(45 degrees), the tiny square contributes zero.
    expect(local.min).toBe(0);
    expect(local.mean).toBeCloseTo(Math.SQRT1_2 / 2, 12);
  });

  it('uses all mesh positions for the bounds even when a vertex is unused', () => {
    const mesh = new EditMesh();
    const triangle = [mesh.addVertex(0, 0, 0), mesh.addVertex(1, 0, 0), mesh.addVertex(0, 1, 0)];
    expect(mesh.addFace(triangle).ok).toBe(true);
    const tinySquare = [
      mesh.addVertex(2, 0, 0),
      mesh.addVertex(2 + 1e-5, 0, 0),
      mesh.addVertex(2 + 1e-5, 1e-5, 0),
      mesh.addVertex(2, 1e-5, 0),
    ];
    expect(mesh.addFace(tinySquare).ok).toBe(true);
    expect(qualityOf(mesh).scaledJacobian.min).toBeCloseTo(Math.SQRT1_2, 12);
    mesh.addVertex(1e6, 1e6, 1e6);
    // Twice the area is compared with 2e-12 * diagonal squared. At this scale
    // the bound is 6, which exceeds both the unit triangle and the tiny square.
    expect(qualityOf(mesh).scaledJacobian).toEqual({ min: 0, mean: 0 });
  });

  it('excludes n-gons from the scaled Jacobian summary', () => {
    const mesh = new EditMesh();
    const pentagon = Array.from({ length: 5 }, (_, i) => {
      const angle = (2 * Math.PI * i) / 5;
      return mesh.addVertex(Math.cos(angle), Math.sin(angle), 0);
    });
    expect(mesh.addFace(pentagon).ok).toBe(true);

    const local = qualityOf(mesh).scaledJacobian;
    expect(local.min).toBe(0);
    expect(local.mean).toBe(0);
  });
});
