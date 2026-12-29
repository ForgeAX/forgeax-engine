import { type BlitzDocument, isInert, UiDomError, UiElement, UiEvent, type UiNode } from './dom.js';
import { UiDragSession } from './drag.js';

/** Logical viewport coordinates, independent of the display drawing-buffer scale. */
export interface UiPointerInput {
  readonly phase: 'down' | 'move' | 'up' | 'cancel';
  readonly pointerId: number;
  readonly x: number;
  readonly y: number;
  readonly pointerType?: 'touch' | 'mouse' | 'pen';
  readonly pressure?: number;
}
export interface UiKeyInput {
  readonly type: 'keydown' | 'keyup';
  readonly key: string;
  readonly code?: string;
  readonly repeat?: boolean;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
  /** Native keyboard editing. Text is already interpreted by the platform. */
  readonly nativeText?: { readonly text?: string };
}
export interface UiWheelInput {
  readonly x: number;
  readonly y: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly metaKey?: boolean;
}

/** A wheel event for native DOM hosts, with deltas expressed in CSS pixels by default. */
export class UiWheelEvent extends UiEvent {
  static readonly DOM_DELTA_PIXEL = 0;
  static readonly DOM_DELTA_LINE = 1;
  static readonly DOM_DELTA_PAGE = 2;
  readonly clientX: number;
  readonly clientY: number;
  readonly deltaX: number;
  readonly deltaY: number;
  readonly deltaZ: number;
  readonly deltaMode: number;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly metaKey: boolean;

  constructor(
    type: string,
    init: Omit<WheelEventInit, 'relatedTarget'> & { timeStamp?: number } = {},
  ) {
    super(type, init);
    this.clientX = init.clientX ?? 0;
    this.clientY = init.clientY ?? 0;
    this.deltaX = init.deltaX ?? 0;
    this.deltaY = init.deltaY ?? 0;
    this.deltaZ = init.deltaZ ?? 0;
    this.deltaMode = init.deltaMode ?? UiWheelEvent.DOM_DELTA_PIXEL;
    this.shiftKey = init.shiftKey ?? false;
    this.ctrlKey = init.ctrlKey ?? false;
    this.altKey = init.altKey ?? false;
    this.metaKey = init.metaKey ?? false;
  }
}
export interface UiTextEditor {
  readonly value: string;
  readonly type: string;
  readonly multiline: boolean;
  readonly maxLength: number;
}
/** Native providers supply facts; the document owns defaults, focus, values and validation. */
export interface BlitzUiInput {
  pointer(event: UiPointerInput): boolean;
  wheel(event: UiWheelInput): boolean;
  key(event: UiKeyInput): boolean;
  text(value: string): void;
  /** Commit an accepted edit without submitting a form or changing DOM focus. */
  commitText(): void;
  confirm(): void;
  /** Revoke contacts; display-only changes may retain the document's editing focus. */
  cancel(options?: { readonly preserveFocus?: boolean; readonly silent?: boolean }): void;
  focusedText(): UiTextEditor | null;
  subscribeFocus(listener: () => void): () => void;
  /** Explicit user activation of an editable control; focus alone is not an edit request. */
  subscribeTextEdit(listener: () => void): () => void;
  ownsInput(): boolean;
}
/** Text composition handled by an operating system desktop IME. */
export interface BlitzDesktopInput extends BlitzUiInput {
  composition(event: {
    readonly kind: 'preedit' | 'commit' | 'cancel';
    readonly text?: string;
  }): void;
  focusedTextArea(): readonly [number, number, number, number] | null;
}
interface Contact {
  readonly target: UiElement;
  readonly pointerType: 'touch' | 'mouse' | 'pen';
  readonly isPrimary: boolean;
  readonly startX: number;
  readonly startY: number;
  readonly panAxes: number;
  readonly clickCount: number;
  x: number;
  y: number;
  scrolling: boolean;
  cancelled: boolean;
  capturedBy: UiElement | null;
  ending?: boolean;
  rangeValue?: string;
  select?: boolean;
  numberStep?: boolean;
  draggable?: UiElement;
  drag?: UiDragSession;
}
interface ClickRecord {
  readonly target: UiElement;
  readonly x: number;
  readonly y: number;
  readonly time: number;
  readonly count: number;
  readonly pointerType: 'touch' | 'mouse' | 'pen';
}
const DOUBLE_CLICK_MS = 500;
const MOUSE_DRAG_DISTANCE = 6;
const TOUCH_SCROLL_SLOP = 12;
const TOUCH_TAP_SLOP = 20;
const MOUSE_DOUBLE_CLICK_DISTANCE = 8;
const TOUCH_DOUBLE_CLICK_DISTANCE = 32;
function parent(node: UiNode): UiNode | null {
  return (
    node.parentNode ??
    (node.nodeType === 11 ? ((node as unknown as { host?: UiElement }).host ?? null) : null)
  );
}
function parentElement(node: UiNode): UiElement | null {
  let next = parent(node);
  while (next && !(next instanceof UiElement)) next = parent(next);
  return next as UiElement | null;
}
class UiPointerEvent extends UiEvent {
  readonly pointerId: number;
  readonly pointerType: 'touch' | 'mouse' | 'pen';
  readonly clientX: number;
  readonly clientY: number;
  readonly pageX: number;
  readonly pageY: number;
  readonly button: number;
  readonly buttons: number;
  readonly pressure: number;
  readonly isPrimary: boolean;
  readonly detail: number;

  constructor(
    type: string,
    bubbles: boolean,
    cancelable: boolean,
    timeStamp: number,
    pointerId: number,
    pointerType: 'touch' | 'mouse' | 'pen',
    x: number,
    y: number,
    button: number,
    buttons: number,
    pressure: number,
    isPrimary: boolean,
    detail = 0,
  ) {
    super(type);
    (this as { bubbles: boolean }).bubbles = bubbles;
    (this as { cancelable: boolean }).cancelable = cancelable;
    (this as { composed: boolean }).composed = bubbles;
    (this as { timeStamp: number }).timeStamp = timeStamp;
    this.pointerId = pointerId;
    this.pointerType = pointerType;
    this.clientX = x;
    this.clientY = y;
    this.pageX = x;
    this.pageY = y;
    this.button = button;
    this.buttons = buttons;
    this.pressure = pressure;
    this.isPrimary = isPrimary;
    this.detail = detail;
  }
}

function dispatch(
  target: UiElement,
  type: string,
  properties?: object,
  cancelable = true,
  bubbles = true,
): boolean {
  if (target.realm.isDisposed) return false;
  const event = new UiEvent(type);
  (event as { bubbles: boolean }).bubbles = bubbles;
  (event as { cancelable: boolean }).cancelable = cancelable;
  (event as { composed: boolean }).composed = bubbles;
  (event as { timeStamp: number }).timeStamp = target.realm.time;
  if (properties !== undefined) Object.assign(event, properties);
  const accepted = target.dispatchEvent(event);
  return accepted && !target.realm.isDisposed;
}
function isButton(node: UiElement): boolean {
  return (
    node.localName === 'button' ||
    (node.localName === 'input' && ['button', 'submit', 'reset'].includes(node.type))
  );
}
function isEditor(node: UiElement | null): node is UiElement {
  return (
    node !== null &&
    !node.disabled &&
    !node.readOnly &&
    (node.localName === 'textarea' ||
      (node.localName === 'input' &&
        ![
          'button',
          'submit',
          'reset',
          'hidden',
          'checkbox',
          'radio',
          'file',
          'range',
          'color',
        ].includes(node.type)))
  );
}

let graphemes: Intl.Segmenter | undefined;

function characterAt(text: string, index: number): { index: number; segment: string } | undefined {
  if (index < 0 || index >= text.length) return undefined;
  if (typeof Intl.Segmenter === 'function') {
    graphemes ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    return graphemes.segment(text).containing(index);
  }
  let start = 0;
  for (const segment of text) {
    if (start + segment.length > index) return { index: start, segment };
    start += segment.length;
  }
  return undefined;
}

function previousBoundary(text: string, caret: number): number {
  return characterAt(text, caret - 1)?.index ?? 0;
}

function nextBoundary(text: string, caret: number): number {
  const part = characterAt(text, caret);
  return part === undefined ? text.length : part.index + part.segment.length;
}

export class BlitzInput implements BlitzDesktopInput {
  private readonly contacts = new Map<number, Contact>();
  private readonly listeners = new Set<() => void>();
  private readonly editListeners = new Set<() => void>();
  private focused: UiElement | null = null;
  private editor: UiElement | null = null;
  private committedValue = '';
  private compositionOwner: UiElement | undefined;
  private spaceTarget: UiElement | null = null;
  private mouseHoverTarget: UiElement | null = null;
  private lastClick: ClickRecord | null = null;
  private disposed = false;
  private disposing = false;
  constructor(private readonly dom: BlitzDocument) {
    dom.focusListeners.add(this.focusChanged);
    dom.formResetListeners.add(this.formReset);
    dom.pointerCapture = {
      set: (element, pointerId) => this.setPointerCapture(element, pointerId),
      release: (element, pointerId) => this.releasePointerCapture(element, pointerId),
      has: (element, pointerId) => this.hasPointerCapture(element, pointerId),
    };
    this.focusChanged();
  }
  private captureEventProps(pointerId: number, contact: Contact) {
    return {
      pointerId,
      pointerType: contact.pointerType,
      clientX: contact.x,
      clientY: contact.y,
      pageX: contact.x,
      pageY: contact.y,
      isPrimary: contact.isPrimary,
    };
  }
  private setPointerCapture(element: UiElement, pointerId: number): void {
    if (this.disposed) return;
    const contact = this.contacts.get(pointerId);
    if (!contact) throw new UiDomError('setPointerCapture', 'NotFoundError');
    if (!element.isConnected || isInert(element))
      throw new UiDomError('setPointerCapture', 'InvalidStateError');
    const previous = contact.capturedBy;
    if (previous === element) return;
    contact.capturedBy = element;
    const props = this.captureEventProps(pointerId, contact);
    if (previous?.isConnected) dispatch(previous, 'lostpointercapture', props, false);
    if (!this.disposed && contact.capturedBy === element && element.isConnected)
      dispatch(element, 'gotpointercapture', props, false);
  }
  private releasePointerCapture(element: UiElement, pointerId: number): void {
    if (this.disposed) return;
    const contact = this.contacts.get(pointerId);
    if (!contact) throw new UiDomError('releasePointerCapture', 'NotFoundError');
    if (contact.capturedBy !== element) return;
    contact.capturedBy = null;
    if (element.isConnected)
      dispatch(element, 'lostpointercapture', this.captureEventProps(pointerId, contact), false);
  }
  private hasPointerCapture(element: UiElement, pointerId: number): boolean {
    if (this.disposed) return false;
    const contact = this.contacts.get(pointerId);
    return contact?.capturedBy === element && element.isConnected && !isInert(element);
  }
  private resolveActiveTarget(contact: Contact): UiElement {
    const captured = contact.capturedBy;
    if (captured) {
      if (captured.isConnected && !isInert(captured)) return captured;
      contact.capturedBy = null;
    }
    return contact.target;
  }
  private releaseImplicitCapture(pointerId: number, contact: Contact): void {
    const captured = contact.capturedBy;
    if (!captured) return;
    contact.capturedBy = null;
    if (!this.disposed && captured.isConnected)
      dispatch(captured, 'lostpointercapture', this.captureEventProps(pointerId, contact), false);
  }
  private readonly formReset = (form: UiElement): void => {
    const editor = this.editor;
    if (
      !this.disposed &&
      editor &&
      this.dom.read('input.reset.form', (core) => core.form_owner(editor.coreId)) === form.coreId
    )
      this.committedValue = editor.value;
  };
  private readonly focusChanged = (): void => {
    if (this.disposed) return;
    for (const contact of this.contacts.values()) {
      if (isInert(contact.target)) contact.cancelled = true;
    }
    const focused = this.dom.focused();
    const editor = isEditor(focused) ? focused : null;
    if (focused === this.focused && editor === this.editor) return;
    const previous = this.editor;
    const committed = this.committedValue;
    const previousFocus = this.focused;
    if (previousFocus?.localName === 'select')
      this.dom.read('input.select.close', (core) => core.select_close(previousFocus.coreId));
    this.focused = focused;
    this.editor = editor;
    this.committedValue = editor?.value ?? '';
    this.endComposition('');
    this.spaceTarget = null;
    if (previous?.isConnected && previous.value !== committed)
      dispatch(previous, 'change', {}, false);
    for (const listener of [...this.listeners]) {
      if (this.disposed) return;
      if (this.listeners.has(listener)) listener();
    }
  };
  private hit(x: number, y: number): UiElement | null {
    const id = this.dom.read('input.hit', (core) => core.hit(x, y));
    if (id === 0n) return null;
    let node = this.dom.wrap(id);
    while (node.nodeType !== 1 && node.parentNode) node = node.parentNode;
    if (!(node instanceof UiElement) || isInert(node)) return null;
    if (node.localName === 'html' || node.localName === 'body') return null;
    // A listener-free <canvas> directly under <body> is the background gameplay surface;
    // canvases with DOM listeners or nested inside UI containers stay interactive.
    if (
      node.localName === 'canvas' &&
      node.parentNode === this.dom.root.body &&
      !this.dom.listenerNodes.has(node)
    ) {
      return null;
    }
    return node;
  }
  private pointerProperties(event: UiPointerInput, contact?: Contact) {
    const pointerType = contact?.pointerType ?? event.pointerType ?? 'touch';
    const isPrimary =
      contact !== undefined
        ? contact.isPrimary
        : pointerType === 'mouse' || this.contacts.size === 0;
    return {
      pointerId: event.pointerId,
      pointerType,
      clientX: event.x,
      clientY: event.y,
      pageX: event.x,
      pageY: event.y,
      button: 0,
      buttons: event.phase === 'up' || event.phase === 'cancel' ? 0 : 1,
      pressure: event.phase === 'up' || event.phase === 'cancel' ? 0 : (event.pressure ?? 0.5),
      isPrimary,
    };
  }
  private setHover(target: UiElement | null, position?: { x: number; y: number }): void {
    const id = target?.coreId ?? 0n;
    this.dom.read('input.hover', (core) => {
      const binding = core as typeof core & {
        set_hover_at?: (id: bigint, x: number, y: number) => void;
      };
      if (position && target?.localName === 'input' && binding.set_hover_at)
        binding.set_hover_at(id, position.x, position.y);
      else core.set_hover(id);
    });
    this.dom.bumpVisualStyleEpoch();
  }
  private updateMouseHover(
    target: UiElement | null,
    properties: object,
    position?: { x: number; y: number },
  ): void {
    const previous = this.mouseHoverTarget;
    if (previous !== target || target?.localName === 'input') this.setHover(target, position);
    if (previous === target) return;
    this.mouseHoverTarget = target;
    const path = (start: UiElement | null) => {
      const nodes: UiElement[] = [];
      for (let node = start; node; node = parentElement(node)) nodes.push(node);
      return nodes;
    };
    const oldPath = path(previous);
    const newPath = path(target);
    while (oldPath.length && newPath.length && oldPath.at(-1) === newPath.at(-1)) {
      oldPath.pop();
      newPath.pop();
    }
    newPath.reverse();
    const leaving = { ...properties, relatedTarget: target };
    const entering = { ...properties, relatedTarget: previous };
    for (const prefix of ['pointer', 'mouse']) {
      if (previous?.isConnected) dispatch(previous, `${prefix}out`, leaving);
      for (const node of oldPath) {
        if (node.isConnected) dispatch(node, `${prefix}leave`, leaving, false, false);
      }
      if (target?.isConnected) dispatch(target, `${prefix}over`, entering);
      for (const node of newPath) {
        if (node.isConnected) dispatch(node, `${prefix}enter`, entering, false, false);
      }
    }
  }
  private syncMouseHover(
    event: UiPointerInput,
    contact: Contact | undefined,
    hit: UiElement | null,
  ): boolean {
    if (event.pointerType !== 'mouse') return true;
    if (event.phase === 'cancel') {
      this.updateMouseHover(null, this.pointerProperties(event));
      return !this.disposed && !this.dom.isDisposed;
    }
    const target = contact?.capturedBy?.isConnected ? contact.capturedBy : hit;
    const properties = {
      ...this.pointerProperties(event),
      button: -1,
      buttons: contact ? 1 : 0,
      pressure: contact ? 0.5 : 0,
      isPrimary: true,
    };
    this.updateMouseHover(target, properties, event);
    if (this.disposed || this.dom.isDisposed) return false;
    if (!contact && event.phase === 'move' && hit?.isConnected) {
      dispatch(hit, 'pointermove', properties);
      dispatch(hit, 'mousemove', properties);
    }
    return true;
  }
  private resolvePointerHit(event: UiPointerInput, contact: Contact | undefined): UiElement | null {
    const skipHit =
      event.pointerType !== 'mouse' &&
      (event.phase === 'cancel' ||
        (event.phase === 'move' &&
          (contact === undefined || (!contact.drag && !contact.draggable))) ||
        (event.phase === 'up' &&
          (contact === undefined ||
            (!contact.drag &&
              (!contact.isPrimary ||
                contact.cancelled ||
                contact.scrolling ||
                Math.hypot(event.x - contact.startX, event.y - contact.startY) >
                  TOUCH_TAP_SLOP)))));
    return skipHit ? null : this.hit(event.x, event.y);
  }
  pointer(event: UiPointerInput): boolean {
    if (this.disposed) return false;
    if (
      !Number.isFinite(event.x) ||
      !Number.isFinite(event.y) ||
      !Number.isSafeInteger(event.pointerId)
    )
      throw new TypeError('UI pointer coordinates and identity must be finite');
    const contact = this.contacts.get(event.pointerId);
    if (
      event.pointerType === 'mouse' &&
      !contact &&
      this.scrollbarPointer(event.phase, event.x, event.y)
    ) {
      this.updateMouseHover(null, this.pointerProperties(event));
      return true;
    }
    const hit = this.resolvePointerHit(event, contact);
    if (!this.syncMouseHover(event, contact, hit)) return false;
    if (event.phase === 'down') return this.pointerDown(event, hit?.isConnected ? hit : null);
    if (!contact || contact.ending) return false;
    const activeTarget = this.resolveActiveTarget(contact);
    if (event.phase === 'move') {
      this.handlePointerMove(event, contact, activeTarget, hit);
      return true;
    }
    const properties = this.pointerProperties(event, contact);
    if (!activeTarget.isConnected || isInert(activeTarget)) contact.cancelled = true;
    this.pointerEnd(event, contact, hit, properties);
    return true;
  }
  private handlePointerMove(
    event: UiPointerInput,
    contact: Contact,
    activeTarget: UiElement,
    hit: UiElement | null,
  ): void {
    if (contact.drag) {
      if (!activeTarget.isConnected || isInert(activeTarget)) contact.cancelled = true;
      contact.x = event.x;
      contact.y = event.y;
      contact.drag.move(hit, event);
      return;
    }
    if (!activeTarget.isConnected) contact.cancelled = true;
    if (contact.cancelled || contact.scrolling) {
      contact.x = event.x;
      contact.y = event.y;
      if (
        contact.rangeValue !== undefined &&
        !contact.cancelled &&
        !contact.target.disabled &&
        !isInert(activeTarget)
      ) {
        this.rangePointer(contact.target, event.x, event.y);
      }
      return;
    }
    this.pointerMoveDirect(event, contact, activeTarget, hit);
  }
  private resolveClickCount(x: number, y: number, pointerType: 'touch' | 'mouse' | 'pen'): number {
    const last = this.lastClick;
    if (!last || last.pointerType !== pointerType) return 1;
    const dt = this.dom.time - last.time;
    const maxDistance =
      pointerType === 'mouse' ? MOUSE_DOUBLE_CLICK_DISTANCE : TOUCH_DOUBLE_CLICK_DISTANCE;
    if (dt < 0 || dt > DOUBLE_CLICK_MS || Math.hypot(x - last.x, y - last.y) > maxDistance)
      return 1;
    return last.count + 1;
  }
  private commonConnectedAncestor(a: UiElement, b: UiElement): UiElement | null {
    if (a === b) return a.isConnected ? a : null;
    const ancestors = new Set<UiElement>();
    for (let node: UiElement | null = a; node; node = parentElement(node)) {
      if (node.isConnected) ancestors.add(node);
    }
    for (let node: UiElement | null = b; node; node = parentElement(node)) {
      if (node.isConnected && ancestors.has(node)) return node;
    }
    return b.isConnected ? b : null;
  }
  private hasActivePointerType(pointerType: 'touch' | 'mouse' | 'pen'): boolean {
    for (const active of this.contacts.values()) {
      if (active.pointerType === pointerType) return true;
    }
    return false;
  }
  private pointerDown(event: UiPointerInput, hit: UiElement | null): boolean {
    if (this.contacts.has(event.pointerId)) return true;
    if (!hit) {
      this.lastClick = null;
      this.dom.focus(null);
      return false;
    }
    const pointerType = event.pointerType ?? 'touch';
    const isPrimary = pointerType === 'mouse' || !this.hasActivePointerType(pointerType);
    const clickCount = isPrimary ? this.resolveClickCount(event.x, event.y, pointerType) : 1;
    const contact: Contact = {
      target: hit,
      pointerType,
      isPrimary,
      startX: event.x,
      startY: event.y,
      panAxes:
        event.pointerType === 'mouse'
          ? 0
          : this.dom.read('input.touchAction', (core) => core.touch_pan_axes(hit.coreId)),
      clickCount,
      x: event.x,
      y: event.y,
      scrolling: false,
      cancelled: false,
      capturedBy: null,
    };
    this.contacts.set(event.pointerId, contact);
    if (event.pointerType !== 'mouse' && isPrimary) this.setHover(hit, event);
    if (isPrimary) {
      this.dom.read('input.active', (core) => core.set_active(hit.coreId));
      this.dom.bumpVisualStyleEpoch();
    }
    const properties = this.pointerProperties(event, contact);
    const pointerAccepted = dispatch(hit, 'pointerdown', { ...properties, detail: 0 });
    if (pointerAccepted && !isInert(hit)) {
      const mouseAccepted =
        !isPrimary ||
        (dispatch(hit, 'mousedown', { ...properties, detail: clickCount }) && !isInert(hit));
      if (mouseAccepted) this.pointerActivate(event, contact);
    }
    return true;
  }
  /** Default press action after accepted pointerdown/mousedown: focus, then control state. */
  private pointerActivate(event: UiPointerInput, contact: Contact): void {
    const hit = contact.target;
    let focus: UiElement | null = hit;
    while (focus && focus.tabIndex < 0) focus = parentElement(focus);
    if (focus && !focus.disabled) focus.focus(undefined, 'pointer');
    else this.dom.focus(null);
    if (this.disposed) return;
    if (contact.pointerType === 'mouse') {
      let candidate: UiElement | null = hit;
      while (candidate && !candidate.draggable) candidate = parentElement(candidate);
      if (candidate && !candidate.disabled) contact.draggable = candidate;
    }
    if (hit.localName === 'input' && hit.type === 'range' && !hit.disabled) {
      contact.rangeValue = hit.value;
      this.rangePointer(hit, event.x, event.y);
    } else if (hit.localName === 'input' && hit.type === 'number' && isEditor(hit)) {
      const direction = this.dom.read('input.number.hit', (core) =>
        core.number_stepper_hit(hit.coreId, event.x, event.y),
      );
      if (direction) {
        contact.numberStep = true;
        this.numberStep(hit, direction);
      }
    } else if (hit.localName === 'select' && !hit.disabled) {
      contact.select = true;
    }
  }
  private tryStartPointerDrag(
    contact: Contact,
    activeTarget: UiElement,
    hit: UiElement | null,
    event: UiPointerInput,
    pointerId: number,
    pointerType: 'touch' | 'mouse' | 'pen',
    x: number,
    y: number,
    pressure: number,
    isPrimary: boolean,
  ): boolean {
    const source = contact.draggable;
    delete contact.draggable;
    if (!source?.isConnected || isInert(source)) return false;
    const drag = new UiDragSession(source);
    if (
      drag.start({ x: contact.startX, y: contact.startY }) &&
      !this.disposed &&
      source.isConnected
    ) {
      contact.drag = drag;
      this.lastClick = null;
      dispatch(
        activeTarget,
        'pointercancel',
        {
          pointerId,
          pointerType,
          clientX: x,
          clientY: y,
          pageX: x,
          pageY: y,
          button: 0,
          buttons: 1,
          pressure,
          isPrimary,
        },
        false,
      );
      if (this.disposed || this.dom.isDisposed) return true;
      this.dom.read('input.active', (core) => core.set_active(0n));
      this.dom.bumpVisualStyleEpoch();
      drag.move(hit, event);
    }
    return true;
  }
  private scrollContactOnMove(
    contact: Contact,
    activeTarget: UiElement,
    dx: number,
    dy: number,
    pointerId: number,
    pointerType: 'touch' | 'mouse' | 'pen',
    x: number,
    y: number,
    pressure: number,
    isPrimary: boolean,
  ): void {
    if (contact.panAxes === 0) return;
    const changed = this.scroll(
      contact.target,
      contact.panAxes & 1 ? dx : 0,
      contact.panAxes & 2 ? dy : 0,
    );
    if (this.disposed) return;
    if (changed && !contact.scrolling) {
      contact.scrolling = true;
      this.lastClick = null;
      dispatch(
        activeTarget,
        'pointercancel',
        {
          pointerId,
          pointerType,
          clientX: x,
          clientY: y,
          pageX: x,
          pageY: y,
          button: 0,
          buttons: 1,
          pressure,
          isPrimary,
        },
        false,
      );
      if (this.disposed) return;
      this.dom.read('input.active', (core) => core.set_active(0n));
      this.dom.bumpVisualStyleEpoch();
    }
  }
  private pointerMoveDirect(
    event: UiPointerInput,
    contact: Contact,
    activeTarget: UiElement,
    hit: UiElement | null,
  ): void {
    const pointerId = event.pointerId;
    const x = event.x;
    const y = event.y;
    const dx = contact.x - x,
      dy = contact.y - y;
    contact.x = x;
    contact.y = y;
    const pointerType = contact.pointerType;
    const pressure = event.pressure ?? 0.5;
    const isPrimary = contact.isPrimary;
    const moveEvent = new UiPointerEvent(
      'pointermove',
      true,
      true,
      activeTarget.realm.time,
      pointerId,
      pointerType,
      x,
      y,
      0,
      1,
      pressure,
      isPrimary,
    );
    const outcome = activeTarget.realm.isDisposed
      ? 'cancelled'
      : activeTarget.dispatchEventWithInertCheck(moveEvent);
    if (outcome === 'inert') contact.cancelled = true;
    if (this.disposed) return;
    if (contact.rangeValue !== undefined) {
      if (!contact.cancelled && !contact.target.disabled) this.rangePointer(contact.target, x, y);
      return;
    }
    if (contact.select || contact.numberStep || contact.capturedBy !== null) return;
    const moveSlop = pointerType === 'mouse' ? MOUSE_DRAG_DISTANCE : TOUCH_SCROLL_SLOP;
    const moved = Math.hypot(x - contact.startX, y - contact.startY) > moveSlop;
    if (contact.cancelled || !moved) return;
    if (contact.draggable) {
      this.tryStartPointerDrag(
        contact,
        activeTarget,
        hit,
        event,
        pointerId,
        pointerType,
        x,
        y,
        pressure,
        isPrimary,
      );
      return;
    }
    if (contact.panAxes !== 0) {
      this.scrollContactOnMove(
        contact,
        activeTarget,
        dx,
        dy,
        pointerId,
        pointerType,
        x,
        y,
        pressure,
        isPrimary,
      );
    }
  }
  private syncRemainingActiveState(
    endedPointerId: number,
    endedPointerType: Contact['pointerType'],
  ): void {
    let remainingActive: Contact | undefined;
    let remainingNonMouse: Contact | undefined;
    for (const [id, other] of this.contacts) {
      if (id === endedPointerId || other.ending || other.cancelled || other.scrolling || other.drag)
        continue;
      remainingActive ??= other;
      if (other.pointerType !== 'mouse') remainingNonMouse ??= other;
    }
    this.dom.read('input.active', (core) => core.set_active(remainingActive?.target.coreId ?? 0n));
    if (endedPointerType !== 'mouse') {
      this.dom.read('input.hover', (core) =>
        core.set_hover(remainingNonMouse?.target.coreId ?? 0n),
      );
    }
    this.dom.bumpVisualStyleEpoch();
  }
  private pointerEnd(
    event: UiPointerInput,
    contact: Contact,
    hit: UiElement | null,
    properties: object,
  ): void {
    contact.ending = true;
    try {
      this.syncRemainingActiveState(event.pointerId, contact.pointerType);
      if (contact.drag) {
        contact.drag.end(event.phase === 'up' && !contact.cancelled ? hit : null, event);
      } else if (!contact.cancelled && !contact.scrolling) {
        if (event.phase === 'up') {
          this.pointerUp(event, contact, hit, properties);
        } else {
          dispatch(this.resolveActiveTarget(contact), 'pointercancel', properties, false);
          if (!this.disposed && contact.select)
            this.dom.read('input.select.close', (core) => core.select_close(contact.target.coreId));
        }
      }
    } finally {
      this.contacts.delete(event.pointerId);
      this.releaseImplicitCapture(event.pointerId, contact);
    }
  }
  private resolveClickTarget(
    event: UiPointerInput,
    contact: Contact,
    hit: UiElement | null,
  ): UiElement | null {
    const distance = Math.hypot(event.x - contact.startX, event.y - contact.startY);
    if (contact.pointerType !== 'mouse' && distance > TOUCH_TAP_SLOP) return null;
    const clickTarget = hit ? this.commonConnectedAncestor(contact.target, hit) : null;
    if (
      !clickTarget ||
      clickTarget.localName === 'html' ||
      clickTarget.localName === 'body' ||
      isInert(clickTarget)
    ) {
      return null;
    }
    return clickTarget;
  }
  private pointerUp(
    event: UiPointerInput,
    contact: Contact,
    hit: UiElement | null,
    properties: object,
  ): void {
    const activeTarget = this.resolveActiveTarget(contact);
    const pointerAccepted = dispatch(activeTarget, 'pointerup', { ...properties, detail: 0 }, true);
    if (this.disposed) return;
    const mouseAccepted =
      !contact.isPrimary ||
      dispatch(activeTarget, 'mouseup', {
        ...properties,
        detail: contact.clickCount,
      });
    if (this.disposed) return;
    if (contact.rangeValue !== undefined && contact.target.value !== contact.rangeValue)
      dispatch(contact.target, 'change', {}, false);
    if (contact.numberStep) this.commitText();
    if (this.disposed || !contact.isPrimary) return;
    const clickTarget = this.resolveClickTarget(event, contact, hit);
    if (!clickTarget) {
      this.lastClick = null;
      return;
    }
    const pressAccepted = pointerAccepted && mouseAccepted;
    const clickAccepted = this.click(contact, clickTarget, properties, pressAccepted);
    if (
      contact.select &&
      contact.target.isConnected &&
      !contact.target.disabled &&
      pressAccepted &&
      clickAccepted
    )
      this.selectPointer(contact.target, event.x, event.y);
  }
  private dispatchDoubleClick(
    contact: Contact,
    clickTarget: UiElement,
    previousTarget: UiElement | null,
    properties: object,
  ): boolean {
    if (this.dom.isDisposed || contact.clickCount < 2 || contact.clickCount % 2 !== 0) return true;
    const dblTarget = previousTarget
      ? this.commonConnectedAncestor(previousTarget, clickTarget)
      : clickTarget.isConnected
        ? clickTarget
        : null;
    if (!dblTarget || dblTarget.closest('button:disabled,input:disabled,select:disabled')) {
      return true;
    }
    dispatch(dblTarget, 'dblclick', { ...properties, button: 0, buttons: 0, detail: 2 });
    return !this.disposed;
  }
  /**
   * Click an enabled released contact and request a text edit for its accepted editor.
   * False when the click was cancelled or disposal interrupted it.
   */
  private click(
    contact: Contact,
    clickTarget: UiElement,
    properties: object,
    pressAccepted: boolean,
  ): boolean {
    if (clickTarget.closest('button:disabled,input:disabled,select:disabled')) return true;
    const previousTarget = this.lastClick?.target ?? null;
    const clickAccepted = dispatch(clickTarget, 'click', {
      ...properties,
      detail: contact.clickCount,
    });
    if (this.disposed) return false;
    this.lastClick = {
      target: clickTarget,
      x: contact.x,
      y: contact.y,
      time: this.dom.time,
      count: contact.clickCount,
      pointerType: contact.pointerType,
    };
    if (!this.dispatchDoubleClick(contact, clickTarget, previousTarget, properties)) return false;
    const label = clickTarget.closest('label');
    const editor = isEditor(clickTarget) ? clickTarget : (label?.control ?? null);
    if (
      pressAccepted &&
      clickAccepted &&
      !contact.numberStep &&
      isEditor(editor) &&
      this.dom.focused() === editor
    )
      for (const listener of [...this.editListeners]) {
        if (this.disposed) return false;
        if (this.editListeners.has(listener)) listener();
      }
    return clickAccepted;
  }
  private numberStep(target: UiElement, direction: number): void {
    if (!isEditor(target) || !target.isConnected || isInert(target)) return;
    if (
      !dispatch(target, 'beforeinput', { inputType: 'insertText', data: null, isComposing: false })
    )
      return;
    if (!isEditor(target) || !target.isConnected || isInert(target)) return;
    const previous = target.value;
    this.dom.read('input.number.step', (core) => core.number_step(target.coreId, direction));
    if (target.value !== previous) dispatch(target, 'input', {}, false);
  }
  private rangePointer(target: UiElement, x: number, y: number): void {
    const previous = target.value;
    this.dom.read('input.range', (core) => core.range_pointer(target.coreId, x, y));
    if (target.value !== previous) dispatch(target, 'input', {}, false);
  }
  private selectChanged(target: UiElement): void {
    target.dispatchEvent(new UiEvent('input', { bubbles: true, composed: true }));
    if (!this.disposed) target.dispatchEvent(new UiEvent('change', { bubbles: true }));
  }
  private selectPointer(target: UiElement, x: number, y: number): void {
    if (
      this.dom.read('input.select.pointer', (core) =>
        core.select_pointer(target.coreId, x, y, true),
      )
    )
      this.selectChanged(target);
  }
  private dispatchScroll(targets: BigUint64Array): void {
    for (const id of targets) {
      if (this.disposed) break;
      this.dom.wrap(id).dispatchEvent(new UiEvent('scroll'));
    }
  }
  private scrollbarPointer(phase: UiPointerInput['phase'], x: number, y: number): boolean {
    const changed = this.dom.read('input.scrollbar', (core) => {
      const native = core as typeof core & {
        scrollbar_pointer?: (
          phase: UiPointerInput['phase'],
          x: number,
          y: number,
        ) => BigUint64Array | null;
      };
      return native.scrollbar_pointer?.(phase, x, y);
    });
    if (changed == null) return false;
    this.dispatchScroll(changed);
    return true;
  }
  private scroll(target: UiElement, deltaX: number, deltaY: number): boolean {
    const changed = this.dom.read('input.scroll', (core) =>
      core.scroll_by_user(target.coreId, deltaX, deltaY),
    );
    if (changed.length > 0) this.dom.bumpLayoutMutationEpoch();
    this.dispatchScroll(changed);
    return changed.length > 0;
  }
  wheel(event: UiWheelInput): boolean {
    if (this.disposed) return false;
    const hit = this.hit(event.x, event.y);
    if (!hit) return false;
    if (
      hit.dispatchEvent(
        new UiWheelEvent('wheel', {
          clientX: event.x,
          clientY: event.y,
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          shiftKey: event.shiftKey ?? false,
          ctrlKey: event.ctrlKey ?? false,
          altKey: event.altKey ?? false,
          metaKey: event.metaKey ?? false,
          bubbles: true,
          cancelable: true,
          composed: true,
          timeStamp: this.dom.time,
        }),
      )
    ) {
      if (this.disposed || this.dom.isDisposed || !hit.isConnected) return true;
      // Browser Ctrl-wheel is a zoom gesture and has no element-scroll default.
      if (!event.ctrlKey) this.scroll(hit, event.deltaX, event.deltaY);
    }
    return true;
  }
  private updateFocusModality(event: UiKeyInput): void {
    if (
      event.type === 'keydown' &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey &&
      !['Control', 'Alt', 'Meta'].includes(event.key)
    )
      this.dom.read('input.focusVisible', (core) => core.keyboard_focus());
  }

  private resolveKeyTarget(event: UiKeyInput, modal: UiElement | null): UiElement | null {
    return this.dom.focused() ?? modal ?? (event.key === 'Tab' ? this.dom.root.body : null);
  }

  private handleModalEscape(modal: UiElement | null): boolean {
    if (!modal || this.dom.activeModal() !== modal) return false;
    if (dispatch(modal, 'cancel', {}, true, false) && this.dom.activeModal() === modal) {
      modal.close();
    }
    return true;
  }

  private stepRadioGroup(focused: UiElement, key: string): void {
    const group = focused.radioGroup().filter((input) => !input.disabled);
    const direction = ['ArrowLeft', 'ArrowUp'].includes(key) ? -1 : 1;
    const next = group[(group.indexOf(focused) + direction + group.length) % group.length];
    next?.focus();
    if (!this.disposed) next?.click();
  }

  private cancelActiveDragOnEscape(event: UiKeyInput): boolean {
    if (event.type !== 'keydown' || event.key !== 'Escape') return false;
    const contact = [...this.contacts.values()].find((active) => active.drag);
    if (!contact?.drag) return false;
    contact.cancelled = true;
    contact.drag.end(null, contact);
    return true;
  }

  key(event: UiKeyInput): boolean {
    if (this.disposed) return false;
    this.updateFocusModality(event);
    if (this.cancelActiveDragOnEscape(event)) return true;
    const modal = this.dom.activeModal();
    const focused = this.resolveKeyTarget(event, modal);
    if (!focused) return false;
    if (!dispatch(focused, event.type, event) || isInert(focused)) return true;
    if (event.type === 'keydown') {
      if (
        event.nativeText !== undefined &&
        isEditor(focused) &&
        this.dom.focused() === focused &&
        this.editKey(focused, event)
      )
        return true;
      if (
        focused.localName === 'select' &&
        !focused.disabled &&
        event.key !== 'Tab' &&
        !event.ctrlKey &&
        !event.metaKey
      ) {
        const key =
          event.altKey && event.key === 'ArrowDown'
            ? ' '
            : event.altKey && event.key === 'ArrowUp'
              ? 'Enter'
              : event.key;
        if (this.dom.read('input.select.key', (core) => core.select_key(focused.coreId, key)))
          this.selectChanged(focused);
      } else if (
        focused.localName === 'input' &&
        focused.type === 'range' &&
        !focused.disabled &&
        [
          'ArrowLeft',
          'ArrowRight',
          'ArrowUp',
          'ArrowDown',
          'Home',
          'End',
          'PageUp',
          'PageDown',
        ].includes(event.key)
      ) {
        const previous = focused.value;
        this.dom.read('input.range', (core) => core.range_key(focused.coreId, event.key));
        if (focused.value !== previous) {
          dispatch(focused, 'input', {}, false);
          dispatch(focused, 'change', {}, false);
        }
      } else if (
        focused.localName === 'input' &&
        focused.type === 'number' &&
        isEditor(focused) &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        (event.key === 'ArrowUp' || event.key === 'ArrowDown')
      ) {
        this.numberStep(focused, event.key === 'ArrowUp' ? 1 : -1);
        this.commitText();
      } else if (event.key === 'Tab') {
        const id = this.dom.read('input.tab', (core) =>
          core.sequential_focus_target(event.shiftKey ?? false),
        );
        if (id !== 0n) (this.dom.wrap(id) as UiElement).focus(undefined, 'sequential');
      } else if (event.key === 'Escape' && this.handleModalEscape(modal)) {
        return true;
      } else if (event.key === 'Enter' && !event.repeat) {
        if (isButton(focused) || focused.localName === 'summary') focused.click();
        else if (focused.localName === 'input') this.confirm();
      } else if (
        event.key === ' ' &&
        !event.repeat &&
        (isButton(focused) || focused.localName === 'summary' || focused.checkable)
      )
        this.spaceTarget = focused;
      else if (
        focused.checkable &&
        focused.type === 'radio' &&
        ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)
      ) {
        this.stepRadioGroup(focused, event.key);
      }
    } else if (event.key === ' ' && this.spaceTarget === focused) {
      this.spaceTarget = null;
      focused.click();
    }
    return true;
  }
  text(value: string): void {
    if (this.disposed) return;
    const editor = this.dom.focused();
    if (!isEditor(editor)) return;
    this.writeText(editor, String(value), String(value), 'insertReplacementText');
  }

  private writeText(
    editor: UiElement,
    value: string,
    data: string | null,
    inputType: string,
  ): boolean {
    if (
      !dispatch(editor, 'beforeinput', {
        data,
        inputType,
        isComposing: false,
      })
    )
      return false;
    // The callback can remove, hide or change the control before its default edit.
    if (
      this.dom.focused() !== editor ||
      !editor.isConnected ||
      !isEditor(editor) ||
      isInert(editor)
    )
      return false;
    // Editing drafts, number sanitization and badInput remain in the core.
    if (!this.dom.read('input.text', (core) => core.set_input_text(editor.coreId, value)))
      return false;
    dispatch(editor, 'input', { data, inputType, isComposing: false }, false);
    return true;
  }

  private editorSelection(editor: UiElement) {
    const text = this.dom.read('input.editor', (core) => core.input_text(editor.coreId));
    const range = this.dom.read('input.selection.get', (core) =>
      core.input_selection(editor.coreId),
    );
    return { text, anchor: range[0] ?? text.length, caret: range[1] ?? text.length };
  }

  private setEditorSelection(editor: UiElement, anchor: number, caret: number): void {
    this.dom.read('input.selection.set', (core) =>
      core.set_input_selection(editor.coreId, anchor, caret),
    );
  }

  private replaceSelection(
    editor: UiElement,
    selection: { text: string; anchor: number; caret: number },
    data: string | null,
    inputType: string,
  ): void {
    const { text, anchor, caret } = selection;
    const start = Math.min(anchor, caret);
    const end = Math.max(anchor, caret);
    let inserted = data ?? '';
    if (editor.localName !== 'textarea') inserted = inserted.replace(/[\r\n]/g, '');
    const limit = editor.maxLength;
    if (limit >= 0) {
      const room = Math.max(0, limit - (text.length - (end - start)));
      if (inserted.length > room) {
        const part = characterAt(inserted, room);
        inserted = inserted.slice(0, part?.index ?? room);
      }
    }
    if (data !== null && inserted.length === 0) return;
    const value = text.slice(0, start) + inserted + text.slice(end);
    if (
      value !== text &&
      this.writeText(editor, value, data === null ? null : inserted, inputType)
    ) {
      const point = start + inserted.length;
      if (this.dom.focused() === editor) this.setEditorSelection(editor, point, point);
    }
  }

  private editKey(editor: UiElement, event: UiKeyInput): boolean {
    if (this.compositionOwner) return true;
    const { text, anchor, caret } = this.editorSelection(editor);
    const shortcut = (event.ctrlKey || event.metaKey) && !event.altKey;
    if (shortcut && event.key.toLowerCase() === 'a') {
      this.setEditorSelection(editor, 0, text.length);
      return true;
    }
    if (shortcut) return false;
    if (this.navigateEditor(editor, event, { text, anchor, caret })) return true;
    switch (event.key) {
      case 'Enter':
        if (editor.localName !== 'textarea') return false;
        this.replaceSelection(editor, { text, anchor, caret }, '\n', 'insertLineBreak');
        return true;
    }
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Winit key text also includes non-printing control keys.
    const inserted = event.nativeText?.text?.replace(/[\u0000-\u001f\u007f]/g, '');
    if (!inserted) return false;
    this.replaceSelection(editor, { text, anchor, caret }, inserted, 'insertText');
    return true;
  }

  private navigateEditor(
    editor: UiElement,
    event: UiKeyInput,
    { text, anchor, caret }: { text: string; anchor: number; caret: number },
  ): boolean {
    const low = Math.min(anchor, caret);
    const high = Math.max(anchor, caret);
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowRight': {
        const left = event.key === 'ArrowLeft';
        const point =
          !event.shiftKey && low !== high
            ? left
              ? low
              : high
            : left
              ? previousBoundary(text, caret)
              : nextBoundary(text, caret);
        this.setEditorSelection(editor, event.shiftKey ? anchor : point, point);
        return true;
      }
      case 'Home':
      case 'End': {
        const point = event.key === 'Home' ? 0 : text.length;
        this.setEditorSelection(editor, event.shiftKey ? anchor : point, point);
        return true;
      }
      case 'Backspace':
      case 'Delete': {
        const back = event.key === 'Backspace';
        const from = low === high && back ? previousBoundary(text, low) : low;
        const to = low === high && !back ? nextBoundary(text, high) : high;
        this.replaceSelection(
          editor,
          { text, anchor: from, caret: to },
          null,
          back ? 'deleteContentBackward' : 'deleteContentForward',
        );
        return true;
      }
    }
    return false;
  }

  private endComposition(data: string): void {
    const owner = this.compositionOwner;
    this.compositionOwner = undefined;
    if (owner?.isConnected) dispatch(owner, 'compositionend', { data }, false);
  }

  composition(event: {
    readonly kind: 'preedit' | 'commit' | 'cancel';
    readonly text?: string;
  }): void {
    if (this.disposed) return;
    if (event.kind === 'cancel') {
      this.endComposition('');
      return;
    }
    const editor = this.dom.focused();
    if (!isEditor(editor) || isInert(editor)) return;
    const data = event.text ?? '';
    if (event.kind === 'commit') {
      this.endComposition(data);
      if (data !== '' && this.dom.focused() === editor)
        this.replaceSelection(editor, this.editorSelection(editor), data, 'insertCompositionText');
    } else if (data !== '' || this.compositionOwner === editor) {
      if (this.compositionOwner !== editor) {
        this.compositionOwner = editor;
        dispatch(editor, 'compositionstart', { data: '' }, false);
      }
      if (this.compositionOwner === editor) dispatch(editor, 'compositionupdate', { data }, false);
    }
  }

  focusedTextArea(): readonly [number, number, number, number] | null {
    const editor = this.disposed ? null : this.dom.focused();
    if (!isEditor(editor) || isInert(editor)) return null;
    const { x, y, width, height } = editor.getBoundingClientRect();
    return [x, y, width, height];
  }
  commitText(): void {
    if (this.disposed) return;
    const editor = this.dom.focused();
    if (!isEditor(editor)) return;
    if (editor.value !== this.committedValue) {
      this.committedValue = editor.value;
      dispatch(editor, 'change', {}, false);
    }
  }
  confirm(): void {
    if (this.disposed) return;
    const control = this.dom.focused();
    if (!control) return;
    this.commitText();
    if (
      this.disposed ||
      this.dom.focused() !== control ||
      control.localName !== 'input' ||
      control.disabled ||
      isButton(control)
    )
      return;
    const form = control.closest('form');
    if (!form) return;
    const submitter = form.querySelectorAll('button,input').find((node) => node.type === 'submit');
    if (submitter) submitter.click();
    else {
      const fields = form
        .querySelectorAll('input')
        .filter(
          (node) =>
            !['hidden', 'checkbox', 'radio', 'range', 'button', 'submit', 'reset'].includes(
              node.type,
            ),
        );
      if (fields.length === 1 && fields[0] === control) form.requestSubmit();
    }
  }
  cancel(options: { readonly preserveFocus?: boolean; readonly silent?: boolean } = {}): void {
    if (this.disposed) return;
    this.lastClick = null;
    this.spaceTarget = null;
    this.scrollbarPointer('cancel', 0, 0);
    const contacts = [...this.contacts];
    this.contacts.clear();
    const failures: unknown[] = [];
    for (const [pointerId, contact] of contacts) {
      if (this.disposed) break;
      if (contact.drag) {
        try {
          contact.drag.end(null, contact);
        } catch (cause) {
          failures.push(cause);
        }
      } else if (!options.silent && !contact.ending && !contact.cancelled && !contact.scrolling) {
        try {
          const activeTarget = this.resolveActiveTarget(contact);
          dispatch(
            activeTarget,
            'pointercancel',
            { pointerId, pointerType: contact.pointerType, clientX: contact.x, clientY: contact.y },
            false,
          );
        } catch (cause) {
          failures.push(cause);
        }
      }
      try {
        this.releaseImplicitCapture(pointerId, contact);
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (!this.disposed) {
      try {
        this.dom.read('input.active', (core) => core.set_active(0n));
        this.updateMouseHover(null, {
          pointerId: 1,
          pointerType: 'mouse',
          buttons: 0,
          pressure: 0,
        });
        if (!this.disposed && !this.dom.isDisposed) {
          this.dom.read('input.hover', (core) => core.set_hover(0n));
          if (!options.preserveFocus) this.dom.focus(null);
        }
      } catch (cause) {
        failures.push(cause);
      }
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, 'UI input cancellation failed');
  }
  focusedText(): UiTextEditor | null {
    if (this.disposed) return null;
    const editor = this.dom.focused();
    return isEditor(editor)
      ? {
          value: this.dom.read('input.editor', (core) => core.input_text(editor.coreId)),
          type: editor.type,
          multiline: editor.localName === 'textarea',
          maxLength: editor.maxLength,
        }
      : null;
  }
  subscribeFocus(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  subscribeTextEdit(listener: () => void): () => void {
    this.editListeners.add(listener);
    return () => {
      this.editListeners.delete(listener);
    };
  }
  ownsInput(): boolean {
    return !this.disposed && (this.contacts.size > 0 || this.dom.focused() !== null);
  }
  dispose(): void {
    if (this.disposed || this.disposing) return;
    this.disposing = true;
    try {
      this.cancel();
    } finally {
      this.disposed = true;
      this.disposing = false;
      this.dom.pointerCapture = null;
      this.dom.focusListeners.delete(this.focusChanged);
      this.dom.formResetListeners.delete(this.formReset);
      this.listeners.clear();
      this.editListeners.clear();
    }
  }
}
