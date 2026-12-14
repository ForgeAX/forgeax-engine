import type { EntityHandle } from '@forgeax/engine/ecs';
import type { Vec3 } from './package-guids.ts';

/** Standardized physics collision group bitmasks shared between kit and host games. */
export const COLLISION_GROUPS = Object.freeze({
  ENV_STATIC: 1 << 0,
  PLAYER_BODY: 1 << 1,
  ENEMY_BODY: 1 << 2,
  HURTBOX_SENSOR: 1 << 3,
} as const);

/** Full Dark Souls III 2H Greatsword protagonist action state union. */
export type PlayerActionState =
  | 'idle'
  | 'walk'
  | 'jog'
  | 'sprint'
  | 'guard_idle'
  | 'guard_walk'
  | 'roll'
  | 'backstep'
  | 'r1_1'
  | 'r1_2'
  | 'r1_3'
  | 'r2_charge'
  | 'r2_1_tap'
  | 'r2_1_full'
  | 'r2_2'
  | 'r2_3'
  | 'roll_r1'
  | 'run_r1'
  | 'backstep_r1'
  | 'estus_drink'
  | 'guard_impact'
  | 'guard_break'
  | 'stagger_light'
  | 'stagger_heavy'
  | 'death';

export type ImpactTier = 'light' | 'medium' | 'heavy';

/** Individual lockable bone/socket on a target (e.g., torso, head, wing, limb). */
export interface LockSocketSpec {
  readonly socketId: string;
  /** Optional scene/skeleton entity key; when omitted, `localOffset` is resolved from target root. */
  readonly entityKey?: string;
  readonly localOffset: Vec3;
  enabled: boolean;
}

/** Component/registry contract attached to any enemy, boss, or dummy to enable DS3 lock-on. */
export interface LockableTargetData {
  readonly targetId: string;
  readonly entity: EntityHandle;
  enabled: boolean;
  /** Acquisition score bias (e.g., +0.20 for bosses, 0 for standard foes). */
  readonly priorityBias: number;
  readonly maxAcquireRangeM: number;
  readonly maxMaintainRangeM: number;
  readonly sockets: readonly LockSocketSpec[];
  /** Optional HP ratio reader for displaying target health bar above lock reticle. */
  readonly getHpRatio?: () => number | null;
}

/** Capsule hurtbox exposed by players, enemies, bosses, or dummies for swept blade checks. */
export interface HurtboxCapsuleData {
  readonly targetId: string;
  readonly owner: EntityHandle;
  readonly worldBottom: [number, number, number];
  readonly worldTop: [number, number, number];
  readonly radius: number;
  active: boolean;
}

/** Bidirectional damage envelope shared between player swings and enemy/boss attacks. */
export interface DamageRequest {
  readonly attacker: EntityHandle;
  readonly target: EntityHandle;
  readonly attackId: string;
  readonly physicalDamage: number;
  readonly poiseDamage: number;
  readonly staminaDamage: number;
  readonly hitWorldPos: Vec3;
  /** Unit horizontal vector pointing from attacker toward target. */
  readonly hitDirXZ: Vec3;
  readonly impactTier: ImpactTier;
}

export type DamageOutcome =
  | 'evaded_iframes'
  | 'guarded'
  | 'guard_broken'
  | 'hyper_armored'
  | 'staggered'
  | 'killed';

export interface DamageResult {
  readonly outcome: DamageOutcome;
  readonly hpDamageApplied: number;
  readonly staminaDamageApplied: number;
  readonly hitstopSec: number;
}

/** Pure data audio event emitted by the player module for optional WebAudio synthesis or host SFX. */
export type PlayerAudioEventKind =
  | 'footstep_walk'
  | 'footstep_jog'
  | 'footstep_sprint'
  | 'roll_whoosh'
  | 'roll_land'
  | 'sword_swing_light'
  | 'sword_swing_heavy'
  | 'sword_hit_flesh'
  | 'guard_clang'
  | 'guard_break'
  | 'estus_drink'
  | 'player_hurt'
  | 'player_death';

export interface PlayerAudioEvent {
  readonly kind: PlayerAudioEventKind;
  readonly worldPos: Vec3;
  readonly intensity: number;
  readonly timeSec: number;
}

/** Pure data VFX burst event emitted on combat impacts, guard clangs, or guard breaks. */
export type PlayerVfxEventKind = 'guard_sparks' | 'guard_break_ring' | 'hit_sparks' | 'charge_flash';

export interface PlayerVfxEvent {
  readonly kind: PlayerVfxEventKind;
  readonly worldPos: Vec3;
  readonly normal: Vec3;
  readonly intensity: number;
  readonly timeSec: number;
}

/** Cross-realm MessagePort channel between engine controller and ShadowRoot Souls HUD. */
export const SOULS_HUD_STATE_CHANNEL = 'souls-player-kit/hud-state' as const;

export type ActiveInputDevice = 'kbm' | 'gamepad';
export type GamepadGlyphStyle = 'playstation' | 'xbox';

export interface PlayerHudSnapshot {
  readonly active: boolean;
  /** Omitted by older hosts, which use keyboard hints. */
  readonly inputDevice?: ActiveInputDevice;
  /** Slot used to identify the active controller's glyphs on the frontend. */
  readonly activeGamepadSlot?: number;
  readonly pointerLocked: boolean;
  readonly hudPromptHidden: boolean;
  readonly hp: number;
  readonly maxHp: number;
  readonly stamina: number;
  readonly maxStamina: number;
  readonly exhausted: boolean;
  readonly estusCount: number;
  readonly estusMax: number;
  readonly actionState: PlayerActionState;
  readonly lockOn: {
    readonly active: boolean;
    readonly targetId: string | null;
    readonly socketId: string | null;
    /** Normalized viewport coordinates in [0, 1]. */
    readonly screenNormX: number;
    readonly screenNormY: number;
    readonly switchPulseSeq: number;
    readonly targetHpRatio: number | null;
  };
  readonly dummy: {
    readonly enabled: boolean;
    readonly attacking: boolean;
  };
}

export interface PlayerHudStateMessage {
  readonly channel: typeof SOULS_HUD_STATE_CHANNEL;
  readonly kind: 'snapshot';
  readonly state: PlayerHudSnapshot;
}

/** Read-only `gameProjection` snapshot for automated Playwright / playthrough verification. */
export interface PlayerTelemetrySnapshot {
  readonly hunter: {
    readonly state: 'unloaded' | 'loading' | 'ready' | 'failed';
    readonly error: string | null;
    readonly bones: number;
    readonly meshes: number;
    readonly mainGripErrorM: number;
    readonly supportGripErrorM: number;
    readonly supportWeight: number;
  };
  readonly active: boolean;
  readonly pos: Vec3;
  readonly yawRad: number;
  readonly grounded: boolean;
  readonly actionState: PlayerActionState;
  readonly stateFrame: number;
  readonly iFramesActive: boolean;
  readonly hyperArmorActive: boolean;
  readonly hitstopRemainingSec: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly stamina: number;
  readonly maxStamina: number;
  readonly exhausted: boolean;
  readonly estusCount: number;
  readonly camera: {
    readonly pos: Vec3;
    readonly target: Vec3;
    readonly yawRad: number;
    readonly pitchRad: number;
    readonly armLength: number;
    readonly occluded: boolean;
    readonly recentering: boolean;
    readonly playerOpacity: number;
  };
  readonly lockOn: {
    readonly active: boolean;
    readonly targetId: string | null;
    readonly socketId: string | null;
    readonly distanceM: number;
    readonly losBlockedSec: number;
  };
  readonly dummy: {
    readonly enabled: boolean;
    readonly attacking: boolean;
    readonly hp: number;
    readonly maxHp: number;
  };
}
