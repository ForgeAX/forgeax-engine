import { ok, type Result } from '@forgeax/engine-types';
import { rustBrepSsiFaces } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import { checkSurface, type NurbsCurve, surfaceDomain } from '../nurbs';
import { unwrapBrepDomain } from './ops';
import { frameDefect } from './surfaces';
import { brepFail, deepFreeze, type Surface } from './types';
import type { P2, P3 } from './vec';

function boxError(face: SsiFace): string | undefined {
  const b = face.bounds;
  if (b === undefined) return undefined;
  const pair = (x: unknown) =>
    Array.isArray(x) &&
    x.length === 2 &&
    x.every(Number.isFinite) &&
    (x[0] as number) < (x[1] as number);
  if (!Array.isArray(b) || b.length !== 2 || !pair(b[0]) || !pair(b[1])) return 'bounds';
  if (face.surface.kind !== 'nurbs') return undefined;
  const [[u0, u1], [v0, v1]] = surfaceDomain(face.surface.surface);
  return b[0][0] < u0 || b[0][1] > u1 || b[1][0] < v0 || b[1][1] > v1
    ? 'bounds-outside-domain'
    : undefined;
}

function analyticSurfaceError(s: SsiFace['surface']): string | undefined {
  if (s.kind === 'nurbs') return undefined;
  if (typeof s.frame !== 'object' || s.frame === null) return 'frame';
  const d = frameDefect(s.frame);
  if (d !== undefined) return d;
  const pos = (x: number) => typeof x === 'number' && Number.isFinite(x) && x > 0;
  switch (s.kind) {
    case 'plane':
      return undefined;
    case 'cylinder':
    case 'sphere':
      return pos(s.radius) ? undefined : 'radius';
    case 'cone':
      return Number.isFinite(s.radius) &&
        s.radius >= 0 &&
        Math.abs(s.halfAngle) > 0 &&
        Math.abs(s.halfAngle) < Math.PI / 2
        ? undefined
        : 'cone-parameters';
    case 'torus':
      return pos(s.major) && pos(s.minor) ? undefined : 'torus-parameters';
    default:
      return 'surface-kind';
  }
}

function faceError(face: SsiFace): string | undefined {
  const s = face?.surface;
  if (typeof s !== 'object' || s === null) return 'surface';
  if (s.kind === 'nurbs') {
    if (!checkSurface(s.surface).ok) return 'nurbs-surface';
  } else {
    const err = analyticSurfaceError(s);
    if (err !== undefined) return err;
  }
  return boxError(face);
}

/**
 * Intersect two untrimmed faces (at least one NURBS) by marched SSI with cubic fitting,
 * delegated to the Rust/WASM kernel.
 */
export function intersectFaces(
  a: SsiFace,
  b: SsiFace,
  options?: SsiOptions,
): Result<SsiResult, ModelingError> {
  const ea = faceError(a);
  if (ea !== undefined) {
    return brepFail('brep-bad-argument', 'a valid face a', { surface: 'a', reason: ea });
  }
  const eb = faceError(b);
  if (eb !== undefined) {
    return brepFail('brep-bad-argument', 'a valid face b', { surface: 'b', reason: eb });
  }
  const res = unwrapBrepDomain(rustBrepSsiFaces(a, b, options));
  return res.ok ? ok(deepFreeze(res.value as SsiResult)) : res;
}

/** `[[u0, u1], [v0, v1]]` in the parameters of one surface. */
export type ParamBox = readonly [readonly [number, number], readonly [number, number]];

/**
 * One untrimmed face of a surface-surface intersection: the surface and the (u, v) rectangle it
 * covers. A NURBS face defaults to its knot domain; an analytic face must bound every infinite
 * direction (plane u and v, cylinder and cone v); sphere and torus default to the whole surface.
 */
export interface SsiFace {
  readonly surface: Surface;
  readonly bounds?: ParamBox;
}

export interface SsiOptions {
  /**
   * Absolute distance bound: every marched point lies within `tol / 100` of both surfaces, and the
   * fitted curve and both pcurve images stay within `tol` of them (the receipt). Default 1e-7.
   */
  readonly tol?: number;
  /** Below this angle (radians) between the two normals a crossing is near-tangent: the march stops and reports it. Default 1e-3. */
  readonly minAngle?: number;
  /** Seeding leaf radius as a fraction of the pair diagonal; smaller finds smaller loops. Default 1/512. */
  readonly seedResolution?: number;
  /** Chord sag of the marched polyline as a fraction of the pair diagonal. Default 2e-6. */
  readonly sag?: number;
  /** Marching steps over all branches before the result is cut short. Default 200000. */
  readonly maxSteps?: number;
}

/** Why one end of a branch stopped. */
export type SsiEnd = 'closed' | 'boundary' | 'near-tangent' | 'singular' | 'step-limit';

export interface SsiBranch {
  readonly closed: boolean;
  /** Marched points (a closed branch does not repeat its first point). */
  readonly points: readonly P3[];
  /** (u, v) of each point on face A and face B; closed directions are unwrapped (continuous). */
  readonly uvA: readonly P2[];
  readonly uvB: readonly P2[];
  /** Cubic fit of the points over [0, 1]; a closed branch starts and ends at `points[0]`. */
  readonly curve: NurbsCurve;
  /** The (u, v) trims of the curve on each face, same parameter: control points `[u, v, 0]`, unwrapped. */
  readonly onA: NurbsCurve;
  readonly onB: NurbsCurve;
  /** Largest sampled distance of `curve` from either surface and of a pcurve image from `curve`, widened by 1.25. */
  readonly bound: number;
  readonly ends: readonly [SsiEnd, SsiEnd];
}

/**
 * Reasons a result is `partial`: never a silent drop.
 * `ssi-near-tangent`: a branch reached a point where the normals are within `minAngle`.
 * `ssi-tangent-contact`: a seed converged where the surfaces touch tangentially (no transversal branch).
 * `ssi-singular`: a degenerate parametrization (pole, apex, collapsed edge) on a branch.
 * `ssi-step-limit`: the step budget ran out.
 * `ssi-fit-tolerance`: a branch whose fitted curve could not be brought within `tol`.
 * `ssi-pair-unsupported`: a pair this route does not trace: two analytic faces (the closed-form
 *   `intersectSurfaces` route owns them) or two NURBS faces (not yet traced).
 * `ssi-seed-budget`: subdivision stopped at its node budget, so some regions were not examined.
 */
export type SsiReason =
  | 'ssi-near-tangent'
  | 'ssi-tangent-contact'
  | 'ssi-singular'
  | 'ssi-step-limit'
  | 'ssi-fit-tolerance'
  | 'ssi-pair-unsupported'
  | 'ssi-seed-budget';

export interface SsiIssue {
  readonly code: 'model-partial';
  readonly reason: SsiReason;
  readonly point?: P3;
  readonly branch?: number;
}

export interface SsiStats {
  /** Subdivision leaves that survived exclusion. */
  readonly leaves: number;
  /** Seeds that converged onto the intersection. */
  readonly seeds: number;
  readonly steps: number;
}

export interface SsiResult {
  readonly status: 'ok' | 'partial';
  readonly branches: readonly SsiBranch[];
  readonly issues: readonly SsiIssue[];
  readonly stats: SsiStats;
}
