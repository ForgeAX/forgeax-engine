// Standard DOM Event constructor hierarchy for Zero-Node Native V8 Hosts.
// All classes inherit from global `Event` so instances work natively with both
// `EventTarget.prototype.dispatchEvent` (`host.window`) and Blitz UI DOM nodes.

export interface NativeUIEventInit extends EventInit {
  readonly detail?: number;
  readonly view?: Window | null;
  readonly which?: number;
}

export class NativeUIEvent extends Event {
  readonly detail: number;
  readonly view: Window | null;
  readonly which: number;

  constructor(type: string, init?: NativeUIEventInit) {
    super(type, init);
    this.detail = Number(init?.detail ?? 0);
    this.view = init?.view ?? null;
    this.which = Number(init?.which ?? 0);
  }
}

export class NativeCustomEvent<T = unknown> extends Event {
  readonly detail: T | null;

  constructor(type: string, init?: CustomEventInit<T>) {
    super(type, init);
    this.detail = init?.detail === undefined ? null : init.detail;
  }
}

interface ModifierStateFlags {
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
}

function queryModifierState(flags: ModifierStateFlags, keyArg: string): boolean {
  switch (keyArg) {
    case 'Control':
      return flags.ctrlKey;
    case 'Shift':
      return flags.shiftKey;
    case 'Alt':
      return flags.altKey;
    case 'Meta':
      return flags.metaKey;
    default:
      return false;
  }
}

export interface NativeKeyboardEventInit extends NativeUIEventInit {
  readonly key?: string;
  readonly code?: string;
  readonly location?: number;
  readonly repeat?: boolean;
  readonly isComposing?: boolean;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
  readonly keyCode?: number;
  readonly charCode?: number;
}

export class NativeKeyboardEvent extends NativeUIEvent {
  static readonly DOM_KEY_LOCATION_STANDARD = 0;
  static readonly DOM_KEY_LOCATION_LEFT = 1;
  static readonly DOM_KEY_LOCATION_RIGHT = 2;
  static readonly DOM_KEY_LOCATION_NUMPAD = 3;

  readonly key: string;
  readonly code: string;
  readonly location: number;
  readonly repeat: boolean;
  readonly isComposing: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;
  readonly keyCode: number;
  readonly charCode: number;

  constructor(type: string, init?: NativeKeyboardEventInit) {
    const keyCode = Number(init?.keyCode ?? init?.which ?? 0);
    super(type, { ...init, which: Number(init?.which ?? keyCode) });
    this.key = String(init?.key ?? '');
    this.code = String(init?.code ?? '');
    this.location = Number(init?.location ?? 0);
    this.repeat = Boolean(init?.repeat);
    this.isComposing = Boolean(init?.isComposing);
    this.ctrlKey = Boolean(init?.ctrlKey);
    this.shiftKey = Boolean(init?.shiftKey);
    this.altKey = Boolean(init?.altKey);
    this.metaKey = Boolean(init?.metaKey);
    this.keyCode = keyCode;
    this.charCode = Number(init?.charCode ?? 0);
  }

  getModifierState(keyArg: string): boolean {
    return queryModifierState(this, keyArg);
  }
}

export interface NativeMouseEventInit extends NativeUIEventInit {
  readonly clientX?: number;
  readonly clientY?: number;
  readonly screenX?: number;
  readonly screenY?: number;
  readonly pageX?: number;
  readonly pageY?: number;
  readonly offsetX?: number;
  readonly offsetY?: number;
  readonly button?: number;
  readonly buttons?: number;
  readonly movementX?: number;
  readonly movementY?: number;
  readonly relatedTarget?: EventTarget | null;
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
}

export class NativeMouseEvent extends NativeUIEvent {
  readonly clientX: number;
  readonly clientY: number;
  readonly screenX: number;
  readonly screenY: number;
  readonly pageX: number;
  readonly pageY: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly x: number;
  readonly y: number;
  readonly button: number;
  readonly buttons: number;
  readonly movementX: number;
  readonly movementY: number;
  readonly relatedTarget: EventTarget | null;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;

  constructor(type: string, init?: NativeMouseEventInit) {
    super(type, init);
    const clientX = Number(init?.clientX ?? 0);
    const clientY = Number(init?.clientY ?? 0);
    this.clientX = clientX;
    this.clientY = clientY;
    this.x = clientX;
    this.y = clientY;
    this.screenX = Number(init?.screenX ?? clientX);
    this.screenY = Number(init?.screenY ?? clientY);
    this.pageX = Number(init?.pageX ?? clientX);
    this.pageY = Number(init?.pageY ?? clientY);
    this.offsetX = Number(init?.offsetX ?? clientX);
    this.offsetY = Number(init?.offsetY ?? clientY);
    this.button = Number(init?.button ?? 0);
    this.buttons = Number(init?.buttons ?? 0);
    this.movementX = Number(init?.movementX ?? 0);
    this.movementY = Number(init?.movementY ?? 0);
    this.relatedTarget = init?.relatedTarget ?? null;
    this.ctrlKey = Boolean(init?.ctrlKey);
    this.shiftKey = Boolean(init?.shiftKey);
    this.altKey = Boolean(init?.altKey);
    this.metaKey = Boolean(init?.metaKey);
  }

  getModifierState(keyArg: string): boolean {
    return queryModifierState(this, keyArg);
  }
}

export interface NativePointerEventInit extends NativeMouseEventInit {
  readonly pointerId?: number;
  readonly pointerType?: string;
  readonly isPrimary?: boolean;
  readonly pressure?: number;
  readonly tangentialPressure?: number;
  readonly width?: number;
  readonly height?: number;
  readonly tiltX?: number;
  readonly tiltY?: number;
  readonly twist?: number;
}

export class NativePointerEvent extends NativeMouseEvent {
  readonly pointerId: number;
  readonly pointerType: string;
  readonly isPrimary: boolean;
  readonly pressure: number;
  readonly tangentialPressure: number;
  readonly width: number;
  readonly height: number;
  readonly tiltX: number;
  readonly tiltY: number;
  readonly twist: number;

  constructor(type: string, init?: NativePointerEventInit) {
    super(type, init);
    this.pointerId = Number(init?.pointerId ?? 0);
    this.pointerType = String(init?.pointerType ?? '');
    this.isPrimary = Boolean(init?.isPrimary);
    this.pressure = Number(init?.pressure ?? 0);
    this.tangentialPressure = Number(init?.tangentialPressure ?? 0);
    this.width = Number(init?.width ?? 1);
    this.height = Number(init?.height ?? 1);
    this.tiltX = Number(init?.tiltX ?? 0);
    this.tiltY = Number(init?.tiltY ?? 0);
    this.twist = Number(init?.twist ?? 0);
  }

  getCoalescedEvents(): NativePointerEvent[] {
    return [this];
  }

  getPredictedEvents(): NativePointerEvent[] {
    return [];
  }
}

export interface NativeWheelEventInit extends NativeMouseEventInit {
  readonly deltaX?: number;
  readonly deltaY?: number;
  readonly deltaZ?: number;
  readonly deltaMode?: number;
}

export class NativeWheelEvent extends NativeMouseEvent {
  static readonly DOM_DELTA_PIXEL = 0;
  static readonly DOM_DELTA_LINE = 1;
  static readonly DOM_DELTA_PAGE = 2;

  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaZ: number;
  readonly deltaMode: number;

  constructor(type: string, init?: NativeWheelEventInit) {
    super(type, init);
    this.deltaX = Number(init?.deltaX ?? 0);
    this.deltaY = Number(init?.deltaY ?? 0);
    this.deltaZ = Number(init?.deltaZ ?? 0);
    this.deltaMode = Number(init?.deltaMode ?? 0);
  }
}

export interface NativeFocusEventInit extends NativeUIEventInit {
  readonly relatedTarget?: EventTarget | null;
}

export class NativeFocusEvent extends NativeUIEvent {
  readonly relatedTarget: EventTarget | null;

  constructor(type: string, init?: NativeFocusEventInit) {
    super(type, init);
    this.relatedTarget = init?.relatedTarget ?? null;
  }
}

export interface NativeTouchEventInit extends NativeUIEventInit {
  readonly touches?: readonly unknown[];
  readonly targetTouches?: readonly unknown[];
  readonly changedTouches?: readonly unknown[];
  readonly ctrlKey?: boolean;
  readonly shiftKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
}

export class NativeTouchEvent extends NativeUIEvent {
  readonly touches: readonly unknown[];
  readonly targetTouches: readonly unknown[];
  readonly changedTouches: readonly unknown[];
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;

  constructor(type: string, init?: NativeTouchEventInit) {
    super(type, init);
    this.touches = init?.touches ? [...init.touches] : [];
    this.targetTouches = init?.targetTouches ? [...init.targetTouches] : [];
    this.changedTouches = init?.changedTouches ? [...init.changedTouches] : [];
    this.ctrlKey = Boolean(init?.ctrlKey);
    this.shiftKey = Boolean(init?.shiftKey);
    this.altKey = Boolean(init?.altKey);
    this.metaKey = Boolean(init?.metaKey);
  }
}

export interface NativeInputEventInit extends NativeUIEventInit {
  readonly data?: string | null;
  readonly inputType?: string;
  readonly isComposing?: boolean;
  readonly dataTransfer?: unknown;
}

export class NativeInputEvent extends NativeUIEvent {
  readonly data: string | null;
  readonly inputType: string;
  readonly isComposing: boolean;
  readonly dataTransfer: unknown;

  constructor(type: string, init?: NativeInputEventInit) {
    super(type, init);
    this.data = init?.data === undefined ? null : init.data;
    this.inputType = String(init?.inputType ?? '');
    this.isComposing = Boolean(init?.isComposing);
    this.dataTransfer = init?.dataTransfer ?? null;
  }
}

export interface NativeDomEventConstructors {
  readonly Event: typeof Event;
  readonly CustomEvent: unknown;
  readonly UIEvent: unknown;
  readonly KeyboardEvent: unknown;
  readonly MouseEvent: unknown;
  readonly PointerEvent: unknown;
  readonly WheelEvent: unknown;
  readonly FocusEvent: unknown;
  readonly TouchEvent: unknown;
  readonly InputEvent: unknown;
}

const DEFAULT_DOM_EVENT_CONSTRUCTORS: readonly (readonly [
  keyof Omit<NativeDomEventConstructors, 'Event'>,
  unknown,
])[] = [
  ['CustomEvent', NativeCustomEvent],
  ['UIEvent', NativeUIEvent],
  ['KeyboardEvent', NativeKeyboardEvent],
  ['MouseEvent', NativeMouseEvent],
  ['PointerEvent', NativePointerEvent],
  ['WheelEvent', NativeWheelEvent],
  ['FocusEvent', NativeFocusEvent],
  ['TouchEvent', NativeTouchEvent],
  ['InputEvent', NativeInputEvent],
];

/**
 * Ensures all standard DOM Event constructors are installed on `target` (preserving any
 * existing compliant host constructor) and returns the resolved constructor set.
 */
export function installNativeDomEventConstructors(
  target: Record<string, unknown>,
): NativeDomEventConstructors {
  const resolved: Record<string, unknown> = { Event };
  for (const [name, fallback] of DEFAULT_DOM_EVENT_CONSTRUCTORS) {
    const ctor = typeof target[name] === 'function' ? target[name] : fallback;
    target[name] = ctor;
    resolved[name] = ctor;
  }
  return resolved as unknown as NativeDomEventConstructors;
}
