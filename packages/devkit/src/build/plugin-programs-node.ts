import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { type PackProgramImport, preparePackProgramSelections } from '@forgeax/engine-pack/runtime';
import { sha256 } from '@forgeax/engine-types';
import { resolve as resolveImport } from 'import-meta-resolve';
import { build, type InlineConfig } from 'vite';
import { writeFileAtomic } from '../filesystem-path.js';
import { readProjectToolContracts } from '../tools/project-tools.js';
import type { ProjectFacts } from '../types.js';
import { rewriteModuleSpecifiers } from './module-specifiers.js';
import { nativeModuleIdentity, nativeModuleKey } from './native-module-identity.js';
import {
  createNodePackProgramResolver,
  packProgramImportIdentities,
} from './pack-program-imports.js';
import {
  assertPluginSourceInputs,
  capturePluginProgramInputs,
  type PluginSourceInventory,
  pluginAssetClosure,
} from './plugin-assets.js';
import {
  assertPluginProgramGraphInputs,
  exportModule,
  type PluginProgramBuildOptions,
  pluginRuntimeProjection,
  projectPluginPrograms,
} from './plugin-programs.js';

/** Build and resident Node realms share one compiler, portable graph and native module identity. */
export async function openNodePluginStage(root: string, realm: 'build' | 'host') {
  const directory = resolve(root, '.forgeax', realm);
  await mkdir(directory, { recursive: true });
  const path = await mkdtemp(resolve(directory, 'session-'));
  return { path, dispose: () => rm(path, { recursive: true, force: true }) };
}

const BUILD_PLUGIN_CACHE_SCHEMA_VERSION = 1 as const;

interface CachedNodePluginBundle {
  readonly schemaVersion: typeof BUILD_PLUGIN_CACHE_SCHEMA_VERSION;
  readonly target: 'build' | 'host';
  readonly rootGuid: string | undefined;
  readonly watchFileDigests: readonly (readonly [string, string])[];
  readonly imports: Record<string, PackProgramImport>;
  readonly graph: unknown;
  readonly artifacts: readonly (readonly [string, unknown])[];
  readonly producerIdentity: string;
}

async function computeFileContentDigest(
  path: string,
  inventory: PluginSourceInventory,
): Promise<string | undefined> {
  try {
    if (await inventory.sourceSnapshot.observeFile(path)) {
      return await inventory.sourceSnapshot.digest(path);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function computeBuildPluginCacheKey(
  facts: ProjectFacts,
  target: 'build' | 'host',
  records: ReturnType<typeof pluginAssetClosure>,
  tools: Awaited<ReturnType<typeof readProjectToolContracts>>,
): Promise<string> {
  const configDigests: Array<readonly [string, string | null]> = [];
  for (const name of ['package.json', 'tsconfig.json']) {
    const filePath = resolve(facts.root, name);
    try {
      configDigests.push([name, sha256(await readFile(filePath))]);
    } catch {
      configDigests.push([name, null]);
    }
  }
  return sha256(
    JSON.stringify([
      BUILD_PLUGIN_CACHE_SCHEMA_VERSION,
      target,
      facts.root,
      facts.roots[target] ?? null,
      records.map(({ definition }) => [definition.guid, definition.asset]),
      tools,
      configDigests,
    ]),
  ).slice(0, 24);
}

function isValidCachedNodePluginShape(
  parsed: Partial<CachedNodePluginBundle>,
  facts: ProjectFacts,
  target: 'build' | 'host',
): parsed is CachedNodePluginBundle {
  return (
    parsed.schemaVersion === BUILD_PLUGIN_CACHE_SCHEMA_VERSION &&
    parsed.target === target &&
    parsed.rootGuid === facts.roots[target] &&
    Array.isArray(parsed.watchFileDigests) &&
    parsed.imports !== null &&
    typeof parsed.imports === 'object' &&
    Array.isArray(parsed.artifacts) &&
    typeof parsed.producerIdentity === 'string'
  );
}

function isEngineOrBuiltinImportKey(key: string): boolean {
  return (
    key.startsWith('node:') ||
    key === '@deepseek-ai/cordis' ||
    key === '@forgeax/engine' ||
    key.startsWith('@forgeax/engine/') ||
    key.startsWith('@forgeax/engine-')
  );
}

async function verifyCachedNodePluginImports(
  imports: Record<string, PackProgramImport>,
  resolveProgramImport: ReturnType<typeof createNodePackProgramResolver>,
): Promise<boolean> {
  for (const [key, binding] of Object.entries(imports)) {
    try {
      if (isEngineOrBuiltinImportKey(key)) {
        const current = await resolveProgramImport(key);
        if (current.url !== binding.url || current.identity !== binding.identity) return false;
      } else {
        const currentIdentity = await nativeModuleIdentity(binding.url);
        if (currentIdentity !== binding.identity) return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

async function tryReadCachedNodePluginBundle(
  cachePath: string,
  facts: ProjectFacts,
  target: 'build' | 'host',
  inventory: PluginSourceInventory,
  resolveProgramImport: ReturnType<typeof createNodePackProgramResolver>,
): Promise<CachedNodePluginBundle | undefined> {
  let parsed: Partial<CachedNodePluginBundle>;
  try {
    parsed = JSON.parse(await readFile(cachePath, 'utf8')) as Partial<CachedNodePluginBundle>;
  } catch {
    return undefined;
  }
  if (!isValidCachedNodePluginShape(parsed, facts, target)) return undefined;
  // Verify every watched source file still matches its exact SHA-256 content digest
  // and register it in the active source snapshot fence.
  const fileChecks = await Promise.all(
    parsed.watchFileDigests.map(async ([filePath, expectedDigest]) => {
      const actual = await computeFileContentDigest(filePath, inventory);
      return actual !== undefined && actual === expectedDigest;
    }),
  );
  if (!fileChecks.every(Boolean)) return undefined;
  if (!(await verifyCachedNodePluginImports(parsed.imports, resolveProgramImport))) {
    return undefined;
  }
  return parsed;
}

async function emitCompiledNodePluginEntry(
  temporary: string,
  target: 'build' | 'host',
  records: ReturnType<typeof pluginAssetClosure>,
  projection: ReturnType<typeof projectPluginPrograms>,
  bundle: {
    readonly graph: unknown;
    readonly imports: Record<string, PackProgramImport>;
    readonly artifacts: readonly (readonly [string, unknown])[];
  },
): Promise<string> {
  const entry = resolve(temporary, 'compiled/entry.mjs');
  await mkdir(resolve(temporary, 'compiled'), { recursive: true });
  // These sealed compiler facts are data. Keeping them out of the executable
  // loader avoids compiling and caching the complete graph again as a JS literal.
  await writeFile(
    resolve(temporary, 'compiled/programs.json'),
    JSON.stringify({
      graph: bundle.graph,
      imports: bundle.imports,
      artifacts: bundle.artifacts,
      definitions: records.map((record) => [record.definition.guid, record.definition.evidence]),
      tools: [...projection.tools],
    }),
  );
  // Generated native programs need only this filesystem/Pack owner. Importing
  // the DevKit facade here also activates unrelated browser/build dependencies.
  const bundledHost = new URL('./pack-program-host.mjs', import.meta.url);
  const programHost = existsSync(fileURLToPath(bundledHost))
    ? bundledHost
    : new URL('../../dist/pack-program-host.mjs', import.meta.url);
  await writeFile(
    entry,
    `import { readFile } from 'node:fs/promises';
import { loadPackProgram } from ${JSON.stringify(import.meta.resolve('@forgeax/engine-pack/runtime'))};
import { createNodePackProgramHost } from ${JSON.stringify(programHost.href)};
const { graph, imports, artifacts, definitions: definitionRows, tools: toolRows } =
  JSON.parse(await readFile(new URL('./programs.json', import.meta.url), 'utf8'));
const programHost = createNodePackProgramHost(${JSON.stringify(resolve(temporary, 'programs'))});
const programs = new Map(artifacts.map(([key, selection]) => {
  const artifact = { ...graph, ...selection };
  return [key, { exportSource: async () => artifact, load: async () => (await loadPackProgram(artifact, imports, programHost)).unwrap() }];
}));
const definitions = new Map(definitionRows);
const tools = new Map(toolRows);
export function createPrograms(sessionId, contextId, sessionGeneration) {
  return Object.freeze({ sessionId, contextId, sessionGeneration, target: ${JSON.stringify(target)}, programs, definitions, tools, imports, programHost });
}
`,
  );
  return entry;
}

function collectCompiledNodeChunks(
  output: Awaited<ReturnType<typeof build>> | undefined,
  bindings: ReadonlyMap<string, { readonly key: string; readonly binding: PackProgramImport }>,
  watchFiles: Set<string>,
): {
  readonly modules: Record<string, string>;
  readonly entryFiles: Map<string, string>;
} {
  const chunks = output && !Array.isArray(output) && 'output' in output ? output.output : [];
  const modules: Record<string, string> = {};
  const entryFiles = new Map<string, string>();
  for (const chunk of chunks) {
    if (chunk.type !== 'chunk')
      throw new TypeError(
        `plugin program resource requires a portable producer: ${chunk.fileName}`,
      );
    if (chunk.facadeModuleId !== null) entryFiles.set(chunk.facadeModuleId, chunk.fileName);
    for (const [moduleId, rendered] of Object.entries(chunk.modules)) {
      if (rendered.renderedLength === 0) continue;
      const cleanId = moduleId.split('?')[0] ?? moduleId;
      if (cleanId.startsWith('/')) watchFiles.add(cleanId);
    }
    modules[chunk.fileName] = rewriteModuleSpecifiers(
      chunk.code,
      chunk.fileName,
      (specifier) => bindings.get(specifier)?.key,
    );
  }
  return { modules, entryFiles };
}

async function persistCachedNodePluginBundle(args: {
  readonly cachePath: string;
  readonly facts: ProjectFacts;
  readonly target: 'build' | 'host';
  readonly inventory: PluginSourceInventory;
  readonly watchFiles: ReadonlySet<string>;
  readonly imports: Record<string, PackProgramImport>;
  readonly graph: unknown;
  readonly artifacts: readonly (readonly [string, unknown])[];
  readonly producerIdentity: string;
}): Promise<void> {
  const {
    cachePath,
    facts,
    target,
    inventory,
    watchFiles,
    imports,
    graph,
    artifacts,
    producerIdentity,
  } = args;
  try {
    const watchFileDigests: Array<readonly [string, string]> = [];
    for (const filePath of [...watchFiles].sort()) {
      const digest = await computeFileContentDigest(filePath, inventory);
      if (digest === undefined) return;
      watchFileDigests.push([filePath, digest]);
    }
    const payload: CachedNodePluginBundle = {
      schemaVersion: BUILD_PLUGIN_CACHE_SCHEMA_VERSION,
      target,
      rootGuid: facts.roots[target],
      watchFileDigests,
      imports,
      graph,
      artifacts,
      producerIdentity,
    };
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFileAtomic(cachePath, JSON.stringify(payload));
  } catch {
    // Cache persistence failures on read-only project roots must never fail builds.
  }
}

export type NodePluginResolution = Pick<InlineConfig, 'resolve' | 'plugins'> &
  Pick<PluginProgramBuildOptions, 'tools'>;

export async function compileNodePluginPrograms(
  facts: ProjectFacts,
  target: 'build' | 'host',
  inventory: PluginSourceInventory,
  temporary: string,
  { tools: admittedTools, ...resolution }: NodePluginResolution = {},
  trace: <T>(stage: string, operation: () => Promise<T>) => Promise<T> = (_stage, operation) =>
    operation(),
): Promise<{
  readonly entry: string;
  readonly watchFiles: ReadonlySet<string>;
  readonly producerIdentity: string;
}> {
  // The selected realm root and its references own execution placement.
  // Sharing a Pack source does not make another realm's plugins executable here.
  const records = pluginAssetClosure(inventory, facts.roots[target]);
  const tools = await trace('host-compile-tools', async () => {
    if (admittedTools === undefined) return readProjectToolContracts(facts.root, inventory);
    for (const record of inventory.assets.values()) {
      if (record.source.toolContract) {
        await assertPluginSourceInputs(inventory, facts.root);
        break;
      }
    }
    return admittedTools;
  });
  const projection = projectPluginPrograms(records, target, tools, facts.root);
  const entries = [...projection.programs];
  const watchFiles = new Set<string>();
  const resolveProgramImport = createNodePackProgramResolver(facts.root, trace);
  const cacheKey =
    entries.length > 0 && target === 'build'
      ? await computeBuildPluginCacheKey(facts, target, records, tools)
      : undefined;
  const cachePath =
    cacheKey === undefined
      ? undefined
      : resolve(facts.root, '.forgeax', 'cache', 'build-plugins', `${cacheKey}.json`);
  if (cachePath !== undefined) {
    const cached = await trace('host-compile-cache-check', () =>
      tryReadCachedNodePluginBundle(cachePath, facts, target, inventory, resolveProgramImport),
    );
    if (cached !== undefined) {
      await trace('host-compile-fence', () => assertPluginSourceInputs(inventory, facts.root));
      for (const [filePath] of cached.watchFileDigests) watchFiles.add(filePath);
      const entry = await emitCompiledNodePluginEntry(
        temporary,
        target,
        records,
        projection,
        cached,
      );
      return {
        entry,
        watchFiles,
        producerIdentity: cached.producerIdentity,
      };
    }
  }
  const bindings = new Map<string, { key: string; binding: PackProgramImport }>();
  const identities = new Map<string, Promise<string>>();
  const project = pathToFileURL(resolve(facts.root, 'package.json')).href;
  const recordExternal = async (url: string, key: string, supplied?: PackProgramImport) => {
    if (!bindings.has(url)) {
      let identity = identities.get(url);
      if (!identity) {
        identity = supplied ? Promise.resolve(supplied.identity) : nativeModuleIdentity(url);
        identities.set(url, identity);
      }
      bindings.set(url, { key, binding: { identity: await identity, url } });
    }
    return { id: url, external: true as const };
  };
  const output = entries.length
    ? await trace('host-compile-vite', () =>
        build({
          ...resolution,
          root: facts.root,
          configFile: false,
          logLevel: 'silent',
          plugins: [
            {
              name: 'forgeax:build-native-identity',
              enforce: 'pre',
              resolveId: {
                // Preserve native identities before Vite's own alias hook rewrites their IDs.
                order: 'pre',
                async handler(id, importer) {
                  if (
                    id.startsWith('virtual:') ||
                    id.startsWith('\0') ||
                    id.startsWith('.') ||
                    isAbsolute(id)
                  )
                    return undefined;
                  if (
                    isBuiltin(id) ||
                    id === '@deepseek-ai/cordis' ||
                    id === '@forgeax/engine' ||
                    id.startsWith('@forgeax/engine/') ||
                    id.startsWith('@forgeax/engine-')
                  ) {
                    const key =
                      isBuiltin(id) && !id.startsWith('node:')
                        ? `node:${id}`
                        : id === '@forgeax/engine-plugin'
                          ? '@forgeax/engine/plugin'
                          : id === '@forgeax/engine-tool-runtime'
                            ? '@forgeax/engine/tool-runtime'
                            : id;
                    const binding = await resolveProgramImport(key);
                    return recordExternal(binding.url, key, binding);
                  }
                  const resolved = await this.resolve(id, importer, { skipSelf: true });
                  if (!resolved?.external) return resolved;
                  const parent =
                    importer && isAbsolute(importer)
                      ? pathToFileURL(importer.split('?')[0] ?? importer).href
                      : project;
                  const url = resolveImport(resolved.id, parent);
                  return recordExternal(url, await nativeModuleKey(facts.root, url, importer));
                },
              },
            },
            ...(resolution.plugins ?? []),
            pluginRuntimeProjection(facts.root, inventory.sourceInputs),
            {
              name: 'forgeax:build-inputs',
              async buildStart() {
                for (const [, value] of entries)
                  await trace('host-compile-inputs', () =>
                    capturePluginProgramInputs(
                      facts.root,
                      inventory,
                      value.module,
                      async (specifier, importer) => (await this.resolve(specifier, importer))?.id,
                    ),
                  );
              },
              async buildEnd() {
                assertPluginProgramGraphInputs(facts.root, inventory, this.getModuleIds(), (id) =>
                  this.getModuleInfo(id),
                );
                await assertPluginSourceInputs(inventory, facts.root);
                inventory.sourceSnapshot.releaseResolvers();
              },
            },
          ],
          build: {
            ssr: true,
            write: false,
            target: 'node22',
            minify: false,
            rollupOptions: {
              input: Object.fromEntries(
                entries.map(([, value], index) => [
                  `program-${index}`,
                  exportModule(value.module, value.export),
                ]),
              ),
              preserveEntrySignatures: 'strict',
              output: {
                format: 'es',
                entryFileNames: '[name].mjs',
                chunkFileNames: '[name]-[hash].mjs',
              },
            },
          },
        }),
      )
    : undefined;
  const { modules, entryFiles } = collectCompiledNodeChunks(output, bindings, watchFiles);
  for (const [, value] of entries) {
    const cleanId = value.module.split('?')[0] ?? value.module;
    if (cleanId.startsWith('/')) watchFiles.add(cleanId);
  }
  const imports = Object.fromEntries(
    [...bindings.values()].map(({ key, binding }) => [key, binding]),
  );
  const selections = entries.map(([key, value]) => {
    const entry = entryFiles.get(`\0${exportModule(value.module, value.export)}`);
    if (entry === undefined) throw new TypeError(`missing compiled plugin export ${key}`);
    return [key, entry] as const;
  });
  const { graph, programs: artifacts } = preparePackProgramSelections(
    { modules, imports: packProgramImportIdentities(imports) },
    selections,
    'default',
  ).unwrap();
  await trace('host-compile-fence', () => assertPluginSourceInputs(inventory, facts.root));
  const entry = await emitCompiledNodePluginEntry(temporary, target, records, projection, {
    graph,
    imports,
    artifacts,
  });
  const producerIdentity = `sha256:${sha256(
    JSON.stringify([
      target,
      facts.roots[target],
      artifacts,
      records.map(({ definition }) => [definition.guid, definition.asset]),
    ]),
  )}`;
  if (cachePath !== undefined) {
    await persistCachedNodePluginBundle({
      cachePath,
      facts,
      target,
      inventory,
      watchFiles,
      imports,
      graph,
      artifacts,
      producerIdentity,
    });
  }
  return {
    entry,
    watchFiles,
    producerIdentity,
  };
}
