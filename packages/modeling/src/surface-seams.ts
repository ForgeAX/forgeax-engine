import type { PatchSide } from './nurbs-surface';

/** Two patch sides declared shared by a patch layout (by patch index in the surface call). */
export interface DeclaredSeam {
  readonly a: number;
  readonly sideA: PatchSide;
  readonly b: number;
  readonly sideB: PatchSide;
}
