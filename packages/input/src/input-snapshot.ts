// input-snapshot.ts -- frozen frame-start input snapshot Resource for
// forgeax-engine. Multi-device surface (keyboard + mouse + gamepad + pointer +
// xr) — each cluster is a frozen reader on the per-frame Sample.
//
// charter awareness:
//   F1 single-entry indexability -- barrel exports all types; IDE autocomplete
//     reaches the full surface from one import
//   F2 minimal surface -- each device cluster exposes only its natural
//     readpoints; no phantom methods or modal parameters
//   P3 explicit failure -- no thrown errors from accessor methods; absent
//     keys / pre-start state / disconnected slots / unsupported devices
//     all report `false` / `0` / zero-vector (the empty signal IS the
//     signal). `mouse.button(i)` / `gamepad.button(b)` parameters are
//     literal unions so out-of-range indices are TS compile errors rather
//     than runtime bounds-clamps.
//   P4 consistent abstraction -- the snapshot hides the producer
//     (browser listener wiring + gamepad polling) entirely; consumers read
//     via the `InputSnapshot` Resource regardless of backend
//   P5 producer/consumer split -- the InputBackend protocol decouples
//     the producer from the snapshot; `frame-start-scan-system.ts` is the
//     bridge that calls `backend.sample()` and writes the Resource

// D-5 / AC-19: pointerType is narrowed from string to a 3-literal union.
// The W3C Pointer Events spec allows '' when the device type cannot be
// detected; coercion maps '' to 'mouse' at the producer, so the snapshot
// only ever sees one of these three canonical values.
export type PointerType = 'mouse' | 'pen' | 'touch';

/** Standard-layout gamepad button index (0-16 per W3C Gamepad spec). */
export type GamepadButtonIndex =
  | 0
  | 1
  | 2
  | 3
  | 4
  | 5
  | 6
  | 7
  | 8
  | 9
  | 10
  | 11
  | 12
  | 13
  | 14
  | 15
  | 16;

/** Standard-layout gamepad axis index (0-3 per W3C Gamepad spec). */
import type {
  GamepadFeedback,
  GamepadFeedbackIntent,
  GamepadFeedbackResult,
  GamepadFeedbackTarget,
} from './gamepad-feedback';

export type GamepadAxisIndex = 0 | 1 | 2 | 3;

/** W3C MouseEvent.button index (0=primary, 1=auxiliary, 2=secondary). */
export type MouseButtonIndex = 0 | 1 | 2;

/** Per-slot gamepad frame data produced by `sample()`. */
export interface GamepadSlotSample {
  readonly feedbackTarget?: GamepadFeedbackTarget;
  readonly dualRumble?: boolean;
  readonly index: number;
  /**
   * True when the browser reports a standard mapping OR the SDL controller
   * DB has normalized a non-standard layout at the acquisition layer (M3
   * D-1 redefinition). The Feat1 meaning ("browser-reported standard
   * mapping only") is widened here: a non-standard pad whose GUID matches
   * gamecontrollerdb.txt is re-projected onto the standard layout and
   * reported as standardMapping=true, so bindings and direct reads see a
   * uniform standard button/axis space. A non-standard pad with no DB match
   * (or before the DB has loaded) keeps standardMapping=false + empty
   * readpoints (graceful degradation).
   */
  readonly standardMapping: boolean;
  readonly pressed: ReadonlySet<number>;
  readonly justPressed: ReadonlySet<number>;
  readonly justReleased: ReadonlySet<number>;
  readonly buttonValues: ReadonlyMap<number, number>;
  readonly axes: readonly [number, number, number, number];
}

/** Per-pointer live state (active contacts tracked by pointerId).
 *
 * D-5 / E-10: `pointerType` is a 3-literal union. `'mouse'` is the default
 * placeholder for inactive pointers — when `active=false`, `pointerType` is
 * always `'mouse'`. The semantic "no pointer" is carried by the `active`
 * field, never by a sentinel string value.
 */
export interface PointerSample {
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly pressure: number;
  readonly pointerType: PointerType;
  readonly active: boolean;
  readonly delta: { readonly x: number; readonly y: number };
}

/** Per-frame phase event (down/move/up/cancel queue, one-frame lifecycle). */
export interface PointerPhaseEvent {
  readonly pointerId: number;
  readonly phase: 'down' | 'move' | 'up' | 'cancel';
  readonly x: number;
  readonly y: number;
  readonly pressure: number;
  readonly pointerType: PointerType;
}

export type XrInputHand = 'left' | 'right';

export interface XrPoseSnapshot {
  readonly valid: boolean;
  readonly position: readonly [number, number, number];
  readonly quaternion: readonly [number, number, number, number];
}

export interface XrControllerInputSample {
  readonly connected: boolean;
  readonly grip: XrPoseSnapshot;
  readonly aim: XrPoseSnapshot;
  readonly trigger: number;
  readonly squeeze: number;
  readonly thumbstick: readonly [number, number];
  readonly buttonsPressed: number;
  readonly buttonsTouched: number;
}

export interface XrHandInputSample {
  readonly tracked: boolean;
  readonly pinchStrength: number;
  readonly pinchPosition: readonly [number, number, number];
}

export interface XrInputSample {
  readonly connected: boolean;
  readonly head: XrPoseSnapshot;
  readonly controllers?: Readonly<Partial<Record<XrInputHand, XrControllerInputSample>>>;
  readonly hands?: Readonly<Partial<Record<XrInputHand, XrHandInputSample>>>;
}

export interface XrInputReader {
  readonly connected: boolean;
  readonly head: XrPoseSnapshot;
  controller(hand: XrInputHand): XrControllerInputSample;
  hand(hand: XrInputHand): XrHandInputSample;
}

/** Capability snapshot (frozen at backend attach time). */
export interface Capabilities {
  readonly gamepad: boolean;
  readonly pointer: boolean;
}

/**
 * Frozen value-shape view exposed to user systems via the `InputSnapshot`
 * Resource. The methods are pure reads; calling them does not mutate any
 * accumulator (charter P3 -- no observable side effects from the accessor
 * surface). A fresh `InputSnapshot` instance is constructed by the
 * frame-start scan system once per `world.update()` and replaces the
 * previous Resource value.
 */
export interface InputSnapshot {
  /** Host focus at acquisition. False before a producer is attached. */
  readonly focused: boolean;
  /** Acquisition was reset since the previous scan (blur, hidden or ownership
   * transfer). Retained even if focus returned before this scan. Consumers
   * cancel held gestures on this fact; it is not a player release edge. */
  readonly focusReset: boolean;
  /** Keyboard view (held state plus frame edges). */
  readonly keyboard: {
    /**
     * `true` while `key` is currently held. `key` matches the value the
     * backend records (KeyboardEvent.key for the browser backend). When
     * the key is not in the held set, returns `false` -- never throws
     * (charter P3: empty signal is the signal).
     */
    down(key: string): boolean;
    /** `true` for the first frame in which `key` becomes held. */
    justPressed(key: string): boolean;
    /**
     * `true` for one frame after the key was released (the up-edge). The
     * edge collapses on the following `world.update()`. `key` not in the
     * up-edge set returns `false`.
     */
    up(key: string): boolean;
    /** Code-key equivalent of `down`, using KeyboardEvent.code identity. */
    downCode(code: string): boolean;
    /** Code-key equivalent of `justPressed`. */
    justPressedCode(code: string): boolean;
    /** Code-key equivalent of `up`. */
    upCode(code: string): boolean;
  };
  /** Mouse view (charter F2 minimal surface: position + movementDelta + button + wheelDelta). */
  readonly mouse: {
    /**
     * Latest canvas-pixel cursor position. This is available during hover;
     * it does not require a button press or pointer capture. The position is
     * frozen with the rest of the frame-start snapshot.
     */
    readonly position: { readonly x: number; readonly y: number } | undefined;
    /**
     * PointerLock-style accumulated movement since the previous frame.
     * Value is frozen at frame-start; reading it does not clear the
     * accumulator. The next `world.update()` produces a fresh delta
     * (zero if no movement events arrived).
     */
    readonly movementDelta: { readonly x: number; readonly y: number };
    /**
     * Merged pointer-lock state: true when either W3C pointer-lock
     * (pointerLockElement === this backend's canvas) OR the lockProvider
     * path has engaged. Consumers read this to decide whether to consume
     * movementDelta for look/camera rotation. Required field, alongside
     * movementDelta -- both facts sit at the same attribute path for
     * single-point indexing (charter F1).
     */
    readonly pointerLocked: boolean;
    /**
     * `true` while the W3C MouseEvent.button slot `i` is held. `i` is
     * narrowed to the literal `0 | 1 | 2` so out-of-range indices are
     * rejected at compile time (charter P3 explicit failure: TS literal
     * narrowing replaces a runtime bounds-clamp).
     *
     * - 0 -- primary button (left)
     * - 1 -- auxiliary button (middle)
     * - 2 -- secondary button (right)
     */
    button(i: MouseButtonIndex): boolean;
    /** `true` for the first frame in which button `i` becomes held. */
    justPressed(i: MouseButtonIndex): boolean;
    /** `true` for the frame in which button `i` is released. */
    justReleased(i: MouseButtonIndex): boolean;
    /**
     * Discrete wheel notches accumulated since the previous frame.
     * Plan-strategy D-5 sign-discrete: each `WheelEvent` contributes
     * `Math.sign(event.deltaY)` to the per-frame accumulator regardless
     * of `deltaMode` (PIXEL / LINE / PAGE all collapse). Sign convention
     * follows W3C `WheelEvent.deltaY`: positive = scroll down / away
     * from user, negative = scroll up / toward user.
     *
     * Value is frozen at frame-start; reading it does not clear the
     * accumulator. The next `world.update()` produces a fresh delta
     * (zero when no wheel events arrived).
     *
     * Trade-off (plan-strategy R-7): trackpad high-resolution wheel
     * events collapse to one notch per event, losing sub-notch fidelity.
     * AI users who need analog magnitude must opt in via a future
     * unitful surface (OOS-7 ScrollSnapshot is the deferred shape).
     */
    readonly wheelDelta: number;
  };
  /**
   * Per-slot gamepad reader. Returns a reader object for the gamepad at
   * slot `i` regardless of connection state: disconnected or out-of-range
   * slots report `connected=false`, all button/axis readpoints return
   * `false`/`0` (charter P3 empty signal). The slot index is intentionally
   * not narrowed — platform slot counts vary, and bounds handling is a
   * runtime concern.
   */
  gamepad(i: number): {
    readonly feedbackTarget: GamepadFeedbackTarget | undefined;
    readonly dualRumble: boolean;
    readonly connected: boolean;
    readonly standardMapping: boolean;
    button(b: GamepadButtonIndex): boolean;
    buttonValue(b: GamepadButtonIndex): number;
    justPressed(b: GamepadButtonIndex): boolean;
    justReleased(b: GamepadButtonIndex): boolean;
    axis(a: GamepadAxisIndex): number;
  };
  /**
   * Frozen capabilities snapshot, determined once at backend attach time.
   * Consumers use this to decide whether gamepad/pointer readpoints will
   * ever carry live data, without probing per-frame.
   */
  readonly capabilities: Capabilities;
  /**
   * Per-pointerId reader. Returns `{ active: true/false, x, y, pressure,
   * pointerType, delta }` for the given pointerId. Unknown pointerIds
   * return `{ active: false, ... }` without throwing.
   */
  pointer(
    id: number,
  ): PointerSample & { readonly delta: { readonly x: number; readonly y: number } };
  /**
   * Per-frame phase event queue (down/move/up/cancel). One-frame
   * lifecycle; drained by `sample()` at frame end. Empty array when no
   * pointer events occurred this frame.
   */
  readonly pointerEvents: readonly PointerPhaseEvent[];
  /**
   * Read-only XR 6DoF head, controller, and hand tracking device cluster.
   * Returns frozen neutral defaults (`connected=false`, identity pose, `0` axes)
   * when no OpenXR session is attached (charter P3: empty signal is the signal).
   */
  readonly xr: XrInputReader;
}

/**
 * Backend protocol consumed by the frame-start scan system. The browser
 * implementation (`browser-backend.ts`) is the production producer;
 * tests inject fakes that emit synthetic samples.
 */
export interface InputBackend {
  readonly feedback?: GamepadFeedback;
  dispatchFeedback?(intents: readonly GamepadFeedbackIntent[]): void;
  /**
   * Produce one frame's worth of input data and reset the per-frame
   * accumulators (movement delta + edge sets). Held-key state and
   * held-button state survive across calls. Browser producers latch edge
   * transitions when events arrive, so a down+up sequence between two scans
   * remains observable instead of being lost to the held-state projection.
   *
   * Contract notes:
   * - `downKeys` is the held-key set as of the call (held across frames)
   * - `upKeys` is the release-edge set since the previous sample (cleared
   *   after the call so the edge appears in exactly one frame)
   * - `buttons` is the held-button slot tuple `[b0, b1, b2]`
   * - `movementX` / `movementY` are the accumulated PointerLock delta
   *   since the previous sample (cleared after the call)
   * - `focused` mirrors `document.hasFocus()` so the scan system can
   *   suppress spurious up-edges across alt-tab transitions
   */
  sample(): InputBackendSample;
  /**
   * Command-set game gate for pointer-lock. When set to `false`, the
   * backend will not request pointer-lock on click AND will immediately
   * release any currently active lock (W3C path: `exitPointerLock`;
   * provider path: `exitLock()`). When `true` (default), pointer-lock
   * can be requested through the normal gate logic.
   *
   * Optional -- backends without pointer-lock support omit this method.
   */
  setPointerLockAllowed?(allowed: boolean): void;
  /**
   * Gate physical/synthetic acquisition for a host lifecycle boundary. A
   * closed gate clears producer state and makes subsequent samples empty until
   * the gate is reopened; it is independent of pointer-lock policy.
   */
  setInputAllowed?(allowed: boolean): void;
  /**
   * Atomically discard acquired state without detaching listeners. A host calls
   * this when it revokes a control lease so held keys/buttons, contacts, frame
   * edges, deltas and pointer lock cannot bleed into a later consumer. Optional
   * keeps synthetic backends source-compatible.
   */
  clear?(): void;
  /** Detach DOM listeners; called when the engine shuts down. */
  detach(): void;
}

/** Snapshot value returned by `InputBackend.sample()` (POD). */
export interface InputBackendSample {
  readonly feedbackResults?: readonly GamepadFeedbackResult[];
  readonly feedbackLostResults?: number;
  readonly downKeys: ReadonlySet<string>;
  readonly upKeys: ReadonlySet<string>;
  /** Physical code identity (KeyboardEvent.code), when the producer has it. */
  readonly downCodes?: ReadonlySet<string>;
  /** One-frame physical code release edges, when the producer has them. */
  readonly upCodes?: ReadonlySet<string>;
  /** Logical key press edges latched since the previous frame-start scan. */
  readonly pressedKeys?: ReadonlySet<string>;
  /** Physical code press edges latched since the previous frame-start scan. */
  readonly pressedCodes?: ReadonlySet<string>;
  readonly buttons: readonly [boolean, boolean, boolean];
  /** Optional XR 6DoF head/controller/hand sample populated by OpenXR runtime. */
  readonly xr?: XrInputSample;
  /** Mouse button press edges latched since the previous frame-start scan. */
  readonly pressedButtons?: readonly [boolean, boolean, boolean];
  /** Mouse button release edges latched since the previous frame-start scan. */
  readonly releasedButtons?: readonly [boolean, boolean, boolean];
  readonly movementX: number;
  readonly movementY: number;
  /** Latest canvas-pixel mouse position; absent for non-pointer backends. */
  readonly mouseX?: number;
  readonly mouseY?: number;
  /**
   * Sign-discrete wheel notch accumulator since the previous sample
   * (plan-strategy D-5). Browser backend writes `Math.sign(deltaY)` per
   * `WheelEvent`; sample() drains the value and resets the producer
   * accumulator (mirrors movementX/Y semantics).
   */
  readonly wheelDelta: number;
  /** True for the first sample after blur/hidden state reset. */
  readonly focusReset?: boolean;
  readonly focused: boolean;
  /** M1+ gamepad per-slot frame data (optional — absent when backend lacks gamepad support). */
  readonly gamepads?: readonly GamepadSlotSample[];
  /** M1+ frozen capability snapshot (optional — absent for pre-M1 backends). */
  readonly capabilities?: Capabilities;
  /** M2+ active pointer contacts (optional — absent for keyboard-only backends). */
  readonly pointers?: readonly PointerSample[];
  /** M2+ per-frame phase event queue (optional — absent when no pointer events occurred). */
  readonly pointerEvents?: readonly PointerPhaseEvent[];
  /**
   * Merged pointer-lock state: true when either W3C pointer-lock is active
   * (pointerLockElement === this backend's canvas) OR the lockProvider path
   * has engaged (requestLock() was called and not yet released). Required
   * field -- always present, defaults to false when no lock is active.
   */
  readonly pointerLocked: boolean;
}

/** Build the neutral backend sample used before or outside an active consumer. */
export function createEmptyInputBackendSample(): InputBackendSample {
  return {
    downKeys: new Set<string>(),
    upKeys: new Set<string>(),
    buttons: [false, false, false],
    movementX: 0,
    movementY: 0,
    wheelDelta: 0,
    focused: true,
    pointerLocked: false,
  };
}

/**
 * Build an `InputSnapshot` from a backend sample. The returned object is
 * frozen on construction: `down/up/button` are bound to the closed-over
 * sets, and `movementDelta` is a frozen literal. Subsequent backend
 * activity does not bleed into the snapshot.
 */
function buildGamepadReader(
  slot: GamepadSlotSample | undefined,
): ReturnType<InputSnapshot['gamepad']> {
  const standard = slot?.standardMapping === true;
  const pressed = new Set(slot?.pressed);
  const justPressed = new Set(slot?.justPressed);
  const justReleased = new Set(slot?.justReleased);
  const buttonValues = new Map(slot?.buttonValues);
  const axes = slot === undefined ? ([0, 0, 0, 0] as const) : ([...slot.axes] as const);
  return Object.freeze({
    feedbackTarget:
      slot?.feedbackTarget === undefined ? undefined : Object.freeze({ ...slot.feedbackTarget }),
    dualRumble: slot?.dualRumble ?? false,
    connected: slot !== undefined,
    standardMapping: standard,
    button: (b: GamepadButtonIndex) => standard && pressed.has(b),
    buttonValue: (b: GamepadButtonIndex) => (standard ? (buttonValues.get(b) ?? 0) : 0),
    justPressed: (b: GamepadButtonIndex) => standard && justPressed.has(b),
    justReleased: (b: GamepadButtonIndex) => standard && justReleased.has(b),
    axis: (a: GamepadAxisIndex) => (standard ? axes[a] : 0),
  });
}

const DISCONNECTED_GAMEPAD = buildGamepadReader(undefined);
const EMPTY_AXIS = Object.freeze({ x: 0, y: 0 });
const EMPTY_POINTER: PointerSample = Object.freeze({
  active: false,
  pointerId: -1,
  x: 0,
  y: 0,
  pressure: 0,
  pointerType: 'mouse' as PointerType,
  delta: EMPTY_AXIS,
});
const EMPTY_XR_POSE: XrPoseSnapshot = Object.freeze({
  valid: false,
  position: Object.freeze([0, 0, 0] as const),
  quaternion: Object.freeze([0, 0, 0, 1] as const),
});
const DISCONNECTED_XR_CONTROLLER: XrControllerInputSample = Object.freeze({
  connected: false,
  grip: EMPTY_XR_POSE,
  aim: EMPTY_XR_POSE,
  trigger: 0,
  squeeze: 0,
  thumbstick: Object.freeze([0, 0] as const),
  buttonsPressed: 0,
  buttonsTouched: 0,
});
const UNTRACKED_XR_HAND: XrHandInputSample = Object.freeze({
  tracked: false,
  pinchStrength: 0,
  pinchPosition: Object.freeze([0, 0, 0] as const),
});
const DISCONNECTED_XR_READER: XrInputReader = Object.freeze({
  connected: false,
  head: EMPTY_XR_POSE,
  controller: () => DISCONNECTED_XR_CONTROLLER,
  hand: () => UNTRACKED_XR_HAND,
});

function freezeXrPose(pose: XrPoseSnapshot | undefined): XrPoseSnapshot {
  if (!pose) return EMPTY_XR_POSE;
  return Object.freeze({
    valid: pose.valid,
    position: Object.freeze([pose.position[0], pose.position[1], pose.position[2]] as const),
    quaternion: Object.freeze([
      pose.quaternion[0],
      pose.quaternion[1],
      pose.quaternion[2],
      pose.quaternion[3],
    ] as const),
  });
}

function buildXrReader(sample: XrInputSample | undefined): XrInputReader {
  if (!sample?.connected) return DISCONNECTED_XR_READER;
  const head = freezeXrPose(sample.head);
  const freezeCtrl = (c: XrControllerInputSample | undefined): XrControllerInputSample =>
    c?.connected
      ? Object.freeze({
          connected: true,
          grip: freezeXrPose(c.grip),
          aim: freezeXrPose(c.aim),
          trigger: c.trigger,
          squeeze: c.squeeze,
          thumbstick: Object.freeze([c.thumbstick[0], c.thumbstick[1]] as const),
          buttonsPressed: c.buttonsPressed,
          buttonsTouched: c.buttonsTouched,
        })
      : DISCONNECTED_XR_CONTROLLER;
  const freezeHand = (h: XrHandInputSample | undefined): XrHandInputSample =>
    h?.tracked
      ? Object.freeze({
          tracked: true,
          pinchStrength: h.pinchStrength,
          pinchPosition: Object.freeze([
            h.pinchPosition[0],
            h.pinchPosition[1],
            h.pinchPosition[2],
          ] as const),
        })
      : UNTRACKED_XR_HAND;
  const leftCtrl = freezeCtrl(sample.controllers?.left);
  const rightCtrl = freezeCtrl(sample.controllers?.right);
  const leftHand = freezeHand(sample.hands?.left);
  const rightHand = freezeHand(sample.hands?.right);
  return Object.freeze({
    connected: true,
    head,
    controller: (hand: XrInputHand) => (hand === 'left' ? leftCtrl : rightCtrl),
    hand: (hand: XrInputHand) => (hand === 'left' ? leftHand : rightHand),
  });
}

function indexBy<T, K, V>(
  samples: readonly T[] | undefined,
  keyOf: (item: T) => K,
  mapOf: (item: T) => V,
  keepFirst = false,
): Map<K, V> | undefined {
  if (!samples || samples.length === 0) return undefined;
  const index = new Map<K, V>();
  for (const sample of samples) {
    const k = keyOf(sample);
    if (keepFirst && index.has(k)) continue;
    index.set(k, mapOf(sample));
  }
  return index;
}

/**
 * Build an `InputSnapshot` from a backend sample.
 *
 * @param sample - One frame's raw input backend sample (POD).
 * @param previousSnapshot - Previous frame snapshot used to derive press/release edges
 *   when the backend did not supply explicit edge sets.
 */
const RETURN_FALSE = () => false;
const EMPTY_KEYBOARD: InputSnapshot['keyboard'] = Object.freeze({
  down: RETURN_FALSE,
  justPressed: RETURN_FALSE,
  up: RETURN_FALSE,
  downCode: RETURN_FALSE,
  justPressedCode: RETURN_FALSE,
  upCode: RETURN_FALSE,
});
const EMPTY_POINTER_EVENTS: readonly PointerPhaseEvent[] = Object.freeze([]);
const EMPTY_CAPS: Capabilities = Object.freeze({ gamepad: false, pointer: false });

function derivePressedSet(
  held: ReadonlySet<string> | undefined,
  provided: ReadonlySet<string> | undefined,
  prev: InputSnapshot | undefined,
  byCode: boolean,
): Set<string> | undefined {
  if (provided !== undefined) return provided.size > 0 ? new Set(provided) : undefined;
  if (held === undefined) return undefined;
  let out: Set<string> | undefined;
  for (const k of held) {
    const down = byCode ? prev?.keyboard.downCode(k) : prev?.keyboard.down(k);
    if (!down) {
      out ??= new Set<string>();
      out.add(k);
    }
  }
  return out;
}

function selectButtonSlot(b0: boolean, b1: boolean, b2: boolean, index: number): boolean {
  return index === 0 ? b0 : index === 1 ? b1 : index === 2 ? b2 : false;
}

function buildKeyboardReader(
  sample: InputBackendSample,
  previousSnapshot: InputSnapshot | undefined,
): InputSnapshot['keyboard'] {
  const heldKeys = sample.downKeys.size > 0 ? new Set<string>(sample.downKeys) : undefined;
  const upEdges = sample.upKeys.size > 0 ? new Set<string>(sample.upKeys) : undefined;
  // Keep previousSnapshot out of any nested closure so V8 cannot retain frame history.
  const justPressedKeys = derivePressedSet(heldKeys, sample.pressedKeys, previousSnapshot, false);
  const heldCodes =
    sample.downCodes && sample.downCodes.size > 0 ? new Set<string>(sample.downCodes) : undefined;
  const upCodeEdges =
    sample.upCodes && sample.upCodes.size > 0 ? new Set<string>(sample.upCodes) : undefined;
  const justPressedCodes = derivePressedSet(heldCodes, sample.pressedCodes, previousSnapshot, true);
  if (
    !heldKeys &&
    !upEdges &&
    !justPressedKeys &&
    !heldCodes &&
    !upCodeEdges &&
    !justPressedCodes
  ) {
    return EMPTY_KEYBOARD;
  }
  return {
    down: heldKeys ? (key: string) => heldKeys.has(key) : RETURN_FALSE,
    justPressed: justPressedKeys ? (key: string) => justPressedKeys.has(key) : RETURN_FALSE,
    up: upEdges ? (key: string) => upEdges.has(key) : RETURN_FALSE,
    downCode: heldCodes ? (code: string) => heldCodes.has(code) : RETURN_FALSE,
    justPressedCode: justPressedCodes ? (code: string) => justPressedCodes.has(code) : RETURN_FALSE,
    upCode: upCodeEdges ? (code: string) => upCodeEdges.has(code) : RETURN_FALSE,
  };
}

function readMouseButton(mouse: InputSnapshot['mouse'] | undefined, i: MouseButtonIndex): boolean {
  return mouse?.button(i) === true;
}

function resolvePressedButton(
  pBtns: readonly [boolean, boolean, boolean] | undefined,
  index: MouseButtonIndex,
  cur: boolean,
  prev: boolean,
): boolean {
  return pBtns ? pBtns[index] === true : cur && !prev;
}

function resolveReleasedButton(
  rBtns: readonly [boolean, boolean, boolean] | undefined,
  suppressRelease: boolean,
  index: MouseButtonIndex,
  cur: boolean,
  prev: boolean,
): boolean {
  return rBtns ? rBtns[index] === true : !suppressRelease && prev && !cur;
}

function buildMouseReader(
  sample: InputBackendSample,
  previousSnapshot: InputSnapshot | undefined,
): InputSnapshot['mouse'] {
  const b0 = sample.buttons[0] === true;
  const b1 = sample.buttons[1] === true;
  const b2 = sample.buttons[2] === true;
  const prevMouse = previousSnapshot?.mouse;
  const prevB0 = readMouseButton(prevMouse, 0);
  const prevB1 = readMouseButton(prevMouse, 1);
  const prevB2 = readMouseButton(prevMouse, 2);
  const pBtns = sample.pressedButtons;
  const rBtns = sample.releasedButtons;
  const pb0 = resolvePressedButton(pBtns, 0, b0, prevB0);
  const pb1 = resolvePressedButton(pBtns, 1, b1, prevB1);
  const pb2 = resolvePressedButton(pBtns, 2, b2, prevB2);
  const suppressRelease = !rBtns && sample.focusReset === true;
  const rb0 = resolveReleasedButton(rBtns, suppressRelease, 0, b0, prevB0);
  const rb1 = resolveReleasedButton(rBtns, suppressRelease, 1, b1, prevB1);
  const rb2 = resolveReleasedButton(rBtns, suppressRelease, 2, b2, prevB2);
  const movementDelta =
    sample.movementX === 0 && sample.movementY === 0
      ? EMPTY_AXIS
      : Object.freeze({ x: sample.movementX, y: sample.movementY });
  const position =
    sample.mouseX === undefined || sample.mouseY === undefined
      ? undefined
      : Object.freeze({ x: sample.mouseX, y: sample.mouseY });
  return {
    position,
    movementDelta,
    pointerLocked: sample.pointerLocked,
    button: (i) => selectButtonSlot(b0, b1, b2, i),
    justPressed: (i) => selectButtonSlot(pb0, pb1, pb2, i),
    justReleased: (i) => selectButtonSlot(rb0, rb1, rb2, i),
    wheelDelta: sample.wheelDelta,
  };
}

export function snapshotFromSample(
  sample: InputBackendSample,
  previousSnapshot?: InputSnapshot,
): InputSnapshot {
  const keyboard = buildKeyboardReader(sample, previousSnapshot);
  const mouse = buildMouseReader(sample, previousSnapshot);
  const caps =
    sample.capabilities === undefined ? EMPTY_CAPS : Object.freeze({ ...sample.capabilities });
  const pointerEvts =
    sample.pointerEvents && sample.pointerEvents.length > 0
      ? Object.freeze(sample.pointerEvents.map((event) => Object.freeze({ ...event })))
      : EMPTY_POINTER_EVENTS;
  const gamepadSlotMap = indexBy(sample.gamepads, (s) => s.index, buildGamepadReader);
  const pointers = indexBy(
    sample.pointers,
    (s) => s.pointerId,
    (s) => Object.freeze({ ...s, delta: Object.freeze({ ...s.delta }) }),
    true,
  );
  const snapshot: InputSnapshot = {
    focused: sample.focused,
    focusReset: sample.focusReset === true,
    keyboard,
    mouse,
    gamepad: (i) => gamepadSlotMap?.get(i) ?? DISCONNECTED_GAMEPAD,
    capabilities: caps,
    pointer: (id) => pointers?.get(id) ?? EMPTY_POINTER,
    pointerEvents: pointerEvts,
    xr: buildXrReader(sample.xr),
  };
  return Object.freeze(snapshot);
}

/**
 * Construct an empty snapshot for the pre-start window
 * (`engine.run()` has not yet attached a backend). Returns the full
 * multi-device shape as `snapshotFromSample`, with every accessor
 * returning `false` / `0` / zero-vector. AI users can put this into the
 * Resource store to satisfy `world.getResource(INPUT_SNAPSHOT_RESOURCE_KEY)` calls
 * in fixtures or unit tests (charter P3: empty signal is the signal).
 * The underlying 7-field POD sample contract is unchanged (D-9).
 */
export function createInputSnapshot(): InputSnapshot {
  return snapshotFromSample({ ...createEmptyInputBackendSample(), focused: false });
}
