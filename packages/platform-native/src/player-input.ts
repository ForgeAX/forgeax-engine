// Player input: the same behaviour as the Node desktop route's adapter, which is
// deleted with that route. Events arrive decoded from the host's event batch or mobile bridge.
import {
  diffGamepadFrame,
  type GamepadSlotSample,
  type InputBackend,
  type InputBackendSample,
} from '@forgeax/engine-input';
import type { BlitzDesktopInput } from '@forgeax/engine-ui-blitz';

/** One decoded window or touch event, with pointer coordinates in physical drawing-buffer pixels. */
export type NativeWindowInputEvent =
  | { readonly kind: 'redraw' | 'display' | 'close-requested' | 'surface-lost' | 'pointer-leave' }
  | { readonly kind: 'visibility'; readonly visible: boolean }
  | { readonly kind: 'focus'; readonly focused: boolean }
  | {
      readonly kind: 'key-down' | 'key-up';
      readonly code?: string;
      readonly key?: string;
      readonly text?: string;
      readonly repeat: boolean;
      readonly shiftKey?: boolean;
      readonly ctrlKey?: boolean;
      readonly altKey?: boolean;
      readonly metaKey?: boolean;
    }
  | {
      readonly kind: 'ime-preedit' | 'ime-commit';
      readonly text: string;
      readonly generation: number;
    }
  | { readonly kind: 'ime-cancel'; readonly generation: number }
  | { readonly kind: 'pointer-relative'; readonly dx: number; readonly dy: number }
  | {
      readonly kind: 'pointer-wheel';
      readonly x: number;
      readonly y: number;
      readonly dx: number;
      readonly dy: number;
    }
  | { readonly kind: 'pointer-move'; readonly x: number; readonly y: number }
  | {
      readonly kind: 'pointer-down' | 'pointer-up';
      readonly x: number;
      readonly y: number;
      readonly button: 'left' | 'right' | 'middle';
    }
  | {
      readonly kind: 'touch';
      readonly phase: 'down' | 'move' | 'up' | 'cancel';
      readonly pointerId: number;
      readonly x: number;
      readonly y: number;
    };

export interface NativeUiPointer {
  pointer(event: {
    readonly phase: 'down' | 'move' | 'up' | 'cancel';
    readonly pointerId: number;
    readonly x: number;
    readonly y: number;
    readonly pointerType: 'mouse' | 'touch' | 'pen';
  }): boolean;
  wheel?(event: { x: number; y: number; deltaX: number; deltaY: number }): boolean;
  cancel(options?: { readonly preserveFocus?: boolean }): void;
}

export type NativeUi = NativeUiPointer &
  Partial<Pick<BlitzDesktopInput, 'key' | 'composition' | 'focusedTextArea' | 'subscribeFocus'>>;

export interface NativeInputDevices {
  readonly touchCapable?: boolean;
  setImeArea?(area: readonly [number, number, number, number] | null): number;
  gamepads?():
    | readonly {
        readonly index: number;
        readonly buttons: readonly number[];
        readonly axes: readonly number[];
      }[]
    | null;
}

/**
 * Input backend fed by window events. UI gets first refusal on pointer, touch, wheel and
 * key events; pointer lock, IME generations and gamepad edges are tracked here.
 */
export function createNativeInput(
  ui: NativeUi,
  setCursorGrab: (locked: boolean) => boolean = () => false,
  devices: NativeInputDevices = {},
): InputBackend & {
  accept(event: NativeWindowInputEvent, pixelRatio: number): void;
  refreshImeArea(): void;
  readonly controlMode: {
    read(): 'pointer' | 'pointer-locked' | 'touch';
    subscribe(listener: () => void): () => void;
  };
} {
  let allowed = false;
  let focused = true;
  let focusReset = false;
  const codes = new Map<string, string | undefined>();
  let pressed = new Set<string>();
  let released = new Set<string>();
  let pressedKeys = new Set<string>();
  let releasedKeys = new Set<string>();
  let buttons: [boolean, boolean, boolean] = [false, false, false];
  let pressedButtons: [boolean, boolean, boolean] = [false, false, false];
  let releasedButtons: [boolean, boolean, boolean] = [false, false, false];
  let pointer: { x: number; y: number } | undefined;
  let movementX = 0;
  let movementY = 0;
  let wheelDelta = 0;
  let lockAllowed = false;
  let pointerLocked = false;
  let touchMode = Boolean(devices.touchCapable);
  let imeGeneration: number | undefined;
  let previousGamepads = new Map<number, GamepadSlotSample>();
  let gamepadBaseline = true;
  const modeListeners = new Set<() => void>();
  const notifyControlMode = () => {
    for (const listener of modeListeners) listener();
  };
  const setTouchMode = (next: boolean) => {
    if (touchMode === next) return;
    touchMode = next;
    notifyControlMode();
  };
  const changeLock = (locked: boolean) => {
    if (pointerLocked === locked) return;
    const applied = setCursorGrab(locked);
    if (applied === pointerLocked) return;
    pointerLocked = applied;
    pointer = undefined;
    movementX = movementY = 0;
    notifyControlMode();
  };
  const refreshImeArea = () => {
    const area = focused ? (ui.focusedTextArea?.() ?? null) : null;
    if (area !== null && area[2] > 0 && area[3] > 0) {
      changeLock(false);
      imeGeneration = devices.setImeArea?.(area);
    } else if (imeGeneration !== undefined) {
      devices.setImeArea?.(null);
      imeGeneration = undefined;
    }
  };
  const clearKeys = () => {
    codes.clear();
    pressed.clear();
    released.clear();
    pressedKeys.clear();
    releasedKeys.clear();
  };
  const stopFocus = ui.subscribeFocus?.(() => {
    if (imeGeneration !== undefined) {
      devices.setImeArea?.(null);
      imeGeneration = undefined;
    }
    refreshImeArea();
    if (imeGeneration !== undefined) {
      clearKeys();
      focusReset = true;
    }
  });
  const clear = () => {
    changeLock(false);
    wheelDelta = 0;
    clearKeys();
    previousGamepads.clear();
    gamepadBaseline = true;
    buttons = [false, false, false];
    pressedButtons = [false, false, false];
    releasedButtons = [false, false, false];
    pointer = undefined;
    movementX = movementY = 0;
    focusReset = true;
    ui.cancel();
    refreshImeArea();
  };
  const acceptButton = (
    event: Extract<NativeWindowInputEvent, { readonly kind: 'pointer-down' | 'pointer-up' }>,
    consumed: boolean,
  ): void => {
    const slot = event.button === 'left' ? 0 : event.button === 'middle' ? 1 : 2;
    if (event.kind === 'pointer-down') {
      if (consumed) return;
      pressedButtons[slot] = !buttons[slot];
      buttons[slot] = true;
      if (slot === 0 && lockAllowed) changeLock(true);
    } else if (buttons[slot]) {
      buttons[slot] = false;
      releasedButtons[slot] = true;
    }
  };
  const acceptPointer = (
    event: Extract<
      NativeWindowInputEvent,
      { readonly kind: 'pointer-move' | 'pointer-down' | 'pointer-up' }
    >,
    pixelRatio: number,
  ): void => {
    setTouchMode(false);
    const ratio = pixelRatio > 0 ? pixelRatio : 1;
    const { x, y } = event;
    const consumed =
      !pointerLocked &&
      (event.kind === 'pointer-move' || event.button === 'left') &&
      ui.pointer({
        phase:
          event.kind === 'pointer-move' ? 'move' : event.kind === 'pointer-down' ? 'down' : 'up',
        pointerId: 1,
        x: x / ratio,
        y: y / ratio,
        pointerType: 'mouse',
      });
    if (!allowed) return;
    if (event.kind !== 'pointer-move') acceptButton(event, consumed);
    else if (!pointerLocked && !consumed && pointer !== undefined) {
      movementX += x - pointer.x;
      movementY += y - pointer.y;
    }
    if (!pointerLocked) pointer = { x, y };
  };
  const acceptTouch = (
    event: Extract<NativeWindowInputEvent, { readonly kind: 'touch' }>,
    pixelRatio: number,
  ): void => {
    if (pointerLocked) changeLock(false);
    setTouchMode(true);
    const ratio = pixelRatio > 0 ? pixelRatio : 1;
    ui.pointer({
      phase: event.phase,
      pointerId: event.pointerId,
      x: event.x / ratio,
      y: event.y / ratio,
      pointerType: 'touch',
    });
  };
  const releaseKey = (code: string) => {
    const held = codes.get(code);
    if (!codes.delete(code)) return;
    released.add(code);
    if (held !== undefined && !Array.from(codes.values()).includes(held)) releasedKeys.add(held);
  };
  const recordKeyDown = (code: string, key: string | undefined) => {
    if (codes.has(code)) return;
    pressed.add(code);
    const logical = key === 'Unidentified' ? undefined : key;
    if (logical !== undefined && !Array.from(codes.values()).includes(logical))
      pressedKeys.add(logical);
    codes.set(code, logical);
  };
  const acceptKey = (
    event: Extract<NativeWindowInputEvent, { readonly kind: 'key-down' | 'key-up' }>,
  ) => {
    const { kind, key, text, ...keys } = event;
    const { code } = keys;
    const up = kind === 'key-up';
    if (up && code !== undefined) releaseKey(code);
    if (!up && code === 'Escape' && pointerLocked) {
      changeLock(false);
      return;
    }
    const editing = imeGeneration !== undefined;
    const handled =
      !pointerLocked &&
      key !== undefined &&
      ui.key?.({
        type: up ? 'keyup' : 'keydown',
        ...keys,
        key,
        nativeText: text === undefined ? {} : { text },
      });
    if (
      !allowed ||
      up ||
      code === undefined ||
      editing ||
      imeGeneration !== undefined ||
      (handled &&
        [
          'Tab',
          'Enter',
          'Escape',
          'Space',
          'ArrowLeft',
          'ArrowRight',
          'ArrowUp',
          'ArrowDown',
        ].includes(code))
    )
      return;
    recordKeyDown(code, key);
  };
  const acceptWheel = (
    event: Extract<NativeWindowInputEvent, { readonly kind: 'pointer-wheel' }>,
    ratio: number,
  ) => {
    const scale = ratio > 0 ? ratio : 1;
    const consumed =
      !pointerLocked &&
      ui.wheel?.({
        x: event.x / scale,
        y: event.y / scale,
        deltaX: event.dx / scale,
        deltaY: event.dy / scale,
      });
    if (allowed && !consumed) wheelDelta += Math.sign(event.dy);
  };
  const acceptIme = (
    event: Extract<NativeWindowInputEvent, { kind: 'ime-preedit' | 'ime-commit' | 'ime-cancel' }>,
  ) => {
    if (imeGeneration !== event.generation) return;
    if (event.kind === 'ime-cancel') {
      ui.composition?.({ kind: 'cancel' });
      return;
    }
    ui.composition?.({
      kind: event.kind === 'ime-preedit' ? 'preedit' : 'commit',
      text: event.text,
    });
  };
  const leavePointer = () => {
    if (pointerLocked) return;
    pointer = undefined;
    for (const slot of [0, 1, 2] as const) {
      if (buttons[slot]) releasedButtons[slot] = true;
      buttons[slot] = false;
    }
    ui.cancel({ preserveFocus: true });
  };
  const sampleGamepads = () => {
    if (!allowed || !focused || imeGeneration !== undefined) {
      previousGamepads.clear();
      gamepadBaseline = true;
      return [];
    }
    const current = devices.gamepads?.() ?? [];
    let slots = diffGamepadFrame(
      previousGamepads,
      current.map(({ index, buttons, axes }) => ({
        index,
        id: '',
        mapping: 'standard',
        connected: true,
        buttons: buttons.map((value) => ({ value, pressed: value >= 0.5 })),
        axes,
      })),
    );
    if (gamepadBaseline)
      slots = slots.map((slot) => ({
        ...slot,
        justPressed: new Set<number>(),
        justReleased: new Set<number>(),
      }));
    // Snapshot consumers may own the sets returned from this frame.
    previousGamepads = new Map(
      slots.map((slot) => [slot.index, { ...slot, pressed: new Set(slot.pressed) }]),
    );
    gamepadBaseline = false;
    return slots;
  };
  refreshImeArea();
  return {
    controlMode: {
      read: () => (pointerLocked ? 'pointer-locked' : touchMode ? 'touch' : 'pointer'),
      subscribe(listener) {
        modeListeners.add(listener);
        return () => modeListeners.delete(listener);
      },
    },
    accept(event, pixelRatio) {
      if (event.kind === 'focus') {
        focused = event.focused;
        if (!focused) clear();
      }
      if (!focused) return;
      switch (event.kind) {
        case 'key-down':
        case 'key-up':
          acceptKey(event);
          break;
        case 'ime-preedit':
        case 'ime-commit':
        case 'ime-cancel':
          acceptIme(event);
          break;
        case 'pointer-move':
        case 'pointer-down':
        case 'pointer-up':
          acceptPointer(event, pixelRatio);
          break;
        case 'touch':
          acceptTouch(event, pixelRatio);
          break;
        case 'pointer-relative':
          if (allowed && pointerLocked) {
            movementX += event.dx;
            movementY += event.dy;
          }
          break;
        case 'pointer-wheel':
          acceptWheel(event, pixelRatio);
          break;
        case 'pointer-leave':
          leavePointer();
          break;
      }
    },
    sample() {
      const sample: InputBackendSample = {
        downKeys: new Set([...codes.values()].filter((key) => key !== undefined)),
        upKeys: releasedKeys,
        pressedKeys,
        downCodes: new Set(codes.keys()),
        pressedCodes: pressed,
        upCodes: released,
        buttons: [...buttons],
        pressedButtons,
        releasedButtons,
        movementX,
        movementY,
        ...(pointer === undefined ? {} : { mouseX: pointer.x, mouseY: pointer.y }),
        wheelDelta,
        focused: allowed && focused,
        focusReset,
        pointerLocked,
        gamepads: sampleGamepads(),
        capabilities: { gamepad: devices.gamepads !== undefined, pointer: false },
      };
      pressed = new Set();
      released = new Set();
      pressedKeys = new Set();
      releasedKeys = new Set();
      pressedButtons = [false, false, false];
      releasedButtons = [false, false, false];
      movementX = movementY = 0;
      wheelDelta = 0;
      focusReset = false;
      return sample;
    },
    setInputAllowed(value) {
      if (allowed && !value) clear();
      allowed = value;
    },
    setPointerLockAllowed(value) {
      lockAllowed = value;
      if (!value) changeLock(false);
    },
    clear,
    refreshImeArea,
    detach() {
      allowed = false;
      clear();
      stopFocus?.();
      modeListeners.clear();
    },
  };
}
