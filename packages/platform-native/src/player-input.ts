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

const ALL_FALSE_BUTTONS: readonly [boolean, boolean, boolean] = Object.freeze([
  false,
  false,
  false,
]);
const EMPTY_GAMEPADS: readonly GamepadSlotSample[] = Object.freeze([]);
const CAPS_WITH_GAMEPAD = Object.freeze({ gamepad: true, pointer: false });
const CAPS_WITHOUT_GAMEPAD = Object.freeze({ gamepad: false, pointer: false });
const UI_NAV_CODES = new Set([
  'Tab',
  'Enter',
  'Escape',
  'Space',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
]);

function hasHeldLogicalKey(
  codes: ReadonlyMap<string, string | undefined>,
  target: string,
): boolean {
  for (const value of codes.values()) {
    if (value === target) return true;
  }
  return false;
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
  let pressed: Set<string> | undefined;
  let released: Set<string> | undefined;
  let pressedKeys: Set<string> | undefined;
  let releasedKeys: Set<string> | undefined;
  let btn0 = false;
  let btn1 = false;
  let btn2 = false;
  let pressedBtn0 = false;
  let pressedBtn1 = false;
  let pressedBtn2 = false;
  let releasedBtn0 = false;
  let releasedBtn1 = false;
  let releasedBtn2 = false;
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
  const capabilities = devices.gamepads !== undefined ? CAPS_WITH_GAMEPAD : CAPS_WITHOUT_GAMEPAD;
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
    pressed = undefined;
    released = undefined;
    pressedKeys = undefined;
    releasedKeys = undefined;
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
    if (previousGamepads.size > 0) previousGamepads.clear();
    gamepadBaseline = true;
    btn0 = btn1 = btn2 = false;
    pressedBtn0 = pressedBtn1 = pressedBtn2 = false;
    releasedBtn0 = releasedBtn1 = releasedBtn2 = false;
    pointer = undefined;
    movementX = movementY = 0;
    focusReset = true;
    ui.cancel();
    refreshImeArea();
  };
  const setButtonDown = (slot: 0 | 1 | 2): void => {
    if (slot === 0) {
      if (!btn0) pressedBtn0 = true;
      btn0 = true;
      if (lockAllowed) changeLock(true);
    } else if (slot === 1) {
      if (!btn1) pressedBtn1 = true;
      btn1 = true;
    } else {
      if (!btn2) pressedBtn2 = true;
      btn2 = true;
    }
  };
  const setButtonUp = (slot: 0 | 1 | 2): void => {
    if (slot === 0 && btn0) {
      btn0 = false;
      releasedBtn0 = true;
    } else if (slot === 1 && btn1) {
      btn1 = false;
      releasedBtn1 = true;
    } else if (slot === 2 && btn2) {
      btn2 = false;
      releasedBtn2 = true;
    }
  };
  const acceptButton = (
    event: Extract<NativeWindowInputEvent, { readonly kind: 'pointer-down' | 'pointer-up' }>,
    consumed: boolean,
  ): void => {
    const slot: 0 | 1 | 2 = event.button === 'left' ? 0 : event.button === 'middle' ? 1 : 2;
    if (event.kind === 'pointer-down') {
      if (!consumed) setButtonDown(slot);
    } else {
      setButtonUp(slot);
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
    released ??= new Set();
    released.add(code);
    if (held !== undefined && !hasHeldLogicalKey(codes, held)) {
      releasedKeys ??= new Set();
      releasedKeys.add(held);
    }
  };
  const recordKeyDown = (code: string, key: string | undefined) => {
    if (codes.has(code)) return;
    pressed ??= new Set();
    pressed.add(code);
    const logical = key === 'Unidentified' ? undefined : key;
    if (logical !== undefined && !hasHeldLogicalKey(codes, logical)) {
      pressedKeys ??= new Set();
      pressedKeys.add(logical);
    }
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
      (handled && UI_NAV_CODES.has(code))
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
    if (btn0) releasedBtn0 = true;
    if (btn1) releasedBtn1 = true;
    if (btn2) releasedBtn2 = true;
    btn0 = btn1 = btn2 = false;
    ui.cancel({ preserveFocus: true });
  };
  const sampleGamepads = (): readonly GamepadSlotSample[] => {
    if (devices.gamepads === undefined) return EMPTY_GAMEPADS;
    if (!allowed || !focused || imeGeneration !== undefined) {
      if (previousGamepads.size > 0) previousGamepads.clear();
      gamepadBaseline = true;
      return EMPTY_GAMEPADS;
    }
    const current = devices.gamepads() ?? [];
    if (current.length === 0 && previousGamepads.size === 0) {
      gamepadBaseline = false;
      return EMPTY_GAMEPADS;
    }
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
      const downKeys = new Set<string>();
      const downCodes = new Set<string>();
      for (const [code, key] of codes) {
        downCodes.add(code);
        if (key !== undefined) downKeys.add(key);
      }
      const out: {
        downKeys: ReadonlySet<string>;
        upKeys: ReadonlySet<string>;
        pressedKeys: ReadonlySet<string>;
        downCodes: ReadonlySet<string>;
        pressedCodes: ReadonlySet<string>;
        upCodes: ReadonlySet<string>;
        buttons: readonly boolean[];
        pressedButtons: readonly boolean[];
        releasedButtons: readonly boolean[];
        movementX: number;
        movementY: number;
        mouseX?: number;
        mouseY?: number;
        wheelDelta: number;
        focused: boolean;
        focusReset: boolean;
        pointerLocked: boolean;
        gamepads: readonly GamepadSlotSample[];
        capabilities: typeof capabilities;
      } = {
        downKeys,
        upKeys: releasedKeys ?? new Set<string>(),
        pressedKeys: pressedKeys ?? new Set<string>(),
        downCodes,
        pressedCodes: pressed ?? new Set<string>(),
        upCodes: released ?? new Set<string>(),
        buttons: btn0 || btn1 || btn2 ? [btn0, btn1, btn2] : ALL_FALSE_BUTTONS,
        pressedButtons:
          pressedBtn0 || pressedBtn1 || pressedBtn2
            ? [pressedBtn0, pressedBtn1, pressedBtn2]
            : ALL_FALSE_BUTTONS,
        releasedButtons:
          releasedBtn0 || releasedBtn1 || releasedBtn2
            ? [releasedBtn0, releasedBtn1, releasedBtn2]
            : ALL_FALSE_BUTTONS,
        movementX,
        movementY,
        wheelDelta,
        focused: allowed && focused,
        focusReset,
        pointerLocked,
        gamepads: sampleGamepads(),
        capabilities,
      };
      if (pointer !== undefined) {
        out.mouseX = pointer.x;
        out.mouseY = pointer.y;
      }
      pressed = undefined;
      released = undefined;
      pressedKeys = undefined;
      releasedKeys = undefined;
      pressedBtn0 = pressedBtn1 = pressedBtn2 = false;
      releasedBtn0 = releasedBtn1 = releasedBtn2 = false;
      movementX = movementY = 0;
      wheelDelta = 0;
      focusReset = false;
      return out as InputBackendSample;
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
