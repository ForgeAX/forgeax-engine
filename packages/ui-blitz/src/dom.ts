import {
  parseCssAuthoring,
  parseHtmlAuthoring,
  UI_AUTHORING_PROFILE,
} from '@forgeax/engine-ui/authoring';
import type { UiDocument } from '../pkg/ui-native.mjs';
import {
  NATIVE_CANVAS_HANDLE,
  type NativeCanvas2DConstructor,
  type NativeCanvas2DHandle,
  NativeCanvasRenderingContext2D,
} from './canvas2d.js';

const HTML_NAMESPACE = 'http://www.w3.org/1999/xhtml';

function canvasDimension(attribute: string | null, defaultValue: number): number {
  const digits = attribute?.match(/^[\t\n\f\r ]*\+?([0-9]+)/)?.[1];
  if (digits === undefined) return defaultValue;
  const value = Number(digits);
  return value <= 0xffff_ffff ? value : defaultValue;
}

type UiDiagnostics = ReturnType<typeof parseHtmlAuthoring>['diagnostics'];

type Listener = EventListenerOrEventListenerObject;
type FocusSource = 'script' | 'pointer' | 'sequential';
interface Subscription {
  readonly callback: Listener;
  readonly capture: boolean;
  readonly once: boolean;
  readonly passive: boolean;
  readonly release?: () => void;
}

export class UiDomError extends Error {
  readonly code = 'ui-dom-operation-failed';
  constructor(
    readonly operation: string,
    cause: unknown,
    readonly diagnostics: UiDiagnostics = [],
  ) {
    super(`UI DOM operation failed: ${operation}`, { cause });
  }
}

export function assertUiSupport(operation: string, diagnostics: UiDiagnostics): void {
  if (diagnostics.some((entry) => entry.severity === 'error'))
    throw new UiDomError(operation, 'Unsupported or invalid portable UI source', diagnostics);
}

function checkCss(
  source: string,
  operation: string,
  context: 'stylesheet' | 'declarationList' | 'declaration' = 'stylesheet',
): void {
  assertUiSupport(
    operation,
    parseCssAuthoring(source, `<ui-dom:${operation}>`, { portableOnly: true, context }).diagnostics,
  );
}

function checkHtml(source: string, operation: string, contextElement?: string): void {
  assertUiSupport(
    operation,
    parseHtmlAuthoring(source, `<ui-dom:${operation}>`, {
      portableOnly: true,
      ...(contextElement ? { contextElement } : {}),
    }).diagnostics,
  );
}

function escapeAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
}

export class UiEvent {
  readonly type: string;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly composed: boolean;
  readonly isTrusted = false;
  readonly timeStamp: number;
  target: UiNode | null = null;
  currentTarget: UiNode | null = null;
  eventPhase = 0;
  defaultPrevented = false;
  cancelBubble = false;
  immediate = false;
  passive = false;
  dispatching = false;
  path: UiNode[] = [];
  readonly submitter?: UiElement;
  relatedTarget?: UiElement | null;
  exposed: Event | UiEvent = this;
  nativePreventDefault?: () => void;
  constructor(
    type: string,
    init: EventInit & {
      timeStamp?: number;
      submitter?: UiElement;
      relatedTarget?: UiElement | null;
    } = {},
  ) {
    this.type = type;
    this.bubbles = init.bubbles ?? false;
    this.cancelable = init.cancelable ?? false;
    this.composed = init.composed ?? false;
    this.timeStamp = init.timeStamp ?? 0;
    if (init.submitter) this.submitter = init.submitter;
    if ('relatedTarget' in init) this.relatedTarget = init.relatedTarget;
  }
  preventDefault(): void {
    if (this.cancelable && !this.passive) {
      this.defaultPrevented = true;
      this.nativePreventDefault?.();
    }
  }
  stopPropagation(): void {
    this.cancelBubble = true;
  }
  stopImmediatePropagation(): void {
    this.cancelBubble = this.immediate = true;
  }
  composedPath(): UiNode[] {
    return [...this.path];
  }
}

const dispatchStates = new WeakMap<Event, UiEvent>();
function dispatchState(input: Event | UiEvent): UiEvent {
  if (input instanceof UiEvent) return input;
  const previous = dispatchStates.get(input);
  if (previous) return previous;
  const state = new UiEvent(input.type, input);
  state.exposed = input;
  state.defaultPrevented = input.defaultPrevented;
  state.nativePreventDefault = input.preventDefault.bind(input);
  for (const key of ['target', 'currentTarget', 'eventPhase', 'defaultPrevented'] as const) {
    Object.defineProperty(input, key, { configurable: true, get: () => state[key] });
  }
  Object.defineProperties(input, {
    cancelBubble: {
      configurable: true,
      get: () => state.cancelBubble,
      set: (value: boolean) => {
        if (value) state.cancelBubble = true;
      },
    },
    preventDefault: { configurable: true, value: () => state.preventDefault() },
    stopPropagation: { configurable: true, value: () => state.stopPropagation() },
    stopImmediatePropagation: { configurable: true, value: () => state.stopImmediatePropagation() },
    composedPath: { configurable: true, value: () => state.composedPath() },
  });
  dispatchStates.set(input, state);
  return state;
}

export interface PointerCaptureController {
  set(element: UiElement, pointerId: number): void;
  release(element: UiElement, pointerId: number): void;
  has(element: UiElement, pointerId: number): boolean;
}

/** Constructed sheets share their CSS with each document or shadow root that adopts them. */
export class UiStyleSheet {
  private text = '';
  private readonly copies = new Set<WeakRef<UiElement>>();

  replaceSync(text: string): void {
    this.text = String(text);
    for (const reference of this.copies) {
      const copy = reference.deref();
      if (copy) copy.textContent = this.text;
      else this.copies.delete(reference);
    }
  }

  adopt(root: UiNode): UiElement {
    const style = root.realm.root.createElement('style');
    style.textContent = this.text;
    root.appendChild(style);
    this.copies.add(new WeakRef(style));
    return style;
  }
}

class AdoptedStyleSheets {
  sheets: UiStyleSheet[] = [];
  private elements: UiElement[] = [];

  replace(root: UiNode, sheets: UiStyleSheet[]): void {
    for (const sheet of sheets)
      if (!(sheet instanceof UiStyleSheet))
        throw new TypeError('Expected a constructed stylesheet');
    for (const element of this.elements) element.remove();
    this.sheets = Array.from(sheets);
    this.elements = this.sheets.map((sheet) => sheet.adopt(root));
  }
}

type CustomElement = UiElement & {
  connectedCallback?(): void;
  disconnectedCallback?(): void;
};
type CustomElementConstructor = new (...args: never[]) => CustomElement;
let constructingElement: readonly [BlitzDocument, bigint] | undefined;

class UiCustomElementRegistry {
  private readonly constructors = new Map<string, CustomElementConstructor>();
  private readonly lifecycle = new Map<WeakRef<CustomElement>, boolean>();

  get(name: string): CustomElementConstructor | undefined {
    return this.constructors.get(name);
  }

  define(name: string, ctor: CustomElementConstructor): void {
    if (!/^[a-z][a-z0-9._-]*-[a-z0-9._-]*$/.test(name))
      throw new SyntaxError('Invalid custom element name');
    if (this.constructors.has(name) || Array.from(this.constructors.values()).includes(ctor))
      throw new Error('Custom element already registered');
    this.constructors.set(name, ctor);
  }

  create(document: BlitzDocument, id: bigint, name: string): UiElement {
    const ctor = this.get(name);
    if (!ctor) return new UiElement(document, id);
    const previous = constructingElement;
    constructingElement = [document, id];
    try {
      const element = new ctor();
      if (!(element instanceof UiElement) || element.realm !== document || element.coreId !== id)
        throw new TypeError('Custom element must extend HTMLElement');
      if (element.connectedCallback || element.disconnectedCallback)
        this.lifecycle.set(new WeakRef(element), false);
      return element;
    } finally {
      constructingElement = previous;
    }
  }

  reconcile(): void {
    for (const [reference, connected] of this.lifecycle) {
      const element = reference.deref();
      if (!element) {
        this.lifecycle.delete(reference);
        continue;
      }
      const nowConnected = element.isConnected;
      if (connected === nowConnected) continue;
      this.lifecycle.set(reference, nowConnected);
      try {
        if (nowConnected) element.connectedCallback?.();
        else element.disconnectedCallback?.();
      } catch (cause) {
        element.realm.reportError(cause);
      }
    }
  }
}

/** The cache retains facade identity, never parent/child/value/layout state. */
export class BlitzDocument {
  readonly nodes = new Map<bigint, WeakRef<UiNode>>();
  private detachedDirty = true;
  private retainedScratch = new BigUint64Array(256);
  private readonly nodeFinalizer: FinalizationRegistry<bigint> | null =
    typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry<bigint>((id) => {
          if (this.disposed) return;
          const ref = this.nodes.get(id);
          if (ref !== undefined && ref.deref() === undefined) {
            this.nodes.delete(id);
          }
          this.detachedDirty = true;
        })
      : null;
  readonly listenerNodes = new Set<UiNode>();
  private readonly canvasRefs = new Set<WeakRef<UiElement>>();
  private readonly canvasRefByEl = new WeakMap<UiElement, WeakRef<UiElement>>();
  private readonly connectedCanvasesCache: UiElement[] = [];
  private canvasesDirty = false;
  /** Connected `<canvas>` elements promoted to independent GPU compositor layers (never dirty Blitz DOM). */
  readonly promotedCanvases = new Set<UiElement>();
  readonly root: UiDocumentNode;
  readonly customElements = new UiCustomElementRegistry();
  readonly portableCheck: boolean;
  readonly nativeCanvas: NativeCanvas2DConstructor | undefined;
  pointerCapture: PointerCaptureController | null = null;
  private disposed = false;
  get isDisposed(): boolean {
    return this.disposed;
  }
  readonly focusListeners = new Set<() => void>();
  readonly formResetListeners = new Set<(form: UiElement) => void>();
  private textEpoch = 0;
  private layoutEpoch = 0;
  private focusRevision = 0;
  time = 0;
  get textMutationEpoch(): number {
    return this.textEpoch;
  }
  get layoutMutationEpoch(): number {
    return this.layoutEpoch;
  }
  bumpTextMutationEpoch(): void {
    this.textEpoch++;
    this.layoutEpoch++;
  }
  bumpLayoutMutationEpoch(): void {
    this.layoutEpoch++;
  }
  constructor(
    readonly core: UiDocument,
    readonly reportError: (error: unknown) => void,
    portableCheck = true,
    nativeCanvas?: NativeCanvas2DConstructor,
    readonly baseUrl?: string,
  ) {
    this.portableCheck = portableCheck;
    this.nativeCanvas = nativeCanvas;
    this.root = this.wrap(core.root()) as UiDocumentNode;
  }
  registerCanvas(el: UiElement): void {
    if (this.disposed || this.canvasRefByEl.has(el)) return;
    const ref = new WeakRef(el);
    this.canvasRefs.add(ref);
    this.canvasRefByEl.set(el, ref);
    try {
      if (el.isConnected) this.markCanvasesDirty();
    } catch {
      this.unregisterCanvas(el);
    }
  }
  unregisterCanvas(el: UiElement): void {
    const ref = this.canvasRefByEl.get(el);
    if (ref !== undefined) {
      this.canvasRefs.delete(ref);
      this.canvasRefByEl.delete(el);
      this.markCanvasesDirty();
    }
  }
  hasRegisteredCanvas(el: UiElement): boolean {
    return this.canvasRefByEl.has(el);
  }
  markCanvasesDirty(): void {
    this.canvasesDirty = true;
    this.connectedCanvasesCache.length = 0;
  }
  /** Returns currently DOM-connected `<canvas>` elements, pruning GC'd off-screen canvases lazily. */
  activeCanvases(): readonly UiElement[] {
    if (this.disposed || this.canvasRefs.size === 0) {
      this.connectedCanvasesCache.length = 0;
      this.canvasesDirty = false;
      return this.connectedCanvasesCache;
    }
    if (!this.canvasesDirty) return this.connectedCanvasesCache;
    this.connectedCanvasesCache.length = 0;
    for (const ref of this.canvasRefs) {
      const el = ref.deref();
      if (!el) {
        this.canvasRefs.delete(ref);
        continue;
      }
      try {
        if (el.isConnected) this.connectedCanvasesCache.push(el);
      } catch {
        this.canvasRefs.delete(ref);
        this.canvasRefByEl.delete(el);
      }
    }
    this.canvasesDirty = false;
    return this.connectedCanvasesCache;
  }
  /** Zero-copy Rust sync for all connected `<canvas>` elements with a native 2D backing store. */
  syncCanvases(): boolean {
    if (this.canvasRefs.size === 0 || this.disposed) return false;
    const active = this.activeCanvases();
    if (active.length === 0) return false;
    const syncFn = (
      this.core as unknown as {
        sync_canvas_node?: (id: bigint, canvas: NativeCanvas2DHandle) => boolean;
      }
    ).sync_canvas_node;
    if (typeof syncFn !== 'function') return false;
    let anyChanged = false;
    for (let i = 0; i < active.length; i++) {
      const el = active[i] as UiElement;
      if (this.promotedCanvases.has(el)) continue;
      const handle = el.nativeCanvasHandle;
      if (!handle) continue;
      try {
        if (syncFn.call(this.core, el.coreId, handle)) anyChanged = true;
      } catch {
        this.unregisterCanvas(el);
      }
    }
    return anyChanged;
  }
  read<T>(operation: string, action: (core: UiDocument) => T): T {
    if (this.disposed) throw new UiDomError(operation, 'UI document disposed');
    try {
      return action(this.core);
    } catch (cause) {
      throw new UiDomError(operation, cause);
    }
  }
  wrap(id: bigint): UiNode {
    const existing = this.nodes.get(id)?.deref();
    if (existing) return existing;
    const type = this.read('nodeType', (core) => core.node_type(id));
    const node =
      type === 9
        ? new UiDocumentNode(this, id)
        : type === 1
          ? this.customElements.create(
              this,
              id,
              this.read('localName', (core) => core.tag_name(id)),
            )
          : type === 11
            ? this.core.shadow_host(id) === 0n
              ? new UiFragment(this, id)
              : new UiShadowRoot(this, id)
            : new UiNode(this, id);
    this.nodes.set(id, new WeakRef(node));
    this.nodeFinalizer?.register(node, id);
    return node;
  }
  focused(): UiElement | null {
    const id = this.read('focused', (core) => core.focused());
    if (id === 0n) return null;
    const element = this.wrap(id) as UiElement;
    return ['html', 'body'].includes(element.localName) && element.tabIndex < 0 ? null : element;
  }
  activeModal(): UiElement | null {
    const id = this.read('activeModal', (core) => core.active_modal());
    return id === 0n ? null : (this.wrap(id) as UiElement);
  }
  focus(element: UiElement | null, source: FocusSource = 'script'): boolean {
    if (element && isInert(element)) return false;
    const previous = this.focused();
    if (!previous && !element) return true;
    // Resolve eligibility without provisionally focusing the next editor. Change/blur
    // callbacks must observe the body and may redirect or retire that target.
    if (element && !this.read('focus', (core) => core.can_focus(element.coreId))) return false;
    if (previous === element) {
      this.read('focus', (core) => core.focus(element?.coreId ?? 0n, source === 'pointer'));
      return this.focused() === element;
    }
    this.bumpLayoutMutationEpoch();
    const revision = ++this.focusRevision;
    if (previous) {
      this.read('focus', (core) => core.focus(0n, source === 'pointer'));
      this.notifyFocus();
      if (this.disposed) return true;
      previous.dispatchEvent(new UiEvent('blur', { composed: true, relatedTarget: element }));
      if (this.disposed) return true;
      previous.dispatchEvent(
        new UiEvent('focusout', {
          bubbles: true,
          composed: true,
          relatedTarget: revision === this.focusRevision ? element : null,
        }),
      );
      if (this.disposed) return true;
    }
    // A callback-directed focus is accepted: interactive validation must not
    // overwrite it by moving on to another invalid field.
    if (revision !== this.focusRevision) return true;
    if (element && isInert(element)) return false;
    this.read('focus', (core) => core.focus(element?.coreId ?? 0n, source === 'pointer'));
    const current = this.focused();
    const accepted = current === element;
    if (current) {
      if (source === 'sequential')
        this.read('focus.select', (core) => core.select_input_text(current.coreId));
      current.dispatchEvent(new UiEvent('focus', { composed: true, relatedTarget: previous }));
      if (this.disposed) return accepted;
      if (revision === this.focusRevision)
        current.dispatchEvent(
          new UiEvent('focusin', { bubbles: true, composed: true, relatedTarget: previous }),
        );
    }
    this.notifyFocus();
    return accepted;
  }
  private notifyFocus(): void {
    for (const listener of [...this.focusListeners]) {
      if (this.disposed) return;
      if (this.focusListeners.has(listener)) listener();
    }
  }
  /** Mutations can detach or disable an editor without dispatching a blur event. */
  reconcileFocus(): void {
    this.markCanvasesDirty();
    this.customElements.reconcile();
    const current = this.focused();
    if (current && (!current.isConnected || current.disabled || isInert(current))) this.focus(null);
    else this.notifyFocus();
  }
  markDetachedDirty(): void {
    this.detachedDirty = true;
  }
  isDetachedDirty(): boolean {
    return this.detachedDirty;
  }
  /** Called at the App frame boundary, after all script mutations have returned. */
  collect(force = false): number {
    if (!force && this.nodeFinalizer !== null && !this.detachedDirty) {
      return 0;
    }
    this.detachedDirty = false;
    const coreAny = this.core as unknown as { has_detached_candidates?: () => boolean };
    const hasDetached = coreAny.has_detached_candidates;
    if (
      typeof hasDetached === 'function' &&
      !this.read('collect', () => hasDetached.call(this.core))
    ) {
      return 0;
    }
    const maxCount = this.nodes.size;
    if (this.retainedScratch.length < maxCount) {
      let cap = this.retainedScratch.length || 256;
      while (cap < maxCount) cap *= 2;
      this.retainedScratch = new BigUint64Array(cap);
    }
    let count = 0;
    for (const [id, reference] of this.nodes) {
      if (reference.deref()) this.retainedScratch[count++] = id;
      else this.nodes.delete(id);
    }
    const retained = this.retainedScratch.subarray(0, count);
    return this.read('collect', (core) => core.collect_detached(retained));
  }
  dispose(): void {
    if (this.disposed) return;
    try {
      this.focus(null);
    } finally {
      this.disposed = true;
      this.detachedDirty = false;
      this.focusListeners.clear();
      this.formResetListeners.clear();
      for (const node of this.listenerNodes) node.releaseListeners();
      this.listenerNodes.clear();
      this.canvasRefs.clear();
      this.connectedCanvasesCache.length = 0;
      this.promotedCanvases.clear();
      this.nodes.clear();
      this.core.free();
    }
  }
}

export class UiNode {
  static readonly ELEMENT_NODE = 1;
  static readonly TEXT_NODE = 3;
  static readonly COMMENT_NODE = 8;
  static readonly DOCUMENT_NODE = 9;
  static readonly DOCUMENT_FRAGMENT_NODE = 11;

  get nodeValue(): string | null {
    return this.nodeType === UiNode.TEXT_NODE || this.nodeType === UiNode.COMMENT_NODE
      ? this.textContent
      : null;
  }
  set nodeValue(value: string | null) {
    if (this.nodeType === UiNode.TEXT_NODE || this.nodeType === UiNode.COMMENT_NODE)
      this.textContent = value;
  }

  private readonly subscriptions = new Map<string, Subscription[]>();
  private cachedNodeType: number | undefined;
  private textCache: string | undefined;
  private textCacheEpoch = -1;
  constructor(
    readonly realm: BlitzDocument,
    readonly coreId: bigint,
  ) {}
  protected read<T>(operation: string, action: (core: UiDocument) => T): T {
    return this.realm.read(operation, action);
  }
  get ownerDocument(): UiDocumentNode | null {
    return this.nodeType === 9 ? null : this.realm.root;
  }
  get nodeType(): number {
    if (this.cachedNodeType !== undefined) return this.cachedNodeType;
    const type = this.read('nodeType', (core) => core.node_type(this.coreId));
    this.cachedNodeType = type;
    return type;
  }
  get nodeName(): string {
    return this.nodeType === 1
      ? (this as unknown as UiElement).tagName
      : this.nodeType === 9
        ? '#document'
        : this.nodeType === 11
          ? '#document-fragment'
          : '#text';
  }
  get parentNode(): UiNode | null {
    const id = this.read('parentNode', (core) => core.parent(this.coreId));
    return id === 0n ? null : this.realm.wrap(id);
  }
  get parentElement(): UiElement | null {
    const parent = this.parentNode;
    return parent?.nodeType === 1 ? (parent as UiElement) : null;
  }
  get childNodes(): UiNode[] {
    return Array.from(
      this.read('childNodes', (core) => core.children(this.coreId)),
      (id) => this.realm.wrap(id),
    );
  }
  get children(): UiElement[] {
    return this.childNodes.filter((node): node is UiElement => node.nodeType === 1);
  }
  get firstChild(): UiNode | null {
    return this.childNodes[0] ?? null;
  }
  get lastChild(): UiNode | null {
    return this.childNodes.at(-1) ?? null;
  }
  get firstElementChild(): UiElement | null {
    return this.children[0] ?? null;
  }
  get childElementCount(): number {
    return this.children.length;
  }
  get nextElementSibling(): UiElement | null {
    let next = this.nextSibling;
    while (next && next.nodeType !== 1) next = next.nextSibling;
    return next as UiElement | null;
  }
  get previousElementSibling(): UiElement | null {
    let previous = this.previousSibling;
    while (previous && previous.nodeType !== 1) previous = previous.previousSibling;
    return previous as UiElement | null;
  }
  get lastElementChild(): UiElement | null {
    return this.children.at(-1) ?? null;
  }
  get nextSibling(): UiNode | null {
    const children = this.parentNode?.childNodes ?? [];
    return children[children.indexOf(this) + 1] ?? null;
  }
  get previousSibling(): UiNode | null {
    const children = this.parentNode?.childNodes ?? [];
    return children[children.indexOf(this) - 1] ?? null;
  }
  get isConnected(): boolean {
    return this.getRootNode({ composed: true }) === this.realm.root;
  }
  get textContent(): string {
    if (this.textCacheEpoch === this.realm.textMutationEpoch && this.textCache !== undefined) {
      return this.textCache;
    }
    const text = this.read('textContent', (core) => core.text_content(this.coreId));
    this.textCache = text;
    this.textCacheEpoch = this.realm.textMutationEpoch;
    return text;
  }
  set textContent(value: string | null) {
    const nextText = value ?? '';
    if (this.textCacheEpoch === this.realm.textMutationEpoch && this.textCache === nextText) {
      return;
    }
    if (this.realm.portableCheck) {
      if (this instanceof UiElement && this.localName === 'style')
        checkCss(nextText, 'textContent');
      else if (this.parentElement?.localName === 'style') {
        checkCss(
          this.parentElement.childNodes
            .map((node) => (node === this ? nextText : node.textContent))
            .join(''),
          'textContent',
        );
      }
    }
    this.setTextContentAndTrackDetached(nextText);
    this.realm.bumpTextMutationEpoch();
    this.textCache = nextText;
    this.textCacheEpoch = this.realm.textMutationEpoch;
    this.realm.reconcileFocus();
  }
  private setTextContentAndTrackDetached(nextText: string): void {
    const isContainer = this instanceof UiElement || this instanceof UiFragment;
    if (!isContainer || this.realm.isDetachedDirty()) {
      this.realm.read('textContent', (core) => core.set_text_content(this.coreId, nextText));
      return;
    }
    if (nextText === '') {
      this.realm.read('textContent', (core) => core.set_text_content(this.coreId, nextText));
      this.realm.markDetachedDirty();
      return;
    }
    const prevChildren = this.realm.read('textContent', (core) => core.children(this.coreId));
    this.realm.read('textContent', (core) => core.set_text_content(this.coreId, nextText));
    if (prevChildren.length !== 1) {
      this.realm.markDetachedDirty();
      return;
    }
    const afterChildren = this.realm.read('textContent', (core) => core.children(this.coreId));
    if (afterChildren.length !== 1 || afterChildren[0] !== prevChildren[0]) {
      this.realm.markDetachedDirty();
    }
  }
  getRootNode(options: GetRootNodeOptions = {}): UiNode {
    let root: UiNode = this;
    while (root.parentNode) root = root.parentNode;
    return options.composed && root instanceof UiShadowRoot ? root.host.getRootNode(options) : root;
  }
  contains(node: UiNode | null): boolean {
    for (; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
  querySelector(selector: string): UiElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  querySelectorAll(selector: string): UiElement[] {
    return Array.from(
      this.read('querySelectorAll', (core) => core.query(this.coreId, selector)),
      (id) => this.realm.wrap(id) as UiElement,
    );
  }
  cloneNode(deep = false): UiNode {
    const id = this.read('cloneNode', (core) => core.clone_node(this.coreId, deep));
    this.realm.markDetachedDirty();
    return this.realm.wrap(id);
  }
  appendChild<T extends UiNode>(node: T): T {
    return this.insertBefore(node, null);
  }
  insertBefore<T extends UiNode>(node: T, before: UiNode | null): T {
    if (node.realm !== this.realm || (before && before.realm !== this.realm)) {
      throw new UiDomError(
        'insertBefore',
        'Cross-document adoption is outside the portable UI subset',
      );
    }
    if (this.realm.portableCheck && this instanceof UiElement && this.localName === 'style') {
      const children = this.childNodes.filter((child) => child !== node);
      const position = before === null ? children.length : children.indexOf(before);
      children.splice(Math.max(position, 0), 0, node);
      checkCss(children.map((child) => child.textContent).join(''), 'insertBefore:style');
    }
    if (node instanceof UiFragment && !(node instanceof UiShadowRoot)) {
      for (const child of node.childNodes) this.insertBefore(child, before);
    } else
      this.read('insertBefore', (core) =>
        core.insert(this.coreId, node.coreId, before?.coreId ?? 0n),
      );
    this.realm.bumpTextMutationEpoch();
    this.realm.markDetachedDirty();
    this.realm.markCanvasesDirty();
    this.realm.customElements.reconcile();
    return node;
  }
  append(...nodes: (UiNode | string)[]): void {
    for (const node of nodes)
      this.appendChild(typeof node === 'string' ? this.realm.root.createTextNode(node) : node);
  }
  prepend(...nodes: (UiNode | string)[]): void {
    const first = this.firstChild;
    for (const node of nodes)
      this.insertBefore(
        typeof node === 'string' ? this.realm.root.createTextNode(node) : node,
        first,
      );
  }
  removeChild<T extends UiNode>(node: T): T {
    if (node.parentNode !== this) throw new UiDomError('removeChild', 'NotFoundError');
    node.remove();
    return node;
  }
  replaceChildren(...nodes: (UiNode | string)[]): void {
    if (this.realm.portableCheck && this instanceof UiElement && this.localName === 'style')
      checkCss(
        nodes.map((node) => (typeof node === 'string' ? node : node.textContent)).join(''),
        'replaceChildren:style',
      );
    for (const child of this.childNodes) child.remove();
    this.append(...nodes);
  }
  remove(): void {
    this.read('remove', (core) => core.remove(this.coreId));
    this.realm.bumpTextMutationEpoch();
    this.realm.markDetachedDirty();
    this.realm.reconcileFocus();
  }
  before(...nodes: (UiNode | string)[]): void {
    const parent = this.parentNode;
    for (const node of nodes)
      parent?.insertBefore(
        typeof node === 'string' ? this.realm.root.createTextNode(node) : node,
        this,
      );
  }
  after(...nodes: (UiNode | string)[]): void {
    const parent = this.parentNode,
      next = this.nextSibling;
    for (const node of nodes)
      parent?.insertBefore(
        typeof node === 'string' ? this.realm.root.createTextNode(node) : node,
        next,
      );
  }
  replaceWith(...nodes: (UiNode | string)[]): void {
    this.before(...nodes);
    this.remove();
  }
  replaceChild<T extends UiNode>(node: UiNode, child: T): T {
    if (child.parentNode !== this) throw new UiDomError('replaceChild', 'NotFoundError');
    if (node === child) return child;
    this.insertBefore(node, child);
    child.remove();
    return child;
  }
  addEventListener(
    type: string,
    callback: Listener | null,
    options: boolean | AddEventListenerOptions = {},
  ): void {
    if (!callback) return;
    const opts = typeof options === 'boolean' ? { capture: options } : options;
    if (opts.signal?.aborted) return;
    const capture = opts.capture ?? false;
    const rows = this.subscriptions.get(type) ?? [];
    if (rows.some((row) => row.callback === callback && row.capture === capture)) return;
    const abort = () => this.removeEventListener(type, callback, { capture });
    const entry: Subscription = {
      callback,
      capture,
      once: opts.once ?? false,
      passive: opts.passive ?? false,
      ...(opts.signal ? { release: () => opts.signal?.removeEventListener('abort', abort) } : {}),
    };
    rows.push(entry);
    this.subscriptions.set(type, rows);
    opts.signal?.addEventListener('abort', abort, { once: true });
    this.realm.listenerNodes.add(this);
  }
  removeEventListener(
    type: string,
    callback: Listener | null,
    options: boolean | EventListenerOptions = {},
  ): void {
    const capture = typeof options === 'boolean' ? options : (options.capture ?? false);
    const rows = this.subscriptions.get(type);
    if (!rows) return;
    const index = rows.findIndex((row) => row.callback === callback && row.capture === capture);
    if (index !== -1) rows.splice(index, 1)[0]?.release?.();
    if (!rows.length) this.subscriptions.delete(type);
    if (!this.subscriptions.size) this.realm.listenerNodes.delete(this);
  }
  releaseListeners(): void {
    for (const rows of this.subscriptions.values()) for (const row of rows) row.release?.();
    this.subscriptions.clear();
  }
  private invoke(event: UiEvent, capture: boolean): void {
    const rows = this.subscriptions.get(event.type) ?? [];
    for (const row of [...rows]) {
      if (event.immediate || this.realm.isDisposed) break;
      if (row.capture !== capture || !this.subscriptions.get(event.type)?.includes(row)) continue;
      if (row.once) this.removeEventListener(event.type, row.callback, { capture });
      event.passive = row.passive;
      try {
        if (typeof row.callback === 'function')
          row.callback.call(this as unknown as EventTarget, event.exposed as Event);
        else row.callback.handleEvent(event.exposed as Event);
      } catch (cause) {
        this.realm.reportError(cause);
      } finally {
        event.passive = false;
      }
    }
  }
  dispatchEvent(input: Event | UiEvent): boolean {
    const event = dispatchState(input);
    if (event.dispatching || !event.type)
      throw new UiDomError('dispatchEvent', 'InvalidStateError');
    event.dispatching = true;
    event.target = this;
    event.path = [];
    // Freeze both the path and each boundary's retarget before entering JS.
    // A callback may remove/reparent the host without changing this dispatch.
    const path: {
      node: UiNode;
      target: UiNode;
      relatedTarget: UiElement | null | undefined;
      atTarget: boolean;
    }[] = [];
    const related = event.relatedTarget;
    const retarget = (
      value: UiElement | null | undefined,
      against: UiNode,
    ): UiElement | null | undefined => {
      while (value) {
        const root = value.getRootNode();
        if (!(root instanceof UiShadowRoot) || root === against || root.contains(against))
          return value;
        value = root.host;
      }
      return value;
    };
    let target: UiNode = this;
    for (let node: UiNode | null = this; node; ) {
      const relatedTarget = retarget(related, node);
      if (relatedTarget === target) break;
      path.push({ node, target, relatedTarget, atTarget: node === target });
      if (node instanceof UiShadowRoot) {
        if (!event.composed) break;
        target = node.host;
        node = target;
      } else node = node.parentNode;
    }
    event.path = path.map((entry) => entry.node);
    const activation =
      event.type === 'click'
        ? (event.path.find(
            (node) =>
              node instanceof UiElement &&
              ['button', 'input', 'select', 'textarea', 'label', 'summary'].includes(
                node.localName,
              ),
          ) as UiElement | undefined)
        : undefined;
    try {
      const finishActivation = activation?.prepareActivation();
      for (const entry of path.slice(1).reverse()) {
        if (event.cancelBubble) break;
        event.target = entry.target;
        if (related !== undefined) event.relatedTarget = entry.relatedTarget ?? null;
        event.currentTarget = entry.node;
        event.eventPhase = entry.atTarget ? 2 : 1;
        entry.node.invoke(event, true);
      }
      if (!event.cancelBubble) {
        event.target = this;
        if (related !== undefined) event.relatedTarget = related;
        event.currentTarget = this;
        event.eventPhase = 2;
        this.invoke(event, true);
        this.invoke(event, false);
      }
      for (const entry of path.slice(1)) {
        if (event.cancelBubble) break;
        if (!event.bubbles && !entry.atTarget) continue;
        event.target = entry.target;
        if (related !== undefined) event.relatedTarget = entry.relatedTarget ?? null;
        event.currentTarget = entry.node;
        event.eventPhase = entry.atTarget ? 2 : 3;
        entry.node.invoke(event, false);
      }
      if (!this.realm.isDisposed) finishActivation?.(event.defaultPrevented);
      if (!this.realm.isDisposed && !event.defaultPrevented) activation?.activate(event);
      return !event.defaultPrevented;
    } finally {
      event.currentTarget = null;
      event.eventPhase = 0;
      event.path = [];
      event.target = path.at(-1)?.target ?? this;
      if (related !== undefined) event.relatedTarget = path.at(-1)?.relatedTarget ?? null;
      if (!this.realm.isDisposed && event.target.getRootNode() instanceof UiShadowRoot)
        event.target = null;
      event.dispatching = event.cancelBubble = event.immediate = false;
    }
  }
}

export const UiNodeFilter = {
  FILTER_ACCEPT: 1,
  FILTER_REJECT: 2,
  FILTER_SKIP: 3,
  SHOW_ALL: 0xffffffff,
  SHOW_ELEMENT: 0x1,
  SHOW_TEXT: 0x4,
  SHOW_COMMENT: 0x80,
  SHOW_DOCUMENT: 0x100,
  SHOW_DOCUMENT_FRAGMENT: 0x400,
} as const;

type TreeFilter = (node: UiNode) => number;

class UiTreeWalker {
  currentNode: UiNode;
  constructor(
    readonly root: UiNode,
    readonly whatToShow: number,
    readonly filter: TreeFilter | null,
  ) {
    this.currentNode = root;
  }

  nextNode(): UiNode | null {
    let node = this.currentNode;
    let enterChildren = true;
    for (;;) {
      const child = enterChildren ? node.firstChild : null;
      if (child) node = child;
      else {
        while (node !== this.root && !node.nextSibling) {
          const parent = node.parentNode;
          if (!parent) return null;
          node = parent;
        }
        if (node === this.root) return null;
        const sibling = node.nextSibling;
        if (!sibling) return null;
        node = sibling;
      }
      const result =
        (this.whatToShow & (1 << (node.nodeType - 1))) !== 0
          ? (this.filter?.(node) ?? UiNodeFilter.FILTER_ACCEPT)
          : UiNodeFilter.FILTER_SKIP;
      if (result === UiNodeFilter.FILTER_ACCEPT) {
        this.currentNode = node;
        return node;
      }
      enterChildren = result !== UiNodeFilter.FILTER_REJECT;
    }
  }
}

/** Minimal Web `FontFaceSet` implementation exposed as `document.fonts`. */
export class UiFontFaceSet extends EventTarget {
  private readonly faces = new Set<unknown>();
  status: 'loading' | 'loaded' = 'loaded';
  onloading: ((event: Event) => void) | null = null;
  onloadingdone: ((event: Event) => void) | null = null;
  onloadingerror: ((event: Event) => void) | null = null;

  get ready(): Promise<UiFontFaceSet> {
    return Promise.resolve(this);
  }
  get size(): number {
    return this.faces.size;
  }
  add(face: unknown): this {
    this.faces.add(face);
    return this;
  }
  delete(face: unknown): boolean {
    return this.faces.delete(face);
  }
  clear(): void {
    this.faces.clear();
  }
  has(face: unknown): boolean {
    return this.faces.has(face);
  }
  forEach(callback: (value: unknown, value2: unknown, set: UiFontFaceSet) => void): void {
    for (const face of this.faces) callback(face, face, this);
  }
  [Symbol.iterator](): IterableIterator<unknown> {
    return this.faces[Symbol.iterator]();
  }
  check(_font: string, _text?: string): boolean {
    return true;
  }
  load(_font: string, _text?: string): Promise<readonly unknown[]> {
    return Promise.resolve([]);
  }
  notifyLoaded(): void {
    this.status = 'loaded';
    const event = new Event('loadingdone');
    this.onloadingdone?.(event);
    this.dispatchEvent(event);
  }
}

class UiDocumentNode extends UiNode {
  private readonly adoptedStyles = new AdoptedStyleSheets();
  readonly fonts = new UiFontFaceSet();
  get adoptedStyleSheets(): UiStyleSheet[] {
    return this.adoptedStyles.sheets;
  }
  set adoptedStyleSheets(sheets: UiStyleSheet[]) {
    this.adoptedStyles.replace(this.head ?? this, sheets);
  }

  createTreeWalker(
    root: UiNode,
    whatToShow: number = UiNodeFilter.SHOW_ALL,
    filter: TreeFilter | { acceptNode: TreeFilter } | null = null,
  ): UiTreeWalker {
    const accept = typeof filter === 'function' ? filter : filter?.acceptNode.bind(filter);
    return new UiTreeWalker(root, whatToShow, accept ?? null);
  }

  get documentElement(): UiElement {
    return this.realm.wrap(
      this.read('documentElement', (core) => core.document_element()),
    ) as UiElement;
  }
  get body(): UiElement | null {
    return this.querySelector('body');
  }
  get head(): UiElement | null {
    return this.querySelector('head');
  }
  get activeElement(): UiElement | null {
    const id = this.read('activeElement', (core) => core.focused());
    if (id === 0n) return this.body;
    let active = this.realm.wrap(id) as UiElement;
    for (let root = active.getRootNode(); root instanceof UiShadowRoot; root = active.getRootNode())
      active = root.host;
    return active;
  }
  createElement(tag: string): UiElement {
    const name = String(tag).toLowerCase();
    if (
      this.realm.portableCheck &&
      !UI_AUTHORING_PROFILE.html.nativeElements.includes(name) &&
      !UI_AUTHORING_PROFILE.html.documentElements.includes(name)
    ) {
      throw new UiDomError('createElement', `Unsupported element: ${name}`, [
        {
          code: 'runtime-html-surface',
          severity: 'error',
          sourcePath: '<ui-dom:createElement>',
          sourceRange: { start: 0, end: Math.max(name.length, 1), line: 1, column: 1 },
          rule: 'html-native-elements',
          actual: name,
          expected: 'an element in UI_AUTHORING_PROFILE.html',
          hint: 'Use an ordinary supported element; qualify native behavior before extending the support table.',
        },
      ]);
    }
    const id = this.read('createElement', (core) => core.create_element(String(tag)));
    this.realm.markDetachedDirty();
    return this.realm.wrap(id) as UiElement;
  }
  createElementNS(namespace: string | null, tag: string): UiElement {
    const id = this.read('createElementNS', (core) =>
      core.create_element_ns(namespace, String(tag)),
    );
    this.realm.markDetachedDirty();
    return this.realm.wrap(id) as UiElement;
  }
  createTextNode(text: string): UiNode {
    const id = this.read('createTextNode', (core) => core.create_text(String(text)));
    this.realm.markDetachedDirty();
    return this.realm.wrap(id);
  }
  createDocumentFragment(): UiFragment {
    const id = this.read('createDocumentFragment', (core) => core.create_fragment());
    this.realm.markDetachedDirty();
    return this.realm.wrap(id) as UiFragment;
  }
  importNode(node: UiNode, deep = false): UiNode {
    if (node.realm !== this.realm)
      throw new UiDomError('importNode', 'Cross-document import is outside the portable UI subset');
    return node.cloneNode(deep);
  }
  getElementById(id: string): UiElement | null {
    return this.querySelectorAll('[id]').find((node) => node.id === id) ?? null;
  }
}

class UiFragment extends UiNode {
  get innerHTML(): string {
    return this.read('innerHTML', (core) => core.inner_html(this.coreId));
  }
  set innerHTML(html: string) {
    if (this.realm.portableCheck) checkHtml(String(html), 'innerHTML');
    this.read('innerHTML', (core) => core.set_inner_html(this.coreId, String(html)));
    this.realm.bumpTextMutationEpoch();
    this.realm.markDetachedDirty();
    this.realm.reconcileFocus();
  }
  getElementById(id: string): UiElement | null {
    return this.querySelectorAll('[id]').find((node) => node.id === id) ?? null;
  }
}

export class UiShadowRoot extends UiFragment {
  readonly mode = 'open';
  private readonly adoptedStyles = new AdoptedStyleSheets();
  get adoptedStyleSheets(): UiStyleSheet[] {
    return this.adoptedStyles.sheets;
  }
  set adoptedStyleSheets(sheets: UiStyleSheet[]) {
    this.adoptedStyles.replace(this, sheets);
  }

  get host(): UiElement {
    return this.realm.wrap(this.read('host', (core) => core.shadow_host(this.coreId))) as UiElement;
  }
  get activeElement(): UiElement | null {
    const id = this.read('activeElement', (core) => core.focused());
    if (id === 0n) return null;
    let active = this.realm.wrap(id) as UiElement;
    for (;;) {
      const root = active.getRootNode();
      if (root === this) return active;
      if (!(root instanceof UiShadowRoot)) return null;
      active = root.host;
    }
  }
}

const attributeName = (name: string): string =>
  `data-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
const cssName = (name: string): string =>
  name.startsWith('--') ? name : name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
const validNumber = (value: string): boolean =>
  /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value));

/** Inertness follows the composed ancestry while the attribute remains native DOM state. */
export function isInert(node: UiNode | null): boolean {
  const modal = node?.realm.activeModal();
  for (
    let current = node;
    current;
    current = current instanceof UiShadowRoot ? current.host : current.parentNode
  ) {
    if (current instanceof UiElement && current.inert) return true;
    if (current === modal) return false;
  }
  return modal != null;
}

const ELEMENT_IDL_EVENT_TYPES = [
  'click',
  'dblclick',
  'contextmenu',
  'change',
  'input',
  'submit',
  'reset',
  'cancel',
  'close',
  'keydown',
  'keyup',
  'keypress',
  'focus',
  'blur',
  'pointerdown',
  'pointermove',
  'pointerup',
  'pointercancel',
  'pointerenter',
  'pointerleave',
  'mousedown',
  'mouseup',
  'mousemove',
  'mouseenter',
  'mouseleave',
  'wheel',
  'scroll',
  'touchstart',
  'touchmove',
  'touchend',
  'touchcancel',
  'load',
  'error',
] as const;
type ElementEventType = (typeof ELEMENT_IDL_EVENT_TYPES)[number];
type ElementEventHandler<E extends Event = Event> = (this: UiElement, event: E) => unknown;
type ElementEventHandlerSlot = { handler: ElementEventHandler; listener: EventListener };
const elementEventHandlers = new WeakMap<
  UiElement,
  Map<ElementEventType, ElementEventHandlerSlot>
>();

function getElementEventHandler(
  element: UiElement,
  type: ElementEventType,
): ElementEventHandler | null {
  return elementEventHandlers.get(element)?.get(type)?.handler ?? null;
}

function setElementEventHandler(
  element: UiElement,
  type: ElementEventType,
  handler: ElementEventHandler | null,
): void {
  const existingMap = elementEventHandlers.get(element);
  const previous = existingMap?.get(type);
  if (typeof handler !== 'function') {
    if (previous) {
      element.removeEventListener(type, previous.listener);
      existingMap?.delete(type);
    }
    return;
  }
  if (previous) {
    previous.handler = handler;
    return;
  }
  const slot: ElementEventHandlerSlot = {
    handler,
    listener: (event) => {
      if (slot.handler.call(element, event) === false) event.preventDefault();
    },
  };
  const handlers = existingMap ?? new Map<ElementEventType, ElementEventHandlerSlot>();
  if (!existingMap) elementEventHandlers.set(element, handlers);
  handlers.set(type, slot);
  element.addEventListener(type, slot.listener);
}

function isCacheableAttr(name: string): boolean {
  return name !== 'value' && name !== 'checked' && name !== 'open' && name === name.toLowerCase();
}

const NON_VISUAL_METADATA_ATTRS = new Set([
  'title',
  'aria-valuenow',
  'aria-valuemin',
  'aria-valuemax',
  'aria-valuetext',
  'aria-label',
  'aria-labelledby',
  'aria-describedby',
  'aria-live',
  'aria-atomic',
  'aria-relevant',
  'aria-roledescription',
  'aria-controls',
  'aria-owns',
  'aria-flowto',
  'aria-errormessage',
  'aria-details',
  'aria-keyshortcuts',
  'aria-placeholder',
  'aria-colcount',
  'aria-rowcount',
  'aria-colindex',
  'aria-rowindex',
  'aria-posinset',
  'aria-setsize',
  'aria-level',
]);

function isNonVisualMetadataAttr(attribute: string): boolean {
  return NON_VISUAL_METADATA_ATTRS.has(attribute);
}

export class UiElement extends UiNode {
  private resetting = false;
  private dialogReturnValue = '';
  private dialogPreviousFocus: WeakRef<UiElement> | undefined;
  private canvasBacking: NativeCanvas2DHandle | undefined;
  private canvasCtx2d: NativeCanvasRenderingContext2D | undefined;
  private attrCache: Map<string, string | null> | undefined;
  private styleCache: Map<string, string> | undefined;
  readonly dataset: DOMStringMap;
  readonly style: CSSStyleDeclaration;
  readonly classList: DOMTokenList;
  constructor(document?: BlitzDocument, id?: bigint) {
    const creation = constructingElement;
    const owner = document ?? creation?.[0];
    const node = id ?? creation?.[1];
    if (!owner || node === undefined) throw new TypeError('Illegal HTMLElement constructor');
    super(owner, node);
    this.dataset = new Proxy({} as DOMStringMap, {
      get: (_, name) =>
        typeof name === 'string'
          ? (this.getAttribute(attributeName(name)) ?? undefined)
          : undefined,
      set: (_, name, value) => {
        if (typeof name !== 'string') return false;
        this.setAttribute(attributeName(name), String(value));
        return true;
      },
      deleteProperty: (_, name) => {
        if (typeof name !== 'string') return false;
        this.removeAttribute(attributeName(name));
        return true;
      },
      has: (_, name) => typeof name === 'string' && this.hasAttribute(attributeName(name)),
      ownKeys: () =>
        this.getAttributeNames()
          .filter((name) => name.startsWith('data-'))
          .map((name) =>
            name.slice(5).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase()),
          ),
      getOwnPropertyDescriptor: () => ({ enumerable: true, configurable: true }),
    });
    const style = {
      get cssText() {
        return '';
      },
      setProperty: (name: string, value: string | null, priority = '') => {
        const nextVal = value ?? '';
        const cacheKey = `${name}\0${priority}`;
        if (this.styleCache?.get(cacheKey) === nextVal) return;
        if (this.realm.portableCheck && value)
          checkCss(
            `${name}:${value}${priority ? ` !${priority}` : ''}`,
            'style.setProperty',
            'declaration',
          );
        this.read('style.setProperty', (core) =>
          core.set_style(this.coreId, name, nextVal, priority),
        );
        this.realm.bumpLayoutMutationEpoch();
        this.styleCache ??= new Map();
        this.styleCache.set(cacheKey, nextVal);
        this.attrCache?.delete('style');
      },
      getPropertyValue: (name: string) =>
        this.read('style.getPropertyValue', (core) => core.style_value(this.coreId, name)),
      removeProperty: (name: string) => {
        const plainKey = `${name}\0`;
        const importantKey = `${name}\0important`;
        if (this.styleCache?.get(plainKey) === '' && !this.styleCache.has(importantKey)) {
          return '';
        }
        const old = style.getPropertyValue(name);
        if (old === '') {
          this.styleCache ??= new Map();
          this.styleCache.set(plainKey, '');
          return '';
        }
        style.setProperty(name, '');
        this.styleCache?.delete(importantKey);
        return old;
      },
    };
    this.style = new Proxy(style, {
      get: (target, name) =>
        name === 'cssText'
          ? (this.getAttribute('style') ?? '')
          : Reflect.has(target, name)
            ? Reflect.get(target, name)
            : typeof name === 'string'
              ? style.getPropertyValue(cssName(name))
              : undefined,
      set: (_, name, value) => {
        if (typeof name !== 'string') return false;
        if (name === 'cssText') this.setAttribute('style', String(value));
        else style.setProperty(cssName(name), String(value));
        return true;
      },
    }) as unknown as CSSStyleDeclaration;
    const tokens = () => [
      ...new Set((this.getAttribute('class') ?? '').split(/[\t\n\f\r ]+/).filter(Boolean)),
    ];
    const validate = (values: string[]) => {
      if (values.some((value) => !value || /[\t\n\f\r ]/.test(value)))
        throw new UiDomError('classList', 'InvalidCharacterError');
    };
    const element = this;
    this.classList = {
      get length() {
        return tokens().length;
      },
      get value() {
        return element.className;
      },
      set value(value: string) {
        element.className = String(value);
      },
      toString: () => this.className,
      replace: (oldToken: string, newToken: string) => {
        validate([oldToken, newToken]);
        if (!tokens().includes(oldToken)) return false;
        this.className = [
          ...new Set(tokens().map((token) => (token === oldToken ? newToken : token))),
        ].join(' ');
        return true;
      },
      forEach: (
        callback: (value: string, index: number, list: DOMTokenList) => void,
        thisArg?: unknown,
      ) =>
        tokens().forEach((token, index) => {
          callback.call(thisArg, token, index, this.classList);
        }),
      contains: (token: string) => tokens().includes(token),
      add: (...values: string[]) => {
        validate(values);
        const cur = tokens();
        if (values.every((v) => cur.includes(v))) return;
        this.className = [...new Set([...cur, ...values])].join(' ');
      },
      remove: (...values: string[]) => {
        validate(values);
        const cur = tokens();
        if (values.every((v) => !cur.includes(v))) return;
        this.className = cur.filter((token) => !values.includes(token)).join(' ');
      },
      toggle: (token: string, force?: boolean) => {
        validate([token]);
        const cur = tokens();
        const has = cur.includes(token);
        const next = force ?? !has;
        if (next === has) return next;
        if (next) this.className = [...cur, token].join(' ');
        else this.className = cur.filter((t) => t !== token).join(' ');
        return next;
      },
      item: (index: number) => tokens()[index] ?? null,
      [Symbol.iterator]: () => tokens()[Symbol.iterator](),
    } as unknown as DOMTokenList;
  }
  get localName(): string {
    return this.read('localName', (core) => core.tag_name(this.coreId));
  }
  get namespaceURI(): string | null {
    return this.read('namespaceURI', (core) => core.namespace_uri(this.coreId)) ?? null;
  }
  get tagName(): string {
    return this.namespaceURI === HTML_NAMESPACE ? this.localName.toUpperCase() : this.localName;
  }
  getAttribute(name: string): string | null {
    if (isCacheableAttr(name) && this.attrCache?.has(name)) {
      return this.attrCache.get(name) ?? null;
    }
    const val = this.read('getAttribute', (core) => core.attribute(this.coreId, name)) ?? null;
    if (isCacheableAttr(name)) {
      this.attrCache ??= new Map();
      this.attrCache.set(name, val);
    }
    return val;
  }
  getAttributeNames(): string[] {
    return this.read('getAttributeNames', (core) => core.attribute_names(this.coreId));
  }
  setAttribute(name: string, value: string): void {
    const attribute = name.toLowerCase();
    const strVal = String(value);
    const cacheable = isCacheableAttr(name);
    if (cacheable && this.attrCache?.get(name) === strVal) {
      return;
    }
    if (this.realm.portableCheck) {
      if (attribute === 'style') checkCss(strVal, 'setAttribute:style', 'declarationList');
      else {
        const tag = ['input', 'select', 'option'].includes(this.localName) ? this.localName : 'div';
        checkHtml(
          `<${tag} ${name}="${escapeAttribute(strVal)}">${tag === 'input' ? '' : `</${tag}>`}`,
          'setAttribute',
        );
      }
    }
    this.read('setAttribute', (core) => core.set_attribute(this.coreId, name, strVal));
    if (!isNonVisualMetadataAttr(attribute)) {
      this.realm.bumpLayoutMutationEpoch();
    }
    if (cacheable) {
      this.attrCache ??= new Map();
      this.attrCache.set(name, strVal);
    } else {
      this.attrCache?.delete(attribute);
    }
    if (attribute === 'style') this.styleCache?.clear();
    this.resizeCanvasForAttribute(attribute);
    if (
      attribute === 'disabled' ||
      attribute === 'hidden' ||
      attribute === 'inert' ||
      attribute === 'style'
    )
      this.realm.reconcileFocus();
  }
  removeAttribute(name: string): void {
    const attribute = name.toLowerCase();
    const cacheable = isCacheableAttr(name);
    if (cacheable && this.attrCache?.has(name) && this.attrCache.get(name) === null) {
      return;
    }
    const hadAttribute = this.canvasBacking && this.hasAttribute(name);
    this.read('removeAttribute', (core) => core.set_attribute(this.coreId, name, undefined));
    if (!isNonVisualMetadataAttr(attribute)) {
      this.realm.bumpLayoutMutationEpoch();
    }
    if (cacheable) {
      this.attrCache ??= new Map();
      this.attrCache.set(name, null);
    } else {
      this.attrCache?.delete(attribute);
    }
    if (attribute === 'style') this.styleCache?.clear();
    if (hadAttribute) this.resizeCanvasForAttribute(attribute);
  }
  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null;
  }
  toggleAttribute(name: string, force?: boolean): boolean {
    const has = this.hasAttribute(name);
    const next = force ?? !has;
    if (next === has) return next;
    if (next) this.setAttribute(name, '');
    else this.removeAttribute(name);
    return next;
  }
  matches(selector: string): boolean {
    return this.read('matches', (core) => core.matches(this.coreId, selector));
  }
  closest(selector: string): UiElement | null {
    for (let node: UiElement | null = this; node; node = node.parentElement)
      if (node.matches(selector)) return node;
    return null;
  }
  get innerHTML(): string {
    return this.read('innerHTML', (core) => core.inner_html(this.coreId));
  }
  set innerHTML(html: string) {
    if (this.realm.portableCheck) {
      if (this.localName === 'style') checkCss(String(html), 'innerHTML');
      else checkHtml(String(html), 'innerHTML', this.localName);
    }
    this.read('innerHTML', (core) => core.set_inner_html(this.coreId, String(html)));
    this.realm.bumpTextMutationEpoch();
    this.realm.markDetachedDirty();
    this.realm.reconcileFocus();
  }
  insertAdjacentHTML(position: InsertPosition, html: string): void {
    const tmp = this.realm.root.createElement('div');
    tmp.innerHTML = String(html);
    const nodes = [...tmp.childNodes];
    if (position === 'beforeend') {
      for (const n of nodes) this.appendChild(n);
    } else if (position === 'afterbegin') {
      const first = this.firstChild;
      for (const n of nodes) this.insertBefore(n, first);
    } else if (position === 'beforebegin') {
      const parent = this.parentNode;
      if (parent) for (const n of nodes) parent.insertBefore(n, this);
    } else if (position === 'afterend') {
      const parent = this.parentNode;
      const next = this.nextSibling;
      if (parent) for (const n of nodes) parent.insertBefore(n, next);
    }
  }
  get nativeCanvasHandle(): NativeCanvas2DHandle | undefined {
    return this.canvasBacking;
  }
  declare onclick: ElementEventHandler<MouseEvent> | null;
  declare ondblclick: ElementEventHandler<MouseEvent> | null;
  declare oncontextmenu: ElementEventHandler<MouseEvent> | null;
  declare onchange: ElementEventHandler | null;
  declare oninput: ElementEventHandler | null;
  declare onsubmit: ElementEventHandler | null;
  declare onreset: ElementEventHandler | null;
  declare oncancel: ElementEventHandler | null;
  declare onclose: ElementEventHandler | null;
  declare onkeydown: ElementEventHandler<KeyboardEvent> | null;
  declare onkeyup: ElementEventHandler<KeyboardEvent> | null;
  declare onkeypress: ElementEventHandler<KeyboardEvent> | null;
  declare onfocus: ElementEventHandler<FocusEvent> | null;
  declare onblur: ElementEventHandler<FocusEvent> | null;
  declare onpointerdown: ElementEventHandler<PointerEvent> | null;
  declare onpointermove: ElementEventHandler<PointerEvent> | null;
  declare onpointerup: ElementEventHandler<PointerEvent> | null;
  declare onpointercancel: ElementEventHandler<PointerEvent> | null;
  declare onpointerenter: ElementEventHandler<PointerEvent> | null;
  declare onpointerleave: ElementEventHandler<PointerEvent> | null;
  declare onmousedown: ElementEventHandler<MouseEvent> | null;
  declare onmouseup: ElementEventHandler<MouseEvent> | null;
  declare onmousemove: ElementEventHandler<MouseEvent> | null;
  declare onmouseenter: ElementEventHandler<MouseEvent> | null;
  declare onmouseleave: ElementEventHandler<MouseEvent> | null;
  declare onwheel: ElementEventHandler<WheelEvent> | null;
  declare onscroll: ElementEventHandler | null;
  declare ontouchstart: ElementEventHandler<TouchEvent> | null;
  declare ontouchmove: ElementEventHandler<TouchEvent> | null;
  declare ontouchend: ElementEventHandler<TouchEvent> | null;
  declare ontouchcancel: ElementEventHandler<TouchEvent> | null;
  declare onload: ElementEventHandler | null;
  declare onerror: ElementEventHandler | null;
  get [NATIVE_CANVAS_HANDLE](): NativeCanvas2DHandle | undefined {
    return this.canvasBacking;
  }
  get width(): number {
    return canvasDimension(this.getAttribute('width'), 300);
  }
  set width(value: number) {
    this.setAttribute('width', String(value >>> 0));
  }
  get height(): number {
    return canvasDimension(this.getAttribute('height'), 150);
  }
  set height(value: number) {
    this.setAttribute('height', String(value >>> 0));
  }
  private resizeCanvasForAttribute(attribute: string): void {
    if (this.canvasBacking && (attribute === 'width' || attribute === 'height')) {
      this.canvasBacking.resize(this.width, this.height);
    }
  }
  getContext(kind: string): NativeCanvasRenderingContext2D | null {
    if (kind !== '2d' || this.localName !== 'canvas') return null;
    if (this.canvasCtx2d) return this.canvasCtx2d;
    const Ctor = this.realm.nativeCanvas;
    if (!Ctor) return null;
    this.canvasBacking = new Ctor(this.width, this.height);
    this.canvasCtx2d = new NativeCanvasRenderingContext2D(this, this.canvasBacking);
    this.realm.registerCanvas(this);
    return this.canvasCtx2d;
  }
  /** PNG is the supported serialization format and the standard fallback for other types. */
  toDataURL(_type?: string, _quality?: unknown): string {
    if (this.localName !== 'canvas') throw new UiDomError('toDataURL', 'Expected canvas');
    const width = this.width;
    const height = this.height;
    if (width === 0 || height === 0) return 'data:,';
    const Ctor = this.realm.nativeCanvas;
    if (!Ctor) throw new UiDomError('toDataURL', 'Native Canvas2D is unavailable');
    const backing = this.canvasBacking ?? new Ctor(width, height);
    if (backing.width !== width || backing.height !== height) return 'data:,';
    return backing.encodePngDataUrl();
  }
  get content(): UiFragment {
    if (this.localName !== 'template') throw new UiDomError('content', 'Expected template');
    return this.realm.wrap(
      this.read('content', (core) => core.template_content(this.coreId)),
    ) as UiFragment;
  }
  get htmlFor(): string {
    return this.getAttribute('for') ?? '';
  }
  set htmlFor(value: string) {
    this.setAttribute('for', value);
  }
  get control(): UiElement | null {
    if (this.localName !== 'label') return null;
    if (this.htmlFor)
      return (
        this.getRootNode()
          .querySelectorAll('[id]')
          .find((node) => node.id === this.htmlFor) ?? null
      );
    return this.querySelector('input,button,textarea,select');
  }
  get open(): boolean {
    return this.hasAttribute('open');
  }
  set open(value: boolean) {
    this.toggleAttribute('open', Boolean(value));
  }
  get returnValue(): string {
    return this.dialogReturnValue;
  }
  set returnValue(value: string) {
    this.dialogReturnValue = String(value);
  }
  show(): void {
    if (this.localName !== 'dialog') throw new UiDomError('show', 'Expected dialog');
    if (this.open) return;
    this.setAttribute('open', '');
    this.realm.reconcileFocus();
  }
  showModal(): void {
    if (this.localName !== 'dialog') throw new UiDomError('showModal', 'Expected dialog');
    if (!this.isConnected) {
      throw new UiDomError('showModal', 'InvalidStateError: dialog is not connected');
    }
    const previous = this.realm.focused();
    if (!this.read('showModal', (core) => core.show_modal(this.coreId))) return;
    if (previous) this.dialogPreviousFocus = new WeakRef(previous);
    this.realm.reconcileFocus();
    if (this.realm.activeModal() !== this || this.realm.focused()) return;
    const autofocus = this.querySelector('[autofocus]');
    if (autofocus && this.realm.focus(autofocus)) return;
    const first = this.read('showModal.focus', (core) => core.sequential_focus_target(false));
    if (first !== 0n) this.realm.focus(this.realm.wrap(first) as UiElement);
  }
  close(returnValue?: string): void {
    if (this.localName !== 'dialog') throw new UiDomError('close', 'Expected dialog');
    if (!this.open) return;
    const wasActive = this.realm.activeModal() === this;
    const focused = this.realm.focused();
    if (returnValue !== undefined) this.dialogReturnValue = String(returnValue);
    this.removeAttribute('open');
    this.realm.reconcileFocus();
    const previous = this.dialogPreviousFocus?.deref();
    this.dialogPreviousFocus = undefined;
    const current = this.realm.focused();
    if (wasActive && (current === focused || current === null)) {
      if (!this.realm.focus(previous?.isConnected ? previous : null)) this.realm.focus(null);
    }
    this.dispatchEvent(new UiEvent('close'));
  }
  add(element: UiNode, before?: UiNode | number | null): void {
    if (typeof before === 'number') {
      const ref = this.options[before] ?? null;
      this.insertBefore(element, ref);
      return;
    }
    this.insertBefore(element, before ?? null);
  }
  select(): void {}
  get tabIndex(): number {
    const attribute = this.getAttribute('tabindex');
    return attribute === null
      ? ['input', 'button', 'textarea', 'select', 'summary'].includes(this.localName)
        ? 0
        : -1
      : Number.parseInt(attribute, 10) || 0;
  }
  set tabIndex(value: number) {
    this.setAttribute('tabindex', String(value));
  }
  get readOnly(): boolean {
    return this.hasAttribute('readonly');
  }
  set readOnly(value: boolean) {
    this.toggleAttribute('readonly', Boolean(value));
  }
  get maxLength(): number {
    return this.hasAttribute('maxlength') ? Number(this.getAttribute('maxlength')) : -1;
  }
  set maxLength(value: number) {
    if (value < 0) throw new UiDomError('maxLength', 'IndexSizeError');
    this.setAttribute('maxlength', String(value));
  }
  get draggable(): boolean {
    const value = this.getAttribute('draggable')?.toLowerCase();
    if (value === 'true') return true;
    if (value === 'false') return false;
    return this.localName === 'img' || (this.localName === 'a' && this.hasAttribute('href'));
  }
  set draggable(value: boolean) {
    this.setAttribute('draggable', String(Boolean(value)));
  }
  get id(): string {
    return this.getAttribute('id') ?? '';
  }
  set id(value: string) {
    this.setAttribute('id', value);
  }
  get className(): string {
    return this.getAttribute('class') ?? '';
  }
  set className(value: string) {
    this.setAttribute('class', value);
  }
  get src(): string {
    const value = this.getAttribute('src');
    if (value === null) return '';
    try {
      return new URL(value, this.realm.baseUrl).href;
    } catch {
      return value;
    }
  }
  set src(value: string) {
    this.setAttribute('src', value);
  }
  get title(): string {
    return this.getAttribute('title') ?? '';
  }
  set title(value: string) {
    this.setAttribute('title', value);
  }
  get lang(): string {
    return this.getAttribute('lang') ?? '';
  }
  set lang(value: string) {
    this.setAttribute('lang', value);
  }
  get dir(): string {
    return this.getAttribute('dir') ?? '';
  }
  set dir(value: string) {
    this.setAttribute('dir', value);
  }
  get disabled(): boolean {
    return this.hasAttribute('disabled');
  }
  set disabled(value: boolean) {
    this.toggleAttribute('disabled', Boolean(value));
  }
  get hidden(): boolean {
    return this.hasAttribute('hidden');
  }
  set hidden(value: boolean) {
    this.toggleAttribute('hidden', Boolean(value));
  }
  get inert(): boolean {
    return this.hasAttribute('inert');
  }
  set inert(value: boolean) {
    this.toggleAttribute('inert', Boolean(value));
  }
  get required(): boolean {
    return this.hasAttribute('required');
  }
  set required(value: boolean) {
    this.toggleAttribute('required', Boolean(value));
  }
  get checkable(): boolean {
    return this.localName === 'input' && ['checkbox', 'radio'].includes(this.type);
  }
  get checked(): boolean {
    return this.read('checked', (core) => core.input_checked(this.coreId));
  }
  set checked(value: boolean) {
    this.read('checked', (core) => core.set_input_checked(this.coreId, Boolean(value)));
    this.realm.bumpLayoutMutationEpoch();
  }
  get defaultChecked(): boolean {
    return this.hasAttribute('checked');
  }
  set defaultChecked(value: boolean) {
    this.toggleAttribute('checked', Boolean(value));
  }
  get options(): UiElement[] {
    return Array.from(
      this.read('options', (core) => core.select_options(this.coreId)),
      (id) => this.realm.wrap(id) as UiElement,
    );
  }
  get tBodies(): UiElement[] {
    return this.localName === 'table'
      ? this.children.filter((child) => child.localName === 'tbody')
      : [];
  }
  get tHead(): UiElement | null {
    return this.localName === 'table'
      ? (this.children.find((child) => child.localName === 'thead') ?? null)
      : null;
  }
  get tFoot(): UiElement | null {
    return this.localName === 'table'
      ? (this.children.find((child) => child.localName === 'tfoot') ?? null)
      : null;
  }
  get rows(): UiElement[] | number {
    if (this.localName === 'textarea') {
      const parsed = Number.parseInt(this.getAttribute('rows') ?? '', 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 2;
    }
    if (this.localName === 'thead' || this.localName === 'tbody' || this.localName === 'tfoot') {
      return this.children.filter((child) => child.localName === 'tr');
    }
    if (this.localName !== 'table') return [];
    const headRows: UiElement[] = [];
    const bodyRows: UiElement[] = [];
    const footRows: UiElement[] = [];
    for (const child of this.children) {
      if (child.localName === 'thead') {
        headRows.push(...child.children.filter((row) => row.localName === 'tr'));
      } else if (child.localName === 'tbody') {
        bodyRows.push(...child.children.filter((row) => row.localName === 'tr'));
      } else if (child.localName === 'tr') {
        bodyRows.push(child);
      } else if (child.localName === 'tfoot') {
        footRows.push(...child.children.filter((row) => row.localName === 'tr'));
      }
    }
    return [...headRows, ...bodyRows, ...footRows];
  }
  get cells(): UiElement[] {
    return this.localName === 'tr'
      ? this.children.filter((child) => child.localName === 'td' || child.localName === 'th')
      : [];
  }
  get selectedOptions(): UiElement[] {
    return this.options.filter((option) => option.selected);
  }
  get selectedIndex(): number {
    return this.read('selectedIndex', (core) => core.select_index(this.coreId));
  }
  set selectedIndex(value: number) {
    this.read('selectedIndex', (core) => core.set_select_index(this.coreId, Number(value) | 0));
    this.realm.bumpLayoutMutationEpoch();
  }
  get selected(): boolean {
    return this.read('selected', (core) => core.option_selected(this.coreId));
  }
  set selected(value: boolean) {
    this.read('selected', (core) => core.set_option_selected(this.coreId, Boolean(value)));
    this.realm.bumpLayoutMutationEpoch();
  }
  get defaultSelected(): boolean {
    return this.hasAttribute('selected');
  }
  set defaultSelected(value: boolean) {
    this.toggleAttribute('selected', Boolean(value));
  }
  get text(): string {
    return (this.textContent ?? '').replace(/[\t\n\f\r ]+/g, ' ').trim();
  }
  set text(value: string) {
    this.textContent = String(value);
  }
  get label(): string {
    return this.getAttribute('label') ?? this.text;
  }
  set label(value: string) {
    this.setAttribute('label', value);
  }
  get multiple(): boolean {
    return this.hasAttribute('multiple');
  }
  set multiple(value: boolean) {
    this.toggleAttribute('multiple', Boolean(value));
  }
  get size(): number {
    return Math.max(0, Number(this.getAttribute('size')) || 0);
  }
  set size(value: number) {
    this.setAttribute('size', String(Number(value) >>> 0));
  }
  radioGroup(): UiElement[] {
    return Array.from(
      this.read('radioGroup', (core) => core.radio_group(this.coreId)),
      (id) => this.realm.wrap(id) as UiElement,
    );
  }
  get name(): string {
    return this.getAttribute('name') ?? '';
  }
  set name(value: string) {
    this.setAttribute('name', value);
  }
  get type(): string {
    if (this.localName === 'select') return this.multiple ? 'select-multiple' : 'select-one';
    return this.getAttribute('type') ?? (this.localName === 'button' ? 'submit' : 'text');
  }
  set type(value: string) {
    this.setAttribute('type', value);
  }
  get min(): string {
    return this.getAttribute('min') ?? '';
  }
  set min(value: string) {
    this.setAttribute('min', value);
  }
  get max(): string {
    return this.getAttribute('max') ?? '';
  }
  set max(value: string) {
    this.setAttribute('max', value);
  }
  get step(): string {
    return this.getAttribute('step') ?? '';
  }
  set step(value: string) {
    this.setAttribute('step', value);
  }
  get value(): string {
    if (this.localName === 'progress' || this.localName === 'meter') {
      return this.getAttribute('value') ?? '0';
    }
    return this.read('value', (core) => core.input_value(this.coreId));
  }
  get defaultValue(): string {
    return this.getAttribute('value') ?? '';
  }
  set defaultValue(value: string) {
    this.setAttribute('value', value);
  }
  set value(value: string) {
    const text = String(value);
    if (this.localName === 'progress' || this.localName === 'meter') {
      this.setAttribute('value', text);
      return;
    }
    this.read('value', (core) =>
      core.set_input_value(this.coreId, this.type === 'number' && !validNumber(text) ? '' : text),
    );
    this.realm.bumpLayoutMutationEpoch();
  }
  get valueAsNumber(): number {
    return ['number', 'range'].includes(this.type) && validNumber(this.value)
      ? Number(this.value)
      : NaN;
  }
  set valueAsNumber(value: number) {
    if (!['number', 'range'].includes(this.type))
      throw new UiDomError('valueAsNumber', 'InvalidStateError');
    if (!Number.isFinite(value) && !Number.isNaN(value))
      throw new TypeError('valueAsNumber must be finite or NaN');
    this.value = Number.isNaN(value) ? '' : String(value);
  }
  stepUp(count = 1): void {
    this.read('stepUp', (core) => core.input_step(this.coreId, count));
    this.realm.bumpLayoutMutationEpoch();
  }
  stepDown(count = 1): void {
    this.stepUp(-count);
  }
  get validity(): ValidityState {
    const value = this.value;
    const number = this.valueAsNumber;
    const numeric = this.type === 'number' && !Number.isNaN(number);
    const base = validNumber(this.min)
      ? Number(this.min)
      : validNumber(this.getAttribute('value') ?? '')
        ? Number(this.getAttribute('value'))
        : 0;
    const step = validNumber(this.step) && Number(this.step) > 0 ? Number(this.step) : 1;
    const count = (number - base) / step;
    const radioGroup = this.type === 'radio' ? this.radioGroup() : null;
    const flags = {
      badInput:
        this.type === 'number' &&
        this.read('validity', (core) => core.input_bad_input(this.coreId)),
      customError: false,
      patternMismatch: false,
      tooLong: false,
      tooShort: false,
      typeMismatch: false,
      valueMissing: radioGroup
        ? radioGroup.some((input) => input.required) && !radioGroup.some((input) => input.checked)
        : this.required &&
          (this.localName === 'select'
            ? this.selectedIndex < 0 ||
              (this.selectedIndex === 0 && this.options[0]?.parentElement === this && value === '')
            : this.type === 'checkbox'
              ? !this.checked
              : this.localName === 'textarea'
                ? this.willValidate && value === ''
                : value === ''),
      rangeUnderflow: numeric && validNumber(this.min) && number < Number(this.min),
      rangeOverflow: numeric && validNumber(this.max) && number > Number(this.max),
      stepMismatch:
        numeric &&
        this.step !== 'any' &&
        Math.abs(count - Math.round(count)) > Number.EPSILON * Math.max(1, Math.abs(count)) * 8,
    };
    return { ...flags, valid: !Object.values(flags).some(Boolean) };
  }
  get willValidate(): boolean {
    if (this.localName === 'select') return !this.disabled;
    return (
      (this.localName === 'textarea' || (this.localName === 'input' && this.type !== 'hidden')) &&
      !this.disabled &&
      !this.hasAttribute('readonly')
    );
  }
  get validationMessage(): string {
    if (!this.willValidate) return '';
    const validity = this.validity;
    if (validity.badInput) return 'Please enter a number.';
    if (validity.valueMissing)
      return this.type === 'checkbox' || this.type === 'radio'
        ? 'Please select this option.'
        : this.localName === 'select'
          ? 'Please select an item in the list.'
          : 'Please fill out this field.';
    if (validity.rangeUnderflow) return `Value must be greater than or equal to ${this.min}.`;
    if (validity.rangeOverflow) return `Value must be less than or equal to ${this.max}.`;
    if (validity.stepMismatch) {
      const step = validNumber(this.step) && Number(this.step) > 0 ? this.step : '1';
      return `Please enter a valid value in steps of ${step}.`;
    }
    return '';
  }
  checkValidity(): boolean {
    if (this.localName === 'form') {
      let valid = true;
      for (const input of this.querySelectorAll('input,select,textarea')) {
        if (input.closest('form') !== this) continue;
        valid = input.checkValidity() && valid;
        if (this.realm.isDisposed) break;
      }
      return valid;
    }
    if (!this.willValidate || this.validity.valid) return true;
    this.dispatchEvent(new UiEvent('invalid', { cancelable: true }));
    return false;
  }
  reportValidity(): boolean {
    if (this.localName === 'form') {
      let valid = true;
      const unhandled: UiElement[] = [];
      for (const input of this.querySelectorAll('input,select,textarea')) {
        if (input.closest('form') !== this || !input.willValidate || input.validity.valid) continue;
        valid = false;
        if (input.dispatchEvent(new UiEvent('invalid', { cancelable: true })))
          unhandled.push(input);
        if (this.realm.isDisposed) return false;
      }
      for (const input of unhandled) {
        if (input.closest('form') !== this) continue;
        const accepted = this.realm.focus(input);
        if (this.realm.isDisposed) return false;
        if (!accepted) continue;
        if (this.realm.focused() === input) input.reveal('center-if-needed', 'center-if-needed');
        if (!this.realm.isDisposed) input.showValidationMessage();
        break;
      }
      return valid;
    }
    if (!this.willValidate || this.validity.valid) {
      this.showValidationMessage();
      return true;
    }
    if (
      this.dispatchEvent(new UiEvent('invalid', { cancelable: true })) &&
      !this.realm.isDisposed
    ) {
      this.focus();
      if (!this.realm.isDisposed) this.showValidationMessage();
    }
    return false;
  }
  private showValidationMessage(): void {
    this.read('reportValidity', (core) =>
      core.show_validation_message(this.coreId, this.validationMessage),
    );
  }
  focus(options?: FocusOptions, source: FocusSource = 'script'): void {
    this.realm.focus(this, source);
    if (!this.realm.isDisposed && !options?.preventScroll && this.realm.focused() === this)
      this.reveal('center-if-needed', 'center-if-needed');
  }
  blur(): void {
    if (this.realm.focused() === this) this.realm.focus(null);
  }
  setPointerCapture(pointerId: number): void {
    if (!Number.isSafeInteger(pointerId))
      throw new TypeError('Pointer capture id must be an integer');
    this.realm.pointerCapture?.set(this, pointerId);
  }
  releasePointerCapture(pointerId: number): void {
    if (!Number.isSafeInteger(pointerId))
      throw new TypeError('Pointer capture id must be an integer');
    this.realm.pointerCapture?.release(this, pointerId);
  }
  hasPointerCapture(pointerId: number): boolean {
    if (!Number.isSafeInteger(pointerId)) return false;
    return this.realm.pointerCapture?.has(this, pointerId) ?? false;
  }
  private scrollMetrics(): Float64Array {
    return this.read('scroll', (core) => core.scroll_metrics(this.coreId));
  }
  get scrollLeft(): number {
    return this.scrollMetrics()[0] ?? 0;
  }
  set scrollLeft(value: number) {
    this.scrollTo(value, this.scrollTop);
  }
  get scrollTop(): number {
    return this.scrollMetrics()[1] ?? 0;
  }
  set scrollTop(value: number) {
    this.scrollTo(this.scrollLeft, value);
  }
  get scrollWidth(): number {
    return Math.round(this.scrollMetrics()[2] ?? 0);
  }
  get scrollHeight(): number {
    return Math.round(this.scrollMetrics()[3] ?? 0);
  }
  get clientWidth(): number {
    return Math.round(this.scrollMetrics()[4] ?? 0);
  }
  get clientHeight(): number {
    return Math.round(this.scrollMetrics()[5] ?? 0);
  }
  get clientLeft(): number {
    return Math.round(this.scrollMetrics()[6] ?? 0);
  }
  get clientTop(): number {
    return Math.round(this.scrollMetrics()[7] ?? 0);
  }
  private safeBoundingRect(): DOMRect | null {
    if (!this.isConnected) return null;
    try {
      return this.getBoundingClientRect();
    } catch {
      return null;
    }
  }
  get offsetParent(): UiElement | null {
    if (!this.isConnected || this.localName === 'body' || this.localName === 'html') return null;
    const display = this.read('offsetParent.display', (core) =>
      core.computed_style(this.coreId, 'display'),
    );
    if (display === 'none') return null;
    const pos = this.read('offsetParent.position', (core) =>
      core.computed_style(this.coreId, 'position'),
    );
    if (pos === 'fixed') return null;
    let current = this.parentElement;
    while (current && current.localName !== 'body' && current.localName !== 'html') {
      const node = current;
      const currentPos = node.read('offsetParent.ancestor', (core) =>
        core.computed_style(node.coreId, 'position'),
      );
      if (
        (currentPos !== '' && currentPos !== 'static') ||
        node.localName === 'td' ||
        node.localName === 'th' ||
        node.localName === 'table'
      ) {
        return node;
      }
      current = node.parentElement;
    }
    return this.realm.root.body;
  }
  get offsetWidth(): number {
    const rect = this.safeBoundingRect();
    return rect ? Math.round(rect.width) : 0;
  }
  get offsetHeight(): number {
    const rect = this.safeBoundingRect();
    return rect ? Math.round(rect.height) : 0;
  }
  get offsetLeft(): number {
    if (this.localName === 'body' || this.localName === 'html') return 0;
    const rect = this.safeBoundingRect();
    if (!rect) return 0;
    const parent = this.offsetParent;
    if (!parent) return Math.round(rect.left);
    const parentRect = parent.safeBoundingRect();
    if (!parentRect) return Math.round(rect.left);
    return Math.round(rect.left - parentRect.left - parent.clientLeft + parent.scrollLeft);
  }
  get offsetTop(): number {
    if (this.localName === 'body' || this.localName === 'html') return 0;
    const rect = this.safeBoundingRect();
    if (!rect) return 0;
    const parent = this.offsetParent;
    if (!parent) return Math.round(rect.top);
    const parentRect = parent.safeBoundingRect();
    if (!parentRect) return Math.round(rect.top);
    return Math.round(rect.top - parentRect.top - parent.clientTop + parent.scrollTop);
  }
  scrollTo(x: number | ScrollToOptions = {}, y?: number): void {
    const left = typeof x === 'number' ? x : (x.left ?? this.scrollLeft);
    const top = typeof x === 'number' ? (y ?? 0) : (x.top ?? this.scrollTop);
    const before = [this.scrollLeft, this.scrollTop];
    this.read('scrollTo', (core) =>
      core.scroll_to(this.coreId, Number.isFinite(left) ? left : 0, Number.isFinite(top) ? top : 0),
    );
    if (before[0] !== this.scrollLeft || before[1] !== this.scrollTop) {
      this.realm.bumpLayoutMutationEpoch();
      this.dispatchEvent(new UiEvent('scroll'));
    }
  }
  scroll(x: number | ScrollToOptions = {}, y?: number): void {
    this.scrollTo(x, y);
  }
  scrollBy(x: number | ScrollToOptions = {}, y?: number): void {
    this.scrollTo(
      this.scrollLeft + (typeof x === 'number' ? x : (x.left ?? 0)),
      this.scrollTop + (typeof x === 'number' ? (y ?? 0) : (x.top ?? 0)),
    );
  }
  scrollIntoView(options: boolean | ScrollIntoViewOptions = {}): void {
    const block =
      typeof options === 'boolean' ? (options ? 'start' : 'end') : (options.block ?? 'start');
    const inline = typeof options === 'boolean' ? 'nearest' : (options.inline ?? 'nearest');
    this.reveal(block, inline);
  }
  private reveal(block: string, inline: string): void {
    const changed = this.read('scrollIntoView', (core) =>
      core.scroll_into_view(this.coreId, block, inline),
    );
    if (changed.length > 0) this.realm.bumpLayoutMutationEpoch();
    for (const id of changed) {
      if (this.realm.isDisposed) break;
      this.realm.wrap(id).dispatchEvent(new UiEvent('scroll'));
    }
  }
  getBoundingClientRect(): DOMRect {
    const [x = 0, y = 0, width = 0, height = 0] = this.read('getBoundingClientRect', (core) =>
      core.rect(this.coreId),
    );
    return {
      x,
      y,
      width,
      height,
      top: y,
      left: x,
      right: x + width,
      bottom: y + height,
      toJSON() {
        return { x, y, width, height };
      },
    } as DOMRect;
  }
  click(): void {
    if (!this.disabled)
      this.dispatchEvent(
        new UiEvent('click', {
          bubbles: true,
          cancelable: true,
          composed: true,
          timeStamp: this.realm.time,
        }),
      );
  }
  requestSubmit(submitter?: UiElement): void {
    if (this.localName !== 'form') throw new UiDomError('requestSubmit', 'Expected form');
    if (submitter && (submitter.type !== 'submit' || submitter.closest('form') !== this))
      throw new UiDomError('requestSubmit', 'Invalid submitter');
    if (!this.reportValidity()) return;
    this.dispatchEvent(
      new UiEvent('submit', {
        bubbles: true,
        cancelable: true,
        ...(submitter ? { submitter } : {}),
      }),
    );
  }
  reset(): void {
    if (this.localName !== 'form') throw new UiDomError('reset', 'Expected form');
    if (this.resetting) return;
    this.resetting = true;
    try {
      if (
        this.dispatchEvent(new UiEvent('reset', { bubbles: true, cancelable: true })) &&
        !this.realm.isDisposed
      ) {
        this.read('reset', (core) => core.reset_form(this.coreId));
        this.realm.bumpTextMutationEpoch();
        for (const listener of [...this.realm.formResetListeners]) {
          if (this.realm.isDisposed) return;
          if (this.realm.formResetListeners.has(listener)) listener(this);
        }
      }
    } finally {
      this.resetting = false;
    }
  }
  /** HTML legacy preactivation exposes the new state during click and rolls it back on cancel. */
  prepareActivation(): ((canceled: boolean) => void) | undefined {
    if (!this.checkable || this.disabled) return undefined;
    const checked = this.checked;
    const radio = this.type === 'radio';
    const previous = radio ? this.radioGroup().find((input) => input.checked) : undefined;
    this.checked = radio || !checked;
    return (canceled) => {
      if (canceled) {
        this.checked = radio ? false : checked;
        if (previous && this.radioGroup().includes(previous)) previous.checked = true;
      } else if (this.isConnected && (!radio || !checked)) {
        this.dispatchEvent(new UiEvent('input', { bubbles: true, composed: true }));
        if (!this.realm.isDisposed) this.dispatchEvent(new UiEvent('change', { bubbles: true }));
      }
    };
  }
  activate(event: UiEvent): void {
    if (event.type !== 'click' || this.disabled) return;
    const byPointer = 'pointerType' in event && Boolean(event.pointerType);
    if ((this.localName === 'button' || this.localName === 'input') && this.type === 'submit')
      this.closest('form')?.requestSubmit(this);
    else if ((this.localName === 'button' || this.localName === 'input') && this.type === 'reset') {
      const owner = this.read('reset.form', (core) => core.form_owner(this.coreId));
      if (owner !== 0n) (this.realm.wrap(owner) as UiElement).reset();
    } else if (this.localName === 'label') {
      const control = this.control;
      if (control && !control.disabled) {
        control.focus(undefined, byPointer ? 'pointer' : 'script');
        if (!this.realm.isDisposed) control.click();
      }
    } else if (this.localName === 'summary' && this.parentElement?.localName === 'details') {
      const details = this.parentElement;
      details.open = !details.open;
      details.dispatchEvent(new UiEvent('toggle'));
    } else if (this.localName === 'input') this.focus(undefined, byPointer ? 'pointer' : 'script');
  }
  get shadowRoot(): UiShadowRoot | null {
    const id = this.read('shadowRoot', (core) => core.shadow_root(this.coreId));
    return id === 0n ? null : (this.realm.wrap(id) as UiShadowRoot);
  }
  attachShadow(init: ShadowRootInit): UiShadowRoot {
    if (init.mode !== 'open' || init.delegatesFocus || init.slotAssignment === 'manual') {
      throw new UiDomError(
        'attachShadow',
        'Only open shadow roots without delegated focus or manual slots are supported',
      );
    }
    const id = this.read('attachShadow', (core) => core.attach_shadow(this.coreId));
    this.realm.markDetachedDirty();
    return this.realm.wrap(id) as UiShadowRoot;
  }
}

for (const type of ELEMENT_IDL_EVENT_TYPES) {
  Object.defineProperty(UiElement.prototype, `on${type}`, {
    configurable: true,
    enumerable: true,
    get(this: UiElement) {
      return getElementEventHandler(this, type);
    },
    set(this: UiElement, handler: ElementEventHandler | null) {
      setElementEventHandler(this, type, handler);
    },
  });
}
