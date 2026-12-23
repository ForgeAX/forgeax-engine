import type { BigIntStats, Dirent } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, relative, resolve } from 'node:path';
import type { AuthoredRuntimePack } from '@forgeax/engine-app';
import type { ScanInventory } from '@forgeax/engine-pack/scanner';
import { createScriptablePackSourceSnapshot } from '@forgeax/engine-pack/source-node';
import { sha256 } from '@forgeax/engine-types';
import type { PluginPack } from '@forgeax/engine-vite-plugin-pack';
import { failureSummary } from '../failure-summary.js';
import { isFilesystemPathWithin } from '../filesystem-path.js';
import type { LiveProjectRefreshResult } from '../host-binding.js';
import { isSourceRevisionConflictError } from '../live-dev-guards.js';
import { isExcludedInputDirectoryName } from '../live-project-inputs.js';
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

interface CachedFileDigest {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly digest: string;
}

function sameFileStat(cached: CachedFileDigest, metadata: BigIntStats): boolean {
  return (
    cached.dev === metadata.dev &&
    cached.ino === metadata.ino &&
    cached.size === metadata.size &&
    cached.mtimeNs === metadata.mtimeNs &&
    cached.ctimeNs === metadata.ctimeNs
  );
}

async function fileSha256(
  path: string,
  cache?: Map<string, CachedFileDigest>,
): Promise<string | undefined> {
  try {
    const metadata = await stat(path, { bigint: true });
    if (!metadata.isFile()) {
      cache?.delete(path);
      return undefined;
    }
    const cached = cache?.get(path);
    if (cached !== undefined && sameFileStat(cached, metadata)) return cached.digest;
    const digest = `sha256:${sha256(await readFile(path))}`;
    cache?.set(path, {
      dev: metadata.dev,
      ino: metadata.ino,
      size: metadata.size,
      mtimeNs: metadata.mtimeNs,
      ctimeNs: metadata.ctimeNs,
      digest,
    });
    return digest;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') {
      cache?.delete(path);
      return undefined;
    }
    throw cause;
  }
}

async function digestFiles(
  paths: readonly string[],
  cache?: Map<string, CachedFileDigest>,
): Promise<Map<string, string | undefined>> {
  const result = new Map<string, string | undefined>();
  for (let offset = 0; offset < paths.length; offset += 32) {
    const rows = await Promise.all(
      paths
        .slice(offset, offset + 32)
        .map(async (path) => [path, await fileSha256(path, cache)] as const),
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
      if (
        IGNORED_SCAN_DIRS.has(entry.name) ||
        isExcludedInputDirectoryName(entry.name) ||
        entry.name === '.DS_Store'
      )
        continue;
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

interface PackDiagnosticLike {
  readonly code?: unknown;
  readonly message?: unknown;
  readonly hint?: unknown;
  readonly expected?: unknown;
  readonly actual?: unknown;
  readonly sourcePath?: unknown;
  readonly file?: unknown;
  readonly line?: unknown;
  readonly column?: unknown;
  readonly reason?: unknown;
  readonly detail?: unknown;
  readonly cause?: unknown;
  readonly subDiagnostics?: unknown;
  readonly diagnostics?: unknown;
}

const GENERIC_WRAPPER_CODES = new Set([
  'catalog-rebuild-failed',
  'scan-failed',
  'produce-failed',
  'catalog-scan-failed',
]);

const CONCRETE_ERROR_MESSAGE_PATTERN =
  /(?:transpile|syntaxerror|unexpected\s+token|expected\s+['"`a-z;:,)]|\.[cm]?[jt]sx?:\d+|\.wgsl:\d+|line\s+\d+)/i;
const CONCRETE_FILE_PATH_PATTERN = /(?:\.pack\.ts|\.pack\.json|\.wgsl|\.[cm]?[jt]sx?\b)/i;

function nestedDiagnosticChildren(node: PackDiagnosticLike): readonly unknown[] {
  const children: unknown[] = [];
  if (Array.isArray(node.subDiagnostics)) children.push(...node.subDiagnostics);
  if (Array.isArray(node.diagnostics)) children.push(...node.diagnostics);
  if (node.detail !== null && typeof node.detail === 'object') {
    const detail = node.detail as Record<string, unknown>;
    if (Array.isArray(detail.subDiagnostics)) children.push(...detail.subDiagnostics);
    if (Array.isArray(detail.diagnostics)) children.push(...detail.diagnostics);
    if (detail.cause !== undefined) children.push(detail.cause);
    if (detail.error !== undefined) children.push(detail.error);
  }
  if (node.cause !== undefined) children.push(node.cause);
  return children;
}

function diagnosticConcreteText(node: PackDiagnosticLike): string | undefined {
  const detail =
    node.detail !== null && typeof node.detail === 'object'
      ? (node.detail as Record<string, unknown>)
      : undefined;
  const parts: string[] = [];
  const push = (val: unknown): void => {
    if (typeof val === 'string' && val.trim().length > 0 && !parts.includes(val.trim())) {
      parts.push(val.trim());
    }
  };
  push(node.message);
  push(detail?.message);
  push(detail?.reason);
  push(node.reason);
  push(node.actual);
  if (typeof node.hint === 'string' && !node.hint.startsWith('inspect catalog diagnostics')) {
    push(node.hint);
  }
  const sourcePath =
    typeof node.sourcePath === 'string'
      ? node.sourcePath
      : typeof detail?.sourcePath === 'string'
        ? detail.sourcePath
        : typeof node.file === 'string'
          ? node.file
          : typeof detail?.file === 'string'
            ? detail.file
            : undefined;
  const line =
    typeof node.line === 'number'
      ? node.line
      : typeof detail?.line === 'number'
        ? detail.line
        : undefined;
  const column =
    typeof node.column === 'number'
      ? node.column
      : typeof detail?.column === 'number'
        ? detail.column
        : undefined;
  const loc =
    sourcePath !== undefined
      ? `${sourcePath}${line !== undefined ? `:${line}${column !== undefined ? `:${column}` : ''}` : ''}`
      : undefined;
  const body = parts.join('; ');
  if (loc !== undefined && body.length > 0 && !body.includes(sourcePath as string)) {
    return `${loc}: ${body}`;
  }
  if (body.length > 0) return body;
  return loc;
}

interface ExtractedLeaf {
  readonly node: PackDiagnosticLike;
  readonly code?: string;
  readonly text?: string;
  readonly score: number;
  readonly depth: number;
}

function scoreStringDiagnosticLeaf(
  raw: string,
  depth: number,
  inheritedCode: string | undefined,
): ExtractedLeaf | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const conflict = isSourceRevisionConflictError(trimmed);
  const code = conflict ? 'pack-source-revision-conflict' : inheritedCode;
  const score = computeDiagnosticLeafScore({
    isDirectConflict: conflict,
    hasConcreteError: CONCRETE_ERROR_MESSAGE_PATTERN.test(trimmed),
    hasFilePath: CONCRETE_FILE_PATH_PATTERN.test(trimmed),
    hasSpecificCode: false,
    isLeaf: true,
    hasText: true,
    depth,
  });
  return {
    node: { message: trimmed },
    ...(code === undefined ? {} : { code }),
    text: trimmed,
    score,
    depth,
  };
}

function computeDiagnosticLeafScore(input: {
  readonly isDirectConflict: boolean;
  readonly hasConcreteError: boolean;
  readonly hasFilePath: boolean;
  readonly hasSpecificCode: boolean;
  readonly isLeaf: boolean;
  readonly hasText: boolean;
  readonly depth: number;
}): number {
  let score = input.depth * 15;
  if (input.isDirectConflict) score += 10_000;
  if (input.hasConcreteError) score += 800;
  if (input.hasFilePath) score += 200;
  if (input.hasSpecificCode) score += 120;
  if (input.isLeaf) score += 300;
  if (input.hasText) score += 40;
  return score;
}

function scoreObjectDiagnosticLeaf(
  node: PackDiagnosticLike,
  depth: number,
  isLeaf: boolean,
  inheritedCode: string | undefined,
): ExtractedLeaf | undefined {
  const ownCode = typeof node.code === 'string' ? node.code : undefined;
  const isWrapper = ownCode !== undefined && GENERIC_WRAPPER_CODES.has(ownCode);
  const hasSpecificCode = ownCode !== undefined && !isWrapper;
  const code = hasSpecificCode ? ownCode : (inheritedCode ?? ownCode);
  const text = diagnosticConcreteText(node);
  const isDirectConflict =
    ownCode === 'pack-source-revision-conflict' ||
    (text !== undefined && isSourceRevisionConflictError(text));
  if (!isDirectConflict && text === undefined && !hasSpecificCode) {
    return undefined;
  }
  const score = computeDiagnosticLeafScore({
    isDirectConflict,
    hasConcreteError: text !== undefined && CONCRETE_ERROR_MESSAGE_PATTERN.test(text),
    hasFilePath: text !== undefined && CONCRETE_FILE_PATH_PATTERN.test(text),
    hasSpecificCode,
    isLeaf,
    hasText: text !== undefined,
    depth,
  });
  return {
    node,
    ...(code === undefined ? {} : { code }),
    ...(text === undefined ? {} : { text }),
    score,
    depth,
  };
}

function extractDeepestDiagnosticLeaf(roots: readonly unknown[]): ExtractedLeaf | undefined {
  const visited = new Set<object>();
  let best: ExtractedLeaf | undefined;
  const consider = (candidate: ExtractedLeaf | undefined): void => {
    if (candidate !== undefined && (best === undefined || candidate.score > best.score)) {
      best = candidate;
    }
  };

  const visit = (item: unknown, depth: number, inheritedCode: string | undefined): void => {
    if (item === null || item === undefined || depth > 16) return;
    if (typeof item === 'string') {
      consider(scoreStringDiagnosticLeaf(item, depth, inheritedCode));
      return;
    }
    if (typeof item !== 'object' || visited.has(item)) return;
    visited.add(item);

    const node = item as PackDiagnosticLike;
    const children = nestedDiagnosticChildren(node);
    const ownCode = typeof node.code === 'string' ? node.code : undefined;
    const nextInherited =
      ownCode !== undefined && !GENERIC_WRAPPER_CODES.has(ownCode) ? ownCode : inheritedCode;
    consider(scoreObjectDiagnosticLeaf(node, depth, children.length === 0, inheritedCode));
    for (const child of children) visit(child, depth + 1, nextInherited);
  };

  for (const root of roots) visit(root, 0, undefined);
  return best;
}

function resolveDiagnosticHeadline(
  leaf: ExtractedLeaf | undefined,
  effectiveCode: string,
): string | undefined {
  if (leaf?.text === undefined) return undefined;
  if (
    effectiveCode === 'pack-source-revision-conflict' &&
    !leaf.text.includes('pack-source-revision-conflict')
  ) {
    return `${effectiveCode}: ${leaf.text}`;
  }
  return leaf.text;
}

function buildDiagnosticMessage(
  leafHeadline: string | undefined,
  structuredTarget: PackDiagnosticLike,
  primary: PackDiagnosticLike,
): string {
  const parts: string[] = [];
  if (leafHeadline !== undefined) parts.push(leafHeadline);
  const baseSummary = failureSummary(structuredTarget);
  const shouldAppendSummary =
    baseSummary.length > 0 && (leafHeadline === undefined || !leafHeadline.includes(baseSummary));
  if (shouldAppendSummary) parts.push(baseSummary);
  if (
    typeof primary.sourcePath === 'string' &&
    !parts.some((p) => p.includes(primary.sourcePath as string))
  ) {
    parts.push(`source: ${primary.sourcePath}`);
  }
  return parts.length > 0 ? parts.join(' | ') : 'Pack catalog rebuild failed with diagnostics';
}

function resolveDiagnosticDetail(
  structuredTarget: PackDiagnosticLike,
  primary: PackDiagnosticLike,
  hoistedFromWrapper: boolean,
): unknown {
  if (structuredTarget.detail !== undefined) return structuredTarget.detail;
  if (!hoistedFromWrapper && primary.detail !== undefined) return primary.detail;
  const sourcePath =
    typeof structuredTarget.sourcePath === 'string'
      ? structuredTarget.sourcePath
      : typeof primary.sourcePath === 'string'
        ? primary.sourcePath
        : undefined;
  const actual =
    typeof structuredTarget.actual === 'string'
      ? structuredTarget.actual
      : typeof primary.actual === 'string'
        ? primary.actual
        : undefined;
  if (sourcePath === undefined && actual === undefined) return undefined;
  return {
    ...(sourcePath === undefined ? {} : { sourcePath }),
    ...(actual === undefined ? {} : { actual }),
  };
}

function resolveDiagnosticHint(
  leafHeadline: string | undefined,
  structuredTarget: PackDiagnosticLike,
  primary: PackDiagnosticLike,
): string | undefined {
  if (leafHeadline !== undefined) return leafHeadline;
  if (typeof structuredTarget.hint === 'string') return structuredTarget.hint;
  return typeof primary.hint === 'string' ? primary.hint : undefined;
}

function resolveDiagnosticExpected(
  structuredTarget: PackDiagnosticLike,
  primary: PackDiagnosticLike,
  hoistedFromWrapper: boolean,
): string | undefined {
  if (typeof structuredTarget.expected === 'string') return structuredTarget.expected;
  if (!hoistedFromWrapper && typeof primary.expected === 'string') return primary.expected;
  return undefined;
}

function resolveDiagnosticCause(
  structuredTarget: PackDiagnosticLike,
  primary: PackDiagnosticLike,
): unknown {
  if (structuredTarget !== primary) return structuredTarget.cause;
  return primary.cause;
}

function resolveEffectiveDiagnosticCode(
  outerCode: string | undefined,
  outerIsWrapper: boolean,
  leafCode: string | undefined,
): string {
  if (outerIsWrapper && leafCode !== undefined) return leafCode;
  return outerCode ?? leafCode ?? 'catalog-rebuild-failed';
}

function hasDiagnosticSourceConflict(
  primary: PackDiagnosticLike,
  effectiveCode: string,
  leaf: ExtractedLeaf | undefined,
): boolean {
  return (
    isSourceRevisionConflictError(primary) ||
    effectiveCode === 'pack-source-revision-conflict' ||
    (leaf !== undefined && isSourceRevisionConflictError(leaf.node))
  );
}

function attachDiagnosticErrorFields(
  error: Error,
  fields: {
    readonly code: string;
    readonly expected: string | undefined;
    readonly hint: string | undefined;
    readonly detail: unknown;
    readonly cause: unknown;
    readonly retryableConflict: boolean;
  },
): Error & {
  readonly code?: string;
  readonly expected?: string;
  readonly hint?: string;
  readonly detail?: unknown;
  readonly cause?: unknown;
  readonly retryableConflict?: boolean;
} {
  const target = error as Error & {
    code?: string;
    expected?: string;
    hint?: string;
    detail?: unknown;
    cause?: unknown;
    retryableConflict?: boolean;
  };
  target.code = fields.code;
  if (fields.expected !== undefined) target.expected = fields.expected;
  if (fields.hint !== undefined) target.hint = fields.hint;
  if (fields.detail !== undefined) target.detail = fields.detail;
  if (fields.cause !== undefined) target.cause = fields.cause;
  if (fields.retryableConflict) target.retryableConflict = true;
  return target;
}

/**
 * Preserve the concrete diagnostic code, cause chain, file/line location, and
 * syntax/runtime message from Pack catalog rebuild diagnostics rather than
 * flattening to generic `catalog-rebuild-failed` or burying root causes inside
 * nested `scan-failed` / `detail.subDiagnostics`.
 */
export function formatPackDiagnosticsError(diagnostics: readonly unknown[] | undefined): Error & {
  readonly code?: string;
  readonly expected?: string;
  readonly hint?: string;
  readonly detail?: unknown;
  readonly cause?: unknown;
  readonly retryableConflict?: boolean;
} {
  const list = diagnostics ?? [];
  const primary = (list.find((item) => isSourceRevisionConflictError(item)) ?? list[0]) as
    | PackDiagnosticLike
    | undefined;
  if (primary === undefined || typeof primary !== 'object') {
    return Object.assign(new Error('Pack catalog rebuild failed with diagnostics'), {
      code: 'catalog-rebuild-failed',
    });
  }
  const leaf = extractDeepestDiagnosticLeaf(list);
  const outerCode = typeof primary.code === 'string' ? primary.code : undefined;
  const outerIsWrapper = outerCode === undefined || GENERIC_WRAPPER_CODES.has(outerCode);
  const effectiveCode = resolveEffectiveDiagnosticCode(outerCode, outerIsWrapper, leaf?.code);
  const structuredTarget = leaf !== undefined && leaf.node !== primary ? leaf.node : primary;
  const hoistedFromWrapper = structuredTarget !== primary && outerIsWrapper;
  const leafHeadline = resolveDiagnosticHeadline(leaf, effectiveCode);
  const message = buildDiagnosticMessage(leafHeadline, structuredTarget, primary);
  return attachDiagnosticErrorFields(new Error(message), {
    code: effectiveCode,
    expected: resolveDiagnosticExpected(structuredTarget, primary, hoistedFromWrapper),
    hint: resolveDiagnosticHint(leafHeadline, structuredTarget, primary),
    detail: resolveDiagnosticDetail(structuredTarget, primary, hoistedFromWrapper),
    cause: resolveDiagnosticCause(structuredTarget, primary),
    retryableConflict: hasDiagnosticSourceConflict(primary, effectiveCode, leaf),
  });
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
  const fileDigestCache = new Map<string, CachedFileDigest>();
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
      const computed = await digestFiles(missing, fileDigestCache);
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
    const currentStructural = await digestFiles([...baseline.keys()], fileDigestCache);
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
      digestFiles(trackedPaths, fileDigestCache),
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

    try {
      await pack.rebuildCatalogInPlace(packChangedPaths);
    } catch (error) {
      throw formatPackDiagnosticsError([error]);
    }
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
