import type { Dirent } from 'node:fs';
import { existsSync } from 'node:fs';
import { access, mkdir, readdir, readFile, realpath, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, posix, resolve, sep, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalHostJson, HostAssemblyError } from '@forgeax/engine-devkit/host/protocol';
import type { LoadScriptablePackOptions } from '@forgeax/engine-pack/source-node';
import { sha256 } from '@forgeax/engine-types';
import { moduleResolve } from 'import-meta-resolve';
import type { Plugin } from 'vite';
import { findEngineWorkspaceRoot } from './asset-libraries.js';
import {
  filesystemPathRelative,
  hashFile,
  isFilesystemPathWithin,
  isMissingPathError,
  mapFileHashes,
  pathExists,
  writeFileAtomic,
} from './filesystem-path.js';
import type { DevKitHostBinding } from './host-binding.js';
import { readProjectFacts } from './project.js';
import type { CommandError, CommandResult, ProjectCommandOptions } from './types.js';
import { completeCommand, failCommand } from './types.js';

const engineBindingRequire = createRequire(import.meta.url);
function toPosixPath(id: string): string {
  return posix.normalize(process.platform === 'win32' ? id.replaceAll(win32.sep, posix.sep) : id);
}

const BROWSER_SCAN_SUBPATHS = ['./program', './workspace', './runtime-browser', './app'] as const;

/** Browser entrypoints of the Engine closure; Node-only exports never enter Vite's scan. */
export async function runtimeDependencyEntries(manifest: string): Promise<string[]> {
  const seen = new Set<string>();
  const entries: string[] = [];
  const conditions = new Set(['browser', 'import', 'default']);
  async function visit(path: string): Promise<void> {
    if (seen.has(path)) return;
    seen.add(path);
    const {
      name,
      exports: packageExports = null,
      dependencies = {},
    } = JSON.parse(await readFile(path, 'utf8')) as {
      readonly name: string;
      readonly exports?: Readonly<Record<string, unknown>>;
      readonly dependencies?: Readonly<Record<string, string>>;
    };
    const specifiers = [
      name,
      ...(packageExports !== null && typeof packageExports === 'object'
        ? BROWSER_SCAN_SUBPATHS.filter((sub) => sub in packageExports).map(
            (sub) => `${name}${sub.slice(1)}`,
          )
        : []),
    ];
    for (const specifier of specifiers) {
      try {
        entries.push(
          toPosixPath(fileURLToPath(moduleResolve(specifier, pathToFileURL(path), conditions))),
        );
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw cause;
      }
    }
    const children = Object.keys(dependencies).filter(
      (dependency) =>
        dependency.startsWith('@forgeax/engine-') || dependency === '@forgeax/modeling-kernel',
    );
    await Promise.all(
      children.map((dependency) =>
        visit(
          engineBindingRequire.resolve(`${dependency}/package.json`, { paths: [dirname(path)] }),
        ),
      ),
    );
  }
  await visit(manifest);
  return entries;
}

export async function browserDependencyScanEntries(
  manifest: string,
  extraManifests: readonly string[] = [],
): Promise<string[]> {
  const entries = new Set<string>(['**/*.html', 'execution-bootstrap.ts']);
  const groups = await Promise.all(
    [manifest, ...extraManifests].map((target) => runtimeDependencyEntries(target)),
  );
  for (const group of groups) {
    for (const entry of group) entries.add(entry);
  }
  return [...entries];
}

export const ENGINE_BINDING_SCHEMA_VERSION = '1.0.0' as const;

export type EngineBindingMode = 'installed' | 'local';

export interface EngineBinding {
  readonly schemaVersion: typeof ENGINE_BINDING_SCHEMA_VERSION;
  readonly path: string;
}

/** One path-addressed byte in a package's consumed runtime payload. */
export interface EngineRuntimeFile {
  readonly path: string;
  readonly digest: string;
}

export interface EnginePackageStatus {
  readonly name: string;
  readonly root: string;
  readonly version: string;
  readonly entry: string | null;
  readonly built: boolean;
  readonly entryDigest: string | null;
  readonly manifestDigest: string;
  readonly runtimeDigest: string;
  readonly runtimeFiles: readonly EngineRuntimeFile[];
  readonly builtAt: string | null;
}

export interface EngineWorkspaceStatus {
  readonly root: string;
  readonly packageCount: number;
  readonly builtPackages: number;
  readonly missingBuilds: readonly string[];
  readonly versions: readonly string[];
  readonly packages: readonly EnginePackageStatus[];
  readonly digest: string;
  readonly builtAt: string | null;
}

export interface EngineStatusReport {
  readonly schemaVersion: typeof ENGINE_BINDING_SCHEMA_VERSION;
  readonly root: string;
  readonly binding: EngineBinding | null;
  readonly mode: EngineBindingMode;
  readonly resolved: {
    readonly root: string | null;
    readonly version: string | null;
    readonly entry: string | null;
    readonly built: boolean;
    readonly source: 'installed' | 'local' | 'unresolved';
  };
  readonly workspace: EngineWorkspaceStatus | null;
  readonly projectDependencies: 'registry' | 'workspace' | 'mixed' | 'none';
  readonly npmCompatible: boolean;
  readonly healthy: boolean;
  readonly next: readonly string[];
  readonly diagnostic?: CommandError;
}

export interface EngineBindingCommandOptions extends ProjectCommandOptions {
  readonly path?: string;
  readonly dryRun?: boolean;
}

interface PackageManifest extends Readonly<Record<string, unknown>> {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly main?: unknown;
  readonly module?: unknown;
  readonly exports?: unknown;
}

const bindingFile = (root: string): string => resolve(root, '.forgeax', 'engine-binding.json');

function parseBinding(value: unknown, path: string): CommandResult<EngineBinding> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    return failCommand(
      'engine-binding-invalid',
      'engine-binding.json to contain one object',
      'Run forgeax project engine unlink, then select a binding again.',
      { path },
    );
  const candidate = value as {
    readonly schemaVersion?: unknown;
    readonly path?: unknown;
  };
  if (candidate.schemaVersion !== ENGINE_BINDING_SCHEMA_VERSION)
    return failCommand(
      'engine-binding-version-unsupported',
      `engine-binding.json schemaVersion ${ENGINE_BINDING_SCHEMA_VERSION}`,
      'Upgrade @forgeax/engine or remove the stale binding with forgeax project engine unlink.',
      { path, schemaVersion: candidate.schemaVersion ?? null },
    );
  if (typeof candidate.path !== 'string' || candidate.path.length === 0)
    return failCommand(
      'engine-binding-path-missing',
      'engine-binding.json to contain one non-empty local Engine path',
      'Run forgeax project engine use-local <engine-directory>.',
      { path },
    );
  return completeCommand({
    schemaVersion: ENGINE_BINDING_SCHEMA_VERSION,
    path: resolve(candidate.path),
  });
}

export async function readEngineBinding(
  rootInput = process.cwd(),
): Promise<CommandResult<EngineBinding | null>> {
  const root = resolve(rootInput);
  const path = bindingFile(root);
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return parseBinding(value, path);
  } catch (cause) {
    if (isMissingPathError(cause)) return { ok: true, value: null };
    return failCommand(
      'engine-binding-unreadable',
      'engine-binding.json to be readable JSON',
      'Repair or remove .forgeax/engine-binding.json, then select a binding again.',
      { path, reason: cause instanceof Error ? cause.message : String(cause) },
    );
  }
}

/** Public umbrella package selected by the official local binding; npm stays caller-relative. */
export async function localEnginePackageRoot(projectRoot: string): Promise<string | undefined> {
  const binding = await readEngineBinding(projectRoot);
  if (!binding.ok)
    throw Object.assign(new Error(`${binding.error.code}: ${binding.error.hint}`), binding.error);
  if (binding.value === null) return undefined;
  return dirname(await realpath(resolve(binding.value.path, 'packages/engine/package.json')));
}

/** One explicit source-execution option shared by metadata, bootstrap and publication. */
export async function projectEngineSourceOptions(
  projectRoot: string,
  selected?: Pick<LoadScriptablePackOptions, 'packageBinding'>,
): Promise<Pick<LoadScriptablePackOptions, 'packageBinding'>> {
  if (selected !== undefined) return selected;
  const root = await localEnginePackageRoot(projectRoot);
  return root === undefined ? {} : { packageBinding: { name: '@forgeax/engine', root } };
}

async function writeEngineBinding(root: string, binding: EngineBinding): Promise<void> {
  const path = bindingFile(root);
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, `${JSON.stringify(binding, null, 2)}\n`);
}

export function selectEnginePackageExport(
  value: unknown,
  conditions: readonly string[] = ['import', 'browser', 'node', 'default', 'require', 'types'],
): string | undefined {
  if (typeof value === 'string') return value;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  for (const key of conditions) {
    const candidate = record[key];
    const selected = selectEnginePackageExport(candidate, conditions);
    if (selected !== undefined) return selected;
  }
  return undefined;
}

const digestValue = (bytes: string | Uint8Array): string => `sha256:${sha256(bytes)}`;
const manifestDigest = (manifest: PackageManifest): string =>
  digestValue(canonicalHostJson(manifest));

const nonRuntimeSuffixes = ['.d.ts.map', '.d.ts', '.map', '.tsbuildinfo', '.md'];
const nonRuntimePrefixes = ['dist/engine-inputs/'];

function isRuntimeFile(path: string): boolean {
  const lower = path.toLowerCase();
  return (
    !nonRuntimePrefixes.some((prefix) => lower.startsWith(prefix)) &&
    !nonRuntimeSuffixes.some((suffix) => lower.endsWith(suffix))
  );
}

function packageRelativePath(packageRoot: string, target: string): string | null {
  const absolute = resolve(packageRoot, target);
  const candidate = filesystemPathRelative(packageRoot, absolute, false);
  if (candidate === undefined) return null;
  return candidate.split(sep).join('/');
}

/** Traverse a package manifest target without applying execution conditions. */
export function packageTargetPaths(value: unknown, skipCondition?: string): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value))
    return value.flatMap((entry) => packageTargetPaths(entry, skipCondition));
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, child]) =>
    key === skipCondition ? [] : packageTargetPaths(child, skipCondition),
  );
}

function manifestRuntimeTargets(manifest: PackageManifest): readonly string[] {
  const targets = (['exports', 'main', 'module', 'browser', 'bin'] as const).map(
    (key) => manifest[key],
  );
  return [
    ...new Set(
      packageTargetPaths(targets, 'types').filter(
        (value) => value.startsWith('./') && !value.includes('*') && value !== './package.json',
      ),
    ),
  ].sort();
}

interface CachedRuntimeFileEntry {
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly digest: string;
}

interface EngineDigestDiskCache {
  readonly schemaVersion: 1;
  readonly files: Record<string, CachedRuntimeFileEntry>;
}

const ENGINE_DIGEST_CACHE_SCHEMA_VERSION = 1 as const;
let engineDigestMemoryCache: Map<string, CachedRuntimeFileEntry> | undefined;
let engineDigestCacheLoaded = false;

function resolveEngineDigestCachePath(): string | undefined {
  const xdg = process.env.XDG_CACHE_HOME;
  if (xdg) return resolve(xdg, 'forgeax/engine-digest-v1.json');
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return resolve(process.env.LOCALAPPDATA, 'ForgeaX/cache/engine-digest-v1.json');
  }
  const home = homedir();
  return home ? resolve(home, '.cache/forgeax/engine-digest-v1.json') : undefined;
}

async function loadEngineDigestCache(): Promise<Map<string, CachedRuntimeFileEntry>> {
  if (engineDigestMemoryCache !== undefined && engineDigestCacheLoaded) {
    return engineDigestMemoryCache;
  }
  const map = engineDigestMemoryCache ?? new Map<string, CachedRuntimeFileEntry>();
  engineDigestMemoryCache = map;
  engineDigestCacheLoaded = true;
  const cachePath = resolveEngineDigestCachePath();
  if (cachePath !== undefined) {
    try {
      const parsed = JSON.parse(
        await readFile(cachePath, 'utf8'),
      ) as Partial<EngineDigestDiskCache>;
      if (
        parsed?.schemaVersion === ENGINE_DIGEST_CACHE_SCHEMA_VERSION &&
        parsed.files !== null &&
        typeof parsed.files === 'object'
      ) {
        for (const [k, v] of Object.entries(parsed.files)) {
          if (
            v !== null &&
            typeof v === 'object' &&
            typeof v.size === 'number' &&
            typeof v.mtimeMs === 'number' &&
            typeof v.ctimeMs === 'number' &&
            typeof v.digest === 'string'
          ) {
            map.set(k, v);
          }
        }
      }
    } catch {
      // Cache absent or corrupted; rebuild transparently.
    }
  }
  return map;
}

async function persistEngineDigestCache(cache: Map<string, CachedRuntimeFileEntry>): Promise<void> {
  const cachePath = resolveEngineDigestCachePath();
  if (cachePath === undefined) return;
  try {
    // Bound persisted cache size so it cannot grow unbounded across checkouts.
    const entries = [...cache.entries()].slice(-8192);
    await mkdir(dirname(cachePath), { recursive: true });
    await writeFileAtomic(
      cachePath,
      JSON.stringify({
        schemaVersion: ENGINE_DIGEST_CACHE_SCHEMA_VERSION,
        files: Object.fromEntries(entries),
      } satisfies EngineDigestDiskCache),
    );
  } catch {
    // Cache writes are best-effort.
  }
}

async function collectRuntimeFiles(
  packageRoot: string,
  manifest: PackageManifest,
): Promise<readonly EngineRuntimeFile[]> {
  const paths = new Set<string>();
  const walk = async (directory: string): Promise<void> => {
    let entries: Dirent<string>[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (cause) {
      if (isMissingPathError(cause)) return;
      throw cause;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = resolve(directory, entry.name);
      if (entry.isDirectory()) await walk(absolute);
      else if (entry.isFile()) {
        const path = packageRelativePath(packageRoot, absolute);
        if (path !== null && isRuntimeFile(path)) paths.add(path);
      }
    }
  };

  // Dist contains the complete bundler closure: public sub-entry modules and
  // the chunks they import. pkg/assets carry runtime JS/WASM and packaged
  // media which are outside dist and therefore need an explicit root.
  for (const root of ['dist', 'pkg', 'assets']) await walk(resolve(packageRoot, root));
  for (const target of manifestRuntimeTargets(manifest)) {
    const path = packageRelativePath(packageRoot, target);
    if (path === null || paths.has(path) || !isRuntimeFile(path)) continue;
    const info = await stat(resolve(packageRoot, path)).catch(() => undefined);
    if (info?.isFile()) paths.add(path);
  }

  const sortedPaths = [...paths].sort();
  const cache = await loadEngineDigestCache();
  const uncached: string[] = [];
  const statsByPath = new Map<
    string,
    { readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number }
  >();
  const resolved = new Map<string, string>();
  for (let i = 0; i < sortedPaths.length; i += 64) {
    const batch = sortedPaths.slice(i, i + 64);
    await Promise.all(
      batch.map(async (relPath) => {
        const absPath = resolve(packageRoot, relPath);
        const info = await stat(absPath);
        const cached = cache.get(absPath);
        if (
          cached !== undefined &&
          cached.size === info.size &&
          cached.mtimeMs === info.mtimeMs &&
          cached.ctimeMs === info.ctimeMs
        ) {
          resolved.set(relPath, cached.digest);
        } else {
          statsByPath.set(relPath, {
            size: info.size,
            mtimeMs: info.mtimeMs,
            ctimeMs: info.ctimeMs,
          });
          uncached.push(relPath);
        }
      }),
    );
  }
  if (uncached.length > 0) {
    const hashed = await mapFileHashes(packageRoot, uncached, (path, { sha256 }) => ({
      path,
      digest: `sha256:${sha256}`,
    }));
    for (const item of hashed) {
      resolved.set(item.path, item.digest);
      const st = statsByPath.get(item.path);
      if (st !== undefined) {
        cache.set(resolve(packageRoot, item.path), { ...st, digest: item.digest });
      }
    }
    void persistEngineDigestCache(cache);
  }
  return sortedPaths.map((path) => ({ path, digest: resolved.get(path) ?? '' }));
}

function runtimeDigest(files: readonly EngineRuntimeFile[]): string {
  return digestValue(files.map((file) => `${file.path}\0${file.digest}`).join('\n'));
}

const ENTRY_CONDITIONS = ['import', 'browser', 'node', 'default', 'require', 'types'] as const;

function packageEntry(manifest: PackageManifest): string | undefined {
  const rootTarget = packageExportTarget(manifest, '', ENTRY_CONDITIONS);
  if (rootTarget !== undefined) return rootTarget;
  const exp = manifest.exports;
  if (exp !== null && typeof exp === 'object' && !Array.isArray(exp)) {
    for (const key of Object.keys(exp)
      .filter((k) => k.startsWith('./') && k !== './package.json' && !k.includes('*'))
      .sort()) {
      const selected = selectEnginePackageExport((exp as Record<string, unknown>)[key]);
      if (selected !== undefined) return selected;
    }
  }
  return undefined;
}

async function readManifest(path: string): Promise<PackageManifest> {
  const value = JSON.parse(await readFile(path, 'utf8')) as unknown;
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error(`engine-package-manifest-invalid: ${path}`);
  return value as PackageManifest;
}

/** Enumerate Engine packages in a local Engine checkout. */
export async function* enginePackageManifests(packageRoot: string) {
  for (const entry of await readdir(packageRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const root = resolve(packageRoot, entry.name);
    const manifest = await readManifest(resolve(root, 'package.json')).catch(() => undefined);
    const name = manifest?.name;
    if (manifest !== undefined && typeof name === 'string' && name.startsWith('@forgeax/engine'))
      yield { name, root, manifest };
  }
}

/** Byte identity for a selected installed package; shared with frontend source admission. */
export async function enginePackageRuntimeIdentity(packageRoot: string): Promise<string> {
  const manifest = await readManifest(resolve(packageRoot, 'package.json'));
  return digestValue(
    `${manifestDigest(manifest)}\0${runtimeDigest(await collectRuntimeFiles(packageRoot, manifest))}`,
  );
}

export interface EngineWorkspacePackage {
  readonly root: string;
  readonly manifest: Readonly<Record<string, unknown>>;
}

/** A resolver retains only the manifests which passed inspection. */
export async function inspectedEnginePackages(workspaceInput: string) {
  const result = await inspectEnginePackages(
    workspaceInput,
    (manifest, { name, root }) => [name, { root, manifest }] as const,
  );
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.hint}`);
  return new Map(result.value);
}

async function inspectEnginePackages<T>(
  workspaceInput: string,
  project: (manifest: PackageManifest, status: EnginePackageStatus) => T,
): Promise<CommandResult<T[]>> {
  const root = resolve(workspaceInput);
  const packageRoot = resolve(root, 'packages');
  try {
    await access(resolve(root, 'pnpm-workspace.yaml'));
    const manifests: Array<{
      readonly name: string;
      readonly root: string;
      readonly manifest: PackageManifest;
    }> = [];
    for await (const entry of enginePackageManifests(packageRoot)) {
      if (typeof entry.manifest.version !== 'string')
        return failCommand(
          'engine-package-version-missing',
          'every local Engine package to declare a version',
          'Restore the package manifest version before selecting a local Engine.',
          { package: entry.name, root: entry.root },
        );
      manifests.push(entry);
    }
    const packages = await Promise.all(
      manifests.map(async ({ name, root: packagePath, manifest }) => {
        const target = packageEntry(manifest);
        const entryPath = target === undefined ? undefined : resolve(packagePath, target);
        const runtimeFiles = await collectRuntimeFiles(packagePath, manifest);
        let entryDigest: string | null = null;
        let builtAt: string | null = null;
        if (entryPath !== undefined && (await pathExists(entryPath))) {
          const entryRelative = packageRelativePath(packagePath, entryPath);
          const runtimeEntry = runtimeFiles.find((file) => file.path === entryRelative);
          const [digest, metadata] = await Promise.all([
            runtimeEntry?.digest ?? hashFile(entryPath).then((hash) => `sha256:${hash.sha256}`),
            stat(entryPath),
          ]);
          entryDigest = digest;
          builtAt = metadata.mtime.toISOString();
        }
        return project(manifest, {
          name,
          root: packagePath,
          version: manifest.version as string,
          entry: entryPath ?? null,
          built: entryDigest !== null,
          entryDigest,
          manifestDigest: manifestDigest(manifest),
          runtimeDigest: runtimeDigest(runtimeFiles),
          runtimeFiles,
          builtAt,
        });
      }),
    );
    if (packages.length === 0)
      return failCommand(
        'engine-workspace-empty',
        'the local Engine workspace to contain @forgeax/engine packages',
        'Pass a local ForgeAX Engine checkout directory.',
        { root, packageRoot },
      );
    return completeCommand(packages);
  } catch (cause) {
    return failCommand(
      isMissingPathError(cause) ? 'engine-workspace-missing' : 'engine-workspace-unreadable',
      'a readable Engine workspace with pnpm-workspace.yaml and packages/',
      'Pass the Engine repository root, not its packages/ directory.',
      { root, packageRoot, reason: cause instanceof Error ? cause.message : String(cause) },
    );
  }
}

export async function inspectEngineWorkspace(
  workspaceInput: string,
): Promise<CommandResult<EngineWorkspaceStatus>> {
  const result = await inspectEnginePackages(workspaceInput, (_, status) => status);
  if (!result.ok) return result;
  const packages = result.value.sort((a, b) => a.name.localeCompare(b.name));
  const versions = [...new Set(packages.map((item) => item.version))].sort();
  const missingBuilds = packages.filter((item) => !item.built).map((item) => item.name);
  const builtAt =
    packages
      .flatMap((item) => (item.builtAt === null ? [] : [item.builtAt]))
      .sort()
      .at(-1) ?? null;
  const digest = digestValue(
    packages
      .map(
        ({ name, version, entryDigest, manifestDigest, runtimeDigest, runtimeFiles }) =>
          `${name}\0${version}\0${entryDigest ?? 'unbuilt'}\0${manifestDigest}\0${runtimeDigest}\0${runtimeFiles.map((file) => `${file.path}\0${file.digest}`).join('\0')}`,
      )
      .join('\n'),
  );
  return completeCommand({
    root: resolve(workspaceInput),
    packageCount: packages.length,
    builtPackages: packages.length - missingBuilds.length,
    missingBuilds,
    versions,
    packages,
    digest,
    builtAt,
  });
}

function projectDependencyMode(
  packageJson: Readonly<Record<string, unknown>>,
): EngineStatusReport['projectDependencies'] {
  let workspace = false;
  let registry = false;
  for (const section of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    const value = packageJson[section];
    if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
    for (const version of Object.values(value)) {
      if (typeof version !== 'string') continue;
      if (version.startsWith('workspace:') || version.startsWith('file:')) workspace = true;
      else registry = true;
    }
  }
  return workspace ? (registry ? 'mixed' : 'workspace') : registry ? 'registry' : 'none';
}

async function installedResolution(root: string): Promise<EngineStatusReport['resolved']> {
  const packageJson = resolve(root, 'node_modules', '@forgeax', 'engine', 'package.json');
  try {
    const manifest = await readManifest(packageJson);
    const target = packageEntry(manifest);
    const entry = target === undefined ? null : resolve(dirname(packageJson), target);
    return {
      root: dirname(packageJson),
      version: typeof manifest.version === 'string' ? manifest.version : null,
      entry,
      built: entry !== null && (await pathExists(entry)),
      source: 'installed',
    };
  } catch {
    return { root: null, version: null, entry: null, built: false, source: 'unresolved' };
  }
}

export async function engineStatusCommand(
  options: EngineBindingCommandOptions = {},
): Promise<CommandResult<EngineStatusReport>> {
  const facts = await readProjectFacts(options.root);
  if (!facts.ok) return facts;
  const bindingResult = await readEngineBinding(facts.value.root);
  if (!bindingResult.ok) return bindingResult;
  const binding = bindingResult.value;
  const projectDependencies = projectDependencyMode(facts.value.packageJson);
  const status = (
    resolved: EngineStatusReport['resolved'],
    workspace: EngineWorkspaceStatus | null,
    healthy: boolean,
    recovery: readonly string[],
    diagnostic?: CommandError,
  ) =>
    completeCommand<EngineStatusReport>({
      schemaVersion: ENGINE_BINDING_SCHEMA_VERSION,
      root: facts.value.root,
      binding,
      mode: binding === null ? 'installed' : 'local',
      resolved,
      workspace,
      projectDependencies,
      npmCompatible: projectDependencies === 'registry' || projectDependencies === 'none',
      healthy,
      next: healthy
        ? ['forgeax project build', 'forgeax project capture --backend auto']
        : recovery,
      ...(diagnostic === undefined ? {} : { diagnostic }),
    });
  if (binding === null) {
    const resolved = await installedResolution(facts.value.root);
    return status(resolved, null, resolved.source === 'installed' && resolved.built, [
      'pnpm install',
      'forgeax project check',
    ]);
  }

  const root = binding.path;
  const inspected = await inspectEngineWorkspace(root);
  if (!inspected.ok)
    return status(
      { root, version: null, entry: null, built: false, source: 'local' },
      null,
      false,
      ['forgeax project engine unlink', 'forgeax project engine use-local <engine-directory>'],
      inspected.error,
    );

  const workspace = inspected.value;
  const umbrella = workspace.packages.find((item) => item.name === '@forgeax/engine');
  return status(
    {
      root,
      version: workspace.versions.length === 1 ? (workspace.versions[0] ?? null) : null,
      entry: umbrella?.entry ?? null,
      built: umbrella?.built ?? false,
      source: 'local',
    },
    workspace,
    workspace.versions.length === 1 && workspace.missingBuilds.length === 0,
    ['pnpm build:engine', 'forgeax project engine check'],
  );
}

export async function engineUseLocalCommand(
  options: EngineBindingCommandOptions,
): Promise<CommandResult<EngineStatusReport>> {
  const root = resolve(options.root ?? process.cwd());
  if (options.path === undefined || options.path.trim().length === 0)
    return failCommand(
      'engine-binding-path-missing',
      'forgeax project engine use-local <engine-directory>',
      'Pass the local Engine repository directory.',
    );
  let localPath: string;
  try {
    localPath = await realpath(resolve(root, options.path));
  } catch (cause) {
    return failCommand(
      'engine-workspace-missing',
      'the local Engine directory to exist',
      'Pass an existing local Engine repository directory.',
      {
        path: resolve(root, options.path),
        reason: cause instanceof Error ? cause.message : String(cause),
      },
    );
  }
  const workspace = await inspectEngineWorkspace(localPath);
  if (!workspace.ok) return workspace;
  const binding: EngineBinding = {
    schemaVersion: ENGINE_BINDING_SCHEMA_VERSION,
    path: localPath,
  };
  if (options.dryRun !== true) await writeEngineBinding(root, binding);
  const status = await engineStatusCommand({ root });
  if (!status.ok) return status;
  return completeCommand({
    ...status.value,
    next:
      workspace.value.missingBuilds.length === 0
        ? ['forgeax project build', 'forgeax project capture --backend auto']
        : ['pnpm build:engine', 'forgeax project engine check'],
  });
}

export async function engineUnlinkCommand(
  options: EngineBindingCommandOptions = {},
): Promise<CommandResult<EngineStatusReport>> {
  const root = resolve(options.root ?? process.cwd());
  if (options.dryRun !== true) await rm(bindingFile(root), { force: true });
  return engineStatusCommand({ root });
}

export async function engineDoctorCommand(
  options: EngineBindingCommandOptions = {},
): Promise<CommandResult<EngineStatusReport>> {
  const status = await engineStatusCommand(options);
  if (!status.ok) return status;
  if (status.value.diagnostic !== undefined) return { ok: false, error: status.value.diagnostic };
  if (!status.value.healthy)
    return failCommand(
      status.value.mode === 'local' ? 'engine-local-build-missing' : 'engine-installed-unresolved',
      'the selected Engine binding to resolve to built packages',
      status.value.mode === 'local'
        ? 'Run pnpm build:engine in the selected Engine checkout, then rerun forgeax project engine check.'
        : 'Run pnpm install in the game project or select a valid local Engine checkout.',
      { status: status.value },
    );
  return status;
}

type PackageExportValue = string | null | { readonly [key: string]: PackageExportValue };

function findInstalledEnginePackageRoot(start: string): string | undefined {
  let cursor = resolve(start);
  for (;;) {
    if (dirname(cursor) !== cursor && cursor.endsWith(`${sep}node_modules${sep}@forgeax`))
      return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return undefined;
    cursor = parent;
  }
}

async function engineWorkspacePackages(): Promise<ReadonlyMap<string, EngineWorkspacePackage>> {
  const sourceWorkspaceRoot = findEngineWorkspaceRoot();
  const packageRoot =
    sourceWorkspaceRoot !== undefined
      ? resolve(sourceWorkspaceRoot, 'packages')
      : findInstalledEnginePackageRoot(dirname(fileURLToPath(import.meta.url)));
  if (packageRoot === undefined || !existsSync(packageRoot))
    return new Map<string, EngineWorkspacePackage>();
  const packages = new Map<string, EngineWorkspacePackage>();
  for await (const { name, root, manifest } of enginePackageManifests(packageRoot))
    packages.set(name, { root, manifest });
  return packages;
}

function packageExportTarget(
  manifest: Readonly<Record<string, unknown>>,
  subpath: string,
  conditions: readonly string[] = ['browser', 'import', 'node', 'default'],
): string | undefined {
  const exportsValue = manifest.exports as PackageExportValue | undefined;
  if (exportsValue === undefined) {
    if (subpath.length > 0) return undefined;
    const main = manifest.module ?? manifest.main;
    return typeof main === 'string' ? main : undefined;
  }
  if (typeof exportsValue === 'string' || exportsValue === null)
    return subpath.length === 0 ? selectEnginePackageExport(exportsValue, conditions) : undefined;
  const keys = Object.keys(exportsValue);
  if (!keys.some((key) => key === '.' || key.startsWith('./')))
    return subpath.length === 0 ? selectEnginePackageExport(exportsValue, conditions) : undefined;
  const requested = subpath.length === 0 ? '.' : `./${subpath}`;
  if (exportsValue[requested] !== undefined)
    return selectEnginePackageExport(exportsValue[requested], conditions);
  for (const key of keys) {
    const marker = key.indexOf('*');
    if (marker < 0) continue;
    const prefix = key.slice(0, marker);
    const suffix = key.slice(marker + 1);
    if (!requested.startsWith(prefix) || !requested.endsWith(suffix)) continue;
    const target = exportsValue[key];
    if (target === undefined) continue;
    const replacement = requested.slice(prefix.length, requested.length - suffix.length);
    return selectEnginePackageExport(target, conditions)?.replaceAll('*', replacement);
  }
  return undefined;
}

function enginePackageImport(
  packageInfo: EngineWorkspacePackage,
  subpath: string,
  conditions?: readonly string[],
): string | undefined {
  const target = packageExportTarget(packageInfo.manifest, subpath, conditions);
  if (target === undefined) return undefined;
  const absolute = resolve(packageInfo.root, target);
  return isFilesystemPathWithin(packageInfo.root, absolute, false) ? absolute : undefined;
}

function engineWorkspaceImport(
  source: string,
  packages: ReadonlyMap<string, EngineWorkspacePackage>,
  conditions?: readonly string[],
): string | undefined {
  if (!source.startsWith('@forgeax/engine')) return undefined;
  const separator = source.indexOf('/', '@forgeax/engine'.length);
  const packageName = separator < 0 ? source : source.slice(0, separator);
  const subpath = separator < 0 ? '' : source.slice(separator + 1);
  const packageInfo = packages.get(packageName);
  return packageInfo === undefined
    ? undefined
    : enginePackageImport(packageInfo, subpath, conditions);
}

function engineWorkspaceResolver(
  projectRoot: string,
  localRoot: string | undefined,
  packages: ReadonlyMap<string, EngineWorkspacePackage>,
): Plugin {
  let conditions: readonly string[] | undefined;
  return {
    name: 'forgeax:devkit-engine-workspace-resolver',
    enforce: 'pre',
    async config(_config, environment) {
      if (environment.command !== 'serve') return;
      if (localRoot === undefined) {
        try {
          createRequire(resolve(projectRoot, 'package.json')).resolve(
            '@forgeax/engine/package.json',
          );
          return;
        } catch (cause) {
          const code = (cause as NodeJS.ErrnoException).code;
          if (code === 'ERR_PACKAGE_PATH_NOT_EXPORTED') return;
          if (code !== 'MODULE_NOT_FOUND') throw cause;
        }
      }
      const app = packages.get('@forgeax/engine-app');
      const ui = packages.get('@forgeax/engine-ui');
      return app === undefined
        ? undefined
        : {
            optimizeDeps: {
              entries: await browserDependencyScanEntries(
                resolve(app.root, 'package.json'),
                ui === undefined ? [] : [resolve(ui.root, 'package.json')],
              ),
            },
          };
    },
    configResolved(config) {
      conditions = [...config.resolve.conditions, 'import', 'default'];
    },
    async resolveId(source, importer) {
      const bareSource = source.split('?', 1)[0] ?? source;
      if (!bareSource.startsWith('@forgeax/engine')) return null;
      if (localRoot !== undefined) return engineWorkspaceImport(bareSource, packages, conditions);
      try {
        const resolved = await this.resolve(source, importer, { skipSelf: true });
        if (resolved !== null) return resolved;
      } catch {}
      return engineWorkspaceImport(bareSource, packages, conditions);
    },
  };
}

export async function projectEngineWorkspace(projectRoot: string) {
  const binding = await readEngineBinding(projectRoot);
  if (!binding.ok) throw new Error(`${binding.error.code}: ${binding.error.hint}`);
  const localRoot = binding.value?.path;
  const packages =
    localRoot === undefined
      ? await engineWorkspacePackages()
      : await inspectedEnginePackages(localRoot);
  return {
    localRoot,
    packages,
    plugins: (): Plugin[] =>
      packages.size ? [engineWorkspaceResolver(projectRoot, localRoot, packages)] : [],
  };
}

export async function createEngineWorkspaceResolverForProject(
  projectRoot: string,
): Promise<Plugin | undefined> {
  return (await projectEngineWorkspace(projectRoot)).plugins()[0];
}

async function consumerEngineAliases(
  projectRoot: string,
): Promise<readonly { readonly find: string; readonly replacement: string }[]> {
  const root = resolve(projectRoot, 'node_modules', '.pnpm', 'node_modules', '@forgeax');
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('engine-'))
      .map((entry) => ({ find: `@forgeax/${entry.name}`, replacement: resolve(root, entry.name) }))
      .sort((a, b) => a.find.localeCompare(b.find));
  } catch {
    return [];
  }
}

export async function resolveConsumerEngineAliases(
  projectRoot: string,
  binding: DevKitHostBinding | undefined,
  workspace: Awaited<ReturnType<typeof projectEngineWorkspace>>,
) {
  const hostRoot = binding?.backend.context.get('devkitBackend')?.hostPackageRoot;
  if (hostRoot === undefined) return consumerEngineAliases(projectRoot);
  const hostManifest = JSON.parse(await readFile(resolve(hostRoot, 'package.json'), 'utf8'));
  if (hostManifest.dependencies?.['@forgeax/engine'] === undefined)
    return consumerEngineAliases(projectRoot);
  const presentationRequire = createRequire(resolve(hostRoot, 'package.json'));
  const sourcePackages =
    workspace.localRoot === undefined || workspace.localRoot === findEngineWorkspaceRoot()
      ? workspace.packages
      : await engineWorkspacePackages();
  const umbrella = sourcePackages.get('@forgeax/engine');
  const engineRoot =
    umbrella?.root ?? dirname(presentationRequire.resolve('@forgeax/engine/package.json'));
  const manifest =
    umbrella?.manifest ?? JSON.parse(await readFile(resolve(engineRoot, 'package.json'), 'utf8'));
  const engineRequire = createRequire(resolve(engineRoot, 'package.json'));
  const projectRequire = createRequire(resolve(projectRoot, 'package.json'));
  const projectEngineRequire =
    workspace.localRoot !== undefined
      ? undefined
      : createRequire(projectRequire.resolve('@forgeax/engine/package.json'));
  const aliases = [];
  for (const name of [
    '@forgeax/engine',
    ...Object.keys(manifest.dependencies ?? {}).filter((n) => n.startsWith('@forgeax/engine-')),
  ]) {
    const selected = await realpath(dirname(engineRequire.resolve(`${name}/package.json`)));
    const target =
      (workspace.localRoot === undefined ? undefined : workspace.packages.get(name)?.root) ??
      dirname(
        projectEngineRequire?.resolve(`${name}/package.json`) ??
          projectRequire.resolve(`${name}/package.json`),
      );
    const actual = await realpath(target);
    if (
      actual !== selected &&
      (await enginePackageRuntimeIdentity(actual)) !==
        (await enginePackageRuntimeIdentity(selected))
    )
      throw new HostAssemblyError(
        'host-assembly-invalid',
        'the project and View Host to use the same Engine build',
        "Start View from the project's own Engine installation, or explicitly bind the project to this source Engine for source development.",
        {
          reason: `frontend Engine source conflict for ${name}: host=${selected}; project=${actual}. Select the same Engine build before opening this target.`,
        },
      );
    const fromSource = sourcePackages.get(name);
    const selectedPackage =
      fromSource?.root === selected
        ? fromSource
        : {
            root: selected,
            manifest: JSON.parse(await readFile(resolve(selected, 'package.json'), 'utf8')),
          };
    aliases.push({
      find: name,
      replacement: name,
      customResolver: (id: string) =>
        id === name || id.startsWith(`${name}/`)
          ? (enginePackageImport(selectedPackage, id.slice(name.length + 1)) ?? null)
          : null,
    });
  }
  return aliases.sort((a, b) => b.find.length - a.find.length);
}

export function engineDedupe(aliases: readonly { readonly find: string }[]): string[] {
  return aliases.length ? aliases.map((alias) => alias.find) : ['@forgeax/engine'];
}
