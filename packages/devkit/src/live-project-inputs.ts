import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { createReadStream, createWriteStream } from 'node:fs';
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parse as parseYaml } from 'yaml';
import { isFilesystemPathWithin } from './filesystem-path.js';

// Disposable outputs and installed dependencies are not author inputs.
const excluded = new Set([
  '.git',
  '.forgeax',
  '.forgeax-debug',
  '.forgeax-harness',
  '.worktrees',
  '.cache',
  '.tmp',
  'node_modules',
  'dist',
  'artifacts',
  'coverage',
  'shots',
  'screenshots',
  '.DS_Store',
]);

const excludedPrefixPattern = /^\.(?:shots|screenshots)(?:$|[-_.])/i;

/** True for disposable output/cache directories that must never trigger live reloads. */
export function isExcludedInputDirectoryName(name: string): boolean {
  return excluded.has(name) || excludedPrefixPattern.test(name);
}

// Natural-language evidence is intentionally outside the producer input
// closure.  A README or a report can change while the authored program and
// assets remain byte-for-byte the same; rebuilding the live runtime for that
// edit makes the incremental path both expensive and misleading.  Keep
// executable/configuration/asset extensions in the closure so unknown
// dependencies remain conservative. Directory names do not determine file
// semantics: docs/evidence/reports may contain imported helpers that must
// invalidate the live project when they change.
const documentationExtensions = new Set(['.md', '.mdx', '.txt']);

// Binary author outputs are identity inputs but cannot contain a useful
// source dependency reference. Avoid decoding them on every polling pass.
const binaryExtensions = new Set([
  '.basis',
  '.bin',
  '.bmp',
  '.dds',
  '.exr',
  '.gif',
  '.glb',
  '.gz',
  '.hdr',
  '.ico',
  '.jpeg',
  '.jpg',
  '.ktx',
  '.ktx2',
  '.mp3',
  '.ogg',
  '.pdf',
  '.png',
  '.rhitape',
  '.tar',
  '.tgz',
  '.wav',
  '.webp',
  '.wasm',
  '.zip',
]);

function isAuthorFile(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot < 0 || !documentationExtensions.has(name.slice(dot).toLowerCase());
}

function isReferenceSource(name: string): boolean {
  const dot = name.lastIndexOf('.');
  return dot < 0 || !binaryExtensions.has(name.slice(dot).toLowerCase());
}

function isTestSource(path: string): boolean {
  const normalized = path.replace(/\\/g, '/');
  return (
    normalized.includes('/__tests__/') || /(?:^|\/)[^/]+\.(?:test|spec)\.[^/]+$/.test(normalized)
  );
}

/**
 * With an accepted compiler scope, a test source (never a Pack: the scanner
 * skips `__tests__` and only admits *.pack.* / *.meta.json) is a runtime input
 * only when that compiler read it, which puts it in `inputPaths`. A runtime
 * edit that starts importing a test file changes the hash itself, and the next
 * scope then lists it. Without a scope every file stays an input.
 */
function testSourceOutsideScope(inputPaths: readonly string[] | undefined) {
  if (inputPaths === undefined) return () => false;
  const scope = new Set(inputPaths.map((path) => resolve(path)));
  return (key: string, path: string, canonicalPath: string) =>
    isTestSource(key) && !scope.has(resolve(path)) && !scope.has(canonicalPath);
}

type InputIdentity = Pick<BigIntStats, 'dev' | 'ino' | 'size' | 'mtimeNs' | 'ctimeNs' | 'mode'>;

interface CachedReferenceScan {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly dynamic: boolean;
  readonly references: readonly DocumentationReference[];
}

const REFERENCE_SCAN_CACHE_MAX = 4096;
const referenceScanCache = new Map<string, CachedReferenceScan>();

function sameReferenceStat(cached: CachedReferenceScan, metadata: InputIdentity): boolean {
  return (
    cached.dev === metadata.dev &&
    cached.ino === metadata.ino &&
    cached.size === metadata.size &&
    cached.mtimeNs === metadata.mtimeNs &&
    cached.ctimeNs === metadata.ctimeNs
  );
}

function storeReferenceScan(
  path: string,
  metadata: InputIdentity,
  dynamic: boolean,
  references: readonly DocumentationReference[],
): void {
  if (referenceScanCache.size >= REFERENCE_SCAN_CACHE_MAX && !referenceScanCache.has(path)) {
    const oldest = referenceScanCache.keys().next().value;
    if (oldest !== undefined) referenceScanCache.delete(oldest);
  }
  referenceScanCache.set(path, {
    dev: metadata.dev,
    ino: metadata.ino,
    size: metadata.size,
    mtimeNs: metadata.mtimeNs,
    ctimeNs: metadata.ctimeNs,
    dynamic,
    references,
  });
}

function hashFile(hash: ReturnType<typeof createHash>, key: string, metadata: InputIdentity): void {
  hash.update(
    JSON.stringify([
      key,
      metadata.dev.toString(),
      metadata.ino.toString(),
      metadata.size.toString(),
      metadata.mtimeNs.toString(),
      metadata.ctimeNs.toString(),
      metadata.mode.toString(),
    ]),
  );
}

type DocumentationReference = {
  readonly path: string;
  /** The base is explicit for modules; unknown bases conservatively include all docs. */
  readonly base: 'source' | 'project' | 'unknown';
};

function documentationReferences(source: string): readonly DocumentationReference[] {
  const references = new Map<string, DocumentationReference>();
  const patterns: readonly {
    readonly pattern: RegExp;
    readonly base: DocumentationReference['base'];
  }[] = [
    {
      pattern: /\b(?:import|export)\b[^'"`\r\n]*?\bfrom\b\s*['"`]([^'"`\r\n]+)['"`]/g,
      base: 'source',
    },
    { pattern: /\bimport\s*['"`]([^'"`\r\n]+)['"`]/g, base: 'source' },
    { pattern: /\bimport\s*\(\s*['"`]([^'"`\r\n]+)['"`]\s*\)/g, base: 'source' },
    {
      // fetch() is resolved against document.baseURI. The generated host's
      // document root is the project root, so this is not source-relative.
      pattern: /\bfetch\s*\(\s*['"`]([^'"`\r\n]+)['"`]/g,
      base: 'project',
    },
    {
      // readFile() is resolved against the process cwd, which an external
      // live project cannot prove from the authored module. Include all docs
      // for relative and absolute calls rather than silently missing one.
      pattern: /\b(?:[A-Za-z_$][\w$]*\.)?readFile(?:Sync)?\s*\(\s*['"`]([^'"`\r\n]+)['"`]/g,
      base: 'unknown',
    },
    {
      pattern: /\b(?:require)\s*\(\s*['"`]([^'"`\r\n]+)['"`]/g,
      base: 'source',
    },
  ];
  const admit = (reference: string | undefined, base: DocumentationReference['base']) => {
    if (reference === undefined) return;
    const query = reference.search(/[?#]/);
    const path = query < 0 ? reference : reference.slice(0, query);
    const extension = path.slice(path.lastIndexOf('.')).toLowerCase();
    if (documentationExtensions.has(extension)) references.set(`${base}:${path}`, { path, base });
  };
  for (const { pattern, base } of patterns) {
    for (const match of source.matchAll(pattern)) admit(match[1], base);
  }
  // new URL() is source-relative only with the explicit module base. Any
  // other base (or no base) remains conservative without parsing the module.
  const urlPattern = /\bnew\s+URL\s*\(\s*['"`]([^'"`\r\n]+)['"`]\s*(?:,\s*([^)]*))?\)/g;
  for (const match of source.matchAll(urlPattern))
    admit(match[1], match[2]?.trim() === 'import.meta.url' ? 'source' : 'unknown');
  return [...references.values()];
}

function resolveDocumentationReference(
  projectRoot: string,
  sourcePath: string,
  reference: string,
  base: DocumentationReference['base'],
): string | undefined {
  // A leading slash is a project URL path, rather than the host OS root.
  // Remote and protocol-relative URLs are outside the local input closure.
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(reference)) return undefined;
  const candidate = reference.startsWith('/')
    ? resolve(projectRoot, `.${reference}`)
    : base === 'project'
      ? resolve(projectRoot, reference)
      : resolve(sourcePath, '..', reference);
  return isFilesystemPathWithin(projectRoot, candidate) ? candidate : undefined;
}

function hasDynamicDocumentationDependency(source: string): boolean {
  // These APIs commonly receive a path held in a variable. Without a
  // parser, an unknown first argument is the safe boundary: include every
  // documentation candidate so a changed runtime input cannot stay stale.
  // A module-relative URL is already parsed by documentationReferences below;
  // do not classify the enclosing readFile(new URL(...)) call as unknown and
  // widen the closure to every document in the project.
  const staticModuleUrlCall =
    /\b(?:[A-Za-z_$][\w$]*\.)?readFile(?:Sync)?\s*\(\s*new\s+URL\s*\(\s*['"`][^'"`]*['"`]\s*,\s*import\.meta\.url\s*\)/g;
  const dynamicSource = source.replace(staticModuleUrlCall, '');
  const dynamicCall =
    /(?<![.$\w])(?:import|require|fetch|readFile(?:Sync)?|URL)\s*\(\s*(?!['"`])(?=[^)\s])[\s\S]/;
  const dynamicTemplate =
    /\b(?:import|require|fetch|(?:[A-Za-z_$][\w$]*\.)?readFile(?:Sync)?|URL)\s*\(\s*`(?:\\.|[^`\\])*\$\{/s;
  const dynamicUrl = /\bnew\s+URL\s*\(\s*(?!['"`])(?=[^)\s])[\s\S]/;
  // Keep the scan parser-free and conservative for aliased fs readers. The
  // alias may receive a path through a variable, so all documentation files
  // remain candidates when either import or destructuring is present.
  const aliasedReaderImport =
    /\bimport\s*\{[\s\S]*?\b(?:readFile|readFileSync)\s+as\s+[A-Za-z_$][\w$]*[\s\S]*?\}\s*from\s*['"`][^'"`]+['"`]/;
  const aliasedReaderDestructure =
    /\b(?:const|let|var)\s*\{[\s\S]*?\b(?:readFile|readFileSync)\s*:\s*[A-Za-z_$][\w$]*[\s\S]*?\}\s*=/;
  const namespaceReader = /\b(?:[A-Za-z_$][\w$]*\.)+(?:readFile|readFileSync)\b/;
  return (
    /\bimport\.meta\.glob(?:Eager)?\s*\(/.test(dynamicSource) ||
    dynamicCall.test(dynamicSource) ||
    dynamicTemplate.test(dynamicSource) ||
    dynamicUrl.test(dynamicSource) ||
    aliasedReaderImport.test(source) ||
    aliasedReaderDestructure.test(source) ||
    namespaceReader.test(source)
  );
}

type AuthorFileRecord = {
  readonly path: string;
  readonly metadata: InputIdentity;
};

type DocumentationFileRecord = {
  readonly path: string;
  readonly key: string;
  readonly metadata: InputIdentity;
};

async function hashScopedInputs(
  projectRoot: string,
  scopedInputs: readonly string[],
  hash: ReturnType<typeof createHash>,
  walkDirectory: (path: string, relative: string, ancestors: ReadonlySet<string>) => Promise<void>,
  authorFiles: readonly AuthorFileRecord[],
): Promise<string> {
  const assets = join(projectRoot, 'assets');
  let assetsExist = true;
  try {
    await stat(assets);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') throw cause;
    assetsExist = false;
  }
  if (assetsExist) await walkDirectory(assets, '/assets', new Set());
  const admitted = new Set(authorFiles.map((entry) => resolve(entry.path)));
  for (let start = 0; start < scopedInputs.length; start += 32) {
    const rows = await Promise.all(
      scopedInputs.slice(start, start + 32).map(async (path) => {
        path = resolve(path);
        if (admitted.has(path)) return;
        try {
          return { path, metadata: await stat(path, { bigint: true }) };
        } catch (cause) {
          if (
            (cause as NodeJS.ErrnoException).code !== 'ENOENT' &&
            (cause as NodeJS.ErrnoException).code !== 'ENOTDIR'
          )
            throw cause;
          return { path, metadata: undefined };
        }
      }),
    );
    for (const row of rows) {
      if (!row) continue;
      const key = relative(projectRoot, row.path);
      if (row.metadata === undefined) hash.update(JSON.stringify([key, 'absent']));
      else hashFile(hash, key, row.metadata);
    }
  }
  return hash.digest('hex');
}

async function hashReferencedDocumentation(
  projectRoot: string,
  authorFiles: readonly AuthorFileRecord[],
  documentationFiles: readonly DocumentationFileRecord[],
  hash: ReturnType<typeof createHash>,
): Promise<void> {
  const referenced = new Set<string>();
  let includeAllDocumentation = false;
  const referenceFiles = authorFiles.filter(
    (entry) => isReferenceSource(entry.path) && !isTestSource(entry.path),
  );
  scanReferences: for (let offset = 0; offset < referenceFiles.length; offset += 32) {
    const rows = await Promise.all(
      referenceFiles.slice(offset, offset + 32).map(async ({ path, metadata }) => {
        const cached = referenceScanCache.get(path);
        if (cached !== undefined && sameReferenceStat(cached, metadata)) {
          return { path, dynamic: cached.dynamic, references: cached.references };
        }
        try {
          const source = await readFile(path, 'utf8');
          const dynamic = hasDynamicDocumentationDependency(source);
          const references = dynamic ? [] : documentationReferences(source);
          storeReferenceScan(path, metadata, dynamic, references);
          return { path, dynamic, references };
        } catch (cause) {
          referenceScanCache.delete(path);
          throw new Error(
            `Cannot read live project input ${path}: ${cause instanceof Error ? cause.message : String(cause)}`,
            { cause },
          );
        }
      }),
    );
    for (const { path: sourcePath, dynamic, references } of rows) {
      if (dynamic) {
        includeAllDocumentation = true;
        break scanReferences;
      }
      for (const { path, base } of references) {
        if (path.includes('*') || base === 'unknown') {
          includeAllDocumentation = true;
          break scanReferences;
        }
        const resolved = resolveDocumentationReference(projectRoot, sourcePath, path, base);
        if (resolved !== undefined) referenced.add(resolved);
      }
    }
  }
  const sortedDocs = [...documentationFiles].sort((left, right) =>
    left.key.localeCompare(right.key),
  );
  for (const file of sortedDocs) {
    if (includeAllDocumentation || referenced.has(resolve(file.path)))
      hashFile(hash, file.key, file.metadata);
  }
}

/** Local-filesystem change evidence, not a content digest or an atomic snapshot.
 * Read metadata only. ctime also detects same-size writes with restored mtime.
 * Follow author symlinks, fail closed on unreadable/missing/cyclic inputs.
 */
export async function readLiveProjectInputs(
  root: string,
  inputPaths?: readonly string[],
  ignoredPaths?: ReadonlySet<string>,
): Promise<string> {
  const projectRoot = resolve(root);
  const resolvedIgnored =
    ignoredPaths && ignoredPaths.size > 0
      ? [...ignoredPaths].map((entry) => resolve(entry))
      : undefined;
  const isIgnoredPath = (candidate: string): boolean => {
    if (resolvedIgnored === undefined) return false;
    const normalized = resolve(candidate);
    return resolvedIgnored.some((ignored) => isFilesystemPathWithin(ignored, normalized));
  };
  const hash = createHash('sha256');
  const scopedInputs = inputPaths?.includes(projectRoot) ? undefined : inputPaths;
  const authorFiles: AuthorFileRecord[] = [];
  const documentationFiles: DocumentationFileRecord[] = [];
  const outsideScope = testSourceOutsideScope(scopedInputs);
  async function directory(
    path: string,
    relative: string,
    ancestors: ReadonlySet<string>,
  ): Promise<void> {
    if (isIgnoredPath(path)) return;
    const canonical = await realpath(path);
    if (ancestors.has(canonical)) throw new Error(`Cyclic project input directory: ${path}`);
    const next = new Set([...ancestors, canonical]);
    const names = (await readdir(path))
      .filter((name) => !isExcludedInputDirectoryName(name))
      .sort();
    // Bound filesystem concurrency without retaining a second per-file inventory.
    for (let offset = 0; offset < names.length; offset += 32) {
      const rows = await Promise.all(
        names.slice(offset, offset + 32).map(async (name) => ({
          name,
          metadata: await stat(join(path, name), { bigint: true }),
        })),
      );
      for (const { name, metadata } of rows) {
        const key = `${relative}/${name}`;
        const filePath = join(path, name);
        if (isIgnoredPath(filePath)) continue;
        if (metadata.isDirectory()) {
          await directory(filePath, key, next);
        } else if (metadata.isFile()) {
          if (outsideScope(key, filePath, join(canonical, name))) continue;
          const { dev, ino, size, mtimeNs, ctimeNs, mode } = metadata;
          const identity: InputIdentity = { dev, ino, size, mtimeNs, ctimeNs, mode };
          if (isAuthorFile(name)) {
            authorFiles.push({ path: filePath, metadata: identity });
            hashFile(hash, key, identity);
          } else if (scopedInputs === undefined) {
            documentationFiles.push({
              path: filePath,
              key,
              metadata: identity,
            });
          }
        } else {
          throw new Error(`Unsupported project input: ${filePath}`);
        }
      }
    }
  }
  if (scopedInputs !== undefined) {
    return hashScopedInputs(projectRoot, scopedInputs, hash, directory, authorFiles);
  }
  // Before the project compiler publishes its scope, retain conservative
  // startup observation. Accepted sessions use its actual observed paths.
  await directory(projectRoot, '', new Set());
  await hashReferencedDocumentation(projectRoot, authorFiles, documentationFiles, hash);
  return hash.digest('hex');
}

const LOGGED_INPUT_CHANGES = 16;

function loggedPaths(root: string, paths: readonly string[]): readonly string[] {
  return paths.slice(0, LOGGED_INPUT_CHANGES).map((path) => relative(root, path) || '.');
}

/**
 * dev.log form of a project ready line. The full input list stays in the
 * daemon; the log keeps its size and the paths changed since the previous
 * generation.
 */
export function liveProjectReadyLogLine(
  root: string,
  ready: { readonly inputPaths?: readonly string[] } & Record<string, unknown>,
  previous: readonly string[] | undefined,
): string {
  const { inputPaths, ...line } = ready;
  if (inputPaths === undefined) return JSON.stringify(ready);
  const before = new Set(previous ?? []);
  const after = new Set(inputPaths);
  const added = previous === undefined ? [] : inputPaths.filter((path) => !before.has(path));
  const removed = (previous ?? []).filter((path) => !after.has(path));
  return JSON.stringify({
    ...line,
    inputPathCount: inputPaths.length,
    ...(added.length === 0 ? {} : { addedInputPaths: loggedPaths(root, added) }),
    ...(removed.length === 0 ? {} : { removedInputPaths: loggedPaths(root, removed) }),
    ...(Math.max(added.length, removed.length) > LOGGED_INPUT_CHANGES
      ? { inputChangeCount: added.length + removed.length }
      : {}),
  });
}

const FAST_SNAPSHOT_OMITTED = new Set([
  '.git',
  '.agents',
  '.claude',
  '.codex',
  '.forgeax',
  '.forgeax-debug',
  '.forgeax-harness',
  '.worktrees',
  'node_modules',
  'artifacts',
  'coverage',
]);

const FAST_SNAPSHOT_ATTEMPTS = 3;
const FAST_SNAPSHOT_IO_CONCURRENCY = 32;

class FastSnapshotChangedError extends Error {}

interface FastSnapshotFileEntry {
  readonly source: string;
  readonly target: string;
  readonly stamp: string;
  readonly mode: number;
  readonly size: number;
}

function fastFileStamp(info: BigIntStats): {
  readonly stamp: string;
  readonly mode: number;
  readonly size: number;
} {
  return {
    stamp: [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs, info.mode].join(':'),
    mode: Number(info.mode),
    size: Number(info.size),
  };
}

function isMutableLocalSpecifier(specifier: unknown): boolean {
  if (typeof specifier !== 'string') return true;
  if (specifier.startsWith('workspace:') || specifier.startsWith('link:')) return true;
  if (specifier.startsWith('file:')) return !/\.(?:tgz|tar\.gz)$/i.test(specifier);
  return false;
}

function hasMutableManifestDependency(manifest: Record<string, unknown>): boolean {
  const sections = [
    manifest.dependencies,
    manifest.devDependencies,
    manifest.optionalDependencies,
    manifest.peerDependencies,
  ];
  for (const section of sections) {
    if (section === undefined || section === null) continue;
    if (typeof section !== 'object' || Array.isArray(section)) return true;
    for (const specifier of Object.values(section as Record<string, unknown>)) {
      if (isMutableLocalSpecifier(specifier)) return true;
    }
  }
  return false;
}

async function hasMutableWorkspaceOverride(projectRoot: string): Promise<boolean> {
  let dir = projectRoot;
  for (;;) {
    const candidate = join(dir, 'pnpm-workspace.yaml');
    try {
      const raw = await readFile(candidate, 'utf8');
      const parsed = parseYaml(raw) as { readonly overrides?: unknown } | null;
      const overrides = parsed?.overrides;
      if (overrides !== null && overrides !== undefined && typeof overrides === 'object') {
        for (const value of Object.values(overrides as Record<string, unknown>)) {
          if (isMutableLocalSpecifier(value)) return true;
        }
      }
      return false;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') return true;
    }
    const parent = dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

async function pathExistsAsFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function collectLockReceipts(projectRoot: string): Promise<readonly string[] | undefined> {
  const candidates = [
    'pnpm-lock.yaml',
    'node_modules/.modules.yaml',
    'node_modules/.pnpm/lock.yaml',
    'pnpm-workspace.yaml',
    'package-lock.json',
    'bun.lock',
  ];
  const present: string[] = [];
  for (const rel of candidates) {
    if (await pathExistsAsFile(join(projectRoot, rel))) present.push(rel);
  }
  const hasPnpmStore =
    present.includes('pnpm-lock.yaml') && present.includes('node_modules/.modules.yaml');
  const hasOtherLock = present.includes('package-lock.json') || present.includes('bun.lock');
  return hasPnpmStore || hasOtherLock ? present : undefined;
}

async function directDepsStayInsideNodeModules(
  projectRoot: string,
  realNodeModules: string,
  manifest: Record<string, unknown>,
): Promise<readonly string[] | undefined> {
  const names = new Set<string>();
  for (const section of [manifest.dependencies, manifest.devDependencies]) {
    if (section === null || section === undefined || typeof section !== 'object') continue;
    for (const key of Object.keys(section as Record<string, unknown>)) names.add(key);
  }
  const resolvedPairs: string[] = [];
  for (const name of [...names].sort()) {
    const depPath = join(projectRoot, 'node_modules', name);
    try {
      const target = await realpath(depPath);
      if (!isFilesystemPathWithin(realNodeModules, target)) return undefined;
      resolvedPairs.push(`${name}=>${relative(realNodeModules, target).replaceAll('\\', '/')}`);
    } catch {
      return undefined;
    }
  }
  return resolvedPairs;
}

async function checkFastSnapshotEligibility(projectRoot: string): Promise<
  | {
      readonly realNodeModules: string;
      readonly lockReceipts: readonly string[];
      readonly depTargets: readonly string[];
    }
  | undefined
> {
  if (await pathExistsAsFile(join(projectRoot, '.forgeax', 'engine-binding.json'))) {
    return undefined;
  }
  let manifest: Record<string, unknown>;
  try {
    const parsed = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf8')) as unknown;
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    manifest = parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (hasMutableManifestDependency(manifest)) return undefined;
  if (await hasMutableWorkspaceOverride(projectRoot)) return undefined;
  let realNodeModules: string;
  try {
    const nmInfo = await stat(join(projectRoot, 'node_modules'));
    if (!nmInfo.isDirectory()) return undefined;
    realNodeModules = await realpath(join(projectRoot, 'node_modules'));
  } catch {
    return undefined;
  }
  const lockReceipts = await collectLockReceipts(projectRoot);
  if (lockReceipts === undefined) return undefined;
  const depTargets = await directDepsStayInsideNodeModules(projectRoot, realNodeModules, manifest);
  if (depTargets === undefined) return undefined;
  return { realNodeModules, lockReceipts, depTargets };
}

async function walkProjectAuthoredFiles(
  source: string,
  target: string,
  files: FastSnapshotFileEntry[],
  ancestors: ReadonlySet<string>,
  signal?: AbortSignal,
  alreadyCanonical = false,
): Promise<void> {
  signal?.throwIfAborted();
  if (source.endsWith('.tsbuildinfo')) return;
  const canonical = alreadyCanonical ? source : await realpath(source);
  const info = await stat(canonical, { bigint: true });
  if (info.isFile()) {
    files.push({ source: canonical, target, ...fastFileStamp(info) });
    return;
  }
  if (!info.isDirectory() || ancestors.has(canonical)) {
    throw new Error(`Unsupported or cyclic input: ${source}`);
  }
  const nextAncestors = new Set([...ancestors, canonical]);
  const entries = (await readdir(canonical, { withFileTypes: true })).filter(
    (entry) => !FAST_SNAPSHOT_OMITTED.has(entry.name),
  );
  await Promise.all(
    entries.map((entry) =>
      walkProjectAuthoredFiles(
        join(canonical, entry.name),
        join(target, entry.name),
        files,
        nextAncestors,
        signal,
        !entry.isSymbolicLink(),
      ),
    ),
  );
}

async function copyFastSnapshotFiles(
  directory: string,
  files: readonly FastSnapshotFileEntry[],
  digest: ReturnType<typeof createHash>,
  signal?: AbortSignal,
): Promise<void> {
  const createdDirs = new Map<string, Promise<void>>();
  const ensureDir = (dir: string): Promise<void> => {
    let pending = createdDirs.get(dir);
    if (pending === undefined) {
      pending = mkdir(dir, { recursive: true }).then(() => undefined);
      createdDirs.set(dir, pending);
    }
    return pending;
  };
  for (let start = 0; start < files.length; start += FAST_SNAPSHOT_IO_CONCURRENCY) {
    signal?.throwIfAborted();
    const batch = files.slice(start, start + FAST_SNAPSHOT_IO_CONCURRENCY);
    const batchBytes = await Promise.all(
      batch.map(async (file): Promise<Buffer | undefined> => {
        signal?.throwIfAborted();
        const target = join(directory, file.target);
        await ensureDir(dirname(target));
        let smallBytes: Buffer | undefined;
        if (file.size <= 64 * 1024) {
          smallBytes = await readFile(file.source, { signal });
          await writeFile(target, smallBytes, { signal });
        } else {
          await pipeline(createReadStream(file.source), createWriteStream(target), { signal });
        }
        if (fastFileStamp(await stat(file.source, { bigint: true })).stamp !== file.stamp) {
          throw new FastSnapshotChangedError(`Input changed while snapshotting: ${file.source}`);
        }
        await chmod(target, file.mode & 0o111 ? 0o555 : 0o444);
        return smallBytes;
      }),
    );
    for (let idx = 0; idx < batch.length; idx++) {
      const file = batch[idx];
      if (file === undefined) continue;
      digest.update(JSON.stringify([file.target, file.mode & 0o111, file.size]));
      const smallBytes = batchBytes[idx];
      if (smallBytes !== undefined) {
        digest.update(smallBytes);
      } else {
        const target = join(directory, file.target);
        for await (const chunk of createReadStream(target)) digest.update(chunk);
      }
    }
  }
}

async function hashAndStampReceipts(
  projectRoot: string,
  lockReceipts: readonly string[],
  depTargets: readonly string[],
  digest: ReturnType<typeof createHash>,
  signal?: AbortSignal,
): Promise<readonly string[]> {
  const stamps: string[] = [];
  for (const rel of lockReceipts) {
    signal?.throwIfAborted();
    const full = join(projectRoot, rel);
    const [info, bytes] = await Promise.all([
      stat(full, { bigint: true }),
      readFile(full, { signal }),
    ]);
    stamps.push(`${rel}:${fastFileStamp(info).stamp}`);
    digest.update(JSON.stringify(['receipt', rel, bytes.byteLength]));
    digest.update(bytes);
  }
  digest.update(JSON.stringify(['deps', depTargets]));
  return stamps;
}

function sameFastFileList(
  before: readonly FastSnapshotFileEntry[],
  after: readonly FastSnapshotFileEntry[],
): boolean {
  if (before.length !== after.length) return false;
  for (let i = 0; i < before.length; i++) {
    const left = before[i];
    const right = after[i];
    if (
      left === undefined ||
      right === undefined ||
      left.source !== right.source ||
      left.target !== right.target ||
      left.stamp !== right.stamp
    ) {
      return false;
    }
  }
  return true;
}

function compareFastEntryTarget(left: FastSnapshotFileEntry, right: FastSnapshotFileEntry): number {
  return left.target < right.target ? -1 : left.target > right.target ? 1 : 0;
}

async function createFastImmutableRunSnapshotAttempt(
  projectRoot: string,
  directory: string,
  eligibility: NonNullable<Awaited<ReturnType<typeof checkFastSnapshotEligibility>>>,
  signal?: AbortSignal,
): Promise<{
  readonly root: string;
  readonly version: string;
  readonly dispose: () => Promise<void>;
}> {
  const dispose = () => rm(directory, { recursive: true, force: true });
  try {
    const files: FastSnapshotFileEntry[] = [];
    await walkProjectAuthoredFiles(projectRoot, 'project', files, new Set(), signal);
    files.sort(compareFastEntryTarget);
    const digest = createHash('sha256');
    digest.update('fast-immutable-run-snapshot:v1\0');
    await copyFastSnapshotFiles(directory, files, digest, signal);
    const receiptStampsBefore = await hashAndStampReceipts(
      projectRoot,
      eligibility.lockReceipts,
      eligibility.depTargets,
      digest,
      signal,
    );
    await mkdir(join(directory, 'project'), { recursive: true });
    await symlink(
      eligibility.realNodeModules,
      join(directory, 'project', 'node_modules'),
      'junction',
    );

    const filesAfter: FastSnapshotFileEntry[] = [];
    await walkProjectAuthoredFiles(projectRoot, 'project', filesAfter, new Set(), signal);
    filesAfter.sort(compareFastEntryTarget);
    if (!sameFastFileList(files, filesAfter)) {
      throw new FastSnapshotChangedError('Project authored inputs changed while snapshotting.');
    }
    for (let i = 0; i < eligibility.lockReceipts.length; i++) {
      const rel = eligibility.lockReceipts[i] as string;
      const afterStamp = `${rel}:${fastFileStamp(await stat(join(projectRoot, rel), { bigint: true })).stamp}`;
      if (afterStamp !== receiptStampsBefore[i]) {
        throw new FastSnapshotChangedError(`Lock receipt changed while snapshotting: ${rel}`);
      }
    }
    signal?.throwIfAborted();
    return {
      root: join(directory, 'project'),
      version: `sha256:${digest.digest('hex')}`,
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

/**
 * Fast fail-closed snapshot for projects whose installed `node_modules` contains
 * only immutable registry/archive packages verified by lock receipts. Copies and
 * hashes authored project inputs read-only while symlinking `node_modules` to
 * avoid copying tens of thousands of immutable dependency files. Returns
 * `undefined` when mutable local bindings/links exist so the caller falls back
 * to the full dependency-copy snapshot.
 */
export async function createFastImmutableRunSnapshot(
  projectRootInput: string,
  directory: string,
  signal?: AbortSignal,
): Promise<
  | {
      readonly root: string;
      readonly version: string;
      readonly dispose: () => Promise<void>;
    }
  | undefined
> {
  signal?.throwIfAborted();
  const projectRoot = resolve(projectRootInput);
  if (isFilesystemPathWithin(projectRoot, directory)) {
    return undefined;
  }
  const eligibility = await checkFastSnapshotEligibility(projectRoot);
  if (eligibility === undefined) return undefined;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await createFastImmutableRunSnapshotAttempt(
        projectRoot,
        directory,
        eligibility,
        signal,
      );
    } catch (error) {
      if (!(error instanceof FastSnapshotChangedError) || attempt >= FAST_SNAPSHOT_ATTEMPTS) {
        throw error;
      }
      signal?.throwIfAborted();
      await new Promise((done) => setTimeout(done, attempt * 50));
    }
  }
}
