import { rustBrepJoinBranches, rustBrepStitch } from '@forgeax/modeling-kernel';
import { unwrapBrepDomain } from '../ops';
import type { P3 } from '../vec';
import type { FaceCurve } from './contour';

/** A curve of one or more faces joined end to end where their endpoints coincide. */
export interface JoinedCurve {
  readonly points: readonly P3[];
  readonly closed: boolean;
  /** Faces the curve passes through, in order (consecutive repeats removed). */
  readonly faces: readonly number[];
}

/**
 * Joins open face curves whose endpoints lie within `eps`. An endpoint with more than one candidate
 * partner (a branch point, for example a plane through a vertex) is left unjoined, never guessed.
 */
export function stitch(curves: readonly FaceCurve[], eps: number): JoinedCurve[] {
  const res = unwrapBrepDomain(rustBrepStitch(curves, eps));
  if (!res.ok) throw res.error;
  return [...res.value];
}

/** Why an open chain end was not joined; `junction` means three or more ends met within tolerance. */
export type ChainEndReason = 'gap-over-tol' | 'junction' | 'boundary' | 'open';

export interface ChainEnd {
  readonly point: P3;
  /** Measured distance to the nearest end of another branch; null when no other branch exists. */
  readonly gap: number | null;
  readonly reason: ChainEndReason;
}

/** A branch reduced to what joining needs: its two end points and whether it is closed. */
export interface JoinBranch {
  readonly closed: boolean;
  readonly ends: readonly [P3, P3];
  /** The marcher's stop reason at each end, when known (SsiBranch.ends). */
  readonly stops?: readonly [string, string];
}

export interface JoinedChain {
  readonly branches: readonly number[];
  readonly closed: boolean;
  readonly ends: readonly ChainEnd[];
}

/**
 * Join branch end points within `eps`. A point with exactly one partner is joined only when that
 * partner also points back at it; a point with two or more candidates is a `junction` and is never
 * paired. Open ends carry their measured gap and reason, so a caller can report unmatched ends
 * instead of guessing. Closed input branches are returned as their own loops.
 */
export function joinBranches(branches: readonly JoinBranch[], eps: number): JoinedChain[] {
  const res = unwrapBrepDomain(rustBrepJoinBranches(branches, eps));
  if (!res.ok) throw res.error;
  return [...res.value];
}
