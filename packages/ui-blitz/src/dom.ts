import {
  parseCssAuthoring,
  parseHtmlAuthoring,
  UI_AUTHORING_PROFILE,
} from '@forgeax/engine-ui/authoring';
import { parseStyleDeclarations, UiClassList, UiStyleDeclaration } from './dom-style-classlist.js';

export { parseStyleDeclarations } from './dom-style-classlist.js';

export { UiClassList, UiStyleDeclaration };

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

const DYNAMIC_PSEUDO_SELECTOR_RE =
  /:(hover|focus|active|checked|valid|invalid|enabled|disabled|required|optional|read-|in-range|out-of-range|indeterminate|placeholder-shown|default|target|modal|open|empty|autofill|user-|any-link|link|visited|fullscreen|playing|paused|seeking|buffering|stalled|muted|volume-locked|defined|host|slotted|part)/i;

function isDynamicSelectorUncacheable(selector: string): boolean {
  if (selector.includes('[style') || selector.includes('\\')) return true;
  return selector.includes(':') && DYNAMIC_PSEUDO_SELECTOR_RE.test(selector);
}

function areEpochPairsValid(
  pairs: readonly (readonly [string, number])[],
  epochs: ReadonlyMap<string, number>,
): boolean {
  for (let i = 0; i < pairs.length; i++) {
    const entry = pairs[i];
    if (entry && (epochs.get(entry[0]) ?? 0) !== entry[1]) return false;
  }
  return true;
}

function isSimpleSubtreeScopedSelector(
  curSubtreeEpoch: number,
  checkAttrFallback: boolean,
  stripped: string,
): boolean {
  if (curSubtreeEpoch < 0 || checkAttrFallback) return false;
  const trimmed = stripped.trim();
  if (trimmed.length === 0 || /[:>+~]/.test(trimmed)) return false;
  return trimmed.split(',').every((part) => {
    const t = part.trim();
    return t.length > 0 && !/\s/.test(t);
  });
}

interface SelectorCacheEntry {
  scopeSubtreeOnly: boolean;
  bulkEpoch: number;
  scopeSubtreeEpoch: number;
  structEpoch: number;
  idEpoch: number;
  classFallbackEpoch: number;
  attrFallbackEpoch: number;
  classes: readonly (readonly [string, number])[];
  attrs: readonly (readonly [string, number])[];
  checkId: boolean;
  checkAttrFallback: boolean;
  result: readonly bigint[];
}

/** The cache retains facade identity, never parent/child/value/layout state. */
export class BlitzDocument {
  readonly nodes = new Map<bigint, WeakRef<UiNode>>();
  private detachedDirty = true;
  private detachedMutationCount = 0;
  private autoCollectCooldown = 0;
  private gcDetachedDirty = false;
  private gcCollectCooldown = 0;
  private retainedScratch = new BigUint64Array(256);
  private readonly nodeFinalizer: FinalizationRegistry<bigint> | null =
    typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry<bigint>((id) => {
          if (this.disposed) return;
          const ref = this.nodes.get(id);
          if (ref !== undefined && ref.deref() === undefined) {
            this.nodes.delete(id);
          }
          this.gcDetachedDirty = true;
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
  private disposing = false;
  get isDisposed(): boolean {
    return this.disposed;
  }
  readonly focusListeners = new Set<() => void>();
  readonly formResetListeners = new Set<(form: UiElement) => void>();
  private textEpoch = 0;
  private layoutEpoch = 0;
  private rectEpoch = 0;
  private visualEpoch = 0;
  private connectEpoch = 0;
  private bulkTopologyEpoch = 0;
  private structSelectorEpoch = 0;
  private idSelectorEpoch = 0;
  private classFallbackEpoch = 0;
  private attrFallbackEpoch = 0;
  private readonly classTokenEpochs = new Map<string, number>();
  private readonly attrNameEpochs = new Map<string, number>();
  private readonly selectorCache = new Map<string, SelectorCacheEntry>();
  private cachedCoreLayoutVersion = -1;
  private cachedCoreLayoutVersionMutationEpoch = -1;
  private layoutVersionMutationEpoch = 0;
  private geometryCacheVersion = -1;
  private geometryCachePixelRatio = -1;
  private readonly geometryCache = new Map<bigint, Float64Array>();
  private focusRevision = 0;
  private cachedDocumentElementId: bigint | undefined;
  private cachedBodyId: bigint | null | undefined;
  private cachedHeadId: bigint | null | undefined;
  private cachedFocusedId: bigint | undefined;
  private cachedActiveModalId: bigint | undefined;
  private cachedActiveModalLayoutEpoch = -1;
  time = 0;
  private textCacheUsed = false;
  markTextCacheUsed(): void {
    this.textCacheUsed = true;
  }
  get hasTextCacheUsed(): boolean {
    return this.textCacheUsed;
  }
  get textMutationEpoch(): number {
    return this.textEpoch;
  }
  get layoutMutationEpoch(): number {
    return this.layoutEpoch;
  }
  get rectMutationEpoch(): number {
    return this.rectEpoch;
  }
  get visualStyleEpoch(): number {
    return this.visualEpoch;
  }
  get topologyEpoch(): number {
    return this.bulkTopologyEpoch;
  }
  get connectMutationEpoch(): number {
    return this.connectEpoch;
  }
  get structureEpoch(): number {
    return this.structSelectorEpoch;
  }
  bumpConnectEpoch(): void {
    this.connectEpoch++;
  }
  bumpTextMutationEpoch(): void {
    this.textEpoch++;
    this.layoutEpoch++;
    this.rectEpoch++;
    this.visualEpoch++;
    this.layoutVersionMutationEpoch++;
  }
  bumpLayoutMutationEpoch(): void {
    this.layoutEpoch++;
    this.rectEpoch++;
    this.visualEpoch++;
    this.layoutVersionMutationEpoch++;
  }
  bumpVisualStyleEpoch(): void {
    this.rectEpoch++;
    this.visualEpoch++;
    this.layoutVersionMutationEpoch++;
    this.syncCoreFocusAfterResolve();
  }
  /** Invalidates computed styles for paint-only inline properties without busting rect or layoutVersion caches. */
  bumpPaintOnlyStyleEpoch(): void {
    this.visualEpoch++;
  }
  /** Invalidates computed styles, post-transform client rects, and scrollable overflow metrics without busting layoutMutationEpoch or layoutVersion caches. */
  bumpTransformStyleEpoch(): void {
    this.visualEpoch++;
    this.rectEpoch++;
  }
  /** Invalidates computed-style/rect caches after a paint pass without busting `cachedCoreLayoutVersion`. */
  markPainted(): void {
    this.visualEpoch++;
    this.rectEpoch++;
    this.syncCoreFocusAfterResolve();
  }
  bumpBulkTopologyEpoch(): void {
    this.connectEpoch++;
    this.bulkTopologyEpoch++;
    this.structSelectorEpoch++;
    this.idSelectorEpoch++;
    this.classFallbackEpoch++;
    this.attrFallbackEpoch++;
    this.rectEpoch++;
    this.visualEpoch++;
    this.layoutVersionMutationEpoch++;
    this.cachedDocumentElementId = undefined;
    this.cachedBodyId = undefined;
    this.cachedHeadId = undefined;
    this.cachedActiveModalId = undefined;
  }
  bumpClassTokensChanged(oldTokens: readonly string[], newTokens: readonly string[]): void {
    this.bumpAttrNameEpoch('class');
    for (let i = 0; i < oldTokens.length; i++) {
      const t = oldTokens[i];
      if (t === undefined) continue;
      if (newTokens.indexOf(t) === -1) this.bumpClassTokenEpoch(t);
    }
    for (let i = 0; i < newTokens.length; i++) {
      const t = newTokens[i];
      if (t === undefined) continue;
      if (oldTokens.indexOf(t) === -1) this.bumpClassTokenEpoch(t);
    }
  }
  bumpSelectorEpoch(
    kind: 'struct' | 'id' | 'class' | 'attr' = 'struct',
    detail?: string,
    prevClass?: string | null,
  ): void {
    if (kind === 'struct') {
      this.structSelectorEpoch++;
      this.idSelectorEpoch++;
      this.classFallbackEpoch++;
      this.attrFallbackEpoch++;
    } else if (kind === 'id') {
      this.idSelectorEpoch++;
      this.bumpAttrNameEpoch('id');
    } else if (kind === 'class') {
      this.bumpAttrNameEpoch('class');
      if (prevClass === undefined) {
        this.classFallbackEpoch++;
      } else {
        const oldTokens = prevClass ? tokenizeClassAttr(prevClass) : EMPTY_CLASS_TOKENS;
        const newTokens = detail ? tokenizeClassAttr(detail) : EMPTY_CLASS_TOKENS;
        for (let i = 0; i < oldTokens.length; i++) {
          const t = oldTokens[i];
          if (t === undefined) continue;
          if (newTokens.indexOf(t) === -1) this.bumpClassTokenEpoch(t);
        }
        for (let i = 0; i < newTokens.length; i++) {
          const t = newTokens[i];
          if (t === undefined) continue;
          if (oldTokens.indexOf(t) === -1) this.bumpClassTokenEpoch(t);
        }
      }
    } else if (detail) {
      this.bumpAttrNameEpoch(detail);
    } else {
      this.attrFallbackEpoch++;
    }
  }
  private bumpClassTokenEpoch(token: string): void {
    if (this.classTokenEpochs.size >= 512 && !this.classTokenEpochs.has(token)) {
      this.classTokenEpochs.clear();
      this.classFallbackEpoch++;
      return;
    }
    this.classTokenEpochs.set(token, (this.classTokenEpochs.get(token) ?? 0) + 1);
  }
  private bumpAttrNameEpoch(attr: string): void {
    if (this.attrNameEpochs.size >= 256 && !this.attrNameEpochs.has(attr)) {
      this.attrNameEpochs.clear();
      this.attrFallbackEpoch++;
      return;
    }
    this.attrNameEpochs.set(attr, (this.attrNameEpochs.get(attr) ?? 0) + 1);
  }
  getCoreLayoutVersion(): number {
    if (
      this.cachedCoreLayoutVersion >= 0 &&
      this.cachedCoreLayoutVersionMutationEpoch === this.layoutVersionMutationEpoch
    ) {
      return this.cachedCoreLayoutVersion;
    }
    const v = this.read('layoutVersion', (core) => {
      const fastCore = core as unknown as { layout_version?: () => number };
      return typeof fastCore.layout_version === 'function' ? fastCore.layout_version() : -1;
    });
    this.cachedCoreLayoutVersion = v;
    this.cachedCoreLayoutVersionMutationEpoch = this.layoutVersionMutationEpoch;
    return v;
  }
  getBatchedGeometry(
    ids: readonly bigint[],
    pixelRatio: number,
  ): Map<bigint, Float64Array> | undefined {
    const coreAny = this.core as unknown as {
      batch_geometry?: (nodeIds: BigUint64Array) => Float64Array;
    };
    const batchFn = coreAny.batch_geometry;
    if (typeof batchFn !== 'function') return undefined;
    const version = this.rectEpoch;
    if (this.geometryCacheVersion !== version || this.geometryCachePixelRatio !== pixelRatio) {
      this.geometryCache.clear();
      this.geometryCacheVersion = version;
      this.geometryCachePixelRatio = pixelRatio;
    }
    const missing: bigint[] = [];
    for (const id of ids) {
      if (!this.geometryCache.has(id)) missing.push(id);
    }
    if (missing.length > 0) {
      const packed = this.read('batchGeometry', () =>
        batchFn.call(this.core, BigUint64Array.from(missing)),
      );
      if (packed.length >= missing.length * 14) {
        for (let i = 0; i < missing.length; i++) {
          const mid = missing[i];
          if (mid !== undefined) {
            this.geometryCache.set(mid, packed.slice(i * 14, i * 14 + 14));
          }
        }
      } else {
        return undefined;
      }
    }
    return this.geometryCache;
  }
  private isSelectorCacheHit(
    cached: SelectorCacheEntry | undefined,
    curSubtreeEpoch: number,
  ): boolean {
    if (cached === undefined || cached.bulkEpoch !== this.bulkTopologyEpoch) return false;
    const scopeValid = cached.scopeSubtreeOnly
      ? curSubtreeEpoch >= 0 && cached.scopeSubtreeEpoch === curSubtreeEpoch
      : cached.structEpoch === this.structSelectorEpoch;
    if (!scopeValid || cached.classFallbackEpoch !== this.classFallbackEpoch) return false;
    if (cached.checkId && cached.idEpoch !== this.idSelectorEpoch) return false;
    if (cached.checkAttrFallback && cached.attrFallbackEpoch !== this.attrFallbackEpoch) {
      return false;
    }
    return (
      areEpochPairsValid(cached.classes, this.classTokenEpochs) &&
      areEpochPairsValid(cached.attrs, this.attrNameEpochs)
    );
  }
  private buildSelectorCacheEntry(
    selector: string,
    curSubtreeEpoch: number,
    result: readonly bigint[],
  ): SelectorCacheEntry {
    const classSet = new Set<string>();
    const attrSet = new Set<string>();
    let checkId = selector.includes('#');
    let checkAttrFallback = false;
    // Strip attribute brackets first so dots inside quoted attribute values aren't misparsed as classes.
    const stripped = selector.replace(/\[([^\]]*)\]/g, (_, inner: string) => {
      const m = /^\s*([A-Za-z0-9_-]+)/.exec(inner);
      if (m?.[1]) {
        const attrName = m[1].toLowerCase();
        attrSet.add(attrName);
        if (attrName === 'id') checkId = true;
      } else {
        checkAttrFallback = true;
      }
      return '';
    });
    if (stripped.includes('[') || stripped.includes(']')) checkAttrFallback = true;
    for (const m of stripped.matchAll(/\.([A-Za-z0-9_-]+)/g)) {
      if (m[1]) classSet.add(m[1]);
    }
    const classes = Array.from(
      classSet,
      (tok) => [tok, this.classTokenEpochs.get(tok) ?? 0] as const,
    );
    const attrs = Array.from(
      attrSet,
      (attr) => [attr, this.attrNameEpochs.get(attr) ?? 0] as const,
    );
    return {
      scopeSubtreeOnly: isSimpleSubtreeScopedSelector(curSubtreeEpoch, checkAttrFallback, stripped),
      bulkEpoch: this.bulkTopologyEpoch,
      scopeSubtreeEpoch: curSubtreeEpoch,
      structEpoch: this.structSelectorEpoch,
      idEpoch: this.idSelectorEpoch,
      classFallbackEpoch: this.classFallbackEpoch,
      attrFallbackEpoch: this.attrFallbackEpoch,
      classes,
      attrs,
      checkId,
      checkAttrFallback,
      result,
    };
  }
  queryCached(scopeId: bigint, selector: string): readonly bigint[] | BigUint64Array {
    if (isDynamicSelectorUncacheable(selector)) {
      return this.read('querySelectorAll', (core) => core.query(scopeId, selector));
    }
    const scopeNode = this.nodes.get(scopeId)?.deref();
    const curSubtreeEpoch = scopeNode ? scopeNode.subtreeStructEpoch : -1;
    const key = `${scopeId}\0${selector}`;
    const cached = this.selectorCache.get(key);
    if (cached !== undefined && this.isSelectorCacheHit(cached, curSubtreeEpoch)) {
      return cached.result;
    }
    const result = Array.from(
      this.read('querySelectorAll', (core) => core.query(scopeId, selector)),
    );
    if (this.selectorCache.size >= 256) this.selectorCache.clear();
    this.selectorCache.set(key, this.buildSelectorCacheEntry(selector, curSubtreeEpoch, result));
    return result;
  }
  invalidateDocumentLandmarks(): void {
    this.cachedDocumentElementId = undefined;
    this.cachedBodyId = undefined;
    this.cachedHeadId = undefined;
  }
  invalidateFocusedCache(): void {
    this.cachedFocusedId = undefined;
    this.visualEpoch++;
  }
  invalidateActiveModalCache(): void {
    this.cachedActiveModalId = undefined;
  }
  getDocumentElementId(): bigint {
    if (this.cachedDocumentElementId !== undefined) return this.cachedDocumentElementId;
    const id = this.read('documentElement', (core) => core.document_element());
    this.cachedDocumentElementId = id;
    return id;
  }
  getBodyId(): bigint | null {
    if (this.cachedBodyId !== undefined) return this.cachedBodyId;
    const docEl = this.wrap(this.getDocumentElementId());
    const found = docEl.querySelector('body');
    this.cachedBodyId = found ? found.coreId : null;
    return this.cachedBodyId;
  }
  getHeadId(): bigint | null {
    if (this.cachedHeadId !== undefined) return this.cachedHeadId;
    const docEl = this.wrap(this.getDocumentElementId());
    const found = docEl.querySelector('head');
    this.cachedHeadId = found ? found.coreId : null;
    return this.cachedHeadId;
  }
  hasActiveFocus(): boolean {
    return this.cachedFocusedId !== 0n;
  }
  getFocusedId(): bigint {
    if (this.cachedFocusedId !== undefined) {
      return this.cachedFocusedId;
    }
    const id = this.read('focused', (core) => core.focused());
    this.cachedFocusedId = id;
    return id;
  }
  private syncCoreFocusAfterResolve(): void {
    if (this.disposed || this.cachedFocusedId === undefined || this.cachedFocusedId === 0n) return;
    const coreFocused = this.read('focused', (core) => core.focused());
    if (coreFocused === 0n) {
      this.focus(null);
    } else if (coreFocused !== this.cachedFocusedId) {
      this.cachedFocusedId = coreFocused;
    }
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
  private hasVirtualCommentsFlag = false;
  get hasVirtualComments(): boolean {
    return this.hasVirtualCommentsFlag;
  }
  markVirtualCommentCreated(): void {
    this.hasVirtualCommentsFlag = true;
  }
  getExistingWrapper(id: bigint): UiNode | undefined {
    return this.nodes.get(id)?.deref();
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
  wrap(id: bigint, knownType?: number, knownTag?: string, knownShadowHost?: boolean): UiNode {
    const existing = this.nodes.get(id)?.deref();
    if (existing) return existing;
    const type = knownType ?? this.read('nodeType', (core) => core.node_type(id));
    const node =
      type === 9
        ? new UiDocumentNode(this, id)
        : type === 1
          ? this.customElements.create(
              this,
              id,
              knownTag ?? this.read('localName', (core) => core.tag_name(id)),
            )
          : type === 8
            ? new UiComment(this, '', id)
            : type === 11
              ? (
                  knownShadowHost !== undefined
                    ? !knownShadowHost
                    : this.core.shadow_host(id) === 0n
                )
                ? new UiFragment(this, id)
                : new UiShadowRoot(this, id)
              : new UiNode(this, id);
    node.primeNodeType(type);
    this.nodes.set(id, new WeakRef(node));
    this.nodeFinalizer?.register(node, id);
    return node;
  }
  focused(): UiElement | null {
    const id = this.getFocusedId();
    if (id === 0n) return null;
    const element = this.wrap(id) as UiElement;
    return ['html', 'body'].includes(element.localName) && element.tabIndex < 0 ? null : element;
  }
  activeModal(): UiElement | null {
    if (
      this.cachedActiveModalId !== undefined &&
      this.cachedActiveModalLayoutEpoch === this.layoutEpoch
    ) {
      return this.cachedActiveModalId === 0n
        ? null
        : (this.wrap(this.cachedActiveModalId) as UiElement);
    }
    const id = this.read('activeModal', (core) => core.active_modal());
    this.cachedActiveModalId = id;
    this.cachedActiveModalLayoutEpoch = this.layoutEpoch;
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
      this.invalidateFocusedCache();
      return this.focused() === element;
    }
    this.bumpLayoutMutationEpoch();
    const revision = ++this.focusRevision;
    if (previous) {
      this.read('focus', (core) => core.focus(0n, source === 'pointer'));
      this.cachedFocusedId = 0n;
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
    if (!element) {
      this.visualEpoch++;
      return true;
    }
    if (isInert(element)) return false;
    this.read('focus', (core) => core.focus(element.coreId, source === 'pointer'));
    this.invalidateFocusedCache();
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
  /** Mutations can detach, hide, or disable a focused control without dispatching a blur event. */
  reconcileFocus(scope?: UiNode, checkCoreEligibility = false): void {
    if (scope === undefined) {
      this.markCanvasesDirty();
      this.customElements.reconcile();
    }
    if (this.cachedFocusedId === 0n) return;
    const current = this.focused();
    if (!current) return;
    if (
      scope !== undefined &&
      !isComposedInclusiveAncestor(scope, current) &&
      !(scope instanceof UiElement && (scope.localName === 'style' || scope.localName === 'link'))
    ) {
      return;
    }
    if (
      !current.isConnected ||
      current.disabled ||
      isInert(current) ||
      (checkCoreEligibility &&
        !this.read('reconcileFocus', (core) => core.can_focus(current.coreId)))
    ) {
      this.focus(null);
    } else if (scope === undefined) {
      this.notifyFocus();
    }
  }
  markDetachedDirty(): void {
    this.detachedDirty = true;
    this.detachedMutationCount++;
  }
  markGcDetachedDirty(): void {
    this.gcDetachedDirty = true;
  }
  isDetachedDirty(): boolean {
    return this.detachedDirty;
  }
  /** Throttled automatic per-frame sweep used by `paintIntoKernel` to avoid serializing
   *  the full live-node set every few frames during active gameplay. */
  collectAuto(): number {
    if (!this.detachedDirty && !this.gcDetachedDirty) {
      return 0;
    }
    if (this.detachedMutationCount < 128 && ++this.autoCollectCooldown < 256) {
      return 0;
    }
    return this.collect(false);
  }
  /** Called at the App frame boundary, after all script mutations have returned. */
  collect(force = false): number {
    if (!force && this.nodeFinalizer !== null && !this.detachedDirty) {
      if (!this.gcDetachedDirty) return 0;
      if (++this.gcCollectCooldown < 32) return 0;
    }
    this.detachedDirty = false;
    this.detachedMutationCount = 0;
    this.autoCollectCooldown = 0;
    this.gcDetachedDirty = false;
    this.gcCollectCooldown = 0;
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
    if (this.disposed || this.disposing) return;
    this.disposing = true;
    try {
      this.focus(null);
    } finally {
      this.disposed = true;
      this.disposing = false;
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
  protected knownLeafText = false;
  protected commentSlots: Map<bigint, UiComment[]> | undefined;
  private cachedParentId: bigint | undefined;
  private cachedParentEpoch = -1;
  private cachedIsConnected = false;
  private cachedIsConnectedEpoch = -1;
  /** Package-internal: Monotonic structural mutation counter for this node's subtree. */
  subtreeStructEpoch = 0;
  /** Package-internal: Increments `subtreeStructEpoch` for this node and all connected ancestors. */
  bumpSubtreeStructEpoch(): void {
    for (let anc: UiNode | null = this; anc !== null; anc = anc.parentNode) {
      anc.subtreeStructEpoch++;
    }
  }
  /** Package-internal: Clears cached `textContent` on this node and its ancestors without global epoch wipe. */
  clearAncestorTextCaches(): void {
    if (!this.realm.hasTextCacheUsed) return;
    for (let anc: UiNode | null = this; anc !== null; anc = anc.parentNode) {
      anc.clearLocalTextCache();
    }
  }
  /** Package-internal: Updates the JS topology mirror when this node's parent changes. */
  setCachedParentId(parentId: bigint, knownConnected?: boolean): void {
    this.cachedParentId = parentId;
    this.cachedParentEpoch = this.realm.topologyEpoch;
    if (knownConnected !== undefined) {
      this.cachedIsConnected = knownConnected;
      this.cachedIsConnectedEpoch = this.realm.connectMutationEpoch;
    } else {
      this.cachedIsConnectedEpoch = -1;
    }
  }
  /** Package-internal: Marks that this node's children changed structurally so leaf-text fast path resets. */
  invalidateLeafTextState(): void {
    this.knownLeafText = false;
  }
  /** Package-internal: Clears only this node's cached textContent without wiping unrelated siblings. */
  clearLocalTextCache(): void {
    this.textCache = undefined;
    this.textCacheEpoch = -1;
  }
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
  /** Package-internal: Seeds the immutable DOM nodeType to avoid an initial core.node_type roundtrip. */
  primeNodeType(type: number): void {
    this.cachedNodeType = type;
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
      : this.nodeType === 8
        ? '#comment'
        : this.nodeType === 9
          ? '#document'
          : this.nodeType === 11
            ? '#document-fragment'
            : '#text';
  }
  get parentNode(): UiNode | null {
    const epoch = this.realm.topologyEpoch;
    let id: bigint;
    if (this.cachedParentEpoch === epoch && this.cachedParentId !== undefined) {
      id = this.cachedParentId;
    } else {
      id = this.read('parentNode', (core) => core.parent(this.coreId));
      this.cachedParentId = id;
      this.cachedParentEpoch = epoch;
    }
    return id === 0n ? null : this.realm.wrap(id);
  }
  get parentElement(): UiElement | null {
    const parent = this.parentNode;
    return parent?.nodeType === 1 ? (parent as UiElement) : null;
  }
  get childNodes(): UiNode[] {
    const rustIds = this.read('childNodes', (core) => core.children(this.coreId));
    const slots = this.commentSlots;
    if (!slots?.size) {
      return Array.from(rustIds, (id) => this.realm.wrap(id));
    }
    const out: UiNode[] = [];
    for (let i = 0; i < rustIds.length; i++) {
      const id = rustIds[i];
      if (id === undefined) continue;
      const before = slots.get(id);
      if (before) {
        for (let j = 0; j < before.length; j++) {
          const comment = before[j];
          if (comment) out.push(comment);
        }
      }
      out.push(this.realm.wrap(id));
    }
    const trailing = slots.get(0n);
    if (trailing) {
      for (let j = 0; j < trailing.length; j++) {
        const comment = trailing[j];
        if (comment) out.push(comment);
      }
    }
    return out;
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
    const epoch = this.realm.connectMutationEpoch;
    if (this.cachedIsConnectedEpoch === epoch) return this.cachedIsConnected;
    let cur: UiNode | null = this;
    let connected = false;
    while (cur !== null) {
      if (cur === this.realm.root) {
        connected = true;
        break;
      }
      cur = cur instanceof UiShadowRoot ? cur.host : cur.parentNode;
    }
    this.cachedIsConnected = connected;
    this.cachedIsConnectedEpoch = epoch;
    return connected;
  }
  get textContent(): string {
    if (this.textCacheEpoch === this.realm.textMutationEpoch && this.textCache !== undefined) {
      return this.textCache;
    }
    const text = this.read('textContent', (core) => core.text_content(this.coreId));
    this.textCache = text;
    this.textCacheEpoch = this.realm.textMutationEpoch;
    this.realm.markTextCacheUsed();
    return text;
  }
  private checkPortableTextContent(nextText: string): void {
    if (!this.realm.portableCheck) return;
    if (this instanceof UiElement && this.localName === 'style') {
      checkCss(nextText, 'textContent');
    } else if (this.parentElement?.localName === 'style') {
      checkCss(
        this.parentElement.childNodes
          .map((node) => (node === this ? nextText : node.textContent))
          .join(''),
        'textContent',
      );
    }
  }
  private finishLeafTextContentUpdate(nextText: string): void {
    if (this.cachedParentId !== 0n) this.realm.bumpLayoutMutationEpoch();
    this.textCache = nextText;
    this.textCacheEpoch = this.realm.textMutationEpoch;
    if (this.realm.hasTextCacheUsed) this.parentNode?.clearAncestorTextCaches();
  }
  private finishStructuralTextContentUpdate(nextText: string): void {
    const connected = this.isConnected;
    if (connected) this.realm.bumpLayoutMutationEpoch();
    this.bumpSubtreeStructEpoch();
    this.realm.bumpBulkTopologyEpoch();
    this.textCache = nextText;
    this.textCacheEpoch = this.realm.textMutationEpoch;
    this.parentNode?.clearAncestorTextCaches();
    if (connected) {
      this.realm.bumpSelectorEpoch('struct');
      this.realm.reconcileFocus();
    }
  }
  set textContent(value: string | null) {
    const nextText = value ?? '';
    if (
      !this.hasVirtualComments() &&
      this.textCacheEpoch === this.realm.textMutationEpoch &&
      this.textCache === nextText
    ) {
      return;
    }
    this.checkPortableTextContent(nextText);
    const nodeType = this.nodeType;
    const isContainer = nodeType === 1 || nodeType === 11;
    this.clearVirtualComments();
    if (nodeType === 3 || (isContainer && this.knownLeafText && nextText !== '')) {
      this.realm.read('textContent', (core) => core.set_text_content(this.coreId, nextText));
      this.finishLeafTextContentUpdate(nextText);
      return;
    }
    const inPlaceLeaf = this.setTextContentAndTrackDetached(nextText);
    if (isContainer) this.knownLeafText = nextText !== '';
    if (inPlaceLeaf) {
      this.finishLeafTextContentUpdate(nextText);
      return;
    }
    this.finishStructuralTextContentUpdate(nextText);
  }
  private setTextContentAndTrackDetached(nextText: string): boolean {
    const isContainer = this instanceof UiElement || this instanceof UiFragment;
    if (!isContainer) {
      this.realm.read('textContent', (core) => core.set_text_content(this.coreId, nextText));
      return false;
    }
    if (nextText === '') {
      this.realm.read('textContent', (core) => core.set_text_content(this.coreId, nextText));
      this.realm.markDetachedDirty();
      return false;
    }
    const prevChildren = this.realm.read('textContent', (core) => core.children(this.coreId));
    this.realm.read('textContent', (core) => core.set_text_content(this.coreId, nextText));
    if (prevChildren.length === 0) {
      return true;
    }
    if (prevChildren.length !== 1) {
      this.realm.markDetachedDirty();
      return false;
    }
    const afterChildren = this.realm.read('textContent', (core) => core.children(this.coreId));
    if (afterChildren.length !== 1 || afterChildren[0] !== prevChildren[0]) {
      this.realm.markDetachedDirty();
      return false;
    }
    return true;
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
      this.realm.queryCached(this.coreId, selector),
      (id) => this.realm.wrap(id) as UiElement,
    );
  }
  cloneNode(deep = false): UiNode {
    const id = this.read('cloneNode', (core) => core.clone_node(this.coreId, deep));
    this.realm.markDetachedDirty();
    const cloned = this.realm.wrap(id);
    if (deep && this.realm.hasVirtualComments) {
      this.cloneVirtualCommentsInto(cloned);
    }
    return cloned;
  }
  /** Package-internal: Returns whether this node holds JS-virtual comment anchors. */
  hasVirtualComments(): boolean {
    return Boolean(this.commentSlots && this.commentSlots.size > 0);
  }
  protected hasSubtreeVirtualComments(): boolean {
    if (this.hasVirtualComments()) return true;
    const rustIds = this.read('innerHTML', (core) => core.children(this.coreId));
    for (let i = 0; i < rustIds.length; i++) {
      const id = rustIds[i];
      if (id === undefined) continue;
      const child = this.realm.getExistingWrapper(id);
      if (child?.hasSubtreeVirtualComments()) return true;
    }
    return false;
  }
  protected serializeInnerHtmlWithComments(): string {
    const out: string[] = [];
    for (const child of this.childNodes) {
      if (child.nodeType === UiNode.COMMENT_NODE) {
        out.push(`<!--${child.textContent ?? ''}-->`);
      } else if (child.nodeType === UiNode.TEXT_NODE) {
        out.push(escapeHtmlText(child.textContent ?? ''));
      } else if (child instanceof UiElement) {
        out.push(child.outerHTML);
      }
    }
    return out.join('');
  }
  /** Package-internal: Detaches all direct JS-virtual comments without calling Rust. */
  protected clearVirtualComments(): void {
    if (!this.commentSlots?.size) return;
    for (const list of this.commentSlots.values()) {
      for (const comment of list) {
        comment.setCommentParent(null);
        comment.setCachedParentId(0n, false);
      }
    }
    this.commentSlots.clear();
    this.realm.bumpConnectEpoch();
  }
  /** Package-internal: Detaches a single JS-virtual comment from this parent without calling Rust. */
  detachVirtualComment(comment: UiComment): void {
    const slots = this.commentSlots;
    if (!slots) return;
    for (const [key, list] of slots) {
      const idx = list.indexOf(comment);
      if (idx !== -1) {
        list.splice(idx, 1);
        if (list.length === 0) slots.delete(key);
        break;
      }
    }
    comment.setCommentParent(null);
    comment.setCachedParentId(0n, false);
  }
  private findVirtualCommentSlot(comment: UiComment): { anchorKey: bigint; index: number } | null {
    const slots = this.commentSlots;
    if (!slots) return null;
    for (const [anchorKey, list] of slots) {
      const index = list.indexOf(comment);
      if (index !== -1) return { anchorKey, index };
    }
    return null;
  }
  private findNextRustSiblingId(rustChildId: bigint, operation: string): bigint {
    const siblings = this.read(operation, (core) => core.children(this.coreId));
    const idx = siblings.indexOf(rustChildId);
    if (idx === -1) return 0n;
    return siblings[idx + 1] ?? 0n;
  }
  private applyRustChildCommentMigration(
    rustChildId: bigint,
    nextRustId: bigint,
    moving: UiComment[],
  ): void {
    const slots = this.commentSlots;
    if (!slots) return;
    slots.delete(rustChildId);
    const existing = slots.get(nextRustId);
    slots.set(nextRustId, existing ? [...moving, ...existing] : moving);
  }
  private revertRustChildCommentMigration(
    rustChildId: bigint,
    nextRustId: bigint,
    moving: UiComment[],
  ): void {
    const slots = this.commentSlots;
    if (!slots) return;
    slots.set(rustChildId, moving);
    const current = slots.get(nextRustId);
    if (!current) return;
    const remainder = current.slice(moving.length);
    if (remainder.length > 0) slots.set(nextRustId, remainder);
    else slots.delete(nextRustId);
  }
  private resolveInsertSlot(before: UiNode | null): { slotKey: bigint; splitIndex: number } {
    const slots = this.commentSlots;
    if (before === null) {
      return { slotKey: 0n, splitIndex: slots?.get(0n)?.length ?? 0 };
    }
    if (before.coreId !== 0n) {
      return { slotKey: before.coreId, splitIndex: slots?.get(before.coreId)?.length ?? 0 };
    }
    const found = this.findVirtualCommentSlot(before as UiComment);
    if (!found) throw new UiDomError('insertBefore', 'NotFoundError');
    return { slotKey: found.anchorKey, splitIndex: found.index };
  }
  private commitRustInsertBeforeSlot(
    rustNodeId: bigint,
    slotKey: bigint,
    splitIndex: number,
  ): void {
    const slots = this.commentSlots;
    if (!slots || splitIndex <= 0) return;
    const list = slots.get(slotKey);
    if (!list) return;
    const preceding = list.slice(0, splitIndex);
    const remaining = list.slice(splitIndex);
    if (remaining.length > 0) slots.set(slotKey, remaining);
    else slots.delete(slotKey);
    const existing = slots.get(rustNodeId);
    slots.set(rustNodeId, existing ? [...preceding, ...existing] : preceding);
  }
  private cloneVirtualCommentsInto(target: UiNode): void {
    const oldChildren = this.read('cloneNode', (core) => core.children(this.coreId));
    const newChildren = this.read('cloneNode', (core) => core.children(target.coreId));
    const count = Math.min(oldChildren.length, newChildren.length);
    const slots = this.commentSlots;
    if (slots?.size) {
      const targetSlots = new Map<bigint, UiComment[]>();
      for (let i = 0; i < count; i++) {
        const oldId = oldChildren[i];
        const newId = newChildren[i];
        if (oldId === undefined || newId === undefined) continue;
        const list = slots.get(oldId);
        if (list?.length) {
          targetSlots.set(
            newId,
            list.map((c) => {
              const clonedComment = new UiComment(this.realm, c.data);
              clonedComment.setCommentParent(target);
              return clonedComment;
            }),
          );
        }
      }
      const trailing = slots.get(0n);
      if (trailing?.length) {
        targetSlots.set(
          0n,
          trailing.map((c) => {
            const clonedComment = new UiComment(this.realm, c.data);
            clonedComment.setCommentParent(target);
            return clonedComment;
          }),
        );
      }
      if (targetSlots.size > 0) target.commentSlots = targetSlots;
    }
    for (let i = 0; i < count; i++) {
      const oldId = oldChildren[i];
      const newId = newChildren[i];
      if (oldId === undefined || newId === undefined) continue;
      const oldChild = this.realm.getExistingWrapper(oldId);
      if (oldChild) {
        oldChild.cloneVirtualCommentsInto(this.realm.wrap(newId));
      }
    }
  }
  private insertVirtualComment(comment: UiComment, before: UiNode | null): void {
    if (comment === before && comment.parentNode === this) return;
    if (before !== null && before.parentNode !== this) {
      throw new UiDomError('insertBefore', 'NotFoundError');
    }
    const oldParent = comment.parentNode;
    const wasConnected = Boolean(oldParent?.isConnected);
    const parentConnected = this.isConnected;
    if (oldParent) oldParent.detachVirtualComment(comment);
    let slots = this.commentSlots;
    if (!slots) {
      slots = new Map<bigint, UiComment[]>();
      this.commentSlots = slots;
    }
    if (before === null || before.coreId !== 0n) {
      const key = before ? before.coreId : 0n;
      const list = slots.get(key);
      if (list) list.push(comment);
      else slots.set(key, [comment]);
    } else {
      const found = this.findVirtualCommentSlot(before as UiComment);
      if (!found) throw new UiDomError('insertBefore', 'NotFoundError');
      const list = slots.get(found.anchorKey);
      if (list) list.splice(found.index, 0, comment);
      else slots.set(found.anchorKey, [comment]);
    }
    comment.setCommentParent(this);
    this.realm.bumpConnectEpoch();
    comment.setCachedParentId(0n, parentConnected);
    oldParent?.invalidateLeafTextState();
    this.invalidateLeafTextState();
    oldParent?.clearAncestorTextCaches();
    this.clearAncestorTextCaches();
    if (parentConnected || wasConnected) {
      this.realm.bumpLayoutMutationEpoch();
    }
  }
  appendChild<T extends UiNode>(node: T): T {
    return this.insertBefore(node, null);
  }
  private validatePortableStyleInsert(node: UiNode, before: UiNode | null): void {
    if (!this.realm.portableCheck || !(this instanceof UiElement) || this.localName !== 'style') {
      return;
    }
    const children = this.childNodes.filter((child) => child !== node);
    const position = before === null ? children.length : children.indexOf(before);
    children.splice(Math.max(position, 0), 0, node);
    checkCss(children.map((child) => child.textContent).join(''), 'insertBefore:style');
  }

  private applyPostInsertInvalidations(
    node: UiNode,
    oldParent: UiNode | null,
    wasConnected: boolean,
    parentConnected: boolean,
  ): void {
    const isElement = node.nodeType === UiNode.ELEMENT_NODE;
    oldParent?.invalidateLeafTextState();
    this.invalidateLeafTextState();
    if (
      this.coreId === this.realm.root.coreId ||
      this.coreId === this.realm.getDocumentElementId()
    ) {
      this.realm.invalidateDocumentLandmarks();
    }
    if (oldParent !== null) {
      oldParent.clearAncestorTextCaches();
      if (isElement) oldParent.bumpSubtreeStructEpoch();
    }
    this.clearAncestorTextCaches();
    if (isElement) this.bumpSubtreeStructEpoch();
    const touchedDocument = parentConnected || wasConnected;
    if (touchedDocument) {
      if (isElement) {
        this.realm.bumpSelectorEpoch('struct');
        this.realm.markCanvasesDirty();
      }
      this.realm.bumpLayoutMutationEpoch();
    }
    this.realm.markDetachedDirty();
    if (touchedDocument) this.realm.customElements.reconcile();
  }

  private insertRustChild(node: UiNode, before: UiNode | null, oldParent: UiNode | null): void {
    let beforeId = before?.coreId ?? 0n;
    let savedOldSlot: { key: bigint; nextId: bigint; list: UiComment[] } | null = null;
    if (oldParent?.hasVirtualComments()) {
      const list = oldParent.commentSlots?.get(node.coreId);
      if (list && list.length > 0) {
        savedOldSlot = {
          key: node.coreId,
          nextId: oldParent.findNextRustSiblingId(node.coreId, 'insertBefore'),
          list,
        };
        oldParent.applyRustChildCommentMigration(savedOldSlot.key, savedOldSlot.nextId, list);
      }
    }
    try {
      let splitSlot: { slotKey: bigint; splitIndex: number } | null = null;
      if (this.hasVirtualComments()) {
        splitSlot = this.resolveInsertSlot(before);
        beforeId = splitSlot.slotKey;
      }
      this.read('insertBefore', (core) => core.insert(this.coreId, node.coreId, beforeId));
      if (splitSlot) {
        this.commitRustInsertBeforeSlot(node.coreId, splitSlot.slotKey, splitSlot.splitIndex);
      }
    } catch (err) {
      if (savedOldSlot && oldParent) {
        oldParent.revertRustChildCommentMigration(
          savedOldSlot.key,
          savedOldSlot.nextId,
          savedOldSlot.list,
        );
      }
      throw err;
    }
  }

  insertBefore<T extends UiNode>(node: T, before: UiNode | null): T {
    if (node.realm !== this.realm || (before && before.realm !== this.realm)) {
      throw new UiDomError(
        'insertBefore',
        'Cross-document adoption is outside the portable UI subset',
      );
    }
    this.validatePortableStyleInsert(node, before);
    if (node instanceof UiFragment && !(node instanceof UiShadowRoot)) {
      for (const child of node.childNodes) this.insertBefore(child, before);
      return node;
    }
    if (node instanceof UiComment && node.coreId === 0n) {
      this.insertVirtualComment(node, before);
      return node;
    }
    if (node === before && node.parentNode === this) {
      return node;
    }
    if (before !== null && before.parentNode !== this) {
      throw new UiDomError('insertBefore', 'NotFoundError');
    }
    const oldParent = node.parentNode;
    const wasConnected = Boolean(oldParent?.isConnected);
    const parentConnected = this.isConnected;
    this.insertRustChild(node, before, oldParent);
    this.realm.bumpConnectEpoch();
    node.setCachedParentId(this.coreId, parentConnected);
    this.applyPostInsertInvalidations(node, oldParent, wasConnected, parentConnected);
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
    const prevParent = this.parentNode;
    const wasConnected = Boolean(prevParent?.isConnected);
    const isElement = this.nodeType === UiNode.ELEMENT_NODE;
    let nextRustId: bigint | undefined;
    const movingComments = prevParent?.hasVirtualComments()
      ? prevParent.commentSlots?.get(this.coreId)
      : undefined;
    if (movingComments && movingComments.length > 0 && prevParent) {
      nextRustId = prevParent.findNextRustSiblingId(this.coreId, 'remove');
    }
    this.read('remove', (core) => core.remove(this.coreId));
    if (movingComments && nextRustId !== undefined && prevParent) {
      prevParent.applyRustChildCommentMigration(this.coreId, nextRustId, movingComments);
    }
    this.realm.bumpConnectEpoch();
    this.setCachedParentId(0n, false);
    prevParent?.invalidateLeafTextState();
    if (
      prevParent === this.realm.root ||
      (prevParent !== null && prevParent.coreId === this.realm.getDocumentElementId())
    ) {
      this.realm.invalidateDocumentLandmarks();
    }
    if (prevParent !== null) {
      prevParent.clearAncestorTextCaches();
      if (isElement) prevParent.bumpSubtreeStructEpoch();
    }
    if (wasConnected) {
      if (isElement) this.realm.bumpSelectorEpoch('struct');
      this.realm.bumpLayoutMutationEpoch();
      this.realm.reconcileFocus();
    }
    this.realm.markDetachedDirty();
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

const HTML_VOID_ELEMENTS = new Set([
  'area',
  'base',
  'br',
  'col',
  'embed',
  'hr',
  'img',
  'input',
  'link',
  'meta',
  'param',
  'source',
  'track',
  'wbr',
]);

function escapeHtmlText(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
}

export class UiComment extends UiNode {
  private commentData: string;
  private commentParent: UiNode | null = null;

  constructor(realm: BlitzDocument, data = '', coreId = 0n) {
    super(realm, coreId);
    this.commentData = String(data);
    this.primeNodeType(UiNode.COMMENT_NODE);
    if (coreId === 0n) {
      realm.markVirtualCommentCreated();
    }
  }
  /** Package-internal: Updates the JS-only parent link for a virtual comment node. */
  setCommentParent(parent: UiNode | null): void {
    this.commentParent = parent;
  }
  get data(): string {
    return this.coreId === 0n ? this.commentData : super.textContent;
  }
  set data(value: string) {
    this.textContent = value ?? '';
  }
  get length(): number {
    return this.data.length;
  }
  override get parentNode(): UiNode | null {
    return this.coreId === 0n ? this.commentParent : super.parentNode;
  }
  override get childNodes(): UiNode[] {
    return this.coreId === 0n ? [] : super.childNodes;
  }
  override get textContent(): string {
    return this.coreId === 0n ? this.commentData : super.textContent;
  }
  override set textContent(value: string | null) {
    if (this.coreId === 0n) {
      this.commentData = value === null || value === undefined ? '' : String(value);
      return;
    }
    super.textContent = value;
  }
  override cloneNode(_deep = false): UiComment {
    if (this.coreId === 0n) {
      return new UiComment(this.realm, this.commentData);
    }
    return super.cloneNode(false) as UiComment;
  }
  override remove(): void {
    if (this.coreId !== 0n) {
      super.remove();
      return;
    }
    const prevParent = this.commentParent;
    if (!prevParent) return;
    const wasConnected = Boolean(prevParent.isConnected);
    prevParent.detachVirtualComment(this);
    this.realm.bumpConnectEpoch();
    prevParent.invalidateLeafTextState();
    prevParent.clearAncestorTextCaches();
    if (wasConnected) {
      this.realm.bumpLayoutMutationEpoch();
    }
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
    return this.realm.wrap(this.realm.getDocumentElementId()) as UiElement;
  }
  get body(): UiElement | null {
    const id = this.realm.getBodyId();
    return id === null ? null : (this.realm.wrap(id) as UiElement);
  }
  get head(): UiElement | null {
    const id = this.realm.getHeadId();
    return id === null ? null : (this.realm.wrap(id) as UiElement);
  }
  get activeElement(): UiElement | null {
    const id = this.realm.getFocusedId();
    if (id === 0n) return this.body;
    let active = this.realm.wrap(id) as UiElement;
    for (let root = active.getRootNode(); root instanceof UiShadowRoot; root = active.getRootNode())
      active = root.host;
    return active;
  }
  elementFromPoint(x: number, y: number): UiElement | null {
    const id = this.read('elementFromPoint', (core) => core.hit(x, y));
    return id === 0n ? null : retargetElement(this.realm.wrap(id) as UiElement, this);
  }
  override querySelector(selector: string): UiElement | null {
    if (selector === 'body') return this.body;
    if (selector === 'head') return this.head;
    return super.querySelector(selector);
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
    this.realm.markGcDetachedDirty();
    const el = this.realm.wrap(id, 1, name) as UiElement;
    el.setCachedParentId(0n, false);
    el.primeTagIdentity(name, HTML_NAMESPACE);
    return el;
  }
  createElementNS(namespace: string | null, tag: string): UiElement {
    const id = this.read('createElementNS', (core) =>
      core.create_element_ns(namespace, String(tag)),
    );
    this.realm.markGcDetachedDirty();
    const localTag = namespace === HTML_NAMESPACE ? String(tag).toLowerCase() : String(tag);
    const el = this.realm.wrap(id, 1, localTag) as UiElement;
    el.setCachedParentId(0n, false);
    el.primeTagIdentity(localTag, namespace ?? null);
    return el;
  }
  createTextNode(text: string): UiNode {
    const id = this.read('createTextNode', (core) => core.create_text(String(text)));
    this.realm.markGcDetachedDirty();
    const node = this.realm.wrap(id, 3);
    node.setCachedParentId(0n, false);
    return node;
  }
  createComment(data = ''): UiComment {
    return new UiComment(this.realm, String(data));
  }
  createDocumentFragment(): UiFragment {
    const id = this.read('createDocumentFragment', (core) => core.create_fragment());
    this.realm.markGcDetachedDirty();
    const frag = this.realm.wrap(id, 11, undefined, false) as UiFragment;
    frag.setCachedParentId(0n, false);
    return frag;
  }
  importNode(node: UiNode, deep = false): UiNode {
    if (node.realm !== this.realm)
      throw new UiDomError('importNode', 'Cross-document import is outside the portable UI subset');
    return node.cloneNode(deep);
  }
  getElementById(id: string): UiElement | null {
    return lookupById(this, id);
  }
}

function lookupById(scope: UiNode, id: string): UiElement | null {
  if (!id) return null;
  const nodes = scope.querySelectorAll('[id]');
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (!node) continue;
    if (node.id === id) return node;
  }
  return null;
}

class UiFragment extends UiNode {
  get innerHTML(): string {
    if (this.realm.hasVirtualComments && this.hasSubtreeVirtualComments()) {
      return this.serializeInnerHtmlWithComments();
    }
    return this.read('innerHTML', (core) => core.inner_html(this.coreId));
  }
  set innerHTML(html: string) {
    if (this.realm.portableCheck) checkHtml(String(html), 'innerHTML');
    this.clearVirtualComments();
    this.read('innerHTML', (core) => core.set_inner_html(this.coreId, String(html)));
    this.invalidateLeafTextState();
    this.bumpSubtreeStructEpoch();
    this.realm.bumpBulkTopologyEpoch();
    this.realm.bumpTextMutationEpoch();
    this.realm.markDetachedDirty();
    this.realm.reconcileFocus();
  }
  getElementById(id: string): UiElement | null {
    return lookupById(this, id);
  }
}

export class UiShadowRoot extends UiFragment {
  readonly mode = 'open';
  private readonly adoptedStyles = new AdoptedStyleSheets();
  private cachedHostId: bigint | undefined;
  /** Package-internal: Records the immutable shadow host identity. */
  setCachedHostId(hostId: bigint): void {
    this.cachedHostId = hostId;
  }
  get adoptedStyleSheets(): UiStyleSheet[] {
    return this.adoptedStyles.sheets;
  }
  set adoptedStyleSheets(sheets: UiStyleSheet[]) {
    this.adoptedStyles.replace(this, sheets);
  }

  get host(): UiElement {
    if (this.cachedHostId === undefined) {
      this.cachedHostId = this.read('host', (core) => core.shadow_host(this.coreId));
    }
    return this.realm.wrap(this.cachedHostId) as UiElement;
  }
  get activeElement(): UiElement | null {
    const id = this.realm.getFocusedId();
    if (id === 0n) return null;
    let active = this.realm.wrap(id) as UiElement;
    for (;;) {
      const root = active.getRootNode();
      if (root === this) return active;
      if (!(root instanceof UiShadowRoot)) return null;
      active = root.host;
    }
  }
  elementFromPoint(x: number, y: number): UiElement | null {
    const id = this.read('elementFromPoint', (core) => core.hit(x, y));
    return id === 0n ? null : retargetElement(this.realm.wrap(id) as UiElement, this);
  }
}

const attributeName = (name: string): string =>
  `data-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`;
const validNumber = (value: string): boolean =>
  /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) && Number.isFinite(Number(value));

function isComposedInclusiveAncestor(ancestor: UiNode, descendant: UiNode): boolean {
  for (
    let cur: UiNode | null = descendant;
    cur !== null;
    cur = cur instanceof UiShadowRoot ? cur.host : cur.parentNode
  ) {
    if (cur === ancestor) return true;
  }
  return false;
}

/** WHATWG DOM §4.2.5 retarget(A, B) for DocumentOrShadowRoot.elementFromPoint. */
function retargetElement(target: UiElement, scope: UiNode): UiElement {
  let current = target;
  for (;;) {
    const root = current.getRootNode();
    if (!(root instanceof UiShadowRoot) || isComposedInclusiveAncestor(root, scope)) {
      return current;
    }
    current = root.host;
  }
}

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

interface SimpleCompoundSelector {
  readonly tagLower: string | null;
  readonly id: string | null;
  readonly classes: readonly string[];
  readonly attrs: readonly (readonly [string, string | null])[];
}

const FAST_MATCHES_CACHE = new Map<string, readonly SimpleCompoundSelector[] | null>();

function parseSimpleSelectorList(selector: string): readonly SimpleCompoundSelector[] | null {
  const cached = FAST_MATCHES_CACHE.get(selector);
  if (cached !== undefined) return cached;
  const parsed = parseSimpleSelectorListUncached(selector);
  if (FAST_MATCHES_CACHE.size >= 256) FAST_MATCHES_CACHE.clear();
  FAST_MATCHES_CACHE.set(selector, parsed);
  return parsed;
}

const DISALLOWED_SIMPLE_SELECTOR_OUTSIDE_BRACKET_RE = /[:\\|>+~*()\]"']/;

function splitSimpleSelectorParts(trimmed: string): string[] | null {
  const parts: string[] = [];
  let start = 0;
  let inBracket = false;
  let quote = '';
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed.charAt(i);
    if (ch === '\\') return null;
    if (quote) {
      if (ch === quote) quote = '';
      continue;
    }
    if (inBracket) {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ']') inBracket = false;
      continue;
    }
    if (ch === '[') inBracket = true;
    else if (ch === ',') {
      parts.push(trimmed.slice(start, i));
      start = i + 1;
    } else if (DISALLOWED_SIMPLE_SELECTOR_OUTSIDE_BRACKET_RE.test(ch)) {
      return null;
    }
  }
  if (inBracket || quote) return null;
  parts.push(trimmed.slice(start));
  return parts;
}

function parseSimpleAttrToken(inner: string): readonly [string, string | null] | null {
  const presence = /^([A-Za-z_-][A-Za-z0-9_-]*)$/.exec(inner);
  if (presence?.[1]) return [presence[1].toLowerCase(), null];
  const eq =
    /^([A-Za-z_-][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([A-Za-z_][A-Za-z0-9_-]*))$/.exec(
      inner,
    );
  if (!eq?.[1]) return null;
  return [eq[1].toLowerCase(), eq[2] ?? eq[3] ?? eq[4] ?? ''];
}

function parseSimpleCompoundSelector(raw: string): SimpleCompoundSelector | null {
  if (!raw) return null;
  let pos = 0;
  let tagLower: string | null = null;
  let id: string | null = null;
  const classes: string[] = [];
  const attrs: (readonly [string, string | null])[] = [];
  const tagMatch = /^[A-Za-z][A-Za-z0-9_-]*/.exec(raw);
  if (tagMatch) {
    tagLower = tagMatch[0].toLowerCase();
    pos = tagMatch[0].length;
  }
  while (pos < raw.length) {
    const ch = raw.charAt(pos);
    if (ch === '#') {
      const m = /^#((?:--|-?[A-Za-z_])[A-Za-z0-9_-]*)/.exec(raw.slice(pos));
      if (!m?.[1] || (id !== null && id !== m[1])) return null;
      id = m[1];
      pos += m[0].length;
    } else if (ch === '.') {
      const m = /^\.((?:--|-?[A-Za-z_])[A-Za-z0-9_-]*)/.exec(raw.slice(pos));
      if (!m?.[1]) return null;
      classes.push(m[1]);
      pos += m[0].length;
    } else if (ch === '[') {
      const closeIdx = raw.indexOf(']', pos + 1);
      if (closeIdx < 0) return null;
      const parsedAttr = parseSimpleAttrToken(raw.slice(pos + 1, closeIdx).trim());
      if (!parsedAttr) return null;
      attrs.push(parsedAttr);
      pos = closeIdx + 1;
    } else {
      return null;
    }
  }
  const hasAnyToken = Boolean(tagLower || id || classes.length > 0 || attrs.length > 0);
  return hasAnyToken ? { tagLower, id, classes, attrs } : null;
}

function parseSimpleSelectorListUncached(
  selector: string,
): readonly SimpleCompoundSelector[] | null {
  const trimmed = selector.trim();
  if (!trimmed) return null;
  const parts = splitSimpleSelectorParts(trimmed);
  if (!parts) return null;
  const compounds: SimpleCompoundSelector[] = [];
  for (let p = 0; p < parts.length; p++) {
    const compound = parseSimpleCompoundSelector((parts[p] ?? '').trim());
    if (!compound) return null;
    compounds.push(compound);
  }
  return compounds;
}

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

const EMPTY_CLASS_TOKENS: readonly string[] = Object.freeze([]);

function tokenizeClassAttr(raw: string | null): string[] {
  if (!raw) return [];
  const len = raw.length;
  const out: string[] = [];
  let i = 0;
  while (i < len) {
    while (i < len && isAsciiWhitespace(raw.charCodeAt(i))) i++;
    if (i >= len) break;
    const start = i;
    while (i < len && !isAsciiWhitespace(raw.charCodeAt(i))) i++;
    const tok = raw.slice(start, i);
    if (out.indexOf(tok) === -1) out.push(tok);
  }
  return out;
}

export function validateClassToken(token: string): void {
  const len = token.length;
  if (len === 0) throw new UiDomError('classList', 'InvalidCharacterError');
  for (let i = 0; i < len; i++) {
    if (isAsciiWhitespace(token.charCodeAt(i))) {
      throw new UiDomError('classList', 'InvalidCharacterError');
    }
  }
}

function classListContains(classAttr: string, token: string): boolean {
  let idx = classAttr.indexOf(token);
  while (idx >= 0) {
    const beforeOk = idx === 0 || isAsciiWhitespace(classAttr.charCodeAt(idx - 1));
    const end = idx + token.length;
    const afterOk = end === classAttr.length || isAsciiWhitespace(classAttr.charCodeAt(end));
    if (beforeOk && afterOk) return true;
    idx = classAttr.indexOf(token, idx + 1);
  }
  return false;
}

function matchesCompoundClasses(classAttr: string | null, classes: readonly string[]): boolean {
  if (!classAttr) return false;
  for (let j = 0; j < classes.length; j++) {
    const cls = classes[j];
    if (cls !== undefined && !classListContains(classAttr, cls)) return false;
  }
  return true;
}

function matchesCompoundAttrs(
  el: UiElement,
  attrs: readonly (readonly [string, string | null])[],
): boolean {
  for (let j = 0; j < attrs.length; j++) {
    const attrEntry = attrs[j];
    if (!attrEntry) continue;
    const [attrName, expected] = attrEntry;
    const actual = el.getAttribute(attrName);
    if (actual === null || (expected !== null && actual !== expected)) return false;
  }
  return true;
}

function tryFastMatchesElement(el: UiElement, selector: string): boolean | undefined {
  const list = parseSimpleSelectorList(selector);
  if (list === null) return undefined;
  let localName: string | undefined;
  let classAttr: string | null | undefined;
  let idAttr: string | null | undefined;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (!c) continue;
    if (c.tagLower !== null) {
      if (el.namespaceURI !== HTML_NAMESPACE) return undefined;
      localName ??= el.localName;
      if (localName !== c.tagLower) continue;
    }
    if (c.id !== null) {
      if (idAttr === undefined) idAttr = el.getAttribute('id');
      if (idAttr !== c.id) continue;
    }
    if (c.classes.length > 0) {
      if (classAttr === undefined) classAttr = el.getAttribute('class');
      if (!matchesCompoundClasses(classAttr, c.classes)) continue;
    }
    if (matchesCompoundAttrs(el, c.attrs)) return true;
  }
  return false;
}

const FOCUS_SENSITIVE_ATTRS = new Set([
  'disabled',
  'hidden',
  'inert',
  'style',
  'class',
  'open',
  'id',
  'tabindex',
]);
const FOCUS_SUBTREE_SET_ATTRS = new Set(['hidden', 'style', 'class', 'open', 'id', 'tabindex']);

export class UiElement extends UiNode {
  private resetting = false;
  private dialogReturnValue = '';
  private dialogPreviousFocus: WeakRef<UiElement> | undefined;
  private canvasBacking: NativeCanvas2DHandle | undefined;
  private canvasCtx2d: NativeCanvasRenderingContext2D | undefined;
  private attrCache: Map<string, string | null> | undefined;
  /* package-internal */
  styleCache: Map<string, string> | undefined;
  /* package-internal */
  styleCacheGroups: Map<string, Set<string>> | undefined;
  /* package-internal */
  styleReadCache: Map<string, string> | undefined;
  /* package-internal */
  mayHaveImportantStyle = true;
  private styleDecl: UiStyleDeclaration | undefined;
  private datasetProxy: DOMStringMap | undefined;
  private classListObj: UiClassList | undefined;
  private classTokensAttr: string | null | undefined;
  private classTokens: string[] | undefined;
  private cachedLocalName: string | undefined;
  private cachedNamespaceURI: string | null | undefined;
  private cachedTagName: string | undefined;
  private cachedRectEpoch = -1;
  private cachedRect: [number, number, number, number] | undefined;
  private cachedComputedStyleEpoch = -1;
  private cachedComputedStyles: Map<string, string> | undefined;
  private cachedScrollMetricsEpoch = -1;
  private cachedScrollMetrics: Float64Array | undefined;
  private cachedSelectOptionsEpoch = -1;
  private cachedSelectOptionsTopologyEpoch = -1;
  private cachedSelectOptions: readonly bigint[] | undefined;
  constructor(document?: BlitzDocument, id?: bigint) {
    const creation = constructingElement;
    const owner = document ?? creation?.[0];
    const node = id ?? creation?.[1];
    if (!owner || node === undefined) throw new TypeError('Illegal HTMLElement constructor');
    super(owner, node);
  }
  get dataset(): DOMStringMap {
    let ds = this.datasetProxy;
    if (ds !== undefined) return ds;
    ds = new Proxy({} as DOMStringMap, {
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
    this.datasetProxy = ds;
    return ds;
  }
  get style(): CSSStyleDeclaration {
    let s = this.styleDecl;
    if (s === undefined) {
      s = new UiStyleDeclaration(this);
      this.styleDecl = s;
    }
    return s as unknown as CSSStyleDeclaration;
  }
  get classList(): DOMTokenList {
    let cl = this.classListObj;
    if (cl === undefined) {
      cl = new UiClassList(this);
      this.classListObj = cl;
    }
    return cl as unknown as DOMTokenList;
  }
  /* package-internal */
  getClassTokens(): readonly string[] {
    const raw = this.getAttribute('class');
    if (raw === this.classTokensAttr && this.classTokens !== undefined) {
      return this.classTokens;
    }
    const parsed = tokenizeClassAttr(raw);
    this.classTokensAttr = raw;
    this.classTokens = parsed;
    return parsed;
  }
  /* package-internal */
  commitClassTokens(oldTokens: readonly string[], nextTokens: string[]): void {
    const nextAttr = nextTokens.join(' ');
    if (this.realm.portableCheck) {
      const tag = ['input', 'select', 'option'].includes(this.localName) ? this.localName : 'div';
      checkHtml(
        `<${tag} class="${escapeAttribute(nextAttr)}">${tag === 'input' ? '' : `</${tag}>`}`,
        'setAttribute',
      );
    }
    this.read('setAttribute', (core) => core.set_attribute(this.coreId, 'class', nextAttr));
    this.classTokensAttr = nextAttr;
    this.classTokens = nextTokens;
    this.attrCache ??= new Map();
    this.attrCache.set('class', nextAttr);
    this.realm.bumpClassTokensChanged(oldTokens, nextTokens);
    if (this.isConnected) {
      this.realm.bumpLayoutMutationEpoch();
      this.realm.reconcileFocus(this, true);
    } else {
      this.cachedComputedStyles?.clear();
    }
  }
  private clearReplacedImportantStyle(
    propKey: string,
    normPriority: string,
    nextVal: string,
  ): string | null {
    if (normPriority !== '' || nextVal === '' || !this.mayHaveImportantStyle) return null;
    if (this.getStylePriority(propKey) !== 'important') return null;
    const prevStyleAttr = this.getAttribute('style') ?? '';
    this.read('style.setProperty', (core) => core.set_style(this.coreId, propKey, '', ''));
    return prevStyleAttr;
  }
  private restoreIfImportantReplacementRejected(propKey: string, prevStyleAttr: string): boolean {
    const checkBack = this.read('style.getPropertyValue', (core) =>
      core.style_value(this.coreId, propKey),
    );
    if (checkBack !== '') return false;
    this.read('setAttribute', (core) => core.set_attribute(this.coreId, 'style', prevStyleAttr));
    return true;
  }
  private bumpStyleMutationEpoch(epochKind: 0 | 1 | 2): void {
    if (!this.isConnected) {
      this.cachedComputedStyles?.clear();
      return;
    }
    if (epochKind === 0) this.realm.bumpLayoutMutationEpoch();
    else if (epochKind === 2) this.realm.bumpTransformStyleEpoch();
    else this.realm.bumpPaintOnlyStyleEpoch();
  }
  private recordStyleCacheWrite(
    propKey: string,
    cacheVal: string,
    conflictGroup: string | null,
  ): void {
    let cache = this.styleCache;
    if (cache === undefined) {
      cache = new Map();
      this.styleCache = cache;
    } else if (conflictGroup === '*') {
      cache.clear();
      this.styleCacheGroups?.clear();
    } else if (conflictGroup !== null) {
      const groupSet = this.styleCacheGroups?.get(conflictGroup);
      if (groupSet !== undefined) {
        for (const other of groupSet) {
          if (other !== propKey) cache.delete(other);
        }
        groupSet.clear();
      }
    }
    if (conflictGroup !== null && conflictGroup !== '*') {
      let groups = this.styleCacheGroups;
      if (groups === undefined) {
        groups = new Map();
        this.styleCacheGroups = groups;
      }
      let groupSet = groups.get(conflictGroup);
      if (groupSet === undefined) {
        groupSet = new Set();
        groups.set(conflictGroup, groupSet);
      }
      groupSet.add(propKey);
    }
    cache.set(propKey, cacheVal);
    this.styleReadCache?.clear();
    this.attrCache?.delete('style');
  }
  /* package-internal */
  setStyleFast(
    propKey: string,
    rawValue: string | null | undefined,
    normPriority: string,
    epochKind: 0 | 1 | 2,
    focusCheck: boolean,
    conflictGroup: string | null,
  ): void {
    const nextVal =
      rawValue == null ? '' : typeof rawValue === 'string' ? rawValue : String(rawValue);
    const cacheVal = normPriority === '' ? nextVal : `\0${nextVal}`;
    if (this.styleCache?.get(propKey) === cacheVal) return;
    const realm = this.realm;
    if (realm.portableCheck && nextVal !== '') {
      const suffix = normPriority ? ` !${normPriority}` : '';
      checkCss(`${propKey}:${nextVal}${suffix}`, 'style.setProperty', 'declaration');
    }
    if (normPriority === 'important' && nextVal !== '') this.mayHaveImportantStyle = true;
    const prevStyleAttr = this.clearReplacedImportantStyle(propKey, normPriority, nextVal);
    if (realm.isDisposed) throw new UiDomError('style.setProperty', 'UI document disposed');
    try {
      realm.core.set_style(this.coreId, propKey, nextVal, normPriority);
    } catch (cause) {
      throw new UiDomError('style.setProperty', cause);
    }
    if (
      prevStyleAttr !== null &&
      this.restoreIfImportantReplacementRejected(propKey, prevStyleAttr)
    ) {
      return;
    }
    this.bumpStyleMutationEpoch(epochKind);
    this.recordStyleCacheWrite(propKey, cacheVal, conflictGroup);
    if (focusCheck && this.isConnected) this.realm.reconcileFocus(this, true);
  }
  /* package-internal */
  getStyleFast(propKey: string): string {
    const cached = this.styleReadCache?.get(propKey);
    if (cached !== undefined) return cached;
    const realm = this.realm;
    if (realm.isDisposed) throw new UiDomError('style.getPropertyValue', 'UI document disposed');
    let val: string;
    try {
      val = realm.core.style_value(this.coreId, propKey);
    } catch (cause) {
      throw new UiDomError('style.getPropertyValue', cause);
    }
    this.styleReadCache ??= new Map();
    this.styleReadCache.set(propKey, val);
    return val;
  }
  /* package-internal */
  getStylePriority(propKey: string): string {
    const raw = this.getAttribute('style');
    if (!raw?.includes('!')) return '';
    const decls = parseStyleDeclarations(raw);
    let priority = '';
    for (let i = 0; i < decls.length; i++) {
      const d = decls[i];
      if (!d) continue;
      if (d.name === propKey) {
        priority = d.important ? 'important' : '';
      }
    }
    return priority;
  }
  primeTagIdentity(localName: string, namespaceURI: string | null): void {
    this.cachedLocalName = localName;
    this.cachedNamespaceURI = namespaceURI;
    this.cachedTagName = namespaceURI === HTML_NAMESPACE ? localName.toUpperCase() : localName;
    this.mayHaveImportantStyle = false;
  }
  getComputedStyleValue(property: string): string {
    const epoch = this.realm.visualStyleEpoch;
    if (this.cachedComputedStyleEpoch !== epoch) {
      this.cachedComputedStyles?.clear();
      this.cachedComputedStyleEpoch = epoch;
    } else if (this.cachedComputedStyles?.has(property)) {
      return this.cachedComputedStyles.get(property) ?? '';
    }
    const val = this.read('getComputedStyle', (core) => core.computed_style(this.coreId, property));
    this.cachedComputedStyles ??= new Map();
    this.cachedComputedStyles.set(property, val);
    return val;
  }
  get localName(): string {
    if (this.cachedLocalName !== undefined) return this.cachedLocalName;
    const local = this.read('localName', (core) => core.tag_name(this.coreId));
    this.cachedLocalName = local;
    return local;
  }
  get namespaceURI(): string | null {
    if (this.cachedNamespaceURI !== undefined) return this.cachedNamespaceURI;
    const ns = this.read('namespaceURI', (core) => core.namespace_uri(this.coreId)) ?? null;
    this.cachedNamespaceURI = ns;
    return ns;
  }
  get tagName(): string {
    if (this.cachedTagName !== undefined) return this.cachedTagName;
    const tag =
      this.namespaceURI === HTML_NAMESPACE ? this.localName.toUpperCase() : this.localName;
    this.cachedTagName = tag;
    return tag;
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
  private checkPortableSetAttribute(attribute: string, name: string, strVal: string): void {
    if (!this.realm.portableCheck) return;
    if (attribute === 'style') {
      checkCss(strVal, 'setAttribute:style', 'declarationList');
      return;
    }
    const tag = ['input', 'select', 'option'].includes(this.localName) ? this.localName : 'div';
    const closeTag = tag === 'input' ? '' : `</${tag}>`;
    checkHtml(`<${tag} ${name}="${escapeAttribute(strVal)}">${closeTag}`, 'setAttribute');
  }
  private readPrevCachedClass(attribute: string): string | null | undefined {
    if (attribute !== 'class' || !this.attrCache?.has('class')) return undefined;
    return this.attrCache.get('class') ?? null;
  }
  private notifyAttributeEpochs(
    attribute: string,
    classVal: string,
    prevCachedClass: string | null | undefined,
  ): void {
    if (attribute === 'id') this.realm.bumpSelectorEpoch('id');
    else if (attribute === 'class')
      this.realm.bumpSelectorEpoch('class', classVal, prevCachedClass);
    else if (attribute !== 'style') this.realm.bumpSelectorEpoch('attr', attribute);
    if (!isNonVisualMetadataAttr(attribute)) {
      if (this.isConnected) this.realm.bumpLayoutMutationEpoch();
      else this.cachedComputedStyles?.clear();
    }
  }
  private syncAttributeCaches(
    attribute: string,
    name: string,
    cacheable: boolean,
    cachedVal: string | null,
  ): void {
    if (cacheable) {
      this.attrCache ??= new Map();
      this.attrCache.set(name, cachedVal);
    } else {
      this.attrCache?.delete(attribute);
    }
    if (attribute === 'style') {
      this.styleCache?.clear();
      this.styleCacheGroups?.clear();
      this.styleReadCache?.clear();
      this.mayHaveImportantStyle = Boolean(cachedVal?.includes('!'));
    } else if (attribute === 'class') {
      this.classTokensAttr = cachedVal === null ? null : undefined;
      this.classTokens = cachedVal === null ? [] : undefined;
    } else if (attribute === 'open') {
      this.realm.invalidateActiveModalCache();
    }
  }
  private reconcileFocusForAttribute(attribute: string, removed: boolean): void {
    if (!FOCUS_SENSITIVE_ATTRS.has(attribute)) return;
    if (removed) {
      this.realm.reconcileFocus(this, true);
      return;
    }
    const needsSubtreeCheck =
      FOCUS_SUBTREE_SET_ATTRS.has(attribute) ||
      (attribute === 'disabled' && this.localName === 'fieldset');
    this.realm.reconcileFocus(this, needsSubtreeCheck);
  }
  setAttribute(name: string, value: string): void {
    const attribute = name.toLowerCase();
    const strVal = String(value);
    const cacheable = isCacheableAttr(name);
    if (cacheable && this.attrCache?.get(name) === strVal) return;
    this.checkPortableSetAttribute(attribute, name, strVal);
    const prevCachedClass = this.readPrevCachedClass(attribute);
    this.read('setAttribute', (core) => core.set_attribute(this.coreId, name, strVal));
    this.notifyAttributeEpochs(attribute, strVal, prevCachedClass);
    this.syncAttributeCaches(attribute, name, cacheable, strVal);
    this.resizeCanvasForAttribute(attribute);
    this.reconcileFocusForAttribute(attribute, false);
  }
  removeAttribute(name: string): void {
    const attribute = name.toLowerCase();
    const cacheable = isCacheableAttr(name);
    if (cacheable && this.attrCache?.has(name) && this.attrCache.get(name) === null) return;
    const hadAttribute = Boolean(this.canvasBacking) && this.hasAttribute(name);
    const prevCachedClass = this.readPrevCachedClass(attribute);
    this.read('removeAttribute', (core) => core.set_attribute(this.coreId, name, undefined));
    this.notifyAttributeEpochs(attribute, '', prevCachedClass);
    this.syncAttributeCaches(attribute, name, cacheable, null);
    if (hadAttribute) this.resizeCanvasForAttribute(attribute);
    this.reconcileFocusForAttribute(attribute, true);
  }
  hasAttribute(name: string): boolean {
    return this.getAttribute(name) !== null;
  }
  private static readonly XLINK_NS = 'http://www.w3.org/1999/xlink';

  getAttributeNS(namespace: string | null, localName: string): string | null {
    if (namespace === UiElement.XLINK_NS && localName === 'href') {
      return this.getAttribute('xlink:href') ?? this.getAttribute('href');
    }
    return this.getAttribute(localName);
  }
  setAttributeNS(namespace: string | null, qualifiedName: string, value: string): void {
    const colon = qualifiedName.indexOf(':');
    const localName = colon >= 0 ? qualifiedName.slice(colon + 1) : qualifiedName;
    // Preserve `xlink:href` / `href` compatibility on SVG `<image>` / `<use>` elements.
    if (namespace === UiElement.XLINK_NS && localName === 'href') {
      this.setAttribute('href', value);
      this.setAttribute('xlink:href', value);
      return;
    }
    if (localName === 'href' && colon >= 0) {
      this.setAttribute('href', value);
    }
    this.setAttribute(qualifiedName, value);
  }
  removeAttributeNS(namespace: string | null, localName: string): void {
    if (namespace === UiElement.XLINK_NS && localName === 'href') {
      this.removeAttribute('xlink:href');
      this.removeAttribute('href');
      return;
    }
    this.removeAttribute(localName);
  }
  hasAttributeNS(namespace: string | null, localName: string): boolean {
    if (namespace === UiElement.XLINK_NS && localName === 'href') {
      return this.hasAttribute('xlink:href') || this.hasAttribute('href');
    }
    return this.hasAttribute(localName);
  }
  hasAttributes(): boolean {
    return this.getAttributeNames().length > 0;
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
    const fast = tryFastMatchesElement(this, selector);
    if (fast !== undefined) return fast;
    return this.read('matches', (core) => core.matches(this.coreId, selector));
  }
  closest(selector: string): UiElement | null {
    for (let node: UiElement | null = this; node; node = node.parentElement)
      if (node.matches(selector)) return node;
    return null;
  }
  get innerHTML(): string {
    if (this.realm.hasVirtualComments && this.hasSubtreeVirtualComments()) {
      return this.serializeInnerHtmlWithComments();
    }
    return this.read('innerHTML', (core) => core.inner_html(this.coreId));
  }
  set innerHTML(html: string) {
    if (this.realm.portableCheck) {
      if (this.localName === 'style') checkCss(String(html), 'innerHTML');
      else checkHtml(String(html), 'innerHTML', this.localName);
    }
    this.clearVirtualComments();
    this.read('innerHTML', (core) => core.set_inner_html(this.coreId, String(html)));
    this.invalidateLeafTextState();
    this.bumpSubtreeStructEpoch();
    this.realm.bumpBulkTopologyEpoch();
    this.realm.bumpTextMutationEpoch();
    this.realm.markDetachedDirty();
    this.realm.reconcileFocus();
  }
  get outerHTML(): string {
    if (this.realm.hasVirtualComments && this.hasSubtreeVirtualComments()) {
      const attrs = this.getAttributeNames()
        .map((name) => {
          const val = this.getAttribute(name);
          return val === null ? '' : ` ${name}="${escapeHtmlAttr(val)}"`;
        })
        .join('');
      const tag = this.localName;
      if (HTML_VOID_ELEMENTS.has(tag)) return `<${tag}${attrs}>`;
      return `<${tag}${attrs}>${this.innerHTML}</${tag}>`;
    }
    const tmp = this.realm.root.createElement('div');
    const clone = this.cloneNode(true);
    tmp.appendChild(clone);
    const out = tmp.innerHTML;
    clone.remove();
    tmp.remove();
    return out;
  }
  set outerHTML(html: string) {
    const parent = this.parentNode;
    if (!parent) return;
    this.insertAdjacentHTML('beforebegin', String(html));
    this.remove();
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
    this.canvasCtx2d = new NativeCanvasRenderingContext2D(this, this.canvasBacking, Ctor);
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
    this.realm.invalidateActiveModalCache();
    this.attrCache?.delete('open');
    this.realm.bumpSelectorEpoch('attr');
    this.realm.bumpLayoutMutationEpoch();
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
    const epoch = this.subtreeStructEpoch;
    const topologyEpoch = this.realm.topologyEpoch;
    let ids: readonly bigint[];
    if (
      this.cachedSelectOptionsEpoch === epoch &&
      this.cachedSelectOptionsTopologyEpoch === topologyEpoch &&
      this.cachedSelectOptions !== undefined
    ) {
      ids = this.cachedSelectOptions;
    } else {
      ids = Array.from(this.read('options', (core) => core.select_options(this.coreId)));
      this.cachedSelectOptions = ids;
      this.cachedSelectOptionsEpoch = epoch;
      this.cachedSelectOptionsTopologyEpoch = topologyEpoch;
    }
    return ids.map((id) => this.realm.wrap(id) as UiElement);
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
    const epoch = this.realm.rectMutationEpoch;
    if (this.cachedScrollMetricsEpoch === epoch && this.cachedScrollMetrics !== undefined) {
      return this.cachedScrollMetrics;
    }
    const metrics = this.read('scroll', (core) => core.scroll_metrics(this.coreId));
    this.cachedScrollMetrics = metrics;
    this.cachedScrollMetricsEpoch = epoch;
    return metrics;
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
    const display = this.getComputedStyleValue('display');
    if (display === 'none') return null;
    const pos = this.getComputedStyleValue('position');
    if (pos === 'fixed') return null;
    let current = this.parentElement;
    while (current && current.localName !== 'body' && current.localName !== 'html') {
      const node = current;
      const currentPos = node.getComputedStyleValue('position');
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
    this.cachedScrollMetricsEpoch = -1;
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
    const epoch = this.realm.rectMutationEpoch;
    let coords: [number, number, number, number];
    if (this.cachedRectEpoch === epoch && this.cachedRect !== undefined) {
      coords = this.cachedRect;
    } else {
      const [rx = 0, ry = 0, rw = 0, rh = 0] = this.read('getBoundingClientRect', (core) =>
        core.rect(this.coreId),
      );
      coords = [rx, ry, rw, rh];
      this.cachedRect = coords;
      this.cachedRectEpoch = epoch;
    }
    const [x, y, width, height] = coords;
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
  private cachedShadowRootId: bigint | null | undefined;
  get shadowRoot(): UiShadowRoot | null {
    if (this.cachedShadowRootId === undefined) {
      const id = this.read('shadowRoot', (core) => core.shadow_root(this.coreId));
      this.cachedShadowRootId = id === 0n ? null : id;
    }
    return this.cachedShadowRootId === null
      ? null
      : (this.realm.wrap(this.cachedShadowRootId) as UiShadowRoot);
  }
  attachShadow(init: ShadowRootInit): UiShadowRoot {
    if (init.mode !== 'open' || init.delegatesFocus || init.slotAssignment === 'manual') {
      throw new UiDomError(
        'attachShadow',
        'Only open shadow roots without delegated focus or manual slots are supported',
      );
    }
    const id = this.read('attachShadow', (core) => core.attach_shadow(this.coreId));
    this.cachedShadowRootId = id;
    this.realm.markDetachedDirty();
    const shadow = this.realm.wrap(id) as UiShadowRoot;
    shadow.setCachedParentId(0n, this.isConnected);
    shadow.setCachedHostId(this.coreId);
    return shadow;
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
