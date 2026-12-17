import type { NativeWindowEvent } from './index.js';

const WHEEL_LINE_CSS_PIXELS = 40;
const PINCH_WHEEL_SCALE = 100;

/** Structural input port implemented by Blitz. Coordinates at this boundary are logical pixels. */
export interface NativeWindowUiInput {
  pointer(event: {
    phase: 'down' | 'up' | 'move';
    pointerId: number;
    pointerType: 'mouse';
    x: number;
    y: number;
  }): boolean;
  wheel(event: {
    x: number;
    y: number;
    deltaX: number;
    deltaY: number;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    metaKey?: boolean;
  }): boolean;
  key(event: {
    type: 'keydown' | 'keyup';
    key: string;
    code?: string;
    repeat?: boolean;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    metaKey?: boolean;
    nativeText: { text?: string };
  }): boolean;
  cancel(options?: { preserveFocus?: boolean }): void;
  composition(event: { kind: 'preedit' | 'commit' | 'cancel'; text?: string }): void;
}

function dispatchKeyInput(
  input: NativeWindowUiInput,
  event: NativeWindowEvent,
  type: 'keydown' | 'keyup',
): boolean {
  return input.key({
    type,
    key: event.key ?? event.code ?? '',
    code: event.code ?? '',
    repeat: event.repeat ?? false,
    shiftKey: event.shiftKey ?? false,
    ctrlKey: event.ctrlKey ?? false,
    altKey: event.altKey ?? false,
    metaKey: event.metaKey ?? false,
    nativeText: event.text === undefined ? {} : { text: event.text },
  });
}

function dispatchImeInput(
  input: NativeWindowUiInput,
  kind: 'preedit' | 'commit' | 'cancel',
  text: string | undefined,
): boolean {
  input.composition({ kind, ...(text === undefined ? {} : { text }) });
  return true;
}

function dispatchWheelOrPinchInput(
  input: NativeWindowUiInput,
  event: NativeWindowEvent,
  pixelRatio: number,
  x: number,
  y: number,
): boolean {
  const pinch = event.kind === 'pointer-pinch';
  const magnification = event.magnification ?? 0;
  if (pinch && (!Number.isFinite(magnification) || magnification <= -1 || magnification === 0)) {
    return false;
  }
  const deltaScale = event.wheelLines ? WHEEL_LINE_CSS_PIXELS : 1 / pixelRatio;
  return input.wheel({
    x,
    y,
    deltaX: pinch ? 0 : -(event.dx ?? 0) * deltaScale,
    // Follow browser pinch events: a Ctrl-modified wheel with logarithmic zoom.
    deltaY: pinch ? -Math.log1p(magnification) * PINCH_WHEEL_SCALE : -(event.dy ?? 0) * deltaScale,
    ...(event.shiftKey ? { shiftKey: true } : {}),
    ...(pinch || event.ctrlKey ? { ctrlKey: true } : {}),
    ...(event.altKey ? { altKey: true } : {}),
    ...(event.metaKey ? { metaKey: true } : {}),
  });
}

function dispatchPointerInput(
  input: NativeWindowUiInput,
  event: NativeWindowEvent,
  pixelRatio: number,
): boolean {
  if (event.x === undefined || event.y === undefined) return false;
  if (!Number.isFinite(pixelRatio) || pixelRatio <= 0) {
    throw new RangeError('Window input pixel ratio must be positive and finite');
  }
  const x = event.x / pixelRatio;
  const y = event.y / pixelRatio;
  if (event.kind === 'pointer-wheel' || event.kind === 'pointer-pinch') {
    return dispatchWheelOrPinchInput(input, event, pixelRatio, x, y);
  }
  if (event.kind !== 'pointer-move' && event.button !== 'left') return false;
  const phase =
    event.kind === 'pointer-move' ? 'move' : event.kind === 'pointer-down' ? 'down' : 'up';
  return input.pointer({ phase, pointerId: 1, pointerType: 'mouse', x, y });
}

/** Routes OS window events to a UI input port. Unhandled events remain available to the host. */
export function dispatchNativeWindowUiInput(
  input: NativeWindowUiInput,
  event: NativeWindowEvent,
  pixelRatio: number,
): boolean {
  switch (event.kind) {
    case 'focus':
      if (event.focused === false) input.cancel();
      return false;
    case 'pointer-leave':
      input.cancel({ preserveFocus: true });
      return false;
    case 'visibility':
      if (event.visible === false) input.cancel();
      return false;
    case 'key-down':
      return dispatchKeyInput(input, event, 'keydown');
    case 'key-up':
      return dispatchKeyInput(input, event, 'keyup');
    case 'ime-preedit':
      return dispatchImeInput(input, 'preedit', event.text);
    case 'ime-commit':
      return dispatchImeInput(input, 'commit', event.text);
    case 'ime-cancel':
      return dispatchImeInput(input, 'cancel', event.text);
    case 'pointer-down':
    case 'pointer-up':
    case 'pointer-move':
    case 'pointer-wheel':
    case 'pointer-pinch':
      return dispatchPointerInput(input, event, pixelRatio);
    default:
      return false;
  }
}

export interface NativeSurfacePointerEvent {
  readonly type: 'pointerdown' | 'pointerup' | 'pointermove';
  readonly pointerId: number;
  readonly pointerType: 'mouse';
  readonly isPrimary: boolean;
  readonly button: number;
  readonly buttons: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly movementX: number;
  readonly movementY: number;
}

function isPointerLockExitEvent(event: NativeWindowEvent): boolean {
  return (
    (event.kind === 'focus' && event.focused === false) ||
    (event.kind === 'visibility' && event.visible === false) ||
    event.kind === 'close-requested'
  );
}

function pointerButtonIndex(button: NativeWindowEvent['button']): number {
  if (button === 'left') return 0;
  if (button === 'middle') return 1;
  if (button === 'right') return 2;
  return -1;
}

function pointerButtonMask(button: number): number {
  if (button === 0) return 1;
  if (button === 1) return 4;
  return 2;
}

function isWindowPointerEvent(event: NativeWindowEvent): boolean {
  return (
    event.kind === 'pointer-move' || event.kind === 'pointer-down' || event.kind === 'pointer-up'
  );
}

/** Connects a host's DOM pointer surface to the native window's cursor capture. */
export function createNativeWindowPointerLock(options: {
  setCursorGrab(locked: boolean): boolean;
  lockChanged(): void;
  dispatch(event: NativeSurfacePointerEvent): void;
}) {
  let locked = false;
  let buttons = 0;
  let x = 0;
  let y = 0;
  const exit = () => {
    if (!locked) return;
    options.setCursorGrab(false);
    locked = false;
    options.lockChanged();
  };
  const emit = (type: NativeSurfacePointerEvent['type'], button: number, dx = 0, dy = 0) =>
    options.dispatch({
      type,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
      button,
      buttons,
      clientX: x,
      clientY: y,
      movementX: dx,
      movementY: dy,
    });
  const handleButton = (event: NativeWindowEvent, handled: boolean): boolean => {
    const button = pointerButtonIndex(event.button);
    if (button < 0) return handled;
    const mask = pointerButtonMask(button);
    if (event.kind === 'pointer-down') {
      if (handled) return true;
      buttons |= mask;
      emit('pointerdown', button);
    } else if (locked || (buttons & mask) !== 0) {
      buttons &= ~mask;
      emit('pointerup', button);
    }
    return true;
  };
  return {
    get locked() {
      return locked;
    },
    async request(): Promise<void> {
      if (locked) return;
      if (!options.setCursorGrab(true)) {
        throw new DOMException(
          'The native window could not lock the pointer.',
          'NotSupportedError',
        );
      }
      locked = true;
      options.lockChanged();
    },
    exit,
    route(ui: NativeWindowUiInput, event: NativeWindowEvent, pixelRatio: number): boolean {
      if (isPointerLockExitEvent(event)) {
        buttons = 0;
        exit();
      }
      if (event.kind === 'key-down' && event.code === 'Escape') exit();
      if (locked && event.kind === 'pointer-relative') {
        emit('pointermove', -1, event.dx ?? 0, event.dy ?? 0);
        return true;
      }
      if (!isWindowPointerEvent(event)) {
        return dispatchNativeWindowUiInput(ui, event, pixelRatio);
      }
      const handled = !locked && dispatchNativeWindowUiInput(ui, event, pixelRatio);
      if (!locked && event.x !== undefined && event.y !== undefined) {
        x = event.x / pixelRatio;
        y = event.y / pixelRatio;
      }
      if (event.kind === 'pointer-move') {
        if (!locked && buttons !== 0) emit('pointermove', -1);
        return locked || handled || buttons !== 0;
      }
      return handleButton(event, handled);
    },
  };
}
