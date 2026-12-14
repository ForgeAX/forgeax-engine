// Visibility-driven animation detail (character animation design, section 8). A visibility
// writer fills `screenFraction` and `shadowVisible` one frame late; the player system picks
// a tier, evaluates the rig at that tier's rate and stage set, and skips it otherwise.
// Stage 0 (clocks, events, root motion) runs every frame for every tier.

import { defineComponent, type World } from '@forgeax/engine-ecs';

export const AnimationLod = defineComponent('AnimationLod', {
  // Settings. Empty thresholds = [0.25, 0.08, 0.02]: the screen-height fractions at or
  // above which tiers 0, 1 and 2 apply; below the last, tier 3.
  thresholds: { type: 'array<f32>' },
  // Empty = [1, 2, 4, 8]: evaluate every n-th frame at tiers 0 to 3.
  rates: { type: 'array<u8>' },
  // Rate for a character seen only by a shadow view; it runs the base layer only.
  shadowRate: { type: 'u8', default: 4 },
  // Relative band around each threshold that a tier change must cross.
  hysteresis: { type: 'f32', default: 0.1 },
  // The visibility writer's bounding sphere: the reference pose's reach from the root
  // joint, times this factor for the mesh around the joints.
  boundsScale: { type: 'f32', default: 1.25 },
  // Feedback from the visibility writer: the largest screen-height fraction over the
  // main views (0 = in none), and whether any shadow view sees the character.
  screenFraction: { type: 'f32', default: 1 },
  shadowVisible: { type: 'bool', default: false },
  // Output: the tier of the last frame (ANIMATION_TIER_*).
  tier: { type: 'u8', default: 0 },
});

/** Visible tiers 0 to 3, then shadow-only and hidden. */
export const ANIMATION_TIER_SHADOW = 4;
export const ANIMATION_TIER_HIDDEN = 5;
const TIER_COUNT = 6;

const DEFAULT_THRESHOLDS: readonly number[] = [0.25, 0.08, 0.02];
const DEFAULT_RATES: readonly number[] = [1, 2, 4, 8];

/** The tier for `fraction`, keeping `previous` until a threshold's band is crossed. */
export function selectAnimationTier(
  fraction: number,
  shadowVisible: boolean,
  previous: number,
  thresholds: ArrayLike<number>,
  hysteresis: number,
): number {
  if (!(fraction > 0)) return shadowVisible ? ANIMATION_TIER_SHADOW : ANIMATION_TIER_HIDDEN;
  const list = thresholds.length === 3 ? thresholds : DEFAULT_THRESHOLDS;
  const band = hysteresis > 0 ? hysteresis : 0;
  let tier = 0;
  for (let k = 0; k < 3; k++) {
    // Boundary k separates tier k from k + 1; leaving the side `previous` is on needs the band.
    const scale = previous <= k ? 1 - band : 1 + band;
    if (fraction < (list[k] as number) * scale) tier = k + 1;
  }
  return tier;
}

/** Frames between evaluations at `tier`; 0 = never. */
export function animationTierRate(
  tier: number,
  rates: ArrayLike<number>,
  shadowRate: number,
): number {
  if (tier === ANIMATION_TIER_HIDDEN) return 0;
  if (tier === ANIMATION_TIER_SHADOW) return Math.max(1, shadowRate);
  const list = rates.length === 4 ? rates : DEFAULT_RATES;
  return Math.max(1, list[tier] as number);
}

/** Rig evaluations and skips of the last animation update, and the players per tier. */
export interface AnimationLodStats {
  evaluated: number;
  skipped: number;
  readonly tiers: Uint32Array;
}

const statsByWorld = new WeakMap<World, AnimationLodStats>();
const refreshByWorld = new WeakSet<World>();

/** Counters of the World's last animation update. */
export function animationLodStats(world: World): AnimationLodStats {
  let stats = statsByWorld.get(world);
  if (stats === undefined) {
    stats = { evaluated: 0, skipped: 0, tiers: new Uint32Array(TIER_COUNT) };
    statsByWorld.set(world, stats);
  }
  return stats;
}

/**
 * Evaluate every LOD-gated rig on the next update regardless of tier, so a camera cut
 * shows no pose from before the cut.
 */
export function requestAnimationLodRefresh(world: World): void {
  refreshByWorld.add(world);
}

/** Consume a pending refresh request; true once per request. */
export function takeAnimationLodRefresh(world: World): boolean {
  return refreshByWorld.delete(world);
}
