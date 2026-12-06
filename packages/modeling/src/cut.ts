import type { Tuple3 } from './geom';

// ---- loop cut --------------------------------------------------------------------

export interface LoopCutOptions {
  /** Number of parallel cuts (>= 1). */
  readonly cuts: number;
}

// ---- plane cuts --------------------------------------------------------------------

export interface CutPlane {
  readonly point: Tuple3;
  readonly normal: Tuple3;
}

export interface PlaneCutOptions extends CutPlane {
  /** Which side of the plane survives; `positive` is the side `normal` points to. */
  readonly keep: 'positive' | 'negative';
  /** Close each opening on the plane with an n-gon cap (role `cap`, sharp rim); default false. */
  readonly fillHoles?: boolean;
}

// ---- support loops -----------------------------------------------------------------

export interface SupportLoopOptions {
  /**
   * Distance of each loop from the selected edges, meters (one or two values, typically
   * 0.002 to 0.003; the second loop lies farther out).
   */
  readonly offset: number | readonly number[];
}
