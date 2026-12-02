import { ok, type Result } from '@forgeax/engine-types';
import type { ModelingError } from '../errors';
import { containsPoint as insidePolygon } from '../polygon2d';
import { curvePoint } from './curves';
import type { JoinedChain } from './query/stitch';
import { brepFail, type Curve } from './types';
import { cross3, dist3, dot3, len3, type P2, type P3, ringBoundaryDist3, sub3, unit3 } from './vec';

export interface ClippedInterval {
  readonly t0: number;
  readonly t1: number;
  readonly p0: P3;
  readonly p1: P3;
}

const SAMPLES = 128;
const BISECT = 80;

function project(o: P3, u: P3, v: P3, p: P3): P2 {
  const d = sub3(p, o);
  return [dot3(d, u), dot3(d, v)];
}

export function clipBranchToFace(
  curve: Curve,
  t0: number,
  t1: number,
  loop: readonly P3[],
  normal: P3,
  tol: number,
): Result<ClippedInterval, ModelingError> {
  if (loop.length < 3) return brepFail('brep-bad-argument', 'a face loop with three corners', {});
  if (!(t1 > t0)) return brepFail('brep-bad-argument', 'an increasing parameter range', { t0, t1 });
  if (len3(normal) === 0) return brepFail('brep-bad-argument', 'a non-zero face normal', {});

  const o = loop[0] as P3;
  const n = unit3(normal);
  const seed: P3 = Math.abs(n[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = unit3(cross3(seed, n));
  const v = cross3(n, u);
  const poly = loop.map((p) => project(o, u, v, p));
  const flags: boolean[] = [];
  const ts: number[] = [];
  for (let k = 0; k <= SAMPLES; k++) {
    const t = t0 + ((t1 - t0) * k) / SAMPLES;
    ts.push(t);
    flags.push(insidePolygon(poly, project(o, u, v, curvePoint(curve, t))));
  }
  const changes: number[] = [];
  for (let k = 1; k < flags.length; k++) if (flags[k] !== flags[k - 1]) changes.push(k);
  if (changes.length === 0)
    return brepFail('brep-ssi-unsupported', 'a branch crossing the face boundary', {
      reason: 'clip-no-crossing',
    });
  if (changes.length !== 2 || flags[0] !== false || flags[SAMPLES] !== false)
    return brepFail('brep-ssi-unsupported', 'a branch entering the face once', {
      reason: 'clip-crossing-count',
      count: changes.length,
    });

  const bisect = (a: number, b: number, insideAtA: boolean): number => {
    let lo = a;
    let hi = b;
    for (let i = 0; i < BISECT; i++) {
      const mid = (lo + hi) / 2;
      if (insidePolygon(poly, project(o, u, v, curvePoint(curve, mid))) === insideAtA) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  };
  const lo = bisect(
    ts[(changes[0] as number) - 1] as number,
    ts[changes[0] as number] as number,
    false,
  );
  const hi = bisect(
    ts[(changes[1] as number) - 1] as number,
    ts[changes[1] as number] as number,
    true,
  );
  const p0 = curvePoint(curve, lo);
  const p1 = curvePoint(curve, hi);
  if (ringBoundaryDist3(loop, p0) > tol || ringBoundaryDist3(loop, p1) > tol)
    return brepFail('brep-ssi-unsupported', 'clip endpoints on the face boundary', {
      reason: 'clip-off-boundary',
    });
  if (dist3(p0, p1) <= tol)
    return brepFail('brep-ssi-unsupported', 'a clipped interval with non-zero length', {
      reason: 'clip-degenerate',
    });
  return ok({ t0: lo, t1: hi, p0, p1 });
}

export interface ClippedBranch extends ClippedInterval {
  readonly branch: number;
}

export function clipNurbsBranches(
  branches: readonly { readonly curve: Curve; readonly t0: number; readonly t1: number }[],
  loop: readonly P3[],
  normal: P3,
  tol: number,
): Result<readonly ClippedBranch[], ModelingError> {
  const out: ClippedBranch[] = [];
  for (const [branch, b] of branches.entries()) {
    const r = clipBranchToFace(b.curve, b.t0, b.t1, loop, normal, tol);
    if (!r.ok) {
      if (
        r.error.detail &&
        (r.error.detail as Record<string, unknown>).reason === 'clip-no-crossing'
      )
        continue;
      return r;
    }
    out.push({ ...r.value, branch });
  }
  return ok(out);
}

/** Fail-closed entry for an intersection chain that a NURBS face split would consume. */
export function refuseOpenChain(chain: JoinedChain): Result<null, ModelingError> {
  if (chain.closed) {
    return brepFail<null>('brep-ssi-unsupported', 'an open chain of boundary-ended branches', {
      reason: 'closed-chain',
    });
  }
  const bad = chain.ends.find((e) => e.reason !== 'boundary');
  return bad === undefined
    ? ok(null)
    : brepFail<null>('brep-ssi-unsupported', 'an open chain of boundary-ended branches', {
        reason: bad.reason,
      });
}

/** Fail-closed entry for the chains of one NURBS face against an analytic cylinder. */
export function closedHoleLoops(
  chains: readonly JoinedChain[],
  partial: string | undefined,
): Result<readonly number[], ModelingError> {
  const fail = (reason: string) =>
    brepFail<readonly number[]>(
      'brep-ssi-unsupported',
      'closed hole loops of a NURBS x cylinder section',
      {
        reason,
      },
    );
  if (partial !== undefined) return fail(`partial:${partial}`);
  const loops: number[] = [];
  for (let i = 0; i < chains.length; i++) {
    const c = chains[i] as JoinedChain;
    if (c.closed) {
      loops.push(i);
      continue;
    }
    const bad = c.ends.find((e) => e.reason !== 'boundary');
    return fail(bad === undefined ? 'open-chain' : bad.reason);
  }
  return ok(loops);
}
