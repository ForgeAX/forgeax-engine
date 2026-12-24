import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type tsType from 'typescript';
import { type CommandResult, completeCommand, failCommand } from './types.js';

export interface ApiInspectOptions {
  readonly root?: string;
  readonly query?: string;
  readonly facade?: string;
  readonly search?: string;
  readonly limit?: number;
  readonly values?: boolean;
  readonly json?: boolean;
}

interface FacadeEntry {
  readonly facade: string;
  readonly importPath: string;
  readonly typesPath: string;
  readonly runtimePath?: string;
}

interface ResolvedSymbol {
  readonly name: string;
  readonly kind: string;
  readonly facade: string;
  readonly importPath: string;
  readonly alsoExportedFrom?: readonly string[];
  readonly declaration: string;
  readonly member?: string;
  readonly relatedTypes?: readonly string[];
  readonly runtimeValue?: unknown;
}

const DEFAULT_LIMIT = 40;
const MAX_DECL_CHARS = 8_000;
const MAX_RELATED_TYPES = 10;

const PRIORITY_FACADES = new Map<string, number>([
  ['render', 1],
  ['water', 2],
  ['ecs', 3],
  ['scene', 4],
  ['geometry', 5],
  ['math', 6],
  ['types', 7],
  ['app', 8],
  ['plugin', 9],
  ['physics', 10],
  ['audio', 11],
  ['ui', 12],
  ['vfx', 13],
  ['pack', 14],
  ['animation', 15],
  ['input', 16],
  ['modeling', 17],
  ['image', 18],
  ['gltf', 19],
]);

const BUILTIN_TYPE_NAMES = new Set([
  'Array',
  'ReadonlyArray',
  'Readonly',
  'Partial',
  'Required',
  'Pick',
  'Omit',
  'Record',
  'Extract',
  'Exclude',
  'NonNullable',
  'ReturnType',
  'Parameters',
  'Promise',
  'Map',
  'ReadonlyMap',
  'Set',
  'ReadonlySet',
  'Float32Array',
  'Float64Array',
  'Uint8Array',
  'Uint16Array',
  'Uint32Array',
  'Int32Array',
  'ArrayBuffer',
  'Uint8ClampedArray',
  'Error',
  'unknown',
  'never',
  'void',
  'string',
  'number',
  'boolean',
  'object',
  'symbol',
  'bigint',
  'null',
  'undefined',
]);

interface ExportBinding {
  readonly localName: string;
  readonly kind: string;
  readonly file: string;
  readonly node: tsType.Node;
}

interface ParseCaches {
  readonly ts: typeof tsType;
  readonly sourceFiles: Map<string, tsType.SourceFile>;
  readonly fileExports: Map<string, Map<string, ExportBinding>>;
  readonly resolveCache: Map<string, string | null>;
}

let cachedTs: typeof tsType | undefined;
async function loadTypeScript(): Promise<typeof tsType> {
  if (!cachedTs) {
    const mod = await import('typescript');
    cachedTs = mod.default ?? (mod as unknown as typeof tsType);
  }
  return cachedTs;
}

function locateEnginePackageJson(root: string): string | undefined {
  let dir = resolve(root);
  for (;;) {
    const installed = resolve(dir, 'node_modules/@forgeax/engine/package.json');
    if (existsSync(installed)) return installed;
    const monorepo = resolve(dir, 'packages/engine/package.json');
    if (existsSync(monorepo)) return monorepo;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

function walkFacadeDts(
  dir: string,
  rootDir: string,
  runtimeRootDir: string | undefined,
  runtimeSuffix: string,
  out: FacadeEntry[],
  seen: Set<string>,
): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      walkFacadeDts(full, rootDir, runtimeRootDir, runtimeSuffix, out, seen);
    } else if (entry.isFile() && entry.name.endsWith('.d.ts')) {
      const rel = relative(rootDir, full)
        .replace(/\\/g, '/')
        .replace(/\.d\.ts$/, '');
      const facade = rel.endsWith('/index') ? rel.slice(0, -'/index'.length) : rel;
      if (!facade || seen.has(facade)) continue;
      seen.add(facade);
      const runtimeCandidate =
        runtimeRootDir !== undefined
          ? resolve(runtimeRootDir, `${rel}${runtimeSuffix}`)
          : undefined;
      const runtimePath =
        runtimeCandidate !== undefined && existsSync(runtimeCandidate)
          ? runtimeCandidate
          : undefined;
      out.push({
        facade,
        importPath: `@forgeax/engine/${facade}`,
        typesPath: full,
        ...(runtimePath !== undefined ? { runtimePath } : {}),
      });
    }
  }
}

function isDefaultPublicFacade(facade: string): boolean {
  if (facade === 'three' || facade.startsWith('three/')) return false;
  if (facade === 'internal' || facade.includes('/internal')) return false;
  return true;
}

function facadeRank(facade: string): number {
  const prio = PRIORITY_FACADES.get(facade);
  if (prio !== undefined) return prio;
  if (!facade.includes('/')) return 100;
  return 200;
}

function extractExportTargets(target: unknown): {
  readonly typesRel: string | undefined;
  readonly runtimeRel: string | undefined;
} {
  if (typeof target !== 'object' || target === null) {
    return { typesRel: undefined, runtimeRel: undefined };
  }
  const typesVal = Reflect.get(target, 'types');
  const importVal = Reflect.get(target, 'import');
  const defaultVal = Reflect.get(target, 'default');
  return {
    typesRel: typeof typesVal === 'string' ? typesVal : undefined,
    runtimeRel:
      typeof importVal === 'string'
        ? importVal
        : typeof defaultVal === 'string'
          ? defaultVal
          : undefined,
  };
}

function collectExportSubpath(
  engineDir: string,
  subpath: string,
  target: unknown,
  facades: FacadeEntry[],
  seen: Set<string>,
): void {
  if (subpath === '.' || subpath === './package.json') return;
  const { typesRel, runtimeRel } = extractExportTargets(target);
  if (!typesRel) return;
  if (subpath.includes('*') && typesRel.includes('*')) {
    const prefixDir = resolve(engineDir, typesRel.slice(0, typesRel.indexOf('*')));
    const runtimePrefixDir = runtimeRel?.includes('*')
      ? resolve(engineDir, runtimeRel.slice(0, runtimeRel.indexOf('*')))
      : undefined;
    const runtimeSuffix = runtimeRel?.includes('*')
      ? runtimeRel.slice(runtimeRel.indexOf('*') + 1)
      : '.mjs';
    walkFacadeDts(prefixDir, prefixDir, runtimePrefixDir, runtimeSuffix, facades, seen);
    return;
  }
  const typesPath = resolve(engineDir, typesRel);
  if (!existsSync(typesPath)) return;
  const runtimeCandidate = runtimeRel !== undefined ? resolve(engineDir, runtimeRel) : undefined;
  const runtimePath =
    runtimeCandidate !== undefined && existsSync(runtimeCandidate) ? runtimeCandidate : undefined;
  const facade = subpath.replace(/^\.\//, '');
  if (seen.has(facade)) return;
  seen.add(facade);
  facades.push({
    facade,
    importPath: `@forgeax/engine/${facade}`,
    typesPath,
    ...(runtimePath !== undefined ? { runtimePath } : {}),
  });
}

function collectFacades(enginePkgPath: string): readonly FacadeEntry[] {
  const engineDir = dirname(enginePkgPath);
  const pkg = JSON.parse(readFileSync(enginePkgPath, 'utf8')) as {
    readonly exports?: Record<string, unknown>;
  };
  const facades: FacadeEntry[] = [];
  const seen = new Set<string>();
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    collectExportSubpath(engineDir, subpath, target, facades, seen);
  }
  return facades.sort(
    (a, b) => facadeRank(a.facade) - facadeRank(b.facade) || a.facade.localeCompare(b.facade),
  );
}

function parseDts(filePath: string, caches: ParseCaches): tsType.SourceFile | undefined {
  const existing = caches.sourceFiles.get(filePath);
  if (existing) return existing;
  if (!existsSync(filePath)) return undefined;
  const text = readFileSync(filePath, 'utf8');
  const sf = caches.ts.createSourceFile(
    filePath,
    text,
    caches.ts.ScriptTarget.Latest,
    true,
    caches.ts.ScriptKind.TS,
  );
  caches.sourceFiles.set(filePath, sf);
  return sf;
}

function resolveDtsModule(
  fromFile: string,
  specifier: string,
  caches: ParseCaches,
): string | undefined {
  const cacheKey = `${fromFile}\0${specifier}`;
  if (caches.resolveCache.has(cacheKey)) return caches.resolveCache.get(cacheKey) ?? undefined;
  let resolved: string | undefined;
  if (specifier.startsWith('.')) {
    const base = resolve(dirname(fromFile), specifier);
    const stem = base.replace(/\.(?:[cm]?js|[cm]?ts)$/, '');
    for (const candidate of [
      `${stem}.d.ts`,
      `${stem}.d.mts`,
      `${base}.d.ts`,
      resolve(base, 'index.d.ts'),
      base,
    ]) {
      if (existsSync(candidate) && candidate.endsWith('.ts')) {
        resolved = candidate;
        break;
      }
    }
  } else {
    try {
      const req = createRequire(fromFile);
      const parts = specifier.startsWith('@')
        ? specifier.split('/').slice(0, 2)
        : [specifier.split('/')[0] ?? specifier];
      const pkgName = parts.join('/');
      const subpath = specifier.slice(pkgName.length);
      const pkgJsonPath = req.resolve(`${pkgName}/package.json`);
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
        readonly exports?: Record<string, unknown>;
        readonly types?: string;
        readonly typings?: string;
      };
      const pkgDir = dirname(pkgJsonPath);
      const exportKey = subpath ? `.${subpath}` : '.';
      const exp = pkg.exports?.[exportKey];
      const typesRel =
        typeof exp === 'object' && exp !== null && typeof Reflect.get(exp, 'types') === 'string'
          ? (Reflect.get(exp, 'types') as string)
          : !subpath
            ? (pkg.types ?? pkg.typings)
            : undefined;
      if (typesRel) {
        const full = resolve(pkgDir, typesRel);
        if (existsSync(full)) resolved = full;
      }
    } catch {
      resolved = undefined;
    }
  }
  caches.resolveCache.set(cacheKey, resolved ?? null);
  return resolved;
}

function statementKind(ts: typeof tsType, stmt: tsType.Statement): string {
  if (ts.isInterfaceDeclaration(stmt)) return 'interface';
  if (ts.isTypeAliasDeclaration(stmt)) return 'type';
  if (ts.isClassDeclaration(stmt)) return 'class';
  if (ts.isFunctionDeclaration(stmt)) return 'function';
  if (ts.isEnumDeclaration(stmt)) return 'enum';
  if (ts.isModuleDeclaration(stmt)) return 'namespace';
  if (ts.isVariableStatement(stmt)) return 'const';
  return 'symbol';
}

function collectLocalDeclarations(
  ts: typeof tsType,
  sf: tsType.SourceFile,
): Map<string, { kind: string; node: tsType.Node }> {
  const decls = new Map<string, { kind: string; node: tsType.Node }>();
  for (const stmt of sf.statements) {
    const kind = statementKind(ts, stmt);
    if (
      (ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        ts.isClassDeclaration(stmt) ||
        ts.isFunctionDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt) ||
        ts.isModuleDeclaration(stmt)) &&
      stmt.name &&
      ts.isIdentifier(stmt.name)
    ) {
      decls.set(stmt.name.text, { kind, node: stmt });
    } else if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) decls.set(d.name.text, { kind: 'const', node: stmt });
      }
    }
  }
  return decls;
}

function hasExportModifier(ts: typeof tsType, node: tsType.Statement): boolean {
  return Boolean(
    ts.canHaveModifiers(node) &&
      ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword),
  );
}

function recordExportedStatement(
  ts: typeof tsType,
  stmt: tsType.Statement,
  filePath: string,
  out: Map<string, ExportBinding>,
): void {
  if (ts.isVariableStatement(stmt)) {
    for (const d of stmt.declarationList.declarations) {
      if (ts.isIdentifier(d.name)) {
        out.set(d.name.text, { localName: d.name.text, kind: 'const', file: filePath, node: stmt });
      }
    }
    return;
  }
  const named =
    ts.isInterfaceDeclaration(stmt) ||
    ts.isTypeAliasDeclaration(stmt) ||
    ts.isClassDeclaration(stmt) ||
    ts.isFunctionDeclaration(stmt) ||
    ts.isEnumDeclaration(stmt) ||
    ts.isModuleDeclaration(stmt);
  if (named && stmt.name && ts.isIdentifier(stmt.name)) {
    out.set(stmt.name.text, {
      localName: stmt.name.text,
      kind: statementKind(ts, stmt),
      file: filePath,
      node: stmt,
    });
  }
}

function recordExportDeclaration(
  stmt: tsType.ExportDeclaration,
  filePath: string,
  locals: Map<string, { kind: string; node: tsType.Node }>,
  caches: ParseCaches,
  inProgress: Set<string>,
  out: Map<string, ExportBinding>,
): boolean {
  const { ts } = caches;
  const spec =
    stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
      ? stmt.moduleSpecifier.text
      : undefined;
  if (!spec) {
    if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        const srcName = (el.propertyName ?? el.name).text;
        const found = locals.get(srcName);
        if (found) {
          out.set(el.name.text, {
            localName: srcName,
            kind: found.kind,
            file: filePath,
            node: found.node,
          });
        }
      }
    }
    return false;
  }
  const target = resolveDtsModule(filePath, spec, caches);
  if (!target) return false;
  if (inProgress.has(target)) return true;
  const targetExports = collectFileExports(target, caches, inProgress);
  if (!stmt.exportClause) {
    for (const [k, v] of targetExports) if (!out.has(k)) out.set(k, v);
  } else if (ts.isNamedExports(stmt.exportClause)) {
    for (const el of stmt.exportClause.elements) {
      const found = targetExports.get((el.propertyName ?? el.name).text);
      if (found) out.set(el.name.text, found);
    }
  } else if (ts.isNamespaceExport(stmt.exportClause)) {
    out.set(stmt.exportClause.name.text, {
      localName: stmt.exportClause.name.text,
      kind: 'namespace',
      file: target,
      node: stmt,
    });
  }
  return false;
}

function collectFileExports(
  filePath: string,
  caches: ParseCaches,
  inProgress = new Set<string>(),
): Map<string, ExportBinding> {
  const cached = caches.fileExports.get(filePath);
  if (cached) return cached;
  if (inProgress.has(filePath)) return new Map();

  const sf = parseDts(filePath, caches);
  if (!sf) return new Map();

  const { ts } = caches;
  inProgress.add(filePath);
  const out = new Map<string, ExportBinding>();
  let hitCycle = false;
  try {
    const locals = collectLocalDeclarations(ts, sf);
    for (const stmt of sf.statements) {
      if (hasExportModifier(ts, stmt)) {
        recordExportedStatement(ts, stmt, filePath, out);
      } else if (ts.isExportDeclaration(stmt)) {
        if (recordExportDeclaration(stmt, filePath, locals, caches, inProgress, out)) {
          hitCycle = true;
        }
      }
    }
  } finally {
    inProgress.delete(filePath);
  }
  if (!hitCycle) caches.fileExports.set(filePath, out);
  return out;
}

function nodeText(node: tsType.Node, sf: tsType.SourceFile): string {
  const raw = node.getText(sf).trim();
  return raw.length > MAX_DECL_CHARS ? `${raw.slice(0, MAX_DECL_CHARS)}\n// ... (truncated)` : raw;
}

type MemberDeclNode =
  | tsType.PropertySignature
  | tsType.MethodSignature
  | tsType.PropertyDeclaration
  | tsType.MethodDeclaration;

function findMemberNodeInDeclaration(
  ts: typeof tsType,
  node: tsType.Node,
  member: string,
): MemberDeclNode | undefined {
  let matched: MemberDeclNode | undefined;
  const visit = (n: tsType.Node): void => {
    if (matched) return;
    if (
      (ts.isPropertySignature(n) ||
        ts.isMethodSignature(n) ||
        ts.isPropertyDeclaration(n) ||
        ts.isMethodDeclaration(n)) &&
      n.name &&
      (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name)) &&
      n.name.text === member
    ) {
      matched = n;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return matched;
}

interface ResolvedDeclRef {
  readonly file: string;
  readonly node: tsType.Node;
  readonly text: string;
}

function resolveFromTargetExports(
  fromFile: string,
  specifier: string,
  exportName: string,
  caches: ParseCaches,
): ResolvedDeclRef | undefined {
  const target = resolveDtsModule(fromFile, specifier, caches);
  if (!target) return undefined;
  const found = collectFileExports(target, caches).get(exportName);
  if (!found) return undefined;
  const targetSf = parseDts(found.file, caches);
  return targetSf
    ? { file: found.file, node: found.node, text: nodeText(found.node, targetSf) }
    : undefined;
}

function resolveIdentifierInFile(
  identName: string,
  fromFile: string,
  caches: ParseCaches,
  namespaceAlias?: string,
): ResolvedDeclRef | undefined {
  const sf = parseDts(fromFile, caches);
  if (!sf) return undefined;
  const { ts } = caches;
  if (!namespaceAlias) {
    const local = collectLocalDeclarations(ts, sf).get(identName);
    if (local) return { file: fromFile, node: local.node, text: nodeText(local.node, sf) };
  }
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const bindings = stmt.importClause?.namedBindings;
    if (!bindings) continue;
    const spec = stmt.moduleSpecifier.text;
    if (namespaceAlias && ts.isNamespaceImport(bindings) && bindings.name.text === namespaceAlias) {
      const ref = resolveFromTargetExports(fromFile, spec, identName, caches);
      if (ref) return ref;
    } else if (!namespaceAlias && ts.isNamedImports(bindings)) {
      const el = bindings.elements.find((item) => item.name.text === identName);
      if (!el) continue;
      const ref = resolveFromTargetExports(
        fromFile,
        spec,
        (el.propertyName ?? el.name).text,
        caches,
      );
      if (ref) return ref;
    }
  }
  return undefined;
}

interface TypeRef {
  readonly ns?: string;
  readonly name: string;
}

function collectReferencedTypes(declText: string): readonly TypeRef[] {
  const seen = new Set<string>();
  const refs: TypeRef[] = [];
  for (const m of declText.matchAll(/\b(?:([A-Za-z_$][A-Za-z0-9_$]*)\.)?([A-Z][A-Za-z0-9_]*)\b/g)) {
    const ns = m[1];
    const name = m[2];
    if (!name || BUILTIN_TYPE_NAMES.has(name)) continue;
    const key = ns ? `${ns}.${name}` : name;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ns ? { ns, name } : { name });
  }
  return refs;
}

function resolveRelatedTypes(
  initialDecl: string,
  initialFile: string,
  skipName: string,
  caches: ParseCaches,
): readonly string[] {
  const seen = new Set<string>([skipName]);
  const related: string[] = [];

  // Expand parameter/input types (before `):`) up to depth 3 before expanding return types.
  const fnReturnSplit = initialDecl.indexOf('):');
  const primarySegment = fnReturnSplit >= 0 ? initialDecl.slice(0, fnReturnSplit + 1) : initialDecl;
  const secondarySegment = fnReturnSplit >= 0 ? initialDecl.slice(fnReturnSplit + 2) : '';

  const expand = (seeds: readonly TypeRef[], maxDepth: number): void => {
    const queue: { readonly ref: TypeRef; readonly file: string; readonly depth: number }[] =
      seeds.map((ref) => ({
        ref,
        file: initialFile,
        depth: 1,
      }));
    while (queue.length > 0 && related.length < MAX_RELATED_TYPES) {
      const item = queue.shift();
      if (!item || seen.has(item.ref.name)) continue;
      seen.add(item.ref.name);
      const resolved = resolveIdentifierInFile(item.ref.name, item.file, caches, item.ref.ns);
      if (!resolved) continue;
      related.push(resolved.text);
      if (item.depth < maxDepth) {
        for (const nextRef of collectReferencedTypes(resolved.text)) {
          if (!seen.has(nextRef.name))
            queue.push({ ref: nextRef, file: resolved.file, depth: item.depth + 1 });
        }
      }
    }
  };

  expand(collectReferencedTypes(primarySegment), 3);
  if (secondarySegment && related.length < MAX_RELATED_TYPES) {
    expand(collectReferencedTypes(secondarySegment), 1);
  }
  return related;
}

function listFacadeExports(
  entry: FacadeEntry,
  limit: number,
  caches: ParseCaches,
): CommandResult<unknown> {
  const exportsMap = collectFileExports(entry.typesPath, caches);
  const symbols = [...exportsMap.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, b]) => ({ name, kind: b.kind }));
  return completeCommand({
    facade: entry.facade,
    importPath: entry.importPath,
    totalExports: symbols.length,
    symbols: symbols.slice(0, limit),
    truncated: symbols.length > limit,
  });
}

function searchFacadeExports(
  search: string,
  facades: readonly FacadeEntry[],
  limit: number,
  caches: ParseCaches,
): CommandResult<unknown> {
  const needle = search.toLowerCase();
  const seenKeys = new Set<string>();
  const matches: { facade: string; importPath: string; name: string; kind: string }[] = [];
  for (const entry of facades) {
    for (const [name, binding] of collectFileExports(entry.typesPath, caches)) {
      if (!name.toLowerCase().includes(needle)) continue;
      const dedupeKey = `${binding.file}\0${binding.localName}\0${name}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      matches.push({
        facade: entry.facade,
        importPath: entry.importPath,
        name,
        kind: binding.kind,
      });
    }
  }
  matches.sort((a, b) => a.name.localeCompare(b.name) || a.facade.localeCompare(b.facade));
  return completeCommand({
    search,
    totalMatches: matches.length,
    matches: matches.slice(0, limit),
    truncated: matches.length > limit,
  });
}

function resolveMemberDeclaration(
  binding: ExportBinding,
  sf: tsType.SourceFile,
  rawQuery: string,
  memberPath: readonly string[],
  caches: ParseCaches,
): { readonly decl: string; readonly declFile: string } {
  const { ts } = caches;
  let currentNode: tsType.Node = binding.node;
  let matchedMember: MemberDeclNode | undefined;
  for (const seg of memberPath) {
    matchedMember = findMemberNodeInDeclaration(ts, currentNode, seg);
    if (!matchedMember) break;
    currentNode = matchedMember;
  }
  if (!matchedMember) return { decl: nodeText(binding.node, sf), declFile: binding.file };
  const isTypeQuery =
    (ts.isPropertySignature(matchedMember) || ts.isPropertyDeclaration(matchedMember)) &&
    matchedMember.type !== undefined &&
    ts.isTypeQueryNode(matchedMember.type);
  if (isTypeQuery && matchedMember.type && ts.isTypeQueryNode(matchedMember.type)) {
    const expanded = resolveIdentifierInFile(
      matchedMember.type.exprName.getText(sf),
      binding.file,
      caches,
    );
    if (expanded) return { decl: `${rawQuery}: ${expanded.text}`, declFile: expanded.file };
  }
  return { decl: `${rawQuery}: ${matchedMember.getText(sf).trim()}`, declFile: binding.file };
}

function suggestSimilarSymbols(
  rootSymbol: string,
  facades: readonly FacadeEntry[],
  caches: ParseCaches,
): readonly string[] {
  const needle = rootSymbol.toLowerCase();
  const suggestions: string[] = [];
  for (const entry of facades) {
    for (const name of collectFileExports(entry.typesPath, caches).keys()) {
      if (name.toLowerCase().includes(needle)) suggestions.push(`${entry.facade}:${name}`);
      if (suggestions.length >= 12) return suggestions;
    }
  }
  return suggestions;
}

function resolveNamespaceReexport(
  binding: ExportBinding,
  rawQuery: string,
  memberPath: readonly string[],
  caches: ParseCaches,
): { readonly decl: string; readonly declFile: string } {
  const nsExports = collectFileExports(binding.file, caches);
  if (memberPath.length > 0) {
    const memberName = memberPath[0] as string;
    const memberBinding = nsExports.get(memberName);
    if (memberBinding) {
      const memberSf = parseDts(memberBinding.file, caches);
      if (memberSf) {
        if (memberPath.length > 1) {
          return resolveMemberDeclaration(
            memberBinding,
            memberSf,
            rawQuery,
            memberPath.slice(1),
            caches,
          );
        }
        if (
          memberBinding.kind === 'namespace' &&
          caches.ts.isExportDeclaration(memberBinding.node)
        ) {
          return resolveNamespaceReexport(memberBinding, rawQuery, [], caches);
        }
        return {
          decl: `${rawQuery}: ${nodeText(memberBinding.node, memberSf)}`,
          declFile: memberBinding.file,
        };
      }
    }
  }
  const lines: string[] = [`export namespace ${binding.localName} {`];
  for (const [name, exp] of [...nsExports.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const expSf = parseDts(exp.file, caches);
    const sig =
      expSf && !caches.ts.isExportDeclaration(exp.node)
        ? (exp.node.getText(expSf).trim().split('\n')[0] ?? name)
        : `${exp.kind} ${name}`;
    lines.push(`  ${sig}`);
    if (lines.join('\n').length > MAX_DECL_CHARS) {
      lines.push('  // ... (truncated; query <namespace>.<member> for full signature)');
      break;
    }
  }
  lines.push('}');
  return { decl: lines.join('\n'), declFile: binding.file };
}

function summarizeRuntimeValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    if (typeof value === 'function') return '[Function]';
    return value;
  }
  if (depth >= 4) return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]';
  if (ArrayBuffer.isView(value) && !(value instanceof DataView)) {
    const arr = Array.from(value as unknown as ArrayLike<number>);
    return arr.length <= 16 ? arr : [...arr.slice(0, 16), `...(${arr.length} items)`];
  }
  if (Array.isArray(value)) {
    const capped = value.slice(0, 80).map((item) => summarizeRuntimeValue(item, depth + 1));
    return value.length > 80 ? [...capped, `...(${value.length} total)`] : capped;
  }
  const out: Record<string, unknown> = {};
  const entries = Object.entries(value as Record<string, unknown>);
  for (const [k, v] of entries.slice(0, 80)) {
    out[k] = summarizeRuntimeValue(v, depth + 1);
  }
  if (entries.length > 80) out['...'] = `(${entries.length} keys total)`;
  return out;
}

async function resolveRuntimeExportValue(
  entry: FacadeEntry,
  rootSymbol: string,
  memberPath: readonly string[],
): Promise<unknown> {
  if (!entry.runtimePath) return undefined;
  try {
    const mod = (await import(pathToFileURL(entry.runtimePath).href)) as Record<string, unknown>;
    let cur: unknown = mod[rootSymbol];
    for (const seg of memberPath) {
      if (cur === null || cur === undefined || typeof cur !== 'object') return undefined;
      cur = (cur as Record<string, unknown>)[seg];
    }
    return cur === undefined ? undefined : summarizeRuntimeValue(cur);
  } catch {
    return undefined;
  }
}

async function queryExactSymbol(
  rawQuery: string,
  selectedFacades: readonly FacadeEntry[],
  explicitFacade: boolean,
  includeValues: boolean,
  caches: ParseCaches,
): Promise<CommandResult<unknown>> {
  const segments = rawQuery.split('.').filter(Boolean);
  const rootSymbol = segments[0];
  const memberPath = segments.slice(1);
  if (!rootSymbol) {
    return failCommand(
      'api-query-empty',
      'a symbol name like Materials.standard or WaterZoneInput',
      'Pass a symbol name or --search <term>.',
      {},
    );
  }
  const dedupeMap = new Map<
    string,
    { symbol: ResolvedSymbol; extra: string[]; entry: FacadeEntry }
  >();
  const scanFacades = (list: readonly FacadeEntry[]): void => {
    for (const entry of list) {
      const binding = collectFileExports(entry.typesPath, caches).get(rootSymbol);
      if (!binding) continue;
      const dedupeKey = `${binding.file}\0${binding.localName}`;
      const existing = dedupeMap.get(dedupeKey);
      if (existing) {
        if (!existing.extra.includes(entry.importPath)) existing.extra.push(entry.importPath);
        continue;
      }
      const isNsReexport =
        binding.kind === 'namespace' && caches.ts.isExportDeclaration(binding.node);
      let decl: string;
      let declFile: string;
      if (isNsReexport) {
        ({ decl, declFile } = resolveNamespaceReexport(binding, rawQuery, memberPath, caches));
      } else {
        const sf = parseDts(binding.file, caches);
        if (!sf) continue;
        ({ decl, declFile } =
          memberPath.length > 0
            ? resolveMemberDeclaration(binding, sf, rawQuery, memberPath, caches)
            : { decl: nodeText(binding.node, sf), declFile: binding.file });
      }
      const relatedTypes = resolveRelatedTypes(decl, declFile, rootSymbol, caches);
      dedupeMap.set(dedupeKey, {
        entry,
        symbol: {
          name: rootSymbol,
          kind: binding.kind,
          facade: entry.facade,
          importPath: entry.importPath,
          declaration: decl,
          ...(memberPath.length > 0 ? { member: memberPath.join('.') } : {}),
          ...(relatedTypes.length > 0 ? { relatedTypes } : {}),
        },
        extra: [],
      });
    }
  };
  const topLevel = selectedFacades.filter((f) => !f.facade.includes('/'));
  if (explicitFacade) {
    scanFacades(selectedFacades);
  } else {
    scanFacades(topLevel);
    if (dedupeMap.size === 0) scanFacades(selectedFacades.filter((f) => f.facade.includes('/')));
  }
  const results: ResolvedSymbol[] = [];
  for (const { symbol, extra, entry } of dedupeMap.values()) {
    const runtimeValue = includeValues
      ? await resolveRuntimeExportValue(entry, rootSymbol, memberPath)
      : undefined;
    results.push({
      ...symbol,
      ...(extra.length > 0 ? { alsoExportedFrom: extra } : {}),
      ...(runtimeValue !== undefined ? { runtimeValue } : {}),
    });
  }
  if (results.length === 0) {
    const suggestions = suggestSimilarSymbols(rootSymbol, topLevel, caches);
    return failCommand(
      'api-symbol-not-found',
      `public export matching "${rawQuery}" in @forgeax/engine`,
      suggestions.length > 0
        ? `Closest public symbols: ${suggestions.join(', ')}`
        : 'Use `forgeax api --search <term>` or `forgeax api` to list facades.',
      { query: rawQuery, suggestions },
    );
  }
  return completeCommand({ query: rawQuery, matchCount: results.length, matches: results });
}

async function querySymbols(
  rawQuery: string,
  selectedFacades: readonly FacadeEntry[],
  explicitFacade: boolean,
  includeValues: boolean,
  caches: ParseCaches,
): Promise<CommandResult<unknown>> {
  const rawQueries = rawQuery
    .split(',')
    .map((q) => q.trim())
    .filter(Boolean);
  if (rawQueries.length <= 1) {
    return queryExactSymbol(
      rawQueries[0] ?? '',
      selectedFacades,
      explicitFacade,
      includeValues,
      caches,
    );
  }
  const batchResults: unknown[] = [];
  for (const q of rawQueries) {
    const res = await queryExactSymbol(q, selectedFacades, explicitFacade, includeValues, caches);
    batchResults.push(res.ok ? res.value : { query: q, error: res.error });
  }
  return completeCommand({ batch: true, queryCount: rawQueries.length, results: batchResults });
}

export async function apiInspectCommand(
  options: ApiInspectOptions = {},
): Promise<CommandResult<unknown>> {
  const root = resolve(options.root ?? process.cwd());
  const enginePkgPath = locateEnginePackageJson(root);
  if (!enginePkgPath) {
    return failCommand(
      'api-engine-not-found',
      'installed @forgeax/engine package with TypeScript declarations',
      'Run inside a ForgeAX project with @forgeax/engine installed, or pass --root <dir>.',
      { root },
    );
  }
  const allFacades = collectFacades(enginePkgPath);
  const defaultFacades = allFacades.filter((f) => isDefaultPublicFacade(f.facade));
  const limit = Math.max(1, Math.min(200, options.limit ?? DEFAULT_LIMIT));
  const selectedFacades = options.facade
    ? allFacades.filter((f) => f.facade === options.facade || f.importPath === options.facade)
    : defaultFacades;
  if (options.facade && selectedFacades.length === 0) {
    const topNames = defaultFacades
      .filter((f) => !f.facade.includes('/'))
      .map((f) => f.facade)
      .join(', ');
    return failCommand(
      'api-facade-not-found',
      'a valid @forgeax/engine facade name',
      `Available top-level facades: ${topNames}`,
      { facade: options.facade },
    );
  }
  if (!options.query && !options.search && !options.facade) {
    const topLevel = defaultFacades.filter((f) => !f.facade.includes('/'));
    return completeCommand({
      enginePackage: enginePkgPath,
      facadeCount: topLevel.length,
      totalPublicSubpaths: defaultFacades.length,
      facades: topLevel.map((f) => ({ facade: f.facade, importPath: f.importPath })),
    });
  }
  const caches: ParseCaches = {
    ts: await loadTypeScript(),
    sourceFiles: new Map(),
    fileExports: new Map(),
    resolveCache: new Map(),
  };
  if (!options.query && !options.search && options.facade) {
    const entry = selectedFacades[0];
    return entry
      ? listFacadeExports(entry, limit, caches)
      : failCommand('api-facade-not-found', 'a valid facade', 'Pass --facade.', {});
  }
  if (options.search) {
    const scope = options.facade
      ? selectedFacades
      : selectedFacades.filter((f) => !f.facade.includes('/'));
    return searchFacadeExports(options.search, scope, limit, caches);
  }
  return querySymbols(
    options.query ?? '',
    selectedFacades,
    Boolean(options.facade),
    options.values === true,
    caches,
  );
}

function formatResolvedSymbolBlocks(m: ResolvedSymbol): readonly string[] {
  const blocks: string[] = [];
  const header = [`// import { ${m.name} } from '${m.importPath}';`];
  if (m.alsoExportedFrom && m.alsoExportedFrom.length > 0) {
    header.push(`// also exported from: ${m.alsoExportedFrom.join(', ')}`);
  }
  blocks.push(`${header.join('\n')}\n${m.declaration}`);
  if (m.runtimeValue !== undefined) {
    const json = JSON.stringify(m.runtimeValue, null, 2);
    const clipped =
      json.length > MAX_DECL_CHARS ? `${json.slice(0, MAX_DECL_CHARS)}\n// ... (truncated)` : json;
    blocks.push(`// --- Runtime Value (--values) ---\n${clipped}`);
  }
  if (m.relatedTypes && m.relatedTypes.length > 0) {
    blocks.push(`// --- Related Types ---\n${m.relatedTypes.join('\n\n')}`);
  }
  return blocks;
}

export function formatApiInspectOutput(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const v = value as Record<string, unknown>;
  if (v.batch === true && Array.isArray(v.results)) {
    return (v.results as readonly Record<string, unknown>[])
      .map((item) =>
        item.error !== undefined
          ? `// [${String(item.query)}] ${JSON.stringify(item.error)}`
          : formatApiInspectOutput(item),
      )
      .join('\n\n---\n\n');
  }
  if (Array.isArray(v.facades)) {
    const lines = [`@forgeax/engine public facades (${v.facadeCount} top-level):`];
    for (const f of v.facades as readonly { facade: string; importPath: string }[]) {
      lines.push(`  ${f.facade.padEnd(20)} ${f.importPath}`);
    }
    return lines.join('\n');
  }
  if (Array.isArray(v.symbols) && typeof v.importPath === 'string') {
    const lines = [
      `${v.importPath} (${v.totalExports} exports${v.truncated ? `, showing ${v.symbols.length}` : ''}):`,
    ];
    for (const s of v.symbols as readonly { name: string; kind: string }[]) {
      lines.push(`  ${s.kind.padEnd(10)} ${s.name}`);
    }
    return lines.join('\n');
  }
  if (typeof v.search === 'string' && Array.isArray(v.matches)) {
    const lines = [
      `Search "${v.search}" (${v.totalMatches} matches${v.truncated ? `, showing ${v.matches.length}` : ''}):`,
    ];
    for (const m of v.matches as readonly { importPath: string; name: string; kind: string }[]) {
      lines.push(`  ${m.name.padEnd(36)} ${m.kind.padEnd(10)} ${m.importPath}`);
    }
    return lines.join('\n');
  }
  if (Array.isArray(v.matches)) {
    const blocks: string[] = [];
    for (const m of v.matches as readonly ResolvedSymbol[]) {
      blocks.push(...formatResolvedSymbolBlocks(m));
    }
    return blocks.join('\n\n');
  }
  return JSON.stringify(value);
}
