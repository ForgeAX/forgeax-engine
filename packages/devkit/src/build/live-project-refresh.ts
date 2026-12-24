import type { Dirent } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { basename, relative, resolve } from 'node:path';
import type { AuthoredRuntimePack } from '@forgeax/engine-app';
import type { ScanInventory } from '@forgeax/engine-pack/scanner';
import { createScriptablePackSourceSnapshot } from '@forgeax/engine-pack/source-node';
import { sha256 } from '@forgeax/engine-types';
import type { PluginPack } from '@forgeax/engine-vite-plugin-pack';
import { isFilesystemPathWithin } from '../filesystem-path.js';
import type { LiveProjectRefreshResult } from '../host-binding.js';
import type { ProjectToolBinding } from '../tools/project-tools.js';
import type { ProjectFacts } from '../types.js';
import {
  capturePluginProgramInputs,
  type PluginSourceInventory,
  type PluginSourceRecord,
} from './plugin-assets.js';
import {
  type pluginProgramsBuild,
  pluginRootDescriptor,
  type pluginRuntimeProjection,
} from './plugin-programs.js';

const IGNORED_SCAN_DIRS = new Set([
  '.git',
  '.forgeax',
  '.forgeax-debug',
  '.forgeax-harness',
  '.worktrees',
  'node_modules',
  'dist',
  'artifacts',
  'coverage',
  '__tests__',
]);

const RUNTIME_CODE_EXT = /\.[cm]?[jt]sx?$/i;
const PACK_OR_ASSET_FILE = /(?:\.pack\.(?:ts|json)|\.meta\.json|\.wgsl)$/i;

async function fileSha256(path: string): Promise<string | undefined> {
  try {
    return `sha256:${sha256(await readFile(path))}`;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined;
    throw cause;
  }
}

async function digestFiles(paths: readonly string[]): Promise<Map<string, string | undefined>> {
  const result = new Map<string, string | undefined>();
  for (let offset = 0; offset < paths.length; offset += 32) {
    const rows = await Promise.all(
      paths.slice(offset, offset + 32).map(async (path) => [path, await fileSha256(path)] as const),
    );
    for (const [path, digest] of rows) result.set(path, digest);
  }
  return result;
}

async function listRootFiles(roots: readonly string[]): Promise<string[]> {
  const files: string[] = [];
  const visit = async (dir: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw cause;
    }
    for (const entry of entries) {
      if (IGNORED_SCAN_DIRS.has(entry.name) || entry.name === '.DS_Store') continue;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  for (const root of roots) await visit(root);
  return files.sort();
}

function isNestedConfigFile(path: string): boolean {
  const name = basename(path).toLowerCase();
  return name === 'package.json' || /^tsconfig(?:\..+)?\.json$/.test(name);
}

function isPackOrAssetPath(path: string, underProjectRoot: boolean): boolean {
  if (PACK_OR_ASSET_FILE.test(path)) return true;
  if (!underProjectRoot) return false;
  return !RUNTIME_CODE_EXT.test(path);
}

function runtimePackCatalogKey(pack: PluginPack): string {
  const rows: Array<readonly [string, string, string]> = pack
    .catalogSnapshot()
    .filter((entry) => entry.kind === 'runtime-pack')
    .map((entry) => [entry.guid, entry.sourcePath, entry.publication?.digest ?? ''] as const)
    .sort((left, right) => left[0].localeCompare(right[0]));
  return JSON.stringify(rows);
}

function formatPackDiagnosticsError(diagnostics: readonly unknown[] | undefined): Error {
  const first = diagnostics?.[0] as
    | {
        readonly code?: unknown;
        readonly message?: unknown;
        readonly hint?: unknown;
        readonly expected?: unknown;
      }
    | undefined;
  const parts = [first?.code, first?.message, first?.hint].filter(
    (part): part is string => typeof part === 'string' && part.length > 0,
  );
  return new Error(
    parts.length > 0 ? parts.join(': ') : 'Pack catalog rebuild failed with diagnostics',
  );
}

export interface LiveProjectRefreshContext {
  readonly facts: ProjectFacts;
  readonly realProjectRoot: string;
  readonly generated: string;
  readonly realGeneratedRoot: string;
  readonly projectRoots: readonly string[];
  readonly projectInputPaths: ReadonlySet<string>;
  readonly cookerWatchFiles: ReadonlySet<string>;
  readonly renderFeaturePaths: readonly string[];
  readonly authoredPacks: readonly AuthoredRuntimePack[];
  readonly projectTools: readonly ProjectToolBinding[];
  readonly materialPackages: readonly string[];
  readonly initialDeclarations: ScanInventory['declarations'];
  readonly initialSourceInventory: PluginSourceInventory;
  readonly pack: PluginPack;
  readonly runtimeProjection: ReturnType<typeof pluginRuntimeProjection>;
  readonly mainPrograms: ReturnType<typeof pluginProgramsBuild>;
}

export function createLiveProjectRefresher(context: LiveProjectRefreshContext) {
  const {
    facts,
    realProjectRoot,
    generated,
    realGeneratedRoot,
    projectRoots,
    projectInputPaths,
    cookerWatchFiles,
    renderFeaturePaths,
    authoredPacks,
    projectTools,
    materialPackages,
    pack,
    runtimeProjection,
    mainPrograms,
  } = context;

  let currentInventory = context.initialSourceInventory;
  const packClosurePaths = new Set<string>();
  const packDeclarationPaths = new Set<string>();
  for (const declaration of context.initialDeclarations.values()) {
    const sourcePath = resolve(declaration.sourcePath);
    if (!isFilesystemPathWithin(facts.root, sourcePath)) continue;
    packDeclarationPaths.add(sourcePath);
    packClosurePaths.add(sourcePath);
    if (declaration.format === 'pack.ts') {
      for (const input of declaration.sourceClosure) packClosurePaths.add(resolve(input.path));
    }
  }

  const structuralPaths = new Set<string>([
    ...projectInputPaths,
    resolve(realProjectRoot, 'tsconfig.json'),
    ...cookerWatchFiles,
    ...renderFeaturePaths.map((path) => resolve(facts.root, path)),
    ...projectTools.flatMap((tool) => [
      resolve(tool.moduleName),
      ...(tool.executor ? [resolve(tool.executor)] : []),
    ]),
    ...[...currentInventory.assets.values()]
      .filter((record) => record.source.toolContract !== undefined)
      .map((record) => resolve(record.sourcePath)),
    ...authoredPacks.flatMap((entry) =>
      Object.keys(entry.program.modules).map((modulePath) => resolve(realProjectRoot, modulePath)),
    ),
    ...(facts.shaderPublication === 'compiled'
      ? materialPackages.map((path) => resolve(path))
      : []),
  ]);
  for (const path of currentInventory.sourceInputs.keys()) {
    if (isNestedConfigFile(path)) structuralPaths.add(resolve(path));
  }

  let structuralBaseline: Map<string, string | undefined> | undefined;
  const initialBuildRootDigest =
    facts.roots.build === undefined
      ? undefined
      : JSON.stringify(currentInventory.assets.get(facts.roots.build)?.definition.asset ?? null);
  const initialFrontendRootKey =
    facts.roots.frontend === undefined
      ? undefined
      : (() => {
          const record = currentInventory.assets.get(facts.roots.frontend);
          return record ? JSON.stringify(pluginRootDescriptor(record.definition)) : undefined;
        })();
  let initialRuntimePacksKey: string | undefined;

  const ensureBaseline = async (): Promise<Map<string, string | undefined>> => {
    if (structuralBaseline === undefined) {
      structuralBaseline = new Map();
      const missing: string[] = [];
      for (const path of structuralPaths) {
        const known = currentInventory.sourceInputs.get(path);
        if (known !== undefined) structuralBaseline.set(path, known);
        else missing.push(path);
      }
      const computed = await digestFiles(missing);
      for (const [path, digest] of computed) structuralBaseline.set(path, digest);
    }
    initialRuntimePacksKey ??= runtimePackCatalogKey(pack);
    return structuralBaseline;
  };

  const inputPaths = (): readonly string[] =>
    [
      ...new Set([
        ...currentInventory.sourceSnapshot.paths,
        ...(currentInventory.filesystemInputs === undefined ? [] : [realProjectRoot]),
        ...cookerWatchFiles,
        ...projectInputPaths,
      ]),
    ]
      .filter(
        (path) =>
          !isFilesystemPathWithin(generated, path) &&
          !isFilesystemPathWithin(realGeneratedRoot, path),
      )
      .sort();

  const observeConfigAndPacks = async (
    snapshot: ReturnType<typeof createScriptablePackSourceSnapshot>,
    packPaths: Iterable<string>,
  ): Promise<void> => {
    for (const file of [
      'forge.json',
      'package.json',
      'pnpm-lock.yaml',
      'bun.lock',
      'package-lock.json',
      'tsconfig.json',
    ]) {
      await snapshot.observeFile(resolve(facts.root, file));
    }
    const list = [...new Set(packPaths)].sort();
    for (let offset = 0; offset < list.length; offset += 16) {
      await Promise.all(
        list.slice(offset, offset + 16).map(async (path) => {
          if (await snapshot.observeFile(path)) await snapshot.digest(path);
        }),
      );
    }
  };

  const buildNextAssetsFromCatalog = async (
    snapshot: ReturnType<typeof createScriptablePackSourceSnapshot>,
  ): Promise<
    | { readonly kind: 'ok'; readonly assets: Map<string, PluginSourceRecord> }
    | { readonly kind: 'restart-required'; readonly reason: string }
  > => {
    const published = await pack.readPluginDefinitions();
    const assets = new Map<string, PluginSourceRecord>();
    for (const item of published) {
      const program = item.definition.asset.program;
      const split = program.lastIndexOf('#');
      const locator = program.slice(0, split);
      const name = decodeURIComponent(program.slice(split + 1));
      const module = locator.startsWith('project:')
        ? resolve(facts.root, locator.slice(8))
        : locator.slice(4);
      if ((!locator.startsWith('project:') && !locator.startsWith('npm:')) || split < 0)
        return { kind: 'restart-required', reason: 'invalid-plugin-program-locator' };
      await capturePluginProgramInputs(facts.root, { sourceSnapshot: snapshot }, module);
      const previous = currentInventory.assets.get(item.definition.guid);
      assets.set(
        item.definition.guid,
        previous && previous.module === module && previous.export === name
          ? { ...previous, definition: item.definition, refs: item.refs }
          : {
              ...item,
              sourceKey: item.definition.guid,
              module,
              export: name,
              source: { kind: 'plugin', module: { specifier: module, export: name } },
            },
      );
    }
    if (facts.roots.build !== undefined) {
      const nextBuildDigest = JSON.stringify(
        assets.get(facts.roots.build)?.definition.asset ?? null,
      );
      if (nextBuildDigest !== initialBuildRootDigest)
        return { kind: 'restart-required', reason: 'build-root-definition-changed' };
    }
    if (facts.roots.frontend !== undefined) {
      const nextRecord = assets.get(facts.roots.frontend);
      const nextFrontendKey = nextRecord
        ? JSON.stringify(pluginRootDescriptor(nextRecord.definition))
        : undefined;
      if (nextFrontendKey !== initialFrontendRootKey)
        return { kind: 'restart-required', reason: 'frontend-root-definition-changed' };
    }
    return { kind: 'ok', assets };
  };

  const checkStructuralRestart = async (): Promise<LiveProjectRefreshResult | undefined> => {
    const baseline = await ensureBaseline();
    const currentStructural = await digestFiles([...baseline.keys()]);
    for (const [path, expected] of baseline) {
      if (currentStructural.get(path) !== expected) {
        return {
          kind: 'restart-required',
          reason: `structural-input-changed:${relative(facts.root, path)}`,
        };
      }
    }
    return undefined;
  };

  const detectChangedPaths = async (): Promise<{
    readonly changedTrackedPaths: string[];
    readonly addedRootPaths: string[];
  }> => {
    const trackedPaths = [...currentInventory.sourceInputs.keys()].map((path) => resolve(path));
    const [trackedDigests, diskRootFiles] = await Promise.all([
      digestFiles(trackedPaths),
      listRootFiles(projectRoots),
    ]);
    const trackedSet = new Set(trackedPaths);
    const changedTrackedPaths: string[] = [];
    for (const [path, expected] of currentInventory.sourceInputs) {
      const resolved = resolve(path);
      if (trackedDigests.get(resolved) !== expected) changedTrackedPaths.push(resolved);
    }
    return {
      changedTrackedPaths,
      addedRootPaths: diskRootFiles.filter((path) => !trackedSet.has(path)),
    };
  };

  const checkDirectRestartTrigger = (
    paths: readonly string[],
  ): LiveProjectRefreshResult | undefined => {
    for (const path of paths) {
      if (isNestedConfigFile(path))
        return { kind: 'restart-required', reason: `config-changed:${relative(facts.root, path)}` };
      if (facts.shaderPublication === 'compiled' && path.endsWith('.wgsl')) {
        return {
          kind: 'restart-required',
          reason: `compiled-shader-changed:${relative(facts.root, path)}`,
        };
      }
    }
    return undefined;
  };

  const collectPackChangedPaths = (
    changedTrackedPaths: readonly string[],
    addedRootPaths: readonly string[],
  ): string[] => {
    const out: string[] = [];
    for (const path of changedTrackedPaths) {
      const underRoot = projectRoots.some((root) => isFilesystemPathWithin(root, path));
      const nonCodeFsInput =
        currentInventory.filesystemInputs !== undefined && !RUNTIME_CODE_EXT.test(path);
      if (packClosurePaths.has(path) || isPackOrAssetPath(path, underRoot) || nonCodeFsInput) {
        out.push(path);
      }
    }
    for (const path of addedRootPaths) {
      if (isPackOrAssetPath(path, true)) out.push(path);
    }
    return out;
  };

  const inspectChangedPackDeclarations = async (
    nextSnapshot: ReturnType<typeof createScriptablePackSourceSnapshot>,
    packChangedPaths: readonly string[],
  ): Promise<LiveProjectRefreshResult | undefined> => {
    for (const path of packChangedPaths) {
      if (path.endsWith('.pack.ts') && (await nextSnapshot.observeFile(path))) {
        const text = await nextSnapshot.readText(path);
        if (/\bruntime\s*:/.test(text))
          return {
            kind: 'restart-required',
            reason: `authored-runtime-pack-changed:${relative(facts.root, path)}`,
          };
        if (/\btoolContract\b/.test(text))
          return {
            kind: 'restart-required',
            reason: `plugin-tool-contract-changed:${relative(facts.root, path)}`,
          };
        packDeclarationPaths.add(path);
        packClosurePaths.add(path);
        for (const input of await nextSnapshot.inventory(path))
          packClosurePaths.add(resolve(input.path));
      } else if (PACK_OR_ASSET_FILE.test(path) && (await nextSnapshot.observeFile(path))) {
        if (
          path.endsWith('.pack.json') &&
          /\btoolContract\b/.test(await nextSnapshot.readText(path))
        )
          return {
            kind: 'restart-required',
            reason: `plugin-tool-contract-changed:${relative(facts.root, path)}`,
          };
        packDeclarationPaths.add(path);
        packClosurePaths.add(path);
      }
    }
    return undefined;
  };

  const rebuildPackAssets = async (
    nextSnapshot: ReturnType<typeof createScriptablePackSourceSnapshot>,
    packChangedPaths: readonly string[],
    addedRootPaths: readonly string[],
  ): Promise<
    | { readonly kind: 'restart-required'; readonly reason: string }
    | { readonly kind: 'ok'; readonly assets: Map<string, PluginSourceRecord> }
  > => {
    if (
      facts.shaderPublication === 'compiled' &&
      addedRootPaths.some((path) => path.endsWith('.pack.json'))
    )
      return { kind: 'restart-required', reason: 'compiled-material-pack-added' };

    await pack.rebuildCatalogInPlace(packChangedPaths);
    const binding = pack.runtimeBinding();
    if (binding?.authority === 'degraded' || binding?.status === 'degraded')
      throw formatPackDiagnosticsError(binding.diagnostics);
    if (runtimePackCatalogKey(pack) !== initialRuntimePacksKey)
      return { kind: 'restart-required', reason: 'authored-runtime-pack-changed' };

    const declRestart = await inspectChangedPackDeclarations(nextSnapshot, packChangedPaths);
    if (declRestart !== undefined && declRestart.kind === 'restart-required') return declRestart;
    await observeConfigAndPacks(nextSnapshot, [...packClosurePaths, ...packChangedPaths]);
    return buildNextAssetsFromCatalog(nextSnapshot);
  };

  const refreshInPlace = async (): Promise<LiveProjectRefreshResult> => {
    const structuralRestart = await checkStructuralRestart();
    if (structuralRestart !== undefined) return structuralRestart;

    const { changedTrackedPaths, addedRootPaths } = await detectChangedPaths();
    const directRestart = checkDirectRestartTrigger([...changedTrackedPaths, ...addedRootPaths]);
    if (directRestart !== undefined) return directRestart;

    if (changedTrackedPaths.length === 0 && addedRootPaths.length === 0) {
      return { kind: 'refreshed', inputPaths: inputPaths() };
    }

    const packChangedPaths = collectPackChangedPaths(changedTrackedPaths, addedRootPaths);
    const nextSnapshot = createScriptablePackSourceSnapshot();
    let nextAssets = currentInventory.assets;

    if (packChangedPaths.length > 0) {
      const rebuiltAssets = await rebuildPackAssets(nextSnapshot, packChangedPaths, addedRootPaths);
      if (rebuiltAssets.kind === 'restart-required') return rebuiltAssets;
      nextAssets = rebuiltAssets.assets;
    } else {
      await observeConfigAndPacks(nextSnapshot, packClosurePaths);
      for (const record of currentInventory.assets.values()) {
        await capturePluginProgramInputs(
          facts.root,
          { sourceSnapshot: nextSnapshot },
          record.module,
        );
      }
    }

    const nextInventory: PluginSourceInventory = {
      assets: nextAssets,
      deferred: [],
      sourceInputs: nextSnapshot.inputs,
      sourceSnapshot: nextSnapshot,
      filesystemInputs: currentInventory.filesystemInputs,
    };

    const allChangedPaths = [...new Set([...changedTrackedPaths, ...packChangedPaths])];
    const hasPluginRoots = facts.roots.engine !== undefined || facts.roots.frontend !== undefined;
    if (hasPluginRoots) {
      await mainPrograms.refreshInPlace(nextInventory, allChangedPaths, (inv) => {
        runtimeProjection.updateSourceInputs(inv.sourceInputs);
      });
    } else {
      runtimeProjection.updateSourceInputs(nextInventory.sourceInputs);
    }

    currentInventory = nextInventory;
    return { kind: 'refreshed', inputPaths: inputPaths() };
  };

  return { inputPaths, refreshInPlace };
}
