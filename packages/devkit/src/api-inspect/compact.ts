export const BATCH_OMISSION_HINT = 'Pass --expand or query one symbol for full JSDoc/related types';

export function stripJsDocComments(decl: string): string {
  // Remove /** ... */ JSDoc blocks (preserving single-line // comments and code lines)
  // to keep default `forgeax api` declarations compact for LLM token budgets; `--docs` keeps them.
  return decl
    .replace(/^[ \t]*\/\*\*[\s\S]*?\*\/[ \t]*\r?\n?/gm, '')
    .replace(/\/\*\*[\s\S]*?\*\//g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const CLASS_DECL_START_RE =
  /^(?:(?:\/\*\*[\s\S]*?\*\/\s*)|(?:\/\*[\s\S]*?\*\/\s*)|(?:\/\/[^\n]*\n\s*))*(?:export\s+)?(?:declare\s+)?(?:abstract\s+)?class\s+[A-Za-z_$][A-Za-z0-9_$]*/;

const NON_PUBLIC_MEMBER_RE =
  /^(?:(?:static|readonly|abstract|override|declare|async)\s+)*(?:private|protected)\b|^#[A-Za-z_$]/;

function findClassBodyOpenBrace(text: string, fromIndex: number): number {
  const depth: DelimiterDepth = { brace: 0, paren: 0, bracket: 0, angle: 0 };
  let quote: '"' | "'" | '`' | undefined;
  for (let i = fromIndex; i < text.length; i++) {
    const ch = text[i];
    if (quote !== undefined) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    const commentEnd = skipCommentAt(text, i);
    if (commentEnd !== undefined) {
      if (commentEnd < 0) return -1;
      i = commentEnd;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{' && isTopLevelDepth(depth)) return i;
    updateDelimiterDepth(depth, text, i);
  }
  return -1;
}

function splitClassBodyMembers(body: string): readonly string[] {
  const entries: string[] = [];
  let start = 0;
  const depth: DelimiterDepth = { brace: 0, paren: 0, bracket: 0, angle: 0 };
  let quote: '"' | "'" | '`' | undefined;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote !== undefined) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = undefined;
      continue;
    }
    const commentEnd = skipCommentAt(body, i);
    if (commentEnd !== undefined) {
      if (commentEnd < 0) break;
      i = commentEnd;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === ';' && isTopLevelDepth(depth)) {
      const chunk = body.slice(start, i + 1);
      if (chunk.trim().length > 0) entries.push(chunk);
      start = i + 1;
      continue;
    }
    updateDelimiterDepth(depth, body, i);
  }
  const tail = body.slice(start);
  if (tail.trim().length > 0) entries.push(tail);
  return entries;
}

function isNonPublicClassMemberChunk(chunk: string): boolean {
  const withoutLeadingComments = chunk
    .replace(/^(?:\s+|\/\*[\s\S]*?\*\/|\/\/[^\n]*(?:\n|$))+/, '')
    .trimStart();
  return NON_PUBLIC_MEMBER_RE.test(withoutLeadingComments);
}

/**
 * Strips `private`, `protected`, and `#private` member declarations from a
 * TypeScript `class` declaration so default `forgeax api` queries expose only
 * the public API surface (use `--expand` to retain non-public members).
 */
export function stripNonPublicClassMembers(decl: string): string {
  const trimmed = decl.trim();
  const headerMatch = trimmed.match(CLASS_DECL_START_RE);
  if (!headerMatch) return decl;
  const openBrace = findClassBodyOpenBrace(trimmed, headerMatch[0].length);
  if (openBrace < 0) return decl;
  const closeBrace = findMatchingBrace(trimmed, openBrace);
  if (closeBrace < 0) return decl;

  const header = trimmed.slice(0, openBrace + 1);
  const body = trimmed.slice(openBrace + 1, closeBrace);
  const suffix = trimmed.slice(closeBrace);
  const members = splitClassBodyMembers(body);
  const kept: string[] = [];
  let strippedAny = false;
  for (const member of members) {
    if (isNonPublicClassMemberChunk(member)) {
      strippedAny = true;
      continue;
    }
    kept.push(member.replace(/^\r?\n/, ''));
  }
  if (!strippedAny) return decl;
  const joined = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
  return joined.length === 0 ? `${header}${suffix}` : `${header}\n${joined}\n${suffix}`;
}

export function extractJsDocSummary(jsDoc: string, maxChars = 140): string | undefined {
  const inner = jsDoc.replace(/^\/\*\*/, '').replace(/\*\/$/, '');
  const lines = inner.split(/\r?\n/).map((line) => line.replace(/^\s*\*\s?/, '').trim());
  const paragraph: string[] = [];
  for (const line of lines) {
    if (line.length === 0) {
      if (paragraph.length > 0) break;
      continue;
    }
    if (line.startsWith('@')) break;
    paragraph.push(line);
  }
  const joined = paragraph.join(' ').replace(/\s+/g, ' ').trim();
  if (joined.length === 0) return undefined;
  const sentenceMatch = joined.match(/^(.+?[.!?])(?:\s|$)/);
  const candidate = sentenceMatch?.[1] && sentenceMatch[1].length >= 12 ? sentenceMatch[1] : joined;
  if (candidate.length <= maxChars) return candidate;
  return `${candidate.slice(0, maxChars - 3).trimEnd()}...`;
}

export function condenseMultiLineJsDoc(decl: string, maxChars = 140): string {
  return decl.replace(/([ \t]*)\/\*\*[\s\S]*?\*\//g, (block, indent: string) => {
    if (!block.includes('\n') && block.length <= maxChars + 10) return block;
    const summary = extractJsDocSummary(block.trim(), maxChars);
    return summary ? `${indent}/** ${summary} */` : '';
  });
}

export function formatInlineDefault(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (!Number.isFinite(value)) return value > 0 ? 'Infinity' : '-Infinity';
    return String(Math.round(value * 1e6) / 1e6);
  }
  if (typeof value === 'boolean' || value === null) return String(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const arr = Array.from(value as unknown as ArrayLike<number>);
    if (arr.length <= 8) {
      return `[${arr.map((n) => (Number.isFinite(n) ? String(Math.round(n * 1e6) / 1e6) : String(n))).join(', ')}]`;
    }
    return `[${arr.length} items]`;
  }
  if (
    Array.isArray(value) &&
    value.length <= 8 &&
    value.every((v) => typeof v !== 'object' || v === null)
  ) {
    return `[${value.map((v) => formatInlineDefault(v) ?? 'undefined').join(', ')}]`;
  }
  return undefined;
}

function findMatchingBrace(text: string, openIndex: number): number {
  let depth = 0;
  let quote: '"' | "'" | '`' | undefined;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i];
    if (quote !== undefined) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const endComment = text.indexOf('*/', i + 2);
      if (endComment < 0) return -1;
      i = endComment + 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i + 2);
      if (nl < 0) return -1;
      i = nl;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

interface DelimiterDepth {
  brace: number;
  paren: number;
  bracket: number;
  angle: number;
}

function skipCommentAt(body: string, index: number): number | undefined {
  if (body[index] !== '/') return undefined;
  if (body[index + 1] === '*') {
    const end = body.indexOf('*/', index + 2);
    return end < 0 ? -1 : end + 1;
  }
  if (body[index + 1] === '/') {
    const nl = body.indexOf('\n', index + 2);
    return nl < 0 ? -1 : nl;
  }
  return undefined;
}

function updateDelimiterDepth(depth: DelimiterDepth, body: string, index: number): boolean {
  const ch = body[index];
  if (ch === '{') depth.brace++;
  else if (ch === '}') depth.brace--;
  else if (ch === '(') depth.paren++;
  else if (ch === ')') depth.paren--;
  else if (ch === '[') depth.bracket++;
  else if (ch === ']') depth.bracket--;
  else if (ch === '<') depth.angle++;
  else if (ch === '>' && body[index - 1] !== '=') depth.angle = Math.max(0, depth.angle - 1);
  else return false;
  return true;
}

function isTopLevelDepth(depth: DelimiterDepth): boolean {
  return depth.brace === 0 && depth.paren === 0 && depth.bracket === 0 && depth.angle === 0;
}

function consumeTrailingInlineDefault(body: string, end: number): number {
  const inlineDefaultMatch = body.slice(end).match(/^[ \t]*\/\/[ \t]*=[^\n]*/);
  return inlineDefaultMatch ? end + inlineDefaultMatch[0].length : end;
}

function splitTopLevelProperties(body: string): readonly string[] {
  const entries: string[] = [];
  let start = 0;
  const depth: DelimiterDepth = { brace: 0, paren: 0, bracket: 0, angle: 0 };
  let quote: '"' | "'" | '`' | undefined;

  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote !== undefined) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = undefined;
      }
      continue;
    }
    const commentEnd = skipCommentAt(body, i);
    if (commentEnd !== undefined) {
      if (commentEnd < 0) break;
      i = commentEnd;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      continue;
    }
    if (updateDelimiterDepth(depth, body, i)) continue;
    if ((ch === ';' || ch === ',') && isTopLevelDepth(depth)) {
      // Preserve a trailing `// = ...` default annotation on the same line.
      const end = consumeTrailingInlineDefault(body, i + 1);
      i = end - 1;
      const chunk = body.slice(start, end).trim();
      if (chunk.length > 0) entries.push(chunk);
      start = end;
    }
  }
  const tail = body.slice(start).trim();
  if (tail.length > 0) entries.push(tail);
  return entries;
}

function unwrapQuotedType(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed.replace(/\s+/g, ' ');
}

function normalizeAstDefault(raw: string): string {
  return raw
    .trim()
    .replace(/^readonly\s+/, '')
    .replace(/\s+as\s+const$/, '')
    .replace(/\s+/g, ' ')
    .replace(/\[\s+/g, '[')
    .replace(/\s+\]/g, ']')
    .replace(/\s*,\s*/g, ', ');
}

function parseNestedFieldDescriptor(
  valueExpr: string,
): { readonly type: string; readonly defaultExpr?: string } | undefined {
  const trimmed = valueExpr.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  const inner = trimmed.slice(1, -1);
  const subProps = splitTopLevelProperties(inner);
  let extractedType: string | undefined;
  let extractedDefault: string | undefined;
  for (const prop of subProps) {
    const clean = stripJsDocComments(prop)
      .replace(/[;,]\s*$/, '')
      .trim();
    const match = clean.match(/^(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)\??\s*:\s*([\s\S]+)$/);
    if (!match) continue;
    const key = match[1];
    const val = match[2]?.trim();
    if (!val) continue;
    if (key === 'type') extractedType = unwrapQuotedType(val);
    else if (key === 'default') extractedDefault = normalizeAstDefault(val);
  }
  if (!extractedType) return undefined;
  return extractedDefault !== undefined
    ? { type: extractedType, defaultExpr: extractedDefault }
    : { type: extractedType };
}

interface ParsedComponentField {
  readonly name: string;
  readonly optional: boolean;
  readonly type: string;
  readonly defaultExpr?: string;
  readonly docSummary?: string;
}

function parseComponentField(
  entry: string,
  runtimeFields: Readonly<Record<string, { readonly default?: unknown }>> | undefined,
  includeDocs: boolean,
): ParsedComponentField | undefined {
  let working = entry.trim();
  let docSummary: string | undefined;
  const leadingDocMatch = working.match(/^\/\*\*[\s\S]*?\*\//);
  if (leadingDocMatch) {
    if (includeDocs) docSummary = extractJsDocSummary(leadingDocMatch[0], 96);
    working = working.slice(leadingDocMatch[0].length).trim();
  }
  working = stripJsDocComments(working);
  let commentDefault: string | undefined;
  const trailingDefault = working.match(/\/\/[ \t]*=[ \t]*([^\n]+)$/);
  if (trailingDefault?.[1]) {
    commentDefault = trailingDefault[1].trim();
    working = working.slice(0, trailingDefault.index).trim();
  }
  working = working.replace(/[;,]\s*$/, '').trim();
  const propMatch = working.match(
    /^(?:readonly\s+)?([A-Za-z_$][A-Za-z0-9_$]*)(\?)?\s*:\s*([\s\S]+)$/,
  );
  if (!propMatch?.[1] || !propMatch[3]) return undefined;
  const name = propMatch[1];
  const optional = propMatch[2] === '?';
  const rawValue = propMatch[3].trim();

  const nested = parseNestedFieldDescriptor(rawValue);
  const type = nested ? nested.type : unwrapQuotedType(rawValue);
  const runtimeSpec = runtimeFields?.[name];
  const runtimeDefault =
    runtimeSpec && typeof runtimeSpec === 'object' && 'default' in runtimeSpec
      ? formatInlineDefault(runtimeSpec.default)
      : undefined;
  const defaultExpr = runtimeDefault ?? nested?.defaultExpr ?? commentDefault;

  return {
    name,
    optional,
    type,
    ...(defaultExpr !== undefined ? { defaultExpr } : {}),
    ...(docSummary !== undefined ? { docSummary } : {}),
  };
}

const COMPONENT_HEADER_RE =
  /^((?:\/\*\*[\s\S]*?\*\/\s*)*)(?:export\s+)?(?:declare\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*(?:import\([^)]+\)\.)?Component<["']([^"']+)["']\s*,\s*\{/;

export function isCompactComponentDeclaration(decl: string): boolean {
  return /^(?:\/\*\*[^\n]*\*\/\n)?Component\s+[A-Za-z_$][A-Za-z0-9_$]*\s*\{/.test(decl.trim());
}

/**
 * Formats an ECS `Component<"Name", { ... }>` TypeScript declaration into a
 * compact flat field block:
 *   `Component DirectionalLight {\n  direction: vec3 = [0, -1, 0];\n  ...\n}`
 * Preserves every field name, exact type, inline default, and a concise
 * single-line summary when `includeDocs` is true.
 */
export function formatCompactComponentDeclaration(
  decl: string,
  runtimeFields?: Readonly<Record<string, { readonly default?: unknown }>>,
  includeDocs = false,
): string {
  const trimmed = decl.trim();
  const headerMatch = trimmed.match(COMPONENT_HEADER_RE);
  if (!headerMatch) return decl;
  const leadingDocs = headerMatch[1]?.trim() ?? '';
  const symbolName = headerMatch[2] ?? headerMatch[3] ?? '';
  const openBraceIndex = headerMatch[0].length - 1;
  const closeBraceIndex = findMatchingBrace(trimmed, openBraceIndex);
  if (closeBraceIndex < 0) return decl;
  const suffix = trimmed.slice(closeBraceIndex + 1).trim();
  if (!/^>\s*;?$/.test(suffix)) return decl;

  const body = trimmed.slice(openBraceIndex + 1, closeBraceIndex).trim();
  const headerSummary =
    includeDocs && leadingDocs.length > 0 ? extractJsDocSummary(leadingDocs, 150) : undefined;
  const docPrefix = headerSummary ? `/** ${headerSummary} */\n` : '';
  if (body.length === 0) {
    return `${docPrefix}Component ${symbolName} {}`;
  }

  const rawEntries = splitTopLevelProperties(body);
  const fields: ParsedComponentField[] = [];
  for (const entry of rawEntries) {
    const parsed = parseComponentField(entry, runtimeFields, includeDocs);
    if (!parsed) return decl;
    fields.push(parsed);
  }
  if (fields.length === 0) {
    return `${docPrefix}Component ${symbolName} {}`;
  }
  const lines = fields.map((f) => {
    const opt = f.optional ? '?' : '';
    const def = f.defaultExpr !== undefined ? ` = ${f.defaultExpr}` : '';
    const doc = includeDocs && f.docSummary ? ` // ${f.docSummary}` : '';
    return `  ${f.name}${opt}: ${f.type}${def};${doc}`;
  });
  return `${docPrefix}Component ${symbolName} {\n${lines.join('\n')}\n}`;
}

export function stripComponentFieldDocs(decl: string): string {
  if (!isCompactComponentDeclaration(decl)) return decl;
  return decl.replace(/;[ \t]*\/\/(?!\s*=)[^\n]*$/gm, ';');
}

/**
 * Packs multi-line `Component Name { ... }` fields onto wrapped lines without
 * dropping any field name, type, or inline default.
 */
export function packComponentDeclarationLines(decl: string, maxLineChars = 110): string {
  const trimmed = decl.trim();
  const match = trimmed.match(
    /^((?:\/\*\*[^\n]*\*\/\n)?Component\s+[A-Za-z_$][A-Za-z0-9_$]*\s*\{)\n([\s\S]*?)\n\}$/,
  );
  if (!match?.[1] || !match[2]) return decl;
  const header = match[1];
  const fields = match[2]
    .split('\n')
    .map((line) => line.replace(/;[ \t]*\/\/(?!\s*=)[^\n]*$/, ';').trim())
    .filter((line) => line.length > 0);
  if (fields.length <= 1) return decl;
  if (maxLineChars <= 0) {
    return `${header} ${fields.join(' ')} }`;
  }
  const packed: string[] = [];
  let current = '';
  for (const field of fields) {
    if (current.length === 0) {
      current = `  ${field}`;
    } else if (current.length + 1 + field.length <= maxLineChars) {
      current = `${current} ${field}`;
    } else {
      packed.push(current);
      current = `  ${field}`;
    }
  }
  if (current.length > 0) packed.push(current);
  return `${header}\n${packed.join('\n')}\n}`;
}

/**
 * Packs flat property lines inside `interface` / `type` object blocks without
 * dropping any property name, type, or default. Used only as a last resort on
 * huge multi-symbol batches that exceed the <= 8.8 KB concise budget even after
 * omitting related types and JSDoc.
 */
export function packDeclarationWhitespace(decl: string, maxLineChars = 110): string {
  const headerLines: string[] = [];
  let body = decl;
  while (body.startsWith('// ')) {
    const nl = body.indexOf('\n');
    if (nl < 0) break;
    headerLines.push(body.slice(0, nl));
    body = body.slice(nl + 1);
  }
  const prefix = headerLines.length > 0 ? `${headerLines.join('\n')}\n` : '';
  if (isCompactComponentDeclaration(body)) {
    return `${prefix}${packComponentDeclarationLines(body, maxLineChars)}`;
  }
  if (maxLineChars <= 0 && !body.includes('//')) {
    const packed = body
      .replace(/\s*\n\s*/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .replace(/\{\s+/g, '{ ')
      .replace(/\s+\}/g, ' }')
      .trim();
    return `${prefix}${packed}`;
  }
  const lines = body
    .split('\n')
    .map((line) => line.replace(/^[ \t]{4}/, '  ').trimEnd())
    .filter((line) => line.trim().length > 0);
  const out: string[] = [];
  let buf = '';
  const flush = () => {
    if (buf.length > 0) {
      out.push(buf);
      buf = '';
    }
  };
  for (const line of lines) {
    const trimmed = line.trim();
    const isSimpleProp =
      /^(?:readonly\s+)?[A-Za-z_$][A-Za-z0-9_$]*\??:\s*[^{}\n]+;$/.test(trimmed) &&
      !trimmed.includes('//');
    if (!isSimpleProp) {
      flush();
      out.push(line);
      continue;
    }
    if (buf.length === 0) {
      buf = `  ${trimmed}`;
    } else if (maxLineChars <= 0 || buf.length + 1 + trimmed.length <= maxLineChars) {
      buf = `${buf} ${trimmed}`;
    } else {
      out.push(buf);
      buf = `  ${trimmed}`;
    }
  }
  flush();
  return `${prefix}${out.join('\n')}`;
}

/**
 * Removes redundant spaces around structural punctuation outside string
 * literals while preserving every symbol, field name, type, and default.
 * Used only as a last resort when a multi-symbol batch remains over budget
 * after line packing.
 */
export function tightenDeclarationSpacing(decl: string): string {
  let out = '';
  let i = 0;
  while (i < decl.length) {
    const ch = decl[i];
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      out += ch;
      i++;
      while (i < decl.length) {
        const inner = decl[i];
        out += inner;
        if (inner === '\\' && i + 1 < decl.length) {
          out += decl[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (inner === quote) break;
      }
      continue;
    }
    if (ch === '/' && decl[i + 1] === '/') {
      const nl = decl.indexOf('\n', i);
      const end = nl < 0 ? decl.length : nl;
      out += decl.slice(i, end);
      i = end;
      continue;
    }
    const nextQuote = decl.slice(i).search(/["'`]|\/\//);
    const segEnd = nextQuote < 0 ? decl.length : i + nextQuote;
    const seg = decl.slice(i, segEnd).replace(/\s*([;,:=|&{}()[\]<>])\s*/g, '$1');
    out += seg;
    i = segEnd;
  }
  return out;
}
