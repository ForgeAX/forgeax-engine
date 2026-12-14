import { describe, expect, it } from 'vitest';
import {
  BUFFERED_ACTION_PRIORITY,
  EMPTY_RAW_PLAYER_INPUT,
  FIXED_DT,
  INPUT_CONSTANTS,
  PlayerInputBuffer,
  createRawPlayerInput,
} from '../core/index.ts';

describe('PlayerInputBuffer', () => {
  it('disambiguates Space <180ms release with movement into ROLL', () => {
    const buf = new PlayerInputBuffer();
    // Hold Space with forward input for 9 frames (150ms < 180ms)
    for (let i = 0; i < 9; i++) {
      const res = buf.update(createRawPlayerInput({ spaceHeld: true, moveForward: 1 }), FIXED_DT);
      expect(res.sprintIntent).toBe(false);
      expect(res.bufferedAction).toBeNull();
    }

    // Release Space while still holding forward -> enqueues ROLL
    const released = buf.update(createRawPlayerInput({ spaceHeld: false, moveForward: 1 }), FIXED_DT);
    expect(released.bufferedAction).toBe('roll');
    expect(buf.consume()).toBe('roll');
    expect(buf.peek()).toBeNull();
  });

  it('disambiguates Space <180ms release with neutral stick into BACKSTEP', () => {
    const buf = new PlayerInputBuffer();
    for (let i = 0; i < 6; i++) {
      const res = buf.update(createRawPlayerInput({ spaceHeld: true }), FIXED_DT);
      expect(res.sprintIntent).toBe(false);
    }

    const released = buf.update(createRawPlayerInput({ spaceHeld: false }), FIXED_DT);
    expect(released.bufferedAction).toBe('backstep');
    expect(buf.consume()).toBe('backstep');
  });

  it('disambiguates Space >=180ms hold with movement into SPRINT and suppresses roll on release', () => {
    const buf = new PlayerInputBuffer();
    // 10 frames = 166.7ms (< 180ms)
    for (let i = 0; i < 10; i++) {
      const res = buf.update(createRawPlayerInput({ spaceHeld: true, moveForward: 1 }), FIXED_DT);
      expect(res.sprintIntent).toBe(false);
    }

    // 11th frame = 183.3ms (>= 180ms) -> SPRINT engages
    const sprintTick = buf.update(
      createRawPlayerInput({ spaceHeld: true, moveForward: 1 }),
      FIXED_DT,
    );
    expect(sprintTick.sprintIntent).toBe(true);
    expect(sprintTick.bufferedAction).toBeNull();

    // Releasing Space after sprinting must NOT enqueue roll or backstep
    const afterRelease = buf.update(
      createRawPlayerInput({ spaceHeld: false, moveForward: 1 }),
      FIXED_DT,
    );
    expect(afterRelease.sprintIntent).toBe(false);
    expect(afterRelease.bufferedAction).toBeNull();
  });

  it('suppresses accidental backstep when Space is held >=180ms without movement and released', () => {
    const buf = new PlayerInputBuffer();
    buf.update(createRawPlayerInput({ spaceHeld: true }), 0.1);
    const heldAtThreshold = buf.update(createRawPlayerInput({ spaceHeld: true }), 0.08);
    expect(heldAtThreshold.sprintIntent).toBe(false);

    const released = buf.update(EMPTY_RAW_PLAYER_INPUT, FIXED_DT);
    expect(released.bufferedAction).toBeNull();
  });

  it('disambiguates F and Shift+LMB into R2 tap (<220ms), charge (>=220ms), partial release, and 700ms auto full release', () => {
    // Case 1: F tap (<220ms)
    const buf = new PlayerInputBuffer();
    buf.update(createRawPlayerInput({ r2KeyHeld: true }), 0.12);
    const fTap = buf.update(EMPTY_RAW_PLAYER_INPUT, FIXED_DT);
    expect(fTap.bufferedAction).toBe('r2_tap');
    expect(fTap.r2ReleaseEvent).toBe('tap');
    expect(buf.consume()).toBe('r2_tap');

    // Case 2: Shift+LMB tap (<220ms) does NOT emit R1
    buf.update(createRawPlayerInput({ shiftHeld: true, lmbHeld: true }), 0.1);
    const shiftLmbTap = buf.update(createRawPlayerInput({ shiftHeld: true, lmbHeld: false }), FIXED_DT);
    expect(shiftLmbTap.bufferedAction).toBe('r2_tap');
    expect(shiftLmbTap.r2ReleaseEvent).toBe('tap');
    buf.consume();

    // Case 3: Shift+LMB charge (>=220ms) keeps charging even if Shift is released before LMB,
    // and emits partial release with normalized charge ratio
    buf.update(createRawPlayerInput({ shiftHeld: true, lmbHeld: true }), 0.12);
    const enterCharge = buf.update(createRawPlayerInput({ shiftHeld: true, lmbHeld: true }), 0.1);
    expect(enterCharge.bufferedAction).toBe('r2_charge');
    expect(enterCharge.r2Charging).toBe(true);
    buf.consume();

    // Release Shift while continuing to hold LMB up to 0.46s (halfway between 0.22 and 0.70)
    const midCharge = buf.update(createRawPlayerInput({ shiftHeld: false, lmbHeld: true }), 0.24);
    expect(midCharge.r2Charging).toBe(true);
    expect(midCharge.r2ChargeRatio).toBeCloseTo(0.5, 4);

    const partialRel = buf.update(EMPTY_RAW_PLAYER_INPUT, FIXED_DT);
    expect(partialRel.r2ReleaseEvent).toBe('partial');
    expect(partialRel.r2ReleaseChargeRatio).toBeCloseTo(0.5, 4);

    // Case 4: F full charge auto-releases at >=700ms with no duplicate trigger on release
    buf.update(createRawPlayerInput({ r2KeyHeld: true }), 0.22);
    expect(buf.consume()).toBe('r2_charge');
    buf.update(createRawPlayerInput({ r2KeyHeld: true }), 0.4);
    const fullAuto = buf.update(createRawPlayerInput({ r2KeyHeld: true }), 0.08);
    expect(fullAuto.r2ReleaseEvent).toBe('full');
    expect(fullAuto.r2ReleaseChargeRatio).toBe(1);

    // Continuing to hold or releasing F afterward must not re-fire
    const stillHeld = buf.update(createRawPlayerInput({ r2KeyHeld: true }), FIXED_DT);
    expect(stillHeld.r2ReleaseEvent).toBe('none');
    const finalUp = buf.update(EMPTY_RAW_PLAYER_INPUT, FIXED_DT);
    expect(finalUp.r2ReleaseEvent).toBe('none');
    expect(finalUp.bufferedAction).toBeNull();
  });

  it('maps LMB (without Shift) to R1, RMB hold to GUARD, Alt hold to WALK, and R to ESTUS', () => {
    const buf = new PlayerInputBuffer();

    const r1 = buf.update(createRawPlayerInput({ lmbHeld: true, walkHeld: true }), FIXED_DT);
    expect(r1.bufferedAction).toBe('r1');
    expect(r1.walkHeld).toBe(true);
    expect(buf.consume()).toBe('r1');

    const estus = buf.update(createRawPlayerInput({ estusHeld: true }), FIXED_DT);
    expect(estus.bufferedAction).toBe('estus');
    expect(buf.consume()).toBe('estus');

    const guard = buf.update(createRawPlayerInput({ rmbHeld: true }), FIXED_DT);
    expect(guard.guardHeld).toBe(true);
    expect(guard.bufferedAction).toBe('guard');
    expect(buf.consume()).toBe('guard');
  });

  it('arbitrates same-tick conflicts by priority (roll > attack > estus > guard)', () => {
    expect(BUFFERED_ACTION_PRIORITY.roll).toBeGreaterThan(BUFFERED_ACTION_PRIORITY.r1);
    expect(BUFFERED_ACTION_PRIORITY.r1).toBeGreaterThan(BUFFERED_ACTION_PRIORITY.estus);
    expect(BUFFERED_ACTION_PRIORITY.estus).toBeGreaterThan(BUFFERED_ACTION_PRIORITY.guard);

    const buf = new PlayerInputBuffer();
    // Prime Space down for 1 tick so release triggers ROLL on the same tick as R1 + Estus + Guard
    buf.update(createRawPlayerInput({ spaceHeld: true, moveForward: 1 }), FIXED_DT);
    const allAtOnce = buf.update(
      createRawPlayerInput({
        spaceHeld: false,
        moveForward: 1,
        lmbHeld: true,
        estusHeld: true,
        rmbHeld: true,
      }),
      FIXED_DT,
    );
    expect(allAtOnce.bufferedAction).toBe('roll');
    buf.consume();

    // Attack beats Estus + Guard on the same tick
    buf.update(EMPTY_RAW_PLAYER_INPUT, FIXED_DT);
    const attackVsEstus = buf.update(
      createRawPlayerInput({ lmbHeld: true, estusHeld: true, rmbHeld: true }),
      FIXED_DT,
    );
    expect(attackVsEstus.bufferedAction).toBe('r1');
    buf.consume();

    // Estus beats Guard on the same tick
    buf.update(EMPTY_RAW_PLAYER_INPUT, FIXED_DT);
    const estusVsGuard = buf.update(
      createRawPlayerInput({ estusHeld: true, rmbHeld: true }),
      FIXED_DT,
    );
    expect(estusVsGuard.bufferedAction).toBe('estus');
  });

  it('enforces single-slot latest-wins across ticks and expires cleanly past 0.32s', () => {
    const buf = new PlayerInputBuffer();

    // Tick 1: enqueue R1
    buf.update(createRawPlayerInput({ lmbHeld: true }), FIXED_DT);
    expect(buf.peekKind()).toBe('r1');

    // Tick 2: newer lower-priority Estus overwrites earlier R1 (latest-wins across ticks)
    buf.update(createRawPlayerInput({ estusHeld: true }), FIXED_DT);
    expect(buf.peekKind()).toBe('estus');

    // Advance exactly 0.32s -> still valid (inclusive TTL)
    buf.update(EMPTY_RAW_PLAYER_INPUT, INPUT_CONSTANTS.actionBufferTtlSec);
    expect(buf.peekKind()).toBe('estus');

    // Advance 1ms past 0.32s -> expires cleanly
    buf.update(EMPTY_RAW_PLAYER_INPUT, 0.001);
    expect(buf.peekKind()).toBeNull();
    expect(buf.consume()).toBeNull();
  });
});
