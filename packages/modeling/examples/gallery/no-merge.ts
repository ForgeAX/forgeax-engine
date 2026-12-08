// Test-only stand-in for planar-cross coplanar merge: every kept cell becomes its own face region, with no
// coplanar merge and no collinear-vertex trim. This reproduces the pre-#648 fragmented boolean result.
import type { P3 } from '../../src/brep/vec.ts';

export interface KeptCell {
  readonly group: number;
  readonly ring: readonly number[];
}

export interface MergedRegion {
  readonly group: number;
  readonly outer: readonly number[];
  readonly holes: readonly (readonly number[])[];
}

export interface MergeInput {
  readonly cells: readonly KeptCell[];
  readonly position: (id: number) => P3;
  readonly normalOf: (group: number) => P3;
}

export function mergeCoplanarCells(input: MergeInput): MergedRegion[] {
  return input.cells.map((cell) => ({ group: cell.group, outer: cell.ring, holes: [] }));
}
