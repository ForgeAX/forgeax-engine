import { err, ok, type Result } from '@forgeax/engine-types';
import { fillBoundaryLoops, nonplanarCaps, traceBoundaryLoops } from './connect';
import { type ModelingError, modelingError } from './errors';
import { add, cross, dot, faceNormal, length, normalize, scale, sub, type Tuple3 } from './geom';
import type { EditMesh } from './mesh';
import {
  type Attribution,
  deleteFaces,
  type OpDiagnostic,
  type RoleCounts,
  requireFinite,
} from './ops';
import { type CornerSource, type FaceRewrite, rewriteFaces } from './rewrite';

/** Vertices inserted along an edge, ordered from hVert[2e] to hVert[2e + 1], with their parameters. */
interface EdgeSplit {
  readonly vertices: readonly number[];
  readonly t: readonly number[];
}

/** Insert split vertices into a face loop, interpolating corner values along each split edge. */
function expandedLoop(
  mesh: EditMesh,
  f: number,
  splits: ReadonlyMap<number, EdgeSplit>,
): { loop: CornerSource[]; runs: Map<number, number> } {
  const loop: CornerSource[] = [];
  const runs = new Map<number, number>();
  for (const h of mesh.faceHalves(f)) {
    loop.push({ v: mesh.hVert[h] as number, corner: h });
    const split = splits.get(h >> 1);
    if (split === undefined) continue;
    runs.set(h, loop.length);
    const forward = (h & 1) === 0;
    const n = split.vertices.length;
    for (let k = 0; k < n; k++) {
      const i = forward ? k : n - 1 - k;
      const t = split.t[i] as number;
      loop.push({
        v: split.vertices[i] as number,
        from: h,
        to: mesh.hNext[h] as number,
        t: forward ? t : 1 - t,
      });
    }
  }
  return { loop, runs };
}

function insertEdgeVertices(
  mesh: EditMesh,
  e: number,
  t: readonly number[],
  parent: Map<number, readonly [number, number]>,
): EdgeSplit {
  const [a, b] = mesh.edgeVertices(e);
  const pa = mesh.position(a);
  const pb = mesh.position(b);
  const vertices = t.map((s) => {
    const v = mesh.addVertex(...add(pa, scale(sub(pb, pa), s)));
    parent.set(v, [a, b]);
    return v;
  });
  return { vertices, t };
}

// ---- loop cut --------------------------------------------------------------------

export interface LoopCutOptions {
  /** Number of parallel cuts (>= 1). */
  readonly cuts: number;
}

// ---- plane cuts --------------------------------------------------------------------

export interface CutPlane {
  readonly point: Tuple3;
  readonly normal: Tuple3;
}

export function readPlane(
  options: CutPlane,
): Result<{ point: Tuple3; normal: Tuple3 }, ModelingError> {
  for (const c of [...options.point, ...options.normal]) {
    const checked = requireFinite('plane', c);
    if (!checked.ok) return checked;
  }
  if (length(options.normal) === 0) {
    return err(
      modelingError('model-invalid-argument', 'normal is non-zero', { normal: options.normal }),
    );
  }
  return ok({ point: options.point, normal: normalize(options.normal) });
}

/**
 * Split every face the plane crosses (only the faces in `only`, when given; their
 * neighbours just take the inserted edge vertices). Vertices within `tolerance` of
 * the plane count as on it; crossing edges gain one vertex at the intersection.
 * Returns the signed distance of every vertex (inserted vertices are exactly 0), how
 * many edges and faces were split, and the faces each rewritten face became.
 */
export function bisectMesh(
  mesh: EditMesh,
  plane: { point: Tuple3; normal: Tuple3 },
  tolerance: number,
  only?: ReadonlySet<number>,
): Result<
  {
    distance: Map<number, number>;
    edges: number;
    faces: number;
    rewritten: { readonly face: number; readonly faces: readonly number[] }[];
  },
  ModelingError
> {
  const distance = new Map<number, number>();
  for (const v of mesh.vertices()) {
    const d = dot(sub(mesh.position(v), plane.point), plane.normal);
    distance.set(v, Math.abs(d) <= tolerance ? 0 : d);
  }
  const parent = new Map<number, readonly [number, number]>();
  const splits = new Map<number, EdgeSplit>();
  for (const e of mesh.edges()) {
    const [a, b] = mesh.edgeVertices(e);
    const da = distance.get(a) as number;
    const db = distance.get(b) as number;
    if (da * db >= 0) continue;
    if (
      only !== undefined &&
      !only.has(mesh.hFace[e * 2] as number) &&
      !only.has(mesh.hFace[e * 2 + 1] as number)
    )
      continue;
    const split = insertEdgeVertices(mesh, e, [da / (da - db)], parent);
    distance.set(split.vertices[0] as number, 0);
    splits.set(e, split);
  }
  const sign = (v: number) => Math.sign(distance.get(v) as number);
  const rewrites: FaceRewrite[] = [];
  let faces = 0;
  for (const f of mesh.faces()) {
    const { loop } = expandedLoop(mesh, f, splits);
    const signs = loop.map((c) => sign(c.v));
    if (!(signs.includes(1) && signs.includes(-1)) || (only !== undefined && !only.has(f))) {
      if (loop.length !== (mesh.fLen[f] as number)) rewrites.push({ face: f, loops: [loop] });
      continue;
    }
    const n = loop.length;
    const crossing = (i: number) => {
      let before = 0;
      let after = 0;
      for (let k = 1; k < n && before === 0; k++) before = signs[(i - k + n) % n] as number;
      for (let k = 1; k < n && after === 0; k++) after = signs[(i + k) % n] as number;
      return before !== after;
    };
    const direction = cross(plane.normal, faceNormal(mesh, f));
    const ons = loop
      .map((c, i) => ({ i, s: dot(mesh.position(c.v), direction) }))
      .filter(({ i }) => signs[i] === 0 && crossing(i))
      .sort((p, q) => p.s - q.s);
    let pieces: number[][] = [loop.map((_, i) => i)];
    for (let k = 0; k + 1 < ons.length; k += 2) {
      const p = (ons[k] as { i: number }).i;
      const q = (ons[k + 1] as { i: number }).i;
      pieces = pieces.flatMap((piece) => {
        const ip = piece.indexOf(p);
        const iq = piece.indexOf(q);
        const m = piece.length;
        if (ip < 0 || iq < 0 || (ip - iq + m) % m === 1 || (iq - ip + m) % m === 1) return [piece];
        const first: number[] = [];
        for (let i = ip; ; i = (i + 1) % m) {
          first.push(piece[i] as number);
          if (i === iq) break;
        }
        const second: number[] = [];
        for (let i = iq; ; i = (i + 1) % m) {
          second.push(piece[i] as number);
          if (i === ip) break;
        }
        return [first, second];
      });
    }
    if (pieces.length > 1) faces++;
    rewrites.push({
      face: f,
      loops: pieces.map((piece) => piece.map((i) => loop[i] as CornerSource)),
    });
  }
  const done = rewriteFaces(mesh, rewrites, parent);
  if (!done.ok) return done;
  const rewritten = rewrites.map((r, i) => ({ face: r.face, faces: done.value[i] as number[] }));
  return ok({ distance, edges: splits.size, faces, rewritten });
}

export interface PlaneCutOptions extends CutPlane {
  /** Which side of the plane survives; `positive` is the side `normal` points to. */
  readonly keep: 'positive' | 'negative';
  /** Close each opening on the plane with an n-gon cap (role `cap`, sharp rim); default false. */
  readonly fillHoles?: boolean;
}

/**
 * Bisect, then delete everything on the other side of the plane. Openings stay
 * open unless `fillHoles` is set. Effect assertion: no vertex remains strictly on
 * the removed side.
 */
export function planeCut(
  mesh: EditMesh,
  options: PlaneCutOptions,
  tolerance: number,
  attribution: Attribution,
  material: number | undefined,
  diagnostics: OpDiagnostic[],
): Result<RoleCounts, ModelingError> {
  const plane = readPlane(options);
  if (!plane.ok) return plane;
  const done = bisectMesh(mesh, plane.value, tolerance);
  if (!done.ok) return done;
  const removed = options.keep === 'positive' ? -1 : 1;
  const { distance } = done.value;
  const doomed = mesh.faces().filter((f) => {
    const signs = mesh.faceVertices(f).map((v) => Math.sign(distance.get(v) as number));
    return signs.includes(removed) && !signs.includes(-removed);
  });
  if (doomed.length === 0) {
    return err(
      modelingError('model-op-no-effect', 'the plane cuts away at least one face', {
        point: options.point,
        normal: options.normal,
        keep: options.keep,
      }),
    );
  }
  deleteFaces(mesh, doomed);
  for (const v of mesh.vertices()) {
    if (Math.sign(distance.get(v) as number) === removed) {
      return err(
        modelingError('model-degenerate', 'no vertex remains on the removed side', { vertex: v }),
      );
    }
  }
  const counts: RoleCounts = { removed: doomed.length };
  if (options.fillHoles ?? false) {
    const open = mesh
      .edges()
      .filter((e) => mesh.isBoundaryEdge(e))
      .filter((e) => mesh.edgeVertices(e).every((v) => distance.get(v) === 0));
    if (open.length > 0) {
      const loops = traceBoundaryLoops(mesh, open);
      if (!loops.ok) return loops;
      const filled = fillBoundaryLoops(mesh, loops.value, attribution, material);
      if (!filled.ok) return filled;
      Object.assign(counts, filled.value.counts);
      const nonplanar = nonplanarCaps(filled.value.caps, tolerance);
      if (nonplanar > 0) {
        diagnostics.push({
          severity: 'warn',
          message: `${nonplanar} cap(s) are non-planar; export triangulates them in their best-fit plane`,
          detail: { caps: nonplanar },
        });
      }
    }
  }
  return ok(counts);
}

// ---- support loops -----------------------------------------------------------------

export interface SupportLoopOptions {
  /**
   * Distance of each loop from the selected edges, meters (one or two values, typically
   * 0.002 to 0.003; the second loop lies farther out).
   */
  readonly offset: number | readonly number[];
}
