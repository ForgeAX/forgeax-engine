import { UI_AUTHORING_PROFILE } from '@forgeax/engine-ui/authoring';
import { type UiElement, validateClassToken } from './dom.js';

export const TRANSFORM_STYLE_PROPS = new Set<string>([
  'transform',
  'transform-origin',
  'transform-box',
  'transform-style',
  'translate',
  'rotate',
  'scale',
  'perspective',
  'perspective-origin',
  'offset',
  'offset-path',
  'offset-distance',
  'offset-rotate',
  'offset-anchor',
  'offset-position',
  '-webkit-transform',
  '-webkit-transform-origin',
  '-webkit-transform-style',
  '-webkit-perspective',
  '-webkit-perspective-origin',
]);

export const PAINT_ONLY_STYLE_PROPS = new Set<string>([
  ...TRANSFORM_STYLE_PROPS,
  'color',
  'background',
  'background-color',
  'background-image',
  'background-position',
  'background-position-x',
  'background-position-y',
  'background-size',
  'background-repeat',
  'background-clip',
  'background-origin',
  'background-attachment',
  'opacity',
  'visibility',
  'box-shadow',
  'text-shadow',
  'border-color',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'outline-color',
  'outline-style',
  'outline-offset',
  'fill',
  'stroke',
  'stroke-opacity',
  'fill-opacity',
  'caret-color',
  'accent-color',
  'filter',
  'backdrop-filter',
  '-webkit-filter',
  '-webkit-backdrop-filter',
  'mix-blend-mode',
  'isolation',
  'paint-order',
  'image-rendering',
  'backface-visibility',
  '-webkit-backface-visibility',
  'text-decoration-color',
  '-webkit-text-stroke-color',
  'cursor',
  'pointer-events',
  'touch-action',
  'user-select',
  '-webkit-user-select',
  'clip-path',
  '-webkit-clip-path',
  'mask',
  'mask-image',
  'mask-mode',
  'mask-position',
  'mask-size',
  'mask-repeat',
  'mask-origin',
  'mask-clip',
  'mask-composite',
  '-webkit-mask',
  '-webkit-mask-image',
  'will-change',
  'z-index',
]);

export const FOCUS_AFFECTING_STYLE_PROPS = new Set<string>([
  'display',
  'visibility',
  'content-visibility',
  'all',
]);

export const SHORTHAND_STYLE_PROPS = new Set<string>([
  'all',
  'margin',
  'margin-block',
  'margin-inline',
  'padding',
  'padding-block',
  'padding-inline',
  'inset',
  'inset-block',
  'inset-inline',
  'border',
  'border-width',
  'border-style',
  'border-color',
  'border-radius',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-block',
  'border-inline',
  'background',
  'font',
  'font-variant',
  'flex',
  'flex-flow',
  'grid',
  'grid-template',
  'grid-row',
  'grid-column',
  'grid-area',
  'gap',
  'place-items',
  'place-self',
  'place-content',
  'outline',
  'overflow',
  'text-decoration',
  'text-wrap',
  'white-space',
  'list-style',
  'animation',
  'transition',
  'mask',
  'offset',
  'columns',
  'column-rule',
  'scroll-margin',
  'scroll-padding',
  'overscroll-behavior',
  '-webkit-text-stroke',
]);

const STYLE_CONFLICT_EXACT = new Map<string, string>([
  ['all', '*'],
  ['top', 'inset'],
  ['right', 'inset'],
  ['bottom', 'inset'],
  ['left', 'inset'],
  ['gap', 'gap'],
  ['row-gap', 'gap'],
  ['column-gap', 'gap'],
  ['line-height', 'font'],
]);

const STYLE_CONFLICT_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['inset', 'inset'],
  ['place-', 'align'],
  ['align-', 'align'],
  ['justify-', 'align'],
  ['-webkit-text-stroke', '-webkit-text-stroke'],
  ['margin', 'margin'],
  ['padding', 'padding'],
  ['border', 'border'],
  ['background', 'background'],
  ['font', 'font'],
  ['flex', 'flex'],
  ['grid', 'grid'],
  ['outline', 'outline'],
  ['text-decoration', 'text-decoration'],
  ['text-wrap', 'white-space'],
  ['white-space', 'white-space'],
  ['list-style', 'list-style'],
  ['animation', 'animation'],
  ['transition', 'transition'],
  ['mask', 'mask'],
  ['-webkit-mask', 'mask'],
  ['offset', 'offset'],
  ['column', 'column'],
  ['scroll-margin', 'scroll-margin'],
  ['scroll-padding', 'scroll-padding'],
  ['overscroll-behavior', 'overscroll-behavior'],
];

export function styleConflictGroup(prop: string): string | null {
  if (prop.startsWith('--')) return null;
  const exact = STYLE_CONFLICT_EXACT.get(prop);
  if (exact !== undefined) return exact;
  if (prop.startsWith('overflow')) return prop === 'overflow-wrap' ? null : 'overflow';
  for (const [prefix, group] of STYLE_CONFLICT_PREFIXES) {
    if (prop.startsWith(prefix)) return group;
  }
  return null;
}

export function needsLowerCase(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if ((c >= 65 && c <= 90) || c >= 128) return true;
  }
  return false;
}

export class UiStyleDeclaration {
  readonly #el: UiElement;

  constructor(el: UiElement) {
    this.#el = el;
  }

  get cssText(): string {
    return this.#el.getAttribute('style') ?? '';
  }

  set cssText(value: string) {
    this.#el.setAttribute('style', value == null ? '' : String(value));
  }

  get cssFloat(): string {
    return this.#el.getStyleFast('float');
  }

  set cssFloat(value: string) {
    this.#el.setStyleFast('float', value, '', 0, false, null);
  }

  get length(): number {
    return parseStyleDeclarations(this.cssText).length;
  }

  item(index: number): string {
    const i = index >>> 0;
    const decls = parseStyleDeclarations(this.cssText);
    return decls[i]?.name ?? '';
  }

  getPropertyValue(name: string): string {
    const raw = String(name);
    const propKey = raw.startsWith('--') || !needsLowerCase(raw) ? raw : raw.toLowerCase();
    return this.#el.getStyleFast(propKey);
  }

  getPropertyPriority(name: string): string {
    const raw = String(name);
    const propKey = raw.startsWith('--') || !needsLowerCase(raw) ? raw : raw.toLowerCase();
    return this.#el.getStylePriority(propKey);
  }

  setProperty(name: string, value: string | null, priority = ''): void {
    const raw = String(name);
    const propKey = raw.startsWith('--') || !needsLowerCase(raw) ? raw : raw.toLowerCase();
    const rawPriority = priority ? String(priority) : '';
    const normPriority = needsLowerCase(rawPriority) ? rawPriority.toLowerCase() : rawPriority;
    if (normPriority !== '' && normPriority !== 'important') return;
    const isCustom = propKey.startsWith('--');
    const epochKind: 0 | 1 | 2 = isCustom
      ? 0
      : TRANSFORM_STYLE_PROPS.has(propKey)
        ? 2
        : PAINT_ONLY_STYLE_PROPS.has(propKey)
          ? 1
          : 0;
    const focusCheck = !isCustom && FOCUS_AFFECTING_STYLE_PROPS.has(propKey);
    const conflictGroup = isCustom ? null : styleConflictGroup(propKey);
    this.#el.setStyleFast(propKey, value, normPriority, epochKind, focusCheck, conflictGroup);
  }

  removeProperty(name: string): string {
    const raw = String(name);
    const propKey = raw.startsWith('--') || !needsLowerCase(raw) ? raw : raw.toLowerCase();
    const el = this.#el;
    const isShorthand = !propKey.startsWith('--') && SHORTHAND_STYLE_PROPS.has(propKey);
    if (!isShorthand && el.styleCache?.get(propKey) === '') {
      return '';
    }
    const old = el.getStyleFast(propKey);
    if (old === '' && !isShorthand) {
      el.styleCache ??= new Map();
      el.styleCache.set(propKey, '');
      return '';
    }
    if (old === '' && isShorthand && (el.getAttribute('style') ?? '') === '') {
      return '';
    }
    const epochKind: 0 | 1 | 2 = propKey.startsWith('--')
      ? 0
      : TRANSFORM_STYLE_PROPS.has(propKey)
        ? 2
        : PAINT_ONLY_STYLE_PROPS.has(propKey)
          ? 1
          : 0;
    const focusCheck = !propKey.startsWith('--') && FOCUS_AFFECTING_STYLE_PROPS.has(propKey);
    const conflictGroup = propKey.startsWith('--') ? null : styleConflictGroup(propKey);
    el.setStyleFast(propKey, '', '', epochKind, focusCheck, conflictGroup);
    return old;
  }

  /* package-internal */
  readKnownStyle(propKey: string): string {
    return this.#el.getStyleFast(propKey);
  }

  /* package-internal */
  writeKnownStyle(
    propKey: string,
    value: string | null | undefined,
    epochKind: 0 | 1 | 2,
    focusCheck: boolean,
    conflictGroup: string | null,
  ): void {
    this.#el.setStyleFast(propKey, value, '', epochKind, focusCheck, conflictGroup);
  }

  [Symbol.iterator](): IterableIterator<string> {
    const names = parseStyleDeclarations(this.cssText).map((d) => d.name);
    return names[Symbol.iterator]();
  }
}

const EXTRA_PROTOTYPE_CSS_PROPS = [
  'backdrop-filter',
  'will-change',
  'outline-offset',
  'perspective',
  'perspective-origin',
  'transform-style',
  'transform-box',
  'backface-visibility',
  'offset',
  'offset-path',
  'offset-distance',
  'offset-rotate',
  'offset-anchor',
  'offset-position',
  'content-visibility',
  'contain-intrinsic-size',
  'contain-intrinsic-width',
  'contain-intrinsic-height',
  'appearance',
  'resize',
  'scroll-behavior',
  'overscroll-behavior',
  'overscroll-behavior-x',
  'overscroll-behavior-y',
  'scrollbar-width',
  'scrollbar-color',
  'scrollbar-gutter',
  'scroll-margin',
  'scroll-margin-top',
  'scroll-margin-right',
  'scroll-margin-bottom',
  'scroll-margin-left',
  'scroll-padding',
  'scroll-padding-top',
  'scroll-padding-right',
  'scroll-padding-bottom',
  'scroll-padding-left',
  'scroll-snap-type',
  'scroll-snap-align',
  'scroll-snap-stop',
  'columns',
  'column-count',
  'column-width',
  'column-fill',
  'column-span',
  'column-rule',
  'column-rule-width',
  'column-rule-style',
  'column-rule-color',
  'tab-size',
  'hyphens',
  'quotes',
  'text-overflow',
  'counter-reset',
  'counter-increment',
  'counter-set',
  'empty-cells',
  'orphans',
  'widows',
  'break-before',
  'break-after',
  'break-inside',
  'color-scheme',
  'forced-color-adjust',
  'print-color-adjust',
  'fill',
  'fill-opacity',
  'fill-rule',
  'stroke',
  'stroke-width',
  'stroke-opacity',
  'stroke-dasharray',
  'stroke-dashoffset',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-miterlimit',
  'stop-color',
  'stop-opacity',
  'flood-color',
  'flood-opacity',
  'lighting-color',
  'vector-effect',
  'shape-rendering',
  'text-anchor',
  'dominant-baseline',
  'alignment-baseline',
  'baseline-shift',
  'clip-rule',
  'mask-type',
  'cx',
  'cy',
  'r',
  'rx',
  'ry',
  'x',
  'y',
  'd',
  'zoom',
  '-webkit-backdrop-filter',
  '-webkit-filter',
  '-webkit-transform',
  '-webkit-transform-origin',
  '-webkit-transform-style',
  '-webkit-perspective',
  '-webkit-perspective-origin',
  '-webkit-backface-visibility',
  '-webkit-user-select',
  '-webkit-appearance',
  '-webkit-clip-path',
  '-webkit-mask',
  '-webkit-mask-image',
  '-webkit-line-clamp',
] as const;

function kebabToCamel(kebab: string): string {
  const base = kebab.startsWith('-') ? kebab.slice(1) : kebab;
  return base.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

{
  const proto = UiStyleDeclaration.prototype;
  const allCssProps = new Set<string>([
    ...UI_AUTHORING_PROFILE.css.nativeProperties,
    ...EXTRA_PROTOTYPE_CSS_PROPS,
  ]);
  for (const propKey of allCssProps) {
    const epochKind: 0 | 1 | 2 = TRANSFORM_STYLE_PROPS.has(propKey)
      ? 2
      : PAINT_ONLY_STYLE_PROPS.has(propKey)
        ? 1
        : 0;
    const focusCheck = FOCUS_AFFECTING_STYLE_PROPS.has(propKey);
    const conflictGroup = styleConflictGroup(propKey);
    const getter = function (this: UiStyleDeclaration): string {
      return this.readKnownStyle(propKey);
    };
    const setter = function (this: UiStyleDeclaration, value: string | null | undefined): void {
      this.writeKnownStyle(propKey, value, epochKind, focusCheck, conflictGroup);
    };
    const camel = kebabToCamel(propKey);
    if (!(camel in proto)) {
      Object.defineProperty(proto, camel, {
        configurable: true,
        enumerable: true,
        get: getter,
        set: setter,
      });
    }
    if (propKey !== camel && !(propKey in proto)) {
      Object.defineProperty(proto, propKey, {
        configurable: true,
        enumerable: false,
        get: getter,
        set: setter,
      });
    }
    if (propKey.startsWith('-webkit-')) {
      const pascalVendor = camel.charAt(0).toUpperCase() + camel.slice(1);
      if (!(pascalVendor in proto)) {
        Object.defineProperty(proto, pascalVendor, {
          configurable: true,
          enumerable: false,
          get: getter,
          set: setter,
        });
      }
    }
  }
  for (let i = 0; i < 64; i++) {
    Object.defineProperty(proto, i, {
      configurable: true,
      enumerable: false,
      get(this: UiStyleDeclaration): string | undefined {
        const name = this.item(i);
        return name === '' ? undefined : name;
      },
    });
  }
}

export class UiClassList {
  readonly #el: UiElement;

  constructor(el: UiElement) {
    this.#el = el;
  }

  get length(): number {
    return this.#el.getClassTokens().length;
  }

  get value(): string {
    return this.#el.className;
  }

  set value(value: string) {
    this.#el.className = String(value);
  }

  toString(): string {
    return this.#el.className;
  }

  item(index: number): string | null {
    return this.#el.getClassTokens()[index >>> 0] ?? null;
  }

  contains(token: string): boolean {
    const t = String(token);
    if (!t) return false;
    return this.#el.getClassTokens().indexOf(t) !== -1;
  }

  add(...values: string[]): void {
    const count = values.length;
    if (count === 0) return;
    for (let i = 0; i < count; i++) validateClassToken(String(values[i]));
    const cur = this.#el.getClassTokens();
    let next: string[] | undefined;
    for (let i = 0; i < count; i++) {
      const v = String(values[i]);
      const checkList = next ?? cur;
      if (checkList.indexOf(v) === -1) {
        if (next === undefined) next = cur.slice();
        next.push(v);
      }
    }
    if (next !== undefined) {
      this.#el.commitClassTokens(cur, next);
    }
  }

  remove(...values: string[]): void {
    const count = values.length;
    if (count === 0) return;
    for (let i = 0; i < count; i++) validateClassToken(String(values[i]));
    const cur = this.#el.getClassTokens();
    if (cur.length === 0) return;
    let changed = false;
    for (let i = 0; i < count; i++) {
      if (cur.indexOf(String(values[i])) !== -1) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    const next: string[] = [];
    for (let i = 0; i < cur.length; i++) {
      const tok = cur[i];
      if (tok === undefined) continue;
      let drop = false;
      for (let j = 0; j < count; j++) {
        if (tok === String(values[j])) {
          drop = true;
          break;
        }
      }
      if (!drop) next.push(tok);
    }
    this.#el.commitClassTokens(cur, next);
  }

  toggle(token: string, force?: boolean): boolean {
    const t = String(token);
    validateClassToken(t);
    const cur = this.#el.getClassTokens();
    const idx = cur.indexOf(t);
    const has = idx !== -1;
    const nextState = force ?? !has;
    if (nextState === has) return nextState;
    if (nextState) {
      const next = cur.slice();
      next.push(t);
      this.#el.commitClassTokens(cur, next);
    } else {
      const next = cur.slice(0, idx);
      for (let i = idx + 1; i < cur.length; i++) {
        const item = cur[i];
        if (item !== undefined) next.push(item);
      }
      this.#el.commitClassTokens(cur, next);
    }
    return nextState;
  }

  replace(oldToken: string, newToken: string): boolean {
    const oldT = String(oldToken);
    const newT = String(newToken);
    validateClassToken(oldT);
    validateClassToken(newT);
    const cur = this.#el.getClassTokens();
    const idx = cur.indexOf(oldT);
    if (idx === -1) return false;
    if (oldT === newT) return true;
    const next: string[] = [];
    let inserted = false;
    for (let i = 0; i < cur.length; i++) {
      const tok = cur[i];
      if (tok === undefined) continue;
      if (tok === oldT) {
        if (!inserted && next.indexOf(newT) === -1) {
          next.push(newT);
          inserted = true;
        }
      } else if (tok === newT) {
        if (!inserted) {
          next.push(newT);
          inserted = true;
        }
      } else {
        next.push(tok);
      }
    }
    this.#el.commitClassTokens(cur, next);
    return true;
  }

  forEach(
    callback: (value: string, index: number, list: DOMTokenList) => void,
    thisArg?: unknown,
  ): void {
    const snap = this.#el.getClassTokens().slice();
    const self = this as unknown as DOMTokenList;
    for (let i = 0; i < snap.length; i++) {
      const item = snap[i];
      if (item !== undefined) callback.call(thisArg, item, i, self);
    }
  }

  entries(): IterableIterator<[number, string]> {
    return this.#el.getClassTokens().slice().entries();
  }

  keys(): IterableIterator<number> {
    return this.#el.getClassTokens().slice().keys();
  }

  values(): IterableIterator<string> {
    return this.#el.getClassTokens().slice().values();
  }

  [Symbol.iterator](): IterableIterator<string> {
    return this.#el.getClassTokens().slice()[Symbol.iterator]();
  }
}

for (let i = 0; i < 32; i++) {
  Object.defineProperty(UiClassList.prototype, i, {
    configurable: true,
    enumerable: false,
    get(this: UiClassList): string | undefined {
      return this.item(i) ?? undefined;
    },
  });
}

export function parseStyleDeclarations(
  cssText: string,
): Array<{ readonly name: string; readonly important: boolean }> {
  if (!cssText) return [];
  const out: Array<{ readonly name: string; readonly important: boolean }> = [];
  const len = cssText.length;
  let i = 0;
  let quote = 0;
  let parenDepth = 0;
  let declStart = 0;

  const pushDecl = (end: number) => {
    let s = declStart;
    while (s < end && cssText.charCodeAt(s) <= 32) s++;
    let e = end;
    while (e > s && cssText.charCodeAt(e - 1) <= 32) e--;
    if (s >= e) return;
    const colon = cssText.indexOf(':', s);
    if (colon === -1 || colon >= e) return;
    let nameEnd = colon;
    while (nameEnd > s && cssText.charCodeAt(nameEnd - 1) <= 32) nameEnd--;
    const rawName = cssText.slice(s, nameEnd);
    if (!rawName) return;
    const name = rawName.startsWith('--') ? rawName : rawName.toLowerCase();
    const valPart = cssText.slice(colon + 1, e);
    const important = /!\s*important$/i.test(valPart);
    out.push({ name, important });
  };

  while (i < len) {
    const c = cssText.charCodeAt(i);
    if (quote !== 0) {
      if (c === 92 /* \ */) {
        i += 2;
        continue;
      }
      if (c === quote) quote = 0;
      i++;
      continue;
    }
    if (c === 47 /* / */ && i + 1 < len && cssText.charCodeAt(i + 1) === 42 /* * */) {
      const close = cssText.indexOf('*/', i + 2);
      i = close === -1 ? len : close + 2;
      continue;
    }
    if (c === 34 /* " */ || c === 39 /* ' */) {
      quote = c;
    } else if (c === 40 /* ( */) {
      parenDepth++;
    } else if (c === 41 /* ) */ && parenDepth > 0) {
      parenDepth--;
    } else if (c === 59 /* ; */ && parenDepth === 0) {
      pushDecl(i);
      declStart = i + 1;
    }
    i++;
  }
  pushDecl(len);
  return out;
}
