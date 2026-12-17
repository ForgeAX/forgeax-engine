import type { Vec3 } from '../contracts/package-guids.ts';
import { degToRad } from '../contracts/package-guids.ts';
import type { MutableNdcProjectionResult } from './camera-solver.ts';
import { clamp, projectWorldToNdcInto } from './camera-solver.ts';

/** Abstract line-of-sight predicate from camera position to target socket position (ENV_STATIC). */
export type LockOnLosFn = (camPos: Vec3, socketPos: Vec3) => boolean;

/** Candidate target socket evaluated by `SoulsLockOnSolver`. */
export interface LockOnCandidate {
  readonly targetId: string;
  readonly socketId: string;
  readonly worldPos: Vec3;
  readonly priorityBias: number;
  readonly maxAcquireRangeM: number;
  readonly maxMaintainRangeM: number;
  /** Socket-level enabled flag (defaults to true). */
  readonly enabled?: boolean;
  /** Target-level enabled flag (defaults to true). Set false when entire target dies/disables. */
  readonly targetEnabled?: boolean;
  /** Optional target HP ratio in [0, 1] forwarded to HUD snapshot. */
  readonly hpRatio?: number | null;
}

export interface SoulsLockOnConfig {
  /** Maximum acquisition view-cone half-angle in degrees (DS3 default: 55 deg). */
  readonly acquireHalfAngleDeg: number;
  /** Center-angle weight in acquisition score (DS3 default: 0.65). */
  readonly acquireAngleWeight: number;
  /** Normalized distance weight in acquisition score (DS3 default: 0.35). */
  readonly acquireDistanceWeight: number;
  /** Horizontal NDC deadzone when filtering left/right switch candidates (default: 0.02). */
  readonly switchNdcDeadzone: number;
  /** Vertical NDC penalty weight in switch score (default: 0.45). */
  readonly switchVerticalWeight: number;
  /** Normalized distance penalty weight in switch score (default: 0.15). */
  readonly switchDistanceWeight: number;
  /** Maximum off-screen NDC bound allowed for switch candidates (default: 1.15). */
  readonly switchMaxAbsNdc: number;
  /** Enables switching from horizontal mouse flicks (default: false). */
  readonly enableMouseFlickSwitch: boolean;
  /** Enables switching from raw mouse wheel input (default: true). */
  readonly enableWheelSwitch: boolean;
  /** Horizontal mouse flick threshold in pixels within `flickWindowSec` (default: 48 px). */
  readonly flickThresholdPx: number;
  /** Sliding window length in seconds for horizontal mouse flick detection (default: 0.06 s). */
  readonly flickWindowSec: number;
  /** Refractory cooldown in seconds after switching targets/sockets (default: 0.22 s). */
  readonly switchCooldownSec: number;
  /** Continuous LOS occlusion duration before breaking lock (default: 1.20 s). */
  readonly losBreakDelaySec: number;
  /** Automatically switch to nearest valid target within `autoSwitchOnDeathRangeM` on death. */
  readonly autoSwitchOnDeath: boolean;
  /** Maximum distance in meters for auto-switch on locked target death (default: 10.0 m). */
  readonly autoSwitchOnDeathRangeM: number;
}

export const SOULS_LOCKON_DEFAULTS: SoulsLockOnConfig = Object.freeze({
  acquireHalfAngleDeg: 55,
  acquireAngleWeight: 0.65,
  acquireDistanceWeight: 0.35,
  switchNdcDeadzone: 0.02,
  switchVerticalWeight: 0.45,
  switchDistanceWeight: 0.15,
  switchMaxAbsNdc: 1.15,
  enableMouseFlickSwitch: false,
  enableWheelSwitch: true,
  flickThresholdPx: 48,
  flickWindowSec: 0.06,
  switchCooldownSec: 0.22,
  losBreakDelaySec: 1.2,
  autoSwitchOnDeath: true,
  autoSwitchOnDeathRangeM: 10.0,
});

export interface LockOnCameraContext {
  readonly camPos: Vec3;
  readonly camTarget: Vec3;
  readonly fovDeg: number;
  readonly aspect: number;
  /** Optional player root/pivot world position used for range checks (defaults to `camPos`). */
  readonly playerPos?: Vec3;
  /** Line-of-sight check callback; defaults to always-visible when omitted. */
  readonly hasLineOfSight?: LockOnLosFn;
}

export interface LockOnStepInput extends LockOnCameraContext {
  readonly dt: number;
  /** Optional discrete switch direction (-1 left, +1 right, 0 none), e.g. from mouse wheel. */
  readonly switchDirection?: -1 | 0 | 1;
  /** Optional raw mouse wheel delta (positive -> right/+1, negative -> left/-1). */
  readonly wheelDelta?: number;
  /** Optional horizontal mouse delta in pixels for 60ms flick switch detection. */
  readonly mouseDeltaX?: number;
}

export type LockBreakReason =
  | 'none'
  | 'manual'
  | 'target_disabled'
  | 'out_of_range'
  | 'los_blocked';

export type LockToggleResult =
  | { readonly action: 'acquired'; readonly targetId: string; readonly socketId: string }
  | { readonly action: 'released' }
  | { readonly action: 'recenter' };

export type LockCycleResult =
  | { readonly action: 'acquired'; readonly targetId: string; readonly socketId: string }
  | { readonly action: 'cycled'; readonly targetId: string; readonly socketId: string }
  | { readonly action: 'kept'; readonly targetId: string; readonly socketId: string }
  | { readonly action: 'released' }
  | { readonly action: 'recenter' };

export interface LockOnState {
  readonly active: boolean;
  readonly targetId: string | null;
  readonly socketId: string | null;
  readonly worldPos: Vec3;
  readonly distanceM: number;
  readonly losBlockedSec: number;
  readonly switchCooldownSec: number;
  readonly switchPulseSeq: number;
  readonly screenNormX: number;
  readonly screenNormY: number;
  readonly screenVisible: boolean;
  readonly targetHpRatio: number | null;
  readonly lastBreakReason: LockBreakReason;
}

const EPS = 1e-6;
const FLICK_RING_CAPACITY = 32;
const CYCLE_FIRST = 0;
const CYCLE_NEXT = 1;
const CYCLE_RELEASED = Object.freeze({ action: 'released' } as const);
const CYCLE_RECENTER = Object.freeze({ action: 'recenter' } as const);

function isCandidateEnabled(c: LockOnCandidate): boolean {
  return c.enabled !== false && c.targetEnabled !== false;
}

function comesAfter(c: LockOnCandidate, targetId: string, socketId: string): boolean {
  return c.targetId > targetId || (c.targetId === targetId && c.socketId > socketId);
}

function distance3(a: Vec3, b: Vec3): number {
  return Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
}

interface SwitchRank {
  candidate: LockOnCandidate | null;
  score: number;
  distance: number;
}

function emptySwitchRank(): SwitchRank {
  return { candidate: null, score: Infinity, distance: Infinity };
}

function clearSwitchRank(rank: SwitchRank): void {
  rank.candidate = null;
  rank.score = Infinity;
  rank.distance = Infinity;
}

function rankSwitchCandidate(
  rank: SwitchRank,
  candidate: LockOnCandidate,
  score: number,
  distance: number,
): void {
  if (score < rank.score - 1e-9 || (Math.abs(score - rank.score) <= 1e-9 && distance < rank.distance)) {
    rank.candidate = candidate;
    rank.score = score;
    rank.distance = distance;
  }
}

/**
 * Pure deterministic Dark Souls III multi-target & multi-socket lock-on solver.
 * Zero per-tick heap allocations in hot paths.
 */
export class SoulsLockOnSolver {
  readonly config: SoulsLockOnConfig;

  private _active = false;
  private _targetId: string | null = null;
  private _socketId: string | null = null;
  private _distanceM = 0;
  private _losBlockedSec = 0;
  private _switchCooldownSec = 0;
  private _switchPulseSeq = 0;
  private _screenNormX = 0.5;
  private _screenNormY = 0.5;
  private _screenVisible = false;
  private _targetHpRatio: number | null = null;
  private _lastBreakReason: LockBreakReason = 'none';
  private _clockSec = 0;

  // Fixed ring buffer for 60ms sliding horizontal mouse flick window (zero allocations).
  private readonly _flickDx = new Float64Array(FLICK_RING_CAPACITY);
  private readonly _flickTime = new Float64Array(FLICK_RING_CAPACITY);
  private _flickHead = 0;
  private _flickCount = 0;

  // Only the first and next candidates in sorted order are needed to cycle.
  private readonly _cycleCandidates: [LockOnCandidate | null, LockOnCandidate | null] = [null, null];
  private readonly _cycleDistances: [number, number] = [0, 0];
  private readonly _cycleAcquired = { action: 'acquired' as const, targetId: '', socketId: '' };
  private readonly _cycleCycled = { action: 'cycled' as const, targetId: '', socketId: '' };
  private readonly _cycleKept = { action: 'kept' as const, targetId: '', socketId: '' };

  // Keep the winning candidate in each direction/fallback without per-tick allocations.
  private readonly _horizontalRank = emptySwitchRank();
  private readonly _verticalRank = emptySwitchRank();
  private readonly _horizontalWrapRank = emptySwitchRank();
  private readonly _verticalWrapRank = emptySwitchRank();

  // Preallocated scratch projection structs & state view.
  private readonly _worldPos: [number, number, number] = [0, 0, 0];
  private readonly _curNdc: MutableNdcProjectionResult = {
    ndcX: 0,
    ndcY: 0,
    depth: 0,
    visible: false,
  };
  private readonly _candNdc: MutableNdcProjectionResult = {
    ndcX: 0,
    ndcY: 0,
    depth: 0,
    visible: false,
  };
  private readonly _state: {
    active: boolean;
    targetId: string | null;
    socketId: string | null;
    worldPos: Vec3;
    distanceM: number;
    losBlockedSec: number;
    switchCooldownSec: number;
    switchPulseSeq: number;
    screenNormX: number;
    screenNormY: number;
    screenVisible: boolean;
    targetHpRatio: number | null;
    lastBreakReason: LockBreakReason;
  };

  constructor(config: Partial<SoulsLockOnConfig> = {}) {
    this.config = Object.freeze({ ...SOULS_LOCKON_DEFAULTS, ...config });
    this._state = {
      active: false,
      targetId: null,
      socketId: null,
      worldPos: this._worldPos,
      distanceM: 0,
      losBlockedSec: 0,
      switchCooldownSec: 0,
      switchPulseSeq: 0,
      screenNormX: 0.5,
      screenNormY: 0.5,
      screenVisible: false,
      targetHpRatio: null,
      lastBreakReason: 'none',
    };
  }

  get state(): LockOnState {
    return this._state;
  }

  /** Resets all lock-on state, timers, and flick history. */
  reset(): void {
    this._active = false;
    this._targetId = null;
    this._socketId = null;
    this._worldPos[0] = 0;
    this._worldPos[1] = 0;
    this._worldPos[2] = 0;
    this._distanceM = 0;
    this._losBlockedSec = 0;
    this._switchCooldownSec = 0;
    this._switchPulseSeq = 0;
    this._screenNormX = 0.5;
    this._screenNormY = 0.5;
    this._screenVisible = false;
    this._targetHpRatio = null;
    this._lastBreakReason = 'none';
    this._clockSec = 0;
    this._clearFlickBuffer();
    this._syncStateView();
  }

  /** Releases lock-on immediately. */
  release(reason: LockBreakReason = 'manual'): void {
    this._active = false;
    this._targetId = null;
    this._socketId = null;
    this._distanceM = 0;
    this._losBlockedSec = 0;
    this._screenNormX = 0.5;
    this._screenNormY = 0.5;
    this._screenVisible = false;
    this._targetHpRatio = null;
    this._lastBreakReason = reason;
    this._clearFlickBuffer();
    this._syncStateView();
  }

  /**
   * Lock-on toggle button handler (`Q` / `MMB`):
   * - If locked: releases lock back to free camera.
   * - If unlocked & a valid candidate exists: acquires best candidate.
   * - If unlocked & no valid candidate exists: signals `'recenter'` for camera recenter.
   */
  toggleLock(candidates: readonly LockOnCandidate[], ctx: LockOnCameraContext): LockToggleResult {
    if (this._active) {
      this.release('manual');
      return { action: 'released' };
    }
    if (this.acquire(candidates, ctx)) {
      return {
        action: 'acquired',
        targetId: this._targetId!,
        socketId: this._socketId!,
      };
    }
    return { action: 'recenter' };
  }

  /** Acquires or cycles lock-on (`MMB`). Copy the result if it needs to outlive the next call. */
  acquireOrCycle(candidates: readonly LockOnCandidate[], ctx: LockOnCameraContext): LockCycleResult {
    if (!this._active) {
      if (!this.acquire(candidates, ctx)) return CYCLE_RECENTER;
      this._cycleAcquired.targetId = this._targetId!;
      this._cycleAcquired.socketId = this._socketId!;
      return this._cycleAcquired;
    }

    const switched = this.cycleTarget(candidates, ctx);
    if (!this._active) return CYCLE_RELEASED;
    const result = switched ? this._cycleCycled : this._cycleKept;
    result.targetId = this._targetId!;
    result.socketId = this._socketId!;
    return result;
  }

  /** Advances in targetId/socketId order, wrapping to the first valid visible socket. */
  cycleTarget(
    candidates: readonly LockOnCandidate[],
    ctx: LockOnCameraContext,
    ignoreCooldown = true,
  ): boolean {
    const targetId = this._targetId;
    const socketId = this._socketId;
    if (!this._active || targetId === null || socketId === null) return false;
    if (!ignoreCooldown && this._switchCooldownSec > 0) return false;

    const currentValid = this._collectCycleCandidates(candidates, ctx, targetId, socketId);
    const slot = this._cycleCandidates[CYCLE_NEXT] ? CYCLE_NEXT : CYCLE_FIRST;
    const chosen = this._cycleCandidates[slot];
    this._cycleCandidates[CYCLE_FIRST] = null;
    this._cycleCandidates[CYCLE_NEXT] = null;
    if (!chosen) {
      if (!currentValid) this.release('target_disabled');
      return false;
    }

    this._lockToCandidate(chosen, this._cycleDistances[slot], ctx, true);
    this._switchCooldownSec = this.config.switchCooldownSec;
    this._clearFlickBuffer();
    this._syncStateView();
    return true;
  }

  private _collectCycleCandidates(
    candidates: readonly LockOnCandidate[],
    ctx: LockOnCameraContext,
    targetId: string,
    socketId: string,
  ): boolean {
    const { camPos, camTarget, fovDeg, aspect, hasLineOfSight } = ctx;
    const refPos = ctx.playerPos ?? camPos;
    const maxAbsNdc = this.config.switchMaxAbsNdc;
    const ndc = this._candNdc;
    let currentValid = false;

    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (!isCandidateEnabled(c)) continue;
      const isCurrent = c.targetId === targetId && c.socketId === socketId;
      // Keep an existing lock within maintain range. New locks must also be acquirable.
      const maxRange = isCurrent
        ? c.maxMaintainRangeM
        : Math.min(c.maxAcquireRangeM, c.maxMaintainRangeM);
      const dist = distance3(refPos, c.worldPos);
      if (maxRange <= EPS || dist > maxRange) continue;

      if (isCurrent) {
        currentValid = true;
        continue;
      }

      projectWorldToNdcInto(c.worldPos, camPos, camTarget, fovDeg, aspect, ndc);
      if (ndc.depth <= 1e-4 || Math.abs(ndc.ndcX) > maxAbsNdc || Math.abs(ndc.ndcY) > maxAbsNdc) {
        continue;
      }
      if (hasLineOfSight && !hasLineOfSight(camPos, c.worldPos)) continue;
      const first = this._cycleCandidates[CYCLE_FIRST];
      if (!first || comesAfter(first, c.targetId, c.socketId)) {
        this._cycleCandidates[CYCLE_FIRST] = c;
        this._cycleDistances[CYCLE_FIRST] = dist;
      }
      const next = this._cycleCandidates[CYCLE_NEXT];
      if (comesAfter(c, targetId, socketId) && (!next || comesAfter(next, c.targetId, c.socketId))) {
        this._cycleCandidates[CYCLE_NEXT] = c;
        this._cycleDistances[CYCLE_NEXT] = dist;
      }
    }
    return currentValid;
  }

  /**
   * Evaluates all candidates against the 55-degree half-angle cone, acquire range, and LOS,
   * selecting the lowest DS3 center-weighted score:
   * `0.65 * (angle / 55 deg)^2 + 0.35 * (dist / maxRange) - priorityBias`.
   */
  acquire(candidates: readonly LockOnCandidate[], ctx: LockOnCameraContext): boolean {
    const cfg = this.config;
    const camPos = ctx.camPos;
    const camTarget = ctx.camTarget;
    const refPos = ctx.playerPos ?? camPos;

    let fx = camTarget[0] - camPos[0];
    let fy = camTarget[1] - camPos[1];
    let fz = camTarget[2] - camPos[2];
    const fLen = Math.hypot(fx, fy, fz);
    if (fLen < EPS) return false;
    fx /= fLen;
    fy /= fLen;
    fz /= fLen;

    const maxHalfAngleRad = degToRad(cfg.acquireHalfAngleDeg);
    const cosLimit = Math.cos(maxHalfAngleRad);

    let bestCandidate: LockOnCandidate | null = null;
    let bestScore = Infinity;
    let bestDist = Infinity;

    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (!isCandidateEnabled(c)) continue;
      if (c.maxAcquireRangeM <= EPS) continue;

      const dist = distance3(refPos, c.worldPos);
      if (dist > c.maxAcquireRangeM) continue;

      const toX = c.worldPos[0] - camPos[0];
      const toY = c.worldPos[1] - camPos[1];
      const toZ = c.worldPos[2] - camPos[2];
      const toLen = Math.hypot(toX, toY, toZ);
      if (toLen < EPS) continue;

      const cosAngle = clamp((toX * fx + toY * fy + toZ * fz) / toLen, -1, 1);
      if (cosAngle < cosLimit) continue;

      if (ctx.hasLineOfSight && !ctx.hasLineOfSight(camPos, c.worldPos)) continue;

      const angleRad = Math.acos(cosAngle);
      const angleNorm = angleRad / maxHalfAngleRad;
      const distNorm = dist / c.maxAcquireRangeM;
      const score =
        cfg.acquireAngleWeight * angleNorm * angleNorm +
        cfg.acquireDistanceWeight * distNorm -
        c.priorityBias;

      if (
        score < bestScore - 1e-9 ||
        (Math.abs(score - bestScore) <= 1e-9 &&
          (dist < bestDist - 1e-9 ||
            (bestCandidate !== null &&
              Math.abs(dist - bestDist) <= 1e-9 &&
              (c.targetId < bestCandidate.targetId ||
                (c.targetId === bestCandidate.targetId &&
                  c.socketId < bestCandidate.socketId)))))
      ) {
        bestCandidate = c;
        bestScore = score;
        bestDist = dist;
      }
    }

    if (!bestCandidate) {
      return false;
    }

    this._lockToCandidate(bestCandidate, bestDist, ctx, false);
    this._clearFlickBuffer();
    this._syncStateView();
    return true;
  }

  /**
   * Switches to the best candidate left (`-1`) or right (`+1`) in screen NDC space.
   * Honors the 220ms refractory cooldown unless `ignoreCooldown` is explicitly true.
   */
  switchTarget(
    direction: -1 | 1,
    candidates: readonly LockOnCandidate[],
    ctx: LockOnCameraContext,
    ignoreCooldown = false,
  ): boolean {
    if (!this._active) return false;
    if (!ignoreCooldown && this._switchCooldownSec > 0) return false;

    this._collectDirectionalCandidates(direction, candidates, ctx);
    const rank = this._firstSwitchRank();
    const candidate = rank?.candidate;
    const distance = rank?.distance;
    this._clearSwitchRanks();
    if (!candidate || distance === undefined) return false;
    this._lockToCandidate(candidate, distance, ctx, true);
    this._switchCooldownSec = this.config.switchCooldownSec;
    this._clearFlickBuffer();
    this._syncStateView();
    return true;
  }

  private _firstSwitchRank(): SwitchRank | undefined {
    if (this._horizontalRank.candidate) return this._horizontalRank;
    if (this._verticalRank.candidate) return this._verticalRank;
    if (this._horizontalWrapRank.candidate) return this._horizontalWrapRank;
    if (this._verticalWrapRank.candidate) return this._verticalWrapRank;
    return undefined;
  }

  private _clearSwitchRanks(): void {
    clearSwitchRank(this._horizontalRank);
    clearSwitchRank(this._verticalRank);
    clearSwitchRank(this._horizontalWrapRank);
    clearSwitchRank(this._verticalWrapRank);
  }

  private _collectDirectionalCandidates(
    direction: -1 | 1,
    candidates: readonly LockOnCandidate[],
    ctx: LockOnCameraContext,
  ): void {
    this._clearSwitchRanks();
    const cfg = this.config;
    const camPos = ctx.camPos;
    const refPos = ctx.playerPos ?? camPos;

    projectWorldToNdcInto(
      this._worldPos,
      camPos,
      ctx.camTarget,
      ctx.fovDeg,
      ctx.aspect,
      this._curNdc,
    );
    const u0 = this._curNdc.ndcX;
    const v0 = this._curNdc.ndcY;

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      if (!isCandidateEnabled(candidate)) continue;
      if (candidate.targetId === this._targetId && candidate.socketId === this._socketId) continue;

      const sameTarget = candidate.targetId === this._targetId;
      const maxRange = sameTarget
        ? Math.max(candidate.maxAcquireRangeM, candidate.maxMaintainRangeM)
        : candidate.maxAcquireRangeM;
      if (maxRange <= EPS) continue;
      const dist = distance3(refPos, candidate.worldPos);
      if (dist > maxRange) continue;
      if (!this._isSwitchCandidateOnScreen(candidate, ctx)) continue;

      const du = this._candNdc.ndcX - u0;
      const dv = this._candNdc.ndcY - v0;
      const horizMatch =
        direction > 0 ? du > cfg.switchNdcDeadzone : du < -cfg.switchNdcDeadzone;
      const vertSiblingMatch =
        sameTarget &&
        (direction > 0 ? dv > cfg.switchNdcDeadzone : dv < -cfg.switchNdcDeadzone);
      if (ctx.hasLineOfSight && !ctx.hasLineOfSight(camPos, candidate.worldPos)) continue;

      this._rankDirectionalMatch(candidate, dist, maxRange, du, dv, horizMatch, vertSiblingMatch);
      // Wrapping uses the far edge on the same axis when no direct match is available.
      const wrapAxis = sameTarget ? this._candNdc.ndcY : this._candNdc.ndcX;
      const wrapRank = sameTarget ? this._verticalWrapRank : this._horizontalWrapRank;
      rankSwitchCandidate(wrapRank, candidate, direction > 0 ? wrapAxis : -wrapAxis, dist);
    }
  }

  private _isSwitchCandidateOnScreen(candidate: LockOnCandidate, ctx: LockOnCameraContext): boolean {
    const ndc = this._candNdc;
    projectWorldToNdcInto(candidate.worldPos, ctx.camPos, ctx.camTarget, ctx.fovDeg, ctx.aspect, ndc);
    if (ndc.depth <= 1e-4) return false;
    const max = this.config.switchMaxAbsNdc;
    return !(Math.abs(ndc.ndcX) > max || Math.abs(ndc.ndcY) > max);
  }

  private _rankDirectionalMatch(
    candidate: LockOnCandidate,
    dist: number,
    maxRange: number,
    du: number,
    dv: number,
    horizontal: boolean,
    verticalSibling: boolean,
  ): void {
    const cfg = this.config;
    if (horizontal) {
      const score =
        Math.abs(du) +
        cfg.switchVerticalWeight * Math.abs(dv) +
        cfg.switchDistanceWeight * (dist / maxRange);
      rankSwitchCandidate(this._horizontalRank, candidate, score, dist);
    } else if (verticalSibling) {
      const score =
        Math.abs(dv) +
        cfg.switchVerticalWeight * Math.abs(du) +
        cfg.switchDistanceWeight * (dist / maxRange);
      rankSwitchCandidate(this._verticalRank, candidate, score, dist);
    }
  }

  /**
   * Advances lock-on maintenance, LOS occlusion timer, auto-switch on death,
   * opt-in mouse-flick / wheel switching, and screen-space reticle projection.
   */
  step(candidates: readonly LockOnCandidate[], input: LockOnStepInput): LockOnState {
    const dt = input.dt > 0 ? input.dt : 0;
    this._clockSec += dt;
    if (this._switchCooldownSec > 0) {
      this._switchCooldownSec = Math.max(0, this._switchCooldownSec - dt);
    }

    if (!this._active) {
      this._clearFlickBuffer();
      this._syncStateView();
      return this._state;
    }

    const refPos = input.playerPos ?? input.camPos;
    const current = this._findCurrentTarget(candidates);
    if (!current || !isCandidateEnabled(current)) {
      this._replaceDisabledTarget(current, candidates, input, refPos);
      return this._state;
    }

    // 3. Distance maintenance check.
    const dist = distance3(refPos, current.worldPos);
    if (dist > current.maxMaintainRangeM) {
      this.release('out_of_range');
      return this._state;
    }

    if (!this._maintainLineOfSight(current, input, dt)) return this._state;

    // Update current tracked position & telemetry before evaluating switch inputs.
    this._worldPos[0] = current.worldPos[0];
    this._worldPos[1] = current.worldPos[1];
    this._worldPos[2] = current.worldPos[2];
    this._distanceM = dist;
    this._targetHpRatio = current.hpRatio ?? null;

    this._applySwitchInput(candidates, input);

    // 6. Project active target socket into viewport-normalized screen coords.
    this._projectCurrentToScreen(input);
    this._syncStateView();
    return this._state;
  }

  private _findCurrentTarget(candidates: readonly LockOnCandidate[]): LockOnCandidate | null {
    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i];
      if (candidate.targetId === this._targetId && candidate.socketId === this._socketId) {
        return candidate;
      }
    }
    return null;
  }

  private _replaceDisabledTarget(
    current: LockOnCandidate | null,
    candidates: readonly LockOnCandidate[],
    input: LockOnStepInput,
    refPos: Vec3,
  ): void {
    const targetStillAlive = current !== null && current.targetEnabled !== false;
    if (targetStillAlive && this._tryFallbackSameTargetSocket(candidates, input, refPos)) {
      this._syncStateView();
      return;
    }
    if (this.config.autoSwitchOnDeath && this._tryAutoSwitchOnDeath(candidates, input, refPos)) {
      this._syncStateView();
      return;
    }
    this.release('target_disabled');
  }

  private _maintainLineOfSight(
    current: LockOnCandidate,
    input: LockOnStepInput,
    dt: number,
  ): boolean {
    const cfg = this.config;
    const camPos = input.camPos;
    // 4. LOS hysteresis check (reset on clear, break at >= 1.20s occluded).
    const hasLos = !input.hasLineOfSight || input.hasLineOfSight(camPos, current.worldPos);
    if (hasLos) {
      this._losBlockedSec = 0;
    } else {
      this._losBlockedSec += dt;
      if (this._losBlockedSec >= cfg.losBreakDelaySec) {
        this.release('los_blocked');
        return false;
      }
    }

    return true;
  }

  private _applySwitchInput(candidates: readonly LockOnCandidate[], input: LockOnStepInput): void {
    const cfg = this.config;
    // 5. Evaluate switch inputs (explicit direction, mouse wheel, or 60ms horizontal flick).
    let requestedDir: -1 | 0 | 1 = input.switchDirection ?? 0;
    if (requestedDir === 0 && cfg.enableWheelSwitch && input.wheelDelta) {
      requestedDir = input.wheelDelta > 0 ? 1 : -1;
    }

    if (!cfg.enableMouseFlickSwitch || this._switchCooldownSec > 0) {
      // Refractory cooldown ignores flick accumulation so no stale switch fires when cooldown ends.
      this._clearFlickBuffer();
    } else if (requestedDir === 0) {
      requestedDir = this._updateFlickDetector(input.mouseDeltaX ?? 0);
    } else if (input.mouseDeltaX) {
      this._clearFlickBuffer();
    }

    if (requestedDir !== 0 && this._switchCooldownSec <= 0) {
      this.switchTarget(requestedDir, candidates, input, false);
    }

  }

  private _tryFallbackSameTargetSocket(
    candidates: readonly LockOnCandidate[],
    ctx: LockOnCameraContext,
    refPos: Vec3,
  ): boolean {
    let best: LockOnCandidate | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (c.targetId !== this._targetId || c.socketId === this._socketId) continue;
      if (!isCandidateEnabled(c)) continue;
      const d = distance3(refPos, c.worldPos);
      if (d > c.maxMaintainRangeM) continue;
      if (ctx.hasLineOfSight && !ctx.hasLineOfSight(ctx.camPos, c.worldPos)) continue;
      if (d < bestDist) {
        best = c;
        bestDist = d;
      }
    }
    if (!best) return false;
    this._lockToCandidate(best, bestDist, ctx, true);
    return true;
  }

  private _tryAutoSwitchOnDeath(
    candidates: readonly LockOnCandidate[],
    ctx: LockOnCameraContext,
    refPos: Vec3,
  ): boolean {
    const maxRange = this.config.autoSwitchOnDeathRangeM;
    let best: LockOnCandidate | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < candidates.length; i++) {
      const c = candidates[i];
      if (c.targetId === this._targetId) continue;
      if (!isCandidateEnabled(c)) continue;
      const d = distance3(refPos, c.worldPos);
      if (d > maxRange || d > c.maxAcquireRangeM) continue;
      if (ctx.hasLineOfSight && !ctx.hasLineOfSight(ctx.camPos, c.worldPos)) continue;
      if (d < bestDist) {
        best = c;
        bestDist = d;
      }
    }
    if (!best) return false;
    this._lockToCandidate(best, bestDist, ctx, true);
    return true;
  }

  private _lockToCandidate(
    c: LockOnCandidate,
    dist: number,
    ctx: LockOnCameraContext,
    isSwitch: boolean,
  ): void {
    this._active = true;
    this._targetId = c.targetId;
    this._socketId = c.socketId;
    this._worldPos[0] = c.worldPos[0];
    this._worldPos[1] = c.worldPos[1];
    this._worldPos[2] = c.worldPos[2];
    this._distanceM = dist;
    this._losBlockedSec = 0;
    this._targetHpRatio = c.hpRatio ?? null;
    this._lastBreakReason = 'none';
    if (isSwitch) {
      this._switchPulseSeq += 1;
    }
    this._projectCurrentToScreen(ctx);
  }

  private _projectCurrentToScreen(ctx: LockOnCameraContext): void {
    projectWorldToNdcInto(
      this._worldPos,
      ctx.camPos,
      ctx.camTarget,
      ctx.fovDeg,
      ctx.aspect,
      this._curNdc,
    );
    this._screenNormX = 0.5 + 0.5 * this._curNdc.ndcX;
    this._screenNormY = 0.5 - 0.5 * this._curNdc.ndcY;
    this._screenVisible = this._curNdc.visible;
  }

  private _updateFlickDetector(mouseDx: number): -1 | 0 | 1 {
    const cfg = this.config;
    const cutoff = this._clockSec - cfg.flickWindowSec;

    // Evict expired samples outside the 60ms sliding window.
    while (this._flickCount > 0) {
      const oldestIdx =
        (this._flickHead - this._flickCount + FLICK_RING_CAPACITY) % FLICK_RING_CAPACITY;
      if (this._flickTime[oldestIdx] < cutoff) {
        this._flickCount -= 1;
      } else {
        break;
      }
    }

    if (mouseDx !== 0) {
      // If flick direction reversed compared to accumulated motion, reset buffer.
      if (this._flickCount > 0) {
        let prevSum = 0;
        for (let i = 0; i < this._flickCount; i++) {
          const idx =
            (this._flickHead - this._flickCount + i + FLICK_RING_CAPACITY) % FLICK_RING_CAPACITY;
          prevSum += this._flickDx[idx];
        }
        if ((prevSum > 0 && mouseDx < 0) || (prevSum < 0 && mouseDx > 0)) {
          this._flickCount = 0;
        }
      }

      this._flickDx[this._flickHead] = mouseDx;
      this._flickTime[this._flickHead] = this._clockSec;
      this._flickHead = (this._flickHead + 1) % FLICK_RING_CAPACITY;
      if (this._flickCount < FLICK_RING_CAPACITY) {
        this._flickCount += 1;
      }
    }

    if (this._flickCount === 0) return 0;

    let accumX = 0;
    for (let i = 0; i < this._flickCount; i++) {
      const idx =
        (this._flickHead - this._flickCount + i + FLICK_RING_CAPACITY) % FLICK_RING_CAPACITY;
      accumX += this._flickDx[idx];
    }

    if (Math.abs(accumX) > cfg.flickThresholdPx) {
      return accumX > 0 ? 1 : -1;
    }
    return 0;
  }

  private _clearFlickBuffer(): void {
    this._flickHead = 0;
    this._flickCount = 0;
  }

  private _syncStateView(): void {
    this._state.active = this._active;
    this._state.targetId = this._targetId;
    this._state.socketId = this._socketId;
    this._state.distanceM = this._distanceM;
    this._state.losBlockedSec = this._losBlockedSec;
    this._state.switchCooldownSec = this._switchCooldownSec;
    this._state.switchPulseSeq = this._switchPulseSeq;
    this._state.screenNormX = this._screenNormX;
    this._state.screenNormY = this._screenNormY;
    this._state.screenVisible = this._screenVisible;
    this._state.targetHpRatio = this._targetHpRatio;
    this._state.lastBreakReason = this._lastBreakReason;
  }
}
