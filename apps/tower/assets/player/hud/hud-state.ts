import {
  type PlayerHudSnapshot,
  type PlayerHudStateMessage,
  SOULS_HUD_STATE_CHANNEL,
} from '../contracts/combat-contract.ts';

/** Frozen animation constants for the Dark Souls III minimal HUD. */
export const SOULS_HUD_ANIM_DEFAULTS = Object.freeze({
  /** Hold duration before the pale-gold ghost drain bar begins shrinking (seconds). */
  ghostHoldSec: 0.35,
  /** Minimum linear ghost bar shrink speed in normalized ratio per second. */
  ghostDrainMinPerSec: 0.28,
  /** Proportional damping speed for ghost bar catch-up (1 / seconds). */
  ghostDrainDampRate: 3.2,
  /** Frequency of the stamina exhaustion dim-pulse oscillation (Hz). */
  exhaustedPulseHz: 2.6,
  /** Maximum opacity reduction during stamina exhaustion dim-pulse. */
  exhaustedMaxDim: 0.48,
  /** Duration of the lock-on reticle scale pulse on target/socket switch (seconds). */
  reticlePulseDurationSec: 0.06,
  /** Peak scale boost added to 1.0 during a lock-on switch pulse. */
  reticlePulseScaleBoost: 0.45,
  /** Control hint opacity while active and pointer is unlocked. */
  hintUnlockedOpacity: 0.78,
  /** Ultra-low control hint opacity once pointer lock is acquired. */
  hintLockedOpacity: 0.14,
  /** Exponential fade speed for the control hint (1 / seconds). */
  hintFadeRate: 6.0,
} as const);

export interface SoulsHudAnimState {
  initialized: boolean;
  wasActive: boolean;

  hpRatio: number;
  hpGhostRatio: number;
  hpGhostHoldSec: number;

  staminaRatio: number;
  staminaGhostRatio: number;
  staminaGhostHoldSec: number;

  exhaustedPhaseSec: number;
  exhaustedPulse01: number;
  staminaBarOpacity: number;

  lastSwitchPulseSeq: number;
  reticlePulseRemainingSec: number;
  reticleScale: number;

  lastLockTargetId: string | null;
  targetHpRatio: number | null;
  targetHpGhostRatio: number;
  targetHpGhostHoldSec: number;

  hintOpacity: number;
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function safeRatio(current: number, max: number): number {
  if (!Number.isFinite(current) || !Number.isFinite(max) || max <= 0) return 0;
  return clamp01(current / max);
}

/** Creates an inactive default HUD snapshot matching standard initial protagonist stats. */
export function createDefaultPlayerHudSnapshot(): PlayerHudSnapshot {
  return {
    active: false,
    inputDevice: 'kbm',
    pointerLocked: false,
    hudPromptHidden: false,
    hp: 1000,
    maxHp: 1000,
    stamina: 130,
    maxStamina: 130,
    exhausted: false,
    estusCount: 5,
    estusMax: 5,
    actionState: 'idle',
    lockOn: {
      active: false,
      targetId: null,
      socketId: null,
      screenNormX: 0.5,
      screenNormY: 0.5,
      switchPulseSeq: 0,
      targetHpRatio: null,
    },
    dummy: {
      enabled: false,
      attacking: false,
    },
  };
}

/** Runtime type guard for cross-realm HUD snapshot messages on `SOULS_HUD_STATE_CHANNEL`. */
export function isPlayerHudStateMessage(raw: unknown): raw is PlayerHudStateMessage {
  if (raw === null || typeof raw !== 'object') return false;
  const candidate = raw as Partial<PlayerHudStateMessage>;
  return (
    candidate.channel === SOULS_HUD_STATE_CHANNEL &&
    candidate.kind === 'snapshot' &&
    candidate.state !== null &&
    typeof candidate.state === 'object' &&
    (candidate.state.inputDevice === undefined || candidate.state.inputDevice === 'kbm' || candidate.state.inputDevice === 'gamepad')
  );
}

/** Allocates a fresh deterministic HUD animation state instance. */
export function createSoulsHudAnimState(
  initialSnapshot?: PlayerHudSnapshot,
): SoulsHudAnimState {
  const snap = initialSnapshot ?? createDefaultPlayerHudSnapshot();
  const hpRatio = safeRatio(snap.hp, snap.maxHp);
  const staminaRatio = safeRatio(snap.stamina, snap.maxStamina);
  const targetRatio =
    snap.lockOn.active && snap.lockOn.targetHpRatio !== null
      ? clamp01(snap.lockOn.targetHpRatio)
      : null;
  const hintOpacity =
    !snap.active || snap.hudPromptHidden
      ? 0
      : snap.pointerLocked && snap.inputDevice !== 'gamepad'
        ? SOULS_HUD_ANIM_DEFAULTS.hintLockedOpacity
        : SOULS_HUD_ANIM_DEFAULTS.hintUnlockedOpacity;

  return {
    initialized: initialSnapshot !== undefined,
    wasActive: snap.active,
    hpRatio,
    hpGhostRatio: hpRatio,
    hpGhostHoldSec: 0,
    staminaRatio,
    staminaGhostRatio: staminaRatio,
    staminaGhostHoldSec: 0,
    exhaustedPhaseSec: 0,
    exhaustedPulse01: 0,
    staminaBarOpacity: 1,
    lastSwitchPulseSeq: snap.lockOn.switchPulseSeq,
    reticlePulseRemainingSec: 0,
    reticleScale: 1,
    lastLockTargetId: snap.lockOn.active ? snap.lockOn.targetId : null,
    targetHpRatio: targetRatio,
    targetHpGhostRatio: targetRatio ?? 0,
    targetHpGhostHoldSec: 0,
    hintOpacity,
  };
}

function stepGhostBar(
  prevRatio: number,
  nextRatio: number,
  ghostRatio: number,
  ghostHoldSec: number,
  dtSec: number,
): [nextGhostRatio: number, nextGhostHoldSec: number] {
  let ghost = ghostRatio;
  let hold = ghostHoldSec;

  if (nextRatio >= ghost) {
    // Heal or stamina recovery snaps the delayed ghost bar up immediately.
    return [nextRatio, 0];
  }

  if (nextRatio < prevRatio - 1e-5) {
    // New drop: preserve the highest trail point and reset the 0.35s hold timer.
    ghost = Math.max(ghost, prevRatio);
    hold = SOULS_HUD_ANIM_DEFAULTS.ghostHoldSec;
  }

  let drainDt = dtSec;
  if (hold > 0) {
    if (drainDt <= hold) {
      return [ghost, hold - drainDt];
    }
    drainDt -= hold;
    hold = 0;
  }

  if (drainDt > 0 && ghost > nextRatio) {
    const gap = ghost - nextRatio;
    const shrinkRate = Math.max(
      SOULS_HUD_ANIM_DEFAULTS.ghostDrainMinPerSec,
      gap * SOULS_HUD_ANIM_DEFAULTS.ghostDrainDampRate,
    );
    ghost = Math.max(nextRatio, ghost - shrinkRate * drainDt);
  }

  return [ghost, hold];
}

function stepLockReticle(state: SoulsHudAnimState, snapshot: PlayerHudSnapshot, dt: number): void {
  // Lock-on reticle 60ms scale pulse on switchPulseSeq increment.
  if (snapshot.lockOn.switchPulseSeq !== state.lastSwitchPulseSeq) {
    const incremented = snapshot.lockOn.switchPulseSeq > state.lastSwitchPulseSeq;
    state.lastSwitchPulseSeq = snapshot.lockOn.switchPulseSeq;
    if (snapshot.active && snapshot.lockOn.active && incremented) {
      state.reticlePulseRemainingSec = SOULS_HUD_ANIM_DEFAULTS.reticlePulseDurationSec;
    }
  }

  if (!snapshot.active || !snapshot.lockOn.active) {
    state.reticlePulseRemainingSec = 0;
    state.reticleScale = 1;
  } else if (state.reticlePulseRemainingSec > 0) {
    state.reticlePulseRemainingSec = Math.max(0, state.reticlePulseRemainingSec - dt);
    if (state.reticlePulseRemainingSec <= 0) {
      state.reticleScale = 1;
    } else {
      const progress =
        1 - state.reticlePulseRemainingSec / SOULS_HUD_ANIM_DEFAULTS.reticlePulseDurationSec;
      const bell = Math.sin(progress * Math.PI);
      state.reticleScale = 1 + bell * SOULS_HUD_ANIM_DEFAULTS.reticlePulseScaleBoost;
    }
  } else {
    state.reticleScale = 1;
  }
}

function stepTargetHealth(state: SoulsHudAnimState, snapshot: PlayerHudSnapshot, dt: number): void {
  // Locked enemy HP bar & ghost trail (resets cleanly on target change).
  const nextTargetHp =
    snapshot.active && snapshot.lockOn.active && snapshot.lockOn.targetHpRatio !== null
      ? clamp01(snapshot.lockOn.targetHpRatio)
      : null;

  if (nextTargetHp === null) {
    state.lastLockTargetId = null;
    state.targetHpRatio = null;
    state.targetHpGhostRatio = 0;
    state.targetHpGhostHoldSec = 0;
  } else if (
    state.targetHpRatio === null ||
    state.lastLockTargetId !== snapshot.lockOn.targetId
  ) {
    state.lastLockTargetId = snapshot.lockOn.targetId;
    state.targetHpRatio = nextTargetHp;
    state.targetHpGhostRatio = nextTargetHp;
    state.targetHpGhostHoldSec = 0;
  } else {
    const [tGhost, tHold] = stepGhostBar(
      state.targetHpRatio,
      nextTargetHp,
      state.targetHpGhostRatio,
      state.targetHpGhostHoldSec,
      dt,
    );
    state.targetHpRatio = nextTargetHp;
    state.targetHpGhostRatio = tGhost;
    state.targetHpGhostHoldSec = tHold;
  }
}

/**
 * Pure deterministic HUD animation step (mutates `state` in-place to avoid per-frame allocations).
 * Handles:
 * - DS3 delayed pale-gold ghost drain bars for HP, Stamina, and locked target HP (`0.35s` hold)
 * - Stamina exhaustion dim-pulse oscillation
 * - Lock-on reticle `60ms` scale pulse when `switchPulseSeq` increments
 * - Smooth control hint opacity fade on Pointer Lock changes
 */
export function stepSoulsHudAnimState(
  state: SoulsHudAnimState,
  snapshot: PlayerHudSnapshot,
  dtSec: number,
): SoulsHudAnimState {
  const dt = Number.isFinite(dtSec) && dtSec > 0 ? Math.min(dtSec, 0.25) : 0;
  const nextHpRatio = safeRatio(snapshot.hp, snapshot.maxHp);
  const nextStaminaRatio = safeRatio(snapshot.stamina, snapshot.maxStamina);
  const justActivated = !state.initialized || (!state.wasActive && snapshot.active);

  if (justActivated) {
    state.initialized = true;
    state.hpRatio = nextHpRatio;
    state.hpGhostRatio = nextHpRatio;
    state.hpGhostHoldSec = 0;

    state.staminaRatio = nextStaminaRatio;
    state.staminaGhostRatio = nextStaminaRatio;
    state.staminaGhostHoldSec = 0;

    state.exhaustedPhaseSec = 0;
    state.exhaustedPulse01 = 0;
    state.staminaBarOpacity = 1;

    state.hintOpacity =
      !snapshot.active || snapshot.hudPromptHidden
        ? 0
        : snapshot.pointerLocked && snapshot.inputDevice !== 'gamepad'
          ? SOULS_HUD_ANIM_DEFAULTS.hintLockedOpacity
          : SOULS_HUD_ANIM_DEFAULTS.hintUnlockedOpacity;
  } else {
    const [hpGhost, hpHold] = stepGhostBar(
      state.hpRatio,
      nextHpRatio,
      state.hpGhostRatio,
      state.hpGhostHoldSec,
      dt,
    );
    state.hpRatio = nextHpRatio;
    state.hpGhostRatio = hpGhost;
    state.hpGhostHoldSec = hpHold;

    const [stamGhost, stamHold] = stepGhostBar(
      state.staminaRatio,
      nextStaminaRatio,
      state.staminaGhostRatio,
      state.staminaGhostHoldSec,
      dt,
    );
    state.staminaRatio = nextStaminaRatio;
    state.staminaGhostRatio = stamGhost;
    state.staminaGhostHoldSec = stamHold;
  }

  // Stamina exhaustion dim-pulse factor.
  if (snapshot.active && snapshot.exhausted) {
    state.exhaustedPhaseSec += dt;
    const wave =
      0.5 -
      0.5 *
        Math.cos(
          state.exhaustedPhaseSec * Math.PI * 2 * SOULS_HUD_ANIM_DEFAULTS.exhaustedPulseHz,
        );
    state.exhaustedPulse01 = wave;
    state.staminaBarOpacity = 1 - wave * SOULS_HUD_ANIM_DEFAULTS.exhaustedMaxDim;
  } else {
    state.exhaustedPhaseSec = 0;
    state.exhaustedPulse01 = 0;
    state.staminaBarOpacity = 1;
  }

  stepLockReticle(state, snapshot, dt);
  stepTargetHealth(state, snapshot, dt);

  // Bottom-right control hint smooth fade.
  if (!snapshot.active || snapshot.hudPromptHidden) {
    state.hintOpacity = 0;
  } else if (snapshot.inputDevice === 'gamepad') {
    state.hintOpacity = SOULS_HUD_ANIM_DEFAULTS.hintUnlockedOpacity;
  } else {
    const targetHintOpacity = snapshot.pointerLocked
      ? SOULS_HUD_ANIM_DEFAULTS.hintLockedOpacity
      : SOULS_HUD_ANIM_DEFAULTS.hintUnlockedOpacity;
    if (dt <= 0) {
      if (justActivated) {
        state.hintOpacity = targetHintOpacity;
      }
    } else {
      const alpha = 1 - Math.exp(-SOULS_HUD_ANIM_DEFAULTS.hintFadeRate * dt);
      state.hintOpacity += (targetHintOpacity - state.hintOpacity) * alpha;
      if (Math.abs(targetHintOpacity - state.hintOpacity) < 0.002) {
        state.hintOpacity = targetHintOpacity;
      }
    }
  }

  state.wasActive = snapshot.active;
  return state;
}
