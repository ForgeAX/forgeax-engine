import type { ImportDiagnostic } from '@forgeax/engine-types';
import {
  type CssNode,
  generate,
  lexer,
  parse as parseCssTree,
  walk,
} from 'css-tree/dist/csstree.esm';
import type { UiBrowserExtension } from '../asset.js';
import { sourceRange, type UiAuthoringParse } from './diagnostics.js';
import {
  authoringUrlCategory,
  pickAuthoringCategory,
  UI_AUTHORING_PROFILE,
  type UiAuthoringCategory,
} from './profile.js';

export interface CssAuthoringOptions {
  readonly browserExtensions?: readonly UiBrowserExtension[];
  /** Portable implementation support without the UiAsset companion/scoping policy. */
  readonly portableOnly?: boolean;
  readonly context?: 'stylesheet' | 'declarationList' | 'declaration';
}

const EMPTY_DIAGNOSTICS: readonly ImportDiagnostic[] = Object.freeze([]);
const EMPTY_REFERENCES: UiAuthoringParse['references'] = Object.freeze([]);

function needsLowerCase(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if ((c >= 65 && c <= 90) || c >= 128) return true;
  }
  return false;
}

function isAsciiWs(c: number): boolean {
  return c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
}

function isDisallowedFastChar(c: number): boolean {
  return (
    c === 127 ||
    (c < 32 && !isAsciiWs(c)) ||
    c === 33 /* ! */ ||
    c === 34 /* " */ ||
    c === 39 /* ' */ ||
    c === 47 /* / */ ||
    c === 59 /* ; */ ||
    c === 91 /* [ */ ||
    c === 92 /* \ */ ||
    c === 93 /* ] */ ||
    c === 123 /* { */ ||
    c === 125 /* } */ ||
    c >= 128
  );
}

function isValueRestrictedProperty(property: string): boolean {
  return (
    Object.hasOwn(UI_AUTHORING_PROFILE.css.unsupportedKeywords, property) ||
    property === 'clip-path' ||
    property === 'src' ||
    property === 'content' ||
    property === 'transform' ||
    property === 'transform-origin' ||
    property === 'translate' ||
    property === 'scale' ||
    property === 'rotate' ||
    property === 'filter'
  );
}

function isSimpleRawValue(source: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = source.charCodeAt(i);
    if (isDisallowedFastChar(c) || c === 40 /* ( */ || c === 41 /* ) */ || c === 58 /* : */) {
      return false;
    }
  }
  return true;
}

function lowerAsciiChar(c: number): number {
  return c >= 65 && c <= 90 ? c + 32 : c;
}

function isComplexFnBeforeParen(source: string, parenIdx: number): boolean {
  if (parenIdx >= 3) {
    const c0 = lowerAsciiChar(source.charCodeAt(parenIdx - 3));
    const c1 = lowerAsciiChar(source.charCodeAt(parenIdx - 2));
    const c2 = lowerAsciiChar(source.charCodeAt(parenIdx - 1));
    if (
      (c0 === 118 && c1 === 97 && c2 === 114) /* var */ ||
      (c0 === 101 && c1 === 110 && c2 === 118) /* env */ ||
      (c0 === 117 && c1 === 114 && c2 === 108) /* url */
    ) {
      return true;
    }
  }
  return false;
}

function hasOnlySimpleBalancedParens(source: string, start: number): boolean {
  let depth = 0;
  for (let i = start; i < source.length; i++) {
    const c = source.charCodeAt(i);
    if (isDisallowedFastChar(c) || c === 58 /* : */) return false;
    if (c === 40 /* ( */) {
      if (isComplexFnBeforeParen(source, i)) return false;
      depth++;
    } else if (c === 41 /* ) */) {
      depth--;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function isSafePortableDeclarationName(raw: string): boolean {
  if (raw.length === 0) return false;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (
      (c >= 97 && c <= 122) ||
      (c >= 65 && c <= 90) ||
      (c >= 48 && c <= 57) ||
      c === 45 ||
      c === 95
    ) {
      continue;
    }
    return false;
  }
  return true;
}

function isAsciiDigit(c: number): boolean {
  return c >= 48 && c <= 57;
}

function isSimpleArgEnd(c: number): boolean {
  return isAsciiWs(c) || c === 44 /* , */ || c === 41 /* ) */;
}

function skipAsciiWs(source: string, i: number, end: number): number {
  while (i < end && isAsciiWs(source.charCodeAt(i))) i++;
  return i;
}

function trimAsciiEnd(source: string, start: number, end: number): number {
  while (end > start && isAsciiWs(source.charCodeAt(end - 1))) end--;
  return end;
}

function matchAsciiFold(source: string, start: number, end: number, lowerWord: string): boolean {
  if (end - start !== lowerWord.length) return false;
  for (let i = 0; i < lowerWord.length; i++) {
    if (lowerAsciiChar(source.charCodeAt(start + i)) !== lowerWord.charCodeAt(i)) return false;
  }
  return true;
}

// Narrow exact CSS number subset (no scientific notation; e/E falls back to css-tree).
function scanSimpleCssNumber(source: string, start: number, end: number): number {
  let i = start;
  if (i < end && (source.charCodeAt(i) === 43 /* + */ || source.charCodeAt(i) === 45) /* - */) i++;
  const intStart = i;
  while (i < end && isAsciiDigit(source.charCodeAt(i))) i++;
  const hasInt = i > intStart;
  if (i < end && source.charCodeAt(i) === 46 /* . */) {
    const fracStart = i + 1;
    let j = fracStart;
    while (j < end && isAsciiDigit(source.charCodeAt(j))) j++;
    if (j === fracStart) return -1;
    i = j;
  } else if (!hasInt) {
    return -1;
  }
  return i;
}

function isZeroSimpleNumber(source: string, start: number, numEnd: number): boolean {
  for (let i = start; i < numEnd; i++) {
    const c = source.charCodeAt(i);
    if (c === 43 || c === 45 || c === 46 || c === 48) continue;
    return false;
  }
  return true;
}

function scanSimpleInteger(source: string, start: number, end: number): number {
  let i = start;
  if (i < end && (source.charCodeAt(i) === 43 || source.charCodeAt(i) === 45)) i++;
  const digitsStart = i;
  while (i < end && isAsciiDigit(source.charCodeAt(i))) i++;
  return i > digitsStart && i === end ? i : -1;
}

function matchUnitAt(source: string, start: number, end: number, lowerUnit: string): number {
  const unitEnd = start + lowerUnit.length;
  if (unitEnd > end) return -1;
  if (unitEnd < end && !isSimpleArgEnd(source.charCodeAt(unitEnd))) return -1;
  return matchAsciiFold(source, start, unitEnd, lowerUnit) ? unitEnd : -1;
}

function scanSimpleLengthUnit(source: string, start: number, end: number): number {
  const c0 = lowerAsciiChar(source.charCodeAt(start));
  if (c0 === 112 /* p */) return matchUnitAt(source, start, end, 'px');
  if (c0 === 101 /* e */) return matchUnitAt(source, start, end, 'em');
  if (c0 === 114 /* r */) return matchUnitAt(source, start, end, 'rem');
  if (c0 === 118 /* v */) {
    let next = matchUnitAt(source, start, end, 'vw');
    if (next !== -1) return next;
    next = matchUnitAt(source, start, end, 'vh');
    if (next !== -1) return next;
    next = matchUnitAt(source, start, end, 'vmin');
    return next !== -1 ? next : matchUnitAt(source, start, end, 'vmax');
  }
  return -1;
}

function scanSimpleAngleUnit(source: string, start: number, end: number): number {
  const c0 = lowerAsciiChar(source.charCodeAt(start));
  if (c0 === 100 /* d */) return matchUnitAt(source, start, end, 'deg');
  if (c0 === 114 /* r */) return matchUnitAt(source, start, end, 'rad');
  if (c0 === 103 /* g */) return matchUnitAt(source, start, end, 'grad');
  if (c0 === 116 /* t */) return matchUnitAt(source, start, end, 'turn');
  return -1;
}

function scanSimpleLenOrPct(source: string, start: number, end: number, allowNeg: boolean): number {
  if (start >= end || (!allowNeg && source.charCodeAt(start) === 45) /* - */) return -1;
  const numEnd = scanSimpleCssNumber(source, start, end);
  if (numEnd === -1) return -1;
  if (numEnd === end || isSimpleArgEnd(source.charCodeAt(numEnd))) {
    return isZeroSimpleNumber(source, start, numEnd) ? numEnd : -1;
  }
  if (source.charCodeAt(numEnd) === 37 /* % */) return numEnd + 1;
  return scanSimpleLengthUnit(source, numEnd, end);
}

function scanSimpleNumOrPct(source: string, start: number, end: number): number {
  const numEnd = scanSimpleCssNumber(source, start, end);
  if (numEnd === -1) return -1;
  if (numEnd < end && source.charCodeAt(numEnd) === 37 /* % */) return numEnd + 1;
  return numEnd;
}

function scanSimpleAngleOrZero(source: string, start: number, end: number): number {
  const numEnd = scanSimpleCssNumber(source, start, end);
  if (numEnd === -1) return -1;
  if (numEnd === end || isSimpleArgEnd(source.charCodeAt(numEnd))) {
    return isZeroSimpleNumber(source, start, numEnd) ? numEnd : -1;
  }
  return scanSimpleAngleUnit(source, numEnd, end);
}

function scanSimpleZeroLength(source: string, start: number, end: number): number {
  const numEnd = scanSimpleCssNumber(source, start, end);
  if (numEnd === -1 || !isZeroSimpleNumber(source, start, numEnd)) return -1;
  if (numEnd === end || isSimpleArgEnd(source.charCodeAt(numEnd))) return numEnd;
  return scanSimpleLengthUnit(source, numEnd, end);
}

function scanSimpleLiteralOne(source: string, start: number, end: number): number {
  let i = start;
  if (i < end && source.charCodeAt(i) === 43 /* + */) i++;
  if (i >= end || source.charCodeAt(i) !== 49 /* 1 */) return -1;
  i++;
  if (i < end && source.charCodeAt(i) === 46 /* . */) {
    const fracStart = i + 1;
    i = fracStart;
    while (i < end && source.charCodeAt(i) === 48 /* 0 */) i++;
    if (i === fracStart) return -1;
  }
  return i === end || isSimpleArgEnd(source.charCodeAt(i)) ? i : -1;
}

type SimpleArgScanner = (source: string, start: number, end: number) => number;

function scanSimpleFnArgs(
  source: string,
  argStart: number,
  end: number,
  minArgs: number,
  maxArgs: number,
  scanArg: SimpleArgScanner,
  scanThird?: SimpleArgScanner,
): number {
  let i = skipAsciiWs(source, argStart, end);
  for (let count = 1; count <= maxArgs; count++) {
    const scanner = count === 3 && scanThird !== undefined ? scanThird : scanArg;
    const next = scanner(source, i, end);
    if (next === -1) return -1;
    i = skipAsciiWs(source, next, end);
    if (i >= end) return -1;
    const ch = source.charCodeAt(i);
    if (ch === 41 /* ) */) return count >= minArgs ? i + 1 : -1;
    if (ch !== 44 /* , */ || count === maxArgs) return -1;
    i = skipAsciiWs(source, i + 1, end);
  }
  return -1;
}

function scanSignedLenOrPct(source: string, start: number, end: number): number {
  return scanSimpleLenOrPct(source, start, end, true);
}

function matchSimpleTransformFn(source: string, start: number, end: number): number {
  const open = source.indexOf('(', start);
  if (open <= start || open >= end) return -1;
  const argStart = open + 1;
  if (matchAsciiFold(source, start, open, 'translate'))
    return scanSimpleFnArgs(source, argStart, end, 1, 2, scanSignedLenOrPct);
  if (
    matchAsciiFold(source, start, open, 'translatex') ||
    matchAsciiFold(source, start, open, 'translatey')
  )
    return scanSimpleFnArgs(source, argStart, end, 1, 1, scanSignedLenOrPct);
  if (matchAsciiFold(source, start, open, 'translate3d'))
    return scanSimpleFnArgs(source, argStart, end, 3, 3, scanSignedLenOrPct, scanSimpleZeroLength);
  if (matchAsciiFold(source, start, open, 'scale'))
    return scanSimpleFnArgs(source, argStart, end, 1, 2, scanSimpleNumOrPct);
  if (
    matchAsciiFold(source, start, open, 'scalex') ||
    matchAsciiFold(source, start, open, 'scaley')
  )
    return scanSimpleFnArgs(source, argStart, end, 1, 1, scanSimpleNumOrPct);
  if (matchAsciiFold(source, start, open, 'scale3d'))
    return scanSimpleFnArgs(source, argStart, end, 3, 3, scanSimpleNumOrPct, scanSimpleLiteralOne);
  if (
    matchAsciiFold(source, start, open, 'rotate') ||
    matchAsciiFold(source, start, open, 'rotatez') ||
    matchAsciiFold(source, start, open, 'skewx') ||
    matchAsciiFold(source, start, open, 'skewy')
  )
    return scanSimpleFnArgs(source, argStart, end, 1, 1, scanSimpleAngleOrZero);
  if (matchAsciiFold(source, start, open, 'skew'))
    return scanSimpleFnArgs(source, argStart, end, 1, 2, scanSimpleAngleOrZero);
  return -1;
}

function isValidSimplePlanarTransform(source: string, start: number, end: number): boolean {
  let i = skipAsciiWs(source, start, end);
  const trimmedEnd = trimAsciiEnd(source, i, end);
  if (i >= trimmedEnd) return false;
  if (matchAsciiFold(source, i, trimmedEnd, 'none')) return true;
  while (i < trimmedEnd) {
    const next = matchSimpleTransformFn(source, i, trimmedEnd);
    if (next === -1) return false;
    i = skipAsciiWs(source, next, trimmedEnd);
  }
  return true;
}

function matchSimpleAutoLenOrPct(source: string, s: number, e: number, allowNeg: boolean): boolean {
  return matchAsciiFold(source, s, e, 'auto') || scanSimpleLenOrPct(source, s, e, allowNeg) === e;
}

function matchSimpleNoneLenOrPct(source: string, s: number, e: number): boolean {
  return matchAsciiFold(source, s, e, 'none') || scanSimpleLenOrPct(source, s, e, false) === e;
}

function matchSimpleShortFastDecl(
  source: string,
  propStart: number,
  propEnd: number,
  len: number,
  s: number,
  e: number,
): boolean {
  if (len === 3) {
    return (
      matchAsciiFold(source, propStart, propEnd, 'top') &&
      matchSimpleAutoLenOrPct(source, s, e, true)
    );
  }
  if (len === 4) {
    return (
      matchAsciiFold(source, propStart, propEnd, 'left') &&
      matchSimpleAutoLenOrPct(source, s, e, true)
    );
  }
  if (len === 5) {
    if (matchAsciiFold(source, propStart, propEnd, 'right')) {
      return matchSimpleAutoLenOrPct(source, s, e, true);
    }
    if (matchAsciiFold(source, propStart, propEnd, 'width')) {
      return matchSimpleAutoLenOrPct(source, s, e, false);
    }
    return false;
  }
  if (len === 6) {
    if (matchAsciiFold(source, propStart, propEnd, 'bottom')) {
      return matchSimpleAutoLenOrPct(source, s, e, true);
    }
    if (matchAsciiFold(source, propStart, propEnd, 'height')) {
      return matchSimpleAutoLenOrPct(source, s, e, false);
    }
  }
  return false;
}

function matchSimpleLongFastDecl(
  source: string,
  propStart: number,
  propEnd: number,
  len: number,
  s: number,
  e: number,
): boolean {
  if (len === 7) {
    if (matchAsciiFold(source, propStart, propEnd, 'opacity')) {
      return scanSimpleNumOrPct(source, s, e) === e;
    }
    if (matchAsciiFold(source, propStart, propEnd, 'z-index')) {
      return matchAsciiFold(source, s, e, 'auto') || scanSimpleInteger(source, s, e) === e;
    }
    return false;
  }
  if (len === 9) {
    if (matchAsciiFold(source, propStart, propEnd, 'transform')) {
      return isValidSimplePlanarTransform(source, s, e);
    }
    if (matchAsciiFold(source, propStart, propEnd, 'min-width')) {
      return matchSimpleAutoLenOrPct(source, s, e, false);
    }
    if (matchAsciiFold(source, propStart, propEnd, 'max-width')) {
      return matchSimpleNoneLenOrPct(source, s, e);
    }
    return false;
  }
  if (len === 10) {
    if (matchAsciiFold(source, propStart, propEnd, 'min-height')) {
      return matchSimpleAutoLenOrPct(source, s, e, false);
    }
    if (matchAsciiFold(source, propStart, propEnd, 'max-height')) {
      return matchSimpleNoneLenOrPct(source, s, e);
    }
  }
  return false;
}

function matchSimpleFastDeclaration(
  source: string,
  propStart: number,
  propEnd: number,
  valueStart: number,
): boolean {
  const s = skipAsciiWs(source, valueStart, source.length);
  const e = trimAsciiEnd(source, s, source.length);
  if (s >= e) return false;
  const len = propEnd - propStart;
  return len <= 6
    ? matchSimpleShortFastDecl(source, propStart, propEnd, len, s, e)
    : matchSimpleLongFastDecl(source, propStart, propEnd, len, s, e);
}

function tryMatchBalancedDeclaration(
  source: string,
  property: string,
  valueStart: number,
): boolean {
  if (
    property === 'filter' ||
    property === 'content' ||
    property === 'src' ||
    property === 'clip-path' ||
    !hasOnlySimpleBalancedParens(source, valueStart)
  ) {
    return false;
  }
  let hasParseError = false;
  let node: CssNode;
  try {
    node = parseCssTree(source, {
      context: 'declaration',
      positions: false,
      parseCustomProperty: true,
      onParseError: () => {
        hasParseError = true;
      },
    });
  } catch {
    return false;
  }
  if (
    hasParseError ||
    node.type !== 'Declaration' ||
    !node.property ||
    typeof node.important === 'string' ||
    typeof node.value !== 'object' ||
    node.value === null
  ) {
    return false;
  }
  const astProp = needsLowerCase(node.property) ? node.property.toLowerCase() : node.property;
  // Pass raw value slice so css-tree skips generate(node.value) re-serialization;
  // hasOnlySimpleBalancedParens already ruled out comments, quotes, escapes, `!`, `;`, and non-ASCII.
  if (astProp !== property || lexer.matchProperty(property, source.slice(valueStart)).error)
    return false;
  let invalid = false;
  if (isValueRestrictedProperty(property)) {
    validateValue(property, node.value, () => {
      invalid = true;
    });
  }
  return !invalid;
}

function tryFastPortableDeclaration(
  source: string,
  sourcePath: string,
  options: CssAuthoringOptions,
): UiAuthoringParse | undefined {
  if (
    !options.portableOnly ||
    options.context !== 'declaration' ||
    (options.browserExtensions !== undefined && options.browserExtensions.length > 0)
  ) {
    return undefined;
  }
  const colon = source.indexOf(':');
  if (colon <= 0) return undefined;
  const propEnd = trimAsciiEnd(source, 0, colon);
  const propStart = skipAsciiWs(source, 0, propEnd);
  if (propStart >= propEnd) return undefined;
  const valueStart = colon + 1;
  // Narrow zero-AST exact subset first (avoids slicing property name on fast hits).
  let matched = matchSimpleFastDeclaration(source, propStart, propEnd, valueStart);
  if (!matched) {
    const rawProp = source.slice(propStart, propEnd);
    if (!isSafePortableDeclarationName(rawProp)) return undefined;
    const property = needsLowerCase(rawProp) ? rawProp.toLowerCase() : rawProp;
    if (
      property.startsWith('--') ||
      !UI_AUTHORING_PROFILE.css.nativeProperties.includes(property) ||
      lexer.getProperty(property) === null
    ) {
      return undefined;
    }
    matched =
      !isValueRestrictedProperty(property) && isSimpleRawValue(source, valueStart, source.length)
        ? !lexer.matchProperty(property, source.slice(valueStart)).error
        : tryMatchBalancedDeclaration(source, property, valueStart);
  }
  return matched
    ? {
        sourcePath,
        source,
        category: 'native',
        diagnostics: EMPTY_DIAGNOSTICS,
        references: EMPTY_REFERENCES,
      }
    : undefined;
}

/** Parse once; grammar and the implementation profile are independent authorities. */
export function parseCssAuthoring(
  source: string,
  sourcePath: string,
  options: CssAuthoringOptions = {},
): UiAuthoringParse {
  // Keep the entry wrapper closure-free so V8 does not allocate a FunctionContext on fast hits.
  const fast = tryFastPortableDeclaration(source, sourcePath, options);
  return fast !== undefined ? fast : parseCssAuthoringFull(source, sourcePath, options);
}

function parseCssAuthoringFull(
  source: string,
  sourcePath: string,
  options: CssAuthoringOptions,
): UiAuthoringParse {
  const diagnostics: ImportDiagnostic[] = [];
  const references: UiAuthoringParse['references'][number][] = [];
  const browserCss = options.browserExtensions?.includes('css') ?? false;
  let category: UiAuthoringCategory = browserCss ? 'runtime-bound' : 'native';
  const profile = UI_AUTHORING_PROFILE.css;
  const report = (
    code: string,
    node: CssNode | undefined,
    actual: string,
    expected: string,
    hint: string,
    classification: UiAuthoringCategory = 'runtime-bound',
    severity: 'error' | 'warning' = 'error',
  ) => {
    if (severity === 'error') category = pickAuthoringCategory(category, classification);
    diagnostics.push({
      code,
      severity,
      sourcePath,
      sourceRange: sourceRange(
        source,
        node?.loc?.start.offset ?? 0,
        node?.loc?.end.offset ?? source.length,
      ),
      rule: code,
      expected,
      actual,
      hint,
    });
  };
  const syntaxError = (error: unknown) => {
    const offset =
      typeof error === 'object' &&
      error !== null &&
      'offset' in error &&
      typeof error.offset === 'number'
        ? error.offset
        : 0;
    report(
      'css-syntax-error',
      { type: 'Raw', loc: { start: { offset }, end: { offset: offset + 1 } } },
      error instanceof Error ? error.message : String(error),
      'valid CSS grammar',
      'Fix the CSS token at the reported range.',
    );
  };
  const atRules: string[] = [];
  const reportUnscopedVariable = (node: CssNode, actual: string) =>
    report(
      'unscoped-custom-property',
      node,
      actual,
      '--fx-{package}-* or --forgeax-*',
      'Namespace public custom properties with the package prefix.',
      'native',
      'warning',
    );
  const checkAtRule = (node: CssNode, name: string) => {
    if (!profile.nativeAtRules.includes(name) || (!options.portableOnly && name === 'import')) {
      report(
        'runtime-css-rule',
        node,
        `@${name}`,
        profile.nativeAtRules.map((value) => `@${value}`).join(', '),
        'Replace this at-rule with supported static CSS.',
      );
      return;
    }
    if ((name === 'import' && node.block) || (name !== 'import' && !node.block))
      report(
        'css-syntax-error',
        node,
        generate(node),
        name === 'import' ? 'an @import statement' : `an @${name} block`,
        'Use the required block or statement form for this at-rule.',
      );
    const result = lexer.matchAtrulePrelude(name, node.prelude ?? null);
    if (result.error)
      report(
        'css-invalid-prelude',
        node.prelude ?? node,
        generate(node),
        `valid @${name} grammar`,
        'Correct the at-rule condition or name.',
      );
  };
  const checkClosingDelimiter = (node: CssNode) => {
    if (
      !(node.type === 'Block' || node.type === 'Function' || node.type === 'Parentheses') ||
      !node.loc
    )
      return;
    const expected = node.type === 'Block' ? '}' : ')';
    if (source[node.loc.end.offset - 1] !== expected)
      report(
        'css-syntax-error',
        node,
        generate(node),
        `closing ${expected}`,
        `Close the CSS construct with ${expected}.`,
      );
  };
  const checkDeclarationValue = (
    property: string,
    value: CssNode,
    fontFace: boolean,
    vendor: boolean,
  ) => {
    const result = fontFace
      ? lexer.matchAtruleDescriptor('font-face', property, value)
      : lexer.matchProperty(property, value);
    // css-tree explicitly cannot match var()/env() before cascade. Their
    // tokens and known capability restrictions are still checked below.
    // Vendor declarations follow the receiving browser's fallback rules;
    // their grammar can differ from css-tree's published vendor data.
    if (result.error && !containsCascadeFunction(value) && !vendor)
      report(
        'css-invalid-value',
        value,
        generate(value),
        `valid ${property} value`,
        `Correct the value using the CSS grammar for ${property}.`,
      );
    if (!browserCss || fontFace)
      validateValue(property, value, (entry, reason) =>
        report(
          'unsupported-css-value',
          entry,
          generate(entry),
          `portable ${property} value`,
          reason,
        ),
      );
  };
  const checkDeclaration = (node: CssNode, declared: string, value: CssNode) => {
    if (typeof node.important === 'string')
      report(
        'css-invalid-priority',
        node,
        node.important,
        '!important or no priority',
        'Remove the invalid priority or use !important.',
      );
    const property = declared.toLowerCase();
    const fontFace = atRules.at(-1) === 'font-face';
    const custom = property.startsWith('--');
    const native = fontFace
      ? profile.fontFaceDescriptors.includes(property)
      : profile.nativeProperties.includes(property);
    const browserExtension =
      !fontFace && (browserCss || options.browserExtensions?.some((entry) => entry === property));
    const vendor = browserCss && !fontFace && /^-[a-z]+-/.test(property);
    const known = fontFace || lexer.getProperty(property) !== null;
    if (browserExtension) category = 'runtime-bound';
    if (!custom && ((!native && !browserExtension) || (!known && !vendor))) {
      report(
        known ? 'unsupported-css-property' : 'unknown-css-property',
        node,
        property,
        fontFace
          ? 'a supported @font-face descriptor'
          : 'a portable CSS property in UI_AUTHORING_PROFILE',
        'Run forgeax project check --detail --json and read value.uiAuthoringProfile.css.nativeProperties. For browser-only UI, declare browserExtensions: ["css"] on the UiAsset; otherwise use a supported portable property.',
      );
    } else if (!custom) {
      checkDeclarationValue(property, value, fontFace, vendor);
    }
    if (custom && !options.portableOnly && !isScopedVariable(property))
      reportUnscopedVariable(node, declared);
  };
  const checkUrl = (node: CssNode, url: string) => {
    const range = sourceRange(
      source,
      node.loc?.start.offset ?? 0,
      node.loc?.end.offset ?? source.length,
    );
    references.push({ value: url, range });
    const urlClass = authoringUrlCategory(url);
    if (!options.portableOnly && urlClass !== 'native')
      report(
        urlClass === 'runtime-bound' ? 'runtime-url' : 'root-absolute-url',
        node,
        url,
        'a package-relative companion URL',
        'Use a companion within the UI author directory.',
        urlClass,
      );
  };
  const checkPseudoSelector = (node: CssNode, name: string) => {
    const supported =
      node.type === 'PseudoClassSelector' ? profile.pseudoClasses : profile.pseudoElements;
    // Keyframe selectors use a different grammar and contain no pseudos.
    if (!browserCss && !supported.includes(name))
      report(
        'unsupported-css-selector',
        node,
        generate(node),
        'a portable pseudo selector',
        'Use a selector listed in UI_AUTHORING_PROFILE.css.',
      );
  };
  const checkMediaFeature = (node: CssNode, name: string) => {
    const feature =
      node.type === 'Feature'
        ? name.replace(/^(min|max)-/, '')
        : [node.left, node.middle, node.right].find((entry) => entry?.type === 'Identifier')?.name;
    if (!browserCss && feature && !profile.mediaFeatures.includes(feature))
      report(
        'unsupported-css-media-feature',
        node,
        feature,
        'a host-backed media feature in UI_AUTHORING_PROFILE',
        'Use viewport dimensions, resolution or prefers-reduced-motion; other host preferences have no portable input yet.',
      );
  };
  const checkVarArgument = (node: CssNode) => {
    const variable = node.children?.first;
    if (variable?.type !== 'Identifier' || !variable.name?.startsWith('--'))
      report(
        'css-invalid-value',
        node,
        generate(node),
        'var(--custom-property[, fallback])',
        'Pass a custom property name beginning with --.',
      );
  };
  /** UiAsset companion/scoping policy; portable-only parses skip it. */
  const checkAssetScoping = (node: CssNode, name: string) => {
    if (
      (node.type === 'TypeSelector' && ['html', 'body'].includes(name)) ||
      (node.type === 'PseudoClassSelector' && name === 'root')
    )
      report(
        'global-selector',
        node,
        generate(node),
        'a selector scoped to the UI asset',
        'Use :host, a UI class or data-ui-part.',
        'normalizable',
      );
    if (node.type === 'ClassSelector' && /^(?:css|sc|styled)-[a-z\d_-]+$/i.test(name))
      report(
        'generated-class',
        node,
        node.name ?? '',
        'a stable authored class',
        'Replace generated class names with stable authoring selectors.',
        'normalizable',
      );
    if (node.type === 'Function' && name === 'var') {
      const variable = node.children?.first;
      if (variable?.name && !isScopedVariable(variable.name))
        reportUnscopedVariable(variable, variable.name);
    }
  };
  try {
    const parseErrors: unknown[] = [];
    let tree = parseCssTree(source, {
      context: options.context ?? 'stylesheet',
      positions: true,
      parseCustomProperty: true,
      onParseError: (error) => parseErrors.push(error),
      onComment: (value, loc) => {
        if (!options.portableOnly && /styled-components|emotion|css-in-js/i.test(value))
          report(
            'runtime-css-in-js',
            { type: 'Comment', loc },
            value,
            'static authored CSS',
            'Emit static CSS before importing the UI.',
          );
      },
    });
    // The historical public helper accepts a bare declaration list too. Select
    // that grammar only when the stylesheet parser produced no rules at all.
    if (
      !options.context &&
      tree.children &&
      !tree.children.isEmpty &&
      !tree.children.some((node) => node.type !== 'Raw')
    ) {
      parseErrors.length = 0;
      tree = parseCssTree(source, {
        context: 'declarationList',
        positions: true,
        parseCustomProperty: true,
        onParseError: (error) => parseErrors.push(error),
      });
    }
    parseErrors.forEach(syntaxError);
    walk(tree, {
      enter(node) {
        const name = typeof node.name === 'string' ? node.name.toLowerCase() : '';
        if (node.type === 'Atrule') {
          atRules.push(name);
          checkAtRule(node, name);
        }
        checkClosingDelimiter(node);
        if (node.type === 'Declaration' && node.property && typeof node.value === 'object')
          checkDeclaration(node, node.property, node.value);
        if (node.type === 'Url' && typeof node.value === 'string' && !node.value.startsWith('#'))
          checkUrl(node, node.value);
        if (node.type === 'PseudoClassSelector' || node.type === 'PseudoElementSelector')
          checkPseudoSelector(node, name);
        if (node.kind === 'media' && (node.type === 'Feature' || node.type === 'FeatureRange'))
          checkMediaFeature(node, name);
        if (node.type === 'Function' && name === 'var') checkVarArgument(node);
        if (!options.portableOnly) checkAssetScoping(node, name);
      },
      leave(node) {
        if (node.type === 'Atrule') atRules.pop();
      },
    });
  } catch (error) {
    syntaxError(error);
  }
  return { sourcePath, source, category, diagnostics, references };
}

function collectNonOperators(children: CssNode['children']): CssNode[] {
  const out: CssNode[] = [];
  if (children) {
    children.forEach((child) => {
      if (child.type !== 'Operator') out.push(child);
    });
  }
  return out;
}

function listChildren(children: CssNode['children']): CssNode[] {
  const out: CssNode[] = [];
  if (children) {
    children.forEach((child) => {
      out.push(child);
    });
  }
  return out;
}

function isNonPlanarTransform(name: string, children: CssNode['children']): boolean {
  if (name === 'perspective') return true;
  switch (name) {
    case 'translate3d':
      return !constant(collectNonOperators(children)[2], 0);
    case 'scale3d':
      return !constant(collectNonOperators(children)[2], 1);
    case 'rotate3d': {
      const coordinates = collectNonOperators(children);
      return !(constant(coordinates[0], 0) && constant(coordinates[1], 0));
    }
    case 'translatez':
    case 'rotatex':
    case 'rotatey':
      return !constant(collectNonOperators(children)[0], 0);
    case 'scalez':
      return !constant(collectNonOperators(children)[0], 1);
    case 'matrix3d': {
      const coordinates = collectNonOperators(children);
      return (
        ![2, 3, 6, 7, 8, 9, 11, 14].every((index) => constant(coordinates[index], 0)) ||
        ![10, 15].every((index) => constant(coordinates[index], 1))
      );
    }
    default:
      return false;
  }
}

function validateValue(
  property: string,
  value: CssNode,
  reject: (node: CssNode, hint: string) => void,
): void {
  if (!isValueRestrictedProperty(property)) return;
  const keywords = Object.hasOwn(UI_AUTHORING_PROFILE.css.unsupportedKeywords, property)
    ? (UI_AUTHORING_PROFILE.css.unsupportedKeywords[property] ?? [])
    : [];
  walk(value, (node) => {
    const name = typeof node.name === 'string' ? node.name.toLowerCase() : '';
    if (node.type === 'Identifier' && keywords.includes(name))
      reject(node, `Replace ${name}; its native layout or paint implementation is incomplete.`);
    if (property === 'clip-path' && node.type === 'Url')
      reject(
        node,
        'Use an inline circle(), ellipse(), polygon(), inset() without round, or path(); URL clipping is not implemented.',
      );
    if (property === 'src' && node.type === 'Function' && name === 'local')
      reject(node, 'Publish font bytes with url(); native UI does not discover machine fonts.');
    if (
      property === 'content' &&
      (node.type === 'Function' || node.type === 'Url') &&
      !['var', 'env'].includes(name)
    )
      reject(
        node,
        'Use literal generated text; counters, attribute substitution and generated images are not implemented.',
      );
    if (
      property === 'transform' &&
      node.type === 'Function' &&
      isNonPlanarTransform(name, node.children)
    ) {
      reject(
        node,
        'Use a planar transform; native painting does not project 3D transforms. Express variable transforms with two-dimensional functions.',
      );
    }
    if (
      (property === 'translate' || property === 'scale' || property === 'transform-origin') &&
      node === value &&
      node.children
    ) {
      const coordinates = listChildren(node.children);
      if (coordinates.length > 2 && !constant(coordinates[2], property === 'scale' ? 1 : 0))
        reject(node, 'Use planar coordinates (z = 0 for position, z = 1 for scale).');
    }
    if (property === 'rotate' && node === value && node.children) {
      const coordinates = listChildren(node.children);
      if (
        coordinates.length > 1 &&
        coordinates[0]?.name !== 'z' &&
        !(constant(coordinates[0], 0) && constant(coordinates[1], 0))
      )
        reject(node, 'Use one rotation angle or the z axis.');
    }
  });
  if (property === 'filter') {
    let fnCount = 0;
    value.children?.forEach((node) => {
      if (node.type === 'Function') fnCount++;
    });
    if (fnCount > 1)
      reject(
        value,
        'Use at most one filter function; the current CPU painter supports one filter node.',
      );
    walk(value, (node) => {
      if (node.type === 'Url')
        reject(node, 'Use a built-in filter; SVG URL filters are not implemented.');
      // Drop-shadow without an explicit color currently resolves currentColor to black.
      if (node.type === 'Function' && node.name?.toLowerCase() === 'drop-shadow') {
        const explicitColor = node.children?.some(
          (child) =>
            child.type === 'Hash' ||
            (child.type === 'Identifier' && child.name?.toLowerCase() !== 'currentcolor') ||
            (child.type === 'Function' &&
              !['var', 'env', 'calc', 'min', 'max', 'clamp'].includes(
                child.name?.toLowerCase() ?? '',
              )),
        );
        if (!explicitColor)
          reject(
            node,
            'Give drop-shadow an explicit color; native currentColor resolution is incomplete.',
          );
      }
    });
  }
}

function constant(node: CssNode | undefined, expected: number): boolean {
  return (
    (node?.type === 'Number' || node?.type === 'Dimension') &&
    typeof node.value === 'string' &&
    Number(node.value) === expected
  );
}

function isScopedVariable(name: string): boolean {
  const profile = UI_AUTHORING_PROFILE.css;
  return (
    name.startsWith(profile.packageVariablePrefix) || name.startsWith(profile.engineVariablePrefix)
  );
}

/** css-tree cannot match var()/env() before cascade. */
function containsCascadeFunction(value: CssNode): boolean {
  let deferred = false;
  walk(value, (entry) => {
    if (entry.type === 'Function' && ['var', 'env'].includes(entry.name?.toLowerCase() ?? ''))
      deferred = true;
  });
  return deferred;
}
