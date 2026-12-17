import type {
  DamageRequest,
  DamageResult,
  ImpactTier,
  PlayerActionState,
  PlayerAudioEvent,
  PlayerAudioEventKind,
  PlayerVfxEvent,
  PlayerVfxEventKind,
} from '../contracts/combat-contract.ts';
import type {
  SoulsPlayerStatsOverride,
  SurfaceEventKind,
  SurfaceFeedbackEvent,
} from '../contracts/host-adapter.ts';
import type { Vec2, Vec3 } from '../contracts/package-guids.ts';
import {
  ACTION_FRAME_DATA,
  type ActionCombatState,
  type ActionFrameData,
  COMBAT_CONSTANTS,
  FIXED_DT,
  GUARD_IMPACT_BY_TIER,
  GUARD_IMPACT_CURVES,
  INPUT_CONSTANTS,
  type LocomotionState,
  MOVEMENT_CONSTANTS,
  isFrameInWindow,
  isLocomotionState,
  sampleLungeVelocityMps,
} from './constants.ts';
import {
  type BufferedActionKind,
  PlayerInputBuffer,
  type RawPlayerInput,
  type ResolvedPlayerInput,
} from './input-buffer.ts';

/** Per-step world and camera spatial inputs provided by the host controller. */
export interface FsmStepContext {
  readonly worldPos: Vec3;
  /** Normalized horizontal camera forward vector [x, z]. */
  readonly cameraForwardXZ: Vec2;
  /** Normalized horizontal camera right vector [x, z]. */
  readonly cameraRightXZ: Vec2;
  readonly lockOnActive: boolean;
  /** World XZ coordinates of the currently locked target socket when `lockOnActive` is true. */
  readonly lockTargetPosXZ?: Vec2;
  readonly grounded?: boolean;
}

/** Resolved numeric combat stats owned by `PlayerCombatFsm`. */
export interface PlayerCombatStats {
  readonly maxHp: number;
  readonly maxStamina: number;
  readonly staminaRegenPerSec: number;
  readonly weaponAr: number;
  readonly hyperArmorPoise: number;
  readonly guardPhysicalBlock: number;
  readonly guardStability: number;
  readonly estusMax: number;
  readonly estusHealAmount: number;
}

/** Configuration accepted by `new PlayerCombatFsm(config)`. */
export interface PlayerCombatFsmConfig {
  readonly stats?: SoulsPlayerStatsOverride;
  readonly initialYawRad?: number;
  readonly initialWorldPos?: Vec3;
  readonly eventQueueCapacity?: number;
}

/** Active attack strike payload exposed during `attackActive === true` frames. */
export interface ActiveAttackStats {
  readonly swingId: number;
  readonly attackId: ActionCombatState;
  readonly physicalDamage: number;
  readonly motionValue: number;
  readonly poiseDamage: number;
  readonly staminaDamage: number;
  readonly impactTier: ImpactTier;
  readonly hitstopSec: number;
  readonly isFullCharge: boolean;
}

/** Read-only per-step snapshot returned by `PlayerCombatFsm.step()` (reused across ticks). */
export interface FsmStepOutput {
  readonly state: PlayerActionState;
  readonly stateFrame: number;
  readonly stateTotalFrames: number;
  readonly stateNormalizedTime: number;
  readonly yawRad: number;
  readonly desiredVelocityXZ: Vec2;
  readonly desiredDeltaXZ: Vec2;
  readonly iFramesActive: boolean;
  readonly hyperArmorActive: boolean;
  readonly attackActive: boolean;
  readonly trackingActive: boolean;
  readonly hitstopActive: boolean;
  readonly hitstopRemainingSec: number;
  readonly swingId: number;
  readonly hp: number;
  readonly maxHp: number;
  readonly stamina: number;
  readonly maxStamina: number;
  readonly exhausted: boolean;
  readonly estusCount: number;
  readonly estusMax: number;
  readonly r2ChargeRatio: number;
  readonly activeAttack: ActiveAttackStats | null;
}

interface MutableAudioEvent {
  kind: PlayerAudioEventKind;
  worldPos: [number, number, number];
  intensity: number;
  timeSec: number;
}

interface MutableVfxEvent {
  kind: PlayerVfxEventKind;
  worldPos: [number, number, number];
  normal: [number, number, number];
  intensity: number;
  timeSec: number;
}

interface MutableSurfaceEvent {
  kind: SurfaceEventKind;
  worldPos: [number, number, number];
  radiusM: number;
  strength: number;
}

interface MutableActiveAttackStats {
  swingId: number;
  attackId: ActionCombatState;
  physicalDamage: number;
  motionValue: number;
  poiseDamage: number;
  staminaDamage: number;
  impactTier: ImpactTier;
  hitstopSec: number;
  isFullCharge: boolean;
}

interface MutableFsmStepOutput {
  state: PlayerActionState;
  stateFrame: number;
  stateTotalFrames: number;
  stateNormalizedTime: number;
  yawRad: number;
  desiredVelocityXZ: [number, number];
  desiredDeltaXZ: [number, number];
  iFramesActive: boolean;
  hyperArmorActive: boolean;
  attackActive: boolean;
  trackingActive: boolean;
  hitstopActive: boolean;
  hitstopRemainingSec: number;
  swingId: number;
  hp: number;
  maxHp: number;
  stamina: number;
  maxStamina: number;
  exhausted: boolean;
  estusCount: number;
  estusMax: number;
  r2ChargeRatio: number;
  activeAttack: ActiveAttackStats | null;
}

const TWO_PI = Math.PI * 2;
const DEFAULT_EVENT_QUEUE_CAPACITY = 32;

/** Wraps a yaw angle in radians into (-PI, PI]. */
export function wrapYawRad(rad: number): number {
  let a = (rad + Math.PI) % TWO_PI;
  if (a < 0) a += TWO_PI;
  return a - Math.PI;
}

/** Shortest signed angular delta from `fromRad` to `toRad` in [-PI, PI]. */
export function shortestAngleDeltaRad(fromRad: number, toRad: number): number {
  return wrapYawRad(toRad - fromRad);
}

/** Moves `currentRad` toward `targetRad` by at most `maxStepRad`. */
export function approachAngleRad(
  currentRad: number,
  targetRad: number,
  maxStepRad: number,
): number {
  const delta = shortestAngleDeltaRad(currentRad, targetRad);
  if (Math.abs(delta) <= maxStepRad) {
    return wrapYawRad(targetRad);
  }
  return wrapYawRad(currentRad + Math.sign(delta) * maxStepRad);
}

function resolveStats(override?: SoulsPlayerStatsOverride): PlayerCombatStats {
  return Object.freeze({
    maxHp: override?.maxHp ?? COMBAT_CONSTANTS.defaultMaxHp,
    maxStamina: override?.maxStamina ?? COMBAT_CONSTANTS.defaultMaxStamina,
    staminaRegenPerSec: override?.staminaRegenPerSec ?? COMBAT_CONSTANTS.defaultStaminaRegenPerSec,
    weaponAr: override?.weaponAr ?? COMBAT_CONSTANTS.defaultWeaponAr,
    hyperArmorPoise: override?.hyperArmorPoise ?? COMBAT_CONSTANTS.defaultHyperArmorPoise,
    guardPhysicalBlock:
      override?.guardPhysicalBlock ?? COMBAT_CONSTANTS.defaultGuardPhysicalBlock,
    guardStability: override?.guardStability ?? COMBAT_CONSTANTS.defaultGuardStability,
    estusMax: override?.estusMax ?? COMBAT_CONSTANTS.defaultEstusMax,
    estusHealAmount: override?.estusHealAmount ?? COMBAT_CONSTANTS.defaultEstusHealAmount,
  });
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * Full deterministic 60Hz Dark Souls III Two-Handed Greatsword combat state machine.
 * Uses preallocated reusable output and event queues for zero steady-state allocations.
 */
export class PlayerCombatFsm {
  readonly stats: PlayerCombatStats;
  readonly inputBuffer: PlayerInputBuffer;

  private readonly eventCapacity: number;
  private readonly audioPool: MutableAudioEvent[];
  private readonly vfxPool: MutableVfxEvent[];
  private readonly surfacePool: MutableSurfaceEvent[];
  private readonly activeAudioEvents: PlayerAudioEvent[] = [];
  private readonly activeVfxEvents: PlayerVfxEvent[] = [];
  private readonly activeSurfaceEvents: SurfaceFeedbackEvent[] = [];

  private state: PlayerActionState = 'idle';
  private stateFrame = 0;
  private pendingFirstFrame = false;

  private yawRad: number;
  private readonly worldPos: [number, number, number] = [0, 0, 0];
  private velX = 0;
  private velZ = 0;
  private actionDirX = 0;
  private actionDirZ = -1;

  private hp: number;
  private stamina: number;
  private exhausted = false;
  private staminaRegenDelaySec = 0;

  private estusCount: number;
  private estusConsumedInAction = false;
  private estusHealRemaining = 0;
  private estusHealRatePerSec = 0;

  private currentHyperArmorPoise = 0;
  private guardImpactTier: ImpactTier = 'medium';

  private hitstopRemainingSec = 0;
  private swingId = 0;
  private r2ChargeRatio = 0;
  private r2ChargeElapsedSec = 0;
  private sprintPivotTimerSec = 0;
  private footstepTimerSec = 0;

  private readonly mutableAttack: MutableActiveAttackStats = {
    swingId: 0,
    attackId: 'r1_1',
    physicalDamage: 0,
    motionValue: 0,
    poiseDamage: 0,
    staminaDamage: 0,
    impactTier: 'light',
    hitstopSec: 0,
    isFullCharge: false,
  };

  private readonly output: MutableFsmStepOutput;

  constructor(config: PlayerCombatFsmConfig = {}) {
    this.stats = resolveStats(config.stats);
    this.inputBuffer = new PlayerInputBuffer();
    this.eventCapacity = Math.max(8, config.eventQueueCapacity ?? DEFAULT_EVENT_QUEUE_CAPACITY);

    this.audioPool = Array.from({ length: this.eventCapacity }, () => ({
      kind: 'footstep_walk' as PlayerAudioEventKind,
      worldPos: [0, 0, 0] as [number, number, number],
      intensity: 1,
      timeSec: 0,
    }));
    this.vfxPool = Array.from({ length: this.eventCapacity }, () => ({
      kind: 'hit_sparks' as PlayerVfxEventKind,
      worldPos: [0, 0, 0] as [number, number, number],
      normal: [0, 1, 0] as [number, number, number],
      intensity: 1,
      timeSec: 0,
    }));
    this.surfacePool = Array.from({ length: this.eventCapacity }, () => ({
      kind: 'walk' as SurfaceEventKind,
      worldPos: [0, 0, 0] as [number, number, number],
      radiusM: 0.45,
      strength: 0.2,
    }));

    this.yawRad = wrapYawRad(config.initialYawRad ?? Math.PI);
    if (config.initialWorldPos) {
      this.worldPos[0] = config.initialWorldPos[0];
      this.worldPos[1] = config.initialWorldPos[1];
      this.worldPos[2] = config.initialWorldPos[2];
    }
    this.actionDirX = Math.sin(this.yawRad);
    this.actionDirZ = Math.cos(this.yawRad);

    this.hp = this.stats.maxHp;
    this.stamina = this.stats.maxStamina;
    this.estusCount = this.stats.estusMax;

    this.output = {
      state: this.state,
      stateFrame: 0,
      stateTotalFrames: 0,
      stateNormalizedTime: 0,
      yawRad: this.yawRad,
      desiredVelocityXZ: [0, 0],
      desiredDeltaXZ: [0, 0],
      iFramesActive: false,
      hyperArmorActive: false,
      attackActive: false,
      trackingActive: false,
      hitstopActive: false,
      hitstopRemainingSec: 0,
      swingId: 0,
      hp: this.hp,
      maxHp: this.stats.maxHp,
      stamina: this.stamina,
      maxStamina: this.stats.maxStamina,
      exhausted: false,
      estusCount: this.estusCount,
      estusMax: this.stats.estusMax,
      r2ChargeRatio: 0,
      activeAttack: null,
    };
  }

  /** Preallocated audio event queue populated during the current step / damage resolution. */
  get audioEvents(): readonly PlayerAudioEvent[] {
    return this.activeAudioEvents;
  }

  /** Preallocated VFX event queue populated during the current step / damage resolution. */
  get vfxEvents(): readonly PlayerVfxEvent[] {
    return this.activeVfxEvents;
  }

  /** Preallocated surface feedback event queue populated during the current step. */
  get surfaceEvents(): readonly SurfaceFeedbackEvent[] {
    return this.activeSurfaceEvents;
  }

  /** Clears all reusable per-tick event queues without reallocating arrays. */
  clearEvents(): void {
    this.activeAudioEvents.length = 0;
    this.activeVfxEvents.length = 0;
    this.activeSurfaceEvents.length = 0;
  }

  /** Resets the protagonist to full health, stamina, Estus, and neutral idle state. */
  reset(worldPos?: Vec3, yawRad?: number): void {
    this.inputBuffer.reset();
    this.clearEvents();
    this.state = 'idle';
    this.stateFrame = 0;
    this.pendingFirstFrame = false;
    if (yawRad !== undefined) {
      this.yawRad = wrapYawRad(yawRad);
    }
    if (worldPos) {
      this.worldPos[0] = worldPos[0];
      this.worldPos[1] = worldPos[1];
      this.worldPos[2] = worldPos[2];
    }
    this.velX = 0;
    this.velZ = 0;
    this.actionDirX = Math.sin(this.yawRad);
    this.actionDirZ = Math.cos(this.yawRad);

    this.hp = this.stats.maxHp;
    this.stamina = this.stats.maxStamina;
    this.exhausted = false;
    this.staminaRegenDelaySec = 0;

    this.estusCount = this.stats.estusMax;
    this.estusConsumedInAction = false;
    this.estusHealRemaining = 0;
    this.estusHealRatePerSec = 0;

    this.currentHyperArmorPoise = 0;
    this.guardImpactTier = 'medium';
    this.hitstopRemainingSec = 0;
    this.swingId = 0;
    this.r2ChargeRatio = 0;
    this.r2ChargeElapsedSec = 0;
    this.sprintPivotTimerSec = 0;
    this.footstepTimerSec = 0;

    this.syncOutput(0);
  }

  getState(): PlayerActionState {
    return this.state;
  }

  /** Cancel unfinished tap/hold gestures when their input source disappears. */
  cancelHeldGestures(rollSprint: boolean, heavy: boolean): void {
    this.inputBuffer.cancelHeldGestures(rollSprint, heavy);
    if (heavy && this.state === 'r2_charge') {
      this.state = 'idle';
      this.stateFrame = 0;
      this.pendingFirstFrame = false;
      this.r2ChargeElapsedSec = this.r2ChargeRatio = 0;
    }
  }

  getStateFrame(): number {
    return this.stateFrame;
  }

  getYawRad(): number {
    return this.yawRad;
  }

  getHp(): number {
    return this.hp;
  }

  getStamina(): number {
    return this.stamina;
  }

  isExhausted(): boolean {
    return this.exhausted;
  }

  getEstusCount(): number {
    return this.estusCount;
  }

  getSwingId(): number {
    return this.swingId;
  }

  getHitstopRemainingSec(): number {
    return this.hitstopRemainingSec;
  }

  getCurrentHyperArmorPoise(): number {
    return this.currentHyperArmorPoise;
  }

  /** Directly adjusts HP (useful for tests or host recovery triggers). */
  setHp(value: number): void {
    this.hp = Math.max(0, Math.min(this.stats.maxHp, value));
    this.output.hp = this.hp;
  }

  /** Directly adjusts Stamina and exhaustion state (useful for tests or host effects). */
  setStamina(value: number, exhausted?: boolean): void {
    this.stamina = Math.max(COMBAT_CONSTANTS.minStaminaDebt, Math.min(this.stats.maxStamina, value));
    if (exhausted !== undefined) {
      this.exhausted = exhausted;
    } else if (this.stamina <= 0) {
      this.exhausted = true;
    } else if (this.stamina > 0) {
      this.exhausted = false;
    }
    this.output.stamina = this.stamina;
    this.output.exhausted = this.exhausted;
  }

  /** Triggers or extends hitstop pause without clearing input buffering. */
  triggerHitstop(durationSec: number): void {
    if (durationSec > this.hitstopRemainingSec) {
      this.hitstopRemainingSec = durationSec;
    }
    this.output.hitstopRemainingSec = this.hitstopRemainingSec;
    this.output.hitstopActive = this.hitstopRemainingSec > 0;
  }

  /** True during roll i-frames (F1-F13 inclusive). */
  isIFramesActive(): boolean {
    if (isLocomotionState(this.state)) return false;
    return isFrameInWindow(this.stateFrame, ACTION_FRAME_DATA[this.state].iFrameWindow);
  }

  /** True during greatsword hyper-armor windows. */
  isHyperArmorActive(): boolean {
    if (isLocomotionState(this.state)) return false;
    return isFrameInWindow(this.stateFrame, ACTION_FRAME_DATA[this.state].hyperArmorWindow);
  }

  /** True when the blade hitbox should sweep for hits. */
  isAttackActive(): boolean {
    if (isLocomotionState(this.state)) return false;
    const data = ACTION_FRAME_DATA[this.state];
    return data.isAttack && isFrameInWindow(this.stateFrame, data.activeWindow);
  }

  /** True when the player is holding an active greatsword guard stance. */
  isGuarding(): boolean {
    return (
      this.state === 'guard_idle' ||
      this.state === 'guard_walk' ||
      this.state === 'guard_impact'
    );
  }

  /** True when attack startup tracking is permitted (first 60% of startup, or during R2 charge). */
  isTrackingActive(): boolean {
    if (this.state === 'r2_charge') return true;
    if (isLocomotionState(this.state)) return false;
    const data = ACTION_FRAME_DATA[this.state];
    if (!data.isAttack || data.startupEndFrame <= 0) return false;
    const trackingEndFrame = Math.floor(
      data.startupEndFrame * MOVEMENT_CONSTANTS.attackTrackingStartupRatio,
    );
    return this.stateFrame >= 1 && this.stateFrame <= trackingEndFrame;
  }

  /** Returns active attack stats during active hitbox frames, otherwise null. */
  getActiveAttackStats(): ActiveAttackStats | null {
    if (!this.isAttackActive() || isLocomotionState(this.state)) {
      return null;
    }
    const data = ACTION_FRAME_DATA[this.state];
    let mv = data.motionValue;
    let poiseDmg = data.poiseDamage;
    let stamDmg = data.staminaDamage;
    let hitstopSec = data.hitstopSec;
    let isFullCharge = false;

    if (this.state === 'r2_1_full') {
      const tap = ACTION_FRAME_DATA.r2_1_tap;
      const t = this.r2ChargeRatio;
      mv = lerp(tap.motionValue, data.motionValue, t);
      poiseDmg = Math.round(lerp(tap.poiseDamage, data.poiseDamage, t));
      stamDmg = Math.round(lerp(tap.staminaDamage, data.staminaDamage, t));
      hitstopSec = lerp(tap.hitstopSec, data.hitstopSec, t);
      isFullCharge = t >= 1 - INPUT_CONSTANTS.thresholdEpsilonSec;
    }

    this.mutableAttack.swingId = this.swingId;
    this.mutableAttack.attackId = this.state;
    this.mutableAttack.motionValue = mv;
    this.mutableAttack.physicalDamage = Math.round(this.stats.weaponAr * mv);
    this.mutableAttack.poiseDamage = poiseDmg;
    this.mutableAttack.staminaDamage = stamDmg;
    this.mutableAttack.impactTier = data.impactTier;
    this.mutableAttack.hitstopSec = hitstopSec;
    this.mutableAttack.isFullCharge = isFullCharge;
    return this.mutableAttack;
  }

  /**
   * Advances the combat FSM by one fixed timestep (`dtSec`, default `1/60s`).
   * Hitstop pauses action progression and locomotion while keeping input buffering alive.
   */
  step(rawInput: RawPlayerInput, ctx: FsmStepContext, dtSec: number = FIXED_DT): FsmStepOutput {
    const dt = dtSec > 0 ? dtSec : FIXED_DT;
    this.clearEvents();

    this.worldPos[0] = ctx.worldPos[0];
    this.worldPos[1] = ctx.worldPos[1];
    this.worldPos[2] = ctx.worldPos[2];

    // Input buffer ALWAYS updates, even during hitstop or stagger, so inputs are never dropped.
    const resolved = this.inputBuffer.update(rawInput, dt);

    // Hitstop pauses action/motion progression without dropping buffered inputs.
    if (this.hitstopRemainingSec > 0) {
      this.hitstopRemainingSec = Math.max(0, this.hitstopRemainingSec - dt);
      this.output.desiredVelocityXZ[0] = 0;
      this.output.desiredVelocityXZ[1] = 0;
      this.output.desiredDeltaXZ[0] = 0;
      this.output.desiredDeltaXZ[1] = 0;
      this.syncOutput(dt, true);
      return this.output;
    }

    // Compute world-space wish move direction from camera XZ basis.
    let wishX =
      resolved.moveForward * ctx.cameraForwardXZ[0] + resolved.moveRight * ctx.cameraRightXZ[0];
    let wishZ =
      resolved.moveForward * ctx.cameraForwardXZ[1] + resolved.moveRight * ctx.cameraRightXZ[1];
    const wishLenSq = wishX * wishX + wishZ * wishZ;
    const hasWish = resolved.hasMoveInput && wishLenSq > 1e-8;
    if (hasWish) {
      const invLen = 1 / Math.sqrt(wishLenSq);
      wishX *= invLen;
      wishZ *= invLen;
    } else {
      wishX = 0;
      wishZ = 0;
    }

    // Resolve direction toward lock-on target if active.
    let hasLockDir = false;
    let toTargetX = 0;
    let toTargetZ = 0;
    if (ctx.lockOnActive && ctx.lockTargetPosXZ) {
      const dx = ctx.lockTargetPosXZ[0] - this.worldPos[0];
      const dz = ctx.lockTargetPosXZ[1] - this.worldPos[2];
      const distSq = dx * dx + dz * dz;
      if (distSq > 1e-8) {
        const invDist = 1 / Math.sqrt(distSq);
        toTargetX = dx * invDist;
        toTargetZ = dz * invDist;
        hasLockDir = true;
      }
    }

    // Active Estus heal-over-time ticks independently once F39 has triggered (unless dead).
    if (this.state !== 'death' && this.estusHealRemaining > 0) {
      const healStep = Math.min(this.estusHealRemaining, this.estusHealRatePerSec * dt);
      this.hp = Math.min(this.stats.maxHp, this.hp + healStep);
      this.estusHealRemaining = Math.max(0, this.estusHealRemaining - healStep);
    }

    if (this.state === 'death') {
      this.stepDeath(dt);
    } else if (isLocomotionState(this.state)) {
      this.stepLocomotion(resolved, ctx, hasWish, wishX, wishZ, hasLockDir, toTargetX, toTargetZ, dt);
    } else {
      this.stepCombatAction(
        resolved,
        ctx,
        hasWish,
        wishX,
        wishZ,
        hasLockDir,
        toTargetX,
        toTargetZ,
        dt,
      );
    }

    this.syncOutput(dt, false);
    return this.output;
  }

  /**
   * Resolves incoming enemy/boss damage against i-frames, front 150-degree guard cone,
   * stability stamina drain / guard break (1.2x vuln), hyper-armor poise trade,
   * Estus F39 interrupt boundary, and death.
   */
  applyIncomingDamage(req: DamageRequest): DamageResult {
    if (this.state === 'death') {
      return {
        outcome: 'killed',
        hpDamageApplied: 0,
        staminaDamageApplied: 0,
        hitstopSec: 0,
      };
    }

    // 1. Roll i-frames (F1-F13) completely evade incoming hits.
    if (this.isIFramesActive()) {
      return {
        outcome: 'evaded_iframes',
        hpDamageApplied: 0,
        staminaDamageApplied: 0,
        hitstopSec: 0,
      };
    }

    // Normalize incoming hitDirXZ (points from attacker toward target).
    let dirX = req.hitDirXZ[0];
    let dirZ = req.hitDirXZ[2];
    const dirLenSq = dirX * dirX + dirZ * dirZ;
    let hasHitDir = false;
    if (dirLenSq > 1e-8) {
      const invLen = 1 / Math.sqrt(dirLenSq);
      dirX *= invLen;
      dirZ *= invLen;
      hasHitDir = true;
    }

    const fwdX = Math.sin(this.yawRad);
    const fwdZ = Math.cos(this.yawRad);

    // 2. Front 150-degree guard cone (<= 75 deg between player forward and -hitDirXZ).
    const isWithinGuardCone = hasHitDir
      ? fwdX * -dirX + fwdZ * -dirZ >=
        COMBAT_CONSTANTS.guardConeCosThreshold - INPUT_CONSTANTS.thresholdEpsilonSec
      : true;

    const hitNormal: Vec3 = hasHitDir ? [-dirX, 0.25, -dirZ] : [fwdX, 0.25, fwdZ];

    if (this.isGuarding() && isWithinGuardCone) {
      return this.applyGuardedHit(req, hasHitDir, dirX, dirZ, hitNormal);
    }

    // 3. Unblocked hit (applies 1.2x vulnerability multiplier while guard-broken).
    const vulnMult =
      this.state === 'guard_break' ? COMBAT_CONSTANTS.guardBreakVulnMultiplier : 1.0;
    const hpDmg = req.physicalDamage * vulnMult;
    this.hp = Math.max(0, this.hp - hpDmg);

    // 4. Death check at HP <= 0.
    if (this.hp <= 0) {
      this.enterDeath(hasHitDir, dirX, dirZ);
      this.triggerHitstop(COMBAT_CONSTANTS.hitstopGuardBreakSec);
      this.emitAudio('player_death', this.worldPos, 1.0);
      this.emitVfx('hit_sparks', req.hitWorldPos, hitNormal, 1.0);
      return {
        outcome: 'killed',
        hpDamageApplied: hpDmg,
        staminaDamageApplied: 0,
        hitstopSec: COMBAT_CONSTANTS.hitstopGuardBreakSec,
      };
    }

    // 5. Hyper-Armor poise trade during greatsword swing HA windows.
    if (this.isHyperArmorActive()) {
      this.currentHyperArmorPoise -= req.poiseDamage;
      if (this.currentHyperArmorPoise > 0) {
        const hitstopSec =
          req.impactTier === 'heavy'
            ? COMBAT_CONSTANTS.hitstopHyperArmorHeavySec
            : COMBAT_CONSTANTS.hitstopHyperArmorLightSec;
        this.triggerHitstop(hitstopSec);
        this.emitAudio('player_hurt', req.hitWorldPos, 0.7);
        this.emitVfx('hit_sparks', req.hitWorldPos, hitNormal, 0.85);
        return {
          outcome: 'hyper_armored',
          hpDamageApplied: hpDmg,
          staminaDamageApplied: 0,
          hitstopSec,
        };
      }
    }

    // 6. Stagger (also cleanly enforces Estus interrupt boundary: pre-F39 never consumed charge/HoT;
    //    F39+ already decremented estusCount and started HoT which continues independently).
    const staggerState: ActionCombatState =
      req.impactTier === 'heavy' || req.poiseDamage >= 40 ? 'stagger_heavy' : 'stagger_light';
    this.enterStagger(staggerState, hasHitDir, dirX, dirZ);
    const hitstopSec =
      staggerState === 'stagger_heavy'
        ? COMBAT_CONSTANTS.hitstopHeavySec
        : COMBAT_CONSTANTS.hitstopLightSec;
    this.triggerHitstop(hitstopSec);
    this.emitAudio('player_hurt', req.hitWorldPos, staggerState === 'stagger_heavy' ? 1.0 : 0.75);
    this.emitVfx('hit_sparks', req.hitWorldPos, hitNormal, 1.0);

    return {
      outcome: 'staggered',
      hpDamageApplied: hpDmg,
      staminaDamageApplied: 0,
      hitstopSec,
    };
  }

  private applyGuardedHit(
    req: DamageRequest,
    hasHitDir: boolean,
    dirX: number,
    dirZ: number,
    hitNormal: Vec3,
  ): DamageResult {
    const hpDmg = req.physicalDamage * (1 - this.stats.guardPhysicalBlock);
    const staminaCost = req.staminaDamage * (1 - this.stats.guardStability / 100);
    const prevStamina = this.stamina;

    this.hp = Math.max(0, this.hp - hpDmg);
    this.stamina -= staminaCost;

    // Chip damage kill overrides guard impact/break.
    if (this.hp <= 0) {
      this.stamina = Math.max(0, this.stamina);
      this.enterDeath(hasHitDir, dirX, dirZ);
      this.triggerHitstop(COMBAT_CONSTANTS.hitstopGuardBreakSec);
      this.emitAudio('player_death', this.worldPos, 1.0);
      this.emitVfx('hit_sparks', req.hitWorldPos, hitNormal, 1.0);
      return {
        outcome: 'killed',
        hpDamageApplied: hpDmg,
        staminaDamageApplied: Math.max(0, prevStamina - this.stamina),
        hitstopSec: COMBAT_CONSTANTS.hitstopGuardBreakSec,
      };
    }

    // Guard Break when stamina drops to <= 0.
    if (this.stamina <= 0) {
      this.stamina = 0;
      this.exhausted = true;
      this.staminaRegenDelaySec = COMBAT_CONSTANTS.exhaustedRegenDelaySec;
      this.enterGuardBreak(hasHitDir, dirX, dirZ);
      this.triggerHitstop(COMBAT_CONSTANTS.hitstopGuardBreakSec);
      this.emitAudio('guard_break', req.hitWorldPos, 1.0);
      this.emitVfx('guard_sparks', req.hitWorldPos, hitNormal, 1.0);
      this.emitVfx('guard_break_ring', req.hitWorldPos, [0, 1, 0], 1.0);
      return {
        outcome: 'guard_broken',
        hpDamageApplied: hpDmg,
        staminaDamageApplied: staminaCost,
        hitstopSec: COMBAT_CONSTANTS.hitstopGuardBreakSec,
      };
    }

    // Successful Guard Impact.
    this.staminaRegenDelaySec = Math.max(
      this.staminaRegenDelaySec,
      COMBAT_CONSTANTS.staminaRegenDelaySec,
    );
    this.enterGuardImpact(req.impactTier, hasHitDir, dirX, dirZ);
    this.triggerHitstop(COMBAT_CONSTANTS.hitstopGuardSec);
    this.emitAudio('guard_clang', req.hitWorldPos, req.impactTier === 'heavy' ? 1.0 : 0.78);
    this.emitVfx('guard_sparks', req.hitWorldPos, hitNormal, req.impactTier === 'heavy' ? 1.0 : 0.8);
    return {
      outcome: 'guarded',
      hpDamageApplied: hpDmg,
      staminaDamageApplied: staminaCost,
      hitstopSec: COMBAT_CONSTANTS.hitstopGuardSec,
    };
  }

  private canSpendStamina(): boolean {
    return this.stamina > 0 && !this.exhausted;
  }

  private spendStamina(cost: number): void {
    if (cost <= 0) return;
    this.stamina = Math.max(COMBAT_CONSTANTS.minStaminaDebt, this.stamina - cost);
    if (this.stamina <= 0) {
      this.exhausted = true;
      this.staminaRegenDelaySec = COMBAT_CONSTANTS.exhaustedRegenDelaySec;
    } else {
      this.staminaRegenDelaySec = Math.max(
        this.staminaRegenDelaySec,
        COMBAT_CONSTANTS.staminaRegenDelaySec,
      );
    }
  }

  private regenerateStamina(dt: number, isGuarding: boolean): void {
    if (this.staminaRegenDelaySec > 0) {
      this.staminaRegenDelaySec = Math.max(0, this.staminaRegenDelaySec - dt);
      return;
    }
    if (this.stamina >= this.stats.maxStamina) {
      if (this.exhausted && this.stamina > 0) {
        this.exhausted = false;
      }
      return;
    }
    const mult = isGuarding ? COMBAT_CONSTANTS.guardStaminaRegenMultiplier : 1.0;
    this.stamina = Math.min(
      this.stats.maxStamina,
      this.stamina + this.stats.staminaRegenPerSec * mult * dt,
    );
    if (this.exhausted && this.stamina > 0) {
      this.exhausted = false;
    }
  }

  private stepLocomotion(
    resolved: ResolvedPlayerInput,
    ctx: FsmStepContext,
    hasWish: boolean,
    wishX: number,
    wishZ: number,
    hasLockDir: boolean,
    toTargetX: number,
    toTargetZ: number,
    dt: number,
  ): void {
    // Attempt to consume buffered combat/evasion/Estus action first.
    const buffered = this.inputBuffer.peekKind();
    if (buffered !== null) {
      if (buffered === 'guard') {
        this.inputBuffer.consume();
      } else if (
        this.tryStartActionFromLocomotion(
          buffered,
          resolved,
          hasWish,
          wishX,
          wishZ,
          hasLockDir,
          toTargetX,
          toTargetZ,
        )
      ) {
        this.inputBuffer.consume();
        this.executeActionFrame(resolved, ctx, hasWish, wishX, wishZ, hasLockDir, toTargetX, toTargetZ, dt);
        return;
      }
    }

    const state = this.selectLocomotionState(resolved, hasWish, dt);
    this.moveInLocomotion(state, ctx, hasWish, wishX, wishZ, hasLockDir, toTargetX, toTargetZ, dt);
  }

  private selectLocomotionState(resolved: ResolvedPlayerInput, hasWish: boolean, dt: number): LocomotionState {
    // Select locomotion substate.
    const wantsSprint = resolved.sprintIntent && hasWish && this.canSpendStamina();
    if (wantsSprint) {
      this.state = 'sprint';
    } else if (resolved.guardHeld) {
      this.state = hasWish ? 'guard_walk' : 'guard_idle';
    } else if (hasWish) {
      this.state = resolved.walkHeld ? 'walk' : 'jog';
    } else {
      this.state = 'idle';
    }
    this.stateFrame = 0;

    // Sprint stamina drain & exhaustion check.
    if (this.state === 'sprint') {
      this.stamina -= COMBAT_CONSTANTS.sprintStaminaDrainPerSec * dt;
      this.staminaRegenDelaySec = COMBAT_CONSTANTS.staminaRegenDelaySec;
      if (this.stamina <= 0) {
        this.stamina = 0;
        this.exhausted = true;
        this.staminaRegenDelaySec = COMBAT_CONSTANTS.exhaustedRegenDelaySec;
        this.state = resolved.guardHeld ? 'guard_walk' : resolved.walkHeld ? 'walk' : 'jog';
      }
    } else {
      this.regenerateStamina(dt, this.state === 'guard_idle' || this.state === 'guard_walk');
    }
    return this.state;
  }

  private moveInLocomotion(
    state: LocomotionState,
    ctx: FsmStepContext,
    hasWish: boolean,
    wishX: number,
    wishZ: number,
    hasLockDir: boolean,
    toTargetX: number,
    toTargetZ: number,
    dt: number,
  ): void {
    // Target speed and turn rate.
    let targetSpeed = 0;
    let turnRate: number = MOVEMENT_CONSTANTS.jogTurnRateRadPerSec;

    if (state === 'walk') {
      targetSpeed = MOVEMENT_CONSTANTS.walkSpeedMps;
      turnRate = MOVEMENT_CONSTANTS.walkTurnRateRadPerSec;
    } else if (state === 'jog') {
      targetSpeed = MOVEMENT_CONSTANTS.jogSpeedMps;
      turnRate = MOVEMENT_CONSTANTS.jogTurnRateRadPerSec;
      if (hasLockDir && hasWish) {
        const forwardDot = wishX * toTargetX + wishZ * toTargetZ;
        if (forwardDot < MOVEMENT_CONSTANTS.lockedBackpedalDotThreshold) {
          targetSpeed *= MOVEMENT_CONSTANTS.lockedBackpedalMultiplier;
        }
      }
    } else if (state === 'sprint') {
      targetSpeed = this.stepSprintSpeed(hasWish, wishX, wishZ, dt);
      turnRate = MOVEMENT_CONSTANTS.sprintTurnRateRadPerSec;
    } else if (state === 'guard_walk') {
      targetSpeed = MOVEMENT_CONSTANTS.guardWalkSpeedMps;
      turnRate = MOVEMENT_CONSTANTS.guardTurnRateRadPerSec;
    } else if (state === 'guard_idle') {
      targetSpeed = 0;
      turnRate = MOVEMENT_CONSTANTS.guardTurnRateRadPerSec;
    } else {
      targetSpeed = 0;
    }

    this.turnInLocomotion(hasWish, wishX, wishZ, hasLockDir, toTargetX, toTargetZ, turnRate, dt);

    // Velocity integration with accel/decel inertia.
    const targetVx = hasWish ? wishX * targetSpeed : 0;
    const targetVz = hasWish ? wishZ * targetSpeed : 0;
    this.approachVelocityXZ(
      targetVx,
      targetVz,
      hasWish ? MOVEMENT_CONSTANTS.accelMps2 : MOVEMENT_CONSTANTS.decelMps2,
      dt,
    );

    this.output.desiredVelocityXZ[0] = this.velX;
    this.output.desiredVelocityXZ[1] = this.velZ;
    this.output.desiredDeltaXZ[0] = this.velX * dt;
    this.output.desiredDeltaXZ[1] = this.velZ * dt;

    // Grounded footsteps & surface feedback ripples.
    const grounded = ctx.grounded ?? true;
    if (grounded && hasWish && targetSpeed > 0.2) {
      this.advanceFootsteps(state, dt);
    } else {
      this.footstepTimerSec = 0;
    }
  }

  private stepSprintSpeed(hasWish: boolean, wishX: number, wishZ: number, dt: number): number {
    let targetSpeed = MOVEMENT_CONSTANTS.sprintSpeedMps;
    // Sharp >135 deg sprint pivot triggers brief pivot inertia.
    if (hasWish) {
      const wishYaw = Math.atan2(wishX, wishZ);
      const speedSq = this.velX * this.velX + this.velZ * this.velZ;
      if (
        speedSq > 16 &&
        Math.abs(shortestAngleDeltaRad(this.yawRad, wishYaw)) >
          MOVEMENT_CONSTANTS.sprintPivotThresholdRad
      ) {
        this.sprintPivotTimerSec = MOVEMENT_CONSTANTS.sprintPivotDurationSec;
      }
    }
    if (this.sprintPivotTimerSec > 0) {
      this.sprintPivotTimerSec = Math.max(0, this.sprintPivotTimerSec - dt);
      targetSpeed *= 0.45;
    }
    return targetSpeed;
  }

  private turnInLocomotion(
    hasWish: boolean,
    wishX: number,
    wishZ: number,
    hasLockDir: boolean,
    toTargetX: number,
    toTargetZ: number,
    turnRate: number,
    dt: number,
  ): void {
    // Facing rotation: omnidirectional lock-on sprint faces movement; all other locked locomotion faces target.
    if (this.state === 'sprint') {
      if (hasWish) {
        this.yawRad = approachAngleRad(this.yawRad, Math.atan2(wishX, wishZ), turnRate * dt);
      }
    } else if (hasLockDir) {
      this.yawRad = approachAngleRad(
        this.yawRad,
        Math.atan2(toTargetX, toTargetZ),
        turnRate * dt,
      );
    } else if (hasWish) {
      this.yawRad = approachAngleRad(this.yawRad, Math.atan2(wishX, wishZ), turnRate * dt);
    }
  }

  private tryStartActionFromLocomotion(
    kind: BufferedActionKind,
    resolved: ResolvedPlayerInput,
    hasWish: boolean,
    wishX: number,
    wishZ: number,
    hasLockDir: boolean,
    toTargetX: number,
    toTargetZ: number,
  ): boolean {
    if (kind === 'roll') {
      if (!this.canSpendStamina()) return false;
      this.enterRoll(hasWish, wishX, wishZ);
      return true;
    }
    if (kind === 'backstep') {
      if (!this.canSpendStamina()) return false;
      this.enterBackstep(hasLockDir, toTargetX, toTargetZ);
      return true;
    }
    if (kind === 'r1') {
      if (!this.canSpendStamina()) return false;
      const nextState: ActionCombatState = this.state === 'sprint' ? 'run_r1' : 'r1_1';
      this.enterAttack(nextState);
      return true;
    }
    if (kind === 'r2_tap') {
      if (!this.canSpendStamina()) return false;
      this.enterAttack('r2_1_tap');
      return true;
    }
    if (kind === 'r2_charge') {
      if (!this.canSpendStamina()) return false;
      this.enterR2Charge(resolved.r2HoldSec);
      return true;
    }
    if (kind === 'estus') {
      if (this.estusCount <= 0) return false;
      this.enterEstusDrink();
      return true;
    }
    return false;
  }

  private stepCombatAction(
    resolved: ResolvedPlayerInput,
    ctx: FsmStepContext,
    hasWish: boolean,
    wishX: number,
    wishZ: number,
    hasLockDir: boolean,
    toTargetX: number,
    toTargetZ: number,
    dt: number,
  ): void {
    const state = this.state as ActionCombatState;

    // Special handling for R2 charge hold/release.
    if (state === 'r2_charge') {
      this.stepR2Charge(resolved, ctx, hasWish, wishX, wishZ, hasLockDir, toTargetX, toTargetZ, dt);
      return;
    }

    // Advance frame index (preserving frame 1 if we entered from applyIncomingDamage between ticks).
    if (this.pendingFirstFrame) {
      this.pendingFirstFrame = false;
    } else {
      this.stateFrame += 1;
    }

    const totalFrames = this.getCurrentStateTotalFrames();

    // Check cancels before finishing or executing recovery frames.
    if (
      this.tryCancelFromCombatAction(
        resolved,
        hasWish,
        wishX,
        wishZ,
        hasLockDir,
        toTargetX,
        toTargetZ,
      )
    ) {
      this.executeActionFrame(
        resolved,
        ctx,
        hasWish,
        wishX,
        wishZ,
        hasLockDir,
        toTargetX,
        toTargetZ,
        dt,
      );
      return;
    }

    // Action completed -> return seamlessly to locomotion.
    if (this.stateFrame > totalFrames) {
      this.state = 'idle';
      this.stateFrame = 0;
      this.stepLocomotion(
        resolved,
        ctx,
        hasWish,
        wishX,
        wishZ,
        hasLockDir,
        toTargetX,
        toTargetZ,
        dt,
      );
      return;
    }

    this.executeActionFrame(
      resolved,
      ctx,
      hasWish,
      wishX,
      wishZ,
      hasLockDir,
      toTargetX,
      toTargetZ,
      dt,
    );
  }

  private stepR2Charge(
    resolved: ResolvedPlayerInput,
    ctx: FsmStepContext,
    hasWish: boolean,
    wishX: number,
    wishZ: number,
    hasLockDir: boolean,
    toTargetX: number,
    toTargetZ: number,
    dt: number,
  ): void {
    if (this.pendingFirstFrame) {
      this.pendingFirstFrame = false;
    } else {
      this.stateFrame += 1;
    }
    this.r2ChargeElapsedSec += dt;

    const span = INPUT_CONSTANTS.r2FullChargeSec - INPUT_CONSTANTS.r2ChargeHoldSec;
    const computedRatio = Math.max(
      0,
      Math.min(1, (this.r2ChargeElapsedSec - INPUT_CONSTANTS.r2ChargeHoldSec) / span),
    );
    this.r2ChargeRatio = Math.max(this.r2ChargeRatio, computedRatio);

    // Check release or auto-full-charge release (>= 700ms).
    const hitFull =
      resolved.r2ReleaseEvent === 'full' ||
      this.r2ChargeElapsedSec >= INPUT_CONSTANTS.r2FullChargeSec - INPUT_CONSTANTS.thresholdEpsilonSec ||
      this.stateFrame > ACTION_FRAME_DATA.r2_charge.totalFrames;

    if (hitFull) {
      this.r2ChargeRatio = 1.0;
      this.emitVfx('charge_flash', [this.worldPos[0], this.worldPos[1] + 1.15, this.worldPos[2]], [0, 1, 0], 1.0);
      this.enterAttack('r2_1_full', 1.0);
      this.executeActionFrame(
        resolved,
        ctx,
        hasWish,
        wishX,
        wishZ,
        hasLockDir,
        toTargetX,
        toTargetZ,
        dt,
      );
      return;
    }

    if (resolved.r2ReleaseEvent === 'partial' || !resolved.r2Held) {
      const releaseRatio =
        resolved.r2ReleaseEvent === 'partial' ? resolved.r2ReleaseChargeRatio : this.r2ChargeRatio;
      this.enterAttack('r2_1_full', releaseRatio);
      this.executeActionFrame(
        resolved,
        ctx,
        hasWish,
        wishX,
        wishZ,
        hasLockDir,
        toTargetX,
        toTargetZ,
        dt,
      );
      return;
    }

    // Track facing while charging R2.
    this.applyAttackTracking(hasWish, wishX, wishZ, hasLockDir, toTargetX, toTargetZ, dt);
    this.approachVelocityXZ(0, 0, MOVEMENT_CONSTANTS.decelMps2, dt);
    this.output.desiredVelocityXZ[0] = this.velX;
    this.output.desiredVelocityXZ[1] = this.velZ;
    this.output.desiredDeltaXZ[0] = this.velX * dt;
    this.output.desiredDeltaXZ[1] = this.velZ * dt;
  }

  private tryCancelFromCombatAction(
    resolved: ResolvedPlayerInput,
    hasWish: boolean,
    wishX: number,
    wishZ: number,
    hasLockDir: boolean,
    toTargetX: number,
    toTargetZ: number,
  ): boolean {
    const buffered = this.inputBuffer.peekKind();
    if (buffered === null || isLocomotionState(this.state)) {
      return false;
    }
    const data = ACTION_FRAME_DATA[this.state];
    const rollCancelFrame =
      this.state === 'guard_impact'
        ? GUARD_IMPACT_BY_TIER[this.guardImpactTier].rollCancelFrame
        : data.rollCancelFrame;

    // 1. Roll / Backstep cancel window.
    if (buffered === 'roll' || buffered === 'backstep') {
      if (rollCancelFrame !== null && this.stateFrame >= rollCancelFrame && this.canSpendStamina()) {
        this.inputBuffer.consume();
        if (buffered === 'roll') {
          this.enterRoll(hasWish, wishX, wishZ);
        } else {
          this.enterBackstep(hasLockDir, toTargetX, toTargetZ);
        }
        return true;
      }
      return false;
    }

    // 2. Attack combo / roll-attack / backstep-attack cancel window.
    if (
      data.comboCancelWindow !== null &&
      isFrameInWindow(this.stateFrame, data.comboCancelWindow) &&
      this.canSpendStamina()
    ) {
      if (buffered === 'r1' && data.nextR1State !== null) {
        this.inputBuffer.consume();
        this.enterAttack(data.nextR1State);
        return true;
      }
      if ((buffered === 'r2_tap' || buffered === 'r2_charge') && data.nextR2State !== null) {
        this.inputBuffer.consume();
        if (data.nextR2State !== 'r2_charge') {
          this.enterAttack(data.nextR2State);
        } else if (buffered === 'r2_charge') {
          this.enterR2Charge(resolved.r2HoldSec);
        } else {
          this.enterAttack('r2_1_tap');
        }
        return true;
      }
    }

    return false;
  }

  private executeActionFrame(
    _resolved: ResolvedPlayerInput,
    ctx: FsmStepContext,
    hasWish: boolean,
    wishX: number,
    wishZ: number,
    hasLockDir: boolean,
    toTargetX: number,
    toTargetZ: number,
    dt: number,
  ): void {
    if (isLocomotionState(this.state)) return;
    const state = this.state;
    const data = ACTION_FRAME_DATA[state];

    if (state === 'estus_drink') {
      this.executeEstusFrame(ctx, hasWish, wishX, wishZ, hasLockDir, toTargetX, toTargetZ, dt);
      return;
    }

    // Stamina regens during passive recovery/stagger states (not during roll/backstep/attacks).
    if (
      state === 'guard_impact' ||
      state === 'guard_break' ||
      state === 'stagger_light' ||
      state === 'stagger_heavy'
    ) {
      this.regenerateStamina(dt, state === 'guard_impact');
    }

    // Attack startup tracking (first 60% of startup at 8.5 rad/s, strictly locked afterwards).
    if ((data.isAttack || state === 'r2_charge') && this.isTrackingActive()) {
      this.applyAttackTracking(hasWish, wishX, wishZ, hasLockDir, toTargetX, toTargetZ, dt);
      this.actionDirX = Math.sin(this.yawRad);
      this.actionDirZ = Math.cos(this.yawRad);
    }

    this.emitActionFrameFeedback(state, data);

    // Sample precomputed root-motion lunge / roll / backstep / knockback velocity curve.
    const curve =
      state === 'guard_impact'
        ? GUARD_IMPACT_CURVES[this.guardImpactTier]
        : data.lungeVelocityCurveMps;
    const speedMps = sampleLungeVelocityMps(curve, this.stateFrame);
    this.velX = this.actionDirX * speedMps;
    this.velZ = this.actionDirZ * speedMps;

    this.output.desiredVelocityXZ[0] = this.velX;
    this.output.desiredVelocityXZ[1] = this.velZ;
    this.output.desiredDeltaXZ[0] = this.velX * dt;
    this.output.desiredDeltaXZ[1] = this.velZ * dt;
  }

  private executeEstusFrame(
    ctx: FsmStepContext,
    hasWish: boolean,
    wishX: number,
    wishZ: number,
    hasLockDir: boolean,
    toTargetX: number,
    toTargetZ: number,
    dt: number,
  ): void {
    this.regenerateStamina(dt, false);

    if (this.stateFrame === COMBAT_CONSTANTS.estusHealTriggerFrame && !this.estusConsumedInAction) {
      this.estusConsumedInAction = true;
      this.estusCount = Math.max(0, this.estusCount - 1);
      this.estusHealRemaining += this.stats.estusHealAmount;
      this.estusHealRatePerSec = this.estusHealRemaining / COMBAT_CONSTANTS.estusHealDurationSec;
      this.emitAudio('estus_drink', this.worldPos, 1.0);
    }

    if (hasLockDir) {
      this.yawRad = approachAngleRad(
        this.yawRad,
        Math.atan2(toTargetX, toTargetZ),
        MOVEMENT_CONSTANTS.estusTurnRateRadPerSec * dt,
      );
    } else if (hasWish) {
      this.yawRad = approachAngleRad(
        this.yawRad,
        Math.atan2(wishX, wishZ),
        MOVEMENT_CONSTANTS.estusTurnRateRadPerSec * dt,
      );
    }

    const targetVx = hasWish ? wishX * MOVEMENT_CONSTANTS.estusWalkSpeedMps : 0;
    const targetVz = hasWish ? wishZ * MOVEMENT_CONSTANTS.estusWalkSpeedMps : 0;
    this.approachVelocityXZ(
      targetVx,
      targetVz,
      hasWish ? MOVEMENT_CONSTANTS.accelMps2 : MOVEMENT_CONSTANTS.decelMps2,
      dt,
    );
    this.output.desiredVelocityXZ[0] = this.velX;
    this.output.desiredVelocityXZ[1] = this.velZ;
    this.output.desiredDeltaXZ[0] = this.velX * dt;
    this.output.desiredDeltaXZ[1] = this.velZ * dt;

    if ((ctx.grounded ?? true) && hasWish) {
      this.advanceFootsteps('walk', dt);
    }
  }

  private emitActionFrameFeedback(state: ActionCombatState, data: ActionFrameData): void {
    // Roll landing audio & surface ripple at F25.
    if (state === 'roll' && this.stateFrame === COMBAT_CONSTANTS.rollLandFrame) {
      this.emitAudio('roll_land', this.worldPos, 0.9);
      this.emitSurface(
        'roll_land',
        this.worldPos,
        MOVEMENT_CONSTANTS.rollLandRippleRadiusM,
        MOVEMENT_CONSTANTS.rollLandRippleStrength,
      );
    }

    // Swing whoosh & heavy slam surface ripple on first active frame.
    if (data.isAttack && data.activeWindow !== null && this.stateFrame === data.activeWindow.start) {
      const isHeavy =
        state === 'r2_1_tap' || state === 'r2_1_full' || state === 'r2_2' || state === 'r2_3';
      this.emitAudio(isHeavy ? 'sword_swing_heavy' : 'sword_swing_light', this.worldPos, isHeavy ? 1.0 : 0.85);
      if (data.isHeavySlam) {
        const slamX = this.worldPos[0] + Math.sin(this.yawRad) * 1.45;
        const slamZ = this.worldPos[2] + Math.cos(this.yawRad) * 1.45;
        this.emitSurface(
          'heavy_slam',
          [slamX, this.worldPos[1], slamZ],
          MOVEMENT_CONSTANTS.heavySlamRippleRadiusM,
          MOVEMENT_CONSTANTS.heavySlamRippleStrength,
        );
      }
    }
  }

  private stepDeath(dt: number): void {
    if (this.pendingFirstFrame) {
      this.pendingFirstFrame = false;
    } else if (this.stateFrame < ACTION_FRAME_DATA.death.totalFrames) {
      this.stateFrame += 1;
    }
    const speedMps = sampleLungeVelocityMps(ACTION_FRAME_DATA.death.lungeVelocityCurveMps, this.stateFrame);
    this.velX = this.actionDirX * speedMps;
    this.velZ = this.actionDirZ * speedMps;
    this.output.desiredVelocityXZ[0] = this.velX;
    this.output.desiredVelocityXZ[1] = this.velZ;
    this.output.desiredDeltaXZ[0] = this.velX * dt;
    this.output.desiredDeltaXZ[1] = this.velZ * dt;
  }

  private applyAttackTracking(
    hasWish: boolean,
    wishX: number,
    wishZ: number,
    hasLockDir: boolean,
    toTargetX: number,
    toTargetZ: number,
    dt: number,
  ): void {
    if (hasLockDir) {
      this.yawRad = approachAngleRad(
        this.yawRad,
        Math.atan2(toTargetX, toTargetZ),
        MOVEMENT_CONSTANTS.attackTrackTurnRateRadPerSec * dt,
      );
    } else if (hasWish) {
      this.yawRad = approachAngleRad(
        this.yawRad,
        Math.atan2(wishX, wishZ),
        MOVEMENT_CONSTANTS.attackTrackTurnRateRadPerSec * dt,
      );
    }
  }

  private enterRoll(hasWish: boolean, wishX: number, wishZ: number): void {
    this.state = 'roll';
    this.stateFrame = 1;
    this.pendingFirstFrame = false;
    if (hasWish) {
      this.actionDirX = wishX;
      this.actionDirZ = wishZ;
      this.yawRad = Math.atan2(wishX, wishZ);
    } else {
      this.actionDirX = Math.sin(this.yawRad);
      this.actionDirZ = Math.cos(this.yawRad);
    }
    this.spendStamina(ACTION_FRAME_DATA.roll.staminaCost);
    this.emitAudio('roll_whoosh', this.worldPos, 0.85);
  }

  private enterBackstep(hasLockDir: boolean, toTargetX: number, toTargetZ: number): void {
    this.state = 'backstep';
    this.stateFrame = 1;
    this.pendingFirstFrame = false;
    if (hasLockDir) {
      this.yawRad = Math.atan2(toTargetX, toTargetZ);
    }
    this.actionDirX = Math.sin(this.yawRad);
    this.actionDirZ = Math.cos(this.yawRad);
    this.spendStamina(ACTION_FRAME_DATA.backstep.staminaCost);
    this.emitAudio('roll_whoosh', this.worldPos, 0.65);
  }

  private enterR2Charge(initialHoldSec: number): void {
    this.state = 'r2_charge';
    this.stateFrame = 1;
    this.pendingFirstFrame = false;
    this.r2ChargeElapsedSec = Math.max(INPUT_CONSTANTS.r2ChargeHoldSec, initialHoldSec);
    this.r2ChargeRatio = 0;
    this.currentHyperArmorPoise = this.stats.hyperArmorPoise;
    this.actionDirX = Math.sin(this.yawRad);
    this.actionDirZ = Math.cos(this.yawRad);
  }

  private enterAttack(attackState: ActionCombatState, chargeRatio = 0): void {
    const data = ACTION_FRAME_DATA[attackState];
    this.state = attackState;
    this.stateFrame = 1;
    this.pendingFirstFrame = false;
    this.swingId += 1;
    this.r2ChargeRatio = attackState === 'r2_1_full' ? chargeRatio : 0;
    this.currentHyperArmorPoise = this.stats.hyperArmorPoise;

    this.actionDirX = Math.sin(this.yawRad);
    this.actionDirZ = Math.cos(this.yawRad);

    this.spendStamina(data.staminaCost);
  }

  private enterEstusDrink(): void {
    this.state = 'estus_drink';
    this.stateFrame = 1;
    this.pendingFirstFrame = false;
    this.estusConsumedInAction = false;
    this.footstepTimerSec = 0;
  }

  private enterGuardImpact(
    tier: ImpactTier,
    hasHitDir: boolean,
    hitDirX: number,
    hitDirZ: number,
  ): void {
    this.state = 'guard_impact';
    this.guardImpactTier = tier;
    this.stateFrame = 1;
    this.pendingFirstFrame = true;
    this.setKnockbackActionDir(hasHitDir, hitDirX, hitDirZ);
  }

  private enterGuardBreak(hasHitDir: boolean, hitDirX: number, hitDirZ: number): void {
    this.state = 'guard_break';
    this.stateFrame = 1;
    this.pendingFirstFrame = true;
    this.setKnockbackActionDir(hasHitDir, hitDirX, hitDirZ);
  }

  private enterStagger(
    staggerState: ActionCombatState,
    hasHitDir: boolean,
    hitDirX: number,
    hitDirZ: number,
  ): void {
    this.state = staggerState;
    this.stateFrame = 1;
    this.pendingFirstFrame = true;
    this.setKnockbackActionDir(hasHitDir, hitDirX, hitDirZ);
  }

  private enterDeath(hasHitDir: boolean, hitDirX: number, hitDirZ: number): void {
    this.state = 'death';
    this.stateFrame = 1;
    this.pendingFirstFrame = true;
    this.estusHealRemaining = 0;
    this.estusHealRatePerSec = 0;
    this.inputBuffer.clearBuffer();
    this.setKnockbackActionDir(hasHitDir, hitDirX, hitDirZ);
  }

  private setKnockbackActionDir(hasHitDir: boolean, hitDirX: number, hitDirZ: number): void {
    // Knockback curves are negative, so facing `-hitDir` pushes along `+hitDir`.
    if (hasHitDir) {
      this.actionDirX = -hitDirX;
      this.actionDirZ = -hitDirZ;
    } else {
      this.actionDirX = Math.sin(this.yawRad);
      this.actionDirZ = Math.cos(this.yawRad);
    }
  }

  private getCurrentStateTotalFrames(): number {
    if (isLocomotionState(this.state)) return 0;
    if (this.state === 'guard_impact') {
      return GUARD_IMPACT_BY_TIER[this.guardImpactTier].totalFrames;
    }
    return ACTION_FRAME_DATA[this.state].totalFrames;
  }

  private approachVelocityXZ(targetVx: number, targetVz: number, rateMps2: number, dt: number): void {
    const dvx = targetVx - this.velX;
    const dvz = targetVz - this.velZ;
    const distSq = dvx * dvx + dvz * dvz;
    const maxStep = rateMps2 * dt;
    if (distSq <= maxStep * maxStep) {
      this.velX = targetVx;
      this.velZ = targetVz;
      return;
    }
    const scale = maxStep / Math.sqrt(distSq);
    this.velX += dvx * scale;
    this.velZ += dvz * scale;
  }

  private advanceFootsteps(mode: 'walk' | 'jog' | 'sprint' | 'guard_walk' | 'idle' | 'guard_idle', dt: number): void {
    let interval: number;
    let audioKind: PlayerAudioEventKind;
    let surfaceKind: SurfaceEventKind;
    let radiusM: number;
    let strength: number;

    if (mode === 'sprint') {
      interval = MOVEMENT_CONSTANTS.sprintStepIntervalSec;
      audioKind = 'footstep_sprint';
      surfaceKind = 'sprint';
      radiusM = MOVEMENT_CONSTANTS.sprintRippleRadiusM;
      strength = MOVEMENT_CONSTANTS.sprintRippleStrength;
    } else if (mode === 'jog' || mode === 'guard_walk') {
      interval = MOVEMENT_CONSTANTS.jogStepIntervalSec;
      audioKind = 'footstep_jog';
      surfaceKind = 'jog';
      radiusM = MOVEMENT_CONSTANTS.jogRippleRadiusM;
      strength = MOVEMENT_CONSTANTS.jogRippleStrength;
    } else {
      interval = MOVEMENT_CONSTANTS.walkStepIntervalSec;
      audioKind = 'footstep_walk';
      surfaceKind = 'walk';
      radiusM = MOVEMENT_CONSTANTS.walkRippleRadiusM;
      strength = MOVEMENT_CONSTANTS.walkRippleStrength;
    }

    this.footstepTimerSec += dt;
    if (this.footstepTimerSec >= interval) {
      this.footstepTimerSec -= interval;
      this.emitAudio(audioKind, this.worldPos, strength);
      this.emitSurface(surfaceKind, this.worldPos, radiusM, strength);
    }
  }

  private emitAudio(kind: PlayerAudioEventKind, worldPos: Vec3, intensity: number): void {
    const idx = this.activeAudioEvents.length;
    if (idx >= this.eventCapacity) return;
    const slot = this.audioPool[idx];
    slot.kind = kind;
    slot.worldPos[0] = worldPos[0];
    slot.worldPos[1] = worldPos[1];
    slot.worldPos[2] = worldPos[2];
    slot.intensity = intensity;
    slot.timeSec = this.inputBuffer.getClockSec();
    this.activeAudioEvents.push(slot);
  }

  private emitVfx(kind: PlayerVfxEventKind, worldPos: Vec3, normal: Vec3, intensity: number): void {
    const idx = this.activeVfxEvents.length;
    if (idx >= this.eventCapacity) return;
    const slot = this.vfxPool[idx];
    slot.kind = kind;
    slot.worldPos[0] = worldPos[0];
    slot.worldPos[1] = worldPos[1];
    slot.worldPos[2] = worldPos[2];
    slot.normal[0] = normal[0];
    slot.normal[1] = normal[1];
    slot.normal[2] = normal[2];
    slot.intensity = intensity;
    slot.timeSec = this.inputBuffer.getClockSec();
    this.activeVfxEvents.push(slot);
  }

  private emitSurface(
    kind: SurfaceEventKind,
    worldPos: Vec3,
    radiusM: number,
    strength: number,
  ): void {
    const idx = this.activeSurfaceEvents.length;
    if (idx >= this.eventCapacity) return;
    const slot = this.surfacePool[idx];
    slot.kind = kind;
    slot.worldPos[0] = worldPos[0];
    slot.worldPos[1] = worldPos[1];
    slot.worldPos[2] = worldPos[2];
    slot.radiusM = radiusM;
    slot.strength = strength;
    this.activeSurfaceEvents.push(slot);
  }

  private syncOutput(_dt: number, hitstopActive = false): void {
    const totalFrames = this.getCurrentStateTotalFrames();
    this.output.state = this.state;
    this.output.stateFrame = this.stateFrame;
    this.output.stateTotalFrames = totalFrames;
    this.output.stateNormalizedTime =
      totalFrames > 0 ? Math.min(1, Math.max(0, this.stateFrame / totalFrames)) : 0;
    this.output.yawRad = this.yawRad;
    this.output.iFramesActive = this.isIFramesActive();
    this.output.hyperArmorActive = this.isHyperArmorActive();
    this.output.attackActive = this.isAttackActive();
    this.output.trackingActive = this.isTrackingActive();
    this.output.hitstopActive = hitstopActive || this.hitstopRemainingSec > 0;
    this.output.hitstopRemainingSec = this.hitstopRemainingSec;
    this.output.swingId = this.swingId;
    this.output.hp = this.hp;
    this.output.maxHp = this.stats.maxHp;
    this.output.stamina = this.stamina;
    this.output.maxStamina = this.stats.maxStamina;
    this.output.exhausted = this.exhausted;
    this.output.estusCount = this.estusCount;
    this.output.estusMax = this.stats.estusMax;
    this.output.r2ChargeRatio = this.r2ChargeRatio;
    this.output.activeAttack = this.getActiveAttackStats();
  }
}
