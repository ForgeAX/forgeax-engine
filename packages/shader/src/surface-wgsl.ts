// Shared by the offline composer and render-kernel Surface linker. Keep this
// module independent of compilation hosts, shader registries and GPU devices.
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { tokenizeWgsl, type WgslToken } from './wgsl-tokens.js';

interface ImportDirective {
  readonly line: string;
  readonly moduleId: string;
  readonly moduleAlias?: string;
  readonly symbols: readonly { readonly imported: string; readonly local: string }[];
}

export function importDirectives(source: string): readonly ImportDirective[] {
  // A removed directive owns its own line ending. On CRLF, a multiline
  // anchor can also match between CR and LF, so never match LF as indentation.
  const directiveRe =
    /^[^\S\r\n]*#import\s+([A-Za-z0-9_:-]+)(?:\s+as\s+([A-Za-z_][A-Za-z0-9_]*))?(?:\s*\{([^}]*)\})?[^\r\n]*(?:\r?\n|$)/gm;
  return [...source.matchAll(directiveRe)].flatMap((match) => {
    const rawModule = match[1];
    if (rawModule === undefined) return [];
    const moduleId = rawModule.replace(/::$/, '');
    const symbols = (match[3] ?? '')
      .split(',')
      .map((symbol) => symbol.trim())
      .filter((symbol) => symbol.length > 0)
      .map((symbol) => {
        const alias = /^([A-Za-z_][A-Za-z0-9_]*)\s+as\s+([A-Za-z_][A-Za-z0-9_]*)$/.exec(symbol);
        return {
          imported: alias?.[1] ?? symbol,
          local: alias?.[2] ?? alias?.[1] ?? symbol,
        };
      });
    const moduleAlias =
      match[2] ?? (symbols.length === 0 ? moduleId.split('::').at(-1) : undefined);
    return [
      {
        line: match[0],
        moduleId,
        ...(moduleAlias === undefined ? {} : { moduleAlias }),
        symbols,
      },
    ];
  });
}

interface WgslScope {
  parent: number;
  readonly locals: Map<string, number>;
}

interface TopLevelDeclaration {
  readonly index: number;
  readonly name: string;
  readonly keyword: string;
}

const TOP_LEVEL_DECLARATION_KEYWORDS = new Set([
  'alias',
  'const',
  'fn',
  'override',
  'struct',
  'var',
]);

function nextIdentifier(tokens: readonly WgslToken[], start: number): number | undefined {
  for (let index = start; index < tokens.length; index += 1) {
    if (tokens[index]?.kind === 'identifier') return index;
    if (tokens[index]?.text === ';' || tokens[index]?.text === '{' || tokens[index]?.text === '}') {
      return undefined;
    }
  }
  return undefined;
}

function skipAngleGroup(tokens: readonly WgslToken[], start: number): number {
  if (tokens[start]?.text !== '<') return start;
  let depth = 0;
  for (let index = start; index < tokens.length; index += 1) {
    const text = tokens[index]?.text;
    if (text === '<') depth += 1;
    else if (text === '>') {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  return tokens.length;
}

export function topLevelDeclarations(tokens: readonly WgslToken[]): readonly TopLevelDeclaration[] {
  const declarations: TopLevelDeclaration[] = [];
  let braces = 0;
  let parentheses = 0;
  let brackets = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    if (braces === 0 && parentheses === 0 && brackets === 0 && token.kind === 'identifier') {
      if (TOP_LEVEL_DECLARATION_KEYWORDS.has(token.text)) {
        let cursor = index + 1;
        if (token.text === 'override' && tokens[cursor]?.text === 'fn') cursor += 1;
        if (token.text === 'var') cursor = skipAngleGroup(tokens, cursor);
        const nameIndex = nextIdentifier(tokens, cursor);
        const name = nameIndex === undefined ? undefined : tokens[nameIndex]?.text;
        if (nameIndex !== undefined && name !== undefined) {
          declarations.push({ index: nameIndex, name, keyword: token.text });
        }
      }
    }
    if (token.text === '{') braces += 1;
    else if (token.text === '}') braces = Math.max(0, braces - 1);
    else if (token.text === '(') parentheses += 1;
    else if (token.text === ')') parentheses = Math.max(0, parentheses - 1);
    else if (token.text === '[') brackets += 1;
    else if (token.text === ']') brackets = Math.max(0, brackets - 1);
  }
  return declarations;
}

interface WgslBindingAnalysis {
  readonly declarations: ReadonlySet<number>;
  readonly localDeclarations: ReadonlySet<number>;
  readonly scopes: readonly WgslScope[];
  readonly scopeAt: readonly number[];
  readonly structFields: ReadonlySet<number>;
}

export function analyzeWgslBindings(
  tokens: readonly WgslToken[],
  declarations: readonly TopLevelDeclaration[],
): WgslBindingAnalysis {
  const scopes: WgslScope[] = [{ parent: -1, locals: new Map() }];
  const scopeAt: number[] = [];
  const openingScopes = new Map<number, number>();
  let currentScope = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === undefined) continue;
    scopeAt[index] = currentScope;
    if (token.text === '{') {
      const child = scopes.length;
      scopes.push({ parent: currentScope, locals: new Map() });
      openingScopes.set(index, child);
      currentScope = child;
    } else if (token.text === '}') {
      currentScope = scopes[currentScope]?.parent ?? 0;
    }
  }

  // A `for` initializer has its own lexical scope. Re-parent the already
  // discovered body scope under a virtual loop scope so its declarations are
  // visible to the condition/continuing/body, but not after the loop.
  for (let index = 0; index < tokens.length; index += 1) {
    if (tokens[index]?.text !== 'for' || tokens[index + 1]?.text !== '(') continue;
    let depth = 0;
    let closeParen = index + 1;
    for (; closeParen < tokens.length; closeParen += 1) {
      const text = tokens[closeParen]?.text;
      if (text === '(') depth += 1;
      else if (text === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    const bodyBrace = closeParen + 1;
    const bodyScope = openingScopes.get(bodyBrace);
    if (bodyScope === undefined) continue;
    const loopScope = scopes.length;
    scopes.push({ parent: scopeAt[index] ?? 0, locals: new Map() });
    for (let cursor = index; cursor <= closeParen; cursor += 1) scopeAt[cursor] = loopScope;
    const bodyScopeState = scopes[bodyScope];
    if (bodyScopeState === undefined) continue;
    bodyScopeState.parent = loopScope;
  }

  const declarationIndices = new Set(declarations.map((declaration) => declaration.index));
  const localDeclarationIndices = new Set<number>();
  const structFields = new Set<number>();
  for (const declaration of declarations) {
    if (declaration.keyword !== 'struct') continue;
    let openBrace = declaration.index + 1;
    while (openBrace < tokens.length && tokens[openBrace]?.text !== '{') openBrace += 1;
    if (openBrace >= tokens.length) continue;
    let depth = 0;
    for (let cursor = openBrace; cursor < tokens.length; cursor += 1) {
      const text = tokens[cursor]?.text;
      if (text === '{') depth += 1;
      else if (text === '}') {
        depth -= 1;
        if (depth === 0) break;
      } else if (
        depth > 0 &&
        tokens[cursor]?.kind === 'identifier' &&
        tokens[cursor + 1]?.text === ':'
      ) {
        structFields.add(cursor);
      }
    }
  }
  const addLocal = (scope: number, name: string | undefined, visibleFrom: number) => {
    if (name !== undefined && name.length > 0 && scopes[scope] !== undefined) {
      const existing = scopes[scope].locals.get(name);
      scopes[scope].locals.set(name, Math.min(existing ?? visibleFrom, visibleFrom));
    }
  };
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.kind !== 'identifier' || !['const', 'let', 'var'].includes(token.text)) continue;
    const scope = scopeAt[index] ?? 0;
    if (scope === 0) continue;
    let cursor = index + 1;
    if (token.text === 'var') cursor = skipAngleGroup(tokens, cursor);
    const name = tokens[cursor]?.kind === 'identifier' ? tokens[cursor]?.text : undefined;
    if (name === undefined || cursor >= tokens.length) continue;
    localDeclarationIndices.add(cursor);
    let statementEnd = cursor + 1;
    while (
      statementEnd < tokens.length &&
      tokens[statementEnd]?.text !== ';' &&
      tokens[statementEnd]?.text !== '}'
    ) {
      statementEnd += 1;
    }
    addLocal(scope, name, statementEnd + 1);
  }

  for (const declaration of declarations) {
    if (declaration.keyword !== 'fn') continue;
    let openParen = declaration.index + 1;
    while (openParen < tokens.length && tokens[openParen]?.text !== '(') openParen += 1;
    if (openParen >= tokens.length) continue;
    let depth = 0;
    let closeParen = openParen;
    for (; closeParen < tokens.length; closeParen += 1) {
      const text = tokens[closeParen]?.text;
      if (text === '(') depth += 1;
      else if (text === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    let bodyBrace = closeParen + 1;
    while (bodyBrace < tokens.length && tokens[bodyBrace]?.text !== '{') bodyBrace += 1;
    const bodyScope = openingScopes.get(bodyBrace);
    if (bodyScope === undefined) continue;
    for (let parameter = openParen + 1; parameter < closeParen; parameter += 1) {
      if (tokens[parameter]?.kind !== 'identifier' || tokens[parameter + 1]?.text !== ':') continue;
      localDeclarationIndices.add(parameter);
      addLocal(bodyScope, tokens[parameter]?.text, bodyBrace + 1);
    }
  }
  return {
    declarations: declarationIndices,
    localDeclarations: localDeclarationIndices,
    scopes,
    scopeAt,
    structFields,
  };
}

export function isShadowed(
  analysis: WgslBindingAnalysis,
  scope: number,
  tokenIndex: number,
  name: string,
): boolean {
  let current = scope;
  while (current >= 0) {
    const visibleFrom = analysis.scopes[current]?.locals.get(name);
    if (visibleFrom !== undefined && tokenIndex >= visibleFrom) return true;
    current = analysis.scopes[current]?.parent ?? -1;
  }
  return false;
}

export function rewriteBoundIdentifiers(
  source: string,
  ownRenames: ReadonlyMap<string, string>,
  importedRenames: ReadonlyMap<string, string>,
): string {
  const replacements = new Map(importedRenames);
  for (const [name, replacement] of ownRenames) replacements.set(name, replacement);
  // An own identity mapping still overrides an imported alias. Remove no-ops
  // only after resolving that precedence, before any lexical analysis.
  for (const [name, replacement] of replacements)
    if (name === replacement) replacements.delete(name);
  if (replacements.size === 0) return source;
  const tokens = tokenizeWgsl(source);
  const declarations = topLevelDeclarations(tokens);
  const analysis = analyzeWgslBindings(tokens, declarations);
  const edits: Array<{ start: number; end: number; replacement: string }> = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.kind !== 'identifier') continue;
    const replacement = replacements.get(token.text);
    if (
      replacement === undefined ||
      tokens[index - 1]?.text === '.' ||
      analysis.structFields.has(index)
    ) {
      continue;
    }
    const scope = analysis.scopeAt[index] ?? 0;
    if (analysis.localDeclarations.has(index)) continue;
    if (!analysis.declarations.has(index) && isShadowed(analysis, scope, index, token.text))
      continue;
    edits.push({ start: token.start, end: token.end, replacement });
  }
  if (edits.length === 0) return source;
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    parts.push(source.slice(cursor, edit.start), edit.replacement);
    cursor = edit.end;
  }
  parts.push(source.slice(cursor));
  return parts.join('');
}

function replaceQualifiedModuleReferences(
  source: string,
  moduleAlias: string,
  renames: ReadonlyMap<string, string>,
): string {
  const tokens = tokenizeWgsl(source);
  const edits: { start: number; end: number; replacement: string }[] = [];
  for (let index = 0; index + 3 < tokens.length; index += 1) {
    const aliasToken = tokens[index];
    const firstColon = tokens[index + 1];
    const secondColon = tokens[index + 2];
    const memberToken = tokens[index + 3];
    if (
      aliasToken?.kind !== 'identifier' ||
      aliasToken.text !== moduleAlias ||
      firstColon?.text !== ':' ||
      secondColon?.text !== ':' ||
      secondColon.start !== firstColon.end ||
      memberToken?.kind !== 'identifier'
    ) {
      continue;
    }
    const replacement = renames.get(memberToken.text);
    if (replacement === undefined) continue;
    edits.push({ start: aliasToken.start, end: memberToken.end, replacement });
    index += 3;
  }
  if (edits.length === 0) return source;
  const parts: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    parts.push(source.slice(cursor, edit.start), edit.replacement);
    cursor = edit.end;
  }
  parts.push(source.slice(cursor));
  return parts.join('');
}

function stableSurfaceHelperPrefix(moduleId: string): string {
  const digest = bytesToHex(sha256(new TextEncoder().encode(moduleId))).slice(0, 16);
  return `fxSurfaceHelper_${digest}_`;
}

export function removeCanonicalImports(
  source: string,
  modules: ReadonlySet<string>,
): { readonly source: string; readonly aliases: ReadonlyMap<string, string> } {
  const aliases = new Map<string, string>();
  let result = source;
  for (const directive of importDirectives(source)) {
    if (!modules.has(directive.moduleId)) continue;
    for (const symbol of directive.symbols) aliases.set(symbol.local, symbol.imported);
    result = result.replace(directive.line, '');
  }
  return { source: result, aliases };
}

type InlineHelperSources = readonly { readonly moduleId: string; readonly source: string }[];

export function inlineHelperRenames(inlineHelpers: InlineHelperSources) {
  const helperRenames = new Map<string, ReadonlyMap<string, string>>();
  for (const helper of inlineHelpers) {
    const prefix = stableSurfaceHelperPrefix(helper.moduleId);
    const names = new Map<string, string>();
    for (const declaration of topLevelDeclarations(tokenizeWgsl(helper.source))) {
      names.set(declaration.name, `${prefix}${declaration.name}`);
    }
    helperRenames.set(helper.moduleId, names);
  }
  return helperRenames;
}

export function inlineHelperSources(
  inlineHelpers: InlineHelperSources,
  helperRenames: ReadonlyMap<string, ReadonlyMap<string, string>>,
  canonicalModules: ReadonlySet<string>,
  stripImportPath: (source: string) => string,
  removeLine: (source: string, line: string) => string,
) {
  const helperImports = new Set<string>();
  const helperBodies: string[] = [];
  for (const helper of inlineHelpers) {
    let body = stripImportPath(helper.source);
    const importedRenames = new Map<string, string>();
    for (const directive of importDirectives(body)) {
      const targetRenames = helperRenames.get(directive.moduleId);
      if (targetRenames !== undefined) {
        if (directive.moduleAlias !== undefined) {
          body = replaceQualifiedModuleReferences(body, directive.moduleAlias, targetRenames);
        }
        for (const symbol of directive.symbols) {
          const renamed = targetRenames.get(symbol.imported);
          if (renamed !== undefined) importedRenames.set(symbol.local, renamed);
        }
      } else if (canonicalModules.has(directive.moduleId)) {
        for (const symbol of directive.symbols) importedRenames.set(symbol.local, symbol.imported);
      } else helperImports.add(directive.line);
      body = removeLine(body, directive.line);
    }
    body = rewriteBoundIdentifiers(
      body,
      helperRenames.get(helper.moduleId) ?? new Map(),
      importedRenames,
    );
    helperBodies.push(body);
  }
  return { helperImportPrelude: [...helperImports].join(''), helperBody: helperBodies.join('\n') };
}

export function rewriteInlineImports(
  source: string,
  renames: ReadonlyMap<string, ReadonlyMap<string, string>>,
): string {
  if (renames.size === 0) return source;
  let result = source;
  for (const directive of importDirectives(source)) {
    const targetRenames = renames.get(directive.moduleId);
    if (targetRenames === undefined) continue;
    const importedRenames = new Map<string, string>();
    if (directive.moduleAlias !== undefined) {
      result = replaceQualifiedModuleReferences(result, directive.moduleAlias, targetRenames);
    }
    for (const symbol of directive.symbols) {
      const renamed = targetRenames.get(symbol.imported);
      if (renamed !== undefined) importedRenames.set(symbol.local, renamed);
    }
    result = result.replace(directive.line, '');
    result = rewriteBoundIdentifiers(result, new Map(), importedRenames);
  }
  return result;
}

const generatedModules = new Set([
  'forgeax_material::parameters',
  'forgeax_material::surface_v1',
  'forgeax_material::procedural_v1',
]);

function stripImportPath(source: string): string {
  return source.replace(/^[^\S\r\n]*#define_import_path[^\r\n]*(?:\r?\n|$)/m, '');
}

// A helper may itself be a complete surface. Its uncalled entry points may
// reference parameters/textures that are not part of the selected variant.
// Drop only unreferenced helper functions, keeping all declarations in the
// selected module and following calls in either declaration order.
function usedHelperFunctions(body: string, selected: string): string {
  const tokens = tokenizeWgsl(body);
  const functions = new Map<string, { start: number; end: number; references: string[] }>();
  const work = tokenizeWgsl(selected).map((t) => t.text);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    const name = tokens[i + 1]?.text;
    if (token.text !== 'fn' || !name) {
      if (token.kind === 'identifier') work.push(token.text);
      continue;
    }
    let depth = 0;
    const references: string[] = [];
    for (i += 2; i < tokens.length; i++) {
      const t = tokens[i];
      if (!t) continue;
      if (t.kind === 'identifier') references.push(t.text);
      if (t.text === '{') depth++;
      if (t.text === '}' && --depth === 0) {
        functions.set(name, { start: token.start, end: t.end, references });
        break;
      }
    }
  }
  for (const reference of work) {
    const fn = functions.get(reference);
    if (!fn) continue;
    functions.delete(reference);
    for (const called of fn.references) work.push(called);
  }
  const parts: string[] = [];
  let cursor = 0;
  for (const fn of functions.values()) {
    parts.push(body.slice(cursor, fn.start));
    cursor = fn.end;
  }
  return parts.join('') + body.slice(cursor);
}

/** Link an already projected Surface body for a runtime shader preamble.
 * Callers supply sources projected with the same defines as the entry.
 * Parameters and the Surface ABI are generated by the consuming pass. */
export function linkSurfaceModules(
  entry: string,
  resolve: (moduleId: string) => string | undefined,
): string {
  if (!entry.includes('#import')) return entry;
  const helpers = new Map<string, string>();
  const pending = [entry];
  const seen = new Set(generatedModules);
  for (const body of pending) {
    for (const { moduleId } of importDirectives(body)) {
      if (seen.has(moduleId)) continue;
      seen.add(moduleId);
      const helper = resolve(moduleId);
      if (helper === undefined) continue;
      helpers.set(moduleId, helper);
      pending.push(helper);
    }
  }
  const selected = removeCanonicalImports(entry, generatedModules);
  const inline = [...helpers].map(([moduleId, source]) => ({ moduleId, source }));
  const names = inlineHelperRenames(inline);
  const source = rewriteBoundIdentifiers(
    rewriteInlineImports(selected.source, names),
    new Map(),
    selected.aliases,
  );
  if (!inline.length) return source;
  const { helperBody } = inlineHelperSources(
    inline,
    names,
    generatedModules,
    stripImportPath,
    (body, line) => body.replace(line, ''),
  );
  return `${usedHelperFunctions(helperBody, source)}\n${source}`;
}
