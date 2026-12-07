// Min-cost flow with integer capacities and nonnegative integer costs.
// Delegates the primal-dual successive shortest paths solver (Dijkstra on reduced costs + Dinic
// blocking flows) to the Rust/WASM kernel (`@forgeax/modeling-kernel`).

import { err, ok, type Result } from '@forgeax/engine-types';
import { rustQuadMinCostFlow } from '@forgeax/modeling-kernel';
import { type ModelingError, type ModelingErrorCode, modelingError } from '../errors';
import { kernelErrorToModelingError } from '../mesh-store-rust';

/** Largest capacity or cost accepted; keeps every path cost and potential an exact double. */
export const FLOW_VALUE_LIMIT = 1 << 30;

export interface FlowProblem {
  readonly nodeCount: number;
  /** Arc k goes from `from[k]` to `to[k]`. */
  readonly from: ArrayLike<number>;
  readonly to: ArrayLike<number>;
  readonly capacity: ArrayLike<number>;
  readonly cost: ArrayLike<number>;
  /** Positive = node supplies that much flow, negative = node demands it. */
  readonly supply: ArrayLike<number>;
}

export interface FlowSolution {
  /** True when every supply was shipped and every demand met (supplies must sum to zero). */
  readonly feasible: boolean;
  /** Flow on each input arc. */
  readonly flow: Int32Array;
  /** Sum of cost * flow over the input arcs. */
  readonly cost: number;
  readonly shipped: number;
  /** Total positive supply. */
  readonly required: number;
  readonly dijkstraRounds: number;
}

export interface FlowOptions {
  /** Cap on Dijkstra rounds plus blocking-flow phases; default 1e7. */
  readonly maxPhases?: number;
}

/**
 * Ships every positive supply to the demands at minimum cost. An infeasible instance is a normal
 * outcome (`feasible: false`, flow is a maximum flow of minimum cost among maximum flows).
 */
export function minCostFlow(
  problem: FlowProblem,
  options: FlowOptions = {},
): Result<FlowSolution, ModelingError> {
  const res = rustQuadMinCostFlow(problem, options);
  if (!res.ok) return err(kernelErrorToModelingError(res.error));
  if (!res.value.ok) {
    const e = res.value.error;
    return err(
      modelingError(e.code as ModelingErrorCode, e.expected, e.detail, e.hint ?? undefined),
    );
  }
  return ok(res.value.value);
}
