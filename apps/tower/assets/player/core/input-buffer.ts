import { INPUT_CONSTANTS } from './constants.ts';

/** Raw per-tick PC keyboard + mouse input state (100% DOM-free and deterministic). */
export interface RawPlayerInput {
  /** Horizontal move axis in [-1, 1] (D = +1, A = -1). */
  readonly moveRight: number;
  /** Forward move axis in [-1, 1] (W = +1, S = -1). */
  readonly moveForward: number;
  /** Left Alt held: walk speed toggle. */
  readonly walkHeld: boolean;
  /** Space held: <180ms release = roll/backstep, >=180ms hold with move = sprint. */
  readonly spaceHeld: boolean;
  /** Mouse Left held: R1 (without Shift) or Shift+LMB (R2). */
  readonly lmbHeld: boolean;
  /** Mouse Right held: 2H Greatsword guard. */
  readonly rmbHeld: boolean;
  /** Left Shift held: modifier for Shift+LMB R2 heavy attack. */
  readonly shiftHeld: boolean;
  /** F key held: direct R2 tap/charge heavy attack without Shift. */
  readonly r2KeyHeld: boolean;
  /** R key held: Estus Flask drink. */
  readonly estusHeld: boolean;
}

/** Frozen neutral raw input snapshot. */
export const EMPTY_RAW_PLAYER_INPUT: RawPlayerInput = Object.freeze({
  moveRight: 0,
  moveForward: 0,
  walkHeld: false,
  spaceHeld: false,
  lmbHeld: false,
  rmbHeld: false,
  shiftHeld: false,
  r2KeyHeld: false,
  estusHeld: false,
});

/** Creates a complete RawPlayerInput by overlaying partial fields on neutral defaults. */
export function createRawPlayerInput(partial: Partial<RawPlayerInput> = {}): RawPlayerInput {
  return {
    moveRight: partial.moveRight ?? 0,
    moveForward: partial.moveForward ?? 0,
    walkHeld: partial.walkHeld ?? false,
    spaceHeld: partial.spaceHeld ?? false,
    lmbHeld: partial.lmbHeld ?? false,
    rmbHeld: partial.rmbHeld ?? false,
    shiftHeld: partial.shiftHeld ?? false,
    r2KeyHeld: partial.r2KeyHeld ?? false,
    estusHeld: partial.estusHeld ?? false,
  };
}

/** Action intents stored in the single-slot 320ms DS3 action pre-input queue. */
export type BufferedActionKind =
  | 'roll'
  | 'backstep'
  | 'r1'
  | 'r2_tap'
  | 'r2_charge'
  | 'estus'
  | 'guard';

/** Same-tick arbitration priority: roll > attack > estus > guard. */
export const BUFFERED_ACTION_PRIORITY: Readonly<Record<BufferedActionKind, number>> = Object.freeze(
  {
    roll: 4,
    backstep: 4,
    r1: 3,
    r2_tap: 3,
    r2_charge: 3,
    estus: 2,
    guard: 1,
  },
);

/** Read-only view of the buffered action slot. */
export interface BufferedActionEntry {
  readonly kind: BufferedActionKind;
  readonly timestampSec: number;
}

/** One-shot R2 release event emitted on the tick an R2 tap, partial charge, or full charge releases. */
export type R2ReleaseEvent = 'none' | 'tap' | 'partial' | 'full';

/** Per-tick resolved input state produced by `PlayerInputBuffer.update()`. */
export interface ResolvedPlayerInput {
  readonly clockSec: number;
  readonly moveRight: number;
  readonly moveForward: number;
  readonly hasMoveInput: boolean;
  readonly walkHeld: boolean;
  readonly guardHeld: boolean;
  readonly sprintIntent: boolean;
  readonly spaceHoldSec: number;
  readonly r2Held: boolean;
  readonly r2Charging: boolean;
  readonly r2HoldSec: number;
  /** Normalized charge progress in [0, 1] across [0.22s, 0.70s]. */
  readonly r2ChargeRatio: number;
  /** One-shot release event on the tick R2 tap/partial/full completes. */
  readonly r2ReleaseEvent: R2ReleaseEvent;
  /** Charge ratio [0, 1] captured at the moment `r2ReleaseEvent` fired. */
  readonly r2ReleaseChargeRatio: number;
  /** Currently buffered unexpired action, or null when empty. */
  readonly bufferedAction: BufferedActionKind | null;
}

type R2HoldSource = 'none' | 'key' | 'shift_lmb';

interface MutableResolvedPlayerInput {
  clockSec: number;
  moveRight: number;
  moveForward: number;
  hasMoveInput: boolean;
  walkHeld: boolean;
  guardHeld: boolean;
  sprintIntent: boolean;
  spaceHoldSec: number;
  r2Held: boolean;
  r2Charging: boolean;
  r2HoldSec: number;
  r2ChargeRatio: number;
  r2ReleaseEvent: R2ReleaseEvent;
  r2ReleaseChargeRatio: number;
  bufferedAction: BufferedActionKind | null;
}

interface MutableBufferedEntry {
  kind: BufferedActionKind;
  timestampSec: number;
}

function computeChargeRatio(holdSec: number): number {
  const span = INPUT_CONSTANTS.r2FullChargeSec - INPUT_CONSTANTS.r2ChargeHoldSec;
  if (span <= 0) return 1;
  const raw = (holdSec - INPUT_CONSTANTS.r2ChargeHoldSec) / span;
  return raw < 0 ? 0 : raw > 1 ? 1 : raw;
}

/**
 * Deterministic PC KB+M input disambiguator and DS3 single-slot 320ms action queue.
 * Zero heap allocations during `update()`, `peek()`, and `consume()`.
 */
export class PlayerInputBuffer {
  private readonly bufferTtlSec: number;
  private clockSec = 0;

  private prevSpaceHeld = false;
  private prevLmbHeld = false;
  private prevRmbHeld = false;
  private prevR2KeyHeld = false;
  private prevEstusHeld = false;

  private spaceHolding = false;
  private spaceHoldSec = 0;
  private spaceSprintLatched = false;

  private r2Source: R2HoldSource = 'none';
  private r2HoldSec = 0;
  private r2ChargeEntered = false;
  private r2AutoReleased = false;

  private slotActive = false;
  private readonly slot: MutableBufferedEntry = {
    kind: 'roll',
    timestampSec: 0,
  };

  private readonly resolved: MutableResolvedPlayerInput = {
    clockSec: 0,
    moveRight: 0,
    moveForward: 0,
    hasMoveInput: false,
    walkHeld: false,
    guardHeld: false,
    sprintIntent: false,
    spaceHoldSec: 0,
    r2Held: false,
    r2Charging: false,
    r2HoldSec: 0,
    r2ChargeRatio: 0,
    r2ReleaseEvent: 'none',
    r2ReleaseChargeRatio: 0,
    bufferedAction: null,
  };

  constructor(bufferTtlSec: number = INPUT_CONSTANTS.actionBufferTtlSec) {
    this.bufferTtlSec = bufferTtlSec;
  }

  /** Resets all hold timers, edge latches, clock, and queued actions. */
  reset(): void {
    this.clockSec = 0;
    this.prevSpaceHeld = false;
    this.prevLmbHeld = false;
    this.prevRmbHeld = false;
    this.prevR2KeyHeld = false;
    this.prevEstusHeld = false;
    this.spaceHolding = false;
    this.spaceHoldSec = 0;
    this.spaceSprintLatched = false;
    this.r2Source = 'none';
    this.r2HoldSec = 0;
    this.r2ChargeEntered = false;
    this.r2AutoReleased = false;
    this.slotActive = false;

    this.resolved.clockSec = 0;
    this.resolved.moveRight = 0;
    this.resolved.moveForward = 0;
    this.resolved.hasMoveInput = false;
    this.resolved.walkHeld = false;
    this.resolved.guardHeld = false;
    this.resolved.sprintIntent = false;
    this.resolved.spaceHoldSec = 0;
    this.resolved.r2Held = false;
    this.resolved.r2Charging = false;
    this.resolved.r2HoldSec = 0;
    this.resolved.r2ChargeRatio = 0;
    this.resolved.r2ReleaseEvent = 'none';
    this.resolved.r2ReleaseChargeRatio = 0;
    this.resolved.bufferedAction = null;
  }

  /** Current deterministic simulation clock in seconds. */
  getClockSec(): number {
    return this.clockSec;
  }

  /** Losing an input source is not a tap/release. Leave unrelated held controls intact. */
  cancelHeldGestures(rollSprint: boolean, heavy: boolean): void {
    if (rollSprint) {
      this.prevSpaceHeld = this.spaceHolding = this.spaceSprintLatched = false;
      this.spaceHoldSec = 0;
    }
    if (heavy) {
      this.prevR2KeyHeld = false;
      this.r2Source = 'none';
      this.r2HoldSec = 0;
      this.r2ChargeEntered = this.r2AutoReleased = false;
      if (this.slotActive && this.slot.kind === 'r2_charge') this.clearBuffer();
    }
  }

  /**
   * Advances disambiguation timers, expires stale buffered actions, and processes
   * the current tick's raw KB+M input. Returns a reused read-only view.
   */
  update(raw: RawPlayerInput, dtSec: number): ResolvedPlayerInput {
    const dt = dtSec > 0 ? dtSec : 0;
    this.clockSec += dt;
    this.expireIfStale();

    const eps = INPUT_CONSTANTS.thresholdEpsilonSec;
    const deadzoneSq = INPUT_CONSTANTS.moveDeadzone * INPUT_CONSTANTS.moveDeadzone;
    const moveMagSq = raw.moveRight * raw.moveRight + raw.moveForward * raw.moveForward;
    const hasMove = moveMagSq >= deadzoneSq;

    let bestCandidate: BufferedActionKind | null = null;
    const considerCandidate = (kind: BufferedActionKind): void => {
      if (
        bestCandidate === null ||
        BUFFERED_ACTION_PRIORITY[kind] > BUFFERED_ACTION_PRIORITY[bestCandidate]
      ) {
        bestCandidate = kind;
      }
    };

    const sprintIntent = this.stepSpace(raw.spaceHeld, hasMove, dt, considerCandidate);

    // 2. R2 (Shift+LMB or F): <220ms tap, >=220ms charge entry, >=700ms auto full release
    const lmbJustPressed = raw.lmbHeld && !this.prevLmbHeld;
    const r2KeyJustPressed = raw.r2KeyHeld && !this.prevR2KeyHeld;
    const rmbJustPressed = raw.rmbHeld && !this.prevRmbHeld;
    const estusJustPressed = raw.estusHeld && !this.prevEstusHeld;

    let r2ReleaseEvent: R2ReleaseEvent = 'none';
    let r2ReleaseChargeRatio = 0;
    this.beginHeavyAttack(raw, r2KeyJustPressed, lmbJustPressed);

    if (this.r2Source !== 'none') {
      const stillHeld = this.r2Source === 'key' ? raw.r2KeyHeld : raw.lmbHeld;
      if (stillHeld) {
        this.r2HoldSec += dt;
        if (!this.r2ChargeEntered && this.r2HoldSec >= INPUT_CONSTANTS.r2ChargeHoldSec - eps) {
          this.r2ChargeEntered = true;
          considerCandidate('r2_charge');
        }
        if (!this.r2AutoReleased && this.r2HoldSec >= INPUT_CONSTANTS.r2FullChargeSec - eps) {
          this.r2AutoReleased = true;
          r2ReleaseEvent = 'full';
          r2ReleaseChargeRatio = 1;
        }
      } else {
        if (!this.r2AutoReleased) {
          if (this.r2HoldSec < INPUT_CONSTANTS.r2ChargeHoldSec - eps) {
            considerCandidate('r2_tap');
            r2ReleaseEvent = 'tap';
            r2ReleaseChargeRatio = 0;
          } else {
            r2ReleaseEvent = 'partial';
            r2ReleaseChargeRatio = computeChargeRatio(this.r2HoldSec);
          }
        }
        this.r2Source = 'none';
        this.r2HoldSec = 0;
        this.r2ChargeEntered = false;
        this.r2AutoReleased = false;
      }
    }

    this.considerButtonPresses(raw, lmbJustPressed, estusJustPressed, rmbJustPressed, considerCandidate);

    if (bestCandidate !== null) {
      this.enqueue(bestCandidate);
    }

    // Latch previous button states
    this.prevSpaceHeld = raw.spaceHeld;
    this.prevLmbHeld = raw.lmbHeld;
    this.prevRmbHeld = raw.rmbHeld;
    this.prevR2KeyHeld = raw.r2KeyHeld;
    this.prevEstusHeld = raw.estusHeld;

    const r2Held = this.r2Source !== 'none' && !this.r2AutoReleased;
    const r2Charging = r2Held && this.r2ChargeEntered;

    this.resolved.clockSec = this.clockSec;
    this.resolved.moveRight = raw.moveRight;
    this.resolved.moveForward = raw.moveForward;
    this.resolved.hasMoveInput = hasMove;
    this.resolved.walkHeld = raw.walkHeld;
    this.resolved.guardHeld = raw.rmbHeld;
    this.resolved.sprintIntent = sprintIntent;
    this.resolved.spaceHoldSec = this.spaceHoldSec;
    this.resolved.r2Held = r2Held;
    this.resolved.r2Charging = r2Charging;
    this.resolved.r2HoldSec = this.r2HoldSec;
    this.resolved.r2ChargeRatio = this.r2AutoReleased ? 1 : computeChargeRatio(this.r2HoldSec);
    this.resolved.r2ReleaseEvent = r2ReleaseEvent;
    this.resolved.r2ReleaseChargeRatio = r2ReleaseChargeRatio;
    this.resolved.bufferedAction = this.slotActive ? this.slot.kind : null;

    return this.resolved;
  }

  /** Resolves Space as a release gesture or a held sprint once it crosses the latch threshold. */
  private stepSpace(
    spaceHeld: boolean,
    hasMove: boolean,
    dt: number,
    considerCandidate: (kind: BufferedActionKind) => void,
  ): boolean {
    const eps = INPUT_CONSTANTS.thresholdEpsilonSec;
    let sprintIntent = false;
    if (spaceHeld) {
      if (!this.prevSpaceHeld) {
        this.spaceHolding = true;
        this.spaceHoldSec = 0;
        this.spaceSprintLatched = false;
      }
      this.spaceHoldSec += dt;
      if (this.spaceHoldSec >= INPUT_CONSTANTS.spaceSprintHoldSec - eps) {
        this.spaceSprintLatched = true;
      }
      sprintIntent = this.spaceSprintLatched && hasMove;
    } else {
      if (this.prevSpaceHeld && this.spaceHolding) {
        if (
          !this.spaceSprintLatched &&
          this.spaceHoldSec < INPUT_CONSTANTS.spaceSprintHoldSec - eps
        ) {
          considerCandidate(hasMove ? 'roll' : 'backstep');
        }
      }
      this.spaceHolding = false;
      this.spaceHoldSec = 0;
      this.spaceSprintLatched = false;
      sprintIntent = false;
    }
    return sprintIntent;
  }

  private beginHeavyAttack(
    raw: RawPlayerInput,
    r2KeyJustPressed: boolean,
    lmbJustPressed: boolean,
  ): void {
    if (this.r2Source !== 'none') return;
    if (r2KeyJustPressed) {
      this.r2Source = 'key';
    } else if (lmbJustPressed && raw.shiftHeld) {
      this.r2Source = 'shift_lmb';
    } else {
      return;
    }
    this.r2HoldSec = 0;
    this.r2ChargeEntered = false;
    this.r2AutoReleased = false;
  }

  private considerButtonPresses(
    raw: RawPlayerInput,
    lmbJustPressed: boolean,
    estusJustPressed: boolean,
    rmbJustPressed: boolean,
    considerCandidate: (kind: BufferedActionKind) => void,
  ): void {
    // 3. LMB without Shift => R1
    if (lmbJustPressed && !raw.shiftHeld) {
      considerCandidate('r1');
    }

    // 4. R => Estus
    if (estusJustPressed) {
      considerCandidate('estus');
    }

    // 5. RMB press => Guard (lowest same-tick buffer priority; continuous hold via guardHeld)
    if (rmbJustPressed) {
      considerCandidate('guard');
    }
  }

  /**
   * Enqueues an action into the single-slot buffer.
   * Same-tick calls arbitrate via `roll > attack > estus > guard`; newer ticks overwrite (latest-wins).
   */
  enqueue(kind: BufferedActionKind): void {
    this.expireIfStale();
    if (
      this.slotActive &&
      Math.abs(this.slot.timestampSec - this.clockSec) <= INPUT_CONSTANTS.thresholdEpsilonSec
    ) {
      if (BUFFERED_ACTION_PRIORITY[kind] <= BUFFERED_ACTION_PRIORITY[this.slot.kind]) {
        return;
      }
    }
    this.slotActive = true;
    this.slot.kind = kind;
    this.slot.timestampSec = this.clockSec;
    this.resolved.bufferedAction = kind;
  }

  /** Peeks at the unexpired buffered action without consuming it. */
  peek(): BufferedActionEntry | null {
    this.expireIfStale();
    return this.slotActive ? this.slot : null;
  }

  /** Returns the unexpired buffered action kind, or null when empty. */
  peekKind(): BufferedActionKind | null {
    this.expireIfStale();
    return this.slotActive ? this.slot.kind : null;
  }

  /** Consumes and clears the buffered action if unexpired. */
  consume(): BufferedActionKind | null {
    this.expireIfStale();
    if (!this.slotActive) {
      return null;
    }
    const kind = this.slot.kind;
    this.slotActive = false;
    this.resolved.bufferedAction = null;
    return kind;
  }

  /** Clears any buffered action without affecting hold timers. */
  clearBuffer(): void {
    this.slotActive = false;
    this.resolved.bufferedAction = null;
  }

  /** Returns the age in seconds of the currently buffered action, or null if empty. */
  getBufferedAgeSec(): number | null {
    this.expireIfStale();
    return this.slotActive ? this.clockSec - this.slot.timestampSec : null;
  }

  /** Returns the latest resolved input snapshot without advancing timers. */
  getResolved(): ResolvedPlayerInput {
    return this.resolved;
  }

  private expireIfStale(): void {
    if (!this.slotActive) return;
    if (this.clockSec - this.slot.timestampSec > this.bufferTtlSec + INPUT_CONSTANTS.thresholdEpsilonSec) {
      this.slotActive = false;
      this.resolved.bufferedAction = null;
    }
  }
}
