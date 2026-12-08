import { err, ok, type Result } from '@forgeax/engine-types';
import { rustBrepFindDefects, rustBrepHeal } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../errors';
import type { EditResult } from './edit';
import { unwrapBrepDomain } from './ops';
import { precheckJsShape } from './structure';
import { brepError, deepFreeze, type Shape } from './types';
import type { BrepIssue } from './validate';
import type { P3 } from './vec';

export interface HealOptions {
  /**
   * Vertices closer than this are one vertex, edges shorter than this and faces thinner than this are slivers,
   * and unsewn edges closer than this are one edge; default `shape.maxTol`, the largest tolerance a Shape allows.
   */
  readonly tol?: number;
}

export type Defect =
  /** Two vertices that no edge joins, closer than `tol`. */
  | {
      readonly kind: 'duplicate-vertex';
      readonly vertices: readonly [number, number];
      readonly distance: number;
    }
  /** An edge's curve ends farther from its vertex than `max(vertex.tol, edge.tol)`. */
  | {
      readonly kind: 'vertex-gap';
      readonly vertex: number;
      readonly edge: number;
      readonly gap: number;
    }
  /** An edge's curve leaves its face surface by more than `max(edge.tol, shape.tol)` along a coedge. */
  | { readonly kind: 'edge-gap'; readonly edge: number; readonly gap: number }
  /** A non-degenerate edge used by one face. */
  | { readonly kind: 'free-edge'; readonly edge: number }
  | { readonly kind: 'sliver-edge'; readonly edge: number; readonly length: number }
  /** `width = 2 area / perimeter`. */
  | { readonly kind: 'sliver-face'; readonly face: number; readonly width: number };

export type DefectKind = Defect['kind'];

export type RepairKind =
  | 'merge-vertices'
  | 'raise-edge-tolerance'
  | 'fit-vertex'
  | 'sew-edges'
  | 'merge-sliver-face'
  | 'merge-sliver-edge';

/** One applied repair; ids are those of the input Shape, `at` is where it happened. */
export interface Repair {
  readonly kind: RepairKind;
  readonly at: P3;
  /** The gap, merge spread, sliver length or sliver width the repair removed or absorbed. */
  readonly amount: number;
  readonly vertices: readonly number[];
  readonly edges: readonly number[];
  readonly faces: readonly number[];
}

export interface Unrepaired {
  /** Ids of the healed Shape. */
  readonly defect: Defect;
  readonly reason: string;
}

export interface HealReport {
  /** Defects of the input Shape, by input ids. */
  readonly before: readonly Defect[];
  readonly repairs: readonly Repair[];
  readonly unrepaired: readonly Unrepaired[];
  readonly issuesBefore: readonly BrepIssue[];
  readonly issuesAfter: readonly BrepIssue[];
  /** The healed Shape passes `validate`. */
  readonly valid: boolean;
  /** Checks that could not run (a sliver-face check needs measurable faces). */
  readonly notes: readonly string[];
}

export interface HealResult extends EditResult {
  readonly report: HealReport;
}

/** Detect duplicate vertices, vertex/edge gaps, free edges and slivers on `shape`. */
export function findDefects(
  shape: Shape,
  options: HealOptions = {},
): Result<readonly Defect[], ModelingError> {
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  return unwrapBrepDomain(rustBrepFindDefects(shape, options));
}

/** Heal bounded-tolerance defects on `shape` and return the repaired shape, provenance and report. */
export function heal(shape: Shape, options: HealOptions = {}): Result<HealResult, ModelingError> {
  const guard = precheckJsShape(shape);
  if (guard !== undefined) return err(brepError(guard.code, guard.message, guard.ids));
  const res = unwrapBrepDomain(rustBrepHeal(shape, options));
  if (!res.ok) return res;
  const report = res.value.report as HealReport;
  const outShape = report.repairs.length === 0 ? shape : deepFreeze(res.value.shape as Shape);
  return ok({
    shape: outShape,
    provenance: res.value.provenance,
    report,
  });
}
