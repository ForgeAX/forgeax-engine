import type { InputBackend, PointerPhaseEvent, PointerSample } from '@forgeax/engine-input';
import {
  type Platform,
  type PlatformError,
  type PlatformRelease,
  platformError,
  releasePlatformResources,
} from '@forgeax/engine-platform';
import { ok, type Result } from '@forgeax/engine-types';
import type { BlitzUiInput } from '@forgeax/engine-ui-blitz';

export interface WechatKeyboardEvent {
  readonly value: string;
}

export interface WechatKeyboardSource {
  showKeyboard(options: {
    readonly defaultValue: string;
    readonly maxLength: number;
    readonly multiple: boolean;
    readonly keyboardType: 'text' | 'number';
    readonly confirmHold: boolean;
    readonly confirmType: 'done';
    readonly fail: (cause: unknown) => void;
  }): void;
  hideKeyboard(options: { readonly fail: (cause: unknown) => void }): void;
  onKeyboardInput(listener: (event: WechatKeyboardEvent) => void): void;
  offKeyboardInput(listener: (event: WechatKeyboardEvent) => void): void;
  onKeyboardConfirm(listener: (event: WechatKeyboardEvent) => void): void;
  offKeyboardConfirm(listener: (event: WechatKeyboardEvent) => void): void;
  onKeyboardComplete(listener: (event: WechatKeyboardEvent) => void): void;
  offKeyboardComplete(listener: (event: WechatKeyboardEvent) => void): void;
}

export function attachWechatKeyboard(
  ui: BlitzUiInput,
  source: WechatKeyboardSource,
  reportError: (error: PlatformError) => void,
): PlatformRelease {
  for (const name of [
    'showKeyboard',
    'hideKeyboard',
    'onKeyboardInput',
    'offKeyboardInput',
    'onKeyboardConfirm',
    'offKeyboardConfirm',
    'onKeyboardComplete',
    'offKeyboardComplete',
  ] as const) {
    if (typeof source[name] !== 'function')
      throw platformError('platform-unavailable', { operation: `wx.${name}` }).error;
  }
  let disposed = false;
  let generation = 0;
  let releaseSession: PlatformRelease | undefined;
  const fail = (operation: string, cause: unknown) =>
    reportError(platformError('platform-operation-failed', { operation, cause }).error);
  const close = (hide: boolean) => {
    generation++;
    const release = releaseSession;
    releaseSession = undefined;
    if (!release) return;
    releasePlatformResources([
      release,
      () => {
        if (!hide) return;
        try {
          source.hideKeyboard({ fail: (cause) => fail('wx.hideKeyboard', cause) });
        } catch (cause) {
          fail('wx.hideKeyboard', cause);
        }
      },
    ]);
  };
  const synchronize = () => {
    if (disposed) return;
    close(true);
    const editor = ui.focusedText();
    if (!editor) return;
    const current = ++generation;
    const valid = () => !disposed && current === generation;
    let accepted = editor.value;
    const update = (event: WechatKeyboardEvent) => {
      if (!valid()) return;
      if (typeof event.value !== 'string') {
        fail('wx.keyboard', new TypeError('Keyboard value must be a string'));
        return;
      }
      if (event.value !== accepted) {
        accepted = event.value;
        ui.text(event.value);
      }
    };
    const releases: PlatformRelease[] = [];
    releaseSession = () => releasePlatformResources(releases.reverse());
    const bind = (
      on: 'onKeyboardInput' | 'onKeyboardConfirm' | 'onKeyboardComplete',
      off: 'offKeyboardInput' | 'offKeyboardConfirm' | 'offKeyboardComplete',
      listener: (event: WechatKeyboardEvent) => void,
    ) => {
      releases.push(() => source[off](listener));
      source[on](listener);
    };
    try {
      bind('onKeyboardInput', 'offKeyboardInput', update);
      bind('onKeyboardConfirm', 'offKeyboardConfirm', (event) => {
        update(event);
        if (valid()) ui.confirm();
      });
      bind('onKeyboardComplete', 'offKeyboardComplete', (event) => {
        update(event);
        if (!valid()) return;
        close(false);
        ui.commitText();
      });
      source.showKeyboard({
        defaultValue: editor.value,
        maxLength: editor.maxLength < 0 ? 2_147_483_647 : editor.maxLength,
        multiple: editor.multiline,
        keyboardType: 'text',
        confirmHold: false,
        confirmType: 'done',
        fail: (cause) => {
          if (valid()) {
            close(false);
            fail('wx.showKeyboard', cause);
          }
        },
      });
    } catch (cause) {
      close(false);
      fail('wx.showKeyboard', cause);
    }
  };
  const unsubscribe = ui.subscribeFocus(() => close(true));
  let unsubscribeEdit: PlatformRelease | undefined;
  try {
    unsubscribeEdit = ui.subscribeTextEdit(synchronize);
  } catch (cause) {
    disposed = true;
    unsubscribe();
    unsubscribeEdit?.();
    close(false);
    throw cause;
  }
  return () => {
    if (disposed) return;
    disposed = true;
    releasePlatformResources([unsubscribe, () => unsubscribeEdit?.(), () => close(true)]);
  };
}

export interface WechatTouch {
  readonly identifier: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly force?: number;
}

export interface WechatTouchEvent {
  readonly changedTouches: readonly WechatTouch[];
}

/** Native touch acquisition only. Keyboard/IME and UI ownership remain separate capabilities. */
export interface WechatTouchSource {
  onTouchStart(listener: (event: WechatTouchEvent) => void): void;
  offTouchStart(listener: (event: WechatTouchEvent) => void): void;
  onTouchMove(listener: (event: WechatTouchEvent) => void): void;
  offTouchMove(listener: (event: WechatTouchEvent) => void): void;
  onTouchEnd(listener: (event: WechatTouchEvent) => void): void;
  offTouchEnd(listener: (event: WechatTouchEvent) => void): void;
  onTouchCancel(listener: (event: WechatTouchEvent) => void): void;
  offTouchCancel(listener: (event: WechatTouchEvent) => void): void;
}

export interface WechatInputOptions {
  readonly ui?: BlitzUiInput;
  readonly keyboard?: WechatKeyboardSource;
  readonly onError?: (error: PlatformError) => void;
}

/** Borrow the platform; the returned InputBackend owns only its native input listeners. */
export function createWechatInputBackend(
  source: WechatTouchSource,
  platform: Platform,
  options: WechatInputOptions = {},
): Result<InputBackend, PlatformError> {
  const pointers = new Map<number, PointerSample>();
  let events: PointerPhaseEvent[] = [];
  let allowed = true;
  let disposed = false;
  let focusReset = false;
  const releases: PlatformRelease[] = [];
  const ui = options.ui;
  let uiOwned = ui?.ownsInput() ?? false;
  const synchronizeOwnership = () => {
    const next = ui?.ownsInput() ?? false;
    if (next !== uiOwned) {
      uiOwned = next;
      clear();
    }
  };

  function clear(): void {
    pointers.clear();
    events = [];
    focusReset = true;
  }

  function accept(phase: PointerPhaseEvent['phase'], event: WechatTouchEvent): void {
    if (disposed || !platform.visible()) return;
    const display = platform.display().unwrap();
    if (display.width === 0 || display.height === 0) {
      clear();
      return;
    }
    // InputSnapshot coordinates use drawing-buffer pixels, matching browser acquisition.
    // Validate the entire native batch before changing any acquired state.
    const batch = event.changedTouches.map((touch) => {
      if (
        !Number.isSafeInteger(touch.identifier) ||
        !Number.isFinite(touch.clientX) ||
        !Number.isFinite(touch.clientY) ||
        (touch.force !== undefined && (!Number.isFinite(touch.force) || touch.force < 0))
      ) {
        throw platformError('platform-operation-failed', {
          operation: 'touch',
          cause: new Error('Native touch identity, position and force must be finite'),
        }).error;
      }
      return {
        pointerId: touch.identifier,
        phase,
        x: (touch.clientX * display.drawingWidth) / display.width,
        y: (touch.clientY * display.drawingHeight) / display.height,
        pressure: phase === 'up' || phase === 'cancel' ? 0 : Math.min(touch.force ?? 0.5, 1),
        pointerType: 'touch' as const,
      };
    });
    for (const [index, point] of batch.entries()) {
      const touch = event.changedTouches[index];
      if (!touch) continue;
      const consumed =
        ui?.pointer({
          phase,
          pointerId: touch.identifier,
          x: touch.clientX,
          y: touch.clientY,
          pointerType: 'touch',
          pressure: point.pressure,
        }) ?? false;
      synchronizeOwnership();
      if (consumed || uiOwned) {
        clear();
        continue;
      }
      if (!allowed) continue;
      const previous = pointers.get(point.pointerId);
      // A contact revoked by hide, UI ownership, or clear cannot re-enter on move/up.
      if (phase !== 'down' && previous === undefined) continue;
      if (phase === 'down' && previous !== undefined) continue;
      events.push(point);
      if (phase === 'up' || phase === 'cancel') {
        pointers.delete(point.pointerId);
      } else {
        pointers.set(point.pointerId, {
          pointerId: point.pointerId,
          pointerType: point.pointerType,
          x: point.x,
          y: point.y,
          pressure: point.pressure,
          active: true,
          delta: {
            x: previous === undefined ? 0 : previous.delta.x + point.x - previous.x,
            y: previous === undefined ? 0 : previous.delta.y + point.y - previous.y,
          },
        });
      }
    }
  }

  try {
    const subscribed = platform.subscribe((event) => {
      if (
        event.kind === 'visibility' ||
        event.kind === 'display' ||
        event.kind === 'surface-lost'
      ) {
        clear();
        // Native keyboard opening also emits resize. Revoke old coordinates,
        // but keep its editor focused instead of immediately hiding the keyboard.
        ui?.cancel({ preserveFocus: event.kind === 'display' });
        synchronizeOwnership();
      }
    });
    if (!subscribed.ok) return subscribed;
    releases.push(subscribed.value);
    if (ui) {
      releases.push(ui.subscribeFocus(synchronizeOwnership));
      if (options.keyboard)
        releases.push(
          attachWechatKeyboard(
            ui,
            options.keyboard,
            options.onError ??
              ((error) => {
                throw error;
              }),
          ),
        );
    }
    const touchBindings = [
      ['down', 'onTouchStart', 'offTouchStart'],
      ['move', 'onTouchMove', 'offTouchMove'],
      ['up', 'onTouchEnd', 'offTouchEnd'],
      ['cancel', 'onTouchCancel', 'offTouchCancel'],
    ] as const;
    for (const [phase, onKey, offKey] of touchBindings) {
      const handler = (event: WechatTouchEvent) => accept(phase, event);
      releases.push(() => source[offKey](handler));
      source[onKey](handler);
    }
  } catch (cause) {
    disposed = true;
    let cleanupCause: unknown;
    try {
      releasePlatformResources(releases.reverse());
    } catch (failure) {
      cleanupCause = failure;
    }
    return platformError('platform-operation-failed', {
      operation: 'touch.subscribe',
      cause,
      ...(cleanupCause === undefined ? {} : { cleanupCause }),
    });
  }

  return ok({
    sample() {
      if (!disposed) synchronizeOwnership();
      const focused = !disposed && allowed && !uiOwned && platform.visible();
      if (!focused) clear();
      const sample = {
        downKeys: new Set<string>(),
        upKeys: new Set<string>(),
        buttons: [false, false, false] as const,
        movementX: 0,
        movementY: 0,
        wheelDelta: 0,
        pointerLocked: false,
        focused,
        focusReset,
        capabilities: { gamepad: false, pointer: true },
        pointers: [...pointers.values()],
        pointerEvents: events,
      };
      events = [];
      focusReset = false;
      for (const [id, point] of pointers) {
        pointers.set(id, { ...point, delta: { x: 0, y: 0 } });
      }
      return sample;
    },
    clear,
    setInputAllowed(value) {
      if (allowed === value) return;
      allowed = value;
      clear();
    },
    detach() {
      if (disposed) return;
      disposed = true;
      clear();
      releasePlatformResources([() => ui?.cancel(), ...releases.reverse()]);
    },
  });
}
