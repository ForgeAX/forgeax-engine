import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, posix, relative, resolve } from 'node:path';
import type { HostRootDescriptor } from '@forgeax/engine-devkit/host/protocol';
import { resolvePluginProgram } from '@forgeax/engine-import';
import { lowerPluginToolContract } from '@forgeax/engine-pack/source';
import {
  defineToolCommandContract,
  type ToolCommandContract,
  type ToolCommandDeclaration,
} from '@forgeax/engine-tool-runtime';
import type {
  PluginAssetDefinition,
  PluginBuildTarget,
  RuntimeAssetBinding,
} from '@forgeax/engine-types';
import { sha256 } from '@forgeax/engine-types';
import type { PluginPack } from '@forgeax/engine-vite-plugin-pack';
import MagicString from 'magic-string';
import ts from 'typescript';
import { build, normalizePath, type Plugin, type ResolvedConfig } from 'vite';
import {
  filesystemPathKey,
  filesystemPathRelative,
  filesystemPathSegments,
  isFilesystemPathWithin,
} from '../filesystem-path.js';
import { BROWSER_BUILD_TARGET } from '../host/browser-target.js';
import { discoverProjectTools, type ProjectToolBinding } from '../tools/project-tools.js';
import {
  type ExecutionWorkerEntriesApi,
  engineCapabilityMeta,
  executionWorkerEntriesName,
} from './execution-workers.js';
import { literalMarkerSpans } from './module-specifiers.js';
import { runtimeProgramIdentity } from './pack-program-imports.js';
import {
  assertPluginSourceInputs,
  assertPluginSourceRevision,
  capturePluginProgramInputs,
  hasPluginSourceInput,
  type PluginSourceInventory,
  type PluginSourceRecord,
  pluginAssetClosure,
} from './plugin-assets.js';
import { BrowserPluginProgramArchive } from './plugin-programs-browser.js';
import {
  captureDevPluginPrograms,
  devProgramSession,
  devProgramSessionQuery,
  invalidateDevProgramImmutableCache,
  isImmutableDevProgramModuleId,
  isVitePrebundledDepModuleId,
  markDevProgramResources,
  normalizeDevProgramUrl,
  withDevProgramSession,
} from './plugin-programs-dev.js';

export const pluginRuntimeQuery = '?forgeax-plugin-runtime';
const prefix = 'virtual:forgeax/plugin-programs/';
const exportPrefix = 'virtual:forgeax/plugin-export/';
const nativeEntriesMarker = '__forgeax_native_program_entries__';

type DevProgramSessionRegistry = {
  readonly initial: string;
  readonly activeByOwner: Map<symbol, string>;
};

const devProgramSessionRegistries = new WeakMap<ResolvedConfig, DevProgramSessionRegistry>();

function devProgramRegistryFor(config: ResolvedConfig): DevProgramSessionRegistry {
  let registry = devProgramSessionRegistries.get(config);
  if (registry === undefined) {
    registry = { initial: randomUUID(), activeByOwner: new Map() };
    devProgramSessionRegistries.set(config, registry);
  }
  return registry;
}

function isActiveConfigProgramSession(
  registry: DevProgramSessionRegistry | undefined,
  fallbackSession: string,
  requestedSession: string,
): boolean {
  if (registry !== undefined && registry.activeByOwner.size > 0) {
    for (const active of registry.activeByOwner.values()) {
      if (active === requestedSession) return true;
    }
    return false;
  }
  return requestedSession === fallbackSession;
}

/** Player delivery admits the portable program service, never its Node authoring umbrella. */
export function assertPlayerModule(id: string, filename: string, desktopAdapter?: string): void {
  if (
    desktopAdapter !== undefined &&
    (isBuiltin(id) || normalizePath(id) === normalizePath(desktopAdapter))
  )
    return;
  if (isBuiltin(id) || id.includes('__vite-browser-external'))
    throw new TypeError(`${filename}: Node dependency ${id} leaked into the player`);
  const path = id.split('?')[0]?.replaceAll('\\', '/') ?? id;
  const portableProgram =
    /\/packages\/shader-compiler\/dist\/(?:program|naga\/index)\.mjs$/.test(path) ||
    /(?:^|\/)@forgeax\/engine-shader-compiler\/(?:program|naga|dist\/(?:program|naga\/index)\.mjs)$/.test(
      path,
    ) ||
    /(?:^|\/)@forgeax\/engine\/shader-compiler\/(?:program|naga)$/.test(path);
  // Only the neutral Host build owns these shared chunks. Node/CLI chunks
  // are emitted in the DevKit root and remain forbidden even when hashed.
  const playerHost =
    /(?:^|\/)(?:packages\/devkit|@forgeax\/engine-devkit)\/dist\/host\/(?:frontend|platform|protocol|transport|chunk-[A-Z0-9]{8})\.mjs$/.test(
      path,
    ) || /^@forgeax\/engine-devkit\/host\/(?:frontend|platform|protocol|transport)$/.test(path);
  if (portableProgram || playerHost) return;
  // Naga is a portable runtime compiler. Its initialized WASM service has no
  // filesystem/process adapter; the compiler's package root still does.
  if (
    /\/packages\/(?:shader-compiler|vfx-compiler|devkit)\/|@forgeax\/engine-(?:shader-compiler|vfx-compiler|devkit)/.test(
      path,
    )
  )
    throw new TypeError(`${filename}: build-only dependency ${id} leaked into the player`);
}

export function exportModule(module: string, name: string): string {
  return (
    exportPrefix +
    encodeURIComponent(name) +
    '?source=' +
    encodeURIComponent(JSON.stringify([module, name]))
  );
}

function pluginSourceFile(source: string, filename: string) {
  return ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}

function assertLiteralImports(file: ts.SourceFile, removed?: ts.Node): void {
  function visit(node: ts.Node): void {
    if (node === removed) return;
    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      (node.arguments.length !== 1 ||
        node.arguments[0] === undefined ||
        !ts.isStringLiteralLike(node.arguments[0]))
    )
      throw new TypeError(`${file.fileName}: plugin runtime imports must have literal specifiers`);
    ts.forEachChild(node, visit);
  }
  visit(file);
}

export function assertStaticPluginImports(source: string, filename: string): void {
  assertLiteralImports(pluginSourceFile(source, filename));
}

/** Remove the authoring expression. Remaining exports use standard bundler semantics. */
export function projectPluginRuntimeSource(source: string, filename: string) {
  const file = pluginSourceFile(source, filename);
  const defineNames = new Set<string>();
  for (const node of file.statements) {
    if (
      !ts.isImportDeclaration(node) ||
      !ts.isStringLiteral(node.moduleSpecifier) ||
      !['@forgeax/engine/pack/source', '@forgeax/engine-pack/source'].includes(
        node.moduleSpecifier.text,
      )
    )
      continue;
    const bindings = node.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings))
      for (const binding of bindings.elements) {
        if ((binding.propertyName ?? binding.name).text === 'definePack')
          defineNames.add(binding.name.text);
      }
  }
  const declaration = file.statements.find(
    (node) =>
      ts.isExportAssignment(node) &&
      !node.isExportEquals &&
      ts.isCallExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      defineNames.has(node.expression.expression.text),
  );
  if (!declaration)
    throw new TypeError(`${filename}: expected default definePack(...) for the runtime projection`);
  assertLiteralImports(file, declaration);
  const edits = [{ start: declaration.getStart(file), end: declaration.end, text: '' }];
  for (const node of file.statements) {
    if (
      !ts.isImportDeclaration(node) ||
      !node.importClause?.namedBindings ||
      !ts.isNamedImports(node.importClause.namedBindings)
    )
      continue;
    const bindings = node.importClause.namedBindings;
    const remaining = bindings.elements.filter((binding) => !defineNames.has(binding.name.text));
    if (remaining.length === bindings.elements.length) continue;
    const clause = ts.factory.updateImportClause(
      node.importClause,
      node.importClause.isTypeOnly,
      node.importClause.name,
      remaining.length ? ts.factory.updateNamedImports(bindings, remaining) : undefined,
    );
    const replacement =
      remaining.length || clause.name
        ? ts
            .createPrinter()
            .printNode(
              ts.EmitHint.Unspecified,
              ts.factory.updateImportDeclaration(
                node,
                node.modifiers,
                clause,
                node.moduleSpecifier,
                node.attributes,
              ),
              file,
            )
        : '';
    edits.push({ start: node.getStart(file), end: node.end, text: replacement });
  }
  const output = new MagicString(source);
  for (const edit of edits) output.overwrite(edit.start, edit.end, edit.text);
  return {
    code: output.toString(),
    map: output.generateMap({ hires: true, source: filename, includeContent: true }),
  };
}

type CatalogPublication = NonNullable<
  ReturnType<PluginPack['catalogSnapshot']>[number]['publication']
>;

/** A captured plugin body cannot claim a later publication seen in the catalog. */
export function pluginPublicationEvidence(
  scopeId: string,
  definition: PluginAssetDefinition,
  row: CatalogPublication,
): Extract<PluginAssetDefinition['evidence'], { kind: 'publication' }> {
  const { generation, digest, outputSetDigest } = row;
  if (definition.evidence.kind === 'publication') {
    const original = definition.evidence.publication;
    if (
      original.scopeId !== scopeId ||
      original.generation !== generation ||
      original.digest !== digest ||
      original.outputSetDigest !== outputSetDigest
    )
      throw new TypeError(
        `${definition.guid}: plugin publication changed during program preparation`,
      );
    return definition.evidence;
  }
  return { kind: 'publication', publication: { scopeId, generation, digest, outputSetDigest } };
}

function projectProgramPublications(
  records: readonly PluginSourceRecord[],
  rows: ReturnType<PluginPack['catalogSnapshot']>,
  scopeId: string,
) {
  // A lone root needs one catalog lookup. Collect larger closures in one catalog walk.
  let selected: Map<string, (typeof rows)[number] | undefined> | undefined;
  if (records.length > 3) {
    selected = new Map(records.map((record) => [record.definition.guid, undefined]));
    let missing = selected.size;
    for (const row of rows) {
      if (!selected.has(row.guid) || selected.get(row.guid) !== undefined) continue;
      selected.set(row.guid, row);
      if (--missing === 0) break;
    }
  }
  return records.map(({ definition }) => {
    const row = selected
      ? selected.get(definition.guid)
      : rows.find((entry) => entry.guid === definition.guid);
    const publication = row?.publication;
    if (!publication)
      throw new TypeError(
        `${definition.guid}: plugin has no accepted publication for this program build`,
      );
    return [definition.guid, pluginPublicationEvidence(scopeId, definition, publication)] as const;
  });
}

export function pluginRootDescriptor(definition: PluginAssetDefinition): HostRootDescriptor {
  return {
    program: definition.asset.program,
    source: definition.guid,
    codeRevision: JSON.stringify(definition.evidence),
    ...(definition.asset.config === undefined ? {} : { config: definition.asset.config }),
  };
}

export function pluginProgramSpecifier(
  record: Pick<PluginSourceRecord, 'module' | 'export' | 'sourcePath'>,
): string {
  if (!record.module.endsWith('.pack.ts')) return record.module;
  if (record.export === 'default')
    throw new TypeError(`${record.sourcePath}: a Pack runtime plugin requires a named export`);
  return `${record.module}${pluginRuntimeQuery}`;
}

interface ProgramLocation {
  readonly module: string;
  readonly export: string;
}

/** Pure producer projection shared by normal delivery and portable program capture. */
export function projectPluginPrograms(
  records: readonly PluginSourceRecord[],
  target: PluginBuildTarget,
  tools: readonly ProjectToolBinding[] = [],
  projectRoot?: string,
) {
  const programs = new Map<string, ProgramLocation>();
  const add = (key: string, module: string, name: string) => {
    const previous = programs.get(key);
    if (previous && (previous.module !== module || previous.export !== name))
      throw new TypeError(`conflicting delivered program ${key}`);
    programs.set(key, { module, export: name });
  };
  for (const record of records)
    add(record.definition.asset.program, pluginProgramSpecifier(record), record.export);
  const declarations = new Map<string, ToolCommandDeclaration[]>(
    records.map((record) => [record.definition.guid, []]),
  );
  for (const tool of tools) {
    const rows = declarations.get(tool.assetGuid);
    if (tool.realm !== target || !rows) continue;
    const contract = lowerPluginToolContract(
      defineToolCommandContract([tool.declaration]),
      (reference) => {
        const resolved = resolvePluginProgram(tool.moduleName, reference, projectRoot);
        const module = pluginProgramSpecifier({ ...resolved, sourcePath: tool.moduleName });
        add(resolved.program, module, resolved.export);
        return resolved.program;
      },
    );
    if (!contract.ok) throw new TypeError(contract.error.detail.reason);
    rows.push(...contract.value.commands);
  }
  const contracts = new Map<string, ToolCommandContract>(
    [...declarations].map(([guid, rows]) => [guid, defineToolCommandContract(rows)]),
  );
  return { programs, tools: contracts };
}

export function pluginProgramSource(
  records: readonly PluginSourceRecord[],
  target: PluginBuildTarget,
  definitions: readonly (readonly [string, PluginAssetDefinition['evidence']])[],
  tools: readonly ProjectToolBinding[] = [],
  projectRoot?: string,
  archiveSuffix?: string,
): string {
  return projectedProgramSource(
    projectPluginPrograms(records, target, tools, projectRoot),
    target,
    definitions,
    archiveSuffix,
  );
}

function projectedProgramSource(
  projection: ReturnType<typeof projectPluginPrograms>,
  target: PluginBuildTarget,
  definitions: readonly (readonly [string, PluginAssetDefinition['evidence']])[],
  archiveSuffix: string | undefined,
): string {
  const programs = [...projection.programs].map(
    ([key, value]) =>
      `[${JSON.stringify(key)}, { ${archiveSuffix ? `exportSource: () => exportProgram(${JSON.stringify(key)}),` : ''} load: () => import(${JSON.stringify(exportModule(value.module, value.export))}).then(module => module.default) }]`,
  );
  return `${
    archiveSuffix
      ? `
import { packProgramModuleIdentity, verifyPackProgram } from '@forgeax/engine/pack/runtime';
import imports from 'virtual:forgeax/pack-program-imports';
const nativeEntries = Object.freeze(${JSON.stringify(nativeEntriesMarker)});
const archiveUrl = new URL(import.meta.url);
const archiveSession = archiveUrl.searchParams.get(${JSON.stringify(devProgramSessionQuery)});
archiveUrl.search = ''; archiveUrl.hash = ''; archiveUrl.pathname += ${JSON.stringify(archiveSuffix)};
if (archiveSession) archiveUrl.searchParams.set(${JSON.stringify(devProgramSessionQuery)}, archiveSession);
let archived;
async function readArchive() {
  const archive = await (archived ??= fetch(archiveUrl).then(async response => {
    if (!response.ok) throw new TypeError('plugin program archive unavailable: ' + response.status);
    return response.json();
  }).catch(cause => { archived = undefined; throw cause; }));
  if (archive.error) throw new TypeError(archive.error);
  return archive;
}
function archiveSelection(archive, key) {
  const entry = archive.programs?.[key];
  return entry && archive.graph ? { ...archive.graph, ...entry } : entry;
}
async function exportProgram(key) {
  return verifyPackProgram(archiveSelection(await readArchive(), key)).unwrap();
}
function createProgramHost(fallback) {
  // When the fallback owns a native loader, remember only the URLs this
  // wrapper published itself. Other imports retain the publishing host.
  const nativeUrls = fallback?.importModule ? new Set() : undefined;
  return { async publish(program, bindings) {
    // Missing a delivered selection proves this is a different graph. Such a
    // program must not depend on unrelated static archive availability.
    if (nativeEntries.length && nativeEntries.every(name => Object.hasOwn(program.modules, name))) {
      const archive = await readArchive();
      const delivered = archiveSelection(archive, Object.keys(archive.programs)[0]);
      if (delivered) {
        const nativeImports = Object.fromEntries(Object.entries(archive.imports).map(([name, entry]) => [name, { ...entry, url: new URL(entry.url, archiveUrl).href }]));
        if (packProgramModuleIdentity(program, bindings).unwrap() === packProgramModuleIdentity(delivered, nativeImports).unwrap()) {
          const url = new URL(archive.urls[program.entry], archiveUrl).href;
          nativeUrls?.add(url);
          return url;
        }
      }
    }
    if (!fallback) throw new TypeError('New program modules require runtime module delivery');
    return fallback.publish(program, bindings);
  }, ...(fallback?.publishForTask ? { publishForTask: (program, bindings) => fallback.publishForTask(program, bindings) } : {}), ...(nativeUrls ? { async importModule(url) {
    return nativeUrls.has(url) ? import(/* @vite-ignore */ url) : fallback.importModule(url);
  } } : {}) };
}
`
      : ''
  }const tools = new Map(${JSON.stringify([...projection.tools])});
const programs = new Map([${programs.join(',\n')}]);
const definitions = new Map(${JSON.stringify(definitions)});
export function createPrograms(sessionId, contextId, sessionGeneration, programHost) {
  return Object.freeze({ sessionId, contextId, sessionGeneration, target: ${JSON.stringify(target)}, programs, definitions, tools${archiveSuffix ? ', imports, programHost: createProgramHost(programHost)' : ''} });
}`;
}

/** Copy authored inputs for isolated Pack compilation, excluding derived or private work trees. */
export function copyProjectSourceCandidate(root: string, candidate: string): Promise<void> {
  const excluded = new Set(['node_modules', '.git', '.forgeax', '.worktrees', 'dist']);
  return cp(root, candidate, {
    recursive: true,
    filter: (path) =>
      !relative(root, path)
        .split(/[\\/]/)
        .some((part) => excluded.has(part)),
  });
}

/** Compile a prepared authoring candidate without publishing to the project. */
export async function compilePluginAuthoringCandidate(options: {
  readonly root: string;
  readonly input: string;
  readonly source: string;
  readonly target: PluginBuildTarget;
  readonly browserFileName: string;
  readonly plugin?: Plugin;
}): Promise<void> {
  const { root, input, source, target } = options;
  await mkdir(dirname(input), { recursive: true });
  await writeFile(input, source);
  await build({
    root,
    configFile: false,
    logLevel: 'silent',
    plugins: [
      pluginRuntimeProjection(root),
      ...(options.plugin === undefined ? [] : [options.plugin]),
    ],
    build: {
      write: false,
      target: target === 'build' || target === 'host' ? 'esnext' : [...BROWSER_BUILD_TARGET],
      minify: false,
      ...(target === 'build' || target === 'host'
        ? { ssr: input }
        : { lib: { entry: input, formats: ['es'], fileName: options.browserFileName } }),
    },
  });
}

/** Shared projection for Node, browser and Worker module graphs. */
export function pluginRuntimeProjection(
  projectRoot?: string,
  sourceInputs?: ReadonlyMap<string, string>,
): Plugin & { updateSourceInputs(next: ReadonlyMap<string, string>): void } {
  const canonicalPath = (path: string): string => {
    const absolute = resolve(filesystemPathKey(path));
    try {
      return realpathSync.native(absolute);
    } catch {
      return absolute;
    }
  };
  let activeSourceInputs = sourceInputs;
  const canonicalProjectRoot = projectRoot === undefined ? undefined : canonicalPath(projectRoot);
  const canonicalSourceInputs =
    activeSourceInputs === undefined ? undefined : new Map<string, string | undefined>();
  function captureSource(path: string, digest: string): void {
    if (!canonicalSourceInputs) return;
    const canonical = canonicalPath(path);
    const previous = canonicalSourceInputs.get(canonical);
    canonicalSourceInputs.set(
      canonical,
      canonicalSourceInputs.has(canonical) && previous !== digest ? undefined : digest,
    );
  }
  for (const [path, digest] of activeSourceInputs ?? []) captureSource(path, digest);
  let observedSourceInputCount = activeSourceInputs?.size ?? 0;
  let sourceInputsFrozen = false;
  function refreshSourceInputAdditions(): void {
    if (
      !activeSourceInputs ||
      !canonicalSourceInputs ||
      sourceInputsFrozen ||
      activeSourceInputs.size === observedSourceInputCount
    )
      return;
    for (const [path, digest] of activeSourceInputs) captureSource(path, digest);
    observedSourceInputCount = activeSourceInputs.size;
  }
  function assertSource(path: string, source: string | Uint8Array): void {
    if (!canonicalSourceInputs) return;
    refreshSourceInputAdditions();
    const digest = `sha256:${sha256(source)}`;
    const expected = canonicalSourceInputs.get(canonicalPath(path));
    // The first authored module reaches this guard only after DevKit has
    // captured its compiler-resolved graph. Seal the append-only additions
    // before accepting or rejecting that first transform.
    sourceInputsFrozen = true;
    assertPluginSourceRevision(path, expected, digest);
  }
  return {
    name: 'forgeax:plugin-runtime-projection',
    enforce: 'pre',
    updateSourceInputs(next: ReadonlyMap<string, string>): void {
      activeSourceInputs = next;
      if (!canonicalSourceInputs) return;
      canonicalSourceInputs.clear();
      for (const [path, digest] of next) captureSource(path, digest);
      observedSourceInputCount = next.size;
      sourceInputsFrozen = false;
    },
    resolveId(id) {
      if (id.startsWith(exportPrefix)) return `\0${id}`;
      if (id.startsWith(`\0${exportPrefix}`)) return id;
      return new URLSearchParams(id.slice(id.indexOf('?') + 1)).has(pluginRuntimeQuery.slice(1))
        ? id
        : null;
    },
    transform(code, id) {
      if (!canonicalProjectRoot || !isAbsolute(id)) return null;
      const sourcePath = id.split('?')[0] ?? id;
      const path = filesystemPathRelative(canonicalProjectRoot, canonicalPath(sourcePath));
      if (
        path === undefined ||
        filesystemPathSegments(path).some((part) => part === '.forgeax' || part === 'node_modules')
      )
        return null;
      if (/\.[cm]?[jt]sx?(?:\?|$)/.test(id)) {
        if (
          canonicalSourceInputs?.has(canonicalPath(sourcePath)) &&
          !new URLSearchParams(id.slice(id.indexOf('?') + 1)).has(pluginRuntimeQuery.slice(1))
        )
          assertSource(sourcePath, readFileSync(sourcePath));
        assertStaticPluginImports(code, id);
      }
      return null;
    },
    async load(id) {
      id = withDevProgramSession(id, null);
      if (id.startsWith(`\0${exportPrefix}`)) {
        const encoded = new URLSearchParams(id.slice(id.indexOf('?') + 1)).get('source');
        if (!encoded) throw new TypeError('missing plugin export source');
        const [module, name] = JSON.parse(encoded) as [string, string];
        return `export { ${JSON.stringify(name)} as default } from ${JSON.stringify(module)};`;
      }
      if (!new URLSearchParams(id.slice(id.indexOf('?') + 1)).has(pluginRuntimeQuery.slice(1)))
        return null;
      const filename = id.slice(0, id.indexOf('?'));
      if (projectRoot) {
        if (!isFilesystemPathWithin(projectRoot, filename, false))
          throw new TypeError(`${filename}: plugin runtime source escapes project root`);
        // Metadata queries read files; alias targets must remain inside the same project root.
        if (!isFilesystemPathWithin(await realpath(projectRoot), await realpath(filename), false))
          throw new TypeError(`${filename}: plugin runtime source real path escapes project root`);
      }
      this.addWatchFile(filename);
      const source = await readFile(filename, 'utf8');
      assertSource(filename, source);
      return projectPluginRuntimeSource(source, filename);
    },
  };
}

export function assertPluginProgramGraphInputs(
  projectRoot: string,
  inventory: PluginSourceInventory,
  modules: Iterable<string>,
  moduleInfo: (id: string) => {
    readonly importedIds: readonly string[];
    readonly dynamicallyImportedIds: readonly string[];
  } | null,
): void {
  const root = realpathSync.native(projectRoot);
  const physical = new Map<string, string | undefined>();
  const local = (id: string): string | undefined => {
    if (!isAbsolute(id)) return undefined;
    const file = id.split('?')[0] ?? id;
    if (physical.has(file)) return physical.get(file);
    const path = realpathSync.native(file);
    const result =
      isFilesystemPathWithin(root, path, false) &&
      !relative(root, path)
        .split(/[\\/]/)
        .some((part) => part === '.forgeax' || part === 'node_modules')
        ? path
        : undefined;
    physical.set(file, result);
    return result;
  };
  const pending = [...modules].filter((id) => {
    const path = local(id);
    return path !== undefined && hasPluginSourceInput(inventory.sourceInputs, path);
  });
  const visited = new Set<string>();
  for (const id of pending) {
    if (visited.has(id)) continue;
    visited.add(id);
    const info = moduleInfo(id);
    for (const dependency of [
      ...(info?.importedIds ?? []),
      ...(info?.dynamicallyImportedIds ?? []),
    ]) {
      const path = local(dependency);
      if (path !== undefined && !hasPluginSourceInput(inventory.sourceInputs, path))
        assertPluginSourceRevision(
          path,
          undefined,
          'compiler consumed an uncaptured program input',
        );
      pending.push(dependency);
    }
  }
}

export interface PluginProgramBuildOptions {
  /** Native package modules use the same static projection without browser archive delivery. */
  readonly delivery?: 'browser' | 'native';
  readonly projectRoot: string;
  readonly namespace?: string;
  /** Prepare game programs on first Play, retaining the project's serving resources. */
  readonly deferPreparation?: boolean;
  readonly desktopAdapter?: string;
  readonly tools?: readonly ProjectToolBinding[];
  readonly roots: Readonly<Partial<Record<PluginBuildTarget, string | undefined>>>;
  readonly inventory: () => Promise<PluginSourceInventory>;
  readonly binding: RuntimeAssetBinding;
  readonly pack: PluginPack;
}

function shouldStampDevProgramSession(
  projectRoot: string,
  resolvedId: string,
  modulePrefix: string,
  importer: string | undefined,
  session: string,
  sessionModules: ReadonlySet<string>,
): boolean {
  if (
    resolvedId.startsWith(`\0${exportPrefix}`) ||
    resolvedId.startsWith(`\0${modulePrefix}`) ||
    sessionModules.has(resolvedId)
  ) {
    return true;
  }
  const filename = resolvedId.split('?')[0] ?? resolvedId;
  if (!isAbsolute(filename) || !/\.[cm]?[jt]sx?$/.test(filename)) return false;
  if (importer !== undefined && devProgramSession(importer) === session) return true;
  const relPath = filesystemPathRelative(projectRoot, filename);
  if (relPath === undefined) return false;
  const segments = filesystemPathSegments(relPath);
  return !segments.includes('node_modules') && !segments.includes('.forgeax');
}

function isEngineOrExternalCapability(
  resolved: {
    readonly id: string;
    readonly external?: boolean | 'absolute' | 'relative';
    readonly meta?: Record<string, unknown>;
  },
  clean: string,
): boolean {
  return (
    resolved.external === true ||
    Boolean(resolved.meta?.[engineCapabilityMeta]) ||
    /^@forgeax\/engine(?:$|[/-])/.test(clean)
  );
}

export function pluginProgramsBuild(options: PluginProgramBuildOptions): Plugin & {
  prepare(): Promise<void>;
  refreshInPlace(
    nextInventory: PluginSourceInventory,
    changedPaths: readonly string[],
    beforeCapture?: (inventory: PluginSourceInventory) => void,
  ): Promise<void>;
} {
  const modulePrefix = options.namespace ? `${prefix}${options.namespace}/` : prefix;
  let command: 'build' | 'serve' = 'build';
  const projections = new Map<string, unknown>();
  const archive = new BrowserPluginProgramArchive();
  const archiveSuffix = options.namespace
    ? `.programs-${encodeURIComponent(options.namespace)}.json`
    : '.programs.json';
  let engineIdentity = '';
  let cachedDevEngineIdentity: string | undefined;
  let facades: ReadonlySet<string> = new Set();
  let runtimeFacades: ReadonlySet<string> = new Set();
  let session = '';
  let sessionRegistry: DevProgramSessionRegistry | undefined;
  const sessionOwnerKey = Symbol(options.namespace ?? 'default');
  const sessionModules = new Set<string>();
  const hasRoots = options.roots.engine !== undefined || options.roots.frontend !== undefined;
  let dev:
    | (Awaited<ReturnType<typeof captureDevPluginPrograms>> & { inventory: PluginSourceInventory })
    | undefined;
  let preparePrograms: (() => Promise<void>) | undefined;
  let refreshDevPrograms:
    | ((
        nextInventory: PluginSourceInventory,
        changedPaths: readonly string[],
        beforeCapture?: (inventory: PluginSourceInventory) => void,
      ) => Promise<void>)
    | undefined;
  let preparation: Promise<void> | undefined;
  const discoverTools = (inventory: PluginSourceInventory) =>
    options.tools ?? discoverProjectTools(options.projectRoot, { inventory });
  const captureSelectionInputs = async (
    inventory: PluginSourceInventory,
    resolveModule: NonNullable<Parameters<typeof capturePluginProgramInputs>[3]>,
    onSelection?: (key: string, location: ProgramLocation) => void,
  ) => {
    const tools = await discoverTools(inventory);
    for (const target of ['engine', 'frontend'] as const) {
      const records = pluginAssetClosure(inventory, options.roots[target]);
      for (const [key, location] of projectPluginPrograms(
        records,
        target,
        tools,
        options.projectRoot,
      ).programs) {
        await capturePluginProgramInputs(
          options.projectRoot,
          inventory,
          location.module,
          resolveModule,
        );
        onSelection?.(key, location);
      }
    }
  };
  return {
    async prepare() {
      preparation ??= preparePrograms?.() ?? Promise.resolve();
      await preparation;
    },
    async refreshInPlace(nextInventory, changedPaths, beforeCapture) {
      if (!refreshDevPrograms) return;
      await refreshDevPrograms(nextInventory, changedPaths, beforeCapture);
    },
    name: 'forgeax:plugin-programs',
    enforce: 'pre',
    options(input) {
      // Selected public plugin chunks preserve their own strict signatures.
      // Internal app facades may expose the shared closure used by grouping.
      if (options.delivery !== 'native' && hasRoots && input.preserveEntrySignatures === 'strict')
        return { ...input, preserveEntrySignatures: 'allow-extension' };
      return null;
    },
    closeBundle() {
      if (command === 'serve') {
        dev?.inventory.sourceSnapshot.releaseResolvers();
        dev = undefined;
        sessionRegistry?.activeByOwner.delete(sessionOwnerKey);
        sessionModules.clear();
        preparation = undefined;
        preparePrograms = undefined;
        refreshDevPrograms = undefined;
      }
    },
    configResolved(config) {
      command = config.command;
      const workers = config.plugins.find((plugin) => plugin.name === executionWorkerEntriesName);
      const workerEntries = workers?.api as ExecutionWorkerEntriesApi | undefined;
      facades = workerEntries?.facadeModules ?? new Set();
      runtimeFacades = workerEntries?.runtimeFacadeModules ?? new Set();
      // A restarted standalone Vite Host can reuse its root. Its previous
      // frozen graph must retire, while all namespaces share the current Host.
      sessionRegistry = devProgramRegistryFor(config);
      session = sessionRegistry.initial;
      if (hasRoots) sessionRegistry.activeByOwner.set(sessionOwnerKey, session);
    },
    hotUpdate: {
      order: 'pre',
      handler(context) {
        if (
          this.environment.name !== 'client' ||
          !dev?.inventory.sourceInputs.has(resolve(context.file))
        )
          return;
        // Generated Hosts validate and replace through their project-session owner.
        // An inline configuration reuses these plugin instances on restart, which
        // would overwrite the accepted frozen graph before a candidate is ready.
        // Only a reloadable config file can prepare fresh instances through Vite's
        // create-before-close restart; inline callers retain their frozen session.
        if (
          !context.server.config.configFile ||
          context.server.config.plugins.some((plugin) => plugin.name === 'forgeax:project-session')
        )
          return [];
        // A publication and its executable snapshot are one Host generation.
        // Recapture through the normal Vite startup instead of pairing a new
        // Catalog definition with the old frozen program.
        const accepted = dev;
        // Restart closes the previous environment. Finish HMR dispatch first
        // so that environment cleanup never waits on its own restart handler.
        void new Promise<void>((resolve) => setTimeout(resolve, 0))
          .then(async () => {
            if (dev !== accepted) return;
            await context.server.restart();
          })
          .catch((cause) => {
            context.server.config.logger.error(
              cause instanceof Error ? cause.message : String(cause),
            );
          });
        return [];
      },
    },
    buildStart: {
      order: 'post',
      sequential: true,
      async handler() {
        if (command !== 'build' || !hasRoots) return;
        const inventory = await options.inventory();
        await captureSelectionInputs(
          inventory,
          async (specifier, importer) => (await this.resolve(specifier, importer))?.id,
        );
      },
    },
    async configureServer(server) {
      try {
        const base = server.config.base;
        let bypassFrozen = false;
        let wrappedEnvironment = false;
        const frozenSource = (url: string) => {
          if (bypassFrozen) return undefined;
          let local = url.startsWith(base) ? `/${url.slice(base.length)}` : url;
          if (local.startsWith('\0') || local.startsWith('virtual:'))
            local = `/@id/${local.replace('\0', '__x00__')}`;
          return dev?.responses.get(normalizeDevProgramUrl(local));
        };
        server.middlewares.use((request, response, next) => {
          if (request.method !== 'GET' || !request.url?.startsWith(base)) return next();
          const url = normalizeDevProgramUrl(`/${request.url.slice(base.length)}`);
          const requestedSession = devProgramSession(url);
          if (
            requestedSession !== null &&
            !isActiveConfigProgramSession(sessionRegistry, session, requestedSession)
          ) {
            response.statusCode = 410;
            response.setHeader('cache-control', 'no-store');
            response.end('Plugin program session retired');
            return;
          }
          const pathname = url.split('?')[0];
          if (
            pathname?.startsWith(`/@id/__x00__${modulePrefix}`) &&
            pathname.endsWith(archiveSuffix)
          ) {
            if (requestedSession !== session) {
              response.statusCode = 410;
              response.end('Plugin program archive requires its session');
              return;
            }
            response.setHeader('content-type', 'application/json');
            response.end(
              JSON.stringify(dev?.archive ?? { error: 'No browser plugin programs in this Host' }),
            );
            return;
          }
          const source = frozenSource(request.url);
          if (source === undefined) return next();
          response.setHeader('content-type', 'text/javascript');
          response.end(source);
        });
        if (!hasRoots) return;
        const ensureEnvironmentWrapped = (
          environment: NonNullable<typeof server.environments.client>,
        ) => {
          if (wrappedEnvironment) return;
          wrappedEnvironment = true;
          const transform = environment.transformRequest.bind(environment);
          const warmup = environment.warmupRequest.bind(environment);
          environment.transformRequest = async (url, ...transformOptions) => {
            const code = frozenSource(url);
            return code === undefined ? transform(url, ...transformOptions) : { code, map: null };
          };
          // These bytes already completed Vite's final transform. Repeating warmup
          // could read a broken candidate or invoke a foreign producer under an alias.
          environment.warmupRequest = async (url) => {
            if (frozenSource(url) === undefined) await warmup(url);
          };
          markDevProgramResources(environment.plugins);
        };
        const invalidateForRefresh = (
          environment: NonNullable<typeof server.environments.client>,
          changedPaths: readonly string[],
        ) => {
          const timestamp = Date.now();
          const generatedPrefixes = new Set<string>([`${normalizePath(server.config.root)}/`]);
          try {
            generatedPrefixes.add(`${normalizePath(realpathSync.native(server.config.root))}/`);
          } catch {}
          const staleIds = new Set<string>([...(dev?.moduleIds ?? []), ...sessionModules]);
          const seen = new Set<string>();
          const invalidateNode = (
            node: ReturnType<typeof environment.moduleGraph.getModuleById>,
          ) => {
            if (!node) return;
            const key = node.id ?? node.url;
            if (seen.has(key)) return;
            seen.add(key);
            environment.moduleGraph.invalidateModule(node, undefined, timestamp, true);
            for (const importer of node.importers) invalidateNode(importer);
          };
          invalidateDevProgramImmutableCache(server, changedPaths);
          const changedSet = new Set(changedPaths.map((file) => normalizePath(file)));
          for (const file of changedPaths) {
            for (const node of environment.moduleGraph.getModulesByFile(file) ?? [])
              invalidateNode(node);
          }
          for (const [id, node] of environment.moduleGraph.idToModuleMap) {
            const cleanId = withDevProgramSession(id, null);
            const normalizedFile = node.file ? normalizePath(node.file) : undefined;
            const inGenerated =
              normalizedFile !== undefined &&
              [...generatedPrefixes].some((prefix) => normalizedFile.startsWith(prefix));
            const immutableUnchanged =
              isImmutableDevProgramModuleId(cleanId) &&
              (normalizedFile === undefined || !changedSet.has(normalizedFile));
            if (immutableUnchanged && !id.includes(devProgramSessionQuery)) continue;
            if (
              staleIds.has(cleanId) ||
              staleIds.has(id) ||
              id.includes(devProgramSessionQuery) ||
              id.includes('html-proxy') ||
              cleanId.startsWith(`\0${modulePrefix}`) ||
              cleanId.startsWith(`\0${exportPrefix}`) ||
              inGenerated
            )
              invalidateNode(node);
          }
        };
        const captureIntoSession = async (
          environment: NonNullable<typeof server.environments.client>,
          inventory: PluginSourceInventory,
          targetSession: string,
          beforeCapture?: (inventory: PluginSourceInventory) => void,
        ) => {
          const selections = new Map<string, string>();
          await captureSelectionInputs(
            inventory,
            async (specifier, importer) =>
              (await environment.pluginContainer.resolveId(specifier, importer))?.id,
            (key, location) =>
              selections.set(key, `/@id/__x00__${exportModule(location.module, location.export)}`),
          );
          beforeCapture?.(inventory);
          if (cachedDevEngineIdentity === undefined) {
            const engineManifest = await environment.pluginContainer.resolveId(
              '@forgeax/engine/package.json',
            );
            if (!engineManifest || engineManifest.external)
              throw new Error('Engine manifest unavailable from the Vite host');
            cachedDevEngineIdentity = await runtimeProgramIdentity(engineManifest.id);
          }
          bypassFrozen = true;
          let captured: Awaited<ReturnType<typeof captureDevPluginPrograms>>;
          try {
            captured = await captureDevPluginPrograms(
              server,
              selections,
              cachedDevEngineIdentity,
              targetSession,
            );
          } finally {
            bypassFrozen = false;
          }
          assertPluginProgramGraphInputs(
            options.projectRoot,
            inventory,
            captured.moduleIds,
            (id) => {
              const node = environment.moduleGraph.getModuleById(id);
              return node
                ? {
                    importedIds: [...node.importedModules].flatMap((dependency) =>
                      dependency.id ? [dependency.id] : [],
                    ),
                    dynamicallyImportedIds: [],
                  }
                : null;
            },
          );
          await assertPluginSourceInputs(inventory, options.projectRoot);
          return { ...captured, inventory };
        };
        preparePrograms = async () => {
          const environment = server.environments.client;
          if (!environment) throw new TypeError('plugin capture requires a client environment');
          ensureEnvironmentWrapped(environment);
          await options.pack.ready();
          const inventory = await options.inventory();
          dev = await captureIntoSession(environment, inventory, session);
          for (const id of dev.moduleIds) sessionModules.add(id);
          server.watcher?.add([...inventory.sourceInputs.keys()]);
        };
        refreshDevPrograms = async (nextInventory, changedPaths, beforeCapture) => {
          const environment = server.environments.client;
          if (!environment) throw new TypeError('plugin capture requires a client environment');
          ensureEnvironmentWrapped(environment);
          const previousSession = session;
          const previousDev = dev;
          const previousSessionModules = new Set(sessionModules);
          const nextSession = randomUUID();
          invalidateForRefresh(environment, changedPaths);
          session = nextSession;
          if (hasRoots) sessionRegistry?.activeByOwner.set(sessionOwnerKey, nextSession);
          sessionModules.clear();
          try {
            const nextDev = await captureIntoSession(
              environment,
              nextInventory,
              nextSession,
              beforeCapture,
            );
            previousDev?.inventory.sourceSnapshot.releaseResolvers();
            dev = nextDev;
            for (const id of nextDev.moduleIds) sessionModules.add(id);
            server.watcher?.add([...nextInventory.sourceInputs.keys()]);
          } catch (cause) {
            session = previousSession;
            if (hasRoots) sessionRegistry?.activeByOwner.set(sessionOwnerKey, previousSession);
            dev = previousDev;
            sessionModules.clear();
            for (const id of previousSessionModules) sessionModules.add(id);
            throw cause;
          }
        };
        if (!options.deferPreparation) {
          preparation ??= preparePrograms();
          await preparation;
        }
      } catch (cause) {
        // Vite retains the accepted server when replacement preparation fails.
        // This rejected candidate still owns native environments and must close.
        await server.close();
        throw cause;
      }
    },
    resolveId: {
      order: 'pre',
      async handler(id, importer, resolveOptions) {
        const marker = 'forgeax:program-session';
        if (resolveOptions.custom?.[marker]) return null;
        const requestedSession = devProgramSession(id);
        if (
          command === 'serve' &&
          requestedSession !== null &&
          !isActiveConfigProgramSession(sessionRegistry, session, requestedSession)
        )
          this.error('Plugin program session retired');
        if (command !== 'serve' || !hasRoots || ('scan' in resolveOptions && resolveOptions.scan))
          return id.startsWith(modulePrefix) ? `\0${id}` : null;
        const clean = withDevProgramSession(id, null);
        const parent = importer === undefined ? undefined : withDevProgramSession(importer, null);
        const resolved = clean.startsWith(modulePrefix)
          ? { id: `\0${clean}` }
          : await this.resolve(clean, parent, {
              ...resolveOptions,
              skipSelf: true,
              custom: { ...resolveOptions.custom, [marker]: true },
            });
        if (
          !resolved ||
          isEngineOrExternalCapability(resolved, clean) ||
          isVitePrebundledDepModuleId(resolved.id)
        )
          return resolved;
        if (
          shouldStampDevProgramSession(
            options.projectRoot,
            resolved.id,
            modulePrefix,
            importer,
            session,
            sessionModules,
          )
        ) {
          sessionModules.add(resolved.id);
          return { ...resolved, id: withDevProgramSession(resolved.id, session) };
        }
        return resolved;
      },
    },
    async load(id) {
      id = withDevProgramSession(id, null);
      if (!id.startsWith(`\0${modulePrefix}`)) return null;
      const target = id.slice(modulePrefix.length + 1) as PluginBuildTarget;
      if (target.includes('/')) return null;
      if (target !== 'frontend' && target !== 'engine')
        throw new TypeError(`unknown player plugin target ${target}`);
      if (command === 'serve') await options.pack.ready();
      const inventory = dev?.inventory ?? (await options.inventory());
      const records = pluginAssetClosure(inventory, options.roots[target]);
      const definitions = projectProgramPublications(
        records,
        options.pack.catalogSnapshot(),
        options.binding.scopeId,
      );
      const tools = await discoverTools(inventory);
      const projection = projectPluginPrograms(records, target, tools, options.projectRoot);
      if (command === 'build' && options.delivery !== 'native') {
        for (const [key, value] of projection.programs)
          archive.select(this, key, `\0${exportModule(value.module, value.export)}`);
      }
      projections.set(target, {
        root: options.roots[target],
        definitions,
        programs: [...projection.programs.keys()],
      });
      // pluginAssetClosure visits its requested root first, followed by dependencies.
      const root = records[0]?.definition;
      const rootEvidence = definitions[0]?.[1];
      const descriptor =
        root && rootEvidence ? pluginRootDescriptor({ ...root, evidence: rootEvidence }) : null;
      const source = projectedProgramSource(
        projection,
        target,
        definitions,
        options.delivery === 'native' ? undefined : archiveSuffix,
      );
      return `${command === 'serve' ? source.replace(JSON.stringify(nativeEntriesMarker), JSON.stringify(dev?.entries ?? [])) : source}\nexport const root = ${JSON.stringify(options.roots[target] ?? null)};\nexport const rootDescriptor = ${JSON.stringify(descriptor)};`;
    },
    async buildEnd(error) {
      if (error || command !== 'build' || options.delivery === 'native') return;
      archive.prepareGroups(this, facades, runtimeFacades);
      if (archive.entries.size === 0) return;
      const engineManifest = await this.resolve('@forgeax/engine/package.json', undefined, {
        skipSelf: true,
      });
      if (!engineManifest || engineManifest.external)
        this.error('Engine manifest unavailable from the Vite host');
      engineIdentity = await runtimeProgramIdentity(engineManifest.id);
    },
    renderChunk: {
      order: 'post',
      handler(code, chunk) {
        const output = new MagicString(code);
        if (code.includes(nativeEntriesMarker)) {
          const edits = literalMarkerSpans(code, chunk.fileName, nativeEntriesMarker);
          const entries = JSON.stringify(archive.entryFiles(this));
          for (const edit of edits) output.overwrite(edit.start, edit.end, entries);
        }
        archive.recordRendered(output.toString(), chunk);
        return output.hasChanged()
          ? { code: output.toString(), map: output.generateMap({ hires: true }) }
          : null;
      },
    },
    outputOptions(output) {
      return options.delivery === 'native' ? output : archive.groupedOutput(output);
    },
    augmentChunkHash(chunk) {
      if (Object.keys(chunk.modules).some((id) => id.startsWith(`\0${modulePrefix}`)))
        return archive.hash(engineIdentity);
      return undefined;
    },
    generateBundle: {
      order: 'post',
      async handler(_options, bundle) {
        const inventory = await options.inventory();
        assertPluginProgramGraphInputs(options.projectRoot, inventory, this.getModuleIds(), (id) =>
          this.getModuleInfo(id),
        );
        await assertPluginSourceInputs(inventory, options.projectRoot);
        inventory.sourceSnapshot.releaseResolvers();
        if (archive.entries.size) {
          let data: ReturnType<typeof archive.capture> | { error: string };
          try {
            data = archive.capture(this, bundle, engineIdentity);
          } catch (cause) {
            // Static startup remains valid when a dependency cannot be archived.
            // Export consumers must surface this failure, never an incomplete graph.
            data = { error: cause instanceof Error ? cause.message : JSON.stringify(cause) };
          }
          for (const chunk of Object.values(bundle)) {
            if (
              chunk.type !== 'chunk' ||
              !Object.keys(chunk.modules).some((id) => id.startsWith(`\0${modulePrefix}`))
            )
              continue;
            this.emitFile({
              type: 'asset',
              fileName: `${chunk.fileName}${archiveSuffix}`,
              source: JSON.stringify(
                'error' in data
                  ? data
                  : {
                      ...data,
                      imports: Object.fromEntries(
                        Object.entries(data.imports).map(([name, entry]) => [
                          name,
                          {
                            ...entry,
                            url: posix.relative(posix.dirname(chunk.fileName), entry.url),
                          },
                        ]),
                      ),
                      urls: Object.fromEntries(
                        Object.keys(data.graph.modules).map((path) => [
                          path,
                          posix.relative(posix.dirname(chunk.fileName), path),
                        ]),
                      ),
                    },
              ),
            });
          }
        }
        // Final bytes belong to the delivery inventory, never to their own program keys.
        const artifacts = Object.values(bundle).map((chunk) => {
          const bytes = chunk.type === 'chunk' ? chunk.code : chunk.source;
          if (chunk.type === 'chunk') {
            // Vite may bundle a browser stub instead of leaving a Node import
            // external. Inspect module identities as well as chunk-level edges.
            for (const id of [
              ...chunk.imports,
              ...chunk.dynamicImports,
              ...Object.keys(chunk.modules),
            ])
              assertPlayerModule(id, chunk.fileName, options.desktopAdapter);
          }
          return {
            path: chunk.fileName,
            digest: `sha256:${sha256(bytes)}`,
          };
        });
        const inputs = await Promise.all(
          [
            ...new Set(
              [...this.getModuleIds()]
                .map((id) => id.split('?')[0] ?? id)
                .filter((id) => isAbsolute(id)),
            ),
          ]
            .sort()
            .map(async (id) => {
              const bytes = await readFile(id);
              return {
                path: relative(options.projectRoot, id).replaceAll('\\', '/'),
                digest: `sha256:${sha256(bytes)}`,
              };
            }),
        );
        for (const path of ['package.json', 'pnpm-lock.yaml', 'bun.lock', 'package-lock.json']) {
          try {
            inputs.push({
              path,
              digest: `sha256:${sha256(await readFile(`${options.projectRoot}/${path}`))}`,
            });
          } catch (cause) {
            if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
          }
        }
        this.emitFile({
          type: 'asset',
          fileName: options.namespace
            ? `plugin-program-inventory/${options.namespace}.json`
            : 'plugin-program-inventory.json',
          source: JSON.stringify({
            schemaVersion: 1,
            targets: Object.fromEntries(projections),
            inputs,
            artifacts,
          }),
        });
      },
    },
  };
}
