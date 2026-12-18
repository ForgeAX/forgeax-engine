import type { InputSnapshot } from '@forgeax/engine/input';
import type { PlayerHudCommand, PlayerInput } from '../shared/player-protocol.ts';

const STICK_DEADZONE = 0.18;
/** Gamepad look speed (same units as a mouse delta per second) and touch drag scale. */
const STICK_LOOK = 560, TOUCH_LOOK = 1000, TOUCH_LOOK_LIMIT = 250;

function deadzone(value: number): number {
  const abs = Math.abs(value);
  if (abs <= STICK_DEADZONE) return 0;
  return Math.sign(value) * ((abs - STICK_DEADZONE) / (1 - STICK_DEADZONE));
}

function clampAxis(value: number): number {
  return Math.max(-1, Math.min(1, value));
}

const bounded = (value: number) => Math.max(-TOUCH_LOOK_LIMIT, Math.min(TOUCH_LOOK_LIMIT, value * TOUCH_LOOK));

/** Samples raw device input and game-owned touch commands once per frame. */
export function createPlayerInput() {
  let jumpPending = false;
  let transformPending = false;
  let touchMoveX = 0;
  let touchMoveY = 0;
  let touchLookX = 0;
  let touchLookY = 0;
  let touchRun = false;

  return {
    applyTouchCommand(command: PlayerHudCommand): void {
      if (command.kind === 'touch-reset') {
        touchMoveX = 0;
        touchMoveY = 0;
        touchLookX = 0;
        touchLookY = 0;
        touchRun = false;
        return;
      }
      if (command.kind === 'touch-axis') {
        if (command.name === 'move') {
          touchMoveX = command.x;
          touchMoveY = command.y;
        } else if (command.delta) {
          touchLookX += command.x;
          touchLookY += command.y;
        } else {
          touchLookX = command.x;
          touchLookY = command.y;
        }
        return;
      }
      if (command.kind === 'touch-button') {
        if (command.name === 'run') touchRun = command.pressed;
        else if (command.name === 'jump' && command.pressed) jumpPending = true;
        else if (command.name === 'transform' && command.pressed) transformPending = true;
      }
    },
    sample(input: InputSnapshot, deltaSeconds: number): PlayerInput {
      const kb = input.keyboard;
      const pad = input.gamepad(0);
      jumpPending ||= kb.justPressedCode('Space') || (pad.connected && pad.justPressed(0));
      transformPending ||= kb.justPressedCode('KeyT') || (pad.connected && pad.justPressed(3));

      const keyX =
        (kb.downCode('KeyD') || kb.downCode('ArrowRight') ? 1 : 0) -
        (kb.downCode('KeyA') || kb.downCode('ArrowLeft') ? 1 : 0);
      const keyY =
        (kb.downCode('KeyW') || kb.downCode('ArrowUp') ? 1 : 0) -
        (kb.downCode('KeyS') || kb.downCode('ArrowDown') ? 1 : 0);
      const padMoveX = pad.connected ? deadzone(pad.axis(0)) : 0;
      const padMoveY = pad.connected ? -deadzone(pad.axis(1)) : 0;
      const horizontal = clampAxis(keyX + padMoveX + touchMoveX);
      const vertical = clampAxis(keyY + padMoveY + touchMoveY);

      const stickX = pad.connected ? deadzone(pad.axis(2)) : 0;
      const stickY = pad.connected ? deadzone(pad.axis(3)) : 0;
      const dragX = touchLookX;
      const dragY = touchLookY;
      touchLookX = 0;
      touchLookY = 0;

      const mouseLook = input.mouse.pointerLocked || input.mouse.button(2);
      const run =
        kb.downCode('ShiftLeft') ||
        kb.downCode('ShiftRight') ||
        (pad.connected && pad.button(10)) ||
        touchRun;

      return {
        horizontal,
        vertical,
        lookX: bounded(dragX) + (mouseLook ? input.mouse.movementDelta.x : 0) + stickX * deltaSeconds * STICK_LOOK,
        lookY: bounded(dragY) + (mouseLook ? input.mouse.movementDelta.y : 0) + stickY * deltaSeconds * STICK_LOOK,
        run,
      };
    },
    takeTransform(): boolean {
      const value = transformPending;
      transformPending = false;
      return value;
    },
    takeJump(): boolean {
      const jump = jumpPending;
      jumpPending = false;
      return jump;
    },
  };
}
