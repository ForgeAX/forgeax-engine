import { ok, type Result } from '@forgeax/engine-types';
import {
  type RustBrepBranchPCurve,
  type RustBrepIntersectionBranch,
  type RustBrepLiftedPCurve,
  rustBrepIntersectSurfaces,
} from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { checkSurface } from '../nurbs';
import { curvePoint, pcurvePoint } from './curves';
import { unwrapBrepDomain } from './ops';
import type { SsiReason } from './ssi/types';
import { frameDefect, surfaceDomain, surfaceInverse } from './surfaces';
import { TOL_FLOOR } from './tolerance';
import {
  type BrepDetailCode,
  brepFail,
  type Curve,
  deepFreeze,
  type PCurve,
  type Surface,
} from './types';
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
