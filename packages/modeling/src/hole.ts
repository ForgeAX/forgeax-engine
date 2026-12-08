import type { Point2 } from './primitives';
import type { ThreadGeometry } from './thread-sweep';
import type { ThreadDesignation } from './threads';

export type HoleKind = 'simple' | 'counterbore' | 'countersink' | 'tapped';

type HoleShape =
  | { readonly kind: 'simple'; readonly diameter: number }
  | {
      readonly kind: 'counterbore';
      readonly diameter: number;
      readonly counterbore: { readonly diameter: number; readonly depth: number };
    }
  | {
      readonly kind: 'countersink';
      readonly diameter: number;
      /** Rim diameter at the face and the included cone angle in degrees (default 90). */
      readonly countersink: { readonly diameter: number; readonly angle?: number };
    }
  | {
      readonly kind: 'tapped';
      readonly thread: ThreadDesignation;
      /** 'modeled' sweeps the helical groove into the bore; 'cosmetic' (default) leaves it smooth. */
      readonly threadGeometry?: ThreadGeometry;
    };

export type HoleCutOptions = HoleShape & {
  /** Depth below the face, or `'through'` to cut the whole solid along the axis. */
  readonly depth: number | 'through';
  /** Hole axes in the planar face's frame; see `Model.hole`. */
  readonly centers: readonly Point2[];
  readonly label?: string;
  readonly tag?: string;
  readonly material?: string;
} & (
    | { readonly segments?: number; readonly tolerance?: never }
    | { readonly segments?: never; readonly tolerance: number }
  );
