import {
  createInputSnapshot,
  INPUT_SNAPSHOT_RESOURCE_KEY,
  type GamepadAxisIndex,
  type GamepadButtonIndex,
  type InputSnapshot,
} from '@forgeax/engine-input';
import type { World } from '@forgeax/engine-ecs';

export type GameInputBinding =
  | { readonly type: 'key'; readonly key: string }
  | { readonly type: 'gamepadButton'; readonly button: GamepadButtonIndex }
  | { readonly type: 'gamepadAxis'; readonly axis: GamepadAxisIndex; readonly sign: 1 | -1; readonly deadzone?: number };

export interface GameActionConfig {
  readonly action: string;
  readonly bindings: readonly GameInputBinding[];
}

/** Game-owned binding table replacing retired engine action-state derivation (D22). */
export const GAME_DEFAULT_INPUT_MAP: readonly GameActionConfig[] = [
  { action: 'moveForward', bindings: [{ type: 'key', key: 'w' }, { type: 'key', key: 'W' }, { type: 'gamepadAxis', axis: 1, sign: -1 }] },
  { action: 'moveBack', bindings: [{ type: 'key', key: 's' }, { type: 'key', key: 'S' }, { type: 'gamepadAxis', axis: 1, sign: 1 }] },
  { action: 'moveLeft', bindings: [{ type: 'key', key: 'a' }, { type: 'key', key: 'A' }, { type: 'gamepadAxis', axis: 0, sign: -1 }] },
  { action: 'moveRight', bindings: [{ type: 'key', key: 'd' }, { type: 'key', key: 'D' }, { type: 'gamepadAxis', axis: 0, sign: 1 }] },
  { action: 'jump', bindings: [{ type: 'key', key: ' ' }, { type: 'gamepadButton', button: 0 }] },
  { action: 'shoot', bindings: [{ type: 'key', key: 'f' }, { type: 'key', key: 'F' }, { type: 'gamepadButton', button: 7 }] },
  { action: 'charge', bindings: [{ type: 'key', key: 'c' }, { type: 'key', key: 'C' }, { type: 'gamepadButton', button: 6 }] },
  { action: 'meshUv', bindings: [{ type: 'key', key: 'g' }, { type: 'key', key: 'G' }, { type: 'gamepadButton', button: 3 }] },
  { action: 'jpegTexture', bindings: [{ type: 'key', key: 'l' }, { type: 'key', key: 'L' }] },
  { action: 'videoTexture', bindings: [{ type: 'key', key: 'm' }, { type: 'key', key: 'M' }] },
  { action: 'targetProfile', bindings: [{ type: 'key', key: 'p' }, { type: 'key', key: 'P' }] },
  { action: 'spriteAtlas', bindings: [{ type: 'key', key: 'n' }, { type: 'key', key: 'N' }] },
  { action: 'fontSource', bindings: [{ type: 'key', key: 'y' }, { type: 'key', key: 'Y' }] },
  { action: 'lightingMode', bindings: [{ type: 'key', key: 't' }, { type: 'key', key: 'T' }] },
  { action: 'freeUp', bindings: [{ type: 'key', key: 'e' }] },
  { action: 'freeDown', bindings: [{ type: 'key', key: 'q' }] },
  { action: 'freeRun', bindings: [{ type: 'key', key: 'Shift' }] },
  { action: 'reset', bindings: [{ type: 'key', key: 'r' }, { type: 'key', key: 'R' }, { type: 'gamepadButton', button: 1 }] },
  { action: 'arrowUp', bindings: [{ type: 'key', key: 'ArrowUp' }] },
  { action: 'arrowDown', bindings: [{ type: 'key', key: 'ArrowDown' }] },
  { action: 'arrowLeft', bindings: [{ type: 'key', key: 'ArrowLeft' }] },
  { action: 'arrowRight', bindings: [{ type: 'key', key: 'ArrowRight' }] },
];

const BINDINGS_BY_ACTION = new Map<string, readonly GameInputBinding[]>(
  GAME_DEFAULT_INPUT_MAP.map((entry) => [entry.action, entry.bindings]),
);

const DEFAULT_AXIS_DEADZONE = 0.2;

export function readGameActionValue(snap: InputSnapshot, action: string): number {
  const bindings = BINDINGS_BY_ACTION.get(action);
  if (bindings === undefined) return 0;
  let value = 0;
  const pad = snap.gamepad(0);
  for (const binding of bindings) {
    if (binding.type === 'key') {
      if (snap.keyboard.down(binding.key)) value = 1;
    } else if (binding.type === 'gamepadButton') {
      if (pad.connected && pad.button(binding.button)) value = Math.max(value, pad.buttonValue(binding.button) || 1);
    } else if (binding.type === 'gamepadAxis') {
      if (!pad.connected) continue;
      const raw = pad.axis(binding.axis) * binding.sign;
      const dz = binding.deadzone ?? DEFAULT_AXIS_DEADZONE;
      if (raw > dz) value = Math.max(value, Math.min(1, (raw - dz) / (1 - dz)));
    }
  }
  return value;
}

export function isGameActionPressed(snap: InputSnapshot, action: string): boolean {
  return readGameActionValue(snap, action) > 0;
}

export function isGameActionJustPressed(snap: InputSnapshot, action: string): boolean {
  const bindings = BINDINGS_BY_ACTION.get(action);
  if (bindings === undefined) return false;
  const pad = snap.gamepad(0);
  for (const binding of bindings) {
    if (binding.type === 'key' && snap.keyboard.justPressed(binding.key)) return true;
    if (binding.type === 'gamepadButton' && pad.connected && pad.justPressed(binding.button)) return true;
  }
  return false;
}

export function isGameActionJustReleased(snap: InputSnapshot, action: string): boolean {
  const bindings = BINDINGS_BY_ACTION.get(action);
  if (bindings === undefined) return false;
  const pad = snap.gamepad(0);
  for (const binding of bindings) {
    if (binding.type === 'key' && snap.keyboard.up(binding.key)) return true;
    if (binding.type === 'gamepadButton' && pad.connected && pad.justReleased(binding.button)) return true;
  }
  return false;
}

export function readGameMoveVector(snap: InputSnapshot): { readonly x: number; readonly y: number } {
  const rawX = readGameActionValue(snap, 'moveRight') - readGameActionValue(snap, 'moveLeft');
  const rawY = readGameActionValue(snap, 'moveForward') - readGameActionValue(snap, 'moveBack');
  const len = Math.hypot(rawX, rawY);
  if (len > 1) return { x: rawX / len, y: rawY / len };
  return { x: rawX, y: rawY };
}

/** Expose a frame-zero-safe snapshot reader for the game systems. */
export function installGameplayInputMap(world: World): () => InputSnapshot {
  const empty = createInputSnapshot();
  return () => world.hasResource(INPUT_SNAPSHOT_RESOURCE_KEY)
    ? world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY)
    : empty;
}
