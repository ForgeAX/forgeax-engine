import { type Model, model, sel } from '@forgeax/engine-modeling/edit';
import { buildFeatureBracket } from '../../../../examples/feature-bracket/body';
import { cross, dot } from '../../../geom';
import { rotateMatrix } from '../../../recipes/index';
// The sessions come from the package entry, like examples/feature-bracket whose body this file
// reuses: a Model built against src/ and one built against the package are different classes.
import type { TriMesh } from './trimesh';

/** Fan triangulation of each face loop (valid for the convex loops these fixtures produce). */
export function fanTriangles(
  positions: readonly (readonly number[])[],
  loops: Iterable<readonly number[]>,
): TriMesh {
  const triangles: number[] = [];
  for (const loop of loops)
    for (let k = 1; k + 1 < loop.length; k++)
      triangles.push(loop[0] as number, loop[k] as number, loop[k + 1] as number);
  return { positions: new Float64Array(positions.flat()), triangles: new Uint32Array(triangles) };
}

function editToTri(mesh: {
  faces(): readonly number[];
  faceVertices(f: number): readonly number[];
  position(v: number): readonly number[];
}): TriMesh {
  const ids = new Map<number, number>();
  const positions: number[][] = [];
  const loops: number[][] = [];
  for (const f of mesh.faces())
    loops.push(
      mesh.faceVertices(f).map((v) => {
        let i = ids.get(v);
        if (i === undefined) {
          i = ids.size;
          ids.set(v, i);
          positions.push([...mesh.position(v)]);
        }
        return i;
      }),
    );
  return fanTriangles(positions, loops);
}

function modelToTri(m: Model): TriMesh {
  m.triangulate(sel.all());
  if (m.poisoned !== undefined) throw new Error(`fixture model failed: ${m.poisoned.message}`);
  return editToTri(m.editMesh);
}

export function meshSphere(widthSegments = 24, heightSegments = 12): TriMesh {
  const m = model();
  m.sphere({ radius: 0.5, widthSegments, heightSegments });
  return modelToTri(m);
}

export function meshTorus(radialSegments = 24, tubularSegments = 24): TriMesh {
  const m = model();
  m.torus({ radius: 1, tube: 0.3, radialSegments, tubularSegments });
  return modelToTri(m);
}

type Vec3 = readonly [number, number, number];

/** mulberry32: small, seeded, and identical on every platform. */
function seeded(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Reverse a loop when its Newell normal points inward; valid for closed star-shaped bodies around the origin. */
function orientOutward(positions: readonly Vec3[], loop: number[]): number[] {
  let n: Vec3 = [0, 0, 0];
  let centre: Vec3 = [0, 0, 0];
  for (let i = 0; i < loop.length; i++) {
    const p = positions[loop[i] as number] as [number, number, number];
    const q = positions[loop[(i + 1) % loop.length] as number] as [number, number, number];
    const c = cross(p, q);
    n = [n[0] + c[0], n[1] + c[1], n[2] + c[2]];
    centre = [centre[0] + p[0], centre[1] + p[1], centre[2] + p[2]];
  }
  return dot(n, centre) < 0 ? [...loop].reverse() : loop;
}

export function lumpy(): TriMesh {
  const segments = 32,
    rings = 16,
    seed = 7;
  const rng = seeded(seed);
  const phase = rng() * Math.PI * 2;
  const positions: Vec3[] = [];
  const ringIndex = (r: number, s: number): number => {
    if (r === 0) return 0;
    if (r === rings) return 1;
    return 2 + (r - 1) * segments + (((s % segments) + segments) % segments);
  };
  const radius = (theta: number, phi: number): number =>
    0.5 * (1 + 0.06 * Math.sin(3 * theta + phase) * Math.cos(4 * phi + 2 * phase));
  const point = (theta: number, phi: number): Vec3 => {
    const R = radius(theta, phi);
    return [
      R * Math.sin(theta) * Math.cos(phi),
      R * Math.cos(theta),
      R * Math.sin(theta) * Math.sin(phi),
    ];
  };
  positions.push(point(0, 0), point(Math.PI, 0));
  for (let r = 1; r < rings; r++)
    for (let s = 0; s < segments; s++)
      positions.push(point((Math.PI * r) / rings, (2 * Math.PI * s) / segments));
  const faces: number[][] = [];
  for (let r = 0; r < rings; r++)
    for (let s = 0; s < segments; s++) {
      const a = ringIndex(r, s);
      const b = ringIndex(r + 1, s);
      const c = ringIndex(r + 1, s + 1);
      const d = ringIndex(r, s + 1);
      const loop = r === 0 ? [a, b, c] : r + 1 === rings ? [a, b, d] : [a, b, c, d];
      faces.push(orientOutward(positions, loop));
    }
  return fanTriangles(positions, faces);
}

/** A subdivided box with every edge chamfered (one bevel segment). */
export function chamferBox(): TriMesh {
  const m = model();
  m.box({ size: [1, 0.8, 0.6], segments: [6, 5, 4] });
  m.bevel(sel.edges.dihedral('>', 45), { width: 0.08, segments: 1 });
  return modelToTri(m);
}

export function bracket(): TriMesh {
  return modelToTri(buildFeatureBracket());
}

/** A pipe tee: a vertical run with a flange at each end and a horizontal branch, joined by mesh unions. */
export function flangedTee(): TriMesh {
  const m = model();
  const pipe = (label: string, radius: number, height: number, center: [number, number, number]) =>
    m.cylinder({
      radiusTop: radius,
      radiusBottom: radius,
      height,
      radialSegments: 24,
      center,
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
  return modelToTri(m);
}

/** A box with one cylindrical boss unioned onto its top face (housing-like body). */
export function bossBox(): TriMesh {
  const m = model();
  m.box({ size: [1, 0.8, 0.8], segments: [4, 4, 4], label: 'body' });
  m.cylinder({
    radiusTop: 0.22,
    radiusBottom: 0.22,
    height: 0.4,
    radialSegments: 16,
    center: [0, 0.6, 0],
    label: 'boss',
  });
  m.boolean('union', sel.createdBy('boss'), { label: 'housing' });
  return modelToTri(m);
}

/** A box with a boss and a through-bore (holed top face), built on the mesh path like flangedTee. */
export function housingBody(): TriMesh {
  const m = model();
  m.box({ size: [1, 0.8, 0.8], segments: [4, 4, 4], label: 'body' });
  m.cylinder({
    radiusTop: 0.3,
    radiusBottom: 0.3,
    height: 0.4,
    radialSegments: 16,
    center: [0, 0.6, 0],
    label: 'boss',
  });
  m.boolean('union', sel.createdBy('boss'), { label: 'housing' });
  m.cylinder({
    radiusTop: 0.15,
    radiusBottom: 0.15,
    height: 2,
    radialSegments: 16,
    center: [0, 0, 0],
    label: 'bore',
  });
  m.boolean('difference', sel.createdBy('bore'), { label: 'housing-bore' });
  return modelToTri(m);
}
