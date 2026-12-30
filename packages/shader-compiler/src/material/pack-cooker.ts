import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isStandardRootModule } from '@forgeax/engine-pack';
import {
  collectMaterialCookRefs,
  type MaterialCookWasmProvenance,
  materialProgramContextForPass,
  materialProgramContextKey,
} from '@forgeax/engine-pack/material-cook';
import type { NativeCookDraft, NativeCooker } from '@forgeax/engine-pack/native-cooker';
import { admitRayMaterial, createMaterialProgramArtifactReceipt } from '@forgeax/engine-shader';
import {
  assertMaterialAsset,
  LIGHT_FUNCTION_ATLAS_FORMATS,
  type MaterialAsset,
  type MaterialPass,
  type MaterialPassList,
  type MaterialTable,
  materialPassLightMode,
  resolveMaterialAsset,
  selectMaterialStaticContract,
} from '@forgeax/engine-types';
import { shaderModuleId } from '../module-path.js';
import { getCompilerFingerprint } from '../naga/index.js';
import { stockShaderVariants } from '../stock-shader-families.js';
import {
  cookLightFunctionMaterial,
  type MaterialCookedPass,
  type MaterialCookRequest,
  type MaterialSurfacePreparation,
} from './cook.js';
import { ENGINE_MODULE_ALIASES } from './engine-material-contract.js';
import {
  LIGHT_FUNCTION_FRAGMENT_ENTRY,
  LIGHT_FUNCTION_SCREEN_PASS_NAME,
  LIGHT_FUNCTION_SCREEN_TEMPLATE_MODULE,
  LIGHT_FUNCTION_TEMPLATE_MODULE,
  LIGHT_FUNCTION_VERTEX_ENTRY,
  lightFunctionBakePassName,
} from './light-function-contract.js';
import { withNodeMaterialWorkers } from './node-material-cooker.js';
import { createNodeMaterialProgramCompiler } from './node-program-compiler.js';
import {
  normalizeMaterialAsset,
  supportsMaterialInlineReflection,
  supportsMaterialLodCoverage,
  supportsMaterialViewClipping,
  UNLIT_ROOT_MODULES,
} from './pack-material-contract.js';
import { createMaterialTemplateDraft } from './pack-template.js';
import {
  createMaterialPackVariantCompiler,
  materialPackSourceIdentity,
} from './pack-variant-reuse.js';
import { cookedRecord, materialPrograms, rayMaterialProgram } from './publication.js';
import type { CookedRayMaterial } from './ray-material.js';
import { buildMaterialSourceCatalog, type MaterialSourceCatalog } from './source-catalog.js';
import {
  MATERIAL_RASTER_SOURCES_PATH,
  publishMaterialRasterSources,
} from './source-publication.js';
import { deriveSurfaceShadowPasses } from './surface-shadow.js';
import { terrainProgramSource } from './terrain-program.js';
import {
  DEFAULT_MATERIAL_VARIANT_CONTEXT,
  type MaterialVariantContext,
} from './variant-context.js';

function materialPassLayoutIdentity(passes: readonly MaterialCookedPass[]): string {
  const layoutIdentity = passes[0]?.layoutIdentity;
  if (layoutIdentity === undefined) {
    throw new Error('material shader compile produced no passes');
  }
  if (passes.some((pass) => pass.layoutIdentity !== layoutIdentity)) {
    throw new Error('material shader passes produced different layout identities');
  }
  return layoutIdentity;
}

interface MaterialPackCookInput {
  readonly guid: string;
  readonly source: MaterialAsset;
  readonly sourceKey?: string;
  readonly sourcePath?: string;
  readonly refs?: readonly string[];
  readonly compilerFingerprint?: string;
  readonly wasm?: MaterialCookWasmProvenance;
  /** Authored Pack publication generation; retained by material receipt identity. */
  readonly cookGeneration?: number;
  readonly table?: MaterialTable;
  readonly publication?: 'templates';
}

/** Explicit build targets; the default remains the complete portable publication. */
export type MaterialPackCookProfile = 'webgpu-storage' | 'webgpu-storage-ray';

interface MaterialSourceFile {
  readonly path: string;
  readonly source: string;
  readonly moduleId: string;
}

/** Detached build-generation inputs. The host must fence these files before publication. */
export interface MaterialSourceSnapshot {
  readonly roots: readonly string[];
  readonly engine: readonly MaterialSourceFile[];
  readonly project: readonly MaterialSourceFile[];
  readonly identity: string;
}

function ownSourceSnapshot(
  input: Omit<MaterialSourceSnapshot, 'identity'>,
): MaterialSourceSnapshot {
  const roots = Object.freeze([...input.roots]);
  const copy = (rows: readonly MaterialSourceFile[]) =>
    Object.freeze(
      rows.map((row) =>
        Object.freeze({ path: row.path, moduleId: row.moduleId, source: row.source }),
      ),
    );
  const engine = copy(input.engine),
    project = copy(input.project);
  const identity = materialPackSourceIdentity([roots, engine, project]);
  if (identity === undefined)
    throw new Error('Material source snapshot must contain detached file records');
  return Object.freeze({ roots, engine, project, identity });
}

/** Capture once for a fenced build, independently of live/default cooker behavior. */
export async function captureMaterialSourceSnapshot(
  roots: readonly string[],
  reader: {
    readonly readText?: (path: string) => Promise<string>;
    readonly paths?: (roots: readonly string[]) => Promise<readonly string[]>;
  } = {},
): Promise<MaterialSourceSnapshot> {
  const packagedRoots = materialShaderSourceRoots();
  const allRoots = [...new Set([...roots, ...packagedRoots].map((root) => resolve(root)))];
  return ownSourceSnapshot({
    roots: allRoots,
    ...(await collectMaterialSources(allRoots, packagedRoots, reader)),
  });
}

const require = createRequire(import.meta.url);

function isEngineModule(moduleId: string): boolean {
  return moduleId.startsWith('forgeax_') || moduleId.startsWith('forgeax::');
}

async function collectWgslFiles(root: string): Promise<readonly string[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    const files: string[] = [];
    for (const entry of entries) {
      const path = resolve(root, entry.name);
      if (entry.isDirectory()) files.push(...(await collectWgslFiles(path)));
      else if (entry.isFile() && path.endsWith('.wgsl')) files.push(path);
    }
    return files.sort();
  } catch {
    return root.endsWith('.wgsl') ? [root] : [];
  }
}

function findSiblingSnapshotPackageDir(
  containerDir: string,
  packageName: string,
): string | undefined {
  try {
    for (const entry of readdirSync(containerDir, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const pkgJson = resolve(containerDir, entry.name, 'package.json');
      if (!existsSync(pkgJson)) continue;
      const parsed = JSON.parse(readFileSync(pkgJson, 'utf8')) as { readonly name?: unknown };
      if (parsed.name === packageName) return resolve(containerDir, entry.name);
    }
  } catch {
    // Ignore unreadable container directories.
  }
  return undefined;
}

function resolveMaterialShaderPackageSubdir(
  packageName: string,
  relativePath: string,
  workspacePath: string,
  shaderPackageDir: string | undefined,
): string {
  try {
    return resolve(dirname(require.resolve(`${packageName}/package.json`)), relativePath);
  } catch {
    // Continue through workspace and isolated run-snapshot layouts.
  }
  const workspaceDirName = workspacePath.split('/')[1] ?? '';
  if (shaderPackageDir !== undefined) {
    const siblingWorkspace = resolve(shaderPackageDir, '..', workspaceDirName, relativePath);
    if (existsSync(siblingWorkspace)) return siblingWorkspace;
    const snapPkg = findSiblingSnapshotPackageDir(dirname(shaderPackageDir), packageName);
    if (snapPkg !== undefined) {
      const snapShaders = resolve(snapPkg, relativePath);
      if (existsSync(snapShaders)) return snapShaders;
    }
  }
  for (const start of [dirname(fileURLToPath(import.meta.url)), process.cwd()]) {
    let current = resolve(start);
    while (true) {
      const candidate = resolve(current, workspacePath);
      if (existsSync(candidate)) return candidate;
      const manifest = resolve(current, 'package.json');
      if (existsSync(manifest)) {
        try {
          const fromManifest = createRequire(manifest).resolve(`${packageName}/package.json`);
          return resolve(dirname(fromManifest), relativePath);
        } catch {
          // Try resolving via @forgeax/engine when the project depends only on the umbrella SDK.
          try {
            const engineManifest = createRequire(manifest).resolve('@forgeax/engine/package.json');
            const viaEngine = createRequire(engineManifest).resolve(`${packageName}/package.json`);
            return resolve(dirname(viaEngine), relativePath);
          } catch {
            // Keep climbing ancestors.
          }
        }
      }
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return resolve(process.cwd(), workspacePath);
}

export function materialShaderSourceRoots(): readonly string[] {
  let shaderPackageDir: string | undefined;
  try {
    shaderPackageDir = dirname(require.resolve('@forgeax/engine-shader/package.json'));
  } catch {
    shaderPackageDir = undefined;
  }
  const roots = [
    ['@forgeax/engine-shader', 'src', 'packages/shader/src'],
    ['@forgeax/engine-vfx', 'src/shaders', 'packages/vfx/src/shaders'],
    ['@forgeax/engine-water', 'src/shaders', 'packages/water/src/shaders'],
  ] as const;
  return [
    ...new Set(
      roots.map(([pkg, rel, ws]) =>
        resolveMaterialShaderPackageSubdir(pkg, rel, ws, shaderPackageDir),
      ),
    ),
  ];
}

/** Discover the exact WGSL file namespace used by the material producer. */
export async function listMaterialSourcePaths(
  roots: readonly string[],
): Promise<readonly string[]> {
  return [...new Set((await Promise.all(roots.map(collectWgslFiles))).flat())].sort();
}

export async function collectMaterialSources(
  roots: readonly string[],
  engineRoots: readonly string[] = [],
  reader: {
    readonly readText?: (path: string) => Promise<string>;
    readonly paths?: (roots: readonly string[]) => Promise<readonly string[]>;
  } = {},
): Promise<{
  readonly engine: readonly MaterialSourceFile[];
  readonly project: readonly MaterialSourceFile[];
}> {
  const files = await (reader.paths?.(roots) ?? listMaterialSourcePaths(roots));
  const stockRoots = new Set(
    [...engineRoots, ...materialShaderSourceRoots()].map((root) => resolve(root)),
  );
  const shadowCasterPaths = new Set(engineRoots.map((root) => resolve(root, 'shadow_caster.wgsl')));
  const records = (
    await Promise.all(
      files.map(async (path): Promise<MaterialSourceFile[]> => {
        const source =
          reader.readText === undefined
            ? await readFile(path, 'utf8')
            : await reader.readText(path);
        const variants = stockRoots.has(dirname(path))
          ? stockShaderVariants(basename(path), source)
          : undefined;
        if (variants !== undefined) {
          const records: MaterialSourceFile[] = [];
          for (const variant of variants) {
            const logicalPath = resolve(dirname(path), variant.fileName);
            // A historical or explicitly supplied standalone file remains authoritative.
            if (logicalPath !== path && files.includes(logicalPath)) continue;
            const moduleId = shaderModuleId(variant.source);
            if (moduleId !== undefined)
              records.push({ path: logicalPath, source: variant.source, moduleId });
          }
          return records;
        }
        // shadow_caster is a reserved Engine entry. Older source snapshots omit
        // the import-path directive, while current snapshots already carry it;
        // keep the producer-owned identity without ever emitting two directives.
        const shadowCaster = shadowCasterPaths.has(path);
        const declared = shaderModuleId(source);
        const moduleId = declared ?? (shadowCaster ? 'forgeax::default-shadow-caster' : undefined);
        if (moduleId !== undefined) {
          const sourceWithModuleId =
            shadowCaster && declared === undefined
              ? `#define_import_path ${moduleId}\n${source}`
              : source;
          return [
            {
              path,
              source: sourceWithModuleId,
              moduleId,
            },
          ];
        }
        return [];
      }),
    )
  ).flat();
  for (const record of [...records]) {
    const alias = ENGINE_MODULE_ALIASES[record.moduleId];
    if (alias === undefined) continue;
    records.push({
      ...record,
      moduleId: alias,
      source: record.source.replace(
        /^[^\S\r\n\u2028\u2029]*#define_import_path[ \t]+[^\s]+/m,
        `#define_import_path ${alias}`,
      ),
    });
  }
  return {
    engine: records.filter((record) => isEngineModule(record.moduleId)),
    project: records.filter((record) => !isEngineModule(record.moduleId)),
  };
}

function materialInput(value: unknown): MaterialPackCookInput {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('material cooker expected an object input');
  }
  const input = value as Partial<MaterialPackCookInput>;
  if (
    typeof input.guid !== 'string' ||
    input.source === undefined ||
    input.source === null ||
    input.source.kind !== 'material'
  ) {
    throw new Error('material cooker expected a MaterialAsset source');
  }
  return input as MaterialPackCookInput;
}

/** Projection uses the shared projector shader. Its Pack payload contains only admitted values and dependencies. */
function cookProjectedDecal(input: MaterialPackCookInput) {
  if (input.source.parent === undefined && input.source.domain !== 'decal') return undefined;
  const table = { ...input.table, [input.guid]: input.source };
  const resolved = resolveMaterialAsset(input.guid, table);
  if (!resolved.ok) throw resolved.error;
  const payload = resolved.value.asset;
  if (payload.domain !== 'decal') return undefined;
  assertMaterialAsset(payload, input.guid);
  const refs = collectMaterialCookRefs(payload);
  return {
    guid: input.guid,
    payload,
    refs: unique([
      ...(input.refs ?? []),
      ...resolved.value.chain.filter((id) => id !== input.guid),
      ...refs.textures,
      ...refs.samplers,
    ]),
    artifacts: {},
    inputFingerprint: `sha256:${createHash('sha256').update(JSON.stringify(payload)).digest('hex')}`,
    sourceDependencies: input.sourcePath === undefined ? [] : [input.sourcePath],
  };
}

function materialInputRoots(
  roots: readonly string[],
  packagedRoots: readonly string[],
  input: MaterialPackCookInput,
): readonly string[] {
  return [
    ...roots,
    ...(input.sourcePath === undefined ? [] : [dirname(resolve(input.sourcePath))]),
    ...packagedRoots,
  ];
}

function selectsMaterialTemplate(
  input: MaterialPackCookInput,
  profile: MaterialPackCookProfile | undefined,
): boolean {
  return input.publication === 'templates' && profile === undefined;
}

function unique(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

function inputDigest(
  sourceClosure: readonly string[],
  sourceRecords: readonly MaterialSourceFile[],
): string {
  const closurePaths = new Set(sourceClosure);
  return `sha256:${createHash('sha256')
    .update(
      JSON.stringify({
        modules: sourceRecords
          .filter((record) => closurePaths.has(record.path) || closurePaths.has(record.moduleId))
          .map((record) => ({ moduleId: record.moduleId, source: record.source }))
          .sort((left, right) => left.moduleId.localeCompare(right.moduleId)),
        declaredSources: sourceRecords.filter(
          (record) => closurePaths.has(record.path) || closurePaths.has(record.moduleId),
        ).length,
      }),
    )
    .digest('hex')}`;
}

/**
 * Material Packs may give an engine-owned Standard source a project-owned
 * module identity (for example a physical-material case alias).  The Vite
 * shader producer performs the same header projection before compiling the
 * manifest; keep Pack cooking on that one source route instead of requiring a
 * copied WGSL file just to make the alias discoverable.
 */
async function materialModuleAliases(
  sources: {
    readonly engine: readonly MaterialSourceFile[];
    readonly project: readonly MaterialSourceFile[];
  },
  input: MaterialPackCookInput,
): Promise<readonly MaterialSourceFile[]> {
  if (input.sourcePath === undefined || input.sourceKey === undefined) return [];
  const sourcePath = resolve(dirname(resolve(input.sourcePath)), input.sourceKey);
  const available = [...sources.engine, ...sources.project];
  let source = available.find((candidate) => resolve(candidate.path) === sourcePath);
  if (source === undefined) {
    const canonical = await realpath(sourcePath).catch(() => undefined);
    if (canonical !== undefined && canonical !== sourcePath) {
      source = available.find((candidate) => resolve(candidate.path) === canonical);
    }
  }
  if (source === undefined) {
    const fileName = basename(sourcePath);
    if (fileName === 'default-standard-pbr-skin.wgsl') {
      source = sources.engine.find((candidate) => basename(candidate.path) === fileName);
    }
  }
  if (source === undefined) return [];
  const existing = new Set(
    [...sources.engine, ...sources.project].map((candidate) => candidate.moduleId),
  );
  const aliases = new Map<string, MaterialSourceFile>();
  for (const pass of input.source.passes ?? []) {
    const moduleId = pass.program.module;
    if (moduleId === source.moduleId || existing.has(moduleId) || aliases.has(moduleId)) continue;
    aliases.set(moduleId, {
      ...source,
      moduleId,
      source: source.source.replace(
        /^([^\S\r\n\u2028\u2029]*#define_import_path[ \t]+)[^\n]+/m,
        (_match, prefix: string) => `${prefix}${moduleId}`,
      ),
    });
  }
  return [...aliases.values()];
}

// Content-addressed, bounded program reuse survives individual project/Play cookers.
// Source bytes and selected entry/ABI facts remain the compiler cache authority.
const compiler = createNodeMaterialProgramCompiler();
const compile = compiler.compile;
// The compiler owns this bounded source-keyed cache across Pack cooker lifetimes.
// A new Play/cooker still resolves its own values; it does not rebuild the same variants.
const compilePackVariant = createMaterialPackVariantCompiler(compile);

function materialSourceRelativePath(path: string, root: string): string | undefined {
  const absolutePath = resolve(path);
  const localPath = relative(root, absolutePath);
  if (localPath === '..' || localPath.startsWith(`..${sep}`) || isAbsolute(localPath))
    return undefined;
  return localPath || basename(absolutePath);
}

function materialSourceCachePath(path: string, roots: readonly string[]): string {
  for (const [index, root] of roots.entries()) {
    const localPath = materialSourceRelativePath(path, root);
    if (localPath === undefined) continue;
    // The slot distinguishes roots with equal filenames; the relative path
    // preserves Pack sourceKey mapping without pinning the checkout location.
    return `${index}/${localPath}`.split(sep).join('/');
  }
  throw new Error(`material source is outside its collected roots: ${path}`);
}

function createMaterialSourcePreparation(snapshot: MaterialSourceSnapshot | undefined) {
  const preparedSources = new Map<
    string,
    { catalog: ReturnType<typeof buildMaterialSourceCatalog>; identity: string | undefined }
  >();
  return (options: {
    readonly sourceRoots: readonly string[];
    readonly sources: Pick<MaterialSourceSnapshot, 'engine' | 'project'>;
    readonly aliases: readonly MaterialSourceFile[];
    readonly templateAliases: ReadonlyMap<string, string>;
    readonly input: MaterialPackCookInput;
  }) => {
    const { sourceRoots, sources, aliases, templateAliases, input } = options;
    const fingerprintField = Object.getOwnPropertyDescriptor(input, 'compilerFingerprint');
    const wasm = Object.getOwnPropertyDescriptor(input, 'wasm');
    const accessors = [fingerprintField, wasm].some(
      (field) => field !== undefined && !('value' in field),
    );
    const preparationKey =
      sources === snapshot && !accessors
        ? materialPackSourceIdentity([sourceRoots, aliases, fingerprintField?.value, wasm?.value])
        : undefined;
    let prepared = preparationKey === undefined ? undefined : preparedSources.get(preparationKey);
    if (prepared === undefined) {
      const catalog = buildMaterialSourceCatalog({
        roots: sourceRoots,
        engine: sources.engine,
        project: [
          ...sources.project,
          ...aliases.filter((alias) => !templateAliases.has(alias.moduleId)),
        ],
      });
      if (!catalog.ok) throw catalog.error;
      prepared = {
        catalog,
        identity: accessors
          ? undefined
          : materialPackSourceIdentity([
              sourceRoots,
              sources.engine,
              sources.project,
              aliases,
              fingerprintField?.value,
              wasm?.value,
            ]),
      };
      if (preparationKey !== undefined) {
        if (preparedSources.size >= 16) {
          const oldest = preparedSources.keys().next().value;
          if (oldest !== undefined) preparedSources.delete(oldest);
        }
        preparedSources.set(preparationKey, prepared);
      }
    }
    const catalog = prepared.catalog;
    if (!catalog.ok) throw catalog.error;
    return { catalog, sourceIdentity: prepared.identity };
  };
}

type MaterialRasterRequest = MaterialCookRequest & { readonly context: MaterialVariantContext };

type MaterialWaveItem = {
  readonly request: MaterialCookRequest;
  readonly selectedPasses?: readonly string[];
};

function matchesBaseVariantContext(
  pass: MaterialCookedPass,
  target: MaterialVariantContext,
): boolean {
  return (
    pass.context.backend === target.backend &&
    pass.context.capability === target.capability &&
    pass.context.geometry === target.geometry
  );
}

function planClippingRows(
  passes: readonly MaterialCookedPass[],
  context: MaterialVariantContext,
): MaterialVariantContext[] {
  const clippingContexts = new Map(
    passes
      .filter((pass) => supportsMaterialViewClipping(pass.module))
      .map((pass) => [
        JSON.stringify([
          pass.context.backend,
          pass.context.geometry,
          pass.context.capability,
          pass.context.visibleSurface === true,
        ]),
        {
          ...pass.context,
          pipeline: context.pipeline,
          pass: context.pass,
          viewClipping: true as const,
        },
      ]),
  );
  return [...clippingContexts.values()].flatMap((clipped) => {
    const { viewClipping: _clipping, ...plain } = clipped;
    const candidates = passes.filter(
      (pass) =>
        matchesBaseVariantContext(pass, plain) &&
        (pass.context.visibleSurface === true) === (plain.visibleSurface === true),
    );
    return candidates.some((pass) => supportsMaterialLodCoverage(pass))
      ? [
          clipped,
          { ...plain, lodCoverage: true as const },
          { ...clipped, lodCoverage: true as const },
        ]
      : [clipped];
  });
}

function planMaterialDerivativeWaves(
  basePasses: readonly MaterialCookedPass[],
  context: MaterialVariantContext,
  baseRequest: Omit<MaterialCookRequest, 'context'>,
): {
  readonly clippingRows: readonly MaterialVariantContext[];
  readonly clippingItems: readonly MaterialWaveItem[];
  readonly reflectionItems: readonly MaterialWaveItem[];
  readonly colorItems: readonly MaterialWaveItem[];
} {
  const clippingRows = planClippingRows(basePasses, context);
  const plannedPasses: MaterialCookedPass[] = [...basePasses];
  const clippingItems: MaterialWaveItem[] = clippingRows.map((clippingContext) => {
    const selectedPasses = [
      ...new Set(
        basePasses
          .filter(
            (pass) =>
              matchesBaseVariantContext(pass, clippingContext) &&
              (clippingContext.visibleSurface !== true || pass.context.visibleSurface === true) &&
              supportsMaterialViewClipping(pass.module) &&
              (clippingContext.lodCoverage !== true || supportsMaterialLodCoverage(pass)),
          )
          .map((pass) => pass.pass),
      ),
    ];
    for (const pass of basePasses) {
      if (
        !matchesBaseVariantContext(pass, clippingContext) ||
        (pass.context.visibleSurface === true) !== (clippingContext.visibleSurface === true) ||
        !supportsMaterialViewClipping(pass.module) ||
        (clippingContext.lodCoverage === true && !supportsMaterialLodCoverage(pass))
      )
        continue;
      plannedPasses.push({
        ...pass,
        context: {
          ...pass.context,
          ...(clippingContext.viewClipping === true ? { viewClipping: true as const } : {}),
          ...(clippingContext.lodCoverage === true ? { lodCoverage: true as const } : {}),
        },
      });
    }
    return { request: { ...baseRequest, context: clippingContext }, selectedPasses };
  });
  const reflectionContexts = new Map(
    plannedPasses.filter(supportsMaterialInlineReflection).map((pass) => [
      JSON.stringify([
        pass.context.backend,
        pass.context.geometry,
        pass.context.capability,
        pass.context.viewClipping === true,
        pass.context.lodCoverage === true,
      ]),
      {
        ...pass.context,
        pipeline: context.pipeline,
        pass: context.pass,
        inlineReflection: true as const,
      },
    ]),
  );
  const reflectionRows = [...reflectionContexts.values()];
  const reflectionItems: MaterialWaveItem[] = reflectionRows.map((reflectionContext) => {
    const matching = plannedPasses.filter(
      (pass) =>
        supportsMaterialInlineReflection(pass) &&
        matchesBaseVariantContext(pass, reflectionContext) &&
        (pass.context.viewClipping === true) === (reflectionContext.viewClipping === true) &&
        (pass.context.lodCoverage === true) === (reflectionContext.lodCoverage === true),
    );
    for (const pass of matching) {
      plannedPasses.push({
        ...pass,
        context: { ...pass.context, inlineReflection: true as const },
      });
    }
    return {
      request: { ...baseRequest, context: reflectionContext },
      selectedPasses: [...new Set(matching.map((pass) => pass.pass))],
    };
  });
  const colorContexts = new Map(
    plannedPasses
      .filter(
        (pass) =>
          pass.abi !== undefined &&
          (isStandardRootModule(pass.module) ||
            UNLIT_ROOT_MODULES.has(pass.module) ||
            pass.module === 'forgeax::single-layer-water') &&
          pass.readsVertexColor !== false,
      )
      .map((pass) => [
        JSON.stringify([
          pass.context.backend,
          pass.context.geometry,
          pass.context.capability,
          pass.context.visibleSurface === true,
          pass.context.viewClipping === true,
          pass.context.lodCoverage === true,
          // Without this a reflecting sibling replaces its plain context here.
          pass.context.inlineReflection === true,
        ]),
        pass.context,
      ]),
  );
  const colorItems: MaterialWaveItem[] = [...colorContexts.values()].map((colorContext) => ({
    request: {
      ...baseRequest,
      context: { ...colorContext, pipeline: context.pipeline, pass: context.pass },
      vertexColorAvailable: true,
    },
    selectedPasses: [
      ...new Set(
        plannedPasses
          .filter(
            (pass) =>
              matchesBaseVariantContext(pass, colorContext) &&
              (pass.context.visibleSurface === true) === (colorContext.visibleSurface === true) &&
              (pass.context.viewClipping === true) === (colorContext.viewClipping === true) &&
              (pass.context.lodCoverage === true) === (colorContext.lodCoverage === true) &&
              (pass.context.inlineReflection === true) === (colorContext.inlineReflection === true),
          )
          .map((pass) => pass.pass),
      ),
    ],
  }));
  return { clippingRows, clippingItems, reflectionItems, colorItems };
}

function materialRasterRequests(
  request: MaterialRasterRequest,
  resolvedAsset: MaterialAsset,
  storageOnly: boolean,
): MaterialRasterRequest[] {
  const { context } = request;
  const storageOnlyMedium =
    resolvedAsset.surface?.model === 'single-layer-medium' ||
    resolvedAsset.surface?.model === 'single-layer-water';
  const gpuParticleRoot =
    resolvedAsset.passes?.some((pass) =>
      pass.program.module.startsWith('forgeax::vfx-render.particles.'),
    ) === true;
  // The resolved asset determines primary and portable contexts without a
  // preliminary native compile. Keep publication order while admitting
  // the independent work to one bounded compiler batch.
  const ordinaryContexts: MaterialVariantContext[] = [context];
  if (resolvedAsset.passes?.some((pass) => UNLIT_ROOT_MODULES.has(pass.program.module)))
    ordinaryContexts.push({ ...context, geometry: 'skinned' });
  const rasterRequests = ordinaryContexts.map((context) => ({ ...request, context }));
  if (resolvedAsset.parent !== undefined) throw new Error('material resolution retained a parent');
  const visiblePasses = resolvedAsset.passes?.filter((pass) =>
    isStandardRootModule(terrainProgramSource(pass.program.module)?.module ?? pass.program.module),
  );
  const visibleContext = { ...context, visibleSurface: true as const };
  // Depth and shadow lose visibleSurface during pass selection.
  const publishesVisibleSurface = visiblePasses?.some(
    (pass) =>
      materialProgramContextForPass(
        visibleContext,
        String(materialPassLightMode(pass) ?? pass.name),
      ).visibleSurface === true,
  );
  if (publishesVisibleSurface) {
    rasterRequests.push({
      ...request,
      table: {
        [request.material]: {
          ...resolvedAsset,
          passes: visiblePasses as unknown as NonNullable<MaterialAsset['passes']>,
        },
      },
      context: visibleContext,
    });
  }
  const geometries = new Set(ordinaryContexts.map((context) => context.geometry));
  // Single-layer media and GPU particles have no uniform counterpart.
  if (!(storageOnly || storageOnlyMedium || gpuParticleRoot)) {
    for (const geometry of geometries) {
      for (const backend of ['webgpu', 'webgl2'] as const) {
        rasterRequests.push({
          ...request,
          context: { ...context, geometry, backend, capability: 'uniform-fallback' },
        });
      }
    }
  }
  // Storage support alone does not establish the optional texture budget.
  // Match the ordinary and visible-surface projections in publication order.
  const textureContexts = [
    ...Array.from(geometries, (geometry) => ({ ...context, geometry })),
    ...(publishesVisibleSurface ? [visibleContext] : []),
  ];
  for (const projection of textureContexts) {
    for (const capability of [
      'storage-buffer-minimum',
      'storage-buffer-projector',
      'storage-buffer-atmosphere',
    ] as const) {
      rasterRequests.push({ ...request, context: { ...projection, capability } });
    }
  }
  return rasterRequests;
}

async function cookLightFunctionPack(
  input: MaterialPackCookInput,
  resolvedAsset: MaterialAsset,
  table: MaterialTable,
  sources: MaterialSourceCatalog,
  profile: MaterialPackCookProfile | undefined,
): Promise<NativeCookDraft> {
  assertMaterialAsset(resolvedAsset, input.guid);
  const cookedLf = await cookLightFunctionMaterial(
    { material: input.guid, table, sources: sources },
    compile,
  );
  if (!cookedLf.ok) throw cookedLf.error;
  const lf = cookedLf.value;
  const lfPasses: MaterialPass[] = LIGHT_FUNCTION_ATLAS_FORMATS.map((format) => ({
    name: lightFunctionBakePassName(format),
    program: {
      module: LIGHT_FUNCTION_TEMPLATE_MODULE,
      vertexEntry: LIGHT_FUNCTION_VERTEX_ENTRY,
      fragmentEntry: LIGHT_FUNCTION_FRAGMENT_ENTRY,
    },
    outputs: [{ name: 'color', format }],
    renderState: {
      cullMode: 'none',
      depthWriteEnabled: false,
      tags: { LightMode: 'LightFunctionBake' },
    },
  }));
  const cookedPasses: MaterialCookedPass[] = LIGHT_FUNCTION_ATLAS_FORMATS.map((format) => {
    const variant =
      format === 'r8unorm'
        ? lf.variants.r8unorm
        : format === 'rgba8unorm'
          ? lf.variants.rgba8unorm
          : lf.variants.rgba16float;
    const baseAbi = createMaterialProgramArtifactReceipt({
      schema: lf.paramSchema,
      directEntry: variant.vertexEntry,
      vertexInputs: [],
    });
    return {
      pass: lightFunctionBakePassName(format),
      module: LIGHT_FUNCTION_TEMPLATE_MODULE,
      context: DEFAULT_MATERIAL_VARIANT_CONTEXT,
      parameters: lf.parameters,
      paramSchema: lf.paramSchema,
      generatedModule: lf.generatedModule,
      sourceClosure: variant.sourceClosure,
      sourceClosureDigest: variant.sourceClosureDigest,
      compile: variant.compile,
      layoutIdentity: lf.layoutIdentity,
      abi: {
        ...baseAbi,
        ...(variant.compile.reflection.entryPoints === undefined
          ? {}
          : { entryPoints: variant.compile.reflection.entryPoints }),
      },
    };
  });
  if (lf.screenVariant !== undefined) {
    lfPasses.push({
      name: LIGHT_FUNCTION_SCREEN_PASS_NAME,
      program: {
        module: LIGHT_FUNCTION_SCREEN_TEMPLATE_MODULE,
        vertexEntry: LIGHT_FUNCTION_VERTEX_ENTRY,
        fragmentEntry: LIGHT_FUNCTION_FRAGMENT_ENTRY,
      },
      outputs: [{ name: 'color', format: 'rgba16float' }],
      renderState: {
        cullMode: 'none',
        depthWriteEnabled: false,
        tags: { LightMode: 'LightFunctionScreen' },
      },
    });
    const screenBaseAbi = createMaterialProgramArtifactReceipt({
      schema: lf.paramSchema,
      directEntry: lf.screenVariant.vertexEntry,
      vertexInputs: [],
    });
    cookedPasses.push({
      pass: LIGHT_FUNCTION_SCREEN_PASS_NAME,
      module: LIGHT_FUNCTION_SCREEN_TEMPLATE_MODULE,
      context: DEFAULT_MATERIAL_VARIANT_CONTEXT,
      parameters: lf.parameters,
      paramSchema: lf.paramSchema,
      generatedModule: lf.generatedModule,
      sourceClosure: lf.screenVariant.sourceClosure,
      sourceClosureDigest: lf.screenVariant.sourceClosureDigest,
      compile: lf.screenVariant.compile,
      layoutIdentity: lf.layoutIdentity,
      abi: {
        ...screenBaseAbi,
        ...(lf.screenVariant.compile.reflection.entryPoints === undefined
          ? {}
          : { entryPoints: lf.screenVariant.compile.reflection.entryPoints }),
      },
    });
  }
  if (lf.resolved.asset.parent !== undefined) {
    throw new Error('material resolution retained a parent');
  }
  const resolvedWithPasses: MaterialAsset = {
    ...lf.resolved.asset,
    domain: 'light-function',
    passes: lfPasses as unknown as MaterialPassList,
  };
  assertMaterialAsset(resolvedWithPasses, input.guid);
  const programs = materialPrograms(cookedPasses, input);
  const sourceClosure = unique([
    ...(input.sourcePath === undefined ? [] : [input.sourcePath]),
    ...lf.sourceClosure,
    ...(lf.screenVariant?.sourceClosure ?? []),
  ]);
  const record = cookedRecord(
    profile !== undefined ? { ...input, profile: `${profile}-validation/v1` } : input,
    resolvedWithPasses,
    sourceClosure,
    lf.layoutIdentity,
    programs,
    lf.sourceClosureDigest,
    'light-function/1',
  );
  const producerFingerprint = `sha256:${createHash('sha256')
    .update(
      `material-light-function-variants/1:${record.receipt.identity.cookIdentity}${profile === undefined ? '' : `:${profile}`}`,
    )
    .digest('hex')}`;
  return {
    guid: input.guid,
    payload: {
      ...input.source,
      cooked: record,
    },
    refs: unique([
      ...(input.refs ?? []),
      ...record.refs.parent,
      ...record.refs.textures,
      ...record.refs.samplers,
    ]),
    artifacts: Object.fromEntries(
      record.programs.map(({ artifact }) => [
        artifact.path,
        { mediaType: artifact.mediaType, bytes: artifact.bytes },
      ]),
    ),
    inputFingerprint: producerFingerprint,
    sourceDependencies: unique(
      sourceClosure.flatMap((source) => {
        if (isAbsolute(source)) return [source];
        const recordEntry = sources.get(source);
        return recordEntry.ok && recordEntry.value.virtual !== true ? [recordEntry.value.path] : [];
      }),
    ),
  };
}

/** Build a Pack NativeCooker for authored WGSL material rows. */
export function createMaterialPackCooker(
  roots: readonly string[] = [],
  options: {
    readonly profile?: MaterialPackCookProfile;
    readonly sourceSnapshot?: MaterialSourceSnapshot;
    /** Publish original raster modules paired with this Engine source library. */
    readonly rasterSourceDigests?: readonly string[];
  } = {},
): NativeCooker {
  if (
    options.profile !== undefined &&
    options.profile !== 'webgpu-storage' &&
    options.profile !== 'webgpu-storage-ray'
  )
    throw new Error('material profile must be webgpu-storage or webgpu-storage-ray when provided');
  const storageOnly = options.profile !== undefined;
  const rasterSourceDigests =
    options.rasterSourceDigests === undefined
      ? undefined
      : [...new Set(options.rasterSourceDigests)].sort();
  const rasterLibrary =
    rasterSourceDigests === undefined ? undefined : new Set(rasterSourceDigests);
  const rasterLibraryIdentity =
    rasterSourceDigests === undefined
      ? undefined
      : createHash('sha256').update(JSON.stringify(rasterSourceDigests)).digest('hex');
  const snapshot =
    options.sourceSnapshot === undefined ? undefined : ownSourceSnapshot(options.sourceSnapshot);
  const cookRoots = snapshot === undefined ? roots : [...roots];
  const collectSources = (requestedRoots: readonly string[], packagedRoots: readonly string[]) => {
    const captured =
      snapshot !== undefined &&
      requestedRoots.every((root) =>
        snapshot.roots.some((parent) => {
          const path = relative(parent, resolve(root));
          return (
            path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
          );
        }),
      );
    return captured
      ? Promise.resolve(snapshot)
      : collectMaterialSources(requestedRoots, packagedRoots);
  };
  // The material Worker replaces this cooker when roots/profile change; its
  // bounded preparation roster never outlives that existing owner.
  const prepareSources = createMaterialSourcePreparation(snapshot);
  /**
   * Every source and compiler input of this cooker. With a scope, project source text is
   * hashed only for the named modules; every project module still contributes its path
   * and module id, so adding, removing or renaming one changes every scoped identity.
   */
  const sourceIdentity = async (scope?: ReadonlySet<string>): Promise<string> => {
    const packagedRoots = materialShaderSourceRoots();
    const sources = await collectSources([...cookRoots, ...packagedRoots], packagedRoots);
    const sourceRecords = [...sources.engine, ...sources.project];
    // Package slots stay fixed even when their install paths change. Empty
    // asset roots (for example the preview HDR kit or builtin Pack JSON) must
    // not renumber WGSL roots when an SDK moves across a project on disk.
    // Nonempty roots retain distinct, discovery-order-independent slots.
    const identityRoots = [
      ...packagedRoots,
      ...[...new Set(cookRoots.map((root) => resolve(root)))]
        .filter((root) =>
          sourceRecords.some(
            (source) => materialSourceRelativePath(source.path, root) !== undefined,
          ),
        )
        .sort(),
    ];
    const hash = createHash('sha256').update(
      scope === undefined ? 'material-pack-cooker/11' : 'material-pack-cooker/11/scoped',
    );
    const projectSources = new Set(sources.project);
    if (options.profile !== undefined) hash.update(`\0profile:${options.profile}`);
    if (rasterLibraryIdentity !== undefined)
      hash.update(`\0material-raster-sources/1:${rasterLibraryIdentity}`);
    const native = await getCompilerFingerprint();
    if (!native.ok) throw native.error;
    hash.update(native.value).update('\0');
    const identifiedSources = sourceRecords.map((source) => ({
      ...source,
      path: materialSourceCachePath(source.path, identityRoots),
      scoped: scope === undefined || !projectSources.has(source) || scope.has(source.moduleId),
    }));
    identifiedSources.sort(
      (left, right) =>
        left.path.localeCompare(right.path) || left.moduleId.localeCompare(right.moduleId),
    );
    for (const source of identifiedSources) {
      hash
        .update(source.path)
        .update('\0')
        .update(source.moduleId)
        .update('\0')
        .update(source.scoped ? source.source : '')
        .update('\0');
    }
    // Contributor builds have no trustworthy package version. Include the
    // executing compiler and direct runtime dependencies in the DDC identity.
    for (const url of [
      import.meta.url,
      import.meta.resolve('@forgeax/engine-shader-compiler/naga'),
      import.meta.resolve('@forgeax/engine-shader'),
      import.meta.resolve('@forgeax/engine-pack/material-cook'),
      import.meta.resolve('@forgeax/engine-types'),
    ]) {
      hash.update(await readFile(fileURLToPath(url)));
    }
    return `sha256:${hash.digest('hex')}`;
  };
  const cooker: NativeCooker = {
    key: 'material',
    publicationGeneration: 'metadata-only',
    concurrency: 'parallel',
    cacheIdentity: () => sourceIdentity(),
    cacheScope: {
      // A cooked record lists the files and modules it was built from; a template carries
      // the module sources it was resolved with as its source artifact.
      async of(outputs) {
        const closure = new Set<string>();
        for (const { payload, artifacts } of outputs) {
          const material = payload as {
            readonly cooked?: { readonly sourceClosure?: unknown };
            readonly template?: { readonly sourceArtifact?: { readonly path?: unknown } };
          } | null;
          const listed = material?.cooked?.sourceClosure;
          if (Array.isArray(listed) && listed.every((entry) => typeof entry === 'string')) {
            for (const entry of listed) closure.add(entry);
            continue;
          }
          const path = material?.template?.sourceArtifact?.path;
          const bytes = typeof path === 'string' ? artifacts?.[path]?.bytes : undefined;
          if (bytes === undefined) return undefined;
          const sources = JSON.parse(new TextDecoder().decode(bytes)) as {
            readonly project?: Readonly<Record<string, unknown>>;
          };
          if (sources.project === null || typeof sources.project !== 'object') return undefined;
          for (const moduleId of Object.keys(sources.project)) closure.add(moduleId);
        }
        const packagedRoots = materialShaderSourceRoots();
        const sources = await collectSources([...cookRoots, ...packagedRoots], packagedRoots);
        return [
          ...new Set(
            sources.project
              .filter((source) => closure.has(source.path) || closure.has(source.moduleId))
              .map((source) => source.moduleId),
          ),
        ].sort();
      },
      identity: (scope) => sourceIdentity(new Set(scope)),
    },
    async cook(rawInput: unknown) {
      const input = materialInput(rawInput);
      let normalizedInput: MaterialPackCookInput = {
        ...input,
        source: normalizeMaterialAsset(input.source),
      };
      const decal = cookProjectedDecal(normalizedInput);
      if (decal !== undefined) return decal;
      const packagedRoots = materialShaderSourceRoots();
      const sourceRoots = materialInputRoots(cookRoots, packagedRoots, input);
      const sources = await collectSources(sourceRoots, packagedRoots);
      const aliases = await materialModuleAliases(sources, normalizedInput);
      // An alias of an Engine-owned template retains that template's identity.
      // Project names and arbitrary Surface slots do not select Standard policy.
      const normalizeMaterialCookTemplateAliases = () => {
        const templateAliases = new Map(
          aliases.flatMap((alias) => {
            const owner = sources.engine.find(
              (source) => source.path === alias.path && isStandardRootModule(source.moduleId),
            );
            return owner === undefined ? [] : [[alias.moduleId, owner.moduleId] as const];
          }),
        );
        if (templateAliases.size > 0 && normalizedInput.source.passes !== undefined) {
          normalizedInput = {
            ...normalizedInput,
            source: {
              ...normalizedInput.source,
              passes: normalizedInput.source.passes.map((pass) => ({
                ...pass,
                program: {
                  ...pass.program,
                  module: templateAliases.get(pass.program.module) ?? pass.program.module,
                },
              })) as unknown as NonNullable<MaterialAsset['passes']>,
            },
          };
        }
        return templateAliases;
      };
      const templateAliases = normalizeMaterialCookTemplateAliases();
      const table = { ...(input.table ?? {}), [normalizedInput.guid]: normalizedInput.source };
      const { catalog, sourceIdentity } = prepareSources({
        sourceRoots,
        sources,
        aliases,
        templateAliases,
        input,
      });
      const preResolved = resolveMaterialAsset(normalizedInput.guid, table);
      if (!preResolved.ok) throw preResolved.error;
      if (preResolved.value.asset.domain === 'light-function')
        return cookLightFunctionPack(
          normalizedInput,
          preResolved.value.asset,
          table,
          catalog.value,
          options.profile,
        );
      if (selectsMaterialTemplate(input, options.profile))
        return createMaterialTemplateDraft({ ...normalizedInput, table }, catalog.value);
      const resolved = preResolved;
      // The source catalog and material inputs are fixed for this publication.
      // Variant selection and native validation still run for each actual program.
      const preparedSurfaces: MaterialSurfacePreparation = {
        sources: catalog.value,
        entries: new Map(),
      };
      const cookVariantWave = async (
        items: readonly {
          readonly request: MaterialCookRequest;
          readonly selectedPasses?: readonly string[];
        }[],
      ) => {
        const cookedBatch = await compilePackVariant.rasterBatch(
          items,
          sourceIdentity,
          compiler.concurrency,
          preparedSurfaces,
        );
        return cookedBatch.map((cooked) => {
          if (!cooked.ok) throw cooked.error;
          return cooked.value;
        });
      };
      // The root selects skinning for every raster pass, including its shadow
      // wrapper. A Ready publication must match the geometry the Renderer asks for.
      const selectMaterialCookRasterContext = () => {
        const context = {
          ...DEFAULT_MATERIAL_VARIANT_CONTEXT,
          geometry: resolved.value.asset.passes?.some(
            (pass) =>
              terrainProgramSource(pass.program.module) !== undefined ||
              [
                'forgeax_material::terrain_surface',
                'forgeax_material::terrain_detail_surface',
                'forgeax_material::terrain_id_surface',
              ].includes(pass.program.moduleSlots?.surface ?? ''),
          )
            ? ('terrain' as const)
            : resolved.value.asset.passes?.some(
                  (pass) =>
                    pass.program.module === 'forgeax::pbr-skin' ||
                    pass.program.module === 'forgeax_material::pbr-skin',
                )
              ? ('skinned' as const)
              : ('mesh' as const),
        };
        return context;
      };
      const context = selectMaterialCookRasterContext();
      const resolvedAsset = deriveSurfaceShadowPasses(
        selectMaterialStaticContract(resolved.value.asset),
      );
      const rasterRequests = materialRasterRequests(
        { material: normalizedInput.guid, table, sources: catalog.value, context },
        resolvedAsset,
        storageOnly,
      );
      const rasterVariants = await cookVariantWave(
        rasterRequests.map((candidate) => ({ request: candidate })),
      );
      const primary = rasterVariants[0];
      if (primary === undefined) throw new Error('material primary raster context was not cooked');
      const layoutIdentity = materialPassLayoutIdentity(primary.passes);
      const passes = rasterVariants.flatMap((variant, index) => {
        const visible = rasterRequests[index]?.context.visibleSurface === true;
        return visible
          ? variant.passes.filter((pass) => pass.context.visibleSurface === true)
          : variant.passes;
      });
      // Publish receiving-view clipping, LOD coverage, inline-reflection siblings,
      // and vertex-color ABIs in one combined affinity-scheduled wave while
      // running optional ray/Card qualification concurrently.
      const { clippingRows, clippingItems, reflectionItems, colorItems } =
        planMaterialDerivativeWaves(passes, context, {
          material: normalizedInput.guid,
          table,
          sources: catalog.value,
        });
      const cookRayDerivatives = async () => {
        const rayContexts =
          options.profile === 'webgpu-storage' || context.geometry === 'terrain'
            ? []
            : (['ray-hit', 'card-capture'] as const).filter(
                (rayContext) =>
                  admitRayMaterial(resolvedAsset, normalizedInput.guid, rayContext).ok,
              );
        const rayResults = await Promise.all(
          rayContexts.map((rayContext) =>
            compilePackVariant.ray(
              {
                material: normalizedInput.guid,
                table: { [normalizedInput.guid]: resolvedAsset },
                sources: catalog.value,
                context: rayContext,
              },
              sourceIdentity,
            ),
          ),
        );
        const rayPrograms: ReturnType<typeof rayMaterialProgram>[] = [];
        const derivatives: CookedRayMaterial[] = [];
        for (const cooked of rayResults) {
          // Optional ray qualification must not reject an already cooked raster Surface.
          if (!cooked.ok && cooked.error.code === 'ray-material-unsupported') continue;
          if (!cooked.ok) throw cooked.error;
          const pass = resolvedAsset.passes?.find((pass) => pass.name.toLowerCase() === 'forward');
          if (pass === undefined)
            throw new Error('admitted Surface lost its authored forward pass');
          derivatives.push(cooked.value);
          rayPrograms.push(rayMaterialProgram(cooked.value.program, pass.name, normalizedInput));
        }
        return { rayPrograms, derivatives };
      };
      const [derivativeSettled, raySettled] = await Promise.allSettled([
        cookVariantWave([...clippingItems, ...reflectionItems, ...colorItems]),
        cookRayDerivatives(),
      ]);
      if (derivativeSettled.status === 'rejected') throw derivativeSettled.reason;
      if (raySettled.status === 'rejected') throw raySettled.reason;
      const derivativeVariants = derivativeSettled.value;
      const clippedVariants = derivativeVariants.slice(0, clippingItems.length);
      const reflectingVariants = derivativeVariants.slice(
        clippingItems.length,
        clippingItems.length + reflectionItems.length,
      );
      const coloredVariants = derivativeVariants.slice(
        clippingItems.length + reflectionItems.length,
      );
      for (const [index, clipped] of clippedVariants.entries())
        passes.push(
          ...clipped.passes.filter(
            (pass) =>
              supportsMaterialViewClipping(pass.module) &&
              (pass.context.lodCoverage !== true || supportsMaterialLodCoverage(pass)) &&
              (clippingRows[index]?.visibleSurface !== true ||
                pass.context.visibleSurface === true),
          ),
        );
      for (const reflecting of reflectingVariants)
        passes.push(
          ...reflecting.passes.filter(
            (pass) =>
              pass.context.inlineReflection === true && supportsMaterialInlineReflection(pass),
          ),
        );
      for (const colored of coloredVariants) {
        passes.push(
          ...colored.passes.filter(
            (pass) =>
              pass.abi?.vertexInputs.some((input) => input.semantic === 'color') &&
              !passes.some(
                (existing) =>
                  existing.pass === pass.pass &&
                  materialProgramContextKey(existing.context) ===
                    materialProgramContextKey(pass.context) &&
                  existing.abi?.vertexInputs.some((input) => input.semantic === 'color'),
              ),
          ),
        );
      }
      const { rayPrograms, derivatives } = raySettled.value;
      const completeMaterialCookPublication = () => {
        const sourceVertexColorOverrides =
          rasterLibrary === undefined ? undefined : new Map<string, boolean>();
        const programs = [
          ...materialPrograms(passes, normalizedInput, sourceVertexColorOverrides),
          ...rayPrograms,
        ];
        const sourceClosure = unique([
          ...(normalizedInput.sourcePath === undefined
            ? []
            : [resolve(normalizedInput.sourcePath)]),
          ...(normalizedInput.sourceKey === undefined || normalizedInput.sourcePath === undefined
            ? []
            : [resolve(dirname(resolve(normalizedInput.sourcePath)), normalizedInput.sourceKey)]),
          ...passes.flatMap((pass) => pass.sourceClosure),
          ...derivatives.flatMap((cooked) => cooked.sourceClosure),
        ]);
        const passClosureDigests = [
          ...new Set([
            ...passes.map((pass) => pass.sourceClosureDigest),
            ...derivatives.map((cooked) => cooked.program.sourceClosureDigest),
          ]),
        ].sort();
        const fingerprint =
          passClosureDigests.length === 1 && passClosureDigests[0] !== undefined
            ? passClosureDigests[0]
            : inputDigest(sourceClosure, [...sources.engine, ...sources.project]);
        const record = cookedRecord(
          storageOnly
            ? { ...normalizedInput, profile: `${options.profile}-validation/v1` }
            : normalizedInput,
          primary.resolved.asset,
          sourceClosure,
          layoutIdentity,
          programs,
          fingerprint,
          primary.layerPlan.identity,
        );
        const rasterSources =
          rasterLibrary === undefined || sourceVertexColorOverrides === undefined
            ? undefined
            : publishMaterialRasterSources(
                catalog.value,
                passes,
                record,
                sourceVertexColorOverrides,
                rasterLibrary,
              ).unwrap();
        // Native ABI/reflection changes must invalidate transport even when source bytes stay equal.
        const producerFingerprint = `sha256:${createHash('sha256')
          .update(
            `material-raster-variants/7:${record.receipt.identity.cookIdentity}${options.profile === undefined ? '' : `:${options.profile}`}${rasterLibraryIdentity === undefined ? '' : `:material-raster-sources/1:${rasterLibraryIdentity}`}`,
          )
          .digest('hex')}`;
        const authoredRefs = collectMaterialCookRefs(resolved.value.asset);
        const activeResources = new Set([...record.refs.textures, ...record.refs.samplers]);
        const inactiveResources = new Set(
          record.resolved.staticSwitches === undefined
            ? []
            : [...authoredRefs.textures, ...authoredRefs.samplers].filter(
                (ref) => !activeResources.has(ref),
              ),
        );
        return {
          guid: normalizedInput.guid,
          payload: {
            ...normalizedInput.source,
            // Keep binary compiler output native through producer fingerprinting.
            // The Pack output boundary owns the one JSON-compatible projection.
            cooked: record,
          },
          refs: unique([
            ...(normalizedInput.refs ?? []).filter((ref) => !inactiveResources.has(ref)),
            ...record.refs.parent,
            ...record.refs.textures,
            ...record.refs.samplers,
          ]),
          artifacts: {
            ...Object.fromEntries(
              record.programs.map(({ artifact }) => [
                artifact.path,
                { mediaType: artifact.mediaType, bytes: artifact.bytes },
              ]),
            ),
            ...(rasterSources === undefined
              ? {}
              : {
                  [MATERIAL_RASTER_SOURCES_PATH]: {
                    mediaType: 'application/json',
                    bytes: new TextEncoder().encode(JSON.stringify(rasterSources)),
                  },
                }),
          },
          inputFingerprint: producerFingerprint,
          sourceDependencies: unique(
            sourceClosure.flatMap((source) => {
              if (isAbsolute(source)) return [source];
              const record = catalog.value.get(source);
              return record.ok && record.value.virtual !== true ? [resolve(record.value.path)] : [];
            }),
          ),
        };
      };
      return completeMaterialCookPublication();
    },
  };
  return withNodeMaterialWorkers(cooker, cookRoots, options.profile, snapshot, rasterSourceDigests);
}
