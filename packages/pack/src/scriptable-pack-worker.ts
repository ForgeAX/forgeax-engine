import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parentPort } from 'node:worker_threads';
import * as acorn from 'acorn';
import type * as TypeScript from 'typescript';
import type { PackAuthoringError } from './pack-authoring.js';
import { validatePluginAssetSource } from './plugin-asset.js';
import { type CapturedJsonInputs, capturedJsonModule } from './scriptable-pack-json-input.js';
import {
  relativeScriptableImportCandidates,
  SCRIPTABLE_SOURCE_EXTENSIONS,
} from './scriptable-pack-relative-import.js';
import {
  type SnapshotTranspileText,
  snapshotTranspileKey,
  snapshotTranspileText,
  transpileTextDigest,
  validSnapshotTranspileText,
} from './scriptable-pack-transpile-text.js';
import {
  isScriptablePackField,
  projectFailure,
  type ScriptablePackLoadTask,
  type SerializedScriptablePackBuildContext,
} from './scriptable-pack-wire.js';

if (parentPort === null) throw new Error('ScriptablePack worker requires a parent port');

// Suppress Node's per-worker ExperimentalWarning for stripTypeScriptTypes while preserving all other warnings.
const originalProcessEmit = process.emit.bind(process);
process.emit = ((event: string | symbol, ...args: unknown[]) => {
  if (
    event === 'warning' &&
    args[0] instanceof Error &&
    args[0].name === 'ExperimentalWarning' &&
    args[0].message.includes('stripTypeScriptTypes')
  ) {
    return false;
  }
  return originalProcessEmit(event as never, ...(args as never[]));
}) as typeof process.emit;

const { createRequire, isBuiltin } = nodeModule;
const flushCompileCache = (
  nodeModule as typeof nodeModule & { readonly flushCompileCache?: () => void }
).flushCompileCache;
const stripTypeScriptTypes = (
  nodeModule as typeof nodeModule & {
    readonly stripTypeScriptTypes?: (code: string, options?: { readonly mode?: 'strip' }) => string;
  }
).stripTypeScriptTypes;
const port = parentPort;

let lazyTypeScript: Promise<typeof TypeScript> | undefined;
function loadTypeScript(): Promise<typeof TypeScript> {
  lazyTypeScript ??= import('typescript').then(
    (mod) => (mod.default ?? mod) as unknown as typeof TypeScript,
  );
  return lazyTypeScript;
}

// Worker-local content-addressed transpile LRU for reused workers within a pool.
const WORKER_TRANSPILE_CACHE_MAX_ENTRIES = 256;
const workerTranspileCache = new Map<string, string>();
function getWorkerTranspileCache(key: string): string | undefined {
  const value = workerTranspileCache.get(key);
  if (value === undefined) return undefined;
  workerTranspileCache.delete(key);
  workerTranspileCache.set(key, value);
  return value;
}
function setWorkerTranspileCache(key: string, outputText: string): void {
  workerTranspileCache.delete(key);
  workerTranspileCache.set(key, outputText);
  if (workerTranspileCache.size > WORKER_TRANSPILE_CACHE_MAX_ENTRIES) {
    const oldest = workerTranspileCache.keys().next().value;
    if (oldest !== undefined) workerTranspileCache.delete(oldest);
  }
}

let selectedPackage: { readonly name: string; readonly manifestPath: string } | undefined;
let capturedSources: Readonly<Record<string, string>> | undefined;
let capturedJsonInputs: CapturedJsonInputs | undefined;
let capturedTranspiles: readonly SnapshotTranspileText[] | undefined;
let completedTranspiles: SnapshotTranspileText[] = [];
let reliableTranspileRecipe: string | undefined;
function tryTranspileRecipe(): string | undefined {
  if (reliableTranspileRecipe !== undefined) return reliableTranspileRecipe;
  try {
    const workerBytes = createHash('sha256')
      .update(readFileSync(fileURLToPath(import.meta.url)))
      .digest('hex');
    const tsPackageBytes = createHash('sha256')
      .update(readFileSync(createRequire(import.meta.url).resolve('typescript/package.json')))
      .digest('hex');
    reliableTranspileRecipe = transpileTextDigest(
      JSON.stringify({
        version: 2,
        nodeVersion: process.versions.node,
        stripMode: typeof stripTypeScriptTypes === 'function' ? 'node-strip-v2' : 'ts-transpile-v1',
        tsPackageBytes,
        workerBytes,
        imports: 'after-type-erasure-static-reexport-and-single-literal-dynamic-v2',
      }),
    );
    return reliableTranspileRecipe;
  } catch {
    // Missing optional cache identity never changes the original cold compiler path.
    return undefined;
  }
}

type LoadedDefinition = {
  readonly schemaVersion?: unknown;
  readonly packageId?: unknown;
  readonly name?: unknown;
  readonly plugins?: unknown;
  readonly parameters?: unknown;
  readonly sceneComponents?: unknown;
  readonly runtime?: unknown;
  readonly build?: unknown;
};
// Forward undeclared fields so the main-thread validator refuses them exactly
// as it refuses the same module loaded in-process; a value that cannot cross
// the port is replaced by its type name.
function undeclaredFields(value: object): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(value)) {
    if (isScriptablePackField(key)) continue;
    try {
      fields[key] = structuredClone(field);
    } catch {
      fields[key] = typeof field;
    }
  }
  return fields;
}
let definition: LoadedDefinition | undefined;
let nextReadId = 0;
const reads = new Map<number, (value: unknown) => void>();

function serializableSceneComponents(value: unknown): unknown {
  if (!Array.isArray(value)) return undefined;
  return value.map((component) => {
    const candidate = component as { readonly name?: unknown; readonly fields?: unknown };
    const fields =
      candidate.fields !== null &&
      typeof candidate.fields === 'object' &&
      !Array.isArray(candidate.fields)
        ? Object.fromEntries(
            Object.entries(candidate.fields as Record<string, unknown>).map(([name, field]) => [
              name,
              typeof field === 'string' ? field : (field as { readonly type?: unknown })?.type,
            ]),
          )
        : undefined;
    return { name: candidate.name, fields };
  });
}

function resolveRelativeImport(importer: string, specifier: string): string | undefined {
  return relativeScriptableImportCandidates(importer, specifier).find((candidate) =>
    capturedSources === undefined || !Object.hasOwn(capturedSources, importer)
      ? existsSync(candidate) && statSync(candidate).isFile()
      : specifier.endsWith('?bytes')
        ? Object.hasOwn(capturedSources, `${candidate}?bytes`)
        : Object.hasOwn(capturedSources, candidate) ||
          (capturedJsonInputs !== undefined && Object.hasOwn(capturedJsonInputs, candidate)),
  );
}

function outputName(path: string): string {
  const digest = createHash('sha256').update(path).digest('hex').slice(0, 20);
  return `${digest}.mjs`;
}

function resolveBareImport(importer: string, specifier: string): string | undefined {
  const resolver = (
    import.meta as ImportMeta & {
      readonly resolve?: (specifier: string, parent?: string) => string;
    }
  ).resolve;
  if (resolver === undefined) return undefined;
  // Package ownership follows the original importer, including Engine domain
  // packages. Relocation must neither borrow the loader's dependencies nor
  // redirect a domain export into the Pack implementation's dependency graph.
  try {
    const binding = selectedPackage;
    const parent =
      binding !== undefined &&
      (specifier === binding.name || specifier.startsWith(`${binding.name}/`))
        ? binding.manifestPath
        : importer;
    const resolved = resolver(specifier, pathToFileURL(parent).href);
    if (resolved.startsWith('file:')) return fileURLToPath(resolved);
  } catch {
    // Resolution refusal remains a missing author edge with its original path.
  }
  return undefined;
}

/** A metadata load leaves dynamic imports of local modules uncompiled. */
const DEFERRED_IMPORT_PREFIX = '\0forgeax-deferred-import:';
const DEFERRED_IMPORT_MODULE = 'deferred-import.mjs';
const DEFERRED_IMPORT_FLAG = Symbol.for('forgeax.scriptablePack.deferredImport');

function resolvedModuleSpecifier(
  target: string,
  sources: ReadonlyMap<string, string>,
  loadId?: number | string,
): string {
  if (target.startsWith(DEFERRED_IMPORT_PREFIX)) {
    const id = createHash('sha256').update(target).digest('hex').slice(0, 20);
    return `./${DEFERRED_IMPORT_MODULE}?import=${id}${loadId === undefined ? '' : `&load=${loadId}`}`;
  }
  if (sources.has(target))
    return `./${outputName(target)}${loadId === undefined ? '' : `?load=${loadId}`}`;
  return pathToFileURL(target).href;
}

/** Admit serialized transpile entries before the compiler looks up derived text. */
function capturedTranspileCache(): ReadonlyMap<string, unknown> {
  const cache = new Map<string, unknown>();
  if (Array.isArray(capturedTranspiles))
    for (const entry of capturedTranspiles)
      if (entry !== null && typeof entry === 'object' && typeof entry.key === 'string')
        cache.set(entry.key, entry);
  return cache;
}

/** Materialize captured bytes, raw text, or JSON as a data-only module. */
function compileDataModule(path: string, outputRoot: string): string | undefined {
  if (path.endsWith('?bytes')) {
    const sourcePath = path.slice(0, -6);
    const encoded = capturedSources?.[path];
    if (capturedSources !== undefined && encoded === undefined)
      throw new Error(`Binary resource absent from captured source: ${sourcePath}`);
    const bytes = encoded === undefined ? readFileSync(sourcePath) : Buffer.from(encoded, 'base64');
    const dataName = `${outputName(path)}.bin`;
    writeFileSync(join(outputRoot, dataName), bytes);
    return `import { readFileSync } from 'node:fs';\nexport default new Uint8Array(readFileSync(new URL('./${dataName}', import.meta.url)));\n`;
  }
  const captured = capturedJsonModule(path, capturedJsonInputs, outputRoot, outputName(path));
  if (captured !== undefined) return captured;
  if (path.endsWith('?raw')) {
    const sourcePath = path.slice(0, -4);
    const text = capturedSources?.[sourcePath] ?? readFileSync(sourcePath, 'utf8');
    return `export default ${JSON.stringify(text)};`;
  }
  if (extname(path) !== '.json') return undefined;
  const source = capturedSources?.[path] ?? readFileSync(path, 'utf8');
  // JSON is data, not TypeScript. Parsing preserves own __proto__ keys.
  const json = JSON.stringify(JSON.parse(source));
  // Keep bulk data out of the module's retained JavaScript source. Read
  // only this captured compile artifact, never the live author file.
  const dataName = `${outputName(path)}.json`;
  writeFileSync(join(outputRoot, dataName), json);
  return `import { readFileSync } from 'node:fs';\nexport default JSON.parse(readFileSync(new URL('./${dataName}', import.meta.url), 'utf8'));\n`;
}

interface AcornNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}

interface AcornImportAttribute extends AcornNode {
  readonly key: AcornNode & { readonly name?: string; readonly value?: unknown };
  readonly value: AcornNode & { readonly value?: unknown };
}

interface ImportSite {
  readonly specifier: string;
  readonly dynamic: boolean;
  readonly start: number;
  readonly end: number;
  readonly statementEnd?: number;
  readonly attributes?: readonly AcornImportAttribute[];
}

function isAcornNode(value: unknown): value is AcornNode {
  return (
    value !== null &&
    typeof value === 'object' &&
    typeof (value as { readonly type?: unknown }).type === 'string' &&
    typeof (value as { readonly start?: unknown }).start === 'number'
  );
}

function collectPatternBindings(pattern: unknown, out: Set<string>): void {
  if (!isAcornNode(pattern)) return;
  switch (pattern.type) {
    case 'Identifier':
      if (typeof pattern.name === 'string') out.add(pattern.name);
      break;
    case 'AssignmentPattern':
      collectPatternBindings(pattern.left, out);
      break;
    case 'RestElement':
      collectPatternBindings(pattern.argument, out);
      break;
    case 'ArrayPattern':
      if (Array.isArray(pattern.elements)) {
        for (const el of pattern.elements) collectPatternBindings(el, out);
      }
      break;
    case 'ObjectPattern':
      if (Array.isArray(pattern.properties)) {
        for (const prop of pattern.properties) {
          if (!isAcornNode(prop)) continue;
          if (prop.type === 'RestElement') collectPatternBindings(prop.argument, out);
          else if (prop.type === 'Property') collectPatternBindings(prop.value, out);
        }
      }
      break;
  }
}

function pushPatternExpressions(pattern: unknown, stack: AcornNode[]): void {
  if (!isAcornNode(pattern)) return;
  switch (pattern.type) {
    case 'AssignmentPattern':
      if (isAcornNode(pattern.right)) stack.push(pattern.right);
      pushPatternExpressions(pattern.left, stack);
      break;
    case 'RestElement':
      pushPatternExpressions(pattern.argument, stack);
      break;
    case 'ArrayPattern':
      if (Array.isArray(pattern.elements)) {
        for (const el of pattern.elements) pushPatternExpressions(el, stack);
      }
      break;
    case 'ObjectPattern':
      if (Array.isArray(pattern.properties)) {
        for (const prop of pattern.properties) {
          if (!isAcornNode(prop)) continue;
          if (prop.type === 'RestElement') pushPatternExpressions(prop.argument, stack);
          else if (prop.type === 'Property') {
            if (prop.computed === true && isAcornNode(prop.key)) stack.push(prop.key);
            pushPatternExpressions(prop.value, stack);
          }
        }
      }
      break;
  }
}

function extractImportAttributeKey(attr: AcornImportAttribute): string | undefined {
  if (attr.key.type === 'Identifier' && typeof attr.key.name === 'string') return attr.key.name;
  if (attr.key.type === 'Literal' && typeof attr.key.value === 'string') return attr.key.value;
  return undefined;
}

interface AnalyzedJsModule {
  readonly sites: readonly ImportSite[];
  readonly needsTypeScriptFallback: boolean;
}

function extractStaticImportSite(stmt: AcornNode): ImportSite | undefined {
  const specNode = stmt.source;
  if (!isAcornNode(specNode) || specNode.type !== 'Literal' || typeof specNode.value !== 'string') {
    return undefined;
  }
  const attributes = Array.isArray(stmt.attributes)
    ? (stmt.attributes as readonly AcornImportAttribute[])
    : undefined;
  return {
    specifier: specNode.value,
    dynamic: false,
    start: specNode.start,
    end: specNode.end,
    ...(attributes !== undefined && attributes.length > 0
      ? { statementEnd: stmt.end, attributes }
      : {}),
  };
}

function registerTopLevelDeclaration(
  decl: unknown,
  topLevelDeclared: Set<string> | undefined,
): void {
  if (topLevelDeclared === undefined || !isAcornNode(decl)) return;
  if (
    (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration') &&
    isAcornNode(decl.id) &&
    typeof decl.id.name === 'string'
  ) {
    topLevelDeclared.add(decl.id.name);
    return;
  }
  if (decl.type === 'VariableDeclaration' && Array.isArray(decl.declarations)) {
    for (const declarator of decl.declarations) {
      if (isAcornNode(declarator)) collectPatternBindings(declarator.id, topLevelDeclared);
    }
  }
}

function collectSpecifierLocalNames(specifiers: unknown): string[] {
  const names: string[] = [];
  if (!Array.isArray(specifiers)) return names;
  for (const spec of specifiers) {
    if (isAcornNode(spec) && isAcornNode(spec.local) && typeof spec.local.name === 'string') {
      names.push(spec.local.name);
    }
  }
  return names;
}

interface TopLevelModuleState {
  readonly sites: ImportSite[];
  readonly topLevelDeclared: Set<string> | undefined;
  readonly importedBindings: string[];
  readonly localReExports: string[];
  readonly referencedIdentifiers: Set<string> | undefined;
  readonly stack: AcornNode[];
  hasErasedSpecifierList: boolean;
}

function hasEmptyBraceSpecifiers(
  stmt: AcornNode,
  site: ImportSite,
  source: string,
  requireBraces: boolean,
): boolean {
  if (!Array.isArray(stmt.specifiers) || stmt.specifiers.length > 0) return false;
  return !requireBraces || source.slice(stmt.start, site.start).includes('{');
}

function collectTopLevelStatement(
  stmt: AcornNode,
  state: TopLevelModuleState,
  checkBindings: boolean,
  source: string,
): void {
  if (stmt.type === 'ImportDeclaration') {
    const site = extractStaticImportSite(stmt);
    if (site !== undefined) {
      state.sites.push(site);
      if (checkBindings && hasEmptyBraceSpecifiers(stmt, site, source, true)) {
        state.hasErasedSpecifierList = true;
      }
    }
    if (checkBindings) {
      for (const name of collectSpecifierLocalNames(stmt.specifiers)) {
        state.importedBindings.push(name);
        state.topLevelDeclared?.add(name);
      }
    }
    return;
  }
  if (stmt.type === 'ExportAllDeclaration') {
    const site = extractStaticImportSite(stmt);
    if (site !== undefined) state.sites.push(site);
    return;
  }
  if (stmt.type === 'ExportNamedDeclaration') {
    const site = extractStaticImportSite(stmt);
    if (site !== undefined) {
      state.sites.push(site);
      if (checkBindings && hasEmptyBraceSpecifiers(stmt, site, source, false)) {
        state.hasErasedSpecifierList = true;
      }
      return;
    }
    if (stmt.declaration !== null && isAcornNode(stmt.declaration)) {
      registerTopLevelDeclaration(stmt.declaration, state.topLevelDeclared);
      state.stack.push(stmt.declaration);
      return;
    }
    if (checkBindings) {
      for (const name of collectSpecifierLocalNames(stmt.specifiers)) {
        state.localReExports.push(name);
        state.referencedIdentifiers?.add(name);
      }
    }
    return;
  }
  if (stmt.type === 'ExportDefaultDeclaration') {
    registerTopLevelDeclaration(stmt.declaration, state.topLevelDeclared);
    if (isAcornNode(stmt.declaration)) state.stack.push(stmt.declaration);
    return;
  }
  registerTopLevelDeclaration(stmt, state.topLevelDeclared);
  state.stack.push(stmt);
}

function visitImportExpressionNode(node: AcornNode, stack: AcornNode[], sites: ImportSite[]): void {
  const specNode = node.source;
  if (
    node.options == null &&
    isAcornNode(specNode) &&
    specNode.type === 'Literal' &&
    typeof specNode.value === 'string'
  ) {
    sites.push({
      specifier: specNode.value,
      dynamic: true,
      start: specNode.start,
      end: specNode.end,
    });
  } else if (isAcornNode(specNode)) {
    stack.push(specNode);
  }
  if (isAcornNode(node.options)) stack.push(node.options);
}

function pushBindingTarget(target: unknown, stack: AcornNode[], checkBindings: boolean): void {
  if (checkBindings) pushPatternExpressions(target, stack);
  else if (isAcornNode(target)) stack.push(target);
}

function pushScopedChildren(node: AcornNode, stack: AcornNode[], checkBindings: boolean): boolean {
  if (node.type === 'VariableDeclarator') {
    pushBindingTarget(node.id, stack, checkBindings);
    if (isAcornNode(node.init)) stack.push(node.init);
    return true;
  }
  if (
    node.type === 'FunctionDeclaration' ||
    node.type === 'FunctionExpression' ||
    node.type === 'ArrowFunctionExpression'
  ) {
    if (Array.isArray(node.params)) {
      for (const param of node.params) pushBindingTarget(param, stack, checkBindings);
    }
    if (isAcornNode(node.body)) stack.push(node.body);
    return true;
  }
  if (node.type === 'ClassDeclaration' || node.type === 'ClassExpression') {
    if (isAcornNode(node.superClass)) stack.push(node.superClass);
    if (isAcornNode(node.body)) stack.push(node.body);
    return true;
  }
  if (node.type === 'CatchClause') {
    pushBindingTarget(node.param, stack, checkBindings);
    if (isAcornNode(node.body)) stack.push(node.body);
    return true;
  }
  return false;
}

function pushPropertyOrMemberChildren(node: AcornNode, stack: AcornNode[]): boolean {
  if (node.type === 'MemberExpression') {
    if (isAcornNode(node.object)) stack.push(node.object);
    if (node.computed === true && isAcornNode(node.property)) stack.push(node.property);
    return true;
  }
  if (
    node.type === 'Property' ||
    node.type === 'MethodDefinition' ||
    node.type === 'PropertyDefinition'
  ) {
    if (node.computed === true && isAcornNode(node.key)) stack.push(node.key);
    if (isAcornNode(node.value)) stack.push(node.value);
    return true;
  }
  if (node.type === 'LabeledStatement') {
    if (isAcornNode(node.body)) stack.push(node.body);
    return true;
  }
  return false;
}

const SKIPPED_AST_LEAF_TYPES = new Set([
  'BreakStatement',
  'ContinueStatement',
  'ImportDeclaration',
  'ExportSpecifier',
  'Literal',
  'MetaProperty',
  'PrivateIdentifier',
]);

function pushGenericAstChildren(node: AcornNode, stack: AcornNode[]): void {
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'loc') continue;
    const value = node[key];
    if (isAcornNode(value)) {
      stack.push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (isAcornNode(item)) stack.push(item);
      }
    }
  }
}

function visitAstWalkNode(
  node: AcornNode,
  state: TopLevelModuleState,
  checkBindings: boolean,
): void {
  if (node.type === 'ImportExpression') {
    visitImportExpressionNode(node, state.stack, state.sites);
    return;
  }
  if (node.type === 'Identifier') {
    if (state.referencedIdentifiers !== undefined && typeof node.name === 'string') {
      state.referencedIdentifiers.add(node.name);
    }
    return;
  }
  if (SKIPPED_AST_LEAF_TYPES.has(node.type)) return;
  if (pushPropertyOrMemberChildren(node, state.stack)) return;
  if (pushScopedChildren(node, state.stack, checkBindings)) return;
  pushGenericAstChildren(node, state.stack);
}

function hasUnresolvedTypeBindings(state: TopLevelModuleState, checkBindings: boolean): boolean {
  if (
    !checkBindings ||
    state.referencedIdentifiers === undefined ||
    state.topLevelDeclared === undefined
  ) {
    return false;
  }
  if (state.hasErasedSpecifierList) return true;
  if (state.importedBindings.some((name) => !state.referencedIdentifiers?.has(name))) return true;
  return state.localReExports.some((name) => !state.topLevelDeclared?.has(name));
}

/**
 * Parse ESM JavaScript once with Acorn to extract every static import/re-export
 * and single-literal dynamic `import(...)` span. When `checkBindings` is true
 * (after `stripTypeScriptTypes`), also detect unreferenced import bindings or
 * undeclared local re-exports so non-`verbatimModuleSyntax` type-only imports
 * cleanly fall back to `ts.transpileModule`.
 */
function analyzeJsModule(source: string, checkBindings: boolean): AnalyzedJsModule {
  const program = acorn.parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    allowHashBang: true,
  }) as unknown as AcornNode & { readonly body: readonly AcornNode[] };

  const state: TopLevelModuleState = {
    sites: [],
    topLevelDeclared: checkBindings ? new Set<string>() : undefined,
    importedBindings: [],
    localReExports: [],
    referencedIdentifiers: checkBindings ? new Set<string>() : undefined,
    stack: [],
    hasErasedSpecifierList: false,
  };

  for (const stmt of program.body) collectTopLevelStatement(stmt, state, checkBindings, source);
  while (state.stack.length > 0) {
    const node = state.stack.pop();
    if (node !== undefined) visitAstWalkNode(node, state, checkBindings);
  }
  return {
    sites: state.sites,
    needsTypeScriptFallback: hasUnresolvedTypeBindings(state, checkBindings),
  };
}

function createSyntaxAuthoringError(
  path: string,
  diagnosticMessage: string,
  line: number | undefined,
  column: number | undefined,
  formattedDiagnostic?: string,
): PackAuthoringError {
  const location = line !== undefined && column !== undefined ? `${path}:${line}:${column}` : path;
  const diagnostic =
    formattedDiagnostic ??
    `ScriptablePack TypeScript transpile failed for ${path}: ${location}: ${diagnosticMessage}`;
  return {
    code: 'pack-source-syntax-error',
    expected: 'valid TypeScript syntax in Pack source module',
    hint: `fix the TypeScript syntax error at ${location}, then retry`,
    detail: {
      filePath: path,
      sourcePath: path,
      phase: 'module-load',
      reason: 'syntax-error',
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      diagnostic,
      diagnosticMessage,
    },
  };
}

function formatAcornSyntaxError(path: string, error: unknown): PackAuthoringError {
  const syntax = error as {
    readonly message?: unknown;
    readonly loc?: { readonly line?: unknown; readonly column?: unknown };
  };
  const message = typeof syntax?.message === 'string' ? syntax.message : String(error);
  const line = typeof syntax?.loc?.line === 'number' ? syntax.loc.line : undefined;
  const column = typeof syntax?.loc?.column === 'number' ? syntax.loc.column + 1 : undefined;
  return createSyntaxAuthoringError(path, message, line, column);
}

async function transpileWithTypeScript(path: string, source: string): Promise<string> {
  const ts = await loadTypeScript();
  const transpiled = ts.transpileModule(source, {
    fileName: path,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      isolatedModules: true,
      sourceMap: false,
    },
    reportDiagnostics: true,
  });
  const errors =
    transpiled.diagnostics?.filter(
      (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
    ) ?? [];
  if (errors.length > 0) {
    const first = errors[0];
    const firstPos = first?.file?.getLineAndCharacterOfPosition(first.start ?? 0);
    const firstLine = firstPos === undefined ? undefined : firstPos.line + 1;
    const firstColumn = firstPos === undefined ? undefined : firstPos.character + 1;
    const firstMessage =
      first === undefined
        ? 'TypeScript syntax error'
        : ts.flattenDiagnosticMessageText(first.messageText, '\n');
    const formatted = `ScriptablePack TypeScript transpile failed for ${path}: ${errors
      .map((diagnostic) => {
        const position = diagnostic.file?.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
        const location =
          position === undefined ? path : `${path}:${position.line + 1}:${position.character + 1}`;
        return `${location}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')}`;
      })
      .join('; ')}`;
    throw createSyntaxAuthoringError(path, firstMessage, firstLine, firstColumn, formatted);
  }
  return transpiled.outputText;
}

/**
 * Fast-path TypeScript stripping using Node's built-in `stripTypeScriptTypes`
 * plus Acorn validation. Falls back to lazy-loaded `ts.transpileModule` for
 * enums, namespaces, parameter properties, decorators, JSX, non-`verbatimModuleSyntax`
 * type-only imports, older Node runtimes, or syntax errors (for crisp TS diagnostics).
 */
async function transpileAndAnalyzeModule(
  path: string,
  source: string,
): Promise<{ readonly outputText: string; readonly sites: readonly ImportSite[] }> {
  const ext = extname(path);
  const isPlainJs = ext === '.js' || ext === '.mjs' || ext === '.cjs';
  const canStrip =
    !isPlainJs && ext !== '.tsx' && ext !== '.jsx' && typeof stripTypeScriptTypes === 'function';

  if (isPlainJs) {
    try {
      const analyzed = analyzeJsModule(source, false);
      return { outputText: source, sites: analyzed.sites };
    } catch {
      // Fall through to TypeScript transpile for crisp diagnostics.
    }
  } else if (canStrip) {
    try {
      const stripped = stripTypeScriptTypes(source, { mode: 'strip' });
      const analyzed = analyzeJsModule(stripped, true);
      if (!analyzed.needsTypeScriptFallback) {
        return { outputText: stripped, sites: analyzed.sites };
      }
    } catch {
      // Unsupported syntax (enum/namespace/decorators/param-properties) or syntax error:
      // fall back to TypeScript for full transform or structured diagnostics.
    }
  }

  const outputText = await transpileWithTypeScript(path, source);
  try {
    const analyzed = analyzeJsModule(outputText, false);
    return { outputText, sites: analyzed.sites };
  } catch (error) {
    throw formatAcornSyntaxError(path, error);
  }
}

function rewriteImportSpans(
  source: string,
  sites: readonly ImportSite[],
  replacements: ReadonlyMap<string, string>,
  sources: ReadonlyMap<string, string>,
  loadId?: number | string,
): string {
  const edits: { readonly start: number; readonly end: number; readonly text: string }[] = [];
  for (const site of sites) {
    const target = replacements.get(site.specifier);
    if (target === undefined) continue;
    const rewrittenSpecifier = JSON.stringify(resolvedModuleSpecifier(target, sources, loadId));
    if (
      !site.dynamic &&
      site.attributes !== undefined &&
      site.attributes.length > 0 &&
      site.statementEnd !== undefined &&
      sources.has(target) &&
      extname(target) === '.json'
    ) {
      // Captured JSON is emitted as a JavaScript module. Keep unrelated
      // attributes observable, but remove the native JSON format claim.
      const remaining = site.attributes.filter(
        (attribute) =>
          !(extractImportAttributeKey(attribute) === 'type' && attribute.value.value === 'json'),
      );
      if (remaining.length !== site.attributes.length) {
        const suffix = source.slice(site.end, site.statementEnd);
        const semicolon = suffix.trimEnd().endsWith(';') ? ';' : '';
        const text =
          remaining.length === 0
            ? `${rewrittenSpecifier}${semicolon}`
            : `${rewrittenSpecifier} with { ${remaining.map((attr) => source.slice(attr.start, attr.end)).join(', ')} }${semicolon}`;
        edits.push({ start: site.start, end: site.statementEnd, text });
        continue;
      }
    }
    edits.push({ start: site.start, end: site.end, text: rewrittenSpecifier });
  }
  if (edits.length === 0) return source;
  edits.sort((a, b) => a.start - b.start);
  const chunks: string[] = [];
  let cursor = 0;
  for (const edit of edits) {
    chunks.push(source.slice(cursor, edit.start), edit.text);
    cursor = edit.end;
  }
  chunks.push(source.slice(cursor));
  return chunks.join('');
}

function parseCachedJsSites(path: string, outputText: string): readonly ImportSite[] {
  try {
    return analyzeJsModule(outputText, false).sites;
  } catch (error) {
    throw formatAcornSyntaxError(path, error);
  }
}

async function compileSingleSourceModule(
  path: string,
  source: string,
  transpileRecipeDigest: string | undefined,
  wireCache: ReadonlyMap<string, unknown>,
): Promise<{ readonly outputText: string; readonly sites: readonly ImportSite[] }> {
  const sourceDigest = transpileTextDigest(source);
  const cacheKey =
    transpileRecipeDigest === undefined
      ? undefined
      : snapshotTranspileKey(path, sourceDigest, transpileRecipeDigest);
  const wireCandidate = cacheKey === undefined ? undefined : wireCache.get(cacheKey);
  if (
    transpileRecipeDigest !== undefined &&
    validSnapshotTranspileText(wireCandidate, path, source, transpileRecipeDigest)
  ) {
    return {
      outputText: wireCandidate.outputText,
      sites: parseCachedJsSites(path, wireCandidate.outputText),
    };
  }
  // Only consult the worker-local cache when no wire entry failed validation.
  const workerKey =
    wireCandidate === undefined && transpileRecipeDigest !== undefined
      ? `${sourceDigest}\0${transpileRecipeDigest}`
      : undefined;
  const workerHit = workerKey === undefined ? undefined : getWorkerTranspileCache(workerKey);
  if (workerHit !== undefined) {
    return { outputText: workerHit, sites: parseCachedJsSites(path, workerHit) };
  }
  const compiled = await transpileAndAnalyzeModule(path, source);
  if (workerKey !== undefined) setWorkerTranspileCache(workerKey, compiled.outputText);
  return compiled;
}

function resolveModuleImportSites(
  path: string,
  sites: readonly ImportSite[],
  staticOnly: boolean,
  pending: string[],
): ReadonlyMap<string, string> {
  const resolvedImports = new Map<string, string>();
  for (const { specifier, dynamic } of sites) {
    const resolved = specifier.startsWith('.')
      ? resolveRelativeImport(path, specifier)
      : resolveBareImport(path, specifier);
    // Node builtins are valid native specifiers. Every other surviving
    // import must resolve from its authored importer before relocation.
    if (resolved === undefined && !isBuiltin(specifier)) {
      throw {
        code: 'pack-module-not-found',
        expected: 'a runtime module resolvable from the original Pack source',
        hint: 'Correct the import relative to detail.sourcePath, or install the named package in the project, then rebuild.',
        detail: { sourcePath: path, specifier },
      } satisfies PackAuthoringError;
    }
    if (resolved === undefined) continue;
    const target = /\?(?:raw|bytes)$/.test(specifier)
      ? `${resolved}${specifier.slice(specifier.lastIndexOf('?'))}`
      : resolved;
    const local = specifier.startsWith('.') || /\.(?:ts|tsx|mts|cts)$/.test(target);
    if (staticOnly && dynamic && local) {
      // Definition metadata cannot depend on a module that is only imported on
      // demand; a static import of the same specifier keeps the compiled module.
      if (!resolvedImports.has(specifier)) {
        resolvedImports.set(specifier, DEFERRED_IMPORT_PREFIX + target);
      }
      continue;
    }
    resolvedImports.set(specifier, target);
    if (local) pending.push(target);
  }
  return resolvedImports;
}

function emitCompiledClosure(
  sources: ReadonlyMap<string, string>,
  siteLists: ReadonlyMap<string, readonly ImportSite[]>,
  imports: ReadonlyMap<string, ReadonlyMap<string, string>>,
  outputRoot: string,
  loadId: number | string | undefined,
  staticOnly: boolean,
): void {
  if (staticOnly) {
    writeFileSync(
      join(outputRoot, DEFERRED_IMPORT_MODULE),
      `globalThis[Symbol.for('forgeax.scriptablePack.deferredImport')] = true;\nthrow new Error('ScriptablePack metadata load deferred this dynamic import');\n`,
    );
  }
  // Final membership keeps bare and relative aliases of one compiled file on
  // the same module instance. Rewrite import specifiers directly via Acorn spans.
  for (const [path, source] of sources) {
    const replacements = imports.get(path);
    const sites = siteLists.get(path);
    const emitted =
      replacements === undefined ||
      replacements.size === 0 ||
      sites === undefined ||
      sites.length === 0
        ? source
        : rewriteImportSpans(source, sites, replacements, sources, loadId);
    writeFileSync(join(outputRoot, outputName(path)), emitted);
  }
}

/**
 * Compile the trusted local module closure into one disposable ESM directory
 * before importing it. Bare package imports are resolved by Node from the
 * original source module and rewritten to their canonical file URL; relative
 * imports are rewritten to the compiled closure by identity. This keeps
 * unrelated nested node_modules directories (for example Vite's cache) from
 * changing package resolution.
 */
async function compileModuleClosure(
  entryPath: string,
  outputRoot: string,
  loadId?: number | string,
  staticOnly = false,
): Promise<string> {
  const pending = [resolve(entryPath)];
  const sources = new Map<string, string>();
  const siteLists = new Map<string, readonly ImportSite[]>();
  const imports = new Map<string, ReadonlyMap<string, string>>();
  const transpileRecipeDigest = capturedTranspiles === undefined ? undefined : tryTranspileRecipe();
  const cache = capturedTranspileCache();
  while (pending.length > 0) {
    const path = pending.pop();
    if (path === undefined || sources.has(path)) continue;
    const dataModule = compileDataModule(path, outputRoot);
    if (dataModule !== undefined) {
      sources.set(path, dataModule);
      continue;
    }
    const source = capturedSources?.[path] ?? readFileSync(path, 'utf8');
    const { outputText, sites } = await compileSingleSourceModule(
      path,
      source,
      transpileRecipeDigest,
      cache,
    );
    const resolvedImports = resolveModuleImportSites(path, sites, staticOnly, pending);
    if (transpileRecipeDigest !== undefined && capturedSources?.[path] !== undefined) {
      completedTranspiles.push(
        snapshotTranspileText(path, source, transpileRecipeDigest, outputText),
      );
    }
    sources.set(path, outputText);
    siteLists.set(path, sites);
    imports.set(path, resolvedImports);
  }
  emitCompiledClosure(sources, siteLists, imports, outputRoot, loadId, staticOnly);
  return join(outputRoot, outputName(resolve(entryPath)));
}

function validateRuntimeExport(runtime: unknown, namespace: Readonly<Record<string, unknown>>) {
  if (runtime === null || typeof runtime !== 'object' || !('export' in runtime)) return;
  const named = runtime.export;
  if (typeof named !== 'string') return;
  const generator = namespace[named];
  if (typeof generator !== 'function')
    throw new TypeError(`Pack runtime export "${named}" must be a function`);
}

function resolveSelectedPackageBinding(
  binding: ScriptablePackLoadTask['packageBinding'],
): { readonly name: string; readonly manifestPath: string } | undefined {
  if (binding === undefined) return undefined;
  const manifestPath = join(binding.root, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
    name?: unknown;
    exports?: unknown;
  };
  if (manifest.name !== binding.name || manifest.exports == null) {
    throw new Error('Selected authored package must declare its bound name and exports');
  }
  return { name: binding.name, manifestPath };
}

function serializeLoadedDefinition(
  loadedDefinition: LoadedDefinition | undefined,
): Record<string, unknown> | undefined {
  if (loadedDefinition === undefined) return undefined;
  return {
    schemaVersion: loadedDefinition.schemaVersion,
    packageId: loadedDefinition.packageId,
    ...(loadedDefinition.name === undefined ? {} : { name: loadedDefinition.name }),
    ...(loadedDefinition.plugins === undefined ? {} : { plugins: loadedDefinition.plugins }),
    ...(loadedDefinition.parameters === undefined
      ? {}
      : { parameters: loadedDefinition.parameters }),
    ...(loadedDefinition.runtime === undefined ? {} : { runtime: loadedDefinition.runtime }),
    ...(loadedDefinition.sceneComponents === undefined
      ? {}
      : { sceneComponents: serializableSceneComponents(loadedDefinition.sceneComponents) }),
    ...undeclaredFields(loadedDefinition),
  };
}

async function importTaskClosure(
  task: ScriptablePackLoadTask,
  compiled: boolean,
): Promise<Readonly<Record<string, unknown>>> {
  const importOnce = async (loadKey: number | string, staticOnly: boolean) => {
    const executablePath = compiled
      ? await compileModuleClosure(task.sourcePath, task.compileRoot, loadKey, staticOnly)
      : task.sourcePath;
    return (await import(`${pathToFileURL(executablePath).href}?load=${loadKey}`)) as Readonly<
      Record<string, unknown>
    >;
  };
  if (!compiled || task.staticOnly !== true) return importOnce(task.loadId, false);
  const flags = globalThis as unknown as Record<symbol, unknown>;
  delete flags[DEFERRED_IMPORT_FLAG];
  let loaded: Readonly<Record<string, unknown>> | undefined;
  try {
    loaded = await importOnce(task.loadId, true);
  } catch {
    loaded = undefined;
  }
  // Evaluation that touched an on-demand module (even if it caught the
  // failure) or failed for any reason gets the complete closure instead.
  if (flags[DEFERRED_IMPORT_FLAG] === true) loaded = undefined;
  delete flags[DEFERRED_IMPORT_FLAG];
  return loaded ?? importOnce(`${task.loadId}-full`, false);
}

async function loadDefinition(task: ScriptablePackLoadTask): Promise<void> {
  selectedPackage = resolveSelectedPackageBinding(task.packageBinding);
  capturedSources = task.sources;
  capturedJsonInputs = task.jsonInputs;
  capturedTranspiles = task.transpiles;
  completedTranspiles = [];
  definition = undefined;
  reads.clear();
  try {
    const compiled = SCRIPTABLE_SOURCE_EXTENSIONS.includes(
      extname(task.sourcePath) as (typeof SCRIPTABLE_SOURCE_EXTENSIONS)[number],
    );
    const loaded = await importTaskClosure(task, compiled);
    definition = loaded.default as LoadedDefinition | undefined;
    validateRuntimeExport(definition?.runtime, loaded);
    // Preserve only Node's validated bytecode for the next fresh Worker. The
    // module graph and its retained values still die at the existing task fence.
    try {
      flushCompileCache?.();
    } catch {
      // Optional compile-cache I/O must not change the current source result.
    }
    const loadedDefinition = definition;
    if (task.metadataOnly === true) {
      // Metadata loads never invoke build(); release the definition immediately
      // so a persistent worker retains no closure-owned default export.
      definition = undefined;
    }
    port.postMessage({
      kind: 'loaded',
      ...(capturedTranspiles === undefined ? {} : { transpiles: completedTranspiles }),
      ...(task.loadId === undefined ? {} : { loadId: task.loadId }),
      heapUsedBytes: process.memoryUsage().heapUsed,
      definition: serializeLoadedDefinition(loadedDefinition),
    });
  } finally {
    // postMessage has already cloned the derived text for the host snapshot.
    // Build and delayed imports use the compiled closure on disk, not these
    // load-only strings.
    capturedSources = undefined;
    capturedJsonInputs = undefined;
    capturedTranspiles = undefined;
    completedTranspiles = [];
  }
}

function workerBuildContext(buildId: number, payload: unknown) {
  const context =
    payload !== null && typeof payload === 'object'
      ? (payload as Partial<SerializedScriptablePackBuildContext>)
      : undefined;
  return {
    ...(Array.isArray(context?.packageId)
      ? { packageId: new Uint8Array(context.packageId as number[]) }
      : {}),
    ...(context?.values === undefined ? {} : { values: context.values }),
    readByGuid(guid: Uint8Array): Promise<unknown> {
      const readId = nextReadId++;
      port.postMessage({ kind: 'asset-read', buildId, readId, guid });
      return new Promise((resolve) => reads.set(readId, resolve));
    },
  };
}

async function handleMessage(message: unknown): Promise<void> {
  if (message === null || typeof message !== 'object') return;
  const value = message as Record<string, unknown>;
  if (value.kind === 'asset-result' && typeof value.readId === 'number') {
    reads.get(value.readId)?.(value.result);
    reads.delete(value.readId);
    return;
  }
  if (
    value.kind === 'load' &&
    typeof value.sourcePath === 'string' &&
    typeof value.compileRoot === 'string' &&
    typeof value.loadId === 'number'
  ) {
    try {
      await loadDefinition(value as unknown as ScriptablePackLoadTask);
    } catch (error) {
      port.postMessage({ kind: 'load-threw', loadId: value.loadId, error: projectFailure(error) });
    }
    return;
  }
  if (value.kind !== 'build' || typeof value.buildId !== 'number') return;
  if (typeof definition?.build !== 'function') {
    port.postMessage({
      kind: 'build-result',
      buildId: value.buildId,
      result: { ok: false, error: { message: 'default export has no build function' } },
    });
    return;
  }
  try {
    const result = await definition.build(workerBuildContext(value.buildId, value.context));
    if (
      result !== null &&
      typeof result === 'object' &&
      'ok' in result &&
      result.ok &&
      'value' in result &&
      result.value !== null &&
      typeof result.value === 'object'
    ) {
      for (const output of Object.values(result.value)) {
        if (
          output !== null &&
          typeof output === 'object' &&
          'kind' in output &&
          output.kind === 'plugin'
        ) {
          const validated = validatePluginAssetSource(output);
          if (!validated.ok) throw validated.error;
        }
      }
    }
    port.postMessage({
      kind: 'build-result',
      buildId: value.buildId,
      heapUsedBytes: process.memoryUsage().heapUsed,
      result:
        result !== null && typeof result === 'object' && 'ok' in result && !result.ok
          ? { ...result, error: projectFailure(result.error) }
          : result,
    });
  } catch (error) {
    port.postMessage({ kind: 'build-threw', buildId: value.buildId, error: projectFailure(error) });
  } finally {
    // Each worker task runs at most one build; release the definition and any
    // pending read map entries before returning the worker to the pool.
    definition = undefined;
    reads.clear();
  }
}

port.on('message', (message: unknown) => {
  void handleMessage(message);
});
