export interface WgslToken {
  readonly kind: 'identifier' | 'symbol';
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function lineEnd(source: string, index: number): number {
  while (index < source.length && source[index] !== '\n') index++;
  return index;
}

function blockCommentEnd(source: string, index: number) {
  let depth = 1;
  let newline = false;
  while (index < source.length && depth > 0) {
    if (source[index] === '/' && source[index + 1] === '*') {
      depth++;
      index += 2;
    } else if (source[index] === '*' && source[index + 1] === '/') {
      depth--;
      index += 2;
    } else {
      newline ||= source[index] === '\n';
      index++;
    }
  }
  return { end: index, newline };
}

function quotedEnd(source: string, index: number, quote: string): number {
  while (index < source.length) {
    if (source[index] === '\\') {
      index += 2;
      continue;
    }
    const closed = source[index] === quote;
    index++;
    if (closed) break;
  }
  return index;
}

function isAsciiIdentStart(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isAsciiIdentContinue(code: number): boolean {
  return isAsciiIdentStart(code) || (code >= 48 && code <= 57);
}

function isWhitespaceCode(source: string, index: number, code: number): boolean {
  return (
    code === 32 ||
    code === 9 ||
    code === 13 ||
    code === 11 ||
    code === 12 ||
    (code > 127 && /\s/.test(source[index] ?? ''))
  );
}

function tokenEquals(source: string, start: number, end: number, expected: string): boolean {
  if (end - start !== expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (source.charCodeAt(start + i) !== expected.charCodeAt(i)) return false;
  }
  return true;
}

/**
 * Scan WGSL code tokens in order without allocating token objects or slicing
 * non-matching spans. Callback returns true to stop scanning early.
 */
function scanWgslTokens(
  source: string,
  visit: (isIdentifier: boolean, start: number, end: number) => boolean,
): void {
  const length = source.length;
  let index = 0;
  let lineStart = true;
  while (index < length) {
    const code = source.charCodeAt(index);
    if (code === 10) {
      index++;
      lineStart = true;
    } else if (isWhitespaceCode(source, index, code)) {
      index++;
    } else if (lineStart && code === 35) {
      index = lineEnd(source, index);
      lineStart = false;
    } else if (code === 47 && source.charCodeAt(index + 1) === 47) {
      index = lineEnd(source, index + 2);
    } else if (code === 47 && source.charCodeAt(index + 1) === 42) {
      const comment = blockCommentEnd(source, index + 2);
      index = comment.end;
      lineStart ||= comment.newline;
    } else if (code === 34 || code === 39) {
      index = quotedEnd(source, index + 1, code === 34 ? '"' : "'");
      lineStart = false;
    } else if (isAsciiIdentStart(code)) {
      let end = index + 1;
      while (end < length && isAsciiIdentContinue(source.charCodeAt(end))) end++;
      if (visit(true, index, end)) return;
      index = end;
      lineStart = false;
    } else {
      if (visit(false, index, index + 1)) return;
      index++;
      lineStart = false;
    }
  }
}

/** Bind WGSL identifiers without interpreting comments, quoted imports or directives as code. */
export function tokenizeWgsl(source: string): readonly WgslToken[] {
  const tokens: WgslToken[] = [];
  scanWgslTokens(source, (isIdentifier, start, end) => {
    tokens.push({
      kind: isIdentifier ? 'identifier' : 'symbol',
      text: source.slice(start, end),
      start,
      end,
    });
    return false;
  });
  return tokens;
}

function isAsciiIdentifier(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(value);
}

/** Naga-emitted WGSL has no comments, preprocessor directives, or string literals. */
function hasNoWgslLexicalTraps(source: string): boolean {
  return (
    !source.includes('//') &&
    !source.includes('/*') &&
    !source.includes('#') &&
    !source.includes('"') &&
    !source.includes("'")
  );
}

function findPlainWgslStructBody(source: string, structName: string): string | undefined {
  const match = new RegExp(`\\bstruct\\s+${structName}\\s*\\{`).exec(source);
  if (match === null) return undefined;
  const openEnd = match.index + match[0].length;
  let depth = 1;
  for (let index = openEnd; index < source.length; index++) {
    const ch = source.charCodeAt(index);
    if (ch === 123) depth++;
    else if (ch === 125) {
      depth--;
      if (depth === 0) return source.slice(openEnd, index);
    }
  }
  return undefined;
}

/** Locate the opening `(` of `@vertex fn <entry>(` without allocating a token array. */
export function findWgslVertexEntryOpenParen(source: string, entry: string): number {
  if (!source.includes(entry)) return -1;
  if (isAsciiIdentifier(entry) && hasNoWgslLexicalTraps(source)) {
    const match = new RegExp(`@\\s*vertex\\s+fn\\s+${entry}\\s*\\(`).exec(source);
    return match === null ? -1 : match.index + match[0].length - 1;
  }
  let state = 0;
  let found = -1;
  scanWgslTokens(source, (isIdentifier, start, end) => {
    if (!isIdentifier && end - start === 1 && source.charCodeAt(start) === 64) {
      state = 1;
      return false;
    }
    if (state === 1 && isIdentifier && tokenEquals(source, start, end, 'vertex')) {
      state = 2;
      return false;
    }
    if (state === 2 && isIdentifier && tokenEquals(source, start, end, 'fn')) {
      state = 3;
      return false;
    }
    if (state === 3 && isIdentifier && tokenEquals(source, start, end, entry)) {
      state = 4;
      return false;
    }
    if (state === 4 && !isIdentifier && end - start === 1 && source.charCodeAt(start) === 40) {
      found = start;
      return true;
    }
    state = 0;
    return false;
  });
  return found;
}

/** Extract the body inside `struct <structName> { ... }` without allocating a token array. */
export function findWgslStructBody(source: string, structName: string): string | undefined {
  if (!source.includes(structName)) return undefined;
  if (isAsciiIdentifier(structName) && hasNoWgslLexicalTraps(source)) {
    return findPlainWgslStructBody(source, structName);
  }
  let state = 0;
  let depth = 0;
  let openEnd = -1;
  let body: string | undefined;
  scanWgslTokens(source, (isIdentifier, start, end) => {
    if (depth > 0) {
      if (!isIdentifier && end - start === 1) {
        const ch = source.charCodeAt(start);
        if (ch === 123) depth++;
        else if (ch === 125) {
          depth--;
          if (depth === 0) {
            body = source.slice(openEnd, start);
            return true;
          }
        }
      }
      return false;
    }
    if (state === 1 && isIdentifier && tokenEquals(source, start, end, structName)) {
      state = 2;
      return false;
    }
    if (state === 2 && !isIdentifier && end - start === 1 && source.charCodeAt(start) === 123) {
      openEnd = end;
      depth = 1;
      state = 0;
      return false;
    }
    state = isIdentifier && tokenEquals(source, start, end, 'struct') ? 1 : 0;
    return false;
  });
  return body;
}
