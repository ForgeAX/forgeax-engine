import type { Result } from '@forgeax/engine-types';
import { rustBrepClearanceBetween } from '@forgeax/modeling-kernel';
import type { ModelingError } from '../../errors';
import { unwrapBrepDomain } from '../ops';
import type { Shape } from '../types';
import type { P3 } from '../vec';
import type { Foot, SearchOptions } from './distance';

/**
 * `clear`: the solids are apart by `gap > touch`. `touching`: the surfaces meet within the shapes'
 * tolerance and no sampled boundary point of either lies inside the other. `interfering`: a sampled
 * boundary point of one lies strictly inside the other, `depth` deep. `contained`: one solid lies
 * wholly inside the other with `gap` between the surfaces.
 */
export type ClearanceKind = 'clear' | 'touching' | 'interfering' | 'contained';

export interface Clearance {
  readonly kind: ClearanceKind;
  /** Minimum surface-to-surface distance (witness points `pointA`, `pointB`); 0 when the surfaces meet. */
  readonly gap: number;
  /** `gap` lies in `[gap - errorBound, gap]`. */
  readonly errorBound: number;
  readonly pointA: P3;
  readonly pointB: P3;
  readonly footA: Foot;
  readonly footB: Foot;
  /**
   * Lower bound of how far the sampled boundary reaches into the other solid (0 unless `interfering`);
   * a certificate that the overlap is at least this deep, not the minimum translation distance.
   */
  readonly depth: number;
  /** The sampled boundary point that attains `depth`, with the shape whose surface it lies on. */
  readonly deepest: { readonly point: P3; readonly of: 'a' | 'b' } | undefined;
  readonly samples: number;
}

export interface ClearanceOptions extends SearchOptions {
  /** Piece-split levels used to sample each boundary (default 3). */
  readonly sampleDepth?: number;
}

/**
 * Minimum distance between two closed solids with witness points, and whether they are clear, touching,
 * interfering or nested, delegated to the Rust/WASM kernel.
 */
export function clearanceBetween(
  a: Shape,
  b: Shape,
  options?: ClearanceOptions,
): Result<Clearance, ModelingError> {
  return unwrapBrepDomain(rustBrepClearanceBetween(a, b, options));
}
