import type { ActionBinding, ActionConfig, InputSnapshot } from '@forgeax/engine/input';
import type { PlayerInput } from '../shared/player-protocol.ts';

const STICK_DEADZONE = 0.18;
/** Gamepad look speed (same units as a mouse delta per second) and touch drag scale. */
const STICK_LOOK = 560, TOUCH_LOOK = 1000, TOUCH_LOOK_LIMIT = 250;

const keys = (...codes: string[]): ActionBinding[] => codes.map((code) => ({ type: 'code', code }));
/** One direction of a gamepad stick plus the matching side of the on-screen stick. */
const direction = (action: string, codes: string[], axis: 0 | 1, sign: 1 | -1): ActionConfig => ({
  action,
  deadzone: STICK_DEADZONE,
  bindings: [
    ...keys(...codes),
    { type: 'gamepadAxis', axis, sign },
    { type: 'virtualAxis', name: 'move', axis: axis === 0 ? 'x' : 'y', sign: axis === 0 ? sign : (-sign as 1 | -1) },
  ],
});
const look = (action: string, axis: 2 | 3, sign: 1 | -1): ActionConfig => ({
  action, deadzone: STICK_DEADZONE, bindings: [{ type: 'gamepadAxis', axis, sign }],
});

/**
 * Every control of the game, by device. `ui/player-controls.ts` writes the virtual
 * `move` stick, the `look` drag and the `jump`, `run` and `transform` buttons.
 */
export const PLAYER_ACTIONS: readonly ActionConfig[] = [
  direction('move-left', ['KeyA', 'ArrowLeft'], 0, -1),
  direction('move-right', ['KeyD', 'ArrowRight'], 0, 1),
  direction('move-forward', ['KeyW', 'ArrowUp'], 1, -1),
  direction('move-back', ['KeyS', 'ArrowDown'], 1, 1),
  look('look-left', 2, -1), look('look-right', 2, 1), look('look-up', 3, -1), look('look-down', 3, 1),
  { action: 'jump', bindings: [...keys('Space'), { type: 'gamepadButton', button: 0 }, { type: 'virtualButton', name: 'jump' }] },
  { action: 'transform', bindings: [...keys('KeyT'), { type: 'gamepadButton', button: 3 }, { type: 'virtualButton', name: 'transform' }] },
  { action: 'run', bindings: [...keys('ShiftLeft', 'ShiftRight'), { type: 'gamepadButton', button: 10 }, { type: 'virtualButton', name: 'run' }] },
];

const bounded = (value: number) => Math.max(-TOUCH_LOOK_LIMIT, Math.min(TOUCH_LOOK_LIMIT, value * TOUCH_LOOK));

/** Samples actions once per frame; jump and transform wait for their consumer. */
export function createPlayerInput() {
  let jumpPending = false, transformPending = false;
  return {
    sample(input: InputSnapshot, deltaSeconds: number): PlayerInput {
      jumpPending ||= input.action('jump').justPressed();
      transformPending ||= input.action('transform').justPressed();
      const move = input.getVector('move-left', 'move-right', 'move-back', 'move-forward');
      const stick = input.getVector('look-left', 'look-right', 'look-up', 'look-down');
      const drag = input.virtualAxis('look');
      const mouseLook = input.mouse.pointerLocked || input.mouse.button(2);
      return {
        horizontal: move.x,
        vertical: move.y,
        lookX: bounded(drag.x) + (mouseLook ? input.mouse.movementDelta.x : 0) + stick.x * deltaSeconds * STICK_LOOK,
        lookY: bounded(drag.y) + (mouseLook ? input.mouse.movementDelta.y : 0) + stick.y * deltaSeconds * STICK_LOOK,
        run: input.action('run').isPressed(),
      };
    },
    takeTransform(): boolean {
      const value = transformPending; transformPending = false; return value;
    },
    takeJump(): boolean {
      const jump = jumpPending; jumpPending = false; return jump;
    },
  };
}
