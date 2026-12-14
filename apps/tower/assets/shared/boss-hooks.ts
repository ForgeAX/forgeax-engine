import {
  COMBAT_ZONE,
  type Vec2,
  type Vec3,
  isPointInShallowWater,
  overlapsCombatZone,
} from './hall-layout.ts';

// ---------------------------------------------------------------------------
// Boss Encounter Spatial Hooks (no Boss mesh/AI fabricated in this phase)
// ---------------------------------------------------------------------------

export interface BossSeatAnchor {
  readonly pos: Vec3;
  readonly forward: Vec3;
  readonly sitHeightM: number;
}

export interface ApproachInteractionZone {
  readonly center: Vec3;
  readonly radiusM: number;
  readonly stairEntryPos: Vec3;
}

export interface EncounterCameraCue {
  readonly pos: Vec3;
  readonly target: Vec3;
  readonly fovDeg: number;
}

export interface ArenaCombatBounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly floorY: number;
}

export interface BossEncounterHooks {
  readonly bossSeatAnchor: BossSeatAnchor;
  readonly approachInteractionZone: ApproachInteractionZone;
  readonly encounterCameraCue: EncounterCameraCue;
  readonly arenaCombatBounds: ArenaCombatBounds;
}

/**
 * Frozen Boss encounter anchors matching `IMPLEMENTATION_PLAN.md` §5.
 * Registered into the ECS World as a read-only resource by `world.pack.ts`.
 */
export const BOSS_ENCOUNTER_HOOKS: BossEncounterHooks = Object.freeze({
  bossSeatAnchor: Object.freeze({
    pos: [0.0, 1.85, -14.85] as const,
    forward: [0.0, 0.0, 1.0] as const,
    sitHeightM: 0.8,
  }),
  approachInteractionZone: Object.freeze({
    center: [0.0, 1.05, -13.2] as const,
    radiusM: 2.8,
    stairEntryPos: [0.0, 0.02, -10.8] as const,
  }),
  encounterCameraCue: Object.freeze({
    pos: [0.0, 2.0, -7.8] as const,
    target: [0.0, 2.3, -15.0] as const,
    fovDeg: 40,
  }),
  arenaCombatBounds: Object.freeze({
    minX: COMBAT_ZONE.minX,
    maxX: COMBAT_ZONE.maxX,
    minZ: COMBAT_ZONE.minZ,
    maxZ: COMBAT_ZONE.maxZ,
    floorY: COMBAT_ZONE.floorY,
  }),
});

/** Returns true if `(x, z)` lies inside the unobstructed central combat arena bounds. */
export function isInsideArenaCombatBounds(x: number, z: number): boolean {
  return overlapsCombatZone(x, z, 0);
}

// ---------------------------------------------------------------------------
// Shallow Water Footstep Ripple Queue Contract
// ---------------------------------------------------------------------------

export interface WaterRippleEvent {
  readonly worldX: number;
  readonly worldZ: number;
  readonly radiusM: number;
  readonly strength: number;
  readonly createdAtSec: number;
}

export interface WaterRippleHooks {
  readonly maxSlots: number;
  /** Advances the deterministic simulation clock used to timestamp queued ripples. */
  readonly setSimTime: (timeSec: number) => void;
  /**
   * Queues a localized footstep ripple on the 2 cm shallow water sheet.
   * Returns `false` if `(worldXZ)` falls outside shallow water (e.g. on the dry altar dais).
   */
  readonly triggerStepRipple: (worldXZ: Vec2, radiusM?: number, strength?: number) => boolean;
  /** Returns active ripples still within `lifetimeSec` and prunes expired entries. */
  readonly drainActiveRipples: (nowSec?: number) => readonly WaterRippleEvent[];
  /** Non-mutating snapshot of currently queued ripples. */
  readonly peekRipples: () => readonly WaterRippleEvent[];
  readonly clear: () => void;
}

export interface WaterRippleHooksOptions {
  readonly maxSlots?: number;
  readonly lifetimeSec?: number;
  readonly defaultRadiusM?: number;
  readonly defaultStrength?: number;
}

/**
 * Creates a deterministic bounded ring-buffer queue for localized shallow-water step ripples.
 * Never calls `Date.now()`; timestamps come exclusively from deterministic simulation time.
 */
export function createWaterRippleHooks(options: WaterRippleHooksOptions = {}): WaterRippleHooks {
  const maxSlots = Math.max(1, Math.floor(options.maxSlots ?? 16));
  const lifetimeSec = Math.max(0.1, options.lifetimeSec ?? 2.4);
  const defaultRadiusM = Math.max(0.05, options.defaultRadiusM ?? 0.65);
  const defaultStrength = Math.max(0.0, Math.min(1.0, options.defaultStrength ?? 0.35));

  let simTimeSec = 0;
  let queue: WaterRippleEvent[] = [];

  return {
    maxSlots,
    setSimTime(timeSec: number): void {
      if (Number.isFinite(timeSec) && timeSec >= 0) {
        simTimeSec = timeSec;
      }
    },
    triggerStepRipple(
      worldXZ: Vec2,
      radiusM = defaultRadiusM,
      strength = defaultStrength,
    ): boolean {
      const [worldX, worldZ] = worldXZ;
      if (!Number.isFinite(worldX) || !Number.isFinite(worldZ)) return false;
      if (!isPointInShallowWater(worldX, worldZ)) return false;

      const clampedRadius = Math.max(0.05, Math.min(4.0, Number.isFinite(radiusM) ? radiusM : defaultRadiusM));
      const clampedStrength = Math.max(
        0.0,
        Math.min(1.0, Number.isFinite(strength) ? strength : defaultStrength),
      );

      const event: WaterRippleEvent = Object.freeze({
        worldX,
        worldZ,
        radiusM: clampedRadius,
        strength: clampedStrength,
        createdAtSec: simTimeSec,
      });

      if (queue.length >= maxSlots) {
        queue.shift();
      }
      queue.push(event);
      return true;
    },
    drainActiveRipples(nowSec = simTimeSec): readonly WaterRippleEvent[] {
      const current = Number.isFinite(nowSec) ? nowSec : simTimeSec;
      simTimeSec = current;
      queue = queue.filter(
        (evt) => current >= evt.createdAtSec && current - evt.createdAtSec <= lifetimeSec,
      );
      return Object.freeze([...queue]);
    },
    peekRipples(): readonly WaterRippleEvent[] {
      return Object.freeze([...queue]);
    },
    clear(): void {
      queue = [];
    },
  };
}
