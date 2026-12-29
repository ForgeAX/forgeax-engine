import { createHash } from 'node:crypto';
import { type Model, model, sel } from '@forgeax/engine-modeling/edit';
import { quadRemesh } from '@forgeax/engine-modeling/quad';
import { rotateMatrix } from '@forgeax/engine-modeling/recipes';
import { describe, expect, it } from 'vitest';

type Tuple3 = [number, number, number];
type Vec3 = Readonly<Tuple3>;

function subtractCylinder(
  m: Model,
  axis: 'x' | 'y' | 'z',
  radius: number,
  length: number,
  center: Vec3,
  segments: number,
): void {
  const c = model();
  try {
    c.cylinder({
      radiusTop: radius,
      radiusBottom: radius,
      height: length,
      radialSegments: segments,
      center: [...center],
    });
    if (axis === 'z')
      c.transform(sel.all(), rotateMatrix('x', 90, [...center]), { pivot: [...center] });
    else if (axis === 'x')
      c.transform(sel.all(), rotateMatrix('z', 90, [...center]), { pivot: [...center] });
    m.boolean('difference', c, {});
  } finally {
    c.dispose();
  }
}

/**
 * F1 fandisk-style part: a stepped extrusion with a chamfer ridge, a filleted concave step
 * edge and a through hole (cylinder boolean). Sharp: ridge, step, hole rims; smooth: fillet.
 */
function buildFandisk(m: Model): void {
  m.extrudePolygon({
    points: [
      [0, 0],
      [1, 0],
      [1, 0.28],
      [0.78, 0.5],
      [0.4, 0.5],
      [0.4, 0.8],
      [0, 0.8],
    ],
    depth: 0.6,
    label: 'body',
  });
  m.bevel(sel.edges.concave(), { width: 0.08, segments: 4 });
  subtractCylinder(m, 'z', 0.12, 1.0, [0.2, 0.55, 0.3], 32);
}

/** F2 flanged pipe tee: run with flanges, side branch with a flange, and bolt holes in the flanges. */
function buildPipeTee(m: Model): void {
  const pipe = (label: string, r: number, h: number, c: [number, number, number]) =>
    m.cylinder({
      radiusTop: r,
      radiusBottom: r,
      height: h,
      radialSegments: 32,
      center: c,
      label,
    });
  pipe('run', 0.3, 2, [0, 0, 0]);
  pipe('top', 0.5, 0.12, [0, 0.94, 0]);
  m.boolean('union', sel.createdBy('top'), { label: 'run-top' });
  pipe('bottom', 0.5, 0.12, [0, -0.94, 0]);
  m.boolean('union', sel.createdBy('bottom'), { label: 'run-bottom' });
  pipe('branch', 0.22, 0.9, [0, 0, 0]);
  m.transform(sel.createdBy('branch'), rotateMatrix('z', 90, [0, 0, 0]), { pivot: [0, 0, 0] });
  m.transform(sel.createdBy('branch'), [1, 0, 0, 0.55, 0, 1, 0, 0, 0, 0, 1, 0]);
  m.boolean('union', sel.createdBy('branch'), { label: 'tee' });
  pipe('bflange', 0.4, 0.1, [0, 0, 0]);
  m.transform(sel.createdBy('bflange'), rotateMatrix('z', 90, [0, 0, 0]), { pivot: [0, 0, 0] });
  m.transform(sel.createdBy('bflange'), [1, 0, 0, 1.0, 0, 1, 0, 0, 0, 0, 1, 0]);
  m.boolean('union', sel.createdBy('bflange'), { label: 'branch-flange' });
  for (const [bx, bz] of [
    [0.4, 0],
    [-0.4, 0],
    [0, 0.4],
    [0, -0.4],
  ] as const)
    for (const y of [0.94, -0.94]) {
      subtractCylinder(m, 'y', 0.05, 0.3, [bx, y, bz], 16);
    }
}

/** F3 twisted bracket: a twisted L-section sweep with a vertical hole through the base, mixed crease angles. */
function buildTwistedBracket(m: Model): void {
  const stations: Tuple3[] = [];
  for (let i = 0; i <= 8; i++) stations.push([0, 0, i / 8]);
  m.sweep({
    profile: [
      [0, 0],
      [0.4, 0],
      [0.4, 0.08],
      [0.08, 0.08],
      [0.08, 0.4],
      [0, 0.4],
    ],
    path: stations,
    twist: 60,
    sharpAngle: 20,
  });
  subtractCylinder(m, 'y', 0.04, 1, [0.27, 0.1, 0.5], 24);
}

// Preserve the authored input independently of the remesher. Number vertices in order
// of first use and round positions to nanometres before hashing the ordered face loops.
function inputDigest(mesh: ReturnType<Model['readSnapshot']>): string {
  const index = new Map<number, number>();
  const positions: number[][] = [];
  const faces = mesh.faces().map((f) =>
    mesh.faceVertices(f).map((v) => {
      const known = index.get(v);
      if (known !== undefined) return known;
      const i = positions.length;
      positions.push(mesh.position(v).map((x) => Math.round(x * 1e9) / 1e9));
      index.set(v, i);
      return i;
    }),
  );
  return createHash('sha256').update(JSON.stringify({ positions, faces })).digest('hex');
}

describe('quad reconstruction on machined parts', () => {
  it.each([
    {
      part: 'fandisk',
      build: buildFandisk,
      holes: 1,
      digest: 'a31d6fc116d7b5822157d45d552bb6ccfc38b925a61f900d209ef4d618600b27',
    },
    {
      part: 'pipe-tee',
      build: buildPipeTee,
      holes: 8,
      digest: 'fb1df32c3778f5b32b086f9baa65f73d7ae2ceff9cbbaf6daf215a2545ef165a',
    },
    {
      part: 'twisted-bracket',
      build: buildTwistedBracket,
      holes: 1,
      digest: '45b88640b2a1c9f3b6ac782d362d3c6d3e625a6be1e3718e0b90845d98420862',
    },
  ])('keeps $holes through hole(s) on the $part', ({ build, holes, digest }) => {
    const m = model();
    try {
      build(m);
      m.triangulate(sel.all());
      expect(m.poisoned).toBeUndefined();
      const input = m.readSnapshot();
      expect(inputDigest(input)).toBe(digest);
      const output = quadRemesh(input, input.faces(), { sharpDegrees: 45 });
      if (!output.ok) throw output.error;
      const { mesh, report } = output.value;
      expect(report.quality.quadRatio).toBeGreaterThan(0);
      expect(report.quality.boundaryEdges).toBe(0);
      expect(mesh.faces().length).toBeLessThan(input.faces().length);
      expect(mesh.vertices().length - mesh.edges().length + mesh.faces().length).toBe(
        2 - 2 * holes,
      );
    } finally {
      m.dispose();
    }
  });
});
