import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { compressZstd } from '@forgeax/engine-codec/encode';
import { sha256 } from '@forgeax/engine-types';
import { type DefaultTreeAdapterTypes, defaultTreeAdapter, parse } from 'parse5';
import ts from 'typescript';
import { type ESTree, type Plugin, parseAst, Visitor, build as viteBuild } from 'vite';
import { publishChecksummedFile } from './archive.js';
import { staticPackEntryUrlPrefix } from './build/execution-workers.js';
import { DIST_MANIFEST_FILE, type DistArtifact, type DistManifest, mediaType } from './dist.js';
import { BROWSER_BUILD_TARGET } from './host/browser-target.js';
import { createEngineWorkspaceResolverForProject } from './host.js';
import type { CommandError, CommandResult } from './types.js';
import { completeCommand } from './types.js';

const GENERATED_PREFIX = '__forgeax-bundle/';

function isImportMetaUrl(node: ESTree.Expression | ESTree.SpreadElement | undefined): boolean {
  return (
    node?.type === 'MemberExpression' &&
    !node.computed &&
    node.object.type === 'MetaProperty' &&
    node.object.meta.name === 'import' &&
    node.object.property.name === 'meta' &&
    node.property.type === 'Identifier' &&
    node.property.name === 'url'
  );
}

/** Relocate native static ESM specifiers; execution and live bindings remain browser-owned. */
export function linkSingleHtmlModules(
  resources: readonly SingleHtmlBundleArtifact[],
): SingleHtmlBundleArtifact[] {
  const paths = new Set(resources.map((row) => row.path));
  return resources.map((resource) => {
    if (!/\.[cm]?js$/i.test(resource.path)) return resource;
    const code = Buffer.from(resource.bytes).toString('utf8');
    const imports: { kind: 'import' | 'url'; start: number; end: number; path: string }[] = [];
    const link = (node: { start: number; end: number; value?: unknown } | null | undefined) => {
      if (typeof node?.value !== 'string' || !/^(?:\.\/|\.\.\/)/.test(node.value)) return;
      const canonical = resource.path.startsWith(GENERATED_PREFIX)
        ? resource.path.slice(GENERATED_PREFIX.length)
        : resource.path;
      const target = decodeURIComponent(
        new URL(node.value, `https://forgeax.invalid/${canonical}`).pathname,
      ).slice(1);
      const generated = resource.path.startsWith(GENERATED_PREFIX)
        ? `${GENERATED_PREFIX}${target}`
        : target;
      const path = paths.has(generated) ? generated : target;
      if (!paths.has(path))
        throw new Error(
          `Single HTML static dependency is missing: ${resource.path} -> ${node.value}`,
        );
      imports.push({ kind: 'import', start: node.start, end: node.end, path });
    };
    const ast = parseAst(code);
    new Visitor({
      MemberExpression(node) {
        if (isImportMetaUrl(node))
          imports.push({ kind: 'url', start: node.start, end: node.end, path: resource.path });
      },
      ImportDeclaration(node) {
        link(node.source);
      },
      ExportNamedDeclaration(node) {
        link(node.source);
      },
      ExportAllDeclaration(node) {
        link(node.source);
      },
    }).visit(ast);
    return imports.length === 0
      ? resource
      : { ...resource, moduleLinks: imports.sort((a, b) => a.start - b.start) };
  });
}

/** Each realm uses one URL per canonical module, including concurrent imports. */
function singleHtmlModuleLoaderSource(): string {
  return `((load, createURL) => {
 const urls = new Map();
 const moduleURL = (path, ancestors = []) => {
  if (ancestors.includes(path)) throw new TypeError('forgeax single-html unclosed static module cycle: ' + path);
  let pending = urls.get(path); if (pending !== undefined) return pending;
  pending = (async () => {
   const loaded = await load(path);
   if (loaded.path !== undefined && loaded.path !== path) return moduleURL(loaded.path, ancestors);
   let source = new TextDecoder().decode(loaded.data);
   const links = loaded.moduleLinks || [];
   const dependencies = await Promise.all(links.map(link => link.kind === 'url' ? 'forgeax-resource:///' + link.path : moduleURL(link.path, [...ancestors, path])));
   for (let index = links.length - 1; index >= 0; index--) {
    const link = links[index];
    source = source.slice(0, link.start) + JSON.stringify(dependencies[index]) + source.slice(link.end);
   }
   return createURL(source);
  })();
  urls.set(path, pending);
  pending.catch(() => { if (urls.get(path) === pending) urls.delete(path); });
  return pending;
 };
 return moduleURL;
})`;
}

const SINGLE_HTML_FORMAT = 'forgeax-single-html-game' as const;
const ENTRY_RESOURCE_PATH = `${GENERATED_PREFIX}entry.mjs`;
const RESOURCE_ELEMENTS = new Set(['img', 'source', 'video', 'audio', 'link']);
const RESOURCE_ATTRIBUTES = new Set(['src', 'poster', 'href']);

export interface SingleHtmlBundleArtifact {
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly moduleLinks?: readonly {
    readonly kind: 'import' | 'url';
    readonly start: number;
    readonly end: number;
    readonly path: string;
  }[];
}

export interface SingleHtmlBundle {
  readonly entrySource: string;
  readonly artifacts: readonly SingleHtmlBundleArtifact[];
}

export interface SingleHtmlPackageOptions {
  readonly distRoot: string;
  readonly output: string;
  readonly manifest: DistManifest;
  readonly bundle: SingleHtmlBundle;
}

interface StoredBody {
  readonly bytes: Uint8Array;
  readonly encoding?: 'gzip' | 'zstd';
  readonly decodedByteLength?: number;
}

interface StoredResource {
  readonly path: string;
  readonly mime: string;
  readonly moduleLinks?: SingleHtmlBundleArtifact['moduleLinks'];
  readonly index: number;
  readonly encoding?: 'gzip' | 'zstd';
  readonly decodedByteLength?: number;
  readonly offset?: number;
  readonly length?: number;
}

let zstdDecoderSource: Promise<string> | undefined;
function prepareZstdDecoderSource(): Promise<string> {
  zstdDecoderSource ??= (async () => {
    const entry = fileURLToPath(import.meta.resolve('fzstd'));
    const result = await viteBuild({
      configFile: false,
      logLevel: 'error',
      build: {
        write: false,
        minify: true,
        target: [...BROWSER_BUILD_TARGET],
        lib: { entry, name: '__forgeaxZstd', formats: ['iife'] },
      },
    });
    const output = Array.isArray(result) ? result[0] : result;
    if (output === undefined || !('output' in output))
      throw Error('Single HTML Zstd decoder was not emitted');
    const chunk = output.output.find((row) => row.type === 'chunk');
    if (chunk?.type !== 'chunk') throw Error('Single HTML Zstd decoder entry is missing');
    const license = await readFile(resolve(dirname(entry), '../LICENSE'), 'utf8');
    return `/* fzstd (MIT)\n${license.replaceAll('*/', '* /')}\n*/\n${chunk.code}`;
  })().catch((cause) => {
    zstdDecoderSource = undefined;
    throw cause;
  });
  return zstdDecoderSource;
}

async function prepareSingleHtmlStorage(
  resources: readonly SingleHtmlBundleArtifact[],
  digest: (bytes: Uint8Array) => string,
) {
  const unique: SingleHtmlBundleArtifact[] = [];
  const identities = new Map<string, number>();
  const resourceBodies = resources.map((resource) => {
    const key = digest(resource.bytes);
    let index = identities.get(key);
    if (index === undefined) {
      index = unique.length;
      unique.push(resource);
      identities.set(key, index);
    }
    return index;
  });
  const compressed: StoredBody[] = unique.map(({ bytes }) => {
    const gzip = gzipSync(bytes, { level: 9 });
    return gzip.byteLength < bytes.byteLength * 0.9 ? { bytes: gzip, encoding: 'gzip' } : { bytes };
  });
  const scripts = unique
    .map((resource, index) => ({ resource, index }))
    .filter(({ resource }) => /\.[cm]?js$/i.test(resource.path));
  const scriptBytes = scripts.reduce((sum, { resource }) => sum + resource.bytes.byteLength, 0);
  let decoder = '';
  let archive: StoredBody | undefined;
  if (scriptBytes >= 1024 * 1024 && scriptBytes <= 64 * 1024 * 1024) {
    const encoded = await compressZstd(
      Buffer.concat(scripts.map(({ resource }) => resource.bytes)),
      {
        level: 19,
      },
    );
    if (!encoded.ok) throw encoded.error;
    const independent = scripts.reduce(
      (sum, { index }) => sum + (compressed[index]?.bytes.byteLength ?? 0),
      0,
    );
    if (encoded.value.byteLength + 16384 < independent * 0.9) {
      decoder = await prepareZstdDecoderSource();
      archive = { bytes: encoded.value, encoding: 'zstd', decodedByteLength: scriptBytes };
    }
  }
  const bodies: StoredBody[] = archive === undefined ? [] : [archive];
  const locations = new Map<number, Omit<StoredResource, 'path' | 'mime'>>();
  if (archive !== undefined) {
    let offset = 0;
    for (const { resource, index } of scripts) {
      locations.set(index, {
        index: 0,
        encoding: 'zstd',
        decodedByteLength: scriptBytes,
        offset,
        length: resource.bytes.byteLength,
      });
      offset += resource.bytes.byteLength;
    }
  }
  for (const [index, resource] of unique.entries()) {
    if (locations.has(index)) continue;
    let stored = compressed[index];
    if (stored === undefined) throw Error('Single HTML storage body is missing');
    if (
      archive !== undefined &&
      /\.wasm$/i.test(resource.path) &&
      resource.bytes.byteLength >= 128 * 1024
    ) {
      const encoded = await compressZstd(resource.bytes, { level: 19 });
      if (!encoded.ok) throw encoded.error;
      if (encoded.value.byteLength < stored.bytes.byteLength * 0.9)
        stored = {
          bytes: encoded.value,
          encoding: 'zstd',
          decodedByteLength: resource.bytes.byteLength,
        };
    }
    locations.set(index, {
      index: bodies.length,
      ...(stored.encoding === undefined ? {} : { encoding: stored.encoding }),
      ...(stored.decodedByteLength === undefined
        ? {}
        : { decodedByteLength: stored.decodedByteLength }),
    });
    bodies.push(stored);
  }
  return {
    entries: resources.map((resource, index): StoredResource => {
      const location = locations.get(resourceBodies[index] ?? -1);
      if (location === undefined) throw Error('Single HTML resource location is missing');
      return {
        path: resource.path,
        mime: resource.mediaType,
        ...(resource.moduleLinks === undefined ? {} : { moduleLinks: resource.moduleLinks }),
        ...location,
      };
    }),
    bodies,
    decoder,
  };
}

export interface SingleHtmlPackageResult {
  readonly schemaVersion: '1.0.0';
  readonly format: typeof SINGLE_HTML_FORMAT;
  readonly target: 'file';
  readonly project: DistManifest['project'];
  readonly base: DistManifest['base'];
  readonly html: { readonly path: string; readonly bytes: number; readonly sha256: string };
  readonly checksumPath: string;
  readonly distManifestSha256: string;
  readonly embeddedAssets: number;
  readonly run: {
    readonly local: string;
    readonly shared: string;
  };
}

class SingleHtmlError extends Error implements CommandError {
  constructor(
    readonly code: string,
    readonly expected: string,
    readonly hint: string,
    readonly detail: Readonly<Record<string, unknown>>,
  ) {
    super(`${code}: ${hint}`);
    this.name = 'SingleHtmlError';
  }
}

function errorResult(
  code: string,
  expected: string,
  hint: string,
  detail: Readonly<Record<string, unknown>> = {},
): CommandResult<never> {
  return { ok: false, error: new SingleHtmlError(code, expected, hint, detail) };
}

function toErrorResult(
  cause: unknown,
  code: string,
  expected: string,
  hint: string,
): CommandResult<never> {
  if (cause instanceof SingleHtmlError) return { ok: false, error: cause };
  return errorResult(code, expected, hint, {
    reason: cause instanceof Error ? cause.message : String(cause),
  });
}

function normalizePath(value: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value.split(/[?#]/, 1)[0] ?? value);
  } catch {
    return undefined;
  }
  const normalized = decoded.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const segments = normalized.split('/');
  if (
    normalized.length === 0 ||
    segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')
  )
    return undefined;
  return normalized;
}

function safeScriptText(value: string): string {
  return value.replace(/<\/script/gi, '<\\/script');
}

function contentTypeForDataUri(value: string): string {
  const semicolon = value.indexOf(';');
  return semicolon < 0 ? value : value.slice(0, semicolon);
}

function dataUri(bytes: Uint8Array, type: string): string {
  return `data:${contentTypeForDataUri(type)};base64,${Buffer.from(bytes).toString('base64')}`;
}

interface Replacement {
  readonly start: number;
  readonly end: number;
  readonly value: string;
}

type ParsedElement = DefaultTreeAdapterTypes.Element;
type ParsedNode = DefaultTreeAdapterTypes.Node;
type ElementLocation = NonNullable<ParsedElement['sourceCodeLocation']>;
type LocatedElement = ParsedElement & {
  sourceCodeLocation: ElementLocation & {
    startTag: NonNullable<ElementLocation['startTag']>;
  };
};

function attributeValueRange(
  source: string,
  location: { readonly startOffset: number; readonly endOffset: number },
): { readonly startOffset: number; readonly endOffset: number } | undefined {
  const raw = source.slice(location.startOffset, location.endOffset);
  const equals = raw.indexOf('=');
  if (equals < 0) return undefined;
  let cursor = equals + 1;
  while (/\s/.test(raw[cursor] ?? '')) cursor += 1;
  const quote = raw[cursor] === '"' || raw[cursor] === "'" ? raw[cursor] : undefined;
  if (quote !== undefined) {
    const start = cursor + 1;
    const end = raw.lastIndexOf(quote);
    return end <= start
      ? undefined
      : { startOffset: location.startOffset + start, endOffset: location.startOffset + end };
  }
  return {
    startOffset: location.startOffset + cursor,
    endOffset: location.endOffset,
  };
}

function hasSourceTag(node: ParsedNode): node is LocatedElement {
  return defaultTreeAdapter.isElementNode(node) && node.sourceCodeLocation?.startTag !== undefined;
}

function locatedElements(source: string): readonly LocatedElement[] {
  const elements: LocatedElement[] = [];
  function visit(node: ParsedNode): void {
    if (hasSourceTag(node)) elements.push(node);
    if ('childNodes' in node) for (const child of node.childNodes) visit(child);
  }
  visit(parse(source, { sourceCodeLocationInfo: true }));
  return elements;
}

function attributeValue(element: ParsedElement, name: string): string | undefined {
  return element.attrs.find((candidate) => candidate.name.toLowerCase() === name)?.value;
}

function isModuleScript(element: ParsedElement): boolean {
  return (
    element.tagName.toLowerCase() === 'script' &&
    attributeValue(element, 'type')?.toLowerCase() === 'module'
  );
}

function hasLinkRel(element: ParsedElement, rel: 'stylesheet' | 'modulepreload'): boolean {
  return (
    element.tagName.toLowerCase() === 'link' &&
    attributeValue(element, 'rel')?.toLowerCase().split(/\s+/).includes(rel) === true
  );
}

function resourceForPath(
  path: string | undefined,
  resources: ReadonlyMap<string, SingleHtmlBundleArtifact>,
): SingleHtmlBundleArtifact | undefined {
  const lookup = path === undefined ? undefined : normalizePath(path);
  if (lookup === undefined) return undefined;
  const direct = resources.get(lookup);
  if (direct !== undefined) return direct;
  const suffix = `/${lookup}`;
  let match: SingleHtmlBundleArtifact | undefined;
  for (const [candidate, resource] of resources) {
    if (!candidate.endsWith(suffix)) continue;
    if (match !== undefined) return undefined;
    match = resource;
  }
  return match;
}

function resourcePath(reference: string, basePath: string): string | undefined {
  try {
    return normalizePath(new URL(reference, `https://forgeax.invalid/${basePath}`).pathname);
  } catch {
    return undefined;
  }
}

function applyReplacements(source: string, replacements: readonly Replacement[]): string {
  const unique = new Map<string, Replacement>();
  for (const replacement of replacements)
    unique.set(`${replacement.start}:${replacement.end}`, replacement);
  const ordered = [...unique.values()].sort((left, right) => left.start - right.start);
  for (let index = 1; index < ordered.length; index += 1) {
    const previous = ordered[index - 1];
    const current = ordered[index];
    if (previous !== undefined && current !== undefined && previous.end > current.start)
      throw new Error(
        `single-html AST replacements overlap (${previous.start}:${previous.end} and ${current.start}:${current.end})`,
      );
  }
  return ordered
    .reverse()
    .reduce(
      (value, replacement) =>
        value.slice(0, replacement.start) + replacement.value + value.slice(replacement.end),
      source,
    );
}

function inlineCss(
  css: string,
  cssPath: string,
  resources: ReadonlyMap<string, SingleHtmlBundleArtifact>,
): CommandResult<string> {
  const replacements: Replacement[] = [];
  const pattern = /url\(\s*(["']?)(.*?)\1\s*\)/gi;
  for (;;) {
    const match = pattern.exec(css);
    if (match === null) break;
    const reference = match[2]?.trim();
    if (
      reference === undefined ||
      reference.length === 0 ||
      reference.startsWith('data:') ||
      reference.startsWith('#')
    )
      continue;
    if (/^(?:https?:|blob:)/i.test(reference))
      return errorResult(
        'single-html-css-external-resource',
        'CSS URL references to be embedded or data/blob URLs',
        'Move the CSS resource into the verified dist closure before packaging.',
        { cssPath, reference },
      );
    const path = resourcePath(reference, cssPath);
    const resource = resourceForPath(path, resources);
    if (resource === undefined)
      return errorResult(
        'single-html-css-asset-missing',
        'every local CSS URL to resolve to an embedded dist artifact',
        'Add the referenced asset to the project asset closure and rebuild.',
        { cssPath, reference, path: path ?? null },
      );
    replacements.push({
      start: match.index,
      end: match.index + match[0].length,
      value: `url(${dataUri(resource.bytes, resource.mediaType)})`,
    });
  }
  return { ok: true, value: applyReplacements(css, replacements) };
}

type SingleHtmlEntry = { readonly kind: 'source' | 'file'; readonly value: string };
function collectEntrySource(html: string, distRoot: string): CommandResult<SingleHtmlEntry> {
  const entries = locatedElements(html).filter(isModuleScript);
  const external = entries.filter((element) => attributeValue(element, 'src') !== undefined);
  const inline = entries.filter((element) => attributeValue(element, 'src') === undefined);
  if (external.length === 0 && inline.length === 0)
    return errorResult(
      'single-html-entry-missing',
      'production index.html to contain one module entry',
      'Rebuild the game with a module entry in its generated host.',
    );
  if (inline.length > 1 || (inline.length > 0 && external.length > 0))
    return errorResult(
      'single-html-entry-ambiguous',
      'production index.html to contain local module entries or one inline entry',
      'Keep inline startup code in one entry, or use ordered local production modules.',
      { external: external.length, inline: inline.length },
    );
  if (external.length > 1) {
    const imports: string[] = [];
    for (const element of external) {
      const src = attributeValue(element, 'src');
      const path =
        src === undefined || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(src)
          ? undefined
          : normalizePath(src);
      if (path === undefined)
        return errorResult(
          'single-html-entry-external',
          'every module entry to be a project-local dist artifact',
          'Rebuild the generated host with local production modules.',
          { src: src ?? null },
        );
      imports.push(`import ${JSON.stringify(resolve(distRoot, path))};`);
    }
    // A single module graph preserves document order and evaluates shared dependencies once.
    return { ok: true, value: { kind: 'source', value: imports.join('\n') } };
  }
  const element = external[0] ?? inline[0];
  if (element === undefined) throw new Error('single-html entry selection was unexpectedly empty');
  const src = attributeValue(element, 'src');
  if (src === undefined) {
    const { startTag, endTag } = element.sourceCodeLocation;
    return {
      ok: true,
      value: {
        kind: 'source',
        value: html.slice(startTag.endOffset, endTag?.startOffset ?? startTag.endOffset),
      },
    };
  }
  if (/^(?:https?:|file:|data:|blob:)/i.test(src))
    return errorResult(
      'single-html-entry-external',
      'the module entry to be a project-local dist artifact',
      'Rebuild the game so the generated host points at a local production module.',
      { src },
    );
  return { ok: true, value: { kind: 'file', value: src } };
}

const singleHtmlViteOptions = {
  configFile: false,
  base: './',
  logLevel: 'error',
  worker: { format: 'es' },
  build: {
    write: false,
    target: [...BROWSER_BUILD_TARGET] as string[],
    minify: true,
    assetsInlineLimit: 0,
    rolldownOptions: {
      preserveEntrySignatures: 'strict',
    },
  },
} as const;

function bundleFiles(output: Awaited<ReturnType<typeof viteBuild>>): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  for (const result of Array.isArray(output) ? output : [output]) {
    if (!('output' in result)) throw new TypeError('single-html requires a completed Vite build');
    for (const file of result.output) {
      const source = file.type === 'chunk' ? file.code : file.source;
      files.set(file.fileName, typeof source === 'string' ? Buffer.from(source) : source);
    }
  }
  return files;
}

/** Vite copies public inputs before writing emitted files, outside its bundle output. */
async function includePublicFiles(directory: string, files: Map<string, Uint8Array>, prefix = '') {
  const names = await readdir(directory).catch((cause: NodeJS.ErrnoException) => {
    if (!prefix && (cause.code === 'ENOENT' || cause.code === 'ENOTDIR')) return [];
    throw cause;
  });
  for (const name of names.sort()) {
    const path = resolve(directory, name);
    const output = prefix + name;
    if ((await stat(path)).isDirectory()) await includePublicFiles(path, files, `${output}/`);
    else if (!files.has(output)) files.set(output, await readFile(path));
  }
}

function isPreloadHelperSource(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const path = value.split(/[?#]/, 1)[0] ?? value;
  const name = path.slice(path.lastIndexOf('/') + 1);
  return name.startsWith('preload-helper-') && name.endsWith('.js');
}

function isLocalChunkImport(source: {
  readonly type?: string;
  readonly value?: unknown;
  readonly expressions?: readonly unknown[];
  readonly quasis?: readonly {
    readonly value: { readonly cooked?: string | null; readonly raw: string };
  }[];
}): boolean {
  const value =
    source.type === 'TemplateLiteral' && source.expressions?.length === 0
      ? (source.quasis?.[0]?.value.cooked ?? source.quasis?.[0]?.value.raw)
      : source.value;
  return typeof value === 'string' && /^(?:\.{1,2}\/|\/)/.test(value);
}

interface StaticImportSource {
  readonly type?: string;
  readonly expressions?: readonly unknown[];
  readonly start: number;
  readonly end: number;
  readonly value?: unknown;
}

function isStaticImportSource(source: unknown): source is StaticImportSource {
  if (typeof source !== 'object' || source === null) return false;
  const candidate = source as StaticImportSource;
  return (
    candidate.type === 'Literal' ||
    candidate.type === 'StringLiteral' ||
    (candidate.type === 'TemplateLiteral' && candidate.expressions?.length === 0)
  );
}

type SingleHtmlProgram = ReturnType<typeof parseAst>;

function preloadDependencyReplacements(code: string): Replacement[] {
  const fileName = resolve('forgeax-single-html-input.js');
  const source = ts.createSourceFile(
    fileName,
    code,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const options: ts.CompilerOptions = { allowJs: true, noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (path) => (resolve(path) === fileName ? source : undefined);
  const checker = ts.createProgram([fileName], options, host).getTypeChecker();
  const bindings = new Set<ts.Symbol>();
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !isPreloadHelperSource(statement.moduleSpecifier.text)
    )
      continue;
    const imports = statement.importClause?.namedBindings;
    if (imports === undefined || !ts.isNamedImports(imports)) continue;
    for (const specifier of imports.elements) {
      const symbol = checker.getSymbolAtLocation(specifier.name);
      if (symbol !== undefined) bindings.add(symbol);
    }
  }
  const replacements: Replacement[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const symbol = checker.getSymbolAtLocation(node.expression);
      const dependencies = node.arguments[1];
      if (symbol !== undefined && bindings.has(symbol) && dependencies !== undefined)
        replacements.push({
          start: dependencies.getStart(source),
          end: dependencies.end,
          value: 'void 0',
        });
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return replacements;
}

function runtimeImport(start: number): Replacement {
  return { start, end: start + 'import'.length, value: 'globalThis.__forgeaxImport' };
}

function dynamicImportReplacements(
  program: SingleHtmlProgram,
  beforeBundling: boolean,
  replacements: Replacement[] = [],
): readonly Replacement[] {
  new Visitor({
    ImportExpression(node) {
      // Keep local chunk imports until the bundler has linked them.
      if (!beforeBundling || !isLocalChunkImport(node.source))
        replacements.push(runtimeImport(node.start));
    },
  }).visit(program);
  return replacements;
}

function programReplacements(program: SingleHtmlProgram, code: string): readonly Replacement[] {
  const hasPreloadImport = program.body.some(
    (node) => node.type === 'ImportDeclaration' && isPreloadHelperSource(node.source.value),
  );
  // Minified imports can share a name with unrelated nested functions. Resolve
  // their lexical symbols instead of rewriting every same-spelled call.
  return dynamicImportReplacements(
    program,
    true,
    hasPreloadImport ? preloadDependencyReplacements(code) : [],
  );
}

function residualImportStart(code: string): number | undefined {
  let residualStart: number | undefined;
  new Visitor({
    ImportExpression(node) {
      residualStart ??= node.start;
    },
  }).visit(parseAst(code));
  return residualStart;
}

function isJavaScriptOutputAsset(fileName: string): boolean {
  return /\.(?:c?js|mjs)$/i.test(fileName);
}

function isRelativeStaticModuleSource(source: unknown): boolean {
  if (!isStaticImportSource(source)) return false;
  return typeof source.value === 'string' && /^(?:\.\/|\.\.\/)/.test(source.value);
}

function hasStaticJavaScriptImports(code: string): boolean {
  let found = false;
  try {
    new Visitor({
      ImportDeclaration(node) {
        if (isRelativeStaticModuleSource(node.source)) found = true;
      },
      ExportNamedDeclaration(node) {
        if (isRelativeStaticModuleSource(node.source)) found = true;
      },
      ExportAllDeclaration(node) {
        if (isRelativeStaticModuleSource(node.source)) found = true;
      },
    }).visit(parseAst(code));
  } catch {
    return false;
  }
  return found;
}

const GENERATED_GRAPH_DIRECTORY = 'generated/';

type StaticGraphNamespace = 'raw' | 'generated';

type StaticGraphArtifactIndex = ReadonlyMap<string, SingleHtmlBundleArtifact>;
type StaticGraphAddress = { readonly namespace: StaticGraphNamespace; readonly path: string };

function graphAddress(path: string): StaticGraphAddress {
  return path.startsWith(GENERATED_PREFIX)
    ? { namespace: 'generated', path: path.slice(GENERATED_PREFIX.length) }
    : { namespace: 'raw', path };
}

function graphEntry(path: string): string {
  const address = graphAddress(path);
  return `${address.namespace}/${address.path}`;
}

function graphAddressFromId(root: string, id: string): StaticGraphAddress | undefined {
  const relativeId = relative(root, id).split(sep).join('/');
  const split = relativeId.indexOf('/');
  if (split < 0) return undefined;
  const namespace = relativeId.slice(0, split);
  return namespace === 'raw' || namespace === 'generated'
    ? { namespace, path: relativeId.slice(split + 1) }
    : undefined;
}

function resolveStaticGraphImport(
  source: string,
  importerNamespace: StaticGraphNamespace,
  importerPath: string,
  index: StaticGraphArtifactIndex,
): StaticGraphAddress | undefined {
  if (!/^(?:\.\/|\.\.\/)/.test(source)) return undefined;
  const path = resourcePath(source, importerPath);
  if (path === undefined) return undefined;
  if (path.startsWith(GENERATED_PREFIX) && importerNamespace === 'raw') return undefined;
  const sameNamespace = { namespace: importerNamespace, path };
  if (index.has(embeddedStaticGraphPath(sameNamespace))) return sameNamespace;
  // A generated bootstrap is emitted in the generated namespace, but its
  // project-relative loader can remain a raw dist artifact. Resolve that
  // cross-namespace edge by canonical path only; never fall back to a
  // basename or suffix match.
  if (importerNamespace === 'generated' && !path.startsWith(GENERATED_PREFIX) && index.has(path))
    return { namespace: 'raw', path };
  return undefined;
}

function embeddedStaticGraphPath(target: StaticGraphAddress): string {
  return target.namespace === 'generated' ? `${GENERATED_PREFIX}${target.path}` : target.path;
}

function staticGraphResolverPlugin(graphRoot: string, index: StaticGraphArtifactIndex): Plugin {
  return {
    name: 'forgeax-single-html-static-graph-resolver',
    enforce: 'pre',
    resolveId(source, importer) {
      if (importer === undefined) return null;
      const address = graphAddressFromId(graphRoot, importer);
      if (address === undefined) return null;
      const target = resolveStaticGraphImport(source, address.namespace, address.path, index);
      if (target === undefined) return null;
      return resolve(graphRoot, target.namespace, target.path);
    },
  };
}

function isEmbeddedImportCall(callee: ESTree.CallExpression['callee']): boolean {
  return (
    callee.type === 'MemberExpression' &&
    !callee.computed &&
    callee.object.type === 'Identifier' &&
    callee.object.name === 'globalThis' &&
    callee.property.type === 'Identifier' &&
    callee.property.name === '__forgeaxImport'
  );
}

function tryParseAst(code: string): SingleHtmlProgram | undefined {
  try {
    return parseAst(code);
  } catch {
    return undefined;
  }
}

function staticGraphImporterPlugin(graphRoot: string, index: StaticGraphArtifactIndex): Plugin {
  return {
    name: 'forgeax-single-html-static-graph-importer',
    enforce: 'pre',
    transform(code, id) {
      const sourcePath = id.split(/[?#]/, 1)[0] ?? id;
      const address = graphAddressFromId(graphRoot, sourcePath);
      if (address === undefined) return null;
      const program = tryParseAst(code);
      if (program === undefined) return null;
      const replacements: Replacement[] = [];
      const replacementFor = (source: unknown): Replacement | undefined => {
        if (!isStaticImportSource(source) || typeof source.value !== 'string') return undefined;
        const target = resolveStaticGraphImport(
          source.value,
          address.namespace,
          address.path,
          index,
        );
        if (target === undefined) return undefined;
        return {
          start: source.start,
          end: source.end,
          value: JSON.stringify(embeddedStaticGraphPath(target)),
        };
      };
      new Visitor({
        ImportExpression(node) {
          const replacement = replacementFor(node.source);
          if (replacement !== undefined) replacements.push(runtimeImport(node.start), replacement);
        },
        CallExpression(node) {
          if (!isEmbeddedImportCall(node.callee)) return;
          const replacement = replacementFor(node.arguments[0]);
          if (replacement !== undefined) replacements.push(replacement);
        },
      }).visit(program);
      return replacements.length === 0 ? null : applyReplacements(code, replacements);
    },
  };
}

function duplicateResource(path: string) {
  return errorResult(
    'single-html-asset-duplicate',
    'embedded resource paths to be unique',
    'Repair the generated bundle path collision before packaging.',
    { path },
  );
}

async function closeStaticJavaScriptGraphs(
  temporaryRoot: string,
  initial: readonly SingleHtmlBundleArtifact[],
): Promise<CommandResult<Map<string, SingleHtmlBundleArtifact>>> {
  const artifacts = new Map<string, SingleHtmlBundleArtifact>();
  for (const artifact of initial) {
    if (artifacts.has(artifact.path)) return duplicateResource(artifact.path);
    artifacts.set(artifact.path, artifact);
  }
  const candidates = [...artifacts.values()].filter(
    (artifact) =>
      isJavaScriptOutputAsset(artifact.path) && artifact.path.startsWith(GENERATED_PREFIX),
  );
  const candidate = candidates[0];
  if (
    candidate === undefined ||
    !candidates.some((artifact) =>
      hasStaticJavaScriptImports(Buffer.from(artifact.bytes).toString('utf8')),
    )
  )
    return { ok: true, value: artifacts };

  {
    const graphRoot = resolve(temporaryRoot, 'static-graph');
    const outputRoot = resolve(graphRoot, 'out');
    await mkdir(graphRoot, { recursive: true });
    for (const artifact of artifacts.values()) {
      const destination = resolve(graphRoot, graphEntry(artifact.path));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, artifact.bytes);
    }
    const entryNames = new Map(
      candidates.map((artifact) => {
        const entry = graphEntry(artifact.path);
        return [resolve(graphRoot, entry), entry];
      }),
    );
    let output: Map<string, Uint8Array>;
    try {
      output = bundleFiles(
        await viteBuild({
          ...singleHtmlViteOptions,
          root: graphRoot,
          plugins: [
            ...(['raw', 'generated'] as const).map((namespace) =>
              prebuiltWorkerPlugin(
                resolve(graphRoot, namespace),
                (path) => {
                  if (!artifacts.has(`${GENERATED_PREFIX}${path}`))
                    throw new Error(
                      `single-html Worker entry is outside the prepared closure: ${path}`,
                    );
                  return `forgeax-resource:///${GENERATED_PREFIX}${path}`;
                },
                false,
              ),
            ),
            staticGraphResolverPlugin(graphRoot, artifacts),
            staticGraphImporterPlugin(graphRoot, artifacts),
            singleHtmlBundlePlugin(GENERATED_GRAPH_DIRECTORY),
          ],
          build: {
            ...singleHtmlViteOptions.build,
            outDir: outputRoot,
            rolldownOptions: {
              ...singleHtmlViteOptions.build.rolldownOptions,
              input: [...entryNames.keys()],
              output: {
                entryFileNames: (chunk) =>
                  entryNames.get(chunk.facadeModuleId ?? '') ??
                  `${GENERATED_GRAPH_DIRECTORY}assets/[name]-[hash].mjs`,
                chunkFileNames: `${GENERATED_GRAPH_DIRECTORY}assets/[name]-[hash].mjs`,
                assetFileNames: `${GENERATED_GRAPH_DIRECTORY}assets/[name]-[hash][extname]`,
              },
            },
          },
        }),
      );
    } catch (cause) {
      return toErrorResult(
        cause,
        'single-html-static-graph-failed',
        'the emitted JavaScript artifacts to retain one shared native module graph',
        'Repair the generated JavaScript graph or inspect the bundler diagnostic before packaging.',
      );
    }

    const outputRelativePaths = [...output.keys()].sort();
    if (!output.has(graphEntry(candidate.path)))
      return errorResult(
        'single-html-static-graph-entry-missing',
        'the static graph bundler to emit the original artifact path',
        'Inspect the generated static graph output and preserve its artifact entry.',
        { path: candidate.path, outputPaths: outputRelativePaths },
      );
    for (const [outputPath, bytes] of output) {
      if (!outputPath.startsWith(GENERATED_GRAPH_DIRECTORY))
        return errorResult(
          'single-html-static-graph-namespace-missing',
          'static graph output paths to retain their source namespace',
          'Inspect the static graph bundler output and preserve its raw/generated namespace.',
          { path: candidate.path, outputPath },
        );
      const canonicalOutputPath = outputPath.slice(GENERATED_GRAPH_DIRECTORY.length);
      const embeddedPath = `${GENERATED_PREFIX}${canonicalOutputPath}`;
      const previous = artifacts.get(embeddedPath);
      artifacts.set(embeddedPath, {
        path: embeddedPath,
        bytes,
        mediaType: previous?.mediaType ?? mediaType(canonicalOutputPath),
      });
    }
    return { ok: true, value: artifacts };
  }
}

function singleHtmlBundlePlugin(outputPrefix = ''): Plugin {
  return {
    name: 'forgeax-single-html-bundle-runtime',
    enforce: 'post',
    transform: {
      order: 'post',
      handler(code) {
        const program = tryParseAst(code);
        if (program === undefined) return null;
        const replacements = programReplacements(program, code);
        return replacements.length === 0 ? null : applyReplacements(code, replacements);
      },
    },
    generateBundle(_outputOptions, bundle) {
      for (const output of Object.values(bundle)) {
        if (
          output.type === 'asset' &&
          (!isJavaScriptOutputAsset(output.fileName) || output.source === undefined)
        )
          continue;
        const source = output.type === 'chunk' ? output.code : output.source;
        const code = typeof source === 'string' ? source : Buffer.from(source).toString('utf8');
        const rewritten = applyReplacements(code, dynamicImportReplacements(parseAst(code), false));
        if (output.type === 'chunk') output.code = rewritten;
        else output.source = rewritten;
        const residualStart = residualImportStart(rewritten);
        if (residualStart !== undefined)
          this.error(
            `single-html bundle left a native dynamic import in ${output.fileName} at ${residualStart}`,
          );
      }
    },
    resolveFileUrl: ({ fileName }) => {
      const path = fileName.startsWith(outputPrefix)
        ? fileName.slice(outputPrefix.length)
        : fileName;
      return JSON.stringify(`${GENERATED_PREFIX}${path}`);
    },
  };
}

function staticSpecifier(source: ESTree.Expression | ESTree.SpreadElement | undefined) {
  if (source?.type === 'Literal') return source.value;
  if (source?.type === 'TemplateLiteral' && source.expressions.length === 0)
    return source.quasis[0]?.value.cooked;
  return undefined;
}

function localModuleUrl(argument: ESTree.Expression | ESTree.SpreadElement, importer: string) {
  const url = workerUrlExpression(argument);
  if (url === undefined) return undefined;
  const source = url.arguments[0],
    base = url.arguments[1];
  const specifier = staticSpecifier(source);
  if (typeof specifier !== 'string' || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(specifier))
    return undefined;
  if (!isImportMetaUrl(base)) return undefined;
  const path = resourcePath(specifier, importer);
  return path === undefined || source === undefined ? undefined : { url, source, path };
}

/** Publish prebuilt Worker and Pack entries into the compiler graph of their consumers. */
function prebuiltWorkerPlugin(
  distRoot: string,
  entryUrl: (path: string, emit: (id: string, fileName: string) => void) => string,
  rewriteImports = true,
): Plugin {
  return {
    name: 'forgeax-single-html-prebuilt-workers',
    enforce: 'pre',
    transform(code, id) {
      const importer = relative(distRoot, id.split(/[?#]/, 1)[0] ?? id)
        .split(sep)
        .join('/');
      if (importer.startsWith('../') || !isJavaScriptOutputAsset(importer)) return null;
      const program = tryParseAst(code);
      if (program === undefined) return null;
      const emitChunk = (id: string, fileName: string) => {
        this.emitFile({ type: 'chunk', id, fileName, preserveSignature: 'strict' });
      };
      const handledUrls = new Set<number>();
      const replacements: Replacement[] = [];
      const rewritePackEntry = (
        node: Extract<ESTree.Expression, { type: 'Literal' | 'TemplateLiteral' }>,
      ) => {
        const specifier = staticSpecifier(node);
        if (typeof specifier !== 'string' || !specifier.startsWith(staticPackEntryUrlPrefix))
          return;
        const path = normalizePath(specifier.slice(staticPackEntryUrlPrefix.length));
        if (path === undefined) throw new Error('Invalid static Pack entry URL');
        replacements.push({
          start: node.start,
          end: node.end,
          value: JSON.stringify(entryUrl(path, emitChunk)),
        });
      };
      new Visitor({
        Literal: rewritePackEntry,
        TemplateLiteral: rewritePackEntry,
        CallExpression(node) {
          if (!rewriteImports) return;
          if (!isEmbeddedImportCall(node.callee)) return;
          const source = node.arguments[0];
          const specifier = staticSpecifier(source);
          if (typeof specifier !== 'string' || !/^(?:\.\/|\.\.\/)/.test(specifier)) return;
          const path = resourcePath(specifier, importer);
          if (path !== undefined && source !== undefined)
            replacements.push({
              start: source.start,
              end: source.end,
              value: JSON.stringify(`forgeax-resource:///${path}`),
            });
        },
        NewExpression(node) {
          const worker =
            node.callee.type === 'Identifier' &&
            ['Worker', 'SharedWorker'].includes(node.callee.name);
          const argument = worker ? node.arguments[0] : node;
          if (argument === undefined) return;
          const target = localModuleUrl(argument, importer);
          if (target === undefined || handledUrls.has(target.url.start)) return;
          if (!worker && !isJavaScriptOutputAsset(target.path)) return;
          handledUrls.add(target.url.start);
          const generated = entryUrl(target.path, emitChunk);
          const source = worker ? argument : target.source;
          replacements.push({
            start: source.start,
            end: source.end,
            value: JSON.stringify(worker ? generated : `forgeax-resource:///${target.path}`),
          });
        },
      }).visit(program);
      return replacements.length === 0 ? null : applyReplacements(code, replacements);
    },
  };
}

export async function bundleSingleHtmlEntry(
  distRootInput: string,
  indexHtml: string,
  projectRoot?: string,
): Promise<CommandResult<SingleHtmlBundle>> {
  const distRoot = await realpath(resolve(distRootInput));
  const selected = collectEntrySource(indexHtml, distRoot);
  if (!selected.ok) return selected;
  const { kind, value: source } = selected.value;
  const entryPath = kind === 'file' ? normalizePath(source) : undefined;
  const temporaryRoot = await mkdtemp(resolve(tmpdir(), 'forgeax-single-html-bundle-'));
  try {
    let inputPath: string | undefined;
    if (entryPath !== undefined) {
      const candidate = resolve(distRoot, entryPath);
      try {
        const candidateInfo = await stat(candidate);
        if (candidateInfo.isFile()) inputPath = candidate;
      } catch {
        // A missing path is reported by Vite below as a bundle failure; keep
        // inline source handling deterministic rather than guessing from text.
      }
    }
    if (inputPath === undefined) {
      inputPath = resolve(temporaryRoot, 'inline-entry.mjs');
      await writeFile(inputPath, source, 'utf8');
    }
    const outputRoot = resolve(temporaryRoot, 'dist');
    const resolver: Plugin | undefined =
      projectRoot === undefined
        ? undefined
        : await createEngineWorkspaceResolverForProject(projectRoot);
    const workers = new Set<string>();
    inputPath = await realpath(inputPath);
    const output = bundleFiles(
      await viteBuild({
        ...singleHtmlViteOptions,
        root: distRoot,
        plugins: [
          prebuiltWorkerPlugin(distRoot, (path, emit) => {
            if (!workers.has(path)) {
              workers.add(path);
              emit(resolve(distRoot, path), path);
            }
            return `forgeax-resource:///${GENERATED_PREFIX}${path}`;
          }),
          singleHtmlBundlePlugin(),
          ...(resolver === undefined ? [] : [resolver]),
        ],
        experimental: {
          renderBuiltUrl: (filename: string) =>
            `forgeax-resource:///${GENERATED_PREFIX}${filename}`,
        },
        build: {
          ...singleHtmlViteOptions.build,
          outDir: outputRoot,
          sourcemap: false,
          modulePreload: false,
          rolldownOptions: {
            ...singleHtmlViteOptions.build.rolldownOptions,
            input: inputPath,
            output: {
              entryFileNames: 'entry.mjs',
              chunkFileNames: 'assets/[name]-[hash].mjs',
              assetFileNames: 'assets/[name]-[hash][extname]',
            },
          },
        },
      }),
    );
    const entry = 'entry.mjs';
    const entryBytes = output.get(entry);
    if (entryBytes === undefined)
      return errorResult(
        'single-html-bundle-entry-missing',
        'Vite to emit exactly one entry.mjs',
        'Inspect the production entry and the single-html bundler output.',
        { outputRoot, paths: [...output.keys()].sort() },
      );
    await includePublicFiles(resolve(distRoot, 'public'), output);
    output.delete(entry);
    return completeCommand({
      entrySource: Buffer.from(entryBytes).toString('utf8'),
      artifacts: [...output].map(([path, bytes]) => ({
        path: `${GENERATED_PREFIX}${path}`,
        bytes,
        mediaType: mediaType(path),
      })),
    });
  } catch (cause) {
    return toErrorResult(
      cause,
      'single-html-bundle-failed',
      'the production main and Worker entries to converge into one shared module graph',
      'Repair the production entry or inspect the Vite/Rolldown diagnostic before packaging.',
    );
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
}

function workerBootstrapSource(): string {
  const runtime = workerRuntimeSource();
  return `const __forgeaxQueuedMessages=[],__forgeaxPendingRequests=new Map(),__forgeaxForwardedRequests=new Map();let __forgeaxWorkerStarted=false,__forgeaxWorkerReady=false,__forgeaxNextRequest=0;
const __forgeaxReplay=(e)=>globalThis.dispatchEvent(new MessageEvent('message',{data:e.data,ports:e.ports,origin:e.origin,lastEventId:e.lastEventId}));
const __forgeaxRequestResource=(path,kind)=>new Promise((resolve,reject)=>{const requestId=String(++__forgeaxNextRequest);__forgeaxPendingRequests.set(requestId,{resolve,reject});try{globalThis.postMessage({__forgeaxResourceRequest:{requestId,path:String(path),kind:String(kind)}});}catch(cause){__forgeaxPendingRequests.delete(requestId);reject(cause);}});
const __forgeaxForwardRequest=(r,worker,token)=>{const requestId='f:'+token+':'+String(r.requestId);__forgeaxForwardedRequests.set(requestId,{worker,requestId:String(r.requestId)});globalThis.postMessage({__forgeaxResourceRequest:{requestId,path:String(r.path),kind:String(r.kind)}});};
const __forgeaxForwardTelemetry=(v)=>{try{globalThis.postMessage(v);}catch{}};
const __forgeaxHandleResponse=(response)=>{const id=String(response.requestId),pending=__forgeaxPendingRequests.get(id);if(pending!==undefined){__forgeaxPendingRequests.delete(id);pending.resolve(response);return true;}const fwd=__forgeaxForwardedRequests.get(id);if(fwd!==undefined){__forgeaxForwardedRequests.delete(id);const msg={...response,requestId:fwd.requestId};try{fwd.worker.postMessage({__forgeaxResourceResponse:msg},msg.data instanceof ArrayBuffer?[msg.data]:[]);}catch{}return true;}return false;};
const __forgeaxStart=async(init)=>{await (${runtime})(init,__forgeaxRequestResource,__forgeaxForwardRequest,__forgeaxForwardTelemetry);__forgeaxWorkerReady=true;for(const e of __forgeaxQueuedMessages.splice(0))__forgeaxReplay(e);};
globalThis.addEventListener('message',(e)=>{const res=e.data?.__forgeaxResourceResponse;if(res!==undefined){if(__forgeaxHandleResponse(res))e.stopImmediatePropagation?.();return;}const init=e.data?.__forgeaxWorkerInit;if(init!==undefined){e.stopImmediatePropagation?.();if(!__forgeaxWorkerStarted){__forgeaxWorkerStarted=true;void __forgeaxStart(init);}return;}if(!__forgeaxWorkerReady){e.stopImmediatePropagation?.();__forgeaxQueuedMessages.push({data:e.data,ports:[...e.ports],origin:e.origin,lastEventId:e.lastEventId});}},{capture:true});`;
}

function workerRuntimeSource(): string {
  return `(async (init, requestResource, forwardRequest, forwardTelemetry) => {
globalThis.process??={env:{},versions:{},platform:'browser',argv:[]};
const nativeURL=globalThis.URL,nativeFetch=globalThis.fetch?.bind(globalThis),nativePostMessage=globalThis.postMessage?.bind(globalThis),nativeWorker=globalThis.Worker,sourcePath=String(init.sourcePath??''),bootstrapURL=String(init.bootstrapURL??'');
const normalize=(v)=>{try{return decodeURIComponent(String(v).split(/[?#]/,1)[0]).replaceAll('\\\\','/').replace(/^\\/+/, '');}catch{return undefined;}};
const withoutBundle=(v)=>String(v).replace(/^__forgeax-bundle\\//,'');
const resolveInput=(v)=>{try{const raw=String(v);if(raw.startsWith('__forgeax-bundle/'))return {kind:'resource',path:raw,url:new nativeURL('forgeax-resource:///'+raw)};const url=v instanceof nativeURL?v:new nativeURL(raw,'https://forgeax.invalid/'+sourcePath);if(url.protocol==='data:'||url.protocol==='blob:')return {kind:'native',url};if((url.protocol==='http:'||url.protocol==='https:')&&/^[a-z][a-z0-9+.-]*:/i.test(raw))return {kind:'external',url};const path=normalize(url.pathname);return path===undefined?{kind:'missing',url}:{kind:'resource',path,url};}catch{return {kind:'missing'};}};
const resourceURL=(v)=>{try{const url=new nativeURL(String(v),'https://forgeax.invalid/'+sourcePath);if(url.protocol!=='http:'&&url.protocol!=='https:')return url;const path=normalize(url.pathname);return path===undefined?url:new nativeURL('forgeax-resource:///'+withoutBundle(path));}catch{return new nativeURL(String(v),'https://forgeax.invalid/'+sourcePath);}};
globalThis.URL=class extends nativeURL{constructor(input,base){if(base!==undefined&&/^(?:blob:|data:)/i.test(String(base))&&!/^[a-z][a-z0-9+.-]*:/i.test(String(input))){super(resourceURL(input));return;}super(input,base);}};
const emit=(m)=>{try{nativePostMessage?.(m);}catch{}};
const note=(kind,specifier)=>emit({__forgeaxResourceMiss:{kind,specifier:String(specifier)}}),noteHit=()=>emit({__forgeaxResourceHit:1}),noteExternal=(kind,specifier)=>emit({__forgeaxExternalRequest:{kind,specifier:String(specifier)}});
const load=async(v,kind)=>{const r=resolveInput(v);if(r.kind==='native')return {native:true,url:r.url};if(r.kind==='external'){noteExternal(kind,v);throw new TypeError('forgeax single-html external resource blocked');}if(r.kind!=='resource'){note(kind,v);throw new TypeError('forgeax single-html worker resource miss');}const res=await requestResource(r.path,kind);if(res?.ok!==true){note(kind,v);throw new TypeError('forgeax single-html worker resource miss');}noteHit();return {native:false,path:res.path??r.path,data:new Uint8Array(res.data),moduleLinks:res.moduleLinks??[],mime:res.mime??'application/octet-stream'};};
if(typeof nativeFetch==='function')globalThis.fetch=(input,init)=>load(input,'fetch').then((v)=>v.native?nativeFetch(v.url,init):new Response(v.data,{status:200,headers:{'Content-Type':v.mime}}));
const moduleURL=(${singleHtmlModuleLoaderSource()})(path=>load('forgeax-resource:///'+path,'import'),source=>nativeURL.createObjectURL(new Blob([source],{type:'text/javascript'})));
globalThis.__forgeaxImport=async(v)=>{const r=resolveInput(v);if(r.kind==='native')return import(r.url);if(r.kind!=='resource'){await load(v,'import');throw new TypeError('forgeax single-html module unavailable');}return import(await moduleURL(r.path));};
let childToken=0;
const attachWorker=(w)=>{const token=String(++childToken);w.addEventListener('message',(e)=>{if(e.data?.__forgeaxResourceRequest!==undefined){forwardRequest(e.data.__forgeaxResourceRequest,w,token);e.stopImmediatePropagation?.();return;}if(e.data?.__forgeaxResourceMiss||e.data?.__forgeaxResourceHit||e.data?.__forgeaxExternalRequest){forwardTelemetry(e.data);e.stopImmediatePropagation?.();}},{capture:true});return w;};
const nativeWorkerURL=(i)=>{try{return /^(?:blob:|data:)$/i.test((i instanceof nativeURL?i:new nativeURL(String(i),'https://forgeax.invalid/'+sourcePath)).protocol);}catch{return false;}};
if(typeof nativeWorker==='function')globalThis.Worker=class extends nativeWorker{constructor(i,o){if(nativeWorkerURL(i)){super(i,o);return;}const r=resolveInput(i);if(r.kind!=='resource'){if(r.kind==='external')noteExternal('worker',i);else note('worker',i);throw new TypeError('forgeax single-html worker resource miss');}super(bootstrapURL,o);attachWorker(this);this.postMessage({__forgeaxWorkerInit:{sourcePath:r.path,bootstrapURL}});}};
await globalThis.__forgeaxImport('forgeax-resource:///'+sourcePath);
})`;
}

function runtimeBootstrap(decoderSource: string): string {
  const bootstrapSource = workerBootstrapSource();
  return `(() => {
  ${decoderSource}
  globalThis.process ??= { env: {}, versions: {}, platform: 'browser', argv: [] };
  const nativeURL = globalThis.URL, nativeFetch = globalThis.fetch?.bind(globalThis), assetDataNodes = [...document.querySelectorAll('script[data-forgeax-asset-index]')];
  const entries = JSON.parse((document.getElementById('forgeax-asset-payload')?.textContent || '[]').trim()).map((e) => ({ ...e, node: assetDataNodes[e.index] })).filter((e) => e.node !== undefined);
  const decodeStored = (e) => { const b = atob(e.node.textContent || ''), out = new Uint8Array(b.length); for (let i = 0; i < b.length; i += 1) out[i] = b.charCodeAt(i); return out; };
  const sharedDecoded = new Map();
  const bodyOf = (e) => {
    if (e.encoding === 'zstd') {
      const shared = e.offset !== undefined;
      let bytes = shared ? sharedDecoded.get(e.index) : undefined;
      if (bytes === undefined) { bytes = __forgeaxZstd.decompress(decodeStored(e)); if (bytes.byteLength !== e.decodedByteLength) throw new TypeError('forgeax single-html decoded size mismatch'); if (shared) sharedDecoded.set(e.index, bytes); }
      if (!shared) return bytes;
      if (!Number.isSafeInteger(e.offset) || !Number.isSafeInteger(e.length) || e.offset < 0 || e.length < 0 || e.offset + e.length > bytes.byteLength) throw new TypeError('forgeax single-html resource range invalid');
      return bytes.slice(e.offset, e.offset + e.length);
    }
    const stored = decodeStored(e);
    return e.encoding === 'gzip' ? new Blob([stored]).stream().pipeThrough(new DecompressionStream('gzip')) : stored;
  };
  const decode = async (e) => { const b = bodyOf(e); return b instanceof Uint8Array ? b : new Uint8Array(await new Response(b).arrayBuffer()); };
  const normalize = (v) => { try { return decodeURIComponent(String(v).split(/[?#]/, 1)[0]).replaceAll('\\\\', '/').replace(/^\\/+/, ''); } catch { return undefined; } };
  const withoutBundle = (v) => String(v).replace(/^__forgeax-bundle\\//, '');
  const lookup = (input) => {
    const raw = normalize(input), direct = entries.find((e) => e.path === raw);
    if (direct !== undefined) return direct;
    if (raw?.startsWith('__forgeax-bundle/')) { const orig = entries.find((e) => e.path === withoutBundle(raw)); if (orig !== undefined) return orig; }
    let url; try { url = input instanceof nativeURL ? input : new nativeURL(String(input), document.baseURI); } catch { return undefined; }
    if (url.protocol === 'data:' || url.protocol === 'blob:') return undefined;
    const path = normalize(url.pathname); if (path === undefined) return undefined;
    const exact = entries.find((e) => e.path === path); if (exact !== undefined) return exact;
    const norm = withoutBundle(path);
    if (norm !== path) { const orig = entries.find((e) => e.path === norm); if (orig !== undefined) return orig; }
    const suffix = entries.filter((e) => path.endsWith('/' + e.path)), longest = suffix.reduce((m, e) => Math.max(m, e.path.length), 0), qualified = suffix.filter((e) => e.path.length === longest);
    if (qualified.length === 1) return qualified[0];
    const name = norm.slice(norm.lastIndexOf('/') + 1), matches = entries.filter((e) => e.path.slice(e.path.lastIndexOf('/') + 1) === name);
    return matches.length === 1 ? matches[0] : undefined;
  };
  const lookupModule = (i) => { const e = lookup(i); return e === undefined ? undefined : e.path.startsWith('__forgeax-bundle/') ? e : (entries.find((r) => r.path === '__forgeax-bundle/' + e.path) ?? e); };
  const resourceMisses = [], externalRequests = [], ownedBlobUrls = new Set(); let resourceHits = 0;
  const noteMiss = (kind, specifier) => resourceMisses.push({ kind, specifier: String(specifier), realm: 'main' });
  const noteExternal = (kind, specifier) => externalRequests.push({ kind, specifier: String(specifier), realm: 'main' });
  const response = (e) => { resourceHits += 1; return new Response(bodyOf(e), { status: 200, headers: { 'Content-Type': e.mime } }); };
  const makeBlobUrl = (${singleHtmlModuleLoaderSource()})(async (p) => { const e = lookup(p); if (e === undefined) throw new TypeError('forgeax single-html static module missing: ' + p); return { data: await decode(e), moduleLinks: e.moduleLinks }; }, (s) => { const u = nativeURL.createObjectURL(new Blob([s], { type: 'text/javascript' })); ownedBlobUrls.add(u); return u; });
  const workerBootstrapUrl = 'data:text/javascript;charset=utf-8,' + encodeURIComponent(${JSON.stringify(bootstrapSource)});
  globalThis.__forgeaxImport = async (s) => { const e = lookupModule(s); if (e === undefined) { const t = String(s); if (/^(?:https?:)/i.test(t)) noteExternal('import', t); else noteMiss('import', t); throw new TypeError('forgeax single-html resource miss'); } const u = await makeBlobUrl(e.path); resourceHits += 1; return import(u); };
  const external = (i) => { try { const p = (i instanceof nativeURL ? i : new nativeURL(String(i), document.baseURI)).protocol; return p === 'http:' || p === 'https:'; } catch { return false; } };
  if (typeof nativeFetch === 'function') globalThis.fetch = (i, init) => { const e = lookup(i); if (e !== undefined) return Promise.resolve(response(e)); if (/^(?:data:|blob:)/i.test(String(i))) return nativeFetch(i, init); if (external(i)) { noteExternal('fetch', i); return Promise.reject(new TypeError('forgeax single-html blocked an external request')); } noteMiss('fetch', i); return Promise.reject(new TypeError('forgeax single-html resource miss')); };
  const sendResource = async (w, r) => { const e = r.kind === 'import' ? lookupModule(r.path) : lookup(r.path); if (e === undefined) { w.postMessage({ __forgeaxResourceResponse: { requestId: String(r.requestId), ok: false } }); return; } try { const d = await decode(e), buf = d.byteOffset === 0 && d.byteLength === d.buffer.byteLength ? d : d.slice(); w.postMessage({ __forgeaxResourceResponse: { requestId: String(r.requestId), ok: true, path: e.path, moduleLinks: e.moduleLinks, mime: e.mime, data: buf.buffer } }, [buf.buffer]); } catch { w.postMessage({ __forgeaxResourceResponse: { requestId: String(r.requestId), ok: false } }); } };
  const nativeWorker = globalThis.Worker, nativeWorkerURL = (i) => { try { return /^(?:blob:|data:)$/i.test((i instanceof nativeURL ? i : new nativeURL(String(i), document.baseURI)).protocol); } catch { return false; } };
  const attachWorker = (w) => { w.addEventListener('message', (ev) => { const d = ev.data; if (d?.__forgeaxResourceRequest !== undefined) { sendResource(w, d.__forgeaxResourceRequest); ev.stopImmediatePropagation?.(); return; } if (d?.__forgeaxResourceMiss !== undefined) { resourceMisses.push({ ...d.__forgeaxResourceMiss, realm: 'worker' }); ev.stopImmediatePropagation?.(); return; } if (d?.__forgeaxExternalRequest !== undefined) { externalRequests.push({ ...d.__forgeaxExternalRequest, realm: 'worker' }); ev.stopImmediatePropagation?.(); return; } if (typeof d?.__forgeaxResourceHit === 'number' && Number.isFinite(d.__forgeaxResourceHit)) { resourceHits += d.__forgeaxResourceHit; ev.stopImmediatePropagation?.(); } }, { capture: true }); return w; };
  if (typeof nativeWorker === 'function') globalThis.Worker = class extends nativeWorker { constructor(i, o) { if (nativeWorkerURL(i)) { super(i, o); return; } const e = lookup(i); if (e === undefined) { const t = String(i); if (external(i)) noteExternal('worker', t); else noteMiss('worker', t); throw new TypeError('forgeax single-html worker resource miss'); } super(workerBootstrapUrl, o); attachWorker(this); this.postMessage({ __forgeaxWorkerInit: { sourcePath: e.path, bootstrapURL: workerBootstrapUrl } }); } };
  globalThis.__forgeaxSingleHtml = { lookup, entries: entries.map(({ path, mime }) => ({ path, mime })), witness: () => ({ ready: document.documentElement.dataset.forgeaxSingleHtmlReady === 'true', resourceHits, resourceMisses: resourceMisses.slice(), externalRequests: externalRequests.slice() }) };
  globalThis.addEventListener('pagehide', () => { for (const u of ownedBlobUrls) nativeURL.revokeObjectURL(u); ownedBlobUrls.clear(); }, { once: true });
  document.documentElement.dataset.forgeaxSingleHtmlReady = 'true';
})();`;
}

function distResources(
  distRoot: string,
  manifest: DistManifest,
): Promise<SingleHtmlBundleArtifact[]> {
  const rows: readonly (DistArtifact | { readonly path: string })[] = [
    ...manifest.artifacts,
    { path: DIST_MANIFEST_FILE },
  ];
  return Promise.all(
    rows
      .filter((artifact) => artifact.path !== 'index.html')
      .map(async (artifact) => ({
        path: artifact.path,
        bytes: await readFile(resolve(distRoot, artifact.path)),
        mediaType: 'mediaType' in artifact ? artifact.mediaType : mediaType(artifact.path),
      })),
  );
}

async function buildHtml(
  indexHtml: string,
  resources: Map<string, SingleHtmlBundleArtifact>,
  entrySource: string,
): Promise<CommandResult<{ readonly html: string; readonly embeddedAssets: number }>> {
  if (resources.has(ENTRY_RESOURCE_PATH)) return duplicateResource(ENTRY_RESOURCE_PATH);
  resources.set(ENTRY_RESOURCE_PATH, {
    path: ENTRY_RESOURCE_PATH,
    bytes: Buffer.from(entrySource),
    mediaType: 'text/javascript',
  });

  const replacements: Replacement[] = [];
  for (const element of locatedElements(indexHtml)) {
    const name = element.tagName.toLowerCase();
    const { startTag, endTag, attrs } = element.sourceCodeLocation;
    const range = { start: startTag.startOffset, end: (endTag ?? startTag).endOffset };
    if (isModuleScript(element) || hasLinkRel(element, 'modulepreload')) {
      replacements.push({ ...range, value: '' });
      continue;
    }
    if (hasLinkRel(element, 'stylesheet')) {
      const href = attributeValue(element, 'href');
      if (href === undefined)
        return errorResult(
          'single-html-stylesheet-missing',
          'stylesheet link to contain href',
          'Repair the generated HTML stylesheet link.',
        );
      const path = resourcePath(href, 'index.html');
      const stylesheet = resourceForPath(path, resources);
      if (stylesheet === undefined)
        return errorResult(
          'single-html-css-asset-missing',
          'stylesheet link to resolve to an embedded artifact',
          'Add the stylesheet to the dist closure and rebuild.',
          { href, path: path ?? null },
        );
      const css = inlineCss(
        Buffer.from(stylesheet.bytes).toString('utf8'),
        stylesheet.path,
        resources,
      );
      if (!css.ok) return css;
      replacements.push({
        ...range,
        value: `<style data-forgeax-inline-css>${css.value}</style>`,
      });
      continue;
    }
    if (name === 'style') {
      const start = startTag.endOffset;
      const end = endTag?.startOffset ?? start;
      const css = inlineCss(indexHtml.slice(start, end), 'index.html', resources);
      if (!css.ok) return css;
      replacements.push({ start, end, value: css.value });
      continue;
    }
    const resourceAttribute = RESOURCE_ELEMENTS.has(name)
      ? element.attrs.find((candidate) => RESOURCE_ATTRIBUTES.has(candidate.name.toLowerCase()))
      : undefined;
    const resourceAttributeLocation =
      resourceAttribute === undefined ? undefined : attrs?.[resourceAttribute.name.toLowerCase()];
    const resourceAttributeRange =
      resourceAttribute === undefined || resourceAttributeLocation === undefined
        ? undefined
        : attributeValueRange(indexHtml, resourceAttributeLocation);
    if (
      resourceAttribute?.value !== undefined &&
      resourceAttributeRange !== undefined &&
      !/^(?:data:|blob:|#)/i.test(resourceAttribute.value)
    ) {
      const path = resourcePath(resourceAttribute.value, 'index.html');
      const embedded = resourceForPath(path, resources);
      if (embedded === undefined)
        return errorResult(
          'single-html-asset-missing',
          'every local HTML resource to resolve to an embedded dist artifact',
          'Add the referenced asset to the project closure and rebuild.',
          { value: resourceAttribute.value, path: path ?? null },
        );
      replacements.push({
        start: resourceAttributeRange.startOffset,
        end: resourceAttributeRange.endOffset,
        value: dataUri(embedded.bytes, embedded.mediaType),
      });
      continue;
    }
    if (name === 'script' && attributeValue(element, 'src') !== undefined)
      return errorResult(
        'single-html-script-external',
        'non-module script sources to be absent from the generated host',
        'Move the script into the production module entry before packaging.',
        { src: attributeValue(element, 'src') },
      );
  }

  const orderedResources = [...resources.values()].sort((left, right) =>
    left.path.localeCompare(right.path),
  );
  const storage = await prepareSingleHtmlStorage(linkSingleHtmlModules(orderedResources), sha256);
  const assetManifestSource = JSON.stringify(storage.entries);
  const assetManifestNode = `<script type="application/json" id="forgeax-asset-payload" data-forgeax-asset-payload>${safeScriptText(assetManifestSource)}</script>`;
  const assetDataNodes = storage.bodies
    .map(
      (resource, index) =>
        `<script type="application/octet-stream" data-forgeax-asset-index="${index}">${Buffer.from(resource.bytes).toString('base64')}</script>`,
    )
    .join('');
  const assetNode = `${assetManifestNode}${assetDataNodes}`;
  const bootstrap = `<script type="application/javascript">${safeScriptText(runtimeBootstrap(storage.decoder))}</script>`;
  const entry = `<script type="module">await globalThis.__forgeaxImport(${JSON.stringify(`forgeax-resource:///${ENTRY_RESOURCE_PATH}`)});</script>`;
  const withResources = applyReplacements(indexHtml, replacements);
  const body = `${assetNode}${bootstrap}${entry}`;
  const html = withResources.includes('</body>')
    ? withResources.replace(/<\/body>/i, () => `${body}</body>`)
    : `${withResources}${body}`;
  return { ok: true, value: { html, embeddedAssets: resources.size } };
}

export async function writeSingleHtml(
  options: SingleHtmlPackageOptions,
): Promise<CommandResult<SingleHtmlPackageResult>> {
  const distRoot = resolve(options.distRoot);
  const output = resolve(options.output);
  let staticGraphRoot: string | undefined;
  try {
    staticGraphRoot = await realpath(
      await mkdtemp(resolve(tmpdir(), 'forgeax-single-html-static-')),
    );
    const indexHtml = await readFile(resolve(distRoot, 'index.html'), 'utf8');
    const resources = await distResources(distRoot, options.manifest);
    const closed = await closeStaticJavaScriptGraphs(staticGraphRoot, [
      ...resources,
      ...options.bundle.artifacts,
    ]);
    if (!closed.ok) return closed;
    const built = await buildHtml(indexHtml, closed.value, options.bundle.entrySource);
    if (!built.ok) return built;
    const bytes = Buffer.from(built.value.html, 'utf8');
    const manifestBytes = await readFile(resolve(distRoot, DIST_MANIFEST_FILE));
    const { checksumPath, ...html } = await publishChecksummedFile(output, bytes);
    return completeCommand({
      schemaVersion: '1.0.0',
      format: SINGLE_HTML_FORMAT,
      target: 'file',
      project: options.manifest.project,
      base: options.manifest.base,
      html,
      checksumPath,
      distManifestSha256: sha256(manifestBytes),
      embeddedAssets: built.value.embeddedAssets,
      run: {
        local: pathToFileURL(output).href,
        shared: 'send the HTML file and open it in a desktop Chrome with WebGPU support',
      },
    });
  } catch (cause) {
    return toErrorResult(
      cause,
      'single-html-write-failed',
      'the single HTML candidate and adjacent SHA-256 to be written atomically',
      'Repair the dist closure or output directory, then retry packaging.',
    );
  } finally {
    if (staticGraphRoot !== undefined) await rm(staticGraphRoot, { recursive: true, force: true });
  }
}

export function packageFormatError(format: string): CommandResult<never> {
  return errorResult(
    'package-format-unsupported',
    'package format to be web-zip, single-html or native',
    format === 'tauri'
      ? 'Tauri packaging was retired in ForgeAX Engine v5. Use native or web-zip/single-html, or stay on the last v4 release for Tauri builds.'
      : 'Use web-zip for HTTPS hosting, single-html for a self-contained file:// delivery, or native for native installers.',
    { format },
  );
}

export function packageOutputError(
  output: string,
  format: 'web-zip' | 'single-html',
): CommandResult<never> {
  const expectedSuffix = format === 'single-html' ? '.html' : '.zip';
  return errorResult(
    'package-output-suffix-mismatch',
    `package output to end with ${expectedSuffix}`,
    `Use a ${expectedSuffix} output path for ${format}.`,
    { output, format },
  );
}

function workerUrlExpression(
  argument: ESTree.Expression | ESTree.SpreadElement,
): ESTree.NewExpression | undefined {
  const url =
    argument?.type === 'MemberExpression' &&
    !argument.computed &&
    argument.property.type === 'Identifier' &&
    argument.property.name === 'href'
      ? argument.object
      : argument;
  if (
    url?.type !== 'NewExpression' ||
    url.callee.type !== 'Identifier' ||
    url.callee.name !== 'URL'
  )
    return undefined;
  return url;
}
