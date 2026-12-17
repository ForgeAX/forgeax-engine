import { snapshotFromSample, type GamepadSlotSample, type InputBackendSample } from '@forgeax/engine/input';

export function padSlot(index = 0, options: {
  axes?: GamepadSlotSample['axes'];
  held?: readonly number[];
  edges?: readonly number[];
  rt?: number;
  standard?: boolean;
  generation?: number;
} = {}): GamepadSlotSample {
  return {
    index, standardMapping: options.standard ?? true, axes: options.axes ?? [0, 0, 0, 0],
    pressed: new Set(options.held), justPressed: new Set(options.edges), justReleased: new Set(),
    buttonValues: new Map([[7, options.rt ?? 0]]),
    feedbackTarget: { attachment: 1, index, generation: options.generation ?? 1 }, dualRumble: true,
  };
}

export function inputFrame(gamepads: GamepadSlotSample[] = [], overrides: Partial<InputBackendSample> = {}) {
  return snapshotFromSample({
    downKeys: new Set(), upKeys: new Set(), buttons: [false, false, false],
    movementX: 0, movementY: 0, wheelDelta: 0, focused: true, pointerLocked: false,
    gamepads, ...overrides,
  });
}
