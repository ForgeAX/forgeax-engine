import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { type BundleChunkRecord, formatHop, type ObservedModuleRecord } from './attribution.js';
import type {
  AnalyzeTarget,
  MriArchitectureCoverage,
  MriArchitectureReport,
  MriPackageEntry,
  MriPluginBuildStatus,
  MriPluginCatalogEntry,
  MriPluginDomain,
  MriPluginRealm,
  MriPluginTier,
  MriPullChain,
  MriTargetMatrixRow,
  MriTargetProfileId,
} from './types.js';

/** True microkernel packages: Cordis plugin mechanism plus stateless value/type primitives. */
export const KERNEL_PACKAGES: readonly string[] = Object.freeze([
  '@forgeax/engine-plugin',
  '@forgeax/engine-types',
  '@forgeax/engine-math',
]);

/** L0 kernel-level plugin packages layered directly above the microkernel core. */
export const L0_KERNEL_PLUGIN_PACKAGES: readonly string[] = Object.freeze([
  '@forgeax/engine-ecs',
  '@forgeax/engine-scene',
  '@forgeax/engine-assets-runtime',
  '@forgeax/engine-runtime',
  '@forgeax/engine-render-wasm',
  '@forgeax/engine-shader',
  '@forgeax/engine-render-kernel',
  '@forgeax/engine-render',
  '@forgeax/engine-app',
]);

/** Closed mapping from every engine package to its visual architecture domain lane. */
export const PACKAGE_DOMAIN_MAP: Readonly<Record<string, MriPluginDomain>> = Object.freeze({
  '@forgeax/engine-types': 'kernel',
  '@forgeax/engine-math': 'kernel',
  '@forgeax/engine-ecs': 'kernel',
  '@forgeax/engine-plugin': 'kernel',
  '@forgeax/engine-scene': 'kernel',
  '@forgeax/engine-assets-runtime': 'kernel',
  '@forgeax/engine-runtime': 'kernel',
  '@forgeax/engine-app': 'kernel',
  '@forgeax/engine-render-kernel': 'kernel',
  '@forgeax/engine-render': 'render',
  '@forgeax/engine-render-wasm': 'render',
  '@forgeax/engine-shader': 'render',
  '@forgeax/engine-shader-compiler': 'render',
  '@forgeax/engine-ui': 'render',
  '@forgeax/engine-ui-blitz': 'render',
  '@forgeax/engine-vfx': 'render',
  '@forgeax/engine-vfx-compiler': 'render',
  '@forgeax/engine-font': 'render',
  '@forgeax/engine-animation': 'simulation',
  '@forgeax/engine-audio': 'simulation',
  '@forgeax/engine-geometry': 'simulation',
  '@forgeax/engine-input': 'simulation',
  '@forgeax/engine-modeling': 'simulation',
  '@forgeax/modeling-kernel': 'simulation',
  '@forgeax/engine-physics': 'simulation',
  '@forgeax/engine-physics-rapier3d': 'simulation',
  '@forgeax/engine-terrain': 'simulation',
  '@forgeax/engine-water': 'simulation',
  '@forgeax/engine-codec': 'assets',
  '@forgeax/engine-fbx': 'assets',
  '@forgeax/engine-gltf': 'assets',
  '@forgeax/engine-image': 'assets',
  '@forgeax/engine-import': 'assets',
  '@forgeax/engine-mesh-io': 'assets',
  '@forgeax/engine-pack': 'assets',
  '@forgeax/engine-vite-plugin-pack': 'assets',
  '@forgeax/engine-vite-plugin-shader': 'assets',
  '@forgeax/engine-native-runtime': 'platform',
  '@forgeax/engine-platform': 'platform',
  '@forgeax/engine-platform-native': 'platform',
  '@forgeax/engine-platform-wechat': 'platform',
  '@forgeax/engine-three': 'platform',
  '@forgeax/engine-xr': 'platform',
  '@forgeax/engine-devkit': 'diagnostics',
  '@forgeax/engine': 'diagnostics',
  '@forgeax/engine-profiler': 'diagnostics',
  '@forgeax/engine-remote': 'diagnostics',
  '@forgeax/engine-rhi-debug': 'diagnostics',
  '@forgeax/engine-tool-runtime': 'diagnostics',
});

/** Static capability profiles evaluated in the 5-column target matrix. */
export interface TargetProfileDefinition {
  readonly target: MriTargetProfileId;
  readonly label: string;
  readonly capabilities: readonly string[];
}

export const TARGET_PROFILES: readonly TargetProfileDefinition[] = Object.freeze([
  {
    target: 'browser-webgpu',
    label: 'Browser WebGPU',
    capabilities: Object.freeze(['webgpu', 'compute', 'workers', 'webaudio', 'dom']),
  },
  {
    target: 'browser-webgl2',
    label: 'Browser WebGL2',
    capabilities: Object.freeze(['webgl2', 'workers', 'webaudio', 'dom']),
  },
  {
    target: 'wechat',
    label: 'WeChat',
    capabilities: Object.freeze(['webgpu', 'wechat-minigame']),
  },
  {
    target: 'native-desktop',
    label: 'Native Desktop',
    capabilities: Object.freeze(['webgpu', 'compute', 'ray-query', 'native-fs', 'webaudio']),
  },
  {
    target: 'openxr',
    label: 'OpenXR',
    capabilities: Object.freeze(['webgpu', 'compute', 'ray-query', 'native-fs', 'webaudio', 'xr']),
  },
]);

/** Raw descriptor metadata extracted statically from one engine package file. */
export interface DiscoveredPluginRecord {
  readonly id: string;
  readonly displayName: string;
  readonly packageName: string;
  readonly domain: MriPluginDomain;
  readonly realm: MriPluginRealm;
  readonly tier: MriPluginTier;
  readonly sourcePath: string;
  readonly capabilities: readonly string[];
  readonly dependsOn: readonly string[];
  readonly fallbackGroup?: string;
  readonly priority?: number;
  readonly children?: readonly string[];
  readonly summary?: string;
  readonly exportName?: string;
  readonly matchPaths: readonly string[];
  readonly isBundle?: boolean;
}

/** Package-level hygiene metadata collected across all discovered engine packages. */
export interface DiscoveredEnginePackage {
  readonly name: string;
  readonly root: string;
  readonly sideEffectsFalse: boolean;
  readonly domain: MriPluginDomain;
}

/** Result returned by {@link discoverEnginePluginCatalog}. */
export interface EnginePluginCatalog {
  readonly enginePackageRoot: string;
  readonly packages: readonly DiscoveredEnginePackage[];
  readonly packageNames: readonly string[];
  readonly totalPackages: number;
  readonly sideEffectsFalseCount: number;
  readonly addonDependencyEdges: number;
  readonly packagesWithDescriptors: number;
  readonly plugins: readonly DiscoveredPluginRecord[];
}

const KERNEL_PACKAGE_SET: ReadonlySet<string> = new Set(KERNEL_PACKAGES);
const PLUGIN_REALMS: ReadonlySet<string> = new Set(['world', 'render', 'host', 'shared']);
const ALL_DOMAINS: readonly MriPluginDomain[] = [
  'kernel',
  'render',
  'simulation',
  'assets',
  'platform',
  'diagnostics',
];
const IGNORED_DIRS: ReadonlySet<string> = new Set([
  '__tests__',
  'node_modules',
  'dist',
  'generated',
  'pkg',
  'target',
  'vendor',
]);
const SOURCE_EXT = /\.(?:[cm]?ts|tsx)$/;
const DIST_EXT = /\.(?:[cm]?js)$/;

function normalizeSlashes(raw: string): string {
  return raw.replace(/\\/g, '/');
}

function isEnginePackageName(name: string): boolean {
  return (
    name === '@forgeax/engine' ||
    name === '@forgeax/modeling-kernel' ||
    name.startsWith('@forgeax/engine-')
  );
}

function domainForPackage(name: string): MriPluginDomain {
  return PACKAGE_DOMAIN_MAP[name] ?? 'diagnostics';
}

function readJsonRecord(filePath: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
    return parsed !== null && typeof parsed === 'object'
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Resolve the `@forgeax/engine` package root from project, module, or monorepo ancestors. */
export function resolveEnginePackageRoot(projectRoot?: string): string | undefined {
  const resolvers: Array<() => string> = [];
  if (projectRoot) {
    resolvers.push(() =>
      createRequire(resolve(projectRoot, 'package.json')).resolve('@forgeax/engine/package.json'),
    );
  }
  resolvers.push(() => createRequire(import.meta.url).resolve('@forgeax/engine/package.json'));

  for (const run of resolvers) {
    try {
      return dirname(run());
    } catch {
      // Continue to monorepo walk fallback when `@forgeax/engine` is not a direct dependency.
    }
  }

  let cursor = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 7; depth += 1) {
    const workspaceCandidate = resolve(cursor, 'packages/engine/package.json');
    if (existsSync(workspaceCandidate)) return dirname(workspaceCandidate);
    const directCandidate = resolve(cursor, 'engine/package.json');
    if (existsSync(directCandidate)) return dirname(directCandidate);
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return undefined;
}

function addDiscoveredPackage(byName: Map<string, DiscoveredEnginePackage>, pkgRoot: string): void {
  const manifest = readJsonRecord(join(pkgRoot, 'package.json'));
  const name = manifest?.name;
  if (typeof name !== 'string' || !isEnginePackageName(name) || byName.has(name)) return;
  byName.set(name, {
    name,
    root: pkgRoot,
    sideEffectsFalse: manifest?.sideEffects === false,
    domain: domainForPackage(name),
  });
}

function discoverWorkspaceSiblingPackages(
  enginePackageRoot: string,
  byName: Map<string, DiscoveredEnginePackage>,
): void {
  const parentDir = dirname(enginePackageRoot);
  if (!existsSync(parentDir)) return;
  for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const candidate = join(parentDir, entry.name);
    if (existsSync(join(candidate, 'package.json'))) {
      addDiscoveredPackage(byName, candidate);
    }
  }
}

function discoverDependencyPackages(
  enginePackageRoot: string,
  byName: Map<string, DiscoveredEnginePackage>,
): void {
  const manifestPath = join(enginePackageRoot, 'package.json');
  const manifest = readJsonRecord(manifestPath);
  if (!manifest) return;
  const req = createRequire(manifestPath);
  const groups = [manifest.dependencies, manifest.optionalDependencies];
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    for (const depName of Object.keys(group as Record<string, unknown>)) {
      if (!isEnginePackageName(depName) || byName.has(depName)) continue;
      try {
        addDiscoveredPackage(byName, dirname(req.resolve(`${depName}/package.json`)));
      } catch {
        // Skip optional dependencies that are not installed in this environment.
      }
    }
  }
}

function countAddonDependencyEdges(enginePackageRoot: string): number {
  const tiers = readJsonRecord(join(enginePackageRoot, 'api-tiers.json'));
  const addonDeps = tiers?.addonDependencies;
  if (!addonDeps || typeof addonDeps !== 'object') return 0;
  let edges = 0;
  for (const targets of Object.values(addonDeps as Record<string, unknown>)) {
    if (Array.isArray(targets)) edges += targets.length;
  }
  return edges;
}

function collectFiles(
  rootDir: string,
  pattern: RegExp,
  skipIgnoredDirs: boolean,
): readonly string[] {
  if (!existsSync(rootDir)) return [];
  const results: string[] = [];
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipIgnoredDirs && IGNORED_DIRS.has(entry.name)) continue;
        visit(full);
        continue;
      }
      if (!entry.isFile() || !pattern.test(entry.name)) continue;
      if (entry.name.endsWith('.d.ts') || entry.name.endsWith('.d.mts')) continue;
      results.push(full);
    }
  };
  visit(rootDir);
  results.sort();
  return results;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function unwrapFreezeCall(expr: ts.Expression): ts.Expression {
  const inner = unwrapExpression(expr);
  if (
    ts.isCallExpression(inner) &&
    ts.isPropertyAccessExpression(inner.expression) &&
    inner.expression.name.text === 'freeze' &&
    inner.arguments[0]
  ) {
    return unwrapExpression(inner.arguments[0]);
  }
  return inner;
}

interface RelativeImportTarget {
  readonly filePath: string;
  readonly exportName: string;
}

interface ConstBindingScope {
  readonly local: ReadonlyMap<string, ts.Expression>;
  readonly imported: ReadonlyMap<string, RelativeImportTarget>;
}

interface ConstResolver {
  readonly pkgRoot: string;
  readonly resolveFileScope: (filePath: string) => ConstBindingScope | undefined;
}

interface ResolvedExpression {
  readonly expr: ts.Expression;
  readonly scope: ConstBindingScope;
}

function resolveRelativeModulePath(
  fromFile: string,
  specifier: string,
  pkgRoot: string,
): string | undefined {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return undefined;
  const normRoot = normalizeSlashes(resolve(pkgRoot)).replace(/\/+$/, '');
  const base = resolve(dirname(fromFile), specifier);
  const candidates: string[] = [base];
  const jsExt = /\.(?:[cm]?js)$/.exec(base);
  if (jsExt) {
    const stem = base.slice(0, -jsExt[0].length);
    candidates.push(`${stem}.ts`, `${stem}.mts`, `${stem}.tsx`);
  } else {
    candidates.push(`${base}.ts`, `${base}.mts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`);
    candidates.push(join(base, 'index.ts'), join(base, 'index.js'), join(base, 'index.mjs'));
  }
  for (const candidate of candidates) {
    const norm = normalizeSlashes(candidate);
    if (!norm.startsWith(`${normRoot}/`)) continue;
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function collectTopLevelConsts(
  source: ts.SourceFile,
  allowVar = false,
): ReadonlyMap<string, ts.Expression> {
  const local = new Map<string, ts.Expression>();
  for (const stmt of source.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isConst = (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0;
    if (!isConst && !allowVar) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.initializer) {
        local.set(decl.name.text, decl.initializer);
      }
    }
  }
  return local;
}

function collectRelativeConstImports(
  source: ts.SourceFile,
  filePath: string,
  pkgRoot: string,
): ReadonlyMap<string, RelativeImportTarget> {
  const imported = new Map<string, RelativeImportTarget>();
  for (const stmt of source.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const named = stmt.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    const targetFile = resolveRelativeModulePath(filePath, stmt.moduleSpecifier.text, pkgRoot);
    if (!targetFile) continue;
    for (const elem of named.elements) {
      const exportName = elem.propertyName?.text ?? elem.name.text;
      imported.set(elem.name.text, { filePath: targetFile, exportName });
    }
  }
  return imported;
}

function createConstResolver(pkgRoot: string): ConstResolver {
  const cache = new Map<string, ConstBindingScope | null>();
  const resolveFileScope = (filePath: string): ConstBindingScope | undefined => {
    const cached = cache.get(filePath);
    if (cached !== undefined) return cached ?? undefined;
    try {
      const text = readFileSync(filePath, 'utf8');
      const isDistJs = DIST_EXT.test(filePath);
      const kind = isDistJs ? ts.ScriptKind.JS : ts.ScriptKind.TS;
      const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, false, kind);
      const scope: ConstBindingScope = {
        local: collectTopLevelConsts(source, isDistJs),
        imported: collectRelativeConstImports(source, filePath, pkgRoot),
      };
      cache.set(filePath, scope);
      return scope;
    } catch {
      cache.set(filePath, null);
      return undefined;
    }
  };
  return { pkgRoot, resolveFileScope };
}

function resolveExpression(
  node: ts.Expression | undefined,
  scope: ConstBindingScope,
  resolver: ConstResolver,
  depth = 0,
): ResolvedExpression | undefined {
  if (!node || depth > 4) return undefined;
  const inner = unwrapFreezeCall(node);
  if (!ts.isIdentifier(inner)) return { expr: inner, scope };
  const localInit = scope.local.get(inner.text);
  if (localInit) return resolveExpression(localInit, scope, resolver, depth + 1);
  // Allow 1-hop relative import resolution (staying within the owning package).
  if (depth >= 2) return { expr: inner, scope };
  const target = scope.imported.get(inner.text);
  if (!target) return { expr: inner, scope };
  const targetScope = resolver.resolveFileScope(target.filePath);
  const exportedInit = targetScope?.local.get(target.exportName);
  if (!targetScope || !exportedInit) return { expr: inner, scope };
  return resolveExpression(exportedInit, targetScope, resolver, depth + 1);
}

function extractStringLiteral(
  node: ts.Expression | undefined,
  scope?: ConstBindingScope,
  resolver?: ConstResolver,
): string | undefined {
  if (!node) return undefined;
  const resolved = scope && resolver ? resolveExpression(node, scope, resolver) : undefined;
  const inner = resolved ? resolved.expr : unwrapExpression(node);
  if (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner)) {
    return inner.text;
  }
  return undefined;
}

function extractNumberLiteral(
  node: ts.Expression | undefined,
  scope?: ConstBindingScope,
  resolver?: ConstResolver,
): number | undefined {
  if (!node) return undefined;
  const resolved = scope && resolver ? resolveExpression(node, scope, resolver) : undefined;
  const inner = resolved ? resolved.expr : unwrapExpression(node);
  if (ts.isNumericLiteral(inner)) return Number(inner.text);
  if (ts.isPrefixUnaryExpression(inner) && ts.isNumericLiteral(inner.operand)) {
    return inner.operator === ts.SyntaxKind.MinusToken
      ? -Number(inner.operand.text)
      : Number(inner.operand.text);
  }
  return undefined;
}

function extractStringArray(
  node: ts.Expression | undefined,
  scope?: ConstBindingScope,
  resolver?: ConstResolver,
): readonly string[] {
  if (!node) return [];
  const resolved = scope && resolver ? resolveExpression(node, scope, resolver) : undefined;
  const inner = resolved ? resolved.expr : unwrapFreezeCall(node);
  const activeScope = resolved?.scope ?? scope;
  if (!ts.isArrayLiteralExpression(inner)) return [];
  const out: string[] = [];
  for (const elem of inner.elements) {
    const value = extractStringLiteral(elem, activeScope, resolver);
    if (value !== undefined) out.push(value);
  }
  return out;
}

function readObjectProperties(obj: ts.ObjectLiteralExpression): Map<string, ts.Expression> {
  const props = new Map<string, ts.Expression>();
  for (const prop of obj.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = ts.isIdentifier(prop.name)
      ? prop.name.text
      : ts.isStringLiteral(prop.name)
        ? prop.name.text
        : undefined;
    if (key !== undefined) props.set(key, prop.initializer);
  }
  return props;
}

const ATTACH_DESCRIPTOR_CALL_PATTERN = /^attach[A-Za-z]*Descriptor$/;

function isDefinePluginCall(node: ts.CallExpression): boolean {
  const expr = node.expression;
  const name = ts.isIdentifier(expr)
    ? expr.text
    : ts.isPropertyAccessExpression(expr)
      ? expr.name.text
      : undefined;
  return (
    name === 'definePlugin' || (name !== undefined && ATTACH_DESCRIPTOR_CALL_PATTERN.test(name))
  );
}

function isDescriptorSymbolKey(expr: ts.Expression): boolean {
  const inner = unwrapExpression(expr);
  if (ts.isIdentifier(inner) && inner.text === 'PLUGIN_DESCRIPTOR') return true;
  if (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression)) {
    const arg = extractStringLiteral(inner.arguments[0]);
    return (
      ts.isIdentifier(inner.expression.expression) &&
      inner.expression.expression.text === 'Symbol' &&
      inner.expression.name.text === 'for' &&
      arg === 'forgeax.plugin.descriptor'
    );
  }
  return false;
}

function findEnclosingExportName(node: ts.Node): string | undefined {
  let cursor: ts.Node | undefined = node.parent;
  for (let depth = 0; depth < 6 && cursor; depth += 1) {
    if (ts.isVariableDeclaration(cursor) && ts.isIdentifier(cursor.name)) {
      return cursor.name.text;
    }
    if (ts.isFunctionDeclaration(cursor) && cursor.name) {
      return cursor.name.text;
    }
    if (ts.isPropertyAssignment(cursor) && ts.isIdentifier(cursor.name)) {
      return cursor.name.text;
    }
    cursor = cursor.parent;
  }
  return undefined;
}

interface ParsedDescriptorLiteral {
  readonly id: string;
  readonly displayName: string;
  readonly realm: MriPluginRealm;
  readonly tier: MriPluginTier;
  readonly capabilities: readonly string[];
  readonly dependsOn: readonly string[];
  readonly fallbackGroup?: string;
  readonly priority?: number;
  readonly children?: readonly string[];
  readonly summary?: string;
  readonly exportName?: string;
}

function parseDescriptorObject(
  obj: ts.ObjectLiteralExpression,
  scope: ConstBindingScope,
  resolver: ConstResolver,
  exportName: string | undefined,
): ParsedDescriptorLiteral | undefined {
  const props = readObjectProperties(obj);
  const id = extractStringLiteral(props.get('id'), scope, resolver);
  const displayName = extractStringLiteral(props.get('displayName'), scope, resolver);
  const rawRealm = extractStringLiteral(props.get('realm'), scope, resolver);
  if (!id || !displayName) return undefined;
  const realm: MriPluginRealm =
    rawRealm && PLUGIN_REALMS.has(rawRealm) ? (rawRealm as MriPluginRealm) : 'shared';
  const rawTier = extractStringLiteral(props.get('tier'), scope, resolver);
  const tier: MriPluginTier = rawTier === 'kernel' ? 'kernel' : 'domain';
  const fallbackGroup = extractStringLiteral(props.get('fallbackGroup'), scope, resolver);
  const priority = extractNumberLiteral(props.get('priority'), scope, resolver);
  const summary = extractStringLiteral(props.get('summary'), scope, resolver);
  const childrenExpr = props.get('children');
  const resolvedChildren = childrenExpr
    ? resolveExpression(childrenExpr, scope, resolver)
    : undefined;
  const children =
    resolvedChildren && ts.isArrayLiteralExpression(resolvedChildren.expr)
      ? extractStringArray(childrenExpr, scope, resolver)
      : undefined;

  return {
    id,
    displayName,
    realm,
    tier,
    capabilities: extractStringArray(props.get('capabilities'), scope, resolver),
    dependsOn: extractStringArray(props.get('dependsOn'), scope, resolver),
    ...(fallbackGroup !== undefined ? { fallbackGroup } : {}),
    ...(priority !== undefined ? { priority } : {}),
    ...(children !== undefined ? { children } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(exportName !== undefined ? { exportName } : {}),
  };
}

function resolveDescriptorObject(
  expr: ts.Expression | undefined,
  scope: ConstBindingScope,
  resolver: ConstResolver,
): { readonly obj: ts.ObjectLiteralExpression; readonly scope: ConstBindingScope } | undefined {
  const resolved = resolveExpression(expr, scope, resolver);
  if (!resolved || !ts.isObjectLiteralExpression(resolved.expr)) return undefined;
  return { obj: resolved.expr, scope: resolved.scope };
}

function extractSymbolDescriptorFromNode(
  node: ts.Node,
  scope: ConstBindingScope,
  resolver: ConstResolver,
): { readonly obj: ts.ObjectLiteralExpression; readonly scope: ConstBindingScope } | undefined {
  if (
    ts.isComputedPropertyName(node) &&
    node.parent !== undefined &&
    isDescriptorSymbolKey(node.expression) &&
    ts.isPropertyAssignment(node.parent)
  ) {
    return resolveDescriptorObject(node.parent.initializer, scope, resolver);
  }
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) {
    return undefined;
  }
  const keyArg = node.arguments[1];
  const specArg = node.arguments[2];
  if (
    node.expression.name.text !== 'defineProperty' ||
    !keyArg ||
    !specArg ||
    !isDescriptorSymbolKey(keyArg)
  ) {
    return undefined;
  }
  const spec = unwrapExpression(specArg);
  if (!ts.isObjectLiteralExpression(spec)) return undefined;
  const valueProp = readObjectProperties(spec).get('value');
  return resolveDescriptorObject(valueProp, scope, resolver);
}

function extractIdentifierArrays(source: ts.SourceFile): ReadonlyMap<string, readonly string[]> {
  const arrays = new Map<string, readonly string[]>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      let init = unwrapExpression(node.initializer);
      if (
        ts.isCallExpression(init) &&
        ts.isPropertyAccessExpression(init.expression) &&
        init.expression.name.text === 'freeze' &&
        init.arguments[0]
      ) {
        init = unwrapExpression(init.arguments[0]);
      }
      if (ts.isArrayLiteralExpression(init)) {
        const names: string[] = [];
        for (const elem of init.elements) {
          const item = unwrapExpression(elem);
          if (ts.isIdentifier(item)) names.push(item.text);
        }
        if (names.length > 0) arrays.set(node.name.text, names);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return arrays;
}

function parseDescriptorsFromSource(
  filePath: string,
  text: string,
  resolver: ConstResolver,
): {
  readonly descriptors: readonly ParsedDescriptorLiteral[];
  readonly identifierArrays: ReadonlyMap<string, readonly string[]>;
  readonly bundleArrayRefById: ReadonlyMap<string, string>;
} {
  const isDistJs = DIST_EXT.test(filePath);
  const kind = isDistJs ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind);
  const scope: ConstBindingScope = {
    local: collectTopLevelConsts(source, isDistJs),
    imported: collectRelativeConstImports(source, filePath, resolver.pkgRoot),
  };
  const descriptors: ParsedDescriptorLiteral[] = [];
  const bundleArrayRefById = new Map<string, string>();
  const seenIds = new Set<string>();

  const recordParsed = (
    target: { readonly obj: ts.ObjectLiteralExpression; readonly scope: ConstBindingScope },
    owner: ts.Node,
  ): void => {
    const parsed = parseDescriptorObject(
      target.obj,
      target.scope,
      resolver,
      findEnclosingExportName(owner),
    );
    if (!parsed || seenIds.has(parsed.id)) return;
    seenIds.add(parsed.id);
    descriptors.push(parsed);
    const childrenExpr = readObjectProperties(target.obj).get('children');
    if (childrenExpr && !parsed.children) {
      const match = /selectFallbackPlugin\(\s*([A-Za-z0-9_$]+)/.exec(text);
      if (match?.[1]) bundleArrayRefById.set(parsed.id, match[1]);
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && isDefinePluginCall(node) && node.arguments[0]) {
      const target = resolveDescriptorObject(node.arguments[0], scope, resolver);
      if (target) recordParsed(target, node);
    }
    const symbolTarget = extractSymbolDescriptorFromNode(node, scope, resolver);
    if (symbolTarget) recordParsed(symbolTarget, node);
    ts.forEachChild(node, visit);
  };

  visit(source);
  return {
    descriptors,
    identifierArrays: extractIdentifierArrays(source),
    bundleArrayRefById,
  };
}

function formatSourcePath(pkgRoot: string, absFile: string): string {
  const norm = normalizeSlashes(absFile);
  const pkgIndex = norm.lastIndexOf('/packages/');
  if (pkgIndex >= 0) return norm.slice(pkgIndex + 1);
  const nmIndex = norm.lastIndexOf('/node_modules/');
  if (nmIndex >= 0) return norm.slice(nmIndex + '/node_modules/'.length);
  return normalizeSlashes(absFile.slice(pkgRoot.length).replace(/^[/\\]+/, ''));
}

const DESCRIPTOR_CALL_HINT =
  /\b(?:define(?:Render)?Plugin\s*\(|attach[A-Za-z]*Descriptor\s*\(|PLUGIN_DESCRIPTOR|forgeax\.plugin\.descriptor)/;

function collectDistMatchPaths(
  pkg: DiscoveredEnginePackage,
  resolver: ConstResolver,
): ReadonlyMap<string, string[]> {
  const matchById = new Map<string, string[]>();
  const distDir = join(pkg.root, 'dist');
  const distFiles = collectFiles(distDir, DIST_EXT, false);
  for (const distFile of distFiles) {
    const text = readFileSync(distFile, 'utf8');
    if (!DESCRIPTOR_CALL_HINT.test(text)) continue;
    const parsed = parseDescriptorsFromSource(distFile, text, resolver);
    const normDist = normalizeSlashes(distFile);
    for (const desc of parsed.descriptors) {
      const list = matchById.get(desc.id) ?? [];
      list.push(normDist);
      matchById.set(desc.id, list);
    }
  }
  return matchById;
}

function resolveBundleChildren(
  records: readonly DiscoveredPluginRecord[],
  bundleArrayRefById: ReadonlyMap<string, string>,
  arraysByExport: ReadonlyMap<string, readonly string[]>,
): readonly DiscoveredPluginRecord[] {
  const idByExport = new Map<string, string>();
  for (const record of records) {
    if (record.exportName) idByExport.set(record.exportName, record.id);
  }
  return records.map((record) => {
    const arrayName = bundleArrayRefById.get(record.id);
    if (!arrayName) return record;
    const memberExports = arraysByExport.get(arrayName);
    if (!memberExports || memberExports.length === 0) {
      return { ...record, isBundle: true };
    }
    const children: string[] = [];
    for (const exportName of memberExports) {
      const childId = idByExport.get(exportName);
      if (childId && !children.includes(childId)) children.push(childId);
    }
    return {
      ...record,
      isBundle: true,
      ...(children.length > 0 ? { children } : {}),
    };
  });
}

function buildPluginRecord(
  pkg: DiscoveredEnginePackage,
  file: string,
  desc: ParsedDescriptorLiteral,
  distMatchById: ReadonlyMap<string, string[]>,
): DiscoveredPluginRecord {
  const domain: MriPluginDomain = desc.realm === 'render' ? 'render' : pkg.domain;
  const matchPaths = new Set<string>([normalizeSlashes(file)]);
  for (const distPath of distMatchById.get(desc.id) ?? []) {
    matchPaths.add(distPath);
  }
  return {
    id: desc.id,
    displayName: desc.displayName,
    packageName: pkg.name,
    domain,
    realm: desc.realm,
    tier: desc.tier,
    sourcePath: formatSourcePath(pkg.root, file),
    capabilities: desc.capabilities,
    dependsOn: desc.dependsOn,
    ...(desc.fallbackGroup !== undefined ? { fallbackGroup: desc.fallbackGroup } : {}),
    ...(desc.priority !== undefined ? { priority: desc.priority } : {}),
    ...(desc.children !== undefined ? { children: desc.children } : {}),
    ...(desc.summary !== undefined ? { summary: desc.summary } : {}),
    ...(desc.exportName !== undefined ? { exportName: desc.exportName } : {}),
    matchPaths: [...matchPaths].sort(),
    ...(desc.children !== undefined ? { isBundle: true } : {}),
  };
}

function scanPackagePlugins(pkg: DiscoveredEnginePackage): readonly DiscoveredPluginRecord[] {
  const srcFiles = collectFiles(join(pkg.root, 'src'), SOURCE_EXT, true);
  const usingSrc = srcFiles.length > 0;
  const files = usingSrc ? srcFiles : collectFiles(join(pkg.root, 'dist'), DIST_EXT, false);
  const resolver = createConstResolver(pkg.root);
  const distMatchById = usingSrc
    ? collectDistMatchPaths(pkg, resolver)
    : new Map<string, string[]>();

  const recordsById = new Map<string, DiscoveredPluginRecord>();
  const bundleArrayRefById = new Map<string, string>();
  const arraysByName = new Map<string, readonly string[]>();

  for (const file of files) {
    const text = readFileSync(file, 'utf8');
    if (!DESCRIPTOR_CALL_HINT.test(text)) continue;
    const parsed = parseDescriptorsFromSource(file, text, resolver);
    for (const [k, v] of parsed.identifierArrays) arraysByName.set(k, v);
    for (const [id, arrayName] of parsed.bundleArrayRefById) {
      bundleArrayRefById.set(id, arrayName);
    }
    for (const desc of parsed.descriptors) {
      if (recordsById.has(desc.id)) continue;
      recordsById.set(desc.id, buildPluginRecord(pkg, file, desc, distMatchById));
    }
  }

  return resolveBundleChildren([...recordsById.values()], bundleArrayRefById, arraysByName);
}

/**
 * Statically scan all workspace and installed `@forgeax/engine*` packages for
 * `definePlugin` and `Symbol.for('forgeax.plugin.descriptor')` declarations,
 * `sideEffects: false` counts, and `api-tiers.json` `addonDependencies`.
 */
export function discoverEnginePluginCatalog(enginePackageRoot?: string): EnginePluginCatalog {
  const resolvedRoot = enginePackageRoot ?? resolveEnginePackageRoot();
  if (!resolvedRoot || !existsSync(resolvedRoot)) {
    return {
      enginePackageRoot: resolvedRoot ?? '',
      packages: [],
      packageNames: [],
      totalPackages: 0,
      sideEffectsFalseCount: 0,
      addonDependencyEdges: 0,
      packagesWithDescriptors: 0,
      plugins: [],
    };
  }

  const byName = new Map<string, DiscoveredEnginePackage>();
  addDiscoveredPackage(byName, resolvedRoot);
  discoverWorkspaceSiblingPackages(resolvedRoot, byName);
  discoverDependencyPackages(resolvedRoot, byName);

  const packages = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  const plugins: DiscoveredPluginRecord[] = [];
  const descriptorPkgs = new Set<string>();
  const seenIds = new Set<string>();
  let sideEffectsFalseCount = 0;

  for (const pkg of packages) {
    if (pkg.sideEffectsFalse) sideEffectsFalseCount += 1;
    for (const plugin of scanPackagePlugins(pkg)) {
      if (seenIds.has(plugin.id)) continue;
      seenIds.add(plugin.id);
      descriptorPkgs.add(pkg.name);
      plugins.push(plugin);
    }
  }

  plugins.sort((a, b) => a.domain.localeCompare(b.domain) || a.id.localeCompare(b.id));

  return {
    enginePackageRoot: resolvedRoot,
    packages,
    packageNames: packages.map((pkg) => pkg.name),
    totalPackages: packages.length,
    sideEffectsFalseCount,
    addonDependencyEdges: countAddonDependencyEdges(resolvedRoot),
    packagesWithDescriptors: descriptorPkgs.size,
    plugins,
  };
}

/** Return the baseline capability set for an `AnalyzeTarget` build target. */
export function targetCapabilitiesForAnalyzeTarget(target: AnalyzeTarget): readonly string[] {
  if (target === 'wechat') return ['webgpu', 'wechat-minigame'];
  if (target === 'native') return ['webgpu', 'compute', 'ray-query', 'native-fs', 'webaudio'];
  return ['webgpu', 'compute', 'workers', 'webaudio', 'dom'];
}

function buildStaticReachableSet(modules: readonly ObservedModuleRecord[]): ReadonlySet<string> {
  const byId = new Map<string, ObservedModuleRecord>();
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const mod of modules) {
    byId.set(mod.id, mod);
    if (mod.isEntry && !visited.has(mod.id)) {
      visited.add(mod.id);
      queue.push(mod.id);
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    const record = current ? byId.get(current) : undefined;
    if (!record) continue;
    for (const next of record.importedIds) {
      if (visited.has(next)) continue;
      visited.add(next);
      queue.push(next);
    }
  }
  return visited;
}

function findPluginPullChain(
  modules: readonly ObservedModuleRecord[],
  targetIds: ReadonlySet<string>,
  targetLabel: string,
  projectRoot: string,
): MriPullChain | undefined {
  if (targetIds.size === 0 || modules.length === 0) return undefined;
  const byId = new Map<string, ObservedModuleRecord>();
  const visited = new Set<string>();
  const queue: string[] = [];
  for (const mod of modules) {
    byId.set(mod.id, mod);
    if (mod.isEntry && !visited.has(mod.id)) {
      visited.add(mod.id);
      queue.push(mod.id);
    }
  }
  if (queue.length === 0) return undefined;

  const parent = new Map<string, { readonly prev: string; readonly dynamic: boolean }>();
  let matched: string | undefined;
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head];
    if (!current) break;
    if (targetIds.has(current)) {
      matched = current;
      break;
    }
    const record = byId.get(current);
    if (!record) continue;
    for (const next of record.importedIds) {
      if (visited.has(next)) continue;
      visited.add(next);
      parent.set(next, { prev: current, dynamic: false });
      queue.push(next);
    }
    for (const next of record.dynamicallyImportedIds) {
      if (visited.has(next)) continue;
      visited.add(next);
      parent.set(next, { prev: current, dynamic: true });
      queue.push(next);
    }
  }
  if (!matched) return undefined;

  const rawPath: string[] = [matched];
  let dynamic = false;
  let cursor = matched;
  for (let edge = parent.get(cursor); edge !== undefined; edge = parent.get(cursor)) {
    if (edge.dynamic) dynamic = true;
    rawPath.push(edge.prev);
    cursor = edge.prev;
  }
  rawPath.reverse();
  const hops = rawPath.map((id) => formatHop(id, projectRoot));
  return { target: targetLabel, entry: hops[0] ?? targetLabel, hops, dynamic };
}

function workspaceDirForPackage(packageName: string): string | undefined {
  if (packageName === '@forgeax/engine') return 'engine';
  if (packageName.startsWith('@forgeax/engine-')) {
    return packageName.slice('@forgeax/engine-'.length);
  }
  if (packageName.startsWith('@forgeax/')) {
    return packageName.slice('@forgeax/'.length);
  }
  return undefined;
}

function moduleMatchesPath(normModId: string, matchPath: string, packageName: string): boolean {
  if (normModId === matchPath) return true;
  const pkgTail = matchPath.lastIndexOf('/packages/');
  if (pkgTail >= 0 && normModId.endsWith(matchPath.slice(pkgTail))) return true;
  const distTail = matchPath.lastIndexOf('/dist/');
  if (distTail < 0) return false;
  const relDist = matchPath.slice(distTail);
  if (normModId.endsWith(`/${packageName}${relDist}`)) return true;
  const pkgDir = workspaceDirForPackage(packageName);
  return pkgDir !== undefined && normModId.endsWith(`/packages/${pkgDir}${relDist}`);
}

function moduleMatchesPlugin(modId: string, plugin: DiscoveredPluginRecord): boolean {
  const norm = normalizeSlashes(modId.split('?')[0] ?? modId);
  return plugin.matchPaths.some((matchPath) =>
    moduleMatchesPath(norm, matchPath, plugin.packageName),
  );
}

function countMatchSharing(
  plugins: readonly DiscoveredPluginRecord[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const plugin of plugins) {
    for (const path of plugin.matchPaths) {
      counts.set(path, (counts.get(path) ?? 0) + 1);
    }
  }
  return counts;
}

function isSharedMatchModule(
  modId: string,
  plugin: DiscoveredPluginRecord,
  sharing: ReadonlyMap<string, number>,
): boolean {
  const norm = normalizeSlashes(modId.split('?')[0] ?? modId);
  return plugin.matchPaths.some(
    (path) => (sharing.get(path) ?? 0) >= 2 && moduleMatchesPath(norm, path, plugin.packageName),
  );
}

function buildTargetMatrix(
  plugins: readonly DiscoveredPluginRecord[],
): readonly MriTargetMatrixRow[] {
  return TARGET_PROFILES.map((profile) => {
    const capSet = new Set(profile.capabilities);
    const prunedPluginIds: string[] = [];
    for (const plugin of plugins) {
      const supported = plugin.capabilities.every((cap) => capSet.has(cap));
      if (!supported) prunedPluginIds.push(plugin.id);
    }
    const notablePruned = prunedPluginIds
      .slice(0, 6)
      .map((id) => id.replace(/^forgeax(?:\.render\.|[.:])/, ''));
    return {
      target: profile.target,
      label: profile.label,
      capabilities: profile.capabilities,
      totalPlugins: plugins.length,
      eligibleCount: plugins.length - prunedPluginIds.length,
      prunedCount: prunedPluginIds.length,
      notablePruned,
      prunedPluginIds,
    };
  });
}

function isModuleMatchedForPlugin(
  mod: { readonly id: string; readonly renderedLength: number },
  plugin: DiscoveredPluginRecord,
  sharing: ReadonlyMap<string, number>,
  hasEmittedId: boolean,
  hasEmissionManifest: boolean,
  missingCapsCount: number,
): boolean {
  if (!moduleMatchesPlugin(mod.id, plugin)) return false;
  const isSharedOrChunk =
    isSharedMatchModule(mod.id, plugin, sharing) || /\/chunk-[A-Za-z0-9_-]+\.[cm]?js/.test(mod.id);
  const allowKernelChunk = plugin.tier === 'kernel' && missingCapsCount === 0;
  if (isSharedOrChunk && hasEmissionManifest && !hasEmittedId && !allowKernelChunk) return false;
  return mod.renderedLength > 0 || hasEmittedId;
}

function resolvePluginStatus(
  plugin: DiscoveredPluginRecord,
  isBundled: boolean,
  missingCount: number,
  isStatic: boolean,
): MriPluginBuildStatus {
  if (!isBundled) return missingCount > 0 ? 'unsupported' : 'pruned';
  if (plugin.tier === 'kernel' || KERNEL_PACKAGE_SET.has(plugin.packageName)) return 'kernel';
  return isStatic ? 'bundled-eager' : 'bundled-lazy';
}

interface MatchedModuleRef {
  readonly key: string;
  readonly rawBytes: number;
}

function classifySinglePlugin(
  plugin: DiscoveredPluginRecord,
  context: {
    readonly projectRoot: string;
    readonly modules: readonly ObservedModuleRecord[];
    readonly chunks: readonly BundleChunkRecord[];
    readonly staticReachable: ReadonlySet<string>;
    readonly targetCaps: ReadonlySet<string>;
    readonly sharing: ReadonlyMap<string, number>;
  },
): { readonly entry: MriPluginCatalogEntry; readonly matchedModules: readonly MatchedModuleRef[] } {
  const matchedModuleIds = new Set<string>();
  const matchedModules: MatchedModuleRef[] = [];
  const matchedChunks = new Set<string>();
  const missingCaps = plugin.capabilities.filter((cap) => !context.targetCaps.has(cap));
  let inEntryChunk = false;

  for (const chunk of context.chunks) {
    const hasEmittedId = chunk.emittedPluginIds?.includes(plugin.id) ?? false;
    const hasEmissionManifest = chunk.emittedPluginIds !== undefined;
    let chunkMatched = false;
    for (const mod of chunk.modules) {
      if (
        !isModuleMatchedForPlugin(
          mod,
          plugin,
          context.sharing,
          hasEmittedId,
          hasEmissionManifest,
          missingCaps.length,
        )
      ) {
        continue;
      }
      matchedModuleIds.add(mod.id);
      matchedModules.push({ key: `${chunk.fileName}\0${mod.id}`, rawBytes: mod.renderedLength });
      chunkMatched = true;
    }
    if (chunkMatched) {
      matchedChunks.add(chunk.fileName);
      if (chunk.isEntry) inEntryChunk = true;
    }
  }

  const isBundled = matchedModuleIds.size > 0 || matchedChunks.size > 0;
  const pullChain = isBundled
    ? findPluginPullChain(context.modules, matchedModuleIds, plugin.id, context.projectRoot)
    : undefined;
  const isStatic =
    inEntryChunk ||
    [...matchedModuleIds].some((id) => context.staticReachable.has(id)) ||
    pullChain?.dynamic === false;
  const status = resolvePluginStatus(plugin, isBundled, missingCaps.length, isStatic);

  return {
    matchedModules,
    entry: {
      id: plugin.id,
      displayName: plugin.displayName,
      packageName: plugin.packageName,
      domain: plugin.domain,
      realm: plugin.realm,
      tier: plugin.tier,
      sourcePath: plugin.sourcePath,
      capabilities: plugin.capabilities,
      dependsOn: plugin.dependsOn,
      ...(plugin.fallbackGroup !== undefined ? { fallbackGroup: plugin.fallbackGroup } : {}),
      ...(plugin.priority !== undefined ? { priority: plugin.priority } : {}),
      ...(plugin.children !== undefined ? { children: plugin.children } : {}),
      ...(plugin.summary !== undefined ? { summary: plugin.summary } : {}),
      status,
      rawBytes: 0,
      chunks: [...matchedChunks].sort(),
      ...(pullChain ? { pullChain } : {}),
      ...(missingCaps.length > 0 && !isBundled ? { unsupportedCapabilities: missingCaps } : {}),
      ...(plugin.isBundle ? { isBundle: true } : {}),
    },
  };
}

function allocateSharedPluginBytes(
  results: readonly {
    readonly entry: MriPluginCatalogEntry;
    readonly matchedModules: readonly MatchedModuleRef[];
  }[],
): { readonly plugins: readonly MriPluginCatalogEntry[]; readonly pluginBytes: number } {
  const ownersByModKey = new Map<string, string[]>();
  const bytesByModKey = new Map<string, number>();
  for (const item of results) {
    for (const ref of item.matchedModules) {
      const owners = ownersByModKey.get(ref.key) ?? [];
      if (!owners.includes(item.entry.id)) owners.push(item.entry.id);
      ownersByModKey.set(ref.key, owners);
      bytesByModKey.set(ref.key, Math.max(bytesByModKey.get(ref.key) ?? 0, ref.rawBytes));
    }
  }

  const allocatedByPlugin = new Map<string, number>();
  let pluginBytes = 0;
  for (const [key, owners] of ownersByModKey) {
    const total = bytesByModKey.get(key) ?? 0;
    pluginBytes += total;
    owners.sort();
    const base = Math.floor(total / owners.length);
    const remainder = total - base * owners.length;
    for (let i = 0; i < owners.length; i += 1) {
      const id = owners[i];
      if (!id) continue;
      allocatedByPlugin.set(id, (allocatedByPlugin.get(id) ?? 0) + base + (i < remainder ? 1 : 0));
    }
  }

  return {
    pluginBytes,
    plugins: results.map((item) => ({
      ...item.entry,
      rawBytes: allocatedByPlugin.get(item.entry.id) ?? 0,
    })),
  };
}

/** Input accepted by {@link classifyCatalogAgainstBuild}. */
export interface ClassifyCatalogInput {
  readonly catalog: EnginePluginCatalog;
  readonly projectRoot: string;
  readonly target: AnalyzeTarget;
  readonly modules: readonly ObservedModuleRecord[];
  readonly chunks: readonly BundleChunkRecord[];
  readonly packages: readonly MriPackageEntry[];
  readonly targetCapabilities?: readonly string[];
}

/**
 * Cross-reference a discovered engine plugin catalog against the actual Vite/Rolldown
 * module graph and emitted chunks, producing the complete `architecture` MRI section.
 */
export function classifyCatalogAgainstBuild(input: ClassifyCatalogInput): MriArchitectureReport {
  const staticReachable = buildStaticReachableSet(input.modules);
  const targetCaps = new Set(
    input.targetCapabilities ?? targetCapabilitiesForAnalyzeTarget(input.target),
  );
  const sharing = countMatchSharing(input.catalog.plugins);

  const classified = input.catalog.plugins.map((plugin) =>
    classifySinglePlugin(plugin, {
      projectRoot: input.projectRoot,
      modules: input.modules,
      chunks: input.chunks,
      staticReachable,
      targetCaps,
      sharing,
    }),
  );
  const { plugins, pluginBytes } = allocateSharedPluginBytes(classified);

  const byDomain = Object.fromEntries(ALL_DOMAINS.map((domain) => [domain, 0])) as Record<
    MriPluginDomain,
    number
  >;
  let bundledEagerCount = 0;
  let bundledLazyCount = 0;
  let prunedCount = 0;
  let unsupportedCount = 0;
  let kernelCount = 0;

  for (const entry of plugins) {
    byDomain[entry.domain] += 1;
    if (entry.status === 'kernel') kernelCount += 1;
    else if (entry.status === 'bundled-eager') bundledEagerCount += 1;
    else if (entry.status === 'bundled-lazy') bundledLazyCount += 1;
    else if (entry.status === 'unsupported') unsupportedCount += 1;
    else prunedCount += 1;
  }

  let kernelBytes = 0;
  for (const pkg of input.packages) {
    if (KERNEL_PACKAGE_SET.has(pkg.name)) kernelBytes += pkg.rawBytes;
  }

  const coverage: MriArchitectureCoverage = {
    totalPackages: input.catalog.totalPackages,
    sideEffectsFalseCount: input.catalog.sideEffectsFalseCount,
    addonDependencyEdges: input.catalog.addonDependencyEdges,
    packagesWithDescriptors: input.catalog.packagesWithDescriptors,
    totalPlugins: plugins.length,
    bundledEagerCount,
    bundledLazyCount,
    prunedCount,
    unsupportedCount,
    kernelCount,
    kernelBytes,
    pluginBytes,
    byDomain,
  };

  return {
    kernelPackages: KERNEL_PACKAGES,
    plugins,
    coverage,
    targetMatrix: buildTargetMatrix(input.catalog.plugins),
  };
}
