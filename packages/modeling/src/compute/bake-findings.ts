import type { BakeBounds } from './job';

/**
 * Shared constants and types for located bake findings (clustering runs in Rust).
 */
export const FINDING_KIND = { above: 0, below: 1, stray: 2, miss: 3 } as const;

/** kind, group, cell x y z (stray: part, 0, 0), base face, detail face (stray: -1), count, worst, bounds min xyz, max xyz. */
export const FINDING_WIDTH = 15;

/** A hovering detail part's static facts (audit A3). */
export interface StrayPart {
  readonly gap: number;
  readonly bounds: BakeBounds;
  /** Detail faces of the part, ascending. */
  readonly faces: readonly number[];
}
