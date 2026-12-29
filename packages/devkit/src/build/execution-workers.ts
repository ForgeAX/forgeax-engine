import { type Dirent, existsSync, readdirSync, readFileSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ExecutionWorker, ExecutionWorkersOptions } from '@forgeax/engine-app';
import { PACK_PROGRAM_WORKER_SOURCE } from '@forgeax/engine-pack/runtime-browser';
import { MATERIAL_WGSL_PROFILE } from '@forgeax/engine-shader-compiler';
import MagicString from 'magic-string';
import ts from 'typescript';
import { normalizePath, type Plugin, type Rollup, searchForWorkspaceRoot } from 'vite';
import { browserDependencyScanEntries, runtimeDependencyEntries } from '../engine-binding.js';
import {
  literalMarkerSpans,
  moduleSpecifierEdits,
  visitModuleSyntax,
} from './module-specifiers.js';
import { PACK_PROGRAM_ENGINE_IMPORTS, runtimeProgramIdentity } from './pack-program-imports.js';

function emitRuntimeEntry(
  context: Pick<Rollup.PluginContext, 'emitFile'>,
  id: string,
  name: string,
) {
  const reference = context.emitFile({ type: 'chunk', id, name, preserveSignature: 'strict' });
  return `import.meta.ROLLUP_FILE_URL_${reference}`;
}

/** Link the URL-loaded bootstrap into the same content-addressed module graph as the page. */
export function executionBootstrapEntry(generatedRoot: string): Plugin {
  const host = normalizePath(resolve(generatedRoot, 'main.ts'));
  const bootstrap = resolve(generatedRoot, 'execution-bootstrap.ts');
  return {
    name: 'forgeax:execution-bootstrap-entry',
    apply: 'build',
    enforce: 'pre',
    transform(code, id) {
      if (normalizePath(id.split('?')[0] ?? id) !== host) return null;
      const pattern =
        /new URL\(\s*(['"])\.\/execution-bootstrap\.ts\1\s*,\s*import\.meta\.url\s*,?\s*\)/g;
      const matches = [...code.matchAll(pattern)];
      if (matches.length === 0) return null;
      const reference = emitRuntimeEntry(this, bootstrap, 'execution-bootstrap');
      const output = new MagicString(code);
      for (const match of matches) {
        if (match.index === undefined) continue;
        output.overwrite(
          match.index,
          match.index + match[0].length,
          `new URL(${reference}, import.meta.url)`,
        );
      }
      return { code: output.toString(), map: output.generateMap({ hires: true }) };
    },
  };
}

const require = createRequire(import.meta.url);
async function canonicalModuleId(id: string): Promise<string> {
  const file = id.split('?')[0] ?? id;
  return isAbsolute(file) ? normalizePath(await realpath(file)) + id.slice(file.length) : id;
}
function moduleIdentity(id: string): string {
  const file = id.split('?')[0] ?? id;
  if (!isAbsolute(file)) return id;
  // Compare identity without cache versions; preserve them on the actual Vite load URL.
  const query = id
    .slice(file.length + 1)
    .split('&')
    .filter((part) => !/^v(?:=|$)/.test(part))
    .join('&');
  return file + (query ? `?${query}` : '');
}

export const engineCapabilityMeta = 'forgeax.engineCapability';
/** Vite plugin API of {@link executionWorkerEntries}. */
export interface ExecutionWorkerEntriesApi {
  /** Modules emitted as public Engine facade chunks in this build. */
  readonly facadeModules: ReadonlySet<string>;
  /** Public entries imported directly by portable Runtime Pack programs. */
  readonly runtimeFacadeModules: ReadonlySet<string>;
}
export const executionWorkerEntriesName = 'forgeax:execution-worker-entries';
export interface EngineCapabilityMeta {
  readonly specifier: string;
  readonly reference?: string;
}

export { browserDependencyScanEntries, runtimeDependencyEntries };

const staticPackTaskUrlPrefix = 'virtual:forgeax/static-pack-task-url:';
const disabledRuntimePackTasksId = '\0forgeax:disabled-runtime-pack-tasks';
const disabledVideoBridgeId = '\0forgeax:disabled-video-frame-bridge';
const disabledBasisFactoryId = '\0forgeax:disabled-basis-factory';
const disabledShaderCompilerId = '\0forgeax:disabled-shader-compiler';
const disabledAcornParserId = '\0forgeax:disabled-acorn-parser';
export const staticPackEntryUrlPrefix = 'forgeax-pack-task:///';

const SKIP_SCAN_DIRS = new Set(['node_modules', '.git', '.forgeax', '.assetlib', 'dist']);

function shouldSkipScanDir(name: string): boolean {
  return SKIP_SCAN_DIRS.has(name) || name.startsWith('dist-');
}
const BASIS_TEXT_PATTERN =
  /\b(?:transcodeBasis|transcodeKtx2|ktx2\.transcode|ktx2BasisDecoderPlugin)\b|"compressionMode"\s*:\s*"(?:etc1s|uastc)"/;
const SHADER_COMPILER_TEXT_PATTERN =
  /@forgeax\/engine(?:-shader-compiler|\/shader-compiler)|\b(?:prepareShaderProgramCompiler|prepareShaderCompiler|rebuildMaterialSourcePrograms|translateGlslProgram|translateGlslStage)\b/;
const SOURCE_SHADER_MATERIAL_PATTERN =
  /\b(?:Materials|MeshRenderer|defineMaterial|createMaterial)\b|["']material\/|"kind"\s*:\s*"material"/;
const SOURCE_SHADER_COMPILER_TEXT_PATTERN = new RegExp(
  `${SHADER_COMPILER_TEXT_PATTERN.source}|${SOURCE_SHADER_MATERIAL_PATTERN.source}`,
);

function readProjectShaderPublication(projectRoot: string): 'compiled' | 'source' {
  try {
    const pkg = JSON.parse(readFileSync(resolve(projectRoot, 'package.json'), 'utf8')) as {
      readonly forgeax?: { readonly shaderPublication?: unknown };
    };
    return pkg.forgeax?.shaderPublication === 'compiled' ? 'compiled' : 'source';
  } catch {
    return 'source';
  }
}

function findProjectRootForClosure(startDir: string | undefined): string | undefined {
  if (!startDir) return undefined;
  let current = resolve(startDir);
  for (;;) {
    if (existsSync(resolve(current, 'forge.json'))) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function scanProjectTree(
  dir: string,
  predicate: (fullPath: string, isText: boolean) => boolean,
): boolean {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (shouldSkipScanDir(entry.name)) continue;
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      if (scanProjectTree(full, predicate)) return true;
    } else if (entry.isFile()) {
      const isText = /\.(?:[cm]?[jt]sx?|json)$/i.test(entry.name);
      if (predicate(full, isText)) return true;
    }
  }
  return false;
}

function projectFileMatches(fullPath: string, pattern: RegExp): boolean {
  try {
    return pattern.test(readFileSync(fullPath, 'utf8'));
  } catch {
    return false;
  }
}

function detectProjectBasisUsage(projectRoot: string | undefined): boolean {
  if (process.env.FORGEAX_CODEC_BASIS === '1') return true;
  if (!projectRoot) return true;
  return scanProjectTree(
    projectRoot,
    (full, isText) =>
      /\.(?:ktx2|basis)$/i.test(full) || (isText && projectFileMatches(full, BASIS_TEXT_PATTERN)),
  );
}

function detectProjectShaderCompilerUsage(
  projectRoot: string | undefined,
  explicitPublication?: 'compiled' | 'source',
): boolean {
  if (process.env.FORGEAX_SHADER_COMPILER === '1') return true;
  if (!projectRoot) return true;
  const pattern =
    (explicitPublication ?? readProjectShaderPublication(projectRoot)) === 'compiled'
      ? SHADER_COMPILER_TEXT_PATTERN
      : SOURCE_SHADER_COMPILER_TEXT_PATTERN;
  return scanProjectTree(
    projectRoot,
    (full, isText) =>
      /\.(?:glsl|vert|frag|comp)$/i.test(full) || (isText && projectFileMatches(full, pattern)),
  );
}

function disabledBasisFactoryStub(): string {
  const msg = 'Basis Universal KTX2 transcoder disabled: build contains no KTX2/Basis textures.';
  return `export default async function createBasisModule() { throw new Error(${JSON.stringify(msg)}); }
export async function compileBasisWasm() { return undefined; }`;
}

function disabledShaderCompilerStub(): string {
  const msg = 'Runtime shader compiler disabled: build uses pre-cooked shader programs.';
  const fail = `() => { throw new Error(${JSON.stringify(msg)}); }`;
  const profile = JSON.stringify(MATERIAL_WGSL_PROFILE);
  return `const fail = ${fail};
export const MATERIAL_RASTER_SOURCES_PATH = 'material-raster-sources.json';
export async function prepareShaderCompiler() { throw new Error(${JSON.stringify(msg)}); }
export async function prepareShaderProgramCompiler() { throw new Error(${JSON.stringify(msg)}); }
export async function prepareSourceOnlyShaderProgramCompiler() {
  return {
    ok: true,
    value: Object.freeze({
      profile: Object.freeze(${profile}),
      sourceOnly: true,
      prepareMaterial: fail,
      compile: fail,
    }),
  };
}
export const compileMaterialSelection = fail;
export const compileRayMaterialSelection = fail;
export const rebuildMaterialRasterProgram = fail;
export const rebuildMaterialSourcePrograms = fail;
export const selectMaterialRasterSources = fail;
export const readMaterialSourceModules = fail;
export const publishMaterialSourceModules = fail;
export const translateGlslProgram = fail;
export const translateGlslStage = fail;
export const engineMaterialArtifactReceipt = fail;
export const engineMaterialParamSchema = fail;
export const engineShaderDefines = fail;
export const engineShaderSourceImports = fail;
export const prepareEngineShaderSource = fail;
export const materialVertexInputs = fail;
export const manifestMalformed = fail;
export const shaderCompilerProfilesEqual = fail;
export class ShaderError extends Error {
  constructor(init) { super(init?.message ?? ${JSON.stringify(msg)}); }
}`;
}

function disabledRuntimePackImportStub(): string {
  return `const disabledError = () => new Error('Runtime Pack build tasks disabled by build closure');
const emptyCatalog = Object.freeze({
  enumerate: async () => ({ ok: true, value: [], revisions: [] }),
  subscribe: () => () => {},
  openPackage: () => undefined,
  retainArtifact: () => undefined,
});
export function createRuntimePackTaskKinds() { throw disabledError(); }
export const runtimePackTaskKinds = Object.freeze({});
export function projectRuntimePackTools() { return undefined; }
export class RuntimePackProducer {
  catalog = emptyCatalog;
  rows() { return []; }
  catalogRow() { return undefined; }
  async fetch() { return new Response(null, { status: 404 }); }
  async admit() { throw disabledError(); }
  async generate() { throw disabledError(); }
  withdraw() {}
  dispose() {}
}`;
}

function loadDisabledOptionalStub(id: string): string | undefined {
  if (id === disabledRuntimePackTasksId) return disabledRuntimePackImportStub();
  if (id === disabledVideoBridgeId) {
    return 'export function closeVideoFrameEndpoints() {} export function videoFrameBridgePlugin() { return { name: "video-bridge-disabled", apply() {} }; }';
  }
  if (id === disabledBasisFactoryId) return disabledBasisFactoryStub();
  if (id === disabledShaderCompilerId) return disabledShaderCompilerStub();
  if (id === disabledAcornParserId) return disabledAcornStub();
  return undefined;
}

function disabledAcornStub(): string {
  const msg = 'Pack program AST verification disabled: build has no dynamic Runtime Packs.';
  return `export function parse() { throw new Error(${JSON.stringify(msg)}); }`;
}

export function staticPackTaskUrlSpecifier(path: string): string {
  return `${staticPackTaskUrlPrefix}${path}`;
}

/**
 * Keep runtime entries and URL-loaded project plugins in one module graph.
 *
 * `hostRoot` is the generated player host. In builds its Engine imports join
 * the player's own module graph, so startup loads bundled Engine chunks rather
 * than one public facade file per capability; programs still use the facades.
 */
function normalizeRapierWasmGlue(code: string, id: string): { code: string; map: null } | null {
  const cleanId = normalizePath(id.split('?')[0] ?? id);
  if (!/\/pkg\/rapier(?:-simd)?\.mjs$/.test(cleanId)) return null;
  const pattern = /new URL\(\s*(['"])rapier_wasm(?:2d|3d)_bg\.wasm\1\s*,\s*import\.meta\.url\s*\)/g;
  if (!pattern.test(code)) return null;
  const replacement = cleanId.endsWith('/rapier-simd.mjs')
    ? 'new URL("./rapier-simd.wasm", import.meta.url)'
    : 'new URL("./rapier.wasm", import.meta.url)';
  return { code: code.replace(pattern, replacement), map: null };
}

export function executionWorkerEntries(
  runtimeImports: readonly string[] = PACK_PROGRAM_ENGINE_IMPORTS,
  delivery: 'browser' | 'native' = 'browser',
  hostRoot?: string,
  workers: ExecutionWorkersOptions | 'unavailable' = {},
  expectedRuntimeIdentity?: string,
  closure?: {
    readonly runtimePacks?: boolean;
    readonly videoBridge?: boolean;
    readonly shaderPublication?: 'compiled' | 'source';
  },
): Plugin {
  let building = false;
  let base = '/';
  let root = '';
  let allowedFiles: string[] | undefined;
  const virtual = 'virtual:forgeax/pack-program-imports';
  const importTableMarker = '__forgeax_delivered_program_imports__';
  let runtimeIdentity = '';
  const prepareIdentity = async (
    engineManifest: Rollup.PartialResolvedId | null,
  ): Promise<string> => {
    if (!engineManifest || engineManifest.external)
      throw new Error('Engine manifest unavailable from the Vite host');
    const selected = await runtimeProgramIdentity(engineManifest.id);
    if (expectedRuntimeIdentity !== undefined && expectedRuntimeIdentity !== selected)
      throw new Error(
        'The Engine changed after Runtime Pack preparation. Finish building the Engine, then retry the project build.',
      );
    runtimeIdentity = selected;
    return selected;
  };
  const externalPrefix = 'forgeax-host-import:';
  const hostPrefix = hostRoot === undefined ? undefined : `${normalizePath(resolve(hostRoot))}/`;
  const hostModule = (filename: string): boolean =>
    hostPrefix !== undefined && normalizePath(filename).startsWith(hostPrefix);
  const facades = new Map<string, string>();
  const facadeModules = new Set<string>();
  const runtimeFacadeModules = new Set<string>();
  const staticPackTaskReferences = new Set<string>();
  const imports = new Map<string, string>();
  const admitDevelopmentModule = (id: string): void => {
    const file = id.split('?')[0];
    // URL-only runtime imports do not pass through Vite's static import
    // analysis. Admit only their resolved entry files, including installed
    // package realpaths outside the project; Vite owns subsequent imports.
    if (allowedFiles && file && isAbsolute(file) && !allowedFiles.includes(normalizePath(file)))
      allowedFiles.push(normalizePath(file));
  };
  const developmentModule = (specifier: string, id: string): string => {
    const key = externalPrefix + encodeURIComponent(specifier);
    const previous = imports.get(key);
    if (previous && moduleIdentity(previous) !== moduleIdentity(id))
      throw new Error(`Engine capability resolves to multiple modules in one player: ${specifier}`);
    // Pin one actual URL, including its first transport version, for this player.
    const selected = previous ?? id;
    imports.set(key, selected);
    admitDevelopmentModule(selected);
    return selected;
  };
  const developmentModuleUrl = (id: string): string => {
    const file = id.split('?')[0] ?? id;
    const query = id.slice(file.length);
    const pathname = pathToFileURL(file).pathname;
    const url = file.startsWith(`${root}/`)
      ? `${base}${pathname.slice(pathToFileURL(`${root}/`).pathname.length)}`
      : `${base}@fs${pathname}`;
    return `new URL(${JSON.stringify(`${url}${query}`)}, globalThis.location.origin).href`;
  };
  const linkedEdges = new Map<string, { imports: string[]; dynamicImports: string[] }>();
  const owners = new Map<string, Promise<string | undefined>>();
  const ownerName = (directory: string): Promise<string | undefined> => {
    const known = owners.get(directory);
    if (known !== undefined) return known;
    const pending = (async () => {
      try {
        const manifest = JSON.parse(await readFile(resolve(directory, 'package.json'), 'utf8'));
        if (typeof manifest.name === 'string') return manifest.name;
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
      }
      return dirname(directory) === directory ? undefined : ownerName(dirname(directory));
    })();
    owners.set(directory, pending);
    return pending;
  };
  const engineOwner = async (directory: string): Promise<boolean> => {
    const name = await ownerName(directory);
    return (
      name === '@forgeax/engine' ||
      name === '@forgeax/modeling-kernel' ||
      name?.startsWith('@forgeax/engine-') === true
    );
  };
  const admitModuleResources = async (code: string, id: string): Promise<void> => {
    if (!code.includes('new URL(')) return;
    const filename = id.split('?')[0] ?? id;
    if (!isAbsolute(filename) || !(await engineOwner(dirname(filename)))) return;
    const resources: string[] = [];
    visitModuleSyntax(code, filename, (node, source) => {
      if (!ts.isNewExpression(node) || node.expression.getText(source) !== 'URL') return;
      const [path, base] = node.arguments ?? [];
      if (
        path &&
        ts.isStringLiteralLike(path) &&
        /^\.{1,2}\//.test(path.text) &&
        base?.getText(source) === 'import.meta.url'
      )
        resources.push(resolve(dirname(filename), path.text.split(/[?#]/)[0] ?? path.text));
    });
    for (const path of resources) admitDevelopmentModule(await canonicalModuleId(path));
  };
  const disabledAppWorker = async (
    source: string,
    id: string,
  ): Promise<ExecutionWorker | undefined> => {
    if (source === './solver-worker-entry.mjs') {
      return workers === 'unavailable' &&
        (await ownerName(dirname(id.split('?')[0] ?? id))) === '@forgeax/engine-physics-rapier3d'
        ? 'kernels'
        : undefined;
    }
    const kind = source.slice(2, source.indexOf('-worker-runtime'));
    // The Engine Worker owns the task pool; shared kernels are one consumer.
    const worker = kind === 'task' ? 'engine' : kind;
    if (
      (worker === 'engine' || worker === 'render') &&
      (workers === 'unavailable' || workers[worker] === false) &&
      (await ownerName(dirname(id.split('?')[0] ?? id))) === '@forgeax/engine-app'
    )
      return worker;
    return undefined;
  };
  function rewriteVitePreloadHelper(
    code: string,
    id: string,
    error: (message: string) => never,
  ): { readonly code: string; readonly map: null } {
    // Vite owns DOM CSS loading, URL resolution, CSP and error events. The
    // same graph also runs without a document: there, keep native import
    // results and failures instead of entering Vite's Window-only handler.
    const source = ts.createSourceFile(id, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        const fn = declaration.initializer;
        if (
          !ts.isIdentifier(declaration.name) ||
          declaration.name.text !== '__vitePreload' ||
          !fn ||
          !ts.isFunctionExpression(fn) ||
          !fn.parameters[0] ||
          !ts.isIdentifier(fn.parameters[0].name)
        )
          continue;
        const offset = fn.body.getStart(source) + 1;
        return {
          code: `${code.slice(0, offset)}\nif (typeof document === 'undefined') return ${fn.parameters[0].name.text}();\n${code.slice(offset)}`,
          map: null,
        };
      }
    }
    return error('Vite preload helper no longer exposes its native import function');
  }

  const registerFacadeReference = (
    ctx: Pick<Rollup.PluginContext, 'emitFile' | 'error'>,
    id: string,
    resolvedId: string,
    identity: string,
  ): { readonly external: string; readonly reference: string } => {
    let reference = facades.get(identity);
    if (!reference) {
      reference = ctx.emitFile({ type: 'chunk', id: resolvedId, preserveSignature: 'strict' });
      facades.set(identity, reference);
      facadeModules.add(resolvedId);
    }
    const external = externalPrefix + encodeURIComponent(id);
    const previous = imports.get(external);
    if (previous && previous !== reference)
      ctx.error(
        `Engine capability resolves to multiple modules in one player: ${id}; previous=${[...facades].find(([, value]) => value === previous)?.[0]}; current=${resolvedId}`,
      );
    imports.set(external, reference);
    return { external, reference };
  };
  const shouldStubEngineImport = async (id: string, filename: string): Promise<boolean> =>
    building &&
    closure?.runtimePacks === false &&
    id === '@forgeax/engine-import' &&
    isAbsolute(filename) &&
    (await ownerName(dirname(filename))) === '@forgeax/engine-app';
  let usesBasisCache: boolean | undefined;
  let usesShaderCompilerCache: boolean | undefined;
  const projectUsesBasis = (): boolean => {
    usesBasisCache ??= detectProjectBasisUsage(findProjectRootForClosure(hostRoot ?? root));
    return usesBasisCache;
  };
  const projectUsesShaderCompiler = (): boolean => {
    usesShaderCompilerCache ??= detectProjectShaderCompilerUsage(
      findProjectRootForClosure(hostRoot ?? root),
      closure?.shaderPublication,
    );
    return usesShaderCompilerCache;
  };
  const resolveDisabledNonEngineStub = async (
    id: string,
    importer: string | undefined,
  ): Promise<string | undefined> => {
    if (!building || !importer) return undefined;
    const filename = importer.split('?')[0] ?? importer;
    if (!isAbsolute(filename)) return undefined;
    if (closure?.videoBridge === false && /video-frame-bridge-plugin/.test(id)) {
      if ((await ownerName(dirname(filename))) === '@forgeax/engine-app') {
        return disabledVideoBridgeId;
      }
    }
    if (id === 'acorn' && closure?.runtimePacks === false) {
      if ((await ownerName(dirname(filename))) === '@forgeax/engine-pack') {
        return disabledAcornParserId;
      }
    }
    return undefined;
  };
  const resolveDisabledOptionalStub = (id: string, filename: string): string | undefined => {
    if (!building || delivery === 'native' || !isAbsolute(filename)) return undefined;
    if (id === '@forgeax/engine-codec/basis-factory' && !projectUsesBasis()) {
      return disabledBasisFactoryId;
    }
    if (
      (id === '@forgeax/engine-shader-compiler/program' ||
        id === '@forgeax/engine/shader-compiler/program') &&
      !projectUsesShaderCompiler()
    ) {
      return disabledShaderCompilerId;
    }
    return undefined;
  };
  const resolveEngineCapability = async (
    ctx: Rollup.PluginContext,
    id: string,
    importer: string,
    filename: string,
    options: Parameters<Rollup.PluginContext['resolve']>[2],
  ) => {
    const stub = resolveDisabledOptionalStub(id, filename);
    if (stub !== undefined) return stub;
    if (await shouldStubEngineImport(id, filename)) return disabledRuntimePackTasksId;
    if (building && isAbsolute(filename) && (await engineOwner(dirname(filename)))) return null;
    const resolved = await ctx.resolve(id, importer, { ...options, skipSelf: true });
    if (!resolved || resolved.external) ctx.error(`Engine capability unavailable: ${id}`);
    resolved.id = await canonicalModuleId(resolved.id);
    if (!building) {
      resolved.id = developmentModule(id, resolved.id);
      return {
        ...resolved,
        meta: {
          ...resolved.meta,
          [engineCapabilityMeta]: { specifier: id } satisfies EngineCapabilityMeta,
        },
      };
    }
    if (hostModule(filename) && runtimeImports.length === 0 && closure?.runtimePacks === false)
      return resolved;
    const { external, reference } = registerFacadeReference(
      ctx,
      id,
      resolved.id,
      moduleIdentity(resolved.id),
    );
    if (hostModule(filename)) return resolved;
    return {
      id: external,
      external: true,
      meta: {
        [engineCapabilityMeta]: { specifier: id, reference } satisfies EngineCapabilityMeta,
      },
    };
  };
  return {
    name: executionWorkerEntriesName,
    api: { facadeModules, runtimeFacadeModules } satisfies ExecutionWorkerEntriesApi,
    enforce: 'pre',
    configResolved(config) {
      base = config.base;
      root = normalizePath(config.root);
      allowedFiles = config.command === 'serve' ? config.server.fs.allow : undefined;
    },
    async resolveId(id, importer, options) {
      if (id === virtual || id.startsWith(staticPackTaskUrlPrefix)) return `\0${id}`;
      if (delivery === 'native') return null;
      if (id.startsWith(externalPrefix)) return { id, external: true };
      const nonEngineStub = await resolveDisabledNonEngineStub(id, importer);
      if (nonEngineStub !== undefined) return nonEngineStub;
      if (!importer || !/^@forgeax\/engine(?:$|[/-])/.test(id)) return null;
      return resolveEngineCapability(
        this,
        id,
        importer,
        importer.split('?')[0] ?? importer,
        options,
      );
    },
    async load(id) {
      const stub = loadDisabledOptionalStub(id);
      if (stub !== undefined) return stub;
      if (id.startsWith(`\0${staticPackTaskUrlPrefix}`)) {
        const path = id.slice(staticPackTaskUrlPrefix.length + 1);
        if (!building) {
          admitDevelopmentModule(path);
          return `export default ${developmentModuleUrl(path)};`;
        }
        const reference = this.emitFile({
          type: 'chunk',
          id: normalizePath(path),
          preserveSignature: 'strict',
        });
        staticPackTaskReferences.add(reference);
        return `export default import.meta.ROLLUP_FILE_URL_${reference};`;
      }
      if (id !== `\0${virtual}`) return null;
      const identity =
        runtimeIdentity ||
        (await prepareIdentity(
          await this.resolve('@forgeax/engine/package.json', undefined, { skipSelf: true }),
        ));
      if (delivery === 'native')
        return `export default ${JSON.stringify(Object.fromEntries(runtimeImports.map((specifier) => [specifier, { identity, url: `https://forgeax.package/modules/${encodeURIComponent(specifier)}` }])))};`;
      for (const specifier of runtimeImports) {
        const resolved = await this.resolve(specifier, undefined, { skipSelf: true });
        if (!resolved || resolved.external)
          this.error(`Runtime program import unavailable: ${specifier}`);
        resolved.id = await canonicalModuleId(resolved.id);
        const identity = moduleIdentity(resolved.id);
        let reference = facades.get(identity);
        if (building && !reference) {
          reference = this.emitFile({
            type: 'chunk',
            id: resolved.id,
            preserveSignature: 'strict',
          });
          facades.set(identity, reference);
          facadeModules.add(resolved.id);
        }
        if (building && reference) {
          runtimeFacadeModules.add(resolved.id);
          const external = externalPrefix + encodeURIComponent(specifier);
          const previous = imports.get(external);
          if (previous && previous !== reference)
            this.error(
              `Engine capability resolves to multiple modules in one player: ${specifier}`,
            );
          imports.set(external, reference);
        }
        if (!building) resolved.id = developmentModule(specifier, resolved.id);
      }
      const table = building
        ? `export default Object.freeze(${JSON.stringify(importTableMarker)});`
        : `export default { ${[...imports]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(
              ([key, id]) =>
                `${JSON.stringify(decodeURIComponent(key.slice(externalPrefix.length)))}: { identity: ${JSON.stringify(identity)}, url: ${developmentModuleUrl(id)} }`,
            )
            .join(',')} };`;
      // Literal imports stay in the same native module graph as the game.
      // Embedded hosts receive these namespaces instead of bundled substitutes.
      return `${table}
const modules = { ${runtimeImports.map((specifier) => `${JSON.stringify(specifier)}: () => import(${JSON.stringify(specifier)})`).join(',')} };
export function loadImport(specifier) {
  const load = modules[specifier];
  if (!load) throw new TypeError('Runtime program import unavailable: ' + specifier);
  return load();
}`;
    },
    resolveFileUrl({ referenceId, fileName, relativePath }) {
      if (!staticPackTaskReferences.has(referenceId)) return null;
      // Single HTML closes this emitted entry before publishing its embedded URL.
      return `(typeof globalThis.__forgeaxImport === 'function'
        ? ${JSON.stringify(`${staticPackEntryUrlPrefix}${fileName}`)}
        : new URL(${JSON.stringify(relativePath)}, import.meta.url).href)`;
    },
    renderChunk(code, chunk) {
      const output = new MagicString(code);
      if (code.includes(importTableMarker)) {
        // At render time every project capability has resolved. The ordinary
        // runtime table can now include the exact delivered public facades.
        const fields = [...imports]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([external, reference]) => {
            const specifier = decodeURIComponent(external.slice(externalPrefix.length));
            const path = posix.relative(posix.dirname(chunk.fileName), this.getFileName(reference));
            return `${JSON.stringify(specifier)}: { identity: ${JSON.stringify(runtimeIdentity)}, url: new URL(${JSON.stringify(path.startsWith('./') || path.startsWith('../') ? path : `./${path}`)}, import.meta.url).href }`;
          });
        const edits = literalMarkerSpans(code, chunk.fileName, importTableMarker);
        for (const edit of edits) output.overwrite(edit.start, edit.end, `{ ${fields.join(',')} }`);
      }
      const edges = { imports: [] as string[], dynamicImports: [] as string[] };
      const edits = moduleSpecifierEdits(code, chunk.fileName, (specifier, kind) => {
        const reference = imports.get(specifier);
        if (!reference) return undefined;
        edges[kind === 'static' ? 'imports' : 'dynamicImports'].push(specifier);
        const relative = posix.relative(posix.dirname(chunk.fileName), this.getFileName(reference));
        return relative.startsWith('./') || relative.startsWith('../') ? relative : `./${relative}`;
      });
      for (const edit of edits) output.overwrite(edit.start, edit.end, edit.text);
      linkedEdges.set(chunk.fileName, edges);
      return output.hasChanged()
        ? { code: output.toString(), map: output.generateMap({ hires: true }) }
        : null;
    },
    async configureServer(server) {
      if (runtimeImports.length > 0) {
        try {
          const environment = server.environments.client;
          if (!environment)
            throw new TypeError('Runtime program imports require a client environment');
          await prepareIdentity(
            (await environment.pluginContainer.resolveId('@forgeax/engine/package.json')) ?? null,
          );
          if (environment.depsOptimizer) {
            // Runtime capabilities can expose subpaths absent from App's main
            // entry graph. Discover their dependencies before freezing programs.
            const runtimeEntries: string[] = [];
            for (const specifier of runtimeImports) {
              const resolved = await environment.pluginContainer.resolveId(specifier);
              if (!resolved || resolved.external)
                throw new TypeError(`Runtime program import unavailable: ${specifier}`);
              const file = resolved.id.split('?')[0];
              if (file && isAbsolute(file)) runtimeEntries.push(normalizePath(file));
            }
            const entries = environment.config.optimizeDeps.entries;
            environment.config.optimizeDeps.entries = [
              ...new Set([
                ...(typeof entries === 'string' ? [entries] : (entries ?? ['**/*.html'])),
                ...runtimeEntries,
              ]),
            ];
          }
        } catch (cause) {
          await server.close();
          throw cause;
        }
      }
      server.middlewares.use((request, response, next) => {
        if (request.url?.split('?')[0] !== `${base}forgeax-pack-program-worker.js`) return next();
        response.setHeader('content-type', 'text/javascript');
        response.end(PACK_PROGRAM_WORKER_SOURCE);
      });
    },
    generateBundle(_options, bundle) {
      if (delivery === 'native') return;
      // Rolldown's renderChunk view has getter-only metadata. Update that
      // projection here; JS locators were already linked before hash finalization.
      const target = (id: string) => {
        const reference = imports.get(id);
        return reference ? this.getFileName(reference) : id;
      };
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue;
        const edges = linkedEdges.get(chunk.preliminaryFileName);
        chunk.imports = [...new Set([...chunk.imports, ...(edges?.imports ?? [])].map(target))];
        chunk.dynamicImports = [
          ...new Set([...chunk.dynamicImports, ...(edges?.dynamicImports ?? [])].map(target)),
        ];
      }
      this.emitFile({
        type: 'asset',
        fileName: 'forgeax-pack-program-worker.js',
        source: PACK_PROGRAM_WORKER_SOURCE,
      });
    },
    async config(config, environment) {
      building = environment.command === 'build';
      // The shared graph also runs in Workers. Vite's dynamic-import preload
      // helper accesses document, so emitted Worker imports must stay native.
      if (building) return { build: { modulePreload: false } };
      const root = config.root ?? process.cwd();
      const exclude = ['@forgeax/engine', '@forgeax/modeling-kernel'];
      let manifest: string;
      try {
        manifest = require.resolve('@forgeax/engine/package.json', {
          paths: [root],
        });
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw cause;
        // Source-only configuration probes need not install the public facade.
        return { optimizeDeps: { exclude } };
      }
      const { dependencies } = JSON.parse(await readFile(manifest, 'utf8')) as {
        readonly dependencies?: Readonly<Record<string, string>>;
      };
      // Worker runtime entries are served as native modules. Prebundling the
      // same Engine dependencies behind public plugin imports would create a
      // second set of component tokens and Scene module state in that Worker.
      // The umbrella manifest owns this package roster for pnpm and npm alike.
      exclude.push(
        ...Object.keys(dependencies ?? {}).filter(
          (name) => name.startsWith('@forgeax/engine-') || name === '@forgeax/modeling-kernel',
        ),
      );
      if (!exclude.includes('@forgeax/engine-app')) return { optimizeDeps: { exclude } };
      const appManifest = require.resolve('@forgeax/engine-app/package.json', {
        paths: [dirname(manifest)],
      });
      const extraManifests: string[] = [];
      // Generated dev/workspace hosts dynamically import `@forgeax/engine/ui` for
      // inspection after decoupling `@forgeax/engine-ui` from `@forgeax/engine-assets-runtime`.
      // Scan its browser entry upfront so Vite pre-bundles its third-party deps
      // instead of triggering a mid-session `full-reload`.
      if (exclude.includes('@forgeax/engine-ui')) {
        try {
          extraManifests.push(
            require.resolve('@forgeax/engine-ui/package.json', { paths: [dirname(manifest)] }),
          );
        } catch {}
      }
      // Independent runs snapshot dependencies outside the project. Worker
      // constructor URLs do not receive Vite's imported-module file admission.
      // Admit their App-owned output directory, not the surrounding snapshot.
      return {
        optimizeDeps: {
          exclude,
          // Excluded Engine modules keep their identity, but their dependencies
          // still need discovery before the first page starts using them.
          entries: await browserDependencyScanEntries(appManifest, extraManifests),
        },
        server: {
          fs: {
            allow: [
              ...(config.server?.fs?.allow === undefined ? [searchForWorkspaceRoot(root)] : []),
              resolve(dirname(appManifest), 'dist'),
            ],
          },
        },
      };
    },
    async transform(code, id) {
      if (!building) {
        await admitModuleResources(code, id);
        return null;
      }
      const rapierGlue = normalizeRapierWasmGlue(code, id);
      if (rapierGlue !== null) return rapierGlue;
      if (id === '\0vite/preload-helper.js') {
        return rewriteVitePreloadHelper(code, id, (message) => this.error(message));
      }
      // Only match the owned App and solver constructor sites. Let Rollup
      // emit ordinary entries before Vite creates isolated Worker bundles;
      // otherwise a later bootstrap import evaluates Engine singletons twice
      // in the same realm (components, schedules and scene instance state).
      return rewriteExecutionWorkerConstructors(this, code, id, {
        disabledAppWorker,
        ownerName,
        emitRuntimeEntry,
      });
    },
  };
}

const EXECUTION_WORKER_CONSTRUCTOR_PATTERN =
  /new Worker\(\s*new URL\(\s*(['"])(\.\/(?:(?:engine|render|task)-worker-runtime|solver-worker-entry)\.mjs)\1,\s*import\.meta\.url\s*\)/g;

async function rewriteExecutionWorkerConstructors(
  plugin: {
    resolve(
      source: string,
      importer: string,
      options: { readonly skipSelf: boolean },
    ): Promise<{ readonly id: string } | null>;
    error(message: string): never;
    emitFile: (file: {
      readonly type: 'chunk';
      readonly id: string;
      readonly fileName?: string;
    }) => string;
  },
  code: string,
  id: string,
  helpers: {
    readonly disabledAppWorker: (source: string, id: string) => Promise<string | undefined>;
    readonly ownerName: (dir: string) => Promise<string | undefined>;
    readonly emitRuntimeEntry: (
      context: {
        emitFile: (file: {
          readonly type: 'chunk';
          readonly id: string;
          readonly fileName?: string;
        }) => string;
      },
      resolvedId: string,
      name: string,
    ) => string;
  },
): Promise<{ code: string; map: ReturnType<MagicString['generateMap']> } | null> {
  const matches = [...code.matchAll(EXECUTION_WORKER_CONSTRUCTOR_PATTERN)];
  if (matches.length === 0) return null;
  const output = new MagicString(code);
  for (const match of matches.reverse()) {
    const source = match[2];
    if (source === undefined || match.index === undefined) continue;
    const worker = await helpers.disabledAppWorker(source, id);
    if (worker !== undefined) {
      // Keep the disabled path explicit if a consumer overrides its sealed policy.
      // No URL remains for Vite to emit an unreachable Worker graph.
      output.overwrite(
        match.index,
        match.index + match[0].length,
        `new Worker((() => { throw new Error(${JSON.stringify(`Execution Worker disabled by build policy: ${worker}`)}); })()`,
      );
      continue;
    }
    if (
      source === './solver-worker-entry.mjs' &&
      (await helpers.ownerName(dirname(id.split('?')[0] ?? id))) !==
        '@forgeax/engine-physics-rapier3d'
    )
      continue;
    const resolved = await plugin.resolve(source, id, { skipSelf: true });
    if (resolved === null) plugin.error(`Cannot resolve execution Worker ${source} from ${id}`);
    const reference = helpers.emitRuntimeEntry(plugin, resolved.id, basename(source, '.mjs'));
    output.overwrite(match.index, match.index + match[0].length, `new Worker(${reference}`);
  }
  if (!output.hasChanged()) return null;
  return { code: output.toString(), map: output.generateMap({ hires: true }) };
}
