import { ok, type Result } from '@forgeax/engine-types';
import {
  type RustBrepBranchPCurve,
  type RustBrepIntersectionBranch,
  type RustBrepLiftedPCurve,
  rustBrepClassifyOnFace,
  rustBrepCutBranch,
  rustBrepIntersectSurfaces,
} from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { checkSurface } from '../nurbs';
import { unwrapBrepDomain } from './ops';
import type { SsiReason } from './ssi';
import { curvePoint, frameDefect, pcurvePoint, surfaceDomain, surfaceInverse } from './surfaces';
import {
  type BrepDetailCode,
  brepFail,
  type Curve,
  deepFreeze,
  type PCurve,
  type Shape,
  type Surface,
} from './types';
import { TOL_FLOOR } from './validate';
import type { P2, P3 } from './vec';

/** Bounding ball for unbounded analytic sections (such as plane-plane lines). */
export interface IntersectionWindow {
  readonly c: P3;
  readonly r: number;
}

export interface IntersectOptions {
  readonly window?: IntersectionWindow;
  /** Identities carried by a partial result; default `[0, 1]`. */
  readonly ids?: readonly [number, number];
}

/** A trim on one surface: a closed-form `PCurve`, or the lifted closure when the pair has none. */
export type BranchPCurve = PCurve | { readonly kind: 'lifted'; readonly at: (t: number) => P2 };

/**
 * `closed-form`: a line, circle or ellipse lying on both surfaces by construction, every sample within
 * tolerance. `bound`: a fitted curve; `bound` is the largest sampled distance from either surface,
 * widened by `BOUND_SAFETY`.
 */
export type IntersectionReceipt = 'closed-form' | { readonly bound: number };

export interface IntersectionBranch {
  readonly curve: Curve;
  readonly t0: number;
  readonly t1: number;
  readonly closed: boolean;
  readonly onA: BranchPCurve;
  readonly onB: BranchPCurve;
  readonly receipt: IntersectionReceipt;
}

export type IntersectionPartialCode = Extract<
  BrepDetailCode,
  'brep-ssi-tangent' | 'brep-ssi-coincident' | 'brep-ssi-unsupported'
>;

/** A pair the analytic route does not trace as branches: never a silent drop. */
export interface IntersectionPartial {
  readonly code: IntersectionPartialCode;
  readonly surfaces: readonly [number, number];
  /** Distance to the tangent or coincident configuration; null when none applies. */
  readonly gap: number | null;
  readonly contact?: P3;
  /** The exact SSI stop reason behind an analytic-route partial, when one was reported. */
  readonly reason?: SsiReason;
}

export interface SurfaceIntersection {
  readonly branches: readonly IntersectionBranch[];
  readonly partials: readonly IntersectionPartial[];
}

export const BOUND_SAFETY = 1.25;

const LIFT_FALLBACK_SAMPLES = 512;
const liftedTableCache = new WeakMap<object, RustBrepLiftedPCurve>();

export function branchPCurvePoint(p: BranchPCurve, t: number): P2 {
  return p.kind === 'lifted' ? p.at(t) : pcurvePoint(p, t);
}

function shiftPeriod(ref: number, x: number, period: number): number {
  return period > 0 ? x + period * Math.round((ref - x) / period) : x;
}

function reconstructBranchPCurve(
  bp: RustBrepBranchPCurve,
  surface: Surface,
  curve: Curve,
): BranchPCurve {
  if (bp.kind !== 'lifted') return bp as PCurve;
  const last = bp.us.length - 1;
  const liftedPc: BranchPCurve = {
    kind: 'lifted',
    at: (t: number): P2 => {
      const i =
        last <= 0 || bp.span === 0
          ? 0
          : Math.max(0, Math.min(last, Math.round(((t - bp.t0) / bp.span) * last)));
      const inv = surfaceInverse(surface, curvePoint(curve, t));
      return [
        shiftPeriod(bp.us[i] as number, inv.u, bp.uPeriod),
        shiftPeriod(bp.vs[i] as number, inv.v, bp.vPeriod),
      ];
    },
  };
  liftedTableCache.set(liftedPc, bp);
  return liftedPc;
}

/** Convert a JS `BranchPCurve` back into a wire `RustBrepBranchPCurve` (reusing cached Rust tables). */
export function toRustBranchPCurve(
  bp: BranchPCurve,
  surface: Surface,
  t0: number,
  t1: number,
): RustBrepBranchPCurve {
  if (bp.kind !== 'lifted') return bp;
  const cached = liftedTableCache.get(bp);
  if (cached !== undefined) return cached;
  const dom = surfaceDomain(surface);
  const span = t1 - t0;
  const us: number[] = new Array(LIFT_FALLBACK_SAMPLES + 1);
  const vs: number[] = new Array(LIFT_FALLBACK_SAMPLES + 1);
  for (let i = 0; i <= LIFT_FALLBACK_SAMPLES; i++) {
    const uv = bp.at(t0 + (span * i) / LIFT_FALLBACK_SAMPLES);
    us[i] = uv[0];
    vs[i] = uv[1];
  }
  return {
    kind: 'lifted',
    t0,
    span,
    uPeriod: dom.uPeriod,
    vPeriod: dom.vPeriod,
    us,
    vs,
  };
}

function surfaceError(s: unknown): string | undefined {
  const x = s as Surface | null;
  if (typeof x !== 'object' || x === null) return 'surface-not-object';
  if (x.kind === 'nurbs') return checkSurface(x.surface).ok ? undefined : 'nurbs-surface';
  const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  const defect = frameDefect(x.frame);
  if (defect !== undefined) return defect;
  switch (x.kind) {
    case 'plane':
      return undefined;
    case 'cylinder':
    case 'sphere':
      return finite(x.radius) && x.radius > 0 ? undefined : 'radius';
    case 'cone':
      return finite(x.radius) &&
        x.radius >= 0 &&
        finite(x.halfAngle) &&
        Math.abs(x.halfAngle) > 0 &&
        Math.abs(x.halfAngle) < Math.PI / 2
        ? undefined
        : 'cone-parameters';
    case 'torus':
      return finite(x.major) && finite(x.minor) && x.minor > 0 && x.major > 0
        ? undefined
        : 'torus-parameters';
    default:
      return 'surface-kind';
  }
}

function readOptions(options: IntersectOptions | undefined): IntersectOptions | undefined {
  try {
    const bound = options?.window;
    const ids = options?.ids;
    const out: { -readonly [K in keyof IntersectOptions]?: IntersectOptions[K] } = {};
    if (bound !== undefined) out.window = bound;
    if (ids !== undefined) out.ids = ids;
    return out;
  } catch {
    return undefined;
  }
}

function windowError(w: IntersectionWindow | undefined): boolean {
  if (w === undefined) return false;
  const c = w.c as readonly unknown[] | undefined;
  return !(
    Array.isArray(c) &&
    c.length === 3 &&
    c.every((x) => typeof x === 'number' && Number.isFinite(x)) &&
    typeof w.r === 'number' &&
    Number.isFinite(w.r) &&
    w.r > 0
  );
}

function validateInputs(
  a: Surface,
  b: Surface,
  tol: number,
  read: { readonly window?: IntersectionWindow; readonly ids?: readonly [number, number] },
): Result<void, ModelingError> {
  const ids = read.ids ?? [0, 1];
  if (!Number.isFinite(tol) || tol < TOL_FLOOR) {
    return brepFail('brep-bad-argument', 'a finite tolerance >= 1e-9', { tol });
  }
  if (windowError(read.window)) {
    return brepFail('brep-bad-argument', 'a window with a finite centre and radius > 0', {});
  }
  if (
    !Array.isArray(ids) ||
    ids.length !== 2 ||
    !ids.every((x) => typeof x === 'number' && Number.isFinite(x))
  ) {
    return brepFail('brep-bad-argument', 'ids are two finite numbers', {});
  }
  const errA = surfaceError(a);
  if (errA !== undefined) {
    return brepFail('brep-bad-argument', 'a valid analytic surface', {
      surface: 'a',
      reason: errA,
    });
  }
  const errB = surfaceError(b);
  if (errB !== undefined) {
    return brepFail('brep-bad-argument', 'a valid analytic surface', {
      surface: 'b',
      reason: errB,
    });
  }
  return ok(undefined);
}

function hydrateBranch(
  raw: RustBrepIntersectionBranch,
  a: Surface,
  b: Surface,
): IntersectionBranch {
  const curve = raw.curve as Curve;
  return {
    curve,
    t0: raw.t0,
    t1: raw.t1,
    closed: raw.closed,
    onA: reconstructBranchPCurve(raw.onA, a, curve),
    onB: reconstructBranchPCurve(raw.onB, b, curve),
    receipt: raw.receipt,
  };
}

/**
 * Intersection of two analytic or NURBS surfaces, delegated to the Rust/WASM kernel.
 * Returns closed-form branches where available, marched cubic NURBS branches otherwise, and
 * structured partials for tangent, coincident or unsupported pairs.
 */
export function intersectSurfaces(
  a: Surface,
  b: Surface,
  tol: number,
  options?: IntersectOptions,
): Result<SurfaceIntersection, ModelingError> {
  const read = readOptions(options);
  if (read === undefined) return brepFail('brep-bad-argument', 'options are readable', {});
  const checked = validateInputs(a, b, tol, read);
  if (!checked.ok) return checked;
  const res = unwrapBrepDomain(rustBrepIntersectSurfaces(a, b, tol, read));
  if (!res.ok) return res;
  const branches = res.value.branches.map((br) => hydrateBranch(br, a, b));
  return ok(deepFreeze({ branches, partials: res.value.partials }));
}

/** Whole periods of the surface (0 = not periodic), as in `SurfaceDomain`. */
export interface TrimPeriods {
  readonly u: number;
  readonly v: number;
}

/**
 * E1b step 2: classify a 3D point against the trimmed domain of one face, delegated to Rust/WASM.
 */
export type TrimClass = 'in' | 'out' | 'on';

export interface FaceTrim {
  readonly shape: Shape;
  readonly face: number;
  readonly surface: Surface;
  readonly periods: TrimPeriods;
  readonly band: number;
}

const FAR_PROBE: P3 = [1e150, 1e150, 1e150];
const TINY_BAND = 1e-300;

/** The trim descriptor of face `f` of `shape`; `band` defaults to the shape tolerance. */
export function faceTrim(shape: Shape, f: number, band = shape.tol): FaceTrim {
  const face = shape.faces[f] as Shape['faces'][number];
  const surface = shape.surfaces[face.surface] as Surface;
  const dom = surfaceDomain(surface);
  return {
    shape,
    face: f,
    surface,
    periods: { u: dom.uPeriod, v: dom.vPeriod },
    band,
  };
}

/** Whether (u, v), on the periodic cover, lies inside the face's loops. */
export function inFaceUv(trim: FaceTrim, uv: P2): boolean {
  const res = unwrapBrepDomain(
    rustBrepClassifyOnFace(trim.shape, trim.face, FAR_PROBE, { band: TINY_BAND, uv }),
  );
  if (!res.ok) throw res.error;
  return res.value === 'in';
}

/**
 * Class of a 3D point on (or within tolerance of) the face's surface. `uv`, when given, is the
 * point's parameter on any sheet of the cover; otherwise the closest-point inverse supplies it.
 */
export function classifyOnFace(trim: FaceTrim, p: P3, uv?: P2): TrimClass {
  const res = unwrapBrepDomain(
    rustBrepClassifyOnFace(trim.shape, trim.face, p, {
      band: trim.band,
      ...(uv === undefined ? {} : { uv }),
    }),
  );
  if (!res.ok) throw res.error;
  return res.value;
}

/**
 * E1b step 1: cut an intersection branch where it leaves the principal parameter domain of either
 * surface, delegated to the Rust/WASM kernel.
 */
export type SpanCutKind = 'u-seam' | 'v-seam' | 'pole' | 'apex';

export interface SpanCut {
  readonly t: number;
  readonly on: 'a' | 'b';
  readonly kind: SpanCutKind;
  readonly p: P3;
}

/** A piece of a branch inside one sheet of both surfaces; `shiftA`/`shiftB` move its pcurve there. */
export interface BranchSpan {
  readonly t0: number;
  readonly t1: number;
  readonly shiftA: P2;
  readonly shiftB: P2;
}

export interface BranchSpans {
  readonly cuts: readonly SpanCut[];
  readonly spans: readonly BranchSpan[];
}

/** Samples along a branch: enough that two seam crossings never share one sample interval in the corpus. */
export const SPAN_SAMPLES = 1024;

/**
 * Cut `branch` (an intersection of `a` and `b`) at every seam crossing, pole and apex of either
 * surface. A closed branch with cuts starts its first span at its own start, so a span never wraps
 * past `t1`; the start is then a break, not a cut. Cuts within one part in 1e12 of an end are dropped.
 */
export function cutBranch(
  a: Surface,
  b: Surface,
  branch: IntersectionBranch,
  tol: number,
  samples = SPAN_SAMPLES,
): BranchSpans {
  const rustBranch = {
    curve: branch.curve,
    t0: branch.t0,
    t1: branch.t1,
    closed: branch.closed,
    onA: toRustBranchPCurve(branch.onA, a, branch.t0, branch.t1),
    onB: toRustBranchPCurve(branch.onB, b, branch.t0, branch.t1),
    receipt: branch.receipt,
  };
  const res = unwrapBrepDomain(rustBrepCutBranch(a, b, rustBranch, tol, samples));
  if (!res.ok) throw res.error;
  return res.value;
}
