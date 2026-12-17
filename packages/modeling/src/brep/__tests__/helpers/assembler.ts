import { ok, type Result } from '@forgeax/engine-types';
import type { ModelingError } from '../../../errors';
import { curvePoint, pcurvePoint, type SurfaceDomain, surfaceDomain } from '../../surfaces';
import {
  brepFail,
  type Coedge,
  type Curve,
  deepFreeze,
  type Edge,
  type Face,
  type Loop,
  type PCurve,
  type Shape,
  type Shell,
  type Surface,
  type Vertex,
} from '../../types';
import { validate } from '../../validate';
import { cross3, dist3, dot3, len3, type P2, type P3, sub3, unit3 } from '../../vec';
import { pcurveFor, pcurveTangent, shiftPCurve } from './pcurve-for';
import { resolveTolerance, type ToleranceOptions } from './tolerance';

const UV_TOL = 1e-9;
const CELL_OFFSETS = [0, -1, 1] as const;
const GL_X = [
  0.1834346424956498, 0.525532409916329, 0.7966664774136267, 0.9602898564975363,
] as const;
const GL_W = [
  0.362683783378362, 0.3137066458778873, 0.2223810344533745, 0.1012285362903763,
] as const;
const PIECE = Math.PI / 4;

function integrate(f: (x: number) => number, a: number, b: number, piece = PIECE): number {
  const n = Math.max(1, Math.ceil(Math.abs(b - a) / piece));
  const h = (b - a) / n;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const mid = a + (i + 0.5) * h;
    let s = 0;
    for (let k = 0; k < 4; k++) {
      const dx = 0.5 * h * (GL_X[k] as number);
      s += (GL_W[k] as number) * (f(mid - dx) + f(mid + dx));
    }
    total += 0.5 * h * s;
  }
  return total;
}

function coedgeEnds(e: Edge, coedge: Coedge): { start: P2; end: P2 } {
  const a = pcurvePoint(coedge.pcurve, coedge.reversed ? e.t1 : e.t0);
  const b = pcurvePoint(coedge.pcurve, coedge.reversed ? e.t0 : e.t1);
  return { start: a, end: b };
}

function coedgeGreen(e: Edge, coedge: Coedge): number {
  const ta = coedge.reversed ? e.t1 : e.t0;
  const tb = coedge.reversed ? e.t0 : e.t1;
  const p = coedge.pcurve;
  if (p.kind === 'line') return 0.5 * (p.o[0] * p.d[1] - p.o[1] * p.d[0]) * (tb - ta);
  return integrate(
    (t) => {
      const q = pcurvePoint(p, t);
      const d = pcurveTangent(p, t);
      return 0.5 * (q[0] * d[1] - q[1] * d[0]);
    },
    ta,
    tb,
  );
}

function near(a: P2, b: P2): boolean {
  return Math.abs(a[0] - b[0]) <= UV_TOL && Math.abs(a[1] - b[1]) <= UV_TOL;
}

/**
 * One edge of a loop, in loop order. A degenerate edge (a pole or apex) cannot derive its pcurve
 * and carries the (u, v) displacement `span` of the loop's traversal across it.
 */
export interface LoopEdge {
  readonly edge: number;
  readonly span?: P2;
  /** An explicit parameter-space trim; required on a NURBS face, otherwise the closed form is derived. */
  readonly pcurve?: PCurve;
}

/**
 * Collects entities by index, derives the pcurve of each use in closed form, unwraps periodic
 * parameters along each loop, and returns a validated, frozen Shape (used by example/test builders).
 */
export class ShapeAssembler {
  readonly tol: number;
  readonly maxTol: number;
  private readonly vertices: Vertex[] = [];
  private readonly buckets = new Map<string, number[]>();
  private readonly curves: Curve[] = [];
  private readonly surfaces: Surface[] = [];
  private readonly edges: Edge[] = [];
  private lines?: Map<string, number>;
  private readonly coedges: Coedge[] = [];
  private readonly loops: Loop[] = [];
  private readonly faces: Face[] = [];
  private readonly shells: Shell[] = [];

  private constructor(tol: number, maxTol: number) {
    this.tol = tol;
    this.maxTol = maxTol;
  }

  static create(diag: number, options?: ToleranceOptions): Result<ShapeAssembler, ModelingError> {
    const model = resolveTolerance(diag, options);
    if (!model.ok) return model;
    return ok(new ShapeAssembler(model.value.tol, model.value.maxTol));
  }

  surface(s: Surface): number {
    this.surfaces.push(s);
    return this.surfaces.length - 1;
  }

  curve(c: Curve): number {
    this.curves.push(c);
    return this.curves.length - 1;
  }

  vertex(p: P3): number {
    let best = -1;
    let bestDistance = this.tol;
    const cx = Math.floor(p[0] / this.tol);
    const cy = Math.floor(p[1] / this.tol);
    const cz = Math.floor(p[2] / this.tol);
    for (const dx of CELL_OFFSETS) {
      for (const dy of CELL_OFFSETS) {
        for (const dz of CELL_OFFSETS) {
          const bucket = this.buckets.get(`${cx + dx},${cy + dy},${cz + dz}`);
          if (bucket === undefined) continue;
          for (const i of bucket) {
            const d = dist3((this.vertices[i] as Vertex).p, p);
            if (d === 0) return i;
            if (d < bestDistance || (d === bestDistance && i > best)) {
              best = i;
              bestDistance = d;
            }
          }
        }
      }
    }
    if (best >= 0) return best;
    this.vertices.push({ p, tol: this.tol });
    const key = `${cx},${cy},${cz}`;
    const center = this.buckets.get(key);
    if (center === undefined) this.buckets.set(key, [this.vertices.length - 1]);
    else center.push(this.vertices.length - 1);
    return this.vertices.length - 1;
  }

  /** An edge over `[t0, t1]` of a curve; the end vertices are created or found at the curve ends. */
  edge(curve: number, t0: number, t1: number): number {
    const c = this.curves[curve] as Curve;
    const v0 = this.vertex(curvePoint(c, t0));
    const v1 = this.vertex(curvePoint(c, t1));
    this.edges.push({ curve, t0, t1, v0, v1, tol: this.tol });
    return this.edges.length - 1;
  }

  /** One straight edge per welded vertex pair, shared by all its incident faces. */
  line(a: P3, b: P3): LoopEdge {
    const va = this.vertex(a);
    const vb = this.vertex(b);
    const key = va < vb ? `${va}:${vb}` : `${vb}:${va}`;
    this.lines ??= new Map();
    let edge = this.lines.get(key);
    if (edge === undefined) {
      const delta = sub3(b, a);
      const length = len3(delta);
      const d: P3 =
        length === 0 ? delta : [delta[0] / length, delta[1] / length, delta[2] / length];
      edge = this.edge(this.curve({ kind: 'line', o: a, d }), 0, length);
      this.lines.set(key, edge);
    }
    return { edge };
  }

  /** A pole or apex: one vertex, no curve, `t` in [0, 1]. */
  degenerateEdge(vertex: number): number {
    this.edges.push({ curve: -1, t0: 0, t1: 1, v0: vertex, v1: vertex, tol: this.tol });
    return this.edges.length - 1;
  }

  /**
   * Add a loop on `surface` from its edges in order. Each edge direction is found by searching
   * for the assignment that is head-to-tail in 3D and in (u, v) (periods are unwrapped), closes
   * exactly, and has the signed (u, v) area the loop kind requires.
   */
  loop(surface: number, edges: readonly LoopEdge[], outer: boolean): Result<number, ModelingError> {
    const s = this.surfaces[surface] as Surface;
    const domain = surfaceDomain(s);
    const natural = new Map<LoopEdge, PCurve>();
    for (const spec of edges) {
      const edge = this.edges[spec.edge] as Edge;
      if (edge.curve < 0) continue;
      if (spec.pcurve !== undefined) {
        natural.set(spec, spec.pcurve);
        continue;
      }
      const derived = pcurveFor(s, this.curves[edge.curve] as Curve, edge.t0, edge.t1);
      if (!derived.ok) return derived;
      natural.set(spec, derived.value);
    }
    const first = edges[0];
    if (first === undefined || (this.edges[first.edge] as Edge).curve < 0) {
      return brepFail('brep-bad-argument', 'a loop starting with a regular edge', { surface });
    }
    let found = this.search(domain, natural, edges, outer);
    if (found === undefined && edges.every((e) => e.span === undefined)) {
      found = this.search(domain, natural, edges.slice().reverse(), outer);
    }
    if (found === undefined) {
      return brepFail('brep-loop-open', 'edges that chain head to tail and close in (u, v)', {
        surface,
        edge: first.edge,
      });
    }
    found = this.normalizePeriod(domain, found);
    const created: number[] = [];
    for (const c of found) {
      this.coedges.push(c);
      created.push(this.coedges.length - 1);
    }
    this.loops.push({ coedges: created, outer });
    return ok(this.loops.length - 1);
  }

  /** Shift a periodic loop by whole periods so its smallest (u, v) lies in [0, period). */
  private normalizePeriod(domain: SurfaceDomain, coedges: Coedge[]): Coedge[] {
    let minU = Infinity;
    let minV = Infinity;
    for (const c of coedges) {
      const { start } = coedgeEnds(this.edges[c.edge] as Edge, c);
      minU = Math.min(minU, start[0]);
      minV = Math.min(minV, start[1]);
    }
    const du =
      domain.uPeriod > 0 ? -Math.floor((minU + UV_TOL) / domain.uPeriod) * domain.uPeriod : 0;
    const dv =
      domain.vPeriod > 0 ? -Math.floor((minV + UV_TOL) / domain.vPeriod) * domain.vPeriod : 0;
    if (du === 0 && dv === 0) return coedges;
    return coedges.map((c) => ({ ...c, pcurve: shiftPCurve(c.pcurve, du, dv) }));
  }

  private prevLoopState(last: Coedge | undefined): {
    readonly prevEnd: P2 | undefined;
    readonly prevVertex: number | undefined;
  } {
    if (last === undefined) return { prevEnd: undefined, prevVertex: undefined };
    const edge = this.edges[last.edge] as Edge;
    return {
      prevEnd: coedgeEnds(edge, last).end,
      prevVertex: last.reversed ? edge.v0 : edge.v1,
    };
  }

  private alignCandidatePCurve(
    domain: SurfaceDomain,
    natural: ReadonlyMap<LoopEdge, PCurve>,
    spec: LoopEdge,
    edge: Edge,
    reversed: boolean,
    prevEnd: P2 | undefined,
  ): PCurve | 'abort' | undefined {
    if (edge.curve < 0) {
      if (spec.span === undefined || prevEnd === undefined) return 'abort';
      return { kind: 'line', o: prevEnd, d: spec.span };
    }
    let pcurve = natural.get(spec) as PCurve;
    if (prevEnd === undefined) return pcurve;
    const ts = reversed ? edge.t1 : edge.t0;
    const s0 = pcurvePoint(pcurve, ts);
    const du =
      domain.uPeriod > 0 ? Math.round((prevEnd[0] - s0[0]) / domain.uPeriod) * domain.uPeriod : 0;
    const dv =
      domain.vPeriod > 0 ? Math.round((prevEnd[1] - s0[1]) / domain.vPeriod) * domain.vPeriod : 0;
    pcurve = shiftPCurve(pcurve, du, dv);
    return near(pcurvePoint(pcurve, ts), prevEnd) ? pcurve : undefined;
  }

  private tryAdvanceLoop(
    domain: SurfaceDomain,
    natural: ReadonlyMap<LoopEdge, PCurve>,
    spec: LoopEdge,
    edge: Edge,
    tried: number[],
    k: number,
    prevEnd: P2 | undefined,
    prevVertex: number | undefined,
  ): Coedge | undefined {
    const optionCount = edge.curve < 0 ? 1 : 2;
    while ((tried[k] as number) < optionCount) {
      const reversed = tried[k] === 1;
      tried[k] = (tried[k] as number) + 1;
      const startVertex = reversed ? edge.v1 : edge.v0;
      if (prevVertex !== undefined && startVertex !== prevVertex) continue;
      const pcurve = this.alignCandidatePCurve(domain, natural, spec, edge, reversed, prevEnd);
      if (pcurve === 'abort') {
        tried[k] = optionCount;
        return undefined;
      }
      if (pcurve === undefined) continue;
      return { edge: spec.edge, reversed, pcurve };
    }
    return undefined;
  }

  private search(
    domain: SurfaceDomain,
    natural: ReadonlyMap<LoopEdge, PCurve>,
    edges: readonly LoopEdge[],
    outer: boolean,
  ): Coedge[] | undefined {
    const n = edges.length;
    const acc: Coedge[] = [];
    const tried = new Array<number>(n + 1).fill(0);
    let startUv: P2 | undefined;
    let k = 0;
    while (true) {
      if (k === n) {
        const closed = this.closedLoop(acc, startUv as P2, outer);
        if (closed !== undefined) return closed;
        k -= 1;
        acc.pop();
        continue;
      }
      const spec = edges[k] as LoopEdge;
      const edge = this.edges[spec.edge] as Edge;
      const { prevEnd, prevVertex } = this.prevLoopState(acc[acc.length - 1]);
      const coedge = this.tryAdvanceLoop(
        domain,
        natural,
        spec,
        edge,
        tried,
        k,
        prevEnd,
        prevVertex,
      );
      if (coedge !== undefined) {
        if (k === 0) startUv = coedgeEnds(edge, coedge).start;
        acc.push(coedge);
        k += 1;
        tried[k] = 0;
        continue;
      }
      if (k === 0) return undefined;
      k -= 1;
      acc.pop();
    }
  }

  private closedLoop(acc: readonly Coedge[], startUv: P2, outer: boolean): Coedge[] | undefined {
    const head = acc[0] as Coedge;
    const last = acc[acc.length - 1] as Coedge;
    const e = this.edges[last.edge] as Edge;
    const h = this.edges[head.edge] as Edge;
    const endV = last.reversed ? e.v0 : e.v1;
    const startV = head.reversed ? h.v1 : h.v0;
    const end = coedgeEnds(e, last).end;
    if (endV !== startV || !near(end, startUv)) return undefined;
    let area = 0;
    for (const c of acc) area += coedgeGreen(this.edges[c.edge] as Edge, c);
    return outer ? (area > 0 ? [...acc] : undefined) : area < 0 ? [...acc] : undefined;
  }

  face(
    surface: number,
    loops: readonly number[],
    reversed: boolean,
    label: string,
    role = '',
  ): number {
    this.faces.push({ surface, loops, reversed, label, role });
    return this.faces.length - 1;
  }

  /** Form a face from its ordered outer boundary and holes. */
  boundedFace(
    surface: number,
    loops: readonly (readonly LoopEdge[])[],
    reversed: boolean,
    label: string,
    role = '',
  ): Result<number, ModelingError> {
    const ids: number[] = [];
    for (const [i, edges] of loops.entries()) {
      const loop = this.loop(surface, edges, i === 0);
      if (!loop.ok) return loop;
      ids.push(loop.value);
    }
    return ok(this.face(surface, ids, reversed, label, role));
  }

  /** Orient a straight polygon about its requested outward normal before constructing its plane. */
  planarFace(points: readonly P3[], normal: P3, label: string): Result<number, ModelingError> {
    const o = points[0] as P3;
    const x = unit3(sub3(points[1] as P3, o));
    const z = unit3(normal);
    const y = cross3(z, x);
    let lastX = 0;
    let lastY = 0;
    let area = 0;
    for (const p of points) {
      const v = sub3(p, o);
      const X = dot3(v, x),
        Y = dot3(v, y);
      area += lastX * Y - X * lastY;
      lastX = X;
      lastY = Y;
    }
    const surface = this.surface({ kind: 'plane', frame: { o, x, y, z } });
    const edges: LoopEdge[] = [];
    const n = points.length;
    for (let i = 0; i < n; i++) {
      const next = (i + 1) % n;
      edges.push(
        this.line(
          points[area > 0 ? i : n - 1 - i] as P3,
          points[area > 0 ? next : n - 1 - next] as P3,
        ),
      );
    }
    const loop = this.loop(surface, edges, true);
    return loop.ok ? ok(this.face(surface, [loop.value], false, label)) : loop;
  }

  shell(faces: readonly number[]): void {
    this.shells.push({ faces });
  }

  /** Freeze and validate; the first validation issue becomes the error. */
  finish(): Result<Shape, ModelingError> {
    const shape: Shape = deepFreeze({
      tol: this.tol,
      maxTol: this.maxTol,
      vertices: this.vertices.slice(),
      curves: this.curves.slice(),
      surfaces: this.surfaces.slice(),
      edges: this.edges.slice(),
      coedges: this.coedges.slice(),
      loops: this.loops.slice(),
      faces: this.faces.slice(),
      shells: this.shells.slice(),
    });
    const report = validate(shape);
    const first = report.issues[0];
    if (first !== undefined) return brepFail(first.code, first.message, first.ids);
    return ok(shape);
  }
}
