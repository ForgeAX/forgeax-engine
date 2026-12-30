import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { dirname, extname, posix, resolve } from 'node:path';
import { brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { type Plugin, build as viteBuild } from 'vite';
import { launchChromiumBrowser } from '../chromium-sandbox.js';
import { readDeliveryDocument } from '../delivery-documents.js';
import { collectDistManifest, mediaType, writeDistManifest } from '../dist.js';
import { isFilesystemPathWithin, sortedFilePaths } from '../filesystem-path.js';
import { createViteConfig } from '../host.js';
import { commandError, readProjectFacts } from '../project.js';
import { type CommandResult, completeCommand, failCommand, type ProjectFacts } from '../types.js';
import {
  type BundleChunkRecord,
  buildModularityMriReport,
  type ObservedModuleRecord,
} from './attribution.js';

export {
  type AuditedJsFile,
  type AuditedWasmFile,
  auditFeatureBytesFromFiles,
  auditFeatureBytesInDist,
  type DualBackendAuditResult,
  type FeatureByteAuditOptions,
  type FeatureByteAuditReport,
  type FeatureByteHit,
  type FeatureFingerprint,
  OPTIONAL_RENDER_FEATURE_FINGERPRINTS,
  OPTIONAL_RENDER_FEATURE_IDS,
  type OptionalRenderFeatureId,
} from './feature-byte-audit.js';

import { renderModularityMriHtml } from './html-report.js';
import {
  classifyCatalogAgainstBuild,
  discoverEnginePluginCatalog,
  resolveEnginePackageRoot,
} from './plugin-catalog.js';
import type {
  AnalyzeProjectOptions,
  AnalyzeTarget,
  ModularityMriReport,
  MriCategory,
  MriFileEntry,
  MriModuleContribution,
  MriRepeatedUrlEntry,
  MriRuntimeReport,
  MriWasmFileReport,
} from './types.js';
import { countWasmDebugNameBytes, parseWasmSections } from './wasm-sections.js';

export interface ModularityObserverSnapshot {
  readonly modules: readonly ObservedModuleRecord[];
  readonly chunks: readonly BundleChunkRecord[];
}

export interface ModularityObserver {
  readonly plugin: Plugin;
  readonly snapshot: () => ModularityObserverSnapshot;
}

export interface ModularityObserverOptions {
  readonly pluginIds?: readonly string[];
}

/**
 * Read-only Vite plugin that observes resolved module edges and emitted chunk
 * module sizes without transforming code, altering resolution, or emitting files.
 */
export function createModularityObserverPlugin(
  options: ModularityObserverOptions = {},
): ModularityObserver {
  const modulesById = new Map<string, ObservedModuleRecord>();
  const chunksByFile = new Map<string, BundleChunkRecord>();
  const entryFacadeIds = new Set<string>();
  const knownPluginIds = options.pluginIds ?? [];

  const plugin: Plugin = {
    name: 'forgeax:modularity-observer',
    apply: 'build',
    enforce: 'post',
    moduleParsed(info) {
      const previous = modulesById.get(info.id);
      modulesById.set(info.id, {
        id: info.id,
        importedIds: [...info.importedIds],
        dynamicallyImportedIds: [...info.dynamicallyImportedIds],
        isEntry: (previous?.isEntry ?? false) || info.isEntry,
      });
    },
    generateBundle(_options, bundle) {
      for (const item of Object.values(bundle)) {
        if (item.type !== 'chunk') continue;
        if (item.isEntry && item.facadeModuleId !== null) {
          entryFacadeIds.add(item.facadeModuleId);
        }
        const emittedPluginIds =
          knownPluginIds.length > 0
            ? knownPluginIds.filter((id) => item.code.includes(id))
            : undefined;
        chunksByFile.set(item.fileName, {
          fileName: item.fileName,
          isEntry: item.isEntry,
          modules: Object.entries(item.modules).map(([id, mod]) => ({
            id,
            renderedLength: mod.renderedLength,
          })),
          ...(emittedPluginIds !== undefined ? { emittedPluginIds } : {}),
        });
      }
    },
  };

  return {
    plugin,
    snapshot() {
      const modules: ObservedModuleRecord[] = [];
      for (const record of modulesById.values()) {
        modules.push(
          entryFacadeIds.has(record.id) && !record.isEntry ? { ...record, isEntry: true } : record,
        );
      }
      return {
        modules,
        chunks: [...chunksByFile.values()],
      };
    },
  };
}

const FILE_CATEGORY_BY_EXT: ReadonlyMap<string, MriCategory> = new Map<string, MriCategory>([
  ['.js', 'js'],
  ['.mjs', 'js'],
  ['.cjs', 'js'],
  ['.wasm', 'wasm'],
  ['.wgsl', 'shader'],
  ['.glsl', 'shader'],
  ['.spv', 'shader'],
  ['.woff', 'font'],
  ['.woff2', 'font'],
  ['.ttf', 'font'],
  ['.otf', 'font'],
  ['.eot', 'font'],
  ['.html', 'html'],
  ['.htm', 'html'],
  ['.png', 'asset'],
  ['.jpg', 'asset'],
  ['.jpeg', 'asset'],
  ['.webp', 'asset'],
  ['.gif', 'asset'],
  ['.svg', 'asset'],
  ['.ktx2', 'asset'],
  ['.dds', 'asset'],
  ['.hdr', 'asset'],
  ['.exr', 'asset'],
  ['.bin', 'asset'],
  ['.glb', 'asset'],
  ['.gltf', 'asset'],
  ['.fbx', 'asset'],
  ['.mp3', 'asset'],
  ['.wav', 'asset'],
  ['.ogg', 'asset'],
  ['.mp4', 'asset'],
  ['.webm', 'asset'],
  ['.pack', 'asset'],
  ['.zst', 'asset'],
]);

const COMPRESSION_SUFFIX_PATTERN = /\.(?:br|gz)$/i;
const SHADER_MANIFEST_PATTERN = /(?:^|\/)shaders\/manifest\.json$/i;

/** Classify an emitted artifact path by inner extension (stripping `.br`/`.gz`) and shader manifest convention. */
export function classifyFileCategory(path: string): MriCategory {
  const normalized = path.replace(/\\/g, '/').replace(COMPRESSION_SUFFIX_PATTERN, '');
  if (SHADER_MANIFEST_PATTERN.test(normalized)) return 'shader';
  return FILE_CATEGORY_BY_EXT.get(extname(normalized).toLowerCase()) ?? 'other';
}

function decodeWasmBytesForSections(relPath: string, bytes: Uint8Array): Uint8Array {
  const lower = relPath.toLowerCase();
  try {
    if (lower.endsWith('.br')) return brotliDecompressSync(bytes);
    if (lower.endsWith('.gz')) return gunzipSync(bytes);
  } catch {
    return bytes;
  }
  return bytes;
}

/** Collect top repeated URLs (count >= 2) sorted by wasted/repeated raw bytes descending. */
export function summarizeRepeatedUrls(
  stats: ReadonlyMap<
    string,
    { readonly count: number; readonly unitBytes: number; readonly totalRawBytes: number }
  >,
  limit = 12,
): readonly MriRepeatedUrlEntry[] {
  const entries: MriRepeatedUrlEntry[] = [];
  for (const [url, row] of stats) {
    if (row.count < 2) continue;
    entries.push({
      url,
      count: row.count,
      unitBytes: row.unitBytes,
      totalRawBytes: row.totalRawBytes,
      repeatedRawBytes: Math.max(0, row.totalRawBytes - row.unitBytes),
    });
  }
  entries.sort(
    (a, b) =>
      b.repeatedRawBytes - a.repeatedRawBytes || b.count - a.count || a.url.localeCompare(b.url),
  );
  return entries.slice(0, limit);
}

async function discoverKnownEnginePackages(projectRoot: string): Promise<readonly string[]> {
  const candidateManifests: string[] = [];
  for (const resolver of [
    () =>
      createRequire(resolve(projectRoot, 'package.json')).resolve('@forgeax/engine/package.json'),
    () => createRequire(import.meta.url).resolve('@forgeax/engine/package.json'),
  ]) {
    try {
      candidateManifests.push(resolver());
      break;
    } catch {
      // Fall back to workspace/devkit installation when the project omits the umbrella package.
    }
  }
  const names = new Set<string>();
  for (const manifestPath of candidateManifests) {
    try {
      const parsed = JSON.parse(await readFile(manifestPath, 'utf8')) as {
        readonly dependencies?: Readonly<Record<string, string>>;
        readonly optionalDependencies?: Readonly<Record<string, string>>;
      };
      for (const group of [parsed.dependencies, parsed.optionalDependencies]) {
        if (!group) continue;
        for (const name of Object.keys(group)) {
          if (name.startsWith('@forgeax/engine-') || name === '@forgeax/modeling-kernel') {
            names.add(name);
          }
        }
      }
    } catch {
      // Ignore unreadable manifest and return whatever packages were discovered.
    }
  }
  return [...names].sort();
}

async function prepareAnalysisOutput(
  facts: ProjectFacts,
  target: AnalyzeTarget,
  base: string,
  outDir: string,
): Promise<void> {
  if (target === 'wechat') {
    const { writeWechatProject, verifyWechatPackageBudget } = await import('../build/wechat.js');
    await writeWechatProject(facts, { root: facts.root, target, base, outDir }, outDir, {
      brotliQuality: 4,
      skipBinCompression: true,
    });
    await writeDistManifest(facts, base, outDir, target);
    await verifyWechatPackageBudget(outDir);
    return;
  }
  const { prepareDist } = await import('../delivery-dist.js');
  const manifest = await collectDistManifest(facts, base, outDir, target, 'compiled');
  await prepareDist(outDir, manifest, {
    distribution: 'build',
    ...(target === 'native' ? { compressDocuments: false, compressEntries: false } : {}),
  });
}

interface PackIndexRowMeta {
  readonly name?: string;
  readonly kind?: string;
  readonly sourcePath?: string;
}

function readPackIndexMetaByGuid(raw: unknown): ReadonlyMap<string, PackIndexRowMeta> {
  const byGuid = new Map<string, PackIndexRowMeta>();
  if (!Array.isArray(raw)) return byGuid;
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    if (typeof row.guid !== 'string') continue;
    byGuid.set(row.guid, {
      ...(typeof row.name === 'string' && row.name.length > 0 ? { name: row.name } : {}),
      ...(typeof row.kind === 'string' && row.kind.length > 0 ? { kind: row.kind } : {}),
      ...(typeof row.sourcePath === 'string' && row.sourcePath.length > 0
        ? { sourcePath: row.sourcePath }
        : {}),
    });
  }
  return byGuid;
}

function resolveBundleArtifactPath(
  packRelPath: string,
  descriptorPath: string,
): string | undefined {
  const normalizedPack = packRelPath.replace(/\\/g, '/');
  const normalizedDesc = descriptorPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const joined = descriptorPath.startsWith('/')
    ? posix.normalize(normalizedDesc)
    : posix.normalize(posix.join(posix.dirname(normalizedPack), normalizedDesc));
  if (!joined.startsWith('assets/bundles/') || !joined.endsWith('.bin')) return undefined;
  return joined;
}

function labelPackAsset(
  asset: Record<string, unknown>,
  meta: PackIndexRowMeta | undefined,
  artifactKey: string,
): string {
  const guid = typeof asset.guid === 'string' ? asset.guid : undefined;
  const display =
    (typeof asset.name === 'string' && asset.name.length > 0 ? asset.name : undefined) ??
    meta?.name ??
    (typeof asset.sourcePath === 'string' && asset.sourcePath.length > 0
      ? asset.sourcePath
      : undefined) ??
    meta?.sourcePath ??
    (guid ? guid.slice(0, 8) : 'asset');
  const kind =
    (typeof asset.kind === 'string' && asset.kind.length > 0 ? asset.kind : undefined) ??
    meta?.kind ??
    'asset';
  return `${display} [${kind}:${artifactKey}]`;
}

function extractPackAssets(doc: unknown): readonly Record<string, unknown>[] {
  if (!doc || typeof doc !== 'object') return [];
  const root = doc as { assets?: unknown; pack?: { assets?: unknown } };
  const list = Array.isArray(root.assets)
    ? root.assets
    : Array.isArray(root.pack?.assets)
      ? root.pack.assets
      : [];
  return list.filter((item): item is Record<string, unknown> =>
    Boolean(item && typeof item === 'object'),
  );
}

function readBundleWindow(
  packRelPath: string,
  descValue: unknown,
): { readonly bundlePath: string; readonly offset: number; readonly rawBytes: number } | undefined {
  if (!descValue || typeof descValue !== 'object') return undefined;
  const desc = descValue as {
    path?: unknown;
    byteLength?: unknown;
    byteRange?: { offset?: unknown; length?: unknown };
  };
  if (typeof desc.path !== 'string') return undefined;
  const bundlePath = resolveBundleArtifactPath(packRelPath, desc.path);
  if (!bundlePath) return undefined;
  const range = desc.byteRange;
  const rawBytes =
    typeof range?.length === 'number'
      ? range.length
      : typeof desc.byteLength === 'number'
        ? desc.byteLength
        : 0;
  if (rawBytes <= 0) return undefined;
  return {
    bundlePath,
    offset: typeof range?.offset === 'number' ? range.offset : -1,
    rawBytes,
  };
}

function recordBundleAssetEntries(
  packRelPath: string,
  doc: unknown,
  metaByGuid: ReadonlyMap<string, PackIndexRowMeta>,
  seenWindows: Set<string>,
  byBundle: Map<string, MriModuleContribution[]>,
): void {
  for (const asset of extractPackAssets(doc)) {
    const artifacts = asset.artifacts;
    if (!artifacts || typeof artifacts !== 'object') continue;
    const meta = typeof asset.guid === 'string' ? metaByGuid.get(asset.guid) : undefined;
    for (const [artifactKey, descValue] of Object.entries(artifacts as Record<string, unknown>)) {
      const win = readBundleWindow(packRelPath, descValue);
      if (!win) continue;
      const windowKey = `${win.bundlePath}\0${win.offset}\0${win.rawBytes}`;
      if (seenWindows.has(windowKey)) continue;
      seenWindows.add(windowKey);
      const list = byBundle.get(win.bundlePath) ?? [];
      list.push({ id: labelPackAsset(asset, meta, artifactKey), rawBytes: win.rawBytes });
      byBundle.set(win.bundlePath, list);
    }
  }
}

/**
 * Resolve top-5 logical packaged asset entries per `assets/bundles/<sha>.bin`
 * from `pack-index.json` and `*.runtime-pack.json` manifests inside `outDir`.
 */
export async function collectBundleTopAssets(
  outDir: string,
  relPaths: readonly string[],
): Promise<ReadonlyMap<string, readonly MriModuleContribution[]>> {
  const hasPackIndex = relPaths.includes('pack-index.json');
  const packFiles = relPaths.filter((path) => path.endsWith('.runtime-pack.json'));
  if (!hasPackIndex && packFiles.length === 0) return new Map();

  let metaByGuid: ReadonlyMap<string, PackIndexRowMeta> = new Map();
  if (hasPackIndex) {
    try {
      const parsed = JSON.parse(
        await readDeliveryDocument(resolve(outDir, 'pack-index.json')),
      ) as unknown;
      metaByGuid = readPackIndexMetaByGuid(parsed);
    } catch {
      metaByGuid = new Map();
    }
  }

  const seenWindows = new Set<string>();
  const byBundle = new Map<string, MriModuleContribution[]>();
  for (const packRel of packFiles) {
    try {
      const doc = JSON.parse(await readDeliveryDocument(resolve(outDir, packRel))) as unknown;
      recordBundleAssetEntries(packRel, doc, metaByGuid, seenWindows, byBundle);
    } catch {
      // Ignore unreadable individual pack manifests and continue mapping valid bundles.
    }
  }

  const topByBundle = new Map<string, readonly MriModuleContribution[]>();
  for (const [bundlePath, entries] of byBundle) {
    topByBundle.set(
      bundlePath,
      entries
        .slice()
        .sort((a, b) => b.rawBytes - a.rawBytes || a.id.localeCompare(b.id))
        .slice(0, 5),
    );
  }
  return topByBundle;
}

async function collectDiskArtifacts(outDir: string): Promise<{
  readonly files: readonly MriFileEntry[];
  readonly wasm: readonly MriWasmFileReport[];
}> {
  const paths = await sortedFilePaths(outDir);
  const bundleTopAssets = await collectBundleTopAssets(outDir, paths);
  const files: MriFileEntry[] = [];
  const wasm: MriWasmFileReport[] = [];

  for (const relPath of paths) {
    const bytes = await readFile(resolve(outDir, relPath));
    const rawBytes = bytes.byteLength;
    const gzipBytes = gzipSync(bytes, { level: 9 }).byteLength;
    const category = classifyFileCategory(relPath);
    const normalizedRel = relPath.replace(/\\/g, '/');
    const topAssets = bundleTopAssets.get(normalizedRel);
    files.push({
      path: relPath,
      category,
      rawBytes,
      gzipBytes,
      ...(topAssets && topAssets.length > 0 ? { topModules: topAssets } : {}),
    });
    if (category === 'wasm') {
      const sections = parseWasmSections(decodeWasmBytesForSections(relPath, bytes));
      wasm.push({
        path: relPath,
        rawBytes,
        gzipBytes,
        debugNameBytes: countWasmDebugNameBytes(sections),
        sections,
      });
    }
  }

  return { files, wasm };
}

function normalizeUrlBase(base: string): string {
  if (base === './' || base === '') return '/';
  const withLeading = base.startsWith('/') ? base : `/${base}`;
  return withLeading.endsWith('/') ? withLeading : `${withLeading}/`;
}

function isMissingBrowserExecutableError(cause: unknown): boolean {
  const message = cause instanceof Error ? cause.message : String(cause);
  return /Executable doesn't exist|Browser was not found|Failed to launch.*chromium/i.test(message);
}

async function launchProbeBrowser(): Promise<Awaited<ReturnType<typeof launchChromiumBrowser>>> {
  const args = [
    '--enable-unsafe-webgpu',
    '--ignore-gpu-blocklist',
    '--disable-features=MacAppCodeSignClone',
  ];
  const explicitExecutable = process.env.FORGEAX_BROWSER_EXECUTABLE;
  if (explicitExecutable) {
    return launchChromiumBrowser({ headless: true, executablePath: explicitExecutable, args });
  }
  try {
    return await launchChromiumBrowser({ headless: true, args });
  } catch (cause) {
    if (!isMissingBrowserExecutableError(cause)) throw cause;
    const channel = process.env.FORGEAX_CHROME_CHANNEL ?? 'chrome';
    return launchChromiumBrowser({ headless: true, channel, args });
  }
}

async function probeBrowserRuntime(outDir: string, base: string): Promise<MriRuntimeReport> {
  const resolvedOut = resolve(outDir);
  const normalizedBase = normalizeUrlBase(base);
  let bootWireRawBytes = 0;
  let bootWireGzipBytes = 0;
  let requestCount = 0;
  const urlStats = new Map<string, { count: number; unitBytes: number; totalRawBytes: number }>();
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    let pathname = decodeURIComponent(reqUrl.pathname);
    if (normalizedBase !== '/' && pathname.startsWith(normalizedBase)) {
      pathname = `/${pathname.slice(normalizedBase.length)}`;
    }
    if (pathname === '/' || pathname.endsWith('/')) pathname = `${pathname}index.html`;
    const relKey = pathname.replace(/^\/+/, '');
    const candidate = resolve(resolvedOut, relKey);
    if (!isFilesystemPathWithin(resolvedOut, candidate)) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      const info = await stat(candidate);
      if (!info.isFile()) {
        res.writeHead(404);
        res.end();
        return;
      }
      const bytes = await readFile(candidate);
      bootWireRawBytes += bytes.byteLength;
      bootWireGzipBytes += gzipSync(bytes, { level: 9 }).byteLength;
      requestCount += 1;
      const existing = urlStats.get(relKey);
      if (existing) {
        existing.count += 1;
        existing.totalRawBytes += bytes.byteLength;
      } else {
        urlStats.set(relKey, {
          count: 1,
          unitBytes: bytes.byteLength,
          totalRawBytes: bytes.byteLength,
        });
      }
      res.writeHead(200, {
        'Content-Type': mediaType(candidate),
        'Content-Length': bytes.byteLength,
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'require-corp',
        'Cross-Origin-Resource-Policy': 'cross-origin',
      });
      res.end(bytes);
    } catch {
      res.writeHead(404);
      res.end();
    }
  };

  const server = createServer((req, res) => {
    void handleRequest(req, res);
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => resolveListen());
  });

  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    throw new Error('Failed to bind loopback server for modularity runtime probe');
  }

  let browser: Awaited<ReturnType<typeof launchChromiumBrowser>> | undefined;
  try {
    browser = await launchProbeBrowser();
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text());
    });
    page.on('pageerror', (error) => {
      pageErrors.push(error.message);
    });
    const url = `http://127.0.0.1:${address.port}${normalizedBase}`;
    await page.goto(url, { waitUntil: 'load', timeout: 30_000 });
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => undefined);
    await page
      .evaluate(
        () =>
          new Promise<void>((resolveRaf) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolveRaf())),
          ),
      )
      .catch(() => undefined);
    const pluginTree = await page
      .evaluate(() => {
        const bridge = (
          globalThis as {
            readonly __forgeaxPluginProjection?: {
              readonly current?: { readonly inspect?: () => unknown };
            };
          }
        ).__forgeaxPluginProjection;
        return typeof bridge?.current?.inspect === 'function'
          ? bridge.current.inspect()
          : undefined;
      })
      .catch(() => undefined);
    await context.close();
    const repeatedUrls = summarizeRepeatedUrls(urlStats);
    return {
      bootWireRawBytes,
      bootWireGzipBytes,
      requestCount,
      consoleErrors,
      pageErrors,
      ...(repeatedUrls.length > 0 ? { repeatedUrls } : {}),
      ...(pluginTree === undefined ? {} : { pluginTree }),
    };
  } finally {
    await browser?.close().catch(() => undefined);
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  }
}

function isAnalyzeTarget(value: string): value is AnalyzeTarget {
  return value === 'browser' || value === 'wechat' || value === 'native';
}

interface ResolvedAnalyzeRequest {
  readonly target: AnalyzeTarget;
  readonly base: string;
  readonly outDir: string;
  readonly shouldCleanupOutDir: boolean;
  readonly htmlPath: string | undefined;
}

function resolveAnalyzeRequest(
  projectRoot: string,
  options: AnalyzeProjectOptions,
): CommandResult<ResolvedAnalyzeRequest> {
  const rawTarget = options.target ?? 'browser';
  if (!isAnalyzeTarget(rawTarget)) {
    return failCommand(
      'analyze-target-invalid',
      'target to be browser, wechat, or native',
      'Pass --target browser, --target wechat, or --target native.',
      { target: rawTarget },
    );
  }
  if (options.runtime === true && rawTarget !== 'browser') {
    return failCommand(
      'analyze-runtime-unsupported',
      '--runtime probe only on the browser target',
      'Run with --target browser or omit --runtime.',
      { target: rawTarget },
    );
  }
  if (rawTarget === 'native' && options.base !== undefined && options.base !== './') {
    return failCommand(
      'analyze-base-invalid',
      'the native target to use the relative base "./"',
      'Omit --base or pass --base "./" when targeting native.',
      { base: options.base },
    );
  }

  const base = options.base ?? (rawTarget === 'native' ? './' : '/');
  const outDir = resolve(projectRoot, options.outDir ?? '.forgeax/analyze-dist');
  const shouldCleanupOutDir = options.outDir === undefined && options.keepOutDir !== true;
  const htmlPath = options.html === undefined ? undefined : resolve(projectRoot, options.html);
  if (htmlPath !== undefined && shouldCleanupOutDir && isFilesystemPathWithin(outDir, htmlPath)) {
    return failCommand(
      'analyze-html-inside-temp-out-dir',
      'the HTML report output path to live outside the temporary analysis directory',
      'Pass --html <path> outside .forgeax/analyze-dist, or pass --out-dir / --keep-out-dir.',
      { html: htmlPath, outDir },
    );
  }

  return completeCommand({ target: rawTarget, base, outDir, shouldCleanupOutDir, htmlPath });
}

/**
 * Build a project with a read-only modularity observer, collect real output byte
 * and WASM section measurements, and produce a `forgeax-modularity-mri/1` report.
 */
export async function analyzeProject(
  options: AnalyzeProjectOptions = {},
): Promise<CommandResult<ModularityMriReport>> {
  const previousCwd = process.cwd();
  let cleanupDir: string | undefined;
  try {
    const facts = await readProjectFacts(options.root);
    if (!facts.ok) return facts;
    const request = resolveAnalyzeRequest(facts.value.root, options);
    if (!request.ok) return request;
    const { target, base, outDir, shouldCleanupOutDir, htmlPath } = request.value;

    if (shouldCleanupOutDir) {
      await rm(outDir, { recursive: true, force: true });
      cleanupDir = outDir;
    }

    const enginePackageRoot = resolveEnginePackageRoot(facts.value.root);
    const pluginCatalog = discoverEnginePluginCatalog(enginePackageRoot);
    const observer = createModularityObserverPlugin({
      pluginIds: pluginCatalog.plugins.map((entry) => entry.id),
    });
    process.chdir(facts.value.root);
    const viteConfig = await createViteConfig(facts.value, 'build', base, {
      outDir,
      target,
    });
    const basePlugins = Array.isArray(viteConfig.plugins)
      ? viteConfig.plugins
      : viteConfig.plugins
        ? [viteConfig.plugins]
        : [];
    await viteBuild({ ...viteConfig, plugins: [...basePlugins, observer.plugin] });
    await prepareAnalysisOutput(facts.value, target, base, outDir);

    const [{ files, wasm }, fallbackEnginePackages] = await Promise.all([
      collectDiskArtifacts(outDir),
      pluginCatalog.packageNames.length > 0
        ? Promise.resolve(pluginCatalog.packageNames)
        : discoverKnownEnginePackages(facts.value.root),
    ]);
    const runtime = options.runtime === true ? await probeBrowserRuntime(outDir, base) : undefined;
    const graph = observer.snapshot();
    const baseReport = buildModularityMriReport({
      project: {
        id: facts.value.id,
        name: facts.value.name,
        root: facts.value.root,
      },
      target,
      files,
      wasm,
      modules: graph.modules,
      chunks: graph.chunks,
      knownEnginePackages: fallbackEnginePackages,
      ...(runtime === undefined ? {} : { runtime }),
    });
    const architecture = classifyCatalogAgainstBuild({
      catalog: pluginCatalog,
      projectRoot: facts.value.root,
      target,
      modules: graph.modules,
      chunks: graph.chunks,
      packages: baseReport.packages,
    });
    const report: ModularityMriReport = {
      ...baseReport,
      architecture,
    };

    if (htmlPath !== undefined) {
      await mkdir(dirname(htmlPath), { recursive: true });
      await writeFile(htmlPath, renderModularityMriHtml(report), 'utf8');
    }

    return completeCommand(report);
  } catch (cause) {
    return { ok: false, error: commandError(cause, 'project-analyze-failed') };
  } finally {
    process.chdir(previousCwd);
    if (cleanupDir !== undefined) {
      await rm(cleanupDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
