import type { GamepadButtonIndex, GamepadFeedbackTarget, InputSnapshot } from '@forgeax/engine/input';
import type { GamepadGlyphStyle } from '../contracts/combat-contract.ts';

const LEFT_DEADZONE = 0.15;
const RIGHT_DEADZONE = 0.14;
const OUTER = 0.96;
const WALK_LIMIT = LEFT_DEADZONE + 0.44 * (OUTER - LEFT_DEADZONE);
export const GAMEPAD_SLOT_COUNT = 4;
/** Button bits shared with the fixed tick's press latch. */
export const PAD_ACTION = {
  rollSprint: 1 << 1, estus: 1 << 2, guard: 1 << 4, light: 1 << 5, heavy: 1 << 7, lock: 1 << 11,
} as const;
const DIGITAL_ACTIONS = PAD_ACTION.rollSprint | PAD_ACTION.estus | PAD_ACTION.guard | PAD_ACTION.light;
const COMBAT_BUTTONS = DIGITAL_ACTIONS | PAD_ACTION.heavy | PAD_ACTION.lock;

export function classifyGamepadBrand(id: string): GamepadGlyphStyle {
  // Some Xbox pads also call themselves "Wireless Controller".
  if (/xbox|xinput/i.test(id)) return 'xbox';
  return /dualsense|dualshock|playstation|sony|054c|wireless controller/i.test(id) ? 'playstation' : 'xbox';
}

type PadSnapshot = ReturnType<InputSnapshot['gamepad']>;

interface PadSelection {
  slot: number;
  pad: PadSnapshot | undefined;
  rank: number;
  pressed: number;
  edges: number;
  activity: number;
  lx: number;
  ly: number;
  rx: number;
  ry: number;
  rt: number;
  leftSq: number;
  rightSq: number;
}

/** A borrowed frame view. Sample once per update; copy individual values to retain them. */
export class GamepadInputAdapter {
  activeSlot = -1;
  connected = false;
  attachmentChanged = false;
  feedbackTarget: GamepadFeedbackTarget | undefined;
  dualRumble = false;
  hasAnyActivity = false;
  hasNewMappedActivity = false;
  anyButtonJustPressed = false;
  actionPresses = 0;
  moveRight = 0;
  moveForward = 0;
  walkIntent = false;
  stickYawRateRadPerSec = 0;
  stickPitchRateRadPerSec = 0;
  lockSwitchPulse: -1 | 0 | 1 = 0;
  lockTogglePulse = false;
  rollSprintHeld = false;
  lightAttackHeld = false;
  heavyAttackHeld = false;
  guardHeld = false;
  estusHeld = false;
  private switchArmed = true;
  private previousActivity = 0;
  private previousHeld = 0;
  // Borrowed selection scratch: keep the winning pad and its frame data without allocating.
  private readonly selection: PadSelection = {
    slot: -1, pad: undefined, rank: -1, pressed: 0, edges: 0, activity: 0,
    lx: 0, ly: 0, rx: 0, ry: 0, rt: 0, leftSq: 0, rightSq: 0,
  };

  reset(): void {
    this.activeSlot = -1;
    this.connected = this.dualRumble = false;
    this.attachmentChanged = false;
    this.feedbackTarget = undefined;
    this.hasAnyActivity = this.hasNewMappedActivity = this.anyButtonJustPressed = false;
    this.moveRight = this.moveForward = this.stickYawRateRadPerSec = this.stickPitchRateRadPerSec = 0;
    this.walkIntent = this.lockTogglePulse = false;
    this.rollSprintHeld = this.lightAttackHeld = this.heavyAttackHeld = this.guardHeld = this.estusHeld = false;
    this.lockSwitchPulse = 0;
    this.switchArmed = true;
    this.previousActivity = 0;
    this.previousHeld = this.actionPresses = 0;
  }

  sample(snap: InputSnapshot, locked: boolean): this {
    const selected = this.selectPad(snap);
    const { pad, slot, pressed, edges, lx, ly, rx, ry, rt, leftSq, rightSq, activity } = selected;
    selected.pad = undefined;
    if (!pad) {
      const wasConnected = this.connected;
      this.reset();
      this.attachmentChanged = wasConnected;
      return this;
    }

    const changed = this.bindPad(slot, pad);
    this.sampleButtons(pressed, edges, rt);

    const leftLen = Math.sqrt(leftSq);
    const moving = leftLen > LEFT_DEADZONE;
    const startedMoving = this.sampleMovement(lx, ly, leftLen, moving);
    const rightLen = Math.sqrt(rightSq);
    const looking = rightLen > RIGHT_DEADZONE;
    const startedLooking = this.sampleLook(rx, ry, rightLen, looking);
    this.sampleLockSwitch(rx, locked);

    const wasActive = this.hasAnyActivity;
    this.hasAnyActivity = ((pressed | edges) & COMBAT_BUTTONS) !== 0 || this.heavyAttackHeld || moving || looking;
    this.hasNewMappedActivity = this.actionPresses !== 0 || this.lockTogglePulse || startedMoving || startedLooking
      || (this.hasAnyActivity && (changed || !wasActive));
    this.previousActivity = activity;
    return this;
  }

  private selectPad(snap: InputSnapshot): PadSelection {
    const selected = this.selection;
    selected.pad = undefined;
    selected.rank = -1;
    selected.activity = 0;
    for (let i = 0; i < GAMEPAD_SLOT_COUNT; i++) {
      const pad = snap.gamepad(i);
      if (!pad.connected || !pad.standardMapping) continue;
      let pressed = 0;
      let edges = 0;
      for (let b = 0; b <= 16; b++) {
        if (pad.button(b as GamepadButtonIndex)) pressed |= 1 << b;
        if (pad.justPressed(b as GamepadButtonIndex)) edges |= 1 << b;
      }
      const x = pad.axis(0), y = -pad.axis(1), lookX = pad.axis(2), lookY = pad.axis(3);
      const moveSq = x * x + y * y, lookSq = lookX * lookX + lookY * lookY;
      const trigger = pad.buttonValue(7);
      const active = this.isPadActive(i, pressed, edges, moveSq, lookSq, trigger);
      if (active) selected.activity |= 1 << i;
      // Fresh input wins over a held stick. Ties keep the current pad, then the lowest slot.
      const rank = edges !== 0 ? 3 : active && !(this.previousActivity & (1 << i)) ? 2 : active ? 1 : 0;
      if (rank > selected.rank || (rank === selected.rank && i === this.activeSlot)) {
        selected.slot = i;
        selected.pad = pad;
        selected.rank = rank;
        selected.pressed = pressed;
        selected.edges = edges;
        selected.lx = x;
        selected.ly = y;
        selected.rx = lookX;
        selected.ry = lookY;
        selected.rt = trigger;
        selected.leftSq = moveSq;
        selected.rightSq = lookSq;
      }
    }
    return selected;
  }

  private isPadActive(
    slot: number,
    pressed: number,
    edges: number,
    moveSq: number,
    lookSq: number,
    trigger: number,
  ): boolean {
    return pressed !== 0 || edges !== 0 || moveSq > LEFT_DEADZONE * LEFT_DEADZONE
      || lookSq > RIGHT_DEADZONE * RIGHT_DEADZONE || trigger >= 0.35
      || (slot === this.activeSlot && this.heavyAttackHeld && trigger > 0.20);
  }

  private bindPad(slot: number, pad: PadSnapshot): boolean {
    const target = pad.feedbackTarget;
    const changed = slot !== this.activeSlot || target?.attachment !== this.feedbackTarget?.attachment
      || target?.generation !== this.feedbackTarget?.generation;
    if (changed) {
      this.heavyAttackHeld = false;
      this.switchArmed = true;
      this.previousHeld = 0;
    }
    this.attachmentChanged = changed;
    this.activeSlot = slot;
    this.connected = true;
    this.feedbackTarget = target;
    this.dualRumble = pad.dualRumble;
    return changed;
  }

  private sampleButtons(pressed: number, edges: number, triggerValue: number): void {
    this.lockTogglePulse = (edges & PAD_ACTION.lock) !== 0;
    this.rollSprintHeld = (pressed & PAD_ACTION.rollSprint) !== 0;
    this.lightAttackHeld = (pressed & PAD_ACTION.light) !== 0;
    this.guardHeld = (pressed & PAD_ACTION.guard) !== 0;
    this.estusHeld = (pressed & PAD_ACTION.estus) !== 0;
    const trigger = Math.max(triggerValue, pressed & PAD_ACTION.heavy ? 1 : 0);
    const triggerEdge = !this.heavyAttackHeld && trigger >= 0.35;
    this.heavyAttackHeld = this.heavyAttackHeld ? trigger > 0.20 : trigger >= 0.35;
    const held = (pressed & DIGITAL_ACTIONS) | (this.heavyAttackHeld ? PAD_ACTION.heavy : 0);
    this.actionPresses = (held & ~this.previousHeld) | (edges & DIGITAL_ACTIONS);
    this.previousHeld = held;
    this.anyButtonJustPressed = edges !== 0 || triggerEdge;
  }

  private sampleMovement(lx: number, ly: number, leftLen: number, moving: boolean): boolean {
    const startedMoving = moving && this.moveForward === 0 && this.moveRight === 0;
    this.moveRight = moving ? lx / leftLen : 0;
    this.moveForward = moving && ly !== 0 ? ly / leftLen : 0;
    // Only the gait uses rescaled magnitude; the FSM always receives the unit direction.
    this.walkIntent = moving && leftLen <= WALK_LIMIT;
    return startedMoving;
  }

  private sampleLook(rx: number, ry: number, rightLen: number, looking: boolean): boolean {
    const startedLooking = looking && this.stickYawRateRadPerSec === 0 && this.stickPitchRateRadPerSec === 0;
    if (looking) {
      const u = Math.min(1, (rightLen - RIGHT_DEADZONE) / (OUTER - RIGHT_DEADZONE));
      const gain = u * u / rightLen;
      this.stickYawRateRadPerSec = rx !== 0 ? -rx * gain * 3.0 : 0;
      this.stickPitchRateRadPerSec = ry * gain * 2.1;
    } else {
      this.stickYawRateRadPerSec = this.stickPitchRateRadPerSec = 0;
    }
    return startedLooking;
  }

  private sampleLockSwitch(rx: number, locked: boolean): void {
    this.lockSwitchPulse = 0;
    if (!locked || Math.abs(rx) <= 0.28) this.switchArmed = true;
    else if (this.switchArmed && Math.abs(rx) >= 0.65) {
      this.lockSwitchPulse = rx > 0 ? 1 : -1;
      this.switchArmed = false;
    }
  }
}
