// @forgeax/engine-input -- CompositeInputBackend (synthetic-input decorator).
//
// PROBLEM. The scan system reads ONE `InputBackend` from `INPUT_BACKEND_KEY`
// each frame. An AI / record-replay harness needs to feed synthetic input into
// that same slot WITHOUT evicting the human's browser backend -- because a human
// may take over at any instant (PIE two-world model + charter §8 human-as-final-
// authority). Overwriting the resource locks the human out; wrapping it does not.
//
// SOLUTION. `makeCompositeBackend(inner)` returns an `InputBackend` that HOLDS
// the human backend as `inner` and layers a programmatic injection surface
// (`press` / `release` / `setButton` / `addMovement` / `addWheel`) on top. The
// scan system stays variant-agnostic: it still calls `sample()` on one backend
// (Depend-on-Abstractions -- the consumer never learns a composite exists).
//
// SIDE-EFFECT CONTRACT. `inner.sample()` DRAINS its per-frame accumulators
// (up-edges, movement delta, wheel notches) on read, so the composite calls it
// EXACTLY ONCE per `sample()` and drains its OWN injected accumulators in the
// same pass. Field-by-field merge honoring each field's lifecycle:
//
//   downKeys   held across frames    -> UNION(inner, injected.held)
//   upKeys     lives one frame        -> UNION; injected up-edge set drained here
//   buttons    held tuple             -> OR per slot
//   movementX/Y, wheelDelta            -> SUM; injected side reset to 0 here
//   focused    gates up-edge suppress -> inner.focused || injectionActive
//   pointerLocked                      -> inner (AI must not fabricate a lock)
//   optional (pointers/gamepads/...)   -> pass through from inner untouched
//
// YIELD-TO-HUMAN (default on). A human-held key on `inner` suppresses only the
// injected state for that SAME key in that frame. Other AI keys continue, so a
// human can take a key without silencing unrelated synthetic input. This is the
// structural realization of "human wins" without a global takeover policy.

import { ButtonLatch, KeyLatch } from './digital-input';
import type { InputBackend, InputBackendSample } from './input-snapshot';

const ALL_FALSE_BUTTONS: readonly [boolean, boolean, boolean] = Object.freeze([
  false,
  false,
  false,
]);

function mergeKeyState(
  base: ReadonlySet<string> | undefined,
  injected: ReadonlySet<string>,
  humanOwns: ((key: string) => boolean) | undefined,
): Set<string> {
  // Always return a fresh Set so neither reused backends nor Set.prototype.add.call
  // can contaminate later frames or other CompositeInputBackend instances.
  const merged = base === undefined || base.size === 0 ? new Set<string>() : new Set(base);
  if (injected.size > 0) {
    for (const key of injected) if (!humanOwns?.(key)) merged.add(key);
  }
  return merged;
}

const mergeOptKeys = (
  base: ReadonlySet<string> | undefined,
  injected: ReadonlySet<string>,
  owns: ((k: string) => boolean) | undefined,
): Set<string> | undefined =>
  base === undefined && injected.size === 0 ? undefined : mergeKeyState(base, injected, owns);

const mergeButtons = (
  base: readonly [boolean, boolean, boolean],
  injected: readonly [boolean, boolean, boolean],
): readonly [boolean, boolean, boolean] => {
  const b0 = base[0] || injected[0];
  const b1 = base[1] || injected[1];
  const b2 = base[2] || injected[2];
  // Isolate from user backends that reuse mutable button tuples across sample() calls.
  return !b0 && !b1 && !b2 ? ALL_FALSE_BUTTONS : [b0, b1, b2];
};

const mergeOptButtons = (
  base: readonly [boolean, boolean, boolean] | undefined,
  injected: readonly [boolean, boolean, boolean],
): readonly [boolean, boolean, boolean] | undefined =>
  base === undefined
    ? injected[0] || injected[1] || injected[2]
      ? [injected[0], injected[1], injected[2]]
      : undefined
    : mergeButtons(base, injected);

/** Options controlling the composite merge policy. */
export interface CompositeBackendOptions {
  /**
   * When `true` (default), a key held on the inner (human) backend suppresses
   * injected state only for that same key in that frame. Set `false` for
   * record/replay or AI-solo scenarios where both sources should coexist even
   * on key overlap.
   */
  readonly yieldToHuman?: boolean;
}

/**
 * A composite backend: an `InputBackend` (drop-in for `INPUT_BACKEND_KEY`) plus
 * a programmatic injection surface. All injection is additive over the wrapped
 * human backend.
 */
export interface CompositeInputBackend extends InputBackend {
  /** Hold `key` down (mirrors a keydown). Idempotent. */
  press(key: string): void;
  /** Release `key` (mirrors a keyup); emits a one-frame up-edge on next sample. */
  release(key: string): void;
  /** Set an injected mouse-button slot (0/1/2) held-state. */
  setButton(slot: 0 | 1 | 2, down: boolean): void;
  /** Accumulate injected pointer-lock movement delta (drained on next sample). */
  addMovement(dx: number, dy: number): void;
  /** Accumulate injected wheel notches (drained on next sample). */
  addWheel(notches: number): void;
  /**
   * Drop all injected state and pending frame edges; currently-held keys/buttons
   * emit one clean release edge so a previously observed hold is closed.
   */
  clearInjected(): void;
  /** Open a fresh synthetic-input lease after a previous revoke boundary. */
  beginInjectedLease(): void;
  /** Revoke the current lease and fence later injections until reopened. */
  revokeInjectedLease(): void;
  /**
   * Create the one execution-scoped injection view. Creating a lease
   * invalidates every previously-created view; an invalid view remains a
   * no-op even after a later lease is opened.
   */
  createInjectedLease(): CompositeInputLease;
  /** Toggle the yield-to-human gate at runtime. */
  setYieldToHuman(yield_: boolean): void;
}

/**
 * Synthetic input exposed to one eval/execution. It deliberately has no
 * `beginInjectedLease` method: a script can release its own lease, but it
 * cannot reopen an old reference after the host has moved to another job.
 */
export interface CompositeInputLease extends InputBackend {
  press(key: string): void;
  release(key: string): void;
  setButton(slot: 0 | 1 | 2, down: boolean): void;
  addMovement(dx: number, dy: number): void;
  addWheel(notches: number): void;
  clearInjected(): void;
  revokeInjectedLease(): void;
}

// The public injection surface accepts either the logical KeyboardEvent.key
// (`w`, ` `, `ArrowUp`) or the physical KeyboardEvent.code (`KeyW`, `Space`).
// Keep both projections populated so code-first control drives games that read
// either keyboard.down(...) or keyboard.downCode(...).
const CODE_TO_KEY: Readonly<Record<string, string>> = {
  Space: ' ',
  ShiftLeft: 'Shift',
  ShiftRight: 'Shift',
  ControlLeft: 'Control',
  ControlRight: 'Control',
  AltLeft: 'Alt',
  AltRight: 'Alt',
  MetaLeft: 'Meta',
  MetaRight: 'Meta',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
};

const SELF_KEY_RE =
  /^(?:F(?:[1-9]|1[0-2])|Arrow(?:Up|Down|Left|Right)|Escape|Enter|Tab|Backspace|Delete|Home|End|PageUp|PageDown|Insert)$/;

function keyForCode(code: string): string | undefined {
  if (CODE_TO_KEY[code] !== undefined) return CODE_TO_KEY[code];
  if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^Numpad[0-9]$/.test(code)) return code.slice(6);
  return SELF_KEY_RE.test(code) ? code : undefined;
}

function codeForKey(key: string): string | undefined {
  if (/^[a-zA-Z]$/.test(key)) return `Key${key.toUpperCase()}`;
  if (/^[0-9]$/.test(key)) return `Digit${key}`;
  if (SELF_KEY_RE.test(key)) return key;
  return Object.entries(CODE_TO_KEY).find(([, value]) => value === key)?.[0];
}

function normalizeKey(value: string): { readonly key: string; readonly code: string | undefined } {
  const logical = keyForCode(value);
  return logical === undefined
    ? { key: value, code: codeForKey(value) }
    : { key: logical, code: value };
}

export function makeCompositeBackend(
  inner: InputBackend,
  options?: CompositeBackendOptions,
): CompositeInputBackend {
  let yieldToHuman = options?.yieldToHuman ?? true;
  let inputAllowed = true;
  let leaseRevoked = false;
  let leaseGeneration = 0;

  // Injected held-state (survives across frames).
  const keys = new KeyLatch();
  const codes = new KeyLatch();
  const mouseButtons = new ButtonLatch();
  const { held: heldKeys, pressed: pressedKeys, released: upEdges } = keys;
  const { held: heldCodes, pressed: pressedCodes, released: upCodeEdges } = codes;
  const { held: buttons, pressed: pressedButtons, released: releasedButtons } = mouseButtons;
  let mvx = 0;
  let mvy = 0;
  let wheel = 0;

  function drainInjectedFrame(): void {
    keys.clearFrame();
    codes.clearFrame();
    mouseButtons.clearFrame();
    mvx = 0;
    mvy = 0;
    wheel = 0;
  }

  function injectionActive(): boolean {
    return (
      heldKeys.size > 0 ||
      heldCodes.size > 0 ||
      upEdges.size > 0 ||
      upCodeEdges.size > 0 ||
      pressedKeys.size > 0 ||
      pressedCodes.size > 0 ||
      buttons[0] ||
      buttons[1] ||
      buttons[2] ||
      pressedButtons[0] ||
      pressedButtons[1] ||
      pressedButtons[2] ||
      releasedButtons[0] ||
      releasedButtons[1] ||
      releasedButtons[2]
    );
  }

  const humanOwns = (base: InputBackendSample, key: string | undefined, code: string | undefined) =>
    yieldToHuman &&
    ((key !== undefined && base.downKeys.has(key)) ||
      (code !== undefined && base.downCodes?.has(code) === true));

  function sample(): InputBackendSample {
    const base = inner.sample();
    if (!inputAllowed) {
      clearInjected();
      return {
        ...base,
        downKeys: new Set(),
        upKeys: new Set(),
        downCodes: new Set(),
        upCodes: new Set(),
        pressedKeys: new Set(),
        pressedCodes: new Set(),
        buttons: ALL_FALSE_BUTTONS,
        pressedButtons: ALL_FALSE_BUTTONS,
        releasedButtons: ALL_FALSE_BUTTONS,
        movementX: 0,
        movementY: 0,
        wheelDelta: 0,
        pointerLocked: false,
      };
    }
    const ownsKey =
      heldKeys.size > 0 || upEdges.size > 0 || pressedKeys.size > 0
        ? (key: string) => humanOwns(base, key, codeForKey(key))
        : undefined;
    const ownsCode =
      heldCodes.size > 0 || upCodeEdges.size > 0 || pressedCodes.size > 0
        ? (code: string) => humanOwns(base, keyForCode(code), code)
        : undefined;
    const downCodes = mergeOptKeys(base.downCodes, heldCodes, ownsCode);
    const upCodes = mergeOptKeys(base.upCodes, upCodeEdges, ownsCode);
    const pressedKeysOut = mergeOptKeys(base.pressedKeys, pressedKeys, ownsKey);
    const pressedCodesOut = mergeOptKeys(base.pressedCodes, pressedCodes, ownsCode);
    const pressedButtonsOut = mergeOptButtons(base.pressedButtons, pressedButtons);
    const releasedButtonsOut = mergeOptButtons(base.releasedButtons, releasedButtons);
    const out: InputBackendSample = {
      ...base,
      downKeys: mergeKeyState(base.downKeys, heldKeys, ownsKey),
      upKeys: mergeKeyState(base.upKeys, upEdges, ownsKey),
      ...(downCodes ? { downCodes } : {}),
      ...(upCodes ? { upCodes } : {}),
      ...(pressedKeysOut ? { pressedKeys: pressedKeysOut } : {}),
      ...(pressedCodesOut ? { pressedCodes: pressedCodesOut } : {}),
      buttons: mergeButtons(base.buttons, buttons),
      ...(pressedButtonsOut ? { pressedButtons: pressedButtonsOut } : {}),
      ...(releasedButtonsOut ? { releasedButtons: releasedButtonsOut } : {}),
      movementX: base.movementX + mvx,
      movementY: base.movementY + mvy,
      wheelDelta: base.wheelDelta + wheel,
      focused: base.focused || injectionActive(),
      pointerLocked: base.pointerLocked,
    };
    drainInjectedFrame();
    return out;
  }

  const lockGate: Pick<InputBackend, 'setPointerLockAllowed'> = inner.setPointerLockAllowed
    ? { setPointerLockAllowed: (allowed: boolean) => inner.setPointerLockAllowed?.(allowed) }
    : {};
  const inputGate: Pick<InputBackend, 'setInputAllowed'> = {
    setInputAllowed: (allowed: boolean) => {
      inputAllowed = allowed;
      inner.setInputAllowed?.(allowed);
      clearInjected();
    },
  };
  const clearInjected = (): void => {
    drainInjectedFrame();
    keys.releaseAll();
    codes.releaseAll();
    mouseButtons.releaseAll();
  };
  const resetLease = (revoked: boolean): void => {
    leaseGeneration += 1;
    leaseRevoked = revoked;
    clearInjected();
  };
  const beginInjectedLease = () => resetLease(false);
  const revokeInjectedLease = () => resetLease(true);

  // Both owner and execution views write the same injected state. Only the
  // admission predicate differs: execution views also capture a generation.
  const injectionWriter = (
    active: () => boolean,
  ): Pick<CompositeInputLease, 'press' | 'release' | 'setButton' | 'addMovement' | 'addWheel'> => ({
    press(key) {
      if (!active()) return;
      const normalized = normalizeKey(key);
      keys.press(normalized.key);
      if (normalized.code !== undefined) codes.press(normalized.code);
    },
    release(key) {
      if (!active()) return;
      const normalized = normalizeKey(key);
      if (heldKeys.has(normalized.key)) keys.release(normalized.key);
      if (normalized.code !== undefined && heldCodes.has(normalized.code))
        codes.release(normalized.code);
    },
    setButton(slot, down) {
      if (!active()) return;
      mouseButtons.set(slot, down);
    },
    addMovement(dx, dy) {
      if (!active()) return;
      mvx += dx;
      mvy += dy;
    },
    addWheel(notches) {
      if (!active()) return;
      wheel += notches;
    },
  });

  const createInjectedLease = (): CompositeInputLease => {
    beginInjectedLease();
    const generation = leaseGeneration;
    const active = (): boolean => inputAllowed && !leaseRevoked && generation === leaseGeneration;
    return {
      sample,
      detach: () => {},
      ...injectionWriter(active),
      clearInjected() {
        if (active()) clearInjected();
      },
      revokeInjectedLease() {
        if (active()) revokeInjectedLease();
      },
    };
  };

  return {
    ...(inner.feedback ? { feedback: inner.feedback } : {}),
    ...(inner.dispatchFeedback ? { dispatchFeedback: inner.dispatchFeedback.bind(inner) } : {}),
    sample,
    ...lockGate,
    ...inputGate,
    // Teardown belongs to the human backend -- revoke the synthetic lease
    // first, then forward the physical listener teardown.  `clear()` is also
    // exposed so an owner can revoke input without detaching the browser.
    clear: () => {
      clearInjected();
      inner.clear?.();
    },
    detach: () => {
      clearInjected();
      inner.detach();
    },

    ...injectionWriter(() => inputAllowed && !leaseRevoked),
    clearInjected,
    beginInjectedLease,
    revokeInjectedLease,
    createInjectedLease,
    setYieldToHuman(yield_) {
      yieldToHuman = yield_;
    },
  };
}
