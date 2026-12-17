import { SHOT1 } from '../env/approach-layout.ts';
import { SHOT2 } from '../env/threshold-layout.ts';
import { ACTIVE_SHOT } from './active-shot.ts';

export interface HeldShot {
  readonly position: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  /** Vertical field of view in radians. */
  readonly fov: number;
}

/**
 * Photo mode. When set, the game camera stays on this key shot instead of following the
 * player, so a capture is taken through the real game camera with every effect component
 * it carries. `ACTIVE_SHOT` (active-shot.ts) selects it; 'play' releases the camera.
 */
export const HELD_SHOT: HeldShot | undefined = ACTIVE_SHOT === 'approach' ? SHOT1 : ACTIVE_SHOT === 'threshold' ? SHOT2 : undefined;
