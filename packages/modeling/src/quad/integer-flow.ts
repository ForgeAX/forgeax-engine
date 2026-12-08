// QuadriFlow integer consistency (Huang et al. 2018, Sections 3.1-3.2): edge offsets are adjusted
// by minimum-L1 flow until every triangle's oriented integer offset sum is zero. Delegates to the
// Rust/WASM kernel (`@forgeax/modeling-kernel`).

import { err, ok, type Result } from '@forgeax/engine-types';
import { rustQuadIntegerFlow } from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';
import type { PositionField } from './field';

export interface IntegerEdgeOffset {
  readonly vertices: readonly [number, number];
  readonly offset: readonly [number, number];
}

export interface IntegerFlowOptions {
  /** Skip the flow adjustment, for the falsifier test. */
  readonly flowDisabled?: boolean;
  /** Maximum absolute corrected edge offset. Default max(8, largest input offset). */
  readonly maxCapacity?: number;
  /** Maximum phases for the underlying min-cost flow. */
  readonly maxPhases?: number;
}

export interface IntegerFlowReport {
  readonly faces: number;
  readonly edges: number;
  readonly boundaryEdges: number;
  readonly initialSingularities: number;
  readonly finalSingularities: number;
  readonly initialChargeL1: number;
  readonly finalChargeL1: number;
  readonly changedEdges: number;
  readonly changeL1: number;
  readonly capacity: number;
  readonly flowDisabled: boolean;
}

export interface IntegerFlowResult {
  readonly offsets: readonly IntegerEdgeOffset[];
  readonly report: IntegerFlowReport;
}

/** Minimum-L1 offset correction; invalid or bounded-infeasible fields return a structured error. */
export function solveIntegerOffsets(
  field: PositionField,
  options: IntegerFlowOptions = {},
): Result<IntegerFlowResult, ModelingError> {
  const res = rustQuadIntegerFlow(field, options);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(res.value.value);
}
