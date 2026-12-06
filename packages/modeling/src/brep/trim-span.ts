import { rustBrepCutBranch } from '@forgeax/modeling-kernel';
import { type IntersectionBranch, toRustBranchPCurve } from './intersect';
import { unwrapBrepDomain } from './ops';
import type { Surface } from './types';
import type { P2, P3 } from './vec';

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
